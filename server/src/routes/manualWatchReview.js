import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import {
  appendSyncHistory,
  isAuthoritativeRestoreActive,
  loadMediaConfig,
} from "../utils/configStore.js";
import {
  deletePlaybackProgress,
  findWatchedByAnyMediaKeySync,
  insertWatchRecord,
  invalidateHistoryDerivedCaches,
  mediaKeyFor,
  mediaToWatchRecord,
  seriesIdsForEpisodeMedia,
  showTitleNamesSeveralShows,
  supersedeUnwatchedTransitionsForRecordSync,
  updateWatchRecord,
  updateWatchTelemetry,
  upsertPlaystateForMedia,
} from "../utils/dataRepo.js";
import { createLoopStore } from "../utils/loopStore.js";
import { syncMediaPlaystate } from "../utils/syncOrchestrator.js";
import { applyUnwatchedTransition } from "../utils/watchStateTransitions.js";
import {
  buildLibrarySkipDiagnostic,
  LIBRARY_MONITORING_PROVIDERS,
  resolveItemLibraryMembership,
  summarizeManualWatchReviewLibraryBlocks,
} from "../utils/librarySelection.js";
import { buildWatchProvenance, provenanceTelemetryLines } from "../utils/watchProvenance.js";
import { acquirePendingDispatch, withPendingDispatchHeld } from "../utils/pendingDispatchGuard.js";
import { episodeTimingRows } from "../utils/historyTargetedReads.js";
import { isoDateTime, resolveWatchImportDate } from "../utils/watchDates.js";
import {
  countPendingManualWatchReviewItems,
  LEFT_OUT_IN_SETUP,
  getManualWatchReview,
  listPendingManualWatchReviews,
  listPendingManualWatchReviewsCached,
  manualWatchReviewMedia,
  setManualWatchReviewStatus,
} from "../utils/manualWatchReview.js";
import { approveManagedImportReview } from "../utils/managedProfileReview.js";
import { MANAGED_IMPORT_SOURCE } from "../utils/managedProfilePause.js";
import { setupImportIsPlektOnly } from "../utils/initialSyncStore.js";
import { recordWatchAuditEvent } from "../utils/watchAudit.js";
import { resolveEpisodeSeriesItemId, withSeriesIdentity } from "../utils/seriesIdentity.js";
import { providerItemScopeKey } from "../utils/providerItemIds.js";
import { MEDIA_PROVIDERS } from "../utils/connectionConfig.js";
import { keepOrderProvenance, resolveOrderWatch } from "../utils/episodeOrderWatch.js";
import { readEpisodeOrder, episodeOrderError } from "../utils/episodeOrder.js";
import { approveWizardReview, isWizardReview, rejectWizardReview } from "../utils/syncWizardReview.js";
import { dismissRewatchReview, isRewatchReview } from "../utils/rewatchReviewDismiss.js"; import { approveRewatchReview } from "../utils/rewatchCompletion.js";

const approvalQueues = new Map();
const BACKGROUND_PROPAGATION_CONCURRENCY = 3;
const BULK_REVIEW_MAX_ITEMS = 150;
const backgroundPropagationQueue = [];
let activeBackgroundPropagations = 0;
const inFlightBulkReviewIds = new Set();
let bulkReviewQueueTail = Promise.resolve();

function visiblePendingReviews(reviews = []) {
  if (!inFlightBulkReviewIds.size) return reviews;
  return reviews.filter((review) => !inFlightBulkReviewIds.has(String(review.id)));
}

function libraryDecisionBlock(review, config) {
  return summarizeManualWatchReviewLibraryBlocks([review], config)[0] || null;
}

function reviewWithDecisionBlock(review, config) {
  const block = libraryDecisionBlock(review, config);
  return block
    ? { ...review, decision_blocked: true, decision_block_status: block.status, decision_block_reason: block.reason }
    : { ...review, decision_blocked: false };
}

function enqueueBulkReviewBatch(entries = []) {
  for (const entry of entries) inFlightBulkReviewIds.add(String(entry.id));
  const run = bulkReviewQueueTail.catch(() => {}).then(async () => {
    for (const entry of entries) {
      const key = String(entry.id);
      try {
        const current = getManualWatchReview(key);
        if (!current || current.status !== "pending") continue;
        if (current.review_kind === "episode_order_conflict") continue;
        if (entry.action === "remove") {
          setManualWatchReviewStatus(key, "dismissed", "orphaned_source_removed");
          continue;
        }
        if (current.review_kind === "source_mismatch") {
          if (entry.action === "dismiss") setManualWatchReviewStatus(key, "dismissed", "source_mismatch");
          continue;
        }
        if (entry.action === "dismiss") {
          await dismissReview(current);
        } else {
          await serializedApproval(current, entry.mode, entry.watchedAt, { deferSync: true });
        }
      } catch (error) {
        console.error(`Manual watch review bulk ${entry.action} failed for ${key}`, error);
      } finally {
        inFlightBulkReviewIds.delete(key);
      }
    }
  });
  bulkReviewQueueTail = run.catch(() => {});
  return run;
}

export function waitForManualWatchReviewBulkIdle() {
  return bulkReviewQueueTail;
}

function drainBackgroundPropagations() {
  while (activeBackgroundPropagations < BACKGROUND_PROPAGATION_CONCURRENCY && backgroundPropagationQueue.length) {
    const job = backgroundPropagationQueue.shift();
    activeBackgroundPropagations += 1;
    Promise.resolve()
      .then(job)
      .catch((error) => console.error("Manual watch review background propagation failed", error))
      .finally(() => {
        activeBackgroundPropagations -= 1;
        drainBackgroundPropagations();
      });
  }
}

// The pending sweep stays off the row while it waits in the queue and until its result is saved.
function enqueueReviewPropagation(watchRecordId, job) {
  const release = acquirePendingDispatch(watchRecordId);
  backgroundPropagationQueue.push(() => job().finally(() => release?.()));
  drainBackgroundPropagations();
}

async function serializedApproval(review, mode, watchedAt, options = {}) {
  const key = review.media_key || review.id;
  const previous = approvalQueues.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => {
    const current = getManualWatchReview(review.id);
    return current?.status === "pending" ? approveReview(current, mode, watchedAt, options)
      : { id: review.id, status: current?.status || review.status, review: current };
  });
  approvalQueues.set(key, pending);
  try { return await pending; }
  finally { if (approvalQueues.get(key) === pending) approvalQueues.delete(key); }
}

const REVIEW_MODES = new Set(["detected", "now", "release_day", "episode_timing", "custom"]);
// Every media app Plekt syncs watched state with, Silo included. Dismiss sends its
// unplayed correction to each configured one; the dispatcher skips a Silo
// connection whose Watch Sync writeback is not set up.
const REVIEW_SOURCES = new Set(MEDIA_PROVIDERS);

function reviewPath(req) {
  const path = req.path || new URL(req.originalUrl || req.url || "/", "https://local").pathname;
  return String(path).replace(/^\/api\/?/, "").replace(/^\/+|\/+$/g, "");
}

function reviewTelemetry(summary = {}, media = {}, mode = "now") {
  const provenance = media.watchProvenance || media.watch_provenance || {};
  const text = [
    `Origin: ${media.source || "unknown"}`,
    "Action: Marked Watched",
    `Media: ${media.title || "unknown"}`,
    `Review decision: ${mode}`,
    `Loop-check: ${summary.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary.status || "unknown"}`,
    `Details: ${summary.details || "No details"}`,
    ...provenanceTelemetryLines(provenance),
    ...(summary.targetStates || []).map((target) => {
      const label = String(target.serverName || target.connectionId || "").trim();
      const suffix = label ? ` [${label}]` : "";
      return `${String(target.target || "unknown").replace(/^./, (value) => value.toUpperCase())}${suffix} status: ${target.status}${target.detail ? ` - ${target.detail}` : ""}`;
    }),
  ].join("\n");
  return {
    text,
    structured: {
      origin: media.source || "unknown",
      originConnectionId: media.sourceConnectionId || media.connectionId || "",
      originServerId: media.sourceServerId || media.serverId || "",
      action: "watched",
      media: media.title || "unknown",
      loopCheck: summary.skipped ? "Skipped propagation" : "Passed",
      status: summary.status || "unknown",
      settled: summary.status === "settled",
      details: summary.details || "No details",
      ingestPath: provenance.ingest_path || provenance.ingestPath || "",
      sourceEvent: provenance.event || "",
      targets: Array.isArray(summary.targetStates) ? summary.targetStates : [],
    },
  };
}

function isConnectionConfigured(source = "", section = {}) {
  if (!section || section.disabled || section.status === "disabled") return false;
  if (source === "plex") return Boolean(section.baseUrl && section.token);
  return Boolean(section.baseUrl && section.apiKey && section.userId);
}

function reviewSourceConfigured(config = {}, source = "") {
  const connections = config?.connections && typeof config.connections === "object"
    ? Object.values(config.connections).filter((entry) => entry && String(entry.provider || "").trim().toLowerCase() === source)
    : [];
  if (connections.length > 0) {
    return connections.some((entry) => isConnectionConfigured(source, entry));
  }
  return isConnectionConfigured(source, config?.[source] || {});
}

function reviewConnectionId(review = {}, media = {}) {
  return String(
    review.connectionId
    || review.connection_id
    || media.sourceConnectionId
    || media.source_connection_id
    || media.connectionId
    || media.connection_id
    || "",
  ).trim();
}

function reviewServerId(review = {}, media = {}) {
  return String(
    review.serverId
    || review.server_id
    || media.sourceServerId
    || media.source_server_id
    || media.serverId
    || media.server_id
    || "",
  ).trim();
}

function reviewProviderConfig(config = {}, source = "", connectionId = "") {
  if (connectionId && config?.connections?.[connectionId]) {
    return config.connections[connectionId];
  }
  return config?.[source] || null;
}

function reviewProviderLabel(value = "") {
  const provider = String(value || "").trim().toLowerCase();
  if (provider === "plex") return "Plex";
  if (provider === "emby") return "Emby";
  if (provider === "jellyfin") return "Jellyfin";
  if (provider === "silo") return "Silo";
  if (provider === "trakt") return "Trakt";
  return provider ? provider.replace(/^./, (character) => character.toUpperCase()) : "Unknown app";
}

// A skip because the target's echo loop was caught means that app already reports
// the unwatched state (its own change came back), so the correction is in place.
// A not-found skip (movie or episode wording) means that server does not hold the
// item, so there is nothing to unmark there.
export function reviewTargetStateIsAcceptable(target = {}) {
  const status = String(target.status || "").trim().toLowerCase();
  const detail = String(target.detail || "").trim().toLowerCase();
  if (status === "success") return true;
  return status === "skipped" && (/no matching item found|no matching episode was found|skipped by the configured sync policy|echo loop caught/.test(detail));
}

function safeReviewTargetState(target = {}) {
  const provider = String(target.target || "").trim().toLowerCase();
  const status = String(target.status || "unknown").trim().toLowerCase();
  const detail = String(target.detail || "").replace(/\s+/g, " ").trim().slice(0, 320);
  return {
    target: provider || "unknown",
    provider: reviewProviderLabel(provider),
    status,
    ...(detail ? { detail } : {}),
  };
}

function reviewHasProviderIds(media = {}) {
  const ids = media.ids || {};
  return Boolean(ids.imdb || ids.tmdb || ids.tvdb);
}

function reviewSourceItemId(review = {}, media = {}) {
  const provenance = media.watchProvenance || media.watch_provenance || {};
  return String(
    review.source_item_id
    || media.itemId
    || media.providerItemId
    || provenance.item_id
    || provenance.itemId
    || "",
  ).trim();
}

// A review stored with no provider ids would otherwise be applied by show
// title and coordinates, which matches every same-title show (defect AI: a
// dismissed Scrubs 2001 S01E04 review unmarked the 2026 reboot's S01E04 too).
// Resolve the series ids from the reporting app's own item first. When they
// cannot be resolved and stored history proves the title names two shows, keep
// the review pending rather than guess.
async function reviewMediaWithIdentity(review, config) {
  const media = manualWatchReviewMedia(review);
  if (media.type !== "episode" || reviewHasProviderIds(media)) return media;
  const source = String(review.source || media.source || "").trim().toLowerCase();
  const connId = reviewConnectionId(review, media);
  const srvId = reviewServerId(review, media);
  const providerConfig = reviewProviderConfig(config, source, connId);
  const itemId = reviewSourceItemId(review, media);
  const seriesItemId = itemId && REVIEW_SOURCES.has(source)
    ? await resolveEpisodeSeriesItemId(source, itemId, providerConfig)
    : "";
  const resolved = seriesItemId
    ? await withSeriesIdentity(
      { ...media, source, itemId: media.itemId || itemId, seriesItemId },
      config,
      { connectionId: connId, serverId: srvId, providerConfig },
    )
    : null;
  if (resolved && reviewHasProviderIds(resolved)) return { ...resolved, source: media.source };
  if (showTitleNamesSeveralShows(media.showTitle || media.show_title || "")) {
    throw Object.assign(
      new Error(`Could not confirm which show "${media.title || "this episode"}" belongs to from ${reviewProviderLabel(source)}; the review remains pending.`),
      { status: 409 },
    );
  }
  return media;
}

// An episode-order refusal (a destination cannot match the exact episode) is a
// conflict the user can act on, not a server fault: answer 409 with its reason.
const isOrderMappingWarning = (error) => String(error?.message || "").startsWith("DVD order mapping warning:");
function reviewErrorStatus(error) {
  const status = Number(error?.status);
  if (Number.isInteger(status)) return status;
  return isOrderMappingWarning(error) ? 409 : 500;
}
function reviewErrorMessage(error, fallback) {
  const message = error?.message || fallback;
  return isOrderMappingWarning(error) ? `${message}. Nothing was changed and the review remains pending.` : message;
}

// A Full Sync wizard review is decided per server: dismiss rejects it (the source server is
// marked unwatched on every copy) instead of the Plekt-wide unwatch ordinary reviews perform.
async function dismissReview(review) {
  if (isWizardReview(review)) return rejectWizardReview(review);
  // A rewatch-bound review never becomes a Plekt-wide unwatch (Step 2 shield).
  if (isRewatchReview(review)) return dismissRewatchReview(review);
  if (isAuthoritativeRestoreActive()) {
    throw Object.assign(new Error("An authoritative watch-history restore is active; manual watch-state changes are paused until it completes."), { status: 409 });
  }

  // Before Continue in setup a dismissal only leaves the title out of Plekt. It never clears the server's watched mark.
  if (setupImportIsPlektOnly() || review.source === MANAGED_IMPORT_SOURCE) {
    const updated = setManualWatchReviewStatus(review.id, "dismissed", review.source === MANAGED_IMPORT_SOURCE ? "Left out of Plekt" : LEFT_OUT_IN_SETUP);
    return { id: review.id, status: "dismissed", syncStatus: "settled", targetStates: [], review: updated };
  }

  const config = await loadMediaConfig();
  const media = await reviewMediaWithIdentity(review, config);
  const reviewSource = String(review.source || "").trim().toLowerCase();
  const connId = reviewConnectionId(review, media);
  const srvId = reviewServerId(review, media);
  if (LIBRARY_MONITORING_PROVIDERS.includes(reviewSource)) {
    const decision = await resolveItemLibraryMembership(reviewSource, config, {
      ...media,
      source_item_id: review.source_item_id || media.itemId || media.providerItemId || undefined,
    }, { lane: "interactive", ...(connId ? { connectionId: connId } : {}) });
    if (!decision.allowed) {
      throw Object.assign(
        new Error(`${buildLibrarySkipDiagnostic(reviewSource, decision, media.title)} The review remains pending.`),
        { status: 409, code: "LIBRARY_NOT_MONITORED", libraryStatus: decision.status },
      );
    }
  }
  const source = String(review.source || media.source || "").trim().toLowerCase();
  if (!REVIEW_SOURCES.has(source)) {
    throw Object.assign(new Error("This review has no supported reporting app, so it remains pending."), { status: 400 });
  }
  const syncTargets = [...REVIEW_SOURCES].filter((target) => reviewSourceConfigured(config, target));
  if (!syncTargets.length) {
    throw Object.assign(new Error("No connected media apps are configured; the review remains pending."), { status: 409 });
  }

  const sourceItemId = reviewSourceItemId(review, media);
  const providerItems = {
    ...(media.providerItems || media.provider_items || {}),
  };
  const providerItemKey = providerItemScopeKey(source, { connectionId: connId, serverId: srvId }) || source;
  const sourceProviderItems = Array.isArray(providerItems[providerItemKey])
    ? providerItems[providerItemKey].map((value) => String(value || "").trim()).filter(Boolean)
    : providerItems[providerItemKey]
      ? [String(providerItems[providerItemKey]).trim()]
      : [];
  if (sourceItemId && !sourceProviderItems.length) providerItems[providerItemKey] = [sourceItemId];
  const dispatchMedia = {
    ...media,
    // This is an explicit Plembfin action, so keep it out of the automatic
    // inbound-unwatch burst guard. The reporting app is carried separately by
    // the authoritative target list below.
    source: "manual",
    ...(sourceItemId && !media.itemId ? { itemId: sourceItemId } : {}),
    providerItems,
    provider_items: providerItems,
    // Dismissing a manual review is a Plembfin-wide unwatch decision. Keep the
    // target list authoritative so every configured media app receives the
    // correction, regardless of which app reported the original watch.
    syncTargets,
  };
  if (!dispatchMedia.isValid || !["movie", "episode"].includes(dispatchMedia.type)) {
    throw Object.assign(new Error("This review does not contain a valid movie or episode identity; the review remains pending."), { status: 400 });
  }

  const result = await applyUnwatchedTransition(
    dispatchMedia,
    config,
    createLoopStore(),
    {
      includeSourcePlatform: true,
      force: true,
      lane: "interactive",
    },
  );
  // The local canonical state is updated before the outbound request. Refresh
  // derived history even when the provider rejects the correction so the UI
  // does not retain a stale watched item while the review stays pending for a
  // retry.
  await invalidateHistoryDerivedCaches("dismissManualWatchReview").catch(() => null);

  const targetStates = Array.isArray(result.summary?.targetStates) ? result.summary.targetStates : [];
  const failedTargets = targetStates.filter((target) => !reviewTargetStateIsAcceptable(target));
  if (!targetStates.length || failedTargets.length) {
    const successfulTargets = targetStates
      .filter((target) => String(target.status || "").trim().toLowerCase() === "success")
      .map((target) => reviewProviderLabel(target.target));
    const failureSummary = failedTargets.length
      ? failedTargets.map((target) => {
        const safeTarget = safeReviewTargetState(target);
        return `${safeTarget.provider}: ${safeTarget.detail || "did not confirm the correction"}`;
      }).join("; ")
      : "No provider result was returned";
    const acceptedSummary = successfulTargets.length
      ? `${successfulTargets.join(" and ")} accepted the correction. `
      : "";
    const error = new Error(
      `Could not complete the unwatched correction for "${dispatchMedia.title || "this item"}". `
      + `${acceptedSummary}Failed on ${failureSummary}. The review remains pending.`,
    );
    // This is an actionable provider-state conflict rather than an unhandled
    // server fault. Keep a small, user-safe diagnostic payload so the UI can
    // name the target app and preserve the retry context without exposing
    // configured URLs, credentials, or upstream stacks.
    Object.assign(error, {
      status: 409,
      failureTargets: failedTargets.map(safeReviewTargetState),
      targetStates: targetStates.map(safeReviewTargetState),
    });
    throw error;
  }

  await appendSyncHistory({
    mediaType: dispatchMedia.type || "unknown",
    title: dispatchMedia.title || "Unknown media",
    source: "manual",
    status: result.summary?.status || "unknown",
    details: result.summary?.details || "",
    action: "unwatched",
    targetStates: result.summary?.targetStates || [],
    rawPayloadDebug: {
      event: "manual_watch_review_dismiss",
      reviewId: review.id,
      sourcePlatform: source,
      mediaKey: mediaKeyFor(dispatchMedia),
      watchRecordId: result.id || null,
    },
  }).catch((error) => console.error("Failed to append manual review unwatch history", error));
  recordWatchAuditEvent({
    eventType: "manual_watch_review_decided",
    timestamp: Date.now(),
    action: "unwatched",
    watchRecordId: result.id || "",
    mediaKey: mediaKeyFor(dispatchMedia),
    mediaType: dispatchMedia.type,
    title: dispatchMedia.title,
    showTitle: dispatchMedia.showTitle,
    source,
    season: dispatchMedia.season,
    episode: dispatchMedia.episode,
    status: "dismissed",
    details: "Manual watch review dismissed; marked unwatched across connected media apps.",
    payload: {
      reviewId: review.id,
      sourcePlatform: source,
      targetStates: result.summary?.targetStates || [],
    },
  });

  const updated = setManualWatchReviewStatus(review.id, "dismissed");
  await invalidateHistoryDerivedCaches("dismissManualWatchReview").catch(() => null);
  return {
    id: review.id,
    status: "dismissed",
    action: "unwatched",
    source,
    syncStatus: result.summary?.status || "unknown",
    targetStates: result.summary?.targetStates || [],
    review: updated,
  };
}

// A review can carry the episode's own ids (an Emby library-history review of
// Slow Horses S06E01 held only its episode TVDB id). Use the title's proven
// series ids where the scheduled repair would, so the history row is keyed on
// the show.
function withProfileSeriesIds(media) {
  const seriesIds = seriesIdsForEpisodeMedia(media);
  if (!seriesIds) return media;
  const ids = { ...(media.ids || {}) };
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    if (seriesIds[provider]) ids[provider] = seriesIds[provider];
    else delete ids[provider];
  }
  return { ...media, ids };
}

// Playstate goes under the identity of the history row just written or
// updated. Matching on the review's own ids let an episode-id alias take the
// write while history sat under the show key, so the review stayed listed.
async function upsertPlaystateLikeHistory(media, historyRow, watchedAt) {
  const ids = {
    imdb: historyRow.imdb_id || undefined,
    tmdb: historyRow.tmdb_id || undefined,
    tvdb: historyRow.tvdb_id || undefined,
  };
  const mediaKey = historyRow.media_key || mediaKeyFor({ ...media, ids });
  await upsertPlaystateForMedia({ ...media, ids }, "watched", watchedAt, { skipInvalidate: true, mediaKey });
}

async function propagateApprovedReview(media, config, watchRecordId, review, mode, { existingWatchRecordId = "" } = {}) {
  // Nothing leaves Plekt before Continue in setup: the settled row waits for the first sync, like the imported ones.
  if (setupImportIsPlektOnly()) {
    const held = { skipped: true, status: "settled", details: "Confirmed during setup; the first sync after Continue sends it.", targetStates: [] };
    await updateWatchTelemetry(watchRecordId, reviewTelemetry(held, media, mode), { skipInvalidate: true });
    return held;
  }
  const loopStore = createLoopStore();
  const summary = await withPendingDispatchHeld(watchRecordId, async () => {
    const sent = await syncMediaPlaystate(media, config, loopStore, { lane: "interactive" }).catch((error) => ({
      skipped: false,
      status: "error",
      details: `Manual watch review propagation failed: ${error.message || String(error)}`,
      targetStates: [],
    }));
    await updateWatchTelemetry(watchRecordId, reviewTelemetry(sent, media, mode), { skipInvalidate: true });
    return sent;
  });
  await appendSyncHistory({
    mediaType: media.type || "unknown",
    title: media.title || "Unknown media",
    source: media.source || "unknown",
    status: summary.status || "unknown",
    details: summary.details || "",
    action: "watched",
    targetStates: summary.targetStates || [],
    rawPayloadDebug: {
      event: "manual_watch_review",
      reviewId: review.id,
      decisionMode: mode,
      watchedAt: media.watched_at,
      mediaKey: mediaKeyFor(media),
      // Lets Sync Activity name the server the review came from (for example a Plex share).
      originConnectionId: media.sourceConnectionId || media.connectionId || review.connection_id || "",
      originServerId: media.sourceServerId || media.serverId || review.server_id || "",
      ...(existingWatchRecordId ? { existingWatchRecordId } : {}),
    },
  }).catch((error) => console.error("Failed to append manual review sync history", error));
  return summary;
}

async function approveReview(review, requestedMode = "", requestedWatchedAt = "", { deferSync = false } = {}) {
  // Wizard reviews import by verified IDs and coordinates only, never the title-tolerant path below.
  if (isWizardReview(review)) return approveWizardReview(review);
  if (review.source === MANAGED_IMPORT_SOURCE) return approveManagedImportReview(review, requestedMode, requestedWatchedAt); // stays in Plekt only
  if (isRewatchReview(review)) return approveRewatchReview(review, requestedMode, requestedWatchedAt); // revalidated, Show rewatch Step 3
  if (isAuthoritativeRestoreActive()) {
    throw Object.assign(new Error("An authoritative watch-history restore is active; manual watch-state changes are paused until it completes."), { status: 409 });
  }

  const config = await loadMediaConfig();
  const reviewSource = String(review.source || "").trim().toLowerCase();
  if (LIBRARY_MONITORING_PROVIDERS.includes(reviewSource)) {
    const rawMedia = manualWatchReviewMedia(review);
    const connId = reviewConnectionId(review, rawMedia);
    const decision = await resolveItemLibraryMembership(reviewSource, config, {
      ...rawMedia,
      // An empty string masks the fallback to the stored provider provenance.
      source_item_id: review.source_item_id || rawMedia.itemId || rawMedia.providerItemId || undefined,
    }, { lane: "interactive", ...(connId ? { connectionId: connId } : {}) });
    if (!decision.allowed) {
      throw Object.assign(
        new Error(`${buildLibrarySkipDiagnostic(reviewSource, decision, rawMedia.title)} The review remains pending.`),
        { status: 409, code: "LIBRARY_NOT_MONITORED", libraryStatus: decision.status },
      );
    }
  }
  const requested = String(requestedMode || "").toLowerCase();
  const mode = REVIEW_MODES.has(requested)
    ? requested
    : "detected";
  let media = withProfileSeriesIds(await reviewMediaWithIdentity(review, config));
  const identity = (media.watchProvenance || media.watch_provenance)?.episode_order;
  const tvdbId = media.ids?.tvdb || media.tvdb_id;
  // A Silo review is the exception: Silo's item id is the aired episode itself, so it proves the identity.
  if (media.type === "episode" && tvdbId && readEpisodeOrder(tvdbId).order !== "official" && !identity && reviewSource !== "silo") {
    throw episodeOrderError("This review has no verified episode-order identity. It remains pending. Use Episode order on the show to check its links; this legacy review cannot be approved without identity proof.");
  }
  media = await resolveOrderWatch(media, config);
  let dateChoice;
  if (mode === "custom" || (requestedWatchedAt && requested === mode && mode !== "now")) {
    // Bulk review sends the dates shown before saving. Earlier approvals in
    // the batch can change the history used by the episode timing policy.
    const watchedAt = isoDateTime(requestedWatchedAt);
    if (!watchedAt) {
      throw Object.assign(new Error("A valid manual watch date and time is required."), { status: 400 });
    }
    if (Date.parse(watchedAt) > Date.now() + 60_000) {
      throw Object.assign(new Error("The manual watch date and time cannot be in the future."), { status: 400 });
    }
    dateChoice = {
      watchedAt,
      previewWatchedAt: watchedAt,
      requiresReview: false,
      reason: mode === "custom" ? "manual date and time" : "confirmed watch date",
    };
  } else if (mode === "detected") {
    const detectedAt = isoDateTime(review.created_at || review.updated_at); // first detection; updated_at moves with every repeat report
    const watchedAt = detectedAt
      || isoDateTime(review.observed_watched_at || media.watched_at)
      || new Date().toISOString();
    dateChoice = {
      watchedAt,
      previewWatchedAt: watchedAt,
      requiresReview: false,
      reason: "review detection time",
    };
  } else {
    const historyRows = mode === "episode_timing" ? episodeTimingRows(media) : [];
    dateChoice = resolveWatchImportDate({
      mode,
      manualMark: true,
      releaseDate: review.release_date || media.releaseDate,
      fallbackDate: review.observed_watched_at || media.watched_at,
      media,
      historyRows,
    });
  }
  const sourceItemId = reviewSourceItemId(review, media);
  if (sourceItemId && !media.itemId) media.itemId = sourceItemId;
  media.watched_at = dateChoice.watchedAt;
  media.watchProvenance = keepOrderProvenance(media.watchProvenance || media.watch_provenance, buildWatchProvenance(
    {
      source: media.source,
      event: "manual_watch_review",
      phase: "completed",
      itemId: sourceItemId,
    },
    {
      ingestPath: "manual_watch_review",
      sourceTimestamp: review.observed_watched_at || "",
      note: `Manual watch review approved with the ${mode.replaceAll("_", " ")} policy.`,
    },
  ));

  const existing = findWatchedByAnyMediaKeySync(media);
  if (existing) {
    // Reuse the existing tracker event when a poll/live completion won the race.
    // Media-server state may still need propagation, but this is not a new play.
    if (identity) media.syncTargets = [...MEDIA_PROVIDERS];
    // A review is an explicit user decision. An existing watched row is only
    // an identity match, not a reason to discard the date the user selected.
    // This is especially important when the provider flag matches an older
    // Trakt/import row under a different media key: the old implementation
    // closed the review while silently keeping that row's historical date.
    const updatedRecord = await updateWatchRecord(
      existing.id,
      { watched_at: media.watched_at },
      { auditSource: "manual_watch_review" },
    );
    if (!updatedRecord?.ok) throw new Error(updatedRecord?.error || "Stored watch record could not be updated");
    supersedeUnwatchedTransitionsForRecordSync({ ...existing, ...(updatedRecord.record || {}), id: existing.id, sync_action: "watched" });
    media.watchRecordId = existing.id;
    await deletePlaybackProgress(media).catch(() => null);
    await upsertPlaystateLikeHistory(media, existing, media.watched_at);

    recordWatchAuditEvent({
      eventType: "manual_watch_review_decided",
      timestamp: Date.now(),
      action: "watched",
      mediaKey: mediaKeyFor(media),
      mediaType: media.type,
      title: media.title,
      showTitle: media.showTitle,
      source: media.source,
      season: media.season,
      episode: media.episode,
      status: "approved",
      details: `Manual watch review approved with the ${mode.replaceAll("_", " ")} policy; existing history updated.`,
      payload: { reviewId: review.id, mode, watchedAt: media.watched_at, existingWatchRecordId: existing.id },
    });
    if (deferSync) {
      const updated = setManualWatchReviewStatus(review.id, "approved", mode);
      await invalidateHistoryDerivedCaches("approveManualWatchReview", { skipUpNextAutoSync: true }).catch(() => null);
      enqueueReviewPropagation(existing.id, async () => {
        await propagateApprovedReview(media, config, existing.id, review, mode, { existingWatchRecordId: existing.id });
        await invalidateHistoryDerivedCaches("approveManualWatchReview").catch(() => null);
      });
      return {
        id: review.id,
        status: "approved",
        mode,
        watchedAt: media.watched_at,
        watchRecordId: existing.id,
        existing: true,
        syncStatus: "pending",
        targetStates: [],
        review: updated,
      };
    }

    const summary = await propagateApprovedReview(media, config, existing.id, review, mode, { existingWatchRecordId: existing.id });
    const updated = setManualWatchReviewStatus(review.id, "approved", mode);
    await invalidateHistoryDerivedCaches("approveManualWatchReview").catch(() => null);
    return {
      id: review.id,
      status: "approved",
      mode,
      watchedAt: media.watched_at,
      watchRecordId: existing.id,
      existing: true,
      syncStatus: summary.status || "unknown",
      targetStates: summary.targetStates || [],
      review: updated,
    };
  }

  const watchRecord = mediaToWatchRecord(media, media.source || "manual");
  watchRecord.sync_action = "watched";
  watchRecord.sync_dispatch_telemetry = [
    `Origin: ${media.source || "manual"}`,
    "Loop-check: Passed",
    `Dispatch status: ${setupImportIsPlektOnly() ? "settled" : "pending"}`,
    `Details: Manual watch review approved with the ${mode.replaceAll("_", " ")} policy; queueing sync.`,
  ].join("\n");
  const inserted = await insertWatchRecord(watchRecord, { skipInvalidate: true, watchlistConfig: config });
  supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
  media.watchRecordId = inserted.id;
  await deletePlaybackProgress(media).catch(() => null);
  await upsertPlaystateLikeHistory(media, inserted.record, inserted.record.watched_at);

  recordWatchAuditEvent({
    eventType: "manual_watch_review_decided",
    timestamp: Date.now(),
    action: "watched",
    mediaKey: mediaKeyFor(media),
    mediaType: media.type,
    title: media.title,
    showTitle: media.showTitle,
    source: media.source,
    season: media.season,
    episode: media.episode,
    status: "approved",
    details: `Manual watch review approved with the ${mode.replaceAll("_", " ")} policy.`,
    payload: { reviewId: review.id, mode, watchedAt: inserted.record.watched_at },
  });
  if (deferSync) {
    const updated = setManualWatchReviewStatus(review.id, "approved", mode);
    await invalidateHistoryDerivedCaches("approveManualWatchReview", { skipUpNextAutoSync: true }).catch(() => null);
    enqueueReviewPropagation(inserted.id, async () => {
      await propagateApprovedReview({ ...media, watched_at: inserted.record.watched_at }, config, inserted.id, review, mode);
      await invalidateHistoryDerivedCaches("approveManualWatchReview").catch(() => null);
    });
    return {
      id: review.id,
      status: "approved",
      mode,
      watchedAt: inserted.record.watched_at,
      watchRecordId: inserted.id,
      syncStatus: "pending",
      targetStates: [],
      review: updated,
    };
  }

  const summary = await propagateApprovedReview({ ...media, watched_at: inserted.record.watched_at }, config, inserted.id, review, mode);
  const updated = setManualWatchReviewStatus(review.id, "approved", mode);
  await invalidateHistoryDerivedCaches("approveManualWatchReview").catch(() => null);
  return {
    id: review.id,
    status: "approved",
    mode,
    watchedAt: inserted.record.watched_at,
    watchRecordId: inserted.id,
    syncStatus: summary.status || "unknown",
    targetStates: summary.targetStates || [],
    review: updated,
  };
}

export async function handleManualWatchReview(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;

  const normalizedPath = String(path || reviewPath(req)).replace(/^\/|\/$/g, "");
  const parts = normalizedPath.split("/");
  const action = parts.length >= 3 ? parts[2] : "";
  const id = parts.length >= 2 ? decodeURIComponent(parts[1]) : "";

  if (req.method === "GET" && !action) {
    const summaryOnly = String(req.query?.summary || "") === "1";
    const forceRefresh = String(req.query?.refresh || "") === "1";
    const pendingReviews = visiblePendingReviews(forceRefresh
      ? listPendingManualWatchReviews({ includeWatchContext: !summaryOnly })
      : listPendingManualWatchReviewsCached({ includeWatchContext: !summaryOnly }));
    const config = summaryOnly ? null : await loadMediaConfig();
    const decisionBlocks = summaryOnly
      ? []
      : summarizeManualWatchReviewLibraryBlocks(pendingReviews, config);
    const annotatedReviews = summaryOnly ? [] : pendingReviews.map((review) => reviewWithDecisionBlock(review, config));
    return sendJson(res, {
      ok: true,
      // `count` is the number of logical decisions shown in the UI. Keep the
      // raw provider-row count available for diagnostics because Plex and
      // Emby can report the same episode independently and the page merges
      // those records into one row.
      count: countPendingManualWatchReviewItems(pendingReviews),
      reviewCount: pendingReviews.length,
      sourceMismatchCount: pendingReviews.filter((review) => review.review_kind === "source_mismatch").length,
      // The sidebar summary hides reviews the page has just decided. It needs
      // the ids to subtract only those the server still reports, otherwise a
      // decided review cancels out a newly flagged one.
      ...(summaryOnly ? { ids: pendingReviews.map((review) => String(review.id)) } : {}),
      reviews: annotatedReviews,
      decisionBlocks,
    }, 200, { "Cache-Control": "no-store" });
  }
  if (req.method !== "POST") return methodNotAllowed(res);
  if (id === "bulk" && !action) {
    if (isAuthoritativeRestoreActive()) {
      return sendJson(res, {
        ok: false,
        error: "An authoritative watch-history restore is active; manual watch-state changes are paused until it completes.",
      }, 409, { "Cache-Control": "no-store" });
    }
    const body = await readJson(req);
    const defaultAction = String(body.action || "approve").trim().toLowerCase();
    if (!["approve", "dismiss", "remove"].includes(defaultAction)) {
      return sendJson(res, { ok: false, error: "Bulk review action is invalid" }, 400);
    }
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length) {
      return sendJson(res, { ok: false, error: "At least one review item is required" }, 400);
    }
    if (rawItems.length > BULK_REVIEW_MAX_ITEMS) {
      return sendJson(res, { ok: false, error: `Select at most ${BULK_REVIEW_MAX_ITEMS} review records per batch.` }, 400);
    }
    const seen = new Set();
    const entries = [];
    const reviewConfig = defaultAction === "remove" || rawItems.some((item) => String(item?.action || "").trim().toLowerCase() === "remove")
      ? await loadMediaConfig()
      : null;
    for (const raw of rawItems) {
      const itemId = String(raw?.id || "").trim();
      if (!itemId || seen.has(itemId)) continue;
      seen.add(itemId);
      const itemAction = String(raw?.action || defaultAction).trim().toLowerCase();
      if (!["approve", "dismiss", "remove"].includes(itemAction)) {
        return sendJson(res, { ok: false, error: "Bulk review item action is invalid" }, 400);
      }
      const review = getManualWatchReview(itemId);
      if (!review || review.status !== "pending") continue;
      if (review.review_kind === "episode_order_conflict") continue;
      if (itemAction === "remove" && !libraryDecisionBlock(review, reviewConfig)) continue;
      entries.push({
        id: itemId,
        action: itemAction,
        mode: raw?.mode || raw?.watchImportMode || body.mode || "",
        watchedAt: raw?.watched_at || raw?.watchedAt || "",
      });
    }
    if (entries.length) enqueueBulkReviewBatch(entries);
    const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
    return sendJson(res, {
      ok: true,
      queued: true,
      background: true,
      action: defaultAction,
      accepted: entries.length,
      count: countPendingManualWatchReviewItems(pendingReviews),
      reviewCount: pendingReviews.length,
    }, 202, { "Cache-Control": "no-store" });
  }
  if (!id || !["approve", "dismiss", "remove", "defer", "episode-order-preview", "episode-order-repair"].includes(action)) return sendJson(res, { error: "Review action is invalid" }, 400);

  const review = getManualWatchReview(id);
  if (!review) return sendJson(res, { error: "Manual watch review not found" }, 404);
  if (action === "remove") {
    if (review.status !== "pending") return sendJson(res, { error: "Only pending reviews can be removed." }, 409);
    if (review.review_kind === "episode_order_conflict") return sendJson(res, { error: "Episode-order reviews cannot be removed here." }, 400);
    const config = await loadMediaConfig();
    const block = libraryDecisionBlock(review, config);
    if (!block) return sendJson(res, { error: "This review is not blocked by its current library selection, so it cannot be removed." }, 409);
    const current = getManualWatchReview(id);
    if (!current || current.status !== "pending") return sendJson(res, { error: "This review has already been decided." }, 409);
    const updated = setManualWatchReviewStatus(id, "dismissed", "orphaned_source_removed");
    const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
    return sendJson(res, {
      ok: true, id, status: "dismissed", action: "removed", review: updated,
      count: countPendingManualWatchReviewItems(pendingReviews), reviewCount: pendingReviews.length,
    }, 200, { "Cache-Control": "no-store" });
  }
  if (review.review_kind === "episode_order_conflict") {
    // Plekt-only personal-media rows are not conflicts (narrow rule): dismissing one only clears the review row, no watch state moves.
    if (action === "dismiss" && review.source === "plex_personal_media" && review.status === "pending") {
      const updated = setManualWatchReviewStatus(id, "dismissed", "episode_order_personal_media");
      const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
      return sendJson(res, {
        ok: true, id, status: "dismissed", review: updated,
        count: countPendingManualWatchReviewItems(pendingReviews), reviewCount: pendingReviews.length,
      }, 200, { "Cache-Control": "no-store" });
    }
    try {
      const { previewEpisodeOrderConflict, repairEpisodeOrderConflict } = await import("../utils/episodeOrderConflict.js");
      if (action === "episode-order-preview") return sendJson(res, await previewEpisodeOrderConflict(id), 200, { "Cache-Control": "no-store" });
      if (action === "episode-order-repair") return sendJson(res, await repairEpisodeOrderConflict(id, await readJson(req)), 200, { "Cache-Control": "no-store" });
      return sendJson(res, { error: "Review the episode identity before repairing history." }, 400);
    } catch (error) { return sendJson(res, { error: error.message }, error.status || 500); }
  }
  if (review.review_kind === "source_mismatch") {
    if (action !== "dismiss") return sendJson(res, { error: "Source mismatch reviews only support dismiss." }, 400);
    const updated = setManualWatchReviewStatus(id, "dismissed", "source_mismatch");
    const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
    return sendJson(res, {
      ok: true, id, status: "dismissed", review: updated,
      count: countPendingManualWatchReviewItems(pendingReviews), reviewCount: pendingReviews.length,
      sourceMismatchCount: pendingReviews.filter((item) => item.review_kind === "source_mismatch").length,
    }, 200, { "Cache-Control": "no-store" });
  }
  if (action === "dismiss") {
    try {
      const result = review.status === "pending"
        ? await dismissReview(review)
        : { id, status: review.status, action: "unwatched", source: review.source, review };
      const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
      return sendJson(res, {
        ok: true,
        ...result,
        count: countPendingManualWatchReviewItems(pendingReviews),
        reviewCount: pendingReviews.length,
      }, 200, { "Cache-Control": "no-store" });
    } catch (error) {
      const status = reviewErrorStatus(error);
      return sendJson(res, {
        ok: false,
        error: reviewErrorMessage(error, "Manual watch review dismissal failed"),
        ...(error.code === "LIBRARY_NOT_MONITORED" ? { code: error.code, libraryStatus: error.libraryStatus } : {}),
        ...(Array.isArray(error?.failureTargets) ? { failureTargets: error.failureTargets } : {}),
        ...(Array.isArray(error?.targetStates) ? { targetStates: error.targetStates } : {}),
      }, Number.isInteger(status) ? status : 500);
    }
  }
  if (action === "defer") {
    const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
    return sendJson(res, {
      ok: true,
      review,
      count: countPendingManualWatchReviewItems(pendingReviews),
      reviewCount: pendingReviews.length,
    });
  }

  const body = await readJson(req);
  try {
    const result = review.status === "pending"
      ? await serializedApproval(
        review,
        body.mode || body.watchImportMode,
        body.watched_at || body.watchedAt,
        { deferSync: Boolean(body.background_sync ?? body.backgroundSync) },
      )
      : { id, status: review.status, mode: review.decision_mode, watchedAt: review.media?.watched_at || "", review };
    const pendingReviews = visiblePendingReviews(listPendingManualWatchReviews({ includeWatchContext: false }));
    return sendJson(res, {
      ok: true,
      ...result,
      count: countPendingManualWatchReviewItems(pendingReviews),
      reviewCount: pendingReviews.length,
    }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    const status = reviewErrorStatus(error);
    return sendJson(res, {
      ok: false,
      error: reviewErrorMessage(error, "Manual watch review approval failed"),
      ...(error.code === "LIBRARY_NOT_MONITORED" ? { code: error.code, libraryStatus: error.libraryStatus } : {}),
    }, Number.isInteger(status) ? status : 500);
  }
}
