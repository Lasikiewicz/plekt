// Companion's part of replacing watch history. Database-free (the caller passes
// a connection): a watch-history restore runs it in a worker thread, which must
// not import db.js (watchHistoryRestoreWorker.js).
import crypto from "node:crypto";

export const DELETION_COLUMNS = ["media_type", "media_key", "title", "show_title", "season", "episode", "imdb_id", "tmdb_id", "tvdb_id", "deleted_at", "watched_at"];
const TEXT_COLUMNS = ["title", "show_title"];

/**
 * Starts a new history id and drops everything tied to the old one. Call it
 * inside the transaction that wipes or replaces watch history, so an upload
 * racing it is stored before (and removed here) or refused after.
 */
export function replaceCompanionHistoryIn(database, now = Date.now()) {
  for (const table of ["companion_watch_links", "companion_observations", "companion_first_syncs"]) {
    database.prepare(`DELETE FROM ${table}`).run();
  }
  database.prepare(`INSERT INTO companion_state (id, history_id, changed_at, last_upload_at) VALUES (1, ?, ?, NULL)
    ON CONFLICT(id) DO UPDATE SET history_id = excluded.history_id, changed_at = excluded.changed_at, last_upload_at = NULL`)
    .run(crypto.randomUUID(), now);
}

export function validateCompanionDeletions(rows) {
  if (rows !== undefined && !Array.isArray(rows)) throw new Error("Backup companionDeletions is invalid");
}

// A backup made before Companion holds no list, so the current one is kept.
export function restoreCompanionDeletions(database, rows, { replace = false } = {}) {
  if (!Array.isArray(rows)) return;
  if (replace) database.prepare("DELETE FROM companion_deletions").run();
  const insert = database.prepare(`INSERT OR REPLACE INTO companion_deletions (id, ${DELETION_COLUMNS.join(", ")})
    VALUES (@id, ${DELETION_COLUMNS.map((column) => `@${column}`).join(", ")})`);
  for (const row of rows) {
    insert.run({ id: row.id, ...Object.fromEntries(DELETION_COLUMNS.map((column) => [column, row[column] ?? (TEXT_COLUMNS.includes(column) ? "" : null)])) });
  }
}
