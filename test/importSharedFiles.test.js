// A played file holding two episodes is one item on Emby and Jellyfin
// (IndexNumberEnd). Every import records both. Titles and ids are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-import-shared-files-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const { forceSyncLibraryState } = await import("../server/src/utils/libraryForceSync.js");
const { forceSyncMediaState } = await import("../server/src/utils/mediaForceSync.js");
const recent = await import("../server/src/utils/recentWatchImport.js");
const { planPullIn } = await import("../server/src/utils/syncWizardPullIn.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
test.after(() => db.close());

const PLAYED_AT = "2026-12-01T20:00:00.000Z";
const SERVER = { emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "user" }, jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "key", userId: "user" } };
// The file S01E01-E02 as the server lists it. Its own ids are the first episode's.
const sharedRow = (extra = {}) => ({
  Id: "file", Type: "Episode", Name: "Pilot", SeriesName: "Shared Show", SeriesId: "series-1", ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2,
  SeriesProviderIds: { Tvdb: "71" }, ProviderIds: { Tvdb: "7101", Imdb: "tt7101" }, UserData: { Played: true, LastPlayedDate: PLAYED_AT }, ...extra,
});

const episodeMedia = (number) => ({ title: `Shared Show - S01E0${number}`, type: "episode", season: 1, episode: number, source: "manual", ids: { tvdb: "71" }, watched_at: "2026-11-01T10:00:00.000Z", isValid: true });
async function reset(states = {}) {
  for (const table of ["watch_history", "playstate", "sync_plans", "manual_watch_reviews", "sync_history"]) db.prepare(`DELETE FROM ${table}`).run();
  for (const [number, state] of Object.entries(states)) {
    const media = episodeMedia(Number(number));
    const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
    await result.assetPrefetch?.catch?.(() => null);
    await repo.upsertPlaystateForMedia(media, state, media.watched_at);
  }
}

const rows = () => db.prepare("SELECT episode, sync_action, title, tvdb_id, imdb_id, sync_dispatch_telemetry AS telemetry FROM watch_history WHERE media_type = 'episode' ORDER BY episode, id").all();
const watched = () => rows().filter((row) => row.sync_action === "watched").map((row) => row.episode);
const stateOf = async (number) => (await repo.getPlaystateForMedia(episodeMedia(number)))?.state || null;
const assertFurtherEpisode = (row) => {
  assert.equal(row.tvdb_id, "71", "the series id");
  assert.notEqual(row.imdb_id, "tt7101", "not the first episode's own id");
  assert.doesNotMatch(row.telemetry, /pending/i);
};

function fakeServer(listed) {
  const writes = [];
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (String(init.method || "GET") !== "GET") { writes.push(`${url.host} ${init.method} ${url.pathname}`); return json({}); }
    if (url.pathname.endsWith("/Ancestors")) return json([{ Id: "lib", Type: "CollectionFolder", Name: "TV" }]);
    const wanted = url.searchParams.get("IncludeItemTypes") || "";
    let items = [];
    if (wanted === "Series" || url.pathname.endsWith("/Items/series-1")) items = [{ Id: "series-1", Name: "Shared Show", Type: "Series", ProviderIds: { Tvdb: "71" } }];
    else if (wanted.includes("Episode") || url.pathname.endsWith("/Episodes")) items = listed;
    if (url.pathname.endsWith("/Items/series-1")) return json(items[0]);
    return json({ Items: items, TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  emby.__resetEmbySeriesCache(); jellyfin.__resetJellyfinSeriesCache();
  return writes;
}

const initialConfig = { libraryMonitoring: true, connections: { "jf-1": { connectionId: "jf-1", provider: "jellyfin", serverName: "Jellyfin", serverId: "srv", ...SERVER.jellyfin, libraryMonitoring: { serverId: "srv", selectedIds: ["lib"], updatedAt: 1 } } } };
async function initialSync(mode, listed) {
  const log = [];
  const pushed = [];
  const result = await executeServerInitialSync({ connectionId: "jf-1", mode, confirmed: true }, {
    config: initialConfig,
    logger: (line) => log.push(line),
    deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "jf-1": listed.map((row) => ({ ...planner.mapEmbyLikeWatchedItem(row, "jellyfin"), targetKey: "jf-1", connectionId: "jf-1" })) } }),
      withLibrarySeriesIds: async (items) => items,
      loadTrackerWatchedDateIndex: async () => null,
      createWatchHistoryBackup: async () => ({ name: "backup" }),
      verifyWatchBackup: () => {},
      syncCanonicalPlaystate: async (media) => { pushed.push(media.episode); return { status: "success", targetStates: [] }; },
      syncMediaProgress: async () => ({ status: "success", targetStates: [] }),
    },
  });
  return { result, log: log.join("\n"), pushed };
}

test("an initial sync records every episode of a played two-episode file, once", async () => {
  for (const mode of ["combine", "server_source_of_truth"]) {
    await reset();
    await initialSync(mode, [sharedRow()]);
    assert.deepEqual(watched(), [1, 2], mode);
    assert.equal(rows()[1].title, "Shared Show - S01E02");
    assertFurtherEpisode(rows()[1]);
    await initialSync(mode, [sharedRow()]);
    assert.deepEqual(watched(), [1, 2], `${mode} again`);
  }
});

test("an initial sync does not import an episode of a shared file that Plekt holds as unwatched", async () => {
  for (const mode of ["combine", "server_source_of_truth"]) {
    for (const [states, expected] of [[{ 2: "unwatched" }, [1]], [{ 1: "unwatched" }, [2]]]) {
      await reset(states);
      const { result, log } = await initialSync(mode, [sharedRow()]);
      assert.deepEqual(watched(), expected, `${mode} ${JSON.stringify(states)}`);
      assert.equal(await stateOf(Number(Object.keys(states)[0])), "unwatched");
      assert.equal(result.held, 1);
      assert.match(log, /Plekt holds it as unwatched/);
    }
  }
});

test("a file claiming more episodes than are checked records nothing extra, is held, and unmarks nothing", async () => {
  for (const mode of ["combine", "server_source_of_truth"]) {
    await reset({ 3: "watched" });
    const { result, log } = await initialSync(mode, [sharedRow({ IndexNumberEnd: 30 })]);
    assert.deepEqual(watched(), [1, 3], mode);
    assert.equal(await stateOf(3), "watched");
    assert.equal(result.held >= 1, true);
    assert.match(log, /more than 10, so only S01E01 was imported/);
  }
});

test("Force Sync import records every episode and sends an unwatched one to review", async () => {
  for (const server of ["emby", "jellyfin"]) {
    await saveMediaConfig({ plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true }, [server]: { ...SERVER[server], disabled: false } });
    saveProviderLibraryMonitoring(server, { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "TV" }] });
    await reset();
    fakeServer([sharedRow()]);
    const result = await forceSyncLibraryState({ mode: "pull", source: server });
    assert.deepEqual(watched(), [1, 2], server);
    assertFurtherEpisode(rows()[1]);
    assert.equal(result.counts.scanned, 2);
    assert.equal(result.counts.imported, 2);
    const again = await forceSyncLibraryState({ mode: "pull", source: server });
    assert.deepEqual([watched(), again.counts.imported], [[1, 2], 0]);

    await reset({ 2: "unwatched" });
    fakeServer([sharedRow()]);
    const held = await forceSyncLibraryState({ mode: "pull", source: server });
    assert.deepEqual([watched(), held.counts.review], [[1], 1]);
    assert.equal(await stateOf(2), "unwatched");
  }
});

test("Force Sync import of one title records every episode and leaves an unwatched one", async () => {
  const request = { mode: "pull", source: "emby", type: "show", title: "Shared Show", ids: { tvdb: "71" } };
  const config = { emby: SERVER.emby };
  await reset();
  const writes = fakeServer([sharedRow()]);
  await forceSyncMediaState(request, { config });
  assert.deepEqual(watched(), [1, 2]);
  assertFurtherEpisode(rows()[1]);
  assert.deepEqual(writes, [], "an import sends nothing");

  await reset({ 2: "unwatched" });
  fakeServer([sharedRow()]);
  const result = await forceSyncMediaState(request, { config });
  assert.deepEqual(watched(), [1]);
  assert.equal(await stateOf(2), "unwatched");
  assert.equal(result.results.find((entry) => entry.episode === 2).status, "review");
});

test("the scheduled history import records every episode and sends only the listed one", async () => {
  for (const [server, sync] of [["emby", recent.syncRecentlyWatchedFromEmby], ["jellyfin", recent.syncRecentlyWatchedFromJellyfin]]) {
    const other = server === "emby" ? "jellyfin" : "emby";
    const config = { plex: { disabled: true }, [server]: SERVER[server], [other]: SERVER[other] };
    await saveMediaConfig(config);
    const recently = new Date(Date.now() - 3_600_000).toISOString();
    const listed = [sharedRow({ UserData: { Played: true, LastPlayedDate: recently, PlayCount: 1 } })];
    await reset();
    fakeServer(listed);
    await sync(config, createLoopStore(), () => {});
    assert.deepEqual(watched(), [1, 2], server);
    assertFurtherEpisode(rows()[1]);
    assert.match(rows()[1].telemetry, /recorded in Plekt only/);
    await sync(config, createLoopStore(), () => {});
    assert.deepEqual(watched(), [1, 2], `${server} again`);

    await reset({ 2: "unwatched" });
    fakeServer(listed);
    await sync(config, createLoopStore(), () => {});
    assert.deepEqual(watched(), [1], `${server} unwatched`);
    assert.equal(await stateOf(2), "unwatched");
  }
});

test("Full Sync pull in imports every episode and sends an unwatched one to review", () => {
  const record = (state, media) => ({ source: "provider", connectionId: "c1", itemId: "file", kind: "playstate", state, copies: ["file"], lastPlayedAt: Date.parse(PLAYED_AT), releaseDate: "2020-03-04", media });
  const media = { type: "episode", title: "Shared Show", season: 1, episode: 1, episodeEnd: 2, idScope: "series", ids: { tvdb: "71" }, episodeIds: { tvdb: "7101" } };
  const snapshot = (playstate = []) => ({ tenantId: "t", playstate, history: [], progress: [], queryCount: 3 });
  const inventories = [{ connectionId: "c1", provider: "emby", records: [record("watched", media)] }];
  const result = planPullIn({ snapshot: snapshot(), inventories });
  assert.deepEqual(result.imports.map((action) => action.payload.media.episode).sort(), [1, 2]);
  const held = planPullIn({ snapshot: snapshot([{ title: "Shared Show - S01E02", media_type: "episode", season: 1, episode: 2, tvdb_id: "71", state: "unwatched", media_key: "k" }]), inventories });
  assert.deepEqual([held.imports.map((action) => action.payload.media.episode), held.reviews.map((action) => action.payload.media.episode)], [[1], [2]]);
  const long = planPullIn({ snapshot: snapshot(), inventories: [{ ...inventories[0], records: [record("watched", { ...media, episodeEnd: 30 })] }] });
  assert.deepEqual(long.imports.map((action) => action.payload.media.episode), [1]);
  assert.deepEqual(long.unresolved.map((entry) => [entry.reason, entry.connectionId, entry.season, entry.episode]), [["file_too_long", "c1", 1, 1]]);
  assert.equal(long.counts.unresolved, 1);
});
