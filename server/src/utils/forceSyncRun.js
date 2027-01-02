// Force sync run orchestration (split from scheduled.js).
import crypto from "node:crypto";
import { recordOutboundPlayedMarks, recordOutboundUnplayedMarks } from "./syncOrchestrator.js";
import { isRestoredOnly } from "./lostWatchHolds.js";
import { claimSyncOperation, isAuthoritativeRestoreActive, loadMediaConfig, loadRuntimeState, releaseSyncOperation, touchSyncOperation, SYNC_OPERATION_FORCE } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { leftOutTitleReason } from "./leftOutTitles.js";
import { executeForceSyncPlan } from "./forceSyncExecutor.js";
import { OTHER_ORDER_REASON, isOtherOrderEpisode } from "./episodeOrder.js";
import { configuredSyncConnections, mapEmbyLikeWatchedItem, mapPlexWatchedItem } from "./forceSyncPlanner.js";
import { byNewest, itemKeyFor, newestDisagree, plannedItemStateSync, resolveWithPlekt, TIED_REASON, withSavedStateTitles } from "./plannedItemState.js";
import { serverGroups } from "./titleResolver.js";
import { BLOCKED_REASON, UNCLEAR_REASON } from "./withheldItems.js";
import { fileEpisodes, sharedFileConflicts, sharedFilesOn } from "./sharedEpisodeFiles.js";
import { canReceiveState } from "./syncRoles.js";
import { deleteWatchRecordById, getCachedHistory, invalidateHistoryDerivedCaches, mediaKeyFor } from "./dataRepo.js";
import { runWithConcurrency } from "./scheduledConcurrency.js";

export async function runForceSync(logger = console.log, {
  concurrency = 1,
  planId = "",
  operationOwnerId = "",
  isCancelled = async () => false,
} = {}) {
  if (!watchedPlayedSyncEnabled()) {
    logger("Force Sync skipped because watched/played syncing is disabled.");
    return {
      success: true,
      skipped: true,
      reason: "Watched/played syncing is disabled.",
      activeTargets: [],
      stats: { totalWatchedFoundAcrossServers: 0, addedToHistory: 0, deletedFromHistory: 0, propagatedUpdates: 0 },
    };
  }

  const ownerId = String(operationOwnerId || crypto.randomUUID());
  const startedAt = Date.now();
  logger("Force Sync: claiming the shared sync-operation lock...");
  const claim = await claimSyncOperation({
    kind: SYNC_OPERATION_FORCE,
    ownerId,
    activeField: "forceSyncActive",
    startedAt,
    values: {
      forceSyncRunId: ownerId,
      forceSyncStartedAt: startedAt,
      forceSyncHeartbeat: startedAt,
      forceSyncCancelRequested: false,
      forceSyncResult: null,
    },
  });
  if (!claim?.ok) {
    const active = claim?.active;
    const label = active?.kind === SYNC_OPERATION_FORCE ? "another Force Sync" : `another sync operation (${active?.kind || "unknown"})`;
    logger(`Force Sync ERROR: ${label} is already active.`);
    throw new Error(`${label.charAt(0).toUpperCase()}${label.slice(1)} is already active.`);
  }

  const heartbeatTimer = setInterval(() => {
    touchSyncOperation({
      kind: SYNC_OPERATION_FORCE,
      ownerId,
      values: { forceSyncHeartbeat: Date.now() },
    }).catch(() => null);
  }, 30_000);
  heartbeatTimer.unref?.();

  try {
    logger("Force Sync: loading media configuration...");
    const config = await loadMediaConfig();
    if (planId) {
      return await executeForceSyncPlan(planId, config, logger, { shouldCancel: isCancelled });
    }
    const loopStore = createLoopStore();

    const configuredConnections = configuredSyncConnections(config);
    const roleKeyOf = (conn) => (conn.connectionId && config?.connections?.[conn.connectionId] ? conn.connectionId : conn.provider);
    const watchedTargets = configuredConnections.filter((conn) => canReceiveState(config, roleKeyOf(conn), "watched"));
    const unwatchedTargets = configuredConnections.filter((conn) => canReceiveState(config, roleKeyOf(conn), "unwatched"));
    const activeConnectionMap = new Map();
    for (const conn of [...watchedTargets, ...unwatchedTargets]) activeConnectionMap.set(conn.targetKey, conn);
    const activeConnectionList = [...activeConnectionMap.values()];
    const activeConnections = activeConnectionList.map((conn) => ({
      connectionId: conn.connectionId,
      provider: conn.provider,
      serverId: conn.serverId,
      serverName: conn.serverName,
      serverOwned: conn.serverOwned,
    }));
    const activeTargets = [...new Set(activeConnectionList.map((conn) => conn.provider))];

    if (configuredConnections.length === 0) {
      logger("Force Sync: no active media servers are configured or enabled. Aborting.");
      return { success: true, activeTargets, activeConnections, stats: { totalWatchedFoundAcrossServers: 0, addedToHistory: 0, deletedFromHistory: 0, propagatedUpdates: 0 } };
    }

    if (activeConnectionList.length === 0) {
      logger("Force Sync: all configured servers are set to Plekt reads from this server only or are not receiving state; no remote writes are permitted.");
      return { success: true, activeTargets, activeConnections, stats: { totalWatchedFoundAcrossServers: 0, addedToHistory: 0, deletedFromHistory: 0, propagatedUpdates: 0 } };
    }

    const connLabel = (conn) => {
      const base = conn.provider.charAt(0).toUpperCase() + conn.provider.slice(1);
      return conn.connectionId && conn.serverName ? `${base} (${conn.serverName})` : base;
    };
    logger(`Force Sync: receiving targets resolved: ${activeConnectionList.map(connLabel).join(", ")}`);
    const scanFailures = new Map();

    // 1. Fetch watched items across all effective connections in parallel
    logger("Force Sync: querying watched libraries from servers...");
    const fetchPromises = configuredConnections.map(async (conn) => {
      const label = connLabel(conn);
      const connConfig = conn.config || config[conn.provider];
      try {
        if (conn.provider === "plex") {
          logger(`${label}: scanning library sections...`);
          const { fetchPlexWatchedItems } = await import("./plexClient.js");
          const raw = await fetchPlexWatchedItems(connConfig);
          logger(`${label}: fetched ${raw.length} watched library items.`);
          return raw.map((item) => ({
            ...mapPlexWatchedItem(item),
            targetKey: conn.targetKey,
            ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
          }));
        }
        logger(`${label}: querying played items...`);
        const raw = conn.provider === "emby"
          ? await (await import("./embyClient.js")).fetchEmbyWatchedItems(connConfig)
          : await (await import("./jellyfinClient.js")).fetchJellyfinWatchedItems(connConfig);
        logger(`${label}: fetched ${raw.length} played library items.`);
        return raw.map((item) => ({
          ...mapEmbyLikeWatchedItem(item, conn.provider),
          targetKey: conn.targetKey,
          ...(conn.connectionId ? { connectionId: conn.connectionId } : {}),
        }));
      } catch (err) {
        logger(`${label} ERROR: failed to fetch watched items: ${err.message}`);
        scanFailures.set(conn.targetKey, err.message || String(err));
        return [];
      }
    });

    const fetchedBatches = await Promise.all(fetchPromises);
    const allWatchedItems = fetchedBatches.flat();
    logger(`Force Sync: collected ${allWatchedItems.length} total watched items across all platforms.`);
    const healthyWatchedTargets = watchedTargets.filter((conn) => !scanFailures.has(conn.targetKey));
    const healthyUnwatchedTargets = unwatchedTargets.filter((conn) => !scanFailures.has(conn.targetKey));
    if (scanFailures.size) {
      logger(`Force Sync: ${scanFailures.size} server scan${scanFailures.size === 1 ? "" : "s"} failed; those servers are excluded from all remote writes.`);
    }

  // 2. Fetch Plembfin watchHistory to resolve conflicts
  logger("Database: loading Plekt watchHistory records...");
  const allWatchRows = await getCachedHistory();
  const rowById = new Map();
  const historyMap = new Map();
  for (const row of allWatchRows) {
    rowById.set(row.id, row);
    const mKey = itemKeyFor(row.media_key, { title: row.title, type: row.media_type });
    if (!historyMap.has(mKey)) historyMap.set(mKey, []);
    historyMap.get(mKey).push({
      id: row.id,
      syncAction: row.sync_action || "watched",
      watchedAt: row.watched_at || new Date().toISOString()
    });
  }
  for (const [mKey, records] of historyMap.entries()) {
    records.sort(byNewest);
  }
  logger(`Database: loaded ${allWatchRows.length} historical sync records.`);

  logger("Force Sync: grouping and matching items across servers...");
  const resolution = resolveWithPlekt({ servers: allWatchedItems, plekt: withSavedStateTitles(allWatchRows) });
  const sharedFiles = allWatchedItems.filter((item) => item.episodeEnd > item.episode);
  const sharedFileConflict = sharedFileConflicts(allWatchRows, plannedItemStateSync);
  const groups = serverGroups(resolution, allWatchedItems);

  // 4. Compute canonical media keys and watched state entries
  const watchedMap = new Map();
  for (const group of groups) {
    if (group.unclear) { logger(`${group.title}: ${UNCLEAR_REASON}`); continue; }
    const mediaObj = {
      title: group.title,
      type: group.type,
      season: group.season,
      episode: group.episode,
      ids: {
        imdb: group.imdb || undefined,
        tmdb: group.tmdb || undefined,
        tvdb: group.tvdb || undefined
      },
      episodeTitle: group.episodeTitle || undefined
    };
    const key = itemKeyFor(mediaKeyFor(mediaObj), mediaObj);
    watchedMap.set(key, { media: mediaObj, group });
  }

  // 5. Plembfin history is the canonical set of items to consider. Remote-only
  // watched items are deliberately ignored; a platform cannot manufacture a
  // new canonical watch during Force Sync.
  const allConsideredKeys = new Set(historyMap.keys());
  const groupByTitle = new Map(groups.filter((group) => !group.unclear).map((group) => [group.resolved, group]));
  // Another stored spelling of this title whose newest row says unwatched.
  const unwatchedElsewhere = (title, key) => title.plekt.some((row) => {
    const other = itemKeyFor(row.media_key, { title: row.title, type: row.media_type });
    return other !== key && historyMap.get(other)?.[0]?.syncAction === "unwatched";
  });
  logger(`Force Sync: resolving Plekt-canonical watched state for ${allConsideredKeys.size} distinct items...`);

  let propagatedCount = 0;
  let addedToHistoryCount = 0;
  let deletedFromHistoryCount = 0;

  // Ceiling of 8: force sync fires mark-played/unplayed calls at the user's own
  // media servers, and a home NAS handles a burst of 64 concurrent writes badly
  // (cascading timeouts that then feed the retry queue).
  const reconciliationConcurrency = Math.max(1, Math.min(Number(concurrency) || 1, 8));
  if (reconciliationConcurrency > 1) {
    logger(`Force Sync: local concurrency enabled (${reconciliationConcurrency} workers).`);
  }

  let processedCount = 0;
  let abortResult = null;
  const consideredKeys = [...allConsideredKeys];

  const abortSummary = () => ({
    success: true,
    activeTargets,
    activeConnections,
    aborted: true,
    cancelled: true,
    stats: {
      totalWatchedFoundAcrossServers: watchedMap.size,
      addedToHistory: addedToHistoryCount,
      deletedFromHistory: deletedFromHistoryCount,
      propagatedUpdates: propagatedCount,
      processed: processedCount,
      scanErrors: Object.fromEntries(scanFailures),
    }
  });

  const checkEvery = reconciliationConcurrency > 1 ? 20 : 5;
  let cancellationChecks = 0;
  async function shouldAbort() {
    if (abortResult) return true;
    cancellationChecks += 1;
    if (cancellationChecks !== 1 && cancellationChecks % checkEvery !== 0) return false;
    const currentRuntime = await loadRuntimeState();
    const requested = await isCancelled().catch(() => false);
    const restoreActive = isAuthoritativeRestoreActive(currentRuntime);
    if (requested || currentRuntime.forceSyncCancelRequested === true || restoreActive) {
      logger(restoreActive
        ? "Force Sync: authoritative restore detected. Aborting sync..."
        : "Force Sync: stop request detected. Aborting sync...");
      abortResult = abortSummary();
      return true;
    }
    return false;
  }

  function reportProgress() {
    const reportEvery = Math.max(checkEvery, Math.ceil(consideredKeys.length / 100));
    if (processedCount === 1 || processedCount === consideredKeys.length || processedCount % reportEvery === 0) {
      logger(`Force Sync progress: ${processedCount}/${consideredKeys.length} items.`);
    }
  }

  async function markPlayedTarget(targetConn, mediaObj) {
    const provider = targetConn.provider;
    const connConfig = targetConn.config || config[provider];
    if (provider === "plex") {
      const { markPlexPlayed } = await import("./plexClient.js");
      return markPlexPlayed(connConfig, mediaObj);
    } else if (provider === "emby") {
      const { markEmbyPlayed } = await import("./embyClient.js");
      return markEmbyPlayed(connConfig, mediaObj);
    } else if (provider === "jellyfin") {
      const { markJellyfinPlayed } = await import("./jellyfinClient.js");
      return markJellyfinPlayed(connConfig, mediaObj);
    }
    return null;
  }

  async function markUnplayedTarget(targetConn, mediaObj) {
    const provider = targetConn.provider;
    const connConfig = targetConn.config || config[provider];
    if (provider === "plex") {
      const { markPlexUnplayed } = await import("./plexClient.js");
      return markPlexUnplayed(connConfig, mediaObj);
    } else if (provider === "emby") {
      const { markEmbyUnplayed } = await import("./embyClient.js");
      return markEmbyUnplayed(connConfig, mediaObj);
    } else if (provider === "jellyfin") {
      const { markJellyfinUnplayed } = await import("./jellyfinClient.js");
      return markJellyfinUnplayed(connConfig, mediaObj);
    }
    return null;
  }

  const markerTargetFor = (conn) => (
    conn.connectionId
      ? { provider: conn.provider, connectionId: conn.connectionId, serverId: conn.serverId, serverName: conn.serverName }
      : conn.provider
  );

  async function processConsideredKey(key) {
    if (await shouldAbort()) return false;

    const historyRecords = historyMap.get(key) || [];
    const lastHistoryRecord = historyRecords[0];
    if (lastHistoryRecord && newestDisagree(historyRecords)) {
      logger(`${rowById.get(lastHistoryRecord.id)?.title || key}: ${TIED_REASON}`);
      return true;
    }

    // No local history row at all means Plembfin never recorded a decision for
    // this item - not that it was explicitly marked unwatched. Treating an
    // absent row as canonical-unwatched would push a false "mark unplayed" to
    // any server that genuinely has it watched (e.g. after a history row is
    // deleted by the phantom-watch repair tool). Only an explicit unwatched
    // record is canonical.
    let newestState = null;
    let newestTime = 0;

    if (lastHistoryRecord) {
      const actionLower = String(lastHistoryRecord.syncAction || "").toLowerCase();
      newestState = (actionLower === "unwatched" || actionLower === "unplayed") ? "unwatched" : "watched";
      newestTime = new Date(lastHistoryRecord.watchedAt).getTime();
    }

    const plektRow = rowById.get(lastHistoryRecord?.id) || null;
    const own = resolution.of(plektRow);
    // Server items paired by the key are used only when they are this very title.
    const keyed = watchedMap.get(key);
    const serverWatchedEntry = keyed && keyed.group.resolved === own.title ? keyed : undefined;

    let serverWatchedOn = new Set();
    let serverWatchedOnTargets = new Set();
    let mediaObj = serverWatchedEntry ? { ...serverWatchedEntry.media } : null;

    if (serverWatchedEntry) {
      serverWatchedOn = serverWatchedEntry.group.watchedOn;
      serverWatchedOnTargets = serverWatchedEntry.group.watchedOnTargets || serverWatchedOn;
    }

    if (!mediaObj && lastHistoryRecord) {
      const docData = rowById.get(lastHistoryRecord.id) || {};
      mediaObj = {
        title: docData.title,
        type: docData.media_type,
        season: docData.season != null ? Number(docData.season) : null,
        episode: docData.episode != null ? Number(docData.episode) : null,
        ids: {
          imdb: docData.imdb_id || undefined,
          tmdb: docData.tmdb_id || undefined,
          tvdb: docData.tvdb_id || undefined
        }
      };
    }

    if (!mediaObj) return true;
    if (own.unclear) { logger(`${mediaObj.title}: ${UNCLEAR_REASON}`); return true; }
    if (own.title?.namesake) mediaObj = { ...mediaObj, sharedIdOnly: true };
    if (isOtherOrderEpisode(mediaObj)) { logger(`Skipping "${mediaObj.title}": ${OTHER_ORDER_REASON}`); return true; }
    mediaObj = {
      ...mediaObj,
      source: "force_sync",
      syncIntent: "historical",
      watched_at: lastHistoryRecord?.watchedAt || mediaObj.watched_at || undefined,
    };

    // A server holding this title watched under another spelling is not told again.
    const recognised = newestState === "watched" ? groupByTitle.get(own.title) : undefined;
    if (recognised && !unwatchedElsewhere(own.title, key)) {
      serverWatchedOn = new Set([...serverWatchedOn, ...recognised.watchedOn]);
      serverWatchedOnTargets = new Set([...serverWatchedOnTargets, ...recognised.watchedOnTargets]);
    }

    if (newestState === "watched") {
      const inHistory = historyRecords.some(r => r.syncAction === "watched");
      if (!inHistory) {
        logger(`Skipping server-only watched state for "${mediaObj.title}" because no Plekt history row exists.`);
      } else if (lastHistoryRecord && lastHistoryRecord.syncAction === "unwatched") {
        logger(`Deleting outdated unwatched record for "${mediaObj.title}"`);
        const unwatchedDocs = historyRecords.filter(r => r.syncAction === "unwatched");
        for (const docRec of unwatchedDocs) {
          if (await shouldAbort()) return false;
          await deleteWatchRecordById(docRec.id, { skipInvalidate: true });
        }
      }

      for (const targetConn of healthyWatchedTargets) {
        if (await shouldAbort()) return false;
        const alreadyWatched = targetConn.connectionId
          ? serverWatchedOnTargets.has(targetConn.targetKey)
          : serverWatchedOn.has(targetConn.provider);
        // A played file already marks every episode in it.
        if (!alreadyWatched && !sharedFilesOn(sharedFiles, targetConn, mediaObj).length) {
          const label = connLabel(targetConn);
          const markerTarget = markerTargetFor(targetConn);
          if (leftOutTitleReason(mediaObj, targetConn)) { logger(`Left out: "${mediaObj.title}" was left out of ${label} on the Initial sync page.`); continue; }
          // Before any echo claim: a claim for a write never made would swallow a later real one.
          if (isRestoredOnly(mediaObj)) continue;
          logger(`Propagating: marking played "${mediaObj.title}" on ${label}`);
          try {
            await recordOutboundPlayedMarks(mediaObj, [markerTarget], loopStore).catch(() => null);
            const result = await markPlayedTarget(targetConn, mediaObj);
            if (result?.code === "shared_file_state") { logger(`${mediaObj.title} (${label}): ${result.detail}`); continue; }
            if (!["not_found", "skipped", "skipped_by_policy"].includes(result?.status)) {
              const itemIds = Array.isArray(result?.itemIds) && result.itemIds.length
                ? result.itemIds
                : result?.itemId
                  ? [result.itemId]
                  : [];
              if (itemIds.length) {
                await Promise.all(itemIds.map((itemId) => recordOutboundPlayedMarks({ ...mediaObj, itemId }, [markerTarget], loopStore).catch(() => null)));
              } else {
                await recordOutboundPlayedMarks(mediaObj, [markerTarget], loopStore).catch(() => null);
              }
            }
            if (!["not_found", "skipped", "skipped_by_policy"].includes(result?.status)) propagatedCount++;
          } catch (err) {
            logger(`Error: failed to mark played for "${mediaObj.title}" on ${label}: ${err.message}`);
          }
        }
      }
    } else if (newestState === "unwatched" && own.title && resolution.blockers(own.title).some((entry) => entry.plekt)) {
      logger(`${mediaObj.title}: ${BLOCKED_REASON}`);
    } else if (newestState === "unwatched") {
      // The unwatched marker is already the canonical Plembfin decision. Do
      // not delete or recreate local history based on a remote discrepancy.
      logger(`Plekt is canonical for "${mediaObj.title}"; only repairing remote played flags.`);

      for (const targetConn of healthyUnwatchedTargets) {
        if (await shouldAbort()) return false;
        const alreadyWatched = targetConn.connectionId
          ? serverWatchedOnTargets.has(targetConn.targetKey)
          : serverWatchedOn.has(targetConn.provider);
        const doubted = own.title && resolution.blockers(own.title).some((entry) => entry.side === targetConn.targetKey);
        if (alreadyWatched && doubted) { logger(`${mediaObj.title}: ${BLOCKED_REASON}`); continue; }
        const inFile = sharedFilesOn(sharedFiles, targetConn, mediaObj).map((item) => sharedFileConflict(mediaObj, item.season, fileEpisodes(item), "unwatched")).find(Boolean);
        if (inFile) { logger(`${mediaObj.title} (${connLabel(targetConn)}): ${inFile}`); continue; }
        if (alreadyWatched) {
          const label = connLabel(targetConn);
          const markerTarget = markerTargetFor(targetConn);
          if (leftOutTitleReason(mediaObj, targetConn)) { logger(`Left out: "${mediaObj.title}" was left out of ${label} on the Initial sync page.`); continue; }
          logger(`Propagating: marking unplayed "${mediaObj.title}" on ${label}`);
          try {
            await recordOutboundUnplayedMarks(mediaObj, [markerTarget], loopStore).catch(() => null);
            const result = await markUnplayedTarget(targetConn, mediaObj);
            if (result?.code === "shared_file_state") { logger(`${mediaObj.title} (${label}): ${result.detail}`); continue; }
            if (result?.status !== "not_found") {
              const itemIds = Array.isArray(result?.itemIds) && result.itemIds.length
                ? result.itemIds
                : result?.itemId
                  ? [result.itemId]
                  : [];
              if (itemIds.length) {
                await Promise.all(itemIds.map((itemId) => recordOutboundUnplayedMarks({ ...mediaObj, itemId }, [markerTarget], loopStore).catch(() => null)));
              } else {
                await recordOutboundUnplayedMarks(mediaObj, [markerTarget], loopStore).catch(() => null);
              }
            }
            if (result?.status !== "not_found") propagatedCount++;
          } catch (err) {
            logger(`Error: failed to mark unwatched for "${mediaObj.title}" on ${label}: ${err.message}`);
          }
        }
      }
    } else {
      logger(`Skipping "${mediaObj.title}": server shows it watched but Plekt has no history record for it, so its unwatched/watched state cannot be determined safely.`);
    }
    return true;
  }

  if (reconciliationConcurrency > 1) {
    await runWithConcurrency(consideredKeys, reconciliationConcurrency, async (key) => {
      const completed = await processConsideredKey(key);
      if (completed) {
        processedCount += 1;
        reportProgress();
      }
    });
  } else {
    for (const key of consideredKeys) {
      const completed = await processConsideredKey(key);
      if (completed) {
        processedCount += 1;
        reportProgress();
      }
      if (abortResult) break;
    }
  }

  if (abortResult) return abortResult;

  logger("Force Sync: process complete.");
  return {
    success: true,
    activeTargets,
    activeConnections,
    stats: {
      totalWatchedFoundAcrossServers: watchedMap.size,
      addedToHistory: addedToHistoryCount,
      deletedFromHistory: deletedFromHistoryCount,
      propagatedUpdates: propagatedCount,
      processed: processedCount,
      scanErrors: Object.fromEntries(scanFailures),
    }
  };
  } finally {
    clearInterval(heartbeatTimer);
    await invalidateHistoryDerivedCaches("runForceSync").catch(() => null);
    await releaseSyncOperation({
      kind: SYNC_OPERATION_FORCE,
      ownerId,
      values: {
        forceSyncActive: false,
        forceSyncCancelRequested: false,
        forceSyncHeartbeat: Date.now(),
      },
    }).catch(() => null);
  }
}
