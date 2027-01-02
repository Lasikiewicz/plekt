// Offers the next season of a show the user has finished, on the show page and at the top of the Requests page. The
// server works out what is offered and remembers what was dismissed. Nothing is requested without a press.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, tvShowTmdbHref } from "./utils.js?v=2.8.0.0.13";
import { hydratePosters, posterMarkup } from "./images.js?v=2.8.0.0.13";
import { applySeerrAccess, seerrPageFields } from "./seerr-capabilities.js?v=2.8.0.0.13";
import { quotaText } from "./seerr-request-options.js?v=2.8.0.0.13";
import { loadSeerrStatus, postToSeerr, recentSeasonState, requestFromSeerrButton, sayMessage, seasonRequestButtonHtml } from "./seerr-requests.js?v=2.8.0.0.13";

const FRESH_MS = 3 * 60 * 1000;
const RETRY_MS = 10 * 1000;
// A show page is drawn many times while its data comes in.
const SETTLE_MS = 400;
// One answer covers a few shows, so the Requests page asks again for the rest, this many times per visit.
const ROUNDS = 6;
const TRIES = 3;

const shows = new Map(); // by TMDB ID, for the show pages: { key, at, offers, quota }
let block = null; // the element on the Requests page while that page is open
let blockOffers = [];
let blockQuota = null;
let blockAt = 0;
let onTaken = () => {};
let visit = 0;

const isOn = () => state.seerrConfigured && state.savedConfig?.requests?.nextSeasons !== false;
const stateOf = (offer) => recentSeasonState(offer.mediaId, offer.season);
const isOpenOffer = (offer) => ["", "open", "declined"].includes(stateOf(offer));
const isSame = (a, b) => a.mediaId === b.mediaId && a.season === b.season;

/** The server's answer, or null when there is none the page can use. */
async function ask(mediaId = null) {
  const page = seerrPageFields();
  let body = null;
  try {
    const response = await fetch(`/api/seerr/next-seasons?${new URLSearchParams({ ...page, ...(mediaId ? { mediaId } : {}) })}`, { headers: buildAuthHeaders(state.token) });
    body = await response.json();
  } catch { /* without an answer nothing is offered */ }
  if (page.connection !== state.seerrConnection) return null;
  if (body?.seerr && body.seerr.connection !== page.connection && applySeerrAccess(body.seerr)) return null;
  if (!body?.ok) return null;
  // The page saw a server silent a moment ago and hides the offer for that. It may answer again by now.
  for (const offer of body.offers) if (stateOf(offer) === "unknown") void loadSeerrStatus("tv", offer.mediaId);
  return body;
}

// ── What to show ───────────────────────────────────────────────────────────

const usedUp = (quota) => quota?.known && quota.limit > 0 && quota.remaining < 1;

/** Why there is no button, or what could not be read about the limit. */
function limitText(quota) {
  if (usedUp(quota)) return "The request limit is used up, so Seerr takes no new season request for now.";
  return quota?.known === false ? quotaText(quota, "tv") : "";
}

function offerText({ finished, season }) {
  const [who, whose] = state.seerrActsFor ? [state.seerrActsFor, "their"] : ["You", "your"];
  return `${who} finished season ${finished}. Season ${season} is not in ${whose} library.`;
}

const placeOf = ({ mediaId, season }) => `next-${mediaId}-${season}`;

const actionsHtml = (offer, quota) => `
  ${usedUp(quota) ? "" : seasonRequestButtonHtml(offer.mediaId, offer.season, offer.title)}
  <button class="button-ghost button-small" type="button" data-next-season-dismiss="${offer.season}" data-media-id="${offer.mediaId}" data-title="${escapeAttribute(offer.title)}" aria-label="${escapeAttribute(`Dismiss season ${offer.season} of ${offer.title}`)}">Dismiss</button>`;

function showLineHtml({ offers = [], quota } = {}) {
  return offers.filter(isOpenOffer).map((offer) => `
    <div class="next-season-line" data-request-place="${placeOf(offer)}">
      <p>${escapeHtml([offerText(offer), limitText(quota)].filter(Boolean).join(" "))}</p>
      <span class="next-season-actions">${actionsHtml(offer, quota)}</span>
    </div>`).join("");
}

function rowHtml(offer) {
  const href = escapeAttribute(tvShowTmdbHref(offer.mediaId, offer.title));
  return `
    <li class="request-row" data-request-place="${placeOf(offer)}">
      <a class="request-row-poster" href="${href}" data-media-card-href="${href}" tabindex="-1" aria-hidden="true">${posterMarkup({ title: offer.title, poster_url: offer.posterUrl }, "request-row-poster-image")}</a>
      <div class="request-row-body">
        <a class="request-row-title" href="${href}" data-media-card-href="${href}">${escapeHtml(offer.title)}</a>
        <span class="request-row-meta">${escapeHtml(offerText(offer))}</span>
      </div>
      <div class="request-row-side next-season-actions">${actionsHtml(offer, blockQuota)}</div>
    </li>`;
}

/** Puts new content in a place, unless a button in it is waiting for an answer. The keyboard stays near where it was. */
function put(element, html, findNext) {
  if (element.nextSeasonHtml === html) return;
  if (element.querySelector("[data-seerr-busy]")) return;
  const focused = element.contains(document.activeElement) ? document.activeElement : null;
  const place = focused?.closest("[data-request-place]")?.getAttribute("data-request-place");
  const label = focused?.textContent.trim();
  element.nextSeasonHtml = html;
  element.innerHTML = html;
  if (!focused) return;
  const same = [...element.querySelectorAll(`[data-request-place="${place}"] button, [data-request-place="${place}"] a`)].find((other) => other.textContent.trim() === label);
  (same || findNext())?.focus({ preventScroll: true });
}

function drawShow(mediaId) {
  for (const slot of document.querySelectorAll(`[data-next-season-slot="${mediaId}"]`)) {
    put(slot, isOn() ? showLineHtml(shows.get(mediaId)) : "", () => slot.closest(".season-accordions")?.querySelector(".season-accordion-trigger"));
  }
}

function drawBlock() {
  if (!block) return;
  const offers = isOn() ? blockOffers.filter(isOpenOffer) : [];
  const limit = limitText(blockQuota);
  put(block, offers.length ? `
    <h2>Next seasons</h2>
    ${limit ? `<p class="requests-notice muted-copy">${escapeHtml(limit)}</p>` : ""}
    <ul class="requests-rows">${offers.map(rowHtml).join("")}</ul>` : "", () => block.querySelector("a.request-row-title") || document.getElementById("requestsRefresh"));
  block.hidden = !offers.length;
  hydratePosters(block);
}

// ── Show page ──────────────────────────────────────────────────────────────

const timers = new Map();

/** Asks for the offer of a show when what is known is old, or was asked before something else was watched. */
export function updateNextSeason(tmdbId, episodeRows) {
  const mediaId = Number(tmdbId);
  if (!mediaId || !isOn()) return;
  const watched = episodeRows.filter((episode) => episode.watched && Number(episode.seasonNumber) > 0).length;
  const key = `${state.historyVersion} ${watched}`;
  const known = shows.get(mediaId);
  if ((!watched && !known) || (known?.key === key && Date.now() - known.at < FRESH_MS)) return;
  clearTimeout(timers.get(mediaId));
  timers.set(mediaId, setTimeout(() => void loadShow(mediaId, key), SETTLE_MS));
}

/** The place for the offer above the list of seasons. What is known already is in it, and the rest is asked for. */
export function nextSeasonSlotHtml(tmdbId, episodeRows, isLoading) {
  if (!tmdbId || !isOn()) return "";
  if (!isLoading) updateNextSeason(tmdbId, episodeRows);
  return `<div data-next-season-slot="${escapeAttribute(String(tmdbId))}">${showLineHtml(shows.get(Number(tmdbId)))}</div>`;
}

async function loadShow(mediaId, key) {
  timers.delete(mediaId);
  const asked = { ...shows.get(mediaId), key, at: Date.now() };
  shows.set(mediaId, asked);
  for (let turn = 0; turn < TRIES; turn += 1) {
    const answer = await ask(mediaId);
    if (shows.get(mediaId) !== asked) return;
    Object.assign(asked, { at: answer ? Date.now() : Date.now() - FRESH_MS + RETRY_MS, offers: answer?.offers || [], quota: answer?.quota });
    drawShow(mediaId);
    // It took too long this time. The check carries on, and the next answer has it.
    if (!answer?.remaining) return;
  }
}

// ── Requests page ──────────────────────────────────────────────────────────

async function onBlockClick(event) {
  const button = event.target.closest("[data-seerr-media-type]");
  if (!button) return;
  // The detail pages listen for these buttons on the whole document.
  event.preventDefault();
  event.stopPropagation();
  const title = button.closest(".request-row")?.querySelector("a.request-row-title");
  await requestFromSeerrButton(button);
  // A button that was used up has lost the keyboard. It waits on the title, and moves on when the row goes.
  if (document.activeElement === document.body || document.activeElement === button) title?.focus({ preventScroll: true });
}

/**
 * Called when the Requests page opens, and again when it is refreshed or uses another account. `taken` is called when an
 * offer went because its season was requested, as the list of requests and the limit are different then.
 */
export async function startNextSeasons(element, taken) {
  block = element;
  onTaken = taken;
  // The same listener is only added once.
  block.addEventListener("click", onBlockClick);
  const mine = visit += 1;
  if (Date.now() - blockAt >= FRESH_MS) blockOffers = [];
  drawBlock();
  if (!isOn()) return;
  for (let turn = 0; turn < ROUNDS; turn += 1) {
    const answer = await ask();
    if (mine !== visit) return;
    blockOffers = answer?.offers || [];
    blockQuota = answer?.quota || null;
    blockAt = Date.now();
    drawBlock();
    if (!answer?.remaining) return;
  }
}

export function stopNextSeasons() {
  visit += 1;
  block = null;
}

// ── Actions ────────────────────────────────────────────────────────────────

function dropOffer(offer) {
  const known = shows.get(offer.mediaId);
  if (known?.offers) known.offers = known.offers.filter((other) => !isSame(other, offer));
  blockOffers = blockOffers.filter((other) => !isSame(other, offer));
  drawShow(offer.mediaId);
  drawBlock();
}

async function dismiss(button) {
  const offer = { mediaId: Number(button.dataset.mediaId), season: Number(button.dataset.nextSeasonDismiss), title: button.dataset.title };
  const result = await postToSeerr("/api/seerr/dismiss-season", offer, { button, busyLabel: "Dismissing…", doneLabel: "Dismissed" });
  if (!result) return;
  if (result.ok) {
    dropOffer(offer);
    sayMessage(`Season ${offer.season} of ${offer.title} is not offered again.`, "success");
    return;
  }
  sayMessage(result.unreached || !result.error ? "Plekt could not save this. Try again in a moment." : result.error, "error");
}

document.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-next-season-dismiss]");
  if (button) void dismiss(button);
});

// A title was requested, cancelled or checked.
document.addEventListener("plekt:seerr-title", ({ detail }) => {
  if (detail.mediaType !== "tv") return;
  const mediaId = Number(detail.tmdbId);
  const known = shows.get(mediaId);
  // The next time the page is drawn it asks again.
  if (known) known.at = 0;
  const offers = [...(known?.offers || []), ...blockOffers].filter((offer) => offer.mediaId === mediaId);
  // An offer stays in mind while a server is silent, and is gone once its season is requested or there.
  const gone = offers.filter((offer) => !isOpenOffer(offer) && stateOf(offer) !== "unknown");
  const isTaken = block && gone.some((offer) => blockOffers.includes(offer));
  gone.forEach(dropOffer);
  drawShow(mediaId);
  drawBlock();
  if (isTaken) onTaken();
});

// A media server may have been saved. An offer that is on the screen stays until the page is drawn or opened again, and
// is asked for anew then.
document.addEventListener("plekt:settings-saved", () => {
  for (const known of shows.values()) Object.assign(known, { at: 0, offers: [] });
  blockAt = 0;
});

// Another account or Seerr is used now. The pages draw themselves again and ask for what belongs to it.
document.addEventListener("plekt:seerr-access", () => {
  shows.clear();
  blockOffers = [];
  blockQuota = null;
  visit += 1;
  drawBlock();
});
