import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-history-pagination-");

const repo = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");

async function insert(record) {
  const result = repo.insertWatchRecordSync(record);
  await repo.invalidateHistoryDerivedCaches("historyPaginationTest");
  return result.id;
}

test("flat history keeps global same-day collapsing while paging through indexed rows", async () => {
  const oldestSameDay = await insert({
    title: "Daily Repeat (2024)", media_type: "movie", tmdb_id: "daily-repeat",
    watched_at: "2026-08-10T09:00:00.000Z", source: "plex",
  });
  const latestSameDay = await insert({
    title: "Daily Repeat (2024)", media_type: "movie", tmdb_id: "daily-repeat",
    watched_at: "2026-08-10T21:00:00.000Z", source: "emby",
  });
  const nextDay = await insert({
    title: "Daily Repeat (2024)", media_type: "movie", tmdb_id: "daily-repeat",
    watched_at: "2026-08-11T08:00:00.000Z", source: "jellyfin",
  });
  const otherMovie = await insert({
    title: "Other Movie", media_type: "movie", tmdb_id: "other-movie",
    watched_at: "2026-08-12T08:00:00.000Z", source: "plex",
  });

  const firstPage = await repo.queryWatchHistory({ limit: 2, offset: 0, dedupe: false });
  const secondPage = await repo.queryWatchHistory({ limit: 2, offset: 2, dedupe: false });
  assert.deepEqual(firstPage.map((row) => row.id), [otherMovie, nextDay]);
  assert.deepEqual(secondPage.map((row) => row.id), [latestSameDay]);
  assert.ok(![...firstPage, ...secondPage].some((row) => row.id === oldestSameDay));
});

test("flat history applies search before same-day collapsing", async () => {
  const matchingOlder = await insert({
    title: "Search Repeat", media_type: "movie", tmdb_id: "search-repeat",
    watched_at: "2026-08-20T09:00:00.000Z", source: "plex",
  });
  await insert({
    title: "Search Repeat", media_type: "movie", tmdb_id: "search-repeat",
    watched_at: "2026-08-20T21:00:00.000Z", source: "emby",
  });

  const rows = await repo.queryWatchHistory({ search: "plex", limit: 20, offset: 0, dedupe: false });
  assert.ok(rows.some((row) => row.id === matchingOlder));
});

test("cursor traversal keeps ties and legacy null dates stable and expires after a write", async () => {
  const rows = [
    ["test-tie-a", "2026-08-30T09:00:00.000Z"],
    ["test-tie-b", "2026-08-30T09:00:00.000Z"],
    ["test-tie-c", "2026-08-30T09:00:00.000Z"],
    ["test-null-a", null],
    ["test-null-b", null],
  ];
  const add = db.prepare("INSERT INTO watch_history(id, title, title_lower, media_type, watched_at, source) VALUES (?, ?, ?, 'movie', ?, 'plex')");
  for (const [id, at] of rows) add.run(id, `Cursor fixture ${id}`, `cursor fixture ${id}`, at);

  const params = { limit: 3, search: "cursor fixture", mediaType: "movie", dedupe: false };
  const first = await repo.queryWatchHistory({ ...params, page: {} });
  const behind = await repo.queryWatchHistory({ ...params, page: { version: first.version, after: first.after } });
  const last = await repo.queryWatchHistory({ ...params, page: { version: behind.version, after: behind.after } });
  assert.deepEqual([...first.history, ...behind.history, ...last.history].map(({ id }) => id), [
    "test-tie-c", "test-tie-b", "test-tie-a", "test-null-b", "test-null-a",
  ]);
  assert.equal(last.hasMore, false);
  db.prepare("UPDATE watch_history SET watched_at = ? WHERE id = ?").run("2026-08-31T09:00:00.000Z", "test-tie-a");
  assert.deepEqual(await repo.queryWatchHistory({ ...params, page: { version: first.version, after: first.after } }), { restart: true });
});

test("cursor mode collapses each day across page boundaries and searches before choosing its winner", async () => {
  const options = { limit: 2, search: "plex", dedupe: false, page: {} };
  const flat = await repo.queryWatchHistory({ search: "plex", dedupe: false, limit: 50 });
  const ids = [];
  let page;
  do {
    page = await repo.queryWatchHistory(options);
    ids.push(...page.history.map(({ id }) => id));
    options.page = { version: page.version, after: page.after };
  } while (page.hasMore);
  assert.deepEqual([...ids].sort(), flat.map(({ id }) => id).sort());
});
