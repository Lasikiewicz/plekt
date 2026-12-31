import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";
import { addActiveRewatch, createHistoryFixture, readHistorySurfaces } from "./historyParityHelpers.js";

makeTempDataDir("history-cache-parity-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { historyCaches } = await import("../server/src/utils/historyCacheState.js");

test.after(() => db.close());

// Forgets everything held in memory, so the next reads start from the database.
function forgetCaches() {
  const caches = historyCaches();
  caches.historyCache = { version: null, rows: [] };
  bumpDataVersion("test rebuild");
}

const artworkIds = () => db.prepare("SELECT id FROM watch_history ORDER BY id LIMIT 200").pluck().all();

async function compareWithRebuild(label) {
  const warm = structuredClone(await readHistorySurfaces(repo, { artworkIds: artworkIds() }));
  forgetCaches();
  const rebuilt = structuredClone(await readHistorySurfaces(repo, { artworkIds: artworkIds() }));
  for (const [surface, expected] of Object.entries(rebuilt)) assert.deepEqual(warm[surface], expected, `${label}: ${surface}`);
  return warm;
}

for (const seed of [1, 2, 3]) {
  test(`warm caches answer like a build from scratch through random changes (seed ${seed})`, async () => {
    db.exec("DELETE FROM watch_history");
    const fixture = createHistoryFixture(db, seed);
    fixture.fill(150);
    await compareWithRebuild("start");
    const names = ["insert", "echo", "replay", "edit", "rematch", "unwatch", "delete", "binge", "vacuum", "replace"];
    for (let step = 0; step < 24; step += 1) {
      const applied = step < names.length ? [names[step]] : [fixture.pick(names), fixture.pick(names)];
      // Reading in between leaves warm caches of the state before each change.
      for (const name of applied) {
        fixture.changes[name]();
        bumpDataVersion("test change");
        await repo.queryWatchHistoryPreview({ limit: 120 });
      }
      await compareWithRebuild(`step ${step} (${applied.join(", ")})`);
    }
  });
}

test("rows on one date keep their order when one is edited after a VACUUM", async () => {
  db.exec("DELETE FROM watch_history");
  const insert = db.prepare("INSERT INTO watch_history (id, title, media_type, watched_at, source, sync_action, created_at, updated_at) VALUES (?, ?, 'movie', '2025-05-05T20:00:00.000Z', 'plex', 'watched', 1, 1)");
  for (let index = 1; index <= 9; index += 1) insert.run(`tie-${index}`, `Tie ${index}`);
  db.exec("DELETE FROM watch_history WHERE id IN ('tie-2', 'tie-3', 'tie-4', 'tie-6')");
  bumpDataVersion("test");
  const ids = async () => (await repo.getCachedHistory()).map((row) => row.id);
  assert.deepEqual(await ids(), ["tie-1", "tie-5", "tie-7", "tie-8", "tie-9"]);

  db.exec("VACUUM"); // may number the rows again
  db.exec("UPDATE watch_history SET title = 'Edited' WHERE id = 'tie-9'");
  bumpDataVersion("test");
  const warm = await ids();
  forgetCaches();
  assert.deepEqual(warm, await ids());
});

test("a long run keeps its full length and a show being rewatched is left out", async () => {
  db.exec("DELETE FROM watch_history");
  const fixture = createHistoryFixture(db, 9);
  fixture.changes.binge();
  bumpDataVersion("test");
  const before = await compareWithRebuild("long run");
  assert.equal(before.smallPreview.length, 24, "one run sends at most 24 entries");
  assert.equal(before.smallPreview[0].run_episode_total, 30);
  fixture.fill(80);
  addActiveRewatch(db);
  bumpDataVersion("test");
  const after = await compareWithRebuild("active rewatch");
  assert.equal(after.preview.some((row) => row.show_tmdb_id === "777"), false);
});

test("a write that lands during a build is in the next answer", async () => {
  db.exec("DELETE FROM watch_history");
  const fixture = createHistoryFixture(db, 12);
  fixture.fill(400);
  bumpDataVersion("test");
  const reads = [repo.queryWatchHistoryPreview({ limit: 120 }), repo.getCachedShows(), repo.getWatchStats(), repo.queryWatchHistory({ limit: 50 })];
  for (let index = 0; index < 20; index += 1) {
    fixture.changes[fixture.pick(["insert", "edit", "delete", "echo"])]();
    bumpDataVersion("test");
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(reads);
  await compareWithRebuild("after concurrent writes");
});

test("the History page's pictures are looked up by id, not by reading every episode", async (t) => {
  const ids = db.prepare("SELECT id FROM watch_history WHERE media_type = 'episode' LIMIT 40").pluck().all();
  const prepare = Database.prototype.prepare;
  const seen = [];
  t.mock.method(Database.prototype, "prepare", function record(sql) { seen.push(sql); return prepare.call(this, sql); });
  await repo.queryHistoryArtwork(ids);
  const sql = seen.find((entry) => /FROM watch_history WHERE id IN \(/.test(entry));
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...ids).map((step) => step.detail).join("; ");
  assert.match(plan, /\(id=\?\)/);
});
