// Plex shares inside the main Plex server's Configure (multi-server decisions
// 10 to 14). Other servers the connected Plex account can reach are listed
// per server under the main server's Monitored libraries; ticking a library on
// a server that is not connected yet adds it. A connected share has no card of
// its own: the main Plex card shows a Shares row, and each share's settings
// and Disconnect live in its section here.

import { state } from "./state.js?v=2.5.0.0.0";
import { buildAuthHeaders } from "./auth.js?v=2.5.0.0.0";
import { escapeAttribute, escapeHtml, serviceIconMarkup } from "./utils.js?v=2.5.0.0.0";
import { formatLibraryDisambiguator, monitoringStateForTarget, renderLibraryMonitoringForConnection } from "./library-monitoring.js?v=2.5.0.0.0";
import { PLEX_HISTORICAL_SYNC_HELP_HTML, plexHistoricalSyncEnabled } from "./plex-history-policy.js?v=2.5.0.0.0";
import { listConfiguredConnections } from "./server-disambiguation.js?v=2.5.0.0.0";

const SHARE_CHEVRON_SVG = '<svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';

let renderGeneration = 0;

/** True for a connected Plex share that is nested in the main Plex card. */
export function isPlexShareConnection(conn) {
  return conn?.provider === "plex" && conn.raw?.plexRole === "share";
}

/** True for the main Plex connection (owned first, then earliest connected). */
export function isPlexMainConnection(conn) {
  return conn?.provider === "plex" && conn.raw?.plexRole === "main";
}

/** True once this Plekt user has Plex connected (account or manual credentials). */
export function plexAccountConnected(config = state.savedConfig) {
  return listConfiguredConnections(config || {}).some((conn) => conn.provider === "plex" && !conn.linkedViaAdmin);
}

/** Connected shares nested under the given main Plex connection. */
export function plexShareConnections(config, mainConnectionId) {
  return listConfiguredConnections(config || {})
    .filter((conn) => isPlexShareConnection(conn) && conn.raw?.plexMainConnectionId === mainConnectionId);
}

function shareName(conn) {
  return conn?.serverName || "Plex share";
}

/** Names of the libraries monitored on one connection, in the saved order. */
export function monitoredLibraryNames(config, connectionId) {
  const mon = monitoringStateForTarget(connectionId, config);
  const selected = new Set((mon?.selectedIds || []).map(String));
  const names = (mon?.selectedLibraries || [])
    .filter((lib) => selected.has(String(lib?.id)))
    .map((lib) => String(lib?.name || lib?.id || "").trim())
    .filter(Boolean);
  return names;
}

/**
 * Shares rows for the main Plex card, one line per share, for example
 * ["Lasikie: 3D Movies", "Other share: Anime"]. Shares with nothing monitored
 * show as "None".
 */
export function plexSharesLines(config, mainConnectionId) {
  return plexShareConnections(config, mainConnectionId).map((conn) => {
    const names = monitoredLibraryNames(config, conn.connectionId);
    return `${shareName(conn)}: ${names.length ? names.join(", ") : "None"}`;
  }).sort((a, b) => a.localeCompare(b));
}

function checkboxField({ field, title, help, checked }) {
  return `
    <label class="settings-modal-field settings-modal-field--checkbox">
      <span class="settings-modal-field-label">
        <span class="settings-modal-field-title">${escapeHtml(title)}</span>
        <span class="settings-field-help">${help}</span>
      </span>
      <span class="settings-modal-field-control">
        <input type="checkbox" data-share-field="${escapeAttribute(field)}" ${checked ? "checked" : ""} />
      </span>
    </label>
  `;
}

function shareSettingsHtml(conn, config, syncRoleOptions) {
  const fastLocal = conn.pacing?.fastLocal === true || (conn.pacing?.fastLocal == null && conn.pacing?.profile === "fast");
  const historical = conn.historicalWatchedSync !== null ? Boolean(conn.historicalWatchedSync) : plexHistoricalSyncEnabled(config);
  const mirror = conn.upNextMirror !== null ? Boolean(conn.upNextMirror) : Boolean(config.upNextSync?.mirror?.plex);
  const preset = conn.sync?.preset || "bidirectional";
  return `
    <div class="plex-share-settings server-editor-settings">
      <div class="server-editor-section">
      <label class="settings-modal-field">
        <span class="settings-modal-field-label">
          <span class="settings-modal-field-title">Sync role</span>
          <span class="settings-field-help">Whether Plekt reads from and/or writes watch state to this server.</span>
        </span>
        <span class="settings-modal-field-control">
          <select class="field" data-share-field="syncPreset">
            ${syncRoleOptions.map((opt) => `<option value="${escapeAttribute(opt.value)}"${preset === opt.value ? " selected" : ""}>${escapeHtml(opt.label)}</option>`).join("")}
          </select>
        </span>
      </label>
      </div>
      <div class="server-editor-section server-editor-toggles">
        ${checkboxField({ field: "fastLocal", title: "Fast Local-Network Sync", help: "Removes most outbound pacing delays during bulk sync. Only enable when this server is on your trusted local network.", checked: fastLocal })}
        ${checkboxField({ field: "historicalWatchedSync", title: "Sync historical watched items to Plex", help: PLEX_HISTORICAL_SYNC_HELP_HTML, checked: historical })}
        ${checkboxField({ field: "upNextMirror", title: "Mirror Plex Continue Watching", help: "Reorders this server's Continue Watching to match Plekt's Up Next queue.", checked: mirror })}
        ${checkboxField({ field: "seerrInclude", title: "Include in Seerr \"Available\" checks", help: "Checks this server's libraries before offering Seerr requests. Defaults off for shared servers.", checked: conn.seerrInclude !== false })}
      </div>
    </div>
  `;
}

/** Per-share settings patches for POST /api/config, keyed by connectionId. */
export function collectShareConnectionPatches(root) {
  const patches = {};
  root?.querySelectorAll?.("[data-share-connection-id]").forEach((section) => {
    const id = section.dataset.shareConnectionId;
    if (!id || !section.querySelector("[data-share-field]")) return;
    const value = (field) => section.querySelector(`[data-share-field="${field}"]`);
    const fastLocal = Boolean(value("fastLocal")?.checked);
    patches[id] = {
      provider: "plex",
      sync: { preset: String(value("syncPreset")?.value || "bidirectional") },
      pacing: { profile: fastLocal ? "fast" : "standard", fastLocal },
      upNextMirror: Boolean(value("upNextMirror")?.checked),
      seerrInclude: Boolean(value("seerrInclude")?.checked),
      historicalWatchedSync: Boolean(value("historicalWatchedSync")?.checked),
    };
  });
  return patches;
}

function groupMetaText(group) {
  if (group.owned) return "Owned by you";
  return group.ownerName && group.ownerName !== group.name ? `Server ${group.name}` : "Shared with you";
}

/** Library checkboxes for one Plex server (Configure list and sign-in dialog). */
export function plexLibraryChecklistHtml(server, { checkAttr = "data-plex-share-library", selected = new Set() } = {}) {
  if (server.error) {
    return `<p class="library-monitoring-notice library-monitoring-notice-error" role="alert">${escapeHtml(server.error)}</p>`;
  }
  if (!server.libraries?.length) {
    return `<p class="muted-copy">No video libraries were returned by ${escapeHtml(server.name)} for this account.</p>`;
  }
  return `
    <div class="library-monitoring-checklist plex-share-checklist" role="group" aria-label="${escapeAttribute(server.name)} libraries">
      ${server.libraries.map((lib) => `
        <label class="library-monitoring-item">
          <input type="checkbox" ${checkAttr} value="${escapeAttribute(lib.id)}" ${selected.has(String(lib.id)) ? "checked" : ""} />
          <span class="library-monitoring-item-copy">
            <span class="library-monitoring-item-name">${escapeHtml(lib.name)}</span>
            <span class="library-monitoring-item-meta">${escapeHtml(formatLibraryDisambiguator(lib))}</span>
          </span>
        </label>
      `).join("")}
    </div>
  `;
}

// Sign-in dialog (decision 19): every server on the account with its
// libraries. On Re-authenticate, connected servers are pre-ticked with their
// current libraries and saving refreshes the sign-in for all of them.

/** True when the dialog opens for an account that already has servers connected. */
export function plexPickerIsReauth(servers = []) {
  return servers.some((server) => server.alreadyConnected);
}

/** Initial ticks: Map(machineIdentifier -> Set of library ids still on the server). */
export function plexPickerInitialTicks(servers = []) {
  const ticks = new Map();
  for (const server of servers) {
    const live = new Set((server.libraries || []).map((lib) => String(lib.id)));
    ticks.set(server.machineIdentifier, new Set((server.selectedIds || []).map(String).filter((id) => live.has(id))));
  }
  return ticks;
}

function tickedServerCount(servers, ticks) {
  return servers.filter((server) => !server.error && (ticks.get(server.machineIdentifier)?.size || 0) > 0).length;
}

/** Save state: re-auth can always save; a first connect needs one ticked library. */
export function plexPickerSaveState(servers = [], ticks = new Map()) {
  const count = tickedServerCount(servers, ticks);
  if (plexPickerIsReauth(servers)) return { enabled: true, label: "Save and refresh sign-in" };
  if (!count) return { enabled: false, label: "Tick at least one library" };
  return { enabled: true, label: `Connect ${count} ${count === 1 ? "server" : "servers"}` };
}

/** Request body entries: one per reachable server, with its ticked libraries. */
export function plexPickerSelections(servers = [], ticks = new Map()) {
  return servers
    .filter((server) => !server.error)
    .map((server) => ({ machineIdentifier: server.machineIdentifier, selectedIds: [...(ticks.get(server.machineIdentifier) || [])] }));
}

function groupHtml(group, config, syncRoleOptions) {
  const conn = group.connectionId ? listConfiguredConnections(config).find((c) => c.connectionId === group.connectionId) : null;
  // A server connected under another Plex account (older data) keeps its own card.
  const connected = Boolean(group.connected && isPlexShareConnection(conn));
  const statusDot = connected
    ? `<span class="status-pill status-ready">Connected</span>`
    : group.connected ? `<span class="status-pill status-muted">Connected separately</span>` : `<span class="status-pill status-muted">Not added</span>`;
  return `
    <details class="sync-tool-details user-options-details server-editor-box plex-share-card" open data-plex-share-group="${escapeAttribute(group.machineIdentifier)}"${connected ? ` data-share-connection-id="${escapeAttribute(conn.connectionId)}"` : ""}>
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">${SHARE_CHEVRON_SVG}${serviceIconMarkup("plex")}<span class="plex-share-group-titles"><b class="plex-share-group-title">${escapeHtml(group.heading)}</b><span class="plex-share-group-meta">${escapeHtml(groupMetaText(group))}</span></span></div>
        ${statusDot}
      </summary>
      <div class="plex-share-card-body">
      ${connected ? `
        <details class="sync-tool-details user-options-details server-editor-box server-editor-box--libraries" open>
          <summary class="accordion-header"><div class="sync-tool-summary-title">${SHARE_CHEVRON_SVG}<b>Libraries</b></div></summary>
          <div class="server-editor-box-body"><div class="settings-modal-field plex-share-libraries server-editor-field-box" data-plex-share-libraries="${escapeAttribute(conn.connectionId)}" data-library-monitoring-autosave></div></div>
        </details>
        <details class="sync-tool-details user-options-details server-editor-box server-editor-box--settings" open>
          <summary class="accordion-header"><div class="sync-tool-summary-title">${SHARE_CHEVRON_SVG}<b>Sync settings</b></div></summary>
          ${shareSettingsHtml(conn, config, syncRoleOptions)}
        </details>
        <div class="plex-share-actions">
          <button type="button" class="button-danger button-small" data-plex-share-disconnect="${escapeAttribute(conn.connectionId)}">Disconnect ${escapeHtml(shareName(conn))}</button>
        </div>
      ` : group.connected ? "" : `
        ${plexLibraryChecklistHtml(group)}
        <p class="plex-share-status message" role="status" aria-live="polite"></p>
      `}
      </div>
    </details>
  `;
}

function unavailableCopy(reason) {
  if (reason === "manual_credentials") return "Plex is connected with a manual URL and token. Re-authenticate with your Plex account to add other servers this account can reach.";
  return "Connect your Plex account to list the other servers it can reach.";
}

async function connectShareLibraries(group, selectedIds) {
  const response = await fetch("/api/media-auth/plex/shares/connect", {
    method: "POST",
    headers: buildAuthHeaders(state.token),
    body: JSON.stringify({ machineIdentifier: group.machineIdentifier, selectedIds }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok) throw new Error(body.error || `Could not add ${group.name}.`);
  return body;
}

function renderGroups(host, data, options, generation) {
  const config = state.savedConfig || {};
  const { syncRoleOptions = [], onDisconnect, reloadConfig } = options;
  const servers = Array.isArray(data.servers) ? data.servers : [];
  host.innerHTML = `
    ${servers.length
      ? servers.map((group) => groupHtml(group, config, syncRoleOptions)).join("")
      : `<p class="muted-copy">This Plex account cannot reach any other Plex servers.</p>`}
  `;

  for (const group of servers) {
    const section = host.querySelector(`[data-plex-share-group="${CSS.escape(group.machineIdentifier)}"]`);
    if (!section) continue;
    const libHost = section.querySelector("[data-plex-share-libraries]");
    if (libHost) {
      renderLibraryMonitoringForConnection(libHost, libHost.dataset.plexShareLibraries, config, { autoLoad: true, mode: "inline" });
    }
    section.querySelector("[data-plex-share-disconnect]")?.addEventListener("click", async (event) => {
      const id = event.currentTarget.dataset.plexShareDisconnect;
      const disconnected = await onDisconnect?.(id);
      if (disconnected && host.isConnected) renderPlexSharesSection(host, options);
    });
    const checks = [...section.querySelectorAll("[data-plex-share-library]")];
    const statusEl = section.querySelector(".plex-share-status");
    checks.forEach((input) => input.addEventListener("change", async () => {
      const selectedIds = checks.filter((check) => check.checked).map((check) => check.value);
      if (!selectedIds.length) return;
      checks.forEach((check) => { check.disabled = true; });
      if (statusEl) { statusEl.textContent = `Adding ${group.name}…`; statusEl.dataset.tone = "muted"; }
      try {
        const body = await connectShareLibraries(group, selectedIds);
        await reloadConfig?.();
        if (generation !== renderGeneration || !host.isConnected) return;
        group.connected = true;
        group.connectionId = body.connection?.id || group.connectionId;
        renderGroups(host, data, options, generation);
      } catch (error) {
        input.checked = false;
        checks.forEach((check) => { check.disabled = false; });
        if (statusEl) { statusEl.textContent = error?.message || `Could not add ${group.name}.`; statusEl.dataset.tone = "error"; }
      }
    }));
  }
}

/** Load and render the account's other Plex servers into `host`. */
export async function renderPlexSharesSection(host, options = {}) {
  if (!host) return;
  const generation = ++renderGeneration;
  host.classList.add("plex-shares-section");
  host.innerHTML = `
    <p class="muted-copy">Loading other Plex servers…</p>
  `;
  let data;
  try {
    const response = await fetch("/api/media-auth/plex/shares", { headers: buildAuthHeaders(state.token) });
    data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not load other Plex servers.");
  } catch (error) {
    if (generation !== renderGeneration || !host.isConnected) return;
    host.innerHTML = `
        <p class="library-monitoring-notice library-monitoring-notice-error" role="alert">${escapeHtml(error?.message || "Could not load other Plex servers.")}</p>
    `;
    return;
  }
  if (generation !== renderGeneration || !host.isConnected) return;
  if (!data.available) {
    host.innerHTML = `
        <p class="muted-copy">${escapeHtml(unavailableCopy(data.reason))}</p>
    `;
    return;
  }
  renderGroups(host, data, options, generation);
}
