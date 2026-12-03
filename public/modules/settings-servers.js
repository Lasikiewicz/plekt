// Unified multi-server Settings UI (Decisions A2, A3, A4, #5):
// dynamic server cards, "+ Add Media Server" picker, multi-select Plex OAuth
// server picker, and per-server editor modal (rename, sync role, local pacing,
// historical watched sync, Continue Watching/Next Up mirroring, Seerr check,
// monitored libraries, connection/notification testing, and disconnect).

import { state } from "./state.js?v=2.4.0.2.2";
import { buildAuthHeaders, getWebhookToken, isUserRoleSession } from "./auth.js?v=2.4.0.2.2";
import { escapeAttribute, escapeHtml, openConfirmDialog, platformIconMarkup, trapDialogKey } from "./utils.js?v=2.4.0.2.2";
import { openSettingsEditModal, openSettingsPickerModal } from "./settings-ui.js?v=2.4.0.2.2";
import { linkedConnectionCardNote } from "./user-role-settings.js?v=2.4.0.2.2";
import { monitoringStateForTarget, renderLibraryMonitoringForConnection } from "./library-monitoring.js?v=2.4.0.2.2";
import { plexCredentialGuide, embyCredentialGuide, jellyfinCredentialGuide, savedCredentialNote } from "./help-content.js?v=2.4.0.2.2";
import { PLEX_HISTORICAL_SYNC_HELP_HTML, PROVIDER_DATE_NOTE_HTML, plexHistoricalSyncEnabled } from "./plex-history-policy.js?v=2.4.0.2.2";
import {
  connectionOwnershipTag,
  connectionSyncRoleLabel,
  findConnection,
  formatServerLabel,
  formatServerTooltip,
  hasMultipleConnectionsForProvider,
  listConfiguredConnections,
  providerDisplayName,
} from "./server-disambiguation.js?v=2.4.0.2.2";

const SYNC_ROLE_OPTIONS = [
  { value: "bidirectional", label: "Bidirectional (Source + Destination)" },
  { value: "source_only", label: "Source only (read watches, never write)" },
  { value: "destination_only", label: "Destination only (receive watches)" },
  { value: "monitor", label: "Monitor only (no outbound or inbound sync)" },
];

const ADD_SERVER_ITEMS = [
  { id: "plex", name: "Plex", description: "Sign in with Plex and pick one or more owned or shared servers" },
  { id: "emby", name: "Emby", description: "Connect an Emby server with your URL and account" },
  { id: "jellyfin", name: "Jellyfin", description: "Connect a Jellyfin server with Quick Connect or account sign-in" },
];

let _cb = {};
let plexConnectFlow = 0;
let jellyfinConnectFlow = 0;

export function initSettingsServers(callbacks = {}) {
  _cb = callbacks;
}

const setMessage = (...args) => _cb.setMessage?.(...args);
const reloadSettingsConfig = (...args) => _cb.reloadSettingsConfig?.(...args);
const saveWatchlistSyncEnabled = (...args) => _cb.saveWatchlistSyncEnabled?.(...args);
const saveLegacyServiceConfig = (...args) => _cb.saveServiceConfig?.(...args);

function authHeaders() {
  return buildAuthHeaders(state.token);
}

function settingsSessionKey() {
  const user = state.currentUser || {};
  return `${state.token || ""}:${user.activeUser || ""}:${user.username || user.uid || user.email || ""}`;
}

function isSupervisedView() {
  return document.documentElement.classList.contains("supervised-child") && !isUserRoleSession();
}

function displayHost(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (/\.plex\.direct$/i.test(parsed.hostname)) return "";
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "";
  }
}

function serverStatusBadge(conn, config) {
  const rawStatus = String(conn.raw?.status || "").toLowerCase();
  const disabled = Boolean(conn.raw?.disabled || rawStatus === "disabled");
  if (disabled) return { tone: "status-muted", label: "Disabled" };
  if (rawStatus === "reauth_required") return { tone: "status-warning", label: "Reconnect required" };
  if (rawStatus === "error" || !conn.connected) return { tone: "status-error", label: "Disconnected" };
  const mon = monitoringStateForTarget(conn.connectionId, config);
  if (mon?.serverMismatch) return { tone: "status-warning", label: "Re-select libraries" };
  if (mon?.connected && !mon.hasSelectedLibraries) return { tone: "status-warning", label: "Paused (0 libraries)" };
  if (conn.linkedViaAdmin) return { tone: "status-ready", label: isSupervisedView() ? "Linked by you" : "Admin-linked" };
  return { tone: "status-ready", label: "Connected" };
}

function librarySummaryText(conn, config) {
  const mon = monitoringStateForTarget(conn.connectionId, config);
  if (!mon?.connected) return "";
  if (mon.serverMismatch) return "Libraries need review";
  const count = mon.selectedIds?.length || 0;
  if (!count) return "0 libraries monitored";
  return `${count} ${count === 1 ? "library" : "libraries"} monitored`;
}

function buildWebhookUrlHint(conn, config) {
  if (conn.provider === "plex") return "";
  const origin = window.location.origin.replace(/\/+$/, "");
  const pathPrefix = window.location.pathname.match(/^\/u\/[^/]+/)?.[0] || "";
  const token = getWebhookToken?.() || state.savedConfig?.webhookToken || "";
  const params = new URLSearchParams();
  if (token) params.set("token", token);
  if (hasMultipleConnectionsForProvider(config, conn.provider) && conn.connectionId && !conn.connectionId.startsWith("legacy:")) {
    params.set("server", conn.connectionId);
  }
  const query = params.toString();
  return `${origin}${pathPrefix}/api/webhook${query ? `?${query}` : ""}`;
}

function renderServerCard(conn, config) {
  const label = formatServerLabel(config, conn);
  const tooltip = formatServerTooltip(config, conn);
  const status = serverStatusBadge(conn, config);
  const ownership = connectionOwnershipTag(conn);
  const syncRole = connectionSyncRoleLabel(conn);
  const host = displayHost(conn.baseUrl);
  const libs = librarySummaryText(conn, config);
  const idAttr = escapeAttribute(conn.connectionId);
  const supervised = isSupervisedView();
  const readOnly = Boolean(conn.linkedViaAdmin);
  const metaParts = [
    providerDisplayName(conn.provider),
    ownership,
    conn.remoteUsername ? `Account: ${conn.remoteUsername}` : "",
    !readOnly && host ? host : "",
  ].filter(Boolean);
  const subParts = [
    `Sync: ${syncRole}`,
    libs,
  ].filter(Boolean);

  return `
    <article class="media-server-card${readOnly ? " media-server-card--linked" : ""}" data-connection-id="${idAttr}" data-provider="${escapeAttribute(conn.provider)}">
      <div class="media-server-card-head">
        <div class="media-server-card-title-row">
          <span class="media-server-card-icon-wrap" aria-hidden="true">${platformIconMarkup(conn.provider, "media-server-card-icon")}</span>
          <div class="media-server-card-titles">
            <h3 class="media-server-card-name" title="${escapeAttribute(tooltip)}">${escapeHtml(label)}</h3>
            <span class="media-server-card-meta">${escapeHtml(metaParts.join(" · "))}</span>
          </div>
        </div>
        <span class="status-dot ${status.tone}">${escapeHtml(status.label)}</span>
      </div>
      <div class="media-server-card-details">
        <span class="media-server-card-summary">${escapeHtml(subParts.join(" · "))}</span>
        ${readOnly ? `<p class="media-server-card-note">${linkedConnectionCardNote(conn, { supervised })}</p>` : ""}
        <p class="message media-server-card-status" role="status" aria-live="polite" data-server-card-status="${idAttr}"></p>
      </div>
      <div class="media-server-card-actions">
        ${readOnly ? `
          <span class="media-server-readonly-tag">Read-only</span>
          <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-server-action="configure" data-connection-id="${idAttr}">Libraries</button>
        ` : `
          <button type="button" class="button-primary sync-action-btn sync-tool-button" data-server-action="configure" data-connection-id="${idAttr}">Configure</button>
          <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-server-action="test" data-connection-id="${idAttr}">Test</button>
          <button type="button" class="button-danger sync-action-btn sync-tool-button" data-server-action="disconnect" data-connection-id="${idAttr}">Disconnect</button>
        `}
      </div>
    </article>
  `;
}

export function renderUnifiedMediaServers() {
  const list = document.querySelector("#mediaServersList");
  const addButton = document.querySelector("#addMediaServerBtn");
  if (!list) return;

  const supervised = isSupervisedView();
  if (addButton) {
    addButton.classList.toggle("hidden", supervised);
    if (!addButton.dataset.bound) {
      addButton.dataset.bound = "true";
      addButton.addEventListener("click", () => openAddServerPicker());
    }
  }

  if (!list.dataset.bound) {
    list.dataset.bound = "true";
    list.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest("[data-add-first-server]")) {
        openAddServerPicker();
        return;
      }
      const button = target.closest("[data-server-action]");
      if (!button) return;
      const action = button.dataset.serverAction;
      const connectionId = button.dataset.connectionId || "";
      if (!connectionId) return;
      if (action === "configure") openServerEditor(connectionId);
      else if (action === "test") void runQuickServerTest(connectionId, button);
      else if (action === "disconnect") void confirmAndDisconnect(connectionId);
    });
  }

  const config = state.savedConfig || {};
  const connections = listConfiguredConnections(config);
  if (!connections.length) {
    list.innerHTML = `
      <div class="media-servers-empty">
        <p class="media-servers-empty-title">No media servers connected yet</p>
        <p class="media-servers-empty-copy">Connect your Plex, Emby, or Jellyfin servers to synchronize watch history, ratings, and Up Next queues.</p>
        ${supervised ? "" : `<button type="button" class="button-primary sync-action-btn sync-tool-button" data-add-first-server>+ Add Media Server</button>`}
      </div>
    `;
    return;
  }

  list.innerHTML = connections.map((conn) => renderServerCard(conn, config)).join("");
}

async function runQuickServerTest(connectionId, button) {
  const config = state.savedConfig || {};
  const conn = findConnection(config, connectionId);
  if (!conn) return;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(connectionId) : connectionId;
  const statusEl = document.querySelector(`[data-server-card-status="${escaped}"]`);
  const setCardStatus = (text, tone = "muted") => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  };
  if (button) button.disabled = true;
  setCardStatus("Testing connection…", "muted");
  try {
    const result = await testConnectionById(conn.provider, conn.connectionId);
    setCardStatus(result, "success");
  } catch (error) {
    setCardStatus(`✘ ${error?.message || "Connection failed."}`, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

async function testConnectionById(provider, connectionId, overrides = {}) {
  const payload = {
    type: provider,
    ...(connectionId && !connectionId.startsWith("legacy:") ? { connectionId } : {}),
    ...overrides,
  };
  const response = await fetch("/api/test-connection", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok && body.ok) {
    return `✔ ${body.detail || "Server identity verified"} in ${body.elapsedMs || 0}ms (HTTP ${body.status || response.status})`;
  }
  const statusText = body.status ? `HTTP ${body.status}` : `HTTP ${response.status}`;
  throw new Error(`${body.error || "Connection failed"} (${statusText})`);
}

async function testPlexNotificationsById(connectionId) {
  const payload = connectionId && !connectionId.startsWith("legacy:") ? { connectionId } : {};
  const response = await fetch("/api/test-plex-notifications", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok && body.ok) {
    return `✔ ${body.detail || "Plex WebSocket notifications reachable"}${body.elapsedMs ? ` in ${body.elapsedMs}ms` : ""}`;
  }
  throw new Error(body.error || `Plex notification test failed (HTTP ${response.status})`);
}

export async function disconnectServerConnection(connectionId) {
  const config = state.savedConfig || {};
  const conn = findConnection(config, connectionId);
  const label = conn ? formatServerLabel(config, conn) : connectionId;
  const target = conn?.connectionId && !conn.connectionId.startsWith("legacy:")
    ? conn.connectionId
    : (conn?.provider || connectionId);
  const sessionKey = settingsSessionKey();
  const response = await fetch(`/api/media-connections/${encodeURIComponent(target)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  const body = await response.json().catch(() => ({}));
  if (settingsSessionKey() !== sessionKey) return null;
  if (!response.ok) throw new Error(body.error || `Could not disconnect ${label}.`);
  await reloadSettingsConfig?.();
  if (settingsSessionKey() !== sessionKey) return body;
  setMessage(body.guidance || `${label} disconnected.`, "success");
  return body;
}

async function confirmAndDisconnect(connectionId) {
  const config = state.savedConfig || {};
  const conn = findConnection(config, connectionId);
  const label = conn ? formatServerLabel(config, conn) : "this server";
  const confirmed = await openConfirmDialog({
    title: `Disconnect ${label}?`,
    body: `Plekt will stop syncing with ${label}. Your watch history in Plekt and on the server is kept, and any other connected servers stay untouched.`,
    confirmLabel: "Disconnect server",
    cancelLabel: "Cancel",
    danger: true,
  });
  if (!confirmed) return false;
  try {
    await disconnectServerConnection(connectionId);
    return true;
  } catch (error) {
    setMessage(error?.message || `Could not disconnect ${label}.`, "error");
    return false;
  }
}

export function renderPlexServerPicker(ui, flowId, account, servers = [], { connectedServerIds = [] } = {}) {
  const fields = ui.dialog.querySelector(".settings-modal-fields");
  if (!fields) throw new Error("Plex server selection is unavailable");
  if (!servers.length) throw new Error("This Plex account has no accessible media servers.");

  const connectedSet = new Set((connectedServerIds || []).map(String));
  fields.innerHTML = `
    <div class="plex-account-summary">
      <b>${escapeHtml(account?.username || "Plex account")}</b>
      <span>Select one or more Plex servers to connect. Existing Plex connections are kept.</span>
    </div>
    <p class="message" data-tone="success">Plex account verified. Choose the servers you want to add.</p>
    <div class="plex-server-multiselect" role="group" aria-label="Available Plex servers">
      ${servers.map((server) => {
        const machineId = String(server.machineIdentifier || "");
        const already = Boolean(server.alreadyConnected || connectedSet.has(machineId));
        return `
          <label class="plex-server-option${already ? " is-already-connected" : ""}">
            <input type="checkbox" data-plex-machine-check value="${escapeAttribute(machineId)}" />
            <span class="plex-server-option-copy">
              <span class="plex-server-option-name">${escapeHtml(server.name || "Plex Media Server")}</span>
              <span class="plex-server-option-meta">
                <span>${server.owned ? "Owned" : "Shared"}</span>
                ${already ? `<span class="status-dot status-ready">Already connected</span>` : ""}
              </span>
            </span>
          </label>
        `;
      }).join("")}
    </div>
    <div class="plex-server-picker-actions">
      <button type="button" class="button-primary" data-plex-connect-selected disabled>Connect selected servers</button>
    </div>
  `;

  const submitBtn = fields.querySelector("[data-plex-connect-selected]");
  const checkboxes = [...fields.querySelectorAll("[data-plex-machine-check]")];
  const syncButton = () => {
    const count = checkboxes.filter((input) => input.checked).length;
    if (!submitBtn) return;
    submitBtn.disabled = count === 0;
    submitBtn.textContent = count === 0
      ? "Connect selected servers"
      : `Connect ${count} ${count === 1 ? "server" : "servers"}`;
  };
  checkboxes.forEach((input) => input.addEventListener("change", syncButton));
  syncButton();

  submitBtn?.addEventListener("click", async () => {
    const machineIdentifiers = checkboxes.filter((input) => input.checked).map((input) => input.value).filter(Boolean);
    if (!machineIdentifiers.length) return;
    ui.setBusy(true);
    submitBtn.disabled = true;
    ui.setStatus(`Verifying ${machineIdentifiers.length} selected Plex ${machineIdentifiers.length === 1 ? "server" : "servers"}…`, "muted");
    try {
      const response = await fetch(`/api/media-auth/plex/${encodeURIComponent(flowId)}/server`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ machineIdentifiers }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || "Plex server verification failed");
      await reloadSettingsConfig?.();
      ui.close();
      const count = Array.isArray(body.connections) ? body.connections.length : 1;
      setMessage(
        count > 1
          ? `Connected ${count} Plex servers as ${body.connection?.remoteUsername || account?.username || "the verified account"}.`
          : `Connected Plex (${body.connection?.serverName || "server"}) as ${body.connection?.remoteUsername || account?.username || "the verified account"}.`,
        "success",
      );
    } catch (error) {
      ui.setStatus(error?.message || "Plex server verification failed.", "error");
      syncButton();
    } finally {
      ui.setBusy(false);
    }
  });
}

export async function connectPlexAccount(ui) {
  const flow = ++plexConnectFlow;
  const sessionKey = settingsSessionKey();
  const flowActive = () => flow === plexConnectFlow && Boolean(state.token) && settingsSessionKey() === sessionKey && Boolean(ui.dialog?.isConnected);
  const popup = window.open("about:blank", "_blank");
  if (!popup) throw new Error("Allow pop-ups for Plekt, then try again.");
  popup.document.title = "Opening Plex";
  popup.document.body.textContent = "Opening Plex sign-in...";
  ui.setStatus("Starting secure Plex sign-in...", "muted");
  let start;
  try {
    const response = await fetch("/api/media-auth/plex/start", { method: "POST", headers: authHeaders(), body: "{}" });
    start = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(start.error || "Could not start Plex sign-in");
    if (!flowActive()) {
      popup.close();
      return;
    }
    if (start.status === "authorised" && start.resumed) popup.close();
    else popup.location.replace(start.authUrl);
  } catch (error) {
    popup.close();
    throw error;
  }

  ui.setStatus(start.resumed ? "Resuming your completed Plex sign-in..." : "Finish signing in with Plex. This window will update automatically.", "muted");
  while (Date.now() < Number(start.expiresAt || 0) && flowActive()) {
    if (!start.resumed) await new Promise((resolve) => setTimeout(resolve, 2000));
    start.resumed = false;
    if (!flowActive()) return;
    const response = await fetch(`/api/media-auth/plex/${encodeURIComponent(start.flowId)}/status`, { headers: authHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!flowActive()) return;
    if (response.status === 401 || response.status === 403) return;
    if (response.status === 410 || body.status === "expired") throw new Error("Plex sign-in expired. Start again.");
    if (!response.ok) throw new Error(body.error || "Plex sign-in check failed");
    if (body.status === "authorised") {
      renderPlexServerPicker(ui, start.flowId, body.account, body.servers, { connectedServerIds: body.connectedServerIds || start.connectedServerIds || [] });
      return;
    }
  }
  if (flowActive()) throw new Error("Plex sign-in expired. Start again.");
}

function confirmInsecureCredentialSubmit(baseUrl, provider) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error(`Enter a valid ${provider} server URL first.`); }
  if (url.protocol === "https:" || ["localhost", "127.0.0.1", "::1"].includes(url.hostname)) return true;
  return window.confirm(`${provider} will receive your password over an unencrypted HTTP connection. Continue only if this is a trusted local network.`);
}

export async function loginEmbyLikeAccount(ui, provider, values = ui.collect()) {
  const sessionKey = settingsSessionKey();
  const name = provider === "emby" ? "Emby" : "Jellyfin";
  if (!values.baseUrl) throw new Error(`Enter the ${name} server URL first.`);
  if (!values.accountUsername) throw new Error(`Enter your ${name} username.`);
  if (!confirmInsecureCredentialSubmit(values.baseUrl, name)) return;
  ui.setStatus(`Signing in to ${name} and verifying the user...`, "muted");
  const response = await fetch(`/api/media-auth/${provider}/login`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ baseUrl: values.baseUrl, username: values.accountUsername, password: values.accountPassword || "" }),
  });
  const body = await response.json().catch(() => ({}));
  if (settingsSessionKey() !== sessionKey) return;
  if (!response.ok || !body.ok) throw new Error(body.error || `${name} sign-in failed`);
  await reloadSettingsConfig?.();
  if (settingsSessionKey() !== sessionKey) return;
  ui.close();
  setMessage(`Connected ${name} as ${body.connection?.remoteUsername || "the verified account"}.`, "success");
}

export async function connectJellyfinAccount(ui) {
  const flow = ++jellyfinConnectFlow;
  const sessionKey = settingsSessionKey();
  const flowActive = () => flow === jellyfinConnectFlow && Boolean(state.token) && settingsSessionKey() === sessionKey && Boolean(ui.dialog?.isConnected);
  const values = ui.collect();
  if (!values.baseUrl) throw new Error("Enter the Jellyfin server URL first.");
  ui.setStatus("Requesting a Jellyfin Quick Connect code...", "muted");
  const response = await fetch("/api/media-auth/jellyfin/quick-connect/start", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ baseUrl: values.baseUrl }),
  });
  const start = await response.json().catch(() => ({}));
  if (!flowActive()) return;
  if (response.status === 409 && start.code === "quick_connect_disabled") {
    if (!values.accountUsername) {
      throw new Error("Quick Connect is disabled. Enter the fallback username and password above, then choose Connect Jellyfin again.");
    }
    return loginEmbyLikeAccount(ui, "jellyfin", values);
  }
  if (!response.ok) throw new Error(start.error || "Could not start Jellyfin Quick Connect");
  ui.setStatus(`In Jellyfin, open Settings → Quick Connect and enter ${start.code}. Waiting for approval...`, "muted");
  const fields = ui.dialog.querySelector(".settings-modal-fields");
  fields?.querySelector(".jellyfin-quick-connect-code")?.remove();
  fields?.insertAdjacentHTML("afterbegin", `<div class="plex-account-summary jellyfin-quick-connect-code"><span>Jellyfin Quick Connect code</span><b>${escapeHtml(start.code)}</b><small>Approve this code in an already signed-in Jellyfin app.</small></div>`);
  while (Date.now() < Number(start.expiresAt || 0) && flowActive()) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (!flowActive()) return;
    const check = await fetch(`/api/media-auth/jellyfin/quick-connect/${encodeURIComponent(start.flowId)}/status`, { headers: authHeaders() });
    const body = await check.json().catch(() => ({}));
    if (!flowActive()) return;
    if (check.status === 401 || check.status === 403) return;
    if (check.status === 410 || body.status === "expired") throw new Error("Jellyfin Quick Connect expired. Start again.");
    if (!check.ok) throw new Error(body.error || "Jellyfin Quick Connect check failed");
    if (body.status === "authorised" && body.ok) {
      await reloadSettingsConfig?.();
      ui.close();
      setMessage(`Connected Jellyfin as ${body.connection?.remoteUsername || "the verified account"}.`, "success");
      return;
    }
  }
  if (flowActive()) throw new Error("Jellyfin Quick Connect expired. Start again.");
}

export function openAddServerPicker() {
  openSettingsPickerModal({
    title: "Add Media Server",
    intro: "Choose a platform to add a server. You can connect multiple servers of the same platform.",
    items: ADD_SERVER_ITEMS,
    onPick: (provider) => openAddServerModal(provider),
  });
}

export function openAddServerModal(provider, { existingBaseUrl = "" } = {}) {
  const normalized = String(provider || "").toLowerCase();
  const label = providerDisplayName(normalized);
  const accountFlow = Boolean(state.savedConfig?.mediaAuthEnabled);
  const guide = normalized === "plex"
    ? plexCredentialGuide()
    : normalized === "emby"
      ? embyCredentialGuide()
      : jellyfinCredentialGuide();

  let fields = [];
  let leadingAction;
  if (normalized === "plex") {
    fields = [
      { key: "baseUrl", label: "Server URL", type: "url", value: existingBaseUrl, placeholder: "http://127.0.0.1:32400", help: "Address Plekt uses to reach Plex.", optionalGroup: accountFlow },
      { key: "token", label: "Token", secret: true, placeholder: "Plex token", optionalGroup: accountFlow },
      { key: "username", label: "Username", value: "", optional: true, help: "Plex account name used to match webhook events.", optionalGroup: accountFlow },
    ];
    if (accountFlow) leadingAction = { label: "Connect Plex account", onClick: connectPlexAccount };
  } else if (normalized === "emby") {
    fields = [
      { key: "baseUrl", label: "Server URL", type: "url", value: existingBaseUrl, placeholder: "http://127.0.0.1:8096", help: "Address Plekt uses to reach Emby." },
      { key: "accountUsername", label: "Emby username", value: "", autocomplete: "username", help: "Used once to obtain a user-scoped access token." },
      { key: "accountPassword", label: "Emby password", secret: true, value: "", autocomplete: "current-password", placeholder: "Not stored by Plekt" },
      { key: "apiKey", label: "API Key", secret: true, placeholder: "Emby API key", optionalGroup: true },
      { key: "userId", label: "User ID", value: "", help: "The Emby user whose playstate is synchronized.", optionalGroup: true },
    ];
    if (accountFlow) leadingAction = { label: "Connect Emby", onClick: (ui) => loginEmbyLikeAccount(ui, "emby") };
  } else if (normalized === "jellyfin") {
    fields = [
      { key: "baseUrl", label: "Server URL", type: "url", value: existingBaseUrl, placeholder: "http://127.0.0.1:8096", help: "Address Plekt uses to reach Jellyfin." },
      { key: "accountUsername", label: "Fallback username", value: "", autocomplete: "username", optional: true, help: "Only used if Quick Connect is disabled." },
      { key: "accountPassword", label: "Fallback password", secret: true, value: "", autocomplete: "current-password", placeholder: "Not stored by Plekt", optional: true },
      { key: "apiKey", label: "API Key", secret: true, placeholder: "Jellyfin API key", optionalGroup: true },
      { key: "userId", label: "User ID", value: "", help: "The Jellyfin user whose playstate is synchronized.", optionalGroup: true },
    ];
    if (accountFlow) leadingAction = { label: "Connect Jellyfin", onClick: connectJellyfinAccount };
  } else {
    return;
  }

  openSettingsEditModal({
    title: `Add ${label} Server`,
    fields,
    leadingAction,
    optionalFieldsLabel: accountFlow ? "Optional manual credential setup" : "",
    saveLabel: "Save manual credentials",
    onTest: (values) => testConnectionById(normalized, "", {
      url: values.baseUrl,
      token: normalized === "plex" ? values.token : values.apiKey,
    }),
    onSave: async (values) => {
      if (normalized === "plex") {
        if (!values.baseUrl || !values.token) throw new Error("Use Connect Plex account above, or enter a manual Server URL and token.");
        await saveLegacyServiceConfig?.("plex", { baseUrl: values.baseUrl, token: values.token, username: values.username, disabled: false, authMode: "manual" });
      } else {
        if (!values.baseUrl || !values.apiKey) throw new Error(`Use Connect ${label} above, or enter a manual Server URL and API key.`);
        await saveLegacyServiceConfig?.(normalized, { baseUrl: values.baseUrl, apiKey: values.apiKey, userId: values.userId, disabled: false, authMode: "manual" });
      }
    },
    helpHtml: `${accountFlow ? `<p class="tool-accordion-desc"><b>Recommended:</b> Connect ${normalized === "emby" ? "an" : "a"} ${label} account to verify the remote user and support multiple servers cleanly.</p>` : ""}${guide}${savedCredentialNote()}`,
  });
}

function closeActiveServerEditor() {
  document.querySelectorAll(".settings-modal-overlay").forEach((el) => {
    if (typeof el._settingsClose === "function") el._settingsClose();
    else el.remove();
  });
}

export function openServerEditor(connectionId) {
  const config = state.savedConfig || {};
  const conn = findConnection(config, connectionId);
  if (!conn) return;
  closeActiveServerEditor();

  const opener = document.activeElement;
  const label = formatServerLabel(config, conn);
  const platformLabel = providerDisplayName(conn.provider);
  const ownership = connectionOwnershipTag(conn);
  const status = serverStatusBadge(conn, config);
  const readOnly = Boolean(conn.linkedViaAdmin);
  const supervised = isSupervisedView();
  const webhookUrl = buildWebhookUrlHint(conn, config);
  const multiForPlatform = hasMultipleConnectionsForProvider(config, conn.provider);
  const fastLocalChecked = conn.pacing?.fastLocal === true
    || (conn.pacing?.fastLocal == null && conn.pacing?.profile === "fast");
  const historicalChecked = conn.historicalWatchedSync !== null
    ? Boolean(conn.historicalWatchedSync)
    : plexHistoricalSyncEnabled(config);
  const mirrorChecked = conn.upNextMirror !== null
    ? Boolean(conn.upNextMirror)
    : Boolean(config.upNextSync?.mirror?.[conn.provider]);
  const seerrChecked = conn.seerrInclude !== false;
  const mirrorLabel = conn.provider === "jellyfin"
    ? "Mirror Jellyfin Next Up (order only)"
    : `Mirror ${platformLabel} Continue Watching`;

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay";
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal server-editor-modal" role="dialog" aria-modal="true" aria-label="Configure ${escapeAttribute(label)}">
      <header class="settings-modal-head">
        <div class="server-editor-head-title">
          <span class="media-server-card-icon-wrap" aria-hidden="true">${platformIconMarkup(conn.provider, "media-server-card-icon")}</span>
          <div>
            <h3>${escapeHtml(label)}</h3>
            <span class="server-editor-subtitle">${escapeHtml(platformLabel)} · ${escapeHtml(ownership)}</span>
          </div>
        </div>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body server-editor-body">
        <div class="server-editor-meta-box">
          <div class="server-editor-meta-row">
            <span class="status-dot ${status.tone}">${escapeHtml(status.label)}</span>
            ${conn.remoteUsername ? `<span class="server-editor-meta-item">Account: <b>${escapeHtml(conn.remoteUsername)}</b></span>` : ""}
            ${!readOnly && conn.baseUrl ? `<span class="server-editor-meta-item">URL: <code>${escapeHtml(conn.baseUrl)}</code></span>` : ""}
          </div>
          ${readOnly ? `<p class="server-editor-linked-note">${linkedConnectionCardNote(conn, { supervised })}</p>` : `
            <div class="server-editor-meta-actions">
              <button type="button" class="button-ghost button-small" data-editor-reauth>Re-authenticate</button>
            </div>
          `}
        </div>

        ${!readOnly ? `
          <div class="server-editor-section">
            <label class="settings-modal-field">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Display name</span>
                <span class="settings-field-help">Shown when multiple ${escapeHtml(platformLabel)} servers are connected.</span>
              </span>
              <span class="settings-modal-field-control">
                <input class="field" type="text" data-editor-field="serverName" value="${escapeAttribute(conn.serverName || "")}" placeholder="${escapeAttribute(platformLabel)}" maxlength="200" autocomplete="off" />
              </span>
            </label>

            <label class="settings-modal-field">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Sync role</span>
                <span class="settings-field-help">Controls whether Plekt reads from and/or writes watch state to this server.</span>
              </span>
              <span class="settings-modal-field-control">
                <select class="field" data-editor-field="syncPreset">
                  ${SYNC_ROLE_OPTIONS.map((opt) => `<option value="${escapeAttribute(opt.value)}"${(conn.sync?.preset || "bidirectional") === opt.value ? " selected" : ""}>${escapeHtml(opt.label)}</option>`).join("")}
                </select>
              </span>
            </label>
          </div>

          <div class="server-editor-section server-editor-toggles">
            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Fast Local-Network Sync</span>
                <span class="settings-field-help">Removes most outbound pacing delays during bulk sync. Only enable when this server is on your trusted local network.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="fastLocal" ${fastLocalChecked ? "checked" : ""} />
              </span>
            </label>

            ${conn.provider === "plex" ? `
              <label class="settings-modal-field settings-modal-field--checkbox">
                <span class="settings-modal-field-label">
                  <span class="settings-modal-field-title">Sync historical watched items to Plex</span>
                  <span class="settings-field-help">${PLEX_HISTORICAL_SYNC_HELP_HTML} ${PROVIDER_DATE_NOTE_HTML}</span>
                </span>
                <span class="settings-modal-field-control">
                  <input type="checkbox" data-editor-field="historicalWatchedSync" ${historicalChecked ? "checked" : ""} />
                </span>
              </label>
            ` : ""}

            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">${escapeHtml(mirrorLabel)}</span>
                <span class="settings-field-help">${conn.provider === "jellyfin" ? "Reorders Jellyfin Next Up to match Plekt's Up Next queue without hiding items." : `Reorders ${escapeHtml(platformLabel)} Continue Watching to match Plekt's Up Next queue.`}</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="upNextMirror" ${mirrorChecked ? "checked" : ""} />
              </span>
            </label>

            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Include in Seerr "Available" checks</span>
                <span class="settings-field-help">Checks this server's libraries before offering Seerr requests. Defaults off for shared servers.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="seerrInclude" ${seerrChecked ? "checked" : ""} />
              </span>
            </label>

            ${conn.provider === "plex" ? `
              <label class="settings-modal-field settings-modal-field--checkbox">
                <span class="settings-modal-field-label">
                  <span class="settings-modal-field-title">Sync Watchlist with Plekt</span>
                  <span class="settings-field-help">Keep your Plex account Watchlist aligned with Plekt's Watchlist.</span>
                </span>
                <span class="settings-modal-field-control">
                  <input type="checkbox" data-editor-watchlist ${config.watchlistSync?.enabled ? "checked" : ""} />
                </span>
              </label>
            ` : ""}
          </div>

          ${webhookUrl ? `
            <div class="server-editor-section server-editor-webhook">
              <div class="settings-modal-field-label">
                <span class="settings-modal-field-title">Webhook URL</span>
                <span class="settings-field-help">${multiForPlatform ? `Includes <code>?server=${escapeHtml(conn.connectionId)}</code> to target this specific ${escapeHtml(platformLabel)} server.` : `Paste into ${escapeHtml(platformLabel)} plugin or webhook settings.`}</span>
              </div>
              <div class="copy-field">
                <input class="field" type="text" readonly value="${escapeAttribute(webhookUrl)}" aria-label="Webhook URL for ${escapeAttribute(label)}" data-editor-webhook-url />
                <button type="button" class="button-ghost button-small" data-editor-copy-webhook>Copy</button>
              </div>
            </div>
          ` : ""}
        ` : ""}

        <div class="server-editor-libraries" data-editor-libraries></div>
      </div>

      <p class="settings-modal-status message" role="status" aria-live="polite" data-tone="muted"></p>
      <footer class="settings-modal-foot">
        ${readOnly ? "" : `<button class="button-danger server-editor-disconnect" type="button" data-editor-disconnect>Disconnect</button>`}
        <div class="settings-modal-actions">
          ${readOnly ? "" : `<button class="button-ghost" type="button" data-editor-test>Test Connection</button>`}
          ${!readOnly && conn.provider === "plex" ? `<button class="button-ghost" type="button" data-editor-test-plex-ws>Test Plex Notifications</button>` : ""}
          <button class="button-ghost settings-modal-cancel" type="button">${readOnly ? "Close" : "Cancel"}</button>
          ${readOnly ? "" : `<button class="button-primary" type="button" data-editor-save>Save</button>`}
        </div>
      </footer>
    </div>
  `;

  const dialog = overlay.querySelector(".server-editor-modal");
  const statusEl = overlay.querySelector(".settings-modal-status");
  const setStatus = (text, tone = "muted") => {
    statusEl.textContent = text || "";
    statusEl.dataset.tone = tone;
    statusEl.className = `settings-modal-status message ${tone}`;
  };
  const setBusy = (busy) => {
    dialog.querySelectorAll("[data-editor-save], [data-editor-test], [data-editor-test-plex-ws], [data-editor-disconnect], [data-editor-reauth]")
      .forEach((btn) => { btn.disabled = busy; });
  };

  const onKeydown = (event) => trapDialogKey(event, overlay, close);
  function close() {
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener && opener.isConnected !== false) opener.focus?.();
  }
  overlay._settingsClose = close;

  overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
  overlay.querySelector(".settings-modal-close")?.addEventListener("click", close);
  overlay.querySelector(".settings-modal-cancel")?.addEventListener("click", close);
  document.addEventListener("keydown", onKeydown, true);

  overlay.querySelector("[data-editor-reauth]")?.addEventListener("click", () => {
    close();
    openAddServerModal(conn.provider, { existingBaseUrl: conn.baseUrl || "" });
  });

  overlay.querySelector("[data-editor-copy-webhook]")?.addEventListener("click", async () => {
    const input = overlay.querySelector("[data-editor-webhook-url]");
    if (!input) return;
    try {
      await navigator.clipboard.writeText(input.value);
      setStatus("Webhook URL copied.", "success");
    } catch {
      input.select();
      setStatus("Select the webhook URL and copy it.", "muted");
    }
  });

  overlay.querySelector("[data-editor-watchlist]")?.addEventListener("change", async (event) => {
    const checkbox = event.target;
    checkbox.disabled = true;
    try {
      await saveWatchlistSyncEnabled?.(checkbox.checked);
      setStatus("Watchlist sync updated.", "success");
    } catch (error) {
      checkbox.checked = !checkbox.checked;
      setStatus(error?.message || "Could not update Watchlist sync.", "error");
    } finally {
      checkbox.disabled = false;
    }
  });

  overlay.querySelector("[data-editor-test]")?.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Testing connection…", "muted");
    try {
      const msg = await testConnectionById(conn.provider, conn.connectionId);
      setStatus(msg, "success");
    } catch (error) {
      setStatus(`✘ ${error?.message || "Connection failed."}`, "error");
    } finally {
      setBusy(false);
    }
  });

  overlay.querySelector("[data-editor-test-plex-ws]")?.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Testing Plex WebSocket notifications…", "muted");
    try {
      const msg = await testPlexNotificationsById(conn.connectionId);
      setStatus(msg, "success");
    } catch (error) {
      setStatus(`✘ ${error?.message || "Plex notification test failed."}`, "error");
    } finally {
      setBusy(false);
    }
  });

  overlay.querySelector("[data-editor-disconnect]")?.addEventListener("click", async () => {
    const disconnected = await confirmAndDisconnect(conn.connectionId);
    if (disconnected) close();
  });

  overlay.querySelector("[data-editor-save]")?.addEventListener("click", async () => {
    const serverName = String(overlay.querySelector('[data-editor-field="serverName"]')?.value || "").trim();
    const syncPreset = String(overlay.querySelector('[data-editor-field="syncPreset"]')?.value || "bidirectional").trim();
    const fastLocal = Boolean(overlay.querySelector('[data-editor-field="fastLocal"]')?.checked);
    const upNextMirror = Boolean(overlay.querySelector('[data-editor-field="upNextMirror"]')?.checked);
    const seerrInclude = Boolean(overlay.querySelector('[data-editor-field="seerrInclude"]')?.checked);
    const historicalEl = overlay.querySelector('[data-editor-field="historicalWatchedSync"]');
    const historicalWatchedSync = historicalEl ? Boolean(historicalEl.checked) : conn.historicalWatchedSync;

    setBusy(true);
    setStatus("Saving server settings…", "muted");
    try {
      const connPatch = {
        provider: conn.provider,
        ...(serverName ? { serverName } : {}),
        sync: { preset: syncPreset },
        pacing: { profile: fastLocal ? "fast" : "standard", fastLocal },
        upNextMirror,
        seerrInclude,
        ...(conn.provider === "plex" ? { historicalWatchedSync } : {}),
      };
      if (serverName && serverName !== conn.serverName && conn.connectionId && !conn.connectionId.startsWith("legacy:")) {
        const patchRes = await fetch(`/api/media-connections/${encodeURIComponent(conn.connectionId)}`, {
          method: "PATCH",
          headers: authHeaders(),
          body: JSON.stringify({ serverName }),
        });
        const patchBody = await patchRes.json().catch(() => ({}));
        if (!patchRes.ok) throw new Error(patchBody.error || "Could not rename server");
      }
      const response = await fetch("/api/config", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ connections: { [conn.connectionId]: connPatch } }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = Array.isArray(body.details) && body.details.length ? `: ${body.details.join("; ")}` : "";
        throw new Error(`${body.error || `Save failed with ${response.status}`}${detail}`);
      }
      await reloadSettingsConfig?.();
      setMessage(`Saved settings for ${serverName || label}.`, "success");
      close();
    } catch (error) {
      setStatus(error?.message || "Save failed.", "error");
    } finally {
      setBusy(false);
    }
  });

  document.body.appendChild(overlay);
  const libHost = overlay.querySelector("[data-editor-libraries]");
  if (libHost) {
    renderLibraryMonitoringForConnection(libHost, conn.connectionId, config, { autoLoad: true, mode: "disclosure" });
  }
  const firstControl = dialog.querySelector("[data-editor-field], .settings-modal-cancel, .settings-modal-close");
  firstControl?.focus?.({ preventScroll: true });
}
