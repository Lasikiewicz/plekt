import { matchingPaused, runCompanionMatchChunk } from "./matchJob.js";
import { recordingDue, runCompanionRecordChunk } from "./recordJob.js";
import { runUnknownProgressChunk } from "./unknownProgress.js";

/** One turn of the Companion job: match a chunk, save what is matched or approved, then settle unknown progress. */
export async function runCompanionChunk(options = {}) {
  // While the metadata service is away, watches that need nothing from it are still saved.
  const matched = matchingPaused(options.clock?.()) ? { success: true, more: false } : await runCompanionMatchChunk(options);
  const recorded = await runCompanionRecordChunk(options);
  const settled = matched.more || recorded.more ? { more: false } : await runUnknownProgressChunk(options);
  const error = matched.error || recorded.error;
  return { ...matched, ...recorded, success: matched.success && recorded.success, ...(error ? { error } : {}), more: matched.more || recorded.more || settled.more || Boolean(settled.finished && recordingDue(options.clock?.())) };
}
