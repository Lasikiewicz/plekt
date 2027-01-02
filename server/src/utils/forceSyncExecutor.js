import { deleteWatchRecordById, getCachedHistory, insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } from "./dataRepo.js";
import { getDataVersion } from "../db.js";
import { markPlexPlayed, markPlexUnplayed } from "./plexClient.js";
import { markEmbyPlayed, markEmbyUnplayed } from "./embyClient.js";
import { markJellyfinPlayed, markJellyfinUnplayed } from "./jellyfinClient.js";
import { markSiloPlayed, markSiloUnplayed } from "./siloWriteback.js";
import { recordOutboundPlayedMarks, recordOutboundUnplayedMarks } from "./syncOrchestrator.js";
import { isRestoredOnly } from "./lostWatchHolds.js";
import { createLoopStore } from "./loopStore.js";
import { changedIdentities, identityIndex, onWriteTargets, plannedWatchState, withSavedStateTitles } from "./plannedItemState.js";
import { IDENTITY_REASON, withheld } from "./withheldItems.js";
import { collectServerFingerprintCounts, collectServerWatchedItems, planStaleness } from "./forceSyncPlanner.js";
import { finishSyncPlan, getSyncPlanFull, setSyncPlanSnapshot, setSyncPlanStatus } from "./syncPlans.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";
import { runWithConcurrency } from "./concurrency.js";
import { leftOutActionReason } from "./leftOutTitles.js";
import { rewatchActionBlocked } from "./rewatchShield.js";

const played = { plex: markPlexPlayed, emby: markEmbyPlayed, jellyfin: markJellyfinPlayed };
const unplayed = { plex: markPlexUnplayed, emby: markEmbyUnplayed, jellyfin: markJellyfinUnplayed };

// Each plan action targets a distinct media key (see forceSyncPlanner.js),
// so actions carry no ordering dependency on one another and are safe to run
// concurrently. The outbound governor already caps actual concurrent
// requests per target host, so this only shortens wall-clock time for a
// large plan - it does not send more simultaneous requests to any one
// server than the governor's profile already allows.
const FORCE_SYNC_CONCURRENCY = 6;

function targetDisplayName(target, serverName = "") {
  const labels = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };
  const base = labels[target] || target;
  return serverName ? `${base} (${serverName})` : base;
}

function finishResult(result) {
  result.success = !result.error && result.failedActions === 0 && result.missingActions === 0;
  result.status = result.success ? "completed" : result.completedActions > 0 ? "partial" : "failed";
  const missing = Object.entries(result.missingItems.reduce((counts, item) => {
    const key = targetDisplayName(item.target, item.serverName);
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {})).map(([label, count]) => `${count} not found on ${label}`);
  result.message = `${result.success ? "Applied" : result.completedActions > 0 ? "Partially applied" : "Not applied"}: ${result.completedActions} of ${result.plannedActions} actions applied${missing.length ? `; ${missing.join("; ")}` : ""}${result.failedActions ? `; ${result.failedActions} failed` : ""}.`;
  if (result.missingItems.length) result.message += ` Missing titles: ${result.missingItems.map((item) => `${item.title} (${targetDisplayName(item.target, item.serverName)})`).join(", ")}.`;
  if (result.error) result.message += ` ${result.error}`;
  return result;
}

function resolveActionConfig(action, config) {
  if (action.connectionId) {
    const conn = getConnectionConfig(config, action.connectionId);
    if (conn) return conn;
  }
  return config?.[action.target];
}

function actionMarkerTarget(action) {
  if (action.connectionId) {
    return {
      provider: action.target,
      connectionId: action.connectionId,
      serverId: action.serverId || "",
      serverName: action.serverName || "",
    };
  }
  return action.target;
}

function ensureConnectionBucket(result, action) {
  if (!action.target) return null;
  const key = action.connectionId || action.target;
  if (!result.byConnection[key]) {
    result.byConnection[key] = {
      connectionId: action.connectionId || "",
      provider: action.target,
      serverId: action.serverId || "",
      serverName: action.serverName || "",
      serverOwned: typeof action.serverOwned === "boolean" ? action.serverOwned : null,
      completed: 0,
      failed: 0,
      missing: 0,
      skipped: 0,
    };
  }
  return result.byConnection[key];
}

async function remoteWrite(action, config) {
  if (action.target === "silo") {
    const connection = action.connectionId ? getConnectionConfig(config, action.connectionId) : config.silo;
    if (!connection?.writebackConfigured) return { status: "skipped" };
    const write = action.kind === "mark_played" ? markSiloPlayed : markSiloUnplayed;
    return write(action.media, connection, { config });
  }
  const fn = action.kind === "mark_played" ? played[action.target] : unplayed[action.target];
  if (!fn) throw new Error(`Unsupported Force Sync target ${action.target}`);
  return fn(resolveActionConfig(action, config), action.media);
}

// A preview can remain open while Plekt's own state changes. Provider counts
// do not detect that change, so reject the entire plan before sending writes.
// Resolve each distinct planned identity once, even when it targets many servers.
export async function findStaleCanonicalAction(actions, resolveState = plannedWatchState, isCancelled = async () => false) {
  const checked = new Set();
  for (const action of actions || []) {
    if (await isCancelled()) return { cancelled: true };
    if (action.kind !== "mark_played" && action.kind !== "mark_unplayed") continue;
    const expected = action.kind === "mark_played" ? "watched" : "unwatched";
    // Two actions can share a media key while carrying different aliases.
    // Only identical media payloads can safely share a canonical lookup.
    const key = `${JSON.stringify(action.media)}:${expected}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const actual = await resolveState(action.media, action.mediaKey);
    if (await isCancelled()) return { cancelled: true };
    if (actual !== expected) return { title: action.media?.title || "Item", expected, actual: actual || "unknown" };
  }
  return null;
}

// What the servers report now. The counts above do not see one watched title
// swapped for another, such as a second film of a planned title's name.
async function liveServerItems(plan, config, logger, isCancelled, only) {
  const scan = await collectServerWatchedItems(config, { scope: plan.scope, logger, isCancelled, includeTimestamps: false, only });
  return { items: Object.values(scan.itemsByConnection || {}).flat().filter(only), errors: scan.scopeErrors || [] };
}

// The resolver run again on what the servers and Plekt hold now (decision 96).
// An action whose title has other ids, namesakes or doubts than at the preview is
// not sent. Run for the whole plan first, then again only for what changes in
// Plekt during the run.
function identityChecker(servers) {
  let seen = null;
  return async (actions) => {
    const rows = await getCachedHistory();
    const version = getDataVersion();
    if (!seen || seen.version !== version) seen = { version, index: identityIndex(servers, withSavedStateTitles(rows)), changed: new Map() };
    const unknown = actions.filter((action) => !seen.changed.has(action));
    if (unknown.length) {
      const changed = changedIdentities(seen.index, unknown);
      for (const action of unknown) seen.changed.set(action, changed.has(action));
    }
    return new Set(actions.filter((action) => seen.changed.get(action)));
  };
}

export async function executeForceSyncPlan(id, config, logger = () => {}, { signal, shouldCancel = async () => false } = {}) {
  const plan = getSyncPlanFull(id);
  if (!plan) return { success: false, error: "Plan not found.", planId: id };
  if (plan.status !== "confirmed") return { success: false, error: `Plan is ${plan.status} and is not confirmed.`, planId: id };
  if (plan.summary?.scopeErrors?.length) {
    setSyncPlanStatus(id, "blocked_scan_error");
    return {
      success: false,
      planId: id,
      error: "The plan cannot execute because one or more configured servers were not scanned successfully.",
      scopeErrors: plan.summary.scopeErrors,
    };
  }
  if (plan.summary?.overLimit) {
    setSyncPlanStatus(id, "blocked_over_limit");
    return { success: false, planId: id, error: "Plan exceeds its maximum-change limit." };
  }
  const cancelledBeforeWrite = async () => signal?.aborted || isAuthoritativeRestoreActive() || await shouldCancel();
  const finishCancelledPreflight = () => {
    const result = { success: false, planId: id, aborted: true, cancelled: true, error: "Force Sync cancelled" };
    finishSyncPlan(id, "cancelled", result);
    return result;
  };
  if (await cancelledBeforeWrite()) return finishCancelledPreflight();
  const fingerprintErrors = [];
  const counts = await collectServerFingerprintCounts(config, {
    scope: plan.scope,
    onError: (server, error) => fingerprintErrors.push({ server, error: error?.message || String(error) }),
  });
  if (fingerprintErrors.length) {
    setSyncPlanStatus(id, "blocked_scan_error");
    return {
      success: false,
      planId: id,
      error: "The plan could not verify every configured server before execution; no remote writes were sent.",
      scopeErrors: fingerprintErrors,
    };
  }
  const freshness = planStaleness(plan, { counts, config });
  if (freshness.stale) {
    setSyncPlanStatus(id, "expired");
    return { success: false, planId: id, code: "plan_stale", error: freshness.reasons.join(" "), reasons: freshness.reasons };
  }
  const writes = plan.actions.filter((action) => action.kind === "mark_played" || action.kind === "mark_unplayed");
  let live = { items: [], errors: [] };
  if (writes.some((action) => action.identity)) {
    try {
      live = await liveServerItems(plan, config, logger, cancelledBeforeWrite, onWriteTargets(writes));
    } catch (error) {
      if (await cancelledBeforeWrite()) return finishCancelledPreflight();
      live = { items: [], errors: [{ server: "", error: error?.message || String(error) }] };
    }
  }
  if (live.errors.length) {
    setSyncPlanStatus(id, "blocked_scan_error");
    return { success: false, planId: id, error: "The plan could not verify every configured server before execution; no remote writes were sent.", scopeErrors: live.errors };
  }
  const identityChanged = identityChecker(live.items);
  const changed = await identityChanged(writes);
  if (await cancelledBeforeWrite()) return finishCancelledPreflight();
  const staleAction = await findStaleCanonicalAction(plan.actions.filter((action) => !changed.has(action)), plannedWatchState, cancelledBeforeWrite);
  if (staleAction?.cancelled) return finishCancelledPreflight();
  if (staleAction) {
    setSyncPlanStatus(id, "expired");
    return { success: false, planId: id, code: "plan_stale", error: `Plekt's watch state for ${staleAction.title} changed or could not be verified. Create a fresh preview.` };
  }
  setSyncPlanStatus(id, "executing");
  const loopStore = createLoopStore();
  let snapshot = null;
  const result = { success: true, planId: id, withheld: [], snapshot, plannedActions: plan.actions.length, completedActions: 0, failedActions: 0, missingActions: 0, missingItems: [], byConnection: {}, scope: plan.scope };
  try {
    if (plan.summary?.destructive > 0) {
      logger("Force Sync: creating verified pre-run recovery snapshot...");
      snapshot = await createWatchHistoryBackup({ reason: "pre-force-sync" });
      result.snapshot = snapshot;
      verifyWatchBackup(snapshot.name);
      setSyncPlanSnapshot(id, snapshot.name);
      logger(`Force Sync: recovery snapshot verified (${snapshot.name}).`);
    }
    let cancelled = false;
    let staleDuringExecution = null;
    await runWithConcurrency(plan.actions, async (action) => {
      if (cancelled || staleDuringExecution) return;
      if (signal?.aborted || isAuthoritativeRestoreActive() || await shouldCancel()) {
        cancelled = true;
        return;
      }
      const bucket = ensureConnectionBucket(result, action);
      try {
        if (action.kind === "mark_played" || action.kind === "mark_unplayed") {
          if (changed.has(action) || (await identityChanged([action])).size) {
            result.skippedActions = (result.skippedActions || 0) + 1;
            if (bucket) bucket.skipped += 1;
            result.withheld.push(withheld("identity_changed", { mediaKey: action.mediaKey, title: action.media?.title, side: "plekt", target: action.target, reason: IDENTITY_REASON }));
            logger(`${action.media?.title || "Unknown title"} (${targetDisplayName(action.target, action.serverName)}): ${IDENTITY_REASON}`);
            return;
          }
          const current = await findStaleCanonicalAction([action], plannedWatchState, cancelledBeforeWrite);
          if (current?.cancelled) { cancelled = true; return; }
          if (current) { staleDuringExecution = current; return; }
          // A plan computed before a rewatch reset never overwrites it.
          if (rewatchActionBlocked(action)) { result.skippedActions = (result.skippedActions || 0) + 1; if (bucket) bucket.skipped += 1; return; }
          if (leftOutActionReason(action)) {
            result.skippedActions = (result.skippedActions || 0) + 1;
            if (bucket) bucket.skipped += 1;
            logger(`Left out: "${action.media?.title || "Unknown title"}" was left out of ${targetDisplayName(action.target, action.serverName)} on the Initial sync page.`);
            return;
          }
          // Before any echo claim: a claim for a write never made would swallow a later real one.
          if (action.kind === "mark_played" && isRestoredOnly(action.media)) { result.skippedActions = (result.skippedActions || 0) + 1; if (bucket) bucket.skipped += 1; return; }
          const marker = action.kind === "mark_played" ? recordOutboundPlayedMarks : recordOutboundUnplayedMarks;
          const markerTarget = actionMarkerTarget(action);
          if (action.target !== "silo") await marker(action.media, [markerTarget], loopStore).catch(() => null);
          if (isAuthoritativeRestoreActive() || await shouldCancel()) {
            cancelled = true;
            return;
          }
          if (staleDuringExecution) return;
          const remoteResult = await remoteWrite(action, config);
          if (remoteResult?.status === "not_found") {
            result.missingActions += 1;
            if (bucket) bucket.missing += 1;
            result.missingItems.push({
              title: action.media?.title || "Unknown title",
              target: action.target,
              ...(action.connectionId ? { connectionId: action.connectionId } : {}),
              ...(action.serverId ? { serverId: action.serverId } : {}),
              ...(action.serverName ? { serverName: action.serverName } : {}),
            });
            return;
          }
          if (remoteResult?.code === "shared_file_state") {
            result.withheld.push(withheld(remoteResult.code, { mediaKey: action.mediaKey, title: action.media?.title, side: "plekt", target: action.target, reason: remoteResult.detail }));
            logger(`${action.media?.title || "Unknown title"} (${targetDisplayName(action.target, action.serverName)}): ${remoteResult.detail}`);
          }
          if (["skipped_by_policy", "skipped", "deferred"].includes(remoteResult?.status)) {
            result.skippedActions = (result.skippedActions || 0) + 1;
            if (bucket) bucket.skipped += 1;
            return;
          }
          if (remoteResult?.status === "error") throw new Error(remoteResult.error || "Remote write failed");
          if (remoteResult?.status !== "not_found") {
            const itemIds = Array.isArray(remoteResult?.itemIds) && remoteResult.itemIds.length
              ? remoteResult.itemIds
              : remoteResult?.itemId
                ? [remoteResult.itemId]
                : [];
            if (itemIds.length) {
              await Promise.all(itemIds.map((itemId) => marker({ ...action.media, itemId }, [markerTarget], loopStore).catch(() => null)));
            } else {
              await marker(action.media, [markerTarget], loopStore).catch(() => null);
            }
          }
        }
        else if (["remove_unwatched_marker", "delete_history_rows"].includes(action.kind)) for (const rowId of action.historyRowIds || []) {
          if (isAuthoritativeRestoreActive() || await shouldCancel()) {
            cancelled = true;
            return;
          }
          await deleteWatchRecordById(rowId, { skipInvalidate: true });
        }
        else if (action.kind === "insert_unwatched_record") {
          if (isAuthoritativeRestoreActive() || await shouldCancel()) {
            cancelled = true;
            return;
          }
          const record = mediaToWatchRecord({ ...action.media, source: "force_sync", watched_at: action.resolvedAt || new Date().toISOString() }, "force_sync");
          record.sync_action = "unwatched";
          const inserted = await insertWatchRecord(record, { skipInvalidate: true });
          await upsertPlaystateForMedia({ ...action.media, source: "force_sync", isValid: true }, "unwatched", inserted.record.watched_at, { skipInvalidate: true });
        }
        result.completedActions += 1;
        if (bucket) bucket.completed += 1;
      } catch (error) {
        result.failedActions += 1;
        if (bucket) bucket.failed += 1;
        logger(`Force Sync action ${action.seq || ""} failed: ${error.message}`);
      }
    }, FORCE_SYNC_CONCURRENCY);

    if (staleDuringExecution) {
      result.error = `Plekt's watch state for ${staleDuringExecution.title} changed or could not be verified during execution. Create a fresh preview.`;
      result.code = "plan_stale";
      finishResult(result);
      result.status = result.completedActions > 0 ? "partial" : "expired";
      finishSyncPlan(id, result.status, result);
      return result;
    }
    if (cancelled) {
      result.success = false;
      result.aborted = true;
      result.cancelled = true;
      result.error = "Force Sync cancelled";
      finishSyncPlan(id, "cancelled", result);
      return result;
    }
    finishResult(result);
    finishSyncPlan(id, result.status, result);
    return result;
  } catch (error) {
    finishResult(Object.assign(result, { error: error.message }));
    result.status = snapshot ? "failed" : "blocked_snapshot_failed";
    finishSyncPlan(id, result.status, result);
    return result;
  }
}
