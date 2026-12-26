import { getNetflixCatalogue } from "../netflixCatalogue.js";
import { parseNetflixEpisodePart } from "../netflixCsv.js";
import { episodeSuggestions, episodesInLists, evidenceKey, learnedSeason } from "../netflixEpisodes.js";
import { resolveNetflixVerifiedRow } from "../netflixEpisodeAliases.js";
import { getTmdbTitle } from "../tmdbGateway.js";
import { candidateYear, clearReportedWinner, createTitleMatcher, isClearWinner, NO_CATALOGUE, releasedByWatchYear, watchYear } from "../titleMatcher.js";
import { closeEpisode } from "./episodeNames.js";
import { getNetflixIds, NO_NETFLIX_IDS } from "./netflixIds.js";

// Matches one stored item to a film or to episodes of a show. Reads metadata only
// and never writes. A result is { match } or { suggestions } for the review list.
const MAX_SUGGESTIONS = 8;

/** The metadata service has not answered with this show's episodes, so nothing can be decided yet. */
export class EpisodesUnavailableError extends Error {}

const yearOf = (candidate) => candidateYear(candidate) || "";
const DAY = 86_400_000;
// What the extension calls a show or film whose name Netflix no longer gives.
const UNNAMED_SHOW = /^Unnamed Netflix show (\d+)$/;
// A film whose year is further off than this is not the one the number is said to belong to.
const MOST_YEARS_OFF = 3;

/** Same-named titles without those first released after the watch. A day is left for time zones, and a title without a date stays. */
function releasedBefore(candidates, watchedAt) {
  const day = (candidate) => Date.parse(candidate.release_date || candidate.first_air_date || "");
  return watchedAt ? candidates.filter((candidate) => !(day(candidate) > Date.parse(watchedAt) + DAY)) : candidates;
}

export function titleOption(candidate, mediaType) {
  return {
    mediaType,
    tmdbId: String(candidate.id),
    title: (mediaType === "tv" ? candidate.name : candidate.title) || candidate.title || candidate.name || "",
    year: yearOf(candidate),
    posterPath: candidate.poster_path || "",
  };
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const EDITION = [
  // "Just Add Magic - Season 2, Part 1"
  [/^(.*?\S)\s*[-–—:,(]\s*(?:season|series)\s+(\d{1,2})\s*[-–—:,(]?\s*(?:part|vol\.?|volume)\s+\d{1,2}\)?$/iu, (season) => Number(season)],
  // "Scooby-Doo, Where Are You! - The Complete First Season"
  [new RegExp(`^(.*?\\S)\\s*[-–—:,(]\\s*(?:the\\s+)?(?:complete\\s+)?(${ORDINALS.join("|")})\\s+(?:season|series)\\)?$`, "iu"), (word) => ORDINALS.indexOf(word.toLowerCase()) + 1],
  // "Peppa Pig, Volume 4" and "Some Show: The Complete Series" name no season.
  [/^(.*?\S)\s*[-–—:,(]\s*(?:vol\.?|volume)\s+(\d{1,2})\)?$/iu, () => null],
  [/^(.*?\S)\s*[-–—:,(]\s*(?:the\s+)?complete\s+(series|collection)\)?$/iu, () => null],
];

/** Prime Video files a show under the name of what it sells. Gives the show's own name and the season it says, or null. */
export function editionName(title) {
  for (const [pattern, seasonOf] of EDITION) {
    const [, show, part] = pattern.exec(title) ?? [];
    if (show) return { name: show, season: seasonOf(part) };
  }
  return null;
}

export const episodeEntry = (episode) => ({
  season: Number(episode.season_number),
  episode: Number(episode.episode_number),
  title: episode.name || "",
  airDate: episode.air_date || "",
});

export const movieMatch = (movie) => ({ ...titleOption(movie, "movie"), releaseDate: movie.release_date || "" });
export const episodeMatch = (show, episodes) => ({ ...titleOption(show, "tv"), mediaType: "episode", episodes: episodes.map(episodeEntry) });

/** Season and episode numbers from the service are hints: they narrow title matches and never replace one. */
function partsOf(item) {
  const raw = { showTitle: item.title, episodeTitle: item.episodeTitle, seasonHint: item.season, episodeHint: null, numberHint: item.episode };
  const parsed = parseNetflixEpisodePart(item.episodeTitle, { showTitle: item.title });
  const read = { ...raw, episodeTitle: parsed.episodeTitle, seasonHint: item.season ?? parsed.seasonHint, episodeHint: parsed.episodeHint };
  // "Season 2: The Heist" names its season in the title. A real title such as "Part 2: The Heist" is tried whole first.
  return read.episodeTitle === raw.episodeTitle ? [read] : [raw, read];
}

/**
 * `siblingsOf(showTitle)` lists every stored episode the service files under that show,
 * and `chosenShow(showTitle)` the show the user has already picked for it, if any.
 */
export function createCompanionItemMatcher({ service, siblingsOf = () => [], chosenShow = () => null, verifiedRow = resolveNetflixVerifiedRow, getTitle = getTmdbTitle, netflixIds, catalogue, ...metadata }) {
  const reports = catalogue || (service === "netflix" ? getNetflixCatalogue() : NO_CATALOGUE);
  const ids = service !== "netflix" ? NO_NETFLIX_IDS : netflixIds || getNetflixIds();
  const siblingCache = new Map();
  const evidenceCache = new Map();
  const siblings = (showTitle) => {
    if (!siblingCache.has(showTitle)) siblingCache.set(showTitle, siblingsOf(showTitle));
    return siblingCache.get(showTitle);
  };
  const matcher = createTitleMatcher({
    ...metadata,
    catalogue: reports,
    referencesFor: (showTitle) => new Set(siblings(showTitle).filter((row) => row.season != null && row.episode != null).map((row) => `${row.season}:${row.episode}`)),
  });

  async function episodeLists(showId) {
    const lists = await matcher.seasons(showId);
    if (!episodesInLists(lists).length) throw new EpisodesUnavailableError(`No episodes are available for show ${showId}`);
    return lists;
  }

  // Several different episode titles under one name say which same-named show it is.
  async function evidenceFor(showTitle, searchTitle = showTitle) {
    if (!evidenceCache.has(showTitle)) {
      const parts = siblings(showTitle).flatMap((row) => partsOf(row).slice(-1)).filter((part) => part.episodeTitle && part.episodeHint == null);
      const enough = new Set(parts.map(evidenceKey)).size > 1;
      evidenceCache.set(showTitle, enough ? await matcher.showEvidence(searchTitle, parts) : null);
    }
    return evidenceCache.get(showTitle);
  }

  /** A title by its TMDB id, or null when TMDB does not have it any more. */
  async function titleById(mediaType, tmdbId) {
    if (!tmdbId) return null;
    const found = await getTitle({ mediaType, tmdbId, lane: "sync" }).catch((error) => {
      if (Number(error?.status) === 404) return null;
      throw error;
    });
    return found && (found.title || found.name) ? { ...found, id: tmdbId } : null;
  }

  async function findInShow(show, item) {
    const showId = String(show.id);
    await episodeLists(showId);
    const learnSeason = (season, lists) => learnedSeason(siblings(item.title).filter((row) => row.season === season)
      .flatMap((row) => partsOf(row).slice(-1)).filter((part) => part.episodeHint == null).map((part) => part.episodeTitle), season, lists);
    let found = null;
    // With no episode title there are only numbers, which prove nothing.
    for (const part of item.episodeTitle ? partsOf(item) : []) {
      found = await matcher.resolveEpisodes(showId, part, { learnSeason });
      if (found.episodes) return { match: episodeMatch(show, found.episodes) };
      if (found.matches.length) break;
    }
    const lists = found?.lists || await matcher.seasons(showId);
    const shown = episodesInLists(lists).filter((episode) => episode.season_number > 0 && !(item.watchedAt && Date.parse(episode.air_date || "") > item.watchedAt + DAY));
    const close = !found?.matches.length && item.episodeTitle ? closeEpisode(item.episodeTitle, item.title, shown) : null;
    if (close) return { match: episodeMatch(show, [close]) };
    const hints = { seasonHint: item.season, numberHint: item.episode };
    const near = found?.matches.length ? found.matches : episodeSuggestions(lists, item.episodeTitle, showId, hints);
    return { suggestions: { show: titleOption(show, "tv"), options: near.slice(0, MAX_SUGGESTIONS).map(episodeEntry) } };
  }

  async function verified(titles, watchedAt) {
    if (service !== "netflix") return null;
    for (const title of titles) {
      const found = await verifiedRow(title, { getSeasonLists: ({ tmdbId }) => matcher.seasons(String(tmdbId)), watchedAt });
      if (!found?.length) continue;
      const showId = String(found[0].tmdbId);
      const all = episodesInLists(await matcher.seasons(showId));
      return { match: episodeMatch({ id: showId, name: found[0].showTitle }, found.map((target) =>
        all.find((episode) => episode.season_number === target.season && episode.episode_number === target.episode))) };
    }
    return null;
  }

  /** Of several same-named shows, the only one that is known to have been on Netflix. */
  function onlyOnNetflix(matches) {
    const known = matches.length > 1 ? matches.filter((candidate) => ids.knowsShow(candidate.id)) : [];
    return known.length === 1 ? known[0] : null;
  }

  async function matchEpisode(item, watchedAt) {
    const { title, episodeTitle } = item;
    const known = await verified([...(item.season != null ? [`${title}: Season ${item.season}: ${episodeTitle}`] : []),
      ...(item.season === 1 ? [`${title}: Limited Series: ${episodeTitle}`] : []), `${title}: ${episodeTitle}`], watchedAt);
    if (known) return known;
    const chosen = chosenShow(title);
    if (chosen) return findInShow(chosen, item);
    const numbered = await titleById("tv", ids.show(UNNAMED_SHOW.exec(title)?.[1] || ""));
    if (numbered) return findInShow(numbered, item);
    let found = await matcher.titleCandidates(title, "tv");
    let name = title;
    const edition = service === "primevideo" && !found.matches.length ? editionName(title) : null;
    if (edition) {
      const again = await matcher.titleCandidates(edition.name, "tv");
      if (again.matches.length || !found.suggestions.length) found = again;
      if (again.matches.length) name = edition.name;
    }
    const wanted = name !== title && item.season == null ? { ...item, season: edition.season } : item;
    const possible = releasedBefore(found.matches, watchedAt);
    const matches = releasedByWatchYear(possible.length ? possible : found.matches, watchedAt);
    const evidence = await evidenceFor(title, name);
    const evidenceYear = evidence ? yearOf(evidence.candidate) : "";
    const show = await matcher.pickShow(name, matches, watchedAt && evidenceYear > watchYear(watchedAt) ? null : evidence)
      // The show is only half the answer: its episode must still be found by name or by number.
      || matches.find((candidate) => isClearWinner(candidate, matches))
      || onlyOnNetflix(matches);
    if (show) return findInShow(show, wanted);
    return { suggestions: { options: (matches.length ? matches : found.suggestions).slice(0, MAX_SUGGESTIONS).map((candidate) => titleOption(candidate, "tv")) } };
  }

  async function matchMovie(item, watchedAt) {
    const known = await verified([item.title], watchedAt);
    if (known) return known;
    const year = item.year || Number(item.title.match(/\((\d{4})\)\s*$/)?.[1]) || null;
    const numbered = await titleById("movie", ids.film(item.serviceItemId));
    if (numbered && releasedBefore([numbered], watchedAt).length && !(year && Math.abs(Number(yearOf(numbered)) - year) > MOST_YEARS_OFF)) return { match: movieMatch(numbered) };
    const found = await matcher.titleCandidates(item.title, "movie");
    let matches = releasedByWatchYear(found.matches, watchedAt);
    // The service names the film's year, so a same-named film from another time is not it (Decision 73).
    if (year) {
      matches = matches.filter((candidate) => yearOf(candidate) && Math.abs(Number(yearOf(candidate)) - year) <= 1);
      // A year can differ by one between countries. The film of exactly that year wins, unless a better known one is that close.
      const votes = (candidate) => Number(candidate.vote_count || 0);
      const exact = matches.filter((candidate) => Number(yearOf(candidate)) === year);
      // Several of that year: only a clear winner by TMDB votes, the same rule as for reported titles.
      const best = exact.length === 1 ? exact[0] : exact.find((candidate) => isClearWinner(candidate, exact));
      if (best && matches.every((candidate) => votes(candidate) <= votes(best))) matches = [best];
    }
    // Without a year only the name is left, so the same rule as for shows applies.
    const film = matches.length === 1 ? matches[0] : clearReportedWinner(matches, "movie", reports)
      || (year ? null : matches.find((candidate) => isClearWinner(candidate, matches)));
    if (film) return { match: movieMatch(film) };
    return { suggestions: { options: (matches.length ? matches : found.matches.length ? found.matches : found.suggestions).slice(0, MAX_SUGGESTIONS).map((candidate) => titleOption(candidate, "movie")) } };
  }

  return {
    match(item) {
      const watchedAt = item.watchedAt ? new Date(item.watchedAt).toISOString() : "";
      return item.kind === "movie" ? matchMovie(item, watchedAt) : matchEpisode(item, watchedAt);
    },
    findInShow,
    episodeLists,
  };
}
