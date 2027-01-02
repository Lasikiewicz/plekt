import { state, elements } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, sanitizeTitle, safeCssBackgroundUrl, slug, showTitleFrom, formatDate, formatTmdbDate, seasonLabel, formatSeasonTitle, tvShowTmdbHref, tvShowTvdbHref, isDemoMode, isStackedDetail } from "./utils.js?v=2.8.0.0.12";
import { posterUrlFor, tmdbImage, tmdbPoster, bestTmdbLogo, proxiedArtworkUrl, hydratePosters, seasonPosterFitAttribute } from "./images.js?v=2.8.0.0.12";
import { isMediaSyncing, mediaSyncNoticeHtml } from "./sync.js?v=2.8.0.0.12";
import { mergeShowDetail, loadShowDetail, seasonsFromShowRecord, representativeEpisode, tmdbLookupIdsFromShow, syncInlineMediaDetailHeading, cachedShowDetail, rememberShowDetail, cachedShowDetailMiss, rememberShowDetailMiss } from "./explorer.js?v=2.8.0.0.12";
import { fetchTmdbDetails, fetchPageMetadata, enrichPageMetadata, mediaPageCardMetadata, anidbDisplayTitle, anidbAttributionHtml } from "./tmdb.js?v=2.8.0.0.12";
import { renderWatchDatePrompt, showUnwatchButtonHtml, savingEpisodeKeysForShow, hasSavingWatchActionForShow } from "./watch-action.js?v=2.8.0.0.12";
import { authHeaders, setMessage, syncPageTopbar, mediaDetailRoot, mediaDetailLoaderHtml, setMediaDetailActions, mediaInfoActionHtml, mediaForceSyncActionHtml, mediaToolsActionHtml, setMediaInfoContext, prepareInlineMediaDetail, bumpMediaRenderToken, currentMediaRenderToken } from "./media-detail-context.js?v=2.8.0.0.12";
import { personalRatingPillHtml, personalMediaActionsHtml } from "./personal-media.js?v=2.8.0.0.12";
import { droppedTitleActionHtml } from "./dropped-titles.js?v=2.8.0.0.12";
import { upNextShowActionHtml } from "./up-next-shared.js?v=2.8.0.0.12";
import { rewatchHeaderSlotHtml, rewatchSeasonSlotHtml, rewatchToolsSlotHtml } from "./rewatch-dialog.js?v=2.8.0.0.12";
import { episodeOrderButtonHtml } from "./episode-order.js?v=2.8.0.0.12";
import { renderCastSection, renderTrailersSection, renderReviewsSection, renderRelatedShowsSection, renderMediaFacts, renderMediaImagesSection, renderExternalRatingPills, ratingPillHtml, hydrateMediaAppLinks, mediaAppLinksHtml, markDetailPrimaryReady, applyMobileHeroLayout, tvSeasonAvailability } from "./media-detail-shared.js?v=2.8.0.0.12";
import { refreshSeerrStatus, renderSeerrRequestPill } from "./seerr-requests.js?v=2.8.0.0.12";
import { nextSeasonSlotHtml } from "./next-season-offers.js?v=2.8.0.0.12";
import { emptySeasonTileHtml } from "./season-empty-tile.js?v=2.8.0.0.12";
import { scrollSeasonAccordionIntoView, positionSeasonDetails, showSeasonLookupId, watchedEpisodesByKey, watchSummaryForRows, ensurePlaybackProgressLoaded, buildShowEpisodeRows, showModalStatus, patchShowModalDom, seasonEpisodeTotal, seasonCardSummary, showSeasonSummary, renderSeasonPanelHtml } from "./show-seasons.js?v=2.8.0.0.12";
import { hydrateMissingSeasonDetails, hydrateAllSeasonEpisodeDetails, hydrateShowForWatch, mergeShowWithLoadedHistory, fallbackSeasonList } from "./show-metadata.js?v=2.8.0.0.12";

export { scrollSeasonAccordionIntoView, positionSeasonDetails, showSeasonLookupId } from "./show-seasons.js?v=2.8.0.0.12";
export { syncShowModalWatchActionControls, patchShowModalEpisodesSavingState, patchShowModalEpisodeFromLive } from "./show-live-updates.js?v=2.8.0.0.12";
export { mergeShowWithLoadedHistory };

export function ensureAllShowEpisodeDetailsForWatch() {
  return hydrateShowForWatch(renderShowModalContent);
}

// Season posters saved in Edit Images (season-posters-panel.js), keyed by show
// identity, so the season rows show the same poster the user picked.
const _savedSeasonPosters = new Map();

function savedSeasonPosterKey(tmdbId, tvdbId) {
  if (tmdbId) return `tmdb:${tmdbId}`;
  return tvdbId ? `tvdb:${tvdbId}` : "";
}

async function loadSavedSeasonPosters(tmdbId, tvdbId, title) {
  const key = savedSeasonPosterKey(tmdbId, tvdbId);
  if (!key || isDemoMode()) return;
  const params = new URLSearchParams();
  if (tmdbId) params.set("tmdbId", String(tmdbId));
  if (tvdbId) params.set("tvdbId", String(tvdbId));
  if (title) params.set("title", title);
  try {
    const res = await fetch(`/api/season-posters?${params}`, { headers: authHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    _savedSeasonPosters.set(key, new Map(Object.entries(data?.seasons || {}).map(([number, url]) => [Number(number), url])));
  } catch {
    // Non-admin or offline: the rows fall back to TMDB season posters.
  }
}

function canonicalizeBareShowRoute(tmdbData, title = "", seasonNumber = null, episodeNumber = null, tvdbId = "") {
  if (typeof window === "undefined" || !/^\/tvshow\/(?!tmdb\/|tvdb\/)/i.test(window.location.pathname)) return;
  const resolvedTmdbId = String(tmdbData?.id || "").trim();
  const resolvedTvdbId = String(tvdbId || tmdbData?.external_ids?.tvdb_id || "").trim();
  const showTitle = String(title || tmdbData?.name || "").trim();
  const base = resolvedTmdbId
    ? tvShowTmdbHref(resolvedTmdbId, showTitle)
    : resolvedTvdbId
      ? tvShowTvdbHref(resolvedTvdbId, showTitle)
      : "";
  if (!base) return;

  const currentHash = String(window.location.hash || "");
  const season = Number(seasonNumber);
  const episode = Number(episodeNumber);
  const hash = currentHash || (Number.isInteger(season) && season >= 0
    ? `#season${season}${Number.isInteger(episode) && episode >= 1 ? `ep${episode}` : ""}`
    : "");
  const nextUrl = `${base}${hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== currentUrl) window.history.replaceState({}, document.title, nextUrl);
}

function identifiableShowTitleFromRow(row, historyId = "") {
  const parsed = showTitleFrom(row?.show_title || row?.grandparent_title || row?.series_title || row?.title || "");
  if (parsed && !/^plex:\/\//i.test(parsed) && !/^unknown show$/i.test(parsed)) return parsed;
  const raw = String(row?.show_title || row?.title || "").trim();
  const plexSeason = raw.match(/^plex:\/\/season\/([^/?#]+)/i);
  if (plexSeason) return `Unmatched Plex show (${plexSeason[1]})`;
  if (raw && !/^plex:\/\//i.test(raw) && !/^unknown show$/i.test(raw)) return raw;
  return historyId ? `Unmatched show (${historyId.slice(0, 8)})` : "Unmatched show";
}

function isUnmatchedShowTitle(title = "") {
  const value = String(title || "").trim();
  return !value || /^unknown show$/i.test(value) || /^unmatched(?:\s+plex)?\s+show\b/i.test(value);
}

// A history row only needs the orphan shell treatment when its own show
// identity cannot be resolved at all - not merely when it names a different
// show than the one requested. A stale/leftover historyId (e.g. carried over
// from whatever show was open before a link that doesn't specify its own,
// like a global search result) can point at a row for a perfectly real,
// different show; treating that mismatch as "unresolved" would swap the
// requested show out for that unrelated one instead of just ignoring the
// stale id and loading the requested show normally.
function historyRowShowIsUnresolved(row) {
  const parsed = showTitleFrom(row?.show_title || row?.grandparent_title || row?.series_title || row?.title || "");
  return isUnmatchedShowTitle(parsed) || /^plex:\/\//i.test(parsed);
}

function localShowSeedForTmdbId(tmdbId) {
  const requestedId = String(tmdbId || "");
  if (!requestedId) return null;
  const show = (state.showsRaw || []).find((entry) => String(entry.tmdb_id || "") === requestedId);
  if (show) return show;

  const rows = [
    ...(Array.isArray(state.upNextItems) ? state.upNextItems : []),
    ...(Array.isArray(state.history) ? state.history : []),
    ...(Array.isArray(state.partWatchedRaw) ? state.partWatchedRaw : []),
    ...(Array.isArray(state.historyViewRaw) ? state.historyViewRaw : []),
  ];
  const row = rows.find((entry) => (
    entry?.media_type === "episode"
      && String(entry.show_tmdb_id || "") === requestedId
  ));
  if (!row) return null;
  const title = row.show_title || showTitleFrom(row.title || "");
  return {
    title,
    tmdb_id: row.show_tmdb_id || "",
    tvdb_id: row.show_tvdb_id || "",
    imdb_id: row.show_imdb_id || "",
    episodes: [row],
    episode_count: 1,
    season_count: row.season == null ? 0 : 1,
  };
}

function localShowSeedForTvdbId(tvdbId) {
  const requestedId = String(tvdbId || "");
  if (!requestedId) return null;
  const show = (state.showsRaw || []).find((entry) => String(entry.tvdb_id || "") === requestedId);
  if (show) return show;

  const rows = [
    ...(Array.isArray(state.upNextItems) ? state.upNextItems : []),
    ...(Array.isArray(state.history) ? state.history : []),
    ...(Array.isArray(state.partWatchedRaw) ? state.partWatchedRaw : []),
    ...(Array.isArray(state.historyViewRaw) ? state.historyViewRaw : []),
  ];
  const row = rows.find((entry) => (
    entry?.media_type === "episode"
      && String(entry.show_tvdb_id || "") === requestedId
  ));
  if (!row) return null;
  const title = row.show_title || showTitleFrom(row.title || "");
  return {
    title,
    tvdb_id: row.show_tvdb_id || "",
    tmdb_id: row.show_tmdb_id || "",
    imdb_id: row.show_imdb_id || "",
    episodes: [row],
    episode_count: 1,
    season_count: row.season == null ? 0 : 1,
  };
}

async function fetchCanonicalShow(identity) {
  const alreadyResolved = cachedShowDetail(identity);
  if (alreadyResolved) return alreadyResolved;
  if (cachedShowDetailMiss(identity)) return null;
  const params = new URLSearchParams();
  if (identity.tmdb_id) params.set("tmdbId", identity.tmdb_id);
  if (identity.tvdb_id) params.set("tvdbId", identity.tvdb_id);
  try {
    const response = await fetch(`/api/show?${params}`, { headers: authHeaders(), cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (response.status === 404) {
      rememberShowDetailMiss(identity);
      return null;
    }
    if (response.ok) {
      const body = await response.json();
      if (body.show) return rememberShowDetail(body.show);
    }
  } catch { /* Keep watch history pending when the lookup could not be confirmed. */ }
  return undefined;
}

function paintShowSeed(seed, renderToken, metadata = null, pending = true) {
  const current = state.activeShowRenderContext;
  if (!seed || currentMediaRenderToken() !== renderToken || (current?.renderToken === renderToken && current.tmdbData?.seasons)) return;
  state.activeShowModalKey = slug(seed.title);
  state.activeShowModalTitle = seed.title;
  renderShowModalContent(seed, {
    activeSeasonNum: state.activeShowModalSeason, tmdbData: metadata, loading: true,
    watchHistoryLoading: pending, tmdbOnly: !seed.episodes?.length, patchExisting: Boolean(mediaDetailRoot().querySelector(".media-detail-page")),
  });
}

export async function openShowImmersiveModalByTitle(showTitle, seedEpisode = null, requestedSeason = null) {
  const normalizedTitle = showTitleFrom(showTitle);
  const showKey = slug(normalizedTitle);
  state.activeShowModalKey = showKey;
  state.activeShowModalSeason = requestedSeason;

  let show = state.showsRaw.find((entry) => slug(entry.title) === showKey);
  if (!show && seedEpisode) {
    show = {
      title: normalizedTitle,
      episode_count: 1,
      season_count: seedEpisode.season != null ? 1 : 0,
      latest_watched_at: seedEpisode.watched_at,
      earliest_watched_at: seedEpisode.watched_at,
      // Episode-level ids belong to the episode row, not the series route.
      tmdb_id: seedEpisode.show_tmdb_id || null,
      tvdb_id: seedEpisode.show_tvdb_id || null,
      imdb_id: seedEpisode.show_imdb_id || null,
      episodes: [{ ...seedEpisode, show_title: normalizedTitle }],
    };
    state.showsRaw.push(show);
    if (state.mediaDetailInline) {
      await openShowInlineDetail(slug(show.title), requestedSeason);
    } else {
      await renderImmersiveShowModal(slug(show.title), requestedSeason);
    }
    return;
  }

  if (!state.mediaDetailInline) {
    elements.debugModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    const modalPanel = elements.debugModal.querySelector(".modal-panel");
    if (modalPanel) {
      modalPanel.classList.add("modal-panel--immersive");
    }
  }

  const root = mediaDetailRoot();
  root.innerHTML = `
    <div class="immersive-container">
      ${!state.mediaDetailInline ? '<button class="immersive-back-button" type="button">&larr; Back</button>' : ''}
      ${mediaDetailLoaderHtml("Loading show details")}
    </div>
  `;

  // Another path on this same page load may already have resolved this show
  // under a different identifier; reuse it rather than asking again.
  const resolvedFromCache = cachedShowDetail({ title: normalizedTitle });
  if (resolvedFromCache) {
    show = resolvedFromCache;
  } else if (!cachedShowDetailMiss({ title: normalizedTitle })) {
    try {
      const response = await fetch(`/api/show?title=${encodeURIComponent(normalizedTitle)}`, { headers: authHeaders(), cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.show) {
        mergeShowDetail(body.show);
        show = rememberShowDetail(body.show);
      } else if (response.status === 404 || !body.show) {
        rememberShowDetailMiss({ title: normalizedTitle });
      }
    } catch (error) {
      console.error("Failed to fetch show details by title", error);
    }
  }

  const isModalOpen = state.mediaDetailInline || !elements.debugModal.classList.contains("hidden");
  if (show && state.activeShowModalKey === showKey && isModalOpen) {
    if (state.mediaDetailInline) {
      await openShowInlineDetail(slug(show.title), requestedSeason || state.activeShowModalSeason);
    } else {
      await renderImmersiveShowModal(slug(show.title), requestedSeason || state.activeShowModalSeason);
    }
  } else if (!show && state.activeShowModalKey === showKey && isModalOpen) {
    root.innerHTML = `
      <div class="immersive-container">
        ${!state.mediaDetailInline ? '<button class="immersive-back-button" type="button">&larr; Back</button>' : ''}
        <div style="display: flex; justify-content: center; align-items: center; min-height: 200px; flex-direction: column; gap: var(--space-2);">
          <span style="color: var(--red); font-size: 1.1rem; font-weight: bold;">Show not found</span>
          <span style="color: var(--muted); font-size: 0.9rem;">Could not locate this TV series in the archive.</span>
        </div>
      </div>
    `;
  }
}

export async function openShowInlineDetail(showKey, activeSeasonNum = null, activeEpisodeNum = null, historyId = "") {
  prepareInlineMediaDetail("shows");
  await renderImmersiveShowModal(showKey, activeSeasonNum, activeEpisodeNum, historyId);
}

async function fetchShowImdbPillHtml(show = {}, tmdbData = null, requestStillCurrent = () => true) {
  const showImdbId = show.imdb_id || tmdbData?.external_ids?.imdb_id || "";
  if (!showImdbId) return "";
  const fallbackPill = () => ratingPillHtml({
    label: "IMDb",
    value: "",
    href: `https://www.imdb.com/title/${escapeAttribute(showImdbId)}`,
    title: "Open this title on IMDb",
  });
  if (!state.savedConfig?.omdb?.configured) return fallbackPill();

  const omdbRes = await fetch(`/api/omdb-rating?imdbId=${encodeURIComponent(showImdbId)}`, { headers: authHeaders() }).catch(() => null);
  if (!requestStillCurrent()) return "";
  if (!omdbRes?.ok) return fallbackPill();

  const omdbData = await omdbRes.json().catch(() => null);
  if (!requestStillCurrent()) return "";
  if (!omdbData?.imdbRating) return fallbackPill();

  return ratingPillHtml({
    label: "IMDb",
    value: `${Math.round(parseFloat(omdbData.imdbRating) * 10)}%`,
    href: `https://www.imdb.com/title/${escapeAttribute(showImdbId)}`,
    title: `IMDb rating: ${omdbData.imdbRating}/10`,
  });
}

export async function openShowImmersiveModalByTmdbId(tmdbId) {
  const renderToken = bumpMediaRenderToken();
  state.showModalRequestToken += 1;
  setMediaDetailActions("");
  state.activeShowTmdbId = String(tmdbId);
  const initialLocalSeed = localShowSeedForTmdbId(tmdbId);
  const lookupIds = tmdbLookupIdsFromShow(initialLocalSeed || {});
  // A TMDB URL can outlive a Fix Match rematch. When the local row has an
  // explicit TVDB identity, resolve through TVDB first instead of letting the
  // decorative/stale TMDB route select a same-title show. This also repairs
  // bookmarked legacy links without requiring the user to edit the URL
  // manually. The resolved metadata still supplies the TMDB id for artwork,
  // Seerr and external links, while the URL remains anchored to the
  // authoritative TVDB series id.
  if (lookupIds.tvdbId) {
    await openShowImmersiveModalByTvdbId(lookupIds.tvdbId, initialLocalSeed);
    return;
  }
  const localDetailPromise = initialLocalSeed
    ? loadShowDetail(initialLocalSeed).catch(() => null)
    : fetchCanonicalShow({ tmdb_id: tmdbId });
  const localSeedPromise = initialLocalSeed ? Promise.resolve(initialLocalSeed) : localDetailPromise;
  state.activeShowTvdbId = null;
  syncInlineMediaDetailHeading("shows");
  if (!state.mediaDetailInline) {
    elements.debugModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    const modalPanel = elements.debugModal.querySelector(".modal-panel");
    if (modalPanel) {
      modalPanel.classList.add("modal-panel--immersive");
    }
  }
  const isAlreadyOpen = Boolean(state.activeShowRenderContext?.tmdbData?.id && String(state.activeShowRenderContext.tmdbData.id) === String(tmdbId));
  const root = mediaDetailRoot();
  if (!isAlreadyOpen) {
    root.innerHTML = `
      <div class="immersive-container">
        ${mediaDetailLoaderHtml("Loading TV show details")}
      </div>
    `;
  }

  const card = mediaPageCardMetadata("tv", tmdbId);
  paintShowSeed(initialLocalSeed || (card && { title: card.name || card.title, tmdb_id: tmdbId }), renderToken, card);
  localDetailPromise.then((local) => paintShowSeed(local, renderToken, card, false));
  state.activeShowTvdbId = lookupIds.tvdbId || null;
  const title = initialLocalSeed?.title || card?.name || card?.title || "";
  let tmdbData = await fetchPageMetadata("tv", tmdbId, title, lookupIds);
  if (currentMediaRenderToken() !== renderToken) return;
  if (!tmdbData) {
    // The stored TMDB ID may not map to a valid show (e.g. episode-level ID from
    // Plex, or a show not yet indexed). Fall back to a title search using the
    // matching now-playing session title so first-watch shows still load.
    const matchingSession = state.activeSessions.find(
      (s) => String(s.ids?.tmdb || "") === String(tmdbId)
    );
    if (matchingSession) {
      const fallbackTitle = showTitleFrom(
        matchingSession.showTitle || matchingSession.show_title || matchingSession.title || ""
      );
      if (fallbackTitle) tmdbData = await fetchPageMetadata("tv", null, fallbackTitle);
      if (currentMediaRenderToken() !== renderToken) return;
    }
  }
  if (!tmdbData) {
    // A legacy or incorrect TMDB id should not make a locally watched show
    // unreachable. Fall back to the local library record so the episode
    // history remains visible and the user can use Fix Match to repair the
    // identity that caused the lookup to fail.
    const localSeed = await localSeedPromise.catch(() => null);
    if (currentMediaRenderToken() !== renderToken) return;
    let fallbackShow = localSeed || state.showsRaw.find((show) => String(show.tmdb_id || "") === String(tmdbId));
    if (!fallbackShow) {
      const matchingRows = (state.history || []).filter((row) => (
        row.media_type === "episode" && String(row.tmdb_id || "") === String(tmdbId)
      ));
      const firstRow = matchingRows[0];
      if (firstRow) {
        const title = firstRow.show_title || showTitleFrom(firstRow.title) || "Unknown Show";
        fallbackShow = {
          title,
          tmdb_id: firstRow.show_tmdb_id || "",
          tvdb_id: firstRow.show_tvdb_id || "",
          imdb_id: firstRow.show_imdb_id || "",
          episodes: matchingRows,
          episode_count: matchingRows.length,
          season_count: new Set(matchingRows.map((row) => row.season).filter((value) => value != null)).size,
        };
      }
    }

    if (fallbackShow) {
      const detailedShow = await localDetailPromise.catch(() => null) || await loadShowDetail(fallbackShow).catch(() => null);
      if (currentMediaRenderToken() !== renderToken) return;
      const localShow = detailedShow || fallbackShow;
      const localShowKey = slug(localShow.title);
      state.activeShowModalKey = localShowKey;
      state.activeShowModalTitle = localShow.title;
      state.activeShowTmdbId = String(localShow.tmdb_id || tmdbId);
      renderShowModalContent(localShow, {
        activeSeasonNum: state.activeShowModalSeason,
        tmdbData: null,
        seasonDetailsByNumber: new Map(),
        loading: false,
        watchHistoryLoading: false,
        patchExisting: Boolean(root.querySelector(".media-detail-page")),
      });
      return;
    }

    root.innerHTML = `
      <div class="immersive-container">
        <div style="display: flex; justify-content: center; align-items: center; min-height: 200px; flex-direction: column; gap: var(--space-2);">
          <span style="color: var(--red); font-size: 1.1rem; font-weight: bold;">Could not load TV show details</span>
          <span style="color: var(--muted); font-size: 0.9rem;">Please check your TMDB API Key in Settings.</span>
        </div>
      </div>
    `;
    return;
  }
  canonicalizeBareShowRoute(
    tmdbData,
    initialLocalSeed?.title || tmdbData.name || "",
    state.activeShowModalSeason,
    state.activeShowModalEpisode,
    tmdbData.external_ids?.tvdb_id,
  );
  await renderShowDetailFromMetadata(tmdbData, renderToken, localDetailPromise, [tmdbId, title, lookupIds]);
}

// Each hydration patches the current render context so out-of-order responses
// retain the watch rows, season selection, playback and artwork already shown.
async function renderShowDetailFromMetadata(tmdbData, renderToken, localShowPromise = null, lookup = []) {
  if (tmdbData?.id) state.activeShowTmdbId = String(tmdbData.id);
  const title = tmdbData.name || "Untitled TV Show";
  const tvdbId = String(tmdbData.external_ids?.tvdb_id || state.activeShowTvdbId || "");
  state.activeShowModalTitle = title;
  syncPageTopbar();
  const matches = (show) => (tmdbData.id && String(show.tmdb_id || "") === String(tmdbData.id))
    || (tvdbId && String(show.tvdb_id || "") === tvdbId);
  const current = state.activeShowRenderContext;
  const seed = state.showsRaw.find(matches) || (current?.renderToken === renderToken && current.show && matches(current.show) ? current.show : null);
  const show = seed || {
    title, tmdb_id: tmdbData.id || "", tvdb_id: tvdbId, episodes: [],
    ...(tmdbData.episode_order && tmdbData.episode_order !== "official" ? {
      episode_order: tmdbData.episode_order, episode_order_label: tmdbData.episode_order_label || "",
      season_numbering: { source: tmdbData.episode_order, translate: true, ready: true, pairs: {} },
    } : {}),
  };
  const stillCurrent = () => currentMediaRenderToken() === renderToken;
  const patch = (makeChange) => {
    const active = state.activeShowRenderContext;
    if (!stillCurrent() || active?.renderToken !== renderToken) return;
    const next = makeChange(active);
    renderShowModalContent(next.show, { ...next, activeSeasonNum: state.activeShowModalSeason, patchExisting: true });
  };

  renderShowModalContent(show, {
    activeSeasonNum: state.activeShowModalSeason, tmdbData, watchHistoryLoading: true,
    tmdbOnly: !seed,
    patchExisting: Boolean(mediaDetailRoot().querySelector(".media-detail-page")),
  });

  ensurePlaybackProgressLoaded().then(() => patch((active) => active)).catch(() => {});
  loadSavedSeasonPosters(String(tmdbData.id || ""), tvdbId, title).then(() => patch((active) => active)).catch(() => {});
  fetchShowImdbPillHtml(show, tmdbData, stillCurrent).then((imdbPillHtml) => {
    if (imdbPillHtml) patch((active) => ({ ...active, imdbPillHtml }));
  }).catch(() => {});
  enrichPageMetadata(tmdbData, "tv", ...lookup).then((details) => {
    if (!details || !stillCurrent()) return;
    if (details.id) state.activeShowTmdbId = String(details.id);
    patch((active) => ({ ...active, tmdbData: details }));
  }).catch(() => {});

  let local = await (localShowPromise || Promise.resolve(undefined));
  if (!stillCurrent()) return;
  const [requestedTmdbId, , requestedIds] = lookup;
  const corrected = (!requestedIds?.tvdbId && tvdbId) || (tmdbData.id && String(requestedTmdbId || "") !== String(tmdbData.id));
  if (!local && (corrected || !localShowPromise)) {
    const identity = tvdbId ? { tvdb_id: tvdbId } : { tmdb_id: tmdbData.id };
    local = await fetchCanonicalShow(identity);
  }
  if (!stillCurrent()) return;
  if (local !== undefined) patch((active) => ({ ...active, show: local || active.show, watchHistoryLoading: false, tmdbOnly: !local && active.tmdbOnly }));
}

// Series that TMDB has no record of are reached by TVDB id instead. If the
// resolved document turns out to carry a TMDB id after all, rendering it sets
// state.activeShowTmdbId, and the TMDB route wins from that point on.
// `knownShow` is the library show the caller already found. The id can be an
// episode's own, which finds no show in the library.
export async function openShowImmersiveModalByTvdbId(tvdbId, knownShow = null) {
  const renderToken = bumpMediaRenderToken();
  state.showModalRequestToken += 1;
  setMediaDetailActions("");
  state.activeShowTmdbId = null;
  state.activeShowTvdbId = String(tvdbId);
  syncInlineMediaDetailHeading("shows");
  if (!state.mediaDetailInline) {
    elements.debugModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    const modalPanel = elements.debugModal.querySelector(".modal-panel");
    if (modalPanel) {
      modalPanel.classList.add("modal-panel--immersive");
    }
  }
  const isAlreadyOpen = Boolean(state.activeShowRenderContext?.tmdbData?.external_ids?.tvdb_id && String(state.activeShowRenderContext.tmdbData.external_ids.tvdb_id) === String(tvdbId));
  const root = mediaDetailRoot();
  if (!isAlreadyOpen) {
    root.innerHTML = `
      <div class="immersive-container">
        ${mediaDetailLoaderHtml("Loading TV show details")}
      </div>
    `;
  }

  const initialLocalSeed = localShowSeedForTvdbId(tvdbId) || knownShow;
  const localDetailPromise = initialLocalSeed
    ? loadShowDetail(initialLocalSeed).catch(() => null)
    : fetchCanonicalShow({ tvdb_id: tvdbId });
  paintShowSeed(initialLocalSeed, renderToken);
  localDetailPromise.then((local) => paintShowSeed(local, renderToken, null, false));
  const title = initialLocalSeed?.title || "";
  const tmdbData = await fetchPageMetadata("tv", null, title, { tvdbId });
  if (currentMediaRenderToken() !== renderToken) return;
  if (!tmdbData) {
    const localShow = await localDetailPromise.catch(() => null);
    if (currentMediaRenderToken() !== renderToken) return;
    if (localShow) {
      state.activeShowModalKey = slug(localShow.title);
      state.activeShowModalTitle = localShow.title;
      renderShowModalContent(localShow, {
        activeSeasonNum: state.activeShowModalSeason,
        tmdbData: null,
        seasonDetailsByNumber: new Map(),
        loading: false,
        watchHistoryLoading: false,
        patchExisting: Boolean(root.querySelector(".media-detail-page")),
      });
      return;
    }
    root.innerHTML = `
      <div class="immersive-container">
        <div style="display: flex; justify-content: center; align-items: center; min-height: 200px; flex-direction: column; gap: var(--space-2);">
          <span style="color: var(--red); font-size: 1.1rem; font-weight: bold;">Could not load TV show details</span>
          <span style="color: var(--muted); font-size: 0.9rem;">TVDB did not return a series for this ID.</span>
        </div>
      </div>
    `;
    return;
  }
  canonicalizeBareShowRoute(
    tmdbData,
    initialLocalSeed?.title || tmdbData.name || "",
    state.activeShowModalSeason,
    state.activeShowModalEpisode,
    tvdbId,
  );
  await renderShowDetailFromMetadata(tmdbData, renderToken, localDetailPromise, [null, title, { tvdbId }]);
}

function applyMobileShowHeroLayout(root) {
  if (typeof window === "undefined" || !isStackedDetail()) return;
  applyMobileHeroLayout(root);
  const page = root.querySelector(".media-detail-show-page");
  if (!page) return;

  // Mobile Season Poster Strip: oldest season first (Season 1, 2, ... N), Specials last
  const seasonCards = page.querySelector(".season-accordion-cards");
  if (seasonCards && !seasonCards.dataset.mobileOldestFirst) {
    seasonCards.dataset.mobileOldestFirst = "1";
    const cards = [...seasonCards.children];
    const regular = [];
    const specials = [];
    for (const card of cards) {
      const label = card.querySelector("strong")?.textContent?.trim() || "";
      if (/^specials$/i.test(label)) specials.push(card);
      else regular.push(card);
    }
    regular.sort((a, b) => {
      const na = parseInt(a.querySelector("strong")?.textContent?.match(/\d+/)?.[0] ?? "0", 10);
      const nb = parseInt(b.querySelector("strong")?.textContent?.match(/\d+/)?.[0] ?? "0", 10);
      return na - nb;
    });
    seasonCards.replaceChildren(...regular, ...specials);
  }

  // Option B: add crisp top-right corner ✓ (watched) or X/Y count pill (in-progress) on mobile season posters
  if (seasonCards) {
    for (const btn of seasonCards.querySelectorAll(".season-accordion-trigger")) {
      if (btn.querySelector(".mobile-season-watch-badge")) continue;
      const text = `${btn.querySelector(".season-row-episodes")?.textContent || ""} ${btn.querySelector(".season-row-watched")?.textContent || ""} ${btn.querySelector(".season-row-mobile-summary")?.textContent || ""}`.replace(/\s+/g, " ").trim();
      const allMatch = text.match(/all\s+\d+\s+watched/i);
      const fracMatch = text.match(/(\d+)\s*(?:of|\/)\s*(\d+)/i);
      const epWatchedMatch = text.match(/(\d+)\s+episodes?\b[^0-9]*(\d+)\s+watched/i);
      let badge = null;
      if (allMatch) {
        badge = document.createElement("span");
        badge.className = "mobile-season-watch-badge mobile-season-watch-badge--done";
        badge.setAttribute("aria-label", "Watched");
        badge.textContent = "✓";
      } else if (fracMatch || epWatchedMatch) {
        const done = fracMatch ? Number(fracMatch[1]) : Number(epWatchedMatch[2]);
        const total = fracMatch ? Number(fracMatch[2]) : Number(epWatchedMatch[1]);
        if (total > 0 && done >= total) {
          badge = document.createElement("span");
          badge.className = "mobile-season-watch-badge mobile-season-watch-badge--done";
          badge.setAttribute("aria-label", "Watched");
          badge.textContent = "✓";
        } else if (done > 0 && total > 0) {
          badge = document.createElement("span");
          badge.className = "mobile-season-watch-badge mobile-season-watch-badge--partial";
          badge.setAttribute("aria-label", `${done} of ${total} watched`);
          badge.textContent = `${done}/${total}`;
        }
      }
      if (badge) btn.appendChild(badge);
    }
  }

  // Keep the active season poster and highlighted episode centered in their mobile carousels
  const activeSeasonBtn = page.querySelector(".season-accordion-trigger[aria-expanded='true']");
  const highlightedEp = page.querySelector("#highlightedEpisode, .immersive-episode-row.is-highlighted");
  if (activeSeasonBtn || highlightedEp) {
    requestAnimationFrame(() => {
      if (activeSeasonBtn && seasonCards && seasonCards.scrollWidth > seasonCards.clientWidth) {
        activeSeasonBtn.closest("article, .season-accordion")?.scrollIntoView({ behavior: "instant", inline: "center", block: "nearest" });
      }
      const epList = highlightedEp?.closest(".show-episode-list");
      if (highlightedEp && epList && epList.scrollWidth > epList.clientWidth) {
        highlightedEp.scrollIntoView({ behavior: "instant", inline: "center", block: "nearest" });
      }
    });
  }
}

export function renderShowModalContent(show, {
  activeSeasonNum = null,
  selectLatestSeason = state.activeShowRenderContext?.renderToken !== currentMediaRenderToken()
    || state.activeShowRenderContext?.selectLatestSeason === true,
  tmdbData = null,
  seasonDetailsByNumber = new Map(),
  loading = false,
  watchHistoryLoading = false,
  tmdbOnly = false,
  imdbPillHtml = "",
  patchExisting = false,
} = {}) {
  const root = mediaDetailRoot();
  show = mergeShowWithLoadedHistory(show);
  const seasonsMap = seasonsFromShowRecord(show);
  const showTitle = sanitizeTitle(show.title) || "Unknown Show";
  // Any episode key covered by an in-flight watch action for this show - a
  // season/show-scope action's episodes/resyncEpisodes already cover every
  // episode in its scope. The action-level check below keeps the show/season
  // controls busy even after individual SSE rows have cleared their own
  // Saving state; per-episode buttons narrow it to the remaining keys.
  const savingEpisodeKeys = savingEpisodeKeysForShow(showTitle);
  const isShowBusy = savingEpisodeKeys.size > 0 || hasSavingWatchActionForShow(showTitle);
  const isUnmatchedShow = isUnmatchedShowTitle(showTitle);
  const orphanHistoryId = show.unmatched_history_id || "";
  // Specials (season 0) are kept in the list so they're still browsable, but
  // are excluded from the progress totals below - a "100 of 100" show isn't
  // meant to imply specials don't exist, just that they don't count toward it.
  const knownSeasonNums = new Set((tmdbData?.seasons || []).map((s) => Number(s.season_number)));
  const extraSeasons = [];
  for (const [seasonNum, epList] of seasonsMap.entries()) {
    if (!knownSeasonNums.has(seasonNum)) {
      extraSeasons.push({
        season_number: seasonNum,
        name: seasonLabel(seasonNum),
        episode_count: epList?.length || 0,
        poster_path: null,
      });
    }
  }
  const seasonsList = [...(tmdbData?.seasons?.length ? [...tmdbData.seasons, ...extraSeasons] : fallbackSeasonList(seasonsMap))]
    .sort((a, b) => Number(b.season_number) - Number(a.season_number));
  const regularSeasonsList = seasonsList.filter((season) => Number(season.season_number) > 0);
  const episodeRows = buildShowEpisodeRows(show, seasonsList, seasonDetailsByNumber, tmdbData?.id || show.tmdb_id || "", tmdbData);
  const seasonsWithEpisodes = seasonsList.filter((season) => {
    const number = Number(season.season_number);
    return seasonEpisodeTotal(number, episodeRows.filter((episode) => episode.seasonNumber === number), season, seasonDetailsByNumber) > 0;
  });
  const latestSeason = seasonsWithEpisodes.find((season) => Number(season.season_number) > 0) || seasonsWithEpisodes[0];
  // Opening the show reveals the newest season with episodes without requesting a scroll.
  // Preserve explicit season links and, after selection, the user's collapse choice.
  if (selectLatestSeason && !loading && activeSeasonNum == null && latestSeason) {
    activeSeasonNum = Number(latestSeason.season_number);
    state.activeShowModalSeason = activeSeasonNum;
  }
  if (activeSeasonNum != null) selectLatestSeason = false;
  const selectedSeason = activeSeasonNum == null ? null : Number(activeSeasonNum);
  const regularEpisodeRows = episodeRows.filter((episode) => Number(episode.seasonNumber) > 0);
  const watchedRows = regularEpisodeRows.filter((episode) => episode.watched);
  const syncingEpisodeRows = regularEpisodeRows.filter((episode) => isMediaSyncing(episode.watched || episode));
  const showSyncing = syncingEpisodeRows.length > 0;
  const showWatchSummary = watchSummaryForRows(regularEpisodeRows);
  const metadataEpisodeCount = regularSeasonsList.reduce((total, season) => total + Number(season.episode_count || 0), 0);
  const totalCount = Math.max(regularEpisodeRows.length, metadataEpisodeCount, watchedRows.length, 1);
  const watchedCount = watchedRows.length || [...watchedEpisodesByKey(show).keys()].length;
  const totalWatches = Math.max(showWatchSummary.totalWatches, watchedCount);
  const watchHistoryLabel = totalWatches > watchedCount
    ? ` · ${totalWatches} actual watches`
    : "";
  const progressPercent = Math.max(0, Math.min(100, Math.round((watchedCount / totalCount) * 100)));
  const showRemoving = watchedRows.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
  const watchProgressLabel = watchHistoryLoading ? "Checking watch history…" : showRemoving ? "Removing…" : `${watchedCount} of ${totalCount} episodes watched${watchHistoryLabel}`;
  const representative = representativeEpisode(seasonsMap);
  const backdropUrl = proxiedArtworkUrl(show.backdrop_url, "backdrop") || tmdbData?.cached_backdrop_url || tmdbImage(tmdbData?.backdrop_path, "original");
  const showPosterUrl = show.show_poster_url || show.canonical_poster_url || "";
  const posterUrl = posterUrlFor({ ...show, poster_url: showPosterUrl, prefer_raw_poster: true, prefer_show_poster: true })
    || proxiedArtworkUrl(tmdbData?.cached_poster_url || tmdbData?.tvdb_poster_url, "poster")
    || tmdbPoster(tmdbData?.poster_path, tmdbData?.id, "tv")
    || posterUrlFor(representative)
    || posterUrlFor(show);
  const logoUrl = proxiedArtworkUrl(show.logo_url || bestTmdbLogo(tmdbData), "logo");
  const overview = tmdbData?.overview || "No synopsis available.";
  const localEvidence = !tmdbData && isUnmatchedShow
    ? (() => {
      const records = Array.isArray(show.episodes) && show.episodes.length
        ? show.episodes
        : [show.representative_episode || show.representativeEpisode, ...(state.history || [])
          .filter((record) => record.media_type === "episode" && (!record.show_title || slug(showTitleFrom(record.show_title || record.title)) === "unknown-show"))]
          .filter(Boolean);
      if (!records.length) return "";
      const recordRows = records.slice(0, 6).map((record) => {
        const episodeLabel = record.season != null && record.episode != null
          ? `S${String(record.season).padStart(2, "0")}E${String(record.episode).padStart(2, "0")}`
          : "Episode details unavailable";
        const recordedTitle = record.title && record.title !== showTitle ? record.title : "Recorded title unavailable";
        const watchedDate = record.watched_at ? formatDate(record.watched_at) : "Date unavailable";
        const source = record.source ? ` · ${record.source}` : "";
        return `<li><b>${escapeHtml(episodeLabel)}</b> ${escapeHtml(recordedTitle)}<span>${escapeHtml(`${watchedDate}${source}`)}</span></li>`;
      }).join("");
      return `<section class="unknown-show-evidence"><h3>Available local details</h3><p>This record has no matched metadata yet. These details can help identify it before matching:</p><ul>${recordRows}</ul></section>`;
    })()
    : "";
  const premiered = tmdbData?.first_air_date ? `Premiered ${formatTmdbDate(tmdbData.first_air_date)}` : "Release date unknown";
  const rating = tmdbData?.vote_average ? `${Math.round(tmdbData.vote_average * 10)}%` : "";
  const tvData = tmdbData ? { ...tmdbData, tvdb_id: tmdbData.tvdb_id || tmdbData.external_ids?.tvdb_id || show.tvdb_id || "" } : { tvdb_id: show.tvdb_id || "", id: show.tmdb_id || "" };
  const ratingPillsHtml = renderExternalRatingPills("tv", tvData, showTitle, rating);
  const personalMediaItem = {
    media_type: "tv",
    title: showTitle,
    tmdb_id: tmdbData?.id || show.tmdb_id || "",
    tvdb_id: tmdbData?.tvdb_id || tmdbData?.external_ids?.tvdb_id || show.tvdb_id || "",
    imdb_id: tmdbData?.imdb_id || tmdbData?.external_ids?.imdb_id || show.imdb_id || "",
    poster_url: posterUrl,
    overview,
    release_date: tmdbData?.first_air_date || show.first_air_date || "",
  };
  const personalRatingHtml = personalRatingPillHtml(personalMediaItem);
  const ratingsFactHtml = `${ratingPillsHtml}${imdbPillHtml}${personalRatingHtml}`;
  const appLinksFactHtml = tmdbData ? mediaAppLinksHtml(tmdbData, "tv") : "";
  const tvSeerrTmdbId = tmdbData?.id || show.tmdb_id || "";
  const tvSeerrStatus = state.seerrMediaStatusCache.get(`tv:${tvSeerrTmdbId}`) || {};
  const showIsNowPlaying = state.activeSessions.some((s) => {
    if (tvSeerrTmdbId && String(s.ids?.tmdb || "") === String(tvSeerrTmdbId)) return true;
    const sessionShowTitle = showTitleFrom(s.showTitle || s.show_title || s.title || "");
    return Boolean(sessionShowTitle && slug(sessionShowTitle) === slug(showTitle));
  });

  state.showModalEpisodes = episodeRows;
  state.showModalEpisodeIndex = new Map(episodeRows.map((episode) => [episode.key, episode]));
  state.activeShowRenderContext = { show, activeSeasonNum, selectLatestSeason, renderToken: currentMediaRenderToken(), tmdbData, seasonDetailsByNumber, loading, watchHistoryLoading, tmdbOnly, imdbPillHtml };

  const allSeasonsExpanded = state.showModalAllSeasonsExpanded;
  const selectedSeasonRecord = selectedSeason == null
    ? null
    : seasonsList.find((season) => Number(season.season_number) === selectedSeason) || { season_number: selectedSeason };
  const selectedSeasonNumber = selectedSeasonRecord ? Number(selectedSeasonRecord.season_number) : null;
  const isUnreleased = (episode) => {
    if (episode.watched) return false;
    if (!episode.airDate) return false;
    const parts = episode.airDate.split("-");
    if (parts.length !== 3) return false;
    const air = new Date(parts[0], parts[1] - 1, parts[2]);
    return !Number.isNaN(air.getTime()) && air > new Date();
  };
  const unwatchedRows = episodeRows.filter((episode) => !episode.watched && !isUnreleased(episode));
  const unreleasedRows = episodeRows.filter((episode) => !episode.watched && isUnreleased(episode));
  // The visible rows are lazy-loaded by season. Metadata still tells us when
  // the show has episodes outside the active season, so keep the show-wide
  // action available until the full episode set has been hydrated.
  const hasPotentialUnwatchedEpisodes = unwatchedRows.length > 0 || unreleasedRows.length > 0 || watchedCount < metadataEpisodeCount;
  const canStartShowWatch = !watchHistoryLoading && (episodeRows.length > 0 || metadataEpisodeCount > 0);
  const hideSpoilers = state.hideEpisodeSpoilers;

  setMediaInfoContext({
    mediaType: "tv",
    media: show,
    tmdbData,
    posterUrl,
    overview,
    summary: { watchedCount, totalCount, progressPercent, totalWatches, rewatchedEpisodes: showWatchSummary.rewatchedEpisodes },
    records: episodeRows.map((episode) => episode.watched).filter(Boolean),
  });

  // Normally only the selected season's episode list is built/rendered - the
  // rest stay collapsed and unbuilt. "Expand all" (state.showModalAllSeasonsExpanded)
  // builds a panel for every season instead, so the accordion below can render
  // them all open at once.
  const seasonPanelsByNumber = new Map();
  if (allSeasonsExpanded) {
    for (const season of seasonsWithEpisodes) {
      const seasonNumber = Number(season.season_number);
      seasonPanelsByNumber.set(seasonNumber, renderSeasonPanelHtml(seasonNumber, season, episodeRows, showTitle, tmdbData, seasonDetailsByNumber, tvSeerrTmdbId, tvSeerrStatus, savingEpisodeKeys, isUnreleased, loading, hideSpoilers, watchHistoryLoading));
    }
  } else if (selectedSeasonRecord) {
    seasonPanelsByNumber.set(selectedSeasonNumber, renderSeasonPanelHtml(selectedSeasonNumber, selectedSeasonRecord, episodeRows, showTitle, tmdbData, seasonDetailsByNumber, tvSeerrTmdbId, tvSeerrStatus, savingEpisodeKeys, isUnreleased, loading, hideSpoilers, watchHistoryLoading));
  }

  if (allSeasonsExpanded) {
    hydrateAllSeasonEpisodeDetails(renderShowModalContent, show, tmdbData, seasonDetailsByNumber, loading, seasonsList);
  } else {
    hydrateMissingSeasonDetails(renderShowModalContent, show, selectedSeasonNumber, tmdbData, seasonDetailsByNumber, loading);
  }

  // Season poster thumbnail in each row: a poster saved in Edit Images wins, then
  // TMDB's season poster; Specials fall back to the series poster.
  const savedSeasonPosters = _savedSeasonPosters.get(savedSeasonPosterKey(tmdbData?.id || show.tmdb_id, tmdbData?.external_ids?.tvdb_id || show.tvdb_id)) || new Map();
  const seasonRowPosterUrl = (season, seasonNumber) => {
    const saved = savedSeasonPosters.get(seasonNumber);
    if (saved) return proxiedArtworkUrl(saved, "poster");
    // Specials, and any season without its own poster, use the series poster.
    const rawPath = String(season.poster_path || "").trim();
    if (seasonNumber === 0 || !rawPath) return posterUrl || "";
    return /^https?:\/\//i.test(rawPath)
      ? proxiedArtworkUrl(rawPath, "poster")
      : tmdbPoster(rawPath, tmdbData?.id || show.tmdb_id, "tv");
  };

  const hasSeasonLookup = Boolean(showSeasonLookupId(tmdbData));
  const seasonsAccordionParts = seasonsList.map((season, index) => {
    const seasonNumber = Number(season.season_number);
    const seasonEpisodes = episodeRows.filter((episode) => episode.seasonNumber === seasonNumber);
    const { watchedInSeason, seasonTotal, nextAiringText, totalWatches } = showSeasonSummary(seasonNumber, seasonEpisodes, season, showTitle, tmdbData, seasonDetailsByNumber);
    const seasonDataPending = !loading && hasSeasonLookup && !seasonDetailsByNumber?.has(seasonNumber);
    // Omit the tall row poster when a season has no episodes listed so the
    // compact card stays shorter than the empty-state detail box beside it.
    const hasListedEpisodes = seasonTotal > 0 && (loading || seasonDataPending || seasonEpisodes.length > 0);
    const rowPosterUrl = hasListedEpisodes ? seasonRowPosterUrl(season, seasonNumber) : "";
    const fitAttr = seasonPosterFitAttribute({
      season: seasonNumber,
      tmdbId: tmdbData?.id || show.tmdb_id,
      tvdbId: tmdbData?.tvdb_id || tmdbData?.external_ids?.tvdb_id || show.tvdb_id,
      imdbId: tmdbData?.imdb_id || show.imdb_id,
      title: showTitle,
    });
    const isTba = !loading && seasonTotal === 0;
    const isActive = !isTba && (allSeasonsExpanded || seasonNumber === selectedSeasonNumber);
    const panelId = `seasonAccordionPanel${seasonNumber}`;
    // Mirrors seasonBusy in renderSeasonPanelHtml: a season/show-scope bulk
    // watch action can take a while for a season this size, so this collapsed
    // row should say so instead of showing a stale watched count until the
    // whole thing settles.
    const seasonSyncing = seasonEpisodes.some((episode) => isMediaSyncing(episode.watched || episode));
    const seasonSaving = hasSavingWatchActionForShow(showTitle, seasonNumber)
      || seasonEpisodes.some((episode) => savingEpisodeKeys.has(episode.key));
    const seasonUnwatching = seasonEpisodes.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
    const status = seasonSyncing ? "Syncing…" : seasonSaving ? "Saving…" : seasonUnwatching ? "Removing…" : "";
    const summary = seasonCardSummary(seasonTotal, watchedInSeason, totalWatches, status, isTba);
    // Row lines: "Season N", then the season's own name when it has one.
    const fullSeasonTitle = formatSeasonTitle(seasonNumber, season.name);
    const seasonHeading = seasonNumber === 0 ? "Specials" : `Season ${seasonNumber}`;
    const seasonSubtitle = fullSeasonTitle.startsWith(seasonHeading)
      ? fullSeasonTitle.slice(seasonHeading.length).replace(/^\s+-\s+/, "").trim()
      : fullSeasonTitle;
    const seasonAvail = tvSeasonAvailability(tvSeerrStatus, seasonNumber);
    const hasShowSeerrData = Boolean(tvSeerrStatus && (tvSeerrStatus.seasons?.length || tvSeerrStatus.specials || tvSeerrStatus.available));
    let availStripHtml = "";
    if (hasShowSeerrData && rowPosterUrl && seasonTotal > 0) {
      const availCount = Number(seasonAvail?.available ?? seasonAvail?.availableEpisodes ?? 0);
      const avail4k = Number(seasonAvail?.available4k ?? seasonAvail?.available4kEpisodes ?? 0);
      const totalForAvail = Math.max(Number(seasonAvail?.total ?? seasonAvail?.totalEpisodes ?? 0), seasonTotal);
      let resLabel = "Missing";
      let resClass = "is-missing";
      if (avail4k > 0) {
        resLabel = "4K";
        resClass = "is-4k";
      } else if (availCount > 0) {
        const resSet = [...new Set(Object.entries(tvSeerrStatus?.episodeResolutions || {})
          .filter(([k]) => k.startsWith(`${seasonNumber}|`))
          .map(([, v]) => v)
          .filter(Boolean))];
        resLabel = resSet.length === 1 ? resSet[0] : resSet.length > 1 ? "HD" : "1080p";
        resClass = availCount >= totalForAvail ? "is-ok" : "is-part";
      }
      availStripHtml = `<span class="mobile-season-avail-strip" aria-hidden="true"><span class="mobile-season-avail-res ${resClass}">${escapeHtml(resLabel)}</span><span class="mobile-season-avail-cnt">${availCount}/${totalForAvail}</span></span>`;
    }
    const card = `
      <article class="season-accordion ${isActive ? "is-open" : ""} ${(!isActive && (seasonSaving || seasonUnwatching || seasonSyncing)) ? "is-saving" : ""}" style="order:${index * 2}">
        <button class="season-accordion-trigger${rowPosterUrl ? " has-row-poster" : ""}" type="button" data-season-accordion="${seasonNumber}" aria-expanded="${isActive}" ${isTba ? "disabled" : `aria-controls="${panelId}"`}>${rewatchSeasonSlotHtml(seasonNumber, "season-banner")}
          <span class="season-row-title">${rowPosterUrl ? `<span class="mobile-season-poster-wrap"><img class="season-row-poster"${fitAttr} src="${escapeAttribute(rowPosterUrl)}" alt="" loading="lazy" decoding="async" data-err="hide" />${availStripHtml}</span>` : !loading && !hasListedEpisodes ? emptySeasonTileHtml(seasonRowPosterUrl(season, seasonNumber), season.air_date, seasonNumber) : ""}<span class="season-row-text"><strong>${escapeHtml(seasonHeading)}</strong>${seasonSubtitle ? `<span class="season-row-name">${escapeHtml(seasonSubtitle)}</span>` : ""}<span class="season-row-col season-row-episodes">${escapeHtml(summary.episodes)}</span><span class="season-row-col season-row-watched">${escapeHtml(summary.watched)}</span><span class="season-row-col season-row-next">${escapeHtml(nextAiringText)}</span><span class="season-row-mobile-summary">${escapeHtml(summary.mobile)}</span>${rewatchSeasonSlotHtml(seasonNumber, "season-progress")}</span></span>
          <span class="season-accordion-meta">
            <svg class="season-accordion-chevron" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </span>
        </button>
      </article>
    `;
    // The open season's episodes sit in their own column beside the season cards
    // (see .season-accordion-detail in styles.css); mobile places them after their card via order.
    const detail = isActive ? `<div class="season-accordion-detail" data-season-detail="${seasonNumber}" style="order:${index * 2 + 1}"><div class="season-accordion-panel" id="${panelId}">${seasonPanelsByNumber.get(seasonNumber) || ""}</div></div>` : "";
    return { card, detail };
  });
  const seasonDetailsHtml = seasonsAccordionParts.map((part) => part.detail).join("");

  const checkIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12.736 3.97a.733.733 0 0 1 1.047 0c.286.289.29.756.01 1.05L7.88 12.01a.733.733 0 0 1-1.065.02L3.217 8.384a.757.757 0 0 1 0-1.06.733.733 0 0 1 1.047 0l3.052 3.093 5.4-6.425z"/></svg>`;
  const imageIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6.002 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z"/><path d="M2.002 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2h-12zm12 1a1 1 0 0 1 1 1v6.5l-3.777-1.947a.5.5 0 0 0-.577.093l-3.71 3.71-2.66-1.772a.5.5 0 0 0-.63.062L1.002 12V3a1 1 0 0 1 1-1h12z"/></svg>`;
  const searchIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001c.03.04.062.078.098.115l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85a1.007 1.007 0 0 0-.115-.1zM12 6.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z"/></svg>`;
  const mergeIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M6.5 3a.5.5 0 0 1 .5.5V6h4a2.5 2.5 0 0 1 2.5 2.5v3.793a1.5 1.5 0 1 1-1 0V8.5A1.5 1.5 0 0 0 11 7H7v2.5a.5.5 0 0 1-1 0v-6a.5.5 0 0 1 .5-.5zM2 13.5a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0zm10 0a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0z"/></svg>`;
  const trashIcon = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/><path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3h11V2h-11v1z"/></svg>`;
  const seasonsSectionHtml = seasonsList.length ? `
    <section class="seasons-section season-accordions">
      <div class="show-section-title season-section-title">
        <div class="season-section-heading">
          <h3>Seasons</h3>
          <span>${regularSeasonsList.length} season${regularSeasonsList.length === 1 ? "" : "s"}</span>
        </div>
        ${renderSeerrRequestPill("tv", tvSeerrTmdbId, showIsNowPlaying, { compactTvSummary: true })}
      </div>${nextSeasonSlotHtml(tvSeerrTmdbId, episodeRows, loading || watchHistoryLoading)}
      <div class="season-accordion-list"><div class="season-accordion-cards">${seasonsAccordionParts.map((part) => part.card).join("")}</div>${seasonDetailsHtml}</div>
    </section>
  ` : "";

  setMediaDetailActions(`
    ${personalMediaActionsHtml(personalMediaItem)}${droppedTitleActionHtml(personalMediaItem)}
    ${upNextShowActionHtml({
      title: showTitle,
      tmdb_id: tmdbData?.id || show.tmdb_id || "",
      tvdb_id: tmdbData?.external_ids?.tvdb_id || show.tvdb_id || "",
      imdb_id: tmdbData?.external_ids?.imdb_id || show.imdb_id || "",
      poster_url: showPosterUrl || show.poster_url || posterUrl || "",
    })}
    <label class="action-pill media-spoiler-toggle" title="Hide synopsis and artwork for unwatched episodes">
      <input type="checkbox" data-hide-episode-spoilers ${hideSpoilers ? "checked" : ""} />
      <span>Hide <br>Spoilers</span>
    </label>
    ${tmdbOnly ? "" : `
      ${orphanHistoryId ? `
        <button class="action-pill media-remove-history-btn action-pill--danger" type="button" data-delete-history-id="${escapeAttribute(orphanHistoryId)}">
          <span>Remove entry</span>
        </button>` : ""}
    `}
    ${mediaToolsActionHtml(`
      ${hasPotentialUnwatchedEpisodes ? `
        <button class="action-pill" type="button" data-watch-scope="show" ${(canStartShowWatch && !isShowBusy && !showRemoving && !showSyncing) ? "" : "disabled"}>
          ${checkIcon}
          <span>${showSyncing ? "Syncing…" : isShowBusy ? "Saving..." : "Mark watched"}</span>
        </button>` : ""}
      ${watchHistoryLoading ? "" : showUnwatchButtonHtml(watchedRows.map((episode) => episode.watched.id), showTitle, isShowBusy || showSyncing, showRemoving)}
      ${mediaForceSyncActionHtml({
        type: "show",
        title: showTitle,
        tmdbId: tmdbData?.id || show.tmdb_id || "",
        tvdbId: tmdbData?.external_ids?.tvdb_id || show.tvdb_id || "",
        imdbId: tmdbData?.external_ids?.imdb_id || show.imdb_id || "",
        disabled: isShowBusy || showSyncing,
        seasons: [...regularSeasonsList]
          .sort((a, b) => Number(a.season_number) - Number(b.season_number))
          .map((season) => ({ number: Number(season.season_number), episodeCount: Number(season.episode_count || 0) })),
      })}
      ${rewatchToolsSlotHtml(show)}${mediaInfoActionHtml()}
      ${tmdbOnly ? "" : `
      <button class="action-pill media-edit-image-btn" type="button" ${isShowBusy ? "disabled" : ""} data-artwork-scope="show" data-edit-id="${escapeAttribute(representativeEpisode(seasonsMap)?.id || show.id || "")}" data-title="${escapeAttribute(showTitle)}" data-poster-url="${escapeAttribute(showPosterUrl || show.poster_url || posterUrl || "")}" data-show-tmdb-id="${escapeAttribute(tmdbData?.id || show.tmdb_id || "")}" data-show-tvdb-id="${escapeAttribute(tmdbData?.external_ids?.tvdb_id || show.tvdb_id || "")}" data-show-imdb-id="${escapeAttribute(tmdbData?.external_ids?.imdb_id || show.imdb_id || "")}" data-logo-url="${escapeAttribute(show.logo_url || "")}" data-backdrop-url="${escapeAttribute(show.backdrop_url || "")}">
        ${imageIcon}
        <span>Edit Images</span>
      </button>
      <button class="action-pill media-fix-match-btn" type="button" ${isShowBusy ? "disabled" : ""} data-edit-id="${escapeAttribute(representativeEpisode(seasonsMap)?.id || show.id || "")}" data-title="${escapeAttribute(showTitle)}" data-media-type="tv">
        ${searchIcon}
        <span>Fix Match</span>
      </button>
      ${episodeOrderButtonHtml({...show,tvdb_id:show.tvdb_id || tmdbData?.external_ids?.tvdb_id})}<button class="action-pill media-merge-show-btn" type="button" ${isShowBusy ? "disabled" : ""} data-show-title="${escapeAttribute(showTitle)}">
        ${mergeIcon}
        <span>Merge</span>
      </button>
      ${representative?.id || show.id ? `
        <button class="action-pill action-pill-danger" type="button" ${isShowBusy ? "disabled" : ""} data-delete-media-id="${escapeAttribute(representative?.id || show.id)}" data-delete-media-type="show" data-delete-media-title="${escapeAttribute(showTitle || "this TV show")}">
          ${trashIcon}
          <span>Delete</span>
        </button>` : ""}
      `}
    `)}
  `);

  const safeBackdropUrl = safeCssBackgroundUrl(backdropUrl || posterUrl || "");
  const modalMarkup = `
      <div class="modal-backdrop-image"${safeBackdropUrl ? ` style="background-image: url('${escapeAttribute(safeBackdropUrl)}');"` : ""}></div>
      <div class="immersive-container media-detail-page media-detail-show-page">
        ${mediaSyncNoticeHtml(syncingEpisodeRows.map((episode) => episode.watched || episode), "this show")}

        <header class="immersive-header">
          <div class="immersive-poster-frame${loading ? " is-loading" : ""}"${loading ? ' aria-busy="true"' : ""}>
            <img class="immersive-poster-img" src="${escapeAttribute(posterUrl || "/favicon.svg")}" alt="${escapeAttribute(showTitle)} poster" data-err="fav" loading="eager" fetchpriority="high" decoding="async" ${posterUrl ? `data-lightbox-src="${escapeAttribute(posterUrl)}"` : ""} />
            ${loading ? `<span class="immersive-poster-loading" role="status" aria-label="Loading data"><span class="immersive-poster-loading-label"><span class="immersive-poster-loading-dot" aria-hidden="true"></span><span>Loading data</span></span></span>` : ""}
          </div>
          <div class="immersive-meta">
            ${logoUrl && !tmdbData?.anidb ? `<img class="immersive-logo" data-err="logo-title" src="${escapeAttribute(logoUrl)}" alt="${escapeAttribute(showTitle)}" /><h2 class="immersive-title sr-only">${escapeHtml(showTitle)}</h2>` : `<h2 class="immersive-title">${escapeHtml(anidbDisplayTitle(tmdbData, showTitle))}</h2>`}
            <div class="media-detail-bottom-stack">
              <div class="ratings-row" style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
                ${showModalStatus(loading, Boolean(tmdbData))}
              </div>

              <p class="immersive-overview">${escapeHtml(overview)}</p>${anidbAttributionHtml(tmdbData)}

              ${localEvidence}

              <section class="progress-section" style="border: 0; padding-top: 0; margin-top: 0.5rem; width: 100%;">
                <div class="progress-label-row">
                  <span class="show-progress-totals"><span data-show-watch-total>${watchProgressLabel}</span>${rewatchHeaderSlotHtml(show)}</span>
                  ${watchHistoryLoading ? "" : `<span data-show-watch-completion>${progressPercent}% complete</span>`}
                </div>
                <div class="progress-bar-track">
                  <div class="progress-bar-fill" style="width: ${progressPercent}%;"></div>
                </div>
              </section>
            </div>

           </div>
          ${renderMediaFacts(tmdbData, "tv", "sidebar", { ratingsHtml: ratingsFactHtml, appLinksHtml: appLinksFactHtml, openOnMobile: true })}
        </header>

        ${seasonsSectionHtml}

        ${renderCastSection(tmdbData)}
        ${renderMediaImagesSection(tmdbData)}
        ${renderTrailersSection(tmdbData)}
        ${renderReviewsSection(tmdbData)}
        ${renderRelatedShowsSection(tmdbData)}
      </div>
      ${renderWatchDatePrompt(state.pendingWatchAction)}
    `;
  if (patchExisting) patchShowModalDom(root, modalMarkup);
  else root.innerHTML = modalMarkup;
  positionSeasonDetails(root);
  applyMobileShowHeroLayout(root);
  if (!loading && !watchHistoryLoading) markDetailPrimaryReady("show");
  // A season named in the URL on navigation (path segment or #seasonN hash)
  // scrolls into view once, here - not via the click handler, since no click
  // happened. The flag is consumed and cleared immediately so a later
  // re-render of this same modal (e.g. toggling an episode watched) doesn't
  // scroll again.
  if (!loading && !watchHistoryLoading && state.pendingSeasonScrollTarget != null
    && Number(state.pendingSeasonScrollTarget) === selectedSeason) {
    const targetSeason = Number(state.pendingSeasonScrollTarget);
    state.pendingSeasonScrollTarget = null;
    requestAnimationFrame(() => {
      if (targetSeason === 1) {
        const container = document.querySelector(".page-shell");
        if (container) container.scrollTop = 0;
      } else {
        scrollSeasonAccordionIntoView(targetSeason);
      }
    });
  }
  void refreshSeerrStatus("tv", tvSeerrTmdbId);
  hydratePosters(root);
  hydrateMediaAppLinks(root);
}

async function hydrateImmersiveShowModal(showKey, activeSeasonNum, requestToken) {
  const seededShow = state.showsRaw.find((s) => slug(s.title) === showKey);
  if (!seededShow) return;
  const show = mergeShowWithLoadedHistory(seededShow);
  if (!show?.title) return;
  const stillCurrent = () => requestToken === state.showModalRequestToken && state.activeShowModalKey === showKey;
  // Detail views bypass the shared prefetch batch: that batch only answers once
  // its slowest item resolves. Load the mutable local record in parallel so
  // watch dates can replace a summary row as soon as the detail view settles.
  const detailPromise = loadShowDetail(show).catch((error) => {
    console.error("Failed to load show watch history", error);
    return null;
  });
  const ids = tmdbLookupIdsFromShow(show);
  const tmdbData = await fetchPageMetadata("tv", show.tmdb_id, show.title, ids);
  if (!stillCurrent()) return;
  if (tmdbData) {
    await renderShowDetailFromMetadata(tmdbData, currentMediaRenderToken(), detailPromise, [show.tmdb_id, show.title, ids]);
  } else {
    const detailedShow = await detailPromise;
    if (stillCurrent()) renderShowModalContent(detailedShow || show, {
      activeSeasonNum: state.activeShowModalSeason, patchExisting: true,
    });
  }
}

export async function renderImmersiveShowModal(showKey, activeSeasonNum = null, activeEpisodeNum = null, historyId = "") {
  // Half of a two-token handshake with media-detail-movie.js - see the
  // bumpMediaRenderToken doc comment in media-detail-context.js before changing this.
  // Captured locally (unlike the tmdbId/tvdbId siblings' own bump further down,
  // which they check against their own token) so the local-library render path
  // below - which never delegates to those siblings - can tell whether it was
  // superseded by a later navigation (e.g. the user clicking away to the TV
  // Shows list) while one of its own awaited fetches was still in flight, and
  // bail out instead of overwriting whatever rendered in the meantime.
  const renderToken = bumpMediaRenderToken(); // invalidate any in-flight movie render
  syncInlineMediaDetailHeading("shows");
  state.activeShowModalKey = showKey;
  state.activeShowModalTitle = null;
  state.pendingWatchAction = null;
  state.activeShowModalEpisode = activeEpisodeNum;
  if (!state.mediaDetailInline) {
    elements.debugModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    const modalPanel = elements.debugModal.querySelector(".modal-panel");
    if (modalPanel) {
      modalPanel.classList.add("modal-panel--immersive");
    }
  }
  const root = mediaDetailRoot();

  let show = state.showsRaw.find((s) => slug(s.title) === showKey);
  if (!show) {
    const rows = [
      ...(Array.isArray(state.upNextItems) ? state.upNextItems : []),
      ...(Array.isArray(state.history) ? state.history : []),
      ...(Array.isArray(state.partWatchedRaw) ? state.partWatchedRaw : []),
      ...(Array.isArray(state.historyViewRaw) ? state.historyViewRaw : []),
    ];
    const row = rows.find((entry) => (
      entry?.media_type === "episode"
        && slug(entry.show_title || showTitleFrom(entry.title || "")) === showKey
    ));
    if (row) {
      const title = row.show_title || showTitleFrom(row.title || showKey);
      const rowShow = {
        title,
        tmdb_id: row.show_tmdb_id || "",
        tvdb_id: row.show_tvdb_id || "",
        imdb_id: row.show_imdb_id || "",
        episodes: [{ ...row, show_title: title }],
        episode_count: 1,
        season_count: row.season == null ? 0 : 1,
      };
      show = mergeShowDetail(rowShow) || rowShow;
    }
  }
  // Set only when the history link points at a row with no resolvable series,
  // so the orphan shell below is what ends up on screen.
  let orphanShell = false;
  if (historyId) {
    try {
      const response = await fetch(`/api/history?id=${encodeURIComponent(historyId)}`, { headers: authHeaders(), cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      const row = response.ok ? body.row : null;
      if (row && historyRowShowIsUnresolved(row)) {
        orphanShell = true;
        const title = identifiableShowTitleFromRow(row, historyId);
        show = {
          title,
          id: row.id || historyId,
          episodes: [{ ...row, show_title: title }],
          episode_count: 1,
          season_count: row.season == null ? 0 : 1,
          latest_watched_at: row.watched_at || "",
          representative_episode: row,
          unmatched_history_id: historyId,
        };
        mergeShowDetail(show);
      }
    } catch (error) {
      console.error("Failed to load show history record", error);
    }
  }

  // A direct detail link can arrive before the history list has finished its
  // initial load. If the record endpoint was unavailable or returned no row,
  // still use the matching in-memory history item so the user can identify and
  // repair the orphaned show instead of seeing an empty placeholder page.
  if (historyId && (!show || sanitizeTitle(show.title) === "Unknown Show" || !Array.isArray(show.episodes) || !show.episodes.length)) {
    const localRow = (state.history || []).find((row) => String(row.id || "") === String(historyId));
    if (localRow && historyRowShowIsUnresolved(localRow)) {
      orphanShell = true;
      const title = identifiableShowTitleFromRow(localRow, historyId);
      show = {
        title,
        id: localRow.id || historyId,
        episodes: [{ ...localRow, show_title: title }],
        episode_count: 1,
        season_count: localRow.season == null ? 0 : 1,
          latest_watched_at: localRow.watched_at || "",
          representative_episode: localRow,
          unmatched_history_id: historyId,
      };
      mergeShowDetail(show);
    }
  }
  if (!show) {
    const isAlreadyOpen = Boolean(state.activeShowRenderContext?.show && slug(state.activeShowRenderContext.show.title) === showKey);
    if (!isAlreadyOpen) {
      root.innerHTML = `
        <div class="modal-backdrop-image"></div>
        <div class="immersive-container media-detail-page">
          ${mediaDetailLoaderHtml("Loading show details")}
        </div>
      `;
    }
    try {
      const response = await fetch(`/api/show?id=${encodeURIComponent(showKey)}`, { headers: authHeaders(), cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.show) {
        show = body.show;
        state.showsRaw.push(show);
      }
    } catch (error) {
      console.error("Failed to load show detail on direct link", error);
    }
  }

  // Explorer routes use a title slug (for example, `unknown-show`), not a
  // database id. If the summary is not already in memory, resolve that slug
  // through the title lookup so locally watched episodes can still render
  // when the show has no valid metadata identity yet.
  if (!show) {
    const titleGuess = showKey.replace(/-/g, " ").trim();
    if (titleGuess) {
      show = await loadShowDetail({ title: titleGuess }).catch((error) => {
        console.error("Failed to load show detail by title", error);
        return null;
      });
    }
  }

  // One real metadata path regardless of which URL got you here: once a show
  // has a known provider id, delegate to the same full TMDB/TVDB fetch +
  // render pipeline the tmdb/tvdb routes use (season-by-season episode
  // details, cast, images, trailers, IMDb rating) instead of the lighter
  // local-only render below, which never fetched season-level metadata at
  // all.
  // Skipped for an orphan history shell or the unknown-show placeholder -
  // neither has a real id to delegate with.
  if (show && !orphanShell && showKey !== "unknown-show") {
    if (show.tmdb_id) {
      await openShowImmersiveModalByTmdbId(show.tmdb_id);
      return;
    }
    if (show.tvdb_id) {
      await openShowImmersiveModalByTvdbId(show.tvdb_id);
      return;
    }

    // Older library rows can have a perfectly usable title and episode
    // history but no series-level provider id. Resolve those rows through the
    // full metadata path as well; otherwise the title route renders a local
    // shell with no cast, artwork rails, trailers, reviews, or related shows.
    const title = String(show.title || "").trim();
    if (title) {
      const localDetailPromise = loadShowDetail(show).catch((error) => {
        console.error("Failed to load title-only show detail", error);
        return null;
      });
      const titleMetadata = await fetchPageMetadata("tv", "", title, tmdbLookupIdsFromShow(show)).catch((error) => {
        console.error("Failed to resolve title-only show metadata", error);
        return null;
      });
      if (currentMediaRenderToken() !== renderToken) return;
      if (titleMetadata?.id || titleMetadata?.external_ids?.tvdb_id) {
        canonicalizeBareShowRoute(
          titleMetadata,
          title,
          activeSeasonNum ?? state.activeShowModalSeason,
          activeEpisodeNum ?? state.activeShowModalEpisode,
          titleMetadata.external_ids?.tvdb_id,
        );
        await renderShowDetailFromMetadata(titleMetadata, renderToken, localDetailPromise, ["", title, tmdbLookupIdsFromShow(show)]);
        return;
      }
    }
  }

  // Never send the placeholder title through a broad TMDB search. It can
  // resolve to an unrelated result or fail before the user gets any repair
  // controls. Keep a local shell instead; Fix Match can rematch by show title
  // even when there is no usable metadata id or episode payload.
  if (!show && showKey === "unknown-show") {
    const unknownRows = (state.history || []).filter((row) => (
      row.media_type === "episode" && slug(showTitleFrom(row.show_title || row.title)) === showKey
    ));
    show = {
      title: "Unknown Show",
      id: unknownRows[0]?.id || "",
      episodes: unknownRows,
      episode_count: unknownRows.length,
      season_count: new Set(unknownRows.map((row) => row.season).filter((value) => value != null)).size,
    };
    mergeShowDetail(show);
  }

  if (!show) {
    // Not in local library. If the now-playing session has a TMDB ID, delegate to
    // the TMDB-based loader (which has its own title fallback). Otherwise try a
    // TMDB title search using the slug as a title hint.
    const matchingSession = state.activeSessions.find((s) => {
      const t = showTitleFrom(s.showTitle || s.show_title || s.title || "");
      return slug(t) === showKey;
    });
    if (matchingSession?.ids?.tmdb) {
      await openShowImmersiveModalByTmdbId(matchingSession.ids.tmdb);
      return;
    }
    const sessionTitle = matchingSession
      ? showTitleFrom(matchingSession.showTitle || matchingSession.show_title || matchingSession.title || "")
      : "";
    const titleGuess = sessionTitle || showKey.replace(/-/g, " ");
    if (titleGuess) {
      state.activeShowTmdbId = null;
      const tmdbData = await fetchTmdbDetails("tv", null, titleGuess);
      if (currentMediaRenderToken() !== renderToken) return;
      if (tmdbData?.id) {
        await openShowImmersiveModalByTmdbId(tmdbData.id);
        return;
      }
      if (tmdbData?.external_ids?.tvdb_id) {
        await openShowImmersiveModalByTvdbId(tmdbData.external_ids.tvdb_id);
        return;
      }
    }
    if (currentMediaRenderToken() !== renderToken) return;
    root.innerHTML = `
      <div class="modal-backdrop-image"></div>
      <div class="immersive-container media-detail-page">
        <div class="empty-log">
          <b style="color: var(--red);">TV Show Not Found</b>
          <span>Could not locate the series "${escapeHtml(showKey)}" in your archive.</span>
        </div>
      </div>
    `;
    return;
  }

  if (currentMediaRenderToken() !== renderToken) return;
  if (!Array.isArray(show.episodes) || !show.episodes.length) {
    state.activeShowModalSeason = activeSeasonNum;
    renderShowModalContent(show, {
      activeSeasonNum,
      tmdbData: null,
      seasonDetailsByNumber: new Map(),
      loading: true,
      watchHistoryLoading: true,
    });
    hydratePosters(root);
    const detailedShow = await loadShowDetail(show).catch((error) => {
      console.error("Failed to load show detail", error);
      setMessage(`Failed to load show details: ${error.message}`, "error");
      return null;
    });
    if (detailedShow) show = detailedShow;
    if (currentMediaRenderToken() !== renderToken) return;
    if (!Array.isArray(show.episodes) || !show.episodes.length) {
      if (showKey === "unknown-show" || sanitizeTitle(show.title) === "Unknown Show") {
        state.activeShowModalSeason = activeSeasonNum;
        renderShowModalContent(show, {
          activeSeasonNum,
          tmdbData: null,
          seasonDetailsByNumber: new Map(),
          loading: false,
          watchHistoryLoading: false,
        });
        hydratePosters(root);
        return;
      }
      root.innerHTML = `
        <div class="modal-backdrop-image"></div>
        <div class="immersive-container media-detail-page">
          <div class="empty-log">
            <b>No episode rows found</b>
            <span>No local episode history was available.</span>
          </div>
        </div>
      `;
      return;
    }
  }

  if (currentMediaRenderToken() !== renderToken) return;
  state.activeShowModalSeason = activeSeasonNum;
  const requestToken = ++state.showModalRequestToken;
  const playbackProgressPromise = ensurePlaybackProgressLoaded();
  renderShowModalContent(show, {
    activeSeasonNum,
    tmdbData: null,
    seasonDetailsByNumber: new Map(),
    loading: true,
    watchHistoryLoading: true,
    patchExisting: Boolean(root.querySelector(".media-detail-page")),
  });
  // Progress is secondary to the first paint. Refresh it after the shell is
  // visible so a slow/no-store progress request cannot block artwork and
  // episode history from appearing.
  playbackProgressPromise.then(() => {
    if (requestToken !== state.showModalRequestToken || state.activeShowModalKey !== showKey) return;
    const current = state.activeShowRenderContext;
    if (!current) return;
    renderShowModalContent(current.show, { ...current, activeSeasonNum: state.activeShowModalSeason, patchExisting: true });
  }).catch(() => { });
  // A history-linked orphan has an intentionally identifiable local shell;
  // do not let the background title lookup replace it with the stale
  // `unknown-show` placeholder before Fix Match can be used.
  if (!orphanShell) hydrateImmersiveShowModal(showKey, activeSeasonNum, requestToken).catch((error) => {
    console.error("Failed to hydrate show modal", error);
    if (requestToken === state.showModalRequestToken && state.activeShowModalKey === showKey) {
      renderShowModalContent(show, { activeSeasonNum, tmdbData: null, seasonDetailsByNumber: new Map(), loading: false, patchExisting: true });
    }
  });
  hydratePosters(root);
}
