import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state, SessionCache } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, slug, movieHref, movieTmdbHref, tvShowTmdbHref, tvShowTvdbHref } from "./utils.js?v=2.8.0.0.13";
import { hydratePosters, bindPosterImageErrorHandler, tmdbPoster, proxiedArtworkUrl } from "./images.js?v=2.8.0.0.13";
import { renderDashboardHistoryPageCard } from "./dashboard.js?v=2.8.0.0.13";
import { syncDashboardCompactControls } from "./dashboard-modern.js?v=2.8.0.0.13";

let callbacks = {};
export function initExplorerSearch(injected) {
  callbacks = injected;
}

const searchResultsCache = new SessionCache();
let searchRequestId = 0;
let searchPeopleRequestId = 0;
let searchCollectionRequestId = 0;
// Phone layout breakpoint, the same one styles.css uses for the mobile search page.
const SEARCH_MOBILE_QUERY = "(max-width: 760px)";
// ---------------------------------------------------------------------------
// Search page
// ---------------------------------------------------------------------------
// Dedupe key for merging results from the local library, TMDB and TVDB. The
// three sources punctuate titles differently ("Star Trek: Picard" vs "Star Trek
// Picard"), so comparing raw lowercase strings lets the same show through twice.
function comparableTitle(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Two search results are one title only when they share a type and a title and
// do not contradict each other: TMDB ids decide when both sides have one, years
// when both do. A same-named remake (a different TMDB id and year) stays listed.
function isSameSearchTitle(a, b) {
  if (a.mediaType !== b.mediaType || comparableTitle(a.title) !== comparableTitle(b.title)) return false;
  if (a.tmdbId && b.tmdbId) return String(a.tmdbId) === String(b.tmdbId);
  if (a.year && b.year) return String(a.year) === String(b.year);
  return true;
}

function normalizeTmdbSearchResult(item = {}, mediaTypeOverride = "") {
  const mediaType = mediaTypeOverride || item.media_type || (item.title ? "movie" : "tv");
  if (!item?.id || !["movie", "tv", "person", "collection"].includes(mediaType)) return null;
  if (mediaType === "collection") {
    const title = item.name || "Untitled collection";
    return {
      _type: "collection",
      id: item.id,
      title,
      poster: tmdbPoster(item.poster_path, item.id, "collection"),
      href: "",
      sub: `Collection${item.parts_count ? ` · ${item.parts_count} films` : ""} · TMDB`,
      overview: item.overview || "",
      isLocal: false,
      isCollection: true,
      source: "TMDB",
      mediaType: "collection",
    };
  }
  const title = item.title || item.name || "Unknown title";
  const year = (item.release_date || item.first_air_date || "").slice(0, 4);
  const overview = item.overview || (item.known_for
    ? `Known for: ${item.known_for.map((knownFor) => knownFor.title || knownFor.name).filter(Boolean).join(", ")}`
    : "");
  return {
    _type: mediaType === "person" ? "person" : (mediaType === "movie" ? "movie" : "show"),
    id: item.id,
    title,
    poster: mediaType === "person"
      ? tmdbPoster(item.profile_path)
      : tmdbPoster(item.poster_path, item.id, mediaType),
    href: mediaType === "person" ? `/person/${item.id}` : (mediaType === "movie" ? movieTmdbHref(item.id, title) : tvShowTmdbHref(item.id, title)),
    sub: mediaType === "person" ? "Cast Member" : `${mediaType === "movie" ? "Movie" : "TV Show"}${year ? ` (${year})` : ""} - TMDB`,
    overview,
    isLocal: false,
    source: "TMDB",
    mediaType,
    year,
    tmdbId: mediaType === "person" ? "" : String(item.id),
  };
}

// People show this many at a time. TMDB returns 20 per page, so the extra
// people stay buffered in state.searchResults until "Load more" reveals them.
const SEARCH_PEOPLE_STEP = 10;

function displayablePeopleCount() {
  return (state.searchResults || []).filter((result) => result.mediaType === "person" && result.poster).length;
}

let searchMetadataError = "";

function rememberSearchCache(query) {
  // Narrowed results are a subset of a broader query, so they are never cached as the full answer.
  if (state.searchNarrowed || searchMetadataError) return;
  searchResultsCache.set(query, {
    results: state.searchResults,
    peoplePage: state.searchPeoplePage,
    peopleTotalPages: state.searchPeopleTotalPages,
    peopleTotalResults: state.searchPeopleTotalResults,
    peopleVisible: state.searchPeopleVisible,
  });
}

// Typing on past a query whose results are already loaded (for example "ted" to
// "ted lasso") filters those results by title instead of asking the server again.
function narrowLoadedSearch(query, normalizedQuery) {
  const previousQuery = String(state.searchQuery || "").trim().toLowerCase();
  if (!previousQuery || normalizedQuery.length <= previousQuery.length || !normalizedQuery.startsWith(previousQuery)) return false;
  if (state.searchLoading || state.searchPeopleLoading || searchMetadataError || !state.searchResults.length) return false;
  state.searchQuery = query;
  state.searchNarrowed = true;
  state.searchResults = state.searchResults.filter((result) => String(result.title || "").toLowerCase().includes(normalizedQuery));
  // The people already fetched for the broader query are kept, and no more TMDB pages are requested for this one.
  state.searchPeopleTotalPages = state.searchPeoplePage;
  callbacks.syncPageTopbar?.();
  renderSearchPage();
  return true;
}

export function triggerSearchPage(query) {
  const normalizedQuery = String(query || "").trim().toLowerCase();
  if (narrowLoadedSearch(query, normalizedQuery)) return;
  state.searchNarrowed = false;
  searchMetadataError = "";
  const requestId = ++searchRequestId;
  searchPeopleRequestId += 1;
  searchCollectionRequestId += 1;
  state.searchQuery = query;
  state.searchLoading = true;
  state.searchResults = [];
  state.searchPeoplePage = 1;
  state.searchPeopleTotalPages = 1;
  state.searchPeopleTotalResults = 0;
  state.searchPeopleVisible = SEARCH_PEOPLE_STEP;
  state.searchPeopleLoading = false;
  state.searchPeopleError = "";
  state.searchCollectionDetails.clear();
  state.searchCollectionLoading.clear();
  callbacks.syncPageTopbar?.();
  const loadingEl = document.getElementById("searchViewLoading");
  const emptyEl = document.getElementById("searchViewEmpty");
  const resultsEl = document.getElementById("searchViewResults");
  loadingEl?.classList.remove("hidden");
  emptyEl?.classList.add("hidden");
  if (resultsEl) resultsEl.innerHTML = "";
  const cachedResults = searchResultsCache.get(normalizedQuery);
  if (cachedResults) {
    const cached = Array.isArray(cachedResults) ? { results: cachedResults } : cachedResults;
    state.searchLoading = false;
    state.searchResults = cached.results || [];
    state.searchPeoplePage = Number(cached.peoplePage) || 1;
    state.searchPeopleTotalPages = Math.max(state.searchPeoplePage, Number(cached.peopleTotalPages) || 1);
    state.searchPeopleTotalResults = Number(cached.peopleTotalResults) || 0;
    state.searchPeopleVisible = Number(cached.peopleVisible) || SEARCH_PEOPLE_STEP;
    renderSearchPage();
    return;
  }
  fetch(`/api/media-search?q=${encodeURIComponent(query)}&limit=100`, { headers: buildAuthHeaders(state.token) })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((body) => {
      if (requestId !== searchRequestId) return;
      state.searchLoading = false;
      searchMetadataError = body.tmdbError || "";
      const results = [];
      // Local Shows
      const localShows = body.local?.shows || [];
      for (const s of localShows) {
        const title = s.title || "";
        const slugTitle = slug(title);
        results.push({
          _type: "show",
          id: s.id,
          title,
          poster: s.poster_url || "",
          href: `/tvshow/${slugTitle}`,
          sub: "TV Show (Local)",
          overview: "",
          isLocal: true,
          mediaType: "tv",
          tmdbId: String(s.tmdb_id || "")
        });
      }
      // Local Movies
      const localMovies = body.local?.movies || [];
      for (const m of localMovies) {
        const title = m.title || "";
        const slugTitle = slug(title);
        results.push({
          _type: "movie",
          id: m.id,
          title,
          poster: m.poster_url || "",
          href: movieHref(m),
          sub: "Movie (Local)",
          overview: "",
          isLocal: true,
          mediaType: "movie",
          tmdbId: String(m.tmdb_id || "")
        });
      }
      // TMDB's mixed search only has 20 slots shared across movies, shows and
      // people. People are fetched separately from /search/person so they are
      // not limited to whichever few names happen to fit in that mixed page.
      const discovery = [
        ...(body.discovery?.results || []),
        ...(body.people?.results || []).map((item) => ({ ...item, media_type: "person" })),
      ];
      for (const item of discovery) {
        const normalized = normalizeTmdbSearchResult(item);
        if (!normalized) continue;
        const existing = results.find((result) => isSameSearchTitle(result, normalized));
        if (existing) {
          if (!existing.overview && normalized.overview) {
            existing.overview = normalized.overview;
          }
          continue;
        }
        results.push(normalized);
      }
      for (const item of (body.collections?.results || [])) {
        const normalized = normalizeTmdbSearchResult(item, "collection");
        if (!normalized) continue;
        results.push(normalized);
      }
      // TVDB series results, searched alongside TMDB. Any series already listed
      // locally or by TMDB is dropped here so a show never appears twice.
      for (const item of (body.tvdb?.shows || [])) {
        const title = item.name || "";
        if (!title) continue;
        if (results.some((result) => isSameSearchTitle(result, { mediaType: "tv", title, year: String(item.year || "") }))) continue;
        results.push({
          _type: "show",
          title,
          poster: proxiedArtworkUrl(item.image_url, "poster"),
          href: tvShowTvdbHref(item.tvdb_id, title),
          sub: `TV Show${item.year ? ` · ${item.year}` : ""} · TVDB`,
          overview: "",
          isLocal: false,
          source: "TVDB",
          mediaType: "tv"
        });
      }
      // Title match first, for every result type: an exact title, then a title that
      // starts with the query, then a title containing it, then everything else.
      // Within a tier, whatever is on a connected media server comes first, then the
      // original order (the sort is stable).
      const qLower = query.toLowerCase();
      const titleTier = (result) => {
        const title = String(result.title || "").toLowerCase();
        if (title === qLower) return 0;
        if (title.startsWith(qLower)) return 1;
        if (title.includes(qLower)) return 2;
        return 3;
      };
      results.sort((a, b) => {
        const tierDiff = titleTier(a) - titleTier(b);
        if (tierDiff) return tierDiff;
        if (a.isLocal && !b.isLocal) return -1;
        if (!a.isLocal && b.isLocal) return 1;
        return 0;
      });
      state.searchResults = results;
      state.searchPeoplePage = Number(body.people?.page) || 1;
      state.searchPeopleTotalPages = Math.max(state.searchPeoplePage, Number(body.people?.total_pages) || 1);
      state.searchPeopleTotalResults = Number(body.people?.total_results) || 0;
      // Fills the first ten visible people from further pages if page one had fewer
      // with photos; it renders and caches the results either way.
      fetchSearchPeoplePages(state.searchPeopleVisible);
    })
    .catch((error) => {
      if (requestId !== searchRequestId) return;
      state.searchLoading = false;
      console.error("Search failed", error);
      loadingEl?.classList.add("hidden");
      emptyEl?.classList.remove("hidden");
      if (emptyEl) emptyEl.textContent = `Search failed: ${error.message}`;
    });
}

// Most TMDB person pages hold some people without a photo, which are hidden, so a
// page can add fewer than 10 visible people. Fetching continues page by page up to
// this many requests per click.
const SEARCH_PEOPLE_MAX_FETCHES = 5;

export function loadMoreSearchPeople() {
  const query = String(state.searchQuery || "").trim();
  if (!query || state.searchPeopleLoading) return;
  // People already fetched but not yet shown come first, with no request.
  if (displayablePeopleCount() > state.searchPeopleVisible) {
    state.searchPeopleVisible += SEARCH_PEOPLE_STEP;
    rememberSearchCache(query.toLowerCase());
    renderSearchPage();
    return;
  }
  fetchSearchPeoplePages(state.searchPeopleVisible + SEARCH_PEOPLE_STEP);
}

// Fetches TMDB person pages until `target` people can be shown, the pages run out,
// or the per-click limit is reached. Each page is merged and rendered as it lands.
function fetchSearchPeoplePages(target, requestId = ++searchPeopleRequestId, fetchCount = 0) {
  const query = String(state.searchQuery || "").trim();
  const normalizedQuery = query.toLowerCase();
  const nextPage = Number(state.searchPeoplePage || 1) + 1;
  state.searchPeopleVisible = Math.max(state.searchPeopleVisible, target);
  const done = !query
    || nextPage > Number(state.searchPeopleTotalPages || 1)
    || fetchCount >= SEARCH_PEOPLE_MAX_FETCHES
    || displayablePeopleCount() >= target;
  if (done) {
    state.searchPeopleLoading = false;
    if (query) rememberSearchCache(normalizedQuery);
    renderSearchPage();
    return;
  }

  state.searchPeopleLoading = true;
  state.searchPeopleError = "";
  renderSearchPage();

  fetch(`/api/tmdb-search?query=${encodeURIComponent(query)}&mediaType=person&page=${nextPage}`, { headers: buildAuthHeaders(state.token) })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((body) => {
      if (requestId !== searchPeopleRequestId || normalizedQuery !== String(state.searchQuery || "").trim().toLowerCase()) return;
      const existingPeople = new Set(
        state.searchResults
          .filter((result) => result.mediaType === "person")
          .map((result) => result.id != null ? `id:${result.id}` : `title:${comparableTitle(result.title)}`),
      );
      for (const item of (body.results || [])) {
        const normalized = normalizeTmdbSearchResult(item, "person");
        if (!normalized) continue;
        const key = normalized.id != null ? `id:${normalized.id}` : `title:${comparableTitle(normalized.title)}`;
        if (existingPeople.has(key)) continue;
        existingPeople.add(key);
        state.searchResults.push(normalized);
      }
      state.searchPeoplePage = Number(body.page) || nextPage;
      state.searchPeopleTotalPages = Math.max(state.searchPeoplePage, Number(body.total_pages) || state.searchPeopleTotalPages);
      state.searchPeopleTotalResults = Number(body.total_results) || state.searchPeopleTotalResults;
      fetchSearchPeoplePages(target, requestId, fetchCount + 1);
    })
    .catch((error) => {
      if (requestId !== searchPeopleRequestId) return;
      state.searchPeopleLoading = false;
      state.searchPeopleError = error.message || "Unable to load more people";
      renderSearchPage();
    });
}

export function loadSearchCollection(collectionId) {
  const id = String(collectionId || "").trim();
  if (!id || state.searchCollectionLoading.has(id)) return;
  if (state.searchCollectionDetails.has(id)) {
    state.searchCollectionDetails.delete(id);
    renderSearchPage();
    return;
  }

  state.searchCollectionLoading.add(id);
  const requestId = searchCollectionRequestId;
  renderSearchPage();
  fetch(`/api/tmdb-collection?id=${encodeURIComponent(id)}`, { headers: buildAuthHeaders(state.token) })
    .then(async (response) => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `Collection load failed (${response.status})`);
      if (requestId !== searchCollectionRequestId) return;
      state.searchCollectionDetails.set(id, body);
    })
    .catch((error) => {
      if (requestId === searchCollectionRequestId) callbacks.setMessage?.(error.message, "error");
    })
    .finally(() => {
      if (requestId !== searchCollectionRequestId) return;
      state.searchCollectionLoading.delete(id);
      renderSearchPage();
    });
}

function renderSearchPeoplePager() {
  // No button while idle: more people load as the row is scrolled. The tile shows
  // only while a page is loading, or after a failed load as a "Try again" button.
  if (!state.searchPeopleLoading && !state.searchPeopleError) return "";
  // A dashed "+" tile at the end of the People row, the same shape as the media
  // pages' "Show more cast" tile. Its subline shows progress or the last error.
  const peopleShown = Math.min(state.searchPeopleVisible, displayablePeopleCount());
  const subline = state.searchPeopleError
    ? `<span class="search-load-more-sub is-error" role="status">${escapeHtml(state.searchPeopleError)}</span>`
    : state.searchPeopleTotalResults
      ? `<span class="search-load-more-sub">Showing ${peopleShown.toLocaleString()} of ${Number(state.searchPeopleTotalResults).toLocaleString()}</span>`
      : "";
  return `
    <button class="search-load-more-card search-load-more-people" type="button" data-search-load-more-people ${state.searchPeopleLoading ? "disabled" : ""}>
      <span class="search-load-more-plus" aria-hidden="true">+</span>
      <span class="search-load-more-title">${state.searchPeopleLoading ? "Loading people…" : "Try again"}</span>
      ${subline}
    </button>
  `;
}

// Opening a collection card in place (posters-only results) loads its films,
// as the "Show films" button does. Already-loaded films are left alone.
if (typeof document !== "undefined") {
  document.addEventListener("card-opened-in-place", (event) => {
    const id = event.target?.dataset?.searchCollectionCard;
    if (!id || state.searchCollectionDetails.has(id) || state.searchCollectionLoading.has(id)) return;
    loadSearchCollection(id);
  });
  // The People row loads the next people as it is scrolled towards its end, so it
  // has no "Load more" button. Only the People row (the one with the People heading)
  // reacts, and only while more people are available.
  document.addEventListener("scroll", (event) => {
    const row = event.target;
    if (!(row instanceof Element) || !row.matches(".search-feed > .dashboard-history-row")) return;
    if (!row.closest(".search-feed")?.querySelector("#search-people-title")) return;
    if (row.scrollLeft + row.clientWidth < row.scrollWidth - 240) return;
    const canLoadMore = displayablePeopleCount() > state.searchPeopleVisible
      || Number(state.searchPeoplePage || 1) < Number(state.searchPeopleTotalPages || 1);
    if (canLoadMore) loadMoreSearchPeople();
  }, true);
}

export function renderSearchPage() {
  callbacks.syncPageTopbar?.();
  const loadingEl = document.getElementById("searchViewLoading");
  const emptyEl = document.getElementById("searchViewEmpty");
  const resultsEl = document.getElementById("searchViewResults");
  if (state.searchLoading) {
    loadingEl?.classList.remove("hidden");
    emptyEl?.classList.add("hidden");
    if (resultsEl) resultsEl.innerHTML = "";
    return;
  }
  loadingEl?.classList.add("hidden");
  const metadataWarning = searchMetadataError ? `<p role="status">${escapeHtml(searchMetadataError)}</p>` : "";
  const allResults = state.searchResults || [];
  if (!allResults.length) {
    emptyEl?.classList.remove("hidden");
    if (resultsEl) resultsEl.innerHTML = metadataWarning;
    return;
  }
  emptyEl?.classList.add("hidden");
  // Every result is a Recently watched card (dashboard.js), the same renderer
  // the dashboard rows use. Each category is one row. The posters-only toggle
  // (data-dashboard-compact="search") folds these cards like the dashboard does.
  const searchCard = (entry, options) => renderDashboardHistoryPageCard(entry, {
    explorer: true, searchResult: true, explorerClass: "search-result-card", ...options,
  });
  const feedCard = (r) => {
    if (r.mediaType === "person") {
      return searchCard({ id: `search:person:${r.id}`, title: r.title, poster_url: r.poster, media_type: "person" }, {
        explorerSummary: r.overview || "", explorerHref: r.href,
        searchActionsHtml: `<span class="search-result-type">Cast member</span>`,
      });
    }
    if (r.mediaType === "collection") {
      const collectionId = String(r.id);
      const loading = state.searchCollectionLoading.has(collectionId);
      const expanded = Boolean(state.searchCollectionDetails.get(collectionId));
      const toggle = `<button class="button-ghost search-collection-toggle" type="button" data-search-collection="${escapeAttribute(collectionId)}" ${loading ? "disabled" : ""}>${loading ? "Loading films…" : (expanded ? "Hide films" : "Show films")}</button>`;
      // The overview stays visible while its films are open or loading, so the
      // open card never shows a blank synopsis area.
      return searchCard({ id: `search:collection:${collectionId}`, title: r.title, poster_url: r.poster, media_type: "collection" }, {
        explorerSummary: r.overview || "", explorerHref: r.href,
        explorerClass: `search-result-card search-collection-card${expanded ? " search-collection-expanded" : ""}`,
        explorerAttributes: ` data-search-collection-card="${escapeAttribute(collectionId)}"`,
        searchActionsHtml: `<span class="search-result-type">Collection</span>${toggle}`,
      }) + collectionFilmCards(r);
    }
    const localBadge = r.isLocal
      ? `<span class="card-status-text is-success">Local</span>`
      : "";
    return searchCard({ id: `search:${r.mediaType}:${r.id}`, title: r.title, poster_url: r.poster, media_type: r.mediaType === "tv" ? "show" : "movie", tmdb_id: r.tmdbId || "" }, {
      explorerSummary: r.overview || "", explorerHref: r.href, searchActionsHtml: localBadge,
    });
  };
  // Under "All", a category with no results is left out entirely. A chip filter
  // still shows its empty message, so the user sees why nothing is listed.
  // rowTailHtml is a last card inside the row (e.g. "Load more"), shown only with results.
  const feedSection = (key, label, items, emptyText, extraHtml = "", rowTailHtml = "") => (!items.length && !extraHtml && state.searchFilter === "all" && !mobileColumns) ? "" : `
    <section class="discover-feed search-feed" aria-labelledby="search-${key}-title">
      <div class="discover-feed-heading">
        <h3 id="search-${key}-title">${escapeHtml(label)}</h3>
        <span>${items.length} results</span>
      </div>
      <div class="dashboard-history-row horizontal-scroll-row${items.length ? "" : " is-empty"}">
        ${items.length ? items.map(feedCard).join("") + rowTailHtml : `<div class="search-empty-card" role="status">${escapeHtml(emptyText)}</div>`}
      </div>
      ${extraHtml}
    </section>
  `;
  // Films of an expanded collection, as Recently watched cards placed right after
  // that collection's card in the same row. Empty when the collection is folded.
  const collectionFilmCards = (collection) => {
    const detail = state.searchCollectionDetails.get(String(collection.id));
    if (!detail) return "";
    const parts = Array.isArray(detail.parts) ? detail.parts : [];
    if (!parts.length) return `<div class="empty-log discover-feed-empty"><b>No films found in this collection.</b></div>`;
    return parts.map((part) => {
      const title = part.title || part.name || "";
      return searchCard({
        id: `search:film:${part.id}`,
        title,
        poster_url: tmdbPoster(part.poster_path),
        media_type: "movie",
        tmdb_id: part.id,
      }, {
        explorerSummary: part.overview || "",
        explorerHref: movieTmdbHref(part.id, title),
      });
    }).join("") + `<span class="search-collection-divider" aria-hidden="true"></span>`;
  };
  const filter = state.searchFilter;
  const mobileColumns = filter === "all" && window.matchMedia(SEARCH_MOBILE_QUERY).matches;
  const categoryOf = (mediaType) => allResults.filter((r) => r.mediaType === mediaType);
  const movies = categoryOf("movie");
  const shows = categoryOf("tv");
  // A person without a profile photo would render as an empty card, so it is left out.
  const people = categoryOf("person").filter((r) => r.poster).slice(0, state.searchPeopleVisible);
  const collections = categoryOf("collection");
  const wants = (key) => filter === "all" || filter === key;
  if (filter !== "all" && !allResults.some((r) => (filter === "movies" ? r.mediaType === "movie" : filter === "shows" ? r.mediaType === "tv" : filter === "people" ? r.mediaType === "person" : r.mediaType === "collection"))) {
    emptyEl?.classList.remove("hidden");
    if (resultsEl) resultsEl.innerHTML = metadataWarning;
    return;
  }
  // On phones the default view is Movies and TV Shows side by side, each with its
  // own list. Tapping a tab shows only that type, in one list.
  const feedsHtml = mobileColumns
    ? `<div class="search-mobile-columns">${feedSection("movies", "Movies", movies, "No matching movies")}${feedSection("shows", "TV Shows", shows, "No matching TV shows")}</div>`
    : [
      wants("movies") && feedSection("movies", "Movies", movies, "No matching movies"),
      wants("shows") && feedSection("shows", "TV Shows", shows, "No matching TV shows"),
      wants("collections") && feedSection("collections", "Collections", collections, "No matching collections"),
      wants("people") && (feedSection("people", "People", people, "No matching people", "", renderSearchPeoplePager())
        // With no people in the All view, an invisible slot keeps the other rails at
        // the same size and position as when all four categories have results.
        || (filter === "all" ? `<section class="search-feed search-feed-placeholder" aria-hidden="true"></section>` : "")),
    ].filter(Boolean).join("");
  if (resultsEl) {
    // The class lives in index.html; the posters-only state is kept on this element.
    // Re-rendering rebuilds the rows, so each row keeps its sideways scroll position
    // (the People row loads more as it is scrolled).
    const scrollLeftByFeed = new Map([...resultsEl.querySelectorAll(".search-feed")].map((feed) => [feed.id || feed.querySelector("h3")?.id, feed.querySelector(".dashboard-history-row")?.scrollLeft || 0]));
    resultsEl.innerHTML = metadataWarning + feedsHtml;
    for (const feed of resultsEl.querySelectorAll(".search-feed")) {
      const left = scrollLeftByFeed.get(feed.id || feed.querySelector("h3")?.id);
      const row = feed.querySelector(".dashboard-history-row");
      if (row && left) row.scrollLeft = left;
    }
    // Rows load more as they are scrolled, so a People row that fits without a
    // scrollbar would never ask for its next people. Fill it until it overflows.
    const peopleRow = [...resultsEl.querySelectorAll(".search-feed")].find((feed) => feed.querySelector("#search-people-title"))?.querySelector(".dashboard-history-row");
    const peopleCanLoadMore = displayablePeopleCount() > state.searchPeopleVisible
      || Number(state.searchPeoplePage || 1) < Number(state.searchPeopleTotalPages || 1);
    // On phones the people list is a vertical list, so it never overflows and must not
    // fetch every page on its own; its "Load more" button asks for the next people.
    if (peopleRow && !window.matchMedia(SEARCH_MOBILE_QUERY).matches && peopleRow.scrollWidth <= peopleRow.clientWidth + 1 && peopleCanLoadMore && !state.searchPeopleLoading && state.searchQuery) {
      setTimeout(() => loadMoreSearchPeople(), 0);
    }
    hydratePosters(resultsEl);
    for (const image of resultsEl.querySelectorAll("img.search-result-poster")) {
      bindPosterImageErrorHandler(image);
    }
    syncDashboardCompactControls();
  }
}
