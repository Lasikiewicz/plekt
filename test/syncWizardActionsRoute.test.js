import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { makeTempDataDir } from "./helpers.js";
import { scopeOf } from "./syncWizardHelpers.js";

const dataDir = makeTempDataDir("plekt-sync-wizard-actions-");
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
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
saveUsersRegistry({ version: 1, users: [{ name: "dave", role: "user", passwordHash: "x" }] }, dataDir);
const dave = { name: "dave", role: "user", dataDir: ensureTenantDataDir("dave", dataDir) };
test.after(() => { closeAllTenantDatabases(); db.close(); });

const response = () => ({ headers: {}, status(code) { this.statusCode = code; return this; }, set(key, value) { if (typeof key === "string") this.headers[key] = value; else Object.assign(this.headers, key); return this; }, send(value) { this.body = value; return this; } });
async function call(method, path, query = {}) {
  const res = response();
  await handleSyncWizard({ method, body: {}, query }, res, path);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

const pushAction = (connectionId, n) => ({
  key: `push:${connectionId}:${n}`, connectionId, kind: "push_watched",
  payload: { connectionId, provider: connectionId.startsWith("p") ? "plex" : "emby", itemId: String(n), media: { type: "episode", title: `Show - S01E${n}`, season: 1, episode: n }, watchedAt: "2026-01-01T00:00:00.000Z" },
});

function seedPushOut() {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["e1", "b"]]) });
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  const actions = [...Array.from({ length: 5 }, (_, i) => pushAction("p1", i + 1)), ...Array.from({ length: 3 }, (_, i) => pushAction("e1", i + 1))];
  const unresolved = [
    { reason: "missing_item", connectionId: "p1", title: "Gone", season: null, episode: null },
    { reason: "ambiguous_identity", detail: "conflicting_verified_ids", connectionId: "e1", title: "Twin", season: 2, episode: 3 },
  ];
  const preview = store.createPreview(run.id, "push_out", { plektRevision: 1, actions, summary: { writes: 8, unresolvedCount: 2, unresolved } });
  return { run, preview };
}

test("actions route pages a stage's current preview and filters by status and server", async () => {
  const { run, preview } = seedPushOut();
  const base = `sync-wizard/runs/${run.id}/actions`;
  const first = await call("GET", base, { stage: "push_out", limit: "3" });
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 8);
  assert.equal(first.body.previewId, preview.id);
  assert.equal(first.body.items.length, 3);
  const item = first.body.items[0];
  assert.deepEqual({ connectionId: item.connectionId, provider: item.provider, kind: item.kind, title: item.title, season: item.season, episode: item.episode, status: item.status, approved: item.approved },
    { connectionId: "p1", provider: "plex", kind: "push_watched", title: "Show - S01E1", season: 1, episode: 1, status: "pending", approved: false });
  assert.equal("payload" in item, false);
  assert.deepEqual(first.body.counts, { pending: 8 });
  assert.deepEqual(first.body.servers.map((server) => [server.connectionId, server.counts.pending]), [["e1", 3], ["p1", 5]]);
  assert.deepEqual([first.body.previewStatus, first.body.previewApproved], ["current", false]);
  const second = await call("GET", base, { stage: "push_out", limit: "3", offset: "6" });
  assert.equal(second.body.items.length, 2);
  assert.ok(second.body.items[0].id > first.body.items[2].id);
  assert.equal((await call("GET", base, { stage: "push_out", connectionId: "e1" })).body.total, 3);

  // Partial approval: approved items stay pending, the rest are held.
  store.approvePreviewSelection(preview.id, { connectionIds: ["e1"] });
  assert.equal((await call("GET", base, { stage: "push_out", status: "held" })).body.total, 5);
  const pending = await call("GET", base, { stage: "push_out", status: "pending", connectionId: "p1" });
  assert.deepEqual([pending.body.total, pending.body.items[0].status, pending.body.items[0].approved], [5, "held", false]);
  const released = await call("GET", base, { stage: "push_out", connectionId: "e1" });
  assert.deepEqual([released.body.items[0].approved, released.body.counts], [true, { held: 5, pending: 3 }]);
  const [failed] = store.nextPendingActions(preview.id, 1);
  store.setActionStatus(failed.id, "failed", { error: "readback_mismatch" });
  const failedPage = await call("GET", base, { stage: "push_out", status: "failed" });
  assert.deepEqual(failedPage.body.items.map((row) => [row.id, row.error]), [[failed.id, "readback_mismatch"]]);

  store.finishStageUnapplied(run.id, "push_out");
  // The stage's preview is no longer current: the latest one is listed by default.
  const notApplied = await call("GET", base, { stage: "push_out", status: "not_applied" });
  assert.deepEqual([notApplied.body.total, notApplied.body.previewId, notApplied.body.previewStatus], [7, preview.id, "stale"]);
  assert.deepEqual(notApplied.body.counts, { failed: 1, not_applied: 7 });
  assert.ok(notApplied.body.items.every((row) => row.status === "not_applied"), "items left unsent by Finish stage are listed as not applied, not skipped");
  store.cancelWizardRun(run.id);
});

test("unresolved items are paged from the preview summary", async () => {
  const { run } = seedPushOut();
  const base = `sync-wizard/runs/${run.id}/actions`;
  const all = await call("GET", base, { stage: "push_out", status: "unresolved" });
  assert.deepEqual([all.body.total, all.body.unresolvedCount], [2, 2]);
  assert.deepEqual(all.body.items.map((row) => [row.title, row.reason, row.status]), [["Gone", "missing_item", "unresolved"], ["Twin", "ambiguous_identity", "unresolved"]]);
  const one = await call("GET", base, { stage: "push_out", status: "unresolved", connectionId: "e1", limit: "1" });
  assert.deepEqual([one.body.total, one.body.items[0].detail], [1, "conflicting_verified_ids"]);
  assert.equal((await call("GET", base, { stage: "push_out", status: "unresolved", offset: "5" })).body.items.length, 0);
  store.cancelWizardRun(run.id);
});

test("previewId all spans every preview of the stage; limits are clamped", async () => {
  const { run, preview } = seedPushOut();
  store.createPreview(run.id, "push_out", { plektRevision: 2, actions: [pushAction("p1", 9)], summary: {} });
  const base = `sync-wizard/runs/${run.id}/actions`;
  assert.equal((await call("GET", base, { stage: "push_out" })).body.total, 1);
  assert.equal((await call("GET", base, { stage: "push_out", previewId: "all" })).body.total, 9);
  assert.equal((await call("GET", base, { stage: "push_out", previewId: "all", status: "skipped" })).body.total, 8);
  assert.equal((await call("GET", base, { stage: "push_out", previewId: preview.id })).body.total, 8);
  assert.equal((await call("GET", base, { stage: "push_out", previewId: "all", limit: "5000" })).body.items.length, 9);
  assert.equal((await call("GET", base, { stage: "push_out", previewId: "all", limit: "-3" })).body.items.length, 1);
  store.cancelWizardRun(run.id);
});

test("actions route validates input and 404s an unknown run or a preview of another run", async () => {
  const { run, preview } = seedPushOut();
  const base = `sync-wizard/runs/${run.id}/actions`;
  assert.equal((await call("GET", "sync-wizard/runs/nope/actions", { stage: "push_out" })).status, 404);
  assert.equal((await call("GET", base, { stage: "bogus" })).body.code, "INVALID_STAGE");
  assert.equal((await call("GET", base, { stage: "scope" })).status, 400);
  assert.equal((await call("GET", base, { stage: "push_out", status: "weird" })).body.code, "INVALID_STATUS");
  assert.equal((await call("GET", base, { stage: "pull_in", previewId: preview.id })).status, 404);
  assert.equal((await call("POST", base, { stage: "push_out" })).status, 405);
  const empty = await call("GET", base, { stage: "trackers" });
  assert.deepEqual([empty.status, empty.body.total, empty.body.items], [200, 0, []]);
  store.cancelWizardRun(run.id);
  const other = store.createWizardRun({ scope: scopeOf([["p1", "a"]]) });
  assert.equal((await call("GET", `sync-wizard/runs/${other.id}/actions`, { stage: "push_out", previewId: preview.id })).status, 404);
  store.cancelWizardRun(other.id);
});

test("actions route is tenant scoped", async () => {
  const { run } = seedPushOut();
  await runWithUserContext(dave, async () => {
    assert.equal((await call("GET", `sync-wizard/runs/${run.id}/actions`, { stage: "push_out" })).status, 404);
  });
  assert.equal((await call("GET", `sync-wizard/runs/${run.id}/actions`, { stage: "push_out" })).body.total, 8);
  store.cancelWizardRun(run.id);
});

test("the stored unresolved sample keeps actionable items and never stores missing_item", async () => {
  const { unresolvedSample, countByReason, MAX_STORED_UNRESOLVED } = await import("../server/src/utils/syncWizardUnresolved.js");
  const missing = Array.from({ length: 5000 }, (_, i) => ({ reason: "missing_item", connectionId: "p1", title: `Missing ${i}` }));
  const actionable = [{ reason: "ambiguous_identity", connectionId: "p1", title: "Twin" }, { reason: "provider_limitation", connectionId: "s1", title: "Silo copy" }, { reason: "missing_verified_id", connectionId: "e1", title: "No id" }];
  const sample = unresolvedSample([...missing.slice(0, 2500), ...actionable, ...missing.slice(2500)]);
  assert.deepEqual(sample.map((entry) => entry.title), ["Twin", "Silo copy", "No id"]);
  assert.equal(MAX_STORED_UNRESOLVED, 1000);
  const many = Array.from({ length: 1500 }, (_, i) => ({ reason: "no_watched_date", title: `Undated ${i}` }));
  assert.equal(unresolvedSample([...missing, ...many]).length, 1000);
  assert.deepEqual(countByReason([...missing, ...actionable]), { missing_item: 5000, ambiguous_identity: 1, provider_limitation: 1, missing_verified_id: 1 });
});

test("status=unresolved filters by reason and returns per-reason counts", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["e1", "b"]]) });
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  const unresolved = [
    { reason: "ambiguous_identity", connectionId: "p1", title: "A" }, { reason: "ambiguous_identity", connectionId: "e1", title: "B" },
    { reason: "provider_limitation", connectionId: "p1", title: "C" },
  ];
  store.createPreview(run.id, "push_out", { plektRevision: 1, actions: [], summary: { unresolvedCount: 4003, unresolvedByReason: { missing_item: 4000, ambiguous_identity: 2, provider_limitation: 1 }, unresolved } });
  const base = `sync-wizard/runs/${run.id}/actions`;
  const all = await call("GET", base, { stage: "push_out", status: "unresolved" });
  assert.deepEqual(all.body.reasons, { ambiguous_identity: 2, provider_limitation: 1 });
  assert.deepEqual([all.body.unresolvedCount, all.body.unresolvedByReason.missing_item, all.body.stored], [4003, 4000, 3]);
  const byReason = await call("GET", base, { stage: "push_out", status: "unresolved", reason: "ambiguous_identity" });
  assert.deepEqual(byReason.body.items.map((row) => row.title), ["A", "B"]);
  const serverReason = await call("GET", base, { stage: "push_out", status: "unresolved", reason: "ambiguous_identity", connectionId: "p1" });
  assert.deepEqual([serverReason.body.total, serverReason.body.reasons], [1, { ambiguous_identity: 1, provider_limitation: 1 }]);
  assert.equal((await call("GET", base, { stage: "push_out", status: "unresolved", reason: "missing_item" })).body.total, 0);
  store.cancelWizardRun(run.id);
});

test("status=not_on_server pages the stored title list per server with complete counts", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["e1", "b"]]) });
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  const notOnServer = [
    ...Array.from({ length: 4 }, (_, i) => ({ connectionId: "p1", title: "Show", season: 1, episode: i + 1 })),
    { connectionId: "e1", title: "Movie", season: null, episode: null },
  ];
  store.createPreview(run.id, "push_out", { plektRevision: 1, actions: [], summary: {
    unresolvedCount: 9, unresolvedByReason: { missing_item: 9 }, unresolved: [], notOnServer,
    servers: [{ connectionId: "p1", unresolved: { missing_item: 8 } }, { connectionId: "e1", unresolved: { missing_item: 1 } }],
  } });
  const base = `sync-wizard/runs/${run.id}/actions`;
  const page = await call("GET", base, { stage: "push_out", status: "not_on_server", connectionId: "p1", limit: "3" });
  assert.deepEqual([page.body.total, page.body.count, page.body.items.length], [4, 8, 3]);
  assert.deepEqual(page.body.items.map((row) => [row.connectionId, row.title, row.season, row.episode, row.status]), [1, 2, 3].map((n) => ["p1", "Show", 1, n, "not_on_server"]));
  const next = await call("GET", base, { stage: "push_out", status: "not_on_server", connectionId: "p1", limit: "3", offset: "3" });
  assert.deepEqual(next.body.items.map((row) => row.episode), [4]);
  const other = await call("GET", base, { stage: "push_out", status: "not_on_server", connectionId: "e1" });
  assert.deepEqual([other.body.total, other.body.count, other.body.items[0].title], [1, 1, "Movie"]);
  const all = await call("GET", base, { stage: "push_out", status: "not_on_server" });
  assert.deepEqual([all.body.total, all.body.count], [5, 9]);
  assert.equal((await call("GET", base, { stage: "push_out", status: "unresolved" })).body.total, 0, "the title list is not part of the unresolved sample");
  store.cancelWizardRun(run.id);
});

test("status=unresolved filters tracker ID mismatches by cause and returns both id values", async () => {
  const run = store.createWizardRun({ scope: { ...scopeOf([["p1", "a"]]), trackers: { trakt: true, simkl: true } } });
  store.setWizardStage(run.id, "trackers", "awaiting_approval");
  const unresolved = [
    { reason: "tracker_ambiguous", detail: "tracker_ids_conflict", provider: "simkl", title: "Contradicting", season: null, episode: null, cause: "contradicts", conflicts: [{ namespace: "imdb", plekt: "tt1", tracker: "tt2" }] },
    { reason: "tracker_ambiguous", detail: "tracker_ids_conflict", provider: "simkl", title: "Listed", season: null, episode: null, cause: "tracker_review", conflicts: [{ namespace: "tmdb", plekt: "5", tracker: null }] },
    { reason: "tracker_ambiguous", detail: "tracker_ids_conflict", provider: "trakt", title: "Older run", season: null, episode: null },
  ];
  store.createPreview(run.id, "trackers", { plektRevision: 1, actions: [], summary: { unresolvedCount: 3, unresolved } });
  const base = `sync-wizard/runs/${run.id}/actions`;
  const query = { stage: "trackers", status: "unresolved", reason: "tracker_ambiguous" };
  const contradicts = await call("GET", base, { ...query, connectionId: "simkl", cause: "contradicts" });
  assert.deepEqual(contradicts.body.items.map((row) => [row.title, row.cause, row.conflicts]), [["Contradicting", "contradicts", [{ namespace: "imdb", plekt: "tt1", tracker: "tt2" }]]]);
  const review = await call("GET", base, { ...query, connectionId: "simkl", cause: "tracker_review" });
  assert.deepEqual(review.body.items.map((row) => [row.title, row.conflicts[0].tracker]), [["Listed", null]]);
  assert.equal((await call("GET", base, { ...query, connectionId: "simkl" })).body.total, 2, "no cause filter lists both");
  assert.deepEqual((await call("GET", base, { ...query, connectionId: "trakt", cause: "contradicts" })).body.items.map((row) => row.title), ["Older run"], "rows stored before causes existed were contradictions");
  store.cancelWizardRun(run.id);
});

test("review couldnt_match always reads reviewPlan even when a review decision preview exists, and lockedIn survives pull_in rebuilds", async () => {
  const { describeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
  const reviewPlan = {
    unresolvedCount: 1,
    unresolvedTitleCount: 1,
    unresolvedByReason: { no_verified_id: 1 },
    unresolvedTitles: [{ title: "Missing IDs", season: null, episode: null, servers: ["p1"], reason: "No usable ID in Plekt", fix: null }],
    wrongIdTitles: [{ title: "Sketch", season: null, episode: null, servers: ["e1"] }],
  };
  const run = store.createWizardRun({ scope: scopeOf([["p1", "a"], ["e1", "b"]]) });
  store.setWizardStage(run.id, "pull_in", "awaiting_approval");
  const first = store.createPreview(run.id, "pull_in", {
    plektRevision: 1,
    actions: [{ key: "match:eden", connectionId: "p1", kind: "match_server", payload: { media: { title: "Eden" }, pickedIdentity: { title: "Eden", year: 2024, tmdb: "1042834" } } }],
  });
  const [matchRow] = store.listActionsByStatus(first.id, "pending");
  store.setActionStatus(matchRow.id, "succeeded", { outcome: { lockedIn: true } });
  // A rebuild supersedes the first preview with one that omits already-locked Eden.
  store.markPreviewStale(first.id);
  store.createPreview(run.id, "pull_in", { plektRevision: 2, actions: [] });
  assert.deepEqual(describeWizardRun(run.id).lockedIn.map((item) => [item.title, item.matchedTo]), [["Eden", "Eden (2024)"]]);

  store.setWizardStage(run.id, "review", "awaiting_approval", { expectStage: "pull_in", summary: { reviewPlan } });
  const reviewPreview = store.createPreview(run.id, "review", { plektRevision: 2, summary: { decision: "reject", count: 1 }, actions: [] });
  const result = await call("GET", `sync-wizard/runs/${run.id}/actions`, { stage: "review", status: "couldnt_match", previewId: reviewPreview.id });
  assert.equal(result.status, 200);
  assert.equal(result.body.total, 1);
  assert.deepEqual(result.body.items.map((item) => item.title), ["Missing IDs"]);
  store.cancelWizardRun(run.id);
});
