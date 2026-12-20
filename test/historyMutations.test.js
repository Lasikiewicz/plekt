import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-mutations-");
const { db } = await import("../server/src/db.js");
const { insertWatchRecordSync, upsertPlaystateSync, deleteMediaByWatchId } =
  await import("../server/src/utils/dataRepo.js");

test("deleting a movie removes its rewatches and playstate but preserves a namesake", async () => {
  function watch(tmdb_id, day) {
    const row = { title: "Namesake", media_type: "movie", tmdb_id, watched_at: "2025-02-0" + day + "T12:00:00Z" };
    const { id, record } = insertWatchRecordSync(row);
    upsertPlaystateSync(record);
    return id;
  }
  const first = watch("501", 1);
  watch("501", 2);
  const other = watch("502", 3);
  const states = () => db.prepare("SELECT tmdb_id FROM playstate ORDER BY tmdb_id").all().map(row => String(row.tmdb_id));
  assert.deepEqual(states(), ["501", "502"]);
  const options = { skipInvalidate: true };
  assert.deepEqual(await deleteMediaByWatchId(first, options), { found: true, deleted: 2, title: "Namesake" });
  assert.deepEqual(states(), ["502"]);
  assert.deepEqual(db.prepare("SELECT id FROM watch_history").all().map(row => row.id), [other]);
  assert.deepEqual(await deleteMediaByWatchId(first, options), { found: false, deleted: 0 });
});
