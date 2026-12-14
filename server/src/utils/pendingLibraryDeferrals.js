import { getActiveUserDb } from "../db.js";

const LIBRARY_DEFERRAL_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
];

export function libraryDeferralDelayMs(deferCount) {
  const index = Math.min(Math.max(Number(deferCount) || 1, 1), LIBRARY_DEFERRAL_BACKOFF_MS.length) - 1;
  return LIBRARY_DEFERRAL_BACKOFF_MS[index];
}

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
    retry_at INTEGER NOT NULL,
    defer_count INTEGER NOT NULL DEFAULT 1
  )`);
  const cols = db.prepare("PRAGMA table_info(pending_library_deferrals)").all();
  if (!cols.some((col) => col.name === "defer_count")) {
    db.exec("ALTER TABLE pending_library_deferrals ADD COLUMN defer_count INTEGER NOT NULL DEFAULT 1");
  }
  return db;
}

function revision(row) {
  return [String(row.sync_action || "watched").toLowerCase(), row.watched_at || null, Number(row.updated_at || 0)];
}

function sameRevision(hold, row) {
  if (!hold) return false;
  const [action, watchedAt, updatedAt] = revision(row);
  return hold.sync_action === action && (hold.watched_at || null) === watchedAt && Number(hold.updated_at) === updatedAt;
}

function nextDeferCount(db, row) {
  const existing = db.prepare("SELECT sync_action, watched_at, updated_at, defer_count FROM pending_library_deferrals WHERE record_id = ?").get(String(row.id));
  return sameRevision(existing, row) ? Math.max(1, Number(existing.defer_count || 1)) + 1 : 1;
}

function upsertLibraryDeferral(db, row, retryAt, deferCount) {
  const [action, watchedAt, updatedAt] = revision(row);
  db.prepare(`INSERT INTO pending_library_deferrals (record_id, sync_action, watched_at, updated_at, retry_at, defer_count)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(record_id) DO UPDATE SET
    sync_action=excluded.sync_action, watched_at=excluded.watched_at,
    updated_at=excluded.updated_at, retry_at=excluded.retry_at, defer_count=excluded.defer_count`)
    .run(String(row.id), action, watchedAt, updatedAt, retryAt, deferCount);
}

export function pendingLibraryDeferrals() {
  const db = ensureTable();
  // Retain expired deferrals while the watch intent matches so defer_count
  // persists across backoff cycles; isLibraryDeferred checks retry_at <= now.
  db.prepare(`DELETE FROM pending_library_deferrals WHERE NOT EXISTS (
    SELECT 1 FROM watch_history w WHERE w.id = pending_library_deferrals.record_id
      AND lower(coalesce(nullif(w.sync_action, ''), 'watched')) = pending_library_deferrals.sync_action
      AND coalesce(w.watched_at, '') = coalesce(pending_library_deferrals.watched_at, '')
      AND coalesce(w.updated_at, 0) = pending_library_deferrals.updated_at
  )`).run();
  return new Map(db.prepare("SELECT * FROM pending_library_deferrals").all().map((row) => [String(row.record_id), row]));
}

export function isLibraryDeferred(row, deferrals, now = Date.now()) {
  const hold = deferrals.get(String(row.id));
  if (!hold || Number(hold.retry_at) <= now) return false;
  return sameRevision(hold, row);
}

export function clearPendingLibraryDeferral(recordId) {
  const db = ensureTable();
  db.prepare("DELETE FROM pending_library_deferrals WHERE record_id = ?").run(String(recordId));
}

export function deferPendingLibraryWatch(row, retryAt) {
  const db = ensureTable();
  const deferCount = nextDeferCount(db, row);
  upsertLibraryDeferral(db, row, retryAt, deferCount);
  return deferCount;
}

export function deferPendingLibraryWatchBackoff(row, now = Date.now()) {
  const db = ensureTable();
  const deferCount = nextDeferCount(db, row);
  const retryAt = now + libraryDeferralDelayMs(deferCount);
  upsertLibraryDeferral(db, row, retryAt, deferCount);
  return { deferCount, retryAt };
}
