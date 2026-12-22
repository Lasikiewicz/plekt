import { assertSafeOutboundUrl, openOutboundWebSocket, OUTBOUND_SOCKET_OPEN } from "./outbound.js";

// Silo real-time WebSocket transport (verified on Silo b21744ba).
// Each Silo connection runs up to two separate ticketed WS lanes:
//   - monitoring (`channel: "sessions"`): `monitoringApiKey`, no X-Profile-Id.
//   - profile (`channel: "user_state"`): `apiKey` + `X-Profile-Id`.
// Handshake: mint single-use ticket -> ws(s)://.../api/v2/events/ws?channels=<ch>
// offering ["silo.events.v2", `silo.ticket.${ticket}`] -> subscribe on `hello` ->
// trigger REST catch-up on `snapshot`. Pure transport; no DB logic.

const SILO_WS_PROTOCOL = "silo.events.v2";
const CLOSE_ACCESS_CHANGED = 4001;
const CLOSE_CREDENTIAL_INVALID = 4002;
const CLOSE_LIFETIME_ENDED = 4003;
const CLOSE_AUTHORITY_UNAVAILABLE = 4004;

const DEFAULTS = Object.freeze({
  reconnectBaseMs: 3000, reconnectMaxMs: 60_000, stableConnectionMs: 30_000,
  debounceMs: 1500, idleWatchdogMs: 5 * 60 * 1000, watchdogCheckIntervalMs: 30_000,
  maxConcurrentHandlers: 2, accessChangedBaseMs: 500, accessChangedMaxMs: 30_000,
  accessReconnectGraceMs: 250, lifetimeRolloverDelayMs: 500,
  lifetimeRolloverLeadMs: 30_000, lifetimeRolloverMinMs: 30_000,
  feedDeniedPollMs: 60_000,
});

const SESSION_HISTORY_EVENTS = new Set(["session.stopped", "sessions.replaced"]);
const SESSION_LIFECYCLE_EVENTS = new Set(["session.started", "session.paused", "session.resumed"]);
const TERMINAL_REJECTIONS = new Set(["forbidden", "profile_required", "unauthorized"]);

const cleanString = (value = "") => String(value ?? "").trim();

function decodeFrame(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  try { return Buffer.from(data).toString("utf8"); } catch { return ""; }
}

function isCredentialAuthError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status === 401 || status === 403) return true;
  const code = cleanString(error?.code).toUpperCase();
  return code === "SILO_UNAUTHORIZED" || code === "SILO_FORBIDDEN";
}

function normalizeRejection(channel, raw) {
  if (typeof raw === "string") {
    const reason = cleanString(raw || "rejected");
    return { channel, reason, code: reason };
  }
  const obj = raw && typeof raw === "object" ? raw : {};
  const reason = cleanString(obj.reason || obj.code || obj.error || obj.message || "rejected");
  return { ...obj, channel, reason, code: cleanString(obj.code || reason) };
}

function findRejectedChannel(msg, channel) {
  const rejected = msg?.rejected;
  if (!rejected) return null;
  if (Array.isArray(rejected)) {
    const match = rejected.find((e) => (typeof e === "string" ? cleanString(e) === channel : cleanString(e?.channel) === channel));
    return match ? normalizeRejection(channel, typeof match === "string" ? "rejected" : match) : null;
  }
  if (typeof rejected === "object" && Object.prototype.hasOwnProperty.call(rejected, channel)) {
    return normalizeRejection(channel, rejected[channel]);
  }
  return null;
}

const isTerminalRejection = (rej) => (
  TERMINAL_REJECTIONS.has(cleanString(rej?.reason).toLowerCase())
  || TERMINAL_REJECTIONS.has(cleanString(rej?.code).toLowerCase())
);

function jitterDelay(baseMs) {
  const base = Number(baseMs);
  return Number.isFinite(base) && base > 0 ? Math.max(0, Math.round(base * (0.75 + Math.random() * 0.5))) : 0;
}

export function buildSiloWebSocketUrl(baseUrl, channels = []) {
  const raw = cleanString(baseUrl);
  if (!raw) throw new Error("Silo baseUrl is required");
  let url;
  try { url = new URL(raw); } catch { throw new Error("Silo baseUrl must be a valid URL"); }
  if (url.protocol === "https:" || url.protocol === "wss:") url.protocol = "wss:";
  else if (url.protocol === "http:" || url.protocol === "ws:") url.protocol = "ws:";
  else throw new Error("Silo baseUrl must use http or https");

  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/v2/events/ws`;
  url.hash = "";
  const list = Array.isArray(channels) ? channels : (channels ? [channels] : []);
  const normalized = [...new Set(list.map(cleanString).filter(Boolean))];
  url.search = normalized.length ? `?channels=${encodeURIComponent(normalized.join(","))}` : "";
  return url.toString();
}

function resolveLaneAndChannel({ lane = "", channel = "" } = {}) {
  const ch = cleanString(channel) || (cleanString(lane) === "monitoring" ? "sessions" : "user_state");
  return { lane: cleanString(lane) || (ch === "sessions" ? "monitoring" : "profile"), channel: ch };
}

const hasMonitoringLaneCredentials = (cfg = {}) => Boolean(
  cfg && !cfg.disabled && cfg.hasMonitoringKey !== false && cleanString(cfg.baseUrl) && cleanString(cfg.monitoringApiKey),
);

const hasProfileLaneCredentials = (cfg = {}) => Boolean(
  cfg && !cfg.disabled && cleanString(cfg.baseUrl) && cleanString(cfg.apiKey || cfg.profileApiKey) && cleanString(cfg.profileId),
);

export function createSiloRealtimeLaneListener(options = {}) {
  const cfgOpts = { ...DEFAULTS, ...options };
  const {
    getConfig, mintTicket, onSessionEvent, onSessionLifecycle, onUserStateEvent,
    onConnected, onReconnectCatchup, onChannelRejected, onCredentialInvalid, onAuthError,
    onAccessChanged, onDisconnect, onFeedDeniedPoll, logger = console.log,
    socketFactory = openOutboundWebSocket,
  } = cfgOpts;
  const { lane, channel } = resolveLaneAndChannel(options);

  let socket = null, activeConfig = null;
  let stopped = true, connecting = false, subscribed = false, ready = false, credentialInvalid = false, feedDenied = false;
  let reconnectTimer = null, watchdogTimer = null, lifetimeTimer = null, accessGraceTimer = null;
  let attempt = 0, consecutiveAccessChanged = 0, lastActivityAt = 0, lastCloseCode = 0;
  let connectionGeneration = 0, activeHandlers = 0;
  let feedPollTimer = null, feedPollGeneration = 0;
  const pending = new Map();
  const handlerQueue = [];

  const labelTag = () => {
    const name = cleanString(activeConfig?.serverName || activeConfig?.connectionId);
    return name ? ` (${name}/${lane})` : ` (${lane})`;
  };

  const invokeSafe = (fn, label, ...args) => {
    if (typeof fn !== "function") return;
    Promise.resolve().then(() => fn(...args))
      .catch((err) => logger(`Silo realtime${labelTag()}: ${label} failed: ${err?.message || err}`));
  };

  function notifyCredentialInvalid(cfg, detail) {
    invokeSafe(onCredentialInvalid, "onCredentialInvalid", cfg, lane, detail);
    if (typeof onAuthError === "function" && onAuthError !== onCredentialInvalid) {
      invokeSafe(onAuthError, "onAuthError", cfg, lane, detail);
    }
  }

  function drainHandlerQueue() {
    while (activeHandlers < cfgOpts.maxConcurrentHandlers && handlerQueue.length > 0) {
      const task = handlerQueue.shift();
      activeHandlers += 1;
      Promise.resolve().then(() => task())
        .catch((err) => logger(`Silo realtime${labelTag()}: handler failed: ${err?.message || err}`))
        .finally(() => { activeHandlers -= 1; drainHandlerQueue(); });
    }
  }

  function enqueueTask(task) {
    if (stopped) return;
    handlerQueue.push(task);
    drainHandlerQueue();
  }

  function debounceTask(key, task) {
    if (stopped) return;
    if (pending.has(key)) clearTimeout(pending.get(key));
    pending.set(key, setTimeout(() => { pending.delete(key); enqueueTask(task); }, cfgOpts.debounceMs));
  }

  const clearTimer = (t) => { if (t) clearTimeout(t); return null; };
  const clearReconnect = () => { reconnectTimer = clearTimer(reconnectTimer); };
  const clearLifetimeTimer = () => { lifetimeTimer = clearTimer(lifetimeTimer); };
  const clearAccessGraceTimer = () => { accessGraceTimer = clearTimer(accessGraceTimer); };
  const clearWatchdog = () => { if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; } };

  const stopFeedPoll = () => { feedPollGeneration += 1; feedPollTimer = clearTimer(feedPollTimer); };

  // Silo gives realtime tickets only to scoped keys. A refused Full access key is still valid,
  // so the lane checks for changes on a timer instead of reporting a broken credential.
  function startFeedPoll() {
    stopFeedPoll();
    const generation = feedPollGeneration, pollState = {};
    const run = async () => {
      let result = null;
      try { result = await onFeedDeniedPoll(activeConfig, lane, pollState); }
      catch (error) { logger(`Silo realtime${labelTag()}: change check failed: ${error?.message || error}`); }
      if (stopped || generation !== feedPollGeneration) return;
      if (result?.authError) { credentialInvalid = true; return; }
      feedPollTimer = setTimeout(run, cfgOpts.feedDeniedPollMs);
      feedPollTimer.unref?.();
    };
    run();
  }

  function nextAccessChangedDelay() {
    consecutiveAccessChanged += 1;
    return consecutiveAccessChanged === 1
      ? cfgOpts.accessChangedBaseMs
      : Math.min(cfgOpts.accessChangedBaseMs * 2 ** (consecutiveAccessChanged - 1), cfgOpts.accessChangedMaxMs);
  }

  function startWatchdog() {
    if (watchdogTimer || cfgOpts.idleWatchdogMs <= 0) return;
    watchdogTimer = setInterval(() => {
      if (stopped || !socket) return;
      if (Date.now() - lastActivityAt > cfgOpts.idleWatchdogMs) {
        logger(`Silo realtime${labelTag()}: no activity for ${Math.round(cfgOpts.idleWatchdogMs / 1000)}s, recycling connection`);
        closeSocket();
        connect();
      }
    }, cfgOpts.watchdogCheckIntervalMs);
  }

  function flushPending() {
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
    handlerQueue.length = 0;
  }

  function closeSocket() {
    clearLifetimeTimer();
    clearAccessGraceTimer();
    subscribed = false;
    ready = false;
    if (!socket) return;
    const stale = socket;
    socket = null;
    try { stale.onopen = stale.onmessage = stale.onclose = stale.onerror = null; stale.close(); } catch { /* ignore */ }
  }

  function scheduleReconnect(customDelayMs = null) {
    if (stopped || credentialInvalid || reconnectTimer) return;
    const delay = customDelayMs !== null && Number.isFinite(Number(customDelayMs))
      ? Math.max(0, Math.trunc(Number(customDelayMs)))
      : Math.min(cfgOpts.reconnectBaseMs * 2 ** attempt++, cfgOpts.reconnectMaxMs);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
  }

  function scheduleLifetimeRollover(maxConnectionSeconds, ws) {
    clearLifetimeTimer();
    const seconds = Number(maxConnectionSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const rolloverMs = Math.max(cfgOpts.lifetimeRolloverMinMs, Math.round(seconds * 1000 - cfgOpts.lifetimeRolloverLeadMs));
    lifetimeTimer = setTimeout(() => {
      lifetimeTimer = null;
      if (stopped || socket !== ws) return;
      logger(`Silo realtime${labelTag()}: proactive lifetime rollover after ${Math.round(rolloverMs / 1000)}s`);
      attempt = 0;
      consecutiveAccessChanged = 0;
      closeSocket();
      connect();
    }, rolloverMs);
  }

  const buildMintArgs = (cfg) => (channel === "sessions"
    ? { baseUrl: cleanString(cfg.baseUrl), apiKey: cleanString(cfg.monitoringApiKey), includeProfileHeader: false }
    : { baseUrl: cleanString(cfg.baseUrl), apiKey: cleanString(cfg.apiKey || cfg.profileApiKey), profileId: cleanString(cfg.profileId), includeProfileHeader: true });

  async function connect() {
    if (stopped || credentialInvalid || feedDenied || socket || connecting) return;
    const generation = ++connectionGeneration;
    connecting = true;
    clearReconnect();

    const failConnect = (message) => {
      connecting = false;
      if (message) logger(`Silo realtime${labelTag()}: ${message}`);
      scheduleReconnect();
    };

    let cfg;
    try { cfg = typeof getConfig === "function" ? await getConfig() : null; }
    catch (error) {
      if (generation === connectionGeneration && !stopped) failConnect(`failed to load config: ${error?.message || error}`);
      return;
    }
    if (generation !== connectionGeneration || stopped) return;

    activeConfig = cfg || activeConfig;
    const eligible = channel === "sessions" ? hasMonitoringLaneCredentials(cfg) : hasProfileLaneCredentials(cfg);
    if (!eligible) return failConnect("");

    let wsUrl;
    try {
      assertSafeOutboundUrl(cfg.baseUrl, { label: "Silo server URL" });
      wsUrl = buildSiloWebSocketUrl(cfg.baseUrl, [channel]);
    } catch (error) { return failConnect(`invalid Silo URL: ${error?.message || error}`); }

    let ticketResult;
    try {
      if (typeof mintTicket !== "function") throw new Error("mintTicket callback is required");
      ticketResult = await mintTicket(buildMintArgs(cfg));
    } catch (error) {
      if (generation !== connectionGeneration || stopped) return;
      if (Number(error?.status) === 403 && typeof onFeedDeniedPoll === "function") {
        connecting = false;
        feedDenied = true;
        logger(`Silo realtime${labelTag()}: this key may not open the live feed; checking for changes every ${Math.round(cfgOpts.feedDeniedPollMs / 1000)}s instead`);
        startFeedPoll();
        return;
      }
      if (isCredentialAuthError(error)) {
        connecting = false;
        credentialInvalid = true;
        logger(`Silo realtime${labelTag()}: ticket rejected (${error?.status || error?.code || "auth"}); stopping reconnects`);
        notifyCredentialInvalid(cfg, error);
        return;
      }
      return failConnect(`failed to mint WS ticket: ${error?.message || error}`);
    }
    if (generation !== connectionGeneration || stopped) return;
    const ticket = cleanString(ticketResult?.ticket);
    if (!ticket) return failConnect("ticket endpoint returned no ticket; scheduling reconnect");

    const protocols = [cleanString(ticketResult?.protocol) || SILO_WS_PROTOCOL, `silo.ticket.${ticket}`];
    const maxConnectionSeconds = Number(ticketResult?.maxConnectionSeconds ?? ticketResult?.max_connection_seconds ?? 0);

    let ws;
    try { ws = await socketFactory(wsUrl, protocols); }
    catch (error) {
      if (generation === connectionGeneration && !stopped) failConnect(`failed to open socket: ${error?.message || error}`);
      return;
    }
    if (generation !== connectionGeneration || stopped) { ws.close(); return; }
    connecting = false;

    socket = ws;
    subscribed = ready = false;
    let openedAt = 0, subscribeSeq = 0, pendingAccessReconnect = false, accessNotified = false;

    function handleFrame(raw) {
      lastActivityAt = Date.now();
      let msg;
      try { msg = JSON.parse(decodeFrame(raw)); } catch { return; }
      if (!msg || typeof msg !== "object") return;

      const type = cleanString(msg.type);
      if (type === "hello") {
        if (cleanString(msg.required_action) === "subscribe") {
          subscribeSeq += 1;
          try {
            ws.send(JSON.stringify({ type: "subscribe", request_id: `plekt-sub-${subscribeSeq}`, channels: [channel] }));
          } catch (error) {
            logger(`Silo realtime${labelTag()}: failed to send subscribe frame: ${error?.message || error}`);
          }
        }
        return;
      }

      if (type === "subscribed") {
        const rejection = findRejectedChannel(msg, channel);
        if (rejection) {
          logger(`Silo realtime${labelTag()}: channel "${channel}" rejected (${rejection.reason})`);
          invokeSafe(onChannelRejected, "onChannelRejected", activeConfig, lane, rejection);
          if (isTerminalRejection(rejection)) {
            credentialInvalid = true;
            closeSocket();
            notifyCredentialInvalid(activeConfig, { channel, lane, reason: rejection.reason, code: rejection.code, rejection });
          }
          return;
        }
        subscribed = true;
        return;
      }

      if (type === "snapshot") {
        const frameChannel = cleanString(msg.channel);
        if (frameChannel && frameChannel !== channel) return;
        subscribed = ready = true;
        const snapshotConfig = activeConfig;
        invokeSafe(onConnected, "onConnected", snapshotConfig, lane, msg);
        if (typeof onReconnectCatchup === "function") enqueueTask(() => onReconnectCatchup(snapshotConfig, lane, msg));
        return;
      }

      if (type === "access_changed") {
        pendingAccessReconnect = true;
        if (!accessNotified) { accessNotified = true; invokeSafe(onAccessChanged, "onAccessChanged", activeConfig, lane, msg); }
        clearAccessGraceTimer();
        accessGraceTimer = setTimeout(() => {
          accessGraceTimer = null;
          if (stopped || socket !== ws) return;
          const delay = nextAccessChangedDelay();
          attempt = 0;
          closeSocket();
          scheduleReconnect(delay);
        }, cfgOpts.accessReconnectGraceMs);
        return;
      }

      if (type !== "event") return;
      const frameChannel = cleanString(msg.channel);
      if (frameChannel && frameChannel !== channel) return;

      const eventName = cleanString(msg.event);
      const eventConfig = activeConfig;
      if (channel === "sessions") {
        if (SESSION_HISTORY_EVENTS.has(eventName) && typeof onSessionEvent === "function") {
          const sessionId = cleanString(msg?.data?.session_id || msg?.data?.sessionId);
          debounceTask(eventName === "sessions.replaced" ? "session:replaced" : `session:${sessionId || "all"}`, () => onSessionEvent(eventConfig, msg));
        } else if (SESSION_LIFECYCLE_EVENTS.has(eventName)) {
          invokeSafe(onSessionLifecycle, "onSessionLifecycle", eventConfig, msg);
        }
        return;
      }

      if (channel === "user_state" && eventName === "user_state.changed") {
        const eventProfileId = cleanString(msg?.data?.profile_id ?? msg?.data?.profileId);
        const expectedProfileId = cleanString(eventConfig?.profileId);
        if (!expectedProfileId || !eventProfileId || eventProfileId !== expectedProfileId) {
          logger(`Silo realtime${labelTag()}: ignoring user_state.changed for mismatched profile (${eventProfileId || "missing"} !== ${expectedProfileId || "unset"})`);
          return;
        }
        if (typeof onUserStateEvent === "function") {
          const itemKey = cleanString(msg?.data?.content_id || msg?.data?.item_id || msg?.data?.series_id) || eventProfileId;
          debounceTask(`user_state:${itemKey}`, () => onUserStateEvent(eventConfig, msg));
        }
      }
    }

    ws.onopen = () => {
      if (socket !== ws) return;
      openedAt = lastActivityAt = Date.now();
      scheduleLifetimeRollover(maxConnectionSeconds, ws);
      logger(`Silo realtime${labelTag()}: connected`);
    };
    ws.onmessage = (event) => { if (socket === ws) handleFrame(event?.data); };
    ws.onerror = (event) => { if (socket === ws) logger(`Silo realtime${labelTag()}: socket error: ${event?.error?.message || event?.message || "unknown"}`); };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      clearLifetimeTimer();
      clearAccessGraceTimer();
      const code = Number.isFinite(Number(event?.code)) ? Number(event.code) : 0;
      const reason = cleanString(event?.reason);
      lastCloseCode = code;
      if (openedAt && Date.now() - openedAt >= cfgOpts.stableConnectionMs) { attempt = 0; consecutiveAccessChanged = 0; }
      socket = null;
      subscribed = ready = false;

      invokeSafe(onDisconnect, "onDisconnect", activeConfig, lane, { code, reason });
      if (stopped) return;

      if (code === CLOSE_CREDENTIAL_INVALID) {
        credentialInvalid = true;
        logger(`Silo realtime${labelTag()}: closed with 4002 (credential_invalid); stopping reconnects`);
        notifyCredentialInvalid(activeConfig, { code, reason });
        return;
      }
      if (code === CLOSE_ACCESS_CHANGED || pendingAccessReconnect) {
        if (!accessNotified) { accessNotified = true; invokeSafe(onAccessChanged, "onAccessChanged", activeConfig, lane, { code: code || CLOSE_ACCESS_CHANGED, reason }); }
        const delay = nextAccessChangedDelay();
        attempt = 0;
        logger(`Silo realtime${labelTag()}: access changed (code ${code || CLOSE_ACCESS_CHANGED}), reconnecting in ${delay}ms`);
        scheduleReconnect(delay);
        return;
      }
      if (code === CLOSE_LIFETIME_ENDED) {
        attempt = consecutiveAccessChanged = 0;
        const delay = jitterDelay(cfgOpts.lifetimeRolloverDelayMs);
        logger(`Silo realtime${labelTag()}: lifetime ended (4003), reconnecting in ${delay}ms`);
        scheduleReconnect(delay);
        return;
      }
      const detail = code === CLOSE_AUTHORITY_UNAVAILABLE ? "authority_unavailable (4004)" : `code ${code || "unknown"}`;
      logger(`Silo realtime${labelTag()}: socket closed (${detail}), scheduling reconnect`);
      scheduleReconnect();
    };
  }

  const resetAttemptState = () => {
    credentialInvalid = false;
    feedDenied = false;
    stopFeedPoll();
    attempt = 0;
    consecutiveAccessChanged = 0;
    lastActivityAt = Date.now();
  };

  return {
    lane,
    channel,
    isConnected: () => !stopped && socket?.readyState === OUTBOUND_SOCKET_OPEN,
    isReady: () => !stopped && socket?.readyState === OUTBOUND_SOCKET_OPEN && ready,
    getStatus() {
      const connected = !stopped && socket?.readyState === OUTBOUND_SOCKET_OPEN;
      return {
        lane, channel, connected, subscribed: connected && subscribed, ready: connected && ready,
        stopped, credentialInvalid, feedDenied, lastCloseCode, attempt, lastActivityAt,
        connectionId: cleanString(activeConfig?.connectionId), serverId: cleanString(activeConfig?.serverId),
        profileId: cleanString(activeConfig?.profileId), baseUrl: cleanString(activeConfig?.baseUrl),
      };
    },
    start() {
      if (!stopped) return;
      stopped = false;
      resetAttemptState();
      startWatchdog();
      connect();
    },
    stop() {
      stopped = true;
      connectionGeneration += 1;
      connecting = false;
      clearReconnect();
      clearWatchdog();
      stopFeedPoll();
      flushPending();
      const wasActive = Boolean(socket);
      closeSocket();
      if (wasActive && activeConfig) invokeSafe(onDisconnect, "onDisconnect", activeConfig, lane, { code: 1000, reason: "stopped" });
    },
    restart() {
      if (stopped) { this.start(); return; }
      clearReconnect();
      resetAttemptState();
      connectionGeneration += 1;
      connecting = false;
      closeSocket();
      connect();
    },
  };
}

function poolConnectionKey(cfg = {}) {
  const direct = cleanString(cfg.key || cfg.connectionId);
  if (direct) return direct;
  const server = cleanString(cfg.serverId || cfg.baseUrl).replace(/\/+$/, "");
  const profile = cleanString(cfg.profileId);
  return server && profile ? `${server}:${profile}` : server;
}

function laneSignature(cfg = {}, lane = "profile") {
  const baseUrl = cleanString(cfg.baseUrl).replace(/\/+$/, "");
  const disabled = cfg.disabled ? "1" : "0";
  return lane === "monitoring"
    ? [baseUrl, cleanString(cfg.monitoringApiKey), cfg.hasMonitoringKey === false ? "0" : "1", disabled].join("|")
    : [baseUrl, cleanString(cfg.apiKey || cfg.profileApiKey), cleanString(cfg.profileId), disabled].join("|");
}

export function createSiloRealtimeListenerPool({
  getSiloConfigs, mintTicket, onSessionEvent, onSessionLifecycle, onUserStateEvent,
  onReconnectCatchup, onCredentialInvalid, onAccessChanged, onChannelRejected, onConnected,
  onDisconnect, onFeedDeniedPoll, runInContext = (_cfg, fn) => fn(), logger = console.log, socketFactory, listenerOptions = {},
} = {}) {
  const entries = new Map();
  let stopped = true;
  let syncing = null;

  const wrapCallback = (entryKey, fn) => (typeof fn === "function"
    ? (cfg, ...rest) => {
        const current = entries.get(entryKey)?.config || cfg || null;
        return runInContext(current, () => fn(current, ...rest));
      }
    : undefined);

  const callbacks = {
    onSessionEvent, onSessionLifecycle, onUserStateEvent, onReconnectCatchup,
    onCredentialInvalid, onAccessChanged, onChannelRejected, onConnected, onDisconnect,
    onFeedDeniedPoll,
  };

  function makeLaneListener(connKey, lane, channel) {
    const entryKey = `${connKey}:${lane}`;
    const wrapped = Object.fromEntries(
      Object.entries(callbacks).map(([k, fn]) => [k, wrapCallback(entryKey, fn)]),
    );
    return createSiloRealtimeLaneListener({
      ...listenerOptions, ...wrapped, lane, channel, mintTicket, logger,
      ...(socketFactory ? { socketFactory } : {}),
      getConfig: async () => {
        try {
          const fresh = await getSiloConfigs();
          const match = (Array.isArray(fresh) ? fresh : []).find((item) => poolConnectionKey(item) === connKey);
          if (match) {
            const existing = entries.get(entryKey);
            if (existing) { existing.config = match; existing.signature = laneSignature(match, lane); }
            return match;
          }
        } catch { /* fall back to last known config */ }
        return entries.get(entryKey)?.config || null;
      },
    });
  }

  async function syncConnections({ forceRestart = false } = {}) {
    if (stopped) return;
    if (syncing) return syncing;
    syncing = (async () => {
      let configs = [];
      try { configs = (await getSiloConfigs()) || []; } catch (error) {
        logger(`Silo realtime pool: failed to load Silo connections: ${error?.message || error}`);
        return;
      }
      if (stopped) return;

      const desired = new Map();
      for (const cfg of Array.isArray(configs) ? configs : []) {
        if (!cfg || cfg.disabled || !cleanString(cfg.baseUrl)) continue;
        const connKey = poolConnectionKey(cfg);
        if (!connKey) continue;
        if (hasMonitoringLaneCredentials(cfg)) {
          desired.set(`${connKey}:monitoring`, { connKey, lane: "monitoring", channel: "sessions", config: cfg, signature: laneSignature(cfg, "monitoring") });
        }
        if (hasProfileLaneCredentials(cfg)) {
          desired.set(`${connKey}:profile`, { connKey, lane: "profile", channel: "user_state", config: cfg, signature: laneSignature(cfg, "profile") });
        }
      }

      for (const [entryKey, existing] of [...entries.entries()]) {
        if (desired.has(entryKey)) continue;
        existing.listener.stop();
        entries.delete(entryKey);
      }

      for (const [entryKey, target] of desired.entries()) {
        const existing = entries.get(entryKey);
        if (!existing) {
          const listener = makeLaneListener(target.connKey, target.lane, target.channel);
          entries.set(entryKey, { ...target, listener });
          listener.start();
          continue;
        }
        const changed = existing.signature !== target.signature;
        existing.config = target.config;
        existing.signature = target.signature;
        if (changed || forceRestart) existing.listener.restart();
      }
    })();
    try { await syncing; } finally { syncing = null; }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      syncConnections().catch((err) => logger(`Silo realtime pool start failed: ${err?.message || err}`));
    },
    stop() {
      stopped = true;
      for (const entry of entries.values()) entry.listener.stop();
      entries.clear();
    },
    restart({ forceRestart = false } = {}) {
      if (stopped) { this.start(); return; }
      syncConnections({ forceRestart }).catch((err) => logger(`Silo realtime pool restart failed: ${err?.message || err}`));
    },
    syncConnections,
    isConnected(connectionId = "", laneFilter = "") {
      const needle = cleanString(connectionId);
      const wantLane = cleanString(laneFilter);
      for (const entry of entries.values()) {
        if (wantLane && entry.lane !== wantLane) continue;
        if ((!needle || entry.connKey === needle || cleanString(entry.config?.connectionId) === needle) && entry.listener.isConnected()) return true;
      }
      return false;
    },
    getStatus() {
      const lanes = [...entries.entries()].map(([key, entry]) => ({ key, connectionKey: entry.connKey, ...entry.listener.getStatus() }));
      const byConn = new Map();
      for (const item of lanes) {
        const row = byConn.get(item.connectionKey) || {
          key: item.connectionKey, connectionId: item.connectionId, serverId: item.serverId,
          profileId: item.profileId, baseUrl: item.baseUrl, connected: false, ready: false,
          monitoring: null, profile: null,
        };
        row.connected ||= item.connected;
        row.ready ||= item.ready;
        row[item.lane === "monitoring" ? "monitoring" : "profile"] = item;
        byConn.set(item.connectionKey, row);
      }
      return {
        running: !stopped, total: lanes.length,
        connectedCount: lanes.filter((l) => l.connected).length,
        readyCount: lanes.filter((l) => l.ready).length,
        lanes, connections: [...byConn.values()],
      };
    },
  };
}
