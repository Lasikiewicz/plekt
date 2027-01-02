import crypto from "node:crypto";
import { db } from "../db.js";
import { insertWatchStmt } from "./watchHistoryStatements.js";
import { mediaKeyFor, showTitleFrom } from "./mediaRecordIdentity.js";
import { assertOrderInsert } from "./episodeOrder.js";
import { captureTrackerDestinations } from "./trackerWriteIntents.js";
import { trackerProviderIds } from "./trackers/registry.js";
import { loadMediaConfig } from "./configStore.js";
import { fetchPosterFromTmdb } from "./tmdbClient.js";
import { recordWatchAuditEvent, recordWatchAuditEvents } from "./watchAudit.js";
import { recordCompletedWatchRemoval } from "./personalWatchlistRepository.js";
import { batches, createLoopPause } from "./eventLoop.js";

const historyRowExistsStmt = db.prepare("SELECT 1 FROM watch_history WHERE id = ?");
// Moves when any playstate row is added, removed or updated.
const playstateMarkStmt = db.prepare("SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), 0) || ':' || COALESCE(SUM(updated_at % 1000000007), 0) FROM playstate").pluck();
const UNWATCH_CHECK_ATTEMPTS = 3;

export function createHistoryInserts({
  normalizeWatchRecord, validateWatchRecord, assertRestoreWriteAllowed,
  queueProgressUpdateForRecord, watchRowParams, isWatchedAction, findExistingStmt,
  prefetchTmdbMetadataBackground, invalidateHistoryDerivedCaches,
  resolveTelemetryFields, upsertPlaystateForMedia, upsertPlaystateForMediaSync, getPlaystateForMediaSync,
}) {
  // An imported play from before the title was marked unwatched is history only: the title stays unwatched and nothing is sent.
  const mediaFromRecord = (record) => ({
    title: record.title,
    type: record.media_type,
    source: record.source,
    ids: { imdb: record.imdb_id || undefined, tmdb: record.tmdb_id || undefined, tvdb: record.tvdb_id || undefined },
    season: record.season,
    episode: record.episode,
    // Known here, so it is not looked up again for every use.
    episode_title: record.episode_title || undefined,
    posterUrl: record.poster_url || undefined,
    isValid: true,
  });
  const isBeforeUnwatch = (record) => {
    const state = isWatchedAction(record) ? getPlaystateForMediaSync(mediaFromRecord(record)) : null;
    return state?.state === "unwatched" && (Date.parse(record.watched_at) || 0) <= (Number(state.updated_at) || 0);
  };
  const historyOnlyTelemetry = (record) => [
    `Origin: ${record.source || "import"}`,
    "Loop-check: Skipped",
    "Dispatch status: settled",
    "Details: Imported as history only; the title was marked unwatched after this play",
  ].join("\n");

  // --- Watch history writes --------------------------------------------------
  // `id` lets a caller that is replacing a row keep that row's identity - see
  // applyManualUnwatch, where a superseding unwatched record stands in for the
  // watched one it replaced. It must name a row that no longer exists.
  // `plektOnly` is for an older watch that stays in Plekt: no watchlist change and nothing queued.
  function insertWatchRecordSync(record, { id: presetId = "", watchlistConfig = null, allowDuringRestore = false, plektOnly = false, keepWatchlist = false } = {}) {
    const normalized = normalizeWatchRecord(record, record.source); assertOrderInsert(normalized);
    const errors = validateWatchRecord(normalized);
    if (errors.length) throw new Error(errors.join(", "));
    assertRestoreWriteAllowed(normalized.source, { allowDuringRestore });

    // Queue show progress update
    if (normalized.source !== "plex_personal_media") queueProgressUpdateForRecord(normalized);

    const id = String(presetId || "").trim() || crypto.randomUUID();
    const params = watchRowParams(normalized);
    const storedAt = Date.now();
    db.transaction(() => { insertWatchStmt.run({ id, ...params, created_at: storedAt, updated_at: storedAt }); captureTrackerDestinations(normalized, id); })();
    // Keep the watchlist removal in the same SQLite transaction as the
    // completed watch. Callers with a resolved provider config can queue the
    // fanout immediately; older/import paths without one are repaired by the
    // durable watchlist worker on its next pass.
    if (!plektOnly && !keepWatchlist && normalized.source !== "plex_personal_media" && isWatchedAction(normalized) && ["movie", "tv"].includes(normalized.media_type)) {
      recordCompletedWatchRemoval(normalized, { config: watchlistConfig, timestamp: storedAt, eventId: id });
    }
    recordWatchAuditEvent({
      eventType: isWatchedAction(normalized) ? "history_added" : "history_state_recorded",
      timestamp: storedAt,
      action: normalized.sync_action,
      watchRecordId: id,
      mediaKey: params.media_key,
      mediaType: normalized.media_type,
      title: normalized.title,
      showTitle: params.show_title,
      source: normalized.source,
      sourceEvent: normalized.watch_provenance?.event,
      phase: normalized.watch_provenance?.phase,
      watchProvenance: normalized.watch_provenance,
      ids: { imdb: normalized.imdb_id, tmdb: normalized.tmdb_id, tvdb: normalized.tvdb_id },
      season: normalized.season,
      episode: normalized.episode,
      itemId: normalized.watch_provenance?.item_id,
      sessionId: normalized.watch_provenance?.session_id,
      user: normalized.watch_provenance?.user,
      device: normalized.watch_provenance?.device,
      deviceId: normalized.watch_provenance?.device_id,
      client: normalized.watch_provenance?.client,
      clientVersion: normalized.watch_provenance?.client_version,
      details: isWatchedAction(normalized)
        ? "Watch record added to Plekt history;outbound sync is tracked separately."
        : `Watch history state recorded as ${normalized.sync_action}.`,
      payload: {
        record: normalized,
        provenance: normalized.watch_provenance,
        storedAt,
      },
    });
    if (!plektOnly && !String(normalized.source || "").toLowerCase().includes("import")) {
      recordWatchAuditEvent({
        eventType: "sync_queued",
        timestamp: storedAt,
        action: normalized.sync_action,
        watchRecordId: id,
        mediaKey: params.media_key,
        mediaType: normalized.media_type,
        title: normalized.title,
        showTitle: params.show_title,
        source: normalized.source,
        sourceEvent: normalized.watch_provenance?.event,
        phase: normalized.watch_provenance?.phase,
        watchProvenance: normalized.watch_provenance,
        ids: { imdb: normalized.imdb_id, tmdb: normalized.tmdb_id, tvdb: normalized.tvdb_id },
        season: normalized.season,
        episode: normalized.episode,
        itemId: normalized.watch_provenance?.item_id,
        sessionId: normalized.watch_provenance?.session_id,
        user: normalized.watch_provenance?.user,
        device: normalized.watch_provenance?.device,
        deviceId: normalized.watch_provenance?.device_id,
        client: normalized.watch_provenance?.client,
        clientVersion: normalized.watch_provenance?.client_version,
        status: "queued",
        details: "Outbound synchronization queued after the Plekt history write.",
      });
    }
    return { id, record: normalized };
  }

  function prefetchWatchRecordAssets({ id = "", record = null } = {}) {
    if (record?.source === "plex_personal_media") return Promise.resolve(null);
    if (!record || !((record.media_type === "movie" || isWatchedAction(record)) && (record.tmdb_id || record.title))) {
      return Promise.resolve(null);
    }
    return prefetchTmdbMetadataBackground(record.media_type, record.tmdb_id, record.title, id, record).catch(() => null);
  }

  async function insertWatchRecord(record, { skipInvalidate = false, id: presetId = "", watchlistConfig = null, allowDuringRestore = false, prefetch = true } = {}) {
    const result = insertWatchRecordSync(record, { id: presetId, watchlistConfig, allowDuringRestore });
    if (!skipInvalidate) await invalidateHistoryDerivedCaches("insertWatchRecord");

    // Eagerly pull + store TMDB metadata/artwork at ingest (fire-and-forget;
    // returned so the webhook can await it before responding if it wants to).
    const assetPrefetch = prefetch ? prefetchWatchRecordAssets(result) : null;
    return { ...result, assetPrefetch };
  }

  function defaultTelemetry(record) {
    const source = record?.source || "unknown";
    if (String(source).includes("import")) {
      return [
        `Origin: ${source}`,
        `Loop-check: Pending`,
        `Dispatch status: pending`,
        `Details: Historical import stored in Plekt and queued for canonical outbound sync`,
        ...trackerProviderIds().map((provider) => `Target ${provider} status: skipped - No tracker destination authorized by historical import`),
      ].join("\n");
    }
    return [`Origin: ${source}`, `Loop-check: Pending`, `Dispatch status: pending`, `Details: Awaiting outbound sync telemetry`].join("\n");
  }

  // Prepare and follow up with the event loop free between rows. File imports
  // commit each small batch together with its audit and playstate writes.
  async function batchInsertWatchRecords(records, {
    source = "trakt_import",
    telemetryForRecord = null,
    prefetch = true,
    onProgress = null,
    fileBatchSize = 0,
    atomicFileBatch = false,
  } = {}) {
    if (Number.isInteger(fileBatchSize) && fileBatchSize > 0) {
      const result = { inserted: 0, updated: 0, skipped: 0, rejected: [] };
      for (let start = 0; start < records.length; start += fileBatchSize) {
        try {
          const part = await batchInsertWatchRecords(records.slice(start, start + fileBatchSize), { source, telemetryForRecord, prefetch, atomicFileBatch: true });
          result.inserted += part.inserted;
          result.updated += part.updated;
          result.skipped += part.skipped;
          result.rejected.push(...part.rejected.map((item) => ({ ...item, index: item.index + start })));
          onProgress?.({ done: Math.min(start + fileBatchSize, records.length), total: records.length });
          await new Promise((resolve) => setImmediate(resolve));
        } catch (error) {
          result.inserted += error.committedInserted || 0;
          error.partialImport = result;
          error.message = `Import stopped after saving ${result.inserted} watches. Retry the import to save the remaining watches. ${error.message}`;
          throw error;
        }
      }
      return result;
    }
    assertRestoreWriteAllowed(source);
    let inserted = 0;
    let skipped = 0;
    const rejected = [];
    const toInsert = [];
    const total = Array.isArray(records) ? records.length : 0;
    const pause = createLoopPause();

    const config = await loadMediaConfig().catch(() => ({}));
    const tmdbApiKey = config.tmdb?.apiKey;

    const prepareRecord = async (record, index) => {
      const normalized = normalizeWatchRecord({ ...record, source: record?.source || source }, source);
      const errors = validateWatchRecord(normalized);
      if (errors.length) return { action: "reject", index, errors };

      if (findExistingStmt.get(mediaKeyFor(normalized), normalized.watched_at)) return { action: "skip" };

      if (tmdbApiKey && !normalized.poster_url) {
        normalized.poster_url = await fetchPosterFromTmdb(normalized, tmdbApiKey);
      }
      return { action: "insert", normalized };
    };

    const CHUNK_SIZE = 10;
    for (let start = 0; start < records.length; start += CHUNK_SIZE) {
      const chunk = records.slice(start, start + CHUNK_SIZE);
      const outcomes = await Promise.all(chunk.map((record, offset) => prepareRecord(record, start + offset)));
      for (const outcome of outcomes) {
        if (outcome.action === "reject") {
          rejected.push({ index: outcome.index, errors: outcome.errors });
        } else if (outcome.action === "skip") {
          skipped += 1;
        } else {
          toInsert.push(outcome.normalized);
          inserted += 1;
        }
      }
      if (typeof onProgress === "function") {
        onProgress({ done: Math.min(start + chunk.length, total), total });
      }
      await pause();
    }

    if (toInsert.length) {
      const insertedAuditEvents = [];
      const insertedRecords = [];
      const storedHere = new Set();
      // Acquire the write lock before reading restore state. Otherwise a worker
      // commit between that read and the insert can cause SQLITE_BUSY_SNAPSHOT.
      // Everything a row holds is worked out before the lock, with the event loop
      // free; null is worked out here.
      const paramsFor = (normalized, historyOnly) => {
        const telemetryVal = historyOnly ? historyOnlyTelemetry(normalized) : normalized.sync_dispatch_telemetry || telemetryForRecord?.(normalized) || defaultTelemetry(normalized);
        const resolvedTelemetry = resolveTelemetryFields(telemetryVal, historyOnly ? null : normalized.sync_dispatch_json, normalized);
        return watchRowParams({
          ...normalized,
          sync_dispatch_telemetry: resolvedTelemetry.text,
          sync_dispatch_json: resolvedTelemetry.json,
        });
      };
      // An episode without a show name takes one from the stored rows, this import's included.
      const needsStoredShowName = (normalized) => normalized.media_type === "episode" && showTitleFrom(normalized.show_title || normalized.title) === "Unknown Show";
      const storeRows = (preparedRows) => {
        // Nothing can change the restore state while this transaction holds the write lock.
        for (const rowSource of new Set(toInsert.map((normalized) => normalized.source))) assertRestoreWriteAllowed(rowSource);
        for (const [index, normalized] of toInsert.entries()) {
          const historyOnly = preparedRows ? preparedRows[index].historyOnly : isBeforeUnwatch(normalized);
          const params = preparedRows?.[index].params || paramsFor(normalized, historyOnly);
          // Another import may have stored the same play since the check above.
          const play = JSON.stringify([params.media_key, normalized.watched_at]);
          if (storedHere.has(play) || findExistingStmt.get(params.media_key, normalized.watched_at)) {
            skipped += 1;
            inserted -= 1;
            continue;
          }
          storedHere.add(play);
          // Queue show progress update
          if (!atomicFileBatch) queueProgressUpdateForRecord(normalized);
          const id = crypto.randomUUID();
          const storedAt = Date.now();
          insertWatchStmt.run({ id, ...params, created_at: storedAt, updated_at: storedAt });
          if (!historyOnly && isWatchedAction(normalized) && ["movie", "tv"].includes(normalized.media_type)) {
            recordCompletedWatchRemoval(normalized, { config, timestamp: storedAt, eventId: id });
          }
          insertedRecords.push({ id, historyOnly, ...normalized, watched_at: params.watched_at, media_key: params.media_key });
          insertedAuditEvents.push({
            eventType: isWatchedAction(normalized) ? "history_added" : "history_state_recorded",
            timestamp: storedAt,
            action: normalized.sync_action,
            watchRecordId: id,
            mediaKey: params.media_key,
            mediaType: normalized.media_type,
            title: normalized.title,
            showTitle: params.show_title,
            source: normalized.source,
            sourceEvent: normalized.watch_provenance?.event,
            phase: normalized.watch_provenance?.phase,
            watchProvenance: normalized.watch_provenance,
            ids: { imdb: normalized.imdb_id, tmdb: normalized.tmdb_id, tvdb: normalized.tvdb_id },
            season: normalized.season,
            episode: normalized.episode,
            itemId: normalized.watch_provenance?.item_id,
            sessionId: normalized.watch_provenance?.session_id,
            user: normalized.watch_provenance?.user,
            device: normalized.watch_provenance?.device,
            deviceId: normalized.watch_provenance?.device_id,
            client: normalized.watch_provenance?.client,
            clientVersion: normalized.watch_provenance?.client_version,
            details: "Watch record imported into Plekt history and queued for canonical outbound sync.",
            payload: { record: normalized, import: true, storedAt },
          });
        }
        if (atomicFileBatch) {
          recordWatchAuditEvents(insertedAuditEvents, { strict: true });
          for (const record of insertedRecords) {
            if (isWatchedAction(record) && !record.historyOnly) {
              upsertPlaystateForMediaSync(mediaFromRecord(record), "watched", record.watched_at, { strictAudit: true });
            }
          }
        }
      };
      for (let attempt = 1, stored = false; !stored; attempt += 1) {
        const mark = playstateMarkStmt.get();
        const preparedRows = [];
        for (const normalized of toInsert) {
          const historyOnly = isBeforeUnwatch(normalized);
          preparedRows.push({ historyOnly, params: needsStoredShowName(normalized) ? null : paramsFor(normalized, historyOnly) });
          await pause();
        }
        stored = db.transaction(() => {
          const current = playstateMarkStmt.get() === mark;
          if (!current && attempt < UNWATCH_CHECK_ATTEMPTS) return false;
          storeRows(current ? preparedRows : null);
          return true;
        }).immediate();
      }
      try {
      if (atomicFileBatch) for (const record of insertedRecords) queueProgressUpdateForRecord(record);
      if (!atomicFileBatch) for (const events of batches(insertedAuditEvents)) {
        recordWatchAuditEvents(events);
        await pause();
      }
      if (!atomicFileBatch) for (const normalized of insertedRecords) {
        await pause();
        // A watch deleted, or a title marked unwatched, since the rows were stored stays that way.
        if (isWatchedAction(normalized) && !normalized.historyOnly && historyRowExistsStmt.get(normalized.id) && !isBeforeUnwatch(normalized)) {
          await upsertPlaystateForMedia(mediaFromRecord(normalized), "watched", normalized.watched_at, { skipInvalidate: true });
        }
      }
      for (const normalized of insertedRecords) {
        await pause();
        if (prefetch && isWatchedAction(normalized) && (normalized.media_type === "movie" || normalized.tmdb_id || normalized.title)) {
          prefetchTmdbMetadataBackground(normalized.media_type, normalized.tmdb_id, normalized.title, normalized.id, normalized).catch(() => null);
        }
      }
      } catch (error) {
        error.committedInserted = insertedRecords.length;
        throw error;
      } finally {
        try {
          await invalidateHistoryDerivedCaches("batchInsertWatchRecords");
        } catch (error) {
          error.committedInserted = insertedRecords.length;
          throw error;
        }
      }
      return { inserted, updated: 0, skipped, rejected };
    }
    return { inserted, updated: 0, skipped, rejected };
  }

  return { insertWatchRecordSync, prefetchWatchRecordAssets, insertWatchRecord, batchInsertWatchRecords };
}
