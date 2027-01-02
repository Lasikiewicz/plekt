import { selectMoviesStmt, selectByIdStmt, selectByMediaKeyStmt, selectAllEpisodesStmt, deleteByIdStmt, selectPlaystateStmt, updatePlaystateWatchedAtStmt, deletePlaystateByKeyStmt } from "./watchHistoryStatements.js";
import { cleanString, normalizeMediaType, canonicalTitleKey, showTitleFrom, mediaKeyFor, namesDifferToChange } from "./mediaRecordIdentity.js";
import { deleteProgressByKey } from "./playbackProgressRepository.js";
import { bumpDataVersion, db, parseJson, toJson, transaction } from "../db.js";
import { normalizeProviderOverrides, normalizeWatchProvenance } from "./watchProvenance.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { recordDeletedWatches } from "./companion/deletions.js";
import { queueShowProgressUpdate } from "./showProgressCache.js";
import { persistedWatchDerivedFields } from "./watchDerivedFields.js";
import { matchTitleIdentity } from "./syncMatchReport.js";

const updateWatchRowWatchedAtStmt = db.prepare("UPDATE watch_history SET watched_at = ?, updated_at = ? WHERE id = ?");
const dismissMatchByIdStmt = db.prepare("UPDATE watch_history SET sync_match_ignored_at = ? WHERE id = ? AND sync_match_ignored_at IS NULL");

export function createHistoryMutations({
  assertRestoreWriteAllowed, queueProgressUpdateForRecord, normalizeWatchedAt,
  resolveTelemetryFields, relatedTrackedWatchRowsForDateEdit, isPlektTrackedWatchRow,
  upsertPlaystateStmt, invalidateHistoryDerivedCaches, showGroupKeys, recordDeletedWatchSuppression,
}) {
  // A manual mark in Silo has no date, so its deletion must be remembered or the next scan imports it again (Decision 93).
  const rememberDeletedSiloWatches = (rows) => {
    for (const row of rows) if (String(row.source || "").toLowerCase() === "silo") recordDeletedWatchSuppression(row);
  };

  async function updateWatchRecord(id, fields = {}, { preserveDispatchState = false, auditSource = "manual" } = {}) {
    assertRestoreWriteAllowed(auditSource);
    if (!id) return { ok: false, error: "id is required" };
    const existing = selectByIdStmt.get(String(id)) || selectByMediaKeyStmt.all(String(id))[0];
    if (!existing) return { ok: false, error: "Watch record not found" };
    const targetId = existing.id;

    // Queue old show title
    queueProgressUpdateForRecord(existing);

    const sets = [];
    const params = [];
    let normalizedWatchedAt = "";
    if (fields.watched_at != null) {
      normalizedWatchedAt = normalizeWatchedAt(fields.watched_at);
      if (!normalizedWatchedAt) return { ok: false, error: "Invalid watched_at value" };
      sets.push("watched_at = ?"); params.push(normalizedWatchedAt);
    }
    if (fields.poster_url != null) { sets.push("poster_url = ?"); params.push(String(fields.poster_url).trim()); }
    if (fields.logo_url != null) { sets.push("logo_url = ?"); params.push(String(fields.logo_url).trim()); }
    if (fields.backdrop_url != null) { sets.push("backdrop_url = ?"); params.push(String(fields.backdrop_url).trim()); }
    if (fields.imdb_id != null) { sets.push("imdb_id = ?"); params.push(String(fields.imdb_id).trim()); }
    if (fields.tmdb_id != null) { sets.push("tmdb_id = ?"); params.push(String(fields.tmdb_id).trim()); }
    if (fields.tvdb_id != null) { sets.push("tvdb_id = ?"); params.push(String(fields.tvdb_id).trim()); }
    let providerOverridesChanged = false;
    if (fields.provider_overrides != null || fields.providerOverrides != null) {
      const nextOverrides = normalizeProviderOverrides(fields.provider_overrides || fields.providerOverrides);
      const currentProvenance = normalizeWatchProvenance(existing.watch_provenance) || {};
      const nextProvenance = normalizeWatchProvenance({
        ...currentProvenance,
        provider_overrides: nextOverrides || undefined,
      });
      sets.push("watch_provenance = ?");
      params.push(toJson(nextProvenance));
      providerOverridesChanged = true;
    }
    const identityChanged = fields.imdb_id != null || fields.tmdb_id != null || fields.tvdb_id != null;
    if (identityChanged || providerOverridesChanged) {
      sets.push("sync_match_ignored_at = NULL");
    }
    if ((identityChanged || providerOverridesChanged) && !preserveDispatchState) {
      const fixText = "Identity updated via Fix Match. Pending outbound sync.";
      const resolved = resolveTelemetryFields(fixText, null, existing);
      sets.push("sync_dispatch_telemetry = ?", "sync_dispatch_json = ?", "sync_retry_count = ?", "sync_next_retry_at = ?");
      params.push(resolved.text, resolved.json, 0, 0);
    }
    if (fields.title != null) {
      const derivedTitle = persistedWatchDerivedFields({
        title: String(fields.title).trim(),
        media_type: existing.media_type,
        season: existing.season,
        episode: existing.episode,
      });
      const title = derivedTitle.title;
      if (title) { sets.push("title = ?", "title_lower = ?"); params.push(title, title.toLowerCase()); }
      // Queue new show title
      if (existing.media_type === "episode") {
        queueShowProgressUpdate(showTitleFrom(title));
      }
    }
    if (fields.youtube_url != null) { sets.push("youtube_url = ?"); params.push(String(fields.youtube_url).trim()); }
    if (!sets.length) return { ok: false, error: "No valid fields to update" };

    // Fix Match corrects a row's identity in place, and that must also move it
    // onto the media_key its new identity computes to - otherwise it stays
    // grouped under its old (often title-only) key forever, permanently split
    // from any other row for the same item, with the edit-date list, playstate,
    // and history-audit trail all still keyed by the stale identity.
    const oldMediaKey = existing.media_key;
    let newMediaKey = oldMediaKey;
    if (identityChanged) {
      newMediaKey = mediaKeyFor({
        ...existing,
        imdb_id: fields.imdb_id != null ? String(fields.imdb_id).trim() : existing.imdb_id,
        tmdb_id: fields.tmdb_id != null ? String(fields.tmdb_id).trim() : existing.tmdb_id,
        tvdb_id: fields.tvdb_id != null ? String(fields.tvdb_id).trim() : existing.tvdb_id,
      });
      if (newMediaKey !== oldMediaKey) { sets.push("media_key = ?"); params.push(newMediaKey); }
    }

    const updatedAt = Date.now();
    sets.push("updated_at = ?"); params.push(updatedAt);
    params.push(String(targetId));
    db.prepare(`UPDATE watch_history SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    recordWatchAuditEvent({
      eventType: "history_record_updated",
      timestamp: updatedAt,
      action: existing.sync_action || "watched",
      watchRecordId: targetId,
      mediaKey: existing.media_key,
      mediaType: existing.media_type,
      title: fields.title != null ? String(fields.title).trim() : existing.title,
      showTitle: existing.show_title,
      source: auditSource,
      ids: {
        imdb: existing.imdb_id,
        tmdb: fields.tmdb_id != null ? String(fields.tmdb_id).trim() : existing.tmdb_id,
        tvdb: fields.tvdb_id != null ? String(fields.tvdb_id).trim() : existing.tvdb_id,
      },
      season: existing.season,
      episode: existing.episode,
      status: "updated",
      details: preserveDispatchState
        ? "Provider IDs enriched from TMDB metadata without resetting outbound dispatch state."
        : "Stored watch history record updated in Plekt.",
      payload: { fields, previousRecord: existing, updatedAt, preserveDispatchState },
    });
    if (normalizedWatchedAt && existing.media_key) {
      const relatedRows = relatedTrackedWatchRowsForDateEdit(existing);
      transaction(() => {
        for (const row of relatedRows) {
          updateWatchRowWatchedAtStmt.run(normalizedWatchedAt, updatedAt, row.id);
        }
      });
      for (const mediaKey of new Set(relatedRows.map((row) => row.media_key).filter(Boolean))) {
        updatePlaystateWatchedAtStmt.run(normalizedWatchedAt, updatedAt, mediaKey);
      }
    }
    if (normalizedWatchedAt && existing.media_key) {
      updatePlaystateWatchedAtStmt.run(normalizedWatchedAt, updatedAt, existing.media_key);
    }

    // The row just moved to newMediaKey - roll the old key's playstate back to
    // whatever else still lives there (or drop it if nothing does), and fold
    // this row into whatever the new key's playstate already reflects, the same
    // reconciliation deleteWatchDate does when a row leaves a media_key. Both
    // writes below share the single `updatedAt` captured above rather than
    // taking fresh Date.now() calls: getPlaystateForMediaSync's title-based
    // fallback can surface either key's playstate row for a shared title, and
    // choosing between them by millisecond-resolution updated_at would make the
    // outcome depend on how much work happens between the two writes here.
    if (identityChanged && newMediaKey !== oldMediaKey) {
      if (oldMediaKey) {
        const oldRemaining = selectByMediaKeyStmt.all(oldMediaKey).filter(isPlektTrackedWatchRow);
        if (oldRemaining.length) {
          const oldLatest = oldRemaining.reduce((best, row) => (String(row.watched_at || "") > String(best.watched_at || "") ? row : best));
          updatePlaystateWatchedAtStmt.run(oldLatest.watched_at, updatedAt, oldMediaKey);
        } else {
          deletePlaystateByKeyStmt.run(oldMediaKey);
        }
      }
      const newSiblings = selectByMediaKeyStmt.all(newMediaKey).filter(isPlektTrackedWatchRow);
      if (newSiblings.length) {
        const newLatest = newSiblings.reduce((best, row) => (String(row.watched_at || "") > String(best.watched_at || "") ? row : best));
        const existingNewPlaystate = selectPlaystateStmt.get(newMediaKey);
        const sources = new Set(parseJson(existingNewPlaystate?.sources, []) || []);
        if (newLatest.source) sources.add(newLatest.source);
        upsertPlaystateStmt.run({
          media_key: newMediaKey,
          title: newLatest.title,
          title_lower: (newLatest.title || "").toLowerCase(),
          media_type: newLatest.media_type,
          state: "watched",
          watched_at: newLatest.watched_at,
          last_source: newLatest.source || existingNewPlaystate?.last_source || "manual",
          sources: toJson([...sources].sort()),
          imdb_id: newLatest.imdb_id || existingNewPlaystate?.imdb_id || null,
          tmdb_id: newLatest.tmdb_id || existingNewPlaystate?.tmdb_id || null,
          tvdb_id: newLatest.tvdb_id || existingNewPlaystate?.tvdb_id || null,
          season: newLatest.season,
          episode: newLatest.episode,
          poster_url: newLatest.poster_url || existingNewPlaystate?.poster_url || null,
          updated_at: updatedAt,
        });
      }
    }

    await invalidateHistoryDerivedCaches("updateWatchRecord");
    return { ok: true };
  }

  // Hides the match warning for every current watch of each title, using the
  // same identity the list is grouped by. The media key alone is not enough:
  // different non-Latin titles can share one (see matchTitleIdentity).
  // updated_at must stay as it is: the outbound queue and Up Next read a newer
  // value as a changed watch. Nothing derived from history depends on this
  // marker, so the version moves without waiting for show totals or a push.
  async function dismissSyncMatchRecords(ids = []) {
    assertRestoreWriteAllowed("manual");
    const ignoredAt = Date.now();
    let changed = 0;
    const results = transaction(() => ids.map((id) => {
      const existing = selectByIdStmt.get(String(id));
      if (!existing) return { ok: false, id, error: "Watch record not found" };
      const identity = matchTitleIdentity(existing);
      const watches = existing.media_key
        ? selectByMediaKeyStmt.all(existing.media_key).filter((row) => matchTitleIdentity(row) === identity)
        : [existing];
      for (const row of watches) changed += dismissMatchByIdStmt.run(ignoredAt, row.id).changes;
      return { ok: true, id: String(existing.id), ignoredAt };
    }));
    if (changed) bumpDataVersion("dismissSyncMatchRecords", { adoptTrigger: true });
    return results;
  }

  // Update a set of existing watch rows in one transaction. This is deliberately
  // separate from updateWatchRecord: the single-row editor keeps same-day episode
  // echo rows synchronized, while a season/show edit must stamp exactly the rows
  // the caller selected. In particular, a release-date season edit can assign a
  // different date to every episode without rewriting another genuine watch or
  // creating a new history row.
  async function updateWatchDates(updates = []) {
    assertRestoreWriteAllowed("manual");
    if (!Array.isArray(updates) || !updates.length) {
      return { ok: false, error: "updates is required" };
    }
    if (updates.length > 500) {
      return { ok: false, error: "Too many watch dates in one update" };
    }

    const resolved = [];
    const seenIds = new Set();
    for (const update of updates) {
      const requestedId = String(update?.id || "").trim();
      const requestedMediaKey = String(update?.media_key || "").trim();
      const existing = requestedId
        ? selectByIdStmt.get(requestedId)
        : requestedMediaKey
          ? selectByMediaKeyStmt.all(requestedMediaKey)
            .filter(isPlektTrackedWatchRow)
            .sort((a, b) => String(b.watched_at || "").localeCompare(String(a.watched_at || "")))[0]
          : null;
      if (!existing) return { ok: false, error: `Watch record not found${requestedId ? `: ${requestedId}` : ""}` };
      if (!isPlektTrackedWatchRow(existing)) return { ok: false, error: "Only watched records can be date-edited" };
      if (seenIds.has(existing.id)) return { ok: false, error: `Duplicate watch record: ${existing.id}` };

      const date = new Date(update?.watched_at);
      if (!update?.watched_at || Number.isNaN(date.getTime())) {
        return { ok: false, error: `Invalid watched_at value for ${existing.id}` };
      }

      seenIds.add(existing.id);
      resolved.push({ existing, watchedAt: date.toISOString() });
    }

    const updatedAt = Date.now();
    const mediaKeys = new Set(resolved.map(({ existing }) => existing.media_key).filter(Boolean));
    for (const { existing } of resolved) queueProgressUpdateForRecord(existing);

    transaction(() => {
      for (const { existing, watchedAt } of resolved) {
        updateWatchRowWatchedAtStmt.run(watchedAt, updatedAt, existing.id);
        recordWatchAuditEvent({
          eventType: "history_record_updated",
          timestamp: updatedAt,
          action: existing.sync_action || "watched",
          watchRecordId: existing.id,
          mediaKey: existing.media_key,
          mediaType: existing.media_type,
          title: existing.title,
          showTitle: existing.show_title,
          source: "manual",
          ids: { imdb: existing.imdb_id, tmdb: existing.tmdb_id, tvdb: existing.tvdb_id },
          season: existing.season,
          episode: existing.episode,
          status: "updated",
          details: "Stored watch history date updated by a season/show date edit.",
          payload: { previousWatchedAt: existing.watched_at, watchedAt, operation: "bulk_watch_date_update" },
        });
      }

      // Keep the canonical playstate pointer at the latest remaining real watch
      // for each media key, even when the edit moves the representative row
      // earlier than an older or repeated viewing.
      for (const mediaKey of mediaKeys) {
        const remaining = selectByMediaKeyStmt.all(mediaKey).filter(isPlektTrackedWatchRow);
        const latest = remaining.reduce((best, row) => (
          String(row.watched_at || "") > String(best?.watched_at || "") ? row : best
        ), null);
        if (latest) updatePlaystateWatchedAtStmt.run(latest.watched_at, updatedAt, mediaKey);
      }
    });

    await invalidateHistoryDerivedCaches("updateWatchDates");
    return { ok: true, updated_ids: resolved.map(({ existing }) => existing.id) };
  }

  // `byUser` is a deletion the user asked for, not a row Plekt replaces or tidies away.
  function deleteWatchRecordByIdSync(id, { allowDuringRestore = false, byUser = false } = {}) {
    assertRestoreWriteAllowed("manual", { allowDuringRestore });
    if (!id) return false;
    const row = selectByIdStmt.get(String(id));
    if (row) queueProgressUpdateForRecord(row);
    transaction(() => {
    if (row) {
      recordWatchAuditEvent({
        eventType: "history_deleted",
        timestamp: Date.now(),
        action: row.sync_action || "watched",
        watchRecordId: row.id,
        mediaKey: row.media_key,
        mediaType: row.media_type,
        title: row.title,
        showTitle: row.show_title,
        source: row.source,
        ids: { imdb: row.imdb_id, tmdb: row.tmdb_id, tvdb: row.tvdb_id },
        season: row.season,
        episode: row.episode,
        status: "deleted",
        details: "Watch history row deleted from Plekt.",
        payload: { record: row },
      });
    }
    deleteByIdStmt.run(String(id));
    // playstate is a separate cached snapshot of "is this watched" and must be
    // reconciled here, not left for the caller to remember - a caller that
    // deletes the last remaining watch_history row for a media_key and skips
    // this leaves playstate stuck reporting "watched" for an item Plekt no
    // longer has any record of, which is exactly the drift that let Force Sync
    // and the Movies/TV Shows/History pages disagree with each other.
    if (row?.media_key) {
      const remaining = selectByMediaKeyStmt.all(row.media_key).filter(isPlektTrackedWatchRow);
      if (byUser) rememberDeletedSiloWatches([row]);
      if (byUser) recordDeletedWatches([row], { othersKept: remaining.length > 0 });
      if (remaining.length) {
        const remainingRow = remaining.reduce((best, r) => (String(r.watched_at || "") > String(best.watched_at || "") ? r : best));
        updatePlaystateWatchedAtStmt.run(remainingRow.watched_at, Date.now(), row.media_key);
      } else {
        deletePlaystateByKeyStmt.run(row.media_key);
      }
    }
    });
    return true;
  }

  async function deleteWatchRecordById(id, { skipInvalidate = false, allowDuringRestore = false, byUser = false } = {}) {
    const deleted = deleteWatchRecordByIdSync(id, { allowDuringRestore, byUser });
    if (deleted && !skipInvalidate) await invalidateHistoryDerivedCaches("deleteWatchRecordById");
    return deleted;
  }

  function deleteWatchRecordSync(media, { allowDuringRestore = false } = {}) {
    assertRestoreWriteAllowed(media?.source || "manual", { allowDuringRestore });
    const key = mediaKeyFor({
      title: media.title,
      type: media.type,
      imdb: media.ids?.imdb,
      tmdb: media.ids?.tmdb,
      tvdb: media.ids?.tvdb,
      season: media.season,
      episode: media.episode,
    });
    const rows = selectByMediaKeyStmt.all(key);
    if (!rows.length) return false;
    for (const row of rows) {
      queueProgressUpdateForRecord(row);
    }
    transaction(() => {
      for (const row of rows) {
        deleteByIdStmt.run(row.id);
        recordWatchAuditEvent({
          eventType: "history_deleted",
          timestamp: Date.now(),
          action: row.sync_action || "watched",
          watchRecordId: row.id,
          mediaKey: row.media_key,
          mediaType: row.media_type,
          title: row.title,
          showTitle: row.show_title,
          source: row.source,
          ids: { imdb: row.imdb_id, tmdb: row.tmdb_id, tvdb: row.tvdb_id },
          season: row.season,
          episode: row.episode,
          status: "deleted",
          details: "Watch history row deleted from Plekt.",
          payload: { record: row },
        });
      }
    });
    return true;
  }

  async function deleteWatchRecord(media, { skipInvalidate = false, allowDuringRestore = false } = {}) {
    const deleted = deleteWatchRecordSync(media, { allowDuringRestore });
    if (deleted && !skipInvalidate) await invalidateHistoryDerivedCaches("deleteWatchRecord");
    return deleted;
  }

  // Permanently delete a single library item and every trace of its history:
  // all watch_history plays that collapse into the same card, plus the matching
  // playstate and playback_progress rows. Matching is by shared external ID
  // (imdb/tmdb/tvdb); only when the anchor has no IDs do we fall back to title.
  async function deleteMovieByWatchId(id, { skipInvalidate = false } = {}) {
    assertRestoreWriteAllowed("manual");
    const anchor = selectByIdStmt.get(String(id || ""));
    if (!anchor) return { found: false, deleted: 0 };

    const imdb = cleanString(anchor.imdb_id);
    const tmdb = cleanString(anchor.tmdb_id);
    const tvdb = cleanString(anchor.tvdb_id);
    const titleKey = canonicalTitleKey(anchor.title);
    const hasId = Boolean(imdb || tmdb || tvdb);

    const matches = selectMoviesStmt.all().filter((row) => {
      if (hasId) {
        return (imdb && cleanString(row.imdb_id) === imdb)
          || (tmdb && cleanString(row.tmdb_id) === tmdb)
          || (tvdb && cleanString(row.tvdb_id) === tvdb);
      }
      return canonicalTitleKey(row.title) === titleKey && !namesDifferToChange(anchor, row);
    });
    if (!matches.some((row) => row.id === anchor.id)) matches.push(anchor);

    const mediaKeys = new Set();
    transaction(() => {
      recordDeletedWatches(matches);
      rememberDeletedSiloWatches(matches);
      for (const row of matches) {
        deleteByIdStmt.run(row.id);
        if (row.media_key) mediaKeys.add(row.media_key);
      }
      for (const key of mediaKeys) {
        deletePlaystateByKeyStmt.run(key);
        deleteProgressByKey(key);
      }
    });

    if (!skipInvalidate) await invalidateHistoryDerivedCaches("deleteMovieByWatchId");
    return { found: true, deleted: matches.length, title: anchor.title };
  }

  // Permanently delete a TV show and every stored episode row belonging to the
  // same show cluster. The cluster logic keeps a reboot with the same title
  // separate when provider identities are available, while still removing all
  // plays for the selected show. Unmatched rows have no safe show identity, so
  // only the selected media key is removed in that case.
  async function deleteShowByWatchId(id, { skipInvalidate = false } = {}) {
    assertRestoreWriteAllowed("manual");
    const anchor = selectByIdStmt.get(String(id || ""));
    if (!anchor || normalizeMediaType(anchor.media_type) !== "episode") return { found: false, deleted: 0 };

    const episodeRows = selectAllEpisodesStmt.all();
    const anchorRow = episodeRows.find((row) => String(row.id) === String(anchor.id)) || anchor;
    const showTitle = showTitleFrom(anchor.show_title || anchor.title);
    const isUnmatched = !showTitle || /^unknown show$/i.test(showTitle);
    let matches = [];

    if (isUnmatched) {
      matches = episodeRows.filter((row) => row.media_key && row.media_key === anchor.media_key);
    } else {
      const groupKeys = showGroupKeys(episodeRows);
      const anchorGroupKey = groupKeys.get(anchorRow);
      matches = anchorGroupKey == null
        ? episodeRows.filter((row) => canonicalTitleKey(showTitleFrom(row.show_title || row.title)) === canonicalTitleKey(showTitle)
          && !namesDifferToChange(anchorRow, row, true))
        : episodeRows.filter((row) => groupKeys.get(row) === anchorGroupKey
          && !namesDifferToChange(anchorRow, row, true));
    }
    if (!matches.some((row) => String(row.id) === String(anchor.id))) matches.push(anchor);

    const mediaKeys = new Set();
    transaction(() => {
      recordDeletedWatches(matches, { wholeShow: !isUnmatched });
      rememberDeletedSiloWatches(matches);
      for (const row of matches) {
        deleteByIdStmt.run(row.id);
        if (row.media_key) mediaKeys.add(row.media_key);
      }
      for (const key of mediaKeys) {
        deletePlaystateByKeyStmt.run(key);
        deleteProgressByKey(key);
      }
    });

    if (!skipInvalidate) await invalidateHistoryDerivedCaches("deleteShowByWatchId");
    return { found: true, deleted: matches.length, title: showTitle || anchor.title };
  }

  async function deleteMediaByWatchId(id, { mediaType = "", skipInvalidate = false } = {}) {
    const anchor = selectByIdStmt.get(String(id || ""));
    if (!anchor) return { found: false, deleted: 0 };
    const type = normalizeMediaType(anchor.media_type || mediaType);
    if (type === "movie") return deleteMovieByWatchId(id, { skipInvalidate });
    if (type === "episode") return deleteShowByWatchId(id, { skipInvalidate });
    return { found: false, deleted: 0 };
  }

  function deleteWatchRecordsByIds(ids = []) {
    assertRestoreWriteAllowed("manual");
    let deleted = 0;
    transaction(() => {
      for (const id of ids) {
        if (!id) continue;
        const row = selectByIdStmt.get(String(id));
        if (row) {
          queueProgressUpdateForRecord(row);
        }
        deleteByIdStmt.run(String(id));
        deleted += 1;
      }
    });
    return deleted;
  }

  return {
    updateWatchRecord, dismissSyncMatchRecords, updateWatchDates,
    deleteWatchRecordByIdSync, deleteWatchRecordById, deleteWatchRecordSync,
    deleteWatchRecord, deleteMovieByWatchId, deleteShowByWatchId,
    deleteMediaByWatchId, deleteWatchRecordsByIds,
  };
}
