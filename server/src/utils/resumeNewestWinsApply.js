// Step 8 newest-wins for resume positions: a counted partial that is newer than a watched mark
// turns the item back to partly watched in Plekt and on the media servers. Trackers never receive
// the unwatch (decision recorded in plan/active/full-sync-convergence/step8-newest-wins-positions.md).
import { partialWinsOverWatched, resumeProgressEventTimestamp } from "./resumeAuthority.js";
import { mediaIsUpNextRailSeed } from "./upNextSeedLedger.js";

export const NEWEST_WINS_UNPLAYED_OPTIONS = Object.freeze({ includeTrackers: false, trackDispatch: true, lane: "sync" });

// Builds the evidence the comparison needs from one inbound playback event.
export function newestWinsCandidate(media = {}, receivedAt = Date.now()) {
  const positionMs = Number(media.positionMs ?? media.offsetMs ?? 0);
  return {
    positionMs,
    durationMs: Number(media.durationMs || 0),
    sourceAt: resumeProgressEventTimestamp(media, receivedAt),
    receivedAt,
    // Only a real stop or ended event with a position counts. A played flag is never playback,
    // and a completed phase is watched evidence, not a partial.
    exactEvidence: ["ended", "stopped"].includes(media.phase) && media.playedFlagOnly !== true && positionMs > 0,
    playedFlagOnly: media.playedFlagOnly === true,
    railSeed: mediaIsUpNextRailSeed(media),
  };
}

// deps (all required, injected so the ordering is testable without a database):
//   isRestoreBlocked()                 -> boolean, true while an authoritative restore owns writes
//   writeLocalPartial(media, sourceAt) -> clears the watch row and sets the playstate unwatched
//                                         (provider source, not manual); returns nothing
//   storeProgress(media)               -> upserts the progress row; returns the progress media used
//   dispatchUnplayed(media)            -> media-server unplayed dispatch, trackers excluded
//   dispatchProgress(progressMedia)    -> media-server resume dispatch
//   finishProgress(progressMedia, summary) -> writes the progress telemetry
export async function applyNewestWinsPartial({ media, playstate, candidate, deps }) {
  const verdict = partialWinsOverWatched(playstate, candidate);
  if (!verdict.wins) return { applied: false, reason: verdict.reason };
  if (deps.isRestoreBlocked()) return { applied: false, reason: "restore active" };

  await deps.writeLocalPartial(media, candidate.sourceAt);
  // The progress authority must be newer than the playstate written just above, or the
  // progress would be rejected by its own playstate on every later push.
  const progressAt = Date.now() + 1;
  const progressMedia = await deps.storeProgress({ ...media, updatedAt: progressAt });

  // Unplayed first: Plex's unscrobble clears any stored offset, so the position is pushed after it.
  const unplayed = await deps.dispatchUnplayed(media);
  const progress = await deps.dispatchProgress(progressMedia);
  await deps.finishProgress(progressMedia, progress);

  return {
    applied: true,
    reason: verdict.reason,
    summary: {
      skipped: false,
      status: progress?.status || "success",
      details: "Newer partial replaced the watched mark",
      targetStates: progress?.targetStates || [],
      unplayed,
    },
  };
}
