import crypto from "node:crypto";
import { db } from "../../db.js";
import { withOutboundRequestGuard } from "../outbound.js";

// Whether Plekt may write to a tracker. "Import only" means it reads from the tracker and never sends a watch, rating,
// list change or removal to it. The stored row is the only authority: callers can hold an old copy of the connection.
export const TWO_WAY = "two_way";
export const IMPORT_ONLY = "import_only";
export const IMPORT_ONLY_REASON = "Import only: Plekt does not write to this tracker";
const REPLAY_LEASE_MS = 5 * 60_000;

const selectDirection = db.prepare(`SELECT id, sync_direction, writes_allowed_since, import_only_since, direction_epoch
  FROM tracker_connections WHERE provider=?`);

export const isTrackerDirection = (value) => value === TWO_WAY || value === IMPORT_ONLY;
/** An unknown stored value (a newer version's, or damage) is reported as such and blocks writes. */
export const trackerDirectionOf = (value) => (isTrackerDirection(value) ? value : "unknown");
export const trackerWritesAllowed = (connection) => connection?.syncDirection === TWO_WAY;
export const readTrackerDirection = (provider) => selectDirection.get(String(provider)) || null;

export class TrackerImportOnlyError extends Error {
  constructor(message = IMPORT_ONLY_REASON) {
    super(message);
    this.name = "TrackerImportOnlyError";
    this.code = "TRACKER_IMPORT_ONLY";
  }
}

const busy = () => Object.assign(new Error("Plekt is part way through replacing plays on this tracker. Try again shortly."),
  { code: "TRACKER_DIRECTION_BUSY", status: 409 });

/** Throws unless the stored connection is Two-way and has not changed direction since `connection` was read. */
export function assertTrackerWriteAllowed(provider, connection = {}) {
  const row = readTrackerDirection(provider);
  if (!row) return; // Sign-in and protocol callers with no stored connection.
  if (row.sync_direction !== TWO_WAY) throw new TrackerImportOnlyError();
  if (connection.directionEpoch != null && Number(connection.directionEpoch) !== Number(row.direction_epoch)) {
    throw new TrackerImportOnlyError("Not sent: the tracker's direction changed while this write was waiting");
  }
}

/** Runs a write so the check happens again right before each request leaves, keeping any guard already set. */
export function guardTrackerWrite(provider, connection, work) {
  assertTrackerWriteAllowed(provider, connection);
  return withOutboundRequestGuard(() => { assertTrackerWriteAllowed(provider, connection); return false; }, work, { keepOuter: true });
}

// Work that removes plays and then adds them back holds a row here. While one exists the direction cannot change, in any
// process. A row outlives a crash: replayRecovery.js puts the plays back before the row goes.
export function beginTrackerReplay(provider, connection, kind, items = []) {
  return db.transaction(() => {
    assertTrackerWriteAllowed(provider, connection);
    const id = crypto.randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO tracker_replays (id,provider,connection_id,kind,stage,items_json,lease_until,created_at,updated_at)
      VALUES (?,?,?,?,'started',?,?,?,?)`).run(id, provider, String(connection.id || ""), kind, JSON.stringify(items), now + REPLAY_LEASE_MS, now, now);
    return id;
  }).immediate();
}

export const updateTrackerReplay = (id, stage, { release = false } = {}) => db.prepare("UPDATE tracker_replays SET stage=?,lease_until=?,updated_at=? WHERE id=?")
  .run(stage, release ? 0 : Date.now() + REPLAY_LEASE_MS, Date.now(), id);
export const setTrackerReplayItems = (id, items) => db.prepare("UPDATE tracker_replays SET items_json=?,updated_at=? WHERE id=?")
  .run(JSON.stringify(items), Date.now(), id);
export const endTrackerReplay = (id) => db.prepare("DELETE FROM tracker_replays WHERE id=?").run(id);
export const listTrackerReplays = (provider) => db.prepare("SELECT * FROM tracker_replays WHERE provider=? ORDER BY created_at").all(provider);

/** Takes over a replay whose process stopped. Only one process gets it. */
export const claimStoppedTrackerReplay = (id, now = Date.now()) => db.prepare("UPDATE tracker_replays SET lease_until=?,updated_at=? WHERE id=? AND lease_until<=?")
  .run(now + REPLAY_LEASE_MS, now, id, now).changes === 1;

// Queued work is cancelled, never kept for later: only a newly approved Sync tools run may send it.
function cancelQueuedWrites(provider, now) {
  const intents = db.prepare(`UPDATE tracker_write_intents SET status='cancelled',last_error=?,settled_at=?,updated_at=?
    WHERE provider=? AND status NOT IN ('settled','cancelled','rejected')`).run(IMPORT_ONLY_REASON, now, now, provider).changes;
  const ratings = db.prepare("DELETE FROM personal_rating_sync_queue WHERE provider=?").run(provider).changes;
  const dropped = db.prepare(`UPDATE dropped_title_tracker_state SET write_status='import_only',last_error=NULL,updated_at=?
    WHERE provider=? AND write_status IN ('pending','sending')`).run(now, provider).changes;
  const runs = provider === "simkl" ? db.prepare("SELECT id FROM simkl_full_sync_runs WHERE status IN ('queued','running','waiting_quota')").all().map(({ id }) => id) : [];
  return { intents, ratings, dropped, runs };
}

/**
 * Changes a stored connection's direction. Refused while plays are part way through being replaced. Returns what was
 * cancelled; the caller cancels the listed paced Simkl runs through their own store.
 */
export function changeTrackerDirection(provider, direction, now = Date.now()) {
  if (!isTrackerDirection(direction)) throw Object.assign(new Error("Choose Two-way or Import only"), { code: "TRACKER_DIRECTION_REQUIRED", status: 400 });
  return db.transaction(() => {
    const row = readTrackerDirection(provider);
    if (!row) throw Object.assign(new Error("Tracker is not connected"), { code: "NOT_CONNECTED", status: 409 });
    if (row.sync_direction === direction) return { changed: false, runs: [] };
    if (db.prepare("SELECT 1 FROM tracker_replays WHERE provider=? LIMIT 1").get(provider)) throw busy();
    if (direction === IMPORT_ONLY) {
      db.prepare("UPDATE tracker_connections SET sync_direction=?,import_only_since=?,direction_epoch=direction_epoch+1,updated_at=? WHERE provider=?")
        .run(direction, now, now, provider);
      return { changed: true, ...cancelQueuedWrites(provider, now) };
    }
    db.prepare("UPDATE tracker_connections SET sync_direction=?,writes_allowed_since=?,direction_epoch=direction_epoch+1,updated_at=? WHERE provider=?")
      .run(direction, now, now, provider);
    return { changed: true, runs: [] };
  }).immediate();
}
