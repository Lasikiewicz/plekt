// Adds a whole library's watched state to Plekt from the connected media
// servers: setup's background imports and the one-time import for a linked
// user. It only pulls. The library scan is performed once, then each missing
// watch is stored. Initial sync shares the matching and series-id helpers.

import { appendSyncHistory, isAuthoritativeRestoreActive, loadMediaConfig } from "./configStore.js";
import { runWithConcurrency } from "./concurrency.js";
import { withSeriesIdentity } from "./seriesIdentity.js";
import {
  collectServerWatchedItems,
  configuredSyncServers, SYNC_SERVERS,
} from "./forceSyncPlanner.js";
import { earliestTrackerWatchedAt, loadTrackerWatchedDateIndex } from "./mediaForceSync.js";
import { routeImplausibleDatesToReview } from "./forceSyncDateReview.js";
import { queueUnwatchedImportReview } from "./manualWatchReview.js";
import {
  countWatchedPlaystateRows,
  dedupeHistoryYielding,
  findWatchedByAnyMediaKey,
  getCachedHistory,
  getPlaystateForMedia,
  insertWatchRecord,
  invalidateHistoryDerivedCaches,
  isPlektTrackedEpisodeRow,
  isPlektTrackedWatchRow,
  listWatchedPlaystateRowsForReplay,
  updateWatchTelemetry,
  upsertPlaystateForMedia,
  watchRowToMedia,
} from "./dataRepo.js";

const MEDIA_SERVERS = SYNC_SERVERS;
const IMPORT_ITEM_CONCURRENCY = 6;
// Stored in each row's telemetry and sync history; Sync Activity reads it back.
const IMPORT_LABEL = "Import Watched Status";
const CANONICAL_PAGE_SIZE = 100;

function clean(value) {
  return String(value ?? "").trim();
}

export function normalizeLibraryForceSyncRequest(input = {}) {
  const mode = clean(input.mode).toLowerCase();
  const sourceValue = clean(input.source).toLowerCase();
  const source = sourceValue === "all" ? "" : sourceValue;

  if (mode !== "pull") throw new Error("mode must be pull");
  if (source && !MEDIA_SERVERS.includes(source)) throw new Error("source must be plex, emby, jellyfin, or silo");

  return { title: "All media", type: "library", mode, source };
}

function timestampValue(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : "";
}

// Where a server's item came from. A Manual Watch review needs it: without the item id its library cannot be checked,
// and it can be neither confirmed nor dismissed.
function reviewOriginOf(item = {}) {
  const itemId = clean(item.nativeItemId || item.itemId);
  return itemId ? { itemId, sourceConnectionId: clean(item.connectionId), sourceServerId: clean(item.serverId) } : null;
}

export function plannerMediaToSyncMedia(item = {}, _now = Date.now(), sourceOverride = "") {
  const source = sourceOverride || item.source || "force_sync";
  const type = item.type === "movie" ? "movie" : "episode";
  const watchedAt = timestampValue(item.timestamp);
  const inferredFromRelease = Boolean(item.timestampInferredFromRelease);
  // A historical played flag is not evidence that playback occurred when the
  // import ran. If a server cannot supply its original play time, leave the
  // item out instead of manufacturing a recent watch-history entry.
  if (!watchedAt) return null;
  const reviewOrigin = item.needsDateReview
    ? item.reviewOrigins?.[source] || (item.source === source ? reviewOriginOf(item) : null)
    : null;
  return {
    title: clean(item.title),
    type,
    source,
    ids: {
      imdb: clean(item.imdb) || undefined,
      tmdb: clean(item.tmdb) || undefined,
      tvdb: clean(item.tvdb) || undefined,
    },
    season: item.season == null ? undefined : Number(item.season),
    episode: item.episode == null ? undefined : Number(item.episode),
    episode_title: clean(item.episodeTitle) || undefined,
    watched_at: watchedAt,
    isValid: Boolean(clean(item.title)),
    ...(item.needsDateReview ? { needsDateReview: true, releaseDate: item.releaseDate || "" } : {}),
    ...(reviewOrigin ? { reviewOrigin } : {}),
    watchProvenance: {
      source,
      ingest_path: "force_sync",
      event: "library_force_sync",
      phase: "completed",
      source_timestamp: inferredFromRelease ? "" : watchedAt,
      confidence: inferredFromRelease ? "inferred" : "exact",
      note: inferredFromRelease
        ? "Watched state imported from a connected media server; the server supplied no played date, so the media release date was used."
        : "Watched state explicitly imported from a connected media server from Settings Force Sync.",
    },
  };
}

function canonicalRowToPlannerMedia(row = {}) {
  const media = watchRowToMedia(row, "manual");
  return {
    title: media.title,
    type: media.type,
    season: media.season,
    episode: media.episode,
    imdb: media.ids?.imdb || null,
    tmdb: media.ids?.tmdb || null,
    tvdb: media.ids?.tvdb || null,
    episodeTitle: row.episode_title || null,
    timestamp: media.watched_at ? new Date(media.watched_at) : null,
    source: "manual",
    canonicalState: row.state || "watched",
  };
}

// History rows can describe the same movie under different provider keys.
// Join only identities connected by an actual shared ID, including bridges
// carrying more than one ID. Do not merge unrelated same-title remakes.
function enrichHistoryAliases(rows) {
  const parents = rows.map((_, index) => index);
  const root = (index) => {
    while (parents[index] !== index) index = parents[index] = parents[parents[index]];
    return index;
  };
  const seen = new Map();
  rows.forEach((row, index) => {
    for (const field of ["imdb_id", "tmdb_id", "tvdb_id"]) {
      if (!row[field]) continue;
      const coordinates = row.media_type === "episode" ? `:${row.season}:${row.episode}` : "";
      const key = `${row.media_type}:${field}:${String(row[field]).toLowerCase()}${coordinates}`;
      if (seen.has(key)) parents[root(index)] = root(seen.get(key));
      else seen.set(key, index);
    }
  });
  const groups = new Map();
  rows.forEach((row, index) => {
    const key = root(index);
    const group = groups.get(key);
    if (!group) { groups.set(key, { ...row }); return; }
    for (const field of ["imdb_id", "tmdb_id", "tvdb_id"]) if (!group[field] && row[field]) group[field] = row[field];
  });
  // Resolve transitions only after bridged aliases use the same dedupe key.
  // Otherwise an older watch under a TMDB key could survive an unwatch under
  // the same TMDB key plus an IMDb key.
  return rows.map((row, index) => {
    const group = groups.get(root(index));
    return { ...row, imdb_id: group.imdb_id, tmdb_id: group.tmdb_id, tvdb_id: group.tvdb_id };
  });
}

export async function listCanonicalWatchedItems(logger = () => {}, isCancelled = () => false) {
  const total = await countWatchedPlaystateRows();
  const items = [];
  const includedKeys = new Set();
  for (let offset = 0; offset < total; offset += CANONICAL_PAGE_SIZE) {
    if (await isCancelled()) break;
    const rows = await listWatchedPlaystateRowsForReplay({ limit: CANONICAL_PAGE_SIZE, offset });
    for (const row of rows) {
      const current = await getPlaystateForMedia(watchRowToMedia(row, "manual"));
      if (current?.state !== "watched" || includedKeys.has(current.media_key)) continue;
      includedKeys.add(current.media_key);
      const item = canonicalRowToPlannerMedia(current);
      if (item.type === "movie" || item.type === "episode") items.push(item);
    }
    if (rows.length < CANONICAL_PAGE_SIZE) break;
  }
  // Older imports may have history without a playstate pointer. Resolve each
  // history identity against all playstate aliases before replaying it: an
  // explicit unwatch must win over an older history entry.
  if (!await isCancelled()) {
    const history = (await dedupeHistoryYielding(enrichHistoryAliases((await getCachedHistory()).filter(isPlektTrackedEpisodeRow)))).filter(isPlektTrackedWatchRow);
    for (const row of history) {
      if (await isCancelled()) break;
      if (await getPlaystateForMedia(watchRowToMedia(row, "manual"))) continue;
      const item = canonicalRowToPlannerMedia(row);
      if (item.type === "movie" || item.type === "episode") items.push(item);
    }
  }
  logger(`Plekt: loaded ${items.length} canonical watched item${items.length === 1 ? "" : "s"}.`);
  return items;
}

function sourcePriority(sources = []) {
  return MEDIA_SERVERS.find((source) => sources.includes(source)) || "manual";
}

function titleKey(value = "") {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function sameLibraryItem(media = {}, group = {}) {
  if (media.type !== group.type) return false;
  if (media.type === "episode" && (
    Number(media.season) !== Number(group.season)
    || Number(media.episode) !== Number(group.episode)
  )) return false;

  // Exact-id rule for movies: a shared IMDb or TMDB id that differs is another film.
  if (media.type === "movie" && ["imdb", "tmdb"].some((key) => media[key] && group[key]
    && String(media[key]).toLowerCase() !== String(group[key]).toLowerCase())) return false;
  for (const key of ["imdb", "tmdb", "tvdb"]) {
    if (media[key] && group[key] && String(media[key]).toLowerCase() === String(group[key]).toLowerCase()) return true;
  }
  return titleKey(media.title) === titleKey(group.title);
}

function libraryMatchKeys(item) {
  const prefix = item.type === "episode"
    ? `episode:${Number(item.season)}:${Number(item.episode)}:`
    : `${item.type}:`;
  const keys = [prefix + "title:" + titleKey(item.title)];
  for (const field of ["imdb", "tmdb", "tvdb"]) {
    if (item[field]) keys.push(prefix + field + ":" + String(item[field]).toLowerCase());
  }
  return keys;
}

export function mergeLibraryItems(items = []) {
  const groups = [];
  const byKey = new Map();
  function indexGroup(position) {
    for (const key of libraryMatchKeys(groups[position])) {
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(position);
    }
  }
  for (const item of items) {
    // A title and an ID can point to different groups. Preserve the original
    // first-match order across all buckets and still reject conflicting IDs.
    let first = Infinity;
    for (const key of libraryMatchKeys(item)) {
      for (const position of byKey.get(key) || []) {
        if (position < first && sameLibraryItem(item, groups[position])) first = position;
      }
    }
    const group = groups[first];
    if (!group) {
      groups.push({
        title: item.title,
        type: item.type,
        season: item.season,
        episode: item.episode,
        imdb: item.imdb || null,
        tmdb: item.tmdb || null,
        tvdb: item.tvdb || null,
        timestamp: item.timestamp || null,
        timestampInferredFromRelease: Boolean(item.timestampInferredFromRelease),
        needsDateReview: Boolean(item.needsDateReview),
        releaseDate: item.releaseDate || "",
        episodeTitle: item.episodeTitle || null,
        watchedOn: new Set([item.source]),
        reviewOrigins: { [item.source]: reviewOriginOf(item) },
      });
      indexGroup(groups.length - 1);
      continue;
    }
    group.watchedOn.add(item.source);
    group.reviewOrigins[item.source] ||= reviewOriginOf(item);
    if (item.timestamp && (!group.timestamp || item.timestamp > group.timestamp)) {
      group.timestamp = item.timestamp;
      group.timestampInferredFromRelease = Boolean(item.timestampInferredFromRelease);
      group.needsDateReview = Boolean(item.needsDateReview);
      group.releaseDate = item.releaseDate || group.releaseDate || "";
    }
    let gainedId = false;
    for (const field of ["imdb", "tmdb", "tvdb"]) {
      if (!group[field] && item[field]) {
        group[field] = item[field];
        gainedId = true;
      }
    }
    if (gainedId) indexGroup(first);
    if (!group.episodeTitle && item.episodeTitle) group.episodeTitle = item.episodeTitle;
  }
  return groups;
}

function sourceResults(config, scan) {
  const configured = new Set(configuredSyncServers(config));
  const errors = new Map((scan.scopeErrors || []).map((entry) => [entry.server, entry.error || "Scan failed."]));
  return MEDIA_SERVERS.map((source) => {
    if (!configured.has(source)) return { source, status: "not_configured", watchedCount: 0 };
    if (errors.has(source)) return { source, status: "error", watchedCount: 0, error: errors.get(source) };
    const watchedCount = (scan.itemsByServer?.[source] || []).length;
    return { source, status: watchedCount ? "success" : "not_watched", watchedCount };
  });
}

// Emby and Jellyfin tag an episode with its own ids, so an import that stores
// them as-is files every episode under a different "show" (TinyMediaManager
// libraries showed this). Resolve the series ids before grouping and storing,
// as every other ingestion path does (decision 15). The resolver caches per
// series, so a library costs one lookup per show.
export async function withLibrarySeriesIds(items = [], config = {}, resolveSeriesIdentity = withSeriesIdentity) {
  const resolvedItems = [...items];
  await runWithConcurrency(items, async (item, index) => {
    if (item?.type !== "episode" || !item.seriesItemId) return;
    const resolved = await resolveSeriesIdentity({
      type: "episode",
      source: item.source,
      title: item.title,
      seriesItemId: item.seriesItemId,
      // Native series ids are only unique per server, so ask the server this watch came from.
      ...(item.connectionId ? { sourceConnectionId: item.connectionId } : {}),
      ...(item.serverId ? { sourceServerId: item.serverId } : {}),
      ids: { imdb: item.imdb || undefined, tmdb: item.tmdb || undefined, tvdb: item.tvdb || undefined },
    }, config).catch(() => null);
    const ids = resolved?.ids || {};
    resolvedItems[index] = { ...item, imdb: ids.imdb || item.imdb, tmdb: ids.tmdb || item.tmdb, tvdb: ids.tvdb || item.tvdb };
  }, 4);
  return resolvedItems;
}

async function collectLibraryItems(config, requested, now, logger) {
  const scope = requested.source ? { servers: [requested.source] } : {};
  if (requested.connectionId) scope.connectionIds = [requested.connectionId];
  const scan = await collectServerWatchedItems(config, { scope, logger });
  if (requested.connectionId && !scan.scannedConnections?.some(conn => conn.connectionId === requested.connectionId)) {
    throw new Error("The selected server could not be scanned. Check the connection and selected libraries.");
  }
  const remoteItems = await withLibrarySeriesIds(MEDIA_SERVERS.flatMap((source) => scan.itemsByServer?.[source] || []), config);
  const groups = mergeLibraryItems(remoteItems);
  const dated = groups.map((group) => plannerMediaToSyncMedia(
    group,
    now,
    sourcePriority([...group.watchedOn]),
  )).filter(Boolean);
  const items = routeImplausibleDatesToReview(dated, { logger });
  // Every watched entry the servers reported ends up in exactly one of these or
  // in `items`, so the figures a person sees always add up to `scanned`.
  // `skipped` is mostly played flags with no usable play date (Plekt will not
  // invent "watched just now"); the rest never became importable media.
  const scanned = Object.values(scan.fingerprints || {}).reduce((sum, entry) => sum + (entry.rawCount || 0), 0);
  const skippedUnusable = Math.max(0, scanned - remoteItems.length);
  const skippedUndated = Math.max(0, groups.length - dated.length);
  const counts = {
    scanned,
    duplicates: remoteItems.length - groups.length,
    review: dated.length - items.length,
    skipped: skippedUnusable + skippedUndated,
    skippedUndated,
    skippedUnusable,
  };

  // See the identical comment in mediaForceSync.js - a media server's own
  // "last watched" date can be reset by a library rebuild/rescan; prefer an
  // earlier date already on file with a connected Trakt account.
  const trackerWatchedDateIndex = await loadTrackerWatchedDateIndex(logger);
  if (trackerWatchedDateIndex) {
    for (const media of items) {
      const trackerWatchedAt = earliestTrackerWatchedAt(trackerWatchedDateIndex, media);
      if (trackerWatchedAt != null && trackerWatchedAt < Date.parse(media.watched_at)) {
        logger(`[pull] ${media.title}: ${media.source} reported ${media.watched_at}, but Trakt has an earlier watch - using Trakt's date instead.`);
        media.watched_at = new Date(trackerWatchedAt).toISOString();
      }
    }
  }

  return {
    items,
    counts,
    sourceResults: sourceResults(config, scan),
    scanErrors: scan.scopeErrors || [],
  };
}

const IMPORTED_DETAILS = "Watched state pulled into Plekt; no outbound targets selected.";

function importTelemetry(media, status, details) {
  return [
    `Origin: ${media.source}`,
    `Action: ${IMPORT_LABEL}`,
    `Media: ${media.title}`,
    "Loop-check: Passed",
    `Dispatch status: ${status}`,
    `Details: ${details}`,
  ].join("\n");
}

async function appendLibraryImportHistory(media, requested) {
  await appendSyncHistory({
    mediaType: media.type,
    title: media.title,
    source: media.source,
    status: "success",
    details: `Settings ${IMPORT_LABEL}: ${IMPORTED_DETAILS}`,
    action: "watched",
    targetStates: [],
    rawPayloadDebug: {
      event: "library_force_sync",
      phase: "completed",
      mode: requested.mode,
      target: "all",
      pullFrom: requested.source || "all",
      season: media.season ?? null,
      episode: media.episode ?? null,
    },
  }).catch(() => null);
}

function reviewUnwatchedItem(media, logger) {
  if (!queueUnwatchedImportReview(media)) return false;
  logger(`[pull] ${media.title}: unwatched in Plekt, so it was sent to Manual Watch review instead of being imported.`);
  return true;
}

async function importOneLibraryItem(media, config, logger, settledTelemetry = null) {
  let record = await findWatchedByAnyMediaKey(media).catch(() => null);
  let inserted = false;

  if (!record) {
    if (isAuthoritativeRestoreActive()) throw new Error("Authoritative watch-history restore is active");
    const insertedResult = await insertWatchRecord({
      ...media,
      sync_action: "watched",
      sync_dispatch_telemetry: settledTelemetry
        ? settledTelemetry(media)
        // Settled from the first write: a pending row left by a restart would be sent to every server.
        : importTelemetry(media, "success", IMPORTED_DETAILS),
    }, { skipInvalidate: true, watchlistConfig: config });
    record = insertedResult.record;
    record.id = insertedResult.id;
    inserted = true;
    await insertedResult.assetPrefetch?.catch(() => null);
  }

  if (isAuthoritativeRestoreActive()) throw new Error("Authoritative watch-history restore is active");
  await upsertPlaystateForMedia(media, "watched", media.watched_at, { skipInvalidate: true });
  logger(`[pull] ${media.title}: imported watched state into Plekt.`);
  return { record, inserted };
}

// `settledTelemetry(media)` writes settled, never-dispatched
// telemetry on each inserted row and leaves existing rows' telemetry alone. A
// one-time history import uses it so its rows never reach the dispatch queue.
export async function forceSyncLibraryState(input, { config = null, now = Date.now(), logger = () => {}, isCancelled = () => false, settledTelemetry = null, onProgress = () => {} } = {}) {
  const requested = normalizeLibraryForceSyncRequest(input);
  const resolvedConfig = config || await loadMediaConfig();
  if (isAuthoritativeRestoreActive()) {
    logger("[pull] paused because an authoritative watch-history restore is active.");
    return {
      ok: true,
      title: requested.title,
      type: requested.type,
      mode: requested.mode,
      pullFrom: requested.source || "all",
      found: 0,
      processed: 0,
      imported: 0,
      existing: 0,
      pulled: 0,
      errors: 0,
      cancelled: true,
      results: [],
      records: [],
    };
  }
  logger(`[pull] ${IMPORT_LABEL} started for all media.`);

  const collection = await collectLibraryItems(resolvedConfig, { ...requested, connectionId: input.connectionId }, now, logger);
  const results = [];
  let cancelled = Boolean(isCancelled()) || isAuthoritativeRestoreActive();
  let itemsCancellationLogged = false;
  // `processed` counts titles, not log lines.
  const progress = { ...collection.counts, total: collection.items.length, processed: 0, imported: 0, existing: 0, errors: 0 };
  onProgress({ ...progress });
  const reportItem = (result) => {
    progress.processed += 1;
    progress[{ error: "errors", review: "review" }[result.status] || (result.inserted ? "imported" : "existing")] += 1;
    onProgress({ ...progress });
  };

  await runWithConcurrency(collection.items, async (media) => {
    if (isCancelled() || isAuthoritativeRestoreActive()) {
      cancelled = true;
      if (!itemsCancellationLogged) {
        itemsCancellationLogged = true;
        logger("[pull] Cancellation acknowledged; stopping before remaining items.");
      }
      return;
    }
    try {
      if (reviewUnwatchedItem(media, logger)) {
        results.push({
          title: media.title, type: media.type, season: media.season, episode: media.episode, source: media.source,
          status: "review", canonicalState: "unwatched", targetStates: [],
        });
        reportItem({ status: "review" });
        return;
      }
      const { record, inserted } = await importOneLibraryItem(media, resolvedConfig, logger, settledTelemetry);
      if (record?.id) {
        if (isAuthoritativeRestoreActive()) {
          cancelled = true;
          return;
        }
        if (!settledTelemetry) await updateWatchTelemetry(record.id, importTelemetry(media, "success", IMPORTED_DETAILS), { skipInvalidate: true });
        await appendLibraryImportHistory(media, requested);
      }
      const status = "pulled";
      logger(`[pull] ${media.title}: ${status} - ${IMPORTED_DETAILS}`);
      results.push({
        title: media.title,
        type: media.type,
        season: media.season,
        episode: media.episode,
        source: media.source,
        id: record?.id || "",
        inserted,
        status,
        canonicalState: "watched",
        targetStates: [],
      });
      reportItem({ status, inserted });
    } catch (error) {
      const message = error.message || String(error);
      logger(`[pull] ${media.title}: ERROR - ${message}`);
      results.push({
        title: media.title,
        type: media.type,
        season: media.season,
        episode: media.episode,
        source: media.source,
        status: "error",
        canonicalState: "watched",
        targetStates: [],
        error: message,
      });
      reportItem({ status: "error" });
    }
  }, IMPORT_ITEM_CONCURRENCY);

  cancelled = cancelled || Boolean(isCancelled()) || isAuthoritativeRestoreActive();
  await invalidateHistoryDerivedCaches("forceSyncLibraryState").catch(() => null);
  logger(cancelled
    ? `[pull] ${IMPORT_LABEL} cancelled after ${results.length} item${results.length === 1 ? "" : "s"}.`
    : `[pull] ${IMPORT_LABEL} finished: ${results.length} item${results.length === 1 ? "" : "s"}.`);
  return {
    ok: true,
    title: requested.title,
    type: requested.type,
    mode: requested.mode,
    pullFrom: requested.source || "all",
    found: collection.items.length,
    counts: progress,
    processed: results.length,
    imported: results.filter((result) => result.inserted).length,
    existing: results.filter((result) => result.status === "pulled" && !result.inserted).length,
    pulled: results.filter((result) => result.status === "pulled").length,
    errors: results.filter((result) => result.status === "error").length,
    sourceResults: collection.sourceResults,
    scanErrors: collection.scanErrors,
    cancelled,
    results,
    records: [],
  };
}
