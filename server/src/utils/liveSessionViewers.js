import { getActiveDataDir, getActiveUserName } from "./userContext.js";
import { effectiveConnectionsForSessions, siloConnectionHasMonitoringKey } from "./liveSessions.js";
import { loadRuntimeState, setRuntimeState } from "./configStore.js";
import { isDuplicatePluginEvent, isPluginFeedConnected, isPluginFeedRequest } from "./pluginEventFeedState.js";
import { forgetWithUserFolder } from "./userFolders.js";

export { isPluginFeedRequest };

// Open-dashboard signal for the live-session poller (docs/now-playing.md).
// A dashboard counts as open for a Plekt user while that user requested
// /api/now-playing within the last 30 seconds (the frontend polls every 10 seconds
// while visible). While one is open, liveSessionPoller.js checks that user's
// "viewer poll" connections every 30 seconds instead of waiting for the 5-minute
// idle check: Emby and Jellyfin connections that get no plugin or webhook events
// for this user, which in practice are servers shared with them.
export const NOW_PLAYING_VIEWER_WINDOW_MS = 30_000;
export const CONNECTION_EVENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Progress events arrive every few seconds; one write per connection per 10 minutes
// is plenty for a 7-day window.
const CONNECTION_EVENT_WRITE_INTERVAL_MS = 10 * 60 * 1000;
// A request after this gap means a page just opened or a hidden tab came back.
const NOW_PLAYING_VIEWER_RETURN_GAP_MS = 20_000;

const viewers = new Map();

function viewerKey(name) {
  return String(name || "").trim().toLowerCase();
}

// Records a /api/now-playing request for the active Plekt user. Returns true when
// the user had no request in the last 20 seconds, so the caller pokes the poller.
export function noteNowPlayingViewer({ name = getActiveUserName(), now = Date.now() } = {}) {
  const key = viewerKey(name);
  if (!key) return false;
  const last = viewers.get(key) || 0;
  viewers.set(key, now);
  return now - last > NOW_PLAYING_VIEWER_RETURN_GAP_MS;
}

// Lower-cased names of Plekt users with an open dashboard.
export function recentNowPlayingViewers(now = Date.now()) {
  const names = new Set();
  for (const [name, at] of viewers) {
    if (now - at < NOW_PLAYING_VIEWER_WINDOW_MS) names.add(name);
    else viewers.delete(name);
  }
  return names;
}

export function isRecentNowPlayingViewer(name, viewerNames = recentNowPlayingViewers()) {
  return viewerNames.has(viewerKey(name));
}

export function resetNowPlayingViewers() {
  viewers.clear();
}

const eventWrites = new Map();
forgetWithUserFolder(eventWrites);

// Called (through noteConnectionEventArrival below) once an inbound webhook event from
// Emby/Jellyfin/Plex is routed to a connection. Stored per Plekt user in
// runtime state as connectionEventsReceived[connectionId] = last event time. The
// Media Servers plugin-list check never writes here; pluginVersionsSeen stays the
// plugin update notice's own record.
export async function noteConnectionEventReceived(connectionId, { now = Date.now() } = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId) return;
  const throttleKey = `${getActiveDataDir()}|${connId}`;
  const last = eventWrites.get(throttleKey) || 0;
  if (now - last < CONNECTION_EVENT_WRITE_INTERVAL_MS) return;
  eventWrites.set(throttleKey, now);
  try {
    const state = await loadRuntimeState();
    await setRuntimeState({ connectionEventsReceived: { ...(state?.connectionEventsReceived || {}), [connId]: now } });
  } catch {
    eventWrites.delete(throttleKey);
  }
}

// Called by handleWebhook once an inbound or feed event is routed to a connection
// (after the synthetic Up Next seed check). Returns true when the same plugin event
// already arrived through the other route (webhook or plugin event feed) within
// five minutes, so handleWebhook drops this copy. Only webhook deliveries count as
// "events received": feed deliveries must not take a connection off the feed
// (pluginEventFeed.js), which records its own deliveries.
export function noteConnectionEventArrival(connectionId, { req = null, media = null, now = Date.now() } = {}) {
  const via = isPluginFeedRequest(req) ? "feed" : "webhook";
  if (isDuplicatePluginEvent({ tenantKey: getActiveDataDir(), connectionId, media, via, now })) return true;
  if (via === "webhook") noteConnectionEventReceived(connectionId, { now });
  return false;
}

export function resetConnectionEventWrites() {
  eventWrites.clear();
}

// Connection IDs (as fetchLiveSessions names them) of the active user's Emby and
// Jellyfin connections with no delivered event in the last 7 days, including ones
// that never delivered one. Plex is never included, nor is a connection whose
// plugin event feed is connected right now (it delivers starts at once). A failed
// lookup adds no requests.
export async function viewerPollConnectionIds(config, { now = Date.now(), readEvents = defaultReadEvents, feedConnected = isPluginFeedConnected } = {}) {
  let events;
  try {
    events = (await readEvents()) || {};
  } catch {
    return new Set();
  }
  const ids = new Set();
  for (const provider of ["emby", "jellyfin", "silo"]) {
    for (const conn of effectiveConnectionsForSessions(config, provider)) {
      const connId = String(conn.connectionId || `legacy:${provider}`).trim();
      const at = Number(events[connId] || 0);
      if (provider === "silo" && siloConnectionHasMonitoringKey(conn)) continue;
      if (feedConnected(getActiveDataDir(), connId)) continue;
      if (!(at > 0 && now - at < CONNECTION_EVENT_WINDOW_MS)) ids.add(connId);
    }
  }
  return ids;
}

async function defaultReadEvents() {
  return (await loadRuntimeState())?.connectionEventsReceived || {};
}
