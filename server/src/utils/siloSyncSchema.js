export function migrateSiloSyncTables(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS silo_playback_checkpoints (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL,
      window_ended_after TEXT, last_completed_ended_at TEXT, active_cursor TEXT,
      active_window_start TEXT, active_window_end TEXT, last_polled_at TEXT, last_error TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, silo_server_id, profile_id)
    );
    CREATE TABLE IF NOT EXISTS silo_playback_receipts (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL, session_id TEXT NOT NULL,
      media_item_id TEXT, media_type TEXT, library_id TEXT, completed INTEGER NOT NULL DEFAULT 0,
      end_reason TEXT, started_at TEXT, ended_at TEXT, played_seconds REAL, end_position_seconds REAL,
      duration_seconds REAL, compat_origin INTEGER, is_jellyfin_client INTEGER NOT NULL DEFAULT 0,
      replaced_by_session_id TEXT, outcome TEXT NOT NULL, watch_history_id TEXT, media_key TEXT,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, silo_server_id, profile_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_silo_playback_receipts_item_ended
      ON silo_playback_receipts(connection_id, silo_server_id, profile_id, media_item_id, ended_at);
    CREATE INDEX IF NOT EXISTS idx_silo_playback_receipts_media_key
      ON silo_playback_receipts(connection_id, media_key);
    CREATE TABLE IF NOT EXISTS silo_state_observations (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL, content_id TEXT NOT NULL,
      media_type TEXT NOT NULL, series_id TEXT, season_number INTEGER, episode_number INTEGER,
      library_id TEXT, media_key TEXT, played INTEGER NOT NULL DEFAULT 0, watched_count INTEGER,
      unplayed_count INTEGER, position_seconds REAL, duration_seconds REAL, progress_updated_at TEXT,
      observed_at TEXT NOT NULL, confirmed_played_at TEXT, last_source TEXT, last_writeback_at TEXT,
      last_writeback_state TEXT,
      PRIMARY KEY (connection_id, silo_server_id, profile_id, content_id)
    );
    CREATE INDEX IF NOT EXISTS idx_silo_state_observations_series
      ON silo_state_observations(connection_id, silo_server_id, profile_id, series_id);
    CREATE INDEX IF NOT EXISTS idx_silo_state_observations_media_key
      ON silo_state_observations(connection_id, media_key);
    CREATE TABLE IF NOT EXISTS silo_writeback_configs (
      connection_id TEXT PRIMARY KEY, mode TEXT NOT NULL, webhook_connection_id TEXT,
      external_user_id TEXT NOT NULL, webhook_url_ciphertext TEXT NOT NULL, webhook_url_iv TEXT NOT NULL,
      webhook_url_tag TEXT NOT NULL, token_version INTEGER NOT NULL DEFAULT 1,
      provisioned_at TEXT, last_verified_at TEXT, last_error TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS silo_writeback_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL,
      profile_id TEXT NOT NULL, media_key TEXT NOT NULL, content_id TEXT, action TEXT NOT NULL,
      source_timestamp TEXT NOT NULL, position_seconds REAL, duration_seconds REAL, payload_json TEXT,
      status TEXT NOT NULL, delivery_http_status INTEGER, readback_checked_at TEXT, readback_detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_silo_writeback_deliveries_item_status
      ON silo_writeback_deliveries(connection_id, silo_server_id, profile_id, media_key, status);
    CREATE INDEX IF NOT EXISTS idx_silo_writeback_deliveries_status_ts
      ON silo_writeback_deliveries(status, source_timestamp);
  `);
}
