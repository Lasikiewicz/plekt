// Which episode watches have no real episode name, and the same counted per show
// for Check my library, where Fix Match rematches a whole show.
import { canonicalTitleKey, showTitleFrom } from "./mediaRecordIdentity.js";

export const EPISODE_TITLE_PLACEHOLDER_SQL = `(
  episode_title IS NULL
  OR TRIM(episode_title) = ''
  OR (TRIM(episode_title) NOT GLOB '*[^0-9]*')
  OR LOWER(TRIM(episode_title)) = 'episode'
  OR (
    LOWER(TRIM(episode_title)) GLOB 'episode [0-9]*'
    AND SUBSTR(TRIM(episode_title), 9) <> ''
    AND SUBSTR(TRIM(episode_title), 9) NOT GLOB '*[^0-9]*'
  )
)`;
export const EPISODE_TITLE_ACTIONABLE_SQL = `(episode_title_status IS NULL OR episode_title_status IN ('missing', 'retryable_error')) AND ${EPISODE_TITLE_PLACEHOLDER_SQL}`;

// One entry per show, most missing names first. `showGroupKeys` keeps same-named
// shows with different ids apart; each entry carries one of its records for Fix Match.
export function listEpisodeTitleGapShows(database, showGroupKeys) {
  const missing = new Set(database.prepare(`SELECT id FROM watch_history WHERE media_type = 'episode' AND ${EPISODE_TITLE_ACTIONABLE_SQL}`).all().map((row) => row.id));
  if (!missing.size) return [];
  const rows = database.prepare("SELECT * FROM watch_history WHERE media_type = 'episode'").all();
  const groupKeys = showGroupKeys(rows);
  const shows = new Map();
  for (const row of rows) {
    if (!missing.has(row.id)) continue;
    const title = showTitleFrom(row.show_title || row.title) || row.title || "Unknown show";
    const key = groupKeys.get(row) ?? canonicalTitleKey(title);
    if (!shows.has(key)) shows.set(key, { id: row.id, show_title: title, tvdb_id: row.tvdb_id || "", count: 0 });
    const show = shows.get(key);
    if (!show.tvdb_id && row.tvdb_id) Object.assign(show, { id: row.id, tvdb_id: row.tvdb_id });
    show.count += 1;
  }
  return [...shows.values()].sort((left, right) => right.count - left.count || left.show_title.localeCompare(right.show_title));
}
