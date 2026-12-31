import { getActiveUserName } from "./userContext.js";
import { forgetWithUserFolder } from "./userFolders.js";

// Guided webhook delivery test. The person starts a test in Settings, marks one
// item played in their media app, and Plekt shows whether the mark arrived.
//
// While a test is waiting, the first played-flag event from the tested source that
// is not an echo of Plekt's own writes is captured and swallowed: it writes no watch history, queues no Manual Watch
// review and is never sent to another app or tracker. The captured item is then
// held (the scheduled library scan skips it, and a duplicate mark-played or the
// echo of the unmark is swallowed) until the person unmarks it or leaves it
// marked. State is in memory, per signed-in user, because it only has to live for
// a few minutes inside the one API process.

export const WEBHOOK_TEST_SOURCES = Object.freeze(["emby", "jellyfin"]);
export const WEBHOOK_TEST_WINDOW_MS = 5 * 60 * 1000;
export const WEBHOOK_TEST_HOLD_MS = 10 * 60 * 1000;
export const WEBHOOK_TEST_ECHO_MS = 60 * 1000;

const sessions = new Map();
forgetWithUserFolder(sessions);

function tenantKey() {
  return String(getActiveUserName?.() || "admin");
}

function liveSession(now = Date.now()) {
  const session = sessions.get(tenantKey());
  if (!session) return null;
  if (session.status === "waiting" && now > session.expiresAt) session.status = "timeout";
  if (session.status === "passed" && now > session.holdUntil) {
    sessions.delete(tenantKey());
    return null;
  }
  return session;
}

// Jellyfin renders the same item id with or without dashes depending on the sender (the
// library API and scan use the 32 character form), so compare ids in one form.
function sameItemId(a, b) {
  const plain = (value) => String(value || "").replace(/-/g, "").toLowerCase();
  return Boolean(plain(a)) && plain(a) === plain(b);
}

function isMarkPlayedEvent(media = {}) {
  return Boolean(media.playedFlagOnly) && media.phase === "completed";
}

function publicView(session) {
  if (!session) return { status: "idle" };
  return {
    status: session.status,
    source: session.source,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    capture: session.capture,
    unmarkedAt: session.unmarkedAt || null,
    seen: Object.values(session.seen).sort((a, b) => b.lastAt - a.lastAt),
    rejectedCount: session.rejectedCount,
    embyCheck: session.embyCheck || null,
    connectionId: session.connectionId || session.capture?.connectionId || "",
    serverId: session.serverId || session.capture?.serverId || "",
  };
}

export function startWebhookTest(source, now = Date.now(), options = {}) {
  if (!WEBHOOK_TEST_SOURCES.includes(source)) {
    const error = new Error(`Webhook test is not available for ${source || "this source"}`);
    error.status = 400;
    throw error;
  }
  const existing = liveSession(now);
  if (existing?.status === "passed" && !existing.unmarkedAt) {
    const error = new Error("A passed test still has its item marked. Unmark it or leave it marked before starting another test.");
    error.status = 409;
    throw error;
  }
  const session = {
    source,
    status: "waiting",
    startedAt: now,
    expiresAt: now + WEBHOOK_TEST_WINDOW_MS,
    holdUntil: 0,
    seen: {},
    rejectedCount: 0,
    capture: null,
    unmarkedAt: null,
    embyCheck: null,
    connectionId: String(options.connectionId || "").trim(),
    serverId: String(options.serverId || "").trim(),
  };
  sessions.set(tenantKey(), session);
  return publicView(session);
}

export function getWebhookTestSession(now = Date.now()) {
  return liveSession(now);
}

export function getWebhookTestStatus(now = Date.now()) {
  return publicView(liveSession(now));
}

// Holds the provider's own answer to "was anything marked played since the test started"
// (stored as `embyCheck` in the public view for both Emby and Jellyfin).
export function setWebhookTestEmbyCheck(check) {
  const session = sessions.get(tenantKey());
  if (session) session.embyCheck = check;
}

export function cancelWebhookTest() {
  sessions.delete(tenantKey());
  return { status: "idle" };
}

export function markWebhookTestUnmarked(now = Date.now()) {
  const session = sessions.get(tenantKey());
  if (!session || session.status !== "passed") return null;
  session.unmarkedAt = now;
  // Keep swallowing for a short while so Emby's echo of the unmark is dropped too.
  session.holdUntil = now + WEBHOOK_TEST_ECHO_MS;
  return publicView(session);
}

// Records what arrived while a test waits, so a failed test can say what Plekt
// did and did not see. Never changes how the event is processed.
export function observeWebhookForTest(media = {}, now = Date.now()) {
  const session = liveSession(now);
  if (!session || session.status !== "waiting" || media.source !== session.source) return;
  const key = String(media.event || media.phase || "unknown");
  const entry = session.seen[key] || { event: key, count: 0, lastAt: 0, markPlayed: false, markCount: 0 };
  entry.count += 1;
  entry.lastAt = now;
  if (isMarkPlayedEvent(media)) entry.markCount += 1;
  entry.markPlayed = entry.markCount > 0;
  session.seen[key] = entry;
}

// Plekt's own writes echo back as webhooks (Up Next rail refresh, outbound marks). The echo
// guards call this so those events do not count as something the person's app sent.
export function discountEchoForWebhookTest(media = {}, now = Date.now()) {
  const session = liveSession(now);
  if (!session || session.status !== "waiting" || media.source !== session.source) return;
  const key = String(media.event || media.phase || "unknown");
  const entry = session.seen[key];
  if (!entry) return;
  entry.count -= 1;
  if (isMarkPlayedEvent(media)) entry.markCount = Math.max(0, entry.markCount - 1);
  entry.markPlayed = entry.markCount > 0;
  if (entry.count <= 0) delete session.seen[key];
}

export function noteRejectedWebhookForTest(now = Date.now()) {
  const session = liveSession(now);
  if (session?.status === "waiting") session.rejectedCount += 1;
}

// Capture point. handleWebhook calls this only after every Plekt-echo guard (native
// Up Next rail refresh, outbound mark and progress echoes) has had its say, so Plekt's
// own writes to Emby never count as the person's mark. Returns true when the event was
// taken as the test mark and the caller must answer the request and do nothing else.
// via: "feed" when the mark arrived through the plugin event feed (pluginEventFeed.js)
// rather than a webhook; the panel then says so instead of claiming the webhook works.
export function captureWebhookTestMark(media = {}, now = Date.now(), { via = "webhook" } = {}) {
  const session = liveSession(now);
  if (!session || media.source !== session.source || session.status !== "waiting" || !isMarkPlayedEvent(media)) return false;
  session.status = "passed";
  session.holdUntil = now + WEBHOOK_TEST_HOLD_MS;
  session.capture = {
    itemId: String(media.itemId || ""),
    title: media.title || "",
    type: media.type || "",
    season: media.season ?? null,
    episode: media.episode ?? null,
    event: media.event || "",
    posterUrl: String(media.posterUrl || ""),
    via: via === "feed" ? "feed" : "webhook",
    capturedAt: now,
    connectionId: String(media.connectionId || media.sourceConnectionId || session.connectionId || ""),
    serverId: String(media.serverId || media.sourceServerId || session.serverId || ""),
  };
  if (session.capture.connectionId) session.connectionId = session.capture.connectionId;
  if (session.capture.serverId) session.serverId = session.capture.serverId;
  return true;
}

// Picks the media-server credentials for the connection this test is about.
// config[source] is only the first/primary connection, so a mark on a second
// Jellyfin or Emby server must be resolved by connectionId or serverId.
export function resolveWebhookTestProviderConfig(config = {}, session = liveSession()) {
  const source = session?.source;
  if (!source) return null;
  const connectionId = String(session.connectionId || session.capture?.connectionId || "").trim();
  const serverId = String(session.serverId || session.capture?.serverId || "").trim();
  const connections = config?.connections && typeof config.connections === "object" ? config.connections : {};
  const matches = Object.entries(connections)
    .map(([id, entry]) => ({ id, ...(entry || {}) }))
    .filter((entry) => String(entry.provider || "").toLowerCase() === source && !entry.disabled);
  const chosen = (connectionId && (connections[connectionId] || matches.find((entry) => String(entry.connectionId || entry.id) === connectionId)))
    || (serverId && matches.find((entry) => String(entry.serverId || "") === serverId))
    || null;
  if (chosen) {
    return {
      ...(config[source] || {}),
      ...chosen,
      connectionId: chosen.connectionId || chosen.id || connectionId,
      serverId: chosen.serverId || serverId,
      baseUrl: chosen.baseUrl || config[source]?.baseUrl,
      apiKey: chosen.apiKey || chosen.credential || chosen.token || config[source]?.apiKey,
      userId: chosen.userId || chosen.remoteUserId || config[source]?.userId,
    };
  }
  return config[source] || null;
}

export function listWebhookTestProviderConfigs(config = {}, session = liveSession()) {
  const resolved = resolveWebhookTestProviderConfig(config, session);
  const source = session?.source;
  const connectionId = String(session?.connectionId || session?.capture?.connectionId || "").trim();
  const serverId = String(session?.serverId || session?.capture?.serverId || "").trim();
  if (connectionId || serverId) return resolved ? [resolved] : [];
  const connections = config?.connections && typeof config.connections === "object" ? config.connections : {};
  const listed = Object.entries(connections)
    .map(([id, entry]) => ({ id, ...(entry || {}) }))
    .filter((entry) => String(entry.provider || "").toLowerCase() === source && !entry.disabled)
    .map((entry) => resolveWebhookTestProviderConfig(config, { ...session, connectionId: entry.connectionId || entry.id, serverId: entry.serverId }));
  if (listed.length) return listed.filter(Boolean);
  return resolved ? [resolved] : [];
}

// Hold point, early in handleWebhook: after a pass, a duplicate mark-played or an
// unplayed event for the captured item (the echo of the unmark) is swallowed. Nothing
// else is, so this cannot hide events for any other item.
export function isHeldWebhookTestEvent(media = {}, now = Date.now()) {
  const session = liveSession(now);
  return Boolean(session?.status === "passed"
    && media.source === session.source
    && sameItemId(media.itemId, session.capture?.itemId)
    && (isMarkPlayedEvent(media) || media.phase === "unplayed"));
}

// The scheduled library scan asks this before importing a played item, so the
// test item is not recorded as a normal manual mark while the person decides.
export function isWebhookTestHeldItem(source, itemId, now = Date.now()) {
  const session = liveSession(now);
  return Boolean(session?.status === "passed"
    && session.source === source
    && sameItemId(itemId, session.capture?.itemId));
}

export function resetWebhookTestForTests() {
  sessions.clear();
}
