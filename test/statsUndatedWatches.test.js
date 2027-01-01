import assert from "node:assert/strict";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-stats-undated-");

const { db, bumpDataVersion } = await import("../server/src/db.js");
const { buildWatchStatsReference, getCachedHistory, getWatchStats } = await import("../server/src/utils/dataRepo.js");

const insert = db.prepare(`INSERT INTO watch_history
  (id, title, media_type, watched_at, source, tmdb_id, poster_url, sync_action, media_key, created_at, updated_at)
  VALUES (@id, @id, 'movie', @at, 'plex', @id, '/poster.jpg', 'watched', @id, 100, 100)`);

function add(id, at) {
  insert.run({ id, at });
  bumpDataVersion("stats-test-insert", { adoptTrigger: true });
}

async function assertUndatedLeftOutOfDates(total) {
  const stats = await getWatchStats();
  assert.deepEqual(stats, await buildWatchStatsReference());
  assert.equal(stats.totalWatches, total);
  assert.equal(stats.reports.all.total, total);
  assert.deepEqual(stats.monthlyActivity, [{ month: "2025-03", count: 1 }, { month: "2026-02", count: 1 }]);
  assert.deepEqual(stats.reports.months.map((report) => report.period), ["2026-02", "2025-03"]);
  assert.deepEqual(stats.reports.years.map((report) => report.period), ["2026", "2025"]);
  assert.equal(stats.firstWatch, "2025-03-01T12:00:00Z");
  assert.equal(stats.lastWatch, "2026-02-01T12:00:00Z");
  assert.equal(stats.reports.all.firstPlay.latestWatch, "2025-03-01T12:00:00Z");
  assert.equal(stats.reports.all.lastPlay.latestWatch, "2026-02-01T12:00:00Z");
}

test("watches with no known date count in totals but in no month, year or first and last play", async () => {
  add("march", "2025-03-01T12:00:00Z");
  add("february", "2026-02-01T12:00:00Z");
  add("empty-date", "");
  await assertUndatedLeftOutOfDates(3);
  add("no-date", null);
  add("no-date-2", null);
  await assertUndatedLeftOutOfDates(5);
  // Rows added to an already loaded history keep the database's newest-first order.
  assert.deepEqual((await getCachedHistory()).slice(0, 2).map((row) => row.id), ["february", "march"]);
});
