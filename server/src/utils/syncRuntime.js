import { db, parseJson, toJson } from "../db.js";
import { isManagedMovePaused, pausedError } from "./managedProfilePause.js";
import { retainedRestoreFailure } from "./restoreFailureNotice.js";

const RUNTIME_ID = "main";
export const BACKGROUND_SYNC_PROGRESS_STALE_MS = 90_000;
export const BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS = 30 * 60_000;
// Local owners normally remove themselves after the 2s UI settle window. Give
// that timer ample room before a reader repairs a completed owner left behind
// by a crash, otherwise a polling web process could prune it just before the
// owning process reopens the same burst.
const BACKGROUND_SYNC_PROGRESS_COMPLETED_TTL_MS = 10_000;

const selectRuntimeStmt = db.prepare("SELECT data FROM runtime_state WHERE id = ?");
const upsertRuntimeStmt = db.prepare(
  `INSERT INTO runtime_state (id, data, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
);

export const RESTORE_KIND_FULL_SYNC = "full_sync_watchstates";
export const RESTORE_KIND_BACKUP = "backup_restore";
export const SYNC_OPERATION_FORCE = "force_sync";
export const SYNC_OPERATION_REBUILD = "rebuild";
export const SYNC_OPERATION_SCHEDULED = "scheduled_sync";

// A restore owns the canonical watch-state tables and every outbound projection
// until its replay has finished. Keep this classification in the shared runtime
// store so every process (web, worker, and split-role installs) uses the same
// fail-closed gate instead of maintaining separate in-memory flags.
const AUTHORITATIVE_RESTORE_KINDS = new Set([
  RESTORE_KIND_BACKUP,
  RESTORE_KIND_FULL_SYNC,
  "restore",
]);

export function isAuthoritativeRestoreKind(kind) {
  return AUTHORITATIVE_RESTORE_KINDS.has(String(kind || "").trim());
}

function operationMatches(runtime = {}) {
  // The legacy restore flag is itself a safety fence. If an older process
  // left it set while a newer process wrote an unrelated syncOperation, treat
  // the restore as the owner rather than allowing that newer marker to reopen
  // a write race.
  if (runtime.restoreSyncActive === true) {
    return {
      kind: String(runtime.restoreSyncKind || "restore"),
      ownerId: String(runtime.restoreSyncRunId || ""),
      startedAt: Number(runtime.restoreSyncStartedAt || 0),
      heartbeat: Number(runtime.restoreSyncHeartbeat || runtime.restoreSyncStartedAt || 0),
    };
  }

  const stored = runtime.syncOperation && typeof runtime.syncOperation === "object"
    ? runtime.syncOperation
    : null;
  if (stored?.kind && stored.active !== false) {
    return {
      kind: String(stored.kind),
      ownerId: String(stored.ownerId || ""),
      startedAt: Number(stored.startedAt || 0),
      heartbeat: Number(stored.heartbeat || 0),
    };
  }

  // Compatibility for locks written before the shared operation marker was
  // introduced. These fields remain in runtime_state because the UI and the
  // restore recovery path still expose them directly.
  if (runtime.forceSyncActive === true) {
    return {
      kind: SYNC_OPERATION_FORCE,
      ownerId: String(runtime.forceSyncRunId || ""),
      startedAt: Number(runtime.forceSyncStartedAt || 0),
      heartbeat: Number(runtime.forceSyncHeartbeat || runtime.forceSyncStartedAt || 0),
    };
  }
  if (runtime.rebuildActive === true) {
    return {
      kind: SYNC_OPERATION_REBUILD,
      ownerId: String(runtime.rebuildRunId || ""),
      startedAt: Number(runtime.rebuildStartedAt || 0),
      heartbeat: Number(runtime.rebuildHeartbeat || runtime.rebuildStartedAt || 0),
    };
  }
  if (runtime.scheduledSyncActive === true) {
    return {
      kind: SYNC_OPERATION_SCHEDULED,
      ownerId: String(runtime.scheduledSyncRunId || ""),
      startedAt: Number(runtime.scheduledSyncStartedAt || 0),
      heartbeat: Number(runtime.scheduledSyncHeartbeat || runtime.scheduledSyncStartedAt || 0),
    };
  }
  return null;
}

export function activeSyncOperation(runtime = {}) {
  return operationMatches(runtime);
}

// Synchronous by design: hot paths such as webhook admission and outbound
// dispatch must be able to check the cross-process restore fence immediately
// before touching local state or a remote service. Passing a runtime object is
// useful to callers that already loaded it; omitting it reads the authoritative
// SQLite value.
export function activeAuthoritativeRestore(runtime = null) {
  const current = runtime && typeof runtime === "object"
    ? runtime
    : parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
  const operation = operationMatches(current);
  if (operation && isAuthoritativeRestoreKind(operation.kind)) return operation;

  // Compatibility for old rows that only carried the legacy restore fields.
  if (current.restoreSyncActive === true && isAuthoritativeRestoreKind(current.restoreSyncKind || "restore")) {
    return {
      kind: String(current.restoreSyncKind || "restore"),
      ownerId: String(current.restoreSyncRunId || ""),
      startedAt: Number(current.restoreSyncStartedAt || 0),
      heartbeat: Number(current.restoreSyncHeartbeat || runtime.restoreSyncStartedAt || 0),
    };
  }
  return null;
}

export function isAuthoritativeRestoreActive(runtime = null) {
  return Boolean(activeAuthoritativeRestore(runtime));
}

export function syncOperationIsFresh(runtime = {}, now = Date.now(), staleMs = 3 * 60 * 1000) {
  const operation = operationMatches(runtime);
  return Boolean(operation?.heartbeat && operation.heartbeat >= now - staleMs);
}

function sameOperationOwner(active, kind, ownerId) {
  return Boolean(active)
    && active.kind === kind
    && String(active.ownerId || "") !== ""
    && String(ownerId || "") !== ""
    && active.ownerId === String(ownerId);
}

function isBackupRestoreKind(kind) {
  return String(kind || "").trim() === RESTORE_KIND_BACKUP;
}

function valuesForPreemptedOperation(active, now) {
  if (!active) return {};
  if (active.kind === SYNC_OPERATION_FORCE) {
    return {
      forceSyncActive: false,
      forceSyncCancelRequested: true,
      forceSyncHeartbeat: now,
      forceSyncResult: {
        success: false,
        aborted: true,
        cancelled: true,
        preempted: true,
        reason: "Force Sync was preempted by an authoritative restore.",
      },
    };
  }
  if (active.kind === SYNC_OPERATION_SCHEDULED) {
    return {
      scheduledSyncActive: false,
      scheduledSyncCancelRequested: true,
      scheduledSyncHeartbeat: now,
    };
  }
  if (active.kind === RESTORE_KIND_FULL_SYNC || active.kind === "restore") {
    return {
      restoreSyncCancelRequested: true,
      restoreSyncHeartbeat: now,
    };
  }
  if (active.kind === SYNC_OPERATION_REBUILD) {
    return {
      rebuildActive: false,
      rebuildCancelRequested: true,
      rebuildHeartbeat: now,
    };
  }
  return {};
}

// Runtime state is stored in SQLite, so claiming the shared operation marker
// in the same immediate transaction as the legacy active flag gives all web
// and worker processes one compare-and-set boundary. The owner id makes batch
// requests re-entrant while preventing a second operation of the same kind
// from stealing the first one's lock. An authoritative restore is the one
// deliberate exception: it preempts every non-restore operation, fences its
// owner, and marks cancellable background work for shutdown.
export async function claimSyncOperation({ kind, ownerId = "", activeField, startedAt = Date.now(), values = {}, preempt = false } = {}) {
  if (!kind || !activeField) throw new Error("kind and activeField are required to claim a sync operation");
  let result;
  db.transaction(() => {
    // Scheduled sync just skips its turn; anything a person started is told why.
    if (isManagedMovePaused()) {
      if (kind !== SYNC_OPERATION_SCHEDULED) throw pausedError();
      result = { ok: false, active: { kind: "managed-user move" } };
      return;
    }
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const active = operationMatches(current);
    if (active && !sameOperationOwner(active, kind, ownerId)) {
      // A second authoritative restore must still be rejected. A restore may,
      // however, take ownership from scheduled/Force Sync/rebuild, because
      // leaving any of those writers alive would let it race the canonical
      // restore.
      const canPreempt = preempt === true
        && isAuthoritativeRestoreKind(kind)
        && (isBackupRestoreKind(kind) || !isAuthoritativeRestoreKind(active.kind));
      if (!canPreempt) {
        result = { ok: false, active };
        return;
      }
    }
    const now = Date.now();
    const operation = {
      active: true,
      kind: String(kind),
      ownerId: String(ownerId || ""),
      startedAt: Number(startedAt || now),
      heartbeat: now,
    };
    const merged = {
      ...current,
      ...((active && !sameOperationOwner(active, kind, ownerId)) ? valuesForPreemptedOperation(active, now) : {}),
      ...values,
      [activeField]: true,
      syncOperation: operation,
      updatedAt: now,
    };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), now);
    result = {
      ok: true,
      operation,
      ...(active && !sameOperationOwner(active, kind, ownerId) ? { preempted: active } : {}),
    };
  }).immediate();
  return result;
}

export async function touchSyncOperation({ kind, ownerId = "", values = {} } = {}) {
  if (!kind) return false;
  let touched = false;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const active = operationMatches(current);
    if (!sameOperationOwner(active, kind, ownerId)) return;
    const now = Date.now();
    const operation = { ...current.syncOperation, active: true, heartbeat: now };
    const merged = { ...current, ...values, syncOperation: operation, updatedAt: now };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), now);
    touched = true;
  }).immediate();
  return touched;
}

export async function releaseSyncOperation({ kind, ownerId = "", values = {} } = {}) {
  if (!kind) return false;
  let released = false;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const active = operationMatches(current);
    if (active && !sameOperationOwner(active, kind, ownerId)) return;
    const now = Date.now();
    const merged = { ...current, ...values, syncOperation: null, updatedAt: now };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), now);
    released = true;
  }).immediate();
  return released;
}

// Used only by an administrator/recovery path after a heartbeat has gone cold.
// It is deliberately kind-scoped so resetting a stale Force Sync cannot clear
// an unrelated restore or rebuild operation that started in the meantime.
export async function clearSyncOperation({ kind = "", expectedOwnerId, staleBefore, values = {} } = {}) {
  let result = { ok: false, active: null };
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const active = operationMatches(current);
    result = { ok: false, active };
    if (!active || (kind && active.kind !== kind)) return;
    if (expectedOwnerId !== undefined && active.ownerId !== expectedOwnerId) return;
    if (staleBefore !== undefined && active.heartbeat >= staleBefore) return;
    const now = Date.now();
    const merged = { ...current, ...values, ...retainedRestoreFailure(current, active, staleBefore, now), syncOperation: null, updatedAt: now };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), now);
    result = { ok: true, active };
  }).immediate();
  return result;
}

export async function setRuntimeState(values = {}) {
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const merged = { ...current, ...values, updatedAt: Date.now() };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), Date.now());
  }).immediate();
}

// Record a user acknowledgement for a surfaced sync blocker without replacing
// any concurrent progress, heartbeat, or restore fields. Attention items are
// derived from runtime_state, so this small compare-and-set style helper keeps
// a skip click safe when a worker writes its final result at the same time.
export async function recordSyncAttentionSkip(id, details = {}) {
  const key = String(id || "").trim();
  if (!key) return null;
  let result = null;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const existing = current.syncAttentionSkips && typeof current.syncAttentionSkips === "object"
      ? current.syncAttentionSkips
      : {};
    const skippedAt = Date.now();
    const next = {
      ...existing,
      [key]: {
        ...(existing[key] && typeof existing[key] === "object" ? existing[key] : {}),
        ...details,
        skippedAt,
      },
    };
    // Keep acknowledgements bounded. Old run ids must not make runtime_state
    // grow forever on an install that performs many restores.
    const bounded = Object.fromEntries(
      Object.entries(next)
        .sort(([, left], [, right]) => Number(left?.skippedAt || 0) - Number(right?.skippedAt || 0))
        .slice(-200),
    );
    const merged = { ...current, syncAttentionSkips: bounded, updatedAt: skippedAt };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), skippedAt);
    result = bounded[key];
  }).immediate();
  return result;
}

export async function loadRuntimeState() {
  return parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
}

function normalizedBackgroundSyncProgress(value = {}) {
  const progress = value && typeof value === "object" ? value : {};
  return {
    ...progress,
    total: Math.max(0, Number(progress.total) || 0),
    completed: Math.max(0, Number(progress.completed) || 0),
  };
}

function backgroundSyncProgressIsStale(progress, now, staleMs) {
  if (!(progress.total > 0 && progress.completed < progress.total)) return false;
  const heartbeatAt = Number(progress.heartbeatAt || progress.updatedAt || 0);
  return !heartbeatAt || heartbeatAt <= now - staleMs;
}

function normalizedBackgroundSyncProgressOwners(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const owners = {};
  for (const [ownerId, raw] of Object.entries(value)) {
    if (!ownerId || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const total = Math.max(0, Number(raw.total) || 0);
    const completed = Math.max(0, Number(raw.completed) || 0);
    if (!(total > 0)) continue;
    owners[ownerId] = {
      total,
      completed,
      currentItemLabel: String(raw.currentItemLabel || ""),
      startedAt: Math.max(0, Number(raw.startedAt) || Number(raw.updatedAt) || 0),
      heartbeatAt: Math.max(0, Number(raw.heartbeatAt) || Number(raw.updatedAt) || 0),
      expiresAt: Math.max(0, Number(raw.expiresAt) || 0),
      updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
    };
  }
  return owners;
}

function aggregateBackgroundSyncProgress(owners = {}, now = Date.now(), recoveredAt = 0) {
  const values = Object.values(owners);
  const currentOwner = values
    .filter((owner) => owner.completed < owner.total && owner.currentItemLabel)
    .sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0))[0];
  return {
    total: values.reduce((sum, owner) => sum + owner.total, 0),
    completed: values.reduce((sum, owner) => sum + Math.min(owner.completed, owner.total), 0),
    ownerCount: values.length,
    updatedAt: values.reduce((latest, owner) => Math.max(latest, owner.updatedAt), now),
    ...(currentOwner?.currentItemLabel ? { currentItemLabel: currentOwner.currentItemLabel } : {}),
    ...(recoveredAt ? { recoveredAt } : {}),
  };
}

function backgroundSyncOwnerExpired(owner, now, staleMs, maxOwnerMs) {
  if (owner.completed >= owner.total) {
    return (owner.updatedAt || owner.heartbeatAt || 0) <= now - BACKGROUND_SYNC_PROGRESS_COMPLETED_TTL_MS;
  }
  const heartbeatExpired = !(owner.heartbeatAt > now - staleMs);
  const leaseExpiresAt = owner.expiresAt || ((owner.startedAt || 0) + maxOwnerMs);
  return heartbeatExpired || !(leaseExpiresAt > now);
}

function pruneBackgroundSyncOwners(owners, now, staleMs, maxOwnerMs) {
  const active = {};
  let changed = false;
  let recovered = false;
  for (const [ownerId, owner] of Object.entries(owners)) {
    if (backgroundSyncOwnerExpired(owner, now, staleMs, maxOwnerMs)) {
      changed = true;
      if (owner.completed < owner.total) recovered = true;
      continue;
    }
    active[ownerId] = owner;
  }
  return { owners: active, changed, recovered };
}

function writeBackgroundSyncOwners(current, owners, now, { recovered = false } = {}) {
  const progress = aggregateBackgroundSyncProgress(owners, now, recovered ? now : 0);
  const merged = {
    ...current,
    backgroundSyncProgressOwners: owners,
    backgroundSyncProgress: progress,
    updatedAt: now,
  };
  upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), now);
  return progress;
}

function legacyOwnerFromRuntime(runtime, now, staleMs, maxOwnerMs) {
  if (runtime.backgroundSyncProgressOwners && typeof runtime.backgroundSyncProgressOwners === "object") return {};
  const progress = normalizedBackgroundSyncProgress(runtime.backgroundSyncProgress);
  if (!(progress.total > 0 && progress.completed < progress.total)) return {};
  if (backgroundSyncProgressIsStale(progress, now, staleMs)) return {};
  const ownerId = String(progress.ownerId || `legacy:${progress.updatedAt || now}`);
  const startedAt = Number(progress.startedAt || progress.updatedAt || now);
  return {
    [ownerId]: {
      total: progress.total,
      completed: progress.completed,
      currentItemLabel: String(progress.currentItemLabel || ""),
      startedAt,
      heartbeatAt: Number(progress.heartbeatAt || progress.updatedAt || now),
      expiresAt: Number(progress.expiresAt || (startedAt + maxOwnerMs)),
      updatedAt: Number(progress.updatedAt || now),
    },
  };
}

function ownersForRuntime(runtime, now, staleMs, maxOwnerMs) {
  const stored = normalizedBackgroundSyncProgressOwners(runtime.backgroundSyncProgressOwners);
  return Object.keys(stored).length ? stored : legacyOwnerFromRuntime(runtime, now, staleMs, maxOwnerMs);
}

export async function startBackgroundSyncProgressOwner({
  ownerId,
  total,
  completed = 0,
  currentItemLabel = "",
  now = Date.now(),
  maxOwnerMs = BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
} = {}) {
  const key = String(ownerId || "").trim();
  if (!key) throw new Error("ownerId is required");
  let progress;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const existing = ownersForRuntime(current, now, BACKGROUND_SYNC_PROGRESS_STALE_MS, maxOwnerMs);
    const pruned = pruneBackgroundSyncOwners(existing, now, BACKGROUND_SYNC_PROGRESS_STALE_MS, maxOwnerMs);
    const normalizedTotal = Math.max(0, Number(total) || 0);
    pruned.owners[key] = {
      total: normalizedTotal,
      completed: Math.max(0, Number(completed) || 0),
      currentItemLabel: String(currentItemLabel || ""),
      startedAt: now,
      heartbeatAt: now,
      expiresAt: now + Math.max(1, Number(maxOwnerMs) || BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS),
      updatedAt: now,
    };
    progress = writeBackgroundSyncOwners(current, pruned.owners, now, { recovered: pruned.recovered });
  }).immediate();
  return { updated: true, progress };
}

export async function updateBackgroundSyncProgressOwner({
  ownerId,
  total,
  completed,
  currentItemLabel,
  now = Date.now(),
  staleMs = BACKGROUND_SYNC_PROGRESS_STALE_MS,
  maxOwnerMs = BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
} = {}) {
  const key = String(ownerId || "").trim();
  if (!key) return { updated: false, progress: normalizedBackgroundSyncProgress({}) };
  let updated = false;
  let progress;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const existing = ownersForRuntime(current, now, staleMs, maxOwnerMs);
    const pruned = pruneBackgroundSyncOwners(existing, now, staleMs, maxOwnerMs);
    const owner = pruned.owners[key];
    if (owner) {
      pruned.owners[key] = {
        ...owner,
        total: Math.max(0, Number(total) || 0),
        completed: Math.max(0, Number(completed) || 0),
        ...(currentItemLabel !== undefined ? { currentItemLabel: String(currentItemLabel || "") } : {}),
        heartbeatAt: now,
        updatedAt: now,
      };
      updated = true;
    }
    progress = writeBackgroundSyncOwners(current, pruned.owners, now, { recovered: pruned.recovered });
  }).immediate();
  return { updated, progress };
}

export async function releaseBackgroundSyncProgressOwner({
  ownerId,
  now = Date.now(),
  staleMs = BACKGROUND_SYNC_PROGRESS_STALE_MS,
  maxOwnerMs = BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
} = {}) {
  const key = String(ownerId || "").trim();
  if (!key) return { released: false, progress: normalizedBackgroundSyncProgress({}) };
  let released = false;
  let progress;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const existing = ownersForRuntime(current, now, staleMs, maxOwnerMs);
    const pruned = pruneBackgroundSyncOwners(existing, now, staleMs, maxOwnerMs);
    if (pruned.owners[key]) {
      delete pruned.owners[key];
      released = true;
    }
    progress = writeBackgroundSyncOwners(current, pruned.owners, now, { recovered: pruned.recovered });
  }).immediate();
  return { released, progress };
}

// The sidebar progress burst is driven by in-process dispatch promises, while
// its latest counts live in SQLite so split web/worker deployments can see it.
// If the owning process exits mid-burst those promises cannot finish and reset
// the persisted counts. Recover that orphan only after its heartbeat expires;
// the second check inside the transaction avoids clearing a burst another
// process refreshed between the initial read and the write lock.
export async function loadBackgroundSyncProgress({
  now = Date.now(),
  staleMs = BACKGROUND_SYNC_PROGRESS_STALE_MS,
  maxOwnerMs = BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
} = {}) {
  const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
  const hasOwnerState = current.backgroundSyncProgressOwners && typeof current.backgroundSyncProgressOwners === "object";
  if (!hasOwnerState) {
    const legacy = normalizedBackgroundSyncProgress(current.backgroundSyncProgress);
    if (!backgroundSyncProgressIsStale(legacy, now, staleMs)) return legacy;
  }
  const initialOwners = ownersForRuntime(current, now, staleMs, maxOwnerMs);
  const initialPruned = pruneBackgroundSyncOwners(initialOwners, now, staleMs, maxOwnerMs);
  if (hasOwnerState && !initialPruned.changed) {
    return aggregateBackgroundSyncProgress(initialPruned.owners, now);
  }

  let resolved;
  db.transaction(() => {
    const latest = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const latestHasOwnerState = latest.backgroundSyncProgressOwners && typeof latest.backgroundSyncProgressOwners === "object";
    let legacyRecovered = false;
    if (!latestHasOwnerState) {
      const latestLegacy = normalizedBackgroundSyncProgress(latest.backgroundSyncProgress);
      if (!backgroundSyncProgressIsStale(latestLegacy, now, staleMs)) {
        resolved = latestLegacy;
        return;
      }
      legacyRecovered = latestLegacy.total > 0 && latestLegacy.completed < latestLegacy.total;
    }
    const latestOwners = ownersForRuntime(latest, now, staleMs, maxOwnerMs);
    const pruned = pruneBackgroundSyncOwners(latestOwners, now, staleMs, maxOwnerMs);
    if (latestHasOwnerState && !pruned.changed) {
      resolved = aggregateBackgroundSyncProgress(pruned.owners, now);
      return;
    }
    resolved = writeBackgroundSyncOwners(latest, pruned.owners, now, { recovered: legacyRecovered || pruned.recovered });
  }).immediate();
  return resolved;
}

// Explicit dismissal clears a retained failure as well as an orphaned restore guard.
// Cancellation prevents the old owner accepting another batch.
export async function clearRestoreSyncState({ reason = "Restore lock cleared.", expectedKind = "" } = {}) {
  const runtime = await loadRuntimeState();
  const operation = operationMatches(runtime);
  const kind = String(runtime.restoreSyncKind || operation?.kind || "");
  if (expectedKind && kind && kind !== expectedKind) {
    if (runtime.restoreSyncFailureNotice?.kind === expectedKind) await setRuntimeState({ restoreSyncFailureNotice: null, restoreSyncSummary: null });
    return { reset: false, skipped: true, kind, runId: String(runtime.restoreSyncRunId || "") };
  }
  const runId = String(runtime.restoreSyncRunId || "");
  const wasActive = runtime.restoreSyncActive === true
    || Boolean(runId) || Boolean(runtime.restoreSyncFailureNotice)
    || runtime.restoreSyncCancelRequested === true
    || Boolean(operation && (!expectedKind || operation.kind === expectedKind));
  if (!wasActive) return { reset: false, skipped: false, kind, runId };
  const finishedAt = Date.now();
  await setRuntimeState({
    restoreSyncActive: false,
    restoreSyncRunId: "",
    restoreSyncKind: "",
    restoreSyncCancelRequested: true,
    restoreSyncHeartbeat: finishedAt,
    restoreSyncLog: [],
    restoreSyncReportId: "",
    restoreSyncSummary: null,
    restoreSyncFailureNotice: null,
    syncOperation: null,
    restoreSyncResult: {
      success: false,
      cancelled: true,
      reset: true,
      reason,
      finishedAt,
    },
  });
  return { reset: true, skipped: false, kind, runId };
}

// Append items onto an array field in runtime_state.
export async function appendRuntimeLog(field, items = []) {
  const list = Array.isArray(items) ? items : [items];
  if (!list.length) return;
  db.transaction(() => {
    const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const existing = Array.isArray(current[field]) ? current[field] : [];
    const merged = { ...current, [field]: [...existing, ...list], updatedAt: Date.now() };
    upsertRuntimeStmt.run(RUNTIME_ID, toJson(merged), Date.now());
  }).immediate();
}
