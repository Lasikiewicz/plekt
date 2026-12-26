import { db } from "../../db.js";
import { episodesInLists } from "../netflixEpisodes.js";
import { supportsEpisode } from "./episodeNames.js";
import { episodeEntry } from "./itemMatcher.js";
import { saveMatchResult } from "./matchStore.js";
import { episodesByNumber } from "./netflixNumbers.js";

// Finds the episode of waiting Netflix items from Netflix's own numbering (netflixNumbers.js): those only
// called "Episode 5", and those with a name TMDB does not have. A sure answer is saved as the match.
// A likely one is stored as `guess`, which the user confirms on the review page (review.js, useSuggestions).
const NUMBER_ONLY = /^episode\s+(\d{1,4})$/i;

/** The 5 of "Episode 5", or null for a real name. */
export const plainNumber = (episodeTitle) => Number(String(episodeTitle || "").trim().match(NUMBER_ONLY)?.[1]) || null;

/** Netflix items that are only a number share this when they belong to one season. */
export function seasonBlock({ service, serviceItemId, episodeTitle, season }) {
  const number = plainNumber(episodeTitle);
  return service === "netflix" && number && season === null && /^\d{1,15}$/.test(serviceItemId) ? String(Number(serviceItemId) - number) : "";
}

const selectShow = db.prepare(`SELECT id, status, service_item_id, episode_title, season, watched_at, match_json, suggestions_json FROM companion_observations
  WHERE service = ? AND title = ? AND kind = 'episode' AND content_type IN ('main', 'unknown') AND status <> 'dismissed'`);
const saveGuess = db.prepare(`UPDATE companion_observations SET suggestions_json = @suggestions, revision = revision + 1, updated_at = @now
  WHERE id = @id AND status = 'needs_review' AND match_json IS NULL AND suggestions_json = @before`);

/** `episodeLists(tmdbId)` gives a show's seasons. An item watched more than once counts with its latest watch. Returns the statuses it saved. */
export async function matchByNumbers(service, title, episodeLists, now = Date.now()) {
  const saved = [];
  if (service !== "netflix") return saved;
  const rows = selectShow.all(service, title).filter((row) => /^\d{1,15}$/.test(row.service_item_id)).sort((a, b) => a.watched_at - b.watched_at)
    .map((row) => ({ ...row, match: JSON.parse(row.match_json || "null"), suggestions: JSON.parse(row.suggestions_json || "null") }));
  const waiting = rows.filter((row) => !row.match && row.status === "needs_review" && row.suggestions?.show && row.watched_at);
  for (const group of Map.groupBy(waiting, (row) => row.suggestions.show.tmdbId).values()) {
    const { show } = group[0].suggestions;
    const items = new Map();
    for (const row of rows) {
      const [episode, second] = row.match?.tmdbId === show.tmdbId ? row.match.episodes || [] : [];
      if (episode && !second) items.set(row.service_item_id, { season: episode.season, episode: episode.episode });
      else if (group.includes(row)) items.set(row.service_item_id, { number: plainNumber(row.episode_title) || undefined });
      else continue;
      Object.assign(items.get(row.service_item_id), { id: Number(row.service_item_id), watchedAt: row.watched_at });
    }
    const found = episodesByNumber([...items.values()], episodesInLists(await episodeLists(show.tmdbId)));
    for (const row of group) {
      const { episode, certain } = found.get(Number(row.service_item_id)) || {};
      // A likely episode whose name says the same is sure.
      if (certain || (episode && !plainNumber(row.episode_title) && supportsEpisode(row.episode_title, title, episode))) {
        const status = saveMatchResult.immediate(row.id, { match: { ...show, mediaType: "episode", episodes: [episodeEntry(episode)] } }, now, "needs_review");
        if (status) saved.push(status);
        continue;
      }
      const { guess: _old, ...rest } = row.suggestions;
      const suggestions = JSON.stringify(episode ? { ...rest, guess: episodeEntry(episode) } : rest);
      if (suggestions !== row.suggestions_json) saveGuess.run({ id: row.id, suggestions, before: row.suggestions_json, now });
    }
  }
  return saved;
}
