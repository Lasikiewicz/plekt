// Dismissing a rewatch-bound Manual Watch Review (plan/active/show-rewatch,
// Step 2). Unlike an ordinary review it is not a Plekt-wide unwatch: it never
// calls applyUnwatchedTransition (which would delete watch_history and unwatch
// trackers). It only sends unplayed back to the reporting media server, leaves
// watch_history and playstate untouched, and leaves the rewatch episode pending.
import { appendSyncHistory, loadMediaConfig } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import { manualWatchReviewMedia, setManualWatchReviewStatus } from "./manualWatchReview.js";
import { syncMediaUnplayedPlaystate } from "./syncOrchestrator.js";
import { rewatchReviewStaleReason } from "./rewatchCompletion.js";

const text = (value) => String(value ?? "").trim();

export function isRewatchReview(review = {}) {
  return Boolean(text(review.rewatchRunId || review.rewatch_run_id)) || text(review.media_key).includes("|rewatch|");
}

export async function dismissRewatchReview(review, deps = {}) {
  const d = { loadConfig: loadMediaConfig, dispatchUnplayed: syncMediaUnplayedPlaystate, setStatus: setManualWatchReviewStatus, appendHistory: appendSyncHistory, ...deps };
  if (review.status !== "pending") return { id: review.id, status: review.status, action: "rewatch_unplayed", review };
  // Revalidated like approval: after Stop, completion or a target change the
  // reporting server is not touched again; the review is simply cleared.
  const stale = (d.staleReason || rewatchReviewStaleReason)(review);
  if (stale) return { id: review.id, status: "dismissed", action: "rewatch_stale", reason: stale, review: d.setStatus(review.id, "dismissed", "rewatch_stale") };
  const media = manualWatchReviewMedia(review);
  const source = text(review.source || media.source).toLowerCase();
  const connectionId = text(review.connectionId || review.connection_id || media.sourceConnectionId);
  if (!source) throw Object.assign(new Error("This rewatch review has no reporting app, so it remains pending."), { status: 400 });
  const config = await d.loadConfig();
  const dispatchMedia = { ...media, source: "manual", isValid: media.isValid !== false, syncTargets: [connectionId || source] };
  const summary = await d.dispatchUnplayed(dispatchMedia, config, createLoopStore(), { includeTrackers: false, lane: "interactive" });
  const states = Array.isArray(summary?.targetStates) ? summary.targetStates : [];
  // A silent skip (sync off, no matching connection) is a failure, never a dismissal.
  if (!states.length || states.some((state) => text(state.status).toLowerCase() === "error")) {
    throw Object.assign(new Error(`Could not mark "${media.title || "this episode"}" unplayed on the reporting server. The review remains pending.`),
      { status: 409, targetStates: states });
  }
  const updated = d.setStatus(review.id, "dismissed", "rewatch_unplayed");
  await d.appendHistory({
    mediaType: dispatchMedia.type || "episode", title: dispatchMedia.title || "Unknown media", source: "manual",
    status: summary?.status || "unknown", details: summary?.details || "", action: "unwatched", targetStates: states,
    rawPayloadDebug: { event: "rewatch_review_dismiss", reviewId: review.id, sourcePlatform: source },
  }).catch(() => null);
  return { id: review.id, status: "dismissed", action: "rewatch_unplayed", source, syncStatus: summary?.status || "unknown", targetStates: states, review: updated };
}
