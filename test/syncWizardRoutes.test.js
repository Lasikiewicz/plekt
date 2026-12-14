import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { makeTempDataDir } from "./helpers.js";
import { scopeOf } from "./syncWizardHelpers.js";

makeTempDataDir("plekt-sync-wizard-routes-");
const source = (code) => ({ url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true });
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.endsWith("/routes/syncWizard.js")) return next(specifier, context);
  if (specifier === "../utils/auth.js") return source("export const requireAdmin = async () => true;");
  if (specifier === "../utils/requestBody.js") return source("export const readJson = async (req) => req.body || {};");
  return next(specifier, context);
} });
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { handleSyncWizard } = await import("../server/src/routes/syncWizard.js");
test.after(() => db.close());

const response = () => ({ status(code) { this.statusCode = code; return this; }, set() { return this; }, send(value) { this.body = value; return this; } });
async function call(method, path, body) {
  const res = response();
  await handleSyncWizard({ method, body, query: {} }, res, path);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

test("create rejects an invalid or unconfigured scope", async () => {
  assert.equal((await call("POST", "sync-wizard/runs", { scope: {} })).body.code, "INVALID_SCOPE");
  const unknown = await call("POST", "sync-wizard/runs", { scope: scopeOf([["missing", "a"]]) });
  assert.equal(unknown.status, 400);
  assert.equal(store.getActiveWizardRun(), null);
});

test("status, stage ordering, approve, cancel and discard", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  const list = await call("GET", "sync-wizard/runs");
  assert.equal(list.body.active.id, run.id);
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}`)).body.run.scan.units.length, 1);
  assert.equal((await call("GET", "sync-wizard/runs/nope")).status, 404);
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/stage`, { stage: "push_out" })).body.code, "STAGE_ORDER");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/stage`, { stage: "bogus" })).body.code, "INVALID_STAGE");
  store.setWizardStage(run.id, "pull_in", "done");
  // Step 7: starting Review queues its prepare job (it builds push out's preview), so it needs a worker and
  // is refused before anything is recorded.
  const noWorker = await call("POST", `sync-wizard/runs/${run.id}/stage`, { stage: "review" });
  assert.equal(noWorker.status, 503);
  assert.equal(store.getWizardRun(run.id).stage, "pull_in", "a refused Review start changes nothing");
  store.setWizardStage(run.id, "review", "awaiting_approval", { expectStage: "pull_in" });
  assert.equal(store.getWizardRun(run.id).stage, "review");
  store.setWizardStage(run.id, "push_out", "done");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/approve`, { previewId: "none" })).body.code, "PREVIEW_STALE");
  assert.equal((await call("POST", "sync-wizard/runs", { scope: scopeOf([["p1", "a"]]) })).status, 400);
  const cancelled = await call("POST", `sync-wizard/runs/${run.id}/cancel`);
  assert.equal(cancelled.body.run.stage, "cancelled");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/stage`, { stage: "scan" })).body.code, "RUN_NOT_ACTIVE");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/discard`)).body.run.stage, "discarded");
  assert.equal((await call("PUT", `sync-wizard/runs/${run.id}`)).status, 405);
});

test("summary completes the run and frees the tenant", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  store.setWizardStage(run.id, "trackers", "done");
  const done = await call("POST", `sync-wizard/runs/${run.id}/stage`, { stage: "summary" });
  assert.equal(done.body.run.stage, "completed");
  assert.equal(store.getActiveWizardRun(), null);
});

test("review routes list pending wizard reviews and validate bulk decisions without touching a server", async () => {
  const reviews = await import("../server/src/utils/manualWatchReview.js");
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  reviews.enqueueWizardManualWatchReview({ type: "movie", title: "Movie", ids: { tmdb: "9" }, isValid: true, source: "plex" },
    { connectionId: "p1", wizard: { kind: "plekt_unwatch", reasons: ["plekt_unwatch"], provider: "plex", itemIds: ["x"], runId: run.id } });
  const listed = await call("GET", `sync-wizard/runs/${run.id}/review`);
  assert.equal(listed.body.pending, 1);
  assert.deepEqual(listed.body.servers.map((s) => [s.connectionId, s.count]), [["p1", 1]]);
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/review/decide`, { decision: "reject" })).body.error, "Choose a server for the bulk decision.");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/review/decide`, { decision: "maybe", connectionId: "p1" })).status, 400);
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/review/decide`, { decision: "approve", connectionId: "other" })).body.requested, 0);
  assert.equal((await call("PUT", `sync-wizard/runs/${run.id}/review`)).status, 405);
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/review/nope`)).status, 404);
  // Pending reviews never block the run: it can move past the review stage with them still queued.
  store.setWizardStage(run.id, "pull_in", "done");
  store.setWizardStage(run.id, "review", "awaiting_approval", { expectStage: "pull_in" });
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/review`)).body.pending, 1);
  // Deciding is a background job: without a worker it is refused before anything is queued.
  const noWorker = await call("POST", `sync-wizard/runs/${run.id}/review/decide`, { decision: "reject", connectionId: "p1" });
  assert.equal(noWorker.status, 503);
  assert.deepEqual(store.getCurrentPreview(run.id, "review"), null);
  store.cancelWizardRun(run.id);
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/review`)).body.pending, 1, "reviews outlive the run");
  db.prepare("DELETE FROM manual_watch_reviews").run();
});

test("the pull in stage is registered and its server fingerprint is one watched count per library", async () => {
  const { hasWizardStageHandlers, createServerFingerprint } = await import("../server/src/utils/syncWizardRuntime.js");
  assert.equal(hasWizardStageHandlers("pull_in"), true);
  assert.equal(hasWizardStageHandlers("push_out"), true);
  assert.equal(hasWizardStageHandlers("trackers"), true);
  assert.equal(hasWizardStageHandlers("bogus"), false);
  const calls = [];
  const probe = async (provider, config, libraryId) => { calls.push([provider, libraryId]); return `watched:${libraryId}`; };
  const fingerprint = createServerFingerprint({ connections: { c1: { provider: "plex", connectionId: "c1", baseUrl: "http://x", token: "t" } } }, { probe });
  await assert.rejects(fingerprint({ connectionId: "missing", libraryId: "1" }), /not configured/);
  assert.deepEqual(calls, []);
  assert.equal(await fingerprint({ connectionId: "c1", libraryId: "7" }), "watched:7");
  assert.deepEqual(calls, [["plex", "7"]]);
});

test("finish stage route completes a stage that has unapproved actions, and refuses a running or non-finishable stage", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/finish`)).body.code, "STAGE_NOT_FINISHABLE");
  store.setWizardStage(run.id, "push_out", "running");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/finish`)).body.code, "STAGE_RUNNING");
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  const done = await call("POST", `sync-wizard/runs/${run.id}/finish`);
  assert.deepEqual([done.status, done.body.run.stage, done.body.run.stageStatus, done.body.notApplied], [200, "push_out", "done", 0]);
  store.cancelWizardRun(run.id);
});
