import crypto from "node:crypto";
import { db } from "../db.js";
import { insertWatchStmt } from "./watchHistoryStatements.js";
import { mediaKeyFor } from "./mediaRecordIdentity.js";
import { assertOrderInsert } from "./episodeOrder.js";
import { captureTrackerDestinations } from "./trackerWriteIntents.js";
import { trackerProviderIds } from "./trackers/registry.js";
import { loadMediaConfig } from "./configStore.js";
import { fetchPosterFromTmdb } from "./tmdbClient.js";
import { recordWatchAuditEvent, recordWatchAuditEvents } from "./watchAudit.js";
import { recordWatchlistMutation } from "./personalWatchlistRepository.js";

export function createHistoryInserts({
  normalizeWatchRecord, validateWatchRecord, assertRestoreWriteAllowed,
  queueProgressUpdateForRecord, watchRowParams, isWatchedAction, findExistingStmt,
  prefetchTmdbMetadataBackground, invalidateHistoryDerivedCaches,
  resolveTelemetryFields, upsertPlaystateForMedia,
}) {
  // --- Watch history writes --------------------------------------------------
  // `id` lets a caller that is replacing a row keep that row's identity - see
  // applyManualUnwatch, where a superseding unwatched record stands in for the
  // watched one it replaced. It must name a row that no longer exists.
  function insertWatchRecordSync(record, { id: presetId = "", watchlistConfig = null, allowDuringRestore = false } = {}) {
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
    if (normalized.source !== "plex_personal_media" && isWatchedAction(normalized) && ["movie", "tv"].includes(normalized.media_type)) {
      recordWatchlistMutation({
        media: {
          type: normalized.media_type,
          title: normalized.title,
          tmdb_id: normalized.tmdb_id,
          tvdb_id: normalized.tvdb_id,
          imdb_id: normalized.imdb_id,
          poster_url: normalized.poster_url,
        },
        desiredState: "absent",
        origin: "watched",
        reason: "completed_watch",
        config: watchlistConfig,
        timestamp: storedAt,
        eventId: id,
        eventAt: normalized.watched_at,
        guardStale: true,
      });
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
    if (!String(normalized.source || "").toLowerCase().includes("import")) {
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

  async function batchInsertWatchRecords(records, {
    source = "trakt_import",
    telemetryForRecord = null,
    prefetch = true,
    onProgress = null,
  } = {}) {
    assertRestoreWriteAllowed(source);
    let inserted = 0;
    let skipped = 0;
    const rejected = [];
    const toInsert = [];
    const total = Array.isArray(records) ? records.length : 0;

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
    }

    if (toInsert.length) {
      const insertedAuditEvents = [];
      const insertedRecords = [];
      // Acquire the write lock before reading restore state. Otherwise a worker
      // commit between that read and the insert can cause SQLITE_BUSY_SNAPSHOT.
      db.transaction(() => {
        for (const normalized of toInsert) {
          assertRestoreWriteAllowed(normalized.source);
          // Queue show progress update
          queueProgressUpdateForRecord(normalized);
          const id = crypto.randomUUID();
          const telemetryVal = normalized.sync_dispatch_telemetry || telemetryForRecord?.(normalized) || defaultTelemetry(normalized);
          const resolvedTelemetry = resolveTelemetryFields(telemetryVal, normalized.sync_dispatch_json, normalized);
          const params = watchRowParams({
            ...normalized,
            sync_dispatch_telemetry: resolvedTelemetry.text,
            sync_dispatch_json: resolvedTelemetry.json,
          });
          const storedAt = Date.now();
          insertWatchStmt.run({ id, ...params, created_at: storedAt, updated_at: storedAt });
          if (isWatchedAction(normalized) && ["movie", "tv"].includes(normalized.media_type)) {
            recordWatchlistMutation({
              media: {
                type: normalized.media_type,
                title: normalized.title,
                tmdb_id: normalized.tmdb_id,
                tvdb_id: normalized.tvdb_id,
                imdb_id: normalized.imdb_id,
                poster_url: normalized.poster_url,
              },
              desiredState: "absent",
              origin: "watched",
              reason: "completed_watch",
              config,
              timestamp: storedAt,
              eventId: id,
              eventAt: normalized.watched_at,
              guardStale: true,
            });
          }
          insertedRecords.push({ id, ...normalized, watched_at: params.watched_at, media_key: params.media_key });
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
      }).immediate();
      recordWatchAuditEvents(insertedAuditEvents);
      for (const normalized of insertedRecords) {
        if (isWatchedAction(normalized)) {
          await upsertPlaystateForMedia({
            title: normalized.title,
            type: normalized.media_type,
            source: normalized.source,
            ids: {
              imdb: normalized.imdb_id || undefined,
              tmdb: normalized.tmdb_id || undefined,
              tvdb: normalized.tvdb_id || undefined,
            },
            season: normalized.season,
            episode: normalized.episode,
            posterUrl: normalized.poster_url || undefined,
            isValid: true,
          }, "watched", normalized.watched_at, { skipInvalidate: true });
        }
      }
      for (const normalized of insertedRecords) {
        if (prefetch && isWatchedAction(normalized) && (normalized.media_type === "movie" || normalized.tmdb_id || normalized.title)) {
          prefetchTmdbMetadataBackground(normalized.media_type, normalized.tmdb_id, normalized.title, normalized.id, normalized).catch(() => null);
        }
      }
      await invalidateHistoryDerivedCaches("batchInsertWatchRecords");
      return { inserted, updated: 0, skipped, rejected };
    }
    return { inserted, updated: 0, skipped, rejected };
  }

  return { insertWatchRecordSync, prefetchWatchRecordAssets, insertWatchRecord, batchInsertWatchRecords };
}
