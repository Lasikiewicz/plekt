import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-media-page-core-");
process.env.TMDB_API_KEY = "test-key";

const { db, toJson } = await import("../server/src/db.js");
const { queryMovieDetail } = await import("../server/src/utils/dataRepo.js");
const { getCachedMediaPageDetails, getTmdbDetails } = await import("../server/src/utils/tmdbGateway.js");

const insert = db.prepare(`INSERT INTO watch_history (
  id, title, title_lower, media_type, tmdb_id, imdb_id, watched_at, source, sync_action
) VALUES (?, ?, LOWER(?), 'movie', ?, ?, ?, 'manual', ?)`);

function watch(id, title, tmdbId, imdbId, date, action = "watched") {
  insert.run(id, title, title, tmdbId, imdbId, `${date}T12:00:00.000Z`, action);
}

test("exact movie watch lookup returns old plays and follows provider aliases without mixing remakes", () => {
  watch("remake", "The Film", "45", "tt0045", "2025-07-01");
  watch("recent", "The Film", "42", "tt0042", "2022-06-01");
  watch("older", "The Original Title", null, "tt0042", "2018-06-01");
  watch("ignored", "The Film", "42", null, "2026-12-01", "unwatched");
  const movie = queryMovieDetail({ tmdbId: "42" });
  assert.equal(movie.id, "recent");
  assert.deepEqual(movie.playHistory.map(({ id }) => id), ["older", "recent"]);
  assert.equal(queryMovieDetail({ tmdbId: "45", title: "The Film" }).id, "remake");
  assert.equal(queryMovieDetail({ tmdbId: "46", title: "The Film" }), null);
});

test("movie detail resolves title-only records while favoring a corrected provider identity", () => {
  watch("title-only", "Older Local Movie", null, null, "2017-06-01");
  watch("corrected", "New Title", null, "tt0022", "2024-06-01");
  watch("same-name", "New Title", "23", "tt0023", "2025-06-01");
  assert.equal(queryMovieDetail({ tmdbId: "21", title: "Older Local Movie" }).id, "title-only");
  assert.equal(queryMovieDetail({ tmdbId: "22", imdbId: "tt0022", title: "New Title" }).id, "corrected");
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("core movie publishes before a stalled collection and shares full enrichment without undoing force refresh", { timeout: 10_000 }, async (t) => {
  const originalFetch = globalThis.fetch;
  const collection = deferred();
  let detailRequests = 0;
  let collectionRequests = 0;
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === "/3/movie/70701") {
      detailRequests += 1;
      return Response.json(detailRequests === 1
        ? { id: 70701, title: "Original Title", overview: "Useful first paint", belongs_to_collection: { id: 70702 } }
        : { id: 70701, title: "Corrected Title", overview: "Newer metadata" });
    }
    if (pathname === "/3/collection/70702") {
      collectionRequests += 1;
      return collection.promise;
    }
    throw new Error(`Unexpected provider path ${pathname}`);
  };
  t.after(() => { collection.resolve(Response.json({ parts: [] })); globalThis.fetch = originalFetch; });

  const lookup = { mediaType: "movie", tmdbId: "70701", lane: "interactive" };
  const full = getTmdbDetails(lookup);
  const [core, duplicate] = await Promise.all([getTmdbDetails({ ...lookup, core: true }), getTmdbDetails({ ...lookup, core: true })]);
  assert.equal(core.overview, "Useful first paint");
  assert.equal(duplicate, core);
  assert.equal(core.details_light, true);
  assert.equal(getCachedMediaPageDetails(lookup).title, core.title);
  assert.equal(detailRequests, 1);

  const refreshed = await getTmdbDetails({ ...lookup, force: true });
  assert.equal(refreshed.title, "Corrected Title");
  collection.resolve(Response.json({ parts: [{ id: 70703 }] }));
  assert.equal((await full).title, "Corrected Title");
  assert.equal(getCachedMediaPageDetails(lookup).title, "Corrected Title");
  assert.equal(collectionRequests, 1);
});

test("TV core publishes corrected identity and season list while English synopsis is pending", { timeout: 10_000 }, async (t) => {
  const synopsis = deferred();
  const tvdbId = "70901";
  const lookup = { mediaType: "tv", tmdbId: "70902", ids: { tvdbId }, lane: "interactive" };
  db.prepare("INSERT INTO tvdb_metadata_cache (id, tvdb_id, title, details, updated_at_ms) VALUES (?, ?, ?, ?, ?)").run(
    `series_${tvdbId}`, tvdbId, "The Show", toJson({
      id: tvdbId, name: "The Show", overview: "Original synopsis", status: { name: "Ended" },
      remoteIds: [{ sourceName: "TheMovieDB.com", id: "70903" }],
      seasons: [{ number: 2, type: { type: "official" } }], episodes: [{ seasonNumber: 2 }],
    }), Date.now(),
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === "/v4/login") return Response.json({ data: { token: "test" } });
    if (pathname === `/v4/series/${tvdbId}/translations/eng`) return synopsis.promise;
    if (pathname === "/3/tv/70903") return Response.json({ id: 70903, credits: { cast: [{ name: "Lead" }] } });
    throw new Error(`Unexpected provider path ${pathname}`);
  };
  t.after(() => { synopsis.resolve(Response.json({ data: {} })); globalThis.fetch = originalFetch; });

  const core = await getTmdbDetails({ ...lookup, core: true });
  assert.equal(core.id, "70903");
  assert.equal(core.overview, "Original synopsis");
  assert.deepEqual(core.seasons.map((season) => season.season_number), [2]);
  const full = getTmdbDetails(lookup);
  synopsis.resolve(Response.json({ data: { language: "eng", overview: "English synopsis" } }));
  const enriched = await full;
  assert.equal(enriched.overview, "English synopsis");
  assert.equal(enriched.credits.cast[0].name, "Lead");
  assert.equal(getCachedMediaPageDetails({ ...lookup, tmdbId: "70903" }).details_light, undefined);
});

test("an exact movie miss with no cached details is pending, not unwatched", async () => {
  const { handleMediaDetailCore } = await import("../server/src/routes/mediaDetail.js");
  const { signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
  const cookies = { [sessionCookieName()]: signSession("admin") };
  const run = async (query) => {
    let body;
    const res = { status() { return this; }, set() { return this; }, send(text) { body = JSON.parse(text); } };
    await handleMediaDetailCore({ method: "GET", query, cookies, get: () => undefined, headers: {} }, res);
    return body;
  };
  const missing = await run({ mediaType: "movie", tmdbId: "9001", imdbId: "tt9001", title: "Nothing Cached" });
  assert.ok(!missing.movie);
  assert.equal(missing.watchPending, true);

  insert.run("present", "Cached Film", "cached film", "9002", "tt9002", "2024-01-01T12:00:00.000Z", "watched");
  const present = await run({ mediaType: "movie", tmdbId: "9002", imdbId: "tt9002", title: "Cached Film" });
  assert.equal(present.movie?.id, "present");
  assert.equal(present.watchPending, false);
});
