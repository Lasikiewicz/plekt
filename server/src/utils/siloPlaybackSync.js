// Windowed, overlapping, resumable REST catch-up for Silo finalized playback
// sessions (/api/v2/admin/playback-history). Enforces per-(connection, server,
// profile) scoping, fail-closed library monitoring, replaced-session collapse,
// Decision #31 unwatch precedence, same-event dedup, partial-play resume
// authority, and 401/403 reauthentication.
import { db } from "../db.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { excludeConnections, listEffectiveServerConnections } from "./connectionConfig.js";
import {
  SAME_EVENT_WINDOW_MS, deletePlaybackProgress, deletePlaybackProgressSync, getPlaybackProgressForMedia,
  findWatchedByAnyMediaKeySync, getPlaystateForMedia, getPlaystateForMediaSync, insertWatchRecordSync,
  invalidateHistoryDerivedCaches, isDeletedWatchSuppressed, prefetchWatchRecordAssets,
  mediaKeyFor, mediaToPlaybackProgressRecord, mediaToWatchRecord, updatePlaybackProgressTelemetry,
  setPlaystateForMediaIdentitySync, supersedeUnwatchedTransitionsForRecordSync, updateWatchTelemetry, upsertPlaybackProgress,
} from "./dataRepo.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { createPerUserState } from "./perUserState.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { resumePositionUnchanged } from "./resumeAuthority.js"; import { rewatchResumeBlockReason, rewatchResumeBlocksStored } from "./rewatchResume.js";
import { fetchSiloUserLibraries } from "./siloClient.js";
import { fetchSiloAdminPlaybackHistory, fetchSiloCatalogItemDetail } from "./siloSyncClient.js";
import {
  clearSiloPlaybackCheckpointCursor, getSiloPlaybackCheckpoint, getSiloPlaybackReceipt,
  getSiloStateObservation, listSiloPlaybackReceiptsForItem, upsertSiloPlaybackCheckpoint,
  upsertSiloPlaybackReceipt, upsertSiloStateObservation,
} from "./siloSyncRepo.js";
import { canSourceSendState } from "./syncConnectionRouting.js";
import { buildProgressTelemetry, buildTelemetry, recordSyncHistory, telemetryByConnection } from "./syncHistoryTelemetry.js";
import { withPendingDispatchHeld } from "./pendingDispatchGuard.js";
import { syncMediaPlaystate, syncMediaProgress, shouldSyncResumeProgress } from "./syncOrchestrator.js";
import { tryNewestWinsPartial } from "./resumeNewestWinsDeps.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { guardPlaybackProgressAgainstDismissal, runSerializedForUpNextItem } from "./upNextRemovalPropagation.js";
import { tryRewatchCompletion } from "./rewatchCompletion.js";
import { keepOrderProvenance, resolveOrderMediaForPolling } from "./episodeOrderWatch.js";
import { resolveOrderProgress } from "./episodeOrderProgress.js";

export const SILO_PLAYBACK_OVERLAP_MS = 10 * 60 * 1000;
export const SILO_PLAYBACK_INITIAL_LOOKBACK_MS = 15 * 60 * 1000;
export const SILO_PLAYBACK_PAGE_LIMIT = 100;
export const SILO_PLAYBACK_MAX_PAGES = 50;
export const SILO_REPLACED_CHAIN_WINDOW_MS = 5 * 60 * 1000;

const cleanString = (value = "") => String(value ?? "").trim();
const pad2 = (value) => String(Math.max(0, Math.trunc(Number(value) || 0))).padStart(2, "0");
const getPlaybackPulls = createPerUserState(() => new Map());

function cleanNonNegativeInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function cleanPositiveNumber(value) {
  if (value === null || value === undefined || value === "") return 0;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value > 100_000_000_000 ? value : Math.round(value * 1000)) : 0;
  const raw = cleanString(value);
  if (!raw) return 0;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? (num > 100_000_000_000 ? num : Math.round(num * 1000)) : 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const toIsoString = (value) => { const ms = parseTimestampMs(value); return ms > 0 ? new Date(ms).toISOString() : ""; };

function maxIso(...values) {
  let bestMs = 0;
  for (const val of values) {
    const ms = parseTimestampMs(val);
    if (ms > bestMs) bestMs = ms;
  }
  return bestMs > 0 ? new Date(bestMs).toISOString() : "";
}

function normalizeProviderId(kind, value) {
  const raw = cleanString(value);
  if (!raw) return "";
  if (kind === "imdb") {
    const cleaned = raw.replace(/^imdb:\/\//i, "").toLowerCase();
    return cleaned.match(/tt\d+/)?.[0] || cleaned;
  }
  return kind === "tmdb" ? raw.replace(/^tmdb:\/\//i, "") : (kind === "tvdb" ? raw.replace(/^tvdb:\/\//i, "") : raw);
}

function extractFlatProviderIds(obj = {}, { seriesOnly = false } = {}) {
  if (!obj || typeof obj !== "object") return { imdb: "", tmdb: "", tvdb: "" };
  if (seriesOnly) {
    return {
      imdb: normalizeProviderId("imdb", obj.series_imdb_id ?? obj.seriesImdbId ?? ""),
      tmdb: normalizeProviderId("tmdb", obj.series_tmdb_id ?? obj.seriesTmdbId ?? ""),
      tvdb: normalizeProviderId("tvdb", obj.series_tvdb_id ?? obj.seriesTvdbId ?? ""),
    };
  }
  const nested = (obj.provider_ids && typeof obj.provider_ids === "object")
    ? obj.provider_ids : ((obj.providerIds && typeof obj.providerIds === "object") ? obj.providerIds : {});
  return {
    imdb: normalizeProviderId("imdb", obj.imdb_id ?? obj.imdbId ?? obj.imdb ?? nested.imdb ?? nested.Imdb ?? ""),
    tmdb: normalizeProviderId("tmdb", obj.tmdb_id ?? obj.tmdbId ?? obj.tmdb ?? nested.tmdb ?? nested.Tmdb ?? ""),
    tvdb: normalizeProviderId("tvdb", obj.tvdb_id ?? obj.tvdbId ?? obj.tvdb ?? nested.tvdb ?? nested.Tvdb ?? ""),
  };
}

function normalizeSiloMediaType(rawType = "") {
  const value = cleanString(rawType).toLowerCase();
  if (value === "movie" || value === "film") return "movie";
  if (value === "episode" || value === "tv_episode" || value === "show_episode") return "episode";
  return "";
}

function isSiloAuthError(error) {
  const status = Number(error?.status || 0);
  const code = cleanString(error?.code).toUpperCase();
  return status === 401 || status === 403 || code === "SILO_UNAUTHORIZED" || code === "SILO_FORBIDDEN";
}

function effectiveConfigWithConnection(config, connection) {
  const base = config && typeof config === "object" ? config : {};
  const connId = cleanString(connection?.connectionId || connection?.id);
  if (!connId || base.connections?.[connId]) return base;
  return { ...base, connections: { ...(base.connections || {}), [connId]: { provider: "silo", ...connection, connectionId: connId } } };
}

function resolveConnectionIdentity(connection = {}) {
  const profileApiKey = cleanString(connection?.apiKey || connection?.credential);
  return {
    connectionId: cleanString(connection?.connectionId || connection?.id),
    serverId: cleanString(connection?.serverId || connection?.siloServerId),
    profileId: cleanString(connection?.profileId || connection?.remoteUserId || connection?.userId),
    profileName: cleanString(connection?.profileName || connection?.remoteUsername || connection?.username),
    accountId: cleanString(connection?.accountId),
    baseUrl: cleanString(connection?.baseUrl).replace(/\/+$/, ""),
    profileApiKey,
    monitoringApiKey: cleanString(
      connection?.monitoringApiKey || connection?.serverCredential || (connection?.monitoringViaPrimaryKey ? profileApiKey : ""),
    ),
  };
}

export function resolveSiloConnectionSelectedLibraries(connection = {}, config = {}, options = {}) {
  let selectedIds = [];
  if (Array.isArray(options.selectedLibraryIds)) {
    selectedIds = options.selectedLibraryIds.map(cleanString).filter(Boolean);
  } else {
    const connId = cleanString(connection?.connectionId || connection?.id);
    const connSelection = connId ? getProviderLibrarySelection(effectiveConfigWithConnection(config, connection), connId) : null;
    if (connSelection?.provider === "silo") {
      if (!connSelection.serverMismatch) {
        selectedIds = connSelection.selectedIds.length > 0 || connSelection.updatedAt > 0
          ? connSelection.selectedIds
          : (Array.isArray(connection?.monitoredLibraryIds) ? connection.monitoredLibraryIds.map(cleanString).filter(Boolean) : []);
      }
    } else if (Array.isArray(connection?.monitoredLibraryIds)) {
      selectedIds = connection.monitoredLibraryIds.map(cleanString).filter(Boolean);
    } else if (Array.isArray(connection?.libraryMonitoring?.selectedIds)) {
      const connServerId = cleanString(connection?.serverId || connection?.siloServerId);
      const monServerId = cleanString(connection?.libraryMonitoring?.serverId);
      selectedIds = monServerId && connServerId && monServerId !== connServerId
        ? []
        : connection.libraryMonitoring.selectedIds.map(cleanString).filter(Boolean);
    }
  }
  const deduped = [...new Set(selectedIds)];
  const rawAllowed = Array.isArray(options.allowedLibraryIds)
    ? options.allowedLibraryIds : (Array.isArray(connection?.allowedLibraryIds) ? connection.allowedLibraryIds : []);
  const allowedSet = new Set(rawAllowed.map(cleanString).filter(Boolean));
  if (connection.libraryRestrictionsEnabled && allowedSet.size === 0) return [];
  return allowedSet.size > 0 ? deduped.filter((id) => allowedSet.has(id)) : deduped;
}

function normalizePlaybackRow(raw = {}) {
  const endedAt = toIsoString(raw?.ended_at ?? raw?.endedAt);
  const isJellyfinClient = Boolean(raw?.is_jellyfin_client ?? raw?.isJellyfinClient);
  const rawCompat = raw?.compat_origin ?? raw?.compatOrigin;
  const compatOrigin = rawCompat === undefined || rawCompat === null ? null : Boolean(rawCompat);
  return {
    raw,
    sessionId: cleanString(raw?.session_id ?? raw?.sessionId ?? raw?.id),
    profileId: cleanString(raw?.profile_id ?? raw?.profileId),
    userId: cleanString(raw?.user_id ?? raw?.userId),
    mediaItemId: cleanString(raw?.media_item_id ?? raw?.mediaItemId ?? raw?.content_id ?? raw?.contentId ?? raw?.item_id),
    mediaType: normalizeSiloMediaType(raw?.media_type ?? raw?.mediaType ?? raw?.type),
    libraryId: cleanString(raw?.library_id ?? raw?.libraryId),
    completed: raw?.completed === true,
    endReason: cleanString(raw?.end_reason ?? raw?.endReason).toLowerCase(),
    startedAt: toIsoString(raw?.started_at ?? raw?.startedAt),
    endedAt,
    endedAtMs: parseTimestampMs(endedAt),
    playedSeconds: cleanPositiveNumber(raw?.played_seconds ?? raw?.playedSeconds),
    endPositionSeconds: cleanPositiveNumber(raw?.end_position_seconds ?? raw?.endPositionSeconds ?? raw?.position_seconds ?? raw?.positionSeconds),
    durationSeconds: cleanPositiveNumber(raw?.duration_seconds ?? raw?.durationSeconds),
    isJellyfinClient,
    compatOrigin,
    isCompatClient: Boolean(isJellyfinClient || compatOrigin),
    clientName: cleanString(raw?.client_name ?? raw?.clientName ?? raw?.client),
    clientVersion: cleanString(raw?.client_version ?? raw?.clientVersion),
    deviceName: cleanString(raw?.device_name ?? raw?.deviceName ?? raw?.device),
    deviceId: cleanString(raw?.device_id ?? raw?.deviceId),
  };
}

function receiptBaseFields(identity, row) {
  return {
    connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
    sessionId: row.sessionId, mediaItemId: row.mediaItemId || null, mediaType: row.mediaType || null,
    libraryId: row.libraryId || null, completed: row.completed, endReason: row.endReason || null,
    startedAt: row.startedAt || null, endedAt: row.endedAt || null,
    playedSeconds: row.playedSeconds || null, endPositionSeconds: row.endPositionSeconds || null,
    durationSeconds: row.durationSeconds || null, compatOrigin: row.compatOrigin, isJellyfinClient: row.isJellyfinClient,
  };
}

function buildSiloPlaybackProvenance(media, row) {
  const noteParts = ["Silo playback session"];
  if (row.isCompatClient) noteParts.push("compat client");
  if (row.endReason) noteParts.push(`end_reason=${row.endReason}`);
  const percentComplete = row.durationSeconds > 0
    ? Math.min(100, Math.round((row.endPositionSeconds / row.durationSeconds) * 1000) / 10)
    : (row.completed ? 100 : undefined);
  return buildWatchProvenance(
    {
      source: "silo", event: row.completed ? "playback.complete" : "playback.stop",
      phase: row.completed ? "completed" : "stopped", itemId: row.mediaItemId, sessionId: row.sessionId,
      user: media.user, device: row.deviceName, deviceId: row.deviceId, client: row.clientName, clientVersion: row.clientVersion,
    },
    { ingestPath: "live_session", confidence: "exact", sourceTimestamp: row.endedAt, percentComplete, note: noteParts.join(" · ") },
  );
}

async function fetchCachedCatalogItem({ cache, cacheKey, baseUrl, apiKey, profileId, contentId, fetchItemDetail, fetchImpl, timeoutMs }) {
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const res = await fetchItemDetail({ baseUrl, apiKey, profileId, contentId, fetchImpl, timeoutMs });
  const value = res?.notFound || !res?.item ? null : res.item;
  cache.set(cacheKey, value);
  return value;
}

export async function resolveSiloPlaybackMedia(rowInput, connection = {}, options = {}) {
  const row = rowInput?.raw ? rowInput : normalizePlaybackRow(rowInput);
  if (!row.mediaItemId) return { status: "unresolved", reason: "missing_media_item_id" };
  const identity = resolveConnectionIdentity(connection);
  const catalogApiKey = identity.profileApiKey || identity.monitoringApiKey;
  if (!catalogApiKey || !identity.baseUrl) return { status: "unresolved", reason: "missing_catalog_credentials" };

  const cache = options.catalogCache instanceof Map ? options.catalogCache : new Map();
  const fetchItemDetail = typeof options.fetchCatalogItemDetail === "function" ? options.fetchCatalogItemDetail : fetchSiloCatalogItemDetail;
  const item = await fetchCachedCatalogItem({
    cache, cacheKey: `item:${row.mediaItemId}`, baseUrl: identity.baseUrl, apiKey: catalogApiKey,
    profileId: identity.profileId, contentId: row.mediaItemId, fetchItemDetail, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
  });
  if (!item) return { status: "unresolved", reason: "catalog_item_not_found" };

  const itemLibraryId = cleanString(item?.library_id ?? item?.libraryId);
  const effectiveLibraryId = row.libraryId || itemLibraryId;
  if (options.selectedLibrarySet instanceof Set && itemLibraryId && !options.selectedLibrarySet.has(itemLibraryId)) {
    return { status: "ignored_unscoped_library", libraryId: itemLibraryId };
  }

  const mediaType = normalizeSiloMediaType(item?.type ?? item?.kind ?? item?.media_type ?? row.mediaType);
  if (!mediaType) return { status: "unresolved", reason: "unsupported_media_type" };

  const seriesId = mediaType === "episode" ? cleanString(item?.series_id ?? item?.seriesId ?? row.raw?.series_id ?? row.raw?.seriesId) : "";
  let series = null;
  if (mediaType === "episode" && seriesId) {
    const inlineIds = extractFlatProviderIds(item, { seriesOnly: true });
    const inlineTitle = cleanString(item?.series_title ?? item?.seriesTitle ?? row.raw?.series_title);
    if (!(inlineTitle && (inlineIds.tvdb || inlineIds.tmdb || inlineIds.imdb))) {
      series = await fetchCachedCatalogItem({
        cache, cacheKey: `series:${seriesId}`, baseUrl: identity.baseUrl, apiKey: catalogApiKey,
        profileId: identity.profileId, contentId: seriesId, fetchItemDetail, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
      });
    }
  }

  let season = null;
  let episode = null;
  if (mediaType === "episode") {
    const isSpecials = Boolean(item?.is_specials ?? item?.isSpecials ?? row.raw?.is_specials ?? row.raw?.isSpecials);
    season = cleanNonNegativeInt(item?.season_number ?? item?.seasonNumber ?? item?.season ?? row.raw?.season_number ?? row.raw?.season);
    if (season === null && isSpecials) season = 0;
    episode = cleanNonNegativeInt(item?.episode_number ?? item?.episodeNumber ?? item?.episode ?? row.raw?.episode_number ?? row.raw?.episode);
    if (season === null || episode === null) return { status: "unresolved", reason: "missing_episode_coordinates" };
  }

  let ids;
  if (mediaType === "episode") {
    const fromSeries = extractFlatProviderIds(series || {});
    const fromInline = extractFlatProviderIds(item, { seriesOnly: true });
    ids = {
      imdb: fromSeries.imdb || fromInline.imdb,
      tmdb: fromSeries.tmdb || fromInline.tmdb,
      tvdb: fromSeries.tvdb || fromInline.tvdb,
    };
  } else {
    ids = extractFlatProviderIds(item);
  }

  const rawItemTitle = cleanString(item?.title ?? item?.name ?? row.raw?.title);
  const showTitle = mediaType === "episode" ? cleanString(series?.title ?? series?.name ?? item?.series_title ?? item?.seriesTitle ?? row.raw?.series_title) : "";
  const fullTitle = mediaType === "episode" ? (showTitle ? `${showTitle} - S${pad2(season)}E${pad2(episode)}` : "") : rawItemTitle;
  if (!fullTitle) return { status: "unresolved", reason: "missing_title" };

  const yearRaw = Number(item?.year ?? series?.year ?? row.raw?.year);
  const year = Number.isInteger(yearRaw) && yearRaw > 0 ? yearRaw : null;
  const durationSeconds = row.durationSeconds || cleanPositiveNumber(item?.duration_seconds ?? item?.durationSeconds);
  const positionMs = row.endPositionSeconds > 0 ? Math.round(row.endPositionSeconds * 1000) : 0;
  const durationMs = durationSeconds > 0 ? Math.round(durationSeconds * 1000) : 0;
  const progress = durationSeconds > 0 ? Math.min(100, Math.max(0, (row.endPositionSeconds / durationSeconds) * 100)) : (row.completed ? 100 : 0);
  const compactIds = { ...(ids.imdb ? { imdb: ids.imdb } : {}), ...(ids.tmdb ? { tmdb: ids.tmdb } : {}), ...(ids.tvdb ? { tvdb: ids.tvdb } : {}) };

  let media = {
    type: mediaType, mediaType, title: fullTitle,
    ...(mediaType === "episode" ? { showTitle, show_title: showTitle, episodeTitle: rawItemTitle, episode_title: rawItemTitle, season, episode } : {}),
    ...(year ? { year } : {}),
    ids: compactIds,
    ...(compactIds.imdb ? { imdb_id: compactIds.imdb } : {}),
    ...(compactIds.tmdb ? { tmdb_id: compactIds.tmdb } : {}),
    ...(compactIds.tvdb ? { tvdb_id: compactIds.tvdb } : {}),
    source: "silo", connectionId: identity.connectionId, sourceConnectionId: identity.connectionId,
    serverId: identity.serverId, sourceServerId: identity.serverId, itemId: row.mediaItemId,
    sessionId: row.sessionId, libraryId: effectiveLibraryId, ...(seriesId ? { seriesId } : {}),
    user: identity.profileName || identity.profileId, device: row.deviceName, deviceId: row.deviceId,
    client: row.clientName, clientName: row.clientName, clientVersion: row.clientVersion,
    durationSeconds, durationMs, positionMs, offsetMs: positionMs, progress,
    updatedAt: row.endedAtMs, playedAt: row.endedAt,
    event: row.completed ? "playback.complete" : "playback.stop", phase: row.completed ? "completed" : "stopped", isValid: true,
  };
  media = attachNativeProviderItemId(media, "silo", row.mediaItemId, { connectionId: identity.connectionId, serverId: identity.serverId });
  return { status: "resolved", media, libraryId: effectiveLibraryId, durationSeconds };
}

function findReplacedChainPeer(row, pageRows, existingReceipts, chainWindowMs) {
  if (!row.completed || !row.mediaItemId || !row.endedAtMs) return null;
  const within = (ms) => ms > 0 && Math.abs(ms - row.endedAtMs) <= chainWindowMs;
  if (row.endReason === "replaced") {
    const recorded = existingReceipts.find((r) => r.sessionId !== row.sessionId && r.completed && r.outcome === "recorded" && within(parseTimestampMs(r.endedAt)));
    if (recorded) return { sessionId: recorded.sessionId };
    const nonReplaced = pageRows.find((o) => o.sessionId !== row.sessionId && o.mediaItemId === row.mediaItemId && o.completed && o.endReason !== "replaced" && within(o.endedAtMs));
    if (nonReplaced) return { sessionId: nonReplaced.sessionId };
    const newerReplaced = pageRows.find((o) => o.sessionId !== row.sessionId && o.mediaItemId === row.mediaItemId && o.completed && o.endReason === "replaced" && within(o.endedAtMs) && (o.endedAtMs > row.endedAtMs || (o.endedAtMs === row.endedAtMs && o.sessionId > row.sessionId)));
    return newerReplaced ? { sessionId: newerReplaced.sessionId } : null;
  }
  const recordedReplaced = existingReceipts.find((r) => r.sessionId !== row.sessionId && r.completed && r.outcome === "recorded" && cleanString(r.endReason).toLowerCase() === "replaced" && within(parseTimestampMs(r.endedAt)));
  return recordedReplaced ? { sessionId: recordedReplaced.sessionId } : null;
}

function findSameEventWatchRow(media, endedAtMs, { sameEventWindowMs = SAME_EVENT_WINDOW_MS, database = null } = {}) {
  if (!endedAtMs) return null;
  const targetDb = database || db;
  const ids = media?.ids || {};
  const keys = [...new Set([
    mediaKeyFor(media),
    ids.imdb ? mediaKeyFor({ ...media, ids: { imdb: ids.imdb } }) : "",
    ids.tmdb ? mediaKeyFor({ ...media, ids: { tmdb: ids.tmdb } }) : "",
    ids.tvdb ? mediaKeyFor({ ...media, ids: { tvdb: ids.tvdb } }) : "",
  ].filter(Boolean))];
  const matches = new Map();
  const add = (rows) => { for (const r of Array.isArray(rows) ? rows : []) if (r?.id && !matches.has(r.id)) matches.set(r.id, r); };
  const filterSql = "AND (sync_action IS NULL OR LOWER(sync_action) NOT IN ('unwatched', 'unplayed'))";
  const fields = "id, watched_at, media_key, sync_action, source, source_connection_id, source_server_id, watch_provenance";

  if (keys.length) {
    add(targetDb.prepare(`SELECT ${fields} FROM watch_history WHERE media_key IN (${keys.map(() => "?").join(", ")}) ${filterSql}`).all(...keys));
  }
  const isEp = media.type === "episode";
  for (const [col, val] of [["imdb_id", ids.imdb], ["tmdb_id", ids.tmdb], ["tvdb_id", ids.tvdb]]) {
    if (!val) continue;
    add(isEp
      ? targetDb.prepare(`SELECT ${fields} FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ? AND ${col} = ? ${filterSql}`).all(media.season, media.episode, String(val))
      : targetDb.prepare(`SELECT ${fields} FROM watch_history WHERE media_type = 'movie' AND ${col} = ? ${filterSql}`).all(String(val)));
  }
  const anyWatched = findWatchedByAnyMediaKeySync(media);
  if (anyWatched?.id && !matches.has(anyWatched.id)) matches.set(anyWatched.id, anyWatched);

  for (const row of matches.values()) {
    let provenance = row.watch_provenance;
    if (typeof provenance === "string") {
      try { provenance = JSON.parse(provenance); } catch { provenance = null; }
    }
    if (row.source === "silo" && provenance?.session_id) {
      if (row.source_connection_id === media.sourceConnectionId && row.source_server_id === media.sourceServerId
        && provenance.session_id === media.sessionId) return row;
      continue;
    }
    if (row.sync_action === "unwatched" || row.sync_action === "unplayed") continue;
    const conflictingId = ["imdb", "tmdb", "tvdb"].some((id) =>
      row[`${id}_id`] && ids[id] && String(row[`${id}_id`]) !== String(ids[id]));
    if (conflictingId) continue;
    const rowMs = parseTimestampMs(row.watched_at);
    if (rowMs > 0 && Math.abs(rowMs - endedAtMs) <= sameEventWindowMs) return row;
  }
  return null;
}

async function markSiloConnectionReauthRequired(connectionId, error, { database = null, markReauthRequired = null } = {}) {
  if (!connectionId) return false;
  if (typeof markReauthRequired === "function") { await markReauthRequired(connectionId, error); return true; }
  try {
    const res = (database || db).prepare(
      "UPDATE media_connections SET status = 'reauth_required', updated_at = ? WHERE id = ? AND status IN ('connected', 'reauth_required', 'legacy')",
    ).run(Date.now(), connectionId);
    return Number(res?.changes || 0) > 0;
  } catch { return false; }
}

async function handlePartialPlaybackRow(ctx, row) {
  const { identity, connection, effectiveConfig, loopStore, selectedLibrarySet, catalogCache, database, isRestoreActive, dispatchProgressFn, recordSyncHistoryFn, fetchCatalogItemDetail, fetchImpl, timeoutMs, stats } = ctx;
  const baseReceipt = receiptBaseFields(identity, row);
  if (row.endReason === "replaced") {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_replaced" }, { db: database });
    stats.ignoredReplaced += 1;
    return;
  }
  if (!(row.endPositionSeconds > 0 && row.durationSeconds > 0)) {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_incomplete" }, { db: database });
    stats.ignoredIncomplete += 1;
    return;
  }
  const resolved = await resolveSiloPlaybackMedia(row, connection, { selectedLibrarySet, catalogCache, fetchCatalogItemDetail, fetchImpl, timeoutMs });
  if (resolved.status === "ignored_unscoped_library") {
    stats.ignoredUnscopedLibrary += 1;
    return;
  }
  if (resolved.status !== "resolved") {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "unresolved" }, { db: database });
    stats.unresolved += 1;
    return;
  }

  // As for a finished play below: Silo's numbers get their proof, and a refusal is tried again on a later pass.
  const media = await resolveOrderProgress(resolved.media, effectiveConfig, (message) => console.warn(`Silo playback: ${message}`));
  if (!media) { stats.unresolved += 1; return; }
  const mediaKey = mediaKeyFor(media);
  if (!shouldSyncResumeProgress(media)) {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_incomplete", mediaKey }, { db: database });
    stats.ignoredIncomplete += 1;
    return;
  }
  return runSerializedForUpNextItem(media, async () => {
    const [existingPlaystate, existingProgress] = await Promise.all([
      getPlaystateForMedia(media).catch(() => null),
      getPlaybackProgressForMedia(media).catch(() => null),
    ]);
    // Step 8 newest-wins: a counted Silo partial newer than a watched mark replaces it.
    const newestWins = await tryNewestWinsPartial({ media: { ...media, source: "silo" }, playstate: existingPlaystate, config: effectiveConfig, loopStore });
    if (newestWins.applied) {
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "partial_progress", mediaKey }, { db: database });
      stats.partialProgress += 1;
      return;
    }
    if (rewatchResumeBlockReason(media, existingPlaystate, row.endedAtMs)) {
      if (rewatchResumeBlocksStored(media, existingPlaystate, existingProgress) && !isRestoreActive()) {
        await deletePlaybackProgress({ ...media, source: "silo" }).catch(() => null);
      }
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_incomplete", mediaKey }, { db: database });
      stats.ignoredIncomplete += 1;
      return;
    }
    if (Number(existingProgress?.updated_at || 0) > row.endedAtMs) {
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_incomplete", mediaKey }, { db: database });
      stats.ignoredIncomplete += 1;
      return;
    }
    const dismissalGuard = guardPlaybackProgressAgainstDismissal(media, {
      sourceUpdatedAt: row.endedAtMs,
      hasRealProgress: true,
    });
    if (!dismissalGuard.allowed) {
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_incomplete", mediaKey }, { db: database });
      stats.ignoredIncomplete += 1;
      return;
    }
    if (isRestoreActive()) return;

    media.watchProvenance = keepOrderProvenance(media.watchProvenance, buildSiloPlaybackProvenance(media, row));
    const unchanged = Boolean(existingProgress && resumePositionUnchanged(existingProgress, media));
    const canSendProgress = canSourceSendState(effectiveConfig, { source: "silo", sourceConnectionId: identity.connectionId }, "progress");

    if (!unchanged) {
      const progressRecord = mediaToPlaybackProgressRecord({ ...media, source: "silo" }, "silo");
      await upsertPlaybackProgress({
        ...progressRecord,
        sync_dispatch_telemetry: buildProgressTelemetry(media, {
          skipped: !canSendProgress, status: canSendProgress ? "pending" : "skipped",
          details: canSendProgress ? "Resume propagation queued" : "Silo connection sync role does not allow sending resume progress",
          targetStates: [],
        }),
      });
      const existingObs = getSiloStateObservation({ connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId, contentId: row.mediaItemId }, { db: database });
      if (!existingObs?.played) {
        upsertSiloStateObservation({
          connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
          contentId: row.mediaItemId, mediaType: media.type, seriesId: media.seriesId || null,
          seasonNumber: media.type === "episode" ? media.season : null, episodeNumber: media.type === "episode" ? media.episode : null,
          libraryId: resolved.libraryId || row.libraryId || null, mediaKey, played: false,
          positionSeconds: row.endPositionSeconds, durationSeconds: resolved.durationSeconds || row.durationSeconds || null,
          progressUpdatedAt: row.endedAt, observedAt: row.endedAt, lastSource: "playback",
        }, { db: database });
      }
      if (canSendProgress && !isRestoreActive()) {
        let syncSummary;
        try { syncSummary = await dispatchProgressFn(media, effectiveConfig, loopStore); }
        catch (error) { syncSummary = { status: "error", details: String(error?.message || error || "Resume progress sync failed"), skipped: false, targetStates: [] }; }
        await updatePlaybackProgressTelemetry(progressRecord, buildProgressTelemetry(media, syncSummary)).catch(() => null);
        await recordSyncHistoryFn(media, syncSummary, "progress").catch(() => null);
      }
    }
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "partial_progress", mediaKey }, { db: database });
    stats.partialProgress += 1;
  });
}

async function handleCompletedPlaybackRow(ctx, row, pageRows) {
  const { identity, connection, effectiveConfig, loopStore, selectedLibrarySet, catalogCache, database, chainWindowMs, sameEventWindowMs, isRestoreActive, dispatchPlaystateFn, recordSyncHistoryFn, fetchCatalogItemDetail, fetchImpl, timeoutMs, prefetch, stats } = ctx;
  const baseReceipt = receiptBaseFields(identity, row);
  const existingItemReceipts = row.mediaItemId
    ? listSiloPlaybackReceiptsForItem({ connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId, mediaItemId: row.mediaItemId, limit: 50 }, { db: database })
    : [];
  const replacedPeer = findReplacedChainPeer(row, pageRows, existingItemReceipts, chainWindowMs);
  if (replacedPeer) {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_replaced", replacedBySessionId: replacedPeer.sessionId }, { db: database });
    stats.ignoredReplaced += 1;
    return false;
  }

  const resolved = await resolveSiloPlaybackMedia(row, connection, { selectedLibrarySet, catalogCache, fetchCatalogItemDetail, fetchImpl, timeoutMs });
  if (resolved.status === "ignored_unscoped_library") {
    stats.ignoredUnscopedLibrary += 1;
    return false;
  }
  if (resolved.status !== "resolved") {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "unresolved" }, { db: database });
    stats.unresolved += 1;
    return false;
  }

  let media = resolved.media;
  // A show set to a non-Aired order: Silo's aired numbers get the verified episode-order identity the
  // insert guard needs (no-op for Aired order). A refusal is logged and leaves no receipt, so a later pass retries.
  if (media.type === "episode") {
    media = await (ctx.resolveOrderMedia || resolveOrderMediaForPolling)(media, effectiveConfig, (message) => console.warn(`Silo playback: ${message}`));
    if (!media) { stats.unresolved += 1; return false; }
  }
  const mediaKey = mediaKeyFor(media);
  const watchProvenance = keepOrderProvenance(media.watchProvenance || media.watch_provenance, buildSiloPlaybackProvenance(media, row));
  media.watchProvenance = watchProvenance;
  media.watch_provenance = watchProvenance;
  media.watched_at = row.endedAt;
  const rewatch = await tryRewatchCompletion({ ...media, source: "silo" }, effectiveConfig, loopStore); // Show rewatch completion
  if (rewatch) return rewatch.inserted;

  if (isDeletedWatchSuppressed({ ...media, source: "silo", watched_at: row.endedAt, watch_provenance: watchProvenance }, row.endedAt)) {
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "suppressed", mediaKey }, { db: database });
    stats.suppressed += 1;
    return false;
  }

  const watchRecord = mediaToWatchRecord({
    ...media, source: "silo", sourceConnectionId: identity.connectionId, sourceServerId: identity.serverId,
    watched_at: row.endedAt, watchProvenance,
  }, "silo");
  const existingProgress = await getPlaybackProgressForMedia(media);
  const inserted = (database || db).transaction(() => {
    if (isRestoreActive() || getSiloPlaybackReceipt(baseReceipt, { db: database })) return null;
    const playstate = getPlaystateForMediaSync(media);
    const watchedAtMs = parseTimestampMs(playstate?.watched_at || playstate?.watchedAt);
    // Decision #31: an older finalized session cannot overwrite a later unwatch.
    if (playstate?.state === "unwatched" && row.endedAtMs <= Math.max(watchedAtMs, Number(playstate.updated_at || 0))) {
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "suppressed", mediaKey }, { db: database });
      stats.suppressed += 1;
      return null;
    }
    const sameEvent = findSameEventWatchRow(media, row.endedAtMs, { sameEventWindowMs, database });
    if (sameEvent) {
      upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "ignored_duplicate", watchHistoryId: sameEvent.id, mediaKey }, { db: database });
      stats.ignoredDuplicate += 1;
      return null;
    }
    const result = insertWatchRecordSync(watchRecord, { watchlistConfig: effectiveConfig });
    if (playstate?.state !== "watched" || watchedAtMs <= row.endedAtMs) {
      supersedeUnwatchedTransitionsForRecordSync({ ...result.record, id: result.id });
      setPlaystateForMediaIdentitySync(media, "watched", result.record.watched_at);
    }
    if (existingProgress && Number(existingProgress.updated_at || 0) <= row.endedAtMs) deletePlaybackProgressSync(media);
    const observationScope = { ...baseReceipt, contentId: row.mediaItemId };
    const prior = getSiloStateObservation(observationScope, { db: database });
    if (parseTimestampMs(prior?.observedAt) <= row.endedAtMs) {
      upsertSiloStateObservation({
        ...observationScope, mediaType: media.type, seriesId: media.seriesId || null,
        seasonNumber: media.type === "episode" ? media.season : null, episodeNumber: media.type === "episode" ? media.episode : null,
        libraryId: resolved.libraryId || row.libraryId || null, mediaKey, played: true, positionSeconds: 0,
        durationSeconds: resolved.durationSeconds || row.durationSeconds || null,
        observedAt: row.endedAt, confirmedPlayedAt: row.endedAt, lastSource: "playback",
      }, { db: database });
    }
    upsertSiloPlaybackReceipt({ ...baseReceipt, outcome: "recorded", watchHistoryId: result.id, mediaKey }, { db: database });
    return result;
  })();
  if (!inserted) return false;
  if (prefetch) void prefetchWatchRecordAssets(inserted);

  const canSendWatched = canSourceSendState(effectiveConfig, { source: "silo", sourceConnectionId: identity.connectionId }, "watched");
  if (canSendWatched && !isRestoreActive()) {
    let syncSummary;
    const shouldDefer = () => isRestoreActive() || getPlaystateForMediaSync(media)?.state === "unwatched";
    await withPendingDispatchHeld(inserted.id, async () => {
      try { syncSummary = await dispatchPlaystateFn({ ...media, watchRecordId: inserted.id }, effectiveConfig, loopStore, { shouldDefer }); }
      catch (error) { syncSummary = { status: "error", details: String(error?.message || error || "Outbound sync failed"), skipped: false, targetStates: [] }; }
      const telemetry = buildTelemetry({ ...media, source: "silo" }, syncSummary);
      await updateWatchTelemetry(inserted.id, telemetryByConnection(telemetry, syncSummary?.targetStates), { skipInvalidate: true });
    });
    await recordSyncHistoryFn({ ...media, source: "silo", watchRecordId: inserted.id }, syncSummary, "watched").catch(() => null);
  } else {
    const settled = buildTelemetry({ ...media, source: "silo" }, { skipped: true, status: "settled", details: "Silo connection sync role does not allow sending watched state", targetStates: [] });
    await updateWatchTelemetry(inserted.id, settled, { skipInvalidate: true });
  }

  stats.recorded += 1;
  return true;
}

export function syncSiloPlaybackHistoryForConnection(connection, config = {}, loopStore = null, options = {}) {
  const { connectionId, serverId, profileId } = resolveConnectionIdentity(connection);
  const key = JSON.stringify([connectionId, serverId, profileId]);
  const pulls = getPlaybackPulls();
  if (!pulls.has(key)) {
    const pull = pullSiloPlaybackHistory(connection, config, loopStore, options).finally(() => pulls.delete(key));
    pulls.set(key, pull);
  }
  return pulls.get(key);
}

async function pullSiloPlaybackHistory(connection, config, loopStore, options) {
  const identity = resolveConnectionIdentity(connection);
  const baseMeta = { connectionId: identity.connectionId, serverId: identity.serverId, profileId: identity.profileId };
  if (connection?.disabled || connection?.status === "disabled") return { ok: true, skipped: true, reason: "disabled", ...baseMeta };
  if (!identity.monitoringApiKey || !identity.baseUrl || !identity.profileId) return { ok: true, skipped: true, reason: "no_monitoring_key", ...baseMeta };
  if (!identity.connectionId || !identity.serverId || !identity.accountId) return { ok: true, skipped: true, reason: "missing_connection_identity", ...baseMeta };
  if (!identity.profileApiKey) return { ok: true, skipped: true, reason: "no_profile_key", ...baseMeta };

  const isRestoreActive = typeof options.isRestoreActive === "function" ? options.isRestoreActive : isAuthoritativeRestoreActive;
  if (isRestoreActive()) return { ok: true, skipped: true, reason: "restore_active", ...baseMeta };

  const selectedLibraryIds = resolveSiloConnectionSelectedLibraries(connection, config, options);
  if (selectedLibraryIds.length === 0) return { ok: true, skipped: true, reason: "no_monitored_libraries", ...baseMeta };
  const selectedLibrarySet = new Set(selectedLibraryIds);
  const effectiveConfig = effectiveConfigWithConnection(config, connection);

  const database = options.db || null;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const overlapMs = Math.max(0, Number.isFinite(Number(options.overlapMs)) ? Number(options.overlapMs) : SILO_PLAYBACK_OVERLAP_MS);
  const initialLookbackMs = Math.max(0, Number.isFinite(Number(options.initialLookbackMs)) ? Number(options.initialLookbackMs) : SILO_PLAYBACK_INITIAL_LOOKBACK_MS);
  const pageLimit = Math.max(1, Math.min(200, Math.trunc(Number(options.pageLimit) || SILO_PLAYBACK_PAGE_LIMIT)));
  const maxPages = Math.max(1, Math.trunc(Number(options.maxPages) || SILO_PLAYBACK_MAX_PAGES));
  const chainWindowMs = Math.max(0, Number.isFinite(Number(options.replacedChainWindowMs)) ? Number(options.replacedChainWindowMs) : SILO_REPLACED_CHAIN_WINDOW_MS);
  const sameEventWindowMs = Math.max(0, Number.isFinite(Number(options.sameEventWindowMs)) ? Number(options.sameEventWindowMs) : SAME_EVENT_WINDOW_MS);

  const fetchPlaybackHistory = typeof options.fetchPlaybackHistory === "function" ? options.fetchPlaybackHistory : fetchSiloAdminPlaybackHistory;
  const fetchCatalogItemDetail = typeof options.fetchCatalogItemDetail === "function" ? options.fetchCatalogItemDetail : fetchSiloCatalogItemDetail;
  const dispatchPlaystateFn = typeof options.dispatchPlaystate === "function" ? options.dispatchPlaystate : (typeof options.syncMediaPlaystate === "function" ? options.syncMediaPlaystate : syncMediaPlaystate);
  const dispatchProgressFn = typeof options.dispatchProgress === "function" ? options.dispatchProgress : (typeof options.syncMediaProgress === "function" ? options.syncMediaProgress : syncMediaProgress);
  const recordSyncHistoryFn = typeof options.recordSyncHistory === "function" ? options.recordSyncHistory : recordSyncHistory;

  const checkpoint = getSiloPlaybackCheckpoint({ connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId }, { db: database });
  const resumed = Boolean(checkpoint?.activeWindowStart && checkpoint?.activeWindowEnd);
  const prevWatermarkMs = parseTimestampMs(checkpoint?.windowEndedAfter);
  const windowStart = resumed
    ? (checkpoint.activeWindowStart || new Date(Math.max(0, nowMs - initialLookbackMs)).toISOString())
    : (prevWatermarkMs > 0 ? new Date(Math.max(0, prevWatermarkMs - overlapMs)).toISOString() : new Date(Math.max(0, nowMs - initialLookbackMs)).toISOString());
  const windowEnd = resumed ? (checkpoint.activeWindowEnd || nowIso) : nowIso;
  let cursor = resumed ? (checkpoint.activeCursor || "") : "";

  const stats = {
    pagesFetched: 0, rowsSeen: 0, recorded: 0, partialProgress: 0, ignoredIncomplete: 0,
    ignoredReplaced: 0, ignoredUnscopedLibrary: 0, ignoredDuplicate: 0, ignoredOtherProfile: 0,
    skippedExistingReceipt: 0, unresolved: 0, suppressed: 0,
  };
  const ctx = {
    identity, connection, effectiveConfig, loopStore, selectedLibrarySet,
    catalogCache: options.catalogCache instanceof Map ? options.catalogCache : new Map(),
    database, chainWindowMs, sameEventWindowMs, isRestoreActive, dispatchPlaystateFn, dispatchProgressFn,
    recordSyncHistoryFn, fetchCatalogItemDetail, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
    prefetch: options.prefetch !== false, stats, resolveOrderMedia: options.resolveOrderMedia,
  };

  const seenCursors = new Set(cursor ? [cursor] : []);
  let maxCompletedEndedAt = checkpoint?.lastCompletedEndedAt || "";
  let dirtyHistory = false;
  let finishedWindow = false;
  let lastNextCursor = cursor;

  upsertSiloPlaybackCheckpoint({
    connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
    activeWindowStart: windowStart, activeWindowEnd: windowEnd, lastPolledAt: nowIso,
  }, { db: database });

  try {
    const libraries = await fetchSiloUserLibraries(identity.baseUrl, identity.profileApiKey, {
      profileId: identity.profileId, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
    });
    const accessible = new Set(libraries.map((library) => library.id));
    for (const selected of selectedLibrarySet) {
      if (!accessible.has(selected)) selectedLibrarySet.delete(selected);
    }
    if (selectedLibrarySet.size === 0) {
      return { ok: true, skipped: true, reason: "no_accessible_monitored_libraries", ...baseMeta, ...stats };
    }
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      if (isRestoreActive()) {
        if (dirtyHistory) await invalidateHistoryDerivedCaches("syncSiloPlaybackHistory").catch(() => null);
        return { ok: true, skipped: true, reason: "restore_active", resumed, windowStart, windowEnd, ...baseMeta, ...stats };
      }
      const page = await fetchPlaybackHistory({
        baseUrl: identity.baseUrl, monitoringApiKey: identity.monitoringApiKey, profileId: identity.profileId,
        userId: identity.accountId || "", completed: "all", endedAfter: windowStart, endedBefore: windowEnd,
        limit: pageLimit, cursor, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
      });
      stats.pagesFetched += 1;
      const rawItems = Array.isArray(page?.items) ? page.items : [];
      stats.rowsSeen += rawItems.length;

      const pageRows = rawItems
        .map(normalizePlaybackRow)
        .filter((row) => Boolean(row.sessionId))
        .filter((row) => {
          const scoped = row.profileId === identity.profileId && row.userId === identity.accountId;
          if (!scoped) stats.ignoredOtherProfile += 1;
          return scoped;
        })
        .sort((a, b) => (a.endedAtMs - b.endedAtMs) || a.sessionId.localeCompare(b.sessionId));

      for (const row of pageRows) {
        if (isRestoreActive()) return { ok: true, skipped: true, reason: "restore_active", resumed, windowStart, windowEnd, ...baseMeta, ...stats };
        if (row.endedAtMs > 0 && (row.endedAtMs < parseTimestampMs(windowStart) || row.endedAtMs >= parseTimestampMs(windowEnd))) continue;
        if (getSiloPlaybackReceipt({ connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId, sessionId: row.sessionId }, { db: database })) {
          stats.skippedExistingReceipt += 1;
          continue;
        }
        if (!row.libraryId || !selectedLibrarySet.has(row.libraryId)) {
          stats.ignoredUnscopedLibrary += 1;
          continue;
        }
        if (!row.endedAtMs) {
          upsertSiloPlaybackReceipt({ ...receiptBaseFields(identity, row), outcome: "unresolved" }, { db: database });
          stats.unresolved += 1;
          continue;
        }
        if (row.endReason === "aborted") {
          upsertSiloPlaybackReceipt({ ...receiptBaseFields(identity, row), outcome: "ignored_incomplete" }, { db: database });
          stats.ignoredIncomplete += 1;
        } else if (!row.completed) {
          await handlePartialPlaybackRow(ctx, row);
        } else if (await handleCompletedPlaybackRow(ctx, row, pageRows)) {
          dirtyHistory = true;
          maxCompletedEndedAt = maxIso(maxCompletedEndedAt, row.endedAt);
        }
      }

      const nextCursor = cleanString(page?.nextCursor);
      if (!page?.hasMore) {
        finishedWindow = true;
        lastNextCursor = "";
        break;
      }
      if (!nextCursor || seenCursors.has(nextCursor)) throw new Error("Silo returned an invalid playback continuation cursor");
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      lastNextCursor = nextCursor;
      upsertSiloPlaybackCheckpoint({
        connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
        activeCursor: nextCursor, activeWindowStart: windowStart, activeWindowEnd: windowEnd,
        ...(maxCompletedEndedAt ? { lastCompletedEndedAt: maxCompletedEndedAt } : {}),
        lastPolledAt: nowIso, lastError: null,
      }, { db: database });
    }
  } catch (error) {
    if (dirtyHistory) await invalidateHistoryDerivedCaches("syncSiloPlaybackHistory").catch(() => null);
    const errorMessage = cleanString(error?.message || String(error || "Silo playback sync failed")).slice(0, 400);
    const authError = isSiloAuthError(error);
    upsertSiloPlaybackCheckpoint({
      connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
      lastPolledAt: nowIso, lastError: errorMessage,
      ...(cursor && /(?:^|[/#])invalid_cursor$/.test(String(error?.problemType || "")) ? { activeCursor: null } : {}),
      ...(maxCompletedEndedAt ? { lastCompletedEndedAt: maxCompletedEndedAt } : {}),
    }, { db: database });
    if (authError) await markSiloConnectionReauthRequired(identity.connectionId, error, { database, markReauthRequired: options.markReauthRequired });
    return {
      ok: false, skipped: false, authError, status: Number(error?.status || 0) || (authError ? 401 : 0),
      code: cleanString(error?.code || (authError ? "SILO_UNAUTHORIZED" : "SILO_PLAYBACK_SYNC_ERROR")),
      error: errorMessage, interrupted: !authError, resumed, windowStart, windowEnd,
      activeCursor: lastNextCursor || null, ...baseMeta, ...stats,
    };
  }

  if (dirtyHistory) await invalidateHistoryDerivedCaches("syncSiloPlaybackHistory").catch(() => null);
  let updatedCheckpoint = null;
  if (finishedWindow) {
    const nextWatermark = maxIso(checkpoint?.windowEndedAfter, windowEnd);
    updatedCheckpoint = clearSiloPlaybackCheckpointCursor({
      connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId,
      windowEndedAfter: nextWatermark, ...(maxCompletedEndedAt ? { lastCompletedEndedAt: maxCompletedEndedAt } : {}),
      lastPolledAt: nowIso, lastError: null,
    }, { db: database });
  } else {
    updatedCheckpoint = getSiloPlaybackCheckpoint({ connectionId: identity.connectionId, siloServerId: identity.serverId, profileId: identity.profileId }, { db: database });
  }
  return { ok: true, skipped: false, authError: false, resumed, truncated: !finishedWindow, windowStart, windowEnd, checkpoint: updatedCheckpoint, ...baseMeta, ...stats };
}

function listCandidateSiloConnections(config = {}) {
  const byId = new Map();
  for (const conn of listEffectiveServerConnections(config, { provider: "silo", includeDisabled: false })) {
    const id = cleanString(conn?.connectionId || conn?.id);
    if (id) byId.set(id, conn);
  }
  for (const [id, entry] of Object.entries(config?.connections && typeof config.connections === "object" ? config.connections : {})) {
    if (!entry || typeof entry !== "object" || cleanString(entry.provider).toLowerCase() !== "silo" || entry.disabled || entry.status === "disabled") continue;
    const connId = cleanString(entry.connectionId || entry.id || id);
    if (connId && !byId.has(connId)) byId.set(connId, { ...entry, connectionId: connId, provider: "silo" });
  }
  return [...byId.values()];
}

export async function syncSiloPlaybackHistory(config = {}, loopStore = null, options = {}) {
  const isRestoreActive = typeof options.isRestoreActive === "function" ? options.isRestoreActive : isAuthoritativeRestoreActive;
  if (isRestoreActive()) return { ok: true, skipped: true, reason: "restore_active", results: [] };
  const connections = Array.isArray(options.connections) ? options.connections
    : excludeConnections(listCandidateSiloConnections(config), options.excludedConnectionIds);
  const results = [];
  for (const connection of connections) {
    results.push(await syncSiloPlaybackHistoryForConnection(connection, config, loopStore, options));
  }
  const totals = results.reduce((acc, entry) => {
    acc.recorded += Number(entry.recorded || 0);
    acc.partialProgress += Number(entry.partialProgress || 0);
    acc.ignoredReplaced += Number(entry.ignoredReplaced || 0);
    acc.ignoredUnscopedLibrary += Number(entry.ignoredUnscopedLibrary || 0);
    acc.ignoredDuplicate += Number(entry.ignoredDuplicate || 0);
    acc.suppressed += Number(entry.suppressed || 0);
    acc.unresolved += Number(entry.unresolved || 0);
    if (entry.authError) acc.authErrors += 1;
    if (entry.ok === false) acc.errors += 1;
    return acc;
  }, { recorded: 0, partialProgress: 0, ignoredReplaced: 0, ignoredUnscopedLibrary: 0, ignoredDuplicate: 0, suppressed: 0, unresolved: 0, authErrors: 0, errors: 0 });
  return { ok: totals.errors === 0, skipped: false, connectionCount: connections.length, ...totals, results };
}
