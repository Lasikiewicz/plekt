import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { showTitleFrom, slug } from "./utils.js?v=2.8.0.0.13";
import { enrichAnidbDetails } from "./anidb-metadata.js?v=2.8.0.0.13";
export { anidbDisplayTitle, anidbAttributionHtml } from "./anidb-metadata.js?v=2.8.0.0.13";

let _tmdbBatchQueue = [];
let _tmdbBatchTimer = null;
// Keep cold-cache background requests bounded so metadata prefetch does not
// exceed the reverse proxy timeout while waiting on serialized TMDB calls.
const TMDB_BACKGROUND_BATCH_SIZE = 8;

function authHeaders() {
  return buildAuthHeaders(state.token);
}

function flushTmdbBatch() {
  _tmdbBatchTimer = null;
  const batch = _tmdbBatchQueue;
  _tmdbBatchQueue = [];
  if (!batch.length) return;

  const payload = batch.map((item) => item.request);
  fetch("/api/tmdb-details-batch", {
    method: "POST",
    priority: "low",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ items: payload }),
  })
    .then((res) => res.json().then((body) => ({ ok: res.ok, status: res.status, body })))
    .then(async ({ ok, status, body }) => {
      if (!ok) throw new Error(body?.error || `HTTP ${status}`);
      const results = Array.isArray(body?.results) ? body.results : [];
      const enriched = await enrichAnidbDetails(payload, results.map((result) => result?.details || null));
      batch.forEach((item, index) => {
        const r = results[index];
        item.resolve(enriched[index] || null);
      });
    })
    .catch((error) => {
      batch.forEach((item) => item.reject(error));
    });
}

// A batch answers only once its slowest item resolves, so anything a visible
// page is waiting on must not share a batch with background prefetch work.
// Detail views send their single item on its own request instead.
function requestTmdbDetailsNow(request) {
  return fetch("/api/tmdb-details-batch", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ items: [request] }),
  })
    .then((res) => res.json().then((body) => ({ ok: res.ok, status: res.status, body })))
    .then(async ({ ok, status, body }) => {
      if (!ok) throw new Error(body?.error || `HTTP ${status}`);
      const result = Array.isArray(body?.results) ? body.results[0] : null;
      return (await enrichAnidbDetails([request], [result?.details || null]))[0];
    });
}

export function normalizeTmdbLookupIds(ids = {}) {
  return {
    imdbId: ids.imdbId || ids.imdb_id || "",
    tvdbId: ids.tvdbId || ids.tvdb_id || "",
  };
}

function cacheResolvedDetails(mediaType, requestedKey, details) {
  if (!details || typeof details !== "object") return;
  const aliases = new Set([requestedKey]);
  if (details.id != null) aliases.add(`${mediaType}|${details.id}||||`);
  const title = details.title || details.name;
  if (title) aliases.add(`${mediaType}||${String(title).toLowerCase()}|||`);
  for (const key of aliases) state.tmdbDetailsCache.set(key, details);
}

// A full TV detail response must include the optional TMDB sections as arrays
// (they can legitimately be empty for a title with no reviews or related
// shows). Older cached rows can contain only TVDB's structural show data and
// would otherwise satisfy the browser cache forever, leaving the detail page
// with no cast, images, trailers, or related sections.
function hasFullTvMetadata(details) {
  if (!details || details.id == null) return true;
  return Boolean(
    details.credits && Array.isArray(details.credits.cast)
      && details.images
      && Array.isArray(details.images.backdrops)
      && Array.isArray(details.images.posters)
      && Array.isArray(details.images.logos)
      && details.videos && Array.isArray(details.videos.results)
      && details.reviews && Array.isArray(details.reviews.results)
      && details.similar && Array.isArray(details.similar.results)
      && details.recommendations && Array.isArray(details.recommendations.results)
  );
}

// `light: true` is used by grid prefetch: the server skips next-airing and
// artwork enrichment on cold items. Light results are cached under their own
// key so a later full request (detail pages) still fetches complete data;
// full results satisfy light lookups.
// `relatedTvLookup: true` marks the movie page's "is there a series named like
// this film?" probe, so the server remembers a miss for a week, not an hour.
export async function fetchTmdbDetails(mediaType, tmdbId, title, ids = {}, { light = false, immediate = false, relatedTvLookup = false } = {}) {
  const lookupIds = normalizeTmdbLookupIds(ids);
  const baseKey = `${mediaType}|${tmdbId || ""}|${String(title || "").toLowerCase()}|${lookupIds.imdbId.toLowerCase()}|${lookupIds.tvdbId.toLowerCase()}`;
  if (state.tmdbDetailsCache.has(baseKey)) {
    const cached = state.tmdbDetailsCache.get(baseKey);
    if (mediaType !== "tv" || light || typeof cached?.then === "function" || hasFullTvMetadata(cached)) return cached;
    state.tmdbDetailsCache.delete(baseKey);
  }
  const cacheKey = light ? `${baseKey}|light` : baseKey;
  if (light && state.tmdbDetailsCache.has(cacheKey)) return state.tmdbDetailsCache.get(cacheKey);
  if (!state.savedConfig.tmdb?.configured && !tmdbId && !title && !lookupIds.imdbId && !lookupIds.tvdbId) return null;

  const request = {
    mediaType,
    tmdbId: tmdbId || undefined,
    title: title || undefined,
    imdbId: lookupIds.imdbId || undefined,
    tvdbId: lookupIds.tvdbId || undefined,
    light: light || undefined,
    relatedTvLookup: relatedTvLookup || undefined,
  };

  const promise = immediate ? requestTmdbDetailsNow(request) : new Promise((resolve, reject) => {
    _tmdbBatchQueue.push({ request, resolve, reject });
    if (_tmdbBatchQueue.length >= TMDB_BACKGROUND_BATCH_SIZE) {
      clearTimeout(_tmdbBatchTimer);
      flushTmdbBatch();
    } else if (!_tmdbBatchTimer) {
      _tmdbBatchTimer = setTimeout(flushTmdbBatch, 50);
    }
  });

  state.tmdbDetailsCache.set(cacheKey, promise);
  promise
    .then((val) => {
      if (!val) {
        state.tmdbDetailsCache.delete(cacheKey);
        return;
      }
      state.tmdbDetailsCache.set(cacheKey, val);
      if (!light) cacheResolvedDetails(mediaType, baseKey, val);
    })
    .catch(() => state.tmdbDetailsCache.delete(cacheKey));
  return promise;
}

export async function fetchMediaPageCore(mediaType, tmdbId, title, ids = {}, { provider = true } = {}) {
  const params = new URLSearchParams({ mediaType });
  for (const [key, value] of Object.entries({ tmdbId, title, ...normalizeTmdbLookupIds(ids) })) {
    if (value) params.set(key, String(value));
  }
  if (provider) params.set("provider", "true");
  try {
    const response = await fetch(`/api/media-detail-core?${params}`, { headers: authHeaders(), cache: "no-store" });
    const body = await response.json();
    if (response.ok) return body;
    if (response.status === 404 && body?.error !== "Not found") return { details: null, watchPending: true };
  } catch { /* The individual detail APIs remain usable if the fast read fails. */ }
  return null;
}

export async function fetchPageMetadata(mediaType, tmdbId, title, ids = {}) {
  const core = await fetchMediaPageCore(mediaType, tmdbId, title, ids);
  return core ? core.details : fetchTmdbDetails(mediaType, tmdbId, title, ids, { immediate: true });
}

export async function enrichPageMetadata(details, mediaType, tmdbId, title, ids = {}) {
  if (!details) return null;
  if (details.details_light) return fetchTmdbDetails(mediaType, tmdbId, title, ids, { immediate: true });
  if (details.anidb || state.savedConfig?.metadata?.anidbEnabled !== true) return null;
  const request = { mediaType, tmdbId, ...normalizeTmdbLookupIds(ids) };
  const [enriched] = await enrichAnidbDetails([request], [details]);
  return enriched === details ? null : enriched;
}

export function mediaPageCardMetadata(mediaType, tmdbId) {
  if (!tmdbId) return null;
  const id = String(tmdbId);
  const card = (state.searchResults || []).find((item) => item.mediaType === mediaType && !item.isLocal && String(item.id) === id);
  if (card) return { id, title: card.title, name: card.title, overview: card.overview, cached_poster_url: card.poster };
  for (const feed of Object.values(state.discoverFeeds || {})) {
    const item = feed?.results?.find((candidate) => candidate.media_type === mediaType && String(candidate.tmdb_id || candidate.id) === id);
    if (item) return { ...item, id };
  }
  return null;
}

export async function fetchTmdbSeasonDetails(showId, seasonNumber, { displayOrder = true } = {}) {
  // Per-season episode data is TVDB-backed server-side (built-in project key), so
  // this doesn't depend on the user having a personal TMDB key configured.
  // `showId` is a TMDB id, or `tvdb:<id>` for a series that only exists on TVDB.
  if (!showId || seasonNumber == null) return null;
  const cacheKey = `${showId}|${seasonNumber}|${displayOrder ? "display" : "stored"}`;
  if (state.tmdbSeasonCache.has(cacheKey)) return state.tmdbSeasonCache.get(cacheKey);
  const tvdbOnly = String(showId).startsWith("tvdb:");
  const idParam = tvdbOnly
    ? `tvdbId=${encodeURIComponent(String(showId).slice(5))}`
    : `tmdbId=${encodeURIComponent(showId)}`;
  // Version the response URL so browsers do not reuse a season body cached
  // before the English-first episode text policy was added.
  const promise = fetch(`/api/tmdb-season?${idParam}&seasonNumber=${encodeURIComponent(seasonNumber)}&episodeTextVersion=1&displayOrder=${displayOrder}`, { headers: authHeaders(), cache:"no-store" })
    .then(async (res) => {
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      return body;
    });
  state.tmdbSeasonCache.set(cacheKey, promise);
  promise
    .then((val) => {
      if (!val) {
        state.tmdbSeasonCache.delete(cacheKey);
        return;
      }
      state.tmdbSeasonCache.set(cacheKey, val);
    })
    .catch(() => state.tmdbSeasonCache.delete(cacheKey));
  return promise;
}

export async function resolveEpisodeTitleFromTmdb(entry, element) {
  if (!entry || entry.media_type !== "episode" || !entry.season || !entry.episode) return;
  try {
    const showTitle = entry.show_title || showTitleFrom(entry.title);
    if (!showTitle || showTitle === "Unknown Show") return;

    // Watch events are allowed to arrive with only a show title and episode
    // coordinates. Requiring a TMDB id here made otherwise valid rows keep the
    // generic "Episode N" label until somebody used Fix Match. Prefer a
    // trusted show-level identity when the explorer already knows one, but let
    // the metadata gateway resolve by title when it does not.
    const knownShow = state.showsRaw.find((show) => (
      (entry.show_tmdb_id && String(show.tmdb_id || "") === String(entry.show_tmdb_id))
      || (entry.show_tvdb_id && String(show.tvdb_id || "") === String(entry.show_tvdb_id))
    )) || ((!entry.show_tmdb_id && !entry.show_tvdb_id)
      ? state.showsRaw.find((show) => slug(show.title) === slug(showTitle))
      : null);
    const showTmdbId = knownShow?.tmdb_id || entry.show_tmdb_id || "";
    const tmdbData = await fetchTmdbDetails("tv", showTmdbId, showTitle, {
      imdbId: knownShow?.imdb_id || entry.show_imdb_id || "",
      tvdbId: knownShow?.tvdb_id || entry.show_tvdb_id || "",
    });
    if (!tmdbData?.id) return;
    const seasonData = await fetchTmdbSeasonDetails(tmdbData.id, entry.season);
    const tmdbEpisode = seasonData?.episodes?.find(
      (episode) => Number(episode.episode_number) === Number(entry.episode)
    );
    if (tmdbEpisode?.name) {
      entry.episode_title = tmdbEpisode.name;
      entry.episodeTitle = tmdbEpisode.name;
      // One element, or a list of them (a History item's card and its poster overlay).
      for (const target of element?.forEach ? element : [element]) {
        if (!target) continue;
        target.textContent = tmdbEpisode.name;
        target.title = tmdbEpisode.name;
      }
    }
    if (tmdbEpisode?.air_date) {
      entry.airDate = tmdbEpisode.air_date;
      entry.air_date = tmdbEpisode.air_date;
    }
  } catch {
    // TMDB enrichment is best-effort.
  }
}
