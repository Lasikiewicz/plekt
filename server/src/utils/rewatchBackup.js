// Full-backup collections for show rewatch mode. backup.js passes its own
// rawCollection builder in so this module needs no backup.js import.
// Restored targets are quarantined: remote servers did not roll back with the
// backup, so no restored reset or restore may be sent before a fresh read.
const RUN_COLUMNS = ["request_id", "show_key", "show_title", "show_title_key", "show_imdb_id", "show_tmdb_id", "show_tvdb_id", "scope", "scope_season", "scope_episode", "include_specials", "status", "original_episode_count", "started_at", "ended_at", "revision", "created_at", "updated_at"];
const EPISODE_COLUMNS = ["run_id", "episode_key", "show_key", "show_title_key", "show_imdb_id", "show_tmdb_id", "show_tvdb_id", "imdb_id", "tmdb_id", "tvdb_id", "title", "episode_title", "season", "episode", "sort_order", "status", "completed_at", "watch_ref", "progress_snapshot_json", "progress_snapshot_source", "progress_snapshot_revision", "progress_snapshot_at", "created_at", "updated_at"];
const TARGET_COLUMNS = ["run_id", "episode_key", "provider", "connection_id", "server_id", "account_id", "item_id", "mapping_json", "baseline", "original_watched", "original_observed_at", "original_watched_at", "original_resume_ms", "latest_watched", "latest_observed_at", "desired_state", "operation", "status", "settlement", "generation", "attempts", "error", "echo_expires_at", "progress_status", "progress_error", "quarantined_at", "settled_at", "created_at", "updated_at"];

export function quarantineRestoredTargetRow(row, now = Date.now()) {
  if (row.settlement != null) return row;
  return {
    ...row,
    status: row.status === "in_flight" ? "uncertain" : row.status,
    generation: Number(row.generation || 0) + 1,
    quarantined_at: now,
  };
}

export function rewatchBackupCollections(rawCollection) {
  const episodes = rawCollection("rewatch_episodes", "rowid", EPISODE_COLUMNS);
  episodes.numericKey = true;
  const episodeRow = episodes.dataToRow;
  episodes.dataToRow = (id, data) => {
    const rowid = Number(id);
    if (!Number.isSafeInteger(rowid) || rowid < 1) throw new Error("A rewatch_episodes backup document has an invalid rowid");
    return episodeRow(rowid, data);
  };
  const targets = rawCollection("rewatch_targets", "id", TARGET_COLUMNS);
  const targetRow = targets.dataToRow;
  targets.dataToRow = (id, data) => quarantineRestoredTargetRow(targetRow(id, data));
  return {
    rewatchRuns: rawCollection("rewatch_runs", "id", RUN_COLUMNS),
    rewatchEpisodes: episodes,
    rewatchTargets: targets,
  };
}
