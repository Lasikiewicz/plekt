import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter, makeDeps, scopeOf } from "./syncWizardHelpers.js";

const dataDir = makeTempDataDir("plekt-sync-wizard-pushout-");
const { db, getDataVersion, refreshDataVersion } = await import("../server/src/db.js");
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage, approveWizardPreview, decideWizardPushOut, detectPreviewDrift, completeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
const { listSummaryIssues, reopenWizardRun } = await import("../server/src/utils/syncWizardSummaryIssues.js");
const { planPushOut, createPushOutHandlers, pendingRejectRetries, PLEX_DATE_NOTE, PLEX_PREVIEW_DATE_NOTE } = await import("../server/src/utils/syncWizardPushOut.js");
const { unresolvedSample, notOnServerSample } = await import("../server/src/utils/syncWizardUnresolved.js");
const { startReviewDecisions, selectWizardReviews, createReviewHandlers } = await import("../server/src/utils/syncWizardReview.js");
const { readReconciliationSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const reviews = await import("../server/src/utils/manualWatchReview.js");
const { upsertPlaystateForMedia, insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { isRecentWizardPlayedEcho } = await import("../server/src/utils/wizardEchoMarks.js");
saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }, { name: "carol", role: "user", passwordHash: "x" }] }, dataDir);
const users = ["bob", "carol"].map((name) => ({ name, role: "user", dataDir: ensureTenantDataDir(name, dataDir) }));
test.after(() => { closeAllTenantDatabases(); db.close(); });

// ---- pure planner ----
const snapshot = ({ playstate = [], history = [] } = {}) => ({ tenantId: "t", playstate, history, progress: [], queryCount: 3 });
const ps = (tmdb, state, extra = {}) => ({ media_type: "movie", title: `Movie ${tmdb}`, tmdb_id: tmdb, state, last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z", ...extra });
const serverRecord = (connectionId, itemId, state, tmdb, extra = {}) => ({
  source: "provider", kind: "playstate", connectionId, itemId, state, copies: [itemId], libraryIds: ["lib"], lastPlayedAt: 1, media: { type: "movie", title: `Movie ${tmdb}`, ids: { tmdb }, ...extra },
});
const inv = (connectionId, provider, ...records) => ({ connectionId, provider, libraryIds: ["lib"], records });
const plan = (snap, inventories, options = {}) => planPushOut({ snapshot: snap, inventories, ...options });

test("per server, every unwatched native copy of a Plekt-watched item becomes one action; watched copies and other items are left alone", () => {
  const result = plan(snapshot({ playstate: [ps("1", "watched"), ps("2", "watched")] }), [
    inv("c1", "plex", serverRecord("c1", "hd", "unwatched", "1"), serverRecord("c1", "uhd", "unwatched", "1"), serverRecord("c1", "w", "watched", "2")),
    inv("c2", "emby", serverRecord("c2", "e1", "unwatched", "1"), serverRecord("c2", "e2", "unwatched", "2")),
  ]);
  assert.deepEqual(result.writes.map((a) => [a.connectionId, a.payload.itemId]), [["c1", "hd"], ["c1", "uhd"], ["c2", "e1"], ["c2", "e2"]]);
  const [c1, c2] = result.servers;
  assert.deepEqual([c1.writes, c1.converged, c2.writes, c2.converged], [2, 1, 2, 0]);
  assert.equal(result.writes[0].payload.watchedAt, "2024-03-03T10:00:00.000Z");
  assert.equal(result.writes[0].payload.dateSource, "plekt_watched_at");
  assert.deepEqual(result.writes[0].payload.libraryIds, ["lib"]);
});

test("a mixed-state item (one copy watched, one not) pushes only the unwatched copy", () => {
  const result = plan(snapshot({ playstate: [ps("1", "watched")] }), [inv("c1", "plex", serverRecord("c1", "hd", "watched", "1"), serverRecord("c1", "uhd", "unwatched", "1"))]);
  assert.deepEqual(result.writes.map((a) => a.payload.itemId), ["uhd"]);
});

test("there is no implicit unwatch: Plekt-unwatched, Plekt-unknown and server-only watches produce no action", () => {
  const result = plan(snapshot({ playstate: [ps("1", "unwatched"), ps("2", "watched")] }), [
    inv("c1", "plex", serverRecord("c1", "a", "watched", "1"), serverRecord("c1", "b", "watched", "3"), serverRecord("c1", "c", "unwatched", "1"), serverRecord("c1", "d", "watched", "2")),
  ]);
  assert.deepEqual([result.writes.length, result.unwatches.length], [0, 0]);
});

test("a Plekt-watched item a server lacks is unresolved as missing_item, not written", () => {
  const result = plan(snapshot({ playstate: [ps("1", "watched")] }), [inv("c1", "plex", serverRecord("c1", "x", "unwatched", "9")), inv("c2", "emby")]);
  assert.equal(result.writes.length, 0);
  assert.deepEqual(result.unresolved.map((u) => [u.connectionId, u.reason]), [["c1", "missing_item"], ["c2", "missing_item"]]);
  assert.deepEqual(result.servers.map((s) => s.unresolved), [{ missing_item: 1 }, { missing_item: 1 }]);
});

test("the not-on-server list keeps the title, season, episode and server per server, capped per server", () => {
  const entries = [
    { reason: "missing_item", detail: "not_on_server", connectionId: "c1", title: "Show", season: 2, episode: 3 },
    { reason: "missing_item", detail: "not_on_server", connectionId: "c2", title: "Show", season: 2, episode: 3 },
    { reason: "missing_item", detail: "not_on_server", connectionId: "c2", title: "Movie 1", season: null, episode: null },
    { reason: "ambiguous_identity", connectionId: "c1", title: "Twin" },
  ];
  assert.deepEqual(notOnServerSample(entries), [
    { connectionId: "c1", title: "Show", season: 2, episode: 3 }, { connectionId: "c2", title: "Show", season: 2, episode: 3 }, { connectionId: "c2", title: "Movie 1", season: null, episode: null },
  ]);
  const many = Array.from({ length: 1500 }, (_, i) => ({ reason: "missing_item", connectionId: i % 2 ? "c1" : "c2", title: `T${i}` }));
  assert.deepEqual([notOnServerSample(many).length, notOnServerSample(many, 10).length], [1500, 20], "the cap applies per server");
  const result = plan(snapshot({ playstate: [ps("1", "watched"), { media_type: "episode", title: "Show 7", tvdb_id: "7", season: 2, episode: 3, state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z" }] }),
    [inv("c1", "plex"), inv("c2", "emby", serverRecord("c2", "e", "unwatched", "1"))]);
  assert.deepEqual(notOnServerSample(result.unresolved).map((row) => [row.connectionId, row.title, row.season, row.episode]), [["c1", "Movie 1", null, null], ["c1", "Show 7", 2, 3], ["c2", "Show 7", 2, 3]],
    "episodes keep their season and episode; a server that has the item is not listed for it");
});

test("ambiguous identity is reported, never written: same-title remake and conflicting IDs", () => {
  const remake = plan(snapshot({ playstate: [ps("31", "watched", { title: "Same Title" })] }), [
    inv("c1", "plex", serverRecord("c1", "r", "unwatched", "32", { title: "Same Title", ids: { imdb: "tt32" } })),
  ]);
  assert.equal(remake.writes.length, 0);
  assert.ok(remake.unresolved.some((u) => u.reason === "ambiguous_identity"));
  const conflicting = plan(snapshot({ playstate: [ps("5", "watched", { imdb_id: "tt1" })] }), [
    inv("c1", "plex", { ...serverRecord("c1", "q", "unwatched", "5"), media: { type: "movie", title: "Movie 5", ids: { tmdb: "5", imdb: "tt2" } } }),
  ]);
  assert.equal(conflicting.writes.length, 0);
  assert.ok(conflicting.unresolved.some((u) => u.reason === "ambiguous_identity"));
});

test("two Plekt identities for one episode are two unresolved entries told apart by their IDs; a repeat is stored once", () => {
  const episode = (imdb, extra = {}) => ({ media_type: "episode", title: "Gold Show - S10E10", season: 10, episode: 10, imdb_id: imdb, state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z", ...extra });
  // The server holds a same-titled episode under another ID: a candidate, so both identities are couldn't match there.
  const candidate = { source: "provider", kind: "playstate", connectionId: "c1", itemId: "s1", state: "unwatched", copies: ["s1"], libraryIds: ["lib"], lastPlayedAt: 0,
    media: { type: "episode", title: "Gold Show", season: 10, episode: 10, idScope: "series", ids: { tvdb: "999" } } };
  const result = plan(snapshot({ playstate: [episode("tt6186672", { tmdb_id: "71322" }), episode("tt36178596")] }), [inv("c1", "silo", candidate)]);
  const entries = result.unresolved.filter((u) => u.title.startsWith("Gold Show") && u.ids);
  assert.equal(entries.length, 2, JSON.stringify(result.unresolved));
  assert.deepEqual(entries.map((u) => u.ids).sort(), ["IMDb tt36178596", "IMDb tt6186672, TMDB 71322"]);
  assert.equal(new Set(entries.map((u) => `${u.reason}|${u.ids}`)).size, 2);
  // The stored sample keeps one entry per connection, item, identity and reason.
  const sample = unresolvedSample([...entries, ...entries.map((u) => ({ ...u }))]);
  assert.equal(sample.length, 2);
});

test("a provider that cannot mark played is a provider limitation, not a write", () => {
  const result = plan(snapshot({ playstate: [ps("1", "watched")] }), [inv("c1", "plex", serverRecord("c1", "a", "unwatched", "1"))], { supports: () => false });
  assert.equal(result.writes.length, 0);
  assert.deepEqual(result.unresolved.map((u) => u.reason), ["provider_limitation"]);
});

test("the plan is deterministic whatever the record order", () => {
  const records = [serverRecord("c1", "a", "unwatched", "1"), serverRecord("c1", "b", "unwatched", "2"), serverRecord("c1", "c", "unwatched", "1")];
  const snap = snapshot({ playstate: [ps("1", "watched"), ps("2", "watched")] });
  const first = plan(snap, [inv("c1", "plex", ...records)]);
  const second = plan(snap, [inv("c1", "plex", ...[...records].reverse())]);
  assert.deepEqual(first.writes.map((a) => a.key), second.writes.map((a) => a.key));
});

test("Silo: one write per group, every native copy read back; a copy still unwatched is a provider limitation, not a failure", async () => {
  const result = plan(snapshot({ playstate: [ps("1", "watched")] }), [inv("s1", "silo", serverRecord("s1", "d1", "unwatched", "1"), serverRecord("s1", "d2", "unwatched", "1"))]);
  assert.equal(result.writes.length, 1);
  assert.deepEqual(result.writes[0].payload.itemIds, ["d1", "d2"]);
  const played = { d1: true, d2: false };
  const handlers = createPushOutHandlers({ loadConfig: async () => ({ connections: { s1: { provider: "silo" } } }), ops: { readPlayed: async (_p, _c, id) => played[id] } });
  const action = { kind: "push_watched", payload: result.writes[0].payload };
  const partial = await handlers.readback(action, { runId: "r" });
  assert.equal(partial.applied, true);
  assert.deepEqual(partial.outcome.copyOutcomes, { d2: "provider_limitation" });
  played.d2 = true;
  assert.equal((await handlers.readback(action, { runId: "r" })).outcome.providerLimitation, undefined);
  played.d1 = false;
  assert.equal((await handlers.readback(action, { runId: "r" })).applied, false, "the written item itself still unwatched is a mismatch");
});

// ---- the stage over the real tenant database, fake providers ----
const providerOf = { p1: "plex", p2: "emby", p3: "plex" };
const config = { connections: { p1: { provider: "plex", connectionId: "p1" }, p2: { provider: "emby", connectionId: "p2" }, p3: { provider: "plex", connectionId: "p3" } } };
const world = { items: new Map(), calls: [], unplays: [], failWrite: new Set(), noop: new Set() };
const put = (connectionId, id, tmdb, played, extra = {}) => world.items.set(id, { connectionId, id, tmdb, imdb: extra.imdb, played, title: extra.title || `Movie ${tmdb}` });
const ops = {
  readPlayed: async (_provider, _config, id) => (world.items.has(id) ? world.items.get(id).played : null),
  markPlayed: async (provider, _config, { itemId, playedAt }) => {
    world.calls.push({ provider, itemId, playedAt });
    if (world.failWrite.has(itemId)) throw new Error("server rejected the write");
    if (!world.noop.has(itemId)) world.items.get(itemId).played = true;
    return { status: "fulfilled", itemId, dateApplied: provider !== "plex" && Boolean(playedAt) };
  },
  markUnplayed: async (_provider, _config, { itemId }) => { world.unplays.push(itemId); world.items.get(itemId).played = false; return { status: "fulfilled", itemId }; },
};
const serverItems = (connectionId) => [...world.items.values()].filter((item) => item.connectionId === connectionId)
  .map((item) => ({ id: item.id, state: item.played ? "watched" : "unwatched", tmdb: item.tmdb, imdb: item.imdb, title: item.title }));
const adapterFor = () => {
  const base = (connectionId) => fakeAdapter({ libraries: { get lib() { return serverItems(connectionId); } } });
  const wrap = (method) => (connection, options) => base(connection.connectionId)[method](connection, options);
  return { verifiesCompleteness: true, fetchPlayed: wrap("fetchPlayed"), fetchUnplayed: wrap("fetchUnplayed"),
    normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1_700_000_000_000, media: { type: "movie", title: item.title, ids: item.imdb ? { imdb: item.imdb } : { tmdb: item.tmdb } } }) };
};
const fingerprint = async ({ connectionId }) => `watched:${[...world.items.values()].filter((item) => item.connectionId === connectionId && item.played).length}`;
const real = () => ({ readRevision: () => { refreshDataVersion(); return getDataVersion(); }, readSnapshot: () => readReconciliationSnapshot(db, { tenantId: "t" }) });
const movie = (tmdb) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb }, isValid: true });
const plektWatches = async (tmdb, at = "2024-03-03T10:00:00.000Z") => {
  await insertWatchRecord(mediaToWatchRecord({ ...movie(tmdb), watched_at: at }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...movie(tmdb), source: "plex" }, "watched", at, { skipInvalidate: true });
};
const plektUnwatches = (tmdb) => upsertPlaystateForMedia({ ...movie(tmdb), source: "manual" }, "unwatched", new Date().toISOString(), { skipInvalidate: true });
const plektRows = () => ({ history: db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, playstate: db.prepare("SELECT state, updated_at FROM playstate ORDER BY media_key").all() });
const reset = () => {
  for (const table of ["manual_watch_reviews", "watch_history", "playstate", "loop_keys", "tracker_write_intents"]) db.prepare(`DELETE FROM ${table}`).run();
  world.items.clear(); world.calls.length = 0; world.unplays.length = 0; world.failWrite.clear(); world.noop.clear();
};
const newHandlers = (extra = {}) => createPushOutHandlers({ ops, loadConfig: async () => config, assertLease: () => {}, ...extra });

test.afterEach(() => { const active = store.getActiveWizardRun(); if (active) store.cancelWizardRun(active.id); });

async function prepare(servers, { isCancelled, handlerOptions, batchSize = 2, beforePreview } = {}) {
  const run = store.createWizardRun({ scope: scopeOf(servers.map((id) => [id, "lib"])) });
  store.setWizardStage(run.id, "scan", "queued");
  const handlers = newHandlers(handlerOptions);
  const { deps } = makeDeps({ adapters: { plex: adapterFor(), emby: adapterFor() }, handlers: { push_out: handlers, review: createReviewHandlers() }, connections: providerOf, fingerprint, isCancelled, batchSize });
  Object.assign(deps, real());
  const scan = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(scan.status, "done");
  // Step 7: push out's preview is built while the run is on Review (prepare job), and decided there.
  store.setWizardStage(run.id, "review", "awaiting_approval", { expectStage: "scan" });
  if (beforePreview) beforePreview(run);
  const prepared = await runWizardStage({ runId: run.id, stage: "review", mode: "prepare" }, deps);
  assert.ok(prepared.status, "the Review prepare job finished");
  const current = store.getCurrentPreview(run.id, "push_out");
  assert.ok(current, "the push out preview is built on Review");
  return { run, deps, handlers, previewId: current.id, preview: current };
}
// Push out starts from Review (its approved writes only): the run moves to push out, then the stage applies.
const enterPushOut = (t) => {
  const run = store.getWizardRun(t.run.id);
  if (run.stage === "review") assert.ok(store.setWizardStage(t.run.id, "push_out", "queued", { expectStage: "review" }));
};
const applyAll = async (t) => { approveWizardPreview(t.run.id, t.previewId); enterPushOut(t); return runWizardStage({ runId: t.run.id, stage: "push_out", mode: "apply" }, t.deps); };
const applyNow = (t) => { enterPushOut(t); return runWizardStage({ runId: t.run.id, stage: "push_out", mode: "apply" }, t.deps); };
const finish = (t) => { store.cancelWizardRun(t.run.id); reset(); };
const pending = (t) => store.listActionsByStatus(t.previewId, "pending");

async function standard() {
  reset();
  await plektWatches("1"); await plektWatches("2");
  put("p1", "a1", "1", false); put("p1", "a2", "1", false); put("p1", "a3", "2", true);
  put("p2", "e1", "1", false); put("p2", "e2", "2", false);
  return prepare(["p1", "p2"]);
}

test("preview counts per server and writes nothing; apply fans out to every copy with Plekt's date and records the echo marker", async () => {
  const t = await standard();
  assert.deepEqual(t.preview.summary.servers.map((s) => [s.connectionId, s.writes, s.converged]), [["p1", 2, 1], ["p2", 2, 0]]);
  assert.equal(t.preview.summary.writes, 4);
  assert.equal(t.preview.summary.servers[0].dateNote, PLEX_PREVIEW_DATE_NOTE, "the preview says Plex cannot take the date");
  assert.match(PLEX_PREVIEW_DATE_NOTE, /will record/, "the preview note is in the future tense");
  assert.deepEqual(world.calls, [], "the preview writes nothing");
  const plektBefore = plektRows();
  const result = await applyAll(t);
  assert.deepEqual([result.status, result.succeeded, result.failed], ["done", 4, 0]);
  assert.deepEqual(world.calls.map((c) => c.itemId).sort(), ["a1", "a2", "e1", "e2"]);
  assert.ok(world.calls.filter((c) => c.provider === "emby").every((c) => c.playedAt.startsWith("2024-03-03")), "Emby gets Plekt's watched_at");
  const succeeded = store.listActionsByStatus(t.previewId, "succeeded");
  const plexOutcome = succeeded.find((a) => a.payload.provider === "plex").outcome;
  assert.deepEqual([plexOutcome.dateApplied, plexOutcome.dateNote], [false, PLEX_DATE_NOTE]);
  const embyOutcome = succeeded.find((a) => a.payload.provider === "emby").outcome;
  assert.deepEqual([embyOutcome.dateApplied, embyOutcome.watchedAt.slice(0, 10)], [true, "2024-03-03"]);
  assert.deepEqual(plektRows(), plektBefore, "Plekt is unchanged by push out");
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "done");
  const target = { provider: "plex", connectionId: "p1", serverId: "", serverName: "" };
  assert.equal(await isRecentWizardPlayedEcho({ ...movie("1"), itemId: "a1" }, target, createLoopStore()), true, "the wizard_mark marker is recorded");
  finish(t);
});

test("the wizard's own writes do not read as drift: library fingerprints are adjusted per landed write", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId);
  assert.deepEqual(store.getPreview(t.previewId).fingerprints.map((f) => f.fingerprint), ["watched:1", "watched:0"]);
  const result = await applyNow(t);
  assert.equal(result.status, "done", "four writes across several batches, no self-triggered drift");
  assert.deepEqual(store.getPreview(t.previewId).fingerprints.map((f) => f.fingerprint), ["watched:3", "watched:2"]);
  assert.equal(await detectPreviewDrift({ preview: store.getPreview(t.previewId), deps: { ...t.deps, handlers: undefined } }), null);
  finish(t);
});

test("an outside change to a server's watched count never voids the preview: the count is re-baselined and each item is rechecked", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  put("p2", "outside", "7", true); // someone watched something on Emby after the preview
  const result = await applyNow(t);
  // Step 7: Push out finishes with what was approved on Review; the held rest is recorded as not applied.
  assert.deepEqual([result.status, result.succeeded, result.held], ["done", 2, 2]);
  assert.equal(store.getPreview(t.previewId).status, "stale", "the finished stage closes its preview (Step 7)");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").length, 2, "the held actions are recorded as not applied");
  assert.equal(store.getPreview(t.previewId).fingerprints.find((f) => f.connectionId === "p2").fingerprint, "watched:1", "re-baselined");
  finish(t);
});

test("a lost fingerprint adjustment (restart between a landed write and its +1) does not stale the preview or skip held actions", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  const [landed] = pending(t).filter((a) => !a.held);
  assert.ok(store.markActionInFlight(landed.id));
  world.items.get(landed.payload.itemId).played = true; // landed, adjustment never recorded
  const result = await applyNow(t);
  assert.equal(result.status, "done");
  assert.equal(store.getPreview(t.previewId).status, "stale", "the finished stage closes its preview (Step 7)");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").filter((a) => a.error === "not_applied").length, 2, "held actions are recorded as not applied");
  finish(t);
});

test("no implicit unwatch: Plekt-unwatched items and server-only watches are never touched by push out", async () => {
  reset();
  await plektUnwatches("4");
  await plektWatches("5");
  put("p1", "x4", "4", true); put("p1", "x5", "5", false); put("p1", "x6", "6", true);
  const t = await prepare(["p1"]);
  assert.deepEqual([t.preview.summary.writes, t.preview.summary.unwatches], [1, 0]);
  await applyAll(t);
  assert.deepEqual(world.unplays, []);
  assert.deepEqual([world.items.get("x4").played, world.items.get("x6").played], [true, true]);
  finish(t);
});

test("missing items and ambiguous identity are summarised as unresolved, with no write", async () => {
  reset();
  await plektWatches("8"); await plektWatches("31");
  put("p1", "m1", "99", false);
  put("p1", "r1", "32", false, { title: "Movie 31", imdb: "tt32" }); // same title as Plekt's 31, no shared id namespace
  const t = await prepare(["p1"]);
  assert.equal(t.preview.summary.writes, 0);
  assert.ok(t.preview.summary.unresolvedByReason.missing_item >= 1);
  assert.ok(t.preview.summary.unresolvedByReason.ambiguous_identity >= 1);
  assert.ok(t.preview.summary.unresolved.length > 0);
  // The titles behind the "not on server" count are kept for the read-only paged list (title and server; counts are unchanged).
  const gone = store.listWizardActionItems(t.run.id, { stage: "push_out", status: "not_on_server", connectionId: "p1" });
  const missing = t.preview.summary.unresolvedByReason.missing_item;
  assert.deepEqual([gone.total, gone.count], [missing, missing]);
  assert.ok(gone.items.some((row) => row.connectionId === "p1" && row.title === "Movie 8" && row.season === null));
  const result = await applyAll(t);
  assert.equal(result.succeeded, 0);
  assert.deepEqual(world.calls, []);
  finish(t);
});

// ---- retry of rejected reviews ----
function queueReview(tmdb, connectionId, itemIds, { rejectRequested = false } = {}) {
  const provider = providerOf[connectionId];
  const review = reviews.enqueueWizardManualWatchReview({ ...movie(tmdb), source: provider }, {
    connectionId, wizard: { kind: "plekt_unwatch", reasons: ["plekt_unwatch"], provider, itemIds, watchedItemIds: itemIds, libraryIds: ["lib"], runId: "r" },
  }).review;
  if (rejectRequested) reviews.updateWizardReviewMeta(review.id, { rejectRequested: true, lastError: "server unavailable", attempts: 1 });
  return review;
}

test("a reject that failed is retried by push out, and a decision made at the push out stage is pushed too; nothing else unwatches", async () => {
  reset();
  for (const tmdb of ["10", "11", "12"]) await plektUnwatches(tmdb);
  put("p1", "f1", "10", true); put("p1", "f2", "11", true); put("p1", "f3", "12", true);
  const failed = queueReview("10", "p1", ["f1"], { rejectRequested: true });
  const queuedLater = queueReview("11", "p1", ["f2"]);
  const untouched = queueReview("12", "p1", ["f3"]); // pending, no reject requested: stays for a human
  let decision;
  let stageAfterDecision;
  const t = await prepare(["p1"], { beforePreview: (run) => {
    // Step 7: the decision is made on Review; the prepare job then rebuilds push out's preview with it.
    decision = startReviewDecisions({ runId: run.id, decision: "reject", reviews: selectWizardReviews({ connectionId: "p1", ids: [queuedLater.id] }) });
    stageAfterDecision = store.getWizardRun(run.id).stage;
  } });
  assert.equal(stageAfterDecision, "review", "a decision on Review does not move the run");
  assert.ok(decision.approvedAt);
  assert.equal(t.preview.summary.unwatches, 2);
  const result = await applyAll(t);
  assert.deepEqual([result.status, result.succeeded], ["done", 2]);
  assert.deepEqual(world.unplays.sort(), ["f1", "f2"]);
  assert.equal(world.items.get("f3").played, true);
  assert.equal(reviews.getManualWatchReview(failed.id).status, "dismissed");
  assert.equal(reviews.getManualWatchReview(untouched.id).status, "pending");
  finish(t);
});

test("review decisions run at any stage of an active run without moving it", async () => {
  reset();
  await plektUnwatches("20");
  put("p1", "g1", "20", true);
  const review = queueReview("20", "p1", ["g1"]);
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  store.setWizardStage(run.id, "push_out", "awaiting_approval");
  startReviewDecisions({ runId: run.id, decision: "reject", reviews: selectWizardReviews({ connectionId: "p1" }) });
  const { deps } = makeDeps({ adapters: {}, handlers: { review: createReviewHandlers({ loadConfig: async () => config, ops, loopStore: createLoopStore() }) } });
  const result = await runWizardStage({ runId: run.id, stage: "review", mode: "apply" }, deps);
  assert.deepEqual([result.status, result.succeeded], ["done", 1]);
  assert.equal(reviews.getManualWatchReview(review.id).status, "dismissed");
  const after = store.getWizardRun(run.id);
  assert.deepEqual([after.stage, after.stageStatus], ["push_out", "awaiting_approval"], "the stage the user was on is untouched");
  store.cancelWizardRun(run.id);
  reset();
});

test("deciding is refused before pull in has begun", () => {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  assert.throws(() => startReviewDecisions({ runId: run.id, decision: "reject", reviews: [{}] }), { code: "STAGE_ORDER" });
  store.cancelWizardRun(run.id);
});

// ---- drift, cancellation, restart, failures ----
test("drift before a write: Plekt unwatching an item skips only that item's actions; the rest still land", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId);
  await plektUnwatches("1");
  const result = await applyNow(t);
  assert.deepEqual([result.status, result.succeeded, result.skipped], ["done", 1, 3]);
  assert.equal(world.calls.some((c) => ["a1", "a2", "e1"].includes(c.itemId)), false, "an item Plekt unwatched is never written");
  assert.deepEqual(world.calls.map((c) => c.itemId), ["e2"]);
  // Step 7: the finished stage closes its preview; unapproved actions are recorded as not applied.
  assert.equal(store.getPreview(t.previewId).status, "stale");
  finish(t);
});

test("drift before a write: the item recheck reads the server item itself", async () => {
  const t = await standard();
  const [watchedByNow, missing, fine] = pending(t).slice(0, 3);
  world.items.get(watchedByNow.payload.itemId).played = true;
  world.items.delete(missing.payload.itemId);
  assert.deepEqual(await t.handlers.recheck(watchedByNow, { runId: t.run.id }), { skip: true, reason: "already_watched_on_server" });
  assert.deepEqual(await t.handlers.recheck(missing, { runId: t.run.id }), { skip: true, reason: "server_item_missing" });
  assert.deepEqual(await t.handlers.recheck(fine, { runId: t.run.id }), { ok: true });
  finish(t);
});

test("cancellation stops at an action boundary; resuming writes each remaining item exactly once", async () => {
  reset();
  for (const tmdb of ["1", "2", "3"]) await plektWatches(tmdb);
  put("p1", "c1", "1", false); put("p1", "c2", "2", false); put("p1", "c3", "3", false);
  let cancelAfter = 1;
  const t = await prepare(["p1"], { isCancelled: async () => world.calls.length >= cancelAfter, batchSize: 5 });
  const first = await applyAll(t);
  assert.equal(first.status, "cancelled");
  assert.equal(world.calls.length, 1);
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "idle");
  cancelAfter = 99;
  const second = await applyNow(t);
  assert.equal(second.status, "done");
  assert.deepEqual(world.calls.map((c) => c.itemId).sort(), ["c1", "c2", "c3"], "no item written twice");
  finish(t);
});

test("restart mid-batch: an in-flight write that landed is settled by readback and never repeated; one that did not is written once", async () => {
  reset();
  for (const tmdb of ["1", "2", "3"]) await plektWatches(tmdb);
  put("p1", "i1", "1", false); put("p1", "i2", "2", false); put("p1", "i3", "3", false);
  const t = await prepare(["p1"], { batchSize: 5 });
  approveWizardPreview(t.run.id, t.previewId);
  const [landed, lost] = pending(t);
  assert.ok(store.markActionInFlight(landed.id)); assert.ok(store.markActionInFlight(lost.id));
  world.items.get(landed.payload.itemId).played = true; // the worker died after the server took this write
  let result = await applyNow(t);
  // The landed write never reached the fingerprint adjustment, so the count differs: a rebuild, not a double write.
  if (result.status === "preview_ready") result = (approveWizardPreview(t.run.id, result.previewId), await applyNow(t));
  assert.equal(result.status, "done");
  assert.equal(world.calls.filter((c) => c.itemId === landed.payload.itemId).length, 0, "a landed write is never repeated");
  assert.equal(world.calls.filter((c) => c.itemId === lost.payload.itemId).length, 1, "the lost write is written exactly once");
  assert.ok([...world.items.values()].every((item) => item.played));
  finish(t);
});

test("partial failure: one rejected write fails alone, the rest land, and the failed item is planned again", async () => {
  reset();
  for (const tmdb of ["1", "2", "3"]) await plektWatches(tmdb);
  put("p1", "k1", "1", false); put("p1", "k2", "2", false); put("p1", "k3", "3", false);
  world.failWrite.add("k2");
  const t = await prepare(["p1"], { batchSize: 5 });
  const result = await applyAll(t);
  assert.deepEqual([result.succeeded, result.failed], [2, 1]);
  assert.match(store.listActionsByStatus(t.previewId, "failed")[0].error, /server rejected the write/);
  assert.equal(world.items.get("k2").played, false);
  world.failWrite.clear();
  // Step 7: the failed write is planned again on Review (a prepare job), where it is decided again.
  assert.ok(store.setWizardStage(t.run.id, "review", "awaiting_approval", { expectStage: "push_out" }));
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const again = store.getCurrentPreview(t.run.id, "push_out");
  assert.ok(again && again.id !== t.previewId, "a fresh push out preview is built on Review");
  assert.deepEqual(store.listActionsByStatus(again.id, "pending").map((a) => a.payload.itemId), ["k2"]);
  finish(t);
});

test("readback mismatch: a write the server did not keep is failed, never counted as success", async () => {
  reset();
  await plektWatches("1");
  put("p1", "n1", "1", false);
  world.noop.add("n1");
  const t = await prepare(["p1"]);
  const result = await applyAll(t);
  assert.deepEqual([result.succeeded, result.failed], [0, 1]);
  assert.equal(store.listActionsByStatus(t.previewId, "failed")[0].error, "readback_mismatch");
  finish(t);
});

test("out of scope: a connection or library outside the run is never written, even from a hand-built action", async () => {
  reset();
  await plektWatches("1");
  put("p1", "s1", "1", false);
  put("p3", "unrelated", "1", false); // an unrelated Plex share that is not in the run's scope
  const t = await prepare(["p1"]);
  await applyAll(t);
  assert.deepEqual(world.calls.map((c) => c.itemId), ["s1"]);
  assert.equal(world.items.get("unrelated").played, false);
  const base = { kind: "push_watched", payload: { connectionId: "p1", provider: "plex", itemId: "unrelated", libraryIds: ["lib"], media: movie("1") } };
  const outOfScope = { skip: true, reason: "out_of_scope" };
  assert.deepEqual(await t.handlers.recheck({ ...base, payload: { ...base.payload, connectionId: "p3" } }, { runId: t.run.id }), outOfScope);
  assert.deepEqual(await t.handlers.recheck({ ...base, payload: { ...base.payload, libraryIds: ["other-lib"] } }, { runId: t.run.id }), outOfScope);
  assert.deepEqual(await t.handlers.recheck({ ...base, payload: { ...base.payload, libraryIds: [] } }, { runId: t.run.id }), outOfScope);
  finish(t);
});

test("a lost lease stops before the write", async () => {
  reset();
  await plektWatches("1");
  put("p1", "l1", "1", false);
  const t = await prepare(["p1"]);
  approveWizardPreview(t.run.id, t.previewId);
  const leaseThief = { ...t.handlers, recheck: async (action, ctx) => { db.prepare("UPDATE sync_wizard_runs SET lease_epoch = lease_epoch + 1 WHERE id = ?").run(t.run.id); return t.handlers.recheck(action, ctx); } };
  enterPushOut(t);
  const result = await runWizardStage({ runId: t.run.id, stage: "push_out", mode: "apply" }, { ...t.deps, handlers: { push_out: leaseThief } });
  assert.equal(result.status, "lease_lost");
  assert.deepEqual(world.calls, []);
  finish(t);
});

// ---- Review-stage gating (Step 7): push out's writes are decided on Review, Push out only applies ----
// The four tests that approved in the middle of Push out are replaced by these, which decide on Review first.
test("push out approval during Review: approving one server releases only that server, the rest stay held, and push out writes only the approved part", async () => {
  const t = await standard();
  assert.equal(store.getWizardRun(t.run.id).stage, "review");
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  assert.equal(store.getPreview(t.previewId).status, "current");
  assert.deepEqual(store.actionCounts(t.run.id, "push_out").push_out, { pending: 2, held: 2 });
  assert.deepEqual(world.calls, [], "approving writes nothing");
  const first = await applyNow(t);
  assert.deepEqual([first.status, first.succeeded, first.held], ["done", 2, 2]);
  assert.deepEqual(world.calls.map((c) => c.provider), ["plex", "plex"]);
  const run = store.getWizardRun(t.run.id);
  assert.deepEqual([run.stage, run.stageStatus], ["push_out", "done"]);
  assert.equal(world.items.get("e1").played, false, "a held write is never sent");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").filter((a) => a.error === "not_applied").length, 2, "held writes are recorded as not applied");
  finish(t);
});

test("push out start gate: approval is validated on Review, and with nothing approved nothing is written", async () => {
  const t = await standard();
  assert.throws(() => approveWizardPreview(t.run.id, t.previewId, { actionIds: [999999] }), { code: "NOTHING_SELECTED" });
  assert.throws(() => approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["nope"] }), { code: "NOTHING_SELECTED" });
  const unapproved = await applyNow(t);
  assert.equal(unapproved.status, "nothing_approved");
  assert.deepEqual(world.calls, []);
  const run = store.getWizardRun(t.run.id);
  assert.deepEqual([run.stage, run.stageStatus], ["push_out", "done"]);
  assert.equal(store.actionCounts(t.run.id, "push_out").push_out.skipped, 4, "every unapproved write is recorded as not applied");
  finish(t);
});

test("a push out preview can only be approved while its run is on Review or Push out", async () => {
  const t = await standard();
  store.setWizardStage(t.run.id, "pull_in", "done");
  assert.throws(() => approveWizardPreview(t.run.id, t.previewId), { code: "PREVIEW_STALE" });
  store.setWizardStage(t.run.id, "review", "awaiting_approval");
  approveWizardPreview(t.run.id, t.previewId);
  assert.ok(store.getPreview(t.previewId).approvedAt);
  finish(t);
});

test("restart mid-batch of a partial approval: in-flight released actions are settled, held actions are never written", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  const [landed, lost] = pending(t).filter((a) => !a.held);
  assert.ok(store.markActionInFlight(landed.id)); assert.ok(store.markActionInFlight(lost.id));
  world.items.get(landed.payload.itemId).played = true; // the worker died after the server took this write
  const result = await applyNow(t);
  assert.equal(world.calls.some((c) => c.provider === "emby"), false, "held Emby actions are never written");
  assert.equal(world.calls.filter((c) => c.itemId === landed.payload.itemId).length, 0, "the landed write is not repeated");
  assert.equal(result.status, "done");
  assert.equal(world.items.get(lost.payload.itemId).played, true, "the lost write was retried once");
  assert.equal(world.items.get("e1").played, false);
  assert.equal(world.items.get("e2").played, false);
  finish(t);
});

test("a change to a held item does not void the approved part: only the approved writes run, the held one stays unsent", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  await plektUnwatches("2"); // item 2 is held on Emby (e2)
  const first = await applyNow(t);
  assert.deepEqual([first.status, first.succeeded], ["done", 2], "the approved p1 actions are not voided by a held item's change");
  assert.equal(world.calls.some((c) => c.itemId === "e2"), false, "the changed, held item is never written");
  assert.equal(world.items.get("e1").played, false);
  finish(t);
});

test("approvals carry over when the push out preview is rebuilt on Review: the same idempotency key stays approved", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  const approvedKeys = store.listActionsByStatus(t.previewId, "pending", { released: true }).map((a) => a.idempotencyKey).sort();
  assert.equal(approvedKeys.length, 2);
  // A review decision (or any later Review job) rebuilds the preview from fresh server state.
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const rebuilt = store.getCurrentPreview(t.run.id, "push_out");
  assert.notEqual(rebuilt.id, t.previewId, "a fresh preview was built");
  assert.ok(rebuilt.approvedAt, "the rebuilt preview is approved for the carried actions");
  assert.deepEqual(store.listActionsByStatus(rebuilt.id, "pending", { released: true }).map((a) => a.idempotencyKey).sort(), approvedKeys);
  assert.equal(store.listActionsByStatus(rebuilt.id, "pending").filter((a) => a.held).length, 2, "what was not approved stays held");
  assert.deepEqual(store.getWizardRun(t.run.id).stage, "review");
  const result = await applyNow({ ...t, previewId: rebuilt.id });
  assert.deepEqual([result.status, result.succeeded], ["done", 2]);
  assert.deepEqual(world.calls.map((c) => c.provider), ["plex", "plex"]);
  finish(t);
});

test("a rebuilt preview does not approve anything new: an unapproved preview stays unapproved", async () => {
  const t = await standard();
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const rebuilt = store.getCurrentPreview(t.run.id, "push_out");
  assert.equal(rebuilt.approvedAt, null);
  assert.deepEqual(world.calls, []);
  finish(t);
});

const listed = (t, previewId = t.previewId) => store.listWizardActionItems(t.run.id, { stage: "push_out", previewId });

test("Review decisions: approve, hold back to unapproved, and reject a push out write, each reversible", async () => {
  const t = await standard();
  const [a, b] = pending(t);
  assert.equal(decideWizardPushOut(t.run.id, t.previewId, "approved", { actionIds: [a.id] }), 1);
  let items = listed(t).items;
  assert.deepEqual(items.map((i) => i.decision), ["approved", "held", "held", "held"]);
  assert.ok(items.every((i) => i.writeKind === "watched_mark" && i.kind === "push_watched" && i.idempotencyKey));
  decideWizardPushOut(t.run.id, t.previewId, "held", { idempotencyKeys: [a.idempotencyKey] });
  items = listed(t).items;
  assert.deepEqual(items.map((i) => [i.status, i.decision]), [["held", "held"], ["held", "held"], ["held", "held"], ["held", "held"]], "approved goes back to held, not applied");
  decideWizardPushOut(t.run.id, t.previewId, "rejected", { actionIds: [b.id] });
  items = listed(t).items;
  assert.deepEqual(items.find((i) => i.id === b.id).status, "rejected");
  assert.equal(listed(t).counts.rejected, 1);
  assert.equal(listed(t).counts.held, 3);
  assert.equal(store.listWizardActionItems(t.run.id, { stage: "push_out", previewId: t.previewId, status: "rejected" }).total, 1);
  decideWizardPushOut(t.run.id, t.previewId, "approved", { actionIds: [b.id] });
  assert.equal(listed(t).items.find((i) => i.id === b.id).decision, "approved", "a rejected write can be approved again");
  decideWizardPushOut(t.run.id, t.previewId, "rejected", { connectionIds: ["p1"] });
  assert.equal(listed(t).counts.rejected, 2, "a whole server can be rejected");
  assert.throws(() => decideWizardPushOut(t.run.id, t.previewId, "held", { actionIds: [999999] }), { code: "NOTHING_SELECTED" });
  assert.throws(() => decideWizardPushOut(t.run.id, t.previewId, "maybe", { actionIds: [a.id] }), { code: "INVALID_DECISION" });
  assert.deepEqual(world.calls, [], "deciding writes nothing");
  finish(t);
});

test("held and rejected choices carry over a rebuilt preview; a rejected write is silent in Summary", async () => {
  const t = await standard();
  const [a, b, c] = pending(t);
  decideWizardPushOut(t.run.id, t.previewId, "approved", { actionIds: [a.id, b.id] });
  decideWizardPushOut(t.run.id, t.previewId, "rejected", { actionIds: [c.id] });
  decideWizardPushOut(t.run.id, t.previewId, "held", { actionIds: [b.id] });
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const rebuilt = store.getCurrentPreview(t.run.id, "push_out");
  assert.notEqual(rebuilt.id, t.previewId);
  const byKey = new Map(listed(t, rebuilt.id).items.map((i) => [i.idempotencyKey, i.decision]));
  assert.deepEqual([byKey.get(a.idempotencyKey), byKey.get(b.idempotencyKey), byKey.get(c.idempotencyKey)], ["approved", "held", "rejected"]);
  const result = await applyNow({ ...t, previewId: rebuilt.id });
  assert.deepEqual([result.status, result.succeeded], ["done", 1], "only the approved write ran");
  assert.equal(world.calls.length, 1);
  assert.equal(listSummaryIssues(t.run.id).issues.some((i) => i.actionIds.includes(c.id)), false);
  finish(t);
});

test("Push out applies only approved writes: held and rejected ones are never sent", async () => {
  const t = await standard();
  const [a, b, c, d] = pending(t);
  decideWizardPushOut(t.run.id, t.previewId, "approved", { actionIds: [a.id, b.id, c.id] });
  decideWizardPushOut(t.run.id, t.previewId, "rejected", { actionIds: [b.id] });
  decideWizardPushOut(t.run.id, t.previewId, "held", { actionIds: [c.id] });
  const result = await applyNow(t);
  assert.deepEqual([result.status, result.succeeded], ["done", 1]);
  assert.deepEqual(world.calls.map((x) => x.itemId), [a.payload.itemId]);
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").filter((x) => x.error === "rejected").length, 1, "the rejected write stays rejected, not not_applied");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").filter((x) => x.error === "not_applied").length, 2, "held writes are recorded as not applied");
  assert.equal(d.status, "pending");
  finish(t);
});

test("a completed run reopens at Review without writing: the preview is rebuilt, rejected choices stay, approvals carry over", async () => {
  const t = await standard();
  const [a, b, c, d] = pending(t);
  decideWizardPushOut(t.run.id, t.previewId, "approved", { actionIds: [a.id, b.id] });
  decideWizardPushOut(t.run.id, t.previewId, "rejected", { actionIds: [d.id] });
  const done = await applyNow(t);
  assert.deepEqual([done.status, done.succeeded], ["done", 2]);
  completeWizardRun(t.run.id);
  const writes = world.calls.length;
  assert.deepEqual([store.getWizardRun(t.run.id).stage, store.getWizardRun(t.run.id).active], ["completed", false]);
  assert.ok(listSummaryIssues(t.run.id).counts.decide >= 1, "the held write is a decide issue");
  reopenWizardRun(t.run.id);
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const run = store.getWizardRun(t.run.id);
  assert.deepEqual([run.stage, run.stageStatus, run.active], ["review", "awaiting_approval", true]);
  assert.equal(world.calls.length, writes, "reopening writes nothing");
  const rebuilt = store.getCurrentPreview(t.run.id, "push_out");
  const byKey = new Map(listed(t, rebuilt.id).items.map((i) => [i.idempotencyKey, i.decision]));
  assert.equal(byKey.get(c.idempotencyKey), "held", "the write that was never approved is back to decide");
  assert.equal(byKey.get(d.idempotencyKey), "rejected", "a rejected write stays rejected");
  assert.equal(byKey.has(a.idempotencyKey), false, "a write that landed is not planned again");
  // Approvals made on the reopened Review carry over a further rebuild.
  const [again] = store.listActionsByStatus(rebuilt.id, "pending");
  decideWizardPushOut(t.run.id, rebuilt.id, "approved", { actionIds: [again.id] });
  await runWizardStage({ runId: t.run.id, stage: "review", mode: "prepare" }, t.deps);
  const next = store.getCurrentPreview(t.run.id, "push_out");
  assert.deepEqual(store.listActionsByStatus(next.id, "pending", { released: true }).map((x) => x.idempotencyKey), [again.idempotencyKey]);
  assert.equal(world.calls.length, writes);
  finish(t);
});

test("drift during Push out sends the run back to Review with the preview rebuilt and the approvals kept", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["p1"] });
  const approvedKeys = store.listActionsByStatus(t.previewId, "pending", { released: true }).map((a) => a.idempotencyKey).sort();
  // This stage voids its preview on drift (unlike the default item-scoped recheck), and a server changes outside the wizard.
  const driftDeps = { ...t.deps, handlers: { ...t.deps.handlers, push_out: { ...t.handlers, itemScopedDrift: false } } };
  put("p2", "outside", "9", true);
  enterPushOut(t);
  const result = await runWizardStage({ runId: t.run.id, stage: "push_out", mode: "apply" }, driftDeps);
  assert.equal(result.status, "review_again");
  const run = store.getWizardRun(t.run.id);
  assert.deepEqual([run.stage, run.stageStatus], ["review", "awaiting_approval"]);
  assert.equal(store.getPreview(t.previewId).status, "stale");
  const rebuilt = store.getCurrentPreview(t.run.id, "push_out");
  assert.ok(rebuilt && rebuilt.id !== t.previewId, "push out's preview was rebuilt");
  assert.deepEqual(store.listActionsByStatus(rebuilt.id, "pending", { released: true }).map((a) => a.idempotencyKey).sort(), approvedKeys, "approvals carried over");
  assert.deepEqual(world.calls, [], "nothing was written before the user saw the new preview");
  finish(t);
});


// ---- Summary issues and Retry failed writes (Step 7d) ----
test("a failed write is a Summary issue; Retry plans a fresh preview of only the safe failed writes, and a landed retry clears the issue", async () => {
  reset();
  for (const tmdb of ["1", "2", "3"]) await plektWatches(tmdb);
  put("p1", "k1", "1", false); put("p1", "k2", "2", false); put("p1", "k3", "3", false);
  world.failWrite.add("k2");
  const t = await prepare(["p1"], { batchSize: 5 });
  approveWizardPreview(t.run.id, t.previewId, { actionIds: pending(t).filter((a) => a.payload.itemId !== "k3").map((a) => a.id) });
  const applied = await applyNow(t);
  assert.deepEqual([applied.succeeded, applied.failed, applied.held], [1, 1, 1]);
  const before = listSummaryIssues(t.run.id);
  assert.deepEqual(before.issues.map((i) => [i.type, i.fix, i.title]), [["write_failed", "retry", "Movie 2"], ["not_applied", "decide", ""]]);
  assert.deepEqual(before.counts, { retry: 1, app_side: 0, decide: 1, total: 2 });
  assert.equal(before.retryActionIds.length, 1);
  completeWizardRun(t.run.id);
  assert.equal(store.getActiveWizardRun(), null);
  // Reopened at Review; the job plans only the failed safe write and approves it. k3 (never approved) is not part of the retry.
  world.failWrite.clear();
  reopenWizardRun(t.run.id);
  const retry = await runWizardStage({ runId: t.run.id, stage: "review", mode: "retry" }, t.deps);
  assert.deepEqual([retry.status, retry.retrying, retry.requested], ["retry_ready", 1, 1]);
  const preview = store.getCurrentPreview(t.run.id, "push_out");
  assert.deepEqual(store.listActionsByStatus(preview.id, "pending", { released: true }).map((a) => a.payload.itemId), ["k2"]);
  assert.equal(store.listActionsByStatus(preview.id, "skipped").find((a) => a.payload.itemId === "k3").error, "not_in_retry");
  world.calls.length = 0;
  const done = await applyNow({ ...t, previewId: preview.id });
  assert.deepEqual([done.status, done.succeeded], ["done", 1]);
  assert.deepEqual(world.calls.map((c) => c.itemId), ["k2"], "only the failed write is repeated");
  assert.deepEqual(listSummaryIssues(t.run.id).issues.map((i) => i.type), ["not_applied"], "the retried write is no longer an issue");
  finish(t);
});

test("Retry: a failed write whose item the server now holds as watched is settled, not retried", async () => {
  reset();
  await plektWatches("1");
  put("p1", "z1", "1", false);
  world.failWrite.add("z1");
  const t = await prepare(["p1"]);
  await applyAll(t);
  assert.equal(listSummaryIssues(t.run.id).counts.retry, 1);
  completeWizardRun(t.run.id);
  world.failWrite.clear(); world.items.get("z1").played = true; // fixed outside Plekt
  reopenWizardRun(t.run.id);
  const retry = await runWizardStage({ runId: t.run.id, stage: "review", mode: "retry" }, t.deps);
  assert.deepEqual([retry.status, retry.retrying], ["retry_ready", 0]);
  assert.equal(listSummaryIssues(t.run.id).counts.total, 0);
  assert.deepEqual(world.calls.map((c) => c.itemId), ["z1"], "only the original failed attempt wrote");
  finish(t);
});

// ---- tenant isolation ----
test("push out reads and plans per tenant: one tenant's Plekt state never reaches another's preview", async () => {
  reset();
  const [bob, carol] = users;
  put("p1", "t1", "70", false);
  const bobRun = await runWithUserContext(bob, async () => { await plektWatches("70"); return prepare(["p1"]); });
  assert.equal(bobRun.preview.summary.writes, 1);
  const carolRun = await runWithUserContext(carol, async () => prepare(["p1"]));
  assert.equal(carolRun.preview.summary.writes, 0, "carol's Plekt has no watch for the item");
  assert.equal(runWithUserContext(carol, () => store.getCurrentPreview(bobRun.run.id, "push_out")), null);
  assert.equal(runWithUserContext(bob, () => store.getCurrentPreview(carolRun.run.id, "push_out")), null);
  runWithUserContext(bob, () => store.cancelWizardRun(bobRun.run.id));
  runWithUserContext(carol, () => store.cancelWizardRun(carolRun.run.id));
  reset();
});

// ---- push_ids: approved Fix match IDs written to a Plex item ----
const idServer = (itemId, ids) => ({ source: "provider", kind: "playstate", connectionId: "c1", itemId, state: "unwatched", copies: [itemId], libraryIds: ["lib"], lastPlayedAt: 1, media: { type: "movie", title: "Tenet", ids } });
const fix = { connectionId: "c1", itemId: "5406", ids: { imdb: "tt6723592", tmdb: "577922" }, title: "Tenet", year: 2020 };

test("push out plans push_ids for a Plex, Emby or Jellyfin item missing the approved IDs, not for one that has them", () => {
  const missing = plan(snapshot(), [inv("c1", "plex", idServer("5406", { imdb: "tt0000001", tmdb: "1" }))], { idFixes: [fix] });
  assert.deepEqual(missing.idWrites.map((a) => [a.kind, a.key, a.payload.itemId, a.payload.ids]), [["push_ids", "ids:c1:5406", "5406", fix.ids]]);
  assert.equal(missing.servers[0].idWrites, 1);
  assert.equal(missing.writes.length, 0, "IDs are not a watched write");
  const held = plan(snapshot(), [inv("c1", "plex", idServer("5406", { imdb: "TT6723592", tmdb: "577922" }))], { idFixes: [fix] });
  assert.deepEqual(held.idWrites, [], "idempotent: IDs already match, nothing is planned again");
  const embyMissing = plan(snapshot(), [inv("c1", "emby", idServer("5406", {}))], { idFixes: [fix] });
  assert.deepEqual(embyMissing.idWrites.map((a) => [a.kind, a.payload.provider, a.payload.itemId, a.payload.ids]), [["push_ids", "emby", "5406", fix.ids]]);
  assert.deepEqual(plan(snapshot(), [inv("c1", "emby", idServer("5406", { imdb: "tt6723592", tmdb: "577922" }))], { idFixes: [fix] }).idWrites, [], "Emby already holds the approved IDs");
  assert.equal(plan(snapshot(), [inv("c1", "jellyfin", idServer("5406", {}))], { idFixes: [fix] }).idWrites[0]?.payload.provider, "jellyfin");
  assert.deepEqual(plan(snapshot(), [inv("c1", "plex", idServer("other", {}))], { idFixes: [fix] }).idWrites, [], "an item the scan did not see is not written");
  const episode = idServer("5406", {});
  episode.media.type = "episode";
  assert.deepEqual(plan(snapshot(), [inv("c1", "plex", episode)], { idFixes: [fix] }).idWrites, [], "a movie fix cannot follow the item key to an episode");
});

test("the Plex ID write is never called on plan or recheck, only on apply; readback is compared to the approved IDs", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["c1", "lib"]]) });
  const calls = { write: [], read: 0 };
  let held = { imdb: "tt0000001", tmdb: "1" };
  const fakeOps = {
    readIds: async () => { calls.read += 1; return held; },
    writeIds: async (provider, _config, args) => { calls.write.push([provider, args]); return { status: "fulfilled", itemId: args.itemId, matchedTo: "plex://movie/abc" }; },
  };
  const handlers = createPushOutHandlers({ ops: fakeOps, loadConfig: async () => ({ connections: { c1: { provider: "plex", connectionId: "c1" } } }), assertLease: () => {}, plektHoldsIds: () => true, readbackDelays: [] });
  const [action] = plan(snapshot(), [inv("c1", "plex", idServer("5406", held))], { idFixes: [fix] }).idWrites;
  assert.deepEqual(calls.write, [], "planning writes nothing");
  assert.deepEqual(await handlers.recheck(action, { runId: run.id }), { ok: true });
  assert.deepEqual(calls.write, [], "recheck writes nothing");
  const applied = await handlers.apply(action, { runId: run.id });
  assert.equal(calls.write.length, 1);
  assert.deepEqual(calls.write[0][1], { itemId: "5406", ids: fix.ids, expectedIds: held, title: "Tenet", year: 2020, searchTitle: "Tenet", searchYear: 2020 });
  assert.equal(applied.outcome.matchedTo, "plex://movie/abc");
  const notYet = await handlers.readback(action, {});
  assert.equal(notYet.applied, false);
  assert.deepEqual(notYet.outcome.stillMissing, ["imdb", "tmdb"]);
  held = { imdb: "tt6723592", tmdb: "577922", tvdb: "5" };
  assert.equal((await handlers.readback(action, {})).applied, true);
  // A repeat: the item now holds the IDs, so the recheck skips it and nothing is written twice.
  assert.deepEqual(await handlers.recheck(action, { runId: run.id }), { skip: true, reason: "already_has_ids" });
  assert.equal(calls.write.length, 1);
  store.cancelWizardRun(run.id);
});

test("recheck skips a push_ids when Plekt's copy lost the IDs or the Plex item is gone", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["c1", "lib"]]) });
  const base = { loadConfig: async () => ({ connections: { c1: { provider: "plex", connectionId: "c1" } } }), assertLease: () => {} };
  const [action] = plan(snapshot(), [inv("c1", "plex", idServer("5406", {}))], { idFixes: [fix] }).idWrites;
  const lost = createPushOutHandlers({ ...base, ops: { readIds: async () => ({}) }, plektHoldsIds: () => false });
  assert.deepEqual(await lost.recheck(action, { runId: run.id }), { skip: true, reason: "plekt_ids_changed_since_approval" });
  const gone = createPushOutHandlers({ ...base, ops: { readIds: async () => null }, plektHoldsIds: () => true });
  assert.deepEqual(await gone.recheck(action, { runId: run.id }), { skip: true, reason: "server_item_missing" });
  const changed = createPushOutHandlers({ ...base, ops: { readIds: async () => ({ tmdb: "42" }) }, plektHoldsIds: () => true });
  assert.deepEqual(await changed.recheck(action, { runId: run.id }), { skip: true, reason: "server_ids_changed_since_preview" });
  store.cancelWizardRun(run.id);
});

test("an approved Fix match writes Plekt's copy through updateWatchRecord (the media page write) and keeps dispatch state", async () => {
  reset();
  await insertWatchRecord(mediaToWatchRecord({ type: "movie", title: "Tenet", ids: { imdb: "tt6723592", tmdb: "577922" }, watched_at: "2024-03-03T10:00:00.000Z" }, "plex"), { skipInvalidate: true });
  const { createMatchHandlers } = await import("../server/src/utils/syncWizardMatchPlex.js");
  const matching = createMatchHandlers({ connectionOf: async () => ({}), ops: { readItem: async () => ({ Guid: [{ id: "tmdb://1" }] }) } });
  const picked = { id: 1, kind: "match_server", payload: { connectionId: "c1", itemId: "5406", plektIds: { imdb: "tt6723592", tmdb: "577922" }, fix: "wrong_ids", pickedIdentity: { tmdb: "577922", tvdb: "123", title: "Tenet", year: 2020 } } };
  const result = await matching.apply(picked, {});
  assert.equal(result.outcome.plektRowsUpdated.length, 1);
  assert.equal(db.prepare("SELECT tvdb_id FROM watch_history WHERE media_type='movie'").get().tvdb_id, "123");
  assert.equal((await matching.apply(picked, {})).outcome.plektRowsUpdated.length, 0, "a repeat writes nothing");
  assert.equal((await matching.readback(picked, {})).applied, true);
  reset();
});

test("an unwatch during the provider read prevents the approved write", async () => {
  reset();
  await plektWatches("1");
  put("p1", "a1", "1", false);
  const t = await prepare(["p1"], { handlerOptions: { ops: { ...ops, readPlayed: async () => {
    await plektUnwatches("1");
    return false;
  } } } });
  const result = await applyAll(t);
  assert.deepEqual(world.calls, []);
  assert.equal(result.skipped, 1);
  finish(t);
});

test("four-server scan, pull and approved push converge without a second write", async () => {
  reset();
  const { createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
  const connections = { p1: "plex", p2: "emby", j1: "jellyfin", s1: "silo" };
  const loadConfig = async () => ({ connections: Object.fromEntries(Object.entries(connections).map(([connectionId, provider]) => [connectionId, { connectionId, provider }])) });
  const scope = scopeOf(Object.keys(connections).map(id => [id, "lib"]));
  await plektWatches("1");
  for (const id of Object.keys(connections)) {
    put(id, id + "-local", "1", false);
    put(id, id + "-remote", "2", id === "p1");
  }
  put("p1", "second-copy", "1", false);
  for (const first of [true, false]) {
    const run = store.createWizardRun({ scope });
    const { deps } = makeDeps({ connections, fingerprint,
      adapters: Object.fromEntries(Object.values(connections).map(provider => [provider, adapterFor()])),
      handlers: { pull_in: createPullInHandlers({ ops, loadConfig }), review: createReviewHandlers(), push_out: newHandlers({ loadConfig }) },
    });
    Object.assign(deps, real());
    const stage = (stage, mode) => runWizardStage({ runId: run.id, stage, mode }, deps);
    store.setWizardStage(run.id, "scan", "queued");
    assert.equal((await stage("scan")).status, "done");
    store.setWizardStage(run.id, "pull_in", "queued");
    const pull = await stage("pull_in");
    assert.equal(store.getPreview(pull.previewId).summary.imports, first ? 1 : 0);
    approveWizardPreview(run.id, pull.previewId);
    assert.equal((await stage("pull_in", "apply")).status, "done");
    store.setWizardStage(run.id, "review", "awaiting_approval");
    await stage("review", "prepare");
    const push = store.getCurrentPreview(run.id, "push_out");
    assert.equal(push.summary.servers.length, 4);
    assert.equal(push.summary.writes, first ? 8 : 0);
    assert.equal((await applyAll({ run, deps, previewId: push.id })).status, "done");
    completeWizardRun(run.id);
    assert.equal(plektRows().history, 2);
    assert.deepEqual(world.calls.map(c => c.itemId).sort(), [...world.items.keys()].filter(id => id !== "p1-remote").sort());
    assert.ok([...world.items.values()].every(item => item.played));
    assert.deepEqual(world.unplays, []);
    assert.equal(db.prepare("SELECT count(*) n FROM tracker_write_intents").get().n, 0);
  }
  reset();
});


test("push_ids uses pickedIdentity searchTitle/searchYear and tolerates missing movie tvdb on Plex readback", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["c1", "lib"]]) });
  const mergedFix = {
    connectionId: "c1", itemId: "7620",
    ids: { imdb: "tt30325968", tmdb: "1395316", tvdb: "999999" },
    title: "Eden", year: 2025, searchTitle: "Eden.", searchYear: 2024,
  };
  let held = { imdb: "tt36206460", tmdb: "1451271" };
  let captured = null;
  const fakeOps = {
    readIds: async () => held,
    writeIds: async (_provider, _config, args) => { captured = args; return { status: "fulfilled", itemId: args.itemId, matchedTo: "plex://movie/eden" }; },
  };
  const handlers = createPushOutHandlers({ ops: fakeOps, loadConfig: async () => ({ connections: { c1: { provider: "plex", connectionId: "c1" } } }), assertLease: () => {}, plektHoldsIds: () => true, readbackDelays: [] });
  const [action] = plan(snapshot(), [inv("c1", "plex", idServer("7620", held))], { idFixes: [mergedFix] }).idWrites;
  await handlers.apply(action, { runId: run.id });
  assert.equal(captured.searchTitle, "Eden.");
  assert.equal(captured.searchYear, 2024);
  held = { imdb: "tt30325968", tmdb: "1395316" };
  assert.equal((await handlers.readback(action, {})).applied, true);
  assert.deepEqual(await handlers.recheck(action, { runId: run.id }), { skip: true, reason: "already_has_ids" });
  store.cancelWizardRun(run.id);
});


test("Plex push_ids readback waits briefly across bounded retries for asynchronous match metadata updates", async () => {
  const run = store.createWizardRun({ scope: scopeOf([["c1", "lib"]]) });
  const delays = [];
  let reads = 0;
  const fakeOps = {
    readIds: async () => (++reads >= 3 ? { imdb: "tt6723592", tmdb: "577922" } : { imdb: "tt0000001" }),
    writeIds: async () => ({ status: "fulfilled", itemId: "5406" }),
  };
  const handlers = createPushOutHandlers({
    ops: fakeOps,
    loadConfig: async () => ({ connections: { c1: { provider: "plex", connectionId: "c1" } } }),
    assertLease: () => {}, plektHoldsIds: () => true,
    readbackDelays: [500, 1000, 1500],
    sleep: async (ms) => { delays.push(ms); },
  });
  const [action] = plan(snapshot(), [inv("c1", "plex", idServer("5406", { imdb: "tt0000001" }))], { idFixes: [fix] }).idWrites;
  const result = await handlers.readback(action, {});
  assert.equal(result.applied, true);
  assert.equal(reads, 3);
  assert.deepEqual(delays, [500, 1000]);
  store.cancelWizardRun(run.id);
});
