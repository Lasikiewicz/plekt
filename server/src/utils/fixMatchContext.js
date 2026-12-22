import { showTitleFrom } from "./dataRepo.js";
import { loadMediaConfig } from "./configStore.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { nativeProviderItemIds } from "./providerItemIds.js";
import { fetchWithTimeout } from "./outbound.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";

function clean(value) {
  return String(value ?? "").trim();
}

function yearFrom(...values) {
  for (const value of values) {
    const match = clean(value).match(/\b(19\d{2}|20\d{2})\b/);
    if (match) return match[1];
  }
  return "";
}

function formatResolution(value = "") {
  const raw = clean(value).toLowerCase();
  if (!raw) return "";
  if (raw === "4k" || raw === "2160" || raw === "2160p") return "4K";
  if (/^\d{3,4}$/.test(raw)) return `${raw}p`;
  return raw.toUpperCase();
}

function plexCandidateRatingKey(record = {}, conn = {}) {
  const native = nativeProviderItemIds(record, "plex", {
    connectionId: conn?.connectionId,
    serverId: conn?.serverId,
  });
  if (native.length) return clean(native[0]);
  const provenance = record?.watch_provenance && typeof record.watch_provenance === "object"
    ? record.watch_provenance
    : {};
  const fromTautulli = clean(provenance.plex_rating_key);
  if (fromTautulli) return fromTautulli;
  const source = clean(record?.source).toLowerCase();
  if (source.startsWith("plex")) {
    return clean(record.provider_item_id || provenance.item_id);
  }
  return "";
}

function embyLikeCandidateItemId(record = {}, provider = "", conn = {}) {
  const native = nativeProviderItemIds(record, provider, {
    connectionId: conn?.connectionId,
    serverId: conn?.serverId,
  });
  if (native.length) return clean(native[0]);
  const provenance = record?.watch_provenance && typeof record.watch_provenance === "object"
    ? record.watch_provenance
    : {};
  if (clean(record?.source).toLowerCase().startsWith(provider)) {
    return clean(record.provider_item_id || provenance.item_id);
  }
  return "";
}

async function lookupPlexLiveContext(record, config) {
  const connections = listEffectiveServerConnections(config, { provider: "plex" });
  const preferredId = clean(record?.source_connection_id);
  const ordered = preferredId
    ? [...connections.filter((c) => clean(c.connectionId) === preferredId), ...connections.filter((c) => clean(c.connectionId) !== preferredId)]
    : connections;
  for (const conn of ordered) {
    if (!conn?.baseUrl || !conn?.token || conn.disabled) continue;
    const ratingKey = plexCandidateRatingKey(record, conn);
    if (!ratingKey) continue;
    const item = await fetchPlexMetadataItem(conn, ratingKey, { lane: "interactive" }).catch(() => null);
    if (!item) continue;
    const mediaPart = Array.isArray(item.Media) ? item.Media[0] : null;
    const filePart = Array.isArray(mediaPart?.Part) ? mediaPart.Part[0] : null;
    return {
      provider: "plex",
      serverName: clean(conn.name) || "Plex",
      itemId: clean(item.ratingKey || ratingKey),
      year: yearFrom(item.year, item.originallyAvailableAt, item.parentYear, item.grandparentYear),
      library: clean(item.librarySectionTitle),
      filePath: clean(filePart?.file),
      resolution: formatResolution(mediaPart?.videoResolution),
      originalTitle: clean(item.grandparentTitle || item.title),
    };
  }
  return null;
}

async function lookupEmbyLikeLiveContext(record, config, provider) {
  const connections = listEffectiveServerConnections(config, { provider });
  const preferredId = clean(record?.source_connection_id);
  const ordered = preferredId
    ? [...connections.filter((c) => clean(c.connectionId) === preferredId), ...connections.filter((c) => clean(c.connectionId) !== preferredId)]
    : connections;
  for (const conn of ordered) {
    if (!conn?.baseUrl || !conn?.apiKey || !conn?.userId || conn.disabled) continue;
    const itemId = embyLikeCandidateItemId(record, provider, conn);
    if (!itemId) continue;
    const baseUrl = clean(conn.baseUrl).replace(/\/+$/, "");
    const url = new URL(`${baseUrl}/Users/${encodeURIComponent(conn.userId)}/Items/${encodeURIComponent(itemId)}`);
    url.searchParams.set("Fields", "Path,ProductionYear,PremiereDate");
    const headers = provider === "jellyfin"
      ? jellyfinAuthHeaders(conn.apiKey)
      : { "X-Emby-Token": conn.apiKey, Accept: "application/json" };
    const response = await fetchWithTimeout(url.toString(), { headers }, 4000).catch(() => null);
    if (!response?.ok) continue;
    const item = await response.json().catch(() => null);
    if (!item || typeof item !== "object") continue;
    return {
      provider,
      serverName: clean(conn.name) || (provider === "jellyfin" ? "Jellyfin" : "Emby"),
      itemId: clean(item.Id || itemId),
      year: yearFrom(item.ProductionYear, item.PremiereDate),
      library: "",
      filePath: clean(item.Path),
      resolution: "",
      originalTitle: clean(item.SeriesName || item.Name),
    };
  }
  return null;
}

export async function buildFixMatchContext(record, config = null) {
  if (!record || typeof record !== "object") return null;
  const provenance = record.watch_provenance && typeof record.watch_provenance === "object"
    ? record.watch_provenance
    : {};
  const mediaType = clean(record.media_type).toLowerCase() === "episode" ? "episode" : "movie";
  const resolvedConfig = config || await loadMediaConfig().catch(() => ({}));

  let live = null;
  if (resolvedConfig) {
    live = await lookupPlexLiveContext(record, resolvedConfig)
      || await lookupEmbyLikeLiveContext(record, resolvedConfig, "emby")
      || await lookupEmbyLikeLiveContext(record, resolvedConfig, "jellyfin");
  }

  return {
    id: clean(record.id),
    title: clean(record.title),
    showTitle: mediaType === "episode" ? clean(record.show_title || showTitleFrom(record.title)) : "",
    mediaType,
    season: record.season ?? null,
    episode: record.episode ?? null,
    source: clean(record.source),
    watchedAt: clean(record.watched_at),
    sourceTimestamp: clean(provenance.source_timestamp),
    sourceUser: clean(provenance.user),
    itemId: clean(live?.itemId || provenance.plex_rating_key || record.provider_item_id || provenance.item_id),
    year: clean(live?.year || yearFrom(record.title)),
    library: clean(live?.library),
    filePath: clean(live?.filePath),
    resolution: clean(live?.resolution),
    serverName: clean(live?.serverName),
    ids: {
      imdb: clean(record.imdb_id) || undefined,
      tmdb: clean(record.tmdb_id) || undefined,
      tvdb: clean(record.tvdb_id) || undefined,
    },
  };
}
