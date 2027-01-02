// A queued watch or unwatch that a newer state of the same item has replaced must not reach a server.
import { getPlaystateForMediaSync, siblingWatchRowsFor } from "./dataRepo.js";
import { parseDispatchTelemetry, serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";
import { namesDifferToRecognise } from "./mediaRecordIdentity.js";

const stateOf = (row = {}) => (["unwatched", "unplayed"].includes(String(row.sync_action || "watched").toLowerCase()) ? "unwatched" : "watched");
const isState = (row = {}) => ["watched", "unwatched", "unplayed"].includes(String(row.sync_action || "watched").toLowerCase());
// When the state was recorded. `updated_at` also moves with every send, so it says nothing about the order of states.
const recordedAt = (row = {}) => Number(row.created_at) || Number(row.updated_at) || 0;

/** The current state of this row's item in Plekt, when it is the opposite of the row's own. */
export function oppositePlaystate(row, media) {
  const current = getPlaystateForMediaSync(media);
  return current?.state && current.state !== stateOf(row) ? current : null;
}

/**
 * Whether Plekt recorded the opposite state of this row's item later: in the current state, or in a history row that has
 * not reached the current state yet. A settled row does not count, because it can be a play from before an unwatch.
 */
export function supersededByNewerState(row, media) {
  if (Number(oppositePlaystate(row, media)?.updated_at || 0) > recordedAt(row)) return true;
  return siblingWatchRowsFor(row, namesDifferToRecognise).some((other) => isState(other) && stateOf(other) !== stateOf(row)
    && recordedAt(other) > recordedAt(row) && !parseDispatchTelemetry(other).settled);
}

/** Telemetry that closes the row, so no server, also one linked later, is sent it. */
export function settledSupersededTelemetry(row, action) {
  const parsed = parseDispatchTelemetry(row);
  const detail = "Not sent, because Plekt holds a newer state of this title";
  return serializeDispatchTelemetry({
    ...parsed,
    action: parsed.action || action,
    status: "skipped",
    details: detail,
    settled: true,
    retry: null,
    targets: parsed.targets.map((entry) => (["success", "fulfilled", "loop", "skipped"].includes(entry.status) ? entry : { ...entry, status: "skipped", detail })),
  });
}
