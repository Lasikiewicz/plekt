// TMDB answers saved by title must never be used for another title.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tmdb-title-cache-");
const { db } = await import("../server/src/db.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { getCachedTmdbDetails, getTmdbDetails, searchTmdb, searchTmdbCollections } = await import("../server/src/utils/tmdbGateway.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
const originalFetch = globalThis.fetch;
let searches = [];
const IDS = { "Bão": 1, "Bảo": 2, "B O": 3 };
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const query = url.searchParams.get("query");
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  if (query !== null) { searches.push(query); return json({ results: [{ id: IDS[query] || 9, title: query, media_type: "movie" }] }); }
  const id = Number(url.pathname.match(/\/movie\/(\d+)/)?.[1]);
  return json({ id, title: Object.keys(IDS).find((title) => IDS[title] === id) || "", release_date: "2020-01-01" });
};
test.after(() => { globalThis.fetch = originalFetch; resetOutboundGovernor(); db.close(); });

for (const [name, search] of [["film", searchTmdb], ["collection", searchTmdbCollections]]) {
  test(`a ${name} search has its own saved answer in any script`, async () => {
    searches = [];
    const queries = ["東京物語", "七人の侍", "Сталкер", "!!!", "???", "Arrival"];
    for (const query of queries) assert.equal((await search({ query })).results[0].title, query);
    assert.deepEqual(searches, queries);
    assert.equal((await search({ query: "ARRIVAL!" })).results[0].title, "Arrival", "ASCII searches share answers as before");
    assert.equal((await search({ query: "七人の侍" })).results[0].title, "七人の侍");
    assert.deepEqual(searches, queries);
  });
}

test("an id saved for another title by an older version is not used", async () => {
  // Older versions reduced "Bão" and "Bảo" to "b o", the key "B O" has today.
  const before = db.prepare("SELECT COUNT(*) AS n FROM tmdb_metadata_cache WHERE id LIKE 'title_movie_%'").get().n;
  assert.equal(before, 0);
  assert.equal((await getTmdbDetails({ mediaType: "movie", title: "B O", light: true })).id, 3);
  const row = db.prepare("SELECT id FROM tmdb_metadata_cache WHERE id LIKE 'title_movie_%'").get();
  assert.ok(row);
  await getTmdbDetails({ mediaType: "movie", tmdbId: "1", light: true });
  db.prepare("UPDATE tmdb_metadata_cache SET tmdb_id = '1', title = 'Bão' WHERE id = ?").run(row.id);
  assert.notEqual(getCachedTmdbDetails({ mediaType: "movie", title: "B O" })?.id, 1);
  searches = [];
  assert.equal((await getTmdbDetails({ mediaType: "movie", title: "B O", light: true })).id, 3);
  assert.deepEqual(searches, ["B O"]);
  assert.equal(getCachedTmdbDetails({ mediaType: "movie", title: "B O" }).id, 3, "the pointer is saved again for this title");
});
