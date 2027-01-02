import { createLoopPause } from "./eventLoop.js";
import { selectByIdStmt, selectByMediaKeyStmt, selectEpisodesByShowLowerStmt, selectAllEpisodesStmt } from "./watchHistoryStatements.js";
import { db, transaction, getDataVersion, dataVersionTrigger } from "../db.js";
import { timeCacheRebuildAsync } from "./cacheTelemetry.js";
import { getCanonicalPosterUrl, getCanonicalSeasonPosterUrls } from "./mediaArtwork.js";
import { cleanString, mediaKeyFor, showTitleFrom, recognisedTitleKey, canonicalTitleKey, namesDifferToChange } from "./mediaRecordIdentity.js";
import { trackerImportSource } from "./trackers/registry.js";
import { isTvdbSeasonBackground } from "./tvdbArtwork.js";

const updatePosterStmt = db.prepare("UPDATE watch_history SET poster_url = ?, updated_at = ? WHERE id = ?");
const updateBackdropStmt = db.prepare("UPDATE watch_history SET backdrop_url = ?, updated_at = ? WHERE id = ?");
const clearArtworkStmt = db.prepare("UPDATE watch_history SET poster_url = NULL, logo_url = NULL, backdrop_url = NULL, updated_at = ? WHERE id = ?");
const countMissingPosterStmt = db.prepare("SELECT COUNT(*) AS c FROM watch_history WHERE source = ? AND (poster_url IS NULL OR poster_url = '')");
const listMissingPosterStmt = db.prepare("SELECT * FROM watch_history WHERE source = ? AND (poster_url IS NULL OR poster_url = '') LIMIT ?");
const deletePosterByMediaKeyStmt = db.prepare("DELETE FROM poster_cache WHERE media_key = ?");

export async function deletePosterCacheByMediaKey(mediaKey) {
  if (mediaKey) deletePosterCacheByMediaKeySync(mediaKey);
}

// Match repairs clear the cached poster inside their existing transaction.
export function deletePosterCacheByMediaKeySync(mediaKey) {
  deletePosterByMediaKeyStmt.run(mediaKey);
}

export function createHistoryArtworkRepository({
  historyCaches,
  rowToWatch,
  trackedHistoryWhereSql,
  getStoredHistoryVersion,
  invalidateHistoryDerivedCaches,
  invalidateAfterRowMetaWrite,
  loadArtworkGroups,
}) {
  // Fix Match rematches a record to a new TMDB/TVDB id but leaves any previously
  // stored poster/backdrop URL in place. /api/poster serves a row's stored URL
  // directly when it already points at cached storage, so without clearing it
  // here the old show/movie's artwork would keep being served forever instead
  // of being re-resolved against the new match.
  async function clearWatchArtworkUrls(id) {
    if (!id) return false;
    const oldRow = selectByIdStmt.get(String(id));
    clearArtworkStmt.run(Date.now(), String(id));
    await invalidateAfterRowMetaWrite(id, oldRow, "artwork");
    return true;
  }

  // A movie can have several watch-history rows for the same media key. A
  // rematch changes the identity used by the library query, so leaving artwork
  // on a sibling row lets the old poster win when the library chooses its
  // representative row.
  async function clearRelatedWatchArtworkUrls(id) {
    if (!id) return false;
    const rows = relatedPosterRows(id);
    if (!rows.length) return false;
    const now = Date.now();
    transaction(() => {
      for (const row of rows) clearArtworkStmt.run(now, String(row.id));
    });
    await invalidateHistoryDerivedCaches("clearRelatedWatchArtworkUrls");
    return true;
  }

  async function updateWatchPosterUrl(id, posterUrl, { invalidate = true } = {}) {
    const cleanUrl = cleanString(posterUrl);
    if (!id || !cleanUrl) return false;
    const row = selectByIdStmt.get(String(id));
    if (!row) return false;
    if ((row.poster_url || "") === cleanUrl) return false;
    updatePosterStmt.run(cleanUrl, Date.now(), String(id));
    // Automatic poster hydration is a cache warm-up, not a watch-history
    // mutation. Let callers that make an intentional artwork change keep the
    // normal derived-cache invalidation, while background poster lookups can
    // persist their result without causing the live-update stream to reload
    // every open library view once per poster.
    if (invalidate) await invalidateAfterRowMetaWrite(id, row, "artwork");
    return true;
  }

  // Returns the sibling watch records that should share a custom poster with `id`:
  // every other play of the same movie, or every episode of the same show. Each
  // entry carries its `id` (for stamping `poster_url`) and `media_key` (which
  // /api/poster reads from the poster cache before falling back to `poster_url`).
  function relatedPosterRows(id) {
    const existing = selectByIdStmt.get(String(id));
    if (!existing) return [];
    let rows;
    if (existing.media_type === "episode") {
      const showLower = existing.show_title_lower || showTitleFrom(existing.title || "").toLowerCase();
      rows = showLower ? selectEpisodesByShowLowerStmt.all(showLower) : [];
      if (!rows.length) {
        const showKey = canonicalTitleKey(existing.show_title || showTitleFrom(existing.title));
        rows = selectAllEpisodesStmt.all().filter((row) => canonicalTitleKey(row.show_title || showTitleFrom(row.title)) === showKey
          && !namesDifferToChange(existing, row, true));
      }
    } else {
      rows = existing.media_key ? selectByMediaKeyStmt.all(existing.media_key) : [existing];
    }
    const seen = new Set();
    const result = [];
    for (const row of rows) {
      if (!row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      result.push({ id: row.id, media_key: row.media_key || mediaKeyFor(row) });
    }
    return result;
  }

  // Bulk-stamp poster URLs (caller invalidates derived caches once afterwards).
  async function setWatchPosterUrls(updates = []) {
    let changed = 0;
    transaction(() => {
      for (const { id, posterUrl } of updates) {
        const url = cleanString(posterUrl);
        if (!id || !url) continue;
        updatePosterStmt.run(url, Date.now(), String(id));
        changed += 1;
      }
    });
    return changed;
  }

  async function setWatchBackdropUrl(id, backdropUrl) {
    const url = cleanString(backdropUrl);
    if (!id || !url) return false;
    const oldRow = selectByIdStmt.get(String(id));
    updateBackdropStmt.run(url, Date.now(), String(id));
    await invalidateAfterRowMetaWrite(id, oldRow, "artwork");
    return true;
  }

  async function countMissingPosterTrackerRows(provider = "trakt") {
    return countMissingPosterStmt.get(trackerImportSource(provider)).c || 0;
  }

  async function listMissingPosterTrackerRows(limit = 50, provider = "trakt") {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return listMissingPosterStmt.all(trackerImportSource(provider), safeLimit).map(rowToWatch);
  }

  async function stampWatchPoster(id, posterUrl) {
    if (!id) return;
    updatePosterStmt.run(String(posterUrl || ""), Date.now(), String(id));
  }

  // Which show each episode row belongs to, and the shows themselves without
  // their episode rows. The TV Shows list is built from the same groups
  // (getCachedShows), so one grouping of the library serves both.
  async function buildShowIndex(version, rows) {
    const groups = await loadArtworkGroups(rows);
    const byId = new Map();
    const byMediaKey = new Map();
    const byCoordinate = new Map();
    const firstIdByGroup = new Map();
    const pause = createLoopPause();
    for (const group of groups) {
      await pause();
      firstIdByGroup.set(group, group.episodes?.[0]?.id);
      for (const episode of group.episodes || []) {
        if (episode.id != null) byId.set(String(episode.id), group);
        if (episode.media_key) byMediaKey.set(String(episode.media_key), group);
        const titleKey = recognisedTitleKey(group.title || episode.show_title || showTitleFrom(episode.title));
        if (!titleKey || episode.season == null || episode.episode == null) continue;
        const coordinateKey = `${titleKey}|${episode.season}|${episode.episode}`;
        const existing = byCoordinate.get(coordinateKey);
        if (!existing) byCoordinate.set(coordinateKey, group);
        else if (existing !== group) byCoordinate.set(coordinateKey, null);
      }
      // The rows are only needed to fill the maps; keeping them would hold
      // a second copy of the library in memory.
      group.episodes = null;
    }
    return { version, groups, byId, byMediaKey, byCoordinate, firstIdByGroup };
  }

  async function getCachedShowIndex() {
    const caches = historyCaches();
    while (true) {
      const version = getDataVersion();
      if (caches.historyArtworkCache.version === version) return caches.historyArtworkCache;

      let pending = caches.historyArtworkBuilds.get(version);
      if (!pending) {
        pending = timeCacheRebuildAsync("historyArtwork", version, dataVersionTrigger(version), () => buildShowIndex(version));
        caches.historyArtworkBuilds.set(version, pending);
      }

      try {
        const index = await pending;
        // A write can land while the grouping work is yielding. Do not retain or
        // return an index built against an older generation.
        if (getDataVersion() === version) {
          caches.historyArtworkCache = index;
          return index;
        }
      } finally {
        if (caches.historyArtworkBuilds.get(version) === pending) caches.historyArtworkBuilds.delete(version);
      }
    }
  }

  // History endpoints return episode rows rather than the grouped show objects
  // used by the TV library. Attach the shared show artwork as a separate field
  // so history cards can fall back to it without replacing an explicit episode
  // still stored in poster_url. Matching by id/media key first keeps same-title
  // reboots separate; the coordinate fallback covers duplicate watch rows that
  // were deliberately left un-deduped for the History page.
  async function queryHistoryArtwork(ids) {
    const version = getStoredHistoryVersion();
    // The + keeps SQLite on the ids: it can choose the media type index instead and read every episode.
    const rows = db.prepare(`SELECT * FROM watch_history WHERE id IN (${ids.map(() => "?").join(", ")}) AND +media_type = 'episode' AND ${trackedHistoryWhereSql()}`)
      .all(...ids).map(rowToWatch);
    const enriched = await enrichHistoryRowsWithShowArtwork(rows);
    if (getStoredHistoryVersion() !== version) return { restart: true };
    const historyArtwork = enriched.map(({ id, season_poster_url, show_poster_url, show_imdb_id, show_tmdb_id, show_tvdb_id }) => (
      { id, season_poster_url, show_poster_url, show_imdb_id, show_tmdb_id, show_tvdb_id }
    ));
    return { historyArtwork, version };
  }

  async function enrichHistoryRowsWithShowArtwork(rows = [], { includeEpisodes = true, includeSeasonPosters = true, showIndex = null } = {}) {
    const input = Array.isArray(rows) ? rows : [];
    const movieEnriched = input.map((row) => {
      if (row?.media_type === "movie" && !row.poster_url) {
        const canonicalPoster = getCanonicalPosterUrl({
          media_type: "movie",
          title: row.title,
          tmdb_id: row.tmdb_id,
          imdb_id: row.imdb_id,
        });
        return canonicalPoster ? { ...row, poster_url: canonicalPoster } : row;
      }
      return row;
    });
    const episodeRows = movieEnriched.filter((row) => row?.media_type === "episode");
    if (!includeEpisodes || !episodeRows.length) return movieEnriched;

    const { byId, byMediaKey, byCoordinate } = showIndex || await getCachedShowIndex();
    const seasonPostersByGroup = new Map();

    const withArtwork = (row) => {
      if (row?.media_type !== "episode") return row;
      const titleKey = recognisedTitleKey(row.show_title || showTitleFrom(row.title));
      const coordinateKey = titleKey && row.season != null && row.episode != null
        ? `${titleKey}|${row.season}|${row.episode}`
        : "";
      const group = byId.get(String(row.id || ""))
        || (row.media_key ? byMediaKey.get(String(row.media_key)) : null)
        || (coordinateKey ? byCoordinate.get(coordinateKey) : null);
      if (!group) return row;
      const showPosterUrl = group.show_poster_url || group.poster_url || null;
      let seasonPosterUrl = row.season_poster_url || null;
      if (includeSeasonPosters && !seasonPosterUrl && row.season != null) {
        let seasonPosters = seasonPostersByGroup.get(group);
        if (!seasonPosters) {
          seasonPosters = getCanonicalSeasonPosterUrls({
            media_type: "tv",
            title: group.title,
            tmdb_id: group.tmdb_id,
            tvdb_id: group.tvdb_id,
            imdb_id: group.imdb_id,
          });
          seasonPostersByGroup.set(group, seasonPosters);
        }
        seasonPosterUrl = seasonPosters.get(Number(row.season)) || null;
      }
      return {
        ...row,
        // Older rows may have stored a landscape season background as their poster.
        ...(isTvdbSeasonBackground(row.poster_url) ? { poster_url: showPosterUrl } : {}),
        season_poster_url: seasonPosterUrl,
        show_poster_url: row.show_poster_url || showPosterUrl,
        show_imdb_id: row.show_imdb_id || group.imdb_id || null,
        show_tmdb_id: row.show_tmdb_id || group.tmdb_id || null,
        show_tvdb_id: row.show_tvdb_id || group.tvdb_id || null,
      };
    };
    const pause = createLoopPause();
    const enriched = [];
    for (const row of movieEnriched) {
      if (enriched.length % 256 === 255) await pause();
      enriched.push(withArtwork(row));
    }
    return enriched;
  }

  return {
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
    getCachedShowIndex,
    buildShowIndex,
    enrichHistoryRowsWithShowArtwork,
  };
}
