import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-stats-incremental-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { getSharedMetadataDb } = await import("../server/src/utils/sharedMetadataStore.js");
const { buildWatchStatsReference, getWatchStats } = await import("../server/src/utils/dataRepo.js");
const { saveCanonicalPoster } = await import("../server/src/utils/mediaArtwork.js");
const { createWatchStats } = await import("../server/src/utils/watchStats.js");

const insertRow = db.prepare(`INSERT INTO watch_history
  (id, title, show_title, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, poster_url, media_key, sync_action, source_connection_id, created_at, updated_at)
  VALUES (@id, @title, @show, @type, @at, @source, @imdb, @tmdb, @tvdb, @season, @episode, @poster, @key, @action, @connection, 100, 100)`);

function add(id, options = {}) {
  insertRow.run({ id, title: id, show: null, type: "movie", at: "2026-02-01T12:00:00Z", source: "plex",
    imdb: null, tmdb: null, tvdb: null, season: null, episode: null, poster: null, key: null,
    action: "watched", connection: "", ...options });
  bumpDataVersion("stats-test-insert", { adoptTrigger: true });
}

function clear() {
  db.exec("DELETE FROM watch_history");
  bumpDataVersion("stats-test-clear");
}

async function assertReference() {
  const actual = await getWatchStats();
  const expected = await buildWatchStatsReference();
  assert.deepEqual(actual, expected);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  return actual;
}

test("stats match the reference across echoes, historical prefixes, artwork, and title-only clusters that split and join", async () => {
  const show = (id, season, episode, options = {}) => add(id, { show: "A Show (2020)", title: `A Show - S${season}E${episode}`,
    type: "episode", season, episode, ...options });
  clear();
  show("old-a", 1, 1, { tmdb: "400001", tvdb: "500001", at: "2025-01-31T23:55:00-05:00", poster: "/older.jpg" });
  show("echo-a", 1, 1, { tmdb: "400001", tvdb: "500001", at: "2025-02-01T04:57:00Z", poster: "/echo.jpg" });
  show("second-a", 1, 2, { tmdb: "400001", tvdb: "500001", at: "2025-02-01T04:00:00Z" });
  show("title-only-a", 1, 3, { at: "2025-03-01" });
  add("untracked", { title: "A Film", action: "unwatched" });
  add("film-a", { title: "A Film", imdb: "tt400001", at: "2025-01-01" });
  add("film-title-only", { title: "A Film", at: "2025-02-01" });
  add("other-show", { show: "Other Show", title: "Other Show - S01E01", type: "episode", season: 1, episode: 1, tmdb: "400009" });

  const starting = await assertReference();
  const startingJson = JSON.stringify(starting);
  const period = (stats, name) => stats.reports.months.find(({ period }) => period === name);
  add("film-b", { title: "A Film", imdb: "tt400002", tmdb: "500002", at: "2025-02-01T18:05:00+13:00" });
  const splitMovies = await assertReference();
  assert.equal(splitMovies.reports.all.uniqueMovies, 3);
  assert.strictEqual(period(splitMovies, "2025-03"), period(starting, "2025-03"));
  db.prepare("DELETE FROM watch_history WHERE id = ?").run("film-b");
  bumpDataVersion("stats-test-movie-delete", { adoptTrigger: true });
  const joinedMovies = await assertReference();
  assert.equal(joinedMovies.reports.all.uniqueMovies, 1);

  show("first-b", 1, 1, { tmdb: "400002", tvdb: "500002", at: "2025-05-01T05:00:00Z" });
  show("second-b", 1, 2, { tmdb: "400002", tvdb: "500002", at: "2025-05-02T05:00:00Z" });
  const splitShows = await assertReference();
  assert.equal(splitShows.reports.all.uniqueShows, 4);
  assert.strictEqual(period(splitShows, "2026-02"), period(joinedMovies, "2026-02"));
  db.prepare("DELETE FROM watch_history WHERE id IN ('first-b', 'second-b')").run();
  bumpDataVersion("stats-test-show-delete", { adoptTrigger: true });
  const joinedShows = await assertReference();
  assert.equal(joinedShows.reports.all.uniqueShows, 2);

  db.prepare("UPDATE watch_history SET tmdb_id = ?, watched_at = ? WHERE id = ?")
    .run("400009", "2025-06-01T00:00:00Z", "second-a");
  bumpDataVersion("stats-test-rematch", { adoptTrigger: true });
  const rematched = await assertReference();
  assert.notStrictEqual(period(rematched, "2026-02"), period(joinedShows, "2026-02"), "a shared provider ID invalidates the isolated projection");
  db.exec("DELETE FROM live_change_events");
  bumpDataVersion("stats-test-gap");
  await assertReference();
  assert.equal(JSON.stringify(starting), startingJson, "later writes leave earlier results unchanged");
});

test("stats see shared runtime and connection renames from another process at the next history generation", async () => {
  clear();
  const device = db.prepare("PRAGMA table_info(media_auth_devices)").all();
  assert.ok(device.some(({ name }) => name === "id"));
  // Only statistics ever reads this synthetic provider row.
  db.pragma("foreign_keys = OFF");
  try {
    db.prepare(`INSERT INTO media_connections (id, provider, base_url, server_id, server_name, auth_device_id,
      remote_user_id, auth_kind, credential_ciphertext, credential_iv, credential_tag, status, created_at, updated_at)
      VALUES ('stats-conn', 'plex', 'http://127.0.0.1', 'stats-server', 'Old name', 'unused', 'user', 'legacy', '', '', '', 'disabled', 0, 0)`).run();
  } finally { db.pragma("foreign_keys = ON"); }
  const shared = getSharedMetadataDb();
  shared.prepare(`INSERT INTO tmdb_metadata_cache (id, media_type, tmdb_id, runtime_minutes, updated_at_ms)
    VALUES ('movie_400101', 'movie', '400101', 42, 1)`).run();
  add("movie-runtime", { tmdb: "400101", connection: "stats-conn" });
  const first = await assertReference();
  assert.equal(first.serverBreakdown[0].runtimeMinutes, 42);
  assert.equal(first.serverBreakdown[0].serverName, "Old name");

  execFileSync(process.execPath, ["--input-type=commonjs", "-e", `
    const Database = require('better-sqlite3');
    const shared = new Database(process.argv[1]);
    shared.prepare("UPDATE tmdb_metadata_cache SET runtime_minutes = 77 WHERE id = 'movie_400101'").run();
    shared.close();
    const user = new Database(process.argv[2]);
    user.prepare("UPDATE media_connections SET server_name = 'New name' WHERE id = 'stats-conn'").run();
    user.close();
  `, shared.name, db.name]);
  assert.strictEqual(await getWatchStats(), first);
  bumpDataVersion("stats-test-provider-edit");
  const changed = await assertReference();
  assert.equal(changed.serverBreakdown[0].runtimeMinutes, 77);
  assert.equal(changed.serverBreakdown[0].serverName, "New name");
});

test("stats recheck local canonical artwork on the next change even when the episode row stays the same", async () => {
  clear();
  const directory = path.join(dataDir, "media", "posters");
  fs.mkdirSync(directory, { recursive: true });
  const poster = path.join(directory, "stats-artwork.jpg");
  fs.writeFileSync(poster, "fixture");
  saveCanonicalPoster({ media_type: "tv", tmdb_id: "400201" }, "/media/posters/stats-artwork.jpg");
  add("episode-with-art", { type: "episode", show: "Artwork Show", season: 1, episode: 1, tmdb: "400201" });
  assert.equal((await assertReference()).reports.all.topShows[0].poster_url, "/media/posters/stats-artwork.jpg");
  fs.unlinkSync(poster);
  add("unrelated-artwork-watch", { tmdb: "400202" });
  assert.equal((await assertReference()).reports.all.topShows[0].poster_url, null);
});

test("legacy rows with missing IDs or non-text dates use the reference and retain each distinct watch", async () => {
  clear();
  add(null, { title: "Old Movie", at: "2002-01-01T00:00:00Z" });
  add(null, { title: "Old Movie", at: "2003-01-01T00:00:00Z" });
  add("legacy-date-bytes", { title: "Old Movie", at: Buffer.from("2004-01-01T00:00:00Z") });
  assert.equal((await assertReference()).total, 3);
});

test("continuous version changes bound retries and leave the raced result out of the cache", async () => {
  clear();
  const cache = { statsCache: { stats: null }, historyCache: { rowids: new WeakMap() }, historyArtworkCache: {} };
  let builds = 0;
  const { getWatchStats: racingStats } = createWatchStats({
    historyCaches: () => cache,
    getCachedHistory: async () => { builds += 1; bumpDataVersion("stats-test-race"); return []; },
    isPlektTrackedWatchRow: () => true,
    sameEventFilterSteps: function* (rows) { return rows; },
    showGroupKeySteps: function* () { return new Map(); },
    enrichRows: async (rows) => rows,
    isShowArtworkCurrent: async () => true,
  });
  assert.equal((await racingStats()).total, 0);
  assert.equal(builds, 3);
  assert.equal(cache.statsCache.stats, null);
  assert.equal(cache.statsBuild, null);
});
