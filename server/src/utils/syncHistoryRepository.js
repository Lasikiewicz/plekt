import { db, parseJson, toJson } from "../db.js";
import {
  activityGroupKeyFor, activityGroupMediaType, activityGroupTitleFromRecord,
  activityItemKeyFor,
} from "./syncActivityIdentity.js";

const insertSyncHistoryStmt = db.prepare(
  `INSERT INTO sync_history (timestamp, media_type, title, source, status, details, action, target_states, raw_payload_debug, activity_group_key, activity_item_key, created_at)
   VALUES (@timestamp, @media_type, @title, @source, @status, @details, @action, @target_states, @raw_payload_debug, @activity_group_key, @activity_item_key, @created_at)`,
);
const updateSyncHistoryStmt = db.prepare(
  `UPDATE sync_history SET timestamp=@timestamp, status=@status, details=@details, action=@action, target_states=@target_states, raw_payload_debug=@raw_payload_debug WHERE id=@id`,
);
const selectSyncHistoryPageStmt = db.prepare("SELECT * FROM sync_history ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?");
const selectSyncHistoryByIdStmt = db.prepare("SELECT * FROM sync_history WHERE id = ?");
const countSyncHistoryStmt = db.prepare("SELECT COUNT(*) AS count FROM sync_history");
const syncHistorySearchExpression = `LOWER(
  COALESCE(media_type, '') || ' ' ||
  COALESCE(title, '') || ' ' ||
  COALESCE(source, '') || ' ' ||
  CASE
    WHEN LOWER(COALESCE(source, '')) LIKE 'manual%' OR LOWER(COALESCE(source, '')) LIKE 'force_sync%' OR LOWER(COALESCE(source, '')) LIKE 'plembfin%' THEN 'plembfin '
    ELSE ''
  END ||
  COALESCE(status, '') || ' ' ||
  COALESCE(details, '') || ' ' ||
  COALESCE(action, '') || ' ' ||
  COALESCE(target_states, '') || ' ' ||
  COALESCE(raw_payload_debug, '')
) LIKE ? ESCAPE '\\'`;
const selectSyncHistorySearchPageStmt = db.prepare(`SELECT * FROM sync_history WHERE ${syncHistorySearchExpression} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`);
const countSyncHistorySearchStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${syncHistorySearchExpression}`);

const syncActivityGroupExpression = "COALESCE(NULLIF(activity_group_key, ''), LOWER(COALESCE(media_type, 'unknown')) || '|title:' || LOWER(TRIM(COALESCE(title, 'Unknown media'))))";
// A target that is not present in one of the connected libraries is an
// expected outcome, not a failed sync. Only an actual error/failed target (or
// an overall error with no target-level detail) should keep a current item in
// the attention count. `syncOrchestrator` deliberately normalizes not_found
// library lookups to skipped, so skipped/not_found must stay out of this
// expression even when the overall result is partial.
const syncActivityFailureTargetExpression = "LOWER(COALESCE(target_states, '')) LIKE '%\"status\":\"error\"%' OR LOWER(COALESCE(target_states, '')) LIKE '%\"status\":\"failed\"%'";
const syncActivityProblemExpression = `(
  LOWER(COALESCE(status, '')) IN ('error', 'failed')
  OR (
    LOWER(COALESCE(status, '')) = 'partial'
    AND (${syncActivityFailureTargetExpression})
  )
)`;
const syncActivityPendingExpression = "LOWER(COALESCE(status, '')) IN ('pending', 'queued', 'in_progress', 'in progress')";
// Only the newest event for an activity item is live. Older rows remain in the
// audit trail but must not keep a resolved item looking broken.
const syncActivityLatestItemExpression = `NOT EXISTS (
  SELECT 1 FROM sync_history newer
  WHERE sync_history.activity_item_key IS NOT NULL
    AND sync_history.activity_item_key <> ''
    AND newer.activity_item_key = sync_history.activity_item_key
    AND (newer.timestamp > sync_history.timestamp OR (newer.timestamp = sync_history.timestamp AND newer.id > sync_history.id))
)`;
// Build the inbox before history pagination or search. A newer result for
// another episode of the same show must never hide a failed episode.
const currentActivityWork = db.prepare(`
  SELECT id, timestamp, media_type, title, source, status, details, action,
         target_states, activity_group_key, activity_item_key, raw_payload_debug
  FROM sync_history
  WHERE (${syncActivityProblemExpression} OR ${syncActivityPendingExpression}
    OR (status IN ('success', 'partial', 'skipped') AND target_states LIKE '%"status":"pending"%'))
    AND ${syncActivityLatestItemExpression}
  ORDER BY timestamp DESC, id DESC`);

const scheduledActivityRetry = db.prepare(`
  SELECT sync_next_retry_at AS due, sync_dispatch_json AS telemetry FROM watch_history
  WHERE id = ? AND sync_action = ? AND sync_retry_count > 0 AND sync_next_retry_at > 0`);

export function getCurrentActivityWork() {
  return currentActivityWork.all().map(row => {
    const entry = syncHistoryRow(row);
    const debug = entry.rawPayloadDebug || {};
    if (debug.watchRecordId) {
      const retry = scheduledActivityRetry.get(String(debug.watchRecordId), entry.action);
      if (retry && parseJson(retry.telemetry, {})?.retry?.exhausted === false) entry.retryAt = retry.due;
    }
    // Keep only the coordinates needed to repair a match.
    entry.rawPayloadDebug = {
      showTitle: debug.showTitle || debug.show_title || "",
      ids: debug.ids || debug.media?.ids,
      season: debug.season ?? debug.media?.season,
      episode: debug.episode ?? debug.media?.episode,
    };
    return entry;
  });
}

const countSyncActivityGroupsStmt = db.prepare(`SELECT COUNT(DISTINCT ${syncActivityGroupExpression}) AS count FROM sync_history`);
const countSyncActivityGroupsSearchStmt = db.prepare(`SELECT COUNT(DISTINCT ${syncActivityGroupExpression}) AS count FROM sync_history WHERE ${syncHistorySearchExpression}`);
const countSyncActivityIssueGroupsStmt = db.prepare(`
  SELECT COUNT(*) AS count
  FROM (
    SELECT ${syncActivityGroupExpression} AS activity_group_key
    FROM sync_history
    GROUP BY ${syncActivityGroupExpression}
    HAVING SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) > 0
  )`);
const countSyncActivityIssueGroupsSearchStmt = db.prepare(`
  SELECT COUNT(*) AS count
  FROM (
    SELECT ${syncActivityGroupExpression} AS activity_group_key
    FROM sync_history
    WHERE ${syncHistorySearchExpression}
    GROUP BY ${syncActivityGroupExpression}
    HAVING SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) > 0
  )`);
const countSyncActivityIssuesStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression})`);
const countSyncActivityIssuesSearchStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${syncHistorySearchExpression} AND ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression})`);
// The bulk retry action only handles actual target failures. Missing library
// items are deliberately stored as skipped results, and an overall error with
// no failed target response has nothing safe for the action to retry.
const countSyncActivityRetryableStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE action <> 'progress' AND ${syncActivityLatestItemExpression} AND (${syncActivityFailureTargetExpression})`);
const countSyncActivityRetryableSearchStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE action <> 'progress' AND ${syncHistorySearchExpression} AND ${syncActivityLatestItemExpression} AND (${syncActivityFailureTargetExpression})`);
const selectSyncActivityGroupsStmt = db.prepare(`
  SELECT
    ${syncActivityGroupExpression} AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityPendingExpression}) THEN 1 ELSE 0 END) AS pending_count
  FROM sync_history
  GROUP BY ${syncActivityGroupExpression}
  ORDER BY last_activity DESC, latest_id DESC
  LIMIT ? OFFSET ?`);
const selectSyncActivityGroupsSearchStmt = db.prepare(`
  SELECT
    ${syncActivityGroupExpression} AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityPendingExpression}) THEN 1 ELSE 0 END) AS pending_count
  FROM sync_history
  WHERE ${syncHistorySearchExpression}
  GROUP BY ${syncActivityGroupExpression}
  ORDER BY last_activity DESC, latest_id DESC
  LIMIT ? OFFSET ?`);
const selectSyncActivityIssueGroupsStmt = db.prepare(`
  SELECT
    ${syncActivityGroupExpression} AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityPendingExpression}) THEN 1 ELSE 0 END) AS pending_count
  FROM sync_history
  GROUP BY ${syncActivityGroupExpression}
  HAVING SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) > 0
  ORDER BY last_activity DESC, latest_id DESC
  LIMIT ? OFFSET ?`);
const selectSyncActivityIssueGroupsSearchStmt = db.prepare(`
  SELECT
    ${syncActivityGroupExpression} AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityPendingExpression}) THEN 1 ELSE 0 END) AS pending_count
  FROM sync_history
  WHERE ${syncHistorySearchExpression}
  GROUP BY ${syncActivityGroupExpression}
  HAVING SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) > 0
  ORDER BY last_activity DESC, latest_id DESC
  LIMIT ? OFFSET ?`);
const selectSyncActivityLatestStmt = db.prepare(`SELECT * FROM sync_history WHERE ${syncActivityGroupExpression} = ? ORDER BY timestamp DESC, id DESC LIMIT 1`);
const selectSyncActivityEventsStmt = db.prepare(`
  SELECT *, CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END AS is_latest_for_item
  FROM sync_history
  WHERE ${syncActivityGroupExpression} = ?
  ORDER BY timestamp DESC, id DESC
  LIMIT ? OFFSET ?`);
const selectSyncActivityLatestEventsStmt = db.prepare(`
  SELECT *, CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END AS is_latest_for_item
  FROM sync_history
  WHERE ${syncActivityGroupExpression} = ?
    AND ${syncActivityLatestItemExpression}
  ORDER BY timestamp DESC, id DESC
  LIMIT ? OFFSET ?`);
const countSyncActivityEventsStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${syncActivityGroupExpression} = ?`);
const countSyncActivityLatestEventsStmt = db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${syncActivityGroupExpression} = ? AND ${syncActivityLatestItemExpression}`);
const selectSyncActivityGroupSummaryStmt = db.prepare(`
  SELECT
    ${syncActivityGroupExpression} AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityProblemExpression}) THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN ${syncActivityLatestItemExpression} AND (${syncActivityPendingExpression}) THEN 1 ELSE 0 END) AS pending_count
  FROM sync_history
  WHERE ${syncActivityGroupExpression} = ?
  GROUP BY ${syncActivityGroupExpression}`);
const selectSyncActivityLatestByItemStmt = db.prepare("SELECT * FROM sync_history WHERE activity_item_key = ? ORDER BY timestamp DESC, id DESC LIMIT 1");

const SYNC_HISTORY_MAX_PAGE_SIZE = 200;

function safeSyncHistoryPageSize(value, fallback = 50) {
  return Math.min(Math.max(Number(value) || fallback, 1), SYNC_HISTORY_MAX_PAGE_SIZE);
}

function safeSyncHistoryOffset(value) {
  return Math.max(Math.floor(Number(value) || 0), 0);
}

function syncHistorySearchPattern(value) {
  const normalized = String(value || "").trim().toLowerCase().slice(0, 120);
  if (!normalized) return "";
  return `%${normalized.replace(/[\\%_]/g, "\\$&")}%`;
}

function syncHistoryRow(row) {
  const rawPayloadDebug = parseJson(row.raw_payload_debug, {});
  return {
    id: String(row.id),
    timestamp: row.timestamp,
    mediaType: row.media_type,
    title: row.title,
    source: row.source,
    status: row.status,
    details: row.details,
    action: row.action,
    targetStates: parseJson(row.target_states, []),
    rawPayloadDebug,
    activityGroupKey: row.activity_group_key || activityGroupKeyFor({
      mediaType: row.media_type,
      title: row.title,
      source: row.source,
      action: row.action,
      rawPayloadDebug,
    }),
    activityItemKey: row.activity_item_key || activityItemKeyFor({
      mediaType: row.media_type,
      title: row.title,
      source: row.source,
      action: row.action,
      rawPayloadDebug,
    }),
    createdAt: row.created_at,
    ...(Object.prototype.hasOwnProperty.call(row, "is_latest_for_item") ? { isLatestForItem: Boolean(row.is_latest_for_item) } : {}),
  };
}

export async function appendSyncHistory(record) {
  const rawPayloadDebug = record.rawPayloadDebug || {};
  insertSyncHistoryStmt.run({
    timestamp: Date.now(),
    media_type: record.mediaType || "unknown",
    title: record.title || "Unknown media",
    source: record.source || "unknown",
    status: record.status || "unknown",
    details: record.details || "",
    action: record.action || "watched",
    target_states: toJson(Array.isArray(record.targetStates) ? record.targetStates : []),
    raw_payload_debug: toJson(rawPayloadDebug),
    activity_group_key: activityGroupKeyFor({ ...record, rawPayloadDebug }),
    activity_item_key: activityItemKeyFor({ ...record, rawPayloadDebug }),
    created_at: Date.now(),
  });
}

// Sync activity is an audit trail. It intentionally has no age or row-count
// retention policy; pagination keeps the browser response bounded instead.
export function pruneSyncHistory() {
  return false;
}

// Rewrites an existing sync_history row in place with the outcome of a retry,
// rather than appending a duplicate entry for the same action - a retried
// item should read as resolved (success/skipped) or still failing, not sit
// forever alongside a stale "error" row nobody ever clears. The row's prior
// outcome is folded into raw_payload_debug.retryHistory (capped) so it isn't
// lost, just no longer counted as a live failure.
export async function updateSyncHistoryStatus(id, { status, details, action, targetStates, rawPayloadDebug } = {}) {
  const existing = selectSyncHistoryByIdStmt.get(id);
  if (!existing) return false;
  const previousDebug = parseJson(existing.raw_payload_debug, {});
  const retryHistory = Array.isArray(previousDebug.retryHistory) ? previousDebug.retryHistory : [];
  retryHistory.push({ timestamp: Date.now(), previousStatus: existing.status, previousDetails: existing.details });
  updateSyncHistoryStmt.run({
    id,
    timestamp: Date.now(),
    status: status || existing.status,
    details: details != null ? details : existing.details,
    action: action || existing.action,
    target_states: toJson(Array.isArray(targetStates) ? targetStates : parseJson(existing.target_states, [])),
    raw_payload_debug: toJson({ ...previousDebug, ...(rawPayloadDebug || {}), retryHistory: retryHistory.slice(-10) }),
  });
  return true;
}

export async function getSyncHistoryPage({ limit = 50, offset = 0, search = "" } = {}) {
  const safeLimit = safeSyncHistoryPageSize(limit);
  const safeOffset = safeSyncHistoryOffset(offset);
  const searchPattern = syncHistorySearchPattern(search);
  const total = Number(searchPattern ? countSyncHistorySearchStmt.get(searchPattern)?.count : countSyncHistoryStmt.get()?.count) || 0;
  const history = (searchPattern
    ? selectSyncHistorySearchPageStmt.all(searchPattern, safeLimit, safeOffset)
    : selectSyncHistoryPageStmt.all(safeLimit, safeOffset)
  ).map(syncHistoryRow);
  return { history, total, limit: safeLimit, offset: safeOffset };
}

function syncActivityGroupFromRows(summary, latestRow) {
  if (!summary || !latestRow) return null;
  const latest = syncHistoryRow(latestRow);
  return {
    groupKey: String(summary.activity_group_key || latest.activityGroupKey || ""),
    title: activityGroupTitleFromRecord(latest),
    mediaType: activityGroupMediaType(latest),
    timestamp: Number(summary.last_activity || latest.timestamp || 0),
    eventCount: Number(summary.event_count || 0),
    currentItemCount: Number(summary.current_item_count || 0),
    problemCount: Number(summary.problem_count || 0),
    pendingCount: Number(summary.pending_count || 0),
    latest,
  };
}

export async function getSyncActivityGroupsPage({ limit = 50, offset = 0, search = "", failedOnly = false } = {}) {
  const safeLimit = safeSyncHistoryPageSize(limit);
  const safeOffset = safeSyncHistoryOffset(offset);
  const searchPattern = syncHistorySearchPattern(search);
  const onlyIssues = Boolean(failedOnly);
  const total = Number(searchPattern
    ? (onlyIssues ? countSyncActivityIssueGroupsSearchStmt.get(searchPattern)?.count : countSyncActivityGroupsSearchStmt.get(searchPattern)?.count)
    : (onlyIssues ? countSyncActivityIssueGroupsStmt.get()?.count : countSyncActivityGroupsStmt.get()?.count)) || 0;
  const summaries = searchPattern
    ? (onlyIssues
      ? selectSyncActivityIssueGroupsSearchStmt.all(searchPattern, safeLimit, safeOffset)
      : selectSyncActivityGroupsSearchStmt.all(searchPattern, safeLimit, safeOffset))
    : (onlyIssues
      ? selectSyncActivityIssueGroupsStmt.all(safeLimit, safeOffset)
      : selectSyncActivityGroupsStmt.all(safeLimit, safeOffset));
  const groups = summaries.map((summary) => syncActivityGroupFromRows(summary, selectSyncActivityLatestStmt.get(summary.activity_group_key))).filter(Boolean);
  const currentIssueGroupCount = Number(searchPattern
    ? countSyncActivityIssueGroupsSearchStmt.get(searchPattern)?.count
    : countSyncActivityIssueGroupsStmt.get()?.count) || 0;
  const currentIssueCount = Number(searchPattern
    ? countSyncActivityIssuesSearchStmt.get(searchPattern)?.count
    : countSyncActivityIssuesStmt.get()?.count) || 0;
  const retryableCount = Number(searchPattern
    ? countSyncActivityRetryableSearchStmt.get(searchPattern)?.count
    : countSyncActivityRetryableStmt.get()?.count) || 0;
  return { groups, total, currentIssueGroupCount, currentIssueCount, retryableCount, limit: safeLimit, offset: safeOffset };
}

export async function getSyncActivityGroupEvents({ groupKey = "", limit = 200, offset = 0, latestOnly = false } = {}) {
  const key = String(groupKey || "").trim();
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const safeOffset = safeSyncHistoryOffset(offset);
  if (!key) return { group: null, events: [], total: 0, limit: safeLimit, offset: safeOffset };
  const summary = selectSyncActivityGroupSummaryStmt.get(key);
  if (!summary) return { group: null, events: [], total: 0, limit: safeLimit, offset: safeOffset };
  const latest = selectSyncActivityLatestStmt.get(key);
  const events = (latestOnly ? selectSyncActivityLatestEventsStmt : selectSyncActivityEventsStmt)
    .all(key, safeLimit, safeOffset)
    .map(syncHistoryRow);
  return {
    group: syncActivityGroupFromRows(summary, latest),
    events,
    total: Number((latestOnly ? countSyncActivityLatestEventsStmt : countSyncActivityEventsStmt).get(key)?.count) || 0,
    limit: safeLimit,
    offset: safeOffset,
    latestOnly: Boolean(latestOnly),
  };
}

export async function getSyncHistoryById(id) {
  const row = selectSyncHistoryByIdStmt.get(id);
  return row ? syncHistoryRow(row) : null;
}

export async function getLatestSyncActivityByItemKey(key) {
  const activityItemKey = String(key || "").trim();
  if (!activityItemKey) return null;
  const row = selectSyncActivityLatestByItemStmt.get(activityItemKey);
  return row ? syncHistoryRow(row) : null;
}

export async function getSyncHistoryCount() {
  return Number(countSyncHistoryStmt.get()?.count) || 0;
}

export async function getSyncHistory(limit = 50) {
  const page = await getSyncHistoryPage({ limit, offset: 0 });
  return page.history;
}
