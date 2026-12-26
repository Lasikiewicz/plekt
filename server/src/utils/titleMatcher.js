import { titleKey } from "./netflixCsv.js";
import { episodesInLists, looseEpisodeMatch, resolveShowEvidence, rowEpisodes } from "./netflixEpisodes.js";
import { getTmdbAlternativeTitles, getTmdbDetails, getTmdbShowSeasonLists, searchTmdb } from "./tmdbGateway.js";
import { getNetflixEpisodeAliases } from "./netflixEpisodeAliases.js";

// Finds the TMDB film, show and episodes a streaming service's title names. The
// Netflix CSV import and Plekt Companion both match through here, so they follow
// the same rules (Decisions 54, 55 and 73). An uncertain title is never guessed:
// callers send it to review with the candidates.

const ALTERNATIVE_TITLE_CANDIDATES = 5;

export async function tmdbMovieRuntime(id) {
  const details = await getTmdbDetails({ mediaType: "movie", tmdbId: String(id), light: true, lane: "sync" });
  return Number(details?.runtime) || null;
}

// A same-named show is ruled out when it lacks a season and episode number the rows
// name. Only a single survivor is returned; incomplete TMDB data leaves it in review.
async function showsWithEpisodes(candidates, references, seasons) {
  if (!references?.size || candidates.length < 2 || candidates.length > 12) return null;
  const survivors = [];
  for (const candidate of candidates) {
    const present = new Set(episodesInLists(await seasons(String(candidate.id)))
      .map((episode) => `${episode.season_number}:${episode.episode_number}`));
    if ([...references].every((reference) => present.has(reference))) survivors.push(candidate);
  }
  return survivors.length === 1 ? survivors[0] : null;
}

// Netflix's bookmark is a playback position, so a film shorter than it cannot be the
// one watched. Unknown runtimes are kept; the allowance covers cuts and rounding.
async function moviesLongEnough(candidates, bookmarkSeconds, runtime) {
  // A TMDB search page has up to 20 results. Do not skip the same hard-fact check
  // for crowded names such as Eli or The Interview merely because there are 13+.
  if (!bookmarkSeconds || candidates.length < 2 || candidates.length > 20) return candidates;
  const kept = [];
  for (const candidate of candidates) {
    const minutes = await runtime(String(candidate.id));
    if (!minutes || minutes * 60 * 1.05 + 300 >= bookmarkSeconds) kept.push(candidate);
  }
  return kept.length ? kept : candidates;
}

// Your decision, 24 October 2026 ("Netflix title + clear winner"): when no hard fact
// splits same-named titles, take the only one Netflix's reports can be, and only when
// it has at least ten times the TMDB votes of every other candidate.
const CLEAR_WINNER_VOTE_RATIO = 10;
const CLEAR_WINNER_MIN_VOTES = 50;

export function clearReportedWinner(candidates, mediaType, catalogue) {
  if (candidates.length < 2 || !catalogue.reportedCandidates) return null;
  const reported = catalogue.reportedCandidates(mediaType, candidates);
  if (reported.length !== 1) return null;
  return isClearWinner(reported[0], candidates) ? reported[0] : null;
}

/** Whether one candidate has at least 50 TMDB votes and ten times those of every other. */
export function isClearWinner(winner, candidates) {
  const votes = Number(winner.vote_count || 0);
  return votes >= CLEAR_WINNER_MIN_VOTES
    && candidates.every((candidate) => candidate === winner || votes >= CLEAR_WINNER_VOTE_RATIO * Number(candidate.vote_count || 0));
}

function candidateTitle(candidate, mediaType) {
  return mediaType === "tv" ? candidate.name : candidate.title;
}

const ROMAN = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const CARDINAL = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40,
  fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

// "&" and "and", and a trailing sequel numeral ("Ghostbusters II"), are the same title.
function exactTitleKey(value = "", normalizeCardinal = true) {
  let key = titleKey(String(value || "").replace(/&/g, " and "));
  if (normalizeCardinal) key = key.replace(/^([a-z]+)(?: ([a-z]+))?(?= )/, (full, first, second) => {
      const number = CARDINAL[first];
      if (!number) return full;
      if (number >= 20 && number % 10 === 0 && CARDINAL[second] < 10) return String(number + CARDINAL[second]);
      return `${number}${second ? ` ${second}` : ""}`;
    });
  return key.replace(/ (ii|iii|iv|v|vi|vii|viii|ix|x)$/, (_, numeral) => ` ${ROMAN[numeral]}`);
}

function exactCandidates(results = [], query, mediaType) {
  const find = (normalizeCardinal) => results.filter((candidate) => (candidate.media_type || mediaType) === mediaType
    && [candidateTitle(candidate, mediaType), mediaType === "tv" ? candidate.original_name : candidate.original_title]
      .some((title) => title && exactTitleKey(title, normalizeCardinal) === exactTitleKey(query, normalizeCardinal)));
  const literal = find(false);
  return literal.length ? literal : find(true);
}

function containsTitleWords(title, query) {
  const words = exactTitleKey(query).split(" ").filter(Boolean);
  if (!words.length) return false;
  let next = 0;
  for (const word of exactTitleKey(title).split(" ")) if (word === words[next]) next += 1;
  return next === words.length;
}

const COUNTRY_SUFFIXES = { us: "US", usa: "US", uk: "GB", au: "AU", ca: "CA", nz: "NZ", ie: "IE" };

// Netflix's "(U.S.)" or "(UK)" after a title names the country it was made in.
function countrySuffix(value = "") {
  const found = /\s*\(([a-z.]+)\)\s*$/i.exec(String(value || ""));
  const code = found && COUNTRY_SUFFIXES[found[1].replace(/\./g, "").toLowerCase()];
  return code ? { code, index: found.index } : null;
}

export function candidateYear(candidate = {}) {
  return String(candidate.release_date || candidate.first_air_date || "").slice(0, 4);
}

export function watchYear(watchedAt = "") {
  return String(watchedAt || "").slice(0, 4);
}

// When several TMDB titles share an exact name, prefer the one whose release/air
// year matches the Netflix watch year. Only auto-resolve when that year is unique.
export function pickByWatchYear(candidates = [], watchedAt = "") {
  const year = watchYear(watchedAt);
  if (!/^\d{4}$/.test(year) || candidates.length < 2) return null;
  const matched = candidates.filter((candidate) => candidateYear(candidate) === year);
  return matched.length === 1 ? matched[0] : null;
}

// A title first released after the watch year cannot be what was watched. Undated
// candidates are unknown, so any of them keeps the full list in place.
export function releasedByWatchYear(candidates = [], watchedAt = "") {
  const year = watchYear(watchedAt);
  if (!/^\d{4}$/.test(year) || candidates.length < 2) return candidates;
  if (candidates.some((candidate) => !/^\d{4}$/.test(candidateYear(candidate)))) return candidates;
  const released = candidates.filter((candidate) => candidateYear(candidate) <= year);
  return released.length ? released : candidates;
}

// Used for a service whose titles say nothing about Netflix's reports.
export const NO_CATALOGUE = Object.freeze({
  has: () => false, aliases: () => [], aliasMatches: () => [], showPrefix: () => "",
  rankCandidates: (title, mediaType, candidates = []) => [...candidates].sort((a, b) => Number(b.popularity || 0) - Number(a.popularity || 0)),
});

/**
 * One matching run. Lookups are remembered for its lifetime, so make a new one per
 * import or chunk. `referencesFor(showTitle)` returns the "season:episode" pairs the
 * service names for a show, which rule out same-named shows without them.
 */
export function createTitleMatcher({
  catalogue = NO_CATALOGUE,
  referencesFor = () => null,
  search = searchTmdb,
  getSeasonLists = getTmdbShowSeasonLists,
  getEpisodeAliases = getNetflixEpisodeAliases,
  getMovieRuntime = tmdbMovieRuntime,
  getAlternativeTitles = getTmdbAlternativeTitles,
} = {}) {
  const cache = new Map();
  const searchCache = new Map();
  const showSeasonCache = new Map();
  const aliasCache = new Map();
  const runtimeCache = new Map();
  const structureCache = new Map();
  const alternativeTitleCache = new Map();

  async function runtimeOnce(id) {
    if (!runtimeCache.has(id)) runtimeCache.set(id, await getMovieRuntime(id).catch(() => null));
    return runtimeCache.get(id);
  }
  async function searchOnce(query, mediaType) {
    const key = `${mediaType}:${titleKey(query)}`;
    if (!searchCache.has(key)) searchCache.set(key, await search({ query, mediaType }));
    return searchCache.get(key);
  }
  async function seasonsOnce(id) {
    if (!showSeasonCache.has(id)) showSeasonCache.set(id, await getSeasonLists({ tmdbId: id, lane: "sync" }));
    return showSeasonCache.get(id);
  }
  async function aliasedSeasons(id, lists) {
    if (!aliasCache.has(id)) aliasCache.set(id, await getEpisodeAliases({ tmdbId: id, tmdbLists: lists }));
    return aliasCache.get(id);
  }
  async function structureMatch(showTitle, candidates) {
    const cacheKey = `${titleKey(showTitle)}|${candidates.map((candidate) => candidate.id).join(",")}`;
    if (!structureCache.has(cacheKey)) structureCache.set(cacheKey, await showsWithEpisodes(candidates, referencesFor(showTitle), seasonsOnce));
    return structureCache.get(cacheKey);
  }
  // Netflix's name is one TMDB records for the title ("Mako Mermaids" for Mako: Island
  // of Secrets, "Daniel Tiger's Neighbourhood"). Only the top search results are checked.
  async function alternativeTitleMatches(pool, query, mediaType) {
    const key = exactTitleKey(query);
    const found = [];
    for (const candidate of pool.slice(0, ALTERNATIVE_TITLE_CANDIDATES)) {
      const cacheKey = `${mediaType}:${candidate.id}`;
      if (!alternativeTitleCache.has(cacheKey)) {
        alternativeTitleCache.set(cacheKey, await getAlternativeTitles({ mediaType, tmdbId: candidate.id }).catch(() => []));
      }
      if (alternativeTitleCache.get(cacheKey).some((title) => exactTitleKey(title) === key)) found.push(candidate);
    }
    return found;
  }
  async function titleCandidatesOnce(query, mediaType) {
    const id = `${mediaType}:${titleKey(query)}`;
    if (!cache.has(id)) {
      // TMDB finds nothing for "Beauty and the Beast (2017)"; the year is applied per row.
      const result = await searchOnce(query.replace(/\s*\(\d{4}\)\s*$/, ""), mediaType);
      let pool = (result.results || []).filter((candidate) => (candidate.media_type || mediaType) === mediaType);
      let matches = exactCandidates(pool, query, mediaType);
      const references = mediaType === "tv" && referencesFor(query);
      const present = matches.length === 1 && references?.size
        ? new Set(episodesInLists(await seasonsOnce(String(matches[0].id))).map((episode) => `${episode.season_number}:${episode.episode_number}`)) : null;
      // An exact namesake missing explicit CSV coordinates is not the whole search:
      // Netflix's recorded alias may name the other show (The Golden Hour / Het gouden uur).
      // Empty metadata cannot establish that contradiction. Retain the original candidate.
      if (!matches.length || (present?.size && [...references].some((reference) => !present.has(reference)))) {
        const aliases = catalogue.aliases(query, mediaType);
        for (const alias of aliases.slice(0, 3)) {
          const alternate = await searchOnce(alias, mediaType);
          pool.push(...(alternate.results || []).filter((candidate) => (candidate.media_type || mediaType) === mediaType));
        }
        pool = [...new Map(pool.map((candidate) => [String(candidate.id), candidate])).values()];
        // Incomplete alias searches may supply suggestions but cannot auto-resolve.
        if (aliases.length <= 3) matches = [...new Map([...matches, ...catalogue.aliasMatches(query, mediaType, pool)]
          .map((candidate) => [String(candidate.id), candidate])).values()];
      }
      if (!matches.length) {
        // TMDB finds "Kate & Mim-Mim" but nothing for Netflix's "Kate and Mim-Mim".
        const swapped = /&/.test(query) ? query.replace(/\s*&\s*/g, " and ") : query.replace(/\s+and\s+/gi, " & ");
        if (swapped !== query) {
          const alternate = await searchOnce(swapped, mediaType);
          pool.push(...(alternate.results || []).filter((candidate) => (candidate.media_type || mediaType) === mediaType));
          pool = [...new Map(pool.map((candidate) => [String(candidate.id), candidate])).values()];
          matches = exactCandidates(pool, query, mediaType);
        }
      }
      if (!matches.length) matches = await alternativeTitleMatches(pool, query, mediaType);
      const widen = async (bare) => {
        const found = ((await searchOnce(bare, mediaType)).results || []).filter((candidate) => (candidate.media_type || mediaType) === mediaType);
        pool = [...new Map([...pool, ...found].map((candidate) => [String(candidate.id), candidate])).values()];
        return exactCandidates(pool, bare, mediaType);
      };
      // "Shameless (U.S.)" is the same name made in that country (the US 2011 show, not the
      // British 2004 one); a candidate with no recorded country never qualifies.
      const country = countrySuffix(query);
      if (!matches.length && country) {
        matches = (await widen(query.slice(0, country.index).trim()))
          .filter((candidate) => (candidate.origin_country || []).includes(country.code));
      }
      // TMDB names it "Dublin Murders" and finds nothing for Netflix's "The Dublin Murders".
      if (!matches.length && /^the\s+\S/i.test(query)) matches = await widen(query.replace(/^the\s+/i, ""));
      // The reverse spelling also occurs ("Swan Princess: A Royal Family Tale").
      if (!matches.length && !/^the\s+/i.test(query)) matches = await widen(`The ${query}`);
      const evidenceCandidates = [...new Map([...matches, ...pool.filter((candidate) =>
        String(candidateTitle(candidate, mediaType) || "").split(":").some((segment) => exactTitleKey(segment) === exactTitleKey(query))
          || containsTitleWords(candidateTitle(candidate, mediaType), query))]
        .map((candidate) => [String(candidate.id), candidate])).values()];
      cache.set(id, { matches: catalogue.rankCandidates(query, mediaType, matches),
        evidenceCandidates,
        suggestions: catalogue.rankCandidates(query, mediaType, pool).slice(0, 8) });
    }
    return cache.get(id);
  }
  // A longer provider name may contain the service's shorter name. Suggestions can
  // establish identity only through the same multi-episode evidence as exact names.
  async function showEvidence(showTitle, parts) {
    return resolveShowEvidence(parts, (await titleCandidatesOnce(showTitle, "tv")).evidenceCandidates, seasonsOnce);
  }

  // The show a title names when several share it. `matches` are released, same-named shows.
  async function pickShow(showTitle, matches, evidence = null) {
    if (evidence?.candidate) return evidence.candidate;
    if (matches.length === 1) return matches[0];
    if (matches.length < 2) return null;
    return await structureMatch(showTitle, matches) || clearReportedWinner(matches, "tv", catalogue);
  }

  /**
   * The episodes one title names in a show. `episodes` is set only when every one is
   * certain; otherwise `matches` holds what fits equally well. `learnSeason` maps a
   * service season that has another number on TMDB, `learnLabel` a named release batch.
   */
  async function resolveEpisodes(showId, wanted, { learnSeason = () => null, learnLabel = () => null } = {}) {
    let lists = await seasonsOnce(showId);
    const part = { ...wanted };
    const { episodeTitle, showTitle } = part;
    if (part.seasonHint == null && episodeTitle.includes(":")) {
      const labelled = learnLabel(lists);
      if (labelled != null) part.seasonHint = labelled;
    }
    let resolved = rowEpisodes(lists, part);
    if (!resolved.episodes && !resolved.matches.length) {
      lists = await aliasedSeasons(showId, lists);
      resolved = rowEpisodes(lists, part);
    }
    if (!resolved.episodes && !resolved.matches.length && part.seasonHint != null) {
      const mapped = learnSeason(part.seasonHint, lists);
      // The service's own episode numbers follow its numbering, so they are not used here.
      const remapped = mapped == null ? null : rowEpisodes(lists, { episodeTitle, showTitle, seasonHint: mapped });
      if (remapped?.episodes) resolved = remapped;
    }
    let crossSeason = false;
    if (!resolved.episodes && !resolved.matches.length && part.episodeHint == null && !String(episodeTitle).includes("/")) {
      const loose = looseEpisodeMatch(lists, part);
      if (loose) {
        resolved = { episodes: [loose.episode], matches: [] };
        crossSeason = loose.crossSeason;
      }
    }
    return { ...resolved, lists, seasonHint: part.seasonHint, crossSeason };
  }

  return {
    titleCandidates: titleCandidatesOnce,
    seasons: seasonsOnce,
    loadedSeasons: (id) => showSeasonCache.get(id) || [],
    aliasedSeasons,
    longEnough: (candidates, bookmarkSeconds) => moviesLongEnough(candidates, bookmarkSeconds, runtimeOnce),
    showEvidence,
    pickShow,
    resolveEpisodes,
  };
}
