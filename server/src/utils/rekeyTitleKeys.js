// This runs after ordinary schema migrations, including on the restore worker's
// connection. Never import db.js here. A migration number misses downgraded
// writers and old backups brought back after the first upgrade.
import { randomUUID } from "node:crypto";
import { withoutHistoryRowTriggers } from "./bulkHistoryWrite.js";
import { clearActivityMark, collectTitleChanges, readActivityMark, writeActivityMark } from "./titleKeyChanges.js";
import { pruneTitleKeyCopies, removeTitleKeyCopy, saveTitleKeyCopy } from "./titleKeyCopies.js";

const journal =
  "CREATE TABLE IF NOT EXISTS title_key_log (" +
  "seq INTEGER PRIMARY KEY, batch TEXT NOT NULL, table_name TEXT NOT NULL, row_number INTEGER," +
  "old_values TEXT, new_values TEXT, unresolved TEXT, UNIQUE(table_name,row_number,unresolved))";
const uniqueMedia = new Set(["playstate", "playback_progress", "manual_watch_reviews"]);
const writable = {
  watch_history: ["media_key"],
  playstate: ["media_key"],
  playback_progress: ["media_key"],
  companion_deletions: ["media_key"],
  manual_watch_reviews: ["media_key", "rewatch_episode_key", "media_json"],
  rewatch_runs: ["show_key", "show_title_key"],
  rewatch_episodes: ["episode_key", "show_key", "show_title_key"],
  rewatch_targets: ["episode_key"],
  left_out_titles: ["title_key"],
  silo_playback_receipts: ["media_key"],
  silo_state_observations: ["media_key"],
  silo_writeback_deliveries: ["media_key"],
  up_next_removal_jobs: ["media_key", "media_json"],
  sync_history: ["activity_group_key", "activity_item_key"],
  personal_ratings: ["media_key"],
  personal_rating_sources: ["media_key", "media_json", "remote_state"],
  personal_rating_sync_queue: ["media_key", "media_json"],
  personal_watchlist: ["media_key"],
  personal_watchlist_mutations: ["media_key", "media_json"],
  personal_watchlist_provider_items: ["media_key", "media_json"],
  personal_watchlist_sync_queue: ["media_key", "media_json"],
  personal_watchlist_activity: ["media_key", "media_json"],
  personal_list_items: ["media_key"],
  personal_list_item_exclusions: ["media_key"],
  personal_list_item_availability: ["media_key"],
  personal_list_entry_ledger: ["media_key"],
  up_next_dismissals: ["aliases_json"],
  up_next_manual_shows: ["id"],
  dropped_titles: ["aliases_json"],
  media_artwork: ["identity_key"],
  season_artwork: ["identity_key"],
};
const encode = (data) => (data ? JSON.stringify(data) : null);
const decode = (data) => data && JSON.parse(data, (_, v) => (v?.type === "Buffer" && Array.isArray(v.data) ? Buffer.from(v.data) : v));

// Every column the move rewrites that takes part in a unique constraint. Moving
// rows give these up first, so swaps and chains never meet their own old value.
const vacated = {
  playstate: ["media_key"],
  playback_progress: ["media_key"],
  manual_watch_reviews: ["media_key", "rewatch_episode_key"],
  rewatch_runs: ["show_key"],
  rewatch_episodes: ["episode_key"],
  rewatch_targets: ["episode_key"],
  personal_watchlist: ["media_key"],
  personal_watchlist_provider_items: ["media_key"],
  personal_watchlist_sync_queue: ["media_key"],
};
const vacatedFields = (op) => (op.before && op.after ? (vacated[op.table] || []).filter((field) => field in op.after) : []);

function vacate(db, op, current, batch) {
  const fields = vacatedFields(op);
  if (!fields.length) return;
  // NULL never collides in the partial rewatch binding index. The other columns
  // are required, so they hold a value no other row can have.
  const values = fields.map((field) => (field === "rewatch_episode_key" ? null : batch + ":" + op.rid));
  const result = db
    .prepare(
      "UPDATE " + op.table + " SET " + fields.map((f) => f + "=?").join(",") + " WHERE rowid=?" + fields.map((f) => " AND " + f + " IS ?").join("")
    )
    .run(...values, op.rid, ...fields.map((f) => current[f]));
  if (!result.changes) throw new Error("Title key row has changed since it was logged");
}

// The unique keys a review or state row holds once the move is done.
function uniqueKeys(table, row) {
  const keys = ["key:" + row.media_key];
  if (table === "manual_watch_reviews" && row.rewatch_run_id != null && row.rewatch_episode_key != null) {
    keys.push("binding:" + JSON.stringify([row.rewatch_run_id, row.rewatch_episode_key, row.connection_id]));
  }
  return keys;
}

// Resolve every destination before moving any row. Where two rows would hold
// one unique key, the newest stays (the row already there wins a tie) and the
// other goes to the log.
function resolveUniqueKeys(db, ops, batch) {
  const removals = [];
  const removed = new Set();
  for (const table of uniqueMedia) {
    const moves = ops.filter((op) => op.table === table && vacatedFields(op).length);
    if (!moves.length) continue;
    const moving = new Map(moves.map((op) => [op.rid, op]));
    const byRow = db.prepare("SELECT rowid AS rid,* FROM " + table + " WHERE rowid=?");
    const byKey = db.prepare("SELECT rowid AS rid,* FROM " + table + " WHERE media_key=?");
    const byBinding =
      table === "manual_watch_reviews"
        ? db.prepare("SELECT rowid AS rid,* FROM " + table + " WHERE rewatch_run_id=? AND rewatch_episode_key=? AND connection_id=?")
        : null;
    const there = new Map();
    const movers = [];
    for (const op of moves) {
      const row = byRow.get(op.rid);
      const after = { ...row, ...op.after };
      movers.push({ row, after });
      const standing = [byKey.get(after.media_key)];
      if (byBinding && after.rewatch_run_id != null && after.rewatch_episode_key != null) {
        standing.push(byBinding.get(after.rewatch_run_id, after.rewatch_episode_key, after.connection_id));
      }
      for (const other of standing) if (other && !moving.has(other.rid)) there.set(other.rid, { row: other, after: other });
    }
    const age = ({ row }) => Number(row.updated_at || 0) || 0;
    const taken = new Set();
    for (const entry of [...there.values(), ...movers].sort((a, b) => age(b) - age(a))) {
      const keys = uniqueKeys(table, entry.after);
      if (!keys.some((key) => taken.has(key))) {
        keys.forEach((key) => taken.add(key));
        continue;
      }
      const { rid, ...before } = entry.row;
      removals.push({ table, rid, before });
      removed.add(table + ":" + rid);
    }
  }
  const kept = ops.filter((op) => !removed.has(op.table + ":" + op.rid));
  for (const op of kept) vacate(db, op, op.before, batch);
  return [...removals, ...kept];
}

function writer(db) {
  const cache = new Map();
  function execute(sql, values) {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    const result = cache.get(sql).run(...values);
    if (result.changes !== 1) throw new Error("Title key row has changed since it was logged");
    return result.lastInsertRowid;
  }
  return ({ table, rid, before, after }, undo = false) => {
    if (!before) {
      if (table !== "deleted_watch_suppressions" && table !== "poster_cache" && !uniqueMedia.has(table))
        throw new Error("Unexpected title key insert");
      const row = rid == null ? after : { rowid: rid, ...after };
      const fields = Object.keys(row);
      if (fields.some((field) => !/^[a-z_][a-z0-9_]*$/.test(field))) throw new Error("Invalid title log column");
      return execute(
        "INSERT INTO " + table + " (" + fields.join(",") + ") VALUES (" + fields.map(() => "?").join(",") + ")",
        Object.values(row)
      );
    }
    if (!after) {
      if (table !== "deleted_watch_suppressions" && table !== "poster_cache" && !uniqueMedia.has(table))
        throw new Error("Unexpected title key deletion");
      return execute("DELETE FROM " + table + " WHERE rowid=?", [rid]);
    }
    const fields = Object.keys(after);
    if (!Object.hasOwn(writable, table) || fields.some((field) => !writable[table].includes(field))) throw new Error("Invalid title key update");
    const guard = undo ? fields.filter((field) => !(vacated[table] || []).includes(field)) : [];
    execute(
      "UPDATE " + table + " SET " + fields.map((f) => f + "=?").join(",") + " WHERE rowid=?" + guard.map((f) => " AND " + f + " IS ?").join(""),
      [...Object.values(after), rid, ...guard.map((f) => before[f])]
    );
  };
}

function withTriggersPaused(db, ops, work, bulk) {
  const rewatch = ops.some((op) => op.table.startsWith("rewatch_"));
  const triggers = db
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND " +
        "((tbl_name GLOB 'rewatch_*' AND (name GLOB 'trg_rewatch_*_revision_update' OR name GLOB 'trg_rewatch_*_cache_update')) " +
        "OR (tbl_name='manual_watch_reviews' AND (name GLOB 'trg_*_live_*' OR name GLOB 'trg_*_cache_*')))"
    )
    .all();
  for (const { name } of triggers) db.exec('DROP TRIGGER "' + name.replaceAll('"', '""') + '"');
  // Only targets this move strands count: an old broken row must not stop it.
  const stranded = () => (rewatch ? db.pragma("foreign_key_check(rewatch_targets)").map((row) => row.rowid) : []);
  const before = new Set(stranded());
  // Playlist rows that name an item are rewritten after the item itself.
  if (rewatch || ops.some((op) => op.table === "personal_list_items")) db.pragma("defer_foreign_keys = ON");
  if (bulk) work();
  else withoutHistoryRowTriggers(db, work);
  for (const { sql } of triggers) db.exec(sql);
  if (rewatch) {
    if (stranded().some((rowid) => !before.has(rowid))) throw new Error("A rewatch target lost its episode");
    db.prepare("UPDATE cache_versions SET version=version+1,updated_at=? WHERE id='up_next'").run(Date.now());
  }
}

function locked(db, fn) {
  try {
    return db.transaction(fn).immediate();
  } catch (error) {
    throw new Error("Could not migrate Plekt title keys in " + db.name + ". Changes rolled back. " + error.message, { cause: error });
  }
}

export function rekeyTitleKeys(db, options = {}) {
  let snapshot = null;
  // A restore brings in rows from elsewhere, so only a plain open uses the mark.
  const plainOpen = !options.covered && !options.bulk && !options.rowids && !options.table;
  const move = () => {
    const ops = collectTitleChanges(db, plainOpen ? { ...options, activityMark: readActivityMark(db) } : options);
    if (plainOpen) writeActivityMark(db);
    const changes = ops.filter((op) => !op.unresolved);
    if (!ops.length) return { changed: 0 };
    db.exec(journal);
    const log = db.prepare(
      "INSERT OR IGNORE INTO title_key_log (batch,table_name,row_number,old_values,new_values,unresolved) VALUES (?,?,?,?,?,?)"
    );
    const batch = randomUUID();
    for (const op of ops) {
      if (op.unresolved && log.run(batch, op.table, op.rid, null, null, op.unresolved).changes) {
        console.warn("Title key left unchanged: insufficient evidence in " + op.table + " row " + op.rid);
      }
    }
    if (!changes.length) return { changed: 0 };
    snapshot = options.covered ? null : saveTitleKeyCopy(db, options.backupDir);
    const write = writer(db);
    withTriggersPaused(
      db,
      changes,
      () => {
        for (const op of resolveUniqueKeys(db, changes, batch)) {
          const result = write(op);
          log.run(batch, op.table, op.rid ?? result, encode(op.before), encode(op.after), null);
        }
      },
      options.bulk
    );
    return { batch, changed: changes.length, snapshot };
  };
  try {
    const result = locked(db, move);
    pruneTitleKeyCopies(snapshot);
    return result;
  } catch (error) {
    // Rolled back, so the database is its own copy. Keeping these would fill the
    // disk while a start is retried.
    removeTitleKeyCopy(snapshot);
    throw error;
  }
}

// Offline recovery on the unchanged database. Reverse the newest move only.
// Watches are always updated in place, including during recovery.
export function undoTitleKeys(db) {
  return locked(db, () => {
    const rows = db
      .prepare(
        "SELECT * FROM title_key_log WHERE unresolved IS NULL AND batch=(SELECT batch FROM title_key_log WHERE unresolved IS NULL ORDER BY seq DESC LIMIT 1) ORDER BY seq DESC"
      )
      .all();
    if (!rows.length) return;
    // Undone activity rows must be read again.
    clearActivityMark(db);
    const ops = rows.map((r) => ({ table: r.table_name, rid: r.row_number, before: decode(r.new_values), after: decode(r.old_values) }));
    const write = writer(db);
    withTriggersPaused(db, ops, () => {
      const temporary = randomUUID();
      for (const op of ops) vacate(db, op, op.before, temporary);
      for (const op of ops) write(op, true);
      db.prepare("DELETE FROM title_key_log WHERE batch=? AND unresolved IS NULL").run(rows[0].batch);
    });
  });
}
