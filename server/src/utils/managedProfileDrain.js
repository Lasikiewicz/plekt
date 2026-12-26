// Sends what waited during a managed-user move, before scheduled sync does anything else for that user.
import { db } from "../db.js";
import { updatePlaybackProgressTelemetry } from "./dataRepo.js";
import { buildProgressTelemetry, recordSyncHistory } from "./syncHistoryTelemetry.js";
import { syncPendingManualDispatches } from "./syncDispatchQueue.js";
import { syncMediaProgress } from "./syncOrchestrator.js";
import { WAITING_DETAIL, finishManagedMoveDrain, isManagedMoveDraining } from "./managedProfilePause.js";

const DRAIN_BUDGET_MS = 90_000;
const like = `%${WAITING_DETAIL}%`;
const waitingPositions = db.prepare("SELECT * FROM playback_progress WHERE sync_dispatch_telemetry LIKE ? OR sync_dispatch_json LIKE ? ORDER BY updated_at");
const positionNow = db.prepare("SELECT updated_at FROM playback_progress WHERE media_key=?");

const progressMedia = (row) => ({
  title: row.title, type: row.media_type, source: row.source, isValid: true,
  sourceConnectionId: row.source_connection_id || "", sourceServerId: row.source_server_id || "",
  ids: { imdb: row.imdb_id || undefined, tmdb: row.tmdb_id || undefined, tvdb: row.tvdb_id || undefined },
  season: row.season ?? undefined, episode: row.episode ?? undefined,
  positionMs: Number(row.position_ms || 0), durationMs: row.duration_ms == null ? undefined : Number(row.duration_ms),
  progress: Number(row.progress || 0), updatedAt: Number(row.updated_at || 0),
});

// True once nothing is waiting. False means the time ran out, and the next scheduled sync carries on first.
export async function drainManagedMove(config, loopStore, logger = console.log, { sweep = syncPendingManualDispatches, sendProgress = syncMediaProgress } = {}) {
  if (!isManagedMoveDraining()) return true;
  const startedAt = Date.now();
  // Failed sends move to the ordinary retry times, so the sweep always reaches zero.
  while (await sweep(config, loopStore, logger) > 0) {
    if (Date.now() - startedAt > DRAIN_BUDGET_MS) return false;
  }
  for (const row of waitingPositions.all(like, like)) {
    if (!isManagedMoveDraining() || Date.now() - startedAt > DRAIN_BUDGET_MS) return false;
    if (Number(positionNow.get(row.media_key)?.updated_at) !== Number(row.updated_at)) continue;
    const media = progressMedia(row);
    const summary = await sendProgress(media, config, loopStore)
      .catch((error) => ({ status: "error", skipped: false, details: `Resume propagation failed: ${error.message}`, targetStates: [] }));
    // A newer position saved meanwhile has its own result.
    if (Number(positionNow.get(row.media_key)?.updated_at) !== Number(row.updated_at)) continue;
    await updatePlaybackProgressTelemetry(row, buildProgressTelemetry(media, summary));
    await recordSyncHistory(media, summary, "progress").catch(() => null);
  }
  finishManagedMoveDrain();
  logger("Scheduled Sync: sent the changes that waited while a Plex user was moved.");
  return true;
}
