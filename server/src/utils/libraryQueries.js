import { selectAllEpisodesStmt } from "./watchHistoryStatements.js";
import { db, getActiveUserDb } from "../db.js";
import { cleanString, normalizeKeyPart, canonicalTitleKey, showTitleFrom, recognisedTitleKey, namesDifferToChange } from "./mediaRecordIdentity.js";
import { annotateShowNumbering } from "./showSeasonTranslation.js";
import { annotateEpisodeOrder } from "./episodeOrder.js";
import { cachedNextAiringFor, readNextAiringCache } from "./nextAiringCache.js";
import { getCanonicalPosterUrl } from "./mediaArtwork.js";
import { getCachedShowProgress } from "./showProgressCache.js";

export function compactEpisode(row = {}) {
  if (!row?.id) return null;
  return {
    id: row.id,
    title: row.title,
    media_type: row.media_type,
    watched_at: row.watched_at,
    source: row.source,
    imdb_id: row.imdb_id,
    tmdb_id: row.tmdb_id,
    tvdb_id: row.tvdb_id,
    season: row.season,
    episode: row.episode,
    poster_url: row.poster_url,
    sync_action: row.sync_action,
    sync_dispatch_telemetry: row.sync_dispatch_telemetry,
    media_key: row.media_key,
    show_title: row.show_title,
  };
}

// Resolve caches at call time so a shared query never holds one user's data.
export function createLibraryQueries({
  grouping, historyCaches, getCachedHistory, getCachedMovieSummaries, getCachedShows,
  rowToWatch, isPlektTrackedWatchRow, isPlektTrackedEpisodeRow,
  titleContainsSearch, dedupeHistory, dedupeHistoryYielding, cachedShowTmdbId, cachedTmdbShowIdForTvdb,
}) {
  const { collapseMovieCluster, movieGroupKeys, mostRecentShowFirst, groupShowRows, dedupeShowSummaries } = grouping;

  async function queryMovies({ search = "", sort = "title_asc", limit = 100, offset = 0 } = {}) {
    const safeLimit = Math.min(Number(limit) || 100, 5000);
    const safeOffset = Number(offset) || 0;
    const movies = await getCachedMovieSummaries();
    const filtered = movies.filter((row) => titleContainsSearch(row.title, search));
    const sorted = sortRows(filtered, sort);
    return sorted.slice(safeOffset, safeOffset + safeLimit);
  }

  const movieDetailById = Object.fromEntries(["tmdb_id", "imdb_id", "tvdb_id"].map((field) => [field,
    db.prepare(`SELECT * FROM watch_history WHERE media_type = 'movie' AND ${field} = ?`),
  ]));
  const movieDetailByTitle = db.prepare("SELECT * FROM watch_history WHERE media_type = 'movie' AND title_lower = ?");

  function queryMovieDetail({ tmdbId = "", imdbId = "", tvdbId = "", title = "" } = {}) {
    const aliases = [["tmdb_id", tmdbId], ["imdb_id", imdbId], ["tvdb_id", tvdbId]];
    const titles = new Set([title]);
    const found = new Map();
    const searched = new Set();
    for (const [field, value] of aliases) {
      const id = cleanString(value);
      const queryKey = `${field}:${id}`;
      if (!id || searched.has(queryKey)) continue;
      searched.add(queryKey);
      for (const row of movieDetailById[field].all(id)) {
        if (found.has(row.id) || !isPlektTrackedWatchRow(row)) continue;
        found.set(row.id, rowToWatch(row));
        titles.add(row.title);
        for (const sibling of Object.keys(movieDetailById)) {
          if (row[sibling]) aliases.push([sibling, row[sibling]]);
        }
      }
    }
    const identified = new Set(found.keys());
    for (const movieTitle of titles) {
      const titleKey = cleanString(movieTitle).toLowerCase();
      if (!titleKey) continue;
      for (const row of movieDetailByTitle.all(titleKey)) {
        if (!found.has(row.id) && isPlektTrackedWatchRow(row)) found.set(row.id, rowToWatch(row));
      }
    }
    const rows = [...found.values()];
    const groups = movieGroupKeys(rows);
    const anchor = rows.find((row) => tmdbId && String(row.tmdb_id) === String(tmdbId))
      || rows.find((row) => identified.has(row.id))
      || rows.find((row) => String(groups.get(row)).startsWith("title:"));
    return anchor ? collapseMovieCluster(rows.filter((row) => groups.get(row) === groups.get(anchor))) : null;
  }

  async function queryShows({ search = "", sort = "title_asc", limit = 6, offset = 0, hideWatched = false, hideEnded = false } = {}) {
    const safeLimit = Math.min(Number(limit) || 6, 5000);
    const safeOffset = Number(offset) || 0;

    const allShows = await getCachedShows();
    const nextAiringCache = await readNextAiringCache();
    const showsWithNextAiring = allShows.map((show) => {
      const cached = cachedNextAiringFor(nextAiringCache.entries, show.tmdb_id, show.title);
      if (!cached) return show;
      return {
        ...show,
        status: show.status || cached.status || "",
        next_airing_date: cached.nextAiringDate || "",
        next_airing_updated_at: cached.updatedAt || 0,
      };
    });
    const needle = cleanString(search).toLowerCase();
    const filtered = dedupeShowSummaries(showsWithNextAiring).filter((show) => {
      // The TV Shows page is a watched-history library, so a group with no
      // currently watched episodes has nothing to represent in this listing.
      // Keep those rows in getCachedShows/queryShowDetail: that preserves
      // canonical unwatch state and lets an already-open detail page refresh to
      // 0 watched without disappearing mid-action. Excluding them only at this
      // listing boundary also prevents metadata-less 0/? orphan groups from
      // producing title-only links that can resolve to an unrelated series.
      if (Number(show.episode_count || 0) <= 0) return false;
      if (needle && !titleContainsSearch(show.title, needle)) return false;
      if (hideWatched) {
        const isWatched = show.total_episodes > 0 && show.episode_count >= show.total_episodes;
        if (isWatched) return false;
      }
      if (hideEnded) {
        const isEnded = ["Ended", "Canceled"].includes(show.status);
        if (isEnded) return false;
      }
      return true;
    });
    const sorted = sortShowRows(filtered, sort);
    return sorted.slice(safeOffset, safeOffset + safeLimit);
  }

  // Reads and dedupes every tracked episode row. This is the shared prefix of
  // queryShowDetail and does not depend on which show is being asked about, so a
  // caller resolving many shows in one pass can compute it once and hand the same
  // snapshot to each call instead of repeating a full-table read and dedupe per
  // show. groupShowRows copies each row it keeps, so a shared snapshot is never
  // mutated by the calls that consume it.
  function loadTrackedEpisodeRows() {
    return dedupeHistory(selectAllEpisodesStmt.all().map(rowToWatch).filter(isPlektTrackedEpisodeRow));
  }

  // The same rows for background builds, from the shared history cache and in
  // time slices.
  async function loadTrackedEpisodeRowsYielding() {
    const history = await getCachedHistory();
    return dedupeHistoryYielding(history.filter((row) => row.media_type === "episode" && isPlektTrackedEpisodeRow(row)));
  }

  const detailChangeCount = db.prepare("SELECT total_changes() AS changes");

  function detailEpisodeRows() {
    const database = getActiveUserDb();
    // Never publish uncommitted rows, including a read inside a savepoint that
    // later rolls back. SQLite's change counters do not rewind on rollback.
    if (database.inTransaction) return loadTrackedEpisodeRows();
    const caches = historyCaches();
    const previous = caches.detailEpisodes;
    // data_version tracks other connections, total_changes tracks our own.
    // Compare only on the same connection and sample before reading the rows.
    const version = database.pragma("data_version", { simple: true });
    const { changes } = detailChangeCount.get();
    if (previous?.database === database && previous.version === version && previous.changes === changes) {
      return previous.rows;
    }
    const rows = loadTrackedEpisodeRows();
    caches.detailEpisodes = { database, version, changes, rows };
    return rows;
  }

  // Row positions by canonical show title and by each show id, built once per
  // episode-row array. An Up Next build asks queryShowDetail about every show
  // against one shared snapshot, and rescanning all rows per show (about 7,700
  // rows on a real library) cost seconds per build (loose-ends step 1). Keyed by
  // the array, so a snapshot's index lives only as long as the snapshot.
  const episodeRowIndexes = new WeakMap();

  function episodeRowIndex(rows) {
    let index = episodeRowIndexes.get(rows);
    if (index) return index;
    index = { title: new Map(), tmdb: new Map(), tvdb: new Map(), imdb: new Map() };
    const add = (map, key, position) => {
      if (!key) return;
      const positions = map.get(key);
      if (positions) positions.push(position);
      else map.set(key, [position]);
    };
    rows.forEach((row, position) => {
      add(index.title, recognisedTitleKey(showTitleFrom(row.show_title || row.title)), position);
      add(index.tmdb, String(row.show_tmdb_id || row.tmdb_id || ""), position);
      add(index.tvdb, String(row.show_tvdb_id || row.tvdb_id || ""), position);
      add(index.imdb, String(row.show_imdb_id || row.imdb_id || "").toLowerCase(), position);
    });
    episodeRowIndexes.set(rows, index);
    return index;
  }

  async function queryShowDetail({ id = "", title = "", tmdbId = "", tvdbId = "", imdbId = "", episodeRows = null, displayNumbering = false } = {}) {
    const requestedId = cleanString(id);
    const requestedTmdbId = cleanString(tmdbId);
    const requestedTvdbId = cleanString(tvdbId);
    const requestedImdbId = cleanString(imdbId);
    const providerIdFromKey = requestedId.match(/^(tmdb|tvdb|imdb):(.+)$/i);
    const summaries = requestedId || requestedTmdbId || requestedTvdbId || requestedImdbId
      ? await getCachedShows()
      : [];
    const summary = summaries.find((show) => requestedId && String(show.id) === requestedId)
      || summaries.find((show) => (
        (requestedTmdbId && String(show.tmdb_id || "") === requestedTmdbId)
        || (requestedTvdbId && String(show.tvdb_id || "") === requestedTvdbId)
        || (requestedImdbId && String(show.imdb_id || "").toLowerCase() === requestedImdbId.toLowerCase())
        || (providerIdFromKey && String(show[`${providerIdFromKey[1].toLowerCase()}_id`] || "") === providerIdFromKey[2])
      ));
    const selectedTmdbId = requestedTmdbId || (providerIdFromKey?.[1].toLowerCase() === "tmdb" ? providerIdFromKey[2] : "") || cleanString(summary?.tmdb_id);
    const selectedTvdbId = requestedTvdbId || (providerIdFromKey?.[1].toLowerCase() === "tvdb" ? providerIdFromKey[2] : "") || cleanString(summary?.tvdb_id);
    const selectedImdbId = requestedImdbId || (providerIdFromKey?.[1].toLowerCase() === "imdb" ? providerIdFromKey[2] : "") || cleanString(summary?.imdb_id);
    const hasSelectedIdentity = Boolean(selectedTmdbId || selectedTvdbId || selectedImdbId);
    const requestedTitle = cleanString(title);
    let resolvedTitle = requestedTitle || cleanString(summary?.title);
    // Some legacy episode rows have no usable show_title; fall back to the
    // derived title even when the caller supplied a title.
    if (!resolvedTitle && requestedId && !hasSelectedIdentity) resolvedTitle = requestedId.replace(/-/g, " ");

    // A show's own episode rows can carry different exact show_title text over
    // time - Plex/Emby/Jellyfin's own title for a show is rarely year-suffixed
    // even when Plekt's preferred display title is (or a Fix Match rename
    // only touched rows matching whichever text the anchor row happened to
    // have) - an exact show_title_lower match only ever sees whichever single
    // variant matches the query, silently missing the rest of the same show's
    // episodes (and, worse, can resolve a *different* variant to an entirely
    // unrelated show that happens to share that exact text). Normalize both
    // the query and every row's title the same way (showTitleFrom strips the
    // year) and scan by that canonical key instead, so every row for this show
    // is found regardless of which exact text it happens to carry.
    const key = resolvedTitle ? recognisedTitleKey(showTitleFrom(resolvedTitle)) : "";
    // Use the episode-specific filter here. A show whose every
    // episode is currently unwatched (e.g. right after "Mark unwatched" on its
    // last watched episode) still needs to resolve here with its real episode
    // rows (each carrying its own sync_action) - otherwise the show disappears
    // from lookup entirely instead of rendering as 0 watched. Untrusted scan
    // rows stay excluded via isPlektTrackedEpisodeRow.
    // Validate against SQLite directly. The aggregate history version can lag
    // behind a committed manual watch.
    // A row matches on its canonical title or on any selected id, kept in the
    // snapshot's own order.
    const sourceRows = episodeRows || detailEpisodeRows();
    const rowIndex = episodeRowIndex(sourceRows);
    const positions = new Set(key ? rowIndex.title.get(key) : []);
    if (hasSelectedIdentity) {
      for (const [map, id] of [[rowIndex.tmdb, selectedTmdbId], [rowIndex.tvdb, selectedTvdbId], [rowIndex.imdb, selectedImdbId.toLowerCase()]]) {
        for (const position of (id && map.get(id)) || []) positions.add(position);
      }
    }
    const selected = [...positions].sort((a, b) => a - b).map((position) => sourceRows[position]);
    // Keep nested play history and provenance private to the detail response.
    const rows = episodeRows ? selected : structuredClone(selected);
    // A canonical-title match can still span two distinct real shows sharing a
    // title (a reboot/revival) now that groupShowRows splits them by provider
    // id instead of blending them - the most substantial (or, failing that,
    // most recently active) cluster is the more likely match for a lookup with
    // no id to disambiguate by.
    const candidateShows = groupShowRows(rows);
    const matchesSelectedIdentity = (candidate) => (
      (selectedTmdbId && String(candidate.tmdb_id || "") === selectedTmdbId)
      || (selectedTvdbId && String(candidate.tvdb_id || "") === selectedTvdbId)
      || (selectedImdbId && String(candidate.imdb_id || "").toLowerCase() === selectedImdbId.toLowerCase())
    );
    const [show] = hasSelectedIdentity
      ? [candidateShows.find(matchesSelectedIdentity)]
      : mostRecentShowFirst(candidateShows);
    if (show) {
      const showKey = recognisedTitleKey(show.title) || normalizeKeyPart(show.title);
      const rawShowKey = recognisedTitleKey(show.raw_title) || normalizeKeyPart(show.raw_title);
      const cachedProgress = getCachedShowProgress(showKey) || (rawShowKey !== showKey ? getCachedShowProgress(rawShowKey) : null);
      // show.tmdb_id trusted unconditionally - see the matching comment in
      // getCachedShows above.
      // When the caller supplied a TVDB identity, a TMDB id from the old title
      // cluster/progress cache is not authoritative: Fix Match deliberately
      // clears those row ids, but an already-warm cache can still contain the
      // previous same-title series. Prefer the TVDB-keyed metadata alias and do
      // not resurrect an unrelated cached TMDB id when that alias is absent.
      const tvdbCanonicalTmdbId = selectedTvdbId ? cachedTmdbShowIdForTvdb(selectedTvdbId) : "";
      show.tmdb_id = tvdbCanonicalTmdbId
        || (selectedTvdbId ? "" : cleanString(show.tmdb_id) || cachedShowTmdbId(cachedProgress?.tmdb_id, show.representative_episode?.tmdb_id))
        || null;
      show.total_episodes = cachedProgress?.total_episodes || 0;
      const canonicalPosterUrl = getCanonicalPosterUrl({
        media_type: "tv",
        title: show.title,
        tmdb_id: show.tmdb_id || "",
        tvdb_id: show.tvdb_id || "",
        imdb_id: show.imdb_id || "",
      });
      if (canonicalPosterUrl) {
        show.poster_url = canonicalPosterUrl;
        show.show_poster_url = canonicalPosterUrl;
        show.canonical_poster_url = canonicalPosterUrl;
      } else {
        show.show_poster_url = show.show_poster_url || null;
        show.canonical_poster_url = show.canonical_poster_url || null;
      }
      if (displayNumbering) { await annotateShowNumbering(show); await annotateEpisodeOrder(show); }
    }
    return show || null;
  }

  // Return the provider identities already established on this show's stored
  // rows. Fix Match writes its chosen TVDB series id across those rows, making
  // the most frequently stored value the durable local match even when a
  // metadata cache cannot currently translate it.
  async function getKnownShowIdentityForTitle(title = "") {
    const key = canonicalTitleKey(showTitleFrom(title));
    if (!key) return { imdb_id: null, tmdb_id: null, tvdb_id: null };
    const rows = (await getCachedHistory()).filter((row) => (
      row.media_type === "episode"
      && canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === key
      && !namesDifferToChange({ title }, row, true)
    ));
    const mostCommon = (field) => {
      const counts = new Map();
      for (const row of rows) {
        const value = cleanString(row[field]);
        if (value) counts.set(value, (counts.get(value) || 0) + 1);
      }
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    };
    return {
      imdb_id: mostCommon("imdb_id"),
      tmdb_id: mostCommon("tmdb_id"),
      tvdb_id: mostCommon("tvdb_id"),
    };
  }

  function sortRows(rows, sort) {
    return [...rows].sort((a, b) => {
      if (sort === "title_asc") return a.title.localeCompare(b.title) || b.watched_at.localeCompare(a.watched_at);
      if (sort === "title_desc") return b.title.localeCompare(a.title) || b.watched_at.localeCompare(a.watched_at);
      if (sort === "watched_asc") return a.watched_at.localeCompare(b.watched_at) || a.title.localeCompare(b.title);
      return b.watched_at.localeCompare(a.watched_at) || a.title.localeCompare(b.title);
    });
  }

  function sortShowRows(rows, sort) {
    return [...rows].sort((a, b) => {
      if (sort === "next_air_asc") {
        const dateA = a.next_airing_date || "";
        const dateB = b.next_airing_date || "";
        if (dateA && dateB) return dateA.localeCompare(dateB) || a.title.localeCompare(b.title);
        if (dateA) return -1;
        if (dateB) return 1;
        return a.title.localeCompare(b.title) || b.latest_watched_at.localeCompare(a.latest_watched_at);
      }
      if (sort === "title_asc") return a.title.localeCompare(b.title) || b.latest_watched_at.localeCompare(a.latest_watched_at);
      if (sort === "title_desc") return b.title.localeCompare(a.title) || b.latest_watched_at.localeCompare(a.latest_watched_at);
      if (sort === "watched_asc") return a.earliest_watched_at.localeCompare(b.earliest_watched_at) || a.title.localeCompare(b.title);
      return b.latest_watched_at.localeCompare(a.latest_watched_at) || a.title.localeCompare(b.title);
    });
  }

  return {
    queryMovies, queryMovieDetail, queryShows, queryShowDetail,
    loadTrackedEpisodeRows, loadTrackedEpisodeRowsYielding, getKnownShowIdentityForTitle,
  };
}
