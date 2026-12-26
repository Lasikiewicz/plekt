// Closing tracker writes for history that a wipe or restore discards.
// Database-free, so the restore worker can use it on its own connection.
import { rewriteTargetTelemetry } from "./syncHistoryTelemetry.js";

// A data wipe or a watch-history restore closes unsent writes for the history it discards. Every row in this table is a
// watched or unwatched write; watchlist, rating and dropped-title sends have their own queues. A write already being sent
// is closed too: its late result must not reopen it (isDiscardedWrite). Unlinking the closed row and freeing its key lets
// a restored row with the same id be sent again.
export const WIPED_WRITE_REASON = "Cancelled by a data wipe";
export const RESTORED_WRITE_REASON = "Cancelled by a watch-history restore";
export const isDiscardedWrite = (intent) => intent?.status === "cancelled"
  && [WIPED_WRITE_REASON, RESTORED_WRITE_REASON].some((reason) => String(intent.last_error || "").startsWith(reason));
const discardWrites = (where) => `UPDATE tracker_write_intents SET status='cancelled',last_error=?,settled_at=?,updated_at=?,
    watch_record_id=NULL,logical_key='discarded:'||id WHERE status NOT IN ('settled','cancelled','rejected') AND (${where})`;

export function discardAllTrackerWrites(database, now = Date.now()) {
  return database.prepare(discardWrites("1")).run(WIPED_WRITE_REASON, now, now).changes;
}

// Keeps writes for rows the backup restored, and approved Full Sync runs, which only add. Trakt removals always close,
// because a restore never removes anything from Trakt (decision 84).
export function discardTrackerWritesReplacedByRestore(database, now = Date.now()) {
  return database.prepare(discardWrites(`(provider='trakt' AND action='unwatched') OR (logical_key NOT LIKE 'simkl-full-sync:%' AND logical_key NOT LIKE 'wizard:%'
    AND (watch_record_id IS NULL OR NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.id=watch_record_id)))`))
    .run(RESTORED_WRITE_REASON, now, now).changes;
}

/**
 * Closes tracker writes that were still waiting for the history this restore replaced, and failed Trakt removals recorded
 * on restored unwatched rows. The background retry would otherwise send them afterwards. A full Plekt restore passes
 * queued: false, because it already holds its queued writes for review.
 */
export function closeTrackerWritesForRestore(database, { queued = true, now = Date.now() } = {}) {
  const detail = "Not sent: a watch-history restore never removes plays from Trakt";
  const update = database.prepare("UPDATE watch_history SET sync_dispatch_telemetry=?, sync_dispatch_json=CASE WHEN sync_dispatch_json IS NULL THEN NULL ELSE ? END WHERE id=?");
  return database.transaction(() => {
    for (const row of database.prepare(`SELECT * FROM watch_history WHERE sync_action IN ('unwatched','unplayed')
      AND (sync_dispatch_telemetry LIKE '%trakt%' OR sync_dispatch_json LIKE '%trakt%')`).all()) {
      const next = rewriteTargetTelemetry(row, (entry) => entry.target === "trakt" && !["success", "fulfilled", "loop", "skipped"].includes(entry.status), () => ({ status: "skipped", detail }));
      if (next) update.run(next.text, next.json, row.id);
    }
    if (queued) discardTrackerWritesReplacedByRestore(database, now);
  }).immediate();
}
