// Bounded-chunk, cancellable search helpers for watch history.
// Keeps SQL LIKE matching (cursor and offset paths) and literal JS matching
// (deduped path) semantically distinct for ASCII terms (any other term is
// matched literally in every path, by searchText.js) while avoiding long synchronous blocks
// on the event loop during sparse or no-match scans.

import { getActiveUserDb } from "../db.js";
import { yieldToEventLoop } from "./eventLoop.js";
import { SEARCH_MATCH_SQL_FUNCTION, isAsciiSearch, searchTextMatcher } from "./searchText.js";

export const DEFAULT_SQL_SEARCH_CHUNK_SIZE = 8000;
export const DEFAULT_JS_FILTER_CHUNK_SIZE = 4000;
const JS_FILTER_SLICE_MS = 20;
const MAX_VERSION_RESTARTS = 3;

export function createAbortError(message = "History search aborted") {
  const error = new Error(message);
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function isAbortError(error) {
  return Boolean(error && (error.name === "AbortError" || error.code === "ABORT_ERR"));
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

export function historySearchWhereSql(alias = "", ascii = true) {
  const column = (name) => (alias ? `${alias}.${name}` : name);
  const text = `(
    COALESCE(${column("title")}, '') || ' ' ||
    COALESCE(${column("source")}, '') || ' ' ||
    COALESCE(${column("imdb_id")}, '') || ' ' ||
    COALESCE(${column("tmdb_id")}, '') || ' ' ||
    COALESCE(${column("tvdb_id")}, '') || ' ' ||
    COALESCE(${column("sync_dispatch_telemetry")}, '')
  )`;
  return ascii ? `LOWER${text} LIKE @search` : `${SEARCH_MATCH_SQL_FUNCTION}(${text}, @search)`;
}

function rowMatchesLowerNeedle(row, needle, hasSpace) {
  if (!hasSpace) {
    if (row.title && String(row.title).toLowerCase().includes(needle)) return true;
    if (row.source && String(row.source).toLowerCase().includes(needle)) return true;
    if (row.imdb_id && String(row.imdb_id).toLowerCase().includes(needle)) return true;
    if (row.tmdb_id && String(row.tmdb_id).toLowerCase().includes(needle)) return true;
    if (row.tvdb_id && String(row.tvdb_id).toLowerCase().includes(needle)) return true;
    if (row.sync_dispatch_telemetry && String(row.sync_dispatch_telemetry).toLowerCase().includes(needle)) return true;
    return false;
  }
  const haystack = `${row.title ?? ""} ${row.source ?? ""} ${row.imdb_id ?? ""} ${row.tmdb_id ?? ""} ${row.tvdb_id ?? ""} ${row.sync_dispatch_telemetry ?? ""}`.toLowerCase();
  return haystack.includes(needle);
}

// A row test for a search term, or null without one.
function historyRowMatcher(search) {
  const needle = String(search || "").trim().toLowerCase();
  if (!needle) return null;
  if (isAsciiSearch(String(search).trim())) {
    const hasSpace = needle.includes(" ");
    return (row) => rowMatchesLowerNeedle(row, needle, hasSpace);
  }
  const matches = searchTextMatcher(String(search).trim());
  return (row) => matches(`${row.title ?? ""} ${row.source ?? ""} ${row.imdb_id ?? ""} ${row.tmdb_id ?? ""} ${row.tvdb_id ?? ""} ${row.sync_dispatch_telemetry ?? ""}`);
}

export function matchesHistorySearch(row, search) {
  const matches = historyRowMatcher(search);
  return matches ? matches(row) : true;
}

// Per-database prepared statement cache so tenant and admin databases stay
// strictly isolated and statements are not re-compiled on every chunk.
const statementCaches = new WeakMap();

function getDbStatements(database) {
  let cache = statementCaches.get(database);
  if (!cache) {
    cache = {
      selectVersion: database.prepare("SELECT version FROM cache_versions WHERE id = 'history'"),
      bySql: new Map(),
    };
    statementCaches.set(database, cache);
  }
  return cache;
}

function cachedPrepare(database, sql) {
  const cache = getDbStatements(database);
  let stmt = cache.bySql.get(sql);
  if (!stmt) {
    stmt = database.prepare(sql);
    cache.bySql.set(sql, stmt);
  }
  return stmt;
}

function readVersionInSnapshot(database) {
  return Number(getDbStatements(database).selectVersion.get()?.version || 1);
}

function buildFilterClauses(trackedHistoryWhereSql, normalizedMediaType, searchText) {
  const where = [trackedHistoryWhereSql("history_row")];
  const newerWhere = [trackedHistoryWhereSql("newer")];
  const params = {};

  if (normalizedMediaType) {
    const typeClause = normalizedMediaType === "episode" ? "media_type IN ('episode', 'tv')" : "media_type = @mediaType";
    where.push(typeClause.replaceAll("media_type", "history_row.media_type"));
    newerWhere.push(typeClause.replaceAll("media_type", "newer.media_type"));
    params.mediaType = normalizedMediaType;
  }

  if (searchText) {
    const ascii = isAsciiSearch(searchText);
    where.push(historySearchWhereSql("history_row", ascii));
    newerWhere.push(historySearchWhereSql("newer", ascii));
    params.search = ascii ? `%${searchText.toLowerCase()}%` : searchText;
  }

  return { where, newerWhere, params };
}

function sameDayNotExistsSql(newerWhere) {
  return `NOT EXISTS (
    SELECT 1
    FROM watch_history AS newer
    WHERE newer.history_day = history_row.history_day
      AND newer.history_daily_key = history_row.history_daily_key
      AND ${newerWhere.join(" AND ")}
      AND (
        COALESCE(newer.watched_at, '') > COALESCE(history_row.watched_at, '')
        OR (
          COALESCE(newer.watched_at, '') = COALESCE(history_row.watched_at, '')
          AND COALESCE(newer.updated_at, 0) > COALESCE(history_row.updated_at, 0)
        )
        OR (
          COALESCE(newer.watched_at, '') = COALESCE(history_row.watched_at, '')
          AND COALESCE(newer.updated_at, 0) = COALESCE(history_row.updated_at, 0)
          AND newer.rowid < history_row.rowid
        )
      )
  )`;
}

function buildNonNullBoundarySql(hasAfter) {
  return `
    SELECT watched_at AS watchedAt, id
    FROM watch_history
    WHERE watched_at IS NOT NULL
      ${hasAfter ? "AND (watched_at, id) < (@afterWatchedAt, @afterId)" : ""}
    ORDER BY watched_at DESC, id DESC
    LIMIT 1 OFFSET @chunkOffset
  `;
}

function buildNullBoundarySql(hasAfterId) {
  return `
    SELECT id
    FROM watch_history
    WHERE watched_at IS NULL
      ${hasAfterId ? "AND id < @afterId" : ""}
    ORDER BY id DESC
    LIMIT 1 OFFSET @chunkOffset
  `;
}

function buildNonNullChunkSql(where, newerWhere, hasAfter, hasEnd) {
  return `
    SELECT history_row.*
    FROM watch_history AS history_row
    WHERE ${where.join(" AND ")}
      AND history_row.watched_at IS NOT NULL
      ${hasAfter ? "AND (history_row.watched_at, history_row.id) < (@afterWatchedAt, @afterId)" : ""}
      ${hasEnd ? "AND (history_row.watched_at, history_row.id) >= (@endWatchedAt, @endId)" : ""}
      AND ${sameDayNotExistsSql(newerWhere)}
    ORDER BY history_row.watched_at DESC, history_row.id DESC
    LIMIT @limit
  `;
}

function buildNullChunkSql(where, newerWhere, hasAfterId, hasEndId) {
  return `
    SELECT history_row.*
    FROM watch_history AS history_row
    WHERE ${where.join(" AND ")}
      AND history_row.watched_at IS NULL
      ${hasAfterId ? "AND history_row.id < @afterId" : ""}
      ${hasEndId ? "AND history_row.id >= @endId" : ""}
      AND ${sameDayNotExistsSql(newerWhere)}
    ORDER BY history_row.id DESC
    LIMIT @limit
  `;
}

// Fast single-query path when no search term is given (keeps cursor-first and
// cursor-deep latency untouched).
function selectFlatUnsearched({ database, where, newerWhere, params, page, safeLimit, safeOffset }) {
  const selectRows = (boundary, pageLimit, pageOffset = 0) => {
    const boundaryWhere = !page ? "" : boundary?.watchedAt === null
      ? `AND history_row.watched_at IS NULL ${boundary.id != null ? "AND history_row.id < @id" : ""}`
      : `AND history_row.watched_at IS NOT NULL ${boundary ? "AND (history_row.watched_at, history_row.id) < (@watchedAt, @id)" : ""}`;
    const sql = `
      SELECT history_row.*
      FROM watch_history AS history_row
      WHERE ${where.join(" AND ")}
        AND ${sameDayNotExistsSql(newerWhere)}
      ${boundaryWhere}
      ORDER BY history_row.watched_at DESC${page ? ", history_row.id DESC" : ""}
      LIMIT @limit OFFSET @offset
    `;
    return cachedPrepare(database, sql).all({ ...params, ...boundary, limit: pageLimit, offset: pageOffset });
  };

  if (!page) {
    return { rows: selectRows(null, safeLimit, safeOffset), version: null, restart: false };
  }

  return database.transaction(() => {
    const historyVersion = readVersionInSnapshot(database);
    if (page.version != null && page.version !== historyVersion) {
      return { restart: true, rows: [], version: historyVersion };
    }
    const selected = selectRows(page.after, safeLimit);
    if (selected.length < safeLimit && page.after?.watchedAt !== null) {
      selected.push(...selectRows({ watchedAt: null }, safeLimit - selected.length));
    }
    return { rows: selected, version: historyVersion, restart: false };
  })();
}

// Bounded-chunk keyset scan for SQL search queries. Each chunk opens a short
// DEFERRED read transaction, reads cache_versions and a bounded range of input
// keys in one consistent snapshot, and releases the snapshot before yielding
// and checking cancellation.
async function selectFlatSearchedChunked({
  database,
  where,
  newerWhere,
  params,
  page,
  safeLimit,
  safeOffset,
  signal,
  chunkSize,
  onChunk,
}) {
  const safeChunkSize = Math.max(1, Math.floor(Number(chunkSize) || DEFAULT_SQL_SEARCH_CHUNK_SIZE));
  const chunkOffset = safeChunkSize - 1;
  const targetCount = page ? safeLimit : safeOffset + safeLimit;

  for (let attempt = 0; attempt <= MAX_VERSION_RESTARTS; attempt += 1) {
    throwIfAborted(signal);

    let expectedVersion = page?.version ?? null;
    const enforceVersion = Boolean(page) || attempt < MAX_VERSION_RESTARTS;
    let phase = page?.after?.watchedAt === null ? "null" : "nonnull";
    let afterWatchedAt = phase === "nonnull" && page?.after ? page.after.watchedAt : null;
    let afterId = page?.after?.id ?? null;
    const selected = [];
    let chunkIndex = 0;
    let versionRestart = false;

    while (selected.length < targetCount) {
      throwIfAborted(signal);
      const remaining = targetCount - selected.length;

      const step = database.transaction(() => {
        const currentVersion = readVersionInSnapshot(database);
        if (expectedVersion == null) {
          expectedVersion = currentVersion;
        } else if (enforceVersion && currentVersion !== expectedVersion) {
          return { versionChanged: true, version: currentVersion, rows: [], endBoundary: null };
        }

        if (phase === "nonnull") {
          const hasAfter = afterWatchedAt !== null;
          const boundaryStmt = cachedPrepare(database, buildNonNullBoundarySql(hasAfter));
          const endBoundary = boundaryStmt.get(
            hasAfter ? { afterWatchedAt, afterId, chunkOffset } : { chunkOffset },
          ) || null;
          const chunkStmt = cachedPrepare(database, buildNonNullChunkSql(where, newerWhere, hasAfter, Boolean(endBoundary)));
          const chunkParams = { ...params, limit: remaining };
          if (hasAfter) {
            chunkParams.afterWatchedAt = afterWatchedAt;
            chunkParams.afterId = afterId;
          }
          if (endBoundary) {
            chunkParams.endWatchedAt = endBoundary.watchedAt;
            chunkParams.endId = endBoundary.id;
          }
          const rows = chunkStmt.all(chunkParams);
          return { versionChanged: false, version: currentVersion, rows, endBoundary };
        }

        const hasAfterId = afterId !== null;
        const boundaryStmt = cachedPrepare(database, buildNullBoundarySql(hasAfterId));
        const endBoundary = boundaryStmt.get(
          hasAfterId ? { afterId, chunkOffset } : { chunkOffset },
        ) || null;
        const chunkStmt = cachedPrepare(database, buildNullChunkSql(where, newerWhere, hasAfterId, Boolean(endBoundary)));
        const chunkParams = { ...params, limit: remaining };
        if (hasAfterId) chunkParams.afterId = afterId;
        if (endBoundary) chunkParams.endId = endBoundary.id;
        const rows = chunkStmt.all(chunkParams);
        return { versionChanged: false, version: currentVersion, rows, endBoundary };
      })();

      if (step.versionChanged) {
        if (page) return { restart: true, rows: [], version: step.version };
        versionRestart = true;
        break;
      }

      if (step.rows.length) selected.push(...step.rows);
      chunkIndex += 1;

      if (onChunk) {
        await onChunk({ chunkIndex, phase, matchedCount: selected.length, version: step.version, hasMoreInPhase: Boolean(step.endBoundary) });
      }

      if (selected.length >= targetCount) break;

      if (step.endBoundary) {
        if (phase === "nonnull") {
          afterWatchedAt = step.endBoundary.watchedAt;
          afterId = step.endBoundary.id;
        } else {
          afterId = step.endBoundary.id;
        }
      } else if (phase === "nonnull") {
        phase = "null";
        afterWatchedAt = null;
        afterId = null;
      } else {
        break;
      }

      throwIfAborted(signal);
      await yieldToEventLoop();
    }

    if (versionRestart) {
      if (attempt < MAX_VERSION_RESTARTS) continue;
      // After repeated concurrent writes in offset mode, return the last
      // consistent rows gathered rather than spinning forever.
      return { rows: selected.slice(safeOffset, safeOffset + safeLimit), version: expectedVersion, restart: false };
    }

    throwIfAborted(signal);
    return {
      rows: page ? selected : selected.slice(safeOffset, safeOffset + safeLimit),
      version: expectedVersion,
      restart: false,
    };
  }

  return { rows: [], version: null, restart: Boolean(page) };
}

export async function queryFlatHistoryRows({
  trackedHistoryWhereSql,
  searchText = "",
  normalizedMediaType = "",
  safeLimit = 50,
  safeOffset = 0,
  page = null,
  signal = null,
  chunkSize = DEFAULT_SQL_SEARCH_CHUNK_SIZE,
  onChunk = null,
}) {
  throwIfAborted(signal);
  const database = getActiveUserDb();
  const { where, newerWhere, params } = buildFilterClauses(trackedHistoryWhereSql, normalizedMediaType, searchText);

  if (!searchText) {
    return selectFlatUnsearched({ database, where, newerWhere, params, page, safeLimit, safeOffset });
  }

  return selectFlatSearchedChunked({
    database,
    where,
    newerWhere,
    params,
    page,
    safeLimit,
    safeOffset,
    signal,
    chunkSize,
    onChunk,
  });
}

// Yielding, cancellable JS filter for deduplicated history search. Preserves
// literal substring matching (distinct from SQL LIKE wildcards) and checks
// both AbortSignal and history version consistency between bounded chunks.
export async function filterHistoryRowsYielding(rows, {
  normalizedMediaType = "",
  search = "",
  isTracked,
  signal = null,
  chunkSize = DEFAULT_JS_FILTER_CHUNK_SIZE,
  getVersion = null,
  expectedVersion = null,
  onChunk = null,
}) {
  throwIfAborted(signal);
  const matches = historyRowMatcher(search);
  const safeChunkSize = Math.max(1, Math.floor(Number(chunkSize) || DEFAULT_JS_FILTER_CHUNK_SIZE));
  const filtered = [];
  let sliceStart = performance.now();
  let chunkIndex = 0;

  for (let start = 0; start < rows.length; start += safeChunkSize) {
    throwIfAborted(signal);
    if (getVersion && expectedVersion != null && getVersion() !== expectedVersion) {
      return { versionChanged: true, rows: [] };
    }

    const end = Math.min(start + safeChunkSize, rows.length);
    for (let index = start; index < end; index += 1) {
      const row = rows[index];
      if (!isTracked(row)) continue;
      if (normalizedMediaType === "episode" && !["episode", "tv"].includes(row.media_type)) continue;
      if (normalizedMediaType && normalizedMediaType !== "episode" && row.media_type !== normalizedMediaType) continue;
      if (matches && !matches(row)) continue;
      filtered.push(row);
    }

    chunkIndex += 1;
    if (onChunk) {
      await onChunk({ chunkIndex, scanned: end, matchedCount: filtered.length });
    }

    if (end < rows.length && (performance.now() - sliceStart >= JS_FILTER_SLICE_MS || onChunk)) {
      throwIfAborted(signal);
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
  }

  throwIfAborted(signal);
  if (getVersion && expectedVersion != null && getVersion() !== expectedVersion) {
    return { versionChanged: true, rows: [] };
  }
  return { versionChanged: false, rows: filtered };
}
