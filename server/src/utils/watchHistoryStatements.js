// Shared prepared statements use db's per-user routing at execution time.
import { db } from "../db.js";

export const WATCH_COLUMNS = [
  "id", "title", "title_lower", "media_type", "watched_at", "source",
  "imdb_id", "tmdb_id", "tvdb_id", "season", "episode", "poster_url", "logo_url",
  "backdrop_url", "youtube_url", "sync_action", "sync_dispatch_telemetry", "sync_dispatch_json",
  "source_connection_id", "source_server_id", "media_key",
  "watch_provenance", "sync_match_ignored_at", "show_title", "show_title_lower", "episode_title", "episode_title_status",
  "episode_title_checked_at", "episode_title_resolution_error", "created_at", "updated_at",
];

export const insertWatchStmt = db.prepare(
  `INSERT INTO watch_history (${WATCH_COLUMNS.join(", ")})
   VALUES (${WATCH_COLUMNS.map((c) => "@" + c).join(", ")})`,
);
export const selectMoviesStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'movie'");
export const selectByIdStmt = db.prepare("SELECT * FROM watch_history WHERE id = ?");
export const selectByMediaKeyStmt = db.prepare("SELECT * FROM watch_history WHERE media_key = ?");
export const selectEpisodesByShowLowerStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND show_title_lower = ?");
export const selectAllEpisodesStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode'");
export const deleteByIdStmt = db.prepare("DELETE FROM watch_history WHERE id = ?");
export const selectPlaystateStmt = db.prepare("SELECT * FROM playstate WHERE media_key = ?");
export const updatePlaystateWatchedAtStmt = db.prepare("UPDATE playstate SET watched_at = ?, updated_at = ? WHERE media_key = ?");
export const deletePlaystateByKeyStmt = db.prepare("DELETE FROM playstate WHERE media_key = ?");
