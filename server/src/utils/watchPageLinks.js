// Read-only. What the Check my library rows need to link each title to its page.
// An episode's own tmdb_id/tvdb_id identify the episode, so the show's ids come
// from the same provider-aware grouping the dashboard's history links use.

import { db } from "../db.js";
import {
  canonicalShowTitleKey, dedupeHistoryYielding, getCachedHistory, groupShowRowsYielding,
  isPlektTrackedWatchRow, normalizeMediaType,
} from "./dataRepo.js";
import { previewShowLookup } from "./historyCacheState.js";

// Returns (watch id) => the row's `page` fields, or null when the watch is gone.
export async function watchPageLinker() {
  const episodes = (await getCachedHistory()).filter((row) => row.media_type === "episode" && isPlektTrackedWatchRow(row));
  const showOf = previewShowLookup(await groupShowRowsYielding(await dedupeHistoryYielding(episodes), { ownEpisodes: false }), canonicalShowTitleKey);
  const select = db.prepare("SELECT id, title, show_title, media_type, season, episode, tmdb_id FROM watch_history WHERE id = ?");
  return (id) => {
    const row = select.get(id);
    if (!row) return null;
    if (normalizeMediaType(row.media_type) !== "episode") return { media_type: "movie", tmdb_id: row.tmdb_id || null };
    const show = showOf(row);
    return { media_type: "episode", show_tmdb_id: show?.tmdb_id || null, show_tvdb_id: show?.tvdb_id || null };
  };
}
