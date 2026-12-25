// Plugin user event feed client (docs/now-playing.md "Plugin event feed").
//
// A Plekt user's Emby or Jellyfin connection signs in as that user. When the
// server runs a Plekt plugin with the user event feed (Emby 0.1.3 or later, the
// next Jellyfin plugin release), Plekt long-polls GET {baseUrl}/Plekt/Events with
// the connection's own token and receives only that user's playback events. This
// is how servers shared with a Plekt user report playback promptly with no
// webhook setup by the server owner.
//
// One loop per qualifying connection per active Plekt user, run by the elected
// worker (workerCoordinator.js) inside that user's context:
// - Qualifying: an enabled Emby/Jellyfin connection with a credential, not linked
//   through the administrator, and with no webhook event delivered to it in the
//   last 7 days (connectionEventsReceived, liveSessionViewers.js). A connection
//   whose webhooks reach this Plekt uses them only, so each event has one route.
//   Feed deliveries never write connectionEventsReceived, so the feed never turns
//   itself off; the loop records its own deliveries in pluginEventFeeds.
// - Each payload is exactly the plugin's webhook JSON for that user. It goes through
//   handleWebhook as if posted with ?server=<connectionId>, so every webhook guard
//   (Up Next seed rejection, echo checks, rewatch, played-flag rules, library
//   monitoring, user matching) applies unchanged; only the webhook token check is
//   skipped (FEED_EVENT, pluginEventFeedState.js).
// - The first request (wait=0, no cursor) only learns bootId and latestSeq, so
//   buffered events from before this Plekt started are never replayed as new
//   plays. A new bootId (plugin restart) or a gap resets the cursor and asks the
//   live-session poller for a reconcile instead.
// - After a failed request the loop keeps its place, because the plugin holds each
//   user's last 200 events for 15 minutes: the next answer (asked for with wait=0)
//   brings what was missed. Watched and unwatched marks and playback stops are
//   delivered, each stop with the time it happened; starts, progress and pauses are
//   not, since they describe playback that is over or that the reconcile finds. Of
//   several marks on one item only the last counts, and a mark older than a change
//   made in Plekt during the gap is dropped (missedMarkIsOutdated).
// - 404 (no feed-capable plugin) and enabled:false (owner turned it off) stop the
//   loop for 30 minutes; 401/403 wait 5 minutes; 429 honours Retry-After; network
//   and other failures back off 30s, 60s, 120s, then 300s. One connection's
//   failures never delay another loop. When the server answers again after a
//   failure, the connection's live-session poll backoff is ended and a reconcile
//   asked for, so Now Playing catches up at once after an outage.
// - On 404 the client also asks the server whether the Plekt plugin is installed
//   at all (detectPluginInstalled below), so Settings can tell "installed by the
//   owner, too old for the feed" from "no plugin". The answer is stored with the
//   state and asked again at each 30-minute recheck.
// - The long poll uses fetchWithTimeout's longPoll option, which skips the per-host
//   outbound governor slot (outboundGovernor.js) on purpose: a request that waits 25
//   seconds would otherwise hold one of the few per-host slots that ordinary sync
//   requests to that server need. Demo mode, URL safety and redirects still apply.
import { loadMediaConfig, loadRuntimeState, setRuntimeState } from "./configStore.js";
import { clearLiveSessionBackoff, effectiveConnectionsForSessions } from "./liveSessions.js";
import { CONNECTION_EVENT_WINDOW_MS } from "./liveSessionViewers.js";
import { jellyfinAuthHeaders, jellyfinCredential } from "./jellyfinAuth.js";
import { fetchWithTimeout } from "./outbound.js";
import { isDemoMode } from "./demoMode.js";
import { retryAfterMs } from "./retryAfter.js";
import { listActiveTenants, resolveAdminUserName } from "./tenancy.js";
import { getActiveDataDir, runWithUserContext } from "./userContext.js";
import { FEED_EVENT, setPluginFeedConnected } from "./pluginEventFeedState.js";
import { DATA_DIR } from "../paths.js";

export const FEED_WAIT_SECONDS = 25;
export const FEED_REQUEST_TIMEOUT_MS = 40_000;
export const FEED_UNAVAILABLE_RETRY_MS = 30 * 60 * 1000;
export const FEED_AUTH_RETRY_MS = 5 * 60 * 1000;
export const FEED_NETWORK_BACKOFF_MS = Object.freeze([30_000, 60_000, 120_000, 300_000]);
export const FEED_DEFAULT_RETRY_AFTER_MS = 5_000;
export const FEED_REFRESH_INTERVAL_MS = 60_000;
export const FEED_RECHECK_MIN_INTERVAL_MS = 60_000;
export const PLUGIN_PROBE_TIMEOUT_MS = 15_000;
// The Plekt Emby plugin's id, as listed by Emby's /web/ConfigurationPages.
export const EMBY_PLEKT_PLUGIN_ID = "b4cf9a7c-ddb5-46b0-8223-ab2048d33e0b";
// The only missed playback event worth delivering late: it ends a session and carries the completed play or position.
const FEED_STOP_EVENT = "playbackstop";
const FEED_PLAYBACK_EVENTS = new Set(["playbackstart", "playbackprogress", "playbackpause", "playbackunpause", FEED_STOP_EVENT]);
// A long poll that comes back empty at once (a server ignoring wait) must not spin.
const FEED_MIN_EMPTY_POLL_GAP_MS = 1_000;
// lastEventAt is for a Settings label; one write per connection per 10 minutes is plenty.
const LAST_EVENT_WRITE_INTERVAL_MS = 10 * 60 * 1000;

export const FEED_STATES = Object.freeze({
  CONNECTED: "connected",
  DISABLED: "disabled",
  UNAVAILABLE: "unavailable",
  ERROR: "error",
  WEBHOOK: "webhook",
});

function trimSlash(value = "") {
  return String(value || "").trim().replace(/\/+$/, "");
}

function feedCredential(conn = {}) {
  return conn.provider === "jellyfin"
    ? jellyfinCredential(conn)
    : String(conn.apiKey || conn.credential || "").trim();
}

function connectionLabel(conn = {}) {
  if (conn.serverName || conn.name) return String(conn.serverName || conn.name);
  try { return new URL(conn.baseUrl).host; } catch { return String(conn.connectionId || conn.provider || "server"); }
}

function feedHeaders(conn = {}) {
  if (conn.provider === "jellyfin") return jellyfinAuthHeaders(conn);
  return { Accept: "application/json", "X-Emby-Token": feedCredential(conn) };
}

function plainGuid(value) {
  return String(value || "").replace(/[{}-]/g, "").trim().toLowerCase();
}

// Emby /web/ConfigurationPages answer: true when it lists the Plekt plugin (by
// PluginId, or by the name Plekt for an entry without one), false when it does not,
// null when the answer is not a list.
export function embyPagesListPlekt(body) {
  const pages = Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : null;
  if (!pages) return null;
  const pluginId = plainGuid(EMBY_PLEKT_PLUGIN_ID);
  const byName = (page) => ["DisplayName", "Name"].some((field) => String(page?.[field] || "").trim().toLowerCase() === "plekt");
  return pages.some((page) => (page?.PluginId ? plainGuid(page.PluginId) === pluginId : byName(page)));
}

// Whether the Plekt plugin is installed on this server, as a non-admin user can
// see it (no version): Emby lists plugin configuration pages to any signed-in
// user; Jellyfin serves the plugin's own page (its page list needs an admin).
// true, false, or null when the server's answer did not tell.
export async function detectPluginInstalled(conn = {}, fetchImpl) {
  try {
    if (conn.provider === "jellyfin") {
      const url = new URL(`${conn.baseUrl}/web/ConfigurationPage`);
      url.searchParams.set("name", "Plekt");
      const response = await fetchImpl(url.toString(), { headers: feedHeaders(conn) });
      const status = Number(response?.status || 0);
      if (status >= 200 && status < 300) return true;
      return status === 404 ? false : null;
    }
    const response = await fetchImpl(`${conn.baseUrl}/web/ConfigurationPages`, { headers: feedHeaders(conn) });
    const status = Number(response?.status || 0);
    if (status < 200 || status >= 300) return null;
    return embyPagesListPlekt(await response.json());
  } catch {
    return null;
  }
}

// Whether this connection's own user administers the server (Policy.IsAdministrator),
// so Settings can keep the owner's setup guidance instead of "ask the server owner".
// null when the server's answer did not tell.
export async function detectServerAdmin(conn = {}, fetchImpl) {
  const userId = String(conn.userId || conn.remoteUserId || "").trim();
  const path = userId ? `/Users/${encodeURIComponent(userId)}` : conn.provider === "jellyfin" ? "/Users/Me" : "";
  if (!path) return null;
  try {
    const response = await fetchImpl(`${conn.baseUrl}${path}`, { headers: feedHeaders(conn) });
    const status = Number(response?.status || 0);
    if (status < 200 || status >= 300) return null;
    const policy = (await response.json())?.Policy;
    return policy && typeof policy.IsAdministrator === "boolean" ? policy.IsAdministrator : null;
  } catch {
    return null;
  }
}

function defaultProbeFetch(url, options) {
  return fetchWithTimeout(url, options, PLUGIN_PROBE_TIMEOUT_MS);
}

// The Emby/Jellyfin connections of the active Plekt user that may use the feed.
export function feedCandidateConnections(config = {}) {
  const out = [];
  for (const provider of ["emby", "jellyfin"]) {
    for (const conn of effectiveConnectionsForSessions(config, provider)) {
      if (conn.linkedViaAdmin) continue;
      const baseUrl = trimSlash(conn.baseUrl);
      const connectionId = String(conn.connectionId || `legacy:${provider}`).trim();
      if (!baseUrl || !connectionId || !feedCredential({ ...conn, provider })) continue;
      out.push({ ...conn, provider, baseUrl, connectionId });
    }
  }
  return out;
}

function connectionSignature(conn = {}) {
  return [conn.provider, conn.baseUrl, feedCredential(conn), conn.userId || conn.remoteUserId || ""].join("|");
}

// The request handed to handleWebhook for one feed payload: the same JSON body a
// webhook would post, routed with ?server=<connectionId>. `missed` ({ at, deliveredAt })
// says when an event that waited out a failed request happened and was picked up.
export function feedWebhookRequest(payload, connectionId, missed = null) {
  const connId = String(connectionId || "").trim();
  const routed = connId && !connId.startsWith("legacy:") ? connId : "";
  const headers = { "content-type": "application/json", "user-agent": "Plekt plugin event feed" };
  return {
    method: "POST",
    url: routed ? `/api/webhook?server=${encodeURIComponent(routed)}` : "/api/webhook",
    query: routed ? { server: routed } : {},
    body: payload && typeof payload === "object" ? payload : {},
    headers,
    get: (name) => headers[String(name || "").toLowerCase()] || "",
    ip: "",
    [FEED_EVENT]: { connectionId: connId, ...(missed ? { missed } : {}) },
  };
}

const eventTime = (payload = {}) => Date.parse(payload.Date || payload.UtcTimestamp || payload.Timestamp || "") || 0;
const isPlaybackEvent = (payload = {}) => FEED_PLAYBACK_EVENTS.has(feedEventName(payload));
const feedEventName = (payload = {}) => String(payload.Event || payload.NotificationType || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The sequence numbers of missed marks a later missed mark on the same item replaces. */
export function supersededMarks(events = []) {
  const last = new Map();
  const superseded = new Set();
  for (const { seq, payload } of events) {
    const itemId = String(payload.ItemId || payload.Item?.Id || "");
    if (!itemId || isPlaybackEvent(payload)) continue;
    if (last.has(itemId)) superseded.add(last.get(itemId));
    last.set(itemId, seq);
  }
  return superseded;
}

/**
 * An event that waited out a failed request, as it should be handled now: null for playback that only described that
 * moment. A stop carries no play date, so without the event's own time a completed play would be dated on arrival.
 */
export function missedFeedPayload(payload = {}) {
  if (!isPlaybackEvent(payload)) return payload;
  if (feedEventName(payload) !== FEED_STOP_EVENT) return null;
  const at = eventTime(payload);
  return at && !payload.LastPlayedDate ? { ...payload, LastPlayedDate: new Date(at).toISOString() } : payload;
}

function captureResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    send(text) {
      try { this.body = JSON.parse(text); } catch { this.body = text; }
      return this;
    },
  };
}

function defaultTenants() {
  return [{ name: resolveAdminUserName(), role: "admin", dataDir: DATA_DIR }, ...listActiveTenants()];
}

function abortableWait(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function createPluginEventFeedManager({
  handleWebhook,
  pokeLiveSessions = () => {},
  clearSessionBackoff = clearLiveSessionBackoff,
  fetchImpl = (url, options) => fetchWithTimeout(url, { ...options, longPoll: true }, FEED_REQUEST_TIMEOUT_MS),
  probeFetch = defaultProbeFetch,
  logger = console.log,
  listTenants = defaultTenants,
  loadConfig = loadMediaConfig,
  loadRuntime = loadRuntimeState,
  saveRuntime = setRuntimeState,
  runInTenant = runWithUserContext,
  wait = abortableWait,
  now = () => Date.now(),
  refreshIntervalMs = FEED_REFRESH_INTERVAL_MS,
  enabled = () => !isDemoMode(),
} = {}) {
  const loops = new Map();
  // Last state written per tenant+connection, so unchanged states cause no writes.
  const persisted = new Map();
  const writeChains = new Map();
  let stopped = true;
  let refreshAbort = null;
  let evaluating = null;
  let startedAt = 0;

  function persist(tenantKey, connectionId, entry) {
    const key = `${tenantKey}|${connectionId}`;
    const previous = persisted.get(key);
    const changed = !previous
      || previous.state !== entry.state
      || previous.reason !== entry.reason
      || previous.pluginVersion !== entry.pluginVersion
      || previous.pluginInstalled !== entry.pluginInstalled
      || previous.serverAdmin !== entry.serverAdmin
      || (entry.lastEventAt && entry.lastEventAt - Number(previous.lastEventAt || 0) >= LAST_EVENT_WRITE_INTERVAL_MS);
    if (!changed) return Promise.resolve();
    persisted.set(key, { ...entry });
    return chainWrite(tenantKey, async () => {
      const state = (await loadRuntime()) || {};
      await saveRuntime({ pluginEventFeeds: { ...(state.pluginEventFeeds || {}), [connectionId]: entry } });
    });
  }

  function chainWrite(tenantKey, write) {
    const next = (writeChains.get(tenantKey) || Promise.resolve()).then(write).catch(() => null);
    writeChains.set(tenantKey, next);
    return next;
  }

  function createLoop(tenant, conn) {
    const tenantKey = String(tenant.dataDir || "");
    const controller = new AbortController();
    const loop = {
      key: `${tenantKey}|${conn.connectionId}`,
      tenant,
      tenantKey,
      conn,
      signature: connectionSignature(conn),
      controller,
      cursor: null,
      bootId: "",
      failures: 0,
      wake: null,
      lastWokenAt: 0,
      status: { state: "", reason: "", pluginVersion: "", serverId: "", lastEventAt: 0, since: 0, pluginInstalled: null, serverAdmin: null },
      done: null,
    };

    // A wait that ends early when the loop stops or is woken (recheck below).
    function sleep(ms) {
      const waitAbort = new AbortController();
      const onStop = () => waitAbort.abort();
      controller.signal.addEventListener("abort", onStop, { once: true });
      loop.wake = () => waitAbort.abort();
      return Promise.resolve(wait(ms, waitAbort.signal)).finally(() => {
        controller.signal.removeEventListener("abort", onStop);
        loop.wake = null;
      });
    }

    function setStatus(patch) {
      const before = loop.status;
      const next = { ...before, ...patch };
      if (next.state !== before.state || next.reason !== before.reason) next.since = now();
      loop.status = next;
      setPluginFeedConnected(tenantKey, conn.connectionId, next.state === FEED_STATES.CONNECTED);
      if (next.state !== before.state || next.reason !== before.reason) logTransition(next);
      return persist(tenantKey, conn.connectionId, {
        state: next.state,
        reason: next.reason || "",
        pluginVersion: next.pluginVersion || "",
        serverId: next.serverId || "",
        lastEventAt: next.lastEventAt || 0,
        since: next.since || 0,
        pluginInstalled: typeof next.pluginInstalled === "boolean" ? next.pluginInstalled : null,
        serverAdmin: typeof next.serverAdmin === "boolean" ? next.serverAdmin : null,
      });
    }

    function logTransition(next) {
      const label = `Plugin event feed (${conn.provider}, ${connectionLabel(conn)}${tenant.role === "admin" ? "" : `, user ${tenant.name}`})`;
      if (next.state === FEED_STATES.CONNECTED) logger(`${label}: connected${next.pluginVersion ? ` (plugin ${next.pluginVersion})` : ""}.`);
      else if (next.state === FEED_STATES.UNAVAILABLE) logger(`${label}: not available on this server (no feed-capable plugin); checking again in 30 minutes.`);
      else if (next.state === FEED_STATES.DISABLED) logger(`${label}: turned off by the server owner; checking again in 30 minutes.`);
      else if (next.state === FEED_STATES.ERROR) logger(`${label}: ${next.reason || "error"}; retrying with backoff.`);
    }

    // Keeps cursor and bootId: a plugin that restarted meanwhile answers with a new bootId, which resets them. A
    // refused sign-in keeps them too, since another account or token always starts a new loop.
    async function failure(reason, delayMs) {
      await setStatus({ state: FEED_STATES.ERROR, reason });
      await sleep(delayMs);
    }

    async function networkFailure(reason) {
      const delay = FEED_NETWORK_BACKOFF_MS[Math.min(loop.failures, FEED_NETWORK_BACKOFF_MS.length - 1)];
      loop.failures += 1;
      await failure(reason, delay);
    }

    async function ingest(event) {
      const req = feedWebhookRequest(event.payload, conn.connectionId, event.missed);
      const res = captureResponse();
      try {
        await handleWebhook(req, res);
        if (res.statusCode >= 500) logger(`Plugin event feed (${conn.provider}, ${connectionLabel(conn)}): event ${event.seq} failed with ${res.statusCode}.`);
      } catch (error) {
        logger(`Plugin event feed (${conn.provider}, ${connectionLabel(conn)}): event ${event.seq} failed: ${error?.message || error}`);
      }
    }

    // The server answers again after feed failures (an outage): the live-session
    // poller has likely put this connection in its own backoff (up to 5 minutes)
    // during the same outage. End that backoff and ask for a reconcile now, so
    // sessions that stopped or changed meanwhile clear promptly.
    function serverAnsweredAgain() {
      if (loop.status.state !== FEED_STATES.ERROR) return;
      clearSessionBackoff(conn.provider, conn.connectionId);
      pokeLiveSessions();
    }

    async function pollOnce() {
      const first = loop.cursor == null;
      // After a failure: ask without waiting, so the connection shows as back at once.
      const catchingUp = !first && loop.status.state === FEED_STATES.ERROR;
      const url = new URL(`${conn.baseUrl}/Plekt/Events`);
      if (first) url.searchParams.set("wait", "0");
      else {
        url.searchParams.set("after", String(loop.cursor));
        url.searchParams.set("wait", String(catchingUp ? 0 : FEED_WAIT_SECONDS));
      }
      const started = now();
      let response;
      const requestAbort = new AbortController();
      const onStop = () => requestAbort.abort();
      controller.signal.addEventListener("abort", onStop, { once: true });
      const timeout = setTimeout(() => requestAbort.abort(new Error("Plugin event feed request timed out")), FEED_REQUEST_TIMEOUT_MS);
      try {
        response = await fetchImpl(url.toString(), { headers: feedHeaders(conn), signal: requestAbort.signal });
      } catch (error) {
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", onStop);
        if (controller.signal.aborted) return;
        return networkFailure(`request failed (${error?.message || error})`);
      }
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", onStop);

      const status = Number(response.status || 0);
      if (status === 404) {
        serverAnsweredAgain();
        loop.cursor = null;
        loop.failures = 0;
        // No feed: is the plugin installed but too old, or not installed? Asked once per 30-minute recheck.
        const [pluginInstalled, serverAdmin] = await Promise.all([
          detectPluginInstalled(conn, probeFetch),
          detectServerAdmin(conn, probeFetch),
        ]);
        if (controller.signal.aborted) return;
        await setStatus({ state: FEED_STATES.UNAVAILABLE, reason: "", pluginInstalled, serverAdmin });
        return sleep(FEED_UNAVAILABLE_RETRY_MS);
      }
      if (status === 401 || status === 403) {
        return failure(`sign-in refused (${status})`, FEED_AUTH_RETRY_MS);
      }
      if (status === 429) {
        const delay = retryAfterMs(response.headers?.get?.("retry-after"), { fallbackMs: FEED_DEFAULT_RETRY_AFTER_MS, maximumMs: FEED_AUTH_RETRY_MS });
        return failure("server busy (429)", Math.max(1_000, delay));
      }
      if (status < 200 || status >= 300) return networkFailure(`HTTP ${status}`);
      let body;
      try {
        body = await response.json();
      } catch {
        return networkFailure("invalid response");
      }
      if (!body || typeof body !== "object") return networkFailure("invalid response");
      const recovered = loop.status.state === FEED_STATES.ERROR;
      serverAnsweredAgain();
      loop.failures = 0;
      const pluginVersion = String(body.pluginVersion || "");
      const serverId = String(body.serverId || "");
      if (body.enabled === false) {
        loop.cursor = null;
        await setStatus({ state: FEED_STATES.DISABLED, reason: "", pluginVersion, serverId, pluginInstalled: true });
        return sleep(FEED_UNAVAILABLE_RETRY_MS);
      }
      const bootId = String(body.bootId || "");
      const latestSeq = Number(body.latestSeq || 0);
      const events = (Array.isArray(body.events) ? body.events : [])
        .filter((event) => event && Number.isFinite(Number(event.seq)) && event.payload && typeof event.payload === "object")
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      await setStatus({ state: FEED_STATES.CONNECTED, reason: "", pluginVersion, serverId, pluginInstalled: true });

      // First poll, or the plugin restarted: start from its newest event and let
      // the live-session poller reconcile what is playing now.
      if (first || bootId !== loop.bootId) {
        loop.bootId = bootId;
        loop.cursor = Math.max(0, latestSeq);
        if (!recovered) pokeLiveSessions();
        return;
      }
      if (body.gap === true) pokeLiveSessions();
      const deliveredAt = now();
      const superseded = catchingUp ? supersededMarks(events.filter((event) => Number(event.seq) > loop.cursor)) : new Set();
      let delivered = 0;
      for (const event of events) {
        if (controller.signal.aborted) return;
        const seq = Number(event.seq);
        if (seq <= loop.cursor) continue;
        const payload = superseded.has(event.seq) ? null : catchingUp ? missedFeedPayload(event.payload) : event.payload;
        if (payload) {
          await ingest({ seq, payload, missed: catchingUp ? { at: eventTime(event.payload), deliveredAt } : null });
          delivered += 1;
        }
        loop.cursor = seq;
      }
      if (delivered) await setStatus({ lastEventAt: now() });
      // A late stop can end the row of a session that is already playing something else.
      if (delivered && catchingUp) pokeLiveSessions();
      // Dropped events the buffer no longer holds: skip past them (the reconcile
      // above covers what is playing now).
      if (latestSeq > loop.cursor && !events.length) loop.cursor = latestSeq;
      if (!delivered && now() - started < FEED_MIN_EMPTY_POLL_GAP_MS) await sleep(FEED_MIN_EMPTY_POLL_GAP_MS);
    }

    async function run() {
      while (!controller.signal.aborted) {
        try {
          await pollOnce();
        } catch (error) {
          if (controller.signal.aborted) break;
          await networkFailure(`unexpected error (${error?.message || error})`);
        }
      }
      setPluginFeedConnected(tenantKey, conn.connectionId, false);
    }

    loop.start = () => {
      loop.done = Promise.resolve(runInTenant(tenant, run)).catch(() => null);
    };
    loop.stop = () => {
      controller.abort();
      setPluginFeedConnected(tenantKey, conn.connectionId, false);
    };
    return loop;
  }

  async function evaluateTenant(tenant, desired) {
    const tenantKey = String(tenant.dataDir || "");
    await runInTenant(tenant, async () => {
      const config = await loadConfig();
      if (!config) {
        // Keep this user's loops as they are; nothing to decide without a config.
        for (const loop of loops.values()) if (loop.tenantKey === tenantKey) desired.set(loop.key, null);
        return;
      }
      const runtime = (await loadRuntime()) || {};
      const webhookEvents = runtime.connectionEventsReceived || {};
      const at = now();
      const known = new Set();
      for (const conn of feedCandidateConnections(config)) {
        known.add(conn.connectionId);
        const lastWebhook = Number(webhookEvents[conn.connectionId] || 0);
        if (lastWebhook > 0 && at - lastWebhook < CONNECTION_EVENT_WINDOW_MS) {
          // Webhooks reach this Plekt for this connection: they are its one route.
          persist(tenantKey, conn.connectionId, { state: FEED_STATES.WEBHOOK, reason: "", pluginVersion: "", serverId: "", lastEventAt: 0, since: at, pluginInstalled: null, serverAdmin: null });
          continue;
        }
        desired.set(`${tenantKey}|${conn.connectionId}`, { tenant, conn });
      }
      const stale = Object.keys(runtime.pluginEventFeeds || {}).filter((id) => !known.has(id));
      if (stale.length) {
        for (const id of stale) persisted.delete(`${tenantKey}|${id}`);
        await chainWrite(tenantKey, async () => {
          const latest = (await loadRuntime()) || {};
          const next = { ...(latest.pluginEventFeeds || {}) };
          for (const id of stale) delete next[id];
          await saveRuntime({ pluginEventFeeds: next });
        });
      }
    });
  }

  // Starts, keeps, restarts (edited connection) or stops loops to match every
  // active Plekt user's connections. A user whose evaluation fails keeps its loops.
  async function evaluate() {
    if (stopped) return;
    if (!enabled()) return;
    const desired = new Map();
    let tenants = [];
    try {
      tenants = listTenants();
    } catch (error) {
      logger(`Plugin event feed: could not list users: ${error?.message || error}`);
      return;
    }
    for (const tenant of tenants) {
      try {
        await evaluateTenant(tenant, desired);
      } catch (error) {
        const tenantKey = String(tenant.dataDir || "");
        for (const loop of loops.values()) if (loop.tenantKey === tenantKey) desired.set(loop.key, null);
        logger(`Plugin event feed: could not read connections for ${tenant.name}: ${error?.message || error}`);
      }
    }
    if (stopped) return;
    for (const [key, loop] of loops) {
      if (!desired.has(key)) {
        loop.stop();
        loops.delete(key);
        continue;
      }
      const wanted = desired.get(key);
      if (wanted && connectionSignature(wanted.conn) !== loop.signature) {
        loop.stop();
        loops.delete(key);
      }
    }
    for (const [key, wanted] of desired) {
      if (!wanted || loops.has(key)) continue;
      const loop = createLoop(wanted.tenant, wanted.conn);
      loops.set(key, loop);
      loop.start();
    }
  }

  function refresh() {
    if (stopped) return Promise.resolve();
    if (!evaluating) {
      evaluating = evaluate().catch((error) => {
        logger(`Plugin event feed: refresh failed: ${error?.message || error}`);
      }).finally(() => { evaluating = null; });
    }
    return evaluating;
  }

  async function refreshLoop(signal) {
    while (!signal.aborted) {
      await refresh();
      await wait(refreshIntervalMs, signal);
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      startedAt = now();
      refreshAbort = new AbortController();
      refreshLoop(refreshAbort.signal).catch(() => null);
    },
    stop() {
      stopped = true;
      refreshAbort?.abort();
      refreshAbort = null;
      for (const loop of loops.values()) loop.stop();
      loops.clear();
    },
    refresh,
    // Ends the retry wait of loops that are not connected (no feed, turned off, or
    // failing), so they ask the server again now: Media Servers Recheck, or Media
    // Servers opening. At most once a minute per loop, so Settings cannot hammer a server.
    recheck({ tenantKey = "", connectionId = "" } = {}) {
      let woken = 0;
      const at = now();
      for (const loop of loops.values()) {
        if (tenantKey && loop.tenantKey !== tenantKey) continue;
        if (connectionId && loop.conn.connectionId !== connectionId) continue;
        if (!loop.wake || loop.status.state === FEED_STATES.CONNECTED) continue;
        if (at - loop.lastWokenAt < FEED_RECHECK_MIN_INTERVAL_MS) continue;
        loop.lastWokenAt = at;
        loop.wake();
        woken += 1;
      }
      return woken;
    },
    startedAt: () => startedAt,
    // For tests and diagnostics: the running loops' state.
    snapshot() {
      return [...loops.values()].map((loop) => ({
        tenant: loop.tenant.name,
        connectionId: loop.conn.connectionId,
        cursor: loop.cursor,
        bootId: loop.bootId,
        ...loop.status,
      }));
    },
    async settled() {
      await evaluating;
      await Promise.all([...loops.values()].map((loop) => loop.done));
    },
  };
}

// Per-connection feed state of the active Plekt user, for Settings (GET
// /api/plugin-updates eventFeeds). state is connected, disabled (turned off by the
// server owner), unavailable (no feed-capable plugin, HTTP 404), error (reason
// says why) or webhook (this Plekt receives the owner's webhook for it instead).
// pluginInstalled: true when the plugin is known to be installed (feed answered, or
// detected after a 404), false when not detected, null when unknown. serverAdmin:
// whether the connection's user administers the server (null when unknown).
// A state saved before the feed started in this process (before a restart, or in
// the minute before the worker starts its pollers) is reported as checking, with the
// saved state as previousState: the plugin may have been installed or removed since.
export async function pluginEventFeedStatus({ loadRuntime = loadRuntimeState, startedAt = pluginEventFeedStartedAt() } = {}) {
  const feeds = ((await loadRuntime().catch(() => null)) || {}).pluginEventFeeds || {};
  const out = {};
  for (const [connectionId, entry] of Object.entries(feeds)) {
    if (!entry || typeof entry !== "object") continue;
    const stale = entry.state !== FEED_STATES.WEBHOOK && (!startedAt || Number(entry.since || 0) < startedAt);
    out[connectionId] = {
      state: stale ? "checking" : String(entry.state || ""),
      ...(stale ? { previousState: String(entry.state || "") } : {}),
      ...(entry.reason ? { reason: String(entry.reason) } : {}),
      pluginVersion: String(entry.pluginVersion || ""),
      lastEventAt: Number(entry.lastEventAt || 0) || null,
      since: Number(entry.since || 0) || null,
      pluginInstalled: typeof entry.pluginInstalled === "boolean" ? entry.pluginInstalled : null,
      serverAdmin: typeof entry.serverAdmin === "boolean" ? entry.serverAdmin : null,
    };
  }
  return out;
}

let manager = null;

export function startPluginEventFeed({ handleWebhook, pokeLiveSessions } = {}) {
  if (!manager) manager = createPluginEventFeedManager({ handleWebhook, pokeLiveSessions });
  manager.start();
}

export function pluginEventFeedStartedAt() {
  return manager?.startedAt() || 0;
}

// Wakes this Plekt user's waiting feed loops now (see the manager's recheck).
export function recheckPluginEventFeed({ connectionId = "" } = {}) {
  return manager?.recheck({ tenantKey: getActiveDataDir(), connectionId }) || 0;
}

export function stopPluginEventFeed() {
  manager?.stop();
}

// Re-reads connections now (Media Servers settings changed), instead of within a minute.
export function refreshPluginEventFeed() {
  return manager?.refresh() || Promise.resolve();
}

