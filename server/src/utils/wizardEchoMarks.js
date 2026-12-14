import { inboundTargetConnectionId, targetCacheKeys, targetScopeKey } from "./syncConnectionRouting.js";

// Full Sync wizard echo markers. The wizard writes a played or unplayed flag on one server on
// purpose; the server's own callback (plugin webhook, Plex notification, Silo reconciler) must
// never reach Plekt state, other servers or trackers. These markers have none of the exceptions
// the ordinary outbound markers carry (they are ignored once Plekt is already unwatched, or only
// match flag-only events), so a callback inside the window is always the wizard's own write.
const MARK_TTL_SECONDS = 14 * 24 * 60 * 60;
const WINDOW_MS = 15 * 60 * 1000;
export const WIZARD_UNPLAYED_PREFIX = "wizard_unmark";
export const WIZARD_PLAYED_PREFIX = "wizard_mark";

async function record(prefix, media, targets, kv, options) {
  if (!kv || !targets.length) return;
  const now = Date.now();
  for (const target of targets) {
    for (const key of targetCacheKeys(media, target, prefix, options)) {
      try { await kv.put(key, now, { expirationTtl: MARK_TTL_SECONDS }); } catch (error) {
        console.error(`Failed to record ${prefix} marker`, { target: targetScopeKey(target, options), error });
      }
    }
  }
}

async function isRecent(prefix, media, target, kv, { now = Date.now(), windowMs = WINDOW_MS, connectionId, serverId } = {}) {
  if (!kv) return false;
  const connId = inboundTargetConnectionId(media, target, connectionId !== undefined ? { connectionId, serverId } : {});
  let newest = 0;
  for (const key of targetCacheKeys(media, target, prefix, { connectionId: connId })) {
    try {
      const value = Number(await kv.get(key));
      if (Number.isFinite(value) && value > newest) newest = value;
    } catch { /* an unreadable marker is no marker */ }
  }
  const receivedAt = Number(now);
  return Boolean(newest && Number.isFinite(receivedAt) && receivedAt >= newest && receivedAt - newest <= windowMs);
}

export const recordOutboundWizardUnplayedMarks = (media, targets, kv, options = {}) => record(WIZARD_UNPLAYED_PREFIX, media, targets, kv, options);
export const isRecentWizardUnplayedEcho = (media, target, kv, options = {}) => isRecent(WIZARD_UNPLAYED_PREFIX, media, target, kv, options);
export const recordOutboundWizardPlayedMarks = (media, targets, kv, options = {}) => record(WIZARD_PLAYED_PREFIX, media, targets, kv, options);
export const isRecentWizardPlayedEcho = (media, target, kv, options = {}) => isRecent(WIZARD_PLAYED_PREFIX, media, target, kv, options);
