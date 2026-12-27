import { noteCompanionJob } from "./history.js";
import { readyImports, settleImports } from "./importState.js";
import { matchingPaused, matchingPausedUntil, runCompanionMatchChunk } from "./matchJob.js";
import { recordingDue, recordingPauses, runCompanionRecordChunk } from "./recordJob.js";
import { companionRestoreActive } from "./restoreGate.js";
import { runUnknownProgressChunk, unknownProgressChecked } from "./unknownProgress.js";

/** What the review page reads. It holds for the web part of Plekt too, and is written over what an earlier start left. */
function noteJob(at) {
  const { until, firstSyncUntil, backupProblem } = recordingPauses();
  noteCompanionJob({ at, matchingUntil: matchingPausedUntil(), recordingUntil: until, firstSyncUntil, backupProblem });
}

/**
 * One turn of the Companion job: match a chunk, save what is matched or approved, then settle unknown progress. An import
 * that has nothing left but that last step gets it even while another one still brings work, and then it is over.
 */
export async function runCompanionChunk(options = {}) {
  const now = () => options.clock?.() ?? Date.now();
  if (!companionRestoreActive()) noteJob(now());
  // While the metadata service is away, watches that need nothing from it are still saved.
  const matched = matchingPaused(now()) ? { success: true, more: false } : await runCompanionMatchChunk(options);
  const recorded = await runCompanionRecordChunk(options);
  const endImports = () => settleImports.immediate(unknownProgressChecked, now());
  // Before the last step, so that an import that is done does not wait for what another one still has to have checked.
  endImports();
  const busy = matched.more || recorded.more;
  const settled = busy && !readyImports().length ? { more: false } : await runUnknownProgressChunk(options);
  if (!companionRestoreActive() && !await options.isCancelled?.()) {
    endImports();
    noteJob(now());
  }
  const error = matched.error || recorded.error;
  return { ...matched, ...recorded, success: matched.success && recorded.success, ...(error ? { error } : {}), more: busy || settled.more || Boolean(settled.finished && recordingDue(now())) };
}
