import { normalizeWatchProvenance } from "./watchProvenance.js";

// Decides what may happen to a repeat watch of a film or episode. Repeats within
// ten minutes were already folded into one viewing, so a repeat that gets here
// is a separate date: a real rewatch unless something says otherwise.
//   protected - part of a tracked rewatch, added, approved or kept by hand, or played
//   removable - only a "watched" flag from a media app, with no playback
//   review    - no evidence either way; only the user can decide
// The oldest watch of an item never gets here. It is always kept, even when it is
// itself only a flag, because it can stand for a play from before Plekt.

// Rows written before the played_flag marker carry one of these notes instead.
const FLAG_NOTE = /^(?:The source reported a manual played flag without playback evidence|Plex reported a watched library flag without|Silo reported a manual watched flag without playback evidence)/;
const HAND_PATHS = new Set(["manual", "manual_watch_review", "manual_progress_resolve"]);
const PLAYBACK_EVENT = /scrobble|playback[._ ]?(?:stop|complete)/i;

// Settings row holding the ids of repeats the user marked "Keep this". Watch ids
// survive a restore, so full backups carry the choice with the settings.
const KEPT_SETTING = "keptRepeatWatches";

function classifyRow(row, { rewatchIds, editedIds, keptIds }) {
  const provenance = normalizeWatchProvenance(row.watch_provenance) || {};
  if (rewatchIds.has(row.id) || keptIds.has(row.id)) return "protected";
  // Plex logs a play for a moved managed user, never a bare watched mark.
  if (row.source === "managed_profile_import") return "protected";
  if (String(row.source || "").toLowerCase() === "manual" || HAND_PATHS.has(provenance.ingest_path)) return "protected";
  const played = provenance.ingest_path === "live_session" || Boolean(provenance.session_id) || Number(provenance.percent_complete) > 0;
  if (played) return "protected";
  if (provenance.played_flag === true || FLAG_NOTE.test(provenance.note || "")) return editedIds.has(row.id) ? "review" : "removable";
  return PLAYBACK_EVENT.test(provenance.event || "") ? "protected" : "review";
}

// `rows` is one viewing: the watch the user sees plus the echoes hidden behind
// it. They are removed together, so the strongest evidence decides for all.
export function classifyRepeatWatch(rows, evidence) {
  const kinds = rows.map((row) => classifyRow(row, evidence));
  if (!kinds.length || kinds.includes("protected")) return "protected";
  return kinds.every((kind) => kind === "removable") ? "removable" : "review";
}

function loadKeptIds(database) {
  const row = database.prepare("SELECT data FROM settings WHERE id = ?").get(KEPT_SETTING);
  return new Set(row ? JSON.parse(row.data).ids : []);
}

export function setRepeatWatchKept(database, ids, keep) {
  const kept = loadKeptIds(database);
  for (const id of ids) {
    if (keep) kept.add(id);
    else kept.delete(id);
  }
  database.prepare(`INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`).run(KEPT_SETTING, JSON.stringify({ ids: [...kept] }), Date.now());
}

export function loadRepeatWatchEvidence(database) {
  const ids = (sql) => new Set(database.prepare(sql).all().map((row) => String(row.id)));
  return {
    keptIds: loadKeptIds(database),
    rewatchIds: ids("SELECT watch_ref AS id FROM rewatch_episodes WHERE watch_ref IS NOT NULL"),
    editedIds: ids("SELECT DISTINCT watch_record_id AS id FROM watch_audit_events WHERE event_type = 'history_record_updated' AND watch_record_id IS NOT NULL"),
  };
}
