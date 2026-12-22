import { buildAuthHeaders } from "./auth.js?v=2.7.1.0.1";
import { state } from "./state.js?v=2.7.1.0.1";
import { escapeHtml, escapeAttribute, slug, showName, tvShowTmdbHref, tvShowTvdbHref, platformBadge, sourceClass, formatDate, sanitizeTitle, episodeTitle } from "./utils.js?v=2.7.1.0.1";
import { posterMarkup } from "./images.js?v=2.7.1.0.1";
import { renderSyncStatusDot, isWatchedHistoryAction } from "./sync.js?v=2.7.1.0.1";
import { renderDashboardHistoryPageCard } from "./dashboard.js?v=2.7.1.0.1";
import { nextAiringCell, mergeShowAiringMetadata } from "./stats.js?v=2.7.1.0.1";

export function firstAlphaLetter(title) {
  if (!title) return "#";
  const stripped = String(title).replace(/^(the |a |an )/i, "").trim();
  const ch = stripped.charAt(0).toUpperCase();
  return /[A-Z]/.test(ch) ? ch : "#";
}
export function currentExplorerView() {
  if (state.explorerMode === "shows" && state.explorerSortShows === "next_air_asc") return "list";
  if (window.matchMedia("(max-width: 760px)").matches) return "posters";
  return state.explorerMode === "shows" ? state.explorerViewShows : state.explorerViewMovies;
}
export function currentExplorerSort() {
  return state.explorerMode === "shows" ? state.explorerSortShows : state.explorerSortMovies;
}
export function resolvedTmdbCache(mediaType, tmdbId, title) {
  if (!tmdbId && !title) return null;
  const baseKey = `${mediaType}|${tmdbId || ""}|${String(title || "").toLowerCase()}`;
  const keys = [baseKey, `${baseKey}||`];
  for (const key of keys) {
    const cached = state.tmdbDetailsCache.get(key);
    if (cached && typeof cached.then !== "function") return cached;
  }
  return null;
}
export function regularTmdbSeasonCount(details = {}) {
  const regularSeasons = Array.isArray(details?.seasons)
    ? details.seasons.filter((season) => Number(season.season_number ?? season.season) > 0).length
    : 0;
  const count = regularSeasons || Number(details?.number_of_seasons || 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}
// ---------------------------------------------------------------------------
// Rewatch badge - shown wherever a card/row has more than one actual watch.
// Dashboard preview rows carry watch_count rather than the full playHistory;
// detail/history rows carry the full list.
// ---------------------------------------------------------------------------
function actualWatchCount(entry = {}) {
  const explicit = Number(entry.watch_count ?? entry.total_watches);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const historyCount = Array.isArray(entry.playHistory) ? entry.playHistory.length : 0;
  return historyCount || (entry.watched_at ? 1 : 0);
}

export function rewatchBadge(entry) {
  const count = actualWatchCount(entry);
  if (count < 2) return "";
  return `<span class="rewatch-badge" title="${count} actual watches">&#8635; &times;${count}</span>`;
}
export function mergeShowDetail(show = {}) {
  if (!show?.title) return null;
  const showIds = providerIdentityTokens(show);
  const showKey = slug(show.title);
  let existingIndex = state.showsRaw.findIndex((item) => {
    const itemIds = providerIdentityTokens(item);
    if (showIds.length && itemIds.length) return showIds.some((id) => itemIds.includes(id));
    // A provider-identified record must not absorb a title-only record: doing
    // so would make two same-title series share the first record's history.
    if (showIds.length || itemIds.length) return false;
    return slug(item.title) === showKey;
  });
  // Two records can hold non-overlapping provider ids for the same series: a
  // Fix Match rematch moves a show off its TMDB id onto a TVDB one, so a list
  // record loaded before the rematch and the server record fetched after it
  // share no id at all. Appending a second record for the title rather than
  // replacing that one leaves the pre-rematch copy earlier in state.showsRaw,
  // and every reader that resolves a show by title slug - renderImmersiveShowModal
  // included - keeps finding the stale copy. That is what left a deleted watch
  // date on an open detail page until a reload rebuilt the list: the refetch
  // after the delete landed in a record nothing renders from. The server
  // resolves /api/show by title, so a slug collision is the same group.
  if (existingIndex < 0) {
    existingIndex = state.showsRaw.findIndex((item) => slug(item.title) === showKey);
  }
  if (existingIndex >= 0) {
    state.showsRaw[existingIndex] = { ...state.showsRaw[existingIndex], ...show };
    return state.showsRaw[existingIndex];
  }
  state.showsRaw.push(show);
  return show;
}

function providerIdentityTokens(show = {}) {
  const ids = [];
  const imdbId = show.show_imdb_id || show.imdb_id;
  const tmdbId = show.show_tmdb_id || show.tmdb_id;
  const tvdbId = show.show_tvdb_id || show.tvdb_id;
  if (imdbId) ids.push(`imdb:${String(imdbId).toLowerCase()}`);
  if (tmdbId) ids.push(`tmdb:${String(tmdbId).toLowerCase()}`);
  if (tvdbId) ids.push(`tvdb:${String(tvdbId).toLowerCase()}`);
  return ids;
}

// One episode-page load asked /api/show four times, through different code
// paths and with two different parameter shapes, and got the same 27,912-byte
// answer every time. In-flight dedupe alone could not collapse that: the calls
// are not all concurrent, and a URL key does not match across the shapes. These
// index a resolved show under every identifier that resolves to it, so a later
// lookup by any one of them hits the same entry.
//
// The window is deliberately short. /api/show carries authoritative watched
// rows and dates, so this exists to collapse one page's worth of duplicate
// lookups, not to hold state across a user's actions - and any mutation clears
// it through clearDerivedUiCaches().
const SHOW_DETAIL_CACHE_TTL_MS = 10_000;

function showLookupTokens(show = {}) {
  const tokens = providerIdentityTokens(show);
  const id = show.id || show.show_id;
  if (id) tokens.push(`id:${String(id).toLowerCase()}`);
  const title = show.title || show.show_title;
  if (title) tokens.push(`title:${slug(title)}`);
  return tokens;
}

export function cachedShowDetail(hints = {}) {
  for (const token of showLookupTokens(hints)) {
    const cacheKey = state.showDetailAliases.get(token);
    if (!cacheKey) continue;
    const entry = state.showDetailCache.get(cacheKey);
    if (!entry) continue;
    if (Date.now() - entry.ts > SHOW_DETAIL_CACHE_TTL_MS) {
      state.showDetailCache.delete(cacheKey);
      continue;
    }
    return entry.show;
  }
  return null;
}

export function rememberShowDetail(show) {
  if (!show) return show;
  const tokens = showLookupTokens(show);
  if (!tokens.length) return show;
  const cacheKey = tokens[0];
  state.showDetailCache.set(cacheKey, { show, ts: Date.now() });
  for (const token of tokens) state.showDetailAliases.set(token, cacheKey);
  return show;
}

// The cache above can only index a show that resolved, so a title that is not
// in the library was never remembered and every re-render re-asked for it. A
// detail page opened from a recommendation rail did this six times in one load
// - the same three lookup shapes twice over - and each one is a 404 in the
// browser console. Remember the miss too, under the same identity tokens, so
// one page load asks once.
//
// A miss is at least as perishable as a hit - importing or syncing a title
// turns it into a real record - so this matches, and never exceeds, the
// positive cache's window, and is cleared by clearDerivedUiCaches() on any
// mutation just as that one is. It cannot be much shorter than a page load: at
// 5s a detail page whose provider work took 5.4s outlived its own miss entries
// and asked again on the re-render.
const SHOW_DETAIL_MISS_TTL_MS = SHOW_DETAIL_CACHE_TTL_MS;

export function cachedShowDetailMiss(hints = {}) {
  for (const token of showLookupTokens(hints)) {
    const ts = state.showDetailMisses.get(token);
    if (ts === undefined) continue;
    if (Date.now() - ts > SHOW_DETAIL_MISS_TTL_MS) {
      state.showDetailMisses.delete(token);
      continue;
    }
    return true;
  }
  return false;
}

export function rememberShowDetailMiss(hints = {}) {
  const now = Date.now();
  for (const token of showLookupTokens(hints)) state.showDetailMisses.set(token, now);
}

export async function loadShowDetail(show = {}) {
  const showTitle = show.title || "";
  const showTmdbId = show.tmdb_id || show.show_tmdb_id || "";
  const showTvdbId = show.tvdb_id || show.show_tvdb_id || "";
  const showImdbId = show.imdb_id || show.show_imdb_id || "";
  const showKey = slug(showTitle);
  const identityKey = providerIdentityTokens(show)[0] || "";
  const cacheKey = identityKey || show.id || showKey || showTitle;
  if (!cacheKey) return null;
  const alreadyResolved = cachedShowDetail(show);
  if (alreadyResolved) return alreadyResolved;
  if (state.showDetailInflight.has(cacheKey)) return state.showDetailInflight.get(cacheKey);
  const request = (async () => {
    const url = new URL("/api/show", window.location.origin);
    if (show.id) url.searchParams.set("id", show.id);
    if (showTitle) url.searchParams.set("title", showTitle);
    if (showTmdbId) url.searchParams.set("tmdbId", showTmdbId);
    if (showTvdbId) url.searchParams.set("tvdbId", showTvdbId);
    if (showImdbId) url.searchParams.set("imdbId", showImdbId);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      let response = await fetch(url, { headers: buildAuthHeaders(state.token), cache: "no-store", signal: controller.signal });
      let body = await response.json().catch(() => ({}));
      // Episode rows can carry a provider id for the episode rather than the
      // series. If that stale identity cannot resolve, retry by the trusted
      // show title so the detail page can still receive its authoritative
      // watched rows and dates.
      if (!response.ok && response.status === 404 && showTitle && url.searchParams.get("title")) {
        const titleUrl = new URL("/api/show", window.location.origin);
        titleUrl.searchParams.set("title", showTitle);
        response = await fetch(titleUrl, { headers: buildAuthHeaders(state.token), cache: "no-store", signal: controller.signal });
        body = await response.json().catch(() => ({}));
      }
      if (!response.ok) throw new Error(body.error || `Show detail failed ${response.status}`);
      return rememberShowDetail(mergeShowDetail(body.show || null));
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("Show detail request timed out");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  })().finally(() => state.showDetailInflight.delete(cacheKey));
  state.showDetailInflight.set(cacheKey, request);
  return request;
}
// ---------------------------------------------------------------------------
// Legacy in-memory explorer helpers (used by old show grouping path)
// ---------------------------------------------------------------------------
export function matchesExplorerSearch(entry = {}, search = "") {
  const needle = String(search || "").trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    entry.title,
    entry.imdb_id,
    entry.tmdb_id,
    entry.tvdb_id,
    entry.source,
    entry.season,
    entry.episode,
  ]
    .filter((value) => value != null && String(value).trim())
    .map((value) => String(value).toLowerCase())
    .join(" ");
  return haystack.includes(needle);
}
export function sortExplorerItems(items, sortMode) {
  return [...items].sort((a, b) => {
    if (sortMode === "title_asc") return String(a.title).localeCompare(String(b.title)) || watchedTime(b) - watchedTime(a);
    if (sortMode === "title_desc") return String(b.title).localeCompare(String(a.title)) || watchedTime(b) - watchedTime(a);
    if (sortMode === "watched_asc") return watchedTime(a) - watchedTime(b) || String(a.title).localeCompare(String(b.title));
    return watchedTime(b) - watchedTime(a) || String(a.title).localeCompare(String(b.title));
  });
}
function sortShowEntries(entries, sortMode) {
  return [...entries].sort(([titleA, seasonsA], [titleB, seasonsB]) => {
    if (sortMode === "title_asc") return titleA.localeCompare(titleB) || latestWatched(seasonsB) - latestWatched(seasonsA);
    if (sortMode === "title_desc") return titleB.localeCompare(titleA) || latestWatched(seasonsB) - latestWatched(seasonsA);
    if (sortMode === "watched_asc") return earliestWatched(seasonsA) - earliestWatched(seasonsB) || titleA.localeCompare(titleB);
    return latestWatched(seasonsB) - latestWatched(seasonsA) || titleA.localeCompare(titleB);
  });
}
function watchedTime(entry) {
  const time = new Date(entry?.watched_at || "").getTime();
  return Number.isFinite(time) ? time : 0;
}
function allSeasonEpisodes(seasons) {
  return [...seasons.values()].flat();
}
function latestWatched(seasons) {
  return Math.max(...allSeasonEpisodes(seasons).map(watchedTime), 0);
}
function earliestWatched(seasons) {
  const times = allSeasonEpisodes(seasons).map(watchedTime).filter(Boolean);
  return times.length ? Math.min(...times) : 0;
}
export function representativeEpisode(seasons) {
  return sortExplorerItems(allSeasonEpisodes(seasons), "watched_desc")[0] || {};
}
function groupShows(episodes) {
  const shows = new Map();
  for (const episode of episodes) {
    if (!isWatchedHistoryAction(episode)) continue;
    const title = showName(episode.title);
    if (!shows.has(title)) shows.set(title, new Map());
    const seasons = shows.get(title);
    const season = Number(episode.season) || 0;
    if (!seasons.has(season)) seasons.set(season, []);
    seasons.get(season).push(episode);
  }
  return shows;
}
export function seasonsFromShowRecord(show = {}) {
  const seasons = new Map();
  for (const episode of show.episodes || []) {
    if (!isWatchedHistoryAction(episode)) continue;
    const season = Number(episode.display_season ?? episode.season) || 0;
    if (!seasons.has(season)) seasons.set(season, []);
    seasons.get(season).push(episode);
  }
  return seasons;
}
function summaryEpisodeFromShow(show = {}) {
  const representative = show.representative_episode || show.representativeEpisode || {};
  return {
    ...representative,
    id: representative.id || show.id || show.title,
    title: sanitizeTitle(representative.title) || sanitizeTitle(show.title) || "Unknown Show",
    media_type: representative.media_type || "episode",
    watched_at: representative.watched_at || show.latest_watched_at || "",
    source: representative.source || show.source || "",
    imdb_id: representative.imdb_id || show.imdb_id || null,
    tmdb_id: representative.tmdb_id || show.tmdb_id || null,
    tvdb_id: representative.tvdb_id || show.tvdb_id || null,
    // A show card must use the show's canonical poster. The representative
    // episode poster can be a still and is reserved for episode rows.
    poster_url: show.show_poster_url || show.canonical_poster_url || show.poster_url || show.posterUrl || representative.poster_url || null,
  };
}
export function tmdbLookupIdsFromShow(show = {}, seasons = null) {
  const representative = show.representative_episode || show.representativeEpisode || representativeEpisode(seasons || seasonsFromShowRecord(show));
  // A flat episode tvdb_id is not safe to use as a show route identity, but it
  // is a deterministic hint for the metadata gateway's episode-to-series
  // resolver when no series-level TVDB id was stored locally.
  const tvdbId =
    show.tvdb_id ||
    show.show_tvdb_id ||
    representative?.show_tvdb_id ||
    representative?.tvdb_id ||
    "";
  return {
    // Do not use a flat episode id to build a /tvshow route. It is only passed
    // to the metadata resolver as a final fallback when no series identity is
    // available locally.
    imdbId: show.imdb_id || show.show_imdb_id || representative?.show_imdb_id || "",
    tvdbId,
  };
}
// ---------------------------------------------------------------------------
// Show record / folder rendering
// ---------------------------------------------------------------------------
function unresolvedShowTitle(value = "") {
  const raw = String(value || "").trim();
  return !raw || /^unknown show$/i.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
}

function showRecordDisplayTitle(show = {}) {
  const rawTitle = String(show.title || "").trim();
  if (!unresolvedShowTitle(rawTitle)) return sanitizeTitle(rawTitle) || "Unknown Show";

  const opaqueId = rawTitle.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]+\/)?([^/?#]+)/i)?.[1];
  if (opaqueId) {
    const provider = rawTitle.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] || "media";
    return `Unmatched ${provider.charAt(0).toUpperCase()}${provider.slice(1).toLowerCase()} show (${opaqueId})`;
  }

  const historyId = show.representative_episode?.id || show.representativeEpisode?.id || "";
  return historyId ? `Unmatched show (${String(historyId).slice(0, 8)})` : "Unknown Show";
}

function showLibraryPosterEntry(show = {}, latestEpisode = {}) {
  const showPoster = show.show_poster_url
    || show.canonical_poster_url
    || show.poster_url
    || "";
  const entry = { ...show, ...(latestEpisode || {}) };
  if (showPoster) {
    // The card represents the series, even when its representative episode
    // carries season artwork. Keep the episode id/title for the card identity,
    // but make the shared show artwork the explicit poster source.
    entry.poster_url = showPoster;
    entry.show_poster_url = show.show_poster_url || showPoster;
    entry.canonical_poster_url = show.canonical_poster_url || showPoster;
    entry.season_poster_url = "";
    entry.prefer_show_poster = true;
    entry.prefer_raw_poster = true;
  } else {
    // Do not let the latest episode's season poster replace the artwork of
    // this show-level library card when no shared poster has been resolved.
    entry.season_poster_url = "";
  }
  return entry;
}

export function renderShowRecord(show = {}) {
  const displayTitle = showRecordDisplayTitle(show);
  // Keep unresolved records on the existing history-linked shell. The label is
  // now distinct, but the history id remains the authoritative record that can
  // be inspected or repaired.
  const showKey = unresolvedShowTitle(show.title) ? "unknown-show" : slug(displayTitle);
  const representative = summaryEpisodeFromShow(show);
  const seasons = Array.isArray(show.episodes) && show.episodes.length ? seasonsFromShowRecord(show) : null;
  const isListView = currentExplorerView() === "list";
  const listTmdbShow = isListView ? resolvedTmdbCache("tv", show.tmdb_id || "", displayTitle) : null;
  const episodeCount = show.episode_count || (seasons ? allSeasonEpisodes(seasons).length : 0);
  const seasonCount = regularTmdbSeasonCount(listTmdbShow) || Number(show.season_count || 0) || (seasons ? seasons.size : 0);
  const totalWatches = Math.max(Number(show.total_watches || 0), Number(episodeCount || 0));
  const actualWatchText = totalWatches > episodeCount ? ` · ${totalWatches} actual watches` : "";
  const latestEpisode = seasons ? representativeEpisode(seasons) : representative;
  const tmdbId = show.tmdb_id || "";
  const historyId = latestEpisode?.id || "";
  const detailHref = showDetailHref(show, displayTitle, showKey, historyId);
  if (isListView) {
    const year = listTmdbShow?.first_air_date?.slice(0, 4) || "";
    const totalEps = show.total_episodes || listTmdbShow?.number_of_episodes || 0;
    const nextAiring = nextAiringCell(mergeShowAiringMetadata(show, listTmdbShow));
    const pct = totalEps ? Math.round((episodeCount / totalEps) * 100) : null;
    const episodeProgressHtml = totalEps
      ? `<div class="list-eps-progress" data-list-eps data-watched="${episodeCount}" data-total="${totalEps}"><div class="list-eps-bar-track"><div class="list-eps-bar-fill" style="width:${pct}%"></div></div><span class="list-eps-label">${episodeCount} / ${totalEps}${actualWatchText}</span></div>`
      : `<span class="list-card-col" data-list-eps data-watched="${episodeCount}" data-total="0">${episodeCount}${actualWatchText}</span>`;
    const sourceEl = latestEpisode?.source ? `<span class="source-badge ${sourceClass(latestEpisode.source)}"><span>${escapeHtml(platformBadge(latestEpisode.source))}</span></span>` : "";
    return `
      <a class="explorer-list-card explorer-list-show-card" href="${escapeAttribute(detailHref)}" aria-label="${escapeAttribute(`Open ${displayTitle} media page`)}" data-show-key="${escapeAttribute(showKey)}" data-show-href="${escapeAttribute(detailHref)}" data-alpha-letter="${firstAlphaLetter(displayTitle)}" data-prefetch-type="tv" data-prefetch-tmdb="${escapeAttribute(tmdbId)}" data-prefetch-title="${escapeAttribute(displayTitle)}">
        ${posterMarkup(showLibraryPosterEntry(show, latestEpisode), "list-thumb-poster")}
        <span class="list-card-title">${escapeHtml(displayTitle)}</span>
        <span class="list-card-col${nextAiring.isStatus && nextAiring.text ? " list-next-air-status" : ""}" data-list-next-air>${escapeHtml(nextAiring.text)}</span>
        ${episodeProgressHtml}
        <span class="list-card-col" data-list-season-count>${escapeHtml(String(seasonCount || ""))}</span>
        <span class="list-card-col">${latestEpisode?.watched_at ? escapeHtml(formatDate(latestEpisode.watched_at)) : ""}</span>
        <span class="list-card-col list-card-year" data-list-year>${escapeHtml(year)}</span>
      </a>
    `;
  }
  if (currentExplorerView() === "overview") {
    const tmdb = resolvedTmdbCache("tv", tmdbId, displayTitle);
    const genres = tmdb?.genres?.slice(0, 3).map((g) => escapeHtml(g.name)).join(" &middot; ") || "";
    const overview = tmdb?.overview || "";
    const firstYear = tmdb?.first_air_date?.slice(0, 4) || "";
    return `
      <article class="explorer-overview-card explorer-overview-show-card" data-show-key="${escapeAttribute(showKey)}" data-show-href="${escapeAttribute(detailHref)}" data-alpha-letter="${firstAlphaLetter(displayTitle)}" data-prefetch-type="tv" data-prefetch-tmdb="${escapeAttribute(tmdbId)}" data-prefetch-title="${escapeAttribute(displayTitle)}">
        <button class="folder-trigger overview-show-poster-btn" type="button" data-show-key="${escapeAttribute(showKey)}" data-show-href="${escapeAttribute(detailHref)}" style="border:0;background:transparent;padding:0;display:block;">
          ${posterMarkup(showLibraryPosterEntry(show, latestEpisode), "overview-thumb-poster")}
        </button>
        <div class="overview-card-meta">
          <div class="overview-card-header">
            <button class="folder-trigger overview-show-title-btn" type="button" data-show-key="${escapeAttribute(showKey)}" data-show-href="${escapeAttribute(detailHref)}" style="border:0;background:transparent;padding:0;text-align:left;cursor:pointer;"><b>${escapeHtml(displayTitle)}</b></button>
          </div>
          <div class="overview-card-attrs" data-overview-attrs>${[firstYear, genres].filter(Boolean).join(" &middot; ")}${episodeCount ? `${firstYear || genres ? " &middot; " : ""}${episodeCount} ep${episodeCount !== 1 ? "s" : ""}` : ""}${actualWatchText}</div>
          <div class="overview-card-text-wrap"><p class="overview-card-text" data-overview-text>${escapeHtml(overview)}</p></div>
        </div>
      </article>
    `;
  }
  const tmdbShow = resolvedTmdbCache("tv", tmdbId, displayTitle);
  const latestWatchedAt = latestEpisode?.watched_at || show.latest_watched_at || "";
  const libraryPosterEntry = showLibraryPosterEntry(show, latestEpisode);
  const historyEntry = {
    ...latestEpisode,
    id: latestEpisode?.id || historyId || show.id || "",
    title: latestEpisode?.title || displayTitle,
    media_type: "episode",
    show_title: displayTitle,
    show_tmdb_id: show.show_tmdb_id || tmdbId || latestEpisode?.show_tmdb_id || "",
    show_tvdb_id: show.show_tvdb_id || show.tvdb_id || latestEpisode?.show_tvdb_id || "",
    show_imdb_id: show.show_imdb_id || show.imdb_id || latestEpisode?.show_imdb_id || "",
    poster_url: libraryPosterEntry.poster_url || "",
    show_poster_url: libraryPosterEntry.show_poster_url || libraryPosterEntry.poster_url || "",
    season_poster_url: "",
    prefer_show_poster: true,
    watched_at: latestWatchedAt,
  };
  const attributes = ` data-alpha-letter="${escapeAttribute(firstAlphaLetter(displayTitle))}" data-prefetch-type="tv" data-prefetch-tmdb="${escapeAttribute(tmdbId)}" data-prefetch-title="${escapeAttribute(displayTitle)}" data-show-key="${escapeAttribute(showKey)}" data-show-href="${escapeAttribute(detailHref)}"${historyId ? ` data-show-record-id="${escapeAttribute(historyId)}"` : ""}`;
  return renderDashboardHistoryPageCard(historyEntry, {
    explorer: true, explorerSummary: tmdbShow?.overview || "",
    explorerClass: "folder-card",
    explorerAttributes: attributes,
    explorerHref: detailHref,
  });
}
function showDetailHref(show = {}, displayTitle = "", showKey = "", historyId = "") {
  if (show.tmdb_id) return tvShowTmdbHref(show.tmdb_id, displayTitle);
  if (show.tvdb_id) return tvShowTvdbHref(show.tvdb_id, displayTitle);
  return `/tvshow/${showKey}${historyId ? `?historyId=${encodeURIComponent(historyId)}` : ""}`;
}

export function renderShowFolder(showTitle, seasons, tmdbId, tvdbId = "") {
  const showKey = slug(showTitle);
  const latestEpisode = representativeEpisode(seasons);
  const detailHref = tmdbId
    ? tvShowTmdbHref(tmdbId, showTitle)
    : tvdbId
      ? tvShowTvdbHref(tvdbId, showTitle)
      : `/tvshow/${showKey}`;
  return `
    <article class="folder-card" data-prefetch-type="tv" data-prefetch-tmdb="${escapeAttribute(tmdbId || "")}" data-prefetch-title="${escapeAttribute(showTitle)}">
      <button class="folder-trigger" type="button" data-show-key="${showKey}" data-show-href="${escapeAttribute(detailHref)}" style="border: 0; background: transparent; padding: 0; width: 100%; text-align: left; display: block;">
        ${posterMarkup(latestEpisode, "explorer-folder-poster")}
        <div class="movie-card-body" style="margin-top: 0.5rem;">
          <b>${escapeHtml(showTitle)}</b>
        </div>
      </button>
    </article>
  `;
}
export function renderSeasonFolder(showKey, season, episodes) {
  const seasonKey = `${showKey}:s${season}`;
  const expanded = state.expandedSeasons.has(seasonKey);
  const sortedEpisodes = sortExplorerItems(episodes, currentExplorerSort());
  const totalWatches = episodes.reduce((total, episode) => total + actualWatchCount(episode), 0);
  const actualWatchText = totalWatches > episodes.length ? ` · ${totalWatches} actual watches` : "";
  return `
    <article class="season-card">
      <button class="season-trigger" type="button" data-season-key="${seasonKey}" aria-expanded="${expanded}">
        <span class="accordion-chevron ${expanded ? "expanded" : ""}">▼</span>
        <b>Season ${String(season || "?").padStart(2, "0")}</b>
        <span>${episodes.length} watched episodes${actualWatchText}</span>
      </button>
      <div class="episode-list ${expanded ? "" : "hidden"}">
        ${sortedEpisodes
      .map((episode) => {
        return `
              <article class="episode-row" style="display: flex; flex-direction: column; align-items: stretch; gap: 0.5rem; padding: 0.5rem;">
                <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
                  ${posterMarkup(episode, "explorer-episode-poster")}
                  <span class="episode-code">[ E${String(episode.episode || "?").padStart(2, "0")} ]</span>
                  <b style="flex: 1; min-width: 0; display: flex; align-items: center; gap: 0.35rem;">
                    [ ${escapeHtml(episodeTitle(episode.title, episode.episode))} ]
                    ${renderSyncStatusDot(episode)}
                  </b>
                  <button class="debug-badge" type="button" data-history-id="${episode.id}">${formatDate(episode.watched_at)}</button>
                  ${rewatchBadge(episode)}
                </div>
              </article>
            `;
      })
      .join("")}
      </div>
    </article>
  `;
}
