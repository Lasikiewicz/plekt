import assert from "node:assert/strict";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-playstate-snapshot-");
const { db } = await import("../server/src/db.js");
const { loadPlaystateSnapshot, playstateSnapshotSteps } = await import("../server/src/utils/playstateSnapshot.js");
const { createLoopPause, runToEnd } = await import("../server/src/utils/eventLoop.js");

const insert = db.prepare("INSERT INTO playstate (media_key, title, media_type, state, updated_at) VALUES (?, ?, 'movie', ?, ?)");
const key = (index) => `movie:${String(index).padStart(5, "0")}`;
function seed(count = 2_600) {
  db.prepare("DELETE FROM playstate").run();
  // Scattered times with many ties and some missing ones.
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) insert.run(key(index), `Film ${index}`, "watched", index % 50 ? (index * 7919) % 300 : null);
  })();
}
const expected = () => db.prepare("SELECT * FROM playstate ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC").all();
const stored = (rows) => rows.map(({ playstate_rowid: _rowid, ...row }) => row);

test("the paged snapshot matches the ordered whole-table read", async () => {
  seed();
  assert.deepEqual(stored(await loadPlaystateSnapshot()), expected());
  db.prepare("DELETE FROM playstate").run();
  assert.deepEqual(await loadPlaystateSnapshot(), []);
});

test("writes made between pages appear once and as they stand at the end", () => {
  seed();
  const steps = playstateSnapshotSteps();
  steps.next();
  db.prepare("UPDATE playstate SET state = 'unwatched', updated_at = 9999 WHERE media_key = ?").run(key(3));
  db.prepare("DELETE FROM playstate WHERE media_key = ?").run(key(4));
  // The change log names only the new key of a re-keyed row.
  db.prepare("UPDATE playstate SET media_key = 'movie:renamed' WHERE media_key = ?").run(key(5));
  db.prepare("INSERT OR REPLACE INTO playstate (media_key, title, media_type, state, updated_at) VALUES (?, 'Replaced', 'movie', 'watched', 5)").run(key(6));
  insert.run("movie:new", "New", "watched", 10_000);
  assert.deepEqual(stored(runToEnd(steps)), expected());
});

test("a snapshot is refused when the change log no longer reaches its start", () => {
  seed();
  const steps = playstateSnapshotSteps();
  steps.next();
  db.prepare("UPDATE playstate SET state = 'unwatched' WHERE media_key IN (?, ?)").run(key(1), key(2));
  db.prepare("DELETE FROM live_change_events WHERE id < (SELECT MAX(id) FROM live_change_events)").run();
  assert.equal(runToEnd(steps), null);
});

test("workers sharing one loop pause resume in separate event loop turns", async () => {
  const pause = createLoopPause(5);
  let itemsThisTurn = 0;
  let most = 0;
  let running = true;
  const tick = () => { itemsThisTurn = 0; if (running) setImmediate(tick); };
  const spend = (ms) => { const until = performance.now() + ms; while (performance.now() < until); };
  spend(6); // the first slice is already used up when the workers start
  setImmediate(tick);
  let left = 40;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (left > 0) {
      await pause();
      left -= 1;
      itemsThisTurn += 1;
      most = Math.max(most, itemsThisTurn);
      spend(6); // one item uses up the whole slice
    }
  }));
  running = false;
  assert.ok(most <= 2, `${most} items ran in one turn`);
});
