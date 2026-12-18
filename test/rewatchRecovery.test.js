// Show rewatch Step 3: the real pending-dispatch recovery sweep after a crash
// between the completion commit and the first send, and the handleManualWatch
// route (explicit mark-watched, resync_only and Decision 15).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-recovery-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const rw = await import("../server/src/utils/rewatchState.js");
const shield = await import("../server/src/utils/rewatchShield.js");
const done = await import("../server/src/utils/rewatchCompletion.js");
const trackerRepo = await import("../server/src/utils/trackerConnectionRepo.js");
const { applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { handleManualWatch } = await import("../server/src/routes/sync.js");

const SHOW = { key: "show:tvdb:100", title: "Test Show", titleKey: shield.rewatchShowTitleKey("Test Show"), ids: { tvdb: "100", tmdb: "200" } };
const EPISODES = [1, 2].map((n) => ({ key: `ep:1:${n}`, title: `Test Show - S01E0${n}`, season: 1, episode: n, ids: { tvdb: `91${n}` } }));
const offline = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
const EMBY_HOST = "emby.rewatch.invalid:8096";
const embySection = { baseUrl: `http://${EMBY_HOST}`, apiKey: "key", userId: "emby-user", connectionId: "emby-a", serverId: "srv-emby", serverName: "Test Emby" };
const embyConfig = { emby: embySection, connections: { "emby-a": { ...embySection, provider: "emby", isPrimary: true } } };
const MIN = 60_000;
const BASE = Date.now() - 6 * 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

const episodeMedia = (n, source, extra = {}) => ({
  type: "episode", title: `Test Show - S01E0${n}`, showTitle: "Test Show", ids: { tvdb: "100" }, season: 1, episode: n, isValid: true, source,
  ...(source === "plex" ? { sourceConnectionId: "plex-a", itemId: `rk-${n}` } : {}), ...extra,
});
const watchRows = (n) => db.prepare("SELECT * FROM watch_history WHERE season = 1 AND episode = ? AND sync_action = 'watched' ORDER BY watched_at").all(n);
const episodeRow = (runId, n) => db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? AND episode_key = ?").get(runId, `ep:1:${n}`);
const targetRow = (runId, n) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = 'plex-a'").get(runId, `ep:1:${n}`);

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// Mocked providers: Trakt history and Emby. `embyFails` makes Emby's played
// write fail (a partial delivery). Every request is recorded.
let calls = [];
let embyFails = false;
const realFetch = globalThis.fetch;
function mockedProviders(input, init = {}) {
  const url = new URL(String(input));
  const method = String(init?.method || "GET").toUpperCase();
  calls.push({ host: url.host, path: url.pathname, method, search: url.search });
  if (url.host === "api.trakt.tv") {
    if (url.pathname.startsWith("/sync/history/") && method === "GET") return json([]);
    if (url.pathname === "/sync/history" && method === "POST") return json({ added: { movies: 0, episodes: 1 }, not_found: {} }, 201);
    return json([]);
  }
  if (url.host === EMBY_HOST) {
    if (url.pathname.includes("/PlayedItems/")) return embyFails ? json({ error: "down" }, 500) : json({ Played: true });
    if (url.pathname.includes("/Items")) {
      return json({ Items: [
        { Id: "emby-series", Type: "Series", Name: "Test Show", ProviderIds: { Tvdb: "100" } },
        ...[1, 2].map((n) => ({ Id: `emby-ep-${n}`, Type: "Episode", Name: `Episode ${n}`, SeriesName: "Test Show", SeriesId: "emby-series",
          ParentIndexNumber: 1, IndexNumber: n, ProviderIds: { Tvdb: `91${n}` }, UserData: { Played: false } })),
      ], TotalRecordCount: 3 });
    }
    return json({});
  }
  throw new Error(`offline test: ${url.href}`);
}
const traktAdds = () => calls.filter((c) => c.host === "api.trakt.tv" && c.path === "/sync/history" && c.method === "POST").length;
const traktCalls = () => calls.filter((c) => c.host === "api.trakt.tv").length;
const embyWrites = () => calls.filter((c) => c.host === EMBY_HOST && c.path.includes("/PlayedItems/") && c.method === "POST").length;
const embyCalls = () => calls.filter((c) => c.host === EMBY_HOST).length;
const simklCalls = () => calls.filter((c) => c.host.includes("simkl")).length;
const providerCalls = () => calls.filter((c) => c.host === EMBY_HOST || c.host === "api.trakt.tv" || c.host.includes("simkl")).length;

test.beforeEach(() => {
  for (const table of ["rewatch_runs", "manual_watch_reviews", "tracker_write_intents", "tracker_item_state", "tracker_play_history",
    "tracker_connections", "watch_history", "playstate", "playback_progress", "loop_keys", "sync_history"]) db.prepare(`DELETE FROM ${table}`).run();
  calls = [];
  embyFails = false;
  globalThis.fetch = async (input, init) => mockedProviders(input, init);
  for (const provider of ["trakt", "simkl"]) {
    trackerRepo.saveTrackerConnection({
      provider, status: "connected", remoteUserId: `${provider}-account`, clientId: "client", clientSecret: "secret", accessToken: "t", refreshToken: "t",
      accessTokenExpiresAt: Date.now() + 3600000, initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now(),
    });
  }
});
test.after(() => { globalThis.fetch = realFetch; });

async function seedWatched(n, at = BASE) {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("seed is offline"); };
  try { await applyWatchedTransition({ ...episodeMedia(n, "trakt"), watched_at: iso(at) }, offline, createLoopStore(), { trackDispatch: false }); } finally { globalThis.fetch = saved; }
  db.prepare("DELETE FROM tracker_write_intents").run();
  // The prior play is already settled everywhere: only the rewatch row is pending.
  db.prepare("UPDATE watch_history SET sync_dispatch_telemetry = ?, sync_dispatch_json = NULL WHERE sync_action = 'watched'").run("Origin: trakt\nLoop-check: Passed\nDispatch status: settled\nDetails: settled seed");
  await (await import("../server/src/utils/dataRepo.js")).invalidateHistoryDerivedCaches("rewatch test seed");
}

function startRun({ startedAt = BASE + MIN } = {}) {
  const { run } = rw.createRewatchRun({
    requestId: crypto.randomUUID(), show: SHOW, scope: "show", episodes: EPISODES, now: startedAt,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "plex-a", itemId: `rk-${ep.episode}` })),
  });
  for (const ep of EPISODES) {
    let row = targetRow(run.id, ep.episode);
    assert.equal(rw.recordTargetBaseline(row.id, { generation: row.generation, watched: true }).ok, true);
    row = rw.beginTargetWrite(row.id, { generation: targetRow(run.id, ep.episode).generation }).target;
    assert.equal(rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "confirmed" }).ok, true);
  }
  return run;
}

// Commit the completion and "die" before any send.
function commitWithoutSend(n) {
  const media = episodeMedia(n, "plex", { watched_at: iso(BASE + 30 * MIN) });
  const committed = done.completeRewatchPlay(done.rewatchCompletionDecision(media), media, { config: embyConfig, watchedAt: media.watched_at });
  assert.equal(committed.inserted, true);
  return committed;
}
const sweep = () => syncPendingManualDispatches(embyConfig, createLoopStore(), () => {});
const allowRetryNow = (id) => db.prepare("UPDATE watch_history SET sync_next_retry_at = 0 WHERE id = ?").run(id);

test("the real recovery sweep, run twice after a crash before the first send, delivers once to each eligible destination", async () => {
  await seedWatched(1);
  const run = startRun();
  const committed = commitWithoutSend(1);
  assert.equal(providerCalls(), 0, "nothing was sent before the crash");
  await sweep();
  const afterFirst = providerCalls();
  assert.ok(afterFirst > 0, "the first pass delivers without any earlier enqueue");
  allowRetryNow(committed.id);
  await sweep();
  assert.equal(providerCalls(), afterFirst, "the second pass sends nothing");
  assert.equal(watchRows(1).length, 2, "one new watch, no duplicate on either pass");
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(embyWrites(), 1, "Emby receives exactly one played write");
  assert.equal(traktAdds(), 1, "Trakt receives exactly one play");
  assert.equal(simklCalls(), 0, "Simkl is never contacted for a rewatch play");
  const row = db.prepare("SELECT sync_dispatch_telemetry FROM watch_history WHERE id = ?").get(committed.id);
  assert.doesNotMatch(row.sync_dispatch_telemetry, /Dispatch status: pending/, "the row is settled after the sweep");
  const trakt = db.prepare("SELECT status FROM tracker_write_intents WHERE watch_record_id = ? AND provider = 'trakt'").all(committed.id);
  assert.ok(trakt.every((intent) => intent.status !== "pending"), "the Trakt intent is settled");
});

test("after a partial delivery the next sweep retries only the failed destination and leaves confirmed ones untouched", async () => {
  await seedWatched(2);
  const run = startRun();
  const committed = commitWithoutSend(2);
  embyFails = true;
  await sweep();
  assert.equal(traktAdds(), 1, "Trakt is confirmed on the first pass");
  assert.ok(embyWrites() >= 1, "Emby was attempted and failed");
  const row = db.prepare("SELECT sync_retry_count, sync_dispatch_telemetry FROM watch_history WHERE id = ?").get(committed.id);
  assert.equal(Number(row.sync_retry_count), 1, "the Emby failure is scheduled for a retry");
  const traktCallsBefore = traktCalls();
  const embyWritesBefore = embyWrites();
  embyFails = false;
  allowRetryNow(committed.id);
  await sweep();
  assert.equal(embyWrites(), embyWritesBefore + 1, "Emby gets one more write and succeeds");
  assert.equal(traktCalls(), traktCallsBefore, "the confirmed Trakt destination is not contacted again");
  allowRetryNow(committed.id);
  const callsBefore = providerCalls();
  await sweep();
  assert.equal(providerCalls(), callsBefore, "a settled row is not dispatched again");
  assert.equal(watchRows(2).length, 2);
  assert.equal(episodeRow(run.id, 2).status, "completed");
  assert.equal(simklCalls(), 0);
});

test("Decision 21: an older queued play is dropped for media servers once the rewatch completes; Emby gets only the rewatch play", async () => {
  const dataRepo = await import("../server/src/utils/dataRepo.js");
  const { REWATCH_SUPERSEDED_DETAIL } = await import("../server/src/utils/rewatchTrackerPolicy.js");
  await seedWatched(1);
  // An older manual play, queued but never sent, before the rewatch starts.
  const olderAt = iso(BASE - 60 * MIN);
  const older = dataRepo.insertWatchRecordSync({
    ...dataRepo.mediaToWatchRecord({ ...episodeMedia(1, "manual"), watched_at: olderAt, syncAction: "watched" }, "manual"),
    sync_action: "watched", sync_dispatch_telemetry: "Origin: manual\nLoop-check: Passed\nDispatch status: pending\nDetails: queued",
  });
  const run = startRun();
  const committed = commitWithoutSend(1);
  assert.equal(providerCalls(), 0);
  const olderRow = db.prepare("SELECT watched_at, sync_dispatch_telemetry FROM watch_history WHERE id = ?").get(older.id);
  assert.equal(olderRow.watched_at, olderAt, "Plekt keeps the older play and its date");
  assert.match(olderRow.sync_dispatch_telemetry, new RegExp(REWATCH_SUPERSEDED_DETAIL), "the drop is recorded with its reason");
  await sweep();
  allowRetryNow(committed.id); allowRetryNow(older.id);
  await sweep();
  const embyPlayed = calls.filter((c) => c.host === EMBY_HOST && c.path.includes("/PlayedItems/") && c.method === "POST");
  assert.equal(embyPlayed.length, 1, `Emby receives only the rewatch play: ${JSON.stringify(embyPlayed)}`);
  const rewatchDate = iso(BASE + 30 * MIN);
  assert.ok(embyPlayed[0].search.includes(`DatePlayed=${rewatchDate.replace(/[-:T]/g, "").slice(0, 14)}`), `the Emby write carries the rewatch date: ${embyPlayed[0].search}`);
  assert.equal(watchRows(1).length, 3, "every Plekt watch row is kept");
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(db.prepare("SELECT watched_at FROM watch_history WHERE id = ?").get(older.id).watched_at, olderAt);
});

test("Decision 21: a failed Silo line on the older queued play is dropped like the other media servers", async () => {
  const dataRepo = await import("../server/src/utils/dataRepo.js");
  const { parseDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
  const { REWATCH_SUPERSEDED_DETAIL } = await import("../server/src/utils/rewatchTrackerPolicy.js");
  await seedWatched(1);
  const older = dataRepo.insertWatchRecordSync({
    ...dataRepo.mediaToWatchRecord({ ...episodeMedia(1, "manual"), watched_at: iso(BASE - 60 * MIN), syncAction: "watched" }, "manual"),
    sync_action: "watched", sync_dispatch_telemetry: "Origin: manual\nLoop-check: Passed\nDispatch status: error\nSilo status: error - Silo writeback failed\nDetails: queued",
  });
  startRun();
  commitWithoutSend(1);
  const silo = parseDispatchTelemetry(db.prepare("SELECT * FROM watch_history WHERE id = ?").get(older.id)).targets.filter((entry) => entry.target === "silo");
  assert.ok(silo.length > 0, "the Silo line is kept in the telemetry");
  assert.ok(silo.every((entry) => entry.status === "skipped" && entry.detail === REWATCH_SUPERSEDED_DETAIL), JSON.stringify(silo));
});

function requestResponse(body) {
  const headers = { "x-api-key": AUTH.apiKey };
  const req = { method: "POST", body, headers, cookies: {}, get(name) { return headers[String(name).toLowerCase()] || ""; } };
  let statusCode = 200;
  let responseBody = null;
  const res = { status(code) { statusCode = code; return this; }, set() { return this; }, send(payload) { responseBody = JSON.parse(payload); return this; } };
  return { req, res, status: () => statusCode, body: () => responseBody };
}
const manualRecord = (n, watchedAt, extra = {}) => ({ media_type: "episode", title: `Test Show - S01E0${n}`, watched_at: watchedAt, source: "manual", tvdb_id: "100", season: 1, episode: n, ...extra });

test("handleManualWatch: an explicit mark-watched completes the pending rewatch episode once", async () => {
  await seedWatched(1);
  const run = startRun();
  const http = requestResponse({ records: [manualRecord(1, iso(Date.now()))] });
  await handleManualWatch(http.req, http.res);
  assert.equal(http.status(), 200);
  assert.equal(http.body().inserted, 1, JSON.stringify(http.body()));
  assert.equal(http.body().rejected, 0);
  assert.equal(watchRows(1).length, 2, "the prior play is kept and one new row is added");
  const episode = episodeRow(run.id, 1);
  assert.equal(episode.status, "completed");
  assert.equal(episode.watch_ref, http.body().results[0].id);
  assert.equal(targetRow(run.id, 1).settlement, "completed");
  assert.equal(episodeRow(run.id, 2).status, "pending", "other episodes are untouched");
  assert.equal(simklCalls(), 0, "the rewatch play never reaches Simkl");
});

test("handleManualWatch: resync_only leaves the active rewatch untouched", async () => {
  await seedWatched(1);
  const run = startRun();
  const http = requestResponse({ records: [manualRecord(1, iso(BASE), { resync_only: true })] });
  await handleManualWatch(http.req, http.res);
  assert.equal(http.status(), 200);
  assert.equal(http.body().inserted, 0, JSON.stringify(http.body()));
  assert.equal(http.body().skipped, 1);
  assert.equal(watchRows(1).length, 1, "no new row");
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(episodeRow(run.id, 1).watch_ref, null);
  assert.equal(targetRow(run.id, 1).settlement, null);
});

test("handleManualWatch: Decision 15 rejects a date before Start with a message; nothing is inserted or sent", async () => {
  await seedWatched(1);
  const run = startRun();
  const http = requestResponse({ records: [manualRecord(1, iso(BASE - 60 * MIN))] });
  await handleManualWatch(http.req, http.res);
  assert.equal(http.body().inserted, 0, JSON.stringify(http.body()));
  assert.equal(http.body().rejected, 1);
  assert.match(http.body().results[0].error, /on or after the rewatch started/);
  assert.equal(watchRows(1).length, 1, "no watch row is inserted");
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(providerCalls(), 0, "no outbound write");
});
