import { db, transaction } from "../db.js";

function cleanString(value) {
  return String(value || "").trim();
}

const selectLiveStmt = db.prepare("SELECT * FROM live_tracking_cache ORDER BY updated_at DESC");
const upsertLiveStmt = db.prepare(
  `INSERT INTO live_tracking_cache (session_id, title, source_platform, connection_id, server_id, last_progress, updated_at, completed_at, payload, expire_at)
   VALUES (@session_id, @title, @source_platform, @connection_id, @server_id, @last_progress, @updated_at, @completed_at, @payload, @expire_at)
   ON CONFLICT(session_id) DO UPDATE SET title=excluded.title, source_platform=excluded.source_platform,
     connection_id=excluded.connection_id, server_id=excluded.server_id,
     last_progress=excluded.last_progress, updated_at=excluded.updated_at, completed_at=excluded.completed_at,
     payload=excluded.payload, expire_at=excluded.expire_at`,
);
const markLiveCompleteStmt = db.prepare(
  `INSERT INTO live_tracking_cache (session_id, completed_at, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(session_id) DO UPDATE SET completed_at=excluded.completed_at, updated_at=excluded.updated_at`,
);
const deleteLiveStmt = db.prepare("DELETE FROM live_tracking_cache WHERE session_id = ?");
// Missing timestamps used to compare as zero. Leave malformed, nonempty
// text alone: SQLite sorts it after numeric values, like a failed JS comparison.
const purgeCompletedStmt = db.prepare(`
  DELETE FROM live_tracking_cache
  WHERE completed_at IS NOT NULL AND session_id IS NOT NULL
    AND COALESCE(NULLIF(updated_at, ''), 0) < ?
`);

export async function loadLiveTrackingCache({ includeCompleted = false } = {}) {
  return selectLiveStmt.all()
    .map((row) => ({
      session_id: row.session_id,
      title: row.title || "",
      source_platform: row.source_platform || "",
      connectionId: row.connection_id || "",
      serverId: row.server_id || "",
      last_progress: Number(row.last_progress || 0),
      updated_at: Number(row.updated_at || 0),
      completed_at: row.completed_at ?? null,
      payload_json: row.payload || "{}",
    }))
    .filter((row) => includeCompleted || row.completed_at == null);
}

export async function upsertLiveTrackingCache(rows = []) {
  if (!rows.length) return;
  transaction(() => {
    for (const row of rows) {
      upsertLiveStmt.run({
        session_id: String(row.session_id),
        title: row.title,
        source_platform: row.source_platform,
        connection_id: cleanString(row.connectionId ?? row.connection_id),
        server_id: cleanString(row.serverId ?? row.server_id),
        last_progress: Number(row.last_progress || 0),
        updated_at: Number(row.updated_at || Date.now()),
        completed_at: row.completed_at == null ? null : Number(row.completed_at),
        payload: row.payload_json || "{}",
        expire_at: Date.now() + 24 * 60 * 60 * 1000,
      });
    }
  });
}

export async function markLiveTrackingComplete(sessionId, completedAt = Date.now()) {
  if (!sessionId) return;
  markLiveCompleteStmt.run(String(sessionId), Number(completedAt), Number(completedAt));
}

export async function deleteLiveTrackingCacheRows(sessionIds = []) {
  const ids = sessionIds.map((sessionId) => cleanString(sessionId)).filter(Boolean);
  if (!ids.length) return;
  transaction(() => {
    for (const id of ids) deleteLiveStmt.run(id);
  });
}

export async function purgeCompletedLiveTrackingCache(olderThan = Date.now() - 24 * 60 * 60 * 1000) {
  const cutoff = Number(olderThan);
  if (Number.isNaN(cutoff)) return;
  transaction(() => purgeCompletedStmt.run(cutoff));
}
