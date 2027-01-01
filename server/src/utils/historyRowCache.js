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
import { historyChangesSince, latestHistoryCursor } from "./historyChangeLog.js";
import { historyCaches } from "./historyCacheState.js";

const PAGE_ROWS = 400;
// Above this many changed rows a full read is the cheaper way to catch up.
const MAX_CHANGED_ROWS = 5_000;
const MAX_PAGED_ATTEMPTS = 2;

// Columns with few different values. SQLite gives every row its own copy of each
// one, so the cache keeps one string per value instead.
const SHARED_FIELDS = [
  "media_type", "source", "imdb_id", "tmdb_id", "tvdb_id", "poster_url", "logo_url", "backdrop_url", "sync_action",
  "source_connection_id", "source_server_id", "show_title", "episode_title", "episode_title_status",
];
const SHARED_PROVENANCE_FIELDS = ["source", "ingest_path", "event", "phase", "user", "device", "device_id", "client", "client_version", "confidence", "note"];

function shareValues(target, fields, values) {
  for (const field of fields) {
    const value = target[field];
    if (!value || typeof value !== "string") continue;
    const kept = values.get(value);
    if (kept === undefined) values.set(value, value);
    else target[field] = kept;
  }
}

const selectPageStmt = db.prepare("SELECT rowid AS history_rowid, * FROM watch_history WHERE rowid > ? ORDER BY rowid LIMIT ?");
const selectRowStmt = db.prepare("SELECT rowid AS history_rowid, * FROM watch_history WHERE id = ?");

// `ORDER BY watched_at DESC` as SQLite walks idx_watch_history_watched_at: equal
// dates come back in rowid order.
function compareRows(rowids) {
  return (left, right) => {
    const [a, b] = [left.watched_at ?? "", right.watched_at ?? ""];
    if (a !== b) return a > b ? -1 : 1;
    return (rowids.get(left) || 0) - (rowids.get(right) || 0);
  };
}

export function createHistoryRowCache({ rowToWatch, titleProgressKey, titleProgressTmdbId }) {
  function mapRow(row, cache) {
    const { history_rowid: rowid, ...stored } = row;
    const watch = rowToWatch(stored);
    shareValues(watch, SHARED_FIELDS, cache.values);
    if (watch.watch_provenance) shareValues(watch.watch_provenance, SHARED_PROVENANCE_FIELDS, cache.values);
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
    const changes = historyChangesSince(cache.cursor, MAX_CHANGED_ROWS);
    if (!changes) return null;
    const { cursor, ids: changed } = changes;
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
      version: null, cursor: latestHistoryCursor(), rows: [], rowids: new WeakMap(), borrowed: new Map(), values: new Map(),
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
