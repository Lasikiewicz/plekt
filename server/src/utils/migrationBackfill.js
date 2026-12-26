import { isManagedMovePaused, pausedError } from "./managedProfilePause.js";
import { createHash } from "node:crypto";
import { loadMediaConfig, isAuthoritativeRestoreActive } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { reviewServer } from "./migrationReview.js";
import { planInitialServerPush, runInitialServerPush } from "./initialSyncServerPush.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { POSITION_KEPT, rememberSendOutcome } from "./keptPositions.js";

// A title the server does not have is not an uncertain match: there is nothing to review.
const isAbsent = (item) => ["missing_item", "server_item_missing"].includes(item?.reason);

function destination(config, connectionId, options) {
  const conn = getConnectionConfig(config, connectionId);
  if (!conn || conn.disabled || conn.connectionId !== connectionId) throw new Error("Reconnect the selected server.");
  const target = reviewServer(config, conn, options);
  if (target.reason) throw new Error(target.reason);
  return target;
}

export function transferPreview(target, { plan, scope }) {
  if (scope.length !== 1 || scope[0].connectionId !== target.connectionId) throw new Error("Check the selected libraries and permissions.");
  const writes = plan.writes.map(w => [w.key, w.payload.media, w.payload.watchedAt, w.payload.itemIds]);
  const revision = createHash("sha256").update(JSON.stringify([target.revision, scope, writes])).digest("hex");
  return { revision, label: target.label, libraries: target.libraries, missing: writes.length,
    held: plan.unresolved.filter(item => !isAbsent(item)).length, already: plan.servers[0]?.converged || 0, leftOut: plan.leftOut?.length || 0 };
}

export async function previewBackfill(config, connectionId, isCancelled, { allowLinked = false, deps = {} } = {}) {
  const target = destination(config, connectionId, { allowLinked });
  return transferPreview(target, await planInitialServerPush({ config, provider: target.provider, connectionIds: [connectionId], isCancelled, skipLeftOut: true, deps }));
}

export async function runBackfill({ connectionId, revision, config, logger, isCancelled, allowLinked = false, onProgress = null, deps = {} }) {
  const target = destination(config, connectionId, { allowLinked });
  const lease = () => {
    if (isManagedMovePaused()) throw pausedError();
    if (isAuthoritativeRestoreActive() || !watchedPlayedSyncEnabled()) throw new Error("Watched sync paused.");
  };
  const current = async () => {
    lease();
    if (await isCancelled()) throw new Error("History transfer cancelled.");
    const fresh = await (deps.configRead || loadMediaConfig)();
    if (destination(fresh, connectionId, { allowLinked }).revision !== target.revision) throw new Error("Destination changed. Preview again.");
    return fresh;
  };
  const rows = new Map();
  let leftOut = [];
  let already = 0;
  let planned = 0;
  let done = 0;
  let confirmed = 0;
  await runInitialServerPush({
    config, provider: target.provider, connectionIds: [connectionId], current, lease, isCancelled, skipLeftOut: true, keepPositions: true, deps,
    verifyPlan(result) {
      leftOut = result.plan.leftOut || [];
      if (transferPreview(target, result).revision !== revision) throw new Error("The transfer changed. Preview it again.");
    },
    setItems(items, counts) {
      already = counts.already;
      planned = counts.planned;
      items.forEach(row => rows.set(row.id, row));
    },
    updateItems: outcomes => {
      for (const outcome of outcomes) rememberSendOutcome(connectionId, Object.assign(rows.get(outcome.id), outcome));
      if (!onProgress || outcomes.every(row => row.status === "sending")) return;
      done += outcomes.length;
      confirmed += outcomes.filter(row => row.status === "completed" && !row.detail).length;
      onProgress({ done, total: planned, confirmed });
    },
    backup: deps.backup || (async () => {
      const snapshot = await createWatchHistoryBackup({ reason: "pre-initial-sync", mirrorRemote: false });
      verifyWatchBackup(snapshot.name);
    }),
  });
  const all = [...rows.values()];
  const unsent = all.filter(row => row.status !== "completed");
  const held = unsent.filter(row => !isAbsent(row));
  confirmed = all.filter(row => row.status === "completed" && !row.detail).length;
  const kept = all.filter(row => row.status === "completed" && row.reason === POSITION_KEPT);
  already += rows.size - unsent.length - confirmed - kept.length;
  for (const row of held.slice(0, 20)) logger(`${row.title}: ${row.detail}`);
  if (held.length > 20) logger("Showing the first 20 held items. Review all unmatched titles in Full Sync.");
  for (const row of kept.slice(0, 20)) logger(`${row.title}: ${row.detail}`);
  if (kept.length > 20) logger(`${kept.length - 20} more part-watched titles were not marked.`);
  const ownDates = all.filter(row => row.status === "completed" && row.reason === "date_not_kept").length;
  if (ownDates) logger(`The server set its own watch date on ${ownDates}.`);
  for (const write of leftOut.slice(0, 20)) logger(`${write.payload.media.title}: left out of this server on the Initial sync page, so it was not sent.`);
  if (leftOut.length > 20) logger(`${leftOut.length - 20} more left-out titles were not sent.`);
  logger(`${confirmed} added, ${already} already watched, ${held.length} held${kept.length ? `, ${kept.length} part watched` : ""}.`);
  return { confirmed, already, held: held.length, leftOut: leftOut.length, keptPositions: kept.length };
}
