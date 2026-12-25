import { cleanString, normalizeKeyPart, canonicalTitleKey, showTitleFrom } from "./mediaRecordIdentity.js";
import { getCanonicalPosterUrl } from "./mediaArtwork.js";
import { LOOP_SLICE_MS, runInSlices, runToEnd, yieldToEventLoop } from "./eventLoop.js";

// Library cards and sync retry groups must agree on which rows represent
// one title. Keep provider aliases and same-title disambiguation together.
export function createLibraryGrouping({
  filterSameEventDuplicateRows, playHistoryEntry, isWatchedAction,
  cachedShowTvdbId, preferredShowTitle,
}) {
  // Collapse a cluster of watch_history rows for one film into a single card:
  // newest watched record as the base, every play date gathered into playHistory,
  // and any missing id/poster backfilled from a sibling row.
  function collapseMovieCluster(clusterRows = []) {
    const viewingRows = filterSameEventDuplicateRows(clusterRows);
    const playHistoryByDate = new Map();
    for (const row of viewingRows) {
      if (row.watched_at && !playHistoryByDate.has(row.watched_at)) {
        playHistoryByDate.set(row.watched_at, playHistoryEntry(row));
      }
    }
    const playHistory = [...playHistoryByDate.values()].sort((a, b) => String(a.watched_at).localeCompare(String(b.watched_at)));
    const newest = viewingRows
      .slice()
      .sort((a, b) => String(a.watched_at || "").localeCompare(String(b.watched_at || "")))
      .pop();
    const base = { ...(newest || clusterRows[0] || {}), playHistory };
    for (const row of clusterRows) {
      if (!base.imdb_id && row.imdb_id) base.imdb_id = row.imdb_id;
      if (!base.tmdb_id && row.tmdb_id) base.tmdb_id = row.tmdb_id;
      if (!base.tvdb_id && row.tvdb_id) base.tvdb_id = row.tvdb_id;
      if (!base.poster_url && row.poster_url) base.poster_url = row.poster_url;
    }
    if (!base.poster_url) {
      base.poster_url = getCanonicalPosterUrl({
        media_type: "movie",
        title: base.title,
        tmdb_id: base.tmdb_id,
        imdb_id: base.imdb_id,
      }) || null;
    }
    return base;
  }

  // Dedupe movies by clustering rows that refer to the same film. Rows are linked
  // (union-find) when they share ANY external id (imdb/tmdb/tvdb) â€” this collapses
  // records that carry different id subsets, e.g. one row with only tmdb and
  // another with imdb+tmdb. Rows with no ids at all (e.g. plex_initial_sync title-
  // only imports) fold into the unique id cluster sharing their canonical title;
  // when two distinct films share a title (remakes), there is no unique target so
  // the id-less row keeps its own cluster rather than guessing.
  function movieGroupKeys(rows = []) {
    const parent = new Map();
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    const union = (a, b) => { parent.set(find(a), find(b)); };
    const ensure = (x) => { if (!parent.has(x)) parent.set(x, x); };
    const idNodesFor = (row) => {
      const nodes = [];
      const imdb = cleanString(row.imdb_id); if (imdb) nodes.push(`imdb:${imdb}`);
      const tmdb = cleanString(row.tmdb_id); if (tmdb) nodes.push(`tmdb:${tmdb}`);
      const tvdb = cleanString(row.tvdb_id); if (tvdb) nodes.push(`tvdb:${tvdb}`);
      return nodes;
    };

    for (const row of rows) {
      const nodes = idNodesFor(row);
      nodes.forEach(ensure);
      for (let i = 1; i < nodes.length; i += 1) union(nodes[0], nodes[i]);
    }

    const titleClusterKeys = new Map();
    for (const row of rows) {
      const nodes = idNodesFor(row);
      if (!nodes.length) continue;
      const clusterKey = find(nodes[0]);
      const titleKey = canonicalTitleKey(row.title);
      if (titleKey) {
        if (!titleClusterKeys.has(titleKey)) titleClusterKeys.set(titleKey, new Set());
        titleClusterKeys.get(titleKey).add(clusterKey);
      }
    }

    const keys = new Map();
    for (const row of rows) {
      const nodes = idNodesFor(row);
      if (nodes.length) {
        keys.set(row, find(nodes[0]));
        continue;
      }
      const titleKey = canonicalTitleKey(row.title);
      const matches = titleClusterKeys.get(titleKey);
      keys.set(row, matches?.size === 1 ? [...matches][0] : `title:${titleKey || "unknown-movie"}`);
    }

    return keys;
  }

  function dedupeMovies(rows = []) {
    const groupKeys = movieGroupKeys(rows);
    const clusters = new Map();
    for (const row of rows) {
      const clusterKey = groupKeys.get(row);
      if (!clusters.has(clusterKey)) clusters.set(clusterKey, []);
      clusters.get(clusterKey).push(row);
    }

    return [...clusters.values()].map(collapseMovieCluster);
  }

  // Rows are linked (union-find) when they share ANY external id (imdb/tmdb/tvdb) -
  // while single-use episode-level provider ids merge into the shared show series.
  // When an established multi-episode show cluster exists, conflicting outlier rows
  // (a single-row Trakt mismatch) and distinct multi-episode reboots keep their own
  // cluster instead of being silently blended.
  function showGroupKeys(rows = []) { return runToEnd(showGroupKeySteps(rows)); }

  function* showGroupKeySteps(rows = []) {
    const parent = new Map();
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    const union = (a, b) => { parent.set(find(a), find(b)); };
    const ensure = (x) => { if (!parent.has(x)) parent.set(x, x); };
    const idNodesFor = (row) => {
      const nodes = [];
      const imdb = cleanString(row.show_imdb_id || row.imdb_id); if (imdb) nodes.push(`imdb:${imdb}`);
      const tmdb = cleanString(row.show_tmdb_id || row.tmdb_id); if (tmdb) nodes.push(`tmdb:${tmdb}`);
      const tvdb = cleanString(row.show_tvdb_id || row.tvdb_id); if (tvdb) nodes.push(`tvdb:${tvdb}`);
      return nodes;
    };

    let seen = 0;
    const sliceEnds = () => ++seen % 256 === 0;
    for (const row of rows) {
      const nodes = idNodesFor(row);
      nodes.forEach(ensure);
      for (let i = 1; i < nodes.length; i += 1) union(nodes[0], nodes[i]);
      if (sliceEnds()) yield;
    }

    const titleRoots = new Map();
    for (const row of rows) {
      const nodes = idNodesFor(row);
      if (!nodes.length) continue;
      const title = showTitleFrom(row.show_title || row.title);
      const titleKey = canonicalTitleKey(title) || normalizeKeyPart(title);
      if (!titleRoots.has(titleKey)) titleRoots.set(titleKey, new Map());
      const counts = titleRoots.get(titleKey);
      const root = find(nodes[0]);
      counts.set(root, (counts.get(root) || 0) + 1);
      if (sliceEnds()) yield;
    }

    // The fold below joins a lone row to its title's cluster (a single mismatched
    // Trakt row), but not one whose TMDB and TVDB ids both disagree and that
    // shares no id, the decision 34 rule: the 2001 Scrubs show's one watch
    // joined the reboot's cluster, took its IMDb id, and the Recently Watched
    // preview merged the two shows' S01E05 watches into one row.
    const rootIds = new Map();
    for (const row of rows) {
      const nodes = idNodesFor(row);
      if (!nodes.length) continue;
      const root = find(nodes[0]);
      if (!rootIds.has(root)) rootIds.set(root, new Set());
      for (const node of nodes) rootIds.get(root).add(node.toLowerCase());
      if (sliceEnds()) yield;
    }
    const rootsConflict = (left, right) => {
      const leftIds = rootIds.get(left) || new Set();
      const rightIds = rootIds.get(right) || new Set();
      if ([...leftIds].some((node) => rightIds.has(node))) return false;
      return ["tmdb:", "tvdb:"].every((prefix) => [...leftIds].some((node) => node.startsWith(prefix))
        && [...rightIds].some((node) => node.startsWith(prefix)));
    };
    for (const [, counts] of titleRoots) {
      const roots = [...counts.keys()];
      const multiEpisodeRoots = roots.filter((r) => (counts.get(r) || 0) >= 2);
      if (multiEpisodeRoots.length <= 1 && roots.length > 1) {
        const target = multiEpisodeRoots[0] || roots[0];
        for (const root of roots) {
          if (root !== target && !rootsConflict(target, root)) union(target, root);
        }
      }
    }

    const titleClusterKeys = new Map();
    for (const row of rows) {
      const nodes = idNodesFor(row);
      if (!nodes.length) continue;
      const title = showTitleFrom(row.show_title || row.title);
      const titleKey = canonicalTitleKey(title) || normalizeKeyPart(title);
      if (!titleClusterKeys.has(titleKey)) titleClusterKeys.set(titleKey, new Set());
      titleClusterKeys.get(titleKey).add(find(nodes[0]));
      if (sliceEnds()) yield;
    }

    const keys = new Map();
    for (const row of rows) {
      if (sliceEnds()) yield;
      const nodes = idNodesFor(row);
      if (nodes.length) {
        keys.set(row, find(nodes[0]));
        continue;
      }
      const title = showTitleFrom(row.show_title || row.title);
      const titleKey = canonicalTitleKey(title) || normalizeKeyPart(title);
      const matches = titleClusterKeys.get(titleKey);
      keys.set(row, matches?.size === 1 ? [...matches][0] : `title:${titleKey || "unknown-show"}`);
    }
    return keys;
  }

  // Deterministic tie-break for callers that need a single show out of
  // groupShowRows's results (queryShowDetail's title-only lookups have no
  // provider id to disambiguate by) - most recently active first, rather than
  // whichever cluster happened to form first.
  function mostRecentShowFirst(shows = []) {
    return [...shows].sort((a, b) => {
      // A cluster with only a handful of watched episodes racing ahead of a far
      // larger, well-established one purely on recency is far more likely to be
      // a stray mismatched import (e.g. Trakt resolving an ambiguous title to
      // an unrelated show for one play) than a genuine distinct show sharing
      // the same title - prefer the substantially larger cluster in that case
      // rather than picking whichever was touched most recently.
      const aCount = Number(a.episode_count || 0);
      const bCount = Number(b.episode_count || 0);
      const larger = Math.max(aCount, bCount);
      const smaller = Math.min(aCount, bCount);
      const substantiallyLarger = larger >= 5 && larger >= smaller * 5;
      if (substantiallyLarger && aCount !== bCount) return bCount - aCount;
      return String(b.latest_watched_at || "").localeCompare(String(a.latest_watched_at || ""));
    });
  }

  function groupShowRows(rows = []) {
    return [...runToEnd(collectShowGroupSteps(rows)).values()].map(finishShowGroup);
  }

  // The same result as groupShowRows, for cache builds that can run in the
  // background. The per-show pass reads and parses cached metadata for every
  // show (about 0.5 s on a real library), so it runs in short slices with the
  // event loop free between them instead of stalling every other request.
  async function groupShowRowsYielding(rows = []) {
    await yieldToEventLoop();
    const groups = [...(await runInSlices(collectShowGroupSteps(rows))).values()];
    await yieldToEventLoop();
    const finished = [];
    let sliceStart = performance.now();
    for (const group of groups) {
      if (performance.now() - sliceStart >= LOOP_SLICE_MS) {
        await yieldToEventLoop();
        sliceStart = performance.now();
      }
      finished.push(finishShowGroup(group));
    }
    return finished;
  }

  function* collectShowGroupSteps(rows = []) {
    const groupKeys = yield* showGroupKeySteps(rows);
    const groups = new Map();
    let collected = 0;
    for (const row of rows) {
      if (++collected % 256 === 0) yield;
      const rawTitle = cleanString(row.show_title || showTitleFrom(row.title));
      const title = showTitleFrom(row.show_title || row.title);
      const key = groupKeys.get(row);
      const group = groups.get(key) || {
        title,
        raw_title: rawTitle,
        episode_count: 0,
        season_count: 0,
        latest_watched_at: "",
        earliest_watched_at: "",
        episodes: [],
        seasons: new Set(),
        representative_episode: null,
        poster_url: null,
        logo_url: null,
        backdrop_url: null,
        tmdb_id: null,
        tvdb_id: null,
        tmdbIdCounts: new Map(),
        imdbIdCounts: new Map(),
        tvdbIdCandidates: new Set(),
        tvdbIdsByTmdb: new Map(),
      };
      group.title = preferredShowTitle(group.title, title);
      group.episodes.push({ ...row, show_title: group.title });
      // Identity/artwork are watched-state agnostic - pull from any row so a
      // fully-unwatched show still has a poster and provider id.
      if (row.poster_url && !group.poster_url) {
        group.poster_url = row.poster_url;
      }
      if (row.logo_url && !group.logo_url) {
        group.logo_url = row.logo_url;
      }
      if (row.backdrop_url && !group.backdrop_url) {
        group.backdrop_url = row.backdrop_url;
      }
      if (row.tmdb_id) {
        const tmdb = String(row.tmdb_id);
        group.tmdbIdCounts.set(tmdb, (group.tmdbIdCounts.get(tmdb) || 0) + 1);
      }
      if (row.imdb_id) {
        const imdb = String(row.imdb_id);
        group.imdbIdCounts.set(imdb, (group.imdbIdCounts.get(imdb) || 0) + 1);
      }
      // Every distinct tvdb_id seen is only a *candidate* show identity here -
      // resolved for real (cachedShowTvdbId) below, since a row's tvdb_id is
      // often an episode-level id, not the show's.
      if (row.tvdb_id) {
        group.tvdbIdCandidates.add(String(row.tvdb_id));
        const tmdbKey = cleanString(row.tmdb_id);
        if (!group.tvdbIdsByTmdb.has(tmdbKey)) group.tvdbIdsByTmdb.set(tmdbKey, new Set());
        group.tvdbIdsByTmdb.get(tmdbKey).add(String(row.tvdb_id));
      }
      // Watched-progress aggregates (count, seasons, recency, representative
      // episode) only consider rows currently marked watched. Marking an
      // episode unwatched inserts a fresh row timestamped now - if that row
      // counted here, the show would look "just watched" (jumping to the top
      // of a Watched Newest sort) and its watched count would be inflated by
      // the very episode that was just removed from it.
      if (isWatchedAction(row)) {
        group.episode_count += 1;
        if (row.season != null) group.seasons.add(row.season);
        if (!group.latest_watched_at || row.watched_at > group.latest_watched_at) group.latest_watched_at = row.watched_at;
        if (!group.earliest_watched_at || row.watched_at < group.earliest_watched_at) group.earliest_watched_at = row.watched_at;
        if (!group.representative_episode || row.watched_at > group.representative_episode.watched_at) {
          group.representative_episode = { ...row, show_title: group.title };
        }
      }
      groups.set(key, group);
    }
    return groups;
  }

  function finishShowGroup(group) {
    const watchedEpisodes = group.episodes.filter(isWatchedAction);
    const totalWatches = watchedEpisodes.reduce((total, episode) => (
      total + (Array.isArray(episode.playHistory) && episode.playHistory.length ? episode.playHistory.length : 1)
    ), 0);
    const rewatchedEpisodeCount = watchedEpisodes.filter((episode) => (
      Array.isArray(episode.playHistory) && episode.playHistory.length > 1
    )).length;
    const topTmdbId = [...group.tmdbIdCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    const topImdbId = [...group.imdbIdCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    // A lone same-title row can be folded into an established cluster (see
    // showGroupKeys). Its tvdb id belongs to its own TMDB show, so taking it
    // gave the group a mixed identity: the 2026 Scrubs reboot's TMDB/IMDb ids
    // plus the 2001 show's TVDB id, which Up Next then matched to both shows.
    // Only rows with no TMDB id or the group's TMDB id may supply the tvdb id.
    const tvdbCandidates = topTmdbId
      ? [...(group.tvdbIdsByTmdb.get(topTmdbId) || []), ...(group.tvdbIdsByTmdb.get("") || [])]
      : [...group.tvdbIdCandidates];
    const topTvdbId = cachedShowTvdbId(...tvdbCandidates) || null;
    const canonicalPosterUrl = getCanonicalPosterUrl({
      media_type: "tv",
      title: group.title,
      tmdb_id: topTmdbId || group.representative_episode?.tmdb_id || "",
      // Keep an unverified candidate available for artwork lookup. The
      // media-artwork resolver only accepts it when a cached TVDB/TMDB record
      // proves it is a series id, so episode-level ids remain harmless.
      tvdb_id: topTvdbId || tvdbCandidates[0] || "",
      imdb_id: topImdbId || group.representative_episode?.imdb_id || "",
    });
    return {
      ...group,
      season_count: group.seasons.size,
      seasons: undefined,
      total_watches: totalWatches,
      rewatched_episode_count: rewatchedEpisodeCount,
      // This is the show-level poster. Episode objects below retain their own
      // poster_url so episode-specific artwork is never replaced by the show
      // override.
      poster_url: canonicalPosterUrl || group.poster_url || group.representative_episode?.poster_url || null,
      show_poster_url: canonicalPosterUrl || null,
      canonical_poster_url: canonicalPosterUrl || null,
      logo_url: group.logo_url || group.representative_episode?.logo_url || null,
      backdrop_url: group.backdrop_url || group.representative_episode?.backdrop_url || null,
      tmdb_id: topTmdbId || group.representative_episode?.tmdb_id || null,
      imdb_id: topImdbId || group.representative_episode?.imdb_id || null,
      tvdb_id: topTvdbId,
      tvdbIdCandidates: undefined,
      tvdbIdsByTmdb: undefined,
      tmdbIdCounts: undefined,
      imdbIdCounts: undefined,
      representative_episode: group.representative_episode ? { ...group.representative_episode, show_title: group.title } : null,
      episodes: group.episodes
        .map((episode) => ({ ...episode, show_title: group.title }))
        .sort((a, b) => Number(a.season || 0) - Number(b.season || 0) || Number(a.episode || 0) - Number(b.episode || 0)),
    };
  }

  function showSummaryIdentityKey(show = {}) {
    const tmdbId = cleanString(show.tmdb_id);
    if (tmdbId) return `tmdb:${tmdbId}`;
    const tvdbId = cleanString(show.tvdb_id);
    if (tvdbId) return `tvdb:${tvdbId}`;
    const imdbId = cleanString(show.imdb_id);
    if (imdbId) return `imdb:${imdbId.toLowerCase()}`;
    return canonicalTitleKey(show.title) || normalizeKeyPart(show.title) || "unknown-show";
  }

  function dedupeShowSummaries(shows = []) {
    const map = new Map();
    for (const show of shows) {
      const key = showSummaryIdentityKey(show);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, show);
        continue;
      }
      const latest = show.latest_watched_at || "";
      const existingLatest = existing.latest_watched_at || "";
      if (latest > existingLatest) {
        map.set(key, {
          ...existing,
          ...show,
          episode_count: Math.max(Number(existing.episode_count || 0), Number(show.episode_count || 0)),
          season_count: Math.max(Number(existing.season_count || 0), Number(show.season_count || 0)),
          total_watches: Math.max(Number(existing.total_watches || 0), Number(show.total_watches || 0)),
          rewatched_episode_count: Math.max(Number(existing.rewatched_episode_count || 0), Number(show.rewatched_episode_count || 0)),
        });
      }
    }
    return [...map.values()];
  }

  return {
    collapseMovieCluster, movieGroupKeys, dedupeMovies,
    showGroupKeys, showGroupKeySteps, groupShowRows, groupShowRowsYielding,
    mostRecentShowFirst, showSummaryIdentityKey, dedupeShowSummaries,
  };
}
