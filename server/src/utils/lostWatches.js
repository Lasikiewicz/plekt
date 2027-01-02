// Bug 191: titles written in a non-Latin script once shared a stored key, so marking one unwatched also removed the
// watches of another. This finds those removals in the audit log, keeps them past log retention, and restores the ones
// the user picks. A restored watch is written to Plekt only.
import { createHash, randomUUID } from "node:crypto";
import { db, parseJson } from "../db.js";
import { invalidateHistoryDerivedCaches, resolveTelemetryFields } from "./dataRepo.js";
import { comparableShowTitleKey, comparableTitleKey, normalizeMediaType, rekeyMediaTitle, showTitleFrom } from "./mediaRecordIdentity.js";
import { queueShowProgressUpdate } from "./showProgressCache.js";
import { insertWatchStmt, selectByIdStmt, selectPlaystateStmt, WATCH_COLUMNS } from "./watchHistoryStatements.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { titleSharesStoredKey, unifyTitleText } from "./titleMatch.js";
import { RESTORE_DETAIL } from "./lostWatchHolds.js";
import { auditRetentionDays } from "./tuning.js";

const SAME_ACTION_MS = 5000;
const SCAN_MARK = "lostWatchScan";
const SHARED_KEY = `media_key LIKE '%:title:%' AND media_key NOT GLOB '*:title:u.${"[0-9a-f]".repeat(32)}'`;
const UNWATCHED = "('unwatched', 'unplayed')";

const sql = {
  mark: db.prepare("SELECT data FROM runtime_state WHERE id = ?"),
  saveMark: db.prepare("INSERT INTO runtime_state (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at"),
  eventAt: db.prepare("SELECT created_at FROM watch_audit_events WHERE id = ?"),
  lastEvent: db.prepare("SELECT id, created_at FROM watch_audit_events ORDER BY id DESC LIMIT 1"),
  deletions: db.prepare(`SELECT id, timestamp, media_key, details, payload FROM watch_audit_events
    WHERE id > ? AND event_type = 'history_deleted' AND ${SHARED_KEY} ORDER BY id`),
  markers: db.prepare(`SELECT id, timestamp, media_key, media_type, title, show_title, season, episode FROM watch_audit_events
    WHERE id > ? AND event_type = 'history_state_recorded' AND action IN ${UNWATCHED}`),
  save: db.prepare(`INSERT OR IGNORE INTO lost_watch_candidates (id, event_id, record, removed_at, removed_with)
    VALUES (?, ?, ?, ?, ?)`),
  open: db.prepare("SELECT * FROM lost_watch_candidates WHERE state = 'open' ORDER BY removed_at DESC, id"),
  one: db.prepare("SELECT * FROM lost_watch_candidates WHERE id = ? AND state = 'open'"),
  restoredCount: db.prepare("SELECT COUNT(*) FROM lost_watch_candidates WHERE state = 'restored'").pluck(),
  setRestored: db.prepare("UPDATE lost_watch_candidates SET state = 'restored', restored_at = ?, restored_record_id = ? WHERE id = ?"),
  sameDate: db.prepare(`SELECT id, title, show_title, media_type, season, episode FROM watch_history
    WHERE watched_at = ? AND COALESCE(sync_action, 'watched') NOT IN ${UNWATCHED}`),
  // playstate has no show name column, so it is read from the title.
  laterStates: db.prepare(`SELECT title, NULL AS show_title, media_type, season, episode FROM playstate WHERE state = 'unwatched' AND updated_at > ?
    UNION ALL SELECT title, show_title, media_type, season, episode FROM watch_history WHERE sync_action IN ${UNWATCHED} AND created_at > ?`),
};

// A film, or one episode of a show. Names that differ only in punctuation are one title.
function identityOf(value) {
  const season = value.season ?? "";
  const episode = value.episode ?? "";
  if (normalizeMediaType(value.media_type) === "movie") return `m|${comparableTitleKey(value.title || "")}`;
  // The title first: an unwatch marker's show name can be borrowed from the other row.
  return `e|${comparableShowTitleKey(showTitleFrom(value.title || value.show_title || ""))}|${season}|${episode}`;
}

// The name with its punctuation, which the stored key of these titles tells apart.
const nameOf = (value) => (normalizeMediaType(value.media_type) === "movie" ? value.title || "" : showTitleFrom(value.title || value.show_title || ""));
const spellingOf = (value) => unifyTitleText(nameOf(value));
// `exact` is for a candidate kept apart from another spelling of its own name.
const sameAs = (left, right, exact) => identityOf(left) === identityOf(right) && (!exact || spellingOf(left) === spellingOf(right));
const serverOf = (record) => {
  const provider = /^(plex|emby|jellyfin|silo)(_|$)/.exec(String(record.source || "").toLowerCase())?.[1];
  return provider ? `${provider}|${record.source_server_id || ""}|${record.source_connection_id || ""}` : "";
};

const isWatch = (record) => !["unwatched", "unplayed"].includes(String(record?.sync_action || "watched").toLowerCase());
const candidateId = (record) => createHash("sha256")
  .update(`${identityOf(record)}${record.spelledApart ? `|${spellingOf(record)}` : ""}|${record.watched_at}`).digest("hex").slice(0, 32);

function scanStart() {
  const saved = parseJson(sql.mark.get(SCAN_MARK)?.data, null);
  // A restore can replace the log, so a mark whose event changed is not believed.
  return saved?.id && sql.eventAt.get(saved.id)?.created_at === saved.createdAt ? saved.id : 0;
}

// Saves matches from log events not yet looked at. Run before the log is pruned, and before every list.
export function saveLostWatchCandidates() {
  const last = sql.lastEvent.get();
  if (!last) return 0;
  const since = scanStart();
  if (since === last.id) return 0;
  return db.transaction(() => {
    const deletions = sql.deletions.all(since).map((row) => {
      const payload = parseJson(row.payload, {}) || {};
      return { ...row, record: payload.record, operation: payload.operation || "" };
    }).filter((row) => row.record?.title && row.record.watched_at && isWatch(row.record));
    let saved = 0;
    if (deletions.length) {
      const markers = sql.markers.all(since);
      const byKey = Map.groupBy(markers, (row) => row.media_key);
      const laterUnwatch = new Map();
      for (const marker of markers) {
        const key = identityOf(marker);
        laterUnwatch.set(key, Math.max(marker.id, laterUnwatch.get(key) || 0));
      }
      // The primary row of a watch date delete is the one the user picked.
      const picked = deletions.filter((row) => row.operation === "delete_watch_date" && row.details.startsWith("A single watch date"));
      for (const row of deletions) {
        const identity = identityOf(row.record);
        const together = (other) => other.media_key === row.media_key && Math.abs(other.timestamp - row.timestamp) <= SAME_ACTION_MS;
        // One title under two spellings, unless one server had a watch under each and both went at once: then it
        // lists two titles (decision 96), and only the one spelled like `other` was meant.
        const spelledApart = (other) => {
          const server = serverOf(row.record);
          if (!server || !sameAs(row.record, other, false) || sameAs(row.record, other, true) || !titleSharesStoredKey(nameOf(row.record))) return false;
          return deletions.some((sibling) => together(sibling) && serverOf(sibling.record) === server && sameAs(sibling.record, other, true));
        };
        const near = (other) => together(other) && (identityOf(other.record || other) !== identity || spelledApart(other.record || other));
        let cause = null;
        if (!row.operation) cause = byKey.get(row.media_key)?.find(near);
        else if (row.operation === "delete_watch_date" && row.details.startsWith("An echoed")) cause = picked.find(near);
        if (!cause) continue;
        const apart = identityOf(cause.record || cause) === identity;
        const unwatchedLater = apart
          ? markers.some((marker) => marker.id > row.id && sameAs(marker, row.record, true))
          : (laterUnwatch.get(identity) || 0) > row.id;
        if (unwatchedLater) continue;
        const record = apart ? { ...row.record, spelledApart: true } : row.record;
        const other = (cause.record || cause).title || cause.show_title || "";
        saved += sql.save.run(candidateId(record), row.id, JSON.stringify(record), row.timestamp, other).changes;
      }
    }
    sql.saveMark.run(SCAN_MARK, JSON.stringify({ id: last.id, createdAt: last.created_at }), Date.now());
    return saved;
  }).immediate();
}

// Still removed, and not marked unwatched on purpose since. Asked again at every list and restore.
function stillLost(candidate, record) {
  const mine = (row) => sameAs(row, record, record.spelledApart === true);
  const sameId = selectByIdStmt.get(record.id);
  if (sameId && isWatch(sameId)) return false;
  if (sql.sameDate.all(record.watched_at).some(mine)) return false;
  if (sql.laterStates.all(candidate.removed_at, candidate.removed_at).some(mine)) return false;
  return !sql.markers.all(candidate.event_id).some(mine);
}

function publicRow(candidate, record) {
  const episode = normalizeMediaType(record.media_type) === "episode";
  return {
    id: candidate.id,
    title: record.title,
    showTitle: episode ? showTitleFrom(record.title || record.show_title) : "",
    season: episode ? record.season : null,
    episode: episode ? record.episode : null,
    watchedAt: record.watched_at,
    source: record.source,
    removedAt: candidate.removed_at,
    removedWith: candidate.removed_with,
  };
}

export function listLostWatches() {
  saveLostWatchCandidates();
  const rows = [];
  for (const candidate of sql.open.all()) {
    const record = parseJson(candidate.record, null);
    if (record && stillLost(candidate, record)) rows.push(publicRow(candidate, record));
  }
  // Removals saved earlier can be older than what is left of the log.
  const oldest = [db.prepare("SELECT MIN(created_at) FROM watch_audit_events WHERE created_at > 0").pluck().get(),
    db.prepare("SELECT MIN(removed_at) FROM lost_watch_candidates").pluck().get()].filter((value) => value > 0);
  return {
    ok: true,
    coveredFrom: oldest.length ? Math.min(...oldest) : null,
    retentionDays: auditRetentionDays(),
    total: rows.length,
    restored: sql.restoredCount.get(),
    rows,
  };
}

function insertRestored(record, key) {
  const id = selectByIdStmt.get(record.id) ? randomUUID() : record.id;
  const telemetry = resolveTelemetryFields([
    `Origin: ${record.source || "manual"}`,
    "Loop-check: Skipped",
    "Dispatch status: settled",
    `Details: ${RESTORE_DETAIL}`,
  ].join("\n"), null, record);
  insertWatchStmt.run({
    ...Object.fromEntries(WATCH_COLUMNS.map((column) => [column, record[column] ?? null])),
    id,
    media_key: key,
    title_lower: record.title.toLowerCase(),
    show_title_lower: record.show_title ? record.show_title.toLowerCase() : null,
    sync_action: "watched",
    sync_dispatch_telemetry: telemetry.text,
    sync_dispatch_json: telemetry.json,
  });
  return id;
}

// The old date and update time are kept: a newer one would be read as a changed watch.
function writePlaystate(record, key) {
  if (selectPlaystateStmt.get(key)) return;
  db.prepare(`INSERT INTO playstate (media_key, title, title_lower, media_type, state, watched_at, last_source, sources,
    imdb_id, tmdb_id, tvdb_id, season, episode, poster_url, updated_at)
    VALUES (?, ?, ?, ?, 'watched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, record.title, record.title.toLowerCase(), record.media_type,
    record.watched_at, record.source, JSON.stringify([record.source].filter(Boolean)), record.imdb_id || null, record.tmdb_id || null,
    record.tvdb_id || null, record.season ?? null, record.episode ?? null, record.poster_url || null,
    Number(record.updated_at) || Date.parse(record.watched_at) || 0);
}

// Only an explicit date or user delete leaves markers; without this the restored play could be refused later.
function removeDeletionMarkers(record, key) {
  const source = String(record.source || "").toLowerCase();
  const date = new Date(record.watched_at);
  if (!Number.isFinite(date.getTime())) return;
  const stamp = date.toISOString();
  const remove = db.prepare("DELETE FROM deleted_watch_suppressions WHERE source = ? AND identity_key = ? AND watched_at = ?");
  remove.run(source, `media:${key}`, stamp);
  // The shared old key also stands for any other title deleted at that moment.
  const shared = db.prepare(`SELECT payload FROM watch_audit_events WHERE event_type = 'history_deleted' AND media_key = ?`).all(record.media_key)
    .map((row) => parseJson(row.payload, {})?.record)
    .concat(sql.open.all().map((row) => parseJson(row.record, null)));
  const other = shared.some((row) => row?.media_key === record.media_key && row.watched_at === record.watched_at
    && rekeyMediaTitle(row.media_key, row.title) !== key);
  if (!other) remove.run(source, `media:${record.media_key}`, stamp);
  db.prepare("DELETE FROM companion_deletions WHERE media_type = ? AND media_key IN (?, ?) AND title = ? AND (watched_at IS NULL OR watched_at = ?)")
    .run(record.media_type, key, record.media_key, record.title, date.getTime());
}

export async function restoreLostWatches(ids = []) {
  saveLostWatchCandidates();
  const shows = new Set();
  const result = db.transaction(() => {
    let restored = 0;
    let skipped = 0;
    for (const id of new Set(ids.map(String))) {
      const candidate = sql.one.get(id);
      const record = candidate && parseJson(candidate.record, null);
      if (!record || !stillLost(candidate, record)) { skipped += 1; continue; }
      const key = rekeyMediaTitle(record.media_key, record.title);
      const recordId = insertRestored(record, key);
      writePlaystate(record, key);
      removeDeletionMarkers(record, key);
      sql.setRestored.run(Date.now(), recordId, id);
      recordWatchAuditEvent({
        eventType: "history_restored",
        action: "watched",
        watchRecordId: recordId,
        mediaKey: key,
        mediaType: record.media_type,
        title: record.title,
        showTitle: record.show_title,
        source: record.source,
        season: record.season,
        episode: record.episode,
        status: "restored",
        details: `${RESTORE_DETAIL}. Nothing was sent to apps or trackers.`,
      });
      if (record.media_type === "episode") shows.add(record.show_title || showTitleFrom(record.title));
      restored += 1;
    }
    return { restored, skipped };
  }).immediate();
  if (result.restored) {
    for (const show of shows) queueShowProgressUpdate(show);
    await invalidateHistoryDerivedCaches("restoreLostWatches", { skipUpNextAutoSync: true });
  }
  return { ok: true, ...result };
}
