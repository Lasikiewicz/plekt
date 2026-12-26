import { getTmdbDetails, getTmdbShowSeasonLists } from "../tmdbGateway.js";
import { episodesInLists } from "../netflixEpisodes.js";

const MINUTE = 60_000;
const milliseconds = (minutes) => (Number(minutes) > 0 ? Number(minutes) * MINUTE : null);

/**
 * How long a match's film or episodes run, whether it ends its season, and the other ids Plekt may hold it under.
 * One instance serves one short job run and asks about each title once.
 */
export function createRuntimeLookup({ getDetails = getTmdbDetails, getSeasonLists = getTmdbShowSeasonLists } = {}) {
  const cache = new Map();
  const once = (key, load) => {
    if (!cache.has(key)) cache.set(key, load());
    return cache.get(key);
  };
  const details = (mediaType, tmdbId) => once(`${mediaType}:${tmdbId}`, () => getDetails({ mediaType, tmdbId, light: true, lane: "sync" }).catch((error) => {
    if (Number(error?.status) === 404) return {};
    throw error;
  }));
  const idsOf = (found) => ({ imdb: found?.imdb_id || found?.external_ids?.imdb_id || "", tvdb: String(found?.external_ids?.tvdb_id || "") });

  return async (match) => {
    if (match.mediaType === "movie") {
      const film = await details("movie", match.tmdbId);
      return { ids: idsOf(film), runtimes: [milliseconds(film?.runtime)] };
    }
    const all = episodesInLists(await once(`lists:${match.tmdbId}`, () => getSeasonLists({ tmdbId: match.tmdbId, lane: "sync" })));
    const runtimes = match.episodes.map(({ season, episode }) => milliseconds(all.find((entry) => entry.season_number === season && entry.episode_number === episode)?.runtime));
    // The show's other ids only help to find watches stored under another name, so they are never worth a wait.
    const show = await details("tv", match.tmdbId).catch(() => ({}));
    const last = match.episodes.at(-1);
    return { ids: idsOf(show), runtimes, endsSeason: !all.some((entry) => entry.season_number === last.season && entry.episode_number > last.episode) };
  };
}
