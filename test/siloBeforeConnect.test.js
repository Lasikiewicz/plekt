import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-before-connect-");
const { handleSiloUserStateEvent, reconcileSiloStateForConnection } = await import("../server/src/utils/siloStateReconciler.js");
const { getSiloStateObservation, upsertSiloStateObservation } = await import("../server/src/utils/siloSyncRepo.js");
const { fetchSiloCompletedSince } = await import("../server/src/utils/siloSyncClient.js");

const CONNECTED = Date.parse("2026-12-20T12:00:00Z");
const BEFORE = CONNECTED - 86_400_000;
const AFTER = CONNECTED + 3_600_000;
const RUN = CONNECTED + 7_200_000;
let sequence = 0;

// One profile: movies with a watched date (0 = unwatched) and an optional position.
function fixture({ mode = "review", libraries = ["movies"] } = {}) {
  sequence += 1;
  const connection = { provider: "silo", connectionId: `silo-${sequence}`, serverId: "host", profileId: "profile", apiKey: "key", baseUrl: "http://192.168.1.50:8080" };
  const scope = { connectionId: connection.connectionId, siloServerId: "host", profileId: "profile" };
  const f = { movies: {}, reviews: [], applied: [], reads: [], fail: false, connection, scope, libraries };
  const item = (id) => ({ content_id: id, type: "movie", title: id, tmdb_id: `${sequence}${id.replace(/\D/g, "")}`, user_state: { played: f.movies[id].at > 0 } });
  const deps = {
    logger: () => {}, siloConnectedAt: () => CONNECTED, watchImportMode: () => mode,
    fetchSiloUserLibraries: async () => f.libraries.map((id) => ({ id })),
    fetchSiloPaged: async (_url, _key, { query }) => ({ items: Object.keys(f.movies).filter((id) => (f.movies[id].library || "movies") === query.library_id).map(item), nextCursor: "" }),
    fetchSiloCatalogItemDetail: async ({ contentId }) => ({ item: { ...item(contentId), library_id: "movies" } }),
    fetchAllSiloProgress: async () => ({ items: [], truncated: false }),
    fetchSiloCompletedSince: async ({ sinceMs }) => {
      f.reads.push(sinceMs);
      if (f.fail) throw Object.assign(new Error("Silo is busy"), { status: 503 });
      return new Map(Object.entries(f.movies).filter(([, m]) => m.at >= sinceMs).map(([id, m]) => [id, { at: m.at, positionSeconds: m.position || 0 }]));
    },
    enqueueManualWatchReview: (media) => { f.reviews.push(media.title); return { queued: true }; },
    getPlaystateForMedia: async () => null, findWatchedByAnyMediaKey: async () => null,
    applyWatchedTransition: async (media) => { f.applied.push(media.title); return { inserted: false }; }, canSourceSendState: () => true,
  };
  f.deps = deps;
  const options = (now) => ({ deps, now, selectedLibraryIds: f.libraries });
  f.scan = (now = RUN) => reconcileSiloStateForConnection(connection, {}, null, options(now));
  f.event = (id, now = RUN) => handleSiloUserStateEvent(connection, { content_id: id, profile_id: "profile" }, {}, null, options(now));
  f.source = (id) => getSiloStateObservation({ ...scope, contentId: id })?.lastSource;
  return f;
}

test("titles watched before connecting never reach review, newer ones do", async () => {
  const f = fixture();
  f.movies = { m1: { at: BEFORE }, m2: { at: AFTER }, m3: { at: 0 } };
  const first = await f.scan();
  assert.deepEqual(f.reviews, ["m2"]);
  assert.equal(first.stats.beforeConnect, 1);
  assert.equal(f.source("m1"), "before_connect");
  assert.deepEqual(f.reads, [CONNECTED], "one list read per run");
  f.reviews.length = 0; f.reads.length = 0;
  await f.scan(RUN + 900_000);
  assert.ok(!f.reviews.includes("m1"));
  assert.deepEqual(f.reads, [RUN], "later runs only look back to the last one");
});

test("a title Plekt saw unwatched is reviewed whatever date Silo gives it", async () => {
  const f = fixture();
  f.movies = { m1: { at: 0 } };
  await f.scan();
  f.movies.m1.at = BEFORE;
  await f.scan(RUN + 900_000);
  assert.deepEqual(f.reviews, ["m1"]);
});

test("a kept-out title is reviewed when watched again, not when partly replayed", async () => {
  const f = fixture();
  f.movies = { m1: { at: BEFORE } };
  await f.scan();
  f.movies.m1 = { at: RUN + 60_000, position: 300 };
  await f.scan(RUN + 900_000);
  assert.deepEqual(f.reviews, []);
  f.movies.m1 = { at: RUN + 1_000_000 };
  await f.scan(RUN + 1_800_000);
  assert.deepEqual(f.reviews, ["m1"]);
});

test("a library added later keeps its old titles out", async () => {
  const f = fixture();
  f.movies = { m1: { at: 0 }, m2: { at: BEFORE, library: "extra" }, m3: { at: AFTER, library: "extra" } };
  await f.scan();
  f.libraries = ["movies", "extra"];
  await f.scan(RUN + 900_000);
  assert.deepEqual(f.reviews, ["m3"]);
});

test("a failed list read guesses nothing and is retried", async () => {
  const f = fixture();
  f.movies = { m1: { at: BEFORE }, m2: { at: AFTER } };
  f.fail = true;
  await assert.rejects(f.scan(), /busy/);
  assert.deepEqual(f.reviews, []);
  assert.equal(f.source("m1"), undefined);
  f.fail = false;
  await f.scan(RUN + 900_000);
  assert.deepEqual(f.reviews, ["m2"]);
});

test("a live event applies the same rule", async () => {
  const f = fixture();
  f.movies = { m1: { at: BEFORE }, m2: { at: AFTER } };
  assert.equal((await f.event("m1")).outcome.action, "watched_before_connecting");
  assert.equal((await f.event("m2")).outcome.action, "review_queued");
});

test("titles an existing connection already recorded keep their handling", async () => {
  const f = fixture();
  f.movies = { m1: { at: BEFORE } };
  upsertSiloStateObservation({ ...f.scope, contentId: "m1", mediaType: "movie", played: true, lastSource: "manual" });
  await f.scan();
  assert.deepEqual(f.reviews, ["m1"]);
  assert.deepEqual(f.reads, []);
});

for (const mode of ["now", "release_day", "episode_timing"]) {
  test(`automatic import mode ${mode} skips old titles and still handles newer ones`, async () => {
    const f = fixture({ mode });
    f.movies = { m1: { at: BEFORE }, m2: { at: AFTER } };
    const run = await f.scan();
    assert.equal(run.stats.beforeConnect, 1);
    assert.equal(f.source("m1"), "before_connect");
    assert.equal(f.source("m2"), "manual");
    // Without a usable date a mode may ask for review instead of importing.
    assert.deepEqual([...f.applied, ...f.reviews], ["m2"]);
    if (mode === "now") assert.deepEqual(f.applied, ["m2"]);
  });
}

test("the watched list stops at the first older row and follows Silo's clock", async () => {
  const now = RUN;
  const pages = {
    "": { items: [["a", now - 1_000, 0], ["b", CONNECTED + 1_000, 60]], next_cursor: "p2" },
    p2: { items: [["c", CONNECTED - 60_000, 0]], next_cursor: "p3" },
  };
  const read = (skewMs) => {
    const cursors = [];
    const fetchImpl = async (url) => {
      const cursor = new URL(url).searchParams.get("cursor") || "";
      cursors.push(cursor);
      return Response.json({ next_cursor: pages[cursor].next_cursor, items: pages[cursor].items.map(([id, at, position]) => ({ media_item_id: id, updated_at: new Date(at).toISOString(), position_seconds: position })) },
        { headers: { date: new Date(now + skewMs).toUTCString() } });
    };
    return fetchSiloCompletedSince({ baseUrl: "http://192.168.1.50:8080", apiKey: "key", profileId: "profile", sinceMs: CONNECTED, now: () => now, fetchImpl }).then((rows) => ({ ids: [...rows.keys()], cursors, rows }));
  };
  const same = await read(0);
  assert.deepEqual(same.ids, ["a", "b"]);
  assert.deepEqual(same.cursors, ["", "p2"]);
  assert.equal(same.rows.get("b").positionSeconds, 60);
  assert.deepEqual((await read(600_000)).ids, ["a"], "Silo's clock is ten minutes ahead");
});

test("a resume position waits for Continue in setup, then goes out once", async () => {
  const f = fixture();
  f.movies = { m1: { at: 0 } };
  const sent = [];
  let beforeContinue = true;
  const event = (now) => handleSiloUserStateEvent(f.connection, { content_id: "m1", profile_id: "profile" }, {}, null, {
    now, selectedLibraryIds: f.libraries,
    deps: {
      ...f.deps, setupImportIsPlektOnly: () => beforeContinue, getPlaybackProgressForMedia: async () => null,
      upsertPlaybackProgress: async () => { sent.push("stored"); }, syncMediaProgress: async (media) => { sent.push(media.positionMs); return {}; },
      fetchSiloCatalogItemDetail: async () => ({ item: {
        content_id: "m1", type: "movie", title: "m1", tmdb_id: "998877", library_id: "movies",
        user_state: { played: false, position_seconds: 1200, duration_seconds: 6000, progress_updated_at: new Date(AFTER).toISOString() },
      } }),
    },
  });
  await event(RUN);
  assert.deepEqual(sent, [], "a position written to Emby or Jellyfin would clear its watched mark");
  assert.equal(f.source("m1"), undefined, "not recorded, so the next check sees it as new");
  beforeContinue = false;
  await event(RUN + 60_000);
  assert.deepEqual(sent, ["stored", 1_200_000]);
});

test("an imported Silo play of a title now unmarked in Silo is not an unwatch, a real unmark still is", async () => {
  const f = fixture();
  f.movies = { m1: { at: 0 } };
  const unwatched = [];
  const row = { id: "row-1", source: "silo_import", source_connection_id: f.connection.connectionId, watched_at: new Date(BEFORE).toISOString() };
  Object.assign(f.deps, {
    findWatchedByAnyMediaKey: async () => row,
    getPlaystateForMedia: async () => ({ state: "watched", watched_at: row.watched_at }), getPlaystateForMediaSync: () => null,
    applyUnwatchedTransition: async (media) => { unwatched.push(media.title); return { summary: {} }; },
    clearOutboundPlayedMarks: async () => {}, recordSyncHistory: async () => {}, watchedPlayedSyncEnabled: () => true,
  });
  await f.scan(RUN);
  await f.scan(RUN + 900_000);
  assert.deepEqual(unwatched, [], "the mark may be real on another server");
  f.movies.m1.at = BEFORE;
  await f.scan(RUN + 1_800_000);
  f.movies.m1.at = 0;
  await f.scan(RUN + 86_400_000);
  assert.deepEqual(unwatched, ["m1"]);
});
