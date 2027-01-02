// The Requests page: what the open account has asked for on Seerr and, for a request manager,
// everybody's requests with approve, decline and retry.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, movieTmdbHref, openConfirmDialog, tvShowTmdbHref } from "./utils.js?v=2.8.0.0.13";
import { hydratePosters, posterMarkup, proxiedArtworkUrl, tmdbPoster } from "./images.js?v=2.8.0.0.13";
import { fetchTmdbDetails } from "./tmdb.js?v=2.8.0.0.13";
import { tvSeasonAvailability } from "./media-detail-shared.js?v=2.8.0.0.13";
import { applySeerrAccess, seerrPageAccount } from "./seerr-capabilities.js?v=2.8.0.0.13";
import { currentSeerrStatus, knownSeerrStatus, loadSeerrStatus, postToSeerr, seasonNames, STATE_LABELS } from "./seerr-requests.js?v=2.8.0.0.13";
import { startNextSeasons, stopNextSeasons } from "./next-season-offers.js?v=2.8.0.0.13";

const byId = (id) => document.getElementById(id);
// Titles and availability are looked up a few rows at a time.
const LOOKUPS_AT_ONCE = 3;

let setMessage = () => {};
let isOpen = false;
let managesRequests = false;
// What is on screen. Another tab, filter, account or connection gets a new object, and an answer for an old one is dropped.
// `next` counts Seerr's own rows. `moved` counts those that left Seerr's list through this page.
const newList = (scope, filter) => ({ scope, filter, rows: [], next: 0, total: 0, moved: 0, silent: [], loading: false, loaded: false, error: "" });
let list = newList("mine", "pending");

// ── Loading ────────────────────────────────────────────────────────────────

function openList({ scope = list.scope, filter = list.filter } = {}) {
  list = newList(scope, filter);
  if (isOpen && state.token && state.seerrConfigured) void loadMore();
  else draw();
}

async function askForRows({ scope, filter }, skip) {
  try {
    const query = new URLSearchParams({ scope, filter, skip, account: seerrPageAccount() });
    const response = await fetch(`/api/seerr/requests?${query}`, { headers: buildAuthHeaders(state.token) });
    return await response.json();
  } catch {
    return { ok: false, error: "Plekt did not answer. Try again." };
  }
}

async function loadMore() {
  const asked = list;
  if (asked.loading || asked.next === null) return;
  const more = byId("requestsMore");
  // A button that is switched off while it loads drops the focus.
  const isPressed = document.activeElement === more;
  Object.assign(asked, { loading: true, error: "" });
  draw();
  const { moved } = asked;
  let answer = await askForRows(asked, asked.next);
  // Rows that left Seerr's list since the last page have moved the others up, so those are asked for as well.
  const gone = asked.loaded && answer.ok ? asked.total - answer.total : 0;
  if (asked === list && gone > 0) answer = await askForRows(asked, Math.max(0, asked.next - gone));
  if (asked !== list) return;
  // The account has another connection by now. Taking it over opens a new list.
  if (answer.seerr && answer.seerr.connection !== state.seerrConnection && applySeerrAccess(answer.seerr)) return;
  if (answer.managesRequests !== undefined) managesRequests = answer.managesRequests;
  if (asked.scope === "all" && !managesRequests && !answer.ok) {
    setMessage(answer.error, "error");
    return openList({ scope: "mine" });
  }
  asked.loading = false;
  if (!answer.ok) {
    asked.error = answer.error || "Plekt could not load the requests.";
    draw();
    if (isPressed && isFocusLost(more)) more.focus();
    return;
  }
  const known = new Map(asked.rows.map((row) => [row.id, row]));
  const added = answer.requests.filter((request) => !known.has(request.id));
  for (const request of answer.requests) if (known.has(request.id)) Object.assign(known.get(request.id), request);
  asked.rows.push(...added);
  Object.assign(asked, { loaded: true, total: answer.total, next: answer.next === null ? null : answer.next - (asked.moved - moved), silent: answer.silent });
  draw();
  // The button that was pressed goes away with the last page.
  if (isPressed && isFocusLost(more)) (asked.next === null ? (added[0] && rowElement(added[0])?.querySelector("a, button")) || byId("requestsRefresh") : more).focus();
  void lookUp(asked, added.filter((row) => !row.title && row.tmdbId), readTitle);
  void lookUp(asked, added.filter((row) => row.tmdbId), (row) => knownSeerrStatus(row.mediaType, row.tmdbId));
}

async function lookUp(asked, rows, read) {
  const waiting = [...rows];
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
    while (asked === list && waiting.length) {
      const row = waiting.shift();
      await read(row);
      if (asked === list) drawRow(row);
    }
  }));
}

async function readTitle(row) {
  const details = await Promise.resolve(fetchTmdbDetails(row.mediaType, String(row.tmdbId), "", {}, { light: true, immediate: true })).catch(() => null);
  if (details) row.found = { title: details.title || details.name || "", year: String(details.release_date || details.first_air_date || "").slice(0, 4), posterPath: details.poster_path || "" };
}

// ── What to show ───────────────────────────────────────────────────────────

const LABELS = { ...STATE_LABELS, available: ["Available"], partial: ["Partly available"], completed: ["Completed on Seerr"] };
const OWNED_CLASSES = { available: "seerr-owned-pill", partial: "seerr-owned-pill seerr-owned-pill-partial" };

/** Whether the media servers have what was requested: "available", "partial", or "" for no and for not known. */
function availabilityOf({ mediaType, tmdbId, is4k, seasons }) {
  const status = currentSeerrStatus(mediaType, tmdbId);
  if (mediaType === "movie" || !seasons.length) {
    if (is4k ? status.available4k : status.available) return "available";
    return (is4k ? status.partial4k : status.partial) ? "partial" : "";
  }
  const counts = seasons.map((number) => {
    const season = tvSeasonAvailability(status, number);
    return { released: Number(season?.released || 0), owned: Number((is4k ? season?.available4k : season?.available) || 0) };
  });
  if (counts.every(({ released, owned }) => released > 0 && owned >= released)) return "available";
  return counts.some(({ owned }) => owned > 0) ? "partial" : "";
}

const rowState = (row) => availabilityOf(row) || (row.downloading ? "downloading" : row.state);
const isTv = (row) => row.mediaType === "tv";
const titleOf = (row) => row.title || row.found?.title || `${isTv(row) ? "Show" : "Movie"}${row.tmdbId ? ` ${row.tmdbId}` : ""}`;
const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const ACTION_LABELS = {
  cancel: ["Cancel request", "Cancelling…"],
  approve: ["Approve", "Approving…"],
  decline: ["Decline", "Declining…"],
  retry: ["Retry", "Retrying…"],
};

function rowHtml(row) {
  const title = titleOf(row);
  const path = row.posterPath || row.found?.posterPath || "";
  const poster = posterMarkup({ title, poster_url: /^https?:/i.test(path) ? proxiedArtworkUrl(path) : tmdbPoster(path, row.tmdbId, row.mediaType) }, "request-row-poster-image");
  const href = !row.tmdbId ? "" : isTv(row) ? tvShowTmdbHref(row.tmdbId, title) : movieTmdbHref(row.tmdbId, title);
  const link = (className, content, extra = "") => (href
    ? `<a class="${className}" href="${escapeAttribute(href)}" data-media-card-href="${escapeAttribute(href)}"${extra}>${content}</a>`
    : `<span class="${className}"${extra}>${content}</span>`);
  const what = [row.year || row.found?.year, isTv(row) ? "TV show" : "Movie", row.seasons.length ? capitalized(seasonNames(row.seasons)) : "", row.is4k ? "4K" : ""].filter(Boolean).join(" · ");
  const day = row.requestedAt ? new Date(row.requestedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
  const when = [day ? `Requested ${day}` : "Requested", row.requester ? `by ${row.requester}` : ""].filter(Boolean).join(" ");
  const current = rowState(row);
  const [label, , about = ""] = LABELS[current] || ["Not known"];
  const note = row.state === "failed" && !row.actions.includes("retry") ? "Ask your Seerr administrator to retry it." : "";
  const actions = row.actions.map((action) => `
    <button class="${action === "approve" ? "button-primary" : "button-ghost"} button-small" type="button" data-request-action="${action}" aria-label="${escapeAttribute(`${ACTION_LABELS[action][0]}: ${title}`)}"${row.busy ? " disabled" : ""}>${ACTION_LABELS[action][row.busy === action ? 1 : 0]}</button>`).join("");
  return `
    <li class="request-row" data-request-id="${row.id}">
      ${link("request-row-poster", poster, ' tabindex="-1" aria-hidden="true"')}
      <div class="request-row-body">
        ${link("request-row-title", escapeHtml(title))}
        <span class="request-row-meta">${escapeHtml(what)}</span>
        <span class="request-row-meta">${escapeHtml(when)}</span>
        ${note ? `<span class="request-row-meta">${note}</span>` : ""}
      </div>
      <div class="request-row-side">
        <span class="rating-pill ${OWNED_CLASSES[current] || "seerr-note-pill"}"${about ? ` title="${escapeAttribute(about)}"` : ""}>${escapeHtml(label)}</span>
        ${actions ? `<div class="request-row-actions">${actions}</div>` : ""}
      </div>
    </li>`;
}

const rowElement = (row) => byId("requestsRows").querySelector(`[data-request-id="${row.id}"]`);

/** Whether nothing has the keyboard any more, or only an element that is on its way out. An open dialog keeps it. */
const isFocusLost = (leaving) => [null, document.body, leaving].includes(document.activeElement) && !document.querySelector(".confirm-dialog");

/** Puts the keyboard on a row: on one of its buttons if that can be pressed, else on its title. */
function focusRow(row, action) {
  const element = rowElement(row);
  const target = (action && element?.querySelector(`[data-request-action="${action}"]:not(:disabled)`)) || element?.querySelector("a.request-row-title");
  target?.focus();
}

/** Draws rows again. Whoever is on one with the keyboard stays there. */
function keepRowFocus(drawRows) {
  const focused = byId("requestsRows").contains(document.activeElement) ? document.activeElement : null;
  const id = Number(focused?.closest("[data-request-id]")?.dataset.requestId);
  drawRows();
  if (focused && !focused.isConnected) focusRow({ id }, focused.dataset.requestAction);
}

function drawRow(row) {
  const element = rowElement(row);
  if (!element) return;
  keepRowFocus(() => { element.outerHTML = rowHtml(row); });
  hydratePosters(rowElement(row));
}

const messageHtml = (title, text = "") => `<div class="empty-log"><b>${escapeHtml(title)}</b>${text ? `<span>${escapeHtml(text)}</span>` : ""}</div>`;

function emptyHtml() {
  if (!state.seerrMode && !state.configLoaded) return loadingHtml();
  if (!state.seerrConfigured) {
    return state.seerrMode === "unmatched"
      ? messageHtml("No Seerr account yet", "This Plekt account is not matched to a Seerr account. Ask the administrator to match it in Settings > Users.")
      : messageHtml("Seerr is not connected", "Requests show here once this account has a Seerr connection.");
  }
  if (list.loading) return loadingHtml();
  if (!list.loaded) return "";
  if (list.next !== null) return messageHtml("None among the newest requests", "Load more to look further back.");
  if (list.scope === "mine") return messageHtml("No requests yet", "What you request from a movie or show page shows here.");
  return messageHtml(list.filter === "pending" ? "Nothing is awaiting approval" : "No requests here");
}

const loadingHtml = () => `<div class="empty-log empty-log--loading"><span class="empty-log-spinner" aria-hidden="true"></span><div><b>Loading requests…</b><span>Seerr asks its Radarr and Sonarr servers first, so this can take a moment.</span></div></div>`;

function draw() {
  const usable = state.seerrConfigured;
  byId("requestsControls").classList.toggle("hidden", !usable);
  byId("requestsScopes").classList.toggle("hidden", !managesRequests);
  for (const button of byId("requestsScopes").querySelectorAll("[data-request-scope]")) {
    const isCurrent = button.dataset.requestScope === list.scope;
    button.classList.toggle("active", isCurrent);
    button.setAttribute("aria-pressed", String(isCurrent));
    if (button.dataset.requestScope === "mine") button.textContent = state.seerrActsFor ? `Requests by ${state.seerrActsFor}` : "My requests";
  }
  byId("requestsFilterField").classList.toggle("hidden", list.scope !== "all");
  byId("requestsFilter").value = list.filter;
  const notes = [
    state.seerrActsFor && usable ? `You have ${state.seerrActsFor}'s account open, so what you do here goes out as their Seerr account.` : "",
    list.silent.length ? `${list.silent.map(capitalized).join(" and ")} did not answer Seerr, so downloads may be out of date.` : "",
  ].filter(Boolean);
  byId("requestsNotice").textContent = notes.join(" ");
  keepRowFocus(() => { byId("requestsRows").innerHTML = list.rows.map(rowHtml).join(""); });
  byId("requestsEmpty").innerHTML = list.rows.length ? "" : emptyHtml();
  byId("requestsStatus").textContent = list.error;
  const more = byId("requestsMore");
  more.classList.toggle("hidden", !usable || list.next === null || (list.loading && !list.rows.length));
  more.disabled = list.loading;
  more.textContent = list.loading ? "Loading…" : list.error ? "Try again" : "Load more";
  hydratePosters(byId("requestsRows"));
}

// ── Actions ────────────────────────────────────────────────────────────────

const CONFIRM = {
  cancel: (row) => ({ title: "Cancel this request?", body: `The request for ${titleOf(row)} is removed from Seerr.`, confirmLabel: "Cancel request", cancelLabel: "Keep it", danger: true }),
  decline: (row) => ({ title: "Decline this request?", body: `${row.requester} asked for ${titleOf(row)}.`, confirmLabel: "Decline", cancelLabel: "Go back", danger: true }),
};

function doneMessage(action, now) {
  if (action === "cancel") return "Request cancelled.";
  if (action === "decline") return "Request declined.";
  if (now === "failed") return "Seerr could not send this request on, so it is marked as failed.";
  return action === "approve" ? "Request approved." : "Seerr is sending the request on again.";
}

async function act(row, action) {
  const asked = list;
  const isStillThere = () => asked === list && asked.rows.includes(row) && !row.busy;
  if (!isStillThere()) return;
  if (CONFIRM[action]) {
    const isConfirmed = await openConfirmDialog(CONFIRM[action](row));
    // The button that opened the dialog can have been drawn again meanwhile.
    if (isFocusLost()) focusRow(row, action);
    if (!isConfirmed || !isStillThere()) return;
  }
  const connection = state.seerrConnection;
  row.busy = action;
  drawRow(row);
  const result = await postToSeerr("/api/seerr/request-action", { requestId: row.id, action, scope: asked.scope });
  row.busy = "";
  if (connection !== state.seerrConnection) return;
  setMessage(result.ok ? doneMessage(action, result.request?.state) : result.error || "Plekt could not send this to Seerr.", result.ok && result.request?.state !== "failed" ? "success" : "error");
  const checked = row.tmdbId ? loadSeerrStatus(row.mediaType, row.tmdbId, { force: true }) : null;
  // Another tab or filter was opened meanwhile, and may still show the request as it was.
  if (asked !== list) return isOpen ? openList() : undefined;
  takeOver(row, result);
  await checked;
  if (asked === list) drawRow(row);
}

/** Shows a request as Seerr has it now, and notes when it left the list Seerr pages through. */
function takeOver(row, { request, removed }) {
  // Seerr has no filter for declined, so that one pages through everything.
  const isListed = (current) => list.scope === "mine" || ["all", "declined"].includes(list.filter) || current === list.filter;
  if (removed || (request && isListed(row.state) && !isListed(request.state))) {
    list.total -= 1;
    list.moved += 1;
    if (list.next !== null) list.next = Math.max(0, list.next - 1);
  }
  if (!removed) {
    Object.assign(row, request);
    return drawRow(row);
  }
  const index = list.rows.indexOf(row);
  list.rows.splice(index, 1);
  draw();
  if (!isFocusLost()) return;
  const neighbour = list.rows[index] || list.rows[index - 1];
  ((neighbour && rowElement(neighbour)?.querySelector("a.request-row-title")) || byId("requestsRefresh")).focus();
}

// ── Page ───────────────────────────────────────────────────────────────────

function reload() {
  openList();
  void startNextSeasons(byId("nextSeasons"), reload);
}

/** Called on every render of the page, and loads once per visit. */
export function startRequestsPage() {
  if (isOpen) return;
  isOpen = true;
  reload();
}

export function stopRequestsPage() {
  if (!isOpen) return;
  isOpen = false;
  stopNextSeasons();
  list = newList(list.scope, list.filter);
}

export function initRequestsPage(callbacks) {
  ({ setMessage } = callbacks);
  byId("requestsScopes").addEventListener("click", (event) => {
    const scope = event.target.closest("[data-request-scope]")?.dataset.requestScope;
    if (scope && scope !== list.scope) openList({ scope, filter: "pending" });
  });
  byId("requestsFilter").addEventListener("change", (event) => openList({ filter: event.target.value }));
  byId("requestsRefresh").addEventListener("click", reload);
  byId("requestsMore").addEventListener("click", () => void loadMore());
  byId("requestsRows").addEventListener("click", (event) => {
    const button = event.target.closest("[data-request-action]");
    const id = Number(button?.closest("[data-request-id]")?.dataset.requestId);
    const row = list.rows.find((request) => request.id === id);
    if (row) void act(row, button.dataset.requestAction);
  });
  // Another account, Seerr or match, or none any more.
  document.addEventListener("plekt:seerr-access", () => {
    managesRequests = false;
    openList({ scope: "mine", filter: "pending" });
    if (isOpen) void startNextSeasons(byId("nextSeasons"), reload);
  });
}
