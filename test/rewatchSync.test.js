// Show rewatch Step 2: inbound and outbound sync shields.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-sync-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const shield = await import("../server/src/utils/rewatchShield.js");
const trackerRepo = await import("../server/src/utils/trackerConnectionRepo.js");
const { applyUnwatchedTransition, applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { syncMediaPlaystate, syncCanonicalPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { tryNewestWinsPartial } = await import("../server/src/utils/resumeNewestWinsDeps.js");
const { planPushOut } = await import("../server/src/utils/syncWizardPushOut.js");
const { dismissRewatchReview, isRewatchReview } = await import("../server/src/utils/rewatchReviewDismiss.js");
const { applyWatchedStateToNewItem } = await import("../server/src/routes/sync.js");

const SHOW = { key: "show:tvdb:100", title: "Test Show", titleKey: shield.rewatchShowTitleKey("Test Show"), ids: { tvdb: "100", tmdb: "200" } };
const EPISODES = [1, 2, 3].map((n) => ({ key: `ep:1:${n}`, title: `Test Show - S01E0${n}`, season: 1, episode: n, ids: { tvdb: `91${n}` } }));
const offline = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
const plexOnly = { plex: { baseUrl: "https://plex.example.test", token: "plex-token" }, emby: {}, jellyfin: {} };

const episodeMedia = (n, source, extra = {}) => ({
  type: "episode", title: `Test Show - S01E0${n}`, showTitle: "Test Show", ids: { tvdb: "100" }, season: 1, episode: n, isValid: true, source, ...extra,
});
const count = (sql, ...args) => db.prepare(sql).get(...args).n;
const historyRows = () => db.prepare("SELECT id, sync_action, season, episode FROM watch_history ORDER BY id").all();
const trackerUnwatches = () => db.prepare("SELECT * FROM tracker_write_intents WHERE action = 'unwatched'").all();
const targetRow = (runId, episodeKey, connectionId) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = ?").get(runId, episodeKey, connectionId);
const episodeRow = (runId, episodeKey) => db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? AND episode_key = ?").get(runId, episodeKey);

const realFetch = globalThis.fetch;
let outbound = [];
test.beforeEach(() => {
  for (const table of ["rewatch_runs", "manual_watch_reviews", "tracker_write_intents", "tracker_item_state", "tracker_play_history",
    "tracker_connections", "watch_history", "playstate", "playback_progress", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  outbound = [];
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error("offline test"); };
  trackerRepo.saveTrackerConnection({ provider: "trakt", remoteUserId: "account-a", accessToken: "t", refreshToken: "t", accessTokenExpiresAt: Date.now() + 3600000 });
});
test.after(() => { globalThis.fetch = realFetch; });

async function seedWatched(...numbers) {
  for (const n of numbers) {
    await applyWatchedTransition({ ...episodeMedia(n, "trakt"), watched_at: "2026-10-01T12:00:00.000Z" }, offline, createLoopStore(), { trackDispatch: false });
  }
}

// A Plex-only run (connection plex-a). Each target gets the given baseline.
function startPlexRun({ watched = true } = {}) {
  const { run } = rw.createRewatchRun({
    requestId: crypto.randomUUID(), show: SHOW, scope: "show", episodes: EPISODES,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "plex-a", itemId: `rk-${ep.episode}` })),
  });
  if (watched !== null) {
    for (const ep of EPISODES) {
      const row = targetRow(run.id, ep.key, "plex-a");
      assert.equal(rw.recordTargetBaseline(row.id, { generation: row.generation, watched }).ok, true);
    }
  }
  return run;
}

function confirmReset(runId, episodeKey) {
  let row = targetRow(runId, episodeKey, "plex-a");
  const begun = rw.beginTargetWrite(row.id, { generation: row.generation });
  assert.equal(begun.ok, true, begun.reason);
  row = begun.target;
  assert.equal(rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "confirmed" }).ok, true);
}

test("an unselected Jellyfin library rebuild during a Plex-only run deletes no history and sends no tracker unwatch", async () => {
  await seedWatched(1, 2, 3);
  const run = startPlexRun();
  confirmReset(run.id, "ep:1:1");
  const before = historyRows();
  for (const n of [1, 2, 3]) {
    const result = await applyUnwatchedTransition(episodeMedia(n, "jellyfin"), offline, createLoopStore(), { trackDispatch: false });
    assert.equal(result.rewatchShielded, true, `S01E0${n}`);
    assert.equal(result.summary.details, shield.REWATCH_UNPLAYED_SKIP);
  }
  // Plex itself reporting its own reset, and the unwatched-status poll path (recordId given).
  const plex = await applyUnwatchedTransition(episodeMedia(1, "plex", { itemId: "rk-1", sourceConnectionId: "plex-a" }), offline, createLoopStore(), { recordId: before[0].id });
  assert.equal(plex.rewatchShielded, true);
  assert.deepEqual(historyRows(), before);
  assert.equal(trackerUnwatches().length, 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM loop_keys WHERE key LIKE 'auto-unwatch-burst:%'"), 0, "shielded events never feed the burst guard");
  assert.equal(db.prepare("SELECT state FROM playstate WHERE season = 1 AND episode = 1").get()?.state ?? "watched", "watched");
});

test("an unknown or unread baseline already shields history and blocks watched pushes to that connection only", async () => {
  await seedWatched(1);
  startPlexRun({ watched: null }); // every target still pending_read
  const result = await applyUnwatchedTransition(episodeMedia(1, "emby"), offline, createLoopStore(), { trackDispatch: false });
  assert.equal(result.rewatchShielded, true);
  const media = episodeMedia(1, "manual");
  assert.equal(shield.rewatchWatchedPushBlock(media, { provider: "plex", connectionId: "plex-a" }), shield.REWATCH_WATCHED_SKIP);
  assert.equal(shield.rewatchWatchedPushBlock(media, { provider: "plex", connectionId: "plex-b" }), "", "an unselected connection keeps ordinary sync");
  assert.equal(shield.rewatchWatchedPushBlock(media, { provider: "emby", connectionId: "emby-a" }), "");
  assert.equal(shield.rewatchWatchedPushBlock(media, "plex"), shield.REWATCH_WATCHED_SKIP, "a legacy provider-only target matches by provider");
  assert.equal(shield.rewatchWatchedPushBlock(episodeMedia(9, "manual"), "plex"), "", "an episode outside the run is untouched");
  const { allowed, skipped } = shield.partitionRewatchWatchedTargets(media, [{ provider: "plex", connectionId: "plex-a" }, { provider: "emby", connectionId: "emby-a" }]);
  assert.deepEqual(allowed.map((t) => t.provider), ["emby"]);
  assert.equal(skipped[0].detail, shield.REWATCH_WATCHED_SKIP);
});

test("a same-named show with different show IDs is not shielded through the title match", () => {
  startPlexRun();
  const other = { ...episodeMedia(1, "jellyfin"), ids: { tvdb: "555" } };
  assert.equal(shield.rewatchInboundUnplayedBlock(other), "");
  assert.equal(shield.rewatchInboundUnplayedBlock({ ...episodeMedia(1, "jellyfin"), ids: {} }), shield.REWATCH_UNPLAYED_SKIP, "title and coordinates alone still protect");
  assert.equal(shield.rewatchInboundUnplayedBlock({ type: "movie", title: "Test Show", ids: { tvdb: "100" } }), "");
});

test("frozen item IDs match even when the reporting server numbers the episode differently", () => {
  startPlexRun();
  const alternate = { type: "episode", title: "Renamed - S05E01", showTitle: "Renamed", ids: {}, season: 5, episode: 1, source: "plex", sourceConnectionId: "plex-a", itemId: "rk-2" };
  assert.equal(shield.rewatchInboundUnplayedBlock(alternate), shield.REWATCH_UNPLAYED_SKIP);
});

test("explicit Plekt unwatch still clears history and cancels the episode's pending rewatch work", async () => {
  await seedWatched(1, 2);
  const run = startPlexRun();
  confirmReset(run.id, "ep:1:1");
  const result = await applyUnwatchedTransition(episodeMedia(1, "manual"), offline, createLoopStore(), { includeSourcePlatform: true, force: true, trackDispatch: false });
  assert.notEqual(result.rewatchShielded, true);
  const rows = historyRows().filter((row) => row.episode === 1);
  assert.deepEqual(rows.map((row) => row.sync_action), ["unwatched"], "the watched row was replaced by an explicit unwatch");
  assert.equal(episodeRow(run.id, "ep:1:1").status, "cancelled");
  assert.equal(targetRow(run.id, "ep:1:1", "plex-a").settlement, "cancelled");
  assert.equal(episodeRow(run.id, "ep:1:2").status, "pending", "other episodes keep their rewatch");
  assert.equal(shield.rewatchWatchedPushBlock(episodeMedia(1, "manual"), "plex"), "");
  assert.equal(rw.getRewatchRun(run.id).status, "active");
});

test("an explicit unwatch of the last pending episode ends the run as stopped (Decision 12)", async () => {
  await seedWatched(2, 3);
  const run = startPlexRun();
  assert.equal(shield.cancelRewatchForExplicitUnwatch(episodeMedia(1, "manual")), 1);
  assert.equal(rw.getRewatchRun(run.id).status, "active");
  const before = historyRows();
  for (const n of [2, 3]) assert.equal(shield.cancelRewatchForExplicitUnwatch(episodeMedia(n, "manual")), 1);
  const ended = rw.getRewatchRun(run.id);
  assert.equal(ended.status, "stopped", "the user ended the run, so it is not reported completed");
  assert.ok(ended.ended_at);
  assert.deepEqual(historyRows(), before, "cancelling rewatch work never deletes watch_history");
  assert.equal(count("SELECT COUNT(*) AS n FROM rewatch_targets WHERE run_id = ? AND operation = 'restore'", run.id), 0, "no restore is queued");
});

test("an explicit Plekt unwatch reaches Trakt at once; an automatic Trakt unwatch stays held (Decision 13)", async () => {
  await seedWatched(1, 2);
  const run = startPlexRun();
  confirmReset(run.id, "ep:1:1");
  confirmReset(run.id, "ep:1:2");
  const held = await applyUnwatchedTransition(episodeMedia(2, "trakt"), offline, createLoopStore(), { trackDispatch: false });
  assert.equal(held.rewatchShielded, true, "a tracker-side removal of a protected episode is held");
  assert.equal(trackerUnwatches().length, 0);
  assert.equal(episodeRow(run.id, "ep:1:2").status, "pending");

  const explicit = await applyUnwatchedTransition(episodeMedia(1, "manual"), plexOnly, createLoopStore(), { includeSourcePlatform: true, force: true });
  assert.notEqual(explicit.rewatchShielded, true);
  assert.notEqual(explicit.deferred, true);
  const trakt = (explicit.summary?.targetStates || []).filter((state) => state.target === "trakt");
  assert.ok(trakt.length, `Trakt was dispatched: ${JSON.stringify(explicit.summary)}`);
  assert.ok(trakt.every((state) => !state.deferred && !["skipped", "skipped_by_policy", "deferred"].includes(state.status)), JSON.stringify(trakt));
  assert.ok(trackerUnwatches().some((row) => JSON.parse(row.media_json).episode === 1), "an unwatched intent was queued for Trakt");
  assert.equal(episodeRow(run.id, "ep:1:2").status, "pending", "the held episode keeps its protection");
});

test("delayed events: a failed restore stays shielded, a confirmed restore rejects echoes, then a genuinely later unwatch applies", async () => {
  await seedWatched(1);
  const run = startPlexRun();
  confirmReset(run.id, "ep:1:1");
  rw.stopRewatchRun(run.id);
  let row = targetRow(run.id, "ep:1:1", "plex-a");
  assert.equal(row.operation, "restore");
  row = rw.beginTargetWrite(row.id, { generation: row.generation }).target;
  rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "failed", error: "offline" });
  const delayed = await applyUnwatchedTransition(episodeMedia(1, "plex"), offline, createLoopStore(), { trackDispatch: false });
  assert.equal(delayed.rewatchShielded, true, "a failed restore after Stop still protects history");
  assert.equal(shield.rewatchWatchedPushBlock(episodeMedia(1, "manual"), "plex"), shield.REWATCH_WATCHED_SKIP, "only a restore authorization may write");
  assert.equal(shield.rewatchWatchedPushBlock({ ...episodeMedia(1, "manual"), [shield.REWATCH_RESTORE_KEY]: [row.id] }, "plex"), "");

  // The retry lands; its echo window is still open.
  row = targetRow(run.id, "ep:1:1", "plex-a");
  row = rw.beginTargetWrite(row.id, { generation: row.generation }).target;
  const settledAt = Date.now();
  rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "confirmed", echoExpiresAt: settledAt + 60_000, now: settledAt });
  const echo = await applyUnwatchedTransition(episodeMedia(1, "emby"), offline, createLoopStore(), { trackDispatch: false });
  assert.equal(echo.rewatchShielded, true, "inside the echo window");
  assert.equal(shield.rewatchWatchedPushBlock(episodeMedia(1, "manual"), "plex"), "", "a restored target takes ordinary watched sync again");

  db.prepare("UPDATE rewatch_targets SET echo_expires_at = ? WHERE id = ?").run(settledAt - 1, row.id);
  const stale = { ...episodeMedia(1, "emby"), sourceTimestamp: new Date(settledAt - 5_000).toISOString() };
  assert.equal(shield.rewatchInboundUnplayedBlock(stale), shield.REWATCH_UNPLAYED_SKIP, "an event older than the settlement is stale");

  const later = await applyUnwatchedTransition(episodeMedia(1, "emby"), offline, createLoopStore(), { trackDispatch: false });
  assert.notEqual(later.rewatchShielded, true);
  assert.deepEqual(historyRows().map((r) => r.sync_action), ["unwatched"], "a genuinely later unwatch follows normal policy");
});

test("newest-wins never replaces a protected watch with a partial rewatch play", async () => {
  await seedWatched(1);
  startPlexRun();
  const before = historyRows();
  const result = await tryNewestWinsPartial({ media: { ...episodeMedia(1, "plex"), positionMs: 600_000, durationMs: 2_400_000 }, playstate: { state: "watched" }, config: offline, loopStore: createLoopStore() });
  assert.deepEqual(result, { applied: false, reason: "rewatch_protected" });
  assert.deepEqual(historyRows(), before);
});

test("the central syncMediaPlaystate guard skips a protected Plex target and still syncs unrelated episodes", async () => {
  startPlexRun();
  const sendAll = async (media) => {
    outbound = [];
    const summary = await syncMediaPlaystate({ ...media, syncIntent: "live", providerItems: { plex: ["rk"] } }, plexOnly, null, { trackDispatch: false, includeTrackers: false });
    return { summary, plexCalls: outbound.filter((url) => url.includes("plex.example.test")).length };
  };
  const guarded = await sendAll(episodeMedia(1, "jellyfin"));
  const plexState = guarded.summary.targetStates.find((state) => state.target === "plex");
  assert.equal(plexState?.status, "skipped");
  assert.equal(plexState?.detail, shield.REWATCH_WATCHED_SKIP);
  assert.equal(guarded.plexCalls, 0);
  // A played-flag canonical reconciliation from an unselected server goes through the same guard.
  outbound = [];
  const canonical = await syncCanonicalPlaystate(episodeMedia(2, "jellyfin"), plexOnly, null, "watched", { trackDispatch: false, includeTrackers: false });
  assert.equal(canonical.targetStates.find((state) => state.target === "plex")?.detail, shield.REWATCH_WATCHED_SKIP);
  assert.equal(outbound.filter((url) => url.includes("plex.example.test")).length, 0);
  const unrelated = await sendAll(episodeMedia(9, "jellyfin"));
  assert.ok(unrelated.plexCalls > 0, "an episode outside the run still reaches Plex");
});

test("Force Sync drops planned watched writes to protected targets and rechecks a plan made before the reset", () => {
  const media = { ...episodeMedia(1, "force_sync") };
  const actions = [
    { kind: "mark_played", mediaKey: "k1", media, target: "plex", connectionId: "plex-a" },
    { kind: "mark_played", mediaKey: "k1", media, target: "emby", connectionId: "emby-a" },
    { kind: "mark_unplayed", mediaKey: "k2", media: episodeMedia(2, "force_sync"), target: "plex", connectionId: "plex-a" },
  ];
  const planned = shield.withoutRewatchProtectedWrites(actions, []);
  assert.equal(planned.length, 3, "no rewatch state: the plan is unchanged");
  startPlexRun();
  const skipped = [];
  const kept = shield.withoutRewatchProtectedWrites(actions, skipped);
  assert.deepEqual(kept.map((a) => `${a.kind}:${a.target}`), ["mark_played:emby", "mark_unplayed:plex"]);
  assert.equal(skipped[0].reason, shield.REWATCH_WATCHED_SKIP);
  // Executor recheck on the plan computed earlier.
  assert.equal(shield.rewatchActionBlocked(actions[0]), shield.REWATCH_WATCHED_SKIP);
  assert.equal(shield.rewatchActionBlocked(actions[1]), "");
  assert.equal(shield.rewatchActionBlocked(actions[2]), "", "unplayed writes are never blocked");
});

test("Full Sync push-out leaves a protected copy unplayed and counts it", () => {
  const snapshot = { tenantId: "t", progress: [], queryCount: 3, history: [],
    playstate: [{ media_type: "episode", title: "Test Show - S01E01", show_title: "Test Show", tvdb_id: "100", season: 1, episode: 1, state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z" }] };
  const record = (connectionId) => ({ source: "provider", kind: "playstate", connectionId, itemId: `${connectionId}-1`, state: "unwatched", copies: [`${connectionId}-1`], libraryIds: ["lib"], lastPlayedAt: 1,
    media: { type: "episode", title: "Test Show - S01E01", showTitle: "Test Show", ids: { tvdb: "100" }, season: 1, episode: 1 } });
  const inventories = [
    { connectionId: "plex-a", provider: "plex", libraryIds: ["lib"], records: [record("plex-a")] },
    { connectionId: "emby-a", provider: "emby", libraryIds: ["lib"], records: [record("emby-a")] },
  ];
  const plain = planPushOut({ snapshot, inventories });
  startPlexRun();
  const guarded = planPushOut({ snapshot, inventories, rewatchProtected: shield.isRewatchTargetShielded });
  assert.ok(plain.writes.some((a) => a.connectionId === "plex-a"), "fixture: Plex would be written without a rewatch");
  assert.deepEqual(guarded.writes.map((a) => a.connectionId), plain.writes.filter((a) => a.connectionId !== "plex-a").map((a) => a.connectionId));
  assert.equal(guarded.servers.find((s) => s.connectionId === "plex-a").rewatchSkipped, 1);
});

test("library availability and new-item sync do not re-mark an intentionally unplayed rewatch target", async () => {
  await seedWatched(1);
  startPlexRun();
  assert.equal(shield.isRewatchTargetShielded({ ...episodeMedia(1, "plex"), itemId: "rk-1" }, { provider: "plex", connectionId: undefined }), true);
  const result = await applyWatchedStateToNewItem({ ...episodeMedia(1, "plex"), sourceConnectionId: "" }, plexOnly);
  assert.equal(result.applied, false);
  assert.equal(result.reason, shield.REWATCH_WATCHED_SKIP);
  assert.equal(outbound.filter((url) => url.includes("plex.example.test")).length, 0);
});

test("dismissing a rewatch-bound review re-marks only the reporting server unplayed and keeps history and the pending episode", async () => {
  await seedWatched(1);
  const run = startPlexRun();
  confirmReset(run.id, "ep:1:1"); // a review is only created from a confirmed-unplayed target (Step 3)
  const bound = targetRow(run.id, "ep:1:1", "plex-a");
  const review = {
    id: "review-1", status: "pending", source: "plex", connectionId: "plex-a", rewatchRunId: run.id, rewatchEpisodeKey: "ep:1:1",
    media_key: rw.rewatchReviewMediaKey("episode:1:1:tvdb:100", run.id, "plex-a"), media: episodeMedia(1, "plex"),
    media_json: JSON.stringify({ ...episodeMedia(1, "plex"), rewatchTargetId: bound.id, rewatchTargetGeneration: bound.generation }),
  };
  assert.equal(isRewatchReview(review), true);
  assert.equal(isRewatchReview({ media_key: "episode:1:1:tvdb:100" }), false);
  const calls = [];
  const before = historyRows();
  const result = await dismissRewatchReview(review, {
    loadConfig: async () => plexOnly,
    dispatchUnplayed: async (media, config, loop, options) => { calls.push({ media, options }); return { status: "success", targetStates: [{ target: "plex", status: "success" }] }; },
    setStatus: (id, status, mode) => ({ id, status, decision_mode: mode }),
    appendHistory: async () => null,
  });
  assert.equal(result.action, "rewatch_unplayed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.includeTrackers, false);
  assert.deepEqual(calls[0].media.syncTargets, ["plex-a"]);
  assert.deepEqual(historyRows(), before);
  assert.equal(trackerUnwatches().length, 0);
  assert.equal(episodeRow(run.id, "ep:1:1").status, "pending");
  await assert.rejects(dismissRewatchReview(review, {
    loadConfig: async () => plexOnly, setStatus: () => assert.fail("must stay pending"), appendHistory: async () => null,
    dispatchUnplayed: async () => ({ status: "skipped", details: "Watched/played syncing is disabled.", targetStates: [] }),
  }), /remains pending/);
});

test("the Silo state reconciler records a rewatch reset as an observation and never calls the unwatch transition", async () => {
  const { handleSiloUserStateEvent } = await import("../server/src/utils/siloStateReconciler.js");
  startPlexRun();
  const observations = [];
  let unwatchCalls = 0;
  const options = {
    now: Date.parse("2026-12-06T12:02:00Z"), selectedLibraryIds: ["selected"],
    deps: {
      fetchSiloCatalogItemDetail: async () => ({ item: { content_id: "silo-ep-1", type: "episode", library_id: "selected", title: "Pilot",
        series_title: "Test Show", show_title: "Test Show", season_number: 1, episode_number: 1, series_tvdb_id: "100", user_state: { played: false } } }),
      getPlaystateForMedia: async () => ({ state: "watched", watched_at: "2026-12-06T12:00:00Z" }),
      getPlaystateForMediaSync: () => ({ state: "watched", watched_at: "2026-12-06T12:00:00Z" }),
      getSiloStateObservation: () => ({ played: true, confirmedPlayedAt: "2026-12-06T12:01:00Z", observedAt: "2026-12-06T12:01:00Z" }),
      upsertSiloStateObservation: (row) => observations.push(row),
      applyUnwatchedTransition: async () => { unwatchCalls += 1; return { alreadyUnwatched: false }; },
      rewatchInboundUnplayedBlock: (media) => (media.season === 1 && media.episode === 1 ? shield.REWATCH_UNPLAYED_SKIP : ""),
      findRecentSiloWritebackDelivery: () => null, lastOutboundPlayedMarkAt: async () => null, watchedPlayedSyncEnabled: () => true,
      clearOutboundPlayedMarks: async () => {}, recordSyncHistory: async () => {},
    },
  };
  const connection = { provider: "silo", connectionId: "silo-main", serverId: "host", accountId: "account", profileId: "profile", apiKey: "k", monitoringApiKey: "m", baseUrl: "http://silo.test" };
  const result = await handleSiloUserStateEvent(connection, { profile_id: "profile", content_id: "silo-ep-1", library_id: "selected" }, {}, null, options);
  if (result.outcome?.action === "skipped_invalid_media") return assert.fail("fixture did not resolve as an episode");
  assert.equal(result.outcome.action, "rewatch_shielded");
  assert.equal(unwatchCalls, 0);
  assert.equal(observations.at(-1)?.lastSource ?? observations.at(-1)?.last_source, "rewatch");
});

test("the webhook unplayed hook answers with a skip only for shielded episodes", () => {
  startPlexRun();
  assert.deepEqual(shield.rewatchWebhookUnplayedResponse(episodeMedia(1, "emby")), { ok: true, deleted: false, unplayed: true, inserted: false, skipped: true, reason: shield.REWATCH_UNPLAYED_SKIP });
  assert.equal(shield.rewatchWebhookUnplayedResponse(episodeMedia(9, "emby")), null);
});
