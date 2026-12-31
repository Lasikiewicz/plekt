import { beginTrackerReplay, endTrackerReplay, setTrackerReplayItems, updateTrackerReplay } from "./direction.js";

// Trakt answered and refused, so nothing was removed. Any other failure may have landed before its answer was lost.
const refused = (error) => error?.code === "TRACKER_IMPORT_ONLY" || (Number(error?.status) >= 400 && Number(error?.status) < 500);

/**
 * Holds Trakt's direction while plays are removed and added back. Items whose remove landed and whose add did not stay on
 * record, so replayRecovery.js puts them back before the direction can change. If the work stops, the whole record stays.
 */
export function openTraktReplay(connection, kind, items) {
  if (!connection.id || !items.length) return { removed() {}, removeFailed() {}, settle() {} };
  const id = beginTrackerReplay("trakt", connection, kind, items);
  const owed = new Set();
  const removed = (batch) => { batch.forEach((item) => owed.add(item)); updateTrackerReplay(id, "removed"); };
  return {
    removed,
    removeFailed(batch, error) { if (!refused(error)) removed(batch); },
    /** `isDone(item)` is true for an item that is back on Trakt, or that Trakt never matched. */
    settle(isDone) {
      const left = [...owed].filter((item) => !isDone(item));
      if (!left.length) return void endTrackerReplay(id);
      setTrackerReplayItems(id, left);
      updateTrackerReplay(id, "removed", { release: true });
    },
  };
}
