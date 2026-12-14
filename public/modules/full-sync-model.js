// Pure state helpers for the Full Sync wizard (full-sync-wizard.js): the Scope draft and the
// derived "is a stage job running" state. No imports, no DOM, so they are unit-tested directly.

// The scope of the latest run that has one (any state, newest first), or null for the very first run.
export function latestRunScope(runs = []) {
  for (const run of runs || []) {
    if (Array.isArray(run?.scope?.servers) && run.scope.servers.length) return run.scope;
  }
  return null;
}

/**
 * The Scope draft: { servers: { [connectionId]: { checked, libraries: Set } }, trackers }.
 * `connections` are [{ connectionId, legacy, libraryIds }] as they exist now. Without a previous
 * scope everything usable is ticked. With one, exactly its servers, libraries and trackers are
 * ticked; servers or libraries that no longer exist are ignored, and new ones start unticked.
 */
export function buildScopeDraft(connections = [], previous = null) {
  const servers = {};
  for (const conn of connections) {
    const available = (conn.libraryIds || []).map(String);
    if (!previous) {
      servers[conn.connectionId] = { checked: !conn.legacy, libraries: new Set(available) };
      continue;
    }
    const before = previous.servers.find((server) => server.connectionId === conn.connectionId);
    const libraries = new Set((before?.libraryIds || []).map(String).filter((id) => available.includes(id)));
    servers[conn.connectionId] = { checked: Boolean(before) && !conn.legacy && libraries.size > 0, libraries };
  }
  const trackers = previous
    ? { trakt: previous.trackers?.trakt === true, simkl: previous.trackers?.simkl === true }
    : { trakt: true, simkl: true };
  return { servers, trackers };
}

// Ticking a server with no library chosen ticks all its libraries; unticking keeps the library
// choice (shown disabled) so ticking it again restores it.
export function setScopeServerChecked(draft, connectionId, checked, libraryIds = []) {
  const entry = draft.servers[connectionId] || (draft.servers[connectionId] = { checked: false, libraries: new Set() });
  entry.checked = Boolean(checked);
  if (entry.checked && !entry.libraries.size) for (const id of libraryIds) entry.libraries.add(String(id));
  return entry;
}

// The submitted scope: only ticked, usable servers, each with its ticked libraries that still exist.
// Libraries of an unticked server are never included.
export function scopePayloadFrom(draft, connections = []) {
  const servers = [];
  for (const conn of connections) {
    const entry = draft.servers[conn.connectionId];
    if (!entry?.checked || conn.legacy) continue;
    const libraryIds = (conn.libraryIds || []).map(String).filter((id) => entry.libraries.has(id));
    if (libraryIds.length) servers.push({ connectionId: conn.connectionId, libraryIds });
  }
  return { servers, trackers: { trakt: draft.trackers?.trakt === true, simkl: draft.trackers?.simkl === true } };
}

const JOB_OPEN = ["queued", "running"];

/**
 * The run as the panel should show it. `run.job` is the run's latest stage job from the run list.
 * A run still marked queued or running whose job has already ended (finished, failed or cancelled
 * after the run's last update) is shown as paused, so "Applying..." never outlives its batch.
 */
export function effectiveRun(run) {
  if (!run?.active || !JOB_OPEN.includes(run.stageStatus) || !run.job) return run;
  const job = run.job;
  if (JOB_OPEN.includes(job.status)) return run;
  const ended = Number(job.finishedAt) || 0;
  if (!ended || ended < (Number(run.updatedAt) || 0)) return run; // the run moved after that job: a newer job is starting
  return { ...run, stageStatus: job.status === "failed" ? "failed" : "idle" };
}

export const isStageRunning = (run) => Boolean(run?.active) && JOB_OPEN.includes(run.stageStatus);

const STAGE_NAMES = {
  scope: "Scope", scan: "Scan", pull_in: "Pull in", review: "Review", push_out: "Push out", trackers: "Trackers", summary: "Summary",
};

/**
 * The left-menu indicator for an active run: { text, attention, error }. It names what is actually waiting:
 * a stage needs approval only when it has items to approve (pending or held); Pull in with nothing to approve
 * but reviews it sent to Manual Review, and the Review stage with reviews pending, read as Review waiting.
 * `run.pendingReviews` is the pending Full Sync review count from the run description.
 */
export function fullSyncIndicatorState(run) {
  if (!run) return null;
  const stage = STAGE_NAMES[run.stage] || run.stage;
  const status = run.stageStatus;
  const counts = run.actions?.[run.stage] || {};
  const approvable = (Number(counts.pending) || 0) + (Number(counts.held) || 0);
  const reviewsWaiting = Number(run.pendingReviews) > 0;
  const pushCounts = run.stage === "review" ? (run.actions?.push_out || {}) : {};
  const pushApprovable = (Number(pushCounts.pending) || 0) + (Number(pushCounts.held) || 0);
  if (JOB_OPEN.includes(status)) return { text: `Full Sync - ${stage} running`, attention: false, active: true };
  if (status === "failed") return { text: `Full Sync - ${stage} needs attention`, attention: true, error: true };
  if (run.stage === "review" && reviewsWaiting) return { text: "Full Sync - Review needs your decision", attention: true };
  if (status === "awaiting_approval") {
    if (approvable > 0 || pushApprovable > 0) return { text: `Full Sync - ${stage} needs approval`, attention: true };
    if (run.stage === "pull_in" && reviewsWaiting) return { text: "Full Sync - Review needs your decision", attention: true };
    return { text: `Full Sync - ${stage} ready to continue`, attention: true };
  }
  if (status === "done") return { text: `Full Sync - ${stage} complete`, attention: true };
  return { text: `Full Sync - Waiting at ${stage}`, attention: false };
}

/**
 * The newest run, when it was cancelled and is not the run on screen (and not yet discarded): the one a
 * "Discard it" button may discard. Never the completed run being shown.
 */
export function cancelledRunToDiscard(runs = [], shown = null) {
  const newest = (runs || [])[0] || null;
  if (!newest || newest.stage !== "cancelled" || newest.active) return null;
  if (shown && shown.id === newest.id) return null;
  return newest;
}

const EPISODE_SUFFIX = /\s*[-–]?\s*S\d+E\d+.*$/i;
const isEpisodeItem = (item) => item.season != null && item.episode != null || /S\d+E\d+/i.test(String(item.title || ""));

/**
 * Groups a flat item list by show for compact display. Episodes of one show on one server (two or more)
 * become one { type: "show", show, serverId, count, items } entry; movies and lone episodes stay
 * { type: "item", item }. First-appearance order is kept.
 */
export function groupItemsByShow(items = []) {
  const groups = new Map();
  const entries = [];
  for (const item of items) {
    if (!isEpisodeItem(item)) { entries.push({ type: "item", item }); continue; }
    const show = String(item.title || "Unknown title").replace(EPISODE_SUFFIX, "").trim() || "Unknown title";
    const serverId = item.connectionId || item.provider || "";
    const key = `${serverId}\u0000${show}`;
    let group = groups.get(key);
    if (!group) { group = { type: "show", show, serverId, count: 0, items: [] }; groups.set(key, group); entries.push(group); }
    group.items.push(item);
    group.count += 1;
  }
  return entries.map((entry) => (entry.type === "show" && entry.count < 2 ? { type: "item", item: entry.items[0] } : entry));
}

/**
 * How a preview's "couldn't match" is described. Previews built before per-title data existed have no
 * unresolvedTitleCount (or no stored titles): they count rows ("items") and keep no details.
 * `truncated` is true only when some titles are stored but fewer than the full count.
 */
export function couldntMatchInfo(count, summary = {}, shownTotal = null) {
  const perTitle = summary?.unresolvedTitleCount != null;
  const stored = summary?.unresolvedTitlesStored != null
    ? Number(summary.unresolvedTitlesStored) || 0
    : Array.isArray(summary?.unresolvedTitles) ? summary.unresolvedTitles.length : null;
  const detailsKept = perTitle && stored !== 0;
  const unit = detailsKept ? (count === 1 ? "title" : "titles") : (count === 1 ? "item" : "items");
  return { unit, detailsKept, truncated: detailsKept && shownTotal != null && shownTotal > 0 && shownTotal < count };
}

export function pushDecisionBody(previewId, decision, { ids = [], connection = "", all = false } = {}) {
  return {
    previewId,
    decision,
    ...(ids.length ? { actionIds: ids } : {}),
    ...(connection ? { connectionIds: [connection] } : {}),
    ...(all && !ids.length && !connection ? { all: true } : {}),
  };
}

export function shouldKeepStagePolling(run, { openDecisions = 0, decidedAt = 0, queuedJob = null, now = Date.now() } = {}) {
  if (!run) return false;
  if (openDecisions > 0 || now - decidedAt < 10000) return true;
  if (queuedJob && run.active && now - queuedJob.at < 15000) {
    if (!run.job || run.job.id !== queuedJob.id || JOB_OPEN.includes(run.job.status)) return true;
  }
  return false;
}

export function mergeLockedInItems(runLocked = [], listItems = []) {
  const merged = [];
  const seen = new Set();
  for (const item of [...(runLocked || []), ...(listItems || []).filter((entry) => entry?.lockedIn)]) {
    const key = item?.id != null ? `id:${item.id}` : `${item?.connectionId || ""}|${item?.title || ""}|${item?.season ?? ""}|${item?.episode ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}
