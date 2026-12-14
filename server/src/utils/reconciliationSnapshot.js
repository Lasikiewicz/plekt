// The caller must provide the already selected tenant database. Keeping the
// database explicit prevents an implicit fallback to another user's data.

// last_source values that mean the unwatch was made in Plekt itself. Any other
// value (a provider, webhook or unknown source) is not a Plekt unwatch.
export const PLEKT_UNWATCH_SOURCES = Object.freeze(["manual"]);

export function isPlektUnwatchSource(source) {
  return PLEKT_UNWATCH_SOURCES.includes(String(source || "").trim().toLowerCase());
}

/**
 * One bounded read inside a single transaction: exactly one query per table,
 * playstate first so a stale history row can never be preferred over a current
 * unwatch. Nothing is queried per history key.
 */
export function readReconciliationSnapshot(database, { tenantId = "" } = {}) {
  if (!database || typeof database.prepare !== "function" || typeof database.transaction !== "function") {
    throw new TypeError("A tenant database is required");
  }
  const snapshot = database.transaction(() => {
    const playstate = database.prepare("SELECT * FROM playstate").all();
    const history = database.prepare("SELECT * FROM watch_history").all();
    const progress = database.prepare("SELECT * FROM playback_progress").all();
    return { tenantId: String(tenantId || ""), playstate, history, progress, queryCount: 3 };
  });
  return snapshot();
}

function timeOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

// Normalize rows for the identity grouping utility while retaining the source
// row. Callers must scope the supplied snapshot before presenting a plan.
export function reconciliationRecordsFromSnapshot(snapshot) {
  const records = [];
  const tenantId = snapshot.tenantId || "";
  for (const row of snapshot.playstate || []) {
    const lastSource = String(row.last_source || "");
    records.push({ source: "plekt", kind: "playstate", tenantId, state: row.state, updatedAt: timeOf(row.updated_at), lastSource,
      plektUnwatch: row.state === "unwatched" && isPlektUnwatchSource(lastSource), media: row });
  }
  for (const row of snapshot.history || []) {
    const action = String(row.sync_action || "watched").toLowerCase();
    records.push({ source: "plekt", kind: "history", tenantId, state: action === "unwatched" || action === "unplayed" ? "unwatched" : "watched", updatedAt: timeOf(row.watched_at), media: row });
  }
  for (const row of snapshot.progress || []) {
    records.push({ source: "plekt", kind: "progress", tenantId, positionMs: row.position_ms, updatedAt: timeOf(row.updated_at), media: row });
  }
  return records;
}
