// Unified multi-server Settings UI (Decisions A2, A3, A4, #5):
// dynamic server cards, "+ Add Media Server" picker, multi-select Plex OAuth
// server picker, and per-server editor (rename, sync role, local pacing,
// historical watched sync, Continue Watching/Next Up mirroring, Seerr check,
// monitored libraries, connection/notification testing, and disconnect).
// Plex shares nest in the main Plex card and editor (plex-shares.js). Each
// card's plugin status, webhook URL, shared secret, and setup guide live in its
// "Plugin & webhook" section (server-plugin-webhook.js).

import { state } from "./state.js?v=2.6.0.3.1";
import { loadRouteModule } from "./route-modules.js?v=2.6.0.3.1";
import { buildAuthHeaders, isUserRoleSession } from "./auth.js?v=2.6.0.3.1";
import { escapeAttribute, escapeHtml, openConfirmDialog, platformIconMarkup, serviceIconMarkup, trapDialogKey } from "./utils.js?v=2.6.0.3.1";
import { openSettingsEditModal, openSettingsPickerModal } from "./settings-ui.js?v=2.6.0.3.1";
import { linkedConnectionCardNote } from "./user-role-settings.js?v=2.6.0.3.1";
import { formatLibraryDisambiguator, monitoringStateForTarget, renderLibraryMonitoringForConnection } from "./library-monitoring.js?v=2.6.0.3.1";
import { plexAccountGuide, plexCredentialGuide, plexLibraryPickerGuide, embyAccountGuide, embyCredentialGuide, embyLikeLibraryPickerGuide, jellyfinCredentialGuide, jellyfinQuickConnectGuide, siloCredentialGuide, savedCredentialNote } from "./help-content.js?v=2.6.0.3.1";
import { serverPluginLabel } from "./plugin-update-notice.js?v=2.6.0.3.1";
import { mountServerPluginSection, renderServerPluginSection, serverPluginSectionVisible } from "./server-plugin-webhook.js?v=2.6.0.3.1";
import { PLEX_HISTORICAL_SYNC_HELP_HTML, PROVIDER_DATE_NOTE_HTML, plexHistoricalSyncEnabled } from "./plex-history-policy.js?v=2.6.0.3.1";
import {
  connectionOwnershipTag,
  findConnection,
  formatServerLabel,
  formatServerTooltip,
  listConfiguredConnections,
  providerDisplayName,
} from "./server-disambiguation.js?v=2.6.0.3.1";
import {
  collectShareConnectionPatches,
  isPlexMainConnection,
  isPlexShareConnection,
  plexAccountConnected,
  plexLibraryChecklistHtml,
  plexPickerInitialTicks,
  plexPickerIsReauth,
  plexPickerSaveState,
  plexPickerSelections,
  plexShareConnections,
  monitoredLibraryNames,
  plexSharesLines,
  renderPlexSharesSection,
} from "./plex-shares.js?v=2.6.0.3.1";

const SYNC_ROLE_OPTIONS = [
  { value: "bidirectional", label: "Two-way (watched, unwatched and progress sync both ways)" },
  { value: "source_only", label: "Send only (watched, unwatched and progress go out, nothing comes in)" },
  { value: "destination_only", label: "Receive only (watched, unwatched and progress come in, nothing goes out)" },
  { value: "monitor", label: "Monitor only (nothing syncs in either direction)" },
];

const ADD_SERVER_ITEMS = [
  { id: "plex", icon: "plex", name: "Plex", description: "Sign in with Plex and pick one or more owned or shared servers" },
  { id: "emby", icon: "emby", name: "Emby", description: "Connect an Emby server with your URL and account" },
  { id: "jellyfin", icon: "jellyfin", name: "Jellyfin", description: "Connect a Jellyfin server with Quick Connect or account sign-in" },
  { id: "silo", icon: "silo", name: "Silo", description: "Connect a Silo server with a profile or account API key" },
];

let _cb = {};
let plexConnectFlow = 0;
let jellyfinConnectFlow = 0;
let renderedServerSession;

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

function knownConnectionIds() {
  return new Set(listConfiguredConnections(state.savedConfig || {}, { includeUnconfigured: true })
    .filter(c => c.configured || c.raw?.status === "reauth_required").map(c => c.connectionId));
}

function withConnectionId(connection) {
  if (!connection) return null;
  const connectionId = String(connection.connectionId || connection.id || "").trim();
  return connectionId ? { ...connection, connectionId } : null;
}

export function newTransferConnections(connections, known) {
  return connections
    .map(withConnectionId)
    .filter(c => c?.connectionId && !known.has(c.connectionId) && !c.disabled);
}

async function promptInitialServerSyncForNewConnections(connections, known) {
  // Setup already picks libraries in the connect picker; Import & sync owns transfers.
  if (state.activeView === "setup") return;
  const list = newTransferConnections(connections, known);
  if (!list.length || typeof document === "undefined") return;
  const mod = await loadRouteModule("server-initial-sync");
  mod?.openInitialServerSyncModal?.(list, {
    addOnly: true,
    reloadConfig: () => reloadSettingsConfig?.(),
    onToast: (message, tone) => setMessage(message, tone),
  });
}

function setModalHelpHtml(ui, html) {
  const helpBody = ui?.dialog?.querySelector(".settings-help-body");
  if (helpBody) helpBody.innerHTML = html || "";
}

async function renderEmbyLikeLibraryPicker(ui, connection, { known } = {}) {
  const connected = withConnectionId(connection);
  if (!connected?.connectionId) throw new Error("Connection was not returned.");
  const name = providerDisplayName(connected.provider) || "Server";
  const fields = ui.dialog.querySelector(".settings-modal-fields");
  if (!fields) throw new Error("Library selection is unavailable");
  const title = ui.dialog.querySelector(".settings-modal-head h3");
  if (title) title.textContent = `Choose ${name} libraries`;
  const foot = ui.dialog.querySelector(".settings-modal-foot");
  if (foot) foot.hidden = true;
  setModalHelpHtml(ui, embyLikeLibraryPickerGuide(connected.provider));
  ui.setStatus(`Loading ${name} libraries…`, "muted");
  fields.innerHTML = `<p class="muted-copy">Loading libraries from ${escapeHtml(connected.serverName || name)}…</p>`;

  const response = await fetch(`/api/library-monitoring/${encodeURIComponent(connected.connectionId)}/libraries`, {
    headers: authHeaders(),
    cache: "no-store",
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not load ${name} libraries.`);
  const libraries = Array.isArray(body.libraries) ? body.libraries : [];
  const selected = new Set();
  const serverLabel = connected.serverName || name;

  fields.innerHTML = `
    <div class="plex-account-summary">
      <b>${escapeHtml(serverLabel)}</b>
      <span>Tick the libraries Plekt should monitor.</span>
    </div>
    <div class="plex-picker-servers" role="group" aria-label="${escapeAttribute(name)} libraries">
      <section class="plex-share-group plex-picker-server">
        <header class="plex-share-group-head">
          <div class="plex-share-group-titles">
            <h4 class="plex-share-group-title">${escapeHtml(serverLabel)}</h4>
            <span class="plex-share-group-meta">${escapeHtml(name)}</span>
          </div>
          <span class="status-dot status-ready">Connected</span>
        </header>
        ${libraries.length
          ? `<div class="library-monitoring-checklist plex-share-checklist" role="group" aria-label="Monitored libraries">${libraries.map((lib) => `
              <label class="library-monitoring-item">
                <input type="checkbox" data-emby-like-picker-library value="${escapeAttribute(lib.id)}" />
                <span class="library-monitoring-item-copy">
                  <span class="library-monitoring-item-name">${escapeHtml(lib.name)}</span>
                  <span class="library-monitoring-item-meta">${escapeHtml(formatLibraryDisambiguator(lib))}</span>
                </span>
              </label>`).join("")}</div>`
          : `<p class="muted-copy">No libraries were returned by ${escapeHtml(name)}. You can choose them later on the server card.</p>`}
      </section>
    </div>
    <div class="plex-server-picker-actions">
      <button type="button" class="button-primary" data-emby-like-save-libraries ${libraries.length ? "disabled" : ""}>${libraries.length ? "Tick at least one library" : "Continue without libraries"}</button>
    </div>
  `;

  const submitBtn = fields.querySelector("[data-emby-like-save-libraries]");
  const syncButton = () => {
    if (!libraries.length) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Continue without libraries";
      return;
    }
    const count = selected.size;
    submitBtn.disabled = count === 0;
    submitBtn.textContent = count ? `Save ${count} ${count === 1 ? "library" : "libraries"}` : "Tick at least one library";
  };
  fields.querySelectorAll("[data-emby-like-picker-library]").forEach((input) => input.addEventListener("change", () => {
    if (input.checked) selected.add(String(input.value));
    else selected.delete(String(input.value));
    syncButton();
  }));
  syncButton();
  ui.setStatus(`${name} connected. Choose the libraries Plekt monitors.`, "success");

  submitBtn.addEventListener("click", async () => {
    ui.setBusy(true);
    submitBtn.disabled = true;
    try {
      if (libraries.length && selected.size) {
        ui.setStatus("Saving monitored libraries…", "muted");
        const save = await fetch(`/api/library-monitoring/${encodeURIComponent(connected.connectionId)}`, {
          method: "PUT",
          headers: { ...authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            selectedIds: [...selected],
            serverId: body.serverId || connected.serverId || "",
            serverName: body.serverName || connected.serverName || "",
          }),
        });
        const saved = await save.json().catch(() => ({}));
        if (!save.ok || saved.ok === false) throw new Error(saved.error || "Could not save monitored libraries.");
      }
      await reloadSettingsConfig?.();
      ui.close();
      setMessage(
        selected.size
          ? `Connected ${name} as ${connected.remoteUsername || "the verified account"} and saved ${selected.size} ${selected.size === 1 ? "library" : "libraries"}.`
          : `Connected ${name} as ${connected.remoteUsername || "the verified account"}.`,
        "success",
      );
      await promptInitialServerSyncForNewConnections([connected], known || knownConnectionIds());
    } catch (error) {
      ui.setStatus(error?.message || "Could not save libraries.", "error");
      syncButton();
    } finally {
      ui.setBusy(false);
    }
  });
}

function settingsSessionKey() {
  const user = state.currentUser || {};
  return `${state.token || ""}:${user.activeUser || ""}:${user.username || user.uid || user.email || ""}`;
}

function isSupervisedView() {
  return document.documentElement.classList.contains("supervised-child") && !isUserRoleSession();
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
  const names = monitoredLibraryNames(config, conn.connectionId);
  if (!names.length) return (mon.selectedIds?.length || 0) ? `${mon.selectedIds.length} selected` : "None";
  return names.join(", ");
}

const SERVER_CHEVRON_SVG = '<svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';

function serverSummaryAddress(conn) {
  if (!conn.baseUrl || conn.linkedViaAdmin) return "";
  try {
    const url = new URL(conn.baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return `${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}

export function renderServerSummary(conn, config) {
  const platform = providerDisplayName(conn.provider);
  const label = conn.serverName || platform;
  const shareCount = !conn.linkedViaAdmin && (isPlexMainConnection(conn) || conn.connectionId === "legacy:plex")
    ? plexShareConnections(config, conn.connectionId).length
    : null;
  const identityDetails = [
    serverSummaryAddress(conn),
    conn.provider === "silo" && conn.profileName ? `Profile: ${conn.profileName}` : "",
    conn.provider === "silo" && conn.serverVersion ? `v${conn.serverVersion}` : "",
    shareCount === null ? "" : `${shareCount} connected ${shareCount === 1 ? "share" : "shares"}`,
  ].filter(Boolean).join(" · ");
  const tooltip = formatServerTooltip(config, conn);
  const status = serverStatusBadge(conn, config);
  const plugin = conn.provider === "plex" ? "Automatic notifications"
    : conn.provider === "silo" ? (conn.monitoringViaPrimaryKey ? "Included via API key" : (conn.hasSeparateMonitoringKey || conn.hasMonitoringKey ? "Configured" : "Not configured"))
    : conn.linkedViaAdmin ? "" : serverPluginLabel(conn.connectionId);
  const providerIcon = platformIconMarkup(conn.provider, "user-card-server-icon");
  return `
    <span class="media-server-card-provider" ${platform === label ? 'aria-hidden="true"' : `role="img" aria-label="${escapeAttribute(platform)}"`} title="${escapeAttribute(platform)}">${providerIcon}</span>
    <span class="media-server-card-identity">
      <span class="media-server-card-name" title="${escapeAttribute(tooltip)}">${escapeHtml(label)}</span>
      ${identityDetails ? `<span class="media-server-card-meta"><span class="media-server-card-address">${escapeHtml(identityDetails)}</span></span>` : ""}
    </span>
    <span class="media-server-card-plugin"${conn.provider === "plex" || conn.provider === "silo" || !plugin ? "" : ` data-media-server-plugin="${escapeAttribute(conn.connectionId)}"`}>${escapeHtml(plugin)}</span>
    <span class="media-server-card-state"><span class="status-dot ${status.tone}">${escapeHtml(status.label)}</span></span>
    ${SERVER_CHEVRON_SVG}`;
}

function siloWritebackInfo(conn) {
  const raw = conn?.raw || {};
  const meta = raw.connection || {};
  const configured = Boolean(conn?.writebackConfigured ?? raw.writebackConfigured ?? meta.writebackConfigured);
  return {
    configured,
    mode: conn?.writebackMode ?? raw.writebackMode ?? meta.writebackMode ?? null,
    webhookConnectionId: conn?.writebackWebhookConnectionId ?? raw.writebackWebhookConnectionId ?? meta.writebackWebhookConnectionId ?? null,
    externalUserId: conn?.writebackExternalUserId ?? raw.writebackExternalUserId ?? meta.writebackExternalUserId ?? null,
    provisionedAt: conn?.writebackProvisionedAt ?? raw.writebackProvisionedAt ?? meta.writebackProvisionedAt ?? null,
    lastVerifiedAt: conn?.writebackLastVerifiedAt ?? raw.writebackLastVerifiedAt ?? meta.writebackLastVerifiedAt ?? null,
    lastError: conn?.writebackLastError ?? raw.writebackLastError ?? meta.writebackLastError ?? null,
  };
}

export function renderServerConnectionRows(conn, config) {
  const libs = librarySummaryText(conn, config);
  const shares = isPlexMainConnection(conn) ? plexSharesLines(config, conn.connectionId) : [];
  const address = conn.linkedViaAdmin ? "" : conn.baseUrl;
  const wb = conn.provider === "silo" ? siloWritebackInfo(conn) : null;
  const wbLabel = wb ? (wb.configured && wb.mode === "auto" ? "Auto-configured" : (wb.configured && wb.mode === "manual" ? "Manual webhook configured" : "Not configured (read-only)")) : "";
  const siloRows = conn.provider === "silo" ? `
    ${conn.profileName || conn.serverVersion ? `<div class="link-row"><span class="link-provider">Profile</span><span class="link-remote">${escapeHtml([conn.profileName, conn.serverVersion ? `Silo v${conn.serverVersion}` : ""].filter(Boolean).join(" · "))}</span></div>` : ""}
    <div class="link-row"><span class="link-provider">Monitoring key</span><span class="link-remote">${conn.monitoringViaPrimaryKey ? "Included via API key" : (conn.hasSeparateMonitoringKey || conn.hasMonitoringKey ? "Configured" : "Not configured")}</span></div>
    <div class="link-row"><span class="link-provider">Outbound writeback</span><span class="link-remote">${escapeHtml(wbLabel)}${wb.lastError ? `<span class="link-server">${escapeHtml(wb.lastError)}</span>` : ""}</span>${conn.linkedViaAdmin ? "" : '<button type="button" class="link-button" data-silo-writeback-configure>Configure</button>'}</div>` : "";
  return `
    <div class="link-row">
      <span class="link-provider">${serviceIconMarkup(conn.provider)}${escapeHtml(providerDisplayName(conn.provider))}</span>
      <span class="link-remote">${escapeHtml(conn.remoteUsername || conn.serverName || providerDisplayName(conn.provider))}${address ? `<span class="link-server">${escapeHtml(address)}</span>` : ""}</span>
      <span class="user-card-meta">${escapeHtml(connectionOwnershipTag(conn))}</span>
    </div>
    ${siloRows}
    ${libs ? `<div class="link-row"><span class="link-provider">Libraries</span><span class="link-remote">${escapeHtml(libs)}</span></div>` : ""}
    ${shares.length ? `<div class="link-row"><span class="link-provider">Plex shares</span><span class="link-remote">${shares.map((item) => `<span class="server-editor-share-line">${escapeHtml(item)}</span>`).join("")}</span></div>` : ""}`;
}

// Marks Emby/Jellyfin cards with a Plugin & webhook section, so legacy Webhooks
// links (settings-shell.js) can open the first one.
function webhookSectionAttr(conn) {
  return conn.provider !== "plex" && serverPluginSectionVisible(conn) ? " data-webhook-section" : "";
}

/** One collapsible row per server, with the editor mounted on demand. */
function renderServerCard(conn, config) {
  const idAttr = escapeAttribute(conn.connectionId);
  return `
    <div class="settings-row" data-server-row="${idAttr}">
      <div class="settings-row-main">
        <article class="glass-panel p-section settings-card tool-section-card media-server-card" data-connection-id="${idAttr}" data-provider="${escapeAttribute(conn.provider)}"${webhookSectionAttr(conn)}>
          <details class="user-card-details" data-server-details="${idAttr}">
            <summary class="user-card-head user-card-summary">${renderServerSummary(conn, config)}</summary>
            <div class="media-server-card-body" data-server-editor-host></div>
          </details>
        </article>
      </div>
    </div>`;
}

export function renderUnifiedMediaServers() {
  const list = document.querySelector("#mediaServersList");
  const addButton = document.querySelector("#addMediaServerBtn");
  if (!list) return;
  const supervised = isSupervisedView();
  if (!supervised && document.querySelector("#serverInitialSyncBannerHost")) void loadRouteModule("server-initial-sync").then((mod) => mod?.refreshInitialServerSyncBanner?.({ reloadConfig: () => reloadSettingsConfig?.(), onToast: (message, tone) => setMessage(message, tone) }));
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
      if (target?.closest("[data-add-first-server]")) openAddServerPicker();
    });
    // Each server row mounts its editor the first time it opens and unmounts when it closes.
    list.addEventListener("toggle", (event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement) || !details.dataset.serverDetails) return;
      if (details.open) mountServerEditor(details.dataset.serverDetails, details);
      else details.querySelector("[data-server-editor-host]")?.replaceChildren();
    }, true);
  }

  const session = settingsSessionKey();
  if (renderedServerSession !== session) {
    list.replaceChildren();
    renderedServerSession = session;
  }
  const config = state.savedConfig || {};
  // A connected Plex share has no card of its own; the main Plex card lists it.
  const connections = listConfiguredConnections(config).filter((conn) => !isPlexShareConnection(conn));
  if (!connections.length) {
    list.innerHTML = `
      <div class="media-servers-empty">
        <p class="media-servers-empty-title">No media servers connected yet</p>
        <p class="media-servers-empty-copy">Connect your Plex, Emby, Jellyfin, or Silo servers to synchronize watch history, ratings, and Up Next queues.</p>
        ${supervised ? "" : `<button type="button" class="button-primary sync-action-btn sync-tool-button" data-add-first-server>+ Add Media Server</button>`}
      </div>
    `;
    return;
  }

  list.querySelector(":scope > .media-servers-empty")?.remove();
  // Configuration refreshes also run after library saves. Keep open editors in
  // place so those updates do not discard other form changes or close a row.
  const rows = new Map(Array.from(list.children, (row) => [row.dataset.serverRow, row]));
  connections.forEach((conn, index) => {
    const existing = rows.get(conn.connectionId);
    const position = list.children[index];
    if (!existing) {
      const markup = renderServerCard(conn, config);
      if (position) position.insertAdjacentHTML("beforebegin", markup);
      else list.insertAdjacentHTML("beforeend", markup);
      return;
    }
    if (existing !== position) list.insertBefore(existing, position || null);
    existing.querySelector("summary").innerHTML = renderServerSummary(conn, config);
    existing.querySelector(".media-server-card")?.toggleAttribute?.("data-webhook-section", Boolean(webhookSectionAttr(conn)));
    const connectionRows = existing.querySelector("[data-server-connection-rows]");
    if (connectionRows) connectionRows.innerHTML = renderServerConnectionRows(conn, config);
    rows.delete(conn.connectionId);
  });
  rows.forEach((row) => row.remove());
}

async function testConnectionById(provider, connectionId, overrides = {}, { onProfiles, onVerified } = {}) {
  const payload = {
    type: provider,
    provider,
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
    if (provider === "silo") {
      if (body.needsProfileSelection && Array.isArray(body.profiles)) {
        onProfiles?.(body.profiles);
        return `✔ ${body.detail || "API key verified — choose a Silo profile and click Connect Silo"}`;
      }
      onVerified?.(body);
      const parts = [
        body.serverName || "Silo",
        body.profileName ? `profile ${body.profileName}` : "",
        body.serverVersion ? `v${body.serverVersion}` : "",
        body.hasMonitoringKey
          ? (body.monitoringOk === false ? "monitoring key check failed" : (body.monitoringViaPrimaryKey ? "monitoring included via API key" : "monitoring key OK"))
          : "no monitoring key",
      ].filter(Boolean);
      const wbNote = body.writebackAutoAvailable === true
        ? " · auto writeback ready"
        : body.writebackAutoAvailable === false && body.writebackCheckReason === "forbidden"
          ? " · manual webhook needed for writeback"
          : "";
      return `✔ ${body.detail || parts.join(" · ")}${wbNote}${body.elapsedMs ? ` in ${body.elapsedMs}ms` : ""}`;
    }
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

export function renderPlexServerPicker(ui, flowId, account, servers = []) {
  const fields = ui.dialog.querySelector(".settings-modal-fields");
  if (!fields) throw new Error("Plex server selection is unavailable");
  if (!servers.length) throw new Error("This Plex account has no accessible media servers.");

  // Decision 19: servers and their libraries are chosen together. Re-authenticate
  // pre-ticks connected servers with their current libraries.
  const reauth = plexPickerIsReauth(servers);
  const ticks = plexPickerInitialTicks(servers);
  ui.setStatus(reauth
    ? "Plex account verified. Your connected servers and libraries are ticked."
    : "Plex account verified. Choose the servers and libraries Plekt monitors.", "success");
  setModalHelpHtml(ui, plexLibraryPickerGuide());
  fields.innerHTML = `
    <div class="plex-account-summary">
      <b>${escapeHtml(account?.username || "Plex account")}</b>
      <span>${reauth
        ? "Check the servers and libraries Plekt monitors, then save to refresh the sign-in for all your Plex servers. Unticking every library of a server keeps it connected with nothing monitored."
        : "Tick the libraries Plekt should monitor. Ticking a library on a server connects that server."}</span>
    </div>
    <div class="plex-picker-servers" role="group" aria-label="Plex servers and libraries">
      ${servers.map((server) => `
        <section class="plex-share-group plex-picker-server" data-plex-picker-server="${escapeAttribute(server.machineIdentifier)}">
          <header class="plex-share-group-head">
            <div class="plex-share-group-titles">
              <h4 class="plex-share-group-title">${escapeHtml(server.name || "Plex Media Server")}</h4>
              <span class="plex-share-group-meta">${escapeHtml(server.owned ? "Owned" : (server.ownerName ? `Shared by ${server.ownerName}` : "Shared"))}</span>
            </div>
            ${server.alreadyConnected ? `<span class="status-dot status-ready">Connected</span>` : ""}
          </header>
          ${plexLibraryChecklistHtml(server, { checkAttr: "data-plex-picker-library", selected: ticks.get(server.machineIdentifier) })}
        </section>
      `).join("")}
    </div>
    <div class="plex-server-picker-actions">
      <button type="button" class="button-primary" data-plex-connect-selected disabled></button>
    </div>
  `;

  const submitBtn = fields.querySelector("[data-plex-connect-selected]");
  const syncButton = () => {
    const saveState = plexPickerSaveState(servers, ticks);
    submitBtn.disabled = !saveState.enabled;
    submitBtn.textContent = saveState.label;
  };
  fields.querySelectorAll("[data-plex-picker-library]").forEach((input) => input.addEventListener("change", () => {
    const id = input.closest("[data-plex-picker-server]")?.dataset.plexPickerServer;
    const set = ticks.get(id);
    if (!set) return;
    if (input.checked) set.add(String(input.value));
    else set.delete(String(input.value));
    syncButton();
  }));
  syncButton();

  submitBtn.addEventListener("click", async () => {
    const selections = plexPickerSelections(servers, ticks);
    const known = knownConnectionIds();
    ui.setBusy(true);
    submitBtn.disabled = true;
    ui.setStatus(reauth ? "Saving and refreshing your Plex sign-in…" : "Verifying the selected Plex servers…", "muted");
    try {
      const response = await fetch(`/api/media-auth/plex/${encodeURIComponent(flowId)}/server`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ selections }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || "Plex server verification failed");
      await reloadSettingsConfig?.();
      ui.close();
      const count = Array.isArray(body.connections) ? body.connections.length : 1;
      const who = body.connection?.remoteUsername || account?.username || "the verified account";
      setMessage(
        reauth
          ? `Plex sign-in refreshed as ${who}.`
          : count > 1 ? `Connected ${count} Plex servers as ${who}.` : `Connected Plex (${body.connection?.serverName || "server"}) as ${who}.`,
        "success",
      );
      if (!reauth) {
        const added = (Array.isArray(body.connections) && body.connections.length
          ? body.connections
          : (body.connection ? [body.connection] : []))
          .map(withConnectionId)
          .filter(Boolean);
        await promptInitialServerSyncForNewConnections(added, known);
      }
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
      renderPlexServerPicker(ui, start.flowId, body.account, body.servers);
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

export async function loginEmbyLikeAccount(ui, provider, values = ui.collect(), reconnect = false) {
  const known = knownConnectionIds();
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
  const connected = withConnectionId(body.connection);
  if (reconnect || !connected) {
    ui.close();
    setMessage(`Connected ${name} as ${body.connection?.remoteUsername || "the verified account"}.`, "success");
    return;
  }
  await renderEmbyLikeLibraryPicker(ui, connected, { known });
}

export async function connectJellyfinAccount(ui, reconnect = false) {
  const known = knownConnectionIds();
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
      throw new Error("Quick Connect is disabled. Enter the fallback username and password under Optional manual credential setup, then choose Connect Jellyfin again.");
    }
    return loginEmbyLikeAccount(ui, "jellyfin", values, reconnect);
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
      if (!flowActive()) return;
      const connected = withConnectionId(body.connection);
      if (reconnect || !connected) {
        ui.close();
        setMessage(`Connected Jellyfin as ${body.connection?.remoteUsername || "the verified account"}.`, "success");
        return;
      }
      await renderEmbyLikeLibraryPicker(ui, connected, { known });
      return;
    }
  }
  if (flowActive()) throw new Error("Jellyfin Quick Connect expired. Start again.");
}

// One Plex account per Plekt user: once Plex is connected it leaves this list,
// and other servers on the account are added from the Plex server's libraries.
export function addServerItems(config = state.savedConfig) {
  return plexAccountConnected(config) ? ADD_SERVER_ITEMS.filter((item) => item.id !== "plex") : ADD_SERVER_ITEMS;
}

// Re-authenticate has no manual fields, so its help explains the sign-in
// rather than how to find a Plex URL and token.
export const PLEX_REAUTH_HELP_HTML = `
  <p class="tool-accordion-desc">Choose <b>Connect Plex account</b> and sign in with the Plex account that is already connected. Plekt supports one Plex account per Plekt user.</p>
  <p class="tool-accordion-desc">After you sign in, every server on the account is listed with its libraries. Your connected servers and libraries are ticked; change them if you like, then save to refresh the sign-in for all of them.</p>
  <p class="tool-accordion-desc">If the sign-in window does not open, allow pop-ups for Plekt and try again.</p>
`;

// Plex setup dialog mode (decisions 12 and 16): "manual_and_account" for a
// first Plex connection, "account_only" once Plex is connected (Re-authenticate
// signs in with the Plex account only), and "manual" when media account
// sign-in is disabled, where the manual URL and token is the only way in.
export function plexSetupMode(config = state.savedConfig) {
  if (!config?.mediaAuthEnabled) return "manual";
  return plexAccountConnected(config) ? "account_only" : "manual_and_account";
}

export function openAddServerPicker() {
  openSettingsPickerModal({
    title: "Add Media Server",
    intro: plexAccountConnected()
      ? "Choose a platform to add a server. To add another Plex server, tick its libraries in your Plex server's Configure."
      : "Choose a platform to add a server. You can connect multiple servers of the same platform.",
    items: addServerItems(),
    onPick: (provider) => openAddServerModal(provider),
  });
}

function populateSiloProfilePicker(ui, profiles = [], preferredId = "") {
  const dialog = ui?.dialog;
  if (!dialog || !Array.isArray(profiles) || !profiles.length) return;
  const row = dialog.querySelector('[data-field-key="profileId"]');
  const select = dialog.querySelector('[data-modal-field="profileId"]');
  if (!row || !select) return;
  const defaultId = (preferredId && profiles.some((p) => p.id === preferredId) && preferredId)
    || profiles.find((p) => p.isPrimary)?.id
    || profiles[0]?.id
    || "";
  select.innerHTML = profiles.map((p) => {
    const label = `${p.name || p.id}${p.isPrimary ? " (Primary)" : ""}`;
    return `<option value="${escapeAttribute(p.id)}"${p.id === defaultId ? " selected" : ""}>${escapeHtml(label)}</option>`;
  }).join("");
  select.value = defaultId;
  row.hidden = false;
  row.classList.remove("hidden");
}

export async function connectSiloServer(values = {}, { existingConn = null, ui = null } = {}) {
  const known = knownConnectionIds();
  const sessionKey = settingsSessionKey();
  const isReconnect = Boolean(existingConn?.connectionId);
  if (!values.url) throw new Error("Enter your Silo server URL.");
  if (!isReconnect && !values.apiKey) throw new Error("Enter your Silo API key.");
  const selectedLibraryIds = Array.isArray(values.selectedLibraryIds) ? values.selectedLibraryIds : null;
  const syncPreset = String(values.syncPreset || "").trim();
  const webhookUrl = String(values.webhookUrl || "").trim();
  const externalUserId = String(values.externalUserId || "").trim();
  const payload = {
    url: values.url,
    ...(values.apiKey ? { apiKey: values.apiKey } : {}),
    ...(values.profileId ? { profileId: values.profileId } : {}),
    ...(values.monitoringApiKey ? { monitoringApiKey: values.monitoringApiKey } : {}),
    ...(values.clearMonitoringKey ? { clearMonitoringKey: true } : {}),
    ...(values.serverName ? { serverName: values.serverName } : {}),
    ...(syncPreset ? { syncPreset } : {}),
    ...(typeof values.fastLocal === "boolean" ? { fastLocal: values.fastLocal } : {}),
    ...(selectedLibraryIds !== null ? { selectedLibraryIds } : {}),
    ...(webhookUrl ? { webhookUrl } : {}),
    ...(externalUserId ? { externalUserId } : {}),
    ...(isReconnect ? { connectionId: existingConn.connectionId } : {}),
  };
  const response = await fetch("/api/media-auth/silo/connect", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (settingsSessionKey() !== sessionKey) return false;
  if (response.status === 400 && body.code === "SILO_PROFILE_REQUIRED" && Array.isArray(body.profiles)) {
    populateSiloProfilePicker(ui, body.profiles, values.profileId || "");
    ui?.setStatus?.("API key verified — choose a Silo profile and click Connect Silo", "success");
    return false;
  }
  if (!response.ok || !body.ok) throw new Error(body.error || "Could not connect Silo server.");
  await reloadSettingsConfig?.();
  if (settingsSessionKey() !== sessionKey) return false;
  const serverLabel = body.connection?.serverName || "Silo";
  const profileName = body.profile?.profileName || body.connection?.profileName || "";
  const libCount = selectedLibraryIds ? selectedLibraryIds.length : null;
  const libSummary = libCount === null
    ? ""
    : (libCount === 0
      ? " No libraries selected (monitoring paused)."
      : ` Monitoring ${libCount} ${libCount === 1 ? "library" : "libraries"}.`);
  const needsWriteback = !webhookUrl && Boolean(body.writeback?.fallbackToManual) && ["bidirectional", "destination_only", ""].includes(syncPreset);
  const writebackNote = body.writeback?.configured
    ? " Outbound writeback configured."
    : needsWriteback
      ? " Outbound writeback needs a manual Webhook Sync URL (open Outbound writeback → Configure on the server card)."
      : "";
  setMessage(
    isReconnect
      ? `Updated ${serverLabel}${profileName ? ` (${profileName})` : ""}.`
      : `Connected ${serverLabel}${profileName ? ` as profile ${profileName}` : ""}.${libSummary}${writebackNote}`,
    "success",
  );
  const connected = withConnectionId(body.connection);
  if (!isReconnect && connected) {
    setTimeout(() => {
      if (settingsSessionKey() === sessionKey) void promptInitialServerSyncForNewConnections([connected], known);
    }, 0);
  }
  return body;
}

export function openAddServerModal(provider, { existingBaseUrl = "", existingConn = null } = {}) {
  const normalized = String(provider || "").toLowerCase();
  const label = providerDisplayName(normalized);
  if (normalized === "silo") {
    const isReconnect = Boolean(existingConn?.connectionId);
    const hasSeparateMonitoringKey = Boolean(existingConn?.hasSeparateMonitoringKey);
    const monitoringViaPrimaryKey = Boolean(existingConn?.monitoringViaPrimaryKey);
    // getRandomValues is available on local HTTP installs as well as on HTTPS.
    const externalUserIdBytes = !isReconnect
      ? globalThis.crypto?.getRandomValues?.(new Uint8Array(16))
      : null;
    const defaultExternalUserId = externalUserIdBytes
      ? `plekt:${Array.from(externalUserIdBytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
      : "";
    const fields = [
      { key: "url", label: "Server URL", type: "url", value: existingBaseUrl || existingConn?.baseUrl || "", placeholder: "http://192.168.1.50:8080", help: "Address of your Silo server." },
      { key: "apiKey", label: "API key", type: "password", secret: true, configured: isReconnect && Boolean(existingConn?.raw?.hasApiKey ?? existingConn?.configured), placeholder: "catalog:read, watch:read, admin:monitor:read, watch:write", help: "Include admin:monitor:read (and watch:write for auto writeback)." },
      {
        key: "profileId",
        label: "Select Silo user / profile",
        type: "select",
        value: existingConn?.profileId || "",
        options: existingConn?.profileId
          ? [{ value: existingConn.profileId, label: existingConn.profileName || existingConn.profileId }]
          : [],
        help: "Target Silo profile for this connection.",
      },
      ...(!isReconnect ? [
        { key: "webhookUrl", label: "Outbound Writeback Webhook URL", type: "password", secret: true, placeholder: "Paste Jellyfin webhook URL from Silo", help: "Required for two-way sync: in Silo Settings → Webhook Sync, create a Jellyfin connection and paste its URL." },
        { key: "externalUserId", label: "External User ID", type: "text", value: defaultExternalUserId, placeholder: defaultExternalUserId, help: "Required: map this ID to your profile under that Webhook Sync connection in Silo." },
        { key: "serverName", label: "Display name", type: "text", optionalGroup: true, value: "", placeholder: "Silo", help: "Name shown in Plekt." },
        { key: "syncPreset", label: "Sync role", type: "select", optionalGroup: true, value: "bidirectional", options: SYNC_ROLE_OPTIONS, help: "Sync direction for this server." },
        { key: "fastLocal", label: "Fast Local-Network Sync", type: "checkbox", optionalGroup: true, value: false, help: "Skip bulk-sync delays on LAN." },
      ] : []),
      { key: "monitoringApiKey", label: "Separate Monitoring key", type: "password", secret: true, optional: true, optionalGroup: !isReconnect, configured: isReconnect && hasSeparateMonitoringKey, placeholder: monitoringViaPrimaryKey ? "Included via main API key" : "Only if main key lacks admin:monitor:read", help: "Only needed if your main API key lacks admin:monitor:read." },
      ...(isReconnect && hasSeparateMonitoringKey ? [{ key: "clearMonitoringKey", label: "Clear saved monitoring key", type: "checkbox", value: false, help: "Remove the stored admin:monitor:read key from this connection." }] : []),
    ];

    const siloSetup = { ready: false, signature: "", selectedIds: new Set(), libraries: [], needsManualWebhook: false };
    const syncNeedsWriteback = (preset) => ["bidirectional", "destination_only", ""].includes(String(preset || "bidirectional").trim());
    const credentialSignature = (values = {}) => [
      String(values.url || "").trim(),
      String(values.apiKey || "").trim(),
      String(values.profileId || "").trim(),
      String(values.monitoringApiKey || "").trim(),
    ].join("|");

    let modalUi = null;
    const setFieldVisible = (key, visible) => {
      const row = modalUi?.dialog?.querySelector(`[data-field-key="${key}"]`);
      if (!row) return;
      row.hidden = !visible;
      row.classList.toggle("hidden", !visible);
    };
    const setSetupOptionsVisible = (visible, { showManualWebhook = false, writebackBannerHtml = "" } = {}) => {
      if (!modalUi?.dialog) return;
      setFieldVisible("siloLibraries", visible);
      setFieldVisible("webhookUrl", visible && showManualWebhook);
      setFieldVisible("externalUserId", visible && showManualWebhook);
      const wbBanner = modalUi.dialog.querySelector("[data-silo-writeback-banner]");
      if (wbBanner) {
        const showBanner = visible && !showManualWebhook && Boolean(writebackBannerHtml);
        wbBanner.innerHTML = showBanner ? writebackBannerHtml : "";
        wbBanner.hidden = !showBanner;
        wbBanner.classList.toggle("hidden", !showBanner);
      }
    };
    const renderLibrariesChecklist = (libraries = []) => {
      const listHost = modalUi?.dialog?.querySelector("[data-silo-add-libraries-list]");
      if (!listHost) return;
      const validIds = new Set(libraries.map((lib) => String(lib.id)));
      for (const id of [...siloSetup.selectedIds]) {
        if (!validIds.has(id)) siloSetup.selectedIds.delete(id);
      }
      if (!libraries.length) {
        listHost.innerHTML = `<p class="muted-copy">No video libraries were returned by Silo for this profile.</p>`;
        return;
      }
      listHost.innerHTML = `<div class="library-monitoring-checklist" role="group" aria-label="Silo monitored libraries">${libraries.map((lib) => {
        const checked = siloSetup.selectedIds.has(String(lib.id));
        const subtitle = formatLibraryDisambiguator(lib);
        return `
          <label class="library-monitoring-item">
            <input type="checkbox" data-silo-add-library value="${escapeAttribute(lib.id)}" ${checked ? "checked" : ""} />
            <span class="library-monitoring-item-copy">
              <span class="library-monitoring-item-name">${escapeHtml(lib.name)}</span>
              <span class="library-monitoring-item-meta">${escapeHtml(subtitle)}</span>
            </span>
          </label>
        `;
      }).join("")}</div>`;
      listHost.querySelectorAll("[data-silo-add-library]").forEach((checkbox) => {
        checkbox.addEventListener("change", () => {
          const id = String(checkbox.value || "");
          if (checkbox.checked) siloSetup.selectedIds.add(id);
          else siloSetup.selectedIds.delete(id);
        });
      });
    };
    const applyVerifiedBody = (body, values) => {
      if (isReconnect) return;
      const libs = Array.isArray(body?.libraries) ? body.libraries : [];
      siloSetup.libraries = libs;
      siloSetup.ready = true;
      siloSetup.signature = credentialSignature(values);
      const nameInput = modalUi?.dialog?.querySelector('[data-modal-field="serverName"]');
      if (nameInput && !nameInput.value.trim() && body?.serverName) {
        nameInput.value = body.serverName;
      }
      const needsManualWebhook = body?.writebackAutoAvailable === false && body?.writebackCheckReason === "forbidden";
      siloSetup.needsManualWebhook = needsManualWebhook;
      const showManualNow = needsManualWebhook && syncNeedsWriteback(modalUi?.collect?.().syncPreset);
      let writebackBannerHtml = "";
      if (body?.writebackAutoAvailable === true) {
        writebackBannerHtml = `<span class="status-dot status-ready">Outbound writeback</span><span>This key supports automatic Webhook Sync — Plekt will configure it automatically when you connect.</span>`;
      } else if (body?.writebackAutoAvailable === false && body?.writebackCheckReason !== "forbidden") {
        writebackBannerHtml = `<span class="status-dot status-muted">Outbound writeback unavailable</span><span>Silo Webhook Sync is not enabled on this server (inbound sync only).</span>`;
      }
      renderLibrariesChecklist(libs);
      setSetupOptionsVisible(true, { showManualWebhook: showManualNow, writebackBannerHtml });
    };
    const probeSiloSetup = async (values, ui) => {
      let sawProfiles = false;
      let verifiedBody = null;
      const msg = await testConnectionById("silo", isReconnect ? existingConn.connectionId : "", {
        url: values.url,
        ...(values.apiKey ? { apiKey: values.apiKey } : {}),
        ...(values.profileId ? { profileId: values.profileId } : {}),
        ...(values.monitoringApiKey ? { monitoringApiKey: values.monitoringApiKey } : {}),
      }, {
        onProfiles: (profiles) => {
          sawProfiles = true;
          populateSiloProfilePicker(ui, profiles, values.profileId || "");
        },
        onVerified: (body) => {
          verifiedBody = body;
          applyVerifiedBody(body, values);
        },
      });
      if (!isReconnect && sawProfiles) {
        const nextValues = ui.collect();
        if (nextValues.profileId) {
          const secondMsg = await testConnectionById("silo", "", {
            url: nextValues.url,
            ...(nextValues.apiKey ? { apiKey: nextValues.apiKey } : {}),
            profileId: nextValues.profileId,
            ...(nextValues.monitoringApiKey ? { monitoringApiKey: nextValues.monitoringApiKey } : {}),
          }, {
            onVerified: (body) => {
              verifiedBody = body;
              applyVerifiedBody(body, nextValues);
            },
          });
          return { msg: secondMsg, sawProfiles: true, verifiedBody };
        }
      }
      return { msg, sawProfiles, verifiedBody };
    };

    const setInlineTestBusy = (busy) => {
      const btn = modalUi?.dialog?.querySelector("[data-silo-inline-test]");
      if (btn) btn.disabled = Boolean(busy);
    };
    modalUi = openSettingsEditModal({
      title: isReconnect ? "Reconnect / Update Silo Server" : "Add Silo Server",
      fields,
      optionalFieldsLabel: isReconnect ? "" : "Optional settings",
      saveLabel: isReconnect ? "Update Silo" : "Connect Silo",
      onTest: async (values, ui) => {
        setInlineTestBusy(true);
        try {
          const { msg } = await probeSiloSetup(values, ui);
          return msg;
        } finally {
          setInlineTestBusy(false);
        }
      },
      onSave: async (values, ui) => {
        if (!isReconnect) {
          if (!values.url) throw new Error("Enter your Silo server URL.");
          if (!values.apiKey) throw new Error("Enter your Silo API key.");
          const currentSig = credentialSignature(values);
          if (!siloSetup.ready || siloSetup.signature !== currentSig) {
            setInlineTestBusy(true);
            try {
              const { sawProfiles } = await probeSiloSetup(values, ui);
              ui?.setStatus?.(
                sawProfiles
                  ? "API key verified — choose your Silo profile, outbound writeback, and libraries below, then click Connect Silo."
                  : "API key verified — complete outbound writeback (if shown) and select libraries below, then click Connect Silo.",
                "success",
              );
              return false;
            } finally {
              setInlineTestBusy(false);
            }
          }
          if (siloSetup.needsManualWebhook && syncNeedsWriteback(values.syncPreset)) {
            if (!String(values.webhookUrl || "").trim()) {
              modalUi?.dialog?.querySelector('[data-modal-field="webhookUrl"]')?.focus();
              throw new Error("Enter the Outbound Writeback Webhook URL from Silo Settings → Webhook Sync (or set Sync role to Send only / Monitor only under Optional settings).");
            }
            if (!String(values.externalUserId || "").trim()) {
              modalUi?.dialog?.querySelector('[data-modal-field="externalUserId"]')?.focus();
              throw new Error("Enter the External User ID to map in Silo Settings → Webhook Sync.");
            }
          }
          const selectedLibraryIds = [...siloSetup.selectedIds];
          return connectSiloServer({ ...values, selectedLibraryIds }, { existingConn, ui });
        }
        return connectSiloServer(values, { existingConn, ui });
      },
      helpHtml: isReconnect ? `${siloCredentialGuide()}${savedCredentialNote()}` : siloCredentialGuide(),
    });
    const profileRow = modalUi?.dialog?.querySelector('[data-field-key="profileId"]');
    const profileSelect = modalUi?.dialog?.querySelector('[data-modal-field="profileId"]');
    if (profileRow && !isReconnect) profileRow.classList.add("settings-modal-field--full");
    if (modalUi?.dialog) {
      const fieldsHost = modalUi.dialog.querySelector(".settings-modal-fields");
      const anchorField = isReconnect
        ? (modalUi.dialog.querySelector('[data-field-key="clearMonitoringKey"]')
          || modalUi.dialog.querySelector('[data-field-key="monitoringApiKey"]'))
        : modalUi.dialog.querySelector('[data-field-key="apiKey"]');
      if (fieldsHost && anchorField) {
        const inlineTestRow = document.createElement("div");
        inlineTestRow.className = "silo-inline-test-row settings-modal-field--full";
        inlineTestRow.innerHTML = `
          <button type="button" class="button-primary" data-silo-inline-test>${isReconnect ? "Test Connection" : "Test & Load Libraries"}</button>
          <span class="settings-field-help">${isReconnect ? "Verify the server and API key before saving." : "Verifies your key and loads user selection, writeback status, and libraries below."}</span>
        `;
        anchorField.insertAdjacentElement("afterend", inlineTestRow);
        inlineTestRow.querySelector("[data-silo-inline-test]")?.addEventListener("click", () => {
          modalUi.dialog.querySelector(".settings-modal-test")?.click();
        });
      }
    }
    if (!isReconnect && modalUi?.dialog) {
      modalUi.dialog.classList.add("settings-modal--silo-setup");
      const fieldsHost = modalUi.dialog.querySelector(".settings-modal-fields");
      if (fieldsHost) {
        fieldsHost.classList.add("settings-modal-fields--two-col");
        if (profileRow) {
          const wbBanner = document.createElement("div");
          wbBanner.className = "settings-modal-field settings-modal-field--full silo-writeback-banner hidden";
          wbBanner.dataset.siloWritebackBanner = "";
          wbBanner.hidden = true;
          profileRow.insertAdjacentElement("afterend", wbBanner);
        }
        const libRow = document.createElement("div");
        libRow.className = "settings-modal-field settings-modal-field--full hidden";
        libRow.dataset.fieldKey = "siloLibraries";
        libRow.hidden = true;
        libRow.innerHTML = `
          <span class="settings-modal-field-label">
            <span class="settings-modal-field-title">Monitored libraries</span>
            <span class="settings-field-help">Only checked libraries are monitored. Unchecked and newly created libraries stay ignored.</span>
          </span>
          <div class="settings-modal-field-control" data-silo-add-libraries-list></div>
        `;
        const optionalSection = fieldsHost.querySelector(".settings-modal-optional-fields");
        if (optionalSection) optionalSection.insertAdjacentElement("beforebegin", libRow);
        else fieldsHost.appendChild(libRow);
      }
      setSetupOptionsVisible(false);
    }
    const hideProfilePicker = () => {
      if (profileSelect) profileSelect.innerHTML = "";
      if (profileRow) {
        profileRow.hidden = true;
        profileRow.classList.add("hidden");
      }
    };
    if (!existingConn?.profileId) {
      hideProfilePicker();
    }
    if (!isReconnect && modalUi?.dialog) {
      const invalidateSetup = () => {
        siloSetup.ready = false;
        siloSetup.signature = "";
        siloSetup.needsManualWebhook = false;
        setSetupOptionsVisible(false);
      };
      modalUi.dialog.querySelector('[data-modal-field="syncPreset"]')?.addEventListener("change", (event) => {
        if (!siloSetup.ready || !siloSetup.needsManualWebhook) return;
        const showManual = syncNeedsWriteback(event.target?.value);
        setFieldVisible("webhookUrl", showManual);
        setFieldVisible("externalUserId", showManual);
      });
      ["url", "apiKey"].forEach((key) => {
        modalUi.dialog.querySelector(`[data-modal-field="${key}"]`)?.addEventListener("input", () => {
          hideProfilePicker();
          invalidateSetup();
        });
      });
      modalUi.dialog.querySelector('[data-modal-field="monitoringApiKey"]')?.addEventListener("input", invalidateSetup);
      profileSelect?.addEventListener("change", async () => {
        const nextValues = modalUi.collect();
        if (!nextValues.url || !nextValues.apiKey || !nextValues.profileId) return;
        modalUi.setBusy(true);
        modalUi.setStatus("Loading profile libraries…", "muted");
        try {
          await probeSiloSetup(nextValues, modalUi);
          modalUi.setStatus("Profile libraries loaded — choose your options and libraries below.", "success");
        } catch (error) {
          modalUi.setStatus(`✘ ${error?.message || "Could not load libraries for this profile."}`, "error");
        } finally {
          modalUi.setBusy(false);
        }
      });
    }
    return;
  }
  const accountFlow = Boolean(state.savedConfig?.mediaAuthEnabled);
  const plexAccountFlow = accountFlow && normalized === "plex";
  const embyAccountFlow = accountFlow && normalized === "emby";
  const jellyfinAccountFlow = accountFlow && normalized === "jellyfin";
  const guide = plexAccountFlow
    ? plexAccountGuide()
    : normalized === "plex"
      ? plexCredentialGuide()
      : embyAccountFlow
        ? embyAccountGuide()
        : normalized === "emby"
          ? embyCredentialGuide()
          : jellyfinAccountFlow
            ? jellyfinQuickConnectGuide()
            : jellyfinCredentialGuide();

  let fields = [];
  let leadingAction;
  // Manual Plex URL and token is only the first-time fallback; once Plex is
  // connected, re-authenticating goes through the Plex account only.
  const plexAccountOnly = normalized === "plex" && plexSetupMode(state.savedConfig) === "account_only";
  if (plexAccountOnly) {
    leadingAction = { label: "Connect Plex account", onClick: connectPlexAccount };
  } else if (normalized === "plex") {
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
    if (accountFlow) leadingAction = { label: "Connect Emby", onClick: (ui) => loginEmbyLikeAccount(ui, "emby", ui.collect(), Boolean(existingConn)) };
  } else if (normalized === "jellyfin") {
    fields = [
      { key: "baseUrl", label: "Server URL", type: "url", value: existingBaseUrl, placeholder: "http://127.0.0.1:8096", help: "Address Plekt uses to reach Jellyfin." },
      { key: "accountUsername", label: "Fallback username", value: "", autocomplete: "username", optional: true, help: "Only used if Quick Connect is disabled.", optionalGroup: true },
      { key: "accountPassword", label: "Fallback password", secret: true, value: "", autocomplete: "current-password", placeholder: "Not stored by Plekt", optional: true, optionalGroup: true },
      { key: "apiKey", label: "API Key", secret: true, placeholder: "Jellyfin API key", optionalGroup: true },
      { key: "userId", label: "User ID", value: "", help: "The Jellyfin user whose playstate is synchronized.", optionalGroup: true },
    ];
    if (accountFlow) leadingAction = { label: "Connect Jellyfin", onClick: ui => connectJellyfinAccount(ui, Boolean(existingConn)) };
  } else {
    return;
  }

  if (plexAccountOnly) {
    openSettingsEditModal({
      title: "Re-authenticate Plex",
      fields,
      leadingAction,
      hideSave: true,
      helpHtml: PLEX_REAUTH_HELP_HTML,
    });
    return;
  }

  openSettingsEditModal({
    title: `Add ${label} Server`,
    fields,
    leadingAction,
    optionalFieldsLabel: accountFlow ? "Optional manual credential setup" : "",
    optionalHelpHtml: plexAccountFlow
      ? `${plexCredentialGuide()}${savedCredentialNote()}`
      : embyAccountFlow
        ? `${embyCredentialGuide()}${savedCredentialNote()}`
        : jellyfinAccountFlow
          ? `${jellyfinCredentialGuide()}${savedCredentialNote()}`
          : "",
    saveLabel: "Save manual credentials",
    onTest: (values) => testConnectionById(normalized, "", {
      url: values.baseUrl,
      token: normalized === "plex" ? values.token : values.apiKey,
    }),
    onSave: async (values) => {
      const known = knownConnectionIds();
      const session = settingsSessionKey();
      if (normalized === "plex") {
        if (!values.baseUrl || !values.token) throw new Error("Use Connect Plex account above, or enter a manual Server URL and token.");
        await saveLegacyServiceConfig?.("plex", { baseUrl: values.baseUrl, token: values.token, username: values.username, disabled: false, authMode: "manual" });
      } else {
        if (!values.baseUrl || !values.apiKey) throw new Error(`Use Connect ${label} above, or enter a manual Server URL and API key.`);
        await saveLegacyServiceConfig?.(normalized, { baseUrl: values.baseUrl, apiKey: values.apiKey, userId: values.userId, disabled: false, authMode: "manual" });
      }
      setTimeout(() => {
        if (existingConn || session !== settingsSessionKey()) return;
        const added = listConfiguredConnections(state.savedConfig).filter(c => c.provider === normalized);
        void promptInitialServerSyncForNewConnections(added, known);
      }, 0);
    },
    helpHtml: (plexAccountFlow || embyAccountFlow || jellyfinAccountFlow)
      ? `${guide}`
      : `${guide}${savedCredentialNote()}`,
  });
}

function serverDetailsElement(connectionId) {
  return document.querySelector(`details[data-server-details="${CSS.escape(connectionId)}"]`);
}

/** Expands the server row, or opens its editor in guided setup. */
export function openServerEditor(connectionId) {
  const details = serverDetailsElement(connectionId);
  const visibleRow = details && !details.closest(".hidden, [hidden]") ? details : null;
  if (visibleRow) visibleRow.open = true;
  mountServerEditor(connectionId, visibleRow);
}

// The guided setup wizard mounts the same editor with { onboarding: true }: its
// webhook/plugin section is left out (the wizard's Plugins step owns it)
// and its monitored-libraries checklist offers Select all beside Save libraries.
export function mountServerEditor(connectionId, details, { onboarding = false } = {}) {
  const inline = Boolean(details);
  const host = inline ? details.querySelector("[data-server-editor-host]") : document.body;
  if (!host || host.querySelector(":scope > .server-editor-inline")) return;
  const config = state.savedConfig || {};
  const conn = findConnection(config, connectionId);
  if (!conn) return;
  if (!inline) {
    for (const overlay of document.querySelectorAll(".settings-modal-overlay")) overlay._settingsClose?.();
  }

  const opener = document.activeElement;
  const label = formatServerLabel(config, conn);
  const platformLabel = providerDisplayName(conn.provider);
  const readOnly = Boolean(conn.linkedViaAdmin);
  const supervised = isSupervisedView();
  const isSilo = conn.provider === "silo";
  const caps = conn.capabilities || {};
  const supportsWatchedSync = isSilo ? Boolean(caps.watchedSync) : true;
  const supportsHistoryImport = isSilo && Boolean(caps.historyExportImport);
  const supportsHistoricalSync = conn.provider === "plex" && caps.historicalWatchedSync !== false;
  const supportsUpNextMirror = !isSilo;
  const supportsSeerrCheck = !isSilo;
  const supportsWatchlistSync = conn.provider === "plex";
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
  overlay.className = inline ? "server-editor-inline" : "edit-dialog-overlay settings-modal-overlay";
  const sectionOpen = inline ? "" : " open";
  overlay.innerHTML = `
    <div class="server-editor-panel${inline ? "" : " edit-dialog settings-modal server-editor-modal"}" ${inline ? 'role="region"' : 'role="dialog" aria-modal="true"'} aria-label="Configure ${escapeAttribute(label)}">
      ${inline ? "" : `
      <header class="settings-modal-head">
        <h3>${escapeHtml(label)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>`}
      <div class="server-editor-body${inline ? "" : " settings-modal-body"}">
        <div class="user-setup-links">
          <p class="message server-editor-status" role="status" aria-live="polite" data-tone="muted"></p>
          <div class="setup-group">
            <div class="setup-group-head">
              <b>Connection</b>
              ${readOnly ? `<span>${linkedConnectionCardNote(conn, { supervised })}</span>` : `<button type="button" class="link-button" data-editor-reauth>${isSilo ? "Reconnect / Update keys" : "Re-authenticate"}</button>`}
            </div>
            <div class="link-list" data-server-connection-rows>${renderServerConnectionRows(conn, config)}</div>
          </div>
        </div>

        <div class="server-editor-sections">
        ${!onboarding && conn.provider === "plex" ? renderServerPluginSection(conn, config) : ""}
        ${!readOnly ? `
          <details class="sync-tool-details user-options-details server-editor-box server-editor-box--settings"${sectionOpen}>
          <summary class="accordion-header"><div class="sync-tool-summary-title">${SERVER_CHEVRON_SVG}<b>This server</b></div></summary>
          <div class="server-editor-settings">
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

            ${supportsWatchedSync ? `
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
            </label>` : `<p class="settings-field-help">Ongoing Silo watched-state, progress, playlist, and ratings sync is not enabled yet. You can connect your profile, test the connection, rename this server, and choose monitored libraries now.</p>`}
          </div>

          ${supportsWatchedSync || supportsHistoricalSync || supportsUpNextMirror || supportsSeerrCheck || supportsWatchlistSync ? `
          <div class="server-editor-section server-editor-toggles">
            ${supportsWatchedSync ? `
            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Fast Local-Network Sync</span>
                <span class="settings-field-help">Removes most outbound pacing delays during bulk sync. Only enable when this server is on your trusted local network.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="fastLocal" ${fastLocalChecked ? "checked" : ""} />
              </span>
            </label>` : ""}

            ${supportsHistoricalSync ? `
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

            ${supportsUpNextMirror ? `
            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">${escapeHtml(mirrorLabel)}</span>
                <span class="settings-field-help">${conn.provider === "jellyfin" ? "Aligns Jellyfin Next Up display order with Plekt without hiding items or altering genuine resumes." : `Aligns ${escapeHtml(platformLabel)} Continue Watching display order with Plekt and can hide dismissed, dropped, or finished items without altering genuine resumes.`}</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="upNextMirror" ${mirrorChecked ? "checked" : ""} />
              </span>
            </label>` : ""}

            ${supportsSeerrCheck ? `
            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Include in Seerr "Available" checks</span>
                <span class="settings-field-help">Checks this server's libraries before offering Seerr requests. Defaults off for shared servers.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-editor-field="seerrInclude" ${seerrChecked ? "checked" : ""} />
              </span>
            </label>` : ""}

            ${supportsWatchlistSync ? `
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
          </div>` : ""}
          </div>
          </details>
        ` : ""}

          <details class="sync-tool-details user-options-details server-editor-box server-editor-box--libraries"${sectionOpen}>
            <summary class="accordion-header"><div class="sync-tool-summary-title">${SERVER_CHEVRON_SVG}<b>Libraries</b></div></summary>
            <div class="server-editor-box-body"><div class="settings-modal-field server-editor-libraries server-editor-field-box" data-editor-libraries></div></div>
          </details>
          ${!readOnly && (isPlexMainConnection(conn) || conn.connectionId === "legacy:plex") ? `
          <details class="sync-tool-details user-options-details server-editor-box server-editor-box--shares"${sectionOpen}>
            <summary class="accordion-header"><div class="sync-tool-summary-title">${SERVER_CHEVRON_SVG}<b>Shared Libraries</b></div><span>Other Plex servers on this account. Tick a library to add that server.</span></summary>
            <div class="server-editor-plex-shares" data-editor-plex-shares></div>
          </details>` : ""}
          ${onboarding || conn.provider === "plex" ? "" : renderServerPluginSection(conn, config)}
        </div>
      </div>

      ${readOnly && inline ? "" : `<footer class="server-editor-actions${inline ? "" : " settings-modal-foot"}">
        ${readOnly ? "" : `<button class="button-danger sync-action-btn sync-tool-button server-editor-disconnect" type="button" data-editor-disconnect>Disconnect</button>`}
        <div class="settings-modal-actions">
          ${readOnly ? "" : `<button class="button-ghost sync-action-btn sync-tool-button" type="button" data-editor-test>Test Connection</button>`}
          ${!readOnly && supportsHistoryImport ? `<button class="button-ghost sync-action-btn sync-tool-button" type="button" data-silo-history-import>Import Watch History</button>` : ""}
          ${!readOnly && conn.provider === "plex" ? `<button class="button-ghost sync-action-btn sync-tool-button" type="button" data-editor-test-plex-ws>Test Plex Notifications</button>` : ""}
          <button class="button-ghost sync-action-btn sync-tool-button settings-modal-cancel" type="button">${readOnly ? "Close" : "Cancel"}</button>
          ${readOnly ? "" : `<button class="button-primary sync-action-btn sync-tool-button" type="button" data-editor-save>Save</button>`}
        </div>
      </footer>`}
    </div>
  `;

  const dialog = overlay.querySelector(".server-editor-panel");
  const statusEl = overlay.querySelector(".server-editor-status");
  const setStatus = (text, tone = "muted") => {
    statusEl.textContent = text || "";
    statusEl.dataset.tone = tone;
  };
  const setBusy = (busy) => {
    dialog.querySelectorAll("[data-editor-save], [data-editor-test], [data-editor-test-plex-ws], [data-silo-history-import], [data-silo-writeback-configure], [data-editor-disconnect], [data-editor-reauth]")
      .forEach((btn) => { btn.disabled = busy; });
  };

  const onKeydown = (event) => {
    if (!document.activeElement?.closest(".silo-writeback-overlay")) trapDialogKey(event, overlay, close);
  };
  function close() {
    if (!inline) document.removeEventListener("keydown", onKeydown, true);
    const wasMounted = overlay.isConnected;
    overlay.remove();
    if (inline && wasMounted) {
      details.open = false;
      details.querySelector("summary")?.focus();
    } else if (!inline && opener?.isConnected) {
      opener.focus?.();
    }
  }

  if (!inline) {
    overlay._settingsClose = close;
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", onKeydown, true);
  }
  overlay.querySelector(".settings-modal-close")?.addEventListener("click", close);
  overlay.querySelector(".settings-modal-cancel")?.addEventListener("click", close);

  overlay.querySelector("[data-editor-reauth]")?.addEventListener("click", () => {
    close();
    openAddServerModal(conn.provider, { existingBaseUrl: conn.baseUrl || "", existingConn: conn });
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

  overlay.querySelector("[data-silo-history-import]")?.addEventListener("click", async () => {
    try {
      const mod = await loadRouteModule("silo-history-import");
      mod.openSiloHistoryImportModal({
        connectionId: conn.connectionId,
        connectionLabel: label,
        profileName: conn.profileName || conn.remoteUsername || "",
        serverUrl: conn.baseUrl || "",
        selectedLibraries: monitoredLibraryNames(state.savedConfig || config, conn.connectionId),
      });
    } catch (error) {
      setStatus(error?.message || "Could not open Silo history import.", "error");
    }
  });

  if (isSilo && !readOnly) {
    overlay.addEventListener("click", async (event) => {
      const btn = event.target instanceof Element ? event.target.closest("[data-silo-writeback-configure]") : null;
      if (!btn) return;
      const currentConfig = state.savedConfig || config;
      const liveConn = findConnection(currentConfig, conn.connectionId) || conn;
      try {
        const mod = await loadRouteModule("silo-writeback-settings");
        if (!overlay.isConnected) return;
        mod.openSiloWritebackSettingsModal({
          connectionId: liveConn.connectionId,
          connectionLabel: formatServerLabel(currentConfig, liveConn),
          profileName: liveConn.profileName || liveConn.remoteUsername || "",
          serverUrl: liveConn.baseUrl || "",
          writeback: siloWritebackInfo(liveConn),
          onSaved: () => reloadSettingsConfig?.(),
        });
      } catch (error) {
        setStatus(error?.message || "Could not open Silo outbound writeback settings.", "error");
      }
    });
  }

  overlay.querySelector("[data-editor-disconnect]")?.addEventListener("click", async () => {
    const disconnected = await confirmAndDisconnect(conn.connectionId);
    if (disconnected) close();
  });

  overlay.querySelector("[data-editor-save]")?.addEventListener("click", async () => {
    const serverName = String(overlay.querySelector('[data-editor-field="serverName"]')?.value || "").trim();
    const syncPresetEl = overlay.querySelector('[data-editor-field="syncPreset"]');
    const fastLocalEl = overlay.querySelector('[data-editor-field="fastLocal"]');
    const upNextMirrorEl = overlay.querySelector('[data-editor-field="upNextMirror"]');
    const seerrIncludeEl = overlay.querySelector('[data-editor-field="seerrInclude"]');
    const historicalEl = overlay.querySelector('[data-editor-field="historicalWatchedSync"]');

    setBusy(true);
    setStatus("Saving server settings…", "muted");
    try {
      const connPatch = {
        provider: conn.provider,
        ...(serverName ? { serverName } : {}),
        ...(syncPresetEl ? { sync: { preset: String(syncPresetEl.value || "bidirectional").trim() } } : {}),
        ...(fastLocalEl ? { pacing: { profile: fastLocalEl.checked ? "fast" : "standard", fastLocal: Boolean(fastLocalEl.checked) } } : {}),
        ...(upNextMirrorEl ? { upNextMirror: Boolean(upNextMirrorEl.checked) } : {}),
        ...(seerrIncludeEl ? { seerrInclude: Boolean(seerrIncludeEl.checked) } : {}),
        ...(supportsHistoricalSync && historicalEl ? { historicalWatchedSync: Boolean(historicalEl.checked) } : {}),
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
      const sharePatches = collectShareConnectionPatches(overlay);
      const hasConfigFields = Object.keys(connPatch).length > (serverName ? 2 : 1) || Object.keys(sharePatches).length > 0;
      if (hasConfigFields) {
        const response = await fetch("/api/config", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ connections: { ...sharePatches, [conn.connectionId]: connPatch } }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          const detail = Array.isArray(body.details) && body.details.length ? `: ${body.details.join("; ")}` : "";
          throw new Error(`${body.error || `Save failed with ${response.status}`}${detail}`);
        }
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

  host.appendChild(overlay);
  if (!onboarding) mountServerPluginSection(overlay);
  const libHost = overlay.querySelector("[data-editor-libraries]");
  if (libHost) {
    // The Libraries section contains the checklist directly.
    if (onboarding) libHost.setAttribute("data-library-monitoring-select-all", "");
    renderLibraryMonitoringForConnection(libHost, conn.connectionId, config, { autoLoad: true, mode: "inline" });
  }
  const sharesHost = overlay.querySelector("[data-editor-plex-shares]");
  if (sharesHost) {
    void renderPlexSharesSection(sharesHost, {
      syncRoleOptions: SYNC_ROLE_OPTIONS,
      reloadConfig: () => reloadSettingsConfig?.(),
      onDisconnect: (shareId) => confirmAndDisconnect(shareId),
    });
  }
  if (!inline) dialog.querySelector(".settings-modal-close")?.focus({ preventScroll: true });
}
