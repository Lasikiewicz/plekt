// Show rewatch Step 3: completion, reviews and recoverable propagation.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-completion-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const shield = await import("../server/src/utils/rewatchShield.js");
const done = await import("../server/src/utils/rewatchCompletion.js");
const policy = await import("../server/src/utils/rewatchTrackerPolicy.js");
const trackerRepo = await import("../server/src/utils/trackerConnectionRepo.js");
const { applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { dismissRewatchReview } = await import("../server/src/utils/rewatchReviewDismiss.js");
const { SAME_EVENT_WINDOW_MS } = await import("../server/src/utils/dataRepo.js");

const SHOW = { key: "show:tvdb:100", title: "Test Show", titleKey: shield.rewatchShowTitleKey("Test Show"), ids: { tvdb: "100", tmdb: "200" } };
const EPISODES = [1, 2, 3].map((n) => ({ key: `ep:1:${n}`, title: `Test Show - S01E0${n}`, season: 1, episode: n, ids: { tvdb: `91${n}` } }));
const offline = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
const MIN = 60_000;
const BASE = Date.now() - 6 * 60 * MIN; // prior play time; every event below is relative to it
const iso = (ms) => new Date(ms).toISOString();

const episodeMedia = (n, source, extra = {}) => ({
  type: "episode", title: `Test Show - S01E0${n}`, showTitle: "Test Show", ids: { tvdb: "100" }, season: 1, episode: n, isValid: true, source,
  ...(source === "plex" ? { sourceConnectionId: "plex-a", itemId: `rk-${n}` } : {}), ...extra,
});
const watchRows = (n) => db.prepare("SELECT * FROM watch_history WHERE season = 1 AND episode = ? AND sync_action = 'watched' ORDER BY watched_at").all(n);
const episodeRow = (runId, n) => db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? AND episode_key = ?").get(runId, `ep:1:${n}`);
const targetRow = (runId, n) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = 'plex-a'").get(runId, `ep:1:${n}`);
const intents = (id) => db.prepare("SELECT * FROM tracker_write_intents WHERE watch_record_id = ? ORDER BY provider").all(id);

const realFetch = globalThis.fetch;
let outbound = [];
test.beforeEach(() => {
  for (const table of ["rewatch_runs", "manual_watch_reviews", "tracker_write_intents", "tracker_item_state", "tracker_play_history",
    "tracker_connections", "watch_history", "playstate", "playback_progress", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  outbound = [];
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error("offline test"); };
  for (const provider of ["trakt", "simkl"]) {
    trackerRepo.saveTrackerConnection({ provider, remoteUserId: `${provider}-account`, accessToken: "t", refreshToken: "t", accessTokenExpiresAt: Date.now() + 3600000 });
  }
});
test.after(() => { globalThis.fetch = realFetch; });

async function seedWatched(n, at = BASE) {
  await applyWatchedTransition({ ...episodeMedia(n, "trakt"), watched_at: iso(at) }, offline, createLoopStore(), { trackDispatch: false });
}

// A Plex-only run started one minute after the prior play. `reset` confirms
// the reset on plex-a; `watched: false` makes plex-a baseline unplayed.
function startRun({ watched = true, reset = true, startedAt = BASE + MIN } = {}) {
  const { run } = rw.createRewatchRun({
    requestId: crypto.randomUUID(), show: SHOW, scope: "show", episodes: EPISODES, now: startedAt,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "plex-a", itemId: `rk-${ep.episode}` })),
  });
  for (const ep of EPISODES) {
    let row = targetRow(run.id, ep.episode);
    assert.equal(rw.recordTargetBaseline(row.id, { generation: row.generation, watched }).ok, true);
    if (watched && reset) {
      row = rw.beginTargetWrite(row.id, { generation: targetRow(run.id, ep.episode).generation }).target;
      assert.equal(rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "confirmed" }).ok, true);
    }
  }
  return run;
}

test("a play after Start, 30 minutes after the prior play, inserts a second row, completes the episode and queues Trakt but never Simkl", async () => {
  await seedWatched(1);
  const run = startRun();
  const result = await done.tryRewatchCompletion(episodeMedia(1, "plex", { watched_at: iso(BASE + 30 * MIN) }), offline, createLoopStore());
  assert.equal(result.inserted, true, result.reason);
  assert.equal(watchRows(1).length, 2, "the prior play is kept and a new row is added");
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(episodeRow(run.id, 1).watch_ref, result.id);
  assert.equal(targetRow(run.id, 1).settlement, "completed");
  const byProvider = Object.fromEntries(intents(result.id).map((row) => [row.provider, row]));
  assert.equal(JSON.parse(byProvider.trakt.media_json)[rw.REWATCH_INTENT_MARKER], run.id, "the Trakt intent is tagged for wipe fencing");
  assert.equal(byProvider.simkl.status, "cancelled");
  assert.equal(byProvider.simkl.last_error, policy.SIMKL_REWATCH_SKIP);
  assert.equal(policy.isRewatchSimklPlay({ watchRecordId: result.id }), true);
  assert.ok(!outbound.some((url) => url.includes("simkl")), "nothing is sent to Simkl");
  assert.equal(shield.rewatchWatchedPushBlock(episodeMedia(1, "manual"), { provider: "plex", connectionId: "plex-a" }), "", "the completed episode may propagate");
  // A later genuine play of the completed episode follows the ordinary rules.
  assert.equal(await done.tryRewatchCompletion(episodeMedia(1, "plex", { watched_at: iso(BASE + 90 * MIN) }), offline, createLoopStore()), null);
});

test("the duplicate floor holds a short repeat pending; a delayed replay stays held; a distinct later play completes once", async () => {
  await seedWatched(2);
  const run = startRun();
  const short = episodeMedia(2, "plex", { watched_at: iso(BASE + 5 * MIN) });
  for (let attempt = 0; attempt < 2; attempt += 1) { // the second is the same event delivered ten minutes later
    const held = await done.tryRewatchCompletion(short, offline, createLoopStore(), { now: BASE + (5 + attempt * 10) * MIN });
    assert.equal(held.inserted, false);
    assert.equal(held.reason, "duplicate_floor");
  }
  assert.equal(watchRows(2).length, 1);
  assert.equal(episodeRow(run.id, 2).status, "pending");
  assert.equal(shield.rewatchInboundUnplayedBlock(episodeMedia(2, "jellyfin")), shield.REWATCH_UNPLAYED_SKIP, "protection is intact");
  assert.equal(outbound.length, 0, "no outbound play");
  const later = await done.tryRewatchCompletion(episodeMedia(2, "plex", { watched_at: iso(BASE + 5 * MIN + SAME_EVENT_WINDOW_MS + MIN) }), offline, createLoopStore());
  assert.equal(later.inserted, true);
  assert.equal(watchRows(2).length, 2);
});

test("ambiguous and pre-Start timestamps never complete; tracker sources are not completion sources", async () => {
  await seedWatched(1);
  const run = startRun();
  const noDate = await done.tryRewatchCompletion(episodeMedia(1, "plex"), offline, createLoopStore());
  assert.equal(noDate.reason, "ambiguous_event_time");
  const early = await done.tryRewatchCompletion(episodeMedia(1, "plex", { watched_at: iso(BASE + 30_000) }), offline, createLoopStore());
  assert.equal(early.reason, "before_start");
  assert.equal(done.rewatchCompletionDecision({ ...episodeMedia(1, "trakt"), watched_at: iso(BASE + 30 * MIN) }), null);
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(watchRows(1).length, 1);
});

test("simultaneous reports (webhook and poll, or two apps) record exactly one new row", async () => {
  await seedWatched(3);
  const run = startRun();
  const at = iso(BASE + 40 * MIN);
  const results = await Promise.all([
    done.tryRewatchCompletion(episodeMedia(3, "plex", { watched_at: at }), offline, createLoopStore()),
    done.tryRewatchCompletion(episodeMedia(3, "jellyfin", { watched_at: at }), offline, createLoopStore()),
    done.webhookRewatchResponse(episodeMedia(3, "emby", { watched_at: at }), offline, createLoopStore()),
  ]);
  assert.equal(results.filter((r) => r?.inserted).length, 1, "losers find nothing pending or lose the write lock race");
  assert.equal(watchRows(3).length, 2);
  assert.equal(episodeRow(run.id, 3).status, "completed");
});

test("parallel completions of different episodes each record one row and the run completes", async () => {
  for (const n of [1, 2, 3]) await seedWatched(n);
  const run = startRun();
  const results = await Promise.all([1, 2, 3].map((n) => done.tryRewatchCompletion(episodeMedia(n, "plex", { watched_at: iso(BASE + (20 + n) * MIN) }), offline, createLoopStore())));
  assert.deepEqual(results.map((r) => r.inserted), [true, true, true]);
  assert.equal(rw.getRewatchRun(run.id).status, "completed");
  for (const n of [1, 2, 3]) assert.equal(watchRows(n).length, 2);
});

test("an explicit Plekt mark-watched completes a pending episode; it keeps the user's date", async () => {
  await seedWatched(1);
  const run = startRun();
  const media = { ...episodeMedia(1, "manual"), watched_at: iso(BASE + MIN) }; // exactly the run's start: allowed
  const record = { title: media.title, media_type: "episode", source: "manual", season: 1, episode: 1, tvdb_id: "100", watched_at: media.watched_at };
  const inserted = done.manualRewatchInsert(media, record, offline);
  assert.ok(inserted?.id);
  assert.equal(inserted.record.watched_at, media.watched_at);
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(done.manualRewatchInsert(media, record, offline), null, "a second call finds nothing pending");
});

test("Decision 15: a manual mark-watched dated before Start is rejected and the episode stays pending", async () => {
  await seedWatched(1);
  const run = startRun();
  const media = { ...episodeMedia(1, "manual"), watched_at: iso(BASE - 60 * MIN) };
  const record = { title: media.title, media_type: "episode", source: "manual", season: 1, episode: 1, tvdb_id: "100", watched_at: media.watched_at };
  assert.equal(done.rewatchCompletionDecision(media, { manual: true }).reason, "manual_before_start");
  assert.throws(() => done.assertManualRewatchDate(media, record), (error) => error.code === "REWATCH_DATE_BEFORE_START" && /on or after the rewatch started/.test(error.message));
  assert.throws(() => done.manualRewatchInsert(media, record, offline), /on or after the rewatch started/, "the helper never falls back to an ordinary insert");
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(watchRows(1).length, 1, "no watch row is inserted");
  assert.equal(outbound.length, 0, "no outbound write");
  // With no pending rewatch episode the date check does not apply.
  rw.stopRewatchRun(run.id);
  assert.doesNotThrow(() => done.assertManualRewatchDate(media, record));
});

test("Decision 20: a date with no time counts from midnight, so the Start day is refused when the run began later that day", async () => {
  await seedWatched(1);
  const startedAt = BASE + MIN;
  const run = startRun({ startedAt });
  const startDay = iso(startedAt).slice(0, 10);
  assert.ok(Date.parse(startDay) < startedAt, "midnight of the Start day is before the run started");
  const media = { ...episodeMedia(1, "manual"), watched_at: startDay };
  const record = { title: media.title, media_type: "episode", source: "manual", season: 1, episode: 1, tvdb_id: "100", watched_at: startDay };
  assert.equal(done.rewatchCompletionDecision(media, { manual: true }).reason, "manual_before_start");
  assert.throws(() => done.assertManualRewatchDate(media, record), (error) => error.code === "REWATCH_DATE_BEFORE_START"
    && /counts from midnight/.test(error.message) && /add a time after the start, or choose a later date/.test(error.message));
  const later = iso(startedAt + MIN); // the same day with a time after Start
  assert.doesNotThrow(() => done.assertManualRewatchDate({ ...media, watched_at: later }, { ...record, watched_at: later }));
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(watchRows(1).length, 1);
});

test("Decision 19: a review approval dated before Start is refused like a manual mark-watched; the review stays open", async () => {
  await seedWatched(1);
  const run = startRun();
  const queued = await done.tryRewatchCompletion(episodeMedia(1, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: true });
  assert.equal(queued.queued, true);
  const review = db.prepare("SELECT * FROM manual_watch_reviews WHERE id = ?").get(queued.reviewId);
  const sent = [];
  const deps = { loadConfig: async () => offline, send: async (m) => { sent.push(m); return { status: "success", targetStates: [] }; } };
  await assert.rejects(done.approveRewatchReview({ ...review }, "custom", iso(BASE - 60 * MIN), deps),
    (error) => error.code === "REWATCH_DATE_BEFORE_START" && error.status === 409 && /on or after the rewatch started/.test(error.message));
  assert.equal(db.prepare("SELECT status FROM manual_watch_reviews WHERE id = ?").get(review.id).status, "pending", "the review stays open");
  assert.equal(watchRows(1).length, 1, "nothing is inserted");
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(sent.length, 0, "no server write");
  assert.equal(outbound.length, 0);
  // A custom date after Start approves the same review.
  const approved = await done.approveRewatchReview({ ...review }, "custom", iso(BASE + 30 * MIN), deps);
  assert.equal(approved.status, "approved");
  assert.equal(watchRows(1).length, 2);
  assert.equal(sent.length, 1);
});

test("Decision 16: a Trakt play recorded during a run leaves the episode pending and completes nothing", async () => {
  await seedWatched(1);
  const run = startRun();
  const trakt = { ...episodeMedia(1, "trakt"), watched_at: iso(BASE + 30 * MIN) };
  assert.equal(done.rewatchCompletionDecision(trakt), null, "a tracker source is never a completion source");
  assert.equal(await done.tryRewatchCompletion(trakt, offline, createLoopStore()), null);
  await applyWatchedTransition(trakt, offline, createLoopStore(), { trackDispatch: false }); // the ordinary tracker ingest path
  const episode = episodeRow(run.id, 1);
  assert.equal(episode.status, "pending");
  assert.equal(episode.watch_ref, null, "no watch row is bound as the completion");
  assert.equal(targetRow(run.id, 1).settlement, null, "the target is not settled");
  assert.notEqual(shield.rewatchWatchedPushBlock(episodeMedia(1, "manual"), { provider: "plex", connectionId: "plex-a" }), "", "plex-a stays protected from a watched push");
  assert.ok(!db.prepare("SELECT 1 FROM tracker_write_intents WHERE json_extract(media_json, ?) IS NOT NULL").get(`$.${rw.REWATCH_INTENT_MARKER}`), "no rewatch play is queued to trackers");
});

test("Decision 17: recent import and the Plex adaptive poller are not wired; their shared gate keeps the episode pending", async () => {
  const fs = await import("node:fs");
  for (const file of ["recentWatchImport.js", "recentWatchImportInsert.js", "plexAdaptivePoller.js"]) {
    const source = fs.readFileSync(new URL(`../server/src/utils/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /rewatchCompletion|tryRewatchCompletion|completeRewatchPlay/, `${file} must stay unwired for completion`);
  }
  const { libraryHistoryDecision } = await import("../server/src/utils/recentWatchImport.js");
  const { insertRecentWatchIfMissing } = await import("../server/src/utils/recentWatchImportInsert.js");
  const dataRepo = await import("../server/src/utils/dataRepo.js");
  await seedWatched(1);
  const run = startRun();
  const media = episodeMedia(1, "plex", { watched_at: iso(BASE + 30 * MIN), playedFlagOnly: true });
  const existing = dataRepo.findWatchedByAnyMediaKeySync(media);
  const playstate = dataRepo.getPlaystateForMediaSync(media);
  // The run keeps the prior watch row and the watched playstate, so review mode
  // skips the flag and immediate mode reaches only the insert-if-missing gate.
  assert.ok(existing, "rewatch Start keeps the prior watch row");
  assert.equal(playstate?.state, "watched");
  assert.equal(libraryHistoryDecision({ requiresReview: true, existing, playstate }), "skip_already_watched");
  assert.equal(libraryHistoryDecision({ requiresReview: false, existing, playstate }), "import");
  const record = dataRepo.mediaToWatchRecord(media, "plex");
  const outcome = insertRecentWatchIfMissing(media, record, { prefetch: false, shouldSkip: (state) => { const d = libraryHistoryDecision(state); return d === "import" ? "" : d; } });
  assert.equal(outcome.inserted, false);
  assert.equal(outcome.reason, "already_watched");
  assert.equal(watchRows(1).length, 1, "a Plex mark seen only by polling records nothing");
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM manual_watch_reviews").get().n, 0, "no review is queued");
});

test("a fresh app flag follows the policy: review is bound to the run, approval completes, and a stale approval is rejected", async () => {
  await seedWatched(1); await seedWatched(2);
  const run = startRun();
  const flag = (n) => episodeMedia(n, "plex", { playedFlagOnly: true });
  const queued = await done.tryRewatchCompletion(flag(1), offline, createLoopStore(), { requiresReview: true });
  assert.equal(queued.queued, true);
  const review = db.prepare("SELECT * FROM manual_watch_reviews WHERE id = ?").get(queued.reviewId);
  assert.equal(review.rewatch_run_id, run.id);
  assert.equal(review.rewatch_episode_key, "ep:1:1");
  assert.equal(review.connection_id, "plex-a");
  assert.equal((await done.tryRewatchCompletion(flag(1), offline, createLoopStore(), { requiresReview: true })).queued, false, "one review per binding");
  const sent = [];
  const approved = await done.approveRewatchReview({ ...review, rewatchRunId: run.id, rewatchEpisodeKey: "ep:1:1" }, "now", "", { loadConfig: async () => offline, send: async (m) => { sent.push(m); return { status: "success", targetStates: [] }; } });
  assert.equal(approved.status, "approved");
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(sent.length, 1);
  // Immediate policy completes episode 2 without a review.
  assert.equal((await done.tryRewatchCompletion(flag(2), offline, createLoopStore(), { requiresReview: false })).inserted, true);
  assert.equal(watchRows(2).length, 2);
});

// Live regression (verification worker A, 18 December 2026): the listing closed every rewatch
// review as "already watched" (the kept history), and approval of a listed review always said
// target_changed because the normalised media dropped the target id.
test("a listed rewatch review stays pending while its run is active and approves through the listed object", async () => {
  const { listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
  await seedWatched(1);
  const run = startRun();
  const queued = await done.tryRewatchCompletion(episodeMedia(1, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: true });
  const listed = listPendingManualWatchReviews().find((review) => review.id === queued.reviewId);
  assert.ok(listed, "the review is listed, not closed by the kept watch");
  assert.equal(db.prepare("SELECT status FROM manual_watch_reviews WHERE id = ?").get(queued.reviewId).status, "pending");
  assert.equal(done.rewatchReviewStaleReason(listed), "");
  const approved = await done.approveRewatchReview(listed, "now", "", { loadConfig: async () => offline, send: async () => ({ status: "success", targetStates: [] }) });
  assert.equal(approved.status, "approved");
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(watchRows(1).length, 2);
});

test("stale review approval and dismissal after Stop record nothing and never re-mark the server", async () => {
  await seedWatched(1);
  const run = startRun();
  const queued = await done.tryRewatchCompletion(episodeMedia(1, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: true });
  const pending = db.prepare("SELECT * FROM manual_watch_reviews WHERE id = ?").get(queued.reviewId);
  rw.stopRewatchRun(run.id);
  assert.equal(db.prepare("SELECT status FROM manual_watch_reviews WHERE id = ?").get(queued.reviewId).status, "dismissed", "Stop invalidates the review");
  await assert.rejects(done.approveRewatchReview({ ...pending }, "now", "", { loadConfig: async () => offline }), /no longer pending|out of date/);
  let unplayed = 0;
  const dismissed = await dismissRewatchReview({ ...pending, rewatchRunId: run.id }, { dispatchUnplayed: async () => { unplayed += 1; return { targetStates: [{ status: "success" }] }; }, loadConfig: async () => offline });
  assert.equal(dismissed.action, "rewatch_stale");
  assert.equal(unplayed, 0);
  assert.equal(watchRows(1).length, 1);
});

test("flags from restoring, echoing, unselected or not-yet-reset targets are ignored; a baseline-unplayed target accepts one", async () => {
  await seedWatched(1); await seedWatched(2);
  let run = startRun({ reset: false }); // reset still outstanding: the flag is a stale snapshot
  assert.equal((await done.tryRewatchCompletion(episodeMedia(1, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: false })).reason, "flag_not_accepted");
  assert.equal((await done.tryRewatchCompletion(episodeMedia(1, "emby", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: false })).reason, "flag_unselected_connection");
  rw.stopRewatchRun(run.id);
  db.prepare("DELETE FROM rewatch_runs").run();
  run = startRun({ watched: false }); // already unplayed at Start: no reset or restore, but a fresh flag counts
  assert.equal(rw.listOutstandingRewatchTargets().filter((t) => t.action !== "read").length, 0, "no reset is queued");
  const echo = targetRow(run.id, 2);
  db.prepare("UPDATE rewatch_targets SET echo_expires_at = ? WHERE id = ?").run(Date.now() + 60_000, echo.id);
  assert.equal((await done.tryRewatchCompletion(episodeMedia(2, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: false })).reason, "flag_not_accepted");
  assert.equal((await done.tryRewatchCompletion(episodeMedia(1, "plex", { playedFlagOnly: true }), offline, createLoopStore(), { requiresReview: false })).inserted, true);
  assert.equal(rw.stopRewatchRun(run.id).ok, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rewatch_targets WHERE run_id = ? AND operation = 'restore'").get(run.id).n, 0, "nothing to restore");
});

test("after a crash between commit and the first send, the row and its Trakt intent stay discoverable for the sweep", async () => {
  await seedWatched(1);
  const run = startRun();
  const media = episodeMedia(1, "plex", { watched_at: iso(BASE + 30 * MIN) });
  const decision = done.rewatchCompletionDecision(media);
  const committed = done.completeRewatchPlay(decision, media, { config: offline, watchedAt: media.watched_at }); // then the process dies
  assert.equal(committed.inserted, true);
  const row = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(committed.id);
  assert.match(row.sync_dispatch_telemetry, /Dispatch status: pending/);
  assert.deepEqual(policy.rewatchUnsentTraktRecordIds(), [committed.id]);
  assert.equal(episodeRow(run.id, 1).status, "completed");
  // A replayed completion after restart finds nothing pending and adds nothing.
  assert.equal(await done.tryRewatchCompletion(media, offline, createLoopStore()), null);
  assert.equal(watchRows(1).length, 2);
});
