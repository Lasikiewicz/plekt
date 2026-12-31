import { requireAdmin, viewsOwnAccount } from "./auth.js";
import { createPerUserState } from "./perUserState.js";
import { sendJson, sendOptions, methodNotAllowed } from "./http.js";
import { fetchWithTimeout } from "./outbound.js";
import { loadMediaConfig } from "./configStore.js";
import { isConnectionSeerrIncluded, listEffectiveServerConnections } from "./connectionConfig.js";
import { findPlexItem } from "./plexClient.js";
import { fetchEveryPlexCopyEpisodes } from "./plexSeriesCopies.js";
import { findEmbyItems, fetchEmbySeriesEpisodes } from "./embyClient.js";
import { findJellyfinItems, fetchJellyfinSeriesEpisodes } from "./jellyfinClient.js";
import { findSiloItem } from "./siloSyncClient.js";
import { getTmdbDetails, getTmdbSeason, getTmdbSeasonEpisodes } from "./tmdbGateway.js";
import { callSeerr, isReportable, readBlockedState, readRequestStates, seasonRequestStates, seerrTakesSpecials } from "./seerrClient.js";
import { isOtherAccount, publicSeerrAccess, readSeerrAccountFor, resolveSeerr, seerrRefusal, visibleSeerrFailure } from "./seerrAccess.js";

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
  // Season 0 is the specials. An item without a season number is not one of them.
  const season = Number(item.parentIndex ?? item.ParentIndexNumber ?? item.SeasonNumber ?? item.seasonNumber ?? item.ParentIndex ?? -1);
  const episode = Number(item.index ?? item.IndexNumber ?? item.EpisodeNumber ?? item.episodeNumber ?? item.Index ?? 0);
  if (!Number.isFinite(season) || !Number.isFinite(episode) || season < 0 || episode <= 0) return null;
  return { season, episode, key: `${season}|${episode}` };
}

const isEnded = (details) => /^(ended|cancell?ed)$/i.test(String(details.status || ""));
const listedSeasons = (details) => (details.seasons || [])
  .map((season) => ({ seasonNumber: Number(season.season_number), total: Math.max(0, Number(season.episode_count || 0)) }))
  .filter((season) => Number.isInteger(season.seasonNumber));
const regularSeasons = (details) => listedSeasons(details).filter((season) => season.seasonNumber > 0);
const specialsOf = (details) => listedSeasons(details).find((season) => season.seasonNumber === 0 && season.total > 0) || null;

/** The episodes of one season, numbered as availability counts them. */
export async function seasonEpisodeList({ tmdbId, tvdbId, seasonNumber }) {
  const lane = "interactive";
  const byTmdb = () => getTmdbSeasonEpisodes({ tmdbId, seasonNumber, lane });
  return tvdbId ? getTmdbSeason({ tmdbId, tvdbId, seasonNumber, lane }).catch(byTmdb) : byTmdb();
}

const datedEpisodes = (answer, today = new Date().toISOString().slice(0, 10)) => (answer?.episodes || []).map((episode) => ({
  number: Number(episode.episode_number),
  aired: Boolean(episode.air_date) && String(episode.air_date).slice(0, 10) <= today,
}));

/**
 * Which episodes have aired: `seasons` maps a season number to its episodes as { number, aired }.
 * A season missing from it has aired in full, and an empty list means nothing has. The show
 * details carry no episode dates, so the newest seasons are read until one with an aired episode
 * turns up; every season before it is out. `known` is false when the dates could not be read.
 */
export async function airedEpisodesBySeason(details = {}, tmdbId = "", { loadSeason = seasonEpisodeList, today = new Date().toISOString().slice(0, 10) } = {}) {
  const seasons = new Map();
  if (isEnded(details)) return { seasons, known: true };
  const newestFirst = regularSeasons(details).sort((a, b) => b.seasonNumber - a.seasonNumber);
  if (String(details.first_air_date || "") > today) {
    for (const { seasonNumber } of newestFirst) seasons.set(seasonNumber, []);
    return { seasons, known: true };
  }
  for (const { seasonNumber } of newestFirst) {
    let answer;
    try {
      answer = await loadSeason({ tmdbId, tvdbId: details.external_ids?.tvdb_id || "", seasonNumber });
    } catch {
      return { seasons, known: false };
    }
    const episodes = datedEpisodes(answer, today);
    seasons.set(seasonNumber, episodes);
    if (episodes.some((episode) => episode.aired)) return { seasons, known: true };
  }
  // Not one dated episode anywhere: the dates are missing, not the episodes.
  return { seasons: new Map(), known: true };
}

function summarizeTvAvailability(details = {}, sources = [], aired = { seasons: new Map(), known: true }, specials = null) {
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
      // Specials do not count for the show, so their resolution does not either.
      if (resolutionLabel && coordinate.season > 0) {
        const existing = resolutionByKey.get(coordinate.key);
        if (!existing || RESOLUTION_RANK[resolutionLabel] > RESOLUTION_RANK[existing]) {
          resolutionByKey.set(coordinate.key, resolutionLabel);
        }
      }
    }
  }

  const summarize = ({ seasonNumber, total }) => {
    const summary = { seasonNumber, total, released: 0, available: 0, available4k: 0 };
    const listed = aired.seasons.get(seasonNumber);
    const numbers = new Set((listed || []).map((episode) => episode.number));
    for (let index = 0; index < (listed?.length || total); index += 1) {
      const position = index + 1;
      const { number, aired: isOut } = listed?.[index] || { number: position, aired: !listed };
      // Some shows count on across seasons, so season 2 starts at 13. A server may still start it at 1.
      const keys = [number, ...(numbers.has(position) ? [] : [position])].map((value) => `${seasonNumber}|${value}`);
      const owned = keys.some((key) => availableKeys.has(key));
      // An episode somebody already has is out, whatever its date says.
      if (!owned && !isOut) continue;
      summary.released += 1;
      if (owned) summary.available += 1;
      if (keys.some((key) => available4kKeys.has(key))) summary.available4k += 1;
    }
    return summary;
  };
  const seasons = regularSeasons(details).map(summarize);

  const sum = (field) => seasons.reduce((count, season) => count + season[field], 0);
  const totalEpisodes = sum("released");
  const availableEpisodes = sum("available");
  const available4kEpisodes = sum("available4k");

  return {
    checked: true,
    available: totalEpisodes > 0 && availableEpisodes >= totalEpisodes,
    partial: availableEpisodes > 0 && availableEpisodes < totalEpisodes,
    available4k: totalEpisodes > 0 && available4kEpisodes >= totalEpisodes,
    partial4k: available4kEpisodes > 0 && available4kEpisodes < totalEpisodes,
    totalEpisodes,
    availableEpisodes,
    available4kEpisodes,
    seasons,
    // Kept apart from the seasons, so nothing about the show counts them.
    ...(specials ? { specials: summarize(specials) } : {}),
    // A problem with a special can be reported to a Seerr that takes no requests for specials too.
    ...([...availableKeys].some((key) => key.startsWith("0|")) ? { ownsSpecials: true } : {}),
    episodeResolutions: Object.fromEntries(resolutionByKey),
    ...(aired.known ? {} : { datesUnknown: true }),
    sources: sources.map(({ episodes, ...source }) => ({ ...source, availableEpisodes: episodes.length })),
  };
}

// A server that did not answer may hold the title, so what the others lack is not known rather
// than missing. The same goes for a title whose details could not be read.
function withUnknownAvailability(result, media = {}) {
  const uncertain = Boolean(media.detailsMissing) || result.sources.some((source) => source.failed);
  return { ...result, unknown: uncertain && !result.available, unknown4k: uncertain && !result.available4k };
}

async function mediaFromTmdbStatusRequest(mediaType, mediaId) {
  const type = mediaType === "movie" ? "movie" : "series";
  let details = {};
  let detailsMissing = false;
  try {
    details = await getTmdbDetails({ mediaType: mediaType === "movie" ? "movie" : "tv", tmdbId: mediaId }) || {};
  } catch {
    detailsMissing = true;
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
    ...(detailsMissing ? { detailsMissing } : {}),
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

async function plexLinks(config = {}, item = {}, type) {
  const ratingKey = item?.ratingKey || item?.key;
  if (!config.baseUrl || !ratingKey) return "";
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const key = `/library/metadata/${ratingKey}`;
  const machineId = String(config.serverId || "").trim() || (await plexMachineIdentifier(config));
  const route = machineId
    ? `#!/server/${encodeURIComponent(machineId)}/details?key=${encodeURIComponent(key)}`
    : `#!/details?key=${encodeURIComponent(key)}`;
  const links = { url: baseUrl + "/web/index.html" + route };
  if (["movie", "series"].includes(type) && /^[a-zA-Z0-9_-]{1,128}$/.test(machineId)
      && /^[0-9]{1,20}$/.test(String(ratingKey)) && !/[?#@]/.test(baseUrl)) {
    const prefix = type === "series" ? "tv/" : "";
    const route = "plex://libraries/" + machineId + "/unmatched/" + prefix + encodeURIComponent(key);
    links.appUrls = { ios: route, android: route };
  }
  return links;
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
    const links = await plexLinks(serverConfig, item, media.type);
    return links ? { ...meta, ...links, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  if (provider === "emby") {
    const items = await findEmbyItems(serverConfig, media);
    const url = await embyWebUrl(serverConfig, items?.[0], media);
    if (!url) return null;
    const link = { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) };
    // The iOS app opens Home for every known item link, so only Android gets one.
    const item = /#!\/item\?id=([0-9]{1,20})&serverId=([a-zA-Z0-9]{1,64})&context=/.exec(url);
    if (item && ["movie", "series"].includes(media.type)) {
      link.appUrls = { android: "emby://items/" + item[2] + "/" + item[1] };
    }
    return link;
  }
  if (provider === "jellyfin") {
    const items = await findJellyfinItems(serverConfig, media);
    const url = jellyfinWebUrl(serverConfig, items?.[0]);
    return url ? { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) } : null;
  }
  if (provider === "silo") {
    const item = await findSiloItem(serverConfig, media);
    const url = siloWebUrl(serverConfig, item);
    if (!url) return null;
    const link = { ...meta, url, iconUrl: appIconUrl(serverConfig, provider) };
    // Silo uses its active server. Never silently choose between sibling connections.
    const id = /\/item\/((?:movie-tmdb|series-tvdb)-[0-9]{1,20})$/.exec(url)?.[1];
    const matchesType = (media.type === "movie" && id?.startsWith("movie-"))
      || (media.type === "series" && id?.startsWith("series-"));
    if (matchesType && !/[?#@]/.test(url)
        && listEffectiveServerConnections(config, { provider: "silo", includeDisabled: true }).length <= 1) {
      link.appUrls = { ios: "silo://item/" + id, android: "silo://item/" + id };
    }
    return link;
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
// Per user, and within that per connection: availability depends on the user's own servers, and request
// states on which Seerr account they are. A changed match or address is a new connection.
let revisionCount = 0;
const nextRevision = () => { revisionCount += 1; return revisionCount; };
const seerrMediaStatusCaches = createPerUserState(() => ({ entries: new Map(), revision: nextRevision() }), { maxEntries: 8 });

// Titles changed through Plekt, for every user at once: they can share one Seerr. An answer that was asked
// for before the change is not used, whether it was stored already or was still on its way.
const changedTitles = new Map();
let changeCount = 0;
// Longer than anything that was found out before a change is kept, or that would count again (utils/seerrNextSeasons.js).
const CHANGE_KEPT_MS = 60 * 60 * 1000;

/** Goes up with each change to a title (`movie:603`) made through Plekt. */
export const seerrTitleChange = (title) => changedTitles.get(title)?.change || 0;

/** Another number once the open account's media servers or Seerr were changed. No two accounts ever share one. */
export const seerrStatusRevision = () => seerrMediaStatusCaches().revision;

export function invalidateSeerrMediaStatus(mediaType, mediaId) {
  const now = Date.now();
  for (const [title, { at }] of changedTitles) if (now - at > CHANGE_KEPT_MS) changedTitles.delete(title);
  changeCount += 1;
  changedTitles.set(`${mediaType}:${mediaId}`, { change: changeCount, at: now });
}

export function clearSeerrMediaStatusCache() {
  const cache = seerrMediaStatusCaches();
  cache.entries.clear();
  cache.revision = nextRevision();
}

// Sweep expired entries on every write so the map can't grow without bound on a
// long-lived instance.
function setSeerrMediaStatusCache(cache, key, entry) {
  const cutoff = Date.now() - SEERR_MEDIA_STATUS_TTL_MS;
  for (const [existingKey, existing] of cache.entries) {
    if (Number(existing?.cachedAtMs || 0) < cutoff) cache.entries.delete(existingKey);
  }
  cache.entries.set(key, entry);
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

// The specials of a show with their dates, for a Seerr that takes requests for them. Without dates they all count as aired.
async function readSpecials(media, takesSpecials) {
  const specials = await takesSpecials === true ? specialsOf(media.details || {}) : null;
  if (!specials || isEnded(media.details)) return { specials, episodes: null };
  const { tmdb: tmdbId = "", tvdb: tvdbId = "" } = media.ids || {};
  return { specials, episodes: await seasonEpisodeList({ tmdbId, tvdbId, seasonNumber: 0 }).then((answer) => datedEpisodes(answer), () => null) };
}

/** `takesSpecials` may be a promise: the servers are asked meanwhile. */
export async function fetchConfiguredAppAvailability(config = {}, media = {}, { takesSpecials = false } = {}) {
  const connections = activeMediaConnections(config, null, { seerrOnly: true });
  if (!connections.length) {
    return { checked: false, available: false, available4k: false, sources: [] };
  }

  // The lookups carry on past some errors and note them in lookupIssues. An empty answer with a
  // failed lookup behind it does not say the title is missing. A Plex copy whose details could not be
  // read leaves a gap also when another copy was found.
  const lookUp = async (conn, find) => {
    const lookup = { ...media, lookupIssues: [], unreadCopies: [] };
    try {
      const found = await find(lookup);
      const empty = Array.isArray(found) ? !found.length : !found?.ratingKey;
      return { found, failed: Boolean(found?.incomplete || lookup.unreadCopies.length) || (empty && lookup.lookupIssues.some((issue) => /failed/.test(issue))) };
    } catch (error) {
      console.warn(`Seerr availability lookup failed for ${conn.connectionId || conn.provider}: ${error.message || error}`);
      return { found: null, failed: true };
    }
  };

  if (media.type === "series" || media.type === "show") {
    const fetchEpisodes = { plex: fetchEveryPlexCopyEpisodes, emby: fetchEmbySeriesEpisodes, jellyfin: fetchJellyfinSeriesEpisodes };
    const [aired, { specials, episodes: listedSpecials }, ...sources] = await Promise.all([
      airedEpisodesBySeason(media.details || {}, media.ids?.tmdb || ""),
      readSpecials(media, takesSpecials),
      ...connections.map(async (conn) => {
        const { found, failed } = await lookUp(conn, (lookup) => fetchEpisodes[conn.provider]?.(conn, lookup) ?? []);
        return { ...sourceMetadata(conn), episodes: found || [], ...(failed ? { failed } : {}) };
      }),
    ]);
    if (listedSpecials?.length) aired.seasons.set(0, listedSpecials);
    return withUnknownAvailability(summarizeTvAvailability(media.details || {}, sources, aired, specials), media);
  }

  // Best resolution across a target's matched item(s), same walk TV episodes
  // use - a movie is a single item on Plex but findEmbyItems/findJellyfinItems
  // can return more than one (duplicate library copies), so keep the highest.
  const bestResolution = (items = []) => items.reduce((best, item) => {
    const label = mediaItemResolutionLabel(item);
    return label && (!best || RESOLUTION_RANK[label] > RESOLUTION_RANK[best]) ? label : best;
  }, null);

  const findItems = {
    plex: findPlexItem,
    emby: findEmbyItems,
    jellyfin: findJellyfinItems,
  };
  const jobs = connections.map(async (conn) => {
    const { found, failed } = await lookUp(conn, (lookup) => findItems[conn.provider]?.(conn, lookup) ?? []);
    const items = Array.isArray(found) ? found : found?.__compoundItems || (found?.ratingKey ? [found] : []);
    return {
      ...sourceMetadata(conn),
      available: items.length > 0,
      available4k: items.some(mediaItemLooks4k),
      resolution: bestResolution(items),
      ...(failed ? { failed } : {}),
    };
  });

  const sources = await Promise.all(jobs);
  return withUnknownAvailability({
    checked: true,
    available: sources.some((source) => source.available),
    available4k: sources.some((source) => source.available4k),
    // The best resolution found among sources that actually have this movie -
    // an unavailable target's null shouldn't drag this down.
    resolution: sources.filter((source) => source.available).reduce((best, source) => (
      source.resolution && (!best || RESOLUTION_RANK[source.resolution] > RESOLUTION_RANK[best]) ? source.resolution : best
    ), null),
    sources,
  }, media);
}

// An answer with a gap in it is asked for again soon, instead of standing for three minutes.
const SEERR_INCOMPLETE_STATUS_TTL_MS = 15 * 1000;

// Both sides are asked at once, and either can fail without hiding the other. `listed` is what Seerr itself says about
// the show, for what is decided on the server.
async function readSeerrMediaStatus(config, access, mediaType, mediaId) {
  const takesSpecials = access.seerr && mediaType === "tv" ? seerrTakesSpecials(access.seerr) : Promise.resolve(false);
  const readAvailability = async () => {
    const media = await mediaFromTmdbStatusRequest(mediaType, mediaId);
    try {
      return { media, availability: await fetchConfiguredAppAvailability(config, media, { takesSpecials }) };
    } catch (error) {
      console.warn(`Seerr availability check failed: ${error.message || error}`);
      return { media, availability: { checked: false, available: false, available4k: false, sources: [], unknown: true, unknown4k: true } };
    }
  };
  const readRequests = async () => {
    if (!access.seerr) return { answer: null, states: readRequestStates(null), blocked: { known: true, standard: false, fourK: false } };
    const who = await readSeerrAccountFor(access);
    const answer = visibleSeerrFailure(access, who.ok ? await callSeerr(access.seerr, mediaType, { actor: access.actor, mediaId }) : who);
    const mediaInfo = answer.ok ? answer.body.mediaInfo : null;
    const canReport = Boolean(who.account?.reportsIssues) && isReportable(mediaInfo, { mediaType, mediaId });
    return { answer, canReport, states: readRequestStates(mediaInfo, who.account), blocked: await readBlockedState(access.seerr, mediaInfo) };
  };
  const [{ media, availability }, { answer, canReport, states: { standard, fourK }, blocked }] = await Promise.all([readAvailability(), readRequests()]);

  const body = {
    ok: true,
    ...availability,
    // Without a usable answer from Seerr, the empty request fields mean "not known". Nobody asked it when the
    // account has no Seerr to use, and `seerrReachable` is then left out.
    ...(answer ? { seerrReachable: answer.ok } : {}),
    ...(!answer || answer.ok ? {} : { seerrCode: answer.code, seerrError: answer.error }),
    requestState: standard.state,
    requestState4k: fourK.state,
    canRetry: standard.canRetry,
    canRetry4k: fourK.canRetry,
    downloading: standard.downloading,
    downloading4k: fourK.downloading,
    blocked: blocked.standard,
    blocked4k: blocked.fourK,
    ...(blocked.known ? {} : { blockedUnknown: true }),
    ...(canReport ? { canReport } : {}),
  };
  if (mediaType === "tv") {
    const unchecked = (season) => ({ ...season, released: season.total, available: 0, available4k: 0 });
    const withStates = (season) => ({ ...season, ...seasonRequestStates({ standard, fourK }, season.seasonNumber) });
    body.seasons = (availability.seasons || regularSeasons(media.details).map(unchecked)).map(withStates);
    // Only a Seerr that takes requests for specials has them here.
    const listed = await takesSpecials === true && !availability.specials ? specialsOf(media.details) : null;
    const specials = availability.specials || (listed && unchecked(listed));
    if (specials) body.specials = withStates(specials);
  }
  const incomplete = await takesSpecials === null || !blocked.known || media.detailsMissing || availability.datesUnknown || body.unknown || availability.sources.some((source) => source.failed);
  const listed = { media, seasons: answer?.ok && Array.isArray(answer.body.seasons) ? answer.body.seasons.map(({ seasonNumber, airDate }) => ({ seasonNumber, airDate })) : [] };
  return { body, incomplete, listed };
}

/** The status of a title through `access`, at most a few minutes old: { body, incomplete, listed }. */
export async function loadSeerrMediaStatus(config, access, mediaType, mediaId, { forceRefresh = false } = {}) {
  const cache = seerrMediaStatusCaches();
  const title = `${mediaType}:${mediaId}`;
  const cacheKey = `${access.connection}:${title}`;
  const change = seerrTitleChange(title);
  const cached = cache.entries.get(cacheKey);
  if (cached && cached.change === change && Date.now() - cached.cachedAtMs < cached.ttlMs && !forceRefresh) return cached.status;
  const { revision } = cache;

  const status = await readSeerrMediaStatus(config, access, mediaType, mediaId);
  // Seerr not answering is never remembered, so the next check asks it again.
  if (status.body.seerrReachable !== false && cache.revision === revision && seerrTitleChange(title) === change) {
    setSeerrMediaStatusCache(cache, cacheKey, {
      cachedAtMs: Date.now(),
      change,
      ttlMs: status.incomplete ? SEERR_INCOMPLETE_STATUS_TTL_MS : SEERR_MEDIA_STATUS_TTL_MS,
      status,
    });
  }
  return status;
}

export async function handleSeerrMediaStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  const config = await loadMediaConfig();
  const access = await resolveSeerr(principal);
  if (isOtherAccount(access, req.query.account)) return sendJson(res, seerrRefusal("stale_page"));

  const mediaType = String(req.query.mediaType || "").trim().toLowerCase();
  const mediaId = Number(req.query.mediaId);
  if (!["movie", "tv"].includes(mediaType) || !Number.isInteger(mediaId) || mediaId <= 0) {
    return sendJson(res, { ok: false, error: "Valid mediaType ('movie' or 'tv') and positive integer mediaId are required." }, 400);
  }

  // Seerr's address goes only to the person whose own view this is, so it stays out of the cache.
  const baseUrl = access.mode === "own" && viewsOwnAccount(principal) ? access.seerr.baseUrl : "";
  const seerrUrl = /^https?:\/\//i.test(baseUrl) ? `${trimTrailingSlash(baseUrl)}/${mediaType}/${mediaId}` : "";
  const send = (body, current = access) => sendJson(res, { ...body, seerr: publicSeerrAccess(current), ...(seerrUrl ? { seerrUrl } : {}) });

  const { body } = await loadSeerrMediaStatus(config, access, mediaType, mediaId, { forceRefresh: Boolean(req.query.forceRefresh) });
  // The match has just turned out to be broken, so this is what the page shows from now on.
  const current = body.seerrCode === "unmatched" ? await resolveSeerr(principal) : access;
  if (current.mode !== access.mode) {
    const { seerrReachable, seerrCode, seerrError, ...rest } = body;
    return send(rest, current);
  }
  return send(body);
}
