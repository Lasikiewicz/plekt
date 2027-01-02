import { state } from "./state.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";
import {
  connectionOwnershipTag,
  findConnection,
  formatServerLabel,
  formatServerTooltip,
  listConfiguredConnections,
} from "./server-disambiguation.js?v=2.8.0.0.12";

const PROVIDERS = ["plex", "emby", "jellyfin", "trakt", "simkl"];
const TRACKER_PROVIDERS = ["trakt", "simkl"];
const PROVIDER_LABELS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", trakt: "Trakt", simkl: "Simkl" };
const CONNECTION_RATING_MODES = [
  { value: "bidirectional", label: "Two-way" },
  { value: "receive", label: "Receive only" },
  { value: "send", label: "Send only" },
  { value: "off", label: "Off" },
];
let callbacks = {};
let status = null;
let refreshTimer = null;

function authHeaders() {
  return callbacks.authHeaders?.() || {};
}

function elements() {
  return {
    panel: document.querySelector("#ratingSyncPanel"),
    enabled: document.querySelector("#ratingSyncEnabled"),
    providerRows: document.querySelector("#ratingSyncProviderRows"),
    status: document.querySelector("#ratingSyncStatus"),
    help: document.querySelector("#ratingSyncHelp"),
    syncNow: document.querySelector("#ratingSyncNow"),
  };
}

function currentConfig() {
  const saved = state.savedConfig?.ratingSync || {};
  const enabled = Boolean(saved.enabled);
  return {
    enabled,
    intervalMinutes: 5,
    initialSyncMode: "import",
    conflictPolicy: "local_wins",
    providers: Object.fromEntries(PROVIDERS.map((provider) => [provider, enabled ? "bidirectional" : "off"])),
  };
}

function connectionRatingMode(savedConfig = {}, conn, masterEnabled = false) {
  const explicit = conn?.ratingSync || savedConfig?.ratingSync?.connections?.[conn?.connectionId];
  if (explicit && CONNECTION_RATING_MODES.some((item) => item.value === explicit)) return explicit;
  return masterEnabled ? "bidirectional" : "off";
}

function statusDotClass(configured, hasIssues, enabled) {
  if (!configured) return "status-muted";
  if (hasIssues) return "status-warning";
  return enabled ? "status-ready" : "status-muted";
}

function renderHoldAndIssuesHtml(provider, entry = {}) {
  const hold = entry.run?.cursor?.ratingHold;
  const issuesHtml = entry.issues?.length
    ? `<details open><summary>Ratings need attention (${entry.issues.length})</summary><ul>${entry.issues.map(item => `<li><strong>${escapeHtml(item.title)}</strong>: ${escapeHtml(item.reason || item.status)}</li>`).join("")}</ul><small>Check the title on the provider before retrying a held write.</small></details>`
    : "";
  const retryHtml = entry.queue?.held
    ? `<button type="button" class="button-ghost" data-rating-retry="${escapeAttribute(provider)}">Retry held ratings</button>`
    : "";
  const holdHtml = hold
    ? `<div role="alert"><strong>Rating scan held for review</strong>
        <p>${Number(hold.missingCount)} of ${Number(hold.baselineCount)} ratings are missing on ${escapeHtml(PROVIDER_LABELS[provider] || provider)}. No ratings were cleared.</p>
        ${entry.run.last_error ? `<p>${escapeHtml(entry.run.last_error)}</p>` : ""}
        <details><summary>Review missing titles</summary><ul>${hold.items.map(item => `<li>${escapeHtml(item.title)}</li>`).join("")}</ul></details>
        <button type="button" class="button-ghost" data-rating-hold="approve" data-provider="${escapeAttribute(provider)}" data-run-id="${escapeAttribute(entry.run.run_id)}">Approve these removals</button>
        <button type="button" class="button-ghost" data-rating-hold="dismiss" data-provider="${escapeAttribute(provider)}" data-run-id="${escapeAttribute(entry.run.run_id)}">Dismiss and keep ratings</button>
        <small>Approval rechecks this removal set. Dismissal keeps ratings; a later scan may ask again.</small></div>`
    : "";
  return `${issuesHtml}${retryHtml}${holdHtml}`;
}

function renderProviderEntryRow(entry, config) {
  const provider = entry.provider;
  const connection = entry.configured ? (entry.connectionStatus || "configured") : "Not connected";
  const pending = Number(entry.queue?.pending || 0) + Number(entry.queue?.processing || 0);
  const queueDetails = [
    pending ? `${pending} queued` : "",
    ...queueIssueDetails(entry.queue),
    entry.issues?.some(item => item.status === "conflict") ? "Readback needs review" : "",
  ].filter(Boolean);
  const stateLabel = !entry.configured ? "Not connected" : queueDetails.length ? queueDetails.join(" · ") : config.enabled ? "Syncing" : "Available";
  const hasIssues = Boolean(queueIssueCount(entry.queue) || entry.issues?.length || entry.run?.cursor?.ratingHold);
  const tone = statusDotClass(entry.configured, hasIssues, config.enabled);
  return `<div class="personal-rating-sync-provider" data-rating-provider="${escapeAttribute(provider)}">
    <div class="personal-rating-sync-provider-head">
      <strong>${serviceIconMarkup(provider)}${escapeHtml(PROVIDER_LABELS[provider] || provider)}</strong>
    </div>
    <small class="status-dot ${tone}">${escapeHtml(entry.configured ? `${connection} · ${stateLabel}` : stateLabel)}</small>
    ${renderHoldAndIssuesHtml(provider, entry)}
  </div>`;
}

function renderConnectionEntryRow(savedConfig, conn, providerEntry, config) {
  const label = formatServerLabel(savedConfig, conn) || PROVIDER_LABELS[conn.provider] || conn.provider;
  const tooltip = formatServerTooltip(savedConfig, conn);
  const ownership = connectionOwnershipTag(conn);
  const mode = connectionRatingMode(savedConfig, conn, config.enabled);
  const active = Boolean(config.enabled && mode !== "off" && conn.connected);
  const entry = providerEntry || { provider: conn.provider, configured: conn.connected, connectionStatus: conn.connected ? "connected" : "disconnected", queue: {} };
  const pending = Number(entry.queue?.pending || 0) + Number(entry.queue?.processing || 0);
  const queueDetails = [
    pending ? `${pending} queued` : "",
    ...queueIssueDetails(entry.queue),
    entry.issues?.some(item => item.status === "conflict") ? "Readback needs review" : "",
  ].filter(Boolean);
  const stateLabel = !conn.connected
    ? "Disconnected"
    : !config.enabled
      ? "Global sync off"
      : mode === "off"
        ? "Off for this server"
        : queueDetails.length
          ? queueDetails.join(" · ")
          : "Syncing";
  const hasIssues = Boolean(queueIssueCount(entry.queue) || entry.issues?.length || entry.run?.cursor?.ratingHold);
  const tone = statusDotClass(conn.connected, hasIssues, active);
  return `<div class="personal-rating-sync-provider" data-rating-connection-id="${escapeAttribute(conn.connectionId)}">
    <div class="personal-rating-sync-provider-head">
      <strong title="${escapeAttribute(tooltip)}">${serviceIconMarkup(conn.provider)}${escapeHtml(label)}</strong>
      <span class="personal-rating-sync-tag">${escapeHtml(ownership)}</span>
    </div>
    <small class="status-dot ${tone}">${escapeHtml(stateLabel)}</small>
    <select class="field personal-rating-sync-select" data-rating-conn="${escapeAttribute(conn.connectionId)}" aria-label="Rating sync mode for ${escapeAttribute(label)}">
      ${CONNECTION_RATING_MODES.map((opt) => `<option value="${escapeAttribute(opt.value)}"${mode === opt.value ? " selected" : ""}>${escapeHtml(opt.label)}</option>`).join("")}
    </select>
    ${renderHoldAndIssuesHtml(conn.provider, entry)}
  </div>`;
}

function renderProviderRows(config = currentConfig()) {
  const ui = elements();
  if (!ui.providerRows) return;
  const savedConfig = state.savedConfig || {};
  const connections = listConfiguredConnections(savedConfig);
  const statusEntries = Array.isArray(status?.providers) ? status.providers : [];
  const byProvider = new Map(statusEntries.map((entry) => [entry.provider, entry]));
  const byConnectionId = new Map(
    (Array.isArray(status?.connections) ? status.connections : statusEntries)
      .filter((entry) => entry?.connectionId)
      .map((entry) => [entry.connectionId, entry]),
  );

  if (!connections.length) {
    const entries = statusEntries.length
      ? statusEntries
      : PROVIDERS.map((provider) => ({ provider, configured: false, connectionStatus: "not_connected", queue: {} }));
    ui.providerRows.innerHTML = entries.map((entry) => renderProviderEntryRow(entry, config)).join("");
    return;
  }

  const seenProviderNotices = new Set();
  const serverRows = connections.map((conn) => {
    let providerEntry = byConnectionId.get(conn.connectionId) || null;
    if (!providerEntry && !seenProviderNotices.has(conn.provider)) {
      providerEntry = byProvider.get(conn.provider) || null;
      if (providerEntry) seenProviderNotices.add(conn.provider);
    }
    return renderConnectionEntryRow(savedConfig, conn, providerEntry, config);
  });
  const trackerRows = TRACKER_PROVIDERS.map((provider) => {
    const entry = byProvider.get(provider) || { provider, configured: false, connectionStatus: "not_connected", queue: {} };
    return renderProviderEntryRow(entry, config);
  });
  ui.providerRows.innerHTML = [...serverRows, ...trackerRows].join("");
}

function applyControls(config = currentConfig()) {
  const ui = elements();
  if (!ui.enabled) return;
  ui.enabled.checked = Boolean(config.enabled);
  if (ui.syncNow) ui.syncNow.disabled = !config.enabled;
  renderProviderRows(config);
}

function selectedConfig() {
  const ui = elements();
  const enabled = Boolean(ui.enabled?.checked);
  return {
    enabled,
    intervalMinutes: 5,
    initialSyncMode: "import",
    conflictPolicy: "local_wins",
    providers: Object.fromEntries(PROVIDERS.map((provider) => [provider, enabled ? "bidirectional" : "off"])),
  };
}

function queueIssueCount(queue = {}) {
  return Number(queue.failed || 0)
    + Number(queue.not_found ?? queue.notFound ?? 0)
    + Number(queue.reauth_required ?? queue.reauthRequired ?? 0)
    + Number(queue.held || 0);
}

function queueIssueDetails(queue = {}) {
  const details = [];
  const failed = Number(queue.failed || 0);
  const notFound = Number(queue.not_found ?? queue.notFound ?? 0);
  const reauthRequired = Number(queue.reauth_required ?? queue.reauthRequired ?? 0);
  if (failed) details.push(`${failed} failed`);
  if (notFound) details.push(`${notFound} not found`);
  if (reauthRequired) details.push(`${reauthRequired} need re-auth`);
  if (queue.held) details.push(`${Number(queue.held)} held`);
  return details;
}

function providerIssueCount(providers = []) {
  return providers.reduce((count, entry) => count + (entry.run?.status === "held" ? 1 : 0)
    + (entry.issues || []).filter(item => item.status === "conflict").length, 0);
}

function setBusy(busy) {
  const ui = elements();
  if (ui.enabled) ui.enabled.disabled = Boolean(busy);
  if (ui.syncNow) ui.syncNow.disabled = Boolean(busy) || !currentConfig().enabled;
  ui.providerRows?.querySelectorAll?.("[data-rating-conn]")?.forEach?.((select) => { select.disabled = Boolean(busy); });
  ui.panel?.toggleAttribute("aria-busy", Boolean(busy));
}

function renderStatus(nextStatus = status) {
  const ui = elements();
  if (!ui.panel || !nextStatus) return;
  const config = nextStatus.config || currentConfig();
  if (nextStatus.running) {
    if (ui.status) ui.status.textContent = "Running…";
  } else if (!config.enabled) {
    if (ui.status) ui.status.textContent = "Disabled";
  } else {
    const pending = Number(nextStatus.queue?.pending || 0) + Number(nextStatus.queue?.processing || 0);
    const issues = queueIssueCount(nextStatus.queue) + providerIssueCount(nextStatus.providers);
    if (ui.status) ui.status.textContent = issues
      ? `${issues} sync issue${issues === 1 ? "" : "s"}`
      : pending ? `${pending} queued` : "Two-way Active";
  }
  const savedConfig = state.savedConfig || {};
  const connections = listConfiguredConnections(savedConfig);
  const configuredConnections = connections.filter((conn) => conn.connected && connectionRatingMode(savedConfig, conn, config.enabled) !== "off").length;
  const configuredTrackers = (nextStatus.providers || []).filter((entry) => TRACKER_PROVIDERS.includes(entry.provider) && entry.configured && entry.direction !== "off").length;
  const configured = connections.length
    ? configuredConnections + configuredTrackers
    : (nextStatus.providers || []).filter((entry) => entry.configured && entry.direction !== "off").length;
  const issues = queueIssueCount(nextStatus.queue) + providerIssueCount(nextStatus.providers);
  if (ui.help) {
    ui.help.textContent = !config.enabled
      ? "Disabled: ratings stay in Plekt and are not sent to any provider."
      : issues
        ? "Some ratings need attention. Review the provider rows and run sync again."
        : configured
        ? `Plekt is syncing ratings across ${configured} connected service${configured === 1 ? "" : "s"}. Changes made anywhere are sent to the others.`
        : "Connect at least one media server or watch tracker to sync ratings.";
  }
}

export function applyRatingSyncConfig(config = {}) {
  if (config && typeof config === "object") {
    if (config.ratingSync || config.connections || config.plex || config.emby || config.jellyfin) {
      state.savedConfig = { ...state.savedConfig, ...config };
    }
  }
  applyControls(currentConfig());
  renderStatus(status);
}

// Opening Settings and applying its saved config both ask for status within
// moments of each other; maxAgeMs lets those callers share one request. Saves
// and explicit refreshes pass nothing and always fetch.
let statusRequest = null;
let statusAt = 0;
export async function refreshRatingSyncStatus({ maxAgeMs = 0 } = {}) {
  if (!state.token) return null;
  if (maxAgeMs && statusRequest) return statusRequest;
  if (maxAgeMs && status && Date.now() - statusAt < maxAgeMs) return status;
  statusRequest = fetchRatingSyncStatus().finally(() => { statusRequest = null; });
  return statusRequest;
}

async function fetchRatingSyncStatus() {
  const response = await fetch("/api/rating-sync/status", { headers: authHeaders(), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Rating sync status failed with ${response.status}`);
  status = body;
  statusAt = Date.now();
  if (body.config) {
    state.savedConfig = { ...state.savedConfig, ratingSync: body.config };
    applyControls(body.config);
  }
  renderStatus(body);
  return body;
}

async function saveConnectionRatingSync(connectionId, mode) {
  const conn = findConnection(state.savedConfig, connectionId);
  const label = conn ? formatServerLabel(state.savedConfig, conn) : connectionId;
  setBusy(true);
  try {
    const response = await fetch("/api/config", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        connections: {
          [connectionId]: {
            ...(conn?.provider ? { provider: conn.provider } : {}),
            ratingSync: mode,
          },
        },
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || (body.details || []).join("; ") || `Rating sync save failed with ${response.status}`);
    if (body.config) {
      state.savedConfig = body.config;
      callbacks.onConfig?.(body.config);
    }
    applyControls(currentConfig());
    renderStatus(status);
    callbacks.setMessage?.(`Updated rating sync for ${label}.`, "success");
    document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  } finally {
    setBusy(false);
  }
}

async function saveSettings() {
  const ui = elements();
  const payload = selectedConfig();
  setBusy(true);
  try {
    const response = await fetch("/api/config", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ ratingSync: payload }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || (body.details || []).join("; ") || `Rating settings save failed with ${response.status}`);
    if (body.config) {
      state.savedConfig = body.config;
      callbacks.onConfig?.(body.config);
      applyControls(body.config.ratingSync || payload);
    }
    callbacks.setMessage?.("Personal rating sync settings saved.", "success");
    await refreshRatingSyncStatus().catch(() => null);
    if (payload.enabled) await runSync();
  } finally {
    setBusy(false);
  }
}

async function runSync() {
  setBusy(true);
  try {
    const response = await fetch("/api/rating-sync/run", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run", providers: [] }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Personal rating sync failed with ${response.status}`);
    const issues = queueIssueCount(body.queue);
    const partial = body.status === "partial" || issues > 0;
    callbacks.setMessage?.(partial
      ? `Personal rating sync completed with ${issues || "some"} sync issue${issues === 1 ? "" : "s"}. Review Settings → Sync → What Syncs.`
      : "Personal rating sync completed.", partial ? "muted" : "success");
    await refreshRatingSyncStatus().catch(() => null);
  } catch (error) {
    callbacks.setMessage?.(error.message || "Personal rating sync failed.", "error");
  } finally {
    setBusy(false);
    renderStatus(status);
  }
}

export function runRatingSyncNow() {
  return runSync();
}

function startRefreshTimer() {
  if (refreshTimer) return;
  refreshTimer = window.setInterval(() => {
    if (document.visibilityState === "visible" && state.token) refreshRatingSyncStatus().catch(() => null);
  }, 30_000);
}

export function resumeRatingSyncSettings() {
  startRefreshTimer();
  return refreshRatingSyncStatus({ maxAgeMs: 2000 });
}

export function initRatingSyncSettings(nextCallbacks = {}) {
  callbacks = nextCallbacks;
  const ui = elements();
  if (!ui.panel || ui.panel.dataset.bound === "1") return;
  ui.panel.dataset.bound = "1";
  applyControls(currentConfig());
  // Only meaningful while sync is on; a run with it off reconciles nothing.
  ui.syncNow?.addEventListener("click", () => { runSync(); });
  ui.providerRows?.addEventListener("click", async (event) => {
    const retry = event.target.closest?.("[data-rating-retry]");
    if (retry) {
      if (ui.panel.hasAttribute("aria-busy")) return;
      setBusy(true);
      try {
        const response = await fetch("/api/rating-sync/retry", { method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ providers: [retry.dataset.ratingRetry] }) });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "Rating retry failed");
        await refreshRatingSyncStatus();
      } catch (error) { callbacks.setMessage?.(error.message, "error"); }
      finally { setBusy(false); }
      return;
    }
    const button = event.target.closest?.("[data-rating-hold]");
    if (!button || ui.panel.hasAttribute("aria-busy")) return;
    setBusy(true);
    try {
      const response = await fetch("/api/rating-sync/run", { method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ action: `${button.dataset.ratingHold}-held`, provider: button.dataset.provider, runId: button.dataset.runId }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not review held scan");
      callbacks.setMessage?.(body.status === "dismissed" ? "Scan dismissed. Ratings kept." : body.providers?.some(entry => entry.status === "held") ? "Removal set changed. Review the updated warning." : body.status === "partial" ? "Scan could not be fully applied. Review provider status and retry." : "Approved scan applied.", "muted");
    } catch (error) { callbacks.setMessage?.(error.message, "error"); }
    finally { await refreshRatingSyncStatus().catch(() => null); setBusy(false); }
  });
  ui.providerRows?.addEventListener("change", (event) => {
    const select = event.target?.closest?.("[data-rating-conn]");
    if (!select || ui.panel.hasAttribute("aria-busy")) return;
    const connectionId = select.dataset.ratingConn || "";
    const mode = select.value || "bidirectional";
    if (!connectionId) return;
    saveConnectionRatingSync(connectionId, mode).catch((error) => {
      applyControls(currentConfig());
      callbacks.setMessage?.(error.message || "Could not save rating sync setting.", "error");
    });
  });
  ui.enabled?.addEventListener("change", () => {
    if (ui.status) ui.status.textContent = "Saving…";
    saveSettings().catch((error) => {
      applyControls(currentConfig());
      callbacks.setMessage?.(error.message, "error");
    });
  });
  document.addEventListener("plembfin:config-changed", () => {
    applyControls(currentConfig());
    refreshRatingSyncStatus({ maxAgeMs: 2000 }).catch(() => null);
  });
  startRefreshTimer();
}

export function stopRatingSyncSettings() {
  if (refreshTimer) window.clearInterval(refreshTimer);
  refreshTimer = null;
}
