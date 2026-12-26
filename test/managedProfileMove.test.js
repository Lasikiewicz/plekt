// Moving a Plex managed user: nothing leaves while paused, every play arrives once with its own date, and a stop at any
// point loses and doubles nothing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-managed-move-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, sessionCookieName, signSession } = await import("../server/src/utils/auth.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const holding = await import("../server/src/utils/managedProfileHolding.js");
const pause = await import("../server/src/utils/managedProfilePause.js");
const importer = await import("../server/src/utils/managedProfileImport.js");
const mover = await import("../server/src/utils/managedProfileMove.js");
const { drainManagedMove } = await import("../server/src/utils/managedProfileDrain.js");
const { unwatchNeedsConfirmation, isManagedImportOnly } = await import("../server/src/utils/managedProfileUnwatch.js");
const { fetchWithTimeout } = await import("../server/src/utils/outbound.js");
const { loadMediaConfig, saveConnectionLibraryMonitoring, claimSyncOperation, releaseSyncOperation } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { syncCanonicalPlaystate, syncMediaPlaystate, syncMediaUnplayedPlaystate, syncMediaProgress } = await import("../server/src/utils/syncOrchestrator.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { applyWatchedTransition, applyUnwatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { getPlaystateForMediaSync, insertWatchRecordSync, upsertPlaystateForMediaSync, invalidateHistoryDerivedCaches } = await import("../server/src/utils/dataRepo.js");
const { settledDispatchTelemetry } = await import("../server/src/utils/trackers/telemetry.js");
const { claimNextBackgroundJob, enqueueBackgroundJob } = await import("../server/src/utils/backgroundJobs.js");
const { isImportDayDate } = await import("../server/src/utils/unknownWatchDate.js");
const { classifyRepeatWatch } = await import("../server/src/utils/repeatWatchPolicy.js");
const { wasConfirmedWatchedOnConnection } = await import("../server/src/utils/unwatchedStatusPoll.js");
const { approveManagedImportReview } = await import("../server/src/utils/managedProfileReview.js");
const { listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { handlePlexLibraryItemChange } = await import("../server/src/scheduler.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { dispatch, runScheduledTick } = await import("../server/src/index.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { createWatchHistoryBackup, restoreWatchHistoryBackup } = await import("../server/src/utils/watchHistoryBackups.js");
const { applyWatchedStateToNewItem } = await import("../server/src/routes/newItemSync.js");
const { handleManagedProfileMoves } = await import("../server/src/routes/managedProfileMoves.js");
const { refreshProviderRail } = await import("../server/src/utils/upNextProviderSync.js");
const { saveInitialSync } = await import("../server/src/utils/initialSyncStore.js");
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const { writeEncryptedPlektBackup } = await import("../server/src/utils/plektBackups.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");

const SERVER = "machine-1";
const PROFILE = 900000001;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = Date.parse("2024-03-10T20:00:00Z");
const PLEX = "http://plex.example.test:32400";
const EMBY = "http://emby.example.test:8096";

// Every request the app makes ends here. Media servers hold unwatched copies of everything and nothing else.
const network = { requests: [], onRequest: () => {}, tracker: () => ({}), emby: () => ({ Items: [], TotalRecordCount: 0 }), plex: () => ({ MediaContainer: { size: 0, totalSize: 0, Metadata: [] } }) };
// Signing in to TVDB for artwork details is not a change to anything.
const isWrite = ({ method, url }) => (method !== "GET" && !url.startsWith("https://api4.thetvdb.com/")) || /\/:\/(?:scrobble|unscrobble|progress)/.test(url);
const writes = () => network.requests.filter(isWrite);
globalThis.fetch = async (input, options = {}) => {
  const request = { url: String(input?.url || input), method: String(options.method || "GET").toUpperCase() };
  network.requests.push(request);
  await network.onRequest({ ...request, body: options.body });
  const body = /\/Ancestors/.test(request.url) ? [{ Id: "1", Type: "CollectionFolder" }] : request.url.startsWith(EMBY) ? network.emby(request) : request.url.startsWith(PLEX) ? network.plex(request) : network.tracker(request);
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "900" } });
};
const quiet = () => {};

let userCount = 0;
function newUser() {
  const name = `mover${userCount += 1}`;
  assert.equal(tenancy.addUserAccount({ dataDir, name, password: "Password123!" }).status, 201);
  tenancy.ensureUserAccountId(name);
  network.requests.length = 0;
  Object.assign(network, { onRequest: () => {}, tracker: () => ({}), emby: () => ({ Items: [], TotalRecordCount: 0 }), plex: () => ({ MediaContainer: { size: 0, totalSize: 0, Metadata: [] } }) });
  return name;
}
const inside = (name, work) => runWithUserContext(tenancy.resolveUserAccount(name), work);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
// With no libraries chosen a server is no destination at all, so every server here has one.
function withLibrary(connection) {
  saveConnectionLibraryMonitoring(connection.id, { serverId: connection.serverId, serverName: "Test", selectedIds: ["1"] });
  return connection.id;
}
const addEmby = () => withLibrary(saveMediaConnection({ provider: "emby", baseUrl: EMBY, serverId: "emby-1", serverName: "Emby", remoteUserId: "u1", remoteUsername: "kid", authDeviceId: getOrCreateAuthDevice("emby").id, authKind: "emby_user", credential: "emby-token" }));
const addPlex = () => withLibrary(saveMediaConnection({ provider: "plex", baseUrl: PLEX, serverId: SERVER, serverName: "Home", authDeviceId: getOrCreatePlexAuthDevice().id, remoteUserId: "77", remoteUsername: "newkid", authKind: "plex_legacy", serverOwned: false, credential: "plex-token" }));

let keyCount = 0;
const film = (at, patch = {}) => ({ historyKey: `/h/${String(keyCount += 1).padStart(5, "0")}`, ratingKey: "10", type: "movie", title: "Dig", showTitle: "", season: null, episode: null, releaseDate: "2020-08-26", viewedAt: at, match: "matched", ids: { tmdb: "100", imdb: "tt0100" }, ...patch });
const part = (at, patch = {}) => film(at, { ratingKey: "22", type: "episode", title: "Two", showTitle: "Show", season: 1, episode: 2, releaseDate: "2019-06-28", ids: { tvdb: "200" }, ...patch });

// Saves plays the way a finished read does.
function hold(plays) {
  const read = holding.beginHeldRead({ serverId: SERVER, accountId: PROFILE, profileTitle: "Kid" });
  assert.equal(holding.saveHeldBatch(read, plays), true);
  assert.equal(holding.completeHeldRead(read, { total: plays.length }), true);
  holding.finishHeldRead(read);
  return read.moveId;
}
const history = () => all("SELECT * FROM watch_history ORDER BY watched_at, id");
const filmMedia = (patch = {}) => ({ title: "Dig", type: "movie", isValid: true, ids: { tmdb: "100", imdb: "tt0100" }, ...patch });
function plektPlay(at, patch = {}) {
  const source = patch.source || "tautulli_import";
  return insertWatchRecordSync({ title: "Dig", media_type: "movie", tmdb_id: "100", imdb_id: "tt0100", watched_at: new Date(at).toISOString(), sync_action: "watched", source,
    sync_dispatch_telemetry: settledDispatchTelemetry(source, "test").text, ...patch }).id;
}
const noRead = { read: async () => {}, wait: () => new Promise((resolve) => setImmediate(resolve)) };
async function move(name, moveId, { answers = {}, deps = {}, connectionIds = [] } = {}) {
  const { revision } = await mover.previewManagedMove({ userName: name, moveId, answers });
  const { done } = await mover.startManagedMove({ importOnly: true, userName: name, moveId, revision, answers, connectionIds }, { ...noRead, ...deps });
  return done;
}

test.before(async () => {
  const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin" };
  const res = { statusCode: 200, setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, end() { return this; }, status(code) { this.statusCode = code; return this; }, json() { return this; }, send() { return this; } };
  await handleAuthClaim({ method: "POST", headers, query: {}, cookies: {}, get: (n) => headers[String(n).toLowerCase()], body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }, res);
  assert.equal(res.statusCode, 200);
});

test("the source name can never look like a play confirmed by Plex", () => {
  assert.equal(pause.MANAGED_IMPORT_SOURCE, "managed_profile_import");
  assert.equal(pause.MANAGED_IMPORT_SOURCE.startsWith("plex"), false);
  const telemetry = settledDispatchTelemetry(pause.MANAGED_IMPORT_SOURCE, "x");
  const row = { source: pause.MANAGED_IMPORT_SOURCE, source_connection_id: "", sync_dispatch_telemetry: telemetry.text, sync_dispatch_json: telemetry.json };
  for (const provider of ["plex", "emby", "jellyfin", "silo"]) assert.equal(wasConfirmedWatchedOnConnection(row, provider, { connectionId: "" }, 1), false, provider);
});

test("the last check before a request refuses writes for the paused user only", async () => {
  const name = newUser();
  const other = newUser();
  inside(name, () => { addEmby(); pause.beginManagedMovePause("m1"); });
  const refused = [[`${EMBY}/Users/u1/PlayedItems/5`, "POST"], [`${EMBY}/anything`, "DELETE"], [`${PLEX}/:/scrobble?key=1`, "GET"], [`${PLEX}/:/progress?key=1`, "GET"],
    [`${PLEX}/library/metadata/1`, "PUT"], ["https://api.trakt.tv/sync/history", "POST"], ["https://api.simkl.com/sync/history", "POST"], ["https://discover.provider.plex.tv/actions/addToWatchlist", "PUT"],
    ["http://old-address.example.test/emby/Users/u1/PlayedItems/5", "POST"]];
  for (const [url, method] of refused) await assert.rejects(inside(name, () => fetchWithTimeout(url, { method })), { code: pause.PAUSED_CODE }, url);
  assert.equal(network.requests.length, 0);
  const allowed = [[`${EMBY}/Users/u1/Items`, "GET"], ["https://api.trakt.tv/oauth/token", "POST"], ["https://plex.tv/api/v2/pins", "POST"], ["https://webdav.example.test/backups/a.json", "PUT"], ["https://api4.thetvdb.com/v4/login", "POST"]];
  for (const [url, method] of allowed) await inside(name, () => fetchWithTimeout(url, { method }));
  await inside(other, () => fetchWithTimeout(refused[0][0], { method: "POST" }));
  assert.equal(network.requests.length, allowed.length + 1);
});

test("plays, unwatches and positions wait while paused, and go out in order afterwards", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    network.emby = ({ url }) => (/Items/.test(url) ? { Items: [{ Id: "5", Type: "Movie", Name: "Dig", ProviderIds: { Tmdb: "100", Imdb: "tt0100" }, UserData: { Played: false, PlaybackPositionTicks: 0 }, RunTimeTicks: 60 * 60 * 10_000_000 }], TotalRecordCount: 1 } : {});
    const config = await loadMediaConfig();
    const store = createLoopStore();
    pause.beginManagedMovePause("m1");
    const watched = await applyWatchedTransition({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, config, store);
    assert.equal(watched.summary.status, "pending", JSON.stringify(watched.summary));
    assert.deepEqual([...new Set(watched.summary.targetStates.map((state) => `${state.target}:${state.status}`))], ["emby:pending"]);
    assert.ok(watched.summary.targetStates.every((state) => pause.isWaitingDetail(state.detail)));
    const position = await syncMediaProgress({ ...filmMedia({ title: "Other", ids: { tmdb: "7" } }), source: "manual", positionMs: 600_000, durationMs: 3_600_000, progress: 17 }, config, store);
    assert.equal(position.status, "pending");
    assert.equal((await syncMediaUnplayedPlaystate({ ...filmMedia(), source: "manual" }, config, store)).status, "pending");
    assert.equal(await syncPendingManualDispatches(config, store, quiet), 0);
    assert.equal(writes().length, 0);
    assert.equal(all("SELECT * FROM loop_keys WHERE key LIKE '%mark%'").length, 0, "no echo marker for something that was not sent");

    pause.endManagedMovePause();
    assert.equal(await drainManagedMove(await loadMediaConfig(), createLoopStore(), quiet), true);
    assert.equal(pause.managedMovePause(), null);
    assert.ok(writes().some(({ url }) => /PlayedItems\/5/.test(url)), JSON.stringify(writes()));
    const after = history()[0];
    assert.match(after.sync_dispatch_telemetry, /emby.*success/i);
    const sent = writes().length;
    assert.equal(await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), quiet), 0, "nothing is left waiting");
    assert.equal(writes().length, sent);
  });
});

test("an unwatch made during the pause replaces the waiting play", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    network.emby = ({ url }) => (/Items/.test(url) ? { Items: [{ Id: "5", Type: "Movie", Name: "Dig", ProviderIds: { Tmdb: "100", Imdb: "tt0100" }, UserData: { Played: true }, RunTimeTicks: 60 * 60 * 10_000_000 }], TotalRecordCount: 1 } : {});
    const config = await loadMediaConfig();
    pause.beginManagedMovePause("m1");
    await applyWatchedTransition({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, config, createLoopStore());
    await applyUnwatchedTransition({ ...filmMedia(), source: "manual" }, config, createLoopStore(), { includeSourcePlatform: true });
    assert.equal(getPlaystateForMediaSync(filmMedia()).state, "unwatched");
    assert.equal(writes().length, 0);
    pause.endManagedMovePause();
    await drainManagedMove(await loadMediaConfig(), createLoopStore(), quiet);
    assert.ok(writes().some(({ url, method }) => method === "DELETE" && /PlayedItems\/5/.test(url)), JSON.stringify(writes()));
    assert.ok(!writes().some(({ url, method }) => method === "POST" && /PlayedItems\/5/.test(url)), "the play it replaced is never sent");
  });
});

test("a waiting position is sent after the pause", async () => {
  const name = newUser();
  await inside(name, async () => {
    const sent = [];
    db.prepare("INSERT INTO playback_progress(media_key,title,media_type,source,tmdb_id,position_ms,duration_ms,progress,updated_at,sync_dispatch_telemetry) VALUES('movie:tmdb:7','Other','movie','emby','7',600000,3600000,17,5,?)").run(`Target jellyfin progress status: pending - ${pause.WAITING_DETAIL}`);
    pause.beginManagedMovePause("m1");
    pause.endManagedMovePause();
    await drainManagedMove({}, null, quiet, { sweep: async () => 0, sendProgress: async (media) => { sent.push(media); return { status: "success", targetStates: [{ target: "jellyfin", status: "success" }] }; } });
    assert.deepEqual(sent.map((media) => [media.title, media.positionMs, media.source]), [["Other", 600_000, "emby"]]);
    assert.equal(all("SELECT * FROM playback_progress WHERE sync_dispatch_telemetry LIKE '%Waiting%'").length, 0);
    assert.equal(pause.managedMovePause(), null);
  });
});

test("a pause that starts mid-send leaves the unsent target waiting, not skipped or failed", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    network.emby = ({ url }) => {
      if (!pause.isManagedMovePaused()) pause.beginManagedMovePause("m1");
      return /Items/.test(url) ? { Items: [{ Id: "5", Type: "Movie", Name: "Dig", ProviderIds: { Tmdb: "100" }, UserData: { Played: false } }], TotalRecordCount: 1 } : {};
    };
    const summary = await syncMediaPlaystate({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, await loadMediaConfig(), createLoopStore());
    assert.equal(writes().length, 0);
    assert.equal(summary.status, "pending");
    assert.ok(summary.targetStates.every((state) => state.status === "pending" && pause.isWaitingDetail(state.detail)), JSON.stringify(summary.targetStates));
  });
});

test("jobs, sync operations and scheduled sync do not run while paused", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    enqueueBackgroundJob("cron_sync", {});
    pause.beginManagedMovePause("m1");
    const job = claimNextBackgroundJob({ holderId: "h", generation: 1 });
    assert.equal(job, null);
    await assert.rejects(claimSyncOperation({ kind: "force_sync", activeField: "forceSyncActive" }), { code: pause.PAUSED_CODE });
    assert.equal((await runScheduledSync(quiet, { forceCatchup: true })).skipped, true);
    assert.equal((await runScheduledTick()).reason, "managed-move-paused");
    assert.equal(network.requests.filter(({ url }) => url.startsWith(EMBY)).length, 0);
  });
  for (const path of ["force-sync", "import", "tautulli/import", "sync-wizard/run", "plembfin-backups/restore", "server-initial-sync"]) assert.equal(pause.isRefusedWhilePaused(path, "POST"), true, path);
  for (const path of ["manual-watch", "manual-unwatch", "webhook", "watch-backups", "managed-profile-moves/cancel"]) assert.equal(pause.isRefusedWhilePaused(path, "POST"), false, path);
  assert.equal(pause.isRefusedWhilePaused("force-sync", "GET"), false);
});

test("every logged play is imported with its own date, settled, and once only", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    const plays = [film(BASE), film(BASE + 2 * HOUR), film(BASE + 10 * DAY), part(BASE + DAY), film(Date.now() - 60_000, { title: "Today", ids: { tmdb: "300" } })];
    const moveId = hold(plays);
    const { result } = await move(name, moveId);
    assert.equal(result.added, 5);
    const rows = history();
    assert.deepEqual(rows.map((row) => row.watched_at).sort(), plays.map((play) => new Date(play.viewedAt).toISOString()).sort());
    assert.equal(rows.find((row) => row.media_type === "episode").title, "Show - S01E02");
    for (const row of rows) {
      assert.equal(row.source, "managed_profile_import");
      assert.equal(JSON.parse(row.sync_dispatch_json).settled, true);
      assert.equal(isImportDayDate(row), false);
      assert.equal(classifyRepeatWatch([row], { rewatchIds: new Set(), editedIds: new Set(), keptIds: new Set() }), "protected");
    }
    assert.equal(count("tracker_write_intents"), 0);
    assert.equal(getPlaystateForMediaSync(filmMedia()).watched_at, new Date(BASE + 10 * DAY).toISOString(), "the newest play is the title's state");
    assert.equal(pause.isManagedMovePaused(), true, "still paused until finished");
    assert.equal((await mover.finishManagedMove({ userName: name, moveId })).status, "finished");
    const again = await mover.previewManagedMove({ userName: name, moveId });
    assert.deepEqual([again.counts.already, again.counts.add], [5, 0]);
    assert.equal((await move(name, moveId)).result.added, 0);
    assert.equal(count("watch_history"), 5);
    assert.deepEqual(writes(), []);
  });
});

test("overlap is matched one to one: 3 hours, asked to 24, separate beyond", async () => {
  const name = newUser();
  await inside(name, async () => {
    const near = plektPlay(BASE + 3 * HOUR);
    const middle = plektPlay(BASE + 100 * DAY + 3 * HOUR + 1000);
    plektPlay(BASE + 200 * DAY + 24 * HOUR + 1000);
    const [a, b, c, d] = [film(BASE), film(BASE - 60_000), film(BASE + 100 * DAY), film(BASE + 200 * DAY)];
    const moveId = hold([a, b, c, d]);
    let preview = await mover.previewManagedMove({ userName: name, moveId });
    assert.deepEqual([preview.counts.same, preview.counts.add, preview.counts.questions], [1, 2, 1]);
    assert.deepEqual([preview.questions[0].historyKey, preview.questions[0].recordId], [c.historyKey, middle]);
    await assert.rejects(mover.startManagedMove({ importOnly: true, userName: name, moveId, revision: preview.revision }, noRead), { code: "ANSWERS_NEEDED" });
    assert.equal(pause.managedMovePause(), null);
    const answers = { [c.historyKey]: { recordId: middle, answer: "same" } };
    const { result } = await move(name, moveId, { answers });
    assert.deepEqual([result.added, result.existing], [2, 2]);
    assert.equal(count("watch_history"), 5);
    assert.equal(all("SELECT * FROM managed_profile_imported WHERE watch_record_id=?", near)[0].history_key, a.historyKey, "the nearest play is the match");
    await mover.finishManagedMove({ userName: name, moveId });
    assert.equal((await mover.previewManagedMove({ userName: name, moveId })).counts.already, 4);
  });
});

test("the same title with different IDs stays a different title; missing IDs are asked about; deleted titles are only suggested", async () => {
  const name = newUser();
  await inside(name, async () => {
    plektPlay(BASE, { tmdb_id: "999", imdb_id: "tt0999" });
    const bare = plektPlay(BASE + 50 * DAY, { tmdb_id: "", imdb_id: "" });
    const known = plektPlay(BASE - 50 * DAY, { title: "Gone", tmdb_id: "55", imdb_id: "" });
    const [apart, unsure, gone, lost] = [film(BASE), film(BASE + 50 * DAY), film(BASE, { title: "Gone", match: "deleted", ids: {} }), film(BASE, { title: "Never seen", match: "deleted", ids: {} })];
    const moveId = hold([apart, unsure, gone, lost]);
    const preview = await mover.previewManagedMove({ userName: name, moveId });
    assert.deepEqual([preview.counts.add, preview.counts.questions, preview.counts.unidentified], [1, 1, 2]);
    assert.equal(preview.questions[0].recordId, bare);
    assert.deepEqual(preview.unidentified.map((entry) => entry.suggestion?.recordId).filter(Boolean), [known]);
    const answers = { [unsure.historyKey]: { recordId: bare, answer: "separate" }, [gone.historyKey]: { recordId: known, answer: "use" } };
    const { result } = await move(name, moveId, { answers });
    assert.equal(result.added, 3);
    assert.equal(all("SELECT tmdb_id FROM watch_history WHERE title='Gone' AND source='managed_profile_import'")[0].tmdb_id, "55");
    await mover.finishManagedMove({ userName: name, moveId });
  });
});

test("a long rewatch history includes both endpoints of the matching window", async () => {
  const name = newUser();
  await inside(name, async () => {
    for (let index = 0; index < 20; index++) plektPlay(BASE - (index + 2) * DAY);
    const earlier = plektPlay(BASE - DAY);
    const later = plektPlay(BASE + 6 * DAY);
    plektPlay(BASE + 11 * DAY + 1);
    const [first, second, outside] = [film(BASE), film(BASE + 5 * DAY), film(BASE + 10 * DAY)];
    const moveId = hold([first, second, outside]);
    const preview = await mover.previewManagedMove({ userName: name, moveId });
    assert.deepEqual(preview.questions.map((entry) => [entry.historyKey, entry.recordId, entry.hoursApart]), [
      [first.historyKey, earlier, 24], [second.historyKey, later, 24],
    ]);
    assert.equal(preview.counts.add, 1);
    assert.equal(preview.counts.same, 0);
  });
});

test("a play before an unwatch is history only, a later one is not, in either row order", async () => {
  for (const order of [1, -1]) {
    const name = newUser();
    await inside(name, async () => {
      upsertPlaystateForMediaSync({ ...filmMedia(), source: "manual" }, "unwatched", new Date().toISOString());
      upsertPlaystateForMediaSync({ ...filmMedia({ title: "Two", ids: { tmdb: "2" } }), source: "manual" }, "unwatched", new Date().toISOString());
      db.prepare("UPDATE playstate SET updated_at=?").run(BASE);
      const plays = [film(BASE - DAY), film(BASE - 2 * DAY), film(BASE + DAY, { title: "Two", ids: { tmdb: "2" } }), film(BASE + 3 * DAY, { title: "Two", ids: { tmdb: "2" } }), film(BASE - DAY, { title: "Two", ids: { tmdb: "2" } })];
      const moveId = hold(order === 1 ? plays : plays.map((play, index) => ({ ...play, historyKey: `/r/${9 - index}` })));
      await move(name, moveId);
      assert.equal(count("watch_history"), 5);
      assert.equal(getPlaystateForMediaSync(filmMedia()).state, "unwatched");
      const two = getPlaystateForMediaSync(filmMedia({ title: "Two", ids: { tmdb: "2" } }));
      assert.deepEqual([two.state, two.watched_at], ["watched", new Date(BASE + 3 * DAY).toISOString()]);
      await mover.cancelManagedMove({ userName: name, moveId });
    });
  }
});

test("a date that cannot be right waits in Manual Review, and approving it stays in Plekt", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    const moveId = hold([film(Date.parse("2020-01-05T10:00:00Z")), film(Date.parse("2020-01-06T10:00:00Z"))]);
    const { result } = await move(name, moveId);
    assert.deepEqual([result.added, result.review, result.notQueued], [0, 1, 1]);
    assert.equal(count("watch_history"), 0);
    await mover.finishManagedMove({ userName: name, moveId });
    const review = listPendingManualWatchReviews().find((entry) => entry.source === "managed_profile_import");
    const approved = await approveManagedImportReview(review, "custom", "2021-02-03T10:00:00Z");
    assert.equal(approved.syncStatus, "settled");
    assert.equal(history()[0].watched_at, "2021-02-03T10:00:00.000Z");
    assert.equal(count("tracker_write_intents"), 0);
    await drainManagedMove(await loadMediaConfig(), createLoopStore(), quiet);
    await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), quiet);
    assert.equal(writes().length, 0);
  });
});

test("a stop at every batch boundary, then a restart, loses and doubles nothing", async () => {
  const plays = Array.from({ length: 7 }, (_, index) => film(BASE + index * DAY));
  for (let stopAt = 1; stopAt <= 7; stopAt += 1) {
    const name = newUser();
    await inside(name, async () => {
      const moveId = hold(plays);
      let batches = 0;
      let backups = 0;
      const backup = async () => `backup-${backups += 1}`;
      // Fails like a crash: the run row is left as it was, with no tidy-up.
      const stopped = await move(name, moveId, { deps: { batchSize: 1, backup, onBatch: () => { if ((batches += 1) === stopAt) throw new Error("power cut"); } } });
      assert.equal(stopped.ok, false);
      assert.equal(count("watch_history"), stopAt);
      assert.equal(count("managed_profile_imported"), stopAt);
      db.prepare("UPDATE managed_profile_runs SET status='importing'").run();
      assert.equal(mover.managedMoveRun(moveId).status, "interrupted");
      assert.equal(pause.isManagedMovePaused(), true);
      const { done } = await mover.continueManagedMove({ userName: name, moveId }, { ...noRead, batchSize: 1, backup });
      assert.equal((await done).ok, true);
      assert.equal(backups, 1, "the first backup is kept");
      assert.deepEqual(history().map((row) => Date.parse(row.watched_at)), plays.map((play) => play.viewedAt));
      await mover.finishManagedMove({ userName: name, moveId });
    });
  }
});

test("a batch that fails half way saves none of it", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(BASE), film(BASE + DAY), film(BASE + 2 * DAY, { ids: { tmdb: "100" } })]);
    db.exec("CREATE TEMP TRIGGER cut BEFORE INSERT ON managed_profile_imported WHEN (SELECT COUNT(*) FROM managed_profile_imported)=2 BEGIN SELECT RAISE(ABORT,'cut'); END");
    try {
      assert.equal((await move(name, moveId)).ok, false);
      for (const table of ["watch_history", "playstate", "managed_profile_imported"]) assert.equal(count(table), 0, table);
    } finally { db.exec("DROP TRIGGER cut"); }
    const { done } = await mover.continueManagedMove({ userName: name, moveId }, noRead);
    assert.equal((await done).result.added, 3);
    await mover.cancelManagedMove({ userName: name, moveId });
  });
});

test("a failed backup or a last read that changes a match imports nothing", async () => {
  const name = newUser();
  await inside(name, async () => {
    const first = film(BASE);
    const moveId = hold([first]);
    const failed = await move(name, moveId, { deps: { backup: async () => { throw new Error("disk full"); } } });
    assert.equal(failed.ok, false);
    assert.equal(count("watch_history"), 0);
    assert.equal(pause.isManagedMovePaused(), true);
    // Meanwhile a play that only adds is fine; one that meets a Plekt play is shown again.
    const met = plektPlay(BASE + 50 * DAY);
    const { done } = await mover.continueManagedMove({ userName: name, moveId }, { ...noRead, read: async () => { hold([first, film(BASE + DAY), film(BASE + 50 * DAY)]); } });
    assert.equal((await done).code, "PREVIEW_CHANGED");
    assert.equal(count("watch_history"), 1);
    const preview = await mover.previewManagedMove({ userName: name, moveId });
    assert.equal(preview.counts.same, 1);
    const again = await mover.continueManagedMove({ userName: name, moveId, revision: preview.revision, answers: {} }, noRead);
    assert.deepEqual((await again.done).result.added, 2);
    assert.ok(history().some((row) => row.id === met));
    await mover.finishManagedMove({ userName: name, moveId });
  });
});

test("cancel keeps what was imported, resumes syncing and leaves other users alone", async () => {
  const name = newUser();
  const other = newUser();
  await inside(name, async () => {
    const moveId = hold(Array.from({ length: 5 }, (_, index) => film(BASE + index * DAY)));
    let cancelling;
    const result = await move(name, moveId, { deps: { batchSize: 1, onBatch: ({ done }) => { if (done === 2) cancelling = mover.cancelManagedMove({ userName: name, moveId }); } } });
    assert.equal(result.code, "STOPPED");
    assert.equal((await cancelling).status, "cancelled");
    assert.equal(count("watch_history"), 2);
    assert.equal(pause.isManagedMovePaused(), false);
    await assert.rejects(mover.continueManagedMove({ userName: name, moveId }, noRead), { code: "NOTHING_TO_CONTINUE" });
    assert.equal((await move(name, moveId)).result.added, 3, "a later run adds only the rest");
    await mover.cancelManagedMove({ userName: name, moveId });
  });
  inside(other, () => { for (const table of ["watch_history", "managed_profile_pause", "managed_profile_imported"]) assert.equal(count(table), 0); });
});

test("a move waits for a running scheduled sync and refuses other running work", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(BASE)]);
    const { revision } = await mover.previewManagedMove({ userName: name, moveId });
    enqueueBackgroundJob("force_sync", {});
    await assert.rejects(mover.startManagedMove({ importOnly: true, userName: name, moveId, revision }, noRead), { code: "BUSY" });
    db.prepare("DELETE FROM background_jobs").run();
    await claimSyncOperation({ kind: "scheduled_sync", ownerId: "s", activeField: "scheduledSyncActive" });
    let waits = 0;
    const result = await move(name, moveId, { deps: { wait: async () => {
      assert.equal(pause.isManagedMovePaused(), false);
      if ((waits += 1) === 3) await releaseSyncOperation({ kind: "scheduled_sync", ownerId: "s", values: { scheduledSyncActive: false } });
    } } });
    assert.equal(waits, 3);
    assert.equal(result.ok, true);
    await mover.finishManagedMove({ userName: name, moveId });
  });
});

const plexFilm = { ratingKey: "10", type: "movie", title: "Dig", year: 2020, viewCount: 0, Guid: [{ id: "tmdb://100" }, { id: "imdb://tt0100" }], librarySectionID: 1 };
// Watched on Emby long ago, and in the new account's libraries: repair would normally fill it in there.
const plexOlder = { ...plexFilm, ratingKey: "11", title: "Older", year: 2010, Guid: [{ id: "tmdb://8" }] };
function emptyAccounts() {
  network.plex = ({ url }) => {
    const { pathname, searchParams } = new URL(url);
    const wanted = `${searchParams.get("guid") || ""}${searchParams.get("title") || ""}${searchParams.get("query") || ""}`;
    if (pathname === "/library/sections") return { MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Films" }] } };
    if (/\/library\/(?:sections\/1\/all|metadata\/1\d|all)|search/.test(pathname)) {
      const Metadata = [plexFilm, plexOlder].filter((entry) => !/metadata\//.test(pathname) || pathname.endsWith(entry.ratingKey))
        .filter((entry) => !wanted || wanted.includes(entry.title) || entry.Guid.some(({ id }) => wanted.endsWith(id.split("//")[1])));
      return { MediaContainer: { size: Metadata.length, totalSize: Metadata.length, Metadata } };
    }
    return { MediaContainer: { size: 0, totalSize: 0, Metadata: [] } };
  };
  network.emby = ({ url }) => (/Items/.test(url) ? { Items: [{ Id: "5", Type: "Movie", Name: "Dig", ProviderIds: { Tmdb: "100", Imdb: "tt0100" }, UserData: { Played: false, PlayCount: 0 } }], TotalRecordCount: 1 } : []);
}

for (const ending of ["finishManagedMove", "cancelManagedMove"]) {
  test(`with an empty new account, a full round of jobs after ${ending} sends nothing and removes nothing`, async () => {
    const name = newUser();
    await inside(name, async () => {
      const plexId = addPlex();
      addEmby();
      emptyAccounts();
      plektPlay(BASE - 400 * DAY, { source: "emby", sync_dispatch_telemetry: "Dispatch status: success\nTarget emby status: success - ok", title: "Older", tmdb_id: "8", imdb_id: "" });
      const moveId = hold([film(BASE), film(BASE + DAY)]);
      await move(name, moveId, { connectionIds: [plexId] });
      const paused = await runScheduledTick();
      assert.equal(paused.reason, "managed-move-paused");
      assert.equal(writes().length, 0);
      await mover[ending]({ userName: name, moveId });
      for (let round = 0; round < 2; round += 1) {
        await runScheduledSync(quiet, { forceCatchup: true });
        await runScheduledTick();
      }
      const repair = await reconcileAvailableWatchedItems(await loadMediaConfig(), { loopStore: createLoopStore(), excludedConnectionIds: pause.managedMoveConnectionIds() });
      assert.equal(repair.marked, 0);
      assert.ok(network.requests.some(({ url }) => url.startsWith(PLEX)), "the new account was looked at");
      assert.deepEqual(writes(), []);
      assert.equal(count("watch_history"), 3);
      assert.equal(getPlaystateForMediaSync(filmMedia()).state, "watched");
    });
  });
}

test("an unwatch is believed only where a watch of that title was confirmed", async () => {
  const name = newUser();
  await inside(name, async () => {
    const plexId = addPlex();
    const embyId = addEmby();
    const moveId = hold([film(BASE)]);
    await move(name, moveId, { connectionIds: [plexId] });
    const fromPlex = { ...filmMedia(), source: "plex", sourceConnectionId: plexId };
    const fromEmby = { ...filmMedia(), source: "emby", sourceConnectionId: embyId };
    const config = await loadMediaConfig();
    for (const media of [fromPlex, fromEmby]) {
      assert.equal(unwatchNeedsConfirmation(media), true);
      const result = await applyUnwatchedTransition(media, config, createLoopStore());
      assert.equal(result.wasDeleted, false);
    }
    await mover.finishManagedMove({ userName: name, moveId });
    await applyUnwatchedTransition(fromPlex, config, createLoopStore());
    assert.equal(count("watch_history"), 1);
    assert.equal(isManagedImportOnly(filmMedia()), true);
    plektPlay(Date.now(), { source: "plex", source_connection_id: plexId });
    assert.equal(isManagedImportOnly(filmMedia()), false);
    assert.equal(unwatchNeedsConfirmation(fromPlex), false, "a real play there makes it the person's own state");
    assert.equal(unwatchNeedsConfirmation(fromEmby), true);
    await applyUnwatchedTransition({ ...filmMedia(), source: "manual" }, config, createLoopStore(), { includeSourcePlatform: true });
    assert.equal(getPlaystateForMediaSync(filmMedia()).state, "unwatched", "an unwatch made in Plekt always counts");
  });
});

test("restores and wipes end the pause and keep the ledger true to the history", async () => {
  const name = newUser();
  await inside(name, async () => {
    const early = film(BASE);
    const moveId = hold([early, film(BASE + DAY)]);
    const before = await createWatchHistoryBackup({ reason: "manual" });
    await move(name, moveId);
    await mover.finishManagedMove({ userName: name, moveId });
    await restoreWatchHistoryBackup(before.name, { mode: "replace" });
    await invalidateHistoryDerivedCaches("test");
    assert.equal(count("managed_profile_imported"), 0);
    assert.equal((await mover.previewManagedMove({ userName: name, moveId })).counts.add, 2);
    pause.beginManagedMovePause(moveId, ["c1"]);
    holding.pruneHeldMoves(Date.now() + 100 * DAY);
    assert.equal(count("managed_profile_moves"), 1, "an open move is not pruned");
    holding.interruptHeldMovesAfterRestore();
    assert.equal(pause.managedMovePause(), null);
    assert.equal(holding.listHeldMoves()[0].status, "interrupted");
    holding.clearHeldMoves();
    for (const table of ["managed_profile_moves", "managed_profile_runs", "managed_profile_imported", "managed_profile_pause"]) assert.equal(count(table), 0, table);
  });
});

// ---- What happens to changes made while paused, on every path that sends --------------------------------------------

const waitingRows = () => all("SELECT id FROM watch_history WHERE sync_dispatch_telemetry LIKE '%Waiting: syncing%'").length;
const drain = async () => drainManagedMove(await loadMediaConfig(), createLoopStore(), quiet);
const embyHasDig = ({ url }) => (/Items/.test(url) ? { Items: [{ Id: "5", Type: "Movie", Name: "Dig", ProviderIds: { Tmdb: "100", Imdb: "tt0100" }, UserData: { Played: false, PlaybackPositionTicks: 0 }, RunTimeTicks: 36_000_000_000 }], TotalRecordCount: 1 } : {});
const admin = () => ({ [sessionCookieName()]: signSession("rootadmin") });

function request({ method = "POST", path = "", body = {}, query = {}, cookies = {} } = {}) {
  const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin", "content-type": "application/json" };
  return { method, path: `/api/${path}`, originalUrl: `/api/${path}`, url: `/api/${path}`, headers, query, cookies, ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" },
    body: Buffer.from(JSON.stringify(body)), get: (name) => headers[String(name).toLowerCase()] || "" };
}
function response() {
  return { statusCode: 200, body: null, headersSent: false, setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, end() { return this; }, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }, send(body) { this.body = typeof body === "string" && body ? JSON.parse(body) : body; return this; } };
}

for (const label of ["its ID", "its name", "no label"]) test(`a play waiting for the new account, saved with ${label}, reaches it after the move, older ones do not`, async () => {
  const name = newUser();
  await inside(name, async () => {
    const plexId = addPlex();
    emptyAccounts();
    plektPlay(Date.now() - 40 * DAY, { source: "emby", title: "Older", tmdb_id: "8", imdb_id: "", sync_dispatch_telemetry: "Origin: emby\nDispatch status: partial\nTarget plex status: error - Request failed with 500\nTarget trakt status: skipped - x" });
    pause.beginManagedMovePause("m1", [plexId]);
    await applyWatchedTransition({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, await loadMediaConfig(), createLoopStore());
    assert.equal(waitingRows(), 1);
    // Each way of recording a watch writes the server into the saved line in its own form.
    if (label !== "its ID") db.prepare("UPDATE watch_history SET sync_dispatch_json=NULL, sync_dispatch_telemetry=? WHERE title='Dig'").run(`Origin: manual\nDispatch status: pending\nPlex${label === "its name" ? " [Home]" : ""} status: pending - ${pause.WAITING_DETAIL}`);
    invalidateHistoryDerivedCaches("test");
    pause.endManagedMovePause(Date.now() + 1000);
    assert.equal(await drain(), true);
    assert.deepEqual(writes().map(({ url }) => new URL(url)).map((url) => [url.pathname, url.searchParams.get("key")]), [["/:/scrobble", "10"]], "the waiting play only, once");
    assert.equal(waitingRows(), 0);
  });
});

test("a server that is gone when the pause ends closes its waiting line instead of being retried for ever", async () => {
  const name = newUser();
  await inside(name, async () => {
    const embyId = addEmby();
    network.emby = embyHasDig;
    pause.beginManagedMovePause("m1");
    await applyWatchedTransition({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, await loadMediaConfig(), createLoopStore());
    db.prepare("DELETE FROM media_connections WHERE id=?").run(embyId);
    pause.endManagedMovePause();
    const started = Date.now();
    assert.equal(await drain(), true);
    assert.ok(Date.now() - started < 10_000);
    assert.equal(waitingRows(), 0);
    assert.match(history()[0].sync_dispatch_telemetry, /status: skipped - This server is no longer a destination/);
    assert.deepEqual(writes(), []);
  });
});

test("a server that fails when the pause ends keeps its line and moves to the ordinary retry times", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    network.emby = embyHasDig;
    pause.beginManagedMovePause("m1");
    await applyWatchedTransition({ ...filmMedia(), source: "manual", watched_at: new Date().toISOString() }, await loadMediaConfig(), createLoopStore());
    pause.endManagedMovePause();
    network.onRequest = ({ method }) => { if (method === "POST") throw new Error("connection reset"); };
    assert.equal(await drain(), true);
    const [row] = history();
    assert.match(row.sync_dispatch_telemetry, /status: error/);
    assert.ok(row.sync_retry_count === 1 && row.sync_next_retry_at > Date.now());
  });
});

test("a play made while paused reaches Trakt and Simkl once afterwards, and nothing from the move does", async () => {
  const name = newUser();
  await inside(name, async () => {
    for (const provider of ["trakt", "simkl"]) saveTrackerConnection({ provider, clientId: "c", remoteUserId: "kid", accessToken: "t", refreshToken: "r", accessTokenExpiresAt: Date.now() + DAY });
    const moveId = hold([film(BASE), part(BASE + DAY)]);
    await move(name, moveId);
    assert.equal(count("tracker_write_intents"), 0);
    await applyWatchedTransition({ ...filmMedia({ title: "Live", ids: { tmdb: "900" } }), source: "manual", watched_at: new Date().toISOString() }, await loadMediaConfig(), createLoopStore());
    await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), quiet);
    const toTrackers = () => writes().filter(({ url }) => /api\.(?:trakt\.tv|simkl\.com)/.test(url));
    assert.deepEqual(toTrackers(), []);
    assert.equal(waitingRows(), 1);
    await mover.finishManagedMove({ userName: name, moveId });
    const now = new Date().toISOString();
    network.tracker = ({ url, method }) => (/trakt\.tv\/sync\/history\//.test(url) ? [] : /sync\/activities/.test(url) ? { all: now, movies: { all: now }, tv_shows: { all: now }, anime: { all: now } }
      : method === "POST" ? { added: { movies: 1, shows: [], episodes: 0, statuses: [] }, not_found: { movies: [], shows: [], episodes: [] } } : {});
    const bodies = [];
    network.onRequest = ({ url, method, body }) => { if (method === "POST" && /\/sync\/history(?:\?|$)/.test(url)) bodies.push([new URL(url).hostname, String(body)]); };
    assert.equal(await drain(), true);
    db.prepare("UPDATE tracker_write_intents SET due_at=0 WHERE status IN ('pending','retry')").run();
    await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), quiet);
    assert.deepEqual(bodies.map(([host]) => host).sort(), ["api.simkl.com", "api.trakt.tv"]);
    for (const [, body] of bodies) { assert.match(body, /900/); assert.doesNotMatch(body, /tt0100|"tvdb":200/); }
    assert.equal(waitingRows(), 0);
  });
});

for (const [label, send] of [
  ["an unwatch", (config) => syncMediaUnplayedPlaystate({ ...filmMedia(), source: "manual" }, config, createLoopStore())],
  ["a position", (config) => syncMediaProgress({ ...filmMedia(), source: "manual", positionMs: 600_000, durationMs: 3_600_000, progress: 17 }, config, createLoopStore())],
]) {
  test(`a pause that starts while ${label} is being sent leaves it waiting`, async () => {
    const name = newUser();
    await inside(name, async () => {
      addEmby();
      network.emby = (sent) => { if (!pause.isManagedMovePaused()) pause.beginManagedMovePause("m1"); return embyHasDig(sent); };
      const summary = await send(await loadMediaConfig());
      assert.deepEqual(writes(), []);
      assert.equal(summary.status, "pending", JSON.stringify(summary));
      assert.ok(summary.targetStates.every((state) => pause.isWaitingDetail(state.detail)));
    });
  });
}

test("an item added to a library is not marked from the move, or while paused", async () => {
  const name = newUser();
  await inside(name, async () => {
    const plexId = addPlex();
    addEmby();
    const live = { Id: "6", Type: "Movie", Name: "Live", ProviderIds: { Tmdb: "900" }, UserData: { Played: false } };
    network.emby = ({ url }) => (/900|Live|Items\/6/.test(url) ? { ...live, Items: [live], TotalRecordCount: 1 } : embyHasDig({ url }));
    const added = { ...filmMedia({ title: "Live", ids: { tmdb: "900" } }), source: "emby", itemId: "6" };
    const moveId = hold([film(BASE)]);
    await move(name, moveId, { connectionIds: [plexId] });
    plektPlay(BASE, { title: "Live", tmdb_id: "900", imdb_id: "" });
    upsertPlaystateForMediaSync(added, "watched", new Date(BASE).toISOString());
    assert.equal((await applyWatchedStateToNewItem(added)).reason, pause.PAUSED_MESSAGE);
    await mover.finishManagedMove({ userName: name, moveId });
    assert.match((await applyWatchedStateToNewItem({ ...filmMedia(), source: "emby", itemId: "5" })).reason, /not sent by itself/);
    assert.match((await applyWatchedStateToNewItem({ ...added, source: "plex", itemId: "10", sourceConnectionId: plexId })).reason, /not sent by itself/, "an older play does not go to the new account");
    assert.deepEqual(writes(), []);
    assert.equal((await applyWatchedStateToNewItem(added)).applied, true, "an ordinary play still goes to an ordinary server");
    assert.equal(writes().length, 1);
  });
});

test("the Up Next refresh does not restamp a previous episode that came from the move", async () => {
  const name = newUser();
  await inside(name, async () => {
    const episodes = [1, 2, 3].map((episode) => ({ Id: `e${episode}`, Type: "Episode", Name: `E${episode}`, SeriesName: "Show", ParentIndexNumber: 1, IndexNumber: episode, PremiereDate: "2019-06-28",
      UserData: { Played: episode < 3, PlaybackPositionTicks: 0, LastPlayedDate: "2024-03-11T20:00:00.000Z" } }));
    network.emby = ({ url }) => (/AnyProviderIdEquals/i.test(url) ? { Items: [{ Id: "s", Type: "Series", Name: "Show", ProviderIds: { Tvdb: "200" } }] } : /Resume|NextUp|IsResumable/i.test(url) ? { Items: [], TotalRecordCount: 0 } : { Items: episodes, TotalRecordCount: 3 });
    const embyId = addEmby();
    const refresh = async () => refreshProviderRail({ provider: "emby", config: await loadMediaConfig(),
      targets: [{ providerItemId: "e3", item: { media_type: "episode", title: "Show - S01E03", show_title: "Show", season: 1, episode: 3, show_tvdb_id: "200", tvdb_id: "200", position_ms: 0 } }] });
    const moveId = hold([part(BASE)]);
    await move(name, moveId);
    await mover.finishManagedMove({ userName: name, moveId });
    let result = await refresh();
    assert.match(result.results[0].reason, /before this person moved/, JSON.stringify(result.results));
    assert.deepEqual(writes(), []);
    // Watched some other way before the move, on the account the move made.
    db.prepare("DELETE FROM managed_profile_imported").run();
    db.prepare("INSERT INTO managed_profile_connections(connection_id,move_id,started_at,ended_at) VALUES(?,'m',1,?)").run(embyId, Date.now());
    result = await refresh();
    assert.match(result.results[0].reason, /before this person moved/, JSON.stringify(result.results));
    assert.deepEqual(writes(), []);
    db.prepare("DELETE FROM managed_profile_connections").run();
    result = await refresh();
    assert.doesNotMatch(String(result.results[0].reason), /before this person moved/, "the rule, not something else, held it back");
    assert.ok(writes().length > 0, JSON.stringify(result.results));
  });
});

test("the server refuses whole sync jobs for the paused user only, and marking a title still works", async () => {
  const name = newUser();
  const other = newUser();
  const call = async (user, path, options = {}) => {
    const res = response();
    await inside(user, () => dispatch(request({ path, cookies: admin(), ...options }), res));
    return res;
  };
  inside(name, () => { addEmby(); pause.beginManagedMovePause("m1"); });
  for (const path of ["force-sync", "tautulli/import", "wipe-data", "up-next/sync"]) {
    const refused = await call(name, path);
    assert.deepEqual([refused.statusCode, refused.body.code], [409, pause.PAUSED_CODE], path);
    assert.notEqual((await call(name, path, { cookies: {} })).body?.code, pause.PAUSED_CODE, "nobody signed out learns of the pause");
  }
  assert.notEqual((await call(other, "up-next/sync")).body?.code, pause.PAUSED_CODE);
  const marked = await call(name, "manual-watch", { body: [{ title: "Dig", media_type: "movie", tmdb_id: "100", imdb_id: "tt0100", watched_at: new Date().toISOString() }] });
  assert.equal(marked.statusCode, 200, JSON.stringify(marked.body));
  inside(name, () => { assert.equal(count("watch_history"), 1); assert.equal(waitingRows(), 1); });
  assert.deepEqual(writes(), []);
});

test("the routes preview, show and finish a move, for the install administrator only", async () => {
  const name = newUser();
  const moveId = inside(name, () => hold([film(BASE), film(BASE + 10 * DAY)]));
  const call = async (action, body = {}, cookies = admin()) => { const res = response(); await handleManagedProfileMoves(request({ method: action === "status" ? "GET" : "POST", body: { user: name, moveId, ...body }, query: { user: name }, cookies }), res, action, noRead); return res; };
  const user = { [sessionCookieName()]: signSession(name, { role: "user", activeUser: name }) };
  for (const action of ["preview", "start", "continue", "finish", "cancel"]) for (const cookies of [{}, user]) assert.ok([401, 403].includes((await call(action, {}, cookies)).statusCode), action);
  const preview = await call("preview");
  assert.equal(preview.body.counts.add, 2);
  assert.equal((await call("start", { revision: preview.body.revision })).body.code, "NOT_CONNECTED", "no move without the new account");
  assert.equal((await call("finish")).statusCode, 404);
  await assert.rejects(mover.startManagedMove({ importOnly: true, userName: name, moveId, revision: "old" }, noRead), { code: "PREVIEW_CHANGED" });
  await mover.startManagedMove({ importOnly: true, userName: name, moveId, revision: preview.body.revision }, noRead);
  let run;
  for (let i = 0; i < 300 && run?.status !== "imported"; i += 1) { await new Promise((resolve) => setTimeout(resolve, 20)); run = (await call("status")).body.moves[0].run; }
  assert.deepEqual([run.status, run.paused, run.counts.added], ["imported", true, 2]);
  assert.equal((await call("finish")).body.run.status, "finished");
  inside(name, () => assert.equal(pause.isManagedMovePaused(), false));
});

test("an unfinished first sync blocks a move", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(BASE)]);
    const { revision } = await mover.previewManagedMove({ userName: name, moveId });
    saveInitialSync({ id: "first", status: "running", startedAt: Date.now(), destinations: [{ key: "server:x", kind: "server", status: "running" }] });
    await assert.rejects(mover.startManagedMove({ importOnly: true, userName: name, moveId, revision }, noRead), { code: "FIRST_SYNC_UNFINISHED" });
    assert.equal(pause.managedMovePause(), null);
    assert.equal(count("watch_history"), 0);
  });
});

test("an Up Next job queued by a real play does not stop Continue", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(BASE)]);
    assert.equal((await move(name, moveId, { deps: { backup: async () => { throw new Error("disk full"); } } })).ok, false);
    enqueueBackgroundJob("up_next_sync", {});
    const { done } = await mover.continueManagedMove({ userName: name, moveId }, noRead);
    assert.equal((await done).ok, true);
    await mover.cancelManagedMove({ userName: name, moveId });
  });
});

test("a full backup and restore brings back the plays and the ledger, never the pause", async () => {
  const name = newUser();
  await inside(name, async () => {
    const plexId = addPlex();
    const moveId = hold([film(BASE), film(BASE + DAY)]);
    await move(name, moveId, { connectionIds: [plexId] });
    fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
    const filePath = path.join(FULL_BACKUPS_DIR, "plekt-backup-20261225T000000Z.encrypted.json");
    writeEncryptedPlektBackup(filePath, "correct horse battery staple");
    await mover.cancelManagedMove({ userName: name, moveId });
    db.prepare("DELETE FROM watch_history").run();
    db.prepare("DELETE FROM managed_profile_imported").run();
    const job = await runPlektRestore({ filePath, passphrase: "correct horse battery staple" });
    assert.equal(job.status, "complete", job.error);
    assert.equal(count("watch_history"), 2);
    assert.equal(count("managed_profile_imported"), 2);
    assert.equal(pause.managedMovePause(), null, "a restored database never starts paused");
    assert.deepEqual(pause.managedMoveConnectionIds(), [plexId], "repair still leaves the new account alone");
    assert.equal((await mover.previewManagedMove({ userName: name, moveId })).counts.already, 2, "nothing can be imported twice");
  });
});

test("Plex notifications from the new account do nothing in the pause, and its empty state removes nothing afterwards", async () => {
  const name = newUser();
  await inside(name, async () => {
    const plexId = addPlex();
    emptyAccounts();
    const moveId = hold([film(BASE)]);
    await move(name, moveId, { connectionIds: [plexId] });
    const config = await loadMediaConfig();
    const notify = (patch) => handlePlexLibraryItemChange("10", { ...plexFilm, ...patch }, { connectionId: plexId, config: { ...config.plex, connectionId: plexId } });
    const states = [{ viewCount: 0 }, { viewCount: 0, viewOffset: 600_000, duration: 3_600_000 }, { viewCount: 1, lastViewedAt: Math.floor(Date.now() / 1000) }];
    network.requests.length = 0;
    for (const state of states) await notify(state);
    assert.deepEqual([count("watch_history"), count("playback_progress"), getPlaystateForMediaSync(filmMedia()).state], [1, 0, "watched"]);
    assert.equal(network.requests.length, 0, "not even looked at");
    await mover.finishManagedMove({ userName: name, moveId });
    for (const state of states.slice(0, 2)) await notify(state);
    assert.equal(count("watch_history"), 1);
    assert.equal(getPlaystateForMediaSync(filmMedia()).state, "watched");
    assert.deepEqual(writes(), []);
  });
});

test("Plekt does not put a server right about an imported title by itself, but a send somebody asked for works", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    network.emby = embyHasDig;
    const moveId = hold([film(BASE)]);
    await move(name, moveId);
    await mover.finishManagedMove({ userName: name, moveId });
    const config = await loadMediaConfig();
    const summary = await syncCanonicalPlaystate(filmMedia(), config, createLoopStore(), "watched", { automatic: true });
    assert.equal(summary.status, "skipped");
    assert.deepEqual(writes(), []);
    await syncCanonicalPlaystate({ ...filmMedia(), syncIntent: "manual" }, config, createLoopStore(), "watched");
    assert.equal(writes().length, 1);
  });
});
