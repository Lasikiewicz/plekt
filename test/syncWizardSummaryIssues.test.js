import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { makeTempDataDir } from "./helpers.js";
import { scopeOf } from "./syncWizardHelpers.js";

makeTempDataDir("plekt-sync-wizard-issues-");
const source = (code) => ({ url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true });
registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.endsWith("/routes/syncWizard.js")) return next(specifier, context);
  if (specifier === "../utils/auth.js") return source("export const requireAdmin = async () => true;");
  if (specifier === "../utils/requestBody.js") return source("export const readJson = async (req) => req.body || {};");
  return next(specifier, context);
} });
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { completeWizardRun, describeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
const { classifyFailedAction, listSummaryIssues, FIX_KINDS } = await import("../server/src/utils/syncWizardSummaryIssues.js");
const { handleSyncWizard } = await import("../server/src/routes/syncWizard.js");
test.after(() => db.close());

const response = () => ({ status(code) { this.statusCode = code; return this; }, set() { return this; }, send(value) { this.body = value; return this; } });
async function call(method, path, body) {
  const res = response();
  await handleSyncWizard({ method, body, query: {} }, res, path);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

const write = (provider, id, extra = {}) => ({ kind: "push_watched", key: `w:${provider}:${id}`, connectionId: provider === "silo" ? "s1" : "p1", payload: { provider, itemId: id, media: { type: "movie", title: `Movie ${id}`, ids: { tmdb: id } } }, ...extra });

test("fix kind classification: retry only where repeating is safe, app_side for what Plekt cannot control, decide for the user", () => {
  const kind = (input) => classifyFailedAction({ kind: "push_watched", provider: "plex", ...input }).fix;
  assert.deepEqual(FIX_KINDS, ["retry", "app_side", "decide"]);
  assert.equal(kind({ provider: "silo", error: "Silo has newer state before webhook delivery" }), "app_side");
  assert.equal(kind({ provider: "emby", error: "A newer state took precedence" }), "app_side");
  assert.equal(kind({ kind: "push_ids", provider: "plex", error: "no_agreeing_candidate" }), "app_side");
  assert.match(classifyFailedAction({ kind: "push_ids", provider: "plex", error: "no_agreeing_candidate" }).message, /Fix the match in Plex\./);
  assert.equal(kind({ error: "Plex returned 401 Unauthorized" }), "app_side");
  assert.equal(kind({ provider: "silo", error: "readback_mismatch" }), "app_side");
  assert.equal(kind({ provider: "emby", error: "readback_mismatch" }), "retry");
  assert.equal(kind({ error: "in_flight_unverified" }), "retry");
  assert.equal(kind({ error: "readback_unavailable" }), "retry");
  assert.equal(kind({ error: "recheck_failed: timeout" }), "retry");
  assert.equal(kind({ error: "server rejected the write" }), "retry");
  assert.equal(kind({ error: "" }), "retry");
  assert.equal(kind({ kind: "push_ids", error: "no result" }), "retry");
  assert.equal(kind({ kind: "retry_reject", error: "anything" }), "decide");
  assert.match(classifyFailedAction({ kind: "push_watched", provider: "silo", error: "Silo has newer state before webhook delivery" }).message, /Fix it in Silo/);
});

function seededRun() {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"], ["s1", "lib"]]) });
  const preview = store.createPreview(run.id, "push_out", { plektRevision: 1, actions: [
    write("plex", "1"), write("silo", "2"), write("plex", "3"), write("emby", "4"), write("plex", "5"), write("plex", "6"),
  ] });
  const [retryable, silo, done, held, changed, limited] = store.listActionsByStatus(preview.id, "pending");
  store.setActionStatus(retryable.id, "failed", { error: "server rejected the write" });
  store.setActionStatus(silo.id, "failed", { error: "Silo has newer state before webhook delivery" });
  store.setActionStatus(done.id, "succeeded", { outcome: { readPlayed: true } });
  store.setActionStatus(held.id, "skipped", { error: "not_applied" });
  store.setActionStatus(changed.id, "skipped", { error: "plekt_changed_since_preview" });
  store.setActionStatus(limited.id, "succeeded", { outcome: { readPlayed: true, providerLimitation: ["x", "y"] } });
  return { run, preview, retryable, silo, held, changed, limited };
}

test("every Summary issue carries a fix kind; Silo newer state is an issue, never a silent failed action", () => {
  const { run, retryable, silo, held, changed, limited } = seededRun();
  const { issues, counts, retryActionIds } = listSummaryIssues(run.id);
  const byAction = (id) => issues.find((issue) => issue.actionIds.includes(id));
  assert.deepEqual([byAction(retryable.id).fix, byAction(retryable.id).fixLabel], ["retry", "Retry"]);
  assert.deepEqual([byAction(silo.id).type, byAction(silo.id).fix, byAction(silo.id).fixLabel], ["write_failed", "app_side", "Fix in Silo"]);
  assert.equal(byAction(silo.id).title, "Movie 2");
  assert.deepEqual([byAction(limited.id).type, byAction(limited.id).fix, byAction(limited.id).count], ["provider_limitation", "app_side", 2]);
  assert.deepEqual([byAction(changed.id).type, byAction(changed.id).fix], ["changed", "decide"]);
  assert.deepEqual([byAction(held.id).type, byAction(held.id).fix], ["not_applied", "decide"]);
  assert.ok(issues.every((issue) => FIX_KINDS.includes(issue.fix) && issue.message && issue.fixLabel));
  assert.deepEqual(counts, { retry: 1, app_side: 2, decide: 2, total: 5 });
  assert.deepEqual(retryActionIds, [retryable.id], "only the safe write is retryable");
  assert.equal(describeWizardRun(run.id).issueCounts, undefined, "the run is still at Scope: counts appear from Review on");
  store.cancelWizardRun(run.id);
});

test("a later approved write clears 'not approved' for the same item, in the count and in the list; one left unsent again stays", () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"], ["s1", "lib"]]) });
  const preview = () => store.createPreview(run.id, "push_out", { plektRevision: 1, actions: [write("plex", "a"), write("plex", "b")] });
  const byKey = (p) => Object.fromEntries(store.listActionsByStatus(p.id, "pending").map((action) => [action.idempotencyKey ?? action.idempotency_key ?? action.key, action.id]));
  const [firstA, firstB] = Object.values(byKey(preview()));
  for (const id of [firstA, firstB]) store.setActionStatus(id, "skipped", { error: "not_applied" });
  assert.equal(store.notAppliedCounts(run.id).push_out, 2);
  const [secondA, secondB] = Object.values(byKey(preview()));
  store.setActionStatus(secondA, "succeeded", { outcome: { readPlayed: true } });
  store.setActionStatus(secondB, "skipped", { error: "not_applied" });
  assert.equal(store.notAppliedCounts(run.id).push_out, 1);
  const listed = store.listWizardActionItems(run.id, { stage: "push_out", status: "not_applied" });
  assert.equal(listed.total, 1);
  store.cancelWizardRun(run.id);
});

test("issues route lists the issues with counts and hides the internal retry list", async () => {
  const { run } = seededRun();
  store.setWizardStage(run.id, "push_out", "done");
  const listed = await call("GET", `sync-wizard/runs/${run.id}/issues`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.issues.length, 5);
  assert.deepEqual(listed.body.counts, { retry: 1, app_side: 2, decide: 2, total: 5 });
  assert.equal(listed.body.retryActionIds, undefined);
  assert.deepEqual(describeWizardRun(run.id).issueCounts, listed.body.counts);
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/issues`)).status, 405);
  store.cancelWizardRun(run.id);
});

test("retry-failed route: validates the run state, does nothing without a safe failed write, and refuses without a worker before changing the run", async () => {
  const { run } = seededRun();
  // Still at Push out: failed writes can be retried once it has finished.
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/retry-failed`)).body.code, "RETRY_NOT_AVAILABLE");
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/retry-failed`)).status, 405);
  store.setWizardStage(run.id, "push_out", "done");
  const noWorker = await call("POST", `sync-wizard/runs/${run.id}/retry-failed`);
  assert.equal(noWorker.status, 503, "a refused retry changes nothing");
  assert.deepEqual([store.getWizardRun(run.id).stage, store.getWizardRun(run.id).stageStatus], ["push_out", "done"]);
  completeWizardRun(run.id);
  const completedNoWorker = await call("POST", `sync-wizard/runs/${run.id}/retry-failed`);
  assert.equal(completedNoWorker.status, 503);
  assert.deepEqual([store.getWizardRun(run.id).stage, store.getWizardRun(run.id).active], ["completed", false], "a completed run is only reopened once the job is queued");
  const cancelled = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  store.cancelWizardRun(cancelled.id);
  assert.equal((await call("POST", `sync-wizard/runs/${cancelled.id}/retry-failed`)).body.code, "RETRY_NOT_AVAILABLE");
});

test("retry-failed route with no safe failed write answers retrying 0 and queues nothing", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["s1", "lib"]]) });
  const preview = store.createPreview(run.id, "push_out", { plektRevision: 1, actions: [write("silo", "9")] });
  store.setActionStatus(store.listActionsByStatus(preview.id, "pending")[0].id, "failed", { error: "Silo has newer state before webhook delivery" });
  store.setWizardStage(run.id, "push_out", "done");
  const none = await call("POST", `sync-wizard/runs/${run.id}/retry-failed`);
  assert.deepEqual([none.status, none.body.retrying], [200, 0]);
  assert.equal(none.body.run.issueCounts.app_side, 1);
  store.cancelWizardRun(run.id);
});

test("reopen-review route: refuses a run that is not completed, another active run, and nothing to decide; no worker changes nothing", async () => {
  const { run } = seededRun();
  assert.equal((await call("POST", `sync-wizard/runs/${run.id}/reopen-review`)).body.code, "REOPEN_NOT_AVAILABLE");
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/reopen-review`)).status, 405);
  store.setWizardStage(run.id, "push_out", "done");
  completeWizardRun(run.id);
  const other = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  const busy = await call("POST", `sync-wizard/runs/${run.id}/reopen-review`);
  assert.deepEqual([busy.status, busy.body.code], [409, "RUN_ACTIVE"]);
  store.cancelWizardRun(other.id);
  const noWorker = await call("POST", `sync-wizard/runs/${run.id}/reopen-review`);
  assert.equal(noWorker.status, 503);
  assert.deepEqual([store.getWizardRun(run.id).stage, store.getWizardRun(run.id).active], ["completed", false], "a refused reopen changes nothing");
  const clean = store.createWizardRun({ scope: scopeOf([["s1", "lib"]]) });
  const preview = store.createPreview(clean.id, "push_out", { plektRevision: 1, actions: [write("silo", "9")] });
  store.setActionStatus(store.listActionsByStatus(preview.id, "pending")[0].id, "succeeded", { outcome: { readPlayed: true } });
  store.setWizardStage(clean.id, "push_out", "done");
  completeWizardRun(clean.id);
  assert.equal((await call("POST", `sync-wizard/runs/${clean.id}/reopen-review`)).body.code, "NOTHING_TO_DECIDE");
});
