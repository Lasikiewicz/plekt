// Bug 195: titles whose letters are not ASCII were compared after dropping
// those letters, so different films matched on servers and in Force Sync.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-non-latin-titles-");
process.env.API_KEY = "non-latin-titles-test-key-1234567890";

const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const plex = await import("../server/src/utils/plexClient.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const { findSiloItem } = await import("../server/src/utils/siloSyncClient.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const { resolveWithPlekt } = await import("../server/src/utils/plannedItemState.js");
// Is this Plekt row's title on the servers: "match", "unclear" or ""?
const onServers = (servers, row) => {
  const resolution = resolveWithPlekt({ servers, plekt: [row] });
  const { title, unclear } = resolution.of(row);
  if (unclear) return "unclear";
  return title.servers.length ? "match" : resolution.blockers(title).length ? "unclear" : "";
};
const { forceSyncLibraryState, mergeLibraryItems } = await import("../server/src/utils/libraryForceSync.js");
const sameLibraryItem = (left, right) => mergeLibraryItems([left, right]).length === 1;
const { collectMediaForceSyncItems, normalizeMediaForceSyncRequest } = await import("../server/src/utils/mediaForceSync.js");
const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const { restoreLookupKey } = await import("../server/src/utils/restoreLookupCache.js");
const { canonicalCompoundEpisodeMedia, findCompoundEpisodesFromSeason } = await import("../server/src/utils/compoundEpisode.js");
const { normalizeRepairShowTitle } = await import("../server/src/utils/historySeriesIdentity.js");
const { selectTvdbSeriesMatch } = await import("../server/src/utils/tvdbGateway.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

test.after(() => db.close());

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOKYO = "東京物語";
const TOKYO_SPECIAL = "東京物語 特別版";
const SAMURAI = "七人の侍";
const SPELLINGS = [["ガンダム", "ガンダム".normalize("NFD")], ["ガンダム", "ｶﾞﾝﾀﾞﾑ"], ["Ｐｏｋｅｍｏｎ", "Pokemon"], ["Amélie".normalize("NFD"), "Amélie"]];

function withFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
  resetOutboundGovernor();
}

// --- Server searches -------------------------------------------------------
// Each fake server answers a title search with its whole library, as a fuzzy search can.
function fakePlex(library, writes) {
  return async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/:/scrobble") { writes.push(url.searchParams.get("key")); return json({}); }
    const items = library.map((item) => ({ ratingKey: item.id, type: item.type || "movie", title: item.title, year: item.year, Guid: item.tmdb ? [{ id: `tmdb://${item.tmdb}` }] : [] }));
    if (url.pathname === "/search") return json({ MediaContainer: { Metadata: items } });
    const key = url.pathname.match(/^\/library\/metadata\/([^/]+)$/)?.[1];
    return json({ MediaContainer: { Metadata: key ? items.filter((item) => item.ratingKey === key) : [] } });
  };
}
function fakeEmbyLike(library, writes) {
  return async (input) => {
    const url = new URL(String(input));
    const played = url.pathname.match(/PlayedItems\/([^/]+)$/)?.[1];
    if (played) { writes.push(played); return json({ Played: true }); }
    if (!url.searchParams.get("SearchTerm")) return json({ Items: [] });
    return json({ Items: library.map((item) => ({ Id: item.id, Name: item.title, Type: "Movie", ProductionYear: item.year, ProviderIds: item.tmdb ? { Tmdb: item.tmdb } : {}, UserData: {} })) });
  };
}
const SERVERS = [
  ["Plex", plex.__resetPlexIdentityCache, fakePlex, (media) => plex.markPlexPlayed({ baseUrl: "http://127.0.0.1:32400", token: "token" }, media)],
  ["Emby", emby.__resetEmbySeriesCache, fakeEmbyLike, (media) => emby.markEmbyPlayed({ baseUrl: "http://127.0.0.1:8097", apiKey: "key", userId: "user" }, media)],
  ["Jellyfin", jellyfin.__resetJellyfinSeriesCache, fakeEmbyLike, (media) => jellyfin.markJellyfinPlayed({ baseUrl: "http://127.0.0.1:8096", apiKey: "key", userId: "user" }, media)],
];

for (const [name, reset, server, mark] of SERVERS) {
  test(`${name}: a title search marks only the film with the same letters`, async (t) => {
    const writes = [];
    let library = [];
    withFetch(t, (input) => server(library, writes)(input));
    const marked = async (title, items, media = {}) => {
      reset();
      library = items;
      writes.length = 0;
      await mark({ type: "movie", title, ids: {}, ...media });
      return [...writes];
    };
    for (const other of [TOKYO_SPECIAL, SAMURAI, "???", "Tokyo Story"]) {
      assert.deepEqual(await marked(TOKYO, [{ id: "1", title: other }]), [], other);
      assert.deepEqual(await marked(TOKYO, [{ id: "1", title: other }], { ids: { tmdb: "18148" } }), [], `${other}, with ids the server does not know`);
    }
    assert.deepEqual(await marked(TOKYO, [{ id: "1", title: SAMURAI }, { id: "2", title: TOKYO }, { id: "3", title: TOKYO_SPECIAL }]), ["2"]);
    assert.deepEqual(await marked(`${TOKYO} (1953)`, [{ id: "1", title: TOKYO, year: 1953 }]), ["1"]);
    assert.deepEqual(await marked(`${TOKYO} (1953)`, [{ id: "1", title: TOKYO, year: 2001 }]), []);
    assert.deepEqual(await marked(TOKYO, [{ id: "1", title: TOKYO, tmdb: "1" }, { id: "2", title: TOKYO, tmdb: "2" }]), [], "two films of one name are refused");
    for (const [left, right] of SPELLINGS) assert.deepEqual(await marked(left, [{ id: "1", title: right }]), ["1"], `${left} / ${right}`);
    for (const other of ["Bảo", "Bèo"]) assert.deepEqual(await marked("Bão", [{ id: "1", title: other }]), [], other);
    assert.deepEqual(await marked("Moana", [{ id: "1", title: "MOANA!" }]), ["1"], "ASCII titles are unchanged");
    assert.deepEqual(await marked("!!!", [{ id: "1", title: "???" }]), []);
  });

  test(`${name}: one film's answer is not reused for another`, async (t) => {
    const writes = [];
    let library = [{ id: "1", title: TOKYO }, { id: "2", title: SAMURAI }];
    withFetch(t, (input) => server(library, writes)(input));
    reset();
    for (const title of [TOKYO, SAMURAI, TOKYO]) await mark({ type: "movie", title, ids: {} });
    library = [];
    await mark({ type: "movie", title: "羅生門", ids: {} });
    assert.deepEqual(writes, ["1", "2", "1"]);
  });
}

test("Plex: shows keep separate series lookups, and a restore keeps separate entries", async (t) => {
  const library = [{ id: "1", title: "銀魂", type: "show" }, { id: "2", title: "ワンピース", type: "show" }, { id: "3", title: "銀魂2", type: "show" }, { id: "4", title: "ワンピース2", type: "show" }];
  withFetch(t, fakePlex(library, []));
  plex.__resetPlexIdentityCache();
  for (const show of library) {
    const found = await plex.findPlexSeries({ baseUrl: "http://127.0.0.1:32400", token: "token" }, { type: "episode", title: `${show.title} - S01E01`, season: 1, episode: 1, ids: {} });
    assert.equal(found?.ratingKey, show.id, show.title);
  }
  const key = (title) => restoreLookupKey("emby", { baseUrl: "http://emby" }, { type: "movie", title, ids: {} });
  assert.equal(new Set([TOKYO, SAMURAI, "!!!", "???", "Bão", "Bảo"].map(key)).size, 6);
  assert.equal(key("Arrival"), "emby|http://emby|user|movie|arrival|x|s:x|e:x|identity:x|compound:x");
});

test("Silo: a title without ids is found by its full name, in one item only", async () => {
  let libraries = {};
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/libraries") || url.pathname.endsWith("/library")) return json({ items: Object.keys(libraries).map((id) => ({ id, type: "movie", name: id })), libraries: Object.keys(libraries).map((id) => ({ id, type: "movie", name: id })) });
    return json({ items: (libraries[url.searchParams.get("library_id")] || []).map((item) => ({ content_id: item.id, type: "movie", title: item.title, year: item.year, tmdb_id: item.tmdb })) });
  };
  const find = async (title, items, media = {}) => {
    libraries = Array.isArray(items) ? { a: items } : items;
    return (await findSiloItem({ baseUrl: "https://silo.test", apiKey: "key", profileId: "p" }, { type: "movie", title, ids: {}, ...media }, { fetchImpl }))?.contentId || "";
  };
  assert.equal(await find("Arrival", [{ id: "1", title: "ARRIVAL" }]), "1", "ASCII titles are unchanged");
  assert.equal(await find(TOKYO, [{ id: "1", title: TOKYO_SPECIAL }, { id: "2", title: SAMURAI }]), "");
  assert.equal(await find(TOKYO, [{ id: "1", title: SAMURAI }, { id: "2", title: TOKYO }]), "2");
  for (const [left, right] of SPELLINGS) assert.equal(await find(left, [{ id: "1", title: right }]), "1", `${left} / ${right}`);
  assert.equal(await find(TOKYO, [{ id: "1", title: TOKYO }, { id: "2", title: TOKYO }]), "", "two films of one name are refused");
  assert.equal(await find(TOKYO, { a: [{ id: "1", title: TOKYO }], b: [{ id: "2", title: TOKYO }] }), "", "also in two libraries");
  assert.equal(await find(TOKYO, { a: [{ id: "1", title: TOKYO }], b: [{ id: "1", title: TOKYO }] }), "1", "one item in two libraries is one item");
  assert.equal(await find(TOKYO, [{ id: "1", title: TOKYO, year: 1953 }, { id: "2", title: TOKYO, year: 2013 }], { year: 1953 }), "1");
  assert.equal(await find("!!!", [{ id: "1", title: "???" }]), "");
  // The same holds for a title in ASCII letters.
  const moana = (id, year, tmdb) => ({ id, title: "Moana", year, tmdb });
  assert.equal(await find("Moana", [moana("1", 2016), moana("2", 2026)]), "", "two films of one name are refused");
  assert.equal(await find("Moana", { a: [moana("1", 2016)], b: [moana("2", 2026)] }), "", "also in two libraries");
  assert.equal(await find("Moana", [moana("1", 2016), moana("2", 2026)], { year: 2026 }), "2", "a known year decides");
  assert.equal(await find("Moana", [moana("1", 2016), moana("2")], { year: 2016 }), "", "an unknown year does not");
  assert.equal(await find("Moana", [moana("1", 2016)], { year: 2017 }), "1", "a lone title is accepted as before");
  assert.equal(await find("Moana", { a: [moana("1", 2016, "277834")], b: [moana("2", 2016, "277834")] }), "1", "one film in two libraries is one film");
  assert.equal(await find("Moana", { a: [moana("1", 2016, "277834")], b: [moana("2", 2026, "1108427")] }), "");
});

// --- Grouping --------------------------------------------------------------
const film = (title, source, tmdb, extra = {}) => ({ type: "movie", title, source, targetKey: source, tmdb: tmdb || null, imdb: null, tvdb: null, timestamp: new Date("2026-12-01T20:00:00.000Z"), ...extra });
const episode = (show, source, tmdb) => film(`${show} - S01E01`, source, tmdb, { type: "episode", season: 1, episode: 1 });
const historyRow = (item, extra = {}) => ({
  id: `${item.title}|${item.tmdb || ""}|${extra.sync_action || ""}`, title: item.title, media_type: item.type, season: item.season ?? null, episode: item.episode ?? null, tmdb_id: item.tmdb,
  media_key: repo.mediaKeyFor({ title: item.title, type: item.type, season: item.season, episode: item.episode, ids: { tmdb: item.tmdb || undefined } }),
  sync_action: "watched", watched_at: "2026-12-01T20:00:00.000Z", ...extra,
});
const PAIRS = [
  ["films", film(TOKYO, "emby", "18148"), film(SAMURAI, "plex", "346")],
  ["shows at S01E01", episode("銀魂", "emby", "57041"), episode("ワンピース", "plex", "37854")],
  ["accented films", film("Bão", "emby", "1"), film("Bảo", "plex", "2")],
  ["films without ids", film(TOKYO, "emby"), film(SAMURAI, "plex")],
  ["shows without ids", episode("銀魂", "emby"), episode("ワンピース", "plex")],
  ["punctuation-only films", film("!!!", "emby"), film("???", "plex")],
];
const actionsOf = (plan) => plan.actions.map((action) => `${action.kind} ${action.media.title} on ${action.target}`).sort();

for (const [name, left, right] of PAIRS) {
  test(`Force Sync keeps different ${name} apart and plans each on its own`, () => {
    const groups = planner.groupWatchedItems([left, right]);
    assert.deepEqual(groups.map((group) => [group.title, ...group.watchedOn]), [[left.title, "emby"], [right.title, "plex"]]);
    assert.equal(onServers([left], right), "");
    const plan = (historyRows, options = {}) => planner.buildForceSyncPlan({ itemsByServer: { emby: [left], plex: [right] }, scannedServers: ["plex", "emby"], historyRows, ...options });
    assert.deepEqual(actionsOf(plan([historyRow(left), historyRow(right)])), [`mark_played ${left.title} on plex`, `mark_played ${right.title} on emby`].sort());
    // Only the first title is in Plekt, so nothing may be written for the other one.
    const one = plan([historyRow(left)]);
    assert.deepEqual(actionsOf(one), [`mark_played ${left.title} on plex`]);
    assert.equal(one.actions[0].mediaKey, historyRow(left).media_key, "the plan carries the stored key");
    assert.deepEqual(one.skipped.map((entry) => entry.title), [right.title]);
    // The first title was unwatched in Plekt; the other one stays watched.
    assert.deepEqual(actionsOf(plan([historyRow(left, { sync_action: "unwatched" }), historyRow(right)])), [`mark_unplayed ${left.title} on emby`, `mark_played ${right.title} on emby`].sort());
    // A state saved for the other title under a shared key does not decide this one.
    const state = (media) => ({ title: right.title, state: "unwatched", updated_at: 1, ...(media.ids?.tmdb ? { title: media.title, state: "watched" } : {}) });
    assert.deepEqual(actionsOf(plan([historyRow(left)], { getCanonicalPlaystate: state })), [`mark_played ${left.title} on plex`]);
  });
}

test("one title on two servers is still one item, in any spelling", () => {
  for (const [left, right] of [...SPELLINGS, [TOKYO, TOKYO], ["Arrival", "ARRIVAL!"], ["$", "$"]]) {
    assert.equal(planner.groupWatchedItems([film(left, "emby"), film(right, "plex")]).length, 1, `${left} / ${right}`);
    assert.equal(mergeLibraryItems([film(left, "emby"), film(right, "plex")]).length, 1, `${left} / ${right}`);
  }
  assert.equal(planner.groupWatchedItems([film("", "emby"), film("", "plex")]).length, 2, "a blank title is not evidence");
  assert.equal(planner.groupWatchedItems([film("", "emby", "5"), film(TOKYO, "plex", "5")]).length, 1, "shared ids still group");
});

test("Import Watched Status keeps different titles apart", () => {
  for (const [name, left, right] of PAIRS) {
    assert.equal(sameLibraryItem(left, right), false, name);
    assert.equal(mergeLibraryItems([left, right]).length, 2, name);
  }
});

// --- Initial sync and Import Watched Status end to end ---------------------
function wipe() {
  for (const table of ["watch_history", "playstate", "playback_progress", "deleted_watch_suppressions"]) db.prepare(`DELETE FROM ${table}`).run();
}
const CONFIG = { libraryMonitoring: true, connections: { "emby-1": { connectionId: "emby-1", provider: "emby", serverName: "Emby", serverId: "srv", baseUrl: "http://emby.test", apiKey: "key", userId: "user", libraryMonitoring: { serverId: "srv", selectedIds: ["3"], updatedAt: 1 } } } };
const store = async (item) => {
  const media = { title: item.title, type: item.type, season: item.season, episode: item.episode, source: "plex", ids: { tmdb: item.tmdb || undefined }, watched_at: "2026-12-01T20:00:00.000Z", isValid: true };
  const result = await repo.insertWatchRecord(repo.mediaToWatchRecord(media, "plex"));
  await result.assetPrefetch?.catch?.(() => null);
  await repo.upsertPlaystateForMedia(media, "watched", media.watched_at);
};

for (const [name, onServer, inPlekt] of PAIRS.slice(0, 3)) {
  test(`initial sync imports and sends each of two different ${name}`, async () => {
    wipe();
    await store(inPlekt);
    const pushed = [];
    const result = await executeServerInitialSync({ connectionId: "emby-1", mode: "combine", confirmed: true }, {
      config: CONFIG,
      deps: {
        collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "emby-1": [{ ...onServer, timestamp: "2026-12-02T15:00:00.000Z" }] } }),
        withLibrarySeriesIds: async (items) => items,
        loadTrackerWatchedDateIndex: async () => null,
        syncCanonicalPlaystate: async (media) => { pushed.push(media.title); return { status: "success", targetStates: [] }; },
        syncMediaProgress: async () => ({ status: "success", targetStates: [] }),
      },
    });
    assert.equal(result.importedToPlekt, 1);
    assert.deepEqual(pushed, [inPlekt.title]);
    assert.deepEqual(db.prepare("SELECT title FROM watch_history ORDER BY title").all().map((row) => row.title), [onServer.title, inPlekt.title].sort((a, b) => (a < b ? -1 : 1)));
  });
}

test("initial sync sends a film without ids when the server only has another one", async () => {
  wipe();
  await store(film(SAMURAI, "plex"));
  const plans = [];
  await assert.rejects(() => executeServerInitialSync({ connectionId: "emby-1", mode: "plekt_source_of_truth", confirmed: true }, {
    config: CONFIG,
    deps: {
      collectServerWatchedItems: async () => ({
        scopeErrors: [], scannedServers: ["emby"], scannedConnections: [{ targetKey: "emby-1", connectionId: "emby-1", provider: "emby" }],
        itemsByConnection: { "emby-1": [{ ...film(TOKYO, "emby"), targetKey: "emby-1", connectionId: "emby-1" }] },
      }),
      createSyncPlanRecord: (plan) => { plans.push(plan); return { id: "plan", summary: plan.summary }; },
      confirmSyncPlan: () => ({ ok: false, error: "stop before sending" }),
    },
  }), /stop before sending/);
  assert.deepEqual(actionsOf(plans[0]), [`mark_played ${SAMURAI} on emby`]);
});

test("Import Watched Status stores both films and both shows from two servers", async (t) => {
  wipe();
  const items = (films, shows) => [
    ...films.map(([id, title, tmdb]) => ({ Id: id, Name: title, Type: "Movie", ProviderIds: { Tmdb: tmdb } })),
    ...shows.map(([id, show, tmdb]) => ({ Id: id, Name: "第1話", Type: "Episode", SeriesName: show, SeriesId: `series-${tmdb}`, ParentIndexNumber: 1, IndexNumber: 1, ProviderIds: {}, SeriesProviderIds: { Tmdb: tmdb } })),
  ].map((item) => ({ ...item, UserData: { Played: true, LastPlayedDate: "2026-12-02T15:12:33.000Z", PlayCount: 1 } }));
  const library = {
    "emby.test": items([["1", TOKYO, "18148"]], [["3", "銀魂", "57041"]]),
    "jellyfin.test": items([["2", SAMURAI, "346"]], [["4", "ワンピース", "37854"]]),
  };
  withFetch(t, async (input) => {
    const url = new URL(String(input));
    const all = library[url.hostname];
    if (!all) return json({}, 404);
    const series = url.href.match(/series-(\d+)/)?.[1];
    if (series) return json({ Id: `series-${series}`, Type: "Series", ProviderIds: { Tmdb: series } });
    const types = String(url.searchParams.get("IncludeItemTypes") || "Movie,Episode").split(",");
    const found = all.filter((item) => types.includes(item.Type));
    const start = Number(url.searchParams.get("StartIndex") || 0);
    return json({ Items: found.slice(start), TotalRecordCount: found.length });
  });
  const connection = (provider) => ({ baseUrl: `http://${provider}.test`, apiKey: "key", userId: "user" });
  const config = { emby: connection("emby"), jellyfin: connection("jellyfin") };
  const result = await forceSyncLibraryState({ mode: "pull" }, { config });
  assert.equal(result.errors, 0, JSON.stringify(result.results));
  const rows = db.prepare("SELECT title, tmdb_id FROM watch_history ORDER BY tmdb_id").all().map((row) => `${row.title} ${row.tmdb_id}`);
  assert.deepEqual(rows.sort(), [`${TOKYO} 18148`, `${SAMURAI} 346`, "ワンピース - S01E01 37854", "銀魂 - S01E01 57041"].sort());
});

test("the detail-page pull takes only the requested film", async (t) => {
  const played = (id, title) => ({ Id: id, Name: title, Type: "Movie", ProviderIds: {}, UserData: { Played: true, LastPlayedDate: "2026-12-02T15:12:33.000Z" } });
  withFetch(t, async () => json({ Items: [played("1", TOKYO), played("2", SAMURAI), played("3", TOKYO_SPECIAL)], TotalRecordCount: 3 }));
  const config = { emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "user" } };
  const { items } = await collectMediaForceSyncItems(config, normalizeMediaForceSyncRequest({ mode: "pull", type: "movie", title: TOKYO, source: "emby" }));
  assert.deepEqual(items.map((item) => item.title), [TOKYO]);
});

// --- Lookups that choose an episode or an id -------------------------------
test("episode parts pair only under the same name, and shows that were never paired stay so", () => {
  const season = (first, second) => findCompoundEpisodesFromSeason([{ episode_number: 4, name: first }, { episode_number: 5, name: second }], { season: 1, showKey: "show" }).length;
  assert.equal(season("決戦 (1)", "別れ (2)"), 0);
  assert.equal(season("決戦 (1)", "決戦 (2)"), 1);
  assert.equal(season("Finale (1)", "Finale (2)"), 1);
  const media = { type: "episode", title: "銀魂 - S01E05", episodeTitle: "決戦 (2)", season: 1, episode: 5, ids: {} };
  assert.equal(canonicalCompoundEpisodeMedia(media).episode, 5);
});

test("show names that differ only by their letters do not lend each other ids", () => {
  assert.notEqual(normalizeRepairShowTitle("Bão"), normalizeRepairShowTitle("Bảo"));
  assert.notEqual(normalizeRepairShowTitle("銀魂 2"), normalizeRepairShowTitle("ワンピース 2"));
  assert.equal(normalizeRepairShowTitle("銀魂"), "", "stays skipped while these rows share stored keys");
  assert.equal(normalizeRepairShowTitle("Scrubs (2026)"), "scrubs");
  const results = [{ tvdb_id: "1", name: "Bảo" }, { tvdb_id: "2", name: "Bão" }];
  assert.equal(selectTvdbSeriesMatch(results.slice(0, 1), "Bão"), null);
  assert.equal(selectTvdbSeriesMatch(results.slice(1), "Bão")?.tvdb_id, "2");
  // Refused before, so still refused: a stricter name check must not resolve an ambiguity.
  assert.equal(selectTvdbSeriesMatch(results, "Bão"), null);
  assert.equal(selectTvdbSeriesMatch([{ tvdb_id: "1", name: "FBI" }, { tvdb_id: "2", name: "FBI 特搜班" }], "FBI"), null);
});
