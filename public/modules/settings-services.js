// Media-server delegation, Seerr, Metadata providers, and global Sync Tuning
// settings backed by /api/config. Multi-server cards, the add-server picker,
// multi-select Plex OAuth picker, and per-server editor live in
// settings-servers.js.
import { refreshSeerrCapabilities } from "./seerr-capabilities.js?v=2.8.0.0.13";
import { renderNextSeasonSetting } from "./next-season-setting.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { notWorking, saveCheckedConfig, testConnectionById } from "./connection-check.js?v=2.8.0.0.13";
import { openSettingsEditModal, renderFieldRow, collectFieldValues, renderInlineServicePanel } from "./settings-ui.js?v=2.8.0.0.13";
import { prepareHelpReadMore } from "./settings-shell.js?v=2.8.0.0.13";
import { applyAdvancedVisibility } from "./settings-advanced.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, serviceIconMarkup } from "./utils.js?v=2.8.0.0.13";
import { renderAnidbSettings } from "./anidb-settings.js?v=2.8.0.0.13";
import { renderLibrarySelectionBanner } from "./library-monitoring.js?v=2.8.0.0.13";
import {
  initSettingsServers,
  openAddServerModal,
  openAddServerPicker,
  openServerEditor,
  renderPlexServerPicker,
  renderUnifiedMediaServers,
} from "./settings-servers.js?v=2.8.0.0.13";
import {
  plexCredentialGuide,
  embyCredentialGuide,
  jellyfinCredentialGuide,
  savedCredentialNote,
} from "./help-content.js?v=2.8.0.0.13";

export { openAddServerPicker, openServerEditor, renderPlexServerPicker };

let _cb = {};
let _tautulliImport = {
  initTautulliImport: () => {},
  refreshTautulliImport: () => {},
};

export function setTautulliImportModule(module) {
  _tautulliImport = module || _tautulliImport;
}

export function initSettingsServices(callbacks = {}) {
  _cb = callbacks;
  initSettingsServers({
    setMessage,
    reloadSettingsConfig,
    saveWatchlistSyncEnabled,
    saveServiceConfig,
  });
  document.addEventListener("plembfin:config-changed", (event) => {
    renderUnifiedMediaServers();
    // Only refresh the Sync Rules form when onboarding explicitly asks for it.
    // Other config changes must preserve fields the user is editing.
    if (event.detail?.refreshSyncTuning) renderSyncTuningCard();
    // The dashboard menu also changes Up Next, so show its latest saved values.
    renderUpNextSettings({ keepUnsaved: true });
  });
}

export function refreshTautulliImport(...args) {
  return _tautulliImport.refreshTautulliImport(...args);
}

const setMessage = (...args) => _cb.setMessage?.(...args);
const clearDerivedUiCaches = (...args) => _cb.clearDerivedUiCaches?.(...args);
const renderDashboard = (...args) => _cb.renderDashboard?.(...args);
const renderActiveSessions = (...args) => _cb.renderActiveSessions?.(...args);

function authHeaders() {
  return buildAuthHeaders(state.token);
}

/** For a user whose administrator has a Seerr. */
export const sharedSeerrNote = () => `Your administrator has a Seerr you can use${state.seerrMode === "shared" ? ", and your account is matched to it" : " once they match your account to it"}. If you save your own here, your own is used instead.`;

const seerrGuide = () => `
  <p class="tool-accordion-desc"><b>Seerr URL:</b> The base URL of your Seerr instance, such as <code>http://192.168.1.50:5055</code>. In Docker, localhost means the Plekt container itself.</p>
  <p class="tool-accordion-desc"><b>API Key:</b> Open Seerr → <b>Settings → General</b> and copy the <b>API Key</b> shown at the top of the page.</p>
  <p class="tool-accordion-desc">Once configured, a <b>"Request on Seerr"</b> button appears on every movie and TV show detail page.</p>
  ${["shared", "unmatched"].includes(state.seerrMode) ? `<p class="tool-accordion-desc">${sharedSeerrNote()}</p>` : `<p class="tool-accordion-desc"><b>Other Plekt users:</b> They request through this Seerr as themselves once you match them to a Seerr account in <b>Settings → Users</b>. A reverse proxy in front of Seerr has to forward the <code>X-API-User</code> header.</p>`}
`;

const CONNECTION_SERVICES = {
  plex: {
    name: "Plex",
    description: "Sync watch history with a Plex server",
    fields: (config) => [
      { key: "enabled", label: "Enable", type: "checkbox", value: !config.disabled },
      { key: "baseUrl", label: "Server URL", type: "url", value: config.baseUrl || config.url || "", placeholder: "http://192.168.1.50:32400", help: "Address Plekt uses to reach Plex. In Docker, localhost means the Plekt container itself.", optionalGroup: true },
      { key: "token", label: "Token", secret: true, configured: config.configured, configuredPlaceholder: "Configured - enter a new token to replace it", placeholder: "Plex token", optionalGroup: true },
      { key: "username", label: "Username", value: config.username || "", help: "Your Plex account name. Plekt needs it to pick out your plays from other people's.", optionalGroup: true },
    ],
    payload: (v) => ({ baseUrl: v.baseUrl, token: v.token, username: v.username, disabled: !v.enabled, authMode: v.manualMode ? "manual" : "account" }),
    testPayload: (v) => ({ url: v.baseUrl, token: v.token }),
    help: () => plexCredentialGuide() + savedCredentialNote(),
  },
  emby: {
    name: "Emby",
    description: "Sync watch history with an Emby server",
    fields: (config) => [
      { key: "enabled", label: "Enable", type: "checkbox", value: !config.disabled },
      { key: "baseUrl", label: "Server URL", type: "url", value: config.baseUrl || config.url || "", placeholder: "http://192.168.1.50:8096", help: "Address Plekt uses to reach Emby. In Docker, localhost means the Plekt container itself." },
      { key: "apiKey", label: "API Key", secret: true, configured: config.configured, placeholder: "Emby API key", optionalGroup: true },
      { key: "userId", label: "User ID", value: config.userId || "", help: "The Emby user whose playstate is synchronized.", optionalGroup: true },
    ],
    payload: (v) => ({ baseUrl: v.baseUrl, apiKey: v.apiKey, userId: v.userId, disabled: !v.enabled, authMode: v.manualMode ? "manual" : "account" }),
    testPayload: (v) => ({ url: v.baseUrl, token: v.apiKey, userId: v.userId }),
    help: () => embyCredentialGuide() + savedCredentialNote(),
  },
  jellyfin: {
    name: "Jellyfin",
    description: "Sync watch history with a Jellyfin server",
    fields: (config) => [
      { key: "enabled", label: "Enable", type: "checkbox", value: !config.disabled },
      { key: "baseUrl", label: "Server URL", type: "url", value: config.baseUrl || config.url || "", placeholder: "http://192.168.1.50:8096", help: "Address Plekt uses to reach Jellyfin. In Docker, localhost means the Plekt container itself." },
      { key: "apiKey", label: "API Key", secret: true, configured: config.configured, placeholder: "Jellyfin API key", optionalGroup: true },
      { key: "userId", label: "User ID", value: config.userId || "", help: "The Jellyfin user whose playstate is synchronized.", optionalGroup: true },
    ],
    payload: (v) => ({ baseUrl: v.baseUrl, apiKey: v.apiKey, userId: v.userId, disabled: !v.enabled, authMode: v.manualMode ? "manual" : "account" }),
    testPayload: (v) => ({ url: v.baseUrl, token: v.apiKey, userId: v.userId }),
    help: () => jellyfinCredentialGuide() + savedCredentialNote(),
  },
  seerr: {
    name: "Seerr",
    description: "Send media requests from detail pages",
    fields: (config) => [
      { key: "enabled", label: "Enable", type: "checkbox", value: !config.disabled },
      { key: "baseUrl", label: "Server URL", type: "url", value: config.baseUrl || "", placeholder: "http://192.168.1.50:5055", help: "Base URL of your Overseerr / Jellyseerr instance. In Docker, localhost means the Plekt container itself." },
      { key: "apiKey", label: "API Key", secret: true, configured: config.configured, placeholder: "Seerr API key" },
    ],
    payload: (v) => {
      const payload = { baseUrl: v.baseUrl, disabled: !v.enabled };
      if (v.apiKey) payload.apiKey = v.apiKey;
      return payload;
    },
    testPayload: (v) => ({ url: v.baseUrl, token: v.apiKey }),
    help: () => savedCredentialNote() + seerrGuide(),
  },
};

const keyLink = (href, label) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
// Inline panels keep steps flush-left (no ol indent). Modals still use a list.
const keySteps = (lines, { flush = false } = {}) => flush
  ? `<div class="settings-inline-help-steps">${lines.map((line, index) => `<div>${index + 1}. ${line}</div>`).join("")}</div>`
  : `<ol class="tool-accordion-desc" style="margin: 0; padding-left: 1.25rem; list-style: decimal; font-size: 0.8rem;">${lines.map((line) => `<li>${line}</li>`).join("")}</ol>`;

const METADATA_SERVICES = {
  tmdb: {
    name: "TMDB",
    description: "Artwork, cast, trailers, and metadata (required)",
    keyLabel: "API Key (v3)",
    keyPlaceholder: "TMDB API key",
    keyHelp: `Free v3 developer key from ${keyLink("https://www.themoviedb.org/settings/api", "themoviedb.org")}. Powers posters, cast, and detail pages.`,
    keyHelpIsHtml: true,
    help: () => `
      <p class="settings-inline-help-title">Get a free v3 API key</p>
      ${keySteps([
        `Create an account at ${keyLink("https://www.themoviedb.org/signup", "themoviedb.org")}`,
        `Open ${keyLink("https://www.themoviedb.org/settings/api", "Settings → API")}`,
        "Request a Developer key and paste it here",
      ], { flush: true })}
    `,
  },
  youtube: {
    name: "YouTube",
    description: "Trailer details and durations",
    keyLabel: "Data API Key",
    keyPlaceholder: "YouTube Data API key (optional)",
    optional: true,
    help: () => `
      <p class="settings-inline-help-title">Create a Data API key</p>
      ${keySteps([
        `Go to ${keyLink("https://console.cloud.google.com/", "console.cloud.google.com")}`,
        "Enable the <b>YouTube Data API v3</b>",
        "Generate an API Key under Credentials",
      ], { flush: true })}
    `,
  },
  fanart: {
    name: "Fanart.tv",
    description: "Fallback posters, backdrops, and logos",
    keyLabel: "Personal API Key",
    keyPlaceholder: "Personal API key (optional)",
    optional: true,
    keyHelp: "A built-in project key is already configured - a personal key raises rate limits.",
    help: () => `
      <p class="settings-inline-help-title">Optional personal key</p>
      ${keySteps([
        `Create an account at ${keyLink("https://fanart.tv/", "fanart.tv")}`,
        "Go to your <b>Profile → API Key</b>",
        "Copy your personal key and paste it here",
      ], { flush: true })}
    `,
  },
  tvdb: {
    name: "TheTVDB",
    description: "Episode ordering and air dates",
    keyLabel: "Personal API Key",
    keyPlaceholder: "Personal API key (optional)",
    optional: true,
    keyHelp: "A built-in project key is already configured - a personal key gives you your own quota.",
    help: () => `
      <p class="settings-inline-help-title">Optional personal key</p>
      ${keySteps([
        `Create an account at ${keyLink("https://thetvdb.com/", "thetvdb.com")}`,
        `Open ${keyLink("https://thetvdb.com/dashboard/account/apikey", "Dashboard → API Keys")}`,
        "Copy your personal key and paste it here",
      ], { flush: true })}
    `,
  },
  omdb: {
    name: "OMDb",
    description: "IMDb ratings on movie pages",
    keyLabel: "API Key",
    keyPlaceholder: "OMDb API key",
    optional: true,
    keyHelp: `Free key from ${keyLink("https://www.omdbapi.com/apikey.aspx", "omdbapi.com")}. IMDb ratings on movie pages.`,
    keyHelpIsHtml: true,
    help: () => `
      <p class="settings-inline-help-title">Get a free API key</p>
      ${keySteps([
        `Go to ${keyLink("https://www.omdbapi.com/apikey.aspx", "omdbapi.com/apikey.aspx")}`,
        "Register for a free API key",
        "Paste the key here and save",
      ], { flush: true })}
    `,
  },
};

export const SERVICE_DEFS = Object.freeze({ ...CONNECTION_SERVICES, ...METADATA_SERVICES });

// Global Sync Tuning fields (per-server toggles: Fast Local-Network Sync,
// Sync historical watched items to Plex, Continue Watching / Next Up mirroring,
// and Seerr availability checks live on each server card's editor per A3).
const TUNING_FIELD_DEFS = [
  { key: "watchedThresholdPercent", label: "Watched Threshold", unit: "%", help: "Playback progress percentage at which a play counts as watched." },
  { key: "minResumePositionSec", label: "Minimum Resume Position", unit: "sec", help: "Minimum playback position before a stopped play is saved as a resume point." },
  { key: "activeSessionTtlMin", label: "Active Session TTL", unit: "min", help: `How long a "now playing" session is kept without an update before it's considered stale.` },
  { key: "outboundTimeoutSec", label: "Outbound Request Timeout", unit: "sec", help: "How long Plekt waits for a response from Plex, Emby, or Jellyfin before giving up." },
  { key: "auditRetentionDays", label: "Watch Audit Retention", unit: "days", help: "How many days of diagnostic watch-audit events to keep (0 keeps them forever). Watch history is never deleted." },
];

const WATCH_IMPORT_FIELD = {
  key: "watchImportMode",
  id: "sync-field-watch_import_mode",
  label: "When you manually mark an item as watched in Plex / Emby / Jellyfin",
  type: "choice",
  options: [
    { value: "review", label: "Require review -", inlineDescription: "Default and recommended.", description: "Hold for a decision in Manual Watch review; items appear above Sync - Idle." },
    { value: "now", label: "Mark as watched now", description: "Use the time the scanner sees the watched flag." },
    { value: "release_day", label: "Mark as watched on release day", description: "Use the movie or episode release date. The item is still held in Manual Watch review to confirm." },
    { value: "episode_timing", label: "Mark as watched at the same time as other episodes", description: "Use the before/after from the media pages." },
  ],
  help: "",
};

const UP_NEXT_SYNC_FIELD = {
  key: "upNextSyncEnabled",
  id: "sync-field-up_next_sync",
  type: "checkbox",
  label: "Sync Up Next to media apps",
  help: "When enabled, Plekt keeps its Up Next queue in sync with Plex and Emby's Continue Watching and Jellyfin's Next Up.<br>Turn it off to leave those app lists unchanged; Plekt's own Up Next view remains available.",
  helpIsHtml: true,
};

const EXTRA_SERVICE_NAMES = { tuning: "Sync Rules", upNextSync: "Up Next" };

const SYNC_TUNING_SUMMARIES = Object.freeze({
  watchImportMode: "Choose how app-marked watches are dated or reviewed",
  watchedThresholdPercent: "Set the playback percentage that counts as watched",
  minResumePositionSec: "Set the minimum playback position saved as a resume point",
  activeSessionTtlMin: "Set how long inactive now-playing sessions remain valid",
  outboundTimeoutSec: "Set how long requests wait for a media server response",
  auditRetentionDays: "Set how many days of diagnostic watch-audit history to retain",
});

function syncTuningFieldSpecs(tuning = {}) {
  const modeInfo = tuning[WATCH_IMPORT_FIELD.key] || {};
  const modeDefaultValue = modeInfo.default || "review";
  const modeField = {
    ...WATCH_IMPORT_FIELD,
    value: modeInfo.value || modeDefaultValue,
    help: WATCH_IMPORT_FIELD.help,
    helpIsHtml: true,
  };
  return [modeField, ...TUNING_FIELD_DEFS].map((field) => {
    if (field.type === "select" || field.type === "choice" || field.type === "checkbox") return field;
    const info = tuning[field.key] || {};
    return {
      key: field.key,
      label: `${field.label}${field.unit ? ` (${field.unit})` : ""}`,
      type: "number",
      value: info.overridden ? info.value : "",
      placeholder: info.default != null ? String(info.default) : "",
      optional: false,
      help: field.help,
      defaultText: info.default != null
        ? `Default: ${info.default}${field.unit || ""}. Valid range: ${info.min}-${info.max}.`
        : "",
      helpIsHtml: true,
    };
  });
}

function syncTuningPayload(values = {}) {
  const payload = {};
  payload.watchImportMode = String(values.watchImportMode || "review").trim() || null;
  for (const field of TUNING_FIELD_DEFS) {
    const raw = String(values[field.key] ?? "").trim();
    payload[field.key] = raw === "" ? null : Number(raw);
  }
  return payload;
}

function renderSyncTuningFieldDisclosure(field) {
  const fieldId = field.id || `sync-field-${field.key}`;
  const summaryText = SYNC_TUNING_SUMMARIES[field.key] || `Configure ${field.label}`;
  return `
    <details id="${escapeAttribute(fieldId)}-details" class="sync-tool-details">
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">
          <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
          <b>${escapeHtml(field.label)}</b>
        </div>
        <span>${escapeHtml(summaryText)}</span>
      </summary>
      <div class="tool-item-row">
        ${renderFieldRow(field)}
      </div>
    </details>
  `;
}

function upNextFieldSpecs(upNext = {}) {
  return [
    { ...UP_NEXT_SYNC_FIELD, value: upNext.enabled !== false },
    {
      key: "upNextSort",
      label: "Up Next order",
      type: "select",
      value: upNext.sort || "recently_watched",
      help: "Sets the sort order for your Up Next queue on the Dashboard and synced media apps.",
      options: [
        { value: "recently_watched", label: "Recently watched" },
        { value: "newly_aired", label: "Newly aired first" },
        { value: "oldest_unwatched", label: "Oldest unwatched first" },
        { value: "closest_to_finishing", label: "Closest to finishing" },
        { value: "custom", label: "Custom" },
      ],
    },
    {
      key: "upNextPartWatched",
      label: "Part watched first",
      type: "checkbox",
      help: "When enabled, movies and episodes with active resume progress stay ahead of unwatched Up Next cards.",
      value: upNext.partWatchedFirst !== false,
    },
    {
      key: "upNextCustomFallback",
      label: "Custom order for new cards",
      type: "select",
      help: "Determines how newly added shows are sorted relative to each other when Up Next order is set to Custom.",
      value: upNext.customFallbackSort || "recently_watched",
      options: [
        { value: "recently_watched", label: "Recently watched" },
        { value: "newly_aired", label: "Newly aired first" },
        { value: "oldest_unwatched", label: "Oldest unwatched first" },
        { value: "closest_to_finishing", label: "Closest to finishing" },
      ],
    },
  ];
}

// Hidden, not removed, so its saved value is still sent with the next save.
function syncCustomOrderVisibility(container) {
  const order = container.querySelector('[data-modal-field="upNextSort"]');
  const fallback = container.querySelector('[data-field-key="upNextCustomFallback"]');
  if (order && fallback) fallback.classList.toggle("hidden", order.value !== "custom");
}

// `keepUnsaved` leaves a form the user is editing alone, for a re-render caused
// by saving something else.
export function renderUpNextSettings({ keepUnsaved = false } = {}) {
  const fieldsContainer = document.querySelector("#upNextFields");
  const form = document.querySelector("#upNextSettingsForm");
  if (!fieldsContainer || !form || (keepUnsaved && hasUnsavedFields(form))) return;
  fieldsContainer.innerHTML = upNextFieldSpecs(state.savedConfig?.upNextSync).map((field) => renderFieldRow(field)).join("");
  syncCustomOrderVisibility(fieldsContainer);
  if (!form.dataset.bound) fieldsContainer.addEventListener("change", () => syncCustomOrderVisibility(fieldsContainer));
  bindSettingsForm(form, fieldsContainer, {
    statusEl: document.querySelector("#upNextSettingsStatus"),
    saveButton: document.querySelector("#saveUpNextButton"),
    save: (values) => saveServiceConfig("upNextSync", {
      enabled: Boolean(values.upNextSyncEnabled),
      sort: values.upNextSort,
      partWatchedFirst: values.upNextPartWatched,
      customFallbackSort: values.upNextCustomFallback,
    }),
  });
}

export function renderSyncTuningCard({ keepUnsaved = false } = {}) {
  const fieldsContainer = document.querySelector("#syncTuningFields");
  const form = document.querySelector("#syncTuningForm");
  if (!fieldsContainer || !form) return;
  const tuning = state.savedConfig?.tuning || {};
  if (keepUnsaved && hasUnsavedFields(form)) return applyAdvancedVisibility({ tuning });
  fieldsContainer.innerHTML = syncTuningFieldSpecs(tuning).map(renderSyncTuningFieldDisclosure).join("");
  applyAdvancedVisibility({ tuning });
  bindSettingsForm(form, fieldsContainer, {
    statusEl: document.querySelector("#syncTuningStatus"),
    saveButton: document.querySelector("#saveSyncTuningButton"),
    save: (values) => saveServiceConfig("tuning", syncTuningPayload(values)),
  });
}

function hasUnsavedFields(form) {
  return form.dataset.dirty === "true" && form.dataset.saving !== "true";
}

function bindSettingsForm(form, fieldsContainer, { statusEl, saveButton, save }) {
  if (form.dataset.bound) return;
  form.dataset.bound = "true";
  const setStatus = (text, tone = "muted") => {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.style.display = text ? "block" : "none";
    statusEl.className = `message ${tone}`;
  };
  const markDirty = () => {
    if (form.dataset.saving === "true") return;
    form.dataset.dirty = "true";
    setStatus("Unsaved changes.", "muted");
  };
  fieldsContainer.addEventListener("input", markDirty);
  fieldsContainer.addEventListener("change", markDirty);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    form.dataset.saving = "true";
    if (saveButton) saveButton.disabled = true;
    setStatus("Saving...", "muted");
    try {
      await save(collectFieldValues(fieldsContainer));
      form.dataset.dirty = "false";
      setStatus("Saved.", "success");
    } catch (error) {
      form.dataset.dirty = "true";
      setStatus(error?.message || "Save failed.", "error");
    } finally {
      delete form.dataset.saving;
      if (saveButton) saveButton.disabled = false;
    }
  });
}

function connectionTouched(config) {
  return Boolean(config && (config.connection || config.configured || config.baseUrl || config.url || config.disabled === true));
}

async function reloadSettingsConfig() {
  const response = await fetch("/api/config", { headers: authHeaders() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Configuration refresh failed with ${response.status}`);
  state.savedConfig = body.config || {};
  state.configLoaded = true;
  applyConfigToSettingsUi(state.savedConfig);
  clearDerivedUiCaches();
  renderDashboard();
  renderActiveSessions();
  document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  return state.savedConfig;
}

function metadataBadges(id, config = {}) {
  if (config.configured && notWorking(config)) return [{ label: "Not working", tone: "error" }];
  if (id === "tmdb") {
    return [{
      label: config.configured ? "Configured using personal key" : "Required",
      tone: config.configured ? "ready" : "warning",
    }];
  }
  if (id === "tvdb") {
    return [{
      label: config.keySource === "personal" ? "Configured using personal key" : "Configured using built-in key",
      tone: "ready",
    }];
  }
  if (config.configured) return [{ label: "Configured", tone: "ready" }];
  return [{ label: id === "tmdb" ? "Recommended" : "Not configured", tone: "warning" }];
}

async function saveWatchlistSyncEnabled(enabled) {
  const response = await fetch("/api/config", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ watchlistSync: { enabled: Boolean(enabled) } }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Watchlist setting save failed with ${response.status}`);
  if (body.config) state.savedConfig = body.config;
  document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  return body.config;
}

// `check` tests the connection first. A failed check throws, unless saveAnyway is set.
async function saveServiceConfig(section, sectionPayload, extra = {}, { check = false, saveAnyway = false } = {}) {
  let body;
  if (check) {
    body = await saveCheckedConfig({ [section]: sectionPayload, ...extra }, { saveAnyway });
  } else {
    const response = await fetch("/api/config", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ [section]: sectionPayload, ...extra }),
    });
    body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = Array.isArray(body.details) && body.details.length ? `: ${body.details.join("; ")}` : "";
      throw new Error(`${body.error || `Save failed with ${response.status}`}${detail}`);
    }
  }

  const savedSectionConfig = body.config?.[section];
  const previousSectionConfig = state.savedConfig?.[section] || {};
  const extraSavedSections = {};
  for (const extraKey of Object.keys(extra || {})) {
    if (body.config && Object.prototype.hasOwnProperty.call(body.config, extraKey)) {
      extraSavedSections[extraKey] = body.config[extraKey];
    }
  }
  state.savedConfig = {
    ...state.savedConfig,
    ...(body.config?.connections ? { connections: body.config.connections } : {}),
    ...(body.config?.libraryMonitoring ? { libraryMonitoring: body.config.libraryMonitoring } : {}),
    ...extraSavedSections,
    [section]: savedSectionConfig || sectionPayload,
  };
  if (!savedSectionConfig) {
    if (METADATA_SERVICES[section]) {
      state.savedConfig[section] = {
        configured: Boolean(sectionPayload.apiKey || previousSectionConfig.configured),
        ...(METADATA_SERVICES[section] === METADATA_SERVICES.tvdb
          ? { keySource: sectionPayload.apiKey ? "personal" : previousSectionConfig.keySource || "built-in" }
          : {}),
      };
    } else if (section === "seerr") {
      const apiKeySet = Boolean(sectionPayload.apiKey || previousSectionConfig.configured);
      state.savedConfig.seerr = {
        configured: apiKeySet && Boolean(sectionPayload.baseUrl) && !sectionPayload.disabled,
        baseUrl: sectionPayload.baseUrl || "",
        disabled: Boolean(sectionPayload.disabled),
      };
    }
  }
  if (section === "seerr") {
    await refreshSeerrCapabilities({ changed: true }).catch(() => {
      state.seerrSupports4k = { movie: false, tv: false };
    });
  }

  state.configLoaded = true;
  clearDerivedUiCaches();
  renderDashboard();
  renderActiveSessions();
  renderMediaServerCards();
  renderMetadataCards();
  renderSyncTuningCard({ keepUnsaved: true });
  renderUpNextSettings({ keepUnsaved: true });
  document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  const name = SERVICE_DEFS[section]?.name || EXTRA_SERVICE_NAMES[section] || section;
  if (notWorking(savedSectionConfig)) setMessage(`Saved ${name} settings, but the connection is not working.`, "warning");
  else setMessage(`Saved ${name} settings successfully.`, "success");
  return body;
}

// Testing never saves. A blank key tests the saved one, and only against its saved address.
async function testServiceConnection(section, values) {
  const payload = CONNECTION_SERVICES[section].testPayload(values);
  if (!payload.url || (!payload.token && !state.savedConfig?.[section]?.configured)) {
    throw new Error("Enter the server URL and key first.");
  }
  try {
    return await testConnectionById(section, "", payload);
  } finally {
    if (section === "seerr") renderSeerrStatus();
  }
}

function buildServiceEditOptions(serviceId) {
  const connection = CONNECTION_SERVICES[serviceId];
  const metadata = METADATA_SERVICES[serviceId];
  const def = connection || metadata;
  if (!def) return null;
  const config = state.savedConfig?.[serviceId] || {};

  const fields = connection
    ? def.fields(config)
    : [{
        key: "apiKey",
        label: def.keyLabel,
        secret: true,
        configured: config.configured,
        placeholder: def.keyPlaceholder,
        optional: def.optional,
        help: def.keyHelp,
        helpIsHtml: Boolean(def.keyHelpIsHtml),
      }];

  return {
    def,
    connection,
    config,
    fields,
    enabledKey: connection ? "enabled" : "",
    saveDisabledLabel: connection ? "Save & disable" : "",
    onSave: (values, _ui, { saveAnyway = false } = {}) => saveServiceConfig(serviceId, connection ? def.payload(values) : { apiKey: values.apiKey }, {}, { check: true, saveAnyway }),
    warning: config.configured && notWorking(config) ? `Not working. ${config.check.error || ""}`.trim() : "",
    onTest: connection ? (values) => testServiceConnection(serviceId, values) : undefined,
    saveLabel: "Save",
    helpHtml: def.help?.() || "",
  };
}

// Setup uses the same inline editor as Settings without duplicating its save and test flows.
export function mountInlineServiceEditor(container, serviceId) {
  if (container && state.savedConfig?.[serviceId]?.statusOnly) {
    container.innerHTML = '<p class="muted-copy">Only the original administrator can see, change or test this connection.</p>';
    return;
  }
  const options = buildServiceEditOptions(serviceId);
  if (container && options) renderInlineServicePanel(container, options);
}

export function openServiceEditModal(serviceId) {
  if (["plex", "emby", "jellyfin", "silo"].includes(serviceId)) {
    openAddServerModal(serviceId);
    return;
  }
  if (state.savedConfig?.connections?.[serviceId]) {
    openServerEditor(serviceId);
    return;
  }
  const options = state.savedConfig?.[serviceId]?.statusOnly ? null : buildServiceEditOptions(serviceId);
  if (!options) return;
  openSettingsEditModal({
    ...options,
    title: `${connectionTouched(options.config) || options.config.configured ? "Edit" : "Add"} ${options.def.name}`,
  });
}

function renderSeerrStatus() {
  const status = document.querySelector("#seerrStatus");
  if (!status) return;
  const seerr = state.savedConfig?.seerr;
  const failed = Boolean(seerr?.configured && notWorking(seerr));
  const configured = connectionTouched(seerr);
  // Somebody else's request was seen under the wrong account. Settings > Users says what to do.
  const dropsUser = !failed && Boolean(seerr?.proxyProblem);
  status.textContent = dropsUser ? "Proxy drops the user" : failed ? "Not working" : configured ? "Configured" : "Not configured";
  status.className = `status-pill status-${failed || dropsUser ? "error" : configured ? "ready" : "muted"}`;
}

export function renderMediaServerCards() {
  renderUnifiedMediaServers();
  renderNextSeasonSetting();
  const seerrContainer = document.querySelector("#seerrPanel");
  if (!seerrContainer) return;
  renderSeerrStatus();
  mountInlineServiceEditor(seerrContainer, "seerr");
}

export const SEASON_SOURCE_FIELD = {
  key: "seasonSource",
  id: "metadata-season-source",
  label: "Season and episode structure",
  type: "choice",
  options: [
    { value: "tvdb", label: "TVDB", inlineDescription: "Default.", description: "Season and episode lists come from TheTVDB." },
    { value: "tmdb", label: "TMDB", description: "Season and episode lists come from The Movie Database." },
  ],
  help: "This affects future items only. Shows already in your library keep their current season and episode data.",
};

export function renderSeasonSourceCard() {
  const fieldsContainer = document.querySelector("#seasonSourceFields");
  const form = document.querySelector("#seasonSourceForm");
  if (!fieldsContainer || !form) return;
  const current = state.savedConfig?.metadata?.seasonSource || "tvdb";
  const options = SEASON_SOURCE_FIELD.options.map((option) => ({ ...option, icon: option.value }));
  fieldsContainer.innerHTML = renderFieldRow({ ...SEASON_SOURCE_FIELD, options, value: current });

  if (form.dataset.bound) return;
  form.dataset.bound = "true";
  const statusEl = document.querySelector("#seasonSourceStatus");
  const setStatus = (text, tone = "muted") => {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.style.display = text ? "block" : "none";
    statusEl.className = `message ${tone}`;
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const saveButton = document.querySelector("#saveSeasonSourceButton");
    form.dataset.saving = "true";
    if (saveButton) saveButton.disabled = true;
    setStatus("Saving...", "muted");
    try {
      const values = collectFieldValues(fieldsContainer);
      await saveServiceConfig("metadata", { seasonSource: values[SEASON_SOURCE_FIELD.key] === "tmdb" ? "tmdb" : "tvdb" });
      setStatus("Saved.", "success");
    } catch (error) {
      setStatus(error?.message || "Save failed.", "error");
    } finally {
      delete form.dataset.saving;
      if (saveButton) saveButton.disabled = false;
    }
  });
}

export function renderMetadataCards() {
  renderAnidbSettings();
  const container = document.querySelector("#metadataProviderCards");
  if (!container) return;
  const config = state.savedConfig || {};
  const ids = Object.keys(METADATA_SERVICES);
  const openDetails = new Set([...container.querySelectorAll("details[open]")].map((detail) => detail.id));
  const badgeMarkup = (badges = []) => badges.map((badge) =>
    `<span class="status-pill status-${escapeAttribute(badge.tone || "muted")}">${escapeHtml(badge.label)}</span>`
  ).join("");

  container.innerHTML = ids.map((id) => {
    const def = METADATA_SERVICES[id];
    return `
      <details id="metadata-${escapeAttribute(id)}-details" class="sync-tool-details"${openDetails.has(`metadata-${id}-details`) ? " open" : ""}>
        <summary class="accordion-header">
          <div class="sync-tool-summary-title">
            <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            ${serviceIconMarkup(id)}<b>${escapeHtml(def.name)}</b>
          </div>
          ${badgeMarkup(metadataBadges(id, config[id]))}
          <span>${escapeHtml(def.description)}</span>
        </summary>
        <div id="metadata-${escapeAttribute(id)}-panel" class="tool-item-row"></div>
      </details>
    `;
  }).join("");

  ids.forEach((id) => {
    const panel = container.querySelector(`#metadata-${id}-panel`);
    const options = buildServiceEditOptions(id);
    if (panel && options) renderInlineServicePanel(panel, options);
  });
}

export function applyConfigToSettingsUi(config = {}) {
  renderLibrarySelectionBanner(config);
  renderMediaServerCards();
  renderMetadataCards();
  renderSeasonSourceCard();
  renderSyncTuningCard();
  renderUpNextSettings();
  prepareHelpReadMore();
}
