import { loadMediaConfig, isAuthoritativeRestoreActive } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { invalidateHistoryDerivedCaches, insertWatchRecord, mediaToWatchRecord, supersedeUnwatchedTransitionsForRecordSync, updateWatchRecord, upsertPlaystateForMedia } from "./dataRepo.js";
import { createLoopStore } from "./loopStore.js";
import {
  getManualWatchReview, listPendingWizardReviews, manualWatchReviewMedia, RESOLVED_BY_LOCAL_STATE, setManualWatchReviewStatus, updateWizardReviewMeta, wizardReviewPlaystateWatched,
} from "./manualWatchReview.js";
import { resolveOrderWatch } from "./episodeOrderWatch.js";
import { recordOutboundUnplayedMarks, recordOutboundWizardUnplayedMarks } from "./syncOrchestrator.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import {
  actionCounts, approvePreview, assertWizardLease, createPreview, getCurrentPreview, getWizardRun, setWizardStage, wizardError,
} from "./syncWizardStore.js";
import { clearLeftOutTitle, leftOutTitleReason } from "./leftOutTitles.js";
import { db } from "../db.js";
import {
  buildLibrarySkipDiagnostic, LIBRARY_MONITORING_PROVIDERS, resolveItemLibraryMembership,
} from "./librarySelection.js";
import { isoDateTime } from "./watchDates.js";
import { settledDispatchTelemetry } from "./trackers/telemetry.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { defaultProviderOps } from "./syncWizardProviderOps.js";
import { sharedFileHold } from "./sharedEpisodeFiles.js";

export const WIZARD_REJECTED = "wizard_rejected";

const fail = (message, status = 409, extra = {}) => Object.assign(new Error(message), { status, code: "WIZARD_REVIEW", ...extra });

export const isWizardReview = (review) => Boolean(review?.media?.wizardReview);

/**
 * Reject a wizard review: mark the source server unwatched on every copy of the item, with a
 * lease check before each write, a per-item readback, and the outbound unplayed marker recorded
 * (before and after the write) so the server's webhook echo is dropped instead of being
 * dispatched to the other servers and trackers. Plekt's own state is not changed.
 *
 * On any failure the review stays pending with the failure recorded on it, so it can be retried;
 * items already unwatched are not written again.
 */
export async function rejectWizardReview(review, deps = {}) {
  const d = { loadConfig: loadMediaConfig, ops: defaultProviderOps, loopStore: createLoopStore(), assertLease: assertWizardLease,
    canonicalState: async (media) => (wizardReviewPlaystateWatched(media, review?.media?.wizardReview) ? "watched" : null), ...deps };
  const meta = review?.media?.wizardReview;
  if (!meta) throw fail("This review was not created by the Full Sync wizard.", 400);
  if (review.status !== "pending") return { id: review.id, status: review.status, action: "rejected", review };
  const media = manualWatchReviewMedia(review);
  const provider = String(meta.provider || review.source || "").toLowerCase();
  const attempts = Number(meta.attempts || 0) + 1;
  const recordFailure = (message, failedItems = []) => {
    updateWizardReviewMeta(review.id, { attempts, lastError: String(message).slice(0, 400), failedItems, failedAt: Date.now(), rejectRequested: true });
    return fail(`Could not mark "${media.title || "this item"}" unwatched on the server: ${message}. The review remains pending; retry the reject.`,
      409, { code: "WIZARD_REJECT_FAILED", failedItems });
  };

  // Plekt moved on (the item is watched now): the conflict is gone, nothing is unwatched.
  if (await d.canonicalState(media) === "watched") {
    const updated = setManualWatchReviewStatus(review.id, "dismissed", RESOLVED_BY_LOCAL_STATE);
    return { id: review.id, status: "dismissed", action: "resolved_by_local_state", review: updated, written: 0 };
  }
  const config = await d.loadConfig();
  const connection = getConnectionConfig(config, meta.connectionId);
  if (!connection || !provider) throw recordFailure("the server connection is not available");

  const marker = { provider, connectionId: meta.connectionId, serverId: review.serverId || "", serverName: "" };
  const written = [];
  const alreadyUnwatched = [];
  const failed = [];
  for (const itemId of meta.itemIds || []) {
    try {
      const state = d.ops.readState ? await d.ops.readState(provider, connection, itemId) : { played: await d.ops.readPlayed(provider, connection, itemId) };
      if (state.played === false || state.played === null) { alreadyUnwatched.push(itemId); continue; }
      const held = state.file && await sharedFileHold(media, "unwatched")([state.file]);
      if (held) throw new Error(held);
      d.assertLease(); // the last check before the only call that writes to a server
      const echoMedia = { ...media, itemId };
      // Before the write: the callback can beat the write's own response. The wizard marker has no
      // "Plekt is already unwatched" exception, which a plekt_unwatch review always has.
      await recordOutboundWizardUnplayedMarks(echoMedia, [marker], d.loopStore).catch(() => null);
      if (provider !== "silo") await recordOutboundUnplayedMarks(echoMedia, [marker], d.loopStore).catch(() => null);
      const result = await d.ops.markUnplayed(provider, connection, { itemId, media: { ...echoMedia, source: "manual" }, appConfig: config });
      if (result?.status === "error" || result?.status === "not_found") throw new Error(result.error || result.detail || result.status);
      const alias = result?.itemId && String(result.itemId) !== String(itemId) ? { ...media, itemId: result.itemId } : null;
      await recordOutboundWizardUnplayedMarks(echoMedia, [marker], d.loopStore).catch(() => null);
      if (alias) await recordOutboundWizardUnplayedMarks(alias, [marker], d.loopStore).catch(() => null);
      if (provider !== "silo") {
        await recordOutboundUnplayedMarks(echoMedia, [marker], d.loopStore).catch(() => null);
        if (alias) await recordOutboundUnplayedMarks(alias, [marker], d.loopStore).catch(() => null);
      }
      const after = await d.ops.readPlayed(provider, connection, itemId);
      if (after === true) throw new Error("the server still reports it watched after the write");
      written.push(itemId);
    } catch (error) {
      if (error?.code === "LEASE_LOST") throw error;
      failed.push({ itemId, error: String(error?.message || error).slice(0, 200) });
    }
  }
  if (failed.length) throw recordFailure(failed.map((entry) => `${entry.itemId}: ${entry.error}`).join("; "), failed);

  if (written.length) clearLeftOutTitle(media, marker, { itemIds: written });
  const updated = setManualWatchReviewStatus(review.id, "dismissed", WIZARD_REJECTED);
  updateWizardReviewMeta(review.id, { attempts, lastError: "", failedItems: [], rejectedAt: Date.now(), written, alreadyUnwatched });
  recordWatchAuditEvent({
    eventType: "manual_watch_review_decided", timestamp: Date.now(), action: "unwatched", mediaKey: review.media_key, mediaType: media.type,
    title: media.title, showTitle: media.showTitle, source: provider, season: media.season, episode: media.episode, status: "dismissed",
    details: "Full Sync wizard review rejected; the source server was marked unwatched.",
    payload: { reviewId: review.id, connectionId: meta.connectionId, written, alreadyUnwatched },
  });
  await invalidateHistoryDerivedCaches("syncWizardReject", { skipUpNextAutoSync: true }).catch(() => null);
  return { id: review.id, status: "dismissed", action: "rejected", source: provider, written, alreadyUnwatched, review: updated };
}

// ---- grouping ----
const showKeyOf = (review) => {
  const media = review.media || {};
  const ids = media.showIds || media.ids || {};
  const id = ids.tvdb ? `tvdb:${ids.tvdb}` : ids.tmdb ? `tmdb:${ids.tmdb}` : ids.imdb ? `imdb:${ids.imdb}` : "";
  return review.media_type === "episode" ? (id || `title:${String(review.show_title || media.showTitle || "").toLowerCase()}`) : "movies";
};

/** Pending wizard reviews grouped by server, then show, then season. */
export function groupWizardReviews(reviews = listPendingWizardReviews()) {
  const servers = new Map();
  for (const review of reviews) {
    const connectionId = review.media.wizardReview.connectionId || review.connectionId;
    const server = servers.get(connectionId) || servers.set(connectionId, { connectionId, provider: review.source, count: 0, shows: new Map() }).get(connectionId);
    const key = showKeyOf(review);
    const show = server.shows.get(key) || server.shows.set(key, {
      showKey: key, title: key === "movies" ? "Movies" : review.show_title || review.media.showTitle || review.title, type: key === "movies" ? "movie" : "episode", count: 0, seasons: new Map(),
    }).get(key);
    const seasonKey = review.media_type === "episode" ? (review.season ?? -1) : 0;
    const season = show.seasons.get(seasonKey) || show.seasons.set(seasonKey, { season: review.media_type === "episode" ? review.season : null, reviews: [] }).get(seasonKey);
    season.reviews.push({
      id: review.id, title: review.title, season: review.season, episode: review.episode, kind: review.media.wizardReview.kind,
      reasons: review.media.wizardReview.reasons || [], observedWatchedAt: review.observed_watched_at,
      attempts: Number(review.media.wizardReview.attempts || 0), lastError: review.media.wizardReview.lastError || "",
      // "Is this watched?" (kind server_watched): Plekt's state, each server's state and the metadata problem.
      ...(review.media.wizardReview.evidence ? { evidence: review.media.wizardReview.evidence } : {}),
    });
    show.count += 1;
    server.count += 1;
  }
  return [...servers.values()].map((server) => ({
    ...server, shows: [...server.shows.values()].sort((a, b) => a.title.localeCompare(b.title))
      .map((show) => ({ ...show, seasons: [...show.seasons.values()].sort((a, b) => (a.season ?? -1) - (b.season ?? -1)).map((season) => ({ ...season, reviews: season.reviews.sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0)) })) })),
  })).sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

/**
 * Pick the reviews a bulk decision covers: one server (required), optionally one show and
 * season, or explicit ids. Only pending wizard reviews of that server qualify.
 */
export function selectWizardReviews({ connectionId, showKey = "", season, ids = null, decision = "", reviews = listPendingWizardReviews() }) {
  if (!connectionId) throw fail("Choose a server for the bulk decision.", 400);
  const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  // Rejecting marks the title unwatched on its server. A title left out of that server needs its own pick.
  const leftOut = (review) => decision === "reject" && !wanted && Boolean(leftOutTitleReason(manualWatchReviewMedia(review),
    { provider: String(review.media.wizardReview.provider || review.source || "").toLowerCase(), connectionId }, { itemIds: review.media.wizardReview.itemIds || [] }));
  return reviews.filter((review) => (review.media.wizardReview.connectionId || review.connectionId) === connectionId && !leftOut(review)
    && (!wanted || wanted.has(review.id))
    && (!showKey || showKeyOf(review) === showKey)
    && (season === undefined || season === null || season === "" || Number(review.season) === Number(season)));
}

// ---- approve: verified IDs and coordinates only, never a title ----
const ID_NAMESPACES = ["imdb", "tmdb", "tvdb"];

/**
 * The single Plekt target an approval acts on. Rows are found by a shared verified ID plus the
 * same coordinates; a row that shares an ID but disagrees on another namespace means the target
 * is not one item, and the approval fails instead of guessing. Returns { watched: row | null, state }, where
 * `state` is Plekt's current state for the item (newest playstate row, else its history).
 */
export function findWizardApprovalTarget(media) {
  const type = String(media.type || "");
  const present = ID_NAMESPACES.filter((namespace) => media.ids?.[namespace]);
  const episode = type === "episode";
  if (!["movie", "episode"].includes(type) || !present.length || (episode && (media.season == null || media.episode == null))) {
    throw fail("This item has no verified ID and coordinates, so it cannot be matched to a single Plekt item without a title match. It remains pending.", 409, { code: "WIZARD_APPROVE_IDENTITY" });
  }
  const where = present.map((namespace) => `${namespace}_id = ?`).join(" OR ");
  const args = present.map((namespace) => String(media.ids[namespace]));
  const matching = (table, extra = "") => db.prepare(`SELECT * FROM ${table} WHERE media_type = ? AND (${where})${extra}`)
    .all(type, ...args).filter((row) => !episode || (Number(row.season) === Number(media.season) && Number(row.episode) === Number(media.episode)));
  const history = matching("watch_history");
  const playstate = matching("playstate");
  const conflicts = [...history, ...playstate].some((row) => ID_NAMESPACES.some((namespace) => {
    const own = String(media.ids?.[namespace] ?? "").toLowerCase();
    const theirs = String(row[`${namespace}_id`] ?? "").toLowerCase();
    return own && theirs && own !== theirs;
  }));
  if (conflicts) {
    throw fail("Plekt holds this item under conflicting IDs, so it cannot be matched to a single Plekt item. It remains pending.", 409, { code: "WIZARD_APPROVE_IDENTITY" });
  }
  const watched = history.filter((row) => String(row.sync_action || "watched").toLowerCase() === "watched")
    .sort((a, b) => String(b.watched_at).localeCompare(String(a.watched_at)))[0] || null;
  const newest = playstate.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0];
  return { watched, state: newest?.state || (watched ? "watched" : null) };
}

/**
 * Approve a wizard review: import the server's watch by verified IDs and coordinates, dated by the
 * server's last play (or now when it had none). Settled telemetry, so no tracker dispatch and no
 * echo to other servers; push out is a separate stage. The library guard still applies, using the
 * library id stored from the scan.
 */
export async function approveWizardReview(review, deps = {}) {
  const d = { loadConfig: loadMediaConfig, ...deps };
  const meta = review?.media?.wizardReview;
  if (!meta) throw fail("This review was not created by the Full Sync wizard.", 400);
  if (isAuthoritativeRestoreActive()) throw fail("An authoritative watch-history restore is active; manual watch-state changes are paused until it completes.");
  const media = manualWatchReviewMedia(review);
  const provider = String(meta.provider || review.source || "").toLowerCase();
  if (LIBRARY_MONITORING_PROVIDERS.includes(provider)) {
    const config = await d.loadConfig();
    const decision = await resolveItemLibraryMembership(provider, config, { ...media, source_item_id: review.source_item_id || media.itemId || undefined },
      { lane: "interactive", ...(meta.connectionId ? { connectionId: meta.connectionId } : {}) });
    if (!decision.allowed) {
      throw fail(`${buildLibrarySkipDiagnostic(provider, decision, media.title)} The review remains pending.`, 409, { code: "LIBRARY_NOT_MONITORED", libraryStatus: decision.status });
    }
  }
  let watchedAt = isoDateTime(review.observed_watched_at) || new Date().toISOString();
  const base = {
    ...media, source: provider, sourceConnectionId: meta.connectionId, watched_at: watchedAt, itemId: meta.itemIds?.[0],
    watchProvenance: buildWatchProvenance({ source: provider, event: "full_sync_wizard_review", phase: "completed", itemId: meta.itemIds?.[0] }, {
      ingestPath: "full_sync_wizard", sourceTimestamp: review.observed_watched_at || "", confidence: "library_scan",
      note: "Approved from Manual Review after a Full Sync wizard scan; matched by verified IDs.",
    }),
  };
  // On a DVD or other alternate-order show the review's server item proves the aired episode. Resolve
  // that identity before the lookup and insert; the insert guard refuses an alternate-order row without it.
  const full = await resolveOrderWatch(base, await d.loadConfig(), { stateType: "watched" });
  const { watched, state } = findWizardApprovalTarget(full);
  let watchRecordId;
  if (watched && state === "watched") {
    // Plekt already has this watch: approving agrees with it, so its own date stays and only the review closes.
    watchedAt = watched.watched_at;
    watchRecordId = watched.id;
  } else if (watched) {
    const updated = await updateWatchRecord(watched.id, { watched_at: watchedAt }, { auditSource: "manual_watch_review" });
    if (!updated?.ok) throw new Error(updated?.error || "Stored watch record could not be updated");
    supersedeUnwatchedTransitionsForRecordSync({ ...watched, ...(updated.record || {}), id: watched.id, sync_action: "watched" });
    watchRecordId = watched.id;
  } else {
    const settled = settledDispatchTelemetry(provider, "Approved from Manual Review by the Full Sync wizard; not re-propagated.", {
      targetDetail: "Full Sync wizard import; not re-propagated", ingestPath: "full_sync_wizard", originConnectionId: meta.connectionId || "", action: "watched",
    });
    const record = mediaToWatchRecord(full, provider);
    record.sync_action = "watched";
    record.sync_dispatch_telemetry = settled.text;
    record.sync_dispatch_json = settled.json;
    const inserted = await insertWatchRecord(record, { skipInvalidate: true, watchlistConfig: await d.loadConfig(), prefetch: false });
    supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
    watchRecordId = inserted.id;
  }
  await upsertPlaystateForMedia(full, "watched", watchedAt, { skipInvalidate: true });
  const updatedReview = setManualWatchReviewStatus(review.id, "approved", "detected");
  recordWatchAuditEvent({
    eventType: "manual_watch_review_decided", timestamp: Date.now(), action: "watched", watchRecordId, mediaKey: review.media_key, mediaType: media.type,
    title: full.title, showTitle: media.showTitle, source: provider, season: full.season, episode: full.episode, status: "approved",
    details: "Full Sync wizard review approved; imported by verified IDs.", payload: { reviewId: review.id, watchedAt },
  });
  await invalidateHistoryDerivedCaches("syncWizardApprove", { skipUpNextAutoSync: true }).catch(() => null);
  return { id: review.id, status: "approved", mode: "detected", watchedAt, watchRecordId, existing: Boolean(watched), syncStatus: "settled", targetStates: [], review: updatedReview };
}

// ---- bulk decisions run as a background stage over the wizard's own executor ----

/** Decided Manual Watch reviews from one run so "Decided in this run" lists item titles rather than counts alone. */
export function listDecidedWizardReviews(runId) {
  if (!runId) return [];
  const rows = db.prepare(`SELECT id, connection_id, kind, payload_json
    FROM sync_wizard_actions
    WHERE run_id = ? AND stage = 'review' AND status = 'succeeded'
    ORDER BY id`).all(runId);
  const items = [];
  for (const row of rows) {
    let payload = {};
    try { payload = JSON.parse(row.payload_json) || {}; } catch { payload = {}; }
    const review = payload.reviewId ? getManualWatchReview(payload.reviewId) : null;
    const media = review ? manualWatchReviewMedia(review) : {};
    const title = review?.title || media?.title || "";
    if (!title) continue;
    items.push({
      id: String(payload.reviewId || row.id),
      connectionId: row.connection_id || review?.connectionId || "",
      decision: payload.decision === "approve" ? "approve" : "reject",
      title: String(title),
      season: media?.season ?? null,
      episode: media?.episode ?? null,
    });
  }
  return items;
}

/**
 * Turn a bulk decision into an approved "review" preview on the run. The background job applies
 * it with the wizard executor (in-flight claims, readback, lease fencing, cancel, resume), so a
 * restart or a replaced worker never repeats or loses a decision. Returns the preview, or null
 * when nothing matched.
 */
export function startReviewDecisions({ runId, decision, reviews }) {
  if (!["approve", "reject"].includes(decision)) throw fail("Decision must be approve or reject.", 400);
  const run = getWizardRun(runId);
  if (!run?.active) throw wizardError("This run is not active.", "RUN_NOT_ACTIVE");
  // Decisions are allowed at any stage once pull in has begun (not at scope or scan).
  if (["scope", "scan"].includes(run.stage)) throw wizardError("Run pull in before deciding reviews.", "STAGE_ORDER");
  const running = actionCounts(runId, "review").review || {};
  if ((running.pending || 0) + (running.in_flight || 0) > 0) throw wizardError("Review decisions are already running.", "DECISIONS_RUNNING");
  if (!reviews.length) return null;
  const preview = createPreview(runId, "review", {
    plektRevision: run.plektRevision, summary: { decision, count: reviews.length },
    actions: reviews.map((review) => ({ key: `${decision}:${review.id}`, connectionId: review.media.wizardReview.connectionId || review.connectionId, kind: `review_${decision}`, payload: { reviewId: review.id, decision } })),
  });
  approvePreview(preview.id);
  if (run.stage === "review") setWizardStage(runId, "review", "queued", { expectStage: "review" });
  return getCurrentPreview(runId, "review");
}

export function createReviewHandlers(deps = {}) {
  const wanted = (action) => (action.payload.decision === "approve" ? "approved" : "dismissed");
  return {
    async recheck(action) {
      const review = getManualWatchReview(action.payload.reviewId);
      if (!review || review.status !== "pending") return { skip: true, reason: "not_pending" };
      if (!isWizardReview(review)) return { skip: true, reason: "not_a_wizard_review" };
      return { ok: true };
    },
    async apply(action) {
      const review = getManualWatchReview(action.payload.reviewId);
      const result = action.payload.decision === "approve" ? await approveWizardReview(review, deps) : await rejectWizardReview(review, deps);
      return { outcome: { decision: action.payload.decision, result: result.action || result.status, written: result.written } };
    },
    // Plekt's own review table: an interrupted decision is retried safely because reject reads the
    // server before it writes and approve matches by verified IDs.
    async readback(action) {
      return { applied: getManualWatchReview(action.payload.reviewId)?.status === wanted(action) };
    },
  };
}
