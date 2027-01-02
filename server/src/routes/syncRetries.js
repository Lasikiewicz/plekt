import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendApiError, sendOptions, methodNotAllowed } from "../utils/http.js";
import { createLoopStore } from "../utils/loopStore.js";
import {
  appendSyncHistory, isAuthoritativeRestoreActive, loadMediaConfig, getSyncHistoryById,
  getSyncActivityGroupEvents, getLatestSyncActivityByItemKey, updateSyncHistoryStatus,
} from "../utils/configStore.js";
import { enqueueBackgroundJob, getBackgroundJobLogs, getLatestBackgroundJob, workerAvailable } from "../utils/backgroundJobs.js";
import { fetchPlexMetadataItem } from "../utils/plexClient.js";
import { buildPlexMediaFromMetadata } from "../utils/parsers.js";
import { syncMediaPlaystate, syncMediaUnplayedPlaystate } from "../utils/syncOrchestrator.js";
import { authorizeQueuedLibraryWatch } from "../utils/queuedLibraryMonitoring.js";
import { DISMISSED_TRAKT_NOT_FOUND_DETAIL } from "../utils/traktDismissals.js";
import { buildSyncActivityDismissalUpdate } from "../utils/syncActivityDismissal.js";
import { extractTargetStates, isIntentionalSkip, mergeTargetTelemetry, rewriteTargetTelemetry } from "../utils/syncHistoryTelemetry.js";
import {
  getWatchRecordById, getWatchRecordByMediaKey, updateWatchSyncRetry, updateWatchTelemetry,
  findWatchedByAnyMediaKey,
} from "../utils/dataRepo.js";
import { activityItemKeyFor } from "../utils/syncActivityIdentity.js";
import { rekeyMediaTitle } from "../utils/mediaRecordIdentity.js";
import { summarizeTargetStates } from "../utils/syncHistoryTargetUpdate.js";
import { withPendingDispatchHeld } from "../utils/pendingDispatchGuard.js";
import { dispatchTelemetryByConnection, recordSyncHistory, mediaFromWatchRecord } from "./syncRecording.js";
import { currentWatchRecordForSyncActivity, getMergedSyncActivityPage } from "./syncActivity.js";

/** A stored watch to send again, with the server it came from, so the others of that type are not taken for its source. */
function retryMediaFromRecord(record) {
  return { ...mediaFromWatchRecord(record), sourceConnectionId: record.source_connection_id || undefined, sourceServerId: record.source_server_id || undefined };
}

function isRetryableSyncActivityEntry(entry = {}) {
  return retryableSyncActivityTargets(entry).length > 0;
}

// A Trakt not_found for an episode means the stored show identity does not
// resolve to a real Trakt series. It is safe to dismiss that target without
// changing the local watched state, while other target failures (if present)
// remain actionable.
export function isTraktNotFoundSyncActivityEntry(entry = {}) {
  if (String(entry.mediaType || "").trim().toLowerCase() !== "episode") return false;
  return (entry.targetStates || []).some((target) => {
    const targetName = String(target?.target || "").trim().toLowerCase();
    const status = String(target?.status || "").trim().toLowerCase();
    const detail = `${target?.detail || ""} ${entry.details || ""}`;
    return targetName === "trakt"
      && ["error", "failed"].includes(status)
      && /not[_ -]?found/i.test(detail);
  });
}

function syncActivityEntryTimestamp(entry = {}) {
  return Number(entry.timestamp || entry.createdAt || 0) || 0;
}

function syncActivityEntryIdNumber(entry = {}) {
  const value = Number(entry.id);
  return Number.isFinite(value) ? value : 0;
}

function syncActivityEntryIsNewer(candidate, current) {
  const candidateTimestamp = syncActivityEntryTimestamp(candidate);
  const currentTimestamp = syncActivityEntryTimestamp(current);
  if (candidateTimestamp !== currentTimestamp) return candidateTimestamp > currentTimestamp;
  const candidateId = syncActivityEntryIdNumber(candidate);
  const currentId = syncActivityEntryIdNumber(current);
  if (candidateId !== currentId) return candidateId > currentId;
  return String(candidate?.id || "") > String(current?.id || "");
}

// Walks every page of getMergedSyncActivityPage (not just what the HTTP
// route's own response-size cap would allow) collecting every retryable
// entry's id, for the "retry all failed" background job's own discovery
// pass - no HTTP round trip to itself, and no cap on page size since nothing
// here goes back over the wire.
async function listAllRetryableSyncActivityIds() {
  const latestByItem = new Map();
  const limit = 500;
  let page = 1;
  for (;;) {
    const body = await getMergedSyncActivityPage({ limit, page });
    for (const entry of body.history) {
      const itemKey = String(entry.activityItemKey || activityItemKeyFor(entry) || "").trim();
      if (!itemKey) continue;
      const current = latestByItem.get(itemKey);
      if (!current || syncActivityEntryIsNewer(entry, current)) latestByItem.set(itemKey, entry);
    }
    const totalPages = Math.max(Number(body.pagination?.totalPages) || 1, 1);
    if (!body.history.length || page >= totalPages) break;
    page += 1;
  }
  return [...latestByItem.values()]
    .filter(isRetryableSyncActivityEntry)
    .sort((left, right) => syncActivityEntryTimestamp(right) - syncActivityEntryTimestamp(left) || syncActivityEntryIdNumber(right) - syncActivityEntryIdNumber(left))
    .map((entry) => String(entry.id));
}

function retryableSyncActivityTargets(entry = {}) {
  // A historical resume checkpoint cannot safely be replayed as a watched mark.
  if (entry.action === "progress") return [];
  return [...new Set((entry.targetStates || [])
    .filter((target) => ["error", "failed"].includes(String(target.status || "").toLowerCase()))
    .map((target) => String(target.target || "").trim().toLowerCase())
    .filter((target) => ["plex", "emby", "jellyfin", "silo", "trakt", "simkl"].includes(target)))];
}

// Recomputes an entry's overall status from its per-target results, the same
// success/partial/error/skipped rules syncOrchestrator.js itself uses - kept
// here in miniature because this is recomputing a MERGED array (original
// targets untouched by a retry, mixed with the retry's own results), not the
// single dispatch summary syncOrchestrator already scores.
function statusFromTargetStates(targetStates = []) {
  if (!targetStates.length) return "skipped";
  if(targetStates.some(t=>t.status==='cancelled'))return 'cancelled';
  const successCount = targetStates.filter((t) => String(t.status || "").toLowerCase() === "success").length;
  const failureCount = targetStates.filter((t) => ["error", "failed"].includes(String(t.status || "").toLowerCase())).length;
  if (successCount && successCount === targetStates.filter((t) => !isIntentionalSkip(t)).length) return "success";
  if (failureCount) return successCount ? "partial" : "error";
  return successCount ? "partial" : "skipped";
}

function rewriteDismissedTraktTelemetry(rowOrTelemetry = "") {
  return rewriteTargetTelemetry(
    rowOrTelemetry,
    (t) => t.target === "trakt" && ["error", "failed"].includes(t.status) && /not[_ -]?found/i.test(t.detail),
    (t) => ({ ...t, status: "skipped", detail: `${DISMISSED_TRAKT_NOT_FOUND_DETAIL} (retry still returned not_found)` }),
    { details: `${DISMISSED_TRAKT_NOT_FOUND_DETAIL}; a later retry still returned not_found.` },
  );
}

async function persistDismissedTraktTelemetry(entry = {}) {
  const debug = entry.rawPayloadDebug || {};
  const recordId = debug.watchRecordId || debug.watch_record_id;
  let record = recordId ? await getWatchRecordById(recordId) : null;
  if (!record) {
    const mediaKey = debug.mediaKey || debug.media_key;
    if (mediaKey) record = await getWatchRecordByMediaKey(rekeyMediaTitle(mediaKey,entry.title));
  }
  if (!record) record = currentWatchRecordForSyncActivity(entry, debug);
  if (!record?.id || (!record.sync_dispatch_telemetry && !record.sync_dispatch_json)) return;
  const rewritten = rewriteDismissedTraktTelemetry(record);
  if (!rewritten || rewritten.text === record.sync_dispatch_telemetry) return;
  await updateWatchTelemetry(record.id, rewritten);
}

// Mark a current sync activity issue as dismissed/skipped while preserving
// the audit row and local watch state. Trakt episode not_found keeps its
// targeted skip so unrelated target failures stay actionable.
export async function dismissSyncActivityEntry(rawId, { scope = "item" } = {}) {
  if (isAuthoritativeRestoreActive()) {
    throw Object.assign(new Error("An authoritative watch-history restore is active; sync activity changes are paused until it completes."), { status: 409, code: "RESTORE_ACTIVE" });
  }
  const id = String(rawId == null ? "" : rawId).trim();
  if (!id) throw Object.assign(new Error("Missing required field: id"), { status: 400 });
  if (id.startsWith("queued:")) {
    throw Object.assign(new Error("Queued sync activity has no durable error to dismiss"), { status: 409 });
  }

  const entry = await getSyncHistoryById(id);
  if (!entry) throw Object.assign(new Error("Sync activity entry not found"), { status: 404 });
  const latest = await getLatestSyncActivityByItemKey(entry.activityItemKey);
  if (latest && String(latest.id) !== String(entry.id)) {
    throw Object.assign(new Error("This sync activity entry has been superseded by a newer result for the same item"), { status: 409 });
  }

  const update = buildSyncActivityDismissalUpdate(entry, {
    scope,
    isTraktNotFound: isTraktNotFoundSyncActivityEntry(entry),
    statusFromTargetStates,
  });
  await updateSyncHistoryStatus(entry.id, {
    status: update.status,
    details: update.details,
    action: entry.action,
    targetStates: update.targetStates,
    rawPayloadDebug: update.rawPayloadDebug,
  });
  if (update.isTraktNotFound) {
    await persistDismissedTraktTelemetry(entry).catch((error) => {
      console.error("Failed to update watch telemetry after dismissing Trakt error", error);
    });
  }

  return {
    id: String(entry.id),
    title: entry.title,
    status: update.status,
    details: update.details,
    dismissedTarget: update.dismissedTarget,
  };
}

// Folds a retry's own target-level results back into the entry's original
// target list: a target the retry actually reported on takes its new result;
// a target that was retried (in retriedTargets) but the retry summary never
// mentioned - because there was nothing to dispatch to at all, e.g. "No
// enabled sync destinations" - is downgraded from its old "error" to
// "skipped" rather than left showing a stale error. A target that wasn't
// part of this retry (already succeeding, or a platform outside
// plex/emby/jellyfin/trakt/simkl) is carried over unchanged.
function mergeTargetStates(originalTargetStates = [], retrySummaryTargetStates = [], retriedTargets = [], retryDetail = "") {
  if (!originalTargetStates.length) return [...retrySummaryTargetStates];
  const retriedSet = new Set(retriedTargets);
  const provider = t => String(t.target || "").trim().toLowerCase();
  return originalTargetStates.map((t) => {
    const key = String(t.target || "").trim().toLowerCase();
    if (!retriedSet.has(key) || !["error", "failed"].includes(String(t.status).toLowerCase())) return t;
    const candidates = retrySummaryTargetStates.filter(result => provider(result) === key
      && (!t.connectionId || result.connectionId === t.connectionId)
      && (t.connectionId || !t.serverId || result.serverId === t.serverId));
    return candidates.length === 1 ? candidates[0]
      : { ...t, status: "error", detail: retryDetail || "No response from the selected destination" };
  });
}

async function mediaFromSyncActivity(entry, config, identity = {}) {
  const debug = entry.rawPayloadDebug || {};
  const hasIdentity = Boolean(
    String(identity.showTitle || identity.show_title || "").trim()
      || String(identity.tvdbId || identity.tvdb_id || "").trim(),
  );
  if (hasIdentity) {
    const rematchedRecord = currentWatchRecordForSyncActivity(entry, debug, identity);
    if (rematchedRecord) return retryMediaFromRecord(rematchedRecord);
  }
  const recordId = debug.watchRecordId || debug.watch_record_id;
  const record = recordId ? await getWatchRecordById(recordId) : null;
  if (record) return retryMediaFromRecord(record);

  const currentRecord = currentWatchRecordForSyncActivity(entry, debug);
  if (currentRecord) return retryMediaFromRecord(currentRecord);

  const ratingKey = debug.ratingKey || debug.rating_key;
  if (String(entry.source || "").toLowerCase().startsWith("plex") && ratingKey && config?.plex) {
    const metadata = await fetchPlexMetadataItem(config.plex, ratingKey).catch(() => null);
    if (metadata) return buildPlexMediaFromMetadata(metadata, { phase: String(entry.action || "watched").toLowerCase().startsWith("un") ? "unplayed" : "completed" });
  }

  const ids = debug.ids || debug.media?.ids || {};
  return {
    title: entry.title,
    type: String(entry.mediaType || "").toLowerCase(),
    source: entry.source || "manual",
    ids: {
      imdb: ids.imdb || ids.imdb_id || undefined,
      tmdb: ids.tmdb || ids.tmdb_id || undefined,
      tvdb: ids.tvdb || ids.tvdb_id || undefined,
    },
    season: debug.season ?? debug.media?.season,
    episode: debug.episode ?? debug.media?.episode,
    isValid: Boolean(entry.title && ["movie", "episode"].includes(String(entry.mediaType || "").toLowerCase())),
  };
}

// A "queued:<watch_history id>" activity entry (queuedWatchRecordToSyncActivity
// below) represents a watch that's been recorded locally but has no
// sync_history row of its own yet - that's the whole reason it reads
// "queued" rather than "error"/"partial". There's nothing for
// getSyncHistoryById to find, so retrying one means dispatching the
// underlying watch_history row directly, the same way the original write's
// own deferred dispatch would have, rather than replaying a prior attempt.
// The appended sync_history record's rawPayloadDebug.watchRecordId lets
// queuedActivityAlreadyRecorded (below) recognize this queued entry as
// resolved and stop showing it once the activity list next refreshes.
async function retryQueuedWatchRecord(watchRecordId) {
  const id = String(watchRecordId || "").trim();
  if (!id) throw Object.assign(new Error("Missing watch record id"), { status: 400 });
  const record = await getWatchRecordById(id);
  if (!record) throw Object.assign(new Error("The original watch record for this queued item could not be found"), { status: 404 });

  const config = await loadMediaConfig();
  const media = retryMediaFromRecord(record);
  media.watched_at = record.watched_at || undefined;
  if (!media?.isValid) throw Object.assign(new Error("The media identity for this watch record could not be resolved"), { status: 422 });
  const isLibraryCurrent = await authorizeQueuedLibraryWatch(media, config);
  if (!isLibraryCurrent) {
    throw Object.assign(new Error("This watch is local-only or its source library is no longer verified as monitored."), { status: 409 });
  }

  const originalTargetStates = extractTargetStates(record);
  const retriedTargets = retryableSyncActivityTargets({ targetStates: originalTargetStates });
  if (!retriedTargets.length) throw Object.assign(new Error("No failed destinations remain."), { status: 409 });
  media.syncTargets = retriedTargets;
  media.syncTargetConnections = originalTargetStates.filter(t => ["error", "failed"].includes(String(t.status).toLowerCase()));
  const action = String(record.sync_action || "watched").toLowerCase();
  const loopStore = createLoopStore();
  let summary;
  try {
    summary = action === "unwatched" || action === "unplayed"
      ? await syncMediaUnplayedPlaystate(media, config, loopStore, { lane: "interactive", shouldDefer: () => !isLibraryCurrent() })
      : await syncMediaPlaystate(media, config, loopStore, { lane: "interactive", shouldDefer: () => !isLibraryCurrent() });
  } catch (error) {
    summary = { skipped: false, status: "error", details: `Retry failed: ${error.message || String(error)}`, targetStates: [] };
  }
  const mergedTargetStates = mergeTargetStates(originalTargetStates, summary.targetStates || [], retriedTargets, summary.details);
  const mergedStatus = mergedTargetStates.length ? statusFromTargetStates(mergedTargetStates) : (summary.status || "skipped");

  // The "queued:<id>" pseudo-entry the Activity list renders for this item is
  // read straight off this row's own telemetry (queuedWatchRecordToSyncActivity
  // below), not from a durable sync_history row - so unless this write happens,
  // the pseudo-entry keeps showing the retry's stale pre-retry outcome no
  // matter how many sync_history rows get appended elsewhere. Rewriting it here
  // is what actually makes the retry visible, independent of whatever durable
  // row also gets appended for the audit trail.
  await updateWatchTelemetry(id, dispatchTelemetryByConnection({ skipped: mergedStatus === "skipped", status: mergedStatus, details: summary.details, targetStates: mergedTargetStates }, media, action));
  await appendSyncHistory({
    mediaType: media.type,
    title: media.title,
    source: media.source,
    status: mergedStatus,
    details: `Retry of queued watch ${id}: ${summary.details || "Sync retry completed"}`,
    action,
    targetStates: mergedTargetStates,
    rawPayloadDebug: { watchRecordId: id, ids: media.ids || {} },
  });
  return { status: mergedStatus, details: summary.details, targetStates: mergedTargetStates, title: media.title };
}

const isUnwatch = (action) => ["unwatched", "unplayed"].includes(String(action || "watched").toLowerCase());

// The pending sweep reads the watch row, not the Sync Activity entry, so without this it sends a retry that worked once more.
async function saveRetryOnWatchRow(media, summary, action) {
  if (!media.watchRecordId || !summary.targetStates?.length) return;
  const row = await getWatchRecordById(media.watchRecordId);
  if (!row || isUnwatch(row.sync_action) !== isUnwatch(action)) return;
  const merged = mergeTargetTelemetry(row, { details: summary.details, targets: summary.targetStates });
  const stillFailed = retryableSyncActivityTargets({ targetStates: merged.structured.targets }).length > 0;
  await updateWatchTelemetry(row.id, stillFailed ? merged : { structured: { ...merged.structured, retry: null } });
}

// Core retry logic for a single sync-activity id - a real sync_history row
// or a "queued:<watch_history id>" pseudo-entry - shared by the interactive
// HTTP endpoint below and the "retry all failed" background job, so there is
// exactly one place that knows how to retry one item. Throws an Error with a
// `.status` for the HTTP wrapper to translate into a response code; the
// background job just logs the message and moves on to the next id.
async function retrySyncActivityEntry(rawId, retryContext = {}) {
  if (isAuthoritativeRestoreActive()) {
    throw Object.assign(new Error("An authoritative watch-history restore is active; retry sync is paused until it completes."), { status: 409, code: "RESTORE_ACTIVE" });
  }
  const id = String(rawId == null ? "" : rawId).trim();
  if (!id) throw Object.assign(new Error("Missing required field: id"), { status: 400 });
  if (id.startsWith("queued:")) {
    const watchRecordId = id.slice("queued:".length);
    return withPendingDispatchHeld(watchRecordId, () => retryQueuedWatchRecord(watchRecordId));
  }

  const entry = await getSyncHistoryById(id);
  if (!entry) throw Object.assign(new Error("Sync activity entry not found"), { status: 404 });
  const latest = await getLatestSyncActivityByItemKey(entry.activityItemKey);
  if (latest && String(latest.id) !== String(entry.id)) {
    throw Object.assign(new Error("A newer sync result already exists for this item"), {
      status: 409,
      code: "SYNC_ACTIVITY_SUPERSEDED",
    });
  }
  const targets = retryableSyncActivityTargets(entry);
  if (!targets.length) throw Object.assign(new Error("This sync activity entry has no failed targets to retry"), { status: 409 });

  const config = await loadMediaConfig();
  const media = await mediaFromSyncActivity(entry, config, retryContext);
  if (!media?.isValid) throw Object.assign(new Error("The media identity for this activity entry could not be resolved"), { status: 422 });
  const isLibraryCurrent = await authorizeQueuedLibraryWatch(media, config);
  if (!isLibraryCurrent) throw Object.assign(new Error("This watch is local-only or its source library is no longer verified as monitored."), { status: 409 });
  const existing = await findWatchedByAnyMediaKey(media).catch(() => null);
  if (existing?.watched_at) media.watched_at = existing.watched_at;
  if (existing?.id && !media.watchRecordId) media.watchRecordId = existing.id;
  media.syncTargetConnections = entry.targetStates.filter(t => ["error", "failed"].includes(String(t.status).toLowerCase()));
  Object.assign(media, { syncTargets: targets, reopenUnsentTrackerWrite: targets.includes("simkl") });
  const action = String(entry.action || "watched").toLowerCase();
  const loopStore = createLoopStore();
  const summary = await withPendingDispatchHeld(media.watchRecordId, async () => {
    let sent;
    try {
      const opts = { lane: "interactive", shouldDefer: () => !isLibraryCurrent() };
      sent = action === "unwatched" || action === "unplayed" ? await syncMediaUnplayedPlaystate(media, config, loopStore, opts) : await syncMediaPlaystate(media, config, loopStore, opts);
    } catch (error) {
      sent = { skipped: false, status: "error", details: `Retry failed: ${error.message || String(error)}`, targetStates: [] };
    }
    await saveRetryOnWatchRow(media, sent, action).catch((error) => console.error("Failed to save the retry result on the watch row", error));
    return sent;
  });
  const mergedTargetStates = mergeTargetStates(entry.targetStates || [], summary.targetStates || [], targets, summary.details);
  const mergedStatus = statusFromTargetStates(mergedTargetStates);
  const mergedDetails = mergedTargetStates.length
    ? summarizeTargetStates(mergedTargetStates).details
    : (summary.details || entry.details);
  await updateSyncHistoryStatus(entry.id, {
    status: mergedStatus,
    details: mergedDetails,
    action,
    targetStates: mergedTargetStates,
    rawPayloadDebug: { ...entry.rawPayloadDebug, ids: media.ids || {} },
  });
  return { status: mergedStatus, details: mergedDetails, targetStates: mergedTargetStates, title: media.title };
}

async function listCurrentSyncActivityGroupRetryableEntries(groupKey) {
  const key = String(groupKey || "").trim();
  if (!key) throw Object.assign(new Error("Activity group key is required"), { status: 400 });

  const entries = [];
  const limit = 500;
  let page = 1;
  let group = null;
  for (;;) {
    const result = await getSyncActivityGroupEvents({
      groupKey: key,
      limit,
      offset: (page - 1) * limit,
      latestOnly: true,
    });
    group = result.group || group;
    if (!group && page === 1) throw Object.assign(new Error("Sync activity group not found"), { status: 404 });
    entries.push(...(Array.isArray(result.events) ? result.events : []));
    const totalPages = Math.max(Math.ceil((Number(result.total) || 0) / limit), 1);
    if (!result.events?.length || page >= totalPages) break;
    page += 1;
  }
  return {
    group,
    entries: entries.filter(isRetryableSyncActivityEntry),
  };
}

// Retry every current failed item in one show group after the group's stored
// identity has been corrected. The loop is deliberately sequential so a
// show-wide repair does not create a burst of Trakt requests.
export async function retrySyncActivityGroup(groupKey, retryContext = {}) {
  const { group, entries } = await listCurrentSyncActivityGroupRetryableEntries(groupKey);
  let succeeded = 0;
  let stillFailed = 0;
  let skipped = 0;
  let errored = 0;
  const results = [];

  for (const entry of entries) {
    try {
      const result = await retrySyncActivityEntry(entry.id, retryContext);
      if (result.status === "success") succeeded += 1;
      else if (result.status === "skipped") skipped += 1;
      else stillFailed += 1;
      results.push({ id: String(entry.id), title: result.title || entry.title, status: result.status, details: result.details || "" });
    } catch (error) {
      errored += 1;
      results.push({ id: String(entry.id), title: entry.title, status: "error", details: error.message || String(error) });
    }
  }

  return {
    success: true,
    groupKey: String(groupKey || ""),
    title: group?.title || entries[0]?.title || "this show",
    total: entries.length,
    processed: entries.length,
    succeeded,
    stillFailed,
    skipped,
    errored,
    results,
  };
}

export async function handleRetrySyncHistory(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; retry sync is paused until it completes." }, 409);
  }

  const body = await readJson(req);
  const retryContext = {
    tvdbId: String(body.tvdbId || body.tvdb_id || "").trim(),
    showTitle: String(body.showTitle || body.show_title || "").trim(),
  };
  try {
    const result = await retrySyncActivityEntry(body.id, retryContext);
    return sendJson(res, { ok: true, ...result });
  } catch (error) {
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    if (error?.code === "SYNC_ACTIVITY_SUPERSEDED") {
      console.info("Skipped stale sync-activity retry because a newer result already exists.");
      return sendJson(res, {
        code: error.code,
        error: "A newer sync result already exists for this item. The activity list was refreshed; retry the latest result if it still shows a failure.",
      }, 409);
    }
    console.error("Retry sync activity failed", error);
    return sendApiError(res, error, { error: status === 404 ? "Sync activity item not found" : status < 500 ? error.message : "Retry sync activity failed" }, status);
  }
}

export async function handleDismissSyncHistory(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; sync activity changes are paused until it completes." }, 409);
  }

  const body = await readJson(req);
  const dismissalScope = String(body.scope || "").trim().toLowerCase() === "show" ? "show" : "item";
  const ids = Array.isArray(body.ids)
    ? body.ids.map((value) => String(value || "").trim()).filter(Boolean)
    : String(body.id || "").trim() ? [String(body.id).trim()] : [];
  if (!ids.length) return sendJson(res, { error: "id or ids is required" }, 400);
  if (ids.length > 500) return sendJson(res, { error: "Batch size must be 500 records or fewer" }, 413);

  const results = [];
  let dismissed = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const result = await dismissSyncActivityEntry(id, { scope: dismissalScope });
      dismissed += 1;
      results.push({ id, status: "dismissed", ...result });
    } catch (error) {
      failed += 1;
      const code = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (error?.code === "RESTORE_ACTIVE") return sendApiError(res, error, { ok: false }, 409);
      console.error("Dismiss sync activity failed", error);
      results.push({ id, status: "error", error: code === 404 ? "Sync activity item not found" : "Dismiss sync activity failed", code });
    }
  }

  if (ids.length === 1) {
    const only = results[0];
    if (only.status === "error") return sendJson(res, { ok: false, error: only.error }, only.code || 500);
    return sendJson(res, { ok: true, ...only });
  }
  return sendJson(res, { ok: true, dismissed, failed, results });
}

export async function handleRetrySyncActivityGroup(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; retry sync is paused until it completes." }, 409);
  }

  const body = await readJson(req);
  const groupKey = String(body.groupKey || body.group_key || "").trim();
  if (!groupKey) return sendJson(res, { error: "groupKey is required" }, 400);
  const retryContext = {
    tvdbId: String(body.tvdbId || body.tvdb_id || "").trim(),
    showTitle: String(body.showTitle || body.show_title || "").trim(),
  };
  try {
    const result = await retrySyncActivityGroup(groupKey, retryContext);
    return sendJson(res, { ok: true, ...result });
  } catch (error) {
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    console.error("Retry sync activity group failed", error);
    return sendApiError(res, error, { ok: false, error: status === 404 ? "Sync activity group not found" : "Retry sync activity group failed" }, status);
  }
}

// Runs "retry all failed" to completion as a background job (see
// workerCoordinator.js's executeJob) so it survives the requesting browser
// tab closing, reloading, or navigating away - the same reasoning as
// runTmdbMetadataRefreshJob in maintenance.js. Discovery selects only the
// newest event for each movie/episode identity; older duplicate rows and rows
// already superseded by a later success are never retried.
export async function runRetryAllSyncActivityJob(log, { isCancelled, selectedIds } = {}) {
  // Intersect the confirmed selection with current failures at execution time.
  // An empty intersection must never turn into an unrestricted retry.
  const selected = selectedIds === undefined ? null : new Set(selectedIds);
  const ids = (await listAllRetryableSyncActivityIds()).filter(id => !selected || selected.has(id));
  const total = ids.length;
  log(`Found ${total} failed item${total === 1 ? "" : "s"} to retry.`);

  let succeeded = 0;
  let stillFailed = 0;
  let skipped = 0;
  let errored = 0;

  for (let i = 0; i < ids.length; i++) {
    if (isAuthoritativeRestoreActive() || (isCancelled && await isCancelled())) {
      return {
        success: true, aborted: true, cancelled: true,
        total, processed: i, succeeded, stillFailed, skipped, errored,
        reason: "Retry all was cancelled.",
      };
    }
    const id = ids[i];
    try {
      const result = await retrySyncActivityEntry(id);
      if (result.status === "success") succeeded += 1;
      else if (result.status === "skipped") skipped += 1;
      else stillFailed += 1;
      log(`[${i + 1}/${total}] ${result.title || id}: ${result.status}${result.details ? ` - ${result.details}` : ""} [activityId=${id}]`);
    } catch (error) {
      errored += 1;
      log(`[${i + 1}/${total}] ${id}: error - ${error.message} [activityId=${id}]`);
    }
  }

  log(`Retry all complete: ${succeeded} succeeded, ${stillFailed} still failed, ${skipped} skipped, ${errored} error${errored === 1 ? "" : "s"}, out of ${total}.`);
  return { success: true, total, processed: total, succeeded, stillFailed, skipped, errored };
}

export async function handleRetryAllSyncActivity(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!["GET", "POST"].includes(req.method)) return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  // GET: poll for current status and log lines, same shape as /api/force-sync.
  if (req.method === "GET") {
    const job = getLatestBackgroundJob("retry_all_sync_activity");
    if (!job) {
      return sendJson(res, { active: false, log: [], result: null, status: "idle", jobId: null, workerAvailable: workerAvailable() }, 200, { "Cache-Control": "no-store" });
    }
    return sendJson(res, {
      active: ["queued", "running"].includes(job.status),
      ...(job.payload?.selectedIds ? { selectedIds: job.payload.selectedIds } : {}),
      log: getBackgroundJobLogs(job.id).map((entry) => entry.message),
      result: job.result || (job.error ? { success: false, error: job.error } : null),
      startedAt: job.startedAt || job.requestedAt,
      jobId: job.id,
      status: job.status,
      workerAvailable: workerAvailable(),
    }, 200, { "Cache-Control": "no-store" });
  }

  // POST: fire-and-forget - return 202 immediately, run in background.
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; retry sync is paused until it completes." }, 409);
  }
  if (!workerAvailable()) return sendJson(res, { ok: false, error: "No background worker is available." }, 503);
  const existingJob = getLatestBackgroundJob("retry_all_sync_activity");
  if (existingJob && ["queued", "running"].includes(existingJob.status)) {
    return sendJson(res, { ok: false, error: "A retry-all run is already in progress.", jobId: existingJob.id }, 409);
  }
  const body = await readJson(req);
  const selectedIds = body?.selectedIds;
  if (selectedIds !== undefined && (!Array.isArray(selectedIds) || !selectedIds.length
    || selectedIds.some(id => typeof id !== "string" || !id.trim()))) {
    return sendJson(res, { error: "Select the affected updates again." }, 400);
  }
  let queuedJob;
  try {
    queuedJob = enqueueBackgroundJob("retry_all_sync_activity", selectedIds ? { selectedIds } : {});
  } catch (error) {
    if (error?.code === "JOB_ACTIVE") return sendJson(res, { ok: false, error: error.message }, 409);
    throw error;
  }
  return sendJson(res, {
    ok: true,
    started: true,
    jobId: queuedJob.id,
    status: queuedJob.status,
    message: "Retry all queued. Poll GET /api/sync-history/retry-all for status.",
  }, 202);
}

export async function handleRetrySync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; retry sync is paused until it completes." }, 409);
  }

  const body = await readJson(req);
  const id = body.id;
  if (!id) return sendJson(res, { error: "Missing required field: id" }, 400);

  // An id can name a row that was superseded since the caller read it, so fall
  // back to the media key: either one supplied alongside the id, or the id
  // itself for callers that only hold a key.
  let record = await getWatchRecordById(id);
  if (!record && body.media_key) {
    record = await getWatchRecordByMediaKey(String(body.media_key));
  }
  if (!record) {
    record = await getWatchRecordByMediaKey(id);
  }
  if (!record) return sendJson(res, { error: "Watch record not found" }, 404);

  return withPendingDispatchHeld(record.id, () => retryWatchRecord(record, res));
}

async function retryWatchRecord(record, res) {
  const config = await loadMediaConfig();
  const loopStore = createLoopStore();
  const media = retryMediaFromRecord(record);
  const isLibraryCurrent = await authorizeQueuedLibraryWatch(media, config);
  if (!isLibraryCurrent) return sendJson(res, { ok: false, code: "LIBRARY_NOT_MONITORED", error: "This watch is local-only or its source library is no longer verified as monitored." }, 409);
  const action = record.sync_action || "watched";
  let summary;
  try {
    const opts = { lane: "interactive", shouldDefer: () => !isLibraryCurrent() };
    summary = (action === "unwatched" || action === "unplayed") ? await syncMediaUnplayedPlaystate(media, config, loopStore, opts) : await syncMediaPlaystate(media, config, loopStore, opts);
  } catch (error) {
    console.error("Retry sync failed", error);
    summary = { skipped: false, status: "error", details: `Retry sync failed: ${error.message || String(error)}`, targetStates: [] };
  }

  // A manual retry resets the automatic backoff so the scheduled dispatcher
  // picks the record back up even after it exhausted its retry budget.
  await updateWatchSyncRetry(record.id, 0, 0, { skipInvalidate: true });
  await updateWatchTelemetry(record.id, dispatchTelemetryByConnection(summary, media, action));
  await recordSyncHistory(media, summary, action);

  return sendJson(res, { ok: true, status: summary.status, targetStates: summary.targetStates || [] });
}

export { statusFromTargetStates };
