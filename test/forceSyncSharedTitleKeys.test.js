// Titles without provider ids can share one stored key, and so one saved watched
// state. A plan must still be sent: preview, confirm and send ask for the state of
// each title, not of the key.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-shared-title-keys-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const emby = await import("../server/src/utils/embyClient.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const { isStateOf, itemKeyFor, plannedItemStateSync, plannedWatchState } = await import("../server/src/utils/plannedItemState.js");
const { confirmSyncPlan, createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
const { executeForceSyncPlan, findStaleCanonicalAction } = await import("../server/src/utils/forceSyncExecutor.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");

const TOKYO = "東京物語";
const SAMURAI = "七人の侍";
const ARRIVAL = "Arrival";
const SHARED = "movie:none:none:title:-";
const LIBRARY = { libraryMonitoring: { serverId: "srv", selectedIds: ["3"], updatedAt: 1 } };
const CONFIG = { libraryMonitoring: true, connections: { "emby-1": { connectionId: "emby-1", provider: "emby", serverName: "Emby", serverId: "srv", baseUrl: "http://emby.test", apiKey: "key", userId: "user", ...LIBRARY } } };
const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; db.close(); });

// An Emby server that holds every film and remembers what was marked.
function fakeEmby(playedTitles) {
  const played = new Set(playedTitles);
  const writes = [];
  const titles = [TOKYO, SAMURAI, ARRIVAL];
  const item = (title) => ({ Id: String(titles.indexOf(title) + 1), Name: title, Type: "Movie", ProviderIds: {}, UserData: { Played: played.has(title), PlayCount: 1, LastPlayedDate: "2026-12-01T20:00:00.000Z" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    const id = url.pathname.match(/PlayedItems\/([^/]+)/)?.[1];
    if (id) {
      const remove = init.method === "DELETE" || url.pathname.endsWith("/Delete");
      const title = titles[Number(id) - 1];
      writes.push(`${remove ? "unplayed" : "played"} ${title}`);
      if (remove) played.delete(title); else played.add(title);
      return json({ Played: !remove });
    }
    const wanted = /true/i.test(url.searchParams.get("IsPlayed") || "") || /IsPlayed/.test(url.searchParams.get("Filters") || "") ? titles.filter((title) => played.has(title)) : titles;
    return json({ Items: url.searchParams.get("Limit") === "1" ? [] : wanted.map(item), TotalRecordCount: wanted.length });
  };
  emby.__resetEmbySeriesCache();
  return writes;
}

let clock = Date.parse("2026-12-01T20:00:00.000Z");
async function store(title, state, extra = {}) {
  clock += 60_000;
  const watchedAt = new Date(clock).toISOString();
  const media = { title, type: "movie", source: "manual", ids: {}, watched_at: watchedAt, isValid: true, ...extra };
  const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
  await result.assetPrefetch?.catch?.(() => null);
  await repo.upsertPlaystateForMedia(media, state, watchedAt);
  db.prepare("UPDATE playstate SET updated_at = ? WHERE media_key = ?").run(clock, repo.mediaKeyFor(media));
}
function wipe() {
  for (const table of ["watch_history", "playstate"]) db.prepare(`DELETE FROM ${table}`).run();
}
// As the "force_sync_plan" job does it, then confirm and send.
async function previewAndSend({ scope = {}, beforeSend = async () => {} } = {}) {
  const collected = await planner.collectServerWatchedItems(CONFIG, { scope });
  assert.deepEqual(collected.scopeErrors, []);
  const plan = planner.buildForceSyncPlan({ ...collected, historyRows: await repo.getCachedHistory(), config: CONFIG, getCanonicalPlaystate: plannedItemStateSync });
  const record = createSyncPlanRecord(plan);
  assert.equal(confirmSyncPlan(record.id).ok, true);
  await beforeSend();
  return { plan, result: await executeForceSyncPlan(record.id, CONFIG) };
}

test("Force Sync sends a plan with several films that used to share one stored key", async () => {
  wipe();
  await store(TOKYO, "watched");
  await store(ARRIVAL, "watched");
  await store(SAMURAI, "watched");
  await store(SAMURAI, "unwatched");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playstate").get().n, 3, "each film now has its own saved state");
  const writes = fakeEmby([SAMURAI]);
  const { plan, result } = await previewAndSend();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(plan.summary.uncertainMatches, 3, "each film counts, not each stored key");
  assert.deepEqual(writes.sort(), [`played ${TOKYO}`, `played ${ARRIVAL}`, `unplayed ${SAMURAI}`].sort());
});

test("Force Sync unmarks a film whose shared state was saved for a later film", async () => {
  wipe();
  await store(TOKYO, "watched");
  await store(TOKYO, "unwatched");
  await store(SAMURAI, "watched");
  const writes = fakeEmby([TOKYO]);
  const { result } = await previewAndSend();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(writes.sort(), [`played ${SAMURAI}`, `unplayed ${TOKYO}`].sort());
});

test("a plan limited by date agrees with the send step about films it cannot see in full", async () => {
  wipe();
  await store(TOKYO, "watched");
  const watchedBefore = new Date(clock + 1000).toISOString();
  await store(TOKYO, "unwatched");
  await store(SAMURAI, "watched");
  const writes = fakeEmby([]);
  const { result } = await previewAndSend({ scope: { watchedBefore } });
  assert.notEqual(result.code, "plan_stale");
  assert.deepEqual(writes, [], "the film is unwatched now, so an older watch is not sent");
});

test("a film changed after the preview still stops the plan", async () => {
  wipe();
  await store(TOKYO, "watched");
  await store(SAMURAI, "watched");
  const writes = fakeEmby([]);
  const { result } = await previewAndSend({ beforeSend: () => store(TOKYO, "unwatched") });
  assert.equal(result.code, "plan_stale");
  assert.match(result.error, new RegExp(TOKYO));
  assert.deepEqual(writes, []);
});

test("initial sync with Plekt as source of truth sends films that share one stored key", async () => {
  wipe();
  await store(TOKYO, "watched");
  await store(ARRIVAL, "watched");
  await store(SAMURAI, "watched");
  await store(SAMURAI, "unwatched");
  const writes = fakeEmby([SAMURAI]);
  const result = await executeServerInitialSync({ connectionId: "emby-1", mode: "plekt_source_of_truth", confirmed: true }, { config: CONFIG, deps: { syncMediaProgress: async () => ({ status: "success", targetStates: [] }) } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(writes.sort(), [`played ${TOKYO}`, `played ${ARRIVAL}`, `unplayed ${SAMURAI}`].sort());
});

test("a saved state found by id counts in any language, unless an id differs", () => {
  const media = { title: SAMURAI, type: "movie", ids: { tmdb: "346", imdb: "tt0047478" } };
  const state = (ids, title = "Seven Samurai") => isStateOf({ title, state: "watched", ...ids }, media, SHARED);
  assert.ok(state({ tmdb_id: "346" }));
  assert.ok(state({ tmdb_id: "346", imdb_id: "TT0047478", tvdb_id: "9" }));
  assert.equal(state({ tmdb_id: "346", imdb_id: "tt9999999" }), false);
  assert.equal(state({ tmdb_id: "1" }), false);
  assert.equal(state({}), false);
  assert.equal(state({}, ""), false, "a state without a title is no evidence under a shared key");
  assert.ok(state({}, SAMURAI));
  assert.ok(isStateOf({ state: "watched" }, { title: ARRIVAL, type: "movie" }, "movie:none:none:title:arrival"));
});

test("another film's newer state does not hide this film's own one", async () => {
  wipe();
  await store(TOKYO, "watched");
  await store(TOKYO, "unwatched", { ids: { tmdb: "18148" } });
  await store(SAMURAI, "watched");
  const media = { title: TOKYO, type: "movie", ids: {} };
  assert.equal(plannedItemStateSync(media, SHARED).state, "unwatched");
  assert.equal(await plannedWatchState(media, SHARED), "unwatched");
  assert.equal(await plannedWatchState({ title: "羅生門", type: "movie", ids: {} }, SHARED), null);
  assert.notEqual(itemKeyFor(SHARED, media), itemKeyFor(SHARED, { title: SAMURAI, type: "movie" }));
  assert.deepEqual(await findStaleCanonicalAction([{ kind: "mark_played", mediaKey: SHARED, media }]), { title: TOKYO, expected: "watched", actual: "unwatched" });
});
