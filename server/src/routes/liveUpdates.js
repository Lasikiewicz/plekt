import { db, getDataVersion, latestLiveChangeId, liveChangesSince } from "../db.js";
import { requireAdmin, resolveAdminPrincipal } from "../utils/auth.js";
import { methodNotAllowed } from "../utils/http.js";
import {
  activeSyncOperation,
  loadBackgroundSyncProgress,
  loadRuntimeState,
  syncOperationIsFresh,
} from "../utils/configStore.js";
import { getOnboardingState } from "../utils/onboardingStore.js";
import { syncAttentionState } from "../utils/syncAttention.js";
import { trackerWriteAttentionItems } from "../utils/trackerWriteIntents.js";
import { simklObservationAttentionItems } from "../utils/trackers/simklObservations.js";
import { getBackgroundJobLogs, getLatestBackgroundJob } from "../utils/backgroundJobs.js";
import { getActiveMediaForceSyncActivity, getMediaForceSyncActivity } from "../utils/mediaForceSyncActivity.js";
import { getActiveDataDir } from "../utils/userContext.js";
import { forgetWithUserFolder } from "../utils/userFolders.js";

const POLL_MS = 250;
const HEARTBEAT_MS = 15_000;
const STATUS_REFRESH_MS = 1_000;
const selectVersions = db.prepare(`SELECT
  coalesce(max(CASE id WHEN 'history' THEN version END), 1) AS historyVersion,
  coalesce(max(CASE id WHEN 'progress' THEN version END), 1) AS progressVersion,
  coalesce(max(CASE id WHEN 'discover' THEN version END), 1) AS discoverVersion,
  coalesce(max(CASE id WHEN 'up_next' THEN version END), 1) AS upNextVersion,
  total_changes() AS localRevision, data_version AS remoteRevision
  FROM cache_versions CROSS JOIN pragma_data_version`);
const broadcasters = new Map();
forgetWithUserFolder(broadcasters);

function writeEvent(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function onboardingImportIsActive(onboarding) {
  const serverImports = Object.values(onboarding.backgroundImports?.servers || {});
  const imports = [...serverImports, ...Object.values(onboarding.backgroundImports?.trackers || {})];
  return imports.some((entry) => entry?.status === "importing" && entry?.enabled !== false);
}

function labelForSyncOperation(operation) {
  switch (operation?.kind) {
    case "scheduled_sync": return "Scanning";
    case "force_sync": return "Syncing";
    case "rebuild": return "Rebuilding";
    case "full_sync_watchstates":
    case "backup_restore":
    case "restore": return "Restoring";
    default: return operation ? "Working" : "";
  }
}

// Retry-all is a persisted background job rather than an in-process sync
// operation. Include its log-derived progress in the same snapshot that is
// already sent over SSE so Sync Activity can repaint after each completed
// item, including when the job was started in another tab or before a reload.
function retryAllSyncProgress() {
  const job = getLatestBackgroundJob("retry_all_sync_activity");
  if (!job || !["queued", "running"].includes(job.status)) return null;

  let total = 0;
  let completed = 0;
  for (const entry of getBackgroundJobLogs(job.id)) {
    const line = String(entry.message || "");
    const found = /^Found (\d+) failed(?: or skipped)?/.exec(line);
    if (found) total = Number(found[1]) || 0;
    const progress = /^\[(\d+)\/(\d+)\]/.exec(line);
    if (progress) {
      completed = Math.max(completed, Number(progress[1]) || 0);
      total = Number(progress[2]) || total;
    }
  }

  return {
    total,
    completed,
    active: true,
    label: "Retrying failed sync items",
  };
}

function initialSyncOperationDetails(operation) {
  if (operation?.kind !== "force_sync") {
    return { operationTitle: "", operationDetail: "", targetPath: "", targetLabel: "" };
  }
  const activity = (operation.ownerId ? getMediaForceSyncActivity(operation.ownerId) : null)
    || getActiveMediaForceSyncActivity("initial_sync");
  if (activity?.status !== "running" || activity?.meta?.type !== "initial_sync") {
    return { operationTitle: "", operationDetail: "", targetPath: "", targetLabel: "" };
  }
  const serverName = String(activity.meta.title || "").trim() || "media server";
  const titlesByMode = {
    plekt_source_of_truth: `Sending Plekt watch state to ${serverName}`,
    combine: `Combining watch states with ${serverName}`,
    server_source_of_truth: `Importing watch state from ${serverName}`,
  };
  const operationTitle = titlesByMode[activity.meta.mode] || `Initial watch-state sync with ${serverName}`;
  const operationDetail = String(activity.lines?.at?.(-1)?.text || "").trim() || "Initial watch-state sync in progress";
  return {
    operationTitle,
    operationDetail,
    targetPath: "/settings/media-servers",
    targetLabel: "View on Media Servers",
  };
}

// The original progress counter tracks outbound dispatch bursts. Initial
// library imports and the scheduled library scan can be doing real work while
// that counter is empty, so the dashboard needs the broader operation state as
// well. Read the shared stores so split web/worker deployments agree.
async function loadSyncStatus() {
  const [progress, runtime] = await Promise.all([
    loadBackgroundSyncProgress(),
    loadRuntimeState(),
  ]);
  const retryAll = retryAllSyncProgress();
  const total = Number(progress.total) || 0;
  const completed = Number(progress.completed) || 0;
  const dispatchActive = total > 0 && completed < total;
  const operation = syncOperationIsFresh(runtime) ? activeSyncOperation(runtime) : null;
  const onboarding = getOnboardingState();
  const importing = onboardingImportIsActive(onboarding);
  const startupScanActive = runtime.startupScanActive === true;
  const active = retryAll?.active || importing || startupScanActive || Boolean(operation) || dispatchActive;
  const attention = syncAttentionState({ ...runtime, trackerWriteAttention: [...trackerWriteAttentionItems(), ...simklObservationAttentionItems()] }, onboarding);
  const initialSync = initialSyncOperationDetails(operation);
  return {
    total: retryAll ? retryAll.total : total,
    completed: retryAll ? retryAll.completed : completed,
    active,
    label: retryAll?.label || (importing ? "Importing" : startupScanActive ? "Scanning" : labelForSyncOperation(operation) || (dispatchActive ? "Syncing" : "")),
    currentItemLabel: retryAll?.currentItemLabel || String(progress.currentItemLabel || ""),
    operationTitle: initialSync.operationTitle,
    operationDetail: initialSync.operationDetail,
    targetPath: initialSync.targetPath,
    targetLabel: initialSync.targetLabel,
    startupScanActive,
    attentionCount: attention.count,
    attentionStatus: attention.status,
  };
}

function syncEventFields(status) {
  return {
    syncTotal: status.total,
    syncCompleted: status.completed,
    syncActive: status.active,
    syncLabel: status.label,
    syncCurrentItemLabel: status.currentItemLabel,
    syncOperationTitle: String(status.operationTitle || ""),
    syncOperationDetail: String(status.operationDetail || ""),
    syncTargetPath: String(status.targetPath || ""),
    syncTargetLabel: String(status.targetLabel || ""),
    syncStartupScanActive: status.startupScanActive,
    syncAttentionCount: status.attentionCount,
    syncAttentionStatus: status.attentionStatus,
  };
}

function readLiveChangesSince(cursor) {
  const rows = [];
  let nextCursor = Math.max(Number(cursor) || 0, 0);
  // A busy sync can write many rows between two 250ms polls. Drain the journal
  // in bounded chunks so advancing the aggregate version never strands the
  // tail of a batch for a future version bump.
  for (let page = 0; page < 20; page += 1) {
    const batch = liveChangesSince(nextCursor, 10_000);
    if (!batch.length) break;
    rows.push(...batch);
    nextCursor = Number(batch[batch.length - 1].id) || nextCursor;
    if (batch.length < 10_000) break;
  }

  // Multiple canonical tables often describe one logical media mutation (for
  // example watch_history and playstate). The browser only needs the newest
  // signal for each media key; the item endpoint then reads the authoritative
  // current projection once.
  const latestByTarget = new Map();
  // A row naming no item means a whole table was replaced (bulkHistoryWrite.js).
  let everything = false;
  for (const row of rows) {
    const target = row.media_key
      ? `key:${row.media_key}`
      : row.record_id
        ? `record:${row.record_id}`
        : "";
    if (!target) {
      everything = true;
      continue;
    }
    latestByTarget.set(target, {
      changeId: Number(row.id) || 0,
      sourceTable: row.source_table || "",
      changeKind: row.change_kind || "upsert",
      mediaKey: row.media_key || "",
      recordId: row.record_id || "",
      mediaType: row.media_type || "",
      title: row.title || "",
      showTitle: row.show_title || "",
      season: row.season ?? null,
      episode: row.episode ?? null,
      createdAt: Number(row.created_at) || 0,
    });
  }
  return { changes: [...latestByTarget.values()], cursor: nextCursor, everything };
}

// A single SQLite poll per tenant keeps split web/worker deployments in sync.
// Stream cursors and authentication still belong to individual connections.
function startBroadcaster() {
  const subscribers = new Set();
  let pendingSnapshot;
  let cachedStatus;
  let timer;

  async function readSnapshot() {
    const { historyVersion, progressVersion, discoverVersion, upNextVersion, localRevision, remoteRevision } = selectVersions.get();
    const now = Date.now();
    // Active operations can also update file-backed activity lines between
    // database writes. Idle streams need a periodic refresh for time-based expiry.
    if (!cachedStatus || cachedStatus.status.active || cachedStatus.localRevision !== localRevision || cachedStatus.remoteRevision !== remoteRevision || now >= cachedStatus.refreshAt) {
      const status = await loadSyncStatus();
      const fields = syncEventFields(status);
      cachedStatus = { status, fields, syncKey: JSON.stringify(fields), localRevision, remoteRevision, refreshAt: now + STATUS_REFRESH_MS };
    }
    const version = getDataVersion({ observedVersion: historyVersion }) + progressVersion;
    return { version, discoverVersion, upNextVersion, ...cachedStatus };
  }

  function snapshot() {
    pendingSnapshot ??= readSnapshot().finally(() => { pendingSnapshot = null; });
    return pendingSnapshot;
  }

  async function poll() {
    try {
      const state = await snapshot();
      const journalByCursor = new Map();
      function changesSince(cursor) {
        if (!journalByCursor.has(cursor)) journalByCursor.set(cursor, readLiveChangesSince(cursor));
        return journalByCursor.get(cursor);
      }
      for (const publish of subscribers) {
        try { publish(state, changesSince); } catch { /* a disconnected stream must not interrupt other tabs */ }
      }
    } catch { /* retry the shared read on the next tick */ }
  }

  return {
    snapshot,
    subscribe(publish) {
      subscribers.add(publish);
      if (!timer) {
        timer = setInterval(() => { if (!pendingSnapshot) void poll(); }, POLL_MS);
        timer.unref?.();
      }
    },
    unsubscribe(publish) {
      subscribers.delete(publish);
      if (subscribers.size) return false;
      clearInterval(timer);
      timer = null;
      return true;
    },
  };
}

export async function handleLiveUpdates(req, res) {
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const tenant = getActiveDataDir();
  if (!broadcasters.has(tenant)) broadcasters.set(tenant, startBroadcaster());
  const broadcaster = broadcasters.get(tenant);

  function remove() {
    if (broadcaster.unsubscribe(publish) && broadcasters.get(tenant) === broadcaster) broadcasters.delete(tenant);
  }
  function closeStream() {
    remove();
    if (!res.writableEnded && !res.destroyed) res.end();
  }

  // Keep a newly joining stream registered while it waits on a shared
  // snapshot so the last existing tab cannot retire its broadcaster.
  broadcaster.subscribe(publish);
  req.once("close", remove);
  res.once("close", remove);
  let ready = false;
  let lastState;
  let lastChangeId;
  let lastWriteAt;

  function publish(state, changesSince) {
    if (res.writableEnded || res.destroyed) return remove();
    if (!ready) return;
    if (!resolveAdminPrincipal(req)) return closeStream();
    if (res.writableNeedDrain) return;

    const { version, discoverVersion, upNextVersion, status, fields } = state;
    const syncChanged = state.syncKey !== lastState.syncKey;
    let payload;
    if (version !== lastState.version) {
      const liveChanges = changesSince(lastChangeId);
      lastChangeId = liveChanges.cursor;
      // The client uses the current sync-busy flag before refreshing history.
      payload = { type: "history-version", version, discoverVersion, upNextVersion, changes: liveChanges.changes, everything: liveChanges.everything, ...fields };
    } else if (discoverVersion !== lastState.discoverVersion) {
      payload = { type: "discover-version", discoverVersion, ...fields };
    } else if (upNextVersion !== lastState.upNextVersion) {
      payload = { type: "up-next-version", upNextVersion, ...fields };
    } else if (syncChanged) {
      payload = { type: "sync-progress", total: status.total, completed: status.completed, active: status.active, label: status.label, ...fields };
    }
    // Discover events do not carry the Up Next version. Leave it outstanding
    // for the next poll when both change together without a history event.
    lastState = payload?.type === "discover-version" ? { ...state, upNextVersion: lastState.upNextVersion } : state;

    if (payload) {
      writeEvent(res, payload);
      lastWriteAt = Date.now();
    } else if (Date.now() - lastWriteAt >= HEARTBEAT_MS) {
      res.write(": heartbeat\n\n");
      lastWriteAt = Date.now();
    }
  }

  try {
    lastChangeId = latestLiveChangeId();
    lastState = await broadcaster.snapshot();
    if (res.writableEnded || res.destroyed) return remove();
    if (!(await requireAdmin(req, res))) return remove();
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    const { version, discoverVersion, upNextVersion, fields } = lastState;
    writeEvent(res, { type: "ready", version, discoverVersion, upNextVersion, ...fields });
    lastWriteAt = Date.now();
    ready = true;
  } catch (error) {
    remove();
    throw error;
  }
}
