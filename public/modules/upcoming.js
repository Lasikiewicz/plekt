import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { currentTenantCacheKey, state, elements } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, tvShowTmdbHref } from "./utils.js?v=2.8.0.0.13";
import { posterMarkup, hydratePosters } from "./images.js?v=2.8.0.0.13";

let _cb = {};

const UPCOMING_SEARCH_MIN_CHARS = 1;
const UPCOMING_SEARCH_WINDOW_MONTHS = 12;
const UPCOMING_SEARCH_DEBOUNCE_MS = 220;
// The calendar renders one block per month. A small buffer either side of the
// current month is loaded up front so the page opens with somewhere to scroll
// in both directions; scrolling near either end grows the range further.
const UPCOMING_INITIAL_PAST_MONTHS = 1;
const UPCOMING_INITIAL_FUTURE_MONTHS = 1;
// Furthest the loaded range may grow from the current month in either
// direction (docs/upcoming.md); every added month costs a server build.
const UPCOMING_MAX_MONTHS_FROM_CURRENT = 24;
// How close to either end of the scroll container the user must get before the
// next month is appended/prepended.
const UPCOMING_EXTEND_THRESHOLD_PX = 400;
const DEFAULT_CALENDAR_FEED_TYPES = ["tv", "movies"];
let savedCalendarFeedTypes = [...DEFAULT_CALENDAR_FEED_TYPES];
// How long after a programmatic jump to keep ignoring scroll events, so the
// jump's own scrolling is never mistaken for the user browsing.
const UPCOMING_ANCHOR_HOLD_MS = 250;
// Most months a jump may append below its target to make room to raise it to
// the top of the page.
const UPCOMING_ANCHOR_FILL_PASSES = 6;

let upcomingSearchTimer = undefined;
let upcomingSearchRequestId = 0;
const upcomingBackgroundLoads = new Map();
const upcomingMonthChecked = new Map();
const UPCOMING_RECHECK_DELAYS = [1500, 2500, 4000, 8000, 12000, 15000, 20000];
const UPCOMING_CLIENT_FRESH_MS = 5 * 60 * 1000;
let upcomingScope = "";
let upcomingHistoryRevision = 0;
let upcomingAnchorRevision = 0;
// Selector of the element that must stay pinned to the top of the viewport
// across re-renders. Set while opening the page or jumping to a month, so the
// anchor survives the re-render that lands when episode data arrives.
let pendingAnchorSelector = "";
// Timestamp until which scroll events belong to a jump rather than the user.
let anchorHoldUntil = 0;
let upcomingScrollScheduled = false;

export function initUpcoming(callbacks) {
  _cb = callbacks;
  elements.upcomingPrevButton?.addEventListener("click", () => shiftUpcomingMonth(-1));
  elements.upcomingNextButton?.addEventListener("click", () => shiftUpcomingMonth(1));
  elements.upcomingTodayButton?.addEventListener("click", () => goToToday());
  document.getElementById("upcomingMobileTodayButton")?.addEventListener("click", () => goToToday());
  elements.upcomingCalendarFeedButton?.addEventListener("click", () => openCalendarFeedDialog());
  elements.upcomingCalendarFeedClose?.addEventListener("click", closeCalendarFeedDialog);
  elements.upcomingCalendarFeedDialog?.addEventListener("click", (event) => {
    if (event.target === elements.upcomingCalendarFeedDialog) closeCalendarFeedDialog();
  });
  elements.upcomingCalendarFeedDialog?.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCalendarFeedDialog();
  });
  elements.upcomingCalendarFeedRegenerate?.addEventListener("click", () => regenerateCalendarFeedUrl());
  elements.upcomingCalendarFeedCopy?.addEventListener("click", () => copyCalendarFeedUrl());
  elements.upcomingCalendarFeedIncludeTv?.addEventListener("change", handleCalendarFeedTypeChange);
  elements.upcomingCalendarFeedIncludeMovies?.addEventListener("change", handleCalendarFeedTypeChange);
  elements.upcomingSearchInput?.addEventListener("input", () => {
    state.upcomingSearch = elements.upcomingSearchInput.value || "";
    renderUpcoming();
    scheduleUpcomingSearchWindow();
  });
  elements.upcomingCalendar?.addEventListener("click", (event) => {
    const viewMoreButton = event.target.closest("[data-upcoming-view-more]");
    if (viewMoreButton) {
      const group = viewMoreButton.closest(".upcoming-entry-group");
      const overflow = group?.querySelector(".upcoming-entry-overflow");
      if (!overflow) return;
      const isExpanded = viewMoreButton.getAttribute("aria-expanded") === "true";
      overflow.hidden = isExpanded;
      viewMoreButton.setAttribute("aria-expanded", String(!isExpanded));
      viewMoreButton.textContent = isExpanded
        ? viewMoreButton.dataset.collapsedLabel || "View more"
        : "View less";
      return;
    }
    const entry = event.target.closest("[data-upcoming-tmdb], [data-upcoming-show]");
    if (!entry) return;
    const tmdbId = entry.dataset.upcomingTmdb || "";
    const showId = entry.dataset.upcomingShow || "";
    if (tmdbId) _cb.navigateTo?.(tvShowTmdbHref(tmdbId, entry.dataset.upcomingTitle));
    else if (showId) _cb.navigateTo?.(`/tvshow/${encodeURIComponent(showId)}`);
  });
  // The page-shell is the app's scroll container - body itself never scrolls.
  // One handler drives poster hydration, the visible-month title, and the
  // range growth in both directions.
  scrollContainerEl()?.addEventListener("scroll", handleUpcomingScroll, { passive: true });
}

async function openCalendarFeedDialog() {
  const dialog = elements.upcomingCalendarFeedDialog;
  dialog?.classList.remove("hidden");
  dialog?.focus();
  setCalendarFeedUrl("", false);
  const status = elements.upcomingCalendarFeedStatus;
  if (status) status.textContent = "Loading your private calendar URL…";
  try {
    const response = await fetch("/api/calendar-feed/settings", { headers: { ...authHeaders(), "X-Plekt-Calendar-Origin": window.location.origin } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not load calendar feed settings");
    setCalendarFeedTypes(payload.types);
    savedCalendarFeedTypes = getSelectedCalendarFeedTypes();
    setCalendarFeedUrl(payload.url || "", payload.ready);
    if (status) status.textContent = !payload.ready
      ? payload.message || "Open Plekt at an internet-reachable address first."
      : payload.url
      ? "Anyone with this URL can read the feed. Regenerating it immediately revokes the previous URL."
      : "Generate a private URL to subscribe to this calendar.";
  } catch (error) {
    setCalendarFeedUrl("", false);
    if (status) status.textContent = error.message || "Could not load calendar feed settings";
  }
}

function closeCalendarFeedDialog() {
  elements.upcomingCalendarFeedDialog?.classList.add("hidden");
  elements.upcomingCalendarFeedButton?.focus();
}

function handleCalendarFeedTypeChange(event) {
  const types = getSelectedCalendarFeedTypes();
  const actionsHidden = elements.upcomingCalendarFeedActions?.classList.contains("hidden");
  if (!types.length) {
    event.currentTarget.checked = true;
    if (!actionsHidden && elements.upcomingCalendarFeedStatus) {
      elements.upcomingCalendarFeedStatus.textContent = "Select TV shows, movies, or both.";
    }
    return;
  }
  if (actionsHidden) return;
  const hasUrl = Boolean(elements.upcomingCalendarFeedUrl?.value);
  const changed = !sameCalendarFeedTypes(types, savedCalendarFeedTypes);
  if (elements.upcomingCalendarFeedRegenerate) {
    elements.upcomingCalendarFeedRegenerate.textContent = hasUrl
      ? changed ? "Update URL" : "Regenerate URL"
      : "Generate URL";
  }
  const status = elements.upcomingCalendarFeedStatus;
  if (!status) return;
  status.textContent = hasUrl && changed
    ? "Selection changed. Update the URL to apply it; this immediately revokes the current URL."
    : hasUrl
      ? "Anyone with this URL can read the selected feed. Regenerating it immediately revokes the previous URL."
      : "Generate a private URL to save this calendar selection.";
}

async function regenerateCalendarFeedUrl() {
  const button = elements.upcomingCalendarFeedRegenerate;
  const status = elements.upcomingCalendarFeedStatus;
  if (button) button.disabled = true;
  if (status) status.textContent = "Generating a new private URL…";
  try {
    const types = getSelectedCalendarFeedTypes();
    if (!types.length) throw new Error("Select TV shows, movies, or both.");
    const response = await fetch("/api/calendar-feed/settings", {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json", "X-Plekt-Calendar-Origin": window.location.origin },
      body: JSON.stringify({ types }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || payload.message || "Could not generate calendar feed URL");
    setCalendarFeedTypes(payload.types || types);
    savedCalendarFeedTypes = getSelectedCalendarFeedTypes();
    setCalendarFeedUrl(payload.url || "", payload.ready);
    if (status) status.textContent = "New URL generated with the selected content. The previous URL was revoked immediately.";
  } catch (error) {
    setCalendarFeedUrl("", false);
    if (status) status.textContent = error.message || "Could not generate calendar feed URL";
  } finally {
    if (button) button.disabled = false;
  }
}

function setCalendarFeedUrl(url, ready = true) {
  const usable = ready === true;
  const visibleUrl = usable ? String(url || "") : "";
  if (elements.upcomingCalendarFeedUrl) elements.upcomingCalendarFeedUrl.value = visibleUrl;
  elements.upcomingCalendarFeedUrlFields?.classList.toggle("hidden", !visibleUrl);
  if (elements.upcomingCalendarFeedCopy) {
    elements.upcomingCalendarFeedCopy.disabled = !visibleUrl;
    elements.upcomingCalendarFeedCopy.classList.toggle("hidden", !visibleUrl);
  }
  elements.upcomingCalendarFeedActions?.classList.toggle("hidden", !usable);
  if (elements.upcomingCalendarFeedRegenerate) {
    const changed = !sameCalendarFeedTypes(getSelectedCalendarFeedTypes(), savedCalendarFeedTypes);
    elements.upcomingCalendarFeedRegenerate.textContent = visibleUrl
      ? changed ? "Update URL" : "Regenerate URL"
      : "Generate URL";
    elements.upcomingCalendarFeedRegenerate.disabled = !usable;
  }
}

function setCalendarFeedTypes(types) {
  const selected = Array.isArray(types)
    ? DEFAULT_CALENDAR_FEED_TYPES.filter((type) => types.includes(type))
    : [];
  const effective = selected.length ? selected : [...DEFAULT_CALENDAR_FEED_TYPES];
  if (elements.upcomingCalendarFeedIncludeTv) elements.upcomingCalendarFeedIncludeTv.checked = effective.includes("tv");
  if (elements.upcomingCalendarFeedIncludeMovies) elements.upcomingCalendarFeedIncludeMovies.checked = effective.includes("movies");
}

function getSelectedCalendarFeedTypes() {
  const types = [];
  if (elements.upcomingCalendarFeedIncludeTv?.checked) types.push("tv");
  if (elements.upcomingCalendarFeedIncludeMovies?.checked) types.push("movies");
  return types;
}

function sameCalendarFeedTypes(left = [], right = []) {
  return left.length === right.length && left.every((type) => right.includes(type));
}

async function copyCalendarFeedUrl() {
  const input = elements.upcomingCalendarFeedUrl;
  const status = elements.upcomingCalendarFeedStatus;
  const url = input?.value || "";
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    if (status) status.textContent = "URL copied. Paste it into your calendar app.";
  } catch {
    input.focus();
    input.select();
    if (status) status.textContent = "Select the URL and copy it into your calendar app.";
  }
}

function authHeaders() {
  return buildAuthHeaders(state.token);
}

function scrollContainerEl() {
  return document.querySelector(".page-shell");
}

function isoFromDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dateFromIso(dayIso) {
  const [year, month, day] = dayIso.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function todayIsoDate() {
  return isoFromDate(new Date());
}

function currentMonth() {
  return todayIsoDate().slice(0, 7);
}

function addDays(dayIso, delta) {
  const date = dateFromIso(dayIso);
  date.setDate(date.getDate() + delta);
  return isoFromDate(date);
}

// Monday of the week containing the given day.
function weekStartOf(dayIso) {
  const date = dateFromIso(dayIso);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return isoFromDate(date);
}

function addMonths(month, delta) {
  const [year, monthNumber] = month.split("-").map(Number);
  const shifted = new Date(year, monthNumber - 1 + delta, 1);
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}`;
}

function startOfMonthIso(monthKey) {
  return `${monthKey}-01`;
}

function endOfMonthIso(monthKey) {
  const [year, monthNumber] = monthKey.split("-").map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  return `${monthKey}-${String(lastDay).padStart(2, "0")}`;
}

function activeMonth() {
  if (!/^\d{4}-\d{2}$/.test(state.upcomingMonth || "")) state.upcomingMonth = currentMonth();
  return state.upcomingMonth;
}

function monthKeysInRange(startIso, endIso) {
  const keys = [];
  let [y, m] = startIso.slice(0, 7).split("-").map(Number);
  const [ey, em] = endIso.slice(0, 7).split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    keys.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return keys;
}

function resetUpcomingRange(monthKey) {
  state.upcomingRangeStart = startOfMonthIso(addMonths(monthKey, -UPCOMING_INITIAL_PAST_MONTHS));
  state.upcomingRangeEnd = endOfMonthIso(addMonths(monthKey, UPCOMING_INITIAL_FUTURE_MONTHS));
}

function ensureUpcomingRange() {
  const start = state.upcomingRangeStart;
  const end = state.upcomingRangeEnd;
  if (/^\d{4}-\d{2}-\d{2}$/.test(start || "") && /^\d{4}-\d{2}-\d{2}$/.test(end || "") && start < end) return;
  resetUpcomingRange(currentMonth());
}

function extendRangePast() {
  const nextMonth = addMonths(state.upcomingRangeStart.slice(0, 7), -1);
  if (nextMonth < addMonths(currentMonth(), -UPCOMING_MAX_MONTHS_FROM_CURRENT)) return false;
  state.upcomingRangeStart = startOfMonthIso(nextMonth);
  return true;
}

function extendRangeFuture() {
  const nextMonth = addMonths(state.upcomingRangeEnd.slice(0, 7), 1);
  if (nextMonth > addMonths(currentMonth(), UPCOMING_MAX_MONTHS_FROM_CURRENT)) return false;
  state.upcomingRangeEnd = endOfMonthIso(nextMonth);
  return true;
}

function ensureRangeCoversMonth(monthKey) {
  ensureUpcomingRange();
  while (monthKey < state.upcomingRangeStart.slice(0, 7) && extendRangePast());
  while (monthKey > state.upcomingRangeEnd.slice(0, 7) && extendRangeFuture());
}

// The Monday of every week a month's grid needs, including the partial weeks at
// each end that carry blank cells for the neighbouring months.
function weekStartsInMonth(monthKey) {
  const starts = [];
  let cursor = weekStartOf(startOfMonthIso(monthKey));
  const lastWeek = weekStartOf(endOfMonthIso(monthKey));
  while (cursor <= lastWeek) {
    starts.push(cursor);
    cursor = addDays(cursor, 7);
  }
  return starts;
}

// A straddling week appears in both months' grids, so the week alone does not
// identify a row - the owning month is part of the key.
function weekRowSelector(dayIso) {
  return `[data-month="${dayIso.slice(0, 7)}"][data-week="${weekStartOf(dayIso)}"]`;
}

// Re-applies the pending scroll anchor after a render. Episode data arrives
// after the first paint, so without this the row the user asked for would
// drift as empty day cells fill in.
function applyPendingAnchor() {
  if (!pendingAnchorSelector) return;
  elements.upcomingCalendar?.querySelector(pendingAnchorSelector)
    ?.scrollIntoView({ block: "start", behavior: "auto" });
}

// `scrollIntoView` can only lift the anchor as far as the bottom of the scroll
// range allows. When the target is the last month loaded there is nothing below
// it to scroll against, so it comes to rest partway down the page instead of at
// the top. Add months underneath until the page is tall enough to raise it.
function fillBelowAnchor() {
  const root = scrollContainerEl();
  if (!root || !pendingAnchorSelector) return;
  // The search view has no calendar to anchor against, so there is nothing to
  // make room for - growing the range would just fetch months for nothing.
  if (normalizeUpcomingSearch(state.upcomingSearch)) return;
  for (let pass = 0; pass < UPCOMING_ANCHOR_FILL_PASSES; pass += 1) {
    if (root.scrollTop < root.scrollHeight - root.clientHeight - 1) return;
    if (!extendRangeFuture()) return;
    renderUpcoming();
  }
}

async function anchorTo(selector, { revalidateMonth = "" } = {}) {
  const revision = ++upcomingAnchorRevision;
  pendingAnchorSelector = selector;
  renderUpcoming();
  // The title normally tracks scrolling, but nothing has scrolled yet - name
  // the target month up front so it is correct while episode data loads.
  if (elements.upcomingMonthTitle) elements.upcomingMonthTitle.textContent = monthTitle(activeMonth());
  applyPendingAnchor();
  // Runs before loading so the months it adds are fetched by the same pass.
  fillBelowAnchor();
  try {
    await loadUpcoming({ revalidateMonth });
  } catch (error) {
    _cb.setMessage?.(error.message, "error");
  }
  if (revision !== upcomingAnchorRevision) return;
  applyPendingAnchor();
  pendingAnchorSelector = "";
  // Scroll events are delivered asynchronously, so the ones this jump just
  // generated are still queued. Ignore them for a beat, otherwise the first one
  // reads the month straight back off the viewport and undoes the step.
  anchorHoldUntil = Date.now() + UPCOMING_ANCHOR_HOLD_MS;
}

// Month stepping jumps straight to the target heading rather than animating -
// an animated scroll keeps firing scroll events after the jump is considered
// finished, and those would reset the active month to whatever it passed over.
function scrollToMonth(monthKey) {
  state.upcomingMonth = monthKey;
  ensureRangeCoversMonth(monthKey);
  return anchorTo(`[data-month-heading="${monthKey}"]`);
}

function scrollToWeekOf(dayIso, options = {}) {
  state.upcomingMonth = dayIso.slice(0, 7);
  ensureRangeCoversMonth(state.upcomingMonth);
  return anchorTo(weekRowSelector(dayIso), options);
}

function scrollToToday(options = {}) {
  const today = todayIsoDate();
  const isMobile = typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(max-width: 760px)").matches;
  if (isMobile) {
    state.upcomingMonth = today.slice(0, 7);
    ensureRangeCoversMonth(state.upcomingMonth);
    return anchorTo(`[data-day="${today}"]`, options);
  }
  return scrollToWeekOf(today, options);
}

function shiftUpcomingMonth(delta) {
  const target = addMonths(activeMonth(), delta);
  if (target < addMonths(currentMonth(), -UPCOMING_MAX_MONTHS_FROM_CURRENT)
    || target > addMonths(currentMonth(), UPCOMING_MAX_MONTHS_FROM_CURRENT)) return;
  scrollToMonth(target);
}

function syncMobileTodayButton() {
  const button = document.getElementById("upcomingMobileTodayButton");
  if (!button) return;
  if (state.activeView !== "upcoming") {
    button.classList.add("hidden");
    return;
  }
  const todayEl = elements.upcomingCalendar?.querySelector(".is-today");
  if (!todayEl) {
    button.classList.remove("hidden");
    return;
  }
  const rect = todayEl.getBoundingClientRect();
  const root = scrollContainerEl();
  const rootRect = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  const isVisible = rect.bottom > rootRect.top + 40 && rect.top < rootRect.bottom - 40;
  button.classList.toggle("hidden", isVisible);
}

function goToToday() {
  scrollToToday();
  window.requestAnimationFrame(syncMobileTodayButton);
}

// Called whenever the Upcoming page is navigated to, so it always opens with
// today visible rather than wherever a prior visit's scroll position landed.
// Desktop anchors the containing week; mobile anchors the actual day card so
// an empty today still appears first in the agenda.
export function openUpcomingToToday() {
  const month = currentMonth();
  state.upcomingMonth = month;
  resetUpcomingRange(month);
  return scrollToToday({ revalidateMonth: month });
}

function handleUpcomingScroll() {
  if (state.activeView !== "upcoming" || upcomingScrollScheduled) return;
  upcomingScrollScheduled = true;
  window.requestAnimationFrame(() => {
    upcomingScrollScheduled = false;
    hydratePosters(elements.upcomingCalendar);
    if (normalizeUpcomingSearch(state.upcomingSearch)) return;
    // This scroll came from a jump, not the user: either one is still mid-flight
    // or its queued scroll events are only now being delivered. The target month
    // is already in `state.upcomingMonth` - reading it back off the viewport here
    // would replace it with wherever the scroll sits and leave the arrows
    // stepping from that month instead of the one just selected.
    if (pendingAnchorSelector || Date.now() < anchorHoldUntil) return;
    syncVisibleMonthTitle();
    syncMobileTodayButton();
    extendRangeForScrollPosition();
  });
}

function extendRangeForScrollPosition() {
  const root = scrollContainerEl();
  if (!root) return;
  const distanceFromBottom = root.scrollHeight - root.scrollTop - root.clientHeight;

  if (root.scrollTop < UPCOMING_EXTEND_THRESHOLD_PX) {
    const prevHeight = root.scrollHeight;
    const prevTop = root.scrollTop;
    if (!extendRangePast()) return;
    renderUpcoming();
    const addedHeight = root.scrollHeight - prevHeight;
    if (addedHeight > 0) root.scrollTop = prevTop + addedHeight;
    syncVisibleMonthTitle();
  } else if (distanceFromBottom < UPCOMING_EXTEND_THRESHOLD_PX) {
    if (!extendRangeFuture()) return;
    renderUpcoming();
  } else {
    return;
  }
  loadUpcoming().catch((error) => _cb.setMessage?.(error.message, "error"));
}

// Keeps the topbar title describing whichever month the user has scrolled to.
// The active month is the one whose heading is currently pinned, not the first
// row that still pokes above the fold: after jumping to a heading, the previous
// month's last row is left overlapping the top edge by the heading's offset, and
// treating that as the active month made the arrows step from the month behind
// the one on screen.
function syncVisibleMonthTitle() {
  const container = elements.upcomingCalendar;
  if (!container || !elements.upcomingMonthTitle) return;
  const topbar = document.querySelector(".page-topbar");
  const contentTop = topbar ? topbar.getBoundingClientRect().bottom : 0;

  const headings = container.querySelectorAll("[data-month-heading]");
  let visibleMonth = "";
  for (const heading of headings) {
    const rect = heading.getBoundingClientRect();
    // Headings run top to bottom, so the last one still pinned near the topbar
    // owns the viewport. Once a heading sits a full heading-height lower it
    // belongs to a month further down the page.
    if (rect.top > contentTop + rect.height) break;
    visibleMonth = heading.dataset.monthHeading || visibleMonth;
  }
  // Scrolled above the first heading - that month is the one on screen.
  if (!visibleMonth) visibleMonth = headings[0]?.dataset.monthHeading || "";
  if (!visibleMonth) return;

  state.upcomingMonth = visibleMonth;
  elements.upcomingMonthTitle.textContent = monthTitle(visibleMonth);
}

function activeUpcomingScope() {
  return state.token ? `${window.location.origin}|${currentTenantCacheKey()}|${state.token}|${upcomingHistoryRevision}` : "";
}

function syncUpcomingScope() {
  const scope = activeUpcomingScope();
  if (scope !== upcomingScope) {
    upcomingScope = scope;
    state.upcomingByMonth.clear();
    upcomingBackgroundLoads.clear();
    upcomingMonthChecked.clear();
    upcomingSearchRequestId += 1;
    state.upcomingSearchLoading = false;
  }
  return scope;
}

export function refreshUpcomingHistory() {
  upcomingHistoryRevision += 1;
  syncUpcomingScope();
  if (state.activeView !== "upcoming") return;
  renderUpcoming();
  if (shouldLoadSearchWindow()) scheduleUpcomingSearchWindow();
  else loadUpcoming().catch((error) => _cb.setMessage?.(error.message, "error"));
}

export async function loadUpcoming({ revalidateMonth = "" } = {}) {
  ensureUpcomingRange();
  const scope = syncUpcomingScope();
  if (!scope) return;
  const foreground = revalidateMonth || activeMonth();
  const months = monthKeysInRange(state.upcomingRangeStart, state.upcomingRangeEnd);
  const background = months.filter((month) => month !== foreground && !hasFreshUpcomingMonth(month));
  try {
    await fetchUpcomingMonth(foreground, { revalidate: Boolean(revalidateMonth) });
  } finally {
    // Give the visible month's render a frame before issuing adjacent requests.
    window.requestAnimationFrame(() => {
      if (scope !== activeUpcomingScope() || state.activeView !== "upcoming") return;
      for (const month of background) fetchUpcomingMonth(month).catch((error) => _cb.setMessage?.(error.message, "error"));
    });
  }
}

function shouldRecheckMonth(month, scope) {
  if (scope !== activeUpcomingScope() || state.activeView !== "upcoming") return false;
  return (month >= state.upcomingRangeStart && month <= state.upcomingRangeEnd)
    || (shouldLoadSearchWindow() && searchWindowMonths(activeMonth()).includes(month));
}

function hasFreshUpcomingMonth(month) {
  return state.upcomingByMonth.has(month) && Date.now() - (upcomingMonthChecked.get(month) || 0) < UPCOMING_CLIENT_FRESH_MS;
}

async function fetchUpcomingMonth(month, { revalidate = false, attempt = -1 } = {}) {
  const scope = syncUpcomingScope();
  if (!scope || (!revalidate && attempt < 0 && hasFreshUpcomingMonth(month))) return;
  if (upcomingBackgroundLoads.has(month)) return upcomingBackgroundLoads.get(month);
  const query = revalidate ? "&revalidate=1" : "";
  const promise = fetch(`/api/upcoming?month=${encodeURIComponent(month)}&stored=1${query}`, { headers: authHeaders() })
    .then((response) => {
      if (!response.ok) throw new Error("Failed to load upcoming episodes");
      return response.json();
    })
    .then((payload) => {
      if (scope !== activeUpcomingScope()) return;
      state.upcomingByMonth.set(month, Array.isArray(payload.episodes) ? payload.episodes : []);
      upcomingMonthChecked.set(month, Date.now());
      if (state.activeView === "upcoming") renderUpcoming();
      const nextAttempt = attempt + 1;
      if (payload.pending && nextAttempt < UPCOMING_RECHECK_DELAYS.length) {
        window.setTimeout(() => {
          if (shouldRecheckMonth(month, scope)) fetchUpcomingMonth(month, { attempt: nextAttempt }).catch(() => {});
        }, UPCOMING_RECHECK_DELAYS[nextAttempt]);
      }
    })
    .finally(() => {
      if (upcomingBackgroundLoads.get(month) === promise) upcomingBackgroundLoads.delete(month);
    });
  upcomingBackgroundLoads.set(month, promise);
  return promise;
}

function searchWindowMonths(anchorMonth) {
  return Array.from({ length: UPCOMING_SEARCH_WINDOW_MONTHS }, (_, index) => addMonths(anchorMonth, index));
}

function shouldLoadSearchWindow() {
  return normalizeUpcomingSearch(state.upcomingSearch).length >= UPCOMING_SEARCH_MIN_CHARS;
}

function scheduleUpcomingSearchWindow() {
  window.clearTimeout(upcomingSearchTimer);
  if (!shouldLoadSearchWindow()) {
    upcomingSearchRequestId += 1;
    state.upcomingSearchLoading = false;
    renderUpcoming();
    return;
  }
  upcomingSearchTimer = window.setTimeout(() => {
    loadUpcomingSearchWindow().catch((error) => {
      renderUpcoming();
      _cb.setMessage?.(error.message, "error");
    });
  }, UPCOMING_SEARCH_DEBOUNCE_MS);
}

async function loadUpcomingSearchWindow() {
  if (!syncUpcomingScope()) return;
  const requestId = upcomingSearchRequestId + 1;
  upcomingSearchRequestId = requestId;
  const months = searchWindowMonths(activeMonth());
  const missingMonths = months.filter((month) => !hasFreshUpcomingMonth(month));
  if (!missingMonths.length) {
    state.upcomingSearchLoading = false;
    renderUpcoming();
    return;
  }
  state.upcomingSearchLoading = true;
  renderUpcoming();
  try {
    for (const month of missingMonths) {
      if (requestId !== upcomingSearchRequestId || !shouldLoadSearchWindow()) return;
      await fetchUpcomingMonth(month);
    }
  } finally {
    if (requestId === upcomingSearchRequestId) state.upcomingSearchLoading = false;
  }
  if (requestId !== upcomingSearchRequestId) return;
  renderUpcoming();
}

function monthTitle(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const date = new Date(year, monthNumber - 1, 1);
  if (Number.isNaN(date.getTime())) return month;
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(date);
}

function normalizeUpcomingSearch(value) {
  return String(value || "").trim().toLowerCase();
}

function episodeCode(episode) {
  return `S${episode.season}E${episode.episode}`;
}

function filterUpcomingEpisodes(episodes = [], query = "") {
  const normalizedQuery = normalizeUpcomingSearch(query);
  if (!normalizedQuery) return episodes;
  return episodes.filter((episode) => {
    const searchable = [
      episode.showTitle,
      episode.episodeTitle,
      episodeCode(episode),
      `season ${episode.season}`,
      `episode ${episode.episode}`,
    ].join(" ").toLowerCase();
    return searchable.includes(normalizedQuery);
  });
}

function entryMarkup(episode) {
  const code = episodeCode(episode);
  const tooltipParts = [episode.showTitle, code];
  if (episode.episodeTitle) tooltipParts.push(episode.episodeTitle);
  const posterItem = {
    media_type: "episode",
    season: episode.season,
    poster_url: episode.posterUrl || "",
    season_poster_url: episode.seasonPosterUrl || "",
    title: episode.showTitle || "",
  };
  // The representative episode's watch-record id lets the standard poster
  // pipeline (/api/poster + hydratePosters) resolve cached artwork.
  if (episode.posterRecordId) posterItem.id = episode.posterRecordId;
  return `
    <button class="upcoming-entry" type="button"
      data-upcoming-tmdb="${escapeAttribute(episode.tmdbId || "")}"
      data-upcoming-show="${escapeAttribute(episode.showId || "")}"
      data-upcoming-title="${escapeAttribute(episode.showTitle || "")}"
      title="${escapeAttribute(tooltipParts.join(" - "))}">
      <span class="upcoming-entry-poster-wrap">
        ${posterMarkup(posterItem, "upcoming-entry-poster")}
      </span>
      <span class="upcoming-entry-text">
        <span class="upcoming-entry-title">${escapeHtml(episode.showTitle || "Unknown show")}</span>
        <span class="upcoming-entry-meta">
          <span class="upcoming-entry-code">${escapeHtml(code)}</span>
          ${episode.episodeTitle ? `<span class="upcoming-entry-episode">${escapeHtml(episode.episodeTitle)}</span>` : ""}
        </span>
      </span>
    </button>`;
}

function episodesByShow(episodes) {
  const groups = new Map();
  for (const episode of episodes) {
    const showId = String(episode.showId || "").trim();
    const tmdbId = String(episode.tmdbId || "").trim();
    const title = String(episode.showTitle || "").trim().toLowerCase();
    const key = showId ? `show:${showId}` : tmdbId ? `tmdb:${tmdbId}` : `title:${title}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(episode);
  }
  return Array.from(groups.values());
}

function dayEntriesMarkup(episodes) {
  return episodesByShow(episodes).map((showEpisodes) => {
    const visibleEpisodes = showEpisodes.slice(0, 2);
    const extraEpisodes = showEpisodes.slice(2);
    const entries = visibleEpisodes.map(entryMarkup).join("");
    if (!extraEpisodes.length) {
      return `<div class="upcoming-entry-group">${entries}</div>`;
    }

    const collapsedLabel = `View ${extraEpisodes.length} more`;
    return `
      <div class="upcoming-entry-group">
        ${entries}
        <div class="upcoming-entry-overflow" hidden>${extraEpisodes.map(entryMarkup).join("")}</div>
        <button class="upcoming-view-more" type="button" data-upcoming-view-more
          data-collapsed-label="${escapeAttribute(collapsedLabel)}" aria-expanded="false">${escapeHtml(collapsedLabel)}</button>
      </div>`;
  }).join("");
}

// Episodes are indexed by day once per render instead of re-scanning each
// month's list for every cell.
function episodesByDayInRange() {
  const byDay = new Map();
  for (const monthKey of monthKeysInRange(state.upcomingRangeStart, state.upcomingRangeEnd)) {
    for (const episode of state.upcomingByMonth.get(monthKey) || []) {
      const dayIso = String(episode.airDate || "").slice(0, 10);
      if (!dayIso) continue;
      if (!byDay.has(dayIso)) byDay.set(dayIso, []);
      byDay.get(dayIso).push(episode);
    }
  }
  return byDay;
}

function dayCellMarkup(dayIso, episodes, todayIso) {
  const date = dateFromIso(dayIso);
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(date);

  const classes = ["upcoming-week-day"];
  if (dayIso === todayIso) classes.push("is-today");
  if (dayIso < todayIso) classes.push("is-past");
  if (!episodes.length) classes.push("is-empty");

  return `
    <div class="${classes.join(" ")}" data-day="${dayIso}">
      <div class="upcoming-week-day-head">
        <span class="upcoming-week-day-weekday">${escapeHtml(weekday)}</span>
        <span class="upcoming-week-day-number">${date.getDate()}</span>
      </div>
      <div class="upcoming-week-day-entries">${dayEntriesMarkup(episodes)}</div>
    </div>`;
}

function renderMonthGridView() {
  const container = elements.upcomingCalendar;
  if (!container) return;

  ensureUpcomingRange();

  const todayIso = todayIsoDate();
  const byDay = episodesByDayInRange();

  const blocks = monthKeysInRange(state.upcomingRangeStart, state.upcomingRangeEnd).map((monthKey) => {
    const rows = weekStartsInMonth(monthKey).map((weekStart) => {
      const cells = [];
      for (let offset = 0; offset < 7; offset += 1) {
        const dayIso = addDays(weekStart, offset);
        // Days belonging to a neighbouring month stay blank here so they only
        // ever appear under their own month heading.
        if (dayIso.slice(0, 7) !== monthKey) {
          cells.push(`<div class="upcoming-week-day is-outside" aria-hidden="true"></div>`);
          continue;
        }
        cells.push(dayCellMarkup(dayIso, byDay.get(dayIso) || [], todayIso));
      }
      return `<div class="upcoming-week-row" data-week="${weekStart}" data-month="${monthKey}">${cells.join("")}</div>`;
    });

    return `
      <div class="upcoming-month-block">
        <div class="upcoming-month-heading" data-month-heading="${monthKey}">${escapeHtml(monthTitle(monthKey))}</div>
        <div class="upcoming-month-grid">${rows.join("")}</div>
      </div>`;
  });

  const root = scrollContainerEl();
  const previousTop = root ? root.scrollTop : 0;
  const mobile = window.matchMedia("(max-width: 760px)").matches;
  const anchorAttribute = mobile ? "data-day" : "data-week";
  const viewportTop = document.querySelector(".page-topbar")?.getBoundingClientRect().bottom || root?.getBoundingClientRect().top || 0;
  const anchor = root && !pendingAnchorSelector && [...container.querySelectorAll(`[${anchorAttribute}]`)]
    .find((entry) => entry.getBoundingClientRect().bottom > viewportTop);
  const anchorTop = anchor && anchor.getBoundingClientRect().top;
  const anchorSelector = anchor && `[${anchorAttribute}="${anchor.getAttribute(anchorAttribute)}"]`;
  const anchorMonth = anchor && !mobile ? `[data-month="${anchor.dataset.month}"]` : "";

  container.innerHTML = blocks.join("");

  // Replacing the calendar's markup empties the scroller for an instant, which
  // collapses its scroll position. Every render that is not about to reposition
  // deliberately has to put it back, or a background month load drops the user
  // back at the top of the range.
  if (root && !pendingAnchorSelector) {
    root.scrollTop = previousTop;
    const replacement = anchorSelector && container.querySelector(anchorSelector + anchorMonth);
    if (replacement) root.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
  }

  hydratePosters(container);
  applyPendingAnchor();
  if (!pendingAnchorSelector) syncVisibleMonthTitle();
}

function renderSearchResultsView(searchQuery) {
  const container = elements.upcomingCalendar;
  if (!container) return;

  if (elements.upcomingMonthTitle) elements.upcomingMonthTitle.textContent = "Search results";

  const todayIso = todayIsoDate();
  const monthKeys = Array.from(state.upcomingByMonth.keys()).sort();

  let lastMonthKey = "";
  let totalMatches = 0;
  const parts = [];
  for (const monthKey of monthKeys) {
    const monthEpisodes = state.upcomingByMonth.get(monthKey) || [];
    const matches = filterUpcomingEpisodes(monthEpisodes, searchQuery);
    if (!matches.length) continue;

    const byDay = new Map();
    for (const episode of matches) {
      const dayIso = String(episode.airDate || "").slice(0, 10);
      if (!dayIso) continue;
      if (!byDay.has(dayIso)) byDay.set(dayIso, []);
      byDay.get(dayIso).push(episode);
    }
    const dayIsos = Array.from(byDay.keys()).sort();
    if (!dayIsos.length) continue;

    if (monthKey !== lastMonthKey) {
      lastMonthKey = monthKey;
      parts.push(`<div class="upcoming-month-heading">${escapeHtml(monthTitle(monthKey))}</div>`);
    }

    for (const dayIso of dayIsos) {
      const dayEpisodes = byDay.get(dayIso);
      totalMatches += dayEpisodes.length;
      parts.push(dayCellMarkup(dayIso, dayEpisodes, todayIso));
    }
  }

  const statusMessage = !totalMatches
    ? `<p class="upcoming-status">${state.upcomingSearchLoading
      ? "Searching upcoming episodes..."
      : `No episodes match "${escapeHtml(searchQuery.trim())}".`}</p>`
    : "";

  container.innerHTML = `
    <div class="upcoming-month-list">${parts.join("")}</div>
    ${statusMessage}`;

  hydratePosters(container);
}

export function renderUpcoming() {
  syncUpcomingScope();
  if (elements.upcomingSearchInput && elements.upcomingSearchInput.value !== state.upcomingSearch) {
    elements.upcomingSearchInput.value = state.upcomingSearch || "";
  }
  const searchQuery = state.upcomingSearch || "";
  if (normalizeUpcomingSearch(searchQuery)) {
    return renderSearchResultsView(searchQuery);
  }
  return renderMonthGridView();
}
