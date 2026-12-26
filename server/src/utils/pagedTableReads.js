// Whole-table reads in short pages with the event loop free in between. One
// SELECT of a large history held up every request for up to a second.
import { db } from "../db.js";
import { createLoopPause } from "./eventLoop.js";

const PAGE_ROWS = 500;

// Every row of a table, in the order `SELECT * FROM table` gives.
export async function readTableInPages(table) {
  const page = db.prepare(`SELECT rowid AS paged_rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`);
  const pause = createLoopPause();
  const rows = [];
  for (let after = 0; ;) {
    const found = page.all(after);
    if (!found.length) return rows;
    after = found.at(-1).paged_rowid;
    for (const { paged_rowid: _rowid, ...row } of found) rows.push(row);
    await pause();
  }
}

// Watched plays, oldest first (ORDER BY watched_at ASC, id ASC). Rows without a date come first, as SQLite sorts them.
export async function readWatchedPlaysInPages() {
  const watched = "(sync_action IS NULL OR sync_action NOT IN ('unwatched', 'unplayed'))";
  const rows = db.prepare(`SELECT * FROM watch_history WHERE watched_at IS NULL AND ${watched} ORDER BY id ASC`).all();
  const page = db.prepare(`SELECT * FROM watch_history WHERE (watched_at, id) > (?, ?) AND ${watched}
    ORDER BY watched_at ASC, id ASC LIMIT ${PAGE_ROWS}`);
  const pause = createLoopPause();
  for (let last = { watched_at: "", id: "" }; ;) {
    const found = page.all(last.watched_at, last.id);
    if (!found.length) return rows;
    last = found.at(-1);
    rows.push(...found);
    await pause();
  }
}
