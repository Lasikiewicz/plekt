// A watch restored from the "removed watches" check stays in Plekt: one test for every path that sends watched state.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-lost-outbound-");
process.env.API_KEY = "lost-watch-outbound-key-1234567890";
const { db, toJson } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { recordWatchAuditEvent } = await import("../server/src/utils/watchAudit.js");
const { listLostWatches, restoreLostWatches } = await import("../server/src/utils/lostWatches.js");
const { HELD_DETAIL, isRestoredOnly, isRestoreHeldShow, restoredOnlyEpisodes, restoredWatchIds } = await import("../server/src/utils/lostWatchHolds.js");
const { markPlexPlayed } = await import("../server/src/utils/plexClient.js");
const { markEmbyPlayed, markEmbyUnplayed } = await import("../server/src/utils/embyClient.js");
const { markJellyfinPlayed } = await import("../server/src/utils/jellyfinClient.js");
const { markSiloPlayed } = await import("../server/src/utils/siloWriteback.js");
const { markPlayed } = await import("../server/src/utils/syncWizardProviderOps.js");
const { syncMediaPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const { dispatchTrackerWatchState, dispatchTraktWatchStateBatch, primeTrackerWatchStateIntents, replayTraktWatchHistory } = await import("../server/src/utils/trackerDispatcher.js");
const { localWatchedItems } = await import("../server/src/utils/trackers/fullSync.js");
const { listCanonicalWatchedItems } = await import("../server/src/utils/libraryForceSync.js");
const { buildForceSyncPlan } = await import("../server/src/utils/forceSyncPlanner.js");
const { plektWatchedItems } = await import("../server/src/utils/syncWizardTrackerDiff.js");
const { readReconciliationSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const { planShowTraktReplace } = await import("../server/src/utils/showTraktReplace.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { finishedMirrorShows } = await import("../server/src/utils/upNextMirror.js");
const { executeForceSyncPlan } = await import("../server/src/utils/forceSyncExecutor.js");
const { confirmSyncPlan, createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const { handleFullSyncWatchstates } = await import("../server/src/routes/media.js");
const { flushShowProgressUpdates } = await import("../server/src/utils/showProgressCache.js");
const { clearAppWatchstates, pushRestoredStateToApps } = await import("../server/src/routes/backups.js");

const FILM = "Брат";
const OTHER_FILM = "Сестра";
const SHOW = "Кухня";
const AT = "2026-05-17T20:30:00.000Z";
const LATER = "2026-09-01T20:30:00.000Z";
const EMBY = { baseUrl: "http://emby.test", apiKey: "k", userId: "u" };
const JELLYFIN = { baseUrl: "http://jelly.test", apiKey: "k", userId: "u" };
const PLEX = { baseUrl: "http://plex.test", token: "t" };

const requests = [];
const realFetch = globalThis.fetch;
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const library = [
  { Id: "brat", Type: "Movie", Name: FILM, ProviderIds: {}, UserData: { Played: false } },
  { Id: "sestra", Type: "Movie", Name: OTHER_FILM, ProviderIds: {}, UserData: { Played: false } },
];
let serverItems = library;
const fakeFetch = async (input, options = {}) => {
  const url = new URL(String(input?.url || input));
  const method = String(options.method || "GET").toUpperCase();
  requests.push({ method, host: url.host, path: url.pathname, body: String(options.body || "") });
  if (url.pathname.endsWith("/tv/800/external_ids")) return json({ tvdb_id: 801 });
  if (url.host.includes("trakt")) return json(method === "POST" ? { added: { movies: 1, episodes: 1 }, not_found: {} } : []);
  return method === "GET" ? json({ Items: serverItems, TotalRecordCount: serverItems.length }) : json({});
};
const writes = () => requests.filter((request) => request.method !== "GET");

beforeEach(() => {
  for (const table of ["watch_history", "playstate", "watch_audit_events", "lost_watch_candidates", "runtime_state", "tracker_write_intents", "tracker_connections", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  requests.length = 0;
  serverItems = library;
  globalThis.fetch = fakeFetch;
});
test.after(() => { globalThis.fetch = realFetch; });

// A row as 2.8.0 stored it (every non-Latin title under one key), removed by another title's unwatch.
function remove(record) {
  const key = record.media_type === "movie" ? "movie:none:none:title:-" : `episode:${record.season}:${record.episode}:title:-`;
  const { id } = repo.insertWatchRecordSync({ watched_at: AT, source: "jellyfin", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: settled", ...record }, { plektOnly: true });
  db.prepare("UPDATE watch_history SET media_key = ? WHERE id = ?").run(key, id);
  repo.deleteWatchRecordByIdSync(id);
  recordWatchAuditEvent({ eventType: "history_state_recorded", action: "unwatched", mediaKey: key, mediaType: record.media_type,
    title: record.media_type === "movie" ? "Тайна" : record.title.replace(record.show_title, "Сваты"), season: record.season, episode: record.episode, source: "manual" });
}
async function restore({ film = true, episode = true } = {}) {
  if (film) remove({ title: FILM, media_type: "movie" });
  if (episode) remove({ title: `${SHOW} - S01E01`, show_title: SHOW, media_type: "episode", season: 1, episode: 1 });
  await restoreLostWatches(listLostWatches().rows.map((row) => row.id));
  requests.length = 0;
}
const realWatch = (record) => repo.insertWatchRecordSync({ watched_at: LATER, source: "manual", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: settled", ...record }, { plektOnly: true });
const film = (title = FILM, patch = {}) => ({ type: "movie", title, ids: {}, isValid: true, source: "manual", syncIntent: "live", ...patch });
const episode = (patch = {}) => ({ type: "episode", title: `${SHOW} - S01E01`, showTitle: SHOW, season: 1, episode: 1, ids: {}, isValid: true, source: "manual", syncIntent: "live", ...patch });
const connectTrakt = () => saveTrackerConnection({ provider: "trakt", status: "connected", remoteUserId: "user-1", remoteUsername: "tester", clientId: "client",
  clientSecret: "secret", accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 3_600_000, initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now() });

test("the restore marks its rows and they are recognised without the candidate list", async () => {
  await restore();
  assert.equal(restoredWatchIds().size, 2);
  db.prepare("DELETE FROM lost_watch_candidates").run(); // a backup of watch history alone does not carry the list
  assert.equal(restoredWatchIds().size, 2);
  assert.equal(isRestoredOnly(film()), true);
  assert.equal(isRestoredOnly(episode()), true);
});

test("a restored watch is matched by ID too, and a same-named title with other ids stays apart", async () => {
  await restore();
  db.prepare("UPDATE watch_history SET tmdb_id = '10', tvdb_id = '20'").run();
  assert.equal(isRestoredOnly(film("Brother", { ids: { tmdb: "10" } })), true);
  assert.equal(isRestoredOnly(film(FILM, { ids: { tmdb: "11" } })), false);
  assert.equal(isRestoredOnly(episode({ ids: { tmdb: "11", tvdb: "21" } })), false);
  assert.equal(isRestoredOnly(episode({ ids: { tmdb: "11" } })), false, "a differing id and no shared one is another show");
  assert.equal(isRestoredOnly(episode({ ids: { tvdb: "21" } })), false);
  assert.equal(isRestoredOnly(episode({ ids: { tmdb: "11", tvdb: "20" } })), true, "a shared id cannot be told apart");
  assert.equal(isRestoredOnly(episode({ ids: { imdb: "tt9" } })), true, "no id in common kind cannot be told apart");
  assert.equal(isRestoredOnly(episode()), true, "no ids cannot be told apart");
  // A real watch of the other film of that name does not release this one.
  realWatch({ title: FILM, media_type: "movie", tmdb_id: "11" });
  assert.equal(isRestoredOnly(film(FILM)), false, "an id-less send of that name now has a real watch behind it");
  assert.equal(isRestoredOnly(film(FILM, { ids: { tmdb: "10" } })), true);
});

test("a same-named show with other ids is not held for the restored one", async () => {
  await restore({ film: false });
  db.prepare("UPDATE watch_history SET tmdb_id = '10', tvdb_id = '20'").run();
  const card = (ids = {}) => ({ media_type: "episode", show_title: SHOW, tmdb_id: "999", ...ids });
  const other = { show_tmdb_id: "11", show_tvdb_id: "21" };
  assert.equal(isRestoreHeldShow(card(other)), false, "Up Next card of the other show");
  assert.equal(isRestoreHeldShow(card({ show_tmdb_id: "10" })), true);
  assert.equal(isRestoreHeldShow(card()), true, "no show ids cannot be told apart");
  assert.equal(isRestoreHeldShow({ title: SHOW, tmdb_id: "11", tvdb_id: "21" }), false, "library show with other ids");
  assert.equal(restoredOnlyEpisodes({ title: SHOW, tmdb_id: "11", tvdb_id: "21" }), 0);
  assert.equal(restoredOnlyEpisodes({ title: SHOW, tmdb_id: "10" }), 1);
  assert.equal(restoredOnlyEpisodes({ title: SHOW }), 1);
  // A newer watch of the other show does not release this one's hold; one of this show does.
  const newer = (ids) => {
    realWatch({ title: `${SHOW} - S01E02`, show_title: SHOW, media_type: "episode", season: 1, episode: 2, ...ids });
    db.prepare("UPDATE watch_history SET created_at = created_at + 5 WHERE title LIKE '%S01E02'").run();
  };
  newer({ tmdb_id: "11", tvdb_id: "21" });
  assert.equal(isRestoreHeldShow(card({ show_tmdb_id: "10" })), true);
  newer({ tmdb_id: "10", watched_at: "2026-09-02T20:30:00.000Z" });
  assert.equal(isRestoreHeldShow(card({ show_tmdb_id: "10" })), false);
});

const DELIVERY = {
  "Plex scrobble": (media) => markPlexPlayed(PLEX, media),
  "Emby played": (media) => markEmbyPlayed(EMBY, media),
  "Jellyfin played": (media) => markJellyfinPlayed(JELLYFIN, media),
  "Silo played": (media) => markSiloPlayed(media, { baseUrl: "http://silo.test", apiKey: "k" }, { config: {} }),
};
for (const [name, send] of Object.entries(DELIVERY)) {
  test(`delivery: ${name} sends no restored watch`, async () => {
    await restore();
    for (const media of [film(), episode()]) {
      assert.equal((await send(media)).details, HELD_DETAIL);
    }
    assert.deepEqual(requests, []);
    const control = await send(film(OTHER_FILM)).catch((error) => ({ error }));
    assert.notEqual(control.details, HELD_DETAIL);
  });
}

test("delivery: the by-id writes of the setup transfer send no restored watch or date", async () => {
  await restore({ episode: false });
  for (const provider of ["plex", "emby", "jellyfin", "silo"]) {
    assert.equal((await markPlayed(provider, provider === "plex" ? PLEX : EMBY, { itemId: "brat", media: film(), playedAt: AT })).details, HELD_DETAIL);
  }
  assert.deepEqual(requests, []);
  await markPlayed("emby", EMBY, { itemId: "sestra", media: film(OTHER_FILM), playedAt: LATER });
  assert.equal(writes().length, 1);
});

test("a later real watch and a later unwatch are sent as usual, the restored date never is", async () => {
  await restore({ episode: false });
  await markEmbyUnplayed(EMBY, film());
  assert.equal(writes().length, 1, "an unwatch is not held");
  requests.length = 0;
  realWatch({ title: FILM, media_type: "movie" });
  assert.equal(isRestoredOnly(film(FILM, { watched_at: LATER })), false);
  assert.equal(isRestoredOnly(film(FILM, { watched_at: AT })), true);
  assert.equal((await markEmbyPlayed(EMBY, film(FILM, { watched_at: AT }))).details, HELD_DETAIL);
  assert.deepEqual(requests, []);
  await markEmbyPlayed(EMBY, film(FILM, { watched_at: LATER }));
  assert.equal(writes().length, 1);
});

test("orchestrator: manual, Force Sync, retry and backup-restore sends are all held", async () => {
  await restore();
  const config = { emby: EMBY, jellyfin: JELLYFIN };
  connectTrakt();
  for (const source of ["manual", "force_sync", "restore", "plex"]) {
    const summary = await syncMediaPlaystate(film(FILM, { source }), config, createLoopStore());
    assert.equal(summary.details, HELD_DETAIL, source);
  }
  assert.deepEqual(requests, []);
  assert.equal(db.prepare("SELECT COUNT(*) FROM loop_keys").pluck().get(), 0, "no echo claim for a write never made");
});

test("trackers: single, batch, queued intent and restore replay send no restored watch", async () => {
  await restore();
  connectTrakt();
  const single = await dispatchTrackerWatchState(film(), "watched");
  assert.deepEqual(single.map((entry) => [entry.target, entry.status, entry.detail]), [["trakt", "skipped", HELD_DETAIL]]);
  const batch = await dispatchTraktWatchStateBatch([film(), episode()], "watched");
  assert.deepEqual(batch.results.map((entry) => entry.detail), [HELD_DETAIL, HELD_DETAIL]);
  assert.equal(await primeTrackerWatchStateIntents([{ media: film(), state: "watched" }, { media: episode(), state: "watched" }]), 0);
  const replay = await replayTraktWatchHistory(db.prepare("SELECT * FROM watch_history").all());
  assert.equal(replay.replayed || 0, 0);
  assert.deepEqual(writes(), []);
});

test("planners: no send list holds a restored watch or its date", async () => {
  await restore();
  realWatch({ title: `${SHOW} - S01E01`, show_title: SHOW, media_type: "episode", season: 1, episode: 1, tmdb_id: "46260" });
  // Tracker Full Sync (and the Simkl runner that reads it): the film is absent, the episode has its real date.
  assert.deepEqual(localWatchedItems().map((item) => [item.title, item.watched_at]), [[`${SHOW} - S01E01`, LATER]]);
  // Library sync, Initial sync transfer and "send my history".
  assert.equal((await listCanonicalWatchedItems()).some((item) => item.title === FILM), false);
  // Initial sync tracker comparison.
  const items = plektWatchedItems(readReconciliationSnapshot(db, { tenantId: "" })).items;
  assert.deepEqual(items.map((item) => [item.title, item.firstWatchedAt]), [[`${SHOW} - S01E01`, LATER]]);
});

test("planners: a Force Sync preview lists no mark for a restored watch", async () => {
  await restore({ episode: false });
  const server = { title: FILM, type: "movie", ids: {}, source: "plex", isPlayed: false, progressOnly: false, itemId: "brat" };
  const input = () => ({ itemsByServer: { plex: [], emby: [], jellyfin: [] }, scannedServers: ["emby"], historyRows: db.prepare("SELECT * FROM watch_history").all(), server });
  assert.deepEqual(buildForceSyncPlan(input()).actions.map((action) => action.kind), ["mark_played"], "control");
  assert.deepEqual(buildForceSyncPlan({ ...input(), neverSend: isRestoredOnly }).actions, []);
});

test("Trakt show replace leaves a restored play out of the plan", async () => {
  await restore({ film: false });
  const day = (offset) => new Date(Date.UTC(2002, 9, 3) + offset * 7 * 86400000).toISOString().slice(0, 10);
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id, tvdb_id, title, details, updated_at_ms) VALUES (?, ?, ?, ?, ?)").run("series_78857", "78857", SHOW,
    toJson({ id: 78857, name: SHOW, status: { name: "Ended" }, seasons: [], episodes: [1, 2, 3].map((n) => ({ seasonNumber: 1, number: n, aired: day(n - 1) })) }), Date.now());
  db.prepare("INSERT OR REPLACE INTO tmdb_season_cache (id, tmdb_id, season_number, show_status, details, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)").run("46260_1", "46260", 1, null,
    toJson({ episodes: [1, 2, 3].map((n) => ({ episode_number: n, air_date: day(n - 1) })) }), Date.now());
  setShowSeasonSource("78857", "tmdb", { rowNumbering: "tvdb" });
  const restoredRow = db.prepare("SELECT * FROM watch_history").get();
  const real = realWatch({ title: `${SHOW} - S01E02`, show_title: SHOW, media_type: "episode", season: 1, episode: 2, tvdb_id: "78857", tmdb_id: "46260" });
  const show = { title: SHOW, tmdb_id: "46260", episodes: [restoredRow, db.prepare("SELECT * FROM watch_history WHERE id = ?").get(real.id)] };
  const plan = await planShowTraktReplace({ show, tvdbId: "78857", tmdbId: "46260" });
  assert.deepEqual(plan.moves.flatMap((move) => move.ids), [real.id]);
});

test("a restored episode does not complete a show for Mirror", async () => {
  const own = "Сказка"; // not a name an earlier test left in the show cache
  const synopsis = Number(fs.readFileSync(new URL("../server/src/utils/tmdbGateway.js", import.meta.url), "utf8").match(/const TV_SYNOPSIS_LANGUAGE_VERSION = (\d+)/)[1]);
  const details = { id: 800, name: own, status: "Ended", number_of_episodes: 2, external_ids: { tvdb_id: 801 }, tv_synopsis_language_version: synopsis, tv_synopsis_language_checked_at_ms: Date.now() };
  db.prepare("INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, tvdb_id, media_type, title, details, status, schema_version, updated_at_ms) VALUES ('tv_800', '800', '801', 'tv', ?, ?, 'Ended', 999, ?)")
    .run(own, JSON.stringify(details), Date.now());
  const watch = (number) => repo.insertWatchRecord({ title: `${own} - S01E0${number}`, show_title: own, media_type: "episode", season: 1, episode: number,
    tmdb_id: "800", tvdb_id: "801", watched_at: LATER, source: "manual", sync_action: "watched" }, { prefetch: false });
  remove({ title: `${own} - S01E01`, show_title: own, media_type: "episode", season: 1, episode: 1, tmdb_id: "800", tvdb_id: "801" });
  await restoreLostWatches([listLostWatches().rows[0].id]);
  await watch(2); // releases the show hold, as the review found
  const finished = async () => {
    await flushShowProgressUpdates();
    return (await finishedMirrorShows()).map((show) => String(show.show_tmdb_id));
  };
  const counted = async () => (await flushShowProgressUpdates(), await repo.getCachedShows()).map((show) => [Number(show.episode_count), Number(show.total_episodes)]);
  await finished();
  assert.deepEqual(await counted(), [[2, 2]], "Plekt itself counts both");
  assert.deepEqual(await finished(), []);
  await watch(1);
  assert.deepEqual(await finished(), ["800"], "control: a real watch of it completes the show");
});

test("authoritative backup restore: neither pushes a restored watch nor unmarks it on the server", async () => {
  await restore({ episode: false });
  const config = { emby: EMBY, plex: { disabled: true }, jellyfin: { disabled: true } };
  const result = await pushRestoredStateToApps(config, () => {});
  assert.equal(result.total, 0);
  assert.deepEqual(writes(), []);
  serverItems = library.map((item) => ({ ...item, UserData: { Played: true } }));
  const log = [];
  await clearAppWatchstates(config, (line) => log.push(line));
  assert.deepEqual(writes().map((request) => request.path.split("/").pop()), ["sestra"]);
  assert.ok(log.some((line) => line.includes("restored in Plekt only")), log.join("\n"));
});

const claims = () => db.prepare("SELECT COUNT(*) FROM loop_keys").pluck().get();

test("the scheduled Force Sync makes no echo claim and counts nothing for a restored watch", async () => {
  await restore();
  serverItems = [];
  const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
  const { runForceSync } = await import("../server/src/utils/forceSyncRun.js");
  await saveMediaConfig({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: EMBY });
  const result = await runForceSync(() => {});
  assert.deepEqual(writes(), []);
  assert.equal(claims(), 0, "no echo claim for a write never made");
  assert.equal(result.stats.propagatedUpdates, 0);
});

test("a Force Sync plan that lists a restored watch makes no echo claim for it", async () => {
  await restore({ episode: false });
  const plan = buildForceSyncPlan({ itemsByServer: { emby: [] }, scannedServers: ["emby"], historyRows: db.prepare("SELECT * FROM watch_history").all(), config: { emby: EMBY } });
  assert.deepEqual(plan.actions.map((action) => action.kind), ["mark_played"], "control");
  const record = createSyncPlanRecord(plan);
  confirmSyncPlan(record.id);
  const result = await executeForceSyncPlan(record.id, { emby: EMBY });
  assert.deepEqual(writes(), []);
  assert.equal(claims(), 0);
  assert.equal(result.skippedActions, 1);
});

test("the Initial sync plan leaves restored watches out", async () => {
  await restore();
  const silo = { connectionId: "silo-1", provider: "silo", serverName: "Silo Box", serverId: "srv-silo", writebackConfigured: true };
  let planned;
  await executeServerInitialSync({ connectionId: "silo-1", mode: "plekt_source_of_truth", confirmed: true }, {
    config: { libraryMonitoring: true, connections: { "silo-1": { ...silo, baseUrl: "http://silo.test", profileId: "p", apiKey: "k", libraryMonitoring: { serverId: "srv-silo", selectedIds: ["3"], updatedAt: 1 } } } },
    deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], scannedServers: ["silo"], scannedConnections: [{ ...silo, targetKey: "silo-1" }], itemsByConnection: { "silo-1": [] } }),
      createSyncPlanRecord: (plan) => { planned = plan; return { id: "restored-plan", summary: plan.summary }; },
      confirmSyncPlan: () => ({ ok: true }),
      executeForceSyncPlan: async () => ({ success: true }),
      syncMediaProgress: async () => ({ status: "success" }),
    },
  });
  assert.deepEqual(planned.actions, []);
});

test("the watched-state restore to the apps makes no echo claim for a restored watch", async () => {
  await restore({ episode: false });
  await repo.upsertPlaystateForMedia({ ...film(), source: "manual" }, "watched", AT, { skipInvalidate: true });
  const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
  await saveMediaConfig({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: EMBY });
  const headers = { "x-api-key": process.env.API_KEY };
  let body = null;
  const res = { status() { return this; }, set() { return this; }, send(value) { body = typeof value === "string" ? JSON.parse(value) : value; return this; } };
  const request = { phase: "watched", start: true, runId: "11111111-1111-4111-8111-111111111111", limit: 25 };
  await handleFullSyncWatchstates({ method: "POST", body: request, query: {}, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "" }, res);
  assert.equal(body.total, 1, JSON.stringify(body));
  assert.deepEqual(writes(), []);
  assert.equal(claims(), 0);
});
