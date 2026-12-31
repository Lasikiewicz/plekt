// Step 4 (plan/active/show-rewatch): Start, Stop, retry, recovery and the
// shared summary, with mocked show detail, baseline readers and dispatch.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-startstop-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const runner = await import("../server/src/utils/rewatchRunner.js");
const { rewatchWatchedPushBlock } = await import("../server/src/utils/rewatchShield.js");

const SHOW = {
  title: "Test Show", tvdb_id: "100", tmdb_id: "200", imdb_id: "tt100",
  episodes: [
    { media_key: "ep:0:1", season: 0, episode: 1, title: "Test Show - S00E01" },
    { media_key: "ep:1:1", season: 1, episode: 1, title: "Test Show - S01E01" },
    { media_key: "ep:1:2", season: 1, episode: 2, title: "Test Show - S01E02" },
    { media_key: "ep:1:3", season: 1, episode: 3, title: "Test Show - S01E03", sync_action: "unwatched" },
    { media_key: "ep:2:2", season: 2, episode: 2, title: "Test Show - S02E02" },
    { media_key: "ep:2:1", season: 2, episode: 1, title: "Test Show - S02E01" },
  ],
};

function config({ embyRole = null, embyUser = "emby-user-1" } = {}) {
  return {
    connections: {
      "conn-plex": { connectionId: "conn-plex", provider: "plex", baseUrl: "http://10.0.0.1:32400", token: "t", serverId: "srv-plex", serverName: "Plex", serverOwned: true },
      "conn-emby": { connectionId: "conn-emby", provider: "emby", baseUrl: "http://10.0.0.2:8096", apiKey: "k", userId: embyUser, serverId: "srv-emby", serverName: "Emby", ...(embyRole ? { sync: embyRole } : {}) },
      "conn-jelly": { connectionId: "conn-jelly", provider: "jellyfin", baseUrl: "http://10.0.0.3:8096", apiKey: "k", userId: "jf-user", serverId: "srv-jelly", serverName: "Jellyfin" },
    },
  };
}

const success = () => ({ status: "success", targetStates: [{ status: "success" }], results: [{ status: "fulfilled", value: { status: "fulfilled" } }] });
const failure = (message) => ({ status: "error", targetStates: [{ status: "error", detail: message }], results: [{ status: "rejected", reason: new Error(message) }] });

// A harness: per-connection watched maps, call logs and switches.
function harness({ cfg = config(), watched = {}, offline = new Set(), playing = [] } = {}) {
  const log = { reads: [], unplayed: [], watched: [], history: [], order: [] };
  const state = { cfg, watched, offline, playing, unplayedResult: () => success(), watchedResult: () => success() };
  const reader = (provider) => async (connection, run) => {
    log.reads.push(connection.connectionId);
    log.order.push(`read:${connection.connectionId}`);
    if (state.offline.has(connection.connectionId)) throw new Error("connect ECONNREFUSED");
    const map = new Map();
    for (const [coords, flag] of Object.entries(state.watched[connection.connectionId] || {})) {
      map.set(coords, { watched: flag, ...(state.inAll === undefined ? {} : { watchedInAll: state.inAll }), itemId: `${connection.connectionId}-${coords}`, watchedAt: "2026-12-01T20:00:00.000Z", resumeMs: null });
    }
    return { found: map.size > 0 || provider === "none", episodes: map };
  };
  const deps = {
    loadConfig: async () => state.cfg,
    loadShow: async () => structuredClone(SHOW),
    readers: { plex: reader("plex"), emby: reader("emby"), jellyfin: reader("jellyfin"), silo: reader("silo") },
    dispatchUnplayed: async (media, _cfg, _kv, options) => {
      log.unplayed.push({ media, options });
      log.order.push(`reset:${media.syncTargetConnections[0].connectionId}:${media.season}:${media.episode}`);
      return state.unplayedResult(media);
    },
    dispatchWatched: async (media, _cfg, _kv, options) => {
      log.watched.push({ media, options });
      return state.watchedResult(media);
    },
    appendHistory: async (entry) => { log.history.push(entry); },
    liveSessions: async () => ({ sessions: state.playing }),
    loopStore: () => ({ get: async () => null, put: async () => {}, delete: async () => {} }),
  };
  return { log, state, deps };
}

function reset() {
  db.prepare("DELETE FROM rewatch_runs").run();
  db.prepare("DELETE FROM playback_progress").run();
  runner.__resetRewatchRecovery();
}

async function start(h, body = {}) {
  const result = await runner.startRewatch({ show: { title: "Test Show" }, scope: "show", requestId: crypto.randomUUID(), ...body }, h.deps);
  await result.work;
  return result.body;
}

const targets = (runId) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? ORDER BY episode_key, connection_id").all(runId);
const targetFor = (runId, episodeKey, connectionId) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = ?").get(runId, episodeKey, connectionId);
const allWatched = (keys) => Object.fromEntries(keys.map((key) => [key, true]));
const counts = () => ({
  history: db.prepare("SELECT COUNT(*) AS c FROM watch_history").get().c,
  playstate: db.prepare("SELECT COUNT(*) AS c FROM playstate").get().c,
});

test("expansion selects watched episodes in order, with season 0 only by opt-in", () => {
  const keys = (opts) => runner.expandRewatchEpisodes(SHOW, opts).map((entry) => entry.key);
  assert.deepEqual(keys({ scope: "show" }), ["ep:1:1", "ep:1:2", "ep:2:1", "ep:2:2"]);
  assert.deepEqual(keys({ scope: "show", includeSpecials: true }), ["ep:0:1", "ep:1:1", "ep:1:2", "ep:2:1", "ep:2:2"]);
  assert.deepEqual(keys({ scope: "season", season: 2 }), ["ep:2:1", "ep:2:2"]);
  assert.deepEqual(keys({ scope: "from_episode", season: 1, episode: 2 }), ["ep:1:2", "ep:2:1", "ep:2:2"]);
  assert.deepEqual(keys({ scope: "season", season: 3 }), []);
});

test("specials are a whole-show choice: season and from-episode starts ignore Include specials, including the stored flag", async () => {
  reset();
  const episodeKeys = (runId) => db.prepare("SELECT episode_key FROM rewatch_episodes WHERE run_id = ? ORDER BY season, episode").all(runId).map((row) => row.episode_key);
  const storedSpecials = (runId) => db.prepare("SELECT include_specials AS n FROM rewatch_runs WHERE id = ?").get(runId).n;
  const h = harness({ cfg: config(), watched: { "conn-plex": allWatched(["0:1", "1:1", "1:2", "2:1", "2:2"]) } });

  const fromEpisode = await start(h, { scope: "from_episode", season: 1, episode: 2, includeSpecials: true, requestId: "fe-specials", targetConnectionIds: ["conn-plex"] });
  assert.deepEqual(episodeKeys(fromEpisode.runId), ["ep:1:2", "ep:2:1", "ep:2:2"]);
  assert.equal(storedSpecials(fromEpisode.runId), 0, "from-episode run does not record specials");
  reset();

  const season = await start(h, { scope: "season", season: 1, includeSpecials: true, requestId: "s-specials", targetConnectionIds: ["conn-plex"] });
  assert.deepEqual(episodeKeys(season.runId), ["ep:1:1", "ep:1:2"]);
  assert.equal(storedSpecials(season.runId), 0, "season run does not record specials");
  reset();

  const whole = await start(h, { scope: "show", includeSpecials: true, requestId: "show-specials", targetConnectionIds: ["conn-plex"] });
  assert.deepEqual(episodeKeys(whole.runId), ["ep:0:1", "ep:1:1", "ep:1:2", "ep:2:1", "ep:2:2"]);
  assert.equal(storedSpecials(whole.runId), 1, "whole-show run keeps the opt-in");
});

test("Start: Plex watched, Emby unplayed, Jellyfin unknown; only Plex is reset and restored; history untouched; no trackers", async () => {
  reset();
  db.prepare("INSERT INTO watch_history (media_key, title, media_type, season, episode, watched_at) VALUES ('ep:1:1', 'Test Show - S01E01', 'episode', 1, 1, '2026-12-01T20:00:00Z')").run();
  db.prepare("INSERT OR IGNORE INTO playstate (media_key) VALUES ('ep:1:1')").run();
  const before = counts();
  const coords = ["1:1", "1:2", "2:1", "2:2"];
  const h = harness({ watched: { "conn-plex": allWatched(coords), "conn-emby": Object.fromEntries(coords.map((c) => [c, false])) }, offline: new Set(["conn-jelly"]) });
  const body = await start(h);
  assert.equal(body.ok, true);
  // One show-scoped read per connection, not one per episode.
  assert.deepEqual([...h.log.reads].sort(), ["conn-emby", "conn-jelly", "conn-plex"]);
  // Every read finished before the first write.
  const firstReset = h.log.order.findIndex((entry) => entry.startsWith("reset:"));
  assert.ok(h.log.order.slice(0, firstReset).filter((entry) => entry.startsWith("read:")).length === 3);
  assert.equal(h.log.unplayed.length, 4);
  for (const call of h.log.unplayed) {
    assert.equal(call.options.includeTrackers, false);
    assert.deepEqual(call.media.syncTargetConnections, [{ connectionId: "conn-plex", provider: "plex" }]);
    assert.equal(call.media.positionMs, 0);
  }
  const rows = targets(body.runId);
  assert.ok(rows.filter((row) => row.connection_id === "conn-plex").every((row) => row.operation === "reset" && row.status === "confirmed" && row.item_id));
  assert.ok(rows.filter((row) => row.connection_id === "conn-emby").every((row) => row.baseline === "unplayed" && row.operation === "read"));
  assert.ok(rows.filter((row) => row.connection_id === "conn-jelly").every((row) => row.baseline === "unknown" && /ECONNREFUSED/.test(row.error)));
  assert.equal(h.log.history.at(-1).action, "rewatch_reset");

  const stop = await runner.stopRewatch({ runId: body.runId }, h.deps);
  await stop.work;
  assert.equal(h.log.unplayed.length, 4, "no further resets");
  assert.equal(h.log.watched.length, 4, "restores go to Plex only");
  for (const call of h.log.watched) {
    assert.equal(call.options.includeTrackers, false);
    assert.deepEqual(call.media.syncTargetConnections, [{ connectionId: "conn-plex", provider: "plex" }]);
    assert.equal(call.media.syncIntent, "live");
    assert.equal(call.media.rewatchRestoreTargetIds.length, 1);
    assert.equal(call.media.watched_at, "2026-12-01T20:00:00.000Z");
  }
  assert.deepEqual(counts(), before, "watch_history and playstate unchanged");
  assert.equal(runner.rewatchSummaryForShow(SHOW), null, "all restores settled");
  // Echo window recorded on restored targets.
  assert.ok(targets(body.runId).filter((row) => row.connection_id === "conn-plex").every((row) => row.echo_expires_at > Date.now()));
});

test("validation: request ID, empty scope, unknown or blocked selection; duplicate and overlapping starts", async () => {
  reset();
  const h = harness({ cfg: config({ embyRole: { preset: "source_only" } }), watched: { "conn-plex": allWatched(["1:1", "1:2", "2:1", "2:2"]) } });
  await assert.rejects(runner.startRewatch({ show: {}, scope: "show" }, h.deps), /request ID/);
  await assert.rejects(runner.startRewatch({ show: {}, scope: "season", season: 3, requestId: "r0" }, h.deps), /No watched episodes/);
  await assert.rejects(runner.startRewatch({ show: {}, scope: "show", requestId: "r1", targetConnectionIds: ["nope"] }, h.deps), /Unknown media server/);
  await assert.rejects(runner.startRewatch({ show: {}, scope: "show", requestId: "r2", targetConnectionIds: ["conn-emby"] }, h.deps), /do not accept unwatched/);
  const choices = runner.rewatchConnectionChoices(h.state.cfg);
  assert.equal(choices.find((c) => c.connectionId === "conn-emby").eligible, false);

  const first = await start(h, { requestId: "same", targetConnectionIds: ["conn-plex"] });
  assert.ok(targets(first.runId).every((row) => row.connection_id === "conn-plex"), "subset only");
  const again = await start(h, { requestId: "same", targetConnectionIds: ["conn-plex"] });
  assert.equal(again.duplicate, true);
  assert.equal(again.runId, first.runId);
  await assert.rejects(runner.startRewatch({ show: {}, scope: "show", requestId: "other" }, h.deps), (error) => error.status === 409 && error.code === "active_run");
  await assert.rejects(runner.stopRewatch({ runId: first.runId, extra: 1 }, h.deps), /only a runId/);

  process.env.WATCHED_PLAYED_SYNC_ENABLED = "false";
  try {
    assert.ok(runner.rewatchConnectionChoices(h.state.cfg).every((c) => !c.eligible && /disabled/.test(c.reason)));
  } finally {
    delete process.env.WATCHED_PLAYED_SYNC_ENABLED;
  }
});

test("Decision 23: all servers offline leaves a pending run with nothing reset; Retry resets once reachable", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1", "1:2", "2:1", "2:2"]) }, offline: new Set(["conn-plex"]) });
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  let summary = runner.rewatchSummaryForShow(SHOW);
  assert.equal(summary.setupPending, true);
  assert.equal(summary.retryEligible, true);
  assert.equal(h.log.unplayed.length, 0);
  h.state.offline.clear();
  const retry = await runner.retryRewatch({ runId: body.runId }, h.deps);
  await retry.work;
  assert.equal(h.log.unplayed.length, 4);
  summary = runner.rewatchSummaryForShow(SHOW);
  assert.equal(summary.setupPending, false);
  // Cancel = Stop; restores only the confirmed resets.
  await (await runner.stopRewatch({ runId: body.runId }, h.deps)).work;
  assert.equal(h.log.watched.length, 4);
});

test("crash after rows before reads: recovery reads first and sends nothing before a baseline exists", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1"]) } });
  const created = rw.createRewatchRun({
    requestId: "crash", scope: "season", season: 1,
    show: { key: runner.rewatchShowKey(SHOW), title: "Test Show", titleKey: "test show", ids: { tvdb: "100", tmdb: "200" } },
    episodes: [{ key: "ep:1:1", title: "Test Show - S01E01", season: 1, episode: 1 }],
    targets: [{ episodeKey: "ep:1:1", provider: "plex", connectionId: "conn-plex" }],
  });
  assert.equal(targets(created.run.id)[0].baseline, "unread");
  await runner.runRewatchMaintenance(h.deps);
  assert.deepEqual(h.log.order, ["read:conn-plex", "reset:conn-plex:1:1"]);
  assert.equal(targets(created.run.id)[0].status, "confirmed");
});

test("interrupted reset after remote success reconciles without resending", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1", "1:2", "2:1", "2:2"]) } });
  h.state.unplayedResult = () => { throw new Error("socket hang up"); };
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  assert.ok(targets(body.runId).every((row) => row.status === "uncertain"));
  const sent = h.log.unplayed.length;
  // The writes landed: the server now reports unplayed.
  h.state.watched["conn-plex"] = Object.fromEntries(["1:1", "1:2", "2:1", "2:2"].map((c) => [c, false]));
  await runner.runRewatchMaintenance(h.deps);
  assert.equal(h.log.unplayed.length, sent, "no resend");
  assert.ok(targets(body.runId).every((row) => row.operation === "reset" && row.status === "confirmed"));
  await (await runner.stopRewatch({ runId: body.runId }, h.deps)).work;
});

// Live finding (18 December 2026): Silo keeps a newer rewatch play's date, so a restore read
// back as "did not reflect" was marked failed although Silo showed the episode played.
test("a Silo restore that reads back as not reflected is reconciled by a read and confirmed when Silo shows played", async () => {
  reset();
  // The harness's Plex connection stands in for Silo: the rule keys on Silo's readback reason.
  const coords = ["1:1", "1:2", "2:1", "2:2"];
  const h = harness({ watched: { "conn-plex": allWatched(coords) } });
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  assert.ok(targets(body.runId).every((row) => row.operation === "reset" && row.status === "confirmed"));
  h.state.watched["conn-plex"] = allWatched(coords);
  h.state.watchedResult = () => ({ status: "partial", targetStates: [{ status: "skipped", detail: "Silo returned 204 but canonical readback did not reflect the change" }], results: [] });
  await (await runner.stopRewatch({ runId: body.runId }, h.deps)).work;
  assert.ok(targets(body.runId).every((row) => row.status === "uncertain"), "not failed");
  const sent = h.log.watched.length;
  await runner.runRewatchMaintenance(h.deps);
  assert.equal(h.log.watched.length, sent, "no resend");
  assert.ok(targets(body.runId).every((row) => row.status === "confirmed"));
  assert.equal(runner.rewatchSummaryForShow(SHOW), null, "all restores settled");
});

test("a restore that reached only one of two Plex libraries is not confirmed", async () => {
  reset();
  const coords = ["1:1", "1:2", "2:1", "2:2"];
  const h = harness({ watched: { "conn-plex": allWatched(coords) } });
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  h.state.watched["conn-plex"] = allWatched(coords);
  h.state.inAll = false;
  h.state.watchedResult = () => ({ status: "partial", targetStates: [{ status: "skipped", detail: "Silo returned 204 but canonical readback did not reflect the change" }], results: [] });
  await (await runner.stopRewatch({ runId: body.runId }, h.deps)).work;
  await runner.runRewatchMaintenance(h.deps);
  assert.ok(targets(body.runId).every((row) => row.status !== "confirmed"));
  h.state.inAll = true;
  for (let turn = 0; turn < 3; turn += 1) await runner.runRewatchMaintenance(h.deps);
  assert.ok(targets(body.runId).every((row) => row.status === "confirmed"));
});

test("Stop with a server offline, then removing it settles its targets; others restore; a new start is accepted", async () => {
  reset();
  const coords = ["1:1", "1:2", "2:1", "2:2"];
  const h = harness({ watched: { "conn-plex": allWatched(coords), "conn-emby": allWatched(coords) } });
  const body = await start(h, { targetConnectionIds: ["conn-plex", "conn-emby"] });
  h.state.watchedResult = (media) => (media.syncTargetConnections[0].connectionId === "conn-plex" ? failure("connect ECONNREFUSED") : success());
  await (await runner.stopRewatch({ runId: body.runId }, h.deps)).work;
  let summary = runner.rewatchSummaryForShow(SHOW);
  assert.equal(summary.active, false);
  assert.equal(summary.restorationPending, 4);
  assert.ok(summary.errors.every((entry) => entry.connectionId === "conn-plex"));
  await assert.rejects(runner.startRewatch({ show: {}, scope: "show", requestId: crypto.randomUUID() }, h.deps), (error) => error.code === "restore_unresolved");
  // Retry by target ID while still offline keeps it protected.
  const failed = summary.retryTargetIds[0];
  await (await runner.retryRewatch({ runId: body.runId, targetId: failed }, h.deps)).work;
  assert.equal(rewatchWatchedPushBlock({ type: "episode", title: "Test Show - S01E01", showTitle: "Test Show", season: 1, episode: 1, media_key: "ep:1:1", ids: { tvdb: "100" } }, { provider: "plex", connectionId: "conn-plex" }) !== "", true);
  await assert.rejects(runner.retryRewatch({ runId: "other", targetId: failed }, h.deps), /not found/);
  const sentBefore = h.log.watched.length;
  rw.settleRewatchTargetsForConnections(["conn-plex"]);
  await runner.runRewatchMaintenance(h.deps);
  assert.equal(h.log.watched.length, sentBefore, "no restore after removal");
  assert.equal(runner.rewatchSummaryForShow(SHOW), null);
  delete h.state.cfg.connections["conn-plex"];
  const next = await start(h, { targetConnectionIds: ["conn-emby"] });
  assert.equal(next.ok, true);
});

test("Decision 24: removing the last active target ends the run", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1", "1:2", "2:1", "2:2"]) } });
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  rw.settleRewatchTargetsForConnections(["conn-plex"]);
  const run = rw.getRewatchRun(body.runId);
  assert.equal(run.status, "stopped");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_episodes WHERE run_id = ? AND status = 'pending'").get(body.runId).c, 0);
  assert.equal(h.log.watched.length, 0);
});

test("Decision 25: Stop during playback ends the run at once and defers that restore until playback ends", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1", "1:2", "2:1", "2:2"]) } });
  const body = await start(h, { targetConnectionIds: ["conn-plex"] });
  h.state.playing = [{ state: "playing", connectionId: "conn-plex", source: "plex", season: 1, episode: 2, showTitle: "Test Show" }];
  const stop = await runner.stopRewatch({ runId: body.runId }, h.deps);
  assert.equal(rw.getRewatchRun(body.runId).status, "stopped");
  await stop.work;
  assert.equal(h.log.watched.length, 3);
  assert.equal(targetFor(body.runId, "ep:1:2", "conn-plex").error, "Waiting for playback to finish on this server before restoring");
  h.state.playing = [];
  await runner.runRewatchMaintenance(h.deps);
  assert.equal(h.log.watched.length, 4);
  assert.equal(runner.rewatchSummaryForShow(SHOW), null);
});

test("wipe while a reset is in flight: late success and failure change nothing and nothing is retried", async () => {
  for (const outcome of ["success", "failure"]) {
    reset();
    db.prepare("INSERT INTO playback_progress (media_key, title, media_type, season, episode, position_ms, updated_at, source_connection_id) VALUES ('ep:1:1', 'Test Show - S01E01', 'episode', 1, 1, 60000, 5, 'conn-plex')").run();
    const h = harness({ watched: { "conn-plex": allWatched(["1:1"]) } });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.state.unplayedResult = async () => { await gate; return outcome === "success" ? success() : failure("HTTP 500"); };
    const result = await runner.startRewatch({ show: {}, scope: "season", season: 1, requestId: crypto.randomUUID(), targetConnectionIds: ["conn-plex"] }, h.deps);
    while (!h.log.unplayed.length) await new Promise((resolve) => setImmediate(resolve));
    const { shouldDefer } = h.log.unplayed[0].options;
    assert.equal(shouldDefer(), false, "the current reset can send");
    db.prepare("DELETE FROM rewatch_runs").run(); // the wipe clears rewatch tables
    assert.equal(shouldDefer(), true, "the wiped reset cannot send its next request");
    release();
    await result.work;
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets").get().c, 0, "no recreated rows");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM playback_progress").get().c, 1, "local progress untouched");
    assert.equal(h.log.history.length, 0, "the late reset result does not enter sync activity");
    runner.__resetRewatchRecovery();
    await runner.runRewatchMaintenance(h.deps);
    assert.equal(h.log.unplayed.length, 1, "no retry after restart");
  }
});

test("wipe while a Stop restore is in flight: late success and failure change nothing and nothing is retried", async () => {
  for (const outcome of ["success", "failure"]) {
    reset();
    const h = harness({ watched: { "conn-plex": allWatched(["1:1", "1:2"]) } });
    const body = await start(h, { scope: "season", season: 1, targetConnectionIds: ["conn-plex"] });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.state.watchedResult = async () => { await gate; return outcome === "success" ? success() : failure("HTTP 500"); };
    const stop = await runner.stopRewatch({ runId: body.runId }, h.deps);
    while (!h.log.watched.length) await new Promise((resolve) => setImmediate(resolve));
    const { shouldDefer } = h.log.watched[0].options;
    const historyBeforeWipe = h.log.history.length;
    assert.equal(shouldDefer(), false, "the current restore can send");
    db.prepare("DELETE FROM rewatch_runs").run(); // the wipe clears rewatch tables
    assert.equal(shouldDefer(), true, "the wiped restore cannot send another request");
    release();
    await stop.work;
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets").get().c, 0, "no recreated rows");
    assert.equal(h.log.history.length, historyBeforeWipe, "the late restore result does not enter sync activity");
    const sent = h.log.watched.length;
    runner.__resetRewatchRecovery();
    await runner.runRewatchMaintenance(h.deps);
    assert.equal(h.log.watched.length, sent, "no restore retried after the wipe");
  }
});

test("local progress: cleared only on its source connection, never when newer, kept when remote clear fails", async () => {
  const progress = (source, updatedAt = 5) => {
    db.prepare("DELETE FROM playback_progress").run();
    db.prepare("INSERT INTO playback_progress (media_key, title, media_type, season, episode, position_ms, updated_at, source_connection_id) VALUES ('ep:1:1', 'Test Show - S01E01', 'episode', 1, 1, 60000, ?, ?)").run(updatedAt, source);
  };
  const remaining = () => db.prepare("SELECT COUNT(*) AS c FROM playback_progress").get().c;
  const run = async (source, setup = () => {}) => {
    reset();
    progress(source);
    const h = harness({ watched: { "conn-plex": allWatched(["1:1"]), "conn-jelly": { "1:1": false } } });
    setup(h);
    const body = await start(h, { scope: "season", season: 1, targetConnectionIds: ["conn-plex", "conn-jelly"] });
    return { h, body };
  };
  await run("conn-jelly");
  assert.equal(remaining(), 1, "Plex-only reset preserves Jellyfin progress");
  await run("conn-plex");
  assert.equal(remaining(), 0, "Plex reset clears Plex progress");
  const failedClear = await run("conn-plex", (h) => {
    h.state.unplayedResult = () => ({ ...success(), results: [{ status: "fulfilled", value: { status: "fulfilled", progressClearError: "HTTP 500" } }] });
  });
  assert.equal(remaining(), 1, "failed remote clear keeps local progress");
  const label = runner.rewatchSummaryForShow(SHOW).seasons[0].episodes[0].targets.find((t) => t.connectionId === "conn-plex").state;
  assert.equal(label, "reset_progress_failed");
  await (await runner.stopRewatch({ runId: failedClear.body.runId }, failedClear.h.deps)).work;
  // Newer progress written after Start is never cleared.
  reset();
  progress("conn-plex");
  const h = harness({ watched: { "conn-plex": allWatched(["1:1"]) } });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.state.unplayedResult = async () => { await gate; return success(); };
  const result = await runner.startRewatch({ show: {}, scope: "season", season: 1, requestId: crypto.randomUUID(), targetConnectionIds: ["conn-plex"] }, h.deps);
  while (!h.log.unplayed.length) await new Promise((resolve) => setImmediate(resolve));
  db.prepare("UPDATE playback_progress SET updated_at = 99, position_ms = 90000").run();
  release();
  await result.work;
  assert.equal(remaining(), 1, "newer progress kept");
});

test("account replaced under the same connection ID pauses reads and writes", async () => {
  reset();
  const h = harness({ watched: { "conn-emby": allWatched(["1:1", "1:2", "2:1", "2:2"]) }, offline: new Set(["conn-emby"]) });
  const body = await start(h, { targetConnectionIds: ["conn-emby"] });
  h.state.offline.clear();
  h.state.cfg = config({ embyUser: "someone-else" });
  const reads = h.log.reads.length;
  await (await runner.retryRewatch({ runId: body.runId }, h.deps)).work;
  assert.equal(h.log.reads.length, reads, "no read with the wrong account");
  assert.equal(h.log.unplayed.length, 0);
  assert.ok(targets(body.runId).every((row) => /account changed/.test(row.error)));
});

test("a skipped dispatch is a failed target with its reason, never a reset", async () => {
  reset();
  const h = harness({ watched: { "conn-plex": allWatched(["1:1"]) } });
  h.state.unplayedResult = () => ({ status: "skipped", details: "No enabled sync destinations.", targetStates: [], results: [] });
  const body = await start(h, { scope: "season", season: 1, targetConnectionIds: ["conn-plex"] });
  const row = targets(body.runId)[0];
  assert.equal(row.status, "failed");
  assert.match(row.error, /No enabled sync destinations/);
  assert.equal(runner.rewatchSummaryForShow(SHOW).seasons[0].episodes[0].targets[0].state, "reset_failed");
});

const leaveEpisodeOut = async (connectionId, provider, season, episode) => {
  const { leaveOutTitles } = await import("../server/src/utils/leftOutTitles.js");
  leaveOutTitles([{ connectionId, provider, type: "episode", title: `Test Show - S0${season}E0${episode}`, showTitle: "Test Show", season, episode, ids: { tvdb: "100" } }]);
};
const sentTo = (calls) => calls.map(({ media }) => `${media.syncTargetConnections[0].connectionId}:${media.season}:${media.episode}`).sort();

test("a rewatch leaves out an episode left out of one server: neither half is sent there, other servers are unaffected", async () => {
  reset();
  const watched = allWatched(["1:1", "1:2"]);
  await leaveEpisodeOut("conn-emby", "emby", 1, 1);
  try {
    const h = harness({ watched: { "conn-plex": watched, "conn-emby": watched, "conn-jelly": {} } });
    const { runId } = await start(h);
    assert.deepEqual(sentTo(h.log.unplayed), ["conn-emby:1:2", "conn-plex:1:1", "conn-plex:1:2"]);
    const stop = await runner.stopRewatch({ runId }, h.deps);
    await stop.work;
    assert.deepEqual(sentTo(h.log.watched), ["conn-emby:1:2", "conn-plex:1:1", "conn-plex:1:2"]);
  } finally { db.prepare("DELETE FROM left_out_titles").run(); }
});

test("an episode left out midway through a rewatch still gets its watch back", async () => {
  reset();
  try {
    const h = harness({ watched: { "conn-plex": {}, "conn-emby": allWatched(["1:1"]), "conn-jelly": {} } });
    const { runId } = await start(h);
    assert.deepEqual(sentTo(h.log.unplayed), ["conn-emby:1:1"]);
    await leaveEpisodeOut("conn-emby", "emby", 1, 1);
    const stop = await runner.stopRewatch({ runId }, h.deps);
    await stop.work;
    assert.deepEqual(sentTo(h.log.watched), ["conn-emby:1:1"]);
    assert.equal(h.log.watched[0].media.leftOutTitlesApproved, "restore", "allowed through every later check, without resolving the title");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM left_out_titles").get().c, 1);
  } finally { db.prepare("DELETE FROM left_out_titles").run(); }
});
