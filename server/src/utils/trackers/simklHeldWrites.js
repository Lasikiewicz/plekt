import { SIMKL_REVERIFY_REASON as REVERIFY_REASON } from "../trackerWriteReasons.js";
import { db } from "../../db.js";
import { isAuthoritativeRestoreActive } from "../configStore.js";
import { readInitialSyncHeader } from "../initialSyncStore.js";
import { getTrackerConnection } from "../trackerConnectionRepo.js";
import { trackerIntentConnectionCurrent } from "../trackerWriteIntents.js";
import { verifySimklWatchedDates } from "./simklBatchClient.js";
import { createSimklBatchBudget } from "./simklBatchBudget.js";
import { freshSimklConnection } from "./simklConnection.js";
import { recordSimklBacklogResult } from "./simklBacklogDispatch.js";

const budget = createSimklBatchBudget(db);
// Import & sync and Full Sync share wizard:<connection>:<item> keys without
// a run ID. Never take ownership from a running or paused transfer.
const activeWizard = db.prepare("SELECT 1 FROM sync_wizard_runs WHERE active=1");
function wizardBusy() {
  if (activeWizard.get()) return true;
  try {
    const job = readInitialSyncHeader();
    return job != null && !["completed", "failed", "partial", "interrupted", "skipped", "cancelled"].includes(job.status);
  } catch {
    return true;
  }
}
const listDue = db.prepare(`SELECT i.* FROM tracker_write_intents i
  WHERE i.provider='simkl' AND i.connection_id=@connection AND i.account_id=@account
    AND i.action='watched' AND (@busy=0 OR i.logical_key NOT LIKE 'wizard:%')
    AND ((i.status='review' AND (i.attempts>0 OR i.last_error LIKE 'Not watched on Simkl current progress after %audit%'
      OR i.last_error LIKE 'Full Sync wizard could not confirm this play%' OR i.last_error LIKE 'Simkl readback was unavailable%'))
      OR (@selected IS NULL AND i.status='pending' AND i.watch_record_id IS NULL
        AND instr(i.logical_key,'wizard:' || i.connection_id || ':')=1 AND COALESCE(i.last_error,'')=''))
    AND ((@selected IS NULL AND i.due_at<=@now) OR i.id IN (SELECT value FROM json_each(@selected)))
    AND COALESCE(i.last_error,'') NOT LIKE 'Not sent:%'
    AND NOT EXISTS (SELECT 1 FROM tracker_write_intents other
      WHERE other.provider=i.provider AND other.connection_id=i.connection_id AND other.account_id=i.account_id
        AND other.fingerprint=i.fingerprint AND other.id<>i.id AND other.status NOT IN ('cancelled','rejected'))
  ORDER BY i.due_at,i.created_at,i.id LIMIT 100`);
const defer = db.prepare("UPDATE tracker_write_intents SET due_at=? WHERE id=? AND status='review' AND due_at=?");
// A legacy pending wizard intent may already have been accepted. Make it
// visible for readback even if this check times out or the process exits.
const legacyReason = "Full Sync wizard could not confirm this play; checking historical receipt only. It will not be sent again automatically.";
const legacyCheck = intent => intent.status === "pending" || intent.last_error === legacyReason;
const holdLegacy = db.prepare(`UPDATE tracker_write_intents SET status='review', due_at=?, updated_at=?, last_error=?
  WHERE id=? AND status='pending' AND due_at=?`);
// Held without any recorded send: a full readback that shows the play absent may send it again.

const ABSENT_CANCEL_AFTER_MS = 7 * 86400_000;
const WATCHED_DIFFERENT_DATE_SETTLE_AFTER_MS = 24 * 3600_000;
const cancelAbsent = db.prepare(`UPDATE tracker_write_intents SET status='cancelled',last_error='Cancelled: Simkl does not show this play after 7 days of rechecks. Local watch history is not changed.',settled_at=?,updated_at=?
  WHERE id=? AND status='review' AND attempts>0 AND due_at=? AND watched_at=? AND media_json=? AND last_error IS ?`);
const cancelUnsupported = db.prepare("UPDATE tracker_write_intents SET status='cancelled',last_error='Cancelled: Simkl does not support Season 0 specials in watched history. Local watch history is not changed.',settled_at=?,updated_at=? WHERE id=? AND status='review'");
// Wizard writes may already have reached Simkl without incrementing attempts.
// Only their owner can retry them. Keep unconfirmed rows visible for readback.
const requeue = db.prepare(`UPDATE tracker_write_intents SET status='pending',last_error='',settled_at=NULL,due_at=?,updated_at=?
  WHERE id=? AND status='review' AND attempts=0 AND logical_key NOT LIKE 'wizard:%'
    AND due_at=? AND watched_at=? AND media_json=? AND last_error=?`);
const settle = db.prepare(`UPDATE tracker_write_intents SET status='settled',last_error='',settled_at=?,updated_at=?
  WHERE id=? AND status='review' AND due_at=? AND watched_at=? AND media_json=?`);

async function updateSimklHoldTelemetry(intent, targetResult, logger) {
  try {
    return Boolean(await recordSimklBacklogResult(intent, [targetResult]));
  } catch (error) {
    logger(`Simkl watch was confirmed but telemetry could not be updated: ${error.message}`);
    return false;
  }
}

export async function recheckHeldSimklWrites(logger = console.log, { ids = null } = {}) {
  if (isAuthoritativeRestoreActive()) return { completed: 0, telemetryWritten: false };
  const connection = getTrackerConnection("simkl", { includeCredentials: true });
  if (connection?.status !== "connected") return { completed: 0, telemetryWritten: false, deferred: "Simkl is disconnected." };
  if (budget.isHeld(connection)) return { completed: 0, telemetryWritten: false, deferred: "Simkl recheck is waiting for its quota reset." };
  const now = Date.now();
  const nextCheck = now + 6 * 3600_000;
  const selected = ids == null ? null : JSON.stringify(ids);
  const intents = db.transaction(() => listDue.all({
    connection: connection.id, account: connection.remoteUserId, selected, now, busy: Number(wizardBusy()),
  }).filter(intent => intent.status === "pending"
    ? holdLegacy.run(nextCheck, now, legacyReason, intent.id, intent.due_at).changes
    : defer.run(nextCheck, intent.id, intent.due_at).changes)).immediate();
  if (!intents.length) return { completed: 0, telemetryWritten: false };

  try {
    const fresh = await freshSimklConnection();
    if (fresh?.id !== connection.id || fresh.remoteUserId !== connection.remoteUserId || budget.isHeld(fresh)) {
      return { completed: 0, telemetryWritten: false };
    }
    const media = intents.flatMap((intent) => {
      try {
        return [{ ...JSON.parse(intent.media_json), watched_at: intent.watched_at, trackerWriteIntentId: intent.id }];
      } catch {
        return [];
      }
    });
    const earliestAt = intents.reduce((min, intent) => {
      const stamp = Number(intent.created_at);
      return Number.isFinite(stamp) && stamp > 1000 ? Math.min(min, stamp) : min;
    }, Infinity);
    // Switch the single fallback read to unfiltered history only when a
    // negative result could change a disposition. Otherwise keep it bounded.
    const fullHistory = intents.some(intent => !legacyCheck(intent) && (intent.attempts > 0
      ? now - Number(intent.created_at) >= ABSENT_CANCEL_AFTER_MS
      : !/^wizard:/i.test(intent.logical_key) && REVERIFY_REASON.test(intent.last_error || "")));
    const verified = await verifySimklWatchedDates(fresh, media, {
      fullHistory,
      earliestAt: Number.isFinite(earliestAt) ? Math.max(2000, earliestAt - 60_000) : null,
    });
    if (verified.deltaError) {
      logger(`Held Simkl delta check unavailable: ${verified.deltaError}`);
    }
    const confirmed = new Set(verified.confirmed.map((item) => item.trackerWriteIntentId));
    const watchedDifferentDate = new Set((verified.watchedDifferentDate || []).map((item) => item.trackerWriteIntentId));
    const absent = new Set(verified.absent.map((item) => item.trackerWriteIntentId));
    const unsupported = new Set((verified.unsupported || []).map((item) => item.trackerWriteIntentId));
    let completed = 0;
    let telemetryWritten = false;
    for (const intent of intents) {
      // Historical wizard rows have no reliable send record. Neither an old
      // creation date nor a different watch date permits closing one.
      if (legacyCheck(intent) && !confirmed.has(intent.id)) continue;
      if (/^wizard:/i.test(intent.logical_key) && wizardBusy()) continue;
      if (unsupported.has(intent.id)) {
        if (!isAuthoritativeRestoreActive() && trackerIntentConnectionCurrent(intent)) {
          const cancelledAt = Date.now();
          if (cancelUnsupported.run(cancelledAt, cancelledAt, intent.id).changes
              && await updateSimklHoldTelemetry(intent, {
                target: "simkl", status: "skipped", detail: "Simkl does not support Season 0 specials",
              }, logger)) {
            telemetryWritten = true;
          }
        }
        continue;
      }
      // Full read says Simkl does not show it and no send was recorded: back to pending so the
      // normal Simkl worker sends it in a batch (its quota and readback rules still apply).
      if (absent.has(intent.id) && intent.attempts === 0 && REVERIFY_REASON.test(intent.last_error || "")) {
        if (!isAuthoritativeRestoreActive() && trackerIntentConnectionCurrent(intent)) {
          requeue.run(Date.now(), Date.now(), intent.id, nextCheck, intent.watched_at, intent.media_json, intent.last_error);
        }
        continue;
      }
      // A send was recorded, the full read says Simkl does not show it, and it has been held 7 days:
      // cancel it. Cancelling sends nothing, so it cannot create a duplicate; local history is kept.
      if (absent.has(intent.id) && intent.attempts > 0 && Date.now() - Number(intent.created_at) >= ABSENT_CANCEL_AFTER_MS) {
        if (!isAuthoritativeRestoreActive() && trackerIntentConnectionCurrent(intent)) {
          cancelAbsent.run(Date.now(), Date.now(), intent.id, nextCheck, intent.watched_at, intent.media_json, intent.last_error);
        }
        continue;
      }
      // Simkl only stores a single watched timestamp per episode. When an attempted hold has waited
      // over 24h and Simkl already shows it watched (even under another timestamp), settle it.
      if (watchedDifferentDate.has(intent.id) && intent.attempts > 0 && Date.now() - Number(intent.created_at) >= WATCHED_DIFFERENT_DATE_SETTLE_AFTER_MS) {
        if (!isAuthoritativeRestoreActive() && trackerIntentConnectionCurrent(intent)) {
          const checkedAt = Date.now();
          if (settle.run(checkedAt, checkedAt, intent.id, nextCheck, intent.watched_at, intent.media_json).changes) {
            completed++;
            if (await updateSimklHoldTelemetry(intent, {
              target: "simkl", status: "success", detail: "Already watched on Simkl",
            }, logger)) {
              telemetryWritten = true;
            }
          }
        }
        continue;
      }
      if (!confirmed.has(intent.id) || isAuthoritativeRestoreActive() || !trackerIntentConnectionCurrent(intent)) continue;
      const checkedAt = Date.now();
      if (!settle.run(checkedAt, checkedAt, intent.id, nextCheck, intent.watched_at, intent.media_json).changes) continue;
      completed++;
      if (await updateSimklHoldTelemetry(intent, {
        target: "simkl", status: "success", detail: "Watch date confirmed on Simkl",
      }, logger)) {
        telemetryWritten = true;
      }
    }
    return { completed, telemetryWritten, checked: media.length };
  } catch (error) {
    logger(`Held Simkl writes could not be verified: ${error.message}`);
    return { completed: 0, telemetryWritten: false };
  }
}
