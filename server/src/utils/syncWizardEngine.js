import {
  actionCounts, approvePreview, approvePreviewSelection, decidePreviewActions, listLockedDecisions, listRejectedKeys, rejectPendingByKeys, connectionsWithWrites, createPreview, getCurrentPreview, getPreview, getScanUnits, getWizardRun, listPreviews,
  markPreviewStale, resetScanUnits, adoptPreviewRevision, setPreviewFingerprints, listActionsByStatus, setWizardStage, setWizardStageStatus, wizardError, acquireWizardLease, withWizardLease, finishStageUnapplied, notAppliedCounts, legacyReviewNotAppliedCounts,
  reviewQueueSummary, skipWizardAction,
} from "./syncWizardStore.js";
import { loadScanInventories, mergedItemCounts, runScanStage, scanProgressSummary, scanSummary } from "./syncWizardScan.js";
import { applyPreviewActions, reconcileInFlightActions } from "./syncWizardApply.js";
import { listPendingWizardReviews } from "./manualWatchReview.js";
import { idempotencyKeysOf, listSummaryIssues, retryableActionIds, settleFailedWritesNotPlanned } from "./syncWizardSummaryIssues.js";

export const WIZARD_JOB_STAGES = Object.freeze(["scan", "pull_in", "push_out", "trackers"]);

/**
 * Compare what a preview was built against with the world now: Plekt's
 * revision (any webhook or scheduled sync moves it) and, per scanned
 * (connection, library), the server fingerprint taken before that scan. An
 * empty stored fingerprint means the provider offered none and is not compared.
 * Returns null, or { plekt, units: [{ connectionId, libraryId }], connectionIds }.
 */
const itemChanged = (scoped, action) => {
  const recorded = action.payload?.plektToken;
  if (recorded == null) return true; // no baseline: cannot prove the item is unchanged
  try { return scoped(action.payload) !== recorded; } catch { return true; }
};
const adoptRevision = (previewId, deps) => { try { adoptPreviewRevision(previewId, Number(deps.readRevision())); } catch { /* fenced out */ } };

// A stage that rechecks every item immediately before its write (push out) never voids a preview on
// drift: that would skip approved and held actions alike. The revision and library counts are
// re-baselined and each action's own recheck skips only the items that really changed.
async function rebaselineItemScopedPreview(preview, deps) {
  adoptRevision(preview.id, deps);
  if (typeof deps.fingerprint !== "function") return;
  const fresh = [];
  for (const entry of preview.fingerprints) {
    let current = entry.fingerprint;
    if (entry.fingerprint) { try { current = String(await deps.fingerprint({ connectionId: entry.connectionId, libraryId: entry.libraryId }) || ""); } catch { current = entry.fingerprint; } }
    fresh.push({ ...entry, fingerprint: current });
  }
  try { setPreviewFingerprints(preview.id, fresh); } catch { /* fenced out */ }
}

export async function detectPreviewDrift({ preview, deps, connectionIds = null }) {
  if (deps.handlers?.[preview.stage]?.itemScopedDrift === true) { await rebaselineItemScopedPreview(preview, deps); return null; }
  const drift = { plekt: false, units: [], connectionIds: [] };
  if (Number(deps.readRevision()) !== Number(preview.plektRevision)) {
    // Normal sync moves the global revision constantly. When the stage can digest an item's state,
    // only the preview's own pending items decide whether the revision change matters.
    const scoped = deps.handlers?.[preview.stage]?.stateToken;
    if (typeof scoped === "function") {
      const changed = listActionsByStatus(preview.id, "pending", { released: true }).some((action) => itemChanged(scoped, action));
      if (changed) drift.plekt = true; else adoptRevision(preview.id, deps);
    } else drift.plekt = true;
  }
  if (typeof deps.fingerprint === "function") {
    for (const entry of preview.fingerprints) {
      if (!entry.fingerprint || (connectionIds && !connectionIds.includes(entry.connectionId))) continue;
      let current = "";
      try { current = String(await deps.fingerprint({ connectionId: entry.connectionId, libraryId: entry.libraryId }) || ""); } catch { current = "unavailable"; }
      if (current !== entry.fingerprint) drift.units.push({ connectionId: entry.connectionId, libraryId: entry.libraryId });
    }
  }
  drift.connectionIds = [...new Set(drift.units.map((unit) => unit.connectionId))];
  return drift.plekt || drift.units.length ? drift : null;
}

// Completed scan units whose server changed since they were read are rescanned.
async function resetDriftedScanUnits(runId, deps) {
  if (typeof deps.fingerprint !== "function") return [];
  const drifted = [];
  for (const unit of getScanUnits(runId)) {
    if (unit.status !== "complete" || !unit.fingerprint) continue;
    let current = "";
    try { current = String(await deps.fingerprint({ connectionId: unit.connectionId, libraryId: unit.libraryId }) || ""); } catch { current = "unavailable"; }
    if (current !== unit.fingerprint) drifted.push(unit);
  }
  if (drifted.length) resetScanUnits(runId, drifted);
  return drifted;
}

function scanArgs(runId, deps, onlyUnits = null) {
  return {
    runId, connections: deps.resolveConnections(getWizardRun(runId)), adapters: deps.adapters, fingerprint: deps.fingerprint,
    isCancelled: deps.isCancelled, log: deps.log, ...(onlyUnits ? { onlyUnits } : {}),
  };
}

// A stage's automatic actions (pull in's Manual Review queueing) are applied by the stage job itself, with no
// approval: right after its preview is built, and again at the start of every later job of the stage, so a
// restart or a replaced worker finishes them (in-flight ones are settled by readback first). The same executor
// runs them: lease fenced, item rechecked, claimed once, read back. Revision drift does not stop them; each
// item's own recheck decides (and an existing pending review is never duplicated).
async function applyAutoActions(runId, stage, preview, deps) {
  const handlers = deps.handlers?.[stage];
  if (!preview || !handlers?.autoKinds?.length) return null;
  return applyPreviewActions({
    runId, preview, handlers, ctx: { runId, stage, preview }, isCancelled: deps.isCancelled, batchSize: deps.batchSize, log: deps.log,
    inFlightGraceMs: deps.inFlightGraceMs, sleep: deps.sleep, auto: true,
  });
}

// Plans a stage's preview from the scan and Plekt's state and stores it as the stage's current preview.
async function createPlannedPreview(runId, stage, deps) {
  const handlers = deps.handlers?.[stage];
  // Revision first: a write landing while the snapshot is read is seen as drift later.
  const plektRevision = Number(deps.readRevision());
  const snapshot = deps.readSnapshot();
  const { included, excluded } = scanSummary(runId);
  const built = await handlers.buildPreview({ run: getWizardRun(runId), stage, inventories: loadScanInventories(runId), snapshot, excluded, fingerprint: deps.fingerprint });
  if (typeof handlers.stateToken === "function") {
    for (const action of built.actions || []) action.payload = { ...action.payload, plektToken: handlers.stateToken(action.payload) };
  }
  // A stage that writes to servers (push out) supplies fresh fingerprints: the scan-time ones no
  // longer describe a server after earlier writes such as review rejects.
  const fingerprints = (built.replaceFingerprints ? [] : getScanUnits(runId)
    .filter((unit) => included.includes(unit.connectionId))
    .map((unit) => ({ connectionId: unit.connectionId, libraryId: unit.libraryId, fingerprint: unit.fingerprint })))
    .concat(built.fingerprints || []);
  const preview = createPreview(runId, stage, {
    plektRevision, fingerprints, actions: built.actions || [], summary: { ...(built.summary || {}), excluded },
  });
  return { preview, plektRevision, included, excluded };
}

async function buildStagePreview(runId, stage, deps, { rebuilt = false } = {}) {
  const { preview, plektRevision, included, excluded } = await createPlannedPreview(runId, stage, deps);
  const auto = await applyAutoActions(runId, stage, preview, deps);
  if (auto?.status === "cancelled") return { status: "cancelled" };
  setWizardStage(runId, stage, "awaiting_approval", { plektRevision, snapshot: { plektRevision, builtAt: Date.now(), included, excluded, counts: mergedItemCounts(runId) } });
  return { status: "preview_ready", rebuilt, previewId: preview.id };
}

/**
 * Step 7: push out's preview is built while the run is on Review, so its writes can be decided there.
 * The run stays on Review. A rebuilt preview keeps the approval of every action whose idempotency key was
 * approved on the previous one; anything new or changed waits for a fresh approval.
 */
// Idempotency keys of the actions a preview has approved and not yet run (what a rebuilt preview keeps approved).
// Review's choices carried to a rebuilt preview: approved keys stay approved, rejected keys stay rejected, and
// everything else (held or new) waits unapproved.
const decisionsOf = (preview) => ({
  approved: preview?.approvedAt ? new Set(listActionsByStatus(preview.id, "pending", { released: true }).map((action) => action.idempotencyKey)) : new Set(),
  // Left-out titles the person had approved one by one. A title left out since then loses its approval.
  picked: preview?.approvedAt ? new Set(listActionsByStatus(preview.id, "pending", { released: true }).filter((action) => action.payload?.leftOutTitle).map((action) => action.idempotencyKey)) : new Set(),
  rejected: preview ? new Set(listRejectedKeys(preview.id)) : new Set(),
});

// The newest push out preview of the run, current or retired (a reopened run keeps its rejected choices from it).
const latestPushOutPreview = (runId) => listPreviews(runId).filter((preview) => preview.stage === "push_out").at(-1) || null;

async function buildPushOutPreview(runId, deps, carried = decisionsOf(getCurrentPreview(runId, "push_out") || latestPushOutPreview(runId))) {
  const { preview } = await createPlannedPreview(runId, "push_out", deps);
  if (carried.rejected?.size) rejectPendingByKeys(preview.id, carried.rejected);
  if (carried.approved?.size) {
    const ids = listActionsByStatus(preview.id, "pending").filter((action) => carried.approved.has(action.idempotencyKey)
      && (!action.payload?.leftOutTitle || carried.picked?.has(action.idempotencyKey))).map((action) => action.id);
    if (ids.length) approvePreviewSelection(preview.id, { actionIds: ids });
  }
  return getPreview(preview.id);
}

// Drift found on resume or mid-apply: settle in-flight writes by readback, void
// the old preview, rescan only the drifted servers' units, then build a new one.
async function replanAfterDrift(runId, stage, previous, drift, deps) {
  let carried = null;
  if (previous) {
    await reconcileInFlightActions({ previewId: previous.id, handlers: deps.handlers[stage], ctx: { runId, stage }, graceMs: deps.inFlightGraceMs, sleep: deps.sleep });
    if (stage === "push_out") carried = decisionsOf(getPreview(previous.id));
    markPreviewStale(previous.id);
  }
  // Rescan the drifted units plus every server this preview already wrote to.
  const written = previous ? connectionsWithWrites(previous.id) : [];
  const rescan = new Map((drift?.units || []).map((unit) => [`${unit.connectionId}${unit.libraryId}`, unit]));
  for (const unit of getScanUnits(runId)) if (written.includes(unit.connectionId)) rescan.set(`${unit.connectionId}${unit.libraryId}`, unit);
  if (rescan.size) {
    const units = [...rescan.values()].map(({ connectionId, libraryId }) => ({ connectionId, libraryId }));
    resetScanUnits(runId, units);
    await runScanStage(scanArgs(runId, deps, units));
  }
  if (await deps.isCancelled()) return { status: "cancelled" };
  // Push out is planned on Review: a rebuilt preview keeps the approvals of the writes it still plans.
  const result = stage === "push_out"
    ? { status: "preview_ready", rebuilt: true, previewId: (await buildPushOutPreview(runId, deps, carried || { approved: new Set(), rejected: new Set() })).id }
    : await buildStagePreview(runId, stage, deps, { rebuilt: true });
  return { ...result, drift: { plekt: Boolean(drift?.plekt), connectionIds: drift?.connectionIds || [] } };
}

/**
 * Entry point for one background job: runs `stage` of run `runId`. Starting a stage bumps
 * the run's lease epoch, which fences out any older worker still executing it.
 */
export async function runWizardStage(args, deps) {
  const epoch = acquireWizardLease(args.runId, deps.owner || "");
  if (!epoch) return { status: "inactive" };
  try {
    return await withWizardLease(args.runId, epoch, async () => {
      try {
        return await runStageUnderLease(args, deps);
      } catch (error) {
        // A stage that throws must not leave the run "running" (the panel would show it as busy forever):
        // the current stage is marked failed so it can be resumed. Fenced, so a replaced worker writes nothing.
        if (error?.code !== "LEASE_LOST") {
          try {
            const run = getWizardRun(args.runId);
            if (run?.active && run.stage === args.stage && ["queued", "running"].includes(run.stageStatus)) setWizardStageStatus(args.runId, "failed", error?.message || String(error));
          } catch { /* lease lost meanwhile */ }
        }
        throw error;
      }
    });
  } catch (error) {
    if (error?.code === "LEASE_LOST") return { status: getWizardRun(args.runId)?.active ? "lease_lost" : "cancelled" };
    throw error;
  }
}

async function runStageUnderLease({ runId, stage, mode = "preview" }, deps) {
  const run = getWizardRun(runId);
  if (!run?.active) return { status: "inactive" };
  // Review decisions may run at any stage of an active run (one stage job at a time). A `prepare` job
  // (step 7) applies the decisions and then rebuilds push out's preview, which Review decides on.
  if (stage === "review" && mode === "retry") return runRetryFailed(runId, deps);
  if (stage === "review") return runReviewDecisions(runId, deps, { prepare: mode === "prepare" });
  if (stage !== run.stage) return { status: "wrong_stage", expected: run.stage };
  if (stage === "scan") return runScan(runId, deps);
  if (!deps.handlers?.[stage]) throw wizardError(`The ${stage} stage is not available yet.`, "STAGE_NOT_AVAILABLE");
  setWizardStageStatus(runId, "running");
  let current = getCurrentPreview(runId, stage);
  const auto = await applyAutoActions(runId, stage, current, deps);
  if (auto?.status === "cancelled") { setWizardStageStatus(runId, "idle"); return auto; }
  const drift = current ? await detectPreviewDrift({ preview: current, deps }) : null;
  if (drift) {
    const replanned = await replanAfterDrift(runId, stage, current, drift, deps);
    // Push out never asks for approval at its own stage: a rebuilt preview goes back to Review to be decided there.
    if (stage === "push_out") return pushOutBackToReview(runId, replanned);
    return replanned;
  }
  if (stage === "push_out" && mode !== "apply") {
    // Push out only applies. A preview request here (for example after a restart) re-plans it on Review.
    const built = await buildPushOutPreview(runId, deps);
    return pushOutBackToReview(runId, { status: "preview_ready", previewId: built.id });
  }
  if (mode !== "apply") {
    // A fully processed preview with failures is replaced, so failed items are planned again.
    if (current && !listActionsByStatus(current.id, "pending").length && !listActionsByStatus(current.id, "in_flight").length && listActionsByStatus(current.id, "failed").length) {
      markPreviewStale(current.id);
      current = null;
    }
    if (current) { setWizardStageStatus(runId, "awaiting_approval"); return { status: "preview_ready", rebuilt: false, previewId: current.id }; }
    const unfinished = await resetDriftedScanUnits(runId, deps);
    if (unfinished.length) await runScanStage(scanArgs(runId, deps, unfinished));
    return buildStagePreview(runId, stage, deps);
  }
  // Push out has no approval of its own (step 7): nothing approved on Review means nothing is written.
  if (!current?.approvedAt && stage === "push_out") return finishPushOut(runId, { status: "nothing_approved", previewId: current?.id || "" });
  if (!current?.approvedAt) { setWizardStageStatus(runId, "awaiting_approval"); return { status: "needs_approval", previewId: current?.id || "" }; }
  const result = await applyPreviewActions({
    runId, preview: current, handlers: deps.handlers[stage], ctx: { runId, stage, preview: current }, isCancelled: deps.isCancelled,
    batchSize: deps.batchSize, log: deps.log, inFlightGraceMs: deps.inFlightGraceMs, sleep: deps.sleep,
    revisionDrifted: async (action) => {
      const preview = getPreview(current.id);
      if (Number(deps.readRevision()) === preview.plektRevision) return false;
      const scoped = deps.handlers[stage].stateToken;
      if (deps.handlers[stage].itemScopedDrift === true) { adoptRevision(current.id, deps); return false; }
      if (typeof scoped !== "function" || !action || itemChanged(scoped, action)) return true;
      adoptRevision(current.id, deps);
      return false;
    },
    checkDrift: async (batch) => detectPreviewDrift({
      preview: getPreview(current.id), deps, connectionIds: [...new Set(batch.map((action) => action.connectionId).filter(Boolean))],
    }),
  });
  if (result.status === "drift") {
    const fresh = getPreview(current.id);
    const full = await detectPreviewDrift({ preview: fresh, deps }) || { plekt: false, units: [], connectionIds: [] };
    const replanned = { ...(await replanAfterDrift(runId, stage, fresh, full, deps)), applied: result };
    return stage === "push_out" && replanned.status === "preview_ready" ? pushOutBackToReview(runId, replanned) : replanned;
  }
  if (result.status === "cancelled") { setWizardStageStatus(runId, "idle"); return result; }
  // Partial approval: actions still held keep the stage open until they are approved and applied.
  // A Fix match or merge nobody has decided yet ("decision") keeps the stage open like a held action.
  const stageCounts = actionCounts(runId, stage)[stage] || {};
  const held = (stageCounts.held || 0) + (stageCounts.decision || 0);
  if (stage === "push_out") return finishPushOut(runId, { ...result, ...(held ? { held } : {}) });
  if (held) { setWizardStageStatus(runId, "awaiting_approval"); return { ...result, status: "partial", held }; }
  setWizardStage(runId, stage, "done");
  return result;
}

// Push out is finished once its approved writes ran; anything not approved is recorded as not applied (Summary).
function finishPushOut(runId, result) {
  finishStageUnapplied(runId, "push_out");
  setWizardStage(runId, "push_out", "done", { expectStage: "push_out" });
  return result;
}

// A push out preview that must be decided again (drift) goes back to Review, where the decision is made.
function pushOutBackToReview(runId, result) {
  setWizardStage(runId, "review", "awaiting_approval", { expectStage: "push_out" });
  return { ...result, status: "review_again" };
}

// Bulk review decisions: the approved "review" preview is applied by the same executor as every
// other stage, so claims, readback, lease fencing, cancel and resume behave identically. Plekt's
// revision is not compared here: a decision is the user's own, and normal sync moves it constantly.
// Step 7: Review stays open for decisions. With `prepare`, the push out preview is rebuilt after the decisions
// so that every write it will make is listed on Review, where it is approved.
async function runReviewDecisions(runId, deps, { prepare = false } = {}) {
  const inReviewStage = getWizardRun(runId)?.stage === "review";
  const current = getCurrentPreview(runId, "review");
  if (inReviewStage) setWizardStageStatus(runId, "running");
  if (current?.approvedAt) {
    if (!deps.handlers?.review) throw wizardError("The review stage is not available yet.", "STAGE_NOT_AVAILABLE");
    // Decisions made while another stage is current leave that stage's own status untouched.
    const result = await applyPreviewActions({
      runId, preview: current, handlers: deps.handlers.review, ctx: { runId, stage: "review", preview: current }, isCancelled: deps.isCancelled,
      batchSize: deps.batchSize, log: deps.log, inFlightGraceMs: deps.inFlightGraceMs, sleep: deps.sleep,
    });
    if (!inReviewStage) return result;
    if (result.status === "cancelled") { setWizardStageStatus(runId, "idle"); return result; }
    if (prepare) await rebuildPushOutOnReview(runId, deps);
    setWizardStageStatus(runId, "awaiting_approval");
    return result;
  }
  if (!inReviewStage) return { status: "nothing_to_do" };
  if (prepare) {
    if (await deps.isCancelled()) { setWizardStageStatus(runId, "idle"); return { status: "cancelled" }; }
    await rebuildPushOutOnReview(runId, deps);
  }
  setWizardStageStatus(runId, "awaiting_approval");
  return { status: "nothing_to_do" };
}

// Plans push out from fresh server state: scan units whose server changed (for example by earlier writes)
// are read again first, the same as a push out preview does.
async function rebuildPushOutOnReview(runId, deps) {
  if (!deps.handlers?.push_out) return null;
  const unfinished = await resetDriftedScanUnits(runId, deps);
  if (unfinished.length) await runScanStage(scanArgs(runId, deps, unfinished));
  return buildPushOutPreview(runId, deps);
}

// Summary "Retry failed writes" (step 7d): plans push out again from fresh server state and keeps only the failed writes that
// are safe to repeat, approved. Everything else in the rebuilt preview is dropped (not part of the retry). The run waits on
// Review; Push out then applies them with the usual recheck and readback, so a write that already landed is skipped.
async function runRetryFailed(runId, deps) {
  if (getWizardRun(runId)?.stage !== "review") return { status: "wrong_stage", expected: getWizardRun(runId)?.stage || "" };
  setWizardStageStatus(runId, "running");
  const keys = idempotencyKeysOf(retryableActionIds(runId));
  if (await deps.isCancelled()) { setWizardStageStatus(runId, "idle"); return { status: "cancelled" }; }
  const preview = await rebuildPushOutOnReview(runId, deps);
  let kept = 0;
  if (preview) {
    const ids = [];
    const planned = listActionsByStatus(preview.id, "pending");
    settleFailedWritesNotPlanned(runId, planned.map((action) => action.idempotencyKey));
    for (const action of planned) {
      if (keys.has(action.idempotencyKey) && !action.payload?.leftOutTitle) ids.push(action.id); else skipWizardAction(action.id, "not_in_retry");
    }
    if (ids.length) approvePreviewSelection(preview.id, { actionIds: ids });
    kept = ids.length;
  }
  setWizardStageStatus(runId, "awaiting_approval");
  return { status: "retry_ready", previewId: preview?.id || "", retrying: kept, requested: keys.size };
}

async function runScan(runId, deps) {
  setWizardStageStatus(runId, "running");
  await resetDriftedScanUnits(runId, deps);
  const result = await runScanStage(scanArgs(runId, deps));
  if (result.status === "cancelled") { setWizardStageStatus(runId, "idle"); return result; }
  if (result.status === "failed") {
    setWizardStageStatus(runId, "failed", "No selected server could be scanned completely.");
    return result;
  }
  const plektRevision = Number(deps.readRevision());
  setWizardStage(runId, "scan", "done", { plektRevision, snapshot: { plektRevision, builtAt: Date.now(), included: result.included, excluded: result.excluded, counts: result.counts } });
  return result;
}

// `selection` ({ actionIds, connectionIds }) approves only those actions of a preview; the rest
// stay held, and the preview stays current so they can be approved later in the same run.
export function approveWizardPreview(runId, previewId, selection = null) {
  const run = getWizardRun(runId);
  const preview = getPreview(previewId);
  // Push out's preview is decided on the Review stage (step 7): it is built while Review is open.
  const stageOk = preview?.stage === run?.stage || (run?.stage === "review" && preview?.stage === "push_out");
  if (!run?.active || !preview || preview.runId !== runId || preview.status !== "current" || !stageOk) {
    throw wizardError("That preview is no longer current; run the preview again.", "PREVIEW_STALE");
  }
  if (selection && (selection.actionIds?.length || selection.connectionIds?.length)) {
    if (approvePreviewSelection(previewId, selection) == null) throw wizardError("That preview is no longer current; run the preview again.", "PREVIEW_STALE");
  } else approvePreview(previewId);
  return getPreview(previewId);
}

/**
 * Review's per-write decision on push out's current preview: `decision` is approved, held or rejected; the targets are
 * action ids, connection ids and/or idempotency keys (any match). Nothing is written. Returns the number changed.
 */
export function decideWizardPushOut(runId, previewId, decision, selection = {}) {
  const run = getWizardRun(runId);
  const preview = getPreview(previewId);
  if (!run?.active || run.stage !== "review" || !preview || preview.runId !== runId || preview.status !== "current" || preview.stage !== "push_out") {
    throw wizardError("That preview is no longer current; run the preview again.", "PREVIEW_STALE");
  }
  const changed = decidePreviewActions(previewId, decision, selection);
  if (changed == null) throw wizardError("That preview is no longer current; run the preview again.", "PREVIEW_STALE");
  return changed;
}

export function describeWizardRun(runId) {
  const run = getWizardRun(runId);
  if (!run) return null;
  const units = getScanUnits(runId).map(({ connectionId, libraryId, provider, status, cursor, itemCount, attempts, error }) =>
    ({ connectionId, libraryId, provider, status, cursor, itemCount, attempts, error }));
  // The stored unresolved sample (up to 1,000 items) is paged through GET .../actions, not repeated here.
  const previews = listPreviews(runId).map(({ fingerprints, summary, ...rest }) => {
    const { unresolved, unresolvedTitles, notOnServer, ...kept } = summary || {};
    return { ...rest, summary: { ...kept, unresolvedStored: Array.isArray(unresolved) ? unresolved.length : 0, unresolvedTitlesStored: Array.isArray(unresolvedTitles) ? unresolvedTitles.length : 0, notOnServerStored: Array.isArray(notOnServer) ? notOnServer.length : 0 } };
  });
  // Display summary: a server still being scanned is `pending`, not excluded (later stages stay strict).
  // sentToReview: pull in's automatic Manual Review queueing for the whole run. pendingReviews: Full Sync
  // reviews still pending (any run), so the left-menu indicator can say Review is waiting (active runs only).
  // Stored summaries of older runs counted auto-queued Review items as "not approved": recompute those counts live.
  const summary = run.summary ? { ...run.summary, notApplied: notAppliedCounts(runId), notAppliedReview: legacyReviewNotAppliedCounts(runId) } : run.summary;
  const lockedIn = listLockedDecisions(runId);
  return { ...run, summary, scan: { units, ...scanProgressSummary(runId, run) }, previews, actions: actionCounts(runId), sentToReview: reviewQueueSummary(runId),
    ...(lockedIn.length ? { lockedIn } : {}),
    ...(run.stage === "completed" || run.stage === "push_out" || run.stage === "review" ? { issueCounts: listSummaryIssues(runId, { limit: 1 }).counts } : {}),
    ...(run.active ? { pendingReviews: listPendingWizardReviews().length } : {}) };
}

const FINISHABLE_STAGES = ["pull_in", "push_out", "trackers"];

/**
 * Explicit "finish stage": completes the current stage even though some actions were never approved or run.
 * Those actions stay unsent and are recorded as not approved (code not_applied) for the Summary, so pending work never blocks the
 * run. The caller refuses this while a stage job is queued or running.
 */
export function finishWizardStage(runId) {
  const run = getWizardRun(runId);
  if (!run?.active) throw wizardError("This run is not active.", "RUN_NOT_ACTIVE");
  if (!FINISHABLE_STAGES.includes(run.stage)) throw wizardError(`The ${run.stage} stage has nothing to finish.`, "STAGE_NOT_FINISHABLE", 400);
  if (["queued", "running"].includes(run.stageStatus)) throw wizardError("A batch is running; wait for it or cancel it first.", "STAGE_RUNNING");
  const notApplied = finishStageUnapplied(runId, run.stage);
  setWizardStage(runId, run.stage, "done", { expectStage: run.stage });
  return { run: getWizardRun(runId), notApplied };
}

export function completeWizardRun(runId) {
  const run = getWizardRun(runId);
  const summary = { actions: actionCounts(runId), notApplied: notAppliedCounts(runId), notAppliedReview: legacyReviewNotAppliedCounts(runId), sentToReview: reviewQueueSummary(runId), scan: scanSummary(runId), completedAt: Date.now() };
  return setWizardStage(runId, "completed", "completed", { summary }) ? getWizardRun(runId) : run;
}
