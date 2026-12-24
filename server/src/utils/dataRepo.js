import { createHistoryMutations } from "./historyMutations.js";
import { createHistoryInserts } from "./historyInserts.js";
import { createWatchDateRepository, MEDIA_SERVER_HISTORY_SOURCES } from "./watchDateRepository.js";
import {
  selectMoviesStmt, selectByIdStmt, selectByMediaKeyStmt, selectEpisodesByShowLowerStmt,
  selectAllEpisodesStmt, deletePlaystateByKeyStmt,
} from "./watchHistoryStatements.js";
import { createLibraryGrouping } from "./libraryGrouping.js";
import { compactEpisode, createLibraryQueries } from "./libraryQueries.js";
import { createHistoryArtworkRepository, deletePosterCacheByMediaKeySync } from "./historyArtworkRepository.js";
import {
  cleanString, emptyToNull, numberOrNull, normalizeMediaType, normalizeWatchMediaType,
  normalizeKeyPart, canonicalTitleKey, canonicalShowTitleKey, showTitleFrom, mediaKeyFor,
} from "./mediaRecordIdentity.js";
import { createPlaybackProgressRepository, playbackProgressPercent } from "./playbackProgressRepository.js";
import crypto from "node:crypto";
import { trackerImportSource } from "./trackers/registry.js";
import { createDispatchTelemetry, parseDispatchTelemetry, serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";
import {
  db, getDataVersion, getProgressVersion, bumpDataVersion, dataVersionTrigger, parseJson,
  toJson, transaction,
} from "../db.js";
import { recordCacheRebuild, timeCacheRebuild, timeCacheRebuildAsync } from "./cacheTelemetry.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { getCachedTmdbDetails, getTmdbDetails, getTmdbSeason, queueTmdbMetadataWarmup } from "./tmdbGateway.js";
import { assertOrderInsert } from "./episodeOrder.js";
import {
  buildWatchProvenance, normalizeProviderOverrides, normalizeWatchProvenance,
  withPlayedFlagMarker,
} from "./watchProvenance.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { remoteEpisodeImportError } from "./episodeImportGuard.js";
import { episodeNameFromSeason, isPlaceholderEpisodeTitleValue, resolvedEpisodeTitleForRecord } from "./episodeTitleRepair.js";
import { getCanonicalPosterUrl, getCanonicalSeasonPosterUrls, saveCanonicalPoster } from "./mediaArtwork.js";
import {
  initShowProgressCache, getCachedShowProgress, clearCachedShowProgress,
  queueShowProgressUpdate, flushShowProgressUpdates,
} from "./showProgressCache.js";
import {
  decodeStoredWatchTitle as decodeBasicHtmlEntities,
  episodeCoordinatesFromStoredTitle as episodeCoordinatesFromTitleWithLegacyRepair,
  persistedWatchDerivedFields, repairedStoredEpisodeTitle as repairedEpisodeTitle,
} from "./watchDerivedFields.js";
import { yieldToEventLoop } from "./eventLoop.js";
import { brandEnv } from "./brandEnv.js";
import { historyCaches, selectTvPreviewRows } from "./historyCacheState.js";
import { isImportDayDate } from "./unknownWatchDate.js";
import { createPlaystateRepository } from "./playstateRepository.js";
import { createHistoryRepairs } from "./historyRepairs.js";
import { seriesIdentityProfilesForShowTitle } from "./historySeriesIdentity.js";
import { createSeriesRepairs } from "./seriesRepairs.js";

export { deletePosterCacheByMediaKey } from "./historyArtworkRepository.js";

















export { normalizeMediaType, canonicalTitleKey, canonicalShowTitleKey, showTitleFrom, mediaKeyFor };







export { listPlaybackProgressRowsForReplay, countPlaybackProgressRows } from "./playbackProgressRepository.js";


































// Initialize TV show progress cache on startup
initShowProgressCache().catch((err) => {
  console.error("[dataRepo] Failed to initialize show progress cache", err);
});


const MAX_HISTORY_LIMIT = 25000;
const HISTORY_VISIBILITY_CACHE_VERSION = 4;

function assertRestoreWriteAllowed(source = "", { allowDuringRestore = false } = {}) {
  // An explicit manual unwatch is allowed to commit its local canonical marker
  // while a restore owns outbound projection. Its pending telemetry is then
  // picked up by the scheduler once the restore fence is released.
  if (allowDuringRestore) return;
  const normalizedSource = String(source || "").trim().toLowerCase();
  if (normalizedSource.startsWith("restore")) return;
  // A user's own watched-status edit is never refused because a restore or sync
  // owns outbound projection; only automated writes wait behind the fence.
  if (normalizedSource === "manual") return;
  if (!isAuthoritativeRestoreActive()) return;
  const error = new Error("An authoritative watch-history restore is active; watch-state writes are paused until it completes.");
  error.code = "RESTORE_ACTIVE";
  throw Object.assign(error, { status: 409 });
}

// The browser's change contract, deliberately broader than the derived-cache
// generation. A resume-position write no longer invalidates any history-derived
// cache, but an open page still has to notice it, so this aggregates both
// generations: it advances for everything it advanced for before the split.
export async function getHistoryCacheVersion() {
  // A sum, not a dotted pair: the browser parses this with Number(), where
  // "5.10" and "5.1" are the same value. Both generations only ever increase,
  // so their sum increases on every bump of either and never collides in time.
  return getDataVersion() + getProgressVersion();
}

// Advance the browser-facing change contract without flushing expensive
// derived show metadata. Batch importers use this after each committed item so
// open pages can update immediately, then perform one full derived-cache flush
// when the batch is complete.
export function signalHistoryDataChanged() {
  return bumpDataVersion();
}

// --- Watch history row mapping --------------------------------------------
// Uncapped deliberately. This previously read only the newest 25,000 rows, and
// everything derived from it inherited that ceiling: above it a show whose
// episodes were all older simply vanished from the TV Shows list, with no
// error. `selectMoviesStmt` below has always been uncapped for the same
// reason. Stats deliberately reuses this same uncapped cache so its lifetime
// totals remain truthful above the API pagination safety limit.
const selectAllHistoryStmt = db.prepare("SELECT * FROM watch_history ORDER BY watched_at DESC");
const selectDashboardPreviewHistoryStmt = db.prepare(`
  SELECT id, title, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id,
    season, episode, poster_url, sync_action, sync_dispatch_telemetry,
    watch_provenance, media_key, show_title, episode_title, created_at, updated_at
  FROM watch_history
  ORDER BY watched_at DESC
`);
const selectRecentStmt = db.prepare("SELECT * FROM watch_history ORDER BY watched_at DESC LIMIT ?");
const selectRecentlyUpdatedStmt = db.prepare("SELECT * FROM watch_history ORDER BY updated_at DESC, created_at DESC LIMIT ?");
const selectEpisodeCoordinatesStmt = db.prepare(`
  SELECT * FROM watch_history WHERE media_type = 'episode'
    AND COALESCE(season, 0) = ? AND COALESCE(episode, 0) = ?
`);
db.exec(`CREATE TABLE IF NOT EXISTS show_merge_history (
  id TEXT PRIMARY KEY,
  source_title TEXT NOT NULL,
  target_title TEXT NOT NULL,
  rows_json TEXT NOT NULL,
  merged_at INTEGER NOT NULL,
  reverted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_show_merge_history_target ON show_merge_history(target_title, merged_at DESC);`);
db.exec(`CREATE TABLE IF NOT EXISTS deleted_watch_suppressions (
  source TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  watched_at TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY (source, identity_key, watched_at)
);
CREATE INDEX IF NOT EXISTS idx_deleted_watch_suppressions_date ON deleted_watch_suppressions(watched_at);`);
const insertShowMergeStmt = db.prepare("INSERT INTO show_merge_history (id, source_title, target_title, rows_json, merged_at) VALUES (?, ?, ?, ?, ?)");
const listShowMergesStmt = db.prepare("SELECT id, source_title, target_title, merged_at, reverted_at FROM show_merge_history ORDER BY merged_at DESC");
const selectShowMergeStmt = db.prepare("SELECT * FROM show_merge_history WHERE id = ?");
const revertShowMergeStmt = db.prepare("UPDATE show_merge_history SET reverted_at = ? WHERE id = ? AND reverted_at IS NULL");
const deleteByMediaKeyStmt = db.prepare("DELETE FROM watch_history WHERE media_key = ?");
const findExistingStmt = db.prepare("SELECT * FROM watch_history WHERE media_key = ? AND watched_at = ? LIMIT 1");
const findWatchedBySeasonEpisodeStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ? AND sync_action = 'watched'");
const selectHistoryByMediaKeyStmt = db.prepare("SELECT * FROM watch_history WHERE media_key = ?");
const selectEpisodeHistoryByCoordinateStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ?");
const findWatchedByKeyStmt = db.prepare("SELECT * FROM watch_history WHERE media_key = ? AND sync_action = 'watched' LIMIT 1");
const findWatchedByCoordinatesStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = ? AND (season IS ? OR season = ?) AND (episode IS ? OR episode = ?) AND title_lower = ? AND sync_action = 'watched'");
const findWatchedByShowCoordinatesStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ? AND show_title_lower = ? AND sync_action = 'watched'");
const getTmdbShowDetailsStmt = db.prepare("SELECT details FROM tmdb_metadata_cache WHERE id = ?");
const getTmdbShowSummaryStmt = db.prepare("SELECT status, poster_path FROM tmdb_metadata_cache WHERE id = ?");
const getTmdbShowByTvdbStmt = db.prepare("SELECT tmdb_id, details FROM tmdb_metadata_cache WHERE id = ?");
const recoverShowTitleByTmdbStmt = db.prepare("SELECT show_title FROM watch_history WHERE media_type = 'episode' AND tmdb_id = ? AND show_title IS NOT NULL AND show_title_lower != 'unknown show' LIMIT 1");
const recoverShowTitleByTvdbStmt = db.prepare("SELECT show_title FROM watch_history WHERE media_type = 'episode' AND tvdb_id = ? AND show_title IS NOT NULL AND show_title_lower != 'unknown show' LIMIT 1");
const selectUnknownShowRowsStmt = db.prepare("SELECT id, title, tmdb_id, tvdb_id, sync_dispatch_telemetry FROM watch_history WHERE media_type = 'episode' AND show_title_lower = 'unknown show'");
// Fix Match asserts these episodes belong to a different series, so every
// provider id carried over from the old match is wrong - imdb included, not just
// tmdb. Leaving imdb behind would also keep mediaKeyFor deriving the key from it.
const rematchShowEpisodeStmt = db.prepare(`
  UPDATE watch_history
  SET tvdb_id = ?, tmdb_id = '', imdb_id = '', poster_url = NULL, logo_url = NULL,
      backdrop_url = NULL, sync_dispatch_telemetry = 'Identity updated via Fix Match. Pending outbound sync.',
      sync_dispatch_json = ?, sync_retry_count = 0, sync_next_retry_at = 0, updated_at = ?
  WHERE id = ?
`);
const updateWatchMediaKeyStmt = db.prepare("UPDATE watch_history SET media_key = ?, updated_at = ? WHERE id = ?");
const selectPlaystateKeyStmt = db.prepare("SELECT media_key FROM playstate WHERE media_key = ?");
const movePlaystateKeyStmt = db.prepare(
  `UPDATE playstate SET media_key = ?, tvdb_id = ?, tmdb_id = '', imdb_id = '', title = ?, title_lower = ?, updated_at = ?
   WHERE media_key = ?`,
);
const deleteTmdbMetadataStmt = db.prepare("DELETE FROM tmdb_metadata_cache WHERE id = ?");
const deleteTvdbMetadataStmt = db.prepare("DELETE FROM tvdb_metadata_cache WHERE id = ?");

function cachedTmdbShowDetails(tmdbId) {
  const id = cleanString(tmdbId);
  if (!id) return null;
  const row = getTmdbShowDetailsStmt.get(`tv_${id}`);
  return row?.details ? parseJson(row.details) : null;
}

// The TV Shows library needs exactly two fields per show, `status` and
// `poster_path`, but they live inside a details blob that averages 64KB for a
// TV entry in a real library. Parsing the whole blob once per show cost about
// 240ms of the shows rebuild at 1,200 shows. Both fields are mirrored into
// their own columns (migrations 27 and 29, backfilled from the stored blob
// without re-fetching anything), so the grid path reads those and only detail
// pages parse the blob.
function cachedTmdbShowSummary(tmdbId) {
  const id = cleanString(tmdbId);
  if (!id) return null;
  const summary = getTmdbShowSummaryStmt.get(`tv_${id}`);
  if (!summary) return null;
  // A row written before the columns existed, or by a build that predates them,
  // still has the fields only inside the blob. Falling back keeps the grid
  // correct during an upgrade; the row repopulates its columns the next time
  // the gateway refreshes it.
  if (summary.status == null && summary.poster_path == null) {
    const details = cachedTmdbShowDetails(id);
    if (details) return { status: details.status || null, poster_path: details.poster_path || null };
  }
  return summary;
}

function cachedShowTmdbId(...candidates) {
  for (const candidate of candidates) {
    const id = cleanString(candidate);
    if (id && cachedTmdbShowSummary(id)) return id;
  }
  return "";
}

function cachedTmdbShowIdForTvdb(tvdbId) {
  const id = cleanString(tvdbId);
  if (!id) return "";
  const row = getTmdbShowByTvdbStmt.get(`tv_tvdb_${id}`);
  const details = row?.details ? parseJson(row.details) : null;
  if (String(details?.external_ids?.tvdb_id || "") !== id) return "";
  return cleanString(row?.tmdb_id || details?.external_ids?.tmdb_id);
}

const getTvdbSeriesDetailsStmt = db.prepare("SELECT details FROM tvdb_metadata_cache WHERE id = ?");

function cachedTvdbSeriesDetails(tvdbId) {
  const id = cleanString(tvdbId);
  if (!id) return null;
  const row = getTvdbSeriesDetailsStmt.get(`series_${id}`);
  return row?.details ? parseJson(row.details) : null;
}

// A watch_history row's tvdb_id is whatever the ingest source tagged it with -
// for Plex/Emby/Jellyfin webhook rows that's the EPISODE's own TVDB id (TVDB
// assigns episodes their own numeric ids, separate from the series id), not
// the show's. Treating that as the show's series id and feeding it straight
// into a TVDB series lookup can land on a completely unrelated show whenever
// the numbers happen to collide. Only trust a candidate once it has already
// been resolved as a real series via getTvdbSeriesExtended (cached here) -
// from a search result, Fix Match, or a prior correct visit to this show -
// same tradeoff cachedShowTmdbId already makes for TMDB ids.
function cachedShowTvdbId(...candidates) {
  for (const candidate of candidates) {
    const id = cleanString(candidate);
    if (id && cachedTvdbSeriesDetails(id)) return id;
  }
  return "";
}

function firstPresent(...values) {
  return values.find((value) => value != null && value !== "");
}

export function normalizePlatformSource(value) {
  const source = cleanString(value).toLowerCase();
  if (source.startsWith("emby")) return "emby";
  if (source.startsWith("jellyfin")) return "jellyfin";
  if (source.startsWith("silo")) return "silo";
  return "plex";
}

function normalizeWatchedAt(value) {
  if (!value) return new Date().toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

const MOVIE_PART_ORDINALS = new Map([
  ["zero", "0"],
  ["one", "1"],
  ["two", "2"],
  ["three", "3"],
  ["four", "4"],
  ["five", "5"],
  ["six", "6"],
  ["seven", "7"],
  ["eight", "8"],
  ["nine", "9"],
  ["ten", "10"],
  ["viii", "8"],
  ["vii", "7"],
  ["vi", "6"],
  ["ix", "9"],
  ["iv", "4"],
  ["iii", "3"],
  ["ii", "2"],
  ["i", "1"],
]);

const MOVIE_PART_ORDINAL_PATTERN = /\b(part|pt|volume|vol)\s+(viii|vii|vi|ix|iv|iii|ii|i|zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi;

function canonicalMovieTitleKey(value) {
  const normalized = decodeBasicHtmlEntities(value)
    .trim()
    .replace(/\s+/g, " ");
  const normalizedParts = normalized.replace(MOVIE_PART_ORDINAL_PATTERN, (match, prefix, ordinal) => {
    const number = MOVIE_PART_ORDINALS.get(String(ordinal || "").toLowerCase());
    return number == null ? match : `${prefix} ${number}`;
  });
  return canonicalTitleKey(normalizedParts);
}

function stablePosterKey(value) {
  const poster = cleanString(value);
  if (!poster) return "";
  const lowered = poster.toLowerCase();
  if (lowered.includes("favicon") || lowered.includes("placeholder") || lowered.includes("no-poster")) return "";
  try {
    const url = new URL(poster);
    if (url.hostname.toLowerCase() === "image.tmdb.org") {
      return `tmdb-poster:${url.pathname.split("/").filter(Boolean).pop() || poster}`;
    }
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // Non-URL poster references are still useful when the exact value matches.
  }
  return poster;
}

function preferredShowTitle(current, candidate) {
  const existing = cleanString(current);
  const next = cleanString(candidate);
  if (!existing) return next || "Unknown Show";
  if (!next) return existing;
  if (/\(\d{4}\)\s*$/.test(existing) && !/\(\d{4}\)\s*$/.test(next)) return next;
  const existingIsAllCaps = existing === existing.toUpperCase() && /[A-Z]/.test(existing);
  const nextIsAllCaps = next === next.toUpperCase() && /[A-Z]/.test(next);
  if (existingIsAllCaps && !nextIsAllCaps) return next;
  return existing;
}

function episodeCoordinatesFromTitle(title = "") {
  return episodeCoordinatesFromTitleWithLegacyRepair(title);
}

function normalizeImportedTitle(record = {}, mediaType = "") {
  const movie = record.movie || {};
  const show = record.show || {};
  const episode = record.episode || {};

  if (mediaType === "episode") {
    // Live webhook media objects carry the resolved "Show - SxxExx" string on
    // `record.title` and the episode number on `record.episode` (not the
    // `show_title`/`episode_number` fields that Trakt/import records use), so
    // include those as fallbacks. Only rebuild when we actually have a real show
    // name â€” otherwise fall through to `record.title` so the stored title keeps
    // the correct episode coordinates and id-based recovery can still fix it.
    const showTitle = showTitleFrom(
      record.show_title ||
        show.title ||
        (typeof record.show === "string" ? record.show : "") ||
        record.title,
    );
    const season = firstPresent(record.season, episode.season);
    const episodeNumber =
      firstPresent(
        record.episode_number,
        episode.number,
        typeof record.episode === "object" ? "" : record.episode,
      );
    if (showTitle && showTitle !== "Unknown Show" && (season != null || episodeNumber != null)) {
      const seasonText = season == null ? "?" : season;
      const episodeText = episodeNumber == null ? "?" : episodeNumber;
      return `${showTitle} - S${String(seasonText).padStart(2, "0")}E${String(episodeText).padStart(2, "0")}`;
    }
  }

  return cleanString(decodeBasicHtmlEntities(
    record.title ||
      record.name ||
      record.movie_title ||
      record.show_title ||
      movie.title ||
      show.title ||
      episode.title ||
      (typeof record.show === "string" ? record.show : "") ||
      (typeof record.movie === "string" ? record.movie : "") ||
      record.Title ||
      "",
  ));
}

function resolveTelemetryFields(telemetryInput, jsonInput = null, fallbackContext = {}) {
  const connId = cleanString(fallbackContext.source_connection_id ?? fallbackContext.sourceConnectionId ?? "");
  const serverId = cleanString(fallbackContext.source_server_id ?? fallbackContext.sourceServerId ?? "");

  const attachOrigin = (parsed) => {
    if (!parsed.origin && fallbackContext.source) parsed.origin = cleanString(fallbackContext.source);
    if (!parsed.originConnectionId && connId) parsed.originConnectionId = connId;
    if (!parsed.originServerId && serverId) parsed.originServerId = serverId;
    return parsed;
  };

  if (telemetryInput && typeof telemetryInput === "object" && !Array.isArray(telemetryInput)) {
    if ("text" in telemetryInput || "json" in telemetryInput || "structured" in telemetryInput) {
      const parsed = telemetryInput.structured
        ? attachOrigin(createDispatchTelemetry(telemetryInput.structured))
        : attachOrigin(parseDispatchTelemetry(telemetryInput.json || telemetryInput.text || ""));
      const text = telemetryInput.text != null ? emptyToNull(telemetryInput.text) : emptyToNull(serializeDispatchTelemetry(parsed).text);
      const json = telemetryInput.json != null && (!connId && !serverId)
        ? (typeof telemetryInput.json === "string" ? telemetryInput.json : JSON.stringify(parsed))
        : JSON.stringify(parsed);
      return { text, json: text || telemetryInput.json != null ? json : null };
    }
    const structured = attachOrigin(createDispatchTelemetry(telemetryInput));
    const { text, json } = serializeDispatchTelemetry(structured);
    return { text: emptyToNull(text), json: emptyToNull(text) ? json : null };
  }

  const text = emptyToNull(telemetryInput);
  if (jsonInput != null) {
    const parsed = attachOrigin(parseDispatchTelemetry(jsonInput));
    return {
      text: text || emptyToNull(serializeDispatchTelemetry(parsed).text),
      json: JSON.stringify(parsed),
    };
  }
  if (!text) return { text: null, json: null };
  const parsed = attachOrigin(parseDispatchTelemetry(text));
  return { text, json: JSON.stringify(parsed) };
}

export function normalizeWatchRecord(record = {}, fallbackSource = "trakt_import") {
  const mediaType = normalizeWatchMediaType(record.media_type || record.mediaType || record.type);
  const ids = record.ids || record.movie?.ids || record.show?.ids || record.episode?.ids || {};
  const titleCoordinates = episodeCoordinatesFromTitleWithLegacyRepair(record.title);
  const title = normalizeImportedTitle(record, mediaType);
  const normalized = {
    title: mediaType === "episode" ? repairedEpisodeTitle(title) : title,
    media_type: mediaType,
    watched_at: normalizeWatchedAt(
      record.watched_at ||
        record.watchedAt ||
        record.watched_at_utc ||
        record.last_watched_at ||
        record.lastWatchedAt ||
        record.scrobbled_at ||
        record.collected_at ||
        record.date ||
        record.Date,
    ),
    source: cleanString(record.source || fallbackSource) || fallbackSource,
    imdb_id: emptyToNull(record.imdb_id || record.imdbId || record.imdb || ids.imdb),
    tmdb_id: emptyToNull(record.tmdb_id || record.tmdbId || record.tmdb || ids.tmdb),
    tvdb_id: emptyToNull(record.tvdb_id || record.tvdbId || record.tvdb || ids.tvdb),
    season: numberOrNull(firstPresent(record.season, record.episode?.season, titleCoordinates.season)),
    episode: numberOrNull(firstPresent(
      record.episode_number,
      record.episode?.number,
      typeof record.episode === "object" ? "" : record.episode,
      titleCoordinates.episode,
    )),
    poster_url: emptyToNull(record.poster_url || record.posterUrl),
    sync_action: cleanString(record.sync_action || record.syncAction || record.action) || "watched",
    ...(() => {
      const telemetryInput = record.sync_dispatch_telemetry ?? record.syncDispatchTelemetry;
      const jsonInput = record.sync_dispatch_json ?? record.syncDispatchJson ?? null;
      const sourceConnectionId = cleanString(record.source_connection_id ?? record.sourceConnectionId ?? record.connection_id ?? record.connectionId);
      const sourceServerId = cleanString(record.source_server_id ?? record.sourceServerId ?? record.server_id ?? record.serverId);
      const resolved = resolveTelemetryFields(telemetryInput, jsonInput, {
        source: cleanString(record.source || fallbackSource) || fallbackSource,
        source_connection_id: sourceConnectionId,
        source_server_id: sourceServerId,
      });
      return {
        sync_dispatch_telemetry: resolved.text,
        sync_dispatch_json: resolved.json,
        source_connection_id: sourceConnectionId,
        source_server_id: sourceServerId,
      };
    })(),
    watch_provenance: normalizeWatchProvenance(
      record.watch_provenance || record.watchProvenance || record.provenance,
    ) || buildWatchProvenance({
      source: cleanString(record.source || fallbackSource) || fallbackSource,
      event: record.event,
      phase: record.phase,
      itemId: record.itemId,
      sessionId: record.sessionId,
      user: record.user,
      device: record.device || record.deviceName,
      deviceId: record.deviceId || record.device_id,
      client: record.client,
      clientVersion: record.clientVersion || record.client_version,
      playedAt: record.playedAt,
    }),
    episode_title: emptyToNull(record.episode_title || record.episodeTitle || record.episode?.title),
  };
  const providerOverrides = normalizeProviderOverrides(record.provider_overrides || record.providerOverrides);
  if (providerOverrides) {
    normalized.watch_provenance = normalizeWatchProvenance({
      ...(normalized.watch_provenance || {}),
      provider_overrides: providerOverrides,
    });
  }
  // A media server sometimes reports only the episode coordinate ("8",
  // "Episode 08") instead of the real episode name. Persisting that makes the
  // dashboard's TV "recently watched" row and /history show a coordinate
  // instead of the name shown on the media page. When the incoming value is
  // not a real name (a coordinate or synthesised "Episode N"), prefer whatever
  // real name is already stored (a sibling watch row or cached season metadata);
  // when none exists, store null so the UI falls back to a label from the
  // season/episode numbers and a later Database Repairs backfill can fill the
  // real name. A row that already carries a genuine name is left untouched so
  // these hot paths do not pay a sibling-row DB lookup.
  if (
    normalized.media_type === "episode"
    && (!normalized.episode_title || isPlaceholderEpisodeTitleValue(normalized.episode_title))
  ) {
    normalized.episode_title = resolvedEpisodeTitleForRecord(normalized);
  }
  return normalized;
}

export function mediaToWatchRecord(media, source = media?.source || "webhook") {
  return normalizeWatchRecord(
    {
      title: media?.title,
      media_type: media?.type,
      watched_at: media?.watched_at || new Date().toISOString(),
      source,
      imdb_id: media?.ids?.imdb,
      tmdb_id: media?.ids?.tmdb,
      tvdb_id: media?.ids?.tvdb,
      season: media?.season,
      episode: media?.episode,
      poster_url: media?.posterUrl || media?.poster_url,
      sync_action: media?.syncAction || media?.sync_action || "watched",
      sync_dispatch_telemetry: media?.syncDispatchTelemetry ?? media?.sync_dispatch_telemetry,
      sync_dispatch_json: media?.syncDispatchJson ?? media?.sync_dispatch_json,
      source_connection_id: media?.sourceConnectionId ?? media?.source_connection_id ?? media?.connectionId ?? media?.connection_id,
      source_server_id: media?.sourceServerId ?? media?.source_server_id ?? media?.serverId ?? media?.server_id,
      watch_provenance: withPlayedFlagMarker(media?.watchProvenance || media?.watch_provenance || media?.provenance, media), // Decision 30 flag marker
      event: media?.event,
      phase: media?.phase,
      itemId: media?.itemId || media?.item_id,
      sessionId: media?.sessionId || media?.session_id,
      user: media?.user,
      device: media?.device || media?.deviceName,
      deviceId: media?.deviceId || media?.device_id,
      client: media?.client,
      clientVersion: media?.clientVersion || media?.client_version,
      playedAt: media?.playedAt,
      episode_title: media?.episodeTitle || media?.episode_title,
    },
    source,
  );
}

function validateWatchRecord(record) {
  const errors = [];
  if (!record.title) errors.push("title is required");
  if (!["movie", "episode", "tv"].includes(record.media_type)) errors.push("media_type must be movie, TV show, or episode");
  if (!record.watched_at) errors.push("watched_at is required");
  if (!record.source) errors.push("source is required");
  const remoteEpisodeError = remoteEpisodeImportError(record);
  if (remoteEpisodeError) errors.push(remoteEpisodeError.message);
  return errors;
}

function recoverShowTitle(tmdbId, tvdbId) {
  if (tmdbId) {
    const row = recoverShowTitleByTmdbStmt.get(String(tmdbId));
    if (row?.show_title) return row.show_title;
  }
  if (tvdbId) {
    const row = recoverShowTitleByTvdbStmt.get(String(tvdbId));
    if (row?.show_title) return row.show_title;
  }
  return null;
}

// Last-resort recovery for episodes stored as "Unknown Show": the dispatch
// telemetry's `Media:` line holds the title that was resolved at sync time
// (e.g. "Aussie Gold Hunters - S10E12"), which is often correct even when the
// stored row lost the show name. Returns the resolved show title and the full
// "Show - SxxExx" string, or null when telemetry is absent/still unknown.
function recoverTitleFromTelemetry(telemetry) {
  if (!telemetry) return null;
  const line = String(telemetry).split("\n").find((l) => /^Media:/i.test(l));
  if (!line) return null;
  const fullTitle = line.replace(/^Media:\s*/i, "").trim();
  if (!fullTitle || /^unknown/i.test(fullTitle)) return null;
  const showTitle = showTitleFrom(fullTitle);
  if (!showTitle || showTitle === "Unknown Show") return null;
  return { showTitle, fullTitle };
}

// Build the column params for a watch_history row (excludes id/created_at).
function watchRowParams(record) {
  const derived = persistedWatchDerivedFields(record);
  let showTitle = record.media_type === "episode" ? showTitleFrom(record.show_title || record.title) : null;
  if (record.media_type === "episode" && (!showTitle || showTitle === "Unknown Show")) {
    const recovered = recoverShowTitle(record.tmdb_id, record.tvdb_id);
    if (recovered) showTitle = recovered;
  }
  return {
    title: derived.title,
    title_lower: derived.title_lower,
    media_type: record.media_type,
    watched_at: record.watched_at,
    source: record.source,
    imdb_id: record.imdb_id || null,
    tmdb_id: record.tmdb_id || null,
    tvdb_id: record.tvdb_id || null,
    season: derived.season,
    episode: derived.episode,
    poster_url: record.poster_url || null,
    logo_url: record.logo_url || null,
    backdrop_url: record.backdrop_url || null,
    youtube_url: null,
    sync_action: record.sync_action || "watched",
    sync_dispatch_telemetry: record.sync_dispatch_telemetry || null,
    sync_dispatch_json: record.sync_dispatch_json || null,
    source_connection_id: cleanString(record.source_connection_id),
    source_server_id: cleanString(record.source_server_id),
    sync_match_ignored_at: record.sync_match_ignored_at || null,
    watch_provenance: toJson(record.watch_provenance || buildWatchProvenance({ source: record.source })),
    media_key: mediaKeyFor(record),
    show_title: showTitle,
    show_title_lower: showTitle ? showTitle.toLowerCase() : null,
    episode_title: record.episode_title || null,
    episode_title_status: record.media_type === "episode" && (!record.episode_title || isPlaceholderEpisodeTitleValue(record.episode_title))
      ? "missing"
      : "resolved",
    episode_title_checked_at: null,
    episode_title_resolution_error: null,
  };
}

export function normalizeWatchRecordForInsert(record, fallbackSource = record?.source || "import") {
  const normalized = normalizeWatchRecord(record, fallbackSource); assertOrderInsert(normalized);
  const errors = validateWatchRecord(normalized);
  if (errors.length) throw new Error(errors.join(", "));
  const data = watchRowParams(normalized);
  // Preserve the historical field names a couple of callers still read.
  data.mediaKey = data.media_key;
  data.watchedAt = data.watched_at;
  return { data, record: normalized };
}

function rowToWatch(row) {
  if (!row) return null;
  let tmdbId = row.tmdb_id || null;
  // An explicit TVDB match is authoritative. Do not resurrect an old TMDB id
  // from the progress cache while the new match is refreshing in background.
  if (row.media_type === "episode" && !tmdbId && !row.tvdb_id) {
    const showTitle = row.show_title || showTitleFrom(row.title);
    if (showTitle) {
      const showKey = canonicalTitleKey(showTitle) || normalizeKeyPart(showTitle);
      const cachedProgress = getCachedShowProgress(showKey);
      if (cachedProgress?.tmdb_id) {
        tmdbId = String(cachedProgress.tmdb_id);
      }
    }
  }
  const storedEpisodeTitle = row.episode_title ? decodeBasicHtmlEntities(row.episode_title) : null;
  const episodeTitleStatus = row.media_type !== "episode"
    ? "resolved"
    : storedEpisodeTitle && !isPlaceholderEpisodeTitleValue(storedEpisodeTitle)
      ? "resolved"
      : row.episode_title_status || "missing";
  return {
    id: row.id,
    title: row.title || "",
    media_type: row.media_type || "",
    watched_at: row.watched_at || "",
    source: row.source || "",
    imdb_id: row.imdb_id || null,
    tmdb_id: tmdbId,
    tvdb_id: row.tvdb_id || null,
    season: row.season ?? null,
    episode: row.episode ?? null,
    poster_url: row.poster_url || null,
    logo_url: row.logo_url || null,
    backdrop_url: row.backdrop_url || null,
    youtube_url: row.youtube_url || null,
    sync_action: row.sync_action || "watched",
    sync_dispatch_telemetry: row.sync_dispatch_telemetry || null,
    sync_dispatch_json: row.sync_dispatch_json || null,
    source_connection_id: row.source_connection_id || "",
    source_server_id: row.source_server_id || "",
    sync_match_ignored_at: Number(row.sync_match_ignored_at || 0) || null,
    watch_provenance: normalizeWatchProvenance(row.watch_provenance),
    provider_overrides: normalizeWatchProvenance(row.watch_provenance)?.provider_overrides || null,
    sync_retry_count: Number(row.sync_retry_count || 0),
    sync_next_retry_at: Number(row.sync_next_retry_at || 0),
    media_key: row.media_key || null,
    show_title: row.show_title ? decodeBasicHtmlEntities(row.show_title) : null,
    episode_title: storedEpisodeTitle,
    episode_title_status: episodeTitleStatus,
    episode_title_checked_at: Number(row.episode_title_checked_at || 0) || null,
    episode_title_resolution_error: row.episode_title_resolution_error || null,
    created_at: Number(row.created_at || 0),
    updated_at: Number(row.updated_at || 0),
  };
}

function isWatchedAction(row = {}) {
  return !["unwatched", "unplayed"].includes(String(row.sync_action || row.syncAction || "watched").toLowerCase());
}

function isScheduledLibraryHistoryRow(row = {}) {
  const telemetry = String(row.sync_dispatch_telemetry || row.syncDispatchTelemetry || "");
  return /Watch event fetched from (Plex|Emby|Jellyfin) library history/i.test(telemetry);
}

function isTrustedScheduledLibraryHistoryRow(row = {}) {
  if (!isScheduledLibraryHistoryRow(row)) return false;
  const provenance = normalizeWatchProvenance(row.watch_provenance || row.watchProvenance);
  return provenance?.event === "library_history"
    && Boolean(String(provenance.user || "").trim())
    && Boolean(String(provenance.source_timestamp || "").trim());
}

export function isPlektTrackedWatchRow(row = {}) {
  return isWatchedAction(row)
    && (!isScheduledLibraryHistoryRow(row) || isTrustedScheduledLibraryHistoryRow(row));
}

// Same trust check as isPlembfinTrackedWatchRow (an unscoped library scan row
// still isn't evidence of anything, watched or not) but without requiring the
// row's current state to be "watched" - used for grouping a show's episodes
// so a show doesn't disappear once every episode has been marked unwatched.
export function isPlektTrackedEpisodeRow(row = {}) {
  return !isScheduledLibraryHistoryRow(row) || isTrustedScheduledLibraryHistoryRow(row);
}

function createStatsPeriod(period, label) {
  return {
    period,
    label,
    total: 0,
    movies: 0,
    episodes: 0,
    firstPlay: null,
    lastPlay: null,
    movieKeys: new Set(),
    showKeys: new Set(),
    sourceMap: new Map(),
    serverMap: new Map(),
    movieMap: new Map(),
    showMap: new Map(),
    mediaMap: new Map(),
  };
}

function statsMovieKey(row = {}) {
  return row._statsMovieKey || row.imdb_id || row.tmdb_id || row.tvdb_id || canonicalTitleKey(row.title) || row.title || "unknown-movie";
}

function statsShowKey(row = {}) {
  return row._statsShowKey || canonicalTitleKey(row.show_title || showTitleFrom(row.title)) || "unknown-show";
}

function compactStatsMedia(row = {}, { key, type, title } = {}) {
  const isEpisode = row.media_type === "episode" || type === "episode";
  return {
    id: row.id,
    key,
    type,
    title,
    // Stats leaderboard entries represent the show, not one episode. Prefer
    // the enriched canonical show poster while keeping the episode poster as
    // a fallback for older rows that have no show artwork yet.
    poster_url: (isEpisode ? row.show_poster_url || row.poster_url : row.poster_url) || null,
    show_poster_url: isEpisode ? row.show_poster_url || null : null,
    media_key: row.media_key || null,
    imdb_id: row.imdb_id || null,
    tmdb_id: row.tmdb_id || null,
    tvdb_id: row.tvdb_id || null,
    // The flat ids above are the episode's own; links need the library show's.
    show_tmdb_id: isEpisode ? row.show_tmdb_id || null : null,
    show_tvdb_id: isEpisode ? row.show_tvdb_id || null : null,
    latestWatch: row.watched_at || null,
  };
}

function bumpStatsMedia(map, key, item) {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { ...item, count: 1 });
    return;
  }
  existing.count += 1;
  if (!existing.poster_url && item.poster_url) existing.poster_url = item.poster_url;
  if (!existing.id && item.id) existing.id = item.id;
  if (item.latestWatch && (!existing.latestWatch || item.latestWatch > existing.latestWatch)) {
    existing.latestWatch = item.latestWatch;
    if (item.id) existing.id = item.id;
    if (item.poster_url) existing.poster_url = item.poster_url;
    if (item.media_key) existing.media_key = item.media_key;
    if (item.show_tmdb_id) existing.show_tmdb_id = item.show_tmdb_id;
    if (item.show_tvdb_id) existing.show_tvdb_id = item.show_tvdb_id;
  }
  if (!existing.show_tmdb_id && item.show_tmdb_id) existing.show_tmdb_id = item.show_tmdb_id;
  if (!existing.show_tvdb_id && item.show_tvdb_id) existing.show_tvdb_id = item.show_tvdb_id;
}

function resolveServerLabelMap() {
  const byConnId = new Map();
  const byServerKey = new Map();
  const runtimeByTmdb = new Map();
  try {
    const rows = db.prepare("SELECT id, provider, server_id, server_name FROM media_connections").all();
    for (const row of rows) {
      const name = cleanString(row.server_name);
      if (row.id && name) byConnId.set(String(row.id), name);
      if (row.provider && row.server_id && name) byServerKey.set(`${row.provider}:${row.server_id}`, name);
    }
  } catch { /* table may not exist in isolated unit stubs */ }
  try {
    const metaRows = db.prepare(`
      SELECT media_type, tmdb_id,
             CAST(COALESCE(json_extract(details, '$.runtime'), json_extract(details, '$.episode_run_time[0]'), 0) AS INTEGER) AS runtime
      FROM tmdb_metadata_cache
      WHERE trim(COALESCE(tmdb_id, '')) <> ''
    `).all();
    for (const row of metaRows) {
      const minutes = Number(row.runtime || 0);
      if (Number.isFinite(minutes) && minutes > 0) {
        runtimeByTmdb.set(`${row.media_type}:${String(row.tmdb_id).trim()}`, Math.round(minutes));
      }
    }
  } catch { /* table or json_extract unavailable in isolated stubs */ }
  return { byConnId, byServerKey, runtimeByTmdb };
}

function rowRuntimeMinutes(row = {}, labels = {}) {
  const direct = Number(row.runtime_minutes ?? row.runtimeMinutes ?? row.watch_provenance?.runtime_minutes ?? row.watch_provenance?.runtimeMinutes ?? 0);
  if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
  const tmdbId = cleanString(row.media_type === "episode" ? (row.show_tmdb_id || row.tmdb_id) : row.tmdb_id);
  if (tmdbId && labels.runtimeByTmdb) {
    const key = `${row.media_type === "episode" ? "tv" : "movie"}:${tmdbId}`;
    return labels.runtimeByTmdb.get(key) || 0;
  }
  return 0;
}

function bumpServerBreakdown(map, row = {}, labels = {}) {
  const provider = normalizePlatformSource(row.source);
  const connectionId = cleanString(row.source_connection_id);
  const serverId = cleanString(row.source_server_id);
  const key = connectionId ? `conn:${connectionId}` : serverId ? `server:${provider}:${serverId}` : `provider:${provider}`;
  const providerLabel = provider.charAt(0).toUpperCase() + provider.slice(1);
  const serverName = (connectionId && labels.byConnId?.get(connectionId))
    || (serverId && labels.byServerKey?.get(`${provider}:${serverId}`))
    || providerLabel;
  const runtime = rowRuntimeMinutes(row, labels);
  const existing = map.get(key);
  if (existing) {
    existing.count += 1;
    existing.runtimeMinutes += runtime;
    if (!existing.serverId && serverId) existing.serverId = serverId;
    if ((!existing.serverName || existing.serverName === providerLabel) && serverName !== providerLabel) existing.serverName = serverName;
  } else {
    map.set(key, { connectionId, serverId, serverName, provider, count: 1, runtimeMinutes: runtime });
  }
}

function finalizeServerBreakdown(map) {
  return [...map.values()].sort((a, b) => b.count - a.count || a.serverName.localeCompare(b.serverName));
}

function addRowToStatsPeriod(period, row = {}, serverLabels = {}) {
  period.total += 1;
  if (!period.firstPlay || (row.watched_at && row.watched_at < period.firstPlay.latestWatch)) {
    period.firstPlay = compactStatsMedia(row, {
      key: row.media_type === "movie" ? `movie:${statsMovieKey(row)}` : `show:${statsShowKey(row)}`,
      type: row.media_type === "movie" ? "movie" : "episode",
      title: row.media_type === "movie" ? row.title || "Unknown movie" : row.show_title || showTitleFrom(row.title),
    });
  }
  if (!period.lastPlay || (row.watched_at && row.watched_at > period.lastPlay.latestWatch)) {
    period.lastPlay = compactStatsMedia(row, {
      key: row.media_type === "movie" ? `movie:${statsMovieKey(row)}` : `show:${statsShowKey(row)}`,
      type: row.media_type === "movie" ? "movie" : "episode",
      title: row.media_type === "movie" ? row.title || "Unknown movie" : row.show_title || showTitleFrom(row.title),
    });
  }
  const source = normalizePlatformSource(row.source);
  period.sourceMap.set(source, (period.sourceMap.get(source) || 0) + 1);
  bumpServerBreakdown(period.serverMap, row, serverLabels);
  if (row.media_type === "movie") {
    const key = `movie:${statsMovieKey(row)}`;
    const item = compactStatsMedia(row, { key, type: "movie", title: row.title || "Unknown movie" });
    period.movies += 1;
    period.movieKeys.add(key);
    bumpStatsMedia(period.movieMap, key, item);
    bumpStatsMedia(period.mediaMap, key, item);
    return;
  }

  if (row.media_type === "episode") {
    const showTitle = row.show_title || showTitleFrom(row.title);
    const key = `show:${statsShowKey(row)}`;
    const item = compactStatsMedia(row, { key, type: "episode", title: showTitle || "Unknown show" });
    period.episodes += 1;
    period.showKeys.add(key);
    bumpStatsMedia(period.showMap, key, item);
    bumpStatsMedia(period.mediaMap, key, item);
  }
}

// Stats must use the same identity rule as the movie list: rows with any shared
// provider ID belong to one film, and title-only rows join that film only when
// the title has exactly one provider-ID cluster. This prevents imported plays
// and initial-sync plays for the same film from becoming separate leaderboard
// entries, while keeping same-title remakes separate when their IDs differ.
function buildStatsMovieKeys(rows = []) {
  const movieRows = rows.filter((row) => row.media_type === "movie");
  const parent = new Map();
  const find = (value) => {
    while (parent.get(value) !== value) {
      parent.set(value, parent.get(parent.get(value)));
      value = parent.get(value);
    }
    return value;
  };
  const ensure = (value) => { if (!parent.has(value)) parent.set(value, value); };
  const union = (a, b) => {
    const left = find(a);
    const right = find(b);
    if (left !== right) parent.set(left, right);
  };
  const idNodesFor = (row) => [
    cleanString(row.imdb_id) ? `imdb:${cleanString(row.imdb_id)}` : "",
    cleanString(row.tmdb_id) ? `tmdb:${cleanString(row.tmdb_id)}` : "",
    cleanString(row.tvdb_id) ? `tvdb:${cleanString(row.tvdb_id)}` : "",
  ].filter(Boolean);

  for (const row of movieRows) {
    const nodes = idNodesFor(row);
    nodes.forEach(ensure);
    for (let index = 1; index < nodes.length; index += 1) union(nodes[0], nodes[index]);
  }

  const titleClusters = new Map();
  for (const row of movieRows) {
    const nodes = idNodesFor(row);
    if (!nodes.length) continue;
    const clusterKey = find(nodes[0]);
    const titleKey = canonicalTitleKey(row.title);
    if (!titleClusters.has(titleKey)) titleClusters.set(titleKey, new Set());
    titleClusters.get(titleKey).add(clusterKey);
  }

  const keys = new Map();
  for (const row of movieRows) {
    const nodes = idNodesFor(row);
    if (nodes.length) {
      keys.set(row, find(nodes[0]));
      continue;
    }
    const titleKey = canonicalTitleKey(row.title);
    const matches = titleClusters.get(titleKey);
    const clusterKey = matches?.size === 1 ? [...matches][0] : `title:${titleKey || "unknown-movie"}`;
    keys.set(row, clusterKey);
  }
  return keys;
}

function rankStatsItems(map, limit = 10) {
  return [...map.values()]
    .sort((a, b) => b.count - a.count || String(a.title || "").localeCompare(String(b.title || "")))
    .slice(0, limit);
}

function finalizeStatsPeriod(period) {
  return {
    period: period.period,
    label: period.label,
    total: period.total,
    movieWatches: period.movies,
    tvWatches: period.episodes,
    uniqueMovies: period.movieKeys.size,
    uniqueShows: period.showKeys.size,
    firstPlay: period.firstPlay,
    lastPlay: period.lastPlay,
    sourceBreakdown: [...period.sourceMap.entries()]
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => b.count - a.count),
    serverBreakdown: finalizeServerBreakdown(period.serverMap),
    topSource: [...period.sourceMap.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "none",
    topMovies: rankStatsItems(period.movieMap),
    topShows: rankStatsItems(period.showMap),
    topMedia: rankStatsItems(period.mediaMap),
  };
}

// --- History caches --------------------------------------------------------
// These derived caches intentionally trade memory for simple, fast reads in the
// single-process app. They load full history-derived result sets after each
// invalidation; before adding any more full-table caches, move hot paths that need
// pagination or large installations to indexed SQL with LIMIT/OFFSET.
export async function getCachedHistory() {
  const caches = historyCaches();
  const version = getDataVersion();
  if (caches.historyCache.version === version) return caches.historyCache.rows;
  const rows = timeCacheRebuild("history", version, dataVersionTrigger(version), () => (
    selectAllHistoryStmt.all().map(rowToWatch)
  ));
  caches.historyCache = { version, rows };
  return rows;
}

export async function getCachedMovies() {
  const caches = historyCaches();
  const version = getDataVersion();
  if (caches.movieCache.version === version && Array.isArray(caches.movieCache.rows)) return caches.movieCache.rows;
  const rows = timeCacheRebuild("movies", version, dataVersionTrigger(version), () => (
    selectMoviesStmt.all().map(rowToWatch).filter(isPlektTrackedWatchRow)
  ));
  caches.movieCache = { version, rows };
  return rows;
}

// `/api/movies` repeatedly asks for different pages and sorts over the same
// immutable generation. Collapse the expensive identity clustering once, then
// let each request only filter/sort/slice that list.
async function getCachedMovieSummaries() {
  const caches = historyCaches();
  const version = getDataVersion();
  if (caches.movieSummaryCache.version === version && Array.isArray(caches.movieSummaryCache.rows)) return caches.movieSummaryCache.rows;
  const rows = dedupeMovies(await getCachedMovies());
  caches.movieSummaryCache = { version, rows };
  return rows;
}

export async function getCachedShows({ includeScheduledLibraryHistory = false } = {}) {
  const cacheKey = includeScheduledLibraryHistory ? "scheduled" : "default";
  const caches = historyCaches();
  const { showCacheBuilds } = caches;
  while (true) {
    const version = getDataVersion();
    const memo = includeScheduledLibraryHistory ? caches.scheduledShowCache : caches.showCache;
    // Empty is a valid cached result. Rebuilding it on every read made a new or
    // fully-unwatched library repeatedly pay the same full-table cost.
    if (memo.version === version) return memo.shows;

    const pendingBuild = showCacheBuilds.get(cacheKey);
    if (pendingBuild) {
      // The build may have started at an older version. Re-check after it
      // completes so a write that landed during the build is never hidden.
      await pendingBuild;
      continue;
    }

    const buildPromise = timeCacheRebuildAsync(cacheKey === "scheduled" ? "scheduledShows" : "shows", version, dataVersionTrigger(version), async () => {
      // The default (non-scheduled) branch is not watched-state filtered: a show
      // whose every episode has been marked unwatched still needs its own group
      // here (with 0 watched) so it stays visible in the TV Shows grid/dashboard
      // instead of disappearing entirely.
      const episodeRows = (await getCachedHistory()).filter((r) => r.media_type === "episode"
        && (includeScheduledLibraryHistory ? isWatchedAction(r) : isPlektTrackedEpisodeRow(r)));
      const groups = await groupShowRowsYielding(dedupeHistory(episodeRows));
      // Each show needs its own SQLite lookup + JSON parse for cached TMDB details;
      // at library scale that's enough synchronous work in one pass to block the
      // event loop for a second or more. Yield frequently, and share this whole
      // rebuild with concurrent callers, so a burst cannot multiply the block.
      const YIELD_EVERY = 10;
      const shows = [];
      for (let i = 0; i < groups.length; i++) {
        if (i > 0 && i % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
        const group = groups[i];
        const showKey = canonicalTitleKey(group.title) || normalizeKeyPart(group.title);
        const rawShowKey = canonicalTitleKey(group.raw_title) || normalizeKeyPart(group.raw_title);
        const cachedProgress = getCachedShowProgress(showKey) || (rawShowKey !== showKey ? getCachedShowProgress(rawShowKey) : null);
        // group.tmdb_id, trusted unconditionally, comes from an actual recorded
        // watch_history row - Plembfin's own ground truth. cachedShowTmdbId's
        // gate (only return a candidate that already has cached metadata) exists
        // to protect the *weaker* fallback candidates below: the progress cache
        // can hold an id resolved from an earlier ambiguous title search that was
        // never written back onto any row (see the matching comment in
        // rematchShowWatchRecords below), and that gate is precisely what let a
        // bad cached resolution keep winning even after group.tmdb_id was put
        // first here - a real, correct id with no cache entry yet still lost to
        // a wrong id that happened to have one.
        const tmdbId = cleanString(group.tmdb_id) || cachedShowTmdbId(cachedProgress?.tmdb_id, group.representative_episode?.tmdb_id);
        // group.tvdb_id is already resolved through cachedShowTvdbId inside
        // groupShowRows - do not fall back to an ungated representative_episode
        // tvdb_id here, that's exactly the unverified episode-level id it exists
        // to filter out.
        const tvdbId = group.tvdb_id || "";
        const imdbId = cleanString(group.imdb_id);
        const canonicalPosterUrl = getCanonicalPosterUrl({
          media_type: "tv",
          title: group.title,
          tmdb_id: tmdbId,
          tvdb_id: tvdbId,
          imdb_id: imdbId,
        });
        let posterUrl = canonicalPosterUrl || group.poster_url || group.representative_episode?.poster_url || "";
        let status = "";
        if (tmdbId) {
          try {
            const summary = cachedTmdbShowSummary(tmdbId);
            if (summary) {
              status = summary.status || "";
              if (!posterUrl && summary.poster_path) posterUrl = `/api/tmdb-poster?path=${encodeURIComponent(summary.poster_path)}`;
            }
          } catch (err) {
            console.error(`Failed to get TV show details for tv_${tmdbId}`, err);
          }
        }
        shows.push({
          // Title-only ids were safe while the library collapsed every same-title
          // series into one row. Keep that fallback for metadata-less shows, but
          // use a provider identity whenever one is known so reboots such as The
          // Office (UK) and The Office (US) remain separate records and routes.
          id: showSummaryIdentityKey({ title: group.title, tmdb_id: tmdbId, tvdb_id: tvdbId, imdb_id: imdbId }),
          title: group.title,
          imdb_id: imdbId,
          tmdb_id: tmdbId,
          tvdb_id: tvdbId,
          status,
          poster_url: posterUrl || null,
          show_poster_url: canonicalPosterUrl || group.show_poster_url || null,
          canonical_poster_url: canonicalPosterUrl || group.canonical_poster_url || null,
          episode_count: group.episode_count,
          season_count: group.season_count,
          total_watches: group.total_watches,
          rewatched_episode_count: group.rewatched_episode_count,
          latest_watched_at: group.latest_watched_at,
          earliest_watched_at: group.earliest_watched_at,
          representative_episode: compactEpisode(group.representative_episode),
          total_episodes: cachedProgress?.total_episodes || 0,
        });
      }
      if (includeScheduledLibraryHistory) caches.scheduledShowCache = { version, shows };
      else caches.showCache = { version, shows };
      return shows;
    });

    showCacheBuilds.set(cacheKey, buildPromise);
    try {
      await buildPromise;
    } finally {
      if (showCacheBuilds.get(cacheKey) === buildPromise) showCacheBuilds.delete(cacheKey);
    }
  }
}


const {
  playstateRecordFromMedia, upsertPlaystateSync, upsertPlaystate, upsertPlaystateForMediaSync,
  upsertPlaystateForMedia, setPlaystateForMediaIdentitySync, setPlaystateForMediaIdentity,
  getPlaystateForMediaSync, getPlaystateForMedia, getCanonicalWatchState,
  listWatchedPlaystateRowsForReplay, countWatchedPlaystateRows, upsertPlaystateStmt,
  playstateRowsForIdentity, sameFilmAs, sameShowAs,
} = createPlaystateRepository({
  assertRestoreWriteAllowed, normalizeWatchedAt, normalizeWatchRecord, mediaToWatchRecord,
  validateWatchRecord, invalidateHistoryDerivedCaches, findWatchedByAnyMediaKey,
});
export {
  playstateRecordFromMedia, upsertPlaystateSync, upsertPlaystate, upsertPlaystateForMediaSync,
  upsertPlaystateForMedia, setPlaystateForMediaIdentitySync, setPlaystateForMediaIdentity,
  getPlaystateForMediaSync, getPlaystateForMedia, getCanonicalWatchState,
  listWatchedPlaystateRowsForReplay, countWatchedPlaystateRows,
};

function queueProgressUpdateForRecord(record) {
  if (record && (record.media_type === "episode" || record.mediaType === "episode")) {
    const showTitle = record.show_title || record.showTitle || showTitleFrom(record.title);
    if (showTitle) {
      queueShowProgressUpdate(showTitle);
    }
  }
}

function queueAutomaticUpNextSync(reason) {
  void import("./upNextAutoSync.js")
    .then(({ requestUpNextAutoSync }) => requestUpNextAutoSync(reason))
    .catch((error) => console.error(`[dataRepo] Automatic Up Next sync request failed: ${error?.message || error}`));
}

// `reason` labels the generation change for the rebuild telemetry in
// cacheTelemetry.js. It is optional: an unlabelled call is reported as
// "observed", exactly like a version a SQLite trigger or another process moved.
// Queue changes are pushed by the worker after this invalidation. Callers that
// have already performed the exact provider reconciliation can opt out of the
// follow-up job to avoid an immediate duplicate push.
export async function invalidateHistoryDerivedCaches(reason = "", { skipUpNextAutoSync = false } = {}) {
  await flushShowProgressUpdates({ skipVersionBump: true }).catch((err) => {
    console.error("[dataRepo] Failed to flush show progress updates", err);
  });
  bumpDataVersion(reason);
  if (!skipUpNextAutoSync) queueAutomaticUpNextSync(reason || "history-derived cache invalidated");
}

function patchCachedRow(rows, freshRow) {
  if (!Array.isArray(rows) || !freshRow?.id) return null;
  const index = rows.findIndex((row) => row.id === freshRow.id);
  if (index < 0) return null;
  const patched = rows.slice();
  patched[index] = rowToWatch(freshRow);
  return patched;
}

// Row-scoped metadata writes still advance the global history version (the SPA
// uses it as a refresh contract), but can carry forward derived caches whose
// result is provably unchanged. Leaving a cache at its old version is the safe
// fallback: its next reader performs the existing full rebuild.
async function invalidateAfterRowMetaWrite(id, oldRow, changed) {
  const caches = historyCaches();
  const previousVersion = getDataVersion();
  await flushShowProgressUpdates({ skipVersionBump: true }).catch((err) => {
    console.error("[dataRepo] Failed to flush show progress updates", err);
  });
  const version = bumpDataVersion("", { adoptTrigger: true });
  const freshRow = id ? selectByIdStmt.get(String(id)) : null;
  if (!oldRow || !freshRow || version !== previousVersion + 1) return;

  if (caches.historyCache.version === previousVersion) {
    const rows = patchCachedRow(caches.historyCache.rows, freshRow);
    if (rows) caches.historyCache = { version, rows };
  }

  const trackedFlipped = isPlektTrackedWatchRow(oldRow) !== isPlektTrackedWatchRow(freshRow);
  if (caches.movieCache.version === previousVersion && Array.isArray(caches.movieCache.rows) && !trackedFlipped) {
    if (freshRow.media_type === "movie") {
      const rows = patchCachedRow(caches.movieCache.rows, freshRow);
      if (rows) caches.movieCache = { version, rows };
    } else {
      caches.movieCache = { version, rows: caches.movieCache.rows };
    }
  }

  if (trackedFlipped || changed === "artwork") return;

  if (caches.statsCache.version === previousVersion && caches.statsCache.stats) {
    caches.statsCache = { version, stats: caches.statsCache.stats };
  }

  const showCacheUnaffected = changed === "retry" || freshRow.media_type === "movie";
  if (showCacheUnaffected && caches.showCache.version === previousVersion) {
    caches.showCache = { version, shows: caches.showCache.shows };
  }
  // Same reasoning for the scheduled-history show set: a retry counter or a
  // movie row cannot change which shows it contains.
  if (showCacheUnaffected && caches.scheduledShowCache.version === previousVersion) {
    caches.scheduledShowCache = { version, shows: caches.scheduledShowCache.shows };
  }
}

export const { insertWatchRecordSync, prefetchWatchRecordAssets, insertWatchRecord, batchInsertWatchRecords } = createHistoryInserts({
  normalizeWatchRecord, validateWatchRecord, assertRestoreWriteAllowed,
  queueProgressUpdateForRecord, watchRowParams, isWatchedAction, findExistingStmt,
  prefetchTmdbMetadataBackground, invalidateHistoryDerivedCaches,
  resolveTelemetryFields, upsertPlaystateForMedia,
});

const updateTelemetryStmt = db.prepare("UPDATE watch_history SET sync_dispatch_telemetry = ?, sync_dispatch_json = ?, updated_at = ? WHERE id = ?");
const reassertWatchRowAuthorityStmt = db.prepare(
  `UPDATE watch_history
   SET sync_action = 'watched', sync_retry_count = 0, sync_next_retry_at = 0,
       created_at = ?, updated_at = ?
   WHERE id = ?`,
);

// Move the exact row created by an explicit Plembfin Mark watched action to
// the end of the canonical transition timeline. Remote callbacks can be
// accepted while outbound dispatch is still running; merely promoting their
// sibling rows is not sufficient because an older manual row can then lose
// the deterministic latest-transition comparison. Returning the persisted
// DB shape also gives the sibling pass its derived show_title/media_key,
// rather than the slimmer normalized request object.
export function reassertWatchRecordAuthoritySync(id) {
  const recordId = String(id || "").trim();
  if (!recordId) return null;
  const existing = selectByIdStmt.get(recordId);
  if (!existing) return null;
  const now = Date.now();
  reassertWatchRowAuthorityStmt.run(now, now, recordId);
  return selectByIdStmt.get(recordId) || null;
}

// An explicit Plembfin "Mark watched" is the newest user decision for the
// whole real item, not just for whichever provider-id key the browser happens
// to send. Older rematches can leave unwatched markers under sibling keys; if
// even one remains unwatched, history dedupe can restore it on the next fresh
// show read despite the new watched row and canonical playstate. Retire every
// related marker instead of promoting it to a watched row: an unwatch marker is
// a state tombstone, not another viewing. Promoting it was the source of the
// duplicate watches and changed dates seen after a season-level Mark watched.
// The append-only audit log still retains the original unwatch event.
export function supersedeUnwatchedTransitionsForRecordSync(existing = {}) {
  if (!existing?.id) return 0;
  const related = [existing, ...siblingWatchRowsFor(existing)];
  const unwatched = related.filter((row) => ["unwatched", "unplayed"].includes(String(row?.sync_action || "").toLowerCase()));
  if (!unwatched.length) return 0;

  let retired = 0;
  for (const row of unwatched) {
    if (deleteWatchRecordByIdSync(row.id)) retired += 1;
  }
  return retired;
}

// All other tracked watch_history rows describing the same movie (by media_key)
// or the same episode (by show+season+episode), regardless of date. Used both
// to list every watch date for the edit-date dialog and, filtered further by
// relatedTrackedWatchRowsForDateEdit, to keep same-day duplicate rows in sync.
function siblingWatchRowsFor(existing = {}) {
  if (!existing.id) return [];
  if (existing.media_type !== "episode") {
    const allMovies = selectMoviesStmt.all().filter(isPlektTrackedWatchRow);
    const ids = [existing.imdb_id, existing.tmdb_id, existing.tvdb_id]
      .map(cleanString)
      .filter(Boolean);
    const titleKey = canonicalTitleKey(existing.title);
    const sameTitle = allMovies.filter((row) => canonicalTitleKey(row.title) === titleKey);
    const parent = new Map();
    const find = (key) => {
      while (parent.get(key) !== key) {
        parent.set(key, parent.get(parent.get(key)));
        key = parent.get(key);
      }
      return key;
    };
    const union = (left, right) => {
      if (left && right) parent.set(find(left), find(right));
    };
    for (const row of sameTitle) {
      const rowIds = [row.imdb_id, row.tmdb_id, row.tvdb_id]
        .map(cleanString)
        .filter(Boolean);
      rowIds.forEach((key) => { if (!parent.has(key)) parent.set(key, key); });
      for (let index = 1; index < rowIds.length; index += 1) union(rowIds[0], rowIds[index]);
    }
    const providerClusters = new Set([...parent.keys()].map(find));
    return allMovies.filter((row) => {
      if (row.id === existing.id) return false;
      const sharesMediaKey = existing.media_key && row.media_key === existing.media_key;
      const sharesProviderId = ids.some((id) => [row.imdb_id, row.tmdb_id, row.tvdb_id]
        .map(cleanString)
        .includes(id));
      const isUnambiguousTitleMatch = titleKey && canonicalTitleKey(row.title) === titleKey && providerClusters.size === 1;
      return sharesMediaKey || sharesProviderId || isUnambiguousTitleMatch;
    });
  }

  // showTitleFrom must wrap the whole show_title-or-title expression, not
  // just the title fallback - the same show's episode rows can carry
  // different exact show_title text over time (a trailing year present on
  // some inserts, absent on others; see the matching comment in
  // queryShowDetail), so normalizing only when show_title happens to be
  // missing silently split an episode's own watch dates into two groups
  // here whenever a duplicate play used a differently-formatted title.
  const showKey = canonicalTitleKey(showTitleFrom(existing.show_title || existing.title));
  const season = existing.season == null ? null : Number(existing.season);
  const episode = existing.episode == null ? null : Number(existing.episode);
  if (!showKey || season == null || episode == null) return [];

  // Include tracked state rows here so legacy databases containing an unwatch
  // marker can still be found and compacted. New explicit unwatches remove the
  // watched rows instead of retaining them as visible historical plays.
  const sameShow = sameShowAs(existing);
  return selectEpisodeCoordinatesStmt.all(season, episode).filter((row) => {
    if (row.id === existing.id || !isPlektTrackedEpisodeRow(row)) return false;
    return canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === showKey && sameShow(row);
  });
}

// An unwatch is a destructive state change for the local watch history: the
// item must disappear from watched history, not leave old plays behind for the
// next Mark watched action to stack on top of. Keep the canonical playstate
// row and a single unwatch transition as the short-lived tombstone needed to
// reject delayed provider echoes; the append-only watch audit retains what was
// removed without making it user-visible history.
export function clearWatchHistoryForMediaIdentitySync(media = {}, {
  anchor = null,
  removeStateMarkers = false,
  latestOnly = false,
  allowDuringRestore = false,
} = {}) {
  assertRestoreWriteAllowed(media?.source || "manual", { allowDuringRestore });

  const candidates = new Map();
  const add = (row) => {
    if (row?.id) candidates.set(String(row.id), row);
  };
  const addByKey = (key) => {
    if (!key) return;
    selectByMediaKeyStmt.all(String(key)).forEach(add);
  };

  const ids = media.ids || {};
  addByKey(mediaKeyFor(media));
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    if (!ids[provider]) continue;
    addByKey(mediaKeyFor({ ...media, ids: { [provider]: ids[provider] } }));
  }

  const anchorRow = anchor?.id ? selectByIdStmt.get(String(anchor.id)) : null;
  if (anchorRow) {
    add(anchorRow);
    siblingWatchRowsFor(anchorRow).forEach(add);
  }

  // When all watched rows have already been removed, the only thing left may
  // be a tombstone. Use the stable show/season/episode identity to find any
  // legacy watched aliases that an exact provider key cannot reach.
  const type = normalizeMediaType(media.media_type || media.mediaType || media.type);
  const season = media.season == null ? null : Number(media.season);
  const episode = media.episode == null ? null : Number(media.episode);
  if (type === "movie") {
    safeMovieIdentityRowsForTitle({
      ...media,
      title: media.title || anchorRow?.title || "",
    }).forEach(add);
  }
  if (type === "episode" && season != null && episode != null) {
    const showTitle = media.show_title || media.showTitle || media.title || anchorRow?.show_title || anchorRow?.title || "";
    const showKey = canonicalTitleKey(showTitleFrom(showTitle));
    const sameShow = sameShowAs({ ...media, media_type: type, title: showTitle });
    if (showKey) {
      selectAllEpisodesStmt.all()
        .filter((row) => (
          Number(row.season) === season
          && Number(row.episode) === episode
          && canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === showKey
          && isPlektTrackedEpisodeRow(row)
          && sameShow(row)
        ))
        .forEach(add);
    }
  }

  const matched = [...candidates.values()].filter((row) => removeStateMarkers || isWatchedAction(row));
  let rows = matched;
  if (latestOnly) {
    const watchedRows = matched.filter((row) => isWatchedAction(row));
    const markerRows = matched.filter((row) => !isWatchedAction(row));
    watchedRows.sort((a, b) => {
      const timeDiff = (Date.parse(b.watched_at || "") || 0) - (Date.parse(a.watched_at || "") || 0);
      if (timeDiff !== 0) return timeDiff;
      return String(b.id || "").localeCompare(String(a.id || ""));
    });
    rows = [...markerRows, ...(watchedRows.length ? [watchedRows[0]] : [])];
  }
  let deleted = 0;
  const deletedIds = [];
  for (const row of rows) {
    if (deleteWatchRecordByIdSync(row.id, { allowDuringRestore })) {
      deleted += 1;
      deletedIds.push(String(row.id));
    }
  }
  return { deleted, deletedIds };
}

const {
  getWatchDatesForRecord,
  addWatchDate,
  coalesceWatchDateRemovals,
  reconcilePlaystateAfterWatchDateRemovalSync,
  recordDeletedWatchSuppression,
  isDeletedWatchSuppressed,
  deleteWatchDate,
  deleteWatchDates,
  relatedTrackedWatchRowsForDateEdit,
  safeMovieIdentityRowsForTitle,
} = createWatchDateRepository({
  assertRestoreWriteAllowed, normalizeWatchedAt, canonicalMovieTitleKey,
  isPlektTrackedWatchRow, isPlektTrackedEpisodeRow, siblingWatchRowsFor,
  sameEventChainIdsFor, filterSameEventDuplicateRows, upsertPlaystateSync,
  playstateRowsForIdentity, queueProgressUpdateForRecord, invalidateHistoryDerivedCaches,
});

export {
  getWatchDatesForRecord,
  addWatchDate,
  coalesceWatchDateRemovals,
  reconcilePlaystateAfterWatchDateRemovalSync,
  recordDeletedWatchSuppression,
  isDeletedWatchSuppressed,
  deleteWatchDate,
  deleteWatchDates,
};

export async function updateWatchTelemetry(id, telemetry, { skipInvalidate = false } = {}) {
  if (!id) return;
  const oldRow = selectByIdStmt.get(String(id));
  const resolved = resolveTelemetryFields(telemetry, null, oldRow || {});
  updateTelemetryStmt.run(resolved.text ?? "", resolved.json, Date.now(), String(id));
  if (!skipInvalidate) await invalidateAfterRowMetaWrite(id, oldRow, "telemetry");
}

const updateSyncRetryStmt = db.prepare("UPDATE watch_history SET sync_retry_count = ?, sync_next_retry_at = ? WHERE id = ?");

// Tracks the automatic-dispatch backoff state for a watch record. Deliberately
// does not touch updated_at: backoff bookkeeping is not a content change.
export async function updateWatchSyncRetry(id, retryCount, nextRetryAt, { skipInvalidate = false } = {}) {
  if (!id) return;
  const oldRow = selectByIdStmt.get(String(id));
  updateSyncRetryStmt.run(Math.max(0, Number(retryCount) || 0), Math.max(0, Number(nextRetryAt) || 0), String(id));
  if (!skipInvalidate) await invalidateAfterRowMetaWrite(id, oldRow, "retry");
}

// Playback progress
export const {
  normalizePlaybackProgressRecord,
  mediaToPlaybackProgressRecord,
  upsertPlaybackProgress,
  updatePlaybackProgressTelemetry,
  getPlaybackProgressForMedia,
  deletePlaybackProgressSync,
  deletePlaybackProgress,
} = createPlaybackProgressRepository({
  assertRestoreWriteAllowed,
  resolveTelemetryFields,
  seriesIdentityProfilesForShowTitle,
  prefetchTmdbMetadataBackground,
});

// Data-quality counters for the Sync Health panel. These conditions were
// previously only observable by reading the server log.
// Two plays of the same item recorded within this window are one viewing written
// down twice: nobody finishes an episode and starts it again inside ten minutes.
// Matching on an identical timestamp is not enough - a watch propagated between
// media servers lands milliseconds to minutes apart, never on the same instant,
// so an exact-match test reports almost none of the duplicates that exist.
export const SAME_EVENT_WINDOW_MS = 10 * 60 * 1000;

const selectWatchedStampsStmt = db.prepare(
  `SELECT id, title, title_lower, media_type, watched_at, sync_action,
          sync_dispatch_telemetry, imdb_id, tmdb_id, tvdb_id, season, episode, media_key, show_title
     FROM watch_history
    WHERE watched_at IS NOT NULL
      AND (sync_action IS NULL OR LOWER(sync_action) NOT IN ('unwatched', 'unplayed'))`,
);

export function backfillWatchRecordIdsAndKeys() {
  const allRows = db.prepare(
    "SELECT id, title, title_lower, media_type, watched_at, sync_action, imdb_id, tmdb_id, tvdb_id, season, episode, media_key FROM watch_history"
  ).all();

  const idMap = new Map();
  for (const r of allRows) {
    if (r.imdb_id || r.tmdb_id || r.tvdb_id) {
      const type = (r.media_type || "").toLowerCase() === "series" ? "show" : (r.media_type || "").toLowerCase() || "movie";
      const key = `${r.title_lower}|${type}|${r.season || ""}|${r.episode || ""}`;
      if (!idMap.has(key)) {
        idMap.set(key, { imdb_id: r.imdb_id, tmdb_id: r.tmdb_id, tvdb_id: r.tvdb_id });
      }
    }
  }

  const updateStmt = db.prepare(
    "UPDATE watch_history SET imdb_id = ?, tmdb_id = ?, tvdb_id = ?, media_key = ?, updated_at = ? WHERE id = ?"
  );

  let updatedCount = 0;
  const now = Date.now();

  db.transaction(() => {
    for (const r of allRows) {
      if (!r.imdb_id && !r.tmdb_id && !r.tvdb_id) {
        const type = (r.media_type || "").toLowerCase() === "series" ? "show" : (r.media_type || "").toLowerCase() || "movie";
        const lookupKey = `${r.title_lower}|${type}|${r.season || ""}|${r.episode || ""}`;
        const match = idMap.get(lookupKey);
        if (match) {
          const updatedRow = { ...r, imdb_id: match.imdb_id, tmdb_id: match.tmdb_id, tvdb_id: match.tvdb_id };
          const canonicalKey = mediaKeyFor(updatedRow);
          updateStmt.run(match.imdb_id || null, match.tmdb_id || null, match.tvdb_id || null, canonicalKey, now, r.id);
          updatedCount++;
        }
      }
    }
  })();

  return updatedCount;
}

// Ids of rows that restate a viewing already recorded by an earlier row. Plays
// chain into one viewing while each is within the window of the one before it,
// and the earliest row of each chain is the one kept.
export function sameEventDuplicateIds(windowMs = SAME_EVENT_WINDOW_MS) {
  return sameEventDuplicateIdsForRows(selectWatchedStampsStmt.all().filter(isPlektTrackedWatchRow), windowMs);
}

function episodeProviderGroupKeys(rows = []) {
  return showGroupKeys(rows.filter((row) => normalizeWatchMediaType(row.media_type) === "episode"));
}

function sameEventKey(row = {}, providerGroupKey = "") {
  const type = normalizeWatchMediaType(row.media_type);
  // Episodes are the important cross-key case: Plex, Emby, Jellyfin, and
  // imports can use different provider IDs for the same show episode. The
  // show/season/episode identity is stable, while provider IDs are not.
  // Movies intentionally remain provider-ID-first so two films with the
  // same title are never collapsed merely because their titles match.
  if (type === "episode") {
    const show = providerGroupKey || canonicalTitleKey(row.show_title || showTitleFrom(row.title));
    const season = row.season ?? "unknown";
    const episode = row.episode ?? "unknown";
    return show && season !== "unknown" && episode !== "unknown"
      ? `episode|show:${show}|s:${season}|e:${episode}`
      : mediaKeyFor(row);
  }
  if (type === "movie") {
    return row.imdb_id
      ? `movie|imdb:${normalizeKeyPart(row.imdb_id)}`
      : row.tmdb_id
        ? `movie|tmdb:${normalizeKeyPart(row.tmdb_id)}`
        : row.tvdb_id
          ? `movie|tvdb:${normalizeKeyPart(row.tvdb_id)}`
          : `movie|title:${canonicalTitleKey(row.title)}`;
  }
  if (type === "tv") return `tv|${mediaKeyFor(row)}|${String(row.watched_at || "").slice(0, 10)}`;
  return mediaKeyFor(row);
}

function sameEventDuplicateIdsForRows(rows = [], windowMs = SAME_EVENT_WINDOW_MS, providerGroupKeys = null) {
  const allWatched = rows.filter((row) => row?.watched_at && isWatchedAction(row));
  const groupKeys = providerGroupKeys || episodeProviderGroupKeys(rows);
  const byKey = new Map();
  for (const row of allWatched) {
    const key = sameEventKey(row, groupKeys.get(row));
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }

  const duplicates = [];
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (Date.parse(a.watched_at) || 0) - (Date.parse(b.watched_at) || 0));
    let previous = Date.parse(group[0].watched_at) || 0;
    for (let index = 1; index < group.length; index++) {
      const current = Date.parse(group[index].watched_at) || 0;
      if (current - previous <= windowMs) duplicates.push(group[index].id);
      previous = current;
    }
  }
  return duplicates;
}

// The Edit Watch Date dialog shows one row per real viewing event and hides
// any echoed duplicate chained to it within SAME_EVENT_WINDOW_MS (see
// filterSameEventDuplicateRows above). Deleting only the visible row leaves
// its hidden echo behind, and that echo resurfaces as a "new" watch date the
// next time the list is rebuilt. Expand each requested id to every id in its
// same-event chain so the whole event - visible row and hidden echoes alike -
// is removed together.
function sameEventChainIdsFor(targetIds, rows = [], windowMs = SAME_EVENT_WINDOW_MS) {
  const targets = new Set(targetIds);
  return [...new Set([...targetIds, ...sameEventChains(rows, windowMs).filter((ids) => ids.some((id) => targets.has(id))).flat()])];
}

// Every viewing recorded by more than one row, as a list of row ids.
export function sameEventChains(rows = [], windowMs = SAME_EVENT_WINDOW_MS) {
  const allWatched = rows.filter((row) => row?.id && row.watched_at && isWatchedAction(row));
  const groupKeys = episodeProviderGroupKeys(rows);
  const byKey = new Map();
  for (const row of allWatched) {
    const key = sameEventKey(row, groupKeys.get(row));
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }

  const chains = [];
  for (const group of byKey.values()) {
    group.sort((a, b) => (Date.parse(a.watched_at) || 0) - (Date.parse(b.watched_at) || 0));
    let previous = null;
    for (const row of group) {
      const time = Date.parse(row.watched_at) || 0;
      if (previous === null || time - previous > windowMs) chains.push([]);
      chains.at(-1).push(row.id);
      previous = time;
    }
  }
  return chains.filter((ids) => ids.length > 1);
}

// Return only rows representing real viewing events. A webhook echo or a
// server-to-server propagation can produce several rows within the same
// viewing window; those rows must not become phantom rewatches in cards,
// details, or playHistory.
function filterSameEventDuplicateRows(rows = []) {
  const groupKeys = episodeProviderGroupKeys(rows);
  const duplicateIds = new Set(sameEventDuplicateIdsForRows(rows, SAME_EVENT_WINDOW_MS, groupKeys));
  return rows.filter((row) => !row?.id || !duplicateIds.has(row.id));
}
const countNullSeasonEpisodesStmt = db.prepare(
  "SELECT COUNT(*) AS c FROM watch_history WHERE media_type = 'episode' AND season IS NULL"
);
const countOpaqueShowTitlesStmt = db.prepare(
  "SELECT COUNT(*) AS c FROM watch_history WHERE show_title LIKE '%://%'"
);

export function countRewatchedItems() {
  const rows = selectWatchedStampsStmt.all().filter(isPlektTrackedWatchRow);
  return dedupeHistory(rows).filter((row) => Array.isArray(row.playHistory) && row.playHistory.length > 1).length;
}

export function watchHistoryQualityCounts() {
  return {
    sameEventDuplicateRows: sameEventDuplicateIds().length,
    rewatchedItems: countRewatchedItems(),
    nullSeasonEpisodeRows: countNullSeasonEpisodesStmt.get().c || 0,
    opaqueShowTitleRows: countOpaqueShowTitlesStmt.get().c || 0,
  };
}

export { loadLiveTrackingCache, upsertLiveTrackingCache, markLiveTrackingComplete, deleteLiveTrackingCacheRows, purgeCompletedLiveTrackingCache } from "./liveTrackingCache.js";

// --- History queries -------------------------------------------------------
export function getStoredHistoryVersion() {
  return getDataVersion({ fresh: true });
}

async function loadHistoryRows({ limit = 50, offset = 0, fresh = false } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), MAX_HISTORY_LIMIT);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  if (fresh) {
    return selectAllHistoryStmt.all().map(rowToWatch).slice(safeOffset, safeOffset + safeLimit);
  }
  const allRows = await getCachedHistory();
  return allRows.slice(safeOffset, safeOffset + safeLimit);
}

async function loadHistoryRowsByType({ mediaType, limit = 50, offset = 0, sort = "watched_desc" } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), MAX_HISTORY_LIMIT);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const allRows = await getCachedHistory();
  const filtered = allRows.filter((row) => (mediaType === "episode"
    ? row.media_type === "episode" || row.media_type === "tv"
    : row.media_type === mediaType) && isPlektTrackedWatchRow(row));
  const sorted = [...filtered];
  if (sort === "watched_asc") {
    sorted.sort((a, b) => a.watched_at.localeCompare(b.watched_at));
  } else {
    sorted.sort((a, b) => b.watched_at.localeCompare(a.watched_at));
  }
  return sorted.slice(safeOffset, safeOffset + safeLimit);
}

function matchesSearch(row, search) {
  if (!search) return true;
  const haystack = [row.title, row.source, row.imdb_id, row.tmdb_id, row.tvdb_id, row.sync_dispatch_telemetry].join(" ").toLowerCase();
  return haystack.includes(search.toLowerCase());
}

function normalizeForSearch(value) {
  return cleanString(value).toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function titleContainsSearch(title, search) {
  const needle = normalizeForSearch(search);
  if (!needle) return true;
  return normalizeForSearch(title).includes(needle);
}

function playHistoryEntry(row = {}) {
  return { id: row.id, watched_at: row.watched_at, source: row.source, syncAction: row.sync_action || "watched" };
}

function canonicalHistorySource(value) {
  const source = cleanString(value).toLowerCase();
  if (!source) return "";
  if (source.startsWith("emby")) return "emby";
  if (source.startsWith("jellyfin")) return "jellyfin";
  if (source.startsWith("silo")) return "silo";
  if (source.startsWith("manual") || source.startsWith("force_sync") || source.startsWith("plembfin")) return "manual";
  return "plex";
}

function dedupeHistorySources(values = []) {
  return [...new Set(values.map(canonicalHistorySource).filter(Boolean))];
}

function isMediaServerHistorySource(value) {
  const source = cleanString(value).toLowerCase();
  return [...MEDIA_SERVER_HISTORY_SOURCES].some((platform) => source === platform || source.startsWith(`${platform}_`) || source.startsWith(`${platform}-`));
}

function watchSourcesFromRows(rows = []) {
  return dedupeHistorySources(rows.filter(isWatchedAction).map((row) => row.source));
}

function canonicalTransitionTime(row = {}) {
  const createdAt = Number(row.created_at ?? row.createdAt);
  if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
  // Pre-created_at databases still need a stable best-effort order. Only
  // those legacy rows fall back to updated_at; for current rows updated_at is
  // deliberately metadata time and cannot express watched/unwatched intent.
  const updatedAt = Number(row.updated_at ?? row.updatedAt);
  return Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0;
}

function acceptedLiveWatchSourceTime(row = {}) {
  if (!isWatchedAction(row) || !isMediaServerHistorySource(row.source)) return 0;
  const provenance = normalizeWatchProvenance(row.watch_provenance || row.watchProvenance);
  if (provenance?.ingest_path !== "live_session"
    || provenance?.event !== "playback.complete"
    || provenance?.phase !== "completed"
    || provenance?.confidence !== "exact") return 0;
  const sourceTime = Date.parse(String(provenance.source_timestamp || ""));
  return Number.isFinite(sourceTime) ? sourceTime : 0;
}

// The provider's source_timestamp comes from the media server's clock and
// created_at from Plembfin's. Requiring both to be newer than the manual
// unwatch means neither a skewed provider clock nor a late-ingested replay of
// an older completion can revive the tombstone. See docs/decisions.md entry 31.
function acceptedLiveWatchIsNewerThanManual(liveRow = {}, manualRow = {}) {
  const manualTime = canonicalTransitionTime(manualRow);
  return acceptedLiveWatchSourceTime(liveRow) > manualTime
    && canonicalTransitionTime(liveRow) > manualTime;
}

function canonicalTransitionIsNewer(row = {}, existing = {}) {
  // Plembfin's explicit action is authoritative over a provider echo. A
  // media-server *unwatch* is the one opposite-state exception: it can be a
  // deliberate user action made directly in Plex/Emby/Jellyfin, so a newer
  // provider unwatch is allowed to clear an older manual watch. Tracker
  // unwatches remain subordinate to Plembfin because those callbacks are also
  // used for reconciliation/echoes. A manual unwatch can be revived only by
  // a newer exact live-session playback completion, which represents a real
  // later watch rather than a generic provider flag.
  const rowIsWatched = isWatchedAction(row);
  const existingIsWatched = isWatchedAction(existing);
  const rowTime = canonicalTransitionTime(row);
  const existingTime = canonicalTransitionTime(existing);
  const rowSource = canonicalHistorySource(row.source);
  const existingSource = canonicalHistorySource(existing.source);
  if (rowIsWatched !== existingIsWatched) {
    const rowIsMediaServerUnwatch = !rowIsWatched && isMediaServerHistorySource(row.source);
    const existingIsMediaServerUnwatch = !existingIsWatched && isMediaServerHistorySource(existing.source);
    const rowIsAcceptedLiveWatch = rowIsWatched && acceptedLiveWatchSourceTime(row) > 0;
    const existingIsAcceptedLiveWatch = existingIsWatched && acceptedLiveWatchSourceTime(existing) > 0;
    if (rowIsAcceptedLiveWatch && !existingIsWatched && existingSource === "manual") {
      return acceptedLiveWatchIsNewerThanManual(row, existing);
    }
    if (!rowIsWatched && existingIsAcceptedLiveWatch && rowSource === "manual") {
      return !acceptedLiveWatchIsNewerThanManual(existing, row);
    }
    if (rowSource === "manual" && existingSource === "manual") return rowTime > existingTime;
    if (rowIsMediaServerUnwatch && existingSource === "manual") return rowTime > existingTime;
    if (existingIsMediaServerUnwatch && rowSource === "manual") return rowTime > existingTime;
    if (rowSource === "manual" || existingSource === "manual") return rowSource === "manual";
    return rowTime > existingTime;
  }

  const rowIsManual = String(row.source || "").toLowerCase() === "manual";
  const existingIsManual = String(existing.source || "").toLowerCase() === "manual";
  if (rowIsManual !== existingIsManual) return rowIsManual;

  if (rowTime !== existingTime) return rowTime > existingTime;
  // Millisecond timestamps can tie during a rapid transition. Keep the result
  // independent of query/iteration order even when neither row is provably
  // newer; the id is only a deterministic final tie-breaker.
  return String(row.id || "").localeCompare(String(existing.id || "")) > 0;
}

export function dedupeHistory(rows) {
  const groupKeys = episodeProviderGroupKeys(rows);
  const transitionGroups = new Map();
  for (const row of rows) {
    const key = historyDedupeKey(row, groupKeys.get(row));
    if (!transitionGroups.has(key)) transitionGroups.set(key, []);
    transitionGroups.get(key).push(row);
  }
  const displayGroups = new Map();
  for (const row of filterSameEventDuplicateRows(rows)) {
    const key = historyDedupeKey(row, groupKeys.get(row));
    if (!displayGroups.has(key)) displayGroups.set(key, []);
    displayGroups.get(key).push(row);
  }

  const result = [];
  for (const [key, transitionRows] of transitionGroups) {
    // Resolve canonical watched/unwatched intent across the entire identity
    // group before choosing its display row. A pairwise fold is not safe here:
    // an older same-state row with a later historical watched_at can otherwise
    // hide the actual newest transition before an opposite-state row is seen.
    // Same-event filtering is display/count cleanup only: a rapid unwatch then
    // rewatch can produce a legitimate newer watched transition within ten
    // minutes of an earlier watch, and dropping it here would leave the
    // intervening unwatch falsely canonical.
    let latestTransition = transitionRows[0];
    for (const row of transitionRows.slice(1)) {
      if (canonicalTransitionIsNewer(row, latestTransition)) latestTransition = row;
    }
    const canonicalWatched = isWatchedAction(latestTransition);
    const displayRows = displayGroups.get(key) || transitionRows;
    const canonicalRows = displayRows.filter((row) => isWatchedAction(row) === canonicalWatched);

    // Within the winning state, retain the existing display behavior: the
    // latest historical watch date is the representative row.
    let representative = canonicalRows[0] || latestTransition;
    for (const row of canonicalRows.slice(1)) {
      if (String(row.watched_at || "") > String(representative.watched_at || "")) representative = row;
    }

    // Same-event display cleanup deliberately keeps the earliest copy of an
    // echoed watch. Its provider ids can be stale or incomplete, however: a
    // later explicit Plembfin transition may carry the corrected Fix Match
    // bridge while sharing the exact historical watch date. Preserve the
    // visible event but take identity from the canonical newest transition.
    representative = { ...representative };
    for (const field of ["imdb_id", "tmdb_id", "tvdb_id"]) {
      if (latestTransition?.[field]) representative[field] = latestTransition[field];
      if (!representative[field]) {
        representative[field] = transitionRows.find((row) => row?.[field])?.[field] || null;
      }
    }
    if (latestTransition?.media_key) representative.media_key = latestTransition.media_key;

    // A provider webhook can echo an explicit Plembfin watch within the
    // same-event display window. The provider copy remains useful for the
    // aggregate `sources`/playHistory data, but it must not become the
    // representative source shown to the user: the action was taken in
    // Plembfin. Carry the authoritative manual transition's source and
    // telemetry onto the compact representative row while keeping the
    // existing display-row id/date stability intact.
    if (canonicalHistorySource(latestTransition?.source) === "manual") {
      representative.source = latestTransition.source || representative.source;
      if (latestTransition?.sync_dispatch_telemetry) {
        representative.sync_dispatch_telemetry = latestTransition.sync_dispatch_telemetry;
      }
    }

    const playHistory = displayRows
      .map(playHistoryEntry)
      .sort((a, b) => String(a.watched_at).localeCompare(String(b.watched_at)));
    const posterUrl = representative.poster_url || displayRows.find((row) => row.poster_url)?.poster_url || null;
    const sources = watchSourcesFromRows(transitionRows);
    result.push({ ...representative, ...(posterUrl ? { poster_url: posterUrl } : {}), playHistory, sources });
  }
  return result;
}

function historyDedupeKey(row = {}, providerGroupKey = "") {
  const mediaType = normalizeWatchMediaType(row.media_type);
  const imdb = cleanString(row.imdb_id);
  const tmdb = cleanString(row.tmdb_id);
  const tvdb = cleanString(row.tvdb_id);

  if (mediaType === "episode") {
    const season = row.season ?? "unknown";
    const episode = row.episode ?? "unknown";
    const showTitle = providerGroupKey || canonicalTitleKey(row.show_title || showTitleFrom(row.title));
    if (showTitle && season !== "unknown" && episode !== "unknown") {
      return `episode|show:${showTitle}|s:${season}|e:${episode}`;
    }
    return `episode|id:${imdb || tmdb || tvdb || canonicalTitleKey(row.title)}|s:${season}|e:${episode}`;
  }

  if (mediaType === "movie") {
    const title = canonicalTitleKey(row.title);
    const poster = stablePosterKey(row.poster_url);
    // Prefer a stable content identifier so the same movie watched more than once
    // (and re-fetched with a different poster URL each time) collapses to one entry.
    // Poster/title are only a fallback when no external ID is present.
    return `movie|${imdb ? `imdb:${imdb}` : tmdb ? `tmdb:${tmdb}` : tvdb ? `tvdb:${tvdb}` : poster ? `poster:${poster}` : `title:${title}`}`;
  }

  if (mediaType === "tv") return `tv|${mediaKeyFor(row)}|${String(row.watched_at || "").slice(0, 10)}`;

  return `${mediaType || "unknown"}|${canonicalTitleKey(row.title)}|${row.watched_at || ""}`;
}

export async function listRecentTrackedWatchRows({ limit = 100, scanLimit = 400, includeScheduled = false } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeScanLimit = Math.min(Math.max(Number(scanLimit) || safeLimit * 4, safeLimit), 2000);
  const rows = selectRecentStmt
    .all(safeScanLimit)
    .map(rowToWatch)
    .filter((row) => isWatchedAction(row) && (includeScheduled || isPlektTrackedWatchRow(row)));
  return dedupeHistory(rows).slice(0, safeLimit);
}

// Unwatch detection must follow when Plembfin last learned about a record, not
// the media's watched_at value. Plex can legitimately report an old watch date
// (and sparse notifications have historically fallen back to release dates),
// which otherwise makes a newly received watched item invisible to the polling
// safety net immediately after it is inserted.
export async function listRecentlyUpdatedTrackedWatchRows({ limit = 100, scanLimit = 400, includeScheduled = false } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeScanLimit = Math.min(Math.max(Number(scanLimit) || safeLimit * 4, safeLimit), 2000);
  const rows = selectRecentlyUpdatedStmt
    .all(safeScanLimit)
    .map(rowToWatch)
    .filter((row) => isWatchedAction(row) && (includeScheduled || isPlektTrackedWatchRow(row)));
  return dedupeHistory(rows).slice(0, safeLimit);
}

function trackedHistoryWhereSql(alias = "") {
  const column = (name) => alias ? `${alias}.${name}` : name;
  return `
    (${column("sync_action")} IS NULL OR LOWER(${column("sync_action")}) NOT IN ('unwatched', 'unplayed'))
    AND (
      ${column("sync_dispatch_telemetry")} IS NULL
      OR (
        ${column("sync_dispatch_telemetry")} NOT LIKE '%Watch event fetched from Plex library history%'
        AND ${column("sync_dispatch_telemetry")} NOT LIKE '%Watch event fetched from Emby library history%'
        AND ${column("sync_dispatch_telemetry")} NOT LIKE '%Watch event fetched from Jellyfin library history%'
      )
      OR CASE
        WHEN json_valid(COALESCE(${column("watch_provenance")}, '')) THEN
          NULLIF(json_extract(${column("watch_provenance")}, '$.event'), '') = 'library_history'
          AND NULLIF(json_extract(${column("watch_provenance")}, '$.user'), '') IS NOT NULL
          AND NULLIF(json_extract(${column("watch_provenance")}, '$.source_timestamp'), '') IS NOT NULL
        ELSE 0
      END
    )
  `;
}

function historySearchWhereSql(alias = "") {
  const column = (name) => alias ? `${alias}.${name}` : name;
  return `LOWER(
    COALESCE(${column("title")}, '') || ' ' ||
    COALESCE(${column("source")}, '') || ' ' ||
    COALESCE(${column("imdb_id")}, '') || ' ' ||
    COALESCE(${column("tmdb_id")}, '') || ' ' ||
    COALESCE(${column("tvdb_id")}, '') || ' ' ||
    COALESCE(${column("sync_dispatch_telemetry")}, '')
  ) LIKE @search`;
}

export async function queryWatchHistory({ search = "", mediaType = "", limit = 50, offset = 0, dedupe = true, page = null } = {}) {
  const safeLimit = Math.min(Number(limit) || 50, MAX_HISTORY_LIMIT);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const normalizedMediaType = ["movie", "episode", "tv"].includes(String(mediaType || "").toLowerCase()) ? String(mediaType).toLowerCase() : "";

  if (!dedupe) {
    const where = [trackedHistoryWhereSql("history_row")];
    const newerWhere = [trackedHistoryWhereSql("newer")];
    const params = {};

    if (normalizedMediaType) {
      const typeClause = normalizedMediaType === "episode" ? "media_type IN ('episode', 'tv')" : "media_type = @mediaType";
      where.push(typeClause.replaceAll("media_type", "history_row.media_type"));
      newerWhere.push(typeClause.replaceAll("media_type", "newer.media_type"));
      params.mediaType = normalizedMediaType;
    }

    const searchText = cleanString(search).toLowerCase();
    if (searchText) {
      where.push(historySearchWhereSql("history_row"));
      newerWhere.push(historySearchWhereSql("newer"));
      params.search = `%${searchText}%`;
    }

    function selectRows(boundary, pageLimit, pageOffset = 0) {
      const boundaryWhere = !page ? "" : boundary?.watchedAt === null
        ? `AND history_row.watched_at IS NULL ${boundary.id ? "AND history_row.id < @id" : ""}`
        : `AND history_row.watched_at IS NOT NULL ${boundary ? "AND (history_row.watched_at, history_row.id) < (@watchedAt, @id)" : ""}`;
      return db.prepare(`
      SELECT history_row.*
      FROM watch_history AS history_row
      WHERE ${where.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1
          FROM watch_history AS newer
          WHERE newer.history_day = history_row.history_day
            AND newer.history_daily_key = history_row.history_daily_key
            AND ${newerWhere.join(" AND ")}
            AND (
              COALESCE(newer.watched_at, '') > COALESCE(history_row.watched_at, '')
              OR (
                COALESCE(newer.watched_at, '') = COALESCE(history_row.watched_at, '')
                AND COALESCE(newer.updated_at, 0) > COALESCE(history_row.updated_at, 0)
              )
              OR (
                COALESCE(newer.watched_at, '') = COALESCE(history_row.watched_at, '')
                AND COALESCE(newer.updated_at, 0) = COALESCE(history_row.updated_at, 0)
                AND newer.rowid < history_row.rowid
              )
            )
        )
      ${boundaryWhere}
      ORDER BY history_row.watched_at DESC${page ? ", history_row.id DESC" : ""}
      LIMIT @limit OFFSET @offset
      `).all({ ...params, ...boundary, limit: pageLimit, offset: pageOffset });
    }
    if (!page) return enrichHistoryRowsWithShowArtwork(selectRows(null, safeLimit, safeOffset).map(rowToWatch));

    const historyVersion = getStoredHistoryVersion();
    if (page.version != null && page.version !== historyVersion) return { restart: true };
    const selected = selectRows(page.after, safeLimit);
    if (selected.length < safeLimit && page.after?.watchedAt !== null) {
      selected.push(...selectRows({ watchedAt: null }, safeLimit - selected.length));
    }
    const hasMore = selected.length === safeLimit;
    const last = hasMore ? selected.at(-2) : null;
    const history = await enrichHistoryRowsWithShowArtwork(selected.slice(0, safeLimit - 1).map(rowToWatch), { includeEpisodes: false });
    if (getStoredHistoryVersion() !== historyVersion) return { restart: true };
    return {
      history,
      hasMore,
      version: historyVersion,
      after: last ? { watchedAt: last.watched_at, id: last.id } : null,
    };
  }

  // The whole cached history, not its newest MAX_HISTORY_LIMIT rows: deduping
  // after a cut would drop every older watch for API clients on large histories.
  const rows = await getCachedHistory();
  const filtered = rows.filter((row) => {
    if (!isPlektTrackedWatchRow(row)) return false;
    if (normalizedMediaType === "episode" && !["episode", "tv"].includes(row.media_type)) return false;
    if (normalizedMediaType && normalizedMediaType !== "episode" && row.media_type !== normalizedMediaType) return false;
    return matchesSearch(row, cleanString(search));
  });
  const processed = dedupe ? dedupeHistory(filtered) : filtered;
  return enrichHistoryRowsWithShowArtwork(processed.slice(safeOffset, safeOffset + safeLimit));
}

// The preview leaves out sync_dispatch_telemetry and watch_provenance: they
// were over half its bytes, and the readers that need them (the movie detail
// Info panel, the Tools health check) load the full record instead.
function compactHistoryPreviewRow(row = {}) {
  return {
    id: row.id,
    title: row.title,
    media_type: row.media_type,
    watched_at: row.watched_at,
    source: row.source,
    season: row.season,
    episode: row.episode,
    poster_url: row.poster_url,
    sync_action: row.sync_action,
    watch_count: Array.isArray(row.playHistory) && row.playHistory.length ? row.playHistory.length : 1,
    sources: dedupeHistorySources([
      ...(Array.isArray(row.sources) ? row.sources : []),
      row.source,
    ]),
    media_key: row.media_key,
    show_title: row.show_title,
    episode_title: row.episode_title,
    tmdb_id: row.tmdb_id,
    tvdb_id: row.tvdb_id,
    show_poster_url: row.show_poster_url || null,
  };
}

export async function queryWatchHistoryPreview({ limit = 120 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 120, 1), 300);
  // The preview builds its own lightweight show index from the history rows
  // below. Calling getCachedShows() here rebuilt the entire TV library even
  // though the result was never consumed, making the dashboard's first
  // /api/history request block the event loop behind a full show projection.
  const caches = historyCaches();
  const previewVersion = getDataVersion();
  if (caches.historyPreviewCache.version === previewVersion && caches.historyPreviewCache.rows.has(safeLimit)) {
    return withSeasonPosterArtwork(caches.historyPreviewCache.rows.get(safeLimit));
  }
  // Reuse the full source cache when warm; a cold preview read selects only
  // identity, display, and trust fields, leaving dispatch payloads and retry state out.
  const source = caches.historyCache.version === previewVersion
    ? caches.historyCache.rows
    : timeCacheRebuild("dashboardPreviewSource", previewVersion, dataVersionTrigger(previewVersion), () => (
      selectDashboardPreviewHistoryStmt.all().map(rowToWatch)
    ));
  // A date that is only the day the history was imported is not a play date, so those rows stay off the
  // dashboard's Last Played until a real date is known.
  const all = source.filter((row) => !isImportDayDate(row));
  // The build yields part-way, so share one build between concurrent callers
  // (the background warm-up and a dashboard request) instead of running two.
  const buildKey = `${previewVersion}|${safeLimit}`;
  let pending = caches.historyPreviewBuilds.get(buildKey);
  if (!pending) {
    pending = buildHistoryPreview(all, safeLimit);
    caches.historyPreviewBuilds.set(buildKey, pending);
  }
  try {
    const combined = await pending;
    // A write can land while the build is yielding: still answer this request
    // from the generation it started on, but never cache that under a newer one.
    if (getDataVersion() === previewVersion) {
      if (caches.historyPreviewCache.version !== previewVersion) caches.historyPreviewCache = { version: previewVersion, rows: new Map() };
      caches.historyPreviewCache.rows.set(safeLimit, combined);
    }
    return withSeasonPosterArtwork(combined);
  } finally {
    if (caches.historyPreviewBuilds.get(buildKey) === pending) caches.historyPreviewBuilds.delete(buildKey);
  }
}

const DASHBOARD_PREVIEW_MOVIE_CAP = 24;

async function buildHistoryPreview(all, safeLimit) {
  // Same-title series must be enriched from the provider-aware episode group,
  // not a title map whose last entry wins. The resulting show_* fields let
  // dashboard history links use the same unambiguous route as the TV Shows
  // library cards.
  const showByEpisodeId = new Map();
  const showByAliasCoordinate = new Map();
  const previewShowRows = all.filter((row) => row.media_type === "episode" && isPlektTrackedWatchRow(row));
  const tvDedupedAll = dedupeHistory(previewShowRows);
  for (const group of await groupShowRowsYielding(tvDedupedAll)) {
    const hasProviderIdentity = Boolean(group.tvdb_id || group.tmdb_id || group.imdb_id);
    for (const episode of group.episodes || []) {
      if (episode.id && hasProviderIdentity) showByEpisodeId.set(String(episode.id), group);
      if (episode.season == null || episode.episode == null) continue;
      if (!hasProviderIdentity) continue;
      const aliasKey = `${rematchTitleAliasKey(group.title)}|${episode.season}|${episode.episode}`;
      const existing = showByAliasCoordinate.get(aliasKey);
      showByAliasCoordinate.set(aliasKey, existing === undefined ? group : existing === group ? group : null);
    }
  }
  // Whole history, not a raw-row window: one binge or rewatched movie must not crowd others out.
  const movieRows = all.filter((row) => row.media_type === "movie" && isPlektTrackedWatchRow(row));

  const tvDeduped = selectTvPreviewRows(tvDedupedAll.map((row) => {
    const compact = compactHistoryPreviewRow(row);
    const directShow = showByEpisodeId.get(String(row.id));
    const aliasKey = row.season == null || row.episode == null
      ? ""
      : `${rematchTitleAliasKey(row.show_title || row.title)}|${row.season}|${row.episode}`;
    const show = directShow || (aliasKey ? showByAliasCoordinate.get(aliasKey) : null);
    if (!show) return compact;
    return {
      ...compact,
      // Sparse episode rows can reuse series artwork without changing their
      // watch identity. Keep explicit show ids separate because an episode's
      // tmdb_id/tvdb_id may identify the episode rather than the series.
      poster_url: compact.poster_url || show.poster_url || null,
      show_poster_url: show.show_poster_url || null,
      show_imdb_id: show.imdb_id || null,
      show_tmdb_id: show.tmdb_id || null,
      show_tvdb_id: show.tvdb_id || null,
    };
  }), safeLimit);
  // The dashboard shows at most this many movie cards (public/modules/dashboard.js
  // getRowFitLimit), so the preview sends no more than that.
  const movieDeduped = dedupeHistory(movieRows).slice(0, Math.min(safeLimit, DASHBOARD_PREVIEW_MOVIE_CAP)).map((row) => {
    const compact = compactHistoryPreviewRow(row);
    const canonicalPoster = getCanonicalPosterUrl({
      media_type: "movie",
      title: row.title,
      tmdb_id: row.tmdb_id,
      imdb_id: row.imdb_id,
    });
    return {
      ...compact,
      poster_url: compact.poster_url || canonicalPoster || null,
    };
  });

  const combined = [...tvDeduped, ...movieDeduped];
  combined.sort((a, b) => b.watched_at.localeCompare(a.watched_at));
  return combined;
}

function withSeasonPosterArtwork(rows = []) {
  const seasonPostersByShow = new Map();
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (row?.media_type !== "episode" || row.season == null) return row;
    const identity = {
      media_type: "tv",
      title: row.show_title || showTitleFrom(row.title),
      tmdb_id: row.show_tmdb_id || "",
      tvdb_id: row.show_tvdb_id || "",
      imdb_id: row.show_imdb_id || "",
    };
    if (!identity.tmdb_id && !identity.tvdb_id) return row;
    const identityKey = `${identity.tmdb_id}|${identity.tvdb_id}|${identity.imdb_id}`;
    let seasonPosters = seasonPostersByShow.get(identityKey);
    if (!seasonPosters) {
      seasonPosters = getCanonicalSeasonPosterUrls(identity);
      seasonPostersByShow.set(identityKey, seasonPosters);
    }
    const poster = seasonPosters.get(Number(row.season));
    return poster ? { ...row, season_poster_url: poster } : row;
  });
}

function dispatchStatusFromTelemetry(value = "") {
  const parsed = parseDispatchTelemetry(value);
  if (parsed.forceSyncResolved) return "success";
  return parsed.status || "";
}

function telemetryHasTargetStatus(value = "") {
  const parsed = parseDispatchTelemetry(value);
  return parsed.targets.some((entry) => MEDIA_SERVER_HISTORY_SOURCES.has(entry.target));
}

function isLegacyInitialSyncPlaceholder(row = {}) {
  const parsed = parseDispatchTelemetry(row);
  return parsed.origin.toLowerCase().endsWith("_initial_sync")
    && !telemetryHasTargetStatus(parsed)
    && parsed.details.toLowerCase().includes("awaiting outbound sync telemetry");
}

function allNonSuccessTargetsNotFound(telemetry) {
  const parsed = parseDispatchTelemetry(telemetry);
  const targetEntries = parsed.targets.filter((entry) => MEDIA_SERVER_HISTORY_SOURCES.has(entry.target));
  if (!targetEntries.length) return false;
  const nonSuccess = targetEntries.filter((entry) => !["success", "fulfilled"].includes(entry.status));
  if (!nonSuccess.length) return false;
  return nonSuccess.every((entry) => entry.status === "not_found" || entry.detail.toLowerCase().includes("no matching item found"));
}

export async function querySyncJobs({ limit = 100, offset = 0, status = "outstanding", fresh = false } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const rows = fresh ? selectAllHistoryStmt.all().map(rowToWatch) : await getCachedHistory();

  const filtered = rows.filter((row) => {
    const parsed = parseDispatchTelemetry(row);
    const dispatchStatus = parsed.forceSyncResolved ? "success" : (parsed.status || "");
    if (status === "all") return true;
    if (status === "success") return dispatchStatus === "success";
    if (parsed.settled) return false;
    if (isLegacyInitialSyncPlaceholder(row)) return false;
    if (allNonSuccessTargetsNotFound(parsed)) return false;
    if (dispatchStatus === "skipped") {
      const telemetry = row.sync_dispatch_telemetry || "";
      const hasTargetStatus = telemetryHasTargetStatus(parsed);
      const isLoopOrImport = telemetry.includes("Echo loop caught") || telemetry.includes("Historical import");
      if (hasTargetStatus && !isLoopOrImport) return true;
      return false;
    }
    return dispatchStatus !== "success";
  });

  return filtered.slice(safeOffset, safeOffset + safeLimit);
}

export async function getWatchStats() {
  const caches = historyCaches();
  const version = getDataVersion();
  if (caches.statsCache.version === version && caches.statsCache.stats) return caches.statsCache.stats;
  const statsRebuildStartedAt = performance.now();

  // Suppress same-event echoes consistently with the history views.
  // getCachedHistory is intentionally uncapped: the TV Shows library already
  // needs the complete identity context, and reusing it here preserves the
  // exact JS grouping/echo semantics instead of reimplementing them in SQL.
  const rows = await enrichHistoryRowsWithShowArtwork(filterSameEventDuplicateRows(
    (await getCachedHistory()).filter(isPlektTrackedWatchRow),
  ));
  const statsMovieKeys = buildStatsMovieKeys(rows);
  const statsShowKeys = showGroupKeys(rows.filter((row) => row.media_type === "episode"));
  const movieKeys = new Set();
  let episodes = 0;
  const bySource = new Map();
  const byServer = new Map();
  const serverLabels = resolveServerLabelMap();
  const byShow = new Map();
  const byMonth = new Map();
  const byYear = new Map();
  const statsMonthPeriods = new Map();
  const allPeriod = createStatsPeriod("all", "All time");

  for (const sourceRow of rows) {
    const row = sourceRow.media_type === "movie"
      ? { ...sourceRow, _statsMovieKey: statsMovieKeys.get(sourceRow) }
      : { ...sourceRow, _statsShowKey: statsShowKeys.get(sourceRow) };
    const source = normalizePlatformSource(row.source);
    bySource.set(source, (bySource.get(source) || 0) + 1);
    bumpServerBreakdown(byServer, row, serverLabels);
    const month = String(row.watched_at || "").slice(0, 7) || "unknown";
    const year = month.slice(0, 4) || "unknown";
    byMonth.set(month, (byMonth.get(month) || 0) + 1);
    addRowToStatsPeriod(allPeriod, row, serverLabels);
    if (!byYear.has(year)) byYear.set(year, createStatsPeriod(year, year));
    addRowToStatsPeriod(byYear.get(year), row, serverLabels);
    if (row.media_type === "movie") {
      movieKeys.add(row.imdb_id || row.tmdb_id || row.tvdb_id || row.title);
    } else if (row.media_type === "episode") {
      episodes += 1;
      const show = statsShowKey(row);
      byShow.set(show, { title: row.show_title || showTitleFrom(row.title), count: (byShow.get(show)?.count || 0) + 1 });
    }
    const monthPeriod = statsMonthPeriods.get(month) || createStatsPeriod(month, month);
    addRowToStatsPeriod(monthPeriod, row, serverLabels);
    statsMonthPeriods.set(month, monthPeriod);
  }

  const sourceBreakdown = [...bySource.entries()].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count);
  const serverBreakdown = finalizeServerBreakdown(byServer);
  const monthlyActivity = [...byMonth.entries()].map(([month, count]) => ({ month, count })).sort((a, b) => a.month.localeCompare(b.month));
  const topShows = [...byShow.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title)).slice(0, 5);
  const yearlyReports = [...byYear.values()].map(finalizeStatsPeriod).sort((a, b) => b.period.localeCompare(a.period));
  const monthlyReports = [...statsMonthPeriods.values()].map(finalizeStatsPeriod).sort((a, b) => b.period.localeCompare(a.period));

  const stats = {
    total: rows.length,
    totalWatches: rows.length,
    movies: movieKeys.size,
    uniqueMoviesLogged: movieKeys.size,
    episodes,
    totalTvEpisodesTracked: episodes,
    topSource: sourceBreakdown[0]?.source || "none",
    topSourceCount: sourceBreakdown[0]?.count || 0,
    dbSizeBytes: 0,
    firstWatch: rows.at(-1)?.watched_at || null,
    lastWatch: rows[0]?.watched_at || null,
    sourceBreakdown,
    serverBreakdown,
    topShows,
    monthlyActivity,
    reports: {
      all: finalizeStatsPeriod(allPeriod),
      years: yearlyReports,
      months: monthlyReports,
    },
  };
  recordCacheRebuild("stats", {
    version,
    trigger: dataVersionTrigger(version),
    durationMs: performance.now() - statsRebuildStartedAt,
    items: stats?.reports?.months?.length ?? null,
  });
  caches.statsCache = { version, stats };
  return stats;
}

export async function getWatchRecordByIdLight(id) {
  const row = selectByIdStmt.get(String(id)) || selectByMediaKeyStmt.all(String(id))[0];
  return rowToWatch(row);
}

const {
  clearWatchArtworkUrls,
  clearRelatedWatchArtworkUrls,
  updateWatchPosterUrl,
  relatedPosterRows,
  setWatchPosterUrls,
  setWatchBackdropUrl,
  countMissingPosterTrackerRows,
  listMissingPosterTrackerRows,
  stampWatchPoster,
  queryHistoryArtwork,
  enrichHistoryRowsWithShowArtwork,
} = createHistoryArtworkRepository({
  // Resolve the per-user cache on demand. Rewatch helpers can import this
  // repository before historyCacheState has finished initializing.
  historyCaches: () => historyCaches(),
  rowToWatch,
  trackedHistoryWhereSql,
  getStoredHistoryVersion,
  invalidateHistoryDerivedCaches,
  invalidateAfterRowMetaWrite,
  async loadArtworkGroups() {
    const episodes = (await getCachedHistory()).filter(row => row?.media_type === "episode" && isPlektTrackedEpisodeRow(row));
    return groupShowRowsYielding(dedupeHistory(episodes));
  },
});

export {
  clearWatchArtworkUrls,
  clearRelatedWatchArtworkUrls,
  updateWatchPosterUrl,
  relatedPosterRows,
  setWatchPosterUrls,
  setWatchBackdropUrl,
  countMissingPosterTrackerRows,
  listMissingPosterTrackerRows,
  stampWatchPoster,
  queryHistoryArtwork,
};

export async function listLibraryItemsForRefresh() {
  const movieMap = new Map();
  for (const row of (await getCachedMovies()).filter(isPlektTrackedWatchRow)) {
    const key = row.tmdb_id ? `tmdb:${row.tmdb_id}` : `title:${canonicalTitleKey(row.title)}`;
    let group = movieMap.get(key);
    if (!group) { group = { mediaType: "movie", tmdbId: row.tmdb_id || "", title: row.title, records: [] }; movieMap.set(key, group); }
    if (row.id) group.records.push({ id: row.id, poster: row.poster_url || "" });
    if (!group.tmdbId && row.tmdb_id) group.tmdbId = row.tmdb_id;
  }

  const showMap = new Map();
  for (const row of (await getCachedHistory()).filter((r) => r.media_type === "episode" && isPlektTrackedWatchRow(r))) {
    const title = showTitleFrom(row.title);
    const key = canonicalTitleKey(title) || title.toLowerCase();
    let group = showMap.get(key);
    if (!group) { group = { mediaType: "tv", tmdbId: cachedShowTmdbId(row.tmdb_id), title, records: [], _repAt: "" }; showMap.set(key, group); }
    if (row.id) group.records.push({ id: row.id, poster: row.poster_url || "" });
    if ((row.watched_at || "") >= group._repAt) {
      group._repAt = row.watched_at || "";
      group.tmdbId = cachedShowTmdbId(group.tmdbId, row.tmdb_id);
      group.title = title;
    }
  }

  return [
    ...movieMap.values(),
    ...[...showMap.values()].map(({ _repAt, ...rest }) => rest),
  ];
}

export async function getWatchRecordById(id) {
  let dbRow = selectByIdStmt.get(String(id));
  if (!dbRow && id) {
    const byKey = selectByMediaKeyStmt.all(String(id));
    if (byKey.length) dbRow = byKey[0];
  }
  const row = rowToWatch(dbRow);
  if (!row) return null;
  if (row.media_key) {
    const siblings = selectByMediaKeyStmt.all(row.media_key).map(rowToWatch)
      .filter(isPlektTrackedWatchRow)
      .sort((a, b) => String(b.watched_at || "").localeCompare(String(a.watched_at || "")));
    const matches = filterSameEventDuplicateRows(siblings);
    row.playHistory = matches.map(playHistoryEntry).filter((entry) => entry.watched_at);
    row.playHistory.sort((a, b) => a.watched_at.localeCompare(b.watched_at));
  } else {
    row.playHistory = [playHistoryEntry(row)].filter((entry) => entry.watched_at);
  }
  return row;
}

export async function getWatchRecordByMediaKey(mediaKey, minWatchedAt = null) {
  const rows = selectByMediaKeyStmt.all(mediaKey);
  if (!rows.length) return null;
  const sorted = rows.sort((a, b) => (b.watched_at || "").localeCompare(a.watched_at || ""));
  const recent = sorted[0];
  if (minWatchedAt && recent.watched_at < minWatchedAt) return null;
  return rowToWatch(recent);
}

// Fix Match operates at show scope. Performing one update-watch request per
// episode is especially expensive over a deployed connection because each
// request also invalidates derived caches. Stamp every episode in one SQLite
// transaction, invalidate once, then rebuild remote-derived progress metadata
// after the response path has completed.
// Swaps the show-name segment of an episode title, keeping the SxxEyy
// coordinates and any episode-name suffix. Replacing everything ahead of the
// coordinates also drops a stale trailing year from the old name.
function retitledEpisode(existingTitle = "", newShowTitle = "", season = null, episode = null) {
  const text = cleanString(decodeBasicHtmlEntities(existingTitle));
  const coordinateMatch = text.match(/^(.*?)(\s+-\s+S\d{1,3}E\d{1,3}\b.*)$/i);
  if (coordinateMatch) return `${newShowTitle}${coordinateMatch[2]}`;
  if (season != null && episode != null) {
    return `${newShowTitle} - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
  }
  return newShowTitle;
}

// A provider can omit the country/year qualifier from an episode title even
// when the matched series carries it (for example, "The Assembly" vs
// "The Assembly (UK)"). When Fix Match is explicitly applied to the
// qualified series, title-only rows with the same episode coordinates are safe
// to absorb into that match; rows that already have provider ids remain scoped
// to their own identity cluster.
function rematchTitleAliasKey(value = "") {
  return canonicalShowTitleKey(String(value || "").replace(/\s*\([^)]*\)\s*$/, ""));
}

// Two different shows can share one name (Scrubs 2001 and 2026, Kin, The Bay). Each carries its own
// provider ids, and both can have a season 1 episode 1. Fix Match is a repair for one show, so it must
// never sweep a same-named show along with it.
function rowIdentityTokens(row = {}) {
  return ["tvdb", "tmdb", "imdb"]
    .map((kind) => [kind, cleanString(row[`${kind}_id`])])
    .filter(([, value]) => value)
    .map(([kind, value]) => `${kind}:${value}`);
}

export function clusterRowsByIdentity(rows = []) {
  const parent = rows.map((_, index) => index);
  const find = (index) => {
    let at = index;
    while (parent[at] !== at) { parent[at] = parent[parent[at]]; at = parent[at]; }
    return at;
  };
  const owner = new Map();
  rows.forEach((row, index) => {
    for (const token of rowIdentityTokens(row)) {
      if (owner.has(token)) parent[find(index)] = find(owner.get(token));
      else owner.set(token, index);
    }
  });
  const clusters = new Map();
  rows.forEach((row, index) => {
    if (!rowIdentityTokens(row).length) return;
    const root = find(index);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(row);
  });
  return [...clusters.values()];
}

const episodeCoordinateKeys = (rows) => new Set(rows.map((row) => `${row.season ?? ""}:${row.episode ?? ""}`));
const sharesCoordinate = (a, b) => [...a].some((key) => b.has(key));

// The rows Fix Match may touch. Same-named shows that have different provider ids AND cover the same
// episode numbers are different shows (one show has one S01E01); they are left alone. Per-episode wrong
// ids never overlap, so a real repair of one show still reaches every episode.
export function scopeRematchRowsToAnchorShow(rows = [], anchor = null) {
  const identified = clusterRowsByIdentity(rows);
  if (identified.length < 2) return { rows, leftAlone: [], error: "" };
  const anchorCluster = anchor ? identified.find((cluster) => cluster.some((row) => row.id === anchor.id)) : null;
  const anchorCoordinates = anchorCluster ? episodeCoordinateKeys(anchorCluster) : new Set();
  const excluded = anchorCluster
    ? identified.filter((cluster) => cluster !== anchorCluster && sharesCoordinate(anchorCoordinates, episodeCoordinateKeys(cluster)))
    : identified.filter((cluster, index) => identified.some((other, otherIndex) => otherIndex !== index && sharesCoordinate(episodeCoordinateKeys(cluster), episodeCoordinateKeys(other))));
  if (!excluded.length) return { rows, leftAlone: [], error: "" };
  if (!anchorCluster) {
    return { rows: [], leftAlone: [], error: "Plekt holds more than one show with this name. Open Fix Match from one of that show's own episodes." };
  }
  const excludedCoordinates = episodeCoordinateKeys(excluded.flat());
  const kept = identified.filter((cluster) => cluster === anchorCluster
    || (!excluded.includes(cluster) && !sharesCoordinate(excludedCoordinates, episodeCoordinateKeys(cluster)))).flat();
  const keptIds = new Set(kept.map((row) => row.id));
  return { rows: kept, leftAlone: rows.filter((row) => !keptIds.has(row.id)), excluded: excluded.flat(), error: "" };
}

// "Never watched" on one of two same-named shows. The scope is the anchor's own show only: its identity
// cluster (rows that share a TVDB, TMDB or IMDb id, directly or through another row). Rows with no ids and
// every other cluster are never included, and the request is refused unless a same-named show with different
// ids repeats this show's episode numbers (a genuine twin). Unwatched markers are not watches, so they are
// ignored everywhere here.
export function neverWatchedScopeForAnchor(id = "") {
  const anchor = id ? selectByIdStmt.get(String(id)) : null;
  if (!anchor) return { ok: false, error: "Watch record not found" };
  if (normalizeMediaType(anchor.media_type) !== "episode") return { ok: false, error: "Never watched is only offered for TV shows." };
  const title = cleanString(anchor.show_title || showTitleFrom(anchor.title));
  if (!title) return { ok: false, error: "This watch has no show title." };
  const showKey = canonicalTitleKey(showTitleFrom(title));
  const isWatch = (row) => !["unwatched", "unplayed"].includes(String(row.sync_action || "watched").toLowerCase());
  if (!isWatch(anchor)) return { ok: false, error: `This ${title} watch has already been removed.` };
  const sameName = selectAllEpisodesStmt.all().filter((row) => isWatch(row) && canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === showKey);
  const clusters = clusterRowsByIdentity(sameName);
  const own = clusters.find((cluster) => cluster.some((row) => String(row.id) === String(anchor.id)));
  if (!own) return { ok: false, error: `This ${title} watch has no ID of its own, so Plekt cannot tell which show it belongs to.` };
  const ownCoordinates = episodeCoordinateKeys(own);
  const twins = clusters.filter((cluster) => cluster !== own && sharesCoordinate(ownCoordinates, episodeCoordinateKeys(cluster)));
  if (!twins.length) return { ok: false, error: `Plekt does not hold a second show called ${title} with the same episode numbers, so this is not a twin show.` };
  return { ok: true, title, anchor, rows: own, twins };
}

export async function rematchShowWatchRecords({ id = "", showTitle = "", tvdbId = "", newShowTitle = "", posterUrl = "" } = {}) {
  const cleanTvdbId = cleanString(tvdbId);
  if (!cleanTvdbId) return { ok: false, error: "tvdb_id is required" };

  const anchor = id ? selectByIdStmt.get(String(id)) : null;
  if (id && !anchor) return { ok: false, error: "Watch record not found" };
  if (anchor && anchor.media_type !== "episode") return { ok: false, error: "Watch record is not a TV episode" };

  const resolvedTitle = cleanString(anchor?.show_title || (anchor?.title ? showTitleFrom(anchor.title) : showTitle));
  if (!resolvedTitle) return { ok: false, error: "show_title is required" };

  // The show the user picked. Fix Match corrects which series these episodes
  // belong to, so the stored name has to follow the new match - otherwise a
  // mismatched or "Unknown Show" group keeps its old name and stays parked on
  // the old route even though the ids now point somewhere else.
  const cleanNewShowTitle = cleanString(newShowTitle);
  const renameTo =
    cleanNewShowTitle && canonicalTitleKey(cleanNewShowTitle) !== canonicalTitleKey(resolvedTitle)
      ? cleanNewShowTitle
      : "";

  // Not just an exact show_title_lower match, and not only as a fallback
  // when that finds nothing: this show's own episode rows can carry
  // different exact show_title text over time (a trailing "(YYYY)" present
  // on some inserts, absent on others - see the matching comment in
  // queryShowDetail), so an exact match alone can silently repair only a
  // subset of the show's real episodes while leaving the rest - including,
  // confusingly, rows that still look wrong afterward - on their old,
  // mismatched identity. Scan by the same normalized key every row is
  // grouped by everywhere else instead, so Fix Match always repairs every
  // episode of the show in one pass.
  const showKey = canonicalTitleKey(showTitleFrom(resolvedTitle));
  const allEpisodeRows = selectAllEpisodesStmt.all();
  const allExactRows = allEpisodeRows.filter((row) => (
    canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === showKey
  ));
  const scope = scopeRematchRowsToAnchorShow(allExactRows, anchor);
  if (scope.error) return { ok: false, error: scope.error };
  const exactRows = scope.rows;
  const scoped = scope.leftAlone.length > 0;
  // Pointing this show at an id a same-named show already uses would merge the two. Merge shows is the
  // deliberate tool for that.
  if (scoped && scope.excluded.some((row) => cleanString(row.tvdb_id) === cleanTvdbId)) {
    return { ok: false, error: `Plekt already holds a different show called ${resolvedTitle} with that ID. Use Merge shows if they are the same show.` };
  }
  const targetCoordinates = new Set(exactRows.map((row) => `${row.season ?? ""}:${row.episode ?? ""}`));
  const selectedTitle = cleanNewShowTitle || resolvedTitle;
  const aliasRows = !scoped && cleanNewShowTitle && rematchTitleAliasKey(resolvedTitle) === rematchTitleAliasKey(selectedTitle)
    ? allEpisodeRows.filter((row) => {
      if (exactRows.includes(row)) return false;
      if (cleanString(row.imdb_id) || cleanString(row.tmdb_id) || cleanString(row.tvdb_id)) return false;
      if (rematchTitleAliasKey(row.show_title || row.title) !== rematchTitleAliasKey(selectedTitle)) return false;
      return targetCoordinates.has(`${row.season ?? ""}:${row.episode ?? ""}`);
    })
    : [];
  const rows = [...exactRows, ...aliasRows];
  if (!rows.length) return { ok: false, error: "No episodes found for show" };

  // Selecting the already-current result is a valid Fix Match action. It is
  // especially important for Trakt not-found issues: the local identity may
  // already be correct, but the user still needs this action to continue to
  // the normal metadata warm-up and failed-entry retry flow. The transaction
  // below is idempotent and also repairs any stale title-only aliases.

  const oldTmdbIds = new Set(rows.map((row) => cleanString(row.tmdb_id)).filter(Boolean));
  // The progress cache can hold a resolved tmdb_id that was never written back
  // onto any row (e.g. resolved from an earlier ambiguous title search), so it
  // wouldn't be caught by oldTmdbIds above - drop it too or queryShowDetail's
  // cachedShowTmdbId() keeps serving it as the "cached" candidate.
  const cachedProgressTmdbId = cleanString(getCachedShowProgress(showKey)?.tmdb_id);
  // With same-named shows present, the title's cached entry may belong to the one left alone.
  if (cachedProgressTmdbId && (!scoped || oldTmdbIds.has(cachedProgressTmdbId))) oldTmdbIds.add(cachedProgressTmdbId);
  const mediaKeys = new Set(rows.map((row) => cleanString(row.media_key)).filter(Boolean));
  // A restore can leave a watched playstate row without a corresponding
  // watch-history row (for example, when the failed projection retained only
  // the target's identity). Include those rows in the match migration when
  // their title and episode coordinates belong to this show, otherwise Fix
  // Match repairs the history while the stale target identity remains behind.
  const orphanPlaystateRows = db.prepare("SELECT * FROM playstate WHERE media_type = 'episode'").all().filter((playstate) => {
    if (canonicalShowTitleKey(showTitleFrom(playstate.title || "")) !== showKey) return false;
    // A title-only playstate row could belong to either same-named show; only move one that names this one.
    if (scoped && !rows.some((row) => cleanString(row.tvdb_id) && cleanString(row.tvdb_id) === cleanString(playstate.tvdb_id))) return false;
    const titleCoordinates = episodeCoordinatesFromTitle(playstate.title || "");
    const season = playstate.season ?? titleCoordinates.season;
    const episode = playstate.episode ?? titleCoordinates.episode;
    return rows.some((row) => Number(row.season) === Number(season) && Number(row.episode) === Number(episode));
  });
  const updatedAt = Date.now();

  // Old media_key -> new media_key, collected while the rows are rewritten so the
  // playstate rows keyed by the old value can follow in the same transaction.
  const keyMigrations = new Map();

  transaction(() => {
    for (const row of rows) {
      const rematchJson = JSON.stringify(parseDispatchTelemetry({
        sync_dispatch_telemetry: "Identity updated via Fix Match. Pending outbound sync.",
        source_connection_id: row.source_connection_id || "",
        source_server_id: row.source_server_id || "",
        source: row.source || "",
      }));
      rematchShowEpisodeStmt.run(cleanTvdbId, rematchJson, updatedAt, row.id);

      const renameAliasRow = aliasRows.includes(row) && cleanNewShowTitle && canonicalTitleKey(row.show_title || row.title) !== canonicalTitleKey(cleanNewShowTitle);
      const nextShowTitle = renameTo || (renameAliasRow ? cleanNewShowTitle : "");
      const nextTitle = nextShowTitle ? retitledEpisode(row.title, nextShowTitle, row.season, row.episode) : row.title;
      if (nextShowTitle) {
        updateShowTitleStmt.run(
          nextTitle,
          nextTitle.toLowerCase(),
          nextShowTitle,
          nextShowTitle.toLowerCase(),
          updatedAt,
          row.id,
        );
      }

      // The key encodes the identity that just changed, so it has to be rebuilt
      // from what the row now holds - otherwise it keeps pointing at the old
      // show and playstate lookups miss.
      const previousKey = cleanString(row.media_key);
      const nextKey = mediaKeyFor({
        media_type: "episode",
        season: row.season,
        episode: row.episode,
        tvdb_id: cleanTvdbId,
        title: nextTitle,
      });
      if (nextKey && nextKey !== previousKey) {
        updateWatchMediaKeyStmt.run(nextKey, updatedAt, row.id);
        if (previousKey) keyMigrations.set(previousKey, { nextKey, title: nextTitle });
      }
    }

    for (const playstate of orphanPlaystateRows) {
      const titleCoordinates = episodeCoordinatesFromTitle(playstate.title || "");
      const season = playstate.season ?? titleCoordinates.season;
      const episode = playstate.episode ?? titleCoordinates.episode;
      const previousKey = cleanString(playstate.media_key);
      const nextTitle = renameTo
        ? retitledEpisode(playstate.title, renameTo, season, episode)
        : playstate.title;
      const nextKey = mediaKeyFor({
        media_type: "episode",
        season,
        episode,
        tvdb_id: cleanTvdbId,
        title: nextTitle,
      });
      if (previousKey && nextKey && nextKey !== previousKey) {
        keyMigrations.set(previousKey, { nextKey, title: nextTitle });
      }
    }

    for (const [previousKey, { nextKey, title }] of keyMigrations) {
      // A playstate row may already sit at the destination when only some of the
      // episodes were mis-keyed. The row already at the correct key is the
      // authoritative one, so drop the stale source rather than collide with it.
      if (selectPlaystateKeyStmt.get(nextKey)) deletePlaystateByKeyStmt.run(previousKey);
      else movePlaystateKeyStmt.run(nextKey, cleanTvdbId, title, title.toLowerCase(), updatedAt, previousKey);
    }

    for (const mediaKey of new Set([...mediaKeys, ...keyMigrations.keys()])) deletePosterCacheByMediaKeySync(mediaKey);
    for (const tmdbId of oldTmdbIds) deleteTmdbMetadataStmt.run(`tv_${tmdbId}`);
    deleteTvdbMetadataStmt.run(`series_${cleanTvdbId}`);
  });

  // Drop the stale cached progress entry (and its cached tmdb_id) synchronously
  // so a request for this show between now and the background refresh below
  // can't have the old show's id served back to it via queryShowDetail(). After
  // a rename both names have to be cleared: the old entry would otherwise leave
  // a ghost of the previous show behind.
  clearCachedShowProgress(resolvedTitle);
  if (renameTo) clearCachedShowProgress(renameTo);

  const refreshedShowTitle = renameTo || resolvedTitle;
  const selectedPosterUrl = cleanString(posterUrl);
  if (selectedPosterUrl) {
    saveCanonicalPoster({
      media_type: "tv",
      title: refreshedShowTitle,
      tvdb_id: cleanTvdbId,
    }, selectedPosterUrl, { source: "fix-match" });
  }
  queueShowProgressUpdate(refreshedShowTitle);
  // Fix Match clears the old provider ids and artwork synchronously. Queue the
  // newly selected series identity separately so the homepage's cache-only
  // cards can use the corrected show poster/details without requiring the user
  // to visit the show page first. The progress refresh below also asks for
  // metadata, but this explicit queue keeps artwork warm even when that cache
  // update is delayed or is interrupted by a restart.
  try {
    queueTmdbMetadataWarmup([{
      mediaType: "tv",
      title: refreshedShowTitle,
      ids: { tvdbId: cleanTvdbId },
    }], { reason: "fix-match" });
  } catch (error) {
    // Metadata is an enrichment side effect. A successful identity rematch
    // must not be rolled back because the optional warm-up queue is unavailable.
    console.warn(`[dataRepo] Fix Match metadata warm-up queue failed for ${refreshedShowTitle}: ${error?.message || error}`);
  }
  bumpDataVersion();
  await invalidateHistoryDerivedCaches("rematchShowWatchRecords");
  setImmediate(() => {
    flushShowProgressUpdates().catch((error) => {
      console.error("[dataRepo] Background show progress refresh failed after Fix Match", error);
    });
  });

  return {
    ok: true,
    updatedRows: rows.length,
    leftAloneRows: scope.leftAlone.length,
    showTitle: renameTo || resolvedTitle,
    previousShowTitle: resolvedTitle,
    renamed: Boolean(renameTo || aliasRows.some((row) => cleanNewShowTitle && canonicalTitleKey(row.show_title || row.title) !== canonicalTitleKey(cleanNewShowTitle))),
    tvdbId: cleanTvdbId,
  };
}

// Trakt/TMDB can publish a continuation as a new series while TVDB keeps it
// under the original series and season numbering. Store that provider-only
// mapping on the affected local episode rows; the canonical TVDB show and its
// local coordinates must remain untouched for metadata and media-server sync.
export async function setTraktEpisodeMatch({
  id = "",
  showTitle = "",
  traktTmdbId = "",
  sourceSeason = null,
  sourceEpisode = null,
  targetSeason = 1,
  targetEpisode = null,
} = {}) {
  const cleanTmdbId = cleanString(traktTmdbId);
  if (!cleanTmdbId) return { ok: false, error: "trakt_tmdb_id is required" };
  const cleanSourceSeason = Number(sourceSeason);
  const cleanSourceEpisode = sourceEpisode == null || sourceEpisode === "" ? null : Number(sourceEpisode);
  const cleanTargetSeason = Number(targetSeason);
  const cleanTargetEpisode = targetEpisode == null || targetEpisode === "" ? null : Number(targetEpisode);
  if (!Number.isInteger(cleanSourceSeason) || cleanSourceSeason < 0) return { ok: false, error: "source_season is required" };
  if (cleanSourceEpisode != null && (!Number.isInteger(cleanSourceEpisode) || cleanSourceEpisode < 1)) return { ok: false, error: "source_episode is invalid" };
  if (!Number.isInteger(cleanTargetSeason) || cleanTargetSeason < 0) return { ok: false, error: "target_season is invalid" };
  if (cleanTargetEpisode != null && (!Number.isInteger(cleanTargetEpisode) || cleanTargetEpisode < 1)) return { ok: false, error: "target_episode is invalid" };

  const anchor = id ? selectByIdStmt.get(String(id)) : null;
  if (id && !anchor) return { ok: false, error: "Watch record not found" };
  if (anchor && anchor.media_type !== "episode") return { ok: false, error: "Watch record is not a TV episode" };
  const resolvedTitle = cleanString(anchor?.show_title || (anchor?.title ? showTitleFrom(anchor.title) : showTitle));
  if (!resolvedTitle) return { ok: false, error: "show_title is required" };

  const showKey = canonicalTitleKey(showTitleFrom(resolvedTitle));
  const rows = selectAllEpisodesStmt.all().filter((row) => (
    canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === showKey
    && Number(row.season) === cleanSourceSeason
    && (cleanSourceEpisode == null || Number(row.episode) === cleanSourceEpisode)
  ));
  if (!rows.length) return { ok: false, error: "No episodes found for show and season" };

  const updatedAt = Date.now();
  transaction(() => {
    for (const row of rows) {
      const current = normalizeWatchProvenance(row.watch_provenance) || buildWatchProvenance({ source: row.source });
      const overrides = current.provider_overrides || {};
      const trakt = {
        ...(overrides.trakt || {}),
        tmdb_id: cleanTmdbId,
        season: cleanTargetSeason,
        episode: cleanTargetEpisode == null ? Number(row.episode) : cleanTargetEpisode,
      };
      const next = normalizeWatchProvenance({
        ...current,
        provider_overrides: { ...overrides, trakt },
      });
      db.prepare("UPDATE watch_history SET watch_provenance = ?, updated_at = ?, sync_retry_count = 0, sync_next_retry_at = 0 WHERE id = ?")
        .run(toJson(next), updatedAt, row.id);
    }
  });

  bumpDataVersion();
  await invalidateHistoryDerivedCaches("setTraktEpisodeMatch");
  return {
    ok: true,
    updatedRows: rows.length,
    showTitle: resolvedTitle,
    traktTmdbId: cleanTmdbId,
    sourceSeason: cleanSourceSeason,
    targetSeason: cleanTargetSeason,
  };
}

// Remove only the provider-specific Trakt mapping after a background identity
// check has proved that Trakt now uses the canonical TVDB series and season
// numbering. Local/media-server identity fields are intentionally untouched.
export async function clearTraktProviderOverrides(rows = []) {
  assertRestoreWriteAllowed("scheduled_trakt_reconciliation");
  const ids = [...new Set((Array.isArray(rows) ? rows : []).map((row) => String(row?.id || "").trim()).filter(Boolean))];
  if (!ids.length) return { ok: true, updatedRows: 0 };

  const updatedAt = Date.now();
  let updatedRows = 0;
  transaction(() => {
    for (const id of ids) {
      const existing = selectByIdStmt.get(id);
      const current = normalizeWatchProvenance(existing?.watch_provenance);
      if (!existing || !current?.provider_overrides?.trakt) continue;
      const { trakt: _removed, ...remainingOverrides } = current.provider_overrides;
      const nextProvenance = normalizeWatchProvenance({
        ...current,
        provider_overrides: Object.keys(remainingOverrides).length ? remainingOverrides : undefined,
      });
      const reconText = "Trakt provider mapping reconciled. Pending outbound sync.";
      const reconResolved = resolveTelemetryFields(reconText, null, existing);
      db.prepare(`UPDATE watch_history
        SET watch_provenance = ?, sync_dispatch_telemetry = ?, sync_dispatch_json = ?, sync_retry_count = 0,
            sync_next_retry_at = 0, updated_at = ?
        WHERE id = ?`).run(
        toJson(nextProvenance),
        reconResolved.text,
        reconResolved.json,
        updatedAt,
        id,
      );
      recordWatchAuditEvent({
        eventType: "history_record_updated",
        timestamp: updatedAt,
        action: existing.sync_action || "watched",
        watchRecordId: existing.id,
        mediaKey: existing.media_key,
        mediaType: existing.media_type,
        title: existing.title,
        showTitle: existing.show_title,
        source: "scheduled_trakt_reconciliation",
        ids: { imdb: existing.imdb_id, tmdb: existing.tmdb_id, tvdb: existing.tvdb_id },
        season: existing.season,
        episode: existing.episode,
        status: "updated",
        details: "Trakt now agrees with the canonical TVDB series and local season numbering; queued outbound sync.",
        payload: { previousProviderOverrides: current.provider_overrides, updatedAt },
      });
      updatedRows += 1;
    }
  });

  if (updatedRows) {
    bumpDataVersion();
    await invalidateHistoryDerivedCaches("clearTraktProviderOverrides");
  }
  return { ok: true, updatedRows };
}

const updateShowTitleStmt = db.prepare("UPDATE watch_history SET title = ?, title_lower = ?, show_title = ?, show_title_lower = ?, updated_at = ? WHERE id = ?");

export async function mergeShows(sourceTitle, targetTitle) {
  if (!sourceTitle || !targetTitle) throw new Error("source_title and target_title are required");
  const sourceKey = canonicalTitleKey(sourceTitle);
  const targetKey = canonicalTitleKey(targetTitle);
  if (sourceKey === targetKey) throw new Error("source and target are the same show");

  // Queue updates for both shows
  queueShowProgressUpdate(sourceTitle);
  queueShowProgressUpdate(targetTitle);

  let docs = selectEpisodesByShowLowerStmt.all(sourceTitle.toLowerCase());
  if (!docs.length) {
    docs = selectAllEpisodesStmt.all().filter((row) => {
      const raw = row.show_title || row.title || "";
      return canonicalTitleKey(showTitleFrom(raw)) === sourceKey;
    });
    if (!docs.length) throw new Error("No episodes found for source show");
  }

  const escaped = sourceTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mergeId = crypto.randomUUID();
  const mergedAt = Date.now();
  const snapshot = docs.map((row) => ({
    id: row.id,
    title: row.title,
    title_lower: row.title_lower,
    show_title: row.show_title,
    show_title_lower: row.show_title_lower,
  }));
  transaction(() => {
    insertShowMergeStmt.run(mergeId, sourceTitle, targetTitle, toJson(snapshot), mergedAt);
    for (const row of docs) {
      const oldTitle = row.title || "";
      const newTitle = oldTitle.replace(new RegExp(`^${escaped}`, "i"), targetTitle);
      updateShowTitleStmt.run(newTitle, newTitle.toLowerCase(), targetTitle, targetTitle.toLowerCase(), Date.now(), row.id);
    }
  });
  await invalidateHistoryDerivedCaches("mergeShows");
  return { id: mergeId, merged: docs.length };
}

export function listShowMerges({ targetTitle = "" } = {}) {
  const targetKey = canonicalTitleKey(targetTitle);
  return listShowMergesStmt.all()
    .filter((row) => !targetKey || canonicalTitleKey(row.target_title) === targetKey)
    .map((row) => ({
      id: row.id,
      sourceTitle: row.source_title,
      targetTitle: row.target_title,
      mergedAt: Number(row.merged_at || 0),
      revertedAt: Number(row.reverted_at || 0),
      active: !row.reverted_at,
    }));
}

export async function unmergeShow(mergeId = "") {
  const merge = selectShowMergeStmt.get(String(mergeId || ""));
  if (!merge) throw new Error("Merge record not found");
  if (merge.reverted_at) throw new Error("Merge has already been undone");
  const rows = parseJson(merge.rows_json, []);
  if (!Array.isArray(rows) || !rows.length) throw new Error("Merge record has no restorable rows");
  const restoreStmt = db.prepare(`UPDATE watch_history
    SET title = ?, title_lower = ?, show_title = ?, show_title_lower = ?, updated_at = ?
    WHERE id = ?`);
  const now = Date.now();
  let restored = 0;
  transaction(() => {
    for (const row of rows) {
      const result = restoreStmt.run(row.title, row.title_lower, row.show_title, row.show_title_lower, now, row.id);
      restored += Number(result.changes || 0);
    }
    revertShowMergeStmt.run(now, merge.id);
  });
  queueShowProgressUpdate(merge.source_title);
  queueShowProgressUpdate(merge.target_title);
  await invalidateHistoryDerivedCaches("unmergeShow");
  return { restored, sourceTitle: merge.source_title, targetTitle: merge.target_title };
}

const selectNullSeasonEpisodeRowsStmt = db.prepare(
  "SELECT id, title, media_key, season, episode, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'episode' AND season IS NULL",
);
const updateWatchSeasonStmt = db.prepare("UPDATE watch_history SET season = ?, updated_at = ? WHERE id = ?");
const movePlaystateSeasonKeyStmt = db.prepare(
  "UPDATE playstate SET media_key = ?, season = ?, updated_at = ? WHERE media_key = ?",
);
const STARTUP_BACKFILL_BATCH_SIZE = 100;

// Episode rows with no season number cannot match reliably for sync and do not
// count toward show progress, but the season is still written in the title
// ("Show - S00E13"). Recovering it also changes what mediaKeyFor produces, so the
// key is rebuilt and the playstate row keyed by the old value follows in the same
// transaction - leaving those out of step would strand the watched state.
export async function backfillMissingEpisodeSeasons() {
  const rows = selectNullSeasonEpisodeRowsStmt.all();
  if (!rows.length) return 0;

  const updatedAt = Date.now();
  let fixed = 0;
  for (let offset = 0; offset < rows.length; offset += STARTUP_BACKFILL_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + STARTUP_BACKFILL_BATCH_SIZE);
    let batchFixed = 0;
    transaction(() => {
      const keyMigrations = new Map();
      for (const row of batch) {
        const { season } = episodeCoordinatesFromTitle(row.title);
        if (season == null || !Number.isFinite(Number(season))) continue;

        updateWatchSeasonStmt.run(Number(season), updatedAt, row.id);
        batchFixed++;

        const previousKey = cleanString(row.media_key);
        const nextKey = mediaKeyFor({
          media_type: "episode",
          season: Number(season),
          episode: row.episode,
          imdb_id: row.imdb_id,
          tmdb_id: row.tmdb_id,
          tvdb_id: row.tvdb_id,
          title: row.title,
        });
        if (nextKey && nextKey !== previousKey) {
          updateWatchMediaKeyStmt.run(nextKey, updatedAt, row.id);
          if (previousKey) keyMigrations.set(previousKey, { nextKey, season: Number(season) });
        }
      }

      for (const [previousKey, { nextKey, season }] of keyMigrations) {
        if (selectPlaystateKeyStmt.get(nextKey)) deletePlaystateByKeyStmt.run(previousKey);
        else movePlaystateSeasonKeyStmt.run(nextKey, season, updatedAt, previousKey);
      }
    });
    fixed += batchFixed;
    await yieldToEventLoop();
  }

  if (fixed) {
    await invalidateHistoryDerivedCaches("backfillMissingEpisodeSeasons");
    console.log(`[dataRepo] backfillMissingEpisodeSeasons: recovered ${fixed} of ${rows.length} season numbers`);
  }
  return fixed;
}

export async function backfillUnknownShowTitles() {
  const rows = selectUnknownShowRowsStmt.all();
  if (!rows.length) return 0;
  let fixed = 0;
  for (let offset = 0; offset < rows.length; offset += STARTUP_BACKFILL_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + STARTUP_BACKFILL_BATCH_SIZE);
    let batchFixed = 0;
    transaction(() => {
      for (const row of batch) {
        let recovered = recoverShowTitle(row.tmdb_id, row.tvdb_id);
        let newTitle = null;
        if (recovered) {
          const oldTitle = row.title || "";
          newTitle = oldTitle.replace(/^Unknown Show(\s+-\s+S\d)/i, `${recovered}$1`);
        } else {
          // No sibling record shares this episode's ids (e.g. Plex supplies only
          // episode-unique TMDB/IMDb ids). Fall back to the resolved title recorded
          // in the dispatch telemetry, which also restores the episode coordinate.
          const fromTelemetry = recoverTitleFromTelemetry(row.sync_dispatch_telemetry);
          if (fromTelemetry) {
            recovered = fromTelemetry.showTitle;
            newTitle = fromTelemetry.fullTitle;
          }
        }
        if (!recovered || !newTitle) continue;
        updateShowTitleStmt.run(newTitle, newTitle.toLowerCase(), recovered, recovered.toLowerCase(), Date.now(), row.id);
        batchFixed++;
      }
    });
    fixed += batchFixed;
    await yieldToEventLoop();
  }
  if (fixed) {
    await invalidateHistoryDerivedCaches("backfillUnknownShowTitles");
    console.log(`[dataRepo] backfillUnknownShowTitles: fixed ${fixed} of ${rows.length} records`);
  }
  return fixed;
}

const EPISODE_TITLE_PLACEHOLDER_SQL = `(
  episode_title IS NULL
  OR TRIM(episode_title) = ''
  OR (TRIM(episode_title) NOT GLOB '*[^0-9]*')
  OR LOWER(TRIM(episode_title)) = 'episode'
  OR (
    LOWER(TRIM(episode_title)) GLOB 'episode [0-9]*'
    AND SUBSTR(TRIM(episode_title), 9) <> ''
    AND SUBSTR(TRIM(episode_title), 9) NOT GLOB '*[^0-9]*'
  )
)`;
const EPISODE_TITLE_ACTIONABLE_SQL = `(episode_title_status IS NULL OR episode_title_status IN ('missing', 'retryable_error')) AND ${EPISODE_TITLE_PLACEHOLDER_SQL}`;
const selectEpisodeTitleGapRowsStmt = db.prepare(`
  SELECT id, title, media_type, watched_at, show_title, imdb_id, tmdb_id, tvdb_id, season, episode,
    episode_title, episode_title_status, sync_dispatch_telemetry
  FROM watch_history
  WHERE media_type = 'episode' AND ${EPISODE_TITLE_ACTIONABLE_SQL}
  ORDER BY watched_at DESC, id DESC
`);
const selectEpisodeTitleGapPreviewStmt = db.prepare(`
  SELECT id, title, media_type, watched_at, show_title, imdb_id, tmdb_id, tvdb_id, season, episode,
    episode_title, episode_title_status
  FROM watch_history
  WHERE media_type = 'episode' AND ${EPISODE_TITLE_ACTIONABLE_SQL}
  ORDER BY watched_at DESC, id DESC
  LIMIT ?
`);
const countEpisodeTitleGapsStmt = db.prepare(`
  SELECT COUNT(*) AS total
  FROM watch_history
  WHERE media_type = 'episode' AND ${EPISODE_TITLE_ACTIONABLE_SQL}
`);
const countEpisodeTitleNoTitleStmt = db.prepare(`
  SELECT COUNT(*) AS total
  FROM watch_history
  WHERE media_type = 'episode'
    AND episode_title_status = 'no_title_provided'
    AND ${EPISODE_TITLE_PLACEHOLDER_SQL}
`);
const countEpisodeTitleRetryableStmt = db.prepare(`
  SELECT COUNT(*) AS total
  FROM watch_history
  WHERE media_type = 'episode'
    AND episode_title_status = 'retryable_error'
    AND ${EPISODE_TITLE_PLACEHOLDER_SQL}
`);
const updateEpisodeTitleResolvedStmt = db.prepare(`
  UPDATE watch_history
  SET episode_title = ?, episode_title_status = 'resolved', episode_title_checked_at = ?,
    episode_title_resolution_error = NULL, updated_at = ?
  WHERE id = ?
`);
const updateEpisodeTitleDispositionStmt = db.prepare(`
  UPDATE watch_history
  SET episode_title = NULL, episode_title_status = ?, episode_title_checked_at = ?,
    episode_title_resolution_error = ?, updated_at = ?
  WHERE id = ?
`);

// ---- backfill of placeholder episode titles (Settings → Database Repairs) ----

// Rows whose stored episode_title is absent or a coordinate placeholder ("8",
// "Episode 08") would show that in the dashboard's TV "recently watched" row
// instead of the episode name shown on the media page. The ingest path now
// avoids persisting placeholders, but rows recorded earlier still carry them.
// Audit is read-only (safe to show a count). The count is exact; only the
// newest `limit` actionable rows are returned as a preview. Rows that have
// already been checked and genuinely have no title are kept out of the repair
// list and reported separately.
export function auditEpisodeTitleGaps({ limit = 100 } = {}) {
  const numericLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const rows = selectEpisodeTitleGapPreviewStmt.all(numericLimit);
  return {
    total: Number(countEpisodeTitleGapsStmt.get()?.total || 0),
    noTitleProvided: Number(countEpisodeTitleNoTitleStmt.get()?.total || 0),
    retryable: Number(countEpisodeTitleRetryableStmt.get()?.total || 0),
    rows: rows
      .filter((row) => !row.episode_title || isPlaceholderEpisodeTitleValue(row.episode_title))
      .map((row) => ({
        id: row.id,
        title: row.title,
        show_title: row.show_title || null,
        season: row.season ?? null,
        episode: row.episode ?? null,
        episode_title: isPlaceholderEpisodeTitleValue(row.episode_title) ? null : row.episode_title || null,
        episode_title_status: row.episode_title_status || "missing",
        watched_at: row.watched_at || null,
      })),
  };
}

// Rewrite every actionable gap in one operation. `limit` is now only the
// network/concurrency chunk size; it is never a scan cap. That makes the
// Settings action a genuine full-library repair instead of an eight-batch
// workflow that silently leaves older rows for the user to discover.
export async function backfillEpisodeTitleGaps({ limit = 200, allowFetch = false } = {}) {
  const chunkSize = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const candidates = selectEpisodeTitleGapRowsStmt.all();
  if (!candidates.length) {
    const audit = auditEpisodeTitleGaps({ limit: 20 });
    return {
      scanned: 0,
      backfilled: 0,
      unresolved: audit.total,
      remaining: audit.total,
      no_title_provided: audit.noTitleProvided,
      retryable: audit.retryable,
    };
  }

  const namesByRow = new Map();
  let unresolved = [];

  // Pass 1 (synchronous): resolve every row from stored data only. This never
  // blocks and handles the overwhelmingly common case where a sibling row or
  // cached season metadata already holds the real name.
  transaction(() => {
    for (const row of candidates) {
      const stored = resolvedEpisodeTitleForRecord(row);
      if (stored) namesByRow.set(row.id, stored);
      else unresolved.push(row);
    }
  });

  // Pass 2 (async): only when the caller opted in and only for rows the stored
  // pass could not name, do live provider season fetches. Each fetch may hit the
  // network, so it runs outside the synchronous transaction and is best-effort.
  const noTitleRows = new Set();
  const retryableRows = new Map();

  if (allowFetch && unresolved.length) {
    const fetchedNames = new Map();
    const seasonFetches = new Map();
    const fetchSeason = (row) => {
      const providerId = row.tmdb_id || row.tvdb_id || "";
      if (!providerId || row.season == null) return null;
      const key = `${row.tmdb_id || ""}:${row.tvdb_id || ""}:${Number(row.season)}`;
      if (!seasonFetches.has(key)) {
        seasonFetches.set(key, getTmdbSeason({
          tmdbId: row.tmdb_id || "",
          tvdbId: row.tvdb_id || "",
          seasonNumber: row.season,
        }));
      }
      return seasonFetches.get(key);
    };
    for (let start = 0; start < unresolved.length; start += chunkSize) {
      const chunk = unresolved.slice(start, start + chunkSize);
      await Promise.all(chunk.map(async (row) => {
        if (row.season == null || row.episode == null || !(row.tmdb_id || row.tvdb_id)) {
          noTitleRows.add(row.id);
          return;
        }
        try {
          const seasonDetails = await fetchSeason(row);
          const name = episodeNameFromSeason(seasonDetails, row.episode);
          if (name) fetchedNames.set(row.id, name);
          else noTitleRows.add(row.id);
        } catch (error) {
          retryableRows.set(row.id, String(error?.message || error || "Metadata lookup failed").slice(0, 240));
        }
      }));
    }
    // Merge, but do not let a stored resolution be replaced by a fetched one.
    for (const [id, name] of fetchedNames) {
      if (!namesByRow.has(id)) namesByRow.set(id, name);
    }
  }

  if (namesByRow.size || (allowFetch && (noTitleRows.size || retryableRows.size))) {
    const now = Date.now();
    transaction(() => {
      for (const [id, name] of namesByRow) updateEpisodeTitleResolvedStmt.run(name, now, now, id);
      if (allowFetch) {
        for (const id of noTitleRows) {
          if (!namesByRow.has(id)) updateEpisodeTitleDispositionStmt.run("no_title_provided", now, null, now, id);
        }
        for (const [id, error] of retryableRows) {
          if (!namesByRow.has(id) && !noTitleRows.has(id)) updateEpisodeTitleDispositionStmt.run("retryable_error", now, error, now, id);
        }
      }
    });
    await invalidateHistoryDerivedCaches("backfillEpisodeTitleGaps");
  }

  const allGaps = auditEpisodeTitleGaps({ limit: 20 });
  return {
    scanned: candidates.length,
    backfilled: namesByRow.size,
    unresolved: candidates.length - namesByRow.size,
    remaining: allGaps.total,
    no_title_provided: allGaps.noTitleProvided,
    retryable: allGaps.retryable,
  };
}

export function requireDb() {
  return db;
}

// --- Maintenance helpers (used by index.js admin endpoints) ----------------
export async function findExistingWatch(mediaKey, watchedAt) {
  return rowToWatch(findExistingStmt.get(mediaKey, watchedAt));
}

export async function findWatchedByMediaKey(mediaKey) {
  return rowToWatch(findWatchedByKeyStmt.get(mediaKey));
}

// Checks all possible key formats for the same media item (IMDB, TMDB, TVDB, title),
// then falls back to coordinate-based lookup (type+season+episode+title/show_title)
// to match records that were imported with a different ID type (e.g. Trakt IMDB keys
// vs Emby TVDB keys) or keyed by title.
//
// Keep a synchronous variant for read-only decisions that already run entirely
// against SQLite, such as filtering stale manual-review rows. The async wrapper
// below remains the public compatibility path for callers that use `.catch()`.
export function findWatchedByAnyMediaKeySync(media) {
  const ids = media.ids || {};
  const seen = new Set();
  const candidates = [
    mediaKeyFor(media),
    ids.imdb ? mediaKeyFor({ ...media, ids: { imdb: ids.imdb } }) : null,
    ids.tmdb ? mediaKeyFor({ ...media, ids: { tmdb: ids.tmdb } }) : null,
    ids.tvdb ? mediaKeyFor({ ...media, ids: { tvdb: ids.tvdb } }) : null,
  ];
  for (const key of candidates) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const row = findWatchedByKeyStmt.get(key);
    if (row) return rowToWatch(row);
  }

  // Coordinate fallback: match by season+episode+show_title or title when no ID matched.
  // Handles Trakt-imported records (IMDB-keyed) being looked up via Emby/Jellyfin (TVDB-keyed).
  const type = String(media.media_type || media.type || "").toLowerCase();
  const season = media.season ?? null;
  const episode = media.episode ?? null;
  if (type === "episode" && season != null && episode != null) {
    const rawShowTitle = media.show_title || media.showTitle || media.title?.split(" - S")[0] || "";
    const showTitleLower = rawShowTitle.trim().toLowerCase();
    // Two shows can share a title and coordinate (Scrubs 2001 and its reboot);
    // a row whose ids prove the other show is not this episode's watch.
    const sameShow = sameShowAs({ ...media, media_type: "episode" });
    if (showTitleLower) {
      const row = findWatchedByShowCoordinatesStmt.all(season, episode, showTitleLower).find(sameShow);
      if (row) return rowToWatch(row);
    }
    const titleLower = (media.title || "").trim().toLowerCase();
    if (titleLower) {
      const row = findWatchedByCoordinatesStmt.all("episode", season, season, episode, episode, titleLower).find(sameShow);
      if (row) return rowToWatch(row);
    }
    // Last resort: the exact-string matches above found nothing, but this
    // could still be the same real episode after a media-server metadata
    // rematch (every provider id changed) or a trailing "(YYYY)" that only
    // one side carries - e.g. "Ludwig" vs "Ludwig (2024)". Without this, a
    // rematch makes every affected episode look brand new and gets
    // duplicated instead of recognized on the next sync.
    if (rawShowTitle) {
      const targetKey = canonicalShowTitleKey(rawShowTitle);
      if (targetKey) {
        const match = findWatchedBySeasonEpisodeStmt.all(season, episode)
          .find((row) => canonicalShowTitleKey(row.show_title) === targetKey && sameShow(row));
        if (match) return rowToWatch(match);
      }
    }
  } else if (type === "movie") {
    // Remakes share a title; a row whose ids prove another film is not this
    // movie's watch (Beauty and the Beast 1991 vs 2017).
    const sameFilm = sameFilmAs(media);
    const titleLower = (media.title || "").trim().toLowerCase();
    if (titleLower) {
      const row = findWatchedByCoordinatesStmt.all("movie", null, null, null, null, titleLower).find(sameFilm);
      if (row) return rowToWatch(row);
    }
    // Last resort: an exact title_lower match can miss two rows for the same
    // movie that only differ by whitespace variant - e.g. Trakt imports often
    // carry a non-breaking space after a colon ("Title: Subtitle") where
    // Plex/Emby/Jellyfin report a plain space for the identical title. Without
    // this, that already-watched movie looks brand new on the next scheduled
    // sync and gets duplicated under a second, title-only media_key. Mirrors
    // the episode fallback above, using the same canonicalTitleKey normalizer
    // siblingWatchRowsFor already relies on to merge these rows for display.
    const targetKey = canonicalTitleKey(media.title || "");
    if (targetKey) {
      const match = selectMoviesStmt.all()
        .find((row) => row.sync_action === "watched" && canonicalTitleKey(row.title) === targetKey && sameFilm(row));
      if (match) return rowToWatch(match);
    }
  }

  return null;
}

// Whether history (and so the show and history pages) shows this item as
// watched: the newest trusted watched/unwatched transition, resolved like
// dedupeHistory does. Playstate can lag behind it; see
// plan/active/playstate-episode-id-repair/plan.md (Slow Horses S06E01).
export function historyShowsWatchedSync(media = {}) {
  const ids = media.ids || {};
  const rows = new Map();
  const add = (row) => {
    if (row?.id && isPlektTrackedEpisodeRow(row)) rows.set(row.id, row);
  };
  const keys = new Set([
    mediaKeyFor(media),
    ...["imdb", "tmdb", "tvdb"].map((kind) => (ids[kind] ? mediaKeyFor({ ...media, ids: { [kind]: ids[kind] } }) : null)),
  ]);
  for (const key of keys) if (key) selectHistoryByMediaKeyStmt.all(key).forEach(add);
  const type = normalizeMediaType(media.media_type || media.type);
  if (type === "episode" && media.season != null && media.episode != null) {
    const showKey = canonicalShowTitleKey(showTitleFrom(media.show_title || media.showTitle || media.title || ""));
    const sameShow = sameShowAs({ ...media, media_type: "episode" });
    if (showKey) {
      selectEpisodeHistoryByCoordinateStmt.all(media.season, media.episode)
        .filter((row) => canonicalShowTitleKey(showTitleFrom(row.show_title || row.title || "")) === showKey && sameShow(row))
        .forEach(add);
    }
  }
  let latest = null;
  for (const row of rows.values()) {
    if (!latest || canonicalTransitionIsNewer(row, latest)) latest = row;
  }
  return Boolean(latest && isWatchedAction(latest));
}

// Return the richest watched row for an episode identity. The first row found
// by the legacy lookup is not necessarily the best anchor: a media server can
// report the same episode with only its episode-level id while an older
// Plembfin row has the established show ids. Unwatch transitions use this
// richer anchor so a provider rematch cannot split the new tombstone into a
// second show cluster.
export function findLatestWatchedByAnyMediaKeySync(media) {
  const rows = [];
  const seen = new Set();
  const add = (row) => {
    if (!row || seen.has(row.id) || !isPlektTrackedWatchRow(row)) return;
    seen.add(row.id);
    rows.push(row);
  };

  const type = normalizeMediaType(media.media_type || media.mediaType || media.type);
  const sameShow = sameShowAs({ ...media, media_type: type });
  const direct = findWatchedByAnyMediaKeySync(media);
  const directRow = direct?.id ? selectByIdStmt.get(direct.id) : null;
  if (directRow && sameShow(directRow)) add(directRow);

  const season = media.season == null ? null : Number(media.season);
  const episode = media.episode == null ? null : Number(media.episode);
  if (type === "episode" && season != null && episode != null) {
    const showTitle = media.show_title || media.showTitle || media.title || "";
    const showKey = canonicalShowTitleKey(showTitleFrom(showTitle));
    selectAllEpisodesStmt.all()
      .filter((row) => (
        isPlektTrackedWatchRow(row)
          && Number(row.season) === season
          && Number(row.episode) === episode
          && canonicalShowTitleKey(showTitleFrom(row.show_title || row.title)) === showKey
          && sameShow(row)
      ))
      .forEach(add);
  }

  if (type === "movie") {
    safeMovieIdentityRowsForTitle(media).forEach(add);
  }

  if (!rows.length) return null;
  const identityCount = (row) => [row.imdb_id, row.tmdb_id, row.tvdb_id].filter((value) => cleanString(value)).length;
  rows.sort((left, right) => (
    identityCount(right) - identityCount(left)
      || String(right.watched_at || "").localeCompare(String(left.watched_at || ""))
      || Number(right.created_at || 0) - Number(left.created_at || 0)
  ));
  return rowToWatch(rows[0]);
}

export async function findWatchedByAnyMediaKey(media) {
  return findWatchedByAnyMediaKeySync(media);
}

const updateMediaTypeStmt = db.prepare("UPDATE watch_history SET media_type = ?, updated_at = ? WHERE id = ?");
export async function setWatchMediaType(id, mediaType) {
  if (!id) return;
  updateMediaTypeStmt.run(mediaType, Date.now(), String(id));
}

const allKeyGroupsStmt = db.prepare("SELECT id, media_key, watched_at FROM watch_history");
export function loadWatchKeyGroupsForDedup() {
  const groups = new Map();
  for (const row of allKeyGroupsStmt.all()) {
    const key = row.media_key || row.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: row.id, watchedAt: row.watched_at || "" });
  }
  return groups;
}


export async function countWatchHistoryRows() {
  return db.prepare("SELECT COUNT(*) AS c FROM watch_history").get().c || 0;
}

// A stable, monotonically-shrinking backlog figure for a large Trakt import's
// outbound propagation. Only work that has not run yet, is currently pending,
// or has a scheduled retry for a real failure belongs in `pending`.
// Partial/no-match, skipped, exhausted-error, and successful outcomes are
// terminal and must not leave the UI claiming that propagation is still active.
//
// importTraktPlayHistory (trackerSync.js) backfills every individual Trakt
// play - rewatches included - as its own row, explicitly marked "skipped -
// Historical import; not re-propagated": those are deliberately terminal,
// never meant to reach Plex/Emby/Jellyfin (only the current watched *state*
// needs pushing once, not every past play), and must be excluded from both
// sides of this count or a large play-history backfill reads as a stuck
// backlog when it's actually already finished. Echo-loop skips are the same
// kind of intentional terminal state.
const NOT_PENDING_TELEMETRY_SQL = `(sync_dispatch_telemetry NOT LIKE '%Historical import%' AND sync_dispatch_telemetry NOT LIKE '%Echo loop caught%')`;
const TRAKT_IMPORT_SYNC_RETRY_MAX_ATTEMPTS = 10;
// `not_found` is serialized as a skipped target by syncOrchestrator. A real
// retryable failure is explicitly represented by an error/failed status line;
// a no-match line must never keep a historical-import progress banner alive.
const TRAKT_IMPORT_REAL_FAILURE_TELEMETRY_SQL = `(
  LOWER(COALESCE(sync_dispatch_telemetry, '')) LIKE '%status: error%'
  OR LOWER(COALESCE(sync_dispatch_telemetry, '')) LIKE '%status: failed%'
)`;
export function countTrackerImportPendingDispatch(provider = "trakt") {
  const row = db.prepare(
    `SELECT
       SUM(CASE WHEN sync_dispatch_telemetry IS NULL OR ${NOT_PENDING_TELEMETRY_SQL} THEN 1 ELSE 0 END) AS total,
       SUM(CASE WHEN (sync_dispatch_telemetry IS NULL
                       OR TRIM(sync_dispatch_telemetry) = ''
                       OR LOWER(sync_dispatch_telemetry) LIKE '%dispatch status: pending%'
                       OR (sync_next_retry_at > 0
                           AND COALESCE(sync_retry_count, 0) < ${TRAKT_IMPORT_SYNC_RETRY_MAX_ATTEMPTS}
                           AND ${TRAKT_IMPORT_REAL_FAILURE_TELEMETRY_SQL}))
                 AND (sync_dispatch_telemetry IS NULL OR ${NOT_PENDING_TELEMETRY_SQL})
            THEN 1 ELSE 0 END) AS pending
     FROM watch_history WHERE source = ?`,
  ).get(trackerImportSource(provider));
  return { total: row?.total || 0, pending: row?.pending || 0 };
}

// --- Movies / shows queries ------------------------------------------------
export { countMissingPosterTrackerRows as countMissingPosterTraktRows, listMissingPosterTrackerRows as listMissingPosterTraktRows, countTrackerImportPendingDispatch as countTraktImportPendingDispatch };

const libraryGrouping = createLibraryGrouping({
  filterSameEventDuplicateRows, playHistoryEntry, isWatchedAction,
  cachedShowTvdbId, preferredShowTitle,
});
const {
  movieGroupKeys, dedupeMovies,
  showGroupKeys, groupShowRows, groupShowRowsYielding,
  showSummaryIdentityKey,
} = libraryGrouping;
export { groupShowRows, groupShowRowsYielding };

export const {
  queryMovies, queryMovieDetail, queryShows, queryShowDetail,
  loadTrackedEpisodeRows, getKnownShowIdentityForTitle,
} = createLibraryQueries({
  grouping: libraryGrouping, historyCaches: () => historyCaches(),
  getCachedHistory, getCachedMovieSummaries, getCachedShows,
  rowToWatch, isPlektTrackedWatchRow, isPlektTrackedEpisodeRow,
  titleContainsSearch, dedupeHistory, cachedShowTmdbId, cachedTmdbShowIdForTvdb,
});

// Classify retry candidates using the complete history as identity context.
// Rows describing one remote item share a dispatch group and must be serialized
// to preserve loop-detection semantics; distinct groups may run concurrently.
// Same-event subgroups retain the repository's existing chained ten-minute
// duplicate policy, but callers must not inherit outcomes for low-confidence
// title-only groups.
export function dispatchGroupsForRows(candidateRows = [], contextRows = candidateRows, windowMs = SAME_EVENT_WINDOW_MS) {
  const candidates = candidateRows.filter(Boolean);
  const context = contextRows.filter(Boolean);
  const episodeContext = context.filter((row) => normalizeMediaType(row.media_type) === "episode");
  const movieContext = context.filter((row) => normalizeMediaType(row.media_type) === "movie");
  const episodeKeys = showGroupKeys(episodeContext);
  const movieKeys = movieGroupKeys(movieContext);
  const groups = new Map();

  for (const row of candidates) {
    const type = normalizeMediaType(row.media_type);
    let identityKey;
    if (type === "episode") {
      const showKey = episodeKeys.get(row)
        || `title:${canonicalTitleKey(row.show_title || showTitleFrom(row.title)) || "unknown-show"}`;
      identityKey = `episode|${showKey}|s:${row.season ?? "unknown"}|e:${row.episode ?? "unknown"}`;
    } else if (type === "movie") {
      identityKey = `movie|${movieKeys.get(row) || `title:${canonicalTitleKey(row.title) || "unknown-movie"}`}`;
    } else {
      identityKey = `${type || "media"}|${mediaKeyFor(row)}`;
    }
    if (!groups.has(identityKey)) {
      groups.set(identityKey, {
        key: identityKey,
        confidence: identityKey.includes("|title:") ? "low" : "high",
        rows: [],
        sameEventGroups: [],
      });
    }
    groups.get(identityKey).rows.push(row);
  }

  for (const group of groups.values()) {
    const ordered = [...group.rows].sort((a, b) => (Date.parse(a.watched_at) || 0) - (Date.parse(b.watched_at) || 0));
    let event = [];
    let previous = null;
    for (const row of ordered) {
      const current = Date.parse(row.watched_at) || 0;
      if (event.length && current - previous > windowMs) {
        group.sameEventGroups.push(event);
        event = [];
      }
      event.push(row);
      previous = current;
    }
    if (event.length) group.sameEventGroups.push(event);
  }

  return [...groups.values()];
}

async function buildShowGroups(search = "") {
  const rows = dedupeHistory((await loadHistoryRowsByType({ mediaType: "episode", limit: MAX_HISTORY_LIMIT })).filter((row) => matchesSearch(row, search)));
  return groupShowRows(rows);
}

export async function listWatchRowsForReplay({ limit = 25, offset = 0 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  return loadHistoryRows({ limit: safeLimit, offset: Math.max(Number(offset) || 0, 0) });
}

export function watchRowToMedia(row = {}, source = "plex") {
  const provenance = normalizeWatchProvenance(row.watch_provenance || row.watchProvenance);
  return {
    title: row.title,
    showTitle: row.show_title || row.showTitle || undefined,
    type: row.media_type,
    source,
    itemId: provenance?.item_id || undefined,
    ids: {
      imdb: row.imdb_id || undefined,
      tmdb: row.tmdb_id || undefined,
      tvdb: row.tvdb_id || undefined,
    },
    season: row.season == null ? undefined : Number(row.season),
    episode: row.episode == null ? undefined : Number(row.episode),
    traktOverride: provenance?.provider_overrides?.trakt || undefined, watchProvenance:provenance, watchRecordId:row.id || undefined,
    posterUrl: row.poster_url || undefined,
    watched_at: row.watched_at || undefined,
    isValid: Boolean(row.title && ["movie", "episode", "tv"].includes(row.media_type)),
  };
}

// Build one outbound media object from a surviving row plus any deleted alias
// rows. A surviving title-only row must not discard provider IDs carried by a
// deleted IMDb/TMDB row: the replay needs those IDs to find the real library
// item on Plex, Emby, or Jellyfin.
export function watchRowsToMedia(rows = [], source = "manual") {
  const validRows = (rows || []).filter(Boolean);
  const primary = validRows[0] || {};
  const media = watchRowToMedia(primary, source);
  const ids = { ...media.ids };
  for (const row of validRows) {
    for (const field of ["imdb", "tmdb", "tvdb"]) {
      if (!ids[field] && row[`${field}_id`]) ids[field] = row[`${field}_id`];
    }
  }
  return {
    ...media,
    ids,
    watchRecordId: primary.id || undefined,
    watched_at: primary.watched_at || undefined,
  };
}

export function progressRowToMedia(row = {}, source = "plex") {
  return {
    ...watchRowToMedia(row, source),
    positionMs: Number(row.position_ms || 0),
    durationMs: row.duration_ms == null ? undefined : Number(row.duration_ms),
    progress: playbackProgressPercent(row.position_ms, row.duration_ms, row.progress),
    updatedAt: Number(row.updated_at || 0),
  };
}

// --- TMDB helpers (pure; unchanged from the original) ----------------------
const TMDB_DAY_MS = 24 * 60 * 60 * 1000;
export const TMDB_DETAILS_SCHEMA_VERSION = 1;

export function tmdbCacheTtlMs(details) {
  switch (details?.status) {
    case "Returning Series":
    case "In Production":
    case "Post Production":
    case "Planned":
    case "Pilot":
      return TMDB_DAY_MS;
    case "Ended":
    case "Canceled":
    case "Released":
      return 30 * TMDB_DAY_MS;
    default:
      return 7 * TMDB_DAY_MS;
  }
}

export function mergeTmdbDetails(existing, fresh) {
  if (!existing || typeof existing !== "object") return fresh;
  if (!fresh || typeof fresh !== "object") return existing;
  return { ...existing, ...fresh };
}

export async function computeTvNextAiringDate(details, tmdbId) {
  try {
    if (!details || !tmdbId) return null;
    const today = new Date().toISOString().slice(0, 10);

    const direct = details.next_episode_to_air?.air_date;
    if (direct && direct >= today) return direct;

    const candidates = new Set();
    const lastSeason = details.last_episode_to_air?.season_number;
    if (Number.isInteger(lastSeason)) {
      candidates.add(lastSeason);
      candidates.add(lastSeason + 1);
    }
    const maxSeason = Math.max(0, ...(details.seasons || []).map((s) => Number(s.season_number) || 0));
    if (maxSeason > 0) candidates.add(maxSeason);

    let earliest = null;
    const seasonNums = [...candidates].filter((n) => n > 0).sort((a, b) => a - b);
    for (const n of seasonNums) {
      const season = await getTmdbSeason({ tmdbId, seasonNumber: n, showStatus: details.status }).catch(() => null);
      if (!season) continue;
      for (const ep of season.episodes || []) {
        const d = ep.air_date;
        if (d && d >= today && (!earliest || d < earliest)) earliest = d;
      }
    }
    return earliest;
  } catch (e) {
    console.error("Failed computing TV next airing date", e);
    return null;
  }
}

function movieProviderIdsFromTmdbDetails(details = {}) {
  return {
    imdb_id: cleanString(details.external_ids?.imdb_id),
    tmdb_id: cleanString(details.id || details.external_ids?.tmdb_id),
    tvdb_id: cleanString(details.external_ids?.tvdb_id),
  };
}

// TMDB is the metadata authority for movie identity in Plembfin. A media
// server can report a movie before its own agent has matched it, leaving the
// watch row with no ids (the exact shape that made Toy Story 5 skip Trakt).
// Fill only missing provider ids and preserve the row's current dispatch state:
// this is metadata enrichment, not a Fix Match action, so it must not create a
// fresh retry or turn a completed dispatch back into a queued one.
async function persistMovieProviderIds(recordId, record = {}, details = {}) {
  if (!recordId || String(record.media_type || "").toLowerCase() !== "movie") return null;
  const existing = selectByIdStmt.get(String(recordId));
  if (!existing) return null;

  const discovered = movieProviderIdsFromTmdbDetails(details);
  const fields = {};
  for (const field of ["imdb_id", "tmdb_id", "tvdb_id"]) {
    if (!cleanString(existing[field]) && discovered[field]) fields[field] = discovered[field];
  }
  if (!Object.keys(fields).length) return rowToWatch(existing);

  const result = await updateWatchRecord(String(recordId), fields, {
    preserveDispatchState: true,
    auditSource: "tmdb_metadata",
  });
  if (!result.ok) return null;

  for (const [field, value] of Object.entries(fields)) record[field] = value;
  const fresh = selectByIdStmt.get(String(recordId));
  if (fresh) {
    record.media_key = fresh.media_key;
    return rowToWatch(fresh);
  }
  return null;
}

async function prefetchTmdbMetadataBackground(mediaType, tmdbId, title, recordId = "", record = {}) {
  if (record.source === "plex_personal_media") return null;
  // Watch-record tests intentionally use synthetic titles and provider ids.
  // Their fire-and-forget enrichment must not open real TMDB/TVDB requests or
  // leave the Node test runner waiting on the gateway throttle after the
  // assertions have completed. Production processes never include --test;
  // the explicit env switch also lets isolated build/test harnesses opt out.
  const testRuntime = process.env.NODE_ENV === "test"
    || brandEnv("DISABLE_METADATA_PREFETCH") === "1"
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes("--test")
    || process.argv.includes("--test");
  try {
    const lookupTitle = String(mediaType).toLowerCase() === "movie" ? title : showTitleFrom(title);
    const metadataRequest = {
      mediaType,
      tmdbId,
      title: lookupTitle,
      ids: {
        imdbId: record.imdb_id,
        tvdbId: record.tvdb_id,
      },
    };
    // Test workers may still need to hydrate provider ids from a deliberately
    // seeded metadata row. Keep that path synchronous and cache-only so the
    // test runtime never opens a real TMDB/TVDB request or leaves a throttle
    // timer behind.
    const details = testRuntime
      ? getCachedTmdbDetails(metadataRequest)
      : await getTmdbDetails({
        ...metadataRequest,
        // Automatic media-server imports should never trust a valid-but-wrong
        // TVDB id without checking it against the server's show title. Manual
        // title selections remain unchanged; they already represent an explicit
        // user choice.
        verifyTvdbTitle: ["plex", "emby", "jellyfin"].includes(String(record.source || "").toLowerCase()),
      });
    if (!details) return null;
    await persistMovieProviderIds(recordId, record, details).catch((error) => {
      console.error("Failed to persist TMDB movie ids", error);
    });
    if (record.media_type === "episode" && details?.cached_poster_url) {
      const savedShowArtwork = saveCanonicalPoster({
        media_type: "tv",
        title: details.name || lookupTitle || record.show_title || showTitleFrom(record.title),
        tmdb_id: details.id || details.external_ids?.tmdb_id || "",
        tvdb_id: details.external_ids?.tvdb_id || record.tvdb_id || "",
        imdb_id: details.external_ids?.imdb_id || record.imdb_id || "",
      }, details.cached_poster_url, { source: "metadata", preserveExisting: true });
      if (savedShowArtwork.changed) await invalidateHistoryDerivedCaches("prefetchTmdbMetadataBackground").catch(() => null);
    }
    // TV episode rows may carry episode-specific stills. The metadata cache
    // remains available to the shared show-poster resolver, but its series
    // poster must not overwrite the episode's own artwork at ingest time.
    if (recordId && record.media_type !== "episode" && details?.cached_poster_url) {
      await updateWatchPosterUrl(recordId, details.cached_poster_url).catch(() => null);
    }
    return details;
  } catch (e) {
    console.error("Failed to prefetch TMDB metadata in background", e);
    return null;
  }
}

// --- Episode series-identity repair ------------------------------------------
//
// Provider episode payloads sometimes contain the leaf episode ids where the
// rest of Plembfin expects the series ids. The repair below only promotes an id
// after it has appeared on two different episode coordinates for the same
// show. That proof is strong enough to repair old rows, but it deliberately
// refuses to guess between same-title reboots.

export const {
  updateWatchRecord, dismissSyncMatchRecord, updateWatchDates,
  deleteWatchRecordByIdSync, deleteWatchRecordById, deleteWatchRecordSync,
  deleteWatchRecord, deleteMovieByWatchId, deleteShowByWatchId,
  deleteMediaByWatchId, deleteWatchRecordsByIds,
} = createHistoryMutations({
  assertRestoreWriteAllowed, queueProgressUpdateForRecord, normalizeWatchedAt,
  resolveTelemetryFields, relatedTrackedWatchRowsForDateEdit, isPlektTrackedWatchRow,
  upsertPlaystateStmt, invalidateHistoryDerivedCaches, showGroupKeys,
});

const {
  auditStaleTraktImportRows, repairStaleTraktImportRows, auditStalePendingWatchRows,
  repairStalePendingWatchRows, auditSplitIdentityUnwatches, repairSplitIdentityUnwatches,
  auditLikelyFalseUnwatches, repairLikelyFalseUnwatches,
} = createHistoryRepairs({
  mediaToWatchRecord, isPlektTrackedEpisodeRow, invalidateHistoryDerivedCaches,
  insertWatchRecord, deleteWatchRecordById, upsertPlaystateForMedia,
});
export {
  auditStaleTraktImportRows, repairStaleTraktImportRows, auditStalePendingWatchRows,
  repairStalePendingWatchRows, auditSplitIdentityUnwatches, repairSplitIdentityUnwatches,
  auditLikelyFalseUnwatches, repairLikelyFalseUnwatches,
};
export {
  normalizeRepairShowTitle, showTitleFromEpisodeTitle, seriesCoordinate,
  showTitleNamesSeveralShows, seriesIdentityProfilesForShowTitle,
  invalidateSeriesIdentityIndex, seriesIdsForShowTitle, seriesIdsForEpisodeMedia,
  idsShareAny,
} from "./historySeriesIdentity.js";

const { repairEpisodeSeriesIdentity, provenPlaystateAliasProfile, repairPlaystateEpisodeIdAliases } = createSeriesRepairs({ invalidateHistoryDerivedCaches });
export { repairEpisodeSeriesIdentity, provenPlaystateAliasProfile, repairPlaystateEpisodeIdAliases };
