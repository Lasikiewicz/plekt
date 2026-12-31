// Which watch history rows changed since a remembered point in the live_change_events log.
import { db } from "../db.js";

const selectChangeBoundsStmt = db.prepare("SELECT (SELECT MIN(id) FROM live_change_events) AS first, (SELECT MAX(id) FROM live_change_events) AS last");
const selectChangedIdsStmt = db.prepare(`
  SELECT DISTINCT record_id FROM live_change_events
  WHERE id > ? AND source_table = 'watch_history' LIMIT ?
`);

export function latestHistoryCursor() {
  return Number(selectChangeBoundsStmt.get().last || 0);
}

// Read the bounds and entries together so another connection cannot prune
// entries after the bounds have been checked.
const readHistoryChanges = db.transaction((cursor, limit) => {
  const { first, last } = selectChangeBoundsStmt.get();
  const latest = Number(last || 0);
  const ids = new Set();
  if (latest === cursor) return { cursor, ids };
  if (latest < cursor || Number(first) > cursor + 1) return null;
  const changes = selectChangedIdsStmt.all(cursor, limit + 1);
  if (changes.length > limit) return null;
  for (const { record_id: id } of changes) {
    if (id == null) return null;
    ids.add(id);
  }
  return { cursor: latest, ids };
});

// The changed ids and the new point, or null when the log cannot prove what
// changed: it was pruned past `cursor`, more than `limit` rows changed, or a bulk
// write marked everything as changed.
export function historyChangesSince(cursor, limit) {
  return readHistoryChanges.deferred(cursor, limit);
}
