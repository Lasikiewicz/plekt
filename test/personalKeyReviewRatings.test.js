import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

// Review of items 196 and 202, finding 1: a rating scan must keep the episode
// ratings of two same-named shows apart.
makeTempDataDir("plekt-review-ratings-");

const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/personalRatingRepository.js");
const sync = await import("../server/src/utils/personalRatingSync.js");

const config = {
  emby: { baseUrl: "https://emby.example.test", apiKey: "key", userId: "user" },
  jellyfin: { baseUrl: "https://jellyfin.example.test", apiKey: "key", userId: "user" },
  ratingSync: { enabled: true, providers: { emby: "bidirectional", jellyfin: "bidirectional" } },
};
const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; db.close(); });
test.beforeEach(() => {
  for (const table of ["personal_ratings", "personal_rating_sources", "personal_rating_sync_queue", "personal_rating_sync_runs"]) db.exec(`DELETE FROM ${table}`);
});

const episode = (itemId, show, showId, rating) => ({
  Id: itemId, Name: "Pilot", Type: "Episode", SeriesName: show,
  SeriesProviderIds: showId ? { Tmdb: showId } : {}, ParentIndexNumber: 1, IndexNumber: 1, UserData: { Rating: rating },
});

async function scan(items) {
  globalThis.fetch = async () => new Response(JSON.stringify({ Items: items, TotalRecordCount: items.length }), { headers: { "Content-Type": "application/json" } });
  const result = await sync.runRatingSync({ providers: ["emby"], config, mode: "import", drain: false });
  return result.providers[0];
}
const ratings = () => db.prepare("SELECT media_key, rating FROM personal_ratings ORDER BY media_key").all().map((row) => `${row.media_key}=${row.rating}`);
const sources = () => repo.listRatingSourceRows("emby").filter((row) => row.remote_state === "rated")
  .map((row) => `${row.media_key}:${row.media.show_tmdb_id}=${row.remote_rating}`).sort();
const unrates = () => repo.listPersonalRatingQueue().filter((row) => row.desired_state === "unrated");

for (const name of ["東京ラブストーリー", "Doctor Who"]) {
  const first = () => episode("a", name, "111", 8);
  const second = () => episode("b", name, "222", 6);

  test(`an unchanged scan of two shows named ${name} changes and sends nothing`, async () => {
    await scan([first(), second()]);
    assert.deepEqual(ratings(), ["episode:tmdb:111:s1e1=8", "episode:tmdb:222:s1e1=6"]);
    db.exec("DELETE FROM personal_rating_sync_queue");
    for (const items of [[first(), second()], [second(), first()]]) {
      const result = await scan(items);
      assert.equal(result.cleared, 0);
      assert.equal(result.queued, 0);
      assert.deepEqual(ratings(), ["episode:tmdb:111:s1e1=8", "episode:tmdb:222:s1e1=6"]);
      assert.deepEqual(sources(), ["episode:tmdb:111:s1e1:111=8", "episode:tmdb:222:s1e1:222=6"]);
    }
  });

  test(`a new rating of another show named ${name} does not take the first one's place`, async () => {
    await scan([first()]);
    await scan([second(), first()]);
    assert.deepEqual(ratings(), ["episode:tmdb:111:s1e1=8", "episode:tmdb:222:s1e1=6"]);
    assert.deepEqual(unrates(), []);
  });
}

test("the rating removed on one show is cleared there, not moved to its namesake", async () => {
  await scan([episode("a", "Doctor Who", "111", 8)]);
  await scan([episode("b", "Doctor Who", "222", 6)]);
  assert.deepEqual(ratings(), ["episode:tmdb:222:s1e1=6"]);
  assert.deepEqual(sources(), ["episode:tmdb:222:s1e1:222=6"]);
});

test("one server item matched to other show ids stays one rating, as in 2.8.0", async () => {
  await scan([episode("a", "Doctor Who", "111", 8)]);
  db.exec("DELETE FROM personal_rating_sync_queue");
  const result = await scan([episode("a", "Doctor Who", "222", 8)]);
  assert.equal(result.cleared, 0);
  assert.equal(result.queued, 0);
  assert.deepEqual(ratings(), ["episode:tmdb:111:s1e1=8"]);
});

test("a record without ids that could be either show changes neither", async () => {
  await scan([episode("a", "Doctor Who", "111", 8), episode("b", "Doctor Who", "222", 6)]);
  db.exec("DELETE FROM personal_rating_sync_queue");
  const result = await scan([episode("c", "Doctor Who", "", 3)]);
  assert.equal(result.cleared, 0);
  assert.equal(result.queued, 0);
  assert.deepEqual(ratings(), ["episode:tmdb:111:s1e1=8", "episode:tmdb:222:s1e1=6"]);
  assert.deepEqual(sources(), ["episode:tmdb:111:s1e1:111=8", "episode:tmdb:222:s1e1:222=6"]);
});
