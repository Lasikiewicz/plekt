// Pending manual dispatch queue, Trakt retry checks and active target lookup (split from scheduled.js).
import { syncMediaPlaystate, syncMediaUnplayedPlaystate } from "./syncOrchestrator.js";
import { MEDIA_PROVIDERS } from "./connectionConfig.js";
import { isAuthoritativeRestoreActive, loadMediaConfig } from "./configStore.js";
import { getTrackerConnection } from "./trackerConnectionRepo.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { createLoopPause } from "./eventLoop.js";
import { dispatchGroupsForRowsYielding, getCachedHistory, invalidateHistoryDerivedCaches, updateWatchSyncRetry, updateWatchTelemetry, upsertPlaystateForMediaSync } from "./dataRepo.js";
import { db, getDataVersion } from "../db.js";
import { recordSyncHistory, isTargetSynced, parseDispatchTelemetry, mergeTargetTelemetry, serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";
import { runWithConcurrency } from "./scheduledConcurrency.js";
import { syncPendingTrackerWriteIntents } from "./trackerIntentWorker.js";
import { cancelSupersededTrackerWriteIntents, trackerRetryRecordIds } from "./trackerWriteIntents.js";
import { rewatchPlayMarker, rewatchUnsentTraktRecordIds } from "./rewatchTrackerPolicy.js";
import { leftOutForOlderWatch } from "./initialSyncStore.js";
import { isManagedMovePaused, isWaitingDetail, managedMoveLeftOut } from "./managedProfilePause.js";
import { closeWaitingLines, hasOwnLine } from "./managedProfileWaiting.js";
import { canReceiveState } from "./syncRoles.js";
import { TARGET_DECISIONS } from "./watchSyncPolicy.js";
import { acquirePendingDispatch } from "./pendingDispatchGuard.js";
import { nextRetryBatch } from "./pendingRetryBatch.js";
import { createPerUserState } from "./perUserState.js";
import { authorizeQueuedLibraryWatch } from "./queuedLibraryMonitoring.js";
import { oppositePlaystate, settledSupersededTelemetry, supersededByNewerState } from "./supersededDispatch.js";
import { clearPendingLibraryDeferral, deferPendingLibraryWatchBackoff, isLibraryDeferred, pendingLibraryDeferrals } from "./pendingLibraryDeferrals.js";

// Automatic re-dispatch backoff for records whose sync targets keep failing.
// Attempt N waits SYNC_RETRY_BACKOFF_MS[N-1] (last entry repeats) before the
// next try; after SYNC_RETRY_MAX_ATTEMPTS the record is left alone until the
// user triggers Retry Sync, which resets the counters. Without this, a single
// offline target would be re-dispatched every minute forever.
const SYNC_RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
export const SYNC_RETRY_MAX_ATTEMPTS = 10;
const SWEEP_BATCH_ROWS = 15;

export function syncRetryDelayMs(retryCount) {
  const index = Math.min(Math.max(Number(retryCount) || 1, 1), SYNC_RETRY_BACKOFF_MS.length) - 1;
  return SYNC_RETRY_BACKOFF_MS[index];
}

export function syncRetryEligible(row = {}, now = Date.now()) {
  if (Number(row.sync_retry_count || 0) >= SYNC_RETRY_MAX_ATTEMPTS) return false;
  return Number(row.sync_next_retry_at || 0) <= now;
}

export function getActiveTargetsForConfig(config) {
  const targets = [];
  if (!config?.plex?.disabled && config?.plex?.baseUrl && config?.plex?.token) targets.push("plex");
  if (!config?.emby?.disabled && config?.emby?.baseUrl && config?.emby?.apiKey && config?.emby?.userId) targets.push("emby");
  if (!config?.jellyfin?.disabled && config?.jellyfin?.baseUrl && config?.jellyfin?.apiKey && config?.jellyfin?.userId) targets.push("jellyfin");
  return targets;
}

function isActiveProviderSection(target, section) {
  if (!section || section.disabled) return false;
  if (section.status && !["connected", "legacy", "reauth_required"].includes(String(section.status))) return false;
  if (target === "plex") return Boolean(section.baseUrl && (section.token || section.hasCredential));
  if (target === "emby" || target === "jellyfin") {
    return Boolean(section.baseUrl && (section.apiKey || section.hasCredential) && section.userId);
  }
  // Silo receives writes only once its Watch Sync writeback is set up, as in
  // the dispatcher's routing (syncConnectionRouting.js).
  if (target === "silo") return Boolean(section.baseUrl && section.writebackConfigured === true);
  return false;
}

export function getActiveTargetDescriptors(config) {
  const byKey = new Map();
  const add = (target, section = {}) => {
    if (!isActiveProviderSection(target, section)) return;
    const connectionId = String(section.connectionId || section.id || "").trim();
    const key = `${target}|${connectionId}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        target,
        connectionId,
        serverId: String(section.serverId || "").trim(),
        serverName: String(section.serverName || "").trim(),
        receives: {
          watched: canReceiveState(config, connectionId || target, "watched"),
          unwatched: canReceiveState(config, connectionId || target, "unwatched"),
        },
      });
    }
  };
  for (const target of MEDIA_PROVIDERS) add(target, config?.[target]);
  const rawConns = Array.isArray(config?.connections)
    ? config.connections
    : (config?.connections && typeof config.connections === "object" ? Object.values(config.connections) : []);
  for (const conn of rawConns) {
    const target = String(conn?.provider || conn?.target || "").trim().toLowerCase();
    if (MEDIA_PROVIDERS.includes(target)) add(target, conn);
  }
  return [...byKey.values()];
}

// Trakt joins the automatic retry only for failures that prove nothing
// permanent is wrong: a rate limit, a Trakt server error, a timeout or a
// connection failure. "Could not match" and other errors stay terminal until
// the user presses Retry. The trakt line is absent when Trakt was skipped
// (not connected, echo suppressed), which never counts as needing a retry.
const TRAKT_TRANSIENT_FAILURE = /failed with (?:429|5\d\d)\b|\(HTTP (?:429|5\d\d)\)|upstream request timed out|upstream request failed/i;

export function traktNeedsRetry(telemetry = "", source = "") {
  const parsed = parseDispatchTelemetry(telemetry);
  const src = String(source || parsed.origin || "").toLowerCase();
  if (src.includes("trakt")) return false;
  return parsed.targets.some((entry) => (
    entry.target === "trakt"
    && (["error", "failed"].includes(entry.status) ? TRAKT_TRANSIENT_FAILURE.test(entry.detail)
      : entry.status === "pending" && isWaitingDetail(entry.detail))
  ));
}

function dispatchSourceForPendingRow(row = {}, action = row.sync_action) {
  const normalizedAction = String(action || "").toLowerCase();
  const parsed = parseDispatchTelemetry(row);
  // Manual unwatches are recorded with the original provider as their row
  // source so inbound history remains attributable, but their outbound replay
  // must fan out to every destination, including that original provider.
  if (["unwatched", "unplayed"].includes(normalizedAction) && parsed.origin.toLowerCase() === "manual") {
    return "manual";
  }
  return row.source;
}

/**
 * A restored row on a server it has no line for, such as one connected after the backup: nothing is sent, unless every send to
 * that kind of server was still unfinished in the backup.
 */
function restoredRowLeftOut(parsed, desc, source) {
  const lines = parsed.targets.filter((entry) => entry.target === desc.target && entry.kind === "watched");
  if (!parsed.restored || lines.some((entry) => (entry.connectionId || entry.serverName) === desc.connectionId)) return false;
  if (lines.length) return parsed.retry?.exhausted === true || !lines.every((entry) => NON_TERMINAL_TARGET_STATUSES.has(entry.status));
  const neverSent = parsed.status === "pending" && !parsed.targets.some((entry) => MEDIA_PROVIDERS.includes(entry.target));
  return !neverSent || isTargetSynced(parsed, desc.target, { source });
}

function descriptorNeedsSync(row, parsed, desc, source) {
  // A server whose sync role does not receive this state is never sent to, so it never waits for a retry.
  const stateType = ["unwatched", "unplayed"].includes(String(row.sync_action || "").toLowerCase()) ? "unwatched" : "watched";
  if (desc.receives?.[stateType] === false) return false;
  // Silo retries cover failed Silo writes only. Rows written before Silo was
  // connected carry no Silo line and stay with the initial outward sync.
  if (desc.target === "silo" && !parsed.targets.some((entry) => entry.target === "silo")) return false;
  const originConnectionId = String(row.source_connection_id || parsed.originConnectionId || "");
  if (restoredRowLeftOut(parsed, desc, source)) return false;
  // Another server of the source's type is retried only for a send it was part of, never for older watches it has no result for.
  if (desc.connectionId && String(source || "").toLowerCase().startsWith(desc.target) && parsed.status !== "pending" && !hasOwnLine(parsed, desc)) return false;
  // A server signed in to by a managed-user move gets nothing from before the move ended, unless this change waited for it.
  if (desc.connectionId && !hasOwnLine(parsed, desc) && managedMoveLeftOut(row.watched_at).includes(desc.connectionId)) return false;
  if (desc.connectionId) {
    return !isTargetSynced(parsed, desc.target, {
      source,
      connectionId: desc.connectionId,
      originConnectionId,
    });
  }
  const scopedEntries = parsed.targets.filter(
    (entry) => entry.target === desc.target && entry.kind === "watched" && Boolean(entry.connectionId),
  );
  if (scopedEntries.length > 0 && !parsed.settled && !parsed.forceSyncResolved) {
    return scopedEntries.some((entry) => !["success", "fulfilled", "loop", "skipped"].includes(entry.status));
  }
  return !isTargetSynced(parsed, desc.target, { source, originConnectionId });
}

function samePendingDispatchSnapshot(snapshot, current) {
  return Boolean(current)
    && String(current.sync_action || "watched").toLowerCase() === String(snapshot.sync_action || "watched").toLowerCase()
    && (current.watched_at || null) === (snapshot.watched_at || null)
    && Number(current.updated_at || 0) === Number(snapshot.updated_at || 0);
}
const pendingRowNow = db.prepare("SELECT sync_action,watched_at,updated_at FROM watch_history WHERE id=?");
const COMPLETED_FORCE_SYNC_ACTIONS = new Set([
  "set plekt as source of truth",
  "pushed canonical state",
  "import watched status",
  "pulled watched",
]);
const NON_TERMINAL_TARGET_STATUSES = new Set(["error", "failed", "pending", "queued", "in_progress", "in progress"]);

function isCompletedForceSyncRow(parsed, row, intentRetryIds) {
  if (!COMPLETED_FORCE_SYNC_ACTIONS.has(parsed.action)) return false;
  if (["pending", "error", "failed"].includes(parsed.status)) return false;
  if (intentRetryIds.has(String(row.id))) return false;
  return !parsed.targets.some((entry) => NON_TERMINAL_TARGET_STATUSES.has(entry.status));
}
// Per user data folder: one user's sweep or cache must not evict another user's.
const pendingManualDispatchSweepState = createPerUserState(() => ({ inFlight: false }));
const retryCandidateCacheState = createPerUserState(() => ({ key: "", rows: [], bulk: [], historyRows: null, emptyKey: "" }));
const dispatchGroupCache = new WeakMap();

function retryCandidateKey(activeDescriptors, includeTrakt, intentRetryIds, traktConnection, version = getDataVersion()) {
  return [
    version,
    activeDescriptors.map((d) => `${d.target}:${d.connectionId}:${d.receives.watched}:${d.receives.unwatched}`).join(","),
    includeTrakt ? `${traktConnection?.id || ""}:${traktConnection?.remoteUserId || ""}` : "no-trakt",
    [...intentRetryIds].sort().join(","),
  ].join("|");
}

async function pendingRetryCandidates(rows, activeDescriptors, includeTrakt, intentRetryIds, traktConnection) {
  const cache = retryCandidateCacheState();
  const key = retryCandidateKey(activeDescriptors, includeTrakt, intentRetryIds, traktConnection);
  if (cache.key !== key || cache.historyRows?.deref() !== rows) {
    const candidates = [];
    const bulk = [];
    const pause = createLoopPause();
    let checked = 0;
    for (const row of rows) {
      if (++checked % 256 === 0) await pause();
      if (row.source === "plex_personal_media") continue;
      const action = String(row.sync_action || "watched").toLowerCase();
      if (!["watched", "unwatched", "unplayed"].includes(action)) continue;
      const source = dispatchSourceForPendingRow(row, action);
      const parsed = parseDispatchTelemetry(row);
      if (parsed.settled || parsed.forceSyncResolved) continue;
      if (isCompletedForceSyncRow(parsed, row, intentRetryIds)) continue;
      // A restored row goes only where its own lines say, or the dispatch below would fall back to every server.
      let needsSync = parsed.status === "pending" && !(parsed.restored && activeDescriptors.length > 0);
      if (!needsSync && activeDescriptors.length > 0) {
        needsSync = activeDescriptors.some((desc) => descriptorNeedsSync(row, parsed, desc, source));
      }
      if (!needsSync && includeTrakt) {
        needsSync = intentRetryIds.has(String(row.id)) || traktNeedsRetry(parsed, source);
      }
      if (needsSync) {
        candidates.push(row);
        bulk.push(parsed.ingestPath === "historical_import" ? 1 : 0);
      }
    }
    cache.key = key;
    cache.rows = candidates;
    cache.bulk = Uint8Array.from(bulk);
    // Weak, so this does not keep the history of a user whose caches were dropped.
    cache.historyRows = new WeakRef(rows);
  }
  return { rows: cache.rows, bulk: cache.bulk };
}

async function cachedDispatchGroups(candidateRows, contextRows) {
  let cache = dispatchGroupCache.get(contextRows);
  if (!cache) {
    cache = new Map();
    dispatchGroupCache.set(contextRows, cache);
  }
  const key = candidateRows.map((row) => String(row.id)).join(",");
  if (cache.has(key)) return cache.get(key);
  const groups = await dispatchGroupsForRowsYielding(candidateRows, contextRows);
  cache.set(key, groups);
  if (cache.size > 8) cache.delete(cache.keys().next().value);
  return groups;
}

export async function syncPendingManualDispatches(config, loopStore, logger = console.log) {
  const sweep = pendingManualDispatchSweepState();
  if (sweep.inFlight) return 0;
  sweep.inFlight = true;
  try {
    if (isAuthoritativeRestoreActive() || isManagedMovePaused()) return 0;
    if (!watchedPlayedSyncEnabled()) {
      logger("Pending watched dispatch sync is disabled.");
      return 0;
    }
  let syncedCount = await syncPendingTrackerWriteIntents(logger);
  try {
    const retryInputs = () => {
      const activeDescriptors = getActiveTargetDescriptors(config);
      const traktConnection = getTrackerConnection("trakt");
      const includeTrakt = traktConnection?.status === "connected";
      // Durable intents also schedule a retry when the telemetry line alone
      // would not (an interrupted send, or an intent-recorded transient failure).
      // A rewatch play's unsent Trakt intent joins too (Show rewatch Step 3 crash recovery).
      const intentRetryIds = includeTrakt ? new Set([...trackerRetryRecordIds(), ...rewatchUnsentTraktRecordIds()]) : new Set();
      return [activeDescriptors, includeTrakt, intentRetryIds, traktConnection];
    };
    // Nothing waited when these same plays were last inspected, so the history is
    // not read again. With more users than history stays in memory for, reading it
    // on every tick would rebuild each user's in turn, every minute.
    const retryCache = retryCandidateCacheState();
    const keyBefore = retryCandidateKey(...retryInputs(), getDataVersion({ fresh: true }));
    if (retryCache.emptyKey === keyBefore) return syncedCount;
    // Inspect the complete canonical set so older imports are repaired too; the
    // outbound batch limit below still keeps each scheduler tick bounded.
    const rows = await getCachedHistory();
    const [activeDescriptors, includeTrakt, intentRetryIds, traktConnection] = retryInputs();
    const now = Date.now();
    const libraryDeferrals = pendingLibraryDeferrals(now);
    const candidates = await pendingRetryCandidates(rows, activeDescriptors, includeTrakt, intentRetryIds, traktConnection);
    // Only when nothing changed while they were read.
    const keyAfter = retryCandidateKey(activeDescriptors, includeTrakt, intentRetryIds, traktConnection, getDataVersion({ fresh: true }));
    retryCache.emptyKey = !candidates.rows.length && keyAfter === keyBefore ? keyBefore : "";
    const batchToRetry = nextRetryBatch(candidates, {
      size: SWEEP_BATCH_ROWS,
      due: (row) => syncRetryEligible(row, now) && !isLibraryDeferred(row, libraryDeferrals, now),
      deferrals: libraryDeferrals,
    });
    if (!batchToRetry.length) return syncedCount;

    // Keep the historical row cap: grouping only controls concurrency, so a
    // tick that contains many aliases still processes the same 15 rows it did
    // before. Identity is derived from the complete history, ensuring bridge
    // rows outside this selected batch cannot split one real item.
    const dispatchGroups = await cachedDispatchGroups(batchToRetry, rows);
    await runWithConcurrency(dispatchGroups, 6, async (group) => {
      for (const row of group.rows) {
        if (isAuthoritativeRestoreActive() || isManagedMovePaused()) return;
        const inFlightKey = String(row.id);
        const releasePendingDispatch = acquirePendingDispatch(inFlightKey);
        if (!releasePendingDispatch) continue;
        try {
      const id = row.id;
      const stillCurrent = () => samePendingDispatchSnapshot(row, pendingRowNow.get(id));
      if (!stillCurrent()) continue;
      const action = String(row.sync_action || "watched").toLowerCase();
      const isUnwatched = action === "unwatched" || action === "unplayed";
      const dispatchSource = dispatchSourceForPendingRow(row, action);
      const media = {
        watchRecordId: String(row.id),
        title: row.title,
        type: row.media_type,
        source: dispatchSource,
        // Without the server it came from, every server of that type counts as the source and is never retried.
        ...(dispatchSource === row.source ? { sourceConnectionId: row.source_connection_id || undefined, sourceServerId: row.source_server_id || undefined } : {}),
        // Without this, a retried dispatch falls back to Date.now() in
        // traktClient.js's syncPayload, so a row that genuinely happened at
        // some earlier date reaches Trakt stamped as watched right now
        // instead - the same class of bug already fixed for manualWatchMediaFromRecord.
        watched_at: row.watched_at || undefined,
        watchProvenance: row.watch_provenance || null,
        isValid: true,
        ids: {
          imdb: row.imdb_id || undefined,
          tmdb: row.tmdb_id || undefined,
          tvdb: row.tvdb_id || undefined,
        },
        season: row.season == null ? undefined : Number(row.season),
        episode: row.episode == null ? undefined : Number(row.episode),
        ...(isUnwatched ? {} : rewatchPlayMarker(row.id)),
      };
      const stateMedia = { ...media, source: row.source || media.source };
      // Sending it would undo the newer state on that server, and the next sync would then remove it from Plekt too.
      const settleSuperseded = async () => {
        logger(`Background Queue: ${media.title} (${id}) not sent, Plekt holds a newer ${isUnwatched ? "watched" : "unwatched"} state.`);
        cancelSupersededTrackerWriteIntents(id);
        await updateWatchSyncRetry(id, 0, 0, { skipInvalidate: true });
        await updateWatchTelemetry(id, settledSupersededTelemetry(row, action), { skipInvalidate: true });
        syncedCount++;
      };
      if (supersededByNewerState(row, stateMedia)) { await settleSuperseded(); continue; }

      const rowParsed = parseDispatchTelemetry(row);
      const descriptorsNeeded = activeDescriptors.filter((desc) => descriptorNeedsSync(row, rowParsed, desc, dispatchSource));
      const targetsStillNeeded = [...new Set(descriptorsNeeded.map((desc) => desc.target))];
      const retryTrakt = includeTrakt && (
        traktNeedsRetry(rowParsed, dispatchSource)
        || intentRetryIds.has(String(row.id))
      );
      if (retryTrakt) {
        targetsStillNeeded.push("trakt");
        // The failed write may have reached Trakt before its response was
        // lost, so the dispatcher checks Trakt history before adding again.
        if (!isUnwatched) media.traktRetryHistoryCheck = true;
      }
      if (targetsStillNeeded.length) media.syncTargets = targetsStillNeeded;
      // An automatic retry, not a user's choice of target: titles held on the Initial sync page still wait.
      media.trackerHoldApplies = true;
      if (descriptorsNeeded.some((desc) => desc.connectionId)) media.syncTargetConnections = descriptorsNeeded;
      // A scheduled import whose first send did not finish keeps the rule it was imported under.
      if (/_scheduled_library_history/.test(JSON.stringify(row.watch_provenance ?? ""))) media.leftOutConnectionIds = leftOutForOlderWatch(row.watched_at);
      const isLibraryCurrent = await authorizeQueuedLibraryWatch(media, config);
      if (!isLibraryCurrent) {
        if (stillCurrent()) {
          deferPendingLibraryWatchBackoff(row, Date.now());
        }
        continue;
      }
      if (libraryDeferrals.has(String(row.id))) clearPendingLibraryDeferral(row.id);
      const dispatchConfig = config.libraryMonitoring ? await loadMediaConfig() : config;

      logger(`Background Queue: retrying/dispatching sync for ${media.title} (${id})...`);
      if (isAuthoritativeRestoreActive() || isManagedMovePaused()) return;
      // A snapshot and its playstate promotion must stay together even when
      // another process handles a newer manual action at the same time.
      const promoted = db.transaction(() => {
        if (!stillCurrent() || !isLibraryCurrent()) return false;
        if (supersededByNewerState(row, stateMedia)) return "superseded";
        upsertPlaystateForMediaSync(stateMedia, isUnwatched ? "unwatched" : "watched", row.watched_at);
        return true;
      }).immediate();
      if (promoted === "superseded") { await settleSuperseded(); continue; }
      if (!promoted || !stillCurrent() || !isLibraryCurrent()) continue;
      const shouldDefer = () => !stillCurrent() || !isLibraryCurrent() || Boolean(oppositePlaystate(row, stateMedia));
      const summary = await (isUnwatched
        ? syncMediaUnplayedPlaystate(media, dispatchConfig, loopStore, { shouldDefer })
        : syncMediaPlaystate(media, dispatchConfig, loopStore, { shouldDefer })).catch((error) => ({
        skipped: false,
        status: "error",
        details: `Outbound sync failed: ${error.message || String(error)}`,
        targetStates: [],
      }));
      // Trakt no longer applies to a waiting row (disconnected, or the play came from it): close the line, or it waits forever.
      if (retryTrakt && !isManagedMovePaused() && !(summary.targetStates || []).some((entry) => entry.target === "trakt")
        && rowParsed.targets.some((entry) => entry.target === "trakt" && isWaitingDetail(entry.detail))) {
        summary.targetStates = [...(summary.targetStates || []), { target: "trakt", status: "skipped", decision: TARGET_DECISIONS.SKIPPED_BY_POLICY, detail: "Not needed on Trakt" }];
      }
      if (!stillCurrent()) continue; // never overwrite a newer row's telemetry

      // Merge new per-connection target outcomes into existing telemetry without
      // overwriting sibling connections of the same platform.
      let merged = mergeTargetTelemetry(row, {
        origin: media.source,
        originConnectionId: row.source_connection_id || rowParsed.originConnectionId || "",
        originServerId: row.source_server_id || rowParsed.originServerId || "",
        action,
        media: media.title,
        loopCheck: "Passed",
        status: summary.status,
        details: summary.details || (isUnwatched ? "Manual unwatch state propagated; sync completed." : "Manual watch state propagated; sync completed."),
        ingestPath: rowParsed.ingestPath || row.watch_provenance?.ingest_path || "",
        sourceEvent: rowParsed.sourceEvent || row.watch_provenance?.event || "",
        targets: summary.targetStates || [],
        retry: null,
      });

      if (!isManagedMovePaused()) {
        merged = closeWaitingLines(merged, summary.status, (target) => activeDescriptors.some((desc) => desc.target === target && descriptorNeedsSync(row, merged.structured, desc, dispatchSource)));
      }

      const previousRetryCount = Number(row.sync_retry_count || 0);
      const allSyncedNow = (activeDescriptors.length > 0 || includeTrakt)
        && activeDescriptors.every((desc) => !descriptorNeedsSync(row, merged.structured, desc, dispatchSource))
        && !(includeTrakt && traktNeedsRetry(merged.structured, dispatchSource));
      let terminal = false;
      let finalTelemetry = { text: merged.text, json: merged.json };
      if (allSyncedNow) {
        await updateWatchSyncRetry(id, 0, 0, { skipInvalidate: true });
      } else {
        const nextCount = previousRetryCount + 1;
        terminal = nextCount >= SYNC_RETRY_MAX_ATTEMPTS;
        await updateWatchSyncRetry(id, nextCount, Date.now() + syncRetryDelayMs(nextCount), { skipInvalidate: true });
        const note = terminal
          ? `automatic retries exhausted after ${SYNC_RETRY_MAX_ATTEMPTS} attempts; use Retry Sync to try again.`
          : `attempt ${nextCount} of ${SYNC_RETRY_MAX_ATTEMPTS}; next automatic retry in ${Math.round(syncRetryDelayMs(nextCount) / 60_000)}m.`;
        if (terminal) {
          logger(`Background Queue: giving up on ${media.title} (${id}) after ${SYNC_RETRY_MAX_ATTEMPTS} attempts.`);
        }
        finalTelemetry = serializeDispatchTelemetry({
          ...merged.structured,
          retry: { count: nextCount, exhausted: terminal, note },
        });
      }

      await updateWatchTelemetry(id, finalTelemetry, { skipInvalidate: true });
      // Only log a sync_history row when the outcome is new information: the
      // first failed attempt, a success, or giving up. Identical failures on
      // every backoff step would otherwise flood the table.
      if (allSyncedNow || previousRetryCount === 0 || terminal) {
        await recordSyncHistory(media, summary, action);
      }
      syncedCount++;
        } catch (error) {
          logger(`Background Queue: failed to process ${row.title} (${row.id}): ${error.message || String(error)}`);
        } finally {
          releasePendingDispatch();
        }
      }
    });
  } catch (error) {
    logger(`Pending Queue dispatcher failed: ${error.message}`);
  }
  if (syncedCount) await invalidateHistoryDerivedCaches("syncPendingManualDispatches").catch(() => null);
  return syncedCount;
  } finally {
    sweep.inFlight = false;
  }
}
