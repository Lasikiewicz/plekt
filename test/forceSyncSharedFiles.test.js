// Item 205: one file holding two episodes is one item on Emby and Jellyfin
// (IndexNumberEnd). One played mark stands for both. Titles and ids are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-shared-files-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const { plannedItemStateSync } = await import("../server/src/utils/plannedItemState.js");
const { confirmSyncPlan, createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
const { executeForceSyncPlan } = await import("../server/src/utils/forceSyncExecutor.js");
const { fileEpisodes, sharedFileHold } = await import("../server/src/utils/sharedEpisodeFiles.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
test.after(() => db.close());

const PLAYED_AT = "2026-12-01T20:00:00.000Z";
const MAPPERS = { emby: planner.mapEmbyLikeWatchedItem, jellyfin: planner.mapEmbyLikeWatchedItem };
const CONFIG = { emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "user" }, jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "key", userId: "user" } };
// The file S01E01-E02 as the server lists it.
const sharedRow = (played = true) => ({ Id: "file", Type: "Episode", Name: "Pilot", SeriesName: "Shared Show", SeriesId: "series-1", ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, SeriesProviderIds: { Tvdb: "71" }, UserData: { Played: played, LastPlayedDate: PLAYED_AT } });

let clock = Date.parse(PLAYED_AT);
async function store(states) {
  for (const table of ["watch_history", "playstate", "sync_plans"]) db.prepare(`DELETE FROM ${table}`).run();
  for (const [number, state] of Object.entries(states)) {
    clock += 60_000;
    const watchedAt = new Date(clock).toISOString();
    const media = { title: `Shared Show - S01E0${number}`, type: "episode", season: 1, episode: Number(number), source: "manual", ids: { tvdb: "71" }, watched_at: watchedAt, isValid: true };
    const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
    await result.assetPrefetch?.catch?.(() => null);
    await repo.upsertPlaystateForMedia(media, state, watchedAt);
  }
}
const preview = async (server, items) => planner.buildForceSyncPlan({ itemsByServer: { [server]: items.map((row) => ({ ...MAPPERS[server](row, server) })) }, scannedServers: [server], historyRows: await repo.getCachedHistory(), config: CONFIG, getCanonicalPlaystate: plannedItemStateSync });
const planned = (plan) => plan.actions.map((action) => `${action.kind} E0${action.media.episode}`).sort();
const held = (plan) => plan.skipped.filter((entry) => entry.code === "shared_file_state");

test("a played two-episode file counts as both episodes", async () => {
  for (const server of ["emby", "jellyfin"]) {
    await store({ 1: "watched", 2: "watched" });
    assert.deepEqual(planned(await preview(server, [sharedRow()])), [], server);
    // A server that only has the first episode as its own file still gets the second.
    const { IndexNumberEnd, ...single } = sharedRow();
    assert.deepEqual(planned(await preview(server, [single])), ["mark_played E02"], server);
  }
});

test("a played file is not unmarked for one of its episodes while Plekt holds the other as watched", async () => {
  for (const states of [{ 1: "watched", 2: "unwatched" }, { 1: "unwatched", 2: "watched" }]) {
    await store(states);
    const plan = await preview("emby", [sharedRow()]);
    assert.deepEqual(planned(plan), [], JSON.stringify(states));
    assert.equal(held(plan).length, 1);
    assert.match(held(plan)[0].reason, /S01E01-E02/);
  }
  await store({ 1: "unwatched", 2: "unwatched" });
  const plan = await preview("emby", [sharedRow()]);
  assert.deepEqual([planned(plan), held(plan)], [["mark_unplayed E01"], []], "both are unwatched, so the file is unmarked once");
});

// A server that holds the one file and remembers what it was told.
function fakeServer(row) {
  const writes = [];
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const marked = url.pathname.match(/PlayedItems\/([^/]+)/)?.[1];
    if (marked) { writes.push(`${init.method} ${marked}`); return json({}); }
    if (url.pathname.endsWith("/Ancestors")) return json([{ Id: "lib", Type: "CollectionFolder", Name: "TV" }]);
    const wanted = url.searchParams.get("IncludeItemTypes") || "";
    let items = [];
    if (wanted === "Series") items = [{ Id: "series-1", Name: "Shared Show", Type: "Series", ProviderIds: { Tvdb: "71" } }];
    else if (wanted.includes("Episode") || url.pathname.endsWith("/Episodes")) items = url.search.includes("IsPlayed") && !row.UserData.Played ? [] : [row];
    return json({ Items: items, TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  emby.__resetEmbySeriesCache(); jellyfin.__resetJellyfinSeriesCache();
  return writes;
}

test("a mark is not sent to an unplayed two-episode file while Plekt holds the other episode as unwatched", async () => {
  for (const server of ["emby", "jellyfin"]) {
    for (const [states, expected] of [[{ 1: "watched", 2: "unwatched" }, []], [{ 1: "watched", 2: "watched" }, ["POST file"]]]) {
      await store(states);
      const writes = fakeServer(sharedRow(false));
      const plan = await preview(server, []);
      const first = plan.actions.filter((action) => action.media.episode === 1);
      const record = createSyncPlanRecord({ ...plan, actions: first });
      confirmSyncPlan(record.id);
      const logs = [];
      const result = await executeForceSyncPlan(record.id, { [server]: CONFIG[server] }, (line) => logs.push(line));
      assert.deepEqual(writes, expected, `${server} ${JSON.stringify(states)} ${JSON.stringify(result)}`);
      if (!expected.length) assert.match(logs.join("\n"), /S01E01-E02/);
    }
  }
});

test("the scheduled Force Sync treats a two-episode file the same way", async () => {
  const { runForceSync } = await import("../server/src/utils/forceSyncRun.js");
  const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  await saveMediaConfig({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: CONFIG.emby });
  saveProviderLibraryMonitoring("emby", { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "TV" }] });
  const run = async (states, row) => {
    await store(states);
    const writes = fakeServer(row);
    const log = [];
    await runForceSync((line) => log.push(line));
    return { writes, log: log.join("\n") };
  };
  const done = await run({ 1: "watched", 2: "watched" }, sharedRow());
  assert.deepEqual(done.writes, []);
  assert.doesNotMatch(done.log, /marking played/, "a played file already holds both episodes");
  for (const [states, row] of [[{ 1: "watched", 2: "unwatched" }, sharedRow(false)], [{ 1: "unwatched", 2: "watched" }, sharedRow()]]) {
    const result = await run(states, row);
    assert.deepEqual(result.writes, [], JSON.stringify(states));
    assert.match(result.log, /S01E01-E02/);
  }
});

test("an initial sync logs a held two-episode file", async () => {
  const { createHeldLog } = await import("../server/src/utils/initialSyncHeldLog.js");
  await store({ 1: "unwatched", 2: "watched" });
  const log = [];
  const held = createHeldLog("Emby", (line) => log.push(line));
  held.planSkips((await preview("emby", [sharedRow()])).skipped);
  assert.equal(held.count, 1);
  assert.match(log[0], /Held: .*was not changed on Emby: .*S01E01-E02/);
});

test("a file claiming more episodes than are checked is held, without listing them all", async () => {
  // Plekt knows only the first and the eleventh: nothing within the first ten disagrees.
  await store({ 1: "watched" });
  const long = (played) => ({ ...sharedRow(played), IndexNumberEnd: 1_000_000_000 });
  assert.equal(fileEpisodes(long(true)).length, 10);
  const plan = await preview("emby", [long(true)]);
  assert.deepEqual([planned(plan), held(plan)], [[], []], "a played file already holds the watched episode");
  const hold = sharedFileHold({ title: "Shared Show - S01E01", type: "episode", season: 1, episode: 1, ids: { tvdb: "71" } }, "watched");
  assert.match(await hold([long(false)]), /more than 10/);

  // Unmarking the eleventh episode finds the file that holds it.
  await store({ 11: "unwatched" });
  const row = { ...sharedRow(), IndexNumberEnd: 11 };
  const eleven = await preview("emby", [row]);
  assert.deepEqual(planned(eleven), []);
  assert.equal(held(eleven).length, 1);
});
