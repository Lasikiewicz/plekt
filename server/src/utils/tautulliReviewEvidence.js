// Tautulli history as play evidence for pending Plex manual watch reviews.
//
// A Plex watched flag alone is never play evidence (decision 32 and the
// accuracy-over-completeness rule). A Tautulli history row is: Tautulli logs a
// real playback session and marks it watched only when its own watched
// threshold is met. When a pending Plex review's exact item (same ratingKey)
// has such a row for the exact Plex account linked to this Plekt user, the
// review is resolved into a watch dated from the row, instead of waiting for a
// manual decision.
//
// Guards, all of which leave the review pending:
//   - Tautulli is read with the administrator's configuration (per-user
//     configs carry no Tautulli key); not configured means no check at all.
//   - The user's Plex account ID (their Plex connection's account, or their
//     Link Plex link) must be known and unambiguous, and Tautulli must watch
//     the same Plex server as the user's connection (rating keys are per
//     server).
//   - Only rows with the review's exact ratingKey and the exact user_id count.
//   - A play no newer than the item's newest unwatch, or than the last
//     watch-history restore, never re-watches it.
//   - A watch of the same item already in history within
//     APPROXIMATED_MERGE_WINDOW_DAYS of the play closes the review without a
//     new row; one further away leaves the review for the user.
//
// The new row has source tautulli_import and is sent on ONCE, the way an
// approved manual review is (decision 69): syncMediaPlaystate with the review's
// Plex source, so every other connected server and tracker receives it, Plex is
// never written back, and the echo ledger is primed. The row's telemetry is
// settled by that single dispatch (Plex is marked skipped as the source), so a
// later poll or sweep never re-sends it. A duplicate-close dispatches nothing.
import { loadAdminServerConfig } from "./serverPeople.js";
import { createTautulliClient } from "./tautulliClient.js";
import { fetchWithTimeout } from "./outbound.js";
import { APPROXIMATED_MERGE_WINDOW_DAYS, TAUTULLI_SOURCE, mapTautulliHistoryRow, tautulliRecordHistoryContext } from "./tautulliImport.js";
import { getManualWatchReview, listPendingManualWatchReviews, manualWatchReviewMedia, setManualWatchReviewStatus } from "./manualWatchReview.js";
import {
  getCachedHistory,
  getPlaystateForMediaSync,
  invalidateHistoryDerivedCaches,
  mediaKeyFor,
  mediaToWatchRecord,
  updateWatchTelemetry,
  supersedeUnwatchedTransitionsForRecordSync,
  upsertPlaystateForMedia,
} from "./dataRepo.js";
import { insertRecentWatchIfMissing } from "./recentWatchImportInsert.js";
import { appendSyncHistory, isAuthoritativeRestoreActive } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import { withPendingDispatchHeld } from "./pendingDispatchGuard.js";
import { telemetryByConnection } from "./syncHistoryTelemetry.js";
import { syncMediaPlaystate } from "./syncOrchestrator.js";
import { provenanceTelemetryLines, buildWatchProvenance } from "./watchProvenance.js";
import { keepOrderProvenance } from "./episodeOrderWatch.js";
import { readEpisodeOrder } from "./episodeOrder.js";
import { loadWatchBackupRuntime } from "./watchHistoryBackups.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { getActiveUserName } from "./userContext.js";
import { listLinksForUser } from "./userLinks.js";
import { createPerUserState } from "./perUserState.js";
import { resolveItemLibraryMembership } from "./librarySelection.js";

const DAY_MS = 86_400_000;
// One review is looked up at most this often, whichever path asks.
export const REVIEW_CHECK_INTERVAL_MS = 15 * 60 * 1000;
// The periodic pass over still-pending reviews runs at most this often per
// user, and looks up at most this many reviews per pass (rotating).
export const PENDING_PASS_INTERVAL_MS = 15 * 60 * 1000;
export const PENDING_PASS_BATCH = 10;
const SERVER_ID_CACHE_MS = 60 * 60 * 1000;
const HISTORY_ROWS = 25;
const PENDING_DETAIL = "Pending Plex review resolved from a Tautulli play; queueing sync";
export const TAUTULLI_REVIEW_DECISION = "tautulli_play";
export const TAUTULLI_DUPLICATE_DECISION = "tautulli_play_already_recorded";

let hooks = {};
const serverIdCache = new Map();
const reviewCheckState = createPerUserState(() => ({ lastPassAt: 0, cursor: 0, checked: new Map() }), { maxEntries: 16 });

// Test hooks: { loadAdmin, fetcher, linksForUser, now, dispatch }.
export function __setTautulliReviewEvidenceHooks(next = {}) {
  hooks = next || {};
  serverIdCache.clear();
}

export function __resetTautulliReviewEvidenceState() {
  const state = reviewCheckState();
  state.lastPassAt = 0;
  state.cursor = 0;
  state.checked.clear();
}

function clean(value) {
  return String(value ?? "").trim();
}

function now() {
  return typeof hooks.now === "function" ? hooks.now() : Date.now();
}

// The Plex account (plex.tv account ID, which is also the Tautulli user_id) of
// the active Plekt user on `serverId`. Empty when unknown or when the Plex
// connection and the Link Plex link disagree.
export function linkedPlexAccountId(config = {}) {
  const serverId = clean(config?.plex?.serverId);
  const fromConnection = clean(config?.plex?.remoteUserId);
  let fromLink = "";
  try {
    const links = (hooks.linksForUser || listLinksForUser)(getActiveUserName()) || [];
    fromLink = clean(links.find((link) => link.provider === "plex" && clean(link.serverId) === serverId)?.remoteUserId);
  } catch {
    fromLink = "";
  }
  if (fromConnection && fromLink && fromConnection !== fromLink) return "";
  const accountId = fromConnection || fromLink;
  return /^\d{1,20}$/.test(accountId) && accountId !== "0" ? accountId : "";
}

async function tautulliServerId(client, baseUrl) {
  const cached = serverIdCache.get(baseUrl);
  if (cached && now() - cached.at < SERVER_ID_CACHE_MS) return cached.serverId;
  const info = await client.getServerInfo();
  const serverId = clean(info?.pms_identifier);
  serverIdCache.set(baseUrl, { serverId, at: now() });
  return serverId;
}

// The administrator's Tautulli client, only when it watches the same Plex
// server as the user's connection. Null otherwise.
async function tautulliForConfig(config) {
  const admin = await (hooks.loadAdmin || loadAdminServerConfig)();
  const tautulli = admin?.tautulli || {};
  if (!tautulli.configured) return null;
  const userServerId = clean(config?.plex?.serverId);
  if (!userServerId) return null;
  const client = createTautulliClient({ baseUrl: tautulli.baseUrl, apiKey: tautulli.apiKey, fetcher: hooks.fetcher || fetchWithTimeout });
  const serverId = await tautulliServerId(client, tautulli.baseUrl);
  return serverId && serverId === userServerId ? client : null;
}

function historyRows(data) {
  return Array.isArray(data) ? data : (data?.data || data?.rows || data?.records || []);
}

// The newest completed play of exactly this ratingKey by exactly this user.
async function newestWatchedPlay(client, { ratingKey, accountId, mediaType }) {
  const data = await client.request("get_history", {
    user_id: accountId,
    rating_key: ratingKey,
    grouping: 0,
    start: 0,
    length: HISTORY_ROWS,
    order_column: "date",
    order_dir: "desc",
    out_type: "json",
  });
  let best = null;
  for (const row of historyRows(data)) {
    if (clean(row?.rating_key ?? row?.ratingKey) !== ratingKey) continue;
    if (clean(row?.user_id ?? row?.userId) !== accountId) continue;
    const mapped = mapTautulliHistoryRow(row, { userId: accountId, userName: clean(row.friendly_name || row.user) });
    if (mapped.status !== "ready" || mapped.record._tautulli_missing_timestamp) continue;
    if (mapped.record.media_type !== mediaType) continue;
    const playedAt = Date.parse(mapped.record.watched_at);
    if (!Number.isFinite(playedAt) || playedAt > now() + 60_000) continue;
    if (!best || playedAt > best.playedAt) best = { row, record: mapped.record, playedAt };
  }
  return best;
}

function libraryEnforced(config = {}) {
  return Boolean(config?.libraryMonitoring || config?.plex?.libraryMonitoringEnforced || Array.isArray(config?.plex?.monitoredLibraryIds));
}

function stillPending(review) {
  const current = getManualWatchReview(review.id);
  return current?.status === "pending" ? current : null;
}

// The Plex server the play came from is settled up front and never a target.
const PLEX_SOURCE_DETAIL = "the play came from Plex";
const PLEX_SOURCE_LINE = `Target plex status: skipped - ${PLEX_SOURCE_DETAIL}`;

function dispatchTelemetry(summary, media) {
  const text = [
    `Origin: ${TAUTULLI_SOURCE}`,
    `Loop-check: ${summary.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary.status || "unknown"}`,
    `Details: ${summary.details || "No details"}`,
    ...provenanceTelemetryLines(media.watchProvenance || media.watch_provenance),
    PLEX_SOURCE_LINE,
    ...(summary.targetStates || []).map((target) => `Target ${target.target || "unknown"} status: ${target.status}${target.detail ? ` - ${target.detail}` : ""}`),
  ].join("\n");
  const source = { target: "plex", connectionId: media.sourceConnectionId, serverId: media.sourceServerId, status: "skipped", detail: PLEX_SOURCE_DETAIL };
  return telemetryByConnection(text, [source, ...(summary.targetStates || [])]);
}

// The single outbound send, same call and lane as an approved manual review.
async function dispatchResolvedWatch(media, config, watchRecordId, reviewId) {
  const dispatchMedia = { ...media, source: "plex", watchRecordId };
  const run = hooks.dispatch || ((target, cfg) => syncMediaPlaystate(target, cfg, createLoopStore(), { lane: "interactive" }));
  const summary = await withPendingDispatchHeld(watchRecordId, async () => {
    const sent = await Promise.resolve().then(() => run(dispatchMedia, config)).catch((error) => ({
      skipped: false,
      status: "error",
      details: `Tautulli review propagation failed: ${error.message || String(error)}`,
      targetStates: [],
    }));
    await updateWatchTelemetry(watchRecordId, dispatchTelemetry(sent || {}, media), { skipInvalidate: true }).catch(() => null);
    return sent;
  });
  await appendSyncHistory({
    mediaType: media.type || "unknown",
    title: media.title || "Unknown media",
    source: TAUTULLI_SOURCE,
    status: summary?.status || "unknown",
    details: summary?.details || "",
    action: "watched",
    targetStates: summary?.targetStates || [],
    rawPayloadDebug: { event: "tautulli_review_evidence", reviewId, watchedAt: media.watched_at, mediaKey: mediaKeyFor(media) },
  }).catch(() => null);
  return summary;
}

function audit(media, review, details, payload) {
  recordWatchAuditEvent({
    eventType: "manual_watch_review_decided",
    timestamp: now(),
    action: "watched",
    mediaKey: mediaKeyFor(media),
    mediaType: media.type,
    title: media.title,
    showTitle: media.showTitle,
    source: TAUTULLI_SOURCE,
    season: media.season,
    episode: media.episode,
    status: payload.status,
    details,
    payload: { reviewId: review.id, ...payload },
  });
}

/**
 * Looks one pending Plex review up in Tautulli. Returns { status } where
 * status is "resolved" (a watch was recorded), "duplicate" (an existing watch
 * already covers the play; review closed), or a reason the review stays
 * pending ("not_applicable", "throttled", "not_configured", "account_unknown",
 * "no_play", "older_than_unwatch", "pre_restore", "existing_watch_other_date",
 * "episode_order_unverified", "library_not_monitored", "changed", "error").
 */
export async function resolvePlexReviewFromTautulli(review, { config = {}, logger = console.log, invalidate = true, ignoreThrottle = false } = {}) {
  if (!review || review.status !== "pending" || review.review_kind !== "manual_watch") return { status: "not_applicable" };
  if (clean(review.source).toLowerCase() !== "plex") return { status: "not_applicable" };
  const ratingKey = clean(review.source_item_id);
  if (!ratingKey || !["movie", "episode"].includes(review.media_type)) return { status: "not_applicable" };
  if (isAuthoritativeRestoreActive()) return { status: "not_applicable" };

  const state = reviewCheckState();
  const lastChecked = state.checked.get(review.id) || 0;
  if (!ignoreThrottle && now() - lastChecked < REVIEW_CHECK_INTERVAL_MS) return { status: "throttled" };

  const accountId = linkedPlexAccountId(config);
  if (!accountId) return { status: "account_unknown" };

  let play;
  try {
    const client = await tautulliForConfig(config);
    if (!client) return { status: "not_configured" };
    state.checked.set(review.id, now());
    play = await newestWatchedPlay(client, { ratingKey, accountId, mediaType: review.media_type });
  } catch {
    // Fixed text: an upstream error can carry the request URL and its key.
    logger("Plex: could not read Tautulli history for a pending watch review.");
    return { status: "error" };
  }
  if (!play) return { status: "no_play" };

  const current = stillPending(review);
  if (!current) return { status: "changed" };
  const reviewMedia = manualWatchReviewMedia(current);
  const tvdbId = reviewMedia.ids?.tvdb;
  const orderIdentity = reviewMedia.watchProvenance?.episode_order || reviewMedia.watch_provenance?.episode_order;
  if (reviewMedia.type === "episode" && tvdbId && readEpisodeOrder(tvdbId).order !== "official" && !orderIdentity) {
    return { status: "episode_order_unverified" };
  }
  if (libraryEnforced(config)) {
    const decision = await resolveItemLibraryMembership("plex", config, { ...reviewMedia, source_item_id: ratingKey }, { lane: "sync" }).catch(() => ({ allowed: false }));
    if (!decision.allowed) return { status: "library_not_monitored" };
  }

  const watchedAt = new Date(play.playedAt).toISOString();
  const media = {
    ...reviewMedia,
    source: TAUTULLI_SOURCE,
    itemId: ratingKey,
    watched_at: watchedAt,
  };
  media.watchProvenance = keepOrderProvenance(reviewMedia.watchProvenance || reviewMedia.watch_provenance, buildWatchProvenance(
    { source: TAUTULLI_SOURCE, event: "history_import", phase: "tautulli", itemId: ratingKey, plexRatingKey: ratingKey, user: play.record.watch_provenance?.user },
    {
      ingestPath: "tautulli_review_evidence",
      sourceTimestamp: watchedAt,
      percentComplete: play.record.watch_provenance?.percent_complete,
      note: "Pending Plex watch review resolved by a completed Tautulli play of the same item by the same Plex account.",
    },
  ));
  const record = mediaToWatchRecord(media, TAUTULLI_SOURCE);
  record.watched_at = watchedAt;
  record.sync_action = "watched";
  record.sync_dispatch_telemetry = [
    `Origin: ${TAUTULLI_SOURCE}`,
    "Loop-check: Passed",
    "Dispatch status: pending",
    `Details: ${PENDING_DETAIL}`,
    PLEX_SOURCE_LINE,
  ].join("\n");

  const restoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
  if (restoreAt && play.playedAt <= restoreAt) return { status: "pre_restore" };

  const history = await getCachedHistory().catch(() => []);
  const context = tautulliRecordHistoryContext(record, history);
  const playstate = getPlaystateForMediaSync(media);
  const unwatchAt = Math.max(
    context.newestUnwatchAt || 0,
    playstate?.state === "unwatched" ? Number(playstate.updated_at || 0) : 0,
  );
  if (unwatchAt && play.playedAt <= unwatchAt) return { status: "older_than_unwatch" };

  const closeAsDuplicate = async (existing) => {
    if (!stillPending(review)) return { status: "changed" };
    if (playstate?.state !== "watched") {
      await upsertPlaystateForMedia(media, "watched", existing.watched_at, { skipInvalidate: true });
    }
    setManualWatchReviewStatus(review.id, "dismissed", TAUTULLI_DUPLICATE_DECISION);
    audit(media, review, "Pending Plex review closed: Tautulli play already recorded in history.", {
      status: "dismissed", mode: TAUTULLI_DUPLICATE_DECISION, watchedAt, existingWatchRecordId: existing.id || null,
    });
    logger(`Plex: closed manual watch review, Tautulli play already recorded: ${media.title}`);
    if (invalidate) await invalidateHistoryDerivedCaches("tautulliReviewEvidence").catch(() => null);
    return { status: "duplicate", existingWatchRecordId: existing.id || null };
  };

  if (context.nearest) {
    if (context.nearest.gap <= APPROXIMATED_MERGE_WINDOW_DAYS) return closeAsDuplicate(context.nearest.candidate);
    return { status: "existing_watch_other_date" };
  }

  const outcome = insertRecentWatchIfMissing(media, record, {
    shouldSkip: () => (isAuthoritativeRestoreActive() ? "restore_active" : (stillPending(review) ? "" : "changed")),
  });
  if (!outcome.inserted) {
    if (outcome.reason === "already_watched" && outcome.existing) {
      const gap = Math.abs(Date.parse(outcome.existing.watched_at) - play.playedAt) / DAY_MS;
      if (Number.isFinite(gap) && gap <= APPROXIMATED_MERGE_WINDOW_DAYS) return closeAsDuplicate(outcome.existing);
      return { status: "existing_watch_other_date" };
    }
    return { status: outcome.reason === "changed" ? "changed" : "not_applicable" };
  }
  const inserted = outcome.result;
  supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
  await upsertPlaystateForMedia(
    { ...media, ids: { imdb: inserted.record.imdb_id || undefined, tmdb: inserted.record.tmdb_id || undefined, tvdb: inserted.record.tvdb_id || undefined } },
    "watched",
    inserted.record.watched_at,
    { skipInvalidate: true, ...(inserted.record.media_key ? { mediaKey: inserted.record.media_key } : {}) },
  );
  setManualWatchReviewStatus(review.id, "approved", TAUTULLI_REVIEW_DECISION);
  audit(media, review, "Pending Plex review resolved from a completed Tautulli play.", {
    status: "approved", mode: TAUTULLI_REVIEW_DECISION, watchedAt, watchRecordId: inserted.id,
  });
  logger(`Plex: recorded watch from Tautulli play and closed its review: ${media.title} (watched at ${watchedAt})`);
  await dispatchResolvedWatch({ ...media, watched_at: inserted.record.watched_at }, config, inserted.id, review.id);
  if (invalidate) await invalidateHistoryDerivedCaches("tautulliReviewEvidence").catch(() => null);
  return { status: "resolved", watchRecordId: inserted.id, watchedAt };
}

// A review queued just now: look it up once. A pending review re-queued by a
// later poll is left to the periodic pass, so a large queue does not turn every
// catch-up poll into one Tautulli request per review.
export async function resolveNewPlexReviewFromTautulli(review, options = {}) {
  if (!review || Number(review.created_at) !== Number(review.updated_at)) return { status: "not_applicable" };
  return resolvePlexReviewFromTautulli(review, options);
}

/**
 * Tautulli writes a history row when a session stops, which can be after the
 * review was queued. Rechecks still-pending Plex reviews: at most one pass per
 * PENDING_PASS_INTERVAL_MS per user, PENDING_PASS_BATCH reviews per pass,
 * rotating through the queue. Returns how many reviews were closed.
 */
export async function recheckPendingPlexReviewsFromTautulli(config = {}, logger = console.log) {
  const state = reviewCheckState();
  if (now() - state.lastPassAt < PENDING_PASS_INTERVAL_MS) return 0;
  state.lastPassAt = now();
  if (!linkedPlexAccountId(config)) return 0;
  const admin = await (hooks.loadAdmin || loadAdminServerConfig)().catch(() => null);
  if (!admin?.tautulli?.configured) return 0;

  const reviews = listPendingManualWatchReviews({ includeWatchContext: false })
    .filter((review) => review.source === "plex" && review.review_kind === "manual_watch" && review.source_item_id);
  for (const id of state.checked.keys()) {
    if (now() - state.checked.get(id) >= REVIEW_CHECK_INTERVAL_MS) state.checked.delete(id);
  }
  if (!reviews.length) { state.cursor = 0; return 0; }
  const start = state.cursor % reviews.length;
  const batch = Array.from({ length: Math.min(PENDING_PASS_BATCH, reviews.length) }, (_, index) => reviews[(start + index) % reviews.length]);
  state.cursor = (start + batch.length) % reviews.length;
  let closed = 0;
  for (const review of batch) {
    let result;
    try {
      result = await resolvePlexReviewFromTautulli(review, { config, logger, invalidate: false });
    } catch (error) {
      logger(`Plex: Tautulli check failed for pending review ${review.title}: ${error.message || String(error)}`);
      continue;
    }
    if (result.status === "resolved" || result.status === "duplicate") closed += 1;
    if (["not_configured", "account_unknown", "error"].includes(result.status)) break;
  }
  if (closed) await invalidateHistoryDerivedCaches("tautulliReviewEvidence").catch(() => null);
  return closed;
}

