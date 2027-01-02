import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { DATA_DIR, DB_PATH, DEFAULT_DATA_DIR, ensureDataDirs } from "./paths.js";
import { getUserContext, isNonAdminTenantContext } from "./utils/userContext.js";
import { createPerUserState } from "./utils/perUserState.js";
import { closeAllTenantDatabases, openTenantDatabase, registerTenantDatabaseInitializer } from "./utils/tenantDatabase.js";
import {
  closeAllSharedMetadataDatabases, getSharedMetadataDb, migrateProviderCachesFromAdmin,
  purgeMigratedProviderCachesFromAdmin, sqlTargetsSharedProviderCache,
} from "./utils/sharedMetadataStore.js";
import { parseCompressedJson, toCompressedJson } from "./utils/jsonCompression.js";
import { migrations } from "./schemaMigrations.js";
import { timeSlowSql } from "./utils/sqlTelemetry.js";
import { registerSearchTextFunctions } from "./utils/searchText.js";
import { rekeyTitleKeys } from "./utils/rekeyTitleKeys.js";

// A test that imports this module before pointing DATA_DIR at a temp folder
// would read and write the developer's real database. Under the node test
// runner, refuse to open the default data folder at all.
export function assertNotRealDataDirUnderTest({ env = process.env, execArgv = process.execArgv, dataDir = DATA_DIR } = {}) {
  const underTestRunner = Boolean(env.NODE_TEST_CONTEXT) || execArgv.includes("--test");
  if (underTestRunner && path.resolve(dataDir) === path.resolve(DEFAULT_DATA_DIR)) {
    throw new Error(`Refusing to open the real data folder (${DEFAULT_DATA_DIR}) under the test runner; set DATA_DIR to a temp folder before importing db.js`);
  }
}

assertNotRealDataDirUnderTest();
ensureDataDirs();

export const adminDb = new Database(DB_PATH);
registerSearchTextFunctions(adminDb);
try { fs.chmodSync(DB_PATH, 0o600); } catch { /* non-POSIX FS (Windows, some Docker volumes) */ }

// A journal_mode switch needs a momentary exclusive lock and can throw
// SQLITE_BUSY immediately rather than honoring busy_timeout, if another
// process opens the same brand-new database at the same instant (e.g. two
// Plembfin processes starting together for the first time). Retry those
// startup pragmas ourselves so a transient race doesn't crash boot.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function pragmaWithRetry(statement, { attempts = 20, delayMs = 50, database = adminDb } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return database.pragma(statement);
    } catch (error) {
      if (error?.code !== "SQLITE_BUSY" || attempt >= attempts - 1) throw error;
      sleepSync(delayMs);
    }
  }
}

// A concurrent opener may be taking a safety copy and migrating a large library.
pragmaWithRetry("busy_timeout = 120000");
pragmaWithRetry("journal_mode = WAL");
pragmaWithRetry("synchronous = NORMAL");
pragmaWithRetry("temp_store = MEMORY");
pragmaWithRetry("cache_size = -32768");
pragmaWithRetry("journal_size_limit = 16777216");
pragmaWithRetry("foreign_keys = ON");

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, "schema.sql"), "utf8");
adminDb.exec(schema);

function runSchemaMigrations(database = adminDb) {
  database.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER)");
  const appliedStmt = database.prepare("SELECT id FROM schema_migrations WHERE id = ?");
  const insertStmt = database.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)");
  for (const migration of migrations) {
    if (migration.disableForeignKeys) {
      if (appliedStmt.get(migration.id)) continue;
      database.pragma("foreign_keys = OFF");
      try {
        database.transaction(() => {
          if (appliedStmt.get(migration.id)) return;
          migration.up(database);
          const fkViolations = database.pragma("foreign_key_check");
          if (fkViolations.length) {
            throw new Error(`Migration ${migration.id} foreign key check failed: ${JSON.stringify(fkViolations.slice(0, 5))}`);
          }
          insertStmt.run(migration.id, Date.now());
        }).immediate();
      } finally {
        database.pragma("foreign_keys = ON");
      }
      continue;
    }
    database.transaction(() => {
      // Recheck under an IMMEDIATE transaction. Two Plembfin processes may
      // start against the same database at exactly the same time.
      if (appliedStmt.get(migration.id)) return;
      migration.up(database);
      insertStmt.run(migration.id, Date.now());
    }).immediate();
  }
}

function applyCompatibilityGuards(database = adminDb) {
  for (const [column, type] of [["logo_url", "TEXT"], ["backdrop_url", "TEXT"], ["watch_provenance", "TEXT"], ["sync_match_ignored_at", "INTEGER"]]) {
    try {
      if (!database.pragma("table_info(watch_history)").some((c) => c.name === column)) database.exec(`ALTER TABLE watch_history ADD COLUMN ${column} ${type}`);
    } catch (error) { console.warn(`Compatibility column ${column} failed: ${error.message}`); }
  }
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS show_merge_history (
      id TEXT PRIMARY KEY,
      source_title TEXT NOT NULL,
      target_title TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      merged_at INTEGER NOT NULL,
      reverted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_show_merge_history_target ON show_merge_history(target_title, merged_at DESC);
    CREATE TABLE IF NOT EXISTS deleted_watch_suppressions (
      source TEXT NOT NULL,
      identity_key TEXT NOT NULL,
      watched_at TEXT NOT NULL,
      deleted_at INTEGER NOT NULL,
      PRIMARY KEY (source, identity_key, watched_at)
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_watch_suppressions_date ON deleted_watch_suppressions(watched_at);`);
  } catch { /* ignore */ }
}

// The main schema is executed before legacy migrations. Keep the item-level
// triggers out of schema.sql so an old watch_history table without newer
// columns can still be upgraded, then install the richest trigger shape the
// resulting table supports once migrations have completed.
function installLiveChangeTriggers(database = adminDb) {
  database.transaction(() => {
    const columnsFor = (table) => new Set(database.pragma(`table_info(${table})`).map((column) => column.name));
    const expr = (alias, column, columns) => columns.has(column) ? `${alias}.${column}` : "NULL";
    const triggerNames = [
      "watch_history", "playstate", "playback_progress", "personal_watchlist", "manual_watch_reviews",
    ].flatMap((table) => ["insert", "update", "delete"].map((event) => `trg_${table}_live_${event}`));
    for (const name of triggerNames) database.exec(`DROP TRIGGER IF EXISTS ${name}`);

    const createTriggers = ({ table, source, recordIdColumn = null, updateOldKeyDelete = false, mediaKeyColumn = "media_key" }) => {
      const columns = columnsFor(table);
      if (!columns.has("media_key") || !columns.has("media_type") || !columns.has("title")) return;
      const insertEvent = (kind, alias) => `
        INSERT INTO live_change_events (source_table, change_kind, media_key, record_id, media_type, title, show_title, season, episode, created_at)
        VALUES ('${source}', '${kind}', ${mediaKeyColumn ? expr(alias, mediaKeyColumn, columns) : "NULL"}, ${recordIdColumn ? expr(alias, recordIdColumn, columns) : "NULL"}, ${expr(alias, "media_type", columns)}, ${expr(alias, "title", columns)}, ${expr(alias, "show_title", columns)}, ${expr(alias, "season", columns)}, ${expr(alias, "episode", columns)}, CAST(unixepoch('subsec')*1000 AS INTEGER));
      `;
      database.exec(`
        CREATE TRIGGER trg_${table}_live_insert AFTER INSERT ON ${table} BEGIN
          ${insertEvent("upsert", "NEW")}
        END;
        CREATE TRIGGER trg_${table}_live_update AFTER UPDATE ON ${table} BEGIN
          ${insertEvent("upsert", "NEW")}
          ${updateOldKeyDelete ? `${insertEvent("delete", "OLD")} WHERE COALESCE(OLD.media_key, '') <> COALESCE(NEW.media_key, '');` : ""}
        END;
        CREATE TRIGGER trg_${table}_live_delete AFTER DELETE ON ${table} BEGIN
          ${insertEvent("delete", "OLD")}
        END;
      `);
    };

    const watchColumns = columnsFor("watch_history");
    if (watchColumns.has("id") && watchColumns.has("media_key") && watchColumns.has("media_type")) {
      const insertEvent = (kind, alias) => `
        INSERT INTO live_change_events (source_table, change_kind, media_key, record_id, media_type, title, show_title, season, episode, created_at)
        VALUES ('watch_history', '${kind}', ${expr(alias, "media_key", watchColumns)}, ${expr(alias, "id", watchColumns)}, ${expr(alias, "media_type", watchColumns)}, ${expr(alias, "title", watchColumns)}, ${expr(alias, "show_title", watchColumns)}, ${expr(alias, "season", watchColumns)}, ${expr(alias, "episode", watchColumns)}, CAST(unixepoch('subsec')*1000 AS INTEGER));
      `;
      database.exec(`
        CREATE TRIGGER trg_watch_history_live_insert AFTER INSERT ON watch_history BEGIN
          ${insertEvent("upsert", "NEW")}
        END;
        CREATE TRIGGER trg_watch_history_live_update AFTER UPDATE ON watch_history BEGIN
          ${insertEvent("upsert", "NEW")}
          INSERT INTO live_change_events (source_table, change_kind, media_key, record_id, media_type, title, show_title, season, episode, created_at)
          SELECT 'watch_history', 'delete', OLD.media_key, OLD.id, OLD.media_type, ${expr("OLD", "title", watchColumns)}, ${expr("OLD", "show_title", watchColumns)}, ${expr("OLD", "season", watchColumns)}, ${expr("OLD", "episode", watchColumns)}, CAST(unixepoch('subsec')*1000 AS INTEGER)
          WHERE COALESCE(OLD.media_key, '') <> COALESCE(NEW.media_key, '');
        END;
        CREATE TRIGGER trg_watch_history_live_delete AFTER DELETE ON watch_history BEGIN
          ${insertEvent("delete", "OLD")}
        END;
      `);
    }

    createTriggers({ table: "playstate", source: "playstate" });
    createTriggers({ table: "playback_progress", source: "playback_progress" });
    createTriggers({ table: "personal_watchlist", source: "personal_watchlist" });
    // Review rows have their own identity so a status update cannot coalesce
    // away the canonical watch-history event for the same media key. The
    // source-specific event lets the browser refresh only the review item/list.
    createTriggers({ table: "manual_watch_reviews", source: "manual_watch_reviews", recordIdColumn: "id", mediaKeyColumn: null });
  }).immediate();
}

try {
  runSchemaMigrations(adminDb);
} catch (error) {
  console.error("Schema migration failed", error);
  throw error;
}

applyCompatibilityGuards(adminDb);
try { rekeyTitleKeys(adminDb); }
catch (error) { adminDb.close(); throw error; }

try {
  installLiveChangeTriggers(adminDb);
  pragmaWithRetry("busy_timeout = 5000");
} catch (error) {
  console.error("Live change trigger setup failed", error);
  throw error;
}

// Migrate any warm provider metadata caches from the admin DB into the
// install-wide shared metadata store once on boot, then drop the dead copy
// left behind in adminDb so it cannot duplicate hundreds of megabytes.
try {
  migrateProviderCachesFromAdmin(adminDb, DATA_DIR);
  purgeMigratedProviderCachesFromAdmin(adminDb, DATA_DIR);
} catch (error) {
  console.warn("Shared metadata migration skipped:", error?.message || error);
}

registerTenantDatabaseInitializer((tenantDb) => {
  runSchemaMigrations(tenantDb);
  applyCompatibilityGuards(tenantDb);
  rekeyTitleKeys(tenantDb);
  installLiveChangeTriggers(tenantDb);
});

export function getActiveUserDb() {
  if (isNonAdminTenantContext(DATA_DIR)) {
    const context = getUserContext();
    return openTenantDatabase(context.dataDir, { cacheKey: path.resolve(context.dataDir) });
  }
  return adminDb;
}

function createRoutedStatement(sql) {
  const isShared = sqlTargetsSharedProviderCache(sql);
  const baseDb = isShared ? getSharedMetadataDb(DATA_DIR) : adminDb;
  const baseStmt = baseDb.prepare(sql);
  const perDbStmts = new WeakMap();
  perDbStmts.set(baseDb, baseStmt);
  let pluckMode = false;
  let rawMode = false;
  let safeIntegersMode = null;

  const configureStmt = (stmt) => {
    if (pluckMode) stmt.pluck(true);
    if (rawMode) stmt.raw(true);
    if (safeIntegersMode !== null && typeof stmt.safeIntegers === "function") {
      stmt.safeIntegers(safeIntegersMode);
    }
    return stmt;
  };

  const resolveStmt = () => {
    if (isShared) return baseStmt;
    const targetDb = getActiveUserDb();
    if (targetDb === baseDb) return baseStmt;
    let stmt = perDbStmts.get(targetDb);
    if (!stmt) {
      stmt = configureStmt(targetDb.prepare(sql));
      perDbStmts.set(targetDb, stmt);
    }
    return stmt;
  };

  const wrapper = {
    get(...args) { return resolveStmt().get(...args); },
    all(...args) { return resolveStmt().all(...args); },
    run(...args) { return resolveStmt().run(...args); },
    iterate(...args) { return resolveStmt().iterate(...args); },
    columns(...args) { return resolveStmt().columns(...args); },
    bind(...args) { resolveStmt().bind(...args); return wrapper; },
    pluck(toggle = true) {
      pluckMode = Boolean(toggle);
      baseStmt.pluck(toggle);
      return wrapper;
    },
    raw(toggle = true) {
      rawMode = Boolean(toggle);
      baseStmt.raw(toggle);
      return wrapper;
    },
    expand(toggle = true) {
      baseStmt.expand(toggle);
      return wrapper;
    },
    safeIntegers(toggle = true) {
      safeIntegersMode = Boolean(toggle);
      if (typeof baseStmt.safeIntegers === "function") baseStmt.safeIntegers(toggle);
      return wrapper;
    },
    get source() { return baseStmt.source; },
    get reader() { return baseStmt.reader; },
    get database() { return isShared ? baseDb : getActiveUserDb(); },
  };
  return timeSlowSql(sql, wrapper);
}

const otherWriterDatabases = new Set();
// Call before another connection (the restore worker) writes to this user's
// database. Writes here then wait for it instead of failing after the
// usual five seconds. Returns the function that ends it.
export function expectOtherWriter(database) {
  const previous = database.pragma("busy_timeout", { simple: true });
  database.pragma("busy_timeout = 600000");
  otherWriterDatabases.add(database);
  return () => {
    otherWriterDatabases.delete(database);
    if (database.open) database.pragma(`busy_timeout = ${previous}`);
  };
}

// True while a write to this user's database would wait for that connection.
export function isOtherWriterExpected() {
  return otherWriterDatabases.has(getActiveUserDb());
}

function createRoutedTransaction(fn) {
  const baseTx = adminDb.transaction(fn);
  const perDbTx = new WeakMap();
  perDbTx.set(adminDb, baseTx);

  const resolveTx = () => {
    const targetDb = getActiveUserDb();
    if (targetDb === adminDb) return baseTx;
    let tx = perDbTx.get(targetDb);
    if (!tx) {
      tx = targetDb.transaction(fn);
      perDbTx.set(targetDb, tx);
    }
    return tx;
  };

  // While another connection may write, a transaction that reads before it writes
  // must take the lock first: its snapshot could be out of date by the write.
  const wrapped = (...args) => (otherWriterDatabases.has(getActiveUserDb()) ? resolveTx().immediate(...args) : resolveTx()(...args));
  wrapped.deferred = (...args) => resolveTx().deferred(...args);
  wrapped.immediate = (...args) => resolveTx().immediate(...args);
  wrapped.exclusive = (...args) => resolveTx().exclusive(...args);
  return wrapped;
}

export const db = new Proxy(adminDb, {
  get(target, prop) {
    if (prop === "close") {
      return () => {
        closeAllSharedMetadataDatabases();
        closeAllTenantDatabases();
        if (target.open) return target.close();
      };
    }
    if (prop === "prepare") {
      return (sql) => createRoutedStatement(sql);
    }
    if (prop === "transaction") {
      return (fn) => createRoutedTransaction(fn);
    }
    if (prop === "exec") {
      return (sql) => {
        // Every exec that names a shared provider-cache table goes to the shared
        // database, CREATE TABLE included. A "skip CREATE TABLE" clause used to sit
        // here but its pattern had a typo (`s+` for `\s+`) so it never matched, and
        // no caller creates these tables through this routed exec, so it was removed
        // rather than corrected.
        if (sqlTargetsSharedProviderCache(sql)) {
          return getSharedMetadataDb(DATA_DIR).exec(sql);
        }
        return getActiveUserDb().exec(sql);
      };
    }
    if (prop === "pragma") {
      return (statement, options) => getActiveUserDb().pragma(statement, options);
    }
    const active = getActiveUserDb();
    const value = Reflect.get(active, prop, active);
    return typeof value === "function" ? value.bind(active) : value;
  },
});

// ---------------------------------------------------------------------------
// Shared derived-cache version. Each process keeps a fast local copy and polls
// SQLite at a bounded cadence so writes by another process invalidate caches.
// ---------------------------------------------------------------------------
const CACHE_VERSION_POLL_MS = 500;
const selectHistoryVersion = db.prepare("SELECT version FROM cache_versions WHERE id = 'history'");
const bumpHistoryVersion = db.prepare("UPDATE cache_versions SET version = version + 1, updated_at = ? WHERE id = 'history' RETURNING version");
const selectProgressVersion = db.prepare("SELECT version FROM cache_versions WHERE id = 'progress'");
const selectDiscoverVersion = db.prepare("SELECT version FROM cache_versions WHERE id = 'discover'");
const bumpDiscoverVersionStmt = db.prepare("UPDATE cache_versions SET version = version + 1, updated_at = ? WHERE id = 'discover' RETURNING version");
const selectUpNextVersion = db.prepare("SELECT version FROM cache_versions WHERE id = 'up_next'");
const bumpUpNextVersionStmt = db.prepare("UPDATE cache_versions SET version = version + 1, updated_at = ? WHERE id = 'up_next' RETURNING version");
const selectLatestLiveChangeId = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM live_change_events");
const selectLiveChangesAfter = db.prepare(`
  SELECT id, source_table, change_kind, media_key, record_id, media_type, title, show_title, season, episode, created_at
  FROM live_change_events
  WHERE id > ?
  ORDER BY id ASC
  LIMIT ?
`);
const pruneLiveChangesByAge = db.prepare("DELETE FROM live_change_events WHERE created_at < ?");
const pruneLiveChangesByCount = db.prepare(`
  DELETE FROM live_change_events
  WHERE id < (SELECT MAX(id) - ? FROM live_change_events)
`);
// Per database: the prune interval is tracked for each user's own file.
const liveChangePruneState = createPerUserState(() => ({ at: 0 }));
const LIVE_CHANGE_PRUNE_INTERVAL_MS = 60_000;
const LIVE_CHANGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const LIVE_CHANGE_MAX_ROWS = 20_000;
let dataVersion = Number(selectHistoryVersion.get()?.version || 1);
let lastDataVersionCheckAt = 0;
const tenantVersionEntry = createPerUserState(() => ({
  dataVersion: Number(selectHistoryVersion.get()?.version || 1),
  lastCheckAt: Date.now(),
}));

export function getDataVersion({ fresh = false, observedVersion } = {}) {
  if (isNonAdminTenantContext(DATA_DIR)) {
    const entry = tenantVersionEntry();
    const checkedAt = Date.now();
    if (observedVersion != null || fresh || checkedAt - entry.lastCheckAt >= CACHE_VERSION_POLL_MS) {
      entry.lastCheckAt = checkedAt;
      const shared = Number((observedVersion ?? selectHistoryVersion.get()?.version) || 1);
      if (shared > entry.dataVersion) entry.dataVersion = shared;
    }
    return entry.dataVersion;
  }
  const checkedAt = Date.now();
  if (observedVersion != null || fresh || checkedAt - lastDataVersionCheckAt >= CACHE_VERSION_POLL_MS) {
    lastDataVersionCheckAt = checkedAt;
    const shared = Number((observedVersion ?? selectHistoryVersion.get()?.version) || 1);
    if (shared > dataVersion) dataVersion = shared;
  }
  return dataVersion;
}
// Which caller advanced a given generation, for the rebuild telemetry in
// cacheTelemetry.js. A version can also move without any call here - a
// canonical SQLite write advances it by trigger, and another process advances
// it independently - so an unlabelled generation is reported as "observed"
// rather than guessed at.
const DATA_VERSION_TRIGGER_LIMIT = 64;
// Kept per open database: users count generations separately, so the same number
// means a different change for each of them. A closed user database takes its
// labels with it.
const dataVersionTriggersByDb = new WeakMap();
function noteDataVersionTrigger(version, reason) {
  const label = String(reason || "").trim();
  if (!label) return;
  const database = getActiveUserDb();
  let dataVersionTriggers = dataVersionTriggersByDb.get(database);
  if (!dataVersionTriggers) dataVersionTriggersByDb.set(database, dataVersionTriggers = new Map());
  dataVersionTriggers.set(version, label);
  if (dataVersionTriggers.size > DATA_VERSION_TRIGGER_LIMIT) {
    const oldest = dataVersionTriggers.keys().next().value;
    dataVersionTriggers.delete(oldest);
  }
}
// Resume-position writes advance this instead of the shared history generation.
// No history-derived cache reads playback_progress, so rebuilding them for a
// resume ping was pure waste: with a dashboard open during playback it spent
// 21.9% of wall clock rebuilding on a 7,458-row library and 46.8% on a 90,000-row
// one. The browser still learns about the change through the aggregate in
// getHistoryCacheVersion(), so resume positions refresh exactly as before.
export function getProgressVersion() {
  return Number(selectProgressVersion.get()?.version || 1);
}

export function latestLiveChangeId() {
  return Number(selectLatestLiveChangeId.get()?.id || 0);
}

export function liveChangesSince(cursor = 0, limit = 5000) {
  const safeCursor = Math.max(Number(cursor) || 0, 0);
  const safeLimit = Math.min(Math.max(Number(limit) || 5000, 1), 10_000);
  const rows = selectLiveChangesAfter.all(safeCursor, safeLimit);
  pruneLiveChangesIfDue();
  return rows;
}

export function pruneLiveChangesIfDue() {
  const now = Date.now();
  const prune = liveChangePruneState();
  if (now - prune.at >= LIVE_CHANGE_PRUNE_INTERVAL_MS) {
    prune.at = now;
    pruneLiveChangesByAge.run(now - LIVE_CHANGE_RETENTION_MS);
    pruneLiveChangesByCount.run(LIVE_CHANGE_MAX_ROWS);
  }
}

export function dataVersionTrigger(version) {
  return dataVersionTriggersByDb.get(getActiveUserDb())?.get(version) || "observed";
}

export function bumpDataVersion(reason = "", { adoptTrigger = false } = {}) {
  if (isNonAdminTenantContext(DATA_DIR)) {
    const entry = tenantVersionEntry();
    if (adoptTrigger) {
      const sharedBeforeBump = Number(selectHistoryVersion.get()?.version || 1);
      if (sharedBeforeBump > entry.dataVersion) {
        entry.dataVersion = sharedBeforeBump;
        entry.lastCheckAt = Date.now();
        noteDataVersionTrigger(entry.dataVersion, reason);
        return entry.dataVersion;
      }
    }
    const row = bumpHistoryVersion.get(Date.now());
    entry.dataVersion = Math.max(entry.dataVersion + 1, Number(row?.version || 1));
    entry.lastCheckAt = Date.now();
    noteDataVersionTrigger(entry.dataVersion, reason);
    return entry.dataVersion;
  }
  if (adoptTrigger) {
    const sharedBeforeBump = Number(selectHistoryVersion.get()?.version || 1);
    // Canonical SQLite writes advance the version atomically via triggers. Adopt
    // that generation instead of double-bumping, which preserves the safe
    // one-row cache carry-forward optimization.
    if (sharedBeforeBump > dataVersion) {
      dataVersion = sharedBeforeBump;
      lastDataVersionCheckAt = Date.now();
      noteDataVersionTrigger(dataVersion, reason);
      return dataVersion;
    }
  }
  const row = bumpHistoryVersion.get(Date.now());
  dataVersion = Math.max(dataVersion + 1, Number(row?.version || 1));
  lastDataVersionCheckAt = Date.now();
  noteDataVersionTrigger(dataVersion, reason);
  return dataVersion;
}

export function refreshDataVersion() {
  if (isNonAdminTenantContext(DATA_DIR)) {
    const entry = tenantVersionEntry();
    entry.lastCheckAt = 0;
    return getDataVersion();
  }
  lastDataVersionCheckAt = 0;
  return getDataVersion();
}

export function getDiscoverVersion() {
  return Number(selectDiscoverVersion.get()?.version || 1);
}

export function bumpDiscoverVersion() {
  return Number(bumpDiscoverVersionStmt.get(Date.now())?.version || 1);
}

export function getUpNextVersion() {
  return Number(selectUpNextVersion.get()?.version || 1);
}

export function bumpUpNextVersion() {
  return Number(bumpUpNextVersionStmt.get(Date.now())?.version || 1);
}

// JSON column helpers -------------------------------------------------------
export function parseJson(value, fallback = null) {
  return parseCompressedJson(value, fallback);
}

export function toJson(value) {
  if (value == null) return null;
  return JSON.stringify(value);
}

export { toCompressedJson };

export function now() {
  return Date.now();
}

// Run a function inside a single transaction.
export function transaction(fn) {
  return db.transaction(fn)();
}

const insertAuditLog = db.prepare(
  "INSERT INTO audit_log (ts, action, actor_ip, detail) VALUES (?, ?, ?, ?)"
);
export function writeAuditLog(action, { ip = null, detail = null } = {}) {
  try {
    insertAuditLog.run(Date.now(), String(action), ip ?? null, detail ? JSON.stringify(detail) : null);
  } catch { /* audit failures must never break the primary flow */ }
}
