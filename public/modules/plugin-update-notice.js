// Plekt Emby/Jellyfin plugin update notice and per-server plugin status.
//
// GET /api/plugin-updates lists plugin-connected servers whose plugin is older
// than the newest GitHub release, plus the plugin status of each connection
// (serverPlugins). The sidebar shows a notice above the sync status that opens
// Media Servers. On that page each Emby/Jellyfin card shows its own plugin
// status, update notice, and Recheck button (server-plugin-webhook.js reads
// them from here). Opening Media Servers refreshes plugin status. Dismissing
// the sidebar notice hides those versions until a newer release exists.
// eventFeeds (per connection plugin event feed state, server/src/utils/pluginEventFeed.js)
// decide how a server's updates actually arrive when no webhook reaches this Plekt:
// feedDeliveryStatus() turns one entry into the card label and Plugin & webhook hint.
// The sidebar uses the API's update entries, which compare confirmed versions.
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";

const POLL_MS = 60 * 60 * 1000;
export const PLUGIN_UPDATE_GUIDE_URL = "https://plekt.net/docs/update-emby-jellyfin-plugin/";
let pollTimer = null;
let updates = [];
let serverPlugins = {};
let serverPluginsSession;
let eventFeeds = {};
// Recheck results per connection, kept after the notice clears so the outcome stays visible.
const recheckMessages = new Map();
const listeners = new Set();

function pluginSessionKey() {
  return JSON.stringify([state.token, state.currentUser?.activeUser, state.currentUser?.username]);
}

function byId(id) {
  return typeof document === "undefined" || typeof document.getElementById !== "function" ? null : document.getElementById(id);
}

function providerLabel(provider) {
  return provider === "emby" ? "Emby" : "Jellyfin";
}

const ASK_OWNER_INSTALL = "Ask the server owner to install or update the Plekt plugin for instant updates.";
const ASK_OWNER_UPDATE = "Ask the server owner to update the Plekt plugin for instant updates.";

// How one Emby/Jellyfin connection's updates arrive, from its plugin event feed entry.
// null when the feed does not decide it (no entry, or webhooks reach this Plekt):
// the existing plugin/webhook label applies then. tone: ready, warning or muted.
// A server the connection's own user administers keeps the owner's setup guide
// instead of "ask the server owner".
export function feedDeliveryStatus(feed) {
  const state = String(feed?.state || "");
  if (!state || state === "webhook") return null;
  // Saved before the feed has answered since this Plekt start (decision 14).
  if (state === "checking") return { label: "Checking plugin...", tone: "muted", hint: "" };
  const admin = feed.serverAdmin === true;
  if (state === "connected") return { label: "Plugin - Connected", tone: "ready", hint: "" };
  if (state === "disabled") {
    return { label: "Plugin feed turned off by owner", tone: "muted", hint: "Plekt checks this server for playback regularly instead." };
  }
  if (state === "unavailable" && feed.pluginInstalled === true) {
    return admin
      ? { label: "Plugin installed - update needed", tone: "warning", hint: "Update the Plekt plugin on this server for instant updates." }
      : { label: "Plugin installed by owner - update needed", tone: "warning", hint: ASK_OWNER_UPDATE };
  }
  if (state === "unavailable") return { label: "Polling", tone: "muted", hint: admin ? "" : ASK_OWNER_INSTALL };
  const reason = String(feed.reason || "").trim();
  return {
    label: "Polling",
    tone: "muted",
    hint: `The plugin feed could not be read${reason ? ` (${reason})` : ""}, so Plekt checks this server regularly.`,
  };
}

export function serverDeliveryStatus(connectionId) {
  if (serverPluginsSession !== pluginSessionKey() || !Object.hasOwn(eventFeeds, connectionId)) return null;
  return feedDeliveryStatus(eventFeeds[connectionId]);
}

export function serverPluginLabel(connectionId) {
  const delivery = serverDeliveryStatus(connectionId);
  if (delivery) return delivery.label;
  const plugin = serverPluginsSession === pluginSessionKey() && Object.hasOwn(serverPlugins, connectionId)
    ? serverPlugins[connectionId]
    : null;
  if (plugin?.version) return `Plugin v${plugin.version}`;
  if (plugin?.method === "plugin") return plugin.active ? "Plugin connected" : "Plugin configured";
  if (plugin?.method === "webhook") return plugin.active ? "Webhook connected" : "Webhook configured";
  return plugin?.active ? "Webhook activity detected" : "Plugin not confirmed";
}

// The update notice that belongs to one server card. The server names the
// owning connection; an update without one applies only when the card is the
// only server of its provider.
export function pluginUpdateForServer(provider, connectionId, { singleForProvider = false } = {}) {
  const forProvider = updates.filter((item) => item.provider === provider);
  return forProvider.find((item) => item.connectionId && item.connectionId === connectionId)
    || forProvider.find((item) => !item.connectionId && item.serverId && item.serverId === connectionId)
    || (singleForProvider ? forProvider.find((item) => !item.connectionId) : null)
    || null;
}

export function pluginRecheckMessage(connectionId) {
  return recheckMessages.get(connectionId) || null;
}

// Mounted server cards re-render their plugin section whenever status changes.
export function onPluginStatusChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setServerPlugins(plugins, session, feeds = undefined) {
  serverPlugins = plugins && typeof plugins === "object" ? plugins : {};
  if (feeds !== undefined || !plugins) eventFeeds = feeds && typeof feeds === "object" ? feeds : {};
  serverPluginsSession = session;
}

function renderServerPluginLabels() {
  byId("mediaServersList")?.querySelectorAll("[data-media-server-plugin]").forEach((element) => {
    element.textContent = serverPluginLabel(element.dataset.mediaServerPlugin);
  });
}

function notice(update) {
  return update.installedVersion
    ? `You have ${update.installedVersion}; version ${update.latestVersion} is available.`
    : `Version ${update.latestVersion} is available.`;
}

export function pluginUpdateNoticeText(update) {
  return `${update.title}. ${notice(update)}`;
}

// Recheck for one server card: asks that server which plugin version it has loaded.
export async function recheckServerPlugin(provider, connectionId, { singleForProvider = false } = {}) {
  const session = pluginSessionKey();
  const label = providerLabel(provider);
  const scoped = connectionId && !String(connectionId).startsWith("legacy:") ? connectionId : "";
  let body = {};
  try {
    const response = await fetch("/api/plugin-updates/recheck", {
      method: "POST",
      headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
      body: JSON.stringify(scoped ? { provider, connectionId: scoped } : { provider }),
    });
    body = await response.json().catch(() => ({}));
    if (!response.ok && !body.error) body.error = `Recheck failed (HTTP ${response.status}).`;
  } catch {
    body = { error: `Could not reach Plekt to recheck the ${label} plugin.` };
  }
  if (session !== pluginSessionKey()) return null;
  if (Array.isArray(body.updates)) updates = body.updates;
  if (body.serverPlugins) setServerPlugins(body.serverPlugins, session);
  const stillBehind = Boolean(pluginUpdateForServer(provider, connectionId, { singleForProvider }));
  const message = body.error
    ? { error: true, text: body.error }
    : body.forbidden
      ? { error: true, text: `${label} requires a server administrator to check the installed plugin version.` }
      : { text: stillBehind
        ? `${label} reports plugin ${body.installedVersion}. Restart ${label} Server after replacing the plugin, then recheck.`
        : `${label} plugin ${body.installedVersion} is up to date.` };
  recheckMessages.set(connectionId, message);
  render();
  return message;
}

// One pending update reads "Emby Plugin Update Available" (or Jellyfin); more read
// "Emby / Jellyfin Plugin Updates Available". Either opens Media Servers.
function renderSidebar() {
  const container = byId("sidebarPluginUpdate");
  const link = byId("sidebarPluginUpdateLink");
  if (!container || !link) return;
  const pending = updates.filter((item) => !item.dismissed);
  container.classList.toggle("hidden", !pending.length);
  if (!pending.length) return;
  link.textContent = pending.length === 1 ? pending[0].title : "Emby / Jellyfin Plugin Updates Available";
  link.href = "/settings/media-servers";
  link.removeAttribute("target");
  link.title = pending.map((update) => `${update.title}: ${notice(update)}`).join(" ");
  container.dataset.pending = JSON.stringify(pending.map(({ provider, latestVersion }) => ({ provider, version: latestVersion })));
}

function render() {
  if (typeof document === "undefined") return;
  renderSidebar();
  renderServerPluginLabels();
  for (const listener of listeners) {
    try { listener(); } catch { /* a card that failed to refresh keeps its last state */ }
  }
}

export async function loadPluginUpdates({ refresh = false } = {}) {
  const session = pluginSessionKey();
  if (!state.token) {
    updates = [];
    setServerPlugins(null, session);
    render();
    return updates;
  }
  try {
    const response = await fetch(refresh ? "/api/plugin-updates?refresh=1" : "/api/plugin-updates", { headers: buildAuthHeaders(state.token), cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (session !== pluginSessionKey()) return updates;
    updates = response.ok && Array.isArray(body.updates) ? body.updates : [];
    setServerPlugins(response.ok ? body.serverPlugins : null, session, response.ok ? body.eventFeeds : null);
  } catch {
    if (session !== pluginSessionKey()) return updates;
    updates = [];
  }
  render();
  return updates;
}

async function dismissSidebarNotice() {
  const container = byId("sidebarPluginUpdate");
  let pending = [];
  try {
    pending = JSON.parse(container?.dataset.pending || "[]");
  } catch {
    pending = [];
  }
  if (!pending.length) return;
  const providers = new Set(pending.map((item) => item.provider));
  updates = updates.map((item) => (providers.has(item.provider) ? { ...item, dismissed: true } : item));
  render();
  await Promise.all(pending.map((item) => fetch("/api/plugin-updates/dismiss", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify(item),
  }).catch(() => null)));
}

// Re-check whenever Media Servers becomes visible.
let mediaServersObserver = null;
let mediaServersVisible = false;

function watchMediaServers() {
  const row = byId("mediaServersSection");
  const pane = row?.closest(".settings-pane");
  if (!row || mediaServersObserver || typeof MutationObserver === "undefined") return;
  const check = () => {
    const visible = row.getClientRects().length > 0;
    if (visible && !mediaServersVisible && state.token) loadPluginUpdates({ refresh: true });
    mediaServersVisible = visible;
  };
  mediaServersObserver = new MutationObserver(check);
  for (const target of [row, pane, byId("settings-view")].filter(Boolean)) {
    mediaServersObserver.observe(target, { attributes: true, attributeFilter: ["class", "hidden", "style"] });
  }
  check();
}

let dismissBound = false;

export function startPluginUpdateNotice() {
  if (!dismissBound) {
    byId("sidebarPluginUpdateDismiss")?.addEventListener("click", () => { dismissSidebarNotice(); });
    dismissBound = true;
  }
  loadPluginUpdates();
  watchMediaServers();
  if (pollTimer) return;
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden" || !state.token) return;
    loadPluginUpdates();
  }, POLL_MS);
}

export function stopPluginUpdateNotice() {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = null;
  updates = [];
  setServerPlugins(null, pluginSessionKey());
  recheckMessages.clear();
  render();
}
