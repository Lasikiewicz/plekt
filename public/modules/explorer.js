import { initExplorerSearch } from "./explorer-search.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { renderDroppedView } from "./dropped-title-views.js?v=2.8.0.0.13";
import { storageGet, storageSet, escapeHtml, escapeAttribute, showTitleFrom, showName, tvShowBaseHrefFromEpisode, movieHref, movieTmdbHref, tvShowTmdbHref, tvShowTvdbHref, entrySourceValue, platformBadge, sourceClass, sourceBadgeHtml, formatDate, episodeCode, appendRestInChunks } from "./utils.js?v=2.8.0.0.13";
import { state, elements, explorerCardModeKey, EXPLORER_SORT_KEY_MOVIES, EXPLORER_SORT_KEY_SHOWS, EXPLORER_VIEW_KEY_MOVIES, EXPLORER_VIEW_KEY_SHOWS, HIDE_WATCHED_KEY_SHOWS, HIDE_ENDED_KEY_SHOWS, HISTORY_VIEW_KEY, HISTORY_FILTER_KEY, HISTORY_VIEW_MODES, HISTORY_FILTERS } from "./state.js?v=2.8.0.0.13";
import { posterMarkup, posterOverflowMenu, hydratePosters, tmdbPoster } from "./images.js?v=2.8.0.0.13";
import { renderSyncStatusDot } from "./sync.js?v=2.8.0.0.13";
import { dedupeMediaRecords } from "./media-records.js?v=2.8.0.0.13";
import { isStaleExplorerPage } from "./explorer-page-cache.js?v=2.8.0.0.13";
import { renderDashboardHistoryPageCard } from "./dashboard.js?v=2.8.0.0.13";
import { cardArtAttribute } from "./card-art.js?v=2.8.0.0.13";
import { historyPosterOverlay } from "./history-poster-overlay.js?v=2.8.0.0.13";
import { renderHistoryDayGroups } from "./history-day-view.js?v=2.8.0.0.13";
import { loadHistoryPage, resetHistoryPage, syncHistoryPageScope } from "./history-page.js?v=2.8.0.0.13";
import { nextAiringCell, nextAiringDateValue, mergeShowAiringMetadata, formatListDate } from "./stats.js?v=2.8.0.0.13";
import { firstAlphaLetter, currentExplorerView, currentExplorerSort, resolvedTmdbCache, regularTmdbSeasonCount, rewatchBadge, renderShowRecord } from "./explorer-shows.js?v=2.8.0.0.13";
import { initExplorerHoverPrefetch } from "./explorer-hover-prefetch.js?v=2.8.0.0.13";

export { triggerSearchPage, loadMoreSearchPeople, loadSearchCollection, renderSearchPage } from "./explorer-search.js?v=2.8.0.0.13";
export { currentExplorerView, currentExplorerSort, resolvedTmdbCache, mergeShowDetail, cachedShowDetail, rememberShowDetail, cachedShowDetailMiss, rememberShowDetailMiss, loadShowDetail, matchesExplorerSearch, sortExplorerItems, representativeEpisode, seasonsFromShowRecord, tmdbLookupIdsFromShow, renderShowRecord, renderShowFolder, renderSeasonFolder } from "./explorer-shows.js?v=2.8.0.0.13";

export { invalidateHistoryPageSnapshots } from "./history-page.js?v=2.8.0.0.13";
// ---------------------------------------------------------------------------
// Callbacks shared by library navigation and search
// ---------------------------------------------------------------------------
let _cb = {};
let historyViewLoadScrollElement = null;
let historyViewLoadScrollHandler = null;

function clearHistoryViewLoadWatchers() {
  state.historyViewLoadObserver?.disconnect();
  state.historyViewLoadObserver = undefined;
  if (historyViewLoadScrollElement && historyViewLoadScrollHandler) {
    historyViewLoadScrollElement.removeEventListener("scroll", historyViewLoadScrollHandler);
  }
  historyViewLoadScrollElement = null;
  historyViewLoadScrollHandler = null;
}
export function initExplorer(callbacks) {
  _cb = callbacks;
  initExplorerSearch(callbacks);
  initExplorerPosterScrollHydration();
  initExplorerEvents();
  initExplorerHoverPrefetch({
    panels: [elements.explorerPanel, elements.historyPanel],
    fetchTmdbDetails,
  });
}

let explorerEventsInitialized = false;

function initExplorerEvents() {
  if (explorerEventsInitialized) return;
  explorerEventsInitialized = true;

  window.matchMedia("(max-width: 760px)").addEventListener("change", () => {
    if (state.activeView === "explorer" && !state.mediaDetailInline) renderExplorer();
  });

  elements.explorerButtons.forEach((button) => {
    button.addEventListener("click", () => {
      state.explorerMode = button.dataset.explorerMode;
      renderExplorer();
      _cb.selectView?.("explorer");
    });
  });

  elements.explorerSort?.addEventListener("change", () => {
    setCurrentExplorerSort(elements.explorerSort.value || "title_asc");
    renderExplorer();
  });
  elements.explorerHideWatched?.addEventListener("change", () => {
    state.hideWatchedShows = elements.explorerHideWatched.checked;
    storageSet(HIDE_WATCHED_KEY_SHOWS, String(state.hideWatchedShows));
    renderExplorer();
  });
  elements.explorerHideEnded?.addEventListener("change", () => {
    state.hideEndedShows = elements.explorerHideEnded.checked;
    storageSet(HIDE_ENDED_KEY_SHOWS, String(state.hideEndedShows));
    renderExplorer();
  });
  elements.explorerSearchInput?.addEventListener("input", () => {
    window.clearTimeout(state.explorerSearchTimer);
    state.explorerSearchTimer = window.setTimeout(() => {
      state.explorerSearch = elements.explorerSearchInput.value.trim();
      renderExplorer();
    }, 220);
  });
  elements.explorerPanel?.addEventListener("click", (event) => {
    const nextAirShowLink = event.target.closest(".next-air-card-view > a.explorer-list-show-card[data-show-href]");
    if (nextAirShowLink && elements.explorerPanel.contains(nextAirShowLink)) {
      // Next Airing cards are rendered on the Explorer route, where the
      // media-detail click delegate is not loaded. Keep the card a real link
      // for keyboard and modified-click behavior, and route plain clicks via
      // the SPA navigator.
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        _cb.navigateTo?.(nextAirShowLink.dataset.showHref || nextAirShowLink.href);
      }
      return;
    }
    const header = event.target.closest("[data-sort-key]");
    if (!header) return;
    applyListHeaderSort(header.dataset.sortKey);
  });
  elements.alphaFilterNav?.addEventListener("click", handleAlphaFilterClick);

  elements.historySearchInput?.addEventListener("input", () => {
    window.clearTimeout(state.historyViewSearchTimer);
    state.historyViewSearchTimer = window.setTimeout(() => {
      state.historyViewSearch = elements.historySearchInput.value.trim();
      renderHistoryView();
    }, 220);
  });
  const unlockHistorySearch = () => elements.historySearchInput?.removeAttribute("readonly");
  elements.historySearchInput?.addEventListener("pointerdown", unlockHistorySearch);
  elements.historySearchInput?.addEventListener("focus", unlockHistorySearch);

  for (const button of elements.historyFilterButtons || []) {
    button.addEventListener("click", () => {
      const filter = button.dataset.historyFilter || "all";
      if (!HISTORY_FILTERS.includes(filter) || filter === state.historyViewFilter) return;
      state.historyViewFilter = filter;
      storageSet(HISTORY_FILTER_KEY, filter);
      resetHistoryView([state.historyViewSearch, state.historyViewFilter].join("|"));
      renderHistoryView();
    });
  }

  for (const button of elements.historyViewButtons || []) {
    button.addEventListener("click", () => {
      const view = button.dataset.historyView || "grid";
      if (!HISTORY_VIEW_MODES.includes(view) || view === state.historyViewMode) return;
      state.historyViewMode = view;
      storageSet(HISTORY_VIEW_KEY, view);
      renderHistoryView();
    });
  }

  for (const button of elements.explorerViewButtons || []) {
    button.addEventListener("click", () => {
      const view = button.dataset.explorerView;
      if (!view || view === currentExplorerView()) return;
      if (state.explorerMode === "shows") {
        state.explorerViewShows = view;
        storageSet(EXPLORER_VIEW_KEY_SHOWS, view);
        state.showsRaw = [];
        state.showsOffset = 0;
        state.showsHasMore = true;
        state.showsLoading = false;
      } else {
        state.explorerViewMovies = view;
        storageSet(EXPLORER_VIEW_KEY_MOVIES, view);
        state.moviesRaw = [];
        state.moviesOffset = 0;
        state.moviesHasMore = true;
        state.moviesLoading = false;
      }
      renderExplorer();
    });
  }
}

// hydratePosters() and observeExplorerTmdbPrefetch() both only look at the
// state of the DOM at render/pagination time, so a poster whose card was
// off-screen at that moment relies entirely on the TMDB-prefetch
// IntersectionObserver noticing it cross into view later. On a large,
// already-fully-rendered page that observer can miss cards during a fast or
// large scroll jump, leaving their poster stuck on the fallback placeholder
// indefinitely with no retry. A cheap debounced re-hydration pass on every
// scroll is a robust catch-all: hydratePosters() already skips anything not
// currently near the viewport and anything already resolved, so calling it
// repeatedly costs nothing beyond the DOM query when there's nothing to do.
let explorerScrollHydrationTimer = null;
function initExplorerPosterScrollHydration() {
  const scrollContainer = document.querySelector(".page-shell");
  if (!scrollContainer) return;
  scrollContainer.addEventListener("scroll", () => {
    if (explorerScrollHydrationTimer) return;
    explorerScrollHydrationTimer = window.setTimeout(() => {
      explorerScrollHydrationTimer = null;
      if (elements.explorerPanel?.isConnected) hydratePosters(elements.explorerPanel);
      if (elements.historyPanel?.isConnected) hydratePosters(elements.historyPanel);
    }, 150);
  }, { passive: true });
}
// ---------------------------------------------------------------------------
// Local auth helper
// ---------------------------------------------------------------------------
function authHeaders() {
  return buildAuthHeaders(state.token);
}
// ---------------------------------------------------------------------------
// Convenience wrappers that delegate to injected callbacks
// (keeps call-sites in this module identical to the original)
// ---------------------------------------------------------------------------
function setMessage(text, tone = "muted") {
  _cb.setMessage?.(text, tone);
}
function syncPageTopbar() {
  _cb.syncPageTopbar?.();
}
function cachedExplorerPage(key) {
  return _cb.cachedExplorerPage?.(key) ?? null;
}
function rememberExplorerPage(key, body) {
  _cb.rememberExplorerPage?.(key, body);
}
function fetchTmdbDetails(mediaType, tmdbId, title, ids, options) {
  return _cb.fetchTmdbDetails?.(mediaType, tmdbId, title, ids, options) ?? Promise.resolve(null);
}
function resolveEpisodeTitleFromTmdb(entry, el) {
  return _cb.resolveEpisodeTitleFromTmdb?.(entry, el);
}
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const EXPLORER_PAGE_SIZE = 240;
const HISTORY_FIRST_PAINT_COUNT = 48; // more than a large screen shows at once
export const FILMOGRAPHY_PAGE_SIZE = 40;
// ---------------------------------------------------------------------------
// Module-level mutable state
// ---------------------------------------------------------------------------
let _explorerPrefetchObserver = null;
let _filmographyObserver = null;
let movieExplorerRenderKey = "";
let movieExplorerRenderedCount = 0;
let showExplorerRenderKey = "";
let showExplorerRenderedRecords = [];
export function getFilmographyObserver() { return _filmographyObserver; }
export function setFilmographyObserver(v) { _filmographyObserver = v; }
// ---------------------------------------------------------------------------
// syncExplorerControlsState / syncInlineMediaDetailHeading
// ---------------------------------------------------------------------------
export function syncExplorerControlsState() {
  const backBtn = document.querySelector("#explorerBackButton");
  const controls = elements.explorerTopbarControls || document.querySelector("#explorerTopbarControls");
  const heading = document.querySelector('[data-view-panel="explorer"] .explorer-heading-sticky');
  if (state.mediaDetailInline) {
    backBtn?.classList.remove("hidden");
    controls?.classList.add("hidden");
    heading?.classList.add("is-media-detail");
    syncInlineMediaDetailHeading(state.explorerMode);
  } else {
    backBtn?.classList.add("hidden");
    controls?.classList.remove("hidden");
    heading?.classList.remove("is-media-detail");
  }
}
export function syncInlineMediaDetailHeading(mode = state.explorerMode || "movies") {
  if (!state.mediaDetailInline) return;
  const normalized = mode === "shows" ? "shows" : "movies";
  if (elements.explorerTitle) {
    elements.explorerTitle.textContent = normalized === "shows" ? "TV Shows" : "Movies";
  }
  if (elements.explorerSubtitle) {
    elements.explorerSubtitle.textContent = "";
  }
  syncPageTopbar();
}
// ---------------------------------------------------------------------------
// Explorer top-level render
// ---------------------------------------------------------------------------
// The posters-only toggle is remembered per library (Movies, TV Shows).
function syncExplorerCardMode() {
  const nextAirListLocked = state.explorerMode === "shows" && state.explorerSortShows === "next_air_asc";
  const compact = storageGet(explorerCardModeKey(state.explorerMode)) !== "0" && !nextAirListLocked;
  document.querySelector('#explorer-view-root, [data-view-panel="explorer"]')?.classList.toggle("page-card-mode-compact", compact);
  document.querySelectorAll('[data-card-mode-toggle="explorer"]').forEach((button) => {
    const label = compact ? "Show full cards" : "Show poster view";
    button.setAttribute("aria-pressed", String(compact));
    button.setAttribute("aria-label", label);
    button.title = label;
    const labelNode = button.querySelector(".page-card-mode-label");
    if (labelNode) labelNode.textContent = label;
    button.classList.toggle("hidden", nextAirListLocked);
  });
  document.querySelectorAll('[data-card-mode-select="explorer"]').forEach((input) => {
    input.checked = input.dataset.cardMode === (compact ? "posters" : "full");
  });
  document.querySelectorAll(".mobile-card-mode-options").forEach((group) => {
    group.classList.toggle("hidden", nextAirListLocked);
  });
}

export function renderExplorer() {
  syncExplorerControlsState(); renderDroppedView("library");
  if (state.mediaDetailInline) return;
  for (const button of elements.explorerButtons) {
    button.classList.toggle("active", button.dataset.explorerMode === state.explorerMode);
  }
  syncExplorerCardMode();
  const activeView = currentExplorerView();
  const lockNextAirList = state.explorerMode === "shows" && state.explorerSortShows === "next_air_asc";
  for (const button of elements.explorerViewButtons || []) {
    const isActive = button.dataset.explorerView === activeView;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  }
  const viewToggle = elements.explorerViewButtons?.[0]?.closest(".explorer-view-toggle");
  viewToggle?.classList.toggle("hidden", lockNextAirList);
  if (elements.explorerSort) {
    const sort = currentExplorerSort();
    elements.explorerSort.value = sort;
    // Only show "Next Airing" option for shows
    for (const opt of elements.explorerSort.options) {
      if (opt.value === "next_air_asc") opt.hidden = state.explorerMode !== "shows";
    }
  }
  const isShows = state.explorerMode === "shows";
  if (elements.explorerHideWatchedLabel) {
    elements.explorerHideWatchedLabel.style.display = isShows ? "" : "none";
  }
  if (elements.explorerHideEndedLabel) {
    elements.explorerHideEndedLabel.style.display = isShows ? "" : "none";
  }
  if (elements.explorerHideWatched) {
    elements.explorerHideWatched.checked = state.hideWatchedShows;
  }
  if (elements.explorerHideEnded) {
    elements.explorerHideEnded.checked = state.hideEndedShows;
  }
  if (elements.explorerTitle) {
    const mode = state.mediaDetailInline && state.activeShowModalKey ? "shows" : state.explorerMode;
    elements.explorerTitle.textContent = mode === "shows" ? "TV Shows" : "Movies";
  }
  if (elements.explorerSubtitle) {
    elements.explorerSubtitle.textContent = state.mediaDetailInline ? "" : (state.savedConfig?.plex?.username || "Watched history library");
  }
  syncPageTopbar();
  const search = elements.explorerSearchInput ? elements.explorerSearchInput.value.trim() : state.explorerSearch;
  state.explorerSearch = search;
  if (state.mediaDetailInline) {
    return;
  }
  if (state.explorerMode === "movies") {
    renderMovieExplorer();
    return;
  }
  renderShowExplorer();
}
export function explorerQueryKey(mode) {
  if (mode === "shows") {
    return [mode, currentExplorerSort(), state.explorerSearch, shouldHideWatchedShows(), state.hideEndedShows].join("|");
  }
  return [mode, currentExplorerSort(), state.explorerSearch].join("|");
}
export function shouldHideWatchedShows(search = state.explorerSearch, hideWatched = state.hideWatchedShows) {
  return Boolean(hideWatched && !String(search || "").trim());
}
// ---------------------------------------------------------------------------
// Alpha filter
// ---------------------------------------------------------------------------
const ALPHA_LETTERS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];
export function isAlphabeticalExplorerSort(sortMode = currentExplorerSort()) {
  return sortMode === "title_asc" || sortMode === "title_desc";
}
export function updateAlphaFilter() {
  const nav = elements.alphaFilterNav;
  if (!nav) return;
  if (state.mediaDetailInline || state.activeView !== "explorer" || !isAlphabeticalExplorerSort() || elements.explorerPanel?.hidden) {
    nav.classList.add("hidden");
    return;
  }
  const items = state.explorerMode === "movies" ? state.moviesRaw : state.showsRaw;
  const hasItems = items.length > 0;
  nav.classList.toggle("hidden", !hasItems);
  if (!hasItems) return;
  const hasMore = state.explorerMode === "movies" ? state.moviesHasMore : state.showsHasMore;
  const loaded = new Set(items.map((it) => firstAlphaLetter(it.title)));
  nav.innerHTML = ALPHA_LETTERS.map((letter) => {
    const definitivelyEmpty = !hasMore && !loaded.has(letter);
    return `<button class="${definitivelyEmpty ? "alpha-empty" : ""}" data-alpha="${letter}" title="${letter === "#" ? "Numbers / symbols" : letter}" ${definitivelyEmpty ? "disabled" : ""}>${letter}</button>`;
  }).join("");
}
let alphaScrolling = false;
export async function handleAlphaFilterClick(e) {
  const btn = e.target.closest("[data-alpha]");
  if (!btn || btn.disabled || alphaScrolling) return;
  const letter = btn.dataset.alpha;
  const panel = elements.explorerPanel;
  const nav = elements.alphaFilterNav;
  if (!panel || !nav) return;
  for (const b of nav.querySelectorAll("[data-alpha]")) b.classList.remove("alpha-current");
  btn.classList.add("alpha-current");
  function scrollToTarget(el) {
    const pageShell = document.querySelector(".page-shell");
    if (!pageShell) return;
    const headingEl = elements.pageTopbar || document.querySelector(".page-topbar");
    const relativeTop = el.getBoundingClientRect().top - pageShell.getBoundingClientRect().top;
    const isSticky = headingEl ? window.getComputedStyle(headingEl).position === "sticky" : false;
    const headingHeight = (headingEl && isSticky) ? headingEl.offsetHeight : 0;
    const targetScrollTop = pageShell.scrollTop + relativeTop - headingHeight - 8;
    pageShell.scrollTo({ top: targetScrollTop, behavior: "smooth" });
  }
  let target = panel.querySelector(`[data-alpha-letter="${letter}"]`);
  if (target) {
    scrollToTarget(target);
    return;
  }
  alphaScrolling = true;
  try {
    const mode = state.explorerMode;
    const loadFn = mode === "movies" ? loadExplorerMovies : loadExplorerShows;
    const hasMore = () => (mode === "movies" ? state.moviesHasMore : state.showsHasMore);
    while (hasMore() && !panel.querySelector(`[data-alpha-letter="${letter}"]`)) {
      await loadFn();
    }
    target = panel.querySelector(`[data-alpha-letter="${letter}"]`);
    if (target) {
      scrollToTarget(target);
    } else {
      btn.classList.remove("alpha-current");
      btn.classList.add("alpha-empty");
      btn.disabled = true;
    }
  } finally {
    alphaScrolling = false;
  }
}
// ---------------------------------------------------------------------------
// Reset helpers
// ---------------------------------------------------------------------------
export function resetMovieExplorer(key = explorerQueryKey("movies")) {
  state.moviesRequestVersion += 1;
  state.moviesRaw = [];
  state.moviesOffset = 0;
  state.moviesHasMore = true;
  state.moviesLoading = false;
  state.moviesQueryKey = key;
  state.explorerScrollArmed = false;
  movieExplorerRenderKey = "";
  movieExplorerRenderedCount = 0;
}
export function resetShowExplorer(key = explorerQueryKey("shows")) {
  state.showsRequestVersion += 1;
  state.showsRaw = [];
  state.showsOffset = 0;
  state.showsHasMore = true;
  state.showsLoading = false;
  state.showsQueryKey = key;
  state.explorerScrollArmed = false;
  showExplorerRenderKey = "";
  showExplorerRenderedRecords = [];
}

function isCurrentExplorerRoute(mode) {
  return state.activeView === "explorer"
    && state.explorerMode === mode
    && !state.mediaDetailInline;
}
// ---------------------------------------------------------------------------
// Scroll sentinel
// ---------------------------------------------------------------------------
export function renderExplorerSentinel(mode, hasMore, loading) {
  if (!hasMore && !loading) return "";
  return `
    <div class="explorer-scroll-sentinel" data-explorer-sentinel="${mode}" aria-live="polite" role="status">
      <span>${loading ? '<span class="explorer-loading-indicator"><span class="empty-log-spinner empty-log-spinner--inline" aria-hidden="true"></span>Loading more…</span>' : ""}</span>
    </div>
  `;
}
export function observeExplorerSentinel(mode) {
  state.explorerLoadObserver?.disconnect();
  state.explorerLoadObserver = undefined;
  const sentinel = elements.explorerPanel?.querySelector(`[data-explorer-sentinel="${mode}"]`);
  if (!sentinel || !("IntersectionObserver" in window)) return;
  state.explorerLoadObserver = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      if (!state.explorerScrollArmed) return;
      if (mode === "movies") loadExplorerMovies().catch((error) => setMessage(error.message, "error"));
      if (mode === "shows") loadExplorerShows().catch((error) => setMessage(error.message, "error"));
    },
    { rootMargin: "0px 0px 2400px 0px" },
  );
  state.explorerLoadObserver.observe(sentinel);
}
// ---------------------------------------------------------------------------
// TMDB prefetch observer
// ---------------------------------------------------------------------------
export function observeExplorerTmdbPrefetch(container) {
  _explorerPrefetchObserver?.disconnect();
  if (!("IntersectionObserver" in window)) return;
  _explorerPrefetchObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        if (container === elements.explorerPanel) {
          const poster = el.querySelector("img.poster-img");
          if (poster) {
            poster.fetchPriority = "high";
            poster.loading = "eager";
          }
        }
        const mediaType = el.dataset.prefetchType;
        const tmdbId = el.dataset.prefetchTmdb;
        const title = el.dataset.prefetchTitle;
        // Every view needs the metadata: list (dates, runtime, eps), overview and
        // the default cards view (the summary), so each card makes one light,
        // cached request. The cards view's summary reuses [data-overview-text].
        const needsMeta = ["list", "overview", "posters"].includes(currentExplorerView());
        const needsPoster = !!el.querySelector(".poster-fallback[data-poster-id]");
        if (!needsMeta && !needsPoster) {
          _explorerPrefetchObserver?.unobserve(el);
          continue;
        }
        if (mediaType && title) {
          if (state.token) {
            // Grid prefetch is a "light" request: on cold items the server
            // skips next-airing/artwork enrichment (the scheduler completes
            // those later) so scrolling a large library stays cheap.
            fetchTmdbDetails(mediaType, tmdbId || undefined, title, undefined, { light: true }).then((data) => {
              if (!el.isConnected) return;
              if (data?.id && el.dataset.partWatchedMediaKey) {
                const progressEntry = state.partWatchedRaw.find((item) => item.media_key === el.dataset.partWatchedMediaKey);
                if (progressEntry && !progressEntry.tmdb_id) progressEntry.tmdb_id = String(data.id);
              }
              if (data?.poster_path) {
                const posterUrl = tmdbPoster(data.poster_path);
                if (posterUrl) {
                  const fallback = el.querySelector(".poster-fallback[data-poster-id]");
                  if (fallback) {
                    const posterId = fallback.dataset.posterId;
                    state.posterLookupCache.set(posterId, posterUrl);
                    const img = document.createElement("img");
                    img.className = fallback.className.replace(/\bposter-fallback\b/g, "").trim() || fallback.className;
                    img.src = posterUrl;
                    img.alt = title;
                    img.loading = "lazy";
                    img.decoding = "async";
                    img.referrerPolicy = "no-referrer";
                    img.dataset.posterId = posterId;
                    fallback.replaceWith(img);
                  }
                }
              }
              if (currentExplorerView() === "list" && data) {
                const isMovie = mediaType === "movie";
                const releaseEl = el.querySelector("[data-list-release]");
                if (releaseEl && !releaseEl.textContent.trim()) {
                  const raw = isMovie ? data.release_date : data.first_air_date;
                  if (raw) releaseEl.textContent = formatListDate(raw);
                }
                const yearEl = el.querySelector("[data-list-year]");
                if (yearEl && !yearEl.textContent.trim()) {
                  const raw = isMovie ? data.release_date : data.first_air_date;
                  if (raw) yearEl.textContent = raw.slice(0, 4);
                }
                if (isMovie) {
                  const runtimeEl = el.querySelector("[data-list-runtime]");
                  if (runtimeEl && !runtimeEl.textContent.trim() && data.runtime) {
                    runtimeEl.textContent = `${data.runtime} min`;
                  }
                } else {
                  const nextAirEl = el.querySelector("[data-list-next-air]");
                  if (nextAirEl && !nextAirEl.textContent.trim()) {
                    const nextAiring = nextAiringCell(data);
                    if (nextAiring.text) {
                      nextAirEl.textContent = nextAiring.text;
                      nextAirEl.classList.toggle("list-next-air-status", nextAiring.isStatus);
                    }
                  }
                  const epsEl = el.querySelector("[data-list-eps]");
                  if (epsEl && data.number_of_episodes) {
                    const watched = parseInt(epsEl.dataset.watched || "0") || 0;
                    const total = data.number_of_episodes;
                    const pct = Math.round((watched / total) * 100);
                    epsEl.dataset.total = String(total);
                    epsEl.outerHTML = `<div class="list-eps-progress" data-list-eps data-watched="${watched}" data-total="${total}"><div class="list-eps-bar-track"><div class="list-eps-bar-fill" style="width:${pct}%"></div></div><span class="list-eps-label">${watched} / ${total}</span></div>`;
                  }
                  const seasonCountEl = el.querySelector("[data-list-season-count]");
                  const seasonCount = regularTmdbSeasonCount(data);
                  if (seasonCountEl && seasonCount) seasonCountEl.textContent = String(seasonCount);
                }
              }
              const progressPill = el.querySelector(".show-progress-bar-attached");
              if (progressPill && data?.number_of_episodes) {
                const watched = parseInt(progressPill.dataset.watched || "0") || 0;
                const total = data.number_of_episodes;
                progressPill.dataset.total = String(total);
                progressPill.textContent = `${watched}/${total} Watched`;
              }
              if (state.explorerSortShows === "next_air_asc" && mediaType === "tv") {
                scheduleNextAirResort();
              }
              if ((currentExplorerView() === "overview" || currentExplorerView() === "posters") && data) {
                const attrsEl = el.querySelector("[data-overview-attrs]");
                const textEl = el.querySelector("[data-overview-text]");
                if (attrsEl && !attrsEl.textContent.trim()) {
                  const isMovie = mediaType === "movie";
                  const year = isMovie ? data.release_date?.slice(0, 4) : data.first_air_date?.slice(0, 4);
                  const genres = data.genres?.slice(0, 3).map((g) => g.name).join(" · ") || "";
                  const parts = [year, genres].filter(Boolean);
                  attrsEl.textContent = parts.join(" · ");
                }
                if (textEl && !textEl.textContent.trim() && data.overview) {
                  textEl.textContent = data.overview;
                }
              }
            }).catch(() => { });
            _explorerPrefetchObserver?.unobserve(el);
          }
        } else {
          _explorerPrefetchObserver?.unobserve(el);
        }
      }
    },
    { rootMargin: "200px 0px 200px 0px" },
  );
  for (const el of container.querySelectorAll("[data-prefetch-type]")) {
    _explorerPrefetchObserver.observe(el);
  }
}
// ---------------------------------------------------------------------------
// Next-air resort scheduler
// ---------------------------------------------------------------------------
let _nextAirResortTimer = null;
export function scheduleNextAirResort() {
  clearTimeout(_nextAirResortTimer);
  _nextAirResortTimer = setTimeout(() => {
    if (state.explorerSortShows === "next_air_asc" && state.explorerMode === "shows") renderShowExplorer();
  }, 600);
}
// ---------------------------------------------------------------------------
// View / sort helpers
// ---------------------------------------------------------------------------
export function setCurrentExplorerSort(value) {
  if (state.explorerMode === "shows") {
    state.explorerSortShows = value;
    storageSet(EXPLORER_SORT_KEY_SHOWS, value);
  } else {
    state.explorerSortMovies = value;
    storageSet(EXPLORER_SORT_KEY_MOVIES, value);
  }
}
function explorerGridClass(isShows = false) {
  const base = isShows ? "movie-grid explorer-show-grid" : "movie-grid";
  const view = currentExplorerView();
  if (view === "list") return `explorer-list-view ${isShows ? "shows-list" : "movies-list"}${isShows && state.explorerSortShows === "next_air_asc" ? " next-air-card-view" : ""}`;
  if (view === "overview") return "explorer-overview-view";
  return base;
}
function sortArrow(colKey) {
  const s = currentExplorerSort();
  if (s === `${colKey}_asc`) return `<span class="sort-arrow">↑</span>`;
  if (s === `${colKey}_desc`) return `<span class="sort-arrow">↓</span>`;
  return "";
}
export function applyListHeaderSort(key) {
  if (key === "next_air") {
    setCurrentExplorerSort("next_air_asc");
    if (elements.explorerSort) elements.explorerSort.value = currentExplorerSort();
    if (state.explorerMode === "shows") {
      state.showsRaw = []; state.showsOffset = 0; state.showsHasMore = true; state.showsLoading = false;
    }
    renderExplorer();
    return;
  }
  const asc = `${key}_asc`, desc = `${key}_desc`;
  setCurrentExplorerSort(currentExplorerSort() === asc ? desc : asc);
  if (elements.explorerSort) elements.explorerSort.value = currentExplorerSort();
  if (state.explorerMode === "shows") {
    state.showsRaw = []; state.showsOffset = 0; state.showsHasMore = true; state.showsLoading = false;
  } else {
    state.moviesRaw = []; state.moviesOffset = 0; state.moviesHasMore = true; state.moviesLoading = false;
  }
  renderExplorer();
}
// ---------------------------------------------------------------------------
// Movie cards
// ---------------------------------------------------------------------------
export function renderMovieCard(movie) {
  if (currentExplorerView() === "list") return renderMovieListCard(movie);
  if (currentExplorerView() === "overview") return renderMovieOverviewCard(movie);
  const attributes = ` data-alpha-letter="${escapeAttribute(firstAlphaLetter(movie.title))}" data-prefetch-type="movie" data-prefetch-tmdb="${escapeAttribute(movie.tmdb_id || "")}" data-prefetch-title="${escapeAttribute(movie.title || "")}"`;
  return renderDashboardHistoryPageCard({ ...movie, media_type: "movie" }, {
    explorer: true, explorerSummary: resolvedTmdbCache("movie", movie.tmdb_id, movie.title)?.overview || "",
    explorerClass: "movie-card",
    explorerAttributes: attributes,
    explorerHref: movieHref(movie),
  });
}

function commitMovieExplorerHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const nextGrid = template.content.firstElementChild;
  const currentGrid = elements.explorerPanel.firstElementChild;

  // Preserve mounted cards (and therefore decoded poster images) across data
  // refreshes. Replacing the entire panel made every visible poster disappear
  // briefly while the browser rebuilt and repainted an otherwise identical
  // grid. A different view/layout still takes the normal full-render path.
  if (
    nextGrid
    && currentGrid
    && nextGrid.className === currentGrid.className
    && (nextGrid.matches(".movie-grid, .explorer-list-view, .explorer-overview-view"))
  ) {
    const currentCards = new Map(
      [...currentGrid.querySelectorAll(":scope > .movie-card[data-history-id]")]
        .map((card) => [card.dataset.historyId, card]),
    );
    for (const nextCard of [...nextGrid.querySelectorAll(":scope > .movie-card[data-history-id]")]) {
      const currentCard = currentCards.get(nextCard.dataset.historyId);
      const currentPoster = currentCard?.querySelector("img");
      const nextPoster = nextCard.querySelector("img");
      if (currentPoster && nextPoster) nextPoster.replaceWith(currentPoster);
    }
    currentGrid.replaceChildren(...nextGrid.childNodes);
    nextGrid.remove();
    elements.explorerPanel.replaceChildren(currentGrid, ...template.content.childNodes);
    return;
  }

  elements.explorerPanel.replaceChildren(...template.content.childNodes);
}

function syncMovieExplorerSentinel() {
  const current = elements.explorerPanel.querySelector('[data-explorer-sentinel="movies"]');
  const html = renderExplorerSentinel("movies", state.moviesHasMore, state.moviesLoading);
  if (!html) {
    current?.remove();
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = html;
  const next = template.content.firstElementChild;
  if (current) current.replaceWith(next);
  else elements.explorerPanel.append(next);
}

function movieExplorerCanAppend(viewKey) {
  if (movieExplorerRenderKey !== viewKey || !movieExplorerRenderedCount) return false;
  if (state.moviesRaw.length <= movieExplorerRenderedCount) return false;
  const currentGrid = elements.explorerPanel.firstElementChild;
  if (!currentGrid || currentGrid.className !== explorerGridClass()) return false;
  const currentCards = [...currentGrid.querySelectorAll(":scope > .movie-card[data-history-id]")];
  if (currentCards.length !== movieExplorerRenderedCount) return false;
  return currentCards.every((card, index) => String(card.dataset.historyId) === String(state.moviesRaw[index]?.id));
}

function appendMovieExplorerCards(viewKey) {
  if (!movieExplorerCanAppend(viewKey)) return false;
  const currentGrid = elements.explorerPanel.firstElementChild;
  const newCards = state.moviesRaw.slice(movieExplorerRenderedCount).map(renderMovieCard).join("");
  const currentSentinel = elements.explorerPanel.querySelector('[data-explorer-sentinel="movies"]');
  currentSentinel?.remove();
  if (newCards) currentGrid.insertAdjacentHTML("beforeend", newCards);
  movieExplorerRenderedCount = state.moviesRaw.length;
  syncMovieExplorerSentinel();
  return true;
}

function renderListHeader(isShows) {
  if (isShows) {
    return `
      <div class="explorer-list-header">
        <span></span>
        <span class="list-header-sortable" data-sort-key="title">Series Title${sortArrow("title")}</span>
        <span class="list-header-sortable" data-sort-key="next_air">Next Airing${sortArrow("next_air")}</span>
        <span>Episodes</span>
        <span>Seasons</span>
        <span class="list-header-sortable" data-sort-key="watched">Last Watched${sortArrow("watched")}</span>
        <span>Year</span>
      </div>
    `;
  }
  return `
    <div class="explorer-list-header">
      <span></span>
      <span class="list-header-sortable" data-sort-key="title">Title${sortArrow("title")}</span>
      <span>Source</span>
      <span>Release Date</span>
      <span class="list-header-sortable" data-sort-key="watched">Watched${sortArrow("watched")}</span>
      <span>Year</span>
      <span>Runtime</span>
      <span></span>
    </div>
  `;
}
function renderMovieListCard(movie) {
  const resolvedSource = entrySourceValue(movie);
  const sourceBadge = resolvedSource ? `<span class="source-badge ${sourceClass(resolvedSource)}"><span>${escapeHtml(platformBadge(resolvedSource))}</span></span>` : "";
  const tmdb = resolvedTmdbCache("movie", movie.tmdb_id, movie.title);
  const releaseDate = tmdb?.release_date ? formatListDate(tmdb.release_date) : "";
  const runtime = tmdb?.runtime ? `${tmdb.runtime} min` : "";
  const year = tmdb?.release_date?.slice(0, 4) || "";
  return `
    <a class="movie-card explorer-list-card" href="${escapeAttribute(movieHref(movie))}" data-history-id="${escapeAttribute(movie.id)}" data-alpha-letter="${escapeAttribute(firstAlphaLetter(movie.title))}" data-prefetch-type="movie" data-prefetch-tmdb="${escapeAttribute(movie.tmdb_id || "")}" data-prefetch-title="${escapeAttribute(movie.title || "")}" style="text-decoration: none; color: inherit;">
      ${posterMarkup(movie, "list-thumb-poster")}
      <span class="list-card-title" title="${escapeAttribute(movie.title)}">${escapeHtml(movie.title)}</span>
      <div class="list-card-col list-card-platform">${sourceBadge}</div>
      <span class="list-card-col list-card-release" data-list-release>${escapeHtml(releaseDate)}</span>
      <span class="list-card-col">${escapeHtml(formatDate(movie.watched_at))} ${rewatchBadge(movie)}</span>
      <span class="list-card-col list-card-year" data-list-year>${escapeHtml(year)}</span>
      <span class="list-card-col" data-list-runtime>${escapeHtml(runtime)}</span>
      <div class="list-card-col list-card-sync">${renderSyncStatusDot(movie)}</div>
    </a>
  `;
}
function renderMovieOverviewCard(movie) {
  const tmdb = resolvedTmdbCache("movie", movie.tmdb_id, movie.title);
  const year = tmdb?.release_date?.slice(0, 4) || "";
  const genres = tmdb?.genres?.slice(0, 3).map((g) => escapeHtml(g.name)).join(" &middot; ") || "";
  const overview = tmdb?.overview || "";
  const resolvedSource = entrySourceValue(movie);
  const sourceBadge = resolvedSource ? `<span class="source-badge ${sourceClass(resolvedSource)}"><span>${escapeHtml(platformBadge(resolvedSource))}</span></span>` : "";
  return `
    <a class="movie-card explorer-overview-card" href="${escapeAttribute(movieHref(movie))}" data-history-id="${escapeAttribute(movie.id)}" data-alpha-letter="${escapeAttribute(firstAlphaLetter(movie.title))}" data-prefetch-type="movie" data-prefetch-tmdb="${escapeAttribute(movie.tmdb_id || "")}" data-prefetch-title="${escapeAttribute(movie.title || "")}" style="text-decoration: none; color: inherit;">
      ${posterMarkup(movie, "overview-thumb-poster")}
      <div class="overview-card-meta">
        <div class="overview-card-header">
          <b title="${escapeAttribute(movie.title)}">${escapeHtml(movie.title)}</b>
          <div class="overview-card-badges">${sourceBadge}${renderSyncStatusDot(movie)}</div>
        </div>
        <div class="overview-card-attrs" data-overview-attrs>${[year, genres].filter(Boolean).join(" &middot; ")}</div>
        <div class="overview-card-text-wrap"><p class="overview-card-text" data-overview-text>${escapeHtml(overview)}</p></div>
        <span class="overview-card-date">${formatDate(movie.watched_at)} ${rewatchBadge(movie)}</span>
      </div>
    </a>
  `;
}
// ---------------------------------------------------------------------------
// Movie explorer
// ---------------------------------------------------------------------------
export function renderMovieExplorer() {
  if (!isCurrentExplorerRoute("movies")) return;
  const key = explorerQueryKey("movies");
  if (state.moviesQueryKey !== key) resetMovieExplorer(key);
  if (!state.moviesRaw.length && state.moviesHasMore && !state.moviesLoading && state.token) {
    loadExplorerMovies().catch((error) => setMessage(error.message, "error"));
  }
  if (!state.moviesRaw.length && state.moviesLoading) {
    movieExplorerRenderKey = "";
    movieExplorerRenderedCount = 0;
    elements.explorerPanel.innerHTML = loadingExplorer("Loading movies...");
    return;
  }
  const viewKey = `${key}|${currentExplorerView()}|${currentExplorerSort()}`;
  // Pagination only changes the tail of the list. Keep the existing grid and
  // poster nodes mounted, append the new cards, and refresh the sentinel in
  // place. A loading-state render also lands here, so it never rebuilds the
  // already-visible page just to change "Loading...".
  if (state.moviesRaw.length && state.moviesLoading && movieExplorerRenderKey === viewKey) {
    syncMovieExplorerSentinel();
    return;
  }
  if (appendMovieExplorerCards(viewKey)) {
    hydratePosters(elements.explorerPanel);
    observeExplorerSentinel("movies");
    observeExplorerTmdbPrefetch(elements.explorerPanel);
    updateAlphaFilter();
    return;
  }
  const movieGrid = state.moviesRaw.length
    ? `<div class="${explorerGridClass()}">${currentExplorerView() === "list" ? renderListHeader(false) : ""}${state.moviesRaw.map(renderMovieCard).join("")}</div>${renderExplorerSentinel("movies", state.moviesHasMore, state.moviesLoading)}`
    : emptyExplorer("No movies logged yet");
  commitMovieExplorerHtml(movieGrid);
  movieExplorerRenderKey = viewKey;
  movieExplorerRenderedCount = state.moviesRaw.length;
  hydratePosters(elements.explorerPanel);
  observeExplorerSentinel("movies");
  observeExplorerTmdbPrefetch(elements.explorerPanel);
  updateAlphaFilter();
}
export async function loadExplorerMovies() {
  if (state.moviesLoading || !state.moviesHasMore) return;
  const requestVersion = state.moviesRequestVersion;
  state.moviesLoading = true;
  try {
    const url = new URL("/api/movies", window.location.origin);
    url.searchParams.set("limit", String(EXPLORER_PAGE_SIZE));
    url.searchParams.set("offset", String(state.moviesOffset));
    url.searchParams.set("sort", currentExplorerSort());
    if (state.explorerSearch) url.searchParams.set("search", state.explorerSearch);
    const cacheKey = url.toString();
    let body = cachedExplorerPage(cacheKey);
    const showingStaleCache = isStaleExplorerPage(body);
    if (showingStaleCache) {
      state.moviesRaw = dedupeMediaRecords(Array.isArray(body.movies) ? body.movies : [], "movies");
      state.moviesOffset = 0;
      state.moviesHasMore = true;
      renderMovieExplorer();
    }
    if (!body || showingStaleCache) {
      if (!showingStaleCache) renderMovieExplorer();
      // /api/movies is served with Cache-Control: max-age=60,
      // stale-while-revalidate=300 so routine pagination can reuse the
      // browser's HTTP cache. This fetch only runs once the app's own
      // explorerPageCache has already ruled out a fast-path hit - including
      // right after a mutation (unwatch, fix match, edit date) clears that
      // cache via clearDerivedUiCaches(). "reload" bypasses the HTTP cache so
      // that refresh can't still hand back a pre-mutation response for up to
      // 5 minutes; it also re-populates the cache with this fresh response.
      const res = await fetch(url, { headers: authHeaders(), cache: "reload" });
      body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Movies load failed ${res.status}`);
      rememberExplorerPage(cacheKey, body);
    }
    if (requestVersion !== state.moviesRequestVersion) return;
    const movies = Array.isArray(body.movies) ? body.movies : [];
    state.moviesRaw = dedupeMediaRecords(showingStaleCache ? movies : [...state.moviesRaw, ...movies], "movies");
    state.moviesOffset += movies.length;
    state.moviesHasMore = movies.length === EXPLORER_PAGE_SIZE;
    if (state.moviesHasMore) state.explorerScrollArmed = true;
  } finally {
    if (requestVersion !== state.moviesRequestVersion) return;
    state.moviesLoading = false;
    renderMovieExplorer();
  }
}

// Re-fetches every movie page already loaded and replaces state.moviesRaw in
// one shot, WITHOUT ever setting it to empty first - unlike resetMovieExplorer()
// + renderMovieExplorer(), which clears the array, briefly renders the
// "Loading movies..." placeholder while the refetch is in flight, and only
// then repopulates. That empty middle step collapses the grid's height, which
// clamps the scroll container back to the top and can never restore the
// original position afterward. Used for live updates (a remote watch/unwatch
// on Trakt or another device) where the on-screen list needs to reflect a
// change nobody local caused, so there is no specific card to animate out the
// way removeGridCards() does for a local action - but the refresh still
// shouldn't be more disruptive than it has to be. commitMovieExplorerHtml()'s
// existing <img> preservation keeps already-loaded posters from reloading for
// every id present in both the old and new list.
export async function refreshMovieExplorerInPlace() {
  if (!isCurrentExplorerRoute("movies") || state.moviesLoading) return;
  const requestVersion = state.moviesRequestVersion;
  const loadedCount = Math.max(state.moviesOffset, EXPLORER_PAGE_SIZE);
  const url = new URL("/api/movies", window.location.origin);
  url.searchParams.set("limit", String(loadedCount));
  url.searchParams.set("offset", "0");
  url.searchParams.set("sort", currentExplorerSort());
  if (state.explorerSearch) url.searchParams.set("search", state.explorerSearch);
  let body;
  try {
    const res = await fetch(url, { headers: authHeaders(), cache: "reload" });
    body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Movies load failed ${res.status}`);
  } catch {
    return; // Leave the current list showing rather than clobber it on a failed refresh.
  }
  if (requestVersion !== state.moviesRequestVersion || !isCurrentExplorerRoute("movies")) return;
  const movies = Array.isArray(body.movies) ? body.movies : [];
  state.moviesRaw = dedupeMediaRecords(movies, "movies");
  state.moviesOffset = movies.length;
  state.moviesHasMore = movies.length === loadedCount;
  renderMovieExplorer();
}

// Same in-place refresh as the movie explorer, for the TV Shows library. A
// live provider completion can arrive while the detail page is open and the
// user can then return to this list without a full reload. Refetch the pages
// already mounted, preserving the list shell while replacing its summaries.
export async function refreshShowExplorerInPlace() {
  if (!isCurrentExplorerRoute("shows") || state.showsLoading) return;
  const requestVersion = state.showsRequestVersion;
  const loadedCount = Math.max(state.showsOffset, EXPLORER_PAGE_SIZE);
  const url = new URL("/api/shows", window.location.origin);
  url.searchParams.set("limit", String(loadedCount));
  url.searchParams.set("offset", "0");
  url.searchParams.set("sort", state.explorerSortShows);
  if (state.explorerSearch) url.searchParams.set("search", state.explorerSearch);
  if (shouldHideWatchedShows()) url.searchParams.set("hideWatched", "true");
  if (state.hideEndedShows) url.searchParams.set("hideEnded", "true");
  let body;
  try {
    const res = await fetch(url, { headers: authHeaders(), cache: "reload" });
    body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Shows load failed ${res.status}`);
  } catch {
    return;
  }
  if (requestVersion !== state.showsRequestVersion || !isCurrentExplorerRoute("shows")) return;
  const shows = Array.isArray(body.shows) ? body.shows : [];
  state.showsRaw = dedupeMediaRecords(shows, "shows");
  state.showsOffset = shows.length;
  state.showsHasMore = shows.length === loadedCount;
  renderShowExplorer();
}

const historyPageOptions = { render: renderHistoryView, firstSize: HISTORY_FIRST_PAINT_COUNT, pageSize: EXPLORER_PAGE_SIZE };
export async function refreshHistoryViewInPlace() {
  await loadHistoryPage({ ...historyPageOptions, refresh: true }).catch(() => {});
}
export function resetHistoryView(key = "") {
  clearHistoryViewLoadWatchers();
  resetHistoryPage(key);
}
function historyEntryDisplay(entry) {
  const isEpisode = entry.media_type === "episode";
  const isTvShow = entry.media_type === "tv";
  let displayTitle = entry.title;
  let epTitle = "";
  let href = "";
  if (isEpisode) {
    displayTitle = entry.show_title || showTitleFrom(entry.title);
    epTitle = entry.episode_title;
    let needsResolve = false;
    if (!epTitle || /^Episode \d+$/i.test(String(epTitle).trim())) {
      const text = String(entry.title || "").trim();
      const suffixMatch = text.match(/S\d{1,2}E\d{1,2}\s+-\s+(.+)$/i);
      if (suffixMatch?.[1]) {
        epTitle = suffixMatch[1].trim();
      } else {
        if (!epTitle) {
          epTitle = `Episode ${entry.episode}`;
        }
        needsResolve = true;
      }
    }
    if (needsResolve) {
      setTimeout(() => {
        const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(String(entry.id))
          : String(entry.id).replace(/["\\]/g, "\\$&");
        const els = document.querySelectorAll(`[data-history-id="${escapedId}"] :is(.history-card-episode, .history-poster-overlay-episode)`);
        resolveEpisodeTitleFromTmdb(entry, els);
      }, 50);
    }
    const canonicalShowName = entry.show_title || showName(entry.title);
    href = tvShowBaseHrefFromEpisode(entry, canonicalShowName);
  } else if (isTvShow) {
    displayTitle = entry.title;
    href = entry.tmdb_id ? tvShowTmdbHref(entry.tmdb_id, displayTitle)
      : entry.tvdb_id ? tvShowTvdbHref(entry.tvdb_id, displayTitle) : "";
  } else {
    href = entry.tmdb_id ? movieTmdbHref(entry.tmdb_id, entry.title) : movieHref(entry);
  }
  const resolvedSource = entrySourceValue(entry);
  const sourceBadge = resolvedSource ? sourceBadgeHtml(resolvedSource) : "None";
  const mediaLabel = isEpisode || isTvShow ? "TV Show" : "Movie";
  const seasonEpisode = isEpisode ? episodeCode(entry.season, entry.episode) : "";
  return { isEpisode, isTvShow, displayTitle, epTitle, href, sourceBadge, mediaLabel, seasonEpisode };
}
function renderHistoryGridCard(entry) {
  const { isEpisode, isTvShow, displayTitle, epTitle, href, mediaLabel } = historyEntryDisplay(entry);
  return `
    <a class="history-grid-card" data-history-id="${escapeAttribute(entry.id)}" href="${escapeAttribute(href)}" data-prefetch-type="${isEpisode || isTvShow ? "tv" : "movie"}" data-prefetch-tmdb="${escapeAttribute(isEpisode ? (entry.show_tmdb_id || "") : (entry.tmdb_id || ""))}" data-prefetch-title="${escapeAttribute(displayTitle || "")}">
      <div class="poster-media-wrap">
        ${posterMarkup(entry, "history-grid-poster")}${historyPosterOverlay(entry, isEpisode && epTitle)}
        ${posterOverflowMenu(entry, isEpisode || isTvShow ? { showTitle: displayTitle, label: displayTitle } : {})}
      </div>
      <div class="history-grid-copy">
        <b title="${escapeAttribute(displayTitle)}">${escapeHtml(displayTitle)}</b>
        <span>${escapeHtml(isEpisode ? epTitle : mediaLabel)}</span>
        <small>${formatDate(entry.watched_at)} ${rewatchBadge(entry)}</small>
      </div>
    </a>
  `;
}
function renderHistoryListRow(entry) {
  const { isEpisode, isTvShow, displayTitle, epTitle, href, sourceBadge, mediaLabel, seasonEpisode } = historyEntryDisplay(entry);
  return `
    <a class="history-list-row" data-history-id="${escapeAttribute(entry.id)}" href="${escapeAttribute(href)}" data-prefetch-type="${isEpisode || isTvShow ? "tv" : "movie"}" data-prefetch-tmdb="${escapeAttribute(isEpisode ? (entry.show_tmdb_id || "") : (entry.tmdb_id || ""))}" data-prefetch-title="${escapeAttribute(displayTitle || "")}">
      ${posterMarkup(entry, "history-list-poster")}${historyPosterOverlay(entry, isEpisode && epTitle)}
      <span class="history-list-title" title="${escapeAttribute(displayTitle)}">${escapeHtml(displayTitle)}</span>
      <span class="history-list-col" title="${escapeAttribute(epTitle || mediaLabel)}">${escapeHtml(epTitle || mediaLabel)}</span>
      <span class="history-list-col">${escapeHtml(seasonEpisode || mediaLabel)}</span>
      <span class="history-list-col">${formatDate(entry.watched_at)} ${rewatchBadge(entry)}</span>
      <span class="history-list-source">${sourceBadge}</span>
    </a>
  `;
}
function renderHistoryListHeader() {
  return `
    <div class="history-list-header" aria-hidden="true">
      <span></span>
      <span>Title</span>
      <span>Episode</span>
      <span>Type</span>
      <span>Watched</span>
      <span>App</span>
    </div>
  `;
}
function renderHistoryPageCard(entry) {
  const { isEpisode, displayTitle, epTitle, href, sourceBadge } = historyEntryDisplay(entry);
  return `
    <a class="history-page-card"${cardArtAttribute(entry)} data-history-id="${escapeAttribute(entry.id)}" href="${escapeAttribute(href)}" data-prefetch-type="${isEpisode ? "tv" : "movie"}" data-prefetch-tmdb="${escapeAttribute(isEpisode ? (entry.show_tmdb_id || "") : (entry.tmdb_id || ""))}" data-prefetch-title="${escapeAttribute(displayTitle || "")}">
      <div class="history-card-poster-wrapper">
        ${posterMarkup(entry, "history-page-poster")}${historyPosterOverlay(entry, isEpisode && epTitle)}
        ${posterOverflowMenu(entry, isEpisode ? { showTitle: displayTitle, label: displayTitle } : {})}
      </div>
      <div class="history-card-details">
        <div class="history-card-header">
          <b class="history-card-title" title="${escapeAttribute(displayTitle)}">${escapeHtml(displayTitle)}</b>
          ${isEpisode ? `<span class="history-card-episode" title="${escapeAttribute(epTitle)}">${escapeHtml(epTitle)}</span>` : ""}
        </div>
        <div class="history-card-meta">
          ${isEpisode ? `
            <div class="history-card-meta-row">
              <span class="meta-label">Season/Ep:</span>
              <span class="meta-value">${escapeHtml(episodeCode(entry.season, entry.episode))}</span>
            </div>
          ` : ""}
          <div class="history-card-meta-row">
            <span class="meta-label">Last Played:</span>
            <span class="meta-value">${formatDate(entry.watched_at)} ${rewatchBadge(entry)}</span>
          </div>
        </div>
        <div class="history-card-footer">
          <span class="meta-label">App Used:</span>
          ${sourceBadge}
        </div>
      </div>
    </a>
  `;
}
function historyItemLayout() {
  if (state.historyViewMode === "list") return { listClass: "history-table-view", head: renderHistoryListHeader(), renderItem: renderHistoryListRow };
  if (state.historyViewMode === "cards") return { listClass: "history-list", head: "", renderItem: renderHistoryPageCard };
  return { listClass: "history-grid-view", head: "", renderItem: renderHistoryGridCard };
}
export function renderHistoryItems(items = state.historyViewRaw) {
  if (!state.historyViewRaw.length) return emptyExplorer("No watch history items found");
  const sentinel = `<div class="explorer-scroll-sentinel" data-history-sentinel aria-live="polite"><span>${state.historyViewLoading ? "Loading..." : ""}</span></div>`;
  if (state.historyViewMode === "days") return `${renderHistoryDayGroups(items, renderHistoryPageCard)}${sentinel}`;
  const { listClass, head, renderItem } = historyItemLayout();
  return `<div class="${listClass}">${head}${items.map(renderItem).join("")}</div>${sentinel}`;
}
// Restores the box from the applied search, but never while the user is typing:
// a render from a landing response would overwrite keystrokes made since the
// debounce fired, and the applied search is trimmed, so a typed space would vanish.
export function syncHistorySearchInput(input) {
  if (!input || input.value.trim() === state.historyViewSearch || document.activeElement === input) return;
  input.value = state.historyViewSearch;
}
export function renderHistoryView() {
  if (state.activeView !== "history" || state.mediaDetailInline) return; renderDroppedView("history");
  syncHistoryPageScope();
  const key = [state.historyViewSearch, state.historyViewFilter].join("|");
  if (state.historyViewQueryKey !== key) resetHistoryView(key);
  if (!state.historyViewRaw.length && state.historyViewHasMore && !state.historyViewLoading && state.token) {
    loadHistoryView().catch((error) => setMessage(error.message, "error"));
  }
  if (!state.historyViewRaw.length && state.historyViewLoading) {
    elements.historyPanel.innerHTML = emptyExplorer("Loading watch history...");
    return;
  }
  syncHistorySearchInput(elements.historySearchInput);
  for (const button of elements.historyFilterButtons || []) {
    const isActive = button.dataset.historyFilter === state.historyViewFilter;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  }
  for (const button of elements.historyViewButtons || []) {
    const isActive = button.dataset.historyView === state.historyViewMode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  }
  // Scrolled to the start, only the first cards are on screen: draw those now and
  // the rest in idle time. Scrolled into the list (paging, in-place refresh), draw
  // it whole so the scroll position holds. The sentinel waits for the last chunk.
  const panel = elements.historyPanel;
  const atStart = panel.getBoundingClientRect().top >= 0 && !panel.querySelector(".history-list")?.scrollLeft;
  const firstCount = atStart && state.historyViewMode !== "days" ? HISTORY_FIRST_PAINT_COUNT : Infinity, { listClass, renderItem } = historyItemLayout();
  panel.innerHTML = renderHistoryItems(state.historyViewRaw.slice(0, firstCount));
  hydratePosters(panel);
  appendRestInChunks(panel, state.historyViewRaw.slice(firstCount), {
    append: (items) => {
      const list = panel.querySelector(`.${listClass}`);
      list?.insertAdjacentHTML("beforeend", items.map(renderItem).join(""));
      return Boolean(list);
    },
    onComplete: () => { observeHistorySentinel(); observeExplorerTmdbPrefetch(panel); },
  });
}
export async function loadHistoryView() {
  return loadHistoryPage(historyPageOptions);
}
export function observeHistorySentinel() {
  clearHistoryViewLoadWatchers();
  const sentinel = elements.historyPanel?.querySelector("[data-history-sentinel]");
  if (!sentinel) return;
  const historyRail = state.historyViewMode === "days" ? null : elements.historyPanel?.querySelector(".history-list");
  if (historyRail && window.innerWidth <= 760) {
    const loadThreshold = Math.max(160, historyRail.clientWidth * 0.75);
    historyViewLoadScrollHandler = () => {
      if (state.historyViewLoading || !state.historyViewHasMore) return;
      if (historyRail.scrollLeft + historyRail.clientWidth < historyRail.scrollWidth - loadThreshold) return;
      loadHistoryView().catch((error) => setMessage(error.message, "error"));
    };
    historyViewLoadScrollElement = historyRail;
    historyRail.addEventListener("scroll", historyViewLoadScrollHandler, { passive: true });
    return;
  }
  if (!("IntersectionObserver" in window)) return;
  state.historyViewLoadObserver = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      loadHistoryView().catch((error) => setMessage(error.message, "error"));
    },
    { rootMargin: "1200px 0px 1200px 0px" },
  );
  state.historyViewLoadObserver.observe(sentinel);
}
// ---------------------------------------------------------------------------
// Show explorer
// ---------------------------------------------------------------------------
function syncShowExplorerSentinel() {
  const current = elements.explorerPanel.querySelector('[data-explorer-sentinel="shows"]');
  const html = renderExplorerSentinel("shows", state.showsHasMore, state.showsLoading);
  if (!html) {
    current?.remove();
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = html;
  const next = template.content.firstElementChild;
  if (current) current.replaceWith(next);
  else elements.explorerPanel.append(next);
}

function updateShowExplorerCards(viewKey, showsToRender) {
  const renderedCount = showExplorerRenderedRecords.length;
  const sortedByNextAir = state.explorerSortShows === "next_air_asc";
  if (showExplorerRenderKey !== viewKey || !renderedCount) return false;
  if (sortedByNextAir ? showsToRender.length < renderedCount : showsToRender.length <= renderedCount) return false;
  const currentGrid = elements.explorerPanel.firstElementChild;
  if (!currentGrid || currentGrid.className !== explorerGridClass(true)) return false;
  const renderedNodes = [...currentGrid.querySelectorAll(":scope > [data-show-key]")];
  if (renderedNodes.length !== renderedCount) return false;
  if (!sortedByNextAir && !showExplorerRenderedRecords.every((record, index) => record === showsToRender[index])) return false;

  if (sortedByNextAir) {
    const nodesByRecord = new Map(showExplorerRenderedRecords.map((record, index) => [record, renderedNodes[index]]));
    const nextRecords = new Set(showsToRender);
    if (nodesByRecord.size !== renderedCount || !showExplorerRenderedRecords.every((record) => nextRecords.has(record))) return false;
    const newRecords = showsToRender.filter((record) => !nodesByRecord.has(record));
    const template = document.createElement("template");
    template.innerHTML = newRecords.map(renderShowRecord).join("");
    if (template.content.children.length !== newRecords.length) return false;
    newRecords.forEach((record, index) => nodesByRecord.set(record, template.content.children[index]));
    // Move existing cards into the new order; only newly fetched records need markup.
    let cursor = currentGrid.firstElementChild?.classList.contains("explorer-list-header")
      ? currentGrid.firstElementChild.nextElementSibling
      : currentGrid.firstElementChild;
    for (const record of showsToRender) {
      const node = nodesByRecord.get(record);
      if (node !== cursor) currentGrid.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
      const nextAirEl = node.querySelector("[data-list-next-air]");
      if (nextAirEl) {
        const nextAiring = nextAiringCell(mergeShowAiringMetadata(record, resolvedTmdbCache("tv", record.tmdb_id, record.title)));
        if (nextAirEl.textContent !== nextAiring.text) nextAirEl.textContent = nextAiring.text;
        nextAirEl.classList.toggle("list-next-air-status", Boolean(nextAiring.text && nextAiring.isStatus));
      }
    }
  } else {
    const newCards = showsToRender.slice(renderedCount).map(renderShowRecord).join("");
    if (newCards) currentGrid.insertAdjacentHTML("beforeend", newCards);
  }

  elements.explorerPanel.querySelector('[data-explorer-sentinel="shows"]')?.remove();
  showExplorerRenderedRecords = showsToRender.slice();
  syncShowExplorerSentinel();
  return true;
}

export function renderShowExplorer() {
  if (!isCurrentExplorerRoute("shows")) return;
  const key = explorerQueryKey("shows");
  if (state.showsQueryKey !== key) resetShowExplorer(key);
  if (!state.showsRaw.length && state.showsHasMore && !state.showsLoading && state.token) {
    loadExplorerShows().catch((error) => setMessage(error.message, "error"));
  }
  if (!state.showsRaw.length && state.showsLoading) {
    showExplorerRenderKey = "";
    showExplorerRenderedRecords = [];
    elements.explorerPanel.innerHTML = loadingExplorer("Loading TV shows...");
    return;
  }
  const viewKey = `${key}|${currentExplorerView()}|${currentExplorerSort()}`;
  if (state.showsRaw.length && state.showsLoading && showExplorerRenderKey === viewKey) {
    syncShowExplorerSentinel();
    return;
  }
  const showsToRender = state.explorerSortShows === "next_air_asc"
    ? [...state.showsRaw].sort((a, b) => {
      const dateA = nextAiringDateValue(mergeShowAiringMetadata(a, resolvedTmdbCache("tv", a.tmdb_id, a.title)));
      const dateB = nextAiringDateValue(mergeShowAiringMetadata(b, resolvedTmdbCache("tv", b.tmdb_id, b.title)));
      if (dateA && dateB) return dateA.localeCompare(dateB);
      if (dateA) return -1;
      if (dateB) return 1;
      return String(a.title).localeCompare(String(b.title));
    })
    : state.showsRaw;
  const hasNewCards = showsToRender.length > showExplorerRenderedRecords.length;
  if (updateShowExplorerCards(viewKey, showsToRender)) {
    if (hasNewCards) {
      hydratePosters(elements.explorerPanel);
      observeExplorerTmdbPrefetch(elements.explorerPanel);
    }
    observeExplorerSentinel("shows");
    updateAlphaFilter();
    return;
  }
  elements.explorerPanel.innerHTML = showsToRender.length
    ? `<div class="${explorerGridClass(true)}">${currentExplorerView() === "list" ? renderListHeader(true) : ""}${showsToRender.map(renderShowRecord).join("")}</div>${renderExplorerSentinel("shows", state.showsHasMore, state.showsLoading)}`
    : emptyExplorer("No TV episodes logged yet");
  showExplorerRenderKey = viewKey;
  showExplorerRenderedRecords = showsToRender.slice();
  hydratePosters(elements.explorerPanel);
  observeExplorerSentinel("shows");
  observeExplorerTmdbPrefetch(elements.explorerPanel);
  updateAlphaFilter();
}
export async function loadExplorerShows() {
  if (state.showsLoading || !state.showsHasMore) return;
  const requestVersion = state.showsRequestVersion;
  state.showsLoading = true;
  try {
    const url = new URL("/api/shows", window.location.origin);
    url.searchParams.set("limit", String(EXPLORER_PAGE_SIZE));
    url.searchParams.set("offset", String(state.showsOffset));
    url.searchParams.set("sort", state.explorerSortShows);
    if (state.explorerSearch) url.searchParams.set("search", state.explorerSearch);
    if (shouldHideWatchedShows()) url.searchParams.set("hideWatched", "true");
    if (state.hideEndedShows) url.searchParams.set("hideEnded", "true");
    const cacheKey = url.toString();
    let body = cachedExplorerPage(cacheKey);
    const showingStaleCache = isStaleExplorerPage(body);
    if (showingStaleCache) {
      state.showsRaw = dedupeMediaRecords(Array.isArray(body.shows) ? body.shows : [], "shows");
      state.showsOffset = 0;
      state.showsHasMore = true;
      renderShowExplorer();
    }
    if (!body || showingStaleCache) {
      if (!showingStaleCache) renderShowExplorer();
      const res = await fetch(url, { headers: authHeaders(), cache: "no-store" });
      body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Shows load failed ${res.status}`);
      rememberExplorerPage(cacheKey, body);
    }
    if (requestVersion !== state.showsRequestVersion) return;
    const shows = Array.isArray(body.shows) ? body.shows : [];
    state.showsRaw = dedupeMediaRecords(showingStaleCache ? shows : [...state.showsRaw, ...shows], "shows");
    state.showsOffset += shows.length;
    state.showsHasMore = shows.length === EXPLORER_PAGE_SIZE;
    if (state.showsHasMore) state.explorerScrollArmed = true;
  } finally {
    if (requestVersion !== state.showsRequestVersion) return;
    state.showsLoading = false;
    renderShowExplorer();
  }
}
// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------
function loadingExplorer(message) {
  return `<div class="empty-log empty-log--loading"><span class="empty-log-spinner" aria-hidden="true"></span><div><b>${escapeHtml(message)}</b><span>Fetching your saved library.</span></div></div>`;
}
export function emptyExplorer(message) {
  return `<div class="empty-log"><b>${escapeHtml(message)}</b><span>Import history or wait for webhook events.</span></div>`;
}
