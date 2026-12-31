import { fetchSiloPaged } from "./siloClient.js";
import { normalizeProviderIds } from "./parsers.js";
import { fetchSiloCatalogItemDetail } from "./siloSyncClient.js";
import { runWithConcurrency } from "./concurrency.js";
import { fetchWithTimeout } from "./outbound.js";
import { createSiloScanPacer } from "./siloScanPacer.js";
import { expandSharedEpisodes } from "./siloSharedEpisodes.js";

const number = (value) => value !== null && value !== undefined && value !== "" && Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const idOf = (item) => String(item?.content_id ?? item?.contentId ?? item?.id ?? "").trim();
// Silo content IDs such as movie-tmdb-1108427 or episode-tvdb-73871-1-1 embed the
// external ID. Used only when the item has no explicit ID fields; local-* IDs
// carry none and stay ID-less (fail closed).
function idsFromContentId(item) {
  const match = /^(?:movie|series|episode)-(imdb|tmdb|tvdb)-([A-Za-z0-9]+)/i.exec(idOf(item));
  return match ? { [match[1].toLowerCase()]: match[2] } : {};
}
const showName = (item) => String(item?.title || item?.name || idOf(item)).slice(0, 120);
const idsOf = (item) => {
  const ids = item?.provider_ids || item?.providerIds || {};
  const values = { imdb: item?.imdb_id || item?.imdbId || ids.imdb || ids.Imdb, tmdb: item?.tmdb_id || item?.tmdbId || ids.tmdb || ids.Tmdb, tvdb: item?.tvdb_id || item?.tvdbId || ids.tvdb || ids.Tvdb };
  const explicit = Object.fromEntries(Object.entries(values).filter(([, value]) => value != null && value !== ""));
  return normalizeProviderIds(Object.keys(explicit).length ? explicit : idsFromContentId(item));
};

function normalizeItem(item, media) {
  const itemId = idOf(item);
  const state = item?.user_state || item?.userState || item?.user_data || item?.userData || {};
  const played = state.played ?? item?.played;
  if (!itemId || typeof played !== "boolean") throw new Error("Silo item is missing an explicit watched state or ID");
  const positionMs = number(state.position_ms ?? state.positionMs);
  const updatedAt = state.progress_updated_at ?? state.progressUpdatedAt;
  const timestamp = updatedAt ? Date.parse(updatedAt) : NaN;
  const lastPlayed = Date.parse(state.last_played_at ?? state.lastPlayedAt ?? "");
  // Item details list the copies as `versions`, season episode lists as `files`.
  const copies = (Array.isArray(item?.versions) ? item.versions : Array.isArray(item?.files) ? item.files : []).map((v) => String(v?.file_id ?? v?.fileId ?? "")).filter(Boolean);
  return { itemId, media, played, copies: copies.length ? copies : [itemId], lastPlayedAt: Number.isFinite(lastPlayed) ? lastPlayed : null, releaseDate: item.release_date || item.releaseDate || item.premiere_date || item.air_date || null, ...(positionMs !== null && Number.isFinite(timestamp) ? { progress: { positionMs, updatedAt: timestamp } } : {}) };
}

// Silo exposes per-library catalogs and per-series seasons/episodes rather
// than separate watched and unwatched feeds. Scan each path to exhaustion once
// and split that single result so the two halves describe the same snapshot.
// The season episode list carries a played flag only for episodes the profile has
// played or started. An unflagged episode is unwatched only when the season's own
// watched and unplayed counts account for every listed episode (seasonListIsProven);
// otherwise it is read from /api/v2/catalog/items/{content_id} (user_state.played),
// the per-item endpoint the sync client uses.
const listedPlayed = (episode) => {
  const played = (episode?.user_state || episode?.userState || episode?.user_data || episode?.userData || {}).played ?? episode?.played;
  return typeof played === "boolean" ? played : null;
};
function seasonListIsProven(season, episodes) {
  const counts = season?.user_data ?? season?.userData;
  const watched = number(counts?.watched_count ?? counts?.watchedCount);
  const unplayed = number(counts?.unplayed_count ?? counts?.unplayedCount);
  return watched !== null && unplayed !== null && watched + unplayed === episodes.length
    && episodes.filter((episode) => listedPlayed(episode) === true).length === watched;
}

export function createSiloReconciliationAdapter({ fetchPaged = fetchSiloPaged, fetchDetail = fetchSiloCatalogItemDetail, fetchProgress, detailConcurrency = 2 } = {}) {
  const scans = new WeakMap();
  async function scan(connection, options) {
    const cfg = connection.config || {};
    const profileId = String(cfg.profileId || cfg.userId || cfg.remoteUserId || "").trim();
    const apiKey = cfg.apiKey || cfg.credential || "";
    if (!profileId || !cfg.baseUrl || !apiKey) throw new Error("Silo connection is missing its profile or credentials");
    const items = [];
    // One pacer per scan: every Silo request below (pages and item details) shares it.
    const pacedFetch = createSiloScanPacer().wrap(options.fetchImpl || fetchWithTimeout);
    let libraryStart = 0;
    let detailProgress = 0;
    const progressCount = (fallback = 0) => Math.max(items.length - libraryStart, detailProgress, fallback);
    // Per-item detail reads are the slow part of a Silo scan: persist each one so a
    // restart replays the stored detail instead of reading the item again.
    const detailOf = async (contentId, libraryId) => {
      const stored = options.resumePage ? await options.resumePage({ libraryId, detail: contentId }) : null;
      let detail = stored;
      if (!stored) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (await options.isCancelled()) throw new Error("Reconciliation inventory cancelled");
          try {
            detail = await fetchDetail({ baseUrl: cfg.baseUrl, apiKey, profileId, contentId, fetchImpl: pacedFetch, timeoutMs: 30_000 });
            if (!detail?.item || detail.notFound) throw new Error("Item could not be read");
            break;
          } catch (error) {
            const transient = ["UPSTREAM_TIMEOUT", "ETIMEDOUT", "ECONNRESET"].includes(error.code)
              || [502, 503, 504].includes(error.status);
            if (!transient || attempt === 2) {
              throw new Error(`Silo library ${libraryId} item ${contentId} (attempt ${attempt}): ${error.message}`, { cause: error });
            }
            options.log?.(`Retrying Silo library ${libraryId} item ${contentId} after ${error.code || error.status}`);
          }
        }
      }
      if (detail?.item && !detail.notFound) detailProgress += 1;
      if (options.onPage && detail?.item && !detail.notFound) await options.onPage({ libraryId, detail: contentId, raw: detail, count: progressCount(detailProgress), replayed: Boolean(stored) });
      return detail;
    };
    const read = async (path, libraryId, query = {}) => {
      if (await options.isCancelled()) throw new Error("Reconciliation inventory cancelled");
      const page = await fetchPaged(cfg.baseUrl, apiKey, { path, profileId, query, isCancelled: options.isCancelled, strictResponse: true, fetchImpl: pacedFetch, onPage: options.onPage ? (p) => options.onPage({ ...p, libraryId, path, count: progressCount(Number(p.count) || 0) }) : undefined,
        resumePage: options.resumePage ? (p) => options.resumePage({ ...p, libraryId, path }) : undefined });
      if (!Array.isArray(page?.items) || page.nextCursor) throw new Error("Silo inventory is incomplete");
      return page.items;
    };
    for (const libraryId of options.libraryIds) {
      const first = items.length;
      libraryStart = first;
      detailProgress = 0;
      const catalog = await read("/api/v2/catalog", libraryId, { library_id: libraryId, limit: 200 });
      for (const item of catalog) {
        const type = String(item?.type ?? item?.kind ?? item?.media_type ?? "").toLowerCase();
        if (type === "movie" || type === "movies") {
          if (await options.isCancelled()) throw new Error("Reconciliation inventory cancelled");
          // Per-copy file IDs only exist on the item detail (versions[].file_id).
          const detail = await detailOf(idOf(item), libraryId);
          if (!detail?.item || detail.notFound) throw new Error("Silo movie versions could not be read");
          items.push(normalizeItem({ ...item, versions: detail.item.versions }, { type: "movie", title: String(item.title || item.name || ""), ids: idsOf(item), idScope: "series" }));
          continue;
        }
        if (!["series", "show", "tv", "tvshow"].includes(type)) throw new Error("Silo catalog contains an unsupported item type");
        const seriesId = idOf(item);
        if (!seriesId) throw new Error("Silo series is missing its ID");
        let seriesWatched = 0;
        const seasons = await read(`/api/v2/catalog/series/${encodeURIComponent(seriesId)}/seasons`, libraryId);
        for (const season of seasons) {
          const seasonNumber = number(season?.season_number ?? season?.seasonNumber ?? season?.number) ?? ((season?.is_specials || season?.isSpecials) ? 0 : null);
          if (seasonNumber === null) throw new Error("Silo season is missing its number");
          const episodes = expandSharedEpisodes(await read(`/api/v2/catalog/series/${encodeURIComponent(seriesId)}/seasons/${seasonNumber}/episodes`, libraryId));
          const details = new Array(episodes.length);
          const proven = seasonListIsProven(season, episodes);
          await runWithConcurrency(episodes, async (episode, index) => {
            if (await options.isCancelled()) throw new Error("Reconciliation inventory cancelled");
            if (listedPlayed(episode) !== null) { details[index] = episode; return; }
            // Without a file list the per-copy IDs still need the item detail.
            if (proven && Array.isArray(episode?.files)) { details[index] = { ...episode, played: false }; return; }
            const detail = await detailOf(idOf(episode), libraryId);
            if (!detail?.item || detail.notFound) throw new Error("Silo episode state could not be read");
            details[index] = { ...episode, user_state: detail.item.user_state ?? detail.item.userState, versions: detail.item.versions };
          }, detailConcurrency);
          const seasonStart = items.length;
          for (const [index, episode] of episodes.entries()) {
            const episodeNumber = number(episode?.episode_number ?? episode?.episodeNumber ?? episode?.episode);
            if (episodeNumber === null) throw new Error("Silo episode is missing its number");
            items.push(normalizeItem(details[index], { type: "episode", title: String(item.title || item.name || ""), season: seasonNumber, episode: episodeNumber, ids: idsOf(item), idScope: "series" }));
          }
          const seasonCounts = season?.user_data ?? season?.userData;
          const seasonWatched = number(seasonCounts?.watched_count ?? seasonCounts?.watchedCount);
          const playedCount = items.slice(seasonStart).filter((entry) => entry.played).length;
          if (seasonWatched !== null) {
            if (seasonWatched !== playedCount) throw new Error(`Silo episode states disagree with the season watched count: ${showName(item)}, season ${seasonNumber} (Silo counts ${seasonWatched} watched, its episodes show ${playedCount})`);
          }
          seriesWatched += playedCount;
        }
        const seriesCounts = item?.user_state ?? item?.userState;
        const expectedSeries = number(seriesCounts?.watched_count ?? seriesCounts?.watchedCount);
        if (expectedSeries !== null && expectedSeries !== seriesWatched) throw new Error(`Silo episode states disagree with the series watched count: ${showName(item)} (Silo counts ${expectedSeries} watched, its episodes show ${seriesWatched})`);
      }
      // Silo v2 can return only a played flag in user_state. The profile feed
      // carries both seconds and the update clock. Never infer a clear from absence.
      if (fetchProgress) {
        if (await options.isCancelled()) throw new Error("Reconciliation inventory cancelled");
        const feed = await fetchProgress({ baseUrl: cfg.baseUrl, apiKey, profileId, libraryId, fetchImpl: pacedFetch });
        if (feed.truncated || !Array.isArray(feed.items)) throw new Error("Silo progress feed is incomplete");
        const scoped = new Map(items.slice(first).map(item => [item.itemId, item]));
        for (const row of feed.items) {
          const item = scoped.get(String(row.media_item_id ?? row.content_id ?? ""));
          if (!item || item.played) continue;
          const positionMs = number(row.position_ms ?? Math.round(Number(row.position_seconds) * 1000));
          const updatedAt = Date.parse(row.progress_updated_at ?? row.updated_at);
          if (positionMs > 0 && updatedAt > (item.progress?.updatedAt ?? 0)) item.progress = { positionMs, updatedAt };
        }
      }
    }
    return items;
  }
  return {
    // A scan only resolves when strict pagination, per-item state and the season/series
    // watched-count cross-checks all passed; any failure rejects instead.
    verifiesCompleteness: true,
    fetchPlayed: async (connection, options) => { const pending = scan(connection, options); scans.set(connection, pending); return (await pending).filter((item) => item.played); },
    fetchUnplayed: async (connection) => { const pending = scans.get(connection); if (!pending) throw new Error("Silo inventory scan not started"); scans.delete(connection); return (await pending).filter((item) => !item.played); },
    normalize: async (item) => ({ itemId: item.itemId, media: item.media, copies: item.copies?.length ? item.copies : [item.itemId], lastPlayedAt: item.lastPlayedAt ?? null, releaseDate: item.releaseDate ?? null, ...(item.progress ? { progress: item.progress } : {}) }),
  };
}
