import { repairPhantomWatchBursts } from "./utils/phantomWatchRepair.js";
import { activityGroupKeyFor, activityItemKeyFor } from "./utils/syncActivityIdentity.js";
import { parseJsonValue } from "./migrationJson.js";

export const migrationsThrough29 = [
  {
    id: 1,
    up(database) {
      const watchCols = database.pragma("table_info(watch_history)").map(c => c.name);
      if (!watchCols.includes("logo_url")) database.exec("ALTER TABLE watch_history ADD COLUMN logo_url TEXT");
    },
  },
  {
    id: 2,
    up(database) {
      const watchCols = database.pragma("table_info(watch_history)").map(c => c.name);
      if (!watchCols.includes("backdrop_url")) database.exec("ALTER TABLE watch_history ADD COLUMN backdrop_url TEXT");
    },
  },
  {
    id: 3,
    up(database) {
      const watchCols = database.pragma("table_info(watch_history)").map(c => c.name);
      if (!watchCols.includes("sync_retry_count")) database.exec("ALTER TABLE watch_history ADD COLUMN sync_retry_count INTEGER DEFAULT 0");
      if (!watchCols.includes("sync_next_retry_at")) database.exec("ALTER TABLE watch_history ADD COLUMN sync_next_retry_at INTEGER DEFAULT 0");
    },
  },
  {
    id: 4,
    up(database) {
      const watchCols = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      // Very old/imported databases can be upgraded in stages and may not yet
      // have the columns needed for burst detection. The normal compatibility
      // path will finish those upgrades; do not make startup fail here.
      if (!["title", "media_type", "watched_at", "source", "sync_action"].every((column) => watchCols.has(column))) return;
      // The migration runner already owns an IMMEDIATE transaction.
      const result = repairPhantomWatchBursts(database, { transaction: false });
      if (result.deleted) {
        console.warn(`[history] removed ${result.deleted} implausible phantom watch row${result.deleted === 1 ? "" : "s"} from ${result.bursts.length} burst${result.bursts.length === 1 ? "" : "s"}`);
      }
    },
  },
  {
    id: 5,
    up(database) {
      const watchCols = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      if (!["title", "media_type", "watched_at", "source", "sync_action"].every((column) => watchCols.has(column))) return;
      // Re-run the guarded repair after the exact-event duplicate rules were
      // expanded. Migration 4 may already have run on an existing database.
      const result = repairPhantomWatchBursts(database, { transaction: false });
      if (result.deleted) {
        console.warn(`[history] removed ${result.deleted} duplicate or implausible phantom watch row${result.deleted === 1 ? "" : "s"} from ${result.bursts.length} burst${result.bursts.length === 1 ? "" : "s"}`);
      }
    },
  },
  {
    id: 6,
    up(database) {
      const watchCols = database.pragma("table_info(watch_history)").map((column) => column.name);
      if (!watchCols.includes("watch_provenance")) database.exec("ALTER TABLE watch_history ADD COLUMN watch_provenance TEXT");
    },
  },
  {
    id: 7,
    up(database) {
      database.exec(`
        CREATE TABLE media_auth_devices (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
          device_identifier TEXT NOT NULL,
          device_name TEXT NOT NULL,
          public_jwk TEXT,
          private_key_ciphertext TEXT,
          private_key_iv TEXT,
          private_key_tag TEXT,
          key_version INTEGER NOT NULL DEFAULT 1,
          retired_at INTEGER,
          replacement_device_id TEXT REFERENCES media_auth_devices(id),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK (
            provider = 'plex'
            OR (public_jwk IS NULL AND private_key_ciphertext IS NULL AND private_key_iv IS NULL AND private_key_tag IS NULL)
          )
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
          access_token_expires_at INTEGER,
          last_refreshed_at INTEGER,
          refresh_failure_count INTEGER NOT NULL DEFAULT 0,
          refresh_lease_owner TEXT,
          refresh_lease_expires_at INTEGER,
          status TEXT NOT NULL CHECK (status IN ('connected', 'reauth_required', 'disabled', 'legacy')),
          last_validated_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX media_connections_one_enabled_provider
          ON media_connections(provider) WHERE status IN ('connected', 'reauth_required', 'legacy');
        CREATE INDEX media_connections_device ON media_connections(auth_device_id);

        CREATE TABLE media_auth_flows (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'jellyfin')),
          auth_device_id TEXT NOT NULL REFERENCES media_auth_devices(id),
          base_url TEXT,
          remote_flow_id TEXT,
          secret_ciphertext TEXT,
          secret_iv TEXT,
          secret_tag TEXT,
          key_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL CHECK (status IN ('pending', 'authorised', 'completed', 'expired', 'rejected')),
          admin_session_fingerprint TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX media_auth_flows_expiry ON media_auth_flows(expires_at);
      `);
    },
  },
  {
    id: 8,
    up(database) {
      const flowColumns = database.pragma("table_info(media_auth_flows)").map((column) => column.name);
      if (!flowColumns.includes("key_version")) database.exec("ALTER TABLE media_auth_flows ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1");
    },
  },
  {
    id: 9,
    up(database) {
      const columns = new Set(database.pragma("table_info(media_connections)").map((column) => column.name));
      if (!columns.has("server_credential_ciphertext")) database.exec("ALTER TABLE media_connections ADD COLUMN server_credential_ciphertext TEXT");
      if (!columns.has("server_credential_iv")) database.exec("ALTER TABLE media_connections ADD COLUMN server_credential_iv TEXT");
      if (!columns.has("server_credential_tag")) database.exec("ALTER TABLE media_connections ADD COLUMN server_credential_tag TEXT");
      if (!columns.has("server_token_version")) database.exec("ALTER TABLE media_connections ADD COLUMN server_token_version INTEGER NOT NULL DEFAULT 1");
    },
  },
  {
    id: 10,
    up(database) {
      const deviceColumns = new Set(database.pragma("table_info(media_auth_devices)").map((column) => column.name));
      if (!deviceColumns.has("legacy_client_identifier")) database.exec("ALTER TABLE media_auth_devices ADD COLUMN legacy_client_identifier TEXT");
      database.exec("UPDATE media_auth_devices SET legacy_client_identifier=device_identifier || '-pms' WHERE legacy_client_identifier IS NULL OR legacy_client_identifier='' ");
      const flowColumns = new Set(database.pragma("table_info(media_auth_flows)").map((column) => column.name));
      if (!flowColumns.has("flow_kind")) database.exec("ALTER TABLE media_auth_flows ADD COLUMN flow_kind TEXT");
    },
  },
  {
    id: 11,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS tracker_connections (
          id TEXT PRIMARY KEY, provider TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('connected','reauth_required','disabled')),
          remote_user_id TEXT, remote_username TEXT, client_id TEXT NOT NULL,
          client_secret_ciphertext TEXT NOT NULL, client_secret_iv TEXT NOT NULL, client_secret_tag TEXT NOT NULL,
          access_token_ciphertext TEXT NOT NULL, access_token_iv TEXT NOT NULL, access_token_tag TEXT NOT NULL,
          refresh_token_ciphertext TEXT NOT NULL, refresh_token_iv TEXT NOT NULL, refresh_token_tag TEXT NOT NULL,
          token_version INTEGER NOT NULL DEFAULT 1, access_token_expires_at INTEGER,
          initial_sync_mode TEXT NOT NULL DEFAULT 'baseline' CHECK (initial_sync_mode IN ('baseline','import')),
          baseline_complete INTEGER NOT NULL DEFAULT 0, last_polled_at INTEGER, last_validated_at INTEGER,
          last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tracker_auth_flows (
          id TEXT PRIMARY KEY, provider TEXT NOT NULL, client_id TEXT NOT NULL,
          client_secret_ciphertext TEXT NOT NULL, client_secret_iv TEXT NOT NULL, client_secret_tag TEXT NOT NULL,
          device_code_ciphertext TEXT NOT NULL, device_code_iv TEXT NOT NULL, device_code_tag TEXT NOT NULL,
          key_version INTEGER NOT NULL DEFAULT 1, user_code TEXT NOT NULL, verification_url TEXT NOT NULL,
          interval_seconds INTEGER NOT NULL, initial_sync_mode TEXT NOT NULL DEFAULT 'baseline',
          status TEXT NOT NULL CHECK (status IN ('pending','completed','expired','denied')),
          expires_at INTEGER NOT NULL, last_polled_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tracker_auth_flows_expiry ON tracker_auth_flows(expires_at);
        CREATE TABLE IF NOT EXISTS tracker_item_state (
          provider TEXT NOT NULL, media_key TEXT NOT NULL, media_json TEXT NOT NULL,
          remote_watched_at INTEGER, last_seen_at INTEGER NOT NULL,
          last_outbound_state TEXT CHECK (last_outbound_state IN ('watched','unwatched')), last_outbound_at INTEGER,
          PRIMARY KEY(provider, media_key)
        );
      `);
    },
  },
  {
    id: 12,
    up(database) {
      const columns = database.pragma("table_info(tracker_connections)").map((column) => column.name);
      if (!columns.includes("history_synced_at")) database.exec("ALTER TABLE tracker_connections ADD COLUMN history_synced_at INTEGER");
      database.exec(`
        CREATE TABLE IF NOT EXISTS tracker_play_history (
          provider TEXT NOT NULL, history_id TEXT NOT NULL, media_key TEXT NOT NULL,
          watched_at TEXT NOT NULL, watch_record_id TEXT, created_at INTEGER NOT NULL,
          PRIMARY KEY(provider, history_id)
        );
        CREATE INDEX IF NOT EXISTS idx_tracker_play_history_media ON tracker_play_history(provider, media_key);
      `);
    },
  },
  {
    id: 13,
    up(database) {
      const connectionColumns = database.pragma("table_info(tracker_connections)").map((column) => column.name);
      if (!connectionColumns.includes("prefer_earlier_watched_date")) {
        database.exec("ALTER TABLE tracker_connections ADD COLUMN prefer_earlier_watched_date INTEGER NOT NULL DEFAULT 1");
      }
      const flowColumns = database.pragma("table_info(tracker_auth_flows)").map((column) => column.name);
      if (!flowColumns.includes("prefer_earlier_watched_date")) {
        database.exec("ALTER TABLE tracker_auth_flows ADD COLUMN prefer_earlier_watched_date INTEGER NOT NULL DEFAULT 1");
      }
    },
  },
  {
    id: 14,
    up(database) {
      database.exec(`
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
          rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 10),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_personal_ratings_updated ON personal_ratings(updated_at DESC);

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

        CREATE TABLE IF NOT EXISTS personal_lists (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS personal_list_items (
          list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
          media_key TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
          title TEXT NOT NULL,
          tmdb_id TEXT,
          tvdb_id TEXT,
          imdb_id TEXT,
          poster_url TEXT,
          overview TEXT,
          release_date TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (list_id, media_key)
        );
        CREATE INDEX IF NOT EXISTS idx_personal_list_items_list ON personal_list_items(list_id, updated_at DESC);
      `);
    },
  },
  {
    id: 15,
    up(database) {
      const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'personal_ratings'").get();
      if (!table) return;
      const columns = new Set(database.pragma("table_info(personal_ratings)").map((column) => column.name));
      const tableSql = String(table.sql || "").toLowerCase();
      if (columns.has("show_title") && columns.has("season") && columns.has("episode") && tableSql.includes("'episode'")) return;

      database.exec(`
        DROP TABLE IF EXISTS personal_ratings_migrated;
        CREATE TABLE personal_ratings_migrated (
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
          rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 10),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO personal_ratings_migrated
          (media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url, overview, release_date, show_title, season, episode, rating, created_at, updated_at)
        SELECT media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url, overview, release_date, NULL, NULL, NULL, rating, created_at, updated_at
        FROM personal_ratings;
        DROP TABLE personal_ratings;
        ALTER TABLE personal_ratings_migrated RENAME TO personal_ratings;
        CREATE INDEX IF NOT EXISTS idx_personal_ratings_updated ON personal_ratings(updated_at DESC);
      `);
    },
  },
  {
    id: 16,
    up(database) {
      database.exec(`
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
      `);
    },
  },
  {
    id: 17,
    up(database) {
      const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'personal_ratings'").get();
      if (!table) return;

      const rows = database.prepare(`
        SELECT *
        FROM personal_ratings
        WHERE media_type = 'episode'
          AND trim(COALESCE(show_title, '')) <> ''
          AND season IS NOT NULL
          AND episode IS NOT NULL
        ORDER BY updated_at ASC, media_key ASC
      `).all();
      const groups = new Map();
      for (const row of rows) {
        const groupKey = `${String(row.show_title || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}:${row.season}:${row.episode}`;
        const group = groups.get(groupKey) || [];
        group.push(row);
        groups.set(groupKey, group);
      }

      const cachedTvTmdbIds = new Set(database.prepare(`
        SELECT tmdb_id
        FROM tmdb_metadata_cache
        WHERE media_type = 'tv' AND trim(COALESCE(tmdb_id, '')) <> ''
      `).all().map((row) => String(row.tmdb_id).trim()));
      const cachedSeriesTvdbIds = new Set(database.prepare(`
        SELECT tvdb_id
        FROM tvdb_metadata_cache
        WHERE id LIKE 'series_%' AND trim(COALESCE(tvdb_id, '')) <> ''
      `).all().map((row) => String(row.tvdb_id).trim()));
      const valuePresent = (value) => String(value ?? "").trim() !== "";
      const identityScore = (row) => {
        let score = 0;
        if (valuePresent(row.tmdb_id) && cachedTvTmdbIds.has(String(row.tmdb_id).trim())) score += 100;
        if (valuePresent(row.tvdb_id) && cachedSeriesTvdbIds.has(String(row.tvdb_id).trim())) score += 100;
        if (valuePresent(row.overview)) score += 4;
        if (valuePresent(row.release_date)) score += 2;
        if (valuePresent(row.poster_url)) score += 1;
        return score;
      };
      const update = database.prepare(`
        UPDATE personal_ratings
        SET title = @title,
            tmdb_id = @tmdb_id,
            tvdb_id = @tvdb_id,
            imdb_id = @imdb_id,
            poster_url = @poster_url,
            overview = @overview,
            release_date = @release_date,
            show_title = @show_title,
            season = @season,
            episode = @episode,
            rating = @rating,
            created_at = @created_at,
            updated_at = @updated_at
        WHERE media_key = @media_key
      `);
      const remove = database.prepare("DELETE FROM personal_ratings WHERE media_key = ?");
      let mergedGroups = 0;

      for (const group of groups.values()) {
        if (group.length < 2) continue;
        const ranked = [...group].sort((left, right) => (
          identityScore(right) - identityScore(left)
          || Number(right.updated_at || 0) - Number(left.updated_at || 0)
          || String(left.media_key).localeCompare(String(right.media_key))
        ));
        const canonical = ranked[0];
        const latest = [...group].sort((left, right) => (
          Number(right.updated_at || 0) - Number(left.updated_at || 0)
          || String(left.media_key).localeCompare(String(right.media_key))
        ))[0];
        const pick = (field) => {
          for (const source of [canonical, ...ranked.slice(1)]) {
            if (valuePresent(source[field])) return source[field];
          }
          return null;
        };
        update.run({
          media_key: canonical.media_key,
          title: pick("title") || "Untitled",
          tmdb_id: pick("tmdb_id"),
          tvdb_id: pick("tvdb_id"),
          imdb_id: pick("imdb_id"),
          poster_url: pick("poster_url"),
          overview: pick("overview"),
          release_date: pick("release_date"),
          show_title: pick("show_title"),
          season: canonical.season,
          episode: canonical.episode,
          rating: latest.rating,
          created_at: Math.min(...group.map((row) => Number(row.created_at || 0))),
          updated_at: Math.max(...group.map((row) => Number(row.updated_at || 0))),
        });
        for (const row of group) {
          if (row.media_key !== canonical.media_key) remove.run(row.media_key);
        }
        mergedGroups += 1;
      }

      if (mergedGroups) {
        console.warn(`[personal] merged ${mergedGroups} duplicate episode rating group${mergedGroups === 1 ? "" : "s"}`);
      }
    },
  },
  {
    id: 18,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_group_key")) {
        database.exec("ALTER TABLE sync_history ADD COLUMN activity_group_key TEXT");
      }

      const rows = database.prepare("SELECT id, media_type, title, source, action, target_states, raw_payload_debug FROM sync_history WHERE activity_group_key IS NULL OR activity_group_key = ''").all();
      const update = database.prepare("UPDATE sync_history SET activity_group_key = ? WHERE id = ?");
      for (const row of rows) {
        update.run(activityGroupKeyFor({
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          targetStates: parseJsonValue(row.target_states, []),
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        }), row.id);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_group ON sync_history(activity_group_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 19,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_group_key")) return;

      // Migration 18 originally keyed episodes by show + season + episode.
      // Recompute every row with the final show-level identity so databases
      // that already ran that migration receive the same grouping as fresh
      // installs. Do not pass the stored key back into the helper: it may be
      // one of those older episode-level keys.
      const rows = database.prepare("SELECT id, media_type, title, source, action, target_states, raw_payload_debug FROM sync_history").all();
      const update = database.prepare("UPDATE sync_history SET activity_group_key = ? WHERE id = ?");
      for (const row of rows) {
        const activityGroupKey = activityGroupKeyFor({
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          targetStates: parseJsonValue(row.target_states, []),
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        });
        if (activityGroupKey) update.run(activityGroupKey, row.id);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_group ON sync_history(activity_group_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 20,
    up(database) {
      const ratingsTable = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'personal_ratings'").get();
      if (ratingsTable) {
        const columns = new Set(database.pragma("table_info(personal_ratings)").map((column) => column.name));
        if (!columns.has("episode_tmdb_id")) database.exec("ALTER TABLE personal_ratings ADD COLUMN episode_tmdb_id TEXT");
        if (!columns.has("episode_tvdb_id")) database.exec("ALTER TABLE personal_ratings ADD COLUMN episode_tvdb_id TEXT");
        if (!columns.has("episode_imdb_id")) database.exec("ALTER TABLE personal_ratings ADD COLUMN episode_imdb_id TEXT");
        if (!columns.has("origin")) database.exec("ALTER TABLE personal_ratings ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'");
        if (!columns.has("canonical_updated_at")) database.exec("ALTER TABLE personal_ratings ADD COLUMN canonical_updated_at INTEGER NOT NULL DEFAULT 0");
        database.exec("UPDATE personal_ratings SET canonical_updated_at = updated_at WHERE canonical_updated_at = 0 OR canonical_updated_at IS NULL");
      }

      database.exec(`
        CREATE TABLE IF NOT EXISTS personal_rating_sources (
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'trakt')),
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
          sync_status TEXT NOT NULL DEFAULT 'unknown' CHECK (sync_status IN ('unknown', 'synced', 'pending', 'conflict', 'not_found', 'reauth_required', 'failed')),
          last_error TEXT,
          PRIMARY KEY (provider, media_key)
        );
        CREATE INDEX IF NOT EXISTS idx_personal_rating_sources_snapshot
          ON personal_rating_sources(provider, last_snapshot_generation, remote_state);

        CREATE TABLE IF NOT EXISTS personal_rating_sync_queue (
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin', 'trakt')),
          media_key TEXT NOT NULL,
          media_json TEXT NOT NULL,
          desired_state TEXT NOT NULL CHECK (desired_state IN ('rated', 'unrated')),
          desired_rating INTEGER CHECK (desired_rating BETWEEN 1 AND 10 OR desired_rating IS NULL),
          source TEXT NOT NULL CHECK (source IN ('manual', 'import', 'reconcile', 'push')),
          intent_id TEXT NOT NULL,
          canonical_version INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'not_found', 'reauth_required', 'failed')),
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
        CREATE INDEX IF NOT EXISTS idx_personal_rating_sync_queue_due
          ON personal_rating_sync_queue(status, next_attempt_at, updated_at);

        CREATE TABLE IF NOT EXISTS personal_rating_sync_runs (
          provider TEXT PRIMARY KEY CHECK (provider IN ('plex', 'emby', 'jellyfin', 'trakt')),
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
      `);
    },
  },
  {
    id: 21,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS up_next_provider_items (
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
        CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_feed
          ON up_next_provider_items(provider, feed_kind, feed_generation);
        CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_media_key
          ON up_next_provider_items(media_key);
        CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_coordinate
          ON up_next_provider_items(media_type, season, episode);

        CREATE TABLE IF NOT EXISTS up_next_provider_feed_state (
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
      `);
    },
  },
  {
    id: 22,
    up(database) {
      database.exec(`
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
      `);
    },
  },
  {
    id: 23,
    up(database) {
      const columns = new Set(database.pragma("table_info(up_next_provider_items)").map((column) => column.name));
      if (!columns.has("air_date")) database.exec("ALTER TABLE up_next_provider_items ADD COLUMN air_date TEXT");
    },
  },
  {
    id: 24,
    up(database) {
      const columns = new Set(database.pragma("table_info(up_next_provider_items)").map((column) => column.name));
      if (!columns.has("poster_url")) database.exec("ALTER TABLE up_next_provider_items ADD COLUMN poster_url TEXT");
      if (!columns.has("show_poster_url")) database.exec("ALTER TABLE up_next_provider_items ADD COLUMN show_poster_url TEXT");
    },
  },
  {
    id: 25,
    up(database) {
      const columns = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      if (!columns.has("episode_title")) database.exec("ALTER TABLE watch_history ADD COLUMN episode_title TEXT");
      if (!columns.has("episode_title_status")) database.exec("ALTER TABLE watch_history ADD COLUMN episode_title_status TEXT NOT NULL DEFAULT 'missing'");
      if (!columns.has("episode_title_checked_at")) database.exec("ALTER TABLE watch_history ADD COLUMN episode_title_checked_at INTEGER");
      if (!columns.has("episode_title_resolution_error")) database.exec("ALTER TABLE watch_history ADD COLUMN episode_title_resolution_error TEXT");
      database.exec(`
        UPDATE watch_history
        SET episode_title_status = CASE
          WHEN media_type = 'episode' AND (episode_title IS NULL OR TRIM(episode_title) = '' OR episode_title GLOB '[0-9]*' OR episode_title LIKE 'Episode %') THEN 'missing'
          ELSE 'resolved'
        END
        WHERE episode_title_status IS NULL OR episode_title_status = '' OR episode_title_status = 'missing';
        CREATE INDEX IF NOT EXISTS idx_watch_history_episode_title_status
          ON watch_history(media_type, episode_title_status, watched_at DESC);
      `);
    },
  },
  {
    id: 26,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS restore_reports (
          run_id TEXT PRIMARY KEY,
          result_json TEXT,
          log_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_restore_reports_updated ON restore_reports(updated_at DESC);
      `);
    },
  },
  {
    id: 27,
    up(database) {
      const columns = new Set(database.pragma("table_info(tmdb_metadata_cache)").map((column) => column.name));
      for (const column of ["poster_path", "cached_poster_url", "backdrop_path", "cached_backdrop_url", "tvdb_poster_url"]) {
        if (!columns.has(column)) database.exec(`ALTER TABLE tmdb_metadata_cache ADD COLUMN ${column} TEXT`);
      }
      // Backfill from the existing JSON blob without making a provider call.
      // json_extract is available in the SQLite build used by better-sqlite3;
      // malformed legacy blobs simply leave the compact field NULL.
      database.exec(`
        UPDATE tmdb_metadata_cache
        SET poster_path = COALESCE(poster_path, CASE WHEN json_valid(details) THEN json_extract(details, '$.poster_path') END),
            cached_poster_url = COALESCE(cached_poster_url, CASE WHEN json_valid(details) THEN json_extract(details, '$.cached_poster_url') END),
            backdrop_path = COALESCE(backdrop_path, CASE WHEN json_valid(details) THEN json_extract(details, '$.backdrop_path') END),
            cached_backdrop_url = COALESCE(cached_backdrop_url, CASE WHEN json_valid(details) THEN json_extract(details, '$.cached_backdrop_url') END),
            tvdb_poster_url = COALESCE(tvdb_poster_url, CASE WHEN json_valid(details) THEN json_extract(details, '$.tvdb_poster_url') END)
        WHERE details IS NOT NULL
      `);
    },
  },
  {
    id: 28,
    up(database) {
      // Very old imported databases can predate some watch-history columns.
      // Create each index only after confirming its columns exist; this keeps
      // the compatibility boot path safe while still upgrading normal installs.
      const columns = (table) => new Set(database.pragma(`table_info(${table})`).map((column) => column.name));
      const create = (table, required, sql) => {
        if (required.every((column) => columns(table).has(column))) database.exec(sql);
      };
      create("watch_history", ["media_type", "season", "episode"], "CREATE INDEX IF NOT EXISTS idx_watch_history_media_season_episode ON watch_history(media_type, season, episode)");
      create("watch_history", ["media_type", "title_lower"], "CREATE INDEX IF NOT EXISTS idx_watch_history_media_title_lower ON watch_history(media_type, title_lower)");
      create("watch_history", ["tmdb_id"], "CREATE INDEX IF NOT EXISTS idx_watch_history_tmdb_id ON watch_history(tmdb_id)");
      create("watch_history", ["tvdb_id"], "CREATE INDEX IF NOT EXISTS idx_watch_history_tvdb_id ON watch_history(tvdb_id)");
      create("watch_history", ["updated_at", "created_at"], "CREATE INDEX IF NOT EXISTS idx_watch_history_updated_created ON watch_history(updated_at DESC, created_at DESC)");
      create("playstate", ["media_type", "title_lower"], "CREATE INDEX IF NOT EXISTS idx_playstate_media_title_lower ON playstate(media_type, title_lower)");
      create("playstate", ["media_type", "imdb_id"], "CREATE INDEX IF NOT EXISTS idx_playstate_media_imdb_id ON playstate(media_type, imdb_id)");
      create("playstate", ["media_type", "tmdb_id"], "CREATE INDEX IF NOT EXISTS idx_playstate_media_tmdb_id ON playstate(media_type, tmdb_id)");
      create("playstate", ["media_type", "tvdb_id"], "CREATE INDEX IF NOT EXISTS idx_playstate_media_tvdb_id ON playstate(media_type, tvdb_id)");
      create("playstate", ["season", "episode"], "CREATE INDEX IF NOT EXISTS idx_playstate_season_episode ON playstate(season, episode)");
      create("playback_progress", ["tmdb_id"], "CREATE INDEX IF NOT EXISTS idx_playback_progress_tmdb_id ON playback_progress(tmdb_id)");

      // Keep planner statistics current after the targeted identity/order
      // indexes are created. This runs once per database rather than on every
      // boot and does not change durability settings.
      database.exec("ANALYZE watch_history; ANALYZE playstate; ANALYZE playback_progress;");
    },
  },
  {
    id: 29,
    up(database) {
      const columns = new Set(database.pragma("table_info(tmdb_metadata_cache)").map((column) => column.name));
      if (!columns.has("status")) database.exec("ALTER TABLE tmdb_metadata_cache ADD COLUMN status TEXT");
      // Backfilled from the blob already stored, so no title is re-fetched from
      // TMDB and DETAILS_SCHEMA_VERSION is deliberately not bumped.
      database.exec(`
        UPDATE tmdb_metadata_cache
        SET status = COALESCE(status, CASE WHEN json_valid(details) THEN json_extract(details, '$.status') END)
        WHERE details IS NOT NULL
      `);
    },
  },
];
