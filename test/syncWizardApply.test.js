import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter, makeDeps, movies, scopeOf } from "./syncWizardHelpers.js";

makeTempDataDir("plekt-sync-wizard-apply-");
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage, approveWizardPreview } = await import("../server/src/utils/syncWizardEngine.js");
test.after(() => db.close());

// A fake provider world: apply flips an item to watched in the same data the
// scan adapter reads, so rescans see the wizard's own writes.
function world() {
  const libraries = { a: movies("a", 1, 5), b: movies("b", 1, 1) };
  const writes = [];
  const find = (id) => Object.values(libraries).flat().find((item) => item.id === id);
  const handlers = {
    buildPreview: async ({ inventories }) => ({
      actions: inventories.flatMap((inv) => inv.records.filter((r) => r.kind === "playstate" && r.state === "unwatched")
        .map((r) => ({ key: `${inv.connectionId}:${r.itemId}`, connectionId: inv.connectionId, kind: "mark_watched", payload: { itemId: r.itemId } }))),
      summary: { total: inventories.reduce((n, inv) => n + inv.records.length, 0) },
    }),
    recheck: async (action) => (find(action.payload.itemId).state === "watched" ? { skip: true, reason: "already_watched" } : { ok: true }),
    apply: async (action) => { writes.push(action.idempotencyKey); find(action.payload.itemId).state = "watched"; return { outcome: { wrote: true } }; },
    readback: async (action) => ({ applied: find(action.payload.itemId).state === "watched" }),
  };
  return { libraries, writes, handlers, find };
}

async function prepared(opts = {}) {
  const w = world();
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const prints = { a: "a1", b: "b1" };
  const ctx = makeDeps({ adapters: { plex: fakeAdapter({ libraries: w.libraries }) }, handlers: { pull_in: w.handlers },
    fingerprint: async ({ libraryId }) => prints[libraryId], ...opts });
  await runWizardStage({ runId: run.id, stage: "scan" }, ctx.deps);
  assert.ok(store.setWizardStage(run.id, "pull_in", "queued"));
  const preview = await runWizardStage({ runId: run.id, stage: "pull_in" }, ctx.deps);
  assert.equal(preview.status, "preview_ready");
  return { ...w, ...ctx, prints, run, previewId: preview.previewId };
}
const statuses = (previewId) => Object.fromEntries(["pending", "in_flight", "succeeded", "failed", "skipped"].map((s) => [s, store.listActionsByStatus(previewId, s).length]));
const end = (run) => store.cancelWizardRun(run.id);

test("the preview records its Plekt revision and per-target fingerprints and must be approved before any write", async () => {
  const t = await prepared();
  const preview = store.getPreview(t.previewId);
  assert.equal(preview.plektRevision, 1);
  assert.deepEqual(preview.fingerprints.map((f) => `${f.libraryId}:${f.fingerprint}`), ["a:a1", "b:b1"]);
  assert.equal(statuses(t.previewId).pending, 6);
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "awaiting_approval");
  const blocked = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps);
  assert.equal(blocked.status, "needs_approval");
  assert.equal(t.writes.length, 0);
  approveWizardPreview(t.run.id, t.previewId);
  const done = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps);
  assert.equal(done.status, "done");
  assert.equal(done.succeeded, 6);
  assert.equal(new Set(t.writes).size, 6, "one write per action");
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "done");
  end(t.run);
});

test("a stage without registered handlers is not available", async () => {
  const t = await prepared();
  store.setWizardStage(t.run.id, "pull_in", "done");
  store.setWizardStage(t.run.id, "push_out", "queued");
  await assert.rejects(runWizardStage({ runId: t.run.id, stage: "push_out" }, t.deps), { code: "STAGE_NOT_AVAILABLE" });
  end(t.run);
});

test("restart mid-batch: a new executor from stored state finishes with no duplicate or lost writes", async () => {
  const t = await prepared({ batchSize: 2 });
  approveWizardPreview(t.run.id, t.previewId);
  let stopAfter = 3;
  const first = { ...t.deps, isCancelled: async () => t.writes.length >= stopAfter };
  const part = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, first);
  assert.equal(part.status, "cancelled");
  assert.equal(t.writes.length, 3);
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "idle");
  assert.deepEqual([statuses(t.previewId).succeeded, statuses(t.previewId).pending], [3, 3]);
  // "Restart": brand new deps and executor, only the stored run state survives.
  const second = makeDeps({ adapters: { plex: fakeAdapter({ libraries: t.libraries }) }, handlers: { pull_in: t.handlers }, fingerprint: async ({ libraryId }) => t.prints[libraryId], batchSize: 2 });
  second.world.revision = 1;
  const done = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, second.deps);
  assert.equal(done.status, "done");
  assert.equal(t.writes.length, 6);
  assert.equal(new Set(t.writes).size, 6);
  assert.equal(statuses(t.previewId).succeeded, 6);
  end(t.run);
});

test("in_flight actions are reconciled by readback on resume: applied, not applied, and unknown", async () => {
  const t = await prepared();
  approveWizardPreview(t.run.id, t.previewId);
  const [applied, notApplied, unknown] = store.nextPendingActions(t.previewId, 3);
  for (const action of [applied, notApplied, unknown]) assert.ok(store.markActionInFlight(action.id));
  t.find(applied.payload.itemId).state = "watched"; // the write landed before the crash
  const handlers = { ...t.handlers, readback: async (action, ctx) => (action.id === unknown.id ? { applied: null } : t.handlers.readback(action, ctx)) };
  const deps = { ...t.deps, handlers: { pull_in: handlers } };
  const done = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, deps);
  assert.equal(done.status, "done");
  assert.deepEqual(done.reconciled, { succeeded: 1, requeued: 1, failed: 1 });
  const byId = Object.fromEntries(["succeeded", "failed"].flatMap((s) => store.listActionsByStatus(t.previewId, s).map((a) => [a.id, a])));
  assert.equal(byId[applied.id].status, "succeeded");
  assert.equal(byId[unknown.id].status, "failed");
  assert.equal(byId[unknown.id].error, "in_flight_unverified");
  assert.equal(byId[notApplied.id].status, "succeeded");
  assert.ok(!t.writes.includes(applied.idempotencyKey), "an applied in-flight write is never repeated");
  assert.ok(!t.writes.includes(unknown.idempotencyKey), "an unverifiable write is never blindly repeated");
  assert.equal(t.writes.filter((k) => k === notApplied.idempotencyKey).length, 1);
  assert.equal(store.listActionsByStatus(t.previewId, "failed").length, 1);
  end(t.run);
});

test("a failed readback is a failure, a recheck skip is a skip, and neither is retried", async () => {
  const t = await prepared();
  approveWizardPreview(t.run.id, t.previewId);
  const target = store.nextPendingActions(t.previewId, 1)[0];
  const handlers = { ...t.handlers,
    apply: async (action) => { t.writes.push(action.idempotencyKey); return {}; }, // never flips state
    recheck: async (action) => (action.id === target.id ? { ok: true } : { skip: true, reason: "target_changed" }) };
  const done = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, { ...t.deps, handlers: { pull_in: handlers } });
  assert.equal(done.status, "done");
  assert.deepEqual([done.failed, done.skipped, done.succeeded], [1, 5, 0]);
  assert.equal(store.listActionsByStatus(t.previewId, "failed")[0].error, "readback_mismatch");
  assert.deepEqual(t.writes, [target.idempotencyKey]);
  end(t.run);
});

test("Plekt revision drift on resume voids the preview and builds a new unapproved one; no writes", async () => {
  const t = await prepared();
  approveWizardPreview(t.run.id, t.previewId);
  t.world.revision = 2; // a webhook or scheduled sync changed Plekt
  const result = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps);
  assert.equal(result.status, "preview_ready");
  assert.equal(result.rebuilt, true);
  assert.equal(result.drift.plekt, true);
  assert.equal(t.writes.length, 0);
  assert.equal(store.getPreview(t.previewId).status, "stale");
  assert.equal(statuses(t.previewId).pending, 0);
  const fresh = store.getCurrentPreview(t.run.id, "pull_in");
  assert.notEqual(fresh.id, t.previewId);
  assert.equal(fresh.plektRevision, 2);
  assert.equal(fresh.approvedAt, null);
  assert.throws(() => approveWizardPreview(t.run.id, t.previewId), { code: "PREVIEW_STALE" });
  const needs = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps);
  assert.equal(needs.status, "needs_approval");
  approveWizardPreview(t.run.id, fresh.id);
  const done = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps);
  assert.equal(done.status, "done");
  assert.equal(t.writes.length, 6);
  end(t.run);
});

test("server state drift rescans only the drifted library and rebuilds the preview from it", async () => {
  const fetched = [];
  const w = world();
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const prints = { a: "a1", b: "b1" };
  const ctx = makeDeps({ adapters: { plex: fakeAdapter({ libraries: w.libraries, onFetch: (f) => fetched.push(f.libraryId) }) },
    handlers: { pull_in: w.handlers }, fingerprint: async ({ libraryId }) => prints[libraryId] });
  await runWizardStage({ runId: run.id, stage: "scan" }, ctx.deps);
  store.setWizardStage(run.id, "pull_in", "queued");
  const first = await runWizardStage({ runId: run.id, stage: "pull_in" }, ctx.deps);
  approveWizardPreview(run.id, first.previewId);
  w.libraries.b.push({ id: "bnew", state: "unwatched" }); // someone added an unwatched item on the server
  prints.b = "b2";
  fetched.length = 0;
  const result = await runWizardStage({ runId: run.id, stage: "pull_in", mode: "apply" }, ctx.deps);
  assert.equal(result.status, "preview_ready");
  assert.deepEqual(result.drift.connectionIds, ["p1"]);
  assert.deepEqual([...new Set(fetched)], ["b"], "only the drifted library is rescanned");
  assert.equal(w.writes.length, 0);
  const rebuilt = store.listActionsByStatus(result.previewId, "pending").map((a) => a.payload.itemId);
  assert.ok(rebuilt.includes("bnew"));
  assert.equal(store.getPreview(result.previewId).fingerprints.find((f) => f.libraryId === "b").fingerprint, "b2");
  store.cancelWizardRun(run.id);
});

test("the wizard's own writes are adopted, but an outside change mid-apply stops and replans without repeating writes", async () => {
  const t = await prepared({ batchSize: 2 });
  approveWizardPreview(t.run.id, t.previewId);
  // Own writes advance Plekt's revision and report it: not drift.
  const own = { ...t.handlers, apply: async (action) => { const r = await t.handlers.apply(action); t.world.revision += 1; return { ...r, plektRevision: t.world.revision }; } };
  let outside = true;
  const handlers = { ...own, apply: async (action) => {
    const r = await own.apply(action);
    if (t.writes.length === 3 && outside) { outside = false; t.world.revision += 1; } // webhook lands after the third write
    return r;
  } };
  const result = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, { ...t.deps, handlers: { pull_in: handlers } });
  assert.equal(result.status, "preview_ready");
  assert.equal(result.rebuilt, true);
  assert.equal(result.applied.status, "drift");
  assert.equal(t.writes.length, 3, "stops before the next write after the outside change");
  assert.equal(new Set(t.writes).size, 3);
  assert.equal(statuses(t.previewId).succeeded, 3);
  const rebuiltKeys = store.listActionsByStatus(result.previewId, "pending").map((a) => a.idempotencyKey);
  assert.equal(rebuiltKeys.length, 3, "already written items are absent from the rebuilt preview");
  assert.ok(rebuiltKeys.every((key) => !t.writes.includes(key)));
  end(t.run);
});

test("cancelling the run mid-apply stops the executor at the next action", async () => {
  const t = await prepared({ batchSize: 3 });
  approveWizardPreview(t.run.id, t.previewId);
  const handlers = { ...t.handlers, apply: async (action) => { const r = await t.handlers.apply(action); if (t.writes.length === 2) store.cancelWizardRun(t.run.id); return r; } };
  const result = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, { ...t.deps, handlers: { pull_in: handlers } });
  assert.equal(result.status, "cancelled");
  assert.equal(t.writes.length, 2);
  assert.equal(store.getWizardRun(t.run.id).stage, "cancelled");
  assert.equal(statuses(t.previewId).in_flight, 0);
});

test("apply fencing: a replaced worker cannot start another write and cannot record an outcome; the new worker settles its in-flight action once", async () => {
  const t = await prepared({ batchSize: 3 });
  approveWizardPreview(t.run.id, t.previewId);
  // The old worker is inside its provider call when a new worker takes over.
  let release;
  const landing = new Promise((resolve) => { release = resolve; });
  let inside;
  const insideCall = new Promise((resolve) => { inside = resolve; });
  let stuck = null;
  const slow = { ...t.handlers, apply: async (action) => {
    if (!stuck) {
      stuck = action;
      inside();
      await landing; // the write lands only after the takeover
      t.find(action.payload.itemId).state = "watched";
      t.writes.push(action.idempotencyKey);
      return {};
    }
    return t.handlers.apply(action);
  } };
  const oldWorker = runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, { ...t.deps, handlers: { pull_in: slow }, owner: "old" });
  await insideCall;
  assert.equal(store.listActionsByStatus(t.previewId, "in_flight").length, 1);
  // New worker: readback says "not applied" at first (the old write has not landed), so it
  // waits out the grace period; the old write lands during that wait.
  const deps = { ...t.deps, owner: "new", inFlightGraceMs: 30_000, sleep: async () => { release(); await new Promise((resolve) => setTimeout(resolve, 20)); } };
  const result = await runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, deps);
  assert.equal(result.status, "done");
  assert.deepEqual(result.reconciled, { succeeded: 1, requeued: 0, failed: 0 });
  assert.equal((await oldWorker).status, "lease_lost");
  assert.equal(t.writes.length, 6);
  assert.equal(new Set(t.writes).size, 6, "no duplicate write");
  assert.equal(statuses(t.previewId).succeeded, 6);
  end(t.run);
});
