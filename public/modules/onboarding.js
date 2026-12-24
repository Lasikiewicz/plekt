// Guided first-run setup (`/setup`). Talks to the /api/setup/* endpoints
// added alongside this module and reuses the same Settings building blocks
// wherever possible - openServiceEditModal() for every provider connect/test
// flow, and the webhook-guide functions - so setup and Settings never diverge
// in behavior, only in presentation.
import { setupGoal, suggestedImport, destinationCountHint, destinationReview, DEFAULT_SETUP_GOAL, armedTransfer, importsActionsMarkup } from "./setup-migration.js?v=2.7.1.0.3";
import { createOnboardingSections } from "./onboarding-sections.js?v=2.7.1.0.3";
import { createOnboardingTrackers } from "./onboarding-trackers.js?v=2.7.1.0.3";
import { handleSiloSetupClick } from "./onboarding-silo-actions.js?v=2.7.1.0.3";
import { state, elements } from "./state.js?v=2.7.1.0.3";
import { escapeHtml, escapeAttribute, isDemoMode, storageSet } from "./utils.js?v=2.7.1.0.3";
import { setupSwitchMarkup } from "./supervisor-switch.js?v=2.7.1.0.3";
import { openServiceEditModal, mountInlineServiceEditor } from "./settings-services.js?v=2.7.1.0.3";
import { loadPluginUpdates, serverPluginLabel, onPluginStatusChange } from "./plugin-update-notice.js?v=2.7.1.0.3";
import { claimAdminAccount } from "./auth.js?v=2.7.1.0.3";
import { mountServerEditor, renderServerConnectionRows, renderServerSummary } from "./settings-servers.js?v=2.7.1.0.3";
import { lazyExport, loadRouteModule, loadedRouteModule } from "./route-modules.js?v=2.7.1.0.3";
import {
  plexHistoricalSyncEnabled,
} from "./plex-history-policy.js?v=2.7.1.0.3";
import { findConnection, formatServerLabel, listConfiguredConnections } from "./server-disambiguation.js?v=2.7.1.0.3";
import { isPlexShareConnection, monitoredLibraryNames } from "./plex-shares.js?v=2.7.1.0.3";
import { loadInitialSyncSummary } from "./initial-sync.js?v=2.7.1.0.3";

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

function webhookPluginConfirmed(connectionId) {
  if (!connectionId) return false;
  return /^(Plugin v|Plugin connected|Plugin - Connected|Plugin configured|Webhook connected|Webhook - Connected|Webhook configured|Webhook activity detected)/i
    .test(serverPluginLabel(connectionId));
}

function updateSetupPluginLabels() {
  elements.setupPageRoot?.querySelectorAll("[data-setup-plugin-status]").forEach((label) => {
    const id = label.dataset.setupPluginStatus;
    const detected = id ? serverPluginLabel(id) : "Plugin not confirmed";
    const text = detected === "Plugin not confirmed" ? label.dataset.setupPluginFallback : detected;
    label.textContent = text;
    label.classList.toggle("badge-success", /^(Plugin v|Plugin connected|Plugin - Connected|Webhook connected|Webhook - Connected|Configured)/i.test(text));
  });
  const step = currentStep();
  if (step === "review") {
    skipPluginLoadOnce = true;
    renderSetupPage();
    return;
  }
  const next = elements.setupPageRoot?.querySelector('[data-setup-action="continue"]');
  if (next && step === "webhooks") {
    const done = stepDone(step);
    next.textContent = done ? "Continue" : "Skip for now";
    next.classList.toggle("button-primary", done);
    next.classList.toggle("button-ghost", !done);
  }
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
const AUTO_IMPORT_SERVERS = ["plex", "emby", "jellyfin", "silo"];
const STEPS = [
  { id: "overview", label: "Overview" },
  { id: "trackers", label: "Trackers" },
  { id: "metadata", label: "Metadata" },
  { id: "servers", label: "Media Servers" },
  { id: "webhooks", label: "Plugins" },
  { id: "seerr", label: "Connections" },
  { id: "backup", label: "Backup" },
  { id: "options", label: "Options" },
  { id: "imports", label: "Import & sync" },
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
// setCurrentStep stamps this until /api/setup/step succeeds. In-flight
// status refreshes must not snap the wizard back to the previous step.
let optimisticStep = null;
let stepEpoch = 0;
let importStatusPollTimer = null;
let transferFetchedAt = 0;
let backupSetupData = null;
let backupSetupLoading = null;
// Avoid loadPluginUpdates → label refresh → renderSetupPage → load again.
let skipPluginLoadOnce = false;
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
  const epochAtStart = stepEpoch;
  statusLoading = api("/api/setup/status")
    .then((data) => {
      cachedStatus = data;
      // A step advance that started after this fetch must win over a stale payload.
      if (optimisticStep && stepEpoch !== epochAtStart && cachedStatus?.onboarding) {
        cachedStatus.onboarding.currentStep = optimisticStep;
      } else if (optimisticStep && data?.onboarding?.currentStep === optimisticStep) {
        optimisticStep = null;
      }
      if (preserveInlineEditors && state.activeView === "setup" && elements.setupPageRoot?.querySelector("[data-setup-service-details][open]")) {
        updateSetupServiceLabels();
      } else if (!preserveInlineEditors || !updateOpenServerCards()) {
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

// Refreshes the Media Servers step around an open server box instead of
// replacing it, so its ticks and unsaved fields survive a config change. A
// connected or removed server still needs the full render.
function updateOpenServerCards() {
  const root = elements.setupPageRoot;
  if (state.activeView !== "setup" || restoreView || currentStep() !== "servers" || !root?.querySelector("[data-server-details][open]")) return false;
  const conns = listConfiguredConnections(state.savedConfig || {})
    .filter((conn) => MEDIA_SERVERS.includes(conn.provider) && !isPlexShareConnection(conn));
  const cards = [...root.querySelectorAll("[data-server-details]")];
  if (cards.length !== conns.length) return false;
  const byId = new Map(conns.map((conn) => [conn.connectionId, conn]));
  if (!cards.every((card) => byId.has(card.dataset.serverDetails))) return false;
  for (const card of cards) {
    const conn = byId.get(card.dataset.serverDetails);
    card.querySelector("summary").innerHTML = renderServerSummary(conn, state.savedConfig || {});
    const connectionRows = card.querySelector("[data-server-connection-rows]");
    if (connectionRows) connectionRows.innerHTML = renderServerConnectionRows(conn, state.savedConfig || {});
  }
  const actions = root.querySelector(".setup-actions");
  if (actions) actions.innerHTML = setupActionsMarkup("servers");
  root.querySelector('[data-setup-step="servers"]')?.classList.toggle("done", stepDone("servers"));
  return true;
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
  const finished = cachedStatus.onboarding.runState === "completed";
  container.classList.toggle("hidden", finished || !hasSetupTasks || dismissed);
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
  savingMigration.catch((error) => setMessage(error.message, "error"));
}
function suggestedChoice(key, provider) {
  return migration().imports?.[key] ?? suggestedImport(migration().goal || DEFAULT_SETUP_GOAL, provider);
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
let pendingUnknownWatchDate = null;
// Season source (TVDB or TMDB) is picked on the metadata step and saved when
// the step is left, the same as the options above.
let pendingSeasonSource = null;

const WATCH_IMPORT_MODES = Object.freeze([
  { value: "review", label: "Require review", description: "Hold the item for a decision in Manual Watch review." },
  { value: "now", label: "Mark as watched now", description: "Use the time the scanner sees the watched flag." },
  { value: "release_day", label: "Mark as watched on release day", description: "Use the movie or episode release date." },
  { value: "episode_timing", label: "Mark as watched at the same time as other episodes", description: "Use the before/after timing from the media pages." },
]);

// What the initial sync dates a watch with when its date is not known (none, a placeholder, or only the import day).
const UNKNOWN_WATCH_DATE_CHOICES = Object.freeze([
  { value: "hold", label: "Ask me for each title", description: "Hold each one on the Initial sync page until I choose a date." },
  { value: "release_date", label: "Use the release date", description: "Movies use the release date and episodes their air date." },
  { value: "neighbour_episode", label: "Use the nearby episode date", description: "Episodes borrow the date of the closest watched episode of the show. Movies use the release date." },
]);

const sections = createOnboardingSections({
  getStatus: () => cachedStatus, getBackupData: () => backupSetupData,
  MEDIA_SERVERS, WATCH_IMPORT_MODES, UNKNOWN_WATCH_DATE_CHOICES, setupUnknownWatchDate, isPreClaimSetup, serverImportPending, trackerImportPending, watchlistSyncPending,
  seasonSourcePending, setupWatchImportMode, setupFastLocalPacing, setupUpNextSync, setupPlexHistoricalSync,
  currentStep, api, setMessage, openConfirmDialog, loadBackupSetupData, isNonAdminView, webhookPluginConfirmed,
  onDestinationsChanged: async () => {
    if (restoreView === "remote") await loadWatchBackups({ force: true }).catch(() => {});
  },
});
const { renderOverview, renderServers, renderMetadata, renderWebhooks, renderConnections, renderImports, importsSettled, siloImportNeedsStart, renderOptions, renderBackup, renderReview, updateBackupContinueAction, setPassphraseError, saveBackupSetup, renderRemoteDestinationsCard, mountBackupDestinations, webhookSetupRequired, importState, setupConnections, serverChoiceKey, webhookAckForServer } = sections;
const trackers = createOnboardingTrackers({
  suggestedChoice,
  getStatus: () => cachedStatus,
  api,
  renderSetupPage,
  loadSetupStatus,
  setMessage,
  persistImportChoice: (provider, enabled) => {
    saveMigration({ imports: { ...migration().imports, [provider]: enabled } });
  },
});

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

function setupUnknownWatchDate() {
  if (pendingUnknownWatchDate !== null) return pendingUnknownWatchDate;
  const saved = cachedStatus?.options?.unknownWatchDate;
  return UNKNOWN_WATCH_DATE_CHOICES.some((option) => option.value === saved) ? saved : "hold";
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
  // A cancelled/interrupted pull must not clear a still-selected import intent.
  if (existing?.status === "cancelled") return migration().imports?.[key] ?? suggestedChoice(key, provider);
  return migration().imports?.[key] ?? (existing?.enabled === false ? false : suggestedChoice(key, provider));
}

function trackerImportPending(provider) {
  return trackers.isImportSelected(provider);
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
  if (pendingUnknownWatchDate !== null) {
    await api("/api/setup/step", { method: "POST", body: JSON.stringify({ unknownWatchDate: pendingUnknownWatchDate }) });
    if (cachedStatus?.options) cachedStatus.options.unknownWatchDate = pendingUnknownWatchDate;
    pendingUnknownWatchDate = null;
  }
  pendingWatchImportMode = null;
  pendingFastLocalPacing = null;
  pendingUpNextSync = null;
  pendingPlexHistoricalSync = null;
  document.dispatchEvent(new CustomEvent("plembfin:config-changed", { detail: { refreshSyncTuning: true } }));
}

// The options shape the imports and the first sync, and the Plex switch is part
// of the revision Continue approves: save them, then reload that revision.
async function applySetupOptions() {
  await saveSetupOptions();
  await loadSetupStatus();
}

// A step jump or Back keeps the options just picked instead of leaving them unsaved.
async function jumpToStep(stepId) {
  const picked = [pendingWatchImportMode, pendingFastLocalPacing, pendingUpNextSync, pendingPlexHistoricalSync, pendingUnknownWatchDate];
  if (picked.some((value) => value !== null)) {
    try { await applySetupOptions(); } catch (error) { showSetupError(error.message); return; }
  }
  setCurrentStep(stepId);
}

function trackerImportNeedsRestart(provider) {
  const info = cachedStatus?.onboarding?.backgroundImports?.trackers?.[provider];
  return info?.enabled !== false && info?.status === "failed";
}

function serverImportNeedsRestart(server) {
  if (!AUTO_IMPORT_SERVERS.includes(server.provider) || !server.tested) return false;
  if (server.provider === "silo") return siloImportNeedsStart(server);
  if (!serverImportPending(serverChoiceKey(server), server.provider)) return false;
  const info = importState(server.provider, server.connectionId);
  if (info?.enabled === false) return false;
  return !info || !["importing", "complete"].includes(info.status);
}

async function startPendingServerImports() {
  // Recoverable Failed rows (sync lock, stale plan) restart with the others.
  for (const tracker of (cachedStatus?.trackers || []).filter((entry) => entry.connected)) {
    if (!trackerImportNeedsRestart(tracker.provider)) continue;
    await api("/api/setup/import", {
      method: "POST",
      body: JSON.stringify({ target: tracker.provider, action: "start", reimport: true }),
    });
  }
  for (const server of setupConnections(cachedStatus)) {
    if (!serverImportNeedsRestart(server)) continue;
    if (server.provider === "silo") {
      await api("/api/setup/import", { method: "POST", body: JSON.stringify({ target: "silo", action: "start", connectionId: server.connectionId }) });
      continue;
    }
    const payload = { target: server.provider, action: "start" };
    if (server.connectionId && !server.isFallback && !String(server.connectionId).startsWith("legacy:")) {
      payload.connectionId = server.connectionId;
    }
    await api("/api/setup/import", { method: "POST", body: JSON.stringify(payload) });
  }
  await savePendingWatchlistChoice();
  await loadSetupStatus();
}

// Import & sync starts the selected server pulls as soon as it opens (and
// restarts one a server restart interrupted): Continue only moves on once
// every import is in.
function serverImportsWaiting() {
  const trackersWaiting = (cachedStatus?.trackers || []).some((entry) => entry.connected && trackerImportNeedsRestart(entry.provider));
  return trackersWaiting || setupConnections(cachedStatus).some((server) => serverImportNeedsRestart(server));
}

function startArrivedImports() {
  if (startingImports) return;
  if (!serverImportsWaiting()) return;
  startingImports = true;
  startPendingServerImports()
    .catch((error) => showSetupError(error.message))
    .finally(() => { startingImports = false; });
}

// The app's message line lives on the sign-in panel, which the wizard hides, so
// a blocked Continue shows its reason above the buttons.
let setupError = null;
function showSetupError(text) {
  setupError = { step: currentStep(), text };
  setMessage(text, "error");
  renderSetupPage();
}

function setCurrentStep(stepId) {
  setupError = null;
  if (!cachedStatus) ensurePreClaimStatus();
  // Legacy in-progress state may still store "claim"; treat it as Overview.
  if (stepId === "claim") stepId = "overview";
  if (!STEPS.some((step) => step.id === stepId)) return;
  if (isPreClaimSetup() && stepId !== "overview") return;
  cachedStatus.onboarding.currentStep = stepId;
  stepEpoch += 1;
  const epoch = stepEpoch;
  optimisticStep = isPreClaimSetup() ? null : stepId;
  renderSetupPage();
  if (isPreClaimSetup()) return;
  api("/api/setup/step", { method: "POST", body: JSON.stringify({ currentStep: stepId }) })
    .then(() => {
      if (epoch === stepEpoch && optimisticStep === stepId) optimisticStep = null;
      if (stepId === "imports" && currentStep() === stepId) return loadSetupStatus();
    })
    .catch((error) => {
      if (epoch === stepEpoch && optimisticStep === stepId) optimisticStep = null;
      setMessage(error.message, "error");
    });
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
  if (id === "webhooks") {
    return testedServers
      .filter((s) => webhookSetupRequired(s.provider))
      .every((s) => Boolean(webhookAckForServer(onboarding.acknowledgements.webhooks, s, testedServers)) || webhookPluginConfirmed(s.connectionId));
  }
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
  const logoSrc = document.documentElement.classList.contains("light-mode") ? "/plekt_header_logo_light.png?v=2.7.1.0.3" : "/plekt_header_logo_dark.png?v=2.7.1.0.3";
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
  root.innerHTML = `
    <div class="setup-brand">
      <img class="setup-brand-logo brand-logo" src="${logoSrc}" alt="Plekt" />
    </div>
    <section class="glass-panel p-section setup-shell">
      <div class="section-heading">
        <div><h2>${escapeHtml(STEP_TITLES[step] || "Setup")}</h2></div>
        <div class="setup-header-actions">
          <span>Step ${STEPS.findIndex((s) => s.id === step) + 1} of ${STEPS.length}</span>
          ${isPreClaim ? "" : `<button type="button" class="button-ghost" data-setup-action="exit">${step === "review" ? "Go to Settings" : "Exit to Settings"}</button>`}
        </div>
      </div>
      <div class="setup-progress" role="tablist" aria-label="Setup progress">
        ${STEPS.map((s) => {
          const locked = isPreClaim && s.id !== "overview";
          return `<button type="button" role="tab" class="segment-button setup-progress-step${s.id === step ? " active" : ""}${stepDone(s.id) ? " done" : ""}" data-setup-step="${s.id}" aria-selected="${s.id === step ? "true" : "false"}"${locked ? " disabled" : ""} title="${escapeAttribute(s.label)}">${escapeHtml(s.label)}</button>`;
        }).join("")}
      </div>
      <div class="setup-step-body">${renderStep(step, hasTestedServer)}</div>
      ${setupError?.step === step ? `<p class="message setup-error" data-tone="error" role="alert">${escapeHtml(setupError.text)}</p>` : ""}
      <div class="setup-actions">${setupActionsMarkup(step)}</div>
    </section>
    ${setupSwitchMarkup()}`;
  watchSetupSurfaces(root);
  root.querySelectorAll("[data-setup-service-details]").forEach((details) => {
    if (openServices.has(details.dataset.setupServiceDetails)) details.open = true;
  });
  if ((step === "webhooks" || step === "review") && !skipPluginLoadOnce) loadPluginUpdates({ refresh: true });
  skipPluginLoadOnce = false;
  if (step === "overview" && isPreClaim) mountClaimPanel();
  if (step === "imports") {
    mountOneTimeImports();
    if (Date.now() - transferFetchedAt > 5000) refreshSetupTransfer();
    startArrivedImports();
  }
  if (step === "seerr") mountConnections();
  if (step === "backup") {
    mountBackupDestinations();
    updateBackupContinueAction();
  }
  scheduleImportStatusRefresh(step);
  if (step === "backup" && !backupSetupData && !backupSetupLoading) loadBackupSetupData().catch(() => {});
}

function setupActionsMarkup(step) {
  const isPreClaim = isPreClaimSetup();
  const missingLibraries = step === "servers" ? serversMissingLibraries() : [];
  return `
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
            : step === "imports"
              ? importsActionsMarkup({ settled: importsSettled() })
            : missingLibraries.length
              ? `<span class="setup-continue-group"><span class="muted-copy setup-import-continue-note">${missingLibrariesNote(missingLibraries)}</span><button type="button" class="button-primary" data-setup-action="continue" disabled>Continue</button></span>`
            : SKIPPABLE_STEPS.has(step) && !stepDone(step)
              ? `<button type="button" class="button-ghost" data-setup-action="continue">Skip for now</button>`
              : `<button type="button" class="button-primary" data-setup-action="continue">Continue</button>`}`;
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

const IMPORT_STATUS_RETRY_MS = 5000;

function scheduleImportStatusRefresh(step, { retry = false } = {}) {
  if (step !== "imports" || state.activeView !== "setup" || importStatusPollTimer) return;
  const serverImports = Object.values(cachedStatus?.onboarding?.backgroundImports?.servers || {});
  const trackerImports = Object.values(cachedStatus?.onboarding?.backgroundImports?.trackers || {});
  const oneTimeImports=Object.values(cachedStatus?.onboarding?.backgroundImports?.oneTime||{});
  const importing = [...serverImports, ...trackerImports, ...oneTimeImports].some((entry) => entry?.enabled !== false && entry?.status === "importing");
  if (!importing) return;
  importStatusPollTimer = setTimeout(() => {
    importStatusPollTimer = null;
    if (state.activeView !== "setup" || currentStep() !== "imports") return;
    loadSetupStatus()
      // Only a successful load re-renders and re-arms this poll. Keep trying
      // while the server is down (a restart), or the rows freeze on Importing.
      .catch(() => scheduleImportStatusRefresh(currentStep(), { retry: true }));
  }, retry ? IMPORT_STATUS_RETRY_MS : 1500);
}

function refreshSetupTransfer() {
  transferFetchedAt = Date.now();
  return loadInitialSyncSummary()
    .catch(() => null)
    .then(() => {
      if (state.activeView === "setup" && currentStep() === "imports") renderSetupPage();
    });
}

function renderStep(step, hasTestedServer) {
  if (step === "overview") return renderOverview();
  if (step === "servers") return renderServers();
  if (step === "metadata") return renderMetadata();
  if (step === "webhooks") return renderWebhooks();
  if (step === "seerr") return renderConnections();
  if (step === "trackers") return trackers.render(setupGoal(cachedStatus));
  if (step === "imports") {
    return renderImports() + (armedTransfer() ? "" : destinationReview(cachedStatus));
  }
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

// Import / Import again on a tracker row that never started or was interrupted.
// Continue waits for it; nothing is sent out until Continue.
async function importTrackerAgain(target, button) {
  button.disabled = true;
  button.textContent = "Starting...";
  try {
    await api("/api/setup/import", { method: "POST", body: JSON.stringify({ target, action: "start", reimport: true }) });
  } catch (error) {
    showSetupError(error.message);
  }
  await loadSetupStatus();
}

async function toggleImport(target, enabled, connectionId = "") {
  try {
    // reimport lets a failed tracker row retry after setup is finished.
    const payload = { target, action: enabled ? "start" : "cancel", ...(enabled ? { reimport: true } : {}) };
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
  if (event.target.matches("[data-destination-target]")) {
    // Checked means include. Persist unticked destinations as excluded for the planner.
    const excluded = Array.from(
      elements.setupPageRoot.querySelectorAll("[data-destination-target]:not(:checked)"),
      (el) => el.dataset.destinationTarget,
    );
    saveMigration({ excluded });
    // The page is not drawn again here, so the card stays open; only its count changes.
    const total = elements.setupPageRoot.querySelectorAll("[data-destination-target]").length;
    const count = elements.setupPageRoot.querySelector("[data-destination-count]");
    if (count) count.textContent = destinationCountHint(total - excluded.length, total);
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
  if (event.target.matches("[data-setup-unknown-watch-date]")) {
    pendingUnknownWatchDate = event.target.value;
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
    const payload = { target: skipOneTime.dataset.setupOneTimeSkip, action: "cancel" };
    const siloConnectionId = skipOneTime.closest("[data-setup-silo-import-connection]")?.dataset.setupSiloImportConnection
      || skipOneTime.dataset.setupSiloConnection
      || "";
    if (payload.target === "silo" && siloConnectionId) payload.connectionId = siloConnectionId;
    try {await api('/api/setup/import',{method:'POST',body:JSON.stringify(payload)});await loadSetupStatus();}
    catch(error) {setMessage(error.message,'error');}
    return;
  }
  const stepButton = event.target.closest("[data-setup-step]");
  if (stepButton) {
    await jumpToStep(stepButton.dataset.setupStep);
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
  if (await handleSiloSetupClick(event, {
    api, loadSetupStatus, showSetupError, setMessage, setupConnections, cachedStatus, state,
    findConnection, formatServerLabel, monitoredLibraryNames, loadRouteModule,
  })) return;
  const manualWatchReviewButton = event.target.closest("[data-setup-manual-watch-review]");
  if (manualWatchReviewButton) {
    event.preventDefault();
    const connectionId = String(manualWatchReviewButton.dataset.setupManualWatchReview || "").trim();
    const provider = String(manualWatchReviewButton.dataset.setupManualWatchProvider || "").trim().toLowerCase();
    const servers = setupConnections(cachedStatus);
    const server = servers.find((item) => item.connectionId === connectionId)
      || servers.find((item) => item.provider === provider);
    try {
      const mod = await loadRouteModule("setup-manual-watch-review");
      mod.openSetupManualWatchReviewModal({
        connectionId,
        provider,
        connectionLabel: server
          ? (formatServerLabel(state.savedConfig, server, { peerTargets: servers.filter((item) => item.provider === server.provider) }) || server.serverName || provider)
          : provider,
        onChanged: () => loadSetupStatus().catch(() => {}),
        onQueueEmpty: async () => {
          if (!connectionId) return;
          try {
            await api("/api/setup/step", {
              method: "POST",
              body: JSON.stringify({ manualWatchReviewDeferred: { connectionId, deferred: true } }),
            });
            await loadSetupStatus();
          } catch {
            // Keep the modal open; Review later on the row still unlocks Continue.
          }
        },
      });
    } catch (error) {
      showSetupError(error?.message || "Could not open Manual Watch review.");
    }
    return;
  }
  const manualWatchDeferButton = event.target.closest("[data-setup-manual-watch-defer]");
  if (manualWatchDeferButton) {
    event.preventDefault();
    const connectionId = String(manualWatchDeferButton.dataset.setupManualWatchDefer || "").trim();
    if (!connectionId) return;
    manualWatchDeferButton.disabled = true;
    try {
      await api("/api/setup/step", {
        method: "POST",
        body: JSON.stringify({ manualWatchReviewDeferred: { connectionId, deferred: true } }),
      });
      await loadSetupStatus();
    } catch (error) {
      showSetupError(error.message);
      manualWatchDeferButton.disabled = false;
    }
    return;
  }
  const againButton = event.target.closest("[data-setup-import-again]");
  if (againButton) {
    event.preventDefault();
    const provider = againButton.closest("[data-setup-server]")?.dataset.setupServer;
    if (provider && !againButton.disabled) importTrackerAgain(provider, againButton);
    return;
  }
  const retryButton = event.target.closest("[data-setup-import-retry], [data-setup-skip-source]");
  if (retryButton) {
    event.preventDefault();
    const card = retryButton.closest("[data-setup-server]");
    const provider = card?.dataset.setupServer;
    const connectionId = card?.dataset.setupConnectionId || "";
    const skip = retryButton.hasAttribute("data-setup-skip-source");
    if (provider && skip) {
      // Skip import clears the choice too, so arriving here never restarts it.
      const server = setupConnections(cachedStatus).find((entry) => entry.provider === provider && (!connectionId || entry.connectionId === connectionId));
      const key = MEDIA_SERVERS.includes(provider) && server ? serverChoiceKey(server) : provider;
      saveMigration({ imports: { ...migration().imports, [key]: false } });
      if (!MEDIA_SERVERS.includes(provider)) trackers.setImportChoice(provider, false);
    }
    if (provider) toggleImport(provider, !skip, connectionId);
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
    setupError = null;
    const step = currentStep();
    // Destination-migration saves only matter on Import & sync. Awaiting them
    // on later steps left Continue stuck when a prior destination save hung or
    // failed after the first push had already started.
    if (step === "imports") {
      try { await savingMigration; } catch (error) { showSetupError(error.message); return; }
      // Imports only: Continue waits until every chosen import is in Plekt.
      if (startingImports || !importsSettled()) return;
      // A slow status round-trip must not let a second press skip a step.
      const continueBtn = event.target.closest("[data-setup-action='continue']");
      if (continueBtn) continueBtn.disabled = true;
      try {
        startingImports = true;
        if (serverImportsWaiting()) await startPendingServerImports();
        else await savePendingWatchlistChoice();
        if (!importsSettled()) return;
        // Not armed yet (or interrupted): arm the first transfer. It runs in
        // the background and is followed in Sync Activity; setup moves on.
        if (!armedTransfer()) {
          const review = cachedStatus.migrationReview;
          const excluded = migration().excluded || [];
          const blocked = review?.targets.find(t => t.reason && !excluded.includes(t.key));
          if (blocked) { showSetupError(blocked.label + ": " + blocked.reason + " Fix or exclude this destination."); return; }
          await api("/api/setup/step", { method: "POST", body: JSON.stringify({ startInitialSync: true, revision: review?.revision, excluded }) });
          transferFetchedAt = Date.now();
          loadInitialSyncSummary().catch(() => null);
        }
      } catch (error) {
        // A changed connection needs a fresh list before Continue can succeed.
        await loadSetupStatus().catch(() => {});
        showSetupError(error.message);
        return;
      } finally { startingImports = false; }
    }
    if (step === "servers") {
      if (serversMissingLibraries().length) return;
    }
    if (step === "trackers") {
      const continueBtn = event.target.closest("[data-setup-action='continue']");
      if (continueBtn) {
        continueBtn.disabled = true;
        continueBtn.textContent = "Starting…";
      }
      // Do not await import POSTs. Even with a deferred server job, awaiting
      // loadRuntimeState + the round-trip freezes Continue for seconds.
      void trackers.startImports().catch((error) => {
        showSetupError(error.message);
      });
    }
    if (step === "backup") {
      try {
        const saved = await saveBackupSetup();
        if (!saved) return;
      } catch (error) {
        showSetupError(error.message);
        return;
      }
    }
    if (step === "options") {
      const continueBtn = event.target.closest("[data-setup-action='continue']");
      if (continueBtn) {
        continueBtn.disabled = true;
        continueBtn.textContent = "Saving…";
      }
      try {
        await applySetupOptions();
      } catch (error) {
        showSetupError(error.message);
        return;
      }
    }
    if (step === "metadata") {
      try {
        await saveSeasonSourceChoice();
      } catch (error) {
        showSetupError(error.message);
        return;
      }
    }
    setCurrentStep(stepNeighbor(1));
  } else if (action === "back") {
    await jumpToStep(stepNeighbor(-1));
  } else if (action === "exit") {
    if (currentStep() === "review") {
      finishSetup("/settings");
      return;
    }
    restoreView = null;
    homeRestoreSections();
    homeOneTimeImports();
    navigateTo("/settings");
  } else if (action === "trackers-skip") {
    api("/api/setup/step", { method: "POST", body: JSON.stringify({ trackersSkipped: true }) })
      .then(() => { setCurrentStep(stepNeighbor(1)); })
      .catch((error) => setMessage(error.message, "error"));
  } else if (action === "complete") {
    finishSetup("/");
  }
}

async function finishSetup(destination) {
  try {
    await api("/api/setup/complete", { method: "POST" });
  } catch (error) {
    showSetupError(error.message);
    return;
  }
  restoreView = null;
  homeRestoreSections();
  homeOneTimeImports();
  // Hide "Finish Setup" at once; the reload below confirms it from the server.
  if (cachedStatus) {
    cachedStatus.onboarding.runState = "completed";
    renderSidebarOnboardingCta();
  }
  navigateTo(destination);
  loadSetupStatus().catch(() => {});
}
