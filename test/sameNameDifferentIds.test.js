// Item 198: films and shows with one name but different ids are kept apart, also
// when that stops one film from syncing because two servers matched it differently.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-same-name-ids-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const plex = await import("../server/src/utils/plexClient.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const { plannedItemStateSync, resolveWithPlekt } = await import("../server/src/utils/plannedItemState.js");
const { confirmSyncPlan, createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
const { executeForceSyncPlan } = await import("../server/src/utils/forceSyncExecutor.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const { forceSyncLibraryState, mergeLibraryItems } = await import("../server/src/utils/libraryForceSync.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
test.after(() => db.close());

const item = (title, source, ids = {}, extra = {}) => ({ type: "movie", title, source, targetKey: source, imdb: null, tmdb: null, tvdb: null, season: null, episode: null, timestamp: new Date("2026-12-01T20:00:00.000Z"), ...ids, ...extra });
const show = (name, source, ids) => item(`${name} - S01E01`, source, ids, { type: "episode", season: 1, episode: 1 });
const orders = (list) => (list.length < 2 ? [list] : list.flatMap((first, at) => orders([...list.slice(0, at), ...list.slice(at + 1)]).map((rest) => [first, ...rest])));
// Is this Plekt row's title on the servers: "match", "unclear" or ""?
const onServers = (servers, row) => {
  const resolution = resolveWithPlekt({ servers, plekt: [row] });
  const { title, unclear } = resolution.of(row);
  if (unclear) return "unclear";
  return title.servers.length ? "match" : resolution.blockers(title).length ? "unclear" : "";
};
const shape = (groups) => groups.map((group) => `${[...group.watchedOn].sort().join("+")}${group.unclear ? " unclear" : ""}`).sort();

const CASES = [
  ["a film and its remake", [item("Moana", "emby", { tmdb: "1" }), item("Moana", "plex", { tmdb: "2" })], ["emby", "plex"]],
  ["a Japanese film and its remake", [item("東京物語", "emby", { tmdb: "1" }), item("東京物語", "plex", { tmdb: "2" })], ["emby", "plex"]],
  ["one film matched to different ids", [item("Arrival", "emby", { imdb: "tt1" }), item("Arrival", "plex", { imdb: "tt2" })], ["emby", "plex"]],
  ["two shows of one name", [show("Scrubs", "emby", { tmdb: "1", tvdb: "11" }), show("Scrubs", "plex", { tmdb: "2", tvdb: "22" })], ["emby", "plex"]],
  ["a third copy without ids", [item("Moana", "emby", { tmdb: "1" }), item("Moana", "plex", { tmdb: "2" }), item("Moana", "jellyfin")], ["emby", "jellyfin unclear", "plex"]],
  ["a third copy with another id type", [item("Moana", "emby", { tmdb: "1" }), item("Moana", "plex", { tmdb: "2" }), item("Moana", "jellyfin", { imdb: "tt9" })], ["emby", "jellyfin unclear", "plex"]],
  ["a third copy that shares an id", [item("Moana", "emby", { tmdb: "1" }), item("Moana", "plex", { tmdb: "2" }), item("Vaiana", "jellyfin", { tmdb: "2" })], ["emby", "jellyfin+plex"]],
  ["a third copy that only one title allows", [item("Moana", "emby", { tmdb: "1" }), item("Moana", "plex", { tmdb: "2", imdb: "tt2" }), item("Moana", "jellyfin", { imdb: "tt9" })], ["emby+jellyfin", "plex"]],
  ["one id that agrees and one that differs", [item("Moana", "emby", { tmdb: "1", imdb: "tt1" }), item("Moana", "plex", { tmdb: "1", imdb: "tt2" })], ["emby+plex"]],
  ["no id type in common", [item("Arrival", "emby", { tmdb: "1" }), item("ARRIVAL", "plex", { imdb: "tt1" }), item("Arrival", "jellyfin")], ["emby+jellyfin+plex"]],
  ["different years in the name", [item("Moana (2016)", "emby"), item("Moana (2026)", "plex")], ["emby", "plex"]],
];
for (const [name, items, expected] of CASES) {
  test(`grouping does not depend on the order: ${name}`, () => {
    for (const list of orders(items)) {
      const groups = planner.groupWatchedItems(list);
      assert.deepEqual(shape(groups), expected);
      for (const kind of ["imdb", "tmdb"]) assert.deepEqual(groups.map((group) => group[kind]).sort(), planner.groupWatchedItems(items).map((group) => group[kind]).sort());
      // Import Watched Status always kept two films apart on a differing IMDb or TMDB id.
      if (!name.startsWith("one id that agrees")) assert.deepEqual(shape(mergeLibraryItems(list)), expected);
      else assert.deepEqual(shape(mergeLibraryItems(list)), ["emby", "plex"]);
    }
  });
}

test("Import Watched Status gives one answer when one copy agrees with two that differ", () => {
  const items = [{ type: "movie", title: "A", tmdb: "1", imdb: "tt1" }, { type: "movie", title: "A", tmdb: "1" }, { type: "movie", title: "A", tmdb: "1", imdb: "tt2" }];
  // The copy without an IMDb id agrees with both, so it joins neither and is unclear.
  for (const list of orders(items)) assert.deepEqual(mergeLibraryItems(list).map((group) => `${group.imdb || "-"}${group.unclear ? " unclear" : ""}`).sort(), ["- unclear", "tt1", "tt2"]);
});

test("one differing id on a Plekt episode row is not proof of another show", () => {
  const server = planner.groupWatchedItems([show("Scrubs", "emby", { tmdb: "1", tvdb: "11" })]);
  const row = (ids) => ({ media_type: "episode", title: "Scrubs - S01E01", season: 1, episode: 1, ...ids });
  assert.equal(onServers(server, row({ tvdb_id: "999" })), "match");
  assert.equal(onServers(server, row({ tmdb_id: "2", tvdb_id: "22" })), "");
});

// --- Plan, confirm and send -------------------------------------------------
const CONFIG = {
  plex: { baseUrl: "http://plex.test", token: "token" },
  emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "user" },
  jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "key", userId: "user" },
};
// Each server holds { id, title, show, tmdb, tvdb, played } and remembers what it was told.
function fakeServers(libraries) {
  const writes = [];
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const find = (name, id) => libraries[name].find((entry) => entry.id === id);
  const mark = (name, id, played) => { const entry = find(name, id); entry.played = played; writes.push(`${name} ${id} ${played ? "played" : "unplayed"}`); return json({}); };
  const plexItem = (entry) => ({ ratingKey: entry.id, type: entry.show ? "episode" : "movie", title: entry.title, viewCount: entry.played ? 1 : 0, lastViewedAt: 1764619200, Guid: ["tmdb", "tvdb"].filter((kind) => entry[kind]).map((kind) => ({ id: `${kind}://${entry[kind]}` })) });
  const embyItem = (entry) => ({ Id: entry.id, Name: entry.title, Type: "Movie", ProviderIds: { ...(entry.tmdb ? { Tmdb: entry.tmdb } : {}) }, UserData: { Played: Boolean(entry.played), LastPlayedDate: "2026-12-01T20:00:00.000Z" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const name = url.hostname.split(".")[0];
    const library = libraries[name] || [];
    if (name === "plex") {
      if (url.pathname === "/:/scrobble") return mark(name, url.searchParams.get("key"), true);
      if (url.pathname === "/:/unscrobble") return mark(name, url.searchParams.get("key"), false);
      const key = url.pathname.match(/^\/library\/metadata\/([^/]+)$/)?.[1];
      if (key) return json({ MediaContainer: { Metadata: library.filter((entry) => entry.id === key).map(plexItem) } });
      if (url.pathname === "/search") return json({ MediaContainer: { Metadata: library.map(plexItem) } });
      // The watched scan, also run again before a plan is sent.
      if (url.pathname === "/library/sections") return json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Films" }] } });
      if (url.pathname === "/library/sections/1/all" && url.searchParams.get("unwatched") === "0") {
        const watched = library.filter((entry) => entry.played).map(plexItem);
        return json({ MediaContainer: { totalSize: watched.length, Metadata: watched.slice(Number(url.searchParams.get("X-Plex-Container-Start")) || 0) } });
      }
      if (url.pathname === "/library/all") return json({ MediaContainer: { Metadata: [] } });
      return json({ MediaContainer: { Directory: [], Metadata: [] } });
    }
    const played = url.pathname.match(/PlayedItems\/([^/]+)/)?.[1];
    if (played) return mark(name, played, !(init.method === "DELETE" || url.pathname.endsWith("/Delete")));
    const byId = url.searchParams.get("AnyProviderIdEquals");
    let items = library;
    if (byId !== null) items = library.filter((entry) => entry.tmdb && byId.toLowerCase().split(",").includes(`tmdb.${entry.tmdb}`));
    else if (!url.searchParams.get("SearchTerm")) items = library.filter((entry) => entry.played);
    return json({ Items: items.map(embyItem), TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  plex.__resetPlexIdentityCache(); emby.__resetEmbySeriesCache(); jellyfin.__resetJellyfinSeriesCache();
  return writes;
}
let clock = Date.parse("2026-12-01T20:00:00.000Z");
async function store(title, tmdb, state = "watched") {
  clock += 60_000;
  const watchedAt = new Date(clock).toISOString();
  const media = { title, type: "movie", source: "manual", ids: { tmdb: tmdb || undefined }, watched_at: watchedAt, isValid: true };
  const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
  await result.assetPrefetch?.catch?.(() => null);
  await repo.upsertPlaystateForMedia(media, state, watchedAt);
}
function wipe() { for (const table of ["watch_history", "playstate"]) db.prepare(`DELETE FROM ${table}`).run(); }
const scanned = (libraries) => Object.fromEntries(Object.entries(libraries).map(([name, list]) => [name, list.filter((entry) => entry.played).map((entry) => item(entry.title, name, { tmdb: entry.tmdb || null }))]));
async function planAndSend(libraries) {
  const writes = fakeServers(libraries);
  const plan = planner.buildForceSyncPlan({ itemsByServer: scanned(libraries), scannedServers: Object.keys(libraries), historyRows: await repo.getCachedHistory(), config: CONFIG, getCanonicalPlaystate: plannedItemStateSync });
  const record = createSyncPlanRecord(plan);
  assert.equal(confirmSyncPlan(record.id).ok, true);
  const result = await executeForceSyncPlan(record.id, CONFIG);
  assert.notEqual(result.code, "plan_stale", JSON.stringify(result));
  return { plan, result, writes: writes.sort() };
}

for (const title of ["Moana", "東京物語"]) {
  test(`Force Sync sends ${title} and its remake each to its own item`, async () => {
    wipe();
    await store(title, "1");
    await store(title, "2");
    const { plan, writes } = await planAndSend({
      plex: [{ id: "p1", title, tmdb: "1" }, { id: "p2", title, tmdb: "2", played: true }],
      emby: [{ id: "e1", title, tmdb: "1", played: true }, { id: "e2", title, tmdb: "2" }],
    });
    assert.deepEqual(writes, ["emby e2 played", "plex p1 played"]);
    assert.ok(plan.skipped.some((entry) => /Kept apart because the ids differ: emby \(TMDB 1\); plex \(TMDB 2\)/.test(entry.reason)));
  });

  test(`Force Sync keeps different states for ${title} and its remake`, async () => {
    wipe();
    await store(title, "1");
    await store(title, "2", "unwatched");
    const { writes } = await planAndSend({
      plex: [{ id: "p1", title, tmdb: "1" }, { id: "p2", title, tmdb: "2", played: true }],
      emby: [{ id: "e1", title, tmdb: "1", played: true }, { id: "e2", title, tmdb: "2", played: true }],
    });
    assert.deepEqual(writes, ["emby e2 unplayed", "plex p1 played", "plex p2 unplayed"]);
  });

  test(`one film (${title}) with conflicting ids stops syncing, and the preview says why`, async () => {
    wipe();
    await store(title, "1");
    const { plan, result, writes } = await planAndSend({ plex: [{ id: "p", title, tmdb: "2", played: true }], emby: [{ id: "e", title, tmdb: "1", played: true }] });
    assert.deepEqual(writes, []);
    assert.equal(result.missingActions, 1);
    assert.ok(plan.skipped.some((entry) => /correct its match on the server/.test(entry.reason)));
  });

  test(`a copy of ${title} without ids joins neither film, on a server or in Plekt`, async () => {
    wipe();
    await store(title, "1");
    await store(title, "2");
    await store(title, "", "unwatched");
    const { plan, writes } = await planAndSend({
      plex: [{ id: "p1", title, tmdb: "1", played: true }, { id: "p2", title, tmdb: "2", played: true }],
      emby: [{ id: "e1", title, tmdb: "1" }, { id: "e2", title, tmdb: "2" }],
      jellyfin: [{ id: "j", title, played: true }],
    });
    assert.deepEqual(writes, ["emby e1 played", "emby e2 played"], "the entry without ids decides nothing, and Jellyfin's copy is not touched");
    assert.equal(plan.skipped.filter((entry) => /no id that says which one/.test(entry.reason)).length, 2, "Jellyfin's copy and Plekt's entry are both listed");
  });
}

for (const [name, client, mark] of [["Plex", "plex", plex.markPlexPlayed], ["Emby", "emby", emby.markEmbyPlayed], ["Jellyfin", "jellyfin", jellyfin.markJellyfinPlayed]]) {
  test(`${name}: a title with a namesake is never sent to an item without its id`, async () => {
    const send = async (library, extra) => { const writes = fakeServers({ [client]: library }); await mark(CONFIG[client], { type: "movie", title: "Moana", ids: { tmdb: "1" }, ...extra }); return writes; };
    assert.deepEqual(await send([{ id: "x", title: "Moana" }], { sharedIdOnly: true }), []);
    assert.deepEqual(await send([{ id: "x", title: "Moana" }, { id: "y", title: "Moana", tmdb: "1" }], { sharedIdOnly: true }), [`${client} y played`]);
    assert.deepEqual(await send([{ id: "x", title: "Moana" }], {}), [`${client} x played`], "other titles are found by name as before");
  });
}

test("shows of one name are planned apart, and a server with only the other show gets nothing for this one", async () => {
  const first = show("Scrubs", "emby", { tmdb: "1", tvdb: "11" });
  const second = show("Scrubs", "plex", { tmdb: "2", tvdb: "22" });
  const row = (media) => ({ id: media.source, title: media.title, media_type: "episode", season: 1, episode: 1, tmdb_id: media.tmdb, tvdb_id: media.tvdb, media_key: repo.mediaKeyFor({ title: media.title, type: "episode", season: 1, episode: 1, ids: { tmdb: media.tmdb, tvdb: media.tvdb } }), sync_action: "watched", watched_at: "2026-12-01T20:00:00.000Z" });
  const plan = planner.buildForceSyncPlan({ itemsByServer: { emby: [first], plex: [second] }, scannedServers: ["plex", "emby"], historyRows: [row(first), row(second)] });
  assert.deepEqual(plan.actions.map((action) => `${action.media.ids.tmdb} on ${action.target} ${action.media.sharedIdOnly}`).sort(), ["1 on plex true", "2 on emby true"]);
  const writes = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes("PlayedItems")) writes.push(url.pathname);
    const series = url.searchParams.get("IncludeItemTypes") === "Series" && url.searchParams.get("SearchTerm");
    const episodes = /Episodes/.test(url.pathname) || url.searchParams.get("IncludeItemTypes") === "Episode";
    const Items = series ? [{ Id: "s", Name: "Scrubs", Type: "Series", ProviderIds: { Tmdb: "2", Tvdb: "22" } }] : episodes ? [{ Id: "ep", Name: "Pilot", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 1, SeriesId: "s" }] : [];
    return new Response(JSON.stringify({ Items }), { headers: { "content-type": "application/json" } });
  };
  for (const [client, mark, reset] of [["emby", emby.markEmbyPlayed, emby.__resetEmbySeriesCache], ["jellyfin", jellyfin.markJellyfinPlayed, jellyfin.__resetJellyfinSeriesCache]]) {
    resetOutboundGovernor(); reset(); writes.length = 0;
    const media = plan.actions.find((action) => action.media.ids.tmdb === "1").media;
    await mark(CONFIG[client], { ...media, sharedIdOnly: undefined });
    assert.equal(writes.length, 1, `${client}: found by name alone, which is why the plan asks for an id`);
    reset(); writes.length = 0;
    await mark(CONFIG[client], media);
    assert.deepEqual(writes, [], client);
  }
});

// --- Initial sync and Import Watched Status ---------------------------------
const CONNECTED = { libraryMonitoring: true, connections: { "emby-1": { connectionId: "emby-1", provider: "emby", serverName: "Emby", serverId: "srv", baseUrl: "http://emby.test", apiKey: "key", userId: "user", libraryMonitoring: { serverId: "srv", selectedIds: ["3"], updatedAt: 1 } } } };
const rows = () => db.prepare("SELECT title, tmdb_id, sync_action FROM watch_history ORDER BY tmdb_id, sync_action").all().map((row) => `${row.tmdb_id || "-"} ${row.sync_action}`);
async function initialSync(mode, serverItems) {
  const pushed = [];
  const logs = [];
  const items = serverItems.map(([title, tmdb]) => ({ ...item(title, "emby", { tmdb: tmdb || null }), targetKey: "emby-1", connectionId: "emby-1", timestamp: "2026-12-02T15:00:00.000Z" }));
  const result = await executeServerInitialSync({ connectionId: "emby-1", mode, confirmed: true }, {
    config: CONNECTED,
    logger: (line) => logs.push(line),
    deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "emby-1": items } }),
      withLibrarySeriesIds: async (list) => list,
      loadTrackerWatchedDateIndex: async () => null,
      syncCanonicalPlaystate: async (media) => { pushed.push(`${media.ids.tmdb || "-"}${media.sharedIdOnly ? " by id" : ""}`); return { status: "success", targetStates: [] }; },
      syncMediaProgress: async () => ({ status: "success", targetStates: [] }),
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return { pushed: pushed.sort(), logs: logs.join("\n") };
}

test("combining a server with Plekt imports and sends a film and its remake apart", async () => {
  wipe();
  await store("Moana", "1");
  const { pushed } = await initialSync("combine", [["Moana", "2"]]);
  assert.deepEqual(rows(), ["1 watched", "2 watched"]);
  assert.deepEqual(pushed, ["1 by id"]);
});

test("a film is imported even when Plekt's watched entry of that name has no ids", async () => {
  wipe();
  await store("Moana", "1");
  await store("Moana", "");
  await initialSync("combine", [["Moana", "2"]]);
  assert.deepEqual(rows(), ["- watched", "1 watched", "2 watched"]);
});

test("combining leaves out entries without ids when two films have the name", async () => {
  wipe();
  await store("Moana", "1");
  await store("Moana", "2");
  const { pushed, logs } = await initialSync("combine", [["Moana", ""], ["Arrival", ""]]);
  assert.deepEqual(rows(), ["- watched", "1 watched", "2 watched"], "only Arrival is new");
  assert.deepEqual(pushed, [], "either film could be the one on the server");
  assert.match(logs, /Held: "Moana" on .+ was not imported: it could be "Moana" \(TMDB 1\) in Plekt or "Moana" \(TMDB 2\) in Plekt/);
});

test("with the server as source of truth, only the film it does not have is unmarked", async () => {
  wipe();
  await store("Moana", "1");
  await store("Moana", "2");
  await store("Moana", "");
  await initialSync("server_source_of_truth", [["Moana", "2"]]);
  const states = Object.fromEntries(db.prepare("SELECT tmdb_id, state FROM playstate").all().map((row) => [row.tmdb_id || "-", row.state]));
  assert.deepEqual(states, { 1: "unwatched", 2: "watched", "-": "watched" }, "the entry without ids is left as it was");
});

test("Import Watched Status stores a film and its remake apart and counts an unclear copy as skipped", async () => {
  wipe();
  fakeServers({ plex: [], emby: [], jellyfin: [] });
  const libraries = { emby: [["Moana", "1"]], jellyfin: [["Moana", "2"], ["Moana", ""]] };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const list = (libraries[url.hostname.split(".")[0]] || []).map(([Name, Tmdb], at) => ({ Id: `${at + 1}`, Name, Type: "Movie", ProviderIds: Tmdb ? { Tmdb } : {}, UserData: { Played: true, PlayCount: 1, LastPlayedDate: "2026-12-01T20:00:00.000Z" } }));
    return new Response(JSON.stringify({ Items: list, TotalRecordCount: list.length }), { headers: { "content-type": "application/json" } });
  };
  const logs = [];
  const result = await forceSyncLibraryState({ mode: "pull" }, { config: { emby: CONFIG.emby, jellyfin: CONFIG.jellyfin }, logger: (line) => logs.push(line) });
  assert.deepEqual(rows(), ["1 watched", "2 watched"]);
  assert.equal(result.counts.skippedUnclear, 1);
  assert.equal(result.counts.scanned, result.counts.total + result.counts.skipped + result.counts.duplicates + result.counts.review);
  assert.match(logs.join("\n"), /Moana: Left out/);
});
