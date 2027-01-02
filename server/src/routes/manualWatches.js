import { assertManualRewatchDate, manualRewatchInsert } from "../utils/rewatchCompletion.js";
import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { createLoopStore } from "../utils/loopStore.js";
import { runWithConcurrency } from "../utils/concurrency.js";
import { isAuthoritativeRestoreActive, loadMediaConfig } from "../utils/configStore.js";
import {
  completeDispatchTracking, dispatchProgressKey, finishDispatchTracking,
  markReservedDispatchStarted, reserveDispatchBatch, syncMediaPlaystate,
} from "../utils/syncOrchestrator.js";
import { watchedPlayedSyncEnabled } from "../utils/syncFlags.js";
import { dispatchTrackerWatchBatch } from "../utils/trackerBulkDispatch.js";
import { formatProviderOutcomeSummary, normalizeWatchSyncIntent, summarizeProviderOutcomes } from "../utils/watchSyncPolicy.js";
import { acquirePendingDispatch } from "../utils/pendingDispatchGuard.js";
import { dismissPendingManualWatchReviewsForMedia } from "../utils/manualWatchReview.js";
import { applyUnwatchedTransition } from "../utils/watchStateTransitions.js";
import { inRowNumbering } from "../utils/showSeasonTranslation.js";
import { preflightOrderRecords, resolveOrderWatch } from "../utils/episodeOrderWatch.js";
import { restoreUpNextDismissalsForMedia } from "../utils/upNextDismissals.js";
import {
  deletePlaybackProgress, deleteWatchRecordById, getWatchRecordById,
  invalidateHistoryDerivedCaches, insertWatchRecord, mediaKeyFor, queryShowDetail,
  showTitleFrom, updateWatchTelemetry, setPlaystateForMediaIdentity,
  supersedeUnwatchedTransitionsForRecordSync, reassertWatchRecordAuthoritySync,
  normalizeWatchRecordForInsert, getKnownShowIdentityForTitle, findExistingWatch,
} from "../utils/dataRepo.js";
import { dispatchTelemetryByConnection, recordSyncHistory, mediaFromWatchRecord } from "./syncRecording.js";
import { statusFromTargetStates } from "./syncRetries.js";

export function manualWatchMediaFromRecord(record = {}) {
  return {
    watchRecordId: record.id || record.watchRecordId || record.watch_record_id || undefined,
    title: record.title,
    type: record.media_type,
    source: "manual",
    ids: {
      imdb: record.imdb_id || undefined,
      tmdb: record.tmdb_id || undefined,
      tvdb: record.tvdb_id || undefined,
    },
    season: record.season == null ? undefined : Number(record.season),
    episode: record.episode == null ? undefined : Number(record.episode),
    // Without this, outbound dispatch (traktClient.js syncPayload) falls
    // back to Date.now() for the watched_at it sends to Trakt, so a manual
    // watch with an explicit historical date (e.g. "watched on release day")
    // reached Trakt stamped as watched right now instead.
    watched_at: record.watched_at || undefined,
    // The client says whether this was "watched now" or a backdated mark. The
    // date alone cannot decide it - a user can pick today from the calendar -
    // so the intent travels with the record. Absent/unknown values fall back to
    // a current manual action, which no policy gates.
    syncIntent: normalizeWatchSyncIntent(record.sync_intent ?? record.syncIntent) || "manual",
    posterUrl: record.poster_url || undefined,
    traktOverride: record.provider_overrides?.trakt || undefined,
    watchProvenance: record.watch_provenance || null,
    providerItems: record.provider_items || record.providerItems || {},
    providerItemId: record.provider_item_id || record.providerItemId || undefined,
    isValid: Boolean(record.title && ["movie", "episode"].includes(record.media_type)),
  };
}

// Core of "mark unwatched": delete the watched record, write a superseding
// unwatched record, flip the playstate cache, and propagate unplayed to the other
// platforms. Shared by the webhook `unplayed` phase and the manual-unwatch handler.
export async function applyManualUnwatch(media, config, loopStore, recordId = "", { includeSourcePlatform = false, trackDispatch = true, force = false, lane = "sync" } = {}) {
  const manualActionStartedAt = includeSourcePlatform ? Date.now() : 0;
  const result = await applyUnwatchedTransition(media, config, loopStore, {
    recordId,
    includeSourcePlatform,
    trackDispatch,
    force,
    lane,
    allowLocalDuringRestore: includeSourcePlatform,
  });
  if (includeSourcePlatform) {
    dismissPendingManualWatchReviewsForMedia(media, { before: manualActionStartedAt });
    if (!result.deferred) {
      restoreUpNextDismissalsForMedia({
        ...media,
        media_type: media.media_type || media.type || "episode",
        show_title: media.show_title || media.showTitle || "",
        show_tmdb_id: media.show_tmdb_id || media.showTmdbId || media.ids?.tmdb || "",
        show_tvdb_id: media.show_tvdb_id || media.showTvdbId || media.ids?.tvdb || "",
        show_imdb_id: media.show_imdb_id || media.showImdbId || media.ids?.imdb || "",
      });
    }
  }
  // includeSourcePlatform means this is an explicit manual action, not an inbound
  // event from `media.source` - applyUnwatchedTransition dispatches under "manual"
  // for the same reason (see its includeSourcePlatform handling), so the recorded
  // history must say "manual" too rather than echoing the target's original watch
  // provenance (e.g. a record originally captured from Trakt) as if that platform
  // had requested this unwatch.
  const historyMedia = {
    ...media,
    ...(result.id ? { watchRecordId: result.id } : {}),
    ...(includeSourcePlatform ? { source: "manual" } : {}),
  };
  // The force path still dispatches (and returns alreadyUnwatched: true purely
  // to signal "no new watch_history row"), so it needs recording too.
  if (!result.alreadyUnwatched || force) await recordSyncHistory(historyMedia, result.summary, "unwatched");
  return result;
}

// Bounded item-level concurrency for bulk manual watch/unwatch dispatch, matching
// the concurrency already used for Force Sync (mediaForceSync.js, libraryForceSync.js).
// Outbound HTTP calls are still throttled per-host by the outbound governor, so this
// only shortens wall-clock time for a large batch - it does not add pressure on
// Plex/Emby/Jellyfin beyond what the governor already allows.
const MANUAL_SYNC_ITEM_CONCURRENCY = 6;

// Unwatches watch records one by one through the same path as the Mark unwatched buttons: the watched row is
// replaced by an unwatched marker and "unplayed" is pushed to every media server and tracker. Shared by
// POST /api/manual-unwatch and the Initial sync "Never watched" choice. Throws `mappingError` (status 409)
// when an episode needs an episode-order mapping first.
export async function manualUnwatchRecords(ids = []) {
  const config = await loadMediaConfig(); const preparedOrderRows = new Map();
  try { for (const id of ids) { const row = await getWatchRecordById(id); if (row) preparedOrderRows.set(id, await resolveOrderWatch(row, config, {stateType:"unwatched"})); } } catch (error) { const mappingError = new Error(error.message); mappingError.status = 409; mappingError.code = "EPISODE_MAPPING_REQUIRED"; throw mappingError; }
  const loopStore = createLoopStore();
  const results = new Array(ids.length);
  let succeeded = 0;
  let failed = 0;
  let queued = 0;

  const trackingReservation = reserveDispatchBatch(ids.length);
  try {
    await runWithConcurrency(ids, async (id, index) => {
      try {
        const record = await getWatchRecordById(id);
        if (!record) throw new Error("Watch record not found");
        const media = mediaFromWatchRecord(preparedOrderRows.get(id) || record);
        markReservedDispatchStarted(trackingReservation, media);
        const { id: unwatchedId, summary } = await applyManualUnwatch(media, config, loopStore, id, {
          includeSourcePlatform: true,
          trackDispatch: false,
          force: true,
          lane: ids.length === 1 ? "interactive" : "sync",
        });
        succeeded += 1;
        const wasQueued = Boolean(summary.deferred);
        if (wasQueued) queued += 1;
        results[index] = { id, unwatchedId, status: summary.status, queued: wasQueued, targetStates: summary.targetStates || [] };
      } catch (error) {
        failed += 1;
        results[index] = { id, error: error.message || String(error) };
      } finally {
        completeDispatchTracking(trackingReservation);
      }
    }, MANUAL_SYNC_ITEM_CONCURRENCY);
  } finally {
    finishDispatchTracking(trackingReservation);
    await invalidateHistoryDerivedCaches("handleManualUnwatch").catch(() => null);
  }
  return { results, succeeded, failed, queued };
}

export async function handleManualUnwatch(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req);
  const ids = Array.isArray(body.ids)
    ? body.ids.map((value) => String(value || "").trim()).filter(Boolean)
    : String(body.id || "").trim() ? [String(body.id).trim()] : [];
  if (!ids.length) return sendJson(res, { error: "id or ids is required" }, 400);
  if (ids.length > 100) return sendJson(res, { error: "Batch size must be 100 records or fewer" }, 413);

  let outcome;
  try { outcome = await manualUnwatchRecords(ids); } catch (error) {
    if (error.code === "EPISODE_MAPPING_REQUIRED") return sendJson(res, { error: error.message, code: error.code }, 409);
    throw error;
  }
  const { results, succeeded, failed, queued } = outcome;

  if (ids.length === 1) {
    const only = results[0];
    if (only.error) return sendJson(res, { error: "Manual unwatch failed" }, 500);
    return sendJson(res, { ok: true, id: only.unwatchedId, status: only.status, queued: Boolean(only.queued), targetStates: only.targetStates });
  }
  return sendJson(res, { ok: true, succeeded, failed, queued, results });
}

function mergeManualTrackerSummary(summary = {}, trackerResult = null) {
  if(trackerResult?.status==='failed')return {...summary,status:'error',details:trackerResult.detail||'Tracker batch failed'};
  const trackers=(trackerResult?.targetStates||[]).filter(t=>t.status!=='skipped'||t.dismissed)
    .map(t=>({...t,status:t.status==='failed'?'error':t.status==='not_found'?'skipped':t.status}));
  if(!trackers.length)return summary;
  const targetStates=[...(summary.targetStates||[]),...trackers];
  const status=statusFromTargetStates(targetStates);
  const details=[summary.details,...trackers.map(t=>`${t.target}: ${t.detail||t.status}`)].filter(Boolean).join('; ');
  return { ...summary, skipped: status === "skipped", status, details, targetStates };
}

export async function handleManualWatch(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req);
  let records = Array.isArray(body) ? body : body.records;
  if (!Array.isArray(records)) return sendJson(res, { error: "Expected an array of records" }, 400);
  if (records.length > 100) return sendJson(res, { error: "Batch size must be 100 records or fewer" }, 413);

  const config = await loadMediaConfig();
  try { records = await preflightOrderRecords(records, config); } catch (error) { return sendJson(res, {error:error.message,code:"EPISODE_MAPPING_REQUIRED"},409); }
  const loopStore = createLoopStore();
  const results = [];
  const syncTasks = [];
  let inserted = 0;
  let skipped = 0;
  let rejected = 0;
  const canonicalShowByTitle = new Map();

  for (const [index, rawRecord] of records.entries()) {
    let releasePendingDispatch = null;
    try {
      let pending = {
        ...rawRecord,
        source: rawRecord.source || "manual",
        sync_action: "watched",
        sync_dispatch_telemetry: "Origin: manual\nLoop-check: Passed\nDispatch status: pending\nDetails: Manual watch propagation queued.",
      };
      let normalized = normalizeWatchRecordForInsert(pending, "manual");

      // Bridge known series identities without replacing request IDs.
      if (normalized.record.media_type === "episode") {
        const showTitle = showTitleFrom(normalized.record.title);
        if (showTitle) {
          let canonicalIdentity = canonicalShowByTitle.get(showTitle);
          if (canonicalIdentity === undefined) {
            const [canonicalShow, knownIdentity] = await Promise.all([
              queryShowDetail({ title: showTitle }).catch(() => null),
              getKnownShowIdentityForTitle(showTitle).catch(() => null),
            ]);
            canonicalIdentity = {
              imdb_id: knownIdentity?.imdb_id || canonicalShow?.imdb_id || null,
              tmdb_id: knownIdentity?.tmdb_id || canonicalShow?.tmdb_id || null,
              tvdb_id: knownIdentity?.tvdb_id || canonicalShow?.tvdb_id || null,
            };
            canonicalShowByTitle.set(showTitle, canonicalIdentity);
          }
          if (canonicalIdentity) {
            pending = {
              ...pending,
              imdb_id: normalized.record.imdb_id || canonicalIdentity.imdb_id || undefined,
              tmdb_id: normalized.record.tmdb_id || canonicalIdentity.tmdb_id || undefined,
              tvdb_id: normalized.record.tvdb_id || canonicalIdentity.tvdb_id || undefined,
            };
            normalized = normalizeWatchRecordForInsert(pending, "manual");
          }
        }
      }

      const { data, record } = await inRowNumbering(normalized, pending, (next) => normalizeWatchRecordForInsert(next, "manual")); // show page display numbers -> stored numbering
      const existing = await findExistingWatch(data.mediaKey || mediaKeyFor(record), data.watchedAt);
      const media = manualWatchMediaFromRecord({
        ...record,
        provider_items: rawRecord.provider_items || rawRecord.providerItems || {},
        provider_item_id: rawRecord.provider_item_id || rawRecord.providerItemId,
        // normalizeWatchRecordForInsert keeps only watch-history columns; read the intent off the request body.
        sync_intent: rawRecord.sync_intent || rawRecord.syncIntent,
      });

      const exactExistingWatched = existing?.sync_action === "watched";
      const resyncOnly = rawRecord.resync_only === true; if (!resyncOnly) assertManualRewatchDate(media, record); // Show rewatch Decision 15
      // A row sent from an unwatched episode's "Mark watched" button is an
      // explicit new canonical transition even when its chosen release date
      // matches an older watch. The show-detail resolver can know that a later
      // unwatch wins while legacy playstate/history aliases disagree about
      // which exact row is current, so trying to infer intent here caused the
      // click to be mistaken for a duplicate. Only records explicitly tagged
      // by the client as resync-only may reuse an existing history row.
      let id = "";
      let storedRecord = existing || record;
      let insertedTransition = false;
      if (exactExistingWatched && resyncOnly) {
        id = existing.id;
        releasePendingDispatch = acquirePendingDispatch(id);
        skipped += 1;
      } else {
        // Clear any prior row (e.g. an unwatched placeholder) at this slot before inserting
        // but retain an older watched row for an explicit watched transition.
        // Its new sibling records the transition order while same-event
        // display dedupe keeps the history UI tidy.
        const replaceExisting = existing && !exactExistingWatched;
        if (replaceExisting) await deleteWatchRecordById(existing.id, { skipInvalidate: true }).catch(() => null);
        const insertResult = (!resyncOnly && manualRewatchInsert(media, record, config)) || await insertWatchRecord(record, { // Show rewatch: completes a pending episode
          skipInvalidate: true,
          id: replaceExisting ? existing.id : "",
          watchlistConfig: config,
          // A show-level action can contain hundreds of episodes. The detail
          // page already has the show metadata, and fetching TMDB assets once
          // per inserted episode needlessly competes with the live sync and
          // makes the page appear stalled. Keep the eager enrichment for a
          // single-item action where it is useful.
          prefetch: records.length <= 1,
        });
        id = insertResult.id;
        // Keeps the pending sweep off this row until its result is saved, or it sends the same mark a second time.
        releasePendingDispatch = acquirePendingDispatch(id);
        storedRecord = insertResult.record;
        await insertResult.assetPrefetch?.catch(() => null);
        inserted += 1;
        insertedTransition = true;
      }

      // An explicit manual watch supersedes stale unwatched rows left under
      // any rematched provider-id alias. Resync-only records deliberately do
      // not rewrite history state.
      if (!resyncOnly) supersedeUnwatchedTransitionsForRecordSync({ ...storedRecord, id });

      media.watchRecordId = id;
      media.ids = {
        imdb: storedRecord.imdb_id || undefined,
        tmdb: storedRecord.tmdb_id || undefined,
        tvdb: storedRecord.tvdb_id || undefined,
      };
      await deletePlaybackProgress({
        ...media,
        media_key: rawRecord.media_key || rawRecord.mediaKey || data.mediaKey || undefined,
      }).catch(() => null);
      await setPlaystateForMediaIdentity(media, "watched", storedRecord.watched_at || record.watched_at, { skipInvalidate: true });
      syncTasks.push({ media, id, record: { ...storedRecord, id }, releasePendingDispatch });

      results.push({ index, id, title: record.title, inserted: insertedTransition, status: "pending", targetStates: [] });
    } catch (error) {
      releasePendingDispatch?.();
      rejected += 1;
      results.push({ index, rejected: true, error: error.message || String(error) });
    }
  }

  await invalidateHistoryDerivedCaches("handleManualWatch").catch(() => null);

  // Wait for dispatch so the response carries per-target outcomes.
  let propagated = 0;
  let providerSummary = [];
  let providerOutcomes = [];
  if (syncTasks.length > 0) {
    // Collect trackers after LAN fan-out so six LAN workers cannot fragment a
    // 100-item Simkl batch. Single-item actions retain the normal path.
    const batchTrackerWatch = watchedPlayedSyncEnabled() && !isAuthoritativeRestoreActive()
      && syncTasks.length > 1;
    const taskSummaries = new Array(syncTasks.length);
    // Preserve policy skips and failures in the per-provider summary.
    const providerTargetStates = [];
    const trackingReservation = reserveDispatchBatch(syncTasks.length, {
      progressKeys: syncTasks.map(({ media }) => dispatchProgressKey(media)),
    });
    try {
      await runWithConcurrency(syncTasks, async (task, index) => {
        try {
          markReservedDispatchStarted(trackingReservation, task.media);
          const summary = await syncMediaPlaystate(task.media, config, loopStore, {
            trackDispatch: false,
            lane: records.length === 1 ? "interactive" : "sync",
            includeTrackers: !batchTrackerWatch,
          }).catch((error) => ({
            skipped: false,
            status: "error",
            details: `Manual watch propagation failed: ${error.message || String(error)}`,
            targetStates: [],
          }));

          if (batchTrackerWatch) {
            taskSummaries[index] = summary;
            return;
          }

          providerTargetStates.push(...(summary.targetStates || []));
          if (summary.status === "success" || summary.status === "partial") propagated += 1;

          // Remote watched-state APIs can synchronously echo a temporary
          // unwatch while replacing their existing play (Trakt in
          // particular removes the old history entry before adding the new
          // one).  That echo is newer than the row inserted above and used
          // to win the next /api/show canonical-state read, so the UI said
          // success and immediately rendered "Mark watched" again.  Reassert
          // the explicit Plekt decision only after every remote call has
          // settled: Plekt is the authority, and transport side effects
          // must never overrule the user's click.
          const authoritativeRecord = reassertWatchRecordAuthoritySync(task.id) || task.record;
          supersedeUnwatchedTransitionsForRecordSync(authoritativeRecord);
          await setPlaystateForMediaIdentity(task.media, "watched", task.record.watched_at, { skipInvalidate: true });

          await updateWatchTelemetry(task.id, dispatchTelemetryByConnection(summary, task.media, "watched"), { skipInvalidate: true });
          await recordSyncHistory(task.media, summary, "watched");
        } catch (error) {
          console.error("Manual watch sync failed:", error);
          if (batchTrackerWatch) {
            taskSummaries[index] = {
              skipped: false,
              status: "error",
              details: `Manual watch propagation failed: ${error.message || String(error)}`,
              targetStates: [],
            };
          }
        } finally {
          if (!batchTrackerWatch) completeDispatchTracking(trackingReservation, task.media);
        }
      }, MANUAL_SYNC_ITEM_CONCURRENCY);

      if (batchTrackerWatch) {
        const trackerBatch = await dispatchTrackerWatchBatch(
          syncTasks.map(({ media },index) => ({...media,bulkTrackerSkip:Boolean(taskSummaries[index]?.deferred)})),
          "watched",
          { lane: "sync", canonicalReplay: true },
        ).catch((error) => ({
          results: syncTasks.map((task, index) => ({
            index,
            media: task.media,
            status: "failed",
            detail: error.message || String(error),
          })),
        }));

        for (const [index, task] of syncTasks.entries()) {
          const trackerResult = trackerBatch.results?.find((result) => result?.index === index) || null;
          const summary = mergeManualTrackerSummary(taskSummaries[index] || {
            skipped: false,
            status: "error",
            details: "Manual watch propagation did not return a result.",
            targetStates: [],
          }, trackerResult);
          providerTargetStates.push(...(summary.targetStates || []));
          if (summary.status === "success" || summary.status === "partial") propagated += 1;

          // Remote watched-state APIs can synchronously echo a temporary
          // unwatch while replacing their existing play. Reassert the
          // explicit Plekt decision after the grouped tracker write has
          // settled; Plekt remains the authority.
          const authoritativeRecord = reassertWatchRecordAuthoritySync(task.id) || task.record;
          supersedeUnwatchedTransitionsForRecordSync(authoritativeRecord);
          await setPlaystateForMediaIdentity(task.media, "watched", task.record.watched_at, { skipInvalidate: true });
          await updateWatchTelemetry(task.id, dispatchTelemetryByConnection(summary, task.media, "watched"), { skipInvalidate: true });
          await recordSyncHistory(task.media, summary, "watched");
          completeDispatchTracking(trackingReservation, task.media);
        }
      }
    } finally {
      for (const task of syncTasks) task.releasePendingDispatch?.();
      finishDispatchTracking(trackingReservation);
    }
    providerSummary = formatProviderOutcomeSummary(providerTargetStates);
    providerOutcomes = summarizeProviderOutcomes(providerTargetStates);
    await invalidateHistoryDerivedCaches("handleManualWatch").catch(() => null);
  }

  if (body.includeRows === true) {
    for (const result of results) {
      if (result.id) result.row = await getWatchRecordById(result.id);
    }
  }
  return sendJson(res, { ok: true, inserted, skipped, rejected, propagated, syncQueued: syncTasks.length, providerSummary, providerOutcomes, results });
}
