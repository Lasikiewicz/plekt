import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import {
  ACTIVE_INITIAL_SYNC_STATUSES,
  clearInitialSyncMatches,
  currentInitialSyncSummary,
  beginInitialSyncSave,
  markInitialSyncOpening,
  failInitialSyncSave,
  finishInitialSyncFixes,
  markInitialSyncFix,
  markInitialSyncFixEverywhere,
  pendingFixDestinations,
  startInitialSyncFixes,
  transferDestinationKey,
  initialSyncFixQueries,
  initialSyncLoadError,
  initialSyncPageMarkup,
  loadInitialSyncMatches,
  loadInitialSyncSummary,
  paintInitialSyncPageBody,
  resendTransferDestination,
  setInitialSyncDeferred,
  refreshOpenHeldLists,
  applyInitialSyncSummary,
  renderInitialSync,
} from "./initial-sync.js?v=2.8.0.0.12";
import { handleLeftOutClick } from "./initial-sync-left-out.js?v=2.8.0.0.12";
import { isDemoMode, openConfirmDialog } from "./utils.js?v=2.8.0.0.12";

let setMessage = () => {};
let listenersBound = false;

function pageRoot() {
  return document.querySelector("#initialSyncPageBody");
}

function pageLead() {
  return document.querySelector("#initialSyncPageLead");
}

function pageStatus() {
  return document.querySelector("#initialSyncPageStatus");
}

// Fix match opens at once: the dialog code is fetched as soon as the page shows, not on the first click.
let preloadedDialogs = false;
function preloadDialogs() {
  if (preloadedDialogs) return;
  preloadedDialogs = true;
  import("./route-modules.js?v=2.8.0.0.12").then(({ loadRouteModule }) => loadRouteModule("edit-dialogs")).catch(() => { preloadedDialogs = false; });
}

export function renderInitialSyncPage(data = currentInitialSyncSummary(), error = initialSyncLoadError()) {
  const body = pageRoot();
  const lead = pageLead();
  if (!body) return;
  const markup = initialSyncPageMarkup(data, error);
  // A redraw (new matches arrived, a recheck finished) must not fold the lists the person opened.
  paintInitialSyncPageBody(body, markup);
  prefetchMatches(data);
  refreshOpenHeldLists(data);
  if (state.token && !isDemoMode()) preloadDialogs();
  if (lead) {
    const status = String(data?.status || "").toLowerCase();
    const held = Math.max(Number(data?.held) || 0, 0);
    const interrupted = Math.max(Number(data?.interrupted) || 0, 0);
    const leftOut = (data?.destinations || []).some((destination) => Number(destination?.leftOutTitles) > 0);
    lead.textContent = error
      ? error
      : data?.deferred
        ? "Syncing has resumed for your media apps. Finish the tracker list whenever you like: held titles are not sent to your trackers until you resolve them."
        : ACTIVE_INITIAL_SYNC_STATUSES.has(status)
        ? "The first transfer is still running. Scheduled sync stays on hold until it finishes."
        : held || interrupted
          ? "Held watches stay on this page. Retry a destination here, or expand an ID or date hold to fix a title without leaving this page. Scheduled sync stays on hold until this is resolved."
          : leftOut && !data?.holdsSync
            ? "Syncing has resumed. The titles you left out are not sent to that server until you resolve them. Hold sync again takes the choice back."
          : status && status !== "not_started"
            ? "The first transfer finished. New activity follows each server's sync role."
            : "When setup sends missing watches to your apps, progress and holds show up here.";
    if (error) lead.setAttribute("role", "alert");
    else lead.removeAttribute("role");
  }
}

// Looks up, in the background, which shows Plekt holds under each held title so the fix buttons can say
// what they would change. Redraws once when anything new arrived.
let prefetching = false;
function prefetchMatches(data) {
  if (prefetching || !data || isDemoMode() || !state.token) return;
  const queries = initialSyncFixQueries(data);
  if (!queries.length) return;
  prefetching = true;
  loadInitialSyncMatches(queries)
    .then((loaded) => { if (loaded.length && state.activeView === "initialSync") renderInitialSyncPage(); })
    .catch(() => {})
    .finally(() => { prefetching = false; });
}

async function lookUpRow(query) {
  const response = await fetch("/api/setup/initial-sync/matches", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify({ items: [query] }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not look up this title (${response.status}).`);
  return body.matches?.[0]?.candidates?.[0] || null;
}

// Saved fixes queue one recheck per destination. The list stays usable meanwhile: more fixes can be saved while
// a recheck runs, and they are picked up by the next pass.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isActive = (status) => ACTIVE_INITIAL_SYNC_STATUSES.has(String(status || "").toLowerCase());
async function waitUntilIdle(destination, { first = false } = {}) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (!first || attempt) await sleep(2000);
    const data = (await loadInitialSyncSummary().catch(() => null)) || currentInitialSyncSummary();
    const entry = (data?.destinations || []).find((item) => transferDestinationKey(item) === destination);
    if (!isActive(data?.status) && !isActive(entry?.status)) return;
  }
}
const recheckQueue = new Set();
let draining = false;
async function drainRechecks() {
  draining = true;
  try {
    while (recheckQueue.size) {
      const destination = recheckQueue.values().next().value;
      recheckQueue.delete(destination);
      startInitialSyncFixes(destination);
      await waitUntilIdle(destination, { first: true });
      const accepted = await resendTransferDestination(destination);
      if (accepted) await waitUntilIdle(destination);
      finishInitialSyncFixes(destination);
    }
  } finally {
    draining = false;
  }
}
function queueRecheck(destination) {
  recheckQueue.add(destination);
  if (!draining) drainRechecks().catch(() => {});
}

// Fixes saved before a refresh still owe their destination a recheck; the queue itself does not survive one.
let resumedPending = false;
function resumePendingRechecks() {
  if (resumedPending) return;
  resumedPending = true;
  for (const destination of pendingFixDestinations()) queueRecheck(destination);
}

// Fix match / Fix watch date open the normal dialogs on this page. Once a change is saved the destination is
// rechecked on its own, exactly as the Retry held button does.
async function openInPageFix(button) {
  const kind = button.dataset.initialSyncFix;
  const type = button.dataset.type === "movie" ? "movie" : "episode";
  const title = button.dataset.title || "";
  const destination = button.dataset.destination || "";
  const query = {
    title, type,
    season: button.dataset.season != null && button.dataset.season !== "" ? Number(button.dataset.season) : null,
    episode: button.dataset.episode != null && button.dataset.episode !== "" ? Number(button.dataset.episode) : null,
  };
  let rowId = button.dataset.rowId || "";
  let watchedAt = button.dataset.watchedAt || "";
  if (!rowId) {
    const found = await lookUpRow(query);
    rowId = found?.rowId || "";
    watchedAt = watchedAt || found?.lastWatchedAt || "";
  }
  if (!rowId) {
    setMessage?.(`Plekt has no history record for ${title} to fix. Run Recheck, or fix it from the title page once it appears.`, "error");
    return;
  }
  const { loadRouteModule } = await import("./route-modules.js?v=2.8.0.0.12");
  const dialogs = await loadRouteModule("edit-dialogs");
  const rowKey = button.dataset.rowKey || "";
  // The dialog closes the moment a show is chosen; the row shows the work and the rest happens in the background.
  const started = () => beginInitialSyncSave(rowKey, destination, "match");
  const failed = () => failInitialSyncSave(rowKey);
  // The row turns to "Saved" as soon as the change is stored, not when the dialog finishes loading metadata.
  let savedOnce = false;
  const saved = async () => {
    if (savedOnce) return;
    savedOnce = true;
    clearInitialSyncMatches();
    markInitialSyncFix(rowKey, destination);
    // Other trackers holding the same show are updated and rechecked too.
    for (const target of markInitialSyncFixEverywhere(query, kind, destination)) queueRecheck(target);
  };
  if (kind === "date") {
    dialogs.openEditDateDialog(null, rowId, watchedAt, saved, {});
    return;
  }
  let candidateDetails = {};
  try { candidateDetails = JSON.parse(button.dataset.candidateDetails || "{}") || {}; } catch { candidateDetails = {}; }
  const candidateTvdbIds = String(button.dataset.candidateTvdb || "").split(",").map((id) => id.trim()).filter(Boolean);
  let neverWatchedRows = {};
  try { neverWatchedRows = JSON.parse(button.dataset.candidateRows || "{}") || {}; } catch { neverWatchedRows = {}; }
  // Two same-named shows that were both marked watched: the dialog's "In Plekt" cards offer Never watched.
  // A catalogue title can already end in its year ("Swamp Thing (2019)"); the year is added once.
  const onNeverWatched = ({ tvdb, title: shown, year }) => {
    const name = String(shown || title).replace(/\s*\(\d{4}\)\s*$/, "") || title;
    return confirmUnwatch({
      request: { rowId: neverWatchedRows[tvdb] },
      title: name,
      label: year || "",
      heading: `Never watched ${name}${year ? ` (${year})` : ""}`,
      confirmLabel: "Never watched",
      query,
      destination,
      rowKey,
    });
  };
  dialogs.openFixMatchDialog(null, rowId, title, type, saved, candidateTvdbIds.length > 1
    ? { background: true, onStart: started, onFail: failed, onRematched: saved, headerTitle: `Which ${title} is it?`, candidateTvdbIds, candidateDetails, neverWatchedRows, onNeverWatched: Object.keys(neverWatchedRows).length ? onNeverWatched : null, introText: `Plekt holds ${candidateTvdbIds.length} different ${type === "movie" ? "films" : "shows"} called ${title}. ${type === "movie" ? "Pick the right film." : onNeverWatched && Object.keys(neverWatchedRows).length ? "If you never watched one of them, choose Never watched this one under it. Otherwise pick the show it should be: that changes only the first show listed, and Plekt never merges them." : "This changes only the first show listed, and Plekt never merges them. Pick the show it should be."} The other matches are behind Show other matches.` }
    : { background: true, onStart: started, onFail: failed, onRematched: saved, headerTitle: `Fix match · ${title}` });
}

// "Never watched" (one of two same-named shows, chosen in the Fix match dialog) and "Mark unwatched" (the titles
// in one row). Either way, after a confirmation that says what is removed and where, Plekt drops those watches and
// marks them unwatched on every server and tracker. Every destination holding the title is then rechecked, exactly
// as after a Fix match.
async function postUnwatch(request, confirm) {
  const response = await fetch("/api/setup/initial-sync/never-watched", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, confirm }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Mark unwatched failed (${response.status}).`);
  return body;
}

function unwatchBody(title, label) {
  return `${title}${label ? ` (${label})` : ""} will be marked unwatched everywhere.`;
}

function unwatchSummary(title, label, result) {
  const failed = (result.targets || []).reduce((sum, target) => sum + (Number(target.failed) || 0), 0);
  return `${title} marked unwatched.${result.failed || failed ? " Some could not be removed: check the log." : ""}`;
}

// Resolves true once the person confirmed (false when they cancelled). The removal itself runs in the background:
// the list is usable again at once, the row shows the progress, and the destinations are rechecked when it is done.
async function confirmUnwatch({ request, title, label = "", heading, confirmLabel = "Mark unwatched", query, destination, rowKey }) {
  // The dialog needs nothing from the server, so it opens at once even while the server is busy; a refusal (two
  // shows share the name) comes back with the removal and puts the row back with the reason.
  const confirmed = await openConfirmDialog({ title: heading, body: unwatchBody(title, label), confirmLabel, danger: true });
  if (!confirmed) return false;
  beginInitialSyncSave(rowKey, destination, "unwatch");
  postUnwatch(request, true)
    .then((result) => {
      clearInitialSyncMatches();
      markInitialSyncFix(rowKey, destination, "unwatch");
      for (const target of markInitialSyncFixEverywhere(query, "match", destination, undefined, "unwatch")) queueRecheck(target);
      setMessage?.(unwatchSummary(title, label, result), "success");
    })
    .catch((error) => {
      failInitialSyncSave(rowKey);
      setMessage?.(error?.message || "Could not mark that unwatched.", "error");
    });
  return true;
}

function queryOf(dataset, title) {
  return {
    title, type: dataset.type === "movie" ? "movie" : "episode",
    season: dataset.season != null && dataset.season !== "" ? Number(dataset.season) : null,
    episode: dataset.episode != null && dataset.episode !== "" ? Number(dataset.episode) : null,
  };
}

// The Mark unwatched button on a row: exactly the episodes (or the film) that row lists.
async function openMarkUnwatched(button) {
  const title = button.dataset.title || "";
  let items = [];
  try { items = JSON.parse(button.dataset.items || "[]") || []; } catch { items = []; }
  await confirmUnwatch({
    request: { items },
    title,
    heading: `Mark ${title} unwatched`,
    query: queryOf({ type: button.dataset.type, season: items[0]?.season ?? "", episode: items[0]?.episode ?? "" }, title),
    destination: button.dataset.destination || "",
    rowKey: button.dataset.rowKey || "",
  });
}

export async function loadInitialSyncPage() {
  const status = pageStatus();
  if (status) status.textContent = "Refreshing…";
  try {
    await loadInitialSyncSummary();
    renderInitialSyncPage();
    if (status) status.textContent = "";
    resumePendingRechecks();
  } catch (error) {
    renderInitialSyncPage(currentInitialSyncSummary(), error?.message || initialSyncLoadError());
    if (status) status.textContent = "";
    setMessage?.(error?.message || "Initial sync could not be loaded.", "error");
  }
}

function bindPageEvents() {
  if (listenersBound) return;
  listenersBound = true;
  document.addEventListener("click", (event) => {
    const refresh = event.target?.closest?.("#initialSyncPageRefresh");
    if (refresh) {
      event.preventDefault?.();
      loadInitialSyncPage().catch(() => {});
      return;
    }
    if (handleLeftOutClick(event.target, {
      destinationFor: (key) => currentInitialSyncSummary()?.destinations?.find((entry) => transferDestinationKey(entry) === key),
      repaint: () => renderInitialSync(),
      apply: applyInitialSyncSummary,
      notify: (text, tone) => setMessage?.(text, tone),
    })) {
      event.preventDefault?.();
      return;
    }
    const fix = event.target?.closest?.("[data-initial-sync-fix]");
    if (fix) {
      event.preventDefault?.();
      if (fix.disabled) return;
      fix.disabled = true;
      const rowKey = fix.dataset.rowKey || "";
      markInitialSyncOpening(rowKey, true);
      openInPageFix(fix)
        .catch((error) => setMessage?.(error?.message || "Could not open that fix.", "error"))
        .finally(() => { fix.disabled = false; markInitialSyncOpening(rowKey, false); });
      return;
    }
    const defer = event.target?.closest?.("[data-initial-sync-defer]");
    if (defer) {
      event.preventDefault?.();
      if (defer.disabled) return;
      defer.disabled = true;
      const on = defer.dataset.initialSyncDefer === "on";
      setInitialSyncDeferred(on)
        .then(() => setMessage?.(on ? "Syncing has resumed. The tracker list is waiting here whenever you want it." : "Sync is on hold again until the tracker list is finished.", "success"))
        .catch((error) => setMessage?.(error?.message || "Could not change that.", "error"))
        .finally(() => { defer.disabled = false; });
      return;
    }
    const unwatch = event.target?.closest?.("[data-initial-sync-unwatch]");
    if (unwatch) {
      event.preventDefault?.();
      if (unwatch.disabled) return;
      unwatch.disabled = true;
      openMarkUnwatched(unwatch)
        .catch((error) => setMessage?.(error?.message || "Could not mark that unwatched.", "error"))
        .finally(() => { unwatch.disabled = false; });
      return;
    }
    const toggle = event.target?.closest?.("[data-initial-sync-expand]");
    if (!toggle) return;
    event.preventDefault?.();
    const card = toggle.closest("[data-initial-sync-hold-group]");
    if (!card) return;
    const open = card.getAttribute("data-expanded") === "true";
    card.setAttribute("data-expanded", open ? "false" : "true");
    toggle.setAttribute("aria-expanded", open ? "false" : "true");
  });
  document.addEventListener("plekt:initial-sync-updated", () => {
    if (state.activeView === "initialSync") renderInitialSyncPage();
  });
}

export function initInitialSyncPage(callbacks = {}) {
  setMessage = typeof callbacks.setMessage === "function" ? callbacks.setMessage : () => {};
  bindPageEvents();
}

export function startInitialSyncPage() {
  if (!state.token || isDemoMode()) {
    renderInitialSyncPage(null, "");
    return;
  }
  loadInitialSyncPage().catch(() => {});
}

export function stopInitialSyncPage() {}
