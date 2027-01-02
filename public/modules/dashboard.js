import { initDashboardAppBadges, resumeAppBadges } from "./dashboard-app-badges.js?v=2.8.0.0.12";
import { state, elements } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, slug, showTitleFrom, showName, movieHref, movieTmdbHref, tvShowBaseHrefFromEpisode, sourceBadgeHtml, formatDate, resolveEpisodeTitle, episodeTitle, episodeCode, platformSourceValues, computeProgress, formatRemainingDuration, isDemoMode } from "./utils.js?v=2.8.0.0.12";
import { posterMarkup, posterOverflowMenu, hydratePosters, lookupPosterUrl, bindPosterImageErrorHandler, safePosterElementUrl, isLocalArtworkUrl } from "./images.js?v=2.8.0.0.12";
import { dedupeMediaRecords } from "./media-records.js?v=2.8.0.0.12";
import { bindDashboardRuns, dashboardTvRowUnits, renderDashboardTvRowUnit, createDashboardHistoryLiveRefresh } from "./dashboard-modern.js?v=2.8.0.0.12";
import { cardArtAttribute } from "./card-art.js?v=2.8.0.0.12";
import { droppedTitleActionHtml } from "./dropped-titles.js?v=2.8.0.0.12";
import { upNextCardBannerHtml, upNextCardCuesHtml, withoutLiveNowItems } from "./up-next-shared.js?v=2.8.0.0.12";

let _cb = {};
const dashboardEpisodeTitleCache = new Map();
const dashboardEpisodeTitleInflight = new Map();
export const refreshDashboardHistoryFromLive = createDashboardHistoryLiveRefresh((options) => _cb.loadHistory(options), refreshDashboardHistoryInPlace);

export function initDashboard(callbacks) {
  _cb = callbacks;
  initDashboardAppBadges(callbacks);
}

function dashboardEpisodeTitleKey(entry = {}) {
  if (entry.media_type !== "episode") return "";
  const season = Number(entry.season);
  const episode = Number(entry.episode);
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0) return "";
  const showTitle = slug(entry.show_title || showTitleFrom(entry.title || ""));
  const showId = entry.show_tmdb_id || entry.show_tvdb_id || entry.show_imdb_id
    || entry.tmdb_id || entry.tvdb_id || entry.imdb_id || showTitle;
  if (!showId) return "";
  return `dashboard-episode:${String(showId).toLowerCase()}|s:${season}|e:${episode}`;
}

function updateDashboardEpisodeTitleElements(key, title) {
  if (!key || typeof document === "undefined") return;
  for (const element of document.querySelectorAll("[data-episode-title-key]")) {
    if (element.dataset.episodeTitleKey !== key) continue;
    element.textContent = title;
    element.title = title;
  }
}

function scheduleDashboardEpisodeTitleResolution(entry = {}) {
  const key = dashboardEpisodeTitleKey(entry);
  if (!key || typeof _cb.resolveEpisodeTitleFromTmdb !== "function") return;
  const resolved = resolveEpisodeTitle(entry);
  if (!resolved.needsResolve) return;
  const cached = dashboardEpisodeTitleCache.get(key);
  if (cached) {
    updateDashboardEpisodeTitleElements(key, cached);
    return;
  }
  if (dashboardEpisodeTitleInflight.has(key)) return;

  const request = Promise.resolve(_cb.resolveEpisodeTitleFromTmdb(entry, null))
    .then(() => {
      const title = String(entry.episode_title || entry.episodeTitle || "").trim();
      if (!title || /^Episode \d+$/i.test(title) || /^\d{1,3}$/.test(title)) return;
      dashboardEpisodeTitleCache.set(key, title);
      for (const historyEntry of state.history || []) {
        if (dashboardEpisodeTitleKey(historyEntry) !== key) continue;
        historyEntry.episode_title = title;
        historyEntry.episodeTitle = title;
        historyEntry.episode_title_status = "resolved";
      }
      updateDashboardEpisodeTitleElements(key, title);
    })
    .catch(() => { })
    .finally(() => dashboardEpisodeTitleInflight.delete(key));
  dashboardEpisodeTitleInflight.set(key, request);
}

export function getRowFitLimit(rowElement) {
  // Dashboard history rows scroll horizontally - render more cards than fit on
  // screen so the row scrolls rather than cutting off content.
  if (rowElement && (rowElement.id === "tvHistoryRow" || rowElement.id === "movieHistoryRow")) {
    return 24;
  }
  const width = rowElement ? rowElement.clientWidth : 0;
  if (width <= 0) return 10;
  const maxCards = Math.floor((width + 12) / 172);
  return Math.max(2, maxCards);
}

export function progressRecordIdentity(record = {}) {
  const mediaType = record.media_type || "";
  const imdb = String(record.imdb_id || "").trim();
  const tmdb = String(record.tmdb_id || "").trim();
  const tvdb = String(record.tvdb_id || "").trim();

  if (mediaType === "episode") {
    const season = record.season ?? "unknown";
    const episode = record.episode ?? "unknown";
    const showTitle = slug(record.show_title || showTitleFrom(record.title) || "");
    if (showTitle && season !== "unknown" && episode !== "unknown") {
      return `episode|show:${showTitle}|s:${season}|e:${episode}`;
    }
    const id = imdb ? `imdb:${imdb}` : tmdb ? `tmdb:${tmdb}` : tvdb ? `tvdb:${tvdb}` : slug(record.title);
    return `episode|id:${id}|s:${season}|e:${episode}`;
  }

  if (mediaType === "movie") {
    const id = imdb ? `imdb:${imdb}` : tmdb ? `tmdb:${tmdb}` : tvdb ? `tvdb:${tvdb}` : slug(record.title);
    return `movie|id:${id}`;
  }

  return `unknown|${slug(record.title)}|${record.updated_at || ""}`;
}

export function partWatchedProgress(entry = {}) {
  const positionMs = Number(entry.position_ms ?? entry.positionMs ?? 0);
  const durationMs = Number(entry.duration_ms ?? entry.durationMs ?? 0);
  if (Number.isFinite(durationMs) && durationMs > 0) return computeProgress(positionMs, durationMs);
  const progress = Number(entry.progress || 0);
  return Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0;
}

function actualWatchCount(entry = {}) {
  const explicit = Number(entry.watch_count);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const historyCount = Array.isArray(entry.playHistory) ? entry.playHistory.length : 0;
  return historyCount || (entry.watched_at ? 1 : 0);
}

function actualWatchLabel(entry = {}) {
  const count = actualWatchCount(entry);
  if (count <= 1) return "";
  return count === 2 ? "Watched Twice" : `Watched ${count} Times`;
}

function showProviderIds(entry = {}) {
  return new Map([
    ["imdb", entry.show_imdb_id],
    ["tmdb", entry.show_tmdb_id],
    ["tvdb", entry.show_tvdb_id],
  ].filter(([, value]) => String(value || "").trim()).map(([kind, value]) => [kind, String(value).trim().toLowerCase()]));
}

function sameDashboardEpisode(left = {}, right = {}) {
  if (left.media_type !== "episode" || right.media_type !== "episode") return false;
  if (String(left.season ?? "") !== String(right.season ?? "")) return false;
  if (String(left.episode ?? "") !== String(right.episode ?? "")) return false;

  const leftTitle = slug(left.show_title || showTitleFrom(left.title));
  const rightTitle = slug(right.show_title || showTitleFrom(right.title));
  if (!leftTitle || leftTitle !== rightTitle) return false;

  const leftIds = showProviderIds(left);
  const rightIds = showProviderIds(right);
  if (!leftIds.size || !rightIds.size) return true;
  if ([...leftIds].some(([kind, value]) => rightIds.get(kind) === value)) return true;

  // A TMDB-only row and a TVDB-only row can still be the same series. Keep
  // same-title episodes together unless both rows disagree within the same
  // provider namespace, which is the signal for a genuine reboot/remake.
  return ![...leftIds.keys()].some((kind) => leftIds.has(kind) && rightIds.has(kind));
}

export function mergeDashboardHistoryEntries(entries = []) {
  const groups = [];
  for (const entry of entries) {
    if (!entry || entry.media_type !== "episode") {
      groups.push({ entry: { ...entry }, sources: new Set(platformSourceValues(entry)), watchCount: actualWatchCount(entry) });
      continue;
    }

    const group = groups.find((candidate) => sameDashboardEpisode(candidate.entry, entry));
    if (!group) {
      groups.push({ entry: { ...entry }, sources: new Set(platformSourceValues(entry)), watchCount: actualWatchCount(entry) });
      continue;
    }

    for (const source of platformSourceValues(entry)) group.sources.add(source);
    group.watchCount = Math.max(group.watchCount, actualWatchCount(entry));

    const currentTime = String(group.entry.watched_at || "");
    const entryTime = String(entry.watched_at || "");
    if (entryTime > currentTime) group.entry = { ...entry };

    // Keep useful metadata when the newest source row is sparse.
    for (const field of ["show_title", "show_imdb_id", "show_tmdb_id", "show_tvdb_id", "show_poster_url", "episode_title", "poster_url", "imdb_id", "tmdb_id", "tvdb_id"]) {
      if (!group.entry[field] && entry[field]) group.entry[field] = entry[field];
    }
  }

  return groups
    .map(({ entry, sources, watchCount }) => {
      const sourceValues = platformSourceValues({ ...entry, sources: [...sources] });
      return {
        ...entry,
        sources: sourceValues,
        watch_count: Math.max(Number(entry.watch_count) || 0, watchCount),
      };
    })
    .sort((left, right) => String(right.watched_at || "").localeCompare(String(left.watched_at || "")));
}

function historySourceBadges(entry = {}, options = {}) {
  return platformSourceValues(entry).map((source) => sourceBadgeHtml(source, options)).join(" ") || "None";
}

function tvShowHrefFromHistoryEntry(entry = {}, title = "") {
  const href = tvShowBaseHrefFromEpisode(entry, title);
  const season = Number(entry.season ?? entry.seasonNumber ?? entry.season_number ?? entry.parentIndexNumber ?? entry.ParentIndexNumber);
  const episode = Number(entry.episode ?? entry.episodeNumber ?? entry.episode_number ?? entry.indexNumber ?? entry.IndexNumber);
  if (Number.isInteger(season) && season >= 0) {
    return Number.isInteger(episode) && episode >= 1
      ? `${href}#season${season}ep${episode}`
      : `${href}#season${season}`;
  }
  return href;
}

function dashboardCardIdentity(entry = {}) {
  return String(entry.id ?? entry.media_key ?? progressRecordIdentity(entry));
}

function upNextPlaybackPositionKnown(entry = {}) {
  if (entry.playback_position_known === true) return true;
  if (entry.playback_position_known === false) return false;
  if (String(entry.queue_kind || "") !== "resume") return false;
  const providerItems = entry.provider_items || entry.providerItems || {};
  const hasProviderMembership = Object.entries(providerItems).some(([provider, ids]) => (
    ["plex", "emby", "jellyfin"].includes(String(provider || "").toLowerCase())
      && (Array.isArray(ids) ? ids.length : Boolean(ids))
  ));
  return !hasProviderMembership || Number(entry.position_ms || entry.positionMs || 0) > 0;
}

function hasActualResumeProgress(entry = {}) {
  return Number(entry.position_ms ?? entry.positionMs ?? 0) > 0
    || Number(entry.progress ?? 0) > 0;
}

function dashboardUpNextEpisodeTitle(entry, showTitle) {
  const storedTitle = String(entry.episode_title || entry.episodeTitle || "").trim();
  const generatedTitle = episodeTitle(entry.title || "", entry.episode);
  const code = episodeCode(entry.season, entry.episode);
  const show = String(showTitle || "").trim().toLowerCase();
  const isGeneratedLabel = (value) => {
    const normalized = String(value || "").trim().toLowerCase();
    if (!normalized) return true;
    if (show && code && (normalized === `${show} - ${code.toLowerCase()}` || normalized === `${show} ${code.toLowerCase()}`)) return true;
    return false;
  };

  if (storedTitle && !isGeneratedLabel(storedTitle)) return storedTitle;
  if (generatedTitle && generatedTitle !== String(entry.title || "").trim() && !isGeneratedLabel(generatedTitle)) return generatedTitle;
  return storedTitle && !isGeneratedLabel(storedTitle) ? storedTitle : "";
}

function findKnownShowPoster(entry = {}) {
  if (!entry || entry.media_type !== "episode") return "";
  const showTitle = slug(entry.show_title || showTitleFrom(entry.title) || "");
  const showTmdb = String(entry.show_tmdb_id || "").trim();
  const showTvdb = String(entry.show_tvdb_id || "").trim();
  const showImdb = String(entry.show_imdb_id || "").trim().toLowerCase();

  const match = (state.history || []).find((h) => {
    if (h.media_type !== "episode") return false;
    const matchesShow = (showTmdb && (String(h.show_tmdb_id || "") === showTmdb || String(h.tmdb_id || "") === showTmdb))
      || (showTvdb && (String(h.show_tvdb_id || "") === showTvdb || String(h.tvdb_id || "") === showTvdb))
      || (showImdb && String(h.show_imdb_id || h.imdb_id || "").toLowerCase() === showImdb)
      || (showTitle && slug(h.show_title || showTitleFrom(h.title) || "") === showTitle);
    return Boolean(matchesShow && isLocalArtworkUrl(h.show_poster_url || h.canonical_poster_url));
  });

  // Episode poster_url can be an episode still. Only shared show artwork is
  // safe to use as the fallback for a dashboard card that represents a show.
  const poster = match?.show_poster_url || match?.canonical_poster_url || "";
  return isLocalArtworkUrl(poster) ? poster : "";
}

function findKnownSeasonPoster(entry = {}) {
  if (!entry || entry.media_type !== "episode") return "";
  const direct = entry.season_poster_url || entry.seasonPosterUrl || "";
  if (isLocalArtworkUrl(direct)) return direct;
  const season = Number(entry.season ?? entry.seasonNumber ?? entry.season_number);
  if (!Number.isInteger(season)) return "";
  const showTitle = slug(entry.show_title || showTitleFrom(entry.title) || "");
  const showTmdb = String(entry.show_tmdb_id || "").trim();
  const showTvdb = String(entry.show_tvdb_id || "").trim();
  const showImdb = String(entry.show_imdb_id || "").trim().toLowerCase();
  const match = (state.history || []).find((h) => {
    if (h.media_type !== "episode" || Number(h.season) !== season) return false;
    if (showTmdb && (String(h.show_tmdb_id || "") === showTmdb || String(h.tmdb_id || "") === showTmdb)) return true;
    if (showTvdb && (String(h.show_tvdb_id || "") === showTvdb || String(h.tvdb_id || "") === showTvdb)) return true;
    if (showImdb && String(h.show_imdb_id || h.imdb_id || "").toLowerCase() === showImdb) return true;
    if (showTitle && slug(h.show_title || showTitleFrom(h.title) || "") === showTitle) return true;
    return false;
  });
  const poster = match?.season_poster_url || match?.seasonPosterUrl || "";
  return isLocalArtworkUrl(poster) ? poster : "";
}

export function renderDashboardHistoryPageCard(entry, options = {}) {
  const isUpNext = Boolean(options.upNext || entry.isUpNext || entry.up_next);
  // Search results are not watch records: no menu, watch dates, or app badges.
  const searchResult = Boolean(options.searchResult);
  const isPendingRemoval = isUpNext && entry.pending_removal === true;
  const isSaving = isUpNext && entry.saving === true;
  const isEpisode = entry.media_type === "episode";
  const isResume = isUpNext && String(entry.queue_kind || "") === "resume";
  const playbackPositionKnown = !isUpNext || upNextPlaybackPositionKnown(entry);
  let displayTitle = entry.title;
  let epTitle = "";
  let href = "";
  const cardId = dashboardCardIdentity(entry);

  if (isEpisode) {
    displayTitle = entry.show_title || showTitleFrom(entry.title);
    const resolved = isUpNext
      ? { epTitle: dashboardUpNextEpisodeTitle(entry, displayTitle), needsResolve: false }
      : resolveEpisodeTitle(entry);
    epTitle = resolved.epTitle;

    const canonicalShowName = entry.show_title || showName(entry.title);
    href = tvShowHrefFromHistoryEntry(entry, canonicalShowName);
  } else {
    href = entry.tmdb_id ? movieTmdbHref(entry.tmdb_id, entry.title) : movieHref(entry);
  }

  const sources = platformSourceValues(entry);
  const iconOnlyBadges = !options.explorer;
  const sourceBadge = isResume ? resumeAppBadges(entry) : historySourceBadges(entry, { iconOnly: iconOnlyBadges });
  const posterLabel = `View ${displayTitle || "media"}`;
  const suppliedShowPoster = entry.show_poster_url || entry.canonical_poster_url || entry.canonicalPosterUrl || "";
  const knownShowPoster = (isEpisode && (!suppliedShowPoster || suppliedShowPoster.startsWith("/api/poster")))
    ? findKnownShowPoster(entry)
    : "";
  const effectiveShowPoster = knownShowPoster || suppliedShowPoster;
  // An episode card shows its season's poster when the series has one, and
  // the series poster otherwise. If the season image fails to load, the
  // image falls back to the series poster (see images.js).
  const knownSeasonPoster = isEpisode && !entry.prefer_show_poster
    ? (entry.season_poster_url || findKnownSeasonPoster(entry))
    : "";
  const effectiveEpisodePoster = knownSeasonPoster || effectiveShowPoster;
  const posterIdentity = entry.id ?? entry.media_key ?? "";
  const hasLocalArtwork = isLocalArtworkUrl(knownSeasonPoster) || isLocalArtworkUrl(entry.poster_url) || isLocalArtworkUrl(effectiveShowPoster);
  const directPosterUrl = !searchResult && !isUpNext && posterIdentity && !hasLocalArtwork
    ? `/api/poster?format=image&id=${encodeURIComponent(String(posterIdentity))}`
    : "";
  const posterEntry = {
    ...entry,
    ...(isEpisode && effectiveEpisodePoster
      ? {
        poster_url: effectiveEpisodePoster,
        show_poster_url: effectiveShowPoster || entry.show_poster_url,
        season_poster_url: knownSeasonPoster,
        fit_season_poster: knownSeasonPoster && options.fitSeasonPoster ? {
          season: entry.season,
          tmdbId: entry.show_tmdb_id,
          tvdbId: entry.show_tvdb_id,
          imdbId: entry.show_imdb_id,
          title: displayTitle,
        } : null,
        prefer_raw_poster: true,
      }
      : {}),
    ...(directPosterUrl ? { poster_url: directPosterUrl, show_poster_url: "", prefer_raw_poster: true } : {}),
    cache_only_artwork: !searchResult && !directPosterUrl,
    // Search results with no artwork say so on the card instead of staying blank.
    ...(searchResult ? { no_poster_label: "No poster available" } : {}),
  };
  const posterHtml = posterMarkup(posterEntry, "history-page-poster");
  const posterLink = isUpNext
    ? `<a class="history-card-poster-link" href="${escapeAttribute(href)}" data-media-card-href="${escapeAttribute(href)}" aria-label="${escapeAttribute(posterLabel)}">${posterHtml}</a>`
    : posterHtml;
  const titleHtml = isUpNext
    ? `<a class="history-card-title history-card-title-link" href="${escapeAttribute(href)}" data-media-card-href="${escapeAttribute(href)}" title="${escapeAttribute(displayTitle)}">${escapeHtml(displayTitle)}</a>`
    : `<b class="history-card-title" title="${escapeAttribute(displayTitle)}">${escapeHtml(displayTitle)}</b>`;
  const titleRowHtml = isUpNext
    ? `<div class="history-card-title-row">${titleHtml}${options.upNextChecking ? `<span class="up-next-checking-status" role="status">Checking…</span>` : ""}</div>`
    : titleHtml;
  const menuHtml = searchResult ? "" : options.menuHtml ?? (isUpNext
    ? `${posterOverflowMenu(entry, { menuMode: "up-next", showTitle: displayTitle, title: displayTitle, label: displayTitle, mediaType: isEpisode ? "tv" : "movie", kind: isEpisode ? "episode" : "movie", queueKind: entry.queue_kind })}${droppedTitleActionHtml(isEpisode ? { media_type: "show", title: entry.show_title || displayTitle, tmdb_id: entry.show_tmdb_id || "", tvdb_id: entry.show_tvdb_id || "", imdb_id: entry.show_imdb_id || "", year: entry.show_year || "", poster_url: effectiveShowPoster || "" } : { media_type: "movie", title: entry.title || displayTitle, tmdb_id: entry.tmdb_id || "", tvdb_id: entry.tvdb_id || "", imdb_id: entry.imdb_id || "", year: entry.year || entry.release_date || "" }, { card: true })}`
    : posterOverflowMenu(entry, isEpisode ? { showTitle: displayTitle, label: displayTitle } : {}));
  const cardClass = [
    "history-page-card",
    "dashboard-history-page-card",
    "dashboard-up-next-card",
    options.explorer ? "explorer-history-card" : "",
    options.explorerClass || "",
    isSaving ? "up-next-card-saving" : "",
    isPendingRemoval ? "up-next-card-removing" : "",
  ].filter(Boolean).join(" ");
  const cardOpen = isUpNext
    ? `<article class="${cardClass}"${cardArtAttribute(entry)}${isSaving ? ` aria-busy="true"` : ""} data-up-next-card-id="${escapeAttribute(cardId)}" data-up-next-queue-kind="${isResume ? "resume" : "next_up"}">`
    : `<a class="${cardClass}"${cardArtAttribute(entry)} data-history-id="${escapeAttribute(cardId)}"${options.explorerAttributes || ""} href="${escapeAttribute(options.explorerHref || href)}">`;
  const cardClose = isUpNext ? "</article>" : "</a>";
  const showProgress = isResume && playbackPositionKnown && hasActualResumeProgress(entry);
  const partProgress = showProgress ? partWatchedProgress(entry) : 0;
  const footerHtml = `
        <div class="history-card-footer">
          <span class="meta-label">${sources.length > 1 ? "Apps Used:" : "App Used:"}</span>
          <span class="history-card-apps">${sourceBadge}</span>
        </div>
      `;

  // Dashboard cards show Season/Ep right under the episode name and drop the
  // "Available" row and the watch-count pill. Explorer (Library) cards stand
  // for a whole show, so they carry no Season/Ep at all.
  const seasonEpisodeBelowName = isEpisode && !options.explorer;
  const seasonEpisodeRow = `
          <div class="history-card-meta-row">
            <span class="meta-label">Season/Ep:</span>
            <span class="meta-value">${escapeHtml(isUpNext ? [episodeCode(entry.display_season ?? entry.season, entry.display_episode ?? entry.episode), entry.episode_order_label].filter(Boolean).join(" · ") : episodeCode(entry.season, entry.episode))}</span>
          </div>`;
  const metaRows = [
    !isUpNext ? `
          <div class="history-card-meta-row">
            <span class="meta-label">Last Played:</span>
            <span class="meta-value">${formatDate(entry.watched_at)}</span>
          </div>` : "",
    !isUpNext && options.explorer && actualWatchLabel(entry) ? `
          <div class="history-card-meta-row">
            <span class="meta-value history-card-watch-count">${escapeHtml(actualWatchLabel(entry))}</span>
          </div>` : "",
  ].filter(Boolean);
  const metaHtml = !searchResult && metaRows.length ? `<div class="history-card-meta">${metaRows.join("")}
        </div>` : "";

  // Up next cards show the progress bar above the "App Used" footer.
  const remainingText = showProgress
    ? formatRemainingDuration(entry.position_ms ?? entry.positionMs, entry.duration_ms ?? entry.durationMs)
    : "";
  const progressCopyHtml = `<span class="up-next-progress-copy"><span class="part-watched-progress-text">${partProgress}% watched</span>${remainingText ? `<span class="up-next-remaining-text">· ${escapeHtml(remainingText)}</span>` : ""}</span>`;
  const progressHtml = showProgress ? `
          <div class="part-watched-progress-container up-next-progress-container">
            <div class="part-watched-progress-bar"><div class="part-watched-progress-fill" style="width: ${partProgress}%;"></div></div>
            <div class="up-next-progress-row">
              ${progressCopyHtml}
              <button class="icon-button up-next-clear-button" type="button" aria-label="Clear progress" title="Clear progress" data-up-next-clear="${escapeAttribute(cardId)}">Clear</button>
            </div>
          </div>
        ` : "";
  const cuesHtml = isUpNext ? upNextCardCuesHtml(entry) : "";
  const cardBannerHtml = upNextCardBannerHtml(entry);

  return `
    ${cardOpen}
      ${cardBannerHtml}
      <div class="history-card-poster-wrapper">
        ${posterLink}
        ${menuHtml}
      </div>
      <div class="history-card-details">
        <div class="history-card-header">
          ${titleRowHtml}
          ${options.explorerSummary !== undefined ? `<p class="history-card-summary" data-overview-text>${escapeHtml(options.explorerSummary)}</p>` : isEpisode ? `<span class="history-card-episode"${!isUpNext ? ` data-episode-title-key="${escapeAttribute(dashboardEpisodeTitleKey(entry))}"` : ""} title="${escapeAttribute(epTitle)}">${escapeHtml(epTitle)}</span>` : ""}
          ${seasonEpisodeBelowName ? seasonEpisodeRow : ""}
          ${cuesHtml}
          ${options.searchActionsHtml || ""}
        </div>
        ${metaHtml}
        ${progressHtml}
        ${searchResult ? "" : footerHtml}
        ${isUpNext ? entry.orderControls || "" : ""}
      </div>
    ${cardClose}
  `;
}

export function renderDashboardUpNextCard(entry) {
  return renderDashboardHistoryPageCard({ ...entry, up_next: true }, { upNext: true, upNextChecking: entry.checking === true });
}

export function observeDashboardPosters() {
  state.dashboardPosterObserver?.disconnect();
  if (!("IntersectionObserver" in window)) return;

  state.dashboardPosterObserver = new IntersectionObserver(
    async (entries) => {
      const fallbacks = entries
        .filter((entry) => entry.isIntersecting && entry.target.classList.contains("poster-fallback"))
        .map((entry) => entry.target);

      if (!fallbacks.length) return;

      const hydrateOne = async (fallback) => {
        const posterId = fallback.dataset.posterId;
        if (!posterId) return;
        if (isDemoMode()) return;

        const posterUrl = await lookupPosterUrl(posterId, { allowNetwork: true });
        const safeUrl = safePosterElementUrl(posterUrl);
        if (!fallback.isConnected || !fallback.classList.contains("poster-fallback")) return;

        const image = document.createElement("img");
        image.className = fallback.className.replace(/\bposter-fallback\b/g, "").trim() || fallback.className;
        bindPosterImageErrorHandler(image, { allowNetwork: true });
        // Keep a visible dashboard gap recoverable even when an older negative
        // lookup is cached in the browser: the image form re-runs the same
        // authenticated server resolver and redirects to local artwork.
        image.src = encodeURI(safeUrl || `/api/poster?format=image&id=${encodeURIComponent(posterId)}`);
        image.alt = `${fallback.getAttribute("aria-label") || "Media poster"}`;
        image.loading = "lazy";
        image.decoding = "async";
        image.referrerPolicy = "no-referrer";
        image.dataset.posterId = posterId;
        fallback.replaceWith(image);
      };

      // Each IntersectionObserver batch is just the handful of cards that
      // scrolled into view, not the whole row - no need to serialize them.
      await Promise.allSettled(fallbacks.map(hydrateOne));
    },
    { rootMargin: "200px" },
  );

  const tvRow = elements.tvHistoryRow;
  const movieRow = elements.movieHistoryRow;
  const rows = [
    tvRow,
    movieRow,
  ].filter(Boolean);
  for (const row of rows) {
    for (const fallback of row.querySelectorAll("[data-poster-id].poster-fallback")) {
      state.dashboardPosterObserver.observe(fallback);
    }
  }
}

function setDashboardHistoryRowMode(row) {
  row?.classList.add("dashboard-history-card-row");
}

const DASHBOARD_CARD_MOTION_MS = 280;
const DASHBOARD_CARD_EXIT_MS = 200;

function dashboardMotionReduced() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function dashboardRowCards(row) {
  if (!row) return [];
  return [...row.children].filter((node) => node.matches?.(
    "[data-history-id], [data-collapsed-run-key], [data-up-next-card-id], [data-now-playing-card-id], .shared-media-card",
  ));
}

function dashboardRowCardKey(node) {
  return String(
    node?.dataset?.historyId
      || node?.dataset?.collapsedRunKey
      || node?.dataset?.upNextCardId
      || node?.dataset?.nowPlayingCardId
      || node?.dataset?.mediaCardKey
      || "",
  );
}

function clearDashboardMotionStyles(node) {
  node.classList.remove("dashboard-card-motion", "dashboard-card-enter");
  node.style.removeProperty("transition");
  node.style.removeProperty("transform");
}

function dashboardCardPosterElement(card) {
  return card?.querySelector?.(
    ".history-card-poster-wrapper img, .history-card-poster-wrapper .poster-fallback, "
      + ".now-poster-large-wrapper img, .now-poster-large-wrapper .poster-fallback, "
      + ".shared-media-card-poster img, .shared-media-card-poster .poster-fallback",
  ) || null;
}

function dashboardCardPosterKey(poster) {
  if (!poster) return "";
  const posterId = String(poster.getAttribute("data-poster-id") || "");
  if (posterId) return `id:${posterId}`;
  return `src:${String(poster.currentSrc || poster.getAttribute("src") || "")}`;
}

function dashboardCardRenderSignature(card) {
  if (!card) return "";
  const clone = card.cloneNode(true);
  clone.classList.remove("dashboard-card-motion", "dashboard-card-enter", "dashboard-card-exit");
  clone.style.removeProperty("transition");
  clone.style.removeProperty("transform");

  const poster = dashboardCardPosterElement(clone);
  if (poster) poster.replaceWith(document.createTextNode("__poster__"));
  for (const progressFill of clone.querySelectorAll(".part-watched-progress-fill, .now-card-progress-fill")) {
    progressFill.style.width = "__progress__";
  }
  for (const progressText of clone.querySelectorAll(".part-watched-progress-text, .now-card-progress-text")) {
    progressText.textContent = "__progress_text__";
  }
  for (const remainingText of clone.querySelectorAll(".up-next-remaining-text")) {
    remainingText.textContent = "__remaining_text__";
  }
  return clone.outerHTML;
}

function preserveDashboardCardArtwork(currentCard, nextCard) {
  const currentPoster = dashboardCardPosterElement(currentCard);
  const nextPoster = dashboardCardPosterElement(nextCard);
  if (!currentPoster || !nextPoster) return;
  if (dashboardCardPosterKey(currentPoster) !== dashboardCardPosterKey(nextPoster)) return;
  nextPoster.replaceWith(currentPoster);
}

// Reconcile a live card row by identity. Existing cards stay mounted when
// their rendered content is unchanged, and changed cards reuse their poster
// node when the artwork identity is unchanged. This keeps an SSE update from
// rebuilding every sibling card (or making the browser decode every poster)
// just because one item changed.
export function reconcileDashboardCardRow(row, html) {
  if (!row) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const CARD_SELECTOR = "[data-history-id], [data-collapsed-run-key], [data-up-next-card-id], [data-now-playing-card-id], .shared-media-card";
  const nextChildren = [...template.content.children];
  const nextCards = nextChildren.filter((node) => node.matches?.(CARD_SELECTOR));
  const nextNonCards = nextChildren.filter((node) => !node.matches?.(CARD_SELECTOR));
  const currentCards = dashboardRowCards(row);

  // Empty/loading/error states have no keyed cards to reconcile.
  if (!nextCards.length || !currentCards.length) {
    row.innerHTML = html;
    return;
  }

  for (const child of [...row.children]) {
    if (!child.matches?.(CARD_SELECTOR)) child.remove();
  }
  for (let i = 0; i < nextNonCards.length; i += 1) {
    row.insertBefore(nextNonCards[i], row.children[i] || null);
  }
  const offset = nextNonCards.length;

  const currentByKey = new Map(currentCards.map((card) => [dashboardRowCardKey(card), card]));
  const nextKeys = new Set(nextCards.map(dashboardRowCardKey));
  for (let index = 0; index < nextCards.length; index += 1) {
    const nextCard = nextCards[index];
    const key = dashboardRowCardKey(nextCard);
    let currentCard = currentByKey.get(key);
    if (currentCard) {
      if (dashboardCardRenderSignature(currentCard) !== dashboardCardRenderSignature(nextCard)) {
        preserveDashboardCardArtwork(currentCard, nextCard);
        currentCard.replaceWith(nextCard);
        currentCard = nextCard;
        currentByKey.set(key, currentCard);
      }
      const cardAtPosition = row.children[offset + index];
      if (cardAtPosition !== currentCard) row.insertBefore(currentCard, cardAtPosition || null);
      continue;
    }
    row.insertBefore(nextCard, row.children[offset + index] || null);
    currentByKey.set(key, nextCard);
  }

  for (const card of dashboardRowCards(row)) {
    if (!nextKeys.has(dashboardRowCardKey(card))) card.remove();
  }
}

function renderDashboardHistoryRow(row, nextHtml, visibleItems = []) {
  if (!row || row.dataset.renderedHtml === nextHtml) return;
  row.dataset.renderedHtml = nextHtml;
  updateDashboardRowWithMotion(row, nextHtml, {
    onCommitted: () => {
      hydratePosters(row, { allowNetwork: true });
      for (const entry of visibleItems) {
        if (entry?.media_type === "episode") {
          scheduleDashboardEpisodeTitleResolution(entry);
        }
      }
    },
  });
}

// Replace a dashboard row while preserving the visual position of cards that
// remain in the row. The server sends a fresh ordered snapshot, so a small
// FLIP pass gives existing cards a natural slide when a new watch arrives and
// lets newly inserted cards enter without animating width/height or causing a
// layout jump. `exitKeys` is used by Up Next so a watched item gets a short
// fade before the new snapshot takes its place.
export function updateDashboardRowWithMotion(row, html, { exitKeys = [], onCommitted } = {}) {
  if (!row) return;
  const previousCards = dashboardRowCards(row);
  const previousPositions = new Map(previousCards.map((card) => [dashboardRowCardKey(card), card.getBoundingClientRect()]));
  const previousKeys = previousCards.map(dashboardRowCardKey);
  const exitSet = new Set((exitKeys || []).map((key) => String(key)));
  const token = Number(row.dataset.motionToken || 0) + 1;
  row.dataset.motionToken = String(token);

  const commit = () => {
    if (Number(row.dataset.motionToken) !== token) return;
    reconcileDashboardCardRow(row, html);
    const nextCards = dashboardRowCards(row);
    const nextKeys = nextCards.map(dashboardRowCardKey);
    const membershipChanged = previousKeys.length !== nextKeys.length
      || previousKeys.some((key, index) => key !== nextKeys[index]);
    const shouldAnimate = previousCards.length > 0 && membershipChanged && !dashboardMotionReduced();

    if (shouldAnimate) {
      const previousKeySet = new Set(previousKeys);
      for (const card of nextCards) {
        const key = dashboardRowCardKey(card);
        if (!previousKeySet.has(key)) {
          card.classList.add("dashboard-card-enter");
          continue;
        }
        const from = previousPositions.get(key);
        if (!from) continue;
        const to = card.getBoundingClientRect();
        const deltaX = from.left - to.left;
        const deltaY = from.top - to.top;
        if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) continue;
        card.classList.add("dashboard-card-motion");
        card.style.transition = "none";
        card.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0)`;
        requestAnimationFrame(() => {
          if (!card.isConnected) return;
          card.style.transition = `transform ${DASHBOARD_CARD_MOTION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          card.style.transform = "";
          window.setTimeout(() => clearDashboardMotionStyles(card), DASHBOARD_CARD_MOTION_MS + 40);
        });
      }
      window.setTimeout(() => {
        for (const card of dashboardRowCards(row)) clearDashboardMotionStyles(card);
      }, DASHBOARD_CARD_MOTION_MS + 80);
    }

    onCommitted?.();
  };

  const exitingCards = previousCards.filter((card) => exitSet.has(dashboardRowCardKey(card)));
  if (exitingCards.length && !dashboardMotionReduced()) {
    exitingCards.forEach((card) => card.classList.add("dashboard-card-exit"));
    window.setTimeout(commit, DASHBOARD_CARD_EXIT_MS);
    return;
  }
  commit();
}

if (typeof document !== "undefined") {
  document.addEventListener("plekt:now-playing-items-changed", () => {
    if (state.activeView === "dashboard") renderDashboardHistoryRows();
  });
}

function emptyArchiveText() {
  const text = "Watches appear here after you connect a media server or watch tracker, import your history, or mark a title as watched.";
  return isDemoMode() ? text : `${text} <a href="/setup" data-empty-setup-link>Open setup</a>`;
}

function renderDashboardHistoryRows() {
  if (state.historyLoading || state.historyLoadError) {
    const title = state.historyLoading ? "Loading watch history…" : "Watch history is unavailable";
    const detail = state.historyLoading ? "Checking the latest server data." : "The latest watch history could not be loaded.";
    for (const row of [elements.tvHistoryRow, elements.movieHistoryRow]) {
      if (!row) continue;
      row.innerHTML = `<div class="empty-log"><b>${escapeHtml(title)}</b><span>${escapeHtml(detail)}</span></div>`;
      delete row.dataset.renderedHtml;
    }
    return;
  }

  // A playing or paused episode shows only in Now Playing until its watch finishes.
  const tvHistory = withoutLiveNowItems(mergeDashboardHistoryEntries(state.history.filter((entry) => entry.media_type === "episode")), state.activeSessions || []);
  const movieHistory = withoutLiveNowItems(dedupeMediaRecords(state.history.filter((entry) => entry.media_type === "movie"), "movies"), state.activeSessions || []);
  const tvItems = tvHistory;
  const movieItems = movieHistory;

  let visibleTv = [];
  let visibleMovies = [];

  if (elements.tvHistoryRow) {
    if (!tvItems.length) {
      elements.tvHistoryRow.innerHTML = `
        <div class="empty-log">
          <b>${state.history.length ? "No TV history in this preview" : "No watch history yet"}</b>
          <span>${state.history.length ? "New watched episodes will appear here." : emptyArchiveText()}</span>
        </div>
      `;
      delete elements.tvHistoryRow.dataset.renderedHtml;
    } else {
      const tvFitLimit = getRowFitLimit(elements.tvHistoryRow);
      const tvUnits = dashboardTvRowUnits(tvItems).slice(0, tvFitLimit);
      visibleTv = tvUnits.flatMap((unit) => unit.entries);
      const nextTvHtml = tvUnits
        .map((unit, index) => renderDashboardTvRowUnit(unit, (entry) => renderDashboardHistoryPageCard({ ...entry, eager_poster: index < 6 }, { fitSeasonPoster: true })))
        .join("");
      renderDashboardHistoryRow(elements.tvHistoryRow, nextTvHtml, visibleTv);
    }
  }

  if (elements.movieHistoryRow) {
    if (!movieItems.length) {
      elements.movieHistoryRow.innerHTML = `
        <div class="empty-log">
          <b>${state.history.length ? "No movie history in this preview" : "No watch history yet"}</b>
          <span>${state.history.length ? "New watched movies will appear here." : emptyArchiveText()}</span>
        </div>
      `;
      delete elements.movieHistoryRow.dataset.renderedHtml;
    } else {
      const movieFitLimit = getRowFitLimit(elements.movieHistoryRow);
      visibleMovies = movieItems.slice(0, movieFitLimit);
      const nextMovieHtml = visibleMovies
        .map((entry, index) => renderDashboardHistoryPageCard({ ...entry, eager_poster: index < 6 }))
        .join("");
      renderDashboardHistoryRow(elements.movieHistoryRow, nextMovieHtml, visibleMovies);
    }
  }

  observeDashboardPosters();
}
bindDashboardRuns(renderDashboardHistoryRows);

// Reconciles only the dashboard history surfaces after an SSE-triggered
// background fetch. The rest of the dashboard stays untouched, including
// Now Playing, scroll positions, and any open controls.
export function refreshDashboardHistoryInPlace() {
  renderDashboardHistoryRows();
}

export function renderDashboard() {
  setDashboardHistoryRowMode(elements.tvHistoryRow);
  setDashboardHistoryRowMode(elements.movieHistoryRow);
  renderDashboardHistoryRows();
}

export function updateDashboardSplitState() {
  if (!elements.timelineView) return;
  const playing = state.activeSessions.length > 0;
  elements.timelineView.dataset.dashState = playing ? "playing" : "idle";
}

// Forgets the resume positions media detail pages added since the last visit.
export function resetPartWatchedView() {
  state.partWatchedRaw = [];
}
