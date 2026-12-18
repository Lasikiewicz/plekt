// Schema for show rewatch mode (plan/active/show-rewatch). Lives outside db.js
// and is registered as one migration. Every table lives in the tenant's own
// database, so rows never cross tenants. schema.sql carries the same table,
// index and trigger definitions for fresh databases; keep the two in step
// (test/rewatchState.test.js compares them).
export const REWATCH_MIGRATION_ID = 79;

// Fields on rewatch_targets are independent: desired_state, operation, status
// and settlement are never collapsed into one label. The labels used by the
// plan (pending_read, restoring, restored, ...) are derived predicates in
// rewatchState.js. The CHECKs below reject impossible combinations so a buggy
// caller fails loudly instead of authorizing a write.
export const REWATCH_TABLES_SQL = `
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
`;

// Rewatch reviews bind to (run, episode, reporting connection). The table's
// unique media_key index stays as it is: a rewatch review stores a scoped
// media_key (see rewatchReviewMediaKey in rewatchState.js), the same way Full
// Sync wizard reviews already do, so ordinary, wizard, source-mismatch and
// episode-order reviews keep their exact-match keys and never collide with it.
// The partial index makes the binding itself unique.
export const REWATCH_REVIEW_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_watch_reviews_rewatch_binding
  ON manual_watch_reviews(rewatch_run_id, rewatch_episode_key, connection_id)
  WHERE rewatch_run_id IS NOT NULL;
`;

export const rewatchMigration = {
  id: REWATCH_MIGRATION_ID,
  up(database) {
    database.exec(REWATCH_TABLES_SQL);
    const reviewColumns = new Set(database.pragma("table_info(manual_watch_reviews)").map((column) => column.name));
    if (reviewColumns.size) {
      if (!reviewColumns.has("rewatch_run_id")) database.exec("ALTER TABLE manual_watch_reviews ADD COLUMN rewatch_run_id TEXT");
      if (!reviewColumns.has("rewatch_episode_key")) database.exec("ALTER TABLE manual_watch_reviews ADD COLUMN rewatch_episode_key TEXT");
      database.exec(REWATCH_REVIEW_INDEX_SQL);
    }
  },
};
