import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

makeTempDataDir("plekt-initial-never-watched-");
setTestEnv({
  WATCHED_PLAYED_SYNC_ENABLED: "true",
  PLEKT_DISABLE_METADATA_PREFETCH: "1",
});

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleInitialSyncNeverWatched } = await import("../server/src/routes/initialSync.js");

function requestResponse(body) {
  const headers = { "x-api-key": AUTH.apiKey };
  let statusCode = 200;
  let responseBody = null;
  return {
    req: { method: "POST", body, query: {}, headers, cookies: {}, get(name) { return headers[String(name).toLowerCase()] || ""; } },
    res: {
      status(code) { statusCode = code; return this; },
      set() { return this; },
      send(payload) { responseBody = typeof payload === "string" && payload ? JSON.parse(payload) : payload; return this; },
    },
    status: () => statusCode,
    body: () => responseBody,
  };
}

async function call(body) {
  const request = requestResponse(body);
  await handleInitialSyncNeverWatched(request.req, request.res);
  return { status: request.status(), body: request.body() };
}

const insert = db.prepare(`INSERT INTO watch_history
  (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id,season,episode,show_title,show_title_lower,sync_action)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'watched')`);
const episode = (id, show, season, number, ids) => insert.run(
  id, `${show} - S0${season}E0${number}`, `${show} - s0${season}e0${number}`.toLowerCase(), "episode", `2026-01-0${number}T20:00:00.000Z`, "simkl_import",
  ids.imdb, ids.tmdb, ids.tvdb, season, number, show, show.toLowerCase());
const nineties = { imdb: "tt0098936", tmdb: "3099", tvdb: "76215" };
const twentyNineteen = { imdb: "tt7425236", tmdb: "82856", tvdb: "361735" };
const rowsOf = (tvdb) => db.prepare("SELECT id, sync_action FROM watch_history WHERE tvdb_id = ? ORDER BY id").all(tvdb);

test("Never watched refuses a request without a row, an unknown row, and a show with no twin", async () => {
  episode("solo-1", "Soloshow", 1, 1, { imdb: "tt9", tmdb: "9", tvdb: "9009" });
  assert.equal((await call({})).status, 400);
  assert.equal((await call({ rowId: "no-such-row" })).status, 409);
  const solo = await call({ rowId: "solo-1", confirm: true });
  assert.equal(solo.status, 409);
  assert.match(solo.body.error, /not a twin show/);
  assert.equal(rowsOf("9009").length, 1, "a refused request removes nothing");
});

test("Never watched previews one show of a twin pair without changing anything", async () => {
  episode("old-1", "Swampshow", 1, 1, nineties);
  episode("old-2", "Swampshow", 1, 2, nineties);
  episode("new-1", "Swampshow", 1, 1, twentyNineteen);
  episode("new-2", "Swampshow", 1, 2, twentyNineteen);
  episode("new-3", "Swampshow", 1, 3, twentyNineteen);

  const preview = await call({ rowId: "new-1" });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.applied, false);
  assert.equal(preview.body.show.title, "Swampshow");
  assert.equal(preview.body.show.ids.tvdb, "361735");
  assert.equal(preview.body.show.episodes, 3);
  assert.equal(preview.body.show.seasons, "S1: E1-E3");
  assert.deepEqual(preview.body.twins.map((twin) => [twin.ids.tvdb, twin.episodes]), [["76215", 2]]);
  assert.ok(Array.isArray(preview.body.targets));
  assert.ok(Array.isArray(preview.body.notSent));
  assert.ok(!preview.body.targets.some((target) => target.provider === "simkl"), "Simkl never receives unwatches, so it is not listed as a target");
  assert.equal(rowsOf("361735").length, 3);
  assert.equal(rowsOf("76215").length, 2);
});

test("Never watched removes only the chosen show's watches and leaves the same-named twin alone", async () => {
  const done = await call({ rowId: "new-2", confirm: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.applied, true);
  assert.equal(done.body.succeeded, 3);
  assert.equal(done.body.failed, 0);

  const removed = rowsOf("361735");
  assert.ok(removed.length > 0 && removed.every((row) => row.sync_action === "unwatched"), "what is left of the 2019 show is only unwatched markers");
  assert.deepEqual(rowsOf("76215"), [{ id: "old-1", sync_action: "watched" }, { id: "old-2", sync_action: "watched" }], "the 1990 show is untouched");
  const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'initial-sync.never-watched'").all();
  assert.equal(audit.length, 1);
});

test("once one twin is gone the other is no longer a twin, so Never watched is refused", async () => {
  const again = await call({ rowId: "old-1", confirm: true });
  assert.equal(again.status, 409);
  assert.equal(rowsOf("76215").every((row) => row.sync_action === "watched"), true);
});

test("Mark unwatched on a row's titles removes exactly those episodes and nothing else of the show", async () => {
  episode("held-1", "Hauntedish", 1, 1, { imdb: "tt7", tmdb: "7", tvdb: "7007" });
  episode("held-2", "Hauntedish", 1, 2, { imdb: "tt7", tmdb: "7", tvdb: "7007" });
  episode("held-3", "Hauntedish", 1, 3, { imdb: "tt7", tmdb: "7", tvdb: "7007" });
  const items = [{ title: "Hauntedish", type: "episode", season: 1, episode: 1 }, { title: "Hauntedish", type: "episode", season: 1, episode: 2 }];
  const preview = await call({ items });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.applied, false);
  assert.equal(preview.body.show.episodes, 2);
  assert.equal(preview.body.show.seasons, "S1: E1-E2");
  assert.deepEqual(preview.body.twins, []);
  assert.equal(rowsOf("7007").every((row) => row.sync_action === "watched"), true, "the preview changes nothing");

  const done = await call({ items, confirm: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.succeeded, 2);
  const states = Object.fromEntries(rowsOf("7007").map((row) => [row.id, row.sync_action]));
  assert.equal(states["held-1"], "unwatched");
  assert.equal(states["held-2"], "unwatched");
  assert.equal(states["held-3"], "watched", "an episode that was not listed stays watched");
});

test("Mark unwatched finds a film through a punctuated tracker title, and refuses when two shows share the name", async () => {
  db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id,sync_action)
    VALUES ('film-1','Final Destination Bloodlines','final destination bloodlines','movie','2025-07-15T21:42:17.000Z','simkl_import','tt9619824','574475','337970','watched')`).run();
  const film = await call({ items: [{ title: "Final Destination: Bloodlines", type: "movie" }] });
  assert.equal(film.status, 200);
  assert.equal(film.body.show.type, "movie");
  assert.equal(film.body.show.episodes, 1);

  episode("twin-a", "Twinnish", 1, 1, nineties);
  episode("twin-b", "Twinnish", 1, 1, twentyNineteen);
  const refused = await call({ items: [{ title: "Twinnish", type: "episode", season: 1, episode: 1 }], confirm: true });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /more than one show called Twinnish/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE show_title = 'Twinnish' AND sync_action = 'watched'").get().n, 2);
  assert.equal((await call({ items: [{ title: "No Such Show", type: "episode", season: 1, episode: 1 }] })).status, 409);
});
