import { markPlexPlayed, markPlexUnplayed, setPlexProgress } from "./plexClient.js";
import { markEmbyPlayed, markEmbyUnplayed, setEmbyProgress } from "./embyClient.js";
import { markJellyfinPlayed, markJellyfinUnplayed, setJellyfinProgress } from "./jellyfinClient.js";
import { markSiloPlayed, markSiloUnplayed, setSiloProgress } from "./siloWriteback.js";
import { COMPANION_SOURCE } from "./companion/sources.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { minResumePositionMs, watchedThresholdPercent } from "./tuning.js";
import { dispatchTrackerWatchState, primeTrackerWatchStateIntents } from "./trackerDispatcher.js";
import {
  BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
  isAuthoritativeRestoreActive,
  releaseBackgroundSyncProgressOwner,
  startBackgroundSyncProgressOwner,
  updateBackgroundSyncProgressOwner,
} from "./configStore.js";
import {
  getPlaystateForMedia,
  showTitleFrom,
} from "./dataRepo.js";
import { listActiveUpNextProviderItems } from "./upNextRepository.js";
import { normalizeUpNextCandidate, upNextIdentityAliases } from "./upNextIdentity.js";
import { runWithOutboundStateLease } from "./outboundStateLease.js";
import { createPerUserState } from "./perUserState.js";
import { getUserContext, runWithUserContext } from "./userContext.js";
import { rewatchResumeBlockReason, rewatchResumeTargets } from "./rewatchResume.js";
import {
  policySkipNote, TARGET_DECISIONS,
  normalizeWatchSyncIntent,
  resolveWatchSyncIntent,
  watchTargetPolicy,
} from "./watchSyncPolicy.js";
import { compoundEpisodeForMedia } from "./compoundEpisode.js";
import { brandEnv } from "./brandEnv.js";
import { UNPROVEN_PROGRESS, resolveOrderWatch } from "./episodeOrderWatch.js";
import { orderProgressForDispatch } from "./episodeOrderProgress.js";
import { isTrackerProvider, trackerProviderForSource } from "./trackers/registry.js";
import { providerItemScopeKey } from "./providerItemIds.js";
import { isVerboseLogging } from "./logVerbose.js";
import { partitionRewatchWatchedTargets, rewatchWatchedPushBlock } from "./rewatchShield.js";
import { isManagedMovePaused, managedMoveConnectionIds, pausedError } from "./managedProfilePause.js";
import { managedMoveRestoreLimits } from "./managedProfileUnwatch.js";
import { HELD_DETAIL, isRestoredOnly } from "./lostWatchHolds.js";
import { waitForStoppedTargets, waitingSummary } from "./managedProfileWaiting.js";
import { LEFT_OUT_APPROVED_KEY, LEFT_OUT_TITLE_DETAIL, clearLeftOutTitle, leftOutTitleReason, partitionLeftOutTargets } from "./leftOutTitles.js";
import {
  allSyncDestinationsDisabled,
  canSourceSendState,
  formatTargetList,
  getTargetConnectionsForSource,
  getTargetsForSource,
  inboundTargetConnectionId,
  railRefreshKey,
  summarizeProgressResults,
  summarizeResults,
  targetCacheKeys,
  targetScopeKey,
  targetStateMetadata,
  targetsForMedia,
} from "./syncConnectionRouting.js";
import { statusWithSkips } from "./syncHistoryTelemetry.js";
import { comparableShowTitleKey, comparableTitleKey, recognisedShowTitleKey, recognisedTitleKey } from "./mediaRecordIdentity.js";

export { getTargetsForSource, getTargetConnectionsForSource, targetScopeKey };

const LOOP_CACHE_TTL_SECONDS = 60;
const LOOP_WINDOW_MS = 15_000;

// Sidebar "Syncing N of M" indicator (public/app.js renderSyncProgress, fed
// by the sync-progress SSE event in liveUpdates.js). Every real dispatch -
// the pending-retry queue working through its per-minute batch, a bulk
// duplicate-watch cleanup firing one propagation per affected episode, a
// single manual watch/unwatch - ultimately calls syncMediaPlaystate or
// syncMediaUnplayedPlaystate, so tracking here covers all of them without
// having to instrument every call site individually. A "burst" opens the
// first time a dispatch starts after being fully idle and closes
// DISPATCH_PROGRESS_IDLE_MS after the last one finishes, so a handful of
// near-simultaneous fire-and-forget calls share one window instead of each
// flashing the indicator open and shut on its own.
const DISPATCH_PROGRESS_IDLE_MS = 2_000;
const DISPATCH_PROGRESS_HEARTBEAT_MS = 15_000;
const DISPATCH_PROGRESS_INSTANCE_ID = brandEnv("INSTANCE_ID")
  || `${process.env.ROLE || "process"}:${process.pid}:${Date.now()}`;
const dispatchBurstByUser = createPerUserState(() => ({
  total: 0,
  completed: 0,
  active: false,
  ownerId: "",
  expiresAt: 0,
  sequence: 0,
  reservationSequence: 0,
  progressItems: new Map(),
  reservations: new Map(),
  idleTimer: null,
  heartbeatTimer: null,
}));

function resetLocalDispatchBurst(ownerId) {
  const burst = dispatchBurstByUser();
  if (ownerId && ownerId !== burst.ownerId) return;
  if (burst.idleTimer) clearTimeout(burst.idleTimer);
  if (burst.heartbeatTimer) clearInterval(burst.heartbeatTimer);
  burst.idleTimer = null;
  burst.heartbeatTimer = null;
  burst.active = false;
  burst.total = 0;
  burst.completed = 0;
  burst.ownerId = "";
  burst.expiresAt = 0;
  burst.progressItems.clear();
  burst.reservations.clear();
}

function reportDispatchProgress({ start = false } = {}) {
  const burst = dispatchBurstByUser();
  const now = Date.now();
  const ownerId = burst.ownerId;
  if (!burst.active || !ownerId) return;
  const currentItemLabel = currentDispatchLabel();
  const update = start
    ? startBackgroundSyncProgressOwner({ ownerId, total: burst.total, completed: burst.completed, currentItemLabel, now })
    : updateBackgroundSyncProgressOwner({ ownerId, total: burst.total, completed: burst.completed, currentItemLabel, now });
  update
    .then((result) => {
      if (!start && !result.updated) resetLocalDispatchBurst(ownerId);
    })
    .catch(() => null);
}

function startDispatchHeartbeat() {
  const burst = dispatchBurstByUser();
  if (burst.heartbeatTimer) return;
  const userCtx = getUserContext();
  burst.heartbeatTimer = setInterval(() => {
    const tick = () => {
      // A removed or renamed user's burst can no longer be reached to stop this.
      if (dispatchBurstByUser() !== burst) clearInterval(burst.heartbeatTimer);
      else if (burst.active) reportDispatchProgress();
    };
    if (userCtx) runWithUserContext(userCtx, tick);
    else tick();
  }, DISPATCH_PROGRESS_HEARTBEAT_MS);
  burst.heartbeatTimer.unref?.();
}

function openDispatchBurstIfIdle() {
  const burst = dispatchBurstByUser();
  if (burst.active && burst.expiresAt <= Date.now()) {
    const expiredOwnerId = burst.ownerId;
    resetLocalDispatchBurst(expiredOwnerId);
    releaseBackgroundSyncProgressOwner({ ownerId: expiredOwnerId }).catch(() => null);
  }
  if (burst.idleTimer) {
    clearTimeout(burst.idleTimer);
    burst.idleTimer = null;
  }
  let started = false;
  if (!burst.active) {
    burst.active = true;
    burst.total = 0;
    burst.completed = 0;
    burst.sequence += 1;
    burst.ownerId = `${DISPATCH_PROGRESS_INSTANCE_ID}:dispatch:${Date.now()}:${burst.sequence}`;
    burst.expiresAt = Date.now() + BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS;
    startDispatchHeartbeat();
    started = true;
  }
  return started;
}

// Progress counts media, with one unit per episode per dispatch burst.
export function dispatchProgressKey(media = {}) {
  const type = String(media?.type || media?.media_type || media?.mediaType || "media").trim().toLowerCase();
  const ids = media?.ids && typeof media.ids === "object" ? media.ids : {};
  const id = String(
    media?.media_key
      || media?.mediaKey
      || media?.imdb_id
      || media?.imdb
      || ids.imdb
      || media?.tmdb_id
      || media?.tmdb
      || ids.tmdb
      || media?.tvdb_id
      || media?.tvdb
      || ids.tvdb
      || "",
  ).trim().toLowerCase();

  if (type === "episode") {
    const show = recognisedShowTitleKey(media?.show_title || media?.showTitle || showTitleFrom(media?.title || ""));
    const season = Number(media?.season);
    const episode = Number(media?.episode);
    if (show && Number.isInteger(season) && Number.isInteger(episode) && season >= 0 && episode >= 0) {
      return `episode:${show}:s${season}:e${episode}`;
    }
  }

  return `${type}:${id || recognisedTitleKey(media?.title || "unknown") || "unknown"}`;
}

function dispatchMediaLabel(media = {}) {
  const type = String(media?.type || media?.media_type || media?.mediaType || "").trim().toLowerCase();
  const title = String(media?.title || "").trim();
  if (type === "episode") {
    const show = String(media?.show_title || media?.showTitle || showTitleFrom(title)).trim();
    const season = Number(media?.season);
    const episode = Number(media?.episode);
    if (show && Number.isInteger(season) && Number.isInteger(episode)) {
      return `${show} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    }
  }
  return title;
}

function currentDispatchLabel() {
  const burst = dispatchBurstByUser();
  const candidates = [];
  for (const item of burst.progressItems.values()) {
    if (item.active > 0 && item.label) candidates.push(item);
  }
  for (const reservation of burst.reservations.values()) {
    for (const item of reservation.activeItems || []) {
      if (item.label) candidates.push(item);
    }
  }
  candidates.sort((left, right) => (right.sequence || 0) - (left.sequence || 0));
  return candidates[0]?.label || "";
}

function beginDispatchTracking(media = {}) {
  const burst = dispatchBurstByUser();
  const started = openDispatchBurstIfIdle();
  const progressKey = dispatchProgressKey(media);
  let item = burst.progressItems.get(progressKey);
  if (!item) {
    item = { active: 0, completed: false, label: dispatchMediaLabel(media), sequence: 0 };
    burst.progressItems.set(progressKey, item);
    burst.total += 1;
  }
  if (!item.label) item.label = dispatchMediaLabel(media);
  item.sequence = ++burst.reservationSequence;
  item.active += 1;
  reportDispatchProgress({ start: started });
  return { ownerId: burst.ownerId, progressKey };
}

// For a caller that already knows how many items it is about to dispatch
// (a Trakt reconcile pass, a bulk mark-watched/unwatched batch) - adds the
// whole known size to the total in one call instead of letting it climb one
// item at a time as bounded-concurrency workers pick items up over the
// life of the batch, which otherwise makes the indicator look like it never
// settles on a final number. Pair with `trackDispatch: false` on the
// batch's own syncMediaPlaystate/syncMediaUnplayedPlaystate calls so those
// items aren't counted a second time when they individually start.
export function reserveDispatchBatch(size, { progressKeys = [] } = {}) {
  const burst = dispatchBurstByUser();
  const normalizedProgressKeys = (Array.isArray(progressKeys) ? progressKeys : [])
    .map((key) => String(key || "").trim())
    .filter(Boolean);
  const uniqueProgressKeys = [...new Set(normalizedProgressKeys)];
  const reservedSize = uniqueProgressKeys.length
    || Math.max(0, Math.floor(Number(size) || 0));
  if (!(reservedSize > 0)) return null;
  const started = openDispatchBurstIfIdle();
  burst.total += reservedSize;
  burst.reservationSequence += 1;
  const reservation = {
    ownerId: burst.ownerId,
    reservationId: `${burst.ownerId}:reservation:${burst.reservationSequence}`,
  };
  burst.reservations.set(reservation.reservationId, {
    total: reservedSize,
    completed: 0,
    activeItems: [],
    pendingByKey: uniqueProgressKeys.length
      ? new Map(uniqueProgressKeys.map((key) => [key, normalizedProgressKeys.filter((candidate) => candidate === key).length]))
      : null,
  });
  reportDispatchProgress({ start: started });
  return reservation;
}

export function markReservedDispatchStarted(tracking, media = {}) {
  const burst = dispatchBurstByUser();
  const ownerId = tracking?.ownerId;
  if (!burst.active || !ownerId || ownerId !== burst.ownerId) return;
  const reservation = burst.reservations.get(tracking?.reservationId);
  if (!reservation) return;
  reservation.activeItems.push({
    progressKey: dispatchProgressKey(media),
    label: dispatchMediaLabel(media),
    sequence: ++burst.reservationSequence,
  });
  reportDispatchProgress();
}

// Exported for callers that pre-reserve a batch slot (trackDispatch: false)
// but then take an early-return path in applyWatchedTransition/
// applyUnwatchedTransition without ever reaching syncMediaPlaystate/
// syncMediaUnplayedPlaystate (e.g. "already watched" / "already unwatched") -
// that reserved slot must still be marked complete or the indicator gets
// stuck short of its total and the burst never closes.
function scheduleDispatchIdleIfComplete() {
  const burst = dispatchBurstByUser();
  if (burst.completed < burst.total || burst.idleTimer) return;
  const completedOwnerId = burst.ownerId;
  const userCtx = getUserContext();
  burst.idleTimer = setTimeout(() => {
    const finish = () => {
      if (completedOwnerId !== dispatchBurstByUser().ownerId) return;
      resetLocalDispatchBurst(completedOwnerId);
      releaseBackgroundSyncProgressOwner({ ownerId: completedOwnerId }).catch(() => null);
    };
    if (userCtx) runWithUserContext(userCtx, finish);
    else finish();
  }, DISPATCH_PROGRESS_IDLE_MS);
}

export function completeDispatchTracking(tracking = dispatchBurstByUser().ownerId, media = null) {
  const burst = dispatchBurstByUser();
  const ownerId = typeof tracking === "object" ? tracking?.ownerId : tracking;
  if (!burst.active || !ownerId || ownerId !== burst.ownerId) return;
  if (tracking && typeof tracking === "object" && tracking.progressKey) {
    const item = burst.progressItems.get(tracking.progressKey);
    if (!item || item.active <= 0) return;
    item.active -= 1;
    if (item.active === 0 && !item.completed) {
      item.completed = true;
      burst.completed = Math.min(burst.total, burst.completed + 1);
    }
    reportDispatchProgress();
    scheduleDispatchIdleIfComplete();
    return;
  }
  if (tracking && typeof tracking === "object") {
    const reservation = burst.reservations.get(tracking.reservationId);
    if (!reservation || reservation.completed >= reservation.total) return;
    const progressKey = media ? dispatchProgressKey(media) : "";
    const activeIndex = reservation.activeItems?.findIndex((item) => !progressKey || item.progressKey === progressKey) ?? -1;
    if (activeIndex >= 0) reservation.activeItems.splice(activeIndex, 1);
    if (reservation.pendingByKey) {
      const completedKey = dispatchProgressKey(media || {});
      if (!reservation.pendingByKey.has(completedKey)) return;
      const pending = reservation.pendingByKey.get(completedKey) || 0;
      if (pending <= 0) return;
      reservation.pendingByKey.set(completedKey, pending - 1);
      if (pending === 1) {
        reservation.pendingByKey.delete(completedKey);
        reservation.completed += 1;
        burst.completed = Math.min(burst.total, burst.completed + 1);
      }
      if (reservation.completed >= reservation.total) burst.reservations.delete(tracking.reservationId);
      reportDispatchProgress();
      scheduleDispatchIdleIfComplete();
      return;
    }
    reservation.completed += 1;
    if (reservation.completed >= reservation.total) burst.reservations.delete(tracking.reservationId);
  }
  burst.completed = Math.min(burst.total, burst.completed + 1);
  reportDispatchProgress();
  scheduleDispatchIdleIfComplete();
}

// A reserved batch owns its cardinality up front. If its worker pool aborts
// before starting every item, the outer caller closes the remaining slots in
// one finally block. Reservation-scoped accounting prevents one overlapping
// batch from prematurely completing another batch in the same local burst.
export function finishDispatchTracking(tracking) {
  const burst = dispatchBurstByUser();
  const ownerId = tracking?.ownerId;
  if (!burst.active || !ownerId || ownerId !== burst.ownerId) return;
  const reservation = burst.reservations.get(tracking.reservationId);
  if (!reservation) return;
  const remaining = Math.max(0, reservation.total - reservation.completed);
  burst.reservations.delete(tracking.reservationId);
  if (remaining > 0) {
    burst.completed = Math.min(burst.total, burst.completed + remaining);
    reportDispatchProgress();
  }
  scheduleDispatchIdleIfComplete();
}

function restoreSource(media = {}) {
  return String(media.source || "").trim().toLowerCase().startsWith("restore");
}

function restoreBlocksSync(media = {}) {
  return isAuthoritativeRestoreActive() && !restoreSource(media);
}

function providerItemsForMedia(media = {}) {
  const mediaType = media.type || media.mediaType || media.media_type;
  const candidate = normalizeUpNextCandidate({
    ...media,
    media_type: mediaType,
    ...(mediaType === "episode" && media.ids && !media.show_ids && !media.showIds ? { show_ids: media.ids } : {}),
    provider_items: media.provider_items || media.providerItems || {},
  });
  const aliases = new Set(upNextIdentityAliases(candidate));
  const hints = {};
  for (const observation of listActiveUpNextProviderItems()) {
    const normalized = normalizeUpNextCandidate(observation);
    if (!upNextIdentityAliases(normalized).some((alias) => aliases.has(alias))) continue;
    const obsConnId = String(observation.connectionId || observation.connection_id || "").trim();
    for (const [provider, ids] of Object.entries(normalized.provider_items || {})) {
      const cleanIds = ids.map(String).filter(Boolean);
      if (!cleanIds.length) continue;
      const cleanProvider = String(provider || "").trim().toLowerCase();
      const hintKey = obsConnId && obsConnId.toLowerCase() !== `legacy:${cleanProvider}`
        ? providerItemScopeKey(cleanProvider, { connectionId: obsConnId })
        : cleanProvider;
      hints[hintKey] = [...new Set([...(hints[hintKey] || []), ...cleanIds])].sort();
    }
  }
  if (!Object.keys(hints).length) return media;
  // Keep Up Next observations as fallback hints instead of merging them into
  // caller-supplied provider_items: a Next Up feed often observes only one
  // library copy (e.g. 1080p vs 4K), and treating that single id as exhaustive
  // skips library discovery for sibling copies.
  return {
    ...media,
    upNextProviderItems: hints,
    ...(media.restoreLookupCache ? { restoreLookupCache: media.restoreLookupCache } : {}),
  };
}

function compoundEpisodeMediaForDispatch(media = {}) {
  const compoundEpisode = compoundEpisodeForMedia(media);
  return compoundEpisode ? { ...media, compound_episode: compoundEpisode } : media;
}

function normalizedCoordinate(value) {
  const coordinate = Number(value);
  return Number.isInteger(coordinate) && coordinate >= 0 ? coordinate : null;
}

function episodeCoordinates(media = {}) {
  const titleMatch = String(media.title || "").match(/\bS(\d{1,3})E(\d{1,3})\b/i);
  return {
    season: normalizedCoordinate(media.season) ?? normalizedCoordinate(titleMatch?.[1]),
    episode: normalizedCoordinate(media.episode) ?? normalizedCoordinate(titleMatch?.[2]),
  };
}

// Provider IDs are deliberately absent from this mutex identity. A metadata
// rematch can replace every ID, and a stale Trakt poll can carry the old IDs
// while Force Sync carries the new ones. Both operations still address the
// same server item, so title + episode coordinates (or coarse movie title)
// must serialize them. Coarse fallbacks are safe: an occasional extra wait is
// preferable to letting two aliases write contradictory states concurrently.
export function outboundStateLeaseIdentity(media = {}) {
  const type = String(media.type || media.mediaType || media.media_type || "unknown").trim().toLowerCase();
  if (type === "episode") {
    const { season, episode } = episodeCoordinates(media);
    const rawShowTitle = media.showTitle
      || media.show_title
      || media.seriesTitle
      || media.grandparentTitle
      || (media.title ? showTitleFrom(media.title) : "");
    // Recognised names: two punctuation spellings of one title must not pass each other.
    const showKey = comparableShowTitleKey(rawShowTitle);
    if (showKey && season !== null && episode !== null) {
      return `episode:title:${showKey}:s:${season}:e:${episode}`;
    }
    const fullTitleKey = comparableTitleKey(media.title || rawShowTitle);
    if (fullTitleKey) {
      return `episode:full-title:${fullTitleKey}:s:${season ?? "unknown"}:e:${episode ?? "unknown"}`;
    }
    if (season !== null || episode !== null) {
      return `episode:coordinates:s:${season ?? "unknown"}:e:${episode ?? "unknown"}`;
    }
    return "episode:unknown";
  }

  if (type === "movie") {
    const rawTitle = String(media.title || "").trim();
    const titleKey = comparableTitleKey(rawTitle.replace(/\s*\(\d{4}\)\s*$/, ""));
    // Release-year data is not consistently present across Trakt and Force
    // payloads. Title-only locking can serialize unrelated remakes briefly,
    // but it cannot let two aliases of the same movie pass each other.
    return titleKey ? `movie:title:${titleKey}` : "movie:unknown";
  }

  const titleKey = comparableTitleKey(media.title || media.showTitle || media.show_title || "");
  return titleKey ? `${type}:title:${titleKey}` : `${type}:unknown`;
}

export function outboundStateLeaseKey(media, target, options = {}) {
  return `played-state:${targetScopeKey(target, options)}:${outboundStateLeaseIdentity(media)}`;
}

function resolveTargetConfig(target, config) {
  if (target && typeof target === "object") {
    const provider = String(target.provider || target.target || "").trim().toLowerCase();
    return { provider, section: target.config || config?.[provider] || {} };
  }
  const provider = String(target || "").trim().toLowerCase();
  return { provider, section: config?.[provider] || {} };
}

// Pins the resolved intent onto the payload the provider adapters receive, so
// an adapter's own policy guard can never disagree with the routing decision
// this module already made for the same action.
function mediaWithLane(media, lane = "sync", provider = "", section = null) {
  return {
    ...media,
    lane,
    syncIntent: resolveWatchSyncIntent(media),
    ...(provider === "plex" && typeof section?.historicalWatchedSync === "boolean"
      ? { targetHistoricalWatchedSync: section.historicalWatchedSync }
      : {}),
  };
}

function normalizeSiloWritebackResult(result, { progress = false } = {}) {
  if (!result || typeof result !== "object") return result;
  if (result.status === "error") throw Object.assign(new Error(result.error || result.detail || "Silo writeback failed"), { code: result.reason || "SILO_WRITEBACK_ERROR", status: result.httpStatus || null, uncertain: Boolean(result.uncertain), retryable: Boolean(result.retryable) });
  return progress && (result.status === "deferred" || result.deferred) ? { ...result, status: "skipped", deferred: true, detail: result.detail || "Silo progress writeback deferred" } : result;
}

function summarizePlaystateResults(targets, results, policyStates = []) {
  const isSiloHold = (r) => r?.status === "fulfilled" && (r.value?.status === "skipped" || (r.value?.status === "deferred" && r.value?.reason === "future_source_timestamp"));
  if (!results.some(isSiloHold)) return summarizeResults(targets, results, policyStates);
  const otherTargets = [], otherResults = [], extraStates = [], extraNotes = [];
  results.forEach((result, i) => {
    const target = targets[i];
    if (!isSiloHold(result)) { otherTargets.push(target); otherResults.push(result); return; }
    const val = result.value, isDeferred = val.status === "deferred";
    const detail = val.detail || (isDeferred ? "Silo writeback deferred" : "Silo writeback skipped");
    extraStates.push({ ...targetStateMetadata(target), status: "skipped", ...(isDeferred ? { deferred: true } : {}), ...(val.reason ? { reason: val.reason } : {}), ...(val.itemId ? { itemId: val.itemId } : {}), detail });
    extraNotes.push(`${isDeferred ? "deferred" : "skipped"} ${formatTargetList([target])} (${detail})`);
  });
  const base = (otherTargets.length || policyStates.length) ? summarizeResults(otherTargets, otherResults, policyStates) : null;
  const targetStates = [...(base?.targetStates || []), ...extraStates];
  const anySuccess = targetStates.some((e) => e.status === "success"), anyError = targetStates.some((e) => e.status === "error");
  return { status: anyError ? (anySuccess ? "partial" : "error") : anySuccess ? "partial" : "skipped", details: [base?.details, ...extraNotes].filter(Boolean).join("; "), targetStates, ...(base?.deferred ? { deferred: true } : {}) };
}

function clientFor(target, config, media, lane = "sync", { catalogCache = null } = {}) {
  const { provider, section } = resolveTargetConfig(target, config);
  const outboundMedia = mediaWithLane(media, lane, provider, section);
  if (provider === "plex") return () => markPlexPlayed(section, outboundMedia);
  if (provider === "emby") return () => markEmbyPlayed(section, outboundMedia);
  if (provider === "jellyfin") return () => markJellyfinPlayed(section, outboundMedia);
  if (provider === "silo") return async () => normalizeSiloWritebackResult(await markSiloPlayed(outboundMedia, section, { config, catalogCache }));
  throw new Error(`Unknown sync target: ${provider}`);
}

function clientUnplayedFor(target, config, media, lane = "sync", { catalogCache = null } = {}) {
  const { provider, section } = resolveTargetConfig(target, config);
  const outboundMedia = mediaWithLane(media, lane, provider, section);
  if (provider === "plex") return () => markPlexUnplayed(section, outboundMedia);
  if (provider === "emby") return () => markEmbyUnplayed(section, outboundMedia);
  if (provider === "jellyfin") return () => markJellyfinUnplayed(section, outboundMedia);
  if (provider === "silo") return async () => normalizeSiloWritebackResult(await markSiloUnplayed(outboundMedia, section, { config, catalogCache }));
  throw new Error(`Unknown sync target: ${provider}`);
}

function clientProgressFor(target, config, media, lane = "sync", { protectNewerView = false, catalogCache = null, orderState = "progress" } = {}) {
  const { provider, section } = resolveTargetConfig(target, config);
  const outboundMedia = mediaWithLane(media, lane, provider, section);
  if (provider === "plex") return () => setPlexProgress(section, outboundMedia, { protectNewerView, orderState });
  if (provider === "emby") return () => setEmbyProgress(section, outboundMedia, { protectNewerView, orderState });
  if (provider === "jellyfin") return () => setJellyfinProgress(section, outboundMedia, { protectNewerView, orderState });
  if (provider === "silo") return async () => normalizeSiloWritebackResult(await setSiloProgress(outboundMedia, Number(outboundMedia.positionMs ?? outboundMedia.offsetMs ?? 0) || 0, outboundMedia.durationMs ?? (outboundMedia.durationSeconds ? Number(outboundMedia.durationSeconds) * 1000 : null), section, { config, catalogCache }), { progress: true });
  throw new Error(`Unknown sync target: ${provider}`);
}

export function shouldSyncResumeProgress(media = {}) {
  const positionMs = Number(media.positionMs ?? media.offsetMs ?? 0);
  const progress = Number(media.progress || 0);
  if (!media?.isValid) return false;
  if (!["movie", "episode"].includes(media.type || media.mediaType)) return false;
  if (!Number.isFinite(positionMs) || positionMs <= 0 || positionMs < minResumePositionMs()) return false;
  // Resume progress stops being actionable at the same boundary that marks a
  // play "watched" - past that point there's nothing left to resume.
  if (Number.isFinite(progress) && progress >= watchedThresholdPercent()) return false;
  return true;
}

// Atomically checks whether `media` was recently synced to the incoming
// source (i.e. this webhook is an echo of our own outbound sync) and, if not,
// claims cache keys for the outbound `targets` so a later echo from one of
// them is recognized. Both steps run in a single DB transaction (see
// loopStore.checkAndClaim) so two overlapping calls for the same media can't
// both pass the check before either claim becomes visible.
function checkAndClaimLoop(media, target, targets, kv, prefix = "loop", options = {}) {
  const sourceConnId = inboundTargetConnectionId(media, target, options);
  const checkKeys = targetCacheKeys(media, target, prefix, { connectionId: sourceConnId });
  if (!kv?.checkAndClaim || !checkKeys.length) return false;

  try {
    const claimKeys = targets.flatMap((t) => targetCacheKeys(media, t, prefix));
    const { loopDetected } = kv.checkAndClaim(checkKeys, claimKeys, LOOP_CACHE_TTL_SECONDS, LOOP_WINDOW_MS);
    if (loopDetected) {
      console.log("(log) Echo loop caught, stopping propagation.", { source: media.source, sourceConnectionId: sourceConnId || undefined, prefix });
    } else if (claimKeys.length) {
      console.log("Loop cache primed for outbound targets", {
        keys: claimKeys.length,
        source: media.source,
        targets: targets.map((t) => targetScopeKey(t)),
        prefix,
      });
    }
    return loopDetected;
  } catch (error) {
    console.error("Loop cache check/claim failed; continuing sync", error);
    return false;
  }
}

// Marking an item played on a media server bumps that server's own "last played"
// timestamp, so our write looks exactly like a user's play the next time we read
// that server back. Recording every outbound mark - for long enough to outlive
// delayed webhook delivery and daily poll cycles - is what lets the inbound paths
// tell the two apart. The 15-second echo window above only breaks immediate
// ping-pong and expires long before a late echo arrives.
const OUTBOUND_MARK_TTL_SECONDS = 14 * 24 * 60 * 60;
const OUTBOUND_MARK_PREFIX = "mark";

// A Jellyfin Next Up promotion changes only the predecessor episode's
// LastPlayedDate. Jellyfin reports that partial UserData write as the same
// played-flag event used for a real Mark played action, so it needs its own
// short-lived marker or the callback could trigger a full canonical replay.
const OUTBOUND_UP_NEXT_NUDGE_TTL_SECONDS = 15 * 60;
const OUTBOUND_UP_NEXT_NUDGE_PREFIX = "up_next_nudge";

export async function recordOutboundPlayedMarks(media, targets = [], kv, options = {}) {
  if (!kv || !targets.length) return;
  const now = Date.now();
  for (const target of targets) {
    if (!options.preserveOpposite) {
      for (const key of targetCacheKeys(media, target, "unmark", options)) {
        try { await kv.delete?.(key); } catch (error) { console.error("Failed to clear outbound unplayed mark", { error }); }
      }
    }
    for (const key of targetCacheKeys(media, target, OUTBOUND_MARK_PREFIX, options)) {
      try {
        await kv.put(key, now, { expirationTtl: OUTBOUND_MARK_TTL_SECONDS });
      } catch (error) {
        console.error("Failed to record outbound played mark", { target: targetScopeKey(target, options), error });
      }
    }
  }
}

export async function recordOutboundJellyfinNextUpNudge(media, kv, options = {}) {
  if (!kv) return;
  const now = Date.now();
  for (const key of targetCacheKeys(media, "jellyfin", OUTBOUND_UP_NEXT_NUDGE_PREFIX, options)) {
    try {
      await kv.put(key, now, { expirationTtl: OUTBOUND_UP_NEXT_NUDGE_TTL_SECONDS });
    } catch (error) {
      console.error("Failed to record outbound Jellyfin Next Up nudge", { error });
    }
  }
}

export async function isRecentOutboundJellyfinNextUpNudge(media, kv, {
  now = Date.now(),
  windowMs = 10 * 60 * 1000,
  connectionId,
  serverId,
} = {}) {
  if (!kv) return false;
  const connId = inboundTargetConnectionId(media, "jellyfin", connectionId !== undefined ? { connectionId, serverId } : {});
  let newest = 0;
  for (const key of targetCacheKeys(media, "jellyfin", OUTBOUND_UP_NEXT_NUDGE_PREFIX, { connectionId: connId })) {
    try {
      const value = Number(await kv.get(key));
      if (Number.isFinite(value) && value > newest) newest = value;
    } catch (error) {
      console.error("Failed to read outbound Jellyfin Next Up nudge", { error });
    }
  }
  const receivedAt = Number(now);
  return Boolean(newest && Number.isFinite(receivedAt) && receivedAt >= newest && receivedAt - newest <= windowMs);
}

// The native Up Next rail refresh toggles a watched predecessor unplayed and
// back to played. Both callbacks are Plembfin's own writes, but the generic
// unplayed-echo check lets an unplayed callback through whenever the canonical
// row it reads is not `watched`. When an episode's watches sit under leaked
// episode-level ids while an older series-keyed row says unwatched, the
// refresh (reading one row) and the webhook (reading the other) disagree, and
// the echo was applied as a real unwatch that deleted watch history (defect
// AG). This marker is keyed by the provider item id only, so a same-title show
// at the same coordinate is never covered, and it is short-lived.
const OUTBOUND_RAIL_REFRESH_TTL_SECONDS = 15 * 60;

export async function recordOutboundRailRefresh(media, target, kv, options = {}) {
  const key = railRefreshKey(media, target, options);
  if (!kv || !key) return;
  try {
    await kv.put(key, Date.now(), { expirationTtl: OUTBOUND_RAIL_REFRESH_TTL_SECONDS });
  } catch (error) {
    console.error("Failed to record outbound rail refresh", { target: targetScopeKey(target, options), error });
  }
}

export async function isRecentOutboundRailRefresh(media, target, kv, {
  now = Date.now(),
  windowMs = 2 * 60 * 1000,
  connectionId,
  serverId,
} = {}) {
  const connId = inboundTargetConnectionId(media, target, connectionId !== undefined ? { connectionId, serverId } : {});
  const key = railRefreshKey(media, target, { connectionId: connId });
  if (!kv || !key) return false;
  let markedAt = 0;
  try {
    markedAt = Number(await kv.get(key));
  } catch (error) {
    console.error("Failed to read outbound rail refresh", { target: targetScopeKey(target, { connectionId: connId }), error });
    return false;
  }
  const receivedAt = Number(now);
  return Boolean(markedAt && Number.isFinite(markedAt) && Number.isFinite(receivedAt)
    && receivedAt >= markedAt && receivedAt - markedAt <= windowMs);
}

// A genuine provider-side unwatch is a new state transition. Clear any old
// Plembfin played marker for that item on the same provider so a later manual
// re-mark is not mistaken for a delayed echo of the original outbound mark.
// Keep the marker when the unwatch itself was identified as our own echo; the
// old played callback may still be in flight in that case.
export async function clearOutboundPlayedMarks(media, target, kv, options = {}) {
  if (!kv?.delete || !target) return;
  const connId = inboundTargetConnectionId(media, target, options);
  for (const key of targetCacheKeys(media, target, OUTBOUND_MARK_PREFIX, { connectionId: connId })) {
    try {
      await kv.delete(key);
    } catch (error) {
      console.error("Failed to clear outbound played mark", { target: targetScopeKey(target, { connectionId: connId }), error });
    }
  }
}

// Unplayed callbacks do not carry a reliable timestamp on every server, so
// keep a separate ledger for outbound unscrobble/delete-played writes. This
// prevents a target's acknowledgement from being interpreted as a new source
// event and also covers the direct Force Sync path.
const OUTBOUND_UNPLAYED_MARK_PREFIX = "unmark";
const OUTBOUND_PROGRESS_MARK_PREFIX = "progress_loop";

export async function recordOutboundUnplayedMarks(media, targets = [], kv, options = {}) {
  if (!kv || !targets.length) return;
  const now = Date.now();
  for (const target of targets) {
    if (!options.preserveOpposite) {
      for (const key of targetCacheKeys(media, target, OUTBOUND_MARK_PREFIX, options)) {
        try { await kv.delete?.(key); } catch (error) { console.error("Failed to clear outbound played mark", { error }); }
      }
    }
    for (const key of targetCacheKeys(media, target, OUTBOUND_UNPLAYED_MARK_PREFIX, options)) {
      try {
        await kv.put(key, now, { expirationTtl: OUTBOUND_MARK_TTL_SECONDS });
      } catch (error) {
        console.error("Failed to record outbound unplayed mark", { target: targetScopeKey(target, options), error });
      }
    }
  }
}

// Updating resume position on Emby/Jellyfin writes Played=false as part of the
// same UserData payload. Both servers can immediately echo that write as an
// "unplayed" webhook even though the user did not clear the watched flag. Keep
// a short-lived marker so the webhook path can distinguish that acknowledgement
// from a genuine Mark Unplayed action.
export async function recordOutboundProgressMarks(media, targets = [], kv, options = {}) {
  if (!kv || !targets.length) return;
  const now = Date.now();
  for (const target of targets) {
    for (const key of targetCacheKeys(media, target, OUTBOUND_PROGRESS_MARK_PREFIX, options)) {
      try {
        await kv.put(key, now, { expirationTtl: LOOP_CACHE_TTL_SECONDS });
      } catch (error) {
        console.error("Failed to record outbound progress mark", { target: targetScopeKey(target, options), error });
      }
    }
  }
}

// Newest time plembfin itself marked `media` played on `target`, or 0.
export async function lastOutboundPlayedMarkAt(media, target, kv, options = {}) {
  if (!kv) return 0;
  const connId = inboundTargetConnectionId(media, target, options);
  let newest = 0;
  for (const key of targetCacheKeys(media, target, OUTBOUND_MARK_PREFIX, { connectionId: connId })) {
    try {
      const value = Number(await kv.get(key));
      if (Number.isFinite(value) && value > newest) newest = value;
    } catch (error) {
      console.error("Failed to read outbound played mark", { target: targetScopeKey(target, { connectionId: connId }), error });
    }
  }
  return newest;
}

// Full Sync wizard echo markers (played and unplayed) live in wizardEchoMarks.js.
export { isRecentWizardPlayedEcho, isRecentWizardUnplayedEcho, recordOutboundWizardPlayedMarks, recordOutboundWizardUnplayedMarks } from "./wizardEchoMarks.js";

export async function lastOutboundUnplayedMarkAt(media, target, kv, options = {}) {
  if (!kv) return 0;
  const connId = inboundTargetConnectionId(media, target, options);
  let newest = 0;
  for (const key of targetCacheKeys(media, target, OUTBOUND_UNPLAYED_MARK_PREFIX, { connectionId: connId })) {
    try {
      const value = Number(await kv.get(key));
      if (Number.isFinite(value) && value > newest) newest = value;
    } catch (error) {
      console.error("Failed to read outbound unplayed mark", { target: targetScopeKey(target, { connectionId: connId }), error });
    }
  }
  return newest;
}

export async function lastOutboundProgressMarkAt(media, target, kv, options = {}) {
  if (!kv) return 0;
  const connId = inboundTargetConnectionId(media, target, options);
  let newest = 0;
  for (const key of targetCacheKeys(media, target, OUTBOUND_PROGRESS_MARK_PREFIX, { connectionId: connId })) {
    try {
      const value = Number(await kv.get(key));
      if (Number.isFinite(value) && value > newest) newest = value;
    } catch (error) {
      console.error("Failed to read outbound progress mark", { target: targetScopeKey(target, { connectionId: connId }), error });
    }
  }
  return newest;
}

export async function isRecentOutboundUnplayedFlagEcho(media, target, kv, {
  now = Date.now(),
  windowMs = 10 * 60 * 1000,
  connectionId,
  serverId,
} = {}) {
  const scopeOpts = connectionId !== undefined ? { connectionId, serverId } : {};
  const ownMarkAt = await lastOutboundUnplayedMarkAt(media, target, kv, scopeOpts);
  if (!ownMarkAt) return false;
  const receivedAt = Number(now);
  return Number.isFinite(receivedAt) && receivedAt >= ownMarkAt && receivedAt - ownMarkAt <= windowMs;
}

export async function isRecentOutboundProgressEcho(media, target, kv, {
  now = Date.now(),
  windowMs = LOOP_WINDOW_MS,
  connectionId,
  serverId,
} = {}) {
  const scopeOpts = connectionId !== undefined ? { connectionId, serverId } : {};
  const ownMarkAt = await lastOutboundProgressMarkAt(media, target, kv, scopeOpts);
  if (!ownMarkAt) return false;
  const receivedAt = Number(now);
  return Number.isFinite(receivedAt) && receivedAt >= ownMarkAt && receivedAt - ownMarkAt <= windowMs;
}

// A played-flag callback is not evidence of a new viewing. It is also what
// Jellyfin emits after Plembfin marks a newly re-added item watched. The
// callback can arrive with stale LastPlayedDate data, so use its arrival time
// as a short-window fallback after checking the persisted outbound marker.
export async function isRecentOutboundPlayedEcho(media, target, kv, {
  now = Date.now(),
  windowMs = 10 * 60 * 1000,
  connectionId,
  serverId,
} = {}) {
  const scopeOpts = connectionId !== undefined ? { connectionId, serverId } : {};
  const ownMarkAt = await lastOutboundPlayedMarkAt(media, target, kv, scopeOpts);
  if (!ownMarkAt) return false;

  const receivedAt = Number(now);
  const playedAt = Date.parse(String(media.playedAt || media.watched_at || ""));
  if (Number.isFinite(playedAt) && Math.abs(playedAt - ownMarkAt) <= windowMs) return true;

  return Number.isFinite(receivedAt) && receivedAt >= ownMarkAt && receivedAt - ownMarkAt <= windowMs;
}

export async function isRecentOutboundPlayedFlagEcho(media, target, kv, options = {}) {
  if (!media?.playedFlagOnly) return false;
  return isRecentOutboundPlayedEcho(media, target, kv, options);
}

function deferredDispatchSummary(details = "A newer local/outbound state took precedence") {
  return {
    skipped: true,
    deferred: true,
    status: "skipped",
    details,
    targetStates: [],
    results: [],
  };
}

export function shouldSuppressPlexNotificationEpisodeUnwatch(summary = {}, media = {}, state = "unwatched") {
  if (String(state).toLowerCase() !== "unwatched") return false;
  if (String(media?.source || "").toLowerCase() !== "plex") return false;
  if (String(media?.type || media?.mediaType || "").toLowerCase() !== "episode") return false;

  const event = String(media?.event || media?.watchProvenance?.event || "").toLowerCase();
  const ingestPath = String(
    media?.ingestPath
      || media?.ingest_path
      || media?.watchProvenance?.ingestPath
      || media?.watchProvenance?.ingest_path
      || "",
  ).toLowerCase();
  if (event !== "notification.viewstate" && ingestPath !== "plex_notification") return false;

  const mediaServerStates = (summary?.targetStates || []).filter((entry) =>
    ["emby", "jellyfin"].includes(String(entry?.target || "").toLowerCase()) && entry?.detail !== LEFT_OUT_TITLE_DETAIL,
  );
  // A server the title was left out of was not asked, so it is no evidence that the title was found.
  if (!mediaServerStates.length) return (summary?.targetStates || []).some((entry) => entry?.detail === LEFT_OUT_TITLE_DETAIL);

  return mediaServerStates.every((entry) => {
    const status = String(entry?.status || "").toLowerCase();
    const detail = String(entry?.detail || "").toLowerCase();
    return ["skipped", "not_found"].includes(status) && /no matching item found|no match/.test(detail);
  });
}

async function includeTrackerDispatch(summary, media, state, lane = "sync", isCancelled = () => false) {
  if (isCancelled()) {
    return {
      ...summary,
      targetStates: [
        ...(summary?.targetStates || []),
        { target: "trakt", status: "cancelled", detail: "Trakt dispatch was cancelled before it started" },
      ],
      status: "cancelled",
      details: [summary?.details, "Trakt dispatch was cancelled before it started"].filter(Boolean).join("; "),
    };
  }
  if (restoreBlocksSync(media)) return { ...summary, ...deferredDispatchSummary("Paused while an authoritative watch-history restore is running") };
  // An explicit target list is authoritative. Detail-page Force Sync uses it
  // for destination-specific repairs, which must not also mutate Trakt as an
  // unadvertised side effect.
  if (Array.isArray(media?.syncTargets)) {
    const requested = new Set(media.syncTargets.map((target) => String(target).trim().toLowerCase()).filter(Boolean));
    if (![...requested].some(isTrackerProvider)) return summary;
  }
  if (isManagedMovePaused()) return waitForStoppedTargets(summary, media, { includeTrackers: true });
  if (shouldSuppressPlexNotificationEpisodeUnwatch(summary, media, state)) {
    const detail = "Episode unwatch withheld from Trakt because no matching Emby or Jellyfin item was found";
    return {
      ...summary,
      targetStates: [
        ...(summary.targetStates || []),
        { target: "trakt", status: "skipped", detail },
      ],
      details: [summary.details, detail].filter(Boolean).join("; "),
    };
  }
  const trackerStates = (await dispatchTrackerWatchState(media, state, { lane, isCancelled }))
    .filter((entry) => entry.status !== "skipped" || entry.dismissed);
  if (!trackerStates.length) return summary;
  const normalized = trackerStates.map((entry) => ({ ...entry, status: entry.status === "failed" ? "error" : entry.status === "not_found" ? "skipped" : entry.status }));
  const targetStates = [...(summary.targetStates || []), ...normalized];
  const successes = targetStates.filter((entry) => entry.status === "success");
  const failures = targetStates.filter((entry) => entry.status === "error");
  const skipped = targetStates.filter((entry) => entry.status === "skipped");
  // A deliberate policy skip must not be reported as "no match" - that reads as
  // a broken library match rather than the choice the user actually made.
  const policySkipped = skipped.filter((entry) => entry.decision === TARGET_DECISIONS.SKIPPED_BY_POLICY);
  const unmatched = skipped.filter((entry) => entry.decision !== TARGET_DECISIONS.SKIPPED_BY_POLICY);
  const pending = targetStates.filter((entry) => entry.status === "pending");
  const cancelled = targetStates.some((entry) => entry.status === "cancelled");
  const skipNotes = [
    unmatched.length ? `no match on ${formatTargetList(unmatched)}` : "",
    policySkipNote(policySkipped, formatTargetList),
  ].filter(Boolean).join("; ");
  const onlyPending = !cancelled && !failures.length && !skipped.length && !successes.length && pending.length > 0;
  return waitForStoppedTargets({
    ...summary,
    targetStates,
    status: cancelled ? "cancelled" : failures.length ? (successes.length ? "partial" : "error") : skipped.length ? statusWithSkips(targetStates) : onlyPending ? "pending" : "success",
    details: failures.length
      ? `Synced to ${formatTargetList(successes)}; failed ${formatTargetList(failures)}`
      : cancelled ? `Synced to ${formatTargetList(successes)}; Trakt dispatch cancelled`
        : skipped.length ? `Synced to ${formatTargetList(successes)}; ${skipNotes}`
          : onlyPending ? `Queued for ${formatTargetList(pending)}` : `Successfully synced to ${formatTargetList(successes)}`,
  }, media);
}

export async function syncMediaPlaystate(media, config, kv, {
  trackDispatch = true,
  lane = "sync",
  includeTrackers = true,
  shouldDefer = null,
  catalogCache = null,
} = {}) {
  if (media?.localOnly || media?.source === "plex_personal_media") {
    return { skipped: true, status: "skipped", details: "Plex Personal Media is stored only in Plekt.", targetStates: [], results: [] };
  }
  // Before any echo claim: a claim for a write never made would swallow a later real one.
  if (media && isRestoredOnly(media)) return { skipped: true, status: "skipped", details: HELD_DETAIL, targetStates: [], results: [] };
  const isRestore = restoreSource(media);
  if (!isRestore && !watchedPlayedSyncEnabled()) {
    console.log("Sync playstate skipped: watched/played syncing is disabled");
    return { skipped: true, status: "skipped", details: "Watched/played syncing is disabled.", targetStates: [], results: [] };
  }

  if (!media?.isValid) {
    console.log("Sync skipped; invalid normalized media payload", media);
    return { skipped: true, status: "skipped", details: "Invalid normalized media payload", results: [] };
  }

  if (!trackerProviderForSource(media.source) && !["manual", "force_sync", "restore", "restore_replay", "trakt", "trakt_import", "tautulli_import", "netflix_import", "managed_profile_import", "trakt_current", COMPANION_SOURCE].includes(String(media.source || "").toLowerCase()) && !canSourceSendState(config, media, "watched")) {
    return { skipped: true, status: "skipped", details: "Source is not allowed to send watched state", targetStates: [], results: [] };
  }

  media = await resolveOrderWatch(compoundEpisodeMediaForDispatch(providerItemsForMedia(media)), config, {stateType:"watched"});

  if (await shouldDefer?.()) return deferredDispatchSummary("A newer unwatched state took precedence before watched dispatch");

  // The provider matrix runs before the loop claim so a target the policy
  // removed is never claimed as an outbound write we then never make - a stale
  // claim there would suppress a later genuine echo from that server.
  const intent = resolveWatchSyncIntent(media);
  const policyStates = [];
  const targets = [];
  // Show rewatch: a protected target is reported as skipped, never claimed or sent.
  const rewatchPartition = partitionRewatchWatchedTargets(media, targetsForMedia(media, config, "watched"), TARGET_DECISIONS.SKIPPED_BY_POLICY);
  policyStates.push(...rewatchPartition.skipped);
  for (const target of rewatchPartition.allowed) {
    // An older watch found by scheduled sync, and a server left out of the first sync (recentWatchImport.js).
    if (media.leftOutConnectionIds?.includes(target.connectionId || `legacy:${target.provider}`)) {
      policyStates.push({ ...target, decision: TARGET_DECISIONS.SKIPPED_BY_POLICY, detail: managedMoveConnectionIds().includes(target.connectionId)
        ? "Watched before this person's Plex move ended, so it is not sent by itself. Use Sync tools to fill it in."
        : "Left out of the first sync, so older watches are not sent to it. Use Sync tools to fill them in." });
      continue;
    }
    const leftOutTitle = leftOutTitleReason(media, target);
    if (leftOutTitle) {
      policyStates.push({ ...target, decision: TARGET_DECISIONS.SKIPPED_BY_POLICY, detail: leftOutTitle });
      continue;
    }
    const policy = watchTargetPolicy({
      target: target.provider,
      connectionId: target.connectionId || `legacy:${target.provider}`,
      config,
      intent,
      state: "watched",
    });
    if (policy.decision === TARGET_DECISIONS.SEND) targets.push(target);
    else policyStates.push({ ...target, decision: policy.decision, detail: policy.detail });
  }
  const paused = isManagedMovePaused();
  if (checkAndClaimLoop(media, media.source, paused ? [] : targets, kv)) {
    console.log("Sync playstate skipped: echo loop detected", { source: media.source, title: media.title });
    const sourceConnId = inboundTargetConnectionId(media, media.source);
    return {
      skipped: true,
      status: "skipped",
      details: "Echo loop caught, stopping propagation",
      targetStates: [{
        target: media.source,
        provider: media.source,
        ...(sourceConnId ? { connectionId: sourceConnId } : {}),
        status: "skipped",
        detail: "Echo loop caught, stopping propagation",
      }],
      results: [],
    };
  }
  if (paused) return waitingSummary(media, targets, policyStates, { includeTrackers });
  // Deliberately still keyed on every destination being disabled, not on the
  // target list being empty: a policy skip that removed the last media-server
  // target must fall through to the tracker dispatch below. Turning historical
  // Plex sync off scopes out Plex, never Trakt.
  if (!targets.length && allSyncDestinationsDisabled(config)) {
    const summary = summarizeResults(targets, [], policyStates);
    return { ...summary, skipped: summary.status === "skipped", results: [] };
  }
  if (restoreBlocksSync(media)) return deferredDispatchSummary("Paused while an authoritative watch-history restore is running");

  console.log("Sync playstate dispatch started", {
    source: media.source,
    title: media.title,
    intent,
    targets: targets.map((t) => targetScopeKey(t)),
    policySkipped: policyStates.map((entry) => targetScopeKey(entry)),
    type: media.type,
    ids: media.ids,
  });

  const trackingOwnerId = trackDispatch ? beginDispatchTracking(media) : "";
  try {
    const jobs = targets.map((target) => {
      const leaseKey = outboundStateLeaseKey(media, target);
      return runWithOutboundStateLease(leaseKey, "watched", async ({ shouldDefer: leaseShouldDefer }) => {
        if (restoreBlocksSync(media)) {
          return { status: "deferred", deferred: true, detail: "Paused while an authoritative watch-history restore is running" };
        }
        // A rewatch reset can begin after the target list was built.
        const rewatchBlock = rewatchWatchedPushBlock(media, target);
        const block = rewatchBlock || leftOutTitleReason(media, target);
        if (block) return { status: "skipped_by_policy", detail: block };
        // Prime the echo ledger inside the same target lease and immediately
        // before its write. Plex can emit the played notification while the
        // request is still in flight.
        if (isManagedMovePaused()) throw pausedError();
        await recordOutboundPlayedMarks(media, [target], kv);
        if (restoreBlocksSync(media) || await leaseShouldDefer()) {
          return { status: "deferred", deferred: true, detail: "A newer unwatched state took precedence" };
        }
        const result = await clientFor(target, config, media, lane, { catalogCache })();
        if (restoreBlocksSync(media) || await leaseShouldDefer()) {
          return { status: "deferred", deferred: true, detail: "A newer unwatched state took precedence" };
        }
        if (!["not_found", "skipped", "skipped_by_policy", "deferred"].includes(result?.status)) {
          await recordOutboundPlayedMarks(media, [target], kv);
          if (media[LEFT_OUT_APPROVED_KEY] === true) clearLeftOutTitle(media, target);
        }
        return result;
      }, { shouldDefer });
    });

    const results = await Promise.allSettled(jobs);
    let summary = waitForStoppedTargets(summarizePlaystateResults(targets, results, policyStates), media);

    if (isVerboseLogging()) console.log("Sync playstate dispatch completed", {
      source: media.source,
      title: media.title,
      status: summary.status,
      results: results.map((result, index) => ({
        target: targetScopeKey(targets[index]),
        status: result.status,
        reason: result.status === "rejected" ? String(result.reason?.message || result.reason) : undefined,
      })),
    });

    if (await shouldDefer?.()) summary = { ...summary, ...deferredDispatchSummary("A newer unwatched state took precedence during watched dispatch"), targetStates: summary.targetStates || [], results };

    // A deferred LAN target means this whole inbound state was superseded.
    // Never let its older tracker write escape after the newer action.
    if (includeTrackers && !summary.deferred && !restoreBlocksSync(media)) summary = await includeTrackerDispatch(summary, media, "watched", lane);
    return { ...summary, skipped: summary.status === "skipped", results };
  } finally {
    if (trackDispatch) completeDispatchTracking(trackingOwnerId);
  }
}

// Plembfin is the canonical watched-state store.  Use a synthetic manual
// source when replaying that state so every configured destination is
// considered, including the platform that originally reported the drift.
// This is intentionally separate from syncMediaPlaystate: normal inbound
// events still fan out only to the other platforms, while canonical repair
// must be able to put the reporting platform back into agreement too.
export async function syncCanonicalPlaystate(media, config, kv, state = "watched", {
  lane = "sync",
  trackDispatch = true,
  includeTrackers = true,
  catalogCache = null,
  automatic = false, // Plekt noticed the difference itself; nobody asked for this send
} = {}) {
  const leftOut = automatic && !["unwatched", "unplayed"].includes(String(state).toLowerCase()) ? managedMoveRestoreLimits(media) : [];
  if (!leftOut) return { skipped: true, status: "skipped", details: "Watched only as a moved Plex managed user, so it is not sent by itself", targetStates: [], results: [] };
  if (leftOut.length) media = { ...media, leftOutConnectionIds: leftOut };
  const canonicalMedia = {
    ...media,
    source: "manual",
    isValid: media?.isValid !== false,
    // A canonical replay projects a watch Plembfin already holds - a Force Sync,
    // an availability repair, a webhook reconcile of an older watch - so it is
    // historical by definition, whatever date it carries. Only a watch the user
    // just created is "new", and those reach the providers through
    // applyWatchedTransition/syncMediaPlaystate instead.
    //
    // This is why the source rewrite above cannot be left to speak for intent:
    // it says "manual", which would exempt every replay from the Plex policy
    // and let a whole library's history reach Plex after the user turned that
    // off. A caller restoring genuinely-live state passes its own syncIntent,
    // which wins; only an unstated intent falls back to historical.
    syncIntent: normalizeWatchSyncIntent(media?.syncIntent ?? media?.sync_intent) || "historical",
  };
  if (String(state).toLowerCase() === "unwatched" || String(state).toLowerCase() === "unplayed") {
    return syncMediaUnplayedPlaystate(canonicalMedia, config, kv, { lane, trackDispatch, includeTrackers, catalogCache });
  }
  return syncMediaPlaystate(canonicalMedia, config, kv, { lane, trackDispatch, includeTrackers, catalogCache });
}

// Force Sync can defer this cloud dispatch until every local media-server
// write has finished. Feeding the local summary back through the same merger
// preserves the exact combined success/partial/error semantics used by the
// normal inline path without counting slow Trakt work in local sync progress.
export async function appendCanonicalTrackerDispatch(summary, media, state = "watched", { lane = "sync", isCancelled = () => false } = {}) {
  if (!watchedPlayedSyncEnabled() || media?.isValid === false) return summary;
  const canonicalMedia = {
    ...media,
    source: "manual",
    isValid: media?.isValid !== false,
    syncTargets: ["trakt"],
  };
  return includeTrackerDispatch(summary, canonicalMedia, state, lane, isCancelled);
}

export async function primeCanonicalTrackerDispatchIntents(items = []) {
  if (!watchedPlayedSyncEnabled()) return 0;
  return primeTrackerWatchStateIntents(items
    .filter(({ media }) => media?.isValid !== false)
    .map(({ media, state = "watched" }) => ({
      state,
      media: {
        ...media,
        source: "manual",
        isValid: true,
        syncTargets: ["trakt"],
      },
    })));
}

export async function syncMediaUnplayedPlaystate(media, config, kv, {
  trackDispatch = true,
  lane = "sync",
  includeTrackers = true,
  shouldDefer = null,
  catalogCache = null,
} = {}) {
  if (media?.localOnly || media?.source === "plex_personal_media") {
    return { skipped: true, status: "skipped", details: "Plex Personal Media is stored only in Plekt.", targetStates: [], results: [] };
  }
  const isRestore = restoreSource(media);
  if (!isRestore && !watchedPlayedSyncEnabled()) {
    return { skipped: true, status: "skipped", details: "Watched/played syncing is disabled.", targetStates: [], results: [] };
  }

  if (!media?.isValid) {
    console.log("Sync unplayed skipped; invalid normalized media payload", media);
    return { skipped: true, status: "skipped", details: "Invalid normalized media payload", results: [] };
  }

  if (!trackerProviderForSource(media.source) && !["manual", "force_sync", "restore", "restore_replay", "trakt", "trakt_import", "tautulli_import", "trakt_current"].includes(String(media.source || "").toLowerCase()) && !canSourceSendState(config, media, "unwatched")) {
    return { skipped: true, status: "skipped", details: "Source is not allowed to send unwatched state", targetStates: [], results: [] };
  }
  media = await resolveOrderWatch(compoundEpisodeMediaForDispatch(providerItemsForMedia(media)), config, {stateType:"unwatched"});
  if (await shouldDefer?.()) return deferredDispatchSummary("A newer watched state took precedence before unplayed dispatch");
  const { allowed: targets, skipped: policyStates } = partitionLeftOutTargets(media, targetsForMedia(media, config, "unwatched"));
  const paused = isManagedMovePaused();
  if (checkAndClaimLoop(media, media.source, paused ? [] : targets, kv, "unplayed_loop")) {
    const sourceConnId = inboundTargetConnectionId(media, media.source);
    return {
      skipped: true,
      status: "skipped",
      details: "Echo loop caught, stopping propagation",
      targetStates: [{
        target: media.source,
        provider: media.source,
        ...(sourceConnId ? { connectionId: sourceConnId } : {}),
        status: "skipped",
        detail: "Echo loop caught, stopping propagation",
      }],
      results: [],
    };
  }
  if (paused) return waitingSummary(media, targets, policyStates, { includeTrackers });
  if (!targets.length && allSyncDestinationsDisabled(config)) {
    const summary = summarizeResults(targets, [], policyStates);
    return { ...summary, skipped: summary.status === "skipped", results: [] };
  }
  if (restoreBlocksSync(media)) return deferredDispatchSummary("Paused while an authoritative watch-history restore is running");

  console.log("Sync unplayed dispatch started", {
    source: media.source,
    targets: targets.map((t) => targetScopeKey(t)),
    type: media.type,
    ids: media.ids,
  });

  const trackingOwnerId = trackDispatch ? beginDispatchTracking(media) : "";
  try {
    const jobs = targets.map((target) => {
      const leaseKey = outboundStateLeaseKey(media, target);
      return runWithOutboundStateLease(leaseKey, "unwatched", async ({ shouldDefer: leaseShouldDefer }) => {
        if (restoreBlocksSync(media)) {
          return { status: "deferred", deferred: true, detail: "Paused while an authoritative watch-history restore is running" };
        }
        const leftOutTitle = leftOutTitleReason(media, target);
        if (leftOutTitle) return { status: "skipped_by_policy", detail: leftOutTitle };
        // Prime before the DELETE/unscrobble request because some servers emit
        // their callback before the outbound request resolves.
        if (isManagedMovePaused()) throw pausedError();
        await recordOutboundUnplayedMarks(media, [target], kv);

        // Progress clear and mark-unplayed are one indivisible remote state
        // operation under this lease. A newer watched write cannot slip between
        // them and then be overwritten by this older unplayed request.
        if (restoreBlocksSync(media) || await leaseShouldDefer()) {
          return { status: "deferred", deferred: true, detail: "A newer watched state took precedence" };
        }
        // Silo's UserDataSaved(TogglePlayed, played: false) clears resume state directly;
        // sending PlaybackStop(0) first would collide on Silo's same-second event watermark.
        const progressClearError = resolveTargetConfig(target, config).provider === "silo"
          ? ""
          : await clientProgressFor(target, config, { ...media, positionMs: 0 }, lane, { catalogCache, orderState: "unwatched" })().then(() => "", (error) => {
            console.log(`Resume progress clear on ${targetScopeKey(target)} during unwatch failed (non-fatal)`, error.message);
            return error.message;
          });
        if (restoreBlocksSync(media) || await leaseShouldDefer()) {
          return { status: "deferred", deferred: true, detail: "A newer watched state took precedence" };
        }

        const result = await clientUnplayedFor(target, config, media, lane, { catalogCache })();
        if (restoreBlocksSync(media) || await leaseShouldDefer()) {
          return { status: "deferred", deferred: true, detail: "A newer watched state took precedence" };
        }
        if (!["not_found", "skipped", "skipped_by_policy", "deferred"].includes(result?.status)) {
          await recordOutboundUnplayedMarks(media, [target], kv);
          if (media[LEFT_OUT_APPROVED_KEY] === true) clearLeftOutTitle(media, target);
        }
        return progressClearError ? { ...result, progressClearError } : result;
      }, { shouldDefer });
    });

    const results = await Promise.allSettled(jobs);
    let summary = waitForStoppedTargets(summarizePlaystateResults(targets, results, policyStates), media);
    if (await shouldDefer?.()) summary = { ...summary, ...deferredDispatchSummary("A newer watched state took precedence during unplayed dispatch"), targetStates: summary.targetStates || [], results };
    console.log("Sync unplayed dispatch completed", {
      source: media.source,
      results: results.map((result, index) => ({
        target: targetScopeKey(targets[index]),
        status: result.status,
        reason: result.status === "rejected" ? String(result.reason?.message || result.reason) : undefined,
      })),
    });

    if (includeTrackers && !summary.deferred && !restoreBlocksSync(media)) summary = await includeTrackerDispatch(summary, media, "unwatched", lane);
    return { ...summary, skipped: summary.status === "skipped", results };
  } finally {
    if (trackDispatch) completeDispatchTracking(trackingOwnerId);
  }
}

export async function syncMediaProgress(media, config, kv, { lane = "sync", catalogCache = null } = {}) {
  if (restoreBlocksSync(media)) return deferredDispatchSummary("Paused while an authoritative watch-history restore is running");
  const isClear = Boolean(media?.clearProgress) && Number(media.positionMs ?? media.offsetMs ?? 0) === 0;
  if (isClear ? (!media?.isValid || !["movie", "episode"].includes(media.type || media.mediaType)) : !shouldSyncResumeProgress(media)) {
    console.log("Sync progress skipped: resume payload is not actionable", {
      source: media.source,
      title: media.title,
      isValid: media.isValid,
      type: media.type,
      positionMs: media.positionMs ?? media.offsetMs,
      progress: media.progress,
    });
    return { skipped: true, status: "skipped", details: "Resume progress is not actionable", results: [] };
  }

  if (!["manual", "force_sync", "trakt_import", "tautulli_import", "trakt_current"].includes(String(media.source || "").toLowerCase()) && !canSourceSendState(config, media, "progress")) {
    return { skipped: true, status: "skipped", details: "Source is not allowed to send progress", targetStates: [], results: [] };
  }
  media = await orderProgressForDispatch(providerItemsForMedia(media), config);
  if (!media) return { skipped: true, status: "skipped", details: UNPROVEN_PROGRESS, targetStates: [], results: [] };
  const { allowed: targets, skipped: leftOut } = partitionLeftOutTargets(media, rewatchResumeTargets(media, targetsForMedia(media, config, "progress")));
  const paused = isManagedMovePaused();
  if (checkAndClaimLoop(media, media.source, paused ? [] : targets, kv, "progress_loop")) {
    console.log("Sync progress skipped: echo loop detected", { source: media.source, title: media.title });
    const sourceConnId = inboundTargetConnectionId(media, media.source);
    return {
      skipped: true,
      status: "skipped",
      details: "Echo loop caught, stopping propagation",
      targetStates: [{
        target: media.source,
        provider: media.source,
        ...(sourceConnId ? { connectionId: sourceConnId } : {}),
        status: "skipped",
        detail: "Echo loop caught, stopping propagation",
      }],
      results: [],
    };
  }
  if (paused) return waitingSummary(media, targets, leftOut, { includeTrackers: false });
  if (!targets.length && (leftOut.length || allSyncDestinationsDisabled(config))) {
    const summary = summarizeProgressResults(targets, [], leftOut);
    return { ...summary, skipped: summary.status === "skipped", results: [] };
  }
  if (restoreBlocksSync(media)) return deferredDispatchSummary("Paused while an authoritative watch-history restore is running");

  console.log("Sync progress dispatch started", {
    source: media.source,
    title: media.title,
    targets: targets.map((t) => targetScopeKey(t)),
    type: media.type,
    positionMs: media.positionMs ?? media.offsetMs,
    progress: media.progress,
    ids: media.ids,
  });

  if (restoreBlocksSync(media)) return deferredDispatchSummary("Paused while an authoritative watch-history restore is running");
  const jobs = targets.map((target) => {
    const leaseKey = outboundStateLeaseKey(media, target);
    return runWithOutboundStateLease(leaseKey, "progress", async ({ shouldDefer: leaseShouldDefer }) => {
      if (restoreBlocksSync(media)) return { status: "deferred", deferred: true, detail: "Paused while an authoritative watch-history restore is running" };
      const leftOutTitle = leftOutTitleReason(media, target);
      if (leftOutTitle) return { status: "skipped", detail: leftOutTitle };
      // Canonical state is read here, under the target lease, so a watched or
      // unwatched write that completed while this job waited cannot be undone
      // by an older resume position.
      const playstate = await getPlaystateForMedia(media).catch(() => null);
      const blockReason = isClear ? null : rewatchResumeBlockReason(media, playstate, Number(media.updatedAt || 0));
      if (blockReason) return { status: "skipped", detail: `Resume progress skipped: ${blockReason}` };

      // Prime a readable marker as well as the atomic loop claim above. Some
      // Emby/Jellyfin progress acknowledgements are parsed as unplayed events, so
      // the webhook handler needs to recognize the write before it clears local
      // playback_progress. Priming happens inside the lease, right before the write.
      if (isManagedMovePaused()) throw pausedError();
      await recordOutboundProgressMarks(media, [target], kv);
      if (restoreBlocksSync(media) || await leaseShouldDefer()) return { status: "skipped", detail: "A newer played-state write took precedence" };

      const result = await clientProgressFor(target, config, media, lane, { protectNewerView: true, catalogCache })();
      if (restoreBlocksSync(media)) return { status: "deferred", deferred: true, detail: "Paused while an authoritative watch-history restore is running" };
      return result;
    });
  });

  const results = await Promise.allSettled(jobs);
  const summary = waitForStoppedTargets(summarizeProgressResults(targets, results, leftOut), media);
  console.log("Sync progress dispatch completed", {
    source: media.source,
    title: media.title,
    status: summary.status,
    results: results.map((result, index) => ({
      target: targetScopeKey(targets[index]),
      status: result.status,
      reason: result.status === "rejected" ? String(result.reason?.message || result.reason) : undefined,
    })),
  });

  return { ...summary, skipped: summary.status === "skipped", results };
}
