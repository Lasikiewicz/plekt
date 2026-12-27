// Tables for the Plekt Companion browser extension. Every table lives in the
// user's own database. schema.sql carries the same definitions for fresh
// databases; test/companionStorage.test.js keeps the two in step.
export const COMPANION_MIGRATION_ID = 84;

export const COMPANION_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS companion_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  history_id TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  last_upload_at INTEGER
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
  deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_companion_deletions_media ON companion_deletions(media_key);
`;

export const companionMigration = {
  id: COMPANION_MIGRATION_ID,
  up(database) { database.exec(COMPANION_TABLES_SQL); },
};

// What saving watches needs: the length of the latest session (Netflix), the review
// reasons the user has already answered, the backup made for a first sync, and the
// date of one deleted watch when other watches of the title were kept.
export const COMPANION_HISTORY_COLUMNS = [
  ["companion_observations", "session_ms", "INTEGER"],
  ["companion_observations", "approved_reasons", "TEXT"],
  ["companion_first_syncs", "backup_name", "TEXT"],
  ["companion_deletions", "watched_at", "INTEGER"],
];

function addColumns(database, added) {
  for (const [table, column, type] of added) {
    const columns = database.pragma(`table_info(${table})`).map((entry) => entry.name);
    if (columns.length && !columns.includes(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export const companionHistoryMigration = {
  id: 85,
  up(database) { addColumns(database, COMPANION_HISTORY_COLUMNS); },
};

// Which version of the matching rules last looked at an item (MATCH_RULES in matchStore.js).
export const companionMatchRulesMigration = {
  id: 86,
  up(database) { addColumns(database, [["companion_observations", "match_rules", "INTEGER NOT NULL DEFAULT 1"]]); },
};

// When Plekt was done with everything an import brought (importState.js), and what the job last said about itself (history.js).
// An import that was already over keeps its list open. One that was still being checked is held until it is done.
export const companionImportStateMigration = {
  id: 88,
  up(database) {
    const columns = database.pragma("table_info(companion_first_syncs)").map((entry) => entry.name);
    addColumns(database, [["companion_first_syncs", "settled_at", "INTEGER"], ["companion_state", "job_json", "TEXT"]]);
    if (!columns.length || columns.includes("settled_at")) return;
    database.exec(`UPDATE companion_first_syncs SET settled_at = finished_at WHERE state = 'finished' AND NOT EXISTS (SELECT 1 FROM companion_observations o
      WHERE o.service = companion_first_syncs.service AND o.profile_id = companion_first_syncs.profile_id AND o.sync_class = 'first_sync' AND o.status IN ('received', 'matching', 'matched'))`);
  },
};
