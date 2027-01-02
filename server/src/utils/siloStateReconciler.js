// Profile-scoped Silo state reconciliation (watched, unwatched, series-to-episode
// expansion, and resume progress) backed by silo_state_observations.
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { excludeConnections, listEffectiveServerConnections } from "./connectionConfig.js";
import {
  deletePlaybackProgressSync, findWatchedByAnyMediaKey, getCachedHistory,
  getPlaybackProgressForMedia, getPlaystateForMedia, getPlaystateForMediaSync, invalidateHistoryDerivedCaches,
  lastDeletedWatchAt, mediaKeyFor, mediaToPlaybackProgressRecord, upsertPlaybackProgress,
} from "./dataRepo.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { getMediaConnectionById } from "./mediaConnectionRepo.js";
import { enqueueManualWatchReview } from "./manualWatchReview.js";
import { providerHeldStoredResume } from "./plexWatchstate.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { libraryHistoryDecision, recentUnwatchBlocksLibraryImport } from "./recentWatchImport.js";
import { runWithConcurrency } from "./concurrency.js";
import { createLoopPause } from "./eventLoop.js";
import {
  resumePositionUnchanged,
  resumeProgressAuthorityTimestamp,
} from "./resumeAuthority.js";
import { rewatchResumeBlockReason, rewatchResumeBlocksStored, rewatchResumeEpisode } from "./rewatchResume.js";
import { fetchSiloPaged, fetchSiloUserLibraries, normalizeSiloBaseUrl } from "./siloClient.js";
import {
  fetchAllSiloProgress, fetchSiloCatalogItemDetail, fetchSiloCatalogItemMembership, fetchSiloCompletedSince, fetchSiloContinueWatchingSection, fetchSiloHomeSectionItems,
  fetchSiloSeasonEpisodes, fetchSiloSeriesSeasons,
} from "./siloSyncClient.js";
import {
  findRecentSiloWritebackDelivery, getSiloStateObservation, hasSiloPlaybackReceiptForItem,
  listSiloInProgressObservations, upsertSiloStateObservation,
} from "./siloSyncRepo.js";
import { canSourceSendState, targetCacheKeys } from "./syncConnectionRouting.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { recordSyncHistory } from "./syncHistoryTelemetry.js";
import {
  clearOutboundPlayedMarks, isRecentOutboundPlayedFlagEcho, isRecentOutboundProgressEcho,
  isRecentOutboundUnplayedFlagEcho, isRecentWizardPlayedEcho, isRecentWizardUnplayedEcho, lastOutboundPlayedMarkAt, shouldSyncResumeProgress,
  syncMediaProgress,
} from "./syncOrchestrator.js";
import { watchImportMode } from "./tuning.js";
import { wasConfirmedWatchedOnConnection } from "./unwatchedStatusPoll.js";
import { resolveWatchImportDate } from "./watchDates.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { applyUnwatchedTransition, applyWatchedTransition } from "./watchStateTransitions.js";
import { rewatchInboundUnplayedBlock } from "./rewatchShield.js";
import { corroborateRemovalCandidates } from "./upNextRemovalCorroboration.js";
import { applyConfirmedContinueWatchingRemoval, guardPlaybackProgressAgainstDismissal, runSerializedForUpNextItem } from "./upNextRemovalPropagation.js";
import { tryRewatchCompletion } from "./rewatchCompletion.js";
import { setupImportIsPlektOnly } from "./initialSyncStore.js";
import { keepOrderProvenance, resolveOrderMediaForPolling } from "./episodeOrderWatch.js";
import { resolveOrderProgress } from "./episodeOrderProgress.js";
import { namesDifferToRecognise, namesDifferToChange } from "./mediaRecordIdentity.js";

const WRITEBACK_ECHO_WINDOW_MS = 10 * 60 * 1000;
const OUTBOUND_PLAYED_GUARD_MS = 10 * 60 * 1000;
const PLAYBACK_RECEIPT_SLACK_MS = 5 * 60 * 1000;
const PROGRESS_POSITION_TOLERANCE_SECONDS = 5;
const TICKS_PER_SECOND = 10_000_000;
const DEFAULT_CATALOG_LIMIT = 200;
const DEFAULT_MAX_PAGES = 100;
const ACTIVE_DELIVERY_STATUSES = Object.freeze(["pending", "uncertain", "confirmed"]);

const DEFAULT_DEPS = Object.freeze({
  fetchSiloUserLibraries, fetchSiloPaged, fetchSiloCatalogItemDetail, fetchSiloCatalogItemMembership, fetchSiloSeriesSeasons,
  fetchSiloSeasonEpisodes, fetchSiloCompletedSince, fetchAllSiloProgress, fetchSiloContinueWatchingSection, fetchSiloHomeSectionItems, applyUnwatchedTransition, applyWatchedTransition,
  setupImportIsPlektOnly, syncMediaProgress, enqueueManualWatchReview, getPlaystateForMedia, getPlaystateForMediaSync, findWatchedByAnyMediaKey,
  getPlaybackProgressForMedia, upsertPlaybackProgress, deletePlaybackProgressSync, getCachedHistory,
  invalidateHistoryDerivedCaches, lastDeletedWatchAt, recordSyncHistory, isAuthoritativeRestoreActive,
  watchedPlayedSyncEnabled, watchImportMode, getSiloStateObservation, upsertSiloStateObservation,
  listSiloInProgressObservations, hasSiloPlaybackReceiptForItem, findRecentSiloWritebackDelivery,
  isRecentOutboundPlayedFlagEcho, isRecentOutboundUnplayedFlagEcho, isRecentOutboundProgressEcho,
  lastOutboundPlayedMarkAt, clearOutboundPlayedMarks, wasConfirmedWatchedOnConnection,
  shouldSyncResumeProgress, canSourceSendState,
  corroborateRemovalCandidates, applyConfirmedContinueWatchingRemoval, resolveOrderMediaForPolling,
  siloConnectedAt: (connectionId) => Number(getMediaConnectionById(connectionId, { includeDisabled: true })?.createdAt || 0),
});

const cleanString = (v = "") => String(v ?? "").trim();
const pad2 = (v) => String(Math.max(0, Math.trunc(Number(v) || 0))).padStart(2, "0");
const uniqueStrings = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map(cleanString).filter(Boolean))];
const toNonNegativeInt = (v) => (v === null || v === undefined || v === "" ? null : (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null));
const toFiniteNumber = (v) => (v === null || v === undefined || v === "" ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const normalizeImdbId = (v) => { const r = cleanString(v).toLowerCase(); return r ? (r.match(/tt\d+/)?.[0] || r.replace(/^imdb:\/\//i, "")) : ""; };
const normalizeNumericId = (v) => { const r = cleanString(v).replace(/^(?:tmdb|tvdb):\/\//i, ""); return r ? (r.match(/^\d+$/)?.[0] || r) : ""; };
const repoOpts = (deps) => (deps.db ? { db: deps.db } : {});
const scopeKey = (s) => ({ connectionId: s.connectionId, siloServerId: s.serverId, profileId: s.profileId });
const roleMediaFor = (s) => ({ source: "silo", sourceConnectionId: s.connectionId, connectionId: s.connectionId });
const siloApiOpts = (ctx, extra = {}) => ({ baseUrl: ctx.scope.baseUrl, apiKey: ctx.scope.apiKey, profileId: ctx.scope.profileId, fetchImpl: ctx.deps.fetchImpl, timeoutMs: ctx.timeoutMs, ...extra });
const isSiloAuthError = (err) => { const s = Number(err?.status ?? err?.statusCode ?? 0), c = cleanString(err?.code).toUpperCase(); return s === 401 || s === 403 || c === "SILO_UNAUTHORIZED" || c === "SILO_FORBIDDEN"; };
const positionsMatch = (a, b, tol = PROGRESS_POSITION_TOLERANCE_SECONDS) => { const l = toFiniteNumber(a), r = toFiniteNumber(b); return l === null || r === null || Math.abs(l - r) <= tol; };
const seasonNumberFromSeasonItem = (s = {}) => { const n = toNonNegativeInt(s?.season_number ?? s?.seasonNumber ?? s?.number); return n !== null ? n : (Boolean(s?.is_specials ?? s?.isSpecials) ? 0 : null); };

export function scopedNativeHomeIds(items, {
  profileId, scopedLibraryIds, catalogByContentId = null, resolvedLibraryIds = null,
}) {
  if (!Array.isArray(items)) return null;
  if (!Array.isArray(scopedLibraryIds) || scopedLibraryIds.some((id) => typeof id !== "string" || !id.trim())) return null;
  const scoped = new Set(scopedLibraryIds);
  const ids = new Set();
  for (const raw of items) {
    const item = raw?.item && typeof raw.item === "object" ? { ...raw.item, ...raw } : raw;
    const idValue = item?.content_id ?? item?.contentId ?? item?.media_item_id ?? item?.mediaItemId ?? item?.id;
    const libraryIdValue = item?.library_id ?? item?.libraryId;
    let libraryId = (typeof libraryIdValue === "string" || typeof libraryIdValue === "number") ? cleanString(libraryIdValue) : "";
    const itemProfile = cleanString(item?.profile_id ?? item?.profileId);
    if ((typeof idValue !== "string" && typeof idValue !== "number") || !cleanString(idValue)) return null;
    if (itemProfile && itemProfile !== profileId) return null;
    const id = String(idValue).trim();
    if (ids.has(id)) return null;
    const catalogLibrary = cleanString(catalogByContentId?.get(id)?.library_id ?? catalogByContentId?.get(id)?.libraryId);
    const resolved = resolvedLibraryIds?.get(id);
    const resolvedLibraries = resolved instanceof Set ? [...resolved] : (resolved ? [resolved] : []);
    if (libraryId && catalogLibrary && libraryId !== catalogLibrary) return null;
    if (libraryId && resolvedLibraries.length && !resolvedLibraries.includes(libraryId)) return null;
    if (!libraryId) {
      if (catalogLibrary && resolvedLibraries.length && !resolvedLibraries.includes(catalogLibrary)) return null;
      if (resolvedLibraries.length > 1) return null;
      libraryId = catalogLibrary || resolvedLibraries[0] || "";
      if (!libraryId) return null;
    }
    if (scoped.has(libraryId)) ids.add(id);
  }
  return [...ids];
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.trunc(value > 1e11 ? value : value * 1000) : 0;
  const raw = cleanString(value);
  if (!raw) return 0;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return parseTimestampMs(Number(raw));
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function normalizeItemType(raw = "") {
  const v = cleanString(raw).toLowerCase();
  if (v === "movie" || v === "film") return "movie";
  if (v === "episode" || v === "tv_episode" || v === "show_episode") return "episode";
  if (v === "series" || v === "show" || v === "tv" || v === "tvshow") return "series";
  return v === "season" ? "season" : "";
}

function effectiveConfigWithConnection(config = {}, connection = {}) {
  const base = config && typeof config === "object" ? config : {};
  const connId = cleanString(connection?.connectionId || connection?.id);
  if (!connId || base.connections?.[connId]) return base;
  return { ...base, connections: { ...(base.connections || {}), [connId]: { ...connection, provider: "silo", connectionId: connId } } };
}

function extractConnectionScope(connection = {}) {
  const rawBaseUrl = cleanString(connection?.baseUrl);
  let baseUrl = "";
  if (rawBaseUrl) { try { baseUrl = normalizeSiloBaseUrl(rawBaseUrl); } catch { baseUrl = rawBaseUrl.replace(/\/+$/, ""); } }
  return {
    connectionId: cleanString(connection?.connectionId || connection?.id),
    serverId: cleanString(connection?.serverId || connection?.siloServerId),
    profileId: cleanString(connection?.profileId || connection?.remoteUserId || connection?.userId),
    profileName: cleanString(connection?.profileName || connection?.remoteUsername),
    apiKey: cleanString(connection?.apiKey || connection?.profileApiKey || connection?.credential),
    baseUrl, disabled: Boolean(connection?.disabled || connection?.status === "disabled"),
    isPrimary: Boolean(connection?.isPrimary), libraryRestrictionsEnabled: Boolean(connection?.libraryRestrictionsEnabled),
    allowedLibraryIds: uniqueStrings(connection?.allowedLibraryIds),
  };
}

export function resolveSiloScopedLibraryIds(connection = {}, config = {}, options = {}) {
  const scope = extractConnectionScope(connection);
  const effectiveConfig = effectiveConfigWithConnection(config, connection);
  let selectedIds = [], serverMismatch = false;
  if (Array.isArray(options.selectedLibraryIds)) {
    selectedIds = uniqueStrings(options.selectedLibraryIds);
  } else {
    const connSel = scope.connectionId && effectiveConfig?.connections?.[scope.connectionId]
      ? getProviderLibrarySelection(effectiveConfig, scope.connectionId) : null;
    if (connSel && (connSel.selectedIds.length || connSel.serverMismatch || connSel.updatedAt > 0)) {
      selectedIds = [...connSel.selectedIds]; serverMismatch = Boolean(connSel.serverMismatch);
    } else if (Array.isArray(connection?.monitoredLibraryIds) && connection.monitoredLibraryIds.length) {
      selectedIds = uniqueStrings(connection.monitoredLibraryIds);
    } else if (Array.isArray(connection?.libraryMonitoring?.selectedIds) && connection.libraryMonitoring.selectedIds.length) {
      selectedIds = uniqueStrings(connection.libraryMonitoring.selectedIds);
    } else {
      const provSel = getProviderLibrarySelection(effectiveConfig, "silo");
      selectedIds = [...provSel.selectedIds]; serverMismatch = Boolean(provSel.serverMismatch);
    }
  }
  const allowedIds = Array.isArray(options.allowedLibraryIds) ? uniqueStrings(options.allowedLibraryIds) : scope.allowedLibraryIds;
  const empty = (reason) => ({ scopedIds: [], scopedIdSet: new Set(), selectedIds, allowedIds, reason });
  if (serverMismatch) return empty("server_mismatch");
  if (!selectedIds.length) return empty("no_selected_libraries");
  if (scope.libraryRestrictionsEnabled && !allowedIds.length) return empty("no_allowed_libraries");
  let scopedIds = allowedIds.length ? selectedIds.filter((id) => allowedIds.includes(id)) : selectedIds;
  if (Array.isArray(options.accessibleLibraryIds)) {
    const accessible = new Set(uniqueStrings(options.accessibleLibraryIds));
    scopedIds = scopedIds.filter((id) => accessible.has(id));
  }
  return { scopedIds, scopedIdSet: new Set(scopedIds), selectedIds, allowedIds, reason: scopedIds.length ? "" : "empty_library_scope" };
}

function readProviderIdsFromObject(obj = {}) {
  if (!obj || typeof obj !== "object") return { imdb: "", tmdb: "", tvdb: "" };
  const n = (obj.provider_ids && typeof obj.provider_ids === "object")
    ? obj.provider_ids : ((obj.providerIds && typeof obj.providerIds === "object") ? obj.providerIds : {});
  return {
    imdb: normalizeImdbId(obj.imdb_id ?? obj.imdbId ?? obj.imdb ?? n.imdb ?? n.Imdb ?? ""),
    tmdb: normalizeNumericId(obj.tmdb_id ?? obj.tmdbId ?? obj.tmdb ?? n.tmdb ?? n.Tmdb ?? ""),
    tvdb: normalizeNumericId(obj.tvdb_id ?? obj.tvdbId ?? obj.tvdb ?? n.tvdb ?? n.Tvdb ?? ""),
  };
}

function extractCanonicalIds(item = {}, mediaType = "", series = null) {
  if (mediaType !== "episode") return readProviderIdsFromObject(item);
  const s = readProviderIdsFromObject(series);
  const combined = {
    imdb: s.imdb || normalizeImdbId(item.series_imdb_id ?? item.seriesImdbId ?? item.show_imdb_id ?? item.showImdbId ?? ""),
    tmdb: s.tmdb || normalizeNumericId(item.series_tmdb_id ?? item.seriesTmdbId ?? item.show_tmdb_id ?? item.showTmdbId ?? ""),
    tvdb: s.tvdb || normalizeNumericId(item.series_tvdb_id ?? item.seriesTvdbId ?? item.show_tvdb_id ?? item.showTvdbId ?? ""),
  };
  return (combined.imdb || combined.tmdb || combined.tvdb) ? combined : readProviderIdsFromObject(item);
}

export function extractSiloUserState(item = {}) {
  const us = (item?.user_state && typeof item.user_state === "object") ? item.user_state : (item?.userState || {});
  const ud = (item?.user_data && typeof item.user_data === "object") ? item.user_data : (item?.userData || {});
  const rawPlayed = us.played ?? us.is_played ?? us.isPlayed ?? ud.played ?? ud.is_played ?? ud.Played ?? ud.IsPlayed ?? item?.played ?? item?.is_played ?? item?.completed;
  let pos = toFiniteNumber(us.position_seconds ?? us.positionSeconds ?? us.progress_seconds ?? us.progressSeconds ?? ud.position_seconds ?? ud.positionSeconds ?? item?.position_seconds ?? item?.positionSeconds ?? item?.progress_seconds ?? item?.progressSeconds);
  if (pos === null) {
    const ticks = toFiniteNumber(us.playback_position_ticks ?? ud.playback_position_ticks ?? ud.PlaybackPositionTicks ?? item?.playback_position_ticks);
    pos = ticks !== null && ticks >= 0 ? ticks / TICKS_PER_SECOND : 0;
  }
  let dur = toFiniteNumber(us.duration_seconds ?? us.durationSeconds ?? item?.duration_seconds ?? item?.durationSeconds);
  if (dur === null || dur <= 0) {
    const ticks = toFiniteNumber(item?.runtime_ticks ?? item?.runtimeTicks ?? us.runtime_ticks);
    const mins = toFiniteNumber(item?.runtime_minutes ?? item?.runtimeMinutes ?? item?.runtime);
    dur = ticks !== null && ticks > 0 ? ticks / TICKS_PER_SECOND : (mins !== null && mins > 0 ? mins * 60 : 0);
  }
  return {
    played: rawPlayed === true || rawPlayed === 1 || String(rawPlayed).toLowerCase() === "true",
    playedKnown: [true, false, 0, 1, "true", "false"].includes(rawPlayed),
    watchedCount: toNonNegativeInt(us.watched_count ?? us.watchedCount ?? ud.watched_count ?? item?.watched_count ?? item?.watchedCount),
    unplayedCount: toNonNegativeInt(us.unplayed_count ?? us.unplayedCount ?? ud.unplayed_count ?? item?.unplayed_count ?? item?.unplayedCount),
    positionSeconds: Math.max(0, pos || 0),
    durationSeconds: Math.max(0, dur || 0),
    progressUpdatedAt: cleanString(us.progress_updated_at ?? us.progressUpdatedAt ?? us.updated_at ?? us.updatedAt ?? ud.updated_at ?? ud.last_played_date ?? ud.LastPlayedDate ?? item?.progress_updated_at ?? item?.updated_at ?? item?.updatedAt ?? ""),
    playedAt: cleanString(us.played_at ?? us.playedAt ?? us.last_played_at ?? us.lastPlayedAt ?? ud.last_played_at ?? ud.last_played_date ?? ud.LastPlayedDate ?? item?.last_played_at ?? item?.watched_at ?? ""),
  };
}

export function buildSiloMediaFromItem(item = {}, { scope = {}, libraryId = "", series = null } = {}) {
  const merged = item?.item && typeof item.item === "object" ? { ...item.item, ...item } : item;
  const contentId = cleanString(merged.content_id ?? merged.contentId ?? merged.media_item_id ?? merged.mediaItemId ?? merged.id);
  const mediaType = normalizeItemType(merged.type ?? merged.media_type ?? merged.mediaType ?? merged.kind ?? (series ? "episode" : ""));
  const resolvedLibraryId = cleanString(libraryId || merged.library_id || merged.libraryId || series?.library_id || series?.libraryId || "");
  const userState = extractSiloUserState(merged);
  const seriesId = mediaType === "series" ? contentId : cleanString(merged.series_id ?? merged.seriesId ?? series?.content_id ?? series?.contentId ?? series?.id ?? "");
  let seasonNumber = null, episodeNumber = null;
  if (mediaType === "episode") {
    seasonNumber = toNonNegativeInt(merged.season_number ?? merged.seasonNumber ?? merged.season);
    if (seasonNumber === null && Boolean(merged.is_specials ?? merged.isSpecials)) seasonNumber = 0;
    episodeNumber = toNonNegativeInt(merged.episode_number ?? merged.episodeNumber ?? merged.episode);
  }
  const rawTitle = cleanString(merged.title ?? merged.name ?? "");
  const showTitle = mediaType === "episode" ? cleanString(merged.series_title ?? merged.seriesTitle ?? merged.show_title ?? merged.showTitle ?? series?.title ?? series?.name ?? "") : "";
  const title = mediaType === "episode"
    ? (showTitle && seasonNumber !== null && episodeNumber !== null ? `${showTitle} - S${pad2(seasonNumber)}E${pad2(episodeNumber)}` : (rawTitle || showTitle || contentId))
    : (rawTitle || contentId);
  const ids = extractCanonicalIds(merged, mediaType, series);
  const cleanIds = Object.fromEntries(Object.entries(ids).filter(([, v]) => Boolean(v)));
  const year = toNonNegativeInt(merged.year ?? series?.year);
  const releaseDate = cleanString(merged.release_date ?? merged.releaseDate ?? merged.air_date ?? merged.airDate ?? merged.premiere_date ?? "");
  const hasAnyId = Boolean(ids.imdb || ids.tmdb || ids.tvdb);
  const isValid = mediaType === "movie" ? Boolean(hasAnyId || rawTitle) : (mediaType === "episode" && seasonNumber !== null && episodeNumber !== null && Boolean(hasAnyId || showTitle));
  let media = {
    title, type: mediaType, media_type: mediaType, source: "silo", provider: "silo",
    sourceConnectionId: scope.connectionId || "", sourceServerId: scope.serverId || "",
    connectionId: scope.connectionId || "", serverId: scope.serverId || "",
    itemId: contentId || undefined, libraryId: resolvedLibraryId || undefined,
    ids: cleanIds, imdb_id: ids.imdb || undefined, tmdb_id: ids.tmdb || undefined, tvdb_id: ids.tvdb || undefined,
    ...(mediaType === "episode" ? { showTitle, show_title: showTitle, showIds: cleanIds, episodeTitle: rawTitle || undefined, episode_title: rawTitle || undefined, season: seasonNumber, episode: episodeNumber } : {}),
    ...(year ? { year } : {}), ...(releaseDate ? { releaseDate } : {}),
    ...(userState.durationSeconds > 0 ? { durationSeconds: userState.durationSeconds, durationMs: Math.round(userState.durationSeconds * 1000), runtimeMinutes: Math.round((userState.durationSeconds / 60) * 100) / 100 } : {}),
    isValid,
  };
  if (contentId) media = attachNativeProviderItemId(media, "silo", contentId, { connectionId: scope.connectionId || "", serverId: scope.serverId || "" });
  return { contentId, mediaType, libraryId: resolvedLibraryId, seriesId, seasonNumber, episodeNumber, media, mediaKey: isValid ? mediaKeyFor(media) : "", userState };
}

function buildDeps(options = {}) {
  const d = options?.deps && typeof options.deps === "object" ? options.deps : {};
  return {
    ...DEFAULT_DEPS, ...d,
    getPlaybackProgressForMedia: d.getPlaybackProgressForMedia || d.getPlaybackProgressByMediaKey || getPlaybackProgressForMedia,
    db: options.db || d.db || null, fetchImpl: options.fetchImpl || d.fetchImpl || undefined,
    logger: typeof options.logger === "function" ? options.logger : (typeof d.logger === "function" ? d.logger : console.log),
    onAuthError: typeof options.onAuthError === "function" ? options.onAuthError : (typeof d.onAuthError === "function" ? d.onAuthError : null),
  };
}

function hasRecentWritebackRecord({ action, contentId, mediaKey, priorObservation, observedPositionSeconds = null, scope, nowMs, windowMs, deps }) {
  const delivery = deps.findRecentSiloWritebackDelivery(
    { ...scopeKey(scope), mediaKey: mediaKey || null, contentId: contentId || null, action, sinceIso: new Date(Math.max(0, nowMs - windowMs)).toISOString(), statuses: ACTIVE_DELIVERY_STATUSES },
    repoOpts(deps),
  );
  if (delivery && (action !== "progress" || positionsMatch(delivery.positionSeconds, observedPositionSeconds))) return true;
  if (priorObservation?.lastWritebackState === action && priorObservation?.lastWritebackAt) {
    const wbMs = parseTimestampMs(priorObservation.lastWritebackAt);
    if (wbMs > 0 && nowMs >= wbMs && nowMs - wbMs <= windowMs && (action !== "progress" || positionsMatch(priorObservation.positionSeconds, observedPositionSeconds))) return true;
  }
  return false;
}

async function isWritebackEcho({ action, media, contentId, mediaKey, priorObservation, observedPositionSeconds = null, observedUpdatedAt = 0, scope, loopStore, nowMs, windowMs = WRITEBACK_ECHO_WINDOW_MS, deps }) {
  if (loopStore) {
    const opts = { connectionId: scope.connectionId, serverId: scope.serverId, now: nowMs, windowMs };
    if (action === "watched" && (await deps.isRecentOutboundPlayedFlagEcho({ ...media, playedFlagOnly: true }, "silo", loopStore, opts).catch(() => false) || await isRecentWizardPlayedEcho(media, "silo", loopStore, opts).catch(() => false))) return true;
    if (action === "unwatched" && await isRecentWizardUnplayedEcho(media, "silo", loopStore, opts).catch(() => false)) return true;
    if (action === "unwatched" && await deps.isRecentOutboundUnplayedFlagEcho(media, "silo", loopStore, opts).catch(() => false)) return true;
    if (action === "progress") {
      // If a recorded recent progress writeback exists for a different position,
      // the observed Silo position is genuine new playback rather than an echo.
      const recentDelivery = deps.findRecentSiloWritebackDelivery(
        { ...scopeKey(scope), mediaKey: mediaKey || null, contentId: contentId || null, action: "progress", sinceIso: new Date(Math.max(0, nowMs - windowMs)).toISOString(), statuses: ACTIVE_DELIVERY_STATUSES },
        repoOpts(deps),
      );
      const positionDiffersFromWriteback = Boolean(
        recentDelivery
        && observedPositionSeconds !== null
        && !positionsMatch(recentDelivery.positionSeconds, observedPositionSeconds),
      );
      if (!positionDiffersFromWriteback) {
        const obsTs = Number(observedUpdatedAt || 0);
        let newestLoopTs = 0;
        let hasLoopEntry = false;
        if (typeof loopStore.get === "function") {
          for (const key of targetCacheKeys(media, "silo", "progress_loop", { connectionId: scope.connectionId })) {
            const ts = Number(await Promise.resolve(loopStore.get(key)).catch(() => 0));
            if (Number.isFinite(ts) && ts > 0 && nowMs >= ts && nowMs - ts <= windowMs) {
              hasLoopEntry = true;
              if (ts > newestLoopTs) newestLoopTs = ts;
            }
          }
        }
        const newerThanLoop = obsTs > 0 && newestLoopTs > 0 && obsTs > newestLoopTs + 1_000;
        if (hasLoopEntry && !newerThanLoop) return true;
        if (!newerThanLoop && await deps.isRecentOutboundProgressEcho(media, "silo", loopStore, opts).catch(() => false)) return true;
      }
    }
  }
  return hasRecentWritebackRecord({ action, contentId, mediaKey, priorObservation, observedPositionSeconds, scope, nowMs, windowMs, deps });
}

async function isBlockedByRecentOutboundPlayed({ media, contentId, mediaKey, priorObservation, scope, loopStore, nowMs, deps }) {
  if (loopStore) {
    const markAt = await deps.lastOutboundPlayedMarkAt(media, "silo", loopStore, { connectionId: scope.connectionId, serverId: scope.serverId }).catch(() => 0);
    if (markAt > 0 && nowMs >= markAt && nowMs - markAt <= OUTBOUND_PLAYED_GUARD_MS) return true;
  }
  return hasRecentWritebackRecord({ action: "watched", contentId, mediaKey, priorObservation, scope, nowMs, windowMs: OUTBOUND_PLAYED_GUARD_MS, deps });
}

function parseWatchProvenance(row) {
  const raw = row?.watch_provenance ?? row?.watchProvenance;
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function watchProvenanceMeta(row) {
  const prov = parseWatchProvenance(row);
  return { src: cleanString(row?.source).toLowerCase(), kind: cleanString(prov?.kind).toLowerCase(), ingest: cleanString(prov?.ingest_path || prov?.ingestPath).toLowerCase() };
}

function hasNativePlaybackMatch({ contentId, mediaKey, existingWatch, playstate, priorObservation, scope, deps }) {
  let sinceIso = null;
  if (playstate?.state === "unwatched" && Number(playstate.updated_at) > 0) sinceIso = new Date(Number(playstate.updated_at)).toISOString();
  else if (priorObservation && !priorObservation.played && priorObservation.observedAt) {
    const obsMs = parseTimestampMs(priorObservation.observedAt);
    if (obsMs > 0) sinceIso = new Date(Math.max(0, obsMs - PLAYBACK_RECEIPT_SLACK_MS)).toISOString();
  }
  if (deps.hasSiloPlaybackReceiptForItem({ ...scopeKey(scope), mediaItemId: contentId || null, mediaKey: mediaKey || null, outcomes: ["recorded"], sinceIso }, repoOpts(deps))) return true;
  if (existingWatch && playstate?.state !== "unwatched") {
    const { src, kind, ingest } = watchProvenanceMeta(existingWatch);
    const sameConn = !cleanString(existingWatch.source_connection_id) || cleanString(existingWatch.source_connection_id) === scope.connectionId;
    if (src === "silo" && sameConn && (kind === "live_session" || ingest.includes("playback") || ingest.includes("live_session"))) return true;
  }
  return false;
}

function isConfirmedReviewOfOwnMark(existingWatch, playstate, scope) {
  const { src, ingest } = watchProvenanceMeta(existingWatch);
  return src === "silo" && ingest === "manual_watch_review"
    && cleanString(existingWatch.source_connection_id) === scope.connectionId
    && parseTimestampMs(existingWatch.watched_at) === parseTimestampMs(playstate.watched_at);
}

function isSiloHistoryImport(record) {
  const { src, kind, ingest } = watchProvenanceMeta(record);
  return src === "silo_import" || (src === "silo" && (kind === "import" || ingest === "historical_import"));
}

function hasImportedHistoryMatch({ existingWatch, playstate }) {
  if (!existingWatch || playstate?.state === "unwatched") return false;
  const { src, kind, ingest } = watchProvenanceMeta(existingWatch);
  return src === "silo_import" || src === "import" || src.endsWith("_import") || (src === "silo" && (kind === "import" || ingest === "historical_import"));
}

const saveObservation = (ctx, parsed, patch = {}) => ctx.deps.upsertSiloStateObservation({
  ...scopeKey(ctx.scope), contentId: parsed.contentId, mediaType: parsed.mediaType,
  seriesId: parsed.seriesId || null, seasonNumber: parsed.seasonNumber, episodeNumber: parsed.episodeNumber,
  libraryId: parsed.libraryId || null, mediaKey: parsed.mediaKey || null, observedAt: ctx.nowIso, ...patch,
}, repoOpts(ctx.deps));

const savePlayedObs = (ctx, parsed, priorObs, lastSource) => saveObservation(ctx, parsed, {
  played: true, confirmedPlayedAt: priorObs?.confirmedPlayedAt || ctx.nowIso,
  positionSeconds: 0, durationSeconds: parsed.userState.durationSeconds || null, lastSource,
});

const saveUnplayedObs = (ctx, parsed, lastSource, extra = {}) => saveObservation(ctx, parsed, {
  played: false, confirmedPlayedAt: null, positionSeconds: 0,
  durationSeconds: parsed.userState.durationSeconds || null, lastSource, ...extra,
});

const buildReconcileProvenance = (ctx, contentId, { isExplicitEvent, phase, sourceTimestamp, note }) => buildWatchProvenance(
  { source: "silo", event: isExplicitEvent ? "user_state.changed" : "silo_state_reconcile", phase, itemId: contentId, user: ctx.scope.profileName || ctx.scope.profileId },
  { ingestPath: "silo_state_reconcile", sourceTimestamp, note },
);

const createReconcileStats = () => ({
  observed: 0, seriesExpanded: 0, watchedApplied: 0, reviewsQueued: 0,
  unwatchedApplied: 0, progressUpdated: 0, progressCleared: 0,
  suppressedEchoes: 0, suppressedPlayback: 0, suppressedImport: 0,
  suppressedUnwatchGuard: 0, beforeConnect: 0, skippedOutOfScope: 0, historyChanged: false,
});

async function buildContext(connection, config, loopStore, options, deps) {
  const scope = extractConnectionScope(connection);
  const effectiveConfig = effectiveConfigWithConnection(config, connection);
  const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const importMode = cleanString(options.importMode) || deps.watchImportMode();
  const timingHistory = importMode === "episode_timing" ? await deps.getCachedHistory().catch(() => []) : [];
  const totalSiloConnections = Math.max(
    1, Number(options.totalSiloConnections) || listEffectiveServerConnections(effectiveConfig, { provider: "silo" }).length || 1,
  );
  return {
    scope, effectiveConfig, loopStore, deps, nowMs, nowIso: new Date(nowMs).toISOString(),
    lane: options.lane || "sync", timeoutMs: options.timeoutMs, totalSiloConnections,
    importMode, timingHistory, stats: createReconcileStats(),
  };
}

async function reconcileObservedProgress(ctx, parsed, priorObservation, playstate) {
  const { scope, effectiveConfig, loopStore, deps, nowMs, nowIso, lane, stats } = ctx;
  const { userState, media, contentId, mediaKey } = parsed;
  // Before Continue in setup a position is neither stored nor sent: writing it to Emby or Jellyfin clears a watched mark
  // that may not be imported yet. Nothing is recorded, so the first check after Continue sees it as new.
  if (deps.setupImportIsPlektOnly()) return { action: "waiting_for_setup" };
  const { positionSeconds, durationSeconds } = userState;
  const positionMs = Math.round(positionSeconds * 1000), durationMs = Math.round(durationSeconds * 1000);
  const progress = durationMs > 0 ? Math.min(100, Math.round((positionMs / durationMs) * 10_000) / 100) : 0;
  const sourceUpdatedAt = parseTimestampMs(userState.progressUpdatedAt);
  const updatedAt = sourceUpdatedAt || nowMs;
  const progressUpdatedAt = userState.progressUpdatedAt || nowIso;
  const saveProg = (src) => saveUnplayedObs(ctx, parsed, src, { positionSeconds, progressUpdatedAt });

  let progressMedia = { ...media, positionMs, offsetMs: positionMs, durationMs, progress, updatedAt, playedAt: progressUpdatedAt };
  if (await isWritebackEcho({ action: "progress", media: progressMedia, contentId, mediaKey, priorObservation, observedPositionSeconds: positionSeconds, observedUpdatedAt: sourceUpdatedAt, scope, loopStore, nowMs, deps })) {
    stats.suppressedEchoes += 1; saveProg("writeback"); return { action: "writeback_echo" };
  }
  const canSend = deps.canSourceSendState(effectiveConfig, roleMediaFor(scope), "progress");
  if (!canSend || !deps.shouldSyncResumeProgress(progressMedia)) {
    saveProg(priorObservation?.lastSource || "baseline"); return { action: canSend ? "progress_below_threshold" : "send_disabled" };
  }
  progressMedia = await resolveOrderProgress(progressMedia, effectiveConfig, (message) => console.warn(`Silo reconcile: ${message}`));
  if (!progressMedia) return { action: "episode_order_unresolved" };

  return runSerializedForUpNextItem(progressMedia, async () => {
    const existingProgress = await deps.getPlaybackProgressForMedia(progressMedia).catch(() => null);
    const authorityTs = resumeProgressAuthorityTimestamp(existingProgress, progressMedia);
    const blockReason = rewatchResumeBlockReason(progressMedia, playstate, authorityTs);
    if (blockReason || rewatchResumeBlocksStored(progressMedia, playstate, existingProgress)) {
      saveProg("suppressed_playstate"); return { action: "progress_blocked_playstate", reason: blockReason || "playstate_blocks_stored_progress" };
    }
    if (existingProgress && resumePositionUnchanged(existingProgress, progressMedia)) {
      saveProg(priorObservation?.lastSource || "progress"); return { action: "progress_unchanged" };
    }
    if (existingProgress && Number(existingProgress.updated_at || 0) > 0 && authorityTs > 0 && authorityTs < Number(existingProgress.updated_at)) {
      saveProg("suppressed_older_progress"); return { action: "progress_older_than_stored" };
    }

    const dismissalGuard = guardPlaybackProgressAgainstDismissal(progressMedia, {
      sourceUpdatedAt,
      hasRealProgress: positionSeconds > 0,
    });
    if (!dismissalGuard.allowed) {
      saveProg("suppressed_dismissal"); return { action: "progress_blocked_dismissal", reason: dismissalGuard.reason };
    }

    await deps.upsertPlaybackProgress(mediaToPlaybackProgressRecord(progressMedia, "silo"));
    const summary = await deps.syncMediaProgress(progressMedia, effectiveConfig, loopStore, { lane }).catch((e) => ({
      skipped: false, status: "error", details: `Silo progress sync failed: ${e?.message || e}`, targetStates: [],
    }));
    stats.progressUpdated += 1; saveProg("progress");
    return { action: "progress_updated", summary };
  });
}

async function reconcileClearedProgress(ctx, parsed, priorObservation, playstate) {
  const { scope, effectiveConfig, loopStore, deps, nowMs, nowIso, lane, stats } = ctx;
  const { contentId, mediaKey, userState } = parsed;
  let { media } = parsed;
  if (deps.setupImportIsPlektOnly()) return { action: "waiting_for_setup" };
  const clearedAtIso = userState.progressUpdatedAt || nowIso;
  const saveZero = (src) => saveUnplayedObs(ctx, parsed, src, { progressUpdatedAt: clearedAtIso });

  const isEcho = await isWritebackEcho({ action: "progress", media, contentId, mediaKey, priorObservation, observedPositionSeconds: 0, scope, loopStore, nowMs, deps })
    || await isWritebackEcho({ action: "unwatched", media, contentId, mediaKey, priorObservation, scope, loopStore, nowMs, deps });
  if (isEcho) { stats.suppressedEchoes += 1; saveZero("writeback"); return { action: "writeback_echo" }; }
  if (playstate?.state === "watched" && !rewatchResumeEpisode(media, parseTimestampMs(userState.progressUpdatedAt) || nowMs)) { saveZero("baseline"); return { action: "skipped_watched_playstate" }; }

  media = await resolveOrderProgress(media, effectiveConfig, (message) => console.warn(`Silo reconcile: ${message}`));
  if (!media) return { action: "episode_order_unresolved" };
  const canSend = deps.canSourceSendState(effectiveConfig, roleMediaFor(scope), "progress");
  const storedProgress = await deps.getPlaybackProgressForMedia(media).catch(() => null);
  const clearAtMs = parseTimestampMs(userState.progressUpdatedAt) || nowMs;
  const heldByConn = storedProgress ? providerHeldStoredResume(storedProgress, "silo", { connectionId: scope.connectionId }) : false;
  const storedNotNewer = !storedProgress || !Number(storedProgress.updated_at || 0) || Number(storedProgress.updated_at) <= clearAtMs;

  if (canSend && storedProgress && heldByConn && storedNotNewer) {
    const clearMedia = { ...media, positionMs: 0, offsetMs: 0, progress: 0, updatedAt: clearAtMs, clearProgress: true };
    deps.deletePlaybackProgressSync(clearMedia);
    await deps.syncMediaProgress(clearMedia, effectiveConfig, loopStore, { lane }).catch(() => null);
    stats.progressCleared += 1; saveZero("manual");
    return { action: "progress_cleared" };
  }
  saveZero(priorObservation?.lastSource || "baseline");
  return { action: "progress_clear_ignored" };
}

/**
 * True when this title was watched in Silo before the connection was made, so it stays out of history and
 * Manual Watch review in every import mode (Import Watch History brings past plays in). Silo dates every watched title, so failed first scans and libraries added later need no saved
 * baseline: a title Plekt has not seen yet is compared with the connection date, one already kept out with
 * the last time Plekt looked. A failed read throws, so the title is judged next time instead of guessed.
 */
async function watchedBeforeConnecting(ctx, parsed, priorObservation) {
  const keptOut = priorObservation?.lastSource === "before_connect";
  if (priorObservation && !(priorObservation.played && keptOut)) return false;
  const { deps, scope } = ctx;
  const connectedAt = deps.siloConnectedAt(scope.connectionId);
  if (!connectedAt) return false;
  const row = await completedRowSince(ctx, parsed.contentId, keptOut ? parseTimestampMs(priorObservation.observedAt) : connectedAt);
  // Replaying part of an old title renews its Silo date without a new watch.
  return !row || (keptOut && row.positionSeconds > 0);
}

/** Silo's own dated row of a watched title, or null when Silo last changed it before `since`. The list is kept for the run. */
async function completedRowSince(ctx, contentId, since) {
  // Silo's dates have whole seconds.
  const sinceMs = Math.floor(since / 1000) * 1000;
  if (!ctx.completed || sinceMs < ctx.completed.sinceMs) {
    ctx.completed = { sinceMs, rows: await ctx.deps.fetchSiloCompletedSince(siloApiOpts(ctx, { sinceMs })) };
  }
  const row = ctx.completed.rows.get(contentId);
  return row && row.at >= sinceMs ? row : null;
}

/**
 * For a title whose Silo watch was deleted in Plekt: "held" while it only still carries its old mark, which has no
 * date to compare, "renewed" after a new mark or play, which renews Silo's date. "" when nothing was deleted
 * (Decision 93). An unplayed observation proves nothing here: clearing a resume position saves one too.
 */
async function deletedMarkState(ctx, parsed, media, priorObservation) {
  const deletedAt = ctx.deps.lastDeletedWatchAt(media);
  if (!deletedAt) return "";
  const heldAt = priorObservation?.lastSource === "suppressed_deleted" ? parseTimestampMs(priorObservation.observedAt) : 0;
  const row = await completedRowSince(ctx, parsed.contentId, Math.max(deletedAt, heldAt));
  return !row || row.positionSeconds > 0 ? "held" : "renewed";
}

async function reconcilePlayedItem(ctx, parsed, priorObservation, playstate, existingWatch, isExplicitEvent) {
  const { scope, effectiveConfig, loopStore, deps, nowMs, nowIso, lane, stats, importMode, timingHistory } = ctx;
  const { contentId, mediaKey, userState } = parsed;
  let { media } = parsed;
  if (await isWritebackEcho({ action: "watched", media, contentId, mediaKey, priorObservation, scope, loopStore, nowMs, deps })) {
    stats.suppressedEchoes += 1; savePlayedObs(ctx, parsed, priorObservation, "writeback"); return { action: "writeback_echo" };
  }
  if (hasNativePlaybackMatch({ contentId, mediaKey, existingWatch, playstate, priorObservation, scope, deps })) {
    stats.suppressedPlayback += 1; savePlayedObs(ctx, parsed, priorObservation, "playback"); return { action: "native_playback" };
  }
  if (hasImportedHistoryMatch({ existingWatch, playstate })) {
    stats.suppressedImport += 1; savePlayedObs(ctx, parsed, priorObservation, "import"); return { action: "imported_history" };
  }
  if (await watchedBeforeConnecting(ctx, parsed, priorObservation)) {
    stats.beforeConnect += 1; savePlayedObs(ctx, parsed, priorObservation, "before_connect"); return { action: "watched_before_connecting" };
  }
  // A show set to a non-Aired order: Silo's aired numbers get the verified episode-order identity the
  // insert guard and review approval need (no-op for Aired order). A refusal is logged and retried next scan.
  if (media.type === "episode") {
    const ordered = await deps.resolveOrderMediaForPolling(media, effectiveConfig, (message) => console.warn(`Silo reconcile: ${message}`));
    if (!ordered) return { action: "episode_order_unresolved" };
    media = ordered;
  }
  const withProvenance = (provenance) => {
    const kept = keepOrderProvenance(media.watchProvenance || media.watch_provenance, provenance);
    return { watchProvenance: kept, watch_provenance: kept };
  };
  // Show rewatch (Decision 3): a fresh Silo watched flag on a reset episode follows the watched-flag policy.
  const rewatch = await tryRewatchCompletion({ ...media, source: "silo", playedFlagOnly: true }, effectiveConfig, loopStore, { flag: true, lane });
  if (rewatch) { savePlayedObs(ctx, parsed, priorObservation, "manual"); return { action: rewatch.inserted ? "rewatch_completed" : rewatch.queued ? "rewatch_review" : "rewatch_ignored" }; }
  if (playstate?.state === "watched") {
    savePlayedObs(ctx, parsed, priorObservation, priorObservation ? "manual" : "baseline"); return { action: "already_watched" };
  }
  if (!deps.watchedPlayedSyncEnabled() || !deps.canSourceSendState(effectiveConfig, roleMediaFor(scope), "watched")) {
    savePlayedObs(ctx, parsed, priorObservation, "baseline"); return { action: "send_disabled" };
  }
  if (playstate?.state === "unwatched" && recentUnwatchBlocksLibraryImport(playstate, nowMs)) {
    stats.suppressedUnwatchGuard += 1; savePlayedObs(ctx, parsed, priorObservation, "suppressed_unwatch"); return { action: "blocked_recent_unwatch" };
  }
  const deletedMark = playstate?.state === "unwatched" ? "" : await deletedMarkState(ctx, parsed, media, priorObservation);
  if (deletedMark === "held") {
    savePlayedObs(ctx, parsed, priorObservation, "suppressed_deleted"); return { action: "suppressed_deleted" };
  }
  const isNewManualTransition = Boolean((priorObservation && !priorObservation.played) || isExplicitEvent);
  const dateChoice = resolveWatchImportDate({ mode: importMode, manualMark: true, sourceTimestamp: userState.playedAt || "", releaseDate: media.releaseDate || "", fallbackDate: nowIso, media, historyRows: timingHistory, now: nowMs });
  const decision = libraryHistoryDecision({ requiresReview: dateChoice.requiresReview, existing: existingWatch, playstate, now: nowMs });
  if (decision === "skip_recent_unwatch" || decision === "skip_already_watched") {
    savePlayedObs(ctx, parsed, priorObservation, playstate?.state === "unwatched" ? "suppressed_unwatch" : "baseline"); return { action: decision };
  }
  if (decision === "review") {
    // Never resurrect a stale Silo played flag after a local unwatch unless Silo transitioned or fired a fresh event.
    if (playstate?.state === "unwatched" && priorObservation?.played && !isExplicitEvent) {
      stats.suppressedUnwatchGuard += 1; savePlayedObs(ctx, parsed, priorObservation, "suppressed_unwatch"); return { action: "blocked_local_unwatch" };
    }
    const reviewMedia = {
      ...media, playedFlagOnly: true, watched_at: dateChoice.previewWatchedAt,
      ...withProvenance(buildReconcileProvenance(ctx, contentId, { isExplicitEvent, phase: "completed", sourceTimestamp: userState.playedAt || "", note: "Silo reported a manual watched flag without playback evidence." })),
    };
    const queued = deps.enqueueManualWatchReview(reviewMedia, {
      releaseDate: media.releaseDate || "", observedWatchedAt: userState.playedAt || "",
      sourceFingerprint: ["silo", scope.connectionId, scope.profileId, contentId, userState.playedAt || "", "played"].join("|"),
      reason: "silo_manual_watched", allowWhenUnwatched: playstate?.state === "unwatched" && isNewManualTransition,
      reopenDeleted: deletedMark === "renewed", connectionId: scope.connectionId, serverId: scope.serverId,
    });
    if (queued?.queued) stats.reviewsQueued += 1;
    savePlayedObs(ctx, parsed, priorObservation, "manual");
    return { action: queued?.queued ? "review_queued" : "review_suppressed", review: queued?.review || null };
  }
  // Auto-import policy (never automatically overrides a local unwatch: Decision #64).
  if (playstate?.state === "unwatched") { stats.suppressedUnwatchGuard += 1; savePlayedObs(ctx, parsed, priorObservation, "suppressed_unwatch"); return { action: "blocked_local_unwatch" }; }
  const watchedMedia = {
    ...media, playedFlagOnly: true, watched_at: dateChoice.watchedAt,
    ...withProvenance(buildReconcileProvenance(ctx, contentId, { isExplicitEvent, phase: "completed", sourceTimestamp: userState.playedAt || dateChoice.watchedAt, note: `Silo manual watched state reconciled (${dateChoice.reason}).` })),
  };
  const result = await deps.applyWatchedTransition(watchedMedia, effectiveConfig, loopStore, { lane });
  if (result?.inserted) { stats.watchedApplied += 1; stats.historyChanged = true; await deps.recordSyncHistory(watchedMedia, result.summary, "watched").catch(() => null); }
  savePlayedObs(ctx, parsed, priorObservation, "manual");
  return { action: result?.inserted ? "watched_applied" : "watched_skipped", result };
}

async function reconcileUnplayedItem(ctx, parsed, priorObservation, playstate, existingWatch, { isExplicitEvent = false, deferProgressClear = false, deferProgressUpdate = false, deferredProgressItems = null, inProgressContentIds = null } = {}) {
  const { scope, effectiveConfig, loopStore, deps, nowMs, nowIso, lane, stats, totalSiloConnections } = ctx;
  const { media, contentId, mediaKey, userState } = parsed;

  if (await isWritebackEcho({ action: "unwatched", media, contentId, mediaKey, priorObservation, scope, loopStore, nowMs, deps })) {
    stats.suppressedEchoes += 1;
    saveUnplayedObs(ctx, parsed, "writeback", { positionSeconds: userState.positionSeconds || 0, progressUpdatedAt: userState.progressUpdatedAt || null });
    return { action: "writeback_echo" };
  }
  // An active resume position is never treated as a mark-unwatched action.
  if (userState.positionSeconds > 0) {
    if (deferProgressUpdate && deferredProgressItems) {
      deferredProgressItems.push({ parsed, priorObservation });
      return { action: "deferred_progress" };
    }
    return reconcileObservedProgress(ctx, parsed, priorObservation, playstate);
  }

  // Silo keeps the play history of a title after it is unmarked there. An imported play therefore does not prove the title
  // was ever seen as watched; only a played observation does, and the first check after an import records one.
  const hasConfirmedPriorWatched = Boolean(priorObservation?.played && priorObservation?.confirmedPlayedAt)
    || Boolean(existingWatch && !isSiloHistoryImport(existingWatch) && deps.wasConfirmedWatchedOnConnection(existingWatch, "silo", { connectionId: scope.connectionId, isPrimary: scope.isPrimary }, totalSiloConnections));

  if (hasConfirmedPriorWatched && playstate?.state === "watched") {
    const confirmedAt = Math.max(parseTimestampMs(priorObservation?.confirmedPlayedAt), parseTimestampMs(priorObservation?.observedAt));
    // Confirming this profile's own mark in Manual Watch review dates it at or after the observation.
    if (confirmedAt && parseTimestampMs(playstate.watched_at) > confirmedAt && !isConfirmedReviewOfOwnMark(existingWatch, playstate, scope)) {
      stats.suppressedUnwatchGuard += 1;
      saveUnplayedObs(ctx, parsed, "suppressed_unwatch");
      return { action: "blocked_newer_local_watch" };
    }
    if (await isBlockedByRecentOutboundPlayed({ media, contentId, mediaKey, priorObservation, scope, loopStore, nowMs, deps })) {
      stats.suppressedUnwatchGuard += 1; return { action: "blocked_outbound_played" };
    }
    if (!deps.watchedPlayedSyncEnabled() || !deps.canSourceSendState(effectiveConfig, roleMediaFor(scope), "unwatched")) {
      saveUnplayedObs(ctx, parsed, "send_disabled"); return { action: "send_disabled" };
    }
    // Show rewatch: Silo now reads unplayed on purpose. Record the observation
    // (so a later played flag is a fresh transition) but never delete history.
    if ((deps.rewatchInboundUnplayedBlock || rewatchInboundUnplayedBlock)({ ...media, sourceConnectionId: scope.connectionId, itemId: contentId })) {
      stats.suppressedUnwatchGuard += 1; saveUnplayedObs(ctx, parsed, "rewatch"); return { action: "rewatch_shielded" };
    }
    const unwatchMedia = {
      ...media, reason: "silo_state_reconcile",
      watchProvenance: buildReconcileProvenance(ctx, contentId, { isExplicitEvent, phase: "unplayed", sourceTimestamp: nowIso, note: "Silo profile state transitioned from confirmed watched to unwatched." }),
    };
    const result = await deps.applyUnwatchedTransition(unwatchMedia, effectiveConfig, loopStore, {
      recordId: existingWatch?.id || "", lane,
      shouldDefer: () => {
        const current = deps.getPlaystateForMediaSync(media);
        return current?.state === "watched" && parseTimestampMs(current.watched_at) > parseTimestampMs(playstate.watched_at);
      },
    });
    if (result?.deferred || result?.heldBackSuspiciousBurst) return { action: "unwatch_deferred", result };

    await deps.clearOutboundPlayedMarks(unwatchMedia, "silo", loopStore, { connectionId: scope.connectionId, serverId: scope.serverId }).catch(() => null);
    if (!result?.alreadyUnwatched) {
      stats.unwatchedApplied += 1; stats.historyChanged = true;
      await deps.recordSyncHistory(unwatchMedia, result.summary, "unwatched").catch(() => null);
    }
    saveUnplayedObs(ctx, parsed, "manual", { progressUpdatedAt: nowIso });
    return { action: "unwatched_applied", result };
  }

  // No confirmed prior watched state (or local playstate is not watched): NEVER emit an unwatch.
  if (!deferProgressClear && priorObservation?.positionSeconds > 0) return reconcileClearedProgress(ctx, parsed, priorObservation, playstate);
  const keepPos = (deferProgressClear || inProgressContentIds?.has(contentId)) && priorObservation?.positionSeconds > 0 ? priorObservation.positionSeconds : 0;
  saveUnplayedObs(ctx, parsed, priorObservation?.lastSource || "baseline", { positionSeconds: keepPos, progressUpdatedAt: userState.progressUpdatedAt || priorObservation?.progressUpdatedAt || null });
  return { action: "baseline_unwatched" };
}

async function reconcileObservedMediaItem(ctx, parsed, opts = {}) {
  const { scope, deps, nowIso, stats } = ctx;
  if (!parsed?.contentId || !["movie", "episode"].includes(parsed.mediaType)) return { action: "skipped_unsupported" };
  stats.observed += 1;
  const priorObservation = deps.getSiloStateObservation({ ...scopeKey(scope), contentId: parsed.contentId }, repoOpts(deps));
  if (!parsed.media.isValid) {
    saveObservation(ctx, parsed, {
      played: parsed.userState.played, confirmedPlayedAt: parsed.userState.played ? (priorObservation?.confirmedPlayedAt || nowIso) : null,
      positionSeconds: parsed.userState.positionSeconds, durationSeconds: parsed.userState.durationSeconds || null,
      progressUpdatedAt: parsed.userState.progressUpdatedAt || null, lastSource: "unresolved",
    });
    return { action: "skipped_invalid_media" };
  }
  const playstate = await deps.getPlaystateForMedia(parsed.media).catch(() => null);
  if (!parsed.userState.playedKnown) {
    if (parsed.userState.positionSeconds > 0) {
      if (opts.deferProgressUpdate && opts.deferredProgressItems) {
        opts.deferredProgressItems.push({ parsed, priorObservation });
        return { action: "deferred_progress" };
      }
      return reconcileObservedProgress(ctx, parsed, priorObservation, playstate);
    }
    return { action: "skipped_unknown_state" };
  }
  const existingWatch = await deps.findWatchedByAnyMediaKey(parsed.media, parsed.userState.played ? namesDifferToRecognise : namesDifferToChange).catch(() => null);
  return parsed.userState.played
    ? reconcilePlayedItem(ctx, parsed, priorObservation, playstate, existingWatch, Boolean(opts.isExplicitEvent))
    : reconcileUnplayedItem(ctx, parsed, priorObservation, playstate, existingWatch, opts);
}

function fetchDetailSafely(ctx, contentId) {
  return ctx.deps.fetchSiloCatalogItemDetail(siloApiOpts(ctx, { contentId })).catch((err) => {
    if (isSiloAuthError(err)) throw err;
    return null;
  });
}

function saveSeriesRollupObs(ctx, seriesId, libraryId, { played, watchedCount, unplayedCount }, priorObs, lastSource) {
  ctx.deps.upsertSiloStateObservation({
    ...scopeKey(ctx.scope), contentId: seriesId, mediaType: "series", seriesId, libraryId: libraryId || null,
    played, watchedCount, unplayedCount,
    confirmedPlayedAt: played ? (priorObs?.confirmedPlayedAt || ctx.nowIso) : null,
    observedAt: ctx.nowIso, lastSource,
  }, repoOpts(ctx.deps));
}

function validateEntryScope(connection, config, options, deps) {
  if (deps.isAuthoritativeRestoreActive()) return { skip: { ok: true, skipped: true, reason: "restore_active", stats: createReconcileStats() } };
  const scope = extractConnectionScope(connection);
  if (scope.disabled || !scope.connectionId || !scope.serverId || !scope.profileId || !scope.baseUrl || !scope.apiKey) {
    return { skip: { ok: true, skipped: true, reason: "incomplete_connection", stats: createReconcileStats() } };
  }
  const effectiveConfig = effectiveConfigWithConnection(config, connection);
  const libScope = resolveSiloScopedLibraryIds(connection, effectiveConfig, options);
  if (!libScope.scopedIds.length) {
    return { skip: { ok: true, skipped: true, reason: libScope.reason || "empty_library_scope", stats: createReconcileStats() } };
  }
  return { scope, effectiveConfig, libScope };
}

async function reconcileSiloSeries(ctx, seriesItem, { libraryId = "", isExplicitEvent = false, observedContentIds = null, deferProgressClear = false, deferProgressUpdate = false, deferredProgressItems = null, inProgressContentIds = null } = {}) {
  const { scope, deps, stats } = ctx;
  const seriesId = cleanString(seriesItem?.content_id ?? seriesItem?.contentId ?? seriesItem?.id);
  if (!seriesId) return { action: "skipped_missing_series_id" };
  const seasonsRes = await deps.fetchSiloSeriesSeasons(siloApiOpts(ctx, { seriesId, libraryId }));
  if (seasonsRes?.notFound) return { action: "series_not_found" };

  stats.seriesExpanded += 1;
  const seenSeasons = new Set();
  const pause = createLoopPause();
  let watchedCount = 0, unplayedCount = 0;
  for (const season of Array.isArray(seasonsRes?.items) ? seasonsRes.items : []) {
    const seasonNumber = seasonNumberFromSeasonItem(season);
    if (seasonNumber === null || seenSeasons.has(seasonNumber)) continue;
    seenSeasons.add(seasonNumber);
    const epRes = await deps.fetchSiloSeasonEpisodes(siloApiOpts(ctx, { seriesId, seasonNumber, libraryId }));
    if (epRes?.notFound) continue;
    for (const rawEp of Array.isArray(epRes?.items) ? epRes.items : []) {
      await pause();
      const ep = { ...rawEp, type: rawEp?.type || "episode", series_id: rawEp?.series_id || seriesId, season_number: rawEp?.season_number ?? rawEp?.seasonNumber ?? seasonNumber, ...(seasonNumber === 0 ? { is_specials: true } : {}) };
      const parsed = buildSiloMediaFromItem(ep, { scope, libraryId, series: seriesItem });
      if (!parsed.contentId) continue;
      if (observedContentIds) observedContentIds.set(parsed.contentId, parsed);
      if (parsed.userState.played) watchedCount += 1;
      else unplayedCount += 1;
      await reconcileObservedMediaItem(ctx, parsed, { isExplicitEvent, deferProgressClear, deferProgressUpdate, deferredProgressItems, inProgressContentIds });
    }
  }

  const us = extractSiloUserState(seriesItem);
  const rollup = {
    watchedCount: us.watchedCount !== null ? us.watchedCount : watchedCount,
    unplayedCount: us.unplayedCount !== null ? us.unplayedCount : unplayedCount,
  };
  rollup.played = Boolean(us.played || (rollup.watchedCount > 0 && rollup.unplayedCount === 0));
  saveSeriesRollupObs(ctx, seriesId, libraryId, rollup, null, isExplicitEvent ? "manual" : "baseline");
  return { action: "series_reconciled", seriesId, ...rollup };
}

function shouldExpandSeriesRollup(seriesItem, priorSeriesObs, { forceExpandSeries = false, hasInProgressEpisode = false } = {}) {
  if (forceExpandSeries || hasInProgressEpisode) return true;
  const us = extractSiloUserState(seriesItem);
  if (!priorSeriesObs) return Boolean(us.played || us.watchedCount === null || us.watchedCount > 0);
  return Boolean(priorSeriesObs.played) !== Boolean(us.played)
    || (us.watchedCount !== null && priorSeriesObs.watchedCount !== us.watchedCount)
    || (us.unplayedCount !== null && priorSeriesObs.unplayedCount !== us.unplayedCount);
}

async function resolveTargetLibraryScope(ctx, item, { eventLibraryId = "", priorObservation = null, scopedIdSet, scopedIds }) {
  const { scope, deps, timeoutMs } = ctx;
  const directLibId = cleanString(item?.library_id ?? item?.libraryId ?? eventLibraryId ?? priorObservation?.libraryId ?? "");
  if (directLibId) return { allowed: scopedIdSet.has(directLibId), libraryId: directLibId };

  const targetContentId = cleanString(item?.content_id ?? item?.contentId ?? item?.id);
  const targetSeriesId = cleanString(item?.series_id ?? item?.seriesId);
  if (targetSeriesId) {
    const seriesObs = deps.getSiloStateObservation({ ...scopeKey(scope), contentId: targetSeriesId }, repoOpts(deps));
    if (seriesObs?.libraryId) return { allowed: scopedIdSet.has(seriesObs.libraryId), libraryId: seriesObs.libraryId };
  }
  for (const libId of scopedIds) {
    const page = await deps.fetchSiloPaged(scope.baseUrl, scope.apiKey, {
      path: "/api/v2/catalog", query: { library_id: libId, limit: DEFAULT_CATALOG_LIMIT },
      profileId: scope.profileId, maxPages: DEFAULT_MAX_PAGES, timeoutMs, fetchImpl: deps.fetchImpl,
    });
    const hit = (Array.isArray(page?.items) ? page.items : []).some((entry) => {
      const id = cleanString(entry?.content_id ?? entry?.contentId ?? entry?.id);
      return Boolean(id && (id === targetContentId || (targetSeriesId && id === targetSeriesId)));
    });
    if (hit) return { allowed: true, libraryId: libId };
  }
  return { allowed: false, libraryId: "" };
}

function handleAuthFailure(error, scope, deps, label) {
  const status = Number(error?.status ?? error?.statusCode ?? 0) || 401;
  const code = cleanString(error?.code) || (status === 403 ? "SILO_FORBIDDEN" : "SILO_UNAUTHORIZED");
  const message = cleanString(error?.message) || "Silo credentials rejected";
  deps.logger(`Silo state reconciler (${scope.connectionId || "silo"}): ${label} auth failed (${status} ${code}): ${message}`);
  if (deps.onAuthError) { try { deps.onAuthError({ connectionId: scope.connectionId, serverId: scope.serverId, profileId: scope.profileId, status, code, error }); } catch { /* ignore */ } }
  return { ok: false, authError: true, status, code, error: message, connectionId: scope.connectionId, serverId: scope.serverId, profileId: scope.profileId };
}

export async function handleSiloUserStateEvent(connection, eventData, config = {}, loopStore = null, options = {}) {
  const deps = buildDeps(options);
  const payload = eventData?.data && typeof eventData.data === "object" ? eventData.data : (eventData || {});
  const entry = validateEntryScope(connection, config, options, deps);
  if (entry.skip) return entry.skip;
  const { scope, effectiveConfig, libScope } = entry;

  const eventProfileId = cleanString(payload.profile_id ?? payload.profileId);
  if (eventProfileId && eventProfileId !== scope.profileId) return { ok: true, skipped: true, reason: "profile_mismatch" };
  const contentId = cleanString(payload.content_id ?? payload.contentId ?? payload.item_id ?? payload.itemId);
  const eventSeriesId = cleanString(payload.series_id ?? payload.seriesId);
  if (!contentId && !eventSeriesId) return { ok: true, skipped: true, reason: "missing_content_id" };
  const change = cleanString(payload.change ?? payload.change_type ?? payload.changeType ?? "").toLowerCase();
  const eventLibraryId = cleanString(payload.library_id ?? payload.libraryId);

  const ctx = await buildContext(connection, effectiveConfig, loopStore, options, deps);
  try {
    const primaryId = contentId || eventSeriesId;
    let detailRes = await deps.fetchSiloCatalogItemDetail(siloApiOpts(ctx, { contentId: primaryId }));
    let detail = detailRes?.notFound ? null : detailRes?.item;
    if (!detail && eventSeriesId && eventSeriesId !== primaryId) {
      detailRes = await deps.fetchSiloCatalogItemDetail(siloApiOpts(ctx, { contentId: eventSeriesId }));
      detail = detailRes?.notFound ? null : detailRes?.item;
    }
    if (!detail) return { ok: true, skipped: true, reason: "item_not_found", stats: ctx.stats };

    const detailType = normalizeItemType(detail.type ?? detail.media_type ?? detail.kind);
    const priorObs = deps.getSiloStateObservation({ ...scopeKey(scope), contentId: primaryId }, repoOpts(deps));
    const membership = await resolveTargetLibraryScope(ctx, detail, { eventLibraryId, priorObservation: priorObs, scopedIdSet: libScope.scopedIdSet, scopedIds: libScope.scopedIds });
    if (!membership.allowed) { ctx.stats.skippedOutOfScope += 1; return { ok: true, skipped: true, reason: "outside_library_scope", stats: ctx.stats }; }

    const shouldExpandAsSeries = Boolean(detailType === "series" || detailType === "season" || (eventSeriesId && !(detailType === "episode" && change === "progress")));
    let outcome;
    if (shouldExpandAsSeries) {
      const targetSeriesId = eventSeriesId || cleanString(detail.series_id ?? detail.seriesId) || primaryId;
      let seriesItem = detailType === "series" && cleanString(detail.content_id ?? detail.id) === targetSeriesId ? detail : null;
      if (!seriesItem) seriesItem = (await deps.fetchSiloCatalogItemDetail(siloApiOpts(ctx, { contentId: targetSeriesId })))?.item || { content_id: targetSeriesId, type: "series", library_id: membership.libraryId };
      outcome = await reconcileSiloSeries(ctx, seriesItem, { libraryId: membership.libraryId, isExplicitEvent: true });
    } else if (detailType === "episode") {
      const parentSeriesId = cleanString(detail.series_id ?? detail.seriesId);
      const parentSeries = parentSeriesId ? (await fetchDetailSafely(ctx, parentSeriesId))?.item || null : null;
      outcome = await reconcileObservedMediaItem(ctx, buildSiloMediaFromItem(detail, { scope, libraryId: membership.libraryId, series: parentSeries }), { isExplicitEvent: true });
    } else if (detailType === "movie") {
      outcome = await reconcileObservedMediaItem(ctx, buildSiloMediaFromItem(detail, { scope, libraryId: membership.libraryId }), { isExplicitEvent: true });
    } else {
      outcome = { action: "skipped_unsupported_type" };
    }

    if (ctx.stats.historyChanged) await deps.invalidateHistoryDerivedCaches("handleSiloUserStateEvent").catch(() => null);
    return { ok: true, skipped: false, outcome, stats: ctx.stats };
  } catch (error) {
    if (isSiloAuthError(error)) return handleAuthFailure(error, scope, deps, "user_state event");
    throw error;
  }
}

export async function reconcileSiloStateForConnection(connection, config = {}, loopStore = null, options = {}) {
  const deps = buildDeps(options);
  const entry = validateEntryScope(connection, config, options, deps);
  if (entry.skip) return entry.skip;
  const { scope, effectiveConfig } = entry;

  const ctx = await buildContext(connection, effectiveConfig, loopStore, options, deps);
  let snapshotRecorder = null;
  let snapshotReported = false;
  let homeSectionId = "";
  let homeLayoutComplete = false;
  const collectedCandidates = [];
  const onCandidates = (candidates) => {
    if (Array.isArray(candidates) && candidates.length) collectedCandidates.push(...candidates);
  };
  const reportNativeSnapshot = async (items, complete) => {
    snapshotReported = true;
    try { await snapshotRecorder?.({ items, complete }); } catch { /* snapshots must not interrupt reconciliation */ }
  };
  const startSnapshot = (sectionId, scopedLibraryIds) => {
    if (typeof options.onNativeResumeSnapshotStart !== "function") return;
    try {
      snapshotRecorder = options.onNativeResumeSnapshotStart({
        connectionId: scope.connectionId, serverId: scope.serverId, baseUrl: scope.baseUrl,
        profileId: scope.profileId, scopedLibraryIds, homeSectionId: sectionId, onCandidates,
      });
    } catch { snapshotRecorder = null; }
  };
  try {
    let accessibleLibraryIds = null;
    if (typeof deps.fetchSiloUserLibraries === "function" && options.skipLibraryDiscovery !== true) {
      const libs = await deps.fetchSiloUserLibraries(scope.baseUrl, scope.apiKey, { profileId: scope.profileId, timeoutMs: ctx.timeoutMs, fetchImpl: deps.fetchImpl });
      accessibleLibraryIds = (Array.isArray(libs) ? libs : []).map((lib) => cleanString(lib?.id)).filter(Boolean);
    }
    const libScope = resolveSiloScopedLibraryIds(connection, effectiveConfig, { ...options, ...(accessibleLibraryIds !== null ? { accessibleLibraryIds } : {}) });
    if (typeof options.onNativeResumeSnapshotStart === "function") {
      try {
        const section = await deps.fetchSiloContinueWatchingSection(siloApiOpts(ctx));
        homeSectionId = cleanString(section?.sectionId);
        homeLayoutComplete = Boolean(homeSectionId);
      } catch { homeLayoutComplete = false; }
      startSnapshot(homeSectionId || "unresolved", libScope.scopedIds);
    }
    if (!libScope.scopedIds.length) {
      await reportNativeSnapshot([], false);
      return { ok: true, skipped: true, reason: libScope.reason || "empty_library_scope", stats: ctx.stats };
    }

    const progressRes = await deps.fetchAllSiloProgress(siloApiOpts(ctx, { status: "in_progress" }));
    const rawProgressItems = Array.isArray(progressRes?.items) ? progressRes.items : [];
    let nativeSnapshotIds = null;
    const inProgressSeriesIds = new Set(), inProgressContentIds = new Set();
    const inProgressById = new Map();
    for (const p of rawProgressItems) {
      const entryItem = p?.item && typeof p.item === "object" ? { ...p.item, ...p } : p;
      const cid = cleanString(entryItem?.content_id ?? entryItem?.contentId ?? entryItem?.media_item_id ?? entryItem?.id);
      const sid = cleanString(entryItem?.series_id ?? entryItem?.seriesId);
      const entryProfileId = cleanString(entryItem?.profile_id ?? entryItem?.profileId);
      if (cid) {
        inProgressContentIds.add(cid);
        if (!entryProfileId || entryProfileId === scope.profileId) inProgressById.set(cid, entryItem);
      }
      if (sid) inProgressSeriesIds.add(sid);
    }

    const catalogByContentId = new Map(), seriesById = new Map(), observedContentIds = new Map();
    const catalogCompleteLibraryIds = new Set();
    const deferredProgressItems = [];
    const deferProgressUpdate = Boolean(snapshotRecorder);
    // Local database work resolves without giving the event loop a turn.
    const pause = createLoopPause();
    for (const libId of libScope.scopedIds) {
      const page = await deps.fetchSiloPaged(scope.baseUrl, scope.apiKey, {
        path: "/api/v2/catalog", query: { library_id: libId, limit: options.catalogLimit || DEFAULT_CATALOG_LIMIT },
        profileId: scope.profileId, maxPages: options.maxPages || DEFAULT_MAX_PAGES, timeoutMs: ctx.timeoutMs, fetchImpl: deps.fetchImpl,
      });
      if (page && Object.hasOwn(page, "nextCursor") && !page.nextCursor) catalogCompleteLibraryIds.add(libId);
      for (const rawItem of Array.isArray(page?.items) ? page.items : []) {
        await pause();
        const item = { ...rawItem, library_id: libId };
        const contentId = cleanString(item.content_id ?? item.contentId ?? item.id);
        const itemType = normalizeItemType(item.type ?? item.media_type ?? item.kind);
        if (!contentId || !itemType) continue;
        catalogByContentId.set(contentId, item);

        if (itemType === "movie" || itemType === "episode") {
          const parsed = buildSiloMediaFromItem(item, { scope, libraryId: libId });
          observedContentIds.set(contentId, parsed);
          await reconcileObservedMediaItem(ctx, parsed, { deferProgressClear: true, deferProgressUpdate, deferredProgressItems, inProgressContentIds });
        } else if (itemType === "series") {
          seriesById.set(contentId, item);
          const priorSeriesObs = deps.getSiloStateObservation({ ...scopeKey(scope), contentId }, repoOpts(deps));
          if (shouldExpandSeriesRollup(item, priorSeriesObs, { forceExpandSeries: Boolean(options.forceExpandSeries), hasInProgressEpisode: inProgressSeriesIds.has(contentId) })) {
            await reconcileSiloSeries(ctx, item, { libraryId: libId, observedContentIds, deferProgressClear: true, deferProgressUpdate, deferredProgressItems, inProgressContentIds });
          } else {
            saveSeriesRollupObs(ctx, contentId, libId, extractSiloUserState(item), priorSeriesObs, priorSeriesObs?.lastSource || "baseline");
          }
        }
      }
    }

    const resolvedLibraryIds = new Map();
    const pendingProgressEntries = [];
    for (const rawEntry of rawProgressItems) {
      await pause();
      let entryItem = rawEntry?.item && typeof rawEntry.item === "object" ? { ...rawEntry.item, ...rawEntry } : rawEntry;
      const cid = cleanString(entryItem?.content_id ?? entryItem?.contentId ?? entryItem?.media_item_id ?? entryItem?.id);
      if (!cid) continue;
      const entryProfileId = cleanString(entryItem?.profile_id ?? entryItem?.profileId);
      if (entryProfileId && entryProfileId !== scope.profileId) continue;

      const catalogMatch = catalogByContentId.get(cid) || null;
      const existingObs = deps.getSiloStateObservation({ ...scopeKey(scope), contentId: cid }, repoOpts(deps));
      let sid = cleanString(entryItem?.series_id ?? entryItem?.seriesId ?? catalogMatch?.series_id ?? existingObs?.seriesId);
      let libId = cleanString(entryItem?.library_id ?? entryItem?.libraryId ?? catalogMatch?.library_id ?? (sid ? seriesById.get(sid)?.library_id : "") ?? existingObs?.libraryId ?? "");
      if (!libId && !catalogMatch) {
        const detail = (await fetchDetailSafely(ctx, cid))?.item;
        if (detail) {
          entryItem = { ...detail, ...entryItem };
          sid = sid || cleanString(detail.series_id ?? detail.seriesId);
          libId = cleanString(detail.library_id ?? detail.libraryId ?? (sid ? seriesById.get(sid)?.library_id : ""));
        }
      }
      if (libId) {
        const known = resolvedLibraryIds.get(cid) || new Set();
        known.add(libId);
        resolvedLibraryIds.set(cid, known);
      }
      if (!libId || !libScope.scopedIdSet.has(libId)) { ctx.stats.skippedOutOfScope += 1; continue; }

      const parsed = buildSiloMediaFromItem(catalogMatch ? { ...catalogMatch, ...entryItem, library_id: libId } : { ...entryItem, library_id: libId }, { scope, libraryId: libId, series: sid ? (seriesById.get(sid) || null) : null });
      if (!parsed.media.isValid || parsed.userState.played || parsed.userState.positionSeconds <= 0) continue;
      observedContentIds.set(cid, parsed);
      pendingProgressEntries.push({ parsed, existingObs });
    }

    const homeItemById = new Map();
    if (homeLayoutComplete) {
      try {
        const home = await deps.fetchSiloHomeSectionItems(siloApiOpts(ctx, { sectionId: homeSectionId }));
        const catalogReadsComplete = libScope.scopedIds.every((id) => catalogCompleteLibraryIds.has(id));
        if (home?.complete === true && catalogReadsComplete && Array.isArray(home.items)) {
          const scopedHomeItems = home.items.map((item) => ({ ...(item?.item && typeof item.item === "object" ? item.item : {}), ...item }));
          const needsMembership = scopedHomeItems.filter((item) => {
            const id = cleanString(item?.content_id ?? item?.contentId ?? item?.media_item_id ?? item?.mediaItemId ?? item?.id);
            const directLibrary = cleanString(item?.library_id ?? item?.libraryId);
            const catalogLibrary = cleanString(catalogByContentId.get(id)?.library_id ?? catalogByContentId.get(id)?.libraryId);
            const resolved = resolvedLibraryIds.get(id);
            return !directLibrary && !catalogLibrary && !(resolved instanceof Set && resolved.size === 1);
          });
          await runWithConcurrency(needsMembership, async (item) => {
            const id = cleanString(item?.content_id ?? item?.contentId ?? item?.media_item_id ?? item?.mediaItemId ?? item?.id);
            if (!id) return;
            const membership = await deps.fetchSiloCatalogItemMembership(siloApiOpts(ctx, {
              contentId: id, selectedLibraryIds: libScope.scopedIds,
            })).catch(() => null);
            const libraryId = cleanString(membership?.libraryId);
            const resolved = resolvedLibraryIds.get(id);
            if (libraryId && (!(resolved instanceof Set) || (resolved.size === 1 && resolved.has(libraryId)))) item.library_id = libraryId;
          }, 4);
          for (const item of scopedHomeItems) {
            const id = cleanString(item?.content_id ?? item?.contentId ?? item?.media_item_id ?? item?.mediaItemId ?? item?.id);
            if (id) homeItemById.set(id, item);
          }
          nativeSnapshotIds = scopedNativeHomeIds(scopedHomeItems, {
            profileId: scope.profileId,
            scopedLibraryIds: libScope.scopedIds,
            catalogByContentId,
            resolvedLibraryIds,
          });
        }
      } catch { nativeSnapshotIds = null; }
    }

    const snapshotItems = Array.isArray(nativeSnapshotIds)
      ? nativeSnapshotIds.map((cid) => ({
        ...(catalogByContentId.get(cid) || {}),
        ...(inProgressById.get(cid) || {}),
        ...(homeItemById.get(cid) || {}),
        id: cid,
        provider_item_id: cid,
        content_id: cid,
      }))
      : [];
    await reportNativeSnapshot(snapshotItems, nativeSnapshotIds !== null);

    if (options.processRemovalCandidates === true && collectedCandidates.length > 0) {
      const { confirmed } = await deps.corroborateRemovalCandidates({
        provider: "silo",
        conn: connection,
        candidates: collectedCandidates,
        config: effectiveConfig,
        context: { inProgressById, catalogByContentId, resolvedLibraryIds, scopedLibraryIds: libScope.scopedIds },
      }).catch(() => ({ confirmed: [] }));
      for (const confirmedItem of confirmed) {
        await pause();
        await deps.applyConfirmedContinueWatchingRemoval({
          ...confirmedItem,
          config: effectiveConfig,
          logger: deps.logger,
          dispatchNow: true,
          lane: ctx.lane,
        }).catch((error) => deps.logger(`Silo continue watching removal sync error: ${error?.message || error}`));
      }
    }

    for (const { parsed, priorObservation } of deferredProgressItems) {
      await pause();
      await reconcileObservedProgress(ctx, parsed, priorObservation, await deps.getPlaystateForMedia(parsed.media).catch(() => null));
    }
    for (const { parsed, existingObs } of pendingProgressEntries) {
      await pause();
      await reconcileObservedProgress(ctx, parsed, existingObs, await deps.getPlaystateForMedia(parsed.media).catch(() => null));
    }

    if (!progressRes?.truncated) {
      for (const priorObs of deps.listSiloInProgressObservations(scopeKey(scope), repoOpts(deps))) {
        await pause();
        if (inProgressContentIds.has(priorObs.contentId)) continue;
        if (priorObs.libraryId && !libScope.scopedIdSet.has(priorObs.libraryId)) continue;
        let parsed = observedContentIds.get(priorObs.contentId) || null;
        if (!parsed) {
          const detail = (await fetchDetailSafely(ctx, priorObs.contentId))?.item;
          if (!detail) continue;
          parsed = buildSiloMediaFromItem(detail, { scope, libraryId: priorObs.libraryId || "", series: priorObs.seriesId ? (seriesById.get(priorObs.seriesId) || null) : null });
        }
        if (!parsed.media.isValid || parsed.userState.played || parsed.userState.positionSeconds > 0) continue;
        await reconcileClearedProgress(ctx, parsed, priorObs, await deps.getPlaystateForMedia(parsed.media).catch(() => null));
      }
    }

    if (ctx.stats.historyChanged) await deps.invalidateHistoryDerivedCaches("reconcileSiloStateForConnection").catch(() => null);
    return { ok: true, skipped: false, connectionId: scope.connectionId, serverId: scope.serverId, profileId: scope.profileId, scopedLibraryIds: libScope.scopedIds, stats: ctx.stats };
  } catch (error) {
    if (!snapshotReported) await reportNativeSnapshot([], false);
    if (isSiloAuthError(error)) return handleAuthFailure(error, scope, deps, "state reconcile");
    throw error;
  }
}

export async function reconcileSiloState(config = {}, loopStore = null, options = {}) {
  const deps = buildDeps(options);
  if (deps.isAuthoritativeRestoreActive()) return { ok: true, skipped: true, reason: "restore_active", connections: [] };
  const connections = Array.isArray(options.connections) ? options.connections : listEffectiveServerConnections(config, { provider: "silo", includeDisabled: false });
  if (!connections.length) return { ok: true, skipped: true, reason: "no_silo_connections", connections: [] };
  const results = [];
  for (const conn of excludeConnections(connections, options.excludedConnectionIds)) {
    try { results.push(await reconcileSiloStateForConnection(conn, config, loopStore, { ...options, totalSiloConnections: connections.length })); }
    catch (error) {
      const scope = extractConnectionScope(conn);
      deps.logger(`Silo state reconciler (${scope.connectionId || "silo"}): reconcile failed: ${error?.message || error}`);
      results.push({ ok: false, authError: isSiloAuthError(error), error: error?.message || String(error), connectionId: scope.connectionId, serverId: scope.serverId, profileId: scope.profileId });
    }
  }
  return { ok: results.every((r) => r.ok !== false), skipped: false, connections: results };
}
