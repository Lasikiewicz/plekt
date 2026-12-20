import crypto from "node:crypto";
import { activityGroupKeyFor, activityItemKeyFor } from "./utils/syncActivityIdentity.js";
import { persistedWatchDerivedFields } from "./utils/watchDerivedFields.js";
import { migrateLegacyTrackerIntents } from "./utils/trackerIntentMigration.js";
import { addHeldRatingStatus, rebuildRatingTablesWithoutProviderCheck } from "./utils/ratingProviderMigration.js";
import { parseJsonValue } from "./migrationJson.js";

export const migrations30To63 = [
  {
    id: 30,
    up(database) {
      // The cached TMDB blob carried streaming availability for every country
      // TMDB knows about, and a release-dates block nothing reads. Together
      // those were about 40% of the metadata cache. New rows are trimmed on
      // write; this rewrites the rows already stored so existing titles get the
      // smaller payload immediately instead of waiting to be refreshed. It
      // reads only what is already on disk and makes no provider request.
      const rows = database.prepare("SELECT id, details FROM tmdb_metadata_cache WHERE details IS NOT NULL").all();
      const update = database.prepare("UPDATE tmdb_metadata_cache SET details = ? WHERE id = ?");
      for (const row of rows) {
        let details;
        try {
          details = JSON.parse(row.details);
        } catch {
          continue; // a malformed legacy row is left exactly as it is
        }
        if (!details || typeof details !== "object") continue;
        const trimmed = { ...details };
        let changed = false;
        if (trimmed["watch/providers"]?.results && typeof trimmed["watch/providers"].results === "object") {
          const results = trimmed["watch/providers"].results;
          const kept = {};
          for (const region of ["GB", "US"]) {
            if (results[region]) kept[region] = results[region];
          }
          if (Object.keys(kept).length !== Object.keys(results).length) {
            trimmed["watch/providers"] = { ...trimmed["watch/providers"], results: kept };
            changed = true;
          }
        }
        if (trimmed.release_dates !== undefined) {
          delete trimmed.release_dates;
          changed = true;
        }
        if (changed) update.run(JSON.stringify(trimmed), row.id);
      }
    },
  },
  {
    id: 31,
    up(database) {
      // Give resume positions their own generation. Every history-derived cache
      // was being thrown away by a write none of them reads.
      database.exec("INSERT OR IGNORE INTO cache_versions (id, version, updated_at) VALUES ('progress', 1, 0)");
      // The triggers are recreated rather than edited in place: SQLite has no
      // ALTER TRIGGER, and dropping first means a database that already has the
      // repointed version cannot end up with two.
      for (const event of ["insert", "update", "delete"]) {
        database.exec(`DROP TRIGGER IF EXISTS trg_playback_progress_cache_${event}`);
        database.exec(`
          CREATE TRIGGER trg_playback_progress_cache_${event} AFTER ${event.toUpperCase()} ON playback_progress BEGIN
            UPDATE cache_versions SET version=version+1, updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id='progress';
          END;
        `);
      }
    },
  },
  {
    id: 32,
    up(database) {
      // History paging keeps the existing whole-library, same-day collapse,
      // but stores its deterministic expressions as virtual columns so the
      // correlated newest-row lookup can use an index. Virtual columns avoid
      // duplicating derived data in every writer and are calculated for
      // existing rows without a backfill.
      const columns = new Set(database.pragma("table_xinfo(watch_history)").map((column) => column.name));
      const required = ["title", "title_lower", "media_type", "watched_at", "imdb_id", "tmdb_id", "tvdb_id", "season", "episode", "show_title", "show_title_lower", "updated_at"];
      if (!required.every((column) => columns.has(column))) return;
      if (!columns.has("history_day")) {
        database.exec("ALTER TABLE watch_history ADD COLUMN history_day TEXT GENERATED ALWAYS AS (SUBSTR(COALESCE(watched_at, ''), 1, 10)) VIRTUAL");
      }
      if (!columns.has("history_daily_key")) {
        database.exec(`
          ALTER TABLE watch_history ADD COLUMN history_daily_key TEXT GENERATED ALWAYS AS (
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
        `);
      }
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_watch_history_daily_key_order
          ON watch_history(history_day, history_daily_key, watched_at DESC, updated_at DESC);
        ANALYZE watch_history;
      `);
    },
  },
  {
    id: 33,
    up(database) {
      // rowToWatch historically repaired malformed specials coordinates and
      // decoded titles on every cache rebuild. Persist that projection once
      // for existing rows; all normal writers use the same pure helper.
      const columns = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      const required = ["id", "title", "title_lower", "media_type", "season", "episode"];
      if (!required.every((column) => columns.has(column))) return;
      const rows = database.prepare("SELECT id, title, title_lower, media_type, season, episode FROM watch_history").all();
      const update = database.prepare(`
        UPDATE watch_history
        SET title = @title, title_lower = @title_lower, season = @season, episode = @episode
        WHERE id = @id
      `);
      for (const row of rows) {
        const derived = persistedWatchDerivedFields(row);
        if (
          derived.title === row.title
          && derived.title_lower === row.title_lower
          && derived.season === row.season
          && derived.episode === row.episode
        ) continue;
        update.run({ id: row.id, ...derived });
      }
    },
  },
  {
    id: 34,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_item_key")) database.exec("ALTER TABLE sync_history ADD COLUMN activity_item_key TEXT");

      const rows = database.prepare("SELECT id, media_type, title, source, action, raw_payload_debug FROM sync_history").all();
      const update = database.prepare("UPDATE sync_history SET activity_item_key = ? WHERE id = ?");
      for (const row of rows) {
        update.run(activityItemKeyFor({
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        }), row.id);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_item ON sync_history(activity_item_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 35,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_item_key")) database.exec("ALTER TABLE sync_history ADD COLUMN activity_item_key TEXT");
      const rows = database.prepare("SELECT id, media_type, title, source, action, raw_payload_debug FROM sync_history").all();
      const update = database.prepare("UPDATE sync_history SET activity_item_key = ? WHERE id = ?");
      for (const row of rows) {
        update.run(activityItemKeyFor({
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        }), row.id);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_item ON sync_history(activity_item_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 36,
    up(database) {
      // A pre-release build briefly used migration 35 for the same column
      // before the canonical padded-coordinate repair was finalized. Re-run
      // the backfill once so those local/test databases converge too.
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_item_key")) database.exec("ALTER TABLE sync_history ADD COLUMN activity_item_key TEXT");
      const rows = database.prepare("SELECT id, media_type, title, source, action, raw_payload_debug FROM sync_history").all();
      const update = database.prepare("UPDATE sync_history SET activity_item_key = ? WHERE id = ?");
      for (const row of rows) {
        update.run(activityItemKeyFor({
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        }), row.id);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_item ON sync_history(activity_item_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 37,
    up(database) {
      // Up Next writes a position to Plex Continue Watching, Emby Resume, and
      // Jellyfin Next Up so their calculated rails can show the queue. That
      // position has to be large enough for the provider to keep it, which
      // puts it above Plekt's own resume threshold, so size alone can no
      // longer tell a seeded position apart from a real one. This ledger
      // records exactly what was written so ingestion can reject it by
      // identity.
      database.exec(`
        CREATE TABLE IF NOT EXISTS up_next_rail_seeds (
          provider TEXT NOT NULL CHECK (provider IN ('plex', 'emby', 'jellyfin')),
          provider_item_id TEXT NOT NULL,
          position_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          media_key TEXT,
          title TEXT,
          seeded_at INTEGER NOT NULL,
          PRIMARY KEY (provider, provider_item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_up_next_rail_seeds_seeded_at
          ON up_next_rail_seeds(seeded_at);
      `);
    },
  },
  {
    id: 38,
    up(database) {
      // Up Next dismissals used to live only in the browser's localStorage, so
      // the server's idea of the queue was not the one the user saw. Any push
      // that did not originate from that exact browser - the API, a second
      // device, anything scheduled - pushed the dismissed items back out to
      // every media server. Dismissals are queue state and belong here.
      database.exec(`
        CREATE TABLE IF NOT EXISTS up_next_dismissals (
          id TEXT PRIMARY KEY,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          media_key TEXT,
          media_type TEXT,
          title TEXT,
          show_title TEXT,
          episode_title TEXT,
          season INTEGER,
          episode INTEGER,
          snapshot_json TEXT,
          dismissed_at INTEGER NOT NULL,
          dismissal_scope TEXT NOT NULL DEFAULT 'show',
          source_provider TEXT NOT NULL DEFAULT '',
          source_connection_id TEXT NOT NULL DEFAULT '',
          event_at INTEGER,
          window_start_at INTEGER,
          window_end_at INTEGER,
          detected_at INTEGER,
          prior_source_updated_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_up_next_dismissals_dismissed_at
          ON up_next_dismissals(dismissed_at DESC);
      `);
    },
  },
  {
    id: 39,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS recommendation_exclusions (
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
          tmdb_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          excluded_at INTEGER NOT NULL,
          PRIMARY KEY (media_type, tmdb_id)
        );
        CREATE INDEX IF NOT EXISTS idx_recommendation_exclusions_excluded_at
          ON recommendation_exclusions(excluded_at DESC);
      `);
    },
  },
  {
    id: 40,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS up_next_manual_shows (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          tmdb_id TEXT,
          tvdb_id TEXT,
          imdb_id TEXT,
          poster_url TEXT,
          added_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_up_next_manual_shows_added_at
          ON up_next_manual_shows(added_at ASC, id ASC);
      `);
    },
  },
  {
    id: 41,
    up(database) {
      const watchCols = new Set(database.pragma("table_info(watch_history)").map((column) => column.name));
      if (!watchCols.has("sync_match_ignored_at")) {
        database.exec("ALTER TABLE watch_history ADD COLUMN sync_match_ignored_at INTEGER");
      }
    },
  },
  {
    id: 42,
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS up_next_library_items (
          lookup_key TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          provider_item_id TEXT NOT NULL,
          resolved_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    // Playlists: ordered items, episode items, and soft delete. The items
    // media_type CHECK must accept 'episode', so both tables are rebuilt.
    // A DROP TABLE with foreign keys on runs an implicit DELETE that cascades,
    // so items are copied to a key-less backup and dropped before the lists.
    // Existing lists get no personal_list_targets rows, so they stay
    // Plekt-only; positions follow the previous updated_at DESC order.
    id: 43,
    up(database) {
      const listColumns = new Set(database.pragma("table_info(personal_lists)").map((column) => column.name));
      const itemColumns = new Set(database.pragma("table_info(personal_list_items)").map((column) => column.name));
      const itemsSql = String(database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'personal_list_items'").get()?.sql || "").toLowerCase();
      const current = listColumns.has("deleted_at") && itemColumns.has("position") && itemsSql.includes("'episode'");
      if (!current) {
        database.exec(`
          DROP TABLE IF EXISTS personal_lists_migrated;
          DROP TABLE IF EXISTS personal_list_items_backup;
          CREATE TABLE personal_lists_migrated (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            order_updated_at INTEGER,
            deleted_at INTEGER,
            deleted_origin TEXT
          );
          INSERT INTO personal_lists_migrated (id, name, created_at, updated_at)
          SELECT id, name, created_at, updated_at FROM personal_lists;
          CREATE TABLE personal_list_items_backup AS
          SELECT list_id, media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url,
            overview, release_date, created_at, updated_at,
            ROW_NUMBER() OVER (PARTITION BY list_id ORDER BY updated_at DESC, media_key ASC) - 1 AS position
          FROM personal_list_items;
          DROP TABLE personal_list_items;
          DROP TABLE personal_lists;
          ALTER TABLE personal_lists_migrated RENAME TO personal_lists;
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
            PRIMARY KEY (list_id, media_key),
            CHECK (media_type <> 'episode' OR (season IS NOT NULL AND episode IS NOT NULL))
          );
          INSERT INTO personal_list_items
            (list_id, media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url, overview, release_date, position, created_at, updated_at)
          SELECT list_id, media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url, overview, release_date, position, created_at, updated_at
          FROM personal_list_items_backup;
          DROP TABLE personal_list_items_backup;
        `);
      }
      // Names were unique case-sensitively; the app checked case-insensitively.
      // Suffix any case-only duplicate so the active-name index can be built.
      const seen = new Set();
      const rename = database.prepare("UPDATE personal_lists SET name = ? WHERE id = ?");
      for (const list of database.prepare("SELECT id, name FROM personal_lists WHERE deleted_at IS NULL ORDER BY created_at ASC, id ASC").all()) {
        let name = list.name;
        for (let suffix = 2; seen.has(name.toLowerCase()); suffix++) name = `${list.name} (${suffix})`;
        if (name !== list.name) rename.run(name, list.id);
        seen.add(name.toLowerCase());
      }
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_lists_active_name
          ON personal_lists(name COLLATE NOCASE) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_personal_list_items_position
          ON personal_list_items(list_id, position, media_key);
      `);
    },
  },
  {
    // Playlists become Movies or TV (plan/archive/custom-playlist-sync/plan.md decisions
    // 14, 15, 19). A playlist holding both keeps its movies and name; its
    // shows and episodes move to a new "Name (TV)" playlist that targets the
    // same apps with no app copy yet, so the push creates one and removes the
    // moved entries from the original's app copies. Show items become episodes
    // later (playlistShowConversion.js), because that needs metadata.
    id: 44,
    up(database) {
      const columns = new Set(database.pragma("table_info(personal_lists)").map((column) => column.name));
      if (!columns.has("kind")) {
        database.exec("ALTER TABLE personal_lists ADD COLUMN kind TEXT CHECK (kind IN ('movie', 'tv'))");
      }
      const lists = database.prepare(`
        SELECT l.*,
          (SELECT COUNT(*) FROM personal_list_items i WHERE i.list_id = l.id AND i.media_type = 'movie') AS movies,
          (SELECT COUNT(*) FROM personal_list_items i WHERE i.list_id = l.id AND i.media_type <> 'movie') AS shows
        FROM personal_lists l WHERE l.kind IS NULL ORDER BY l.created_at ASC, l.id ASC
      `).all();
      const setKind = database.prepare("UPDATE personal_lists SET kind = ? WHERE id = ?");
      const nameTaken = database.prepare("SELECT 1 FROM personal_lists WHERE lower(name) = lower(?) AND deleted_at IS NULL");
      const renumber = (listId) => {
        const keys = database.prepare("SELECT media_key FROM personal_list_items WHERE list_id = ? ORDER BY position ASC, media_key ASC").all(listId);
        const update = database.prepare("UPDATE personal_list_items SET position = ? WHERE list_id = ? AND media_key = ?");
        keys.forEach((row, index) => update.run(index, listId, row.media_key));
      };
      for (const list of lists) {
        if (!list.movies && !list.shows) continue;
        if (!list.shows) { setKind.run("movie", list.id); continue; }
        if (!list.movies) { setKind.run("tv", list.id); continue; }
        const now = Date.now();
        const id = crypto.randomUUID();
        let name = `${list.name} (TV)`;
        for (let suffix = 2; !list.deleted_at && nameTaken.get(name); suffix++) name = `${list.name} (TV) (${suffix})`;
        database.prepare(`
          INSERT INTO personal_lists (id, name, kind, created_at, updated_at, order_updated_at, deleted_at, deleted_origin)
          VALUES (?, ?, 'tv', ?, ?, ?, ?, ?)
        `).run(id, name, list.created_at, now, list.order_updated_at, list.deleted_at, list.deleted_origin);
        database.prepare(`
          INSERT INTO personal_list_targets (list_id, provider, desired_state, created_at, updated_at)
          SELECT ?, provider, 'present', ?, ? FROM personal_list_targets WHERE list_id = ? AND desired_state = 'present'
        `).run(id, now, now, list.id);
        // Exclusions and availability reference the items, so they cannot
        // follow a list_id change: exclusions are re-inserted, availability is
        // rebuilt by the next push.
        const exclusions = database.prepare(`
          SELECT e.* FROM personal_list_item_exclusions e
          JOIN personal_list_items i ON i.list_id = e.list_id AND i.media_key = e.media_key
          WHERE e.list_id = ? AND i.media_type <> 'movie'
        `).all(list.id);
        database.prepare(`
          DELETE FROM personal_list_item_exclusions WHERE list_id = ? AND media_key IN
            (SELECT media_key FROM personal_list_items WHERE list_id = ? AND media_type <> 'movie')
        `).run(list.id, list.id);
        database.prepare(`
          DELETE FROM personal_list_item_availability WHERE list_id = ? AND media_key IN
            (SELECT media_key FROM personal_list_items WHERE list_id = ? AND media_type <> 'movie')
        `).run(list.id, list.id);
        database.prepare("UPDATE personal_list_items SET list_id = ? WHERE list_id = ? AND media_type <> 'movie'").run(id, list.id);
        const reinsert = database.prepare(`
          INSERT INTO personal_list_item_exclusions (list_id, media_key, season, episode, origin, excluded_at) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const row of exclusions) reinsert.run(id, row.media_key, row.season, row.episode, row.origin, row.excluded_at);
        setKind.run("movie", list.id);
        database.prepare("UPDATE personal_lists SET updated_at = ? WHERE id = ?").run(now, list.id);
        renumber(list.id);
        renumber(id);
      }
    },
  },
  {
    // Mixed playlists hold movies and episodes together
    // (plan/archive/custom-playlist-sync/plan.md decision 25). A CHECK cannot be
    // altered and a table rebuild would cascade-delete the items, so the
    // column is swapped: a widened copy is added, filled, and renamed.
    id: 45,
    up(database) {
      const sql = String(database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'personal_lists'").get()?.sql || "");
      if (sql.includes("'mixed'")) return;
      database.exec(`
        ALTER TABLE personal_lists ADD COLUMN kind_widened TEXT CHECK (kind_widened IN ('movie', 'tv', 'mixed'));
        UPDATE personal_lists SET kind_widened = kind;
        ALTER TABLE personal_lists DROP COLUMN kind;
        ALTER TABLE personal_lists RENAME COLUMN kind_widened TO kind;
      `);
    },
  },
  {
    // App playlist entries Plekt could not identify, counted per app at
    // each pull (plan/archive/custom-playlist-sync/plan.md decision 24).
    id: 46,
    up(database) {
      const columns = new Set(database.pragma("table_info(personal_list_targets)").map((column) => column.name));
      if (!columns.has("unidentified_count")) {
        database.exec("ALTER TABLE personal_list_targets ADD COLUMN unidentified_count INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    // Automatic playlists (plan/archive/custom-playlist-sync/plan.md decisions
    // 32 to 43): the rule that picks the items (NULL for a manual playlist),
    // when it was last evaluated, and why the last evaluation failed.
    id: 47,
    up(database) {
      const columns = new Set(database.pragma("table_info(personal_lists)").map((column) => column.name));
      if (!columns.has("rule_json")) database.exec("ALTER TABLE personal_lists ADD COLUMN rule_json TEXT");
      if (!columns.has("rule_checked_at")) database.exec("ALTER TABLE personal_lists ADD COLUMN rule_checked_at INTEGER");
      if (!columns.has("rule_error")) database.exec("ALTER TABLE personal_lists ADD COLUMN rule_error TEXT");
    },
  },
  {
    // A rule check held for Confirm or Discard (decisions 41, 47, 48): the
    // desired items it would apply, as JSON, and when the user confirmed it.
    // personal_list_held_changes cannot hold it (keyed per app target, and a
    // Plekt-only playlist has no target).
    id: 48,
    up(database) {
      const columns = new Set(database.pragma("table_info(personal_lists)").map((column) => column.name));
      if (!columns.has("rule_hold_json")) database.exec("ALTER TABLE personal_lists ADD COLUMN rule_hold_json TEXT");
      if (!columns.has("rule_hold_confirmed_at")) database.exec("ALTER TABLE personal_lists ADD COLUMN rule_hold_confirmed_at INTEGER");
    },
  },
  {
    // "Remove items once watched" (decisions 55 to 57), and the titles an
    // automatic playlist handed off after a watch and never adds back
    // (decision 56), one row per id key of the title.
    id: 49,
    up(database) {
      const columns = new Set(database.pragma("table_info(personal_lists)").map((column) => column.name));
      if (!columns.has("remove_watched")) database.exec("ALTER TABLE personal_lists ADD COLUMN remove_watched INTEGER NOT NULL DEFAULT 0");
      database.exec(`
        CREATE TABLE IF NOT EXISTS personal_list_handoffs (
          list_id TEXT NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
          identity TEXT NOT NULL,
          handed_off_at INTEGER NOT NULL,
          PRIMARY KEY (list_id, identity)
        )
      `);
    },
  },
  {
    // A title's TMDB original language, mirrored out of the details blob so
    // the Language choice of automatic playlists (decisions 60 to 62) reads
    // it for a whole library without parsing every blob. Backfilled from the
    // stored details without a provider call.
    id: 50,
    up(database) {
      const columns = new Set(database.pragma("table_info(tmdb_metadata_cache)").map((column) => column.name));
      if (!columns.has("original_language")) database.exec("ALTER TABLE tmdb_metadata_cache ADD COLUMN original_language TEXT");
      database.exec(`
        UPDATE tmdb_metadata_cache
        SET original_language = CASE WHEN json_valid(details) THEN json_extract(details, '$.original_language') END
        WHERE details IS NOT NULL AND original_language IS NULL
      `);
    },
  },
  {
    // Playlist type (plan/archive/custom-playlist-sync decision 72): existing
    // automatic playlists become Top rated with a maximum of 20, keep their
    // order, and are due a rule check. The check's usual safety hold asks
    // for Confirm when that removes many titles.
    id: 51,
    up(database) {
      const rows = database.prepare("SELECT id, rule_json FROM personal_lists WHERE rule_json IS NOT NULL").all();
      const update = database.prepare("UPDATE personal_lists SET rule_json = ?, rule_checked_at = NULL WHERE id = ?");
      for (const row of rows) {
        const rule = parseJsonValue(row.rule_json, null);
        if (!rule || typeof rule !== "object" || rule.type) continue;
        update.run(JSON.stringify({ ...rule, type: "top", limit: 20 }), row.id);
      }
    },
  },
  {
    // Episode rating identity drops a release year from the show title (see
    // showTitleKey in personalRatingIdentity.js). Rows keyed with the year,
    // such as "Ludwig (2024)", move to the bare-title key. Where a bare-title
    // row already exists for the same episode, the newest canonical rating
    // wins. Its provider ledger and queue rows are kept; the other rows keep
    // only the providers the winner lacks. This rewrite is one-time: keep it
    // frozen rather than calling the live identity helpers.
    id: 52,
    up(database) {
      const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'personal_ratings'").get();
      if (!table) return;

      const titleSlug = (showTitle) => String(showTitle ?? "").trim().slice(0, 300)
        .replace(/\s*\(\d{4}\)$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const yearPattern = /\(\d{4}\)\s*$/;
      const marks = (values) => values.map(() => "?").join(",");

      const rows = database.prepare(`
        SELECT media_key, show_title, season, episode, canonical_updated_at, updated_at
        FROM personal_ratings
        WHERE media_type = 'episode'
          AND media_key LIKE 'episode:title:%'
          AND trim(COALESCE(show_title, '')) <> ''
      `).all();
      const groups = new Map();
      for (const row of rows) {
        const coordinate = `s${Number.isInteger(row.season) ? row.season : "?"}e${Number.isInteger(row.episode) ? row.episode : "?"}`;
        const target = `episode:title:${titleSlug(row.show_title)}:${coordinate}`;
        const group = groups.get(target) || { target, rows: [] };
        group.rows.push(row);
        groups.set(target, group);
      }

      const ledgerTables = ["personal_rating_sources", "personal_rating_sync_queue"];
      let rekeyedGroups = 0;
      for (const { target, rows: members } of groups.values()) {
        if (!members.some((row) => yearPattern.test(String(row.show_title).trim()) && row.media_key !== target)) continue;
        const ranked = [...members].sort((left, right) => (
          Number(right.canonical_updated_at || 0) - Number(left.canonical_updated_at || 0)
          || Number(right.updated_at || 0) - Number(left.updated_at || 0)
          || String(left.media_key).localeCompare(String(right.media_key))
        ));
        const winner = ranked[0].media_key;
        const losers = ranked.slice(1).map((row) => row.media_key);
        const allKeys = ranked.map((row) => row.media_key);
        const droppedLosers = losers.filter((key) => key !== target);

        for (const ledger of ledgerTables) {
          if (losers.length) {
            database.prepare(`
              DELETE FROM ${ledger}
              WHERE media_key IN (${marks(losers)})
                AND provider IN (SELECT provider FROM ${ledger} WHERE media_key = ?)
            `).run(...losers, winner);
          }
          database.prepare(`UPDATE OR IGNORE ${ledger} SET media_key = ? WHERE media_key IN (${marks(allKeys)})`).run(target, ...allKeys);
          if (droppedLosers.length) {
            database.prepare(`DELETE FROM ${ledger} WHERE media_key IN (${marks(droppedLosers)})`).run(...droppedLosers);
          }
        }

        if (losers.length) {
          database.prepare(`DELETE FROM personal_ratings WHERE media_key IN (${marks(losers)})`).run(...losers);
        }
        // A row already at the target key outside this group has no show title to
        // check, so it is left alone rather than overwritten.
        const targetTaken = database.prepare("SELECT 1 FROM personal_ratings WHERE media_key = ?").get(target);
        if (winner !== target && !targetTaken) {
          database.prepare("UPDATE personal_ratings SET media_key = ? WHERE media_key = ?").run(target, winner);
        }
        rekeyedGroups += 1;
      }

      if (rekeyedGroups) {
        console.warn(`[personal] re-keyed ${rekeyedGroups} episode rating group${rekeyedGroups === 1 ? "" : "s"} without the show year`);
      }
    },
  },
  {
    id: 53,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!columns.has("activity_group_key")) return;

      // Older episode events without an explicit show title were grouped by
      // provider ID, which can be episode-specific. Recompute every group key
      // using the visible title fallback so those events join their show row.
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
    id: 54,
    up(database) {
      const columns = new Set(database.pragma("table_info(sync_history)").map((column) => column.name));
      if (!["activity_group_key", "activity_item_key"].every((column) => columns.has(column))) return;

      // Restoring a portable backup can add sync-history rows after the older
      // identity migrations have already run. Fill only missing keys so those
      // legacy rows participate in the same current-result checks as new rows.
      const rows = database.prepare(`
        SELECT id, media_type, title, source, action, target_states, raw_payload_debug
        FROM sync_history
        WHERE activity_group_key IS NULL OR activity_group_key = ''
          OR activity_item_key IS NULL OR activity_item_key = ''
      `).all();
      const update = database.prepare(`
        UPDATE sync_history
        SET activity_group_key = CASE
              WHEN activity_group_key IS NULL OR activity_group_key = '' THEN ?
              ELSE activity_group_key
            END,
            activity_item_key = CASE
              WHEN activity_item_key IS NULL OR activity_item_key = '' THEN ?
              ELSE activity_item_key
            END
        WHERE id = ?
      `);
      for (const row of rows) {
        const record = {
          mediaType: row.media_type,
          title: row.title,
          source: row.source,
          action: row.action,
          targetStates: parseJsonValue(row.target_states, []),
          rawPayloadDebug: parseJsonValue(row.raw_payload_debug, {}),
        };
        update.run(activityGroupKeyFor(record), activityItemKeyFor(record), row.id);
      }
      if (rows.length) {
        console.info(`[sync-history] backfilled missing activity identities for ${rows.length} restored record${rows.length === 1 ? "" : "s"}`);
      }
      database.exec("CREATE INDEX IF NOT EXISTS idx_sync_history_activity_item ON sync_history(activity_item_key, timestamp DESC, id DESC)");
    },
  },
  {
    id: 55,
    up(database) {
      // A Fix Match season source choice records the numbering the show's
      // stored watch rows use, so the show page can translate between them.
      const columns = new Set(database.pragma("table_info(show_season_source)").map((column) => column.name));
      if (!columns.size) return;
      if (!columns.has("row_numbering")) database.exec("ALTER TABLE show_season_source ADD COLUMN row_numbering TEXT");
      if (!columns.has("overridden_at")) database.exec("ALTER TABLE show_season_source ADD COLUMN overridden_at INTEGER");
    },
  },
  {
    id: 56,
    up(database) {
      const columns = database.pragma("table_info(tracker_item_state)").map((column) => column.name);
      if (!columns.includes("last_outbound_intent_id")) database.exec("ALTER TABLE tracker_item_state ADD COLUMN last_outbound_intent_id TEXT");
      migrateLegacyTrackerIntents(database);
    },
  },
  {
    id: 57,
    up(database) {
      // Bind each device-auth flow to the connection generation it started
      // against. Legacy pending flows have no binding and are expired.
      const columns = database.pragma("table_info(tracker_auth_flows)").map((column) => column.name);
      if (!columns.length) return;
      if (!columns.includes("expected_connection_id")) database.exec("ALTER TABLE tracker_auth_flows ADD COLUMN expected_connection_id TEXT");
      database.prepare("UPDATE tracker_auth_flows SET status='expired',updated_at=? WHERE status='pending' AND expected_connection_id IS NULL").run(Date.now());
    },
  },
  {
    id: 58,
    up(database) {
      rebuildRatingTablesWithoutProviderCheck(database);
    },
  },
  {
    id: 59,
    up(database) {
      // Existing connections keep their history eligibility: they were
      // connected when their rows were created.
      const columns = database.pragma("table_info(tracker_connections)").map((column) => column.name);
      if (!columns.length) return;
      if (!columns.includes("connected_at")) database.exec("ALTER TABLE tracker_connections ADD COLUMN connected_at INTEGER");
      if (!columns.includes("initial_sync_json")) database.exec("ALTER TABLE tracker_connections ADD COLUMN initial_sync_json TEXT");
      if (!columns.includes("full_sync_json")) database.exec("ALTER TABLE tracker_connections ADD COLUMN full_sync_json TEXT");
      database.exec("UPDATE tracker_connections SET connected_at=created_at WHERE connected_at IS NULL");
    },
  },
  {
    id: 60,
    up(database) {
      addHeldRatingStatus(database);
    },
  },
  {
    id: 61,
    up(database) {
      const stateColumns = new Set(database.pragma("table_info(dropped_title_tracker_state)").map((column) => column.name));
      if (!stateColumns.size) return;
      if (!stateColumns.has("connection_id")) database.exec("ALTER TABLE dropped_title_tracker_state ADD COLUMN connection_id TEXT NOT NULL DEFAULT ''");
      if (!stateColumns.has("account_id")) database.exec("ALTER TABLE dropped_title_tracker_state ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
      const cursorColumns = new Set(database.pragma("table_info(dropped_title_tracker_cursors)").map((column) => column.name));
      if (cursorColumns.size && !cursorColumns.has("account_id")) database.exec("ALTER TABLE dropped_title_tracker_cursors ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
      // Rows from an interrupted pre-fence build cannot be safely attributed
      // to an account. Keep them for review, never replay them to a new login.
      database.exec("UPDATE dropped_title_tracker_state SET write_status='unbound' WHERE connection_id='' OR account_id=''");
    },
  },
  {
    id: 62,
    up(database) {
      // Whether the signed-in Plex account owns the connected server, from
      // plex.tv's own resource list. NULL means not yet known.
      const columns = new Set(database.pragma("table_info(media_connections)").map((column) => column.name));
      if (columns.size && !columns.has("server_owned")) database.exec("ALTER TABLE media_connections ADD COLUMN server_owned INTEGER");
    },
  },
  {
    id: 63,
    up(database) {
      // Existing Simkl review rows are retained evidence for an explicit
      // full-sync preview. They should not keep the Sync Attention badge lit.
      const columns = new Set(database.pragma("table_info(tracker_observations)").map((column) => column.name));
      if (columns.size && !columns.has("attention_required")) {
        database.exec("ALTER TABLE tracker_observations ADD COLUMN attention_required INTEGER NOT NULL DEFAULT 0");
      }
      database.exec(`UPDATE tracker_write_intents SET last_error='Not sent: ' || last_error
        WHERE provider='simkl' AND status='review' AND last_error IN (
          'Simkl needs a verified media identity',
          'Simkl native/anime identity needs canonical mapping and readback validation',
          'Simkl needs an observed watch date',
          'Simkl episode numbering needs review',
          'Simkl media identity or observed date needs review'
        )`);
    },
  },
];
