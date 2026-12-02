// Per-user, per-server library monitoring checklist under Settings > Media
// Servers and the persistent app-wide warning banner when a connected server
// has zero selected libraries.
import { state } from "./state.js?v=2.4.0.0.14";
import { buildAuthHeaders } from "./auth.js?v=2.4.0.0.14";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.4.0.0.14";

const PROVIDERS = ["plex", "emby", "jellyfin"];
const PROVIDER_LABELS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin" };

const discoveryCache = new Map();
const draftSelection = new Map();
const busyProviders = new Set();
// Onboarding hosts save on every tick; a tick made while a save is running is
// saved once that save finishes.
const autosavePending = new Set();
// Settings > Media Servers shows the checklist as a collapsed disclosure; the
// administrator's open/closed choice per provider survives re-renders.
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

export function renderLibrarySelectionBanner(config = state.savedConfig) {
  const banner = document.querySelector("#librarySelectionBanner");
  if (!banner) return;
  const unselected = config?.libraryMonitoring?.unselectedConnectedProviders || [];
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

function monitoringStateFor(provider) {
  return state.savedConfig?.libraryMonitoring?.providers?.[provider] || {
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
  };
}

function getDraftSet(provider, monitoring) {
  if (!draftSelection.has(provider)) {
    const initial = monitoring.serverMismatch ? [] : (monitoring.selectedIds || []);
    draftSelection.set(provider, new Set(initial.map(String)));
  }
  return draftSelection.get(provider);
}

// Settings > Media Servers owns #<provider>LibraryMonitoringPanel; the onboarding
// Media Servers step adds its own [data-library-monitoring-panel] host. Both show
// the same draft, so a change in one is reflected in the other.
function monitoringPanelContainers(provider) {
  return [...document.querySelectorAll(`#${provider}LibraryMonitoringPanel, [data-library-monitoring-panel="${provider}"]`)];
}

// Whether the Settings disclosure opens on its own: monitoring paused or the
// server changed, unsaved changes, or an error to read.
export function libraryMonitoringNeedsAttention({ hasSelectedLibraries = false, serverMismatch = false, userChanged = false, error = false } = {}) {
  return !hasSelectedLibraries || serverMismatch || userChanged || error;
}

function isSettingsContainer(container, provider) {
  return container.id === `${provider}LibraryMonitoringPanel`;
}

function renderProviderMonitoringPanel(provider, { statusMessage = "", statusTone = "muted" } = {}) {
  const containers = monitoringPanelContainers(provider);
  if (!containers.length) return;

  const monitoring = monitoringStateFor(provider);
  const label = PROVIDER_LABELS[provider] || provider;

  if (!monitoring.connected) {
    discoveryCache.delete(provider);
    draftSelection.delete(provider);
    for (const container of containers) {
      container.innerHTML = "";
      container.classList.add("hidden");
    }
    return;
  }

  const discovered = discoveryCache.get(provider);
  const isBusy = busyProviders.has(provider);
  const selectedCount = monitoring.selectedIds?.length || 0;
  const pillClass = monitoring.hasSelectedLibraries ? "status-ready" : "status-warning";
  const pillText = monitoring.serverMismatch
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
    const draft = getDraftSet(provider, monitoring);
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
              data-library-monitoring-check="${escapeAttribute(provider)}"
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
          <span class="status-pill status-warning">Unavailable</span>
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

  const draftSet = discovered && !discovered.error ? getDraftSet(provider, monitoring) : null;
  const savedSet = new Set((monitoring.serverMismatch ? [] : (monitoring.selectedIds || [])).map(String));
  const hasChanges = Boolean(
    draftSet && (
      draftSet.size !== savedSet.size
      || [...draftSet].some((id) => !savedSet.has(id))
      || (discovered?.unavailableLibraries?.length > 0)
      || monitoring.serverMismatch
      // Saving the administrator's choice unchanged makes it the user's own.
      || monitoring.inheritedFromAdmin
    ),
  );

  const statusHtml = statusMessage
    ? `<p class="library-monitoring-status library-monitoring-status-${escapeAttribute(statusTone)}" role="status">${escapeHtml(statusMessage)}</p>`
    : "";

  const actionsHtml = `
      <div class="library-monitoring-actions">
        <button type="button" class="button-ghost library-monitoring-refresh" data-library-monitoring-refresh="${escapeAttribute(provider)}" ${isBusy ? "disabled" : ""}>
          ${isBusy ? "Loading…" : discovered ? "Refresh libraries" : "Load libraries"}
        </button>
        ${discovered && !discovered.error ? `
          <button type="button" class="button-primary library-monitoring-save" data-library-monitoring-save="${escapeAttribute(provider)}" ${isBusy || !hasChanges ? "disabled" : ""}>
            Save libraries
          </button>
        ` : ""}
      </div>`;

  // Onboarding hosts keep the open box with its heading row.
  const html = `
    <div class="library-monitoring-header">
      <div class="library-monitoring-heading">
        <strong>Monitored libraries</strong>
        <span class="status-pill ${pillClass}">${escapeHtml(pillText)}</span>
      </div>
      ${actionsHtml}
    </div>
    ${warningHtml}
    ${listHtml}
    ${statusHtml}
  `;

  // Settings > Media Servers: a disclosure like the server one above it,
  // collapsed unless it needs attention or the administrator left it open. The
  // summary has only the title and status; Refresh / Save sit bottom-right of
  // the body, so they are hidden while it is collapsed.
  // Unsaved changes the user made (an inherited administrator choice alone is not one).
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
  }) || disclosureOpen.get(provider) === true;
  const disclosureHtml = `
    <details class="sync-tool-details library-monitoring-details" data-library-monitoring-details="${escapeAttribute(provider)}"${open ? " open" : ""}>
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">
          <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
          <b>Monitored libraries</b>
        </div>
        <span class="status-pill ${pillClass}">${escapeHtml(pillText)}</span>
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
    container.innerHTML = isSettingsContainer(container, provider) ? disclosureHtml : html;
    bindMonitoringPanel(container, provider, monitoring);
  }
}

function bindMonitoringPanel(container, provider, monitoring) {
  container.querySelectorAll(`[data-library-monitoring-check="${provider}"]`).forEach((input) => {
    input.addEventListener("change", () => {
      const draft = getDraftSet(provider, monitoring);
      if (input.checked) draft.add(String(input.value));
      else draft.delete(String(input.value));
      if (container.hasAttribute("data-library-monitoring-autosave")) {
        if (busyProviders.has(provider)) autosavePending.add(provider);
        else void saveProviderLibraries(provider);
        return;
      }
      renderProviderMonitoringPanel(provider);
    });
  });

  container.querySelector(`[data-library-monitoring-refresh="${provider}"]`)?.addEventListener("click", () => {
    void loadProviderLibraries(provider, { force: true });
  });

  container.querySelector(`[data-library-monitoring-save="${provider}"]`)?.addEventListener("click", () => {
    void saveProviderLibraries(provider);
  });

  const details = container.querySelector(`[data-library-monitoring-details="${provider}"]`);
  details?.addEventListener("toggle", () => {
    disclosureOpen.set(provider, details.open);
  });
}

export async function loadProviderLibraries(provider, { force = false } = {}) {
  if (!PROVIDERS.includes(provider) || !state.token) return;
  const monitoring = monitoringStateFor(provider);
  if (!monitoring.connected) return;
  if (!force && discoveryCache.has(provider)) {
    renderProviderMonitoringPanel(provider);
    return;
  }
  if (busyProviders.has(provider)) return;

  busyProviders.add(provider);
  renderProviderMonitoringPanel(provider);
  try {
    const response = await fetch(`/api/library-monitoring/${encodeURIComponent(provider)}/libraries`, {
      headers: authHeaders(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      discoveryCache.set(provider, { error: body.error || `Could not load ${PROVIDER_LABELS[provider]} libraries.` });
    } else {
      discoveryCache.set(provider, body);
      const liveIds = new Set((body.libraries || []).map((lib) => String(lib.id)));
      const initial = body.serverMismatch
        ? []
        : (body.selection?.selectedIds || monitoring.selectedIds || []).map(String).filter((id) => liveIds.has(id));
      draftSelection.set(provider, new Set(initial));
    }
  } catch (error) {
    discoveryCache.set(provider, { error: error?.message || `Could not load ${PROVIDER_LABELS[provider]} libraries.` });
  } finally {
    busyProviders.delete(provider);
    renderProviderMonitoringPanel(provider);
  }
}

async function saveProviderLibraries(provider) {
  if (!PROVIDERS.includes(provider) || busyProviders.has(provider)) return;
  const monitoring = monitoringStateFor(provider);
  const discovered = discoveryCache.get(provider);
  if (!discovered || discovered.error) return;
  const draft = getDraftSet(provider, monitoring);
  const selectedIds = [...draft];

  busyProviders.add(provider);
  renderProviderMonitoringPanel(provider, { statusMessage: "Saving library selection…", statusTone: "muted" });
  try {
    const response = await fetch(`/api/library-monitoring/${encodeURIComponent(provider)}`, {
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
      throw new Error(body.error || `Could not save ${PROVIDER_LABELS[provider]} libraries.`);
    }
    if (body.libraryMonitoring) {
      state.savedConfig = {
        ...(state.savedConfig || {}),
        libraryMonitoring: body.libraryMonitoring,
      };
    }
    draftSelection.set(provider, new Set((body.saved?.selectedIds || []).map(String)));
    if (discovered) {
      discoveryCache.set(provider, {
        ...discovered,
        serverMismatch: false,
        unavailableLibraries: [],
        selection: body.libraryMonitoring?.providers?.[provider] || discovered.selection,
      });
    }
    renderLibrarySelectionBanner(state.savedConfig);
    renderProviderMonitoringPanel(provider, {
      statusMessage: selectedIds.length
        ? `Saved ${selectedIds.length} monitored ${selectedIds.length === 1 ? "library" : "libraries"} for ${PROVIDER_LABELS[provider]}.`
        : `Saved empty selection. Monitoring is paused for ${PROVIDER_LABELS[provider]}.`,
      statusTone: "success",
    });
    document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  } catch (error) {
    renderProviderMonitoringPanel(provider, {
      statusMessage: error?.message || `Could not save ${PROVIDER_LABELS[provider]} libraries.`,
      statusTone: "error",
    });
  } finally {
    busyProviders.delete(provider);
    if (autosavePending.delete(provider)) void saveProviderLibraries(provider);
  }
}

export function renderLibraryMonitoringPanels({ autoLoad = true } = {}) {
  renderLibrarySelectionBanner(state.savedConfig);
  for (const provider of PROVIDERS) {
    const monitoring = monitoringStateFor(provider);
    renderProviderMonitoringPanel(provider);
    if (autoLoad && monitoring.connected && !discoveryCache.has(provider) && !busyProviders.has(provider)) {
      void loadProviderLibraries(provider);
    }
  }
}

export function resetLibraryMonitoringCache() {
  discoveryCache.clear();
  draftSelection.clear();
  busyProviders.clear();
  autosavePending.clear();
  disclosureOpen.clear();
}
