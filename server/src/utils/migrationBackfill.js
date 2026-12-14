import { createHash } from "node:crypto";
import { loadMediaConfig, isAuthoritativeRestoreActive } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { reviewServer } from "./migrationReview.js";
import { planInitialServerPush, runInitialServerPush } from "./initialSyncServerPush.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";

function destination(config, connectionId) {
  const conn = getConnectionConfig(config, connectionId);
  if (!conn || conn.disabled || conn.connectionId !== connectionId) throw new Error("Reconnect the selected server.");
  const target = reviewServer(config, conn);
  if (target.reason) throw new Error(target.reason);
  return target;
}

export function transferPreview(target, { plan, scope }) {
  if (scope.length !== 1 || scope[0].connectionId !== target.connectionId) throw new Error("Check the selected libraries and permissions.");
  const writes = plan.writes.map(w => [w.key, w.payload.media, w.payload.watchedAt, w.payload.itemIds]);
  const revision = createHash("sha256").update(JSON.stringify([target.revision, scope, writes])).digest("hex");
  return { revision, label: target.label, libraries: target.libraries, missing: writes.length,
    held: plan.unresolved.length, already: plan.servers[0]?.converged || 0 };
}

export async function previewBackfill(config, connectionId, isCancelled) {
  const target = destination(config, connectionId);
  return transferPreview(target, await planInitialServerPush({ config, provider: target.provider, connectionIds: [connectionId], isCancelled }));
}

export async function runBackfill({ connectionId, revision, config, logger, isCancelled }) {
  const target = destination(config, connectionId);
  const lease = () => {
    if (isAuthoritativeRestoreActive() || !watchedPlayedSyncEnabled()) throw new Error("Watched sync paused.");
  };
  const current = async () => {
    lease();
    if (await isCancelled()) throw new Error("History transfer cancelled.");
    const fresh = await loadMediaConfig();
    if (destination(fresh, connectionId).revision !== target.revision) throw new Error("Destination changed. Preview again.");
    return fresh;
  };
  const rows = new Map();
  let already = 0;
  await runInitialServerPush({
    config, provider: target.provider, connectionIds: [connectionId], current, lease, isCancelled,
    verifyPlan(result) {
      if (transferPreview(target, result).revision !== revision) throw new Error("The transfer changed. Preview it again.");
    },
    setItems(items, counts) {
      already = counts.already;
      items.forEach(row => rows.set(row.id, row));
    },
    updateItems: outcomes => outcomes.forEach(row => Object.assign(rows.get(row.id), row)),
    backup: async () => {
      const snapshot = await createWatchHistoryBackup({ reason: "pre-initial-sync", mirrorRemote: false });
      verifyWatchBackup(snapshot.name);
    },
  });
  const all = [...rows.values()];
  const held = all.filter(row => row.status !== "completed");
  const confirmed = all.filter(row => row.status === "completed" && !row.detail).length;
  already += rows.size - held.length - confirmed;
  for (const row of held.slice(0, 20)) logger(`${row.title} — ${row.detail}`);
  if (held.length > 20) logger("Showing the first 20 held items. Review all unmatched titles in Full Sync.");
  logger(`${confirmed} added, ${already} already watched, ${held.length} held.`);
  return { confirmed, already, held: held.length };
}
