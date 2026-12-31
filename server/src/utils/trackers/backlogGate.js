import { db } from "../../db.js";
import { IMPORT_ONLY_REASON, trackerWritesAllowed } from "./direction.js";
import { resolveWatchSyncIntent } from "../watchSyncPolicy.js";
import { initialSyncHeldSkipReason } from "../initialSyncHeldGate.js";
import { trackerLeftOutForOlderWatch } from "../initialSyncStore.js";

const scheduledImport = db.prepare(`SELECT watched_at FROM watch_history WHERE id=? AND sync_action='watched'
  AND instr(COALESCE(watch_provenance,''), '_scheduled_library_history') > 0`);

// An older watch that scheduled sync found in a server's library stays out of a tracker left out of the first sync, as
// it does for a server (syncOrchestrator.js). Read from the stored watch, so a retry follows the same rule.
function leftOutOfFirstSyncReason(connection, media, label) {
  if (!media.watchRecordId || String(media.source || "").toLowerCase() === "manual") return "";
  const row = scheduledImport.get(String(media.watchRecordId));
  return row && trackerLeftOutForOlderWatch(connection.provider, row.watched_at)
    ? `Not sent: ${label} was left out of the first sync, so older watches are not sent to it. Use Sync tools to fill them in.` : "";
}

// An open write the user asked for by name (Force Sync, Retry Sync) keeps that permission when it is retried.
function openWriteIsUserRequested(connection, media) {
  const rows = media.trackerWriteIntentId
    ? db.prepare("SELECT media_json FROM tracker_write_intents WHERE id=?").all(String(media.trackerWriteIntentId))
    : db.prepare(`SELECT media_json FROM tracker_write_intents WHERE provider=? AND connection_id=? AND watch_record_id=?
        AND status IN ('pending','retry','uncertain')`).all(connection.provider, connection.id, String(media.watchRecordId || ""));
  return rows.some((row) => {
    const stored = JSON.parse(row.media_json || "{}");
    // traktRetryHistoryCheck marks the pending-watch queue in rows stored before trackerHoldApplies existed.
    return Array.isArray(stored.syncTargets) && !stored.trackerHoldApplies && !stored.traktRetryHistoryCheck;
  });
}

// Titles still held on the Initial sync page (the person chose to come back to them later) wait for that page, and
// older watches stay out of a tracker left out of the first sync.
// An explicit target list is a user choice and passes, except where an automatic path built it: those set
// trackerHoldApplies (the retry worker, the pending-watch queue, and bulk marks after their own check).
export function trackerHeldSkipReason(connection = {}, media = {}, label = connection.provider, { state = "watched" } = {}) {
  const targeted = media.trackerWriteIntentId || Array.isArray(media.syncTargets);
  if (targeted && !media.trackerHoldApplies) return "";
  const held = (state === "watched" && leftOutOfFirstSyncReason(connection, media, label)) || initialSyncHeldSkipReason(media, label);
  return held && !(targeted && openWriteIsUserRequested(connection, media)) ? held : "";
}

const recordedAt = db.prepare("SELECT created_at FROM watch_history WHERE id=?");
const capturedSince = db.prepare(`SELECT 1 FROM tracker_write_intents WHERE provider=? AND connection_id=? AND watch_record_id=? AND created_at>=? LIMIT 1`);

// A tracker changed from Import only to Two-way gets what Plekt records from then on. An unwatch or a repeat mark can
// reuse an older row, so a write captured since the change counts too. A title the user sends by name still goes.
function recordedBeforeTwoWayReason(connection, media, label) {
  const since = Number(connection.writesAllowedSince || 0);
  if (!since || !media.watchRecordId || ["historical", "manual"].includes(String(media.syncIntent || ""))) return "";
  const recordId = String(media.watchRecordId);
  const record = recordedAt.get(recordId);
  if (!record || Number(record.created_at || 0) >= since || capturedSince.get(connection.provider, connection.id, recordId, since)) return "";
  return `Recorded before ${label} was changed to Two-way; use Sync tools to send it`;
}

// Older Plekt history reaches a tracker only through its full sync or a tool
// the user runs (decision 21 October 2026). A watch record created before this
// connection, with no write intent captured for it, is backlog rather than a
// new watch, so a pending-dispatch replay must not send it silently.
//
// History imported from another tracker is backlog too, however new its local
// row is: forwarding it item by item bounced a whole Simkl import through Trakt
// and back on 22 October 2026. The caller passes the source's tracker id.
export function trackerBacklogSkipReason(connection = {}, media = {}, label = connection.provider, { sourceTracker = "", state = "watched" } = {}) {
  // Before the exceptions below: automatic retries set syncTargets, and an old captured write can outlive the change.
  if (!trackerWritesAllowed(connection)) return IMPORT_ONLY_REASON;
  const older = recordedBeforeTwoWayReason(connection, media, label);
  if (older) return older;
  const held = trackerHeldSkipReason(connection, media, label, { state });
  if (held) return held;
  if (media.trackerWriteIntentId || Array.isArray(media.syncTargets)) return "";
  if (sourceTracker && sourceTracker !== connection.provider && resolveWatchSyncIntent(media) === "import") {
    return `Imported from another tracker's history; use ${label}'s full sync to send older history`;
  }
  const recordId = String(media.watchRecordId || "");
  if (!recordId) return "";
  if (["historical", "manual"].includes(String(media.syncIntent || ""))) return "";
  const connectedAt = Number(connection.connectedAt || 0);
  const record = recordedAt.get(recordId);
  if (!connectedAt || !record || Number(record.created_at || 0) >= connectedAt) return "";
  const captured = db.prepare("SELECT 1 FROM tracker_write_intents WHERE provider=? AND connection_id=? AND watch_record_id=? LIMIT 1")
    .get(connection.provider, connection.id, recordId);
  return captured ? "" : `Recorded before ${label} was connected; use its full sync to send older history`;
}
