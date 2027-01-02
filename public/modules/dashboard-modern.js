import { episodeCode, escapeHtml, showName } from "./utils.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { artKey, requestArtKey } from "./card-art.js?v=2.8.0.0.12";
import { ART_TOGGLE_EVENT, isArtEnabled } from "./appearance.js?v=2.8.0.0.12";
import { nowPlayingOptions } from "./now-playing-options.js?v=2.8.0.0.12";
// The same folded-poster behaviour on the Library and History pages.
import "./page-card-open.js?v=2.8.0.0.12";

// Dashboard behaviour added with the Modern theme style (plan/archive/theme-styles/plan.md),
// now the only style: compact rows, collapsed TV runs, the featured Up Next cards
// and backdrop artwork.
//
// Compact rows: "Recently watched" TV and Movies, and the Up Next rail (the second
// dashboard row). Up Next keeps its own toggle and remembered setting.

// Refresh the small Recently Watched preview independently of provider sync
// and detail-page modules, retaining painted rows until current data arrives.
export function createDashboardHistoryLiveRefresh(loadHistory, renderHistory) {
  let active = null;
  let queued = false;
  return function refresh() {
    if (!state.token || state.activeView !== "dashboard") return Promise.resolve();
    queued = true;
    if (active) return active;
    active = Promise.resolve().then(async () => {
      do {
        queued = false;
        // An earlier initial load may predate the event. Fetch again after it.
        await state.historyLoadPromise?.catch(() => {});
        if (!state.token || state.activeView !== "dashboard") break;
        await loadHistory({ force: true, silent: true });
        if (state.activeView === "dashboard") renderHistory();
      } while (queued);
    }).finally(() => { active = null; });
    return active;
  };
}

// --- Compact rows --------------------------------------------------------
// The toggle beside each "Recently watched" title folds every card in that
// row into its poster (the details slide closed behind it). Clicking a
// folded poster opens that card in place, closing whichever was open; a
// further click behaves as normal. Clicking a folded stack (a collapsed run)
// expands the run with every card in it open, and it folds back into a stack
// when another card opens. The toggle is remembered per browser, per row.

const COMPACT_KEY_PREFIX = "plembfin:dashboard-compact:";
// Every row, and the search results, starts posters only.
const COMPACT_ROW_IDS = { tv: "tvHistoryRow", movie: "movieHistoryRow", upnext: "upNextPanel", search: "searchViewResults" };
const COMPACT_DEFAULTS = { tv: true, movie: true, upnext: true, search: true };
const compactRows = {
  tv: readCompactRow("tv"),
  movie: readCompactRow("movie"),
  upnext: readCompactRow("upnext"),
  search: readCompactRow("search"),
};
// Card keys, or run keys that open every card of an expanded run.
const openCompactCards = new Set();
// Runs expanded by opening their folded stack.
const compactExpandedRuns = new Set();

function compactCardKey(card) {
  const data = card?.dataset || {};
  return String(data.historyId || data.collapsedRunKey || data.partWatchedCardId || data.upNextCardId || "");
}

function isCompactCardOpen(card) {
  const runKey = card.dataset?.runKey;
  return openCompactCards.has(compactCardKey(card)) || Boolean(runKey && openCompactCards.has(runKey));
}

function closeCompactCards() {
  openCompactCards.clear();
  const runs = [...compactExpandedRuns];
  compactExpandedRuns.clear();
  for (const key of runs) expandedRunKeys.delete(key);
  if (runs.length) rerenderRuns();
}

let holdToken = 0;

// Keeps the clicked poster where it is on screen while other cards fold and it
// opens: on every frame of the width transition the row is scrolled by however
// far the poster's left edge moved. Layout offsets, not bounding boxes, so the
// entrance motion of new cards does not count as movement.
function holdInPlace(row, findAnchor, left) {
  const token = ++holdToken;
  const until = performance.now() + 340;
  const step = () => {
    if (token !== holdToken) return;
    const anchor = findAnchor();
    if (anchor?.isConnected) {
      const delta = anchor.offsetLeft - row.scrollLeft - left;
      if (Math.abs(delta) >= 0.5) row.scrollLeft += delta;
    }
    if (performance.now() < until) requestAnimationFrame(step);
  };
  step();
}

function openCompactCard(card) {
  const runKey = card.dataset.collapsedRunKey;
  const key = compactCardKey(card);
  const row = card.parentElement;
  const left = card.offsetLeft - row.scrollLeft;
  // An expanded run's first card takes the place of the stack it came from.
  const findAnchor = () => runKey
    ? [...row.querySelectorAll("[data-run-key]")].find((item) => item.dataset.runKey === runKey)
    : compactRowCards().find((item) => compactCardKey(item) === key);
  closeCompactCards();
  if (runKey) {
    openCompactCards.add(runKey);
    compactExpandedRuns.add(runKey);
    setDashboardRunExpanded(runKey, true);
  } else {
    openCompactCards.add(key);
  }
  syncCompactOpenCards();
  if (typeof window !== "undefined" && window.innerWidth <= 760 && row && row.scrollWidth > row.clientWidth) {
    // Cancel any prior hold loop so it never fights the mobile scroll-into-view.
    holdToken += 1;
    const target = findAnchor() || card;
    const pad = 8;
    const desiredLeft = Math.max(0, Math.min(
      row.scrollWidth - row.clientWidth,
      target.offsetLeft - Math.max(pad, Math.floor((row.clientWidth - target.offsetWidth) / 2)),
    ));
    row.scrollTo({ left: desiredLeft, behavior: "smooth" });
  } else {
    holdInPlace(row, findAnchor, left);
  }
}

// Folds every open compact card, e.g. when a search collection's films are hidden.
export function closeDashboardCompactCards() {
  closeCompactCards();
  syncCompactOpenCards();
}

function compactRowCards() {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
  const rows = Object.keys(COMPACT_ROW_IDS).filter(isDashboardRowCompact).map((kind) => `#${COMPACT_ROW_IDS[kind]} .dashboard-history-page-card`);
  return rows.length ? [...document.querySelectorAll(rows.join(", "))] : [];
}

// Re-applies the open state to cards a row re-render replaced.
function syncCompactOpenCards() {
  for (const card of compactRowCards()) {
    const open = isCompactCardOpen(card);
    if (card.classList.contains("dashboard-card-open") !== open) card.classList.toggle("dashboard-card-open", open);
  }
}

function readCompactRow(kind) {
  try {
    const stored = localStorage.getItem(COMPACT_KEY_PREFIX + kind);
    return stored === null ? COMPACT_DEFAULTS[kind] : stored === "1";
  } catch {
    return COMPACT_DEFAULTS[kind];
  }
}

export function isDashboardRowCompact(kind) {
  return Boolean(compactRows[kind]);
}

export function setDashboardRowCompact(kind, compact) {
  if (!(kind in compactRows)) return;
  compactRows[kind] = Boolean(compact);
  closeCompactCards();
  // An explicit "0" is stored, so choosing full cards survives a reload.
  try {
    localStorage.setItem(COMPACT_KEY_PREFIX + kind, compact ? "1" : "0");
  } catch { /* storage unavailable: the choice lasts for this page only */ }
  syncCompactControls();
  // Runs collapse only while the TV row is posters-only.
  if (kind === "tv") rerenderRuns();
  syncCompactOpenCards();
}

// Re-applies the compact state to the toggles and the rows they fold. Called
// again after a view re-renders its results, which keep the row element.
export function syncDashboardCompactControls() {
  syncCompactControls();
  syncCompactOpenCards();
}

function syncCompactControls() {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  for (const button of document.querySelectorAll("[data-dashboard-compact]")) {
    const kind = button.dataset.dashboardCompact;
    const compact = isDashboardRowCompact(kind);
    button.setAttribute("aria-pressed", String(compact));
    button.title = compact ? "Show full cards" : "Posters only";
    // Dashboard toggles fold their panel; the search toggle folds its results.
    // The compact CSS needs the class on an ancestor of the cards, so the Up Next
    // toggle marks its whole section rather than the rail the cards sit in.
    const target = kind === "upnext"
      ? document.getElementById("upNextDashboardSection")
      : (button.closest(".dashboard-history-panel, #upNextDashboardSection") || document.getElementById(COMPACT_ROW_IDS[kind]));
    target?.classList.toggle("dashboard-row-compact", compact);
  }
}

// --- Collapsed runs in the TV history row ---------------------------------
// While the TV row is posters-only, consecutive watches of the same show
// collapse into one poster for the newest episode, carrying an episode counter.
// Clicking it expands the run back into one card per episode, in place. With
// full cards on, every episode keeps its own card and nothing collapses.
// One run is open at a time: expanding another folds it back, and so does
// another card opening; otherwise it lasts until a reload.

const expandedRunKeys = new Set();
const runRerenders = new Set();

function rerenderRuns() {
  for (const rerender of runRerenders) rerender();
}

function runShowKey(entry = {}) {
  if (entry.isPartWatched || entry.part_watched || entry.up_next || entry.media_type === "movie") return "";
  const id = entry.show_tmdb_id || entry.show_tvdb_id;
  if (id) return `id:${id}`;
  const title = String(entry.show_title || showName(entry.title) || "").trim().toLowerCase();
  return title ? `title:${title}` : "";
}

// Returns the row as units, newest first. A collapsed run is one unit with a
// `key`; an expanded run gives one unit per entry, each carrying the run's
// key as `runKey`. Runs form under both styles, in posters-only mode only.
export function dashboardTvRowUnits(items = []) {
  if (!isDashboardRowCompact("tv")) return items.map((entry) => ({ entries: [entry] }));
  const runs = [];
  for (const entry of items) {
    const show = runShowKey(entry);
    const last = runs.at(-1);
    if (last && show && last.show === show) last.entries.push(entry);
    else runs.push({ show, entries: [entry] });
  }
  return runs.flatMap((run) => {
    if (run.entries.length < 2) return [{ entries: run.entries }];
    const key = `run:${run.show}:${run.entries.at(-1).id ?? ""}`;
    if (!expandedRunKeys.has(key)) return [{ key, entries: run.entries }];
    return run.entries.map((entry) => ({ entries: [entry], expanded: true, runKey: key }));
  });
}

// Only one run is open at a time: expanding a run folds any other back.
export function setDashboardRunExpanded(key, expanded) {
  if (!key) return;
  if (expanded) {
    expandedRunKeys.clear();
    expandedRunKeys.add(key);
  } else {
    expandedRunKeys.delete(key);
  }
  rerenderRuns();
}

function runTitle(entry) {
  return entry.show_title || showName(entry.title) || "this show";
}

function renderedCard(html) {
  const template = document.createElement("template");
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

// renderCard renders one entry as the usual dashboard history card. A run
// reuses the newest entry's card, swapping its link wrapper for an expand
// control and showing the episode range and count.
export function renderDashboardTvRowUnit(unit, renderCard) {
  const html = renderCard(unit.entries[0]);
  if (!unit.key && !unit.expanded) return html;
  const source = renderedCard(html);
  if (!source) return html;

  if (unit.expanded) {
    source.classList.add("dashboard-run-expanded");
    if (unit.runKey) source.dataset.runKey = unit.runKey;
    return source.outerHTML;
  }

  const newest = unit.entries[0];
  const oldest = unit.entries.at(-1);
  // A long run is sent capped; its newest entry then carries the full length.
  const count = Math.max(unit.entries.length, Number(newest.run_episode_total) || 0);
  const card = document.createElement("article");
  card.className = `${source.className} dashboard-collapsed-run-card`;
  if (source.dataset.art) card.dataset.art = source.dataset.art;
  card.dataset.collapsedRunKey = unit.key;
  card.setAttribute("role", "button");
  card.setAttribute("tabindex", "0");
  card.setAttribute("aria-expanded", "false");
  card.setAttribute("aria-label", count > unit.entries.length
    ? `Show the latest ${unit.entries.length} of ${count} episodes of ${runTitle(newest)}`
    : `Show all ${count} episodes of ${runTitle(newest)}`);
  card.innerHTML = source.innerHTML;

  const range = card.querySelector(".history-card-meta-row .meta-value");
  if (range) range.textContent = `${episodeCode(oldest.season, oldest.episode)} - ${episodeCode(newest.season, newest.episode)}`;
  card.querySelector(".history-card-header")
    ?.insertAdjacentHTML("beforeend", `<span class="dashboard-run-count">${escapeHtml(`${count} episodes`)}</span>`);
  // A counter on the poster, so a folded (posters-only) card still shows it.
  card.querySelector(".history-card-poster-wrapper")
    ?.insertAdjacentHTML("beforeend", `<span class="dashboard-run-badge" aria-hidden="true">${count} eps</span>`);
  return card.outerHTML;
}

// Registers a view that renders runs, re-run when a run expands or collapses
// or the theme style changes.
export function bindDashboardRuns(rerender) {
  runRerenders.add(rerender);
}

const hasDocument = typeof document !== "undefined" && typeof document.addEventListener === "function";

if (hasDocument) {
  syncCompactControls();

  // Other modules ask for every open compact card to fold by dispatching this event.
  document.addEventListener("dashboard-compact-close", () => closeDashboardCompactCards());

  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-dashboard-compact]");
    if (!button) return;
    const kind = button.dataset.dashboardCompact;
    setDashboardRowCompact(kind, !isDashboardRowCompact(kind));
  });

  // Capture phase: a folded card is a link (or holds one), so the first
  // click must open it before the router or the run handler sees it.
  document.addEventListener("click", (event) => {
    // An open collection card closes on a click, so its link never leads to a blank page.
    const openCollection = event.target.closest?.(".dashboard-row-compact .dashboard-history-page-card.dashboard-card-open[data-search-collection-card]");
    if (openCollection && compactRowCards().includes(openCollection) && !event.target.closest("button")) {
      event.preventDefault();
      event.stopPropagation();
      closeDashboardCompactCards();
      openCollection.dispatchEvent(new CustomEvent("card-closed-in-place", { bubbles: true }));
      return;
    }
    const card = event.target.closest?.(".dashboard-row-compact .dashboard-history-page-card:not(.dashboard-card-open)");
    if (!card || !compactRowCards().includes(card) || event.target.closest("button")) return;
    event.preventDefault();
    event.stopPropagation();
    openCompactCard(card);
    // Lets a view react to the card opening (search loads a collection's films).
    card.dispatchEvent(new CustomEvent("card-opened-in-place", { bubbles: true }));
  }, true);

  document.addEventListener("click", (event) => {
    const card = event.target.closest?.("[data-collapsed-run-key]");
    if (!card || event.target.closest("button, a")) return;
    event.preventDefault();
    setDashboardRunExpanded(card.dataset.collapsedRunKey, true);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target.matches?.("[data-collapsed-run-key]") ? event.target : null;
    if (!card) return;
    event.preventDefault();
    setDashboardRunExpanded(card.dataset.collapsedRunKey, true);
  });

  // Arriving on a page, including a menu click on the page already open,
  // shows it fresh: open posters fold and expanded runs stack back up.
  document.addEventListener("plembfin:page-entry", () => {
    holdToken += 1;
    openCompactCards.clear();
    compactExpandedRuns.clear();
    if (expandedRunKeys.size) {
      expandedRunKeys.clear();
      rerenderRuns();
    }
    syncCompactOpenCards();
  });
}

// --- Backdrop artwork behind the cards -------------------------------------
// Card backdrops are loaded by modules/card-art.js on every page; live
// session cards get their key here, from the session they show.

function sessionArtKey(session = {}) {
  const isEpisode = session.mediaType === "episode" || (session.season != null && session.episode != null);
  const ids = session.ids || {};
  const idParts = {
    tmdb: ids.tmdb || session.tmdb_id || session.tmdbId,
    tvdb: ids.tvdb || session.tvdb_id || session.tvdbId,
    imdb: ids.imdb || session.imdb_id || session.imdbId,
  };
  if (!isEpisode) return artKey("movie", { ...idParts, title: session.title });
  const showTitle = session.showTitle || showName(session.title);
  // A playing episode takes its own still; card-art.js falls back to the show's
  // backdrop when the episode has none.
  const season = Number(session.season);
  const episode = Number(session.episode);
  if (session.season != null && session.episode != null && Number.isInteger(season) && Number.isInteger(episode)) {
    return artKey("episode", { ...idParts, title: `${season}x${episode} ${showTitle}` });
  }
  return artKey("tv", { ...idParts, title: showTitle });
}

// A live session and an Up Next card show the same media when their art keys
// share the type and either an id or the name. The two sides can carry
// different ids, so the keys are compared part by part, not as strings. An
// episode's ids are its show's, so the "<season>x<episode>" prefix must match too.
export function sessionMatchesCardArt(session = {}, cardKey = "") {
  const [liveType, ...liveRest] = sessionArtKey(session).split("|");
  const [cardType, ...cardRest] = String(cardKey || "").split("|");
  if (!liveType || liveType !== cardType) return false;
  const liveIds = liveRest.slice(0, 3);
  const cardIds = cardRest.slice(0, 3);
  const liveName = liveRest.slice(3).join("|").trim().toLowerCase();
  const cardName = cardRest.slice(3).join("|").trim().toLowerCase();
  if (liveType === "episode" && liveName.split(" ")[0] !== cardName.split(" ")[0]) return false;
  const conflictingId = liveIds.some((id, index) => id && cardIds[index] && id !== cardIds[index]);
  if (conflictingId) return false;
  const sharedId = liveIds.some((id, index) => id && id === cardIds[index]);
  return sharedId || Boolean(liveName && liveName === cardName);
}

// --- Now Playing -----------------------------------------------------------
// The section heading is hidden. While nothing plays, sync.js
// renders an .idle-state placeholder in #nowPlayingGrid; features built from the first two Up Next cards or loading tiles are added beside it (CSS
// hides the placeholder and those cards in the Up Next rail). sync.js removes every non-session
// child when playback starts, which drops the features and returns the cards
// to the rail; the live session cards take the same look, side by side.

const timelineView = hasDocument ? document.querySelector?.("#timeline-view") : null;
const nowPlayingGrid = hasDocument ? document.querySelector?.("#nowPlayingGrid") : null;
const upNextPanel = hasDocument ? document.querySelector?.("#upNextPanel") : null;
let featuredSourceHtml = "";
let syncFrame = 0;

// Real queue cards copied into the panel carry data-featured-in-panel, which
// styles.css hides in the rail. Loading placeholders remain in both rows as
// independent loading cues. The attribute is outside the observer's filter,
// so marking cards does not schedule another pass.
function markFeaturedSources(sources = []) {
  const featured = new Set(sources);
  upNextPanel?.querySelectorAll("[data-featured-in-panel]").forEach((card) => {
    if (!featured.has(card)) card.removeAttribute("data-featured-in-panel");
  });
  for (const card of featured) {
    if (!card.hasAttribute("data-featured-in-panel")) card.setAttribute("data-featured-in-panel", "");
  }
}

function removeIdleFeature(playing = []) {
  nowPlayingGrid?.querySelectorAll(".modern-idle-feature").forEach((feature) => feature.remove());
  featuredSourceHtml = "";
  markFeaturedSources(playing);
}

// The feature is a copy of the Up Next card itself, in a card-row wrapper so
// the normal card styles apply; only its width and backdrop differ. Its
// buttons carry the card's own data attributes, so the document-level Up Next
// and poster-menu handlers act on it as they would in the rail.
function buildIdleFeature(source) {
  const feature = document.createElement("div");
  feature.className = "dashboard-history-card-row modern-idle-feature";
  feature.append(source.cloneNode(true));
  return feature;
}

// The Now Playing heading names what the panel holds: "Up Next" while it
// features Up Next cards (CSS then hides the rail's own empty heading).
function syncNowPlayingHeading() {
  const heading = nowPlayingGrid?.closest(".live-panel")?.querySelector(".section-heading h2");
  const idleFeatured = Boolean(nowPlayingGrid?.querySelector(".modern-idle-feature") && !nowPlayingGrid.querySelector("[data-now-playing-card-id]"));
  const text = idleFeatured ? "Up Next" : "Now Playing";
  if (heading && heading.textContent !== text) heading.textContent = text;
}

function syncIdleFeature() {
  syncIdleFeatureCard();
  syncNowPlayingHeading();
}

function syncIdleFeatureCard() {
  if (!nowPlayingGrid) return;
  const options = nowPlayingOptions();
  const liveCount = nowPlayingGrid.querySelectorAll(":scope > [data-now-playing-card-id]").length;
  // Live sessions come first; the slots they leave take the rail's part
  // watched (resume) cards, then its Up Next cards, each only when allowed.
  // The same cards are hidden from the rail. A card for media that is playing
  // live is already shown by its session card, so it is hidden and never copied.
  const slots = Math.max(0, options.itemCount - liveCount);
  const sessions = liveCount ? state.activeSessions || [] : [];
  // On phones, no loading tiles where nothing was featured on the last visit:
  // the panel would grow for them and shrink again.
  const expectNoFeature = pendingSections.has("now") && window.innerWidth <= 760
    && document.documentElement.hasAttribute("data-dash-unfeatured");
  const loadingCards = state.upNextLoading && !state.upNextItems.length && !expectNoFeature
    ? [...(upNextPanel?.querySelectorAll(":scope > .up-next-loading-tiles > .up-next-skeleton") || [])]
    : [];
  const allRailCards = [...(upNextPanel?.querySelectorAll(":scope > [data-up-next-card-id]") || [])];
  const playingSet = new Set();
  for (const session of sessions) {
    const matched = allRailCards.filter((card) => sessionMatchesCardArt(session, card.getAttribute("data-art")));
    const ids = session?.ids || {};
    const hasIds = Boolean(ids.tmdb || ids.tvdb || ids.imdb || session?.tmdb_id || session?.tmdbId || session?.tvdb_id || session?.tvdbId || session?.imdb_id || session?.imdbId);
    if (matched.length === 1 || (hasIds && matched.length > 0)) {
      for (const card of matched) playingSet.add(card);
    }
  }
  const playing = allRailCards.filter((card) => playingSet.has(card));
  const railCards = allRailCards.filter((card) => !playingSet.has(card));
  const isResume = (card) => card.getAttribute("data-up-next-queue-kind") === "resume";
  const sources = loadingCards.length
    ? loadingCards.slice(0, slots)
    : [
      ...(options.allowPartWatched ? railCards.filter(isResume) : []),
      ...(options.allowUpNext ? railCards.filter((card) => !isResume(card)) : []),
    ].slice(0, slots);
  if (!sources.length) {
    removeIdleFeature(playing);
    return;
  }
  markFeaturedSources([...sources, ...playing]);
  // Compare without the marker so marking a card does not rebuild the copies.
  const sourceHtml = sources.map((source) => source.outerHTML.replace(/ data-featured-in-panel=""/, "")).join("");
  if (nowPlayingGrid.querySelector(".modern-idle-feature") && featuredSourceHtml === sourceHtml) return;
  nowPlayingGrid.querySelectorAll(".modern-idle-feature").forEach((feature) => feature.remove());
  featuredSourceHtml = sourceHtml;
  nowPlayingGrid.append(...sources.map(buildIdleFeature));
  nowPlayingGrid.querySelectorAll(".modern-idle-feature [data-featured-in-panel]").forEach((copy) => copy.removeAttribute("data-featured-in-panel"));
}

// Live cards are rendered by sync.js in state.activeSessions order.
function tagLiveCards() {
  if (!nowPlayingGrid) return;
  const cards = nowPlayingGrid.querySelectorAll(":scope > [data-now-playing-card-id]");
  cards.forEach((card, index) => {
    const key = sessionArtKey(state.activeSessions?.[index]);
    if (key && card.getAttribute("data-art") !== key) card.setAttribute("data-art", key);
  });
}

// The main area takes the backdrop of the top item: the feature while idle,
// otherwise the first live session. None while Background Art is off.
function syncPageArt() {
  const pageShell = timelineView?.closest(".page-shell");
  if (!pageShell) return;
  const key = isArtEnabled("background") ? nowPlayingGrid?.querySelector("[data-art]")?.getAttribute("data-art") || "" : "";
  if (key) {
    // The featured backdrop spans the page, even when its source card is below view.
    requestArtKey(key);
    if (pageShell.getAttribute("data-page-art") !== key) pageShell.setAttribute("data-page-art", key);
  } else if (pageShell.hasAttribute("data-page-art")) {
    pageShell.removeAttribute("data-page-art");
  }
}

// --- Reserved heights on phones --------------------------------------------
// Up to 760px each section is as tall as its content, so styles.css holds the
// space of the sections listed in data-dash-pending until their content is in.
// The settled heights are remembered for theme-boot.js to apply on the next load.

const HEIGHTS_KEY = "plekt:dashboard-heights";
const pendingSections = new Set(timelineView?.dataset?.dashPending?.split(" ").filter(Boolean));
let heightsTimer = 0;

function sectionSettled(name) {
  const upNextSettled = Boolean(upNextPanel?.childElementCount)
    && Boolean(state.upNextItems.length || state.upNextLoadedAt || state.upNextError);
  if (name === "upnext") return upNextSettled;
  if (name === "now") return upNextSettled || Boolean(nowPlayingGrid?.querySelector("[data-now-playing-card-id]"));
  return Boolean(document.getElementById(COMPACT_ROW_IDS[name])?.childElementCount)
    && Boolean(state.history.length || state.historyFetchedAt || state.historyLoadError);
}

function syncPendingSections() {
  if (!pendingSections.size) return;
  for (const name of [...pendingSections]) {
    if (sectionSettled(name)) pendingSections.delete(name);
  }
  const value = [...pendingSections].join(" ");
  if (timelineView.dataset.dashPending !== value) timelineView.dataset.dashPending = value;
  if (!pendingSections.size) scheduleHeightsSave();
}

function scheduleHeightsSave() {
  if (pendingSections.size || window.innerWidth > 760) return;
  clearTimeout(heightsTimer);
  heightsTimer = setTimeout(saveSectionHeights, 500);
}

function saveSectionHeights() {
  if (pendingSections.size || window.innerWidth > 760 || !timelineView.offsetHeight) return;
  const height = (element) => Math.round((element?.getBoundingClientRect().height || 0) * 10) / 10;
  try {
    localStorage.setItem(HEIGHTS_KEY, JSON.stringify({
      width: window.innerWidth,
      now: height(nowPlayingGrid?.closest(".live-panel")),
      upnext: height(document.getElementById("upNextDashboardSection")),
      tv: height(document.getElementById("dashboardTvHistoryPanel")),
      movie: height(document.getElementById("dashboardMovieHistoryPanel")),
      featured: Boolean(nowPlayingGrid?.querySelector(".modern-idle-feature") && !nowPlayingGrid.querySelector("[data-now-playing-card-id]")),
    }));
  } catch { /* storage unavailable: the default heights apply */ }
}

function syncModernDashboard() {
  syncFrame = 0;
  syncIdleFeature();
  syncPendingSections();
  syncCompactOpenCards();
  if (timelineView) {
    tagLiveCards();
  }
  syncPageArt();
}

function scheduleModernSync() {
  if (!syncFrame) syncFrame = requestAnimationFrame(syncModernDashboard);
}

if (timelineView) {
  // Every change is coalesced into one pass per frame, and that pass only
  // writes when something differs, so its own writes settle immediately.
  new MutationObserver(scheduleModernSync).observe(timelineView, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  if (typeof ResizeObserver === "function") {
    const heights = new ResizeObserver(scheduleHeightsSave);
    for (const section of timelineView.querySelectorAll(":scope > section")) heights.observe(section);
  }
  scheduleModernSync();
}

if (hasDocument) {
  document.addEventListener("plembfin:config-changed", scheduleModernSync);
  document.addEventListener(ART_TOGGLE_EVENT, scheduleModernSync);
}
