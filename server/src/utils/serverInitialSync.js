// Post-connect initial watch-state synchronization when adding a new media server.
// Reuses Force Sync planning, series resolution, canonical replay, and backup
// primitives so all four modes ("skip", "plekt_source_of_truth", "combine",
// "server_source_of_truth") respect monitored libraries, loop suppression, and
// fail-closed safety guarantees.
import { runBackfill } from "./migrationBackfill.js";
import crypto from "node:crypto";
import {
  claimSyncOperation,
  isAuthoritativeRestoreActive,
  loadMediaConfig,
  releaseSyncOperation,
  SYNC_OPERATION_FORCE,
  touchSyncOperation,
} from "./configStore.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { runWithConcurrency } from "./concurrency.js";
import {
  getCachedHistory,
  insertWatchRecord,
  invalidateHistoryDerivedCaches,
  listPlaybackProgressRowsForReplay,
  mediaKeyFor,
  mediaToWatchRecord,
  progressRowToMedia,
  supersedeUnwatchedTransitionsForRecordSync,
  upsertPlaystateForMedia,
  watchRowToMedia,
} from "./dataRepo.js";
import { executeForceSyncPlan } from "./forceSyncExecutor.js";
import { existingWatch, isStateOf, itemKeyFor, plannedItemStateSync, resolveWithPlekt, savedItemStateSync, withSavedStateTitles } from "./plannedItemState.js";
import { cleanId, hasIds, idsOf, serverGroups } from "./titleResolver.js";
import { createHeldLog } from "./initialSyncHeldLog.js";
import { fileIndex, sharedEpisodeHeldUnwatched, withEveryScannedEpisode } from "./sharedEpisodeFiles.js";
import {
  buildForceSyncPlan,
  collectServerWatchedItems,
  SYNC_SERVERS,
} from "./forceSyncPlanner.js";
import { OTHER_ORDER_REASON, isOtherOrderEpisode } from "./episodeOrder.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { routeImplausibleDatesToReview } from "./forceSyncDateReview.js";
import { listCanonicalWatchedItems, plannerMediaToSyncMedia, withLibrarySeriesIds } from "./libraryForceSync.js";
import { LEFT_OUT_TITLE_DETAIL } from "./leftOutTitles.js";
import { createLoopStore } from "./loopStore.js";
import { earliestTrackerWatchedAt, loadTrackerWatchedDateIndex } from "./mediaForceSync.js";
import { syncCanonicalPlaystate, syncMediaProgress } from "./syncOrchestrator.js";
import { isRestoredOnly } from "./lostWatchHolds.js";
import { confirmSyncPlan, createSyncPlanRecord } from "./syncPlans.js";
import { canReceiveState } from "./syncRoles.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";

export const SERVER_INITIAL_SYNC_MODES = Object.freeze([
  "add_missing",
  "plekt_source_of_truth",
  "combine",
  "server_source_of_truth",
]);

const CONCURRENCY = 6;
const PAGE_SIZE = 100;

function clean(value) {
  return String(value ?? "").trim();
}

function makeError(message, status = 400, code = "SERVER_INITIAL_SYNC_INVALID") {
  return Object.assign(new Error(message), { status, code });
}

export function serverInitialSyncModeLabel(mode = "") {
  switch (mode) {
    case "add_missing": return "Send watched to servers";
    case "plekt_source_of_truth": return "Set Plekt as Source of Truth";
    case "combine": return "Combine Watched States";
    case "server_source_of_truth": return "Set Connected Server as Source of Truth";
    default: return "Initial Server Sync";
  }
}

export function normalizeServerInitialSyncRequest(input = {}) {
  const connectionId = clean(input.connectionId || input.connection_id);
  const mode = clean(input.mode || input.action).toLowerCase();
  const confirmed = input.confirmed === true;
  if (!connectionId) throw makeError("connectionId is required.", 400, "CONNECTION_ID_REQUIRED");
  if (!SERVER_INITIAL_SYNC_MODES.includes(mode)) {
    throw makeError(
      `mode must be one of: ${SERVER_INITIAL_SYNC_MODES.join(", ")}.`,
      400,
      "INVALID_INITIAL_SYNC_MODE",
    );
  }
  if (!confirmed) {
    throw makeError(
      "Explicit confirmation is required before running an initial server sync.",
      400,
      "CONFIRMATION_REQUIRED",
    );
  }
  return { connectionId, mode, confirmed };
}

export function preflightServerInitialSync(input, config = {}) {
  const { connectionId, mode } = normalizeServerInitialSyncRequest(input);
  const connections = listEffectiveServerConnections(config);
  const conn = connections.find((entry) => entry.connectionId === connectionId);
  if (!conn || !SYNC_SERVERS.includes(conn.provider)) {
    throw makeError("Connected media server was not found.", 404, "CONNECTION_NOT_FOUND");
  }
  if (conn.disabled) {
    throw makeError("Cannot run initial sync on a disabled media server.", 400, "SERVER_DISABLED");
  }
  const selection = getProviderLibrarySelection(config, connectionId);
  if (!selection.hasSelectedLibraries) {
    throw makeError(
      "Select at least one monitored library for this server before running an initial watch-state sync.",
      400,
      "NO_MONITORED_LIBRARIES",
    );
  }

  const serverLabel = conn.serverName || (conn.provider.charAt(0).toUpperCase() + conn.provider.slice(1));
  const roleKey = config?.connections?.[connectionId] ? connectionId : conn.provider;
  const canReceiveWatched = canReceiveState(config, roleKey, "watched");
  const canReceiveUnwatched = canReceiveState(config, roleKey, "unwatched");
  const canReceiveProgress = canReceiveState(config, roleKey, "progress");
  const siloBlockedWriteback = conn.provider === "silo" && !conn.writebackConfigured;

  if (mode === "add_missing" || mode === "plekt_source_of_truth" || mode === "combine") {
    if (siloBlockedWriteback) {
      throw makeError(
        `Cannot push Plekt watch states to ${serverLabel} until Outbound Writeback is configured on this Silo connection.`,
        400,
        "SILO_WRITEBACK_REQUIRED",
      );
    }
    if (!canReceiveWatched && !(mode === "plekt_source_of_truth" && canReceiveUnwatched)) {
      throw makeError(
        `${serverLabel}'s sync role does not allow receiving watch states from Plekt. Set its Sync role to Two-way or Plekt writes to this server only first.`,
        400,
        "SYNC_ROLE_READ_ONLY",
      );
    }
  }

  return {
    conn,
    provider: conn.provider,
    connectionId,
    serverLabel,
    mode,
    canReceiveWatched,
    canReceiveUnwatched,
    canReceiveProgress,
  };
}

function settledTelemetry(label, media, detail) {
  return [
    `Origin: ${media.source || "force_sync"}`,
    `Action: ${label}`,
    `Media: ${media.title || "unknown"}`,
    "Loop-check: Passed",
    "Dispatch status: settled",
    `Details: ${detail}`,
  ].join("\n");
}

function rowToComparableMedia(row = {}, source = "manual") {
  const media = watchRowToMedia(row, source);
  return {
    title: media.title,
    type: media.type,
    season: media.season,
    episode: media.episode,
    episode_title: row.episode_title || undefined,
    ids: idsOf(media),
    watched_at: media.watched_at || new Date().toISOString(),
    source,
    isValid: Boolean(clean(media.title) && ["movie", "episode"].includes(media.type)),
  };
}

// The server's items and everything Plekt holds, resolved together before any
// decision. `plektItems` are the rows and media the run will ask about.
function buildRemoteIndex(remoteItems = [], plektItems = []) {
  return resolveWithPlekt({ servers: remoteItems, plekt: plektItems });
}

// Nothing is changed for a Plekt item that is, or may be, on the server.
// `action` says what was not done, for the held line.
function presentOrUnclear(media, index, held, action) {
  const { title, unclear, candidates } = index.of(media);
  if (unclear || !title) { held.unclear("plekt", media, action, candidates); return true; }
  if (title.servers.length) return true;
  // Only the server's own unclear entries say it may hold this title.
  const doubts = index.blockers(title).filter((entry) => !entry.plekt);
  if (!doubts.length) return false;
  held.blocked("plekt", media, action, title, doubts);
  return true;
}

// A watched item on the server that could be either of two titles is not
// imported. Neither is one known by name only while an entry of Plekt's could be it.
function unclearOnServer(media, item, index, held, serverLabel) {
  const { title, unclear, candidates } = index.of(item);
  const action = `on ${serverLabel} was not imported`;
  if (unclear) { held.unclear("server", media, action, candidates); return true; }
  const doubts = title && !hasIds(media.ids) ? index.blockers(title).filter((entry) => entry.plekt) : [];
  if (!doubts.length) return false;
  held.blocked("server", media, action, title, doubts);
  return true;
}

// Imports one server watch unless Plekt already has this title watched.
async function importServerWatch({ media, item, index, label, detail, config, deps }) {
  const { title } = index.of(item);
  const sharedIdOnly = Boolean(title?.namesake);
  const playstate = !sharedIdOnly && deps.getPlaystateForMedia
    ? await deps.getPlaystateForMedia(media).catch(() => null)
    : savedItemStateSync(media, mediaKeyFor(media), { sharedIdOnly });
  if (playstate?.state === "watched" && isStateOf(playstate, media, mediaKeyFor(media))) return false;
  const existing = await existingWatch(media, title, { sharedIdOnly, find: deps.findWatchedByAnyMediaKey });
  if (!existing) {
    const inserted = await (deps.insertWatchRecord || insertWatchRecord)({
      ...media,
      sync_action: "watched",
      sync_dispatch_telemetry: settledTelemetry(label, media, detail),
    }, { skipInvalidate: true, watchlistConfig: config });
    supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
  }
  // With a namesake the state is written under this title's own key, never another's.
  await (deps.upsertPlaystateForMedia || upsertPlaystateForMedia)(media, "watched", media.watched_at,
    { skipInvalidate: true, ...(sharedIdOnly ? { mediaKey: mediaKeyFor(media) } : {}) });
  return true;
}

async function listAllCanonicalWatchedRows(isCancelled = () => false) {
  const items = await listCanonicalWatchedItems(() => {}, isCancelled);
  return items.map((item) => ({
    title: item.title,
    media_type: item.type,
    season: item.season,
    episode: item.episode,
    episode_title: item.episodeTitle,
    imdb_id: item.imdb,
    tmdb_id: item.tmdb,
    tvdb_id: item.tvdb,
    watched_at: item.timestamp?.toISOString() || null,
  }));
}

// The preview planner groups history by media key. Resolve each historical
// alias against the current playstate first, so an older watch cannot override
// a later explicit unwatch recorded under another key.
async function initialPlanHistory(historyRows, collected, isCancelled, deps, held, serverLabel) {
  const resolve = deps.getPlaystateForMedia || plannedItemStateSync;
  const remote = Object.values(collected?.itemsByConnection || collected?.itemsByServer || {}).flat();
  const index = buildRemoteIndex(remote, withSavedStateTitles(historyRows));
  const groups = serverGroups(index, remote);
  const rows = [];
  for (const row of historyRows) {
    if (await isCancelled()) break;
    const media = watchRowToMedia(row, "manual");
    const key = String(row.media_key || "");
    const found = await resolve(media, key, { sharedIdOnly: Boolean(index.of(row).title?.namesake) });
    const state = isStateOf(found, media, key) ? found : null;
    rows.push(state?.state === "watched" || state?.state === "unwatched"
      ? { ...row, sync_action: state.state }
      : row);
  }
  // A current unwatch can exist without any history row. Include one plan-only
  // row for a matching watched server item so the chosen authority applies.
  const existingKeys = new Set(rows.map((row) => itemKeyFor(row.media_key, { title: row.title, type: row.media_type })));
  let sequence = 0;
  for (const group of groups) {
    if (await isCancelled()) break;
    const media = {
      title: group.title, type: group.type, season: group.season, episode: group.episode,
      ids: { imdb: group.imdb || undefined, tmdb: group.tmdb || undefined, tvdb: group.tvdb || undefined },
    };
    const key = mediaKeyFor(media);
    const itemKey = itemKeyFor(key, media);
    if (!key || group.unclear || existingKeys.has(itemKey)) continue;
    const found = await resolve(media, key, { sharedIdOnly: group.resolved.namesake });
    const state = isStateOf(found, media, key) ? found : null;
    if (state?.state !== "unwatched") continue;
    rows.push({ ...mediaToWatchRecord({ ...media, watched_at: state.watched_at || new Date().toISOString() }, "manual"),
      id: `initial-playstate-${++sequence}`, media_key: key, sync_action: "unwatched" });
    existingKeys.add(itemKey);
  }
  return rows;
}

async function listAllCanonicalProgressMedia(isCancelled = () => false) {
  const items = [];
  let offset = 0;
  while (!(await isCancelled())) {
    const rows = await listPlaybackProgressRowsForReplay({ limit: PAGE_SIZE, offset });
    items.push(...rows.map((r) => progressRowToMedia(r, "manual")).filter((m) => m.isValid && ["movie", "episode"].includes(m.type)));
    if (rows.length < PAGE_SIZE) break;
    offset += rows.length;
  }
  return items;
}

async function scanSingleConnectionItems({ config, connectionId, provider, logger, isCancelled, deps }) {
  const collectFn = deps.collectServerWatchedItems || collectServerWatchedItems;
  const collected = await collectFn(config, {
    scope: { connectionIds: [connectionId] },
    logger,
    isCancelled,
    includeTimestamps: true,
  });
  if (Array.isArray(collected?.scopeErrors) && collected.scopeErrors.length) {
    const firstErr = collected.scopeErrors[0]?.error || "Could not scan the connected server.";
    throw new Error(`Server scan failed; no changes were made. (${firstErr})`);
  }
  const rawList = (
    collected?.itemsByConnection?.[connectionId]
    || collected?.itemsByServer?.[provider]
    || []
  );
  const resolveSeries = deps.withLibrarySeriesIds || withLibrarySeriesIds;
  const listed = (await resolveSeries(rawList, config)).map((item) => ({ ...item, ...Object.fromEntries(["imdb", "tmdb", "tvdb"].map((kind) => [kind, cleanId(kind, item[kind]) || null])) }));
  const tooLong = [];
  const resolved = withEveryScannedEpisode(listed, (item, reason) => tooLong.push([item, reason]));
  const trackerIndex = await (deps.loadTrackerWatchedDateIndex || loadTrackerWatchedDateIndex)(logger).catch(() => null);
  const mediaItems = [];
  const serverItems = new Map();
  for (const item of resolved) {
    const media = plannerMediaToSyncMedia(item, Date.now(), provider);
    if (!media || !media.isValid) continue;
    if (isOtherOrderEpisode(media)) { logger(`Skipping "${media.title}": ${OTHER_ORDER_REASON}`); continue; }
    if (media.needsDateReview) {
      routeImplausibleDatesToReview([media], { logger, enqueue: deps.enqueueManualWatchReview || undefined });
      continue;
    }
    if (trackerIndex) {
      const earlier = earliestTrackerWatchedAt(trackerIndex, media);
      if (earlier != null && earlier < Date.parse(media.watched_at)) {
        media.watched_at = new Date(earlier).toISOString();
      }
    }
    mediaItems.push(media);
    serverItems.set(media, item);
  }
  return { collected, rawItems: resolved, mediaItems, serverItems, tooLong, unidentified: collected?.unidentified || [] };
}

async function pushResumeProgressToConnection({ config, connectionId, loopStore, logger, isCancelled, deps }) {
  const items = await (deps.listAllCanonicalProgressMedia || listAllCanonicalProgressMedia)(isCancelled);
  let sent = 0;
  let errors = 0;
  // Shared across the run, so Silo's catalog is not looked up again for every title.
  const catalogCache = new Map();
  await runWithConcurrency(items, async (media) => {
    if (await isCancelled() || isAuthoritativeRestoreActive()) return;
    try {
      const summary = await (deps.syncMediaProgress || syncMediaProgress)(
        { ...media, syncTargets: [connectionId] },
        config,
        loopStore,
        { catalogCache },
      );
      if (summary?.status === "success" || summary?.status === "partial") sent += 1;
    } catch (error) {
      errors += 1;
      logger(`Resume sync error (${media.title}): ${error.message}`);
    }
  }, CONCURRENCY);
  return { total: items.length, sent, errors };
}

async function runPlektSourceOfTruth({ preflight, config, logger, isCancelled, deps }) {
  const { connectionId, serverLabel, canReceiveProgress } = preflight;
  const label = serverInitialSyncModeLabel("plekt_source_of_truth");
  logger(`${label}: scanning ${serverLabel} and planning canonical Plekt state...`);

  const collected = await (deps.collectServerWatchedItems || collectServerWatchedItems)(config, {
    scope: { connectionIds: [connectionId] },
    logger,
    isCancelled,
    includeTimestamps: true,
  });
  if (Array.isArray(collected?.scopeErrors) && collected.scopeErrors.length) {
    throw new Error(collected.scopeErrors[0]?.error || `Failed to scan ${serverLabel}.`);
  }
  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };

  const held = createHeldLog(serverLabel, logger);
  const historyRows = await initialPlanHistory(await (deps.getCachedHistory || getCachedHistory)(), collected, isCancelled, deps, held, serverLabel);
  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };
  const plan = (deps.buildForceSyncPlan || buildForceSyncPlan)({
    ...collected,
    historyRows,
    identityRows: withSavedStateTitles(historyRows),
    scope: { connectionIds: [connectionId] },
    config,
    neverSend: isRestoredOnly,
  });
  held.planSkips(plan.skipped);
  (collected.unidentified || []).forEach((item) => held.noSeriesIds(item));
  const record = (deps.createSyncPlanRecord || createSyncPlanRecord)(plan);
  const confirmed = (deps.confirmSyncPlan || confirmSyncPlan)(record.id);
  if (!confirmed?.ok) throw new Error(confirmed?.error || "Could not confirm initial sync plan.");

  logger(`${label}: ${record.summary?.totalActions ?? 0} action(s) planned (${record.summary?.additive ?? 0} watched, ${record.summary?.destructive ?? 0} unwatched).`);
  const execResult = await (deps.executeForceSyncPlan || executeForceSyncPlan)(record.id, config, logger, {
    shouldCancel: isCancelled,
  });
  if (execResult?.cancelled) return { ok: false, cancelled: true, error: "Initial sync cancelled." };
  if (execResult?.success === false) throw new Error(execResult.error || "Force Sync execution failed.");

  let progressResult = { total: 0, sent: 0, errors: 0 };
  if (canReceiveProgress && !(await isCancelled())) {
    logger(`${label}: pushing Plekt resume positions to ${serverLabel}...`);
    progressResult = await pushResumeProgressToConnection({
      config, connectionId, loopStore: createLoopStore(), logger, isCancelled, deps,
    });
  }

  return {
    ok: true,
    mode: "plekt_source_of_truth",
    connectionId,
    serverName: serverLabel,
    plannedActions: execResult?.plannedActions ?? 0,
    completedActions: execResult?.completedActions ?? 0,
    failedActions: execResult?.failedActions ?? 0,
    missingActions: execResult?.missingActions ?? 0,
    progressSent: progressResult.sent,
    snapshot: execResult?.snapshot?.name || null,
    // The executor has already logged what it left out because Plekt's answer changed.
    held: held.count + (execResult?.withheld?.length || 0),
  };
}

async function runCombineSync({ preflight, config, logger, isCancelled, deps }) {
  const { connectionId, provider, serverLabel, canReceiveProgress } = preflight;
  const label = serverInitialSyncModeLabel("combine");
  logger(`${label}: scanning watched items from ${serverLabel}...`);

  const { rawItems, mediaItems, serverItems, tooLong, unidentified } = await scanSingleConnectionItems({
    config, connectionId, provider, logger, isCancelled, deps,
  });
  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };

  const historyRows = await (deps.getCachedHistory || getCachedHistory)();
  const remoteIndex = buildRemoteIndex(rawItems, withSavedStateTitles(historyRows));
  let importedToPlekt = 0;
  let alreadyInPlekt = 0;
  const held = createHeldLog(serverLabel, logger);
  unidentified.forEach((item) => held.noSeriesIds(item));
  tooLong.forEach(([item, reason]) => held.fileTooLong(item, reason));
  const heldUnwatched = sharedEpisodeHeldUnwatched(historyRows);

  for (const media of mediaItems) {
    if (await isCancelled() || isAuthoritativeRestoreActive()) break;
    const item = serverItems.get(media);
    if (unclearOnServer(media, item, remoteIndex, held, serverLabel)) continue;
    if (item.sharedFile && heldUnwatched(media)) { held.unwatchedInFile(media); continue; }
    const imported = await importServerWatch({ media, item, index: remoteIndex, label, detail: `Imported from ${serverLabel} during initial combine sync.`, config, deps });
    if (imported) importedToPlekt += 1;
    else alreadyInPlekt += 1;
  }

  logger(`${label}: imported ${importedToPlekt} watched item(s) from ${serverLabel} (${alreadyInPlekt} already in Plekt). Pushing Plekt state back...`);
  const canonicalRows = await (deps.listAllCanonicalWatchedRows || listAllCanonicalWatchedRows)(isCancelled);
  const toPush = [];
  const pushable = canonicalRows.map((row) => rowToComparableMedia(row, "manual")).filter((media) => media.isValid && !isOtherOrderEpisode(media));
  // Resolved again: the import above added to what Plekt holds.
  const pushIndex = buildRemoteIndex(rawItems, [...withSavedStateTitles(await (deps.getCachedHistory || getCachedHistory)()), ...pushable]);
  for (const media of pushable) {
    if (presentOrUnclear(media, pushIndex, held, `was not sent to ${serverLabel}`)) continue;
    toPush.push(pushIndex.of(media).title.namesake ? { ...media, sharedIdOnly: true } : media);
  }

  const loopStore = createLoopStore();
  let pushedToServer = 0;
  let pushErrors = 0;
  await runWithConcurrency(toPush, async (media) => {
    if (await isCancelled() || isAuthoritativeRestoreActive()) return;
    try {
      const summary = await (deps.syncCanonicalPlaystate || syncCanonicalPlaystate)(
        { ...media, syncIntent: "historical", syncTargets: [connectionId] },
        config,
        loopStore,
        "watched",
      );
      if (media.sharedIdOnly && (summary?.results || []).some((entry) => entry.value?.status === "not_found")) held.noMatch(media);
      if (summary?.status === "success" || summary?.status === "partial") pushedToServer += 1;
      else if ((summary?.targetStates || []).some((state) => state.detail === LEFT_OUT_TITLE_DETAIL)) logger(`Left out: "${media.title}" was left out of ${serverLabel} on the Initial sync page.`);
    } catch (error) {
      pushErrors += 1;
      logger(`Combine push error (${media.title}): ${error.message}`);
    }
  }, CONCURRENCY);

  let progressResult = { total: 0, sent: 0, errors: 0 };
  if (canReceiveProgress && !(await isCancelled())) {
    logger(`${label}: pushing Plekt resume positions to ${serverLabel}...`);
    progressResult = await pushResumeProgressToConnection({
      config, connectionId, loopStore, logger, isCancelled, deps,
    });
  }

  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };
  return {
    ok: true,
    mode: "combine",
    connectionId,
    serverName: serverLabel,
    importedToPlekt,
    pushedToServer,
    pushErrors,
    progressSent: progressResult.sent,
    held: held.count,
  };
}

async function runServerSourceOfTruth({ preflight, config, logger, isCancelled, deps }) {
  const { connectionId, provider, serverLabel } = preflight;
  const label = serverInitialSyncModeLabel("server_source_of_truth");
  logger(`${label}: scanning ${serverLabel}...`);

  const { rawItems, mediaItems, serverItems, tooLong, unidentified } = await scanSingleConnectionItems({
    config, connectionId, provider, logger, isCancelled, deps,
  });
  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };

  logger(`${label}: creating pre-run Plekt recovery backup...`);
  const backupFn = deps.createWatchHistoryBackup || createWatchHistoryBackup;
  const verifyFn = deps.verifyWatchBackup || verifyWatchBackup;
  const snapshot = await backupFn({ reason: "pre-server-source-of-truth" });
  verifyFn(snapshot.name);
  logger(`${label}: backup verified (${snapshot.name}). Applying ${serverLabel} watched state to Plekt...`);

  const canonicalRows = await (deps.listAllCanonicalWatchedRows || listAllCanonicalWatchedRows)(isCancelled);
  const canonical = canonicalRows.map((row) => rowToComparableMedia(row, "force_sync")).filter((media) => media.isValid && !isOtherOrderEpisode(media));
  const historyRows = await (deps.getCachedHistory || getCachedHistory)();
  const remoteIndex = buildRemoteIndex(rawItems, [...withSavedStateTitles(historyRows), ...canonical]);
  // Read before the unmarks below: what Plekt held unwatched when the run began.
  const heldUnwatched = sharedEpisodeHeldUnwatched(historyRows);
  // The server may hold these in files whose episodes could not all be listed, so they stay watched.
  const notListed = fileIndex([...unidentified, ...rawItems.filter((item) => item.sharedFile)]);
  const nowIso = new Date().toISOString();
  let unmarkedInPlekt = 0;
  const held = createHeldLog(serverLabel, logger);
  unidentified.forEach((item) => held.noSeriesIds(item));
  tooLong.forEach(([item, reason]) => held.fileTooLong(item, reason));

  for (const media of canonical) {
    if (await isCancelled() || isAuthoritativeRestoreActive()) break;
    if (notListed(media)) continue;
    if (presentOrUnclear(media, remoteIndex, held, `was not marked unwatched in Plekt to match ${serverLabel}`)) continue;
    const unwatchRecord = mediaToWatchRecord({
      ...media,
      source: "force_sync",
      watched_at: nowIso,
      watchProvenance: {
        source: "force_sync",
        ingest_path: "force_sync",
        event: "server_source_of_truth",
        phase: "unwatched",
        confidence: "exact",
        note: `Marked unwatched because ${serverLabel} was selected as Source of Truth on initial setup.`,
      },
    }, "force_sync");
    unwatchRecord.sync_action = "unwatched";
    unwatchRecord.sync_dispatch_telemetry = settledTelemetry(label, media, `Marked unwatched in Plekt (${serverLabel} chosen as Source of Truth).`);
    await (deps.insertWatchRecord || insertWatchRecord)(unwatchRecord, { skipInvalidate: true, watchlistConfig: config });
    await (deps.upsertPlaystateForMedia || upsertPlaystateForMedia)(media, "unwatched", nowIso, { skipInvalidate: true });
    unmarkedInPlekt += 1;
  }

  let markedInPlekt = 0;
  for (const media of mediaItems) {
    if (await isCancelled() || isAuthoritativeRestoreActive()) break;
    const item = serverItems.get(media);
    if (unclearOnServer(media, item, remoteIndex, held, serverLabel)) continue;
    if (item.sharedFile && heldUnwatched(media)) { held.unwatchedInFile(media); continue; }
    if (await importServerWatch({ media, item, index: remoteIndex, label, detail: `Imported from ${serverLabel} as Source of Truth.`, config, deps })) markedInPlekt += 1;
  }

  if (await isCancelled()) return { ok: false, cancelled: true, error: "Initial sync cancelled." };
  logger(`${label}: complete. Marked ${markedInPlekt} watched and ${unmarkedInPlekt} unwatched in Plekt.`);
  return {
    ok: true,
    mode: "server_source_of_truth",
    connectionId,
    serverName: serverLabel,
    markedInPlekt,
    unmarkedInPlekt,
    snapshot: snapshot.name,
    held: held.count,
  };
}

export async function executeServerInitialSync(input, {
  config = null,
  operationOwnerId = "",
  logger = () => {},
  isCancelled = async () => false,
  allowLinked = false,
  onProgress = null,
  deps = {},
} = {}) {
  const resolvedConfig = config || await loadMediaConfig();
  const preflight = preflightServerInitialSync(input, resolvedConfig);
  const ownerId = clean(operationOwnerId) || crypto.randomUUID();
  const startedAt = Date.now();
  const claimFn = deps.claimSyncOperation || claimSyncOperation;
  const releaseFn = deps.releaseSyncOperation || releaseSyncOperation;
  const touchFn = deps.touchSyncOperation || touchSyncOperation;

  const claim = await claimFn({
    kind: SYNC_OPERATION_FORCE,
    ownerId,
    activeField: "forceSyncActive",
    startedAt,
    values: {
      forceSyncRunId: ownerId,
      forceSyncStartedAt: startedAt,
      forceSyncHeartbeat: startedAt,
      forceSyncCancelRequested: false,
    },
  });
  if (!claim?.ok) {
    throw makeError("Another sync operation is currently active. Wait for it to finish before starting an initial server sync.", 409, "SYNC_OPERATION_ACTIVE");
  }

  const heartbeat = setInterval(() => {
    touchFn({ kind: SYNC_OPERATION_FORCE, ownerId, values: { forceSyncHeartbeat: Date.now() } }).catch(() => null);
  }, 30_000);
  heartbeat.unref?.();

  try {
    let result;
    if (preflight.mode === "add_missing") {
      return await runBackfill({ connectionId: preflight.connectionId, revision: input.revision, config: resolvedConfig, logger, isCancelled, allowLinked, onProgress });
    }
    if (preflight.mode === "plekt_source_of_truth") {
      result = await runPlektSourceOfTruth({ preflight, config: resolvedConfig, logger, isCancelled, deps });
    } else if (preflight.mode === "combine") {
      result = await runCombineSync({ preflight, config: resolvedConfig, logger, isCancelled, deps });
    } else {
      result = await runServerSourceOfTruth({ preflight, config: resolvedConfig, logger, isCancelled, deps });
    }
    await (deps.invalidateHistoryDerivedCaches || invalidateHistoryDerivedCaches)("serverInitialSync").catch(() => null);
    return result;
  } finally {
    clearInterval(heartbeat);
    await releaseFn({ kind: SYNC_OPERATION_FORCE, ownerId, values: { forceSyncActive: false, forceSyncRunId: null } }).catch(() => null);
  }
}
