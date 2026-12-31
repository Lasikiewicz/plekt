import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-pending-retry-batch-");
const { nextRetryBatch } = await import("../server/src/utils/pendingRetryBatch.js");
const { dispatchGroupsForRows, dispatchGroupsForRowsYielding } = await import("../server/src/utils/dataRepo.js");

let seed = 7;
const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) / 2 ** 24; };

// The rule as a plain sort of every due row: other changes, then imports, then
// rows a library check put off, longest due first.
function bySorting(rows, bulk, { size, due, deferrals }) {
  const tier = (row) => (deferrals.has(row.id) ? 2 : bulk[rows.indexOf(row)] ? 1 : 0);
  return rows.filter(due).sort((a, b) => tier(a) - tier(b)
    || (tier(a) === 2 ? deferrals.get(a.id).retry_at - deferrals.get(b.id).retry_at : 0)).slice(0, size);
}

test("the batch is the first rows of the full sending order", () => {
  for (let round = 0; round < 300; round += 1) {
    const rows = Array.from({ length: Math.floor(random() * 60) }, (_, i) => ({ id: `r${i}`, due: random() < 0.8 }));
    const share = random();
    const bulk = rows.map(() => (random() < share ? 1 : 0));
    const deferrals = new Map(rows.filter(() => random() < 0.2).map((row) => [row.id, { retry_at: Math.floor(random() * 4) }]));
    const options = { size: 15, due: (row) => row.due, deferrals };
    assert.deepEqual(nextRetryBatch({ rows, bulk }, options), bySorting(rows, bulk, options));
  }
});

test("groups worked out with pauses are the groups worked out at once", async () => {
  const history = Array.from({ length: 1_500 }, (_, i) => (i % 3
    ? { id: `e${i}`, media_type: "episode", title: `Show ${i % 40} - S01E0${i % 5}`, show_title: `Show ${i % 40}`, season: 1, episode: i % 5, tvdb_id: i % 7 ? String(100 + (i % 40)) : "", watched_at: new Date(1.7e12 + (i % 11) * 60_000).toISOString() }
    : { id: `m${i}`, media_type: "movie", title: `Film ${i % 50}`, imdb_id: i % 2 ? `tt${i % 50}` : "", tmdb_id: i % 5 ? String(i % 50) : "", watched_at: new Date(1.7e12 + (i % 11) * 60_000).toISOString() }));
  for (const pick of [() => true, (row) => row.media_type === "movie", (row) => row.media_type === "episode"]) {
    const batch = history.filter(pick).filter((_, i) => i % 4 === 0);
    const groups = await dispatchGroupsForRowsYielding(batch, history);
    assert.ok(groups.length > 1 && groups.length < batch.length);
    assert.deepEqual(groups, dispatchGroupsForRows(batch, history));
  }
});
