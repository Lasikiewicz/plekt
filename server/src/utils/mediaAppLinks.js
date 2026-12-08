import { requireAdmin } from "./auth.js";
import { createPerUserState } from "./perUserState.js";
import { sendJson, sendOptions, methodNotAllowed } from "./http.js";
import { fetchWithTimeout, assertSafeOutboundUrl } from "./outbound.js";
import { loadMediaConfig } from "./configStore.js";
import { isConnectionSeerrIncluded, listEffectiveServerConnections } from "./connectionConfig.js";
import { findPlexItem, fetchPlexSeriesEpisodes } from "./plexClient.js";
import { findEmbyItems, fetchEmbySeriesEpisodes } from "./embyClient.js";
import { findJellyfinItems, fetchJellyfinSeriesEpisodes } from "./jellyfinClient.js";
import { findSiloItem } from "./siloSyncClient.js";
import { getTmdbDetails } from "./tmdbGateway.js";

const PROVIDER_LABELS = Object.freeze({
  plex: "Plex",
  emby: "Emby",
  jellyfin: "Jellyfin",
  silo: "Silo",
});

function trimTrailingSlash(value = "") {
  return String(value || "").replace(/\/+$/, "");
}

function providerLabel(provider = "") {
  return PROVIDER_LABELS[String(provider || "").toLowerCase()] || String(provider || "");
}

export function requestedAppLinkTargets(value) {
  const raw = String(value || "")
    .split(",")
    .map((target) => target.trim())
    .filter(Boolean);
  if (!raw.length) return null;
  return new Set(raw);
}

function connectionMatchesRequestedTargets(conn, requestedTargets) {
  if (!requestedTargets) return true;
  if (requestedTargets.has(conn.connectionId)) return true;
  const provider = String(conn.provider || "").toLowerCase();
  if (requestedTargets.has(provider)) return true;
  for (const target of requestedTargets) {
    if (String(target || "").toLowerCase() === provider) return true;
  }
  return false;
}

export function activeMediaConnections(config = {}, requestedTargets = null, { seerrOnly = false } = {}) {
  const connections = listEffectiveServerConnections(config);
  return connections.filter((conn) => {
    if (!connectionMatchesRequestedTargets(conn, requestedTargets)) return false;
    if (seerrOnly && (conn.provider === "silo" || !isConnectionSeerrIncluded(config, conn.connectionId))) return false;
    return true;
  });
}

function valueLooks4k(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return false;
  return text.includes("4k") || text.includes("2160") || text.includes("uhd");
}

function mediaItemLooks4k(item = {}) {
  const stack = [item];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const width = Number(current.width || current.Width || current.videoWidth || current.VideoWidth || 0);
    const height = Number(current.height || current.Height || current.videoHeight || current.VideoHeight || 0);
    if (width >= 3800 || height >= 2000) return true;
    for (const key of ["videoResolution", "VideoResolution", "resolution", "Resolution", "displayTitle", "DisplayTitle", "Name", "name"]) {
      if (valueLooks4k(current[key])) return true;
    }
    for (const key of ["Media", "media", "MediaSources", "mediaSources", "MediaStreams", "mediaStreams", "Streams", "streams"]) {
      const next = current[key];
      if (Array.isArray(next)) stack.push(...next);
      else if (next && typeof next === "object") stack.push(next);
    }
  }
  return false;
}

const RESOLUTION_RANK = { SD: 0, "480p": 1, "576p": 1, "720p": 2, "1080p": 3, "4K": 4 };

function resolutionLabelFromDimensions(width, height) {
  const long = Math.max(Number(width) || 0, Number(height) || 0);
  if (long >= 3800) return "4K";
  if (long >= 1900) return "1080p";
  if (long >= 1200) return "720p";
  if (long >= 960) return "576p";
  if (long >= 700) return "480p";
  return long > 0 ? "SD" : null;
}

function resolutionLabelFromText(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return null;
  if (text.includes("4k") || text.includes("2160") || text.includes("uhd")) return "4K";
  if (text.includes("1080")) return "1080p";
  if (text.includes("720")) return "720p";
  if (text.includes("576")) return "576p";
  if (text.includes("480")) return "480p";
  if (/\bsd\b/.test(text)) return "SD";
  return null;
}

// Walks the same server-specific shapes as mediaItemLooks4k, but keeps the highest-ranked
// resolution label found instead of just a 4K boolean, so episode rows can show 720p/1080p/4K.
function mediaItemResolutionLabel(item = {}) {
  const stack = [item];
  const seen = new Set();
  let best = null;
  const consider = (label) => {
    if (label && (!best || RESOLUTION_RANK[label] > RESOLUTION_RANK[best])) best = label;
  };
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const width = current.width || current.Width || current.videoWidth || current.VideoWidth;
    const height = current.height || current.Height || current.videoHeight || current.VideoHeight;
    if (width || height) consider(resolutionLabelFromDimensions(width, height));
    for (const key of ["videoResolution", "VideoResolution", "resolution", "Resolution", "displayTitle", "DisplayTitle"]) {
      consider(resolutionLabelFromText(current[key]));
    }
    for (const key of ["Media", "media", "MediaSources", "mediaSources", "MediaStreams", "mediaStreams", "Streams", "streams"]) {
      const next = current[key];
      if (Array.isArray(next)) stack.push(...next);
      else if (next && typeof next === "object") stack.push(next);
    }
  }
  return best;
}

function episodeCoordinate(item = {}) {
  const season = Number(item.parentIndex ?? item.ParentIndexNumber ?? item.SeasonNumber ?? item.seasonNumber ?? item.ParentIndex ?? 0);
  const episode = Number(item.index ?? item.IndexNumber ?? item.EpisodeNumber ?? item.episodeNumber ?? item.Index ?? 0);
  if (!Number.isFinite(season) || !Number.isFinite(episode) || season <= 0 || episode <= 0) return null;
  return { season, episode, key: `${season}|${episode}` };
}

function tmdbSeasonEpisodeIndex(details = {}) {
  const seasons = [];
  const releasedKeys = new Set();
  for (const season of details.seasons || []) {
    const seasonNumber = Number(season.season_number);
    if (!Number.isFinite(seasonNumber) || seasonNumber <= 0) continue;
    const total = Math.max(0, Number(season.episode_count || 0));
    seasons.push({
      seasonNumber,
      total,
      released: total,
      available: 0,
      available4k: 0,
      missingEpisodes: [],
      missing4kEpisodes: [],
    });
    for (let episode = 1; episode <= total; episode += 1) {
      releasedKeys.add(`${seasonNumber}|${episode}`);
    }
  }
  return { seasons, releasedKeys };
}

function summarizeTvAvailability(details = {}, sources = []) {
  const { seasons, releasedKeys } = tmdbSeasonEpisodeIndex(details);
  const availableKeys = new Set();
  const available4kKeys = new Set();
  const resolutionByKey = new Map();

  for (const source of sources) {
    for (const episode of source.episodes || []) {
      const coordinate = episodeCoordinate(episode);
      if (!coordinate) continue;
      availableKeys.add(coordinate.key);
      if (mediaItemLooks4k(episode)) available4kKeys.add(coordinate.key);
      const resolutionLabel = mediaItemResolutionLabel(episode);
      if (resolutionLabel) {
        const existing = resolutionByKey.get(coordinate.key);
        if (!existing || RESOLUTION_RANK[resolutionLabel] > RESOLUTION_RANK[existing]) {
          resolutionByKey.set(coordinate.key, resolutionLabel);
        }
      }
    }
  }

  const seasonSummaries = seasons.map((season) => {
    const missingEpisodes = [];
    const missing4kEpisodes = [];
    let available = 0;
    let available4k = 0;
    for (let episode = 1; episode <= season.released; episode += 1) {
      const key = `${season.seasonNumber}|${episode}`;
      if (availableKeys.has(key)) available += 1;
      else missingEpisodes.push(episode);
      if (available4kKeys.has(key)) available4k += 1;
      else missing4kEpisodes.push(episode);
    }
    return { ...season, available, available4k, missingEpisodes, missing4kEpisodes };
  });

  const totalEpisodes = seasonSummaries.reduce((sum, season) => sum + season.released, 0);
  const availableEpisodes = [...availableKeys].filter((key) => releasedKeys.has(key)).length;
  const available4kEpisodes = [...available4kKeys].filter((key) => releasedKeys.has(key)).length;

  return {
    checked: true,
    available: totalEpisodes > 0 && availableEpisodes >= totalEpisodes,
    partial: availableEpisodes > 0 && availableEpisodes < totalEpisodes,
    available4k: totalEpisodes > 0 && available4kEpisodes >= totalEpisodes,
    partial4k: available4kEpisodes > 0 && available4kEpisodes < totalEpisodes,
    totalEpisodes,
    availableEpisodes,
    available4kEpisodes,
    seasons: seasonSummaries,
    episodeResolutions: Object.fromEntries(resolutionByKey),
    sources: sources.map((source) => ({
      target: source.target,
      connectionId: source.connectionId || "",
      serverId: source.serverId || "",
      serverName: source.serverName || "",
      serverOwned: source.serverOwned ?? null,
      availableEpisodes: source.episodes?.length || 0,
      error: source.error,
    })),
  };
}

async function mediaFromTmdbStatusRequest(mediaType, mediaId) {
  const type = mediaType === "movie" ? "movie" : "series";
  let details = {};
  try {
    details = await getTmdbDetails({ mediaType: mediaType === "movie" ? "movie" : "tv", tmdbId: mediaId });
  } catch {
    details = {};
  }
  const externalIds = details.external_ids || {};
  return {
    type,
    title: details.title || details.name || "",
    ids: {
      imdb: details.imdb_id || externalIds.imdb_id || undefined,
      tmdb: String(mediaId),
      tvdb: externalIds.tvdb_id ? String(externalIds.tvdb_id) : undefined,
    },
    details,
  };
}

export async function mediaFromAppLinksRequest(req) {
  const requestedMediaType = String(req.query.mediaType || "").trim().toLowerCase();
  const isEpisode = requestedMediaType === "episode";
  const mediaType = requestedMediaType === "tv" || isEpisode ? "tv" : "movie";
  const tmdbId = String(req.query.tmdbId || req.query.mediaId || "").trim();
  const requestedIds = {
    imdb: String(req.query.imdbId || "").trim() || undefined,
    tmdb: tmdbId || undefined,
    tvdb: String(req.query.tvdbId || "").trim() || undefined,
  };
  const requestedTitle = String(req.query.title || "").trim();
  let providerItems = {};
  try {
    const parsedProviderItems = JSON.parse(String(req.query.providerItems || "{}"));
    if (parsedProviderItems && typeof parsedProviderItems === "object" && !Array.isArray(parsedProviderItems)) {
      providerItems = parsedProviderItems;
    }
  } catch {
    providerItems = {};
  }
  const season = Number.parseInt(String(req.query.season || "").trim(), 10);
  const episode = Number.parseInt(String(req.query.episode || "").trim(), 10);
  const episodeCoordinates = isEpisode && Number.isInteger(season) && season >= 0 && Number.isInteger(episode) && episode > 0
    ? { season, episode }
    : {};

  let media = {
    type: isEpisode ? "episode" : mediaType === "tv" ? "series" : "movie",
    title: requestedTitle,
    ids: requestedIds,
    provider_items: providerItems,
    ...episodeCoordinates,
  };

  if (tmdbId) {
    const tmdbMedia = await mediaFromTmdbStatusRequest(mediaType, tmdbId);
    media = {
      ...tmdbMedia,
      type: isEpisode ? "episode" : tmdbMedia.type,
      title: requestedTitle || tmdbMedia.title,
      ids: {
        ...tmdbMedia.ids,
        ...Object.fromEntries(Object.entries(requestedIds).filter(([, value]) => value)),
      },
      provider_items: providerItems,
      ...episodeCoordinates,
    };
  }

  return media;
}

export async function plexMachineIdentifier(config = {}) {
  if (!config.baseUrl || !config.token) return "";
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/identity`);
  try {
    const response = await fetchWithTimeout(url, { headers: { Accept: "application/json", "X-Plex-Token": config.token } });
    if (!response.ok) return "";
    const body = await response.json().catch(() => ({}));
    return String(body?.MediaContainer?.machineIdentifier || body?.machineIdentifier || "").trim();
  } catch {
    return "";
  }
}

async function plexWebUrl(config = {}, item = {}) {
  const ratingKey = item?.ratingKey || item?.key;
  if (!config.baseUrl || !ratingKey) return "";
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const key = `/library/metadata/${ratingKey}`;
  const machineId = String(config.serverId || "").trim() || (await plexMachineIdentifier(config));
  const route = machineId
    ? `#!/server/${encodeURIComponent(machineId)}/details?key=${encodeURIComponent(key)}`
    : `#!/details?key=${encodeURIComponent(key)}`;
  return `${baseUrl}/web/index.html${route}`;
}

async function embyServerId(config = {}) {
  if (!config.baseUrl) return "";
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/System/Info/Public`);
  try {
    const response = await fetchWithTimeout(url, {
      headers: {
        Accept: "application/json",
        ...(config.apiKey ? { "X-Emby-Token": config.apiKey } : {}),
      },
    }, 8000);
    if (!response.ok) return "";
    const body = await response.json().catch(() => ({}));
    return String(body?.Id || body?.ServerId || "").trim();
  } catch {
    return "";
  }
}

function embyItemContext(item = {}, media = {}) {
  const type = String(item.Type || item.type || media.type || "").toLowerCase();
  if (type === "series" || type === "episode" || type === "show") return "tvshows";
  if (type === "movie") return "movies";
  return "";
}

async function embyWebUrl(config = {}, item = {}, media = {}) {
  if (!config.baseUrl || !item?.Id) return "";
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/web/index.html`);
  const routeParams = new URLSearchParams({ id: String(item.Id) });
  const serverId = String(config.serverId || "").trim() || (await embyServerId(config));
  const context = embyItemContext(item, media);
  if (serverId) routeParams.set("serverId", serverId);
  if (context) routeParams.set("context", context);
  return `${url.toString()}#!/item?${routeParams.toString()}`;
}

function jellyfinWebUrl(config = {}, item = {}) {
  if (!config.baseUrl || !item?.Id) return "";
  return `${trimTrailingSlash(config.baseUrl)}/web/#/details?id=${encodeURIComponent(item.Id)}`;
}

function siloWebUrl(config = {}, item = {}) {
  const contentId = String(item?.contentId || item?.content_id || item?.id || "").trim();
  if (!config.baseUrl || !contentId) return "";
  return `${trimTrailingSlash(config.baseUrl)}/item/${encodeURIComponent(contentId)}`;
}

// Bundled locally rather than hotlinked from the media server: favicon.ico isn't
// reliably served at that path across Plex/Emby/Jellyfin versions and self-hosted
// TLS setups, which left the "Open in" pills showing text only, with no icon.
function appIconUrl(config = {}, target = "") {
  if (!config.baseUrl) return "";
  if (target === "plex" || target === "emby" || target === "jellyfin" || target === "silo") return `/icons/${target}.svg`;
  return "";
}

export async function lookupAppLink(target, config = {}, media = {}, conn = null) {
  const provider = String(conn?.provider || target || "").toLowerCase();
  const serverConfig = conn || config?.[provider] || {};
  const meta = {
    target: provider,
    connectionId: String(conn?.connectionId || serverConfig.connectionId || `legacy:${provider}`),
    serverId: String(conn?.serverId || serverConfig.serverId || ""),
    serverName: String(conn?.serverName || serverConfig.serverName || ""),
    profileName: String(conn?.profileName || serverConfig.profileName || ""),
    serverOwned: conn?.serverOwned ?? serverConfig.serverOwned ?? null,
    label: providerLabel(provider),
  };

  if (provider === "plex") {
    const item = await findPlexItem(serverConfig, media);
    const url = await plexWebUrl(serverConfig, item);
    return url ? { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  if (provider === "emby") {
    const items = await findEmbyItems(serverConfig, media);
    const url = await embyWebUrl(serverConfig, items?.[0], media);
    return url ? { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  if (provider === "jellyfin") {
    const items = await findJellyfinItems(serverConfig, media);
    const url = jellyfinWebUrl(serverConfig, items?.[0]);
    return url ? { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  if (provider === "silo") {
    const item = await findSiloItem(serverConfig, media);
    const url = siloWebUrl(serverConfig, item);
    return url ? { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  return null;
}

// A stopped media server made every detail page's link lookup wait on it, and
// nothing remembered the failure. Keyed per connectionId so one offline server
// never suppresses another server on the same platform.
const APP_LINK_DOWN_WINDOW_MS = 60_000;
const appLinkProviderDownAt = new Map();

function appLinkConnectionKey(conn = {}) {
  const connId = String(conn.connectionId || `legacy:${conn.provider || ""}`);
  return `${connId}|${trimTrailingSlash(conn.baseUrl || "")}`;
}

function isProviderConnectionFailure(error) {
  return error?.code === "UPSTREAM_TIMEOUT" || error?.code === "UPSTREAM_REQUEST_FAILED";
}

export function __resetAppLinkProviderDown() {
  appLinkProviderDownAt.clear();
}

// `partial` is true when a server was skipped or failed, so the answer may be
// missing links that exist; callers must not treat it as a final result.
export async function fetchConfiguredAppLinks(config = {}, media = {}, requestedTargets = null, { lookup = lookupAppLink, now = Date.now } = {}) {
  const connections = activeMediaConnections(config, requestedTargets);
  let partial = false;
  const jobs = connections.map(async (conn) => {
    const key = appLinkConnectionKey(conn);
    const downAt = appLinkProviderDownAt.get(key);
    if (downAt !== undefined) {
      if (now() - downAt < APP_LINK_DOWN_WINDOW_MS) {
        partial = true;
        return null;
      }
      appLinkProviderDownAt.delete(key);
    }
    try {
      return await lookup(conn.provider, config, media, conn);
    } catch (error) {
      partial = true;
      if (isProviderConnectionFailure(error)) appLinkProviderDownAt.set(key, now());
      console.warn(`App link lookup failed for ${conn.connectionId || conn.provider}: ${error.message || error}`);
    }
    return null;
  });
  const links = (await Promise.all(jobs)).filter(Boolean);
  return { links, partial };
}

const SEERR_MEDIA_STATUS_TTL_MS = 3 * 60 * 1000;
// Per user: Seerr availability depends on the signed-in user's own Seerr settings
// (10 November 2026 audit, step 2).
const seerrMediaStatusCaches = createPerUserState(() => new Map(), { maxEntries: 8 });

function seerrMediaStatusCacheKey(mediaType, mediaId) {
  return `${mediaType}:${mediaId}`;
}

export function invalidateSeerrMediaStatus(mediaType, mediaId) {
  seerrMediaStatusCaches().delete(seerrMediaStatusCacheKey(mediaType, mediaId));
}

export function clearSeerrMediaStatusCache() {
  seerrMediaStatusCaches().clear();
}

// Sweep expired entries on every write so the map can't grow without bound on a
// long-lived instance.
function setSeerrMediaStatusCache(key, entry) {
  const cutoff = Date.now() - SEERR_MEDIA_STATUS_TTL_MS;
  for (const [existingKey, existing] of seerrMediaStatusCaches()) {
    if (Number(existing?.cachedAtMs || 0) < cutoff) seerrMediaStatusCaches().delete(existingKey);
  }
  seerrMediaStatusCaches().set(key, entry);
}

function sourceMetadata(conn) {
  return {
    target: conn.provider,
    connectionId: conn.connectionId,
    serverId: conn.serverId || "",
    serverName: conn.serverName || "",
    serverOwned: conn.serverOwned ?? null,
  };
}

export async function fetchConfiguredAppAvailability(config = {}, media = {}) {
  const connections = activeMediaConnections(config, null, { seerrOnly: true });
  if (!connections.length) {
    return { checked: false, available: false, available4k: false, sources: [] };
  }

  if (media.type === "series" || media.type === "show") {
    const sources = await Promise.all(connections.map(async (conn) => {
      const meta = sourceMetadata(conn);
      try {
        if (conn.provider === "plex") return { ...meta, episodes: await fetchPlexSeriesEpisodes(conn, media) };
        if (conn.provider === "emby") return { ...meta, episodes: await fetchEmbySeriesEpisodes(conn, media) };
        if (conn.provider === "jellyfin") return { ...meta, episodes: await fetchJellyfinSeriesEpisodes(conn, media) };
      } catch (error) {
        return { ...meta, episodes: [], error: error.message || "Lookup failed" };
      }
      return { ...meta, episodes: [] };
    }));
    return summarizeTvAvailability(media.details || {}, sources);
  }

  // Best resolution across a target's matched item(s), same walk TV episodes
  // use - a movie is a single item on Plex but findEmbyItems/findJellyfinItems
  // can return more than one (duplicate library copies), so keep the highest.
  const bestResolution = (items = []) => items.reduce((best, item) => {
    const label = mediaItemResolutionLabel(item);
    return label && (!best || RESOLUTION_RANK[label] > RESOLUTION_RANK[best]) ? label : best;
  }, null);

  const jobs = connections.map(async (conn) => {
    const meta = sourceMetadata(conn);
    try {
      if (conn.provider === "plex") {
        const item = await findPlexItem(conn, media);
        return { ...meta, available: Boolean(item?.ratingKey), available4k: mediaItemLooks4k(item), resolution: item ? mediaItemResolutionLabel(item) : null };
      }
      if (conn.provider === "emby") {
        const items = await findEmbyItems(conn, media);
        return { ...meta, available: items.length > 0, available4k: items.some(mediaItemLooks4k), resolution: bestResolution(items) };
      }
      if (conn.provider === "jellyfin") {
        const items = await findJellyfinItems(conn, media);
        return { ...meta, available: items.length > 0, available4k: items.some(mediaItemLooks4k), resolution: bestResolution(items) };
      }
    } catch (error) {
      return { ...meta, available: false, available4k: false, resolution: null, error: error.message || "Lookup failed" };
    }
    return { ...meta, available: false, available4k: false, resolution: null };
  });

  const sources = await Promise.all(jobs);
  return {
    checked: true,
    available: sources.some((source) => source.available),
    available4k: sources.some((source) => source.available4k),
    // The best resolution found among sources that actually have this movie -
    // an unavailable target's null shouldn't drag this down.
    resolution: sources.filter((source) => source.available).reduce((best, source) => (
      source.resolution && (!best || RESOLUTION_RANK[source.resolution] > RESOLUTION_RANK[best]) ? source.resolution : best
    ), null),
    sources,
  };
}

export async function handleSeerrMediaStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const config = await loadMediaConfig();
  const { baseUrl, apiKey, disabled } = config.seerr || {};

  if (disabled || !baseUrl || !apiKey) {
    return sendJson(res, { ok: false, error: "Seerr is not configured or disabled." }, 503);
  }

  const mediaType = String(req.query.mediaType || "").trim().toLowerCase();
  const mediaId = Number(req.query.mediaId);
  if (!["movie", "tv"].includes(mediaType) || !Number.isInteger(mediaId) || mediaId <= 0) {
    return sendJson(res, { ok: false, error: "Valid mediaType ('movie' or 'tv') and positive integer mediaId are required." }, 400);
  }

  const cacheKey = seerrMediaStatusCacheKey(mediaType, mediaId);
  const cached = seerrMediaStatusCaches().get(cacheKey);
  if (cached && Date.now() - cached.cachedAtMs < SEERR_MEDIA_STATUS_TTL_MS && !req.query.forceRefresh) {
    return sendJson(res, cached.body);
  }

  try {
    assertSafeOutboundUrl(baseUrl, { label: "Seerr baseUrl" });
  } catch (error) {
    return sendJson(res, { ok: false, error: error.message || "Invalid Seerr baseUrl" }, 400);
  }

  const localMedia = await mediaFromTmdbStatusRequest(mediaType, mediaId);
  const configuredAppStatus = await fetchConfiguredAppAvailability(config, localMedia);
  const headers = { "X-Api-Key": apiKey, Accept: "application/json" };
  const paths = [
    `/api/v1/media/${mediaType}/${mediaId}`,
    `/api/v1/${mediaType}/${mediaId}`,
  ];

  try {
    let media = null;
    let lastErrorMsg = "";
    for (const path of paths) {
      try {
        const seerrRes = await fetchWithTimeout(`${baseUrl}${path}`, {
          headers,
        }, 8000);
        if (!seerrRes.ok) {
          const body = await seerrRes.json().catch(() => ({}));
          lastErrorMsg = body?.message || body?.error || `Seerr returned ${seerrRes.status}`;
          continue;
        }
        const body = await seerrRes.json().catch(() => ({}));
        media = body?.mediaInfo || body;
        break;
      } catch (err) {
        lastErrorMsg = err.message || "Connection failed";
        continue;
      }
    }

    if (!media) {
      if (configuredAppStatus.checked) {
        const body = {
          ok: true,
          found: false,
          ...configuredAppStatus,
          available: configuredAppStatus.available,
          available4k: configuredAppStatus.available4k,
          pending: false,
          pending4k: false,
          status: 0,
          status4k: 0,
          availabilitySource: "configured_apps",
          configuredAppStatus,
          seerrError: lastErrorMsg || "Media not found on Seerr",
        };
        setSeerrMediaStatusCache(cacheKey, { cachedAtMs: Date.now(), body });
        return sendJson(res, body);
      }
      return sendJson(res, { ok: false, error: lastErrorMsg || "Media not found on Seerr" }, 502);
    }

    const status = Number(media?.status ?? media?.mediaStatus ?? 0);
    const status4k = Number(media?.status4k ?? media?.mediaStatus4k ?? 0);
    const requested = Boolean(media?.requests?.some?.((request) => !request?.is4k) || media?.request || media?.requested);
    const requested4k = Boolean(media?.requests?.some?.((request) => request?.is4k) || media?.request4k || media?.requested4k);
    const seerrAvailable = Boolean(media?.available || status === 5);
    const seerrAvailable4k = Boolean(media?.available4k || status4k === 5);
    const available = configuredAppStatus.checked ? configuredAppStatus.available : false;
    const available4k = configuredAppStatus.checked ? configuredAppStatus.available4k : false;
    const pending = !available && Boolean(requested || [2, 3, 4].includes(status));
    const pending4k = !available4k && Boolean(requested4k || [2, 3, 4].includes(status4k));

    const body = {
      ok: true,
      found: Boolean(media),
      ...configuredAppStatus,
      available,
      available4k,
      pending,
      pending4k,
      status,
      status4k,
      availabilitySource: configuredAppStatus.checked ? "configured_apps" : "none",
      configuredAppStatus,
      seerrAvailable,
      seerrAvailable4k,
    };
    setSeerrMediaStatusCache(cacheKey, { cachedAtMs: Date.now(), body });
    return sendJson(res, body);
  } catch (err) {
    return sendJson(res, { ok: false, error: err.message || "Connection to Seerr failed" }, 502);
  }
}
