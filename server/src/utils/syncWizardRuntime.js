import { db, getDataVersion, refreshDataVersion } from "../db.js";
import { getActiveUserName } from "./userContext.js";
import { loadMediaConfig } from "./configStore.js";
import { configuredSyncConnections } from "./forceSyncPlanner.js";
import { createReconciliationProviderAdapters } from "./reconciliationProviderAdapters.js";
import { readReconciliationSnapshot } from "./reconciliationSnapshot.js";
import { getBackgroundJob } from "./backgroundJobs.js";
import { runWizardStage } from "./syncWizardEngine.js";
import { wizardError, getWizardActionRow, skipWizardAction } from "./syncWizardStore.js";
import { lockInMatchPick } from "./syncWizardLockIn.js";
import { createPullInHandlers } from "./syncWizardPullIn.js";
import { createReviewHandlers } from "./syncWizardReview.js";
import { createPushOutHandlers, planReviewUnresolved } from "./syncWizardPushOut.js";
import { loadScanInventories } from "./syncWizardScan.js";
import { createTrackerHandlers } from "./syncWizardTrackers.js";
import { libraryFingerprint } from "./syncWizardProviderOps.js";

// Stage handlers (buildPreview, recheck, apply, readback): pull in, review, push out and the tracker difference.
const stageHandlers = { pull_in: createPullInHandlers(), review: createReviewHandlers(), push_out: createPushOutHandlers(), trackers: createTrackerHandlers() };
export function registerWizardStageHandlers(stage, handlers) { stageHandlers[stage] = handlers; }
export function hasWizardStageHandlers(stage) { return stage === "scan" || Boolean(stageHandlers[stage]); }

// Set by the worker coordinator when the process is shutting down: running wizard stages
// stop at the next page or action boundary, leaving the run resumable.
let shutdownRequested = false;
export function requestWizardShutdown() { shutdownRequested = true; }
export function resetWizardShutdown() { shutdownRequested = false; }

export const readPlektRevision = () => { refreshDataVersion(); return getDataVersion(); };

/**
 * Fix to this: the user picks one result of Plekt's own identity search (TMDB, TVDB or the local library, the same search
 * the media page's Fix Match uses) for a match fix. The pick is locked in at once: Plekt's copy is written now and the
 * action is done (syncWizardLockIn.lockInMatchPick). Plex is not written; Push out gives Plex the IDs.
 */
export const pickWizardCandidate = lockInMatchPick;

/** Reject on a match fix: the title goes to Manual Review and leaves the preview. Nothing is written to any server. */
export async function sendWizardMatchesToReview(runId, previewId, actionIds = []) {
  let sent = 0;
  for (const id of actionIds) {
    const row = getWizardActionRow(id);
    if (!row || row.run_id !== runId || row.preview_id !== previewId || row.status !== "pending" || row.payload.fix !== "wrong_ids") continue;
    const action = { id: row.id, kind: row.kind, connectionId: row.connection_id, key: row.idempotency_key, payload: row.payload };
    await stageHandlers.pull_in.sendToReview(action, { runId });
    skipWizardAction(row.id, "sent_to_review");
    sent += 1;
  }
  return { sent };
}

// Resolve scope servers to configured, role-aware connections with explicit
// libraries. Unknown or legacy (id-less) connections are rejected up front so a
// scope never silently shrinks.
export function resolveWizardConnections(config, scope) {
  const configured = new Map(configuredSyncConnections(config).filter((conn) => conn.connectionId).map((conn) => [conn.connectionId, conn]));
  return scope.servers.map((server) => {
    const conn = configured.get(server.connectionId);
    if (!conn) throw wizardError(`Server ${server.connectionId} is not a configured, sync-enabled connection.`, "INVALID_SCOPE", 400);
    return { connectionId: conn.connectionId, provider: conn.provider, config: conn.config, libraryIds: [...server.libraryIds] };
  });
}

// Server-state drift probe: a watched-item count per library, one request each (Plex, Emby,
// Jellyfin). Silo has none, so it is covered by the per-item read in the stage's recheck.
// Scan and pull_in never write to a server. Push out does, so its preview takes fresh counts and
// adjusts them by each write it lands (syncWizardPushOut.js); any other change is drift.
const FINGERPRINT_STAGES = new Set(["scan", "pull_in", "push_out"]);
export function createServerFingerprint(config, { probe = libraryFingerprint } = {}) {
  const byId = new Map(configuredSyncConnections(config).filter((conn) => conn.connectionId).map((conn) => [conn.connectionId, conn]));
  return async ({ connectionId, libraryId }) => {
    const conn = byId.get(connectionId);
    if (!conn) throw new Error(`Server ${connectionId} is not configured`);
    return probe(conn.provider, conn.config, libraryId);
  };
}

export async function createWizardDeps({ jobId = "", logger = () => {}, overrides = {}, stage = "" } = {}) {
  const config = await loadMediaConfig();
  return {
    readRevision: readPlektRevision,
    readSnapshot: () => readReconciliationSnapshot(db, { tenantId: getActiveUserName() }),
    resolveConnections: (run) => resolveWizardConnections(config, run.scope),
    adapters: createReconciliationProviderAdapters(),
    fingerprint: FINGERPRINT_STAGES.has(stage) ? createServerFingerprint(config) : undefined,
    handlers: stageHandlers,
    owner: jobId,
    isCancelled: async () => shutdownRequested || (jobId ? getBackgroundJob(jobId)?.cancelRequested === true : false),
    log: logger,
    batchSize: 25,
    ...overrides,
  };
}

export async function runSyncWizardJob(payload, { jobId, logger }) {
  const deps = await createWizardDeps({ jobId, logger, stage: payload.stage });
  const result = await runWizardStage({ runId: payload.runId, stage: payload.stage, mode: payload.mode || "preview" }, deps);
  // A shutdown mid-stage is not a result: the coordinator puts the job back in the queue.
  return { success: result.status !== "failed", ...result, ...(shutdownRequested && result.status === "cancelled" ? { interrupted: true } : {}) };
}

// Review stage start: the Couldn't match and mismatch plan, read-only, stored on the run for the Review screen.
export async function computeReviewPlan(run) {
  return planReviewUnresolved({ run, inventories: loadScanInventories(run.id), snapshot: readReconciliationSnapshot(db, { tenantId: getActiveUserName() }) });
}
