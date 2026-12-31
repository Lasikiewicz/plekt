import { db, parseJson, toJson } from "../db.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import {
  deletePlaybackProgressSync,
  getPlaybackProgressForMedia,
  getPlaystateForMedia,
  mediaToPlaybackProgressRecord,
} from "./dataRepo.js";
import { findEmbyItems, hideEmbyFromResume } from "./embyClient.js";
import { clearJellyfinResumePosition, findJellyfinItems } from "./jellyfinClient.js";
import { findPlexItem, hidePlexFromContinueWatching } from "./plexClient.js";
import { nativeProviderItemIds } from "./providerItemIds.js";
import { clearSiloProgressForConnection } from "./siloWriteback.js";
import { canReceiveState } from "./syncRoles.js";
import {
  evaluatePlaybackAgainstDismissal,
  isDismissalSupersededByPlayback,
  recordUpNextDismissal,
  retireSupersededUpNextDismissals,
} from "./upNextDismissals.js";
import { upNextIdentityAliases } from "./upNextIdentity.js";
import { episodeOrderSkipResult, hasEpisodeOrderIdentity, isOrderProgress, prepareEpisodeOrderTarget, resolveOrderUpNextAction } from "./episodeOrderWatch.js";
import { resolveOrderProgress } from "./episodeOrderProgress.js";
import { reviveRewatchCardForPlayback } from "./rewatchCardRevival.js";

const PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const MAX_REMOVAL_ATTEMPTS = 20;
const itemQueues = new Map();

const text = (value = "") => String(value ?? "").trim();

const DEFAULT_DEPS = Object.freeze({
  getPlaystateForMedia,
  getPlaybackProgressForMedia,
  deletePlaybackProgressSync,
  findPlexItem,
  hidePlexFromContinueWatching,
  findEmbyItems,
  hideEmbyFromResume,
  findJellyfinItems,
  clearJellyfinResumePosition,
  clearSiloProgressForConnection,
});

const upsertJobStmt = db.prepare(`
  INSERT INTO up_next_removal_jobs (
    id, dismissal_id, dismissal_at, media_key, media_json,
    source_provider, source_connection_id, target_provider, target_connection_id,
    status, attempts, last_error, next_retry_at, created_at, updated_at, completed_at
  ) VALUES (
    @id, @dismissal_id, @dismissal_at, @media_key, @media_json,
    @source_provider, @source_connection_id, @target_provider, @target_connection_id,
    @status, @attempts, @last_error, @next_retry_at, @created_at, @updated_at, @completed_at
  )
  ON CONFLICT(id) DO UPDATE SET
    dismissal_at = excluded.dismissal_at,
    media_key = excluded.media_key,
    media_json = excluded.media_json,
    source_provider = excluded.source_provider,
    source_connection_id = excluded.source_connection_id,
    status = 'pending',
    attempts = 0,
    last_error = '',
    next_retry_at = 0,
    updated_at = excluded.updated_at,
    completed_at = NULL
  WHERE up_next_removal_jobs.dismissal_at != excluded.dismissal_at
`);
const selectJobByIdStmt = db.prepare("SELECT * FROM up_next_removal_jobs WHERE id = ?");
const selectDismissalByIdStmt = db.prepare("SELECT * FROM up_next_dismissals WHERE id = ?");
const markJobCompletedStmt = db.prepare(
  "UPDATE up_next_removal_jobs SET status = 'completed', last_error = ?, updated_at = ?, completed_at = ? WHERE id = ?",
);
const markJobFailedStmt = db.prepare(
  "UPDATE up_next_removal_jobs SET status = 'failed', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?",
);
const markJobCancelledStmt = db.prepare(
  "UPDATE up_next_removal_jobs SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'failed')",
);
const cancelJobsForDismissalStmt = db.prepare(
  "UPDATE up_next_removal_jobs SET status = 'cancelled', last_error = ?, updated_at = ? WHERE dismissal_id = ? AND status IN ('pending', 'failed')",
);

function lockKeyForUpNextItem(itemOrKey) {
  if (typeof itemOrKey === "string") return text(itemOrKey).toLowerCase() || "upnext:unknown";
  if (!itemOrKey || typeof itemOrKey !== "object") return "upnext:unknown";
  const explicit = text(itemOrKey.media_key || itemOrKey.mediaKey);
  if (explicit) return explicit.toLowerCase();
  const ids = itemOrKey.ids || itemOrKey.show_ids || itemOrKey.showIds || {
    imdb: itemOrKey.imdb_id || itemOrKey.show_imdb_id,
    tmdb: itemOrKey.tmdb_id || itemOrKey.show_tmdb_id,
    tvdb: itemOrKey.tvdb_id || itemOrKey.show_tvdb_id,
  };
  const pbKey = text(mediaToPlaybackProgressRecord({ ...itemOrKey, ids }).media_key);
  if (pbKey && !pbKey.endsWith(":title:")) return pbKey.toLowerCase();
  return text(upNextIdentityAliases(itemOrKey)[0]).toLowerCase() || "upnext:unknown";
}

export async function runSerializedForUpNextItem(itemOrKey, fn) {
  const key = lockKeyForUpNextItem(itemOrKey);
  const previous = itemQueues.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current, () => current);
  itemQueues.set(key, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (itemQueues.get(key) === tail) itemQueues.delete(key);
  }
}

function connectionHasRequiredCredentials(conn = {}) {
  const provider = text(conn.provider).toLowerCase();
  if (!text(conn.baseUrl)) return false;
  if (provider === "plex") return Boolean(text(conn.token || conn.serverCredential || conn.credential));
  if (provider === "emby" || provider === "jellyfin") {
    return Boolean(text(conn.apiKey || conn.credential) && text(conn.userId || conn.remoteUserId));
  }
  if (provider === "silo") {
    return Boolean(
      text(conn.apiKey || conn.credential)
      && text(conn.profileId || conn.remoteUserId || conn.userId)
      && conn.writebackConfigured !== false,
    );
  }
  return false;
}

export function enumerateRemovalTargetConnections(config = {}, { sourceProvider = "", sourceConnectionId = "" } = {}) {
  const srcProvider = text(sourceProvider).toLowerCase();
  const srcConnId = text(sourceConnectionId);
  const targets = [];
  for (const conn of listEffectiveServerConnections(config, { includeDisabled: false })) {
    const provider = text(conn?.provider).toLowerCase();
    if (!PROVIDERS.has(provider)) continue;
    if (conn.disabled || conn.status === "disabled") continue;
    if (!connectionHasRequiredCredentials(conn)) continue;
    if (conn.syncRole === "import_only" || conn.syncDirection === "import_only") continue;
    const roleKey = config?.connections?.[conn.connectionId] ? conn.connectionId : provider;
    if (!canReceiveState(config, roleKey, "progress")) continue;
    if (srcConnId) {
      if (text(conn.connectionId) === srcConnId) continue;
    } else if (srcProvider && provider === srcProvider && conn.isPrimary !== false) {
      continue;
    }
    targets.push({ ...conn, provider, connectionId: text(conn.connectionId) });
  }
  return targets;
}

function rowToJob(row) {
  return {
    ...row,
    dismissal_at: Number(row.dismissal_at || 0),
    attempts: Number(row.attempts || 0),
    next_retry_at: Number(row.next_retry_at || 0),
    created_at: Number(row.created_at || 0),
    updated_at: Number(row.updated_at || 0),
    completed_at: row.completed_at != null ? Number(row.completed_at) : null,
    media: parseJson(row.media_json, {}) || {},
  };
}

export function listUpNextRemovalJobs({ status = null, dismissalId = "" } = {}) {
  const clauses = [];
  const params = [];
  if (status) {
    const statuses = (Array.isArray(status) ? status : [status]).map(text).filter(Boolean);
    if (statuses.length) {
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }
  const cleanDismissalId = text(dismissalId);
  if (cleanDismissalId) {
    clauses.push("dismissal_id = ?");
    params.push(cleanDismissalId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return db.prepare(`SELECT * FROM up_next_removal_jobs ${where} ORDER BY created_at ASC, id ASC`).all(...params).map(rowToJob);
}

function normalizeItemForDismissal(item = {}) {
  if (!item || typeof item !== "object") return item;
  const mediaType = text(item.media_type || item.type).toLowerCase();
  const isEpisode = mediaType === "episode" || item.season != null || item.episode != null;
  const mediaKey = text(item.media_key || item.mediaKey)
    || text(mediaToPlaybackProgressRecord(item, item.source || "manual")?.media_key);
  const base = mediaKey && !item.media_key ? { ...item, media_key: mediaKey } : { ...item };
  if (!isEpisode) return base;
  if (!base.media_type) base.media_type = "episode";
  if (!base.type) base.type = "episode";
  const showTitle = text(base.show_title || base.showTitle)
    || text(String(base.title || "").replace(/\s*-\s*S\d{1,3}E\d{1,3}.*$/i, ""));
  if (showTitle && !base.show_title) base.show_title = showTitle;
  if (showTitle && !base.showTitle) base.showTitle = showTitle;
  const hasShowId = Boolean(base.show_imdb_id || base.show_tmdb_id || base.show_tvdb_id);
  if (!hasShowId && base.ids && typeof base.ids === "object") {
    if (base.ids.imdb) base.show_imdb_id = base.ids.imdb;
    if (base.ids.tmdb) base.show_tmdb_id = base.ids.tmdb;
    if (base.ids.tvdb) base.show_tvdb_id = base.ids.tvdb;
  }
  return base;
}

export function guardPlaybackProgressAgainstDismissal(item, { sourceUpdatedAt = 0, hasRealProgress = true, queueAutoSync = false } = {}) {
  const normalized = normalizeItemForDismissal(item);
  // Decision 31: genuine playback of a hidden rewatch episode brings its card back.
  reviveRewatchCardForPlayback(normalized, { sourceUpdatedAt, hasRealProgress, queueAutoSync });
  const evaluation = evaluatePlaybackAgainstDismissal(normalized, { sourceUpdatedAt, hasRealProgress });
  if (!evaluation.dismissed) return { allowed: true, revived: false, reason: "not_dismissed" };
  if (!evaluation.superseded) return { allowed: false, revived: false, reason: evaluation.reason };
  retireSupersededUpNextDismissals(normalized, { sourceUpdatedAt, hasRealProgress, queueAutoSync });
  return { allowed: true, revived: true, reason: "superseded_by_newer_playback" };
}

function enqueueJobsForTargets({ dismissalId, dismissalAt, mediaKey, media, sourceProvider, sourceConnectionId, targets, now }) {
  let enqueued = 0;
  const mediaJson = toJson(media);
  for (const target of targets) {
    const connId = text(target.connectionId);
    const id = `${dismissalId}|${target.provider}|${connId}`;
    const res = upsertJobStmt.run({
      id,
      dismissal_id: dismissalId,
      dismissal_at: dismissalAt,
      media_key: mediaKey,
      media_json: mediaJson,
      source_provider: sourceProvider,
      source_connection_id: sourceConnectionId,
      target_provider: target.provider,
      target_connection_id: connId,
      status: "pending",
      attempts: 0,
      last_error: "",
      next_retry_at: 0,
      created_at: now,
      updated_at: now,
      completed_at: null,
    });
    enqueued += Number(res.changes || 0);
  }
  return enqueued;
}

function normalizeLookupMedia(media = {}, lane = "sync") {
  const type = text(media.type || media.media_type || media.mediaType).toLowerCase() === "episode" ? "episode" : "movie";
  return { ...media, type, media_type: type, lane };
}

function targetLabelForConnection(conn = {}) {
  if ((conn.isLegacy || conn.isPrimary === true) && conn.provider !== "silo") return conn.provider;
  return text(conn.connectionId) || conn.provider;
}

async function dispatchHideToTargetConnection(targetConn, media, config, { lane = "sync", deps = {} } = {}) {
  const provider = targetConn.provider;
  let lookupMedia = normalizeLookupMedia(media, lane);
  if (isOrderProgress(lookupMedia)) {
    // Only the verified item: under this server's own order the numbers, or an item found by them, can be another episode.
    if (!hasEpisodeOrderIdentity(lookupMedia)) return { status: "skipped", details: "episode_order_unresolved" };
    if (provider !== "silo") {
      lookupMedia = await prepareEpisodeOrderTarget(lookupMedia, provider, targetConn, "progress", { config, connectionId: targetConn.connectionId });
      const skip = episodeOrderSkipResult(lookupMedia, provider, targetConn);
      if (skip) return { status: "not_found", details: skip.detail };
      if (!nativeProviderItemIds(lookupMedia, provider, targetConn).length) return { status: "not_found", details: "not_found_on_destination" };
    }
  }
  if (provider === "silo") {
    const res = await deps.clearSiloProgressForConnection(lookupMedia, targetConn, { config, lane });
    if (res?.status === "ok" || res?.status === "fulfilled") return { status: "fulfilled", details: "Removed from Resume" };
    if (res?.status === "not_found") return { status: "not_found", details: "not_found_on_destination" };
    if (res?.status === "skipped") return { status: "skipped", details: res.detail || res.reason || "skipped" };
    throw new Error(res?.detail || res?.reason || "Silo resume removal failed");
  }
  const adapters = {
    plex: {
      find: async () => {
        const found = await deps.findPlexItem(targetConn, lookupMedia);
        return found?.ratingKey ? [String(found.ratingKey)] : [];
      },
      hide: (id) => deps.hidePlexFromContinueWatching(targetConn, id, { lane }),
      label: "Removed from Continue Watching",
    },
    emby: {
      find: async () => [...new Set(((await deps.findEmbyItems(targetConn, lookupMedia)) || []).map((i) => text(i?.Id ?? i?.id)).filter(Boolean))],
      hide: (id) => deps.hideEmbyFromResume(targetConn, id, { lane }),
      label: "Removed from Resume",
    },
    jellyfin: {
      find: async () => [...new Set(((await deps.findJellyfinItems(targetConn, lookupMedia)) || []).map((i) => text(i?.Id ?? i?.id)).filter(Boolean))],
      hide: (id) => deps.clearJellyfinResumePosition(targetConn, id, { lane }),
      label: "Cleared resume position",
    },
  };
  const adapter = adapters[provider];
  if (!adapter) return { status: "skipped", details: "unsupported_provider" };
  let ids = nativeProviderItemIds(lookupMedia, provider, targetConn);
  if (!ids.length) ids = await adapter.find();
  if (!ids.length) return { status: "not_found", details: "not_found_on_destination" };
  for (const itemId of ids) {
    const res = await adapter.hide(itemId);
    if (res?.status === "skipped") return { status: "skipped", details: res.detail || "outside_monitored_libraries" };
    if (res?.status === "not_found") return { status: "not_found", details: "not_found_on_destination" };
  }
  return { status: "fulfilled", details: adapter.label };
}

function rowToDismissalForSupersededCheck(row) {
  return {
    id: row.id,
    dismissed_at: Number(row.dismissed_at || 0),
    source_provider: text(row.source_provider).toLowerCase(),
    event_at: row.event_at != null ? Number(row.event_at) : null,
    window_start_at: row.window_start_at != null ? Number(row.window_start_at) : null,
    prior_source_updated_at: row.prior_source_updated_at != null ? Number(row.prior_source_updated_at) : null,
  };
}

async function processSingleRemovalJob(jobRow, config, { logger = () => {}, lane = "sync", now = Date.now(), deps = DEFAULT_DEPS } = {}) {
  const fresh = selectJobByIdStmt.get(jobRow.id);
  if (!fresh || !["pending", "failed"].includes(fresh.status)) return null;
  if (config?.upNextSync?.enabled === false) return { status: "skipped", details: "up_next_sync_disabled" };

  const target = {
    provider: fresh.target_provider,
    connectionId: fresh.target_connection_id,
    target: fresh.target_connection_id || fresh.target_provider,
  };
  const dismissalRow = selectDismissalByIdStmt.get(fresh.dismissal_id);
  if (!dismissalRow || Number(dismissalRow.dismissed_at || 0) !== Number(fresh.dismissal_at || 0)) {
    markJobCancelledStmt.run("dismissal_missing_or_replaced", now, fresh.id);
    return { ...target, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: "cancelled", details: "dismissal_missing_or_replaced" };
  }

  const media = parseJson(fresh.media_json, {}) || {};
  const progress = await deps.getPlaybackProgressForMedia(media).catch(() => null);
  const progressPos = Number(progress?.position_ms ?? progress?.positionMs ?? 0);
  const progressUpdatedAt = Number(progress?.updated_at ?? progress?.updatedAt ?? 0);
  if (progressPos > 0 && isDismissalSupersededByPlayback(rowToDismissalForSupersededCheck(dismissalRow), { sourceUpdatedAt: progressUpdatedAt, hasRealProgress: true })) {
    retireSupersededUpNextDismissals(media, { sourceUpdatedAt: progressUpdatedAt, hasRealProgress: true, queueAutoSync: false, now });
    return { ...target, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: "cancelled", details: "superseded_by_newer_playback" };
  }

  const eligibleTargets = enumerateRemovalTargetConnections(config, {
    sourceProvider: fresh.source_provider,
    sourceConnectionId: fresh.source_connection_id,
  });
  const targetConn = eligibleTargets.find((c) => c.provider === fresh.target_provider && c.connectionId === fresh.target_connection_id);
  if (!targetConn) {
    const allConns = listEffectiveServerConnections(config, { includeDisabled: true });
    const stillExists = allConns.some((c) => c.provider === fresh.target_provider && text(c.connectionId) === fresh.target_connection_id);
    if (stillExists) {
      return { ...target, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: "skipped", details: "target_temporarily_ineligible" };
    }
    markJobCancelledStmt.run("target_connection_removed", now, fresh.id);
    return { ...target, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: "cancelled", details: "target_connection_removed" };
  }

  const label = targetLabelForConnection(targetConn);
  try {
    const outcome = await dispatchHideToTargetConnection(targetConn, media, config, { lane, deps });
    const errorNote = outcome.status === "fulfilled" ? "" : text(outcome.details);
    markJobCompletedStmt.run(errorNote, now, now, fresh.id);
    return { ...target, target: label, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: outcome.status, details: outcome.details };
  } catch (error) {
    const attempts = Number(fresh.attempts || 0) + 1;
    const backoffMs = Math.min(60 * 60_000, 30_000 * (2 ** Math.min(attempts - 1, 7)));
    const message = text(error?.message || error) || "Removal propagation failed";
    markJobFailedStmt.run(attempts, message, now + backoffMs, now, fresh.id);
    logger("warn", "Continue watching removal propagation failed", {
      jobId: fresh.id,
      provider: fresh.target_provider,
      connectionId: fresh.target_connection_id,
      attempts,
      error: message,
    });
    return { ...target, target: label, jobId: fresh.id, dismissalId: fresh.dismissal_id, status: "failed", details: message };
  }
}

function selectDispatchableJobs({ dismissalId = "", forceRetry = false, now = Date.now() } = {}) {
  const clauses = ["status IN ('pending', 'failed')", "attempts < ?"];
  const params = [MAX_REMOVAL_ATTEMPTS];
  if (!forceRetry) {
    clauses.push("next_retry_at <= ?");
    params.push(now);
  }
  const cleanDismissalId = text(dismissalId);
  if (cleanDismissalId) {
    clauses.push("dismissal_id = ?");
    params.push(cleanDismissalId);
  }
  return db.prepare(`SELECT * FROM up_next_removal_jobs WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`).all(...params);
}

async function dispatchPendingJobs(config, { dismissalId = "", logger = () => {}, lane = "sync", forceRetry = false, now = Date.now(), deps = {}, serialize = true } = {}) {
  if (config?.upNextSync?.enabled === false) {
    return { skipped: true, reason: "up_next_sync_disabled", completed: 0, failed: 0, cancelled: 0, skippedJobs: 0, results: [] };
  }
  const resolvedDeps = { ...DEFAULT_DEPS, ...(deps || {}) };
  const rows = selectDispatchableJobs({ dismissalId, forceRetry, now });
  const results = [];
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let skippedJobs = 0;

  for (const row of rows) {
    const run = () => processSingleRemovalJob(row, config, { logger, lane, now, deps: resolvedDeps });
    const outcome = serialize ? await runSerializedForUpNextItem(row.media_key || parseJson(row.media_json, {}), run) : await run();
    if (!outcome) continue;
    results.push(outcome);
    if (outcome.status === "fulfilled" || outcome.status === "not_found") completed += 1;
    else if (outcome.status === "failed") failed += 1;
    else if (outcome.status === "cancelled") cancelled += 1;
    else if (outcome.status === "skipped") {
      if (outcome.details === "target_temporarily_ineligible" || outcome.details === "up_next_sync_disabled") skippedJobs += 1;
      else completed += 1;
    }
  }
  return { skipped: false, completed, failed, cancelled, skippedJobs, results };
}

export async function processPendingUpNextRemovalJobs(config = {}, options = {}) {
  return dispatchPendingJobs(config, { ...options, serialize: true });
}

export async function applyConfirmedContinueWatchingRemoval({
  media,
  sourceProvider,
  sourceConnectionId = "",
  provider = "",
  connectionId = "",
  providerItemId = "",
  eventAt = null,
  windowStartAt = 0,
  windowEndAt = 0,
  detectedAt = Date.now(),
  priorSourceUpdatedAt = 0,
  config = {},
  logger = () => {},
  dispatchNow = true,
  lane = "sync",
  deps = {},
} = {}) {
  if (!media || typeof media !== "object") return { applied: false, reason: "invalid_media" };
  const resolvedDeps = { ...DEFAULT_DEPS, ...(deps || {}) };
  if (isOrderProgress(media)) {
    // The rail gives the server's own episode numbers.
    media = await resolveOrderProgress({ ...media, source: text(sourceProvider || provider).toLowerCase() || media.source,
      sourceConnectionId: text(sourceConnectionId || connectionId) || media.sourceConnectionId, itemId: providerItemId || media.itemId }, config, logger);
    if (!media) return { applied: false, reason: "episode_order_unresolved" };
  }

  return runSerializedForUpNextItem(media, async () => {
    if (config?.upNextSync?.enabled === false) return { applied: false, reason: "up_next_sync_disabled" };
    const priorUpdatedAt = Math.max(0, Number(priorSourceUpdatedAt || 0) || 0);
    const parsedEventAt = Number(eventAt || 0) > 0 ? Math.trunc(Number(eventAt)) : null;
    const winStart = parsedEventAt ?? Math.max(0, Number(windowStartAt || 0) || 0);
    const winEnd = parsedEventAt ?? Math.max(0, Number(windowEndAt || detectedAt || Date.now()) || 0);
    const detAt = Math.max(0, Number(detectedAt || Date.now()) || Date.now());
    const normProvider = text(sourceProvider || provider).toLowerCase();
    const normConnId = text(sourceConnectionId || connectionId);

    const playstate = await resolvedDeps.getPlaystateForMedia(media).catch(() => null);
    const playstateUpdatedAt = Number(playstate?.updated_at ?? playstate?.updatedAt ?? 0);
    if ((playstate?.state === "watched" || playstate?.state === "unwatched") && playstateUpdatedAt >= priorUpdatedAt) {
      return { applied: false, reason: playstate.state === "watched" ? "canonical_watched" : "canonical_unwatched" };
    }

    const existingEval = evaluatePlaybackAgainstDismissal(media, { sourceUpdatedAt: priorUpdatedAt, hasRealProgress: priorUpdatedAt > 0 });
    if (existingEval.dismissed && !existingEval.superseded) {
      return { applied: false, reason: "already_dismissed", dismissalIds: existingEval.dismissals.map((d) => d.id) };
    }

    const progress = await resolvedDeps.getPlaybackProgressForMedia(media).catch(() => null);
    const progressPos = Number(progress?.position_ms ?? progress?.positionMs ?? 0);
    const progressUpdatedAt = Number(progress?.updated_at ?? progress?.updatedAt ?? 0);
    const newerInInterval = progressPos > 0 && progressUpdatedAt > priorUpdatedAt
      && (parsedEventAt ? progressUpdatedAt > parsedEventAt : progressUpdatedAt >= winStart);
    if (newerInInterval) {
      return { applied: false, reason: "newer_playback_in_interval" };
    }

    const mediaKey = text(media.media_key || media.mediaKey) || lockKeyForUpNextItem(media);
    const targets = enumerateRemovalTargetConnections(config, { sourceProvider: normProvider, sourceConnectionId: normConnId });

    let dismissalId = null;
    let jobsEnqueued = 0;
    db.transaction(() => {
      resolvedDeps.deletePlaybackProgressSync(media);
      dismissalId = recordUpNextDismissal({
        ...media, media_key: mediaKey, dismissal_scope: "item",
        source_provider: normProvider, source_connection_id: normConnId,
        event_at: parsedEventAt, window_start_at: winStart, window_end_at: winEnd,
        detected_at: detAt, prior_source_updated_at: priorUpdatedAt,
      }, { now: detAt, queueAutoSync: false });
      if (!dismissalId) return;
      jobsEnqueued = enqueueJobsForTargets({
        dismissalId, dismissalAt: detAt, mediaKey,
        media: { ...media, media_key: mediaKey },
        sourceProvider: normProvider, sourceConnectionId: normConnId, targets, now: detAt,
      });
    }).immediate();

    if (!dismissalId) return { applied: false, reason: "no_identity_aliases" };
    const dispatch = dispatchNow
      ? await dispatchPendingJobs(config, { dismissalId, logger, lane, forceRetry: true, now: Date.now(), deps: resolvedDeps, serialize: false })
      : null;
    return { applied: true, dismissalId, jobsEnqueued, dispatch };
  });
}

function mergeBodyProviderItems(media = {}, body = {}) {
  const raw = body?.provider_items || body?.providerItems;
  if (!raw || typeof raw !== "object") return media;
  const merged = { ...(media.provider_items || media.providerItems || {}) };
  for (const [key, value] of Object.entries(raw)) {
    const list = (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
    if (!list.length) continue;
    const existing = (Array.isArray(merged[key]) ? merged[key] : (merged[key] ? [merged[key]] : [])).map(text).filter(Boolean);
    merged[key] = [...new Set([...existing, ...list])];
  }
  return { ...media, provider_items: merged, providerItems: merged };
}

const selectCompletedJobsForConnectionStmt = db.prepare(`
  SELECT dismissal_at, completed_at, media_key, media_json
  FROM up_next_removal_jobs
  WHERE status = 'completed'
    AND last_error != 'not_found_on_destination'
    AND ((target_provider = ? AND target_connection_id = ?) OR (source_provider = ? AND source_connection_id = ?))
  ORDER BY COALESCE(completed_at, dismissal_at) DESC
  LIMIT 250
`);

export function wasHiddenOnConnectionAfter(provider = "", connectionId = "", item = {}, sourceUpdatedAt = 0) {
  const cleanProvider = text(provider).toLowerCase();
  const cleanConnId = text(connectionId);
  if (!cleanProvider || !cleanConnId) return false;
  const rows = selectCompletedJobsForConnectionStmt.all(cleanProvider, cleanConnId, cleanProvider, cleanConnId);
  if (!rows.length) return false;
  const playAt = Number(sourceUpdatedAt || 0);
  const itemKey = text(item?.media_key || item?.mediaKey || mediaToPlaybackProgressRecord(item, cleanProvider)?.media_key);
  const itemAliases = new Set(upNextIdentityAliases(item || {}));
  for (const row of rows) {
    const hiddenAt = Math.max(Number(row.dismissal_at || 0), Number(row.completed_at || 0));
    if (playAt > 0 && hiddenAt < playAt) continue;
    if (itemKey && text(row.media_key) === itemKey) return true;
    const jobMedia = parseJson(row.media_json, null);
    if (jobMedia && itemAliases.size && upNextIdentityAliases(jobMedia).some((alias) => itemAliases.has(alias))) {
      return true;
    }
  }
  return false;
}

export async function hideUpNextAcrossAllConnections(
  config = {}, media = {}, body = {},
  { lane = "interactive", dismissalId = "", dismissalAt = 0, logger = () => {}, deps = {} } = {},
) {
  const resolvedDeps = { ...DEFAULT_DEPS, ...(deps || {}) };
  let lookupMedia = mergeBodyProviderItems(media, body);
  if (isOrderProgress(lookupMedia) && !hasEpisodeOrderIdentity(lookupMedia)) {
    // The unwatch before this proved the same episode. If that is no longer possible, each server is left alone.
    lookupMedia = await resolveOrderUpNextAction(lookupMedia, config).catch(() => lookupMedia);
  }
  const targets = enumerateRemovalTargetConnections(config);
  const cleanDismissalId = text(dismissalId);

  let results = [];
  if (cleanDismissalId) {
    const detAt = Number(dismissalAt || 0) > 0 ? Math.trunc(Number(dismissalAt)) : Date.now();
    const mediaKey = text(lookupMedia.media_key || lookupMedia.mediaKey) || lockKeyForUpNextItem(lookupMedia);
    enqueueJobsForTargets({
      dismissalId: cleanDismissalId, dismissalAt: detAt, mediaKey,
      media: { ...lookupMedia, media_key: mediaKey },
      sourceProvider: "plekt", sourceConnectionId: "", targets, now: detAt,
    });
    const dispatch = await processPendingUpNextRemovalJobs(config, {
      dismissalId: cleanDismissalId, logger, lane, forceRetry: true, now: Date.now(), deps: resolvedDeps,
    });
    results = dispatch.results || [];
  } else {
    results = await Promise.all(targets.map(async (targetConn) => {
      const target = targetLabelForConnection(targetConn);
      try {
        const outcome = await dispatchHideToTargetConnection(targetConn, lookupMedia, config, { lane, deps: resolvedDeps });
        return { target, provider: targetConn.provider, connectionId: targetConn.connectionId, ...outcome };
      } catch (error) {
        const message = text(error?.message || error) || "Provider removal failed";
        return { target, provider: targetConn.provider, connectionId: targetConn.connectionId, status: "failed", details: message };
      }
    }));
  }

  return {
    hidden: results.filter((entry) => entry.status === "fulfilled"),
    errors: results.filter((entry) => entry.status === "failed"),
    results,
  };
}
