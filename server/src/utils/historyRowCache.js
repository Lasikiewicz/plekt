// The full watch history, held in memory per user and kept current row by row.
//
// The shared data version moves on every history, playstate and review write, so
// a bulk change moves it hundreds of times. Re-reading the whole table each
// time blocked the event loop for seconds on a large history. After the first
// read, only the rows named by the live_change_events triggers since the last
// read are fetched again. The first read runs in short pages with the event
// loop free in between, and applies the same change log at the end, so what it
// returns is current at the moment it returns.

import { db, dataVersionTrigger, getDataVersion } from "../db.js";
import { recordCacheRebuild, timeCacheRebuildAsync } from "./cacheTelemetry.js";
import { runInSlices, runToEnd } from "./eventLoop.js";
import { historyCaches } from "./historyCacheState.js";

const PAGE_ROWS = 400;
// Above this many changed rows a full read is the cheaper way to catch up.
const MAX_CHANGED_ROWS = 5_000;
const MAX_PAGED_ATTEMPTS = 2;

const selectPageStmt = db.prepare("SELECT rowid AS history_rowid, * FROM watch_history WHERE rowid > ? ORDER BY rowid LIMIT ?");
const selectRowStmt = db.prepare("SELECT rowid AS history_rowid, * FROM watch_history WHERE id = ?");
const selectChangeBoundsStmt = db.prepare("SELECT (SELECT MIN(id) FROM live_change_events) AS first, (SELECT MAX(id) FROM live_change_events) AS last");
const selectChangedIdsStmt = db.prepare(`
  SELECT DISTINCT record_id FROM live_change_events
  WHERE id > ? AND source_table = 'watch_history' LIMIT ?
`);

// `ORDER BY watched_at DESC` as SQLite walks idx_watch_history_watched_at: equal
// dates come back in rowid order.
function compareRows(rowids) {
  return (left, right) => {
    if (left.watched_at !== right.watched_at) return left.watched_at > right.watched_at ? -1 : 1;
    return (rowids.get(left) || 0) - (rowids.get(right) || 0);
  };
}

export function createHistoryRowCache({ rowToWatch, titleProgressKey, titleProgressTmdbId }) {
  function mapRow(row, cache) {
    const { history_rowid: rowid, ...stored } = row;
    const watch = rowToWatch(stored);
    cache.rowids.set(watch, rowid);
    // A row without ids of its own borrows its show's TMDB id from the progress
    // cache, which can change without the row changing.
    const titleKey = titleProgressKey(stored);
    if (titleKey) {
      let borrowed = cache.borrowed.get(titleKey);
      if (!borrowed) cache.borrowed.set(titleKey, borrowed = { tmdbId: titleProgressTmdbId(titleKey), ids: new Set() });
      borrowed.ids.add(watch.id);
    }
    return watch;
  }

  // Brings a cache up to date from the change log, without yielding. Returns
  // null when the log no longer reaches back far enough to prove what changed.
  function refresh(cache) {
    const version = getDataVersion({ fresh: true });
    const { first, last } = selectChangeBoundsStmt.get();
    const cursor = Number(last || 0);
    if (cursor < cache.cursor || (cursor > cache.cursor && Number(first) > cache.cursor + 1)) return null;
    const changed = new Set();
    if (cursor > cache.cursor) {
      const ids = selectChangedIdsStmt.all(cache.cursor, MAX_CHANGED_ROWS + 1);
      if (ids.length > MAX_CHANGED_ROWS) return null;
      for (const { record_id: id } of ids) {
        if (id == null) return null;
        changed.add(id);
      }
    }
    for (const [titleKey, borrowed] of cache.borrowed) {
      const tmdbId = titleProgressTmdbId(titleKey);
      if (tmdbId === borrowed.tmdbId) continue;
      borrowed.tmdbId = tmdbId;
      for (const id of borrowed.ids) changed.add(id);
    }
    if (!changed.size) return { ...cache, version, cursor };

    const compare = compareRows(cache.rowids);
    const updated = [];
    for (const id of changed) {
      const row = selectRowStmt.get(id);
      if (row) updated.push(mapRow(row, cache));
    }
    updated.sort(compare);
    const rows = [];
    let next = 0;
    for (const row of cache.rows) {
      if (changed.has(row.id)) continue;
      while (next < updated.length && compare(updated[next], row) < 0) rows.push(updated[next++]);
      rows.push(row);
    }
    while (next < updated.length) rows.push(updated[next++]);
    return { ...cache, version, cursor, rows };
  }

  function* readAll() {
    const schemaVersion = () => db.pragma("schema_version", { simple: true });
    const startedAtSchema = schemaVersion();
    const cache = {
      version: null, cursor: Number(selectChangeBoundsStmt.get().last || 0), rows: [], rowids: new WeakMap(), borrowed: new Map(),
    };
    let after = 0;
    for (;;) {
      const page = selectPageStmt.all(after, PAGE_ROWS);
      if (!page.length) break;
      after = page.at(-1).history_rowid;
      for (const row of page) cache.rows.push(mapRow(row, cache));
      yield;
      // VACUUM renumbers rowids (and moves the schema version), so pages read
      // either side of one cannot be joined.
      if (schemaVersion() !== startedAtSchema) return null;
    }
    cache.rows.sort(compareRows(cache.rowids));
    return refresh(cache);
  }

  async function load(caches) {
    let cache = caches.historyCache.rowids ? refresh(caches.historyCache) : null;
    if (!cache) {
      const startedAt = performance.now();
      for (let attempt = 0; !cache && attempt < MAX_PAGED_ATTEMPTS; attempt += 1) cache = await runInSlices(readAll());
      cache ||= runToEnd(readAll());
      recordCacheRebuild("historyFullRead", {
        version: cache.version, trigger: dataVersionTrigger(cache.version), durationMs: performance.now() - startedAt, items: cache.rows.length,
      });
    }
    caches.historyCache = cache;
    return cache.rows;
  }

  // Rows newest first. Callers share the array and its rows: copy before changing one.
  // The stored version is checked every time, not the copy polled every 500 ms, so
  // a write made just before this call is always included.
  async function getCachedHistory() {
    const caches = historyCaches();
    for (;;) {
      const version = getDataVersion({ fresh: true });
      if (caches.historyCache.version === version) return caches.historyCache.rows;
      // The running read may have taken its last look before this caller's own
      // write, so wait for it and then check the version again.
      if (caches.historyBuild) {
        await caches.historyBuild.catch(() => null);
        continue;
      }
      caches.historyBuild = timeCacheRebuildAsync("history", version, dataVersionTrigger(version), async () => {
        try {
          return await load(caches);
        } finally {
          caches.historyBuild = null;
        }
      });
      return caches.historyBuild;
    }
  }

  return { getCachedHistory };
}
