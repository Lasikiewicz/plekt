import { db, getDataVersion } from "../db.js";
import { requireAdmin } from "../utils/auth.js";
import { createPerUserState } from "../utils/perUserState.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import {
  isAuthoritativeRestoreActive, loadMediaConfig, getSyncHistoryPage, getSyncActivityGroupsPage,
  getCurrentActivityWork, getSyncActivityGroupEvents,
} from "../utils/configStore.js";
import { listPlexLibraries } from "../utils/plexClient.js";
import { listEmbyLibraries } from "../utils/embyClient.js";
import { listJellyfinLibraries } from "../utils/jellyfinClient.js";
import { listAllSyncLibraries } from "../utils/syncConnectionRouting.js";
import { extractTargetStates, parseDispatchTelemetry } from "../utils/syncHistoryTelemetry.js";
import { buildUnresolvedSyncMatchReport } from "../utils/syncMatchReport.js";
import {
  dismissSyncMatchRecords, querySyncJobs, showTitleFrom, getCachedHistory,
  countTraktImportPendingDispatch,
} from "../utils/dataRepo.js";
import { activityItemKeyFor } from "../utils/syncActivityIdentity.js";
import { titleKeyPart } from "../utils/mediaRecordIdentity.js";
import { clipSearch, searchTextMatcher } from "../utils/searchText.js";
import { selectByIdStmt } from "../utils/watchHistoryStatements.js";
import { MOVIE_RETRY_TITLE_INITIAL } from "../utils/watchHistorySyncQueries.js";

const SYNC_ACTIVITY_MATCH_REPORT_TTL_MS = 3000;
const syncActivityMatchReportByUser = createPerUserState(() => ({
  cache: { expiresAt: 0, dataVersion: -1, value: null },
  promise: null,
  promiseVersion: -1,
}));

async function currentSyncActivityMatchReport() {
  const slot = syncActivityMatchReportByUser();
  const now = Date.now();
  const dataVersion = getDataVersion({ fresh: true });
  if (slot.cache.value && slot.cache.expiresAt > now && slot.cache.dataVersion === dataVersion) {
    return slot.cache.value;
  }
  // A build that began before the last write would bring a dismissed title back.
  if (slot.promise && slot.promiseVersion === dataVersion) return slot.promise;
  const promise = (async () => {
    const value = buildUnresolvedSyncMatchReport(await getCachedHistory());
    slot.cache = { expiresAt: Date.now() + SYNC_ACTIVITY_MATCH_REPORT_TTL_MS, dataVersion, value };
    return value;
  })();
  slot.promise = promise;
  slot.promiseVersion = dataVersion;
  try {
    return await promise;
  } finally {
    if (slot.promise === promise) slot.promise = null;
  }
}

function syncActivityIdentityKey(value = "") {
  const part = titleKeyPart(value);
  if (/^u\.[a-f0-9]{32}$/.test(part)) return part;
  return part.replace(/[^a-z0-9]+/g, "");
}

function syncActivityCoordinate(value, { minimum = 0 } = {}) {
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum ? number : null;
}

function syncActivityEpisodeCoordinates(entry = {}, debug = {}) {
  let season = syncActivityCoordinate(debug.season ?? debug.media?.season, { minimum: 0 });
  let episode = syncActivityCoordinate(debug.episode ?? debug.media?.episode, { minimum: 1 });
  const titleMatch = String(entry.title || "").match(/\bS(\d{1,3})E(\d{1,3})\b/i);
  if (season == null && titleMatch) season = syncActivityCoordinate(titleMatch[1], { minimum: 0 });
  if (episode == null && titleMatch) episode = syncActivityCoordinate(titleMatch[2], { minimum: 1 });
  return { season, episode };
}

const retryColumns = "id, title, show_title, tvdb_id, sync_action, updated_at, watched_at";
const selectRetryEpisodes = db.prepare(`SELECT ${retryColumns} FROM watch_history WHERE media_type = 'episode' AND season = @season AND episode = @episode
  UNION ALL SELECT ${retryColumns} FROM watch_history WHERE media_type = 'episode' AND season IS NULL AND episode = @episode AND @season = 0`);
const selectRetryMovies = db.prepare(`SELECT ${retryColumns} FROM watch_history WHERE media_type = 'movie' AND ${MOVIE_RETRY_TITLE_INITIAL} = ?
  UNION ALL SELECT ${retryColumns} FROM watch_history WHERE media_type = 'movie' AND ${MOVIE_RETRY_TITLE_INITIAL} >= char(128)`);

// Older sync-history rows may not retain watchRecordId, and their raw ids can
// be stale episode-level ids from the original webhook. Once the user fixes a
// show match, retry must read the current watch_history row for that show's
// coordinate so it sends the newly rematched series identity to Trakt.
function currentWatchRecordForSyncActivity(entry = {}, debug = {}, identity = {}) {
  const mediaType = String(entry.mediaType || "").trim().toLowerCase();
  if (!["episode", "movie"].includes(mediaType)) return null;

  const title = mediaType === "episode"
    ? String(identity.showTitle || identity.show_title || "").trim() || showTitleFrom(entry.title || "")
    : String(entry.title || "").trim();
  const titleKey = syncActivityIdentityKey(title);
  if (!titleKey) return null;

  const coordinates = mediaType === "episode" ? syncActivityEpisodeCoordinates(entry, debug) : null;
  if (mediaType === "episode" && (coordinates.season == null || coordinates.episode == null)) return null;
  // A hash's first character says nothing about the title's indexed initial.
  const rows = coordinates ? selectRetryEpisodes.all(coordinates)
    : titleKey.startsWith("u.") ? db.prepare("SELECT "+retryColumns+" FROM watch_history WHERE media_type='movie'").all()
    : selectRetryMovies.all(titleKey[0]);

  const candidates = rows.filter((row) => {
    const rowTitle = mediaType === "episode" ? showTitleFrom(row.show_title || row.title || "") : String(row.title || "").trim();
    return syncActivityIdentityKey(rowTitle) === titleKey;
  });
  if (!candidates.length) return null;

  const selectedTvdbId = String(identity.tvdbId || identity.tvdb_id || "").trim();
  const identityCandidates = selectedTvdbId
    ? candidates.filter((row) => String(row.tvdb_id || "").trim() === selectedTvdbId)
    : candidates;
  const candidatePool = identityCandidates.length ? identityCandidates : candidates;

  const action = String(entry.action || "watched").trim().toLowerCase();
  const unwatch = ["unwatched", "unplayed"].includes(action);
  const preferred = candidatePool.filter((row) => {
    const rowAction = String(row.sync_action || "watched").trim().toLowerCase();
    return unwatch ? ["unwatched", "unplayed"].includes(rowAction) : !["unwatched", "unplayed"].includes(rowAction);
  });
  const pool = preferred.length ? preferred : candidatePool;
  const rowTimestamp = (row) => {
    const numeric = Number(row.updated_at);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(String(row.updated_at || row.watched_at || ""));
    return Number.isFinite(parsed) ? parsed : Number(row.id) || 0;
  };
  const best = pool.sort((left, right) => rowTimestamp(right) - rowTimestamp(left) || Number(right.id) - Number(left.id))[0];
  return selectByIdStmt.get(best.id) || null;
}

export async function handleSyncJobs(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const jobs = await querySyncJobs({
    limit: req.query.limit || 100,
    offset: req.query.offset || 0,
    status: req.query.status || "outstanding",
  });
  return sendJson(res, { jobs }, 200, { "Cache-Control": "private, max-age=15, stale-while-revalidate=60", Vary: "Authorization" });
}

export async function handleSyncLibraries(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return sendJson(res, await listAllSyncLibraries(await loadMediaConfig(), { listPlexLibraries, listEmbyLibraries, listJellyfinLibraries }), 200, { "Cache-Control": "no-store" });
}

export function queuedWatchRecordToSyncActivity(row = {}) {
  const parsed = parseDispatchTelemetry(row);
  const timestamp = Number(row.updated_at || row.created_at) || Date.parse(String(row.watched_at || "")) || Date.now();
  const status = parsed.status || "queued";
  const details = parsed.details || "Outbound synchronization queued after the Plekt history write.";
  const ids = {
    imdb: row.imdb_id || "",
    tmdb: row.tmdb_id || "",
    tvdb: row.tvdb_id || "",
  };
  return {
    id: `queued:${row.id}`,
    timestamp,
    mediaType: row.media_type || "unknown",
    title: row.title || "Unknown media",
    source: row.source || "unknown",
    status,
    details,
    action: row.sync_action || "watched",
    activityItemKey: activityItemKeyFor({
      mediaType: row.media_type || "unknown",
      title: row.title || "Unknown media",
      source: row.source || "unknown",
      action: row.sync_action || "watched",
      rawPayloadDebug: {
        ids,
        season: row.season ?? null,
        episode: row.episode ?? null,
        mediaKey: row.media_key || "",
      },
    }),
    targetStates: extractTargetStates(parsed).map((entry) => ({
      target: entry.target,
      status: entry.status || "unknown",
      ...(entry.connectionId ? { connectionId: entry.connectionId } : {}),
      ...(entry.serverId ? { serverId: entry.serverId } : {}),
      ...(entry.serverName ? { serverName: entry.serverName } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
    })),
    rawPayloadDebug: {
      event: row.watch_provenance?.event || "",
      phase: row.watch_provenance?.phase || "",
      ids,
      season: row.season ?? null,
      episode: row.episode ?? null,
      provenance: row.watch_provenance || null,
      watchRecordId: row.id != null ? String(row.id) : "",
      mediaKey: row.media_key || "",
    },
    createdAt: Number(row.created_at || 0),
  };
}

function normalizedSyncActivityTitle(value = "") {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function queuedActivityAlreadyRecorded(row, history = []) {
  const recordId = row.id != null ? String(row.id) : "";
  const title = normalizedSyncActivityTitle(row.title);
  const mediaType = String(row.media_type || "").toLowerCase();
  const action = String(row.sync_action || "watched").toLowerCase();
  const queuedAt = Number(row.updated_at || row.created_at) || Date.parse(String(row.watched_at || "")) || 0;
  return history.some((entry) => {
    const debug = entry.rawPayloadDebug || {};
    if (recordId && String(debug.watchRecordId || debug.watch_record_id || "") === recordId) return true;
    if (mediaType !== String(entry.mediaType || "").toLowerCase()) return false;
    if (action !== String(entry.action || "watched").toLowerCase()) return false;
    if (title !== normalizedSyncActivityTitle(entry.title)) return false;
    const historyAt = Number(entry.timestamp || 0);
    return queuedAt > 0 && historyAt > 0 && Math.abs(historyAt - queuedAt) <= 15 * 60 * 1000;
  });
}

// The actual page-building logic behind GET /api/sync-history (queued
// watch_history rows merged as a prefix ahead of the durable sync_history
// store - see the comment below), factored out so a caller that isn't an
// HTTP request - the "retry all failed" background job's own discovery pass
// - can walk it directly instead of the job calling back into its own HTTP
// server. requestedLimit is not capped here the way the route handler caps
// it for response size; a background caller can ask for a much larger page.
async function getMergedSyncActivityPage({ limit = 100, page = 1, search = "" } = {}) {
  const requestedLimit = Math.max(Math.floor(Number(limit) || 100), 1);
  const requestedPage = Math.max(Math.floor(Number(page) || 1), 1);
  const cleanedSearch = clipSearch(String(search || "").trim());
  const [historyHead, queuedRows, searchedHistory] = await Promise.all([
    // Keep the queue de-duplication probe bounded. The durable page query
    // below is the only query whose size is controlled by the requested page.
    getSyncHistoryPage({ limit: 200, offset: 0 }),
    // This endpoint is deliberately fresh: most ingest paths defer their
    // derived-cache invalidation until after outbound dispatch, while the
    // Activity page should show the queue during that dispatch window.
    querySyncJobs({ limit: 500, status: "outstanding", fresh: true }),
    cleanedSearch ? getSyncHistoryPage({ limit: 1, offset: 0, search: cleanedSearch }) : Promise.resolve(null),
  ]);
  const matchesSearch = searchTextMatcher(cleanedSearch);
  const queued = queuedRows
    .filter((row) => !queuedActivityAlreadyRecorded(row, historyHead.history))
    .map(queuedWatchRecordToSyncActivity)
    .filter((entry) => {
      if (!cleanedSearch) return true;
      const source = String(entry.source || "").toLowerCase();
      const sourceLabel = source.startsWith("manual") || source.startsWith("force_sync") || source.startsWith("plembfin") ? "Plekt" : source;
      const haystack = [
        entry.mediaType,
        entry.title,
        entry.source,
        sourceLabel,
        entry.status,
        entry.details,
        entry.action,
        JSON.stringify(entry.targetStates || []),
        JSON.stringify(entry.rawPayloadDebug || {}),
      ].join(" ");
      return matchesSearch(haystack);
    })
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0) || String(b.id).localeCompare(String(a.id)));

  // Pending queue entries are treated as a short-lived prefix of the feed.
  // This keeps them visible without changing the offsets of the durable rows
  // every time a dispatch finishes. The durable store remains the source for
  // every subsequent page.
  const total = (searchedHistory?.total ?? historyHead.total) + queued.length;
  const totalPages = Math.max(1, Math.ceil(total / requestedLimit));
  const resolvedPage = Math.min(requestedPage, totalPages);
  const pageOffset = (resolvedPage - 1) * requestedLimit;
  const queuedStart = Math.min(pageOffset, queued.length);
  const queuedPage = queued.slice(queuedStart, queuedStart + requestedLimit);
  const storedOffset = Math.max(0, pageOffset - queued.length);
  const storedLimit = Math.max(0, requestedLimit - queuedPage.length);
  const storedPage = storedLimit
    ? await getSyncHistoryPage({ limit: storedLimit, offset: storedOffset, search: cleanedSearch })
    : { history: [] };
  const merged = [...queuedPage, ...storedPage.history];
  const from = total ? pageOffset + 1 : 0;
  const to = total ? Math.min(pageOffset + merged.length, total) : 0;

  // A stable, whole-backlog figure for a large Trakt import's outbound
  // propagation - see countTraktImportPendingDispatch in dataRepo.js for why
  // this exists alongside the live per-burst "Sync - X of Y" indicator.
  const traktDispatchProgress = countTraktImportPendingDispatch();

  return {
    history: merged,
    pagination: {
      page: resolvedPage,
      limit: requestedLimit,
      total,
      totalPages,
      from,
      to,
      hasPrevious: resolvedPage > 1,
      hasNext: resolvedPage < totalPages,
    },
    ...(traktDispatchProgress.pending > 0 ? { traktDispatchProgress } : {}),
  };
}

export async function handleSyncHistory(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const requestedLimit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
  const requestedPage = Math.max(Math.floor(Number(req.query.page) || 1), 1);
  const search = clipSearch(String(req.query.search || "").trim());
  const body = await getMergedSyncActivityPage({ limit: requestedLimit, page: requestedPage, search });
  return sendJson(res, body, 200, { "Cache-Control": "private, max-age=15, stale-while-revalidate=60", Vary: "Authorization" });
}

// Stable, user-facing view of the audit trail. The legacy /api/sync-history
// endpoint remains event-shaped for retry tooling and compatibility; this
// endpoint groups events before pagination so a busy movie cannot consume a
// page by itself.
export async function handleSyncActivity(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
  const page = Math.max(Math.floor(Number(req.query.page) || 1), 1);
  const search = clipSearch(String(req.query.search || "").trim());
  const failedOnly = ["1", "true", "failed"].includes(String(req.query.failedOnly || "").trim().toLowerCase());
  const offset = (page - 1) * limit;
  const result = await getSyncActivityGroupsPage({ limit, offset, search, failedOnly });
  const matchReport = await currentSyncActivityMatchReport();
  const totalPages = Math.max(1, Math.ceil(result.total / result.limit));
  const resolvedPage = Math.min(page, totalPages);
  // A new event can move a group onto page one between requests. Re-read the
  // requested page when the supplied page was beyond the current end so the
  // response never advertises an empty page that cannot exist.
  const resolved = resolvedPage === page
    ? result
    : await getSyncActivityGroupsPage({ limit, offset: (resolvedPage - 1) * limit, search, failedOnly });
  const from = resolved.total ? (resolvedPage - 1) * limit + 1 : 0;
  const to = resolved.total ? Math.min(from + resolved.groups.length - 1, resolved.total) : 0;
  const traktDispatchProgress = countTraktImportPendingDispatch();
  return sendJson(res, {
    groups: resolved.groups,
    ...(req.query.work === "1" ? { work: getCurrentActivityWork() } : {}),
    failedOnly,
    currentIssueGroupCount: Number(resolved.currentIssueGroupCount) || 0,
    currentIssueCount: Number(resolved.currentIssueCount) || 0,
    retryableCount: Number(resolved.retryableCount) || 0,
    matchReport,
    pagination: {
      page: resolvedPage,
      limit: resolved.limit,
      total: resolved.total,
      totalPages,
      from,
      to,
      hasPrevious: resolvedPage > 1,
      hasNext: resolvedPage < totalPages,
    },
    ...(traktDispatchProgress.pending > 0 ? { traktDispatchProgress } : {}),
  }, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" });
}

export async function handleDismissSyncMatch(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; Sync Activity changes are paused until it completes." }, 409);
  }

  const body = await readJson(req);
  const ids = Array.isArray(body.ids)
    ? body.ids.map((value) => String(value || "").trim()).filter(Boolean)
    : String(body.id || "").trim() ? [String(body.id).trim()] : [];
  if (!ids.length) return sendJson(res, { error: "id or ids is required" }, 400);
  if (ids.length > 500) return sendJson(res, { error: "Batch size must be 500 records or fewer" }, 413);

  let results;
  try {
    results = (await dismissSyncMatchRecords(ids)).map(({ ok, ...result }) => (
      ok ? { status: "removed", ...result } : { ...result, status: "error", code: 404 }
    ));
  } catch (error) {
    console.error("Remove sync match issue failed", error);
    results = ids.map((id) => ({ id, status: "error", error: "Could not remove match issue", code: 500 }));
  }
  const failed = results.filter((result) => result.status === "error").length;
  const dismissed = results.length - failed;

  if (ids.length === 1) {
    const only = results[0];
    if (only.status === "error") return sendJson(res, { ok: false, error: only.error }, only.code || 500);
    return sendJson(res, { ok: true, ...only });
  }
  return sendJson(res, { ok: true, dismissed, failed, results });
}

export async function handleSyncActivityGroup(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const groupKey = String(req.query.key || "").trim();
  if (!groupKey) return sendJson(res, { error: "Activity group key is required" }, 400);
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const page = Math.max(Math.floor(Number(req.query.page) || 1), 1);
  const latestOnly = ["1", "true", "latest"].includes(String(req.query.latest || req.query.latestOnly || "").trim().toLowerCase());
  const result = await getSyncActivityGroupEvents({ groupKey, limit, offset: (page - 1) * limit, latestOnly });
  if (!result.group) return sendJson(res, { error: "Sync activity group not found" }, 404);
  const totalPages = Math.max(1, Math.ceil(result.total / result.limit));
  const resolvedPage = Math.min(page, totalPages);
  const resolved = resolvedPage === page
    ? result
    : await getSyncActivityGroupEvents({ groupKey, limit, offset: (resolvedPage - 1) * limit, latestOnly });
  return sendJson(res, {
    group: resolved.group,
    events: resolved.events,
    latestOnly: resolved.latestOnly,
    pagination: {
      page: resolvedPage,
      limit: resolved.limit,
      total: resolved.total,
      totalPages,
      from: resolved.total ? (resolvedPage - 1) * limit + 1 : 0,
      to: resolved.total ? Math.min(resolvedPage * limit, resolved.total) : 0,
      hasPrevious: resolvedPage > 1,
      hasNext: resolvedPage < totalPages,
    },
  }, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" });
}

export { currentWatchRecordForSyncActivity, getMergedSyncActivityPage };
