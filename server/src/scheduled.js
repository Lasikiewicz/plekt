import crypto from "node:crypto";
import { shouldSyncResumeProgress, syncMediaProgress } from "./utils/syncOrchestrator.js";
import { mediaIsUpNextRailSeed } from "./utils/upNextSeedLedger.js";
import { isPlexLocalOnly, parsePlexMediaIds } from "./utils/parsers.js";
import { activeSyncOperation, clearSyncOperation, claimSyncOperation, isAuthoritativeRestoreActive, loadMediaConfig, loadRuntimeState, releaseSyncOperation, setRuntimeState, touchSyncOperation, RESTORE_KIND_BACKUP, RESTORE_KIND_FULL_SYNC, SYNC_OPERATION_FORCE, SYNC_OPERATION_SCHEDULED } from "./utils/configStore.js";
import { createLoopStore } from "./utils/loopStore.js";
import { watchedPlayedSyncEnabled } from "./utils/syncFlags.js";
import { isCronSyncPaused, loadWatchBackupRuntime } from "./utils/watchHistoryBackups.js";
import { executeForceSyncPlan } from "./utils/forceSyncExecutor.js";
import { isVerboseLogging } from "./utils/logVerbose.js";
import { loadTrackerWatchedDateIndex } from "./utils/mediaForceSync.js";
import { startUpNextProviderFeed, completeUpNextProviderFeed, failUpNextProviderFeed, listUpNextProviderFeedStates, redactUpNextProviderError, withUpNextFeedSeriesIdentity } from "./utils/upNextRepository.js";
import { refreshUpNextProviderFeeds } from "./utils/upNextProviderSync.js";
import { requestDueUpNextRetry, requestUpNextAutoSync } from "./utils/upNextAutoSync.js";
import { reconcileAvailableWatchedItems } from "./utils/libraryAvailabilitySync.js";
import { brandEnv } from "./utils/brandEnv.js";
import { createPerUserState } from "./utils/perUserState.js";
import { runDueUnwatchedPolls } from "./utils/unwatchedStatusPoll.js";
import { UP_NEXT_FAILED_FEED_RETRY_INTERVAL_MS } from "./utils/liveSessionCompletion.js";
import { buildProgressTelemetry, recordSyncHistory } from "./utils/syncHistoryTelemetry.js";
import { syncRecentlyWatchedFromPlex, syncRecentlyWatchedFromEmby, syncRecentlyWatchedFromJellyfin } from "./utils/recentWatchImport.js";
import { syncSiloPlaybackHistory } from "./utils/siloPlaybackSync.js";
import { reconcileSiloState } from "./utils/siloStateReconciler.js";
import { flushDeferredSiloWritebacks } from "./utils/siloWriteback.js";
import { getProviderLibrarySelection, resolveItemLibraryMembership } from "./utils/librarySelection.js";
import { excludeConnections, listEffectiveServerConnections } from "./utils/connectionConfig.js";
import { attachNativeProviderItemId } from "./utils/providerItemIds.js";
import { syncPendingManualDispatches } from "./utils/syncDispatchQueue.js";
import { createUpNextRemovalSnapshotRecorder, fetchWithUpNextRemovalSnapshot } from "./utils/upNextRemovalScan.js";
import { createSourceReport } from "./utils/syncSources.js";
import { resetAllUpNextRemovalSnapshotContinuity, resetUpNextRemovalSnapshotContinuity } from "./utils/upNextRemovalSnapshots.js";
import { corroborateRemovalCandidates, extractSnapshotItemMeta } from "./utils/upNextRemovalCorroboration.js";
import {
  applyConfirmedContinueWatchingRemoval,
  guardPlaybackProgressAgainstDismissal,
  processPendingUpNextRemovalJobs,
  runSerializedForUpNextItem,
  wasHiddenOnConnectionAfter,
} from "./utils/upNextRemovalPropagation.js";
import {
  resumePositionUnchanged,
  resumeProgressAuthorityTimestamp,
} from "./utils/resumeAuthority.js";
export { executeForceSyncPlan } from "./utils/forceSyncExecutor.js";
export {
  resumeProgressAuthorityTimestamp,
  resumeProgressBlockedByPlaystate,
} from "./utils/resumeAuthority.js";
import { rewatchResumeBlockReason, rewatchResumeBlocksStored } from "./utils/rewatchResume.js";
import { deletePlaybackProgress, getPlaybackProgressForMedia, getPlaystateForMedia, mediaToPlaybackProgressRecord, updatePlaybackProgressTelemetry, upsertPlaybackProgress } from "./utils/dataRepo.js";
import { loadLiveTrackingCache } from "./utils/liveTrackingCache.js";
import { withSeriesIdentity } from "./utils/seriesIdentity.js";
import { resolveOrderProgress } from "./utils/episodeOrderProgress.js";
import { UNPROVEN_PROGRESS } from "./utils/episodeOrderWatch.js";
import { drainManagedMove } from "./utils/managedProfileDrain.js";
import { isManagedMovePaused, isOwnMoveMark, managedMoveConnectionIds } from "./utils/managedProfilePause.js";
import { firstSyncLeftOut, initialSyncHoldsScheduledSync } from "./utils/initialSyncStore.js";
import { setupImportIsPlektOnly } from "./utils/onboardingImportCoordinator.js";
// Provider feed snapshots are complete; only canonical resume propagation is
// bounded so a large Continue Watching list cannot create an outbound burst.
const SCHEDULED_RESUME_SYNC_LIMIT = 50;
// Cadence for background catch-up library syncs (recently watched & continue watching lists).
// These serve as backstops for events missed by webhooks/live session tracking, so they
// do not need to run on every 1-minute tick.
const CATCHUP_SYNC_INTERVAL_MS = Number(process.env.CATCHUP_SYNC_INTERVAL_MS || process.env.CATCHUP_SYNC_INTERVAL || 15 * 60 * 1000);
const catchupCadence = createPerUserState(() => ({ lastCatchupSyncAt: 0, watchedPaused: false }));

function failedUpNextProvidersDue(now = Date.now()) {
  const providers = new Set();
  for (const feed of listUpNextProviderFeedStates()) {
    if (!["failed", "partial"].includes(String(feed?.status || "").toLowerCase())) continue;
    const updatedAt = Number(feed?.updated_at || 0);
    if (!updatedAt || now - updatedAt < UP_NEXT_FAILED_FEED_RETRY_INTERVAL_MS) continue;
    const provider = String(feed?.provider || "").trim().toLowerCase();
    if (["plex", "emby", "jellyfin"].includes(provider)) providers.add(provider);
  }
  return [...providers];
}

function isRealConnectionId(provider = "", connectionId = "") {
  const clean = String(connectionId || "").trim();
  return Boolean(clean && clean.toLowerCase() !== `legacy:${String(provider || "").trim().toLowerCase()}`);
}

function effectiveScheduledConnections(config = {}, provider = "") {
  const listed = listEffectiveServerConnections(config, { provider });
  if (listed.length) return listed;
  const section = config?.[provider];
  if (!section || section.disabled || !section.baseUrl) return [];
  if (provider === "plex") {
    if (!section.token) return [];
  } else if (!((section.apiKey || section.api_key || section.token) && (section.userId || section.profileId))) {
    return [];
  }
  const connId = String(section.connectionId || `legacy:${provider}`).trim();
  return [{
    ...section,
    connectionId: connId,
    provider,
    isPrimary: true,
    isLegacy: !isRealConnectionId(provider, connId),
  }];
}

// The connections this run may read. Skipped ones stay in the config, which is also the list
// of servers that receive what the others report.
function scheduledSources(config, provider, excludedConnectionIds = []) {
  return excludeConnections(effectiveScheduledConnections(config, provider), excludedConnectionIds);
}

// Every connection of a provider shares one stored Up Next feed. Storing a feed read from
// only some of them would drop the skipped server's items, so the stored feed is left alone.
function readsWholeProvider(config, provider, excludedConnectionIds = []) {
  return scheduledSources(config, provider, excludedConnectionIds).length === effectiveScheduledConnections(config, provider).length;
}

async function retryFailedUpNextProviderFeeds(config, logger = console.log) {
  const providers = failedUpNextProvidersDue().filter((provider) => effectiveScheduledConnections(config, provider).length > 0);
  if (!providers.length) return 0;
  logger(`Scheduled Sync: retrying failed Up Next connection(s): ${providers.join(", ")} (interval: ${UP_NEXT_FAILED_FEED_RETRY_INTERVAL_MS / 60000}m)...`);
  const results = await refreshUpNextProviderFeeds({ config, providers });
  const failed = results.filter((result) => result?.status === "failed").length;
  logger(`Scheduled Sync: retried ${results.length} Up Next feed(s); ${failed} still unavailable.`);
  return results.length;
}

function ticksToMilliseconds(value) {
  const ticks = Number(value || 0);
  return Number.isFinite(ticks) && ticks > 0 ? Math.round(ticks / 10000) : 0;
}

function millisecondsFrom(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function epochMsFromSeconds(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? Math.round(number * 1000) : 0;
}

function timestampMsFromDate(value = "") {
  const date = new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? time : 0;
}

function progressPercent(positionMs = 0, durationMs = 0) {
  if (!durationMs) return 0;
  return Math.max(0, Math.min(100, (Number(positionMs || 0) / Number(durationMs || 1)) * 100));
}

export function mediaFromPlexResumableItem(item = {}, conn = null) {
  const type = item.type === "episode" ? "episode" : "movie";
  const positionMs = millisecondsFrom(item.viewOffset);
  const durationMs = millisecondsFrom(item.duration);
  const season = item.parentIndex != null ? Number(item.parentIndex) : null;
  const episode = item.index != null ? Number(item.index) : null;
  const realConnId = conn && isRealConnectionId("plex", conn.connectionId) ? String(conn.connectionId).trim() : "";
  const serverId = String(conn?.serverId || "").trim();
  const base = {
    title: type === "episode"
      ? `${item.grandparentTitle || item.title || "Unknown Show"} - S${String(season ?? "?").padStart(2, "0")}E${String(episode ?? "?").padStart(2, "0")}`
      : item.title || "Unknown Movie",
    type,
    source: "plex",
    ...(realConnId ? { sourceConnectionId: realConnId } : {}),
    ...(serverId ? { sourceServerId: serverId } : {}),
    season,
    episode,
    // Episodes carry their own tmdb/tvdb guid, distinct from the show's -
    // prefer the grandparent (series) guid so resume progress keys on the
    // same show identity every other ingestion path resolves.
    ids: parsePlexMediaIds(item, type),
    ...(type === "episode" ? {
      showTitle: item.grandparentTitle || item.parentTitle || null,
      show_title: item.grandparentTitle || item.parentTitle || null,
    } : {}),
    episodeTitle: type === "episode" ? item.title : null,
    providerItemId: item.ratingKey || null,
    providerItems: { plex: item.ratingKey ? [String(item.ratingKey)] : [] },
    seriesItemId: item.grandparentRatingKey || item.parentRatingKey || null,
    seriesProviderItemId: item.grandparentRatingKey || item.parentRatingKey || null,
    positionMs,
    offsetMs: positionMs,
    durationMs,
    progress: progressPercent(positionMs, durationMs),
    updatedAt: epochMsFromSeconds(item.lastViewedAt || item.viewedAt || item.updatedAt),
    isValid: true,
  };
  return item.ratingKey && (realConnId || serverId)
    ? attachNativeProviderItemId(base, "plex", String(item.ratingKey), { connectionId: realConnId, serverId })
    : base;
}

function embyLikeResumeUpdatedAt(item = {}) {
  return timestampMsFromDate(
    item.UserData?.LastPlayedDate ||
      item.UserData?.PlayedDate ||
      item.UserData?.DatePlayed ||
      item.LastPlayedDate ||
      item.PlayedDate ||
      item.DatePlayed,
  );
}

export function mediaFromEmbyLikeResumableItem(item = {}, source = "emby", normalizeProviderIds = (ids) => ids || {}, conn = null) {
  // Episode provider IDs are often episode-scoped. Cross-server lookup first
  // resolves the series and then selects SxxExx, so retain the series IDs too.
  const ids = normalizeProviderIds(
    item.Type === "Episode"
      ? { ...(item.ProviderIds || {}), ...(item.SeriesProviderIds || {}) }
      : (item.ProviderIds || {}),
  );
  const type = item.Type === "Episode" ? "episode" : "movie";
  const season = item.ParentIndexNumber != null ? Number(item.ParentIndexNumber) : null;
  const episode = item.IndexNumber != null ? Number(item.IndexNumber) : null;
  const positionMs = ticksToMilliseconds(item.UserData?.PlaybackPositionTicks || item.PlaybackPositionTicks || item.PositionTicks);
  const durationMs = ticksToMilliseconds(item.RunTimeTicks || item.DurationTicks);
  const realConnId = conn && isRealConnectionId(source, conn.connectionId) ? String(conn.connectionId).trim() : "";
  const serverId = String(conn?.serverId || "").trim();
  const base = {
    title: type === "episode"
      ? `${item.SeriesName || item.ParentName || item.Name || "Unknown Show"} - S${String(season ?? "?").padStart(2, "0")}E${String(episode ?? "?").padStart(2, "0")}`
      : item.Name || item.Title || "Unknown Movie",
    type,
    source,
    ...(realConnId ? { sourceConnectionId: realConnId } : {}),
    ...(serverId ? { sourceServerId: serverId } : {}),
    season,
    episode,
    ids: {
      imdb: ids.imdb || undefined,
      tmdb: ids.tmdb || undefined,
      tvdb: ids.tvdb || undefined,
    },
    ...(type === "episode" ? {
      showTitle: item.SeriesName || item.ParentName || null,
      show_title: item.SeriesName || item.ParentName || null,
    } : {}),
    episodeTitle: type === "episode" ? item.Name : null,
    providerItemId: item.Id || null,
    providerItems: { [source]: item.Id ? [String(item.Id)] : [] },
    seriesItemId: item.SeriesId || item.ParentId || null,
    seriesProviderItemId: item.SeriesId || item.ParentId || null,
    positionMs,
    offsetMs: positionMs,
    durationMs,
    progress: progressPercent(positionMs, durationMs),
    updatedAt: embyLikeResumeUpdatedAt(item),
    isValid: true,
  };
  return item.Id && (realConnId || serverId)
    ? attachNativeProviderItemId(base, source, String(item.Id), { connectionId: realConnId, serverId })
    : base;
}

// Resume progress is re-evaluated on every tick, so an item that is correctly
// skipped repeats the same line every minute indefinitely. Remember the last
// outcome per item and only log when it actually changes.
const lastResumeOutcome = new Map();
export function sortScheduledResumeCandidates(candidates) {
  return candidates.sort((a, b) => Number(b.media.updatedAt || 0) - Number(a.media.updatedAt || 0));
}
const LAST_RESUME_OUTCOME_MAX = 500;

function logResumeSkip(logger, media, outcome) {
  const key = `${media.source}|${media.title}|${media.season ?? ""}|${media.episode ?? ""}`;
  if (lastResumeOutcome.get(key) === outcome) return;
  if (lastResumeOutcome.size >= LAST_RESUME_OUTCOME_MAX) lastResumeOutcome.clear();
  lastResumeOutcome.set(key, outcome);
  logger(`Resume Sync: ${media.title} from ${media.source} -> skipped (${outcome})`);
}

function clearResumeOutcome(media) {
  lastResumeOutcome.delete(`${media.source}|${media.title}|${media.season ?? ""}|${media.episode ?? ""}`);
}

async function fetchAndRecordUpNextFeed(provider, feedKind, fetchItems, logger = console.log, providerConfig = null, { store = true } = {}) {
  if (isAuthoritativeRestoreActive()) return [];
  if (!store) return fetchItems();
  const generation = startUpNextProviderFeed(provider, feedKind);
  try {
    const items = await fetchItems();
    const storedItems = await withUpNextFeedSeriesIdentity(provider, items, providerConfig);
    if (isAuthoritativeRestoreActive()) return [];
    completeUpNextProviderFeed(provider, feedKind, generation, storedItems);
    return items;
  } catch (error) {
    failUpNextProviderFeed(provider, feedKind, generation, error);
    logger(`${provider} ${feedKind} feed failed: ${redactUpNextProviderError(error)}`);
    throw error;
  }
}

async function syncResumableMedia(media, config, loopStore, logger = console.log, conn = null) {
  // Resolve the media server's native series handle before checking or writing
  // progress. Without this, an episode-level IMDb/TVDB id can create a second
  // row for the same SxxExx item before the scheduled feed has a chance to
  // reconcile it.
  media = await withSeriesIdentity(media, config, {
    connectionId: media.sourceConnectionId || "",
    serverId: media.sourceServerId || "",
    ...(conn ? { providerConfig: conn } : {}),
  });
  if (isAuthoritativeRestoreActive()) return false;
  // A position Plembfin itself wrote to put this item on the provider's
  // Continue Watching rail is not something the user watched. It is above the
  // resume threshold by design, so only the ledger can tell them apart.
  if (mediaIsUpNextRailSeed(media)) {
    logResumeSkip(logger, media, "Legacy Up Next rail seed, not real playback");
    return false;
  }
  if (!shouldSyncResumeProgress(media)) {
    logResumeSkip(logger, media, "not actionable");
    return false;
  }
  if (setupImportIsPlektOnly()) {
    logResumeSkip(logger, media, "setup: waiting for Continue");
    return false;
  }

  // The feed gives the server's own episode numbers.
  const proven = await resolveOrderProgress(media, config, () => null);
  if (!proven) {
    logResumeSkip(logger, media, UNPROVEN_PROGRESS);
    return false;
  }
  media = proven;

  return runSerializedForUpNextItem(media, async () => {
    const [existingPlaystate, existingProgress] = await Promise.all([
      getPlaystateForMedia(media).catch(() => null),
      getPlaybackProgressForMedia(media).catch(() => null),
    ]);
    const incomingResumeUpdatedAt = Number(media.updatedAt || 0);
    const resumeUpdatedAt = resumeProgressAuthorityTimestamp(existingProgress, media);

    // After an authoritative restore, ignore resume positions whose app-side timestamp predates
    // the restore — they are pre-restore state the backup has already superseded.
    const lastRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
    if (lastRestoreAt && incomingResumeUpdatedAt > 0 && incomingResumeUpdatedAt <= lastRestoreAt) {
      logResumeSkip(logger, media, "pre-restore resume position");
      return false;
    }

    const playstateBlockReason = rewatchResumeBlockReason(media, existingPlaystate, resumeUpdatedAt);
    if (playstateBlockReason) {
      // Reject this stale candidate, but do not let it erase a newer position
      // already stored in Plembfin. Only canonical state that also outranks the
      // stored row is allowed to clear that row.
      if (isAuthoritativeRestoreActive()) return false;
      if (rewatchResumeBlocksStored(media, existingPlaystate, existingProgress)) {
        await deletePlaybackProgress(media).catch(() => null);
      }
      logResumeSkip(logger, media, playstateBlockReason);
      return false;
    }

    const progressUpdatedAt = Number(existingProgress?.updated_at || 0);

    if (existingProgress && incomingResumeUpdatedAt <= 0 && resumePositionUnchanged(existingProgress, media)) {
      logResumeSkip(logger, media, "unchanged resume progress without timestamp");
      return false;
    }

    if (existingProgress && incomingResumeUpdatedAt > 0 && progressUpdatedAt >= incomingResumeUpdatedAt) {
      logResumeSkip(logger, media, "stale resume progress");
      return false;
    }

    const dismissalGuard = guardPlaybackProgressAgainstDismissal(media, {
      sourceUpdatedAt: incomingResumeUpdatedAt,
      hasRealProgress: true,
    });
    if (!dismissalGuard.allowed) {
      logResumeSkip(logger, media, `dismissed (${dismissalGuard.reason})`);
      return false;
    }

    const progressRecord = mediaToPlaybackProgressRecord(media, media.source);
    if (isAuthoritativeRestoreActive()) return false;
    await upsertPlaybackProgress({
      ...progressRecord,
      sync_dispatch_telemetry: buildProgressTelemetry(media, {
        skipped: false,
        status: "pending",
        details: "Resume propagation queued from server continue-watching list",
        targetStates: [],
      }),
    }).catch((error) => {
      logger(`Resume Sync: failed to store progress for ${media.title}: ${error.message}`);
    });

    let summary;
    try {
      summary = await syncMediaProgress(media, config, loopStore);
    } catch (error) {
      summary = {
        status: "error",
        details: `Resume propagation failed: ${error.message || String(error)}`,
        skipped: false,
        targetStates: [],
      };
    }

    await updatePlaybackProgressTelemetry(progressRecord, buildProgressTelemetry(media, summary)).catch(() => null);
    await recordSyncHistory(media, summary, "progress");
    clearResumeOutcome(media);
    logger(`Resume Sync: ${media.title} from ${media.source} -> ${summary.status}`);
    return summary.status === "success" || summary.status === "partial";
  });
}

function providerLibraryEnforced(config = {}, provider = "", conn = null) {
  const section = config?.[provider];
  return Boolean(
    config?.libraryMonitoring
      || conn?.libraryMonitoringEnforced
      || Array.isArray(conn?.monitoredLibraryIds)
      || section?.libraryMonitoringEnforced
      || Array.isArray(section?.monitoredLibraryIds),
  );
}

function providerLibrarySelectionForConn(config = {}, provider = "", conn = null) {
  const connId = String(conn?.connectionId || "").trim();
  const lookupKey = connId && config?.connections?.[connId] ? connId : provider;
  return getProviderLibrarySelection(config, lookupKey);
}

async function filterMonitoredFeedItems(provider, config, items = [], conn = null) {
  if (!providerLibraryEnforced(config, provider, conn)) return items;
  if (!providerLibrarySelectionForConn(config, provider, conn).hasSelectedLibraries) return [];
  const connId = String(conn?.connectionId || "").trim();
  const realConnId = isRealConnectionId(provider, connId) ? connId : "";
  const allowed = [];
  for (const item of items) {
    const decision = await resolveItemLibraryMembership(provider, config, item, {
      ...(realConnId ? { connectionId: realConnId } : {}),
      lane: "sync",
    });
    if (decision.allowed) allowed.push(item);
  }
  return allowed;
}

async function fetchCombinedProviderFeed(provider, feedKind, connections, config, fetchForConn, logger, report = null) {
  const entries = [];
  let anySucceeded = false;
  let lastError = null;
  let firstSuccessConn = null;
  for (const conn of connections) {
    if (providerLibraryEnforced(config, provider, conn) && !providerLibrarySelectionForConn(config, provider, conn).hasSelectedLibraries) {
      logger(`${provider}${conn.serverName ? ` (${conn.serverName})` : ""}: skipped ${feedKind} sync (no monitored libraries selected).`);
      continue;
    }
    try {
      const items = await fetchForConn(conn);
      const monitored = await filterMonitoredFeedItems(provider, config, items, conn);
      anySucceeded = true;
      if (!firstSuccessConn) firstSuccessConn = conn;
      for (const item of monitored) entries.push({ item, conn });
    } catch (error) {
      lastError = error;
      report?.error(conn.connectionId, error);
      logger(`${provider}${conn.serverName ? ` (${conn.serverName})` : ""} ${feedKind} sync failed: ${error.message}`);
    }
  }
  if (!anySucceeded && lastError) throw lastError;
  return { entries, providerConfig: firstSuccessConn || connections[0] || config?.[provider] };
}

async function processRemovalCandidateBatches(batches, config, logger = console.log) {
  if (!batches.length || config?.upNextSync?.enabled === false || isAuthoritativeRestoreActive()) return;
  for (const { provider, conn, candidates } of batches) {
    const { confirmed } = await corroborateRemovalCandidates({ provider, conn, candidates, config }).catch(() => ({ confirmed: [] }));
    for (const item of confirmed) {
      await applyConfirmedContinueWatchingRemoval({ ...item, config, logger, dispatchNow: !setupImportIsPlektOnly(), lane: "sync" })
        .catch((error) => logger(`Continue watching removal sync error (${provider}): ${error?.message || error}`));
    }
  }
}

async function withScheduledNativeResumeSnapshot(provider, conn, config, endpoint, fetchItems, { onCandidates = null } = {}) {
  if (config?.upNextSync?.enabled === false) return fetchItems(null);
  const providerConfig = conn || config?.[provider] || {};
  const library = providerLibrarySelectionForConn(config, provider, providerConfig);
  let accountId = provider === "plex"
    ? String(providerConfig.accountId || providerConfig.remoteUserId || "")
    : String(providerConfig.userId || providerConfig.profileId || providerConfig.remoteUserId || "");
  if (provider === "plex" && !accountId) {
    try {
      const { resolvePlexAccountId } = await import("./utils/plexClient.js");
      accountId = String(await resolvePlexAccountId(providerConfig) ?? "");
    } catch { /* use the token fingerprint below when account resolution is unavailable */ }
  }
  if (provider === "plex" && !accountId) {
    accountId = `token:${crypto.createHash("sha256").update(String(providerConfig.token || "")).digest("hex")}`;
  }
  let server = String(providerConfig.serverId || "");
  if (!server) {
    try {
      const url = new URL(String(providerConfig.baseUrl || ""));
      server = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    } catch { server = "unknown-server"; }
  }
  return fetchWithUpNextRemovalSnapshot({
    provider,
    connectionId: String(providerConfig.connectionId || `legacy:${provider}`),
    scope: {
      accountId: accountId || "unknown-account",
      server,
      librarySelection: [...(library.selectedIds || [])].map(String).sort(),
      endpoint,
    },
    fetchItems,
    extractItemMeta: (rawItem) => extractSnapshotItemMeta(provider, rawItem),
    onCandidates,
  });
}

async function syncRecentlyResumableFromPlex(config, loopStore, logger = console.log, { waitForPropagationGate = null, excludedConnectionIds = [], report = null } = {}) {
  if (!watchedPlayedSyncEnabled()) {
    logger("Plex resume library sync is disabled.");
    return 0;
  }
  const connections = scheduledSources(config, "plex", excludedConnectionIds);
  if (!connections.length) return 0;

  let syncedCount = 0;
  try {
    const { fetchPlexContinueWatchingItems } = await import("./utils/plexClient.js");
    let combinedEntries = [];
    const pendingCandidateBatches = [];
    await fetchAndRecordUpNextFeed(
      "plex",
      "resume",
      async () => {
        const result = await fetchCombinedProviderFeed(
          "plex",
          "resume",
          connections,
          config,
          async (conn) => withScheduledNativeResumeSnapshot(
            "plex",
            conn,
            config,
            "/hubs/continueWatching",
            (onNativeSnapshot) => fetchPlexContinueWatchingItems(conn, { limit: 0, onNativeSnapshot }),
            { onCandidates: (candidates) => pendingCandidateBatches.push({ provider: "plex", conn, candidates }) },
          )
            .then((items) => items.filter((item) => !isPlexLocalOnly(item))),
          logger,
          report,
        );
        combinedEntries = result.entries;
        await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
        return combinedEntries.map((entry) => entry.item);
      },
      logger,
      connections[0],
      { store: readsWholeProvider(config, "plex", excludedConnectionIds) },
    );
    await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
    const propagationItems = combinedEntries.filter(({ item, conn }) => !isOwnMoveMark(conn.connectionId, item)).slice(0, SCHEDULED_RESUME_SYNC_LIMIT);
    logger(`Plex: fetched ${combinedEntries.length} Continue Watching item(s); propagating the newest ${propagationItems.length}.`);
    if (typeof waitForPropagationGate === "function") return await waitForPropagationGate(propagationItems.map(({ item, conn }) => ({ media: mediaFromPlexResumableItem(item, conn), conn })));
    for (const { item, conn } of propagationItems) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      if (await syncResumableMedia(mediaFromPlexResumableItem(item, conn), config, loopStore, logger, conn)) {
        syncedCount++;
        report?.resumed(conn.connectionId, 1);
      }
    }
  } catch (error) {
    logger(`Plex resume sync failed: ${error.message}`);
  }
  return syncedCount;
}

async function syncRecentlyResumableFromEmby(config, loopStore, logger = console.log, { waitForPropagationGate = null, excludedConnectionIds = [], report = null } = {}) {
  if (!watchedPlayedSyncEnabled()) {
    logger("Emby resume library sync is disabled.");
    return 0;
  }
  const connections = scheduledSources(config, "emby", excludedConnectionIds);
  if (!connections.length) return 0;

  let syncedCount = 0;
  try {
    const { fetchEmbyResumableItems } = await import("./utils/embyClient.js");
    const { normalizeProviderIds } = await import("./utils/parsers.js");
    let combinedEntries = [];
    const pendingCandidateBatches = [];
    await fetchAndRecordUpNextFeed(
      "emby",
      "resume",
      async () => {
        const result = await fetchCombinedProviderFeed(
          "emby",
          "resume",
          connections,
          config,
          (conn) => withScheduledNativeResumeSnapshot(
            "emby",
            conn,
            config,
            `/Users/${conn.userId}/Items/Resume`,
            (onNativeSnapshot) => fetchEmbyResumableItems(conn, { limit: 0, onNativeSnapshot }),
            { onCandidates: (candidates) => pendingCandidateBatches.push({ provider: "emby", conn, candidates }) },
          ),
          logger,
          report,
        );
        combinedEntries = result.entries;
        await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
        combinedEntries = combinedEntries.filter(({ item, conn }) => {
          if (!item?._plektFromEmbyFallback) return true;
          const media = mediaFromEmbyLikeResumableItem(item, "emby", normalizeProviderIds, conn);
          const connId = conn?.connectionId || "legacy:emby";
          if (!wasHiddenOnConnectionAfter("emby", connId, media, Number(media?.updatedAt || 0))) return true;
          logger(`Emby: skipping stale IsResumable fallback ghost for "${media?.title || item?.Name || item?.Id}" (hidden after last play).`);
          return false;
        });
        return combinedEntries.map((entry) => entry.item);
      },
      logger,
      connections[0],
      { store: readsWholeProvider(config, "emby", excludedConnectionIds) },
    );
    await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
    const propagationItems = combinedEntries.slice(0, SCHEDULED_RESUME_SYNC_LIMIT);
    logger(`Emby: fetched ${combinedEntries.length} Continue Watching item(s); propagating the newest ${propagationItems.length}.`);
    if (typeof waitForPropagationGate === "function") return await waitForPropagationGate(propagationItems.map(({ item, conn }) => ({ media: mediaFromEmbyLikeResumableItem(item, "emby", normalizeProviderIds, conn), conn })));
    for (const { item, conn } of propagationItems) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      if (await syncResumableMedia(mediaFromEmbyLikeResumableItem(item, "emby", normalizeProviderIds, conn), config, loopStore, logger, conn)) {
        syncedCount++;
        report?.resumed(conn.connectionId, 1);
      }
    }
  } catch (error) {
    logger(`Emby resume sync failed: ${error.message}`);
  }
  return syncedCount;
}

async function syncRecentlyResumableFromJellyfin(config, loopStore, logger = console.log, { waitForPropagationGate = null, excludedConnectionIds = [], report = null } = {}) {
  if (!watchedPlayedSyncEnabled()) {
    logger("Jellyfin resume library sync is disabled.");
    return 0;
  }
  const connections = scheduledSources(config, "jellyfin", excludedConnectionIds);
  if (!connections.length) return 0;

  let syncedCount = 0;
  try {
    const { fetchJellyfinResumableItems } = await import("./utils/jellyfinClient.js");
    const { normalizeProviderIds } = await import("./utils/parsers.js");
    let combinedEntries = [];
    const pendingCandidateBatches = [];
    await fetchAndRecordUpNextFeed(
      "jellyfin",
      "resume",
      async () => {
        const result = await fetchCombinedProviderFeed(
          "jellyfin",
          "resume",
          connections,
          config,
          (conn) => withScheduledNativeResumeSnapshot(
            "jellyfin",
            conn,
            config,
            `/Users/${conn.userId}/Items/Resume`,
            (onNativeSnapshot) => fetchJellyfinResumableItems(conn, { limit: 0, onNativeSnapshot }),
            { onCandidates: (candidates) => pendingCandidateBatches.push({ provider: "jellyfin", conn, candidates }) },
          ),
          logger,
          report,
        );
        combinedEntries = result.entries;
        await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
        return combinedEntries.map((entry) => entry.item);
      },
      logger,
      connections[0],
      { store: readsWholeProvider(config, "jellyfin", excludedConnectionIds) },
    );
    await processRemovalCandidateBatches(pendingCandidateBatches.splice(0), config, logger);
    const propagationItems = combinedEntries.slice(0, SCHEDULED_RESUME_SYNC_LIMIT);
    logger(`Jellyfin: fetched ${combinedEntries.length} Continue Watching item(s); propagating the newest ${propagationItems.length}.`);
    if (typeof waitForPropagationGate === "function") return await waitForPropagationGate(propagationItems.map(({ item, conn }) => ({ media: mediaFromEmbyLikeResumableItem(item, "jellyfin", normalizeProviderIds, conn), conn })));
    for (const { item, conn } of propagationItems) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      if (await syncResumableMedia(mediaFromEmbyLikeResumableItem(item, "jellyfin", normalizeProviderIds, conn), config, loopStore, logger, conn)) {
        syncedCount++;
        report?.resumed(conn.connectionId, 1);
      }
    }
  } catch (error) {
    logger(`Jellyfin resume sync failed: ${error.message}`);
  }
  return syncedCount;
}

async function syncRecentlyNextUpFromEmby(config, logger = console.log, { excludedConnectionIds = [], report = null } = {}) {
  if (!watchedPlayedSyncEnabled() || !readsWholeProvider(config, "emby", excludedConnectionIds)) return 0;
  const connections = scheduledSources(config, "emby", excludedConnectionIds);
  if (!connections.length) return 0;
  try {
    const { fetchEmbyNextUpItems } = await import("./utils/embyClient.js");
    const raw = await fetchAndRecordUpNextFeed(
      "emby",
      "next_up",
      async () => {
        const result = await fetchCombinedProviderFeed(
          "emby",
          "next_up",
          connections,
          config,
          (conn) => fetchEmbyNextUpItems(conn, { limit: 0 }),
          logger,
          report,
        );
        return result.entries.map((entry) => entry.item);
      },
      logger,
      connections[0],
    );
    logger(`Emby: fetched ${raw.length} next-up observation(s).`);
    return raw.length;
  } catch (error) {
    logger(`Emby next-up sync failed: ${error.message}`);
    return 0;
  }
}

async function syncRecentlyNextUpFromJellyfin(config, logger = console.log, { excludedConnectionIds = [], report = null } = {}) {
  if (!watchedPlayedSyncEnabled() || !readsWholeProvider(config, "jellyfin", excludedConnectionIds)) return 0;
  const connections = scheduledSources(config, "jellyfin", excludedConnectionIds);
  if (!connections.length) return 0;
  try {
    const { fetchJellyfinNextUpItems } = await import("./utils/jellyfinClient.js");
    const raw = await fetchAndRecordUpNextFeed(
      "jellyfin",
      "next_up",
      async () => {
        const result = await fetchCombinedProviderFeed(
          "jellyfin",
          "next_up",
          connections,
          config,
          (conn) => fetchJellyfinNextUpItems(conn, { limit: 0 }),
          logger,
          report,
        );
        return result.entries.map((entry) => entry.item);
      },
      logger,
      connections[0],
    );
    logger(`Jellyfin: fetched ${raw.length} Next Up item(s).`);
    return raw.length;
  } catch (error) {
    logger(`Jellyfin Next Up sync failed: ${error.message}`);
    return 0;
  }
}

async function runScheduledSyncCore(logger = console.log, { forceCatchup = false, excludedConnectionIds = [] } = {}) {
  const trace = forceCatchup || isVerboseLogging() ? logger : () => {};
  if (isAuthoritativeRestoreActive()) {
    trace("Scheduled Sync: skipped because an authoritative watch-history restore is active.");
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true };
  }
  if (isCronSyncPaused()) {
    trace("Scheduled Sync: skipped because cron sync is paused (likely due to restore in progress).");
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true };
  }
  if (initialSyncHoldsScheduledSync()) {
    trace("Scheduled Sync: skipped because initial sync is not complete yet.");
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true, reason: "initial-sync-hold" };
  }

  trace("Scheduled Sync: starting background sync workflow...");
  const runtime = await loadRuntimeState();

  // Stale operation recovery happens before the scheduler claims this lock.
  // Once this wrapper owns the scheduled marker, the core must not clear
  // another operation's state directly.
  // so it is NEVER un-blocked here â€” that prevents the cron from running mid-push and re-importing
  const operation = activeSyncOperation(runtime);
  const blockingOperation = operation && operation.kind !== SYNC_OPERATION_SCHEDULED;
  if (runtime.rebuildActive === true || runtime.forceSyncActive === true || runtime.restoreSyncActive === true || blockingOperation) {
    trace("Scheduled Sync: skipped because a database rebuild, force sync, or authoritative restore is currently active.");
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true };
  }
  const config = await loadMediaConfig();
  if (config?.upNextSync?.enabled === false) {
    try {
      resetAllUpNextRemovalSnapshotContinuity();
    } catch { /* snapshot continuity reset must not interrupt scheduled sync */ }
  }
  const loopStore = createLoopStore();
  // After a managed-user move, the changes that waited go out before anything is read back from the servers.
  if (!(await drainManagedMove(config, loopStore, logger))) return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true, reason: "managed-move-draining" };

  const plexActive = scheduledSources(config, "plex", excludedConnectionIds).length > 0;
  const embyActive = scheduledSources(config, "emby", excludedConnectionIds).length > 0;
  const jellyfinActive = scheduledSources(config, "jellyfin", excludedConnectionIds).length > 0;
  // Silo also delivers held writes below, which a skipped server still receives.
  const siloActive = effectiveScheduledConnections(config, "silo").length > 0;

  const report = createSourceReport(["plex", "emby", "jellyfin", "silo"]
    .flatMap((provider) => scheduledSources(config, provider, excludedConnectionIds)));
  const hasConfiguredSources = plexActive || embyActive || jellyfinActive || siloActive || excludedConnectionIds.length > 0;

  if (!hasConfiguredSources) {
    trace("Scheduled Sync: skipped; no active configured media servers were found.");
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true };
  }

  await setRuntimeState({ lastCronExecution: Date.now() }).catch(() => null);
  await runDueUnwatchedPolls({ config, loopStore, plexActive, embyActive, jellyfinActive, logger, trace, excludedConnectionIds });

  let plexSynced = 0;
  let embySynced = 0;
  let jellyfinSynced = 0;
  let siloSynced = 0;
  let plexResumeSynced = 0;
  let embyResumeSynced = 0;
  let jellyfinResumeSynced = 0;
  let siloResumeSynced = 0;
  let siloWritebacksFlushed = 0;
  let siloReconciled = 0;
  let embyNextUpFetched = 0;
  let jellyfinNextUpFetched = 0;
  let availabilityRepairs = 0;
  let manualSynced = 0;

  if (siloActive) {
    try {
      const flushRes = await flushDeferredSiloWritebacks(config);
      siloWritebacksFlushed = Number(flushRes?.uncertainConfirmed || 0)
        + Number(flushRes?.uncertainRetried || 0)
        + Number(flushRes?.deferredReplayed || 0);
    } catch (error) {
      logger(`Scheduled Sync ERROR: Silo writeback flush failed: ${error.message}`);
    }
    try {
      trace("Scheduled Sync: checking Silo playback history...");
      const playbackRes = await syncSiloPlaybackHistory(config, loopStore, { logger, excludedConnectionIds });
      for (const entry of playbackRes?.results || []) {
        report.found(entry.connectionId, entry.recorded);
        report.resumed(entry.connectionId, entry.partialProgress);
        if (entry.ok === false) report.error(entry.connectionId, entry.error);
      }
      siloSynced += Number(playbackRes?.recorded || 0);
      siloResumeSynced += Number(playbackRes?.partialProgress || 0);
    } catch (error) {
      logger(`Scheduled Sync ERROR: Silo playback sync failed: ${error.message}`);
    }
  }

  const cadence = catchupCadence();
  // Before Continue in setup nothing may be imported or sent that the person did not choose there: watched titles are
  // left alone, the rest keeps running. The first check afterwards runs at once and picks up what was postponed.
  const watchedPaused = setupImportIsPlektOnly();
  const shouldRunCatchup = forceCatchup || (cadence.watchedPaused && !watchedPaused) || !cadence.lastCatchupSyncAt || (Date.now() - cadence.lastCatchupSyncAt >= CATCHUP_SYNC_INTERVAL_MS);
  let upNextFailedFeedsRetried = 0;
  if (watchedPaused) cadence.watchedPaused = true;
  // Up Next sends nothing before Continue, so ask for the postponed push. An unchanged queue is not sent twice.
  if (!watchedPaused && (cadence.watchedPaused || !cadence.lastCatchupSyncAt)) await requestUpNextAutoSync("Up Next push after setup or startup").catch((error) => logger(`Scheduled Sync ERROR: Up Next push: ${error.message}`));
  await requestDueUpNextRetry().catch((error) => logger(`Scheduled Sync ERROR: Up Next push retry: ${error.message}`));
  if (!shouldRunCatchup) {
    // The normal 15-minute catch-up already polls every active provider. On
    // intervening ticks, only retry providers whose last Up Next feed failed.
    upNextFailedFeedsRetried = await retryFailedUpNextProviderFeeds(config, logger).catch((error) => {
      logger(`Scheduled Sync ERROR: failed Up Next connection retry: ${error.message}`);
      return 0;
    });
  }
  if (shouldRunCatchup) {
    // A run that skipped servers must not postpone their next automatic check.
    if (!excludedConnectionIds.length) Object.assign(cadence, { lastCatchupSyncAt: Date.now(), watchedPaused });
    if (forceCatchup) logger("Scheduled Sync: running requested recent-item repair...");
    else trace(`Scheduled Sync: running catch-up library checks (interval: ${CATCHUP_SYNC_INTERVAL_MS / 60000}m)...`);

    // A media server's own "last watched" date can be wrong (see the identical
    // comment in mediaForceSync.js) - fetched once per catch-up pass, not per
    // item, and shared across all three servers below.
    const trackerWatchedDateIndex = await loadTrackerWatchedDateIndex(logger, { trigger: "scheduled" }).catch(() => null);

    // Run active providers side by side for recently-watched imports (each
    // insert serializes its final identity check in an IMMEDIATE SQLite
    // transaction so concurrent providers cannot record the same watch twice),
    // then reconcile availability once all imports are visible, then run each
    // provider's own resume -> Next Up chain in parallel while preserving
    // per-provider order.
    await Promise.all([
      plexActive && !watchedPaused ? (async () => {
        try {
          trace("Scheduled Sync: checking Plex recently watched...");
          plexSynced = await syncRecentlyWatchedFromPlex(config, loopStore, logger, trackerWatchedDateIndex, { excludedConnectionIds, report });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Plex sync failed: ${error.message}`);
        }
      })() : Promise.resolve(),
      embyActive && !watchedPaused ? (async () => {
        try {
          trace("Scheduled Sync: checking Emby recently watched...");
          embySynced = await syncRecentlyWatchedFromEmby(config, loopStore, logger, trackerWatchedDateIndex, { excludedConnectionIds, report });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Emby sync failed: ${error.message}`);
        }
      })() : Promise.resolve(),
      jellyfinActive && !watchedPaused ? (async () => {
        try {
          trace("Scheduled Sync: checking Jellyfin recently watched...");
          jellyfinSynced = await syncRecentlyWatchedFromJellyfin(config, loopStore, logger, trackerWatchedDateIndex, { excludedConnectionIds, report });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Jellyfin sync failed: ${error.message}`);
        }
      })() : Promise.resolve(),
      siloActive ? (async () => {
        try {
          trace("Scheduled Sync: reconciling Silo profile watch state...");
          const reconcileRes = await reconcileSiloState(config, loopStore, {
            logger,
            excludedConnectionIds,
            processRemovalCandidates: config?.upNextSync?.enabled !== false,
            ...(config?.upNextSync?.enabled === false ? {} : {
              onNativeResumeSnapshotStart: ({ connectionId, serverId, baseUrl, profileId, scopedLibraryIds, homeSectionId, onCandidates }) => {
                let server = String(serverId || "");
                if (!server) {
                  try {
                    const url = new URL(String(baseUrl || ""));
                    server = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
                  } catch { server = "unknown-server"; }
                }
                return createUpNextRemovalSnapshotRecorder({
                  provider: "silo",
                  connectionId: String(connectionId || ""),
                  scope: {
                    accountId: String(profileId || "unknown-profile"),
                    server,
                    librarySelection: [...(scopedLibraryIds || [])].map(String).sort(),
                    homeSectionId: String(homeSectionId || "unresolved"),
                    endpoint: homeSectionId && homeSectionId !== "unresolved"
                      ? `/api/v2/home/sections/${encodeURIComponent(String(homeSectionId))}/items`
                      : "/api/v2/home/layout",
                  },
                  extractItemMeta: (rawItem) => extractSnapshotItemMeta("silo", rawItem),
                  onCandidates,
                });
              },
            }),
          });
          for (const entry of Array.isArray(reconcileRes?.connections) ? reconcileRes.connections : []) {
            if (entry?.ok === false && config?.upNextSync?.enabled !== false) {
              try { resetUpNextRemovalSnapshotContinuity({ provider: "silo", connectionId: entry.connectionId }); }
              catch { /* removal snapshot bookkeeping must not interrupt scheduled reconciliation */ }
            }
            report.found(entry.connectionId, entry?.stats?.watchedApplied);
            report.resumed(entry.connectionId, entry?.stats?.progressUpdated);
            if (entry?.ok === false) report.error(entry.connectionId, entry.error);
            siloReconciled += Number(entry?.stats?.watchedApplied || 0)
              + Number(entry?.stats?.unwatchedApplied || 0)
              + Number(entry?.stats?.reviewsQueued || 0);
            siloResumeSynced += Number(entry?.stats?.progressUpdated || 0)
              + Number(entry?.stats?.progressCleared || 0);
          }
        } catch (error) {
          logger(`Scheduled Sync ERROR: Silo state reconcile failed: ${error.message}`);
        }
      })() : Promise.resolve(),
    ]);

    // A bulk library refresh usually creates provider items with an unplayed
    // user flag. Watched-only history feeds cannot see those items, so run a
    // full, paginated availability pass after watched imports. It is
    // intentionally positive-only: an item must be present in the provider's
    // own successful inventory and already watched in Plembfin before we send
    // a played mark. No provider absence is ever converted into an unwatch.
    if (watchedPlayedSyncEnabled() && !watchedPaused) {
      try {
        trace("Scheduled Sync: reconciling watched state on newly available library items...");
        const availability = await reconcileAvailableWatchedItems(config, {
          loopStore,
          logger: trace,
          excludedConnectionIds: [...firstSyncLeftOut().connectionIds, ...managedMoveConnectionIds()],
          shouldStop: async () => isAuthoritativeRestoreActive() || isManagedMovePaused(),
          onMarked: (media, summary) => recordSyncHistory(media, summary, "watched"),
        });
        availabilityRepairs = availability.marked;
      } catch (error) {
        logger(`Scheduled Sync ERROR: library availability reconciliation failed: ${error.message}`);
      }
    }

    // Phase barrier: let every active provider finish reading its native
    // Continue Watching / Resume rail and committing confirmed removals before
    // any provider propagates positive resume progress (preventing a faster
    // peer feed from re-pushing stale progress and unhiding a just-removed item).
    let releaseResumePropagation = () => {};
    const resumePropagationGate = new Promise((resolve) => { releaseResumePropagation = resolve; });
    const resumeCandidates = [];
    const resumeCounts = { plex: 0, emby: 0, jellyfin: 0 };
    let resumePropagationStarted = false;
    const resumeDetectionDone = { plex: !plexActive, emby: !embyActive, jellyfin: !jellyfinActive };
    const markResumeDetectionDone = (providerKey) => {
      resumeDetectionDone[providerKey] = true;
      if (!resumePropagationStarted && resumeDetectionDone.plex && resumeDetectionDone.emby && resumeDetectionDone.jellyfin) {
        resumePropagationStarted = true;
        (async () => {
          sortScheduledResumeCandidates(resumeCandidates);
          for (const { media, conn, provider } of resumeCandidates) {
            if (isAuthoritativeRestoreActive()) break;
            try {
              if (await syncResumableMedia(media, config, loopStore, logger, conn)) {
                resumeCounts[provider]++;
                report?.resumed(conn.connectionId, 1);
              }
            } catch (error) { logger(`Resume sync failed: ${error.message}`); }
          }
        })().finally(releaseResumePropagation);
      }
    };
    const waitForAllResumeRemovals = async (providerKey, candidates) => {
      resumeCandidates.push(...candidates.map((candidate) => ({ ...candidate, provider: providerKey })));
      markResumeDetectionDone(providerKey);
      await resumePropagationGate;
      return resumeCounts[providerKey];
    };

    await Promise.all([
      plexActive ? (async () => {
        try {
          trace("Scheduled Sync: checking Plex continue watching...");
          plexResumeSynced = await syncRecentlyResumableFromPlex(config, loopStore, logger, {
            waitForPropagationGate: (candidates) => waitForAllResumeRemovals("plex", candidates),
            excludedConnectionIds,
            report,
          });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Plex resume sync failed: ${error.message}`);
        } finally {
          markResumeDetectionDone("plex");
        }
      })() : Promise.resolve(),
      embyActive ? (async () => {
        try {
          trace("Scheduled Sync: checking Emby continue watching...");
          embyResumeSynced = await syncRecentlyResumableFromEmby(config, loopStore, logger, {
            waitForPropagationGate: (candidates) => waitForAllResumeRemovals("emby", candidates),
            excludedConnectionIds,
            report,
          });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Emby resume sync failed: ${error.message}`);
        } finally {
          markResumeDetectionDone("emby");
        }
        try {
          trace("Scheduled Sync: checking Emby next up...");
          embyNextUpFetched = await syncRecentlyNextUpFromEmby(config, logger, { excludedConnectionIds, report });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Emby next-up sync failed: ${error.message}`);
        }
      })() : Promise.resolve(),
      jellyfinActive ? (async () => {
        try {
          trace("Scheduled Sync: checking Jellyfin continue watching...");
          jellyfinResumeSynced = await syncRecentlyResumableFromJellyfin(config, loopStore, logger, {
            waitForPropagationGate: (candidates) => waitForAllResumeRemovals("jellyfin", candidates),
            excludedConnectionIds,
            report,
          });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Jellyfin resume sync failed: ${error.message}`);
        } finally {
          markResumeDetectionDone("jellyfin");
        }
        try {
          trace("Scheduled Sync: checking Jellyfin Next Up...");
          jellyfinNextUpFetched = await syncRecentlyNextUpFromJellyfin(config, logger, { excludedConnectionIds, report });
        } catch (error) {
          logger(`Scheduled Sync ERROR: Jellyfin Next Up sync failed: ${error.message}`);
        }
      })() : Promise.resolve(),
    ]);

  }

  try {
    manualSynced = await syncPendingManualDispatches(config, loopStore, logger);
  } catch (error) {
    logger(`Scheduled Sync ERROR: Manual queue sync failed: ${error.message}`);
  }

  if (config?.upNextSync?.enabled !== false && !watchedPaused) {
    try {
      await processPendingUpNextRemovalJobs(config, { logger, forceRetry: forceCatchup, lane: "sync" });
    } catch (error) {
      logger(`Scheduled Sync ERROR: Continue watching removal retry failed: ${error.message}`);
    }
  }

  // Live-session polling itself (fetch Plex/Emby/Jellyfin sessions, reconcile against
  // live_tracking_cache, process any session that dropped out) now runs continuously on
  // its own faster, activity-adaptive timer - liveSessionPoller.js, started alongside
  // this same scheduler's leadership. Calling refreshLiveSessions() again here on top of
  // that would just poll the same session endpoints a second time every minute for no
  // benefit, so this tick only reads the cache it already keeps current for bookkeeping.
  const liveSessionSnapshot = await loadLiveTrackingCache({ includeCompleted: false }).catch(() => []);

  const totalSynced = plexSynced + embySynced + jellyfinSynced + siloSynced + siloReconciled + siloWritebacksFlushed + availabilityRepairs + plexResumeSynced + embyResumeSynced + jellyfinResumeSynced + siloResumeSynced + embyNextUpFetched + jellyfinNextUpFetched + manualSynced;
  const hasActivity = totalSynced > 0 || liveSessionSnapshot.length > 0 || shouldRunCatchup || upNextFailedFeedsRetried > 0;

  if (totalSynced > 0) {
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
  }

  if (hasActivity) {
    logger(`Scheduled Sync complete! Synced Plex: ${plexSynced}, Emby: ${embySynced}, Jellyfin: ${jellyfinSynced}, Silo: ${siloSynced} (reconciled: ${siloReconciled}, writebacks flushed: ${siloWritebacksFlushed}), Library availability repairs: ${availabilityRepairs}, Resume Plex: ${plexResumeSynced}, Resume Emby: ${embyResumeSynced}, Resume Jellyfin: ${jellyfinResumeSynced}, Resume Silo: ${siloResumeSynced}, Next Up Emby: ${embyNextUpFetched}, Next Up Jellyfin: ${jellyfinNextUpFetched}, Failed Up Next feeds retried: ${upNextFailedFeedsRetried}, Manual: ${manualSynced}`);
  }
  return {
    didWork: hasActivity,
    sessions: liveSessionSnapshot.length,
    completions: 0,
    progressUpdates: 0,
    removed: 0,
    cached: liveSessionSnapshot.length,
    plexHistorySynced: plexSynced,
    embyHistorySynced: embySynced,
    jellyfinHistorySynced: jellyfinSynced,
    siloHistorySynced: siloSynced,
    siloReconciled,
    siloWritebacksFlushed,
    availabilityRepairs,
    plexResumeSynced,
    embyResumeSynced,
    jellyfinResumeSynced,
    siloResumeSynced,
    embyNextUpFetched,
    jellyfinNextUpFetched,
    upNextFailedFeedsRetried,
    manualDispatchesSynced: manualSynced,
    ...(forceCatchup ? { servers: report.list() } : {}),
  };
}

// Run before the scheduler's restore admission check: an orphaned restore must
// not prevent the scheduler from reaching its own stale-operation recovery.
export async function recoverStaleSyncOperation(logger = console.log) {
  const staleBefore = Date.now() - 3 * 60 * 1000;
  const runtime = await loadRuntimeState();
  const existing = activeSyncOperation(runtime);
  if (existing && existing.heartbeat < staleBefore) {
    const staleValues = existing.kind === SYNC_OPERATION_FORCE
      ? {
        forceSyncActive: false,
        forceSyncCancelRequested: true,
        forceSyncHeartbeat: Date.now(),
        forceSyncResult: { success: false, aborted: true, cancelled: true, reset: true, reason: "Stale Force Sync was recovered by the scheduler." },
      }
      : [RESTORE_KIND_FULL_SYNC, RESTORE_KIND_BACKUP, "restore"].includes(existing.kind)
        ? {
          restoreSyncActive: false,
          restoreSyncRunId: "",
          restoreSyncKind: "",
          restoreSyncCancelRequested: true,
          restoreSyncHeartbeat: Date.now(),
          restoreSyncResult: { success: false, aborted: true, cancelled: true, reset: true, reason: "Stale restore was recovered by the scheduler." },
        }
        : { scheduledSyncActive: false, scheduledSyncHeartbeat: Date.now() };
    logger(`Scheduled Sync: clearing stale ${existing.kind} operation marker...`);
    return clearSyncOperation({
      kind: existing.kind,
      expectedOwnerId: existing.ownerId,
      staleBefore,
      values: staleValues,
    });
  }
  return { ok: false, active: existing };
}

// Scheduled polling also participates in the shared operation lock. Without
// this boundary a Force Sync could claim the lock while a scheduler tick that
// started a moment earlier was still dispatching a watchstate write.
export async function runScheduledSync(logger = console.log, options = {}) {
  const ownerId = `scheduled:${brandEnv("INSTANCE_ID") || process.pid}:${Date.now()}`;
  await recoverStaleSyncOperation(logger);

  const claim = await claimSyncOperation({
    kind: SYNC_OPERATION_SCHEDULED,
    ownerId,
    activeField: "scheduledSyncActive",
    startedAt: Date.now(),
    values: {
      scheduledSyncRunId: ownerId,
      scheduledSyncStartedAt: Date.now(),
      scheduledSyncHeartbeat: Date.now(),
    },
  });
  if (!claim?.ok) {
    if (options.forceCatchup || isVerboseLogging()) logger(`Scheduled Sync: skipped because ${claim?.active?.kind || "another sync operation"} is active.`);
    return { sessions: 0, completions: 0, removed: 0, cached: 0, skipped: true, reason: "sync-operation-active" };
  }

  const heartbeat = setInterval(() => {
    touchSyncOperation({
      kind: SYNC_OPERATION_SCHEDULED,
      ownerId,
      values: { scheduledSyncHeartbeat: Date.now() },
    }).catch(() => null);
  }, 30_000);
  heartbeat.unref?.();
  try {
    return await runScheduledSyncCore(logger, options);
  } finally {
    clearInterval(heartbeat);
    await releaseSyncOperation({
      kind: SYNC_OPERATION_SCHEDULED,
      ownerId,
      values: { scheduledSyncActive: false, scheduledSyncHeartbeat: Date.now() },
    }).catch(() => null);
  }
}
