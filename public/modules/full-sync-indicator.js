import { buildAuthHeaders } from "./auth.js?v=2.5.0.1.5";
import { state } from "./state.js?v=2.5.0.1.5";
import { effectiveRun, fullSyncIndicatorState, isStageRunning } from "./full-sync-model.js?v=2.5.0.1.5";
import { createRunPoller } from "./full-sync-poller.js?v=2.5.0.1.5";

// Left-menu "Full Sync" resume indicator and the shared Full Sync run poll. The run list is
// read on the existing 30 s status cadence (status-indicators.js); the Settings wizard
// (full-sync-wizard.js) listens here and polls faster only while a stage job is running.
export const FULL_SYNC_PATH = "/settings/sync#sync-tools-full-sync";
export const FULL_SYNC_STAGE_LABELS = Object.freeze({
  scope: "Scope", scan: "Scan", pull_in: "Pull in", review: "Review", push_out: "Push out", trackers: "Trackers", summary: "Summary",
  completed: "Completed", cancelled: "Cancelled", discarded: "Discarded",
});

const listeners = new Set();
let inflight = null;
let loadSeq = 0;
let disabled = false;

// The wizard API is admin-only; other sessions never poll it.
function canUseWizard() {
  const root = document.documentElement.classList;
  return Boolean(state.token) && root.contains("admin-session") && !disabled;
}

// What is actually waiting (full-sync-model.js): approval only when a stage has items to approve.
export function fullSyncStatusText(run) {
  return fullSyncIndicatorState(run)?.text || "";
}

export function renderFullSyncIndicator(run = state.fullSyncRuns?.active || null) {
  const button = document.getElementById("fullSyncIndicator");
  const text = document.getElementById("fullSyncIndicatorText");
  if (!button || !text) return;
  button.classList.toggle("hidden", !run);
  if (!run) return;
  const indicator = fullSyncIndicatorState(run);
  text.textContent = checking ? `${indicator.text} (Checking...)` : indicator.text;
  // Same states as the Sync indicator below it: running pulses, waiting on you is amber, failed is red.
  button.dataset.syncState = indicator.active ? "active" : indicator.attention ? "attention" : "idle";
  if (indicator.error) button.dataset.attentionTone = "error"; else delete button.dataset.attentionTone;
  button.title = "Open the Full Sync wizard to resume this run";
}

export function onFullSyncRuns(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Fast poll for an open run, owned here so the menu indicator and the wizard share one loop. It keeps
// running while the tab is hidden, refreshes on visibility/focus/online, and backs off after failures.
let extraHold = () => false;
let checking = false;
const poller = createRunPoller({
  refresh: () => loadFullSyncRuns(),
  isActive: () => {
    const run = state.fullSyncRuns?.active ? effectiveRun(state.fullSyncRuns.active) : null;
    return canUseWizard() && Boolean(run) && (isStageRunning(run) || extraHold());
  },
  onStatus: (value) => { checking = value; renderFullSyncIndicator(); setFullSyncChecking(value); },
});
const checkingListeners = new Set();
function setFullSyncChecking(value) { for (const listener of checkingListeners) { try { listener(value); } catch { /* ignore */ } } }
export const isFullSyncChecking = () => checking;
export function onFullSyncChecking(listener) { checkingListeners.add(listener); return () => checkingListeners.delete(listener); }
// The wizard keeps the loop alive for extra reasons (open decisions, a decision just sent).
export function setFullSyncPollHold(fn) { extraHold = typeof fn === "function" ? fn : () => false; poller.sync(); }
export function startFullSyncPolling() { poller.start(); poller.sync(); }

export function publishFullSyncRuns(body) {
  state.fullSyncRuns = body || null;
  renderFullSyncIndicator(body?.active || null);
  poller.start();
  poller.sync();
  for (const listener of listeners) {
    try { listener(state.fullSyncRuns); } catch (error) { console.error("Full Sync listener failed", error); }
  }
}

export async function loadFullSyncRuns({ force = false, fetchImpl = globalThis.fetch } = {}) {
  if (!canUseWizard()) { renderFullSyncIndicator(null); return null; }
  if (inflight) {
    if (!force) return inflight;
    try { await inflight; } catch { /* ignore stale poll error before forced fetch */ }
    if (inflight) return loadFullSyncRuns({ force, fetchImpl });
  }
  const seq = ++loadSeq;
  const current = fetchImpl("/api/sync-wizard/runs", { headers: buildAuthHeaders(state.token), cache: "no-store" })
    .then(async (response) => {
      if (response.status === 401 || response.status === 403) {
        if (seq === loadSeq) { disabled = true; publishFullSyncRuns(null); }
        return null;
      }
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.ok === false) throw new Error(body.error || `Full Sync status failed with ${response.status}`);
      if (seq === loadSeq) publishFullSyncRuns(body);
      return body;
    })
    .finally(() => { if (inflight === current) inflight = null; });
  inflight = current;
  return current;
}

export function resetFullSyncIndicator() {
  disabled = false;
  state.fullSyncRuns = null;
  renderFullSyncIndicator(null);
}
