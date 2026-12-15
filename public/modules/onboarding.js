// Guided first-run setup (`/setup`). Talks to the /api/setup/* endpoints
// added alongside this module and reuses the same Settings building blocks
// wherever possible - openServiceEditModal() for every provider connect/test
// flow, and the webhook-guide functions - so setup and Settings never diverge
// in behavior, only in presentation.
import { setupGoal, suggestedImport, destinationReview } from "./setup-migration.js?v=2.6.0.0.0";
import { createOnboardingSections } from "./onboarding-sections.js?v=2.6.0.0.0";
import { createOnboardingTrackers } from "./onboarding-trackers.js?v=2.6.0.0.0";
import { state, elements } from "./state.js?v=2.6.0.0.0";
import { escapeHtml, escapeAttribute, isDemoMode, storageSet } from "./utils.js?v=2.6.0.0.0";
import { setupSwitchMarkup } from "./supervisor-switch.js?v=2.6.0.0.0";
import { openServiceEditModal, mountInlineServiceEditor } from "./settings-services.js?v=2.6.0.0.0";
import { loadPluginUpdates, serverPluginLabel, onPluginStatusChange } from "./plugin-update-notice.js?v=2.6.0.0.0";
import { claimAdminAccount } from "./auth.js?v=2.6.0.0.0";
import { mountServerEditor } from "./settings-servers.js?v=2.6.0.0.0";
import { lazyExport, loadRouteModule, loadedRouteModule } from "./route-modules.js?v=2.6.0.0.0";
import {
  plexHistoricalSyncEnabled,
} from "./plex-history-policy.js?v=2.6.0.0.0";
import { findConnection, formatServerLabel } from "./server-disambiguation.js?v=2.6.0.0.0";
import { monitoredLibraryNames } from "./plex-shares.js?v=2.6.0.0.0";

let _cb = {};
const loadWatchBackups = lazyExport("tools-backups", "loadWatchBackups");
const loadPlektBackups = lazyExport("tools-backups", "loadPlektBackups");
export function initOnboarding(callbacks = {}) {
  _cb = callbacks;
  document.addEventListener("click", handleSetupClick);
  document.addEventListener("change", handleSetupChange);
  // A Settings modal (connect/save/disconnect) can change server/metadata
  // state while the wizard is open behind it - refresh so the step reflects
  // it as soon as the modal closes, without polling.
  document.addEventListener("plembfin:config-changed", () => {
    // A connection can be finished from Settings directly, outside the wizard
    // - always refresh so the sidebar onboarding CTA (and the wizard itself,
    // if it happens to be open behind a Settings modal) reflect it.
    loadSetupStatus({ preserveInlineEditors: true }).catch(() => {});
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.activeView === "setup") trackers.checkFlows();
  });
  // toggle does not bubble, so listen in the capture phase. Opening a server card
  // mounts the same editor Settings uses; closing it removes the editor again.
  document.addEventListener("toggle", handleServerCardToggle, true);
  onPluginStatusChange(updateSetupPluginLabels);
}

function handleServerCardToggle(event) {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement)) return;
  if (!elements.setupPageRoot?.contains(details)) return;
  if (details.dataset.setupServiceDetails) {
    if (details.open) mountInlineServiceEditor(details.querySelector("[data-setup-service-editor]"), details.dataset.setupServiceDetails);
    return;
  }
  if (!details.dataset.serverDetails) return;
  if (details.open) mountServerEditor(details.dataset.serverDetails, details, { onboarding: true });
  else details.querySelector("[data-server-editor-host]")?.replaceChildren();
}

function updateSetupPluginLabels() {
  elements.setupPageRoot?.querySelectorAll("[data-setup-plugin-status]").forEach((label) => {
    const id = label.dataset.setupPluginStatus;
    const detected = id ? serverPluginLabel(id) : "Plugin not confirmed";
    const text = detected === "Plugin not confirmed" ? label.dataset.setupPluginFallback : detected;
    label.textContent = text;
    label.classList.toggle("badge-success", /^(Plugin v|Plugin connected|Plugin - Connected|Webhook connected|Webhook - Connected|Configured)/i.test(text));
  });
}

const authHeaders = (...args) => _cb.authHeaders?.(...args) || {};
const navigateTo = (...args) => _cb.navigateTo?.(...args);
const setMessage = (...args) => _cb.setMessage?.(...args);
const openConfirmDialog = (...args) => _cb.openConfirmDialog?.(...args) || Promise.resolve(false);
const setUnlocked = (...args) => _cb.setUnlocked?.(...args);
const loadHistory = (...args) => _cb.loadHistory?.(...args) || Promise.resolve();
const loadSavedConfig = (...args) => _cb.loadSavedConfig?.(...args) || Promise.resolve();
const startHistoryPolling = (...args) => _cb.startHistoryPolling?.(...args);

export function setClaimRequired(isRequired) {
  const required = Boolean(isRequired);
  state.claimRequired = required;
  elements.authPanelSignIn?.classList.toggle("hidden", required);
  elements.claimPanel?.classList.add("hidden");
  if (required) {
    ensurePreClaimStatus();
    state.activeView = "setup";
    renderSetupPage();
  } else {
    homeClaimPanel();
  }
}

export async function claimWithForm(username, password, confirmPassword) {
  const cleanUsername = String(username || "").trim();
  if (!cleanUsername || !password) {
    elements.claimMessage.textContent = "Choose a username and password.";
    elements.claimMessage.dataset.tone = "error";
    return;
  }
  if (password !== confirmPassword) {
    elements.claimMessage.textContent = "Passwords do not match.";
    elements.claimMessage.dataset.tone = "error";
    return;
  }
  const result = await claimAdminAccount(cleanUsername, password, confirmPassword);
  state.currentUser = result.user;
  state.token = result.token;
  state.claimRequired = false;
  cachedStatus = null;
  if (elements.settingsUsername) elements.settingsUsername.value = cleanUsername;
  storageSet("adminUsername", cleanUsername);
  setClaimRequired(false);
  setUnlocked(true);
  navigateTo("/setup");
  await loadHistory().catch(() => {});
  await loadSavedConfig().catch(() => {});
  startHistoryPolling();
}

const MEDIA_SERVERS = ["plex", "emby", "jellyfin", "silo"];
const AUTO_IMPORT_SERVERS = ["plex", "emby", "jellyfin"];
const STEPS = [
  { id: "overview", label: "Overview" },
  { id: "trackers", label: "Trackers" },
  { id: "metadata", label: "Metadata" },
  { id: "servers", label: "Media Servers" },
  { id: "webhooks", label: "Plugins" },
  { id: "seerr", label: "Connections" },
  { id: "backup", label: "Backup" },
  { id: "imports", label: "Import & sync" },
  { id: "options", label: "Options" },
  { id: "review", label: "Review" },
];
const SKIPPABLE_STEPS = new Set(["servers", "metadata", "webhooks", "seerr", "backup"]);
const STEP_TITLES = {
  overview: "Set up Plekt",
  servers: "Connect media servers",
  metadata: "Add metadata",
  webhooks: "Plugins and webhooks",
  seerr: "Connections",
  trackers: "Connect watch trackers",
  imports: "Import progress",
  options: "Choose your options",
  backup: "Protect your Plekt data",
  review: "Review and finish",
};

let cachedStatus = null;
let statusLoading = null;
let importStatusPollTimer = null;
let backupSetupData = null;
let backupSetupLoading = null;
// null (normal wizard steps) | "choice" | "local" | "remote" - see
// renderRestoreView() and the overview step's "Restore from backup" button.
let restoreView = null;

function isPreClaimSetup() {
  return state.claimRequired === true && !state.token;
}

function createPreClaimStatus() {
  return {
    onboarding: {
      version: 0,
      currentOnboardingVersion: 2,
      accountClaimed: false,
      runState: "not_started",
      currentStep: "overview",
      startedAt: null,
      completedAt: null,
      acknowledgements: { webhooks: {}, trackersSkipped: false },
      backgroundImports: {
        servers: {},
        trackers: {},
      },
      pushSync: { status: "not_started", startedAt: null, completedAt: null },
      checklistDismissedAt: null,
      ctaDismissedAt: null,
    },
    servers: [],
    connections: [],
    trackers: [],
    metadata: { tmdbConfigured: false, builtInAvailable: { tvdb: false, fanart: false } },
    seerr: { configured: false },
    options: { watchImportMode: null, plexHistoricalWatchedSync: true, fastLocalPacing: false, upNextSync: true },
    watchHistoryCount: 0,
    pushSyncAvailable: false,
    syncLocked: false,
    checklist: [],
  };
}

function ensurePreClaimStatus() {
  if (!cachedStatus) cachedStatus = createPreClaimStatus();
  return cachedStatus;
}

// Keep one claim form in the document so the existing auth event handler
// preserves its validation and error handling when onboarding borrows it.
function homeClaimPanel() {
  const home = document.getElementById("claimPanelHome");
  const panel = document.getElementById("claimPanel");
  if (!home || !panel) return;
  if (panel.parentElement !== home) home.appendChild(panel);
  panel.classList.add("hidden");
  panel.classList.remove("setup-claim-panel");
}

function mountClaimPanel() {
  const host = document.getElementById("setupClaimFormHost");
  const panel = document.getElementById("claimPanel");
  if (!host || !panel) return;
  host.appendChild(panel);
  panel.classList.remove("hidden");
  panel.classList.add("setup-claim-panel");
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || "Request failed");
    error.code = data.code || "";
    error.status = res.status;
    throw error;
  }
  return data;
}

export async function loadSetupStatus({ preserveInlineEditors = false } = {}) {
  if (isDemoMode()) {
    cachedStatus = null;
    elements.sidebarOnboardingCta?.classList.add("hidden");
    return null;
  }
  if (isPreClaimSetup()) {
    ensurePreClaimStatus();
    renderSetupPage();
    return cachedStatus;
  }
  if (statusLoading) return statusLoading;
  statusLoading = api("/api/setup/status")
    .then((data) => {
      cachedStatus = data;
      if (preserveInlineEditors && state.activeView === "setup" && elements.setupPageRoot?.querySelector("[data-setup-service-details][open]")) {
        updateSetupServiceLabels();
      } else {
        renderSetupPage();
      }
      renderSidebarOnboardingCta();
      return data;
    })
    .catch((error) => {
      // Setup endpoints remain protected until the instance is claimed. The
      // auth bootstrap will also report this state, but handling the response
      // here keeps a direct /setup load from getting stuck on an API error.
      if (error.code === "CLAIM_REQUIRED") {
        state.claimRequired = true;
        ensurePreClaimStatus();
        state.activeView = "setup";
        renderSetupPage();
        return cachedStatus;
      }
      throw error;
    })
    .finally(() => { statusLoading = null; });
  return statusLoading;
}

function updateSetupServiceLabels() {
  const statuses = {
    tmdb: cachedStatus.metadata?.tmdbConfigured ? "Configured" : "Not configured",
    tvdb: cachedStatus.metadata?.builtInAvailable?.tvdb ? "Using built-in access" : "Not configured",
    fanart: cachedStatus.metadata?.builtInAvailable?.fanart ? "Using built-in access" : "Not configured",
    omdb: state.savedConfig?.omdb?.configured ? "Configured" : "Not configured",
    youtube: state.savedConfig?.youtube?.configured ? "Configured" : "Not configured",
    seerr: cachedStatus.seerr?.configured || state.savedConfig?.seerr?.configured ? "Configured" : "Not configured",
  };
  elements.setupPageRoot?.querySelectorAll("[data-setup-service-details]").forEach((row) => {
    const label = row.querySelector(".setup-metadata-provider-status");
    if (!label) return;
    label.textContent = statuses[row.dataset.setupServiceDetails] || "Not configured";
    label.classList.toggle("status-dot", label.textContent !== "Not configured");
    label.classList.toggle("status-ready", label.textContent !== "Not configured");
  });
  const step = currentStep();
  const next = elements.setupPageRoot?.querySelector('[data-setup-action="continue"]');
  if (next && (step === "metadata" || step === "seerr")) {
    const done = stepDone(step);
    next.textContent = done ? "Continue" : "Skip for now";
    next.classList.toggle("button-primary", done);
    next.classList.toggle("button-ghost", !done);
  }
}

// Compact setup reminder in the sidebar. The detailed task list is no longer
// rendered across the dashboard; this entry point opens the wizard and can be
// dismissed alongside the server-derived checklist.
export function renderSidebarOnboardingCta() {
  const container = elements.sidebarOnboardingCta;
  if (!container || !cachedStatus) return;
  if (isDemoMode()) {
    container.classList.add("hidden");
    return;
  }
  const hasSetupTasks = Array.isArray(cachedStatus.checklist) && cachedStatus.checklist.length > 0;
  const dismissed = Boolean(cachedStatus.onboarding.checklistDismissedAt || cachedStatus.onboarding.ctaDismissedAt);
  container.classList.toggle("hidden", !hasSetupTasks || dismissed);
}

async function loadBackupSetupData({ force = false } = {}) {
  if (backupSetupLoading) return backupSetupLoading;
  if (backupSetupData && !force) return backupSetupData;
  backupSetupLoading = Promise.all([
    // Encrypted full backups are the install administrator's own (403 for anyone else).
    ["backup-status-only", "backup-tenant-view"].some((name) => document.documentElement.classList.contains(name)) ? null : api("/api/plembfin-backups"),
    api("/api/watch-backups"),
  ])
    .then(([plembfin, watch]) => {
      backupSetupData = { plembfin, watch };
      if (currentStep() === "backup" || restoreView === "remote") renderSetupPage();
      return backupSetupData;
    })
    .catch((error) => {
      setMessage(error.message, "error");
      return null;
    })
    .finally(() => { backupSetupLoading = null; });
  return backupSetupLoading;
}

// Saved per user. Start server pulls only after the Import & sync review.
let startingImports = false;
let savingMigration = Promise.resolve();
const migration = () => cachedStatus?.onboarding?.acknowledgements?.migration || {};
function saveMigration(change) {
  const next = { ...migration(), ...change };
  const session = state.token;
  (cachedStatus.onboarding.acknowledgements ||= {}).migration = next;
  savingMigration = savingMigration.catch(() => {}).then(() => session === state.token && api("/api/setup/step", {
    method: "POST", body: JSON.stringify({ migration: next }),
  }));
  savingMigration.catch(error => setMessage(error.message, "error"));
}
function suggestedChoice(key, provider) {
  return migration().imports?.[key] ?? suggestedImport(migration().goal, provider);
}
// Watchlist sync is on unless the user clears it here. This is first-run setup,
// so an untouched box means "keep the default", not "the stored value" - the
// stored value is still the pre-setup default of off at this point.
let pendingWatchlistChoice = null;
// Options are applied together when the user continues past the Options step,
// so a radio/toggle change is only an in-wizard choice until it is accepted.
let pendingWatchImportMode = null;
let pendingFastLocalPacing = null;
let pendingUpNextSync = null;
let pendingPlexHistoricalSync = null;
// Season source (TVDB or TMDB) is picked on the metadata step and saved when
// the step is left, the same as the options above.
let pendingSeasonSource = null;

const WATCH_IMPORT_MODES = Object.freeze([
  { value: "review", label: "Require review", description: "Hold the item for a decision in Manual Watch review." },
  { value: "now", label: "Mark as watched now", description: "Use the time the scanner sees the watched flag." },
  { value: "release_day", label: "Mark as watched on release day", description: "Use the movie or episode release date." },
  { value: "episode_timing", label: "Mark as watched at the same time as other episodes", description: "Use the before/after timing from the media pages." },
]);

const sections = createOnboardingSections({
  getStatus: () => cachedStatus, getBackupData: () => backupSetupData,
  MEDIA_SERVERS, WATCH_IMPORT_MODES, isPreClaimSetup, serverImportPending, watchlistSyncPending,
  seasonSourcePending, setupWatchImportMode, setupFastLocalPacing, setupUpNextSync, setupPlexHistoricalSync,
  currentStep, api, setMessage, openConfirmDialog, loadBackupSetupData, isNonAdminView,
  onDestinationsChanged: async () => {
    if (restoreView === "remote") await loadWatchBackups({ force: true }).catch(() => {});
  },
});
const { renderOverview, renderServers, renderMetadata, renderWebhooks, renderConnections, renderImports, renderOptions, renderBackup, renderReview, updateBackupContinueAction, setPassphraseError, saveBackupSetup, renderRemoteDestinationsCard, mountBackupDestinations, webhookSetupRequired, importState, setupConnections, serverChoiceKey, webhookAckForServer } = sections;
const trackers = createOnboardingTrackers({ suggestedChoice, getStatus: () => cachedStatus, api, renderSetupPage, loadSetupStatus, setMessage });

function savedWatchImportMode() {
  const configured = state.savedConfig?.tuning?.watchImportMode ?? cachedStatus?.options?.watchImportMode;
  const value = typeof configured === "object" ? configured?.value : configured;
  return WATCH_IMPORT_MODES.some((option) => option.value === value) ? value : "review";
}

function setupWatchImportMode() {
  return pendingWatchImportMode || savedWatchImportMode();
}

function setupFastLocalPacing() {
  if (pendingFastLocalPacing !== null) return pendingFastLocalPacing;
  if (state.savedConfig?.pacing?.profile) return state.savedConfig.pacing.profile === "fast";
  return cachedStatus?.options?.fastLocalPacing === true;
}

function setupUpNextSync() {
  if (pendingUpNextSync !== null) return pendingUpNextSync;
  if (state.savedConfig?.upNextSync?.enabled !== undefined) return state.savedConfig.upNextSync.enabled !== false;
  return cachedStatus?.options?.upNextSync !== false;
}

function setupPlexHistoricalSync() {
  if (pendingPlexHistoricalSync !== null) return pendingPlexHistoricalSync;
  if (state.savedConfig?.tuning?.plexHistoricalWatchedSync !== undefined) {
    return plexHistoricalSyncEnabled(state.savedConfig);
  }
  return cachedStatus?.options?.plexHistoricalWatchedSync !== false;
}

function serverImportPending(key, provider = key) {
  const existing = importState(provider || key, key !== provider ? key : "");
  if (existing?.enabled && ["complete", "importing", "failed"].includes(existing.status)) return true;
  return migration().imports?.[key] ?? (existing?.enabled === false ? false : suggestedChoice(key, provider));
}

function watchlistSyncPending() {
  return pendingWatchlistChoice === null ? true : pendingWatchlistChoice;
}

// Applied on Continue rather than on click, for the same reason the import
// toggles are: the choice should not take effect until the step is finished.
async function savePendingWatchlistChoice() {
  const plexConnected = setupConnections(cachedStatus).some((server) => server.provider === "plex" && (server.connected || server.tested));
  if (!plexConnected) return;
  const enabled = watchlistSyncPending();
  if (state.savedConfig?.watchlistSync?.enabled === enabled) return;
  await api("/api/config", { method: "POST", body: JSON.stringify({ watchlistSync: { enabled } }) })
    .then((body) => { if (body?.config) state.savedConfig = body.config; })
    .catch(() => {});
}

function seasonSourcePending() {
  const value = pendingSeasonSource || state.savedConfig?.metadata?.seasonSource;
  return value === "tmdb" ? "tmdb" : "tvdb";
}

async function saveSeasonSourceChoice() {
  if (pendingSeasonSource === null) return;
  const seasonSource = seasonSourcePending();
  if (state.savedConfig?.metadata?.seasonSource !== seasonSource) {
    const body = await api("/api/config", { method: "POST", body: JSON.stringify({ metadata: { seasonSource } }) });
    if (body?.config) state.savedConfig = body.config;
  }
  pendingSeasonSource = null;
}

async function saveSetupOptions() {
  const mode = setupWatchImportMode();
  const fastLocalPacing = setupFastLocalPacing();
  const upNextSync = setupUpNextSync();
  const plexHistoricalWatchedSync = setupPlexHistoricalSync();
  const body = await api("/api/config", {
    method: "POST",
    body: JSON.stringify({
      tuning: { watchImportMode: mode, plexHistoricalWatchedSync },
      pacing: { profile: fastLocalPacing ? "fast" : "standard" },
      upNextSync: { enabled: upNextSync },
    }),
  });
  if (body?.config) state.savedConfig = body.config;
  pendingWatchImportMode = null;
  pendingFastLocalPacing = null;
  pendingUpNextSync = null;
  pendingPlexHistoricalSync = null;
  document.dispatchEvent(new CustomEvent("plembfin:config-changed", { detail: { refreshSyncTuning: true } }));
}

async function startPendingServerImports() {
  for (const server of setupConnections(cachedStatus)) {
    if (!AUTO_IMPORT_SERVERS.includes(server.provider)) continue;
    if (!server.tested) continue;
    const choiceKey = serverChoiceKey(server);
    if (!serverImportPending(choiceKey, server.provider)) continue;
    if (["importing", "complete", "failed"].includes(importState(server.provider, server.connectionId)?.status)) continue;
    const payload = { target: server.provider, action: "start" };
    if (server.connectionId && !server.isFallback && !String(server.connectionId).startsWith("legacy:")) {
      payload.connectionId = server.connectionId;
    }
    await api("/api/setup/import", { method: "POST", body: JSON.stringify(payload) });
  }
  await savePendingWatchlistChoice();
  await loadSetupStatus();
}

function setCurrentStep(stepId) {
  if (!cachedStatus) ensurePreClaimStatus();
  // Legacy in-progress state may still store "claim"; treat it as Overview.
  if (stepId === "claim") stepId = "overview";
  if (!STEPS.some((step) => step.id === stepId)) return;
  if (isPreClaimSetup() && stepId !== "overview") return;
  cachedStatus.onboarding.currentStep = stepId;
  renderSetupPage();
  if (isPreClaimSetup()) return;
  api("/api/setup/step", { method: "POST", body: JSON.stringify({ currentStep: stepId }) })
    .then(() => { if (stepId === "imports" && currentStep() === stepId) return loadSetupStatus(); })
    .catch(error => setMessage(error.message, "error"));
}

function currentStep() {
  const step = cachedStatus?.onboarding?.currentStep || "overview";
  return step === "claim" ? "overview" : step;
}

function stepDone(id) {
  if (!cachedStatus) return false;
  const { trackers, metadata, seerr, onboarding } = cachedStatus;
  const testedServers = setupConnections(cachedStatus).filter((s) => s.tested);
  if (id === "overview") return !isPreClaimSetup();
  if (id === "servers") return testedServers.length > 0 && !serversMissingLibraries().length;
  if (id === "metadata") return Boolean(metadata.tmdbConfigured);
  if (id === "webhooks") return testedServers.filter((s) => webhookSetupRequired(s.provider)).every((s) => Boolean(webhookAckForServer(onboarding.acknowledgements.webhooks, s, testedServers)));
  if (id === "seerr") return Boolean(seerr?.configured || state.savedConfig?.seerr?.configured || state.savedConfig?.tautulli?.configured);
  if (id === "trackers") return trackers.some((tracker) => tracker.connected) || onboarding.acknowledgements.trackersSkipped;
  if (id === "imports") return true;
  if (id === "options") return Boolean(state.savedConfig?.tuning?.watchImportMode || cachedStatus.options?.watchImportMode);
  if (id === "backup") return Boolean(backupSetupData?.plembfin?.config?.enabled);
  return false;
}

// Tested servers with no saved monitored library. Their imports would find
// nothing, so the Media Servers step holds Continue until each has one.
function serversMissingLibraries() {
  const unselected = new Set((state.savedConfig?.libraryMonitoring?.unselectedConnectedProviders || []).map((item) => item.provider));
  const connMonitoring = state.savedConfig?.libraryMonitoring?.connections || null;
  return setupConnections(cachedStatus).filter((server) => {
    if (!server.tested) return false;
    if (server.connectionId && !server.isFallback && !String(server.connectionId).startsWith("legacy:") && connMonitoring?.[server.connectionId]) {
      return !connMonitoring[server.connectionId].hasSelectedLibraries;
    }
    return unselected.has(server.provider);
  });
}

function missingLibrariesNote(missing) {
  const names = missing.map((server) => formatServerLabel(state.savedConfig, server, { peerTargets: missing }) || server.serverName || server.provider);
  const joined = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  return `Save at least one monitored library for ${escapeHtml(joined)} to continue.`;
}

// Wizard surfaces swap tone at every nesting level, like Settings. CSS cannot
// count how deep a box sits, so each box and field is marked with its tone and
// styles.css colours the two values. A new kind of box only needs adding here.
const SETUP_SURFACE_BOXES = [
  ".settings-card:not(.setup-server-row .settings-card)", "details", ".setup-group",
  ".settings-modal-field", ".settings-choice-option", ".settings-segmented-control",
  ".setup-claim-panel", ".setup-import-row", ".setup-review-list", ".setup-review-lead",
  ".setup-tracker-choice-box", ".service-card", ".library-monitoring-item", ".copy-block",
  ".webhook-secret-box", ".webhook-endpoint-container", ".backup-type-card", ".restore-upload-panel",
  ".drop-zone", ".watch-backup-row", ".setup-webhook-confirmation",
  ".tautulli-step", ".tautulli-review-panel", ".netflix-file-picker", ".guide-callout:not(.warning-callout)",
].join(", ");
const SETUP_SURFACE_FIELDS = '.field, select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="hidden"])';

function markSetupSurfaces(body) {
  for (const element of body.querySelectorAll(`${SETUP_SURFACE_BOXES}, ${SETUP_SURFACE_FIELDS}`)) {
    let depth = 0;
    for (let parent = element.parentElement; parent && parent !== body; parent = parent.parentElement) {
      if (parent.matches(SETUP_SURFACE_BOXES)) depth += 1;
    }
    element.setAttribute("data-setup-surface", depth % 2 ? "menu" : "main");
  }
}

// Editors, library lists and borrowed Settings cards arrive after the first
// paint, so re-mark whenever the step body gains elements. The observer goes
// away with the body on the next render.
function watchSetupSurfaces(root) {
  const body = root.querySelector?.(".setup-step-body");
  if (!body || typeof MutationObserver === "undefined") return;
  markSetupSurfaces(body);
  new MutationObserver(() => markSetupSurfaces(body)).observe(body, { childList: true, subtree: true });
}

export function renderSetupPage() {
  const root = elements.setupPageRoot;
  if (!root) return;
  const openServices = new Set([...root.querySelectorAll("[data-setup-service-details][open]")].map((node) => node.dataset.setupServiceDetails));
  clearTimeout(importStatusPollTimer);
  importStatusPollTimer = null;
  // #restore-local/#restore-remote and #oneTimeImportsContent are the exact
  // same DOM Settings uses - every root.innerHTML assignment past this point
  // would otherwise destroy them if they were still parented inside root from
  // a previous render, so always send them home first; the restoreView and
  // imports branches re-borrow what they need once the new markup exists.
  homeRestoreSections();
  homeOneTimeImports();
  homeClaimPanel();
  if (isPreClaimSetup()) ensurePreClaimStatus();
  if (!cachedStatus) {
    root.innerHTML = `<div class="settings-content"><p class="muted-copy">Loading setup...</p></div>`;
    return;
  }
  const logoSrc = document.documentElement.classList.contains("light-mode") ? "/plekt_header_logo_light.png?v=2.6.0.0.0" : "/plekt_header_logo_dark.png?v=2.6.0.0.0";
  if (restoreView) {
    renderRestoreView(root, logoSrc);
    return;
  }
  const step = currentStep();
  const isPreClaim = isPreClaimSetup();
  // No media server is required to finish setup - manually tracking watches
  // (mark watched from a title's page, reached via search) works on its own.
  // This only drives the Review step's nudge styling now, not whether
  // setup can be completed.
  const hasTestedServer = setupConnections(cachedStatus).some((s) => s.tested);
  const missingLibraries = step === "servers" ? serversMissingLibraries() : [];
  root.innerHTML = `
    <div class="setup-brand">
      <img class="setup-brand-logo brand-logo" src="${logoSrc}" alt="Plekt" />
    </div>
    <section class="glass-panel p-section setup-shell">
      <div class="section-heading">
        <div><h2>${escapeHtml(STEP_TITLES[step] || "Setup")}</h2></div>
        <div class="setup-header-actions">
          <span>Step ${STEPS.findIndex((s) => s.id === step) + 1} of ${STEPS.length}</span>
          ${isPreClaim ? "" : `<button type="button" class="button-ghost" data-setup-action="exit">Exit to Settings</button>`}
        </div>
      </div>
      <div class="setup-progress" role="tablist" aria-label="Setup progress">
        ${STEPS.map((s) => {
          const locked = isPreClaim && s.id !== "overview";
          return `<button type="button" role="tab" class="segment-button setup-progress-step${s.id === step ? " active" : ""}${stepDone(s.id) ? " done" : ""}" data-setup-step="${s.id}" aria-selected="${s.id === step ? "true" : "false"}"${locked ? " disabled" : ""} title="${escapeAttribute(s.label)}">${escapeHtml(s.label)}</button>`;
        }).join("")}
      </div>
      <div class="setup-step-body">${renderStep(step, hasTestedServer)}</div>
      <div class="setup-actions">
        <span style="display:flex; gap:8px;">
          ${step !== "overview" ? `<button type="button" class="button-ghost" data-setup-action="back">Back</button>` : ""}
        </span>
        ${step === "overview" && isPreClaim
          ? ""
          : step === "review"
          ? `<button type="button" class="button-primary" data-setup-action="complete">Open dashboard</button>`
          : step === "trackers" && !cachedStatus.trackers.some((tracker) => tracker.connected)
            ? `<span style="display:flex; gap:8px;">
                <button type="button" class="button-ghost" data-setup-action="trackers-skip">Skip for now</button>
                <button type="button" class="button-primary" data-setup-action="continue">Continue</button>
              </span>`
            : step === "trackers"
              ? `<span class="setup-continue-group">${trackers.hasSelectedImports() ? `<span class="muted-copy setup-import-continue-note">Selected tracker imports will start after you press Continue.</span>` : ""}<button type="button" class="button-primary" data-setup-action="continue">Continue</button></span>`
            : missingLibraries.length
              ? `<span class="setup-continue-group"><span class="muted-copy setup-import-continue-note">${missingLibrariesNote(missingLibraries)}</span><button type="button" class="button-primary" data-setup-action="continue" disabled>Continue</button></span>`
            : SKIPPABLE_STEPS.has(step) && !stepDone(step)
              ? `<button type="button" class="button-ghost" data-setup-action="continue">Skip for now</button>`
              : `<button type="button" class="button-primary" data-setup-action="continue">Continue</button>`}
      </div>
    </section>
    ${setupSwitchMarkup()}`;
  watchSetupSurfaces(root);
  root.querySelectorAll("[data-setup-service-details]").forEach((details) => {
    if (openServices.has(details.dataset.setupServiceDetails)) details.open = true;
  });
  if (step === "webhooks") loadPluginUpdates({ refresh: true });
  if (step === "overview" && isPreClaim) mountClaimPanel();
  if (step === "imports") mountOneTimeImports();
  if (step === "seerr") mountConnections();
  if (step === "backup") {
    mountBackupDestinations();
    updateBackupContinueAction();
  }
  scheduleImportStatusRefresh(step);
  if (step === "backup" && !backupSetupData && !backupSetupLoading) loadBackupSetupData().catch(() => {});
}

// Sends #restore-local/#restore-remote back to their home in Settings' own
// Restore tab (see settings-shell.js's applySettingsRoute(), which does the
// same reclaim whenever that tab is actually opened) if they aren't already
// there. Always safe to call even when nothing was borrowed.
function homeRestoreSections() {
  const home = document.getElementById("restoreSectionsHome");
  if (!home) return;
  const local = document.getElementById("restore-local");
  const remote = document.getElementById("restore-remote");
  if (local && local.parentElement !== home) home.appendChild(local);
  if (remote && remote.parentElement !== home) home.appendChild(remote);
}

// Same borrow pattern as restore: Connections reuses the Tautulli live card and
// Import & sync reuses One-time imports (Tautulli + Netflix) from Settings
// rather than duplicating fixed IDs.
const BORROWED_IMPORT_PARTS = [
  ["oneTimeImportsHome", "oneTimeImportsContent", "setupOneTimeImportsHost"],
  ["tautulliLiveHome", "tautulliLiveContent", "setupTautulliLiveHost"],
];

function homeOneTimeImports() {
  for (const [homeId, contentId] of BORROWED_IMPORT_PARTS) {
    const home = document.getElementById(homeId);
    const content = document.getElementById(contentId);
    if (home && content && content.parentElement !== home) home.appendChild(content);
  }
}

function mountOneTimeImports() {
  const host = document.getElementById("setupOneTimeImportsHost");
  const content = document.getElementById("oneTimeImportsContent");
  if (!host || !content) return;
  host.appendChild(content);
  // The Tautulli connection is the administrator's: a non-admin view gets
  // Netflix only (the Tautulli cards are hidden by the html.non-admin-user CSS
  // rule, and renderImports() leaves out the live connection host).
  if (isNonAdminView()) {
    loadRouteModule("netflix-import").catch(() => {});
    return;
  }
  Promise.all([loadRouteModule("tautulli-import"), loadRouteModule("netflix-import")])
    .then(() => {
      loadedRouteModule("tautulli-import")?.refreshTautulliImport?.();
    })
    .catch(() => {});
}

// Connections step: the Tautulli live connection (the same card as Settings →
// Connections → Tautulli). The one-time Tautulli import reads it from there.
function mountConnections() {
  if (isNonAdminView()) return;
  const host = document.getElementById("setupTautulliLiveHost");
  const content = document.getElementById("tautulliLiveContent");
  if (!host || !content) return;
  host.appendChild(content);
  loadRouteModule("tautulli-import")
    .then(() => {
      loadedRouteModule("tautulli-import")?.refreshTautulliImport?.();
    })
    .catch(() => {});
}

// A user's own sign-in or the administrator's Open view of a user (auth.js).
function isNonAdminView() {
  return typeof document !== "undefined" && document.documentElement?.classList.contains("non-admin-user") === true;
}

function renderRestoreChoice() {
  return `
    <p class="muted-copy setup-step-intro">Already have a Plekt backup? Restore it now instead of connecting everything from scratch.</p>
    <div class="settings-card-grid setup-overview-list">
      <button type="button" class="settings-card setup-overview-item setup-restore-choice" data-setup-restore-view="local">
        <div class="setup-overview-item-heading"><b>Restore from a local backup</b></div>
        <p class="muted-copy">Upload a backup file from your computer, or restore one already stored on this server.</p>
      </button>
      <button type="button" class="settings-card setup-overview-item setup-restore-choice" data-setup-restore-view="remote">
        <div class="setup-overview-item-heading"><b>Restore from a remote backup</b></div>
        <p class="muted-copy">Connect a remote backup destination (Backblaze B2, S3, WebDAV, Dropbox, or a mounted folder), then choose a backup stored there.</p>
      </button>
    </div>`;
}

function renderRestoreRemoteIntro() {
  if (!backupSetupData) return `<p class="muted-copy">Loading remote destinations...</p>`;
  const config = backupSetupData.plembfin?.config || {};
  return `
    <p class="muted-copy setup-step-intro">Connect the remote destination your old Plekt server backed up to, then choose a backup from its list below.</p>
    ${renderRemoteDestinationsCard({ config, showScheduleToggle: false, mode: "connect" })}`;
}

// Renders the "Restore from backup" flow, entered from the overview step's
// Backup card. This does not reimplement restore - #restore-local and
// #restore-remote are the very same elements Settings' Restore tab uses
// (upload/list/restore logic and all), temporarily reparented in here for the
// duration of this view and returned home by homeRestoreSections() the
// moment the user leaves (see renderSetupPage()).
function renderRestoreView(root, logoSrc) {
  const backLabel = restoreView === "choice" ? "Back to setup" : "Back";
  root.innerHTML = `
    <div class="setup-brand">
      <img class="setup-brand-logo brand-logo" src="${logoSrc}" alt="Plekt" />
    </div>
    <section class="glass-panel p-section setup-shell">
      <div class="section-heading">
        <div><h2>Restore from backup</h2></div>
        <div class="setup-header-actions">
          <button type="button" class="button-ghost" data-setup-restore-back="1">${backLabel}</button>
        </div>
      </div>
      <div class="setup-step-body" id="setupRestoreBody">
        ${restoreView === "choice" ? renderRestoreChoice() : ""}
        ${restoreView === "local" ? `<p class="muted-copy setup-step-intro">Restore from a backup already stored on this server, or upload one from your computer. Watch-history and full Plekt backups restore from separate sections below.</p>` : ""}
        ${restoreView === "remote" ? `<div id="setupRestoreRemoteIntro">${renderRestoreRemoteIntro()}</div>` : ""}
      </div>
    </section>`;
  const body = document.getElementById("setupRestoreBody");
  if (!body) return;
  watchSetupSurfaces(root);
  if (restoreView === "local") {
    const local = document.getElementById("restore-local");
    if (local) body.appendChild(local);
    loadWatchBackups().catch(() => {});
    loadPlektBackups().catch(() => {});
  } else if (restoreView === "remote") {
    mountBackupDestinations();
    if (!backupSetupData && !backupSetupLoading) loadBackupSetupData().catch(() => {});
    const remote = document.getElementById("restore-remote");
    if (remote) body.appendChild(remote);
    loadWatchBackups().catch(() => {});
  }
}

function scheduleImportStatusRefresh(step) {
  if (step !== "imports" || state.activeView !== "setup") return;
  const serverImports = Object.values(cachedStatus?.onboarding?.backgroundImports?.servers || {});
  const trackerImports = Object.values(cachedStatus?.onboarding?.backgroundImports?.trackers || {});
  const oneTimeImports=Object.values(cachedStatus?.onboarding?.backgroundImports?.oneTime||{});
  if (![...serverImports, ...trackerImports,...oneTimeImports].some((entry) => entry?.enabled !== false && entry?.status === "importing")) return;
  importStatusPollTimer = setTimeout(() => {
    importStatusPollTimer = null;
    if (state.activeView === "setup" && currentStep() === "imports") loadSetupStatus().catch(() => {});
  }, 1500);
}

function renderStep(step, hasTestedServer) {
  if (step === "overview") return renderOverview();
  if (step === "servers") return setupGoal(cachedStatus) + renderServers();
  if (step === "metadata") return renderMetadata();
  if (step === "webhooks") return renderWebhooks();
  if (step === "seerr") return renderConnections();
  if (step === "trackers") return setupGoal(cachedStatus) + trackers.render();
  if (step === "imports") return renderImports() + destinationReview(cachedStatus);
  if (step === "options") return renderOptions();
  if (step === "backup") return renderBackup();
  if (step === "review") return renderReview(hasTestedServer);
  return "";
}

function stepNeighbor(direction) {
  const ids = STEPS.map((s) => s.id);
  const index = ids.indexOf(currentStep());
  const next = ids[index + direction];
  return next || ids[index];
}

async function toggleImport(target, enabled, connectionId = "") {
  if (target === "silo") return;
  try {
    const payload = { target, action: enabled ? "start" : "cancel" };
    if (connectionId && !String(connectionId).startsWith("legacy:")) payload.connectionId = connectionId;
    await api("/api/setup/import", { method: "POST", body: JSON.stringify(payload) });
  } catch (error) {
    setMessage(error.message, "error");
  }
  await loadSetupStatus();
}

function handleSetupChange(event) {
  if (!elements.setupPageRoot?.contains(event.target)) return;
  if (event.target.matches("[data-setup-backup-field], [data-setup-backblaze-field]")) {
    if (event.target.matches('[data-setup-backup-field="passphrase"], [data-setup-backup-field="rememberPassphrase"]')) setPassphraseError(false);
    updateBackupContinueAction();
    return;
  }
  if (event.target.matches("[data-setup-goal]")) {
    trackers.resetChoices();
    saveMigration({ goal: event.target.value, imports: {} });
    renderSetupPage();
    elements.setupPageRoot.querySelector('[data-setup-goal]:checked')?.focus();
    return;
  }
  if (event.target.matches("[data-exclude-target]")) {
    const excluded = Array.from(elements.setupPageRoot.querySelectorAll("[data-exclude-target]:checked"), el => el.dataset.excludeTarget);
    saveMigration({ excluded });
    return;
  }
  if (trackers.handleChange(event.target)) return;
  if (event.target.matches("[data-setup-watchlist-toggle]")) {
    pendingWatchlistChoice = event.target.checked;
    return;
  }
  if (event.target.matches("[data-setup-season-source] input")) {
    pendingSeasonSource = event.target.value;
    return;
  }
  if (event.target.matches("[data-setup-watch-import-mode]")) {
    pendingWatchImportMode = event.target.value;
    return;
  }
  if (event.target.matches("[data-setup-fast-local-sync]")) {
    pendingFastLocalPacing = event.target.checked;
    return;
  }
  if (event.target.matches("[data-setup-up-next-sync]")) {
    pendingUpNextSync = event.target.checked;
    return;
  }
  if (event.target.matches("[data-setup-plex-historical-sync]")) {
    pendingPlexHistoricalSync = event.target.value === "on";
    return;
  }
  const importToggle = event.target.closest("[data-setup-import-toggle]");
  if (importToggle) {
    const target = importToggle.dataset.setupImportToggle;
    const provider = importToggle.dataset.setupImportProvider || target;
    saveMigration({ imports: { ...migration().imports, [target]: importToggle.checked } });
    if (MEDIA_SERVERS.includes(provider)) {
      // Servers wait for Continue (startPendingServerImports); only record intent here.
      renderSetupPage();
    } else {
      trackers.setImportChoice(target, importToggle.checked);
      renderSetupPage();
    }
    return;
  }
  const webhookAck = event.target.closest("[data-setup-webhook-ack]");
  if (webhookAck) {
    const provider = webhookAck.dataset.setupWebhookAck;
    const method = webhookAck.dataset.webhookMethod || "";
    const connId = webhookAck.closest("[data-setup-webhook-connection-id]")?.dataset.setupWebhookConnectionId || "";
    const sameProviderTested = setupConnections(cachedStatus).filter((s) => s.tested && s.provider === provider).length;
    const ackKey = sameProviderTested >= 2 && connId && !String(connId).startsWith("legacy:") ? connId : provider;
    api("/api/setup/step", { method: "POST", body: JSON.stringify({ webhookAck: { provider: ackKey, method } }) })
      .then(() => loadSetupStatus())
      .catch((error) => setMessage(error.message, "error"));
  }
}

async function handleSetupClick(event) {
  const onboardingCtaButton = event.target.closest("#sidebarOnboardingButton");
  if (onboardingCtaButton) {
    navigateTo("/setup");
    return;
  }
  const restoreBackupButton = event.target.closest("[data-setup-restore-backup]");
  if (restoreBackupButton) {
    restoreView = "choice";
    renderSetupPage();
    return;
  }
  const onboardingCtaDismiss = event.target.closest("#sidebarOnboardingDismiss");
  if (onboardingCtaDismiss) {
    api("/api/setup/checklist/dismiss", { method: "POST" }).then(() => loadSetupStatus()).catch(() => {});
    return;
  }
  if (!elements.setupPageRoot?.contains(event.target)) return;
  const skipOneTime=event.target.closest('[data-setup-one-time-skip]');
  if(skipOneTime) {
    try {await api('/api/setup/import',{method:'POST',body:JSON.stringify({target:skipOneTime.dataset.setupOneTimeSkip,action:'cancel'})});await loadSetupStatus();}
    catch(error) {setMessage(error.message,'error');}
    return;
  }
  const stepButton = event.target.closest("[data-setup-step]");
  if (stepButton) {
    setCurrentStep(stepButton.dataset.setupStep);
    return;
  }
  const editConnButton = event.target.closest("[data-setup-edit-connection]");
  if (editConnButton) {
    const connId = editConnButton.dataset.setupEditConnection;
    const provider = editConnButton.dataset.setupConnectProvider || "";
    openServiceEditModal(state.savedConfig?.connections?.[connId] ? connId : (provider || connId));
    return;
  }
  const connectButton = event.target.closest("[data-setup-connect]");
  if (connectButton) {
    openServiceEditModal(connectButton.dataset.setupConnect);
    return;
  }
  const siloImportButton = event.target.closest("[data-setup-silo-history-import]");
  if (siloImportButton) {
    const connectionId = siloImportButton.dataset.setupSiloHistoryImport || "";
    const server = setupConnections(cachedStatus).find((item) => item.provider === "silo" && item.tested && item.connectionId === connectionId);
    const savedConnection = findConnection(state.savedConfig || {}, connectionId);
    if (!server || !connectionId) {
      setMessage("This Silo connection is no longer available. Refresh setup and try again.", "error");
      return;
    }
    try {
      const mod = await loadRouteModule("silo-history-import");
      mod.openSiloHistoryImportModal({
        connectionId,
        connectionLabel: formatServerLabel(state.savedConfig, server, { peerTargets: setupConnections(cachedStatus).filter((item) => item.provider === "silo") }) || server.serverName || "Silo",
        profileName: server.profileName || server.remoteUsername || "",
        serverUrl: server.baseUrl || "",
        selectedLibraries: monitoredLibraryNames(state.savedConfig || {}, connectionId),
        syncRole: savedConnection?.sync || server.syncRole || null,
        onImported: () => loadSetupStatus().catch(() => {}),
      });
    } catch (error) {
      setMessage(error?.message || "Could not open Silo history import.", "error");
    }
    return;
  }
  const retryButton = event.target.closest("[data-setup-import-retry], [data-setup-skip-source]");
  if (retryButton) {
    event.preventDefault();
    const card = retryButton.closest("[data-setup-server]");
    const provider = card?.dataset.setupServer;
    const connectionId = card?.dataset.setupConnectionId || "";
    if (provider) toggleImport(provider, !retryButton.hasAttribute("data-setup-skip-source"), connectionId);
    return;
  }
  const restoreViewChoice = event.target.closest("[data-setup-restore-view]");
  if (restoreViewChoice) {
    restoreView = restoreViewChoice.dataset.setupRestoreView;
    renderSetupPage();
    return;
  }
  const restoreBack = event.target.closest("[data-setup-restore-back]");
  if (restoreBack) {
    restoreView = restoreView === "choice" ? null : "choice";
    renderSetupPage();
    return;
  }
  const trackerConnect = event.target.closest("[data-setup-tracker-connect]");
  if (trackerConnect) { trackers.connect(trackerConnect.dataset.setupTrackerConnect); return; }
  const action = event.target.closest("[data-setup-action]")?.dataset.setupAction;
  if (!action) return;
  if (action === "continue") {
    try { await savingMigration; } catch (error) { setMessage(error.message, "error"); return; }
    if (currentStep() === "imports") {
      if (startingImports) return;
      const review = cachedStatus.migrationReview;
      const excluded = migration().excluded || [];
      const blocked = review?.targets.find(t => t.reason && !excluded.includes(t.key));
      if (blocked) { setMessage(blocked.label + " — " + blocked.reason + " Fix or exclude this destination.", "error"); return; }
      try {
        startingImports = true;
        await startPendingServerImports();
        await api("/api/setup/step", { method: "POST", body: JSON.stringify({ startInitialSync: true, revision: review?.revision, excluded }) });
      } catch (error) { setMessage(error.message, "error"); return; }
      finally { startingImports = false; }
    }
    if (currentStep() === "servers") {
      if (serversMissingLibraries().length) return;
    }
    if (currentStep() === "trackers") {
      const started = await trackers.startImports();
      if (!started) return;
    }
    if (currentStep() === "backup") {
      try {
        const saved = await saveBackupSetup();
        if (!saved) return;
      } catch (error) {
        setMessage(error.message, "error");
        return;
      }
    }
    if (currentStep() === "options") {
      try {
        await saveSetupOptions();
      } catch (error) {
        setMessage(error.message, "error");
        return;
      }
    }
    if (currentStep() === "metadata") {
      try {
        await saveSeasonSourceChoice();
      } catch (error) {
        setMessage(error.message, "error");
        return;
      }
    }
    setCurrentStep(stepNeighbor(1));
  } else if (action === "back") {
    setCurrentStep(stepNeighbor(-1));
  } else if (action === "exit") {
    restoreView = null;
    homeRestoreSections();
    homeOneTimeImports();
    navigateTo("/settings");
  } else if (action === "trackers-skip") {
    api("/api/setup/step", { method: "POST", body: JSON.stringify({ trackersSkipped: true }) })
      .then(() => { setCurrentStep(stepNeighbor(1)); })
      .catch((error) => setMessage(error.message, "error"));
  } else if (action === "complete") {
    api("/api/setup/complete", { method: "POST" })
      .then(() => {
        restoreView = null;
        homeRestoreSections();
        homeOneTimeImports();
        navigateTo("/");
      })
      .catch((error) => setMessage(error.message, "error"));
  }
}
