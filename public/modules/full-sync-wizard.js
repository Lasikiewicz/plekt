// Full Sync wizard in Settings > Sync tools (route module, initializes itself on import).
// Talks only to /api/sync-wizard/runs and the existing Plekt backup action. Markup lives in
// full-sync-wizard-render.js; the run list poll and left-menu indicator in full-sync-indicator.js.
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { listConfiguredConnections, formatServerLabel, providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.13";
import { monitoringStateForTarget } from "./library-monitoring.js?v=2.8.0.0.13";
import { openConfirmDialog, setQuietStatus } from "./utils.js?v=2.8.0.0.13";
import { switchEpisodeOrder } from "./full-sync-episode-order.js?v=2.8.0.0.13";
import { isFullSyncChecking, loadFullSyncRuns, onFullSyncChecking, onFullSyncRuns, setFullSyncPollHold } from "./full-sync-indicator.js?v=2.8.0.0.13";
import { buildScopeDraft, cancelledRunToDiscard, effectiveRun, isStageRunning, latestRunScope, pushDecisionBody, scopePayloadFrom, setScopeServerChecked, shouldKeepStagePolling } from "./full-sync-model.js?v=2.8.0.0.13";
import {
  APPROVAL_STAGES, PAGE_SIZE, fixMatchDialogHtml, fixMatchResultsHtml, messageHtml, previewPanelHtml, pullInReviewPanelHtml, resumeBannerHtml, reviewDecisionCopy, reviewStagePanelHtml, scanPanelHtml, scopeFormHtml, selectedReviewIds, stepIndicatorHtml, summaryPanelHtml,
} from "./full-sync-wizard-render.js?v=2.8.0.0.13";
import { pushWritesHtml, reviewSummaryHtml } from "./full-sync-review-view.js?v=2.8.0.0.13";
import { summaryIssuesHtml } from "./full-sync-issues-view.js?v=2.8.0.0.13";
import { pushProgressHtml } from "./full-sync-push-view.js?v=2.8.0.0.13";

const WATCHED_PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const ui = {
  runs: null, detail: null, message: null, busy: false, backup: null, review: null, decidedAt: 0, showScope: false, reviewSummary: false, issues: null, retryStart: false, // issues: the Summary issues reply; retryStart: start Push out once the retry is planned
   // reviewSummary: the read-only Review summary is open (Back returns to the decisions)
  scope: null, lists: {}, filters: { status: "", connectionId: "", open: false }, selected: new Set(), listsFor: "",
  // Review items picked for one decision, as "connectionId|reviewId" keys.
  reviewSelected: new Set(),
  orderChoices: new Map(), // TVDB show id -> "switch" | "keep" (absent means keep)
  leftItems: new Set(), // review ids answered "Leave it" in this view (nothing is sent; they stay pending)
  unresolvedView: null, // { stage, group, reason }: the open read-only unresolved list
  titleView: null, // { stage }: the open couldn't-match list (one row per title)
  wrongIdsOpen: "", // stage name whose Wrong ID on a server disclosure is open
  openShows: new Set(), // "connectionId|showKey" disclosures expanded in Decide N items
  openShowsFor: "",
  queuedJob: null, // { id, at }: keeps polling briefly right after a 202 stage job starts
  lastStage: "",
  lastStageStatus: "",
  forceLoad: false, // a user action reloads lists even when the window is hidden
};
let panel = null;

class WizardRequestError extends Error {
  constructor(message, code = "") { super(message); this.code = code; }
}

async function api(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method, cache: "no-store", headers: buildAuthHeaders(state.token), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new WizardRequestError(data.error || `Request failed with ${response.status}`, data.code || "");
  return data;
}
const runPath = (run, suffix = "") => `/api/sync-wizard/runs/${encodeURIComponent(run.id)}${suffix}`;

// ---- connections and labels ----
function wizardConnections() {
  return listConfiguredConnections(state.savedConfig).filter((conn) => conn.forceSyncEnabled !== false && WATCHED_PROVIDERS.has(conn.provider));
}

// Icon, app name, server name and address for a decision list header; null for trackers and unknown ids.
function serverIdentity(connectionId) {
  const conn = wizardConnections().find((entry) => entry.connectionId === connectionId);
  if (!conn) return null;
  return {
    icon: `/icons/${conn.provider}.svg?v=2.8.0.0.13`,
    app: providerDisplayName(conn.provider),
    server: conn.serverName || serverLabel(connectionId),
    address: conn.baseUrl || "",
  };
}

function serverLabel(connectionId) {
  const connections = wizardConnections();
  const conn = connections.find((entry) => entry.connectionId === connectionId);
  if (conn) return formatServerLabel(state.savedConfig, conn, { peerTargets: connections }) || conn.serverName || connectionId;
  const run = displayedRun();
  const tracker = (run?.previews || []).flatMap((preview) => preview.summary?.trackers || []).find((entry) => entry.connectionId === connectionId);
  if (tracker) return tracker.label || tracker.provider;
  // "plekt": actions that change only Plekt (an identity merge).
  return { trakt: "Trakt", simkl: "Simkl", plekt: "Plekt" }[connectionId] || connectionId || "Unknown server";
}

function monitoredLibraries(connectionId) {
  const monitoring = monitoringStateForTarget(connectionId, state.savedConfig);
  if (monitoring.serverMismatch) return [];
  const named = (monitoring.selectedLibraries || []).map((lib) => ({ id: String(lib.id), name: lib.name || String(lib.id), type: lib.type || lib.collectionType || "" }));
  if (named.length) return named;
  return (monitoring.selectedIds || []).map((id) => ({ id: String(id), name: String(id), type: "" }));
}

function libraryLabel(connectionId, libraryId) {
  return monitoredLibraries(connectionId).find((lib) => lib.id === String(libraryId))?.name || `Library ${libraryId}`;
}

const scopeConnections = () => wizardConnections().map((conn) => ({
  connectionId: conn.connectionId, legacy: String(conn.connectionId).startsWith("legacy:"), libraryIds: monitoredLibraries(conn.connectionId).map((lib) => lib.id),
}));

// The scope draft survives re-renders (the 30 s status poll re-renders the panel). A new run starts
// from the latest run's scope; only the very first run starts with everything ticked.
function scopeDraft() {
  if (!ui.scope) ui.scope = { ...buildScopeDraft(scopeConnections(), latestRunScope(ui.runs?.runs)), fromRuns: Boolean(ui.runs) };
  return ui.scope;
}

function scopeServers() {
  const draft = scopeDraft();
  return wizardConnections().map((conn) => {
    const entry = draft.servers[conn.connectionId] || (draft.servers[conn.connectionId] = { checked: false, libraries: new Set() });
    const legacy = String(conn.connectionId).startsWith("legacy:");
    const libraries = monitoredLibraries(conn.connectionId);
    const checked = entry.checked && libraries.length > 0;
    return {
      connectionId: conn.connectionId, label: serverLabel(conn.connectionId), provider: conn.provider, checked,
      disabled: legacy, disabledReason: legacy ? "Re-save this server under Settings > Media servers to give it a connection id before it can be used." : "",
      // An unticked server's libraries are shown unticked and disabled; its choice returns when it is ticked again.
      libraries: libraries.map((lib) => ({ ...lib, checked: checked && entry.libraries.has(lib.id), disabled: !checked })),
    };
  });
}

const scopePayload = () => scopePayloadFrom(scopeDraft(), scopeConnections());

// ---- run selection ----
function displayedRun() {
  const runs = ui.runs;
  if (runs?.active) return effectiveRun(runs.active);
  if (ui.showScope) return null;
  if (ui.detail && ["completed", "cancelled"].includes(ui.detail.stage)) return ui.detail;
  return null;
}

function stagePreviews(run, stage) {
  return (run?.previews || []).filter((preview) => preview.stage === stage);
}

function previewState(run, stage) {
  const previews = stagePreviews(run, stage);
  const current = [...previews].reverse().find((preview) => preview.status === "current") || null;
  const last = previews[previews.length - 1] || null;
  const rebuilt = Boolean(current) && previews.some((preview) => preview !== current && preview.status === "stale" && preview.createdAt <= current.createdAt);
  // Finishing a stage retires its preview as stale too; that preview is shown for the record, not as approvable.
  // Review keeps showing the Pull in preview it decided from (the run stays at review until Push out starts).
  const past = stage === "pull_in" && run.stage === "review";
  const staleOnly = !current && !past && last?.status === "stale" && run.stageStatus !== "done";
  const shown = current || (run.stageStatus === "done" || !run.active || past ? last : null);
  return { current, preview: shown, rebuilt, staleOnly };
}

const isRunning = isStageRunning;
const openDecisions = (run) => { const counts = run?.actions?.review || {}; return (counts.pending || 0) + (counts.in_flight || 0); };
const decisionsRunning = (run) => Date.now() - ui.decidedAt < 10000 || (run?.stage === "review" && isRunning(run));

// ---- data loading ----
function listQuery(stage, { status = "", connectionId = "", previewId = "", reason = "", cause = "", offset = 0, limit = PAGE_SIZE } = {}) {
  const params = new URLSearchParams({ stage, limit: String(limit), offset: String(offset) });
  if (status) params.set("status", status);
  if (connectionId) params.set("connectionId", connectionId);
  if (previewId) params.set("previewId", previewId);
  if (reason) params.set("reason", reason);
  if (cause) params.set("cause", cause);
  return params;
}

async function loadList(run, key, stage, options) {
  try {
    const data = await api(runPath(run, `/actions?${listQuery(stage, options)}`));
    ui.lists[key] = { ...data, offset: options.offset || 0, request: { stage, ...options } };
  } catch (error) {
    ui.lists[key] = { items: [], total: 0, offset: 0, error: error.message, request: { stage, ...options } };
  }
}

async function loadAllPush(run, previewId) {
  const items = [];
  let total = 0;
  try {
    for (let offset = 0; offset < 6000; offset += 200) {
      const page = await api(runPath(run, `/actions?${listQuery("push_out", { previewId, offset, limit: 200 })}`));
      total = Number(page.total) || 0;
      items.push(...(page.items || []));
      if (items.length >= total || !(page.items || []).length) break;
    }
    ui.lists.pushAll = { items, total };
  } catch (error) {
    ui.lists.pushAll = { items, total, error: error.message };
  }
}

async function loadStageData(run) {
  const listsFor = run ? `${run.id}:${run.active ? run.stage : "summary"}` : "";
  if ((run?.id || "") !== ui.openShowsFor) { ui.openShows.clear(); ui.openShowsFor = run?.id || ""; ui.wrongIdsOpen = ""; ui.queuedJob = null; }
  if (listsFor !== ui.listsFor) { ui.lists = {}; ui.selected.clear(); ui.filters = { status: "", connectionId: "", open: false }; ui.unresolvedView = null; ui.titleView = null; ui.listsFor = listsFor; }
  if (!run) return;
  const stage = run.active ? run.stage : "summary";
  const jobs = [];
  // Review's locked-in summary reads Pull in's items alongside Review's own data.
  const listStage = stage === "review" ? "pull_in" : stage;
  if (APPROVAL_STAGES.includes(listStage)) {
    const { preview } = previewState(run, listStage);
    if (ui.lists.items && (ui.lists.items.request?.previewId || "") !== (preview?.id || "")) {
      ui.lists.items = null;
      ui.selected.clear();
    }
    jobs.push(loadList(run, "items", listStage, { status: ui.filters.status, connectionId: ui.filters.connectionId, previewId: preview?.id || "", offset: ui.lists.items?.offset || 0 }));
  }
  if (stage === "review") {
    // The push out writes are decided here too: list them once their preview is built.
    const push = previewState(run, "push_out").current;
    if (push) {
      if (ui.lists.push && (ui.lists.push.request?.previewId || "") !== push.id) ui.lists.push = null;
      jobs.push(loadList(run, "push", "push_out", { previewId: push.id, offset: ui.lists.push?.offset || 0 }));
    } else ui.lists.push = null;
    // The Review summary counts every approved write, so all pages are read (200 per page).
    if (push && ui.reviewSummary) jobs.push(loadAllPush(run, push.id));
  }
  if (stage === "push_out") {
    const previewId = previewState(run, "push_out").preview?.id || "";
    for (const [key, status, limit] of [["pushActive", "in_flight", 10], ["pushFailed", "failed", 25], ["pushDone", "succeeded", 10]]) jobs.push(loadList(run, key, "push_out", { status, previewId, limit }));
  }
  if (stage === "review" || stage === "summary" || stage === "pull_in") {
    jobs.push(api(runPath(run, "/review")).then((data) => { ui.review = data; }).catch((error) => { ui.review = { error: error.message, servers: [] }; }));
  }
  if (stage === "summary") {
    jobs.push(api(runPath(run, "/issues")).then((data) => { ui.issues = data; }).catch((error) => { ui.issues = { error: error.message, issues: [] }; }));
    for (const listStage of APPROVAL_STAGES) {
      if (!stagePreviews(run, listStage).length) continue;
      for (const status of ["failed", "not_applied"]) {
        const key = `${status}:${listStage}`;
        if (ui.lists[key] && !ui.lists[key].error) continue;
        jobs.push(loadList(run, key, listStage, { status, previewId: "all", offset: 0, ...(status === "not_applied" ? { limit: 200 } : {}) }));
      }
    }
  }
  const view = ui.unresolvedView;
  if (view) {
    // Stage panels list the preview on screen; the Summary and Review checks read their own stage preview or reviewPlan.
    const previewId = stage === "summary" || view.stage === "review" ? "" : previewState(run, view.stage).preview?.id || "";
    const kept = ui.lists.unresolved?.request;
    const request = { status: view.status || "unresolved", reason: view.reason || "", cause: view.cause || "", connectionId: view.group };
    const offset = kept && kept.stage === view.stage && ["status", "reason", "cause", "connectionId"].every((key) => (kept[key] || "") === request[key]) ? ui.lists.unresolved.offset : 0;
    jobs.push(loadList(run, "unresolved", view.stage, { ...request, previewId, offset }));
  }
  const titleView = ui.titleView;
  if (titleView) {
    const previewId = stage === "summary" || titleView.stage === "review" ? "" : previewState(run, titleView.stage).preview?.id || "";
    const kept = ui.lists.titles?.request;
    const offset = kept && kept.stage === titleView.stage ? ui.lists.titles.offset : 0;
    jobs.push(loadList(run, "titles", titleView.stage, { status: "couldnt_match", previewId, offset }));
  }
  await Promise.all(jobs);
}

async function loadDetail() {
  const runs = ui.runs;
  if (runs?.active) { ui.detail = null; return; }
  // The last completed run's Summary stays reachable (view only) even when newer runs were cancelled
  // or discarded; a cancelled newest run is shown only when no run ever completed.
  if (runs?.latestCompleted) { ui.detail = runs.latestCompleted; return; }
  const latest = (runs?.runs || [])[0] || null;
  if (!latest || latest.stage !== "cancelled") { ui.detail = null; return; }
  if (ui.detail?.id === latest.id && ui.detail.updatedAt === latest.updatedAt) return;
  try { ui.detail = (await api(runPath(latest))).run; } catch { ui.detail = null; }
}

// ---- rendering ----
function panelVisible() {
  return Boolean(panel?.isConnected) && Boolean(panel.closest("details")?.open);
}

let lastHtml = "";
// Identifies a scope switch across re-renders so keyboard focus survives a toggle.
const scopeKey = (el) => (el?.matches?.("[data-fs-server], [data-fs-library], [data-fs-tracker]") ? `${el.dataset.fsServer || ""}|${el.dataset.fsLibrary || ""}|${el.value}|${el.dataset.fsTracker || ""}` : "");
function render() {
  if (!panel?.isConnected) return;
  const run = displayedRun();
  let body;
  if (!run) {
    body = `${stepIndicatorHtml("scope", null)}${scopeFormHtml({ servers: scopeServers(), trackers: scopeDraft().trackers, backup: ui.backup, busy: ui.busy })}`;
  } else {
    const stage = run.active ? run.stage : "summary";
    let stageHtml;
    if (stage === "scope" || stage === "scan") stageHtml = scanPanelHtml(run, { serverLabel, libraryLabel, serverIdentity });
    else if (stage === "pull_in" || stage === "review") {
      const states = previewState(run, "pull_in");
      if (stage !== "review") ui.reviewSummary = false;
      const push = previewState(run, "push_out");
      const pushCtx = { run, preview: push.current, list: ui.lists.push, serverLabel, serverIdentity };
      if (stage === "review" && ui.reviewSummary && run.stageStatus === "awaiting_approval") stageHtml = reviewSummaryHtml({ ...pushCtx, all: ui.lists.pushAll, busy: ui.busy });
      else {
        const panelCtx = { stage, run, ...states, pushWritesHtml: pushWritesHtml(pushCtx), list: ui.lists.items, unresolved: ui.lists.unresolved, unresolvedView: ui.unresolvedView, titles: ui.lists.titles, titleView: ui.titleView, wrongIdsOpen: ui.wrongIdsOpen, filters: ui.filters, selected: ui.selected, serverLabel, serverIdentity, review: ui.review, reviewSelected: ui.reviewSelected, openShows: ui.openShows, orderChoices: ui.orderChoices, leftItems: ui.leftItems, decisionsRunning: decisionsRunning(run) };
        stageHtml = stage === "review" ? reviewStagePanelHtml(run, panelCtx) : pullInReviewPanelHtml(run, panelCtx);
      }
    } else if (stage === "push_out") {
      ui.reviewSummary = false;
      const push = previewState(run, "push_out");
      stageHtml = pushProgressHtml({ run, preview: push.preview, list: ui.lists.items, active: ui.lists.pushActive, failed: ui.lists.pushFailed, done: ui.lists.pushDone, serverLabel, serverIdentity });
    } else if (APPROVAL_STAGES.includes(stage)) {
      const states = previewState(run, stage);
      stageHtml = previewPanelHtml(stage, { run, ...states, list: ui.lists.items, unresolved: ui.lists.unresolved, unresolvedView: ui.unresolvedView, titles: ui.lists.titles, titleView: ui.titleView, filters: ui.filters, selected: ui.selected, serverLabel, serverIdentity, review: ui.review, openShows: ui.openShows, decisionsRunning: decisionsRunning(run) });
    } else {
      const newest = (ui.runs?.runs || [])[0] || null;
      const newerRun = !run.active && newest && newest.id !== run.id ? newest : null;
      const cancelledRun = !run.active ? cancelledRunToDiscard(ui.runs?.runs, run) : null;
      stageHtml = summaryIssuesHtml(ui.issues, { retrying: ui.busy || ui.retryStart, serverLabel }) + summaryPanelHtml(run, { lists: ui.lists, pendingReviews: ui.review?.pending || 0, serverLabel, unresolvedView: ui.unresolvedView, titleView: ui.titleView, wrongIdsOpen: ui.wrongIdsOpen, newerRun, cancelledRun });
    }
    body = `${resumeBannerHtml(run, { showCancel: stage !== "push_out" })}${stepIndicatorHtml(stage === "scope" ? "scan" : stage, run)}${stageHtml}`;
  }
  // Layout hook only: styles.css lets the wizard take over the content column while a run is open.
  if (run) panel.dataset.fsTakeover = "1"; else delete panel.dataset.fsTakeover;
  const checkingHtml = isFullSyncChecking() ? '<p class="muted" data-fs-checking>Checking...</p>' : "";
  const html = `${checkingHtml}${messageHtml(ui.message)}${body}`;
  // Polls re-render often; replacing identical markup would swap the button under a pointer between
  // mousedown and mouseup, and the browser then fires no click. Only changed markup is written.
  // A user click flips a switch before the draft re-renders, so unchanged markup can disagree with
  // the live switches (for example after a config reload resets the draft): reset them to the markup.
  if (html !== lastHtml || !panel.firstElementChild) {
    const focused = panel.contains(document.activeElement) ? scopeKey(document.activeElement) : "";
    panel.innerHTML = html;
    lastHtml = html;
    if (focused) [...panel.querySelectorAll("input[type=checkbox]")].find((input) => scopeKey(input) === focused)?.focus();
  } else {
    panel.querySelectorAll("[data-fs-server], [data-fs-library], [data-fs-tracker]").forEach((input) => { input.checked = input.defaultChecked; });
  }
  // Busy disables every action button; the marker lets unchanged markup be re-enabled afterwards.
  panel.querySelectorAll("button[data-fs-action]").forEach((button) => {
    if (ui.busy && button.dataset.fsAction !== "backup" && !button.disabled) { button.disabled = true; button.dataset.fsBusy = "1"; }
    else if (!ui.busy && button.dataset.fsBusy) { button.disabled = false; delete button.dataset.fsBusy; }
  });
}

// The shared poller (full-sync-indicator.js) keeps polling while a stage runs; the wizard only adds reasons to keep going.
const keepPolling = (run) => shouldKeepStagePolling(run, { openDecisions: openDecisions(run), decidedAt: ui.decidedAt, queuedJob: ui.queuedJob });

let runsSeq = 0;
async function handleRuns(runs) {
  const seq = ++runsSeq;
  ui.runs = runs;
  const active = runs?.active ? effectiveRun(runs.active) : null;
  const nextStage = active?.stage || "";
  const nextStatus = active?.stageStatus || "";
  if (ui.lastStage && (nextStage !== ui.lastStage || (ui.lastStage === "scan" && nextStatus === "done" && ui.lastStageStatus !== "done"))) {
    if (ui.message?.tone !== "error") ui.message = null;
  }
  ui.lastStage = nextStage;
  ui.lastStageStatus = nextStatus;
  if (ui.scope && !ui.scope.fromRuns) ui.scope = null; // drafted before the run list arrived: start from the latest run's scope
  // Background polls skip loading while the section is closed or the window hidden; a user action does not.
  const forced = ui.forceLoad;
  ui.forceLoad = false;
  if (!panelVisible() && !forced) { render(); return; }
  await loadDetail();
  if (seq !== runsSeq) return;
  await loadStageData(displayedRun());
  if (seq !== runsSeq) return;
  render();
  // Retry failed writes: the run waits on Review once the retry is planned; then Push out applies it.
  const now = displayedRun();
  if (ui.retryStart && now?.active && now.stage === "review" && now.stageStatus === "awaiting_approval") {
    ui.retryStart = false;
    act(() => startStage(now, "push_out"));
  }
}

async function refresh(options = {}) {
  const runs = await loadFullSyncRuns(options);
  if (runs === null) { ui.runs = null; render(); }
}

// ---- actions ----
async function act(work, { success = "" } = {}) {
  if (ui.busy) return;
  ui.busy = true;
  ui.message = null;
  render();
  try {
    const result = await work();
    if (result?.jobId) ui.queuedJob = { id: result.jobId, at: Date.now() };
    ui.message = success ? { text: typeof success === "function" ? success(result) : success, tone: "success" } : null;
  } catch (error) {
    ui.message = { text: error.message, code: error.code, tone: "error" };
  } finally {
    ui.busy = false;
  }
  ui.lists.items = null;
  ui.lists.push = null;
  ui.forceLoad = true;
  try { await refresh({ force: true }); } catch (error) { ui.message = { text: error.message, tone: "error" }; render(); }
}

function currentStagePreview(run) {
  return previewState(run, run.stage).current;
}

function startStage(run, stage, mode = "preview") {
  const preview = mode === "apply" ? currentStagePreview(run) : null;
  const body = ["review", "summary"].includes(stage) ? { stage } : { stage, mode, ...(preview ? { previewId: preview.id } : {}) };
  return api(runPath(run, "/stage"), { method: "POST", body }).then((result) => {
    if (stage === "summary" && result?.run) {
      ui.queuedJob = null;
      ui.showScope = false;
      ui.detail = result.run;
    }
    return result;
  });
}

async function approve(run, selection = null) {
  const preview = currentStagePreview(run);
  if (!preview) throw new WizardRequestError("That preview is no longer current; build the preview again.", "PREVIEW_STALE");
  try {
    await api(runPath(run, "/approve"), { method: "POST", body: { previewId: preview.id, ...(selection || {}) } });
  } catch (error) {
    if (error.code === "PREVIEW_STALE") error.message = "That preview changed and was reloaded. Check it and approve again.";
    throw error;
  }
  ui.selected.clear();
}

// Decide push out writes on the Review page: approved, held or rejected, for one row (ids), one server or every write.
async function decidePush(run, decision, { ids = [], connection = "", all = false } = {}) {
  const preview = previewState(run, "push_out").current;
  if (!preview) throw new WizardRequestError("That preview is no longer current. Reload the page to see the latest writes.", "PREVIEW_STALE");
  try {
    await api(runPath(run, "/approve"), { method: "POST", body: pushDecisionBody(preview.id, decision, { ids, connection, all }) });
  } catch (error) {
    if (error.code === "PREVIEW_STALE") error.message = "The list of writes changed. It was reloaded; decide again.";
    throw error;
  }
  ui.lists.pushAll = null;
}

async function backupNow() {
  ui.backup = { busy: true, text: "Creating an encrypted Plekt backup..." };
  render();
  try {
    const response = await fetch("/api/plembfin-backups", { method: "POST", headers: buildAuthHeaders(state.token), body: JSON.stringify({ action: "create" }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || `Plekt backup failed with ${response.status}`);
    ui.backup = { tone: "success", text: `Created ${body.backup?.name || "a Plekt backup"}. Media-server databases are not part of it.` };
  } catch (error) {
    ui.backup = { tone: "error", text: `${error.message} Set or save the backup passphrase under Settings > Backup, then try again. The backup is optional.` };
  }
  render();
}

// Plekt's own confirm dialog (utils.js): keyboard trapped, works on mobile. Resolves true on confirm.
function confirmAction(title, body, { confirmLabel = "Confirm", danger = false } = {}) {
  return openConfirmDialog({ title, body, confirmLabel, cancelLabel: "Not now", danger });
}

// Fix match: a popup over the page that searches Plekt's own sources (/api/fix-match-search, the same search the media page's
// Fix Match uses). Escape or Cancel dismisses it; nothing is written until a result is picked.
async function searchFixMatch(overlay, item) {
  const input = overlay.querySelector("[data-fs-search-input]");
  const status = overlay.querySelector("[data-fs-status]");
  const results = overlay.querySelector("[data-fs-results]");
  const query = String(input?.value || "").trim();
  if (query.length < 2) { status.textContent = "Enter at least two characters to search."; return; }
  setQuietStatus(status, "Searching all sources...");
  results.innerHTML = "";
  try {
    const found = await api(`/api/fix-match-search?mediaType=movie&query=${encodeURIComponent(query)}`);
    if (!overlay.isConnected) return;
    const list = Array.isArray(found.results) ? found.results : [];
    results.innerHTML = fixMatchResultsHtml(item.id, list);
    const down = Object.entries(found.sources || {}).filter(([, source]) => source && source.ok === false).map(([name]) => (name === "local" ? "Local library" : name.toUpperCase()));
    status.textContent = list.length ? (down.length ? `${down.join(", ")} unavailable; showing the other sources.` : "") : `No matches found.${down.length ? ` ${down.join(", ")} unavailable.` : ""}`;
  } catch (error) {
    if (overlay.isConnected) status.textContent = `Search failed: ${error.message}`;
  }
}

function openFixMatchDialog(button) {
  let item = null;
  try { item = JSON.parse(button.dataset.item || "null"); } catch { item = null; }
  if (!item) return;
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay full-sync-fix-overlay";
  overlay.innerHTML = fixMatchDialogHtml(item);
  const onKey = (event) => {
    if (!overlay.isConnected) { document.removeEventListener("keydown", onKey, true); return; }
    if (event.key === "Escape") { overlay.remove(); document.removeEventListener("keydown", onKey, true); }
  };
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay || event.target.closest("[data-fs-close]")) { overlay.remove(); return; }
    if (event.target.closest('[data-fs-action="fix-match-search"]')) { searchFixMatch(overlay, item); return; }
    onClick(event);
  });
  overlay.querySelector("[data-fs-search-input]")?.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); searchFixMatch(overlay, item); } });
  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
  searchFixMatch(overlay, item);
  overlay.querySelector("[data-fs-search-input]")?.focus();
}

function onClick(event) {
  const button = event.target.closest("[data-fs-action]");
  if (!button || !(panel.contains(button) || button.closest(".full-sync-fix-overlay")) || button.disabled) return;
  const run = displayedRun();
  const action = button.dataset.fsAction;
  if (action === "backup") { backupNow(); return; }
  if (action === "new-run") { ui.showScope = true; ui.scope = null; ui.message = null; render(); return; }
  if (action === "start") {
    const scope = scopePayload();
    if (!scope.servers.length) { ui.message = { text: "Select at least one server and one of its libraries.", tone: "error" }; render(); return; }
    act(async () => {
      const created = await api("/api/sync-wizard/runs", { method: "POST", body: { scope } });
      ui.showScope = false;
      ui.scope = null;
      await startStage(created.run, "scan");
    }, { success: "Full Sync started. The scan runs in the background; you can leave this page and resume later." });
    return;
  }
  if (action === "page") {
    const key = button.dataset.list;
    const list = ui.lists[key];
    if (!list || !run) return;
    loadList(run, key, list.request.stage, { ...list.request, offset: Number(button.dataset.offset) || 0 }).then(render);
    return;
  }
  if (!run) return;
  if (action === "cancel-run") {
    confirmAction("Cancel this Full Sync run?", "The run ends now and cannot be resumed. Writes already made stay in place.", { confirmLabel: "Cancel run", danger: true })
      .then((ok) => ok && act(() => api(runPath(run, "/cancel"), { method: "POST" }), { success: "The Full Sync run was cancelled." }));
  } else if (action === "discard") {
    confirmAction("Discard this run's details?", "Its scan data, previews and item lists are deleted. Nothing on your servers or in Plekt changes.", { confirmLabel: "Discard", danger: true }).then((ok) => ok && act(async () => { await api(runPath(run, "/discard"), { method: "POST", body: {} }); ui.detail = null; ui.showScope = true; ui.scope = null; }, { success: "The run's details were discarded." }));
  } else if (action === "discard-cancelled") {
    // Only the cancelled newest run named on the button, re-checked against the run list; never the run shown.
    const target = cancelledRunToDiscard(ui.runs?.runs, run);
    if (!target || target.id !== button.dataset.run) return;
    confirmAction("Discard the cancelled run?", `The run started ${new Date(target.createdAt).toLocaleString()} is removed with its scan data, previews and item lists. The completed run shown here is kept. Nothing on your servers or in Plekt changes.`, { confirmLabel: "Discard", danger: true })
      .then((ok) => ok && act(() => api(runPath(target, "/discard"), { method: "POST", body: {} }), { success: "The cancelled run was discarded." }));
  } else if (action === "review-summary") {
    // Opens the read-only Review summary; the decisions stay as they are.
    ui.reviewSummary = true;
    render();
    loadStageData(run).then(render);
  } else if (action === "review-back") {
    ui.reviewSummary = false;
    render();
  } else if (action === "push-decide") {
    const ids = String(button.dataset.ids || "").split(",").filter(Boolean).map(Number);
    const connection = button.dataset.connection || "";
    const decision = button.dataset.decision;
    const words = { approved: "Approved", held: "Put on hold", rejected: "Rejected" }[decision];
    const what = ids.length ? "1 write" : connection ? `the writes for ${serverLabel(connection)}` : "all writes";
    act(() => decidePush(run, decision, { ids, connection, all: !ids.length && !connection }), { success: `${words} ${what}.` });
  } else if (action === "issue-retry" || action === "retry-failed") {
    act(async () => {
      const result = await api(runPath(run, "/retry-failed"), { method: "POST" });
      if (!result.jobId) { ui.message = { text: "Nothing is safe to retry.", tone: "muted" }; return result; }
      ui.retryStart = true; // Push out starts once the job has planned the retry (the run waits on Review)
      return result;
    }, { success: (result) => (result.jobId ? "Preparing the retry. Push out starts by itself." : "Nothing is safe to retry.") });
  } else if (action === "issue-decide") {
    // Back to Pull in / Review: an open run rebuilds Pull in cleanly. A finished run is read-only, so a new run is needed.
    if (run.active) act(() => api(runPath(run, "/rebuild-pull-in"), { method: "POST" }), { success: "Back at Pull in." });
    else {
      const REOPEN_ERRORS = { RUN_ACTIVE: "Another Full Sync run is active.", NOTHING_TO_DECIDE: "Nothing is left to decide in this run.", JOB_ACTIVE: "A batch is running. Wait for it to finish, then try again.", RESTORE_ACTIVE: "A watch-history restore is active. Try again when it ends.", NO_WORKER: "No background worker is available." };
      act(async () => {
        try { return await api(runPath(run, "/reopen-review"), { method: "POST" }); } catch (error) { if (REOPEN_ERRORS[error.code]) error.message = REOPEN_ERRORS[error.code]; throw error; }
      }, { success: "Reopening Review. The page shows it when it is ready." });
    }
  } else if (action === "stage") {
    act(() => startStage(run, button.dataset.stage));
  } else if (action === "apply") {
    act(() => startStage(run, button.dataset.stage, "apply"));
  } else if (action === "resume") {
    const preview = currentStagePreview(run);
    act(() => startStage(run, run.stage, preview?.approvedAt ? "apply" : "preview"));
  } else if (action === "fix-match-open") {
    openFixMatchDialog(button);
  } else if (action === "pick-identity") {
    // Fix to this: the chosen Plekt search result is locked in at once as the title's identity (Plekt's copy is written now).
    button.closest(".full-sync-fix-overlay")?.remove();
    const preview = currentStagePreview(run);
    if (!preview) return;
    const pick = { tmdb: button.dataset.tmdb, tvdb: button.dataset.tvdb, imdb: button.dataset.imdb, title: button.dataset.title, year: button.dataset.year };
    act(() => api(runPath(run, "/candidate"), { method: "POST", body: { previewId: preview.id, actionId: Number(button.dataset.actionId), pick } }), { success: "Locked in: Plex gets these IDs at Push out." });
  } else if (action === "send-review") {
    // Reject: the title goes to Manual Review; nothing is written.
    const preview = currentStagePreview(run);
    const actionIds = String(button.dataset.ids || "").split(",").filter(Boolean).map(Number);
    if (!preview || !actionIds.length) return;
    act(() => api(runPath(run, "/send-to-review"), { method: "POST", body: { previewId: preview.id, actionIds } }), { success: "Sent to Manual Review. Nothing was written to the server." });
  } else if (action === "confirm-merge") {
    // Confirm merge: the merge is written to Plekt at once; there is no batch apply for it.
    const preview = currentStagePreview(run);
    const actionIds = String(button.dataset.ids || "").split(",").filter(Boolean).map(Number);
    if (!preview || !actionIds.length) return;
    act(() => api(runPath(run, "/confirm-merge"), { method: "POST", body: { previewId: preview.id, actionIds } }), { success: "Merged in Plekt. Nothing was sent to servers or trackers." });
  } else if (action === "approve-all") {
    act(() => approve(run), { success: "All items in this preview are approved. Apply them when ready." });
  } else if (action === "approve-group") {
    const actionIds = String(button.dataset.ids || "").split(",").filter(Boolean).map(Number);
    if (!actionIds.length) return;
    act(() => approve(run, { actionIds }), { success: `Approved ${actionIds.length} item${actionIds.length === 1 ? "" : "s"}.` });
  } else if (action === "approve-selected") {
    const actionIds = [...ui.selected];
    if (!actionIds.length) return;
    act(() => approve(run, { actionIds }), { success: `Approved ${actionIds.length} selected item${actionIds.length === 1 ? "" : "s"}.` });
  } else if (action === "finish-continue") {
    // Nothing to write: finish the stage and start the next one in one click.
    const next = button.dataset.next;
    // Pull in or Review shows this button when nothing is left to wait on: review cannot be finished,
    // so only the next stage starts.
    act(async () => { if (run.stage !== "review") await api(runPath(run, "/finish"), { method: "POST" }); if (next) await startStage(run, next); });
  } else if (action === "finish") {
    confirmAction("Finish this stage now?", "Items that are not approved and applied are left unsent and counted as not approved in the Summary.", { confirmLabel: "Finish stage" })
      .then((ok) => ok && act(() => api(runPath(run, "/finish"), { method: "POST" }), { success: (result) => `Stage finished. ${Number(result.notApplied || 0).toLocaleString()} items were not approved.` }));
  } else if (action === "decide" || action === "decide-selected") {
    const decision = button.dataset.decision;
    const conn = button.dataset.connection;
    // Selected items are sent by id; the other items of that server stay pending.
    // One row's own question ("Is this watched?") sends just that review id.
    const picked = action === "decide-selected" ? selectedReviewIds(ui.reviewSelected, conn) : button.dataset.reviewId ? [button.dataset.reviewId] : null;
    if (picked && !picked.length) return;
    const body = { decision, connectionId: conn, ...(picked ? { ids: picked } : {}), ...(button.dataset.show ? { showKey: button.dataset.show } : {}), ...(button.dataset.season !== undefined ? { season: Number(button.dataset.season) } : {}) };
    // Picks are cleared only once the decision is sent, so a cancelled Reject keeps them.
    const clearPicked = () => { if (action === "decide-selected") for (const key of [...ui.reviewSelected]) if (key.startsWith(`${conn}|`)) ui.reviewSelected.delete(key); };
    const decide = () => act(async () => { const result = await api(runPath(run, "/review/decide"), { method: "POST", body }); if (result.requested) ui.decidedAt = Date.now(); clearPicked(); return result; },
      { success: (result) => (result.requested ? `${result.requested} decision${result.requested === 1 ? "" : "s"} queued. Rows leave the list when applied.` : "No pending reviews matched.") });
    // Every decision asks first, and the dialog states the count, the server and what changes.
    const copy = button.dataset.reviewId
      ? reviewDecisionCopy(decision, { kind: "item", count: 1, server: button.dataset.serverName || serverLabel(conn) })
      : picked
      ? reviewDecisionCopy(decision, { kind: "selected", count: picked.length, server: serverLabel(conn) })
      : reviewDecisionCopy(decision, { kind: button.dataset.scope, name: button.dataset.scopeName, count: Number(button.dataset.count), server: button.dataset.serverName });
    confirmAction(copy.title, copy.body, { confirmLabel: copy.confirm, danger: decision === "reject" })
      .then((ok) => ok && decide());
  } else if (action === "order-switch") {
    // Only an explicit confirm sends the switch, through the existing episode-order route (revision-checked).
    const prompt = (ui.review?.episodeOrder || []).find((entry) => entry.tvdbId === button.dataset.tvdb);
    if (!prompt?.switchTo || ui.orderChoices.get(prompt.tvdbId) !== "switch") return;
    // The dialog opens before busy is set, so a cancel leaves the page untouched.
    switchEpisodeOrder(prompt, { confirm: confirmAction, api: (path, options) => api(path, options) }).then((done) => {
      if (!done) return;
      ui.orderChoices.delete(prompt.tvdbId);
      ui.message = { text: `Plekt now uses ${prompt.switchLabel} for ${prompt.showTitle}. No server was changed.`, tone: "success" };
      ui.forceLoad = true;
      return refresh();
    }).catch((error) => { ui.message = { text: error.message, code: error.code, tone: "error" }; render(); });
  } else if (action === "unresolved") {
    // status/cause pick the read-only list: couldn't match and ID mismatch rows, "not_on_server" and "tracker_writes".
    const next = { stage: button.dataset.stage, group: button.dataset.group || "", reason: button.dataset.reason || "", status: button.dataset.status || "unresolved", cause: button.dataset.cause || "" };
    const same = ui.unresolvedView && ["stage", "group", "reason", "status", "cause"].every((key) => (ui.unresolvedView[key] || "") === next[key]);
    ui.unresolvedView = same ? null : next;
    if (same) { render(); return; }
    ui.lists.unresolved = null;
    render();
    loadStageData(run).then(render);
  } else if (action === "review-leave") {
    // Nothing is sent: the review stays pending in Manual Watch review.
    ui.leftItems.add(String(button.dataset.reviewId));
    render();
  } else if (action === "resume-decisions") {
    act(async () => { await api(runPath(run, "/review/decide"), { method: "POST", body: { resume: true } }); ui.decidedAt = Date.now(); });
  }
}

function onChange(event) {
  const target = event.target;
  const run = displayedRun();
  if (target.matches("[data-fs-server]")) {
    const connectionId = target.dataset.fsServer;
    setScopeServerChecked(scopeDraft(), connectionId, target.checked, monitoredLibraries(connectionId).map((lib) => lib.id));
    render();
  } else if (target.matches("[data-fs-library]")) {
    const entry = scopeDraft().servers[target.dataset.fsLibrary];
    if (entry) { if (target.checked) entry.libraries.add(target.value); else entry.libraries.delete(target.value); }
    if (entry && target.checked) entry.checked = true;
    render();
  } else if (target.matches("[data-fs-tracker]")) {
    scopeDraft().trackers[target.dataset.fsTracker] = target.checked;
    render();
  } else if (target.matches("[data-fs-order-choice]")) {
    ui.orderChoices.set(target.dataset.fsOrderChoice, target.value);
    render();
  } else if (target.matches("[data-fs-review-select]")) {
    const key = target.dataset.fsReviewSelect;
    if (target.checked) ui.reviewSelected.add(key); else ui.reviewSelected.delete(key);
    render();
  } else if (target.matches("[data-fs-select]")) {
    const id = Number(target.dataset.fsSelect);
    if (target.checked) ui.selected.add(id); else ui.selected.delete(id);
    render();
  } else if (target.matches("[data-fs-select-page]")) {
    for (const box of panel.querySelectorAll("[data-fs-select]:not(:disabled)")) {
      const id = Number(box.dataset.fsSelect);
      if (target.checked) ui.selected.add(id); else ui.selected.delete(id);
    }
    render();
  } else if (target.matches("[data-fs-filter]") && run) {
    ui.filters[target.dataset.fsFilter] = target.value;
    ui.filters.open = true;
    if (ui.lists.items) ui.lists.items.offset = 0;
    loadStageData(run).then(render);
  }
}

function onToggle(event) {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !panel.contains(details)) return;
  if (details.matches("[data-fs-show]")) {
    const key = details.dataset.fsShow || "";
    if (key) { if (details.open) ui.openShows.add(key); else ui.openShows.delete(key); }
    return;
  }
  if (details.matches("[data-fs-wrong-ids]")) {
    const stage = details.dataset.fsWrongIds || "";
    ui.wrongIdsOpen = details.open ? stage : (ui.wrongIdsOpen === stage ? "" : ui.wrongIdsOpen);
    return;
  }
  if (details.matches("[data-fs-items]")) ui.filters.open = details.open;
  if (details.matches("[data-fs-titles]")) {
    const stage = details.dataset.fsTitles;
    const isOpen = ui.titleView?.stage === stage;
    if (details.open === isOpen) return; // a re-render, not the user
    ui.titleView = details.open ? { stage } : null;
    if (!details.open) { render(); return; }
    ui.lists.titles = null;
    render();
    const run = displayedRun();
    if (run) loadStageData(run).then(render);
  }
}

export function initFullSyncWizard() {
  const host = document.getElementById("fullSyncWizardPanel");
  if (!host || host.dataset.fsBound) return;
  panel = host;
  host.dataset.fsBound = "1";
  host.addEventListener("click", onClick);
  host.addEventListener("change", onChange);
  host.addEventListener("toggle", onToggle, true);
  setFullSyncPollHold(() => keepPolling(ui.runs?.active ? effectiveRun(ui.runs.active) : null));
  onFullSyncChecking(() => render());
  onFullSyncRuns((runs) => { handleRuns(runs).catch((error) => { ui.message = { text: error.message, tone: "error" }; render(); }); });
  host.closest("details")?.addEventListener("toggle", (event) => { if (event.target.open) refresh().catch(() => null); });
  document.addEventListener("click", (event) => { if (event.target?.closest?.("#fullSyncIndicator")) refresh().catch(() => null); });
  window.addEventListener("hashchange", () => { if (window.location.hash === "#sync-tools-full-sync") refresh().catch(() => null); });
  document.addEventListener("plembfin:config-changed", () => { ui.scope = null; render(); });
  if (state.fullSyncRuns) handleRuns(state.fullSyncRuns).catch(() => null);
  else render();
  if (panelVisible()) refresh().catch(() => null);
}

if (typeof document !== "undefined") initFullSyncWizard();
