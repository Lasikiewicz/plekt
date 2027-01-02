// Reading a watch-history backup file and putting it in place of the stored
// history. Database-free (the caller passes a connection): the restore worker
// runs this away from the main thread (watchHistoryRestoreWorker.js).
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { WATCH_HISTORY_BACKUP_FORMAT, isWatchHistoryBackupFormat } from "./backupNames.js";
import { withoutHistoryRowTriggers } from "./bulkHistoryWrite.js";
import { rekeyTitleKeys } from "./rekeyTitleKeys.js";
import { rekeyMediaTitle } from "./mediaRecordIdentity.js";
import { replaceCompanionHistoryIn, restoreCompanionDeletions, validateCompanionDeletions } from "./companion/historyTables.js";
import { reconcileManagedImportLedger } from "./managedImportLedger.js";
import { personalSectionCounts, replacePersonalSections, validatePersonalSections } from "./personalSectionTables.js";
import { closeTrackerWritesForRestore } from "./trackerWriteDiscard.js";
import { persistedWatchDerivedFields } from "./watchDerivedFields.js";

export const FORMAT = WATCH_HISTORY_BACKUP_FORMAT;
// Version 2 adds the optional personal sections (data.personal); a file without
// them is still written as version 1 so older Plekt versions can restore it.
export const VERSION = 1;
export const PERSONAL_VERSION = 2;

export function checksum(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function readBackupDocument(absolutePath) {
  const compressed = fs.readFileSync(absolutePath);
  let document;
  try {
    document = JSON.parse(zlib.gunzipSync(compressed).toString("utf8"));
  } catch {
    throw new Error("Backup is not valid gzip JSON");
  }
  if (!isWatchHistoryBackupFormat(document?.format) || ![VERSION, PERSONAL_VERSION].includes(Number(document?.version))) {
    throw new Error("Unsupported watch-history backup format or version");
  }
  for (const key of ["watchHistory", "playstate", "playbackProgress"]) {
    if (!Array.isArray(document.data?.[key])) throw new Error(`Backup is missing ${key}`);
  }
  validatePersonalSections(document.data.personal);
  validateCompanionDeletions(document.data.companionDeletions);
  const actualChecksum = checksum(Buffer.from(JSON.stringify(document.data), "utf8"));
  if (!document.dataChecksum || document.dataChecksum !== actualChecksum) {
    throw new Error("Backup data checksum verification failed");
  }
  return document;
}

function restoreSummary(document, mode) {
  return {
    mode,
    watchHistory: document.data.watchHistory.length,
    playstate: document.data.playstate.length,
    playbackProgress: document.data.playbackProgress.length,
    personal: personalSectionCounts(document.data.personal),
  };
}

// Every column a backup file carries, first the key that decides a conflict.
const RESTORE_TABLES = {
  watch_history: [
    "id", "title", "title_lower", "media_type", "watched_at", "source", "imdb_id", "tmdb_id", "tvdb_id",
    "season", "episode", "sync_action", "sync_dispatch_telemetry", "sync_match_ignored_at", "watch_provenance",
    "media_key", "show_title", "show_title_lower", "episode_title", "episode_title_status",
    "episode_title_checked_at", "episode_title_resolution_error", "created_at", "updated_at",
  ],
  playstate: [
    "media_key", "title", "title_lower", "media_type", "state", "watched_at", "last_source", "sources",
    "imdb_id", "tmdb_id", "tvdb_id", "season", "episode", "updated_at",
  ],
  playback_progress: [
    "media_key", "title", "media_type", "source", "imdb_id", "tmdb_id", "tvdb_id", "season", "episode",
    "position_ms", "duration_ms", "progress", "updated_at", "episode_order",
  ],
};

function restoredWatchRow(row) {
  return {
    ...row,
    ...persistedWatchDerivedFields(row),
    sync_dispatch_telemetry: row.sync_dispatch_telemetry || null,
    sync_match_ignored_at: row.sync_match_ignored_at || null,
    watch_provenance: row.watch_provenance || null,
    episode_title_status: row.episode_title_status || (
      row.media_type === "episode" && (!row.episode_title || /^Episode\s+\d+$/i.test(String(row.episode_title)) || /^\d+$/.test(String(row.episode_title)))
        ? "missing"
        : "resolved"
    ),
    episode_title_checked_at: row.episode_title_checked_at || null,
    episode_title_resolution_error: row.episode_title_resolution_error || null,
  };
}

// Loads the rows into temporary tables, which hold no lock on the database.
// Their columns have no type, so values reach the real tables unconverted.
function stageRows(database, table, rows) {
  const columns = RESTORE_TABLES[table];
  database.exec(`CREATE TEMP TABLE restore_${table} (${columns.join(",")})`);
  const insert = database.prepare(`INSERT INTO temp.restore_${table} (${columns.join(",")}) VALUES (${columns.map((column) => `@${column}`).join(",")})`);
  database.transaction(() => { for (const row of rows) insert.run(row); })();
}

function insertStagedRows(database, table) {
  const columns = RESTORE_TABLES[table];
  const [key, ...rest] = columns;
  if (key === "media_key") {
    // An old A界 row at title:a- must not replace today's A! row before
    // conversion has a chance to distinguish them. Resolve the incoming row
    // in staging so the timestamp comparison uses its real destination.
    const conflicts = database.prepare(`SELECT r.rowid, r.media_key, r.title FROM temp.restore_${table} r
      JOIN ${table} existing ON existing.media_key=r.media_key WHERE r.media_key LIKE '%:title:%'`).all();
    const move = database.prepare(`UPDATE temp.restore_${table} SET media_key=? WHERE rowid=?`);
    for (const row of conflicts) {
      const key = rekeyMediaTitle(row.media_key, row.title);
      if (key !== row.media_key) move.run(key, row.rowid);
    }
  }
  database.prepare(`INSERT INTO ${table} (${columns.join(",")})
    SELECT ${columns.join(",")} FROM temp.restore_${table} WHERE true ORDER BY rowid
    ON CONFLICT(${key}) DO UPDATE SET ${rest.map((column) => `${column}=excluded.${column}`).join(",")}
    WHERE COALESCE(excluded.updated_at,0) >= COALESCE(${table}.updated_at,0)`).run();
}

// The restore can be cleared, or taken over by a newer one, while the file loads.
function assertStillOwned(database, ownerId) {
  if (!ownerId) return;
  let state = {};
  try { state = JSON.parse(database.prepare("SELECT data FROM runtime_state WHERE id = 'main'").get()?.data || "{}"); } catch { /* not owned */ }
  if (state.restoreSyncActive !== true || String(state.restoreSyncRunId || "") !== ownerId) {
    throw new Error("The restore was cancelled before anything was changed");
  }
}

// `ready` is awaited once everything is loaded and checked, just before the one
// transaction that changes the database. That transaction covers the personal
// sections, the history and the tracker writes waiting for the old history, so
// a crash or an error at any point leaves the database as it was.
export async function restoreBackupFile({ file, dbPath, mode, dryRun = false, ownerId = "" }, { ready, committed }) {
  const document = readBackupDocument(file);
  const summary = restoreSummary(document, mode);
  if (dryRun) return { summary, personalRestored: [] };

  const database = new Database(dbPath, { fileMustExist: true });
  try {
    database.pragma("busy_timeout = 60000");
    database.pragma("foreign_keys = ON");
    database.pragma("temp_store = MEMORY");
    database.pragma("cache_size = -65536");
    // Copying the log back into the database file happens after the commit is reported.
    database.pragma("wal_autocheckpoint = 0");
    const { personal, watchHistory, playstate, playbackProgress, companionDeletions } = document.data;
    stageRows(database, "watch_history", function* () { for (const row of watchHistory) yield restoredWatchRow(row); }());
    stageRows(database, "playstate", playstate);
    // Files from before the proof was saved have none. It is not guessed.
    stageRows(database, "playback_progress", playbackProgress.map((row) => ({ ...row, episode_order: row.episode_order || null })));
    await ready();
    const personalRestored = database.transaction(() => {
      assertStillOwned(database, ownerId);
      // Personal sections are always replaced (decision 5 of the personal backups plan).
      const restored = replacePersonalSections(database, personal);
      if (mode === "replace") replaceCompanionHistoryIn(database);
      restoreCompanionDeletions(database, companionDeletions, { replace: mode === "replace" });
      withoutHistoryRowTriggers(database, () => {
        for (const table of Object.keys(RESTORE_TABLES)) {
          if (mode === "replace") database.prepare(`DELETE FROM ${table}`).run();
          insertStagedRows(database, table);
        }
        rekeyTitleKeys(database, {bulk:true});
        reconcileManagedImportLedger(database);
        // Only an authoritative restore replaces history that writes were queued for.
        if (ownerId) closeTrackerWritesForRestore(database);
      });
      return restored;
    }).immediate();
    const result = { summary, personalRestored };
    committed(result);
    try { database.pragma("wal_checkpoint(PASSIVE)"); } catch { /* a later write does it */ }
    return result;
  } finally {
    database.close();
  }
}
