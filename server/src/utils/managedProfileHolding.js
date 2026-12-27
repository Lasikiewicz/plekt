// The holding area for a Plex managed user's plays, kept in the receiving Plekt user's own database and never in watch
// history. Every function works on the active user context and hides rows that belong to an earlier user of the folder.
import crypto from "node:crypto";
import { db } from "../db.js";
import { yieldToEventLoop } from "./eventLoop.js";
import { reconcileManagedImportLedger } from "./managedImportLedger.js";
import { clearManagedMovePause } from "./managedProfilePause.js";
import { userAccountId } from "./tenancy.js";
import { getActiveUserName } from "./userContext.js";

export const HOLDING_DAYS = 90;
const HOLDING_MS = HOLDING_DAYS * 24 * 60 * 60 * 1000;
const CLEAR_BATCH = 200;
const LOG_PAGES = 150;
// Plays that are only waiting to be removed: of a replaced or unfinished read, or of a move that is gone.
const LEFT_OVER = "NOT EXISTS (SELECT 1 FROM managed_profile_moves m WHERE m.id=move_id AND read_id IN (m.complete_read_id, m.reading_id))";
const COUNT_COLUMNS = ["total", "matched", "deleted", "changed", "no_ids", "other"];

// Reads run only in the process that serves the UI, so a "reading" row it does not know about was cut off.
const activeReads = new Set();

const ownerId = () => userAccountId(getActiveUserName());

function publicMove(row) {
  if (!row) return null;
  const interrupted = row.status === "reading" && !activeReads.has(row.reading_id);
  return {
    id: row.id,
    serverId: row.server_id,
    accountId: row.account_id,
    profileTitle: row.profile_title,
    status: interrupted ? "interrupted" : row.status,
    error: row.error,
    lastCompleteReadAt: row.last_complete_read_at,
    hasCompleteRead: Boolean(row.complete_read_id),
    counts: JSON.parse(row.counts_json || "{}"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.created_at + HOLDING_MS,
  };
}

const liveMoves = (now) => {
  const owner = ownerId();
  return owner ? db.prepare("SELECT * FROM managed_profile_moves WHERE owner_user_id=? AND created_at>? ORDER BY updated_at DESC").all(owner, now - HOLDING_MS) : [];
};

export const listHeldMoves = (now = Date.now()) => liveMoves(now).map(publicMove);

const heldMove = (moveId, now = Date.now()) => liveMoves(now).find((row) => row.id === moveId) || null;

// Only the last complete read is ever returned.
export function heldPlays(moveId, { newestFirst = false, limit = 250, offset = 0 } = {}) {
  const move = heldMove(moveId);
  if (!move?.complete_read_id) return [];
  return db.prepare(`SELECT history_key, rating_key, media_type, title, show_title, season, episode, release_date, viewed_at, match_state, imdb_id, tmdb_id, tvdb_id
    FROM managed_profile_plays WHERE move_id=? AND read_id=? ORDER BY viewed_at ${newestFirst ? "DESC" : "ASC"}, history_key LIMIT ? OFFSET ?`)
    .all(move.id, move.complete_read_id, limit, offset);
}

// What the importer needs: the last complete read, and whose plays it holds.
export function heldMoveForImport(moveId) {
  const row = heldMove(moveId);
  return row?.complete_read_id ? { id: row.id, serverId: row.server_id, accountId: row.account_id, readId: row.complete_read_id } : null;
}

export function beginHeldRead({ serverId, accountId, profileTitle }, now = Date.now()) {
  const owner = ownerId();
  if (!owner) throw new Error("This Plekt user no longer exists.");
  // Their plays, and any others left over, can be a whole large history. Nothing returns them any more; this read clears them when it ends.
  db.transaction(() => dropOldMoves(now))();
  const running = liveMoves(now).some((row) => row.status === "reading" && activeReads.has(row.reading_id));
  if (running) return null;
  const readId = crypto.randomUUID();
  db.prepare(`INSERT INTO managed_profile_moves(id,owner_user_id,server_id,account_id,profile_title,status,reading_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'reading',?,?,?)
    ON CONFLICT(owner_user_id,server_id,account_id) DO UPDATE SET profile_title=excluded.profile_title,status='reading',reading_id=excluded.reading_id,error='',updated_at=excluded.updated_at`)
    .run(crypto.randomUUID(), owner, serverId, accountId, profileTitle, readId, now, now);
  const { id } = db.prepare("SELECT id FROM managed_profile_moves WHERE reading_id=?").get(readId);
  activeReads.add(readId);
  return { moveId: id, readId };
}

// A wipe, restore, removal or newer read takes the row away from this read; nothing more may be saved then.
export function heldReadIsCurrent({ moveId, readId }) {
  return Boolean(db.prepare("SELECT 1 FROM managed_profile_moves WHERE id=? AND owner_user_id=? AND status='reading' AND reading_id=?").get(moveId, ownerId(), readId));
}

// SQLite copies its log into the database file inside the commit that fills it: 1,000 pages by default, which held up the
// whole server for half a second on a slow disk. The commits of a long read copy less at a time, more often.
function withShortCommits(work) {
  const usual = db.pragma("wal_autocheckpoint", { simple: true });
  db.pragma(`wal_autocheckpoint = ${LOG_PAGES}`);
  try { return work(); } finally { db.pragma(`wal_autocheckpoint = ${usual}`); }
}

export function saveHeldBatch(read, plays) {
  return withShortCommits(db.transaction(() => {
    if (!heldReadIsCurrent(read)) return false;
    const insert = db.prepare(`INSERT INTO managed_profile_plays(move_id,read_id,history_key,rating_key,media_type,title,show_title,season,episode,release_date,viewed_at,match_state,imdb_id,tmdb_id,tvdb_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const play of plays) {
      insert.run(read.moveId, read.readId, play.historyKey, play.ratingKey, play.type, play.title, play.showTitle, play.season, play.episode, play.releaseDate, play.viewedAt,
        play.match, play.ids.imdb || "", play.ids.tmdb || "", play.ids.tvdb || "");
    }
    return true;
  }));
}

// The new read replaces the old one in a single step, and only once all of it is stored.
export function completeHeldRead(read, counts, now = Date.now()) {
  const safeCounts = Object.fromEntries(COUNT_COLUMNS.map((name) => [name, Number(counts[name]) || 0]));
  return db.transaction(() => {
    if (!heldReadIsCurrent(read)) return false;
    db.prepare("UPDATE managed_profile_moves SET status='ready',complete_read_id=reading_id,reading_id='',error='',counts_json=?,last_complete_read_at=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(safeCounts), now, now, read.moveId);
    return true;
  })();
}

export function failHeldRead(read, message, now = Date.now()) {
  db.prepare("UPDATE managed_profile_moves SET status='failed',reading_id='',error=?,updated_at=? WHERE id=? AND owner_user_id=? AND reading_id=?")
    .run(message, now, read.moveId, ownerId(), read.readId);
}

export const finishHeldRead = ({ readId }) => activeReads.delete(readId);

// Removes left-over plays in small batches. `asUser` runs every step as the user they belong to, also after a rename. Each
// batch checks again that no read points at its rows, and takes them in key order, which keeps it on few pages.
export async function clearSupersededPlays(asUser = (work) => work()) {
  const next = db.prepare(`SELECT move_id, read_id FROM (SELECT DISTINCT move_id, read_id FROM managed_profile_plays) WHERE ${LEFT_OVER} LIMIT 1`);
  const remove = db.prepare(`DELETE FROM managed_profile_plays WHERE rowid IN (SELECT rowid FROM managed_profile_plays
    WHERE move_id=? AND read_id=? AND ${LEFT_OVER} ORDER BY history_key LIMIT ${CLEAR_BATCH})`);
  for (;;) {
    const left = asUser(() => next.get());
    if (!left) return;
    while (asUser(() => withShortCommits(() => remove.run(left.move_id, left.read_id).changes)) === CLEAR_BATCH) await yieldToEventLoop();
    await yieldToEventLoop();
  }
}

// Moves past 90 days and moves left by an earlier user of this folder. Without its move, nothing returns a play again.
function dropOldMoves(now) {
  const owner = ownerId();
  let removed = db.prepare("DELETE FROM managed_profile_moves WHERE created_at<=? AND id NOT IN (SELECT move_id FROM managed_profile_pause)").run(now - HOLDING_MS).changes;
  // With no known owner (an unreadable user list) nothing can be called somebody else's.
  if (owner) removed += db.prepare("DELETE FROM managed_profile_moves WHERE owner_user_id<>?").run(owner).changes;
  db.prepare("DELETE FROM managed_profile_runs WHERE move_id NOT IN (SELECT id FROM managed_profile_moves)").run();
  db.prepare("DELETE FROM managed_profile_accounts WHERE move_id NOT IN (SELECT id FROM managed_profile_moves)").run();
  return removed;
}

// Old moves and every left-over play in one step, for the daily maintenance.
export function pruneHeldMoves(now = Date.now()) {
  return db.transaction(() => {
    const removed = dropOldMoves(now);
    db.prepare(`DELETE FROM managed_profile_plays WHERE ${LEFT_OVER}`).run();
    return removed;
  })();
}

export function clearHeldMoves() {
  db.transaction(() => {
    db.prepare("DELETE FROM managed_profile_plays").run();
    db.prepare("DELETE FROM managed_profile_moves").run();
    db.prepare("DELETE FROM managed_profile_runs").run();
    db.prepare("DELETE FROM managed_profile_imported").run();
    db.prepare("DELETE FROM managed_profile_accounts").run();
    db.prepare("DELETE FROM managed_profile_sends").run();
    clearManagedMovePause();
  })();
}

// After a restore no read can carry on, including one that was running here when the restore started.
export function interruptHeldMovesAfterRestore() {
  db.transaction(() => {
    db.prepare("UPDATE managed_profile_moves SET status='interrupted',reading_id=''").run();
    db.prepare("DELETE FROM managed_profile_runs").run();
    db.prepare("DELETE FROM managed_profile_accounts").run();
    db.prepare("DELETE FROM managed_profile_sends").run();
    clearManagedMovePause();
    reconcileManagedImportLedger(db);
  })();
}

export function managedProfileBackupCollections(rawCollection) {
  const moves = rawCollection("managed_profile_moves", "id", ["owner_user_id", "server_id", "account_id", "profile_title", "status", "reading_id", "complete_read_id", "counts_json", "error", "last_complete_read_at", "created_at", "updated_at"]);
  const playColumns = ["move_id", "read_id", "history_key", "rating_key", "media_type", "title", "show_title", "season", "episode", "release_date", "viewed_at", "match_state", "imdb_id", "tmdb_id", "tvdb_id"];
  const table = (name, keyColumns, columns) => ({
    table: name, key: "rowid", numericKey: true,
    rowToData: ({ rowid, ...row }) => row,
    insert: db.prepare(`INSERT OR REPLACE INTO ${name}(${[...keyColumns, ...columns].join(",")}) VALUES(${[...keyColumns, ...columns].map((column) => `@${column}`).join(",")})`),
    dataToRow: (_id, data) => Object.fromEntries([...keyColumns, ...columns].map((column) => [column, data[column] ?? null])),
  });
  return {
    managedProfileImported: table("managed_profile_imported", ["server_id", "account_id", "history_key"], ["outcome", "watch_record_id", "imported_at"]),
    managedProfileConnections: table("managed_profile_connections", ["connection_id"], ["move_id", "started_at", "ended_at"]),
    managedProfileMoves: { ...moves, dataToRow: (id, data) => moves.dataToRow(id, { ...data, status: "interrupted", reading_id: "" }) },
    managedProfilePlays: {
      table: "managed_profile_plays", key: "rowid", numericKey: true,
      // Only the last complete read. A restore drops a read that was still running.
      rowFilter: "EXISTS (SELECT 1 FROM managed_profile_moves m WHERE m.id=move_id AND m.complete_read_id=read_id)",
      rowToData: ({ rowid, ...row }) => row,
      insert: db.prepare(`INSERT OR REPLACE INTO managed_profile_plays(${playColumns.join(",")}) VALUES(${playColumns.map((name) => `@${name}`).join(",")})`),
      dataToRow: (_id, data) => Object.fromEntries(playColumns.map((name) => [name, data[name] ?? (["season", "episode", "viewed_at"].includes(name) ? null : "")])),
    },
  };
}
