import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { isAuthoritativeRestoreActive, loadMediaConfig } from "../utils/configStore.js";
import { enqueueBackgroundJob, getLatestBackgroundJob, workerAvailable } from "../utils/backgroundJobs.js";
import { approveWizardPreview, decideWizardPushOut, completeWizardRun, describeWizardRun, finishWizardStage } from "../utils/syncWizardEngine.js";
import { computeReviewPlan, pickWizardCandidate, sendWizardMatchesToReview } from "../utils/syncWizardRuntime.js";
import { lockInMerges } from "../utils/syncWizardLockIn.js";
import { hasWizardStageHandlers, readPlektRevision, resolveWizardConnections } from "../utils/syncWizardRuntime.js";
import { groupWizardReviews, listDecidedWizardReviews, selectWizardReviews, startReviewDecisions } from "../utils/syncWizardReview.js";
import { listSummaryIssues, reopenWizardRun, retryableActionIds } from "../utils/syncWizardSummaryIssues.js";
import { detectEpisodeOrderPrompts } from "../utils/syncWizardEpisodeOrder.js";
import { listPendingWizardReviews } from "../utils/manualWatchReview.js";
import {
  actionCounts, cancelWizardRun, createWizardRun, discardWizardRun, getActiveWizardRun, getCurrentPreview, getLatestCompletedWizardRun, getWizardRun, listWizardActionItems, listWizardRuns,
  nextWizardStage, normalizeWizardScope, setWizardStage, wizardError, wizardStageEnabled, WIZARD_STAGES,
} from "../utils/syncWizardStore.js";

// /api/sync-wizard/runs[/:id[/stage|approve|finish|cancel|discard|actions|issues|retry-failed|reopen-review|review[/decide]]]
function fail(res, error) {
  // A coded error with a 5xx status is sent to the page as "Internal server error" (sanitised in utils/http.js), so log its message here.
  if (error?.status >= 500) console.error("Full Sync wizard error", error.code || "", error.message, error.stack || "");
  if (error?.status && error?.code) return sendJson(res, { ok: false, code: error.code, error: error.message }, error.status);
  console.error("Full Sync wizard request failed", error);
  return sendJson(res, { ok: false, error: "Full Sync wizard request failed" }, 500);
}

async function createRun(req, res) {
  const body = await readJson(req).catch(() => ({}));
  const scope = normalizeWizardScope(body.scope);
  const connections = resolveWizardConnections(await loadMediaConfig(), scope);
  const providers = new Map(connections.map((conn) => [conn.connectionId, conn.provider]));
  const run = createWizardRun({ scope, plektRevision: readPlektRevision(), provider: (id) => providers.get(id) });
  return sendJson(res, { ok: true, run: describeWizardRun(run.id) }, 201);
}

// Rebuild the Pull in preview of an active run that has moved past Pull in: the stage goes back to Pull in and a fresh
// preview is built. Earlier decisions stay as they are; Review and Push out are planned again when they start.
const REBUILD_FROM_STAGES = ["review", "push_out", "trackers"];
function rebuildPullIn(req, res, run) {
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!run.active || !REBUILD_FROM_STAGES.includes(run.stage)) throw wizardError(`The Pull in preview cannot be rebuilt from the ${run.stage} stage.`, "STAGE_ORDER");
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  setWizardStage(run.id, "pull_in", "queued", { expectStage: run.stage, summary: { ...(run.summary || {}), reviewPlan: null } });
  const job = enqueueBackgroundJob("sync_wizard_stage", { runId: run.id, stage: "pull_in", mode: "preview" });
  return sendJson(res, { ok: true, jobId: job.id, run: describeWizardRun(run.id) }, 202);
}

async function startStage(req, res, run) {
  const body = await readJson(req).catch(() => ({}));
  const stage = String(body.stage || "");
  if (!WIZARD_STAGES.includes(stage) || stage === "scope" || !wizardStageEnabled(stage)) throw wizardError("Unknown wizard stage.", "INVALID_STAGE", 400);
  // Step 7: push out starts from Review, where its writes were decided. Review stays open until then.
  if (stage === "push_out" && run.stage === "review" && run.stageStatus === "awaiting_approval") return startPushOut(req, res, run);
  const resuming = stage === run.stage;
  if (!resuming && !(stage === nextWizardStage(run.stage) && run.stageStatus === "done")) {
    throw wizardError(`Finish the ${run.stage} stage before starting ${stage}.`, "STAGE_ORDER");
  }
  if (stage === "review") {
    // Checked before anything is recorded: a Review start that cannot queue its job must leave the run as it was.
    if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
    if (!resuming) {
      // The Couldn't match and mismatch plan is read here, once, and kept on the run for the Review screen.
      const reviewPlan = await computeReviewPlan(run);
      setWizardStage(run.id, "review", "queued", { expectStage: run.stage, summary: { ...(run.summary || {}), reviewPlan } });
    }
    // Every Review start (and resume) applies pending decisions and rebuilds the push out preview.
    return enqueueReviewJob(res, run.id, {}, "prepare");
  }
  if (stage === "summary") { completeWizardRun(run.id); return sendJson(res, { ok: true, run: describeWizardRun(run.id) }); }
  if (!hasWizardStageHandlers(stage)) throw wizardError(`The ${stage} stage is not available yet.`, "STAGE_NOT_AVAILABLE");
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  const mode = body.mode === "apply" ? "apply" : "preview";
  if (mode === "apply" && stage !== "push_out") {
    const current = getCurrentPreview(run.id, stage);
    if (!current || (body.previewId && current.id !== String(body.previewId)) || current.approvedAt == null) {
      throw wizardError("That preview is no longer current; reload to see the latest items.", "PREVIEW_STALE");
    }
  }
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) {
    throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
  }
  setWizardStage(run.id, stage, "queued", { expectStage: run.stage });
  try {
    const job = enqueueBackgroundJob("sync_wizard_stage", { runId: run.id, stage, mode });
    return sendJson(res, { ok: true, jobId: job.id, run: describeWizardRun(run.id) }, 202);
  } catch (error) {
    setWizardStage(run.id, run.stage, run.stageStatus, { expectStage: stage });
    throw error?.code === "JOB_ACTIVE" ? wizardError(error.message, "JOB_ACTIVE") : error;
  }
}

// Review jobs: `prepare` applies pending decisions and rebuilds the push out preview (step 7).
function enqueueReviewJob(res, runId, extra = {}, mode = "prepare") {
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  try {
    const job = enqueueBackgroundJob("sync_wizard_stage", { runId, stage: "review", mode });
    return sendJson(res, { ok: true, jobId: job.id, ...extra, run: describeWizardRun(runId) }, 202);
  } catch (error) {
    throw error?.code === "JOB_ACTIVE" ? wizardError(error.message, "JOB_ACTIVE") : error;
  }
}

// Push out from Review: it only applies the approved writes. Review is marked done as the stage hands over.
function startPushOut(req, res, run) {
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
  setWizardStage(run.id, "push_out", "queued", { expectStage: "review" });
  try {
    const job = enqueueBackgroundJob("sync_wizard_stage", { runId: run.id, stage: "push_out", mode: "apply" });
    return sendJson(res, { ok: true, jobId: job.id, run: describeWizardRun(run.id) }, 202);
  } catch (error) {
    setWizardStage(run.id, "review", "awaiting_approval", { expectStage: "push_out" });
    throw error?.code === "JOB_ACTIVE" ? wizardError(error.message, "JOB_ACTIVE") : error;
  }
}

// Summary "Retry failed writes" (step 7d): only writes that are safe to repeat. The run reopens at Review, a job plans a
// fresh push out preview of just those writes and approves them; the page then starts Push out (POST .../stage push_out).
function retryFailedWrites(req, res, run) {
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!run.active && run.stage !== "completed") throw wizardError(`This run is ${run.stage}; failed writes cannot be retried.`, "RETRY_NOT_AVAILABLE");
  if (run.active && !(run.stage === "push_out" && run.stageStatus === "done")) throw wizardError("Failed writes can be retried once Push out has finished.", "RETRY_NOT_AVAILABLE");
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
  const retrying = retryableActionIds(run.id).length;
  if (!retrying) return sendJson(res, { ok: true, retrying: 0, run: describeWizardRun(run.id) });
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  const reopened = !run.active;
  if (reopened) reopenWizardRun(run.id); else setWizardStage(run.id, "review", "queued", { expectStage: "push_out" });
  try {
    const job = enqueueBackgroundJob("sync_wizard_stage", { runId: run.id, stage: "review", mode: "retry" });
    return sendJson(res, { ok: true, jobId: job.id, retrying, run: describeWizardRun(run.id) }, 202);
  } catch (error) {
    if (reopened) setWizardStage(run.id, "completed", "completed", { expectStage: "review" }); else setWizardStage(run.id, "push_out", "done", { expectStage: "review" });
    throw error?.code === "JOB_ACTIVE" ? wizardError(error.message, "JOB_ACTIVE") : error;
  }
}

// Summary "Decide on Review" (step 7d): a completed run reopens at Review so its open issues can be decided. Nothing is
// written: a job rebuilds push out's preview from current state (rejected choices kept) and the run waits for approval.
function reopenReview(req, res, run) {
  if (req.method !== "POST") return methodNotAllowed(res);
  if (run.stage !== "completed") throw wizardError(`This run is ${run.stage}; only a completed run can be reopened at Review.`, "REOPEN_NOT_AVAILABLE");
  if (getActiveWizardRun()) throw wizardError("A Full Sync wizard run is already active.", "RUN_ACTIVE");
  if (!listSummaryIssues(run.id).counts.decide) throw wizardError("This run has nothing left to decide.", "NOTHING_TO_DECIDE");
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  reopenWizardRun(run.id);
  try {
    return enqueueReviewJob(res, run.id, { reopened: true });
  } catch (error) {
    setWizardStage(run.id, "completed", "completed", { expectStage: "review" });
    throw error;
  }
}

// Listing works in any run state (pending items outlive the run). Deciding is a background job on
// the run's review stage; progress is the run's per-stage action counts, cancel is the run cancel.
async function handleReview(req, res, run, sub) {
  if (!sub) {
    if (req.method !== "GET") return methodNotAllowed(res);
    const pendingReviews = listPendingWizardReviews();
    const servers = groupWizardReviews(pendingReviews);
    // Read-only explanation of "episode order doesn't match" rows; a failure only leaves them unexplained.
    const episodeOrder = await detectEpisodeOrderPrompts(pendingReviews).catch(() => []);
    return sendJson(res, { ok: true, pending: servers.reduce((sum, server) => sum + server.count, 0), servers, episodeOrder, decisions: actionCounts(run.id, "review").review || {}, decidedItems: listDecidedWizardReviews(run.id) }, 200, { "Cache-Control": "no-store" });
  }
  if (sub !== "decide") return sendJson(res, { error: "Not found" }, 404);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (isAuthoritativeRestoreActive()) throw wizardError("An authoritative watch-history restore is active.", "RESTORE_ACTIVE");
  const body = await readJson(req).catch(() => ({}));
  if (body.resume === true) { // continue decisions a cancelled or interrupted job left pending
    const open = actionCounts(run.id, "review").review || {};
    if (!open.pending && !open.in_flight) return sendJson(res, { ok: true, requested: 0, run: describeWizardRun(run.id) });
    return enqueueReviewJob(res, run.id);
  }
  const reviews = selectWizardReviews({
    connectionId: String(body.connectionId || ""), showKey: String(body.showKey || ""), season: body.season, ids: Array.isArray(body.ids) ? body.ids : null, decision: String(body.decision || ""),
  });
  if (!["approve", "reject"].includes(String(body.decision || ""))) throw wizardError("Decision must be approve or reject.", "INVALID_DECISION", 400);
  if (!reviews.length) return sendJson(res, { ok: true, requested: 0, run: describeWizardRun(run.id) });
  if (!workerAvailable()) throw wizardError("No background worker is available.", "NO_WORKER", 503);
  // One wizard stage job at a time: a decision made while push out is applying waits for it.
  if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A wizard stage is running; decide when it finishes or cancel it.", "JOB_ACTIVE");
  const preview = startReviewDecisions({ runId: run.id, decision: String(body.decision), reviews });
  return enqueueReviewJob(res, run.id, { previewId: preview.id, requested: reviews.length });
}

export async function handleSyncWizard(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;
  const parts = String(path || "").replace(/^\/|\/$/g, "").split("/");
  const id = parts[2] ? decodeURIComponent(parts[2]) : "";
  const action = parts[3] || "";
  try {
    if (parts[1] !== "runs" || parts.length > (parts[3] === "review" ? 5 : 4)) return sendJson(res, { error: "Not found" }, 404);
    if (!id) {
      if (req.method === "GET") {
        const active = getActiveWizardRun();
        const latest = getLatestCompletedWizardRun();
        // The active run carries its latest stage job, so the panel derives "running" from both states.
        const job = active ? getLatestBackgroundJob("sync_wizard_stage") : null;
        const stageJob = job && job.payload?.runId === active.id ? { id: job.id, status: job.status, finishedAt: job.finishedAt || null, stage: job.payload?.stage || "", mode: job.payload?.mode || "" } : null;
        return sendJson(res, { ok: true, active: active && { ...describeWizardRun(active.id), job: stageJob }, latestCompleted: latest && describeWizardRun(latest.id), runs: listWizardRuns() }, 200, { "Cache-Control": "no-store" });
      }
      return req.method === "POST" ? await createRun(req, res) : methodNotAllowed(res);
    }
    const run = getWizardRun(id);
    if (!run) return sendJson(res, { ok: false, error: "Wizard run not found." }, 404);
    if (!action) return req.method === "GET" ? sendJson(res, { ok: true, run: describeWizardRun(id) }, 200, { "Cache-Control": "no-store" }) : methodNotAllowed(res);
    if (action === "review") return await handleReview(req, res, run, parts[4] || "");
    if (action === "actions") {
      if (req.method !== "GET") return methodNotAllowed(res);
      const query = req.query || {};
      const pick = (key) => String(query[key] ?? "").trim();
      const page = listWizardActionItems(id, { stage: pick("stage"), status: pick("status"), connectionId: pick("connectionId"), previewId: pick("previewId"), reason: pick("reason"), cause: pick("cause"), offset: pick("offset"), limit: pick("limit") });
      return sendJson(res, { ok: true, ...page }, 200, { "Cache-Control": "no-store" });
    }
    if (action === "issues") {
      if (req.method !== "GET") return methodNotAllowed(res);
      return sendJson(res, { ok: true, ...(({ retryActionIds, ...rest }) => rest)(listSummaryIssues(id)) }, 200, { "Cache-Control": "no-store" });
    }
    if (req.method !== "POST") return methodNotAllowed(res);
    if (action === "retry-failed") return retryFailedWrites(req, res, run);
    if (action === "reopen-review") return reopenReview(req, res, run);
    if (action === "discard") {
      const body = await readJson(req).catch(() => ({}));
      discardWizardRun(id, { force: body.force === true });
      return sendJson(res, { ok: true, run: describeWizardRun(id) });
    }
    if (!run.active) throw wizardError(`This run is ${run.stage}; start a new one.`, "RUN_NOT_ACTIVE");
    if (action === "cancel") { cancelWizardRun(id); return sendJson(res, { ok: true, run: describeWizardRun(id) }); }
    if (action === "approve") {
      const body = await readJson(req).catch(() => ({}));
      const ids = (list) => (Array.isArray(list) ? list : []);
      // Review's per-write decision on push out: body { previewId, decision: "approved"|"held"|"rejected", actionIds?, connectionIds?, idempotencyKeys? }.
      if (body.decision !== undefined && body.decision !== "") {
        const decision = String(body.decision);
        if (!["approved", "held", "rejected"].includes(decision)) throw wizardError("Decision must be approved, held or rejected.", "INVALID_DECISION", 400);
        const changed = decideWizardPushOut(id, String(body.previewId || ""), decision, { actionIds: ids(body.actionIds), connectionIds: ids(body.connectionIds), idempotencyKeys: ids(body.idempotencyKeys), all: body.all === true });
        return sendJson(res, { ok: true, changed, run: describeWizardRun(id) });
      }
      approveWizardPreview(id, String(body.previewId || ""), { actionIds: ids(body.actionIds), connectionIds: ids(body.connectionIds) });
      return sendJson(res, { ok: true, run: describeWizardRun(id) });
    }
    if (action === "candidate") {
      // Fix to this: the user picks one Plekt search result (TMDB, TVDB or IMDb IDs) for a match fix; Plekt's copy is written at once.
      const body = await readJson(req).catch(() => ({}));
      return sendJson(res, { ok: true, ...(await pickWizardCandidate(id, String(body.previewId || ""), Number(body.actionId), body.pick)), run: describeWizardRun(id) });
    }
    if (action === "confirm-merge") {
      // Confirm merge: the identity merge is written to Plekt at once; no batch Apply.
      const body = await readJson(req).catch(() => ({}));
      const actionIds = (Array.isArray(body.actionIds) ? body.actionIds : []).map(Number).filter(Number.isFinite);
      return sendJson(res, { ok: true, ...(await lockInMerges(id, String(body.previewId || ""), actionIds)), run: describeWizardRun(id) });
    }
    if (action === "send-to-review") {
      // Reject on a match fix: the title goes to Manual Review; nothing is written.
      const body = await readJson(req).catch(() => ({}));
      const actionIds = (Array.isArray(body.actionIds) ? body.actionIds : []).map(Number).filter(Number.isFinite);
      return sendJson(res, { ok: true, ...(await sendWizardMatchesToReview(id, String(body.previewId || ""), actionIds)), run: describeWizardRun(id) });
    }
    if (action === "finish") {
      // One stage job at a time: a running batch must end (or be cancelled) before the stage is finished.
      if (["queued", "running"].includes(getLatestBackgroundJob("sync_wizard_stage")?.status)) throw wizardError("A batch is running; wait for it or cancel it first.", "JOB_ACTIVE");
      const result = finishWizardStage(id);
      return sendJson(res, { ok: true, notApplied: result.notApplied, run: describeWizardRun(id) });
    }
    if (action === "stage") return await startStage(req, res, run);
    if (action === "rebuild-pull-in") return rebuildPullIn(req, res, run);
    return sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    return fail(res, error);
  }
}
