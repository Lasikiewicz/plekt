import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-history-search-responsive-");

const repo = await import("../server/src/utils/dataRepo.js");
const { db, bumpDataVersion, getDataVersion } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { isAbortError } = await import("../server/src/utils/historySearch.js");

async function insert(record) {
  const result = repo.insertWatchRecordSync(record);
  await repo.invalidateHistoryDerivedCaches("historySearchResponsiveTest");
  return result.id;
}

test("search parity across chunk boundaries: no match, common, telemetry, wildcards vs literal JS, case, punctuation, Unicode, NULL dates", async () => {
  const ids = {};
  ids.percentTitle = await insert({
    title: "100% Pure Noir",
    media_type: "movie",
    tmdb_id: "sr-1",
    watched_at: "2026-09-10T10:00:00.000Z",
    source: "plex",
    sync_dispatch_telemetry: "Dispatch status: success token-alpha",
  });
  ids.underscoreTitle = await insert({
    title: "Agent_007: Casino-Royale!",
    media_type: "movie",
    tmdb_id: "sr-2",
    watched_at: "2026-09-09T10:00:00.000Z",
    source: "emby",
    sync_dispatch_telemetry: "Dispatch status: success token-beta",
  });
  ids.wildcardBait = await insert({
    title: "AgentX007 Other",
    media_type: "movie",
    tmdb_id: "sr-3",
    watched_at: "2026-09-08T10:00:00.000Z",
    source: "jellyfin",
    sync_dispatch_telemetry: "Dispatch status: queued",
  });
  ids.unicodeTitle = await insert({
    title: "Café Society 日本語 Naïve",
    media_type: "movie",
    tmdb_id: "sr-4",
    watched_at: "2026-09-07T10:00:00.000Z",
    source: "plex",
    sync_dispatch_telemetry: "Dispatch status: unicode-ok",
  });
  ids.sameDayOlder = await insert({
    title: "Same Day Search",
    media_type: "movie",
    tmdb_id: "sr-5",
    watched_at: "2026-09-06T08:00:00.000Z",
    source: "plex",
    sync_dispatch_telemetry: "Dispatch status: older-day-hit",
  });
  ids.sameDayNewer = await insert({
    title: "Same Day Search",
    media_type: "movie",
    tmdb_id: "sr-5",
    watched_at: "2026-09-06T20:00:00.000Z",
    source: "emby",
    sync_dispatch_telemetry: "Dispatch status: newer-day-hit",
  });

  // Legacy rows with NULL watched_at to test non-null -> null phase transitions.
  const insertRaw = db.prepare(`
    INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, media_key, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    VALUES (?, ?, ?, 'movie', NULL, 'plex', ?, ?, 'watched', ?, ?, ?)
  `);
  insertRaw.run("sr-null-a", "Null Date Noir A", "null date noir a", "sr-n1", "movie:none:none:tmdb:sr-n1", "Dispatch status: null-hit", 1000, 1000);
  insertRaw.run("sr-null-b", "Null Date Noir B", "null date noir b", "sr-n2", "movie:none:none:tmdb:sr-n2", "Dispatch status: null-hit", 1000, 1000);
  bumpDataVersion("null-seed");

  // 1. No match across multiple tiny chunks
  const noMatchCursor = await repo.queryWatchHistory({ search: "zz-no-match-anywhere", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  assert.deepEqual(noMatchCursor.history, []);
  assert.equal(noMatchCursor.hasMore, false);
  const noMatchOffset = await repo.queryWatchHistory({ search: "zz-no-match-anywhere", dedupe: false, limit: 10, offset: 0, chunkSize: 2 });
  assert.deepEqual(noMatchOffset, []);
  const noMatchDedupe = await repo.queryWatchHistory({ search: "zz-no-match-anywhere", dedupe: true, limit: 10, offset: 0, chunkSize: 2 });
  assert.deepEqual(noMatchDedupe, []);

  // 2. Mixed case + NULL date ordering across tiny chunks (chunkSize: 2 vs 100)
  const noirSmall = await repo.queryWatchHistory({ search: "nOiR", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const noirLarge = await repo.queryWatchHistory({ search: "nOiR", dedupe: false, limit: 10, page: {}, chunkSize: 100 });
  assert.deepEqual(noirSmall.history.map((r) => r.id), noirLarge.history.map((r) => r.id));
  assert.deepEqual(noirSmall.history.map((r) => r.id), [ids.percentTitle, "sr-null-b", "sr-null-a"]);

  const noirOffsetSmall = await repo.queryWatchHistory({ search: "nOiR", dedupe: false, limit: 10, offset: 0, chunkSize: 2 });
  assert.deepEqual(noirOffsetSmall.map((r) => r.id), [ids.percentTitle, "sr-null-b", "sr-null-a"]);

  // 3. Telemetry matching across both SQL and JS paths
  const telemetrySql = await repo.queryWatchHistory({ search: "token-beta", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const telemetryJs = await repo.queryWatchHistory({ search: "token-beta", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(telemetrySql.history.map((r) => r.id), [ids.underscoreTitle]);
  assert.deepEqual(telemetryJs.map((r) => r.id), [ids.underscoreTitle]);

  // 4. SQL LIKE wildcards (%) and (_) stay wildcards in SQL (!dedupe) and literal in JS (dedupe)
  const underscoreSql = await repo.queryWatchHistory({ search: "agent_007", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const underscoreJs = await repo.queryWatchHistory({ search: "agent_007", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(underscoreSql.history.map((r) => r.id), [ids.underscoreTitle, ids.wildcardBait]);
  assert.deepEqual(underscoreJs.map((r) => r.id), [ids.underscoreTitle]);

  const percentSql = await repo.queryWatchHistory({ search: "100%noir", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const percentJs = await repo.queryWatchHistory({ search: "100%noir", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(percentSql.history.map((r) => r.id), [ids.percentTitle]);
  assert.deepEqual(percentJs.map((r) => r.id), []);

  const literalPercentJs = await repo.queryWatchHistory({ search: "100%", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(literalPercentJs.map((r) => r.id), [ids.percentTitle]);

  // 5. Punctuation and Unicode
  const punctSql = await repo.queryWatchHistory({ search: "casino-royale!", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const punctJs = await repo.queryWatchHistory({ search: "casino-royale!", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(punctSql.history.map((r) => r.id), [ids.underscoreTitle]);
  assert.deepEqual(punctJs.map((r) => r.id), [ids.underscoreTitle]);

  const unicodeSql = await repo.queryWatchHistory({ search: "日本語", dedupe: false, limit: 10, page: {}, chunkSize: 2 });
  const unicodeJs = await repo.queryWatchHistory({ search: "日本語", dedupe: true, limit: 10, chunkSize: 2 });
  assert.deepEqual(unicodeSql.history.map((r) => r.id), [ids.unicodeTitle]);
  assert.deepEqual(unicodeJs.map((r) => r.id), [ids.unicodeTitle]);

  // 6. Same-day collapsing across chunk boundaries + cursor paging
  const sameDay = await repo.queryWatchHistory({ search: "same day search", dedupe: false, limit: 10, page: {}, chunkSize: 1 });
  assert.deepEqual(sameDay.history.map((r) => r.id), [ids.sameDayNewer]);
  const sameDayOlderOnly = await repo.queryWatchHistory({ search: "older-day-hit", dedupe: false, limit: 10, page: {}, chunkSize: 1 });
  assert.deepEqual(sameDayOlderOnly.history.map((r) => r.id), [ids.sameDayOlder]);

  // 7. Full cursor paging with chunkSize: 2 matches single-chunk flat query
  const allPaged = [];
  let cursorPage = {};
  for (;;) {
    const res = await repo.queryWatchHistory({ search: "plex", dedupe: false, limit: 3, page: cursorPage, chunkSize: 2 });
    allPaged.push(...res.history.map((r) => r.id));
    if (!res.hasMore) break;
    cursorPage = { version: res.version, after: res.after };
  }
  const fullFlat = await repo.queryWatchHistory({ search: "plex", dedupe: false, limit: 50, page: {}, chunkSize: 100 });
  assert.deepEqual(allPaged, fullFlat.history.map((r) => r.id));
});

test("mid-scan cancellation aborts no-match scans promptly across cursor, offset, and deduped paths", async () => {
  // Pre-aborted signal rejects immediately.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => repo.queryWatchHistory({ search: "zz-never", dedupe: false, limit: 10, page: {}, signal: preAborted.signal }),
    (err) => isAbortError(err),
  );

  // Cursor no-match scan aborted after chunk 2 stops before scanning remaining chunks.
  const cursorAbort = new AbortController();
  let cursorChunks = 0;
  await assert.rejects(
    () => repo.queryWatchHistory({
      search: "zz-never-matches-anything",
      dedupe: false,
      limit: 10,
      page: {},
      chunkSize: 2,
      signal: cursorAbort.signal,
      onChunk: ({ chunkIndex }) => {
        cursorChunks = chunkIndex;
        if (chunkIndex === 2) cursorAbort.abort();
      },
    }),
    (err) => isAbortError(err),
  );
  assert.equal(cursorChunks, 2);

  // Verify SQLite snapshot was released cleanly by writing immediately after abort.
  const afterAbortId = await insert({
    title: "Post Abort Write",
    media_type: "movie",
    tmdb_id: "sr-post-abort",
    watched_at: "2026-09-11T10:00:00.000Z",
    source: "plex",
  });
  assert.ok(afterAbortId);

  // Offset no-match scan aborted mid-scan.
  const offsetAbort = new AbortController();
  let offsetChunks = 0;
  await assert.rejects(
    () => repo.queryWatchHistory({
      search: "zz-never-matches-anything",
      dedupe: false,
      limit: 10,
      offset: 0,
      chunkSize: 2,
      signal: offsetAbort.signal,
      onChunk: ({ chunkIndex }) => {
        offsetChunks = chunkIndex;
        if (chunkIndex === 2) offsetAbort.abort();
      },
    }),
    (err) => isAbortError(err),
  );
  assert.equal(offsetChunks, 2);

  // Deduped JS no-match scan aborted mid-scan.
  const dedupeAbort = new AbortController();
  let dedupeChunks = 0;
  await assert.rejects(
    () => repo.queryWatchHistory({
      search: "zz-never-matches-anything",
      dedupe: true,
      limit: 10,
      offset: 0,
      chunkSize: 2,
      signal: dedupeAbort.signal,
      onChunk: ({ chunkIndex }) => {
        dedupeChunks = chunkIndex;
        if (chunkIndex === 2) dedupeAbort.abort();
      },
    }),
    (err) => isAbortError(err),
  );
  assert.equal(dedupeChunks, 2);
});

test("version change mid-scan restarts cursor paging and retries offset and deduped scans consistently", async () => {
  // Cursor mode: version change mid-scan returns { restart: true }.
  let mutatedCursor = false;
  const cursorRes = await repo.queryWatchHistory({
    search: "zz-version-race",
    dedupe: false,
    limit: 10,
    page: {},
    chunkSize: 2,
    onChunk: ({ chunkIndex }) => {
      if (chunkIndex === 1 && !mutatedCursor) {
        mutatedCursor = true;
        repo.insertWatchRecordSync({
          title: "Version Race Cursor Hit",
          media_type: "movie",
          tmdb_id: "sr-race-cursor",
          watched_at: "2026-09-12T10:00:00.000Z",
          source: "plex",
        });
        bumpDataVersion("mid-scan-cursor-race");
      }
    },
  });
  assert.deepEqual(cursorRes, { restart: true });

  // Offset mode: version change mid-scan restarts and sees the newly inserted row.
  let mutatedOffset = false;
  const offsetRes = await repo.queryWatchHistory({
    search: "unique-offset-race-token",
    dedupe: false,
    limit: 10,
    offset: 0,
    chunkSize: 2,
    onChunk: ({ chunkIndex }) => {
      if (chunkIndex === 1 && !mutatedOffset) {
        mutatedOffset = true;
        repo.insertWatchRecordSync({
          title: "Offset Race Movie",
          media_type: "movie",
          tmdb_id: "sr-race-offset",
          watched_at: "2026-09-13T10:00:00.000Z",
          source: "plex",
          sync_dispatch_telemetry: "unique-offset-race-token",
        });
        bumpDataVersion("mid-scan-offset-race");
      }
    },
  });
  assert.equal(offsetRes.length, 1);
  assert.equal(offsetRes[0].title, "Offset Race Movie");

  // Deduped JS mode: version change mid-scan restarts and sees the newly inserted row.
  let mutatedDedupe = false;
  const dedupeRes = await repo.queryWatchHistory({
    search: "unique-dedupe-race-token",
    dedupe: true,
    limit: 10,
    offset: 0,
    chunkSize: 2,
    onChunk: ({ chunkIndex }) => {
      if (chunkIndex === 1 && !mutatedDedupe) {
        mutatedDedupe = true;
        repo.insertWatchRecordSync({
          title: "Dedupe Race Movie",
          media_type: "movie",
          tmdb_id: "sr-race-dedupe",
          watched_at: "2026-09-14T10:00:00.000Z",
          source: "plex",
          sync_dispatch_telemetry: "unique-dedupe-race-token",
        });
        bumpDataVersion("mid-scan-dedupe-race");
      }
    },
  });
  assert.equal(dedupeRes.length, 1);
  assert.equal(dedupeRes[0].title, "Dedupe Race Movie");
});

test("per-user search isolation holds at equal history versions across cursor, offset, and deduped modes", async () => {
  const tenantDir = path.join(dataDir, "users", "tenant-search-iso");
  fs.mkdirSync(tenantDir, { recursive: true });
  const runTenant = (fn) => runWithUserContext({ name: "tenant-search-iso", dataDir: tenantDir, role: "user" }, fn);

  const adminId = await insert({
    title: "Shared Search Term Admin Only",
    media_type: "movie",
    tmdb_id: "iso-admin-1",
    watched_at: "2026-09-15T10:00:00.000Z",
    source: "plex",
  });

  const tenantId = await runTenant(async () => {
    const res = repo.insertWatchRecordSync({
      title: "Shared Search Term Tenant Only",
      media_type: "movie",
      tmdb_id: "iso-tenant-1",
      watched_at: "2026-09-15T10:00:00.000Z",
      source: "plex",
    });
    await repo.invalidateHistoryDerivedCaches("tenantSeed");
    return res.id;
  });

  // Level admin and tenant to the exact same history version number.
  const adminVer = getDataVersion({ fresh: true });
  const tenantVer = runTenant(() => getDataVersion({ fresh: true }));
  const targetVer = Math.max(adminVer, tenantVer);
  while (getDataVersion({ fresh: true }) < targetVer) bumpDataVersion("level-admin");
  runTenant(() => {
    while (getDataVersion({ fresh: true }) < targetVer) bumpDataVersion("level-tenant");
  });
  assert.equal(getDataVersion({ fresh: true }), runTenant(() => getDataVersion({ fresh: true })));

  const adminCursor = await repo.queryWatchHistory({ search: "shared search term", dedupe: false, limit: 10, page: {}, chunkSize: 1 });
  const tenantCursor = await runTenant(() => repo.queryWatchHistory({ search: "shared search term", dedupe: false, limit: 10, page: {}, chunkSize: 1 }));
  assert.deepEqual(adminCursor.history.map((r) => r.id), [adminId]);
  assert.deepEqual(tenantCursor.history.map((r) => r.id), [tenantId]);

  const adminDedupe = await repo.queryWatchHistory({ search: "shared search term", dedupe: true, limit: 10, chunkSize: 1 });
  const tenantDedupe = await runTenant(() => repo.queryWatchHistory({ search: "shared search term", dedupe: true, limit: 10, chunkSize: 1 }));
  assert.deepEqual(adminDedupe.map((r) => r.id), [adminId]);
  assert.deepEqual(tenantDedupe.map((r) => r.id), [tenantId]);
});
