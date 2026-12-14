import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-exact-movie-ids-");

const repo = await import("../server/src/utils/dataRepo.js");
const { sameLibraryItem, mergeLibraryItems } = await import("../server/src/utils/libraryForceSync.js");
const { groupReconciliationRecords } = await import("../server/src/utils/reconciliationIdentity.js");
const { __resetJellyfinSeriesCache, findJellyfinItems } = await import("../server/src/utils/jellyfinClient.js");
const { __resetEmbySeriesCache, findEmbyItems } = await import("../server/src/utils/embyClient.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

// Exact-id rule: when both movie records carry an IMDb or TMDB id they match
// only if those ids are equal; a title-only match needs agreeing years.
async function insert(record) {
  const result = await repo.insertWatchRecord(record);
  await result.assetPrefetch;
  return result.id;
}

test("library merge indexes newly acquired IDs and takes the earliest compatible group", () => {
  const movie = { type: "movie", title: "First", source: "plex" };
  const groups = mergeLibraryItems([
    movie,
    { ...movie, title: "Second", tmdb: "2" },
    { ...movie, imdb: "TT123", source: "emby" },
    { ...movie, title: "Second", imdb: "tt123", source: "jellyfin", timestamp: 55 },
    { ...movie, title: "First", imdb: "tt456", source: "emby" },
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual([...groups[0].watchedOn], ["plex", "emby", "jellyfin"]);
  assert.equal(groups[0].timestamp, 55);
  assert.equal(groups[2].imdb, "tt456");
});

test("library merge keeps episode coordinates separate and accepts numeric strings", () => {
  const episode = { type: "episode", title: "Show", season: 1, episode: 2, tvdb: "9", source: "plex" };
  const groups = mergeLibraryItems([episode, { ...episode, episode: 3 }, { ...episode, season: 2 },
    { ...episode, title: "Translated", season: "1", episode: "2", source: "emby" }]);
  assert.equal(groups.length, 3);
  assert.deepEqual([...groups[0].watchedOn], ["plex", "emby"]);
});

test("same-title movies with different verified ids stay separate; title-only needs agreeing years", async () => {
  await insert({ title: "Moana", media_type: "movie", watched_at: "2016-12-01T20:00:00.000Z", source: "trakt_import", imdb_id: "tt3521164", tmdb_id: "277834" });
  const movie = (ids, title = "Moana") => ({ title, type: "movie", source: "simkl_import", isValid: true, ids });
  assert.equal(repo.findWatchedByAnyMediaKeySync(movie({ imdb: "tt13622776", tmdb: "1241982" })), null, "Moana 2 ids must not match Moana");
  assert.equal(repo.findWatchedByAnyMediaKeySync(movie({ tmdb: "1241982" })), null);
  assert.ok(repo.findWatchedByAnyMediaKeySync(movie({ tmdb: "277834" })));
  assert.ok(repo.findWatchedByAnyMediaKeySync(movie({})), "id-less, year-less title still matches");
  await insert({ title: "Dune (1984)", media_type: "movie", watched_at: "1985-01-01T00:00:00.000Z", source: "trakt_import" });
  assert.equal(repo.findWatchedByAnyMediaKeySync(movie({}, "Dune (2021)")), null, "title-only with a different year is not a match");
});

test("library force sync keeps same-title movies with different ids apart", () => {
  const film = (ids, title = "Moana") => ({ type: "movie", title, ...ids });
  assert.equal(sameLibraryItem(film({ imdb: "tt13622776" }), film({ imdb: "tt3521164" })), false);
  assert.equal(sameLibraryItem(film({ tmdb: "1" }), film({ tmdb: "2", tvdb: "5" })), false);
  assert.equal(sameLibraryItem(film({ imdb: "TT3521164" }), film({ imdb: "tt3521164" })), true);
  assert.equal(sameLibraryItem(film({}), film({ imdb: "tt3521164" })), true, "title-only fallback is unchanged");
});

test("reconciliation does not flag same-title movies whose verified ids differ", () => {
  const movie = (ids) => ({ media: { type: "movie", title: "Moana", ids } });
  const different = groupReconciliationRecords([movie({ imdb: "tt3521164" }), movie({ imdb: "tt13622776" })]);
  assert.equal(different.groups.length, 2);
  assert.equal(different.flagged.some((f) => f.reason === "ambiguous_same_title"), false);
  const disjoint = groupReconciliationRecords([movie({ imdb: "tt3521164" }), movie({ tmdb: "1241982" })]);
  assert.ok(disjoint.flagged.some((f) => f.reason === "ambiguous_same_title"), "no shared verified id namespace stays flagged");
});

const response = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const library = [
  { Id: "moana", Name: "Moana", ProductionYear: 2016, ProviderIds: { Imdb: "tt3521164", Tmdb: "277834" } },
  { Id: "moana2", Name: "Moana", ProductionYear: 2024, ProviderIds: { Imdb: "tt13622776", Tmdb: "1241982" } },
];
function stub() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const params = new URL(String(input)).searchParams;
    const anyId = params.get("AnyProviderIdEquals");
    if (anyId) {
      const [provider, value] = anyId.split(".");
      const key = provider.charAt(0).toUpperCase() + provider.slice(1);
      return response({ Items: library.filter((item) => item.ProviderIds[key] === value) });
    }
    if (params.get("SearchTerm")) return response({ Items: library });
    return response({ Items: [] });
  };
  return () => { globalThis.fetch = originalFetch; };
}

for (const [name, find, reset, config] of [
  ["Jellyfin", findJellyfinItems, __resetJellyfinSeriesCache, { baseUrl: "http://127.0.0.1:8096", apiKey: "key", userId: "user" }],
  ["Emby", findEmbyItems, __resetEmbySeriesCache, { baseUrl: "http://127.0.0.1:8097", apiKey: "key", userId: "user" }],
]) {
  test(`${name}: a movie id conflict rejects the match, and own ids naming two films write to neither`, async () => {
    resetOutboundGovernor();
    reset();
    const restore = stub();
    const ids = async (media) => { reset(); return (await find(config, { type: "movie", title: "Moana", ...media })).map((item) => item.Id); };
    try {
      assert.deepEqual(await ids({ ids: { imdb: "tt3521164", tmdb: "277834" } }), ["moana"]);
      assert.deepEqual(await ids({ ids: { tmdb: "1241982" } }), ["moana2"]);
      // Title fallback: ids that name no library film cannot pick a same-title film that carries other ids.
      assert.deepEqual(await ids({ ids: { imdb: "tt0000001" } }), []);
      // The record's own imdb (Moana) and tmdb (Moana 2) point to different films: blocked.
      assert.deepEqual(await ids({ ids: { imdb: "tt3521164", tmdb: "1241982" } }), []);
      // Id-less title search still refuses two different films of one name (decision 40).
      assert.deepEqual(await ids({ ids: {} }), []);
    } finally {
      restore();
    }
  });
}
