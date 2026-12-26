// Database-free, so the restore worker can use it on its own connection.
export const MANAGED_IMPORT_SOURCE = "managed_profile_import";

// After a restore the ledger must agree with the history that came back: a play whose record is gone can be imported again.
export function reconcileManagedImportLedger(database) {
  return database.prepare(`DELETE FROM managed_profile_imported WHERE
    (outcome<>'review' AND NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.id=watch_record_id))
    OR (outcome='review' AND NOT EXISTS (SELECT 1 FROM manual_watch_reviews r
      WHERE r.source_fingerprint='${MANAGED_IMPORT_SOURCE}|'||server_id||'|'||account_id||'|'||history_key))`).run().changes;
}
