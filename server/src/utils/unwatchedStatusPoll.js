// Fallback unwatched-status polls for Plex, Emby and Jellyfin, and Jellyfin unwatch confirmation (split from scheduled.js).
import { lastOutboundPlayedMarkAt } from "./syncOrchestrator.js";
import { applyUnwatchedTransition } from "./watchStateTransitions.js";
import { rewatchInboundUnplayedBlock } from "./rewatchShield.js";
import { fetchPlexMetadataItem, findPlexItem, syncPlexCachedEpisodeState } from "./plexClient.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { isEmbyLikePlayed } from "./watchDates.js";
import { getCanonicalWatchState, invalidateHistoryDerivedCaches, listRecentTrackedWatchRows, listRecentlyUpdatedTrackedWatchRows, mediaKeyFor, countPlaybackProgressRows, listPlaybackProgressRowsForReplay, getPlaybackProgressForMedia } from "./dataRepo.js";
import { isTargetFulfilled, parseDispatchTelemetry, recordSyncHistory } from "./syncHistoryTelemetry.js";
import { getManualWatchReview, listPendingManualWatchReviews, manualWatchReviewMedia, setManualWatchReviewStatus } from "./manualWatchReview.js";
import { createPerUserState } from "./perUserState.js";
import { storedOrderFields } from "./playbackProgressRepository.js";
import { plexHeldStoredResume } from "./plexWatchstate.js";
import { episodeOrderSkipResult, isAlternateOrderEpisodeRow, isOrderProgress, plexUnwatchCheckTarget, prepareEpisodeOrderTarget } from "./episodeOrderWatch.js";
import { filterAuthorizedTargetItems, getProviderLibrarySelection, resolveItemLibraryMembership } from "./librarySelection.js";
import { excludeConnections, listEffectiveServerConnections } from "./connectionConfig.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { hasRecentPluginWebhook } from "./pluginUpdates.js";

function isRealConnectionId(provider = "", connectionId = "") {
  const clean = String(connectionId || "").trim();
  return Boolean(clean && clean.toLowerCase() !== `legacy:${String(provider || "").trim().toLowerCase()}`);
}

function effectiveUnwatchConnections(config = {}, provider = "") {
  const listed = listEffectiveServerConnections(config, { provider });
  if (listed.length) return listed;
  const section = config?.[provider];
  if (!section || section.disabled || !section.baseUrl) return [];
  if (provider === "plex") {
    if (!section.token) return [];
  } else if (!section.apiKey || !section.userId) {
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

function unwatchLibraryEnforced(config = {}, provider = "", conn = null) {
  const section = config?.[provider];
  return Boolean(
    config?.libraryMonitoring
      || conn?.libraryMonitoringEnforced
      || Array.isArray(conn?.monitoredLibraryIds)
      || section?.libraryMonitoringEnforced
      || Array.isArray(section?.monitoredLibraryIds),
  );
}

function unwatchLibrarySelection(config = {}, provider = "", conn = null) {
  const connId = String(conn?.connectionId || "").trim();
  const lookupKey = connId && config?.connections?.[connId] ? connId : provider;
  return getProviderLibrarySelection(config, lookupKey);
}

function embyLikeHasResumePosition(item = {}) {
  return Number(item?.UserData?.PlaybackPositionTicks || 0) > 0;
}

// Per-user, per-connection state (unbounded so >8 tenants never thrash).
const pendingPlexReviewPollState = createPerUserState(() => new Map());
const plexResumePollState = createPerUserState(() => new Map());
const unwatchedPollTimestamps = createPerUserState(() => ({
  seedAt: Date.now(),
  plex: new Map(),
  emby: new Map(),
  jellyfin: new Map(),
}));

export function resetUnwatchedPollState({ seedAt = 0 } = {}) {
  pendingPlexReviewPollState().clear();
  plexResumePollState().clear();
  const ts = unwatchedPollTimestamps();
  ts.seedAt = Number(seedAt) || 0;
  ts.plex.clear();
  ts.emby.clear();
  ts.jellyfin.clear();
}

function cursorForConnection(stateFn, connKey) {
  const map = stateFn();
  const key = String(connKey || "default");
  let entry = map.get(key);
  if (!entry) {
    entry = { next: 0 };
    map.set(key, entry);
  }
  return entry;
}

// CRITICAL MULTI-SERVER SAFETY:
// Only treat a watch_history row as confirmed on connection C when either:
//  - C was the watch's origin (`source_connection_id === C`), or a legacy
//    single-server row with empty `source_connection_id` when only one
//    connection exists for that provider; OR
//  - C is explicitly fulfilled in the row's dispatch telemetry.
// When 2+ connections of the same provider exist (e.g. Plex A and Plex B), an
// unwatched item on Plex B whose watch row was only on Plex A (and never
// fulfilled to Plex B) MUST NEVER trigger an unwatch of Plex A.
export function wasConfirmedWatchedOnConnection(record, provider, conn = {}, totalProviderConnections = 1) {
  const normProvider = String(provider || "").trim().toLowerCase();
  const rawConnId = String(conn?.connectionId || "").trim();
  const realConnId = isRealConnectionId(normProvider, rawConnId) ? rawConnId : "";
  const recSrc = String(record?.source || "").trim().toLowerCase();
  const recConnId = String(record?.source_connection_id || record?.sourceConnectionId || "").trim();

  if (recSrc.startsWith(normProvider)) {
    if (realConnId) {
      if (recConnId === realConnId) return true;
      if (!recConnId && totalProviderConnections <= 1) return true;
      // Fall through to telemetry check for sibling connection fulfillment.
    } else if (!recConnId) {
      return true;
    }
  }

  if (!isTargetFulfilled(record, normProvider, { connectionId: realConnId })) {
    return false;
  }

  // With 2+ connections of the same provider, guard against pre-multi-server
  // unscoped telemetry or forceSyncResolved blindly matching a secondary server.
  if (totalProviderConnections > 1 && realConnId) {
    const structured = parseDispatchTelemetry(record);
    const providerTargets = (structured.targets || []).filter(
      (entry) => entry.target === normProvider && entry.kind === "watched",
    );
    const exact = providerTargets.find((entry) => entry.connectionId === realConnId);
    if (exact) return exact.status === "success" || exact.status === "fulfilled";
    const hasScoped = providerTargets.some((entry) => Boolean(entry.connectionId));
    if (hasScoped) return false;
    // Unscoped legacy row: only the primary connection existed before multi-server.
    return Boolean(conn?.isPrimary);
  }

  return true;
}

// The Plex item must be the episode the progress row describes. Without this a
// different episode's unplayed state could clear the row's episode.
function plexItemMatchesProgress(item, progress) {
  if (progress.media_type !== "episode") return true;
  return Number(item.parentIndex) === Number(progress.season)
    && Number(item.index) === Number(progress.episode)
    && (!progress.show_title || !item.grandparentTitle || item.grandparentTitle === progress.show_title);
}

function progressBelongsToPlexConnection(progress, conn, totalPlexConnections) {
  const realConnId = isRealConnectionId("plex", conn?.connectionId) ? String(conn.connectionId).trim() : "";
  if (totalPlexConnections > 1 && realConnId) {
    const src = String(progress?.source || "").toLowerCase();
    const srcConn = String(progress?.source_connection_id || progress?.sourceConnectionId || "").trim();
    if (src === "plex" && !srcConn && !conn?.isPrimary) {
      return isTargetFulfilled(progress, "plex", { connectionId: realConnId, progress: true });
    }
  }
  return plexHeldStoredResume(progress, { connectionId: realConnId });
}

// The Plex items that carry the episode's TVDB ID, one for each library it is in. A read error is thrown.
async function exactPlexItems(media, plexConn, config, connectionId) {
  const target = await prepareEpisodeOrderTarget(media, "plex", plexConn, "progress", { config, connectionId });
  return episodeOrderSkipResult(target, "plex", plexConn) ? [] : [].concat(target.providerItems?.plex || []);
}

// A missed notification must also be recoverable when there was never a watch
// row or a pending review. Only positions that specific Plex server actually
// held authorize a clear.
async function checkPlexResumeUnwatches(config, plexConn, loopStore, totalPlexConnections = 1) {
  const realConnId = isRealConnectionId("plex", plexConn?.connectionId) ? String(plexConn.connectionId).trim() : "";
  const serverId = String(plexConn?.serverId || "").trim();
  const count = await countPlaybackProgressRows();
  const cursor = cursorForConnection(plexResumePollState, realConnId || "legacy:plex");
  if (!count) { cursor.next = 0; return; }
  const start = cursor.next % count;
  const rows = await listPlaybackProgressRowsForReplay({ limit: 30, offset: start });
  cursor.next = (start + rows.length) % count;
  for (const progress of rows.filter((row) => progressBelongsToPlexConnection(row, plexConn, totalPlexConnections))) {
    // A show in another episode order: the numbers can name another episode on Plex, so only the exact item counts.
    const ordered = isOrderProgress(progress);
    const proof = ordered ? storedOrderFields(progress) : {};
    if (ordered && !proof.watch_provenance) continue;
    try {
      const media = {
        title: progress.title, type: progress.media_type, source: "plex", isValid: true,
        sourceConnectionId: realConnId,
        sourceServerId: serverId,
        ids: { imdb: progress.imdb_id, tmdb: progress.tmdb_id, tvdb: progress.tvdb_id },
        season: progress.season, episode: progress.episode,
        ...(ordered ? { watchProvenance: proof.watch_provenance } : {}),
      };
      const cleared = (item) => item && item.type === media.type && Number(item.viewCount || 0) === 0
        && Number(item.viewOffset || 0) === 0 && (ordered || plexItemMatchesProgress(item, progress));
      const match = ordered ? null : await findPlexItem(plexConn, media);
      const [key, ...copies] = ordered ? await exactPlexItems(media, plexConn, config, realConnId) : [match?.ratingKey || match?.key];
      if (!key) continue;
      const item = await fetchPlexMetadataItem(plexConn, key);
      if (!cleared(item)) continue;
      // A copy in another library can still hold the position.
      if (copies.length && !(await Promise.all(copies.map((copy) => fetchPlexMetadataItem(plexConn, copy)))).every(cleared)) continue;
      if (unwatchLibraryEnforced(config, "plex", plexConn)
        && !(await resolveItemLibraryMembership("plex", config, item, { ...(realConnId ? { connectionId: realConnId } : {}), lane: "sync" })).allowed) continue;
      const plexMedia = attachNativeProviderItemId(
        { ...media, itemId: String(item.ratingKey || key) },
        "plex",
        String(item.ratingKey || key),
        { connectionId: realConnId, serverId },
      );
      const ownPlayedMarkAt = await lastOutboundPlayedMarkAt(plexMedia, "plex", loopStore, { connectionId: realConnId }).catch(() => 0);
      if (ownPlayedMarkAt > 0 && Date.now() - ownPlayedMarkAt <= 10 * 60 * 1000) continue;
      // A playback event can arrive while the live metadata lookup is pending.
      const current = await getPlaybackProgressForMedia(media);
      if (!current || current.updated_at !== progress.updated_at
        || current.position_ms !== progress.position_ms
        || !progressBelongsToPlexConnection(current, plexConn, totalPlexConnections)) continue;
      // Plekt's own watch is authoritative: a watch recorded through another source
      // (Emby, a tracker import) is not cleared by a stale Plex resume position.
      if (await getCanonicalWatchState(media) === "watched") continue;
      const result = await applyUnwatchedTransition(plexMedia, config, loopStore, { force: true });
      if (result.deferred || result.heldBackSuspiciousBurst) continue;
      await recordSyncHistory(plexMedia, result.summary, "unwatched");
      await invalidateHistoryDerivedCaches("checkPlexUnwatchedStatus").catch(() => null);
    } catch (error) {
      console.error(`Error checking Plex resume clear for '${progress.title}':`, error);
    }
  }
}

function reviewBelongsToPlexConnection(review, plexConn, totalPlexConnections) {
  if (review.source !== "plex" || review.review_kind !== "manual_watch" || !review.source_item_id) return false;
  const realConnId = isRealConnectionId("plex", plexConn?.connectionId) ? String(plexConn.connectionId).trim() : "";
  const reviewConnId = String(
    review.source_connection_id
      || review.sourceConnectionId
      || review.payload?.sourceConnectionId
      || review.payload?.connectionId
      || "",
  ).trim();
  if (realConnId && reviewConnId) return reviewConnId === realConnId;
  if (totalPlexConnections > 1 && realConnId && !reviewConnId) return Boolean(plexConn?.isPrimary);
  return true;
}

// A held Plex watched flag has no watch-history row. If the following unwatch
// emits no timeline frame, the ordinary watched-row poll cannot see it. Only
// inspect the exact Plex item on the exact Plex connection that supplied the
// flag, never another provider's review or a title-search match, and require
// its resume position to be gone.
async function checkPendingPlexReviewUnwatches(config, plexConn, loopStore, totalPlexConnections = 1) {
  const realConnId = isRealConnectionId("plex", plexConn?.connectionId) ? String(plexConn.connectionId).trim() : "";
  const serverId = String(plexConn?.serverId || "").trim();
  const reviews = listPendingManualWatchReviews({ includeWatchContext: false })
    .filter((review) => reviewBelongsToPlexConnection(review, plexConn, totalPlexConnections));
  const cursor = cursorForConnection(pendingPlexReviewPollState, realConnId || "legacy:plex");
  if (!reviews.length) { cursor.next = 0; return; }
  const start = cursor.next % reviews.length;
  const batch = Array.from({ length: Math.min(30, reviews.length) }, (_, index) => reviews[(start + index) % reviews.length]);
  cursor.next = (start + batch.length) % reviews.length;
  for (const review of batch) {
    try {
      const item = await fetchPlexMetadataItem(plexConn, review.source_item_id);
      if (!item || String(item.ratingKey) !== String(review.source_item_id)
        || item.type !== review.media_type
        || Number(item.viewCount || 0) !== 0 || Number(item.viewOffset || 0) !== 0) continue;
      if (unwatchLibraryEnforced(config, "plex", plexConn)
        && !(await resolveItemLibraryMembership("plex", config, item, { ...(realConnId ? { connectionId: realConnId } : {}), lane: "sync" })).allowed) continue;
      const media = attachNativeProviderItemId(
        {
          ...manualWatchReviewMedia(review),
          source: "plex",
          sourceConnectionId: realConnId,
          sourceServerId: serverId,
          itemId: String(item.ratingKey),
        },
        "plex",
        String(item.ratingKey),
        { connectionId: realConnId, serverId },
      );
      const ownPlayedMarkAt = await lastOutboundPlayedMarkAt(media, "plex", loopStore, { connectionId: realConnId }).catch(() => 0);
      if (ownPlayedMarkAt > 0 && Date.now() - ownPlayedMarkAt <= 10 * 60 * 1000) continue;
      // A decision or a fresh flag may have arrived during the metadata request.
      const reviewChanged = () => {
        const current = getManualWatchReview(review.id);
        return current?.status !== "pending" || current.updated_at !== review.updated_at;
      };
      if (reviewChanged()) continue;
      console.log("Cron detected Plex pending review item cleared; storing and propagating", { title: media.title });
      const result = await applyUnwatchedTransition(media, config, loopStore, { force: true, shouldDefer: reviewChanged });
      if (result.deferred || result.heldBackSuspiciousBurst) continue;
      const latest = getManualWatchReview(review.id);
      if (latest?.status === "pending" && latest.updated_at === review.updated_at) {
        setManualWatchReviewStatus(review.id, "dismissed", "unwatched");
      }
      await recordSyncHistory(media, result.summary, "unwatched");
      await invalidateHistoryDerivedCaches("checkPlexUnwatchedStatus").catch(() => null);
    } catch (error) {
      console.error(`Error checking Plex pending review for '${review.title}':`, error);
    }
  }
}

// Fallback cadence for the legacy Plex unwatch poll. Primary detection is the realtime
// notification listener; this poll only backstops events missed while the socket was down.
export const PLEX_UNWATCHED_POLL_INTERVAL_MS = Number(process.env.PLEX_UNWATCHED_POLL_INTERVAL_MS || 60 * 1000);

// Emby/Jellyfin webhooks natively report unwatch (unlike Plex), so this is a
// backstop for a missed/misconfigured webhook or a server that was offline
// when the change happened, not the primary detection path.
// For Jellyfin, per-connection polling is enabled automatically when no active
// Jellyfin plugin webhook has been observed on that server (unless explicitly
// disabled via JELLYFIN_UNWATCHED_POLL_ENABLED=false), and still requires two
// confirmations inside JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS.
export const EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED = String(process.env.EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED ?? "true").toLowerCase() !== "false";
export const EMBY_UNWATCHED_POLL_INTERVAL_MS = Number(process.env.EMBY_UNWATCHED_POLL_INTERVAL_MS || 5 * 60 * 1000);
export const JELLYFIN_UNWATCHED_POLL_INTERVAL_MS = Number(process.env.JELLYFIN_UNWATCHED_POLL_INTERVAL_MS || 5 * 60 * 1000);
const JELLYFIN_UNWATCHED_POLL_ENV = process.env.JELLYFIN_UNWATCHED_POLL_ENABLED;
const JELLYFIN_UNWATCHED_POLL_EXPLICIT_FALSE = JELLYFIN_UNWATCHED_POLL_ENV !== undefined
  && String(JELLYFIN_UNWATCHED_POLL_ENV).trim().toLowerCase() === "false";
export const JELLYFIN_UNWATCHED_POLL_ENABLED = String(JELLYFIN_UNWATCHED_POLL_ENV ?? "false").toLowerCase() !== "false";
const JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS = Number(process.env.JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS || 20 * 60 * 1000);
const EMBY_LIKE_UNWATCHED_BATCH_SIZE = 5;

export function jellyfinUnwatchedConfirmationKey(media = {}) {
  const connId = String(media?.sourceConnectionId || media?.connectionId || "").trim();
  const scope = isRealConnectionId("jellyfin", connId) ? `${connId}:` : "";
  return `jellyfin-unwatched-candidate:${scope}${mediaKeyFor(media)}`;
}

export function jellyfinMatchesContainWatched(items = []) {
  return (Array.isArray(items) ? items : []).some((item) => isEmbyLikePlayed(item));
}

// A single false Played flag is not enough to infer that a user deliberately
// marked an item unwatched. Require the same false observation twice within a
// bounded window. Webhook-based unwatches do not use this helper and remain
// immediate.
export async function confirmJellyfinUnwatchedObservation(media, loopStore, { now = Date.now(), windowMs = JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS } = {}) {
  if (!loopStore?.get || !loopStore?.put) return false;
  const key = jellyfinUnwatchedConfirmationKey(media);
  const previous = Number(await Promise.resolve(loopStore.get(key)).catch(() => 0));
  if (previous > 0 && now >= previous && now - previous <= windowMs) return true;
  await Promise.resolve(loopStore.put(key, now, { expirationTtl: Math.max(1, Math.ceil(windowMs / 1000)) })).catch(() => null);
  return false;
}

async function clearJellyfinUnwatchedObservation(media, loopStore) {
  if (!loopStore?.put) return;
  await Promise.resolve(loopStore.put(jellyfinUnwatchedConfirmationKey(media), 0, { expirationTtl: 1 })).catch(() => null);
}

async function checkSinglePlexConnectionUnwatched(config, plexConn, loopStore, totalPlexConnections) {
  if (!plexConn?.baseUrl || !plexConn?.token || plexConn.disabled) return;
  if (unwatchLibraryEnforced(config, "plex", plexConn) && !unwatchLibrarySelection(config, "plex", plexConn).hasSelectedLibraries) return;

  const realConnId = isRealConnectionId("plex", plexConn.connectionId) ? String(plexConn.connectionId).trim() : "";
  const serverId = String(plexConn.serverId || "").trim();

  await checkPendingPlexReviewUnwatches(config, plexConn, loopStore, totalPlexConnections);
  await checkPlexResumeUnwatches(config, plexConn, loopStore, totalPlexConnections);

  const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const records = (await listRecentlyUpdatedTrackedWatchRows({ limit: 100, includeScheduled: true })).filter(
    (record) => record.watched_at < threeMinutesAgo && wasConfirmedWatchedOnConnection(record, "plex", plexConn, totalPlexConnections),
  ).slice(0, 30);

  for (const record of records) {
    try {
      // The row's numbers are aired numbers; Plex may number the show differently.
      const target = plexUnwatchCheckTarget(record);
      if (target.skip) continue;
      // Only reuse the stored Plex itemId when this record originated on this exact Plex connection.
      const recConnId = String(record.source_connection_id || "").trim();
      const targetItemId = target.itemId && (!realConnId || !recConnId || recConnId === realConnId)
        ? target.itemId
        : "";
      const media = {
        title: record.title,
        type: record.media_type,
        source: "plex",
        sourceConnectionId: realConnId,
        sourceServerId: serverId,
        isValid: true,
        ...(targetItemId ? { itemId: targetItemId } : {}),
        ids: {
          imdb: record.imdb_id || undefined,
          tmdb: record.tmdb_id || undefined,
          tvdb: record.tvdb_id || undefined,
        },
        season: record.season,
        episode: record.episode,
        watchProvenance: record.watch_provenance || null,
      };

      const plexItem = targetItemId
        ? await fetchPlexMetadataItem(plexConn, targetItemId).catch(() => null)
        : await findPlexItem(plexConn, media);
      if (plexItem) {
        let confirmedItem = plexItem;
        let isWatched = Boolean(confirmedItem.viewCount && Number(confirmedItem.viewCount) > 0);
        if (!isWatched) {
          // findPlexItem can resolve an episode from a cached /allLeaves
          // snapshot in plexSeriesIdentityCache or return a bare { ratingKey }
          // reference. Always confirm against live /library/metadata/{ratingKey}
          // before treating the item as unwatched.
          const itemKey = confirmedItem.ratingKey || confirmedItem.key;
          if (itemKey) {
            const liveItem = await fetchPlexMetadataItem(plexConn, itemKey).catch(() => null);
            if (!liveItem) continue;
            syncPlexCachedEpisodeState(plexConn, liveItem);
            confirmedItem = liveItem;
            isWatched = Boolean(confirmedItem.viewCount && Number(confirmedItem.viewCount) > 0);
          }
        }
        if (!isWatched) {
          const itemId = String(confirmedItem.ratingKey || confirmedItem.key || "").trim();
          const plexMedia = attachNativeProviderItemId(
            { ...media, itemId: itemId || undefined },
            "plex",
            itemId,
            { connectionId: realConnId, serverId },
          );
          if (unwatchLibraryEnforced(config, "plex", plexConn)
            && !(await resolveItemLibraryMembership("plex", config, confirmedItem, { ...(realConnId ? { connectionId: realConnId } : {}), lane: "sync" })).allowed) continue;
          const ownPlayedMarkAt = await lastOutboundPlayedMarkAt(plexMedia, "plex", loopStore, { connectionId: realConnId }).catch(() => 0);
          if (ownPlayedMarkAt > 0 && Date.now() - ownPlayedMarkAt <= 10 * 60 * 1000) {
            console.log("Cron ignored Plex unplayed state after Plekt's own played mark", { title: record.title });
            continue;
          }

          // Show rewatch reset echoes look like real unwatches on the app;
          // the shield holds history and skips outbound dispatch.
          if (rewatchInboundUnplayedBlock(plexMedia)) {
            console.log("Cron ignored Plex unplayed state for an active rewatch reset", { title: record.title });
            continue;
          }
          console.log("Cron detected Plex item marked unwatched; storing and propagating", { title: record.title });
          const result = await applyUnwatchedTransition(plexMedia, config, loopStore, { recordId: record.id });
          if (!result.alreadyUnwatched) await recordSyncHistory(plexMedia, result.summary, "unwatched");
          await invalidateHistoryDerivedCaches("checkPlexUnwatchedStatus").catch(() => null);
        }
      }
    } catch (error) {
      console.error(`Error checking Plex unwatched status for '${record.title}':`, error);
    }
  }
}

export async function checkPlexUnwatchedStatus(config, loopStore, { connection = null, totalConnections = null } = {}) {
  if (!watchedPlayedSyncEnabled()) return;
  const allConnections = effectiveUnwatchConnections(config, "plex");
  const targets = connection ? [connection] : allConnections;
  const total = Number.isFinite(Number(totalConnections)) && Number(totalConnections) > 0
    ? Number(totalConnections)
    : Math.max(allConnections.length, targets.length);
  for (const plexConn of targets) {
    try {
      await checkSinglePlexConnectionUnwatched(config, plexConn, loopStore, total);
    } catch (error) {
      console.error(`Plex unwatched status check failed for connection '${plexConn.connectionId || "plex"}':`, error);
    }
  }
}

async function checkSingleEmbyConnectionUnwatched(config, embyConn, loopStore, totalEmbyConnections) {
  if (!embyConn?.baseUrl || !embyConn?.apiKey || !embyConn?.userId || embyConn.disabled) return;
  if (unwatchLibraryEnforced(config, "emby", embyConn) && !unwatchLibrarySelection(config, "emby", embyConn).hasSelectedLibraries) return;

  const realConnId = isRealConnectionId("emby", embyConn.connectionId) ? String(embyConn.connectionId).trim() : "";
  const serverId = String(embyConn.serverId || "").trim();
  const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const records = (await listRecentTrackedWatchRows({ limit: 100, includeScheduled: true })).filter(
    (record) => record.watched_at < threeMinutesAgo
      && wasConfirmedWatchedOnConnection(record, "emby", embyConn, totalEmbyConnections)
      && !isAlternateOrderEpisodeRow(record),
  ).slice(0, EMBY_LIKE_UNWATCHED_BATCH_SIZE);
  if (!records.length) return;

  const { findEmbyItems } = await import("./embyClient.js");

  for (const record of records) {
    try {
      const media = {
        title: record.title,
        type: record.media_type,
        source: "emby",
        sourceConnectionId: realConnId,
        sourceServerId: serverId,
        isValid: true,
        ids: {
          imdb: record.imdb_id || undefined,
          tmdb: record.tmdb_id || undefined,
          tvdb: record.tvdb_id || undefined,
        },
        season: record.season,
        episode: record.episode,
        watchProvenance: record.watch_provenance || null,
      };

      const rawItems = await findEmbyItems(embyConn, media);
      const items = unwatchLibraryEnforced(config, "emby", embyConn)
        ? (await filterAuthorizedTargetItems("emby", config, rawItems || [], { ...(realConnId ? { connectionId: realConnId } : {}), lane: "sync" })).allowed
        : (rawItems || []);
      if (!items?.length) continue;

      // Provider/title matching can return duplicate library items. One
      // watched match is positive evidence; looking only at items[0] made a
      // stale duplicate capable of turning a real watched item unwatched.
      const watchedItems = items.filter((item) => isEmbyLikePlayed(item));
      if (watchedItems.length > 0) {
        if (watchedItems.length !== items.length) {
          console.warn("Cron ignored mixed Emby match state; at least one matching item is watched", {
            title: record.title,
            itemIds: items.map((item) => item.Id),
            watchedItemIds: watchedItems.map((item) => item.Id),
          });
        }
        continue;
      }

      if (items.some(embyLikeHasResumePosition)) {
        console.log("Cron ignored Emby unplayed state with a resume position", {
          title: record.title,
          itemIds: items.filter(embyLikeHasResumePosition).map((item) => item.Id),
        });
        continue;
      }

      const ownPlayedMarkAt = Math.max(0, ...(await Promise.all(items.map((item) => (
        lastOutboundPlayedMarkAt({ ...media, itemId: item.Id || undefined }, "emby", loopStore, { connectionId: realConnId }).catch(() => 0)
      )))));
      if (ownPlayedMarkAt > 0 && Date.now() - ownPlayedMarkAt <= 10 * 60 * 1000) {
        console.log("Cron ignored Emby unplayed state after Plekt's own played mark", { title: record.title });
        continue;
      }

      const itemId = String(items[0].Id || "").trim();
      const embyMedia = attachNativeProviderItemId(
        { ...media, itemId: itemId || undefined },
        "emby",
        itemId,
        { connectionId: realConnId, serverId },
      );
      if (rewatchInboundUnplayedBlock(embyMedia)) {
        console.log("Cron ignored Emby unplayed state for an active rewatch reset", { title: record.title });
        continue;
      }
      console.log("Cron detected Emby item marked unwatched; storing and propagating", { title: record.title });
      const result = await applyUnwatchedTransition(embyMedia, config, loopStore, { recordId: record.id });
      if (!result.alreadyUnwatched) await recordSyncHistory(embyMedia, result.summary, "unwatched");
      await invalidateHistoryDerivedCaches("checkEmbyUnwatchedStatus").catch(() => null);
    } catch (error) {
      console.error(`Error checking Emby unwatched status for '${record.title}':`, error);
    }
  }
}

// Emby/Jellyfin equivalent of checkPlexUnwatchedStatus above. Their webhooks
// natively report unwatch (Plex's cannot), so this only backstops a missed or
// misconfigured webhook, or a change made while the server was unreachable -
// not the primary detection path.
export async function checkEmbyUnwatchedStatus(config, loopStore, { connection = null, totalConnections = null } = {}) {
  if (!watchedPlayedSyncEnabled()) return;
  const allConnections = effectiveUnwatchConnections(config, "emby");
  const targets = connection ? [connection] : allConnections;
  const total = Number.isFinite(Number(totalConnections)) && Number(totalConnections) > 0
    ? Number(totalConnections)
    : Math.max(allConnections.length, targets.length);
  for (const embyConn of targets) {
    try {
      await checkSingleEmbyConnectionUnwatched(config, embyConn, loopStore, total);
    } catch (error) {
      console.error(`Emby unwatched status check failed for connection '${embyConn.connectionId || "emby"}':`, error);
    }
  }
}

async function checkSingleJellyfinConnectionUnwatched(config, jfConn, loopStore, totalJellyfinConnections) {
  if (!jfConn?.baseUrl || !jfConn?.apiKey || !jfConn?.userId || jfConn.disabled) return;
  if (unwatchLibraryEnforced(config, "jellyfin", jfConn) && !unwatchLibrarySelection(config, "jellyfin", jfConn).hasSelectedLibraries) return;

  const realConnId = isRealConnectionId("jellyfin", jfConn.connectionId) ? String(jfConn.connectionId).trim() : "";
  const serverId = String(jfConn.serverId || "").trim();
  const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const records = (await listRecentTrackedWatchRows({ limit: 100, includeScheduled: true })).filter(
    (record) => record.watched_at < threeMinutesAgo
      && wasConfirmedWatchedOnConnection(record, "jellyfin", jfConn, totalJellyfinConnections)
      && !isAlternateOrderEpisodeRow(record),
  ).slice(0, EMBY_LIKE_UNWATCHED_BATCH_SIZE);
  if (!records.length) return;

  const { findJellyfinItems } = await import("./jellyfinClient.js");

  for (const record of records) {
    try {
      const media = {
        title: record.title,
        type: record.media_type,
        source: "jellyfin",
        sourceConnectionId: realConnId,
        sourceServerId: serverId,
        isValid: true,
        ids: {
          imdb: record.imdb_id || undefined,
          tmdb: record.tmdb_id || undefined,
          tvdb: record.tvdb_id || undefined,
        },
        season: record.season,
        episode: record.episode,
        watchProvenance: record.watch_provenance || null,
      };

      const rawItems = await findJellyfinItems(jfConn, media);
      const items = unwatchLibraryEnforced(config, "jellyfin", jfConn)
        ? (await filterAuthorizedTargetItems("jellyfin", config, rawItems || [], { ...(realConnId ? { connectionId: realConnId } : {}), lane: "sync" })).allowed
        : (rawItems || []);
      if (!items?.length) continue;

      // Provider/title matching can return duplicate library items. One
      // watched match is positive evidence; looking only at items[0] made a
      // stale duplicate capable of turning a real watched item unwatched.
      const watchedItems = items.filter((item) => isEmbyLikePlayed(item));
      if (jellyfinMatchesContainWatched(items)) {
        if (watchedItems.length !== items.length) {
          console.warn("Cron ignored mixed Jellyfin match state; at least one matching item is watched", {
            title: record.title,
            itemIds: items.map((item) => item.Id),
            watchedItemIds: watchedItems.map((item) => item.Id),
          });
        }
        await clearJellyfinUnwatchedObservation(media, loopStore);
        continue;
      }

      if (items.some(embyLikeHasResumePosition)) {
        await clearJellyfinUnwatchedObservation(media, loopStore);
        console.log("Cron ignored Jellyfin unplayed state with a resume position", {
          title: record.title,
          itemIds: items.filter(embyLikeHasResumePosition).map((item) => item.Id),
        });
        continue;
      }

      const ownPlayedMarkAt = Math.max(0, ...(await Promise.all(items.map((item) => (
        lastOutboundPlayedMarkAt({ ...media, itemId: item.Id || undefined }, "jellyfin", loopStore, { connectionId: realConnId }).catch(() => 0)
      )))));
      if (ownPlayedMarkAt > 0 && Date.now() - ownPlayedMarkAt <= 10 * 60 * 1000) {
        await clearJellyfinUnwatchedObservation(media, loopStore);
        console.log("Cron ignored Jellyfin unplayed state after Plekt's own played mark", { title: record.title });
        continue;
      }

      const confirmed = await confirmJellyfinUnwatchedObservation(media, loopStore);
      if (!confirmed) {
        console.log("Cron held Jellyfin unplayed state for a second confirmation", { title: record.title });
        continue;
      }

      const itemId = String(items[0].Id || "").trim();
      const jellyfinMedia = attachNativeProviderItemId(
        { ...media, itemId: itemId || undefined },
        "jellyfin",
        itemId,
        { connectionId: realConnId, serverId },
      );
      if (rewatchInboundUnplayedBlock(jellyfinMedia)) {
        await clearJellyfinUnwatchedObservation(media, loopStore);
        console.log("Cron ignored Jellyfin unplayed state for an active rewatch reset", { title: record.title });
        continue;
      }
      console.log("Cron detected Jellyfin item marked unwatched after repeated confirmation; storing and propagating", { title: record.title });
      const result = await applyUnwatchedTransition(jellyfinMedia, config, loopStore, { recordId: record.id });
      if (!result.alreadyUnwatched) await recordSyncHistory(jellyfinMedia, result.summary, "unwatched");
      await clearJellyfinUnwatchedObservation(media, loopStore);
      await invalidateHistoryDerivedCaches("checkJellyfinUnwatchedStatus").catch(() => null);
    } catch (error) {
      console.error(`Error checking Jellyfin unwatched status for '${record.title}':`, error);
    }
  }
}

export async function checkJellyfinUnwatchedStatus(config, loopStore, { connection = null, totalConnections = null } = {}) {
  if (!watchedPlayedSyncEnabled()) return;
  const allConnections = effectiveUnwatchConnections(config, "jellyfin");
  const targets = connection ? [connection] : allConnections;
  const total = Number.isFinite(Number(totalConnections)) && Number(totalConnections) > 0
    ? Number(totalConnections)
    : Math.max(allConnections.length, targets.length);
  for (const jfConn of targets) {
    try {
      await checkSingleJellyfinConnectionUnwatched(config, jfConn, loopStore, total);
    } catch (error) {
      console.error(`Jellyfin unwatched status check failed for connection '${jfConn.connectionId || "jellyfin"}':`, error);
    }
  }
}

export async function isJellyfinConnectionUnwatchedPollEnabled(conn = {}, { now = Date.now() } = {}) {
  if (!EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED || JELLYFIN_UNWATCHED_POLL_EXPLICIT_FALSE) return false;
  if (JELLYFIN_UNWATCHED_POLL_ENABLED) return true;
  const realConnId = isRealConnectionId("jellyfin", conn?.connectionId) ? String(conn.connectionId).trim() : "";
  const serverId = String(conn?.serverId || "").trim();
  const hasWebhook = await hasRecentPluginWebhook("jellyfin", {
    connectionId: realConnId,
    serverId,
    now,
  }).catch(() => false);
  return !hasWebhook;
}

// Fallback polls for Plex, Emby and Jellyfin unwatched status. Each runs at most once per its
// interval per user and per connection.
export async function runDueUnwatchedPolls({ config, loopStore, plexActive, embyActive, jellyfinActive, logger, trace, now = Date.now(), excludedConnectionIds = [] }) {
  const ts = unwatchedPollTimestamps();
  const currentNow = Number(now) || Date.now();

  if (plexActive) {
    const plexConns = effectiveUnwatchConnections(config, "plex");
    for (const conn of excludeConnections(plexConns, excludedConnectionIds)) {
      const connKey = String(conn.connectionId || "legacy:plex");
      const lastAt = ts.plex.has(connKey) ? ts.plex.get(connKey) : ts.seedAt;
      if (currentNow - lastAt < PLEX_UNWATCHED_POLL_INTERVAL_MS) continue;
      ts.plex.set(connKey, currentNow);
      trace(`Scheduled Sync: checking Plex unwatched status (fallback poll${conn.serverName ? ` - ${conn.serverName}` : ""})...`);
      await checkPlexUnwatchedStatus(config, loopStore, { connection: conn, totalConnections: plexConns.length }).catch((error) => {
        logger(`Scheduled Sync ERROR: checkPlexUnwatchedStatus failed: ${error.message}`);
      });
    }
  }

  if (EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED && embyActive) {
    const embyConns = effectiveUnwatchConnections(config, "emby");
    for (const conn of excludeConnections(embyConns, excludedConnectionIds)) {
      const connKey = String(conn.connectionId || "legacy:emby");
      const lastAt = ts.emby.has(connKey) ? ts.emby.get(connKey) : ts.seedAt;
      if (currentNow - lastAt < EMBY_UNWATCHED_POLL_INTERVAL_MS) continue;
      ts.emby.set(connKey, currentNow);
      trace(`Scheduled Sync: checking Emby unwatched status (fallback poll${conn.serverName ? ` - ${conn.serverName}` : ""})...`);
      await checkEmbyUnwatchedStatus(config, loopStore, { connection: conn, totalConnections: embyConns.length }).catch((error) => {
        logger(`Scheduled Sync ERROR: checkEmbyUnwatchedStatus failed: ${error.message}`);
      });
    }
  }

  if (EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED && !JELLYFIN_UNWATCHED_POLL_EXPLICIT_FALSE && jellyfinActive) {
    const jfConns = effectiveUnwatchConnections(config, "jellyfin");
    for (const conn of excludeConnections(jfConns, excludedConnectionIds)) {
      const connKey = String(conn.connectionId || "legacy:jellyfin");
      const lastAt = ts.jellyfin.has(connKey) ? ts.jellyfin.get(connKey) : ts.seedAt;
      if (currentNow - lastAt < JELLYFIN_UNWATCHED_POLL_INTERVAL_MS) continue;
      if (!(await isJellyfinConnectionUnwatchedPollEnabled(conn, { now: currentNow }))) continue;
      ts.jellyfin.set(connKey, currentNow);
      trace(`Scheduled Sync: checking Jellyfin unwatched status (fallback poll${conn.serverName ? ` - ${conn.serverName}` : ""})...`);
      await checkJellyfinUnwatchedStatus(config, loopStore, { connection: conn, totalConnections: jfConns.length }).catch((error) => {
        logger(`Scheduled Sync ERROR: checkJellyfinUnwatchedStatus failed: ${error.message}`);
      });
    }
  }
}
