import { buildAuthHeaders, isUserRoleSession } from "./auth.js?v=2.7.1.0.0";
import { state } from "./state.js?v=2.7.1.0.0";
import { dismissActiveConfirmDialog, escapeAttribute, escapeHtml, openConfirmDialog, trapDialogKey } from "./utils.js?v=2.7.1.0.0";
import { closeSettingsModals } from "./settings-ui.js?v=2.7.1.0.0";
import { formatLibraryDisambiguator } from "./library-monitoring.js?v=2.7.1.0.0";
import { formatServerLabel, listConfiguredConnections, providerDisplayName } from "./server-disambiguation.js?v=2.7.1.0.0";

function authHeaders() {
  return buildAuthHeaders(state.token);
}

const INITIAL_SYNC_MODE_LABELS = {
  add_missing: "Add missing watches",
  skip: "Skip initial backfill",
  plekt_source_of_truth: "Set Plekt as Source of Truth",
  combine: "Combine Watched States",
  server_source_of_truth: "Set Server as Source of Truth",
};

export function transferOutcome(result) {
  if (!Number.isInteger(result?.confirmed) || !Number.isInteger(result?.held)) return "";
  return `${result.confirmed} added, ${result.already ?? 0} already watched, ${result.held} held.` +
    (result.held ? " Check the activity log. Review uncertain matches in Full Sync before rechecking." : "");
}

function initialSyncModeLabel(mode = "") {
  return INITIAL_SYNC_MODE_LABELS[mode] || mode || "Initial sync";
}

function formatTerminalLines(lines = []) {
  return (Array.isArray(lines) ? lines : []).map((line) => {
    const stamp = line?.at ? new Date(line.at).toLocaleTimeString() : "--:--:--";
    return `[${stamp}] ${line?.text || ""}`;
  }).join("\n");
}

function waitPollInterval(ms = 1200) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
  });
}

const bannerState = {
  operationId: "",
  title: "",
  mode: "",
  status: "",
  lines: [],
  error: "",
  cancelling: false,
  ownedByModal: false,
  pollingId: "",
  dismissedId: "",
  reloadConfig: null,
  onToast: null,
};
const handledCompletionIds = new Set();
let activeStatusCheckPromise = null;

function bannerStatusText() {
  if (bannerState.status === "running") {
    return bannerState.cancelling ? "Cancelling initial sync…" : "Running in background…";
  }
  if (bannerState.status === "completed") return transferOutcome(bannerState.result) || "Initial watch-state sync complete.";
  if (bannerState.status === "cancelled") return bannerState.error || "Initial sync was cancelled.";
  if (bannerState.status === "error") return bannerState.error || "Initial sync failed.";
  return "";
}

function renderInitialServerSyncBanner() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  const host = document.querySelector("#serverInitialSyncBannerHost");
  if (!host) return null;
  if (!bannerState.operationId || bannerState.dismissedId === bannerState.operationId) {
    host.innerHTML = "";
    return null;
  }
  const serverLabel = bannerState.title || "Connected server";
  const status = bannerState.status || "running";
  const running = status === "running";
  host.innerHTML = `
    <div class="initial-sync-active-banner" data-status="${escapeAttribute(status)}">
      <div class="initial-sync-active-banner-head">
        <div class="initial-sync-active-banner-copy">
          <h4 class="initial-sync-active-banner-title">Initial Watch-State Sync: ${escapeHtml(serverLabel)}</h4>
          <p class="initial-sync-active-banner-meta">${escapeHtml(initialSyncModeLabel(bannerState.mode))}</p>
          <p class="initial-sync-active-banner-status" data-initial-sync-banner-status>${escapeHtml(bannerStatusText())}</p>
        </div>
        <div class="initial-sync-active-banner-actions">
          ${running
            ? `<button class="button-ghost button-small" type="button" data-initial-sync-banner-cancel ${bannerState.cancelling ? "disabled" : ""}>${bannerState.cancelling ? "Cancelling…" : "Cancel operation"}</button>`
            : `<button class="button-ghost button-small" type="button" data-initial-sync-banner-dismiss>Dismiss</button>`}
        </div>
      </div>
      <pre class="initial-sync-terminal" data-initial-sync-banner-terminal></pre>
    </div>
  `;
  const terminal = host.querySelector("[data-initial-sync-banner-terminal]");
  if (terminal) {
    terminal.textContent = formatTerminalLines(bannerState.lines);
    terminal.scrollTop = terminal.scrollHeight;
  }
  host.querySelector("[data-initial-sync-banner-cancel]")?.addEventListener("click", async () => {
    const opId = bannerState.operationId;
    if (!opId || bannerState.cancelling || bannerState.status !== "running") return;
    bannerState.cancelling = true;
    renderInitialServerSyncBanner();
    await fetch("/api/server-initial-sync/cancel", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ id: opId }),
    }).catch(() => null);
  });
  host.querySelector("[data-initial-sync-banner-dismiss]")?.addEventListener("click", () => {
    bannerState.dismissedId = bannerState.operationId;
    bannerState.operationId = "";
    bannerState.pollingId = "";
    renderInitialServerSyncBanner();
  });
  return host.querySelector(".initial-sync-active-banner");
}

function syncBannerWithModalOperation({
  operationId = "",
  title = "",
  mode = "",
  activity = null,
  ownedByModal = true,
  handledCompletion = false,
} = {}) {
  if (!operationId) return null;
  if (handledCompletion) handledCompletionIds.add(operationId);
  bannerState.operationId = operationId;
  bannerState.result = activity?.result;
  bannerState.dismissedId = "";
  if (title) bannerState.title = title;
  if (mode) bannerState.mode = mode;
  bannerState.ownedByModal = Boolean(ownedByModal);
  if (activity) {
    bannerState.status = activity.status || bannerState.status || "running";
    if (Array.isArray(activity.lines)) bannerState.lines = activity.lines;
    bannerState.error = activity.error || "";
    bannerState.cancelling = Boolean(activity.cancellationRequested);
    if (!title && activity.meta?.title) bannerState.title = activity.meta.title;
    if (!mode && activity.meta?.mode) bannerState.mode = activity.meta.mode;
  } else {
    bannerState.status = "running";
    bannerState.lines = [];
    bannerState.error = "";
    bannerState.cancelling = false;
  }
  return renderInitialServerSyncBanner();
}

async function pollBannerOperation(operationId) {
  if (!operationId || bannerState.pollingId === operationId || bannerState.ownedByModal) return;
  bannerState.pollingId = operationId;
  try {
    while (
      bannerState.operationId === operationId
      && !bannerState.ownedByModal
      && bannerState.status === "running"
    ) {
      const host = typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector("#serverInitialSyncBannerHost")
        : null;
      if (!host || host.isConnected === false) break;
      await waitPollInterval(1200);
      if (bannerState.operationId !== operationId || bannerState.ownedByModal) break;
      const hostAfter = typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector("#serverInitialSyncBannerHost")
        : null;
      if (!hostAfter || hostAfter.isConnected === false) break;
      const stRes = await fetch(`/api/server-initial-sync/status?id=${encodeURIComponent(operationId)}`, {
        headers: authHeaders(),
        cache: "no-store",
      });
      if (!stRes.ok) {
        if (stRes.status === 404) {
          bannerState.status = "error";
          bannerState.error = "Transfer status unavailable. Check Sync Activity before starting another transfer.";
          renderInitialServerSyncBanner();
          break;
        }
        continue;
      }
      const activity = await stRes.json().catch(() => null);
      if (!activity) continue;
      bannerState.status = activity.status || bannerState.status;
      bannerState.result = activity.result;
      if (Array.isArray(activity.lines)) bannerState.lines = activity.lines;
      bannerState.error = activity.error || "";
      bannerState.cancelling = Boolean(activity.cancellationRequested);
      if (activity.meta?.title) bannerState.title = activity.meta.title;
      if (activity.meta?.mode) bannerState.mode = activity.meta.mode;
      renderInitialServerSyncBanner();
      if (activity.status && activity.status !== "running") {
        if (!handledCompletionIds.has(operationId)) {
          handledCompletionIds.add(operationId);
          if (activity.status === "completed") {
            bannerState.onToast?.(
              transferOutcome(activity.result) || `${initialSyncModeLabel(bannerState.mode)} finished for ${bannerState.title || "Connected server"}.`,
              activity.result?.held ? "warning" : "success",
            );
            await bannerState.reloadConfig?.();
          } else {
            const errMsg = activity.error
              || (activity.status === "cancelled" ? "Initial sync was cancelled." : "Initial sync failed.");
            bannerState.onToast?.(errMsg, "error");
            await bannerState.reloadConfig?.();
          }
        }
        break;
      }
    }
  } finally {
    if (bannerState.pollingId === operationId) bannerState.pollingId = "";
  }
}

export async function refreshInitialServerSyncBanner({ reloadConfig, onToast } = {}) {
  if (typeof reloadConfig === "function") bannerState.reloadConfig = reloadConfig;
  if (typeof onToast === "function") bannerState.onToast = onToast;
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  const host = document.querySelector("#serverInitialSyncBannerHost");
  if (!host) return null;

  if (bannerState.ownedByModal && bannerState.operationId && bannerState.status === "running") {
    return renderInitialServerSyncBanner();
  }
  if (bannerState.pollingId && bannerState.operationId === bannerState.pollingId && bannerState.status === "running") {
    return renderInitialServerSyncBanner();
  }
  if (activeStatusCheckPromise) return activeStatusCheckPromise;

  activeStatusCheckPromise = (async () => {
    try {
      const res = await fetch("/api/server-initial-sync/status?active=1", {
        headers: authHeaders(),
        cache: "no-store",
      });
      if (!res.ok) return renderInitialServerSyncBanner();
      const body = await res.json().catch(() => ({}));
      const activity = body?.active && body?.activity?.id ? body.activity : null;
      if (activity) {
        if (bannerState.dismissedId === activity.id) return null;
        bannerState.operationId = activity.id;
        bannerState.title = activity.meta?.title || bannerState.title || "Connected server";
        bannerState.mode = activity.meta?.mode || bannerState.mode || "";
        bannerState.status = activity.status || "running";
        bannerState.lines = Array.isArray(activity.lines) ? activity.lines : [];
        bannerState.error = activity.error || "";
        bannerState.cancelling = Boolean(activity.cancellationRequested);
        const bannerEl = renderInitialServerSyncBanner();
        if (bannerState.status === "running" && !bannerState.ownedByModal && bannerState.pollingId !== activity.id) {
          void pollBannerOperation(activity.id);
        }
        return bannerEl;
      }
      if (bannerState.operationId && bannerState.status === "running" && !bannerState.ownedByModal) {
        bannerState.operationId = "";
        bannerState.status = "";
        bannerState.lines = [];
        bannerState.error = "";
        bannerState.cancelling = false;
      }
      return renderInitialServerSyncBanner();
    } catch {
      return renderInitialServerSyncBanner();
    } finally {
      activeStatusCheckPromise = null;
    }
  })();
  return activeStatusCheckPromise;
}

function serverDisplayName(conn = {}, config = state.savedConfig) {
  return (
    formatServerLabel(config, conn, { peerTargets: listConfiguredConnections(config) })
    || conn?.serverName
    || providerDisplayName(conn?.provider)
    || "Connected server"
  );
}

export function connectionSyncCapabilities(conn = {}, config = state.savedConfig) {
  const connEntry = conn?.connectionId && config?.connections?.[conn.connectionId]
    ? config.connections[conn.connectionId]
    : conn;
  const sync = connEntry?.sync || conn?.sync || {};
  const syncPreset = String(sync.preset || connEntry?.syncPreset || conn?.syncPreset || "bidirectional").trim().toLowerCase();
  const receives = key => syncPreset === "custom"
    ? ["receive", "send_receive"].includes(sync[key] || "send_receive")
    : !["source_only", "monitor", "monitor_only"].includes(syncPreset);
  const enabled = connEntry?.forceSyncEnabled !== false && !connEntry?.disabled;
  const canReceive = enabled && receives("watched");
  const provider = String(conn?.provider || connEntry?.provider || "").trim().toLowerCase();
  const siloNeedsWriteback = provider === "silo" && !Boolean(connEntry?.writebackConfigured ?? conn?.writebackConfigured);
  return {
    provider,
    syncPreset,
    canReceive: canReceive && !siloNeedsWriteback,
    canReceiveUnwatched: enabled && receives("unwatched") && !siloNeedsWriteback,
    outboundDisabledReason: siloNeedsWriteback
      ? "Requires Outbound Writeback Webhook configured on this Silo connection (or use Combine once writeback is set)."
      : !enabled ? "Enable this server for sync first."
      : (!canReceive ? "Choose a sync role that receives watched items before transferring history." : ""),
    hasMonitoredLibraries: Array.isArray(connEntry?.libraryMonitoring?.selectedIds)
      ? connEntry.libraryMonitoring.selectedIds.length > 0
      : (Array.isArray(conn?.monitoredLibraryIds) ? conn.monitoredLibraryIds.length > 0 : false),
  };
}

export function initialSyncOptionDefinitions(serverName = "this server", caps = {}) {
  const canOutbound = caps.canReceive !== false;
  const disabledReason = caps.outboundDisabledReason || "";
  return [
    {
      id: "skip",
      title: "Skip initial backfill (Ongoing sync only)",
      badge: "Safe default",
      summary: `Leave existing watch histories on Plekt and ${serverName} unchanged. Only new activity from now on will sync.`,
      warning: "",
      confirmCheckboxLabel: "",
      danger: false,
      disabled: false,
      disabledReason: "",
    },
    {
      id: "add_missing",
      title: "Preview missing watches",
      badge: "Add only",
      summary: "Copy missing watches to " + serverName + " without importing, removing or re-dating existing plays.",
      warning: "Only matched watches in the selected libraries will be sent. Uncertain matches stay unchanged." +
        (caps.provider === "silo" ? " Silo may confirm a watch without preserving its original date." : ""),
      confirmCheckboxLabel: "Scan these libraries and show the counts before I decide.",
      danger: false, disabled: !canOutbound, disabledReason,
    },
    {
      id: "plekt_source_of_truth",
      title: "Set Plekt as Source of Truth",
      badge: "Overwrites server",
      summary: `Push Plekt's current watched states and resume positions to ${serverName}.`,
      warning: `Warning: This overwrites watch states on ${serverName} with Plekt's current history. Items watched on ${serverName} that are unwatched in Plekt will be marked unplayed on ${serverName}. Plekt's history is not modified.`,
      confirmCheckboxLabel: `I understand this will overwrite conflicting watch states on ${serverName}.`,
      danger: true,
      disabled: !canOutbound && !caps.canReceiveUnwatched,
      disabledReason: caps.canReceiveUnwatched ? "" : disabledReason,
    },
    {
      id: "combine",
      title: "Combine Watched States",
      badge: "Two-way merge",
      summary: `Add missing watched items from ${serverName} into Plekt, and push Plekt's watched items and resume positions to ${serverName}.`,
      warning: `Warning: This merges watched history from both Plekt and ${serverName}. Missing watched items on ${serverName} will be imported into Plekt, and Plekt's watched items and resume positions will be marked watched on ${serverName}. Neither side unmarks existing watches.`,
      confirmCheckboxLabel: `I understand both Plekt and ${serverName} will receive merged watched states.`,
      danger: false,
      disabled: !canOutbound,
      disabledReason,
    },
    {
      id: "server_source_of_truth",
      title: `Set ${serverName} as Source of Truth`,
      badge: "Overwrites Plekt",
      summary: `Create a recovery backup of Plekt first, then make ${serverName}'s watched states replace Plekt's current watched states.`,
      warning: `Warning: This creates a recovery backup in Settings → Backup, then replaces Plekt's watched states with ${serverName}'s watched states. Items in Plekt that ${serverName} does not report as watched will be marked unwatched in Plekt.`,
      confirmCheckboxLabel: `I understand Plekt will be backed up and its watch states replaced with ${serverName}'s.`,
      danger: true,
      disabled: false,
      disabledReason: "",
    },
  ];
}

export function transferOptions(serverName, caps, addOnly = true, { recheck = false } = {}) {
  const options = initialSyncOptionDefinitions(serverName, caps).filter(o => !addOnly || ["skip", "add_missing"].includes(o.id));
  // Recheck from Initial sync is already an explicit choice to preview missing watches.
  return recheck ? options.filter((option) => option.id === "add_missing") : options;
}

export function openInitialServerSyncModal(connections = [], {
  addOnly = true,
  startMode = "",
  recheck = false,
  notice = "",
  reloadConfig = null,
  onToast = () => {},
} = {}) {
  const list = (Array.isArray(connections) ? connections : [connections]).filter((c) => c && c.connectionId);
  if (!list.length) return null;

  closeSettingsModals();
  const opener = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay";

  let activeConn = list[0];
  let selectedMode = startMode === "add_missing" || recheck ? "add_missing" : "skip";
  let libraries = [];
  let selectedLibIds = new Set();
  let libsLoaded = false;
  let libsLoading = false;
  let activeOperationId = "";
  let confirmOpen = false;
  let previewController = null;
  let cancelled = false;
  let closed = false;

  const dialog = document.createElement("div");
  dialog.className = "edit-dialog settings-modal settings-modal--initial-sync";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Initial Watch-State Sync");
  overlay.appendChild(dialog);

  const onKeydown = (event) => trapDialogKey(event, overlay, () => {
    if (previewController) previewController.abort();
    else if (!activeOperationId && !confirmOpen) close();
  });

  function close() {
    if (closed) return;
    closed = true;
    previewController?.abort();
    if (confirmOpen) dismissActiveConfirmDialog();
    if (activeOperationId) {
      bannerState.ownedByModal = false;
      void refreshInitialServerSyncBanner({ reloadConfig, onToast });
    }
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener && opener.isConnected !== false) opener.focus?.();
  }

  async function loadServerLibrariesIfNeeded() {
    const requested = activeConn;
    const caps = connectionSyncCapabilities(activeConn, state.savedConfig);
    if (caps.hasMonitoredLibraries) {
      libsLoaded = true;
      libsLoading = false;
      libraries = [];
      render();
      return;
    }
    libsLoading = true;
    libsLoaded = false;
    render();
    try {
      const connId = encodeURIComponent(activeConn.connectionId);
      const res = await fetch(`/api/library-monitoring/${connId}/libraries`, { headers: authHeaders(), cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (activeConn.connectionId !== requested.connectionId) return;
      libraries = Array.isArray(body?.libraries) ? body.libraries : [];
      selectedLibIds = new Set(Array.isArray(body?.selection?.selectedIds) ? body.selection.selectedIds.map(String) : []);
    } catch {
      if (activeConn.connectionId === requested.connectionId) libraries = [];
    } finally {
      if (activeConn.connectionId !== requested.connectionId) return;
      libsLoading = false;
      libsLoaded = true;
      render();
    }
  }

  async function persistSelectedLibrariesIfNeeded() {
    const caps = connectionSyncCapabilities(activeConn, state.savedConfig);
    if (caps.hasMonitoredLibraries) return;
    const connId = encodeURIComponent(activeConn.connectionId);
    const response = await fetch(`/api/library-monitoring/${connId}`, {
      method: "PUT",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId: activeConn.connectionId, selectedIds: [...selectedLibIds] }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) {
      throw new Error(body.error || "Could not save monitored libraries.");
    }
    await reloadConfig?.();
    if (!connectionSyncCapabilities(activeConn, state.savedConfig).hasMonitoredLibraries) {
      throw new Error("Reopen the server after saving your libraries.");
    }
  }

  function render() {
    const config = state.savedConfig || {};
    const freshConn = listConfiguredConnections(config).find((c) => c.connectionId === activeConn.connectionId) || activeConn;
    activeConn = freshConn;
    const serverName = serverDisplayName(activeConn, config);
    const caps = connectionSyncCapabilities(activeConn, config);
    const options = transferOptions(serverName, caps, addOnly, { recheck });
    const activeOption = options.find((opt) => opt.id === selectedMode) || options[0];
    if (activeOption?.disabled) selectedMode = options.find((opt) => !opt.disabled)?.id || (recheck ? "add_missing" : "skip");
    const currentOption = options.find((opt) => opt.id === selectedMode) || options[0] || { id: "skip", title: "Skip", warning: "", confirmCheckboxLabel: "", danger: false };
    const needsLibSelection = !caps.hasMonitoredLibraries;
    const showModeChooser = !recheck && options.length > 1;

    const multiServerBar = list.length > 1 ? `
      <div class="initial-sync-server-tabs" role="tablist" aria-label="Newly connected servers">
        ${list.map((c) => {
          const sName = serverDisplayName(c, config);
          const isActive = c.connectionId === activeConn.connectionId;
          return `<button type="button" class="${isActive ? "button-primary button-small" : "button-ghost button-small"}" data-initial-sync-conn="${escapeAttribute(c.connectionId)}">${escapeHtml(sName)}</button>`;
        }).join("")}
      </div>
    ` : "";

    const librarySection = needsLibSelection ? `
      <section class="initial-sync-libraries">
        <div class="initial-sync-section-head">
          <b>Monitored libraries for ${escapeHtml(serverName)}</b>
          <span class="muted-copy">Select at least one library to include in initial sync and ongoing monitoring.</span>
        </div>
        ${libsLoading ? `<p class="muted-copy">Loading libraries from ${escapeHtml(serverName)}…</p>` : (
          libraries.length ? `
            <div class="library-monitoring-checklist" role="group" aria-label="Monitored libraries">
              ${libraries.map((lib) => `
                <label class="library-monitoring-item">
                  <input type="checkbox" data-initial-sync-lib value="${escapeAttribute(lib.id)}" ${selectedLibIds.has(String(lib.id)) ? "checked" : ""} />
                  <span class="library-monitoring-item-copy">
                    <span class="library-monitoring-item-name">${escapeHtml(lib.name)}</span>
                    <span class="library-monitoring-item-meta">${escapeHtml(formatLibraryDisambiguator(lib))}</span>
                  </span>
                </label>
              `).join("")}
            </div>
          ` : `<p class="muted-copy">No libraries were found yet. You can still configure libraries under Media Servers later.</p>`
        )}
      </section>
    ` : "";

    dialog.innerHTML = `
      <header class="settings-modal-head">
        <h3>${recheck ? "Recheck missing watches" : addOnly ? "Add missing watches" : "Initial Watch-State Sync"}: ${escapeHtml(serverName)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body initial-sync-modal-body">
        ${multiServerBar}
        ${notice ? `<p class="initial-sync-warning" role="note">${escapeHtml(notice)}</p>` : ""}
        <p class="muted-copy initial-sync-intro">${recheck
          ? "Scan this server again for watches Plekt has that it is missing. Existing watches stay unchanged."
          : addOnly
            ? `Preview what Plekt can add to this server. Existing watches stay unchanged.${isUserRoleSession() ? "" : " You can return later in Sync tools."}`
            : "Choose how to merge or replace watch history. Review the direction and warning before confirming."}</p>
        ${librarySection}
        ${showModeChooser ? `<div class="initial-sync-options${needsLibSelection ? " hidden" : ""}" role="radiogroup" aria-label="Initial sync options">
          ${options.map((opt) => `
            <label class="settings-choice-option initial-sync-option${selectedMode === opt.id ? " is-selected" : ""}${opt.disabled ? " is-disabled" : ""}">
              <input type="radio" name="initialSyncMode" value="${escapeAttribute(opt.id)}" ${selectedMode === opt.id ? "checked" : ""} ${opt.disabled ? "disabled" : ""} />
              <span class="settings-choice-option-body">
                <span class="settings-choice-option-title">
                  <span>${escapeHtml(opt.title)}</span>
                  <span class="initial-sync-badge${opt.danger ? " is-danger" : ""}">${escapeHtml(opt.badge)}</span>
                </span>
                <span class="settings-choice-option-description settings-choice-option-description--block">${escapeHtml(opt.summary)}</span>
                ${opt.disabled && opt.disabledReason ? `<span class="initial-sync-disabled-reason">${escapeHtml(opt.disabledReason)}</span>` : ""}
              </span>
            </label>
          `).join("")}
        </div>` : `<input type="hidden" name="initialSyncMode" value="${escapeAttribute(selectedMode)}" />`}
        ${currentOption.warning ? `
          <div class="initial-sync-warning${currentOption.danger ? " is-danger" : ""}" role="alert" data-initial-sync-warning>
            <p class="initial-sync-warning-text">${escapeHtml(currentOption.warning)}</p>
            <label class="initial-sync-confirm-check">
              <input type="checkbox" data-initial-sync-confirm-box />
              <span>${escapeHtml(currentOption.confirmCheckboxLabel)}</span>
            </label>
          </div>
        ` : ""}
        <div class="initial-sync-progress hidden" data-initial-sync-progress>
          <p class="initial-sync-progress-state" data-initial-sync-progress-state>Starting initial sync…</p>
          <pre class="force-sync-terminal initial-sync-terminal" data-initial-sync-terminal></pre>
        </div>
        <p class="settings-modal-status message" role="status" aria-live="polite" data-tone="muted" data-initial-sync-status></p>
      </div>
      <footer class="settings-modal-foot">
        <div class="settings-modal-actions">
          <button class="button-ghost hidden" type="button" data-initial-sync-cancel-op>Cancel operation</button>
          <button class="button-ghost" type="button" data-initial-sync-skip>${recheck ? "Cancel" : selectedMode === "skip" ? "Finish" : "Skip for now"}</button>
          <button class="${currentOption.danger ? "button-danger" : "button-primary"}${selectedMode === "skip" ? " hidden" : ""}" type="button" data-initial-sync-run disabled>${escapeHtml(recheck ? "Preview missing watches" : currentOption.title)}</button>
        </div>
      </footer>
    `;

    const statusEl = dialog.querySelector("[data-initial-sync-status]");
    const confirmBox = dialog.querySelector("[data-initial-sync-confirm-box]");
    const runBtn = dialog.querySelector("[data-initial-sync-run]");
    const skipBtn = dialog.querySelector("[data-initial-sync-skip]");
    const cancelOpBtn = dialog.querySelector("[data-initial-sync-cancel-op]");

    if (skipBtn && needsLibSelection) skipBtn.textContent = selectedLibIds.size ? "Save libraries and continue" : "Close";
    const syncRunEnabled = () => {
      if (!runBtn) return;
      if (selectedMode === "skip") {
        runBtn.disabled = true;
        return;
      }
      const hasLibs = !needsLibSelection || selectedLibIds.size > 0;
      runBtn.disabled = !(confirmBox?.checked && hasLibs);
    };

    dialog.querySelector(".settings-modal-close")?.addEventListener("click", () => {
      if (previewController || (!activeOperationId && !confirmOpen)) close();
    });
    skipBtn?.addEventListener("click", async () => {
      if (activeOperationId || confirmOpen) return;
      try {
        if (needsLibSelection && selectedLibIds.size > 0) {
          await persistSelectedLibrariesIfNeeded();
          if (selectedMode === "skip") { await loadServerLibrariesIfNeeded(); render(); return; }
        }
      } catch (error) {
        if (statusEl) statusEl.textContent = error?.message || "Could not save monitored libraries.";
        return;
      }
      close();
    });

    dialog.querySelectorAll("[data-initial-sync-conn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = list.find((c) => c.connectionId === btn.dataset.initialSyncConn);
        if (!next || activeOperationId || confirmOpen) return;
        activeConn = next;
        selectedMode = recheck || startMode === "add_missing" ? "add_missing" : "skip";
        loadServerLibrariesIfNeeded();
      });
    });

    dialog.querySelectorAll("[data-initial-sync-lib]").forEach((box) => {
      box.addEventListener("change", () => {
        const id = String(box.value || "");
        if (box.checked) selectedLibIds.add(id);
        else selectedLibIds.delete(id);
        if (skipBtn) skipBtn.textContent = selectedLibIds.size ? "Save libraries and continue" : "Close";
        syncRunEnabled();
      });
    });

    dialog.querySelectorAll('input[name="initialSyncMode"]').forEach((radio) => {
      radio.addEventListener("change", () => {
        selectedMode = radio.value;
        render();
      });
    });

    confirmBox?.addEventListener("change", syncRunEnabled);

    cancelOpBtn?.addEventListener("click", async () => {
      if (previewController) { previewController.abort(); return; }
      if (!activeOperationId || cancelled) return;
      cancelled = true;
      cancelOpBtn.disabled = true;
      cancelOpBtn.textContent = "Cancelling…";
      await fetch("/api/server-initial-sync/cancel", {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ id: activeOperationId }),
      }).catch(() => null);
    });

    runBtn?.addEventListener("click", async () => {
      if (runBtn.disabled || activeOperationId || confirmOpen) return;
      const opt = options.find((o) => o.id === selectedMode);
      if (!opt || opt.id === "skip") return;
      let ok = false;
      let preview;
      confirmOpen = true;
      const choices = dialog.querySelectorAll('input[name="initialSyncMode"], [data-initial-sync-confirm-box], [data-initial-sync-lib]');
      const enabled = [...choices].filter(el => !el.disabled);
      enabled.forEach(el => { el.disabled = true; });
      try {
        if (opt.id === "add_missing") {
          await persistSelectedLibrariesIfNeeded();
          if (closed) return;
          previewController = new AbortController();
          cancelOpBtn.textContent = "Cancel preview";
          cancelOpBtn.classList.remove("hidden");
          if (statusEl) statusEl.textContent = "Checking watched items. Large libraries can take several minutes.";
          const response = await fetch("/api/server-initial-sync", {
            signal: previewController.signal,
            method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ connectionId: activeConn.connectionId, mode: opt.id, preview: true }),
          });
          preview = await response.json();
          previewController.signal.throwIfAborted();
          previewController = null;
          cancelOpBtn.classList.add("hidden");
          cancelOpBtn.textContent = "Cancel operation";
          if (!response.ok || !preview.revision) throw new Error(preview.error || "Preview unavailable.");
          if (statusEl) statusEl.textContent = "";
        }
        ok = await openConfirmDialog({
          title: `Confirm: ${opt.title}`,
          body: preview ? [preview.label, preview.libraries.join(", "), preview.missing + " missing · " + preview.already + " already watched · " + preview.held + " held", opt.warning].join("\n") : `${opt.warning}\n\nRun "${opt.title}" for ${serverName} now?`,
          confirmLabel: preview ? "Add missing watches" : `Yes, run ${opt.title}`,
          cancelLabel: "Back",
          danger: opt.danger,
        });
      } catch (error) {
        if (statusEl) statusEl.textContent = previewController?.signal.aborted ? "Preview cancelled. No watches sent." : error.message;
        return;
      } finally {
        if (previewController) {
          previewController = null;
          cancelOpBtn.classList.add("hidden");
          cancelOpBtn.textContent = "Cancel operation";
        }
        confirmOpen = false;
        enabled.forEach(el => { el.disabled = false; });
      }
      if (!ok || closed) return;

      runBtn.disabled = true;
      skipBtn.disabled = true;
      dialog.querySelectorAll('input[name="initialSyncMode"], [data-initial-sync-confirm-box], [data-initial-sync-lib]').forEach((el) => { el.disabled = true; });
      if (statusEl) {
        statusEl.textContent = `Starting ${opt.title}…`;
        statusEl.dataset.tone = "muted";
      }

      try {
        if (!preview) await persistSelectedLibrariesIfNeeded();
        const startRes = await fetch("/api/server-initial-sync", {
          method: "POST",
          headers: { ...authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            connectionId: activeConn.connectionId,
            mode: opt.id,
            revision: preview?.revision,
            confirmed: true,
          }),
        });
        const startBody = await startRes.json().catch(() => ({}));
        if (!startRes.ok || !startBody.operationId) {
          throw new Error(startBody.error || "Could not start initial server sync.");
        }

        activeOperationId = startBody.operationId;
        syncBannerWithModalOperation({
          operationId: activeOperationId,
          title: serverName,
          mode: opt.id,
        });
        const progressBox = dialog.querySelector("[data-initial-sync-progress]");
        const progressState = dialog.querySelector("[data-initial-sync-progress-state]");
        const terminal = dialog.querySelector("[data-initial-sync-terminal]");
        progressBox?.classList.remove("hidden");
        cancelOpBtn?.classList.remove("hidden");

        while (!closed) {
          const stRes = await fetch(`/api/server-initial-sync/status?id=${encodeURIComponent(activeOperationId)}`, {
            headers: authHeaders(),
            cache: "no-store",
          });
          const activity = await stRes.json().catch(() => ({}));
          if (!stRes.ok || !activity.status) {
            throw new Error("Transfer status unavailable. Check Sync Activity before starting another transfer.");
          }
          if (terminal && Array.isArray(activity.lines)) {
            terminal.textContent = formatTerminalLines(activity.lines);
            terminal.scrollTop = terminal.scrollHeight;
          }
          if (activity && (activity.status || Array.isArray(activity.lines))) {
            syncBannerWithModalOperation({
              operationId: activeOperationId,
              title: serverName,
              mode: opt.id,
              activity,
              ownedByModal: !activity.status || activity.status === "running",
              handledCompletion: Boolean(activity.status && activity.status !== "running"),
            });
          }
          if (activity.status && activity.status !== "running") {
            activeOperationId = "";
            cancelOpBtn?.classList.add("hidden");
            skipBtn.disabled = false;
            skipBtn.textContent = "Close";
            if (activity.status === "completed") {
              const message = transferOutcome(activity.result) || `${opt.title} finished for ${serverName}.`;
              const tone = activity.result?.held ? "warning" : "success";
              if (progressState) progressState.textContent = activity.result?.held ? "Needs review" : "Complete";
              if (statusEl) {
                statusEl.textContent = message;
                statusEl.dataset.tone = tone;
              }
              onToast(message, tone);
              await reloadConfig?.();
            } else {
              const errMsg = activity.error || (activity.status === "cancelled" ? "Initial sync was cancelled." : "Initial sync failed.");
              if (progressState) progressState.textContent = errMsg;
              if (statusEl) {
                statusEl.textContent = `✘ ${errMsg}`;
                statusEl.dataset.tone = "error";
              }
              onToast(errMsg, "error");
            }
            break;
          }
          await waitPollInterval(1200);
        }
      } catch (error) {
        const started = Boolean(activeOperationId);
        activeOperationId = "";
        skipBtn.disabled = false;
        if (started) {
          skipBtn.textContent = "Close";
          cancelOpBtn?.classList.add("hidden");
          bannerState.ownedByModal = false;
          void refreshInitialServerSyncBanner({ reloadConfig, onToast });
        } else {
          enabled.forEach(el => { el.disabled = false; });
          syncRunEnabled();
        }
        if (statusEl) {
          statusEl.textContent = `✘ ${error?.message || "Initial server sync failed."}`;
          statusEl.dataset.tone = "error";
        }
        onToast(error?.message || "Initial server sync failed.", "error");
      }
    });

    syncRunEnabled();
  }

  document.addEventListener("keydown", onKeydown, true);
  document.body.appendChild(overlay);
  render();
  if (!libsLoaded && !libsLoading) loadServerLibrariesIfNeeded();

  return { overlay, dialog, close };
}
