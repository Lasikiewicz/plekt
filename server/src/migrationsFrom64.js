import { migrateMediaTablesForSilo } from "./utils/siloMediaMigration.js";
import { migrateSiloSyncTables } from "./utils/siloSyncSchema.js";
import { syncWizardMigrations } from "./utils/syncWizardSchema.js";
import { rewatchMigration } from "./utils/rewatchSchema.js";
import { companionHistoryMigration, companionImportStateMigration, companionMatchRulesMigration, companionMigration } from "./utils/companion/schema.js";
import { runIdentityRepairScanOnUpgrade } from "./utils/identityRepairScan.js";
import { MOVIE_RETRY_TITLE_INITIAL, OUTSTANDING_WATCH_PREDICATE } from "./utils/watchHistorySyncQueries.js";

export const migrationsFrom64 = [
  {
    id: 64,
    up(database) {
      // poster_cache had only its primary key, so every poster read looked the
      // row up by (media_key, variant) and by storage_path with a full scan.
      // On the real database that was about 0.12 ms per lookup at 5,000 rows;
      // the indexes bring it to a search. IF NOT EXISTS keeps a second run safe.
      const columns = new Set(database.pragma("table_info(poster_cache)").map((column) => column.name));
      if (!["media_key", "variant", "updated_at_ms", "storage_path"].every((column) => columns.has(column))) return;
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_poster_cache_media_variant ON poster_cache(media_key, variant, updated_at_ms);
        CREATE INDEX IF NOT EXISTS idx_poster_cache_storage_path ON poster_cache(storage_path);
      `);
    },
  },
  {
    id: 65,
    up(database) {
      const columns = new Set(database.pragma("table_info(up_next_manual_shows)").map((column) => column.name));
      if (columns.size && !columns.has("target_season")) {
        database.exec("ALTER TABLE up_next_manual_shows ADD COLUMN target_season INTEGER");
      }
    },
  },
  {
    id: 66,
    up(database) {
      // Server links for "Add users from your server" (schema.sql has the same shape).
      database.exec(`CREATE TABLE IF NOT EXISTS user_server_links (
        id TEXT PRIMARY KEY, plekt_user TEXT NOT NULL, provider TEXT NOT NULL, server_id TEXT NOT NULL,
        remote_user_id TEXT NOT NULL, remote_username TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
        UNIQUE (provider, server_id, remote_user_id));
        CREATE INDEX IF NOT EXISTS idx_user_server_links_user ON user_server_links(plekt_user);`);
    },
  },
  {
    id: 67,
    up(database) {
      const tableExists = (table) => Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
      const tableColumns = (table) => database.pragma(`table_info(${table})`);
      const hasColumn = (table, column) => tableColumns(table).some((col) => col.name === column);
      const primaryKeyColumns = (table) => tableColumns(table).filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name);
      const sameColumns = (actual, expected) => actual.length === expected.length && actual.every((col, index) => col === expected[index]);
      const indexColumns = (indexName) => database.pragma(`index_info(${indexName})`).sort((a, b) => a.seqno - b.seqno).map((col) => col.name);

      if (tableExists("media_connections")) {
        database.exec(`
          DROP INDEX IF EXISTS media_connections_one_enabled_provider;
          CREATE UNIQUE INDEX IF NOT EXISTS media_connections_one_enabled_server
            ON media_connections(provider, server_id) WHERE status IN ('connected', 'reauth_required', 'legacy');
          CREATE INDEX IF NOT EXISTS media_connections_provider_status
            ON media_connections(provider, status, updated_at DESC);
        `);
      }

      const activeConnectionIdByProvider = new Map();
      const activeServerIdByProvider = new Map();
      for (const provider of ["plex", "emby", "jellyfin"]) {
        const row = tableExists("media_connections")
          ? database.prepare(
            "SELECT id, server_id FROM media_connections WHERE provider = ? AND status IN ('connected', 'reauth_required', 'legacy') ORDER BY COALESCE(server_owned, 1) DESC, created_at ASC, updated_at DESC LIMIT 1",
          ).get(provider)
          : null;
        activeConnectionIdByProvider.set(provider, row?.id || "");
        activeServerIdByProvider.set(provider, row?.server_id || "");
      }

      const connectionBindings = {
        plex: activeConnectionIdByProvider.get("plex") || "",
        emby: activeConnectionIdByProvider.get("emby") || "",
        jellyfin: activeConnectionIdByProvider.get("jellyfin") || "",
      };
      const connectionAndServerBindings = {
        ...connectionBindings,
        plexServer: activeServerIdByProvider.get("plex") || "",
        embyServer: activeServerIdByProvider.get("emby") || "",
        jellyfinServer: activeServerIdByProvider.get("jellyfin") || "",
      };
      const connectionCaseSql = (column = "provider") =>
        `CASE LOWER(COALESCE(${column}, '')) WHEN 'plex' THEN @plex WHEN 'emby' THEN @emby WHEN 'jellyfin' THEN @jellyfin ELSE '' END`;
      const serverCaseSql = (column = "source") =>
        `CASE LOWER(COALESCE(${column}, '')) WHEN 'plex' THEN @plexServer WHEN 'emby' THEN @embyServer WHEN 'jellyfin' THEN @jellyfinServer ELSE '' END`;

      const copyRowsInto = (sourceTable, targetTable, { allowMissingConnectionId = true } = {}) => {
        const existingCols = new Set(tableColumns(sourceTable).map((col) => col.name));
        const targetCols = tableColumns(targetTable).map((col) => col.name);
        const insertCols = [];
        const selectExprs = [];
        for (const col of targetCols) {
          if (col === "connection_id") {
            if (existingCols.has("connection_id")) {
              insertCols.push(col);
              selectExprs.push(`COALESCE(NULLIF(connection_id, ''), ${connectionCaseSql("provider")})`);
            } else if (allowMissingConnectionId) {
              insertCols.push(col);
              selectExprs.push(connectionCaseSql("provider"));
            }
          } else if (existingCols.has(col)) {
            insertCols.push(col);
            selectExprs.push(col);
          }
        }
        database.prepare(`INSERT INTO ${targetTable} (${insertCols.join(", ")}) SELECT ${selectExprs.join(", ")} FROM ${sourceTable}`).run(connectionBindings);
        const before = database.prepare(`SELECT COUNT(*) AS count FROM ${sourceTable}`).get().count;
        const after = database.prepare(`SELECT COUNT(*) AS count FROM ${targetTable}`).get().count;
        if (before !== after) throw new Error(`${targetTable} rebuild copied ${after} of ${before} rows`);
      };

      const rebuildTable = ({ table, columnsSql, expectedPk, indexes = [] }) => {
        if (!tableExists(table)) return;
        const alreadyMigrated = hasColumn(table, "connection_id") && sameColumns(primaryKeyColumns(table), expectedPk);
        if (!alreadyMigrated) {
          const tempTable = `${table}__mig67_rebuild`;
          database.exec(`DROP TABLE IF EXISTS ${tempTable}; CREATE TABLE ${tempTable} (${columnsSql});`);
          copyRowsInto(table, tempTable);
          database.exec(`DROP TABLE ${table}; ALTER TABLE ${tempTable} RENAME TO ${table};`);
        }
        for (const statement of indexes) database.exec(statement);
      };

      rebuildTable({
        table: "up_next_provider_items",
        expectedPk: ["provider", "connection_id", "feed_kind", "provider_item_id"],
        columnsSql: `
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
          PRIMARY KEY (provider, connection_id, feed_kind, provider_item_id)`,
        indexes: [
          "CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_media_key ON up_next_provider_items(media_key)",
          "CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_coordinate ON up_next_provider_items(media_type, season, episode)",
        ],
      });
      if (tableExists("up_next_provider_items")) {
        const expectedFeedCols = ["provider", "connection_id", "feed_kind", "feed_generation"];
        if (!sameColumns(indexColumns("idx_up_next_provider_items_feed"), expectedFeedCols)) {
          database.exec("DROP INDEX IF EXISTS idx_up_next_provider_items_feed;");
        }
        database.exec("CREATE INDEX IF NOT EXISTS idx_up_next_provider_items_feed ON up_next_provider_items(provider, connection_id, feed_kind, feed_generation);");
      }

      rebuildTable({
        table: "up_next_provider_feed_state",
        expectedPk: ["provider", "connection_id", "feed_kind"],
        columnsSql: `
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
          PRIMARY KEY (provider, connection_id, feed_kind)`,
      });

      if (tableExists("up_next_library_items")) {
        if (!hasColumn("up_next_library_items", "connection_id")) {
          database.exec("ALTER TABLE up_next_library_items ADD COLUMN connection_id TEXT NOT NULL DEFAULT ''");
          database.prepare(`UPDATE up_next_library_items SET connection_id = ${connectionCaseSql("provider")} WHERE connection_id = ''`).run(connectionBindings);
        }
        database.exec("CREATE INDEX IF NOT EXISTS idx_up_next_library_items_provider_connection ON up_next_library_items(provider, connection_id);");
      }

      rebuildTable({
        table: "up_next_rail_seeds",
        expectedPk: ["provider", "connection_id", "provider_item_id"],
        columnsSql: `
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
          connection_id TEXT NOT NULL DEFAULT '',
          provider_item_id TEXT NOT NULL,
          position_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          media_key TEXT,
          title TEXT,
          seeded_at INTEGER NOT NULL,
          PRIMARY KEY (provider, connection_id, provider_item_id)`,
        indexes: ["CREATE INDEX IF NOT EXISTS idx_up_next_rail_seeds_seeded_at ON up_next_rail_seeds(seeded_at)"],
      });

      rebuildTable({
        table: "personal_rating_sources",
        expectedPk: ["provider", "connection_id", "media_key"],
        columnsSql: `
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
          PRIMARY KEY (provider, connection_id, media_key)`,
      });
      if (tableExists("personal_rating_sources")) {
        const expectedSnapshotCols = ["provider", "connection_id", "last_snapshot_generation", "remote_state"];
        if (!sameColumns(indexColumns("idx_personal_rating_sources_snapshot"), expectedSnapshotCols)) {
          database.exec("DROP INDEX IF EXISTS idx_personal_rating_sources_snapshot;");
        }
        database.exec("CREATE INDEX IF NOT EXISTS idx_personal_rating_sources_snapshot ON personal_rating_sources(provider, connection_id, last_snapshot_generation, remote_state);");
      }

      rebuildTable({
        table: "personal_rating_sync_queue",
        expectedPk: ["provider", "connection_id", "media_key"],
        columnsSql: `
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
          PRIMARY KEY (provider, connection_id, media_key)`,
        indexes: ["CREATE INDEX IF NOT EXISTS idx_personal_rating_sync_queue_due ON personal_rating_sync_queue(status, next_attempt_at, updated_at)"],
      });

      rebuildTable({
        table: "personal_rating_sync_runs",
        expectedPk: ["provider", "connection_id"],
        columnsSql: `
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
          PRIMARY KEY (provider, connection_id)`,
      });

      // personal_list_entry_ledger and personal_list_held_changes hold composite FKs
      // referencing personal_list_targets. Back up and drop those child tables first so
      // dropping personal_list_targets never cascades deletes or fails FK checks.
      const targetsNeedsRebuild = tableExists("personal_list_targets")
        && (!hasColumn("personal_list_targets", "connection_id") || !sameColumns(primaryKeyColumns("personal_list_targets"), ["list_id", "provider", "connection_id"]));
      const ledgerNeedsRebuild = tableExists("personal_list_entry_ledger")
        && (targetsNeedsRebuild || !hasColumn("personal_list_entry_ledger", "connection_id") || !sameColumns(primaryKeyColumns("personal_list_entry_ledger"), ["list_id", "provider", "connection_id", "remote_entry_id"]));
      const heldNeedsRebuild = tableExists("personal_list_held_changes")
        && (targetsNeedsRebuild || !hasColumn("personal_list_held_changes", "connection_id") || !sameColumns(primaryKeyColumns("personal_list_held_changes"), ["list_id", "provider", "connection_id", "kind"]));

      if (ledgerNeedsRebuild) {
        const before = database.prepare("SELECT COUNT(*) AS count FROM personal_list_entry_ledger").get().count;
        database.exec("DROP TABLE IF EXISTS personal_list_entry_ledger__mig67_backup; CREATE TABLE personal_list_entry_ledger__mig67_backup AS SELECT * FROM personal_list_entry_ledger;");
        const after = database.prepare("SELECT COUNT(*) AS count FROM personal_list_entry_ledger__mig67_backup").get().count;
        if (before !== after) throw new Error(`personal_list_entry_ledger backup copied ${after} of ${before} rows`);
        database.exec("DROP TABLE personal_list_entry_ledger;");
      }
      if (heldNeedsRebuild) {
        const before = database.prepare("SELECT COUNT(*) AS count FROM personal_list_held_changes").get().count;
        database.exec("DROP TABLE IF EXISTS personal_list_held_changes__mig67_backup; CREATE TABLE personal_list_held_changes__mig67_backup AS SELECT * FROM personal_list_held_changes;");
        const after = database.prepare("SELECT COUNT(*) AS count FROM personal_list_held_changes__mig67_backup").get().count;
        if (before !== after) throw new Error(`personal_list_held_changes backup copied ${after} of ${before} rows`);
        database.exec("DROP TABLE personal_list_held_changes;");
      }

      if (targetsNeedsRebuild) {
        rebuildTable({
          table: "personal_list_targets",
          expectedPk: ["list_id", "provider", "connection_id"],
          columnsSql: `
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
            PRIMARY KEY (list_id, provider, connection_id)`,
        });
      }

      if (ledgerNeedsRebuild) {
        database.exec(`
          CREATE TABLE personal_list_entry_ledger (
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
        `);
        copyRowsInto("personal_list_entry_ledger__mig67_backup", "personal_list_entry_ledger");
        database.exec("DROP TABLE personal_list_entry_ledger__mig67_backup;");
      }
      if (tableExists("personal_list_entry_ledger")) {
        const expectedLedgerCols = ["list_id", "provider", "connection_id", "provider_item_id"];
        if (!sameColumns(indexColumns("idx_personal_list_entry_ledger_item"), expectedLedgerCols)) {
          database.exec("DROP INDEX IF EXISTS idx_personal_list_entry_ledger_item;");
        }
        database.exec("CREATE INDEX IF NOT EXISTS idx_personal_list_entry_ledger_item ON personal_list_entry_ledger(list_id, provider, connection_id, provider_item_id);");
      }

      if (heldNeedsRebuild) {
        database.exec(`
          CREATE TABLE personal_list_held_changes (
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
        `);
        copyRowsInto("personal_list_held_changes__mig67_backup", "personal_list_held_changes");
        database.exec("DROP TABLE personal_list_held_changes__mig67_backup;");
      }

      rebuildTable({
        table: "personal_list_item_availability",
        expectedPk: ["list_id", "media_key", "provider", "connection_id"],
        columnsSql: `
          list_id TEXT NOT NULL,
          media_key TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
          connection_id TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL CHECK (status IN ('available', 'missing')),
          episode_count INTEGER,
          reason TEXT,
          checked_at INTEGER NOT NULL,
          PRIMARY KEY (list_id, media_key, provider, connection_id),
          FOREIGN KEY (list_id, media_key) REFERENCES personal_list_items(list_id, media_key) ON DELETE CASCADE`,
      });

      const addConnectionAndServerColumns = ({ table, sourceColumn, indexName }) => {
        if (!tableExists(table)) return;
        const hadConn = hasColumn(table, "connection_id");
        const hadServer = hasColumn(table, "server_id");
        if (!hadConn) database.exec(`ALTER TABLE ${table} ADD COLUMN connection_id TEXT NOT NULL DEFAULT ''`);
        if (!hadServer) database.exec(`ALTER TABLE ${table} ADD COLUMN server_id TEXT NOT NULL DEFAULT ''`);
        if (!hadConn || !hadServer) {
          database.prepare(`
            UPDATE ${table}
            SET connection_id = CASE WHEN connection_id = '' THEN ${connectionCaseSql(sourceColumn)} ELSE connection_id END,
                server_id = CASE WHEN server_id = '' THEN ${serverCaseSql(sourceColumn)} ELSE server_id END
            WHERE LOWER(COALESCE(${sourceColumn}, '')) IN ('plex', 'emby', 'jellyfin')
          `).run(connectionAndServerBindings);
        }
        database.exec(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${table}(connection_id);`);
      };

      addConnectionAndServerColumns({ table: "manual_watch_reviews", sourceColumn: "source", indexName: "idx_manual_watch_reviews_connection" });
      addConnectionAndServerColumns({ table: "active_sessions", sourceColumn: "source", indexName: "idx_active_sessions_connection" });
      addConnectionAndServerColumns({ table: "live_tracking_cache", sourceColumn: "source_platform", indexName: "idx_live_tracking_connection" });

      for (const table of ["watch_history", "playback_progress"]) {
        if (!tableExists(table)) continue;
        if (!hasColumn(table, "sync_dispatch_json")) database.exec(`ALTER TABLE ${table} ADD COLUMN sync_dispatch_json TEXT`);
        if (!hasColumn(table, "source_connection_id")) database.exec(`ALTER TABLE ${table} ADD COLUMN source_connection_id TEXT NOT NULL DEFAULT ''`);
        if (!hasColumn(table, "source_server_id")) database.exec(`ALTER TABLE ${table} ADD COLUMN source_server_id TEXT NOT NULL DEFAULT ''`);
      }

      const fkViolations = database.pragma("foreign_key_check");
      if (fkViolations.length) {
        throw new Error(`Migration 67 foreign key check failed: ${JSON.stringify(fkViolations.slice(0, 5))}`);
      }
    },
  },
  {
    id: 68,
    disableForeignKeys: true,
    up(database) {
      migrateMediaTablesForSilo(database);
    },
  },
  {
    id: 69,
    up(database) {
      migrateSiloSyncTables(database);
    },
  },
  {
    id: 70,
    up(database) {
      if (!database.pragma("table_info(user_server_links)").some(({ name }) => name === "remote_account_id")) {
        database.exec("ALTER TABLE user_server_links ADD COLUMN remote_account_id TEXT");
      }
    },
  },
  {
    id: 71,
    up(database) {
      database.exec(`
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
      `);
    },
  },
  {
    id: 72,
    up(database) {
      const columns = database.pragma("table_info(up_next_removal_snapshots)");
      const names = new Set(columns.map(({ name }) => name));
      const primaryKey = columns.filter(({ pk }) => pk).sort((a, b) => a.pk - b.pk).map(({ name }) => name);
      const expected = ["provider", "connection_id", "scope_key", "generation", "status", "continuity_valid", "ids_json", "scan_started_at", "last_success_at", "updated_at"];
      const extraRequired = columns.some((column) => !expected.includes(column.name) && column.notnull && column.dflt_value == null);
      if (expected.every((name) => names.has(name)) && primaryKey.join(",") === "provider,connection_id" && !extraRequired) return;

      // The earlier experimental snapshot schema stored a different scope and
      // item format. Preserve it for recovery, but do not reuse its continuity
      // state: an incomplete conversion could falsely infer removals.
      if (columns.length) {
        let suffix = 1;
        let archive = "up_next_removal_snapshots_legacy";
        const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?");
        while (exists.get(archive)) archive = `up_next_removal_snapshots_legacy_${++suffix}`;
        database.exec(`ALTER TABLE up_next_removal_snapshots RENAME TO ${archive}`);
      }
      database.exec(`
        CREATE TABLE up_next_removal_snapshots (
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
      `);
    },
  },
  {
    id: 73,
    up(database) {
      const snapshotCols = new Set(database.pragma("table_info(up_next_removal_snapshots)").map((c) => c.name));
      if (snapshotCols.size && !snapshotCols.has("items_json")) {
        database.exec("ALTER TABLE up_next_removal_snapshots ADD COLUMN items_json TEXT NOT NULL DEFAULT '{}'");
      }
      const dismissalCols = new Set(database.pragma("table_info(up_next_dismissals)").map((c) => c.name));
      if (dismissalCols.size) {
        for (const [col, def] of [
          ["dismissal_scope", "TEXT NOT NULL DEFAULT 'show'"],
          ["source_provider", "TEXT NOT NULL DEFAULT ''"],
          ["source_connection_id", "TEXT NOT NULL DEFAULT ''"],
          ["event_at", "INTEGER"],
          ["window_start_at", "INTEGER"],
          ["window_end_at", "INTEGER"],
          ["detected_at", "INTEGER"],
          ["prior_source_updated_at", "INTEGER"],
        ]) {
          if (!dismissalCols.has(col)) database.exec(`ALTER TABLE up_next_dismissals ADD COLUMN ${col} ${def}`);
        }
      }
      database.exec(`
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
      `);
    },
  },
  ...syncWizardMigrations,
  {
    // Read-only scan of title-only movie rows; stores counts for Settings. Changes no watch or playstate row.
    id: 78,
    up(database) {
      runIdentityRepairScanOnUpgrade(database);
    },
  },
  rewatchMigration,
  {
    // Remove keyless tracker_item_state rows. A tracker write for an item with
    // no ids stored one; it has no identity to match and broke backup restores.
    id: 80,
    up(database) {
      const columns = database.pragma("table_info(tracker_item_state)");
      if (!columns.length) return;
      database.prepare("DELETE FROM tracker_item_state WHERE media_key IS NULL OR media_key=''").run();
    },
  },
  {
    // watch_history had indexes for tmdb_id and tvdb_id but not imdb_id, so every "tmdb OR tvdb OR imdb" lookup
    // (the tracker recheck makes one per planned item) scanned the table. Additive and safe to repeat.
    id: 81,
    up(database) {
      // Setup wizard builds used migration 79 for this index before merging with rewatch.
      rewatchMigration.up(database);
      const columns = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      if (columns.has("imdb_id")) database.exec("CREATE INDEX IF NOT EXISTS idx_watch_history_imdb_id ON watch_history(imdb_id)");
    },
  },
  {
    // The ID and label (never the key) of a Silo key Plekt created for a link, so unlinking can delete it.
    id: 82,
    up(database) {
      const columns = new Set(database.pragma("table_info(user_server_links)").map((column) => column.name));
      if (!columns.size) return;
      for (const column of ["created_key_id", "created_key_label"]) {
        if (!columns.has(column)) database.exec(`ALTER TABLE user_server_links ADD COLUMN ${column} TEXT`);
      }
    },
  },
  {
    // The browser session that started a tracker sign-in, so its code can come back after a refresh or a restart.
    id: 83,
    up(database) {
      const columns = new Set(database.pragma("table_info(tracker_auth_flows)").map((column) => column.name));
      if (columns.size && !columns.has("owner_session")) database.exec("ALTER TABLE tracker_auth_flows ADD COLUMN owner_session TEXT");
    },
  },
  companionMigration,
  companionHistoryMigration,
  companionMatchRulesMigration,
  {
    id: 87,
    up(database) {
      // Migration 84 was used for both the Companion tables and history indexes
      // on separate branches. Reapply both idempotently for either existing database.
      companionMigration.up(database);
      companionHistoryMigration.up(database);
      companionMatchRulesMigration.up(database);
      const columns = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      if (["watched_at", "sync_dispatch_telemetry", "sync_dispatch_json"].every((column) => columns.has(column))) {
        database.exec(`CREATE INDEX IF NOT EXISTS idx_watch_history_outstanding ON watch_history(watched_at DESC) WHERE ${OUTSTANDING_WATCH_PREDICATE}`);
      }
      if (columns.has("media_type") && columns.has("title")) {
        database.exec(`CREATE INDEX IF NOT EXISTS idx_watch_history_movie_retry_title ON watch_history(${MOVIE_RETRY_TITLE_INITIAL}) WHERE media_type = 'movie'`);
      }
      if (columns.has("source")) database.exec("CREATE INDEX IF NOT EXISTS idx_watch_history_source ON watch_history(source)");
    },
  },
  companionImportStateMigration,
  {
    // Matches between Plekt users and accounts on the administrator's Seerr.
    id: 89,
    up(database) {
      database.exec(`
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
      `);
    },
  },
  {
    // Next seasons a user does not want offered again.
    id: 90,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS season_offer_dismissals (
          id TEXT PRIMARY KEY,
          tmdb_id INTEGER NOT NULL,
          season INTEGER NOT NULL CHECK (season > 0),
          title TEXT NOT NULL DEFAULT '',
          dismissed_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    // The proof that a resume position of a show in an alternate order has aired numbers. Older rows keep NULL: their
    // numbers can be a server's own, and which episode they mean is not guessed.
    id: 91,
    up(database) {
      const columns = new Set(database.pragma("table_info(playback_progress)").map((column) => column.name));
      if (columns.size && !columns.has("episode_order")) database.exec("ALTER TABLE playback_progress ADD COLUMN episode_order TEXT");
    },
  },
  {
    // The rowid already orders this table by id, so an index on id alone was a second copy to write.
    id: 92,
    up(database) {
      database.exec("DROP INDEX IF EXISTS idx_live_change_events_cursor");
    },
  },
  {
    // Import-only trackers. Connections made before this stay Two-way; a sign-in left waiting has no choice, so it expires.
    id: 93,
    up(database) {
      const add = (table, column, definition) => {
        const columns = new Set(database.pragma(`table_info(${table})`).map(({ name }) => name));
        if (columns.size && !columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        return columns.size > 0;
      };
      add("tracker_connections", "sync_direction", "TEXT NOT NULL DEFAULT 'two_way'");
      add("tracker_connections", "writes_allowed_since", "INTEGER");
      add("tracker_connections", "import_only_since", "INTEGER");
      add("tracker_connections", "direction_epoch", "INTEGER NOT NULL DEFAULT 0");
      if (add("tracker_auth_flows", "sync_direction", "TEXT")) {
        database.exec("UPDATE tracker_auth_flows SET status='expired' WHERE status='pending' AND sync_direction IS NULL");
      }
      database.exec(`CREATE TABLE IF NOT EXISTS tracker_replays (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        stage TEXT NOT NULL,
        items_json TEXT NOT NULL DEFAULT '[]',
        lease_until INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    },
  },
  {
    // When the last good tracker check saved its snapshot. NULL until the next one, so each row's last_seen_at still
    // gives the time of the last good check before the upgrade (decision 80).
    id: 94,
    up(database) {
      const columns = new Set(database.pragma("table_info(tracker_connections)").map(({ name }) => name));
      if (columns.size && !columns.has("last_snapshot_at")) database.exec("ALTER TABLE tracker_connections ADD COLUMN last_snapshot_at INTEGER");
    },
  },
];
