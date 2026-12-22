// Show rewatch on TV Show detail (plan/active/show-rewatch, Step 5): the
// header progress text, Options entry, season and episode controls, and the Start,
// Status and Stop dialogs. media-detail-show.js only calls the *SlotHtml
// helpers; each returns a slot this module refills whenever the rewatch
// status changes, so Start, Stop, Retry and Mark Rewatched never need a
// full page render. Clicks are wired here through one delegated listener.
// TV only: movie detail never calls these helpers.
import { state } from "./state.js?v=2.7.1.0.1";
import { escapeAttribute, escapeHtml, registerConfirmDialog, releaseConfirmDialog, trapDialogKey } from "./utils.js?v=2.7.1.0.1";
import { buildAuthHeaders } from "./auth.js?v=2.7.1.0.1";
import { calendarStateFromIso, formatCalendarDisplay, mountCalendarPicker } from "./calendar-picker.js?v=2.7.1.0.1";
import { serverLabel as serverName } from "./rewatch-server-labels.js?v=2.7.1.0.1";

export const REWATCH_START_WARNING = "Starting a rewatch clears playback positions on episodes reset on selected servers. Stopping restores watched status but cannot recover those positions.";
const REWATCH_INTRO = "Keeps all previous watch history in Plekt and your trackers, and marks these episodes unwatched on the selected media apps so you can watch them again.";
const POLL_MS = 8000;
const STALE_MS = 20000;
const STATE_LABELS = {
  reading: "Checking", checking: "Checking", reset: "Reset", already_unplayed: "Already unwatched", resetting: "Resetting",
  reset_failed: "Reset failed", reset_progress_failed: "Reset, position not cleared", unknown: "Could not be checked", not_found: "Not on this server, skipped", paused: "Paused",
  restoring: "Restoring", restore_failed: "Restore failed", restored: "Restored", completed: "Rewatched", cancelled: "Cancelled", removed: "Server removed",
};

const cache = new Map(); // show key -> { rewatch, connections, loadedAt, error }
const inflight = new Map();
let pollTimer = 0;

const text = (value) => String(value ?? "").trim();
const pad = (value) => String(value).padStart(2, "0");
const code = (season, episode) => `S${pad(season)}E${pad(episode)}`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const headers = () => buildAuthHeaders(state.token);
const activeShow = () => state.activeShowRenderContext?.show || null;

function showQuery(show = {}) {
  return { id: text(show.id), title: text(show.title), tmdbId: text(show.tmdb_id), tvdbId: text(show.tvdb_id), imdbId: text(show.imdb_id) };
}
function showKey(show) {
  const q = showQuery(show || {});
  return [q.tmdbId, q.tvdbId, q.imdbId, q.title.toLowerCase()].join("|");
}
const entryFor = (show) => (show ? cache.get(showKey(show)) || null : null);
const summaryFor = (show) => entryFor(show)?.rewatch || null;

// ---- Watched episodes in scope (mirrors expandRewatchEpisodes on the server) ----

const isWatchedRow = (row = {}) => !["unwatched", "unplayed"].includes(text(row.sync_action || row.syncAction || "watched").toLowerCase());
const int = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));

export function rewatchScopeEpisodes(show = {}, { scope, season = null, episode = null, includeSpecials = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const row of show.episodes || []) {
    const s = int(row.season);
    const e = int(row.episode);
    const key = text(row.media_key || row.mediaKey);
    if (s == null || e == null || !key || !isWatchedRow(row)) continue;
    const coords = `${s}:${e}`;
    if (seen.has(coords) || seen.has(key)) continue;
    let inScope = false;
    if (scope === "show") inScope = s > 0 || includeSpecials;
    else if (scope === "season") inScope = s === int(season);
    else if (scope === "from_episode") inScope = (s === int(season) && e >= int(episode)) || (s > int(season) && (s > 0 || includeSpecials));
    if (!inScope) continue;
    seen.add(coords);
    seen.add(key);
    out.push({ key, season: s, episode: e });
  }
  return out;
}

// ---- Status loading -----------------------------------------------------------

async function api(path, { method = "GET", body = null, query = null } = {}) {
  const url = new URL(`/api/rewatch/${path}`, window.location.origin);
  for (const [key, value] of Object.entries(query || {})) if (value) url.searchParams.set(key, value);
  const response = await fetch(url, { method, headers: headers(), cache: "no-store", ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw Object.assign(new Error(data.error || `Rewatch request failed (${response.status})`), { status: response.status, code: data.code });
  return data;
}

export function loadRewatchStatus(show, { force = false } = {}) {
  if (!show?.title && !show?.tmdb_id && !show?.tvdb_id) return Promise.resolve(null);
  const key = showKey(show);
  const existing = cache.get(key);
  if (!force && existing && Date.now() - existing.loadedAt < STALE_MS) return Promise.resolve(existing);
  if (inflight.has(key)) return inflight.get(key);
  const request = api("show", { query: showQuery(show) })
    .then((data) => ({ rewatch: data.rewatch || null, connections: data.connections || [], loadedAt: Date.now(), error: "" }))
    // Non-admin sessions and older servers get no rewatch controls.
    .catch((error) => ({ ...(existing || { rewatch: null, connections: [] }), loadedAt: Date.now(), error: error.message, unavailable: error.status === 401 || error.status === 403 || error.status === 404 }))
    .then((entry) => {
      cache.set(key, entry);
      fillRewatchSlots();
      schedulePoll();
      return entry;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
}

// Card banner data: the run summary already cached for this show, only while its run is active. Never fetches.
export function cachedActiveRewatchSummary(show = {}) {
  const summary = summaryFor(show);
  return summary?.active ? summary : null;
}

function setSummary(show, rewatch) {
  const entry = entryFor(show) || { connections: [] };
  cache.set(showKey(show), { ...entry, rewatch: rewatch || null, loadedAt: Date.now(), error: "" });
  fillRewatchSlots();
  schedulePoll();
}

const needsPolling = (summary) => Boolean(summary && (summary.setupPending || summary.restorationPending > 0
  || (summary.connections || []).some((conn) => ["reading", "checking", "resetting", "restoring"].some((label) => conn.states?.[label]))));

function schedulePoll() {
  clearTimeout(pollTimer);
  const show = activeShow();
  if (!show || !needsPolling(summaryFor(show))) return;
  pollTimer = setTimeout(() => {
    if (document.querySelector?.("[data-rewatch-slot]")) loadRewatchStatus(activeShow(), { force: true });
  }, POLL_MS);
}

// ---- Slots --------------------------------------------------------------------

function episodeIndex(summary) {
  const byKey = new Map();
  const byCoords = new Map();
  for (const season of summary?.seasons || []) {
    for (const episode of season.episodes || []) {
      byKey.set(episode.key, episode);
      byCoords.set(`${episode.season}:${episode.episode}`, episode);
    }
  }
  return { byKey, byCoords };
}

// Decision 26: a reachable server without the show or episode is skipped
// ("not_found"), or left unknown when that cannot be said for sure. With no
// target left that can play it, the episode is unavailable.
const episodeUnavailable = (entry) => entry?.status === "pending" && (entry.targets || []).length > 0
  && entry.targets.every((target) => target.state === "not_found" || (target.state === "unknown" && /not found/i.test(target.error || "")));
const episodeSyncIssue = (entry) => (entry?.targets || []).some((target) => /failed|paused/.test(target.state) || (target.error && !["unknown", "not_found"].includes(target.state)));

function pendingEpisodes(summary) {
  return (summary?.seasons || []).flatMap((season) => season.episodes || []).filter((episode) => episode.status === "pending");
}

function headerInner(show) {
  const entry = entryFor(show);
  const summary = entry?.rewatch;
  if (!summary) return "";
  if (summary.active) {
    return `<button class="rewatch-text-action rewatch-progress-text" type="button" data-rewatch-open="status" aria-label="Rewatching, ${summary.completed} of ${summary.total} episodes. Open rewatch status">Rewatching · ${summary.completed} of ${summary.total}</button>`;
  }
  const left = (summary.outstandingTargetIds || []).length;
  return `<button class="rewatch-text-action rewatch-progress-text is-restoring" type="button" data-rewatch-open="status">Restoring · ${left} left</button>`;
}

function toolsInner(show) {
  const entry = entryFor(show);
  if (!entry || entry.unavailable) return "";
  if (entry.rewatch?.active) return `<button class="action-pill" type="button" data-rewatch-open="stop"><svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11.534 7h3.932a.25.25 0 0 1 .192.41l-1.966 2.36a.25.25 0 0 1-.384 0l-1.966-2.36a.25.25 0 0 1 .192-.41zm-11 2h3.932a.25.25 0 0 0 .192-.41L2.692 6.23a.25.25 0 0 0-.384 0L.342 8.59A.25.25 0 0 0 .534 9z"/><path d="M8 3c-1.552 0-2.94.707-3.857 1.818a.5.5 0 1 1-.771-.636A6.002 6.002 0 0 1 13.917 7H12.9A5.002 5.002 0 0 0 8 3zM3.1 9a5.002 5.002 0 0 0 8.757 2.182.5.5 0 1 1 .771.636A6.002 6.002 0 0 1 2.083 9H3.1z"/></svg><span>Stop rewatch</span></button>`;
  if (!rewatchScopeEpisodes(show, { scope: "show", includeSpecials: true }).length) return "";
  return `<button class="action-pill" type="button" data-rewatch-open="start" data-rewatch-scope="show"><svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11.534 7h3.932a.25.25 0 0 1 .192.41l-1.966 2.36a.25.25 0 0 1-.384 0l-1.966-2.36a.25.25 0 0 1 .192-.41zm-11 2h3.932a.25.25 0 0 0 .192-.41L2.692 6.23a.25.25 0 0 0-.384 0L.342 8.59A.25.25 0 0 0 .534 9z"/><path d="M8 3c-1.552 0-2.94.707-3.857 1.818a.5.5 0 1 1-.771-.636A6.002 6.002 0 0 1 13.917 7H12.9A5.002 5.002 0 0 0 8 3zM3.1 9a5.002 5.002 0 0 0 8.757 2.182.5.5 0 1 1 .771.636A6.002 6.002 0 0 1 2.083 9H3.1z"/></svg><span>Rewatch show</span></button>`;
}

function seasonInner(show, season, slot = "season") {
  const entry = entryFor(show);
  if (!entry || entry.unavailable) return "";
  if (slot === "season-banner" || slot === "season-progress") {
    if (!entry.rewatch?.active) return "";
    const episodes = entry.rewatch.seasons?.find((item) => Number(item.season) === season)?.episodes || [];
    const pending = episodes.filter((episode) => episode.status === "pending").length;
    if (slot === "season-banner") return pending ? '<span class="now-rewatch-banner">Rewatching</span>' : "";
    const completed = episodes.filter((episode) => episode.status === "completed").length;
    return pending + completed
      ? `<span class="season-row-col">${completed} of ${pending + completed} rewatched</span>`
      : "";
  }
  if (entry.rewatch?.active) return "";
  if (!rewatchScopeEpisodes(show, { scope: "season", season }).length) return "";
  return `<button class="action-pill" type="button" data-rewatch-open="start" data-rewatch-scope="season" data-rewatch-season="${season}">Rewatch season</button>`;
}

function episodeInner(show, data, slot = "episode") {
  const actions = slot === "episode-actions";
  const entry = entryFor(show);
  if (!entry || entry.unavailable) return "";
  const summary = entry.rewatch;
  const { byKey, byCoords } = episodeIndex(summary);
  const item = (data.key && byKey.get(data.key)) || byCoords.get(`${data.season}:${data.episode}`) || null;
  if (summary?.active && item) {
    const label = `${code(item.season, item.episode)}`;
    if (item.status !== "pending") return "";
    if (slot === "episode-banner") return `<span class="now-rewatch-banner">Rewatch pending</span>`;
    if (actions) return `<button class="episode-menu-action" type="button" data-rewatch-mark="${escapeAttribute(item.key)}" data-rewatch-label="${escapeAttribute(label)}">Mark Rewatched</button>`;
    return episodeSyncIssue(item) && !episodeUnavailable(item)
      ? `<span class="rewatch-status-text is-issue" title="${escapeAttribute(item.targets.map((t) => t.error).filter(Boolean).join("; "))}">Sync issue</span>`
      : "";
  }
  if (slot === "episode-banner") return "";
  if (summary && !summary.active && item && (item.targets || []).some((target) => /restor/.test(target.state) && target.state !== "restored")) {
    return actions ? "" : `<span class="rewatch-status-text">Restoring</span>`;
  }
  if (!actions || summary?.active || data.watched !== "1" || data.season == null || data.season === "") return "";
  return `<button class="episode-menu-action" type="button" data-rewatch-open="start" data-rewatch-scope="from_episode" data-rewatch-season="${escapeAttribute(data.season)}" data-rewatch-episode="${escapeAttribute(data.episode)}">Rewatch from here</button>`;
}

function slotInner(slot, show) {
  const kind = slot.dataset.rewatchSlot;
  if (kind === "header") return headerInner(show);
  if (kind === "tools") return toolsInner(show);
  if (kind === "season" || kind === "season-banner" || kind === "season-progress") return seasonInner(show, Number(slot.dataset.season), kind);
  if (["episode", "episode-actions", "episode-banner"].includes(kind)) return episodeInner(show, { key: slot.dataset.key, season: slot.dataset.season, episode: slot.dataset.episode, watched: slot.dataset.watched }, kind);
  return "";
}

export function fillRewatchSlots(root = document) {
  const show = activeShow();
  const focused = typeof document !== "undefined" ? document.activeElement : null;
  const focusedSlot = focused?.closest?.("[data-rewatch-slot]") || null;
  const focusKey = focused ? ["rewatchOpen", "rewatchMark", "rewatchScope"].map((name) => focused.dataset?.[name] || "").join("|") : "";
  const slots = typeof root?.querySelectorAll === "function" ? root.querySelectorAll("[data-rewatch-slot]") : null;
  for (const slot of slots?.[Symbol.iterator] ? slots : []) {
    const next = slotInner(slot, show);
    // Compare with what was rendered, not the live DOM: an opened menu adds
    // `open` and the browser re-serializes escapes, so innerHTML never matches.
    if (renderedMarkup(slot) === next) {
      rendered.set(slot, next);
      continue;
    }
    const openIndexes = [...slot.querySelectorAll("details")].flatMap((menu, index) => (menu.open ? [index] : []));
    slot.innerHTML = next;
    rendered.set(slot, next);
    // A status refresh must not close a menu the user has open.
    const menus = slot.querySelectorAll("details");
    for (const index of openIndexes) menus[index]?.setAttribute("open", "");
    // A refill replaced the focused control: keep focus on its replacement.
    if (slot === focusedSlot) focusFallback({ slot, focusKey });
  }
  syncPosterBanner(root, show);
}

// The Show Detail poster carries the same static Rewatching banner as the dashboard cards while a run is active.
function syncPosterBanner(root, show) {
  const frame = root?.querySelector?.(".immersive-poster-frame");
  if (!frame) return;
  const active = Boolean(entryFor(show)?.rewatch?.active);
  const banner = frame.querySelector(":scope > .now-rewatch-banner");
  if (active && !banner) frame.insertAdjacentHTML("afterbegin", `<span class="now-rewatch-banner">Rewatching</span>`);
  else if (!active && banner) banner.remove();
}

// Markup last written into each slot. Slots first rendered by the page hooks
// are compared through a template, so serialization differences do not count.
const rendered = new WeakMap();
function renderedMarkup(slot) {
  if (rendered.has(slot)) return rendered.get(slot);
  const expected = slotInner(slot, activeShow());
  const live = slot.cloneNode(true);
  live.querySelectorAll("details[open]").forEach((menu) => menu.removeAttribute("open"));
  if (live.innerHTML === expected) {
    rendered.set(slot, expected);
    return expected;
  }
  return null;
}

// Hooks called by media-detail-show.js. Each returns slot markup filled from
// the cached status; the header hook also loads the status when stale.
export function rewatchHeaderSlotHtml(show) {
  if (show) queueMicrotask(() => loadRewatchStatus(show));
  return `<span class="rewatch-slot" data-rewatch-slot="header">${headerInner(show)}</span>`;
}
export function rewatchToolsSlotHtml(show) {
  return `<span class="rewatch-slot" data-rewatch-slot="tools">${toolsInner(show)}</span>`;
}
export function rewatchSeasonSlotHtml(season, slot = "season") {
  return `<span class="rewatch-slot" data-rewatch-slot="${slot}" data-season="${Number(season)}">${seasonInner(activeShow(), Number(season), slot)}</span>`;
}
// Stored coordinates come from the watch row when there is one, so a
// from-episode start matches what the server expands.
export function rewatchEpisodeSlotHtml(episode = {}, slot = "episode") {
  const row = episode.watched || null;
  const data = {
    key: text(row?.media_key || row?.mediaKey), season: text(row?.season ?? episode.seasonNumber), episode: text(row?.episode ?? episode.episodeNumber), watched: row ? "1" : "0",
  };
  return `<div class="rewatch-slot${slot === "episode" ? " rewatch-episode-slot" : ""}" data-rewatch-slot="${slot}" data-key="${escapeAttribute(data.key)}" data-season="${escapeAttribute(data.season)}" data-episode="${escapeAttribute(data.episode)}" data-watched="${data.watched}">${episodeInner(activeShow(), data, slot)}</div>`;
}

// ---- Focus ----------------------------------------------------------------------

const isVisible = (el) => Boolean(el?.isConnected && el.getClientRects?.().length);
const FOCUSABLE = "button:not(:disabled), summary, a[href], input:not(:disabled)";
const cssAttr = (value) => String(value).replace(/["\\]/g, "\\$&");
let lastOpener = null;
let lastReturn = null; // a visible control to return focus to (the menu trigger for a menu item)
let lastReturnSelector = ""; // durable query for lastReturn after a slot refill replaces the node

export function episodeCardMenuHtml(episode, playHistory, ratingAction, watchAction) {
  const latestPlay = playHistory
    .reduce((latest, play) => !latest || play.watched_at > latest.watched_at ? play : latest, null);
  const editWatchDate = latestPlay
    ? `<button class="episode-menu-action edit-date-icon-btn" type="button" data-edit-id="${escapeAttribute(latestPlay.id || episode.watched?.id || "")}" data-watched-at="${escapeAttribute(latestPlay.watched_at || "")}">Edit watch date</button>`
    : "";

  return `
    ${rewatchEpisodeSlotHtml(episode, "episode-banner")}
    <details class="episode-card-menu" name="episode-card-options">
      <summary aria-label="More options for ${escapeAttribute(code(episode.seasonNumber, episode.episodeNumber))}">&#8942;</summary>
      <div class="episode-card-menu-panel">
        ${ratingAction}
        ${watchAction}
        ${rewatchEpisodeSlotHtml(episode, "episode-actions")}
        ${editWatchDate}
      </div>
    </details>`;
}

export function replaceEpisodeCard(currentNode, replacement) {
  const currentMenu = currentNode.querySelector?.(".episode-card-menu");
  const replacementMenu = replacement.querySelector?.(".episode-card-menu");
  const restoreMenuFocus = currentMenu?.contains(document.activeElement);
  if (currentMenu?.open && replacementMenu) replacementMenu.open = true;
  currentNode.replaceWith(replacement);
  if (restoreMenuFocus) replacementMenu?.querySelector("summary")?.focus();
}

function slotFocusSelector(slot) {
  const data = slot?.dataset || {};
  if (!data.rewatchSlot) return "";
  return `[data-rewatch-slot="${cssAttr(data.rewatchSlot)}"]${data.season != null && data.season !== "" ? `[data-season="${cssAttr(data.season)}"]` : ""}${data.episode != null && data.episode !== "" ? `[data-episode="${cssAttr(data.episode)}"]` : ""}${data.key ? `[data-key="${cssAttr(data.key)}"]` : ""}`;
}

// Where focus goes back to: the opener while it is visible, else the same
// control after a refill, else the opener's menu trigger, else the rewatch progress text
// or the Options button.
function focusFallback({ opener = null, slot = opener?.closest?.("[data-rewatch-slot]") || null, focusKey = "", returnSelector = "" } = {}) {
  if (typeof document === "undefined") return;
  if (isVisible(opener)) return opener.focus();
  const liveReturn = returnSelector ? document.querySelector(returnSelector) : null;
  if (isVisible(liveReturn)) return liveReturn.focus();
  const data = slot?.dataset || {};
  const slotSelector = slotFocusSelector(slot) || (data.rewatchSlot ? `[data-rewatch-slot="${cssAttr(data.rewatchSlot)}"]` : "");
  const liveSlot = slot?.isConnected ? slot : slotSelector ? document.querySelector(slotSelector) : null;
  const [open, mark, scope] = focusKey.split("|");
  const menuSummary = liveSlot?.closest("details")?.querySelector("summary");
  const candidates = [
    // Menu-launched dialogs return to More/Options, not the hidden menu item.
    menuSummary,
    liveSlot && open && !menuSummary ? liveSlot.querySelector(`[data-rewatch-open="${cssAttr(open)}"]${scope ? `[data-rewatch-scope="${cssAttr(scope)}"]` : ""}`) : null,
    liveSlot && mark ? liveSlot.querySelector(`[data-rewatch-mark="${cssAttr(mark)}"]`) : null,
    ...(liveSlot ? liveSlot.querySelectorAll(FOCUSABLE) : []),
    document.querySelector('[data-rewatch-slot="header"] button'),
    document.querySelector(".actions-tools-dropdown > summary"),
  ];
  candidates.find(isVisible)?.focus?.();
}

// ---- Dialog shell ---------------------------------------------------------------

function openDialog({ title, bodyHtml, actionsHtml, onMount }) {
  const opener = lastOpener || document.activeElement;
  const returnTo = lastReturn;
  const returnSelector = lastReturnSelector;
  lastReturn = null;
  lastReturnSelector = "";
  const openerSlot = opener?.closest?.("[data-rewatch-slot]") || null;
  const openerKey = ["rewatchOpen", "rewatchMark", "rewatchScope"].map((name) => opener?.dataset?.[name] || "").join("|");
  lastOpener = null;
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay confirm-dialog-overlay rewatch-dialog-overlay";
  let busy = false;
  const close = () => {
    if (!releaseConfirmDialog(close)) return;
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    const liveReturn = returnSelector ? document.querySelector(returnSelector) : null;
    if (isVisible(liveReturn)) liveReturn.focus();
    else if (isVisible(returnTo)) returnTo.focus();
    else focusFallback({ opener, slot: openerSlot, focusKey: openerKey, returnSelector });
  };
  const dismiss = () => { if (!busy) close(); };
  const onKeydown = (event) => trapDialogKey(event, overlay, dismiss);
  registerConfirmDialog(close);
  const titleId = `rewatchDialogTitle${Date.now()}`;
  overlay.innerHTML = `<div class="edit-dialog confirm-dialog rewatch-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
    <div class="confirm-dialog-header"><h3 id="${titleId}">${escapeHtml(title)}</h3></div>
    <div class="confirm-dialog-content rewatch-dialog-content">${bodyHtml}<p class="rewatch-dialog-status" role="status" aria-live="polite"></p></div>
    <div class="edit-dialog-actions confirm-dialog-actions">${actionsHtml}</div>
  </div>`;
  overlay.addEventListener("click", (event) => { if (event.target === overlay) dismiss(); });
  overlay.querySelectorAll("[data-rewatch-close]").forEach((button) => button.addEventListener("click", dismiss));
  document.addEventListener("keydown", onKeydown, true);
  document.body.appendChild(overlay);
  const statusEl = overlay.querySelector(".rewatch-dialog-status");
  const handle = {
    overlay, close,
    setBusy(value) { busy = value; overlay.querySelectorAll(".confirm-dialog-actions button").forEach((button) => { button.disabled = value || button.dataset.disabledByState === "1"; }); },
    status(message, tone = "") { statusEl.textContent = message || ""; statusEl.className = `rewatch-dialog-status${tone ? ` is-${tone}` : ""}`; statusEl.setAttribute("role", tone === "error" ? "alert" : "status"); },
  };
  onMount?.(handle);
  (overlay.querySelector("[data-rewatch-autofocus]") || overlay.querySelector(".confirm-dialog-actions button:not(:disabled)"))?.focus?.();
  return handle;
}

function overlapNotice(summary) {
  if (!summary) return "";
  if (summary.active) return "A rewatch of this show is already running. Stop it before starting another; there is one rewatch per show.";
  return `Plekt is still restoring watched status from the last rewatch (${plural((summary.outstandingTargetIds || []).length, "server change")} left). A new rewatch can start once those are confirmed, or once that server is removed.`;
}

// ---- Start ------------------------------------------------------------------

function scopeLabel(scope, season, episode, count) {
  const episodes = plural(count, "watched episode");
  if (scope === "season") return `${Number(season) === 0 ? "Specials" : `Season ${season}`} · ${episodes}`;
  if (scope === "from_episode") return `From ${code(season, episode)} onward · ${episodes}`;
  return `Whole show · ${episodes}`;
}

async function openStartDialog(trigger) {
  const show = activeShow();
  if (!show) return;
  const scope = trigger.dataset.rewatchScope || "show";
  const season = trigger.dataset.rewatchSeason ?? null;
  const episode = trigger.dataset.rewatchEpisode ?? null;
  const entry = await loadRewatchStatus(show, { force: true });
  const connections = entry?.connections || [];
  const summary = entry?.rewatch || null;
  const requestId = globalThis.crypto?.randomUUID?.() || `rw-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const count = (includeSpecials) => rewatchScopeEpisodes(show, { scope, season, episode, includeSpecials }).length;
  const title = scope === "season" ? `Rewatch ${Number(season) === 0 ? "specials" : `season ${season}`}` : scope === "from_episode" ? `Rewatch from ${code(season, episode)}` : "Rewatch show";
  const serverRows = connections.map((conn) => {
    const id = `rewatchConn${escapeAttribute(conn.connectionId)}`;
    const reasonId = `${id}Reason`;
    return `<label class="rewatch-server${conn.eligible ? "" : " is-blocked"}" for="${id}">
      <input type="checkbox" id="${id}" value="${escapeAttribute(conn.connectionId)}" data-rewatch-conn ${conn.eligible ? "checked" : "disabled"} ${conn.eligible ? "" : `aria-describedby="${reasonId}"`} />
      <span><b>${escapeHtml(serverName(conn, connections))}</b>${conn.eligible ? "" : `<span class="rewatch-server-reason" id="${reasonId}">Not available: ${escapeHtml(conn.reason)}</span>`}</span>
    </label>`;
  }).join("");
  const overlap = overlapNotice(summary);
  const dialog = openDialog({
    title,
    bodyHtml: `
      <p class="confirm-dialog-body">${escapeHtml(REWATCH_INTRO)}</p>
      <p class="rewatch-scope-summary" data-rewatch-count>${escapeHtml(scopeLabel(scope, season, episode, count(false)))}</p>
      ${scope === "from_episode" ? `<p class="rewatch-dialog-note">Includes later seasons. Specials are not included.</p>` : ""}
      ${scope === "show" ? `<label class="rewatch-specials"><input type="checkbox" data-rewatch-specials /> <span>Include specials <span class="rewatch-dialog-note">Specials are reset on servers and tracked here, but never shown in Up Next.</span></span></label>` : ""}
      <fieldset class="rewatch-servers"><legend>Media servers to reset</legend>${serverRows || `<p class="rewatch-dialog-note">No media server is connected, so there is nothing to reset.</p>`}</fieldset>
      <p class="rewatch-dialog-warning">${escapeHtml(REWATCH_START_WARNING)}</p>
      ${overlap ? `<p class="rewatch-dialog-notice" role="note">${escapeHtml(overlap)}</p>` : ""}`,
    actionsHtml: `<button class="button-ghost" type="button" data-rewatch-close>Cancel</button><button class="button-primary" type="button" data-rewatch-start>Start rewatch</button>`,
  });
  const { overlay } = dialog;
  const startButton = overlay.querySelector("[data-rewatch-start]");
  const specials = () => Boolean(overlay.querySelector("[data-rewatch-specials]")?.checked);
  const selected = () => [...overlay.querySelectorAll("[data-rewatch-conn]:checked")].map((input) => input.value);
  const refresh = () => {
    const n = count(specials());
    overlay.querySelector("[data-rewatch-count]").textContent = scopeLabel(scope, season, episode, n);
    const blocked = Boolean(overlap) || n === 0 || !selected().length;
    startButton.disabled = blocked;
    startButton.dataset.disabledByState = blocked ? "1" : "";
    if (!overlap) dialog.status(n === 0 ? "There are no watched episodes in this scope." : !selected().length ? "Select at least one media server." : "");
  };
  overlay.addEventListener("change", refresh);
  refresh();
  startButton.addEventListener("click", async () => {
    dialog.setBusy(true);
    dialog.status("Starting rewatch…");
    try {
      const body = { show: showQuery(show), scope, requestId, includeSpecials: scope === "show" && specials(), targetConnectionIds: selected() };
      if (scope !== "show") body.season = Number(season);
      if (scope === "from_episode") body.episode = Number(episode);
      const data = await api("start", { method: "POST", body });
      setSummary(show, data.rewatch);
      dialog.setBusy(false);
      dialog.close();
      loadRewatchStatus(show, { force: true });
    } catch (error) {
      dialog.setBusy(false);
      dialog.status(error.message, "error");
    }
  });
}

// ---- Status, Retry and Stop -------------------------------------------------------

function connectionLines(summary, connections) {
  return (summary.connections || []).map((conn) => {
    const parts = Object.entries(conn.states || {}).map(([label, n]) => `${n} ${STATE_LABELS[label] || label}`.toLowerCase());
    return `<li><b>${escapeHtml(serverName(conn, connections))}</b>: ${escapeHtml(parts.join(", ") || "no changes")}</li>`;
  }).join("");
}

// The episode's own name: the summary's episodeTitle, else the Show Detail
// row. Never the stored "Show - S01E01" title.
function episodeName(entry) {
  const own = text(entry.episodeTitle);
  if (own) return own;
  const row = (state.showModalEpisodes || []).find((ep) => Number(ep.seasonNumber) === Number(entry.season) && Number(ep.episodeNumber) === Number(entry.episode));
  const title = text(row?.title);
  return title && !/S\d+E\d+/i.test(title) ? title : "";
}

function statusBody(summary, connections) {
  const pending = pendingEpisodes(summary);
  const next = pending[0];
  const missing = pending.filter(episodeUnavailable);
  const errors = summary.errors || [];
  return `
    ${summary.active
      ? `<p class="rewatch-scope-summary">${escapeHtml(`${summary.completed} of ${summary.total} episodes rewatched`)}</p>
         ${next ? `<p class="confirm-dialog-body">Next: ${escapeHtml(`${code(next.season, next.episode)}${episodeName(next) ? ` ${episodeName(next)}` : ""}`)}</p>` : ""}
         <p class="rewatch-dialog-note">Earlier watches stay in your history. The total stays fixed while the rewatch runs.</p>`
      : `<p class="confirm-dialog-body">This rewatch has ended. Plekt is still restoring watched status on ${escapeHtml(plural((summary.outstandingTargetIds || []).length, "server change"))}. Restores to offline servers wait until the server is back.</p>`}
    ${summary.setupPending ? `<p class="rewatch-dialog-notice">Waiting for a selected server to confirm which episodes are watched. Nothing has been reset yet. Retry, or stop the rewatch to cancel it.</p>` : ""}
    ${missing.length ? `<div class="rewatch-dialog-notice"><p>${escapeHtml(`Not in your library: ${missing.map((ep) => code(ep.season, ep.episode)).join(", ")}.`)}</p><p>These episodes still count toward the total, so the rewatch cannot finish without them. Restore library access on your media server, or stop the rewatch.</p></div>` : ""}
    ${connectionLines(summary, connections) ? `<div><b class="rewatch-dialog-subhead">Servers</b><ul class="rewatch-server-states">${connectionLines(summary, connections)}</ul></div>` : ""}
    ${errors.length ? `<div><b class="rewatch-dialog-subhead">Sync issues</b><ul class="rewatch-errors">${errors.slice(0, 20).map((error) => `<li><span>${escapeHtml(`${serverName(error, connections)}: ${error.error}`)}</span>${(summary.retryTargetIds || []).includes(error.targetId) ? `<button class="rewatch-text-action" type="button" data-rewatch-retry="${escapeAttribute(error.targetId)}">Retry</button>` : ""}</li>`).join("")}</ul>${errors.length > 20 ? `<p class="rewatch-dialog-note">${errors.length - 20} more not shown.</p>` : ""}</div>` : ""}`;
}

async function openStatusDialog() {
  const show = activeShow();
  if (!show) return;
  const entry = await loadRewatchStatus(show, { force: true });
  const summary = entry?.rewatch;
  if (!summary) return;
  const dialog = openDialog({
    title: summary.active ? "Rewatch in progress" : "Rewatch restoring",
    bodyHtml: statusBody(summary, entry.connections || []),
    actionsHtml: `<button class="button-ghost" type="button" data-rewatch-close>Close</button>${summary.retryEligible ? `<button class="button-ghost" type="button" data-rewatch-retry="">Retry now</button>` : ""}${summary.active ? `<button class="button-danger" type="button" data-rewatch-stop-open>Stop rewatch</button>` : ""}`,
  });
  dialog.overlay.addEventListener("click", async (event) => {
    const retry = event.target.closest("[data-rewatch-retry]");
    if (retry) {
      dialog.setBusy(true);
      dialog.status("Retrying…");
      try {
        await api("retry", { method: "POST", body: { runId: summary.runId, ...(retry.dataset.rewatchRetry ? { targetId: retry.dataset.rewatchRetry } : {}) } });
        dialog.status("Retry started. Status updates in a moment.");
        setTimeout(() => loadRewatchStatus(show, { force: true }), 1500);
      } catch (error) {
        dialog.status(error.message, "error");
      }
      dialog.setBusy(false);
      return;
    }
    if (event.target.closest("[data-rewatch-stop-open]")) {
      dialog.close();
      openStopDialog();
    }
  });
}

async function openStopDialog() {
  const show = activeShow();
  if (!show) return;
  const entry = await loadRewatchStatus(show, { force: true });
  const summary = entry?.rewatch;
  if (!summary?.active) return openStatusDialog();
  const pending = pendingEpisodes(summary).length;
  const dialog = openDialog({
    title: "Stop rewatch",
    bodyHtml: `
      <p class="confirm-dialog-body">Stop ends the whole rewatch now. ${escapeHtml(plural(pending, "episode"))} you have not rewatched yet will be marked watched again on the servers where Plekt reset them. Episodes you already rewatched keep their new play.</p>
      <p class="rewatch-dialog-note">Only episodes Plekt itself reset are restored. Plekt history and your trackers are not changed. Plex cannot set a past date, so restored Plex episodes show today as their last viewed date. Restores to offline servers wait until they are back, and an episode playing now is restored when playback ends. Playback positions cleared at Start are not recovered.</p>`,
    actionsHtml: `<button class="button-ghost" type="button" data-rewatch-close data-rewatch-autofocus>Keep rewatching</button><button class="button-danger" type="button" data-rewatch-stop>Stop rewatch</button>`,
  });
  dialog.overlay.querySelector("[data-rewatch-stop]").addEventListener("click", async () => {
    dialog.setBusy(true);
    dialog.status("Stopping…");
    try {
      const data = await api("stop", { method: "POST", body: { runId: summary.runId } });
      // Step 5 Results: after a confirmed Stop the dialog closes and restore progress
      // shows on the Restoring text (setSummary re-renders it), so no outcome text stays behind.
      setSummary(show, data.rewatch);
      dialog.close();
    } catch (error) {
      dialog.setBusy(false);
      dialog.status(error.message, "error");
    }
  });
}

// ---- Mark Rewatched, Decisions 29 and 33 --------------------------------
// The shared watch-date picker, defaulting to now, with days before the run's
// start disabled. A same-day time before Start is refused by the server
// (409 REWATCH_DATE_BEFORE_START) and its message is shown here.

function markWatched(button) {
  const show = activeShow();
  const summary = summaryFor(show);
  if (!summary?.active) return;
  const label = button.dataset.rewatchLabel || "Episode";
  const startedAt = new Date(Number(summary.startedAt) || Date.now());
  const pickerState = calendarStateFromIso(new Date().toISOString());
  const dialog = openDialog({
    title: `Mark ${label} as rewatched`,
    bodyHtml: `
      <p class="confirm-dialog-body">Records a new play for this rewatch and sends it to your other media servers and Trakt. Earlier plays stay in your history.</p>
      <p class="rewatch-dialog-note">${escapeHtml(`The date must be on or after the rewatch started (${formatCalendarDisplay(startedAt)}).`)}</p>
      <div class="watch-date-calendar-slot rewatch-date-slot"></div>`,
    actionsHtml: `<button class="button-ghost" type="button" data-rewatch-close>Cancel</button><button class="button-primary" type="button" data-rewatch-mark-confirm data-rewatch-autofocus>Mark Rewatched</button>`,
  });
  const dateSlot = dialog.overlay.querySelector(".rewatch-date-slot");
  mountCalendarPicker(dateSlot, pickerState, { showConfirm: false, minDate: startedAt });
  // The picker re-renders on each choice; keep keyboard focus inside it.
  const keepFocus = (selector) => { if (!dateSlot.contains(document.activeElement)) dateSlot.querySelector(selector)?.focus?.(); };
  dateSlot.addEventListener("click", (event) => { const nav = event.target.closest?.("[data-wd-nav]")?.dataset.wdNav; keepFocus(nav ? `[data-wd-nav="${nav}"]:not(:disabled), .wd-day.is-selected` : ".wd-day.is-selected"); });
  dateSlot.addEventListener("change", (event) => { if (event.target.matches?.("[data-wd-month-select], [data-wd-year-select]")) keepFocus("[data-wd-month-toggle], .wd-day:not(:disabled)"); });
  dialog.overlay.querySelector("[data-rewatch-mark-confirm]").addEventListener("click", async () => {
    const hour = dateSlot.querySelector("[data-wd-hour]");
    const minute = dateSlot.querySelector("[data-wd-minute]");
    if (hour) pickerState.selected.setHours(Number(hour.value));
    if (minute) pickerState.selected.setMinutes(Number(minute.value));
    pickerState.selected.setSeconds(0, 0);
    dialog.setBusy(true);
    dialog.status("Saving…");
    try {
      await api("mark-watched", { method: "POST", body: { runId: summary.runId, episodeKey: button.dataset.rewatchMark, watchedAt: pickerState.selected.toISOString() } });
      dialog.setBusy(false);
      dialog.close();
      await loadRewatchStatus(show, { force: true });
    } catch (error) {
      dialog.setBusy(false);
      dialog.status(error.code === "REWATCH_DATE_BEFORE_START"
        ? `That is before this rewatch started (${formatCalendarDisplay(startedAt)}). Choose that time or later. The episode stays pending.`
        : error.message, "error");
    }
  });
}

// ---- Wiring -----------------------------------------------------------------------

function onClick(event) {
  const openEpisodeMenu = document.querySelector(".episode-card-menu[open]");
  if (openEpisodeMenu && !openEpisodeMenu.contains(event.target)) openEpisodeMenu.open = false;

  const opener = event.target.closest?.("[data-rewatch-open]");
  const mark = event.target.closest?.("[data-rewatch-mark]");
  if (!opener && !mark) return;
  if (opener && opener.closest(".rewatch-dialog-overlay")) return;
  event.preventDefault();
  lastOpener = opener || mark;
  // Before the menu closes: return focus to its trigger ("More" or "Options").
  const menu = lastOpener.closest("details");
  const summary = menu?.querySelector(":scope > summary") || null;
  lastReturn = summary || lastOpener;
  const slot = lastOpener.closest("[data-rewatch-slot]");
  const slotSel = slotFocusSelector(slot);
  lastReturnSelector = summary && slotSel
    ? `${slotSel} details > summary`
    : summary?.closest(".actions-tools-dropdown")
      ? ".actions-tools-dropdown > summary"
      : "";
  event.target.closest("details[open]")?.removeAttribute("open");
  document.querySelectorAll(".actions-tools-dropdown[open]").forEach((menuEl) => menuEl.removeAttribute("open"));
  if (mark) return markWatched(mark);
  const kind = opener.dataset.rewatchOpen;
  if (kind === "start") return openStartDialog(opener);
  if (kind === "stop") return openStopDialog();
  return openStatusDialog();
}

if (typeof document !== "undefined" && !globalThis.__plektRewatchWired) {
  globalThis.__plektRewatchWired = true;
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const menu = event.target.closest?.(".episode-card-menu[open]");
    if (!menu) return;
    menu.open = false;
    menu.querySelector("summary")?.focus();
    event.preventDefault();
    event.stopPropagation();
  }, true);
}
