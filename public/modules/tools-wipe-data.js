import { buildAuthHeaders, signOutAdmin } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { formatNumber } from "./utils.js?v=2.8.0.0.12";

// ── Wipe data ────────────────────────────────────────────────────────────
// Deliberately separate from tools-maintenance.js (repairs/backfills), which
// is already near its module size limit - see CLAUDE.md's frontend module
// discipline table. Every non-factory scope here only ever touches tracked
// watch/sync data; settings, connections, credentials, and the admin login are
// never part of what gets deleted (see server/src/routes/wipeData.js).
//
// Elements are queried directly by id rather than through the shared
// state.js `elements` registry - app.js is already at its 3,000-line module
// ceiling, and every id here is only ever read from this one file.
const el = (id) => document.getElementById(id);

let _setMessage = () => {};
let _openConfirmDialog = async () => false;
let _clearDerivedUiCaches = () => {};
let _loadHistory = async () => {};
let _loadActiveSessions = async () => {};
let _loadStats = async () => {};
// Rewatch revision from the latest preview, echoed back so the server can
// refuse (409) a wipe whose rewatch state changed after it was shown.
const rewatchRevisions = {};
// Decision 10: shown only when a rewatch is active or a restore is unresolved.
const rewatchWarned = {};
const REWATCH_WIPE_WARNING = "A rewatch is active. Stop it first if you want media apps restored. This wipe only clears Plekt data and sends nothing to your media servers or trackers.";

export function initWipeDataTools(callbacks = {}) {
  if (callbacks.setMessage) _setMessage = callbacks.setMessage;
  if (callbacks.openConfirmDialog) _openConfirmDialog = callbacks.openConfirmDialog;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.loadActiveSessions) _loadActiveSessions = callbacks.loadActiveSessions;
  if (callbacks.loadStats) _loadStats = callbacks.loadStats;
  el("wipe-tracked-data")?.addEventListener?.("change", updateTrackedButton);
}

function authHeaders() { return buildAuthHeaders(state.token); }

function setStatusPill(element, text, tone = "muted") {
  if (!element) return;
  element.textContent = text;
  element.className = `status-pill status-${tone}`;
}

const SCOPES = {
  history: {
    label: "Watch history",
    countsEl: () => el("wipeHistoryCounts"),
    tableLabels: {
      watch_history: "watch history rows",
      playstate: "playstate rows",
      playback_progress: "resume progress rows",
      active_sessions: "active sessions",
      live_tracking_cache: "live tracking rows",
      tracker_item_state: "tracker item states",
      tracker_play_history: "tracker play history rows",
    },
  },
  watchlist: {
    label: "Watchlist",
    countsEl: () => el("wipeWatchlistCounts"),
    tableLabels: {
      personal_watchlist: "canonical watchlist rows",
      personal_watchlist_meta: "watchlist revision rows",
      personal_watchlist_mutations: "watchlist mutation/tombstone rows",
      personal_watchlist_provider_items: "provider ledger rows",
      personal_watchlist_sync_queue: "watchlist queue rows",
      personal_watchlist_sync_runs: "watchlist run rows",
      personal_watchlist_activity: "watchlist activity rows",
    },
  },
  logs: {
    label: "Sync history and logs",
    countsEl: () => el("wipeLogsCounts"),
    tableLabels: {
      sync_history: "sync history rows",
      watch_audit_events: "audit events",
      diagnostic_log: "diagnostic log lines",
    },
  },
  factory: {
    label: "Everything (Factory Reset)",
    countsEl: () => el("wipeFactoryCounts"),
    tableLabels: null, // summarized as a total instead of per-table
  },
};

// The two wipe buttons: one for whatever is ticked, one for Fresh Start.
const ACTIONS = {
  tracked: {
    statusEl: () => el("wipeTrackedStatus"),
    logEl: () => el("wipeTrackedLog"),
    buttonEl: () => el("wipeTrackedButton"),
  },
  factory: {
    statusEl: () => el("wipeFactoryStatus"),
    logEl: () => el("wipeFactoryLog"),
    buttonEl: () => el("wipeFactoryButton"),
  },
};
// Tick boxes by scope, in the order they are listed and deleted.
const TRACKED_SCOPES = ["history", "watchlist", "logs"];
let previewReady = false;
let wiping = false;

const choiceEl = (scope) => document.querySelector(`[data-wipe-choice="${scope}"]`);
const tickedScopes = () => TRACKED_SCOPES.filter((scope) => choiceEl(scope)?.checked);

function updateTrackedButton() {
  const button = ACTIONS.tracked.buttonEl();
  if (button) button.disabled = wiping || !previewReady || !tickedScopes().length;
}

async function fetchPreview() {
  const response = await fetch("/api/wipe-data/preview", { headers: authHeaders(), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Wipe data preview failed with ${response.status}`);
  return body.scopes || [];
}

function summarizeCounts(scope, tables, total) {
  const def = SCOPES[scope];
  if (!total) return "Nothing to delete - every table in this scope is already empty.";
  if (!def.tableLabels) return `${formatNumber(total)} row${total === 1 ? "" : "s"} across the entire database, plus all settings, connections, and cached artwork.`;
  const parts = Object.entries(tables)
    .filter(([table, count]) => count > 0 && def.tableLabels[table])
    .map(([table, count]) => `${formatNumber(count)} ${def.tableLabels[table]}`);
  // Bookkeeping tables have no plain name, so count them together.
  const other = Object.entries(tables).reduce((sum, [table, count]) => sum + (def.tableLabels[table] ? 0 : count), 0);
  if (other) parts.push(`${formatNumber(other)} other records`);
  return parts.length ? `${parts.join(", ")}.` : "Nothing to delete - every table in this scope is already empty.";
}

// Adds or removes the Decision 10 warning beside a scope's row-count line.
function setRewatchWarningNode(countsEl, show) {
  const id = `${countsEl.id || "wipe"}-rewatch-warning`;
  let note = el(id);
  if (!show) { note?.remove(); return; }
  if (!note) {
    note = document.createElement("p");
    note.id = id;
    note.className = "sync-preview-warning wipe-rewatch-warning";
    note.setAttribute("role", "note");
    countsEl.insertAdjacentElement("afterend", note);
  }
  note.textContent = REWATCH_WIPE_WARNING;
}

export async function loadWipeDataPreview() {
  for (const def of Object.values(SCOPES)) {
    const el = def.countsEl();
    if (el) el.textContent = "Loading row counts…";
  }
  try {
    const scopes = await fetchPreview();
    for (const entry of scopes) {
      rewatchRevisions[entry.scope] = entry.rewatch?.revision || "";
      rewatchWarned[entry.scope] = Boolean(entry.rewatch && (entry.rewatch.activeRuns > 0 || entry.rewatch.unresolvedTargets > 0));
      const def = SCOPES[entry.scope];
      const el = def?.countsEl();
      if (el) el.textContent = summarizeCounts(entry.scope, entry.tables, entry.total);
      if (el) setRewatchWarningNode(el, rewatchWarned[entry.scope]);
    }
    previewReady = true;
    const factoryButton = ACTIONS.factory.buttonEl();
    if (factoryButton && !wiping) factoryButton.disabled = false;
    updateTrackedButton();
  } catch (error) {
    for (const def of Object.values(SCOPES)) {
      const el = def.countsEl();
      if (el) el.textContent = `Couldn't load row counts: ${error.message}`;
    }
  }
}

export async function runWipeData(action) {
  const controls = ACTIONS[action];
  if (!controls || wiping) return;
  const button = controls.buttonEl();
  const status = controls.statusEl();
  const log = controls.logEl();
  if (!button || button.disabled) return;

  const isFactory = action === "factory";
  // Read the tick boxes once: the confirmations, request and result all
  // describe this same selection even if a box changes meanwhile.
  const scopes = isFactory ? ["factory"] : tickedScopes();
  if (!scopes.length) return;
  const revision = rewatchRevisions[scopes[0]] || "";
  const def = isFactory ? SCOPES.factory : {
    label: new Intl.ListFormat("en", { type: "conjunction" }).format(
      scopes.map((scope, index) => (index ? SCOPES[scope].label.toLowerCase() : SCOPES[scope].label)),
    ),
  };
  const rewatchNote = scopes.some((scope) => rewatchWarned[scope]) ? `\n\n${REWATCH_WIPE_WARNING}` : "";
  const firstBody = isFactory
    ? `⚠️ This resets Plekt to a brand-new install: every table, all settings, media server and Trakt connections, cached artwork, and the admin login.\n\nYou will be signed out and taken to first-run setup. Only a full Plekt backup can bring this back.${rewatchNote}\n\nContinue?`
    : `⚠️ This permanently deletes ${def.label.toLowerCase()} from the local database.\n\nBack it up first if you might want it back - this cannot be undone.${rewatchNote}\n\nContinue?`;
  const firstApproved = await _openConfirmDialog({
    title: `Wipe ${def.label}?`,
    body: firstBody,
    confirmLabel: "Continue",
    danger: true,
  });
  if (!firstApproved) return;

  const secondBody = isFactory
    ? `This is the last confirmation. There is no undo, and no way back without a full Plekt backup made beforehand.${rewatchNote}\n\nReset Plekt now?`
    : `This is the last confirmation. Wiping ${def.label} cannot be undone and there is no recovery once it runs.${rewatchNote}\n\nDelete it now?`;
  const secondApproved = await _openConfirmDialog({
    title: "Are you absolutely sure?",
    body: secondBody,
    confirmLabel: isFactory ? "Yes, reset everything" : "Yes, delete it",
    danger: true,
  });
  if (!secondApproved || wiping) return;

  const originalText = button.textContent;
  wiping = true;
  button.disabled = true;
  button.textContent = isFactory ? "Resetting..." : "Wiping...";
  setStatusPill(status, isFactory ? "Resetting..." : "Wiping...", "warning");
  try {
    const response = await fetch("/api/wipe-data", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ ...(isFactory ? { scope: "factory" } : { scopes }), confirm: "DELETE", rewatchRevision: revision }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && body.preview) {
      // The rewatch state changed after this preview. Nothing was deleted;
      // the user must review the refreshed preview and confirm again.
      await loadWipeDataPreview();
      setStatusPill(status, "Changed", "warning");
      _setMessage("The rewatch state changed after this preview, so nothing was deleted. Review the updated preview and confirm again.", "warning");
      return;
    }
    if (!response.ok) throw new Error(body.error || `Wipe failed with ${response.status}`);

    const total = Number(body.total || 0);
    setStatusPill(status, total ? `Deleted ${formatNumber(total)} rows` : "Nothing to delete", "ready");
    if (log) {
      log.classList.remove("hidden");
      log.textContent = total
        ? `Deleted ${formatNumber(total)} rows from ${def.label}.`
        : `${def.label} was already empty - nothing was deleted.`;
    }

    if (body.signOutRequired) {
      _setMessage("Plekt has been reset. Signing you out…", "success");
      await signOutAdmin();
      window.location.href = "/";
      return;
    }

    for (const scope of scopes) {
      const choice = choiceEl(scope);
      if (choice) choice.checked = false;
    }
    _setMessage(`Wiped ${def.label}.`, "success");
    await _clearDerivedUiCaches();
    await Promise.all([
      _loadHistory({ force: true }).catch(() => null),
      _loadActiveSessions().catch(() => null),
      _loadStats({ force: true }).catch(() => null),
    ]);
    await loadWipeDataPreview();
  } catch (error) {
    setStatusPill(status, "Failed", "error");
    if (log) { log.classList.remove("hidden"); log.textContent = error.message; }
    _setMessage(`Wiping ${def.label} failed: ${error.message}`, "error");
  } finally {
    wiping = false;
    button.textContent = originalText;
    if (isFactory) button.disabled = false;
    else updateTrackedButton();
  }
}
