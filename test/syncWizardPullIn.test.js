import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter, makeDeps, scopeOf } from "./syncWizardHelpers.js";

makeTempDataDir("plekt-sync-wizard-pullin-");
const { db, getDataVersion, refreshDataVersion, bumpDataVersion } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage, approveWizardPreview } = await import("../server/src/utils/syncWizardEngine.js");
const { planPullIn, createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
const { readReconciliationSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const { listPendingWizardReviews, getPendingWizardReview } = await import("../server/src/utils/manualWatchReview.js");
const { upsertPlaystateForMedia, insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { parseDispatchTelemetry, isTargetSynced } = await import("../server/src/utils/syncHistoryTelemetry.js");
test.after(() => db.close());

// ---- pure planner ----
const snapshot = ({ playstate = [], history = [] } = {}) => ({ tenantId: "t", playstate, history, progress: [], queryCount: 3 });
const ps = (media, state, extra = {}) => ({ media_type: "movie", title: media.title || "Movie", tmdb_id: media.tmdb, imdb_id: media.imdb, state, last_source: "manual", updated_at: 5, ...extra });
const server = (connectionId, itemId, state, media, extra = {}) => ({
  source: "provider", kind: "playstate", connectionId, itemId, state, copies: [itemId], lastPlayedAt: extra.lastPlayedAt ?? 1_600_000_000_000,
  ...(extra.releaseDate ? { releaseDate: extra.releaseDate } : {}), ...(extra.libraryIds ? { libraryIds: extra.libraryIds } : {}),
  media: { type: "movie", title: "Movie", ids: {}, ...media },
});
const inv = (connectionId, provider, ...records) => ({ connectionId, provider, records });
const plan = (snap, inventories, options = {}) => planPullIn({ snapshot: snap, inventories, ...options });

test("a server watch Plekt lacks becomes one import across servers; unwatched and absent items change nothing", () => {
  const result = plan(snapshot(), [
    inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }, { lastPlayedAt: 1_000_000 }), server("c1", "b", "unwatched", { ids: { tmdb: "2" }, title: "Two" })),
    inv("c2", "emby", server("c2", "z", "watched", { ids: { tmdb: "1" } }, { lastPlayedAt: 2_000_000 })),
  ]);
  assert.equal(result.imports.length, 1);
  assert.equal(result.reviews.length, 0);
  const [action] = result.imports;
  assert.deepEqual(action.payload.sources.map((s) => [s.connectionId, s.itemIds]), [["c1", ["a"]], ["c2", ["z"]]]);
  assert.equal(action.payload.watchedAt, new Date(2_000_000).toISOString(), "newest play across servers");
});

test("Plekt already watched is never touched, history is only a fallback", () => {
  const watchedPlaystate = plan(snapshot({ playstate: [ps({ tmdb: "1" }, "watched")] }), [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }))]);
  assert.equal(watchedPlaystate.imports.length + watchedPlaystate.reviews.length, 0);
  const historyOnly = plan(snapshot({ history: [{ media_type: "movie", title: "Movie", tmdb_id: "1", sync_action: "watched", watched_at: "2025-01-01T00:00:00Z" }] }),
    [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }))]);
  assert.equal(historyOnly.imports.length + historyOnly.reviews.length, 0);
});

test("playstate before history: a current unwatch beats a newer-looking watched history row and queues a review", () => {
  const result = plan(snapshot({
    playstate: [ps({ tmdb: "1" }, "unwatched", { last_source: "emby", updated_at: 10 })],
    history: [{ media_type: "movie", title: "Movie", tmdb_id: "1", sync_action: "watched", watched_at: "2030-01-01T00:00:00Z" }],
  }), [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }))]);
  assert.equal(result.imports.length, 0);
  assert.equal(result.reviews.length, 1);
  assert.deepEqual(result.reviews[0].payload.wizard.reasons, ["plekt_unwatch"]);
});

test("any current Plekt unwatch conflicts whatever its last_source, including a rewatch newer than the unwatch", () => {
  for (const lastSource of ["manual", "plex", "trakt", ""]) {
    const result = plan(snapshot({ playstate: [ps({ tmdb: "1" }, "unwatched", { last_source: lastSource, updated_at: 5 })] }),
      [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }, { lastPlayedAt: Date.parse("2031-01-01") }))]);
    assert.equal(result.reviews.length, 1, `last_source "${lastSource}"`);
    assert.equal(result.imports.length, 0);
    assert.equal(result.reviews[0].payload.observedWatchedAt, "2031-01-01T00:00:00.000Z");
  }
});

test("a history-only unwatch with no playstate also counts as a Plekt unwatch", () => {
  const result = plan(snapshot({ history: [{ media_type: "movie", title: "Movie", tmdb_id: "1", sync_action: "unwatched", watched_at: "2025-01-01T00:00:00Z" }] }),
    [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }))]);
  assert.equal(result.reviews.length, 1);
});

test("one review per server that has it watched, covering every copy on that server", () => {
  const result = plan(snapshot({ playstate: [ps({ tmdb: "1" }, "unwatched")] }), [
    inv("c1", "plex", server("c1", "hd", "watched", { ids: { tmdb: "1" } }), server("c1", "uhd", "unwatched", { ids: { tmdb: "1" } })),
    inv("c2", "emby", server("c2", "e1", "watched", { ids: { tmdb: "1" } })),
    inv("c3", "jellyfin", server("c3", "j1", "unwatched", { ids: { tmdb: "1" } })),
  ]);
  assert.deepEqual(result.reviews.map((r) => r.connectionId), ["c1", "c2"]);
  assert.deepEqual(result.reviews[0].payload.wizard.itemIds, ["hd", "uhd"]);
  assert.deepEqual(result.reviews[0].payload.wizard.watchedItemIds, ["hd"]);
});

test("uncertain matches queue to review when a server has them watched and Plekt does not", () => {
  // Same title and position with no shared verified ID: a possible remake.
  const remake = plan(snapshot({ playstate: [ps({ tmdb: "1", title: "Movie" }, "watched")] }),
    [inv("c1", "plex", server("c1", "b", "watched", { ids: { imdb: "tt2" }, title: "Movie" }))]);
  assert.equal(remake.imports.length, 0);
  assert.deepEqual(remake.reviews.map((r) => r.payload.wizard), [{ kind: "uncertain_identity", reasons: ["ambiguous_same_title"], provider: "plex", libraryIds: [], itemIds: ["b"], watchedItemIds: ["b"], copies: ["b"] }]);

  const conflicting = plan(snapshot(), [
    inv("c1", "plex", server("c1", "a", "watched", { ids: { imdb: "tt1", tmdb: "5" } })),
    inv("c2", "emby", server("c2", "b", "unwatched", { ids: { imdb: "tt1", tmdb: "6" } })),
  ]);
  assert.deepEqual(conflicting.reviews.map((r) => [r.connectionId, r.payload.wizard.reasons]), [["c1", ["conflicting_verified_ids"]]]);
  assert.equal(conflicting.imports.length, 0);

  const alternate = plan(snapshot(), [inv("c1", "plex",
    server("c1", "e16", "watched", { type: "episode", title: "Show", season: 2, episode: 16, idScope: "series", ids: { tvdb: "7" }, episodeIds: { tvdb: "900" } }),
    server("c1", "e20", "unwatched", { type: "episode", title: "Show", season: 2, episode: 20, idScope: "series", ids: { tvdb: "7" }, episodeIds: { tvdb: "900" } }))]);
  assert.equal(alternate.reviews.length, 1);
  assert.deepEqual(alternate.reviews[0].payload.wizard.reasons, ["alternate_episode_order"]);
  assert.equal(alternate.reviews[0].payload.media.title, "Show - S02E16");

  const scoped = plan(snapshot({ playstate: [{ media_type: "episode", title: "Show - S01E01", imdb_id: "tt9", tvdb_id: "2", season: 1, episode: 1, state: "unwatched", last_source: "manual", updated_at: 5 }] }),
    [inv("c1", "plex", server("c1", "a", "watched", { type: "episode", title: "Show", season: 1, episode: 1, idScope: "series", ids: { imdb: "tt9", tvdb: "1" } }))]);
  assert.equal(scoped.reviews.length, 1);
  assert.deepEqual(scoped.reviews[0].payload.wizard.reasons, ["plekt_unwatch", "unclassified_id_scope"]);
});

test("the newest playstate row of one item decides: a stale unwatched row is not a conflict, a newer unwatch is", () => {
  const row = (imdb, state, updated_at) => ({ media_type: "episode", title: "Futurama - S02E06", imdb_id: imdb, tvdb_id: "73871", season: 2, episode: 6, state, last_source: "manual", updated_at });
  const silo = inv("s1", "silo", server("s1", "e6", "watched", { type: "episode", title: "Futurama", season: 2, episode: 6, idScope: "series", ids: { tvdb: "73871" } }));
  const result = (watchedAt, unwatchedAt) => plan(snapshot({ playstate: [row("tt0149460", "watched", watchedAt), row("tt0149460", "unwatched", unwatchedAt)] }), [silo]);
  assert.deepEqual([result(20, 10).reviews.length, result(20, 10).imports.length], [0, 0]);
  assert.deepEqual(result(10, 20).reviews[0].payload.wizard.reasons, ["plekt_unwatch"], "a newer unwatch, also by hand, still asks");
  assert.equal(result(10, 10).reviews.length, 1, "a tie asks");
});

test("a title in a mixed-ID set is judged on its own IMDb or TMDB: another film's unwatch is not its own", () => {
  const ring = { ids: { imdb: "tt0298130", tmdb: "565", tvdb: "1599" }, title: "The Ring" };
  const plex = inv("c1", "plex", server("c1", "1683", "watched", ring));
  const fellowship = ps({ title: "The Fellowship of the Ring", imdb: "tt0120737", tmdb: "120" }, "unwatched", { tvdb_id: "1599", updated_at: 50 });
  const own = (state) => ps({ title: "The Ring", imdb: "tt0298130", tmdb: "565" }, state);
  assert.equal(plan(snapshot({ playstate: [own("watched"), fellowship] }), [plex]).reviews.length, 0);
  assert.equal(plan(snapshot({ playstate: [own("unwatched"), fellowship] }), [plex]).reviews.length, 1, "its own unwatch still asks");
  assert.equal(plan(snapshot({ playstate: [fellowship] }), [plex]).reviews.length, 1, "with no Plekt watch of its own it still asks");
});

test("items with no verified ID are never queued; they are reported unresolved", () => {
  const result = plan(snapshot(), [inv("c1", "plex", server("c1", "a", "watched", { ids: {}, title: "Local movie" }), server("c1", "b", "unwatched", { ids: {}, title: "Other" }))]);
  assert.equal(result.imports.length + result.reviews.length, 0);
  assert.deepEqual(result.unresolved.map((u) => [u.reason, u.connectionId, u.title]), [["missing_verified_id", "c1", "Local movie"]]);
});

test("an already pending review (same item and server) is not duplicated", () => {
  const result = plan(snapshot({ playstate: [ps({ tmdb: "1" }, "unwatched")] }), [
    inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } })),
    inv("c2", "emby", server("c2", "b", "watched", { ids: { tmdb: "1" } })),
  ], { hasPendingReview: (media, connectionId) => connectionId === "c1" });
  assert.deepEqual(result.reviews.map((r) => r.connectionId), ["c2"]);
  assert.equal(result.counts.alreadyQueued, 1);
});

// ---- handlers over the real tenant database, with fake provider reads ----
const config = { connections: { p1: { provider: "plex" }, p2: { provider: "emby" } } };
const provider = { p1: "plex", p2: "emby" };
const seen = [];
const world = { played: new Map(), reads: [] };
const ops = {
  readPlayed: async (_provider, _config, itemId) => { world.reads.push(itemId); return world.played.has(itemId) ? world.played.get(itemId) : null; },
  markUnplayed: async () => { throw new Error("pull in must never write to a server"); },
};
const real = (fn) => ({ readRevision: () => { refreshDataVersion(); return getDataVersion(); }, readSnapshot: () => readReconciliationSnapshot(db, { tenantId: "t" }), ...fn });

function adapterOf(items) {
  const base = fakeAdapter({ libraries: { lib: items } });
  return { ...base, normalize: async (item) => ({ itemId: item.id, copies: item.copies || [item.id], lastPlayedAt: item.undated ? null : (item.lastPlayedAt ?? 1_700_000_000_000), releaseDate: item.releaseDate || null,
    media: { type: item.type || "movie", title: item.title || item.id, season: item.season, episode: item.episode, ids: item.ids, ...(item.type === "episode" ? { idScope: "series" } : {}) } }) };
}

async function prepare(servers, { handlerOptions = {} } = {}) {
  const run = store.createWizardRun({ scope: scopeOf(Object.keys(servers).map((id) => [id, "lib"])) });
  store.setWizardStage(run.id, "scan", "queued");
  const adapters = {};
  for (const [id, items] of Object.entries(servers)) adapters[provider[id]] = adapterOf(items);
  const handlers = createPullInHandlers({ ops, loadConfig: async () => config, ...handlerOptions });
  const { deps } = makeDeps({ adapters, handlers: { pull_in: handlers }, connections: provider, batchSize: 5 });
  Object.assign(deps, real());
  const scan = await runWizardStage({ runId: run.id, stage: "scan" }, deps);
  assert.equal(scan.status, "done");
  assert.ok(store.setWizardStage(run.id, "pull_in", "queued"));
  const preview = await runWizardStage({ runId: run.id, stage: "pull_in" }, deps);
  assert.equal(preview.status, "preview_ready");
  return { run, deps, previewId: preview.previewId, preview: store.getPreview(preview.previewId) };
}
const apply = async (t) => { approveWizardPreview(t.run.id, t.previewId); return runWizardStage({ runId: t.run.id, stage: "pull_in", mode: "apply" }, t.deps); };
const clean = (t) => { store.cancelWizardRun(t.run.id); for (const table of ["watch_history", "playstate", "manual_watch_reviews", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run(); world.played.clear(); world.reads.length = 0; };
const historyRows = () => db.prepare("SELECT * FROM watch_history ORDER BY title").all();
const movie = (tmdb, extra = {}) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb }, isValid: true, ...extra });

test("imports write Plekt only, with settled telemetry that no sync target will pick up", async () => {
  world.played.set("w1", true); world.played.set("e1", true);
  const t = await prepare({ p1: [{ id: "w1", state: "watched", ids: { tmdb: "11" }, title: "Eleven", lastPlayedAt: Date.parse("2024-05-05T10:00:00Z") }, { id: "u1", state: "unwatched", ids: { tmdb: "12" }, title: "Twelve" }],
    p2: [{ id: "e1", state: "watched", ids: { tmdb: "11" }, title: "Eleven" }] });
  assert.equal(t.preview.summary.imports, 1);
  assert.equal(historyRows().length, 0, "the preview writes nothing");
  const done = await apply(t);
  assert.equal(done.status, "done");
  assert.equal(done.succeeded, 1);
  const rows = historyRows();
  assert.equal(rows.length, 1, "one logical import for an item watched on two servers");
  assert.equal(rows[0].sync_action, "watched");
  assert.equal(rows[0].watched_at.slice(0, 10), "2024-05-05");
  const telemetry = parseDispatchTelemetry(rows[0]);
  assert.equal(telemetry.settled, true);
  for (const target of ["plex", "emby", "jellyfin", "trakt", "simkl"]) assert.equal(isTargetSynced(telemetry, target, { source: rows[0].source }), true, target);
  assert.equal(db.prepare("SELECT state FROM playstate WHERE tmdb_id = '11'").get().state, "watched");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playstate WHERE tmdb_id = '12'").get().n, 0, "a server-unwatched item never reaches Plekt");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM loop_keys").get().n, 0, "no echo marker: nothing was written to any server");
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "done");
  clean(t);
});

test("a Plekt unwatch is queued to Review by the preview job itself, and a second run does not duplicate it", async () => {
  await upsertPlaystateForMedia({ ...movie("21"), source: "manual" }, "unwatched", new Date().toISOString());
  world.played.set("a", true);
  const servers = { p1: [{ id: "a", state: "watched", ids: { tmdb: "21" }, title: "Movie 21", lastPlayedAt: Date.parse("2031-02-02T00:00:00Z") }] };
  const first = await prepare(servers);
  assert.deepEqual([first.preview.summary.imports, first.preview.summary.reviewsToQueue], [0, 1]);
  assert.equal(listPendingWizardReviews().length, 1, "queued with no approve or apply");
  assert.equal(store.listActionsByStatus(first.previewId, "succeeded", { auto: true }).length, 1);
  const done = await apply(first);
  assert.equal(done.succeeded, 0, "apply covers imports only");
  assert.equal(historyRows().length, 0, "nothing imported over the unwatch");
  const [review] = listPendingWizardReviews();
  assert.equal(review.media.wizardReview.kind, "plekt_unwatch");
  assert.equal(review.media.wizardReview.runId, first.run.id);
  assert.deepEqual(review.media.wizardReview.itemIds, ["a"]);
  assert.equal(review.connectionId, "p1");
  assert.equal(review.observed_watched_at, "2031-02-02T00:00:00.000Z");
  assert.equal(db.prepare("SELECT state FROM playstate WHERE tmdb_id = '21'").get().state, "unwatched", "Plekt unchanged");
  store.cancelWizardRun(first.run.id);

  const second = await prepare(servers);
  assert.deepEqual([second.preview.summary.reviewsToQueue, second.preview.summary.alreadyQueued], [0, 1]);
  assert.equal(listPendingWizardReviews().length, 1);
  clean(second);
});

test("an uncertain match is queued; a record with no verified ID is only reported as unresolved", async () => {
  world.played.set("r2", true);
  await upsertPlaystateForMedia({ ...movie("31", { title: "Same Title" }), source: "plex" }, "watched", new Date().toISOString());
  const t = await prepare({ p1: [
    { id: "r2", state: "watched", ids: { imdb: "tt32" }, title: "Same Title" },
    { id: "nid", state: "watched", ids: {}, title: "No Ids" },
  ] });
  assert.equal(t.preview.summary.reviewsToQueue, 1);
  assert.equal(t.preview.summary.reviewKinds.uncertain_identity, 1);
  assert.deepEqual(t.preview.summary.unresolvedByReason, { missing_verified_id: 1 });
  assert.equal(listPendingWizardReviews().length, 1);
  assert.deepEqual(listPendingWizardReviews()[0].media.wizardReview.reasons, ["ambiguous_same_title"]);
  clean(t);
});

test("per-item server probe: a watch the server no longer shows is skipped, never imported", async () => {
  world.played.set("gone", false);
  world.played.set("kept", true);
  const t = await prepare({ p1: [{ id: "gone", state: "watched", ids: { tmdb: "41" }, title: "Gone" }, { id: "kept", state: "watched", ids: { tmdb: "42" }, title: "Kept" }] });
  assert.equal(t.preview.summary.imports, 2);
  const done = await apply(t);
  assert.equal(done.succeeded, 1);
  assert.equal(done.skipped, 1);
  assert.deepEqual(historyRows().map((r) => r.title), ["Kept"]);
  const skipped = store.listActionsByStatus(t.previewId, "skipped");
  assert.equal(skipped[0].error, "server_no_longer_watched");
  clean(t);
});

test("an import is skipped when Plekt gained a watch or an unwatch since the preview", async () => {
  world.played.set("a", true); world.played.set("b", true);
  const t = await prepare({ p1: [{ id: "a", state: "watched", ids: { tmdb: "51" }, title: "A" }, { id: "b", state: "watched", ids: { tmdb: "52" }, title: "B" }] });
  approveWizardPreview(t.run.id, t.previewId);
  const handlers = createPullInHandlers({ ops, loadConfig: async () => config });
  const [first, second] = store.nextPendingActions(t.previewId, 2);
  await upsertPlaystateForMedia({ ...movie("51"), source: "manual" }, "watched", new Date().toISOString());
  await upsertPlaystateForMedia({ ...movie("52"), source: "manual" }, "unwatched", new Date().toISOString());
  assert.deepEqual(await handlers.recheck(first, {}), { skip: true, reason: "already_watched_in_plekt" });
  assert.deepEqual(await handlers.recheck(second, {}), { skip: true, reason: "plekt_unwatched_since_preview" });
  clean(t);
});

test("an interrupted import is reconciled by readback from Plekt's own database", async () => {
  world.played.set("a", true);
  const t = await prepare({ p1: [{ id: "a", state: "watched", ids: { tmdb: "61" }, title: "A" }] });
  const handlers = createPullInHandlers({ ops, loadConfig: async () => config });
  const [action] = store.nextPendingActions(t.previewId, 1);
  assert.equal((await handlers.readback(action)).applied, false);
  await handlers.apply(action, { runId: t.run.id });
  assert.equal((await handlers.readback(action)).applied, true);
  assert.equal(historyRows().length, 1);
  clean(t);
});

test("pull in never reads Silo-style unknown state as a watch: an unknown server read skips the item", async () => {
  // world.played has no entry, so the fake provider reports null (item missing or unreadable).
  const t = await prepare({ p1: [{ id: "unknown", state: "watched", ids: { tmdb: "71" }, title: "Unknown" }] });
  const done = await apply(t);
  assert.equal(done.skipped, 1);
  assert.equal(store.listActionsByStatus(t.previewId, "skipped")[0].error, "server_state_unverified");
  assert.equal(historyRows().length, 0);
  clean(t);
});

test("rows written outside the wizard stay untouched while it imports (insertWatchRecord control)", async () => {
  await insertWatchRecord(mediaToWatchRecord({ ...movie("81"), watched_at: "2020-01-01T00:00:00Z" }, "plex"), { skipInvalidate: true });
  world.played.set("a", true);
  const t = await prepare({ p1: [{ id: "a", state: "watched", ids: { tmdb: "81" }, title: "Movie 81" }] });
  assert.equal(t.preview.summary.imports, 0, "already watched in Plekt through history");
  assert.equal(getPendingWizardReview(movie("81"), "p1"), null);
  clean(t);
  seen.length = 0;
});

// ---- dates for items a server gave no play date ----
const undated = (connectionId, itemId, state, media, extra = {}) => server(connectionId, itemId, state, media, { ...extra, lastPlayedAt: 0 });
const episodeOf = (season, number, extra = {}) => ({ type: "episode", title: "Show", season, episode: number, idScope: "series", ids: { tvdb: "7" }, ...extra });

test("a server's own last play wins; an undated movie takes its release date; the source is recorded", () => {
  const played = plan(snapshot(), [inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" } }, { lastPlayedAt: Date.parse("2024-03-05T10:00:00Z") }))]);
  assert.equal(played.imports[0].payload.dateSource, "server_last_played");
  const released = plan(snapshot(), [inv("c1", "plex", undated("c1", "a", "watched", { ids: { tmdb: "1" } }, { releaseDate: "2019-04-05T00:00:00Z" }))]);
  // Decision 74: a date that is only the release date is queued to Manual Review, never imported.
  assert.equal(released.imports.length, 0);
  assert.deepEqual(released.reviews.map((r) => [r.payload.wizard.kind, r.payload.wizard.reasons]), [["undated_import", ["implausible_date"]]]);
});

test("an undated episode borrows the nearest preceding watched episode's date on the same server, else the following one", () => {
  const records = (...extra) => [inv("c1", "plex",
    server("c1", "e1", "watched", episodeOf(1, 1), { lastPlayedAt: Date.parse("2022-01-01") }),
    server("c1", "e5", "watched", episodeOf(1, 5), { lastPlayedAt: Date.parse("2022-02-01") }),
    server("c1", "e9", "watched", episodeOf(2, 1), { lastPlayedAt: Date.parse("2022-03-01") }), ...extra)];
  const middle = plan(snapshot(), records(undated("c1", "e3", "watched", episodeOf(1, 3))));
  const imported = middle.imports.find((action) => action.payload.media.episode === 3);
  assert.deepEqual([imported.payload.watchedAt, imported.payload.dateSource], ["2022-01-01T00:00:00.000Z", "preceding_episode"]);
  const first = plan(snapshot(), [inv("c1", "plex", undated("c1", "e0", "watched", episodeOf(1, 1)), server("c1", "e2", "watched", episodeOf(1, 2), { lastPlayedAt: Date.parse("2022-05-05") }))]);
  const lead = first.imports.find((action) => action.payload.media.episode === 1);
  assert.deepEqual([lead.payload.watchedAt, lead.payload.dateSource], ["2022-05-05T00:00:00.000Z", "following_episode"]);
  const other = plan(snapshot(), [inv("c1", "plex", undated("c1", "e3", "watched", episodeOf(1, 3))), inv("c2", "emby", server("c2", "x", "watched", episodeOf(1, 2), { lastPlayedAt: Date.parse("2022-05-05") }))]);
  assert.equal(other.imports.some((action) => action.payload.media.episode === 3), false, "another server's dates are not borrowed");
});

test("no date anywhere: the item is queued to Manual Review, not imported", () => {
  const movieResult = plan(snapshot(), [inv("c1", "plex", undated("c1", "a", "watched", { ids: { tmdb: "1" } }))]);
  assert.equal(movieResult.imports.length, 0);
  assert.deepEqual(movieResult.reviews.map((r) => [r.payload.wizard.kind, r.payload.wizard.reasons, r.payload.observedWatchedAt]), [["undated_import", ["no_date"], null]]);
  const lone = plan(snapshot(), [inv("c1", "plex", undated("c1", "e3", "watched", episodeOf(1, 3)))]);
  assert.equal(lone.imports.length, 0);
  assert.equal(lone.reviews.length, 1);
});

test("equally near watched copies lend the first inventory date", () => {
  const result = plan(snapshot(), [inv("c1", "plex",
    server("c1", "z-first", "watched", episodeOf(1, 1), { lastPlayedAt: Date.parse("2022-05-05") }),
    server("c1", "a-second", "watched", episodeOf(1, 1), { lastPlayedAt: Date.parse("2022-06-06") }),
    undated("c1", "e2", "watched", episodeOf(1, 2)))]);
  const borrowed = result.imports.find((action) => action.payload.media.episode === 2);
  assert.equal(borrowed.payload.watchedAt, "2022-05-05T00:00:00.000Z");
  assert.equal(borrowed.payload.dateSource, "preceding_episode");
});

test("an undated item reaches the review queue with the scan's library id, and the summary counts date sources", async () => {
  world.played.set("m", true); world.played.set("d", true); world.played.set("r", true);
  const t = await prepare({ p1: [
    { id: "m", state: "watched", ids: { tmdb: "91" }, title: "Dated By Play", lastPlayedAt: Date.parse("2018-06-06T10:00:00Z") },
    { id: "r", state: "watched", ids: { tmdb: "93" }, title: "Release Date Only", undated: true, releaseDate: "2018-06-06T00:00:00Z" },
    { id: "d", state: "watched", ids: { tmdb: "92" }, title: "No Date", undated: true },
  ] });
  assert.deepEqual(t.preview.summary.dateSources, { server_last_played: 1 });
  assert.equal(t.preview.summary.reviewKinds.undated_import, 2);
  assert.equal(listPendingWizardReviews().length, 2, "the undated item is queued by the preview job");
  const done = await apply(t);
  assert.equal(done.succeeded, 1, "the apply imports the dated item only");
  assert.equal(historyRows()[0].watched_at.slice(0, 10), "2018-06-06");
  const [review] = listPendingWizardReviews();
  assert.equal(review.media.wizardReview.kind, "undated_import");
  assert.deepEqual(review.media.wizardReview.libraryIds, ["lib"]);
  assert.equal(review.media.librarySectionId, "lib");
  assert.equal(review.observed_watched_at, null);
  const outcome = store.listActionsByStatus(t.previewId, "succeeded").map((a) => a.outcome).find((o) => o.dateSource);
  assert.equal(outcome.dateSource, "server_last_played");
  clean(t);
});

test("revision drift is item scoped: unrelated Plekt activity does not void the preview, a change to an affected item does", async () => {
  world.played.set("w1", true);
  const servers = { p1: [{ id: "w1", state: "watched", ids: { tmdb: "301" }, title: "Three Oh One", lastPlayedAt: Date.parse("2024-05-05T10:00:00Z") }] };
  const quiet = await prepare(servers);
  const previewBefore = quiet.previewId;
  bumpDataVersion("normal sync elsewhere");
  await upsertPlaystateForMedia({ ...movie("999"), source: "manual" }, "watched", new Date().toISOString());
  const done = await apply(quiet);
  assert.equal(done.status, "done", "unrelated global revision changes are absorbed");
  assert.equal(done.succeeded, 1);
  assert.equal(store.getPreview(previewBefore).status, "current");
  clean(quiet);

  world.played.set("w1", true);
  const touched = await prepare(servers);
  await upsertPlaystateForMedia({ ...movie("301"), source: "manual" }, "unwatched", new Date().toISOString());
  const result = await apply(touched);
  assert.ok(result.drift?.plekt, "a change to the previewed item voids it");
  assert.equal(store.getPreview(touched.previewId).status, "stale");
  clean(touched);
});

test("an episode the import cannot place in the show's episode order is queued to review at preview time, not planned as an import", async () => {
  const items = [1, 2, 3, 4].map((n) => ({ id: `f${n}`, state: "watched", type: "episode", title: "Futurama", season: 2, episode: n, ids: { tvdb: "73871" }, lastPlayedAt: Date.parse("2024-05-05T10:00:00Z") }));
  const aired = await prepare({ p1: items });
  assert.deepEqual([aired.preview.summary.imports, aired.preview.summary.reviewsToQueue], [4, 0], "an aired-order show imports normally");
  clean(aired);

  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", JSON.stringify({ order: "dvd", mappings: [] }), Date.now());
  try {
    for (const item of items) world.played.set(item.id, true);
    const alternate = await prepare({ p1: items });
    assert.deepEqual([alternate.preview.summary.imports, alternate.preview.summary.reviewsToQueue], [0, 4]);
    assert.deepEqual(alternate.preview.summary.reviewKinds, { uncertain_identity: 4 });
    assert.equal(listPendingWizardReviews().length, 4);
    const done = await apply(alternate);
    assert.equal(done.failed, 0, "nothing fails at apply time");
    assert.equal(historyRows().length, 0);
    assert.equal(listPendingWizardReviews()[0].media.wizardReview.reasons[0], "episode_order_unplaceable");
    clean(alternate);
  } finally {
    db.prepare("DELETE FROM settings WHERE id = ?").run("episode-order:v1:73871");
  }
});

test("the plan is deterministic: any record order builds the same actions", () => {
  const records = [
    inv("c1", "plex", server("c1", "a", "watched", { ids: { tmdb: "1" }, title: "One" }), server("c1", "b", "watched", { ids: { tmdb: "2" }, title: "Two" }), server("c1", "c", "watched", episodeOf(1, 3, { title: "Show" }))),
    inv("c2", "emby", server("c2", "x", "watched", { ids: { tmdb: "2" }, title: "Two" }), server("c2", "y", "watched", { ids: { tmdb: "1" }, title: "One" })),
  ];
  const shuffled = [{ ...records[1], records: [...records[1].records].reverse() }, { ...records[0], records: [...records[0].records].reverse() }];
  const shape = (result) => JSON.stringify([result.imports.map((a) => [a.key, a.connectionId, a.payload]), result.reviews.map((a) => [a.key, a.connectionId]), result.counts]);
  assert.equal(shape(plan(snapshot(), shuffled)), shape(plan(snapshot(), records)));
});
