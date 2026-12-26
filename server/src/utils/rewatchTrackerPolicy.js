// Tracker rules for rewatch plays (plan/active/show-rewatch, Step 3). Kept
// apart from rewatchCompletion.js so the tracker dispatcher and the pending
// dispatch sweep can use them without importing the sync orchestrator.
//
// Simkl: its adapter declares repeatHistoryWrite unsupported and Simkl's API
// documentation could not confirm that a second play of a watched episode is
// kept, so a rewatch play is never sent to Simkl (Simkl is left unchanged).
import { db } from "../db.js";
import { COMPANION_SOURCE } from "./companion/sources.js";
import { REWATCH_INTENT_MARKER } from "./rewatchState.js";

export const SIMKL_REWATCH_SKIP = "Not sent: Simkl is left unchanged for rewatch plays";
// Decision 21 (rewatchSupersede.js): an older play's media-server delivery was dropped after a rewatch.
export const REWATCH_SUPERSEDED_DETAIL = "Dropped: a later rewatch play replaces this older play on media servers";

const text = (value) => String(value ?? "").trim();
const tagged = `json_valid(media_json) AND json_extract(media_json, '$.${REWATCH_INTENT_MARKER}') IS NOT NULL`;

// Inside the completion transaction: mark every tracker intent the watch
// insert captured as a rewatch play (a data wipe can then fence it) and
// cancel the Simkl copy before anything can send it.
export function tagRewatchTrackerIntents(watchRecordId, runId, now = Date.now()) {
  const id = text(watchRecordId);
  db.prepare(`UPDATE tracker_write_intents SET media_json = json_set(CASE WHEN json_valid(media_json) THEN media_json ELSE '{}' END, '$.${REWATCH_INTENT_MARKER}', ?), updated_at = ?
    WHERE watch_record_id = ?`).run(text(runId), now, id);
  return db.prepare(`UPDATE tracker_write_intents SET status = 'cancelled', settled_at = ?, updated_at = ?, last_error = ?
    WHERE watch_record_id = ? AND provider = 'simkl' AND status = 'pending' AND attempts = 0`).run(now, now, SIMKL_REWATCH_SKIP, id).changes;
}

// A watched send that carries a rewatch play: the marker on the media (set by
// dispatchRewatchPlay, kept in intent media) or a tagged intent for its row.
// Trakt only adds it (never remove-then-add); Simkl never receives it.
export function isRewatchPlay(media = {}) {
  if (text(media[REWATCH_INTENT_MARKER])) return true;
  const id = text(media.watchRecordId);
  return Boolean(id) && Boolean(db.prepare(`SELECT 1 FROM tracker_write_intents WHERE watch_record_id = ? AND ${tagged} LIMIT 1`).get(id));
}
export const isRewatchSimklPlay = isRewatchPlay;

// The marker for a send built from the stored row. Without it the send would replace the
// tagged intent media, and the next retry would no longer know the play is a repeat.
export function rewatchPlayMarker(watchRecordId) {
  const row = db.prepare(`SELECT json_extract(media_json, '$.${REWATCH_INTENT_MARKER}') AS marker FROM tracker_write_intents
    WHERE watch_record_id = ? AND ${tagged} LIMIT 1`).get(text(watchRecordId));
  return row ? { [REWATCH_INTENT_MARKER]: String(row.marker) } : {};
}

// Pending dispatch sweep: a rewatch row whose captured Trakt intent was never
// sent (a crash between commit and the first send) must include Trakt even
// when media servers still need the row, or the play would never reach Trakt.
// An older play whose media-server delivery a rewatch dropped (Decision 21)
// joins too: Trakt keeps every play, so only Trakt still receives it. So does
// every current Plekt Companion watch, which only this sweep ever sends.
export function rewatchUnsentTraktRecordIds() {
  return db.prepare(`SELECT DISTINCT i.watch_record_id AS id FROM tracker_write_intents i
    WHERE i.provider = 'trakt' AND i.action = 'watched' AND i.status = 'pending' AND i.attempts = 0
      AND i.watch_record_id IS NOT NULL
      AND (${tagged.replaceAll("media_json", "i.media_json")}
        OR EXISTS (SELECT 1 FROM watch_history d WHERE d.id = i.watch_record_id AND (d.source = ? OR instr(d.sync_dispatch_telemetry, ?) > 0)))
      AND EXISTS (SELECT 1 FROM watch_history w WHERE w.id = i.watch_record_id)`).all(COMPANION_SOURCE, REWATCH_SUPERSEDED_DETAIL).map((row) => String(row.id));
}
