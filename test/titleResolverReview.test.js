// One test for each of the 15 findings of the independent review of the title
// matching (1 January 2027), and one for item 203. Each follows the sequence in
// the review. Titles, ids and servers are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { makeTempDataDir } from "./helpers.js";

process.env.ADMIN_PASSWORD = "admin-test-password-123";
makeTempDataDir("plekt-title-review-");
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const repo = await import("../server/src/utils/dataRepo.js");
const plex = await import("../server/src/utils/plexClient.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const { plannedItemStateSync } = await import("../server/src/utils/plannedItemState.js");
const { confirmSyncPlan, createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
const { executeForceSyncPlan } = await import("../server/src/utils/forceSyncExecutor.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const { forceSyncLibraryState, mergeLibraryItems } = await import("../server/src/utils/libraryForceSync.js");
const { findSiloItem, resolveSiloCatalogTarget } = await import("../server/src/utils/siloSyncClient.js");
const { handleForceSyncPlan } = await import("../server/src/routes/forceSync.js");
const { restoreHistoryRowForIssue } = await import("../server/src/routes/syncAttention.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
test.after(() => db.close());

const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const PLAYED_AT = "2026-12-01T20:00:00.000Z";
const item = (title, source, ids = {}, extra = {}) => ({ type: "movie", title, source, targetKey: source, imdb: null, tmdb: null, tvdb: null, season: null, episode: null, timestamp: new Date(PLAYED_AT), ...ids, ...extra });
const episode = (name, number, source, ids) => item(`${name} - S01E0${number}`, source, ids, { type: "episode", season: 1, episode: number });
const CONFIG = {
  plex: { baseUrl: "http://plex.test", token: "token" },
  emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "user" },
  jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "key", userId: "user" },
};

// Each server holds films { id, title, tmdb, played } and remembers what it was told.
function fakeServers(libraries) {
  const writes = [];
  const mark = (name, id, played) => { const entry = libraries[name].find((row) => row.id === id); entry.played = played; writes.push(`${name} ${id} ${played ? "played" : "unplayed"}`); return json({}); };
  const plexItem = (entry) => ({ ratingKey: entry.id, type: "movie", title: entry.title, viewCount: entry.played ? 1 : 0, lastViewedAt: 1764619200, Guid: entry.tmdb ? [{ id: `tmdb://${entry.tmdb}` }] : [] });
  const embyItem = (entry) => ({ Id: entry.id, Name: entry.title, Type: "Movie", ProviderIds: entry.tmdb ? { Tmdb: entry.tmdb } : {}, UserData: { Played: Boolean(entry.played), LastPlayedDate: PLAYED_AT } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const name = url.hostname.split(".")[0];
    const library = libraries[name] || [];
    if (name === "plex") {
      if (url.pathname === "/:/scrobble") return mark(name, url.searchParams.get("key"), true);
      if (url.pathname === "/:/unscrobble") return mark(name, url.searchParams.get("key"), false);
      const key = url.pathname.match(/^\/library\/metadata\/([^/]+)$/)?.[1];
      if (key) return json({ MediaContainer: { Metadata: library.filter((entry) => entry.id === key).map(plexItem) } });
      // The watched scan, also run again before a plan is sent.
      if (url.pathname === "/library/sections") return json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Films" }] } });
      if (url.pathname === "/library/sections/1/all" && url.searchParams.get("unwatched") === "0") {
        const watched = library.filter((entry) => entry.played).map(plexItem);
        return json({ MediaContainer: { totalSize: watched.length, Metadata: watched.slice(Number(url.searchParams.get("X-Plex-Container-Start")) || 0) } });
      }
      if (url.pathname === "/search") return json({ MediaContainer: { Metadata: library.map(plexItem) } });
      return json({ MediaContainer: { Directory: [], Metadata: [] } });
    }
    const played = url.pathname.match(/PlayedItems\/([^/]+)/)?.[1];
    if (played) return mark(name, played, !(init.method === "DELETE" || url.pathname.endsWith("/Delete")));
    const byId = url.searchParams.get("AnyProviderIdEquals");
    let items = library;
    if (byId !== null) items = library.filter((entry) => entry.tmdb && byId.toLowerCase().split(",").includes(`tmdb.${entry.tmdb}`));
    return json({ Items: items.map(embyItem), TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  plex.__resetPlexIdentityCache(); emby.__resetEmbySeriesCache(); jellyfin.__resetJellyfinSeriesCache();
  return writes;
}

let clock = Date.parse(PLAYED_AT);
async function store(title, ids = {}, state = "watched", { playstate = true, extra = {}, storedKey = "" } = {}) {
  clock += 60_000;
  const watchedAt = new Date(clock).toISOString();
  const media = { title, type: "movie", source: "manual", ids, watched_at: watchedAt, isValid: true, ...extra };
  const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
  await result.assetPrefetch?.catch?.(() => null);
  if (storedKey) db.prepare("UPDATE watch_history SET media_key = ? WHERE id = ?").run(storedKey, result.id);
  if (playstate) {
    await repo.upsertPlaystateForMedia(media, state, watchedAt, storedKey ? { mediaKey: storedKey } : {});
    db.prepare("UPDATE playstate SET updated_at = ? WHERE media_key = ?").run(clock, storedKey || repo.mediaKeyFor(media));
  }
}
const storeEpisode = (name, number, ids, state) => store(`${name} - S01E0${number}`, ids, state, { extra: { type: "episode", season: 1, episode: number } });
function wipe() { for (const table of ["watch_history", "playstate", "sync_plans"]) db.prepare(`DELETE FROM ${table}`).run(); }
const rows = () => db.prepare("SELECT title, imdb_id, tmdb_id, sync_action FROM watch_history").all().map((row) => `${row.title} ${row.imdb_id || "-"} ${row.tmdb_id || "-"} ${row.sync_action}`).sort();
const states = () => Object.fromEntries(db.prepare("SELECT tmdb_id, imdb_id, state, title FROM playstate").all().map((row) => [`${row.title} ${row.imdb_id || "-"} ${row.tmdb_id || "-"}`, row.state]));

const scanned = (libraries) => Object.fromEntries(Object.entries(libraries).map(([name, list]) => [name, list.filter((entry) => entry.played).map((entry) => item(entry.title, name, { tmdb: entry.tmdb || null }))]));
async function makePlan(libraries) {
  const plan = planner.buildForceSyncPlan({ itemsByServer: scanned(libraries), scannedServers: Object.keys(libraries), historyRows: await repo.getCachedHistory(), config: CONFIG, getCanonicalPlaystate: plannedItemStateSync });
  const record = createSyncPlanRecord(plan);
  assert.equal(confirmSyncPlan(record.id).ok, true);
  return { plan, record };
}

const CONNECTED = { libraryMonitoring: true, connections: { "emby-1": { connectionId: "emby-1", provider: "emby", serverName: "Emby", serverId: "srv", baseUrl: "http://emby.test", apiKey: "key", userId: "user", libraryMonitoring: { serverId: "srv", selectedIds: ["3"], updatedAt: 1 } } } };
// serverItems: [title, ids] pairs the connected Emby reports as watched.
async function initialSync(mode, serverItems) {
  const pushed = [];
  const logs = [];
  const items = serverItems.map(([title, ids = {}, extra = {}]) => ({ ...item(title, "emby", ids, extra), targetKey: "emby-1", connectionId: "emby-1", timestamp: "2026-12-02T15:00:00.000Z" }));
  const result = await executeServerInitialSync({ connectionId: "emby-1", mode, confirmed: true }, {
    config: CONNECTED,
    logger: (line) => logs.push(line),
    deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "emby-1": items } }),
      withLibrarySeriesIds: async (list) => list,
      loadTrackerWatchedDateIndex: async () => null,
      createWatchHistoryBackup: async () => ({ name: "test" }),
      verifyWatchBackup: () => null,
      executeForceSyncPlan: async () => ({ success: true }),
      syncCanonicalPlaystate: async (media) => { pushed.push(`${media.title} ${media.ids.tmdb || "-"}`); return { status: "success", targetStates: [] }; },
      syncMediaProgress: async () => ({ status: "success", targetStates: [] }),
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return { pushed: pushed.sort(), logs: logs.join("\n") };
}

// Import Watched Status from a fake Emby.
async function importFrom(list) {
  globalThis.fetch = async () => {
    const items = list.map(([Name, ids = {}], at) => ({ Id: `${at + 1}`, Name, Type: "Movie", ProviderIds: ids, UserData: { Played: true, PlayCount: 1, LastPlayedDate: "2026-12-02T15:00:00.000Z" } }));
    return json({ Items: items, TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  return forceSyncLibraryState({ mode: "pull" }, { config: { emby: CONFIG.emby } });
}

test("finding 1: ambiguity is judged against Plekt before server items are grouped", async () => {
  wipe();
  await store("Moana", { tmdb: "2" });
  await initialSync("server_source_of_truth", [["Moana", { tmdb: "1" }], ["Moana", {}]]);
  assert.equal(states()["Moana - 2"], "watched", "the server's entry without ids may be film 2, so film 2 is not unmarked");
});

test("finding 2: a title-key hit is checked on both sides", async () => {
  wipe();
  const storedKey = repo.mediaKeyFor({ title: "A!", type: "movie" });
  await store("A!", {}, "watched", { storedKey });
  await store("A界", {}, "unwatched", { storedKey });
  const libraries = { emby: [{ id: "e", title: "A!", played: true }] };
  const writes = fakeServers(libraries);
  const { record } = await makePlan(libraries);
  await executeForceSyncPlan(record.id, { emby: CONFIG.emby });
  assert.deepEqual(writes, [], "the unwatched state belongs to another title");
});

test("finding 3: two shows of one name are seen across their episodes", async () => {
  wipe();
  await storeEpisode("Scrubs", 1, { tmdb: "1", tvdb: "11" });
  const plan = planner.buildForceSyncPlan({ itemsByServer: { plex: [episode("Scrubs", 2, "plex", { tmdb: "2", tvdb: "22" })] }, scannedServers: ["plex", "emby"], historyRows: await repo.getCachedHistory() });
  const writes = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes("PlayedItems")) writes.push(url.pathname);
    const series = url.searchParams.get("IncludeItemTypes") === "Series" && url.searchParams.get("SearchTerm");
    const episodes = /Episodes/.test(url.pathname) || url.searchParams.get("IncludeItemTypes") === "Episode";
    const Items = series ? [{ Id: "s", Name: "Scrubs", Type: "Series", ProviderIds: { Tmdb: "2", Tvdb: "22" } }] : episodes ? [{ Id: "ep", Name: "Pilot", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 1, SeriesId: "s" }] : [];
    return json({ Items });
  };
  resetOutboundGovernor(); emby.__resetEmbySeriesCache();
  for (const action of plan.actions.filter((entry) => entry.target === "emby")) await emby.markEmbyPlayed(CONFIG.emby, action.media);
  assert.deepEqual(writes, [], "Emby only has the other show, whose E01 must not be marked");
});

test("finding 4: identity and ambiguity are checked again before sending", async () => {
  wipe();
  await store("Moana");
  const libraries = { emby: [{ id: "e", title: "Moana" }] };
  const writes = fakeServers(libraries);
  const { record } = await makePlan(libraries);
  await store("Moana", { tmdb: "1" });
  await store("Moana", { tmdb: "2" });
  const result = await executeForceSyncPlan(record.id, { emby: CONFIG.emby });
  assert.deepEqual(writes, [], "either film could be the one meant now");
  assert.equal(result.withheld?.[0]?.code, "identity_changed", JSON.stringify(result));
});

test("finding 5: every pair in a chain of shared ids is checked", async () => {
  wipe();
  await store("Foo", { tmdb: "2" });
  const chain = [["Foo", { tmdb: "1", imdb: "tt1" }], ["Foo", { imdb: "tt1", tvdb: "50" }], ["Foo", { tmdb: "2", tvdb: "50" }]];
  const groups = planner.groupWatchedItems(chain.map(([title, ids], at) => item(title, ["plex", "emby", "jellyfin"][at], ids)));
  assert.equal(groups.length, 3, "the first and last conflict, so the middle one joins neither");
  await initialSync("server_source_of_truth", chain);
  assert.equal(states()["Foo - 2"], "watched", "the server has film 2");
});

test("finding 6: every name seen for a title counts, whatever the order", async () => {
  for (const names of [["Foreign", "Local"], ["Local", "Foreign"]]) {
    wipe();
    await store("Local");
    await initialSync("server_source_of_truth", names.map((name) => [name, { tmdb: "3" }]));
    assert.equal(states()["Local - -"], "watched", names.join(", "));
  }
});

test("finding 7: import keeps films with one differing id apart in the whole lookup", async () => {
  wipe();
  await store("Moana", { imdb: "tt1", tmdb: "1" });
  await store("Moana", { tmdb: "9" });
  await importFrom([["Moana", { Imdb: "tt2", Tmdb: "1" }]]);
  assert.deepEqual(rows(), ["Moana - 9 watched", "Moana tt1 1 watched", "Moana tt2 1 watched"]);
  assert.equal(states()["Moana tt1 1"], "watched", "the first film's saved state keeps its own id");
});

test("finding 8: another title's row never counts as this title", async () => {
  wipe();
  const storedKey = "movie:none:none:title:-";
  await store("東京", {}, "watched", { storedKey });
  await initialSync("combine", [["京都", {}]]);
  await importFrom([["広島", {}]]);
  assert.deepEqual(rows().map((row) => row.split(" ")[0]).sort(), ["京都", "広島", "東京"].sort());
});

test("finding 9: Silo checks every pair of copies and reads every page", async () => {
  let pages = {};
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/libraries")) return json({ items: [{ id: "a", type: "movie", name: "Films" }] });
    const page = pages[url.searchParams.get("cursor") || "first"];
    return json({ items: page.items.map(([id, ids = {}]) => ({ content_id: id, type: "movie", title: "Moana", ...ids })), ...(page.next ? { next_cursor: page.next, has_more: true } : { has_more: false }) });
  };
  const connection = { baseUrl: "https://silo.test", apiKey: "key", profileId: "p" };
  const find = (media = {}) => findSiloItem(connection, { type: "movie", title: "Moana", ids: {}, ...media }, { fetchImpl });
  pages = { first: { items: [["1", { tmdb_id: "5" }], ["2", { tmdb_id: "5", imdb_id: "tt2" }], ["3", { tmdb_id: "5", imdb_id: "tt3" }]] } };
  assert.equal(await find(), null, "the second and third copies conflict");
  const target = () => resolveSiloCatalogTarget({ ...connection, selectedLibraryIds: ["a"], media: { type: "movie", tmdbId: "5" }, fetchImpl, fetchDetail: false });
  assert.equal(await target(), null, "a write does not pick one of two conflicting copies");
  pages = { first: { items: [["1", { tmdb_id: "5" }]], next: "second" }, second: { items: [["2", { tmdb_id: "6" }]] } };
  assert.equal(await find(), null, "the second page holds another film of this name");
});

test("finding 10: placeholder ids join nothing and number ids compare as numbers", async () => {
  const films = [item("Heat", "plex", { tmdb: "1", tvdb: "0" }), item("Heat", "emby", { tmdb: "2", tvdb: "0" })];
  assert.equal(planner.groupWatchedItems(films).length, 2);
  wipe();
  await store("Heat", { tmdb: "5" });
  await initialSync("server_source_of_truth", [["Heat", { tmdb: "005" }]]);
  assert.deepEqual(rows(), ["Heat - 5 watched"], "nothing is unwatched or imported again");
  assert.equal(states()["Heat - 5"], "watched");
});

test("finding 11: the order of the items changes nothing", () => {
  const ids = [["1", null, "5"], ["1", null, "6"], ["2", "tt2", null], [null, "tt2", "6"], [null, "tt1", "5"]];
  const films = ids.map(([tmdb, imdb, tvdb], at) => item("A", "emby", { tmdb, imdb, tvdb }, { nativeItemId: String(at) }));
  const shape = (list) => mergeLibraryItems(list).map((group) => `${group.tmdb} ${group.imdb} ${group.tvdb} ${Boolean(group.unclear)}`).sort();
  assert.deepEqual(shape([...films].reverse()), shape(films));
});

test("finding 12: opposite states of two proven separate shows do not cancel each other", async () => {
  wipe();
  await storeEpisode("Scrubs", 1, { tmdb: "1", tvdb: "11" });
  await storeEpisode("Scrubs", 1, { tmdb: "2", tvdb: "22" }, "unwatched");
  const plan = planner.buildForceSyncPlan({ itemsByServer: { plex: [episode("Scrubs", 1, "plex", { tmdb: "2", tvdb: "22" })] }, scannedServers: ["plex"], historyRows: await repo.getCachedHistory() });
  assert.deepEqual(plan.actions.map((action) => `${action.kind} ${action.media.ids.tmdb}`).sort(), ["mark_played 1", "mark_unplayed 2"]);
});

test("finding 13: the check before sending falls back to history for any title", async () => {
  wipe();
  await store("Arrival", { tmdb: "5" }, "unwatched", { playstate: false });
  const libraries = { plex: [{ id: "p", title: "Arrival", tmdb: "5", played: true }] };
  const writes = fakeServers(libraries);
  const { record } = await makePlan(libraries);
  const result = await executeForceSyncPlan(record.id, { plex: CONFIG.plex });
  assert.notEqual(result.code, "plan_stale", JSON.stringify(result));
  assert.deepEqual(writes, ["plex p unplayed"]);
});

test("finding 14: many identical items without ids are grouped quickly", () => {
  const copies = Array.from({ length: 400 }, (_, at) => item("Copy", "emby", {}, { nativeItemId: String(at) }));
  const started = performance.now();
  assert.equal(planner.groupWatchedItems(copies).length, 1);
  const took = performance.now() - started;
  assert.ok(took < 1500, `400 copies took ${Math.round(took)} ms`);
});

test("finding 15: the preview returns counts and a paged list of what it left out", async () => {
  wipe();
  await store("Moana", { tmdb: "1" });
  await store("Moana", { tmdb: "2" });
  const { record } = await makePlan({ jellyfin: [{ id: "j", title: "Moana", played: true }] });
  let cookieName = "";
  auth.setSessionCookie({ cookie: (name) => { cookieName = name; } }, "probe");
  const headers = { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin" };
  const req = {
    method: "GET", path: `/api/force-sync/plan/${record.id}`, query: { skippedPageSize: "1" }, headers,
    cookies: { [cookieName]: auth.signSession(AUTH.username, { role: "admin" }) }, protocol: "http", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" },
    get(name) { return headers[String(name).toLowerCase()]; },
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, setHeader() { return this; }, cookie() { return this; }, send(value) { this.body = value ? JSON.parse(value) : null; return this; }, end() { return this; } };
  await handleForceSyncPlan(req, res);
  assert.equal(res.statusCode, 200);
  const { skipped, plan } = res.body;
  assert.ok(skipped, "the response has no list of left-out items");
  assert.deepEqual([skipped.pageSize, skipped.items.length], [1, 1]);
  assert.equal(skipped.total, plan.summary.withheldCount);
  assert.equal(skipped.items[0].code, "unclear_server_item");
  assert.deepEqual([skipped.items[0].title, skipped.items[0].side], ["Moana", "jellyfin"]);
  assert.deepEqual(skipped.items[0].confusedWith.map((other) => other.ids.tmdb).sort(), ["1", "2"]);
});

test("item 203: a retry for an episode never takes another show's row", async () => {
  wipe();
  await storeEpisode("Other Show", 1, { tmdb: "7" });
  assert.equal(restoreHistoryRowForIssue({ mediaType: "episode", title: "My Show - S01E01", season: 1, episode: 1 }), null);
});

test("rule 8: two spellings of one name on one side stay two titles", async () => {
  const { resolveTitles } = await import("../server/src/utils/titleResolver.js");
  const film = (title, source, ids = {}) => ({ type: "movie", title, source, ...ids });
  const together = (servers) => resolveTitles({ servers }).titles.map((title) => title.servers.map((entry) => `${entry.source} ${entry.title}`).sort()).sort();

  assert.deepEqual(together([film("けいおん!", "emby"), film("けいおん!!", "emby"), film("けいおん!", "jellyfin")]),
    [["emby けいおん!!"], ["emby けいおん!", "jellyfin けいおん!"]]);
  assert.deepEqual(together([film("けいおん!", "emby", { tmdb: "1" }), film("けいおん!!", "emby"), film("けいおん!!", "plex")]),
    [["emby けいおん!"], ["emby けいおん!!", "plex けいおん!!"]]);
  // A third spelling could be either of them.
  const third = resolveTitles({ servers: [film("けいおん!", "emby"), film("けいおん!!", "emby"), film("けいおん", "plex")] });
  assert.deepEqual(third.unclear.map((entry) => [entry.item.title, entry.candidates.length]), [["けいおん", 2]]);
  // As for English titles: one spelling per side is one title.
  assert.equal(together([film("けいおん!", "emby"), film("けいおん", "jellyfin")]).length, 1);
  assert.equal(together([film("Mr. Example", "emby"), film("Mr Example", "emby")]).length, 1);
});

// Faults found by the second review, of the rework.

test("rework 1: a server link in a chain of names blocks every end it can reach", async () => {
  wipe();
  await store("Alpha", { tmdb: "1" });
  await store("Gamma", { tmdb: "2" });
  await store("Beta", { tvdb: "1" });
  await store("Gamma", { tvdb: "1" });
  const { logs } = await initialSync("server_source_of_truth", [["Alpha", { imdb: "tt1" }], ["Beta", { imdb: "tt1" }]]);
  assert.equal(states()["Gamma - 2"], "watched", "the server's link can be Gamma, through Plekt's own link");
  assert.equal(states()["Alpha - 1"], "watched");
  assert.match(logs, /Held: "Gamma[^\n]*not marked unwatched/);

  // The same for an entry without ids that is only named like a link.
  const { resolveTitles } = await import("../server/src/utils/titleResolver.js");
  const film = (title, ids = {}) => ({ type: "movie", title, source: "emby", ...ids });
  const bare = film("Beta");
  const plekt = [film("Alpha", { tmdb: "1" }), film("Gamma", { tmdb: "2" }), film("Beta", { tvdb: "1" }), film("Gamma", { tvdb: "1" })];
  const resolution = resolveTitles({ servers: [film("Alpha", { imdb: "tt1" }), film("Beta", { imdb: "tt1" }), bare], plekt });
  assert.deepEqual(resolution.of(bare).candidates.flatMap((title) => title.plekt.map((row) => row.tmdb)).sort(), ["1", "2"]);
});

test("rework 2: a yearless entry does not join two years of one name", async () => {
  const { resolveTitles } = await import("../server/src/utils/titleResolver.js");
  const film = (ids, extra = {}) => ({ type: "movie", title: "Heat", source: "emby", ...ids, ...extra });
  const [old, recent, bridge] = [film({ tmdb: "1" }, { year: 1990 }), film({ tvdb: "3" }, { year: 2020 }), film({ imdb: "tt2" })];
  for (const servers of [[old, recent, bridge], [bridge, recent, old]]) {
    const resolution = resolveTitles({ servers });
    assert.deepEqual(resolution.titles.map((title) => title.servers.map((entry) => entry.year).join()).sort(), ["1990", "2020"]);
    assert.deepEqual([resolution.of(bridge).unclear, resolution.of(bridge).candidates.length], [true, 2]);
  }
  // A longer chain: the two years are not even next to each other.
  const links = [film({ imdb: "tt2" }), film({ tmdb: "7" }, { title: "Heat", year: 0 })];
  const chain = resolveTitles({ servers: [old, recent, ...links] });
  assert.ok(chain.titles.every((title) => new Set(title.servers.map((entry) => entry.year).filter(Boolean)).size < 2), "no title holds both years");
});

// One Emby series, as the scan reads it: [episode number, series ids].
const oneSeries = (list) => list.map(([number, ids]) => [`Scrubs - S01E0${number}`, ids, { type: "episode", season: 1, episode: number, seriesItemId: "series-1" }]);

test("rework 3: a series that reports two ids is held, not split into two shows", async () => {
  wipe();
  await storeEpisode("Scrubs", 2, { tmdb: "1" });
  const before = rows();
  const { logs } = await initialSync("server_source_of_truth", oneSeries([[1, { tmdb: "1" }], [2, { tmdb: "2" }]]));
  assert.deepEqual(rows(), before, "nothing is unwatched or imported");
  assert.equal(states()["Scrubs - S01E02 - 1"], "watched");
  assert.match(logs, /Held: /);
});

test("rework 3: a scan takes the series item's own ids when the episodes disagree", async () => {
  const lookups = [];
  const raw = (number, tmdb) => ({ Id: `e${number}`, Type: "Episode", SeriesName: "Scrubs", SeriesId: "series-1", ParentIndexNumber: 1, IndexNumber: number, SeriesProviderIds: { Tmdb: tmdb, Imdb: `tt${tmdb}` }, UserData: { Played: true, LastPlayedDate: PLAYED_AT } });
  const scan = (series) => planner.collectServerWatchedItems({ emby: CONFIG.emby }, { clients: {
    fetchEmbyWatchedItems: async () => [raw(1, "101"), raw(2, "102")],
    resolveSeriesIds: async (...args) => { lookups.push(args[1]); return series; },
  } });
  const ids = (result) => result.itemsByServer.emby.map((entry) => `${entry.tmdb} ${entry.imdb} ${entry.tvdb}`);
  assert.deepEqual(ids(await scan({ tmdb: "9" })), ["9 null null", "9 null null"]);
  assert.deepEqual(lookups, ["series-1"], "one lookup for the series");
  // Without an answer the ids stay, and the resolver holds the series.
  assert.deepEqual(ids(await scan(null)), ["101 tt101 null", "102 tt102 null"]);
});

const storePlaystate = (title, tmdb, state) => repo.upsertPlaystateForMedia({ title, type: "movie", source: "manual", ids: { tmdb }, isValid: true }, state, PLAYED_AT);

test("rework 4: titles Plekt knows only from a saved state are seen before an import", async () => {
  for (const mode of ["combine", "server_source_of_truth", "plekt_source_of_truth"]) {
    wipe();
    await storePlaystate("Heat", "1", "unwatched");
    await storePlaystate("Heat", "2", "unwatched");
    const { logs } = await initialSync(mode, [["Heat", {}]]);
    assert.deepEqual(rows(), [], `${mode}: either film could be the server's`);
    assert.match(logs, /Held: "Heat"/, mode);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sync_plans WHERE summary_json LIKE '%mark_%'").get().c, 0, `${mode}: nothing is planned`);
  }
  wipe();
  await storePlaystate("Heat", "1", "unwatched");
  await storePlaystate("Heat", "2", "unwatched");
  await importFrom([["Heat", {}]]);
  assert.deepEqual(rows(), []);

  // One film of the name is imported as before.
  wipe();
  await storePlaystate("Heat", "1", "unwatched");
  await initialSync("combine", [["Heat", {}]]);
  assert.equal(rows().length, 1);
});

test("rework 5: namesakes added to a server after the preview stop the write", async () => {
  wipe();
  await store("Heat", { tmdb: "1" }, "unwatched");
  const libraries = { emby: [{ id: "e", title: "Heat", tmdb: "1", played: true }, { id: "a", title: "Alien", played: true }, { id: "b", title: "Up", played: true }] };
  const writes = fakeServers(libraries);
  const { plan, record } = await makePlan(libraries);
  assert.deepEqual(plan.actions.map((action) => action.kind), ["mark_unplayed"]);
  // Two other films give way to two more of this name, so the count is the same.
  libraries.emby.splice(1, 2, { id: "n", title: "Heat", played: true }, { id: "o", title: "Heat", tmdb: "2", played: true });
  const result = await executeForceSyncPlan(record.id, { emby: CONFIG.emby });
  assert.deepEqual(writes, []);
  assert.equal(result.withheld?.[0]?.code, "identity_changed", JSON.stringify(result));
});

test("rework 6: a retry never takes a same-named title with other ids", async () => {
  const retry = (extra, ids) => restoreHistoryRowForIssue({ mediaType: "episode", title: "Scrubs - S01E01", season: 1, episode: 1, sourceIds: ids, ...extra });
  wipe();
  await storeEpisode("Scrubs", 1, { tmdb: "1" });
  assert.equal(retry({}, { tmdb: "2" }), null);
  assert.equal(retry({}, { tmdb: "1" })?.tmdb_id, "1");
  assert.equal(retry({}, {})?.tmdb_id, "1", "one show of the name needs no ids");
  await storeEpisode("Scrubs", 1, { tmdb: "2" });
  assert.equal(retry({}, { tmdb: "2" })?.tmdb_id, "2");
  assert.equal(retry({}, {}), null, "either show could be meant");

  wipe();
  await store("Heat", { tmdb: "1" });
  const film = (ids) => restoreHistoryRowForIssue({ mediaType: "movie", title: "Heat", sourceIds: ids });
  assert.equal(film({ tmdb: "2" }), null);
  assert.equal(film({ tmdb: "1" })?.tmdb_id, "1");
});

test("rework 7: opposite rows of one moment write nothing, in either order", () => {
  const row = (id, action) => ({ id, title: "Heat", media_type: "movie", tmdb_id: "1", media_key: repo.mediaKeyFor({ title: "Heat", type: "movie", ids: { tmdb: "1" } }), watched_at: PLAYED_AT, sync_action: action });
  const outcome = (historyRows) => {
    const plan = planner.buildForceSyncPlan({ itemsByServer: { plex: [item("Heat", "plex", { tmdb: "1" })] }, scannedServers: ["plex", "emby"], historyRows });
    return { actions: plan.actions.map((action) => `${action.kind} ${action.target}`), codes: plan.skipped.map((entry) => entry.code) };
  };
  const rows = [row("a", "watched"), row("b", "unwatched")];
  assert.deepEqual(outcome(rows), { actions: [], codes: ["state_unknown"] });
  assert.deepEqual(outcome([...rows].reverse()), outcome(rows));
  // Rows that agree are one answer.
  assert.deepEqual(outcome([row("a", "watched"), row("b", "watched")]).actions, ["mark_played emby"]);
});

test("rework 7: a saved state settles such a tie, and history alone does not", async () => {
  wipe();
  await store("Heat", { tmdb: "1" }, "watched", { playstate: false });
  await store("Heat", { tmdb: "1" }, "unwatched", { playstate: false });
  db.prepare("UPDATE watch_history SET watched_at = ?").run(PLAYED_AT);
  const key = db.prepare("SELECT media_key FROM watch_history").get().media_key;
  const media = { title: "Heat", type: "movie", ids: { tmdb: "1" } };
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(plannedItemStateSync(media, key)?.state, "unclear");
});

test("rework 8: a title a server already holds is not marked again for its punctuation", async () => {
  const plan = async (stored, onServer) => {
    wipe();
    for (const [title, state] of stored) await store(title, {}, state);
    return planner.buildForceSyncPlan({ itemsByServer: { emby: [item(onServer, "emby")] }, scannedServers: ["emby", "jellyfin"], historyRows: await repo.getCachedHistory(), getCanonicalPlaystate: plannedItemStateSync });
  };
  const actions = (result) => result.actions.map((action) => `${action.kind} ${action.target} ${action.media.title}`).sort();
  for (const [stored, onServer] of [["Amélie!", "Amélie"], ["Amélie", "Amélie!"], ["東京物語!", "東京物語"], ["Am!élie", "Amélie"]]) {
    const result = await plan([[stored, "watched"]], onServer);
    assert.deepEqual(actions(result), [`mark_played jellyfin ${stored}`], stored);
    assert.ok(!result.skipped.some((entry) => entry.code === "server_only"), stored);
  }
  // An unwatch needs the exact stored title.
  assert.deepEqual(actions(await plan([["Amélie!", "unwatched"]], "Amélie")), []);
  assert.deepEqual(actions(await plan([["Amélie", "unwatched"]], "Amélie")), ["mark_unplayed emby Amélie"]);
  // Watched under one spelling and unwatched under the other is not decided.
  const both = await plan([["Amélie!", "watched"], ["Amélie", "unwatched"]], "Amélie");
  assert.deepEqual(actions(both).filter((line) => line.includes(" emby ")), []);
  assert.ok(both.skipped.some((entry) => entry.code === "opposing_states"));
});

test("rework 9: rows under one legacy key are read once for all its titles", async () => {
  wipe();
  const key = "movie:none:none:title:-";
  const insert = db.prepare("INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, media_key, sync_action) VALUES (?, ?, ?, 'movie', ?, ?, ?)");
  const title = (at) => `映画${at}`;
  db.exec("BEGIN");
  for (let at = 0; at < 3000; at += 1) insert.run(`legacy-${at}`, title(at), title(at), PLAYED_AT, key, "watched");
  db.exec("COMMIT");
  const started = performance.now();
  for (let at = 0; at < 300; at += 1) {
    assert.equal(plannedItemStateSync({ title: title(at), type: "movie", ids: {} }, key)?.state, "watched");
    await null;
  }
  const took = performance.now() - started;
  assert.ok(took < 1500, `300 lookups took ${Math.round(took)} ms`);
  // A change is seen at once.
  insert.run("legacy-late", title(0), title(0), "2026-12-05T00:00:00.000Z", key, "unwatched");
  assert.equal(plannedItemStateSync({ title: title(0), type: "movie", ids: {} }, key)?.state, "unwatched");
});

test("the preview counts a title known only from a saved state before pairing by name", async () => {
  const { withSavedStateTitles } = await import("../server/src/utils/plannedItemState.js");
  const preview = async (libraries) => {
    const historyRows = await repo.getCachedHistory();
    const plan = planner.buildForceSyncPlan({ itemsByServer: scanned(libraries), scannedServers: Object.keys(libraries), historyRows, identityRows: withSavedStateTitles(historyRows), config: CONFIG, getCanonicalPlaystate: plannedItemStateSync });
    const record = createSyncPlanRecord(plan);
    assert.equal(confirmSyncPlan(record.id).ok, true);
    return { plan, record };
  };
  wipe();
  await store("Heat", { tmdb: "1" }, "unwatched");
  await storePlaystate("Heat", "2", "watched");
  const namesakes = await preview({ emby: [{ id: "e", title: "Heat", played: true }] });
  assert.deepEqual(namesakes.plan.actions, [], "the server's entry may be the film Plekt knows as watched");
  assert.equal(namesakes.plan.skipped.find((entry) => entry.code === "unclear_server_item")?.title, "Heat");

  // A saved state of another name changes nothing, before or at sending.
  wipe();
  await store("Arrival", { tmdb: "5" }, "unwatched");
  await storePlaystate("Heat", "2", "watched");
  const libraries = { plex: [{ id: "p", title: "Arrival", tmdb: "5", played: true }] };
  const writes = fakeServers(libraries);
  const { record } = await preview(libraries);
  await executeForceSyncPlan(record.id, { plex: CONFIG.plex });
  assert.deepEqual(writes, ["plex p unplayed"]);
});

test("Combine logs a same-named title the server has no item for by id", async () => {
  wipe();
  await store("Heat", { tmdb: "1" });
  await store("Heat", { tmdb: "2" });
  await store("Arrival", { tmdb: "5" });
  const logs = [];
  const result = await executeServerInitialSync({ connectionId: "emby-1", mode: "combine", confirmed: true }, {
    config: CONNECTED,
    logger: (line) => logs.push(line),
    deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "emby-1": [] } }),
      withLibrarySeriesIds: async (list) => list,
      loadTrackerWatchedDateIndex: async () => null,
      createWatchHistoryBackup: async () => ({ name: "test" }),
      verifyWatchBackup: () => null,
      // The server has only the first Heat, and no Arrival.
      syncCanonicalPlaystate: async (media) => (media.ids.tmdb === "1"
        ? { status: "success", targetStates: [], results: [{ status: "fulfilled", value: { status: "fulfilled" } }] }
        : { status: "skipped", targetStates: [], results: [{ status: "fulfilled", value: { status: "not_found" } }] }),
      syncMediaProgress: async () => ({ status: "success", targetStates: [] }),
    },
  });
  const lines = logs.filter((line) => line.startsWith("Held: "));
  assert.deepEqual(lines.length, 1, logs.join("\n"));
  assert.match(lines[0], /"Heat" \(TMDB 2\) was not sent to Emby/);
  assert.equal(result.held, 1);
});

test("only a server that is about to be written to is read again before sending", async () => {
  wipe();
  await store("Arrival", { tmdb: "5" });
  await store("Heat", { tmdb: "1" });
  const libraries = { emby: [{ id: "a", title: "Arrival", tmdb: "5" }, { id: "h", title: "Heat", tmdb: "1", played: true }], jellyfin: [{ id: "j", title: "Arrival", tmdb: "5", played: true }, { id: "k", title: "Heat", tmdb: "1", played: true }] };
  const writes = fakeServers(libraries);
  const reads = [];
  const server = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    // The full watched scan, not the count of watched items.
    if (url.searchParams.get("Limit") === "500") reads.push(url.hostname.split(".")[0]);
    return server(input, init);
  };
  const config = { emby: CONFIG.emby, jellyfin: CONFIG.jellyfin };
  const { plan, record } = await makePlan(libraries);
  assert.deepEqual(plan.actions.map((action) => `${action.kind} ${action.target}`), ["mark_played emby"]);
  const result = await executeForceSyncPlan(record.id, config);
  assert.deepEqual(writes, ["emby a played"], JSON.stringify(result));
  assert.deepEqual([...new Set(reads)], ["emby"]);
});

test("recheck: a retry never takes a row with a conflicting id, whatever else agrees", async () => {
  wipe();
  await store("Heat", { tmdb: "1", imdb: "tt1" });
  assert.equal(restoreHistoryRowForIssue({ mediaType: "movie", title: "Heat", sourceIds: { tmdb: "1", imdb: "tt999" } }), null);
  wipe();
  await storeEpisode("Scrubs", 1, { tmdb: "2", imdb: "tt1" });
  assert.equal(restoreHistoryRowForIssue({ mediaType: "episode", title: "Scrubs - S01E01", season: 1, episode: 1, sourceIds: { tmdb: "2", imdb: "tt999" } }), null);
});
