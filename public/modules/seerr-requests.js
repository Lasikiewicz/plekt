// Everything the pages show and do about Seerr: request and availability pills, the season
// picker, sending a request, and the per-title status they all read from.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, formatSeasonTitle } from "./utils.js?v=2.8.0.0.13";
import { fetchTmdbDetails } from "./tmdb.js?v=2.8.0.0.13";
import { formatServerLabel } from "./server-disambiguation.js?v=2.8.0.0.13";
import { applySeerrAccess, ensureSeerrCapabilities, seerrPageAccount, seerrPageFields } from "./seerr-capabilities.js?v=2.8.0.0.13";
import { attachAdvanced, loadRequestOptions, openRequestDialog, rememberFocus, rememberPlace } from "./seerr-request-options.js?v=2.8.0.0.13";
import { ifLoaded, lazyExport } from "./route-modules.js?v=2.8.0.0.13";
import { movieAvailabilityLabel, tvAvailabilityLabel, tvAvailability4kLabel, tvAvailabilityCompactSummary, tvSeasonAvailability } from "./media-detail-shared.js?v=2.8.0.0.13";

const renderShowModalContent = ifLoaded("media-detail", "renderShowModalContent");
const currentMediaRenderToken = ifLoaded("media-detail", "currentMediaRenderToken");
const closePosterOverflowMenu = ifLoaded("poster-menu", "closePosterOverflowMenu");
const openIssueDialog = lazyExport("seerr-issues", "openIssueDialog");
let _setMessage = () => {};
/** For the modules that build on this one. */
export const sayMessage = (...args) => _setMessage(...args);

export function initSeerrRequests({ setMessage } = {}) {
  if (setMessage) _setMessage = setMessage;
}

// ── Status ─────────────────────────────────────────────────────────────────
// Checking a title is slow (Plekt asks Seerr and each media server), so the last answer is kept
// in localStorage. Pages show that copy at once and repaint only when a check changes it.

const STATUS_CACHE_KEY = "plekt:seerrStatusCache:v3";
const STATUS_CACHE_LIMIT = 150;
const STATUS_FRESH_MS = 3 * 60 * 1000;
// Pages render many times in a row, so a check that failed or left a gap waits before the next one.
const STATUS_RETRY_MS = 10 * 1000;
const statusRequests = new Map();
const statusAskedAt = new Map();

const statusKey = (mediaType, tmdbId) => `${mediaType}:${tmdbId}`;
function statusFor(mediaType, tmdbId) {
  useCurrentConnection();
  return state.seerrMediaStatusCache.get(statusKey(mediaType, tmdbId)) || {};
}
const isIncomplete = (status) => status.seerrReachable === false || Boolean(status.unknown || status.unknown4k || status.datesUnknown || status.blockedUnknown);
const isSettled = (status) => Boolean(status.ok) && !status.stale && !isIncomplete(status) && Date.now() - (status._cachedAt || 0) < STATUS_FRESH_MS;

function statusStorageKey() {
  const user = state.currentUser || {};
  const base = user.uid || user.email || user.username || "local";
  const active = String(user.activeUser || "").trim();
  return `${STATUS_CACHE_KEY}:${active ? `${base}:${active}` : base}`;
}

// Each entry names the connection it was read through. Once the page learns which one the open account uses, or
// that it has changed, everything read through another is dropped before anything is drawn from it. Other modules
// hear of the change too, maybe earlier, so every read of a status makes sure of it as well.
let usedConnection = null;
function useCurrentConnection() {
  if (usedConnection === state.seerrConnection) return;
  usedConnection = state.seerrConnection;
  for (const [key, entry] of [...state.seerrMediaStatusCache.entries()]) {
    if (entry?.connection !== state.seerrConnection) state.seerrMediaStatusCache.delete(key);
  }
  statusRequests.clear();
  statusAskedAt.clear();
  if (!state.seerrConnection) return;
  try {
    const stored = JSON.parse(localStorage.getItem(statusStorageKey()) || "{}");
    for (const [key, entry] of Object.entries(stored)) {
      if (!entry || typeof entry !== "object" || entry.connection !== state.seerrConnection || state.seerrMediaStatusCache.has(key)) continue;
      // `stale` marks a stored copy: it still needs a check the next time its page renders.
      state.seerrMediaStatusCache.set(key, { ...entry, stale: true });
    }
  } catch { /* the stored copy is optional */ }
}
useCurrentConnection();
document.addEventListener("plekt:seerr-access", useCurrentConnection);

function persistStatus() {
  try {
    const entries = [...state.seerrMediaStatusCache.entries()]
      // An answer with a gap is still the last known request state. It is checked again when its page opens.
      .filter(([, entry]) => entry?.ok && (entry.requestsAt || !isIncomplete(entry)))
      .sort(([, a], [, b]) => (b._cachedAt || 0) - (a._cachedAt || 0))
      .slice(0, STATUS_CACHE_LIMIT)
      .map(([key, { stale, ...entry }]) => [key, entry]);
    localStorage.setItem(statusStorageKey(), JSON.stringify(Object.fromEntries(entries)));
  } catch { /* the stored copy is optional */ }
}

function comparableStatus(entry) {
  if (!entry?.ok) return "";
  const { stale, _cachedAt, requestsAt, connection, ...data } = entry;
  return JSON.stringify(data);
}

const REQUEST_FIELDS = ["requestState", "canRetry", "downloading", "blocked", "held"].flatMap((field) => [field, `${field}4k`]);

/** With no answer from Seerr, what it last said is put next to the fresh availability. `requestsAt` is when it said so. */
function withLastKnownRequests(fresh, before) {
  if (fresh.seerrReachable !== false) return { ...fresh, requestsAt: fresh._cachedAt };
  if (!before.requestsAt) return fresh;
  const carry = (to, from = {}) => ({ ...to, ...Object.fromEntries(REQUEST_FIELDS.filter((field) => field in from).map((field) => [field, from[field]])) });
  return {
    ...carry(fresh, before),
    requestsAt: before.requestsAt,
    ...(fresh.seasons ? { seasons: fresh.seasons.map((season) => carry(season, tvSeasonAvailability(before, season.seasonNumber) || {})) } : {}),
    // Whether Seerr takes requests for specials cannot be asked either.
    ...(fresh.specials || before.specials ? { specials: carry(fresh.specials || before.specials, before.specials) } : {}),
  };
}

/**
 * Checks one title now, repaints its page on a change, and resolves to its status, or to null when
 * the check failed. Callers share a check that is already running, unless `force` asks for a newer one, which then replaces it.
 */
export function loadSeerrStatus(mediaType, tmdbId, { force = false } = {}) {
  if (!state.seerrMode || !tmdbId) return Promise.resolve(null);
  useCurrentConnection();
  const key = statusKey(mediaType, tmdbId);
  if (!force && statusRequests.has(key)) return statusRequests.get(key);
  const url = `/api/seerr/media-status?mediaType=${encodeURIComponent(mediaType)}&mediaId=${encodeURIComponent(tmdbId)}&account=${encodeURIComponent(seerrPageAccount())}`;
  const askedThrough = state.seerrConnection;
  const isLatest = () => statusRequests.get(key) === request;
  const hadAnswer = () => Boolean(statusFor(mediaType, tmdbId).ok);
  const request = fetch(url, { headers: buildAuthHeaders(state.token) })
    .then((response) => response.json())
    .then((body) => {
      if (!body?.ok) return null;
      const { seerr, ...answer } = body;
      const latest = isLatest();
      // The match or the address changed after this page was drawn. An answer from before a change the page
      // already knows of is of no use.
      if (seerr && seerr.connection !== state.seerrConnection && (askedThrough !== state.seerrConnection || !applySeerrAccess(seerr))) return null;
      const before = statusFor(mediaType, tmdbId);
      const fresh = withLastKnownRequests({ ...answer, connection: state.seerrConnection, _cachedAt: Date.now() }, before);
      if (latest) {
        state.seerrMediaStatusCache.set(key, fresh);
        persistStatus();
        if (comparableStatus(before) !== comparableStatus(fresh)) repaintStatus(mediaType, tmdbId);
      }
      return fresh;
    })
    // The last known status stays in place, and the next render asks again.
    .catch(() => null)
    .finally(() => {
      if (!isLatest()) return;
      statusRequests.delete(key);
      statusAskedAt.set(key, Date.now());
      // A page that is still waiting for its first answer has to say that none came.
      if (!hadAnswer()) repaintStatus(mediaType, tmdbId);
    });
  statusRequests.set(key, request);
  return request;
}

/** What is known about a title now, or an empty object. */
export const currentSeerrStatus = statusFor;

/** Makes sure that a title has been checked lately. */
export const knownSeerrStatus = (mediaType, tmdbId) => (isSettled(statusFor(mediaType, tmdbId)) ? Promise.resolve() : loadSeerrStatus(mediaType, tmdbId));

/** Called on every render of a detail page: checks the title when what is known is not enough. */
export async function refreshSeerrStatus(mediaType, tmdbId) {
  if (!state.seerrMode || !tmdbId) return;
  ensureSeerrCapabilities();
  const key = statusKey(mediaType, tmdbId);
  if (isSettled(statusFor(mediaType, tmdbId)) || statusRequests.has(key) || Date.now() - (statusAskedAt.get(key) || 0) < STATUS_RETRY_MS) return;
  await loadSeerrStatus(mediaType, tmdbId);
}

// The context outlives its page, so the render token says whether that show is still on screen.
const openShowContext = (tmdbId) => {
  const context = state.activeShowRenderContext?.renderToken === currentMediaRenderToken() ? state.activeShowRenderContext : null;
  const openId = context?.tmdbData?.id || context?.show?.tmdb_id;
  return context && String(openId || "") === String(tmdbId) ? context : null;
};

/** The watchlist cards show the state of many titles, so they are told which one changed. */
const announceTitle = (mediaType, tmdbId) => document.dispatchEvent(new CustomEvent("plekt:seerr-title", { detail: { mediaType, tmdbId: String(tmdbId) } }));

function repaintStatus(mediaType, tmdbId) {
  announceTitle(mediaType, tmdbId);
  const focused = document.activeElement;
  const giveFocusBack = rememberFocus(focused);
  repaintPage(mediaType, tmdbId);
  if (focused?.isConnected === false) giveFocusBack();
}

function repaintPage(mediaType, tmdbId) {
  // Seasons and episodes show the status too, so a show is drawn again as a whole. This holds
  // however the page was opened: by name, by TMDB ID or by TVDB ID.
  const context = mediaType === "tv" ? openShowContext(tmdbId) : null;
  if (context?.tmdbData && !context.loading) {
    renderShowModalContent(context.show, { ...context, patchExisting: true });
    return;
  }
  const container = document.getElementById("seerrRequestContainer");
  if (!container || container.getAttribute("data-media-type") !== mediaType || container.getAttribute("data-tmdb-id") !== String(tmdbId)) return;
  container.outerHTML = renderSeerrRequestPill(mediaType, tmdbId, container.getAttribute("data-local-available") === "true", {
    compactTvSummary: container.getAttribute("data-compact-tv-summary") === "true",
    title: container.getAttribute("data-title") || "",
  });
}

// A page opened directly can be drawn before the settings arrive. It leaves an empty place that is
// filled in here, once it is known whether Seerr is set up and whether it takes 4K requests.
function repaintOpenTitle(event) {
  // The next season offers were worked out with the settings from before.
  if (event.type !== "plekt:seerr-capabilities") document.dispatchEvent(new CustomEvent("plekt:settings-saved"));
  const container = document.getElementById("seerrRequestContainer");
  if (!container) return;
  const mediaType = container.getAttribute("data-media-type");
  const tmdbId = container.getAttribute("data-tmdb-id");
  repaintStatus(mediaType, tmdbId);
  void refreshSeerrStatus(mediaType, tmdbId);
}
document.addEventListener("plembfin:config-changed", repaintOpenTitle);
document.addEventListener("plekt:seerr-capabilities", repaintOpenTitle);

// ── What to show ───────────────────────────────────────────────────────────

// Request states that stand in the way of a new request, in the order one label is chosen from many.
const STANDING_STATES = ["downloading", "pending", "approved", "failed", "other", "held"];

/** What Seerr says about one season, or about a title without seasons, in one quality. */
function standingState(entry, is4k) {
  const read = (field) => entry?.[is4k ? `${field}4k` : field];
  if (read("downloading")) return "downloading";
  const request = read("requestState");
  if (STANDING_STATES.includes(request)) return request;
  return read("held") ? "held" : "";
}

/** One season in one quality: "available", a standing state, "blocked", "unknown", "declined" or "open". */
function seasonState(status, seasonNumber, is4k) {
  const season = tvSeasonAvailability(status, seasonNumber);
  const released = Number(season?.released || 0);
  if (released > 0 && Number((is4k ? season.available4k : season.available) || 0) >= released) return "available";
  const standing = standingState(season, is4k);
  if (standing) return standing;
  if (is4k ? status.blocked4k : status.blocked) return "blocked";
  // Nobody can own a season that has not aired, so that one can be requested either way.
  if ((is4k ? status.unknown4k : status.unknown) && (!season || released > 0)) return "unknown";
  return (is4k ? season?.requestState4k : season?.requestState) === "declined" ? "declined" : "open";
}

const seasonStates = (status, is4k) => status.seasons.map((season) => seasonState(status, season.seasonNumber, is4k));

/** The whole title in one quality: as for a season, plus "some" when only some seasons are requested. */
function titleState(status, mediaType, is4k) {
  if (is4k ? status.available4k : status.available) return "available";
  if (mediaType === "tv" && status.seasons?.length) {
    const states = seasonStates(status, is4k);
    const standing = STANDING_STATES.find((state) => states.includes(state));
    const canAsk = states.includes("open") || states.includes("declined");
    if (standing && (canAsk || (standing !== "failed" && states.includes("unknown")))) return "some";
    for (const state of ["blocked", "unknown", "open", "declined"]) if (states.includes(state)) return state;
    // Not every Seerr says which season a download belongs to.
    if (standing) return (is4k ? status.downloading4k : status.downloading) ? "downloading" : standing;
  }
  const standing = standingState(status, is4k);
  if (standing) return standing;
  if (is4k ? status.blocked4k : status.blocked) return "blocked";
  if (is4k ? status.unknown4k : status.unknown) return "unknown";
  return (is4k ? status.requestState4k : status.requestState) === "declined" ? "declined" : "open";
}

function silentServers(status) {
  const names = (status.sources || []).filter((source) => source.failed)
    .map((source) => formatServerLabel(state.savedConfig, source, { peerTargets: status.sources }));
  return [...new Set(names)].join(", ");
}

function unknownReason(status) {
  const names = silentServers(status);
  return names ? `${names} did not answer, so Plekt cannot tell whether you already have this.` : "Plekt could not check whether you already have this.";
}

const SEERR_ICON = '<img class="seerr-request-icon" src="/icons/seerr.svg?v=2.8.0.0.13" alt="" />';

const noteHtml = (label, { title = "", className = "" } = {}) => `
  <span class="rating-pill seerr-note-pill ${className}"${title ? ` title="${escapeAttribute(title)}"` : ""}>${escapeHtml(label)}</span>`;

/** Names the account a request goes out for when an administrator has somebody else's open. */
export const forWhom = () => (state.seerrActsFor ? ` as ${state.seerrActsFor}` : "");

// A season is a number, 0 for the specials, or null for the title as a whole.
function buttonHtml(label, { mediaType, tmdbId, season = null, is4k = false, icon = false, retry = false, title = "" }) {
  return `
    <button class="rating-pill seerr-request-btn ${is4k ? "seerr-request-btn-4k" : ""} ${season !== null ? "season-seerr-request-btn" : ""}" type="button"
      data-seerr-media-type="${escapeAttribute(mediaType)}"
      data-seerr-media-id="${escapeAttribute(String(tmdbId))}"
      ${season !== null ? `data-seerr-season="${escapeAttribute(String(season))}"` : ""}
      ${title ? `data-seerr-title="${escapeAttribute(title)}"` : ""}
      ${is4k ? 'data-seerr-request-4k="true"' : ""}
      ${retry ? 'data-seerr-retry="true"' : ""}>
      ${icon ? SEERR_ICON : ""}
      <span>${escapeHtml(`${label}${forWhom()}`)}</span>
    </button>`;
}

/** The button for the next season of a show the user has finished. */
export const seasonRequestButtonHtml = (tmdbId, season, title) => buttonHtml(`Request season ${season}`, { mediaType: "tv", tmdbId, season, title });

/** What a check from the last minutes says about a season in standard quality, as in seasonState, or "" without one. */
export function recentSeasonState(tmdbId, season) {
  const status = statusFor("tv", tmdbId);
  if (!status.ok || Date.now() - (status._cachedAt || 0) >= STATUS_FRESH_MS) return "";
  return isOld(status) ? "unknown" : seasonState(status, season, false);
}

/** Opens the report dialog. Only there when Seerr has the title and the account may report, which the server decides. */
export function reportButtonHtml(status, { mediaType, tmdbId, season = null, episode = null, title = "", className = "rating-pill seerr-report-btn" }) {
  if (!status.canReport || !state.seerrConfigured || isOld(status)) return "";
  const place = [mediaType, tmdbId, season, episode].filter((part) => part !== null).join("-");
  return `
    <button class="${className}" type="button" data-seerr-report="true" data-request-place="report-${escapeAttribute(place)}"
      data-seerr-media-type="${escapeAttribute(mediaType)}"
      data-seerr-media-id="${escapeAttribute(String(tmdbId))}"
      ${season !== null ? `data-seerr-season="${escapeAttribute(String(season))}"` : ""}
      ${episode !== null ? `data-seerr-episode="${escapeAttribute(String(episode))}"` : ""}
      ${title ? `data-seerr-title="${escapeAttribute(title)}"` : ""}>Report an issue</button>`;
}

/** Whether the library has something of this season to report about. The specials are listed only by a Seerr that takes requests for them. */
function hasSeason(status, season) {
  if (Number(season) === 0) return Boolean(status.ownsSpecials);
  const entry = tvSeasonAvailability(status, season);
  return entry?.available > 0 || entry?.available4k > 0;
}

/** The last action of a season, and the menu item on the card of an episode. */
export const reportSeasonHtml = (status, tmdbId, season) => (hasSeason(status, season) ? reportButtonHtml(status, { mediaType: "tv", tmdbId, season, className: "action-pill" }) : "");
export const reportEpisodeHtml = (status, tmdbId, season, episode) => (hasSeason(status, season) ? reportButtonHtml(status, { mediaType: "tv", tmdbId, season, episode, className: "episode-menu-action" }) : "");

/** Per state: the label, the label for 4K, and what it means. */
export const STATE_LABELS = {
  downloading: ["Downloading", "4K downloading"],
  pending: ["Awaiting approval", "4K awaiting approval", "Somebody has to approve this request on Seerr."],
  approved: ["Approved on Seerr", "4K approved", "Seerr has passed this request on. The download has not started yet."],
  failed: ["Request failed", "4K request failed", "Seerr could not send this request on."],
  other: ["Already requested", "4K already requested"],
  held: ["Already in Seerr", "4K already in Seerr", "Seerr says it already has or is getting this, so it takes no new request."],
  blocked: ["Blocked on Seerr", "4K blocked on Seerr", "This title is blocked on Seerr, so it cannot be requested."],
  declined: ["Request declined", "4K request declined"],
  // Only shown while Seerr is down. Otherwise the button for the rest says it.
  some: ["Some seasons requested", "Some seasons requested in 4K"],
};
const isOld = (status) => status.seerrReachable === false;
// With Seerr down Plekt cannot ask whether it takes 4K, but a 4K request it told of before still counts.
const shows4k = (status, mediaType, current) => state.seerrSupports4k[mediaType] || (isOld(status) && Boolean(STATE_LABELS[current]));

function stateNote(current, status, { season = null, is4k = false }, canRetry) {
  const [standard, fourK, about = ""] = STATE_LABELS[current];
  const failed = current === "failed" ? `${about} ${canRetry ? "Retry sends it on again." : "Ask your Seerr administrator to retry it."}` : current === "other" && canRetry ? "This request failed on Seerr." : about;
  const old = isOld(status) ? `Seerr is not answering. It last said this on ${new Date(status.requestsAt).toLocaleString()}.` : "";
  const label = is4k ? fourK : season !== null ? standard.replace(" on Seerr", "") : standard;
  return noteHtml(`${label}${old ? " (last known)" : ""}`, { className: season !== null ? "season-seerr-note-pill" : "", title: old || failed });
}

function requestControlHtml(current, status, target) {
  const { season = null, is4k = false } = target;
  const isSeason = season !== null;
  if (current === "unknown") return noteHtml(is4k ? "4K not known" : "Availability not known", { className: isSeason ? "season-seerr-note-pill" : "", title: unknownReason(status) });
  if (!state.seerrConfigured) return "";
  // Without Seerr nothing can be requested, so only what it last said is left to show.
  if (isOld(status)) {
    // Seasons Seerr has without a request are no reason to say that some were requested.
    const says = status.requestsAt && STATE_LABELS[current] && (current !== "some" || seasonStates(status, is4k).some((found) => found !== "held" && STANDING_STATES.includes(found)));
    return says ? stateNote(current, status, target, false) : "";
  }
  if (current === "some") return (seasonStates(status, is4k).includes("failed") ? requestControlHtml("failed", status, target) : "") + buttonHtml(is4k ? "Request more in 4K" : "Request more seasons", { ...target, icon: true });
  if (current === "open") return buttonHtml(is4k ? "Request 4K" : season === 0 ? "Request specials" : isSeason ? "Request season" : "Request on Seerr", { ...target, icon: !isSeason });
  if (current === "declined") return stateNote(current, status, target) + buttonHtml(is4k ? "Request 4K again" : "Request again", target);
  const places = isSeason ? [tvSeasonAvailability(status, season)] : target.mediaType === "tv" && status.seasons?.length ? status.seasons : [status];
  const canRetry = ["failed", "other"].includes(current) && places.some((place) => (is4k ? place?.canRetry4k : place?.canRetry));
  return stateNote(current, status, target, canRetry) + (canRetry ? buttonHtml(is4k ? "Retry 4K request" : "Retry request", { ...target, retry: true }) : "");
}

// A wrong key or a sign-in page is an answer, only not one Plekt can use.
const UNUSABLE_ANSWERS = new Set(["refused", "unexpected_answer", "not_found", "rate_limited"]);
const silentSeerrNote = (status) => noteHtml(UNUSABLE_ANSWERS.has(status.seerrCode) ? "Seerr check failed" : "Seerr is not answering", { title: status.seerrError });

export function renderSeasonSeerrControls(tmdbId, seasonNumber, status = {}) {
  if (!state.seerrMode || !tmdbId || !Array.isArray(status.seasons)) return "";
  // The status has the specials only when Seerr takes requests for them.
  if (Number(seasonNumber) === 0 && !status.specials) return "";
  const target = { mediaType: "tv", tmdbId, season: seasonNumber };
  // A blocked title says so once, at the top of the page.
  const stateIn = (is4k) => { const found = seasonState(status, seasonNumber, is4k); return found === "blocked" ? "available" : found; };
  const standard = stateIn(false);
  const fourK = stateIn(true);
  return `
    <span class="season-request-controls" data-request-place="${escapeAttribute(`${tmdbId}-${seasonNumber}`)}">
      ${standard === "available" ? "" : requestControlHtml(standard, status, target)}
      ${!shows4k(status, "tv", fourK) || fourK === "available" || (fourK === "unknown" && standard === "unknown") ? "" : requestControlHtml(fourK, status, { ...target, is4k: true })}
    </span>
  `;
}

export function renderSeerrRequestPill(mediaType, tmdbId, localAvailable = false, { compactTvSummary = false, title = "" } = {}) {
  if (!tmdbId) return "";
  const holder = (content) => `
    <span id="seerrRequestContainer" style="display: ${content ? "inline-flex" : "none"}; gap: 0.5rem; align-items: center; flex-wrap: wrap;" data-media-type="${escapeAttribute(mediaType)}" data-tmdb-id="${escapeAttribute(String(tmdbId))}" data-local-available="${localAvailable}" data-compact-tv-summary="${compactTvSummary ? "true" : "false"}"${title ? ` data-title="${escapeAttribute(title)}"` : ""}>${content}</span>
  `;
  if (!state.seerrMode) return holder("");
  const status = statusFor(mediaType, tmdbId);
  const isTv = mediaType === "tv";
  const target = { mediaType, tmdbId, title };
  // Nothing is offered before the first answer, so a title you own never shows a request button.
  if (!status.ok) return holder(state.seerrConfigured && statusAskedAt.has(statusKey(mediaType, tmdbId)) ? noteHtml("Seerr check failed", { title: "Plekt could not check this title. It tries again when the page is opened again." }) : "");
  const standard = titleState(status, mediaType, false);
  const fourK = titleState(status, mediaType, true);

  const compact = isTv && compactTvSummary && Number(status.availableEpisodes || 0) > 0 ? tvAvailabilityCompactSummary(status) : null;
  const tvLabel = isTv ? tvAvailabilityLabel(status) : "";
  const tv4kLabel = isTv ? tvAvailability4kLabel(status) : "";
  const owners = (status.sources || []).filter((source) => source.available)
    .map((source) => formatServerLabel(state.savedConfig, source, { peerTargets: status.sources })).join(", ");
  const gap = status.unknown && silentServers(status) ? `${silentServers(status)} did not answer, so there may be more.` : "";
  const ownedPill = (label, className = "", title = owners ? `Available on ${owners}` : "") => {
    const text = [title, gap].filter(Boolean).join(". ");
    return `<span class="rating-pill seerr-owned-pill ${className}"${text ? ` title="${escapeAttribute(text)}"` : ""}>${escapeHtml(label)}</span>`;
  };

  let standardHtml;
  if (compact) standardHtml = ownedPill(compact.label, "tv-availability-summary", compact.title);
  else if (status.available) standardHtml = ownedPill(isTv ? tvLabel || "Available" : movieAvailabilityLabel(status));
  else if (tvLabel) standardHtml = ownedPill(tvLabel, "seerr-owned-pill-partial");
  else standardHtml = requestControlHtml(standard, status, target);
  // The seasons of a blocked show offer nothing, so the title says why even when some episodes are there.
  if ((compact || tvLabel) && standard === "blocked") standardHtml += requestControlHtml("blocked", status, target);

  let fourKHtml = "";
  if (tv4kLabel) fourKHtml = compact ? "" : ownedPill(tv4kLabel, `seerr-owned-pill-4k ${status.available4k ? "" : "seerr-owned-pill-partial"}`);
  else if (status.available4k) fourKHtml = ownedPill("Available in 4K", "seerr-owned-pill-4k");
  else if (shows4k(status, mediaType, fourK) && !(fourK === "unknown" && standard === "unknown")) {
    fourKHtml = requestControlHtml(fourK, status, { ...target, is4k: true });
  }

  if (tv4kLabel && fourK === "blocked" && standard !== "blocked") fourKHtml += requestControlHtml("blocked", status, { ...target, is4k: true });

  const matchNote = state.seerrMode === "unmatched" && standard !== "available" ? noteHtml(state.seerrActsFor
    ? `To request as ${state.seerrActsFor}, match them to a Seerr account in Settings > Users`
    : "To request this, ask your administrator to match you to a Seerr account", { className: "seerr-match-note" }) : "";
  const seerrLink = status.seerrUrl ? `
    <a class="rating-pill seerr-open-link" href="${escapeAttribute(status.seerrUrl)}" target="_blank" rel="noopener noreferrer">${SEERR_ICON}<span>Open in Seerr</span></a>` : "";
  return holder(`
      ${standardHtml}
      ${fourKHtml}
      ${matchNote}
      ${isOld(status) ? silentSeerrNote(status) : seerrLink}
      ${reportButtonHtml(status, target)}
    `);
}

const isOwned = (status) => Boolean(status.inLibrary || status.available || status.available4k || status.availableEpisodes > 0 || status.availableEpisodes4k > 0);
// Seerr does not see every media server, so what a full check found there outlasts what Seerr says later.
const OWNED_MS = 24 * 60 * 60 * 1000;

/**
 * The request state or button for a card, in standard quality. `light` is what Seerr alone said about the title and
 * when it was asked (`readAt`). A full check made later counts instead. A title that is in the library, even in part,
 * shows nothing. Seerr did not answer at `downAt`, so what it said before is only its last known state.
 */
export function renderCardRequest(mediaType, tmdbId, light, { title = "", downAt = 0 } = {}) {
  const full = statusFor(mediaType, tmdbId);
  const fullAt = full._cachedAt || 0;
  if (!state.seerrConfigured || (full.ok && isOwned(full) && Date.now() - fullAt < OWNED_MS)) return "";
  const isFull = Boolean(full.ok) && !(light?.readAt > fullAt);
  const status = isFull ? full : light;
  const at = isFull ? fullAt : light?.readAt;
  if (!status || isOwned(status)) return "";
  const target = { mediaType, tmdbId, title };
  const current = titleState(status, mediaType, false);
  if (at <= downAt) return requestControlHtml(current, { ...status, seerrReachable: false, requestsAt: status.requestsAt || at }, target);
  // An old answer waits for the new one.
  if (!light && Date.now() - at >= STATUS_FRESH_MS) return "";
  return requestControlHtml(current, status, target);
}

// ── Requesting ─────────────────────────────────────────────────────────────

const NO_TMDB_ID = "Plekt cannot request this title, because it has no TMDB ID.";

/**
 * Any "Request" or "Report an issue" button or menu item. A show without a chosen season opens the season picker. `check` is for places
 * that do not know what is on the media servers, so those are asked first. That goes for Discover as well.
 */
export function requestFromSeerrButton(button, { check = button.dataset.discoverTmdbId !== undefined } = {}) {
  // A Discover menu item carries its title in the discover fields instead.
  const { seerrMediaType, seerrMediaId, seerrSeason, seerrEpisode, seerrTitle, discoverMediaType, discoverTmdbId, discoverTitle } = button.dataset;
  const mediaType = (seerrMediaType || discoverMediaType) === "movie" ? "movie" : "tv";
  const mediaId = Number(seerrMediaId || discoverTmdbId);
  const season = seerrSeason === undefined ? null : Number(seerrSeason);
  const is4k = button.getAttribute("data-seerr-request-4k") === "true";
  const title = seerrTitle || discoverTitle || "";
  if (button.dataset.seerrReport === "true") {
    const name = title || (mediaType === "tv" ? openShowContext(mediaId)?.show?.title : "") || "";
    return openIssueDialog({ mediaType, mediaId, season, episode: seerrEpisode === undefined ? null : Number(seerrEpisode), title: name, opener: button });
  }
  if (button.dataset.seerrRetry === "true") return retrySeerrRequest({ mediaType, mediaId, is4k, season, button });
  if (mediaType === "movie") return requestMovie({ mediaId, is4k, title, button, check });
  if (season === null) return openSeerrSeasonPicker(mediaId, { is4k, title, opener: button });
  return requestSeason({ mediaId, is4k, season, title, button });
}

/** Holds a pressed button while Plekt looks something up. Returns what puts it back. */
function holdButton(button, busyLabel) {
  const label = button.querySelector("span") || button;
  const originalText = label.textContent;
  // The browser takes the focus off a disabled button. It comes back unless the user has put it elsewhere.
  const hadFocus = document.activeElement === button;
  button.disabled = true;
  // Says to leave the button be while its card is drawn again.
  button.dataset.seerrBusy = "true";
  label.textContent = busyLabel;
  return () => {
    button.disabled = false;
    delete button.dataset.seerrBusy;
    label.textContent = originalText;
    if (hadFocus && (!document.activeElement || document.activeElement === document.body)) button.focus({ preventScroll: true });
  };
}

/** Why a movie that looked open cannot be requested after all, or "" when it can. */
function movieObstacle(status, is4k) {
  if (!status) return "Plekt could not check whether you already have this. Try again in a moment.";
  if (isOld(status)) return status.seerrError || "Seerr is not answering.";
  const found = titleState(status, "movie", is4k);
  if (found === "available") return "You already have this movie, so it was not requested.";
  if (found === "unknown") return `${unknownReason(status)} It was not requested.`;
  if (["open", "declined"].includes(found)) return "";
  const [label, label4k, about = ""] = STATE_LABELS[found];
  return `Nothing was requested. Seerr says: ${is4k ? label4k : label}. ${about}`.trim();
}

/** Closes the menu a dialog was opened from. Returns what gets the focus back after the dialog: the menu goes, its toggle stays. */
function leaveMenu(button) {
  const toggle = button?.closest?.(".poster-overflow-dropdown") ? document.querySelector('.poster-overflow-btn[aria-expanded="true"]') : null;
  closePosterOverflowMenu();
  return toggle || button;
}

const opening = new Set();

/** One press is enough, unless the account has a limit or may choose a profile. Then a dialog opens first. */
const needsDialog = (options) => options.canChoose || options.quota.limit > 0;

/**
 * What a press has to know before anything is sent: the options of the account, with the button held while they are
 * read. Null when there is nothing to go on with, which has been said by then.
 */
async function readForPress(target, { button, title, season = null, findObstacle = () => "" }) {
  if (!target.mediaId) {
    _setMessage(NO_TMDB_ID, "error");
    return null;
  }
  const key = JSON.stringify([target, season]);
  if (opening.has(key)) return null;
  opening.add(key);
  const { seerrConnection } = state;
  const hasMovedOn = rememberPlace(button);
  const release = holdButton(button, "Checking…");
  let options;
  let obstacle;
  try {
    [options, obstacle] = await Promise.all([loadRequestOptions(target), findObstacle()]);
  } finally {
    opening.delete(key);
    release();
  }
  const refusal = seerrConnection !== state.seerrConnection ? "Another account or Seerr connection is open now, so nothing was requested. Press the button again."
    : (options.outdated && options.error) || obstacle || (options.ok ? "" : options.error)
      || (needsDialog(options) && hasMovedOn() ? `${title || "This title"} is not requested yet. You moved on before Plekt could ask you to confirm it, so press the button again.` : "");
  if (!refusal) return options;
  // The card left the busy button alone, so it is told again what the check found.
  announceTitle(target.mediaType, target.mediaId);
  _setMessage(refusal, "error");
  return null;
}

/** The button on the row of a season. Its dialog is the season list, with only this season ticked. */
async function requestSeason({ mediaId, is4k, season, title, button }) {
  const target = { mediaType: "tv", mediaId, is4k };
  const options = await readForPress(target, { button, title, season });
  if (!options) return false;
  if (!needsDialog(options)) return sendSeerrRequest({ ...target, seasons: [season], button });
  return openSeerrSeasonPicker(mediaId, { is4k, title, opener: button, only: season, options });
}

async function requestMovie({ mediaId, is4k, title, button, check }) {
  const target = { mediaType: "movie", mediaId, is4k };
  const options = await readForPress(target, {
    button,
    title,
    async findObstacle() {
      if (!check) return "";
      const known = statusFor("movie", mediaId);
      return movieObstacle(isSettled(known) ? known : await loadSeerrStatus("movie", mediaId, { force: true }), is4k);
    },
  });
  if (!options) return false;
  if (!needsDialog(options)) return sendSeerrRequest({ ...target, button });

  const dialog = openRequestDialog({
    opener: leaveMenu(button),
    heading: `Request ${is4k ? "4K " : ""}movie`,
    introHtml: `Request ${title ? `<strong>${escapeHtml(title)}</strong>` : "this movie"}${is4k ? " in 4K" : ""} on Seerr${escapeHtml(forWhom())}.`,
    submitLabel: "Request",
  });
  dialog.showQuota(options.quota, "movie");
  const advanced = attachAdvanced(dialog, options, target);
  const usedUp = options.quota.limit > 0 && options.quota.remaining < 1;
  dialog.submit.disabled = usedUp;
  if (usedUp) dialog.message.textContent = "The request limit is used up, so Seerr takes no new movie request for now.";
  dialog.submit.addEventListener("click", async () => {
    if (!dialog.isCurrent()) return;
    if (await sendSeerrRequest({ ...target, choices: advanced.read(), button: dialog.submit, notice: dialog.message })) dialog.close();
  });
  return true;
}

/** "season 2", "seasons 1, 2 and 3", or with the specials, which are season 0, last. */
export function seasonNames(numbers) {
  const list = numbers.filter((number) => Number(number) !== 0).map(String);
  const specials = list.length < numbers.length;
  if (!list.length) return specials ? "the specials" : "";
  const last = specials ? "the specials" : list.pop();
  const named = `${list.length + (specials ? 0 : 1) > 1 ? "seasons" : "season"} `;
  return list.length ? `${named}${list.join(", ")} and ${last}` : `${named}${last}`;
}

function requestedMessage({ seasons = [], refusedSeasons = [], choicesIgnored = false }, is4k) {
  const what = seasons.length ? ` ${seasonNames(seasons)}` : "";
  const refused = refusedSeasons.length ? ` Seerr did not take ${seasonNames(refusedSeasons)}, because it already has or is getting ${refusedSeasons.length > 1 || refusedSeasons.includes(0) ? "them" : "it"}.` : "";
  const ignored = choicesIgnored ? " Your choices under Advanced were not used, so Seerr's defaults apply." : "";
  return `Requested${what}${is4k ? " in 4K" : ""} on Seerr.${refused}${ignored}`;
}

// A page can be drawn again while a request is on its way, which brings back a button that works.
const sending = new Set();

/** Shows what Seerr has just accepted at once, and has any known status checked again. */
function noteRequestResult({ mediaType, mediaId, is4k, accepted, covers }) {
  const known = statusFor(mediaType, mediaId);
  if (known.ok) {
    const suffix = is4k ? "4k" : "";
    const accept = (entry) => ({ ...entry, [`requestState${suffix}`]: accepted, [`canRetry${suffix}`]: false });
    const status = { ...(accepted ? { ...accept(known), seerrReachable: true, _cachedAt: Date.now() } : known), stale: true };
    const update = (season) => (covers(season) ? accept(season) : season);
    if (accepted && known.seasons) status.seasons = known.seasons.map(update);
    if (accepted && known.specials) status.specials = update(known.specials);
    state.seerrMediaStatusCache.set(statusKey(mediaType, mediaId), status);
  }
  void loadSeerrStatus(mediaType, mediaId, { force: true });
  if (accepted) repaintStatus(mediaType, mediaId);
}

/** Posts to Seerr through Plekt with the pressed button, if there is one, held. Resolves to Plekt's answer, or to null for a second press. */
export async function postToSeerr(path, body, { button, busyLabel, doneLabel } = {}) {
  // What the page shows as it is pressed. The server refuses it when another account is open by now.
  const page = seerrPageFields();
  const sendingKey = `${path}:${JSON.stringify(body)}`;
  if (sending.has(sendingKey)) return null;
  sending.add(sendingKey);
  const release = button ? holdButton(button, busyLabel) : null;
  let result = null;
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...buildAuthHeaders(state.token) },
      body: JSON.stringify({ ...body, ...page }),
    });
    const answer = await response.json();
    // A 5xx can come from a proxy, or from Plekt after it has sent something. Only its answer during an upgrade never does.
    const isUncertain = response.status >= 500 && answer?.code !== "UPGRADE_IN_PROGRESS";
    if (!isUncertain && (answer?.ok !== undefined || answer?.error)) result = answer;
  } catch { /* no answer, or not one of Plekt's */ }
  sending.delete(sendingKey);
  // A proxy in front of Plekt answers in its place when Plekt takes too long.
  result ??= { unreached: true, error: "Plekt did not answer, so this may or may not have reached Seerr. Check Seerr before you try again." };
  // It went out for the account from before, so it says nothing about what the page shows by now.
  result.outdated = page.connection !== state.seerrConnection;
  release?.();
  if (button && result.ok === true) {
    button.disabled = true;
    (button.querySelector("span") || button).textContent = doneLabel;
  }
  return result;
}

/**
 * Sends one request and says what Seerr made of it. Resolves to true only for a request Seerr created. A dialog that
 * covers the page passes `notice`, so a refusal is said there as well.
 */
export async function sendSeerrRequest({ mediaType, mediaId, is4k = false, seasons = [], choices, button = null, notice = null }) {
  if (!["movie", "tv"].includes(mediaType) || !mediaId) {
    _setMessage(NO_TMDB_ID, "error");
    return false;
  }
  const body = { mediaType, mediaId, is4k, ...(mediaType === "tv" ? { seasons } : {}), ...(choices ? { choices } : {}) };
  const result = await postToSeerr("/api/seerr/request", body, { button, busyLabel: "Requesting…", doneLabel: "Requested" });
  if (!result) return false;
  const ok = result.ok === true;
  const failed = result.state === "failed" ? " Seerr could not send it on, so it is marked as failed there." : "";
  const said = ok ? `${requestedMessage(result, is4k)}${failed}` : result.error || "Plekt could not send the request.";
  _setMessage(said, ok && !failed ? "success" : "error");
  if (notice) notice.textContent = ok ? "" : said;
  // A refusal often means the page was out of date, so it is checked again either way.
  const taken = result.seasons || seasons;
  noteRequestResult({ mediaType, mediaId, is4k, accepted: ok && !result.outdated ? result.state || "pending" : "", covers: (season) => taken.includes(season.seasonNumber) });
  return ok;
}

/** Has Seerr send a failed request on again: one season's, or every failed one of the title. */
async function retrySeerrRequest({ mediaType, mediaId, is4k, season, button }) {
  const result = await postToSeerr("/api/seerr/retry", { mediaType, mediaId, is4k, ...(season !== null ? { season } : {}) }, { button, busyLabel: "Retrying…", doneLabel: "Sent again" });
  if (!result) return false;
  const ok = result.ok === true;
  _setMessage(ok ? "Seerr is sending the request on again." : result.error || "Plekt could not retry the request.", ok ? "success" : "error");
  noteRequestResult({ mediaType, mediaId, is4k, accepted: ok && !result.outdated ? "approved" : "", covers: (entry) => Boolean(is4k ? entry.canRetry4k : entry.canRetry) && (season === null || entry.seasonNumber === season) });
  return ok;
}

// ── Season picker ──────────────────────────────────────────────────────────

/** `only` is the season somebody has asked for. Without one, the newest is ticked. */
function pickerRowsHtml(seasons, status, is4k, only) {
  const quality = is4k ? " in 4K" : "";
  // The specials are never ticked by Plekt itself, also when a show has nothing else.
  const latest = Math.max(1, ...seasons.map((season) => Number(season.season_number)));
  return seasons.map((season) => {
    const seasonNumber = Number(season.season_number);
    const availability = tvSeasonAvailability(status || {}, seasonNumber);
    const current = status ? seasonState(status, seasonNumber, is4k) : "unknown";
    const released = Number(availability?.released || 0);
    const owned = Number((is4k ? availability?.available4k : availability?.available) || 0);
    const label = {
      available: `All ${released} available${quality}`,
      unknown: "Availability not known",
      open: !availability ? "Episode count unknown" : released ? `${owned}/${released} available${quality}` : "Not aired yet",
    }[current] || STATE_LABELS[current][0];
    const selectable = ["open", "declined", "unknown"].includes(current);
    const ticked = only === null ? current === "open" && seasonNumber === latest : selectable && seasonNumber === only;
    return `
      <label class="seerr-season-row">
        <input type="checkbox" class="seerr-season-checkbox" value="${seasonNumber}" ${ticked ? "checked" : ""} ${selectable ? "" : "disabled"} />
        <span class="seerr-season-row-label">${escapeHtml(formatSeasonTitle(seasonNumber, season.name))}</span>
        <span class="seerr-season-row-status">${escapeHtml(label)}</span>
      </label>
    `;
  }).join("");
}

/**
 * Opens the season picker for exactly this show, whichever show page is or was open behind it. The row of a season
 * passes that season as `only`, with the `options` it has read already.
 */
export async function openSeerrSeasonPicker(mediaId, { is4k = false, title = "", opener = null, only = null, options: known = null } = {}) {
  if (!mediaId) {
    _setMessage(NO_TMDB_ID, "error");
    return;
  }
  const target = { mediaType: "tv", mediaId, is4k };
  const context = openShowContext(mediaId);
  const dialog = openRequestDialog({
    heading: `Request ${is4k ? "4K " : ""}seasons`,
    introHtml: `Choose which seasons of ${escapeHtml(context?.show?.title || title || "this show")} to request${is4k ? " in 4K" : ""} on Seerr${escapeHtml(forWhom())}.`,
    bodyHtml: '<div class="seerr-season-list"><p class="muted-copy">Loading seasons…</p></div>',
    actionsHtml: '<button class="button-ghost seerr-season-select-all" type="button" disabled>Select all</button>',
    submitLabel: "Request selected",
    opener: leaveMenu(opener),
  });
  const { overlay, submit, message } = dialog;
  const list = overlay.querySelector(".seerr-season-list");
  const selectAll = overlay.querySelector(".seerr-season-select-all");
  const picked = () => [...overlay.querySelectorAll(".seerr-season-checkbox:checked")].map((checkbox) => Number(checkbox.value));
  let advanced = null;
  let quota = {};
  const pickedTooMany = () => quota.limit > 0 && Math.max(1, picked().length) > quota.remaining;
  const checkQuota = () => {
    // A request is on its way, and the button says so.
    if (submit.dataset.seerrBusy) return;
    submit.disabled = pickedTooMany();
    message.textContent = !submit.disabled ? "" : quota.remaining ? `Only ${quota.remaining} season ${quota.remaining === 1 ? "request is" : "requests are"} left, so choose fewer.` : "The request limit is used up, so Seerr takes no new season request for now.";
  };
  selectAll.addEventListener("click", () => {
    overlay.querySelectorAll(".seerr-season-checkbox:not(:disabled)").forEach((checkbox) => { if (Number(checkbox.value) !== 0) checkbox.checked = true; });
    checkQuota();
  });
  list.addEventListener("change", checkQuota);
  submit.addEventListener("click", async () => {
    const seasons = picked();
    if (submit.dataset.seerrBusy || !dialog.isCurrent() || pickedTooMany()) return;
    if (!seasons.length) {
      message.textContent = "Select at least one season.";
      return;
    }
    if (await sendSeerrRequest({ ...target, seasons, choices: advanced?.read(), button: submit, notice: message })) dialog.close();
    // Other seasons may have been ticked meanwhile. The reason for the refusal stays.
    else submit.disabled = pickedTooMany();
  });

  const before = statusFor("tv", mediaId);
  const [details, status, options] = await Promise.all([
    context?.tmdbData || Promise.resolve(fetchTmdbDetails("tv", mediaId, title, {}, { immediate: true })).catch(() => null),
    isSettled(before) ? before : loadSeerrStatus("tv", mediaId),
    known || loadRequestOptions(target),
  ]);
  // Closed, or replaced by the picker of another show, while this one was loading.
  if (!overlay.isConnected) return;
  const all = [...(details?.seasons || [])];
  // The page can list the seasons another way than TMDB does.
  if (only !== null && !all.some((season) => Number(season.season_number) === only)) all.push({ season_number: only });
  all.sort((a, b) => Number(a.season_number) - Number(b.season_number));
  // The specials come last, and only when Seerr takes requests for them.
  const seasons = [...all.filter((season) => Number(season.season_number) > 0), ...(options.specials || only === 0 ? all.filter((season) => Number(season.season_number) === 0) : [])];
  if (!seasons.length) {
    list.innerHTML = '<p class="muted-copy">Plekt could not load the seasons of this show. Try again in a moment.</p>';
    return;
  }
  list.innerHTML = pickerRowsHtml(seasons, status, is4k, only);
  const seerrDown = Boolean(status) && isOld(status);
  const nothingLeft = seerrDown || options.outdated || !overlay.querySelector(".seerr-season-checkbox:not(:disabled)");
  selectAll.disabled = nothingLeft;
  submit.disabled = nothingLeft;
  if (options.outdated) message.textContent = options.error;
  else if (seerrDown) message.textContent = status.seerrError || "Seerr is not answering.";
  else if (nothingLeft && (is4k ? status?.blocked4k : status?.blocked)) message.textContent = "This title is blocked on Seerr, so it cannot be requested.";
  else if (nothingLeft) message.textContent = "There is nothing left to request.";
  if (nothingLeft) return;
  quota = options.quota || {};
  dialog.showQuota(quota, "tv");
  advanced = attachAdvanced(dialog, options, target);
  checkQuota();
  if (!status && !submit.disabled) message.textContent = "Plekt could not check what you already have or have requested.";
}
