// A show in two Plex libraries: every reader has to see the episodes of both copies.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-two-plex-libraries-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db, toJson } = await import("../server/src/db.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
// The hosts here do not exist, and asking the real DNS for them can take seconds.
__setOutboundDnsLookupForTest(async () => [{ address: "192.0.2.10", family: 4 }]);
test.after(() => __setOutboundDnsLookupForTest(null));
const { __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { resetOutboundGovernor, configureOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const { clearUpNextLibraryLookupCache, createUpNextLibraryEpisodeLookup, providerSeriesEpisodes } = await import("../server/src/utils/upNextLibraryLookup.js");
const { resolveOrderUpNextItem } = await import("../server/src/utils/episodeOrderUpNext.js");
const { resolveEpisodeOrderTargets, resolveSourceOrderEpisode } = await import("../server/src/utils/episodeOrderTargets.js");
const { markPlexPlayed, markPlexUnplayed } = await import("../server/src/utils/plexClient.js");
const { markEmbyPlayed } = await import("../server/src/utils/embyClient.js");
const { fetchPlexSeriesCopies } = await import("../server/src/utils/plexSeriesCopies.js");
const { resolveOrderWatch } = await import("../server/src/utils/episodeOrderWatch.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { getUserContext, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { REWATCH_BASELINE_READERS } = await import("../server/src/utils/rewatchBaseline.js");
const { collectMediaForceSyncItems, normalizeMediaForceSyncRequest } = await import("../server/src/utils/mediaForceSync.js");
const { applyWatchedStateToNewItem, queueNewContainer } = await import("../server/src/routes/newItemSync.js");
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");

const PLEX = { baseUrl: "http://two-plex.test:32400", token: "t" };
const IDS = { imdb: "tt0149460", tmdb: "615", tvdb: "73871" };
const Guid = Object.entries(IDS).map(([kind, id]) => ({ id: `${kind}://${id}` }));
const show = (ratingKey, librarySectionID) => ({ ratingKey, type: "show", title: "Futurama", year: 1999, librarySectionID, guid: "plex://show/f", Guid });
const leaf = (ratingKey, index, viewCount, extra = {}) => ({
  ratingKey, type: "episode", grandparentTitle: "Futurama", title: `Part ${index}`, parentIndex: 1, index,
  // Plex leaves viewCount out for an episode that was never played.
  ...(viewCount ? { viewCount, lastViewedAt: 1_700_000_000 + index } : {}), Guid: [{ id: `tvdb://90${index}` }], ...extra,
});

// Futurama's DVD order here swaps its first two episodes: aired 1 (TVDB 901) is DVD 2, and aired 2 (902) is DVD 1.
const catalogue = { tvdbId: 73871, fetchedAt: Date.now() + 3_600_000, orders: {
  official: [1, 2, 3].map((n) => ({ id: Number(`90${n}`), seriesId: 73871, season: 1, episode: n, name: `Part ${n}`, runtime: 22 })),
  dvd: [1, 2, 3].map((n) => ({ id: Number(`90${n}`), seriesId: 73871, season: 1, episode: { 1: 2, 2: 1, 3: 3 }[n], name: `Part ${n}`, runtime: 22 })),
} };
const orderIdentity = (n) => ({ tvdbId: IDS.tvdb, dvdId: Number(`90${n}`), airedId: Number(`90${n}`), order: "dvd" });
const dvdLeaf = (ratingKey, n, viewCount = 0) => leaf(ratingKey, { 1: 2, 2: 1, 3: 3 }[n], viewCount, { Guid: [{ id: `tvdb://90${n}` }] });
const airedMedia = (n, extra = {}) => ({ type: "episode", source: "manual", title: `Futurama - S01E0${n}`, show_title: "Futurama", season: 1, episode: n,
  ids: IDS, watchProvenance: { episode_order: orderIdentity(n) }, ...extra });

function useDvdOrder(t) {
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache(id,tvdb_id,title,details,updated_at_ms) VALUES(?,?,?,?,?)")
    .run("order_catalogue_v4_73871", "73871", "Futurama", toJson(catalogue), catalogue.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource(IDS.tvdb, "tvdb", { rowNumbering: "tvdb" });
  t.after(() => db.prepare("DELETE FROM settings WHERE id = ?").run("episode-order:v1:73871"));
}

async function watched(t, episodes, { dvd = false } = {}) {
  for (const table of ["watch_history", "playstate", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  t.after(() => db.prepare("DELETE FROM watch_history").run());
  for (const episode of episodes) {
    await insertWatchRecord({ title: `Futurama - S01E0${episode}`, show_title: "Futurama", media_type: "episode", source: "manual", season: 1, episode,
      tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb, imdb_id: IDS.imdb, watched_at: "2026-01-02T10:00:00.000Z", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: success",
      ...(dvd ? { watch_provenance: { episode_order: orderIdentity(episode) } } : {}) });
  }
}

// `libraries` is { show: [leaves] }; a value of null is a copy that cannot be read. With `search`, Plex finds the show
// only by its title, without IDs, and the details of the copies in `noDetails` cannot be read.
function plex(t, libraries, { movies = [], search = false, noDetails = new Set(), showOf = () => ({}), unlisted = "" } = {}) {
  const sections = { hd: "1", uhd: "2" };
  // Read at each request, because a test can add a library halfway.
  const shows = () => Object.keys(libraries).map((key) => ({ ...show(key, sections[key]), ...showOf(key) }));
  const itemOf = (key) => [...shows(), ...movies, ...Object.values(libraries).flatMap((list) => list || [])].find((item) => item.ratingKey === key);
  const scrobbled = [];
  const unscrobbled = [];
  const reads = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetOutboundGovernor(); });
  resetOutboundGovernor();
  configureOutboundGovernor("fast");
  __resetPlexIdentityCache();
  clearUpNextLibraryLookupCache();
  globalThis.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const reply = (Metadata) => Response.json({ MediaContainer: { Metadata } });
    if (search && url.pathname === "/library/all") return reply([]);
    if (search && url.pathname === "/search") return reply(shows().filter((item) => item.ratingKey !== unlisted).map(({ Guid: _guids, guid: _guid, ...item }) => item));
    if (url.pathname === "/library/all") return reply(url.searchParams.get("type") === "2" ? shows() : movies);
    const [, key, leaves] = /^\/library\/metadata\/([^/]+)(\/allLeaves)?$/.exec(url.pathname) || [];
    if (leaves) {
      reads.push(key);
      return libraries[key] ? Response.json({ MediaContainer: { librarySectionID: sections[key], Metadata: libraries[key].map((item) => ({ ...item, grandparentRatingKey: key })) } }) : new Response("", { status: 404 });
    }
    if (noDetails.has(key)) return new Response("", { status: 500 });
    if (key) return itemOf(key) ? reply([itemOf(key)]) : new Response("", { status: 404 });
    if (url.pathname === "/:/scrobble") {
      scrobbled.push(url.searchParams.get("key"));
      itemOf(url.searchParams.get("key")).viewCount = 1;
      return new Response("");
    }
    if (url.pathname === "/:/unscrobble") { unscrobbled.push(url.searchParams.get("key")); return new Response(""); }
    return reply([]);
  };
  return { scrobbled, unscrobbled, reads };
}

const upNextShow = { title: "Futurama", tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb, imdb_id: IDS.imdb };

test("the Up Next library check finds an episode that is only in the second library", async (t) => {
  plex(t, { hd: [leaf("a1", 1, 1)], uhd: [leaf("b1", 1, 0), leaf("b2", 2, 0)] });
  const found = await createUpNextLibraryEpisodeLookup({ plex: PLEX })(upNextShow);
  assert.deepEqual(found.map((item) => [item.episode, item.provider_items.plex[0]]), [[1, "a1"], [1, "b1"], [2, "b2"]]);
});

test("an Up Next answer with an unread library is used but not kept, and a rail check refuses it", async (t) => {
  const libraries = { hd: [leaf("a1", 1, 1)], uhd: null };
  plex(t, libraries);
  const lookup = createUpNextLibraryEpisodeLookup({ plex: PLEX });
  assert.deepEqual((await lookup(upNextShow)).map((item) => item.episode), [1]);
  await assert.rejects(providerSeriesEpisodes("plex", { plex: PLEX }, { type: "episode", title: "Futurama", ids: IDS }), /allLeaves/);
  libraries.uhd = [leaf("b2", 2, 0)];
  assert.deepEqual((await lookup(upNextShow)).map((item) => item.episode), [1, 2]);
});

test("a show in an alternate order is matched in each library on its own", async (t) => {
  useDvdOrder(t);
  plex(t, { hd: [leaf("a1", 1, 1)], uhd: [leaf("b1", 1, 0), leaf("b2", 2, 0)] });

  const next = (episode) => resolveOrderUpNextItem("plex", PLEX, { media_type: "episode", show_title: "Futurama", show_tvdb_id: "73871", season: 1, episode });
  assert.equal((await next(1)).providerItemId, "a1", "in both libraries: not taken for a wrong file");
  assert.equal((await next(2)).providerItemId, "b2");

  const source = (media) => resolveSourceOrderEpisode({ config: { plex: PLEX }, catalogue, order: "dvd", media: { source: "plex", type: "episode", title: "Futurama", show_tvdb_id: "73871", season: 1, ...media } });
  assert.equal((await source({ episode: 2, itemId: "b2" })).id, 902);
  assert.equal((await source({ episode: 1 })).id, 901, "both copies agree");
});

test("the state before a rewatch covers every monitored library", async (t) => {
  const run = { show_title: "Futurama", show_tvdb_id: IDS.tvdb, show_tmdb_id: IDS.tmdb, show_imdb_id: IDS.imdb };
  const libraries = { hd: [leaf("a1", 1, 0)], uhd: [leaf("b1", 1, 1, { viewOffset: 5000 }), leaf("b2", 2, 1)] };
  plex(t, libraries);
  const both = await REWATCH_BASELINE_READERS.plex(PLEX, run);
  const first = both.episodes.get("1:1");
  assert.deepEqual([first.watched, first.itemId, first.itemIds, first.resumeMs], [true, "a1", ["a1", "b1"], 5000]);
  assert.equal(first.watchedAt, new Date(1_700_000_001_000).toISOString());
  assert.equal(both.episodes.get("1:2").watched, true);

  const monitored = { ...PLEX, libraryMonitoringEnforced: true, monitoredLibraryIds: ["1"] };
  const one = await REWATCH_BASELINE_READERS.plex(monitored, run);
  assert.equal(one.episodes.get("1:1").watched, false);
  assert.equal(one.episodes.has("1:2"), false, "a library that is not monitored is not read");

  libraries.uhd = null;
  await assert.rejects(REWATCH_BASELINE_READERS.plex(PLEX, run), /allLeaves/, "half an answer is no baseline");
});

test("Import Watched Status takes what is watched in either library", async (t) => {
  const movie = (ratingKey, viewCount) => ({ ratingKey, type: "movie", title: "Dune", year: 2021, guid: "plex://movie/dune", viewCount, Guid: [{ id: "tmdb://438631" }], ...(viewCount ? { lastViewedAt: 1_700_000_000 } : {}) });
  const libraries = { hd: [leaf("a1", 1, 1)], uhd: [leaf("b1", 1, 0), leaf("b2", 2, 1), leaf("b3", 3, 0)] };
  plex(t, libraries, { movies: [movie("m1", 0), movie("m2", 1)] });
  const pull = async (request, logger) => (await collectMediaForceSyncItems({ plex: PLEX }, normalizeMediaForceSyncRequest({ mode: "pull", source: "plex", ...request }), { logger })).items;
  const series = { title: "Futurama", type: "show", tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb };
  assert.deepEqual((await pull(series)).map((item) => item.episode), [1, 2]);
  assert.equal((await pull({ title: "Dune", type: "movie", tmdb_id: "438631" })).length, 1);
  libraries.uhd = null;
  const log = [];
  assert.deepEqual((await pull(series, (line) => log.push(line))).map((item) => item.episode), [1]);
  assert.ok(log.some((line) => /could not be read/.test(line)));
});

test("a show newly added to a second library is marked watched there", async (t) => {
  await watched(t, [1, 2]);
  const libraries = { hd: [leaf("a1", 1, 1), leaf("a2", 2, 0)] };
  const calls = plex(t, libraries);
  const config = { plex: PLEX, tuning: { plexHistoricalWatchedSync: true } };
  const added = { source: "plex", type: "series", title: "Futurama", ids: IDS, itemId: "uhd", isValid: true };
  await REWATCH_BASELINE_READERS.plex(PLEX, { show_title: "Futurama", show_tvdb_id: IDS.tvdb, show_tmdb_id: IDS.tmdb, show_imdb_id: IDS.imdb });
  // Now the 4K copy appears. Plekt still remembers the show as being in one library.
  libraries.uhd = [leaf("b1", 1, 0), leaf("b2", 2, 0), leaf("b3", 3, 0)];
  calls.reads.length = 0;
  const result = await applyWatchedStateToNewItem(added, config);
  assert.deepEqual([...new Set(calls.reads)].sort(), ["hd", "uhd"]);
  assert.match(result.reason, /2 of 3/, "an episode in both libraries counts once, and one never watched is left alone");
  assert.deepEqual(calls.scrobbled.sort(), ["a2", "b1", "b2"]);
});

const added = (extra = {}) => ({ source: "plex", type: "series", title: "Futurama", ids: IDS, itemId: "hd", isValid: true, ...extra });
const history = (allowed) => ({ plex: PLEX, tuning: { plexHistoricalWatchedSync: allowed } });
const withServer = (allowed, own) => ({ ...history(allowed), manualServerSettings: { "legacy:plex": { historicalWatchedSync: own } } });
const monitoringHd = { ...PLEX, libraryMonitoringEnforced: true, monitoredLibraryIds: ["1"] };

test("a new show is not marked on a Plex server that does not take historical watches", async (t) => {
  await watched(t, [1]);
  const calls = plex(t, { hd: [leaf("a1", 1, 0)] });
  for (const media of [added(), added({ type: "episode", title: "Futurama - S01E01", show_title: "Futurama", season: 1, episode: 1, itemId: "a1" })]) {
    const result = await applyWatchedStateToNewItem(media, withServer(true, false));
    assert.equal(result.applied, false);
    assert.match(result.reason, /historical watched items are not sent/);
  }
  assert.deepEqual(calls.scrobbled, []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM loop_keys").get().n, 0, "no mark is claimed as Plekt's own");
  const { applyTuningConfig } = await import("../server/src/utils/tuning.js");
  applyTuningConfig({ plexHistoricalWatchedSync: false });
  t.after(() => applyTuningConfig({}));
  await applyWatchedStateToNewItem(added(), withServer(false, true));
  assert.deepEqual(calls.scrobbled, ["a1"], "and the server's own choice also turns it on");
});

test("a new show in another episode order is marked by the episode, not by the server's numbers", async (t) => {
  useDvdOrder(t);
  await watched(t, [1], { dvd: true });
  const libraries = { hd: [dvdLeaf("a1", 1), dvdLeaf("a2", 2), dvdLeaf("a3", 3)] };
  const calls = plex(t, libraries);
  assert.match((await applyWatchedStateToNewItem(added(), history(true))).reason, /1 of 3/);
  assert.deepEqual(calls.scrobbled, ["a1"], "a2 has the numbers of the watched episode in Plex, but was never watched");

  calls.scrobbled.length = 0;
  libraries.hd = [dvdLeaf("a1", 1), dvdLeaf("a2", 2)];
  const single = (itemId, episode) => applyWatchedStateToNewItem(added({ type: "episode", title: `Futurama - S01E0${episode}`, show_title: "Futurama", season: 1, episode, itemId }), history(true));
  assert.equal((await single("a2", 1)).applied, false);
  assert.equal((await single("a1", 2)).applied, true);
  assert.deepEqual(calls.scrobbled, ["a1"]);

  // An episode without a TVDB ID proves nothing.
  calls.scrobbled.length = 0;
  libraries.hd = [{ ...dvdLeaf("a1", 1), Guid: [] }];
  assert.equal((await applyWatchedStateToNewItem(added(), history(true))).applied, false);
  assert.deepEqual(calls.scrobbled, []);
});

test("copies that number a show differently each get the right episode marked", async (t) => {
  useDvdOrder(t);
  await watched(t, [1, 2], { dvd: true });
  // The first library is in aired order and the second in DVD order, so number 1 is another episode in each.
  const calls = plex(t, { hd: [leaf("a1", 1, 0), leaf("a2", 2, 1)], uhd: [dvdLeaf("b1", 1), dvdLeaf("b2", 2)] });
  await applyWatchedStateToNewItem(added({ itemId: "uhd" }), history(true));
  assert.deepEqual([...new Set(calls.scrobbled)].sort(), ["a1", "b1", "b2"]);
});

const EMBY = { baseUrl: "http://two-emby.test:8096", apiKey: "k", userId: "u" };
const embyEpisode = (Id, index, tvdb) => ({ Id, Type: "Episode", Name: `Part ${tvdb}`, SeriesName: "Futurama", SeriesId: "show", ParentIndexNumber: 1, IndexNumber: index,
  ProviderIds: { Tvdb: String(tvdb) }, UserData: { Played: false, PlayCount: 0 } });

function emby(t, items, { gone = new Set() } = {}) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetOutboundGovernor(); });
  resetOutboundGovernor();
  configureOutboundGovernor("fast");
  const marked = [];
  marked.refused = [];
  const series = { Id: "show", Type: "Series", Name: "Futurama", ProviderIds: { Tvdb: IDS.tvdb, Tmdb: IDS.tmdb, Imdb: IDS.imdb } };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input?.url || input));
    const played = /\/PlayedItems\/([^/]+)$/.exec(url.pathname);
    if (played && options.method === "POST") {
      if (gone.has(played[1]) && marked.refused.push(played[1])) return new Response("", { status: 404 });
      marked.push(played[1]);
      return Response.json({});
    }
    if (url.pathname.endsWith("/Items/show")) return Response.json(series);
    return Response.json({ Items: /Episode/.test(url.searchParams.get("IncludeItemTypes") || "") ? items : [series] });
  };
  return marked;
}

test("a new show in another episode order is marked by the episode on Emby too", async (t) => {
  useDvdOrder(t);
  await watched(t, [1], { dvd: true });
  const marked = emby(t, [embyEpisode("e1", 2, 901), embyEpisode("e2", 1, 902)]);
  const result = await applyWatchedStateToNewItem(added({ source: "emby", itemId: "show" }), { emby: EMBY });
  assert.deepEqual([result.applied, [...marked]], [true, ["e1"]]);
});

test("a new episode that is gone again is not replaced by another item with its numbers", async (t) => {
  await watched(t, [1]);
  const marked = emby(t, [embyEpisode("e1", 1, 901)], { gone: new Set(["e1"]) });
  assert.equal((await applyWatchedStateToNewItem(added({ source: "emby", itemId: "show" }), { emby: EMBY })).applied, false);
  assert.deepEqual([[...marked], marked.refused], [[], ["e1"]]);
});

test("an episode that is gone from Emby is not looked up again by its aired numbers", async (t) => {
  useDvdOrder(t);
  await watched(t, []);
  const marked = emby(t, [embyEpisode("e1", 2, 901), embyEpisode("e2", 1, 902)], { gone: new Set(["e1"]) });
  const media = await resolveOrderWatch(airedMedia(1), { emby: EMBY });
  assert.equal((await markEmbyPlayed(EMBY, media)).status, "not_found");
  assert.deepEqual([...marked], []);
});

test("a change to an episode in another order reaches only that episode, in every library that has it", async (t) => {
  useDvdOrder(t);
  await watched(t, []);
  const libraries = { hd: [dvdLeaf("a1", 1), dvdLeaf("a2", 2)], uhd: [dvdLeaf("b1", 1), dvdLeaf("b2", 2), dvdLeaf("b3", 3)] };
  const calls = plex(t, libraries);
  const config = { plex: PLEX };
  await markPlexPlayed(PLEX, await resolveOrderWatch(airedMedia(1), config));
  assert.deepEqual(calls.scrobbled.sort(), ["a1", "b1"]);
  await markPlexUnplayed(PLEX, await resolveOrderWatch(airedMedia(1), config, { stateType: "unwatched" }));
  assert.deepEqual(calls.unscrobbled.sort(), ["a1", "b1"]);

  calls.scrobbled.length = 0;
  await markPlexPlayed(PLEX, await resolveOrderWatch(airedMedia(3), config));
  assert.deepEqual(calls.scrobbled, ["b3"], "an episode that is only in the second library");

  // The second copy names two files as the same episode. Neither is guessed, and the first copy still gets it.
  calls.scrobbled.length = 0;
  libraries.uhd = [dvdLeaf("b1", 1), { ...dvdLeaf("b2", 2), Guid: [{ id: "tvdb://901" }] }];
  await markPlexPlayed(PLEX, { ...(await resolveOrderWatch(airedMedia(1), config)), forcePlayedWrite: true });
  assert.deepEqual(calls.scrobbled, ["a1"]);
  // With no other copy Plex gets nothing, and the watch itself goes on.
  calls.scrobbled.length = 0;
  libraries.hd = [dvdLeaf("a2", 2)];
  const skipped = await markPlexPlayed(PLEX, await resolveOrderWatch(airedMedia(1), config));
  assert.equal(skipped.status, "not_found");
  assert.match(skipped.detail, /share the same TVDB episode id/);
  assert.deepEqual(calls.scrobbled, []);
});

test("the episode in another order is not written, or guessed, without a verified item", async (t) => {
  useDvdOrder(t);
  await watched(t, []);
  const calls = plex(t, { hd: [dvdLeaf("a2", 2)], uhd: [dvdLeaf("b1", 1)] });
  const targets = (config, aired) => resolveEpisodeOrderTargets({ aired: { ...catalogue.orders.official[aired - 1] }, media: { title: "Futurama" }, config: { plex: config } });
  assert.deepEqual((await targets(PLEX, 1)).providerItems, { plex: ["b1"] });
  assert.match((await targets(monitoringHd, 1)).skipped.plex, /has no file/, "the copy in the other library is not monitored");
  assert.match((await targets({ ...monitoringHd, monitoredLibraryIds: ["9"] }, 1)).skipped.plex, /not monitored/);
  // Plex takes no watched changes here, so nothing was verified for it.
  const media = await resolveOrderWatch(airedMedia(1), { plex: { ...PLEX, sync: { preset: "source_only" } } });
  assert.deepEqual(media.providerItems, {});
  await markPlexPlayed({ ...PLEX, sync: { preset: "source_only" } }, media);
  assert.deepEqual(calls.scrobbled, []);
});

test("the Up Next checks leave out a library that is not monitored", async (t) => {
  const calls = plex(t, { hd: [leaf("a1", 1, 1)], uhd: null });
  assert.deepEqual((await createUpNextLibraryEpisodeLookup({ plex: monitoringHd })(upNextShow)).map((item) => item.episode), [1]);
  const lookup = { type: "episode", title: "Futurama", ids: IDS };
  assert.deepEqual((await providerSeriesEpisodes("plex", { plex: monitoringHd }, lookup)).map((item) => item.ratingKey), ["a1"], "an unread copy there does not block the rail");
  assert.deepEqual([...new Set(calls.reads)], ["hd"]);
});

test("the Up Next link is the copy in the monitored library", async (t) => {
  plex(t, { hd: [leaf("a1", 1, 0)], uhd: [leaf("b1", 1, 0)] });
  const { resolveUpNextProviderItemId } = await import("../server/src/utils/upNextLibraryLookup.js");
  const item = { media_type: "episode", show_title: "Futurama", title: "Futurama - S01E01", season: 1, episode: 1, show_tvdb_id: IDS.tvdb };
  assert.equal((await resolveUpNextProviderItemId("plex", { ...monitoringHd, monitoredLibraryIds: ["2"] }, item)).providerItemId, "b1");
});

test("a copy that a title search could not identify makes the answer incomplete", async (t) => {
  const libraries = { hd: [leaf("a1", 1, 0)], uhd: [leaf("b1", 1, 1)] };
  const noDetails = new Set(["uhd"]);
  plex(t, libraries, { search: true, noDetails });
  const media = { type: "episode", title: "Futurama", ids: IDS };
  const { copies, failures } = await fetchPlexSeriesCopies(PLEX, media);
  assert.deepEqual([copies.length, failures.length], [1, 1]);
  assert.match(failures[0].message, /could not read the IDs/);
  const run = { show_title: "Futurama", show_tvdb_id: IDS.tvdb, show_tmdb_id: IDS.tmdb, show_imdb_id: IDS.imdb };
  await assert.rejects(REWATCH_BASELINE_READERS.plex(PLEX, run), /could not read the IDs/, "not taken as unplayed");
  assert.equal((await REWATCH_BASELINE_READERS.plex(monitoringHd, run)).episodes.get("1:1").watched, false, "a library that is not monitored does not matter");
  const lookup = createUpNextLibraryEpisodeLookup({ plex: PLEX });
  assert.deepEqual((await lookup(upNextShow)).map((item) => item.provider_items.plex[0]), ["a1"]);
  noDetails.clear();
  assert.deepEqual((await lookup(upNextShow)).map((item) => item.provider_items.plex[0]), ["a1", "b1"], "the short list was not kept");
  assert.equal((await REWATCH_BASELINE_READERS.plex(PLEX, run)).episodes.get("1:1").watched, true);
});

test("watched in one library is no proof that both are", async (t) => {
  const libraries = { hd: [leaf("a1", 1, 1)], uhd: [leaf("b1", 1, 0)] };
  plex(t, libraries);
  const read = async () => (await REWATCH_BASELINE_READERS.plex(PLEX, { show_title: "Futurama", show_tvdb_id: IDS.tvdb })).episodes.get("1:1");
  assert.deepEqual([(await read()).watched, (await read()).watchedInAll], [true, false]);
  libraries.uhd = [leaf("b1", 1, 1)];
  assert.equal((await read()).watchedInAll, true);
});

test("new shows are caught up in the background, one after another, for the same user", async (t) => {
  await watched(t, [1]);
  const calls = plex(t, { hd: [leaf("a1", 1, 0)] });
  const stub = globalThis.fetch;
  const users = new Set();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (...args) => { users.add(getUserContext()?.name); await gate; return stub(...args); };
  const user = { name: "tester", dataDir: process.env.DATA_DIR, role: "admin" };
  const broken = runWithUserContext(user, () => queueNewContainer(null, () => history(true)));
  const done = runWithUserContext(user, () => queueNewContainer(added(), () => history(true)));
  assert.deepEqual(calls.scrobbled, []);
  release();
  await broken;
  await done;
  assert.deepEqual(calls.scrobbled, ["a1"], "also after one that failed");
  assert.deepEqual([...users], ["tester"]);
});

const withGuid = (ids) => ({ Guid: Object.entries(ids).map(([kind, id]) => ({ id: `${kind}://${id}` })) });

test("an episode in another order reaches a server entered by hand, also beside a linked account", async (t) => {
  const { syncMediaPlaystate, syncMediaUnplayedPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
  const { nativeProviderItemIds } = await import("../server/src/utils/providerItemIds.js");
  const { createLoopStore } = await import("../server/src/utils/loopStore.js");
  useDvdOrder(t);
  const linked = (section, provider) => ({ ...section, credential: section.token || section.apiKey, connectionId: `${provider}-1`, provider, serverId: `${provider}-server`, configured: true, isPrimary: true, sync: {} });
  const manual = (section, serverId = "") => ({ ...section, authMode: "manual", ...(serverId ? { serverId } : {}) });
  const setups = {
    "linked Emby to manual Plex": { source: "emby", plex: manual(PLEX), emby: linked(EMBY, "emby") },
    "linked Plex to manual Emby": { source: "plex", plex: linked(PLEX, "plex"), emby: manual(EMBY) },
    "both by hand, with server IDs": { source: "emby", plex: manual(PLEX, "plex-server"), emby: manual(EMBY, "emby-server") },
  };
  for (const [name, { source, ...servers }] of Object.entries(setups)) {
    const plexCalls = plex(t, { hd: [dvdLeaf("a1", 1), dvdLeaf("a2", 2)] });
    const plexFetch = globalThis.fetch;
    const embyMarked = emby(t, [embyEpisode("e1", 2, 901), embyEpisode("e2", 1, 902)]);
    const embyFetch = globalThis.fetch;
    const unmarked = [];
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(String(input?.url || input));
      if (options.method === "DELETE") { unmarked.push(url.pathname.split("/").pop()); return Response.json({}); }
      return (url.host.startsWith("two-plex") ? plexFetch : embyFetch)(input, options);
    };
    const config = { ...servers, connections: Object.fromEntries(Object.values(servers).filter((server) => server.connectionId).map((server) => [server.connectionId, server])) };
    for (const [phase, send] of [["completed", syncMediaPlaystate], ["unplayed", syncMediaUnplayedPlaystate]]) {
      db.prepare("DELETE FROM loop_keys").run();
      const itemId = source === "emby" ? "e1" : "a1";
      const from = servers[source];
      await send({ type: "episode", isValid: true, phase, source, title: "Futurama - S01E02", show_title: "Futurama", season: 1, episode: 2, itemId, provider_item_id: itemId,
        ids: IDS, show_tvdb_id: IDS.tvdb, ...(from.connectionId ? { sourceConnectionId: from.connectionId, connectionId: from.connectionId } : {}), ...(from.serverId ? { sourceServerId: from.serverId } : {}) },
      config, createLoopStore(), { includeTrackers: false, trackDispatch: false });
    }
    const reached = source === "emby" ? [plexCalls.scrobbled, [...new Set(plexCalls.unscrobbled)]] : [[...embyMarked], unmarked];
    assert.deepEqual(reached, source === "emby" ? [["a1"], ["a1"]] : [["e1"], ["e1"]], name);

    // The section itself names no connection, and the item stays with its own server.
    const target = source === "emby" ? "plex" : "emby";
    const media = await resolveOrderWatch({ ...airedMedia(1), sourceConnectionId: "other-1", sourceServerId: "other-server" }, config);
    const own = servers[target];
    assert.equal(nativeProviderItemIds(media, target, { connectionId: own.connectionId || `legacy:${target}`, serverId: own.serverId }).length, 1, name);
    assert.equal(nativeProviderItemIds(media, target, { connectionId: own.connectionId, serverId: own.serverId }).length, 1, name);
    assert.deepEqual(nativeProviderItemIds(media, target, { connectionId: "another", serverId: "another-server" }), [], name);
  }
});

test("copies share one write only when an episode ID proves they are the same", async (t) => {
  await watched(t, [1]);
  const libraries = { hd: [leaf("a1", 1, 0, withGuid({ tmdb: 1001 }))], uhd: [leaf("b1", 1, 0, withGuid({ tmdb: 1002 })), leaf("b2", 2, 0, withGuid({ tmdb: 1001 }))] };
  const calls = plex(t, libraries);
  await applyWatchedStateToNewItem(added({ itemId: "uhd" }), history(true));
  assert.deepEqual(calls.scrobbled, [], "the same number is another episode in each library, so it proves neither");
  const again = async (ids) => {
    libraries.uhd = [leaf("b1", 1, 0, withGuid(ids))];
    delete libraries.hd[0].viewCount;
    calls.scrobbled.length = 0;
    const { reason } = await applyWatchedStateToNewItem(added({ itemId: "uhd" }), history(true));
    assert.deepEqual(calls.scrobbled.sort(), ["a1", "b1"]);
    return reason;
  };
  assert.match(await again({ tmdb: 1001 }), /1 of 1/);
  assert.match(await again({}), /2 of 2/, "without an ID to compare, each is looked at by itself");
});

test("another show with the same title is not marked", async (t) => {
  await watched(t, [1]);
  const other = { ...withGuid({ imdb: "tt999", tmdb: 999, tvdb: 99999 }), guid: "plex://show/other" };
  const libraries = { hd: [leaf("a1", 1, 0, withGuid({ tmdb: 1001 }))], uhd: [leaf("z1", 1, 0, withGuid({ tmdb: 7777 }))] };
  const noDetails = new Set();
  const calls = plex(t, libraries, { search: true, noDetails, showOf: (key) => (key === "uhd" ? other : {}) });
  const announce = (ids) => applyWatchedStateToNewItem(added({ itemId: "uhd", ids }), history(true));
  await announce({});
  // An ID of one kind alone does not make a show with the same title another one for the history lookup.
  other.Guid = [{ id: "tvdb://99999" }];
  await announce({ tvdb: "99999" });
  noDetails.add("uhd");
  await announce({ tvdb: "99999" });
  assert.match((await announce({})).reason, /gave no IDs/);
  assert.deepEqual(calls.scrobbled, []);

  // The other way round: the new show is the watched one, and the search does not list it yet, only its namesake.
  const later = plex(t, { hd: [leaf("z1", 1, 0, withGuid({ tmdb: 7777 }))], uhd: [leaf("b1", 1, 0, withGuid({ tmdb: 1001 }))] },
    { search: true, unlisted: "uhd", showOf: (key) => (key === "hd" ? other : {}) });
  await announce(IDS);
  assert.deepEqual(later.scrobbled, ["b1"]);
});

test("an unread copy leaves out only Plex, and the write can be retried", async (t) => {
  useDvdOrder(t);
  await watched(t, []);
  const libraries = { hd: [dvdLeaf("a1", 1)], uhd: null };
  const calls = plex(t, libraries);
  const media = await resolveOrderWatch(airedMedia(2), { plex: PLEX });
  assert.equal(media.season, 1, "the watch itself goes on");
  await assert.rejects(markPlexPlayed(PLEX, media), /could not be read.*Retry it later/);
  assert.deepEqual(calls.scrobbled, []);
  const { syncMediaPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
  const summary = await syncMediaPlaystate(airedMedia(2, { isValid: true }), { plex: PLEX }, null, { includeTrackers: false, trackDispatch: false });
  assert.deepEqual(summary.targetStates.map(({ target, status }) => [target, status]), [["plex", "error"]], "errors are what Retry takes");
  await markPlexPlayed(PLEX, await resolveOrderWatch(airedMedia(1), { plex: PLEX }));
  assert.deepEqual(calls.scrobbled, ["a1"], "a verified copy is still written");
  libraries.uhd = [dvdLeaf("b2", 2)];
  await markPlexPlayed(PLEX, await resolveOrderWatch(airedMedia(2), { plex: PLEX }));
  assert.deepEqual(calls.scrobbled, ["a1", "b2"]);
});

test("a second library added soon after a play in another order is seen at once, with one list per copy", async (t) => {
  useDvdOrder(t);
  await watched(t, [1, 2], { dvd: true });
  const libraries = { hd: [dvdLeaf("a1", 1, 1), dvdLeaf("a2", 2, 1)] };
  const calls = plex(t, libraries);
  await resolveOrderWatch(airedMedia(1), { plex: PLEX });
  libraries.uhd = [dvdLeaf("b1", 1), dvdLeaf("b2", 2)];
  calls.reads.length = 0;
  await applyWatchedStateToNewItem(added({ itemId: "uhd" }), history(true));
  assert.deepEqual(calls.scrobbled.sort(), ["b1", "b2"]);
  assert.deepEqual(calls.reads.sort(), ["hd", "uhd"]);
  assert.deepEqual((await resolveOrderWatch(airedMedia(1), { plex: PLEX })).providerItems.plex, ["a1", "b1"], "later changes know the new copy too");
  assert.equal(calls.reads.length, 4, "the lists are not kept after the job");
});

test("a restore ignores the sync direction, and a resume position follows its own", async (t) => {
  useDvdOrder(t);
  await watched(t, []);
  plex(t, { hd: [dvdLeaf("a1", 1)] });
  const only = (states) => ({ ...PLEX, sync: { preset: "custom", watched: "off", unwatched: "off", progress: "off", ...states } });
  const found = async (section, extra, stateType) => (await resolveOrderWatch(airedMedia(1, extra), { plex: section }, { stateType })).providerItems.plex || [];
  assert.deepEqual(await found(only({}), { source: "restore" }, "watched"), ["a1"]);
  assert.deepEqual(await found(only({}), {}, "watched"), []);
  const { setPlexProgress } = await import("../server/src/utils/plexClient.js");
  const resume = (section) => setPlexProgress(section, airedMedia(1, { positionMs: 60_000 }));
  assert.equal((await resume(only({ watched: "send_receive" }))).status, "not_found");
  assert.equal((await resume(only({ progress: "send_receive" }))).itemId, "a1");
});

test("a server entered by hand beside a linked account uses its own historical switch", async (t) => {
  const { syncMediaPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
  for (const [linked, byHand] of [[false, true], [true, false]]) {
    await watched(t, []);
    plex(t, { hd: [leaf("a1", 1, 0)] });
    const account = { ...PLEX, credential: "t", connectionId: "plex-1", provider: "plex", serverId: "S", configured: true, isPrimary: false, historicalWatchedSync: linked, sync: {} };
    const summary = await syncMediaPlaystate({ type: "episode", isValid: true, source: "manual", syncIntent: "historical", title: "Futurama - S01E01", show_title: "Futurama", season: 1, episode: 1, ids: IDS },
      { plex: { ...PLEX, authMode: "manual" }, connections: { "plex-1": account }, manualServerSettings: { "legacy:plex": { historicalWatchedSync: byHand } }, tuning: { plexHistoricalWatchedSync: true } },
      null, { includeTrackers: false, trackDispatch: false });
    const sent = Object.fromEntries(summary.targetStates.map(({ connectionId, status }) => [connectionId || "manual", status === "success"]));
    assert.deepEqual(sent, { "plex-1": linked, manual: byHand });
  }
});

test("a waiting new show takes the settings of its turn and is done once", async (t) => {
  await watched(t, [1]);
  const calls = plex(t, { hd: [leaf("a1", 1, 0)] });
  let release;
  const first = queueNewContainer(added({ itemId: "earlier" }), () => new Promise((resolve) => { release = () => resolve(null); }));
  let loads = 0;
  let allowed = true;
  const load = () => { loads += 1; return history(allowed); };
  const waiting = [queueNewContainer(added(), load), queueNewContainer(added(), load)];
  allowed = false;
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, ...waiting]);
  assert.deepEqual([loads, calls.scrobbled], [1, []], "switched off while it waited");
  allowed = true;
  await queueNewContainer(added(), load);
  assert.deepEqual([loads, calls.scrobbled], [2, ["a1"]], "and a later event is a new one");
});

test("Import Watched Status takes a movie from the copy that can be read", async (t) => {
  const movie = (ratingKey) => ({ ratingKey, type: "movie", title: "Dune", year: 2021, viewCount: 1, lastViewedAt: 1_700_000_000, Guid: [{ id: "tmdb://438631" }] });
  const noDetails = new Set(["m1"]);
  plex(t, {}, { movies: [movie("m1"), movie("m2")], noDetails });
  const log = [];
  const pull = () => collectMediaForceSyncItems({ plex: PLEX }, normalizeMediaForceSyncRequest({ mode: "pull", source: "plex", title: "Dune", type: "movie", tmdb_id: "438631" }), { logger: (line) => log.push(line) });
  assert.equal((await pull()).items.length, 1);
  assert.ok(log.some((line) => /copies of this movie could not be read/.test(line)));
  noDetails.add("m2");
  assert.equal((await pull()).items.length, 0);
});

test("an episode in two libraries counts one play, because Plex keeps one watched state for both", async (t) => {
  await watched(t, []);
  const copy = (key, guid) => ({ ...leaf(key, 1), guid });
  const media = { ...airedMedia(1), itemId: "" };
  const calls = plex(t, { hd: [copy("a1", "plex://episode/one")], uhd: [copy("b1", "plex://episode/one")] });
  const result = await markPlexPlayed(PLEX, media);
  assert.equal(calls.scrobbled.length, 1);
  assert.deepEqual([...result.itemIds].sort(), ["a1", "b1"], "both copies are still reported as marked");
});

test("copies that Plex matched to different entries are each marked", async (t) => {
  await watched(t, []);
  const copy = (key, guid) => ({ ...leaf(key, 1), guid });
  const calls = plex(t, { hd: [copy("a1", "plex://episode/one")], uhd: [copy("b1", "local://22")] });
  await markPlexPlayed(PLEX, { ...airedMedia(1), itemId: "" });
  assert.deepEqual(calls.scrobbled.sort(), ["a1", "b1"]);
});

test("a position cleared in Plex clears the same episode of a DVD-order show, once no copy holds it", async (t) => {
  useDvdOrder(t);
  const { checkPlexUnwatchedStatus } = await import("../server/src/utils/unwatchedStatusPoll.js");
  const { createLoopStore } = await import("../server/src/utils/loopStore.js");
  const { upsertPlaybackProgress } = await import("../server/src/utils/dataRepo.js");
  // Aired S01E01 (TVDB 901) is DVD 2. The item at the aired numbers is another episode, without a position.
  const libraries = { hd: [dvdLeaf("hd-1", 1), dvdLeaf("hd-2", 2)], uhd: [dvdLeaf("uhd-1", 1), dvdLeaf("uhd-2", 2)] };
  plex(t, libraries);
  const store = async (proven = true) => {
    for (const table of ["watch_history", "playstate", "playback_progress", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
    await upsertPlaybackProgress({ title: "Futurama - S01E01", show_title: "Futurama", media_type: "episode", source: "plex", season: 1, episode: 1, tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb,
      position_ms: 400_000, duration_ms: 1_200_000, updated_at: Date.now() - 600_000, ...(proven ? { episode_order: orderIdentity(1) } : {}) });
  };
  const left = async () => {
    await checkPlexUnwatchedStatus({ plex: PLEX, emby: { disabled: true }, jellyfin: { disabled: true } }, createLoopStore());
    return db.prepare("SELECT COUNT(*) AS n FROM playback_progress").get().n;
  };
  await store();
  libraries.uhd[0].viewOffset = 400_000;
  assert.equal(await left(), 1, "the other library still holds it");
  delete libraries.uhd[0].viewOffset;
  assert.equal(await left(), 0);
  assert.equal(db.prepare("SELECT season || ':' || episode || ' ' || state AS s FROM playstate").get()?.s, "1:1 unwatched");
  await store(false);
  assert.equal(await left(), 1, "a position that was never proven names no Plex item");
});
