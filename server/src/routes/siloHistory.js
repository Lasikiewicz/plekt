// Silo Media Server watch history preview and import routes.
import { randomUUID } from "node:crypto";
import { requireAdmin } from "../utils/auth.js";
import { loadMediaConfig as defaultLoadMediaConfig } from "../utils/configStore.js";
import { getConnectionConfig } from "../utils/connectionConfig.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { getProviderLibrarySelection } from "../utils/librarySelection.js";
import { createPerUserState } from "../utils/perUserState.js";
import { readJson } from "../utils/requestBody.js";
import { setupImportIsPlektOnly } from "../utils/onboardingImportCoordinator.js";
import { withInitialInboundImport } from "../utils/initialSyncStore.js";
import {
  fetchSiloProfileExport as defaultFetchSiloProfileExport,
} from "../utils/siloClient.js";
import { fetchSiloHistoryCatalogItems as defaultFetchSiloCatalogItems } from "../utils/siloSyncClient.js";
import {
  buildSiloPreviewBinding,
  commitSiloHistoryImport as defaultCommitSiloHistoryImport,
  prepareSiloHistoryImport as defaultPrepareSiloHistoryImport,
} from "../utils/siloHistoryImport.js";
import { createWatchHistoryBackup as defaultCreateWatchHistoryBackup } from "../utils/watchHistoryBackups.js";

const previewJobsByUser = createPerUserState(() => new Map());
const PREVIEW_JOB_TTL_MS = 15 * 60 * 1000;
const ELIGIBLE_LIBRARY_TYPES = new Set(["movie", "movies", "show", "shows", "tv", "tvshows", "series", "mixed", ""]);

function cleanString(value) {
  return String(value ?? "").trim();
}

export function clearSiloPreviewJobsForTest() {
  const jobs = previewJobsByUser();
  for (const job of jobs.values()) {
    job.cancelled = true;
    job.abortController?.abort();
  }
  jobs.clear();
}

function resolveActiveSiloConnection(config = {}, connectionId = "") {
  const connId = cleanString(connectionId);
  if (!connId) return null;
  const conn = getConnectionConfig(config, connId);
  if (!conn || conn.provider !== "silo") return null;
  if (conn.disabled || conn.status === "disabled") return null;
  const baseUrl = cleanString(conn.baseUrl);
  const apiKey = cleanString(conn.apiKey || conn.credential);
  if (!baseUrl || !apiKey) return null;
  return {
    ...conn,
    connectionId: cleanString(conn.connectionId || connId),
    baseUrl,
    apiKey,
    profileId: cleanString(conn.profileId || conn.remoteUserId || conn.userId),
    profileName: cleanString(conn.profileName || conn.remoteUsername),
  };
}

function resolveSelectedLibraryIds(config = {}, connectionId = "") {
  const selection = getProviderLibrarySelection(config, connectionId);
  if (!selection || !selection.hasSelectedLibraries) return [];
  const libraries = Array.isArray(selection.selectedLibraries) ? selection.selectedLibraries : [];
  if (libraries.length > 0) {
    return libraries
      .filter((lib) => ELIGIBLE_LIBRARY_TYPES.has(cleanString(lib?.type || lib?.collectionType).toLowerCase()))
      .map((lib) => cleanString(lib?.id))
      .filter(Boolean);
  }
  return Array.isArray(selection.selectedIds) ? selection.selectedIds.map(cleanString).filter(Boolean) : [];
}

function sanitizeSiloError(error) {
  const message = cleanString(error?.message) || "Silo watch history request failed.";
  const code = cleanString(error?.code) || "SILO_HISTORY_ERROR";
  const status = Number(error?.status);
  const retryable = typeof error?.retryable === "boolean"
    ? error.retryable
    : (status === 409 || status === 429 || status >= 500 || !Number.isFinite(status));
  return { message, code, status: Number.isFinite(status) ? status : 502, retryable };
}

function publicPreviewJob(job) {
  const base = {
    jobId: job.id,
    status: job.status,
    phase: job.phase,
    message: job.message,
    progress: job.progress,
    binding: job.binding,
  };
  if (job.status === "complete" || job.status === "imported") {
    return {
      ...base,
      summary: job.summary,
      reviewItems: job.reviewItems,
      collapsedDuplicates: job.collapsedDuplicates,
      imported: job.status === "imported",
    };
  }
  if (job.status === "failed") {
    return {
      ...base,
      error: job.error,
      code: job.errorCode,
      retryable: job.retryable,
    };
  }
  return base;
}

function pruneExpiredJobs(jobs) {
  const cutoff = Date.now() - PREVIEW_JOB_TTL_MS;
  for (const [id, job] of jobs.entries()) {
    if (job.createdAt < cutoff) {
      job.cancelled = true;
      job.abortController?.abort();
      jobs.delete(id);
    }
  }
}

async function runPreviewJob(job, { config, connection, selectedLibraryIds, deps }) {
  try {
    job.phase = "fetching_export";
    job.message = "Fetching watch history export from Silo…";
    job.progress = { completed: 0, total: 3, percent: 15 };

    const sanitizedExport = await deps.fetchSiloProfileExport(connection.baseUrl, connection.apiKey, {
      profileId: connection.profileId,
      signal: job.abortController?.signal || null,
      fetchImpl: deps.fetchImpl || null,
    });
    if (job.cancelled) {
      job.status = "cancelled";
      job.phase = "cancelled";
      return;
    }

    let catalogItems = [];
    if (selectedLibraryIds.length > 0) {
      job.phase = "fetching_catalog";
      job.message = "Resolving selected Silo library items…";
      job.progress = { completed: 1, total: 3, percent: 50 };
      catalogItems = await deps.fetchSiloCatalogItems(connection.baseUrl, connection.apiKey, {
        libraryIds: selectedLibraryIds,
        profileId: connection.profileId,
        history: sanitizedExport.history,
        isCancelled: () => job.cancelled,
        fetchImpl: deps.fetchImpl || null,
      });
    }
    if (job.cancelled) {
      job.status = "cancelled";
      job.phase = "cancelled";
      return;
    }

    job.phase = "preparing";
    job.message = "Matching Silo watch history against Plekt…";
    job.progress = { completed: 2, total: 3, percent: 80 };

    const preview = await deps.prepareSiloHistoryImport(sanitizedExport, {
      connection,
      catalogItems,
      selectedLibraryIds,
      config,
    });
    if (job.cancelled) {
      job.status = "cancelled";
      job.phase = "cancelled";
      return;
    }

    // Store only the stripped export + normalized preview data (never raw unstripped payloads).
    job.sanitizedExport = sanitizedExport;
    job.catalogItems = catalogItems;
    job.summary = preview.summary;
    job.reviewItems = preview.reviewItems;
    job.collapsedDuplicates = preview.collapsedDuplicates;
    job.binding = preview.binding;
    job.status = "complete";
    job.phase = "complete";
    job.progress = { completed: 3, total: 3, percent: 100 };
    job.message = "Preview ready. Review flagged items, then import.";
  } catch (error) {
    if (job.cancelled) {
      job.status = "cancelled";
      job.phase = "cancelled";
      return;
    }
    const info = sanitizeSiloError(error);
    job.status = "failed";
    job.phase = "failed";
    job.error = info.message;
    job.errorCode = info.code;
    job.retryable = info.retryable;
    job.message = info.message;
  }
}

function defaultDeps(overrides = {}) {
  return {
    loadMediaConfig: overrides.loadMediaConfig || defaultLoadMediaConfig,
    createWatchHistoryBackup: overrides.createWatchHistoryBackup || defaultCreateWatchHistoryBackup,
    fetchSiloProfileExport: overrides.fetchSiloProfileExport || defaultFetchSiloProfileExport,
    fetchSiloCatalogItems: overrides.fetchSiloCatalogItems || defaultFetchSiloCatalogItems,
    prepareSiloHistoryImport: overrides.prepareSiloHistoryImport || defaultPrepareSiloHistoryImport,
    commitSiloHistoryImport: overrides.commitSiloHistoryImport || defaultCommitSiloHistoryImport,
    fetchImpl: overrides.fetchImpl || null,
  };
}

function startPreviewJob(jobs, { config, connection, selectedLibraryIds, binding, deps }) {
  pruneExpiredJobs(jobs);
  const runningForConnection = [...jobs.values()].find(
    (entry) => entry.status === "running" && entry.connectionId === connection.connectionId,
  );
  if (runningForConnection) {
    const error = new Error("A Silo history preview is already running for this connection.");
    error.status = 409;
    error.code = "SILO_PREVIEW_IN_PROGRESS";
    error.retryable = true;
    throw error;
  }

  const abortController = new AbortController();
  const job = {
    id: randomUUID(),
    connectionId: connection.connectionId,
    status: "running",
    phase: "starting",
    message: "Starting Silo watch history preview…",
    progress: { completed: 0, total: 3, percent: 5 },
    binding,
    sanitizedExport: null,
    catalogItems: [],
    summary: null,
    reviewItems: [],
    collapsedDuplicates: [],
    error: null,
    errorCode: null,
    retryable: false,
    cancelled: false,
    abortController,
    createdAt: Date.now(),
  };

  jobs.set(job.id, job);
  job.promise = runPreviewJob(job, { config, connection, selectedLibraryIds, deps });
  const cleanup = setTimeout(() => {
    job.cancelled = true;
    job.abortController?.abort();
    job.sanitizedExport = null;
    job.catalogItems = [];
    jobs.delete(job.id);
  }, PREVIEW_JOB_TTL_MS);
  cleanup.unref?.();
  return job;
}

function resolveAction(req, explicitAction = "") {
  if (explicitAction) return explicitAction;
  const pathname = req.path || new URL(req.originalUrl || req.url || "/", "http://localhost").pathname;
  return pathname.replace(/^\/api\/silo\/history\/?/i, "").replace(/^\/+|\/+$/g, "");
}

// Setup auto-import: run the preview to completion, then either auto-commit
// clean history or leave the job for the review modal.
// Outside setup an empty selection means the whole history; setup must not import more than was chosen.
function noSetupLibrariesError() {
  return Object.assign(new Error("No Silo library is selected. Choose one in Media Servers, then retry."), { status: 409, code: "SILO_NO_LIBRARIES" });
}

export async function beginSiloSetupPreview(connectionId, { onProgress = null, ...overrides } = {}) {
  const deps = defaultDeps(overrides);
  const jobs = previewJobsByUser();
  const config = await deps.loadMediaConfig();
  const connection = resolveActiveSiloConnection(config, connectionId);
  if (!connection) {
    const error = new Error("Active Silo connection not found.");
    error.status = 404;
    error.code = "SILO_CONNECTION_NOT_FOUND";
    throw error;
  }
  const selectedLibraryIds = resolveSelectedLibraryIds(config, connection.connectionId);
  if (!selectedLibraryIds.length) throw noSetupLibrariesError();
  const binding = buildSiloPreviewBinding(connection, selectedLibraryIds);
  const job = startPreviewJob(jobs, { config, connection, selectedLibraryIds, binding, deps });
  const startedAt = Date.now();
  const report = () => {
    if (typeof onProgress !== "function") return;
    const completed = Number(job.progress?.completed) || 0;
    const total = Number(job.progress?.total) || 3;
    onProgress({
      phase: job.phase || "starting",
      message: job.message || "Starting Silo watch history preview…",
      done: completed,
      total,
      percent: Number(job.progress?.percent) || 0,
      startedAt,
    });
  };
  report();
  const progressTimer = setInterval(report, 750);
  try {
    await job.promise;
  } finally {
    clearInterval(progressTimer);
    report();
  }
  if (job.status === "cancelled") {
    const error = new Error("Silo preview was cancelled.");
    error.status = 409;
    error.code = "SILO_PREVIEW_CANCELLED";
    throw error;
  }
  if (job.status === "failed") {
    const error = new Error(job.error || "Silo watch history preview failed.");
    error.status = 502;
    error.code = job.errorCode || "SILO_HISTORY_ERROR";
    error.retryable = job.retryable;
    throw error;
  }
  return {
    jobId: job.id,
    summary: job.summary,
    reviewItems: job.reviewItems || [],
    binding: job.binding,
  };
}

export async function commitSiloSetupPreview(jobId, {
  reviewDecisions = {},
  backup = true,
  forwardToTargets = false,
  onProgress = null,
  overrides = {},
} = {}) {
  const deps = defaultDeps(overrides);
  const jobs = previewJobsByUser();
  const job = jobs.get(cleanString(jobId));
  if (!job) {
    const error = new Error("Silo preview job not found or expired.");
    error.status = 404;
    error.code = "SILO_PREVIEW_NOT_FOUND";
    throw error;
  }
  if (job.status !== "complete" || !job.sanitizedExport) {
    const error = new Error("Silo preview is not ready to import.");
    error.status = 400;
    error.code = "SILO_PREVIEW_NOT_READY";
    throw error;
  }
  const liveConfig = await deps.loadMediaConfig();
  const liveConnection = resolveActiveSiloConnection(liveConfig, job.binding.connectionId);
  const liveSelectedLibraryIds = liveConnection ? resolveSelectedLibraryIds(liveConfig, liveConnection.connectionId) : [];
  const liveBinding = liveConnection ? buildSiloPreviewBinding(liveConnection, liveSelectedLibraryIds) : null;
  if (!liveConnection || !liveBinding || liveBinding.fingerprint !== job.binding.fingerprint) {
    const error = new Error("The Silo connection, profile, sync role, or selected libraries changed after preview. Run a new preview before importing.");
    error.status = 409;
    error.code = "SILO_PREVIEW_STALE";
    throw error;
  }
  if (backup) {
    await deps.createWatchHistoryBackup({ reason: "pre_silo_import", mirrorRemote: false });
  }
  const importStartedAt = Date.now();
  const result = await deps.commitSiloHistoryImport(job.sanitizedExport, {
    connection: liveConnection,
    catalogItems: job.catalogItems,
    selectedLibraryIds: liveSelectedLibraryIds,
    reviewDecisions,
    config: liveConfig,
    forwardToTargets: forwardToTargets === true,
    onProgress: typeof onProgress === "function"
      ? (progress) => onProgress({ ...progress, phase: "importing", startedAt: importStartedAt })
      : null,
  });
  job.status = "imported";
  job.phase = "imported";
  job.message = "Silo watch history imported.";
  job.sanitizedExport = null;
  job.catalogItems = [];
  return result;
}

export function cancelSiloPreviewJob(jobId = "") {
  const jobs = previewJobsByUser();
  const job = jobs.get(cleanString(jobId));
  if (!job) return false;
  job.cancelled = true;
  job.abortController?.abort();
  job.status = "cancelled";
  job.phase = "cancelled";
  job.sanitizedExport = null;
  job.catalogItems = [];
  return true;
}

export async function handleSiloHistory(req, res, action = "", overrides = {}) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;

  const deps = defaultDeps(overrides);

  const resolvedAction = resolveAction(req, action);
  const jobs = previewJobsByUser();

  try {
    if (resolvedAction === "preview-start" && req.method === "POST") {
      const body = await readJson(req);
      const connectionId = cleanString(body?.connectionId);
      if (!connectionId) {
        return sendJson(res, { ok: false, error: "Select a Silo connection before starting a preview.", code: "SILO_CONNECTION_REQUIRED" }, 400);
      }
      const config = await deps.loadMediaConfig();
      const connection = resolveActiveSiloConnection(config, connectionId);
      if (!connection) {
        return sendJson(res, { ok: false, error: "Active Silo connection not found.", code: "SILO_CONNECTION_NOT_FOUND" }, 404);
      }
      const selectedLibraryIds = resolveSelectedLibraryIds(config, connection.connectionId);
      if (body?.setup === true && !selectedLibraryIds.length) throw noSetupLibrariesError();
      const binding = buildSiloPreviewBinding(connection, selectedLibraryIds);
      const job = startPreviewJob(jobs, { config, connection, selectedLibraryIds, binding, deps });
      return sendJson(
        res,
        {
          ok: true,
          jobId: job.id,
          status: job.status,
          phase: job.phase,
          message: job.message,
          binding: job.binding,
        },
        202,
        { "Cache-Control": "no-store" },
      );
    }

    if (resolvedAction === "preview-status" && req.method === "GET") {
      pruneExpiredJobs(jobs);
      const jobId = cleanString(
        req.query?.jobId ?? new URL(req.originalUrl || req.url || "/", "http://localhost").searchParams.get("jobId"),
      );
      const job = jobs.get(jobId);
      if (!job) {
        return sendJson(res, { ok: false, error: "Silo preview job not found or expired.", code: "SILO_PREVIEW_NOT_FOUND" }, 404);
      }
      return sendJson(res, { ok: true, ...publicPreviewJob(job) }, 200, { "Cache-Control": "no-store" });
    }

    if (resolvedAction === "preview-cancel" && req.method === "POST") {
      const body = await readJson(req);
      const jobId = cleanString(body?.jobId);
      const connectionId = cleanString(body?.connectionId);
      let targetJob = jobId ? jobs.get(jobId) : null;
      if (!targetJob && connectionId) {
        targetJob = [...jobs.values()].find((entry) => entry.connectionId === connectionId) || null;
      }
      if (targetJob) {
        targetJob.cancelled = true;
        targetJob.abortController?.abort();
        targetJob.sanitizedExport = null;
        targetJob.catalogItems = [];
        jobs.delete(targetJob.id);
      }
      return sendJson(
        res,
        { ok: true, cancelled: Boolean(targetJob), jobId: targetJob?.id || jobId },
        200,
        { "Cache-Control": "no-store" },
      );
    }

    if (resolvedAction === "import" && req.method === "POST") {
      pruneExpiredJobs(jobs);
      const body = await readJson(req);
      const jobId = cleanString(body?.jobId);
      const job = jobs.get(jobId);
      if (!job) {
        return sendJson(res, { ok: false, error: "Silo preview job not found or expired.", code: "SILO_PREVIEW_NOT_FOUND" }, 404);
      }
      if (job.status === "running") {
        return sendJson(res, { ok: false, error: "Silo preview is still running.", code: "SILO_PREVIEW_IN_PROGRESS", retryable: true }, 409);
      }
      if (job.status === "imported") {
        return sendJson(res, { ok: false, error: "This Silo preview has already been imported.", code: "SILO_PREVIEW_ALREADY_IMPORTED" }, 409);
      }
      if (job.status !== "complete" || !job.sanitizedExport) {
        return sendJson(res, { ok: false, error: "Silo preview is not ready to import.", code: "SILO_PREVIEW_NOT_READY" }, 400);
      }

      const liveConfig = await deps.loadMediaConfig();
      const liveConnection = resolveActiveSiloConnection(liveConfig, job.binding.connectionId);
      const liveSelectedLibraryIds = liveConnection ? resolveSelectedLibraryIds(liveConfig, liveConnection.connectionId) : [];
      const liveBinding = liveConnection ? buildSiloPreviewBinding(liveConnection, liveSelectedLibraryIds) : null;

      if (!liveConnection || !liveBinding || liveBinding.fingerprint !== job.binding.fingerprint) {
        return sendJson(
          res,
          {
            ok: false,
            error: "The Silo connection, profile, sync role, or selected libraries changed after preview. Run a new preview before importing.",
            code: "SILO_PREVIEW_STALE",
          },
          409,
        );
      }

      const createBackup = body?.backup !== false;
      const result = await withInitialInboundImport("silo", async () => {
        if (createBackup) {
          await deps.createWatchHistoryBackup({ reason: "pre_silo_import", mirrorRemote: false });
        }

        return deps.commitSiloHistoryImport(job.sanitizedExport, {
          connection: liveConnection,
          catalogItems: job.catalogItems,
          selectedLibraryIds: liveSelectedLibraryIds,
          reviewDecisions: body?.reviewDecisions || {},
          config: liveConfig,
          // In setup the first transfer does the sending, to the destinations chosen there.
          forwardToTargets: body?.forwardToTargets === true && !(body?.setup === true && setupImportIsPlektOnly()),
        });
      }, { connectionId: job.binding.connectionId });

      job.status = "imported";
      job.phase = "imported";
      job.message = "Silo watch history imported.";
      job.sanitizedExport = null;
      job.catalogItems = [];

      return sendJson(res, { ...result, backupCreated: createBackup }, 200, { "Cache-Control": "no-store" });
    }

    return methodNotAllowed(res);
  } catch (error) {
    const info = sanitizeSiloError(error);
    const status = info.status >= 400 && info.status < 600 ? info.status : 502;
    return sendJson(res, { ok: false, error: info.message, code: info.code, retryable: info.retryable }, status);
  }
}
