// Show rewatch Decision 21 (plan/active/show-rewatch, Step 3). Once a rewatch
// play completes an episode, an older play of that episode that is still
// queued for a media server would land after it and leave the server showing
// the older date. Inside the completion transaction this drops those queued
// media-server deliveries: the older row keeps its watch date and stays in
// Plekt history; only its dispatch telemetry records the drop and the reason.
// Already delivered targets are kept as they are (nothing is recalled), and
// trackers are untouched: Trakt keeps every play, so the older play still
// goes there (rewatchUnsentTraktRecordIds lets the sweep send only Trakt).
import { bumpDataVersion, db } from "../db.js";
import { listMediaConnections } from "./mediaConnectionRepo.js";
import { rewatchEpisodesFor } from "./rewatchShield.js";
import { REWATCH_SUPERSEDED_DETAIL } from "./rewatchTrackerPolicy.js";
import { parseDispatchTelemetry, serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";

const SERVER_TARGETS = ["plex", "emby", "jellyfin", "silo"];
const SYNCED = new Set(["success", "fulfilled", "loop", "skipped"]);
const text = (value) => String(value ?? "").trim();
const timeMs = (value) => {
  const parsed = Date.parse(text(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const olderPlaysStmt = db.prepare(`SELECT * FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ?
  AND sync_action = 'watched' AND id <> ?`);
const writeTelemetryStmt = db.prepare("UPDATE watch_history SET sync_dispatch_telemetry = ?, sync_dispatch_json = ?, updated_at = ? WHERE id = ?");

const rowMedia = (row) => ({
  type: "episode", title: row.title, showTitle: row.show_title, season: row.season, episode: row.episode,
  ids: { imdb: row.imdb_id || undefined, tmdb: row.tmdb_id || undefined, tvdb: row.tvdb_id || undefined },
});

function droppedTelemetry(row, connectionsByTarget) {
  const parsed = parseDispatchTelemetry(row);
  if (parsed.settled || parsed.forceSyncResolved) return null;
  const drop = (entry) => ({ ...entry, status: "skipped", detail: REWATCH_SUPERSEDED_DETAIL });
  let changed = parsed.status === "pending";
  const targets = parsed.targets.map((entry) => {
    if (!SERVER_TARGETS.includes(entry.target) || entry.kind !== "watched" || SYNCED.has(entry.status)) return entry;
    changed = true;
    return drop(entry);
  });
  for (const target of SERVER_TARGETS) {
    const own = targets.filter((entry) => entry.target === target && entry.kind === "watched");
    if (!own.some((entry) => entry.connectionId)) {
      // No per-connection lines: one unscoped line covers every connection.
      if (!own.length) { targets.push(drop({ target, connectionId: "", serverId: "", serverName: "", kind: "watched" })); changed = true; }
      continue;
    }
    // Per-connection lines hide the unscoped fallback, so cover each other connection too.
    for (const connectionId of connectionsByTarget[target]) {
      if (own.some((entry) => entry.connectionId === connectionId)) continue;
      targets.push(drop({ target, connectionId, serverId: "", serverName: "", kind: "watched" }));
      changed = true;
    }
  }
  if (!changed) return null;
  const delivered = targets.some((entry) => ["success", "fulfilled"].includes(entry.status));
  return serializeDispatchTelemetry({
    ...parsed, targets, retry: null,
    status: delivered ? "partial" : "skipped",
    details: `${REWATCH_SUPERSEDED_DETAIL}. Plekt history keeps this play.`,
  });
}

const connectionsByTarget = () => Object.fromEntries(SERVER_TARGETS.map((target) => [target, listMediaConnections({ provider: target }).map((conn) => text(conn.id)).filter(Boolean)]));

// A Plekt Companion play older than one Plekt already holds: the servers keep the later date, trackers still get the play.
export function dropServerDispatches(watchId, now = Date.now()) {
  const row = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(text(watchId));
  const telemetry = row && droppedTelemetry(row, connectionsByTarget());
  if (telemetry) writeTelemetryStmt.run(telemetry.text, telemetry.json, now, row.id);
  return Boolean(telemetry);
}

// Call inside the completion transaction, after the episode is completed.
// Returns the ids whose queued media-server delivery was dropped.
export function dropOlderServerDispatches({ runId, episodeKey, watchId, watchedAt, season, episode, now = Date.now() }) {
  const rewatchAt = timeMs(watchedAt);
  if (!rewatchAt || season == null || episode == null) return [];
  const candidates = olderPlaysStmt.all(Number(season), Number(episode), text(watchId)).filter((row) => {
    const at = timeMs(row.watched_at);
    return at > 0 && at < rewatchAt
      && rewatchEpisodesFor(rowMedia(row)).some((match) => match.run_id === runId && match.episode_key === episodeKey);
  });
  if (!candidates.length) return [];
  const connections = connectionsByTarget();
  const dropped = [];
  for (const row of candidates) {
    const telemetry = droppedTelemetry(row, connections);
    if (!telemetry) continue;
    writeTelemetryStmt.run(telemetry.text, telemetry.json, now, row.id);
    dropped.push(String(row.id));
  }
  if (dropped.length) bumpDataVersion("rewatch-superseded-dispatch");
  return dropped;
}
