import assert from "node:assert/strict";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-movies-history-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { getCachedMovies, queryMovies } = await import("../server/src/utils/dataRepo.js");

const insert = db.prepare(`INSERT INTO watch_history (id, media_key, media_type, title, title_lower, tmdb_id, watched_at, sync_action)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'watched')`);
const add = (id, type, title, tmdbId, watchedAt) => insert.run(id, `${type}:${id}`, type, title, title.toLowerCase(), tmdbId, watchedAt);

test("movies come from the shared history, newest first and id descending at one moment", async () => {
  add("b", "movie", "Twin", "10", "2026-01-02T00:00:00.000Z");
  add("a", "movie", "Twin", "10", "2026-01-02T00:00:00.000Z");
  add("c", "movie", "Twin", "10", "2026-01-02T00:00:00.000Z");
  add("d", "movie", "Later", "11", "2026-01-03T00:00:00.000Z");
  add("e", "episode", "Show - S01E01", "12", "2026-01-04T00:00:00.000Z");
  bumpDataVersion("test");
  assert.deepEqual((await getCachedMovies()).map((row) => row.id), ["d", "c", "b", "a"]);

  db.prepare("DELETE FROM watch_history WHERE id = 'd'").run();
  add("f", "movie", "Newest", "13", "2026-01-05T00:00:00.000Z");
  bumpDataVersion("test");
  assert.deepEqual((await getCachedMovies()).map((row) => row.id), ["f", "c", "b", "a"]);
  assert.deepEqual((await queryMovies()).map((row) => row.title), ["Newest", "Twin"]);
});
