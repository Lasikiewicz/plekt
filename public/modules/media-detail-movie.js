import { state, elements } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, safeHttpUrl, safeCssBackgroundUrl, formatDate, formatTmdbDate, isDemoMode } from "./utils.js?v=2.8.0.0.13";
import { posterUrlFor, tmdbImage, tmdbPoster, bestTmdbLogo, proxiedArtworkUrl, hydratePosters } from "./images.js?v=2.8.0.0.13";
import { isWatchedHistoryAction, isMediaSyncing, mediaSyncNoticeHtml } from "./sync.js?v=2.8.0.0.13";
import { fetchTmdbDetails, fetchMediaPageCore, enrichPageMetadata, mediaPageCardMetadata, anidbDisplayTitle, anidbAttributionHtml } from "./tmdb.js?v=2.8.0.0.13";
import { renderWatchDatePrompt, isMovieSavingWatchAction } from "./watch-action.js?v=2.8.0.0.13";
import { authHeaders, mediaDetailRoot, mediaDetailLoaderHtml, setMediaDetailActions, mediaInfoActionHtml, mediaForceSyncActionHtml, mediaToolsActionHtml, setMediaInfoContext, bumpMediaRenderToken, currentMediaRenderToken } from "./media-detail-context.js?v=2.8.0.0.13";
import { personalRatingPillHtml, personalMediaActionsHtml } from "./personal-media.js?v=2.8.0.0.13";
import { droppedTitleActionHtml } from "./dropped-titles.js?v=2.8.0.0.13";
import {
  renderCastSection, renderTrailersSection, renderReviewsSection, renderMediaImagesSection, renderMediaFacts,
  renderExternalRatingPills, ratingPillHtml,
  rankedRecommendations, recommendedTvShowsForMovie,
  renderRecommendationSection, hydrateMediaAppLinks, renderCollectionSection, mediaAppLinksHtml,
  markDetailPrimaryReady,
  applyMobileHeroLayout,
} from "./media-detail-shared.js?v=2.8.0.0.13";
import { bindMovieProgressPage, knownMovieProgress, movieProgressSlotHtml, patchMovieProgressSlot, refreshMovieProgress } from "./movie-progress.js?v=2.8.0.0.13";
export { refreshMovieProgress };
import { refreshSeerrStatus, renderSeerrRequestPill } from "./seerr-requests.js?v=2.8.0.0.13";

// Watch history list - playHistory (every { id, watched_at, source } entry for
// this movie, collapsed server-side in dedupeMovies/collapseMovieCluster) has
// more than one entry once a genuine rewatch has been recorded.
function rewatchSummaryHtml(movie) {
  const history = Array.isArray(movie?.playHistory) ? movie.playHistory : [];
  if (history.length < 2) return "";
  const rows = [...history]
    .sort((a, b) => String(b.watched_at).localeCompare(String(a.watched_at)))
    .map((entry) => `
      <li class="episode-watch-history-row">
        <span class="episode-watch-history-date">${escapeHtml(formatDate(entry.watched_at))}</span>
      </li>
    `)
    .join("");
  return `
    <div class="episode-watch-history movie-rewatch-history">
      <div class="episode-watch-history-head">
        <span class="rewatch-badge" title="Watched ${history.length} times">&#8635; Watch History &times;${history.length}</span>
      </div>
      <ul class="episode-watch-history-list movie-watch-history-list">
        ${rows}
        <li class="watch-history-toggle-item" hidden>
          <button class="watch-history-toggle" type="button" data-watch-history-toggle aria-expanded="false">
            <span class="watch-history-toggle-icon" aria-hidden="true">&#9662;</span>
            <span class="watch-history-toggle-label">Show more</span>
          </button>
        </li>
      </ul>
    </div>
  `;
}

export function syncRewatchHistoryToggle(root) {
  for (const history of root.querySelectorAll(".movie-rewatch-history")) {
    const list = history.querySelector(".movie-watch-history-list");
    const toggle = history.querySelector("[data-watch-history-toggle]");
    const toggleItem = toggle?.closest(".watch-history-toggle-item") || toggle;
    if (!list || !toggle) continue;
    if (history.classList.contains("is-expanded")) {
      for (const row of list.querySelectorAll(".episode-watch-history-row")) row.hidden = false;
      toggleItem.hidden = false;
      continue;
    }
    const rows = [...list.querySelectorAll(".episode-watch-history-row")];
    for (const row of rows) row.hidden = false;
    toggleItem.hidden = true;
    if (list.scrollHeight > list.clientHeight + 1) {
      toggleItem.hidden = false;
      for (let index = rows.length - 1; index >= 0 && list.scrollHeight > list.clientHeight + 1; index -= 1) {
        rows[index].hidden = true;
      }
    }
    if (!list.dataset.watchHistoryObserved && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => syncRewatchHistoryToggle(root));
      observer.observe(list);
      list.dataset.watchHistoryObserved = "true";
    }
  }
}

async function legacyMovieWatchLookup(tmdbId, title) {
  if (!title) return undefined;
  try {
    const params = new URLSearchParams({ search: title, limit: "30" });
    const response = await fetch(`/api/movies?${params}`, { headers: authHeaders(), cache: "no-store" });
    if (!response.ok) return undefined;
    const body = await response.json();
    const movies = Array.isArray(body.movies) ? body.movies : [];
    return movies.find((movie) => tmdbId && String(movie.tmdb_id || "") === String(tmdbId))
      || movies.find((movie) => (!tmdbId || !movie.tmdb_id)
        && String(movie.title || "").trim().toLowerCase() === title.trim().toLowerCase())
      || null;
  } catch {
    return undefined;
  }
}

export async function fetchWatchedMovieByTmdb(tmdbId, title) {
  const local = await fetchMediaPageCore("movie", tmdbId, title, {}, { provider: false });
  return local?.movie || (local && !local.watchPending ? null : await legacyMovieWatchLookup(tmdbId, title)) || null;
}

let activeMovieRender = null;

export function renderMovieImmersiveModalContent(movie) {
  return loadMoviePage(movie.tmdb_id, movie);
}

async function loadMoviePage(tmdbId, seed = null) {
  const renderToken = bumpMediaRenderToken();
  const stillCurrent = () => currentMediaRenderToken() === renderToken;
  state.showModalRequestToken += 1;
  state.activeMovieModalId = seed?.id || null;
  state.activeMovieTmdbId = tmdbId ? String(tmdbId) : null;
  setMediaDetailActions("");
  if (!state.mediaDetailInline) {
    elements.debugModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    elements.debugModal.querySelector(".modal-panel")?.classList.add("modal-panel--immersive");
  }
  const root = mediaDetailRoot();
  let movie = seed;
  let watchPending = true;
  let metadataPending = true;
  let tmdbData = mediaPageCardMetadata("movie", tmdbId);
  let youtubeMeta = null;
  let imdbPillHtml = "";
  let tvRecommendations = [];
  let lastImdbId = "";
  let watchRevision = 0;
  let partWatched = knownMovieProgress({ tmdbId, imdbId: seed?.imdb_id, tvdbId: seed?.tvdb_id });
  const identity = () => ({
    tmdbId: tmdbData?.id || movie?.tmdb_id || tmdbId, imdbId: movie?.imdb_id || tmdbData?.imdb_id || "", tvdbId: movie?.tvdb_id || "",
    title: movie?.title || tmdbData?.title || "", posterUrl: posterUrlFor(movie || {}) || tmdbData?.cached_poster_url || "", releaseDate: tmdbData?.release_date || movie?.release_date || "",
    watched: Boolean(movie),
  });
  // Re-reads this movie's watch state and position, and repaints the page only
  // when it stopped being watched; otherwise just the progress rows change.
  async function refreshProgress() {
    const { imdbId, tvdbId, title } = identity();
    const result = await fetchMediaPageCore("movie", tmdbId, title, { imdbId, tvdbId }, { provider: false });
    if (!stillCurrent() || !result || !Object.hasOwn(result, "partWatched")) return;
    partWatched = result.partWatched || null;
    if (movie && !result.movie && !result.watchPending) {
      movie = null;
      watchPending = false;
      render();
    } else patchMovieProgressSlot(root, partWatched);
  }
  bindMovieProgressPage({ isCurrent: stillCurrent, progress: () => partWatched, movie: identity, refresh: refreshProgress });
  activeMovieRender = { partWatched: () => partWatched, renderToken, applyWatchUpdate(record) {
    watchRevision += 1;
    if (!movie) partWatched = null; // just marked watched; the refresh confirms it
    movie = record;
    watchPending = false;
    void refreshMovieProgress();
  } };

  function render() {
    if (!stillCurrent()) return false;
    const resolvedId = tmdbData?.id || movie?.tmdb_id || tmdbId;
    state.activeMovieTmdbId = resolvedId ? String(resolvedId) : null;
    state.activeMovieModalId = movie?.id || null;
    const isSaving = isMovieSavingWatchAction(resolvedId);
    if (movie) {
      _renderWatchedMovieContent(root, movie, { partWatched, tmdbData, youtubeMeta, loading: metadataPending, imdbPillHtml, tvRecommendations, isSaving });
    } else if (tmdbData) {
      renderUnwatchedMovieContent(root, resolvedId, tmdbData, { partWatched, tvRecommendations, watchPending });
    } else {
      root.innerHTML = metadataPending
        ? `<div class="immersive-container">${mediaDetailLoaderHtml("Loading movie details")}</div>`
        : '<div class="immersive-container"><div class="empty-log"><b>Could not load movie details</b><span>Please check your TMDB API Key in Settings.</span></div></div>';
    }
    return true;
  }

  function applyLocal(result) {
    if (!stillCurrent() || !result || !Object.hasOwn(result, "movie")) return;
    if (Object.hasOwn(result, "partWatched")) partWatched = result.partWatched;
    if (watchRevision !== 0) return;
    if (result.movie || !result.watchPending) movie = result.movie || null;
    watchPending = result.watchPending === true;
  }

  function refreshImdb() {
    const imdbId = movie?.imdb_id || tmdbData?.imdb_id || "";
    if (!imdbId || imdbId === lastImdbId || !state.savedConfig?.omdb?.configured) return;
    lastImdbId = imdbId;
    fetch(`/api/omdb-rating?imdbId=${encodeURIComponent(imdbId)}`, { headers: authHeaders() })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!stillCurrent() || lastImdbId !== imdbId || !data?.imdbRating) return;
        imdbPillHtml = ratingPillHtml({
          label: "IMDb",
          value: `${Math.round(parseFloat(data.imdbRating) * 10)}%`,
          href: `https://www.imdb.com/title/${escapeAttribute(imdbId)}`,
          title: `IMDb rating: ${data.imdbRating}/10`,
        });
        if (movie) render();
      }).catch(() => {});
  }

  render();
  refreshImdb();
  const title = seed?.title || tmdbData?.title || "";
  const ids = { imdbId: seed?.imdb_id || "", tvdbId: seed?.tvdb_id || "" };
  const local = await fetchMediaPageCore("movie", tmdbId, title, ids, { provider: false });
  if (!stillCurrent()) return false;
  applyLocal(local);
  if (local?.details) {
    tmdbData = local.details;
    metadataPending = false;
  }
  if (local) {
    render();
    refreshImdb();
  }

  let details = local?.details;
  if (!details) {
    const provider = await fetchMediaPageCore("movie", tmdbId, title, ids);
    if (!stillCurrent()) return false;
    applyLocal(provider);
    details = provider ? provider.details : await fetchTmdbDetails("movie", tmdbId, title, ids, { immediate: true }).catch(() => null);
    if (!stillCurrent()) return false;
  }
  tmdbData = details || tmdbData;
  metadataPending = false;
  render();
  refreshImdb();

  // Older servers, a failed cache lookup, and a watch state still pending after
  // the provider lookup use the individual APIs, so it resolves rather than sticking.
  if (watchPending && movie?.playHistory == null) {
    legacyMovieWatchLookup(tmdbData?.id || tmdbId, tmdbData?.title || title).then((movie) => {
      if (movie === undefined) return;
      applyLocal({ movie, watchPending: false });
      render();
      refreshImdb();
    });
  }

  const resolvedId = tmdbData?.id || movie?.tmdb_id || tmdbId;
  void refreshSeerrStatus("movie", resolvedId);
  if (!details && movie?.youtube_url) {
    fetch(`/api/youtube-meta?url=${encodeURIComponent(movie.youtube_url)}`, { headers: authHeaders() })
      .then((response) => response.json())
      .then((data) => {
        if (!stillCurrent() || data.error) return;
        youtubeMeta = data;
        render();
      }).catch(() => {});
  }
  if (details) {
    enrichPageMetadata(details, "movie", tmdbId, title, ids).then((enriched) => {
      if (!stillCurrent() || !enriched) return;
      tmdbData = enriched;
      render();
      refreshImdb();
    }).catch(() => {});
    recommendedTvShowsForMovie(details.title, details).then((recommendations) => {
      if (!stillCurrent() || !recommendations.length) return;
      tvRecommendations = recommendations;
      render();
    }).catch(() => {});
  }
  return true;
}

function _renderWatchedMovieContent(root, movie, {
  tmdbData = null,
  youtubeMeta = null,
  loading = false,
  imdbPillHtml = "",
  tvRecommendations = [],
  isSaving = null,
  partWatched = null,
} = {}) {
  const localPoster = posterUrlFor(movie) || "/favicon.svg";
  const isSyncing = isMediaSyncing(movie);
  let backdropUrl = proxiedArtworkUrl(movie.backdrop_url, "backdrop") || "";
  let posterUrl = posterUrlFor(movie);
  let overview = movie.overview || (loading ? "Loading synopsis…" : "No synopsis available.");
  let released = "Unknown Release Date";
  let rating = "";
  let recommendations = [];

  if (tmdbData) {
    if (!backdropUrl && tmdbData.backdrop_path) {
      backdropUrl = tmdbData.cached_backdrop_url || tmdbImage(tmdbData.backdrop_path, "original");
    }
    if (tmdbData.poster_path && !posterUrl) {
      posterUrl = tmdbData.cached_poster_url || tmdbPoster(tmdbData.poster_path, tmdbData.id, "movie");
    }
    overview = tmdbData.overview || "No synopsis available.";
    released = tmdbData.release_date ? `Released ${formatTmdbDate(tmdbData.release_date)}` : released;
    rating = tmdbData.vote_average ? `${Math.round(tmdbData.vote_average * 10)}%` : "";
    recommendations = rankedRecommendations(tmdbData, "movie");
  } else if (youtubeMeta && !isDemoMode()) {
    if (youtubeMeta.thumbnails?.[0]) posterUrl = youtubeMeta.thumbnails[0];
    overview = youtubeMeta.description || "No synopsis available.";
    if (youtubeMeta.publishedAt) released = `Published ${formatTmdbDate(youtubeMeta.publishedAt.slice(0, 10))}`;
  }

  const movieTitle = movie.title;
  const logoUrl = proxiedArtworkUrl(movie.logo_url || bestTmdbLogo(tmdbData), "logo");
  const ratingBadgeHtml = rating ? renderExternalRatingPills("movie", tmdbData, movieTitle, rating) : "";
  const personalRatingHtml = personalRatingPillHtml({
    media_type: "movie",
    title: movieTitle,
    tmdb_id: tmdbData?.id || movie.tmdb_id || "",
    tvdb_id: movie.tvdb_id || "",
    imdb_id: tmdbData?.imdb_id || movie.imdb_id || "",
    poster_url: posterUrl || localPoster,
    overview,
    release_date: tmdbData?.release_date || movie.release_date || "",
  });
  const ratingsFactHtml = `${ratingBadgeHtml || (tmdbData ? renderExternalRatingPills("movie", tmdbData, movieTitle) : "")}${imdbPillHtml}${personalRatingHtml}`;
  const appLinksFactHtml = tmdbData ? mediaAppLinksHtml(tmdbData, "movie") : "";
  setMediaInfoContext({
    mediaType: "movie",
    media: movie,
    tmdbData,
    posterUrl: posterUrl || localPoster,
    overview,
    summary: { watchedCount: 1, totalCount: 1, progressPercent: 100 },
    records: [movie],
  });
  const eyeSlashIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 4 8 4c2.12 0 3.879.668 5.168 1.957A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12 8 12c-2.12 0-3.879-.668-5.168-1.957A13.133 13.133 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>`;
  const imageIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6.002 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z"/><path d="M2.002 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2h-12zm12 1a1 1 0 0 1 1 1v6.5l-3.777-1.947a.5.5 0 0 0-.577.093l-3.71 3.71-2.66-1.772a.5.5 0 0 0-.63.062L1.002 12V3a1 1 0 0 1 1-1h12z"/></svg>`;
  const searchIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001c.03.04.062.078.098.115l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85a1.007 1.007 0 0 0-.115-.1zM12 6.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z"/></svg>`;
  const trashIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3h11V2h-11v1z"/></svg>`;
  const youtubeIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8.051 1.999h.089c.822.003 4.987.033 6.11.335a2.01 2.01 0 0 1 1.415 1.42c.101.38.172.883.22 1.402l.01.104.022.26.008.104c.065.914.073 1.77.074 1.957v.075c-.001.194-.01 1.108-.082 2.06l-.008.105-.009.104c-.05.572-.124 1.14-.235 1.558a2.007 2.007 0 0 1-1.415 1.42c-1.16.312-5.569.334-6.18.335h-.142c-.309 0-1.587-.006-2.927-.052l-.17-.006-.087-.004-.171-.007-.171-.007c-1.11-.049-2.167-.128-2.654-.26a2.007 2.007 0 0 1-1.415-1.419c-.111-.417-.185-.986-.235-1.558L.09 9.82l-.008-.104A31.4 31.4 0 0 1 0 7.58v-.075c.001-.194.01-1.108.082-2.06l.008-.105.009-.104c.05-.572.124-1.14.235-1.558a2.007 2.007 0 0 1 1.415-1.42c1.16-.312 5.569-.334 6.18-.335h.142z"/><path d="M6.168 10.302l3.24-1.62-3.24-1.62v3.24z"/></svg>`;

  const safeYoutubeUrl = safeHttpUrl(movie.youtube_url);
  const ytWatchBtn = safeYoutubeUrl
    ? `<a class="action-pill" href="${escapeAttribute(safeYoutubeUrl)}" target="_blank" rel="noopener noreferrer">
        ${youtubeIcon}
        <span>Trailer</span>
       </a>`
    : "";

  const personalMediaItem = {
    media_type: "movie",
    title: movieTitle,
    tmdb_id: tmdbData?.id || movie.tmdb_id || "",
    tvdb_id: movie.tvdb_id || "",
    imdb_id: tmdbData?.imdb_id || movie.imdb_id || "",
    poster_url: posterUrl || localPoster,
    overview,
    release_date: tmdbData?.release_date || movie.release_date || "",
  };

  setMediaDetailActions(`
    ${personalMediaActionsHtml(personalMediaItem)}${droppedTitleActionHtml(personalMediaItem)}
    ${ytWatchBtn}
    ${mediaToolsActionHtml(`
      <button class="action-pill action-pill-ghost" type="button" ${isSaving || isSyncing ? "disabled" : ""} data-unwatch-id="${escapeAttribute(movie.id)}" data-unwatch-kind="movie" data-unwatch-tmdb-id="${escapeAttribute(tmdbData?.id || movie.tmdb_id || "")}" data-unwatch-label="${escapeAttribute(movie.title || "this movie")}">
        ${eyeSlashIcon}
        <span>Mark unwatched</span>
      </button>
      ${mediaForceSyncActionHtml({
        type: "movie",
        title: movieTitle,
        tmdbId: tmdbData?.id || movie.tmdb_id || "",
        tvdbId: movie.tvdb_id || "",
        imdbId: tmdbData?.imdb_id || movie.imdb_id || "",
        disabled: isSaving || isSyncing,
      })}
      ${mediaInfoActionHtml()}
      <button class="action-pill media-edit-image-btn" type="button" ${isSaving ? "disabled" : ""} data-artwork-scope="movie" data-edit-id="${escapeAttribute(movie.id)}" data-title="${escapeAttribute(movie.title || movieTitle || "")}" data-poster-url="${escapeAttribute(movie.poster_url || "")}" data-logo-url="${escapeAttribute(movie.logo_url || "")}" data-backdrop-url="${escapeAttribute(movie.backdrop_url || "")}">
        ${imageIcon}
        <span>Edit Images</span>
      </button>
      <button class="action-pill media-fix-match-btn" type="button" ${isSaving ? "disabled" : ""} data-edit-id="${escapeAttribute(movie.id)}" data-title="${escapeAttribute(movie.title || "")}" data-media-type="movie">
        ${searchIcon}
        <span>Fix Match</span>
      </button>
      <button class="action-pill action-pill-danger" type="button" ${isSaving ? "disabled" : ""} data-delete-media-id="${escapeAttribute(movie.id)}" data-delete-media-type="movie" data-delete-media-title="${escapeAttribute(movie.title || "this movie")}">
        ${trashIcon}
        <span>Delete</span>
      </button>
    `)}
  `);

  const safeBackdropUrl = safeCssBackgroundUrl(backdropUrl || posterUrl || localPoster);
  root.innerHTML = `
      <div class="modal-backdrop-image"${safeBackdropUrl ? ` style="background-image: url('${escapeAttribute(safeBackdropUrl)}');"` : ""}></div>
      <div class="immersive-container media-detail-page media-detail-movie-page${loading ? " is-loading-metadata" : ""}">
        ${mediaSyncNoticeHtml([movie], "this movie")}
        <header class="immersive-header">
          <img class="immersive-poster-img" src="${escapeAttribute(posterUrl || localPoster)}" alt="${escapeHtml(movieTitle)} poster" data-err="fav" data-lightbox-src="${escapeAttribute(posterUrl || localPoster)}" />
          <div class="immersive-meta">
            ${logoUrl && !tmdbData?.anidb ? `<img class="immersive-logo" data-err="logo-title" src="${escapeAttribute(logoUrl)}" alt="${escapeAttribute(movieTitle)}" /><h2 class="immersive-title sr-only">${escapeHtml(movieTitle)}</h2>` : `<h2 class="immersive-title">${escapeHtml(anidbDisplayTitle(tmdbData, movieTitle))}</h2>`}
            ${youtubeMeta?.channelName ? `<p class="immersive-subtitle">${escapeHtml(youtubeMeta.channelName)}</p>` : ""}
            <div class="media-detail-bottom-stack">
              ${renderSeerrRequestPill("movie", tmdbData?.id || movie.tmdb_id, true, { title: movieTitle })}
              <p class="immersive-overview">${escapeHtml(overview)}</p>${anidbAttributionHtml(tmdbData)}
              <section class="progress-section" style="border: 0; padding-top: 0; margin-top: 0.5rem; width: 100%;">
                <h3>Watch Status</h3>
                <div class="progress-label-row">
                  <span>Watched on ${formatDate(movie.watched_at)} <button class="edit-date-icon-btn" type="button" title="Edit watch date" ${isSaving ? "disabled" : ""} data-edit-id="${escapeAttribute(movie.id)}" data-watched-at="${escapeAttribute(movie.watched_at || "")}">✎</button></span>
                  <span>100% complete</span>
                </div>
                <div class="progress-bar-track">
                  <div class="progress-bar-fill" style="width: 100%;"></div>
                </div>
                ${movieProgressSlotHtml(partWatched, { watched: true })}
                ${rewatchSummaryHtml(movie)}
              </section>
            </div>
          </div>
          ${renderMediaFacts(tmdbData, "movie", "sidebar", { ratingsHtml: ratingsFactHtml, appLinksHtml: appLinksFactHtml })}
        </header>
        ${tmdbData ? renderCastSection(tmdbData) : ""}
        ${tmdbData ? renderMediaImagesSection(tmdbData) : ""}
        ${tmdbData ? renderTrailersSection(tmdbData) : ""}
        ${tmdbData ? renderReviewsSection(tmdbData) : ""}
        ${tmdbData ? renderCollectionSection(tmdbData) : ""}
        ${renderRecommendationSection({ title: "Recommended movies", items: recommendations, mediaType: "movie" })}
        ${renderRecommendationSection({ title: "Recommended TV Shows", items: tvRecommendations, mediaType: "tv" })}
      </div>
      ${renderWatchDatePrompt(state.pendingWatchAction)}
    `;
  hydratePosters(root);
  hydrateMediaAppLinks(root);
  applyMobileHeroLayout(root);
  syncRewatchHistoryToggle(root);
  // Title, artwork, synopsis, watch state, and actions are all real once the
  // TMDB pass has rendered (loading=false).
  if (!loading) markDetailPrimaryReady("movie");
}

export function patchMovieWatchedState(movie) {
  if (!movie?.id) return false;
  const root = mediaDetailRoot();
  const page = root?.querySelector?.(".media-detail-page");
  if (!page) return false;

  if (activeMovieRender?.renderToken === currentMediaRenderToken()) activeMovieRender.applyWatchUpdate(movie);
  state.activeMovieModalId = movie.id;
  state.activeMovieTmdbId = movie.tmdb_id ? String(movie.tmdb_id) : state.activeMovieTmdbId;

  if (state.activeMediaInfo?.mediaType === "movie") {
    setMediaInfoContext({
      ...state.activeMediaInfo,
      media: movie,
      records: [movie],
      summary: { watchedCount: 1, totalCount: 1, progressPercent: 100 },
    });
  }
  syncMovieWatchActionControls();

  const eyeSlashIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 4 8 4c2.12 0 3.879.668 5.168 1.957A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12 8 12c-2.12 0-3.879-.668-5.168-1.957A13.133 13.133 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>`;
  const imageIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6.002 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z"/><path d="M2.002 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2h-12zm12 1a1 1 0 0 1 1 1v6.5l-3.777-1.947a.5.5 0 0 0-.577.093l-3.71 3.71-2.66-1.772a.5.5 0 0 0-.63.062L1.002 12V3a1 1 0 0 1 1-1h12z"/></svg>`;
  const searchIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001c.03.04.062.078.098.115l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85a1.007 1.007 0 0 0-.115-.1zM12 6.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z"/></svg>`;
  const trashIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3h11V2h-11v1z"/></svg>`;
  const youtubeIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8.051 1.999h.089c.822.003 4.987.033 6.11.335a2.01 2.01 0 0 1 1.415 1.42c.101.38.172.883.22 1.402l.01.104.022.26.008.104c.065.914.073 1.77.074 1.957v.075c-.001.194-.01 1.108-.082 2.06l-.008.105-.009.104c-.05.572-.124 1.14-.235 1.558a2.007 2.007 0 0 1-1.415 1.42c-1.16.312-5.569.334-6.18.335h-.142c-.309 0-1.587-.006-2.927-.052l-.17-.006-.087-.004-.171-.007-.171-.007c-1.11-.049-2.167-.128-2.654-.26a2.007 2.007 0 0 1-1.415-1.419c-.111-.417-.185-.986-.235-1.558L.09 9.82l-.008-.104A31.4 31.4 0 0 1 0 7.58v-.075c.001-.194.01-1.108.082-2.06l.008-.105.009-.104c.05-.572.124-1.14.235-1.558a2.007 2.007 0 0 1 1.415-1.42c1.16-.312 5.569-.334 6.18-.335h.142z"/><path d="M6.168 10.302l3.24-1.62-3.24-1.62v3.24z"/></svg>`;

  const safeYoutubeUrl = safeHttpUrl(movie.youtube_url);
  const ytWatchBtn = safeYoutubeUrl
    ? `<a class="action-pill" href="${escapeAttribute(safeYoutubeUrl)}" target="_blank" rel="noopener noreferrer">
        ${youtubeIcon}
        <span>Trailer</span>
       </a>`
    : "";

  const personalMediaItem = {
    media_type: "movie",
    title: movie.title,
    tmdb_id: movie.tmdb_id || "",
    tvdb_id: movie.tvdb_id || "",
    imdb_id: movie.imdb_id || "",
    poster_url: posterUrlFor(movie) || "/favicon.svg",
    overview: "",
    release_date: movie.release_date || "",
  };

  setMediaDetailActions(`
    ${personalMediaActionsHtml(personalMediaItem)}${droppedTitleActionHtml(personalMediaItem)}
    ${ytWatchBtn}
    ${mediaToolsActionHtml(`
      <button class="action-pill action-pill-ghost" type="button" data-unwatch-id="${escapeAttribute(movie.id)}" data-unwatch-kind="movie" data-unwatch-tmdb-id="${escapeAttribute(movie.tmdb_id || "")}" data-unwatch-label="${escapeAttribute(movie.title || "this movie")}">
        ${eyeSlashIcon}
        <span>Mark unwatched</span>
      </button>
      ${mediaForceSyncActionHtml({
        type: "movie",
        title: movie.title,
        tmdbId: movie.tmdb_id || "",
        tvdbId: movie.tvdb_id || "",
        imdbId: movie.imdb_id || "",
      })}
      ${mediaInfoActionHtml()}
      <button class="action-pill media-edit-image-btn" type="button" data-artwork-scope="movie" data-edit-id="${escapeAttribute(movie.id)}" data-title="${escapeAttribute(movie.title || "")}" data-poster-url="${escapeAttribute(movie.poster_url || "")}" data-logo-url="${escapeAttribute(movie.logo_url || "")}" data-backdrop-url="${escapeAttribute(movie.backdrop_url || "")}">
        ${imageIcon}
        <span>Edit Images</span>
      </button>
      <button class="action-pill media-fix-match-btn" type="button" data-edit-id="${escapeAttribute(movie.id)}" data-title="${escapeAttribute(movie.title || "")}" data-media-type="movie">
        ${searchIcon}
        <span>Fix Match</span>
      </button>
      <button class="action-pill action-pill-danger" type="button" data-delete-media-id="${escapeAttribute(movie.id)}" data-delete-media-type="movie" data-delete-media-title="${escapeAttribute(movie.title || "this movie")}">
        ${trashIcon}
        <span>Delete</span>
      </button>
    `)}
  `);

  const progressSection = page.querySelector(".progress-section");
  if (progressSection) {
    // The phone layout moves the "Open in" row in here; keep it or the page jumps.
    const appLinks = progressSection.querySelector(".mobile-progress-servers");
    progressSection.innerHTML = `
            <h3>Watch Status</h3>
            <div class="progress-label-row">
              <span>Watched on ${formatDate(movie.watched_at)} <button class="edit-date-icon-btn" type="button" title="Edit watch date" data-edit-id="${escapeAttribute(movie.id)}" data-watched-at="${escapeAttribute(movie.watched_at || "")}">✎</button></span>
              <span>100% complete</span>
            </div>
            <div class="progress-bar-track">
              <div class="progress-bar-fill" style="width: 100%;"></div>
            </div>
            ${movieProgressSlotHtml(activeMovieRender?.partWatched?.() || null, { watched: true })}
            ${rewatchSummaryHtml(movie)}
    `;
    if (appLinks) progressSection.append(appLinks);
    syncRewatchHistoryToggle(page);
  }

  return true;
}

export function syncMovieWatchActionControls() {
  const root = mediaDetailRoot();
  const page = root?.querySelector?.(".media-detail-page");
  const actionRoot = typeof document?.getElementById === "function"
    ? document.getElementById("mediaDetailActions")
    : null;
  const movie = state.activeMediaInfo?.mediaType === "movie" ? state.activeMediaInfo.media : null;
  if (!page || !movie) return false;
  const syncing = isMediaSyncing(movie);
  const locallySaving = isMovieSavingWatchAction(movie.tmdb_id);
  const locallyUnwatching = Boolean(movie.id && state.savingUnwatchIds.has(movie.id));
  const controls = [
    ...Array.from(page.querySelectorAll?.('[data-movie-mark-watched]') || []),
    ...Array.from(actionRoot?.querySelectorAll?.('[data-unwatch-kind="movie"]') || []),
    ...Array.from(actionRoot?.querySelectorAll?.('[data-media-force-sync]') || []),
  ];
  for (const button of controls) {
    if (syncing) {
      button.disabled = true;
      button.title = "This movie is syncing; watch changes are paused until it completes.";
    } else if (button.dataset.syncDetailManaged === "true") {
      button.disabled = button.matches?.('[data-movie-mark-watched]')
        ? locallySaving
        : button.matches?.('[data-unwatch-kind="movie"]')
          ? locallyUnwatching
          : false;
      button.removeAttribute("title");
    }
    button.dataset.syncDetailManaged = "true";
  }
  const notice = page.querySelector("[data-media-detail-sync-notice]");
  if (syncing && !notice) page.insertAdjacentHTML("afterbegin", mediaSyncNoticeHtml([movie], "this movie"));
  else if (!syncing) notice?.remove();
  return true;
}

export function openMovieImmersiveModalByTmdbId(tmdbId) {
  const local = [...state.moviesRaw, ...state.history, ...state.historyViewRaw].find((entry) => (
    entry.media_type === "movie" && isWatchedHistoryAction(entry) && String(entry.tmdb_id || "") === String(tmdbId)
  ));
  return loadMoviePage(tmdbId, local);
}

function renderUnwatchedMovieContent(root, tmdbId, tmdbData, { tvRecommendations, watchPending, partWatched = null }) {
  const movieTitle = tmdbData.title;
  const isSaving = isMovieSavingWatchAction(tmdbId);
  const isSyncing = isMediaSyncing({ media_type: "movie", title: movieTitle, tmdb_id: tmdbId });
  const backdropUrl = tmdbData.cached_backdrop_url || tmdbImage(tmdbData.backdrop_path, "original");
  const posterUrl = tmdbData.cached_poster_url || tmdbPoster(tmdbData.poster_path, tmdbData.id, "movie") || "/favicon.svg";
  const overview = tmdbData.overview || "No synopsis available.";
  const released = tmdbData.release_date ? `Released ${formatTmdbDate(tmdbData.release_date)}` : "Unknown Release Date";
  const rating = tmdbData.vote_average ? `${Math.round(tmdbData.vote_average * 10)}%` : "N/A";
  const recommendations = rankedRecommendations(tmdbData, "movie");
  const logoUrl = proxiedArtworkUrl(bestTmdbLogo(tmdbData), "logo");
  const ratingBadgeHtml = rating !== "N/A" ? `${renderExternalRatingPills("movie", tmdbData, movieTitle, rating)}` : "";
  const personalMediaItem = {
    media_type: "movie",
    title: movieTitle,
    tmdb_id: tmdbData.id,
    imdb_id: tmdbData.imdb_id || "",
    poster_url: posterUrl,
    overview,
    release_date: tmdbData.release_date || "",
  };
  const personalRatingHtml = personalRatingPillHtml(personalMediaItem);
  setMediaInfoContext({
    mediaType: "movie",
    media: { title: movieTitle, media_type: "movie", tmdb_id: tmdbData.id },
    tmdbData,
    posterUrl,
    overview,
    summary: watchPending ? {} : { watchedCount: 0, totalCount: 1, progressPercent: 0 },
    records: [],
  });
  setMediaDetailActions(`${personalMediaActionsHtml(personalMediaItem)}${droppedTitleActionHtml(personalMediaItem)}${mediaToolsActionHtml(`
    ${mediaInfoActionHtml()}
    ${mediaForceSyncActionHtml({
      type: "movie",
      title: movieTitle,
      tmdbId: tmdbData.id,
    })}
  `)}`);

  const safeUnwatchedBackdropUrl = safeCssBackgroundUrl(backdropUrl || posterUrl);
  root.innerHTML = `
    <div class="modal-backdrop-image"${safeUnwatchedBackdropUrl ? ` style="background-image: url('${escapeAttribute(safeUnwatchedBackdropUrl)}');"` : ""}></div>
    <div class="immersive-container media-detail-page media-detail-movie-page">
      ${mediaSyncNoticeHtml([{ media_type: "movie", title: movieTitle, tmdb_id: tmdbId }], "this movie")}
      <header class="immersive-header">
        <img class="immersive-poster-img" src="${escapeAttribute(posterUrl)}" alt="${escapeHtml(movieTitle)} poster" data-err="fav" data-lightbox-src="${escapeAttribute(posterUrl)}" />
        <div class="immersive-meta">
          ${logoUrl && !tmdbData?.anidb ? `<img class="immersive-logo" data-err="logo-title" src="${escapeAttribute(logoUrl)}" alt="${escapeAttribute(movieTitle)}" /><h2 class="immersive-title sr-only">${escapeHtml(movieTitle)}</h2>` : `<h2 class="immersive-title">${escapeHtml(anidbDisplayTitle(tmdbData, movieTitle))}</h2>`}
          <div class="media-detail-bottom-stack">
            ${renderSeerrRequestPill("movie", tmdbId, false, { title: movieTitle })}
            <p class="immersive-overview">${escapeHtml(overview)}</p>${anidbAttributionHtml(tmdbData)}
            <section class="progress-section" style="border: 0; padding-top: 0; margin-top: 0.5rem; width: 100%;">
              <h3>Watch Status</h3>
              ${watchPending ? `<p role="status">Checking watch history…</p>` : `
              ${movieProgressSlotHtml(partWatched)}
              <div class="immersive-actions" style="margin-top: 0.75rem;">
                <button class="action-pill" type="button" ${isSaving || isSyncing ? "disabled" : ""}
                  data-movie-mark-watched="${escapeAttribute(String(tmdbId))}"
                  data-movie-title="${escapeAttribute(movieTitle)}"
                  data-movie-poster="${escapeAttribute(posterUrl)}"
                  data-movie-release="${escapeAttribute(tmdbData.release_date || "")}">${isSyncing ? "Syncing…" : isSaving ? "Saving watched state…" : "Mark watched"}</button>
              </div>`}
            </section>
          </div>
        </div>
        ${renderMediaFacts(tmdbData, "movie", "sidebar", {
          ratingsHtml: `${ratingBadgeHtml || renderExternalRatingPills("movie", tmdbData, movieTitle)}${personalRatingHtml}`,
          appLinksHtml: mediaAppLinksHtml(tmdbData, "movie"),
        })}
      </header>
      ${renderCastSection(tmdbData)}
      ${renderMediaImagesSection(tmdbData)}
      ${renderTrailersSection(tmdbData)}
      ${renderReviewsSection(tmdbData)}
      ${renderCollectionSection(tmdbData)}
      ${renderRecommendationSection({ title: "Recommended movies", items: recommendations, mediaType: "movie" })}
      ${renderRecommendationSection({ title: "Recommended TV Shows", items: tvRecommendations, mediaType: "tv" })}
    </div>
  `;

  hydratePosters(root);
  hydrateMediaAppLinks(root);
  applyMobileHeroLayout(root);
  if (!watchPending) markDetailPrimaryReady("movie");
}
