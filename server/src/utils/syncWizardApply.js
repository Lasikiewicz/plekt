import {
  adoptPreviewRevision, assertWizardLease, isWizardRunActive, listActionsByStatus, markActionInFlight, nextPendingActions, setActionStatus,
} from "./syncWizardStore.js";

export const APPLY_BATCH_SIZE = 25;

// Handlers are injected so Steps 3 to 5 own the real pull-in, push and tracker
// writes. Contract (all async, all may throw):
//   recheck(action, ctx) -> { drift: true } | { skip: true, reason } | { ok: true }
//   apply(action, ctx)   -> { outcome?, plektRevision? }   (the only call that writes)
//   readback(action, ctx)-> { applied: true|false|null, outcome? }  (null = cannot tell)
// A handler may also supply applyBatch(actions, ctx) -> [{ outcome? } | { error }] and
// readbackBatch(actions, ctx) -> [readback result], with an optional groupSize. The executor then groups the
// approved, rechecked pending actions into one provider request of up to groupSize items (trackers).

// An action left in_flight means a worker stopped between "about to write" and
// "outcome recorded". Readback decides: applied -> succeeded, not applied ->
// pending (retried exactly once more, idempotency key unchanged), unknown ->
// failed so it is surfaced and never blindly repeated.
//
// A write started by a worker that has since been replaced may still be landing, so an
// "not applied" answer for a young in-flight action is only trusted after the grace period
// (the worker that claimed it is fenced and cannot start another write).
export const IN_FLIGHT_GRACE_MS = 30_000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function reconcileInFlightActions({ previewId, handlers, ctx, graceMs = IN_FLIGHT_GRACE_MS, sleep = defaultSleep, auto = null }) {
  const result = { succeeded: 0, requeued: 0, failed: 0 };
  for (const action of listActionsByStatus(previewId, "in_flight", { auto })) {
    let state = null;
    try { state = await handlers.readback(action, ctx); } catch { state = null; }
    const age = Date.now() - action.updatedAt;
    if (state?.applied === false && age < graceMs) {
      await sleep(graceMs - age);
      try { state = await handlers.readback(action, ctx); } catch { state = null; }
    }
    if (state?.applied === true) {
      setActionStatus(action.id, "succeeded", { outcome: state.outcome ?? { reconciled: true } });
      result.succeeded += 1;
    } else if (state?.applied === false) {
      // Back to pending without erasing the attempt count.
      setActionStatus(action.id, "pending", { outcome: null });
      result.requeued += 1;
    } else {
      setActionStatus(action.id, "failed", { error: "in_flight_unverified" });
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Bounded, checkpointed apply of one approved preview. Every batch re-checks
 * for drift first; every write is preceded by an atomic pending -> in_flight
 * claim and followed by a readback before it counts as succeeded.
 * Returns { status: "done" | "cancelled" | "drift", ... }.
 *
 * `auto: true` runs only the stage's automatic actions (AUTO_ACTION_KINDS, no approval needed); otherwise
 * only approved actions of every other kind run.
 */
export async function applyPreviewActions({
  runId, preview, handlers, ctx = {}, checkDrift = async () => null, revisionDrifted = async () => false, isCancelled = async () => false,
  batchSize = APPLY_BATCH_SIZE, log = () => {}, inFlightGraceMs = IN_FLIGHT_GRACE_MS, sleep = defaultSleep, auto = false,
}) {
  const stopped = async () => !isWizardRunActive(runId) || await isCancelled();
  const totals = { succeeded: 0, failed: 0, skipped: 0 };
  const reconciled = await reconcileInFlightActions({ previewId: preview.id, handlers, ctx, graceMs: inFlightGraceMs, sleep, auto: auto ? true : null });
  for (;;) {
    if (await stopped()) return { status: "cancelled", ...totals, reconciled };
    const batch = nextPendingActions(preview.id, Math.max(1, (auto ? 0 : handlers.groupSize) || batchSize), { auto });
    if (!batch.length) return { status: "done", ...totals, reconciled };
    const drift = await checkDrift(batch);
    if (drift) return { status: "drift", drift, ...totals, reconciled };
    if (handlers.applyBatch && !auto) {
      const outcome = await applyGrouped({ batch, handlers, ctx, preview, totals, stopped, revisionDrifted, log });
      if (outcome) return { ...outcome, ...totals, reconciled };
      continue;
    }
    for (const action of batch) {
      if (await stopped()) return { status: "cancelled", ...totals, reconciled };
      // Immediately before each write: Plekt must still be at the previewed revision.
      if (await revisionDrifted(action)) return { status: "drift", drift: { plekt: true, action: action.id, connectionIds: [] }, ...totals, reconciled };
      let check;
      try { check = await handlers.recheck(action, ctx); } catch (error) {
        setActionStatus(action.id, "failed", { error: `recheck_failed: ${error?.message || error}` });
        totals.failed += 1;
        continue;
      }
      if (check?.drift) return { status: "drift", drift: { action: action.id, connectionIds: [action.connectionId] }, ...totals, reconciled };
      if (check?.skip) {
        setActionStatus(action.id, "skipped", { error: String(check.reason || "skipped") });
        totals.skipped += 1;
        continue;
      }
      if (!markActionInFlight(action.id)) continue;
      try {
        assertWizardLease(); // the last check before the only call that writes to a provider
        const applied = await handlers.apply(action, ctx);
        const readback = await handlers.readback(action, ctx);
        if (readback?.applied === true) {
          setActionStatus(action.id, "succeeded", { outcome: { ...(applied?.outcome || {}), ...(readback.outcome || {}) } });
          totals.succeeded += 1;
          // The wizard's own write moves Plekt's revision; adopt it so it is not
          // mistaken for outside drift. Other writes still show as drift.
          if (Number.isFinite(applied?.plektRevision)) adoptPreviewRevision(preview.id, applied.plektRevision);
        } else {
          setActionStatus(action.id, "failed", { error: readback?.applied === false ? "readback_mismatch" : "readback_unavailable" });
          totals.failed += 1;
        }
      } catch (error) {
        setActionStatus(action.id, "failed", { error: String(error?.message || error) });
        totals.failed += 1;
        log(`Wizard action ${action.idempotencyKey} failed: ${error?.message || error}`);
      }
    }
  }
}

// Grouped apply: every action is rechecked and claimed in flight first, then one handler call writes the
// group, then one handler call reads it back; each action settles on its own outcome.
async function applyGrouped({ batch, handlers, ctx, preview, totals, stopped, revisionDrifted, log }) {
  const ready = [];
  for (const action of batch) {
    if (await stopped()) return { status: "cancelled" };
    if (await revisionDrifted(action)) return { status: "drift", drift: { plekt: true, action: action.id, connectionIds: [] } };
    let check;
    try { check = await handlers.recheck(action, ctx); } catch (error) {
      setActionStatus(action.id, "failed", { error: `recheck_failed: ${error?.message || error}` });
      totals.failed += 1;
      continue;
    }
    if (check?.drift) return { status: "drift", drift: { action: action.id, connectionIds: [action.connectionId] } };
    if (check?.skip) { setActionStatus(action.id, "skipped", { error: String(check.reason || "skipped") }); totals.skipped += 1; continue; }
    if (markActionInFlight(action.id)) ready.push(action);
  }
  if (!ready.length) return null;
  let results;
  try {
    assertWizardLease(); // the last check before the only call that writes to a provider
    results = await handlers.applyBatch(ready, ctx);
  } catch (error) {
    if (error?.code === "LEASE_LOST") throw error;
    results = ready.map(() => ({ error: String(error?.message || error) }));
    log(`Wizard group failed: ${error?.message || error}`);
  }
  const applied = ready.filter((_, index) => !results[index]?.error);
  ready.forEach((action, index) => {
    if (!results[index]?.error) return;
    setActionStatus(action.id, "failed", { error: String(results[index].error) });
    totals.failed += 1;
  });
  if (!applied.length) return null;
  let readbacks;
  try { readbacks = await handlers.readbackBatch(applied, ctx); } catch { readbacks = applied.map(() => ({ applied: null })); }
  applied.forEach((action, index) => {
    const readback = readbacks[index];
    if (readback?.applied === true) {
      setActionStatus(action.id, "succeeded", { outcome: { ...(results[ready.indexOf(action)]?.outcome || {}), ...(readback.outcome || {}) } });
      totals.succeeded += 1;
    } else {
      setActionStatus(action.id, "failed", { error: readback?.applied === false ? "readback_mismatch" : "readback_unavailable" });
      totals.failed += 1;
    }
  });
  return null;
}
