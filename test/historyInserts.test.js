import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-inserts-");
const { db } = await import("../server/src/db.js");
const { batchInsertWatchRecords } = await import("../server/src/utils/dataRepo.js");

test("a failed second insert rolls back the first and leaves the batch retryable", async () => {
  const rows = ["First movie", "Second movie"].map((title, index) => ({
    title,
    media_type: "movie",
    tmdb_id: String(9001 + index),
    watched_at: "2025-01-02T03:04:05.000Z",
  }));
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n;
  let calls = 0;
  await assert.rejects(batchInsertWatchRecords(rows, {
    prefetch: false,
    telemetryForRecord() {
      if (++calls === 2) {
        assert.equal(count(), 1);
        throw new Error("second record failed");
      }
    },
  }), /second record failed/);
  assert.equal(count(), 0);
  const retry = await batchInsertWatchRecords(rows, { prefetch: false });
  assert.equal(retry.inserted, 2);
  assert.equal(count(), 2);
  const repeat = await batchInsertWatchRecords(rows, { prefetch: false });
  assert.equal(repeat.skipped, 2);
  assert.equal(count(), 2);
});
