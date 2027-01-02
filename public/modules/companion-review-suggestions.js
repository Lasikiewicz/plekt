// Pure helpers for the Companion Choose match dialog: splitting multi-part episode titles,
// suggesting close episode matches (exact and fuzzy/typo), and filtering long episode lists.
import { code } from "./companion-review-issues.js?v=2.8.0.0.12";

const ARTICLES = new Set(["a", "an", "the"]);
const SUGGESTION_MIN_SCORE = 0.65;
const PREFER_SEASON_MARGIN = 0.08;
const WORD_FUZZY_MIN = 0.6;
const GENERIC_EPISODE = /^\s*(?:episode|part|chapter)\s+\d+\s*$/i;

function rawWords(text) {
  return String(text || "")
    .replace(/^\s*(?:S\d+\.?\s*E\d+\s*[∙·:.-]|\d{1,3}\.)\s*/iu, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/(?<=[\p{L}\p{N}])['’]s\b/gu, "")
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Splits multi-segment titles like "Part A / Part B" while preserving numeric slashes like "24/7". */
export function splitEpisodeSegments(episodeTitle) {
  const trimmed = String(episodeTitle || "").trim();
  if (!trimmed) return [];
  if (!trimmed.includes("/")) return [trimmed];
  const parts = trimmed.split(/\s*\/\s*/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1 && parts.every((part) => /\p{L}.*\p{L}/u.test(part))) return parts;
  return [trimmed];
}

/** Normalises an episode title into words, stripping a leading show prefix and articles. */
export function normalizeEpisodeText(text, showTitle = "") {
  let tokens = rawWords(text);
  const show = rawWords(showTitle);
  if (
    show.length > 0 &&
    tokens.length > show.length &&
    show.every((word, index) => tokens[index] === word || (index === show.length - 1 && tokens[index] === `${word}s`))
  ) {
    tokens = tokens.slice(tokens[show.length] === "presents" ? show.length + 1 : show.length);
  }
  const core = tokens.filter((word) => !ARTICLES.has(word));
  return { all: tokens, core: core.length ? core : tokens };
}

export function levenshtein(left, right) {
  if (left === right) return 0;
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  const a = left.length <= right.length ? left : right;
  const b = left.length <= right.length ? right : left;
  let prev = Array.from({ length: a.length + 1 }, (_, index) => index);
  let curr = new Array(a.length + 1);
  for (let row = 1; row <= b.length; row += 1) {
    curr[0] = row;
    for (let col = 1; col <= a.length; col += 1) {
      const cost = a[col - 1] === b[row - 1] ? 0 : 1;
      curr[col] = Math.min(prev[col] + 1, curr[col - 1] + 1, prev[col - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[a.length];
}

function charSimilarity(left, right) {
  const maxLength = Math.max(left.length, right.length);
  if (!maxLength) return 1;
  return 1 - levenshtein(left, right) / maxLength;
}

function wordSimilarity(left, right) {
  if (left === right) return 1;
  if (Math.min(left.length, right.length) < 4) return 0;
  const similarity = charSimilarity(left, right);
  return similarity >= WORD_FUZZY_MIN ? similarity : 0;
}

function buildTokenWeights(episodes, showTitle) {
  const count = episodes.length;
  if (count < 4) return null;
  const frequencies = new Map();
  for (const episode of episodes) {
    const unique = new Set(normalizeEpisodeText(episode.title, showTitle).core);
    for (const word of unique) frequencies.set(word, (frequencies.get(word) || 0) + 1);
  }
  const weights = new Map();
  for (const [word, frequency] of frequencies) {
    weights.set(word, Math.log((count + 1) / (frequency + 1)) + 0.35);
  }
  weights.defaultWeight = Math.log(count + 1) + 0.35;
  return weights;
}

function weightedTokenScore(leftTokens, rightTokens, weights) {
  if (!leftTokens.length || !rightTokens.length) return 0;
  const weightOf = (word) => (weights ? weights.get(word) ?? weights.defaultWeight : 1);
  const coverage = (from, against) => {
    let matched = 0;
    let total = 0;
    for (const word of from) {
      const weight = weightOf(word);
      total += weight;
      let best = 0;
      for (const candidate of against) {
        const similarity = wordSimilarity(word, candidate);
        if (similarity > best) best = similarity;
        if (best === 1) break;
      }
      matched += weight * best;
    }
    return total ? matched / total : 0;
  };
  const forward = coverage(leftTokens, rightTokens);
  const backward = coverage(rightTokens, leftTokens);
  return forward + backward ? (2 * forward * backward) / (forward + backward) : 0;
}

/** Scores how closely a sent segment matches a candidate episode title (0 to 1). */
export function scoreSegmentMatch(segment, episodeTitle, { showTitle = "", weights = null } = {}) {
  const seg = normalizeEpisodeText(segment, showTitle);
  const ep = normalizeEpisodeText(episodeTitle, showTitle);
  if (!seg.core.length || !ep.core.length) return 0;

  const segJoined = seg.core.join(" ");
  const epJoined = ep.core.join(" ");
  if (segJoined === epJoined) return 1;
  if (seg.core.join("") === ep.core.join("")) return 0.98;

  const segNumbers = seg.core.filter((word) => /^\d+$/.test(word));
  const epNumbers = ep.core.filter((word) => /^\d+$/.test(word));
  if ((segNumbers.length || epNumbers.length) && segNumbers.join(" ") !== epNumbers.join(" ")) {
    const segWords = seg.core.filter((word) => !/^\d+$/.test(word)).join(" ");
    const epWords = ep.core.filter((word) => !/^\d+$/.test(word)).join(" ");
    if (segWords === epWords) return 0;
  }

  const tokenScore = weightedTokenScore(seg.core, ep.core, weights);
  const stringScore = charSimilarity(segJoined, epJoined);
  if (tokenScore < 0.5 && stringScore < 0.82) return 0;
  return 0.7 * tokenScore + 0.3 * stringScore;
}

const episodeKey = (episode) => `${episode.season}:${episode.episode}`;

function compareRanked(preferredSeason) {
  return (left, right) => {
    if (Math.abs(right.score - left.score) > 0.001) return right.score - left.score;
    const leftPreferred = preferredSeason != null && left.episode.season === preferredSeason ? 1 : 0;
    const rightPreferred = preferredSeason != null && right.episode.season === preferredSeason ? 1 : 0;
    if (rightPreferred !== leftPreferred) return rightPreferred - leftPreferred;
    return left.episode.season - right.episode.season || left.episode.episode - right.episode.episode;
  };
}

function pickBestCandidate(query, episodes, { preferredSeason, showTitle, weights, usedKeys }) {
  const scored = episodes
    .filter((episode) => !usedKeys.has(episodeKey(episode)) && String(episode.title || "").trim())
    .map((episode) => ({
      episode,
      score: scoreSegmentMatch(query, episode.title, { showTitle, weights }),
    }))
    .filter((entry) => entry.score >= SUGGESTION_MIN_SCORE);

  if (!scored.length) return null;

  const inPreferred = preferredSeason != null
    ? scored.filter((entry) => entry.episode.season === preferredSeason).sort(compareRanked(preferredSeason))
    : [];
  const allRanked = [...scored].sort(compareRanked(preferredSeason));
  const bestPreferred = inPreferred[0] || null;
  const bestAny = allRanked[0];

  if (bestPreferred && bestPreferred.score >= 0.99) return { best: bestPreferred, allRanked };
  if (bestPreferred && bestAny.score - bestPreferred.score <= PREFER_SEASON_MARGIN) return { best: bestPreferred, allRanked };
  return { best: bestAny, allRanked };
}

/**
 * Computes suggested TMDB episodes for a Companion review item.
 * Splits "/" double-episodes, scores exact and fuzzy/typo matches in the preferred season first,
 * and falls back across other seasons when no strong match exists in the default season.
 */
export function suggestEpisodesForItem({ item, episodes = [], preferredSeason = null, showTitle = "" }) {
  const episodeTitle = String(item?.episodeTitle || "").trim();
  const effectiveShowTitle = showTitle || item?.title || "";
  const segments = splitEpisodeSegments(episodeTitle);
  const isSplit = segments.length > 1;
  if (!episodes.length) return { segments, isSplit, suggestions: [] };

  const weights = buildTokenWeights(episodes, effectiveShowTitle);
  const suggestions = [];
  const usedKeys = new Set();

  if (episodeTitle && !GENERIC_EPISODE.test(episodeTitle)) {
    // If TMDB lists the combined title as a single episode, prefer that direct match first.
    if (isSplit) {
      const combined = pickBestCandidate(episodeTitle, episodes, { preferredSeason, showTitle: effectiveShowTitle, weights, usedKeys });
      if (combined && combined.best.score >= 0.98) {
        return {
          segments,
          isSplit,
          suggestions: [{
            episode: combined.best.episode,
            score: combined.best.score,
            segment: episodeTitle,
            exact: true,
            fromGuess: false,
            preselect: true,
          }],
        };
      }
    }

    for (const segment of segments) {
      if (GENERIC_EPISODE.test(segment)) continue;
      const picked = pickBestCandidate(segment, episodes, { preferredSeason, showTitle: effectiveShowTitle, weights, usedKeys });
      if (!picked) continue;
      const { best, allRanked } = picked;
      usedKeys.add(episodeKey(best.episode));
      const exact = best.score >= 0.98;
      const closeRunnerUp = !isSplit && !exact
        ? allRanked.find((entry) => episodeKey(entry.episode) !== episodeKey(best.episode) && best.score - entry.score <= 0.06 && entry.score >= 0.72)
        : null;
      suggestions.push({
        episode: best.episode,
        score: best.score,
        segment,
        exact,
        fromGuess: false,
        preselect: !closeRunnerUp,
      });
      if (closeRunnerUp) {
        usedKeys.add(episodeKey(closeRunnerUp.episode));
        suggestions.push({
          episode: closeRunnerUp.episode,
          score: closeRunnerUp.score,
          segment,
          exact: false,
          fromGuess: false,
          preselect: false,
        });
      }
    }
  }

  if (!suggestions.length && item?.suggestions?.guess) {
    const { season, episode } = item.suggestions.guess;
    const found = episodes.find((entry) => entry.season === season && entry.episode === episode);
    if (found) {
      suggestions.push({
        episode: found,
        score: 0.75,
        segment: "",
        exact: false,
        fromGuess: true,
        preselect: true,
      });
    }
  }

  return { segments, isSplit, suggestions };
}

function episodeSearchHaystack(episode) {
  const title = String(episode.title || "");
  const normalizedTitle = rawWords(title).join(" ");
  const epCode = code(episode.season, episode.episode).toLowerCase();
  const paddedEp = String(episode.episode).padStart(2, "0");
  return [
    title.toLowerCase(),
    normalizedTitle,
    epCode,
    `s${episode.season}e${episode.episode}`,
    `e${episode.episode}`,
    `e${paddedEp}`,
    `${episode.season}x${episode.episode}`,
    `${episode.season}x${paddedEp}`,
    String(episode.episode),
  ].join(" ");
}

/** Filters episodes by title or number in the selected season, falling back to all seasons if needed. */
export function filterEpisodes(episodes = [], { season, query = "" } = {}) {
  const inSeason = episodes.filter((episode) => episode.season === season);
  const trimmed = String(query || "").trim();
  if (!trimmed) return { episodes: inSeason, crossSeason: false };

  const terms = trimmed
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return { episodes: inSeason, crossSeason: false };

  const matches = (episode) => {
    const haystack = episodeSearchHaystack(episode);
    return terms.every((term) => haystack.includes(term));
  };

  const seasonMatches = inSeason.filter(matches);
  if (seasonMatches.length) return { episodes: seasonMatches, crossSeason: false };

  const allMatches = episodes.filter(matches);
  return { episodes: allMatches, crossSeason: allMatches.length > 0 };
}
