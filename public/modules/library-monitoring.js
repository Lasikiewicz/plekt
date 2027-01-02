// Per-user, per-server library monitoring checklist (keyed by connectionId or
// legacy provider key) and the persistent app-wide warning banner when any
// connected server has zero selected libraries.
import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.12";
import { findConnection, formatServerLabel, providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.12";

const PROVIDERS = ["plex", "emby", "jellyfin", "silo"];
const PROVIDER_LABELS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };

const discoveryCache = new Map();
const draftSelection = new Map();
const busyTargets = new Set();
// Onboarding hosts save on every tick; a tick made while a save is running is
// saved once that save finishes.
const autosavePending = new Set();
// Open/closed choice per target survives re-renders.
const disclosureOpen = new Map();

function authHeaders() {
  return buildAuthHeaders(state.token);
}

export function formatLibraryTypeLabel(lib = {}) {
  const type = String(lib.type || lib.collectionType || "").trim().toLowerCase();
  const base = type === "movie" || type === "movies"
    ? "Movies"
    : type === "show" || type === "tvshows"
      ? "TV Shows"
      : type === "homevideos"
        ? "Home Videos"
        : type === "musicvideos"
          ? "Music Videos"
          : "Mixed";
  if (lib.isPersonalMedia) return `${base} · Personal Media`;
  return base;
}

export function formatLibraryDisambiguator(lib = {}) {
  const typeLabel = formatLibraryTypeLabel(lib);
  if (!lib.duplicateName) return typeLabel;
  const rawId = String(lib.id || "").trim();
  const shortId = rawId.length > 8 ? rawId.slice(0, 8) : rawId;
  return shortId ? `${typeLabel} · ID ${shortId}` : typeLabel;
}

export function formatUnselectedBannerCopy(unselected = []) {
  const list = Array.isArray(unselected) ? unselected : [];
  if (!list.length) return "";
  const names = list.map((item) => item.label || PROVIDER_LABELS[item.provider] || item.provider).filter(Boolean);
  const joined = names.length === 1
    ? names[0]
    : names.length === 2
      ? `${names[0]} and ${names[1]}`
      : `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
  const hasMismatch = list.some((item) => item.reason === "server_mismatch");
  return hasMismatch
    ? `Library monitoring is paused for ${joined} because no libraries are selected or the connected server changed. Select the libraries you want Plekt to monitor.`
    : `Library monitoring is paused for ${joined} because no libraries are selected yet. Select which libraries Plekt monitors before activity can sync.`;
}

function collectUnselectedTargets(config = {}) {
  const connMap = config?.libraryMonitoring?.connections;
  if (connMap && typeof connMap === "object" && Object.keys(connMap).length > 0) {
    const items = [];
    for (const [connectionId, entry] of Object.entries(connMap)) {
      if (!entry?.connected || entry.hasSelectedLibraries) continue;
      const label = formatServerLabel(config, {
        connectionId,
        provider: entry.provider,
        serverId: entry.connectionServerId || entry.serverId,
        serverName: entry.serverName,
      }) || providerDisplayName(entry.provider) || connectionId;
      items.push({
        connectionId,
        provider: entry.provider,
        label,
        reason: entry.reason || "not_configured",
      });
    }
    return items;
  }
  return config?.libraryMonitoring?.unselectedConnectedProviders || [];
}

export function renderLibrarySelectionBanner(config = state.savedConfig) {
  const banner = document.querySelector("#librarySelectionBanner");
  if (!banner) return;
  const unselected = collectUnselectedTargets(config);
  if (!state.token || !unselected.length) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  const copy = formatUnselectedBannerCopy(unselected);
  banner.classList.remove("hidden");
  banner.innerHTML = `
    <div class="library-selection-banner-copy">
      <strong class="library-selection-banner-title">No libraries selected</strong>
      <span class="library-selection-banner-text">${escapeHtml(copy)}</span>
    </div>
    <a class="button-primary library-selection-banner-link" href="/settings/media-servers">Select libraries</a>
  `;
  const link = banner.querySelector(".library-selection-banner-link");
  if (link) {
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      window.history.pushState({}, "", "/settings/media-servers");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
  }
}

export function formatManualWatchReviewBlockCopy(block = {}) {
  const label = PROVIDER_LABELS[String(block.provider || "").toLowerCase()] || "media server";
  const article = /^[aeiou]/i.test(label) ? "an" : "a";
  const count = Math.max(Number(block.affectedCount) || 0, 0);
  const countLabel = count === 1 ? "1 item" : `${count} items`;
  const status = String(block.status || "").trim();

  if (status === "server_mismatch") {
    return {
      title: `Confirm and Dismiss will fail for ${countLabel} from ${label}`,
      text: `These reviews came from ${article} ${label} server that no longer matches the libraries Plekt is monitoring (the connection changed, was replaced, or is no longer active). Open Settings → Media Servers, refresh that server's library list, select the libraries to monitor, then try Confirm or Dismiss again. You can also remove a blocked review here; removing it clears the review without changing watch state.`,
    };
  }
  if (status === "provider_disabled") {
    return {
      title: `Confirm and Dismiss will fail for ${countLabel} from ${label}`,
      text: `The ${label} connection these reviews came from is disabled. Re-enable it or select libraries on the active ${label} server in Settings → Media Servers, then try Confirm or Dismiss again. You can also remove a blocked review here; removing it clears the review without changing watch state.`,
    };
  }
  if (status === "not_configured") {
    return {
      title: `Confirm and Dismiss will fail until ${label} libraries are selected`,
      text: `${countLabel} waiting here ${count === 1 ? "needs" : "need"} monitored ${label} libraries before Plekt can save a decision. Open Settings → Media Servers, select the libraries to monitor, then try Confirm or Dismiss again.`,
    };
  }
  return {
    title: `Confirm and Dismiss may fail for ${countLabel} from ${label}`,
    text: `${block.reason || block.diagnostic || `Library monitoring is blocking decisions for ${label}.`} Open Settings → Media Servers to fix monitoring, then try again.`,
  };
}

function bindMediaServersBannerLink(link) {
  if (!link) return;
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    window.history.pushState({}, "", "/settings/media-servers");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

export function renderManualWatchReviewDecisionBanner(blocks = state.manualWatchReviewDecisionBlocks) {
  const banner = document.querySelector("#manualWatchReviewDecisionBanner");
  if (!banner) return;
  const list = Array.isArray(blocks) ? blocks.filter((block) => block && block.status) : [];
  if (!state.token || !list.length) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  banner.classList.remove("hidden");
  banner.innerHTML = list.map((block) => {
    const copy = formatManualWatchReviewBlockCopy(block);
    return `
      <div class="library-selection-banner manual-watch-review-decision-banner" role="status">
        <div class="library-selection-banner-copy">
          <strong class="library-selection-banner-title">${escapeHtml(copy.title)}</strong>
          <span class="library-selection-banner-text">${escapeHtml(copy.text)}</span>
        </div>
        <a class="button-primary library-selection-banner-link" href="/settings/media-servers">Open Media Servers</a>
      </div>
    `;
  }).join("");
  banner.querySelectorAll(".library-selection-banner-link").forEach(bindMediaServersBannerLink);
}

const EMPTY_MONITORING = Object.freeze({
  connected: false,
  hasSelectedLibraries: false,
  selectedIds: [],
  storedSelectedIds: [],
  selectedLibraries: [],
  serverId: "",
  serverName: "",
  serverMismatch: false,
  revision: 0,
  reason: "not_configured",
});

export function monitoringStateForTarget(targetKey, config = state.savedConfig) {
  const key = String(targetKey || "").trim();
  if (!key) return { ...EMPTY_MONITORING };
  const connEntry = config?.libraryMonitoring?.connections?.[key];
  if (connEntry) return connEntry;
  if (PROVIDERS.includes(key)) {
    return config?.libraryMonitoring?.providers?.[key] || { ...EMPTY_MONITORING };
  }
  const conn = findConnection(config, key);
  if (conn) {
    const byId = config?.libraryMonitoring?.connections?.[conn.connectionId];
    if (byId) return byId;
    if (conn.isPrimary || conn.connectionId.startsWith("legacy:")) {
      return config?.libraryMonitoring?.providers?.[conn.provider] || { ...EMPTY_MONITORING, connected: Boolean(conn.connected), provider: conn.provider };
    }
    return {
      ...EMPTY_MONITORING,
      provider: conn.provider,
      connectionId: conn.connectionId,
      connected: Boolean(conn.connected),
      serverId: conn.serverId,
      serverName: conn.serverName,
    };
  }
  return { ...EMPTY_MONITORING };
}

function targetDisplayLabel(targetKey, monitoring = {}, config = state.savedConfig) {
  if (PROVIDERS.includes(targetKey)) return PROVIDER_LABELS[targetKey] || targetKey;
  const conn = findConnection(config, targetKey);
  if (conn) return formatServerLabel(config, conn) || providerDisplayName(conn.provider);
  return formatServerLabel(config, {
    connectionId: targetKey,
    provider: monitoring.provider,
    serverId: monitoring.connectionServerId || monitoring.serverId,
    serverName: monitoring.serverName,
  }) || PROVIDER_LABELS[monitoring.provider] || targetKey;
}

// Targets whose ticks the user changed and has not saved yet.
const editedTargets = new Set();

function getDraftSet(targetKey, monitoring) {
  if (!draftSelection.has(targetKey)) {
    const initial = monitoring.serverMismatch ? [] : (monitoring.selectedIds || []);
    draftSelection.set(targetKey, new Set(initial.map(String)));
  }
  return draftSelection.get(targetKey);
}

function monitoringPanelContainers(targetKey) {
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(targetKey)
    : targetKey.replace(/["\\]/g, "\\$&");
  const selectors = [`[data-library-monitoring-connection="${escaped}"]`];
  if (PROVIDERS.includes(targetKey)) {
    selectors.push(`#${targetKey}LibraryMonitoringPanel`, `[data-library-monitoring-panel="${targetKey}"]`);
  }
  return [...document.querySelectorAll(selectors.join(", "))];
}

// Whether the Settings disclosure opens on its own: monitoring paused or the
// server changed, unsaved changes, or an error to read.
export function libraryMonitoringNeedsAttention({ hasSelectedLibraries = false, serverMismatch = false, userChanged = false, error = false } = {}) {
  return !hasSelectedLibraries || serverMismatch || userChanged || error;
}

function usesDisclosureLayout(container, targetKey) {
  if (container.dataset.libraryMonitoringMode === "inline") return false;
  if (container.dataset.libraryMonitoringMode === "disclosure") return true;
  return container.id === `${targetKey}LibraryMonitoringPanel`;
}

function renderTargetMonitoringPanel(targetKey, { statusMessage = "", statusTone = "muted", config = state.savedConfig, hosts = null } = {}) {
  const containers = hosts ? (Array.isArray(hosts) ? hosts : [hosts]) : monitoringPanelContainers(targetKey);
  if (!containers.length) return;

  const monitoring = monitoringStateForTarget(targetKey, config);
  const label = targetDisplayLabel(targetKey, monitoring, config);

  if (!monitoring.connected) {
    discoveryCache.delete(targetKey);
    draftSelection.delete(targetKey);
    for (const container of containers) {
      container.innerHTML = "";
      container.classList.add("hidden");
    }
    return;
  }

  const discovered = discoveryCache.get(targetKey);
  const isBusy = busyTargets.has(targetKey);
  const selectedCount = monitoring.selectedIds?.length || 0;
  const dotClass = monitoring.hasSelectedLibraries ? "status-ready" : "status-warning";
  const dotText = monitoring.serverMismatch
    ? "Re-selection required"
    : monitoring.hasSelectedLibraries
      ? `${selectedCount} ${selectedCount === 1 ? "library" : "libraries"} monitored`
      : "Monitoring paused (0 selected)";

  const warningHtml = monitoring.serverMismatch
    ? `<p class="library-monitoring-notice library-monitoring-notice-warning" role="alert">Connected ${escapeHtml(label)} server identity changed. Nothing is monitored until you review and save libraries for this server.</p>`
    : !monitoring.hasSelectedLibraries
      ? `<p class="library-monitoring-notice library-monitoring-notice-warning" role="status">Monitoring is paused for ${escapeHtml(label)}. Select at least one library below and save before Plekt records watches, reviews, or sync writes for this server.</p>`
      : monitoring.inheritedFromAdmin
        ? `<p class="library-monitoring-notice">Using your administrator's library choice until you save your own. Only checked libraries are monitored.</p>`
        : `<p class="library-monitoring-notice">Only checked libraries are monitored. Unchecked and newly created libraries stay ignored.</p>`;

  let listHtml = "";
  if (!discovered && isBusy) {
    listHtml = `<p class="muted-copy library-monitoring-loading">Loading ${escapeHtml(label)} libraries…</p>`;
  } else if (discovered?.error) {
    listHtml = `<p class="library-monitoring-notice library-monitoring-notice-error" role="alert">${escapeHtml(discovered.error)} Existing saved choices were kept unchanged.</p>`;
  } else if (discovered) {
    const draft = getDraftSet(targetKey, monitoring);
    const liveLibraries = discovered.libraries || [];
    const unavailable = discovered.unavailableLibraries || [];

    if (!liveLibraries.length && !unavailable.length) {
      listHtml = `<p class="muted-copy">No video libraries were returned by ${escapeHtml(label)} for this account.</p>`;
    } else {
      const liveRows = liveLibraries.map((lib) => {
        const checked = draft.has(String(lib.id));
        const subtitle = formatLibraryDisambiguator(lib);
        return `
          <label class="library-monitoring-item">
            <input type="checkbox"
              data-library-monitoring-check="${escapeAttribute(targetKey)}"
              value="${escapeAttribute(lib.id)}"
              ${checked ? "checked" : ""}
              ${isBusy ? "disabled" : ""} />
            <span class="library-monitoring-item-copy">
              <span class="library-monitoring-item-name">${escapeHtml(lib.name)}</span>
              <span class="library-monitoring-item-meta">${escapeHtml(subtitle)}</span>
            </span>
          </label>
        `;
      }).join("");

      const unavailableRows = unavailable.map((lib) => `
        <div class="library-monitoring-item library-monitoring-item-unavailable" role="note">
          <span class="status-dot status-warning">Unavailable</span>
          <span class="library-monitoring-item-copy">
            <span class="library-monitoring-item-name">${escapeHtml(lib.name || lib.id)}</span>
            <span class="library-monitoring-item-meta">Previously selected, but no longer accessible on ${escapeHtml(label)}. Saving removes it from active monitoring.</span>
          </span>
        </div>
      `).join("");

      listHtml = `<div class="library-monitoring-checklist" role="group" aria-label="${escapeAttribute(label)} monitored libraries">${liveRows}${unavailableRows}</div>`;
    }
  } else {
    const savedNames = (monitoring.selectedLibraries || []).map((lib) => lib.name).filter(Boolean);
    listHtml = savedNames.length
      ? `<p class="muted-copy">Currently monitored: ${escapeHtml(savedNames.join(", "))}.</p>`
      : `<p class="muted-copy">Load libraries from ${escapeHtml(label)} to choose what Plekt monitors.</p>`;
  }

  const draftSet = discovered && !discovered.error ? getDraftSet(targetKey, monitoring) : null;
  const savedSet = new Set((monitoring.serverMismatch ? [] : (monitoring.selectedIds || [])).map(String));
  const hasChanges = Boolean(
    draftSet && (
      draftSet.size !== savedSet.size
      || [...draftSet].some((id) => !savedSet.has(id))
      || (discovered?.unavailableLibraries?.length > 0)
      || monitoring.serverMismatch
      || monitoring.inheritedFromAdmin
    ),
  );

  const statusHtml = statusMessage
    ? `<p class="library-monitoring-status library-monitoring-status-${escapeAttribute(statusTone)}" role="status">${escapeHtml(statusMessage)}</p>`
    : "";

  // The setup wizard offers one click for "all of them". Nothing is pre-ticked,
  // matching the Plex picker: a library is monitored only once it is chosen.
  const offerSelectAll = discovered && !discovered.error && containers.some((container) => container.hasAttribute?.("data-library-monitoring-select-all"));
  const allSelected = offerSelectAll && (discovered.libraries || []).every((lib) => draftSet.has(String(lib.id)));
  const selectAllHtml = offerSelectAll && discovered.libraries?.length
    ? `<button type="button" class="button-ghost library-monitoring-select-all" data-library-monitoring-all="${escapeAttribute(targetKey)}" ${isBusy || allSelected ? "disabled" : ""}>Select all</button>`
    : "";

  const actionsHtml = `
      <div class="library-monitoring-actions">
        ${selectAllHtml}
        <button type="button" class="button-ghost library-monitoring-refresh" data-library-monitoring-refresh="${escapeAttribute(targetKey)}" ${isBusy ? "disabled" : ""}>
          ${isBusy ? "Loading…" : discovered ? "Refresh libraries" : "Load libraries"}
        </button>
        ${discovered && !discovered.error ? `
          <button type="button" class="button-primary library-monitoring-save" data-library-monitoring-save="${escapeAttribute(targetKey)}" ${isBusy || !hasChanges ? "disabled" : ""}>
            Save libraries
          </button>
        ` : ""}
      </div>`;

  const inlineHtml = `
    <div class="library-monitoring-header">
      <div class="library-monitoring-heading">
        <strong>Monitored libraries</strong>
        <span class="status-dot ${dotClass}">${escapeHtml(dotText)}</span>
      </div>
      ${actionsHtml}
    </div>
    ${warningHtml}
    ${listHtml}
    ${statusHtml}
  `;

  const userChanged = Boolean(draftSet && (
    draftSet.size !== savedSet.size
    || [...draftSet].some((id) => !savedSet.has(id))
    || discovered?.unavailableLibraries?.length > 0
    || monitoring.serverMismatch
  ));
  const open = libraryMonitoringNeedsAttention({
    hasSelectedLibraries: monitoring.hasSelectedLibraries,
    serverMismatch: monitoring.serverMismatch,
    userChanged,
    error: Boolean(discovered?.error) || statusTone === "error",
  }) || disclosureOpen.get(targetKey) === true;
  const disclosureHtml = `
    <details class="sync-tool-details library-monitoring-details" data-library-monitoring-details="${escapeAttribute(targetKey)}"${open ? " open" : ""}>
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">
          <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
          <b>Monitored libraries</b>
        </div>
        <span class="status-dot ${dotClass}">${escapeHtml(dotText)}</span>
      </summary>
      <div class="tool-item-row library-monitoring-body">
        ${warningHtml}
        ${listHtml}
        ${statusHtml}
        ${actionsHtml.replace('class="library-monitoring-actions"', 'class="library-monitoring-actions library-monitoring-body-actions"')}
      </div>
    </details>
  `;

  for (const container of containers) {
    container.classList.remove("hidden");
    container.innerHTML = usesDisclosureLayout(container, targetKey) ? disclosureHtml : inlineHtml;
    bindMonitoringPanel(container, targetKey, monitoring);
  }
}

function bindMonitoringPanel(container, targetKey, monitoring) {
  container.querySelectorAll("[data-library-monitoring-check]").forEach((input) => {
    input.addEventListener("change", () => {
      const draft = getDraftSet(targetKey, monitoring);
      editedTargets.add(targetKey);
      if (input.checked) draft.add(String(input.value));
      else draft.delete(String(input.value));
      if (container.hasAttribute("data-library-monitoring-autosave")) {
        if (busyTargets.has(targetKey)) autosavePending.add(targetKey);
        else void saveTargetLibraries(targetKey);
        return;
      }
      renderTargetMonitoringPanel(targetKey);
    });
  });

  container.querySelector("[data-library-monitoring-refresh]")?.addEventListener("click", () => {
    void loadConnectionLibraries(targetKey, { force: true });
  });

  container.querySelector("[data-library-monitoring-all]")?.addEventListener("click", () => {
    const draft = getDraftSet(targetKey, monitoring);
    editedTargets.add(targetKey);
    for (const lib of discoveryCache.get(targetKey)?.libraries || []) draft.add(String(lib.id));
    renderTargetMonitoringPanel(targetKey);
  });

  container.querySelector("[data-library-monitoring-save]")?.addEventListener("click", () => {
    void saveTargetLibraries(targetKey);
  });

  const details = container.querySelector("[data-library-monitoring-details]");
  details?.addEventListener("toggle", () => {
    disclosureOpen.set(targetKey, details.open);
  });
}

export async function loadConnectionLibraries(targetKey, { force = false } = {}) {
  const key = String(targetKey || "").trim();
  if (!key || !state.token) return;
  const monitoring = monitoringStateForTarget(key);
  if (!monitoring.connected) return;
  if (!force && discoveryCache.has(key)) {
    renderTargetMonitoringPanel(key);
    return;
  }
  if (busyTargets.has(key)) return;

  const label = targetDisplayLabel(key, monitoring);
  busyTargets.add(key);
  renderTargetMonitoringPanel(key);
  try {
    const response = await fetch(`/api/library-monitoring/${encodeURIComponent(key)}/libraries`, {
      headers: authHeaders(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      discoveryCache.set(key, { error: body.error || `Could not load ${label} libraries.` });
    } else {
      discoveryCache.set(key, body);
      const liveIds = new Set((body.libraries || []).map((lib) => String(lib.id)));
      const initial = body.serverMismatch
        ? []
        : (body.selection?.selectedIds || monitoring.selectedIds || []).map(String).filter((id) => liveIds.has(id));
      draftSelection.set(key, new Set(initial));
    }
  } catch (error) {
    discoveryCache.set(key, { error: error?.message || `Could not load ${label} libraries.` });
  } finally {
    busyTargets.delete(key);
    renderTargetMonitoringPanel(key);
  }
}

async function saveTargetLibraries(targetKey) {
  const key = String(targetKey || "").trim();
  if (!key || busyTargets.has(key)) return;
  const monitoring = monitoringStateForTarget(key);
  const discovered = discoveryCache.get(key);
  if (!discovered || discovered.error) return;
  const draft = getDraftSet(key, monitoring);
  const selectedIds = [...draft];
  const label = targetDisplayLabel(key, monitoring);

  busyTargets.add(key);
  renderTargetMonitoringPanel(key, { statusMessage: "Saving library selection…", statusTone: "muted" });
  try {
    const response = await fetch(`/api/library-monitoring/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        selectedIds,
        serverId: discovered.serverId || "",
        expectedRevision: monitoring.revision,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.ok) {
      throw new Error(body.error || `Could not save ${label} libraries.`);
    }
    if (body.libraryMonitoring) {
      state.savedConfig = {
        ...(state.savedConfig || {}),
        libraryMonitoring: body.libraryMonitoring,
      };
    }
    draftSelection.set(key, new Set((body.saved?.selectedIds || []).map(String)));
    editedTargets.delete(key);
    const nextSelection = body.libraryMonitoring?.connections?.[key]
      || body.libraryMonitoring?.providers?.[key]
      || discovered.selection;
    discoveryCache.set(key, {
      ...discovered,
      serverMismatch: false,
      unavailableLibraries: [],
      selection: nextSelection,
    });
    renderLibrarySelectionBanner(state.savedConfig);
    // Clear busy first so the re-rendered checkboxes and buttons are enabled.
    busyTargets.delete(key);
    renderTargetMonitoringPanel(key, {
      statusMessage: selectedIds.length
        ? `Saved ${selectedIds.length} monitored ${selectedIds.length === 1 ? "library" : "libraries"} for ${label}.`
        : `Saved empty selection. Monitoring is paused for ${label}.`,
      statusTone: "success",
    });
    document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  } catch (error) {
    busyTargets.delete(key);
    renderTargetMonitoringPanel(key, {
      statusMessage: error?.message || `Could not save ${label} libraries.`,
      statusTone: "error",
    });
    return error?.message || `Could not save ${label} libraries.`;
  } finally {
    busyTargets.delete(key);
    if (autosavePending.delete(key)) void saveTargetLibraries(key);
  }
}

// A server card's own Save covers the ticks in its Libraries list too.
export async function savePendingLibrarySelection(targetKey) {
  if (!editedTargets.has(targetKey)) return;
  if (busyTargets.has(targetKey)) throw new Error("The library choice is still saving. Try again in a moment.");
  const monitoring = monitoringStateForTarget(targetKey);
  const draft = getDraftSet(targetKey, monitoring);
  const saved = new Set((monitoring.selectedIds || []).map(String));
  if (!monitoring.serverMismatch && draft.size === saved.size && [...draft].every((id) => saved.has(id))) return;
  const problem = await saveTargetLibraries(targetKey);
  if (problem) throw new Error(problem);
}

// Ticks left unsaved by a cancelled card do not come back when it is reopened.
export function discardLibraryDraft(targetKey) {
  if (editedTargets.delete(targetKey)) draftSelection.delete(targetKey);
}

export function renderLibraryMonitoringForConnection(container, connectionId, config = state.savedConfig, { autoLoad = true, mode = "disclosure" } = {}) {
  const key = String(connectionId || "").trim();
  if (!container || !key) return;
  container.dataset.libraryMonitoringConnection = key;
  container.dataset.libraryMonitoringMode = mode;
  const monitoring = monitoringStateForTarget(key, config);
  renderTargetMonitoringPanel(key, { config, hosts: container });
  if (autoLoad && monitoring.connected && !discoveryCache.has(key) && !busyTargets.has(key)) {
    void loadConnectionLibraries(key);
  }
}

export function renderLibraryMonitoringPanels({ autoLoad = true } = {}) {
  renderLibrarySelectionBanner(state.savedConfig);
  const seen = new Set();
  for (const host of document.querySelectorAll("[data-library-monitoring-connection]")) {
    const key = String(host.dataset.libraryMonitoringConnection || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const monitoring = monitoringStateForTarget(key);
    renderTargetMonitoringPanel(key);
    if (autoLoad && monitoring.connected && !discoveryCache.has(key) && !busyTargets.has(key)) {
      void loadConnectionLibraries(key);
    }
  }
  for (const provider of PROVIDERS) {
    if (seen.has(provider)) continue;
    const monitoring = monitoringStateForTarget(provider);
    renderTargetMonitoringPanel(provider);
    if (autoLoad && monitoring.connected && !discoveryCache.has(provider) && !busyTargets.has(provider)) {
      void loadConnectionLibraries(provider);
    }
  }
}

export function resetLibraryMonitoringCache() {
  discoveryCache.clear();
  draftSelection.clear();
  busyTargets.clear();
  autosavePending.clear();
  disclosureOpen.clear();
}
