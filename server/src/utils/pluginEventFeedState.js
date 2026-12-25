// Shared in-memory state for the Emby/Jellyfin plugin user event feed
// (pluginEventFeed.js, docs/now-playing.md "Plugin event feed").
//
// Kept apart from the feed client so the webhook path (routes/sync.js through
// liveSessionViewers.js) and the live-session poller can read it without importing
// the client, which itself calls into the webhook handler.
//
// - FEED_EVENT marks a request built by the feed client. It is a symbol, so no
//   inbound HTTP request can carry it. handleWebhook skips the webhook token
//   check for it (the event came from an authenticated pull, not an inbound
//   request) and does not count it as a delivered webhook.
// - Connection state: which feeds are currently connected, per Plekt user. A
//   connected feed delivers starts at once, so step 1's 30-second dashboard check
//   leaves that connection alone.
// - Cross-source dedupe: the same plugin event can reach one Plekt by webhook and
//   by feed (for example while a connection moves from feed to webhook). The
//   second copy from the other route within five minutes is dropped. Repeats from
//   the same route are never dropped here; they are handled as today.
export const FEED_EVENT = Symbol("plekt.pluginFeedEvent");
export const EVENT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 5000;

export function isPluginFeedRequest(req) {
  return Boolean(req && req[FEED_EVENT]);
}

/**
 * True for a watched or unwatched mark that waited out a failed feed request while Plekt's own state of the title
 * changed after it was made. Changes made since the missed events were picked up are their own and do not count.
 */
export function missedMarkIsOutdated(req, media = {}, playstate = null) {
  const { at = 0, deliveredAt = 0 } = missedFeedEvent(req) || {};
  if (!at || !playstate || !(media.phase === "unplayed" || (media.phase === "completed" && media.playedFlagOnly === true))) return false;
  const changedAt = Number(playstate.updated_at || 0);
  return playstate.state !== (media.phase === "unplayed" ? "unwatched" : "watched") && changedAt > at && changedAt < deliveredAt;
}

/** When a missed event happened and was picked up ({ at, deliveredAt }), or null for any other request. */
export const missedFeedEvent = (req) => req?.[FEED_EVENT]?.missed || null;

function key(tenantKey, connectionId) {
  return `${String(tenantKey || "")}|${String(connectionId || "").trim()}`;
}

const connected = new Set();

export function setPluginFeedConnected(tenantKey, connectionId, isConnected) {
  if (isConnected) connected.add(key(tenantKey, connectionId));
  else connected.delete(key(tenantKey, connectionId));
}

export function isPluginFeedConnected(tenantKey, connectionId) {
  return connected.has(key(tenantKey, connectionId));
}

const seenEvents = new Map();

// Identity of one plugin event as Plekt parsed it: route-independent, so the
// webhook copy and the feed copy of the same payload match. The position keeps
// successive progress events apart.
export function pluginEventIdentity(media = {}) {
  return [
    media.source, media.event, media.phase, media.itemId, media.user,
    media.sessionId, media.deviceId, media.offsetMs ?? media.progress ?? "", media.playedAt || "",
  ].map((value) => String(value ?? "").trim().toLowerCase()).join("|");
}

function pruneSeen(now) {
  for (const [entryKey, entry] of seenEvents) {
    if (now - entry.at < EVENT_DEDUPE_WINDOW_MS && seenEvents.size <= DEDUPE_MAX_ENTRIES) break;
    seenEvents.delete(entryKey);
  }
}

// Records an arriving plugin event. Returns true when the same event already
// arrived for this Plekt user and connection through the other route within the
// window, so the caller drops this copy.
export function isDuplicatePluginEvent({ tenantKey, connectionId, media, via, now = Date.now() } = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId || !media?.source) return false;
  pruneSeen(now);
  const entryKey = `${key(tenantKey, connId)}|${pluginEventIdentity(media)}`;
  const previous = seenEvents.get(entryKey);
  if (previous && now - previous.at < EVENT_DEDUPE_WINDOW_MS && previous.via !== via) return true;
  seenEvents.delete(entryKey);
  seenEvents.set(entryKey, { at: now, via });
  return false;
}

export function resetPluginEventFeedState() {
  connected.clear();
  seenEvents.clear();
}
