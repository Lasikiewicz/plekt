// Real side effects for resumeNewestWinsApply.js. Callers pass the same config and loop store
// their own dispatch uses, so the partial reaches the media servers the normal resume path reaches.
import { isAuthoritativeRestoreActive } from "./configStore.js";
import {
  clearWatchHistoryForMediaIdentitySync,
  mediaToPlaybackProgressRecord,
  setPlaystateForMediaIdentitySync,
  updatePlaybackProgressTelemetry,
  upsertPlaybackProgress,
} from "./dataRepo.js";
import { NEWEST_WINS_UNPLAYED_OPTIONS, applyNewestWinsPartial, newestWinsCandidate } from "./resumeNewestWinsApply.js";
import { syncMediaProgress, syncMediaUnplayedPlaystate } from "./syncOrchestrator.js";
import { rewatchInboundUnplayedBlock } from "./rewatchShield.js";
import { resumeProgressEventTimestamp } from "./resumeAuthority.js";
import { guardPlaybackProgressAgainstDismissal } from "./upNextRemovalPropagation.js";

function telemetryText(summary = {}, media = {}, phase = "") {
  const positionMs = Number(media.positionMs ?? media.offsetMs ?? 0);
  const lines = [
    `Origin: ${media.source || "unknown"}`,
    `Media: ${media.title || "unknown"}`,
    `Resume position: ${Math.round(positionMs / 1000)}s`,
    `Dispatch status: ${summary.status || phase || "pending"}`,
    `Details: ${summary.details || "Newer partial replaced the watched mark"}`,
  ];
  for (const state of summary.targetStates || []) {
    lines.push(`${state.target || "target"} progress status: ${state.status}${state.detail ? ` - ${state.detail}` : ""}`);
  }
  return lines.join("\n");
}

export function makeNewestWinsDeps({ config, loopStore }) {
  return {
    isRestoreBlocked: () => isAuthoritativeRestoreActive(),
    writeLocalPartial: async (media, sourceAt) => {
      clearWatchHistoryForMediaIdentitySync(media, { removeStateMarkers: true, latestOnly: true });
      setPlaystateForMediaIdentitySync(media, "unwatched", new Date(sourceAt).toISOString());
    },
    storeProgress: async (media) => {
      await upsertPlaybackProgress({
        ...mediaToPlaybackProgressRecord(media, media.source),
        sync_dispatch_telemetry: telemetryText({}, media, "pending"),
      });
      return media;
    },
    dispatchUnplayed: (media) => syncMediaUnplayedPlaystate(media, config, loopStore, NEWEST_WINS_UNPLAYED_OPTIONS)
      .catch((error) => ({ skipped: false, status: "error", details: `Unplayed dispatch failed: ${error.message || String(error)}`, targetStates: [] })),
    dispatchProgress: (progressMedia) => syncMediaProgress(progressMedia, config, loopStore)
      .catch((error) => ({ skipped: false, status: "error", details: `Resume propagation failed: ${error.message || String(error)}`, targetStates: [] })),
    finishProgress: (progressMedia, summary) => updatePlaybackProgressTelemetry(
      mediaToPlaybackProgressRecord(progressMedia, progressMedia.source),
      telemetryText(summary, progressMedia),
    ).catch(() => null),
  };
}

// One call for an inbound playback event: returns { applied, reason, summary } and never throws.
export async function tryNewestWinsPartial({ media, playstate, config, loopStore, receivedAt = Date.now() }) {
  try {
    // Show rewatch: a partial rewatch play never replaces (deletes) the kept watch.
    // The kept watch also blocks the resume write that would reach the dismissal guard, so real
    // playback revives its hidden card here (Decision 31); played flags and restore echoes never do.
    if (rewatchInboundUnplayedBlock(media)) {
      guardPlaybackProgressAgainstDismissal(media, { sourceUpdatedAt: resumeProgressEventTimestamp(media, receivedAt), hasRealProgress: true });
      return { applied: false, reason: "rewatch_protected" };
    }
    return await applyNewestWinsPartial({
      media,
      playstate,
      candidate: newestWinsCandidate(media, receivedAt),
      deps: makeNewestWinsDeps({ config, loopStore }),
    });
  } catch (error) {
    console.error("Newest-wins partial failed; keeping the watched mark", { title: media?.title, error: error?.message || String(error) });
    return { applied: false, reason: "error" };
  }
}
