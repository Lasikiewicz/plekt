import { fetchPlexLibraryItems, fetchPlexMetadataItem, fetchPlexWatchedItems } from "./plexClient.js";
import { fetchEmbyLibraryItems, fetchEmbyWatchedItems } from "./embyClient.js";
import { fetchJellyfinLibraryItems, fetchJellyfinWatchedItems } from "./jellyfinClient.js";
import { normalizeProviderIds, parsePlexGuids } from "./parsers.js";
import { resolveSeriesIds } from "./seriesIdentity.js";
import { createSiloReconciliationAdapter } from "./siloReconciliationInventory.js";
import { fetchAllSiloProgress } from "./siloSyncClient.js";

// Each invocation is connection scoped. The watched/unwatched feeds are both
// paginated by the provider clients; these adapters never infer absence from a
// failed scan. Legacy provider feeds remain marked completeness-unverified.
const MAX_PLEX_METADATA_LOOKUPS = 5000;
const hasIds = (ids) => Object.values(ids || {}).some(Boolean);

export function createReconciliationProviderAdapters({ fetchPlexMetadata = fetchPlexMetadataItem } = {}) {
  const seriesCache = new Map();
  // Read-only, bounded, cached per connection and show/movie ratingKey. A failed
  // or exhausted lookup yields no IDs, so the item stays missing_verified_id.
  const plexMetadataIds = new Map();
  const plexExternalIds = (connection, ratingKey) => {
    const key = `${connection.connectionId}:${ratingKey}`;
    if (!plexMetadataIds.has(key)) {
      plexMetadataIds.set(key, plexMetadataIds.size >= MAX_PLEX_METADATA_LOOKUPS ? Promise.resolve({})
        : Promise.resolve().then(() => fetchPlexMetadata(connection.config, ratingKey)).then((metadata) => parsePlexGuids(metadata || {})).catch(() => ({})));
    }
    return plexMetadataIds.get(key);
  };
  const embyLike = (provider, fetchPlayed, fetchUnplayed) => ({
    verifiesCompleteness: true,
    fetchPlayed: (connection, options) => fetchPlayed(connection.config, { ...options, strict: true }),
    fetchUnplayed: (connection, options) => fetchUnplayed(connection.config, { ...options, strict: true }),
    normalize: async (item, connection) => {
      const episode = item.Type === "Episode";
      let ids = normalizeProviderIds(episode ? (item.SeriesProviderIds || {}) : (item.ProviderIds || {}));
      if (episode && !Object.values(ids).some(Boolean) && item.SeriesId) {
        const key = `${provider}:${connection.connectionId}:${item.SeriesId}`;
        if (!seriesCache.has(key)) seriesCache.set(key, resolveSeriesIds(provider, item.SeriesId, connection.config));
        ids = await seriesCache.get(key) || {};
      }
      const sources = Array.isArray(item.MediaSources) ? item.MediaSources.map((source) => String(source?.Id || "")).filter(Boolean) : [];
      return { itemId: item.Id, copies: sources.length ? sources : [String(item.Id)],
        lastPlayedAt: Date.parse(item.UserData?.LastPlayedDate || "") || null,
        releaseDate: item.PremiereDate || null,
        media: { type: episode ? "episode" : "movie", title: episode ? item.SeriesName : item.Name,
          season: item.ParentIndexNumber, episode: item.IndexNumber, ids, ...(episode ? { idScope: "series" } : {}),
          ...(episode && item.IndexNumberEnd > item.IndexNumber ? { episodeEnd: item.IndexNumberEnd } : {}),
          ...(episode ? { episodeIds: normalizeProviderIds(item.ProviderIds || {}) } : {}) } };
    },
  });
  return {
    plex: {
      verifiesCompleteness: true,
      fetchPlayed: (connection, options) => fetchPlexWatchedItems(connection.config, { ...options, strict: true }),
      fetchUnplayed: (connection, options) => fetchPlexLibraryItems(connection.config, { ...options, strict: true }),
      normalize: async (item, connection) => {
        const episode = item.type === "episode";
        let ids = episode
          ? parsePlexGuids({ guid: item.grandparentGuid || item.grandparentGUID, Guid: item.GrandparentGuid || item.GrandparentGUID || [] })
          : parsePlexGuids(item);
        // Episodes carry only the plex:// show guid; read the show's external
        // Guids from its metadata. Movies without a Guid array get one lookup.
        const lookupKey = episode ? item.grandparentRatingKey : item.ratingKey;
        if (!hasIds(ids) && lookupKey) ids = await plexExternalIds(connection, lookupKey);
        return { itemId: item.ratingKey || item.key,
          copies: Array.isArray(item.Media) && item.Media.length ? item.Media.map((media) => String(media?.id ?? "")).filter(Boolean) : [String(item.ratingKey || item.key)],
          lastPlayedAt: Number(item.lastViewedAt) > 0 ? Number(item.lastViewedAt) * 1000 : null,
          releaseDate: item.originallyAvailableAt || null,
          media: { type: item.type, title: episode ? item.grandparentTitle : item.title,
            season: item.parentIndex, episode: item.index, ids,
            ...(episode ? { idScope: "series", episodeIds: parsePlexGuids(item) } : {}) } };
      },
    },
    emby: embyLike("emby", fetchEmbyWatchedItems, fetchEmbyLibraryItems),
    jellyfin: embyLike("jellyfin", fetchJellyfinWatchedItems, fetchJellyfinLibraryItems),
    silo: createSiloReconciliationAdapter({ fetchProgress: fetchAllSiloProgress }),
  };
}
