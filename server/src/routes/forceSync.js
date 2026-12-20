import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendApiError, sendOptions, methodNotAllowed } from "../utils/http.js";
import {
  activeSyncOperation, clearSyncOperation, isAuthoritativeRestoreActive, loadMediaConfig,
  loadRuntimeState, setRuntimeState, appendRuntimeLog, SYNC_OPERATION_FORCE,
} from "../utils/configStore.js";
import { forceSyncStopAction } from "../utils/forceSyncControl.js";
import { getSyncPlanActionsPage, getSyncPlanSummary, confirmSyncPlan } from "../utils/syncPlans.js";
import {
  enqueueBackgroundJob, getBackgroundJob, getBackgroundJobLogs, getLatestBackgroundJob,
  requestBackgroundJobCancellation, workerAvailable, BACKGROUND_JOB_STALE_MS,
} from "../utils/backgroundJobs.js";
import { forceSyncMediaState, normalizeMediaForceSyncRequest } from "../utils/mediaForceSync.js";
import { forceSyncLibraryState, normalizeLibraryForceSyncRequest } from "../utils/libraryForceSync.js";
import {
  appendMediaForceSyncActivity, createMediaForceSyncActivity, finishMediaForceSyncActivity,
  getActiveMediaForceSyncActivity, getMediaForceSyncActivity,
  isMediaForceSyncCancellationRequested, requestMediaForceSyncCancellation,
} from "../utils/mediaForceSyncActivity.js";
import { previewBackfill } from "../utils/migrationBackfill.js";
import { executeServerInitialSync, preflightServerInitialSync, serverInitialSyncModeLabel } from "../utils/serverInitialSync.js";

// Explicit detail-page repair. This is intentionally separate from the
// library-wide /api/force-sync route: the latter is a canonical replay and
// must continue to ignore server-only watches, while this user-requested
// title-scoped action is allowed to import watched state for the selected item.
export async function handleMediaForceSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  try {
    const body = await readJson(req);
    const requested = normalizeMediaForceSyncRequest(body);
    if (isAuthoritativeRestoreActive()) {
      return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; Force Sync is paused until it completes." }, 409);
    }
    const operationId = createMediaForceSyncActivity({
      title: requested.title,
      type: requested.type,
      mode: requested.mode,
      target: requested.target || "all",
      pullFrom: requested.source || "all",
    });
    void (async () => {
      try {
        const result = await forceSyncMediaState(requested, {
          config: await loadMediaConfig(),
          isCancelled: () => isMediaForceSyncCancellationRequested(operationId),
          logger: (message) => {
            appendMediaForceSyncActivity(operationId, message, "info");
            console.log(`[Media Force Sync ${operationId}] ${message}`);
          },
        });
        finishMediaForceSyncActivity(operationId, result);
      } catch (error) {
        console.error("Detail-page Force Sync failed", error);
        finishMediaForceSyncActivity(operationId, null, error.message || "Detail-page Force Sync failed");
      }
    })();
    return sendJson(res, { ok: true, operationId, status: "running", ...requested, title: requested.title }, 202, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error("Detail-page Force Sync failed", error);
    return sendApiError(res, error, { ok: false, error: error.message || "Detail-page Force Sync failed" }, 400);
  }
}

export async function handleMediaForceSyncStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const operationId = String(req.query.id || "").trim();
  if (!operationId) return sendJson(res, { ok: false, error: "id is required" }, 400);
  const activity = getMediaForceSyncActivity(operationId);
  if (!activity) return sendJson(res, { ok: false, error: "Force Sync operation not found" }, 404);
  return sendJson(res, { ok: true, ...activity }, 200, { "Cache-Control": "no-store" });
}

// Settings uses the same push/pull activity surface as the detail page, but
// its operation is library-wide rather than title-scoped.
export async function handleLibraryForceSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  try {
    const body = await readJson(req);
    const requested = normalizeLibraryForceSyncRequest(body);
    if (isAuthoritativeRestoreActive()) {
      return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; Force Sync is paused until it completes." }, 409);
    }
    const operationId = createMediaForceSyncActivity({
      title: requested.title,
      type: requested.type,
      mode: requested.mode,
      target: requested.target || "all",
      pullFrom: requested.source || "all",
    });
    void (async () => {
      try {
        const result = await forceSyncLibraryState(requested, {
          config: await loadMediaConfig(),
          isCancelled: () => isMediaForceSyncCancellationRequested(operationId),
          logger: (message) => {
            appendMediaForceSyncActivity(operationId, message, "info");
            console.log(`[Library Force Sync ${operationId}] ${message}`);
          },
        });
        finishMediaForceSyncActivity(operationId, result);
      } catch (error) {
        console.error("Library Force Sync failed", error);
        finishMediaForceSyncActivity(operationId, null, error.message || "Library Force Sync failed");
      }
    })();
    return sendJson(res, { ok: true, operationId, status: "running", ...requested }, 202, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error("Library Force Sync failed", error);
    return sendApiError(res, error, { ok: false, error: error.message || "Library Force Sync failed" }, 400);
  }
}

export async function handleLibraryForceSyncStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const operationId = String(req.query.id || "").trim();
  if (!operationId) return sendJson(res, { ok: false, error: "id is required" }, 400);
  const activity = getMediaForceSyncActivity(operationId);
  if (!activity) return sendJson(res, { ok: false, error: "Force Sync operation not found" }, 404);
  return sendJson(res, { ok: true, ...activity }, 200, { "Cache-Control": "no-store" });
}

export async function handleForceSyncCancellation(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  let body = {};
  try { body = await readJson(req); } catch { body = {}; }
  const operationId = String(body.id || req.query.id || "").trim();
  if (!operationId) return sendJson(res, { ok: false, error: "id is required" }, 400);

  const result = requestMediaForceSyncCancellation(operationId);
  if (!result.found) return sendJson(res, { ok: false, error: "Force Sync operation not found" }, 404);
  return sendJson(res, { ok: true, ...result }, 200, { "Cache-Control": "no-store" });
}

export async function handleServerInitialSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  try {
    const body = await readJson(req);
    if (isAuthoritativeRestoreActive()) {
      return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; initial sync is paused until it completes." }, 409);
    }
    const config = await loadMediaConfig();
    if (body.preview === true && body.mode === "add_missing") {
      const check = preflightServerInitialSync({ ...body, confirmed: true }, config);
      const preview = await previewBackfill(config, check.connectionId, () => res.destroyed);
      return sendJson(res, preview, 200, { "Cache-Control": "no-store" });
    }
    const preflight = preflightServerInitialSync(body, config);
    const operationId = createMediaForceSyncActivity({
      title: preflight.serverLabel,
      type: "initial_sync",
      mode: preflight.mode,
      target: preflight.connectionId,
    });
    void (async () => {
      try {
        const result = await executeServerInitialSync(
          { connectionId: preflight.connectionId, mode: preflight.mode, revision: body.revision, confirmed: true, operationOwnerId: operationId },
          {
            config: await loadMediaConfig(),
            isCancelled: () => isMediaForceSyncCancellationRequested(operationId),
            logger: (message) => {
              appendMediaForceSyncActivity(operationId, message, "info");
              console.log(`[Server Initial Sync ${operationId}] ${message}`);
            },
          },
        );
        finishMediaForceSyncActivity(operationId, result);
      } catch (error) {
        if (isMediaForceSyncCancellationRequested(operationId) && /cancelled|canceled/i.test(error?.message)) {
          finishMediaForceSyncActivity(operationId, { cancelled: true });
          return;
        }
        console.error("Server Initial Sync failed", error);
        finishMediaForceSyncActivity(operationId, null, error.message || `${serverInitialSyncModeLabel(preflight.mode)} failed`);
      }
    })();
    const { connectionId, mode, serverLabel } = preflight;
    return sendJson(res, { ok: true, operationId, status: "running", connectionId, mode, serverLabel }, 202, { "Cache-Control": "no-store" });
  } catch (error) {
    if (res.destroyed) return;
    console.error("Server Initial Sync request rejected", error);
    return sendApiError(res, error, { ok: false, error: error.message || "Could not start initial server sync." }, Number(error?.status || 400));
  }
}

export async function handleServerInitialSyncStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const operationId = String(req.query?.id || "").trim();
  if (!operationId && String(req.query?.active || "") === "1") { const activity = getActiveMediaForceSyncActivity("initial_sync"); return sendJson(res, { ok: true, active: Boolean(activity), activity: activity || null }, 200, { "Cache-Control": "no-store" }); }
  if (!operationId) return sendJson(res, { ok: false, error: "id is required" }, 400);
  const activity = getMediaForceSyncActivity(operationId);
  if (!activity) return sendJson(res, { ok: false, error: "Initial server sync operation not found" }, 404);
  return sendJson(res, { ok: true, ...activity }, 200, { "Cache-Control": "no-store" });
}

export async function handleServerInitialSyncCancel(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  let body = {};
  try { body = await readJson(req); } catch { body = {}; }
  const operationId = String(body.id || req.query.id || "").trim();
  if (!operationId) return sendJson(res, { ok: false, error: "id is required" }, 400);

  const result = requestMediaForceSyncCancellation(operationId);
  if (!result.found) return sendJson(res, { ok: false, error: "Initial server sync operation not found" }, 404);
  return sendJson(res, { ok: true, ...result }, 200, { "Cache-Control": "no-store" });
}

export async function handleForceSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!["GET", "POST"].includes(req.method)) return methodNotAllowed(res);

  // GET: poll for current status and log lines stored in runtimeState
  if (req.method === "GET") {
    if (!(await requireAdmin(req, res))) return;
    const job = getLatestBackgroundJob("force_sync");
    if (job) {
      const runtime = await loadRuntimeState();
      return sendJson(res, {
        active: ["queued", "running"].includes(job.status),
        log: getBackgroundJobLogs(job.id).map((entry) => entry.message),
        result: job.result || (job.error ? { success: false, error: job.error } : null),
        startedAt: job.startedAt || job.requestedAt,
        jobId: job.id,
        status: job.status,
        workerAvailable: workerAvailable(),
        operation: activeSyncOperation(runtime),
      });
    }
    const runtime = await loadRuntimeState();
    return sendJson(res, {
      active: runtime.forceSyncActive === true,
      log: Array.isArray(runtime.forceSyncLog) ? runtime.forceSyncLog : [],
      result: runtime.forceSyncResult || null,
      startedAt: runtime.forceSyncStartedAt || null,
      jobId: null,
      status: runtime.forceSyncActive === true ? "running" : "idle",
      workerAvailable: workerAvailable(),
      operation: activeSyncOperation(runtime),
    });
  }

  // POST: fire-and-forget â€” return 202 immediately, run in background
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; Force Sync is paused until it completes." }, 409);
  }

  if (!workerAvailable()) return sendJson(res, { ok: false, error: "No background worker is available." }, 503);
  const body = await readJson(req).catch(() => ({}));
  const planId = String(body.planId || "").trim();
  if (planId) {
    const plan = getSyncPlanSummary(planId);
    if (!plan) return sendJson(res, { ok: false, error: "Plan not found." }, 404);
    if (plan.status !== "confirmed") return sendJson(res, { ok: false, error: `Plan is ${plan.status}; confirm it before execution.` }, 409);
  }
  const runtime = await loadRuntimeState();
  const operation = activeSyncOperation(runtime);
  if (operation) {
    const operationLabel = operation.kind === SYNC_OPERATION_FORCE ? "another Force Sync" : `another sync operation (${operation.kind})`;
    return sendJson(res, {
      ok: false,
      error: `${operationLabel} is already active. Stop/reset it before starting Force Sync.`,
      operation,
    }, 409);
  }
  const existingJob = getLatestBackgroundJob("force_sync");
  if (["queued", "running"].includes(existingJob?.status)) {
    return sendJson(res, { ok: false, error: "Another force sync job is already running." }, 409);
  }
  let queuedJob;
  try {
    queuedJob = enqueueBackgroundJob("force_sync", planId ? { planId } : {});
  } catch (error) {
    if (error?.code === "JOB_ACTIVE") return sendJson(res, { ok: false, error: error.message }, 409);
    throw error;
  }
  return sendJson(res, {
    ok: true,
    started: true,
    jobId: queuedJob.id,
    status: queuedJob.status,
    message: "Force Sync queued. Poll GET /api/force-sync for status.",
  }, 202);

}

// Force Sync preview lifecycle. Planning is a read-only background job; the
// durable plan record is intentionally separate from the ordinary force-sync
// job so polling a preview never exposes or mutates the execution lock.
export async function handleForceSyncPlan(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;

  const path = String(req.path || "");
  const match = path.match(/\/force-sync\/plan\/([^/]+)$/);
  const id = decodeURIComponent(match?.[1] || "");

  if (req.method === "GET" && !id && req.query.jobId) {
    const job = getBackgroundJob(String(req.query.jobId));
    if (!job || job.type !== "force_sync_plan") return sendJson(res, { error: "Preview job not found." }, 404);
    return sendJson(res, { status: job.status, result: job.result, error: job.error }, 200, { "Cache-Control": "no-store" });
  }

  if (req.method === "GET" && id) {
    const plan = getSyncPlanSummary(id);
    if (!plan) return sendJson(res, { error: "Plan not found." }, 404);
    const page = getSyncPlanActionsPage(id, {
      page: req.query.page,
      pageSize: req.query.pageSize,
      risk: req.query.risk,
    });
    return sendJson(res, { plan, actions: page }, 200, { "Cache-Control": "no-store" });
  }

  if (req.method === "POST" && id) {
    const result = confirmSyncPlan(id);
    return sendJson(res, result, result.ok ? 200 : 409);
  }

  if (req.method !== "POST" || id) return methodNotAllowed(res);
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; Force Sync planning is paused until it completes." }, 409);
  }
  if (!workerAvailable()) return sendJson(res, { ok: false, error: "No background worker is available." }, 503);
  const body = await readJson(req).catch(() => ({}));
  try {
    const job = enqueueBackgroundJob("force_sync_plan", { scope: body.scope || {} });
    return sendJson(res, { ok: true, jobId: job.id, status: job.status, message: "Force Sync preview queued." }, 202);
  } catch (error) {
    if (error?.code === "JOB_ACTIVE") return sendJson(res, { ok: false, error: error.message }, 409);
    console.error("Force Sync preview enqueue failed", error);
    return sendApiError(res, error, { ok: false, error: "Force Sync preview failed" }, 500);
  }
}



export async function handleStopForceSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const job = getLatestBackgroundJob("force_sync");
  if (job && ["queued", "running"].includes(job.status)) {
    const updated = requestBackgroundJobCancellation(job.id);
    const runtime = await loadRuntimeState();
    const stale = job.status === "running"
      && Number(job.heartbeatAt || 0) > 0
      && Number(job.heartbeatAt) < Date.now() - BACKGROUND_JOB_STALE_MS;
    if (job.status === "running" && !stale && activeSyncOperation(runtime)?.kind === SYNC_OPERATION_FORCE) {
      await setRuntimeState({ forceSyncCancelRequested: true });
    }
    if (stale) {
      const cleared = await clearSyncOperation({
        kind: SYNC_OPERATION_FORCE,
        values: {
          forceSyncActive: false,
          forceSyncCancelRequested: true,
          forceSyncHeartbeat: Date.now(),
          forceSyncResult: { success: true, aborted: true, cancelled: true, reset: true, reason: "Stale Force Sync was stopped by an administrator." },
        },
      });
      const message = cleared.ok
        ? "Stale Force Sync cancelled and its operation lock was cleared."
        : "The stale Force Sync job was marked cancelled; no matching active lock was found.";
      await appendRuntimeLog("forceSyncLog", [`RESET: ${message}`]).catch(() => null);
      return sendJson(res, { ok: true, active: false, reset: true, jobId: job.id, message });
    }
    return sendJson(res, {
      ok: true,
      active: updated?.status === "running",
      reset: false,
      jobId: job.id,
      message: job.status === "queued" ? "Queued force sync cancelled." : "Cancellation request sent to the running force sync.",
    });
  }

  try {
    const runtime = await loadRuntimeState();
    const operation = activeSyncOperation(runtime);
    const action = forceSyncStopAction({
      workerRunning: false,
      runtimeActive: runtime.forceSyncActive === true || operation?.kind === SYNC_OPERATION_FORCE,
      cancelRequested: runtime.forceSyncCancelRequested === true,
    });

    if (action === "cancel") {
      if (operation?.kind === SYNC_OPERATION_FORCE || runtime.forceSyncActive === true) {
        await setRuntimeState({ forceSyncCancelRequested: true });
      }
      return sendJson(res, { ok: true, active: true, reset: false, message: "Cancellation request sent to the running force sync." });
    }

    const reset = action === "reset";
    const message = reset
      ? "Orphaned force-sync lock cleared. Recent-item repair can run now."
      : "No force sync was active. The sync lock is already clear.";

    if (reset) {
      await appendRuntimeLog("forceSyncLog", [`RESET: ${message}`]).catch(() => null);
      await clearSyncOperation({
        kind: SYNC_OPERATION_FORCE,
        values: {
          forceSyncActive: false,
          forceSyncCancelRequested: false,
          forceSyncHeartbeat: Date.now(),
          forceSyncResult: { success: true, aborted: true, reset: true, reason: message },
        },
      });
    }
    return sendJson(res, { ok: true, active: false, reset, message });
  } catch (error) {
    console.error("Force sync stop failed", error);
    return sendJson(res, { ok: false, error: "Force sync stop failed" }, 500);
  }
}
