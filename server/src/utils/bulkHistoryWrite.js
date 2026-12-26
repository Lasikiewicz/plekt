// Replacing or clearing whole history tables in one statement.
//
// Each row normally writes a change-log row and moves the shared cache version
// (triggers in db.js and schema.sql). For a change to every row that was nearly
// all of the work, and readers only learned "everything changed" from it. Here
// the triggers are set aside for the duration of the caller's transaction and
// one marker says the same. A crash or error rolls their removal back too.
//
// Database-free on purpose: the restore worker uses this on its own connection.
const VERSION_FOR_TABLE = { watch_history: "history", playstate: "history", playback_progress: "progress" };

export function withoutHistoryRowTriggers(database, work) {
  if (!database.inTransaction) throw new Error("A bulk history write needs an open transaction");
  const tables = Object.keys(VERSION_FOR_TABLE);
  const triggers = database.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
    AND tbl_name IN (${tables.map(() => "?").join(",")}) AND (name GLOB 'trg_*_live_*' OR name GLOB 'trg_*_cache_*')`).all(...tables);
  for (const { name } of triggers) database.exec(`DROP TRIGGER "${name}"`);
  const result = work();
  for (const { sql } of triggers) database.exec(sql);

  // No record id or media key: every reader of the log takes that as "read the
  // whole table again" (historyRowCache.js, playstateSnapshot.js, liveUpdates.js).
  const now = Date.now();
  const mark = database.prepare("INSERT INTO live_change_events (source_table, change_kind, created_at) VALUES (?, 'upsert', ?)");
  for (const table of tables) mark.run(table, now);
  const bump = database.prepare("UPDATE cache_versions SET version = version + 1, updated_at = ? WHERE id = ?");
  for (const id of new Set(Object.values(VERSION_FOR_TABLE))) bump.run(now, id);
  return result;
}
