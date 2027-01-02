import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state, elements } from "./state.js?v=2.8.0.0.13";
import {
  startInitialSyncUi,
  stopInitialSyncUi,
  loadInitialSyncSummary,
  INITIAL_SYNC_RESULTS_PATH,
} from "./initial-sync.js?v=2.8.0.0.13";
import { renderLibrarySelectionBanner, resetLibraryMonitoringCache } from "./library-monitoring.js?v=2.8.0.0.13";
import { loadCompanionReviewSummary, setCompanionReviewCount } from "./companion-review-nav.js?v=2.8.0.0.13";
import { startPluginUpdateNotice, stopPluginUpdateNotice } from "./plugin-update-notice.js?v=2.8.0.0.13";
import { startImportCard, stopImportCard } from "./dashboard-import-card.js?v=2.8.0.0.13";
import { startDateBurstCard, stopDateBurstCard } from "./dashboard-date-burst-card.js?v=2.8.0.0.13";
import { loadFullSyncRuns, resetFullSyncIndicator } from "./full-sync-indicator.js?v=2.8.0.0.13";

const REVIEW_POLL_MS = 30000;

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("plembfin:config-changed", () => {
    renderLibrarySelectionBanner(state.savedConfig);
  });
  document.addEventListener("plekt:initial-sync-updated", () => {
    renderSyncActivityStatus();
  });
}

let reviewPollTimer = null;
let reviewSummaryPromise = null;
let reviewSummaryRequestSerial = 0;
let attentionSummaryPromise = null;
let attentionSummaryRequestSerial = 0;

function authHeaders() {
  return buildAuthHeaders(state.token);
}

function currentSyncProgress() {
  return state.syncProgress || state.syncActivityProgress || {};
}

function syncIsActive(progress = currentSyncProgress()) {
  const total = Number(progress.total) || 0;
  const completed = Number(progress.completed) || 0;
  return Boolean(progress.active) || (total > 0 && completed < total);
}

function syncStatusText(progress = currentSyncProgress()) {
  if (syncIsActive(progress)) return `Sync - ${progress.label || "Working"}`;
  if (state.initialSyncHolding) return "Sync - Hold";
  if (Number(state.syncAttentionCount) > 0) return "Sync - Attention";
  return "Sync - Idle";
}

function renderSidebarSyncAttention() {
  const container = elements.sidebarSyncAttention;
  const button = elements.sidebarSyncAttentionButton;
  if (!container || !button) return;
  const items = Array.isArray(state.clientAttention) ? state.clientAttention : [];
  const count = items.length;
  const tone = items.some((item) => ["error", "critical", "blocking", "red", "failed", "attention"].includes(String(item?.severity || item?.tone || "").toLowerCase()))
    ? "error"
    : "warning";
  const visible = count > 0;
  container.classList.toggle("hidden", !visible);
  if (!visible) {
    container.removeAttribute("data-attention-tone");
    button.removeAttribute("data-attention-tone");
    return;
  }
  const detail = tone === "error"
    ? `${count} issue${count === 1 ? "" : "s"}`
    : `${count} warning${count === 1 ? "" : "s"}`;
  container.dataset.attentionTone = tone;
  button.dataset.attentionTone = tone;
  if (elements.sidebarSyncAttentionTitle) elements.sidebarSyncAttentionTitle.textContent = "Attention";
  if (elements.sidebarSyncAttentionText) elements.sidebarSyncAttentionText.textContent = detail;
  button.title = "Open Sync Activity to review this issue";
  button.setAttribute("aria-label", `Attention: ${detail}. Open Sync Activity for details.`);
}

// This is the small, always-available part of the sync activity renderer. The
// full page module replaces these bindings when /sync-activity is opened.
export function renderSyncActivityStatus() {
  const progress = currentSyncProgress();
  const text = syncStatusText(progress);
  const hasAttention = Number(state.syncAttentionCount) > 0 || Boolean(state.syncAttentionError);
  const holding = !syncIsActive(progress) && Boolean(state.initialSyncHolding);
  const stateName = syncIsActive(progress) ? "active" : holding ? "hold" : hasAttention ? "attention" : "idle";
  const attentionTone = holding
    ? "warning"
    : state.syncAttentionSeverity === "warning" && !state.syncAttentionError ? "warning" : hasAttention ? "error" : "clear";

  if (elements.syncProgressIndicator && elements.syncProgressText) {
    elements.syncProgressText.textContent = text;
    elements.syncProgressIndicator.dataset.syncState = stateName;
    elements.syncProgressIndicator.dataset.attentionTone = attentionTone;
    if (holding) {
      elements.syncProgressIndicator.dataset.settingsPath = INITIAL_SYNC_RESULTS_PATH;
      elements.syncProgressIndicator.title = "Open Initial sync — scheduled sync waits until the first transfer finishes";
    } else {
      delete elements.syncProgressIndicator.dataset.settingsPath;
      elements.syncProgressIndicator.title = hasAttention
        ? "Open sync activity - attention needed"
        : "Open sync activity";
    }
  }
  if (elements.syncActivityStatus && elements.syncActivityStatusText) {
    elements.syncActivityStatusText.textContent = holding ? "On hold until Initial sync finishes" : text;
    elements.syncActivityStatus.dataset.syncState = stateName;
    elements.syncActivityStatus.dataset.attentionTone = attentionTone;
  }
  if (elements.startupScanNotice) {
    elements.startupScanNotice.classList.toggle("hidden", !progress.startupScanActive);
  }
  renderSidebarSyncAttention();
}

export function normalizeSyncProgress({
  total = 0,
  completed = 0,
  active = false,
  label = "",
  currentItemLabel = "",
  operationTitle = "",
  operationDetail = "",
  targetPath = "",
  targetLabel = "",
  startupScanActive = false,
} = {}) {
  const normalizedTotal = Math.max(Number(total) || 0, 0);
  const normalizedCompleted = Math.max(Number(completed) || 0, 0);
  return {
    total: normalizedTotal,
    completed: normalizedCompleted,
    active: Boolean(active) || (normalizedTotal > 0 && normalizedCompleted < normalizedTotal),
    label: String(label || ""),
    currentItemLabel: String(currentItemLabel || ""),
    operationTitle: String(operationTitle || ""),
    operationDetail: String(operationDetail || ""),
    targetPath: String(targetPath || ""),
    targetLabel: String(targetLabel || ""),
    startupScanActive: Boolean(startupScanActive),
  };
}

export function currentSyncDisplayState(progress = {}) {
  const total = Math.max(Number(progress.total) || 0, 0);
  const completed = Math.min(Math.max(Number(progress.completed) || 0, 0), total || Number.MAX_SAFE_INTEGER);
  const active = Boolean(progress.active) || (total > 0 && completed < total);
  const determinate = total > 0;
  const percent = determinate ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const currentItemLabel = String(progress.currentItemLabel || "").trim();
  const operationTitle = String(progress.operationTitle || "").trim();
  const operationDetail = String(progress.operationDetail || "").trim();
  const countLabel = determinate ? `${completed} of ${total} items` : "";
  const headingBase = operationTitle
    ? (currentItemLabel ? `${operationTitle} - ${currentItemLabel}` : operationTitle)
    : (currentItemLabel ? `${countLabel || "Syncing"} - ${currentItemLabel}` : String(progress.label || "Working"));
  const label = active ? headingBase : "No sync running";
  const meta = active
    ? (operationDetail || (currentItemLabel ? "Sending this item to connected media apps." : determinate ? `${completed} of ${total} items` : "Working through the current sync"))
    : (determinate && completed >= total ? `${completed} of ${total} items complete` : "Waiting for a sync to start.");
  return { total, completed, active, determinate, percent, label, meta };
}

export function applyCurrentSyncTargetLink(active, progress = {}) {
  const link = elements.syncActivityTargetLink || (typeof document !== "undefined" ? document.querySelector("#syncActivityTargetLink") : null);
  if (!link) return;
  const targetPath = active ? String(progress.targetPath || "").trim() : "";
  link.classList.toggle("hidden", !targetPath);
  link.dataset.settingsPath = targetPath;
  link.textContent = String(progress.targetLabel || "").trim() || "View on Media Servers";
}

export function setSyncActivityProgress(input = {}) {
  const progress = normalizeSyncProgress(input);
  state.syncProgress = progress;
  state.syncActivityProgress = progress;
  renderSyncActivityStatus();
}

export function setSyncAttentionSummary({ count = 0, status = "", severity = "" } = {}) {
  const normalizedCount = Math.max(Number(count) || 0, 0);
  state.syncAttentionCount = normalizedCount;
  state.syncAttentionStatus = normalizedCount > 0 || String(status || "").toLowerCase() === "attention" ? "attention" : "clear";
  state.syncAttentionSeverity = normalizedCount > 0
    ? (String(severity || status).toLowerCase() === "warning" ? "warning" : "error")
    : "clear";
  if (normalizedCount === 0) {
    state.syncAttention = [];
    if (String(status || "").toLowerCase() !== "attention") state.syncAttentionError = "";
  }
  renderSyncActivityStatus();
}

function reviewCountFromBody(body) {
  return Math.max(Number(body?.count) || 0, 0);
}

export function renderManualWatchReviewSummary() {
  const button = document.querySelector("#manualWatchReviewButton");
  const count = document.querySelector("#manualWatchReviewCount");
  const pending = Math.max(Number(state.manualWatchReviewCount) || 0, 0);
  const mismatchCount = Math.max(Number(state.manualWatchSourceMismatchCount) || 0, 0);
  const label = `${pending} item${pending === 1 ? "" : "s"} waiting`;
  if (count) {
    count.textContent = pending > 99 ? "99+" : String(pending);
    count.setAttribute("aria-label", label);
  }
  if (button) {
    button.classList.toggle("hidden", !state.token || pending <= 0);
    const title = mismatchCount > 0 ? "Fix Match Issue" : "Manual Watch review";
    const labelElement = button.querySelector(".manual-watch-review-nav-label");
    if (labelElement) labelElement.textContent = title;
    button.title = title;
    button.setAttribute("aria-label", pending > 0 ? `${title} - ${label}` : title);
  }
}

export async function loadManualWatchReviewSummary() {
  if (!state.token) {
    state.manualWatchReviewCount = 0;
    state.manualWatchSourceMismatchCount = 0;
    renderManualWatchReviewSummary();
    return 0;
  }
  if (reviewSummaryPromise) return reviewSummaryPromise;
  const requestSerial = ++reviewSummaryRequestSerial;
  reviewSummaryPromise = fetch("/api/manual-watch-review?summary=1", {
    cache: "no-store",
    headers: authHeaders(),
  })
    .then(async (response) => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || `Manual Watch review failed with ${response.status}`);
      if (requestSerial === reviewSummaryRequestSerial) {
        state.manualWatchReviewCount = reviewCountFromBody(body);
        state.manualWatchSourceMismatchCount = Math.max(Number(body?.sourceMismatchCount) || 0, 0);
        renderManualWatchReviewSummary();
      }
      return state.manualWatchReviewCount;
    })
    .finally(() => {
      reviewSummaryPromise = null;
    });
  return reviewSummaryPromise;
}

export async function loadSyncAttentionSummary() {
  if (!state.token) {
    setSyncAttentionSummary({ count: 0, status: "clear" });
    return [];
  }
  if (attentionSummaryPromise) return attentionSummaryPromise;
  const requestSerial = ++attentionSummaryRequestSerial;
  attentionSummaryPromise = fetch("/api/sync-attention", { headers: authHeaders(), cache: "no-store" })
    .then(async (response) => {
      const body = await response.json().catch(() => ({}));
      // GET /api/sync-attention answers { attention, count, status } with no `ok` field.
      if (!response.ok || body.ok === false) throw new Error(body.error || `Sync attention failed with ${response.status}`);
      if (requestSerial === attentionSummaryRequestSerial) {
        state.syncAttention = Array.isArray(body.attention) ? body.attention : [];
        setSyncAttentionSummary({
          count: Math.max(Number(body.count) || state.syncAttention.length, 0),
          status: body.count ? "attention" : "clear",
          severity: state.syncAttention.some((item) => ["error", "critical", "blocking", "red", "failed", "attention"].includes(String(item?.severity || item?.tone || "").toLowerCase())) ? "error" : "warning",
        });
        state.syncAttentionLoaded = true;
      }
      return state.syncAttention;
    })
    .finally(() => {
      attentionSummaryPromise = null;
    });
  return attentionSummaryPromise;
}

export function startStatusSummaryPolling() {
  renderLibrarySelectionBanner(state.savedConfig);
  if (reviewPollTimer) return;
  startPluginUpdateNotice();
  loadCompanionReviewSummary().catch(() => null);
  startInitialSyncUi().catch(() => null);
  startImportCard();
  startDateBurstCard().catch(() => null);
  loadFullSyncRuns().catch(() => null);
  reviewPollTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden" || !state.token) return;
    loadManualWatchReviewSummary().catch(() => null);
    loadInitialSyncSummary().catch(() => null);
    loadCompanionReviewSummary().catch(() => null);
    loadFullSyncRuns().catch(() => null);
  }, REVIEW_POLL_MS);
}

export function stopStatusSummaryPolling() {
  if (reviewPollTimer) window.clearInterval(reviewPollTimer);
  reviewPollTimer = null;
  stopInitialSyncUi();
  stopImportCard();
  stopDateBurstCard();
  stopPluginUpdateNotice();
  setCompanionReviewCount(0);
  resetFullSyncIndicator();
  resetLibraryMonitoringCache();
  renderLibrarySelectionBanner({});
}
