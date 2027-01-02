// Show rewatch completion (plan/active/show-rewatch, Step 3). Every ingest
// path asks this module whether a completed play or watched flag finishes a
// pending rewatch episode, so the rule is decided once:
//  - the episode must be pending in an active run;
//  - the event time (never the arrival time) must be after the run started
//    and at least SAME_EVENT_WINDOW_MS from the newest watch of the episode
//    (the duplicate/echo floor; sameEventDuplicateIds is unchanged);
//  - an app watched flag counts only from a selected target that is confirmed
//    or originally unplayed, outside any echo window, and last seen unplayed.
// The winning transaction inserts the watch (pending dispatch telemetry and
// captured tracker intents), settles the episode and its targets and closes
// the episode's other reviews. Network sends happen only after it commits; a
// crash before them leaves a pending row the dispatch sweep recovers.
import crypto from "node:crypto";
import { db } from "../db.js";
import { COMPANION_SOURCE } from "./companion/sources.js";
import { isAuthoritativeRestoreActive, loadMediaConfig } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import {
  SAME_EVENT_WINDOW_MS, deletePlaybackProgressSync, findLatestWatchedByAnyMediaKeySync, insertWatchRecordSync, mediaKeyFor,
  mediaToWatchRecord, setPlaystateForMediaIdentitySync, supersedeUnwatchedTransitionsForRecordSync, updateWatchTelemetry,
} from "./dataRepo.js";
import { manualWatchReviewMedia, setManualWatchReviewStatus } from "./manualWatchReview.js";
import { acquirePendingDispatch } from "./pendingDispatchGuard.js";
import { hasAnyRewatchState, rewatchEpisodesFor } from "./rewatchShield.js";
import { dropOlderServerDispatches } from "./rewatchSupersede.js";
import { REWATCH_INTENT_MARKER, completeRewatchEpisode, getRewatchRun, rewatchReviewMediaKey, targetState } from "./rewatchState.js";
import { tagRewatchTrackerIntents } from "./rewatchTrackerPolicy.js";
import { inboundTargetConnectionId } from "./syncConnectionRouting.js";
import { telemetryByConnection } from "./syncHistoryTelemetry.js";
import { syncMediaPlaystate } from "./syncOrchestrator.js";
import { trackerProviderForSource } from "./trackers/registry.js";
import { watchImportMode } from "./tuning.js";

const COMPLETION_SOURCES = new Set(["plex", "emby", "jellyfin", "silo", COMPANION_SOURCE]);
const text = (value) => String(value ?? "").trim();
const timeMs = (value) => {
  const parsed = typeof value === "number" ? value : Date.parse(text(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};
const reject = (base, reason) => ({ ...base, ok: false, reason });
// Decisions 15, 19 and 20: an explicit date must be at or after Start. A date
// with no time parses as midnight, so the Start day itself is refused when
// the run began later that day.
const manualBeforeStart = (run, eventAt) => eventAt < Number(run?.started_at);

const episodeStateStmt = db.prepare(`SELECT e.status, r.status AS run_status FROM rewatch_episodes e
  JOIN rewatch_runs r ON r.id = e.run_id WHERE e.run_id = ? AND e.episode_key = ?`);
const targetStmt = db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = ?");

function withinDuplicateFloor(media, eventAt) {
  const latest = findLatestWatchedByAnyMediaKeySync(media);
  const latestAt = timeMs(latest?.watched_at);
  return Boolean(latestAt) && Math.abs(latestAt - eventAt) < SAME_EVENT_WINDOW_MS;
}

// The app flag rule, also used to revalidate a review on approval.
function flagTargetReason(target, now) {
  if (!target) return "flag_unselected_connection";
  if (!targetState(target).acceptsAppWatchedFlag || Number(target.echo_expires_at) > now) return "flag_not_accepted";
  if (Number(target.latest_watched) === 1) return "flag_not_fresh";
  return "";
}

// Returns null when no pending rewatch episode is involved (callers continue
// with their ordinary rules). Otherwise { ok, reason, ... }: a rejection is
// authoritative, so the caller records nothing and the episode stays pending.
// `manual` is an explicit Plekt mark-watched: the user's own date stands.
// `live` marks an event whose arrival time is its event time when the payload
// has no date; any other caller without a date is ambiguous and rejected.
export function rewatchCompletionDecision(media, { flag = Boolean(media?.playedFlagOnly), manual = false, live = false, connectionId = "", now = Date.now() } = {}) {
  if (!media || !hasAnyRewatchState(now)) return null;
  const source = text(media.source).toLowerCase();
  if (!manual && (!COMPLETION_SOURCES.has(source) || trackerProviderForSource(source))) return null;
  const conn = text(connectionId) || text(inboundTargetConnectionId(media, media.source));
  const episodes = rewatchEpisodesFor(media, { connectionId: conn }).filter((row) => row.status === "pending" && row.run_status === "active");
  if (!episodes.length) return null;
  const base = { episode: episodes[0], run: getRewatchRun(episodes[0].run_id), connectionId: conn, flag: Boolean(flag), manual };
  if (episodes.length > 1) return reject(base, "ambiguous_episode");
  // Decision 15: an explicit mark-watched must be dated at or after Start.
  if (manual) {
    const eventAt = timeMs(media.watched_at) || now;
    return manualBeforeStart(base.run, eventAt) ? reject(base, "manual_before_start") : { ...base, ok: true, eventAt };
  }
  // A flag carries no playback time: it is observed now (stale snapshots are
  // rejected by the target rules below).
  const eventAt = flag ? now : timeMs(media.watched_at) || (live ? now : 0);
  if (!eventAt) return reject(base, "ambiguous_event_time");
  if (eventAt <= Number(base.run.started_at)) return reject(base, "before_start");
  if (flag) {
    const reason = flagTargetReason(base.episode.targets.find((row) => row.connection_id === conn), now);
    if (reason) return reject(base, reason);
  }
  if (withinDuplicateFloor(media, eventAt)) return reject(base, "duplicate_floor");
  return { ...base, ok: true, eventAt };
}

function invalidateEpisodeReviews(runId, episodeKey, keepReviewId, now) {
  db.prepare(`UPDATE manual_watch_reviews SET status = 'dismissed', decision_mode = 'rewatch_invalidated', updated_at = ?, reviewed_at = ?
    WHERE rewatch_run_id = ? AND rewatch_episode_key = ? AND status = 'pending' AND id <> ?`).run(now, now, runId, episodeKey, text(keepReviewId));
}

// The winning transaction. Revalidates under the write lock, so of two
// simultaneous reports (webhook and poll, or two apps) exactly one inserts.
export function completeRewatchPlay(decision, media, { config = null, watchedAt = "", record = null, reviewId = "", now = Date.now() } = {}) {
  const runId = decision.episode.run_id;
  const episodeKey = decision.episode.episode_key;
  const source = text(media.source) || "manual";
  const row = record ? { ...record } : mediaToWatchRecord({ ...media, watched_at: watchedAt || media.watched_at, syncAction: "watched" }, source);
  row.sync_action = "watched";
  row.sync_dispatch_telemetry = `Origin: ${source}\nLoop-check: Passed\nDispatch status: pending\nDetails: Rewatch play propagation queued.`;
  return db.transaction(() => {
    const state = episodeStateStmt.get(runId, episodeKey);
    if (!state || state.status !== "pending" || state.run_status !== "active") return { inserted: false, reason: "episode_not_pending" };
    if (!decision.manual && withinDuplicateFloor(media, timeMs(row.watched_at))) return { inserted: false, reason: "duplicate_floor" };
    const inserted = insertWatchRecordSync(row, { watchlistConfig: config });
    supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
    deletePlaybackProgressSync(media);
    setPlaystateForMediaIdentitySync(media, "watched", inserted.record.watched_at);
    tagRewatchTrackerIntents(inserted.id, runId, now);
    const done = completeRewatchEpisode({ runId, episodeKey, watchRef: inserted.id, completedAt: now });
    if (!done.ok) throw new Error(`Rewatch completion lost its episode: ${done.reason}`);
    invalidateEpisodeReviews(runId, episodeKey, reviewId, now);
    // Decision 21: older plays still queued for a media server are dropped there.
    dropOlderServerDispatches({ runId, episodeKey, watchId: inserted.id, watchedAt: inserted.record.watched_at, season: inserted.record.season, episode: inserted.record.episode, now });
    if (reviewId) db.prepare("UPDATE manual_watch_reviews SET status = 'approved', decision_mode = 'rewatch_completed', updated_at = ?, reviewed_at = ? WHERE id = ?").run(now, now, reviewId);
    return { inserted: true, id: inserted.id, record: inserted.record, runCompleted: done.runCompleted, runId };
  }).immediate();
}

function telemetryText(summary, media) {
  return [
    `Origin: ${media.source || "unknown"}`, "Action: Marked Watched (rewatch)", `Media: ${media.title || "unknown"}`,
    `Dispatch status: ${summary.status || "unknown"}`, `Details: ${summary.details || "Rewatch play processed."}`,
    ...(summary.targetStates || []).map((state) => `Target ${state.target} status: ${state.status}${state.detail ? ` - ${state.detail}` : ""}`),
  ].join("\n");
}

// After commit only. If another dispatcher already holds the row, it sends.
export async function dispatchRewatchPlay(result, media, config, loopStore, { lane = "sync", send = syncMediaPlaystate } = {}) {
  const release = acquirePendingDispatch(result.id);
  if (!release) return { skipped: true, status: "pending", details: "Propagation already queued", targetStates: [] };
  try {
    // The run marker tells the tracker dispatcher this is a new play: Trakt only adds it.
    const dispatchMedia = { ...media, isValid: media.isValid !== false, watchRecordId: result.id, watched_at: result.record.watched_at, ...(result.runId ? { [REWATCH_INTENT_MARKER]: result.runId } : {}) };
    const summary = await send(dispatchMedia, config, loopStore, { lane }).catch((error) => ({
      skipped: false, status: "error", details: `Rewatch propagation failed: ${error.message || String(error)}`, targetStates: [],
    }));
    await updateWatchTelemetry(result.id, telemetryByConnection(telemetryText(summary, media), summary.targetStates), { skipInvalidate: true });
    return summary;
  } finally {
    release();
  }
}

const skipped = (details) => ({ skipped: true, status: "skipped", details, targetStates: [] });

// A review bound to (run, episode, reporting connection) and to the target's
// generation, so approval and dismissal can tell when it went stale.
export function enqueueRewatchReview(decision, media, { reason = "", now = Date.now() } = {}) {
  const runId = decision.episode.run_id;
  const episodeKey = decision.episode.episode_key;
  const target = targetStmt.get(runId, episodeKey, decision.connectionId);
  const mediaKey = rewatchReviewMediaKey(mediaKeyFor(media), runId, decision.connectionId);
  const stored = { ...media, rewatchRunId: runId, rewatchEpisodeKey: episodeKey, rewatchTargetId: target?.id || "", rewatchTargetGeneration: target?.generation ?? null };
  const values = {
    media_key: mediaKey, source: text(media.source) || "unknown", connection_id: decision.connectionId, server_id: text(media.sourceServerId || media.serverId),
    source_item_id: text(media.itemId || media.providerItemId) || null, title: text(media.title) || "Unknown media", media_type: "episode",
    show_title: text(media.showTitle || media.show_title) || null, season: media.season ?? null, episode: media.episode ?? null,
    source_fingerprint: `rewatch:${runId}:${decision.connectionId}:${target?.generation ?? ""}`,
    media_json: JSON.stringify({ ...stored, reason: reason || `${media.source || "The app"} marked this episode watched during a rewatch.` }),
    run_id: runId, episode_key: episodeKey, now,
  };
  return db.transaction(() => {
    const existing = db.prepare("SELECT * FROM manual_watch_reviews WHERE media_key = ?").get(mediaKey);
    if (existing?.status === "pending") return { queued: false, status: "already_pending", reviewId: existing.id };
    const id = existing?.id || crypto.randomUUID();
    if (existing) {
      db.prepare(`UPDATE manual_watch_reviews SET status = 'pending', decision_mode = NULL, reviewed_at = NULL, source_fingerprint = @source_fingerprint,
        media_json = @media_json, created_at = @now, updated_at = @now WHERE id = @id`).run({ ...values, id });
    } else {
      db.prepare(`INSERT INTO manual_watch_reviews (id, media_key, source, connection_id, server_id, source_item_id, title, media_type, show_title,
          episode_title, season, episode, release_date, observed_watched_at, source_fingerprint, media_json, status, decision_mode, created_at,
          updated_at, reviewed_at, rewatch_run_id, rewatch_episode_key)
        VALUES (@id, @media_key, @source, @connection_id, @server_id, @source_item_id, @title, @media_type, @show_title,
          NULL, @season, @episode, NULL, NULL, @source_fingerprint, @media_json, 'pending', NULL, @now, @now, NULL, @run_id, @episode_key)`).run({ ...values, id });
    }
    return { queued: true, status: "pending", reviewId: id };
  }).immediate();
}

// One entry point for every ingest path. Null: not a rewatch matter.
export async function tryRewatchCompletion(media, config, loopStore, { lane = "sync", flag = Boolean(media?.playedFlagOnly), manual = false, live = false, connectionId = "", requiresReview = null, now = Date.now() } = {}) {
  if (isAuthoritativeRestoreActive()) return null;
  const decision = rewatchCompletionDecision(media, { flag, manual, live, connectionId, now });
  if (!decision) return null;
  if (!decision.ok) return { handled: true, inserted: false, alreadyWatched: false, reason: decision.reason, summary: skipped(`Rewatch: ${decision.reason}`) };
  // Decision 3: a watched flag follows the app-marked watched-flag policy.
  if (flag && (requiresReview ?? watchImportMode() === "review")) {
    const queued = enqueueRewatchReview(decision, media, { now });
    return { handled: true, inserted: false, alreadyWatched: false, queued: queued.queued, reviewId: queued.reviewId, reason: "rewatch_review", summary: skipped("Rewatch: Manual Watch Review required") };
  }
  const watchedAt = new Date(flag ? now : decision.eventAt).toISOString();
  const result = completeRewatchPlay(decision, media, { config, watchedAt, now });
  if (!result.inserted) return { handled: true, inserted: false, alreadyWatched: false, reason: result.reason, summary: skipped(`Rewatch: ${result.reason}`) };
  const summary = await dispatchRewatchPlay(result, { ...media, source: media.source || "manual" }, config, loopStore, { lane });
  return { handled: true, inserted: true, id: result.id, record: result.record, alreadyWatched: false, rewatchCompleted: true, runCompleted: result.runCompleted, summary };
}

// Webhook response body for routes/sync.js, or null to continue as usual.
export async function webhookRewatchResponse(media, config, loopStore) {
  const done = await tryRewatchCompletion(media, config, loopStore, { live: true });
  if (!done) return null;
  return { ok: true, inserted: done.inserted, id: done.id || null, ...(done.inserted ? {} : { skipped: !done.queued }), queued: Boolean(done.queued), reviewId: done.reviewId || null, reason: done.reason || "Rewatch episode completed" };
}

// handleManualWatch (explicit mark watched, not resync-only): the insert
// itself completes the pending episode. Null: insert as usual.
// Decision 15: a manual mark-watched dated before the run started is rejected
// (it throws, so handleManualWatch reports the record as rejected before it
// touches any row) and the episode stays pending. Decision 19: a review
// approval passes its bound run, with the same rule and message.
export function assertManualRewatchDate(media, record, { run = null } = {}) {
  if (isAuthoritativeRestoreActive()) return;
  let startedRun = run;
  if (!startedRun) {
    const decision = rewatchCompletionDecision({ ...media, watched_at: record?.watched_at }, { manual: true });
    if (decision?.reason !== "manual_before_start") return;
    startedRun = decision.run;
  } else if (!manualBeforeStart(startedRun, timeMs(record?.watched_at) || Date.now())) return;
  const started = new Date(Number(startedRun.started_at)).toISOString();
  throw Object.assign(new Error(`This episode is being rewatched. Choose a watched date on or after the rewatch started (${started}); it stays unwatched until then. A date with no time counts from midnight, so the start day itself is too early when the rewatch began later that day: add a time after the start, or choose a later date.`), { status: 409, code: "REWATCH_DATE_BEFORE_START" });
}

export function manualRewatchInsert(media, record, config) {
  if (isAuthoritativeRestoreActive()) return null;
  assertManualRewatchDate(media, record);
  const decision = rewatchCompletionDecision({ ...media, watched_at: record.watched_at }, { manual: true });
  if (!decision?.ok) return null;
  const result = completeRewatchPlay(decision, { ...media, source: "manual" }, { config, record });
  return result.inserted ? { id: result.id, record: result.record, runId: result.runId } : null;
}

// Why a rewatch review can no longer be acted on, or "".
// A listed review (rowToReview) carries the parsed media_json as `media`; the
// normalised media drops the rewatch target fields, so both sources are merged.
function storedReviewMedia(review) {
  const listed = review.media && typeof review.media === "object" ? review.media : {};
  try { return { ...manualWatchReviewMedia(review), ...listed, ...JSON.parse(review.media_json || review.mediaJson || "{}") }; } catch { return { ...manualWatchReviewMedia(review), ...listed }; }
}

export function rewatchReviewStaleReason(review, now = Date.now()) {
  const media = storedReviewMedia(review);
  const runId = text(review.rewatchRunId || review.rewatch_run_id || media.rewatchRunId);
  const episodeKey = text(review.rewatchEpisodeKey || review.rewatch_episode_key || media.rewatchEpisodeKey);
  const connectionId = text(review.connectionId || review.connection_id || media.sourceConnectionId);
  const state = episodeStateStmt.get(runId, episodeKey);
  if (!state || state.run_status !== "active") return "run_ended";
  if (state.status !== "pending") return "episode_not_pending";
  const target = targetStmt.get(runId, episodeKey, connectionId);
  if (!target || target.id !== text(media.rewatchTargetId) || Number(target.generation) !== Number(media.rewatchTargetGeneration)) return "target_changed";
  return flagTargetReason(target, now);
}

function staleError(review, reason) {
  setManualWatchReviewStatus(review.id, "dismissed", "rewatch_stale");
  return Object.assign(new Error(`This rewatch review is out of date (${reason}), so nothing was recorded. It has been cleared.`), { status: 409, code: "REWATCH_REVIEW_STALE" });
}

// Approval revalidates the run, episode, reporting connection and target
// generation, then completes exactly like an accepted flag.
export async function approveRewatchReview(review, requestedMode = "", requestedWatchedAt = "", deps = {}) {
  const d = { loadConfig: loadMediaConfig, loopStore: createLoopStore(), send: syncMediaPlaystate, now: Date.now(), ...deps };
  if (review.status !== "pending") throw Object.assign(new Error("This review is no longer pending."), { status: 409 });
  const stale = rewatchReviewStaleReason(review, d.now);
  if (stale) throw staleError(review, stale);
  const media = { ...manualWatchReviewMedia(review), source: text(review.source) || "manual", isValid: true };
  const custom = String(requestedMode).toLowerCase() === "custom" ? timeMs(requestedWatchedAt) : 0;
  assertManualRewatchDate(media, { watched_at: new Date(custom || d.now).toISOString() }, { run: getRewatchRun(text(review.rewatchRunId || review.rewatch_run_id)) }); // Decision 19: the review stays open
  const decision = { episode: { run_id: text(review.rewatchRunId || review.rewatch_run_id), episode_key: text(review.rewatchEpisodeKey || review.rewatch_episode_key) }, manual: true };
  const result = completeRewatchPlay(decision, media, { watchedAt: new Date(custom || d.now).toISOString(), reviewId: review.id, now: d.now });
  if (!result.inserted) throw staleError(review, result.reason);
  const config = await d.loadConfig();
  const summary = await dispatchRewatchPlay(result, media, config, d.loopStore, { lane: "interactive", send: d.send });
  return { id: review.id, status: "approved", action: "rewatch_completed", watchRecordId: result.id, syncStatus: summary.status || "unknown", targetStates: summary.targetStates || [] };
}
