import { selectAllEpisodesStmt } from "./watchHistoryStatements.js";
import { idEvidence, showTitleFrom, storedTitleGroupKey } from "./mediaRecordIdentity.js";
import { settledDestinationLines } from "./trackers/telemetry.js";
import { parseDispatchTelemetry, serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";
import { db } from "../db.js";
import { loadMediaConfig } from "./configStore.js";

export function createHistoryRepairs({
  mediaToWatchRecord, isPlektTrackedEpisodeRow, invalidateHistoryDerivedCaches,
  insertWatchRecord, deleteWatchRecordById, upsertPlaystateForMedia,
}) {
  // One-time repair for the Trakt play-history import incident (2026-08-19): the
  // feature originally inserted "trakt_import" watch rows with no
  // sync_dispatch_telemetry, so the scheduler's manual-dispatch retry sweep
  // treated every one of them as pending work and kept re-sending them to
  // every connected target, including back out to Trakt. The fix stops new
  // rows from being created this way (they now always carry settled
  // telemetry), but rows already inserted before the fix was deployed are
  // still sitting there with telemetry = NULL and still get swept up on every
  // scheduler tick. NULL telemetry on a "trakt_import" row uniquely identifies
  // this: the CSV/JSON bulk importer always writes telemetry via
  // defaultTelemetry(), and the play-history importer has written explicit
  // "skipped" telemetry since the fix, so nothing legitimate should ever have
  // a NULL value here.
  const STALE_TRAKT_IMPORT_TELEMETRY = [
    "Origin: trakt_import",
    "Loop-check: Skipped propagation",
    "Dispatch status: skipped",
    "Details: Historical play imported before dispatch telemetry was recorded on import; repaired to stop repeated re-dispatch.",
    ...settledDestinationLines("Historical import; not re-propagated"),
  ].join("\n");
  const selectStaleTraktImportRowsStmt = db.prepare(
    "SELECT id, title, watched_at, created_at FROM watch_history WHERE source = 'trakt_import' AND sync_action = 'watched' AND sync_dispatch_telemetry IS NULL ORDER BY created_at ASC",
  );
  const repairStaleTraktImportRowsStmt = db.prepare(
    "UPDATE watch_history SET sync_dispatch_telemetry = ?, sync_dispatch_json = ?, sync_retry_count = 0, sync_next_retry_at = 0, updated_at = ? WHERE source = 'trakt_import' AND sync_action = 'watched' AND sync_dispatch_telemetry IS NULL",
  );

  function auditStaleTraktImportRows({ sampleSize = 25 } = {}) {
    const rows = selectStaleTraktImportRowsStmt.all();
    return {
      count: rows.length,
      sample: rows.slice(0, sampleSize).map((row) => ({ id: row.id, title: row.title, watchedAt: row.watched_at, createdAt: row.created_at })),
    };
  }

  function repairStaleTraktImportRows() {
    const { json } = serializeDispatchTelemetry({
      ...parseDispatchTelemetry(STALE_TRAKT_IMPORT_TELEMETRY),
      settled: true,
      ingestPath: "historical_import",
    });
    const result = repairStaleTraktImportRowsStmt.run(STALE_TRAKT_IMPORT_TELEMETRY, json, Date.now());
    return { repaired: result.changes };
  }

  // General-purpose version of the repair above, for any code path (not just
  // the Trakt play-history importer) that pushes a canonical watched/unwatched
  // replay without writing the result back onto the row it replayed - e.g.
  // propagateWatchDateRemoval/propagateCorrectedWatchDate in routes/media.js,
  // which call syncCanonicalPlaystate to re-dispatch an *existing* row's state
  // but never call updateWatchTelemetry afterward. A row like that can be left
  // with telemetry that never reflects a completed dispatch, which the
  // scheduler's manual-dispatch retry sweep (syncPendingManualDispatches in
  // scheduled.js) either sees as "pending" forever or eventually gives up on
  // after SYNC_RETRY_MAX_ATTEMPTS - at which point nothing retries it again
  // without a manual "Retry Sync" click.
  //
  // This targets exactly those two unambiguous signatures rather than a fuzzy
  // "does this look synced" check: NULL/empty telemetry (nothing legitimate
  // leaves it blank past the very first write) and a retry count that has
  // already hit the scheduler's own give-up threshold (10 - see
  // SYNC_RETRY_MAX_ATTEMPTS in scheduled.js; duplicated here rather than
  // imported, since scheduled.js imports heavily from this module and importing
  // back would create a cycle). The repair does not fabricate a "settled"
  // telemetry the way the Trakt-specific repair above does - it only resets the
  // retry bookkeeping so the row becomes eligible again, and lets the existing,
  // already-tested manual-dispatch sweep perform a real dispatch and record
  // what actually happened.
  const STALE_PENDING_WATCH_RETRY_MAX_ATTEMPTS = 10;
  const selectStalePendingWatchRowsStmt = db.prepare(
    `SELECT id, title, source, watched_at, sync_retry_count, sync_dispatch_telemetry, created_at FROM watch_history
     WHERE sync_action = 'watched'
       AND (sync_dispatch_telemetry IS NULL OR TRIM(sync_dispatch_telemetry) = '' OR sync_retry_count >= ?)
     ORDER BY created_at ASC`,
  );
  const repairStalePendingWatchRowsStmt = db.prepare(
    `UPDATE watch_history SET sync_retry_count = 0, sync_next_retry_at = 0, updated_at = ?
     WHERE sync_action = 'watched'
       AND (sync_dispatch_telemetry IS NULL OR TRIM(sync_dispatch_telemetry) = '' OR sync_retry_count >= ?)`,
  );

  function auditStalePendingWatchRows({ sampleSize = 25 } = {}) {
    const rows = selectStalePendingWatchRowsStmt.all(STALE_PENDING_WATCH_RETRY_MAX_ATTEMPTS);
    return {
      count: rows.length,
      sample: rows.slice(0, sampleSize).map((row) => ({
        id: row.id,
        title: row.title,
        source: row.source,
        watchedAt: row.watched_at,
        retryCount: row.sync_retry_count,
        telemetry: row.sync_dispatch_telemetry || null,
        createdAt: row.created_at,
      })),
    };
  }

  function repairStalePendingWatchRows() {
    const result = repairStalePendingWatchRowsStmt.run(Date.now(), STALE_PENDING_WATCH_RETRY_MAX_ATTEMPTS);
    return { repaired: result.changes };
  }

  // Read-only detector for a different aftermath of the same deleteWatchDates
  // media_key-split bug: before that fix, deleting a "duplicate" could wrongly
  // decide nothing remained for an episode and push a *real* mark-unplayed to
  // Plex/Emby/Jellyfin, even though a genuine earlier watch (stored under a
  // different media_key for the same show/season/episode) still existed. The
  // automatic Emby/Jellyfin/Plex unwatched-fallback polls then correctly - by
  // their own logic - observed that real external unplayed state and recorded
  // it as Plekt's own canonical unwatched row, faithfully copying the
  // corruption back in rather than causing it.
  //
  // The fingerprint: for one show/season/episode, an older row exists with
  // sync_action='watched' under media_key A, and a newer row exists with
  // sync_action='unwatched' under a *different* media_key B. A genuine user
  // unwatch would have found and superseded the existing watched row (via
  // findWatchedByAnyMediaKey in applyUnwatchedTransition) rather than leaving
  // it behind under its own key - so a split like this, with the unwatch
  // strictly newer than the watch it shadows, is a strong signal of this
  // specific chain of events rather than an intentional unwatch.
  //
  // Deliberately audit-only by default (see auditSplitIdentityUnwatches):
  // reverting an unwatch that really was intentional would itself be a phantom
  // watch. Shared by the audit and the (separately opt-in) repair below so both
  // use the exact same fingerprint - returns full rows, not the trimmed shape
  // the audit endpoint reports.
  function findSplitIdentityUnwatchCandidates() {
    const rows = selectAllEpisodesStmt.all().filter(isPlektTrackedEpisodeRow);
    const groups = new Map();
    for (const row of rows) {
      const showKey = storedTitleGroupKey(showTitleFrom(row.show_title || row.title));
      const season = row.season == null ? null : Number(row.season);
      const episode = row.episode == null ? null : Number(row.episode);
      if (!showKey || season == null || episode == null) continue;
      const groupKey = `${showKey}|s${season}e${episode}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(row);
    }

    const candidates = [];
    for (const groupRows of groups.values()) {
      const distinctKeys = new Set(groupRows.map((row) => row.media_key).filter(Boolean));
      if (distinctKeys.size < 2) continue;

      const watchedRows = groupRows.filter((row) => (row.sync_action || "watched") === "watched");
      const unwatchedRows = groupRows.filter((row) => row.sync_action === "unwatched");
      if (!watchedRows.length || !unwatchedRows.length) continue;

      const newest = (list) => list.reduce((best, row) => (Number(row.updated_at || 0) > Number(best.updated_at || 0) ? row : best));
      const newestWatched = newest(watchedRows);
      const newestUnwatched = newest(unwatchedRows);
      if (newestWatched.media_key === newestUnwatched.media_key) continue;
      if (Number(newestUnwatched.updated_at || 0) <= Number(newestWatched.updated_at || 0)) continue;

      candidates.push({ show: groupRows[0].show_title || showTitleFrom(groupRows[0].title), watchedRow: newestWatched, unwatchedRow: newestUnwatched });
    }
    return candidates;
  }

  // Deliberately audit-only: reverting an unwatch that really was intentional
  // would itself be a phantom watch, so this surfaces candidates for review
  // rather than restoring anything automatically.
  function auditSplitIdentityUnwatches({ sampleSize = 50 } = {}) {
    const candidates = findSplitIdentityUnwatchCandidates();
    const findings = candidates.map(({ show, watchedRow, unwatchedRow }) => ({
      show,
      season: watchedRow.season,
      episode: watchedRow.episode,
      watchedRow: {
        id: watchedRow.id, mediaKey: watchedRow.media_key, watchedAt: watchedRow.watched_at,
        source: watchedRow.source, updatedAt: watchedRow.updated_at,
      },
      unwatchedRow: {
        id: unwatchedRow.id, mediaKey: unwatchedRow.media_key, watchedAt: unwatchedRow.watched_at,
        source: unwatchedRow.source, updatedAt: unwatchedRow.updated_at, telemetry: unwatchedRow.sync_dispatch_telemetry || null,
      },
    }));
    return { count: findings.length, sample: findings.slice(0, sampleSize) };
  }

  // Opt-in repair for the candidates auditSplitIdentityUnwatches finds. For
  // each one: deletes the shadowing unwatched row and restores playstate to
  // the shadowed watched row's own date. This only fixes Plekt's own
  // database - it deliberately does not import a syncOrchestrator dependency
  // (see the backend module discipline rule against cycles back into modules
  // dataRepo.js is itself imported by), so the caller is responsible for
  // re-pushing the corrected "watched" state to Plex/Emby/Jellyfin/Trakt using
  // the returned media-shaped objects, the same way propagateWatchDateRemoval
  // in routes/media.js already does for the equivalent single-item case.
  async function repairSplitIdentityUnwatches() {
    const candidates = findSplitIdentityUnwatchCandidates();
    const restored = [];
    for (const { watchedRow, unwatchedRow } of candidates) {
      const media = {
        title: watchedRow.title,
        type: watchedRow.media_type,
        season: watchedRow.season,
        episode: watchedRow.episode,
        show_title: watchedRow.show_title,
        isValid: true,
        source: "manual",
        watched_at: watchedRow.watched_at,
        ids: { imdb: watchedRow.imdb_id || undefined, tmdb: watchedRow.tmdb_id || undefined, tvdb: watchedRow.tvdb_id || undefined },
      };
      await deleteWatchRecordById(unwatchedRow.id, { skipInvalidate: true });
      // Upsert, not a plain UPDATE: the original bug could have deleted the
      // playstate row entirely (not just left it stale), so there may be
      // nothing at watchedRow.media_key for an UPDATE to find.
      await upsertPlaystateForMedia(media, "watched", watchedRow.watched_at, { skipInvalidate: true });
      restored.push(media);
    }
    if (restored.length) await invalidateHistoryDerivedCaches("repairSplitIdentityUnwatches");
    return { repaired: restored.length, media: restored };
  }

  // Read-only detector for a broader aftermath of the same mass false-unwatch
  // incident (2026-08-21) that auditSplitIdentityUnwatches targets, for
  // episodes where the shadowed watched row didn't survive at all - every row
  // left for the episode reads sync_action='unwatched', so there is nothing to
  // "restore" a playstate to, only rows to consolidate into a fresh watched one.
  //
  // The fingerprint: no row in the group currently reads watched, but at least
  // one of the unwatched rows came from an automatic source (plex/emby/jellyfin
  // - never "manual", which only a person or an explicit replay produces). A
  // genuine, intentional unwatch normally converges to one clean row via
  // applyUnwatchedTransition's own supersede/reuse logic; multiple automatic-
  // sourced unwatched rows (or even a single one with no surviving watched
  // sibling anywhere) sitting for the same episode is the same automatic-source-
  // cascade signature as the split-identity case, just missing its shadowed
  // watched half. The row with the oldest watched_at across the whole group is
  // treated as the best evidence of when the item was actually, genuinely
  // watched.
  //
  // This is a broader, less certain heuristic than auditSplitIdentityUnwatches
  // (there is no surviving watched row to confirm against), so it is even more
  // important that this stays audit-only until a human has reviewed real
  // candidates - an automatic source is also exactly what a genuine unwatch
  // performed directly on a media server (not through Plekt) looks like.
  const AUTOMATIC_UNWATCH_ROW_SOURCES = new Set(["plex", "emby", "jellyfin"]);

  // Titles written outside ASCII: only rows proven to be one title (a shared id, or one stored key) are consolidated
  // together, since the repair deletes them. A shared name is no proof when the ids differ or are missing.
  function provenParts(rows) {
    let parts = [];
    for (const row of rows) {
      const linked = parts.filter((part) => part.some((other) => other.media_key === row.media_key || idEvidence(other, row) === "shared"));
      parts = [...parts.filter((part) => !linked.includes(part)), [...linked.flat(), row]];
    }
    return parts;
  }

  function findLikelyFalseUnwatchCandidates() {
    const rows = selectAllEpisodesStmt.all().filter(isPlektTrackedEpisodeRow);
    const groups = new Map();
    for (const row of rows) {
      const showKey = storedTitleGroupKey(showTitleFrom(row.show_title || row.title));
      const season = row.season == null ? null : Number(row.season);
      const episode = row.episode == null ? null : Number(row.episode);
      if (!showKey || season == null || episode == null) continue;
      const groupKey = `${showKey}|s${season}e${episode}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(row);
    }

    const candidates = [];
    for (const [groupKey, named] of groups) {
      if (named.some((row) => (row.sync_action || "watched") === "watched")) continue;
      for (const groupRows of groupKey.startsWith("u.") ? provenParts(named) : [named]) {
        const automaticUnwatched = groupRows.filter(
          (row) => row.sync_action === "unwatched" && AUTOMATIC_UNWATCH_ROW_SOURCES.has(String(row.source || "").toLowerCase()),
        );
        if (!automaticUnwatched.length) continue;
        const bestEvidence = groupRows.reduce((best, row) => (String(row.watched_at || "") < String(best.watched_at || "") ? row : best));
        candidates.push({ show: groupRows[0].show_title || showTitleFrom(groupRows[0].title), rows: groupRows, bestEvidence });
      }
    }
    return candidates;
  }

  function auditLikelyFalseUnwatches({ sampleSize = 50 } = {}) {
    const candidates = findLikelyFalseUnwatchCandidates();
    const findings = candidates.map(({ show, rows, bestEvidence }) => ({
      show,
      season: bestEvidence.season,
      episode: bestEvidence.episode,
      restoreUsing: { id: bestEvidence.id, watchedAt: bestEvidence.watched_at, source: bestEvidence.source },
      rows: rows.map((row) => ({
        id: row.id, mediaKey: row.media_key, watchedAt: row.watched_at, source: row.source,
        updatedAt: row.updated_at, telemetry: row.sync_dispatch_telemetry || null,
      })),
    }));
    return { count: findings.length, sample: findings.slice(0, sampleSize) };
  }

  // Opt-in repair for the candidates above: deletes every stale row for the
  // episode (none of them currently reads watched) and inserts one fresh
  // canonical "watched" record using the oldest row's own date as the best
  // evidence of when it was genuinely watched. Returns media-shaped objects for
  // the caller to re-push to Plex/Emby/Jellyfin/Trakt, the same contract
  // repairSplitIdentityUnwatches uses.
  async function repairLikelyFalseUnwatches() {
    const candidates = findLikelyFalseUnwatchCandidates();
    const watchlistConfig = await loadMediaConfig().catch(() => null);
    const restored = [];
    for (const { rows, bestEvidence } of candidates) {
      const media = {
        title: bestEvidence.title,
        type: bestEvidence.media_type,
        season: bestEvidence.season,
        episode: bestEvidence.episode,
        show_title: bestEvidence.show_title,
        isValid: true,
        source: "manual",
        watched_at: bestEvidence.watched_at,
        ids: { imdb: bestEvidence.imdb_id || undefined, tmdb: bestEvidence.tmdb_id || undefined, tvdb: bestEvidence.tvdb_id || undefined },
      };
      for (const row of rows) {
        await deleteWatchRecordById(row.id, { skipInvalidate: true });
      }
      const record = mediaToWatchRecord({ ...media, syncAction: "watched" }, "manual");
      record.sync_action = "watched";
      await insertWatchRecord(record, { skipInvalidate: true, watchlistConfig });
      await upsertPlaystateForMedia(media, "watched", bestEvidence.watched_at, { skipInvalidate: true });
      restored.push(media);
    }
    if (restored.length) await invalidateHistoryDerivedCaches("repairLikelyFalseUnwatches");
    return { repaired: restored.length, media: restored };
  }

  return {
    auditStaleTraktImportRows, repairStaleTraktImportRows, auditStalePendingWatchRows,
    repairStalePendingWatchRows, auditSplitIdentityUnwatches, repairSplitIdentityUnwatches,
    auditLikelyFalseUnwatches, repairLikelyFalseUnwatches,
  };
}
