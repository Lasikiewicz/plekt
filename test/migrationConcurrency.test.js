import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { migrationsFrom64 } from "../server/src/migrationsFrom64.js";

test("the merged migration repairs either variant of migration 84", () => {
  const migrateCompanion = migrationsFrom64.find(({ id }) => id === 84);
  const reconcile = migrationsFrom64.find(({ id }) => id === 87);
  for (const hasCompanion of [false, true]) {
    const database = new Database(":memory:");
    try {
      database.exec(`CREATE TABLE watch_history (
        id TEXT PRIMARY KEY, title TEXT, media_type TEXT, watched_at TEXT,
        source TEXT, sync_dispatch_telemetry TEXT, sync_dispatch_json TEXT
      )`);
      if (hasCompanion) {
        migrateCompanion.up(database);
        database.prepare("INSERT INTO companion_state (id, history_id, changed_at) VALUES (1, 'existing-history', 1)").run();
      }
      reconcile.up(database);
      reconcile.up(database);
      const columns = new Set(database.pragma("table_info(companion_observations)").map(({ name }) => name));
      assert.ok(columns.has("match_rules") && columns.has("session_ms"));
      assert.ok(database.pragma("index_list(watch_history)").some(({ name }) => name === "idx_watch_history_outstanding"));
      if (hasCompanion) assert.equal(database.prepare("SELECT history_id FROM companion_state").pluck().get(), "existing-history");
    } finally {
      database.close();
    }
  }
});

test("legacy schema migration is idempotent under concurrent process startup", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plembfin-legacy-concurrent-"));
  const dbPath = path.join(dataDir, "plembfin.db");
  const legacy = new Database(dbPath);
  legacy.exec(`CREATE TABLE watch_history (
    id TEXT PRIMARY KEY, title TEXT, title_lower TEXT, media_type TEXT, watched_at TEXT,
    media_key TEXT, show_title_lower TEXT, sync_dispatch_telemetry TEXT
  ); INSERT INTO watch_history (id) VALUES ('legacy-row');
  CREATE TABLE sync_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER, media_type TEXT, title TEXT, source TEXT, status TEXT,
    details TEXT, action TEXT, target_states TEXT, raw_payload_debug TEXT,
    activity_group_key TEXT, created_at INTEGER
  );
  INSERT INTO sync_history
    (timestamp, media_type, title, source, status, details, action, target_states, raw_payload_debug, activity_group_key, created_at)
  VALUES
    (1000, 'episode', 'The Curse of Oak Island - S12E01', 'trakt', 'success', '', 'watched', '[]',
     '{"ids":{"imdb":"tt3455408"},"showTitle":"The Curse of Oak Island","season":12,"episode":1}',
     'episode|imdb:tt3455408|s:12|e:1', 1000)`);
  legacy.close();

  const command = "import('./server/src/db.js').then(({db}) => { db.close(); })";
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", command], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, DATA_DIR: dataDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(output || `migration child exited ${code}`)));
  });

  try {
    await Promise.all([run(), run()]);
    const upgraded = new Database(dbPath, { readonly: true });
    const columns = new Set(upgraded.pragma("table_info(watch_history)").map((column) => column.name));
    for (const name of ["logo_url", "backdrop_url", "sync_retry_count", "sync_next_retry_at", "watch_provenance", "sync_match_ignored_at", "episode_title", "episode_title_status", "episode_title_checked_at", "episode_title_resolution_error"]) assert.ok(columns.has(name));
    assert.equal(upgraded.prepare("SELECT id FROM watch_history WHERE id='legacy-row'").get()?.id, "legacy-row");
    assert.deepEqual(upgraded.prepare("SELECT id FROM schema_migrations ORDER BY id").all().map((row) => row.id), Array.from({ length: 94 }, (_, index) => index + 1));
    const historyIndexes = new Set(upgraded.pragma("index_list(watch_history)").map((row) => row.name));
    assert.ok(historyIndexes.has("idx_watch_history_outstanding") && historyIndexes.has("idx_watch_history_movie_retry_title"));
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='silo_playback_checkpoints'").get());
    const posterIndexes = new Set(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='poster_cache'").all().map((row) => row.name));
    assert.ok(posterIndexes.has("idx_poster_cache_media_variant") && posterIndexes.has("idx_poster_cache_storage_path"));
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='media_connections'").get());
    const connectionColumns = new Set(upgraded.pragma("table_info(media_connections)").map((column) => column.name));
    assert.ok(connectionColumns.has("server_credential_ciphertext"));
    assert.ok(connectionColumns.has("server_owned"));
    const connectionIndexes = new Set(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='media_connections'").all().map((row) => row.name));
    assert.ok(!connectionIndexes.has("media_connections_one_enabled_provider"));
    assert.ok(connectionIndexes.has("media_connections_one_enabled_server"));
    assert.ok(connectionIndexes.has("media_connections_provider_status"));
    for (const column of ["sync_dispatch_json", "source_connection_id", "source_server_id"]) {
      assert.ok(columns.has(column), `watch_history.${column}`);
      assert.ok(upgraded.pragma("table_info(playback_progress)").some((col) => col.name === column), `playback_progress.${column}`);
    }
    for (const [table, indexName] of [
      ["manual_watch_reviews", "idx_manual_watch_reviews_connection"],
      ["active_sessions", "idx_active_sessions_connection"],
      ["live_tracking_cache", "idx_live_tracking_connection"],
    ]) {
      const tableCols = new Set(upgraded.pragma(`table_info(${table})`).map((col) => col.name));
      assert.ok(tableCols.has("connection_id") && tableCols.has("server_id"), table);
      assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name=? AND name=?").get(table, indexName), indexName);
    }
    const pkCols = (table) => upgraded.pragma(`table_info(${table})`).filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name);
    assert.deepEqual(pkCols("up_next_provider_items"), ["provider", "connection_id", "feed_kind", "provider_item_id"]);
    assert.deepEqual(pkCols("up_next_provider_feed_state"), ["provider", "connection_id", "feed_kind"]);
    assert.ok(upgraded.pragma("table_info(up_next_library_items)").some((col) => col.name === "connection_id"));
    assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_up_next_library_items_provider_connection'").get());
    assert.deepEqual(pkCols("up_next_rail_seeds"), ["provider", "connection_id", "provider_item_id"]);
    assert.deepEqual(pkCols("personal_rating_sources"), ["provider", "connection_id", "media_key"]);
    assert.deepEqual(pkCols("personal_rating_sync_queue"), ["provider", "connection_id", "media_key"]);
    assert.deepEqual(pkCols("personal_rating_sync_runs"), ["provider", "connection_id"]);
    assert.deepEqual(pkCols("personal_list_targets"), ["list_id", "provider", "connection_id"]);
    assert.deepEqual(pkCols("personal_list_entry_ledger"), ["list_id", "provider", "connection_id", "remote_entry_id"]);
    assert.deepEqual(pkCols("personal_list_item_availability"), ["list_id", "media_key", "provider", "connection_id"]);
    assert.deepEqual(pkCols("personal_list_held_changes"), ["list_id", "provider", "connection_id", "kind"]);
    assert.deepEqual(upgraded.pragma("foreign_key_check"), []);
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tracker_connections'").get());
    const trackerColumns = new Set(upgraded.pragma("table_info(tracker_connections)").map((column) => column.name));
    assert.ok(trackerColumns.has("history_synced_at"));
    assert.ok(upgraded.pragma("table_info(tracker_observations)").some((column) => column.name === "attention_required"));
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tracker_play_history'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_rating_sources'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_rating_sync_queue'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_rating_sync_runs'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='up_next_provider_items'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='up_next_provider_feed_state'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='up_next_manual_shows'").get());
    assert.ok(upgraded.pragma("table_info(up_next_manual_shows)").some((column) => column.name === "target_season"));
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recommendation_exclusions'").get());
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='season_offer_dismissals'").get());
    const ratingColumns = new Set(upgraded.pragma("table_info(personal_ratings)").map((column) => column.name));
    for (const name of ["episode_tmdb_id", "episode_tvdb_id", "episode_imdb_id", "origin", "canonical_updated_at"]) assert.ok(ratingColumns.has(name));
    assert.equal(
      upgraded.prepare("SELECT activity_group_key FROM sync_history WHERE title = 'The Curse of Oak Island - S12E01'").get()?.activity_group_key,
      "show|title:the-curse-of-oak-island",
    );
    upgraded.close();
  } finally {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      // Windows can retain a transient SQLite file handle after both child
      // processes have exited. Cleanup must not turn a successful migration
      // assertion into a test failure; the OS temp directory reclaims it.
      if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
    }
  }
});
