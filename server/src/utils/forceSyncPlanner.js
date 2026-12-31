// Force Sync planner - the read-only half of Force Sync.
//
// This module inspects the connected media servers and Plembfin's own watch
// history and produces a *plan*: an ordered list of typed actions describing
// exactly what an execution run would change, without performing any local or
// remote write. The executor (executeForceSyncPlan in scheduled.js) is the only
// place plan actions turn into writes.
//
// Invariant: nothing in this module writes to the database or issues a
// mark-played/mark-unplayed call. It imports no client write functions and no
// dataRepo write helpers. Tests assert this stays true.

import { withoutOtherOrderWrites } from "./episodeOrder.js";
import { withoutLeftOutWrites } from "./leftOutTitles.js";
import { withoutRewatchProtectedWrites } from "./rewatchShield.js";
import { canonicalTitleKey, mediaKeyFor, showTitleFrom } from "./dataRepo.js";
import { isImplausibleWatchDate } from "./watchDatePlausibility.js";
import { remoteEpisodeImportError } from "./episodeImportGuard.js";
import { isPlexLocalOnly, normalizeProviderIds, parsePlexGuids, parsePlexMediaIds } from "./parsers.js";
import {
  releaseDateForItem,
  releaseDateForPlexItem,
  watchedAtForEmbyLikeItem,
  watchedAtForPlexItem,
} from "./watchDates.js";
import {
  countPlexWatchedItems,
  fetchPlexWatchedItems,
  listPlexLibraries,
} from "./plexClient.js";
import {
  countEmbyWatchedItems,
  fetchEmbyWatchedItems,
  listEmbyLibraries,
} from "./embyClient.js";
import {
  countJellyfinWatchedItems,
  fetchJellyfinWatchedItems,
  listJellyfinLibraries,
} from "./jellyfinClient.js";
import { fetchSiloPaged, fetchSiloProfileExport, fetchSiloUserLibraries } from "./siloClient.js";
import { fetchSiloCatalogItemDetail, fetchSiloSeasonEpisodes, fetchSiloSeriesSeasons } from "./siloSyncClient.js"; import { expandSharedEpisodesWithState } from "./siloSharedEpisodes.js";
import { canReceiveState, syncRolesRevision } from "./syncRoles.js";
import { listEffectiveServerConnections, providerSupportsWatchedSync } from "./connectionConfig.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { librarySeriesItemId, resolveSeriesIds } from "./seriesIdentity.js";
import { runWithConcurrency } from "./concurrency.js";

export const SYNC_SERVERS = ["plex", "emby", "jellyfin", "silo"];
export const PLAN_TTL_MS = 15 * 60 * 1000;

// A plan whose destructive action count crosses either bound requires the
// stronger typed confirmation in the UI.
export const DESTRUCTIVE_CONFIRM_COUNT = 25;
export const DESTRUCTIVE_CONFIRM_HISTORY_FRACTION = 0.1;

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

function isoOrEmpty(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

export function normalizeScope(scope = {}) {
  const rawServers = Array.isArray(scope.servers)
    ? scope.servers
    : (Array.isArray(scope.providers) ? scope.providers : []);
  const servers = [...new Set(
    rawServers.map((s) => String(s).toLowerCase()).filter((s) => SYNC_SERVERS.includes(s)),
  )];
  const connectionIds = [...new Set(
    (Array.isArray(scope.connectionIds) ? scope.connectionIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  )];
  const mediaTypes = Array.isArray(scope.mediaTypes)
    ? scope.mediaTypes.map((t) => String(t).toLowerCase()).filter((t) => ["movie", "episode"].includes(t))
    : [];
  const libraries = Array.isArray(scope.libraries)
    ? scope.libraries
        .filter((lib) => {
          if (!lib || !String(lib.id || "").trim()) return false;
          const server = String(lib.server || "").toLowerCase();
          const connId = String(lib.connectionId || "").trim();
          return SYNC_SERVERS.includes(server) || Boolean(connId);
        })
        .map((lib) => {
          const server = String(lib.server || "").toLowerCase();
          const connectionId = String(lib.connectionId || "").trim();
          return {
            server: SYNC_SERVERS.includes(server) ? server : "",
            id: String(lib.id).trim(),
            name: String(lib.name || "").trim(),
            ...(connectionId ? { connectionId } : {}),
          };
        })
    : [];
  const maxChangesRaw = Number(scope.maxChanges);
  const maxChanges = Number.isFinite(maxChangesRaw) && maxChangesRaw > 0 ? Math.round(maxChangesRaw) : 0;
  return {
    servers,
    connectionIds,
    mediaTypes,
    libraries,
    watchedAfter: isoOrEmpty(scope.watchedAfter),
    watchedBefore: isoOrEmpty(scope.watchedBefore),
    // Distinct from watchedAfter/watchedBefore: those filter by when the item
    // was actually watched (its source playback timestamp), which is often
    // old and spread across the library. updatedAfter/updatedBefore filter by
    // when Plembfin's own history row was last touched - the right dimension
    // for scoping a repair to "whatever a specific incident/bug run touched
    // just now", regardless of how old the underlying real watch is.
    updatedAfter: isoOrEmpty(scope.updatedAfter),
    updatedBefore: isoOrEmpty(scope.updatedBefore),
    maxChanges,
  };
}

export function scopeIsDefault(scope = {}) {
  const normalized = normalizeScope(scope);
  return (
    !normalized.servers.length &&
    !normalized.connectionIds.length &&
    !normalized.mediaTypes.length &&
    !normalized.libraries.length &&
    !normalized.watchedAfter &&
    !normalized.watchedBefore &&
    !normalized.updatedAfter &&
    !normalized.updatedBefore &&
    !normalized.maxChanges
  );
}

export function describeScope(scope = {}) {
  const normalized = normalizeScope(scope);
  if (scopeIsDefault(normalized)) return "all servers, all libraries, all media types, full history";
  const parts = [];
  if (normalized.connectionIds.length) {
    parts.push(`connections: ${normalized.connectionIds.join(", ")}`);
  } else {
    parts.push(normalized.servers.length ? `servers: ${normalized.servers.join(", ")}` : "all servers");
  }
  if (normalized.libraries.length) {
    parts.push(`libraries: ${normalized.libraries.map((lib) => lib.name || `${lib.connectionId || lib.server}/${lib.id}`).join(", ")}`);
  }
  parts.push(normalized.mediaTypes.length ? `types: ${normalized.mediaTypes.join(", ")}` : "all media types");
  if (normalized.watchedAfter) parts.push(`watched after ${normalized.watchedAfter.slice(0, 10)}`);
  if (normalized.watchedBefore) parts.push(`watched before ${normalized.watchedBefore.slice(0, 10)}`);
  if (normalized.updatedAfter) parts.push(`updated after ${normalized.updatedAfter}`);
  if (normalized.updatedBefore) parts.push(`updated before ${normalized.updatedBefore}`);
  if (normalized.maxChanges) parts.push(`max ${normalized.maxChanges} changes`);
  return parts.join("; ");
}

function connectionInScope(scope, conn) {
  const provider = typeof conn === "string" ? conn : conn.provider;
  const connectionId = typeof conn === "string" ? "" : String(conn.connectionId || "");
  if (scope.connectionIds.length) {
    const matchesConn = Boolean(connectionId && scope.connectionIds.includes(connectionId))
      || Boolean(conn?.isLegacy && scope.connectionIds.includes(`legacy:${provider}`));
    if (!matchesConn) return false;
  }
  if (scope.servers.length && !scope.servers.includes(provider)) return false;
  return true;
}

export function scopedLibraryIds(scope, serverOrConn, config = null) {
  const isConn = Boolean(serverOrConn && typeof serverOrConn === "object");
  const server = isConn ? serverOrConn.provider : serverOrConn;
  const connectionId = isConn ? String(serverOrConn.connectionId || "") : "";
  const isLegacy = isConn ? Boolean(serverOrConn.isLegacy) : true;
  const explicit = scope.libraries
    .filter((lib) => (
      lib.connectionId
        ? (connectionId && lib.connectionId === connectionId) || (isLegacy && lib.connectionId === `legacy:${server}`)
        : lib.server === server
    ))
    .map((lib) => String(lib.id));
  const lookupKey = !isLegacy && connectionId && config?.connections?.[connectionId] ? connectionId : server;
  const section = isConn ? serverOrConn.config || config?.[server] : config?.[server];
  const enforced = Boolean(
    config?.libraryMonitoring
    || section?.libraryMonitoringEnforced
    || Array.isArray(section?.monitoredLibraryIds)
    || config?.[server]?.libraryMonitoringEnforced
    || Array.isArray(config?.[server]?.monitoredLibraryIds),
  );
  if (enforced) {
    const monitored = getProviderLibrarySelection(config, lookupKey).selectedIds;
    if (!monitored.length) return [];
    if (explicit.length) {
      const allowed = new Set(monitored.map(String));
      return explicit.filter((id) => allowed.has(id));
    }
    return monitored;
  }
  return explicit.length ? explicit : null;
}

function itemInScope(scope, media) {
  if (scope.mediaTypes.length && !scope.mediaTypes.includes(media.type)) return false;
  if (scope.watchedAfter || scope.watchedBefore) {
    const time = media.timestamp ? new Date(media.timestamp).getTime() : 0;
    if (scope.watchedAfter && (!time || time < new Date(scope.watchedAfter).getTime())) return false;
    if (scope.watchedBefore && (!time || time > new Date(scope.watchedBefore).getTime())) return false;
  }
  return true;
}

function historyRowInScope(scope, row) {
  if (scope.mediaTypes.length && !scope.mediaTypes.includes(String(row.media_type || ""))) return false;
  if (scope.watchedAfter || scope.watchedBefore) {
    const time = row.watched_at ? new Date(row.watched_at).getTime() : 0;
    if (scope.watchedAfter && (!time || time < new Date(scope.watchedAfter).getTime())) return false;
    if (scope.watchedBefore && (!time || time > new Date(scope.watchedBefore).getTime())) return false;
  }
  if (scope.updatedAfter || scope.updatedBefore) {
    const updatedAt = Number(row.updated_at || 0);
    if (scope.updatedAfter && (!updatedAt || updatedAt < new Date(scope.updatedAfter).getTime())) return false;
    if (scope.updatedBefore && (!updatedAt || updatedAt > new Date(scope.updatedBefore).getTime())) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Server item mapping (identical shaping to the pre-planner runForceSync)
// ---------------------------------------------------------------------------

// Decision 74: a date inferred from the release, or equal to a release/placeholder date, is reviewed, not written.
function watchedDateNeedsReview(watchedAt, inferredReleaseDate, releaseDate, year) {
  const date = watchedAt || inferredReleaseDate;
  return Boolean(date) && isImplausibleWatchDate(date, releaseDate, year, { observed: Boolean(watchedAt) });
}

export function mapPlexWatchedItem(item = {}) {
  const { watchedAt } = watchedAtForPlexItem(item);
  const releaseDate = watchedAt ? "" : releaseDateForPlexItem(item);
  const needsDateReview = watchedDateNeedsReview(watchedAt, releaseDate, releaseDateForPlexItem(item), item.year);
  // Episodes carry their own tmdb/tvdb guid, distinct from the show's. Only the
  // grandparent (series) guid counts here, so imported episodes key on the same
  // show identity every other ingestion path and outbound client resolves. The
  // modern agent sends no series ids; the scan reads them through seriesItemId.
  const ids = item.type === "episode"
    ? parsePlexGuids({ guid: item.grandparentGuid || item.grandparentGUID, Guid: item.GrandparentGuid || item.GrandparentGUID || [] })
    : parsePlexMediaIds(item, item.type);
  const media = {
    title: item.title,
    type: item.type,
    season: item.parentIndex != null ? Number(item.parentIndex) : null,
    episode: item.index != null ? Number(item.index) : null,
    imdb: ids.imdb || null,
    tmdb: ids.tmdb || null,
    tvdb: ids.tvdb || null,
    source: "plex",
    timestamp: watchedAt || releaseDate
      ? new Date(watchedAt || releaseDate)
      : null,
    timestampInferredFromRelease: Boolean(!watchedAt && releaseDate),
    ...(item.ratingKey ? { nativeItemId: String(item.ratingKey) } : {}),
    ...(needsDateReview ? { needsDateReview: true, releaseDate: releaseDateForPlexItem(item) } : {}),
  };
  if (item.type === "episode") {
    media.title = `${item.grandparentTitle} - S${String(media.season ?? "?").padStart(2, "0")}E${String(media.episode ?? "?").padStart(2, "0")}`;
    media.episodeTitle = item.title;
    media.seriesItemId = librarySeriesItemId(item, "plex");
  }
  return media;
}

export function mapEmbyLikeWatchedItem(item = {}, source = "emby") {
  const ids = normalizeProviderIds(
    item.Type === "Episode"
      ? (item.SeriesProviderIds || {})
      : (item.ProviderIds || {}),
  );
  const { watchedAt } = watchedAtForEmbyLikeItem(item);
  const releaseDate = watchedAt ? "" : releaseDateForItem(item);
  const needsDateReview = watchedDateNeedsReview(watchedAt, releaseDate, releaseDateForItem(item), item.ProductionYear);
  return {
    title:
      item.Type === "Episode"
        ? `${item.SeriesName} - S${String(item.ParentIndexNumber ?? "?").padStart(2, "0")}E${String(item.IndexNumber ?? "?").padStart(2, "0")}`
        : item.Name,
    type: item.Type === "Episode" ? "episode" : "movie",
    season: item.ParentIndexNumber != null ? Number(item.ParentIndexNumber) : null,
    episode: item.IndexNumber != null ? Number(item.IndexNumber) : null,
    imdb: ids.imdb || null,
    tmdb: ids.tmdb || null,
    tvdb: ids.tvdb || null,
    episodeTitle: item.Type === "Episode" ? item.Name : null,
    // Episode IDs are not series IDs. A scan resolves missing series IDs
    // using this handle before comparing with canonical history.
    seriesItemId: item.Type === "Episode" ? item.SeriesId || null : null,
    // Kept apart from the series IDs above: the split-show repair looks for
    // history stored under these by mistake.
    ...(item.Type === "Episode" ? { episodeIds: normalizeProviderIds(item.ProviderIds || {}) } : {}),
    source,
    timestamp: watchedAt || releaseDate ? new Date(watchedAt || releaseDate) : null,
    timestampInferredFromRelease: Boolean(!watchedAt && releaseDate),
    ...(item.Id ? { nativeItemId: String(item.Id) } : {}),
    ...(needsDateReview ? { needsDateReview: true, releaseDate: releaseDateForItem(item) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Server enablement
// ---------------------------------------------------------------------------

export function configuredSyncConnections(config = {}) {
  return listEffectiveServerConnections(config, { includeDisabled: false })
    .filter((conn) => conn.forceSyncEnabled !== false && providerSupportsWatchedSync(conn.provider))
    .map((conn) => {
      const isLegacy = Boolean(conn.isLegacy || String(conn.connectionId || "").startsWith("legacy:"));
      const connectionId = isLegacy ? "" : String(conn.connectionId || "");
      return {
        targetKey: connectionId || conn.provider,
        connectionId,
        provider: conn.provider,
        server: conn.provider,
        serverId: String(conn.serverId || ""),
        serverName: String(conn.serverName || ""),
        serverOwned: typeof conn.serverOwned === "boolean" ? conn.serverOwned : null,
        isLegacy,
        config: conn,
      };
    });
}

export function configuredSyncServers(config = {}) {
  const providers = new Set(configuredSyncConnections(config).map((entry) => entry.provider));
  return SYNC_SERVERS.filter((server) => providers.has(server));
}

// ---------------------------------------------------------------------------
// Collection (read-only outbound traffic)
// ---------------------------------------------------------------------------

const toNonNegInt = (v) => (v !== undefined && v !== null && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
const siloState = (item = {}) => ({ state: item?.user_state || item?.userState || {}, data: item?.user_data || item?.userData || {} });

function siloIdsFrom(item = {}) {
  const n = item?.provider_ids || item?.providerIds || {};
  const imdb = item?.imdb_id || item?.imdbId || n.imdb || n.Imdb;
  const tmdb = item?.tmdb_id || item?.tmdbId || n.tmdb || n.Tmdb;
  const tvdb = item?.tvdb_id || item?.tvdbId || n.tvdb || n.Tvdb;
  return normalizeProviderIds({ ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb } : {}), ...(tvdb ? { tvdb } : {}) });
}

function siloTimestampFrom(item = {}) {
  const { state, data } = siloState(item);
  const raw = state.last_played_at ?? state.lastPlayedAt ?? state.watched_at ?? state.watchedAt ?? data.last_played_at ?? data.lastPlayedAt ?? item?.last_played_at ?? item?.watched_at ?? "";
  const date = raw ? new Date(raw) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

const siloAllowedSet = (cfg = {}) => (
  cfg.libraryRestrictionsEnabled ? new Set((cfg.allowedLibraryIds || []).map(String)) : null
);

async function listSiloLibraries(connConfig = {}) {
  const libs = await fetchSiloUserLibraries(connConfig.baseUrl, connConfig.apiKey || connConfig.credential, { profileId: connConfig.profileId || connConfig.userId || connConfig.remoteUserId || "" });
  const allowed = siloAllowedSet(connConfig);
  return allowed ? libs.filter((lib) => allowed.has(String(lib.id))) : libs;
}

async function fetchSiloWatchedItems(connConfig = {}, { libraryIds = null, isCancelled = async () => false, includeTimestamps = true } = {}) {
  const baseUrl = connConfig.baseUrl, apiKey = connConfig.apiKey || connConfig.credential || "";
  const profileId = String(connConfig.profileId || connConfig.userId || connConfig.remoteUserId || "").trim();
  const allowed = siloAllowedSet(connConfig);
  let targetLibs = Array.isArray(libraryIds) ? libraryIds.map(String).filter(Boolean) : (await listSiloLibraries(connConfig)).map((lib) => String(lib.id));
  if (allowed) targetLibs = targetLibs.filter((id) => allowed.has(id));
  const watched = [];
  for (const libId of targetLibs) {
    if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
    const { items } = await fetchSiloPaged(baseUrl, apiKey, { path: "/api/v2/catalog", query: { library_id: libId, limit: 200 }, profileId, isCancelled });
    for (const item of items) {
      const { state, data } = siloState(item);
      const played = Boolean(state.played ?? data.played ?? item?.played ?? false);
      const watchedCount = Number(state.watched_count ?? state.watchedCount ?? data.watched_count ?? data.watchedCount ?? item?.watched_count ?? 0);
      const rawType = String(item?.type ?? item?.kind ?? item?.media_type ?? "").trim().toLowerCase();
      if (rawType === "movie" || rawType === "movies") {
        if (!played) continue;
        const ids = siloIdsFrom(item);
        watched.push({ contentId: String(item.content_id || item.id || ""), title: String(item?.title ?? item?.name ?? "").trim(), type: "movie", season: null, episode: null, imdb: ids.imdb || null, tmdb: ids.tmdb || null, tvdb: ids.tvdb || null, source: "silo", timestamp: siloTimestampFrom(item), timestampInferredFromRelease: false });
      } else if (["series", "show", "tv", "tvshow"].includes(rawType) && (watchedCount > 0 || played)) {
        const seriesId = String(item?.content_id ?? item?.contentId ?? item?.id ?? "").trim();
        if (!seriesId) continue;
        const seriesTitle = String(item?.title ?? item?.name ?? "").trim(), seriesIds = siloIdsFrom(item);
        const seasonsRes = await fetchSiloSeriesSeasons({ baseUrl, apiKey, profileId, seriesId, libraryId: libId });
        for (const season of seasonsRes.items || []) {
          if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
          const seasonNum = toNonNegInt(season?.season_number ?? season?.seasonNumber ?? season?.number) ?? ((season?.is_specials || season?.isSpecials) ? 0 : null);
          if (seasonNum === null) continue;
          const episodesRes = await fetchSiloSeasonEpisodes({ baseUrl, apiKey, profileId, seriesId, seasonNumber: seasonNum, libraryId: libId });
          for (const ep of await expandSharedEpisodesWithState(episodesRes.items, (contentId) => fetchSiloCatalogItemDetail({ baseUrl, apiKey, profileId, contentId }))) {
            const { state: epState, data: epData } = siloState(ep);
            const epNum = toNonNegInt(ep?.episode_number ?? ep?.episodeNumber ?? ep?.episode);
            if (!Boolean(epState.played ?? epData.played ?? ep?.played ?? false) || epNum === null) continue;
            watched.push({
              contentId: String(ep.content_id || ep.id || ""),
              title: `${seriesTitle} - S${String(seasonNum).padStart(2, "0")}E${String(epNum).padStart(2, "0")}`,
              type: "episode", season: seasonNum, episode: epNum,
              imdb: seriesIds.imdb || null, tmdb: seriesIds.tmdb || null, tvdb: seriesIds.tvdb || null,
              episodeTitle: String(ep?.title ?? ep?.name ?? "").trim() || null, source: "silo", timestamp: siloTimestampFrom(ep), timestampInferredFromRelease: false,
            });
          }
        }
      }
    }
  }
  const needsDate = new Map(watched.filter(item => !item.timestamp && item.contentId).map(item => [item.contentId, item]));
  if (includeTimestamps && needsDate.size) {
    if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
    const { history } = await fetchSiloProfileExport(baseUrl, apiKey, { profileId });
    if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
    for (const row of history) {
      const item = needsDate.get(row.item);
      if (!item || !row.completed || row.source !== "playback") continue;
      const date = new Date(row.watched_at);
      if (Number.isFinite(date.getTime()) && (!item.timestamp || date > item.timestamp)) item.timestamp = date;
    }
  }
  return watched;
}

const countSiloWatchedItems = async (connConfig = {}, opts = {}) => (await fetchSiloWatchedItems(connConfig, { ...opts, includeTimestamps: false })).length;

export const DEFAULT_CLIENTS = {
  fetchPlexWatchedItems, fetchEmbyWatchedItems, fetchJellyfinWatchedItems, fetchSiloWatchedItems,
  listPlexLibraries, listEmbyLibraries, listJellyfinLibraries, listSiloLibraries,
  countPlexWatchedItems, countEmbyWatchedItems, countJellyfinWatchedItems, countSiloWatchedItems,
  resolveSeriesIds,
};

function connectionDisplayLabel(conn) {
  const base = conn.provider.charAt(0).toUpperCase() + conn.provider.slice(1);
  return conn.connectionId && conn.serverName ? `${base} (${conn.serverName})` : base;
}

async function verifyScopedLibraries(conn, config, scope, clients, logger) {
  const requested = scope.libraries.filter((lib) => (
    lib.connectionId
      ? (conn.connectionId && lib.connectionId === conn.connectionId) || (conn.isLegacy && lib.connectionId === `legacy:${conn.provider}`)
      : lib.server === conn.provider
  ));
  if (!requested.length) return { ok: true, missing: [] };
  const listFn = {
    plex: clients.listPlexLibraries,
    emby: clients.listEmbyLibraries,
    jellyfin: clients.listJellyfinLibraries,
    silo: clients.listSiloLibraries,
  }[conn.provider];
  const available = await listFn(conn.config || config[conn.provider]);
  const availableIds = new Set(available.map((lib) => String(lib.id)));
  const missing = requested.filter((lib) => !availableIds.has(lib.id));
  if (missing.length) {
    const label = connectionDisplayLabel(conn);
    logger(
      `Force Sync scope ERROR: ${label} is missing scoped librar${missing.length === 1 ? "y" : "ies"} ` +
        `${missing.map((lib) => lib.name || lib.id).join(", ")}. Skipping ${label} (scope fails closed).`,
    );
    return { ok: false, missing: missing.map((lib) => lib.id) };
  }
  return { ok: true, missing: [] };
}

function fingerprintFor(items = []) {
  let maxWatchedAt = 0;
  for (const media of items) {
    const time = media.timestamp ? new Date(media.timestamp).getTime() : 0;
    if (time > maxWatchedAt) maxWatchedAt = time;
  }
  return { maxWatchedAt };
}

// Inspects each configured, in-scope server connection and returns the mapped
// watched items plus per-connection fingerprints for staleness checks. Read-only.
export async function collectServerWatchedItems(config, { scope: rawScope, logger = () => {}, clients: clientOverrides, isCancelled = async () => false, includeTimestamps = true } = {}) {
  const scope = normalizeScope(rawScope);
  const clients = { ...DEFAULT_CLIENTS, ...(clientOverrides || {}) };
  const configuredConnections = configuredSyncConnections(config);
  const configuredServers = [...new Set(configuredConnections.map((entry) => entry.provider))]
    .sort((a, b) => SYNC_SERVERS.indexOf(a) - SYNC_SERVERS.indexOf(b));
  const itemsByServer = { plex: [], emby: [], jellyfin: [], silo: [] };
  const itemsByConnection = {};
  const fingerprints = {};
  const scopeErrors = [];
  const scannedConnections = [];

  const tasks = configuredConnections
    .filter((conn) => connectionInScope(scope, conn))
    .map(async (conn) => {
      const server = conn.provider;
      const targetKey = conn.targetKey;
      const label = connectionDisplayLabel(conn);
      if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
      const verified = await verifyScopedLibraries(conn, config, scope, clients, logger).catch((error) => {
        logger(`Force Sync scope ERROR: could not verify ${label} libraries: ${error.message}. Skipping ${label} (scope fails closed).`);
        return { ok: false, missing: [], error: error.message };
      });
      if (!verified.ok) {
        scopeErrors.push({
          server,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          missing: verified.missing,
          error: verified.error || "",
        });
        return;
      }

      const libraryIds = scopedLibraryIds(scope, conn, config);
      if (Array.isArray(libraryIds) && libraryIds.length === 0) {
        logger(`${label}: skipped Force Sync scan (no monitored libraries selected).`);
        itemsByConnection[targetKey] = [];
        fingerprints[targetKey] = {
          rawCount: 0,
          itemCount: 0,
          maxWatchedAt: 0,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverId ? { serverId: conn.serverId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          provider: server,
        };
        scopeErrors.push({
          server,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          missing: [],
          error: `No monitored ${label} libraries are selected in Settings > Media Servers.`,
          noLibraries: true,
        });
        return;
      }
      try {
        let rawItems = [];
        let mapped = [];
        const connConfig = conn.config || config[server];
        if (server === "plex") {
          logger(`${label}: scanning library sections...`);
          rawItems = await clients.fetchPlexWatchedItems(connConfig, { libraryIds, isCancelled });
          logger(`${label}: fetched ${rawItems.length} watched library items.`);
          mapped = rawItems.filter((item) => !isPlexLocalOnly(item)).map((item) => ({
            ...mapPlexWatchedItem(item),
            targetKey,
            ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
            ...(conn.serverId ? { serverId: conn.serverId } : {}),
            ...(conn.serverName ? { serverName: conn.serverName } : {}),
          }));
        } else if (server === "silo") {
          logger(`${label}: scanning Silo libraries...`);
          rawItems = await clients.fetchSiloWatchedItems(connConfig, { libraryIds, isCancelled, includeTimestamps });
          logger(`${label}: fetched ${rawItems.length} watched library items.`);
          mapped = rawItems.map((item) => ({
            ...item,
            source: "silo",
            targetKey,
            ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
            ...(conn.serverId ? { serverId: conn.serverId } : {}),
            ...(conn.serverName ? { serverName: conn.serverName } : {}),
          }));
        } else {
          logger(`${label}: querying played items...`);
          const fetchFn = server === "emby" ? clients.fetchEmbyWatchedItems : clients.fetchJellyfinWatchedItems;
          rawItems = await fetchFn(connConfig, { libraryIds, isCancelled });
          logger(`${label}: fetched ${rawItems.length} played library items.`);
          mapped = rawItems.map((item) => ({
            ...mapEmbyLikeWatchedItem(item, server),
            targetKey,
            ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
            ...(conn.serverId ? { serverId: conn.serverId } : {}),
            ...(conn.serverName ? { serverName: conn.serverName } : {}),
          }));
        }

        const scoped = mapped.filter((media) => {
          if (!itemInScope(scope, media)) return false;
          const rejection = remoteEpisodeImportError(media, { context: "library_scan" });
          if (rejection) {
            logger(`${label}: skipped malformed watched item ${media.title || "unknown"}: ${rejection.message}.`);
            return false;
          }
          return true;
        });
        if (server === "emby" || server === "jellyfin" || server === "plex") {
          // Coalesce in-flight lookups as well as cached results: episodes from
          // one series often appear next to each other in the watched feed.
          const seriesLookups = new Map();
          await runWithConcurrency(scoped, async (media) => {
            if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
            if (media.type !== "episode" || media.imdb || media.tmdb || media.tvdb) return;
            // A Plex show can have no external ids at all; its episodes are then matched by title, as before.
            const optional = server === "plex";
            if (!media.seriesItemId && optional) return;
            if (!media.seriesItemId) throw new Error(`Cannot resolve series identity for ${media.title}: missing series item ID.`);
            if (!seriesLookups.has(media.seriesItemId)) {
              seriesLookups.set(media.seriesItemId, clients.resolveSeriesIds(server, media.seriesItemId, connConfig));
            }
            const ids = await seriesLookups.get(media.seriesItemId);
            if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
            if (optional && !ids) return;
            if (!ids || !(ids.imdb || ids.tmdb || ids.tvdb)) throw new Error(`Cannot resolve series identity for ${media.title}.`);
            media.imdb = ids.imdb || null;
            media.tmdb = ids.tmdb || null;
            media.tvdb = ids.tvdb || null;
          }, 4);
        }
        itemsByConnection[targetKey] = scoped;
        itemsByServer[server].push(...scoped);
        fingerprints[targetKey] = {
          rawCount: rawItems.length,
          itemCount: scoped.length,
          ...fingerprintFor(mapped),
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverId ? { serverId: conn.serverId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          provider: server,
        };
        scannedConnections.push({
          targetKey,
          connectionId: conn.connectionId,
          provider: server,
          serverId: conn.serverId,
          serverName: conn.serverName,
          serverOwned: conn.serverOwned,
          ...(server === "silo" ? { writebackConfigured: Boolean(connConfig?.writebackConfigured) } : {}),
        });
      } catch (error) {
        logger(`${label} ERROR: failed to fetch watched items: ${error.message}`);
        itemsByConnection[targetKey] = [];
        fingerprints[targetKey] = {
          rawCount: 0,
          itemCount: 0,
          maxWatchedAt: 0,
          fetchError: error.message,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverId ? { serverId: conn.serverId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          provider: server,
        };
        // An unavailable server must never be treated as an empty library.
        // Keep it out of the executable target set and surface the failure in
        // the plan so confirmation can fail closed.
        scopeErrors.push({
          server,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          ...(conn.serverName ? { serverName: conn.serverName } : {}),
          missing: [],
          error: error.message,
        });
      }
    });

  await Promise.all(tasks);
  if (await isCancelled()) throw new Error("Force Sync preview cancelled.");
  scannedConnections.sort((a, b) => (
    SYNC_SERVERS.indexOf(a.provider) - SYNC_SERVERS.indexOf(b.provider)
    || a.serverName.localeCompare(b.serverName)
    || a.connectionId.localeCompare(b.connectionId)
  ));
  const scannedServers = [...new Set(scannedConnections.map((entry) => entry.provider))]
    .sort((a, b) => SYNC_SERVERS.indexOf(a) - SYNC_SERVERS.indexOf(b));
  return {
    scope,
    itemsByServer,
    itemsByConnection,
    fingerprints,
    scopeErrors,
    scannedServers,
    scannedConnections,
    configuredServers,
    configuredConnections: configuredConnections.map(({ config: _cfg, ...meta }) => meta),
  };
}

// Cheap per-connection watched-item counts, used to detect a stale plan before
// execution without repeating the full library scan.
export async function collectServerFingerprintCounts(config, { scope: rawScope, clients: clientOverrides, onError = () => {} } = {}) {
  const scope = normalizeScope(rawScope);
  const clients = { ...DEFAULT_CLIENTS, ...(clientOverrides || {}) };
  const counts = {};
  const connections = configuredSyncConnections(config).filter((conn) => connectionInScope(scope, conn));
  await Promise.all(
    connections.map(async (conn) => {
      const server = conn.provider;
      const targetKey = conn.targetKey;
      const libraryIds = scopedLibraryIds(scope, conn, config);
      if (Array.isArray(libraryIds) && libraryIds.length === 0) {
        counts[targetKey] = 0;
        return;
      }
      const countFn = {
        plex: clients.countPlexWatchedItems,
        emby: clients.countEmbyWatchedItems,
        jellyfin: clients.countJellyfinWatchedItems,
        silo: clients.countSiloWatchedItems,
      }[server];
      try {
        const count = await countFn(conn.config || config[server], { libraryIds });
        if (!Number.isFinite(Number(count)) || Number(count) < 0) throw new Error("server returned an invalid watched-item count");
        counts[targetKey] = Number(count);
      } catch (error) {
        counts[targetKey] = null; // unknown - execution treats this as a failed verification
        onError(targetKey, error, conn);
      }
    }),
  );
  return counts;
}

// ---------------------------------------------------------------------------
// Grouping and matching (identical logic to the pre-planner runForceSync)
// ---------------------------------------------------------------------------

export function findLooseMatch(media, groups) {
  for (const group of groups) {
    if (media.type !== group.type) continue;
    if (media.type === "episode" && (
      Number(media.season) !== Number(group.season)
      || Number(media.episode) !== Number(group.episode)
    )) continue;
    if (media.imdb && group.imdb && media.imdb === group.imdb) return group;
    if (media.tmdb && group.tmdb && media.tmdb === group.tmdb) return group;
    if (media.tvdb && group.tvdb && media.tvdb === group.tvdb) return group;

    const cleanTitle = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (media.type === "episode") {
      const getShowName = (t) => t.split(" - ")[0].trim();
      const mediaShow = getShowName(media.title);
      const groupShow = getShowName(group.title);
      if (
        cleanTitle(mediaShow) === cleanTitle(groupShow) &&
        Number(media.season) === Number(group.season) &&
        Number(media.episode) === Number(group.episode)
      ) {
        return group;
      }
    } else if (cleanTitle(media.title) === cleanTitle(group.title)) {
      return group;
    }
  }
  return null;
}

// Each loose match is either a shared, strictly equal provider ID or a
// normalized title. Episodes additionally require equal numeric coordinates.
function looseMatchKeys(media) {
  const isEpisode = media.type === "episode";
  const season = Number(media.season);
  const episode = Number(media.episode);
  if (isEpisode && (Number.isNaN(season) || Number.isNaN(episode))) return [];
  const prefix = isEpisode ? `episode:${season}:${episode}:` : `${media.type}:`;
  const title = String(media.title || "");
  const name = isEpisode ? title.split(" - ")[0] : title;
  const keys = [prefix + "title:" + name.toLowerCase().replace(/[^a-z0-9]/g, "")];
  for (const field of ["imdb", "tmdb", "tvdb"]) {
    const id = media[field];
    if (id) keys.push(`${prefix}${field}:${typeof id}:${id}`);
  }
  return keys;
}

// Initial sync only needs membership after the exact media-key check misses.
// Build once on demand, including every ID acquired during grouping.
export function createLooseMatchLookup(groups) {
  let keys;
  return (media) => {
    if (!keys) {
      keys = new Set();
      for (const group of groups) {
        for (const key of looseMatchKeys(group)) keys.add(key);
      }
    }
    return looseMatchKeys(media).some(key => keys.has(key));
  };
}

export function groupWatchedItems(allWatchedItems = []) {
  const groups = [];
  // A later observation can add an ID to an earlier group. Always retain
  // the lowest matching position, independent of the order IDs arrived in.
  const first = new Map();
  function indexGroup(position) {
    for (const key of looseMatchKeys(groups[position])) {
      if (position < (first.get(key) ?? Infinity)) first.set(key, position);
    }
  }
  for (const media of allWatchedItems) {
    const targetKey = media.targetKey || media.connectionId || media.source;
    let position = Infinity;
    for (const key of looseMatchKeys(media)) position = Math.min(position, first.get(key) ?? Infinity);
    const group = groups[position];
    if (group) {
      group.watchedOn.add(media.source);
      if (targetKey) group.watchedOnTargets.add(targetKey);
      if (media.timestamp && (!group.timestamp || media.timestamp > group.timestamp)) {
        group.timestamp = media.timestamp;
      }
      let gainedId = false;
      for (const field of ["imdb", "tmdb", "tvdb"]) {
        if (!group[field] && media[field]) {
          group[field] = media[field];
          gainedId = true;
        }
      }
      if (gainedId) indexGroup(position);
      if (!group.episodeTitle && media.episodeTitle) group.episodeTitle = media.episodeTitle;
    } else {
      groups.push({
        title: media.title,
        type: media.type,
        season: media.season,
        episode: media.episode,
        imdb: media.imdb,
        tmdb: media.tmdb,
        tvdb: media.tvdb,
        timestamp: media.timestamp,
        episodeTitle: media.episodeTitle || null,
        watchedOn: new Set([media.source]),
        watchedOnTargets: new Set(targetKey ? [targetKey] : []),
      });
      indexGroup(groups.length - 1);
    }
  }
  return groups;
}

function matchBasisFor(media = {}) {
  const ids = media.ids || {};
  return ids.imdb || ids.tmdb || ids.tvdb ? "provider-id" : "title";
}

// ---------------------------------------------------------------------------
// Plan building
// ---------------------------------------------------------------------------

// Builds the full action list from collected server items + history rows.
// Pure: no I/O, no writes. `historyRows` are raw rows from getCachedHistory().
// The server item a write lands on: the target (plus connectionId when scoped)
// plus the title and, for an episode, its season and episode. Provider ids are
// left out on purpose, since the clash below comes from one item held under two
// different id sets.
function writeCoordinate(action = {}) {
  const media = action.media || {};
  if (!action.target) return "";
  const targetKey = action.connectionId ? `${action.target}:${action.connectionId}` : action.target;
  if (media.type === "episode") {
    const title = canonicalTitleKey(showTitleFrom(media.title));
    if (!title || media.season == null || media.episode == null) return "";
    return `${targetKey}|episode|${title}|${media.season}|${media.episode}`;
  }
  const title = canonicalTitleKey(media.title);
  return title ? `${targetKey}|${media.type || "movie"}|${title}` : "";
}

// Two Plekt identities for one server item (an episode stored under its own ids
// and under its series ids) can ask one target to mark it played and unplayed in
// the same plan. The executor runs actions concurrently, so whichever request
// landed last would decide (Emby item 1787031 was unplayed then played 1 ms
// apart). Neither write is evidence enough, so both are dropped and the item is
// listed as skipped for the identity split to be fixed.
// Movies are matched by provider id, so two same-titled movies with a differing
// IMDb/TMDB/TVDB id are different films (Moana 2016 and 2026), not one split
// item. Only ids that cannot tell them apart (one side lacks the kind) clash.
// Episodes keep the title/season/episode match: a split episode's two
// identities carry unrelated ids by definition.
function movieIdsCompatible(a = {}, b = {}) {
  return ["imdb", "tmdb", "tvdb"].every((kind) => !a[kind] || !b[kind] || String(a[kind]) === String(b[kind]));
}

export function dropOpposingWrites(actions = [], skipped = []) {
  const writesByCoordinate = new Map();
  for (const action of actions) {
    if (action.kind !== "mark_played" && action.kind !== "mark_unplayed") continue;
    const coordinate = writeCoordinate(action);
    if (!coordinate) continue;
    if (!writesByCoordinate.has(coordinate)) writesByCoordinate.set(coordinate, []);
    writesByCoordinate.get(coordinate).push(action);
  }
  const clashingActions = new Set();
  for (const writes of writesByCoordinate.values()) {
    const played = writes.filter((action) => action.kind === "mark_played");
    const unplayed = writes.filter((action) => action.kind === "mark_unplayed");
    for (const p of played) {
      for (const u of unplayed) {
        if (p.media?.type === "episode" || movieIdsCompatible(p.media?.ids, u.media?.ids)) {
          clashingActions.add(p);
          clashingActions.add(u);
        }
      }
    }
  }
  if (!clashingActions.size) return actions;
  const reported = new Set();
  return actions.filter((action) => {
    if (!clashingActions.has(action)) return true;
    const coordinate = writeCoordinate(action);
    if (!reported.has(coordinate)) {
      reported.add(coordinate);
      skipped.push({
        mediaKey: action.mediaKey,
        title: action.media?.title,
        target: action.target,
        reason: `Plekt holds this item as both watched and unwatched under different identities, so ${action.target} was not asked to mark it played or unplayed. Fix the duplicate match, then run Force Sync again.`,
      });
    }
    return false;
  });
}

const SILO_READ_ONLY_REASON = "Silo outbound writeback webhook is not configured; Force Sync treats this Silo target as read-only.";

function withSiloWritebackMeta(desc, config = {}, explicitWriteback = undefined) {
  if (desc.provider !== "silo") return desc;
  const connCfg = desc.connectionId ? config?.connections?.[desc.connectionId] : config?.silo;
  const writebackConfigured = typeof explicitWriteback === "boolean" ? explicitWriteback : Boolean(connCfg?.writebackConfigured);
  return { ...desc, writebackConfigured, ...(!writebackConfigured ? { readOnlyReason: SILO_READ_ONLY_REASON } : {}) };
}

function resolvePlanTargetDescriptors({ scannedConnections = null, scannedServers = [], itemsByConnection = null, config = {} } = {}) {
  if (Array.isArray(scannedConnections)) {
    return scannedConnections.map((entry) => withSiloWritebackMeta({
      targetKey: entry.targetKey || entry.connectionId || entry.provider,
      connectionId: String(entry.connectionId || ""),
      provider: entry.provider || entry.server,
      serverId: String(entry.serverId || ""),
      serverName: String(entry.serverName || ""),
      serverOwned: typeof entry.serverOwned === "boolean" ? entry.serverOwned : null,
    }, config, entry.writebackConfigured));
  }
  if (itemsByConnection && typeof itemsByConnection === "object" && Object.keys(itemsByConnection).length > 0 && !scannedServers.length) {
    return Object.keys(itemsByConnection).map((key) => {
      const conn = config?.connections?.[key];
      const provider = conn?.provider || (SYNC_SERVERS.includes(key) ? key : "");
      return withSiloWritebackMeta({
        targetKey: key,
        connectionId: conn ? key : "",
        provider,
        serverId: String(conn?.serverId || config?.[provider]?.serverId || ""),
        serverName: String(conn?.serverName || config?.[provider]?.serverName || ""),
        serverOwned: typeof conn?.serverOwned === "boolean" ? conn.serverOwned : (config?.[provider]?.serverOwned ?? null),
      }, config, conn?.writebackConfigured);
    }).filter((entry) => SYNC_SERVERS.includes(entry.provider));
  }
  return scannedServers.map((server) => withSiloWritebackMeta({
    targetKey: server,
    connectionId: "",
    provider: server,
    serverId: String(config?.[server]?.serverId || ""),
    serverName: String(config?.[server]?.serverName || ""),
    serverOwned: typeof config?.[server]?.serverOwned === "boolean" ? config[server].serverOwned : null,
  }, config));
}

export function buildForceSyncPlan({
  itemsByServer = {},
  itemsByConnection = null,
  historyRows = [],
  scope: rawScope,
  config = {},
  scannedServers = [],
  scannedConnections = null,
  fingerprints = {},
  scopeErrors = [],
  getCanonicalPlaystate = null,
  now = Date.now(),
} = {}) {
  const scope = normalizeScope(rawScope);
  // Force Sync is a canonical replay from Plembfin. Connected servers are
  // inspected only to find destinations that are out of date; they never win
  // a conflict or create/delete Plembfin history here.
  const authority = { conflictPolicy: "plembfin", server: "" };

  const targetDescriptors = resolvePlanTargetDescriptors({ scannedConnections, scannedServers, itemsByConnection, config });
  const effectiveScannedServers = scannedServers.length
    ? scannedServers
    : [...new Set(targetDescriptors.map((entry) => entry.provider))].sort((a, b) => SYNC_SERVERS.indexOf(a) - SYNC_SERVERS.indexOf(b));

  // Which server connections may receive each state type (per-connection direction).
  // Silo destinations require outbound writeback webhook configuration; without it,
  // treat Silo as read-only so Force Sync never plans failing writes.
  const canAcceptRole = (desc, stateType) => {
    const roleKey = desc.connectionId && config?.connections?.[desc.connectionId] ? desc.connectionId : desc.provider;
    return canReceiveState(config, roleKey, stateType);
  };
  const writeTargetsFor = (stateType) => targetDescriptors.filter((desc) => (
    (desc.provider !== "silo" || desc.writebackConfigured === true) && canAcceptRole(desc, stateType)
  ));
  const readOnlySiloTargetsFor = (stateType) => targetDescriptors.filter((desc) => (
    desc.provider === "silo" && desc.writebackConfigured !== true && canAcceptRole(desc, stateType)
  ));

  const allWatchedItems = itemsByConnection && typeof itemsByConnection === "object" && Object.keys(itemsByConnection).length > 0
    ? Object.values(itemsByConnection).flat()
    : SYNC_SERVERS.flatMap((server) => itemsByServer[server] || []);
  const groups = groupWatchedItems(allWatchedItems);

  const watchedMap = new Map();
  for (const group of groups) {
    const mediaObj = {
      title: group.title,
      type: group.type,
      season: group.season,
      episode: group.episode,
      ids: {
        imdb: group.imdb || undefined,
        tmdb: group.tmdb || undefined,
        tvdb: group.tvdb || undefined,
      },
      episodeTitle: group.episodeTitle || undefined,
    };
    const key = mediaKeyFor(mediaObj);
    watchedMap.set(key, { media: mediaObj, group });
  }

  const rowById = new Map();
  const historyMap = new Map();
  let scopedHistoryRowCount = 0;
  for (const row of historyRows) {
    if (!historyRowInScope(scope, row)) continue;
    scopedHistoryRowCount += 1;
    rowById.set(row.id, row);
    const mKey = row.media_key;
    if (!historyMap.has(mKey)) historyMap.set(mKey, []);
    historyMap.get(mKey).push({
      id: row.id,
      syncAction: row.sync_action || "watched",
      watchedAt: row.watched_at || new Date(now).toISOString(),
    });
  }
  for (const records of historyMap.values()) {
    records.sort((a, b) => new Date(b.watchedAt) - new Date(a.watchedAt));
  }

  const allConsideredKeys = new Set(historyMap.keys());
  const actions = [];
  const skipped = [];
  let seq = 0;

  const pushAction = (action) => {
    seq += 1;
    actions.push({ seq, ...action });
  };

  for (const [key, entry] of watchedMap.entries()) {
    if (historyMap.has(key)) continue;
    skipped.push({
      mediaKey: key,
      title: entry.media.title,
      reason: "Watched on a server but absent from Plekt history; the server-only state was not imported because Plekt is canonical.",
    });
  }

  for (const key of allConsideredKeys) {
    const serverWatchedEntry = watchedMap.get(key);
    const historyRecords = historyMap.get(key) || [];
    const lastHistoryRecord = historyRecords[0];

    let newestState = null;
    let newestTime = 0;
    let decidedBy = { policy: "plembfin", evidence: "no history" };

    if (lastHistoryRecord) {
      const actionLower = String(lastHistoryRecord.syncAction || "").toLowerCase();
      newestState = (actionLower === "unwatched" || actionLower === "unplayed") ? "unwatched" : "watched";
      newestTime = new Date(lastHistoryRecord.watchedAt).getTime();
      decidedBy = { policy: "plembfin", evidence: "Plekt history", timestamp: newestTime };
    }

    let serverWatchedOn = new Set();
    let serverWatchedOnTargets = new Set();
    let mediaObj = serverWatchedEntry ? { ...serverWatchedEntry.media } : null;

    if (serverWatchedEntry) {
      serverWatchedOn = serverWatchedEntry.group.watchedOn;
      serverWatchedOnTargets = serverWatchedEntry.group.watchedOnTargets || serverWatchedOn;
    }

    if (!mediaObj && lastHistoryRecord) {
      const docData = rowById.get(lastHistoryRecord.id) || {};
      mediaObj = {
        title: docData.title,
        type: docData.media_type,
        season: docData.season != null ? Number(docData.season) : null,
        episode: docData.episode != null ? Number(docData.episode) : null,
        ids: {
          imdb: docData.imdb_id || undefined,
          tmdb: docData.tmdb_id || undefined,
          tvdb: docData.tvdb_id || undefined,
        },
      };
    }

    if (!mediaObj) continue;
    // Current playstate is canonical even when an older watched history row
    // remains. The caller supplies the same alias-aware lookup used by the
    // rest of Plekt; pure planner callers can omit it for history fallback.
    const current = getCanonicalPlaystate ? getCanonicalPlaystate(mediaObj) : null;
    if (current?.state === "watched" || current?.state === "unwatched") {
      newestState = current.state;
      newestTime = Number(current.updated_at) || newestTime;
      decidedBy = { policy: authority.conflictPolicy, evidence: "Plekt playstate", timestamp: newestTime };
    }
    mediaObj = {
      ...mediaObj,
      source: "force_sync",
      syncIntent: "historical",
      watched_at: (current?.state === "watched" && current.watched_at) || lastHistoryRecord?.watchedAt || mediaObj.watched_at || undefined,
    };

    const matchBasis = matchBasisFor(mediaObj);
    const base = { mediaKey: key, media: mediaObj, matchBasis, decidedBy };
    const isWatchedOnDesc = (desc) => (
      desc.connectionId
        ? serverWatchedOnTargets.has(desc.targetKey) || serverWatchedOnTargets.has(desc.connectionId)
        : serverWatchedOn.has(desc.provider)
    );
    const descFields = (desc) => ({
      target: desc.provider,
      ...(desc.connectionId ? { connectionId: desc.connectionId } : {}),
      ...(desc.serverId ? { serverId: desc.serverId } : {}),
      ...(desc.serverName ? { serverName: desc.serverName } : {}),
      ...(typeof desc.serverOwned === "boolean" ? { serverOwned: desc.serverOwned } : {}),
    });

    if (newestState === "watched") {
      for (const desc of writeTargetsFor("watched")) {
        if (!isWatchedOnDesc(desc)) {
          const targetLabel = desc.connectionId && desc.serverName ? `${desc.provider} (${desc.serverName})` : desc.provider;
          pushAction({
            ...base,
            ...descFields(desc),
            kind: "mark_played",
            risk: "additive",
            reason: `Watched in Plekt;${targetLabel} does not have it marked played.`,
          });
        }
      }
      for (const desc of readOnlySiloTargetsFor("watched")) {
        if (!isWatchedOnDesc(desc)) skipped.push({ mediaKey: key, title: mediaObj.title, target: desc.provider, ...(desc.connectionId ? { connectionId: desc.connectionId } : {}), reason: SILO_READ_ONLY_REASON });
      }
    } else if (newestState === "unwatched") {
      for (const desc of writeTargetsFor("unwatched")) {
        if (isWatchedOnDesc(desc)) {
          const targetLabel = desc.connectionId && desc.serverName ? `${desc.provider} (${desc.serverName})` : desc.provider;
          pushAction({
            ...base,
            ...descFields(desc),
            kind: "mark_unplayed",
            risk: "destructive",
            reason: `Unwatched in Plekt;${targetLabel} still has it marked played.`,
          });
        }
      }
      for (const desc of readOnlySiloTargetsFor("unwatched")) {
        if (isWatchedOnDesc(desc)) skipped.push({ mediaKey: key, title: mediaObj.title, target: desc.provider, ...(desc.connectionId ? { connectionId: desc.connectionId } : {}), reason: SILO_READ_ONLY_REASON });
      }
    } else {
      skipped.push({
        mediaKey: key,
        title: mediaObj.title,
        reason: "A server shows this watched but Plekt has no history record for it, so its unwatched/watched state cannot be determined safely.",
      });
    }
  }

  const conflictFreeActions = withoutLeftOutWrites(withoutRewatchProtectedWrites(withoutOtherOrderWrites(dropOpposingWrites(actions, skipped), skipped), skipped), skipped); // Show rewatch targets, left-out titles, other episode orders
  const summary = summarizePlan({
    actions: conflictFreeActions,
    skipped,
    scope,
    scannedServers: effectiveScannedServers,
    scannedConnections: targetDescriptors,
    scopeErrors,
    totalWatchedFoundAcrossServers: watchedMap.size,
    consideredKeys: allConsideredKeys.size,
    historyRowCount: scopedHistoryRowCount,
    authority,
  });

  return {
    createdAt: now,
    scope,
    scannedServers: effectiveScannedServers,
    scannedConnections: targetDescriptors,
    fingerprints,
    scopeErrors,
    configRevision: syncRolesRevision(config),
    actions: conflictFreeActions,
    skipped,
    summary,
  };
}

export function summarizePlan(input = {}) {
  const {
    actions = [],
    skipped = [],
    scope: rawScope,
    scannedServers = [],
    scannedConnections = [],
    scopeErrors = [],
    totalWatchedFoundAcrossServers = 0,
    consideredKeys = 0,
    historyRowCount = 0,
    authority = { conflictPolicy: "plembfin", server: "" },
  } = Array.isArray(input) ? { actions: input } : input;
  const scope = normalizeScope(rawScope);
  const byKind = {};
  const byTarget = {};
  const byConnection = {};
  let destructive = 0;
  let additive = 0;
  let uncertainMatches = 0;
  let outboundWrites = 0;
  const uncertainKeys = new Set();

  for (const action of actions) {
    byKind[action.kind] = (byKind[action.kind] || 0) + 1;
    if (action.target) {
      byTarget[action.target] = byTarget[action.target] || { additive: 0, destructive: 0 };
      byTarget[action.target][action.risk] += 1;
      const connKey = action.connectionId || action.target;
      byConnection[connKey] = byConnection[connKey] || {
        connectionId: action.connectionId || "",
        provider: action.target,
        serverId: action.serverId || "",
        serverName: action.serverName || "",
        serverOwned: typeof action.serverOwned === "boolean" ? action.serverOwned : null,
        additive: 0,
        destructive: 0,
      };
      byConnection[connKey][action.risk] += 1;
      outboundWrites += 1;
    }
    if (action.risk === "destructive") destructive += 1;
    else additive += 1;
    if (action.matchBasis === "title" && !uncertainKeys.has(action.mediaKey)) {
      uncertainKeys.add(action.mediaKey);
      uncertainMatches += 1;
    }
  }

  const overLimit = scope.maxChanges > 0 && actions.length > scope.maxChanges;
  const requiresStrongConfirmation =
    destructive >= DESTRUCTIVE_CONFIRM_COUNT ||
    (historyRowCount > 0 && destructive >= Math.ceil(historyRowCount * DESTRUCTIVE_CONFIRM_HISTORY_FRACTION));

  return {
    totalActions: actions.length,
    byKind,
    byTarget,
    byConnection,
    additive,
    destructive,
    uncertainMatches,
    skippedCount: skipped.length,
    outboundWrites,
    totalWatchedFoundAcrossServers,
    consideredKeys,
    historyRowCount,
    scannedServers,
    scannedConnections,
    scopeErrors,
    scopeDescription: describeScope(scope),
    scopeIsDefault: scopeIsDefault(scope),
    maxChanges: scope.maxChanges,
    overLimit,
    snapshotRequired: destructive > 0,
    requiresStrongConfirmation,
    conflictPolicy: authority.conflictPolicy,
    authoritativeServer: authority.server || "",
  };
}

// Compares a stored plan against fresh cheap counts + config revision.
// Returns { stale: boolean, reasons: [] }.
export function planStaleness(plan, { counts = {}, config = {}, now = Date.now() } = {}) {
  const reasons = [];
  if (!plan) return { stale: true, reasons: ["Plan not found."] };
  if (now - Number(plan.createdAt || 0) > PLAN_TTL_MS) {
    reasons.push(`Plan is older than ${Math.round(PLAN_TTL_MS / 60000)} minutes.`);
  }
  const currentRevision = syncRolesRevision(config);
  if (plan.configRevision && plan.configRevision !== currentRevision) {
    reasons.push("Server connection or sync-role settings changed after the plan was created.");
  }
  for (const [server, fingerprint] of Object.entries(plan.fingerprints || {})) {
    const fresh = counts[server];
    if (fresh === null || fresh === undefined) continue; // could not verify - TTL still applies
    if (Number(fresh) !== Number(fingerprint.rawCount)) {
      reasons.push(`${server} watched-item count changed (${fingerprint.rawCount} → ${fresh}).`);
    }
  }
  return { stale: reasons.length > 0, reasons };
}
