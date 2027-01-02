import { db, dataVersionTrigger, getDataVersion } from "../db.js";
import { recordCacheRebuild } from "./cacheTelemetry.js";
import { isCompanionSource } from "./companion/sources.js";
import { batches, createLoopPause, runInSlices } from "./eventLoop.js";
import { getCanonicalPosterUrl } from "./mediaArtwork.js";
import { cleanString, showTitleFrom, recognisedTitleKey } from "./mediaRecordIdentity.js";
import { getTmdbRuntimeMap } from "./sharedMetadataStore.js";
import { changedStatsShowBucket, isClosedStatsShowBucket, partitionStatsEpisodes, statsArtworkOwners } from "./watchStatsEpisodeChanges.js";

// Stats grouping only. Twin of normalizePlatformSource in public/modules/utils.js.
export function normalizePlatformSource(value) {
  const source = cleanString(value).toLowerCase();
  if (!source || source.startsWith("plex")) return "plex";
  if (source.startsWith("emby")) return "emby";
  if (source.startsWith("jellyfin")) return "jellyfin";
  if (source.startsWith("silo")) return "silo";
  if (isCompanionSource(source)) return "companion";
  if (source.startsWith("netflix")) return "netflix";
  if (/^prime_?video/.test(source)) return "primevideo";
  if (source.startsWith("trakt") || source === "scheduled_trakt_reconciliation") return "trakt";
  if (source.startsWith("simkl")) return "simkl";
  if (source.startsWith("tautulli")) return "tautulli";
  if (source.startsWith("seerr")) return "seerr";
  if (source.startsWith("plektvr")) return "plektvr";
  if (/^(demo|local|manual|force_sync|media_force_sync|full_sync_wizard|restore|rewatch|plembfin|plekt(?!vr))/.test(source)) return "plembfin";
  return "other";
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
  return row._statsMovieKey || row.imdb_id || row.tmdb_id || row.tvdb_id || recognisedTitleKey(row.title) || row.title || "unknown-movie";
}

function statsShowKey(row = {}) {
  return row._statsShowKey || recognisedTitleKey(row.show_title || showTitleFrom(row.title)) || "unknown-show";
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

const selectServerLabels = db.prepare("SELECT id, provider, server_id, server_name FROM media_connections");
function resolveServerLabelMap() {
  const byConnId = new Map();
  const byServerKey = new Map();
  for (const row of selectServerLabels.iterate()) {
    const name = cleanString(row.server_name);
    if (row.id && name) byConnId.set(String(row.id), name);
    if (row.provider && row.server_id && name) byServerKey.set(`${row.provider}:${row.server_id}`, name);
  }
  return { byConnId, byServerKey, runtimeByTmdb: getTmdbRuntimeMap() };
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
  if (row.watched_at && (!period.firstPlay || row.watched_at < period.firstPlay.latestWatch)) {
    period.firstPlay = compactStatsMedia(row, {
      key: row.media_type === "movie" ? `movie:${statsMovieKey(row)}` : `show:${statsShowKey(row)}`,
      type: row.media_type === "movie" ? "movie" : "episode",
      title: row.media_type === "movie" ? row.title || "Unknown movie" : row.show_title || showTitleFrom(row.title),
    });
  }
  if (row.watched_at && (!period.lastPlay || row.watched_at > period.lastPlay.latestWatch)) {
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
function* statsMovieKeySteps(rows = []) {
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

  let seen = 0;
  for (const row of movieRows) {
    if (++seen % 256 === 0) yield;
    const nodes = idNodesFor(row);
    nodes.forEach(ensure);
    for (let index = 1; index < nodes.length; index += 1) union(nodes[0], nodes[index]);
  }

  const titleClusters = new Map();
  for (const row of movieRows) {
    if (++seen % 256 === 0) yield;
    const nodes = idNodesFor(row);
    if (!nodes.length) continue;
    const clusterKey = find(nodes[0]);
    const titleKey = recognisedTitleKey(row.title);
    if (!titleClusters.has(titleKey)) titleClusters.set(titleKey, new Set());
    titleClusters.get(titleKey).add(clusterKey);
  }

  const keys = new Map();
  for (const row of movieRows) {
    if (++seen % 256 === 0) yield;
    const nodes = idNodesFor(row);
    if (nodes.length) {
      keys.set(row, find(nodes[0]));
      continue;
    }
    const titleKey = recognisedTitleKey(row.title);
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

async function aggregateReference(rows, statsMovieKeys, statsShowKeys, serverLabels) {
  const movieKeys = new Set();
  let episodes = 0;
  const bySource = new Map();
  const byServer = new Map();
  const byShow = new Map();
  const byMonth = new Map();
  const byYear = new Map();
  const statsMonthPeriods = new Map();
  const allPeriod = createStatsPeriod("all", "All time");
  const pause = createLoopPause();
  let counted = 0;

  for (const sourceRow of rows) {
    if (++counted % 256 === 0) await pause();
    const row = sourceRow.media_type === "movie"
      ? { ...sourceRow, _statsMovieKey: statsMovieKeys.get(sourceRow) }
      : { ...sourceRow, _statsShowKey: statsShowKeys.get(sourceRow) };
    const source = normalizePlatformSource(row.source);
    bySource.set(source, (bySource.get(source) || 0) + 1);
    bumpServerBreakdown(byServer, row, serverLabels);
    addRowToStatsPeriod(allPeriod, row, serverLabels);
    if (row.media_type === "movie") {
      movieKeys.add(row.imdb_id || row.tmdb_id || row.tvdb_id || row.title);
    } else if (row.media_type === "episode") {
      episodes += 1;
      const show = statsShowKey(row);
      byShow.set(show, { title: row.show_title || showTitleFrom(row.title), count: (byShow.get(show)?.count || 0) + 1 });
    }
    // A watch with no known date counts in totals but belongs to no month or year.
    const month = String(row.watched_at || "").slice(0, 7);
    if (!month) continue;
    const year = month.slice(0, 4);
    byMonth.set(month, (byMonth.get(month) || 0) + 1);
    if (!byYear.has(year)) byYear.set(year, createStatsPeriod(year, year));
    addRowToStatsPeriod(byYear.get(year), row, serverLabels);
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
    firstWatch: rows.findLast((row) => row.watched_at)?.watched_at || null,
    lastWatch: rows.find((row) => row.watched_at)?.watched_at || null,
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
  return stats;
}

// Keep at most one projection per resident user's history cache. A larger or
// unfamiliar history can always use the full reference without retaining it twice.
const MAX_PROJECTED_ROWS = 150_000;
const MAX_STATS_RETRIES = 3;

function sameMap(left, right) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) if (right.get(key) !== value) return false;
  return true;
}

function sameLabels(left, right) {
  return left.runtimeByTmdb === right.runtimeByTmdb
    && sameMap(left.byConnId, right.byConnId) && sameMap(left.byServerKey, right.byServerKey);
}

// Most plays repeat the same titles, months and source settings. Keep one
// immutable descriptor for each combination encountered in a projection pass.
function projectionDictionary() {
  return { displays: new Map(), periods: new Map(), servers: new Map() };
}

function projectWatch(raw, row, groupKey, labels, dictionary, previous) {
  const oldDisplay = previous?.display;
  if (previous?.raw === raw && oldDisplay.groupKey === groupKey
      && previous.posterUrl === row.poster_url && oldDisplay.showPosterUrl === row.show_poster_url
      && oldDisplay.showTmdbId === row.show_tmdb_id && oldDisplay.showTvdbId === row.show_tvdb_id
      && oldDisplay.showImdbId === row.show_imdb_id) return previous;

  const movie = row.media_type === "movie";
  const title = movie ? row.title || "Unknown movie" : row.show_title || showTitleFrom(row.title);
  const displayKey = JSON.stringify([movie, groupKey, title, row.show_poster_url, row.show_tmdb_id, row.show_tvdb_id, row.show_imdb_id]);
  let display = dictionary.displays.get(displayKey);
  if (!display) {
    display = { movie, groupKey, title, mediaKey: `${movie ? "movie" : "show"}:${groupKey}`,
      showPosterUrl: row.show_poster_url, showTmdbId: row.show_tmdb_id, showTvdbId: row.show_tvdb_id, showImdbId: row.show_imdb_id };
    dictionary.displays.set(displayKey, display);
  }
  const month = String(row.watched_at || "").slice(0, 7);
  let period = dictionary.periods.get(month);
  if (!period) {
    period = { month, year: month.slice(0, 4) };
    dictionary.periods.set(month, period);
  }
  const provider = normalizePlatformSource(row.source);
  const connectionId = cleanString(row.source_connection_id);
  const serverId = cleanString(row.source_server_id);
  const serverIdentity = JSON.stringify([provider, connectionId, serverId]);
  let server = dictionary.servers.get(serverIdentity);
  if (!server) {
    const providerLabel = provider.charAt(0).toUpperCase() + provider.slice(1);
    const serverName = (connectionId && labels.byConnId.get(connectionId))
      || (serverId && labels.byServerKey.get(`${provider}:${serverId}`)) || providerLabel;
    const serverKey = connectionId ? `conn:${connectionId}` : serverId ? `server:${provider}:${serverId}` : `provider:${provider}`;
    server = { provider, providerLabel, connectionId, serverId, serverName, serverKey };
    dictionary.servers.set(serverIdentity, server);
  }
  return { raw, display, period, server, posterUrl: row.poster_url, runtime: rowRuntimeMinutes(row, labels) };
}

function projectedMedia(entry, title = entry.display.title) {
  const { raw, posterUrl } = entry;
  const { movie, mediaKey, showPosterUrl, showTmdbId, showTvdbId } = entry.display;
  return {
    id: raw.id,
    key: mediaKey,
    type: movie ? "movie" : "episode",
    title,
    poster_url: (movie ? posterUrl : showPosterUrl || posterUrl) || null,
    show_poster_url: movie ? null : showPosterUrl || null,
    media_key: raw.media_key || null,
    imdb_id: raw.imdb_id || null,
    tmdb_id: raw.tmdb_id || null,
    tvdb_id: raw.tvdb_id || null,
    show_tmdb_id: movie ? null : showTmdbId || null,
    show_tvdb_id: movie ? null : showTvdbId || null,
    latestWatch: raw.watched_at || null,
  };
}

function addProjectionToPeriod(period, entry) {
  period.total += 1;
  const watchedAt = entry.raw.watched_at;
  if (watchedAt && (!period.firstPlay || watchedAt < period.firstPlay.latestWatch)) period.firstPlay = projectedMedia(entry);
  if (watchedAt && (!period.lastPlay || watchedAt > period.lastPlay.latestWatch)) period.lastPlay = projectedMedia(entry);

  const { provider, providerLabel, connectionId, serverId, serverName, serverKey } = entry.server;
  const { runtime } = entry;
  period.sourceMap.set(provider, (period.sourceMap.get(provider) || 0) + 1);
  const server = period.serverMap.get(serverKey);
  if (server) {
    server.count += 1;
    server.runtimeMinutes += runtime;
    if (!server.serverId && serverId) server.serverId = serverId;
    if ((!server.serverName || server.serverName === providerLabel) && serverName !== providerLabel) server.serverName = serverName;
  } else {
    period.serverMap.set(serverKey, { connectionId, serverId, serverName, provider, count: 1, runtimeMinutes: runtime });
  }

  const { movie, mediaKey: key, title, showPosterUrl, showTmdbId, showTvdbId } = entry.display;
  const map = movie ? period.movieMap : period.showMap;
  const item = map.get(key);
  if (!item) {
    const media = projectedMedia(entry, title || "Unknown show");
    media.count = 1;
    map.set(key, media);
    period.mediaMap.set(key, media);
  } else {
    // Rows arrive newest first. Equal dates keep the earlier row's metadata.
    item.count += 1;
    if (!item.poster_url) item.poster_url = (movie ? entry.posterUrl : showPosterUrl || entry.posterUrl) || null;
    if (!item.id && entry.raw.id) item.id = entry.raw.id;
    if (!movie && !item.show_tmdb_id && showTmdbId) item.show_tmdb_id = showTmdbId;
    if (!movie && !item.show_tvdb_id && showTvdbId) item.show_tvdb_id = showTvdbId;
  }
  if (movie) period.movies += 1;
  else period.episodes += 1;
}

function finishProjectedPeriod(period) {
  period.movieKeys = period.movieMap;
  period.showKeys = period.showMap;
  return finalizeStatsPeriod(period);
}

function unchangedPeriods(previous, movies, episodes) {
  if (!previous) return { years: new Map(), months: new Map() };
  const years = new Map(previous.stats.reports.years.map((report) => [report.period, report]));
  const months = new Map(previous.stats.reports.months.map((report) => [report.period, report]));
  function discard(entry) {
    if (!entry) return;
    years.delete(entry.period.year);
    months.delete(entry.period.month);
  }
  for (const [current, old] of [[movies, previous.movies], [episodes, previous.episodes]]) {
    if (current === old) continue;
    for (const [id, entry] of current) {
      const previousEntry = old.get(id);
      if (previousEntry !== entry) { discard(previousEntry); discard(entry); }
    }
    for (const [id, entry] of old) if (!current.has(id)) discard(entry);
  }
  return { years, months };
}

function* aggregateProjection(history, movies, episodes, previous) {
  const kept = unchangedPeriods(previous, movies, episodes);
  const all = createStatsPeriod("all", "All time");
  const years = new Map();
  const months = new Map();
  const movieIds = new Set();
  const shows = new Map();
  let firstWatch = null;
  let lastWatch = null;
  for (const batch of batches(history)) {
    for (const raw of batch) {
      const entry = (raw.media_type === "movie" ? movies : episodes).get(raw.id);
      if (!entry) continue;
      lastWatch ||= raw.watched_at || null;
      firstWatch = raw.watched_at || firstWatch;
      addProjectionToPeriod(all, entry);
      const { year, month } = entry.period;
      if (month) {
        if (!years.has(year)) years.set(year, kept.years.get(year) || createStatsPeriod(year, year));
        if (!kept.years.has(year)) addProjectionToPeriod(years.get(year), entry);
        if (!months.has(month)) months.set(month, kept.months.get(month) || createStatsPeriod(month, month));
        if (!kept.months.has(month)) addProjectionToPeriod(months.get(month), entry);
      }
      const { movie, groupKey, title } = entry.display;
      if (movie) movieIds.add(raw.imdb_id || raw.tmdb_id || raw.tvdb_id || raw.title);
      else {
        const show = shows.get(groupKey);
        if (show) { show.count += 1; show.title = title; }
        else shows.set(groupKey, { title, count: 1 });
      }
    }
    yield;
  }

  const allReport = finishProjectedPeriod(all);
  const collectPeriods = (periods, keptPeriods) => [...periods].map(([key, period]) => keptPeriods.get(key) || finishProjectedPeriod(period))
    .sort((a, b) => b.period.localeCompare(a.period));
  const monthly = collectPeriods(months, kept.months);
  return {
    total: all.total,
    totalWatches: all.total,
    movies: movieIds.size,
    uniqueMoviesLogged: movieIds.size,
    episodes: all.episodes,
    totalTvEpisodesTracked: all.episodes,
    topSource: allReport.sourceBreakdown[0]?.source || "none",
    topSourceCount: allReport.sourceBreakdown[0]?.count || 0,
    dbSizeBytes: 0,
    firstWatch,
    lastWatch,
    sourceBreakdown: allReport.sourceBreakdown,
    serverBreakdown: allReport.serverBreakdown,
    topShows: [...shows.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title)).slice(0, 5),
    monthlyActivity: monthly.map(({ period, total }) => ({ month: period, count: total })).sort((a, b) => a.month.localeCompare(b.month)),
    reports: { all: allReport, years: collectPeriods(years, kept.years), months: monthly },
  };
}

function sameRows(left, right) {
  if (left.length !== right.length) return false;
  return left.every((row, index) => row === right[index]);
}

function canProject(row) {
  return typeof row.id === "string" && row.id.length > 0 && typeof row.watched_at === "string";
}

function* splitHistory(history, isTracked) {
  const episodeHistory = [];
  const movieHistory = [];
  for (const batch of batches(history)) {
    for (const row of batch) {
      if (row.media_type === "episode") {
        if (!canProject(row)) return null;
        episodeHistory.push(row);
      }
      else if (row.media_type === "movie") {
        if (isTracked(row)) {
          if (!canProject(row)) return null;
          movieHistory.push(row);
        }
      } else if (isTracked(row)) return null;
    }
    yield;
  }
  return { episodeHistory, movieHistory };
}

function* projectMovies(rows, keys, labels, previous) {
  const entries = new Map();
  const posters = new Map();
  const dictionary = projectionDictionary();
  for (const batch of batches(rows)) {
    for (const raw of batch) {
      let row = raw;
      if (!raw.poster_url) {
        const key = JSON.stringify([raw.tmdb_id, raw.imdb_id, raw.title]);
        if (!posters.has(key)) posters.set(key, getCanonicalPosterUrl({ media_type: "movie", title: raw.title, tmdb_id: raw.tmdb_id, imdb_id: raw.imdb_id }));
        const poster = posters.get(key);
        if (poster) row = { ...raw, poster_url: poster };
      }
      entries.set(raw.id, projectWatch(raw, row, keys.get(raw) || statsMovieKey(raw), labels, dictionary, previous?.get(raw.id)));
    }
    yield;
  }
  return entries;
}

export function createWatchStats({ historyCaches, getCachedHistory, isPlektTrackedWatchRow, sameEventFilterSteps,
  showGroupKeySteps, enrichRows, getArtworkIndex, buildArtworkIndex, isShowArtworkCurrent }) {
  async function buildWatchStatsReference(history) {
    history ??= await getCachedHistory();
    const rows = await enrichRows(await runInSlices(sameEventFilterSteps(history.filter(isPlektTrackedWatchRow))));
    const movies = await runInSlices(statsMovieKeySteps(rows));
    const shows = await runInSlices(showGroupKeySteps(rows.filter((row) => row.media_type === "episode")));
    return aggregateReference(rows, movies, shows, resolveServerLabelMap());
  }

  async function projectEpisodes(history, labels, index) {
    const raw = await runInSlices(sameEventFilterSteps(history.filter(isPlektTrackedWatchRow)));
    const enriched = await enrichRows(raw, { includeSeasonPosters: false, showIndex: index });
    const keys = await runInSlices(showGroupKeySteps(enriched));
    const episodes = new Map();
    const pause = createLoopPause();
    const dictionary = projectionDictionary();
    for (let i = 0; i < raw.length; i += 1) {
      if (i % 256 === 255) await pause();
      const row = enriched[i];
      episodes.set(row.id, projectWatch(raw[i], row, keys.get(row) || statsShowKey(row), labels, dictionary));
    }
    const artwork = index || (raw.length ? await getArtworkIndex() : { groups: [], firstIdByGroup: new Map() });
    return { episodes, artworkOwners: statsArtworkOwners(history, artwork) };
  }

  async function updateEpisodeBucket(previous, episodeHistory, labels) {
    const buckets = await runInSlices(partitionStatsEpisodes(episodeHistory));
    const title = changedStatsShowBucket(previous.buckets, buckets);
    if (title === null) return null;

    const history = buckets.get(title) || [];
    const owners = new Map([...previous.artworkOwners].filter(([, owner]) => owner !== title));
    if ([...owners.values()].includes(undefined) || !await isShowArtworkCurrent([...owners.keys()])) return null;
    const index = await buildArtworkIndex(history);
    const changed = await projectEpisodes(history, labels, index);
    if (!await runInSlices(isClosedStatsShowBucket(title, previous.buckets, buckets, previous.episodes, changed.episodes))) return null;

    for (const [group, owner] of changed.artworkOwners) owners.set(group, owner);
    const episodes = new Map(previous.episodes);
    for (const row of previous.buckets.get(title) || []) episodes.delete(row.id);
    for (const [id, entry] of changed.episodes) episodes.set(id, entry);
    return { episodes, artworkOwners: owners, buckets };
  }

  async function build(caches, previous) {
    const history = await getCachedHistory();
    const rowids = caches.historyCache.rowids;
    const parts = history.length <= MAX_PROJECTED_ROWS ? await runInSlices(splitHistory(history, isPlektTrackedWatchRow)) : null;
    if (!parts) return { stats: await buildWatchStatsReference(history) };
    const { episodeHistory, movieHistory } = parts;
    const labels = resolveServerLabelMap();
    const reusable = previous?.rowids && previous.rowids === rowids && sameLabels(previous.labels, labels);
    let episodeState;
    if (reusable) {
      if (sameRows(previous.episodeHistory, episodeHistory)) {
        if (await isShowArtworkCurrent([...previous.artworkOwners.keys()])) episodeState = previous;
      } else {
        episodeState = await updateEpisodeBucket(previous, episodeHistory, labels);
      }
    }

    const movieRows = await runInSlices(sameEventFilterSteps(movieHistory));
    const movieKeys = await runInSlices(statsMovieKeySteps(movieRows));
    const movies = await runInSlices(projectMovies(movieRows, movieKeys, labels, episodeState ? previous.movies : null));
    const { episodes, artworkOwners } = episodeState || await projectEpisodes(episodeHistory, labels);
    const buckets = episodeState?.buckets || await runInSlices(partitionStatsEpisodes(episodeHistory));
    const stats = await runInSlices(aggregateProjection(history, movies, episodes, episodeState ? previous : null));
    return { rowids, labels, episodeHistory, episodes, artworkOwners, buckets, movies, stats };
  }

  async function getWatchStats() {
    const caches = historyCaches();
    for (let attempts = 1; ; attempts += 1) {
      const version = getDataVersion();
      if (caches.statsCache.version === version && caches.statsCache.stats) return caches.statsCache.stats;
      if (caches.statsBuild) {
        const result = await caches.statsBuild.catch(() => null);
        if (attempts >= MAX_STATS_RETRIES && result) return result.stats;
        continue;
      }

      const startedAt = performance.now();
      const task = build(caches, caches.statsProjection).finally(() => { caches.statsBuild = null; });
      caches.statsBuild = task;
      const projection = await task;
      if (getDataVersion({ fresh: true }) !== version) {
        // A busy library can keep advancing the generation. A reader still gets
        // a completed snapshot, which the next reader will never find cached.
        if (attempts >= MAX_STATS_RETRIES) return projection.stats;
        continue;
      }
      const { stats } = projection;
      recordCacheRebuild("stats", { version, trigger: dataVersionTrigger(version), durationMs: performance.now() - startedAt,
        items: stats.reports.months.length });
      caches.statsProjection = projection;
      caches.statsCache = { version, stats };
      // Stats retain the small artwork dependencies they use. Once this version
      // is published, the superseded history-page index would only hold rows.
      if (caches.historyArtworkCache.version !== version) caches.historyArtworkCache = { version: null };
      return stats;
    }
  }

  return { getWatchStats, buildWatchStatsReference };
}
