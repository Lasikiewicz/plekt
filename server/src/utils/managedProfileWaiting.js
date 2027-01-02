// What a dispatch answers while a user's syncing is paused for a move: every destination it would have used is saved as
// waiting ("pending"), never "skipped", because skipped work is not retried.
import { getTrackerConnection } from "./trackerConnectionRepo.js";
import { trackerProviderForSource } from "./trackers/registry.js";
import { summarizeResults, targetStateMetadata } from "./syncConnectionRouting.js";
import { mergeTargetTelemetry } from "./syncHistoryTelemetry.js";
import { TARGET_DECISIONS } from "./watchSyncPolicy.js";
import { WAITING_DETAIL, isManagedMovePaused, isWaitingDetail } from "./managedProfilePause.js";

// Trakt retries from the row's own line. Simkl and other trackers keep a saved write of their own, so they need none.
function waitingTrakt(media = {}) {
  if (getTrackerConnection("trakt")?.status !== "connected" || trackerProviderForSource(media.source) === "trakt") return [];
  if (Array.isArray(media.syncTargets) && !media.syncTargets.some((target) => String(target).toLowerCase() === "trakt")) return [];
  return [{ target: "trakt", status: "pending", detail: WAITING_DETAIL }];
}

function withWaiting(states, settled) {
  const waiting = states.filter((entry) => entry.status === "pending").length;
  return {
    ...settled,
    skipped: !waiting && settled.status === "skipped",
    status: waiting ? "pending" : settled.status,
    details: waiting ? WAITING_DETAIL : settled.details,
    targetStates: states,
    results: settled.results || [],
  };
}

export function waitingSummary(media, targets = [], policyStates = [], { includeTrackers = true } = {}) {
  const settled = summarizeResults([], [], policyStates);
  return withWaiting([
    ...settled.targetStates,
    ...targets.map((target) => ({ ...targetStateMetadata(target), status: "pending", detail: WAITING_DETAIL })),
    ...(includeTrackers ? waitingTrakt(media) : []),
  ], settled);
}

// The pause began while this dispatch ran: what already went out keeps its result, what was stopped waits.
export function waitForStoppedTargets(summary, media, { includeTrackers = false } = {}) {
  if (!isManagedMovePaused()) return summary;
  const states = (summary.targetStates || []).map((entry) => (["error", "failed"].includes(entry.status)
    ? { ...entry, status: "pending", decision: undefined, detail: WAITING_DETAIL } : entry));
  if (includeTrackers && !states.some((entry) => entry.target === "trakt")) states.push(...waitingTrakt(media));
  return states.some((entry) => entry.status === "pending") ? withWaiting(states, summary) : summary;
}

// Whether this change was meant for this very connection. A saved line names its server by ID, by name or not at all; without
// an ID only a waiting line counts, because an old one may be about a server the person had before.
export function hasOwnLine(parsed, { target, connectionId, serverName }) {
  return parsed.targets.some((entry) => entry.target === target && (entry.connectionId ? entry.connectionId === connectionId
    : entry.serverName === connectionId || (isWaitingDetail(entry.detail) && (!entry.serverName || entry.serverName === serverName))));
}

// Waiting lines are often saved with only a server's label, so the result of the real send does not replace them. One left
// behind would count as unfinished work and be sent again and again.
export function closeWaitingLines(merged, status, stillNeeded) {
  const { targets } = merged.structured;
  const left = targets.filter((entry) => entry.target !== "trakt" && entry.status === "pending" && isWaitingDetail(entry.detail) && !stillNeeded(entry.target));
  if (!left.length) return merged;
  const others = targets.filter((entry) => !left.includes(entry));
  const unused = left.filter((entry) => !others.some((other) => other.target === entry.target))
    .map((entry) => ({ ...entry, status: "skipped", decision: TARGET_DECISIONS.SKIPPED_BY_POLICY, detail: "This server is no longer a destination" }));
  return mergeTargetTelemetry({ ...merged.structured, targets: others }, { status, targets: unused });
}
