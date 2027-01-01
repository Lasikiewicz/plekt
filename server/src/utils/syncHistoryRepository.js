import { db, parseJson, toJson } from "../db.js";
import {
  activityGroupKeyFor, activityGroupMediaType, activityGroupTitleFromRecord,
  activityItemKeyFor,
} from "./syncActivityIdentity.js";
import { SEARCH_MATCH_SQL_FUNCTION, clipSearch, isAsciiSearch } from "./searchText.js";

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
const syncHistorySearchText = `(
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
)`;

const syncActivityTitleGroupExpression = "LOWER(COALESCE(media_type, 'unknown')) || '|title:' || LOWER(TRIM(COALESCE(title, 'Unknown media')))";
const syncActivityGroupExpression = `COALESCE(NULLIF(activity_group_key, ''), ${syncActivityTitleGroupExpression})`;
// The same test as `${syncActivityGroupExpression} = @groupKey`, written so the
// group index answers it. A stored key is used as it is, and only rows without
// one fall back to their title.
const syncActivityInGroup = `(activity_group_key = @groupKey
  OR (activity_group_key IS NULL AND ${syncActivityTitleGroupExpression} = @groupKey)
  OR (activity_group_key = '' AND ${syncActivityTitleGroupExpression} = @groupKey))`;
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
// audit trail but must not keep a resolved item looking broken. The newest id
// is one index lookup, however many events the item has. Rows without an item
// key or a time have nothing newer.
const syncActivityLatestItemExpression = `(
  sync_history.activity_item_key IS NULL OR sync_history.activity_item_key = '' OR sync_history.timestamp IS NULL
  OR sync_history.id = (
    SELECT newer.id FROM sync_history newer
    WHERE newer.activity_item_key = sync_history.activity_item_key
    ORDER BY newer.timestamp DESC, newer.id DESC LIMIT 1)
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

// Reads the log once and sums every group. The page, its filters and all the
// totals come from this one list: working each of them out with its own query
// read the whole log up to 30 times for one request.
//
// The bulk retry action only handles actual target failures. Missing library
// items are deliberately stored as skipped results, and an overall error with
// no failed target response has nothing safe for the action to retry.
const syncActivityGroupSummariesSql = (where = "") => `
  WITH events AS MATERIALIZED (
    SELECT id, timestamp, action,
      ${syncActivityGroupExpression} AS group_key,
      ${syncActivityLatestItemExpression} AS is_latest,
      ${syncActivityProblemExpression} AS is_problem,
      ${syncActivityPendingExpression} AS is_pending,
      (${syncActivityFailureTargetExpression}) AS has_failed_target
    FROM sync_history ${where}
  )
  SELECT
    group_key AS activity_group_key,
    COUNT(*) AS event_count,
    SUM(CASE WHEN is_latest THEN 1 ELSE 0 END) AS current_item_count,
    MAX(timestamp) AS last_activity,
    MAX(id) AS latest_id,
    SUM(CASE WHEN is_latest AND is_problem THEN 1 ELSE 0 END) AS problem_count,
    SUM(CASE WHEN is_latest AND is_pending THEN 1 ELSE 0 END) AS pending_count,
    SUM(CASE WHEN is_latest AND has_failed_target AND action <> 'progress' THEN 1 ELSE 0 END) AS retryable_count
  FROM events
  GROUP BY group_key
  ORDER BY last_activity DESC, latest_id DESC`;
const selectSyncActivityGroupsStmt = db.prepare(syncActivityGroupSummariesSql());
const selectSyncActivityGroupSummaryStmt = db.prepare(syncActivityGroupSummariesSql(`WHERE ${syncActivityInGroup}`));
const selectSyncActivityLatestStmt = db.prepare(`SELECT * FROM sync_history WHERE id = (
  SELECT id FROM sync_history WHERE ${syncActivityInGroup} ORDER BY timestamp DESC, id DESC LIMIT 1)`);
const syncActivityEventsSql = (filter = "") => `
  SELECT *, CASE WHEN ${syncActivityLatestItemExpression} THEN 1 ELSE 0 END AS is_latest_for_item
  FROM sync_history
  WHERE ${syncActivityInGroup} ${filter}
  ORDER BY timestamp DESC, id DESC
  LIMIT @limit OFFSET @offset`;
const selectSyncActivityEventsStmt = db.prepare(syncActivityEventsSql());
const selectSyncActivityLatestEventsStmt = db.prepare(syncActivityEventsSql(`AND ${syncActivityLatestItemExpression}`));
const selectSyncActivityLatestByItemStmt = db.prepare("SELECT * FROM sync_history WHERE activity_item_key = ? ORDER BY timestamp DESC, id DESC LIMIT 1");

const syncHistorySearchStatements = (condition) => ({
  page: db.prepare(`SELECT * FROM sync_history WHERE ${condition} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`),
  count: db.prepare(`SELECT COUNT(*) AS count FROM sync_history WHERE ${condition}`),
  groups: db.prepare(syncActivityGroupSummariesSql(`WHERE ${condition}`)),
});
const asciiSearchStmts = syncHistorySearchStatements(`LOWER${syncHistorySearchText} LIKE ? ESCAPE '\\'`);
const unicodeSearchStmts = syncHistorySearchStatements(`${SEARCH_MATCH_SQL_FUNCTION}(${syncHistorySearchText}, ?)`);

const SYNC_HISTORY_MAX_PAGE_SIZE = 200;

function safeSyncHistoryPageSize(value, fallback = 50) {
  return Math.min(Math.max(Number(value) || fallback, 1), SYNC_HISTORY_MAX_PAGE_SIZE);
}

function safeSyncHistoryOffset(value) {
  return Math.max(Math.floor(Number(value) || 0), 0);
}

// The statements and the parameter for a search, or null without one.
function syncHistorySearch(value) {
  const typed = clipSearch(String(value || "").trim());
  if (!typed) return null;
  if (!isAsciiSearch(typed)) return { stmts: unicodeSearchStmts, term: typed };
  const lowered = typed.toLowerCase();
  return { stmts: asciiSearchStmts, term: `%${lowered.replace(/[\\%_]/g, "\\$&")}%` };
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
  const query = syncHistorySearch(search);
  const total = Number(query ? query.stmts.count.get(query.term)?.count : countSyncHistoryStmt.get()?.count) || 0;
  const history = (query
    ? query.stmts.page.all(query.term, safeLimit, safeOffset)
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
  const query = syncHistorySearch(search);
  const summaries = query
    ? query.stmts.groups.all(query.term)
    : selectSyncActivityGroupsStmt.all();
  const issues = summaries.filter((summary) => summary.problem_count > 0);
  const listed = failedOnly ? issues : summaries;
  const sum = (column) => summaries.reduce((total, summary) => total + summary[column], 0);
  return {
    groups: listed.slice(safeOffset, safeOffset + safeLimit)
      .map((summary) => syncActivityGroupFromRows(summary, selectSyncActivityLatestStmt.get({ groupKey: summary.activity_group_key })))
      .filter(Boolean),
    total: listed.length,
    currentIssueGroupCount: issues.length,
    currentIssueCount: sum("problem_count"),
    retryableCount: sum("retryable_count"),
    limit: safeLimit,
    offset: safeOffset,
  };
}

export async function getSyncActivityGroupEvents({ groupKey = "", limit = 200, offset = 0, latestOnly = false } = {}) {
  const key = String(groupKey || "").trim();
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const safeOffset = safeSyncHistoryOffset(offset);
  if (!key) return { group: null, events: [], total: 0, limit: safeLimit, offset: safeOffset };
  const summary = selectSyncActivityGroupSummaryStmt.get({ groupKey: key });
  if (!summary) return { group: null, events: [], total: 0, limit: safeLimit, offset: safeOffset };
  const latest = selectSyncActivityLatestStmt.get({ groupKey: key });
  const events = (latestOnly ? selectSyncActivityLatestEventsStmt : selectSyncActivityEventsStmt)
    .all({ groupKey: key, limit: safeLimit, offset: safeOffset })
    .map(syncHistoryRow);
  return {
    group: syncActivityGroupFromRows(summary, latest),
    events,
    total: latestOnly ? summary.current_item_count : summary.event_count,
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
