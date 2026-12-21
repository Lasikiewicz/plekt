// Plain-English reason and next check time for a tracker write on hold (Sync Activity's
// "Watch updates on hold" panel). The stored last_error is developer text, so it is mapped to a
// fixed sentence here and never shown raw. Unknown texts fall back to a generic sentence.
//
// Automatic recheck mirrors the queries that pick held writes for a recheck:
// Simkl (simklHeldWrites.js listDue) and Trakt (trackerWriteReviewActions.js listDueTrakt).
// A write whose last_error starts with "Not sent:" is never rechecked, so it gets no next check.

const AUDIT_REASON = /^Not watched on Simkl current progress after .*audit/i;
const AMBIGUOUS_REASON = /^Ambiguous provider event /;

// These are the two zero-attempt holds eligible for the Simkl worker's
// complete-history check before it can return a missing play to the queue.
export const SIMKL_REVERIFY_REASON = /^(Full Sync wizard could not confirm this play|Simkl readback was unavailable)/;
export const SIMKL_LEGACY_RECEIPT_REASON = "Full Sync wizard could not confirm this play; checking historical receipt only. It will not be sent again automatically.";
export const SIMKL_LEGACY_ABSENT_REASON_PREFIX = "Legacy Full Sync hold stopped after full Simkl history check:";
export const SIMKL_LEGACY_ABSENT_REASON = `${SIMKL_LEGACY_ABSENT_REASON_PREFIX} not found on Simkl. It will not be sent or rechecked automatically.`;

export function trackerWriteReviewReason(intent = {}, { providerLabel = "the tracker", notSent = false } = {}) {
  const raw = String(intent.last_error || "");
  const isLegacyAbsent = raw.startsWith(SIMKL_LEGACY_ABSENT_REASON_PREFIX);
  const isLegacyReceipt = !isLegacyAbsent && raw === SIMKL_LEGACY_RECEIPT_REASON;
  const reverify = !isLegacyAbsent && (intent.provider || providerLabel).toLowerCase() === "simkl"
    && (!intent.action || intent.action === "watched") && (isLegacyReceipt || (Number(intent.attempts) === 0 && SIMKL_REVERIFY_REASON.test(raw)));
  const mayQueueAfterCheck = reverify && !isLegacyReceipt && !/^wizard:/i.test(intent.logical_key);
  const reason = isLegacyAbsent
    ? `${providerLabel} doesn’t show this watch after a full history check. Plekt stopped checking and won’t send it automatically.`
    : isLegacyReceipt
      ? `Checking ${providerLabel}’s history without resending. Already-watched items clear after 24 hours; missing ones move to Needs attention.`
      : mayQueueAfterCheck
        ? "Waiting to check Simkl’s history. Plekt will only send this watch if it’s missing there."
        : notSent ? notSentReason(raw, providerLabel) : pendingReason(raw, providerLabel);
  // Same rule as the recheck queries: "Not sent:" and stopped legacy-absent holds are never
  // rechecked; otherwise an attempt was made, or it is a Simkl audit / legacy receipt / Trakt ambiguous hold.
  const automaticRecheck = !raw.startsWith("Not sent:") && !isLegacyAbsent && (reverify || Number(intent.attempts) > 0 || AUDIT_REASON.test(raw) || AMBIGUOUS_REASON.test(raw));
  const dueAt = Number(intent.due_at);
  return {
    reason,
    mayQueueAfterCheck,
    receiptOnly: isLegacyReceipt,
    legacyAbsent: isLegacyAbsent,
    automaticRecheck,
    nextCheckAt: automaticRecheck && Number.isSafeInteger(dueAt) && dueAt > 0 ? dueAt : null,
  };
}

function notSentReason(raw, providerLabel) {
  const detail = raw.replace(/^Not sent:\s*/, "");
  if (/linked local watch is missing/i.test(detail)) return `The local watch is missing. Plekt paused the update to ${providerLabel} to avoid restoring a removed watch.`;
  if (/skipped this watch during dispatch/i.test(detail)) return `${providerLabel} skipped this watch when it was sent, so nothing was sent.`;
  if (/already succeeded/i.test(detail)) return `This unwatch already succeeded on ${providerLabel}, so nothing extra was sent.`;
  if (/\bID\b|identity|identifier|identif/i.test(detail)) return `Plekt doesn’t have a matching ID for this title on ${providerLabel}, so it wasn’t sent.`;
  return `Plekt paused this update before sending it to ${providerLabel}.`;
}

function pendingReason(raw, providerLabel) {
  if (AUDIT_REASON.test(raw)) return `This watch didn’t show up on ${providerLabel} yet, so Plekt is checking again.`;
  if (AMBIGUOUS_REASON.test(raw) || /^Competing Simkl watched intents/.test(raw)) {
    return `Two copies of this watch are waiting for ${providerLabel}, so Plekt paused them to avoid a duplicate.`;
  }
  if (/^Interrupted|correlate before retry|uncertain/i.test(raw)) return `The connection was interrupted while sending, so Plekt cannot tell whether ${providerLabel} received this watch.`;
  if (/recorded 0 plays/i.test(raw)) return `${providerLabel} accepted the update but didn’t record a play for this watch.`;
  if (/not confirmed by readback|outcome is unconfirmed|did not confirm/i.test(raw)) return `${providerLabel} didn’t confirm this watch yet. Plekt will check again.`;
  if (/identity|identif/i.test(raw)) return `Plekt needs to confirm this title’s match before sending it to ${providerLabel}.`;
  if (/could not confirm this play/i.test(raw)) return `Plekt couldn’t confirm this watch on ${providerLabel} yet and will check again automatically.`;
  if (/readback was unavailable/i.test(raw)) return `Couldn’t check ${providerLabel}’s watch history yet, so Plekt will check again automatically.`;
  if (/older than 30 days/i.test(raw)) return `This watch has waited over 30 days without confirmation from ${providerLabel}.`;
  return `${providerLabel} hasn’t confirmed this watch yet.`;
}
