-- Plembfin local SQLite schema.
-- Record ids are TEXT primary keys; provider ids ({imdb,tmdb,tvdb}) are flattened
-- to columns; timestamps are INTEGER ms (or ISO TEXT for watched_at, which is
-- compared lexicographically throughout).
-- Derived caches (history/movie/show summaries) have no tables on purpose:
-- a single long-lived process memoizes them in memory (see db.js dataVersion).

CREATE TABLE IF NOT EXISTS watch_history (
  id TEXT PRIMARY KEY,
  title TEXT,
  title_lower TEXT,
  media_type TEXT,
  watched_at TEXT,
  source TEXT,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  season INTEGER,
  episode INTEGER,
  poster_url TEXT,
  logo_url TEXT,
  backdrop_url TEXT,
  youtube_url TEXT,
  sync_action TEXT,
  sync_dispatch_telemetry TEXT,
  sync_dispatch_json TEXT,
  source_connection_id TEXT NOT NULL DEFAULT '',
  source_server_id TEXT NOT NULL DEFAULT '',
  sync_match_ignored_at INTEGER,
  watch_provenance TEXT,
  sync_retry_count INTEGER DEFAULT 0,
  sync_next_retry_at INTEGER DEFAULT 0,
  media_key TEXT,
  show_title TEXT,
  show_title_lower TEXT,
  episode_title TEXT,
  episode_title_status TEXT NOT NULL DEFAULT 'missing',
  episode_title_checked_at INTEGER,
  episode_title_resolution_error TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  history_day TEXT GENERATED ALWAYS AS (
    SUBSTR(COALESCE(watched_at, ''), 1, 10)
  ) VIRTUAL,
  history_daily_key TEXT GENERATED ALWAYS AS (
    CASE
      WHEN media_type = 'episode' THEN
        'episode|show:' || COALESCE(
          NULLIF(
            CASE
              WHEN COALESCE(show_title_lower, show_title, '') GLOB '* ([0-9][0-9][0-9][0-9])'
                THEN LOWER(TRIM(SUBSTR(COALESCE(show_title_lower, show_title, ''), 1, LENGTH(COALESCE(show_title_lower, show_title, '')) - 7)))
              ELSE LOWER(TRIM(COALESCE(show_title_lower, show_title, '')))
            END,
            ''
          ),
          NULLIF(
            CASE
              WHEN COALESCE(title_lower, title, '') GLOB '* ([0-9][0-9][0-9][0-9])'
                THEN LOWER(TRIM(SUBSTR(COALESCE(title_lower, title, ''), 1, LENGTH(COALESCE(title_lower, title, '')) - 7)))
              ELSE LOWER(TRIM(COALESCE(title_lower, title, '')))
            END,
            ''
          ),
          'unknown'
        )
        || '|s:' || COALESCE(CAST(season AS TEXT), 'unknown')
        || '|e:' || COALESCE(CAST(episode AS TEXT), 'unknown')
      WHEN media_type = 'movie' THEN
        'movie|' || COALESCE(
          NULLIF('imdb:' || COALESCE(imdb_id, ''), 'imdb:'),
          NULLIF('tmdb:' || COALESCE(tmdb_id, ''), 'tmdb:'),
          NULLIF('tvdb:' || COALESCE(tvdb_id, ''), 'tvdb:'),
          NULLIF(
            'title:' || CASE
              WHEN COALESCE(title_lower, title, '') GLOB '* ([0-9][0-9][0-9][0-9])'
                THEN LOWER(TRIM(SUBSTR(COALESCE(title_lower, title, ''), 1, LENGTH(COALESCE(title_lower, title, '')) - 7)))
              ELSE LOWER(TRIM(COALESCE(title_lower, title, '')))
            END,
            'title:'
          ),
          'unknown'
        )
      ELSE
        COALESCE(media_type, 'unknown') || '|' || COALESCE(
          NULLIF(
            CASE
              WHEN COALESCE(title_lower, title, '') GLOB '* ([0-9][0-9][0-9][0-9])'
                THEN LOWER(TRIM(SUBSTR(COALESCE(title_lower, title, ''), 1, LENGTH(COALESCE(title_lower, title, '')) - 7)))
              ELSE LOWER(TRIM(COALESCE(title_lower, title, '')))
            END,
            ''
          ),
          'unknown'
        )
    END
  ) VIRTUAL
);
CREATE INDEX IF NOT EXISTS idx_watch_history_watched_at ON watch_history(watched_at DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_watched_id ON watch_history(watched_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_type_watched ON watch_history(media_type, watched_at DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_type_watched_id ON watch_history(media_type, watched_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_watch_history_media_key ON watch_history(media_key);
-- Restored lost watches, asked for before every send (utils/lostWatchHolds.js).
CREATE INDEX IF NOT EXISTS idx_watch_history_restored_only ON watch_history(id) WHERE instr(sync_dispatch_telemetry, 'Details: Restored in Plekt only') > 0;
CREATE INDEX IF NOT EXISTS idx_watch_history_show_lower ON watch_history(show_title_lower);

CREATE TABLE IF NOT EXISTS show_merge_history (
  id TEXT PRIMARY KEY,
  source_title TEXT NOT NULL,
  target_title TEXT NOT NULL,
  rows_json TEXT NOT NULL,
  merged_at INTEGER NOT NULL,
  reverted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_show_merge_history_target ON show_merge_history(target_title, merged_at DESC);

CREATE TABLE IF NOT EXISTS playstate (
  media_key TEXT PRIMARY KEY,
  title TEXT,
  title_lower TEXT,
  media_type TEXT,
  state TEXT,
  watched_at TEXT,
  last_source TEXT,
  sources TEXT,            -- JSON array
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  season INTEGER,
  episode INTEGER,
  poster_url TEXT,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_playstate_state ON playstate(state);

-- Provider watched flags that need an administrator decision before they are
-- copied into canonical history. The normalized media payload is retained so
-- approving a review does not need the source server to repeat the original
-- library scan.
CREATE TABLE IF NOT EXISTS manual_watch_reviews (
  id TEXT PRIMARY KEY,
  media_key TEXT NOT NULL,
  source TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  server_id TEXT NOT NULL DEFAULT '',
  source_item_id TEXT,
  title TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'episode')),
  show_title TEXT,
  episode_title TEXT,
  season INTEGER,
  episode INTEGER,
  release_date TEXT,
  observed_watched_at TEXT,
  source_fingerprint TEXT NOT NULL,
  media_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
  decision_mode TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  -- Rewatch reviews only (migration 79 adds these and their partial unique
  -- index, which stays out of this file so older tables can upgrade first).
  rewatch_run_id TEXT,
  rewatch_episode_key TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_watch_reviews_media_key ON manual_watch_reviews(media_key);
CREATE INDEX IF NOT EXISTS idx_manual_watch_reviews_pending ON manual_watch_reviews(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS playback_progress (
  media_key TEXT PRIMARY KEY,
  title TEXT,
  media_type TEXT,
  source TEXT,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  season INTEGER,
  episode INTEGER,
  position_ms INTEGER,
  duration_ms INTEGER,
  progress REAL,
  updated_at INTEGER,
  sync_dispatch_telemetry TEXT,
  sync_dispatch_json TEXT,
  source_connection_id TEXT NOT NULL DEFAULT '',
  source_server_id TEXT NOT NULL DEFAULT '',
  episode_order TEXT
);
CREATE INDEX IF NOT EXISTS idx_playback_progress_updated ON playback_progress(updated_at DESC);

-- A compact durable journal for SSE consumers. Cache versions tell a browser
-- that something changed, while these rows identify the media item that can be
-- patched in place. The journal is intentionally append-only here; db.js
-- keeps it bounded as streams observe new changes.
CREATE TABLE IF NOT EXISTS live_change_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_table TEXT NOT NULL,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('upsert', 'delete')),
  media_key TEXT,
  record_id TEXT,
  media_type TEXT,
  title TEXT,
  show_title TEXT,
  season INTEGER,
  episode INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_change_events_created ON live_change_events(created_at, id);

-- Provider feed observations used to explain and rebuild the unified Up Next
-- projection. These rows are deliberately not canonical watch state: the
-- playstate/playback_progress tables remain authoritative.
CREATE TABLE IF NOT EXISTS up_next_provider_items (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  feed_kind TEXT NOT NULL CHECK (feed_kind IN ('resume', 'next_up')),
  provider_item_id TEXT NOT NULL,
  media_key TEXT,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'episode')),
  title TEXT,
  show_title TEXT,
  episode_title TEXT,
  season INTEGER,
  episode INTEGER,
  year INTEGER,
  air_date TEXT,
  poster_url TEXT,
  show_poster_url TEXT,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  show_imdb_id TEXT,
  show_tmdb_id TEXT,
  show_tvdb_id TEXT,
  provider_ids_json TEXT NOT NULL DEFAULT '{}',
  parent_provider_item_id TEXT,
  series_provider_item_id TEXT,
  position_ms INTEGER,
  duration_ms INTEGER,
  progress REAL,
  source_updated_at INTEGER,
  observed_at INTEGER NOT NULL,
  feed_generation INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  resolution_status TEXT NOT NULL DEFAULT 'resolved',
  last_error TEXT,
  PRIMARY KEY (provider, connection_id, feed_kind, provider_item_id)
);
-- idx_up_next_provider_items_feed (with connection_id) is created by migration 67.
CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_media_key
  ON up_next_provider_items(media_key);
CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_coordinate
  ON up_next_provider_items(media_type, season, episode);

-- A provider/feed generation is only made active after a complete successful
-- response. Failed or partial generations therefore cannot erase the last
-- usable observations.
CREATE TABLE IF NOT EXISTS up_next_provider_feed_state (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  feed_kind TEXT NOT NULL CHECK (feed_kind IN ('resume', 'next_up')),
  current_generation INTEGER NOT NULL DEFAULT 0,
  active_generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'succeeded', 'partial', 'failed')),
  started_at INTEGER,
  completed_at INTEGER,
  last_success_at INTEGER,
  item_count INTEGER NOT NULL DEFAULT 0,
  last_run_complete INTEGER NOT NULL DEFAULT 0,
  cursor_json TEXT,
  last_error TEXT,
  retry_after INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, connection_id, feed_kind)
);

-- Native Continue Watching detector snapshots are isolated from projection
-- feeds. Each row is scoped to one connection and stable native read scope.
CREATE TABLE IF NOT EXISTS up_next_removal_snapshots (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'silo')),
  connection_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'succeeded', 'failed', 'partial')),
  continuity_valid INTEGER NOT NULL DEFAULT 0,
  ids_json TEXT NOT NULL DEFAULT '[]',
  items_json TEXT NOT NULL DEFAULT '{}',
  scan_started_at INTEGER,
  last_success_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, connection_id)
);

CREATE TABLE IF NOT EXISTS up_next_removal_jobs (
  id TEXT PRIMARY KEY,
  dismissal_id TEXT NOT NULL,
  dismissal_at INTEGER NOT NULL,
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  source_provider TEXT NOT NULL DEFAULT '',
  source_connection_id TEXT NOT NULL DEFAULT '',
  target_provider TEXT NOT NULL,
  target_connection_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_up_next_removal_jobs_status_retry
  ON up_next_removal_jobs(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_up_next_removal_jobs_dismissal
  ON up_next_removal_jobs(dismissal_id);

CREATE TABLE IF NOT EXISTS up_next_manual_shows (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  poster_url TEXT,
  target_season INTEGER,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_up_next_manual_shows_added_at
  ON up_next_manual_shows(added_at ASC, id ASC);

-- Last library-confirmed native id per Up Next lookup, read only while that
-- provider cannot answer (upNextLibraryLookup.js).
CREATE TABLE IF NOT EXISTS up_next_library_items (
  lookup_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  resolved_at INTEGER NOT NULL
);

-- Shows and movies the user dropped on purpose (droppedTitles.js). Permanent
-- and uncapped, unlike up_next_dismissals; never touches watch history.
CREATE TABLE IF NOT EXISTS dropped_titles (
  id TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('show', 'movie')),
  aliases_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL DEFAULT '',
  year INTEGER,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  snapshot_json TEXT,
  dropped_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dropped_titles_dropped_at
  ON dropped_titles(dropped_at DESC);

-- Durable two-way tracker state for dropped titles. Rows are tombstones too:
-- desired_dropped=0 prevents a stale remote dropped snapshot resurrecting a
-- newer local un-drop after restart. Failed writes remain pending for retry.
CREATE TABLE IF NOT EXISTS dropped_title_tracker_state (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  identity_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  desired_dropped INTEGER NOT NULL,
  action_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  remote_changed_at INTEGER,
  remote_present INTEGER,
  previous_status TEXT,
  write_status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, identity_key)
);
CREATE INDEX IF NOT EXISTS idx_dropped_title_tracker_pending
  ON dropped_title_tracker_state(provider, write_status, action_at);
CREATE TABLE IF NOT EXISTS dropped_title_tracker_cursors (
  provider TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  activities_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Cross-process mutex for writes that change a media server's played state.
-- A watched write and the corresponding progress-clear + unplayed pair must
-- never pass each other on the wire: whichever operation acquires this lease
-- first finishes first, and the newer operation writes the final state.
CREATE TABLE IF NOT EXISTS outbound_state_leases (
  lease_key TEXT PRIMARY KEY,
  owner_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  state TEXT,
  acquired_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbound_state_leases_expiry ON outbound_state_leases(expires_at);

CREATE TABLE IF NOT EXISTS active_sessions (
  id TEXT PRIMARY KEY,
  title TEXT,
  media_type TEXT,
  source TEXT,
  connection_id TEXT NOT NULL DEFAULT '',
  server_id TEXT NOT NULL DEFAULT '',
  progress REAL,
  offset_ms INTEGER,
  duration_ms INTEGER,
  season INTEGER,
  episode INTEGER,
  poster_url TEXT,
  ids TEXT,               -- JSON
  event TEXT,
  client TEXT,            -- JSON
  updated_at INTEGER,
  expire_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_active_sessions_updated ON active_sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS live_tracking_cache (
  session_id TEXT PRIMARY KEY,
  title TEXT,
  source_platform TEXT,
  connection_id TEXT NOT NULL DEFAULT '',
  server_id TEXT NOT NULL DEFAULT '',
  last_progress REAL,
  updated_at INTEGER,
  completed_at INTEGER,
  payload TEXT,           -- JSON
  expire_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_live_tracking_updated ON live_tracking_cache(updated_at DESC);

CREATE TABLE IF NOT EXISTS sync_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER,
  media_type TEXT,
  title TEXT,
  source TEXT,
  status TEXT,
  details TEXT,
  action TEXT,
  target_states TEXT,     -- JSON
  raw_payload_debug TEXT, -- JSON
  activity_group_key TEXT,
  activity_item_key TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sync_history_timestamp ON sync_history(timestamp DESC);

-- Durable, per-media history of every ingest, local state change, and outbound
-- dispatch. Both this provenance record and sync_history are retained with
-- backups; the Activity UI paginates sync_history instead of truncating it.
CREATE TABLE IF NOT EXISTS watch_audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  action TEXT,
  watch_record_id TEXT,
  media_key TEXT,
  media_type TEXT,
  title TEXT,
  title_lower TEXT,
  show_title TEXT,
  show_title_lower TEXT,
  source TEXT,
  source_event TEXT,
  phase TEXT,
  source_timestamp TEXT,
  captured_at TEXT,
  target TEXT,
  status TEXT,
  details TEXT,
  device TEXT,
  device_id TEXT,
  client TEXT,
  client_version TEXT,
  user_name TEXT,
  session_id TEXT,
  item_id TEXT,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  season INTEGER,
  episode INTEGER,
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_audit_media_key ON watch_audit_events(media_key, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_record_id ON watch_audit_events(watch_record_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_tmdb_id ON watch_audit_events(tmdb_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_tvdb_id ON watch_audit_events(tvdb_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_imdb_id ON watch_audit_events(imdb_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_title ON watch_audit_events(title_lower, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_show_title ON watch_audit_events(show_title_lower, timestamp);
CREATE INDEX IF NOT EXISTS idx_watch_audit_payload_created ON watch_audit_events(created_at) WHERE payload IS NOT NULL;

-- Single-row key/value documents stored as JSON blobs.
CREATE TABLE IF NOT EXISTS runtime_state (
  id TEXT PRIMARY KEY,
  data TEXT,              -- JSON
  updated_at INTEGER
);

-- Completed authoritative restore reports live outside the hot runtime row.
-- The runtime row keeps only the active cursor and a small terminal summary;
-- the full result/log is fetched explicitly when an administrator asks for it.
CREATE TABLE IF NOT EXISTS restore_reports (
  run_id TEXT PRIMARY KEY,
  result_json TEXT,
  log_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restore_reports_updated ON restore_reports(updated_at DESC);

-- Progress rows are separate from the small job header in settings: completing
-- one initial-sync item must not rewrite a whole imported library's JSON.
CREATE TABLE IF NOT EXISTS initial_sync_items (
  job_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_json TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (job_id, destination, item_id)
);

-- Watches removed by mistake (bug 191), found in watch_audit_events and kept
-- here so that log retention cannot empty the list before the user has looked.
-- A restored row is also what keeps that watch from being sent anywhere.
CREATE TABLE IF NOT EXISTS lost_watch_candidates (
  id TEXT PRIMARY KEY,
  event_id INTEGER NOT NULL DEFAULT 0,
  record TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  removed_with TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  restored_at INTEGER,
  restored_record_id TEXT NOT NULL DEFAULT ''
);

-- Titles a person left out of one media server on the Initial sync page. Kept
-- apart from the job rows so a retry, a restart or a restore keeps the choice.
CREATE TABLE IF NOT EXISTS left_out_titles (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  media_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  show_title TEXT NOT NULL DEFAULT '',
  title_key TEXT NOT NULL DEFAULT '',
  season INTEGER,
  episode INTEGER,
  imdb_id TEXT NOT NULL DEFAULT '',
  tmdb_id TEXT NOT NULL DEFAULT '',
  tvdb_id TEXT NOT NULL DEFAULT '',
  item_ids TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_left_out_titles_title ON left_out_titles(title_key);
CREATE INDEX IF NOT EXISTS idx_left_out_titles_imdb ON left_out_titles(imdb_id);
CREATE INDEX IF NOT EXISTS idx_left_out_titles_tmdb ON left_out_titles(tmdb_id);
CREATE INDEX IF NOT EXISTS idx_left_out_titles_tvdb ON left_out_titles(tvdb_id);

-- Plays read from a Plex managed profile, waiting to be moved. Never watch history. Belongs to one Plekt user by lasting ID.
CREATE TABLE IF NOT EXISTS managed_profile_moves (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  profile_title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,                       -- reading, ready, failed, interrupted
  reading_id TEXT NOT NULL DEFAULT '',        -- the read being saved now
  complete_read_id TEXT NOT NULL DEFAULT '',  -- the last read that finished; the only one shown
  counts_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  last_complete_read_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_managed_profile_moves_profile ON managed_profile_moves(owner_user_id, server_id, account_id);

CREATE TABLE IF NOT EXISTS managed_profile_plays (
  move_id TEXT NOT NULL,
  read_id TEXT NOT NULL,
  history_key TEXT NOT NULL,
  rating_key TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  show_title TEXT NOT NULL DEFAULT '',
  season INTEGER,
  episode INTEGER,
  release_date TEXT NOT NULL DEFAULT '',
  viewed_at INTEGER,
  match_state TEXT NOT NULL,                  -- matched, deleted, changed, no_ids
  imdb_id TEXT NOT NULL DEFAULT '',           -- the show's IDs for an episode
  tmdb_id TEXT NOT NULL DEFAULT '',
  tvdb_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (move_id, read_id, history_key)
);
CREATE INDEX IF NOT EXISTS idx_managed_profile_plays_viewed ON managed_profile_plays(move_id, read_id, viewed_at);

-- One move's import: the approved preview, answers and result. Progress is the ledger below.
CREATE TABLE IF NOT EXISTS managed_profile_runs (
  move_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,                       -- importing, imported, stopped, finished, cancelled
  revision TEXT NOT NULL DEFAULT '',          -- the preview the administrator approved
  answers_json TEXT NOT NULL DEFAULT '{}',
  backup_name TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);

-- At most one row: this user's syncing is paused for a move. Never in a backup.
CREATE TABLE IF NOT EXISTS managed_profile_pause (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  move_id TEXT NOT NULL,
  state TEXT NOT NULL,                        -- on, draining (waiting changes are sent before anything else)
  started_at INTEGER NOT NULL
);

-- Connections made by a move. Scheduled repair sends them nothing watched before ended_at.
CREATE TABLE IF NOT EXISTS managed_profile_connections (
  connection_id TEXT PRIMARY KEY,
  move_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

-- The new Plex account's sign-in for a move, kept away from every sync until the move starts. Never in a backup.
CREATE TABLE IF NOT EXISTS managed_profile_accounts (
  move_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,                       -- waiting, signed_in, confirmed, connected
  secret_json TEXT NOT NULL DEFAULT '',       -- encrypted sign-in code and tokens; emptied once connected
  account_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  server_json TEXT NOT NULL DEFAULT '{}',     -- verified name and addresses of the one chosen server
  libraries_json TEXT NOT NULL DEFAULT '{}',  -- the confirmed library choice
  servers_json TEXT NOT NULL DEFAULT '[]',    -- other media servers ticked for the older plays
  connection_id TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- What happened to each title a move sent, per connection. The state read back is how Plekt knows its own marks again.
CREATE TABLE IF NOT EXISTS managed_profile_sends (
  connection_id TEXT NOT NULL,
  item_key TEXT NOT NULL,                     -- Plex rating key, or the other server's row ID
  move_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  mark_state TEXT NOT NULL DEFAULT '',        -- '' (no mark wanted), sending, sent, already, part_watched, not_available, not_chosen, changed, unwatched, failed, held
  position_state TEXT NOT NULL DEFAULT '',    -- '' (none), sending, sent, kept_newer, watched, too_late, not_available, unconfirmed
  position_ms INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  view_count INTEGER,
  view_offset INTEGER,
  last_viewed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, item_key)
);
CREATE INDEX IF NOT EXISTS idx_managed_profile_sends_move ON managed_profile_sends(move_id);

-- Plays already dealt with, so a repeat or a continued run adds nothing twice. Kept after the held plays are pruned.
CREATE TABLE IF NOT EXISTS managed_profile_imported (
  server_id TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  history_key TEXT NOT NULL,
  outcome TEXT NOT NULL,                      -- added, existing, review
  watch_record_id TEXT NOT NULL DEFAULT '',
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, account_id, history_key)
);
CREATE INDEX IF NOT EXISTS idx_managed_profile_imported_record ON managed_profile_imported(watch_record_id);

CREATE TABLE IF NOT EXISTS settings (
  id TEXT PRIMARY KEY,
  data TEXT,              -- JSON
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS loop_keys (
  id TEXT PRIMARY KEY,
  key TEXT,
  value TEXT,
  created_at INTEGER,
  expire_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_loop_keys_expire_at ON loop_keys(expire_at);

CREATE TABLE IF NOT EXISTS poster_cache (
  id TEXT PRIMARY KEY,
  media_key TEXT,
  variant TEXT,
  status TEXT,
  source TEXT,
  detail TEXT,
  original_url TEXT,
  storage_path TEXT,
  content_type TEXT,
  size_bytes INTEGER,
  url TEXT,
  updated_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_poster_cache_media_variant ON poster_cache(media_key, variant, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_poster_cache_storage_path ON poster_cache(storage_path);

CREATE TABLE IF NOT EXISTS tmdb_metadata_cache (
  id TEXT PRIMARY KEY,
  tmdb_id TEXT,
  media_type TEXT,
  title TEXT,
  details TEXT,           -- JSON
  poster_path TEXT,
  status TEXT,
  cached_poster_url TEXT,
  backdrop_path TEXT,
  cached_backdrop_url TEXT,
  tvdb_poster_url TEXT,
  schema_version INTEGER,
  updated_at_ms INTEGER
);

-- Show-level poster overrides. Keep these separate from watch_history.poster_url:
-- an episode row may legitimately use an episode still, while the selected
-- show poster must be shared by every non-episode surface.
CREATE TABLE IF NOT EXISTS media_artwork (
  identity_key TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  title TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  poster_url TEXT,
  poster_source TEXT NOT NULL DEFAULT 'manual',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_artwork_provider_ids
  ON media_artwork(media_type, tmdb_id, tvdb_id, imdb_id);

-- Season-level poster overrides, one row per show alias key and season.
-- Read by getCanonicalSeasonPosterUrls ahead of the cached TMDB/TVDB season art.
CREATE TABLE IF NOT EXISTS season_artwork (
  identity_key TEXT NOT NULL,
  season_number INTEGER NOT NULL,
  poster_url TEXT NOT NULL,
  poster_source TEXT NOT NULL DEFAULT 'manual',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (identity_key, season_number)
);

CREATE TABLE IF NOT EXISTS tmdb_search_cache (
  id TEXT PRIMARY KEY,
  query TEXT,
  media_type TEXT,
  page INTEGER,
  response TEXT,          -- JSON
  missing INTEGER,
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS tmdb_season_cache (
  id TEXT PRIMARY KEY,
  tmdb_id TEXT,
  season_number INTEGER,
  show_status TEXT,
  details TEXT,           -- JSON
  updated_at_ms INTEGER
);

-- Season structure source saved per show on its first read (see seasonSource.js).
CREATE TABLE IF NOT EXISTS show_season_source (
  show_key TEXT PRIMARY KEY,  -- TVDB series id
  season_source TEXT NOT NULL CHECK (season_source IN ('tvdb', 'tmdb')),
  recorded_at INTEGER NOT NULL,
  row_numbering TEXT,  -- numbering of stored watch rows, set by a Fix Match choice; NULL = same as season_source
  overridden_at INTEGER  -- when Fix Match last set this show's source
);

CREATE TABLE IF NOT EXISTS tmdb_person_cache (
  id TEXT PRIMARY KEY,
  person_id TEXT,
  details TEXT,           -- JSON
  schema_version INTEGER,
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS tvdb_metadata_cache (
  id TEXT PRIMARY KEY,
  tvdb_id TEXT,
  title TEXT,
  details TEXT,           -- JSON (raw TVDB series/extended response)
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS tvdb_season_cache (
  id TEXT PRIMARY KEY,
  tvdb_id TEXT,
  season_number INTEGER,
  details TEXT,           -- JSON (raw TVDB season/extended episodes)
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS omdb_cache (
  id TEXT PRIMARY KEY,     -- IMDb ID (tt...)
  data TEXT,               -- JSON
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS fanart_cache (
  id TEXT PRIMARY KEY,     -- fanart.tv request path (movies/{tmdbId} or tv/{tvdbId})
  data TEXT,               -- JSON (raw fanart.tv response); NULL when missing = 1
  missing INTEGER DEFAULT 0, -- 1 when fanart.tv has no artwork for this item (404)
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS youtube_meta_cache (
  id TEXT PRIMARY KEY,     -- YouTube video ID
  data TEXT,               -- JSON (trailer metadata response)
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor_ip TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log (ts);

-- Captured console output for the Settings -> Logs panel. Bounded to
-- DIAGNOSTIC_LOG_MAX_ROWS by diagnosticLogger.js, which prunes the oldest rows
-- on flush, so this table is a ring buffer rather than an unbounded archive.
-- Every process writes here, which is how the panel merges web and worker logs.
CREATE TABLE IF NOT EXISTS diagnostic_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT,
  category TEXT,
  role TEXT,
  instance TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS diagnostic_log_ts ON diagnostic_log (ts);
CREATE INDEX IF NOT EXISTS diagnostic_log_category_ts ON diagnostic_log (category, ts);
CREATE INDEX IF NOT EXISTS diagnostic_log_level_ts ON diagnostic_log (level, ts);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  applied_at INTEGER
);

CREATE TABLE IF NOT EXISTS cache_versions (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recommendation_exclusions (
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  excluded_at INTEGER NOT NULL,
  PRIMARY KEY (media_type, tmdb_id)
);
CREATE INDEX IF NOT EXISTS idx_recommendation_exclusions_excluded_at
  ON recommendation_exclusions(excluded_at DESC);

-- Next seasons this user does not want offered again (seasonDismissals.js).
CREATE TABLE IF NOT EXISTS season_offer_dismissals (
  id TEXT PRIMARY KEY,
  tmdb_id INTEGER NOT NULL,
  season INTEGER NOT NULL CHECK (season > 0),
  title TEXT NOT NULL DEFAULT '',
  dismissed_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO cache_versions (id, version, updated_at) VALUES ('history', 1, 0);
INSERT OR IGNORE INTO cache_versions (id, version, updated_at) VALUES ('discover', 1, 0);
INSERT OR IGNORE INTO cache_versions (id, version, updated_at) VALUES ('up_next', 1, 0);
-- Resume positions change constantly during playback but no history-derived
-- cache reads playback_progress, so they get their own generation. The browser
-- still sees a change through the aggregate in getHistoryCacheVersion().
INSERT OR IGNORE INTO cache_versions (id, version, updated_at) VALUES ('progress', 1, 0);

-- Keep cache invalidation in the same transaction as canonical state writes.
-- Explicit bumpDataVersion() calls remain useful for file-backed derived data;
-- duplicate bumps are harmless and force the conservative full-rebuild path.
CREATE TRIGGER IF NOT EXISTS trg_watch_history_cache_insert AFTER INSERT ON watch_history BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_watch_history_cache_update AFTER UPDATE ON watch_history BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_watch_history_cache_delete AFTER DELETE ON watch_history BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_playstate_cache_insert AFTER INSERT ON playstate BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_playstate_cache_update AFTER UPDATE ON playstate BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_playstate_cache_delete AFTER DELETE ON playstate BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_playback_progress_cache_insert AFTER INSERT ON playback_progress BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='progress';
END;
CREATE TRIGGER IF NOT EXISTS trg_playback_progress_cache_update AFTER UPDATE ON playback_progress BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='progress';
END;
CREATE TRIGGER IF NOT EXISTS trg_playback_progress_cache_delete AFTER DELETE ON playback_progress BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='progress';
END;
CREATE TRIGGER IF NOT EXISTS trg_manual_watch_reviews_cache_insert AFTER INSERT ON manual_watch_reviews BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_manual_watch_reviews_cache_update AFTER UPDATE ON manual_watch_reviews BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_manual_watch_reviews_cache_delete AFTER DELETE ON manual_watch_reviews BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;

CREATE TABLE IF NOT EXISTS scheduler_lease (
  id TEXT PRIMARY KEY,
  holder_id TEXT,
  holder_role TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER,
  heartbeat_at INTEGER,
  expires_at INTEGER,
  last_tick_at INTEGER
);
INSERT OR IGNORE INTO scheduler_lease (id, generation) VALUES ('scheduler', 0);

CREATE TABLE IF NOT EXISTS background_jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  started_at INTEGER,
  heartbeat_at INTEGER,
  finished_at INTEGER,
  claimed_by TEXT,
  claim_generation INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  payload TEXT,
  result TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_background_jobs_claim ON background_jobs(status, requested_at);
CREATE INDEX IF NOT EXISTS idx_background_jobs_type ON background_jobs(type, requested_at DESC);

CREATE TABLE IF NOT EXISTS background_job_logs (
  job_id TEXT NOT NULL REFERENCES background_jobs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY(job_id, seq)
);

-- Force Sync plans: the read-only preview produced before an execution run.
-- actions_json can be large for big libraries; the API pages it server-side
-- and the summary is stored separately so list views never load actions.
CREATE TABLE IF NOT EXISTS sync_plans (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  scope_json TEXT,
  summary_json TEXT,
  actions_json TEXT,
  skipped_json TEXT,
  fingerprint_json TEXT,
  config_revision TEXT,
  snapshot_file TEXT,
  result_json TEXT,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sync_plans_created ON sync_plans(created_at DESC);

-- External watch trackers (Trakt first; provider-neutral for future adapters).
CREATE TABLE IF NOT EXISTS tracker_connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('connected', 'reauth_required', 'disabled')),
  remote_user_id TEXT,
  remote_username TEXT,
  client_id TEXT NOT NULL,
  client_secret_ciphertext TEXT NOT NULL,
  client_secret_iv TEXT NOT NULL,
  client_secret_tag TEXT NOT NULL,
  access_token_ciphertext TEXT NOT NULL,
  access_token_iv TEXT NOT NULL,
  access_token_tag TEXT NOT NULL,
  refresh_token_ciphertext TEXT NOT NULL,
  refresh_token_iv TEXT NOT NULL,
  refresh_token_tag TEXT NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 1,
  access_token_expires_at INTEGER,
  initial_sync_mode TEXT NOT NULL DEFAULT 'baseline' CHECK (initial_sync_mode IN ('baseline', 'import')),
  baseline_complete INTEGER NOT NULL DEFAULT 0,
  last_polled_at INTEGER,
  last_validated_at INTEGER,
  last_error TEXT,
  history_synced_at INTEGER,
  prefer_earlier_watched_date INTEGER NOT NULL DEFAULT 1,
  -- When this account generation was connected; older backlog is not sent to it.
  connected_at INTEGER,
  -- Durable progress for the first import and the optional full sync (JSON).
  initial_sync_json TEXT,
  full_sync_json TEXT,
  -- two_way or import_only; any other value blocks writes (trackers/direction.js).
  sync_direction TEXT NOT NULL DEFAULT 'two_way',
  writes_allowed_since INTEGER,
  import_only_since INTEGER,
  direction_epoch INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Work that removes plays from a tracker and then adds them back. A row left by a crash is repaired before the
-- tracker's direction can change.
CREATE TABLE IF NOT EXISTS tracker_replays (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  stage TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  lease_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tracker_auth_flows (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_ciphertext TEXT NOT NULL,
  client_secret_iv TEXT NOT NULL,
  client_secret_tag TEXT NOT NULL,
  device_code_ciphertext TEXT NOT NULL,
  device_code_iv TEXT NOT NULL,
  device_code_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  user_code TEXT NOT NULL,
  verification_url TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL,
  initial_sync_mode TEXT NOT NULL DEFAULT 'baseline',
  prefer_earlier_watched_date INTEGER NOT NULL DEFAULT 1,
  sync_direction TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'expired', 'denied')),
  expires_at INTEGER NOT NULL,
  last_polled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- Connection generation (tracker_connections.id, '' for none) at flow start.
  expected_connection_id TEXT,
  -- Hash of the browser session that started this sign-in. Only that session may see or cancel it.
  owner_session TEXT
);
CREATE INDEX IF NOT EXISTS idx_tracker_auth_flows_expiry ON tracker_auth_flows(expires_at);

CREATE TABLE IF NOT EXISTS tracker_item_state (
  provider TEXT NOT NULL,
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  remote_watched_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  last_outbound_state TEXT CHECK (last_outbound_state IN ('watched', 'unwatched')),
  last_outbound_at INTEGER,
  last_outbound_intent_id TEXT,
  PRIMARY KEY(provider, media_key)
);

-- Per-play dedup ledger for imported tracker history (Trakt can report the
-- same item watched multiple times - each play has its own history id).
-- Lets the poller import every individual rewatch exactly once without
-- re-fetching or re-diffing the whole watch_history table on every tick.
CREATE TABLE IF NOT EXISTS tracker_play_history (
  provider TEXT NOT NULL,
  history_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  watched_at TEXT NOT NULL,
  watch_record_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(provider, history_id)
);
CREATE INDEX IF NOT EXISTS idx_tracker_play_history_media ON tracker_play_history(provider, media_key);

-- Durable outbound work, independent of the latest snapshot and permanent play ledger.
CREATE TABLE IF NOT EXISTS tracker_write_intents (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  logical_key TEXT NOT NULL,
  watch_record_id TEXT,
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  action TEXT NOT NULL,
  watched_at TEXT NOT NULL,
  event_type TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  native_idempotency INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER,
  remote_event_id TEXT,
  last_error TEXT,
  UNIQUE(provider, connection_id, logical_key)
);
-- Explicit Simkl observation inbox. Deltas merge; absence never deletes rows.
CREATE TABLE IF NOT EXISTS tracker_observation_cursors (
  provider TEXT PRIMARY KEY, connection_id TEXT NOT NULL, account_id TEXT NOT NULL,
  cursor TEXT NOT NULL, activities_json TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tracker_observations (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL, observation_key TEXT NOT NULL, kind TEXT NOT NULL,
  observation_json TEXT NOT NULL, status TEXT NOT NULL, reason TEXT,
  attention_required INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(provider, connection_id, observation_key)
);
CREATE INDEX IF NOT EXISTS idx_tracker_observations_pending ON tracker_observations(provider, connection_id, status);
CREATE INDEX IF NOT EXISTS idx_tracker_intents_due ON tracker_write_intents(status, due_at);
CREATE INDEX IF NOT EXISTS idx_tracker_intents_correlation ON tracker_write_intents(provider, account_id, media_key, watched_at);

-- Local personal media organization. Watchlist choices and custom lists remain
-- Plembfin-local. Ratings are still canonical here, but the separate optional
-- rating-sync queue may mirror them to explicitly enabled providers.
CREATE TABLE IF NOT EXISTS personal_ratings (
  media_key TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv', 'episode')),
  title TEXT NOT NULL,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  poster_url TEXT,
  overview TEXT,
  release_date TEXT,
  show_title TEXT,
  season INTEGER,
  episode INTEGER,
  episode_tmdb_id TEXT,
  episode_tvdb_id TEXT,
  episode_imdb_id TEXT,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 10),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'import', 'reconcile')),
  canonical_updated_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_ratings_updated ON personal_ratings(updated_at DESC);

-- Rating provider columns are free text checked by the tracker registry
-- (migration 58 removed their CHECK lists).
-- Provider-specific rating observations. This ledger is deliberately separate
-- from watched-state tables: a remote rating of NULL is an explicit unrated
-- observation, not a missing watched event.
CREATE TABLE IF NOT EXISTS personal_rating_sources (
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  provider_item_id TEXT,
  provider_ids_json TEXT,
  remote_rating INTEGER CHECK (remote_rating BETWEEN 1 AND 10 OR remote_rating IS NULL),
  remote_state TEXT NOT NULL DEFAULT 'unknown' CHECK (remote_state IN ('rated', 'unrated', 'unknown')),
  remote_rated_at INTEGER,
  last_seen_at INTEGER,
  last_snapshot_generation INTEGER,
  last_complete_snapshot_at INTEGER,
  last_inbound_at INTEGER,
  last_outbound_rating INTEGER,
  last_outbound_state TEXT CHECK (last_outbound_state IN ('rated', 'unrated')),
  last_outbound_intent_id TEXT,
  last_outbound_at INTEGER,
  sync_status TEXT NOT NULL DEFAULT 'unknown' CHECK (sync_status IN ('unknown', 'synced', 'pending', 'conflict', 'not_found', 'reauth_required', 'failed', 'held')),
  last_error TEXT,
  PRIMARY KEY (provider, connection_id, media_key)
);
-- idx_personal_rating_sources_snapshot (with connection_id) is created by migration 67.

-- Durable, deduplicated outbound rating mutations. desired_state remains
-- explicit for clears, so an unrated tombstone can never be confused with a
-- missing queue value.
CREATE TABLE IF NOT EXISTS personal_rating_sync_queue (
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  desired_state TEXT NOT NULL CHECK (desired_state IN ('rated', 'unrated')),
  desired_rating INTEGER CHECK (desired_rating BETWEEN 1 AND 10 OR desired_rating IS NULL),
  source TEXT NOT NULL CHECK (source IN ('manual', 'import', 'reconcile', 'push')),
  intent_id TEXT NOT NULL,
  canonical_version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'not_found', 'reauth_required', 'failed', 'held')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  succeeded_at INTEGER,
  PRIMARY KEY (provider, connection_id, media_key)
);
CREATE INDEX IF NOT EXISTS idx_personal_rating_sync_queue_due
  ON personal_rating_sync_queue(status, next_attempt_at, updated_at);

-- One current run/cursor per provider (and connection) is enough for restart-safe status. The
-- generation is the complete-snapshot gate: missing remote rows only mean
-- "unrated" after a full provider scan has completed successfully.
CREATE TABLE IF NOT EXISTS personal_rating_sync_runs (
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'baseline' CHECK (mode IN ('baseline', 'import')),
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'succeeded', 'partial', 'failed')),
  baseline_complete INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  completed_at INTEGER,
  scanned_count INTEGER NOT NULL DEFAULT 0,
  changed_count INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  cleared_count INTEGER NOT NULL DEFAULT 0,
  queued_count INTEGER NOT NULL DEFAULT 0,
  cursor_json TEXT,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, connection_id)
);

CREATE TABLE IF NOT EXISTS personal_watchlist (
  media_key TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  title TEXT NOT NULL,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  poster_url TEXT,
  overview TEXT,
  release_date TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_updated ON personal_watchlist(updated_at DESC);

-- A watchlist mutation is an append-only local intent.  The present rows above
-- remain the fast canonical read model; these records preserve removals and
-- revisions so an old provider callback can never delete a newer re-add.
CREATE TABLE IF NOT EXISTS personal_watchlist_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO personal_watchlist_meta (id, revision, updated_at) VALUES (1, 0, 0);

CREATE TABLE IF NOT EXISTS personal_watchlist_mutations (
  id TEXT PRIMARY KEY,
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  desired_state TEXT NOT NULL CHECK (desired_state IN ('present', 'absent')),
  origin TEXT NOT NULL CHECK (origin IN ('local', 'plex', 'emby', 'jellyfin', 'watched', 'restore', 'reconcile', 'system')),
  reason TEXT NOT NULL,
  canonical_revision INTEGER NOT NULL,
  event_fingerprint TEXT UNIQUE,
  source_timestamp INTEGER,
  created_at INTEGER NOT NULL,
  superseded_at INTEGER,
  applied_at INTEGER,
  tombstone INTEGER NOT NULL DEFAULT 0 CHECK (tombstone IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_mutations_media
  ON personal_watchlist_mutations(media_key, canonical_revision DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_mutations_active
  ON personal_watchlist_mutations(canonical_revision DESC, desired_state);

-- One row per provider representation and remote item.  Duplicate remote
-- matches are intentionally retained instead of silently choosing one.
CREATE TABLE IF NOT EXISTS personal_watchlist_provider_items (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  remote_scope_key TEXT NOT NULL DEFAULT '',
  representation TEXT NOT NULL CHECK (representation IN ('native', 'playlist', 'favorites', 'rss')),
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  provider_item_id TEXT NOT NULL DEFAULT '',
  provider_ids_json TEXT,
  remote_state TEXT NOT NULL DEFAULT 'unknown' CHECK (remote_state IN ('present', 'absent', 'unavailable', 'unknown', 'unmanaged')),
  managed_by_plembfin INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_plembfin IN (0, 1)),
  primary_target INTEGER NOT NULL DEFAULT 0 CHECK (primary_target IN (0, 1)),
  container_id TEXT,
  container_name TEXT,
  last_confirmed_present_at INTEGER,
  last_seen_at INTEGER,
  last_complete_generation INTEGER,
  last_outbound_state TEXT CHECK (last_outbound_state IN ('present', 'absent')),
  last_outbound_intent_id TEXT,
  last_outbound_at INTEGER,
  sync_status TEXT NOT NULL DEFAULT 'unknown' CHECK (sync_status IN ('unknown', 'synced', 'pending', 'not_available', 'reauth_required', 'failed', 'needs_review')),
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, connection_id, remote_scope_key, representation, media_key, provider_item_id)
);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_provider_items_scope
  ON personal_watchlist_provider_items(provider, connection_id, remote_scope_key, representation, remote_state);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_provider_items_media
  ON personal_watchlist_provider_items(media_key, provider);

-- Durable per-provider desired state.  The unique scope/media key collapses
-- rapid add/remove churn while intent_id and canonical_revision preserve the
-- stale-event guard at the worker boundary.
CREATE TABLE IF NOT EXISTS personal_watchlist_sync_queue (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  remote_scope_key TEXT NOT NULL DEFAULT '',
  representation TEXT NOT NULL CHECK (representation IN ('native', 'playlist', 'favorites', 'rss')),
  media_key TEXT NOT NULL,
  media_json TEXT NOT NULL,
  desired_state TEXT NOT NULL CHECK (desired_state IN ('present', 'absent')),
  operation TEXT NOT NULL CHECK (operation IN ('add', 'remove', 'create_container', 'repair')),
  source_mutation_id TEXT,
  intent_id TEXT NOT NULL,
  canonical_revision INTEGER NOT NULL DEFAULT 0,
  provider_item_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'not_available', 'reauth_required', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  succeeded_at INTEGER,
  PRIMARY KEY (provider, connection_id, remote_scope_key, representation, media_key)
);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_sync_queue_due
  ON personal_watchlist_sync_queue(status, next_attempt_at, updated_at);

CREATE TABLE IF NOT EXISTS personal_watchlist_sync_runs (
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  remote_scope_key TEXT NOT NULL DEFAULT '',
  representation TEXT NOT NULL CHECK (representation IN ('native', 'playlist', 'favorites', 'rss')),
  run_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'reconcile' CHECK (mode IN ('initial_publish', 'reconcile', 'repair')),
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'succeeded', 'partial', 'failed')),
  canonical_revision INTEGER NOT NULL DEFAULT 0,
  scanned_count INTEGER NOT NULL DEFAULT 0,
  present_count INTEGER NOT NULL DEFAULT 0,
  removed_count INTEGER NOT NULL DEFAULT 0,
  unavailable_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  completed_at INTEGER,
  cursor_json TEXT,
  complete_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (complete_snapshot IN (0, 1)),
  snapshot_hash TEXT,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, connection_id, remote_scope_key, representation)
);

CREATE TABLE IF NOT EXISTS personal_watchlist_activity (
  id TEXT PRIMARY KEY,
  provider TEXT,
  connection_id TEXT,
  remote_scope_key TEXT,
  representation TEXT,
  media_key TEXT,
  media_json TEXT,
  action TEXT NOT NULL,
  origin TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL,
  details TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_watchlist_activity_created
  ON personal_watchlist_activity(created_at DESC, id DESC);

CREATE TRIGGER IF NOT EXISTS trg_personal_watchlist_cache_insert AFTER INSERT ON personal_watchlist BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_personal_watchlist_cache_update AFTER UPDATE ON personal_watchlist BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;
CREATE TRIGGER IF NOT EXISTS trg_personal_watchlist_cache_delete AFTER DELETE ON personal_watchlist BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='history';
END;

-- Playlists (UI name; internal tables keep the personal_list names). Indexes on
-- columns added by migration 43 (position, deleted_at) are created by that
-- migration, because this file runs before migrations on older databases.
CREATE TABLE IF NOT EXISTS personal_lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  order_updated_at INTEGER,
  deleted_at INTEGER,
  deleted_origin TEXT,
  -- Automatic playlists: the rule as JSON (NULL for a manual playlist), when
  -- it was last evaluated, and why the last evaluation failed.
  rule_json TEXT,
  rule_checked_at INTEGER,
  rule_error TEXT,
  -- A rule check held for Confirm or Discard: the held update as JSON, and
  -- when the user confirmed it.
  rule_hold_json TEXT,
  rule_hold_confirmed_at INTEGER,
  -- "Remove items once watched": 1 removes a movie or episode once it is
  -- watched after it was added.
  remove_watched INTEGER NOT NULL DEFAULT 0,
  -- 'movie', 'tv', or 'mixed' (both); NULL until an empty pre-5d playlist gets
  -- its first item. Kept last: migration 45 looks for 'mixed' in the table text.
  kind TEXT CHECK (kind IN ('movie', 'tv', 'mixed'))
);

CREATE TABLE IF NOT EXISTS personal_list_items (
  list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv', 'episode')),
  title TEXT NOT NULL,
  tmdb_id TEXT,
  tvdb_id TEXT,
  imdb_id TEXT,
  poster_url TEXT,
  overview TEXT,
  release_date TEXT,
  show_title TEXT,
  season INTEGER,
  episode INTEGER,
  episode_tmdb_id TEXT,
  episode_tvdb_id TEXT,
  episode_imdb_id TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, media_key),
  CHECK (media_type <> 'episode' OR (season IS NOT NULL AND episode IS NOT NULL))
);

-- Titles an automatic playlist with "Remove items once watched" handed off
-- after a watch (a show goes to Up Next); the rule never adds them back. One
-- row per id key, such as movie:tmdb:123 or show:tvdb:456.
CREATE TABLE IF NOT EXISTS personal_list_handoffs (
  list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
  identity TEXT NOT NULL,
  handed_off_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, identity)
);

-- Episodes of a series item removed in an app, so series expansion skips them.
CREATE TABLE IF NOT EXISTS personal_list_item_exclusions (
  list_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  origin TEXT NOT NULL,
  excluded_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, media_key, season, episode),
  FOREIGN KEY (list_id, media_key) REFERENCES personal_list_items(list_id, media_key) ON DELETE CASCADE
);

-- One row per app a playlist targets. No rows means Plembfin-only. A
-- deselected app stays as desired_state 'absent' until its playlist is deleted.
CREATE TABLE IF NOT EXISTS personal_list_targets (
  list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  desired_state TEXT NOT NULL DEFAULT 'present' CHECK (desired_state IN ('present', 'absent')),
  remote_playlist_id TEXT,
  remote_name TEXT,
  last_synced_at INTEGER,
  last_error TEXT,
  last_error_at INTEGER,
  not_found_passes INTEGER NOT NULL DEFAULT 0,
  missing_since INTEGER,
  unidentified_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, provider, connection_id)
);

-- What Plembfin last wrote or saw per remote playlist entry. App-side changes
-- are diffed against this ledger, never against the other side's live state.
CREATE TABLE IF NOT EXISTS personal_list_entry_ledger (
  list_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  remote_entry_id TEXT NOT NULL,
  provider_item_id TEXT NOT NULL,
  media_key TEXT,
  season INTEGER,
  episode INTEGER,
  remote_position INTEGER,
  origin TEXT NOT NULL CHECK (origin IN ('plembfin', 'provider')),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  absent_reads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (list_id, provider, connection_id, remote_entry_id),
  FOREIGN KEY (list_id, provider, connection_id) REFERENCES personal_list_targets(list_id, provider, connection_id) ON DELETE CASCADE
);
-- idx_personal_list_entry_ledger_item (with connection_id) is created by migration 67.

-- Whether each playlist item resolved in each targeted app's library on the
-- last push. A series counts as available when any episode resolved. A lookup
-- that failed leaves the previous answer in place.
CREATE TABLE IF NOT EXISTS personal_list_item_availability (
  list_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
  connection_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('available', 'missing')),
  episode_count INTEGER,
  reason TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, media_key, provider, connection_id),
  FOREIGN KEY (list_id, media_key) REFERENCES personal_list_items(list_id, media_key) ON DELETE CASCADE
);

-- AniDB payloads are disposable; request guards are separate so clearing cached
-- metadata cannot bypass the provider's daily fetch limit or restart cooldowns.
CREATE TABLE IF NOT EXISTS anidb_metadata_cache (
  aid TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  fetched_at_ms INTEGER NOT NULL
);
-- Explicitly confirmed anime identity; never used as a watched-state alias.
CREATE TABLE IF NOT EXISTS anidb_matches (
  media_key TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id TEXT NOT NULL DEFAULT '',
  tvdb_id TEXT NOT NULL DEFAULT '',
  aid TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL CHECK (evidence IN ('confirmed', 'provider')),
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS anidb_request_state (
  aid TEXT PRIMARY KEY,
  next_fetch_at_ms INTEGER NOT NULL,
  error_code TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS anidb_provider_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_start_at_ms INTEGER NOT NULL DEFAULT 0,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT NOT NULL DEFAULT '',
  lease_until_ms INTEGER NOT NULL DEFAULT 0
);

-- App-side changes the pull pass held back for confirmation instead of
-- applying: many removals from one playlist in one pass, or a playlist
-- deletion seen on more than one playlist of the same app at once.
-- entry_ids is a JSON array of remote entry ids (removals only). A row with
-- confirmed_at set is applied by the next pull.
CREATE TABLE IF NOT EXISTS personal_list_held_changes (
  list_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('removals', 'delete')),
  entry_ids TEXT,
  change_count INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  held_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  PRIMARY KEY (list_id, provider, connection_id, kind),
  FOREIGN KEY (list_id, provider, connection_id) REFERENCES personal_list_targets(list_id, provider, connection_id) ON DELETE CASCADE
);

-- Durable, resumable selected/full initial Simkl watched-state sync.
CREATE TABLE IF NOT EXISTS simkl_full_sync_runs (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_quota', 'completed', 'review', 'cancelled')),
  next_run_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_simkl_full_sync_runs_due
  ON simkl_full_sync_runs(status, next_run_at, lease_until);
CREATE UNIQUE INDEX IF NOT EXISTS idx_simkl_full_sync_runs_active_connection_account
  ON simkl_full_sync_runs(connection_id, account_id)
  WHERE status IN ('queued', 'running', 'waiting_quota');

CREATE TABLE IF NOT EXISTS simkl_full_sync_items (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  row_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'completed', 'review', 'cancelled')),
  detail TEXT,
  PRIMARY KEY (run_id, item_id),
  FOREIGN KEY (run_id) REFERENCES simkl_full_sync_runs(id) ON DELETE CASCADE
);

-- Undo log for Settings -> Database repairs -> Repair Split Episode Shows
-- (server/src/utils/splitEpisodeRepair.js). One row per rekeyed watch_history
-- row (row_key = row id) or playback_progress row (row_key = old media_key).
CREATE TABLE IF NOT EXISTS split_episode_repair_log (
  run_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  show_title TEXT,
  old_imdb_id TEXT,
  old_tmdb_id TEXT,
  old_tvdb_id TEXT,
  old_media_key TEXT,
  new_imdb_id TEXT,
  new_tmdb_id TEXT,
  new_tvdb_id TEXT,
  new_media_key TEXT NOT NULL,
  backup_name TEXT,
  created_at INTEGER NOT NULL,
  reverted_at INTEGER,
  PRIMARY KEY (run_id, table_name, row_key)
);
-- Install-wide session revocations survive process restarts and tenant switches.
CREATE TABLE IF NOT EXISTS revoked_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revoked_sessions_expiry ON revoked_sessions(expires_at);
-- Links from a Plekt user to a person on the install administrator's Emby,
-- Jellyfin or Plex server. Only the administrator's database holds rows. No
-- passwords, tokens or keys. One remote user belongs to one Plekt user.
CREATE TABLE IF NOT EXISTS user_server_links (
  id TEXT PRIMARY KEY,
  plekt_user TEXT NOT NULL,
  provider TEXT NOT NULL,
  server_id TEXT NOT NULL,
  remote_user_id TEXT NOT NULL,
  remote_username TEXT NOT NULL DEFAULT '',
  remote_account_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, server_id, remote_user_id)
);
CREATE INDEX IF NOT EXISTS idx_user_server_links_user ON user_server_links(plekt_user);
-- Which Seerr account each Plekt user is matched to, and whether something in front of Seerr drops the
-- user from a request (migration 89). Only the administrator's database holds rows.
CREATE TABLE IF NOT EXISTS seerr_matches (
  account_id TEXT PRIMARY KEY,
  server_url TEXT NOT NULL,
  seerr_user_id INTEGER NOT NULL CHECK (seerr_user_id > 1),
  seerr_name TEXT NOT NULL DEFAULT '',
  seerr_created_at INTEGER NOT NULL DEFAULT 0,
  user_type INTEGER NOT NULL DEFAULT 0,
  plex_id TEXT NOT NULL DEFAULT '',
  media_user_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('confirmed', 'broken')),
  revision TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (server_url, seerr_user_id)
);
CREATE TABLE IF NOT EXISTS seerr_proxy_problem (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  server_url TEXT NOT NULL,
  stopped INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Show rewatch mode (migration 79, server/src/utils/rewatchSchema.js holds the
-- same definitions). Runs, frozen episode lists and per-connection targets.
CREATE TABLE IF NOT EXISTS rewatch_runs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  show_key TEXT NOT NULL,
  show_title TEXT NOT NULL DEFAULT '',
  show_title_key TEXT NOT NULL DEFAULT '',
  show_imdb_id TEXT,
  show_tmdb_id TEXT,
  show_tvdb_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('show', 'season', 'from_episode')),
  scope_season INTEGER,
  scope_episode INTEGER,
  include_specials INTEGER NOT NULL DEFAULT 0 CHECK (include_specials IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped', 'completed')),
  original_episode_count INTEGER NOT NULL CHECK (original_episode_count > 0),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((status = 'active') = (ended_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rewatch_runs_one_active ON rewatch_runs(show_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_rewatch_runs_show ON rewatch_runs(show_key, started_at DESC);

CREATE TABLE IF NOT EXISTS rewatch_episodes (
  run_id TEXT NOT NULL REFERENCES rewatch_runs(id) ON DELETE CASCADE,
  episode_key TEXT NOT NULL,
  show_key TEXT NOT NULL,
  show_title_key TEXT NOT NULL DEFAULT '',
  show_imdb_id TEXT,
  show_tmdb_id TEXT,
  show_tvdb_id TEXT,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  episode_title TEXT,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'cancelled')),
  completed_at INTEGER,
  watch_ref TEXT,
  progress_snapshot_json TEXT,
  progress_snapshot_source TEXT,
  progress_snapshot_revision INTEGER,
  progress_snapshot_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, episode_key),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_run_order ON rewatch_episodes(run_id, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_episode_key ON rewatch_episodes(episode_key);
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_show_coords ON rewatch_episodes(show_key, season, episode);
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_title_coords ON rewatch_episodes(show_title_key, season, episode);
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_imdb ON rewatch_episodes(imdb_id) WHERE imdb_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_tmdb ON rewatch_episodes(tmdb_id) WHERE tmdb_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rewatch_episodes_tvdb ON rewatch_episodes(tvdb_id) WHERE tvdb_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS rewatch_targets (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES rewatch_runs(id) ON DELETE CASCADE,
  episode_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'silo')),
  connection_id TEXT NOT NULL,
  server_id TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  item_id TEXT NOT NULL DEFAULT '',
  mapping_json TEXT NOT NULL DEFAULT '{}',
  baseline TEXT NOT NULL DEFAULT 'unread' CHECK (baseline IN ('unread', 'watched', 'unplayed', 'unknown')),
  original_watched INTEGER CHECK (original_watched IN (0, 1)),
  original_observed_at INTEGER,
  original_watched_at TEXT,
  original_resume_ms INTEGER,
  latest_watched INTEGER CHECK (latest_watched IN (0, 1)),
  latest_observed_at INTEGER,
  desired_state TEXT NOT NULL DEFAULT 'none' CHECK (desired_state IN ('none', 'unplayed', 'watched')),
  operation TEXT NOT NULL DEFAULT 'read' CHECK (operation IN ('read', 'reset', 'restore')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_flight', 'confirmed', 'failed', 'uncertain')),
  settlement TEXT CHECK (settlement IS NULL OR settlement IN ('completed', 'cancelled', 'removed')),
  generation INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  echo_expires_at INTEGER,
  progress_status TEXT NOT NULL DEFAULT 'none' CHECK (progress_status IN ('none', 'pending', 'cleared', 'failed', 'skipped')),
  progress_error TEXT NOT NULL DEFAULT '',
  quarantined_at INTEGER,
  settled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, episode_key, provider, connection_id),
  FOREIGN KEY (run_id, episode_key) REFERENCES rewatch_episodes(run_id, episode_key) ON DELETE CASCADE,
  CHECK ((operation = 'read' AND desired_state = 'none')
    OR (operation = 'reset' AND desired_state = 'unplayed')
    OR (operation = 'restore' AND desired_state = 'watched')),
  CHECK (operation = 'read' OR baseline = 'watched'),
  CHECK (baseline IN ('unread', 'unknown') OR original_watched IS NOT NULL),
  CHECK (settlement IS NULL OR status <> 'in_flight')
);
CREATE INDEX IF NOT EXISTS idx_rewatch_targets_run_episode ON rewatch_targets(run_id, episode_key);
CREATE INDEX IF NOT EXISTS idx_rewatch_targets_connection ON rewatch_targets(provider, connection_id, settlement);
CREATE INDEX IF NOT EXISTS idx_rewatch_targets_open ON rewatch_targets(settlement, status, operation);
CREATE INDEX IF NOT EXISTS idx_rewatch_targets_item ON rewatch_targets(connection_id, item_id);

-- Any change to a run's episodes or targets advances its revision, whoever
-- writes it. The Wipe Data preview binds to these revisions.
CREATE TRIGGER IF NOT EXISTS trg_rewatch_episodes_revision_insert AFTER INSERT ON rewatch_episodes BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = NEW.run_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_episodes_revision_update AFTER UPDATE ON rewatch_episodes BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = NEW.run_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_revision_insert AFTER INSERT ON rewatch_targets BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = NEW.run_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_revision_update AFTER UPDATE ON rewatch_targets BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = NEW.run_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_revision_delete AFTER DELETE ON rewatch_targets BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = OLD.run_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_runs_revision_update AFTER UPDATE OF status, ended_at, show_key ON rewatch_runs
WHEN NEW.revision = OLD.revision BEGIN
  UPDATE rewatch_runs SET revision = revision + 1 WHERE id = NEW.id;
END;

-- Up Next and Show Detail read rewatch state, so every change invalidates the
-- history and up_next derived caches across processes.
CREATE TRIGGER IF NOT EXISTS trg_rewatch_runs_cache_insert AFTER INSERT ON rewatch_runs BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_runs_cache_update AFTER UPDATE ON rewatch_runs BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_runs_cache_delete AFTER DELETE ON rewatch_runs BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_episodes_cache_insert AFTER INSERT ON rewatch_episodes BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_episodes_cache_update AFTER UPDATE ON rewatch_episodes BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_episodes_cache_delete AFTER DELETE ON rewatch_episodes BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_cache_insert AFTER INSERT ON rewatch_targets BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_cache_update AFTER UPDATE ON rewatch_targets BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;
CREATE TRIGGER IF NOT EXISTS trg_rewatch_targets_cache_delete AFTER DELETE ON rewatch_targets BEGIN
  UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id IN ('history', 'up_next');
END;

-- Plekt Companion browser extension. Kept in step with server/src/utils/companion/schema.js.
CREATE TABLE IF NOT EXISTS companion_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  history_id TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  last_upload_at INTEGER,
  job_json TEXT
);

CREATE TABLE IF NOT EXISTS companion_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  client_version TEXT NOT NULL DEFAULT '',
  client_browser TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS companion_first_syncs (
  service TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('importing', 'finished', 'skipped')),
  import_id TEXT,
  token_id TEXT NOT NULL,
  cutoff_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  backup_name TEXT,
  settled_at INTEGER,
  PRIMARY KEY (service, profile_id),
  CHECK (state <> 'importing' OR import_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS companion_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  service_item_id TEXT NOT NULL,
  watched_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('movie', 'episode')),
  content_type TEXT NOT NULL CHECK (content_type IN ('main', 'trailer', 'other', 'unknown')),
  title TEXT NOT NULL,
  episode_title TEXT NOT NULL DEFAULT '',
  season INTEGER,
  episode INTEGER,
  year INTEGER,
  progress REAL,
  service_finished INTEGER NOT NULL DEFAULT 0 CHECK (service_finished IN (0, 1)),
  time_zone TEXT,
  sync_class TEXT NOT NULL CHECK (sync_class IN ('first_sync', 'normal')),
  status TEXT NOT NULL CHECK (status IN ('received', 'matching', 'matched', 'needs_review', 'recorded', 'duplicate', 'below_threshold', 'ignored', 'dismissed', 'failed')),
  reasons TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  match_json TEXT,
  suggestions_json TEXT,
  match_attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  approved_at INTEGER,
  approved_watched_at INTEGER,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  session_ms INTEGER,
  approved_reasons TEXT,
  match_rules INTEGER NOT NULL DEFAULT 1,
  UNIQUE (service, profile_id, service_item_id, watched_at)
);
CREATE INDEX IF NOT EXISTS idx_companion_observations_status ON companion_observations(status, updated_at);

CREATE TABLE IF NOT EXISTS companion_watch_links (
  watch_record_id TEXT PRIMARY KEY,
  observation_id INTEGER NOT NULL REFERENCES companion_observations(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('recorded', 'duplicate')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_companion_watch_links_observation ON companion_watch_links(observation_id);

CREATE TABLE IF NOT EXISTS companion_matches (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  service_item_id TEXT NOT NULL,
  media_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (service, service_item_id)
);

CREATE TABLE IF NOT EXISTS companion_deletions (
  id TEXT PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'episode')),
  media_key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  show_title TEXT NOT NULL DEFAULT '',
  season INTEGER,
  episode INTEGER,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  deleted_at INTEGER NOT NULL,
  watched_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_companion_deletions_media ON companion_deletions(media_key);
