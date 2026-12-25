import crypto from "node:crypto";
import { db } from "../db.js";
import { getTrackerProtocolAdapter as getTrackerAdapter, trackerProviderIds } from "./trackers/registry.js";
import { unknownTrackerProviderData } from "./trackerConnectionRepo.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { createPerUserState } from "./perUserState.js";
import { updateSyncHistoryTargetOutcome } from "./syncHistoryTargetUpdate.js";
import { TARGET_DECISIONS } from "./watchSyncPolicy.js";
import {
  SIMKL_LEGACY_ABSENT_REASON_PREFIX,
  SIMKL_LEGACY_RECEIPT_REASON,
  SIMKL_REVERIFY_REASON,
  trackerWriteReviewReason,
} from "./trackerWriteReasons.js";

export const TRACKER_INTENT_RETENTION_MS = 30 * 86400_000;
// Ordinary Simkl watched intents share one due time so the worker can send them
// as a single batch. Explicit bulk marks set simklSendNow and bypass this wait.
export const SIMKL_WATCHED_COALESCE_MS = 30 * 60_000;
const SEND_LEASE_MS = 5 * 60_000;
// A rejected write (provider match failure) sent nothing, so it can age out.
const terminal = new Set(["settled", "cancelled", "rejected"]);
// Rows for a tracker this version does not know (restore or downgrade) stay inert.
const KNOWN = "provider IN (SELECT value FROM json_each(?))";
const known = () => JSON.stringify(trackerProviderIds());
const read = (id) => db.prepare("SELECT * FROM tracker_write_intents WHERE id=?").get(id) || null;
const intentMaintenanceState = createPerUserState(() => ({ lastPruneAt: null }));
const INTENT_PRUNE_INTERVAL_MS = 5 * 60_000;

// A data wipe or a watch-history restore closes unsent writes for the history it discards. Every row in this table is a
// watched or unwatched write; watchlist, rating and dropped-title sends have their own queues. A write already being sent
// is closed too: its late result must not reopen it (isDiscardedWrite). Unlinking the closed row and freeing its key lets
// a restored row with the same id be sent again.
export const WIPED_WRITE_REASON = "Cancelled by a data wipe";
export const RESTORED_WRITE_REASON = "Cancelled by a watch-history restore";
const isDiscardedWrite = (intent) => intent?.status === "cancelled"
  && [WIPED_WRITE_REASON, RESTORED_WRITE_REASON].some((reason) => String(intent.last_error || "").startsWith(reason));
const discardWrites = (where) => `UPDATE tracker_write_intents SET status='cancelled',last_error=?,settled_at=?,updated_at=?,
    watch_record_id=NULL,logical_key='discarded:'||id WHERE status NOT IN ('settled','cancelled','rejected') AND (${where})`;

export function discardAllTrackerWrites(now = Date.now()) {
  return db.prepare(discardWrites("1")).run(WIPED_WRITE_REASON, now, now).changes;
}

// Keeps writes for rows the backup restored, and approved Full Sync runs, which only add. Trakt removals always close,
// because a restore never removes anything from Trakt (decision 84).
export function discardTrackerWritesReplacedByRestore(now = Date.now()) {
  return db.prepare(discardWrites(`(provider='trakt' AND action='unwatched') OR (logical_key NOT LIKE 'simkl-full-sync:%' AND logical_key NOT LIKE 'wizard:%'
    AND (watch_record_id IS NULL OR NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.id=watch_record_id)))`))
    .run(RESTORED_WRITE_REASON, now, now).changes;
}

export function trackerIntentConnectionCurrent(intent) {
  return Boolean(db.prepare("SELECT 1 FROM tracker_connections WHERE provider=? AND id=? AND remote_user_id=? AND status='connected'")
    .get(intent.provider, intent.connection_id, intent.account_id));
}

// These audit rejections followed a POST. Preserve them for review before pruning.
const recoverAuditRejections = db.prepare(`UPDATE tracker_write_intents SET status='review',settled_at=NULL,updated_at=?
    WHERE provider='simkl' AND action='watched' AND status='rejected'
    AND last_error LIKE 'Not watched on Simkl current progress after %audit%'
    AND EXISTS (SELECT 1 FROM tracker_connections c WHERE c.provider='simkl' AND c.id=connection_id AND c.remote_user_id=account_id)`);
const recoverSimklSends = db.prepare(`UPDATE tracker_write_intents SET status='review',last_error='Interrupted Simkl write needs review; it will not be sent again automatically',updated_at=?,due_at=MAX(due_at,?)
    WHERE provider='simkl' AND (status='uncertain' OR (status='sending' AND due_at<=?))
    AND EXISTS (SELECT 1 FROM tracker_connections c WHERE c.provider='simkl' AND c.id=connection_id AND c.remote_user_id=account_id)`);
const pruneSettledIntents = db.prepare(`DELETE FROM tracker_write_intents WHERE ${KNOWN} AND settled_at IS NOT NULL AND settled_at<? AND status IN ('settled','cancelled','rejected')`);
const recoverExpiredSends = db.prepare(`UPDATE tracker_write_intents SET status='uncertain',last_error='Interrupted send; correlate before retry',updated_at=? WHERE ${KNOWN} AND status='sending' AND due_at<=?`);
// Unsent Trakt intents whose linked watch row already recorded a terminal
// skip (for example missing provider IDs or a policy skip) must close rather
// than rotting for 30 days and surfacing as "could not confirm" review holds.
const closeSkippedUnsentTraktIntents = db.prepare(`UPDATE tracker_write_intents SET status='cancelled',settled_at=?,updated_at=?,
    last_error=CASE WHEN COALESCE(last_error,'')='' OR last_error='Unresolved tracker write is older than 30 days'
      THEN 'Not sent: Trakt skipped this watch during dispatch' ELSE last_error END
    WHERE provider='trakt' AND attempts=0 AND status IN ('pending','review') AND watch_record_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM watch_history w WHERE w.id=watch_record_id
      AND COALESCE(w.sync_dispatch_telemetry,'') NOT LIKE '%Dispatch status: pending%'
      AND (w.sync_dispatch_telemetry LIKE '%Target trakt status: skipped%' OR w.sync_dispatch_telemetry LIKE '%Trakt status: skipped%'))`);
// Older unwatch dispatches could use a different date from the captured intent.
// Retire the unused capture when the same local transition confirms Trakt succeeded.
// Later LAN-only retries can replace the row's telemetry, so also check its original
// activity using the persisted provenance timestamp to distinguish reused row IDs.
const closeCompletedUnsentTraktUnwatches = db.prepare(`UPDATE tracker_write_intents AS i
    SET status='cancelled',settled_at=?,updated_at=?,last_error='Not sent: the linked unwatch already succeeded on Trakt'
    WHERE i.provider='trakt' AND i.action='unwatched' AND i.attempts=0 AND i.status IN ('pending','review')
    AND i.created_at<?
    AND EXISTS (SELECT 1 FROM tracker_connections c WHERE c.provider=i.provider AND c.id=i.connection_id AND c.remote_user_id=i.account_id)
    AND EXISTS (SELECT 1 FROM watch_history w WHERE w.id=i.watch_record_id AND w.watched_at=i.watched_at
      AND w.sync_action IN ('unwatched','unplayed') AND w.created_at<=i.created_at
      AND (
        instr(char(10) || replace(w.sync_dispatch_telemetry, char(13), '') || char(10),
          char(10) || 'Target trakt status: success - Marked unwatched on Trakt' || char(10)) > 0
        OR EXISTS (
          SELECT 1 FROM sync_history s, json_each(CASE WHEN json_valid(s.target_states) THEN s.target_states END) target
          WHERE s.timestamp BETWEEN i.created_at AND w.updated_at AND s.action=i.action
            AND json_extract(CASE WHEN json_valid(s.raw_payload_debug) THEN s.raw_payload_debug END, '$.watchRecordId')=w.id
            AND json_extract(CASE WHEN json_valid(s.raw_payload_debug) THEN s.raw_payload_debug END, '$.mediaKey')=w.media_key
            AND json_extract(CASE WHEN json_valid(s.raw_payload_debug) THEN s.raw_payload_debug END, '$.provenance.captured_at')
              =json_extract(CASE WHEN json_valid(i.media_json) THEN i.media_json END, '$.watch_provenance.captured_at')
            AND json_extract(CASE WHEN target.type='object' THEN target.value END, '$.target')='trakt'
            AND json_extract(CASE WHEN target.type='object' THEN target.value END, '$.status')='success'
            AND json_extract(CASE WHEN target.type='object' THEN target.value END, '$.detail')='Marked unwatched on Trakt'
        )
      ))`);
const closeCompletedDuplicateSimklIntents = db.prepare(`UPDATE tracker_write_intents AS i
    SET status='cancelled',settled_at=?,updated_at=?,
        last_error='Cleared duplicate copy: watch already completed on Simkl'
    WHERE i.provider='simkl' AND i.action='watched' AND i.status='review' AND i.attempts=0
      AND COALESCE(i.fingerprint,'')<>'' AND COALESCE(i.media_key,'')<>'' AND COALESCE(i.watched_at,'')<>''
      AND EXISTS (
        SELECT 1 FROM tracker_write_intents p
        WHERE p.id<>i.id AND p.provider='simkl'
          AND p.connection_id=i.connection_id AND p.account_id=i.account_id
          AND p.fingerprint=i.fingerprint AND p.media_key=i.media_key
          AND p.watched_at=i.watched_at AND p.action=i.action AND p.status='settled'
      )
      AND NOT EXISTS (
        SELECT 1 FROM tracker_write_intents p
        WHERE p.id<>i.id AND p.provider='simkl'
          AND p.connection_id=i.connection_id AND p.account_id=i.account_id
          AND p.fingerprint=i.fingerprint AND p.status NOT IN ('settled','cancelled','rejected')
      )`);
const closeUnsupportedSeasonZeroSimklIntents = db.prepare(`UPDATE tracker_write_intents
    SET status='cancelled',settled_at=?,updated_at=?,
        last_error='Cancelled: Simkl does not support Season 0 specials in watched history. Local watch history is not changed.'
    WHERE provider='simkl' AND action='watched' AND status='review' AND attempts=0
      AND json_valid(media_json)
      AND lower(coalesce(json_extract(media_json, '$.type'), json_extract(media_json, '$.mediaType'), '')) = 'episode'
      AND (json_extract(media_json, '$.season') = 0 OR json_extract(media_json, '$.season') = '0')`);
const reviewExpiredIntents = db.prepare(`UPDATE tracker_write_intents SET status='review',last_error='Unresolved tracker write is older than 30 days',updated_at=? WHERE ${KNOWN} AND settled_at IS NULL AND created_at<? AND status NOT IN ('review','sending')`);

export function maintainTrackerWriteIntents(now = Date.now(), { prune = true } = {}) {
  const providers = known();
  const cutoff = now - TRACKER_INTENT_RETENTION_MS;
  recoverAuditRejections.run(now);
  recoverSimklSends.run(now, now + 5 * 60_000, now);
  closeSkippedUnsentTraktIntents.run(now, now);
  closeCompletedUnsentTraktUnwatches.run(now, now, cutoff);
  closeCompletedDuplicateSimklIntents.run(now, now);
  closeUnsupportedSeasonZeroSimklIntents.run(now, now);
  const maintenance = intentMaintenanceState();
  if (prune || maintenance.lastPruneAt === null || now < maintenance.lastPruneAt || now - maintenance.lastPruneAt >= INTENT_PRUNE_INTERVAL_MS) {
    pruneSettledIntents.run(providers, cutoff);
    maintenance.lastPruneAt = now;
  }
  recoverExpiredSends.run(now, providers, now);
  reviewExpiredIntents.run(now, providers, cutoff);
}

function simklWatchedDueAt(connectionId, now) {
  const open = db.prepare(`SELECT MIN(due_at) AS due FROM tracker_write_intents
    WHERE provider='simkl' AND connection_id=? AND action='watched' AND status='pending' AND due_at>?`).get(connectionId, now);
  if (Number.isSafeInteger(open?.due) && open.due > now) return open.due;
  return now + SIMKL_WATCHED_COALESCE_MS;
}

export function createTrackerWriteIntent({ provider, connection, media, action, watchRecordId = "", logicalKey = "", eventType = "watch", now = Date.now(), status = "pending", dueAt = null } = {}) {
  const adapter = getTrackerAdapter(provider);
  const key = adapter.identity.key(media);
  const watchedAt = new Date(media.watched_at || media.watchedAt || now).toISOString();
  const due = Number.isSafeInteger(dueAt) ? dueAt
    : provider === "simkl" && action === "watched" ? simklWatchedDueAt(connection.id, now) : now;
  const row = {
    id: crypto.randomUUID(), provider, connection_id: connection.id, account_id: connection.remoteUserId || "",
    logical_key: logicalKey || (watchRecordId ? `${watchRecordId}:${action}:${media.trackerActionId || watchedAt}` : crypto.randomUUID()),
    watch_record_id: watchRecordId || null, media_key: key, media_json: JSON.stringify(media), action,
    watched_at: watchedAt, event_type: eventType,
    fingerprint: crypto.createHash("sha256").update(JSON.stringify([provider, key, action, watchedAt, eventType])).digest("hex"),
    native_idempotency: Number(Boolean(adapter.correlation?.nativeIdempotency)), status,
    due_at: due, expires_at: now + TRACKER_INTENT_RETENTION_MS, created_at: now, updated_at: now,
  };
  db.prepare(`INSERT OR IGNORE INTO tracker_write_intents (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map((key) => `@${key}`).join(",")})`).run(row);
  const intent = db.prepare("SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND logical_key=?").get(provider, connection.id, row.logical_key);
  // An item with no usable identity has an empty key; such an intent is held
  // for review and must not create a keyless tracker_item_state row.
  if (!key) return intent;
  db.prepare(`INSERT INTO tracker_item_state (provider,media_key,media_json,last_seen_at,last_outbound_intent_id) VALUES (?,?,?,?,?)
    ON CONFLICT(provider,media_key) DO UPDATE SET last_outbound_intent_id=excluded.last_outbound_intent_id`)
    .run(provider, key, row.media_json, now, intent.id);
  return intent;
}

export function captureTrackerDestinations(record, id) {
  if (!watchedPlayedSyncEnabled()) return [];
  // Settled historical imports and policy skips never gain eligibility.
  const telemetry = String(record.sync_dispatch_telemetry || "");
  if (telemetry && !/Dispatch status: pending/i.test(telemetry)) return [];
  const source = String(record.source || "");
  if (/import|restore/i.test(source)) return [];
  const media = { ...record, type: record.media_type || record.type, ids: record.ids || { imdb: record.imdb_id, tmdb: record.tmdb_id, tvdb: record.tvdb_id } };
  const action = /unwatch|unplayed/.test(record.sync_action || "") ? "unwatched" : "watched";
  return db.prepare(`SELECT id,provider,remote_user_id FROM tracker_connections WHERE status='connected' AND ${KNOWN}`).all(known()).flatMap((connection) => {
    const adapter = getTrackerAdapter(connection.provider);
    if (adapter.ownsSource(source)) return [];
    return [createTrackerWriteIntent({ provider: connection.provider, connection: { ...connection, remoteUserId: connection.remote_user_id }, media, action, watchRecordId: id })];
  });
}

const DUE_INTENTS = `FROM tracker_write_intents i JOIN tracker_connections c ON c.provider=i.provider AND c.id=i.connection_id AND c.remote_user_id=i.account_id
    WHERE c.status='connected' AND i.${KNOWN} AND i.due_at<=?`;

// Orphan intents by default. Simkl's explicit includeLinked gather also updates
// each surviving watch row's telemetry; other trackers retain the row retry path.
export function listDueTrackerWriteIntents(now = Date.now(), limit = 15, provider = "", { includeLinked = false } = {}) {
  maintainTrackerWriteIntents(now, { prune: false });
  // Paced Simkl full-sync intents belong to their run's quota policy only.
  return db.prepare(`SELECT i.* ${DUE_INTENTS} AND i.status IN ('pending','retry','uncertain')
    AND i.logical_key NOT LIKE 'simkl-full-sync:%'
    AND i.logical_key NOT LIKE 'wizard:%'
    AND (? OR i.watch_record_id IS NULL OR NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.id=i.watch_record_id))
    AND (?='' OR i.provider=?) ORDER BY i.created_at,i.id LIMIT ?`).all(known(), now, Number(includeLinked), provider, provider, limit);
}

// Intents whose logical key starts with 'wizard:' belong to the Full Sync wizard: the worker never retries them,
// the wizard settles them by readback.

// Watch records whose failed or interrupted tracker write is due again.
export function trackerRetryRecordIds(now = Date.now()) {
  maintainTrackerWriteIntents(now, { prune: false });
  return new Set(db.prepare(`SELECT DISTINCT i.watch_record_id AS id ${DUE_INTENTS} AND i.status IN ('retry','uncertain') AND i.watch_record_id IS NOT NULL`)
    .all(known(), now).map((row) => String(row.id)));
}

export function cancelTrackerWriteIntent(id) {
  const existing = read(id);
  const now = Date.now();
  const changed = db.prepare("UPDATE tracker_write_intents SET status='cancelled',settled_at=?,updated_at=? WHERE id=? AND status='review'").run(now, now, id).changes === 1;
  if (changed && existing?.provider === "simkl") {
    updateSyncHistoryTargetOutcome(existing, {
      target: "simkl",
      status: "skipped",
      detail: "Held Simkl write cancelled",
      decision: "cancelled_by_user",
      dismissed: true,
    });
  }
  return changed;
}

// Dispatch can arrive without the row id, moments after the same watch row
// captured its destinations. A second intent for that one play would leave the
// Trakt echo matching both, and hold them as ambiguous. Exact date and identity
// only: this may reuse an unsent intent, never merge two plays. Simkl keeps its
// own batching path.
function capturedUnsentTraktIntent(provider, connection, media, action) {
  if (provider !== "trakt" || action !== "watched" || media.watchRecordId || media.trackerActionId) return null;
  const watchedAt = media.watched_at || media.watchedAt;
  if (!watchedAt) return null;
  return db.prepare(`SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND account_id=? AND media_key=? AND action=?
    AND watched_at=? AND watch_record_id IS NOT NULL AND status='pending' AND attempts=0 ORDER BY created_at,id LIMIT 1`)
    .get(provider, connection.id, connection.remoteUserId || "", getTrackerAdapter(provider).identity.key(media), action, new Date(watchedAt).toISOString()) || null;
}

export function trackerIntentForDispatch(provider, connection, media, action) {
  if (media.trackerWriteIntentId) {
    const intent = read(media.trackerWriteIntentId);
    if (!intent || intent.provider !== provider || !trackerIntentConnectionCurrent(intent)) throw new Error("Tracker write belongs to an expired connection");
    if (isDiscardedWrite(intent)) throw new Error(`Tracker write not sent: ${intent.last_error}`);
    if (intent.action !== action) return createTrackerWriteIntent({ provider, connection, media, action, watchRecordId: intent.watch_record_id, logicalKey: `${intent.id}:${action}` });
    return intent;
  }
  // The watch record is the durable identity of this dispatch. The inbound
  // media may lack the normalized date saved during insertion; using Date.now
  // in its logical key would otherwise create a second intent for that play.
  // A settled intent stays out of the undated match: Retry Sync sends the row
  // without its date, and a canonical replay has already removed the play, so
  // skipping the add here would leave it missing from Trakt.
  const linked = provider === "trakt" && media.watchRecordId && !media.trackerActionId
    ? db.prepare(`SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND account_id=?
        AND watch_record_id=? AND action=? ORDER BY created_at,id`)
      .all(provider, connection.id, connection.remoteUserId || "", media.watchRecordId, action)
    : [];
  const dispatchDate = media.watched_at || media.watchedAt;
  const matching = linked.filter((item) => dispatchDate ? Date.parse(item.watched_at) === Date.parse(dispatchDate) : item.status !== "settled");
  if (matching.length > 1) throw new Error("Multiple tracker writes match this watch record; review is required");
  const intent = matching[0] || capturedUnsentTraktIntent(provider, connection, media, action)
    || createTrackerWriteIntent({ provider, connection, media, action, watchRecordId: media.watchRecordId || "" });
  if (intent.attempts === 0 && intent.status === "pending") {
    // Eligibility was captured with the local identity. Dispatch may now have
    // translated compound episodes or applied an explicit Fix Match override.
    db.prepare("UPDATE tracker_write_intents SET media_key=?,media_json=? WHERE id=?")
      .run(getTrackerAdapter(provider).identity.key(media), JSON.stringify(media), intent.id);
    return read(intent.id);
  }
  return intent;
}

// An explicit Activity retry may reopen a write that validation stopped before
// any send (attempts=0, "Not sent: ..."), using the retry's resolved identity.
// Anything that was ever attempted stays held, so this can never duplicate a play.
export function reopenUnsentTrackerWriteIntent(intent, media, now = Date.now()) {
  if (!intent || intent.attempts !== 0 || !["cancelled", "review"].includes(intent.status)
      || !String(intent.last_error || "").startsWith("Not sent:")) return intent;
  const due = intent.provider === "simkl" && intent.action === "watched" ? simklWatchedDueAt(intent.connection_id, now) : now;
  db.prepare(`UPDATE tracker_write_intents SET status='pending',last_error='',settled_at=NULL,media_key=?,media_json=?,
      due_at=?,expires_at=?,updated_at=? WHERE id=? AND attempts=0`)
    .run(getTrackerAdapter(intent.provider).identity.key(media), JSON.stringify(media), due, now + TRACKER_INTENT_RETENTION_MS, now, intent.id);
  return read(intent.id);
}

export function claimTrackerWriteIntent(id, now = Date.now()) {
  return db.transaction(() => {
    const intent = read(id);
    if (!intent || !trackerIntentConnectionCurrent(intent) || !["pending", "retry", "rejected"].includes(intent.status)) return false;
    return db.prepare("UPDATE tracker_write_intents SET status='sending',attempts=attempts+1,due_at=?,updated_at=? WHERE id=? AND status=?")
      .run(now + SEND_LEASE_MS, now, id, intent.status).changes === 1;
  }).immediate();
}

export function finishTrackerWriteIntent(id, status, error = "", remoteEventId = null) {
  const now = Date.now();
  const intent = read(id);
  if (!intent || isDiscardedWrite(intent) || !trackerIntentConnectionCurrent(intent)) return;
  db.prepare("UPDATE tracker_write_intents SET status=?,last_error=?,remote_event_id=COALESCE(?,remote_event_id),settled_at=?,updated_at=?,due_at=? WHERE id=?")
    .run(status, error, remoteEventId == null ? null : String(remoteEventId), terminal.has(status) ? now : null, now, now + Math.min(6 * 3600_000, 60_000 * 5 ** Math.max(0, intent.attempts - 1)), id);
  if (intent.provider === "simkl" && ["settled", "review", "rejected", "cancelled"].includes(status)) {
    const isPolicySkip = /alternate episode orders|alternate numbering|unwatches are not sent|historical sync policy|held on the initial sync page|left out of the first sync/i.test(String(error || ""));
    const mappedStatus = status === "settled" ? "success" : status === "review" ? "error" : "skipped";
    const mappedDetail = status === "settled"
      ? "Watched state confirmed on Simkl"
      : String(error || "").trim() || (status === "review" ? "Simkl write held for review" : status === "rejected" ? "Simkl did not match this item" : "Queued Simkl write cancelled");
    updateSyncHistoryTargetOutcome(intent, {
      target: "simkl",
      status: mappedStatus,
      detail: mappedDetail,
      decision: status === "cancelled" ? (isPolicySkip ? TARGET_DECISIONS.SKIPPED_BY_POLICY : "cancelled_by_user") : "",
      dismissed: status === "cancelled",
    });
  }
}

export function closeUnsentTrackerWriteIntent(provider, media = {}, action = "watched", status = "cancelled", detail = "") {
  if (!["cancelled", "rejected"].includes(status)) return false;
  const now = Date.now();
  if (media.trackerWriteIntentId) {
    return db.prepare(`UPDATE tracker_write_intents SET status=?,last_error=?,settled_at=?,updated_at=?
      WHERE id=? AND provider=? AND action=? AND status='pending' AND attempts=0`)
      .run(status, detail, now, now, String(media.trackerWriteIntentId), provider, action).changes === 1;
  }
  if (!media.watchRecordId) return false;
  const linked = db.prepare(`SELECT id,watched_at FROM tracker_write_intents
    WHERE provider=? AND watch_record_id=? AND action=? AND status='pending' AND attempts=0 ORDER BY created_at,id`)
    .all(provider, String(media.watchRecordId), action);
  const dispatchDate = media.watched_at || media.watchedAt;
  const matching = linked.filter((item) => !dispatchDate || Date.parse(item.watched_at) === Date.parse(dispatchDate));
  if (matching.length !== 1) return false;
  return db.prepare(`UPDATE tracker_write_intents SET status=?,last_error=?,settled_at=?,updated_at=?
    WHERE id=? AND status='pending' AND attempts=0`)
    .run(status, detail, now, now, matching[0].id).changes === 1;
}

// A write for a title held on the Initial sync page. A watched write that never landed is closed: the page's
// recheck sends the play, with the corrected ids, once the title is resolved. That recheck cannot send an unwatch
// or tell whether an uncertain send landed, so those stay open and are looked at again later.
const HELD_RETRY_MS = 30 * 60_000;
export function holdOpenTrackerWriteIntents(provider, connection, media = {}, action = "watched", detail = "") {
  if (!media.trackerWriteIntentId && !media.watchRecordId) return;
  const date = media.watched_at || media.watchedAt;
  const open = media.trackerWriteIntentId ? [read(media.trackerWriteIntentId)].filter(Boolean)
    : db.prepare("SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND watch_record_id=? AND action=?")
      .all(provider, connection.id, String(media.watchRecordId), action).filter((intent) => !date || Date.parse(intent.watched_at) === Date.parse(date));
  for (const intent of open.filter(({ status }) => ["pending", "retry", "uncertain"].includes(status))) {
    if (intent.status !== "uncertain" && (action === "watched" || intent.attempts === 0)) finishTrackerWriteIntent(intent.id, "cancelled", detail);
    else db.prepare("UPDATE tracker_write_intents SET due_at=?,updated_at=? WHERE id=?").run(Date.now() + HELD_RETRY_MS, Date.now(), intent.id);
  }
}

export function settleLinkedTrackerWriteIntent(provider, connection, media = {}, action = "watched", remoteEventId = null) {
  if (!connection?.id) return false;
  if (media.trackerWriteIntentId) {
    const intent = read(media.trackerWriteIntentId);
    if (!intent || intent.provider !== provider || intent.status === "settled") return false;
    finishTrackerWriteIntent(intent.id, "settled", "", remoteEventId);
    return true;
  }
  if (!media.watchRecordId) return false;
  const linked = db.prepare(`SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND account_id=?
      AND watch_record_id=? AND action=? AND status<>'settled' AND status<>'cancelled' ORDER BY created_at,id`)
    .all(provider, connection.id, connection.remoteUserId || "", String(media.watchRecordId), action);
  const dispatchDate = media.watched_at || media.watchedAt;
  const matching = linked.filter((item) => !dispatchDate || Date.parse(item.watched_at) === Date.parse(dispatchDate));
  if (matching.length !== 1) return false;
  finishTrackerWriteIntent(matching[0].id, "settled", "", remoteEventId);
  return true;
}

export function correlateTrackerObservation(provider, connection, entry) {
  return db.transaction(() => {
    const adapter = getTrackerAdapter(provider);
    if (!db.prepare("SELECT 1 FROM tracker_connections WHERE provider=? AND id=? AND remote_user_id=?").get(provider, connection.id, connection.remoteUserId || "")) return { status: "stale" };
    const eventId = String(entry.historyId);
    if (db.prepare("SELECT 1 FROM tracker_play_history WHERE provider=? AND history_id=?").get(provider, eventId)) return { status: "known" };
    const candidates = db.prepare("SELECT * FROM tracker_write_intents WHERE provider=? AND connection_id=? AND account_id=? AND action='watched' AND status<>'cancelled'")
      .all(provider, connection.id, connection.remoteUserId || "").filter((intent) => intent.remote_event_id === eventId || (!intent.remote_event_id
        && adapter.identity.matches(JSON.parse(intent.media_json), entry.media)
        && Math.abs(Date.parse(intent.watched_at) - Number(entry.watchedAt)) <= (adapter.correlation?.windowMs ?? 60_000)));
    const exact = candidates.filter((intent) => intent.remote_event_id === eventId);
    const matches = exact.length ? exact : candidates;
    if (!matches.length) return { status: "unmatched" };
    if (matches.length > 1) {
      for (const intent of matches) finishTrackerWriteIntent(intent.id, "review", `Ambiguous provider event ${eventId}; competing intents: ${matches.map((item) => item.id).join(", ")}`);
      return { status: "ambiguous", intentIds: matches.map((item) => item.id) };
    }
    const intent = matches[0];
    db.prepare("INSERT OR IGNORE INTO tracker_play_history (provider,history_id,media_key,watched_at,watch_record_id,created_at) VALUES (?,?,?,?,?,?)")
      .run(provider, eventId, adapter.identity.key(entry.media), new Date(entry.watchedAt).toISOString(), intent.watch_record_id, Date.now());
    finishTrackerWriteIntent(intent.id, "settled", "", eventId);
    return { status: "acknowledged", intentId: intent.id };
  }).immediate();
}

const hasRecordedTrackerPlay = db.prepare(`SELECT 1 FROM tracker_play_history
  WHERE provider=? AND media_key=? AND unixepoch(watched_at)=unixepoch(?) LIMIT 1`);
const hasSettledSamePlay = db.prepare(`SELECT 1 FROM tracker_write_intents
  WHERE id<>? AND provider=? AND connection_id=? AND account_id=? AND media_key=? AND action=?
    AND unixepoch(watched_at)=unixepoch(?) AND status='settled' LIMIT 1`);

export function trackerWriteAttentionItems() {
  maintainTrackerWriteIntents();
  // Mirror the worker's fingerprint exclusion. Restrict duplicate cleanup to
  // unsent watches with an exact, completed counterpart in the same account.
  const peers = new Map();
  const matchKey = row => JSON.stringify([row.connection_id, row.account_id, row.fingerprint]);
  for (const row of db.prepare(`SELECT id, connection_id, account_id, fingerprint, media_key, watched_at, action, status
      FROM tracker_write_intents WHERE provider='simkl' AND status NOT IN ('cancelled','rejected')
      AND fingerprint IN (SELECT fingerprint FROM tracker_write_intents WHERE provider='simkl' AND status='review')`).all()) {
    const key = matchKey(row);
    if (!peers.has(key)) peers.set(key, []);
    peers.get(key).push(row);
  }
  return db.prepare(`SELECT * FROM tracker_write_intents WHERE status='review' AND (${KNOWN} OR (provider='simkl' AND EXISTS
    (SELECT 1 FROM tracker_connections c WHERE c.provider='simkl' AND c.id=connection_id AND c.remote_user_id=account_id))) ORDER BY created_at`).all(known()).map((intent) => {
    const reason = String(intent.last_error || "");
    const knownUnsent = reason.startsWith("Not sent:")
      || (intent.attempts === 0 && !reason.startsWith("Not watched on Simkl current progress after")
        && reason !== SIMKL_LEGACY_RECEIPT_REASON
        && !reason.startsWith(SIMKL_LEGACY_ABSENT_REASON_PREFIX)
        && !(intent.provider === "simkl" && /^wizard:/i.test(intent.logical_key) && SIMKL_REVERIFY_REASON.test(reason)));
    const others = intent.provider === "simkl" ? (peers.get(matchKey(intent)) || []).filter(row => row.id !== intent.id) : [];
    const duplicate = others.length > 0 && intent.action === "watched" && intent.attempts === 0 && Boolean(intent.fingerprint && intent.media_key && intent.watched_at)
      && others.every(row => row.status === "settled" && row.action === intent.action
        && row.media_key === intent.media_key && row.watched_at === intent.watched_at);
    const confirmedOnTracker = Boolean(
      duplicate
      || /^Ambiguous provider event \d+/.test(reason)
      || (intent.media_key && intent.watched_at && (
        hasRecordedTrackerPlay.get(intent.provider, intent.media_key, intent.watched_at)
        || hasSettledSamePlay.get(
          intent.id,
          intent.provider,
          intent.connection_id,
          intent.account_id,
          intent.media_key,
          intent.action,
          intent.watched_at,
        )
      )),
    );
    const competing = others.length > 0 || /^(?:Ambiguous provider event |Competing Simkl watched intents)/.test(reason);
    const media = JSON.parse(intent.media_json);
    const title = media.title || intent.media_key;
    const episodeCode = /\bS\d+E\d+\b/i.exec(title)?.[0];
    const mediaType = media.type || media.media_type || media.mediaType;
    const isShow = ["episode", "show", "tv", "series"].includes(mediaType) || Boolean(media.showTitle || media.show_title);
    const groupTitle = isShow ? media.showTitle || media.show_title || title.split(/\s*[-–:]?\s+S\d+E\d+\b/i)[0] : title;
    const titleKey = groupTitle.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const season = media.season == null ? NaN : Number(media.season);
    const episode = media.episode == null ? NaN : Number(media.episode);
    const providerLabel = getTrackerAdapter(intent.provider).label;
    const review = trackerWriteReviewReason(intent, { providerLabel, notSent: knownUnsent });
    if (others.length) {
      review.automaticRecheck = review.mayQueueAfterCheck = false;
      review.nextCheckAt = null;
      review.reason = duplicate
        ? "Plekt already completed a Simkl update for this title and watch time. This extra copy was never sent."
        : "Two copies of this watch are waiting for Simkl, so Plekt paused them to avoid a duplicate.";
    }
    const explanation = others.length ? review.reason
      : review.legacyAbsent
        ? `Plekt checked ${providerLabel}’s full watch history and did not find this watch. It stopped automatic checks and will not send it again.`
        : review.receiptOnly
          ? review.reason
          : review.mayQueueAfterCheck ? review.reason : knownUnsent
            ? `Plekt stopped this update before contacting ${providerLabel}. It was not sent.`
            : `Plekt cannot tell whether this update reached ${providerLabel}, so it will not send it again automatically.`;
    const recommendations = duplicate ? ["Clear the extra copy. Your watch history stays unchanged."]
      : review.legacyAbsent
        ? [`Cancel this update to clear the notice. Your watch history in Plekt and on ${providerLabel} stays unchanged.`]
        : review.receiptOnly
          ? [`Plekt checks ${providerLabel} automatically every 6 hours without resending. Already-watched items clear after 24 hours; missing ones move to Needs attention.`, "Cancel this update if you want to clear it now. Your watch history won’t change."]
          : review.mayQueueAfterCheck ? ["Wait for the next check or check Simkl history now."] : knownUnsent
            ? ["Fix this title’s match or watch date in Plekt, then retry if needed.", "Cancel this update to remove the warning. Your watch history won’t change."]
            : [`Plekt checks ${providerLabel} automatically every 6 hours and clears this when confirmed.`, "If the play is already there, or you don’t want it sent, cancel this update. Your watch history won’t change."];
    return {
      id: `tracker-intent-${intent.id}`, kind: "tracker_write_review", provider: intent.provider, severity: "warning",
      title: `${getTrackerAdapter(intent.provider).label}: ${title}`,
      groupKey: JSON.stringify([isShow ? "show" : "movie", titleKey]),
      groupTitle, isShow,
      episodeCode: Number.isInteger(season) && Number.isInteger(episode)
        ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}` : isShow ? episodeCode : undefined,
      watchRecordId: intent.watch_record_id || "",
      ids: media.ids || {},
      watchedAt: intent.watched_at,
      reason: intent.last_error || "Tracker write requires review", intentId: intent.id,
      notSent: knownUnsent, competing, duplicate, confirmedOnTracker, mayQueueAfterCheck: review.mayQueueAfterCheck,
      receiptOnly: review.receiptOnly, legacyAbsent: review.legacyAbsent,
      reasonText: review.reason, automaticRecheck: review.automaticRecheck, nextCheckAt: review.nextCheckAt,
      source: "tracker_write", status: "review", createdAt: intent.created_at, canSkip: true, skipLabel: "Cancel update",
      skipTitle: "Cancel this watch update?", explanationHeading: "Why this update is on hold",
      skipNote: "Removes this queued update. Your watch history in Plekt and on your tracker stays unchanged.",
      summary: intent.last_error || "Tracker write requires review", explanation, recommendations,
    };
  }).concat(unknownTrackerAttentionItems());
}

// When this process first saw each unrecognised tracker, for the card's date.
const unknownTrackerFirstSeen = new Map();

// One non-blocking warning per unrecognised tracker. Skip only hides it; the
// rows are never read, sent or deleted.
function unknownTrackerAttentionItems() {
  return unknownTrackerProviderData().map(({ provider, tables }) => {
    const name = provider.charAt(0).toUpperCase() + provider.slice(1);
    if (!unknownTrackerFirstSeen.has(provider)) unknownTrackerFirstSeen.set(provider, Date.now());
    return {
      id: `unknown-tracker:${provider}`, kind: "unknown_tracker_data", provider, severity: "warning", source: "unknown_tracker",
      title: `${name} isn't supported in this version`, status: "warning", createdAt: unknownTrackerFirstSeen.get(provider),
      summary: `Your restored data includes ${name}, but this version of Plekt can't sync with it.`,
      explanationHeading: "What this means",
      explanation: `Plekt leaves the ${name} data as it is and won't sync with ${name}. Your watch history and other connections are not affected.`,
      recommendations: [`Using ${name}? Update Plekt to the version that made the backup.`, `Not using ${name}? Hide this message.`],
      canSkip: true, skipLabel: "Hide this message", skipTitle: "Hide this message?",
      skipNote: "Hiding it doesn't delete anything.", context: { tables },
    };
  });
}
