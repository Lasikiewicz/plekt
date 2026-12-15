import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter, makeDeps, movies, scopeOf } from "./syncWizardHelpers.js";

const dataDir = makeTempDataDir("plekt-sync-wizard-runs-");
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage, describeWizardRun, completeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
const scanModule = await import("../server/src/utils/syncWizardScan.js");
const { loadScanInventories, scanSummary } = scanModule;
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }, { name: "carol", role: "user", passwordHash: "x" }] }, dataDir);
const users = ["bob", "carol"].map((name) => ({ name, role: "user", dataDir: ensureTenantDataDir(name, dataDir) }));
test.after(() => { closeAllTenantDatabases(); db.close(); });

const libraries = { a: movies("a", 3, 2), b: movies("b", 1, 2) };
const endRun = (run) => { if (store.getWizardRun(run.id)?.active) store.cancelWizardRun(run.id); };

test("run creation validates scope and starts at scope with one unit per library", () => {
  assert.throws(() => store.createWizardRun({ scope: {} }), { code: "INVALID_SCOPE" });
  assert.throws(() => store.createWizardRun({ scope: scopeOf([["p1"]]) }), { code: "INVALID_SCOPE" });
  assert.throws(() => store.createWizardRun({ scope: scopeOf([["p1", "a"], ["p1", "b"]]) }), { code: "INVALID_SCOPE" });
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]), plektRevision: 7 });
  assert.equal(run.stage, "scope");
  assert.equal(run.stageStatus, "done");
  assert.equal(run.plektRevision, 7);
  assert.deepEqual(store.getScanUnits(run.id).map((u) => `${u.connectionId}/${u.libraryId}/${u.status}`), ["p1/a/pending", "p1/b/pending"]);
  endRun(run);
});

test("only one active run per tenant is allowed, enforced by the database", () => {
  const first = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  assert.throws(() => store.createWizardRun({ scope: scopeOf([["p1", "a"]]) }), { code: "RUN_ACTIVE", status: 409 });
  assert.throws(() => db.prepare(`INSERT INTO sync_wizard_runs (id, stage, active, created_at, updated_at) VALUES ('raw', 'scope', 1, 1, 1)`).run(), /UNIQUE/);
  store.cancelWizardRun(first.id);
  const second = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  assert.notEqual(second.id, first.id);
  endRun(second);
});

test("runs are isolated per tenant and each tenant has its own active run", () => {
  const ids = users.map((user) => runWithUserContext(user, () => store.createWizardRun({ scope: scopeOf([[`${user.name}-conn`, "a"]]) }).id));
  for (const [index, user] of users.entries()) {
    runWithUserContext(user, () => {
      assert.equal(store.getActiveWizardRun().id, ids[index]);
      assert.equal(store.getWizardRun(ids[1 - index]), null);
      assert.deepEqual(store.listWizardRuns().map((r) => r.id), [ids[index]]);
      assert.throws(() => store.createWizardRun({ scope: scopeOf([["x", "a"]]) }), { code: "RUN_ACTIVE" });
      store.cancelWizardRun(ids[index]);
    });
  }
  assert.equal(store.getActiveWizardRun()?.id === ids[0] || store.getActiveWizardRun()?.id === ids[1], false);
});

test("scan completes per library, stores complete inventories and moves the run to done", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const { deps } = makeDeps({ adapters: { plex: fakeAdapter({ libraries }) } });
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(result.status, "done");
  const after = store.getWizardRun(run.id);
  assert.equal(after.stageStatus, "done");
  assert.deepEqual(after.snapshot.included, ["p1"]);
  const [inventory] = loadScanInventories(run.id);
  assert.equal(inventory.records.length, 8);
  assert.deepEqual(inventory.libraryIds, ["a", "b"]);
  assert.ok(describeWizardRun(run.id).scan.units.every((unit) => unit.status === "complete" && !("inventory" in unit)));
  endRun(run);
});

test("a restart mid-scan resumes: finished libraries are kept, the interrupted one restarts, nothing partial is used", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const fetches = [];
  const adapter = fakeAdapter({ libraries, pageSize: 1, onFetch: (f) => fetches.push(`${f.libraryId}:${f.state}`) });
  // Stop the first executor after library "a" is stored and library "b" has persisted one page.
  let stopAfterPages = 0;
  const first = makeDeps({ adapters: { plex: adapter }, isCancelled: async () => {
    const unitB = store.getScanUnits(run.id).find((u) => u.libraryId === "b");
    if (unitB.status === "running" && unitB.cursor.cursorOut) stopAfterPages += 1;
    return stopAfterPages > 0;
  } });
  const interrupted = await runWizardStage({ runId: run.id, stage: "scan" }, first.deps);
  assert.equal(interrupted.status, "cancelled");
  const mid = store.getScanUnits(run.id);
  assert.equal(mid.find((u) => u.libraryId === "a").status, "complete");
  const unitB = mid.find((u) => u.libraryId === "b");
  assert.equal(unitB.status, "running");
  assert.equal(unitB.cursor.cursorOut, 1);
  assert.equal(store.getWizardRun(run.id).stageStatus, "idle");
  assert.deepEqual(scanSummary(run.id).included, [], "an incomplete server is never usable");
  fetches.length = 0;
  const second = makeDeps({ adapters: { plex: adapter } });
  const resumed = await runWizardStage({ runId: run.id, stage: "scan" }, second.deps);
  assert.equal(resumed.status, "done");
  assert.ok(fetches.every((f) => f.startsWith("b:")), `library a must not be rescanned: ${fetches}`);
  assert.equal(loadScanInventories(run.id)[0].records.length, 8);
  endRun(run);
});

test("a failing library is retried, then excludes its whole server; other servers continue", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["p2", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const failing = new Set(["b"]);
  const { deps } = makeDeps({ adapters: { plex: fakeAdapter({ libraries, failLibraries: failing }) } });
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(result.status, "done");
  assert.deepEqual(result.included, ["p1"]);
  assert.equal(result.excluded[0].connectionId, "p2");
  assert.deepEqual(loadScanInventories(run.id).map((i) => i.connectionId), ["p1"]);
  const bad = store.getScanUnits(run.id).find((u) => u.libraryId === "b");
  assert.equal(bad.status, "excluded");
  assert.equal(bad.attempts, 3);
  const described = describeWizardRun(run.id).scan;
  assert.deepEqual(described.excluded.map((entry) => entry.connectionId), ["p2"], "a server that failed for good is shown as excluded");
  assert.deepEqual(described.pending, []);
  endRun(run);
});

test("a running scan shows unfinished servers as pending, not excluded; later stages stay strict", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["p2", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "running");
  // Nothing scanned yet: every server is pending, none excluded.
  let described = describeWizardRun(run.id).scan;
  assert.deepEqual(described.excluded, []);
  assert.deepEqual(described.pending.map((entry) => entry.connectionId).sort(), ["p1", "p2"]);
  // p1 done, p2 halfway: p1 included, p2 still pending in the panel.
  store.beginScanUnit(run.id, "p1", "a", "");
  store.completeScanUnit(run.id, "p1", "a", { connectionId: "p1", provider: "plex", records: [] });
  store.beginScanUnit(run.id, "p2", "a", "");
  store.completeScanUnit(run.id, "p2", "a", { connectionId: "p2", provider: "plex", records: [] });
  described = describeWizardRun(run.id).scan;
  assert.deepEqual(described.included, ["p1"]);
  assert.deepEqual(described.excluded, []);
  assert.deepEqual(described.pending.map((entry) => entry.connectionId), ["p2"]);
  // The safety rule is unchanged: the stages' own summary never uses the incomplete server.
  assert.deepEqual(scanSummary(run.id).excluded.map((entry) => entry.connectionId), ["p2"]);
  assert.deepEqual(loadScanInventories(run.id).map((inventory) => inventory.connectionId), ["p1"]);
  // A unit that failed for good excludes its server at once, even while the scan runs.
  store.failScanUnit(run.id, "p2", "b", "boom", { exclude: true });
  described = describeWizardRun(run.id).scan;
  assert.deepEqual(described.excluded, [{ connectionId: "p2", reason: "boom" }]);
  assert.deepEqual(described.pending, []);
  endRun(run);
});

test("a stage that throws is marked failed, so the panel never shows it as running forever", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  store.setWizardStage(run.id, "pull_in", "queued");
  const { deps } = makeDeps({ adapters: {}, handlers: { pull_in: { buildPreview: async () => { throw new Error("boom"); } } } });
  await assert.rejects(runWizardStage({ runId: run.id, stage: "pull_in" }, deps), /boom/);
  const after = store.getWizardRun(run.id);
  assert.deepEqual([after.stage, after.stageStatus, after.error], ["pull_in", "failed", "boom"]);
  endRun(run);
});

test("after the scan stage, an unfinished server is shown as excluded (the scan finished without it)", () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["p2", "a"]]) });
  store.beginScanUnit(run.id, "p1", "a", "");
  store.completeScanUnit(run.id, "p1", "a", { connectionId: "p1", provider: "plex", records: [] });
  store.setWizardStage(run.id, "pull_in", "idle");
  const described = describeWizardRun(run.id).scan;
  assert.deepEqual(described.excluded.map((entry) => entry.connectionId), ["p2"]);
  assert.deepEqual(described.pending, []);
  endRun(run);
});

test("a scan where no server completes fails the stage", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const { deps } = makeDeps({ adapters: { plex: fakeAdapter({ libraries, failLibraries: new Set(["a"]) }) } });
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(result.status, "failed");
  assert.equal(store.getWizardRun(run.id).stageStatus, "failed");
  endRun(run);
});

test("server drift on resume rescans only the drifted library", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const fetches = [];
  const prints = { a: "a1", b: "b1" };
  const adapter = fakeAdapter({ libraries, onFetch: (f) => fetches.push(f.libraryId) });
  const { deps } = makeDeps({ adapters: { plex: adapter }, fingerprint: async ({ libraryId }) => prints[libraryId] });
  await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  fetches.length = 0;
  prints.b = "b2";
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(result.status, "done");
  assert.deepEqual([...new Set(fetches)], ["b"]);
  assert.equal(store.getScanUnits(run.id).find((u) => u.libraryId === "b").fingerprint, "b2");
  endRun(run);
});

test("cancel is terminal and frees the tenant; discard wipes data and refuses with in-flight writes unless forced", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  const preview = store.createPreview(run.id, "pull_in", { plektRevision: 1, actions: [{ key: "k1", connectionId: "p1", kind: "x" }] });
  const [action] = store.nextPendingActions(preview.id, 5);
  assert.ok(store.markActionInFlight(action.id));
  store.cancelWizardRun(run.id);
  assert.equal(store.getWizardRun(run.id).stage, "cancelled");
  assert.equal(store.getActiveWizardRun(), null);
  assert.equal(store.setWizardStage(run.id, "scan", "running"), false, "a cancelled run cannot move");
  assert.throws(() => store.discardWizardRun(run.id), { code: "ACTIONS_IN_FLIGHT" });
  store.discardWizardRun(run.id, { force: true });
  assert.equal(store.getWizardRun(run.id).stage, "discarded");
  assert.equal(store.getScanUnits(run.id).length, 0);
  assert.equal(store.listPreviews(run.id).length, 0);
  const next = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  assert.equal(completeWizardRun(next.id).stage, "completed");
  assert.equal(store.getActiveWizardRun(), null);
});

test("a cancelled run stops a running scan", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const { deps } = makeDeps({ adapters: { plex: fakeAdapter({ libraries, onFetch: () => store.cancelWizardRun(run.id) }) } });
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.ok(["cancelled", "inactive"].includes(result.status));
  assert.equal(store.getWizardRun(run.id).stage, "cancelled");
  assert.ok(store.getScanUnits(run.id).every((u) => u.status !== "complete" || u.libraryId === "a" || u.libraryId === "b"));
});

async function interruptedUnit(libs, afterPage) {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "c"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const live = [];
  const adapter = fakeAdapter({ libraries: libs, pageSize: 2, onFetch: (f) => f.live && live.push(`${f.state}:${f.start}`) });
  const first = makeDeps({ adapters: { plex: adapter }, isCancelled: async () => {
    const unit = store.getScanUnits(run.id)[0];
    return unit.status === "running" && unit.cursor.feed === "played" && unit.cursor.cursorOut >= afterPage;
  } });
  assert.equal((await runWizardStage({ runId: run.id, stage: "scan" }, first.deps)).status, "cancelled");
  return { run, adapter, live };
}

test("restart mid-unit resumes from the last persisted page and replays the stored ones", async () => {
  const libs = { c: movies("c", 7, 0) };
  const { run, adapter, live } = await interruptedUnit(libs, 4);
  assert.deepEqual(live, ["watched:0", "watched:2"], "two pages were fetched before the stop");
  assert.equal(store.loadScanPages(run.id, "p1", "c").size, 2);
  live.length = 0;
  const logs = [];
  const second = makeDeps({ adapters: { plex: adapter } });
  second.deps.log = (message) => logs.push(message);
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, second.deps);
  assert.equal(result.status, "done");
  assert.deepEqual(live.filter((entry) => entry.startsWith("watched")), ["watched:4", "watched:6"], "only pages after the checkpoint are fetched");
  assert.equal(loadScanInventories(run.id)[0].records.length, 7);
  assert.equal(store.loadScanPages(run.id, "p1", "c").size, 0, "stored pages are cleared once the unit completes");
  assert.deepEqual(logs, []);
  endRun(run);
});

test("a total that changed since the checkpoint fails closed and the unit restarts from page one", async () => {
  const libs = { c: movies("c", 7, 0) };
  const { run, adapter, live } = await interruptedUnit(libs, 4);
  libs.c.push({ id: "cnew", state: "watched" }); // the server grew while the worker was down
  live.length = 0;
  const logs = [];
  const second = makeDeps({ adapters: { plex: adapter } });
  second.deps.log = (message) => logs.push(message);
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, second.deps);
  assert.equal(result.status, "done");
  assert.ok(logs.some((message) => /failed closed.*restarting from page one/.test(message)));
  assert.deepEqual(live.filter((entry) => entry.startsWith("watched")).slice(-4), ["watched:0", "watched:2", "watched:4", "watched:6"]);
  const records = loadScanInventories(run.id)[0].records;
  assert.equal(records.length, 8);
  assert.ok(records.some((record) => record.itemId === "cnew"));
  endRun(run);
});

test("stored pages older than the age limit are ignored", async () => {
  const libs = { c: movies("c", 7, 0) };
  const { run } = await interruptedUnit(libs, 4);
  db.prepare("UPDATE sync_wizard_scan_pages SET created_at = created_at - ?").run(store.RESUME_PAGE_MAX_AGE_MS + 1000);
  assert.equal(store.loadScanPages(run.id, "p1", "c").size, 0);
  endRun(run);
});

test("the same native item in two libraries of one server is one item; a state conflict excludes the server", async () => {
  const shared = { id: "shared1", state: "watched" };
  const libs = { x: [...movies("x", 2, 1), shared], y: [shared, { id: "y-only", state: "unwatched" }] };
  const run = store.createWizardRun({ scope: scopeOf([["p1", "x", "y"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const { deps } = makeDeps({ adapters: { plex: fakeAdapter({ libraries: libs }) } });
  assert.equal((await runWizardStage({ runId: run.id, stage: "scan" }, deps)).status, "done");
  const [inventory] = loadScanInventories(run.id);
  const ids = inventory.records.filter((r) => r.kind === "playstate").map((r) => r.itemId);
  assert.equal(ids.length, new Set(ids).size, "no item is counted twice");
  assert.equal(ids.length, 5);
  assert.deepEqual(inventory.libraryIds.sort(), ["x", "y"]);
  const visible = store.getWizardRun(run.id).snapshot;
  assert.deepEqual(visible.counts.p1, { items: 5, rawItems: 6, duplicatesMerged: 1, libraries: 2 });
  assert.deepEqual(describeWizardRun(run.id).snapshot.counts, visible.counts);
  endRun(run);

  const conflicting = { x: [{ id: "dup", state: "watched" }], y: [{ id: "dup", state: "unwatched" }] };
  const run2 = store.createWizardRun({ scope: scopeOf([["p1", "x", "y"], ["p2", "x"]]) });
  store.setWizardStage(run2.id, "scan", "queued");
  const other = makeDeps({ adapters: { plex: fakeAdapter({ libraries: conflicting }) } });
  const result = await runWizardStage({ runId: run2.id, stage: "scan" }, other.deps);
  assert.deepEqual(result.included, ["p2"]);
  assert.deepEqual(Object.keys(result.counts), ["p2"], "an excluded server has no merged count");
  assert.equal(store.getWizardRun(run2.id).snapshot.excluded[0].connectionId, "p1");
  assert.match(result.excluded[0].reason, /item_state_conflict_across_libraries/);
  endRun(run2);
});

test("copies of a shared native item are united, not duplicated", () => {
  const { mergeConnectionRecords } = scanModule;
  const make = (copies) => ({ records: [{ kind: "playstate", itemId: "m", state: "watched", copies }, { kind: "progress", itemId: "m", updatedAt: copies.length }] });
  const { records, conflicts } = mergeConnectionRecords([make(["f1"]), make(["f1", "f2"])]);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(records.find((r) => r.kind === "playstate").copies, ["f1", "f2"]);
  assert.equal(records.filter((r) => r.kind === "progress").length, 1);
  assert.equal(records.find((r) => r.kind === "progress").updatedAt, 2);
});

function gate() { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; }

test("a worker that lost its claim stops without writing: a second worker fences the first mid-scan", async () => {
  const libs = { c: movies("c", 6, 0) };
  const run = store.createWizardRun({ scope: scopeOf([["p1", "c"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const hold = gate();
  const reachedMiddle = gate();
  let pausedOnce = false;
  const baseAdapter = fakeAdapter({ libraries: libs, pageSize: 2 });
  const slowAdapter = { ...baseAdapter, fetchPlayed: async (connection, options) => baseAdapter.fetchPlayed(connection, { ...options, onPage: async (page) => {
    await options.onPage(page);
    if (!pausedOnce && page.cursorOut >= 2) { pausedOnce = true; reachedMiddle.open(); await hold.promise; }
  } }) };
  const oldWorker = makeDeps({ adapters: { plex: slowAdapter } });
  oldWorker.deps.owner = "job-old";
  const oldRun = runWizardStage({ runId: run.id, stage: "scan" }, oldWorker.deps);
  await reachedMiddle.promise;
  const epochBefore = db.prepare("SELECT lease_epoch FROM sync_wizard_runs WHERE id = ?").get(run.id).lease_epoch;
  const newWorker = makeDeps({ adapters: { plex: baseAdapter } });
  newWorker.deps.owner = "job-new";
  assert.equal((await runWizardStage({ runId: run.id, stage: "scan" }, newWorker.deps)).status, "done");
  assert.equal(db.prepare("SELECT lease_epoch FROM sync_wizard_runs WHERE id = ?").get(run.id).lease_epoch, epochBefore + 1);
  const pagesAfterNew = store.getScanUnits(run.id)[0];
  hold.open();
  assert.equal((await oldRun).status, "lease_lost", "the outlived worker stops");
  const unit = store.getScanUnits(run.id)[0];
  assert.equal(unit.status, "complete");
  assert.deepEqual(unit.updatedAt, pagesAfterNew.updatedAt, "the old worker wrote nothing after losing its claim");
  assert.equal(loadScanInventories(run.id)[0].records.length, 6);
  endRun(run);
});

test("releaseBackgroundJob returns a claimed job to the queue; shutdown makes wizard stages stop", async () => {
  const { enqueueBackgroundJob, releaseBackgroundJob, getBackgroundJob } = await import("../server/src/utils/backgroundJobs.js");
  const runtime = await import("../server/src/utils/syncWizardRuntime.js");
  const job = enqueueBackgroundJob("sync_wizard_stage", { runId: "none", stage: "scan" });
  db.prepare("UPDATE background_jobs SET status='running', claimed_by='dead-holder', claim_generation=4, heartbeat_at=1, started_at=1 WHERE id=?").run(job.id);
  assert.equal(releaseBackgroundJob({ id: job.id, holderId: "someone-else", generation: 4 }), false);
  assert.equal(releaseBackgroundJob({ id: job.id, holderId: "dead-holder", generation: 4 }), true);
  assert.equal(getBackgroundJob(job.id).status, "queued");
  db.prepare("DELETE FROM background_jobs WHERE id=?").run(job.id);
  const deps = await runtime.createWizardDeps({ jobId: "" });
  assert.equal(await deps.isCancelled(), false);
  runtime.requestWizardShutdown();
  assert.equal(await deps.isCancelled(), true);
  runtime.resetWizardShutdown();
});

test("resuming an interrupted unit from its stored pages is not a new attempt", async () => {
  const libs = { c: movies("c", 7, 0) };
  const { run, adapter } = await interruptedUnit(libs, 4);
  assert.equal(store.getScanUnits(run.id)[0].attempts, 1);
  // Two more restarts mid-unit must not exhaust the retries.
  for (let i = 0; i < 2; i += 1) {
    const again = makeDeps({ adapters: { plex: adapter }, isCancelled: async () => store.getScanUnits(run.id)[0].cursor.cursorOut >= 6 });
    await runWizardStage({ runId: run.id, stage: "scan" }, again.deps);
    assert.equal(store.getScanUnits(run.id)[0].status, "running");
    assert.equal(store.getScanUnits(run.id)[0].attempts, 1);
  }
  const final = await runWizardStage({ runId: run.id, stage: "scan" }, makeDeps({ adapters: { plex: adapter } }).deps);
  assert.equal(final.status, "done");
  assert.equal(store.getScanUnits(run.id)[0].attempts, 1);
  endRun(run);
});


test("scan processes different servers in parallel while keeping each server's own libraries sequential", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["s1", "a", "b"], ["s2", "a", "b"]]) });
  store.setWizardStage(run.id, "scan", "queued");
  const activePerServer = new Map();
  const startedServers = new Set();
  const bothStarted = gate();
  const baseAdapter = fakeAdapter({ libraries });
  const adapter = {
    ...baseAdapter,
    fetchPlayed: async (connection, options) => {
      const conn = connection.connectionId;
      const inFlight = (activePerServer.get(conn) || 0) + 1;
      assert.equal(inFlight, 1, `server ${conn} must scan only one library at a time`);
      activePerServer.set(conn, inFlight);
      startedServers.add(conn);
      if (startedServers.size === 2) bothStarted.open();
      await bothStarted.promise;
      try {
        return await baseAdapter.fetchPlayed(connection, options);
      } finally {
        activePerServer.set(conn, activePerServer.get(conn) - 1);
      }
    },
  };
  const { deps } = makeDeps({
    connections: { s1: "plex", s2: "plex" },
    adapters: { plex: adapter },
  });
  const result = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(result.status, "done");
  assert.deepEqual(result.included.sort(), ["s1", "s2"]);
  assert.equal(loadScanInventories(run.id).length, 2);
  endRun(run);
});
