import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Lock-in (14 December 2026): a Fix match pick and a merge confirm write Plekt's copy at once; there is no batch apply for
// them. The rebuild must not list a locked-in title again, and Push out plans the Plex ID write from the same outcome.
makeTempDataDir("plekt-sync-wizard-lockin-");
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { pickWizardCandidate } = await import("../server/src/utils/syncWizardRuntime.js");
const { lockInMerges, lockedMatchKeys } = await import("../server/src/utils/syncWizardLockIn.js");
const { createPullInHandlers, planPullIn } = await import("../server/src/utils/syncWizardPullIn.js");
const { planPushOut, approvedIdFixes, createPushOutHandlers } = await import("../server/src/utils/syncWizardPushOut.js");
const { insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
test.after(() => db.close());

const SILO = "silo1"; const PLEX = "plex1"; const JELLY = "jelly1";
const SKETCH = { imdb: "tt26238710", tmdb: "1319969" };
const server = (connectionId, itemId, state, media, releaseDate) => ({ itemId, copies: [itemId], lastPlayedAt: null, releaseDate, media, source: "provider", kind: "playstate", connectionId, state, libraryIds: ["lib"] });
const inv = (connectionId, provider, records) => ({ connectionId, provider, libraryIds: ["lib"], records });
const sketch = (ids) => ({ type: "movie", title: "Sketch", ids });
const world = () => ({
  snapshot: { tenantId: "t", playstate: [], history: [], progress: [] },
  inventories: [
    inv(SILO, "silo", [server(SILO, "movie-tmdb-1319969", "unwatched", sketch(SKETCH), "2025-07-28")]),
    inv(PLEX, "plex", [server(PLEX, "7989", "unwatched", sketch({ imdb: "tt48280886" }), "2025-07-11")]),
    inv(JELLY, "jellyfin", [server(JELLY, "a9ef", "unwatched", sketch(SKETCH), "2025-07-28")]),
  ],
});
const handlers = createPullInHandlers({ loadConfig: async () => ({ connections: { [PLEX]: { provider: "plex" } } }), loadOrders: async () => null, loadBlockedOwnIds: () => [], hasPendingReview: () => false });
const scope = { servers: [{ connectionId: PLEX, libraryIds: ["1"] }], trackers: { trakt: false, simkl: false } };

async function newRun() {
  const active = store.getActiveWizardRun();
  if (active) store.cancelWizardRun(active.id); // one active run at a time
  const run = store.createWizardRun({ scope });
  store.setWizardStage(run.id, "pull_in", "queued");
  return run;
}
async function build(run) {
  const built = await handlers.buildPreview({ run: store.getWizardRun(run.id), inventories: world().inventories, snapshot: world().snapshot });
  return { built, preview: store.createPreview(run.id, "pull_in", { plektRevision: 1, actions: built.actions, summary: built.summary }) };
}
const sketchRow = () => db.prepare("SELECT id, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type='movie' AND tmdb_id = '1319969'").get();

test("pick locks in at once: Plekt's copy is written, the action is done, and a repeat writes nothing", async () => {
  await insertWatchRecord(mediaToWatchRecord({ type: "movie", title: "Sketch", ids: SKETCH, watched_at: "2025-08-01T10:00:00.000Z" }, "plex"), { skipInvalidate: true });
  const run = await newRun();
  const { preview } = await build(run);
  const [row] = store.listActionsByStatus(preview.id, "pending").filter((action) => action.kind === "match_server");
  assert.equal(store.actionCounts(run.id, "pull_in").pull_in.decision, 1, "an undecided Fix match is a decision, not an approval");

  // A result that cannot be used, or is another film, is refused and the action stays pending.
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { title: "No IDs" }), /no TMDB, TVDB or IMDb ID/);
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "42", title: "Other" }), /different film/);
  assert.equal(store.listActionsByStatus(preview.id, "pending").length, 1);
  assert.equal(sketchRow().tvdb_id || "", "");

  const result = await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "777", title: "Sketch", year: "2025" });
  assert.equal(result.lockedIn, true);
  assert.deepEqual(result.approvedIds, { imdb: "tt26238710", tmdb: "1319969", tvdb: "777" });
  assert.equal(sketchRow().tvdb_id, "777", "Plekt's copy holds the picked ID without any Apply");
  const [done] = store.listActionsByStatus(preview.id, "succeeded");
  assert.equal(done.id, row.id);
  assert.deepEqual(done.outcome.approvedIds, result.approvedIds);
  assert.equal(done.outcome.plexWrite, false);
  assert.equal(done.outcome.lockedIn, true);
  assert.equal(store.listActionsByStatus(preview.id, "pending").length, 0, "it leaves the list");

  const updatedAt = db.prepare("SELECT updated_at FROM watch_history WHERE id = ?").get(sketchRow().id).updated_at;
  const again = await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "777", title: "Sketch", year: "2025" });
  assert.equal(again.repeated, true);
  assert.equal(db.prepare("SELECT updated_at FROM watch_history WHERE id = ?").get(sketchRow().id).updated_at, updatedAt, "the repeat writes nothing");
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "888", title: "Sketch" }), /already locked in/);
});

test("the rebuild does not list a locked-in title again, and Push out plans push_ids for the Plex item", async () => {
  const run = await newRun();
  const first = await build(run);
  assert.equal(first.built.actions.filter((action) => action.kind === "match_server").length, 1, "before the pick it is listed");
  const [row] = store.listActionsByStatus(first.preview.id, "pending").filter((action) => action.kind === "match_server");
  await pickWizardCandidate(run.id, first.preview.id, row.id, { tmdb: "1319969", tvdb: "777", title: "Sketch", year: "2025" });
  assert.deepEqual([...lockedMatchKeys(run.id)], [`match:${PLEX}:7989`]);

  const rebuilt = await handlers.buildPreview({ run: store.getWizardRun(run.id), inventories: world().inventories, snapshot: world().snapshot });
  assert.equal(rebuilt.actions.filter((action) => action.kind === "match_server").length, 0, "not in the Pull in wrong-film list");
  assert.equal(rebuilt.summary.matchesOnServer, 0);
  // Without the run's lock-in record the same world still lists it: the filter is what resolves it.
  assert.equal(planPullIn(world()).matches.length, 1);

  const fixes = approvedIdFixes(store.getWizardRun(run.id));
  assert.deepEqual(fixes.map((fix) => [fix.connectionId, fix.itemId, fix.ids]), [[PLEX, "7989", { imdb: "tt26238710", tmdb: "1319969", tvdb: "777" }]]);
  const push = planPushOut({ snapshot: world().snapshot, inventories: world().inventories, idFixes: fixes });
  assert.deepEqual(push.idWrites.map((action) => [action.kind, action.payload.connectionId, action.payload.itemId]), [["push_ids", PLEX, "7989"]]);
});

test("a superseded Pull in preview cannot edit watch history or authorize a Plex write", async () => {
  const run = await newRun();
  const { preview } = await build(run);
  const row = store.listActionsByStatus(preview.id, "pending").find((action) => action.kind === "match_server");
  const history = () => db.prepare("SELECT * FROM watch_history ORDER BY id").all();
  const before = history();
  await build(run);
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "777" }), { code: "NOT_PENDING" });
  assert.deepEqual(history(), before);
  assert.deepEqual(approvedIdFixes(run), []);
});

test("a local correction during provider lookup invalidates the ID write before it leaves Plekt", async () => {
  const run = await newRun();
  const { preview } = await build(run);
  const row = store.listActionsByStatus(preview.id, "pending").find((action) => action.kind === "match_server");
  await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "777" });
  const [action] = planPushOut({ ...world(), idFixes: approvedIdFixes(run) }).idWrites;
  let writes = 0;
  const push = createPushOutHandlers({
    loadConfig: async () => ({ connections: { [PLEX]: { provider: "plex", connectionId: PLEX } } }),
    assertLease: () => {},
    ops: { writeIds: async (_provider, _connection, _args, beforeWrite) => {
      db.prepare("UPDATE watch_history SET tvdb_id = '999' WHERE tmdb_id = '1319969'").run();
      beforeWrite?.();
      writes++;
      return { status: "fulfilled" };
    } },
  });
  try {
    await assert.rejects(push.apply(action, { runId: run.id }), /plekt_ids_changed_since_approval/);
    assert.equal(writes, 0);
  } finally {
    db.prepare("UPDATE watch_history SET tvdb_id = '777' WHERE tmdb_id = '1319969'").run();
  }
});

test("an intervening conflicting local copy invalidates a stale pick, including a server-only decision", async () => {
  const run = await newRun();
  const { preview } = await build(run);
  const row = store.listActionsByStatus(preview.id, "pending").find((action) => action.kind === "match_server");
  await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "1319969", tvdb: "777" });
  const [action] = planPushOut({ ...world(), idFixes: approvedIdFixes(run) }).idWrites;
  const push = createPushOutHandlers({
    loadConfig: async () => ({ connections: { [PLEX]: { provider: "plex", connectionId: PLEX } } }),
    assertLease: () => {},
    ops: { writeIds: async () => assert.fail("attempted stale write") },
  });
  const ids = { ...SKETCH, tmdb: "42" };
  await insertWatchRecord(mediaToWatchRecord({ type: "movie", title: "Another", ids, watched_at: "2025-09-01T10:00:00.000Z" }, "plex"), { skipInvalidate: true });
  try {
    for (const plexOnly of [false, true]) {
      action.payload.plexOnly = plexOnly;
      await assert.rejects(push.apply(action, { runId: run.id }), /plekt_ids_changed_since_approval/);
    }
  } finally {
    db.prepare("DELETE FROM watch_history WHERE tmdb_id = '42' AND imdb_id = ?").run(SKETCH.imdb);
  }
});

test("the batch apply never runs a Fix match or a merge, and the list marks them as lock-in rows", async () => {
  const run = await newRun();
  const { preview } = await build(run);
  store.approvePreview(preview.id);
  assert.deepEqual(store.nextPendingActions(preview.id, 10), [], "an approved preview does not release a lock-in row");
  const item = store.listWizardActionItems(run.id, { stage: "pull_in" }).items.find((entry) => entry.kind === "match_server");
  assert.equal(item.lockIn, true);
  assert.equal(store.listWizardActionItems(run.id, { stage: "pull_in" }).counts.decision, 1);
});

// ---- merge ----
const ONE = { imdb: "tt19861464", tvdb: "9691229" };
const TWO = { imdb: "tt33480035", tvdb: "10803216" };
const SHOW = { imdb: "tt18546730", tmdb: "194583", tvdb: "417549" };
const DC = "The Walking Dead: Dead City";
const KEY_ONE = "episode:1:2:imdb:tt19861464";
const KEY_TWO = "episode:1:2:imdb:tt33480035";
const plektEpisode = (ids, key, extra = {}) => ({ media_key: key, title: `${DC} - S01E02`, title_lower: `${DC} - s01e02`.toLowerCase(), media_type: "episode", show_title: DC, state: "watched", watched_at: "2023-06-17T00:01:00.000Z", last_source: "manual", imdb_id: ids.imdb, tmdb_id: "194583", tvdb_id: ids.tvdb, season: 1, episode: 2, updated_at: 1, ...extra });
const serverEpisode = (connectionId, itemId, state, episodeIds = {}) => server(connectionId, itemId, state, { type: "episode", title: DC, season: 1, episode: 2, ids: SHOW, idScope: "series", episodeIds }, null);
const deadCity = (snapshot) => ({ snapshot, inventories: [
  inv(SILO, "silo", [serverEpisode(SILO, "episode-tvdb-417549-1-2", "unwatched")]),
  inv(PLEX, "plex", [serverEpisode(PLEX, "4134", "watched")]),
  inv("emby1", "emby", [serverEpisode("emby1", "49250", "watched", ONE)]),
  inv(JELLY, "jellyfin", [serverEpisode(JELLY, "ce14", "watched", { ...ONE, tmdb: "4377996" })]),
] });

test("confirm merge locks in at once: rows move, the action is done, and the rebuild does not list the merge again", async () => {
  const split = { tenantId: "t", playstate: [plektEpisode(ONE, KEY_ONE), plektEpisode(TWO, KEY_TWO)], history: [{ ...plektEpisode(TWO, KEY_TWO), id: "727f710c", sync_action: "watched", source: "manual" }], progress: [] };
  const [merge] = planPullIn(deadCity(split)).merges;
  assert.ok(merge, "the split identity is planned as a merge");
  const now = Date.now();
  const base = { title: `${DC} - S01E02`, title_lower: `${DC} - s01e02`.toLowerCase(), show: DC, show_lower: DC.toLowerCase(), now };
  db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, media_key, show_title, show_title_lower, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    VALUES (@id, @title, @title_lower, 'episode', '2023-06-17T00:01:00.000Z', 'manual', @imdb, '194583', @tvdb, 1, 2, @key, @show, @show_lower, 'watched', 'settled', @now, @now)`).run({ ...base, id: "727f710c", imdb: TWO.imdb, tvdb: TWO.tvdb, key: KEY_TWO });
  const insertState = db.prepare(`INSERT INTO playstate (media_key, title, title_lower, media_type, state, watched_at, last_source, sources, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at)
    VALUES (@key, @title, @title_lower, 'episode', 'watched', '2023-06-17T00:01:00.000Z', 'manual', '["manual"]', @imdb, '194583', @tvdb, 1, 2, @now)`);
  insertState.run({ ...base, key: KEY_TWO, imdb: TWO.imdb, tvdb: TWO.tvdb });
  insertState.run({ ...base, key: KEY_ONE, imdb: ONE.imdb, tvdb: ONE.tvdb });

  const run = await newRun();
  const preview = store.createPreview(run.id, "pull_in", { plektRevision: 1, actions: [merge], summary: {} });
  const [row] = store.listActionsByStatus(preview.id, "pending");
  assert.deepEqual(db.prepare("SELECT media_key FROM watch_history WHERE id = '727f710c'").get(), { media_key: KEY_TWO });

  const result = await lockInMerges(run.id, preview.id, [row.id]);
  assert.deepEqual(result, { locked: 1, skipped: 0 });
  assert.equal(db.prepare("SELECT media_key FROM watch_history WHERE id = '727f710c'").get().media_key, KEY_ONE, "written without any Apply");
  assert.equal(db.prepare("SELECT sync_dispatch_telemetry FROM watch_history WHERE id = '727f710c'").get().sync_dispatch_telemetry, "settled", "dispatch state is kept");
  const [done] = store.listActionsByStatus(preview.id, "succeeded");
  assert.deepEqual(done.outcome.moved, ["727f710c"]);
  assert.equal(done.outcome.lockedIn, true);
  assert.equal(store.listActionsByStatus(preview.id, "pending").length, 0);
  assert.deepEqual(await lockInMerges(run.id, preview.id, [row.id]), { locked: 1, skipped: 0 }, "a repeat writes nothing");

  // The rebuild reads Plekt as it is now: one identity, so there is nothing to merge.
  const merged = { tenantId: "t", playstate: [plektEpisode(ONE, KEY_ONE)], history: [{ ...plektEpisode(ONE, KEY_ONE), id: "727f710c", sync_action: "watched", source: "manual" }], progress: [] };
  assert.equal(planPullIn(deadCity(merged)).merges.length, 0);
  await assert.rejects(() => lockInMerges(run.id, preview.id, [999999]), /not in this preview/);
});
