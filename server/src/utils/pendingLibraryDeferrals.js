import { getActiveUserDb } from "../db.js";

// Library checks can be temporarily inconclusive without a failed dispatch.
// Store their backoff separately so bookkeeping does not look like a watch
// history change to the dashboard, and scope it to the current watch intent.
function ensureTable() {
  const db = getActiveUserDb();
  db.exec(`CREATE TABLE IF NOT EXISTS pending_library_deferrals (
    record_id TEXT PRIMARY KEY,
    sync_action TEXT NOT NULL,
    watched_at TEXT,
    updated_at INTEGER NOT NULL,
    retry_at INTEGER NOT NULL
  )`);
  return db;
}

function revision(row) {
  return [String(row.sync_action || "watched").toLowerCase(), row.watched_at || null, Number(row.updated_at || 0)];
}

export function pendingLibraryDeferrals(now = Date.now()) {
  const db = ensureTable();
  db.prepare(`DELETE FROM pending_library_deferrals WHERE retry_at <= ? OR NOT EXISTS (
    SELECT 1 FROM watch_history w WHERE w.id = pending_library_deferrals.record_id
      AND lower(coalesce(nullif(w.sync_action, ''), 'watched')) = pending_library_deferrals.sync_action
      AND coalesce(w.watched_at, '') = coalesce(pending_library_deferrals.watched_at, '')
      AND coalesce(w.updated_at, 0) = pending_library_deferrals.updated_at
  )`).run(now);
  return new Map(db.prepare("SELECT * FROM pending_library_deferrals").all().map((row) => [String(row.record_id), row]));
}

export function isLibraryDeferred(row, deferrals, now = Date.now()) {
  const hold = deferrals.get(String(row.id));
  if (!hold || Number(hold.retry_at) <= now) return false;
  const [action, watchedAt, updatedAt] = revision(row);
  return hold.sync_action === action && (hold.watched_at || null) === watchedAt && Number(hold.updated_at) === updatedAt;
}

export function deferPendingLibraryWatch(row, retryAt) {
  const db = ensureTable();
  const [action, watchedAt, updatedAt] = revision(row);
  db.prepare(`INSERT INTO pending_library_deferrals (record_id, sync_action, watched_at, updated_at, retry_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(record_id) DO UPDATE SET
    sync_action=excluded.sync_action, watched_at=excluded.watched_at,
    updated_at=excluded.updated_at, retry_at=excluded.retry_at`)
    .run(String(row.id), action, watchedAt, updatedAt, retryAt);
}
