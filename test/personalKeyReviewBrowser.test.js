import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

import { makeTempDataDir } from "./helpers.js";

// Review of items 196 and 202, finding 7: the browser must keep same-named
// titles with different ids apart.
makeTempDataDir("plekt-review-browser-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const ratings = await import("../server/src/utils/personalRatingRepository.js");
const { handlePersonalMedia } = await import("../server/src/routes/personal.js");

// The same module instance the page modules read.
const source = fs.readFileSync(new URL("../public/modules/personal-media.js", import.meta.url), "utf8");
const { state } = await import(`../public/modules/${source.match(/"\.\/(state\.js[^"]*)"/)[1]}`);
const { customListsForPersonalItem, getPersonalRating, isPersonalWatchlisted } = await import("../public/modules/personal-media.js");

test.after(() => db.close());

async function payload() {
  const capture = { body: null };
  const res = {
    status() { return this; },
    set() { return this; },
    send(value) { capture.body = JSON.parse(value); return this; },
  };
  await handlePersonalMedia({ method: "GET", body: undefined, query: {}, cookies: {}, get: (name) => (String(name).toLowerCase() === "x-api-key" ? AUTH.apiKey : "") }, res);
  return capture.body;
}

test("a film with other ids is not the listed one, whatever its name", () => {
  const listed = { media_type: "movie", media_key: "movie:tmdb:1091", title: "The Thing", tmdb_id: "1091" };
  const other = { media_type: "movie", title: "The Thing", tmdb_id: "60935", release_date: "2011-10-14" };
  state.personalWatchlist = [listed];
  state.personalLists = [{ id: "l", name: "L", items: [listed] }];
  assert.equal(isPersonalWatchlisted(other), false);
  assert.equal(customListsForPersonalItem(other).length, 0);
  assert.equal(isPersonalWatchlisted({ media_type: "movie", title: "The Thing", tmdb_id: "1091" }), true);
  // A record without ids, or with another kind of id, still matches by name.
  assert.equal(isPersonalWatchlisted({ media_type: "movie", title: "The Thing" }), true);
  assert.equal(isPersonalWatchlisted({ media_type: "movie", title: "The Thing", imdb_id: "tt0084787" }), true);
});

test("episode ratings of two shows of one name stay two, also with no cached metadata", async () => {
  for (const [id, rating] of [["121", 7], ["57243", 9]]) {
    ratings.upsertCanonicalPersonalRating({ media_type: "episode", title: "E1", show_title: "Doctor Who", show_tmdb_id: id, tmdb_id: id, season: 1, episode: 1 }, rating);
  }
  const rows = (await payload()).ratings;
  assert.deepEqual(rows.map((row) => row.show_tmdb_id).sort(), ["121", "57243"]);
  state.personalRatings = rows;
  const card = (id) => ({ media_type: "episode", show_title: "Doctor Who", show_tmdb_id: id, season: 1, episode: 1 });
  assert.equal(getPersonalRating(card("121")), 7);
  assert.equal(getPersonalRating(card("57243")), 9);
});
