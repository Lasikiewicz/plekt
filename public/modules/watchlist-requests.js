// The Seerr state or Request button on the watchlist cards. A long list must not have every title checked on the
// media servers, so the cards read what Seerr alone says: only for cards on screen, one group at a time. The full
// check runs when Request is pressed.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { escapeHtml } from "./utils.js?v=2.8.0.0.13";
import { applySeerrAccess, seerrPageFields } from "./seerr-capabilities.js?v=2.8.0.0.13";
import { renderCardRequest, requestFromSeerrButton } from "./seerr-requests.js?v=2.8.0.0.13";

const GROUP = 20;
const FRESH_MS = 3 * 60 * 1000;
const RETRY_MS = 30 * 1000;
const SLOT = "[data-watchlist-request]";

let panel = null;
let observer = null;
let connection = ""; // the one everything below was read through
let failedAt = 0; // 0 as soon as another try is due
let failure = "";
let failedKeys = [];
let downAt = 0; // when Seerr last failed to answer, until it answers again
let round = 0;
let running = false;
const known = new Map(); // by "movie:603": { readAt (when it was asked), status }, without a status when Seerr could not tell
const wanted = new Set();

const slots = () => [...(panel?.querySelectorAll(SLOT) || [])];
const isFresh = (key) => { const { readAt = 0 } = known.get(key) || {}; return readAt > downAt && Date.now() - readAt < FRESH_MS; };

function fill(slot) {
  // Something was pressed here and is still on its way. It announces its result.
  if (slot.querySelector("[data-seerr-busy]")) return;
  const key = slot.dataset.watchlistRequest;
  const title = slot.dataset.title || "";
  const [mediaType, tmdbId] = key.split(":");
  const { status, readAt } = known.get(key) || {};
  const html = renderCardRequest(mediaType, tmdbId, status ? { ...status, readAt } : null, { title, downAt }).trim();
  if (html === slot.seerrHtml) return;
  const hadFocus = slot.contains(document.activeElement);
  slot.seerrHtml = html;
  slot.innerHTML = html;
  // Many cards have the same button, so each names its title for a screen reader.
  slot.querySelectorAll("button").forEach((button) => button.setAttribute("aria-label", `${button.textContent.trim()}: ${title}`));
  if (hadFocus) (slot.querySelector("button") || slot.closest(".shared-media-card")?.querySelector(".shared-media-card-title"))?.focus({ preventScroll: true });
}

function showFailure(message) {
  const old = panel?.querySelector(".watchlist-request-note");
  const hadFocus = Boolean(old?.contains(document.activeElement));
  old?.remove();
  if (message && slots().length) panel.insertAdjacentHTML("afterbegin", `<p class="watchlist-request-note" role="status">${escapeHtml(`Request states could not be read. ${message}`)} <button class="button-ghost" type="button" data-watchlist-request-retry>Try again</button></p>`);
  if (hadFocus) panel.querySelector("[data-watchlist-request-retry], .shared-media-card-title")?.focus();
}

/** Takes the connection the page uses now. What was read through another one is dropped, and late answers with it. */
function useConnection() {
  if (connection === state.seerrConnection) return;
  connection = state.seerrConnection;
  // A slow answer from before does not hold up the new ones.
  round += 1;
  running = false;
  failedAt = 0;
  downAt = 0;
  known.clear();
  wanted.clear();
  showFailure("");
}

async function readGroup(keys) {
  const page = seerrPageFields();
  // Something can be requested while this is on its way. What is said about it then counts, not this.
  const readAt = Date.now();
  let body = null;
  try {
    const response = await fetch(`/api/seerr/title-states?${new URLSearchParams({ ...page, titles: keys.join(",") })}`, { headers: buildAuthHeaders(state.token) });
    body = await response.json();
  } catch { /* said below */ }
  if (page.connection !== state.seerrConnection) return;
  // The match or the address changed after the page was drawn. Taking it over draws the cards again.
  if (body?.seerr && body.seerr.connection !== page.connection && applySeerrAccess(body.seerr)) return;
  if (!body?.ok) {
    failedAt = Date.now();
    downAt = failedAt;
    failure = body?.error || "Plekt did not answer.";
    failedKeys = keys;
    // Every card may show an older state, which is only the last known one now.
    slots().forEach(fill);
    showFailure(failure);
    return;
  }
  const wasDown = downAt > 0;
  failedAt = 0;
  downAt = 0;
  for (const key of keys) known.set(key, { readAt, status: body.titles[key] });
  slots().filter((slot) => wasDown || keys.includes(slot.dataset.watchlistRequest)).forEach(fill);
  showFailure("");
  // The cards that failed are asked for again when they are on screen, also when another group found Seerr working.
  if (wasDown) watchSlots();
}

async function readWanted() {
  if (running) return;
  running = true;
  const mine = round;
  try {
    while (mine === round && wanted.size && state.seerrConfigured && Date.now() - failedAt >= RETRY_MS) {
      // Only cards that are still there, as the page may have changed while the last group was read.
      const shown = new Set(slots().map((slot) => slot.dataset.watchlistRequest));
      const keys = [...wanted].filter((key) => shown.has(key) && !isFresh(key)).slice(0, GROUP);
      if (!keys.length) { wanted.clear(); break; }
      keys.forEach((key) => wanted.delete(key));
      await readGroup(keys);
    }
  } finally {
    if (mine === round) running = false;
  }
}

function want(keys) {
  keys.filter((key) => !isFresh(key)).forEach((key) => wanted.add(key));
  void readWanted();
}

function watchSlots() {
  observer?.disconnect();
  if (!state.seerrConfigured) return;
  if (typeof IntersectionObserver !== "function") { want(slots().map((slot) => slot.dataset.watchlistRequest)); return; }
  // With posters only, a card's text is hidden, so it is read when the card is opened.
  observer ??= new IntersectionObserver((entries) => {
    const seen = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target.dataset.watchlistRequest);
    if (seen.length) want(seen);
  }, { rootMargin: "300px 0px" });
  slots().forEach((slot) => observer.observe(slot));
}

function onClick(event) {
  const retry = event.target.closest("[data-watchlist-request-retry]");
  if (retry) {
    // The note stays until there is an answer, so the focus has a place.
    retry.textContent = "Trying again…";
    failedAt = 0;
    want(failedKeys);
    watchSlots();
    return;
  }
  const button = event.target.closest(`${SLOT} [data-seerr-media-type]`);
  if (!button) return;
  // The detail pages listen for these buttons on the whole document.
  event.preventDefault();
  event.stopPropagation();
  void requestFromSeerrButton(button, { check: true });
}

/** Called after every render of the watchlist, and when the page learns which Seerr the account uses. */
export function showWatchlistRequests(element) {
  if (panel !== element) {
    panel = element;
    panel.addEventListener("click", onClick);
  }
  useConnection();
  slots().forEach(fill);
  // Drawing the page again took the message away, and the next try is not due yet.
  if (Date.now() - failedAt < RETRY_MS) showFailure(failure);
  watchSlots();
}

document.addEventListener("plekt:seerr-title", ({ detail }) => {
  // After a change of connection every card is drawn anew anyway.
  if (!panel || connection !== state.seerrConnection) return;
  const key = `${detail.mediaType}:${detail.tmdbId}`;
  slots().filter((slot) => slot.dataset.watchlistRequest === key).forEach(fill);
});
