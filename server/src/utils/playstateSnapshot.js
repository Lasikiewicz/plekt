// Every playstate row for an Up Next build, read in short pages.
//
// One SELECT of the whole table held the event loop for a quarter of a second
// on a large library. The pages are read with the event loop free in between,
// then the rows the live_change_events triggers named meanwhile are read again,
// so the result is the table as it stood at one moment.

import { db } from "../db.js";
import { batches, runInSlices } from "./eventLoop.js";

const PAGE_ROWS = 500;
const SORT_RUN_ROWS = 1_000;
// Above this many changed rows, reading them one by one is the slower way.
const MAX_CHANGED_ROWS = 5_000;
const MAX_PAGED_ATTEMPTS = 2;

const selectAllStmt = db.prepare("SELECT * FROM playstate ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC");
const selectPageStmt = db.prepare("SELECT rowid AS playstate_rowid, * FROM playstate WHERE rowid > ? ORDER BY rowid LIMIT ?");
const selectRowStmt = db.prepare("SELECT rowid AS playstate_rowid, * FROM playstate WHERE media_key = ?");
const selectChangeBoundsStmt = db.prepare("SELECT (SELECT MIN(id) FROM live_change_events) AS first, (SELECT MAX(id) FROM live_change_events) AS last");
const selectChangedKeysStmt = db.prepare(`
  SELECT DISTINCT media_key FROM live_change_events
  WHERE id > ? AND source_table = 'playstate' LIMIT ?
`);

// The order of selectAllStmt: newest first, then media_key descending.
export function comparePlaystateRows(left, right) {
  return (right.updated_at ?? 0) - (left.updated_at ?? 0)
    || (left.media_key < right.media_key ? 1 : left.media_key > right.media_key ? -1 : 0);
}

// A merge sort that yields, because one sort of a large table is itself a
// noticeable block.
export function* sortSteps(rows, compare, runRows = SORT_RUN_ROWS) {
  let runs = [];
  for (const run of batches(rows, runRows)) {
    runs.push(run.sort(compare));
    yield;
  }
  while (runs.length > 1) {
    const merged = [];
    for (let index = 0; index < runs.length; index += 2) {
      const [left, right = []] = [runs[index], runs[index + 1]];
      const run = [];
      let a = 0;
      let b = 0;
      while (a < left.length || b < right.length) {
        const takeLeft = b >= right.length || (a < left.length && compare(left[a], right[b]) <= 0);
        if (run.push(takeLeft ? left[a++] : right[b++]) % 1_000 === 0) yield;
      }
      merged.push(run);
    }
    runs = merged;
  }
  return runs[0] || [];
}

// Applies the writes made while the pages were read, without yielding. Returns
// null when the change log cannot prove what changed.
function applyChanges(rows, cursor) {
  const { first, last } = selectChangeBoundsStmt.get();
  const latest = Number(last || 0);
  if (latest === cursor) return rows;
  if (latest < cursor || Number(first) > cursor + 1) return null;
  const changes = selectChangedKeysStmt.all(cursor, MAX_CHANGED_ROWS + 1);
  if (changes.length > MAX_CHANGED_ROWS || changes.some((change) => change.media_key == null)) return null;
  if (!changes.length) return rows;
  const keys = new Set(changes.map((change) => change.media_key));
  const current = [...keys].map((key) => selectRowStmt.get(key)).filter(Boolean);
  // A re-keyed row is logged under its new key only, so the copy read under its
  // old key is found by rowid.
  const rowids = new Set(current.map((row) => row.playstate_rowid));
  return rows.filter((row) => !keys.has(row.media_key) && !rowids.has(row.playstate_rowid)).concat(current);
}

export function* playstateSnapshotSteps() {
  const schemaVersion = () => db.pragma("schema_version", { simple: true });
  const startedAtSchema = schemaVersion();
  const cursor = Number(selectChangeBoundsStmt.get().last || 0);
  const rows = [];
  for (let after = 0; ;) {
    const page = selectPageStmt.all(after, PAGE_ROWS);
    if (!page.length) break;
    after = page.at(-1).playstate_rowid;
    for (const row of page) rows.push(row);
    yield;
    // VACUUM renumbers rowids (and moves the schema version), so pages read
    // either side of one cannot be joined.
    if (schemaVersion() !== startedAtSchema) return null;
  }
  const current = applyChanges(rows, cursor);
  return current && (yield* sortSteps(current, comparePlaystateRows));
}

export async function loadPlaystateSnapshot() {
  for (let attempt = 0; attempt < MAX_PAGED_ATTEMPTS; attempt += 1) {
    const rows = await runInSlices(playstateSnapshotSteps());
    if (rows) return rows;
  }
  return selectAllStmt.all();
}
