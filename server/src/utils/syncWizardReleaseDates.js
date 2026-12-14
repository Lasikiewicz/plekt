import { getCachedTvdbSeasonEpisodes, getTvdbSeasonEpisodes } from "./tvdbGateway.js";
import { getCachedTmdbDetails } from "./tmdbGateway.js";

// Air and release dates for the trackers date rule (syncWizardTrackerDiff.js). Read from the metadata cache
// first; a season missing from the cache is fetched once through the same TVDB reader the library uses, so
// a title added to Plekt gets its dates before the trackers stage decides which plays are dated correctly.

const key = (tvdbId, season) => `${tvdbId}|${Number(season)}`;

/** The episode's air date from the cache, or "" when it is not cached yet. */
export function cachedAirDateOf(group) {
  if (group?.type !== "episode") return "";
  const tvdbId = group.ids?.tvdb;
  if (!tvdbId) return "";
  const season = getCachedTvdbSeasonEpisodes({ tvdbId, seasonNumber: group.season });
  const episode = season?.episodes?.find((entry) => Number(entry.episode_number) === Number(group.episode));
  return String(episode?.air_date || "").slice(0, 10);
}

/** The movie's release date from the cache, or "" when it is not cached. */
export function cachedMovieReleaseOf(group) {
  if (group?.type === "episode") return "";
  const tmdbId = group?.ids?.tmdb;
  if (!tmdbId) return "";
  const details = getCachedTmdbDetails({ mediaType: "movie", tmdbId: String(tmdbId), ids: group.ids || {} });
  return String(details?.release_date || "").slice(0, 10);
}

/** Release date for a watched group, from the cache only (use after fetchMissingSeasons). */
export function cachedReleaseDateOf(group) {
  return cachedAirDateOf(group) || cachedMovieReleaseOf(group);
}

/**
 * Collects the TVDB seasons a set of watched groups needs but the cache lacks. `groups` is any iterable of
 * { type, ids, season } objects. Returns Map key -> { tvdbId, season }.
 */
export function missingSeasonsFor(groups) {
  const missing = new Map();
  for (const group of groups) {
    if (group?.type !== "episode" || !group.ids?.tvdb || group.season == null) continue;
    if (getCachedTvdbSeasonEpisodes({ tvdbId: group.ids.tvdb, seasonNumber: group.season })) continue;
    missing.set(key(group.ids.tvdb, group.season), { tvdbId: group.ids.tvdb, season: group.season });
  }
  return missing;
}

/**
 * Fetches each missing season once. A season that cannot be fetched is skipped and reported; its titles keep
 * only the placeholder check, which never blocks a real play.
 */
export async function fetchMissingSeasons(missing, { fetchSeason = getTvdbSeasonEpisodes } = {}) {
  const failed = [];
  for (const { tvdbId, season } of missing.values()) {
    try { await fetchSeason({ tvdbId, seasonNumber: season, lane: "enrichment" }); } catch (error) {
      failed.push({ tvdbId, season, error: String(error?.message || error).slice(0, 160) });
    }
  }
  return { fetched: missing.size - failed.length, failed };
}
