import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter, makeDeps, scopeOf } from "./syncWizardHelpers.js";

// Review feedback 2 (9 December 2026): pull in queues its Manual Review items itself, with no approve or
// apply; "couldn't match" is counted per title; a server with no candidate counts it as not on server;
// a tracker's own ID mismatch is its own line.
const dataDir = makeTempDataDir("plekt-sync-wizard-autoreview-");
const { db, getDataVersion, refreshDataVersion } = await import("../server/src/db.js");
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage, approveWizardPreview, describeWizardRun, finishWizardStage, completeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
const { createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
const { planPushOut } = await import("../server/src/utils/syncWizardPushOut.js");
const { planTrackerDiff } = await import("../server/src/utils/syncWizardTrackerDiff.js");
const unresolvedLib = await import("../server/src/utils/syncWizardUnresolved.js");
const { readReconciliationSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const { listPendingWizardReviews, listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
saveUsersRegistry({ version: 1, users: [{ name: "dora", role: "user", passwordHash: "x" }, { name: "eve", role: "user", passwordHash: "x" }] }, dataDir);
const users = ["dora", "eve"].map((name) => ({ name, role: "user", dataDir: ensureTenantDataDir(name, dataDir) }));
test.after(() => { closeAllTenantDatabases(); db.close(); });

// ---- auto-queue over the real tenant database, with fake provider reads and no provider writes ----
const config = { connections: { p1: { provider: "plex" }, p2: { provider: "emby" } } };
const provider = { p1: "plex", p2: "emby" };
const world = { played: new Map(), writes: [] };
const ops = {
  readPlayed: async (_provider, _config, itemId) => (world.played.has(itemId) ? world.played.get(itemId) : null),
  markPlayed: async (...args) => { world.writes.push(["markPlayed", ...args]); throw new Error("pull in must never write to a server"); },
  markUnplayed: async (...args) => { world.writes.push(["markUnplayed", ...args]); throw new Error("pull in must never write to a server"); },
};
const real = { readRevision: () => { refreshDataVersion(); return getDataVersion(); }, readSnapshot: () => readReconciliationSnapshot(db, { tenantId: "t" }) };

function adapterOf(items) {
  const base = fakeAdapter({ libraries: { lib: items } });
  return { ...base, normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: item.lastPlayedAt ?? 1_700_000_000_000, releaseDate: null,
    media: { type: "movie", title: item.title || item.id, ids: item.ids } }) };
}

function depsFor(servers, { handlerOptions = {}, isCancelled } = {}) {
  const adapters = {};
  for (const [id, items] of Object.entries(servers)) adapters[provider[id]] = adapterOf(items);
  const handlers = createPullInHandlers({ ops, loadConfig: async () => config, ...handlerOptions });
  const { deps } = makeDeps({ adapters, handlers: { pull_in: handlers }, connections: provider, batchSize: 5, isCancelled });
  return Object.assign(deps, real);
}

async function scanned(servers, options) {
  const run = store.createWizardRun({ scope: scopeOf(Object.keys(servers).map((id) => [id, "lib"])) });
  store.setWizardStage(run.id, "scan", "queued");
  const deps = depsFor(servers, options);
  assert.equal((await runWizardStage({ runId: run.id, stage: "scan" }, deps)).status, "done");
  assert.ok(store.setWizardStage(run.id, "pull_in", "queued"));
  return { run, deps };
}

const clean = (run) => { store.cancelWizardRun(run.id); for (const table of ["watch_history", "playstate", "manual_watch_reviews", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run(); world.played.clear(); world.writes.length = 0; };
const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const movie = (tmdb) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb }, isValid: true, source: "manual" });

// Two conflicts (Plekt unwatched, watched on a server) on two servers, plus one plain import.
async function conflictWorld() {
  await upsertPlaystateForMedia(movie("21"), "unwatched", new Date().toISOString());
  await upsertPlaystateForMedia(movie("22"), "unwatched", new Date().toISOString());
  for (const id of ["a", "b", "c", "imp"]) world.played.set(id, true);
  return {
    p1: [{ id: "a", state: "watched", ids: { tmdb: "21" }, title: "Movie 21" }, { id: "imp", state: "watched", ids: { tmdb: "23" }, title: "Movie 23" }],
    p2: [{ id: "b", state: "watched", ids: { tmdb: "21" }, title: "Movie 21" }, { id: "c", state: "watched", ids: { tmdb: "22" }, title: "Movie 22" }],
  };
}

test("the preview job queues conflicts to Manual Review itself: no approval, nothing written to servers or trackers, no dispatch", async () => {
  const servers = await conflictWorld();
  const { run, deps } = await scanned(servers);
  const historyBefore = count("watch_history");
  const result = await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  assert.equal(result.status, "preview_ready");
  const pending = listPendingWizardReviews();
  assert.equal(pending.length, 3, "one review per server and item");
  assert.deepEqual(pending.map((review) => review.media.wizardReview.kind), ["plekt_unwatch", "plekt_unwatch", "plekt_unwatch"]);
  assert.equal(world.writes.length, 0, "no server write");
  assert.equal(count("loop_keys"), 0, "no echo marker: nothing went to any server");
  assert.equal(count("watch_history"), historyBefore, "no history row, so nothing for dispatch or trackers to pick up");
  assert.equal(db.prepare("SELECT state FROM playstate WHERE tmdb_id = '21'").get().state, "unwatched", "Plekt unchanged");
  // The normal Manual Review page lists them exactly as before.
  const page = listPendingManualWatchReviews({ includeWatchContext: false });
  assert.deepEqual(page.map((review) => review.id).sort(), pending.map((review) => review.id).sort());
  // Not approvable, not counted with writes, not listed as items; counted on the run instead.
  const described = describeWizardRun(run.id);
  assert.equal(described.sentToReview.sent, 3);
  assert.deepEqual([...described.sentToReview.reviewIds].sort(), pending.map((review) => review.id).sort());
  assert.deepEqual(described.actions.pull_in, { pending: 1 }, "only the import waits for approval");
  const items = store.listWizardActionItems(run.id, { stage: "pull_in" });
  assert.deepEqual(items.items.map((item) => item.kind), ["import"]);
  assert.deepEqual(items.counts, { pending: 1 });
  // Approve and apply cover the real import only.
  approveWizardPreview(run.id, result.previewId);
  const applied = await runWizardStage({ runId: run.id, stage: "pull_in", mode: "apply" }, deps);
  assert.equal(applied.status, "done");
  assert.equal(applied.succeeded, 1);
  assert.equal(listPendingWizardReviews().length, 3, "no duplicate on apply");
  assert.equal(world.writes.length, 0);
  clean(run);
});

test("restart mid-queue: an in-flight item is settled by readback, the rest are finished by the next job, never duplicated", async () => {
  const servers = await conflictWorld();
  const { run } = await scanned(servers);
  // First worker: builds the preview, writes one review, then stops before recording it (crash).
  const stopped = depsFor(servers, { handlerOptions: {} });
  stopped.handlers.pull_in = { ...stopped.handlers.pull_in, autoKinds: [] };
  const built = await runWizardStage({ runId: run.id, stage: "pull_in" }, stopped);
  assert.equal(listPendingWizardReviews().length, 0);
  const [first] = store.nextPendingActions(built.previewId, 1, { auto: true });
  assert.ok(store.markActionInFlight(first.id));
  await createPullInHandlers({ ops, loadConfig: async () => config }).apply(first, { runId: run.id });
  assert.equal(listPendingWizardReviews().length, 1);
  // Second worker (after restart): same stage, preview mode.
  const resumed = await runWizardStage({ runId: run.id, stage: "pull_in" }, depsFor(servers));
  assert.equal(resumed.status, "preview_ready");
  assert.equal(resumed.previewId, built.previewId, "the preview is kept");
  assert.equal(listPendingWizardReviews().length, 3);
  assert.equal(store.getPreview(built.previewId).status, "current");
  const auto = ["succeeded", "pending", "in_flight", "failed"].map((status) => store.listActionsByStatus(built.previewId, status, { auto: true }).length);
  assert.deepEqual(auto, [3, 0, 0, 0]);
  assert.equal(describeWizardRun(run.id).sentToReview.sent, 3);
  clean(run);
});

test("drift and a rebuilt preview never duplicate reviews; the rebuilt preview tells this run's reviews apart", async () => {
  const servers = await conflictWorld();
  const { run, deps } = await scanned(servers);
  const first = await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  assert.equal(listPendingWizardReviews().length, 3);
  // Plekt changes the pending import's item: the approved apply sees drift and rebuilds the preview.
  await upsertPlaystateForMedia(movie("23"), "unwatched", new Date().toISOString());
  approveWizardPreview(run.id, first.previewId);
  const replanned = await runWizardStage({ runId: run.id, stage: "pull_in", mode: "apply" }, deps);
  assert.equal(replanned.rebuilt, true);
  assert.equal(store.getPreview(first.previewId).status, "stale");
  const rebuilt = store.getPreview(replanned.previewId);
  // Movie 23 is now a Plekt unwatch too, so it is queued; the earlier three are not queued again.
  assert.equal(rebuilt.summary.reviewsToQueue, 1);
  assert.equal(rebuilt.summary.alreadyQueued, 3);
  assert.equal(rebuilt.summary.alreadyQueuedThisRun, 3);
  assert.equal(listPendingWizardReviews().length, 4);
  assert.equal(describeWizardRun(run.id).sentToReview.sent, 4);
  assert.equal(world.writes.length, 0);
  clean(run);
});

test("cancel stops the queueing; the next job finishes it once", async () => {
  const servers = await conflictWorld();
  let cancelled = true;
  const { run } = await scanned(servers);
  const deps = depsFor(servers, { isCancelled: async () => cancelled });
  const stopped = await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  assert.equal(stopped.status, "cancelled");
  assert.equal(listPendingWizardReviews().length, 0);
  cancelled = false;
  const resumed = await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  assert.equal(resumed.status, "preview_ready");
  assert.equal(listPendingWizardReviews().length, 3);
  // A cancelled run (terminal) writes nothing more.
  store.cancelWizardRun(run.id);
  assert.equal((await runWizardStage({ runId: run.id, stage: "pull_in" }, deps)).status, "inactive");
  clean(run);
});

test("pending reviews never block the run: pull in finishes, the summary counts them separately from not approved", async () => {
  const servers = await conflictWorld();
  const { run, deps } = await scanned(servers);
  await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  const finished = finishWizardStage(run.id);
  assert.equal(finished.notApplied, 1, "only the unapproved import is not approved");
  assert.ok(store.setWizardStage(run.id, "review", "done", { expectStage: "pull_in" }));
  assert.ok(store.setWizardStage(run.id, "push_out", "queued", { expectStage: "review" }), "push out may start with reviews pending");
  const completed = completeWizardRun(run.id);
  assert.equal(completed.summary.sentToReview.sent, 3);
  assert.deepEqual(completed.summary.notApplied, { pull_in: 1 });
  assert.equal(listPendingWizardReviews().length, 3, "still pending for the user");
  clean(run);
});

test("tenant isolation: auto-queued reviews land in the run owner's database only", async () => {
  const [dora, eve] = users;
  const doraRun = await runWithUserContext(dora, async () => {
    const servers = await conflictWorld();
    const { run, deps } = await scanned(servers);
    await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
    return run;
  });
  assert.equal(runWithUserContext(dora, () => listPendingWizardReviews().length), 3);
  assert.equal(runWithUserContext(eve, () => listPendingWizardReviews().length), 0);
  assert.equal(listPendingWizardReviews().length, 0, "the main database is untouched");
  assert.equal(runWithUserContext(eve, () => store.getWizardRun(doraRun.id)), null);
  runWithUserContext(dora, () => store.cancelWizardRun(doraRun.id));
  world.played.clear();
});

// ---- couldn't match, per title ----
const snapshot = ({ playstate = [], history = [] } = {}) => ({ tenantId: "t", playstate, history, progress: [], queryCount: 3 });
const plektMovie = (title, ids, key) => ({ media_key: key, media_type: "movie", title, ...ids, state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z" });
const serverMovie = (connectionId, itemId, state, title, ids) => ({ source: "provider", kind: "playstate", connectionId, itemId, state, copies: [itemId], libraryIds: ["lib"], lastPlayedAt: 1, media: { type: "movie", title, ids } });
const inv = (connectionId, prov, ...records) => ({ connectionId, provider: prov, libraryIds: ["lib"], records });

// Plekt holds Moana three times (two IMDb identities and a title-only row); four servers.
const moana = snapshot({ playstate: [
  plektMovie("Moana", { tmdb_id: "1241982" }, "movie:none:none:tmdb:1241982"),
  plektMovie("Moana", { imdb_id: "tt3521164" }, "movie:none:none:imdb:tt3521164"),
  plektMovie("Moana", {}, "movie:none:none:title:moana"),
] });
const moanaServers = () => [
  inv("s1", "plex", serverMovie("s1", "m1", "unwatched", "Moana", { imdb: "tt3521164" })),
  inv("s2", "emby", serverMovie("s2", "m2", "unwatched", "Moana", { imdb: "tt3521164" })),
  inv("s3", "jellyfin", serverMovie("s3", "m3", "unwatched", "Moana", { imdb: "tt3521164" })),
  inv("s4", "silo", serverMovie("s4", "other", "unwatched", "Something Else", { imdb: "tt0000001" })),
];

test("couldn't match counts one entry per title with the servers it affects and a reason from the data", () => {
  const result = planPushOut({ snapshot: moana, inventories: moanaServers() });
  const ambiguous = result.unresolved.filter((entry) => entry.reason === "ambiguous_identity");
  assert.ok(ambiguous.length > 3, "the per-row list repeats the title per server and identity");
  const titles = unresolvedLib.summarizeCouldntMatch(result.unresolved, { plektIndex: result.plektIndex });
  assert.equal(titles.count, 1);
  const [entry] = titles.titles;
  assert.equal(entry.title, "Moana");
  assert.deepEqual(entry.servers, ["s1", "s2", "s3"], "s4 has no candidate");
  assert.equal(entry.plektRecords, 3);
  assert.equal(entry.reason, "Plekt has 3 records for Moana");
  assert.deepEqual(entry.fix, { id: "remove-duplicate-watches", label: "Remove Duplicate Watches" });
  assert.equal(entry.rows, ambiguous.length);
});

test("a server with no candidate at all reports the title as not on server; nothing is written either way", () => {
  const result = planPushOut({ snapshot: moana, inventories: moanaServers() });
  const s4 = result.unresolved.filter((entry) => entry.connectionId === "s4");
  assert.ok(s4.length > 0);
  assert.deepEqual([...new Set(s4.map((entry) => entry.reason))], ["missing_item"]);
  assert.equal(result.servers.find((server) => server.connectionId === "s4").unresolved.ambiguous_identity, undefined);
  // The same plan with the candidate present on s4: the writes are identical (none for an ambiguous title).
  const withCandidate = planPushOut({ snapshot: moana, inventories: [...moanaServers().slice(0, 3), inv("s4", "silo", serverMovie("s4", "m4", "unwatched", "Moana", { imdb: "tt3521164" }))] });
  assert.deepEqual(result.writes, [], "ambiguous items are never written");
  assert.deepEqual(withCandidate.writes, []);
  assert.deepEqual(withCandidate.unresolved.filter((entry) => entry.connectionId === "s4").map((entry) => entry.reason).filter((reason) => reason === "missing_item"), []);
  // An unambiguous item a server lacks is still not on server, and an ID candidate (no title match) counts as a candidate.
  const plain = planPushOut({ snapshot: snapshot({ playstate: [plektMovie("Solo", { tmdb_id: "5" }, "movie:none:none:tmdb:5")] }), inventories: [inv("s1", "plex")] });
  assert.deepEqual(plain.unresolved.map((entry) => entry.reason), ["missing_item"]);
});

test("each cause has plain words and the matching Tools repair", () => {
  const describe = (causes, extra) => unresolvedLib.describeTitleCauses(causes, { title: "Show - S01E02", ...extra });
  assert.deepEqual(describe(["episode_series_id_mismatch"]), { reason: "Episode stored under the show's ID and an episode ID", fix: unresolvedLib.TITLE_FIXES.split });
  assert.deepEqual(describe(["alternate_episode_order"]), { reason: "Alternate episode order", fix: unresolvedLib.TITLE_FIXES.aliases });
  // Remove Duplicate Watches and Repair Split Episode Shows do not fix these two (user decision, 10 December 2026).
  const conflicting = describe(["conflicting_verified_ids"]);
  assert.equal(conflicting.reason, "Conflicting IDs");
  assert.equal(conflicting.fix, null);
  assert.match(conflicting.hint, /fix the match on that server/);
  const scope = describe(["unclassified_id_scope"]);
  assert.equal(scope.reason, "Episode ID where the show's ID is expected");
  assert.equal(scope.fix, null);
  assert.match(scope.hint, /more than one ID/);
  assert.deepEqual(describe(["missing_verified_id"]), { reason: "No verified ID on the server", fix: null, hint: "the server's copy of this title has no IMDb, TMDB or TVDB ID; add one on the server" });
  assert.deepEqual(describe(["no_verified_id"]), { reason: "No usable ID in Plekt", fix: null, hint: "fix the item's IMDb, TMDB or TVDB ID in Plekt" });
  assert.equal(describe(["ambiguous_same_title"], { plektRecords: 1 }).reason, "Another item has the same title as Show");
  assert.deepEqual(unresolvedLib.causesOf({ reason: "ambiguous_identity", detail: "ambiguous_same_title,alternate_episode_order" }), ["ambiguous_same_title", "alternate_episode_order"]);
  assert.deepEqual(unresolvedLib.causesOf({ reason: "no_verified_id", detail: "no_usable_id" }), ["no_verified_id"]);
});

test("trackers: an ID mismatch is its own line, kept out of couldn't match; the shared Plekt causes group per title", () => {
  const items = [
    { type: "movie", title: "Paranormal", label: "Paranormal", ids: { imdb: "tt1" }, key: "m1", watchedAt: "2024-01-01T00:00:00.000Z" },
    { type: "movie", title: "Plain", label: "Plain", ids: { imdb: "tt2" }, key: "m2", watchedAt: "2024-01-01T00:00:00.000Z" },
  ];
  const plekt = { items, unresolved: [{ reason: "no_verified_id", detail: "no_usable_id", title: "Untagged", season: null, episode: null }] };
  const read = { entries: [{ type: "movie", ids: { imdb: "tt1", tmdb: "99" } }, { type: "movie", ids: { tmdb: "100", imdb: "tt1" } }], uncertain: [] };
  const plektWithTmdb = { ...plekt, items: [{ ...items[0], ids: { imdb: "tt1", tmdb: "5" } }, items[1]] };
  const diff = planTrackerDiff({ plekt: plektWithTmdb, read });
  const rows = [...diff.unresolved.map((entry) => ({ ...entry, provider: "simkl" })), ...plekt.unresolved.map((entry) => ({ ...entry, provider: "trakt" }))];
  assert.equal(rows.filter(unresolvedLib.isIdMismatch).length, 1);
  assert.deepEqual(unresolvedLib.idMismatchCounts(rows), { simkl: 1 });
  const titles = unresolvedLib.summarizeCouldntMatch(rows);
  assert.equal(titles.count, 1, "only the id-less title couldn't match");
  assert.deepEqual(titles.titles[0].servers, ["simkl", "trakt"]);
  assert.equal(titles.titles[0].reason, "No usable ID in Plekt");
  assert.match(titles.titles[0].hint, /fix the item's IMDb/);
  // The stored sample still lists the mismatch rows for the grey "ID mismatch" line.
  assert.equal(unresolvedLib.unresolvedSample(rows).filter(unresolvedLib.isIdMismatch).length, 1);
});

test("the actions route pages couldn't-match titles from the preview summary, filtered by server", () => {
  const run = store.createWizardRun({ scope: scopeOf([["s1", "lib"]]) });
  const titles = [{ key: "a||", title: "A", servers: ["s1", "s2"], causes: ["ambiguous_same_title"] }, { key: "b||", title: "B", servers: ["s2"], causes: ["no_verified_id"] }];
  store.createPreview(run.id, "push_out", { plektRevision: 1, summary: { unresolvedTitleCount: 2, unresolvedTitles: titles }, actions: [] });
  const all = store.listWizardActionItems(run.id, { stage: "push_out", status: "couldnt_match" });
  assert.deepEqual([all.total, all.titleCount, all.items.map((item) => item.title)], [2, 2, ["A", "B"]]);
  assert.deepEqual(store.listWizardActionItems(run.id, { stage: "push_out", status: "couldnt_match", connectionId: "s1" }).items.map((item) => item.title), ["A"]);
  assert.equal(describeWizardRun(run.id).previews[0].summary.unresolvedTitles, undefined, "the stored list is paged, not repeated");
  store.cancelWizardRun(run.id);
});
