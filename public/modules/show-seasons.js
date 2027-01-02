import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, safeImageUrl, slug, showTitleFrom, episodeTitle, formatDate, formatTmdbDate, formatLongAiringDate, formatEpisodeAirtime, toDateInputValue, showEpisodeKey, episodeCode, sourceBadgeHtml, platformSourceValues, actualWatchHistory, isDemoMode, isStackedDetail } from "./utils.js?v=2.8.0.0.12";
import { posterUrlFor, tmdbPoster, episodeStillUrl, proxiedArtworkUrl, isLocalArtworkUrl } from "./images.js?v=2.8.0.0.12";
import { isWatchedHistoryAction, isMediaSyncing, renderSyncStatusDot } from "./sync.js?v=2.8.0.0.12";
import { seasonsFromShowRecord, representativeEpisode } from "./explorer.js?v=2.8.0.0.12";
import { seasonUnwatchButtonHtml, hasSavingWatchActionForShow } from "./watch-action.js?v=2.8.0.0.12";
import { authHeaders } from "./media-detail-context.js?v=2.8.0.0.12";
import { personalEpisodeRatingButtonHtml } from "./personal-media.js?v=2.8.0.0.12";
import { episodeCardMenuHtml, rewatchEpisodeSlotHtml, rewatchSeasonSlotHtml } from "./rewatch-dialog.js?v=2.8.0.0.12";
import { watchSeasonCardSizes } from "./season-card-sizes.js?v=2.8.0.0.12";
import { episodeReviewNoticeHtml } from "./episode-order.js?v=2.8.0.0.12";
import { episodeResolutionPillHtml } from "./media-detail-shared.js?v=2.8.0.0.12";
import { renderSeasonSeerrControls, reportEpisodeHtml, reportSeasonHtml } from "./seerr-requests.js?v=2.8.0.0.12";

let _playbackProgressRows = [];
let _playbackProgressLoadPromise = null;
// The page's actual scrollable element is <main class="page-shell">
// (window/document never scroll - the app shell layout keeps the sidebar
// fixed and only page-shell has overflow). Walks up from the trigger to find
// whichever ancestor actually has the overflow, rather than assuming it's
// page-shell specifically.
function nearestScrollableAncestor(el) {
  let node = el.parentElement;
  while (node && node !== document.body) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}

const SCROLL_ANIMATION_MS = 700;
// After the eased scroll ends, keep re-aiming for this long: a card above the
// target can still change height (a lazy poster loading, a season collapsing),
// which would otherwise leave the card short of its mark.
const SCROLL_SETTLE_MS = 600;
const SCROLL_CANCEL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"];

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

// A hand-rolled eased scroll instead of scrollIntoView's native
// behavior:"smooth": the browser's own smooth scroll duration isn't
// configurable and reads as an abrupt snap over this kind of distance.
// getTargetTop is re-read every frame, so the destination follows the card if
// the layout moves mid-scroll. The user taking over (wheel, touch, key, click)
// cancels the correction.
function animateScrollTop(container, getTargetTop, duration) {
  const isWindowLevel = container === document.scrollingElement || container === document.documentElement;
  const readTop = () => (isWindowLevel ? window.scrollY : container.scrollTop);
  const writeTop = (top) => {
    if (isWindowLevel) window.scrollTo(0, top);
    else container.scrollTop = top;
  };
  const startTop = readTop();
  const startTime = performance.now();
  let animationEnd = 0;
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  const finish = () => SCROLL_CANCEL_EVENTS.forEach((name) => container.removeEventListener(name, cancel));
  SCROLL_CANCEL_EVENTS.forEach((name) => container.addEventListener(name, cancel, { passive: true }));
  function step(now) {
    if (cancelled) return finish();
    const top = Math.max(0, getTargetTop());
    if (!animationEnd) {
      const progress = Math.min((now - startTime) / duration, 1);
      writeTop(startTop + (top - startTop) * easeInOutCubic(progress));
      if (progress === 1) animationEnd = now;
    } else if (now - animationEnd >= SCROLL_SETTLE_MS) {
      return finish();
    } else if (Math.abs(readTop() - top) > 1) {
      writeTop(top);
    }
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// Scrolls the given season's card to the top of the view, eased over
// SCROLL_ANIMATION_MS. The scroll-margin-top on .season-accordion-trigger
// (styles.css) reserves space for the sticky .page-topbar, so the card lands
// visible just below it instead of hidden underneath. Shared by the
// season-click handler in media-detail-events.js and the initial-render
// scroll below, so both stay in sync.
export function scrollSeasonAccordionIntoView(seasonNum, { duration = SCROLL_ANIMATION_MS } = {}) {
  const selector = `.seasons-section.season-accordions [data-season-accordion="${seasonNum}"]`;
  const fallback = ".seasons-section.season-accordions";
  const initial = document.querySelector(selector) || document.querySelector(fallback);
  if (!initial) return;
  const container = nearestScrollableAncestor(initial);
  const isWindowLevel = container === document.scrollingElement || container === document.documentElement;
  // Re-queried each frame: a re-render during the scroll replaces the element.
  const getTargetTop = () => {
    const target = document.querySelector(selector) || document.querySelector(fallback) || initial;
    const containerTop = isWindowLevel ? 0 : container.getBoundingClientRect().top;
    const currentTop = isWindowLevel ? window.scrollY : container.scrollTop;
    const scrollMarginTop = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
    // Rects are in zoomed pixels (the app shell's CSS zoom); scrollTop is not.
    const zoom = isWindowLevel ? 1 : container.currentCSSZoom || 1;
    return currentTop + (target.getBoundingClientRect().top - containerTop) / zoom - scrollMarginTop;
  };
  animateScrollTop(container, getTargetTop, duration);
  // Also scroll horizontal mobile carousels to the active season and highlighted episode
  const activeSeasonCard = document.querySelector(`.season-accordion-cards [data-season-accordion="${seasonNum}"]`);
  const seasonStrip = activeSeasonCard?.closest(".season-accordion-cards");
  if (activeSeasonCard && seasonStrip && seasonStrip.scrollWidth > seasonStrip.clientWidth) {
    activeSeasonCard.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }
  const highlightedEp = document.querySelector("#highlightedEpisode, .immersive-episode-row.is-highlighted");
  const epList = highlightedEp?.closest(".show-episode-list");
  if (highlightedEp && epList && epList.scrollWidth > epList.clientWidth) {
    highlightedEp.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }
}

// Desktop: an open season's episode box sits beside its card, level with the
// card's top edge. Batch geometry reads before style writes, then measure
// wrapped detail heights after widths are applied so layout doesn't thrash.
export function positionSeasonDetails(root = document) {
  const isDesktop = !isStackedDetail();
  const dpr = window.devicePixelRatio || 1;
  const lists = [...(root.querySelectorAll?.(".season-accordion-list") || [])];
  const plans = lists.map((list) => {
    const listRect = list.getBoundingClientRect(), zoom = list.currentCSSZoom || 1, gap = parseFloat(getComputedStyle(list).columnGap) || 0;
    const screenScale = zoom * dpr, hairline = `${Math.max(1, Math.floor(screenScale + 1e-6)) / screenScale}px`;
    const items = [...list.querySelectorAll("[data-season-detail]")].map((detail) => {
      const card = list.querySelector(`[data-season-accordion="${detail.dataset.seasonDetail}"]`)?.closest(".season-accordion");
      if (!isDesktop || !card) return { detail, clear: true };
      const cardRect = card.getBoundingClientRect(), left = (cardRect.right - listRect.left) / zoom + gap;
      return { detail, clear: false, cardH: card.offsetHeight, left, top: (cardRect.top - listRect.top) / zoom, width: Math.max(0, listRect.width / zoom - left) };
    });
    return { list, hairline, items };
  });
  for (const { list, hairline, items } of plans) {
    list.style.setProperty("--season-hairline", hairline);
    for (const item of items) {
      if (item.clear) { item.detail.style.left = item.detail.style.top = item.detail.style.width = ""; item.detail.style.removeProperty("--season-card-h"); continue; }
      item.detail.style.setProperty("--season-card-h", `${item.cardH}px`);
      item.detail.style.left = `${item.left}px`; item.detail.style.top = `${item.top}px`; item.detail.style.width = `${item.width}px`;
    }
  }
  const heights = plans.map(({ items }) => items.reduce((max, item) => item.clear ? max : Math.max(max, item.top + item.detail.offsetHeight), 0));
  plans.forEach(({ list }, index) => {
    list.style.minHeight = isDesktop && heights[index] ? `${heights[index]}px` : "";
    watchSeasonCardSizes(list, () => positionSeasonDetails(document));
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => positionSeasonDetails(document));
}

// Season episode lists are TVDB-backed. Prefer the show's resolved TVDB id even
// when the merged metadata also has a TMDB id: TVDB-only cache rows are a valid
// source of the merged show document, but a TMDB-id season lookup cannot find
// those rows and leaves the page stuck with only locally-watched episodes.
export function showSeasonLookupId(tmdbData) {
  const tvdbId = String(tmdbData?.external_ids?.tvdb_id || "");
  if (tvdbId) return `tvdb:${tvdbId}`;
  const tmdbId = String(tmdbData?.id || "");
  return tmdbId;
}

export function watchedEpisodesByKey(show = {}) {
  const map = new Map();
  for (const episode of show.episodes || []) {
    if (!isWatchedHistoryAction(episode) || episode.numbering_review) continue;
    map.set(showEpisodeKey(episode.display_season ?? episode.season, episode.display_episode ?? episode.episode), episode);
  }
  return map;
}

function watchedEpisodeFor(watchedMap, seasonNumber, episodeNumber) {
  const exact = watchedMap.get(showEpisodeKey(seasonNumber, episodeNumber));
  if (exact) return exact;
  if (Number(seasonNumber) === 0) {
    return watchedMap.get(showEpisodeKey(null, episodeNumber)) || null;
  }
  return null;
}

export function watchSummaryForRows(rows = []) {
  const watchedRows = rows.filter((row) => row?.watched);
  const totalWatches = watchedRows.reduce((total, row) => total + actualWatchHistory(row.watched).length, 0);
  const rewatchedEpisodes = watchedRows.filter((row) => actualWatchHistory(row.watched).length > 1).length;
  return { totalWatches, rewatchedEpisodes };
}

function playbackProgressTitle(row = {}) {
  return showTitleFrom(row.show_title || row.grandparent_title || row.series_title || row.title || "");
}

function playbackProgressMatchesShow(row = {}, showTitle = "", resolvedTmdbId = "") {
  if (String(row.media_type || "").toLowerCase() !== "episode") return false;
  if (row.season == null || row.episode == null) return false;
  if (resolvedTmdbId && String(row.tmdb_id || "") === String(resolvedTmdbId)) return true;
  return slug(playbackProgressTitle(row)) === slug(showTitle);
}

function playbackProgressByEpisode(show = {}, resolvedTmdbId = "") {
  const map = new Map();
  const showTitle = show.title || "";
  for (const row of [...(state.partWatchedRaw || []), ..._playbackProgressRows]) {
    if (!playbackProgressMatchesShow(row, showTitle, resolvedTmdbId || show.tmdb_id || "")) continue;
    const progress = Number(row.progress || 0); const shown = show.season_numbering?.translate ? show.season_numbering.pairs?.[`${Number(row.season)}:${Number(row.episode)}`] : row;
    if (!Number.isFinite(progress) || progress <= 0 || !shown) continue; // translated: stored -> display numbers
    const key = showEpisodeKey(shown.season, shown.episode);
    const existing = map.get(key);
    if (!existing || Number(row.updated_at || 0) >= Number(existing.updated_at || 0)) {
      map.set(key, { ...row, progress: Math.max(0, Math.min(100, progress)) });
    }
  }
  return map;
}

// A cleared position must not come back from the rows loaded with the page.
export function forgetPlaybackProgress(mediaKey) {
  const keep = (row) => String(row?.media_key || "") !== String(mediaKey);
  _playbackProgressRows = _playbackProgressRows.filter(keep);
  if (Array.isArray(state.partWatchedRaw)) state.partWatchedRaw = state.partWatchedRaw.filter(keep);
}

// Read again for every show page: an episode finished since the last one must
// not keep its old position beside the new watch.
export async function ensurePlaybackProgressLoaded() {
  if (_playbackProgressLoadPromise) return _playbackProgressLoadPromise;
  const liveRows = new Set(state.partWatchedRaw || []);
  _playbackProgressLoadPromise = fetch("/api/playback-progress?limit=100&display=1", { headers: authHeaders(), cache: "no-store" })
    .then(async (response) => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      _playbackProgressRows = Array.isArray(body.progress) ? body.progress : [];
      // This answer is newer than the live rows held when it was asked for.
      state.partWatchedRaw = (state.partWatchedRaw || []).filter((row) => !liveRows.has(row));
      return _playbackProgressRows;
    })
    .catch((error) => {
      console.error("Failed to load playback progress for media detail", error);
      return _playbackProgressRows;
    })
    .finally(() => {
      _playbackProgressLoadPromise = null;
    });
  return _playbackProgressLoadPromise;
}

export function buildShowEpisodeRows(show, seasonsList, seasonDetailsByNumber, resolvedTmdbId = "", tmdbData = null) {
  const watchedMap = watchedEpisodesByKey(show);
  const progressMap = playbackProgressByEpisode(show, resolvedTmdbId);
  const localSeasons = seasonsFromShowRecord(show);
  let showPoster;
  const showTvdbId = tmdbData?.tvdb_id || tmdbData?.external_ids?.tvdb_id || show.tvdb_id || "";
  const showImdbId = tmdbData?.imdb_id || tmdbData?.external_ids?.imdb_id || show.imdb_id || "";
  const rows = [];
  const knownNextEpisodes = new Map();
  for (const ep of [tmdbData?.next_episode_to_air, tmdbData?.last_episode_to_air]) {
    if (ep?.season_number != null && ep?.episode_number != null) {
      knownNextEpisodes.set(showEpisodeKey(Number(ep.season_number), Number(ep.episode_number)), ep);
    }
  }

  // Specials (season 0) are excluded from progress totals further down (via the
  // `> 0` filters on regularSeasonsList/regularEpisodeRows), but still need their
  // own episode rows built here so the Specials accordion has something to show.
  for (const season of seasonsList) {
    const seasonNumber = Number(season.season_number);
    const tmdbSeason = seasonDetailsByNumber.get(seasonNumber);
    const tmdbEpisodes = Array.isArray(tmdbSeason?.episodes) ? tmdbSeason.episodes : [];
    const bundledSeasonPoster = season.poster_url || season.cached_poster_url || season.poster?.path || "";
    const fallbackPosterUrl = proxiedArtworkUrl(bundledSeasonPoster, "poster")
      || (!isDemoMode() && /^https?:\/\//i.test(season.poster_path || "") ? season.poster_path : tmdbPoster(season.poster_path))
      || (showPoster ??= posterUrlFor(representativeEpisode(localSeasons)));
    const knownEpNums = new Set();

    if (tmdbEpisodes.length) {
      for (const episode of tmdbEpisodes) {
        const episodeNumber = Number(episode.episode_number);
        knownEpNums.add(episodeNumber);
        const watched = watchedEpisodeFor(watchedMap, seasonNumber, episodeNumber);
        rows.push({
          key: showEpisodeKey(seasonNumber, episodeNumber),
          showTitle: show.title,
          showTmdbId: resolvedTmdbId || show.tmdb_id || "",
          showTvdbId,
          showImdbId, numberingSource: show.season_numbering?.translate ? show.season_numbering.source : "",
          tmdbId: episode.id || "",
          seasonNumber,
          episodeNumber,
          title: episode.name || episodeTitle(watched?.title, episodeNumber),
          overview: episode.overview || "No synopsis available.",
          airDate: episode.air_date || "",
          airTime: episode.air_time || episode.airTime || episode.airtime || "",
          runtime: episode.runtime ?? null,
          stillUrl: episodeStillUrl(episode.still_path),
          posterUrl: fallbackPosterUrl,
          watched,
          progress: progressMap.get(showEpisodeKey(seasonNumber, episodeNumber)) || null,
        });
      }

      const totalEpCount = Number(season.episode_count || 0);
      for (let epNum = Math.min(...knownEpNums); knownEpNums.size < totalEpCount; epNum++) { // absolute-numbered seasons start past 1
        if (knownEpNums.has(epNum)) continue;
        knownEpNums.add(epNum);
        const key = showEpisodeKey(seasonNumber, epNum);
        const hint = knownNextEpisodes.get(key);
        const watched = watchedEpisodeFor(watchedMap, seasonNumber, epNum);
        rows.push({
          key,
          showTitle: show.title,
          showTmdbId: resolvedTmdbId || show.tmdb_id || "",
          showTvdbId,
          showImdbId, numberingSource: show.season_numbering?.translate ? show.season_numbering.source : "",
          tmdbId: hint?.id || "",
          seasonNumber,
          episodeNumber: epNum,
          title: hint?.name || episodeTitle(watched?.title, epNum),
          overview: hint?.overview || "No synopsis available.",
          airDate: hint?.air_date || "",
          airTime: hint?.air_time || hint?.airTime || hint?.airtime || "",
          runtime: hint?.runtime ?? null,
          stillUrl: hint ? episodeStillUrl(hint.still_path) : "",
          posterUrl: fallbackPosterUrl,
          watched,
          progress: progressMap.get(key) || null,
        });
      }
    }

    for (const watched of localSeasons.get(seasonNumber) || []) {
      const episodeNumber = Number(watched.display_episode ?? watched.episode);
      if (watched.numbering_review) { (rows.needsReview ||= new Map()).set(seasonNumber, (rows.needsReview.get(seasonNumber) || 0) + 1); continue; } // no order provenance: counted in a notice, never a card
      if (knownEpNums.has(episodeNumber)) continue; knownEpNums.add(episodeNumber);
      rows.push({
        key: showEpisodeKey(seasonNumber, episodeNumber),
        showTitle: show.title,
        showTmdbId: resolvedTmdbId || show.tmdb_id || "",
        showTvdbId,
        showImdbId, numberingSource: show.season_numbering?.translate ? show.season_numbering.source : "",
        tmdbId: watched.tmdb_id || "",
        seasonNumber,
        episodeNumber,
        title: episodeTitle(watched.title, episodeNumber),
        overview: tmdbEpisodes.length ? "Episode synopsis unavailable." : "TMDB metadata is still loading.",
        airDate: "",
        airTime: "",
        runtime: watched.runtime ?? null,
        stillUrl: "",
        posterUrl: fallbackPosterUrl,
        watched,
        progress: progressMap.get(showEpisodeKey(seasonNumber, episodeNumber)) || null,
      });
    }
  }

  return rows.sort((a, b) => b.seasonNumber - a.seasonNumber || b.episodeNumber - a.episodeNumber);
}

function episodeThumbMarkup(episode, hideSpoilers = false) {
  if (hideSpoilers && !episode.watched) {
    return `<img class="episode-thumb episode-spoiler-placeholder" src="/spoiler-placeholder.svg" alt="Episode artwork hidden" />`;
  }
  const stillUrl = isLocalArtworkUrl(episode.stillUrl) ? episode.stillUrl : (isDemoMode() ? "" : safeImageUrl(episode.stillUrl));
  const posterUrl = isLocalArtworkUrl(episode.posterUrl)
    ? episode.posterUrl
    : (isDemoMode() ? "" : safeImageUrl(episode.posterUrl));
  const url = stillUrl || posterUrl;
  if (!url) return `<span class="episode-thumb poster-fallback" aria-hidden="true"></span>`;
  // No inline onerror: the CSP (script-src 'self') blocks inline handlers. A delegated listener does the fallback.
  const fallbackAttr = stillUrl && posterUrl && stillUrl !== posterUrl
    ? ` data-fallback="${escapeAttribute(posterUrl)}"`
    : "";
  if (fallbackAttr) installEpisodeThumbFallback();
  return `<img class="episode-thumb" src="${escapeAttribute(url)}" alt="${escapeAttribute(episode.title)} thumbnail" loading="lazy" decoding="async" referrerpolicy="no-referrer"${fallbackAttr} />`;
}

let episodeThumbFallbackInstalled = false;

/** Swap a failed episode still for its poster, once. Image error events do not bubble, so listen in the capture phase. */
function installEpisodeThumbFallback() {
  if (episodeThumbFallbackInstalled) return;
  episodeThumbFallbackInstalled = true;
  document.addEventListener("error", (event) => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement)) return;
    const fallback = img.dataset.fallback;
    if (!fallback || img.dataset.fallbackApplied === "1") return;
    img.dataset.fallbackApplied = "1";
    img.src = fallback;
  }, true);
}

function episodeReleaseLabel(airDate) {
  return airDate ? `Released ${formatTmdbDate(airDate)}` : "Release date unknown";
}

function episodeWatchHistoryLoadingHtml() {
  return `
    <div class="episode-watch-history episode-watch-history--loading" role="status" aria-label="Loading watch dates">
      <span class="episode-watch-history-skeleton episode-watch-history-skeleton--date" aria-hidden="true"></span>
      <span class="episode-watch-history-skeleton episode-watch-history-skeleton--source" aria-hidden="true"></span>
    </div>
  `;
}

// Full watch history list (each play's date + source app) shown below the
// release metadata for every watched episode - see playHistory
// ({ id, watched_at, source }[]) built server-side in dedupeHistory
// (server/src/utils/dataRepo.js).
function episodeWatchHistoryHtml(watched, { loading = false } = {}) {
  // playHistory also retains unwatched transition rows for audit/date-edit
  // purposes. They are not plays, so never render them as "Watched" entries in
  // the episode card when an older cached row still carries them.
  const history = actualWatchHistory(watched).filter(isWatchedHistoryAction);
  if (!history.length) return loading ? episodeWatchHistoryLoadingHtml() : "";
  const aggregateSources = platformSourceValues(watched);
  const rows = [...history]
    .sort((a, b) => String(b.watched_at).localeCompare(String(a.watched_at)))
    .map((entry, index) => `
      <li class="episode-watch-history-row">
        <span class="episode-watch-history-date">${index === history.length - 1 ? "Watched" : "Rewatched"} - ${escapeHtml(formatDate(entry.watched_at))}</span>
        ${(index === 0 ? aggregateSources : platformSourceValues(entry)).map((source) => sourceBadgeHtml(source, { iconOnly: true })).join(" ")}

      </li>
    `)
    .join("");
  return `
    <div class="episode-watch-history">
      <ul class="episode-watch-history-list">${rows}</ul>
    </div>
  `;
}

function episodeProgressBarHtml(episode) {
  if (!episode.progress) return "";
  const progressPercent = Math.max(0, Math.min(100, Math.round(Number(episode.progress.progress || 0))));
  if (!progressPercent) return "";
  return `
    <div class="episode-progress-inline" aria-label="${escapeAttribute(`${progressPercent}% watched`)}">
      <div class="episode-progress-track">
        <div class="episode-progress-fill" style="width: ${progressPercent}%;"></div>
      </div>
      <span>${progressPercent}% watched</span>
      ${episode.progress.media_key ? `<button class="episode-progress-clear" type="button" data-clear-episode-progress="${escapeAttribute(episode.key)}" title="Clear progress" aria-label="${escapeAttribute(`Clear progress for ${episodeCode(episode.seasonNumber, episode.episodeNumber)} ${episode.title}`)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>` : ""}
    </div>
  `;
}

export function showModalStatus(loading, hasTmdbData) {
  if (!loading && !hasTmdbData) return `<span class="card-status-text is-muted">Season and episode metadata was unavailable.</span>`;
  return "";
}

function directChildWithClass(parent, className) {
  return [...(parent?.children || [])].find((child) => child.classList?.contains(className)) || null;
}

function cloneChildNodes(node) {
  return [...(node?.childNodes || [])].map((child) => child.cloneNode(true));
}

function syncPosterLoadingState(currentHeader, nextHeader) {
  const currentFrame = currentHeader?.querySelector(".immersive-poster-frame");
  const nextFrame = nextHeader?.querySelector(".immersive-poster-frame");
  if (!currentFrame || !nextFrame) return;

  const isLoading = nextFrame.classList.contains("is-loading");
  currentFrame.classList.toggle("is-loading", isLoading);
  if (isLoading) currentFrame.setAttribute("aria-busy", "true");
  else currentFrame.removeAttribute("aria-busy");

  const currentStatus = currentFrame.querySelector(".immersive-poster-loading");
  const nextStatus = nextFrame.querySelector(".immersive-poster-loading");
  if (nextStatus && !currentStatus) currentFrame.appendChild(nextStatus.cloneNode(true));
  else if (!nextStatus) currentStatus?.remove();
}

// The first show render can use a representative episode still while the
// canonical show metadata is loading. Keep the existing image node mounted so
// its layout/lightbox state survives enrichment, but do update its source when
// the authoritative show poster arrives.
function syncPosterImage(currentHeader, nextHeader) {
  const currentPoster = currentHeader?.querySelector(".immersive-poster-img");
  const nextPoster = nextHeader?.querySelector(".immersive-poster-img");
  if (!currentPoster || !nextPoster) return;

  const nextSrc = nextPoster.getAttribute("src") || "";
  const nextLightboxSrc = nextPoster.getAttribute("data-lightbox-src") || "";
  // A placeholder/fallback render must not overwrite a real poster that is
  // already mounted. Real poster markup always carries a lightbox source.
  if (!nextSrc || !nextLightboxSrc) return;

  const currentSrc = currentPoster.getAttribute("src") || "";
  const currentLightboxSrc = currentPoster.getAttribute("data-lightbox-src") || "";
  if (currentSrc === nextSrc && currentLightboxSrc === nextLightboxSrc) return;

  currentPoster.classList.remove("is-loaded");
  currentPoster.setAttribute("src", nextSrc);
  currentPoster.setAttribute("data-lightbox-src", nextLightboxSrc);
  currentPoster.setAttribute("alt", nextPoster.getAttribute("alt") || "Media poster");
}

// Metadata arrives after the local watched record. Replacing the complete
// detail subtree for every enrichment pass recreated posters, episode images,
// and the scrollable season list. Build the next markup off-DOM, then patch the
// independently hydratable regions in place. The first render still uses the
// normal full markup path; only later enrichment passes use this function.
export function patchShowModalDom(root, nextMarkup) {
  const currentPage = directChildWithClass(root, "media-detail-page");
  if (!currentPage) {
    root.innerHTML = nextMarkup;
    return;
  }

  const template = document.createElement("template");
  template.innerHTML = String(nextMarkup || "").trim();
  const nextPage = template.content.querySelector(".media-detail-page");
  if (!nextPage) {
    root.innerHTML = nextMarkup;
    return;
  }

  const scrollHost = nearestScrollableAncestor(currentPage);
  const scrollTop = scrollHost?.scrollTop;
  const currentBackdrop = directChildWithClass(root, "modal-backdrop-image");
  const nextBackdrop = directChildWithClass(template.content, "modal-backdrop-image");
  if (currentBackdrop && nextBackdrop) currentBackdrop.setAttribute("style", nextBackdrop.getAttribute("style") || "");

  const currentHeader = directChildWithClass(currentPage, "immersive-header");
  const nextHeader = directChildWithClass(nextPage, "immersive-header");
  if (currentHeader && nextHeader) {
    // Keep the poster image mounted across metadata passes, but update its
    // source and loading overlay when the authoritative detail request settles.
    syncPosterImage(currentHeader, nextHeader);
    syncPosterLoadingState(currentHeader, nextHeader);
    const currentMeta = currentHeader.querySelector(".immersive-meta");
    const nextMeta = nextHeader.querySelector(".immersive-meta");
    const currentBottom = currentMeta?.querySelector(".media-detail-bottom-stack");
    const nextBottom = nextMeta?.querySelector(".media-detail-bottom-stack");

    if (currentMeta && nextMeta && currentBottom && nextBottom) {
      // The title/logo is a small identity region. Replace only that region;
      // the poster itself stays mounted, so its request and lightbox state live.
      [...currentMeta.children]
        .filter((child) => child !== currentBottom)
        .forEach((child) => child.remove());
      const nextIdentity = [...nextMeta.children].filter((child) => child !== nextBottom);
      nextIdentity.forEach((child) => currentMeta.insertBefore(child.cloneNode(true), currentBottom));

      currentBottom.replaceChildren(...cloneChildNodes(nextBottom));
    }

    const currentSidebar = currentHeader.querySelector(".immersive-sidebar");
    const nextSidebar = nextHeader.querySelector(".immersive-sidebar");
    if (currentSidebar && nextSidebar) {
      const wasOpen = currentSidebar.querySelector(".media-facts-details")?.open;
      const replacement = nextSidebar.cloneNode(true);
      const replacementDetails = replacement.querySelector(".media-facts-details");
      if (wasOpen != null && replacementDetails) replacementDetails.open = wasOpen;
      currentSidebar.replaceWith(replacement);
    } else if (!currentSidebar && nextSidebar) {
      currentHeader.appendChild(nextSidebar.cloneNode(true));
    } else if (currentSidebar && !nextSidebar) {
      currentSidebar.remove();
    }
  }

  const sectionClasses = [
    "season-accordions",
    "cast-section",
    "media-images-section",
    "trailers-section",
    "reviews-section",
    "related-section",
  ];
  for (const className of sectionClasses) {
    const currentSection = directChildWithClass(currentPage, className);
    const nextSection = directChildWithClass(nextPage, className);
    if (currentSection && nextSection) {
      currentSection.replaceWith(nextSection.cloneNode(true));
    } else if (currentSection && !nextSection) {
      currentSection.remove();
    } else if (!currentSection && nextSection) {
      const nextIndex = sectionClasses.indexOf(className);
      const following = [...currentPage.children].find((child) => {
        const existingClass = sectionClasses.find((candidate) => child.classList?.contains(candidate));
        return existingClass && sectionClasses.indexOf(existingClass) > nextIndex;
      });
      currentPage.insertBefore(nextSection.cloneNode(true), following || null);
    }
  }

  if (scrollHost && Number.isFinite(scrollTop)) scrollHost.scrollTop = scrollTop;
  return true;
}

export function seasonEpisodeTotal(seasonNumber, seasonEpisodes, season, seasonDetailsByNumber) {
  const tmdbSeason = seasonDetailsByNumber?.get(Number(seasonNumber));
  const tmdbEpisodeCount = Array.isArray(tmdbSeason?.episodes) ? tmdbSeason.episodes.length : 0;
  return Math.max(seasonEpisodes.length, tmdbEpisodeCount, Number(season.episode_count || 0));
}

export function seasonCardSummary(seasonTotal, watchedInSeason, totalWatches, status = "", isTba = false) {
  const allWatched = watchedInSeason > 0 && watchedInSeason === seasonTotal;
  const episodes = allWatched ? "" : isTba ? "TBA" : `${seasonTotal || "?"} episode${seasonTotal === 1 ? "" : "s"}`;
  const plays = totalWatches > watchedInSeason ? ` · ${totalWatches} plays` : "";
  const watched = status || (watchedInSeason
    ? `${allWatched ? `All ${watchedInSeason} Watched` : `${watchedInSeason} watched`}${plays}`
    : "");
  const mobile = [episodes, watched].filter(Boolean).join(" · ");
  return { episodes, watched, mobile: mobile ? ` · ${mobile}` : "" };
}

export function updateSeasonCardSummary(accordion, summary) {
  for (const [selector, label] of [
    [".season-row-episodes", summary.episodes],
    [".season-row-watched", summary.watched],
    [".season-row-mobile-summary", summary.mobile],
  ]) {
    const cell = accordion.querySelector(selector);
    if (cell) cell.textContent = label;
  }
}

export function showSeasonSummary(seasonNumber, seasonEpisodes, season, showTitle = "", tmdbData = null, seasonDetailsByNumber = null) {
  const watchedInSeason = seasonEpisodes.filter((episode) => episode.watched).length;
  const watchSummary = watchSummaryForRows(seasonEpisodes);
  const seasonTotal = seasonEpisodeTotal(seasonNumber, seasonEpisodes, season, seasonDetailsByNumber);
  const today = toDateInputValue(new Date());
  let nextAiring = seasonEpisodes
    .filter((episode) => !episode.watched && episode.airDate && episode.airDate >= today)
    .sort((a, b) => a.airDate.localeCompare(b.airDate) || Number(a.episodeNumber || 0) - Number(b.episodeNumber || 0))[0] || null;
  const tmdbNextEpisode = tmdbData?.next_episode_to_air;
  if (
    !nextAiring &&
    tmdbNextEpisode?.air_date &&
    tmdbNextEpisode.air_date >= today &&
    Number(tmdbNextEpisode.season_number) === Number(seasonNumber)
  ) {
    nextAiring = {
      airDate: tmdbNextEpisode.air_date,
      airTime: tmdbNextEpisode.air_time || tmdbNextEpisode.airTime || tmdbNextEpisode.airtime || "",
      episodeNumber: tmdbNextEpisode.episode_number,
    };
  }
  const nextAiringText = nextAiring
    ? `Next Airing ${formatLongAiringDate(nextAiring.airDate)} (${formatEpisodeAirtime(nextAiring, showTitle)})`
    : "";
  return { ...watchSummary, watchedInSeason, seasonTotal, nextAiring, nextAiringText };
}

export function renderEpisodeRowHtml(episode, {
  showTitle = "",
  tvSeerrTmdbId = "",
  tvSeerrStatus = {},
  savingEpisodeKeys = new Set(),
  isUnreleased = () => false,
  loading = false,
  hideSpoilers = false,
  watchHistoryLoading = false,
  seasonDataPending = false,
} = {}) {
  const isHighlighted = (Number(episode.seasonNumber) === Number(state.activeShowModalSeason))
    && (Number(episode.episodeNumber) === Number(state.activeShowModalEpisode));
  const syncStatusDotHtml = episode.watched ? renderSyncStatusDot(episode.watched) : "";
  const episodeIsUnreleased = isUnreleased(episode);
  const playHistory = actualWatchHistory(episode.watched);
  const hasWatchHistory = playHistory.length > 0;
  const episodeWatchHistoryPending = Boolean(watchHistoryLoading && episode.watched && !hasWatchHistory);
  const episodeBusy = savingEpisodeKeys.has(episode.key);
  const episodeUnwatching = Boolean(episode.watched && state.savingUnwatchIds.has(episode.watched.id));
  const episodeSyncing = isMediaSyncing(episode.watched || episode);
  const episodeTilesLoading = Boolean(loading || watchHistoryLoading || seasonDataPending);
  const episodeAvailabilityPillsHtml = episodeResolutionPillHtml(tvSeerrStatus, episode.seasonNumber, episode.episodeNumber);
  const ratingItem = {
    media_type: "episode",
    title: episode.title,
    show_title: episode.showTitle || showTitle,
    tmdb_id: episode.showTmdbId || "",
    tvdb_id: episode.showTvdbId || "",
    show_tmdb_id: episode.showTmdbId || "",
    show_tvdb_id: episode.showTvdbId || "",
    show_imdb_id: episode.showImdbId || "",
    episode_tmdb_id: episode.tmdbId || "",
    episode_tvdb_id: episode.tvdbId || "",
    episode_imdb_id: episode.imdbId || "",
    poster_url: episode.stillUrl || episode.posterUrl || "",
    overview: episode.overview,
    release_date: episode.airDate,
    season: episode.seasonNumber,
    episode: episode.episodeNumber,
  };
  const episodeActionMarkup = watchHistoryLoading || episodeIsUnreleased ? ""
    : !episode.watched
      ? episodeBusy || episodeSyncing
        ? `<button class="episode-menu-action" type="button" disabled>${episodeSyncing ? "Syncing…" : "Saving…"}</button>`
        : `<button class="episode-menu-action" type="button" data-watch-scope="episode" data-episode-key="${escapeAttribute(episode.key)}">Mark watched</button>`
      : episodeUnwatching || episodeSyncing
        ? `<button class="episode-menu-action" type="button" disabled>${episodeSyncing ? "Syncing…" : "Unwatching…"}</button>`
        : `<button class="episode-menu-action" type="button" ${episodeBusy ? "disabled" : ""} data-unwatch-id="${escapeAttribute(episode.watched.id)}" data-unwatch-kind="episode" data-unwatch-label="${escapeAttribute(`${episodeCode(episode.seasonNumber, episode.episodeNumber)} ${episode.title}`)}" data-show-title="${escapeAttribute(episode.showTitle || showTitle)}">Mark unwatched</button>`;
  return `
            <article class="immersive-episode-row ${episode.watched ? "is-watched" : ""} ${episodeIsUnreleased ? "is-unreleased" : ""} ${isHighlighted ? "is-highlighted" : ""} ${(episodeBusy || episodeUnwatching || episodeSyncing) ? "is-saving" : ""} ${episodeTilesLoading ? "is-loading-data" : ""}" ${isHighlighted ? 'id="highlightedEpisode"' : ""} ${episodeTilesLoading || episodeSyncing ? 'aria-busy="true"' : ""} data-immersive-episode-key="${escapeAttribute(episode.key)}" data-immersive-episode-num="${episode.episodeNumber}" data-immersive-season-num="${episode.seasonNumber}">
              <div class="episode-thumb-wrap">
                ${episodeThumbMarkup(episode, hideSpoilers)}
                ${episodeCardMenuHtml(episode, playHistory.filter(isWatchedHistoryAction), personalEpisodeRatingButtonHtml(ratingItem), episodeActionMarkup + (episodeIsUnreleased ? "" : reportEpisodeHtml(tvSeerrStatus, tvSeerrTmdbId, episode.seasonNumber, episode.episodeNumber)))}
                ${(episodeBusy || episodeUnwatching || episodeSyncing) ? `<span class="episode-thumb-syncing">Syncing…</span>` : ""}
              </div>
              <div class="immersive-episode-copy">
                <div class="immersive-episode-title-row">
                  <b class="immersive-episode-heading">
                    ${escapeHtml(episodeCode(episode.seasonNumber, episode.episodeNumber))} ${escapeHtml(episode.title)}
                  </b>
                  <div class="immersive-episode-availability">
                    <span class="immersive-episode-availability-pills">${syncStatusDotHtml}${episodeAvailabilityPillsHtml}</span>
                    ${personalEpisodeRatingButtonHtml(ratingItem, { displayOnly: true })}
                  </div>
                </div>
                <div class="immersive-episode-copy-wrap"><p>${escapeHtml(hideSpoilers && !episode.watched ? "Synopsis hidden to avoid spoilers." : episode.overview)}</p></div>
                ${episodeProgressBarHtml(episode)}${rewatchEpisodeSlotHtml(episode)}
                <div class="immersive-episode-meta-row">
                  <span class="immersive-episode-dates">
                    <time datetime="${escapeAttribute(episode.airDate || "")}">${escapeHtml(episodeReleaseLabel(episode.airDate))}</time>
                  </span>
                  ${episodeIsUnreleased ? `<span class="episode-resolution">Not yet released</span>` : ""}
                </div>
                ${hasWatchHistory ? episodeWatchHistoryHtml(episode.watched) : episodeWatchHistoryPending ? episodeWatchHistoryLoadingHtml() : ""}
              </div>
            </article>
          `;
}

export function renderSeasonPanelHtml(seasonNumber, seasonRecord, episodeRows, showTitle, tmdbData, seasonDetailsByNumber, tvSeerrTmdbId, tvSeerrStatus, savingEpisodeKeys, isUnreleased, loading, hideSpoilers, watchHistoryLoading) {
  if (!seasonRecord) return "";
  // This season's own episode data hasn't come back yet (it's fetched lazily,
  // one season at a time, once expanded - see hydrateMissingSeasonDetails).
  // Distinguishing this from "loading" (the whole show is still bootstrapping)
  // matters for the empty-state message below: without it, a season with no
  // locally-watched episodes yet would wrongly claim to have none at all
  // while its real episode list is still in flight.
  const seasonDataPending = !loading && Boolean(showSeasonLookupId(tmdbData)) && !seasonDetailsByNumber?.has(Number(seasonNumber));
  const seasonEpisodes = episodeRows
    .filter((episode) => episode.seasonNumber === seasonNumber)
    .sort((a, b) => Number(a.episodeNumber || 0) - Number(b.episodeNumber || 0));
  const seasonUnwatched = seasonEpisodes.filter((episode) => !episode.watched && !isUnreleased(episode));
  const seasonUnreleased = seasonEpisodes.filter((episode) => !episode.watched && isUnreleased(episode));
  const seasonSummary = showSeasonSummary(seasonNumber, seasonEpisodes, seasonRecord, showTitle, tmdbData, seasonDetailsByNumber);
  const seasonSeerrControls = renderSeasonSeerrControls(tvSeerrTmdbId, seasonNumber, tvSeerrStatus);
  const seasonWatchCount = seasonSummary.totalWatches > seasonSummary.watchedInSeason
    ? ` · ${seasonSummary.totalWatches} actual watches`
    : "";
  const seasonRemoving = seasonEpisodes.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
  // A season/show-scope action's episodes/resyncEpisodes cover every episode in
  // its scope, so "does any episode in this season overlap an in-flight
  // action" is enough to know the season (or the whole show) is mid-sync -
  // other seasons stay clickable in the meantime.
  const seasonBusy = hasSavingWatchActionForShow(showTitle, seasonNumber)
    || seasonEpisodes.some((episode) => savingEpisodeKeys.has(episode.key));
  const seasonSyncing = seasonEpisodes.some((episode) => isMediaSyncing(episode.watched || episode));
  const episodeTilesLoading = Boolean(loading || watchHistoryLoading || seasonDataPending);
  const seasonFullyWatched = !seasonRemoving
    && seasonSummary.seasonTotal > 0
    && seasonSummary.watchedInSeason >= seasonSummary.seasonTotal;
  const seasonActionControlsHtml = `
          ${seasonSeerrControls}
          ${watchHistoryLoading ? "" : `
          ${seasonSummary.watchedInSeason ? `<button class="action-pill" type="button" data-edit-season-date="${seasonNumber}" ${(seasonBusy || seasonRemoving || seasonSyncing) ? "disabled" : ""}>Edit season date</button>` : ""}
          <button class="action-pill" type="button" data-watch-scope="season" data-season-number="${seasonNumber}" ${(seasonEpisodes.length && !seasonBusy && !seasonRemoving && !seasonSyncing) ? "" : "disabled"}
            title="${seasonUnreleased.length ? "Some episodes are unreleased and will require confirmation" : seasonUnwatched.length ? "" : "Re-push this season's watched state to Plex, Emby, Jellyfin & Trakt"}">
            ${seasonSyncing ? "Syncing…" : seasonBusy ? "Saving…" : seasonUnwatched.length || seasonUnreleased.length ? "Mark season watched" : "Resync season"}
          </button>${seasonUnwatchButtonHtml(seasonEpisodes.filter((episode) => episode.watched).map((episode) => episode.watched.id), seasonNumber, showTitle, seasonBusy || seasonSyncing, seasonRemoving)}${rewatchSeasonSlotHtml(seasonNumber)}`}${reportSeasonHtml(tvSeerrStatus, tvSeerrTmdbId, seasonNumber)}`;
  return `
    <section class="show-season-block" id="showSeason${seasonNumber}">
      <div class="show-season-head">
        <div class="show-season-summary">
          <span class="show-season-label${seasonFullyWatched ? " is-complete" : ""}">${seasonRemoving ? "Removing…" : `${seasonSummary.watchedInSeason} of ${seasonSummary.seasonTotal || "?"} episodes watched${seasonWatchCount}`}</span>
          ${seasonDataPending && seasonEpisodes.length ? `<span class="card-status-text"><span class="empty-log-spinner empty-log-spinner--inline" aria-hidden="true"></span>Loading more episodes...</span>` : ""}
          <details class="season-mobile-action-menu">
            <summary class="season-mobile-action-trigger">Season options</summary>
            <div class="season-mobile-action-controls">${seasonActionControlsHtml}</div>
          </details>
        </div>
        <div class="season-desktop-action-controls">${seasonActionControlsHtml}</div>
      </div>
      <div class="show-episode-list">
        ${seasonEpisodes.length ? seasonEpisodes.map((episode) => renderEpisodeRowHtml(episode, {
          showTitle,
          tvSeerrTmdbId,
          tvSeerrStatus,
          savingEpisodeKeys,
          isUnreleased,
          loading,
          hideSpoilers,
          watchHistoryLoading,
          seasonDataPending,
        })).join("") : (loading || seasonDataPending)
    ? `<div class="empty-log empty-log--loading"><span class="empty-log-spinner" aria-hidden="true"></span><div><b>Loading episodes…</b><span>Fetching this season's episode details.</span></div></div>`
    : `<div class="empty-log"><b>No episode rows yet</b><span>No episodes are available for this season yet.</span></div>`}
      </div>${episodeReviewNoticeHtml(episodeRows.needsReview?.get(Number(seasonNumber)))}
    </section>
  `;
}
