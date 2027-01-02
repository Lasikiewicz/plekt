import { state } from "./state.js?v=2.8.0.0.12";
import { slug, showTitleFrom, showEpisodeKey, seasonLabel, normalizePlatformSource } from "./utils.js?v=2.8.0.0.12";
import { isWatchedHistoryAction } from "./sync.js?v=2.8.0.0.12";
import { seasonsFromShowRecord } from "./explorer.js?v=2.8.0.0.12";
import { fetchTmdbSeasonDetails } from "./tmdb.js?v=2.8.0.0.12";
import { showSeasonLookupId } from "./show-seasons.js?v=2.8.0.0.12";

const _seasonDetailsInflight = new Set();
const activeSeasonHydrations = new WeakMap();
const SEASON_HYDRATION_CONCURRENCY = 4;
export function hydrateMissingSeasonDetails(renderShowModalContent, show, activeSeasonNum, tmdbData, seasonDetailsByNumber, loading) {
  const lookupId = showSeasonLookupId(tmdbData);
  if (loading || tmdbData?.season_source_pending || !lookupId || activeSeasonNum == null) return;
  const seasonNumber = Number(activeSeasonNum);
  if (!Number.isFinite(seasonNumber) || seasonDetailsByNumber.has(seasonNumber)) return;
  if (!activeSeasonHydrations.has(seasonDetailsByNumber)) activeSeasonHydrations.set(seasonDetailsByNumber, new Set());
  const pending = activeSeasonHydrations.get(seasonDetailsByNumber);
  if (pending.has(seasonNumber)) return;
  pending.add(seasonNumber);
  fetchTmdbSeasonDetails(lookupId, seasonNumber)
    .catch((error) => {
      console.error("Failed to hydrate season episode thumbnails", error);
      return null;
    })
    .then((details) => {
      // Record the attempt either way - a failed/empty fetch still has to
      // clear the "loading" pending state below, or the season would show a
      // loading spinner forever instead of settling on "no episodes found".
      seasonDetailsByNumber.set(seasonNumber, details || { episodes: [] });
      const current = state.activeShowRenderContext;
      const currentLookupId = showSeasonLookupId(current?.tmdbData) || lookupId;
      if (Number(state.activeShowModalSeason) !== seasonNumber || currentLookupId !== lookupId || current?.seasonDetailsByNumber !== seasonDetailsByNumber) return;
      renderShowModalContent(current?.show || show, {
        ...current,
        activeSeasonNum: seasonNumber,
        patchExisting: true,
      });
    })
    .finally(() => pending.delete(seasonNumber));
}

export function hydrateAllSeasonEpisodeDetails(renderShowModalContent, show, tmdbData, seasonDetailsByNumber, loading, seasonsList = []) {
  const lookupId = showSeasonLookupId(tmdbData);
  if (loading || tmdbData?.season_source_pending || !lookupId || !seasonsList.length) return;
  const pending = [];
  const cacheKeys = [];

  for (const season of seasonsList) {
    const seasonNumber = Number(season.season_number);
    if (!Number.isFinite(seasonNumber) || seasonDetailsByNumber.has(seasonNumber)) continue;

    const cacheKey = `${lookupId}|${seasonNumber}`;
    if (_seasonDetailsInflight.has(cacheKey)) continue;

    _seasonDetailsInflight.add(cacheKey);
    cacheKeys.push(cacheKey);
    pending.push({ seasonNumber, cacheKey });
  }

  if (!pending.length) return;

  const results = [];
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pending.length) {
      const entry = pending[nextIndex++];
      try {
        results.push({ seasonNumber: entry.seasonNumber, details: await fetchTmdbSeasonDetails(lookupId, entry.seasonNumber) });
      } catch (error) {
        console.error(`Failed to hydrate season ${entry.seasonNumber} episodes`, error);
        results.push({ seasonNumber: entry.seasonNumber, details: null });
      }
    }
  };
  Promise.all(Array.from({ length: Math.min(SEASON_HYDRATION_CONCURRENCY, pending.length) }, () => worker()))
    .then(() => {
      let changed = false;
      for (const { seasonNumber, details } of results) {
        if (!details) continue;
        seasonDetailsByNumber.set(Number(seasonNumber), details);
        changed = true;
      }
      const current = state.activeShowRenderContext;
      const currentLookupId = showSeasonLookupId(current?.tmdbData) || lookupId;
      if (!changed || !state.showModalAllSeasonsExpanded || currentLookupId !== lookupId || current?.seasonDetailsByNumber !== seasonDetailsByNumber) return;
      renderShowModalContent(current?.show || show, {
        ...current,
        activeSeasonNum: state.activeShowModalSeason,
        patchExisting: true,
      });
    })
    .catch((error) => console.error("Failed to hydrate all season episodes", error))
    .finally(() => {
      for (const cacheKey of cacheKeys) _seasonDetailsInflight.delete(cacheKey);
    });
}

// A show-scope watch action must operate on every season, not just the season
// currently expanded in the accordion. The detail view intentionally hydrates
// seasons lazily for display, so finish that hydration synchronously before the
// watch-date prompt is opened.
export async function hydrateShowForWatch(renderShowModalContent) {
  const current = state.activeShowRenderContext;
  const show = current?.show;
  const tmdbData = current?.tmdbData;
  const seasonDetailsByNumber = current?.seasonDetailsByNumber;
  const lookupId = showSeasonLookupId(tmdbData);
  if (!show || !tmdbData || !seasonDetailsByNumber || !lookupId) return false;

  const seasonsMap = seasonsFromShowRecord(show);
  const knownSeasonNums = new Set((tmdbData.seasons || []).map((season) => Number(season.season_number)));
  const extraSeasons = [];
  for (const [seasonNum, epList] of seasonsMap.entries()) {
    if (!knownSeasonNums.has(seasonNum)) {
      extraSeasons.push({ season_number: seasonNum, episode_count: epList?.length || 0 });
    }
  }
  const seasonsList = [...(tmdbData.seasons?.length ? [...tmdbData.seasons, ...extraSeasons] : fallbackSeasonList(seasonsMap))]
    .filter((season) => Number(season.season_number) > 0)
    .sort((a, b) => Number(b.season_number) - Number(a.season_number));
  const pending = seasonsList.filter((season) => {
    const seasonNumber = Number(season.season_number);
    return Number.isFinite(seasonNumber) && !seasonDetailsByNumber.has(seasonNumber);
  });
  if (!pending.length) return true;

  const results = [];
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pending.length) {
      const season = pending[nextIndex++];
      const seasonNumber = Number(season.season_number);
      try {
        results.push({ seasonNumber, details: await fetchTmdbSeasonDetails(lookupId, seasonNumber) });
      } catch (error) {
        console.error(`Failed to load season ${seasonNumber} for show watch action`, error);
        results.push({ seasonNumber, details: null });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SEASON_HYDRATION_CONCURRENCY, pending.length) }, () => worker()));

  const failed = [];
  let changed = false;
  for (const { seasonNumber, details } of results) {
    if (!details) {
      failed.push(seasonNumber);
      continue;
    }
    seasonDetailsByNumber.set(seasonNumber, details);
    changed = true;
  }

  const activeContext = state.activeShowRenderContext;
  const activeLookupId = showSeasonLookupId(activeContext?.tmdbData);
  if (changed && activeContext?.show && activeLookupId === lookupId) {
    renderShowModalContent(activeContext.show, {
      ...activeContext,
      seasonDetailsByNumber,
      loading: false,
      patchExisting: true,
    });
  }

  if (failed.length) {
    throw new Error(`Could not load season details for season${failed.length === 1 ? "" : "s"} ${failed.join(", ")}. Try again before marking the whole show watched.`);
  }
  return true;
}

// Provider ids present on both sides, lowercased, prefixed by type so an
// imdb id never collides with a numeric tmdb id that happens to match.
function providerIdTokens(obj = {}) {
  const ids = [];
  if (obj.imdb_id) ids.push(`imdb:${String(obj.imdb_id).toLowerCase()}`);
  if (obj.tmdb_id) ids.push(`tmdb:${String(obj.tmdb_id).toLowerCase()}`);
  if (obj.tvdb_id) ids.push(`tvdb:${String(obj.tvdb_id).toLowerCase()}`);
  return ids;
}

function showProviderIdTokens(obj = {}) {
  const ids = [];
  const imdb = obj.show_imdb_id || (obj.media_type !== "episode" ? obj.imdb_id : "");
  const tmdb = obj.show_tmdb_id || (obj.media_type !== "episode" ? obj.tmdb_id : "");
  const tvdb = obj.show_tvdb_id || (obj.media_type !== "episode" ? obj.tvdb_id : "");
  if (imdb) ids.push(`imdb:${String(imdb).toLowerCase()}`);
  if (tmdb) ids.push(`tmdb:${String(tmdb).toLowerCase()}`);
  if (tvdb) ids.push(`tvdb:${String(tvdb).toLowerCase()}`);
  return ids;
}

export function mergeShowWithLoadedHistory(show = {}) {
  if (!show?.title) return show;
  const showKey = slug(show.title || "");
  const showIds = providerIdTokens(show);
  const byEpisode = new Map();
  const unwatchedEpisodeKeys = new Set();
  const transitionAt = row => Number(row?.created_at) || Number(row?.updated_at) || Date.parse(row?.watched_at || "") || 0;
  const matchingSummaryEpisodes = (state.showsRaw || [])
    .filter((candidate) => {
      if (slug(candidate?.title || "") !== showKey) return false;
      const candidateIds = providerIdTokens(candidate);
      if (showIds.length && candidateIds.length) return showIds.some((id) => candidateIds.includes(id));
      // A provider-identified show must not borrow a tombstone from an
      // unrelated title-only or same-title reboot record.
      if (showIds.length || candidateIds.length) return false;
      return true;
    })
    .flatMap((candidate) => candidate.episodes || []);
  const showEpisodeRows = [...(show.episodes || []), ...matchingSummaryEpisodes.filter(episode => !show.season_numbering?.translate || !isWatchedHistoryAction(episode))];
  for (const episode of showEpisodeRows) {
    if (episode.season == null || episode.episode == null) continue;
    const key = showEpisodeKey(episode.season, episode.episode);
    // Only a current unwatch can suppress a detail watch; summary snapshots may be older.
    // created_at is the transition clock; updated_at can change during metadata refresh.
    if (!isWatchedHistoryAction(episode)) {
      if (transitionAt(byEpisode.get(key)) > transitionAt(episode)) continue;
      unwatchedEpisodeKeys.add(key);
      byEpisode.delete(key);
      continue;
    }
    if (!unwatchedEpisodeKeys.has(key)) byEpisode.set(key, episode);
  }
  for (const row of state.history || []) {
    if (!isWatchedHistoryAction(row)) continue;
    if (row.media_type !== "episode") continue;
    if (row.season == null || row.episode == null) continue;
    const rowShowTitle = row.show_title || showTitleFrom(row.title);
    if (slug(rowShowTitle) !== showKey) continue;
    // A title match alone isn't enough when two distinct real shows share a
    // title (a reboot/revival, e.g. Scrubs 2001 vs Scrubs 2026) - exclude a
    // row whose own show provider id contradicts this show's, even though the
    // title matched, rather than blending a different show's episodes in.
    // Episode-level provider ids on history rows differ from show-level ids,
    // so only exclude when explicit show-level ids contradict.
    const rowIds = providerIdTokens(row);
    const hasMatchingId = rowIds.some((id) => showIds.includes(id));
    if (!hasMatchingId) {
      const rowShowIds = showProviderIdTokens(row);
      if (rowShowIds.length && showIds.length && !rowShowIds.some((id) => showIds.includes(id))) continue;
    }
    const key = showEpisodeKey(row.season, row.episode);
    if (unwatchedEpisodeKeys.has(key) || (show.season_numbering?.translate && !byEpisode.has(key))) continue; // translated: wait for /api/show
    const existing = byEpisode.get(key);
    const incomingIsManual = normalizePlatformSource(row.source) === "plembfin";
    const existingIsManual = normalizePlatformSource(existing?.source) === "plembfin";
    const incomingTime = String(row.watched_at || "");
    const existingTime = String(existing?.watched_at || "");
    const shouldUseIncoming = !existing
      || (incomingIsManual !== existingIsManual
        ? incomingIsManual && incomingTime >= existingTime
        : incomingTime >= existingTime);
    if (shouldUseIncoming) {
      // Keep full detail fields (telemetry, provenance, imdb_id, playHistory, display numbers) when state.history holds a compact preview of the same row.
      const existingHistory = Array.isArray(existing?.playHistory) ? existing.playHistory : [];
      const incomingHistory = Array.isArray(row.playHistory) ? row.playHistory : [];
      byEpisode.set(key, {
        ...(existing?.id && row.id === existing.id ? existing : {}), ...row,
        imdb_id: row.imdb_id ?? existing?.imdb_id, display_season: existing?.display_season, display_episode: existing?.display_episode, numbering_review: existing?.numbering_review, show_title: rowShowTitle,
        ...(existingHistory.length > incomingHistory.length ? { playHistory: existingHistory } : {}),
      });
    }
  }
  const episodes = [...byEpisode.values()].sort((a, b) => Number(b.season || 0) - Number(a.season || 0) || Number(b.episode || 0) - Number(a.episode || 0));
  if (!episodes.length) return show;
  const seasonCount = new Set(episodes.map((ep) => ep.season).filter((s) => s != null)).size;
  const watchedDates = episodes.map((ep) => ep.watched_at).filter(Boolean).sort();
  return {
    ...show,
    episode_count: Math.max(Number(show.episode_count || 0), episodes.length),
    season_count: Math.max(Number(show.season_count || 0), seasonCount),
    latest_watched_at: watchedDates.at(-1) || show.latest_watched_at,
    earliest_watched_at: watchedDates[0] || show.earliest_watched_at,
    episodes,
  };
}

export function fallbackSeasonList(seasonsMap) {
  return [...seasonsMap.keys()].sort((a, b) => b - a).map((seasonNumber) => ({
    season_number: seasonNumber,
    name: seasonLabel(seasonNumber),
    episode_count: seasonsMap.get(seasonNumber)?.length || 0,
    poster_path: null,
  }));
}
