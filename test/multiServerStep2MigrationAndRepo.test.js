import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function runInIsolatedDir(dataDir, script, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        PLEKT_CREDENTIAL_KEY: "11".repeat(32),
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(output || `child exited with code ${code}`));
    });
    child.stdin.end(script);
  });
}

function cleanupTempDir(dataDir) {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
  }
}

test("Migration 67 upgrades pre-67 single-server database to connection-scoped schema without losing data", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-mig67-"));
  const dbPath = path.join(dataDir, "plekt.db");
  const now = 1700000000000;

  const legacy = new Database(dbPath);
  legacy.pragma("foreign_keys = ON");
  legacy.exec(`
    CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER);

    CREATE TABLE media_auth_devices (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
      device_identifier TEXT NOT NULL,
      legacy_client_identifier TEXT,
      device_name TEXT NOT NULL,
      public_jwk TEXT,
      private_key_ciphertext TEXT,
      private_key_iv TEXT,
      private_key_tag TEXT,
      key_version INTEGER NOT NULL DEFAULT 1,
      retired_at INTEGER,
      replacement_device_id TEXT REFERENCES media_auth_devices(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX media_auth_devices_one_active_provider
      ON media_auth_devices(provider) WHERE retired_at IS NULL;
    CREATE UNIQUE INDEX media_auth_devices_identifier
      ON media_auth_devices(provider, device_identifier);

    CREATE TABLE media_connections (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
      base_url TEXT NOT NULL,
      server_id TEXT NOT NULL,
      server_name TEXT,
      auth_device_id TEXT NOT NULL REFERENCES media_auth_devices(id),
      remote_user_id TEXT NOT NULL,
      remote_username TEXT,
      auth_kind TEXT NOT NULL CHECK (auth_kind IN ('plex_jwt', 'plex_managed_jwt', 'plex_legacy', 'emby_user', 'jellyfin_quick_connect', 'jellyfin_user', 'legacy')),
      credential_ciphertext TEXT NOT NULL,
      credential_iv TEXT NOT NULL,
      credential_tag TEXT NOT NULL,
      token_version INTEGER NOT NULL DEFAULT 1,
      server_credential_ciphertext TEXT,
      server_credential_iv TEXT,
      server_credential_tag TEXT,
      server_token_version INTEGER NOT NULL DEFAULT 1,
      access_token_expires_at INTEGER,
      last_refreshed_at INTEGER,
      refresh_failure_count INTEGER NOT NULL DEFAULT 0,
      refresh_lease_owner TEXT,
      refresh_lease_expires_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('connected', 'reauth_required', 'disabled', 'legacy')),
      last_validated_at INTEGER,
      server_owned INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX media_connections_one_enabled_provider
      ON media_connections(provider) WHERE status IN ('connected', 'reauth_required', 'legacy');
    CREATE INDEX media_connections_device ON media_connections(auth_device_id);

    CREATE TABLE up_next_provider_items (
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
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
      PRIMARY KEY (provider, feed_kind, provider_item_id)
    );
    CREATE INDEX idx_up_next_provider_items_feed ON up_next_provider_items(provider, feed_kind, feed_generation);
    CREATE INDEX idx_up_next_provider_items_media_key ON up_next_provider_items(media_key);
    CREATE INDEX idx_up_next_provider_items_coordinate ON up_next_provider_items(media_type, season, episode);

    CREATE TABLE up_next_provider_feed_state (
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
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
      PRIMARY KEY (provider, feed_kind)
    );

    CREATE TABLE up_next_library_items (
      lookup_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_item_id TEXT NOT NULL,
      resolved_at INTEGER NOT NULL
    );

    CREATE TABLE up_next_rail_seeds (
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
      provider_item_id TEXT NOT NULL,
      position_ms INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      media_key TEXT,
      title TEXT,
      seeded_at INTEGER NOT NULL,
      PRIMARY KEY (provider, provider_item_id)
    );
    CREATE INDEX idx_up_next_rail_seeds_seeded_at ON up_next_rail_seeds(seeded_at);

    CREATE TABLE personal_rating_sources (
      provider TEXT NOT NULL,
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
      PRIMARY KEY (provider, media_key)
    );
    CREATE INDEX idx_personal_rating_sources_snapshot ON personal_rating_sources(provider, last_snapshot_generation, remote_state);

    CREATE TABLE personal_rating_sync_queue (
      provider TEXT NOT NULL,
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
      PRIMARY KEY (provider, media_key)
    );
    CREATE INDEX idx_personal_rating_sync_queue_due ON personal_rating_sync_queue(status, next_attempt_at, updated_at);

    CREATE TABLE personal_rating_sync_runs (
      provider TEXT PRIMARY KEY,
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
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE personal_lists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      order_updated_at INTEGER,
      deleted_at INTEGER,
      deleted_origin TEXT,
      rule_json TEXT,
      rule_checked_at INTEGER,
      rule_error TEXT,
      rule_hold_json TEXT,
      rule_hold_confirmed_at INTEGER,
      remove_watched INTEGER NOT NULL DEFAULT 0,
      kind TEXT CHECK (kind IN ('movie', 'tv', 'mixed'))
    );

    CREATE TABLE personal_list_items (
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
      PRIMARY KEY (list_id, media_key)
    );

    CREATE TABLE personal_list_targets (
      list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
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
      PRIMARY KEY (list_id, provider)
    );

    CREATE TABLE personal_list_entry_ledger (
      list_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      remote_entry_id TEXT NOT NULL,
      provider_item_id TEXT NOT NULL,
      media_key TEXT,
      season INTEGER,
      episode INTEGER,
      remote_position INTEGER,
      origin TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      absent_reads INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (list_id, provider, remote_entry_id),
      FOREIGN KEY (list_id, provider) REFERENCES personal_list_targets(list_id, provider) ON DELETE CASCADE
    );
    CREATE INDEX idx_personal_list_entry_ledger_item ON personal_list_entry_ledger(list_id, provider, provider_item_id);

    CREATE TABLE personal_list_item_availability (
      list_id TEXT NOT NULL,
      media_key TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
      status TEXT NOT NULL CHECK (status IN ('available', 'missing')),
      episode_count INTEGER,
      reason TEXT,
      checked_at INTEGER NOT NULL,
      PRIMARY KEY (list_id, media_key, provider),
      FOREIGN KEY (list_id, media_key) REFERENCES personal_list_items(list_id, media_key) ON DELETE CASCADE
    );

    CREATE TABLE personal_list_held_changes (
      list_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('removals', 'delete')),
      entry_ids TEXT,
      change_count INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      held_at INTEGER NOT NULL,
      confirmed_at INTEGER,
      PRIMARY KEY (list_id, provider, kind),
      FOREIGN KEY (list_id, provider) REFERENCES personal_list_targets(list_id, provider) ON DELETE CASCADE
    );

    CREATE TABLE manual_watch_reviews (
      id TEXT PRIMARY KEY,
      media_key TEXT NOT NULL,
      source TEXT NOT NULL,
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
      reviewed_at INTEGER
    );
    CREATE UNIQUE INDEX idx_manual_watch_reviews_media_key ON manual_watch_reviews(media_key);
    CREATE INDEX idx_manual_watch_reviews_pending ON manual_watch_reviews(status, updated_at DESC);

    CREATE TABLE active_sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      media_type TEXT,
      source TEXT,
      progress REAL,
      offset_ms INTEGER,
      duration_ms INTEGER,
      season INTEGER,
      episode INTEGER,
      poster_url TEXT,
      ids TEXT,
      event TEXT,
      client TEXT,
      updated_at INTEGER,
      expire_at INTEGER
    );

    CREATE TABLE live_tracking_cache (
      session_id TEXT PRIMARY KEY,
      title TEXT,
      source_platform TEXT,
      last_progress REAL,
      updated_at INTEGER,
      completed_at INTEGER,
      payload TEXT,
      expire_at INTEGER
    );

    CREATE TABLE watch_history (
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
      updated_at INTEGER
    );

    CREATE TABLE playback_progress (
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
      sync_dispatch_telemetry TEXT
    );
  `);

  const insertMig = legacy.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)");
  for (let id = 1; id <= 66; id += 1) insertMig.run(id, now);

  legacy.prepare(`
    INSERT INTO media_auth_devices (id, provider, device_identifier, legacy_client_identifier, device_name, created_at, updated_at)
    VALUES ('dev-plex-1', 'plex', 'dev-ident-1', 'dev-ident-1-pms', 'Plekt Plex', ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO media_connections (
      id, provider, base_url, server_id, server_name, auth_device_id, remote_user_id, remote_username,
      auth_kind, credential_ciphertext, credential_iv, credential_tag, status, server_owned, created_at, updated_at
    ) VALUES (
      'conn-plex-1', 'plex', 'http://192.168.1.10:32400', 'srv-plex-1', 'Primary Plex', 'dev-plex-1', 'user-1', 'Owner',
      'plex_legacy', 'cipher', 'iv', 'tag', 'connected', 1, ?, ?
    )
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO up_next_provider_items (
      provider, feed_kind, provider_item_id, media_key, media_type, title, observed_at, feed_generation, last_seen_at
    ) VALUES ('plex', 'resume', 'plex-up-1', 'movie:tmdb:100', 'movie', 'Pre67 Movie', ?, 3, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO up_next_provider_feed_state (provider, feed_kind, current_generation, active_generation, status, item_count, updated_at)
    VALUES ('plex', 'resume', 3, 3, 'succeeded', 1, ?)
  `).run(now);

  legacy.prepare(`
    INSERT INTO up_next_library_items (lookup_key, provider, provider_item_id, resolved_at)
    VALUES ('movie:tmdb:100', 'plex', 'plex-lib-1', ?)
  `).run(now);

  legacy.prepare(`
    INSERT INTO up_next_rail_seeds (provider, provider_item_id, position_ms, duration_ms, media_key, title, seeded_at)
    VALUES ('plex', 'plex-seed-1', 120000, 6000000, 'movie:tmdb:100', 'Pre67 Movie', ?)
  `).run(now);

  const mediaJson = JSON.stringify({ type: "movie", title: "Rated Movie", tmdb_id: "200" });
  legacy.prepare(`
    INSERT INTO personal_rating_sources (provider, media_key, media_json, provider_item_id, remote_rating, remote_state, sync_status)
    VALUES ('plex', 'movie:tmdb:200', ?, 'plex-rate-1', 8, 'rated', 'synced'),
           ('trakt', 'movie:tmdb:200', ?, 'trakt-rate-1', 9, 'rated', 'synced')
  `).run(mediaJson, mediaJson);

  legacy.prepare(`
    INSERT INTO personal_rating_sync_queue (provider, media_key, media_json, desired_state, desired_rating, source, intent_id, created_at, updated_at)
    VALUES ('plex', 'movie:tmdb:200', ?, 'rated', 8, 'manual', 'intent-plex-1', ?, ?),
           ('trakt', 'movie:tmdb:200', ?, 'rated', 9, 'manual', 'intent-trakt-1', ?, ?)
  `).run(mediaJson, now, now, mediaJson, now, now);

  legacy.prepare(`
    INSERT INTO personal_rating_sync_runs (provider, run_id, generation, mode, status, baseline_complete, updated_at)
    VALUES ('plex', 'run-plex-1', 2, 'baseline', 'succeeded', 1, ?),
           ('trakt', 'run-trakt-1', 4, 'baseline', 'succeeded', 1, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO personal_lists (id, name, kind, created_at, updated_at)
    VALUES ('list-1', 'Pre67 List', 'movie', ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO personal_list_items (list_id, media_key, media_type, title, tmdb_id, position, created_at, updated_at)
    VALUES ('list-1', 'movie:tmdb:300', 'movie', 'Playlist Movie', '300', 0, ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO personal_list_targets (list_id, provider, desired_state, remote_playlist_id, remote_name, created_at, updated_at)
    VALUES ('list-1', 'plex', 'present', 'pl-remote-1', 'Pre67 List', ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO personal_list_entry_ledger (list_id, provider, remote_entry_id, provider_item_id, media_key, origin, first_seen_at, last_seen_at)
    VALUES ('list-1', 'plex', 'entry-1', 'plex-pl-item-1', 'movie:tmdb:300', 'provider', ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO personal_list_item_availability (list_id, media_key, provider, status, checked_at)
    VALUES ('list-1', 'movie:tmdb:300', 'plex', 'available', ?)
  `).run(now);

  legacy.prepare(`
    INSERT INTO personal_list_held_changes (list_id, provider, kind, entry_ids, change_count, reason, held_at)
    VALUES ('list-1', 'plex', 'removals', '["entry-1"]', 1, 'Safety hold', ?)
  `).run(now);

  legacy.prepare(`
    INSERT INTO manual_watch_reviews (id, media_key, source, source_item_id, title, media_type, source_fingerprint, media_json, status, created_at, updated_at)
    VALUES ('rev-1', 'movie:tmdb:400', 'plex', 'plex-rev-1', 'Review Movie', 'movie', 'fp-1', ?, 'pending', ?, ?)
  `).run(mediaJson, now, now);

  legacy.prepare(`
    INSERT INTO active_sessions (id, title, media_type, source, progress, offset_ms, duration_ms, updated_at, expire_at)
    VALUES ('sess-1', 'Active Movie', 'movie', 'plex', 45.5, 100000, 220000, ?, ?)
  `).run(now, now + 60000);

  legacy.prepare(`
    INSERT INTO live_tracking_cache (session_id, title, source_platform, last_progress, updated_at, expire_at)
    VALUES ('live-1', 'Live Movie', 'plex', 72.0, ?, ?)
  `).run(now, now + 60000);

  legacy.prepare(`
    INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, sync_action, media_key, created_at, updated_at)
    VALUES ('wh-1', 'Pre67 Watch', 'pre67 watch', 'movie', '2026-12-01T12:00:00Z', 'plex', '500', 'watched', 'movie:tmdb:500', ?, ?)
  `).run(now, now);

  legacy.prepare(`
    INSERT INTO playback_progress (media_key, title, media_type, source, tmdb_id, position_ms, duration_ms, progress, updated_at)
    VALUES ('movie:tmdb:600', 'Pre67 Progress', 'movie', 'plex', '600', 50000, 200000, 25.0, ?)
  `).run(now);

  legacy.close();

  try {
    await runInIsolatedDir(dataDir, `
      import assert from "node:assert/strict";
      const { db } = await import("./server/src/db.js");

      const migrations = db.prepare("SELECT id FROM schema_migrations ORDER BY id").all().map((r) => r.id);
      assert.ok(migrations.includes(67), "schema_migrations should include 67");
      assert.deepEqual(db.pragma("foreign_key_check"), [], "foreign_key_check should be empty");

      const connIndexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='media_connections'").all().map((r) => r.name));
      assert.ok(!connIndexes.has("media_connections_one_enabled_provider"), "old provider uniqueness index removed");
      assert.ok(connIndexes.has("media_connections_one_enabled_server"), "new (provider, server_id) uniqueness index exists");

      // Verify all existing single-server rows survived and received expected connection_id / server_id backfill
      assert.equal(db.prepare("SELECT connection_id FROM up_next_provider_items WHERE provider='plex' AND provider_item_id='plex-up-1'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM up_next_provider_feed_state WHERE provider='plex' AND feed_kind='resume'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM up_next_library_items WHERE lookup_key='movie:tmdb:100'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM up_next_rail_seeds WHERE provider='plex' AND provider_item_id='plex-seed-1'").get()?.connection_id, "conn-plex-1");

      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sources WHERE provider='plex' AND media_key='movie:tmdb:200'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sources WHERE provider='trakt' AND media_key='movie:tmdb:200'").get()?.connection_id, "");
      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sync_queue WHERE provider='plex' AND media_key='movie:tmdb:200'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sync_queue WHERE provider='trakt' AND media_key='movie:tmdb:200'").get()?.connection_id, "");
      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sync_runs WHERE provider='plex'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_rating_sync_runs WHERE provider='trakt'").get()?.connection_id, "");

      assert.equal(db.prepare("SELECT connection_id FROM personal_list_targets WHERE list_id='list-1' AND provider='plex'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_list_entry_ledger WHERE list_id='list-1' AND provider='plex' AND remote_entry_id='entry-1'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_list_item_availability WHERE list_id='list-1' AND media_key='movie:tmdb:300' AND provider='plex'").get()?.connection_id, "conn-plex-1");
      assert.equal(db.prepare("SELECT connection_id FROM personal_list_held_changes WHERE list_id='list-1' AND provider='plex' AND kind='removals'").get()?.connection_id, "conn-plex-1");

      const review = db.prepare("SELECT connection_id, server_id FROM manual_watch_reviews WHERE id='rev-1'").get();
      assert.deepEqual(review, { connection_id: "conn-plex-1", server_id: "srv-plex-1" });
      const session = db.prepare("SELECT connection_id, server_id FROM active_sessions WHERE id='sess-1'").get();
      assert.deepEqual(session, { connection_id: "conn-plex-1", server_id: "srv-plex-1" });
      const live = db.prepare("SELECT connection_id, server_id FROM live_tracking_cache WHERE session_id='live-1'").get();
      assert.deepEqual(live, { connection_id: "conn-plex-1", server_id: "srv-plex-1" });

      // Insert a second Plex connection (conn-plex-2, srv-plex-2) and verify coexisting rows across all multi-server tables
      const now = Date.now();
      db.prepare(\`
        INSERT INTO media_connections (
          id, provider, base_url, server_id, server_name, auth_device_id, remote_user_id, remote_username,
          auth_kind, credential_ciphertext, credential_iv, credential_tag, status, server_owned, created_at, updated_at
        ) VALUES (
          'conn-plex-2', 'plex', 'http://192.168.1.11:32400', 'srv-plex-2', 'Friend Plex', 'dev-plex-1', 'user-1', 'Owner',
          'plex_legacy', 'cipher2', 'iv2', 'tag2', 'connected', 0, ?, ?
        )
      \`).run(now, now);

      db.prepare(\`
        INSERT INTO up_next_provider_items (
          provider, connection_id, feed_kind, provider_item_id, media_key, media_type, title, observed_at, feed_generation, last_seen_at
        ) VALUES ('plex', 'conn-plex-2', 'resume', 'plex-up-1', 'movie:tmdb:100', 'movie', 'Pre67 Movie', ?, 1, ?)
      \`).run(now, now);

      db.prepare(\`
        INSERT INTO up_next_provider_feed_state (provider, connection_id, feed_kind, current_generation, active_generation, status, item_count, updated_at)
        VALUES ('plex', 'conn-plex-2', 'resume', 1, 1, 'succeeded', 1, ?)
      \`).run(now);

      db.prepare(\`
        INSERT INTO up_next_rail_seeds (provider, connection_id, provider_item_id, position_ms, duration_ms, media_key, title, seeded_at)
        VALUES ('plex', 'conn-plex-2', 'plex-seed-1', 120000, 6000000, 'movie:tmdb:100', 'Pre67 Movie', ?)
      \`).run(now);

      const mediaJson = JSON.stringify({ type: "movie", title: "Rated Movie", tmdb_id: "200" });
      db.prepare(\`
        INSERT INTO personal_rating_sources (provider, connection_id, media_key, media_json, provider_item_id, remote_rating, remote_state, sync_status)
        VALUES ('plex', 'conn-plex-2', 'movie:tmdb:200', ?, 'plex-rate-1', 7, 'rated', 'synced')
      \`).run(mediaJson);

      db.prepare(\`
        INSERT INTO personal_rating_sync_queue (provider, connection_id, media_key, media_json, desired_state, desired_rating, source, intent_id, created_at, updated_at)
        VALUES ('plex', 'conn-plex-2', 'movie:tmdb:200', ?, 'rated', 7, 'manual', 'intent-plex-2', ?, ?)
      \`).run(mediaJson, now, now);

      db.prepare(\`
        INSERT INTO personal_rating_sync_runs (provider, connection_id, run_id, generation, mode, status, baseline_complete, updated_at)
        VALUES ('plex', 'conn-plex-2', 'run-plex-2', 1, 'baseline', 'succeeded', 1, ?)
      \`).run(now);

      db.prepare(\`
        INSERT INTO personal_list_targets (list_id, provider, connection_id, desired_state, remote_playlist_id, remote_name, created_at, updated_at)
        VALUES ('list-1', 'plex', 'conn-plex-2', 'present', 'pl-remote-2', 'Pre67 List', ?, ?)
      \`).run(now, now);

      db.prepare(\`
        INSERT INTO personal_list_entry_ledger (list_id, provider, connection_id, remote_entry_id, provider_item_id, media_key, origin, first_seen_at, last_seen_at)
        VALUES ('list-1', 'plex', 'conn-plex-2', 'entry-1', 'plex-pl-item-1', 'movie:tmdb:300', 'provider', ?, ?)
      \`).run(now, now);

      db.prepare(\`
        INSERT INTO personal_list_item_availability (list_id, media_key, provider, connection_id, status, checked_at)
        VALUES ('list-1', 'movie:tmdb:300', 'plex', 'conn-plex-2', 'missing', ?)
      \`).run(now);

      db.prepare(\`
        INSERT INTO personal_list_held_changes (list_id, provider, connection_id, kind, entry_ids, change_count, reason, held_at)
        VALUES ('list-1', 'plex', 'conn-plex-2', 'removals', '["entry-1"]', 1, 'Safety hold 2', ?)
      \`).run(now);

      // Verify both connections coexist
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM up_next_provider_items WHERE provider='plex' AND provider_item_id='plex-up-1'").get().c, 2);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_list_targets WHERE list_id='list-1' AND provider='plex'").get().c, 2);

      // Deleting personal_list_targets for conn-plex-2 cascades ONLY to conn-plex-2 ledger & held_changes
      db.prepare("DELETE FROM personal_list_targets WHERE list_id='list-1' AND provider='plex' AND connection_id='conn-plex-2'").run();

      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_list_entry_ledger WHERE list_id='list-1' AND provider='plex' AND connection_id='conn-plex-2'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_list_held_changes WHERE list_id='list-1' AND provider='plex' AND connection_id='conn-plex-2'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_list_entry_ledger WHERE list_id='list-1' AND provider='plex' AND connection_id='conn-plex-1'").get().c, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_list_held_changes WHERE list_id='list-1' AND provider='plex' AND connection_id='conn-plex-1'").get().c, 1);

      db.close();
    `);
  } finally {
    cleanupTempDir(dataDir);
  }
});

test("mediaConnectionRepo manages multiple connections per provider cleanly", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-repo-"));
  try {
    await runInIsolatedDir(dataDir, `
      import assert from "node:assert/strict";
      const repo = await import("./server/src/utils/mediaConnectionRepo.js");
      const { db } = await import("./server/src/db.js");

      const plexDevice = repo.getOrCreatePlexAuthDevice({ deviceName: "Plekt Plex Test" });
      const jfDevice = repo.getOrCreateAuthDevice("jellyfin", { deviceName: "Plekt Jellyfin Test" });

      const plexOwned = repo.saveMediaConnection({
        provider: "plex",
        baseUrl: "http://192.168.1.10:32400",
        serverId: "server-owned",
        serverName: "Home Plex",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "plex-owned-account-token",
        serverCredential: "plex-owned-server-token",
        serverOwned: true,
      });

      const plexShared = repo.saveMediaConnection({
        provider: "plex",
        baseUrl: "http://192.168.1.11:32400",
        serverId: "server-shared",
        serverName: "Friend Plex",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "plex-shared-account-token",
        serverCredential: "plex-shared-server-token",
        serverOwned: false,
      });

      const jf1 = repo.saveMediaConnection({
        provider: "jellyfin",
        baseUrl: "http://192.168.1.20:8096",
        serverId: "jf-1",
        serverName: "Jellyfin One",
        authDeviceId: jfDevice.id,
        remoteUserId: "jf-user-1",
        remoteUsername: "Alice",
        authKind: "jellyfin_user",
        credential: "jf-secret-1",
      });

      const jf2 = repo.saveMediaConnection({
        provider: "jellyfin",
        baseUrl: "http://192.168.1.21:8096",
        serverId: "jf-2",
        serverName: "Jellyfin Two",
        authDeviceId: jfDevice.id,
        remoteUserId: "jf-user-2",
        remoteUsername: "Bob",
        authKind: "jellyfin_user",
        credential: "jf-secret-2",
      });

      const all = repo.listMediaConnections();
      assert.equal(all.length, 4);
      assert.ok(all.every((c) => c.status === "connected"));

      const plexList = repo.listMediaConnections({ provider: "plex" });
      assert.equal(plexList.length, 2);
      assert.equal(plexList[0].serverId, "server-owned");
      assert.equal(plexList[0].serverOwned, true);
      assert.equal(plexList[1].serverId, "server-shared");
      assert.equal(plexList[1].serverOwned, false);

      assert.equal(repo.getMediaConnectionById(plexOwned.id, { includeCredential: true }).serverCredential, "plex-owned-server-token");
      assert.equal(repo.getMediaConnectionById(plexShared.id, { includeCredential: true }).serverCredential, "plex-shared-server-token");
      assert.equal(repo.getMediaConnectionById(jf1.id, { includeCredential: true }).credential, "jf-secret-1");
      assert.equal(repo.getMediaConnectionById(jf2.id, { includeCredential: true }).credential, "jf-secret-2");

      const foundShared = repo.getMediaConnection({ provider: "plex", serverId: "server-shared" });
      assert.equal(foundShared?.id, plexShared.id);

      // Update server-shared in place by id; server-owned must remain untouched
      const updatedShared = repo.saveMediaConnection({
        id: plexShared.id,
        provider: "plex",
        baseUrl: "http://192.168.1.12:32400",
        serverId: "server-shared",
        serverName: "Friend Plex Renamed",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "plex-shared-account-token-v2",
        serverCredential: "plex-shared-server-token-v2",
        serverOwned: false,
      });
      assert.equal(updatedShared.id, plexShared.id);
      assert.equal(updatedShared.serverName, "Friend Plex Renamed");
      assert.equal(repo.getMediaConnectionById(plexOwned.id)?.status, "connected");
      assert.equal(repo.getMediaConnectionById(plexOwned.id, { includeCredential: true })?.serverCredential, "plex-owned-server-token");

      // Saving a new connection for the SAME (provider: 'plex', serverId: 'server-shared') supersedes ONLY old server-shared
      const replacedShared = repo.saveMediaConnection({
        provider: "plex",
        baseUrl: "http://192.168.1.13:32400",
        serverId: "server-shared",
        serverName: "Friend Plex Reconnected",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "plex-shared-account-token-v3",
        serverCredential: "plex-shared-server-token-v3",
        serverOwned: false,
      });
      assert.notEqual(replacedShared.id, plexShared.id);
      const oldSharedRow = db.prepare("SELECT * FROM media_connections WHERE id = ?").get(plexShared.id);
      assert.equal(oldSharedRow.status, "disabled");
      assert.equal(oldSharedRow.credential_ciphertext, "");
      assert.equal(oldSharedRow.credential_iv, "");
      assert.equal(oldSharedRow.credential_tag, "");
      assert.equal(oldSharedRow.server_credential_ciphertext, null);
      assert.equal(oldSharedRow.server_credential_iv, null);
      assert.equal(oldSharedRow.server_credential_tag, null);

      const ownedAfterReplace = repo.getMediaConnectionById(plexOwned.id, { includeCredential: true });
      assert.equal(ownedAfterReplace.status, "connected");
      assert.equal(ownedAfterReplace.serverCredential, "plex-owned-server-token");

      // disableMediaConnection({ connectionId: jf1.id }) disables & wipes ONLY jf1
      assert.equal(repo.disableMediaConnection({ connectionId: jf1.id }), true);
      const jf1Row = db.prepare("SELECT * FROM media_connections WHERE id = ?").get(jf1.id);
      assert.equal(jf1Row.status, "disabled");
      assert.equal(jf1Row.credential_ciphertext, "");
      assert.equal(jf1Row.credential_iv, "");
      assert.equal(jf1Row.credential_tag, "");
      assert.equal(repo.getMediaConnectionById(jf2.id, { includeCredential: true })?.status, "connected");
      assert.equal(repo.getMediaConnectionById(jf2.id, { includeCredential: true })?.credential, "jf-secret-2");

      // resolveConnectedProviderConfigs('plex') returns both active Plex connections
      const resolvedPlex = repo.resolveConnectedProviderConfigs("plex");
      assert.equal(resolvedPlex.length, 2);
      assert.deepEqual(
        resolvedPlex.map((c) => ({ serverId: c.serverId, baseUrl: c.baseUrl, token: c.token, serverOwned: c.serverOwned })),
        [
          { serverId: "server-owned", baseUrl: "http://192.168.1.10:32400", token: "plex-owned-server-token", serverOwned: true },
          { serverId: "server-shared", baseUrl: "http://192.168.1.13:32400", token: "plex-shared-server-token-v3", serverOwned: false },
        ],
      );

      db.close();
    `);
  } finally {
    cleanupTempDir(dataDir);
  }
});
