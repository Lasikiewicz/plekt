import { rewatchWebhookUnplayedResponse } from "../utils/rewatchShield.js";
import { webhookRewatchResponse } from "../utils/rewatchCompletion.js";
import { applyPlexScrobbleToStop, notePlexScrobble } from "../utils/plexSessionCompletion.js";
import { embyLikeUnplayedIsPartWatchedClear } from "../utils/plexWatchstate.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { verifyWebhookToken } from "../appConfig.js";
import { createLoopStore } from "../utils/loopStore.js";
import { runWithConcurrency } from "../utils/concurrency.js";
import { deleteActiveSession, upsertActiveSession } from "../utils/activeSessions.js";
import {
  activeSyncOperation, isAuthoritativeRestoreActive, loadMediaConfig, loadRuntimeState,
  setRuntimeState, SYNC_OPERATION_SCHEDULED,
} from "../utils/configStore.js";
import { missedFeedEvent, missedMarkIsOutdated } from "../utils/pluginEventFeedState.js";
import { isPluginFeedRequest, noteConnectionEventArrival } from "../utils/liveSessionViewers.js";
import { withSeriesIdentity } from "../utils/seriesIdentity.js";
import { isUpNextSeedDeviceId } from "../utils/embyClient.js";
import { normalizeProviderIds } from "../utils/parsers.js";
import {
  clearOutboundPlayedMarks,
  isRecentOutboundJellyfinNextUpNudge,
  isRecentOutboundRailRefresh,
  isRecentOutboundPlayedEcho,
  isRecentOutboundPlayedFlagEcho,
  isRecentOutboundProgressEcho,
  isRecentOutboundUnplayedFlagEcho,
  isRecentWizardPlayedEcho,
  isRecentWizardUnplayedEcho,
  shouldSyncResumeProgress,
  syncCanonicalPlaystate,
  syncMediaPlaystate,
  syncMediaProgress,
  outboundStateLeaseIdentity,
} from "../utils/syncOrchestrator.js";
import {
  resumePositionUnchanged, resumeProgressAuthorityTimestamp, resumeProgressEventTimestamp,
  resumeWebhookPhaseForPlaystate,
} from "../utils/resumeAuthority.js";
import { acquirePendingDispatch, withPendingDispatchHeld } from "../utils/pendingDispatchGuard.js";
import { acquireKeyedLock } from "../utils/keyedLock.js";
import { tryNewestWinsPartial } from "../utils/resumeNewestWinsDeps.js";
import { rewatchResumeBlockReason, rewatchResumeBlocksStored } from "../utils/rewatchResume.js";
import { checkTrackersAfterMediaEvent } from "../utils/trackerSync.js";
import { buildWatchProvenance } from "../utils/watchProvenance.js";
import { storePlexPersonalWatch } from "../utils/plexPersonalWatch.js";
import { buildLibrarySkipDiagnostic, LIBRARY_MONITORING_PROVIDERS, resolveItemLibraryMembership } from "../utils/librarySelection.js";
import { checkIncomingEpisodeSourceMismatch } from "../utils/sourceMismatch.js";
import { episodeTimingRows } from "../utils/historyTargetedReads.js";
import { localCalendarDay, releaseDateForItem, resolveWatchImportDate, runtimeMinutesForSourceItem } from "../utils/watchDates.js";
import { watchImportMode } from "../utils/tuning.js";
import {
  dismissPendingManualWatchReviewsForMedia, hasPendingManualWatchReviewForMedia,
  enqueueManualWatchReview,
} from "../utils/manualWatchReview.js";
import { auditSourceEventPayload, recordWatchAuditEvent } from "../utils/watchAudit.js";
import {
  captureWebhookTestMark, discountEchoForWebhookTest, isHeldWebhookTestEvent,
  noteRejectedWebhookForTest, observeWebhookForTest,
} from "../utils/webhookTest.js";
import { ROUTED_WEBHOOK, routeLinkedWebhook, webhookUserMismatch } from "../utils/webhookUserRouting.js";
import {
  annotateWebhookMediaConnection, checkWebhookOutboundEcho, clearWebhookOutboundMarks,
  configForWebhookConnection, resolveWebhookConnection,
} from "../utils/webhookConnectionScope.js";
import { queueTmdbMetadataWarmup } from "../utils/tmdbGateway.js";
import { mediaIsUpNextRailSeed } from "../utils/upNextSeedLedger.js";
import { UNPROVEN_PROGRESS, keepOrderProvenance, resolveOrderWatch } from "../utils/episodeOrderWatch.js";
import { resolveOrderProgress } from "../utils/episodeOrderProgress.js";
import { guardPlaybackProgressAgainstDismissal } from "../utils/upNextRemovalPropagation.js";
import { undropTitleForLivePlay } from "../utils/droppedTitles.js";
import {
  deletePlaybackProgress, getWatchRecordByMediaKey, invalidateHistoryDerivedCaches,
  insertWatchRecord, mediaToPlaybackProgressRecord, mediaToWatchRecord, mediaKeyFor,
  showTitleFrom, updatePlaybackProgressTelemetry, updateWatchTelemetry,
  upsertPlaybackProgress, upsertPlaystateForMedia, getCachedHistory,
  findWatchedByAnyMediaKey, isDeletedWatchSuppressed, getPlaybackProgressForMedia,
  getPlaystateForMedia,
} from "../utils/dataRepo.js";
import { shouldSkipPostRestoreCompletedWebhook } from "./backups.js";
import { EMBY_LIKE_SOURCES, applyWatchedStateToNewItem, queueNewContainer } from "./newItemSync.js";
import { posterPathFromMedia, normalizeWebhook } from "./webhookMedia.js";
import { dispatchTelemetryByConnection, formatDispatchTelemetry, recordSyncHistory, platformLabel } from "./syncRecording.js";
import { applyManualUnwatch } from "./manualWatches.js";

function isSyntheticUpNextWebhook(media = {}) {
  if (!["emby", "jellyfin"].includes(String(media.source || "").trim().toLowerCase())) return false;
  const client = media.client && typeof media.client === "object" ? media.client : {};
  return [media.deviceId, media.device_id, client.deviceId, client.device_id, client.DeviceId]
    .some(isUpNextSeedDeviceId);
}

function formatProgressTelemetry(summary, media) {
  const positionMs = Number(media.positionMs ?? media.offsetMs ?? 0);
  const lines = [
    `Origin: ${media.source || "unknown"}`,
    `Media: ${media.title || "unknown"}`,
    `Resume position: ${Math.round(positionMs / 1000)}s`,
    `Progress: ${Number(media.progress || 0).toFixed(1)}%`,
    `Loop-check: ${summary.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary.status || "unknown"}`,
    `Details: ${summary.details || "No details"}`,
  ];
  for (const state of summary.targetStates || []) {
    const label = state.serverName || state.connectionId;
    lines.push(`${platformLabel(state.target)}${label ? ` [${label}]` : ""} progress status: ${state.status}${state.detail ? ` - ${state.detail}` : ""}`);
  }
  return lines.join("\n");
}

function recordPlaybackEndedAudit(media = {}, { status = "completed", details = "Playback ended." } = {}) {
  const playedAt = Date.parse(String(media.playedAt || media.watched_at || ""));
  recordWatchAuditEvent({
    eventType: "playback_ended",
    timestamp: Number.isFinite(playedAt) ? playedAt : Date.now(),
    action: "playback",
    mediaKey: mediaKeyFor(media),
    mediaType: media.type || media.mediaType,
    title: media.title,
    showTitle: media.showTitle || media.show_title,
    source: media.source,
    sourceEvent: media.event,
    phase: "ended",
    watchProvenance: media.watchProvenance || media.watch_provenance,
    ids: media.ids,
    season: media.season,
    episode: media.episode,
    itemId: media.itemId,
    sessionId: media.sessionId || media.session_id,
    user: media.user,
    device: media.device || media.deviceName || media.client?.deviceName,
    deviceId: media.deviceId || media.device_id || media.client?.deviceId,
    client: media.clientName || media.client?.client || media.client?.product || media.client?.platform,
    clientVersion: media.clientVersion || media.client?.version,
    status,
    details,
    payload: {
      progress: media.progress,
      offsetMs: media.offsetMs ?? media.positionMs,
      durationMs: media.durationMs,
      playedAt: media.playedAt || media.watched_at || "",
    },
  });
}

function webhookWatchFingerprint(media = {}, releaseDate = "") {
  return [
    media.source,
    media.event,
    media.itemId,
    media.type,
    media.season,
    media.episode,
    releaseDate,
  ].map((value) => String(value ?? "").trim()).join(":");
}

function isExplicitPlayedFlagEvent(media = {}) {
  const eventKey = String(media.event || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return ["itemmarkplayed", "itemmarkedplayed", "itemmarkedasplayed", "itemplayed"].includes(eventKey);
}

// Emby and Jellyfin events that say the person marked it played. Jellyfin sends a user data save with the reason
// TogglePlayed. Only these may put an approved Manual Watch review back in front of the person.
function isRepeatPlayedMark(media = {}) {
  if (!EMBY_LIKE_SOURCES.has(String(media.source || "").toLowerCase())) return false;
  return isExplicitPlayedFlagEvent(media)
    || (media.playedFlagOnly === true && String(media.saveReason || "").toLowerCase() === "toggleplayed");
}

async function resolveWebhookFlagWatchDate(media = {}) {
  const mode = watchImportMode();
  const historyRows = mode === "episode_timing" ? episodeTimingRows(media) : [];
  const dateChoice = resolveWatchImportDate({
    mode,
    manualMark: true,
    releaseDate: media.releaseDate || "",
    fallbackDate: "",
    media: {
      ...media,
      runtimeMinutes: media.runtimeMinutes || runtimeMinutesForSourceItem(media, media.source),
    },
    historyRows,
  });
  return { mode, dateChoice };
}

export async function handleWebhook(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  // The header was named for Plembfin before the rename; webhooks set up then still send it.
  const headerToken = String(req.get("x-plekt-webhook-secret") || "").trim();
  const legacyHeaderToken = String(req.get("x-plembfin-webhook-secret") || "").trim();
  const authToken = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const queryToken = String(req.query?.token || "").trim();
  if (!req[ROUTED_WEBHOOK] && !isPluginFeedRequest(req) && ![headerToken, legacyHeaderToken, authToken, queryToken].some((token) => verifyWebhookToken(token))) {
    noteRejectedWebhookForTest();
    return sendJson(res, { error: "Unauthorized" }, 401);
  }
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, {
      ok: true,
      inserted: false,
      skipped: true,
      reason: "Authoritative watch-history restore is active; inbound watch events are paused until it completes.",
    }, 202);
  }

  let media;
  try {
    media = await normalizeWebhook(req);
    console.log("Webhook received", {
      source: media.source,
      title: media.title,
      phase: media.phase,
      type: media.type,
      isValid: media.isValid,
      ids: media.ids,
    });
    observeWebhookForTest(media);
  } catch (error) {
    console.error("Webhook body parsing failed", error);
    return sendJson(res, { error: "Invalid webhook body" }, 400);
  }

  const config = await loadMediaConfig();
  // A linked person's play on the administrator's webhook runs in that user's context (utils/webhookUserRouting.js).
  if (await routeLinkedWebhook(req, res, media, config, handleWebhook, loadMediaConfig)) return;
  const resolvedConn = resolveWebhookConnection(media, config, req);
  annotateWebhookMediaConnection(media, resolvedConn);
  if (resolvedConn.disabled) return sendJson(res, { ok: true, ignored: true, reason: resolvedConn.connectionId ? "Source server connection is disabled" : "Source platform is disabled" });
  const connOpts = resolvedConn.connectionId ? { connectionId: resolvedConn.connectionId, serverId: resolvedConn.serverId } : {};
  const scopedConfig = configForWebhookConnection(config, media.source, resolvedConn);

  if (isSyntheticUpNextWebhook(media)) {
    discountEchoForWebhookTest(media);
    console.log("Webhook: ignored synthetic Up Next rail seed playback", {
      source: media.source,
      title: media.title,
      event: media.event,
      phase: media.phase,
      deviceId: media.deviceId,
    });
    await deleteActiveSession(media).catch(() => null);
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    return sendJson(res, {
      ok: true,
      active: false,
      inserted: false,
      propagated: false,
      skipped: true,
      reason: "Legacy Up Next rail seed playback is synthetic, not user playback",
    });
  }
  if (!resolvedConn.mismatch && noteConnectionEventArrival(resolvedConn.connectionId, { req, media })) return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Same plugin event already arrived by webhook or plugin event feed" });

  // Explicit library monitoring gate: run BEFORE metadata enrichment, series
  // identity lookups, episode-order resolution, history, review, session, or
  // outbound dispatch. Non-video events and empty selections stop with zero
  // external API calls.
  if (LIBRARY_MONITORING_PROVIDERS.includes(String(media.source || "").toLowerCase())) {
    const libraryDecision = await resolveItemLibraryMembership(media.source, config, media, { lane: "sync", connectionId: resolvedConn.connectionId });
    if (!libraryDecision.allowed) {
      const diagnostic = buildLibrarySkipDiagnostic(media.source, libraryDecision, media.title);
      console.log("Webhook skipped: library monitoring", {
        source: media.source,
        title: media.title,
        phase: media.phase,
        status: libraryDecision.status,
        libraryId: libraryDecision.libraryId,
      });
      // Keep diagnostics bounded: do not spam sync_history for non-video drops or
      // active playback progress pings from unselected libraries.
      if (libraryDecision.status !== "non_video" && media.phase !== "active") {
        await recordSyncHistory(media, {
          status: "skipped",
          details: diagnostic,
          targetStates: [],
        }, media.phase || "webhook").catch(() => null);
      }
      return sendJson(res, {
        ok: true,
        inserted: false,
        skipped: true,
        reason: diagnostic,
        libraryStatus: libraryDecision.status,
      });
    }
    media.libraryId = libraryDecision.libraryId;
    media.libraryRevision = libraryDecision.revision;
    if (media.watchProvenance && typeof media.watchProvenance === "object") {
      media.watchProvenance = {
        ...media.watchProvenance,
        library_id: libraryDecision.libraryId,
        library_revision: libraryDecision.revision,
      };
    }
  }

  const mismatchedUser = config ? webhookUserMismatch(media, config, req, resolvedConn) : "";
  if (mismatchedUser) {
    await recordSyncHistory(media, {
      status: "skipped",
      details: `Webhook ignored because ${mismatchedUser} user did not match configured user`,
      targetStates: [],
    }, media.phase || "webhook").catch(() => null);
    return sendJson(res, { ok: true, ignored: true, reason: "User mismatch" });
  }

  if (media.localOnly) {
    const inserted = media.phase === "completed" && await storePlexPersonalWatch(media, media.playedAt);
    return sendJson(res, { ok: true, inserted, propagated: false });
  }

  // Resolve series identity before deriving keys or interpreting episode order.
  media = await withSeriesIdentity(media, scopedConfig, connOpts);
  if (["completed", "unplayed"].includes(media.phase)) { try { media = await resolveOrderWatch(media, config); } catch (error) { await recordSyncHistory(media, {status:"error",details:error.message,targetStates:[]}, "mapping").catch(()=>null); return sendJson(res,{error:error.message,code:"EPISODE_MAPPING_REQUIRED",inserted:false},409); } }
  if (media.phase === "ended") {
    // The numbers of a stopped play are the server's own. The Now Playing card is stored under them, so it goes first.
    const proven = await resolveOrderProgress(media, config);
    if (proven !== media) await deleteActiveSession(media).catch(() => null);
    if (!proven) {
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      await recordSyncHistory(media, { status: "skipped", details: UNPROVEN_PROGRESS, targetStates: [] }, "progress").catch(() => null);
      return sendJson(res, { ok: true, inserted: false, skipped: true, reason: UNPROVEN_PROGRESS });
    }
    media = proven;
  }

  if (missedFeedEvent(req) && missedMarkIsOutdated(req, media, await getPlaystateForMedia(media).catch(() => null))) {
    return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "The title changed in Plekt after this missed mark" });
  }
  if (missedFeedEvent(req) && media.phase === "completed" && !media.playedFlagOnly && media.playedAt) media.watched_at = media.playedAt; // Not the time it reached Plekt

  recordWatchAuditEvent({
    eventType: "source_event",
    timestamp: Date.now(),
    action: media.phase === "unplayed" ? "unwatched" : media.phase,
    mediaKey: mediaKeyFor(media),
    mediaType: media.type || media.mediaType,
    title: media.title,
    source: media.source,
    sourceEvent: media.event,
    phase: media.phase,
    watchProvenance: media.watchProvenance || media.watch_provenance,
    ids: media.ids,
    season: media.season,
    episode: media.episode,
    itemId: media.itemId,
    sessionId: media.sessionId,
    user: media.user,
    device: media.device,
    deviceId: media.deviceId,
    client: media.client,
    clientVersion: media.clientVersion,
    status: media.isValid ? "received" : "ignored",
    details: media.isValid
      ? `Received ${media.event || "source event"} from ${media.source || "unknown source"}.`
      : `Received source event but did not process it: ${media.phase === "ignored" ? "unsupported event" : "missing required media fields"}.`,
    payload: auditSourceEventPayload({
      rawPayloadDebug: media.rawPayloadDebug || null,
      watchProvenance: media.watchProvenance || media.watch_provenance || null,
      request: {
        userAgent: req.get("user-agent") || "",
        remoteAddress: req.ip || req.socket?.remoteAddress || "",
      },
    }, media.isValid),
  });

  await setRuntimeState({
    lastWebhookReceived: {
      timestamp: Date.now(),
      source: media.source || "unknown",
      title: media.title || "unknown",
      event: media.event || "unknown",
      phase: media.phase || "unknown",
      isValid: Boolean(media.isValid),
    },
  }).catch(() => null);

  if (!media.isValid) {
    console.log("Webhook skipped: invalid media", {
      source: media.source,
      title: media.title,
      phase: media.phase,
      reason: media.phase === "ignored" ? "unsupported event" : "missing required media fields",
    });
    await recordSyncHistory(media, {
      status: "skipped",
      details: `Webhook ignored: ${media.phase === "ignored" ? "unsupported event" : "missing required media fields"}`,
      targetStates: [],
    }, media.phase || "webhook").catch(() => null);
    return sendJson(res, {
      ok: true,
      inserted: false,
      skipped: true,
      reason: "Unsupported event or missing provider IDs",
    });
  }
  // While an authoritative restore is pushing fresh state to the apps, ignore inbound
  // webhooks â€” they are the apps echoing our own marks back and would re-record as
  // watched-today. Real user plays resume the moment the restore job finishes.
  const restoreRuntime = await loadRuntimeState();
  const activeOperation = activeSyncOperation(restoreRuntime);
  if (activeOperation && activeOperation.kind !== SYNC_OPERATION_SCHEDULED) {
    console.log("Webhook ignored: sync operation in progress (suppressing app echo)", {
      source: media.source,
      title: media.title,
      phase: media.phase,
      operation: activeOperation.kind,
    });
    await recordSyncHistory(media, {
      status: "skipped",
      details: `Webhook ignored: ${activeOperation.kind} in progress`,
      targetStates: [],
    }, media.phase || "webhook").catch(() => null);
    return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Sync operation in progress" });
  }

  const loopStore = createLoopStore();
  media.posterUrl = posterPathFromMedia(media);



  // After a webhook delivery test (a server's Plugin & webhook section on Media Servers) captured an item, a duplicate
  // mark-played or the echo of its unmark is dropped here; capture itself happens
  // below, once the Plekt-echo guards have run.
  if (isHeldWebhookTestEvent(media)) {
    console.log("Webhook: held by the webhook delivery test", { source: media.source, title: media.title, event: media.event });
    return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Webhook delivery test" });
  }

  if (isSyntheticUpNextWebhook(media)) {
    discountEchoForWebhookTest(media);
    console.log("Webhook: ignored synthetic Up Next rail seed playback", {
      source: media.source,
      title: media.title,
      event: media.event,
      phase: media.phase,
      deviceId: media.deviceId,
    });
    await deleteActiveSession(media).catch(() => null);
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    return sendJson(res, {
      ok: true,
      active: false,
      inserted: false,
      propagated: false,
      skipped: true,
      reason: "Legacy Up Next rail seed playback is synthetic, not user playback",
    });
  }

  if (media.phase === "completed" && media.type === "episode") {
    await checkIncomingEpisodeSourceMismatch(media, { runKey: `webhook:${Date.now()}` }).catch((error) => {
      console.warn("Incoming episode mismatch check skipped", error?.message || error);
      return null;
    });
  }

  // A Next Up promotion updates only the predecessor's LastPlayedDate so
  // Jellyfin can sort the series. Jellyfin emits the same UserDataSaved/
  // played-flag callback for that write as it does for a real Mark played
  // action. It is ordering metadata, not a watch, so consume the callback
  // before the normal canonical replay path gets a chance to run.
  if (
    media.source === "jellyfin"
    && media.playedFlagOnly === true
    && await checkWebhookOutboundEcho(isRecentOutboundJellyfinNextUpNudge, [media, loopStore], connOpts, config, "jellyfin")
  ) {
    discountEchoForWebhookTest(media);
    console.log("Webhook: ignored Jellyfin Next Up ordering nudge", {
      title: media.title,
      event: media.event,
      itemId: media.itemId,
    });
    await deletePlaybackProgress(media).catch(() => null);
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    return sendJson(res, {
      ok: true,
      inserted: false,
      propagated: false,
      skipped: true,
      reason: "Jellyfin Next Up ordering nudge, not a watch",
    });
  }

  // The native rail refresh's unplayed/played toggle of a watched predecessor
  // echoes back as flag events. Consume them before any canonical lookup: the
  // generic unplayed-echo check defers to the playstate row it resolves, which
  // can be an older series-keyed unwatch while the watch sits under other ids,
  // and the echo then deleted real watch history (defect AG).
  if (
    ["emby", "jellyfin"].includes(String(media.source || "").toLowerCase())
    && (media.phase === "unplayed" || media.playedFlagOnly === true)
    && await checkWebhookOutboundEcho(isRecentOutboundRailRefresh, [media, media.source, loopStore], connOpts, config, media.source)
  ) {
    discountEchoForWebhookTest(media);
    console.log("Webhook: ignored native Up Next rail refresh callback", {
      source: media.source,
      title: media.title,
      event: media.event,
      phase: media.phase,
      itemId: media.itemId,
    });
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    return sendJson(res, {
      ok: true,
      inserted: false,
      propagated: false,
      skipped: true,
      reason: "Native Up Next rail refresh callback, not a user action",
    });
  }

  const embyLikeUserDataState = (
    ["emby", "jellyfin"].includes(String(media.source || "").toLowerCase())
    && ["ended", "unplayed"].includes(media.phase)
    && media.playedFlagOnly === true
  );
  if (
    embyLikeUserDataState
  ) {
    // An outbound progress acknowledgement can arrive after a completed
    // webhook has already made the item watched. Suppress that known echo
    // before consulting the newer canonical state, or the stale Played=false
    // payload would be reinterpreted as a fresh watched -> unwatched action.
    const ownProgressEcho = await checkWebhookOutboundEcho(isRecentOutboundProgressEcho, [media, media.source, loopStore], connOpts, config, media.source);
    if (ownProgressEcho) {
      discountEchoForWebhookTest(media);
      console.log("Webhook: skipped callback caused by outbound resume update", {
        source: media.source,
        title: media.title,
        event: media.event,
        phase: media.phase,
      });
      await deleteActiveSession(media).catch(() => null);
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      return sendJson(res, {
        ok: true,
        inserted: false,
        skipped: true,
        reason: "Callback followed Plekt outbound resume update",
      });
    }
  }

  if (embyLikeUserDataState && media.phase === "ended") {
    const currentPlaystate = await getPlaystateForMedia(media).catch(() => null);
    media.phase = resumeWebhookPhaseForPlaystate(media, currentPlaystate);
  }

  const wizardCheck = media.phase === "unplayed" ? isRecentWizardUnplayedEcho : media.phase === "completed" && (media.playedFlagOnly || media.source === "plex") ? isRecentWizardPlayedEcho : null; // Full Sync wizard write coming back
  const wizardEcho = wizardCheck && await checkWebhookOutboundEcho(wizardCheck, [media, media.source, loopStore], connOpts, config, media.source);
  if (wizardEcho) {
    discountEchoForWebhookTest(media);
    await deleteActiveSession(media).catch(() => null);
    return sendJson(res, { ok: true, inserted: false, skipped: true, reason: wizardCheck === isRecentWizardPlayedEcho ? "Played callback followed a Full Sync wizard push" : "Unplayed callback followed a Full Sync wizard reject" });
  }
  if (media.phase === "unplayed") {
    let ownUnplayedEcho = await checkWebhookOutboundEcho(isRecentOutboundUnplayedFlagEcho, [media, media.source, loopStore], connOpts, config, media.source);
    if (ownUnplayedEcho) {
      // If Plembfin still considers the item watched, this is our outbound
      // unwatch acknowledgement and can be ignored. Once the local state is
      // already unwatched (or only a review is pending), let the provider
      // transition through so a real user action is not swallowed by an old
      // marker left by a previous sync.
      const currentPlaystate = await getPlaystateForMedia(media).catch(() => null);
      if (currentPlaystate?.state !== "watched") ownUnplayedEcho = false;
    }
    if (ownUnplayedEcho) {
      discountEchoForWebhookTest(media);
      console.log("Webhook: skipped outbound unplayed echo", {
        source: media.source,
        title: media.title,
        event: media.event,
      });
      await deleteActiveSession(media).catch(() => null);
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      return sendJson(res, {
        ok: true,
        inserted: false,
        skipped: true,
        reason: "Unplayed callback followed Plekt outbound mark",
      });
    }
    if (!ownUnplayedEcho) {
      await clearWebhookOutboundMarks(clearOutboundPlayedMarks, media, media.source, loopStore, connOpts, config);
    }
  }

  // Throttled inbound check for trackers that never poll (Simkl). Only after
  // Plekt outbound echoes are consumed: Up Next rail refresh, resume marks,
  // unplayed flags, restore/sync-operation suppression and user mismatches.
  // Those writes are media-server and Plekt only; they must not spend tracker
  // quota. Library-added notifications also skip this check.
  if (media.phase !== "added") checkTrackersAfterMediaEvent();

  // A server announcing new content is the moment a watch Plembfin already
  // holds can finally be applied there. Until the file exists, an outbound sync
  // has nothing to mark; this catches the item up without waiting for a manual
  // Force Sync. It never creates history - only an existing watched record is
  // ever applied, and only to the server that just added the item.
  //
  // This runs ahead of the season/series branch below on purpose. That branch
  // reads any non-`unplayed` phase as a play event and would file watches for
  // every episode of a newly added show.
  if (media.phase === "added") {
    const isMovie = media.type === "movie";
    const isEpisode = media.type === "episode";
    // Season notifications often carry a season-level id and a label such as
    // "Season 1", neither of which is a safe show identity. Episode/series
    // notifications and movies have enough context; the scheduler/provider
    // backstop will discover a season-only event later.
    if (isMovie || isEpisode || media.type === "series") {
      try {
        const { noteUpNextLibraryAddition } = await import("../utils/upNextLibraryLookup.js");
        noteUpNextLibraryAddition(media.source, isEpisode ? media.show_title || showTitleFrom(media.title) : media.title);
        queueTmdbMetadataWarmup([{
          mediaType: isMovie ? "movie" : "tv",
          // Episode notifications can carry an episode-level TMDB id. Let the
          // TVDB/show identity resolve the parent series instead of trusting that
          // leaf id as a series cache key.
          tmdbId: isMovie ? media.ids?.tmdb || "" : media.type === "series" ? media.ids?.tmdb || "" : "",
          title: isEpisode ? showTitleFrom(media.title) : media.title,
          ids: {
            imdbId: media.ids?.imdb || "",
            tvdbId: media.ids?.tvdb || "",
          },
          verifyTvdbTitle: !isMovie,
        }], { reason: "library-added-webhook" });
      } catch (error) {
        // Metadata is an enrichment side effect. Do not reject a valid library
        // webhook or skip its watched-state handling when the cache is busy.
        console.warn(`Library-added metadata warm-up queue failed: ${error?.message || error}`);
      }
    }
    if (media.type === "series" || media.type === "season") {
      void queueNewContainer(media, async () => {
        const current = await loadMediaConfig();
        const connection = resolveWebhookConnection(media, current, req);
        const sameServer = !connection.disabled && !connection.mismatch && connection.connectionId === resolvedConn.connectionId;
        return sameServer ? configForWebhookConnection(current, media.source, connection) : null;
      });
      return sendJson(res, { ok: true, added: true, inserted: false, applied: false, reason: "Its watched episodes are being marked in the background" });
    }
    const applied = await applyWatchedStateToNewItem(media, scopedConfig).catch((error) => {
      console.error("New-item watched-state apply failed", error);
      return { applied: false, reason: error.message || "apply failed" };
    });
    return sendJson(res, { ok: true, added: true, inserted: false, ...applied });
  }

  if (media.type === "season" || media.type === "series") {
    console.log(`Processing ${media.type} webhook sync from ${media.source}`, {
      title: media.title,
      itemId: media.itemId,
      phase: media.phase,
    });

    let episodes = [];
    try {
      if (media.source === "jellyfin") {
        const { fetchJellyfinEpisodes, fetchJellyfinEpisodesForSeries } = await import("../utils/jellyfinClient.js");
        episodes = media.type === "series"
          ? await fetchJellyfinEpisodesForSeries(scopedConfig.jellyfin, media.itemId)
          : await fetchJellyfinEpisodes(scopedConfig.jellyfin, media.itemId);
      } else if (media.source === "emby") {
        const { fetchEmbyEpisodes } = await import("../utils/embyClient.js");
        episodes = await fetchEmbyEpisodes(scopedConfig.emby, media.itemId);
      }
    } catch (error) {
      console.error("Failed to fetch child episodes for %s %s", media.type, media.itemId, error);
      await recordSyncHistory(media, { status: "error", details: `Failed to fetch episodes for ${media.type}: ${error.message || error}`, targetStates: [] }, media.phase || "webhook").catch(() => null);
      return sendJson(res, { error: `Failed to fetch episodes for ${media.type}` }, 500);
    }

    console.log("Found %d episodes under %s %s", episodes.length, media.type, media.itemId);

    const results = [];
    const targetPlayed = media.phase === "completed";
    const flagImportMode = targetPlayed && media.playedFlagOnly ? watchImportMode() : "";
    const flagTimingHistory = flagImportMode === "episode_timing"
      ? await getCachedHistory().catch(() => [])
      : [];

    const filteredEpisodes = episodes.filter((ep) => {
      const isPlayed = ep.UserData?.Played === true;
      return targetPlayed ? isPlayed : !isPlayed;
    });

    console.log(`Syncing ${filteredEpisodes.length} episodes with target played state: ${targetPlayed}`);

    await runWithConcurrency(
      filteredEpisodes, async (ep) => {
        try {
          let episodeMedia = {
            title: `${ep.SeriesName || media.title || "Unknown Show"} - S${String(ep.ParentIndexNumber ?? "?").padStart(2, "0")}E${String(ep.IndexNumber ?? "?").padStart(2, "0")}`,
            type: "episode",
            source: media.source,
            itemId: ep.Id || "",
            seriesItemId: ep.SeriesId || (media.type === "series" ? media.itemId : media.seriesItemId),
            ids: normalizeProviderIds(ep.ProviderIds),
            season: ep.ParentIndexNumber,
            episode: ep.IndexNumber,
            event: media.event,
            phase: media.phase,
            user: media.user,
            watchProvenance: media.watchProvenance || media.watch_provenance
              ? { ...(media.watchProvenance || media.watch_provenance), item_id: ep.Id || (media.watchProvenance || media.watch_provenance).item_id }
              : null,
            playedFlagOnly: Boolean(media.playedFlagOnly),
            releaseDate: media.playedFlagOnly ? releaseDateForItem(ep) : "",
            runtimeMinutes: runtimeMinutesForSourceItem(ep, media.source),
            isValid: true,
          };
          annotateWebhookMediaConnection(episodeMedia, resolvedConn);
          // Each episode carries the server's own numbers, so its order is resolved just as for a single episode.
          episodeMedia = await resolveOrderWatch(await withSeriesIdentity(episodeMedia, scopedConfig, connOpts), config);
          if (episodeMedia.phase === "completed") {
            await checkIncomingEpisodeSourceMismatch(episodeMedia, { runKey: `webhook:${media.source}:${media.itemId || Date.now()}` }).catch(() => null);
          }
          episodeMedia.posterUrl = posterPathFromMedia(episodeMedia);

          const flagDateChoice = episodeMedia.playedFlagOnly
            ? resolveWatchImportDate({
              mode: flagImportMode,
              manualMark: true,
              releaseDate: episodeMedia.releaseDate,
              media: episodeMedia,
              historyRows: flagTimingHistory,
            })
            : null;
          if (flagDateChoice) {
            episodeMedia.watched_at = flagDateChoice.previewWatchedAt;
            const existingProvenance = episodeMedia.watchProvenance || {};
            episodeMedia.watchProvenance = buildWatchProvenance(
              { ...episodeMedia, playedAt: "" },
              {
                ingestPath: existingProvenance.ingest_path || `${media.source || "source"}_webhook`,
                sourceTimestamp: "",
                note: [existingProvenance.note, `Import policy: ${flagDateChoice.reason}.`].filter(Boolean).join(" "),
              },
            );
          }

          if (media.phase === "unplayed") {
            await deleteActiveSession(episodeMedia).catch(() => null);
            await clearWebhookOutboundMarks(clearOutboundPlayedMarks, episodeMedia, media.source, loopStore, connOpts, config);
            const result = await applyManualUnwatch(episodeMedia, config, loopStore);
            results.push({
              episodeId: ep.Id,
              title: episodeMedia.title,
              success: result.alreadyUnwatched || result.summary.status === "success" || result.summary.status === "partial",
              skipped: Boolean(result.alreadyUnwatched),
            });
          } else {
            await deleteActiveSession(episodeMedia).catch(() => null);
            // Plekt's own episode write coming back as a season or show event is not a repeat mark.
            const reopenApproved = isRepeatPlayedMark(media)
              && !await checkWebhookOutboundEcho(isRecentOutboundPlayedFlagEcho, [episodeMedia, media.source, loopStore], connOpts, config, media.source);
            const existingPlaystate = await getPlaystateForMedia(episodeMedia).catch(() => null);
            if (
              episodeMedia.playedFlagOnly
              && existingPlaystate?.state === "unwatched"
              && !isExplicitPlayedFlagEvent(media)
            ) {
              // A season/series UserData callback carries no playback
              // evidence. Keep it out of canonical state, but surface it for
              // the same manual decision as an item-level provider callback.
              if (flagDateChoice?.requiresReview) {
                const queued = enqueueManualWatchReview(episodeMedia, {
                  releaseDate: episodeMedia.releaseDate,
                  observedWatchedAt: "",
                  sourceFingerprint: webhookWatchFingerprint(episodeMedia, episodeMedia.releaseDate),
                  reason: "The app reported a watched flag for this episode while Plekt is unwatched.",
                  allowWhenUnwatched: true,
                  reopenApproved,
                });
                await deletePlaybackProgress(episodeMedia).catch(() => null);
                results.push({
                  episodeId: ep.Id,
                  title: episodeMedia.title,
                  success: true,
                  skipped: true,
                  queued: Boolean(queued.queued),
                  reason: "Manual watch review required",
                });
                return;
              }
              results.push({
                episodeId: ep.Id,
                title: episodeMedia.title,
                success: true,
                skipped: true,
                reason: "Played flag ignored because Plekt is unwatched",
              });
              return;
            }
            if (existingPlaystate?.state === "watched") {
              results.push({ episodeId: ep.Id, title: episodeMedia.title, success: true, skipped: true, reason: "Already marked watched" });
              return;
            }
            // getPlaystateForMedia can still miss an already-recorded watch
            // stored under a media_key from a different source - see the
            // matching comment on the main webhook handler above.
            const existingByAnyKey = existingPlaystate?.state === "unwatched"
              ? null
              : await findWatchedByAnyMediaKey(episodeMedia).catch(() => null);
            if (existingByAnyKey) {
              await upsertPlaystateForMedia(episodeMedia, "watched", existingByAnyKey.watched_at, { skipInvalidate: true });
              results.push({ episodeId: ep.Id, title: episodeMedia.title, success: true, skipped: true, reason: "Already recorded under a different media key" });
              return;
            }
            if (await shouldSkipPostRestoreCompletedWebhook(episodeMedia)) {
              results.push({ episodeId: ep.Id, title: episodeMedia.title, success: true, skipped: true, reason: "Post-restore completed webhook without active playback evidence" });
              return;
            }
            if (flagDateChoice?.requiresReview) {
              const queued = enqueueManualWatchReview(episodeMedia, {
                releaseDate: episodeMedia.releaseDate,
                observedWatchedAt: "",
                sourceFingerprint: webhookWatchFingerprint(episodeMedia, episodeMedia.releaseDate),
                reason: "The app reported a watched flag for this episode without playback evidence.",
                reopenApproved,
              });
              await deletePlaybackProgress(episodeMedia).catch(() => null);
              results.push({
                episodeId: ep.Id,
                title: episodeMedia.title,
                success: true,
                skipped: true,
                queued: Boolean(queued.queued),
                reason: "Manual watch review required",
              });
              return;
            }
            const watchRecord = mediaToWatchRecord(episodeMedia, episodeMedia.source);
            watchRecord.sync_action = "watched";
            watchRecord.sync_dispatch_telemetry = formatDispatchTelemetry({ skipped: false, status: "pending", details: "Propagation queued", targetStates: [] }, episodeMedia, "watched");
            const dbResult = await insertWatchRecord(watchRecord, { skipInvalidate: true, watchlistConfig: config });
            const summary = await withPendingDispatchHeld(dbResult.id, async () => {
              await upsertPlaystateForMedia(episodeMedia, "watched", dbResult.record.watched_at, { skipInvalidate: true });
              const sent = await syncMediaPlaystate({ ...episodeMedia, watchRecordId: dbResult.id }, config, loopStore).catch((error) => ({
                skipped: false,
                status: "error",
                details: `Propagation failed: ${error.message || String(error)}`,
                targetStates: [],
              }));
              await updateWatchTelemetry(dbResult.id, dispatchTelemetryByConnection(sent, episodeMedia, "watched"), { skipInvalidate: true });
              return sent;
            });
            await recordSyncHistory(episodeMedia, summary, "watched");
            await deletePlaybackProgress(episodeMedia).catch(() => null);
            await dbResult.assetPrefetch?.catch(() => null);
            results.push({ episodeId: ep.Id, title: episodeMedia.title, success: summary.status === "success" || summary.status === "partial" });
          }
        } catch (err) {
          console.error(`Failed to sync episode ${ep.Id} / ${ep.Name}`, err);
          results.push({ episodeId: ep.Id, success: false, error: err.message });
        }
      }, 4
    );

    await invalidateHistoryDerivedCaches("embyLikeUserDataState").catch(() => null);

    return sendJson(res, {
      ok: true,
      batch: true,
      total: filteredEpisodes.length,
      results,
    });
  }

  await applyPlexScrobbleToStop(media);
  if (media.phase === "active") {
    await upsertActiveSession(media);
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    return sendJson(res, { ok: true, active: true, inserted: false, propagated: false, title: media.title, source: media.source });
  }

  if (media.phase === "ended") {
    recordPlaybackEndedAudit(media, {
      status: "stopped",
      details: "Playback ended before the watched threshold; resume progress was retained when available.",
    });
    await deleteActiveSession(media);
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    let progressSummary = { skipped: true, status: "skipped", details: "Resume progress is not actionable", targetStates: [] };
    // A provider callback echoing back the position Plembfin wrote to place
    // this item on a Continue Watching rail is not a play. It sits above the
    // resume threshold by design, so only the seed ledger can reject it.
    if (mediaIsUpNextRailSeed(media)) {
      progressSummary = {
        skipped: true,
        status: "skipped",
        details: "Resume progress matched an Up Next rail seed rather than real playback",
        targetStates: [],
      };
    } else if (shouldSyncResumeProgress(media)) {
      const [existingPlaystate, existingProgress] = await Promise.all([
        getPlaystateForMedia(media).catch(() => null),
        getPlaybackProgressForMedia(media).catch(() => null),
      ]);
      const incomingUpdatedAt = resumeProgressEventTimestamp(media, Date.now());
      const progressUpdatedAt = resumeProgressAuthorityTimestamp(existingProgress, {
        ...media,
        updatedAt: incomingUpdatedAt,
      });
      const playstateBlockReason = rewatchResumeBlockReason(media, existingPlaystate, progressUpdatedAt);
      const unchangedWithoutTimestamp = Boolean(
        existingProgress
        && incomingUpdatedAt <= 0
        && resumePositionUnchanged(existingProgress, media),
      );
      const staleDatedCandidate = Boolean(
        existingProgress
        && incomingUpdatedAt > 0
        && Number(existingProgress.updated_at || 0) >= incomingUpdatedAt,
      );
      const missingAuthority = incomingUpdatedAt <= 0;

      // Step 8 newest-wins: a counted partial newer than a watched mark replaces it.
      const newestWins = await tryNewestWinsPartial({ media, playstate: existingPlaystate, config, loopStore });
      if (newestWins.applied) {
        progressSummary = newestWins.summary;
        await recordSyncHistory(media, progressSummary, "progress");
      } else if (playstateBlockReason) {
        if (rewatchResumeBlocksStored(media, existingPlaystate, existingProgress)) {
          await deletePlaybackProgress(media).catch(() => null);
        }
        progressSummary = {
          skipped: true,
          status: "skipped",
          details: `Resume progress ignored because ${playstateBlockReason}`,
          targetStates: [],
        };
      } else if (unchangedWithoutTimestamp || staleDatedCandidate || missingAuthority) {
        progressSummary = {
          skipped: true,
          status: "skipped",
          details: unchangedWithoutTimestamp
            ? "Resume progress acknowledgement was unchanged and had no source timestamp"
            : staleDatedCandidate
              ? "Resume progress acknowledgement was older than Plekt's stored position"
              : "Resume progress callback had no authoritative source timestamp",
          targetStates: [],
        };
      } else {
        const dismissalGuard = guardPlaybackProgressAgainstDismissal(media, { sourceUpdatedAt: incomingUpdatedAt, hasRealProgress: true });
        if (!dismissalGuard.allowed) {
          progressSummary = { skipped: true, status: "skipped", details: `Resume progress ignored (${dismissalGuard.reason})`, targetStates: [] };
        } else {
          // Use one authority timestamp for persistence and every outbound write.
          // Direct stop events without a source date use their receipt time;
          // delayed generic UserData callbacks never receive fresh authority.
          media.updatedAt = progressUpdatedAt;
          const progressRecord = mediaToPlaybackProgressRecord(media, media.source);
          let storageError = null;
          await upsertPlaybackProgress({
            ...progressRecord,
            sync_dispatch_telemetry: formatProgressTelemetry({ skipped: false, status: "pending", details: "Resume propagation queued", targetStates: [] }, media),
          }).catch((error) => { storageError = error; console.error("Failed to store resume progress", error); });
          progressSummary = storageError ? { skipped: true, status: "error", details: `Failed to store resume progress: ${storageError.message || storageError}`, targetStates: [] } : await syncMediaProgress(media, config, loopStore).catch((error) => ({
            skipped: false,
            status: "error",
            details: `Resume propagation failed: ${error.message || String(error)}`,
            targetStates: [],
          }));
          await updatePlaybackProgressTelemetry(progressRecord, formatProgressTelemetry(progressSummary, media)).catch(() => null);
          await recordSyncHistory(media, progressSummary, "progress");
        }
      }
    }
    return sendJson(res, {
      ok: true,
      active: false,
      inserted: false,
      propagated: progressSummary.status === "success" || progressSummary.status === "partial",
      reason: "Playback ended below watched threshold",
      resumeProgress: { status: progressSummary.status, details: progressSummary.details },
    });
  }

  if (media.phase === "unplayed") {
    const rewatchSkip = rewatchWebhookUnplayedResponse(media); // Show rewatch: never delete kept history
    if (rewatchSkip) return sendJson(res, rewatchSkip);
    try {
      console.log("Webhook: marking as unwatched", { source: media.source, title: media.title, type: media.type });
      await deleteActiveSession(media);
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      // A part watched item was never fully watched, so Plekt may hold only a
      // resume position (or a provider watched flag still waiting for review).
      // Clearing it on this server is still an unwatch: forced, so the other
      // servers drop their resume position instead of pushing it back here.
      let partWatchedClear = false;
      if (EMBY_LIKE_SOURCES.has(String(media.source || "").toLowerCase())) {
        const [priorPlaystate, priorWatched, priorProgress] = await Promise.all([
          getPlaystateForMedia(media).catch(() => null),
          findWatchedByAnyMediaKey(media).catch(() => null),
          getPlaybackProgressForMedia(media).catch(() => null),
        ]);
        partWatchedClear = embyLikeUnplayedIsPartWatchedClear(String(media.source).toLowerCase(), {
          playstate: priorPlaystate,
          watchedRecord: priorWatched,
          progress: priorProgress,
          pendingReview: hasPendingManualWatchReviewForMedia(media),
        }, connOpts);
        if (partWatchedClear) {
          console.log("Webhook: part watched item cleared, unwatching so the resume position is not pushed back", {
            source: media.source,
            title: media.title,
          });
        }
      }
      const { wasDeleted, id, alreadyUnwatched } = await applyManualUnwatch(media, config, loopStore, "", { force: partWatchedClear });
      if (partWatchedClear) dismissPendingManualWatchReviewsForMedia(media);
      console.log("Webhook: unwatched sync completed", {
        source: media.source,
        title: media.title,
        wasDeleted,
        alreadyUnwatched: Boolean(alreadyUnwatched),
        id,
      });
      if (alreadyUnwatched && !partWatchedClear) {
        return sendJson(res, { ok: true, deleted: false, unplayed: true, inserted: false, id, reason: "Already unwatched; no change to propagate" });
      }
      return sendJson(res, { ok: true, deleted: wasDeleted, unplayed: true, inserted: true, id, ...(wasDeleted ? {} : { reason: "No previous watched record found to delete" }) });
    } finally {
      await invalidateHistoryDerivedCaches("embyLikeUserDataState").catch(() => null);
    }
  }

  try {
    console.log("Webhook: marking as watched", {
      source: media.source,
      title: media.title,
      type: media.type,
      progress: media.progress,
      positionMs: media.positionMs,
    });
    await deleteActiveSession(media);

    // Re-adding a library item causes Plembfin to mark it watched from its
    // existing history. Jellyfin then emits a played-flag webhook for that
    // write. The item may have no provider IDs and its LastPlayedDate may be
    // stale, so the normal playstate lookup is not sufficient to identify the
    // callback as our own outbound action.
    if (["plex", "emby", "jellyfin"].includes(String(media.source || "").toLowerCase())) {
      const source = String(media.source || "").toLowerCase();
      // Plex reports Plembfin's own mark-played API call as a completed
      // scrobble rather than a flag-only event. Detect that persisted outbound
      // marker before inserting history; the downstream loop detector is too
      // late because the deleted provider date has already been recreated by
      // then. Emby/Jellyfin retain the stricter flag-only check so genuine
      // completed playback remains a rewatch.
      const echoCheck = source === "plex" ? isRecentOutboundPlayedEcho : isRecentOutboundPlayedFlagEcho;
      const ownPlayedEcho = await checkWebhookOutboundEcho(echoCheck, [media, media.source, loopStore], connOpts, config, source);
      if (ownPlayedEcho) {
        // A provider callback caused by Plembfin's own watched write is an
        // acknowledgement, even when the local item is still watched. Do not
        // enter the canonical-repair branch: that branch writes to every
        // provider and can turn one callback into an endless fan-out loop.
        discountEchoForWebhookTest(media);
        await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          skipped: true,
          reason: "Played flag callback followed Plekt outbound mark",
        });
      }
    }

    // A played-flag event says that the source's watched bit changed, not that
    // playback crossed the configured threshold. Servers commonly update
    // LastPlayedDate to the moment of a manual "Mark watched" click, so that
    // value must not become the historical watch date. Apply the configured
    // watch-import policy here, just as the scheduled scanner does.
    // A duplicate mark-played can be in flight while the first one is captured; it passed the
    // early hold check before that capture, so check the hold again here.
    if (isHeldWebhookTestEvent(media) || captureWebhookTestMark(media, Date.now(), { via: isPluginFeedRequest(req) ? "feed" : "webhook" })) {
      console.log("Webhook: captured by the webhook delivery test", { source: media.source, title: media.title, event: media.event });
      return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Webhook delivery test" });
    }

    await notePlexScrobble(media);
    const rewatchBody = await webhookRewatchResponse(media, config, loopStore); if (rewatchBody) return sendJson(res, rewatchBody); // Show rewatch completion
    if (media.playedFlagOnly) {
      const { mode, dateChoice } = await resolveWebhookFlagWatchDate(media);
      media.watched_at = dateChoice.previewWatchedAt;
      const existingProvenance = media.watchProvenance || media.watch_provenance || {};
      media.watchProvenance = keepOrderProvenance(existingProvenance, buildWatchProvenance(
        { ...media, playedAt: "" },
        {
          ingestPath: existingProvenance.ingest_path || `${media.source || "source"}_webhook`,
          sourceTimestamp: "",
          note: [
            existingProvenance.note,
            `Import policy: ${dateChoice.reason}.`,
          ].filter(Boolean).join(" "),
        },
      ));

      // An explicit provider "Mark played" event is a new user decision even
      // when the same item has a local delete tombstone. The tombstone still
      // protects us from stale UserData/library echoes; the outbound-echo
      // guard above protects this explicit path from Plembfin's own mark.
      if (isDeletedWatchSuppressed(media, media.watched_at) && !isExplicitPlayedFlagEvent(media)) {
        console.log("Webhook: skipped a provider watch date explicitly deleted in Plekt", {
          source: media.source,
          title: media.title,
          event: media.event,
          itemId: media.itemId,
          watchedAt: media.watched_at,
        });
        await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          skipped: true,
          reason: "Provider watch date was explicitly deleted in Plekt",
        });
      }

      // A viewstate/played-flag notification contains no playback evidence.
      // If Plembfin already has any watched history for this real item, the
      // notification is only acknowledging a played bit (often our own
      // canonical replay after the user deleted a newer provider date). The
      // ordinary recent-record check below intentionally looks at a one-hour
      // watch window and therefore cannot catch an older retained watch date.
      // Use the full identity-aware history lookup before persistence so the
      // removed provider date cannot be recreated from its release date.
      const existingWatchedHistory = await findWatchedByAnyMediaKey(media).catch(() => null);
      const existingPlaystate = await getPlaystateForMedia(media).catch(() => null);
      const existingCanonicalState = existingPlaystate?.state
        || (existingWatchedHistory ? "watched" : null);
      if (existingCanonicalState === "unwatched" && !isExplicitPlayedFlagEvent(media)) {
        // Generic UserData/played-flag callbacks do not contain playback
        // evidence, so they must never be accepted directly. Surface them for
        // a user decision instead: a real provider-side mark belongs in Manual
        // Watch review, while a stale acknowledgement can be dismissed there.
        if (dateChoice.requiresReview) {
          const queued = enqueueManualWatchReview(media, {
            releaseDate: media.releaseDate,
            observedWatchedAt: "",
            sourceFingerprint: webhookWatchFingerprint(media, media.releaseDate),
            reason: existingProvenance.note || `${media.source || "The app"} reported a watched flag without playback evidence while Plekt is unwatched.`,
            allowWhenUnwatched: true,
            reopenApproved: isRepeatPlayedMark(media),
          });
          await deletePlaybackProgress(media).catch(() => null);
          await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
          return sendJson(res, {
            ok: true,
            inserted: false,
            queued: Boolean(queued.queued),
            reviewId: queued.review?.id || null,
            reason: "Manual watch review required",
          });
        }
        console.log("Webhook: skipped a played flag while Plekt is unwatched", {
          source: media.source,
          title: media.title,
          event: media.event,
        });
        await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          skipped: true,
          reason: "Played flag ignored because Plekt is unwatched",
        });
      }
      if (existingCanonicalState === "watched") {
        if (!isExplicitPlayedFlagEvent(media) && await getPlaybackProgressForMedia(media).catch(() => null)) {
          return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Played flag ignored while resume progress exists" });
        }
        // Reconcile the authoritative local watch across all connected apps.
        const canonicalMedia = {
          ...media,
          watched_at: existingPlaystate?.watched_at || existingWatchedHistory?.watched_at || media.watched_at,
        };
        const reconciliation = await syncCanonicalPlaystate(canonicalMedia, config, loopStore, "watched", { lane: "sync", automatic: true }).catch((error) => ({
          skipped: false,
          status: "error",
          details: `Canonical watch reconciliation failed: ${error.message || String(error)}`,
          targetStates: [],
        }));
        console.log("Webhook: reconciled an already-watched item across connected apps", {
          source: media.source,
          title: media.title,
          event: media.event,
          existingWatchId: existingWatchedHistory?.id || null,
          canonicalState: existingCanonicalState,
          status: reconciliation.status,
        });
        await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          id: existingWatchedHistory?.id || null,
          reconciled: true,
          syncStatus: reconciliation.status || "unknown",
          targetStates: reconciliation.targetStates || [],
          reason: "Already marked watched; reconciled to connected apps",
        });
      }

      if (dateChoice.requiresReview) {
        const queued = enqueueManualWatchReview(media, {
          releaseDate: media.releaseDate,
          observedWatchedAt: "",
          sourceFingerprint: webhookWatchFingerprint(media, media.releaseDate),
          reason: existingProvenance.note || `${media.source || "The app"} reported a watched flag without playback evidence.`,
          reopenApproved: isRepeatPlayedMark(media),
        });
        if (queued.queued) {
          console.log("Webhook: queued manual watch review", {
            source: media.source,
            title: media.title,
            mode,
          });
        }
        await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          queued: Boolean(queued.queued),
          reviewId: queued.review?.id || null,
          reason: "Manual watch review required",
        });
      }
    }

    // Restore completed plays before dedupe; played flags still cannot restore.
    if (await shouldSkipPostRestoreCompletedWebhook(media)) {
      console.log("Webhook: skipped post-restore completed event without active playback evidence", {
        source: media.source,
        title: media.title,
        type: media.type,
      });
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      return sendJson(res, {
        ok: true,
        inserted: false,
        skipped: true,
        reason: "Post-restore completed webhook without active playback evidence",
      });
    }
    if (!media.playedFlagOnly) {
      const record = mediaToWatchRecord(media, media.source);
      const state = await getPlaystateForMedia(media).catch(() => null);
      if (!(state?.state === "unwatched" && Number(state.updated_at || 0) >= (Date.parse(record.watched_at) || 0))) undropTitleForLivePlay(record);
    }

    // Two completions for one item can arrive together (a duplicate delivery, or
    // two sources). The check below and the insert must run as one step per item,
    // or both pass the check before either row lands and both are recorded.
    const releaseItemLock = await acquireKeyedLock(`webhook-item:${outboundStateLeaseIdentity(media)}`);
    let result;
    try {
    // Check if a recent watch record already exists (e.g., from full sync)
    // to avoid creating duplicates. Look for records watched in the last hour.
    const existingPlaystate = await getPlaystateForMedia(media).catch(() => null);
    const sourceTime = Date.parse(media.playedAt || "") || Number(media.updatedAt || 0);
    if (existingPlaystate?.state === "unwatched" && (!(sourceTime > Number(existingPlaystate.updated_at || 0)) || Date.now() <= Number(existingPlaystate.updated_at || 0))) {
      return sendJson(res, { ok: true, inserted: false, skipped: true, reason: "Completion predates unwatch" });
    }
    const existingRecord = await getWatchRecordByMediaKey(mediaKeyFor(media), new Date(Date.now() - 60 * 60 * 1000).toISOString()).catch(() => null);
    // An unwatch is retained as a tombstone so the state transition can be
    // audited. It must not block a later real watch for the same provider key.
    if (existingRecord?.sync_action === "watched" && existingPlaystate?.state !== "unwatched") {
      console.log("Webhook: skipped duplicate watch record", {
        source: media.source,
        title: media.title,
        existingWatchedAt: existingRecord.watched_at,
      });
      if (!existingPlaystate) {
        await upsertPlaystateForMedia(media, "watched", existingRecord.watched_at, { skipInvalidate: true });
      }
      return sendJson(res, { ok: true, inserted: false, id: existingRecord.id, reason: "Watch record already exists from recent full sync" });
    }

    let isRewatchOnNewDay = false;
    if (existingPlaystate?.state === "watched") {
      // Emby and Jellyfin emit a played-flag event whenever anything sets the
      // flag, including plembfin's own outbound sync, and they can deliver it
      // hours after the fact. For an item already held as watched such an event
      // carries no evidence that a new play happened, so it never opens a
      // rewatch - the calendar day it happens to land on is meaningless. Real
      // rewatches arrive as playback events (media.scrobble, playback.stop) and
      // fall through to be recorded below.
      const lastWatchedDay = localCalendarDay(existingPlaystate.watched_at);
      const today = localCalendarDay(new Date());
      const isPlayedFlagEcho = Boolean(media.playedFlagOnly);
      const lastWatchedMs = Date.parse(existingPlaystate.watched_at || "");
      const isRecentPlexStop = media.afterScrobble === true || media.source === "plex"
        && String(media.event || "").toLowerCase() === "media.stop"
        && Number.isFinite(lastWatchedMs)
        && Date.now() >= lastWatchedMs
        && Date.now() - lastWatchedMs <= 6 * 60 * 60 * 1000;
      if (isPlayedFlagEcho || isRecentPlexStop || !lastWatchedDay || lastWatchedDay === today) {
        console.log("Webhook: skipped watched echo", {
          source: media.source,
          title: media.title,
          event: media.event,
          reason: isPlayedFlagEcho
            ? "played-flag event for an item already marked watched"
            : isRecentPlexStop
              ? "trailing Plex stop for a play already scrobbled"
              : "already marked watched today",
          playstateUpdatedAt: existingPlaystate.updated_at,
        });
        if (!isPlayedFlagEcho) await deletePlaybackProgress(media).catch(() => null);
        await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
        return sendJson(res, {
          ok: true,
          inserted: false,
          id: existingPlaystate.id,
          reason: isPlayedFlagEcho
            ? "Played flag event for an item already marked watched"
            : isRecentPlexStop
              ? "Trailing Plex stop for a play already scrobbled"
              : "Already marked watched today",
        });
      }
      console.log("Webhook: recording rewatch on a new day", {
        source: media.source,
        title: media.title,
        lastWatchedDay,
        today,
      });
      isRewatchOnNewDay = true;
    }

    // getWatchRecordByMediaKey and getPlaystateForMedia above both key off
    // this notification's own computed media_key/playstate lookup, which can
    // still miss an already-recorded watch stored under a different key from
    // another source (e.g. one keyed by imdb, another by title fallback) -
    // the exact mismatch behind the Silo/Trying/Cape Fear phantom watches.
    // findWatchedByAnyMediaKey has the broader coordinate/provider-id
    // fallback matching every other ingest path relies on for this; treat a
    // hit there as conclusive too instead of only trusting the exact checks.
    // Skip this when the block above already approved a rewatch on a new day:
    // findWatchedByAnyMediaKey's first candidate is this notification's own
    // media_key, so it re-finds the very record that "watched on <old day>"
    // was compared against, and would otherwise repair playstate back to that
    // stale date instead of recording tonight's real rewatch.
    const existingByAnyKey = isRewatchOnNewDay || existingPlaystate?.state === "unwatched"
      ? null
      : await findWatchedByAnyMediaKey(media).catch(() => null);
    if (existingByAnyKey) {
      console.log("Webhook: already recorded under a different key; repairing playstate instead of logging a new watch", {
        source: media.source,
        title: media.title,
        existingWatchedAt: existingByAnyKey.watched_at,
      });
      await upsertPlaystateForMedia(media, "watched", existingByAnyKey.watched_at, { skipInvalidate: true });
      await deletePlaybackProgress(media).catch(() => null);
      await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
      return sendJson(res, { ok: true, inserted: false, id: existingByAnyKey.id, reason: "Watch record already exists under a different media key" });
    }

    if (!media.playedFlagOnly) {
      recordPlaybackEndedAudit(media, {
        status: "completed",
        details: "Playback ended after the source reported a completed play.",
      });
    }

    const watchRecord = mediaToWatchRecord(media, media.source);
    watchRecord.sync_action = "watched";
    watchRecord.sync_dispatch_telemetry = formatDispatchTelemetry({ skipped: false, status: "pending", details: "Propagation queued", targetStates: [] }, media, "watched");
    result = await insertWatchRecord(watchRecord, { skipInvalidate: true, watchlistConfig: config });
    } finally {
      releaseItemLock();
    }
    const releasePendingDispatch = acquirePendingDispatch(result.id);
    if (!releasePendingDispatch) return sendJson(res, { ok: true, inserted: true, id: result.id, record: result.record, reason: "Propagation already queued" });
    try {
    // Resolve movie ids before dispatch so Trakt sees the row's complete identity.
    if (media.type === "movie") await result.assetPrefetch?.catch(() => null);
    media.watchRecordId = result.id;
    media.ids = {
      imdb: result.record.imdb_id || undefined,
      tmdb: result.record.tmdb_id || undefined,
      tvdb: result.record.tvdb_id || undefined,
    };
    console.log("Webhook: inserted watch record", {
      source: media.source,
      title: media.title,
      recordId: result.id,
      watchedAt: result.record.watched_at,
    });
    await upsertPlaystateForMedia(media, "watched", result.record.watched_at, { skipInvalidate: true });
    await setRuntimeState({ nowPlayingRefresh: Date.now() }).catch(() => null);
    const summary = await syncMediaPlaystate(media, config, loopStore).catch((error) => ({
      skipped: false,
      status: "error",
      details: `Propagation failed: ${error.message || String(error)}`,
      targetStates: [],
    }));
    console.log("Webhook: sync result", {
      source: media.source,
      title: media.title,
      status: summary.status,
      details: summary.details,
      targetStates: summary.targetStates,
    });
    await updateWatchTelemetry(result.id, dispatchTelemetryByConnection(summary, media, "watched"), { skipInvalidate: true });
    await recordSyncHistory(media, summary, "watched");
    await deletePlaybackProgress(media).catch(() => null);
    // Multi-episode files (Emby IndexNumberEnd / Jellyfin EpisodeNumberEnd):
    // record and propagate each remaining episode in the range (bounded to 10 total).
    if (
      media.type === "episode"
      && Number.isInteger(media.episode)
      && Number.isInteger(media.episodeEnd)
      && media.episodeEnd > media.episode
    ) {
      const maxEpisode = Math.min(media.episodeEnd, media.episode + 9);
      for (let ep = media.episode + 1; ep <= maxEpisode; ep += 1) {
        const extraMedia = { ...media, episode: ep, episodeEnd: undefined, watchRecordId: undefined };
        const extraRecord = mediaToWatchRecord(extraMedia, extraMedia.source);
        extraRecord.sync_action = "watched";
        extraRecord.sync_dispatch_telemetry = formatDispatchTelemetry({ skipped: false, status: "pending", details: "Propagation queued", targetStates: [] }, extraMedia, "watched");
        const extraInserted = await insertWatchRecord(extraRecord, { skipInvalidate: true, watchlistConfig: config });
        extraMedia.watchRecordId = extraInserted.id;
        const extraSummary = await withPendingDispatchHeld(extraInserted.id, async () => {
          await upsertPlaystateForMedia(extraMedia, "watched", extraInserted.record.watched_at, { skipInvalidate: true });
          const sent = await syncMediaPlaystate(extraMedia, config, loopStore).catch((error) => ({
            skipped: false,
            status: "error",
            details: `Propagation failed: ${error.message || String(error)}`,
            targetStates: [],
          }));
          await updateWatchTelemetry(extraInserted.id, dispatchTelemetryByConnection(sent, extraMedia, "watched"), { skipInvalidate: true });
          return sent;
        });
        await recordSyncHistory(extraMedia, extraSummary, "watched");
        await deletePlaybackProgress(extraMedia).catch(() => null);
      }
    }
    // Finish metadata/artwork caching before the response; it overlaps the sync above.
    await result.assetPrefetch?.catch(() => null);
    await invalidateHistoryDerivedCaches("embyLikeUserDataState").catch(() => null);
    return sendJson(res, { ok: true, inserted: true, id: result.id, record: result.record });
    } finally { releasePendingDispatch(); }
  } catch (error) {
    console.error("Webhook insert failed", error);
    await invalidateHistoryDerivedCaches("embyLikeUserDataState").catch(() => null);
    return sendJson(res, { error: "Webhook insert failed" }, 500);
  }
}
export { applyWatchedStateToNewItem } from "./newItemSync.js";
export { normalizeWebhook } from "./webhookMedia.js";
export { formatDispatchTelemetry, recordSyncHistory } from "./syncRecording.js";
export {
  handleSyncJobs, handleSyncLibraries, queuedWatchRecordToSyncActivity, handleSyncHistory,
  handleSyncActivity, handleDismissSyncMatch, handleSyncActivityGroup,
} from "./syncActivity.js";
export {
  isTraktNotFoundSyncActivityEntry, dismissSyncActivityEntry, retrySyncActivityGroup,
  handleRetrySyncHistory, handleDismissSyncHistory, handleRetrySyncActivityGroup,
  runRetryAllSyncActivityJob, handleRetryAllSyncActivity, handleRetrySync,
} from "./syncRetries.js";
export {
  handleMediaForceSync, handleMediaForceSyncStatus, handleForceSyncCancellation, handleServerInitialSync,
  handleServerInitialSyncStatus, handleServerInitialSyncCancel, handleForceSync,
  handleForceSyncPlan, handleStopForceSync,
} from "./forceSync.js";
export {
  manualWatchMediaFromRecord, applyManualUnwatch, manualUnwatchRecords, handleManualUnwatch,
  handleManualWatch,
} from "./manualWatches.js";
export {
  handlePlaybackProgressList, handlePlaybackProgressWatch, mediaFromProgressRequest,
  handlePlaybackProgressUnwatch, hideUpNextAcrossProviders, handleUpNextRemove,
  handleUpNextDismissed, handleUpNextRestore, handleUpNextSync,
} from "./progressSync.js";
export { handleNowPlaying, handleActiveSessions, handleCronSync, handleCronSyncServers, handleCronSyncStatus } from "./sessionSync.js";
