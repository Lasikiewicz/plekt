import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-inserts-");
const { db } = await import("../server/src/db.js");
const { batchInsertWatchRecords, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");

test("a failed second insert rolls back the first and leaves the batch retryable", async () => {
  const rows = ["First movie", "Second movie"].map((title, index) => ({
    title,
    media_type: "movie",
    tmdb_id: String(9001 + index),
    watched_at: "2025-01-02T03:04:05.000Z",
  }));
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n;
  // Raised by the second row's own insert, with the first already in the transaction.
  db.exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON watch_history
    WHEN NEW.title = 'Second movie' AND (SELECT COUNT(*) FROM watch_history) = 1
    BEGIN SELECT RAISE(ABORT, 'second record failed'); END`);
  await assert.rejects(batchInsertWatchRecords(rows, { prefetch: false }), /second record failed/);
  db.exec("DROP TRIGGER refuse_second");
  assert.equal(count(), 0);
  const retry = await batchInsertWatchRecords(rows, { prefetch: false });
  assert.equal(retry.inserted, 2);
  assert.equal(count(), 2);
  const repeat = await batchInsertWatchRecords(rows, { prefetch: false });
  assert.equal(repeat.skipped, 2);
  assert.equal(count(), 2);
});

const films = (from, count) => Array.from({ length: count }, (_, index) => ({
  title: `Batch film ${from + index}`, media_type: "movie", tmdb_id: String(from + index), watched_at: "2025-03-04T05:06:07.000Z",
}));
// Every look at the clock is far past the last one, so the import gives way at each pause.
const alwaysPause = (t) => { let clock = 0; t.mock.method(performance, "now", () => (clock += 1000)); };
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("an episode without a show name takes the one its own import stores", async () => {
  const play = (title, tmdb) => ({ title, media_type: "episode", tmdb_id: tmdb, watched_at: "2025-02-03T04:05:06.000Z" });
  await batchInsertWatchRecords([play("Named Show - S01E01", "7777"), play("Unknown Show - S01E02", "7777")], { prefetch: false });
  assert.deepEqual(db.prepare("SELECT show_title FROM watch_history WHERE tmdb_id = '7777' ORDER BY rowid").pluck().all(), ["Named Show", "Named Show"]);
});

test("only storing the rows happens under the write lock", async () => {
  // Telemetry is worked out per row before the transaction, so none of it is asked for inside.
  let inside = 0;
  const result = await batchInsertWatchRecords(films(40_000, 20), { prefetch: false, telemetryForRecord() { inside += Number(db.inTransaction); return "Origin: test\nDispatch status: settled\nDetails: kept"; } });
  assert.equal(result.inserted, 20);
  assert.equal(inside, 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history WHERE title LIKE 'Batch film 400%' AND sync_dispatch_telemetry LIKE '%settled%'").pluck().get(), 20);
});

test("other work runs while a large import is prepared and followed up", async (t) => {
  alwaysPause(t);
  let done = false;
  let turnsBeforeRows = 0;
  let turnsAfterRows = 0;
  const importing = batchInsertWatchRecords(films(20_000, 40), { prefetch: false }).finally(() => { done = true; });
  const stored = db.prepare("SELECT COUNT(*) FROM watch_history WHERE title LIKE 'Batch film 200%'").pluck();
  while (!done) {
    await turn();
    const count = stored.get();
    assert.ok(count === 0 || count === 40, "the rows are stored in one step");
    if (count) turnsAfterRows += 1; else turnsBeforeRows += 1;
  }
  assert.equal((await importing).inserted, 40);
  assert.ok(turnsBeforeRows > 5, `${turnsBeforeRows} turns before the rows`);
  assert.ok(turnsAfterRows > 5, `${turnsAfterRows} turns after the rows`);
});

test("an unwatch or a deletion made while an import is followed up is kept", async (t) => {
  alwaysPause(t);
  const records = films(21_000, 30);
  const last = records.at(-1);
  const removed = records.at(-2);
  let done = false;
  const importing = batchInsertWatchRecords(records, { prefetch: false }).finally(() => { done = true; });
  const row = db.prepare("SELECT id FROM watch_history WHERE title = ?");
  while (!row.get(last.title)) await turn();
  await upsertPlaystateForMedia({ type: "movie", title: last.title, ids: { tmdb: last.tmdb_id }, source: "manual" }, "unwatched", undefined, { skipInvalidate: true });
  db.prepare("DELETE FROM watch_history WHERE title = ?").run(removed.title);
  assert.equal(done, false, "made before the import ended");
  await importing;
  const state = db.prepare("SELECT state FROM playstate WHERE title = ?");
  assert.equal(state.get(records[0].title).state, "watched");
  assert.equal(state.get(last.title).state, "unwatched");
  assert.equal(state.get(removed.title), undefined);
});

test("a title marked unwatched while its import is prepared is imported as history only", async (t) => {
  alwaysPause(t);
  const records = films(22_000, 30);
  const importing = batchInsertWatchRecords(records, { prefetch: false });
  for (let turns = 0; turns < 12; turns += 1) await turn();
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history WHERE title LIKE 'Batch film 220%'").pluck().get(), 0);
  await upsertPlaystateForMedia({ type: "movie", title: records[0].title, ids: { tmdb: records[0].tmdb_id }, source: "manual" }, "unwatched", undefined, { skipInvalidate: true });
  assert.equal((await importing).inserted, 30);
  assert.equal(db.prepare("SELECT state FROM playstate WHERE title = ?").pluck().get(records[0].title), "unwatched");
  assert.match(db.prepare("SELECT sync_dispatch_telemetry FROM watch_history WHERE title = ?").pluck().get(records[0].title), /Imported as history only/);
});

test("two imports of the same plays at once store them once", async (t) => {
  alwaysPause(t);
  const records = films(23_000, 25);
  const results = await Promise.all([batchInsertWatchRecords(records, { prefetch: false }), batchInsertWatchRecords(records, { prefetch: false })]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history WHERE title LIKE 'Batch film 230%'").pluck().get(), 25);
  assert.equal(results[0].inserted + results[1].inserted, 25);
  assert.equal(results[0].skipped + results[1].skipped, 25);
});
