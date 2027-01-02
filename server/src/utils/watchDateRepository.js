import crypto from "node:crypto";
import { db, transaction } from "../db.js";
import { cleanString, normalizeMediaType, canonicalTitleKey, showTitleFrom, mediaKeyFor, normalizeKeyPart, namesDifferToChange } from "./mediaRecordIdentity.js";
import { PLEX_PERSONAL_SOURCE, recordPlexPersonalSuppression } from "./plexPersonalSuppression.js";
import { settledDispatchTelemetry } from "./trackers/telemetry.js";
import { serializeDispatchTelemetry } from "./syncHistoryTelemetry.js";
import { normalizeWatchProvenance } from "./watchProvenance.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { recordDeletedWatches } from "./companion/deletions.js";
import { movieRowsForTitleKey } from "./titleCandidates.js";
import {
  WATCH_COLUMNS, insertWatchStmt, selectMoviesStmt, selectByIdStmt, selectByMediaKeyStmt,
  deleteByIdStmt, selectPlaystateStmt, updatePlaystateWatchedAtStmt, deletePlaystateByKeyStmt,
} from "./watchHistoryStatements.js";

export const MEDIA_SERVER_HISTORY_SOURCES = new Set(["plex", "emby", "jellyfin", "silo"]);

// Construct after dataRepo initializes the deleted_watch_suppressions table.
export function createWatchDateRepository({
  assertRestoreWriteAllowed, normalizeWatchedAt, canonicalMovieTitleKey,
  isPlektTrackedWatchRow, isPlektTrackedEpisodeRow, siblingWatchRowsFor,
  sameEventChainIdsFor, filterSameEventDuplicateRows, upsertPlaystateSync,
  playstateRowsForIdentity, queueProgressUpdateForRecord, invalidateHistoryDerivedCaches,
}) {
  const insertDeletedWatchSuppressionStmt = db.prepare("INSERT OR REPLACE INTO deleted_watch_suppressions (source, identity_key, watched_at, deleted_at) VALUES (?, ?, ?, ?)");
  const selectDeletedWatchSuppressionStmt = db.prepare("SELECT 1 FROM deleted_watch_suppressions WHERE source = ? AND identity_key = ? AND watched_at = ? LIMIT 1");
  const selectLastDeletedWatchStmt = db.prepare("SELECT MAX(deleted_at) AS deleted_at FROM deleted_watch_suppressions WHERE source = ? AND identity_key = ?");
  const promoteRowToWatchedStmt = db.prepare(
    `UPDATE watch_history
     SET sync_action = 'watched', sync_dispatch_telemetry = ?, sync_dispatch_json = ?, sync_retry_count = 0, sync_next_retry_at = 0,
         created_at = ?, updated_at = ?
     WHERE id = ?`,
  );

  // Same-UTC-day siblings are treated as duplicate rows describing the *same*
  // watch event (e.g. echoed across sources) and are kept in sync when the date
  // is edited. Siblings on a different day are independent rewatches and are
  // left alone, so editing one watch date can't silently overwrite another.
  function relatedTrackedWatchRowsForDateEdit(existing = {}) {
    // Movie history rows are independent rewatches. Updating one movie row
    // must not stamp every same-day sibling with the same time, otherwise the
    // per-watch editor can never preserve distinct watch times.
    if (existing.media_type !== "episode") return [];
    const day = String(existing.watched_at || "").slice(0, 10);
    if (!day) return [];
    return siblingWatchRowsFor(existing, namesDifferToChange).filter((row) => String(row.watched_at || "").slice(0, 10) === day);
  }

  // Every watch date recorded for the same movie/episode as `id`, oldest first -
  // powers the "Edit Watch Date" dialog's per-date list.
  async function getWatchDatesForRecord(id) {
    const existing = selectByIdStmt.get(String(id));
    if (!existing) return null;
    const rows = filterSameEventDuplicateRows([existing, ...siblingWatchRowsFor(existing, namesDifferToChange)])
      .map((row) => ({ id: row.id, watched_at: row.watched_at, source: row.source }))
      .sort((a, b) => String(a.watched_at || "").localeCompare(String(b.watched_at || "")));
    return {
      title: existing.title,
      media_type: existing.media_type,
      show_title: existing.show_title || null,
      season: existing.season,
      episode: existing.episode,
      rows,
    };
  }

  // Records an additional watch of the same movie/episode as `id` on a new date
  // (e.g. from the "Add another watch date" control), cloning that row's
  // identity fields rather than requiring the caller to resupply them.
  async function addWatchDate(id, watchedAtInput) {
    assertRestoreWriteAllowed("manual");
    const existing = selectByIdStmt.get(String(id));
    if (!existing) return { ok: false, error: "Watch record not found" };
    const watchedAt = normalizeWatchedAt(watchedAtInput);
    if (!watchedAt) return { ok: false, error: "Invalid watched_at value" };

    const mediaKey = existing.media_key;
    const siblings = mediaKey ? selectByMediaKeyStmt.all(mediaKey) : [existing];
    if (siblings.some((row) => row.watched_at === watchedAt)) {
      return { ok: false, error: "A watch on that date already exists" };
    }

    const newId = crypto.randomUUID();
    const params = {};
    for (const column of WATCH_COLUMNS) {
      if (column === "id" || column === "watched_at" || column === "sync_dispatch_telemetry" || column === "sync_dispatch_json") continue;
      params[column] = existing[column];
    }
    params.watched_at = watchedAt;
    const settled = settledDispatchTelemetry("manual", "Additional watch date added manually.", {
      targetDetail: "Additional watch date; not re-propagated",
      ingestPath: "manual",
      originConnectionId: existing.source_connection_id || "",
      originServerId: existing.source_server_id || "",
      action: "watched",
    });
    params.sync_dispatch_telemetry = settled.text;
    params.sync_dispatch_json = settled.json;
    const storedAt = Date.now();
    insertWatchStmt.run({ id: newId, ...params, created_at: storedAt, updated_at: storedAt });
    recordWatchAuditEvent({
      eventType: "history_added",
      timestamp: storedAt,
      action: "watched",
      watchRecordId: newId,
      mediaKey,
      mediaType: existing.media_type,
      title: existing.title,
      showTitle: existing.show_title,
      source: "manual",
      ids: { imdb: existing.imdb_id, tmdb: existing.tmdb_id, tvdb: existing.tvdb_id },
      season: existing.season,
      episode: existing.episode,
      details: "Additional watch date added manually to Plekt history.",
      payload: { copiedFromRecordId: existing.id, watchedAt },
    });

    if (mediaKey) {
      const currentPlaystate = selectPlaystateStmt.get(mediaKey);
      if (!currentPlaystate || String(watchedAt) > String(currentPlaystate.watched_at || "")) {
        updatePlaystateWatchedAtStmt.run(watchedAt, Date.now(), mediaKey);
      }
    }

    await invalidateHistoryDerivedCaches("addWatchDate");
    return { ok: true, id: newId };
  }

  // After deleting a watch row, is there anything left to treat as "still
  // watched"? An exact media_key match alone can miss a surviving row: two
  // watch_history rows for the same real episode/movie can carry different
  // media_keys (one from a provider-ID match, one from an older title-fallback
  // insert - the same identity split fixed elsewhere for playstate lookups).
  // Deleting the row under one key while a perfectly good watched row for the
  // same episode sits under the other key must not report "nothing remains" -
  // that false negative is what makes a duplicate-watch cleanup wrongly mark a
  // still-watched episode unwatched. siblingWatchRowsFor already implements
  // the broader same-show/season/episode (or provider-id/title-cluster for
  // movies) identity match used to find which rows to delete together; reuse
  // it here to find what survives, unioned with the exact-key match.
  //
  // Plekt is the source of truth for what a user deliberately leaves behind:
  // if a genuinely watched sibling still exists, it wins exactly as before (a
  // real watch that predates a later, deliberate unwatch must not be revived by
  // the unwatch marker sorting newer). But if every surviving row reads
  // unwatched, the user's own action of deleting down to it - rather than that
  // row too - is itself the statement "this is the watch I want kept", even
  // though its own sync_action still says otherwise (e.g. a genuine watch whose
  // unwatch marker predates today, or a stray marker from a past sync issue).
  // Deleting the last real watched row and silently falling back to fully
  // unwatched would contradict what the user just did. The survivor is promoted
  // to 'watched' in place so it stops looking unwatched on the next read and
  // so later duplicate/false-unwatch audits don't re-flag it.
  function trustedSiblingRows(deletedRow) {
    const byExactKey = deletedRow.media_key ? selectByMediaKeyStmt.all(deletedRow.media_key) : [];
    const bySameIdentity = [
      ...siblingWatchRowsFor(deletedRow, namesDifferToChange),
      ...titleOnlyMovieSurvivorsFor(deletedRow),
    ];
    const byId = new Map();
    for (const row of [...byExactKey, ...bySameIdentity]) {
      if (row?.id) byId.set(row.id, row);
    }
    return [...byId.values()].filter(isPlektTrackedEpisodeRow);
  }

  // The watches that would be left if only `id` were removed (read-only), newest first.
  function otherWatchesFor(id) {
    const row = selectByIdStmt.get(String(id));
    if (!row) return [];
    return trustedSiblingRows(row).filter((other) => other.id !== row.id && isPlektTrackedWatchRow(other))
      .sort((left, right) => String(right.watched_at || "").localeCompare(String(left.watched_at || "")));
  }

  const survivingWatchFor = (id) => otherWatchesFor(id)[0] || null;

  function remainingWatchRowFor(deletedRow, { promote = true } = {}) {
    const trusted = trustedSiblingRows(deletedRow);
    if (!trusted.length) return null;
    const watched = trusted.filter(isPlektTrackedWatchRow);
    const pool = watched.length ? watched : trusted;
    if (!watched.length && !promote) return null;
    const newest = pool.reduce((best, row) => (String(row.watched_at || "") > String(best.watched_at || "") ? row : best));
    if (!watched.length) {
      const now = Date.now();
      const { text, json } = serializeDispatchTelemetry({
        origin: "manual",
        originConnectionId: newest.source_connection_id || "",
        originServerId: newest.source_server_id || "",
        action: "watched",
        loopCheck: "Passed",
        status: "pending",
        details: "Promoted to watched - the last recorded watch left standing after a duplicate-watch removal.",
      });
      // This is a real canonical state transition performed in place. Advance
      // created_at as the transition clock as well as updated_at; ordinary
      // metadata/telemetry writes only advance updated_at and must not reorder
      // watched versus unwatched intent in dedupeHistory.
      promoteRowToWatchedStmt.run(text, json, now, now, newest.id);
      newest.sync_action = "watched";
      newest.sync_dispatch_telemetry = text;
      newest.sync_dispatch_json = json;
      newest.created_at = now;
      newest.updated_at = now;
    }
    return newest;
  }

  function providerIdentityTokens(row = {}) {
    return [
      cleanString(row.imdb_id) ? `imdb:${cleanString(row.imdb_id)}` : "",
      cleanString(row.tmdb_id) ? `tmdb:${cleanString(row.tmdb_id)}` : "",
      cleanString(row.tvdb_id) ? `tvdb:${cleanString(row.tvdb_id)}` : "",
    ].filter(Boolean);
  }

  function sameRemovalCoordinates(left = {}, right = {}) {
    const leftType = normalizeMediaType(left.media_type || left.mediaType || left.type);
    const rightType = normalizeMediaType(right.media_type || right.mediaType || right.type);
    if (!leftType || leftType !== rightType || namesDifferToChange(left,right,leftType === "episode")) return false;
    if (leftType !== "episode") return true;
    const leftShow = canonicalTitleKey(showTitleFrom(left.show_title || left.showTitle || left.title));
    const rightShow = canonicalTitleKey(showTitleFrom(right.show_title || right.showTitle || right.title));
    return Boolean(leftShow && leftShow === rightShow
      && Number(left.season ?? -1) === Number(right.season ?? -1)
      && Number(left.episode ?? -1) === Number(right.episode ?? -1));
  }

  function providerClusterCount(rows = []) {
    const parent = new Map();
    const find = (value) => {
      let current = value;
      while (parent.get(current) !== current) {
        parent.set(current, parent.get(parent.get(current)));
        current = parent.get(current);
      }
      return current;
    };
    const ensure = (value) => { if (!parent.has(value)) parent.set(value, value); };
    const union = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
    };

    for (const row of rows) {
      const ids = providerIdentityTokens(row);
      ids.forEach(ensure);
      for (let index = 1; index < ids.length; index += 1) union(ids[0], ids[index]);
    }
    return new Set([...parent.keys()].map(find)).size;
  }

  // Plex review titles can spell a movie part as "Part One" while an imported
  // watch record uses "Part I". Only use this alias when every matching watched
  // row belongs to one provider-identity cluster, so same-title remakes remain
  // distinct and are not cleared together.
  function safeMovieIdentityRowsForTitle(media = {}, namesDiffer = namesDifferToChange) {
    const titleKey = canonicalMovieTitleKey(media.title || "");
    if (!titleKey) return [];

    const rows = movieRowsForTitleKey(titleKey, { rewordedKey: true }).filter((row) => (
      isPlektTrackedWatchRow(row)
        && canonicalMovieTitleKey(row.title || "") === titleKey
        && !namesDiffer(media, row)
    ));
    return providerClusterCount(rows) <= 1 ? rows : [];
  }

  function providerClusterCountForTitle(rows = [], titleKey = "") {
    return providerClusterCount(rows.filter((row) => canonicalTitleKey(row.title) === titleKey));
  }

  function titleOnlyMovieSurvivorsFor(deletedRow = {}) {
    const type = normalizeMediaType(deletedRow.media_type || deletedRow.mediaType || deletedRow.type);
    if (type !== "movie") return [];
    const titleKey = canonicalTitleKey(deletedRow.title);
    if (!titleKey) return [];
    const titleRows = selectMoviesStmt.all().filter((row) => canonicalTitleKey(row.title) === titleKey);
    const providerClusters = providerClusterCountForTitle([deletedRow, ...titleRows], titleKey);
    if (providerClusters > 1) return [];
    return titleRows.filter((row) => !providerIdentityTokens(row).length && !namesDifferToChange(deletedRow,row));
  }

  function removalRowsHaveDirectIdentity(left = {}, right = {}) {
    if (!sameRemovalCoordinates(left, right)) return false;
    if (left.media_key && right.media_key && left.media_key === right.media_key) return true;
    const rightIds = new Set(providerIdentityTokens(right));
    return providerIdentityTokens(left).some((id) => rightIds.has(id));
  }

  function removalRowsHaveSafeMovieTitleIdentity(left = {}, right = {}, allRows = [], allMovieRows = []) {
    if (!sameRemovalCoordinates(left, right)) return false;
    const type = normalizeMediaType(left.media_type || left.mediaType || left.type);
    if (type !== "movie") return false;
    if (canonicalTitleKey(left.title) !== canonicalTitleKey(right.title) || namesDifferToChange(left, right)) return false;
    // A title-only row can safely join an ID cluster only when this removal
    // group contains one provider cluster. Two same-title films with unrelated
    // IDs remain separate rather than being guessed into one transition.
    const leftIds = providerIdentityTokens(left);
    const rightIds = providerIdentityTokens(right);
    const titleKey = canonicalTitleKey(left.title);
    const allTitleRows = [...allMovieRows, ...allRows];
    return (!leftIds.length || !rightIds.length) && providerClusterCountForTitle(allTitleRows, titleKey) <= 1;
  }

  function removalRowsForEntry(entry = {}) {
    const rows = [
      ...(Array.isArray(entry.deletedRows) ? entry.deletedRows : []),
      entry.deletedRow,
      entry.remainingRow,
    ].filter(Boolean);
    const seen = new Set();
    return rows.filter((row) => {
      const key = row.id || `${row.media_key || ""}|${row.watched_at || ""}|${row.title || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function removalGroupCanInclude(groupEntries = [], entry = {}, allMovieRows = []) {
    const groupRows = groupEntries.flatMap(removalRowsForEntry);
    const entryRows = removalRowsForEntry(entry);
    if (!groupRows.length || !entryRows.length) return false;

    for (const groupRow of groupRows) {
      for (const entryRow of entryRows) {
        if (removalRowsHaveDirectIdentity(groupRow, entryRow)) return true;
      }
    }

    const combinedRows = [...groupRows, ...entryRows];
    return groupRows.some((groupRow) => entryRows.some((entryRow) => (
      removalRowsHaveSafeMovieTitleIdentity(groupRow, entryRow, combinedRows, allMovieRows)
    )));
  }

  // Bulk deletion can touch several media_keys that are really one movie: for
  // example, a provider-ID row and a title-only row can both be selected as
  // duplicate watches. Each raw media_key calculation can see a different
  // survivor and would otherwise dispatch contradictory watched/unwatched states.
  // Keep ambiguous same-title remakes separate, but collapse rows that share a
  // provider identity or have one unambiguous title-only side of the cluster.
  function coalesceWatchDateRemovals(entries = []) {
    const allMovieRows = selectMoviesStmt.all();
    const groups = [];
    for (const entry of entries || []) {
      if (!entry) continue;
      const candidates = groups.filter((group) => removalGroupCanInclude(group.entries, entry, allMovieRows));
      const directCandidates = candidates.filter((group) => {
        const groupRows = group.entries.flatMap(removalRowsForEntry);
        const entryRows = removalRowsForEntry(entry);
        return groupRows.some((groupRow) => entryRows.some((entryRow) => removalRowsHaveDirectIdentity(groupRow, entryRow)));
      });
      const target = directCandidates.length === 1
        ? directCandidates[0]
        : candidates.length === 1
          ? candidates[0]
          : null;
      if (target) target.entries.push(entry);
      else groups.push({ entries: [entry] });
    }

    return groups.map((group) => {
      const deletedRows = [];
      const deletedIds = new Set();
      for (const entry of group.entries) {
        for (const row of removalRowsForEntry({ deletedRows: entry.deletedRows, deletedRow: entry.deletedRow })) {
          if (deletedIds.has(row.id)) continue;
          deletedIds.add(row.id);
          deletedRows.push(row);
        }
      }
      const survivors = group.entries.map((entry) => entry.remainingRow).filter(Boolean);
      const remainingRow = survivors
        .slice()
        .sort((left, right) => String(right.watched_at || "").localeCompare(String(left.watched_at || "")))[0] || null;
      const deletedRow = deletedRows[0] || group.entries.find((entry) => entry.deletedRow)?.deletedRow || null;
      return {
        mediaKey: remainingRow?.media_key || deletedRow?.media_key || group.entries[0].mediaKey,
        remainingRow,
        deletedRow,
        deletedRows,
      };
    });
  }

  function mergedWatchRecordForRows(rows = [], watchedAt = undefined) {
    const validRows = rows.filter(Boolean);
    const primary = validRows.slice().sort((left, right) => {
      const leftIds = providerIdentityTokens(left).length;
      const rightIds = providerIdentityTokens(right).length;
      return rightIds - leftIds;
    })[0] || {};
    const firstValue = (field) => validRows.map((row) => cleanString(row[field])).find(Boolean) || null;
    return {
      title: primary.title,
      media_type: normalizeMediaType(primary.media_type || primary.mediaType || primary.type),
      watched_at: watchedAt || primary.watched_at,
      source: "manual",
      sync_action: "watched",
      imdb_id: firstValue("imdb_id"),
      tmdb_id: firstValue("tmdb_id"),
      tvdb_id: firstValue("tvdb_id"),
      season: primary.season == null ? null : Number(primary.season),
      episode: primary.episode == null ? null : Number(primary.episode),
      poster_url: firstValue("poster_url"),
    };
  }

  function clearPlaystateForWatchRows(rows = []) {
    const record = mergedWatchRecordForRows(rows);
    const keys = new Set(rows.map((row) => row?.media_key).filter(Boolean));
    if (record.title && record.media_type) keys.add(mediaKeyFor(record));
    for (const row of playstateRowsForIdentity(record)) keys.add(row.media_key);
    for (const key of keys) deletePlaystateByKeyStmt.run(key);
  }

  // Rebuild the playstate pointer after a watch-date removal from the complete
  // identity set, not only the deleted row's media_key. This preserves a
  // survivor's state when the deleted and remaining rows use IMDb/TMDB/title
  // aliases, and removes all known aliases when the final watch is gone.
  function reconcilePlaystateAfterWatchDateRemovalSync(remainingRow, deletedRows = []) {
    const rows = [remainingRow, ...(deletedRows || [])].filter(Boolean);
    if (!rows.length) return null;
    if (!remainingRow) {
      clearPlaystateForWatchRows(rows);
      return null;
    }
    const record = mergedWatchRecordForRows(rows, remainingRow.watched_at);
    return upsertPlaystateSync(record, "watched");
  }

  function deletedWatchSuppressionKeys(row = {}) {
    const provenance = normalizeWatchProvenance(row.watch_provenance || row.watchProvenance);
    const keys = [];
    if (provenance?.item_id) keys.push(`item:${provenance.item_id}`);
    const mediaKey = row.media_key || row.mediaKey;
    if (mediaKey) keys.push(`media:${mediaKey}`);
    return [...new Set(keys)];
  }

  function recordDeletedWatchSuppression(row = {}) {
    const source = String(row.source || "").toLowerCase();
    const watchedAt = normalizeDeletedWatchSuppressionDate(row.watched_at || row.watchedAt);
    if (source === PLEX_PERSONAL_SOURCE) return recordPlexPersonalSuppression(row);
    if (!source || !watchedAt || !MEDIA_SERVER_HISTORY_SOURCES.has(source)) return 0;
    const keys = deletedWatchSuppressionKeys(row);
    for (const key of keys) insertDeletedWatchSuppressionStmt.run(source, key, watchedAt, Date.now());
    return keys.length;
  }

  function suppressionKeysForMedia(media = {}) {
    const keys = [];
    const provenance = normalizeWatchProvenance(media.watch_provenance || media.watchProvenance);
    const itemId = media.itemId || media.item_id || provenance?.item_id;
    if (itemId) keys.push(`item:${itemId}`);
    const mediaKey = mediaKeyFor(media);
    if (mediaKey) keys.push(`media:${mediaKey}`);
    return [...new Set(keys)];
  }

  function isDeletedWatchSuppressed(media = {}, watchedAt = media.watched_at) {
    const source = String(media.source || "").toLowerCase();
    const stamp = normalizeDeletedWatchSuppressionDate(watchedAt);
    if (!source || !stamp) return false;
    const keys = suppressionKeysForMedia(media);
    // An old marker may outlive the audit record. Only an exact date may
    // consult the shared key, never Silo's undated lastDeletedWatchAt.
    const key = mediaKeyFor(media);
    if (key.includes(":title:")) keys.push("media:" + key.replace(/:title:.*$/, () => ":title:" + normalizeKeyPart(media.title)));
    return keys.some((candidate) => Boolean(selectDeletedWatchSuppressionStmt.get(source, candidate, stamp)));
  }

  // When a watch of this title from this source was last deleted (ms, 0 = never). For a watched flag that has no
  // date of its own, so the exact date above can never match.
  function lastDeletedWatchAt(media = {}) {
    const source = String(media.source || "").toLowerCase();
    if (!source) return 0;
    return Math.max(0, ...suppressionKeysForMedia(media).map((key) => Number(selectLastDeletedWatchStmt.get(source, key)?.deleted_at || 0)));
  }

  function normalizeDeletedWatchSuppressionDate(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString();
  }

  // Removes a single watch date (one row) added via addWatchDate/the edit-date
  // dialog, without touching any other watch of the same movie/episode. If the
  // deleted row was the current playstate pointer, playstate is rolled back to
  // whichever recorded watch is now the most recent one; if none remain, the
  // item goes back to unwatched.
  async function deleteWatchDate(id) {
    assertRestoreWriteAllowed("manual");
    const existing = selectByIdStmt.get(String(id));
    if (!existing) return { ok: false, error: "Watch record not found" };

    const candidateRows = [existing, ...siblingWatchRowsFor(existing, namesDifferToChange)];
    const chainIds = sameEventChainIdsFor([existing.id], candidateRows);
    const rowsToDelete = chainIds
      .map((chainId) => (chainId === existing.id ? existing : candidateRows.find((row) => row.id === chainId)))
      .filter(Boolean);

    let remainingRow = null;
    // One transaction: the suppression, delete, audit and playstate writes commit
    // together or not at all, as deleteWatchRecordSync does.
    transaction(() => {
    for (const row of rowsToDelete) {
      recordDeletedWatchSuppression(row);
      queueProgressUpdateForRecord(row);
      deleteByIdStmt.run(String(row.id));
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
        details: row.id === existing.id
          ? "A single watch date was deleted from Plekt history."
          : "An echoed duplicate row chained to the deleted watch date was removed with it.",
        payload: { record: row, operation: "delete_watch_date" },
      });
    }
    const mediaKey = existing.media_key;
    if (mediaKey) {
      remainingRow = remainingWatchRowFor(existing);
    }
    recordDeletedWatches(rowsToDelete, { othersKept: Boolean(remainingRow) });
    reconcilePlaystateAfterWatchDateRemovalSync(remainingRow, rowsToDelete);
    });

    await invalidateHistoryDerivedCaches("deleteWatchDate");
    return { ok: true, remainingRow, deletedRow: existing, deletedRows: rowsToDelete };
  }

  // Bulk form of deleteWatchDate - used by the season/show "remove duplicate
  // watches" cleanup, which can delete dozens of rows across many episodes in
  // one action. Recomputes each affected media_key's playstate once at the end
  // instead of once per deleted row.
  //
  // Deliberately does NOT chain-expand via sameEventChainIdsFor the way the
  // singular deleteWatchDate does. That expansion exists so deleting one visible
  // echo-chain representative also removes its hidden echo siblings - correct
  // for "remove this watch date", where every row in the chain really is the
  // same viewing event. It is wrong here: the caller (findDuplicateWatchGroups)
  // has already decided exactly which ids are extras to remove and which one to
  // keep, and the kept row can easily fall within the same chain window as one
  // being removed (e.g. two genuinely separate watches recorded with the same
  // or a nearby timestamp - "mark watched using the same time as the other").
  // Expanding the delete set there silently swept the row meant to survive into
  // the deletion too, leaving nothing behind and wrongly marking the item
  // unwatched - real incident: removing a duplicate right after adding a watch
  // date at another episode's exact time. Deleting exactly the given ids, no
  // more, is the only behavior that matches what the caller actually decided.
  // `onlyThese` is for removing one listed watch: nothing else changes state. An unwatched
  // record is not turned back into a watch, and no re-import block is written that
  // would also cover a remaining watch from the same app at the same time.
  async function deleteWatchDates(ids = [], { onlyThese = false } = {}) {
    assertRestoreWriteAllowed("manual");
    const uniqueIds = [...new Set((ids || []).map((id) => String(id || "").trim()).filter(Boolean))];
    const deletingIds = new Set(uniqueIds);
    const deleted = [];
    const notFound = [];
    const affectedMediaKeys = new Set();
    const representativeRowByMediaKey = new Map();
    const deletedRowsByMediaKey = new Map();

    let affectedMedia = [];
    transaction(() => {
    for (const id of uniqueIds) {
      const existing = selectByIdStmt.get(id);
      if (!existing) {
        notFound.push(id);
        continue;
      }

      if (onlyThese && !existing.media_key && existing.title && existing.media_type) existing.media_key = mediaKeyFor(existing);
      const twin = onlyThese && trustedSiblingRows(existing).some((other) => !deletingIds.has(other.id) && isPlektTrackedWatchRow(other)
        && String(other.source || "").toLowerCase() === String(existing.source || "").toLowerCase()
        && normalizeDeletedWatchSuppressionDate(other.watched_at) === normalizeDeletedWatchSuppressionDate(existing.watched_at));
      if (!twin) recordDeletedWatchSuppression(existing);
      queueProgressUpdateForRecord(existing);
      deleteByIdStmt.run(existing.id);
      recordWatchAuditEvent({
        eventType: "history_deleted",
        timestamp: Date.now(),
        action: existing.sync_action || "watched",
        watchRecordId: existing.id,
        mediaKey: existing.media_key,
        mediaType: existing.media_type,
        title: existing.title,
        showTitle: existing.show_title,
        source: existing.source,
        ids: { imdb: existing.imdb_id, tmdb: existing.tmdb_id, tvdb: existing.tvdb_id },
        season: existing.season,
        episode: existing.episode,
        status: "deleted",
        details: "A watch date was removed as part of a bulk duplicate-watch cleanup.",
        payload: { record: existing, operation: "bulk_delete_watch_dates" },
      });
      deleted.push(existing.id);
      if (existing.media_key) {
        affectedMediaKeys.add(existing.media_key);
        if (!representativeRowByMediaKey.has(existing.media_key)) representativeRowByMediaKey.set(existing.media_key, existing);
        if (!deletedRowsByMediaKey.has(existing.media_key)) deletedRowsByMediaKey.set(existing.media_key, []);
        deletedRowsByMediaKey.get(existing.media_key).push(existing);
      }
    }

    const rawAffectedMedia = [];
    for (const mediaKey of affectedMediaKeys) {
      const remainingRow = remainingWatchRowFor(representativeRowByMediaKey.get(mediaKey), { promote: !onlyThese });
      rawAffectedMedia.push({
        mediaKey,
        remainingRow,
        deletedRow: representativeRowByMediaKey.get(mediaKey),
        deletedRows: deletedRowsByMediaKey.get(mediaKey) || [],
      });
    }
    affectedMedia = coalesceWatchDateRemovals(rawAffectedMedia);
    for (const media of affectedMedia) {
      reconcilePlaystateAfterWatchDateRemovalSync(media.remainingRow, media.deletedRows);
      recordDeletedWatches(media.deletedRows, { othersKept: Boolean(media.remainingRow) });
    }
    });

    if (deleted.length) await invalidateHistoryDerivedCaches("deleteWatchDates");
    return { ok: true, deleted, notFound, affectedMedia };
  }

  return {
    getWatchDatesForRecord,
    addWatchDate,
    coalesceWatchDateRemovals,
    reconcilePlaystateAfterWatchDateRemovalSync,
    recordDeletedWatchSuppression,
    isDeletedWatchSuppressed,
    lastDeletedWatchAt,
    deleteWatchDate,
    deleteWatchDates,
    survivingWatchFor, otherWatchesFor,
    relatedTrackedWatchRowsForDateEdit,
    safeMovieIdentityRowsForTitle,
  };
}
