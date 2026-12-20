import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("plekt-library-queries-");
const dataDir = path.join(root, "users", "reader");
fs.mkdirSync(dataDir, { recursive: true });
const { db } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const repo = await import("../server/src/utils/dataRepo.js");
const insert = db.prepare(`
  INSERT INTO watch_history
    (id, title, title_lower, media_type, watched_at, source, season, episode,
     media_key, show_title, show_title_lower, sync_action, created_at, updated_at, tmdb_id, imdb_id)
  VALUES (@id, @title, lower(@title), @type, @date, 'manual', @season, @episode,
          @id, @show, lower(@show), 'watched', 1, 1, @tmdb, @imdb)
`);

function seed(id, title, day, tmdb, imdb = null, episode = null) {
  insert.run({
    id, title, date: "2026-01-0" + day + "T12:00:00.000Z", tmdb, imdb,
    type: episode ? "episode" : "movie", season: episode ? 1 : null,
    episode, show: episode ? title : null,
  });
}

seed("one", "Harbor", 1, "100", "tt1111111");
seed("two", "Harbor", 2, null, "tt1111111");
seed("other", "Harbor", 3, "200", "tt2222222");
seed("last", "Beacon", 4, "300");
seed("a", "River Town", 5, "400", null, 1);
seed("b", "River Town", 6, "400", null, 2);
seed("c", "River Bend", 7, "500", null, 1);

test("movie detail follows provider aliases without combining namesakes", async () => {
  const detail = repo.queryMovieDetail({ tmdbId: "100" });
  assert.equal(detail.imdb_id, "tt1111111");
  assert.equal(detail.playHistory.length, 2);
  assert.equal(repo.queryMovieDetail({ tmdbId: "200" }).playHistory.length, 1);
  assert.equal(repo.queryMovieDetail({ tmdbId: "missing" }), null);
  const page = await repo.queryMovies({ search: "HARBOR", sort: "watched_asc", offset: 1, limit: 1 });
  assert.deepEqual(page.map(movie => movie.tmdb_id), ["200"]);
});

test("show paging and detail preserve a shared snapshot across user switches", async () => {
  const page = await repo.queryShows({ search: "river", sort: "title_asc", offset: 1, limit: 1 });
  assert.deepEqual(page.map(show => show.title), ["River Town"]);
  const episodeRows = repo.loadTrackedEpisodeRows();
  const before = structuredClone(episodeRows);
  const show = await repo.queryShowDetail({ tmdbId: "400", episodeRows });
  assert.equal(show.episode_count, 2);
  assert.deepEqual(episodeRows, before);
  assert.equal((await repo.getKnownShowIdentityForTitle("River Town")).tmdb_id, "400");
  await runWithUserContext({ name: "reader", dataDir, role: "user" }, async () => {
    assert.deepEqual(await repo.queryMovies(), []);
    assert.deepEqual(await repo.queryShows(), []);
    assert.equal(await repo.queryShowDetail({ tmdbId: "400" }), null);
  });
  assert.equal((await repo.queryShowDetail({ tmdbId: "400" })).episode_count, 2);
});
