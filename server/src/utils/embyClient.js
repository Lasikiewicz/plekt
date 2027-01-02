import { fetchWithTimeout } from "./outbound.js"; import { prepareEpisodeOrderTarget, episodeOrderSkipResult, isOrderProgress, writesExactItems, hasEpisodeOrderIdentity } from "./episodeOrderWatch.js"; import { unmonitoredLibraryIds, unmonitoredLibraryDetail } from "./unmonitoredLibraryDetail.js";
import { heldSend, isRestoredOnly } from "./lostWatchHolds.js";
import { compoundEpisodeItemsForMedia } from "./compoundEpisode.js";
import { filesHolding, sharedFileHold, sharedFileResumeHold } from "./sharedEpisodeFiles.js";
import { restoreLookupKey } from "./restoreLookupCache.js";
import { sameTitleIgnoringYear as titleMatches, titleMatchKey } from "./titleMatch.js";
import { nativeProviderItemIds, sharesProviderId } from "./providerItemIds.js";
import { canonicalPlayedDateIso } from "./watchSyncPolicy.js";
import { embyLikePlayedDate, isEmbyLikePlayed } from "./watchDates.js";
import { traceLog } from "./logVerbose.js";
import { noteMovieIdsLookup } from "./conflictingOwnIds.js";
import { ratingSnapshotPage } from "./ratingSnapshotSafety.js";
import {
  filterAuthorizedTargetItems,
  getProviderLibrarySelection,
  registerLibrarySelectionInvalidator,
  resolveItemLibraryMembership,
} from "./librarySelection.js";
function trimTrailingSlash(value = "") {
  return String(value).replace(/\/+$/, "");
}

function requireEmbyConfig(config = {}) {
  if (!config.baseUrl || !config.apiKey || !config.userId) {
    throw new Error("Missing Emby baseUrl, apiKey, or userId");
  }
}

function authHeaders(config) {
  return {
    Accept: "application/json",
    "X-Emby-Token": config.apiKey,
  };
}

export function embyResumeLastPlayedDate(media = {}, now = Date.now()) {
  const sourceValue = media.updatedAt ?? media.updated_at ?? media.progressUpdatedAt ?? media.playedAt;
  const numericValue = sourceValue === "" || sourceValue == null ? NaN : Number(sourceValue);
  const sourceTime = Number.isFinite(numericValue)
    ? numericValue
    : Date.parse(String(sourceValue || ""));
  const fallbackTime = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return new Date(Number.isFinite(sourceTime) && sourceTime > 0 ? sourceTime : fallbackTime).toISOString();
}

// Emby's mark-played endpoint takes the play date as a `DatePlayed` query
// parameter in compact UTC form (yyyyMMddHHmmss). This is the only supported
// way to preserve an original play date through a watched-state write, so
// imports, restores, and backdated manual marks all travel through it - unlike
// Plex, Emby does not have to record an imported watch as happening today.
export function embyDatePlayedParam(media = {}) {
  const iso = canonicalPlayedDateIso(media);
  if (!iso) return "";
  return iso.slice(0, 19).replace(/[-:T]/g, "");
}

function providerTerms(ids = {}) {
  return [
    ids.imdb ? `imdb.${ids.imdb}` : undefined,
    ids.tmdb ? `tmdb.${ids.tmdb}` : undefined,
    ids.tvdb ? `tvdb.${ids.tvdb}` : undefined,
  ].filter(Boolean);
}

async function fetchJson(url, config, media = null) {
  const response = await fetchWithTimeout(url, { headers: authHeaders(config), lane: media?.lane || "sync" });
  if (!response.ok) {
    const error = new Error(`Emby request failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function fetchPagedFeed(config, buildUrl, limit = 0, { pageSize: preferredPageSize = 100, isCancelled = async () => false, completeScan = false, onSnapshot = null, onPage = null, resumePage = null } = {}) {
  const requestedLimit = Number(limit) > 0 ? Math.max(1, Math.round(Number(limit))) : 0;
  const maximumPageSize = Math.min(Math.max(1, Math.round(Number(preferredPageSize) || 100)), 500);
  let pageSize = requestedLimit ? Math.min(requestedLimit, maximumPageSize) : maximumPageSize;
  const items = [];
  const seen = new Set();
  const snapshotItems = [];
  const snapshotIds = new Set();
  let snapshotComplete = typeof onSnapshot === "function" && requestedLimit === 0;
  let snapshotTotal = null;
  let snapshotFinalized = false;
  const finishSnapshot = async (complete) => {
    if (typeof onSnapshot !== "function" || snapshotFinalized) return;
    snapshotFinalized = true;
    await onSnapshot({ items: snapshotItems, complete: Boolean(complete) });
  };
  let duplicatePages = 0;
  try {
    for (let start = 0; ;) {
    if (start > 10_000_000) throw new Error("Emby scan exceeded paging limit.");
    if (await isCancelled()) throw new Error("Emby scan cancelled.");
    // A page persisted by an interrupted scan replays through the same checks as a live one.
    const replayed = typeof resumePage === "function" ? await resumePage({ cursorIn: start }) : null;
    let data = replayed;
    if (!data) {
      try {
        data = await fetchJson(buildUrl(start, pageSize), config);
      } catch (error) {
        // Retry only a timed-out inventory read. Keep the same cursor and
        // smaller page size for the rest of this library, including snapshots.
        if (!completeScan || pageSize <= 100 || (error.code !== "UPSTREAM_TIMEOUT" && error.status !== 504)) throw error;
        pageSize = 100;
        continue;
      }
    }
    if (typeof onSnapshot === "function") {
      const rawPage = data?.Items;
      if (!Array.isArray(rawPage)) snapshotComplete = false;
      else {
        snapshotItems.push(...rawPage);
        const total = data?.TotalRecordCount;
        if (!Number.isSafeInteger(total) || total < 0 || (snapshotTotal !== null && snapshotTotal !== total)) snapshotComplete = false;
        else snapshotTotal = total;
        for (const responseOffset of [data?.StartIndex, data?.startIndex]) {
          if (responseOffset !== undefined && (!Number.isSafeInteger(responseOffset) || responseOffset !== start)) snapshotComplete = false;
        }
        for (const item of rawPage) {
          const id = String(item?.Id ?? item?.id ?? "").trim();
          if (!id || snapshotIds.has(id)) snapshotComplete = false;
          else snapshotIds.add(id);
        }
      }
    }
    const page = Array.isArray(data?.Items) ? data.Items : [];
    if (typeof onPage === "function") await onPage({ cursorIn: start, cursorOut: start + page.length, count: page.length, total: Number.isSafeInteger(data?.TotalRecordCount) ? data.TotalRecordCount : null, raw: data, replayed: Boolean(replayed) });
    let newItems = 0;
    for (const item of page) {
      const id = String(item?.Id || item?.id || "").trim();
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      items.push(item);
      newItems += 1;
      if (requestedLimit && items.length >= requestedLimit) {
        await finishSnapshot(false);
        return items.slice(0, requestedLimit);
      }
    }
    const total = Number(data?.TotalRecordCount || 0);
    if (page.length && !newItems) {
      if (!completeScan) break;
      if (++duplicatePages >= 10) throw new Error("Emby scan paging did not advance.");
    } else {
      duplicatePages = 0;
    }
    if (!page.length || (total > 0 && start + page.length >= total)) break;
    if (!completeScan && total <= 0 && page.length < pageSize) break;
    // Some Emby-compatible servers cap Limit below the requested size. Move
    // by the response length so a server-side cap cannot skip a range.
    start += page.length;
    }
  } catch (error) {
    await finishSnapshot(false);
    throw error;
  }
  if (typeof onSnapshot === "function") {
    snapshotComplete = snapshotComplete && snapshotTotal !== null && snapshotItems.length === snapshotTotal;
    await finishSnapshot(snapshotComplete);
  }
  return requestedLimit ? items.slice(0, requestedLimit) : items;
}

function nativeEmbyItems(media = {}, config = {}) {
  return nativeProviderItemIds(media, "emby", { connectionId: config?.connectionId, serverId: config?.serverId }).map((Id) => ({ Id }));
}

function upNextHintEmbyItems(media = {}) {
  const raw = media?.upNextProviderItems?.emby;
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return [...new Set(values.map((value) => String(value?.id || value?.Id || value || "").trim()).filter(Boolean))].map((Id) => ({ Id }));
}

function embyLibraryEnforced(config = {}) {
  return Boolean(config?.libraryMonitoringEnforced || Array.isArray(config?.monitoredLibraryIds));
}

function effectiveEmbyLibraryIds(config = {}, requestedLibraryIds = null) {
  if (!embyLibraryEnforced(config)) return requestedLibraryIds;
  const monitored = getProviderLibrarySelection(config, "emby").selectedIds;
  if (!monitored.length) return [];
  if (Array.isArray(requestedLibraryIds)) {
    if (!requestedLibraryIds.length) return [];
    const allowed = new Set(monitored.map(String));
    return requestedLibraryIds.map(String).filter((id) => allowed.has(id));
  }
  return monitored;
}

async function findEmbyItemsForMutation(config, media = {}) {
  if (embyLibraryEnforced(config) && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) {
    return [];
  }
  const direct = media.__skipDirectIds ? [] : nativeEmbyItems(media, config);
  if (!direct.length && writesExactItems(media)) return []; // Never by aired numbers, which can be another episode here
  let items = direct;
  if (!items.length) {
    const cache = media?.restoreLookupCache;
    items = cache && typeof cache.resolve === "function"
      ? await cache.resolve(
        restoreLookupKey("emby", config, media),
        media,
        () => findEmbyItems(config, media),
      )
      : await findEmbyItems(config, media);
    if (!items?.length && media.type === "episode" && !media.__identityRetry) {
      // A cached series episode list can predate an item added or reindexed in
      // Emby. Refresh once on an exact episode miss before reporting not_found.
      traceLog("Emby episode lookup missed; refreshing the cached series index", {
        title: media.title,
        season: media.season,
        episode: media.episode,
      });
      invalidateEmbySeriesIdentity(config, media);
      items = await findEmbyItemsForMutation(config, { ...media, __identityRetry: true });
    }
    if (!items?.length && !media.__skipDirectIds) {
      items = upNextHintEmbyItems(media);
    }
  }
  if (!items?.length || !embyLibraryEnforced(config)) return items || [];
  const { allowed, blocked } = await filterAuthorizedTargetItems("emby", config, items, { lane: media?.lane || "sync" });
  if (!allowed.length) Object.defineProperty(allowed, "unmonitoredLibraryIds", { value: unmonitoredLibraryIds((blocked || []).map((entry) => entry.decision)) });
  return allowed;
}

function noMatchingLibraryItem(platform, media = {}, lookup = null) {
  return {
    platform,
    status: "not_found",
    detail: unmonitoredLibraryDetail("Emby", media, lookup?.unmonitoredLibraryIds) || (media.type === "episode"
      ? "No matching episode was found after refreshing the series episode list"
      : "No matching item found"),
  };
}

function extractYear(title) {
  const match = String(title || "").match(/\((\d{4})\)/);
  return match ? Number(match[1]) : undefined;
}

function yearMatches(dbTitle, resultYear) {
  const dbYear = extractYear(dbTitle);
  if (!dbYear || !resultYear) return true;
  return Number(dbYear) === Number(resultYear);
}

// The title search runs only after no library series carried any requested id,
// so a title match whose own TMDB or TVDB id differs from the request's show
// id is a different show with the same name (the UK and Australian "The
// Assembly"). Only explicit show ids are compared: a watch record's plain ids
// can be the episode's own.
function seriesIdsConflict(media = {}, providerIds = {}) {
  return [["tmdb", "Tmdb"], ["tvdb", "Tvdb"]].some(([key, field]) => {
    const wanted = String(media?.[`show_${key}_id`] || "").trim().toLowerCase();
    const actual = String(providerIds?.[field] || "").trim().toLowerCase();
    return Boolean(wanted && actual && wanted !== actual);
  });
}

// Exact-id rule for movies: when the request and an item both carry an IMDb or
// TMDB id, the film matches only if they are equal. A shared id that differs is
// a different film of the same name, and a request whose own IMDb and TMDB ids
// name two films matches neither (the item matched by one id fails the other).
function movieIdsConflict(media = {}, providerIds = {}) {
  const ids = media?.ids || {};
  return [["imdb", "Imdb"], ["tmdb", "Tmdb"]].some(([key, field]) => {
    const wanted = String(ids[key] || media?.[`${key}_id`] || "").trim().toLowerCase();
    const actual = String(providerIds?.[field] || "").trim().toLowerCase();
    return Boolean(wanted && actual && wanted !== actual);
  });
}

// Two title matches whose provider ids or years disagree are two different
// shows or films of the same name ("Scrubs" 2001 and its 2026 revival, which
// Emby names "Scrubs (2026)" and Jellyfin names plain "Scrubs"). With no year
// or show id to choose between them, writing to every match marked the other
// show too, so the title match is refused instead (decision 40). Matches that
// agree, such as one series in two libraries, still all count.
function titleMatchNamesSeveralItems(items = []) {
  const differ = (a, b) => Boolean(a && b && a !== b);
  const identity = (item) => {
    const ids = {};
    for (const [key, value] of Object.entries(item?.ProviderIds || {})) ids[key.toLowerCase()] = String(value || "").trim().toLowerCase();
    return { ids, year: Number(item?.ProductionYear) || 0 };
  };
  const identities = items.map(identity);
  return identities.some((left, index) => identities.slice(index + 1).some((right) =>
    differ(left.year, right.year) || ["imdb", "tmdb", "tvdb"].some((key) => differ(left.ids[key], right.ids[key]))
  ));
}

function parseShowTitle(title) {
  const str = String(title || "");
  const regex = /(?:\s*-\s*|\s+)S(\d+)E(\d+)/i;
  const match = str.match(regex);
  if (match) {
    const cleanTitle = str.slice(0, match.index).replace(/\s*-\s*$/, "").trim();
    return {
      title: cleanTitle,
      season: Number(match[1]),
      episode: Number(match[2])
    };
  }
  const cleanTitle = str.replace(/\s*-\s*$/, "").trim();
  return {
    title: cleanTitle,
    season: undefined,
    episode: undefined
  };
}

const SERIES_CACHE_TTL_MS = 10 * 60 * 1000;
const SERIES_CACHE_MAX_ENTRIES = 100;
const embySeriesCache = new Map();
const embySeriesInFlight = new Map();
let embyCacheNow = () => Date.now();

function mediaIdentitiesCompatible(left = {}, right = {}) {
  return ["imdb", "tmdb", "tvdb"].every((provider) => {
    const a = String(left?.ids?.[provider] || "").trim().toLowerCase();
    const b = String(right?.ids?.[provider] || "").trim().toLowerCase();
    return !a || !b || a === b;
  });
}

function normalizedShowTitle(media = {}) {
  return titleMatchKey(parseShowTitle(media.title).title);
}

function embySeriesAliases(config, media) {
  const scope = `emby|${trimTrailingSlash(config.baseUrl).toLowerCase()}|${String(config.userId).toLowerCase()}${media.sharedIdOnly ? "|shared-id" : ""}`;
  const aliases = providerTerms(media.ids).map((term) => `${scope}|${term.toLowerCase()}`);
  const year = extractYear(media.title);
  const title = normalizedShowTitle(media);
  if (title && !media.sharedIdOnly) aliases.push(`${scope}|title:${title}${year ? `|year:${year}` : ""}`);
  return [...new Set(aliases)];
}

function embyEntryCompatible(entry, media) {
  if (!entry.series.length) return true;
  const requested = media.ids || {};
  if (!requested.imdb && !requested.tmdb && !requested.tvdb) return true;
  return entry.series.some((item) => {
    const ids = item.ProviderIds || {};
    return (!requested.imdb || !ids.Imdb || String(requested.imdb).toLowerCase() === String(ids.Imdb).toLowerCase())
      && (!requested.tmdb || !ids.Tmdb || String(requested.tmdb).toLowerCase() === String(ids.Tmdb).toLowerCase())
      && (!requested.tvdb || !ids.Tvdb || String(requested.tvdb).toLowerCase() === String(ids.Tvdb).toLowerCase());
  });
}

function deleteEmbyEntry(entry) {
  for (const [alias, value] of embySeriesCache) if (value === entry) embySeriesCache.delete(alias);
}

function getCachedEmbyEntry(aliases, media) {
  const now = embyCacheNow();
  for (const alias of aliases) {
    const entry = embySeriesCache.get(alias);
    if (!entry) continue;
    if (entry.expiresAt <= now) { deleteEmbyEntry(entry); continue; }
    if (embyEntryCompatible(entry, media)) return entry;
  }
  return null;
}

function storeEmbyEntry(entry, aliases) {
  for (const alias of aliases) embySeriesCache.set(alias, entry);
  const entries = [...new Set(embySeriesCache.values())].sort((a, b) => a.createdAt - b.createdAt);
  while (entries.length > SERIES_CACHE_MAX_ENTRIES) deleteEmbyEntry(entries.shift());
}

async function resolveEmbySeriesIdentity(config, media) {
  const aliases = embySeriesAliases(config, media);
  // Title fallback must participate in the in-flight map too. Provider IDs
  // are often present in imported history even when that server cannot resolve
  // them; excluding the title alias made every sibling episode launch its own
  // slow title search during a restore. Pending requests still carry their
  // media identity so two conflicting remakes do not share work.
  const inFlightAliases = aliases;
  const cached = getCachedEmbyEntry(aliases, media); // a cached empty answer carries no error record
  if (cached && (cached.series.length || !media.lookupIssues)) return cached;
  for (const alias of inFlightAliases) {
    const pending = embySeriesInFlight.get(alias);
    if (pending && !media.lookupIssues && mediaIdentitiesCompatible(pending.media, media)) return pending.promise;
  }

  const promise = (async () => {
    let series = [];
    try { series = await findByProviderIds(config, media, "Series"); } catch (error) {
      media.lookupIssues?.push("id lookup failed"); console.error("Emby provider discovery failed; trying title fallback", error);
    }
    if (!series.length) series = await searchEmbyFallback(config, media, "Series");
    if (!series.length) {
      const now = embyCacheNow();
      const empty = { series: [], episodesByCoordinate: new Map(), expiresAt: now + 20_000, createdAt: now };
      storeEmbyEntry(empty, aliases);
      return empty;
    }
    const settled = await Promise.allSettled(series.map((item) => fetchEmbyEpisodes(config, item.Id, media)));
    const episodes = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    if (!episodes.length && settled.every((result) => result.status === "rejected")) throw settled[0].reason;
    const episodesByCoordinate = new Map();
    for (const item of episodes) {
      const key = `${Number(item.ParentIndexNumber)}:${Number(item.IndexNumber)}`;
      if (!episodesByCoordinate.has(key)) episodesByCoordinate.set(key, []);
      episodesByCoordinate.get(key).push(item);
    }
    const now = embyCacheNow();
    const entry = { series, episodesByCoordinate, expiresAt: now + SERIES_CACHE_TTL_MS, createdAt: now };
    const discoveredAliases = [...aliases];
    for (const item of series) {
      const ids = item.ProviderIds || {};
      discoveredAliases.push(...embySeriesAliases(config, { ...media, ids: { imdb: ids.Imdb, tmdb: ids.Tmdb, tvdb: ids.Tvdb } }));
    }
    storeEmbyEntry(entry, [...new Set(discoveredAliases)]);
    return entry;
  })();
  const pendingEntry = { media, promise };
  for (const alias of inFlightAliases) embySeriesInFlight.set(alias, pendingEntry);
  try { return await promise; } finally {
    for (const [alias, pending] of embySeriesInFlight) if (pending === pendingEntry) embySeriesInFlight.delete(alias);
  }
}

export function __resetEmbySeriesCache() {
  embySeriesCache.clear();
  embySeriesInFlight.clear();
  movieMisses.clear();
  embyCacheNow = () => Date.now();
}

registerLibrarySelectionInvalidator(({ provider }) => {
  if (!provider || provider === "emby") {
    embySeriesCache.clear();
    movieMisses.clear();
  }
});

export function __setEmbySeriesCacheNow(fn) {
  embyCacheNow = typeof fn === "function" ? fn : () => Date.now();
}

function invalidateEmbySeriesIdentity(config, media) {
  for (const alias of embySeriesAliases(config, media)) {
    const entry = embySeriesCache.get(alias);
    if (entry) deleteEmbyEntry(entry);
  }
  media?.restoreLookupCache?.delete?.(restoreLookupKey("emby", config, media));
}

// A show that was removed and added again has a new ID on the server. Forgets the one kept for this show, unless it is the announced one.
export function forgetReplacedEmbySeries(config, media) {
  for (const alias of embySeriesAliases(config, media)) {
    const entry = embySeriesCache.get(alias);
    if (entry && !entry.series.some((item) => String(item.Id) === String(media.seriesItemId || ""))) deleteEmbyEntry(entry);
  }
}

async function searchEmbyFallback(config, media, targetType) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/Users/${config.userId}/Items`);

  const parsed = parseShowTitle(media.title);
  const queryTitle = (targetType === "Series" || targetType === "show") ? parsed.title : media.title;

  url.searchParams.set("Recursive", "true");
  url.searchParams.set("IncludeItemTypes", targetType);
  // The year is left out of the search and checked against ProductionYear
  // instead; without that field Emby omits the year, so "Scrubs (2026)" also
  // matched the 2001 series.
  url.searchParams.set("SearchTerm", queryTitle.replace(/\s*\(\d{4}\)\s*$/, ""));
  url.searchParams.set("Fields", "ProviderIds,UserData,ProductionYear");
  url.searchParams.set("api_key", config.apiKey);

  traceLog("Emby search fallback started", { query: queryTitle, targetType });
  try {
    const body = await fetchJson(url, config, media);
    const results = body?.Items || [];

    const matched = results.filter((item) => {
      if (!titleMatches(queryTitle, item.Name)) return false;
      if (!yearMatches(media.title, item.ProductionYear)) return false;
      if (targetType === "Series" && seriesIdsConflict(media, item.ProviderIds)) return false;
      if (targetType === "Movie" && movieIdsConflict(media, item.ProviderIds)) return false;
      if (media.sharedIdOnly && !sharesProviderId(media.ids, item.ProviderIds)) return false;
      return true;
    });

    if (titleMatchNamesSeveralItems(matched)) {
      media.lookupIssues?.push("ambiguous title"); traceLog("Emby search fallback refused an ambiguous title", { query: queryTitle, targetType, itemIds: matched.map(i => i.Id) });
      return [];
    }
    if (matched.length > 0) {
      traceLog("Emby search fallback matched items", { count: matched.length, itemIds: matched.map(i => i.Id) });
      return matched;
    }
  } catch (error) {
    console.error("Emby search fallback failed", error);
    throw error;
  }
  return [];
}

async function findByProviderIds(config, media, itemTypes, onLookupError = () => {}) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const allMatched = new Map();
  const terms = providerTerms(media.ids);
  const idsOutcome = { blocked: false };
  const lookups = terms.map(async (providerTerm) => {
    const url = new URL(`${baseUrl}/Users/${config.userId}/Items`);
    url.searchParams.set("Recursive", "true");
    url.searchParams.set("IncludeItemTypes", itemTypes);
    url.searchParams.set("Fields", "ProviderIds,UserData");
    url.searchParams.set("AnyProviderIdEquals", providerTerm);
    url.searchParams.set("api_key", config.apiKey);

    traceLog("Emby lookup started", { itemTypes, providerTerm });
    const body = await fetchJson(url, config, media);
      const [prov, val] = providerTerm.split(".");
      const providerKey = prov.charAt(0).toUpperCase() + prov.slice(1);

      const items = body?.Items?.filter((it) => {
        const pIds = it.ProviderIds || {};
        if (itemTypes === "Movie" && movieIdsConflict(media, pIds)) {
          if (String(pIds[providerKey] || "").toLowerCase() === String(val).toLowerCase()) idsOutcome.blocked = true;
          return false;
        }
        return String(pIds[providerKey] || "").toLowerCase() === String(val).toLowerCase();
      }) || [];

    return { providerTerm, items };
  });
  const settled = await Promise.allSettled(lookups);
  if (itemTypes === "Movie" && settled.some((result) => result.status === "fulfilled")) await noteMovieIdsLookup(config, media, { blocked: idsOutcome.blocked });
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      onLookupError(result.reason);
      media.lookupIssues?.push("id lookup failed"); console.error("Emby lookup failed for providerTerm: %s", terms[index], result.reason);
      return;
    }
    for (const item of result.value.items) {
      if (item?.Id) allMatched.set(item.Id, item);
    }
  });
  if (terms.length && settled.every((result) => result.status === "rejected")) {
    throw settled[0].reason;
  }

  const results = Array.from(allMatched.values());
  if (results.length > 0) {
    traceLog("Emby lookup matched items", { count: results.length, itemIds: results.map(i => i.Id) });
    return results;
  }

  return [];
}

async function findEpisode(config, media) {
  const parsed = parseShowTitle(media.title);
  const season = media.season ?? parsed.season;
  const episodeNum = media.episode ?? parsed.episode;
  const entry = await resolveEmbySeriesIdentity(config, media);
  return compoundEpisodeItemsForMedia(entry.episodesByCoordinate, {
    ...media,
    season,
    episode: episodeNum,
  });
}

export function embyEpisodeMatchesCoordinates(item = {}, season, episode) {
  return Number(item.ParentIndexNumber) === Number(season) && Number(item.IndexNumber) === Number(episode);
}

const movieMisses = new Map();
const MOVIE_MISS_TTL_MS = 30_000;
export async function findEmbyItems(config, media) {
  const direct = media?.__skipDirectIds ? [] : nativeEmbyItems(media, config);
  if (direct.length) return direct;
  if (media.type === "movie") {
    const missKey = JSON.stringify([config.baseUrl, config.userId, config.apiKey, media.ids, media.title]);
    if ((movieMisses.get(missKey) || 0) > embyCacheNow()) return [];
    movieMisses.delete(missKey);
    let lookupFailed = false;
    let movies = await findByProviderIds(config, media, "Movie", () => { lookupFailed = true; });
    if (!movies || movies.length === 0) {
      movies = await searchEmbyFallback(config, media, "Movie");
    }
    if (!movies.length && !lookupFailed) {
      if (movieMisses.size >= 1000) movieMisses.delete(movieMisses.keys().next().value);
      movieMisses.set(missKey, embyCacheNow() + MOVIE_MISS_TTL_MS);
    }
    return movies;
  }
  if (media.type === "tv" || media.type === "series" || media.type === "show") {
    let series = await findByProviderIds(config, media, "Series");
    if (!series || series.length === 0) {
      series = await searchEmbyFallback(config, media, "Series");
    }
    return series;
  }
  if (media.type === "episode") return findEpisode(config, media);
  return [];
}

// The items a played or unplayed mark goes to: those found, else the file holding the episode as a later one.
async function findEmbyItemsToMark(config, media) {
  const items = await findEmbyItemsForMutation(config, media);
  if (items?.length || media.type !== "episode" || writesExactItems(media)) return items;
  const inFile = filesHolding((await resolveEmbySeriesIdentity(config, media)).episodesByCoordinate, media);
  if (!inFile.length || !embyLibraryEnforced(config)) return inFile.length ? inFile : items;
  const { allowed } = await filterAuthorizedTargetItems("emby", config, inFile, { lane: media.lane || "sync" });
  return allowed.length ? allowed : items;
}

// Reads an item known only by its ID. An alternate-order one was verified to hold one episode.
const embyItemReader = (config, media) => (hasEpisodeOrderIdentity(media) ? null : (id) => fetchEmbyItemState(config, id, { lane: media.lane || "sync" }));

export async function markEmbyPlayed(config, media) {
  if (isRestoredOnly(media)) return heldSend("emby");
  try {
    requireEmbyConfig(config);
    if (embyLibraryEnforced(config) && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) {
      return { platform: "emby", status: "skipped", detail: "No monitored Emby libraries selected" };
    }
    media = await prepareEpisodeOrderTarget(media,"emby",config,"watched");
    const orderSkip = episodeOrderSkipResult(media,"emby",config);
    if (orderSkip) return orderSkip;

    const items = await findEmbyItemsToMark(config, media);
    if (!items || items.length === 0) {
      console.log(`[NOT FOUND] No matching item in Emby library for: "${media.title}"`);
      return noMatchingLibraryItem("emby", media, items);
    }
    const held = await sharedFileHold(media, "watched", embyItemReader(config, media))(items);
    if (held) return { platform: "emby", status: "skipped", code: "shared_file_state", detail: held };

    const datePlayed = embyDatePlayedParam(media);
    let lastHttpStatus = 200;
    const markJobs = items.map(async (item) => {
      const buildUrl = (withDate) => {
        const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/PlayedItems/${item.Id}`);
        url.searchParams.set("api_key", config.apiKey);
        if (withDate && datePlayed) url.searchParams.set("DatePlayed", datePlayed);
        return url;
      };

      let response = await fetchWithTimeout(buildUrl(true), {
        method: "POST",
        headers: authHeaders(config),
        lane: media?.lane || "sync",
      });
      // Emby versions that predate DatePlayed, or parse it differently, answer
      // with a 4xx rather than ignoring the parameter. The watched state is the
      // part that must land, so fall back to the plain mark-played request
      // instead of failing the whole sync over the date. A 404 is left alone -
      // that is a missing item, and the caller's identity-retry owns it.
      if (!response.ok && datePlayed && response.status >= 400 && response.status < 500 && response.status !== 404) {
        console.log("Emby rejected DatePlayed; retrying mark played without the original date", { itemId: item.Id, status: response.status });
        response = await fetchWithTimeout(buildUrl(false), {
          method: "POST",
          headers: authHeaders(config),
          lane: media?.lane || "sync",
        });
      }
      if (!response.ok) {
        const error = new Error(`Emby mark played failed with status ${response.status} for item ${item.Id}`);
        error.status = response.status;
        throw error;
      }
      console.log("Emby item marked played", { itemId: item.Id, datePlayed: datePlayed || "server time" });
      lastHttpStatus = response.status;
      return response.status;
    });

    await Promise.all(markJobs);
    return { platform: "emby", status: "fulfilled", itemId: items[0].Id, itemIds: items.map(i => i.Id), httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && !media.__identityRetry && (media.type === "episode" || nativeEmbyItems(media, config).length > 0)) {
      invalidateEmbySeriesIdentity(config, media);
      return markEmbyPlayed(config, { ...media, __identityRetry: true, __skipDirectIds: true });
    }
    console.error("Emby client failed", error);
    throw error;
  }
}

export async function markEmbyUnplayed(config, media) {
  try {
    requireEmbyConfig(config);
    if (embyLibraryEnforced(config) && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) {
      return { platform: "emby", status: "skipped", detail: "No monitored Emby libraries selected" };
    }
    media = await prepareEpisodeOrderTarget(media,"emby",config,"unwatched");
    const orderSkip = episodeOrderSkipResult(media,"emby",config);
    if (orderSkip) return orderSkip;

    const items = await findEmbyItemsToMark(config, media);
    if (!items || items.length === 0) {
      console.log(`[NOT FOUND] No matching item in Emby library for: "${media.title}"`);
      return noMatchingLibraryItem("emby", media, items);
    }
    const held = await sharedFileHold(media, "unwatched", embyItemReader(config, media))(items);
    if (held) return { platform: "emby", status: "skipped", code: "shared_file_state", detail: held };

    let lastHttpStatus = 200;
    const markJobs = items.map(async (item) => {
      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/PlayedItems/${item.Id}`);
      url.searchParams.set("api_key", config.apiKey);

      const response = await fetchWithTimeout(url, {
        method: "DELETE",
        headers: authHeaders(config),
        lane: media?.lane || "sync",
      });
      if (!response.ok) {
        const error = new Error(`Emby mark unplayed failed with status ${response.status} for item ${item.Id}`);
        error.status = response.status;
        throw error;
      }
      console.log("Emby item marked unplayed", { itemId: item.Id });
      lastHttpStatus = response.status;
      return response.status;
    });

    await Promise.all(markJobs);
    return { platform: "emby", status: "fulfilled", itemId: items[0].Id, itemIds: items.map(i => i.Id), httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && !media.__identityRetry && (media.type === "episode" || nativeEmbyItems(media, config).length > 0)) {
      invalidateEmbySeriesIdentity(config, media);
      return markEmbyUnplayed(config, { ...media, __identityRetry: true, __skipDirectIds: true });
    }
    console.error("Emby client failed", error);
    throw error;
  }
}

// Emby keeps a Hide from Resume flag through UserData writes, so a hidden item
// takes the position, stays resumable, and never returns to Continue Watching.
// The Up Next push then saw it missing from the Resume feed and rewrote it on
// every run. Hides are meant to last only until a new play (decisions.md entry
// 36), and a known resume position comes from one, so lift the flag. Best
// effort: a server without the endpoint keeps the plain position write.
async function showEmbyInResume(config, itemId, lane) {
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(itemId)}/HideFromResume`);
  url.searchParams.set("Hide", "false");
  try {
    const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders(config), lane });
    if (!response.ok) console.error("Emby resume unhide failed", { itemId, status: response.status });
  } catch (error) {
    console.error("Emby resume unhide failed", { itemId, error: error?.message || error });
  }
}

export async function setEmbyProgress(config, media, { protectNewerView = false, orderState = "progress" } = {}) {
  try {
    requireEmbyConfig(config);
    if (embyLibraryEnforced(config) && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) {
      return { platform: "emby", status: "skipped", detail: "No monitored Emby libraries selected" };
    }

    // An episode with an order identity is written only at its verified item,
    // never at its aired numbers (see prepareEpisodeOrderTarget).
    if (isOrderProgress(media)) {
      media = await prepareEpisodeOrderTarget(media,"emby",config,orderState);
      const orderSkip = episodeOrderSkipResult(media,"emby",config);
      if (orderSkip) return orderSkip;
    }
    const items = await findEmbyItemsForMutation(config, media);
    if (!items || items.length === 0) {
      console.log(`[NOT FOUND] No matching item in Emby library for: "${media.title}"`);
      return noMatchingLibraryItem("emby", media, items);
    }

    const positionMs = Math.max(0, Math.round(Number(media.positionMs ?? media.offsetMs ?? 0)));
    const hasPosition = media.positionMs !== undefined || media.offsetMs !== undefined;
    if (!hasPosition) {
      return { platform: "emby", status: "skipped", detail: "No resume position supplied" };
    }

    const held = await sharedFileResumeHold(media, embyItemReader(config, media))(items);
    if (held) return { platform: "emby", status: "skipped", code: "shared_file_state", detail: held };

    let lastHttpStatus = 200;
    const progressJobs = items.map(async (item) => {
      if (protectNewerView && positionMs > 0) {
        const currentUrl = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(item.Id)}`);
        currentUrl.searchParams.set("Fields", "UserData,UserDataLastPlayedDate");
        currentUrl.searchParams.set("api_key", config.apiKey);
        const current = await fetchJson(currentUrl, config, media).catch(() => null);
        const userItem = current?.UserData ? current : item;
        const viewedAt = Date.parse(embyLikePlayedDate(userItem));
        if (isEmbyLikePlayed(userItem) && viewedAt > 0 && viewedAt >= Number(media.updatedAt || 0)) {
          return null;
        }
      }
      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/Items/${item.Id}/UserData`);
      url.searchParams.set("api_key", config.apiKey);
      const userData = {
        PlaybackPositionTicks: positionMs * 10000,
        Played: false,
      };
      if (positionMs > 0) {
        // Emby's Resume feed is ordered by LastPlayedDate. A position without
        // that date works on the item detail page but can be absent from
        // Continue Watching, especially when the feed is limited to recent
        // items. Preserve the source progress time instead of making a replay
        // look like fresh playback; position clears deliberately omit it.
        userData.LastPlayedDate = embyResumeLastPlayedDate(media);
      }

      const response = await fetchWithTimeout(url, {
        method: "POST",
        headers: {
          ...authHeaders(config),
          "Content-Type": "application/json",
        },
        lane: media?.lane || "sync",
        body: JSON.stringify(userData),
      });
      if (!response.ok) {
        const error = new Error(`Emby progress update failed with status ${response.status} for item ${item.Id}`);
        error.status = response.status;
        throw error;
      }
      console.log("Emby item resume progress updated", { itemId: item.Id, positionMs });
      if (positionMs > 0) await showEmbyInResume(config, item.Id, media?.lane || "sync");
      lastHttpStatus = response.status;
      return item.Id;
    });

    const writtenIds = (await Promise.all(progressJobs)).filter((itemId) => itemId !== null);
    if (!writtenIds.length) return { platform: "emby", status: "skipped", detail: "Emby has a completed view newer than this resume position" };
    return { platform: "emby", status: "fulfilled", itemId: writtenIds[0], itemIds: writtenIds, positionMs, httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && !media.__identityRetry && (media.type === "episode" || nativeEmbyItems(media, config).length > 0)) {
      invalidateEmbySeriesIdentity(config, media);
      return setEmbyProgress(config, { ...media, __identityRetry: true, __skipDirectIds: true }, { protectNewerView, orderState });
    }
    console.error("Emby progress client failed", error);
    throw error;
  }
}

export async function fetchEmbyEpisodes(config, parentId, media = null) {
  requireEmbyConfig(config);
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/Users/${config.userId}/Items`);
  url.searchParams.set("ParentId", parentId);
  url.searchParams.set("Recursive", "true");
  url.searchParams.set("IncludeItemTypes", "Episode");
  // UserDataLastPlayedDate: without it Emby omits UserData.LastPlayedDate, and
  // the native rail refresh re-marked each predecessor played with no date, so
  // Emby moved its watch date to the refresh time (defect K).
  url.searchParams.set("Fields", "ProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear,MediaSources,MediaStreams,Width,Height");
  url.searchParams.set("api_key", config.apiKey);

  const data = await fetchJson(url, config, media);
  return data?.Items || [];
}

export async function fetchEmbySeriesEpisodes(config, media) {
  requireEmbyConfig(config);
  const { series } = await resolveEmbySeriesIdentity(config, media);
  if (!series.length) return [];

  // Callers use this API to inspect mutable UserData, so only the stable
  // native series identity is reused; episode state is always fetched fresh.
  const settled = await Promise.allSettled(series.map((item) => fetchEmbyEpisodes(config, item.Id, media)));
  const episodes = settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  if (!episodes.length && settled.every((result) => result.status === "rejected")) throw settled[0].reason;
  // Episode-order mapping only treats a full read as proof an episode is absent.
  if (settled.some((result) => result.status === "rejected")) Object.defineProperty(episodes, "incomplete", { value: true });
  return episodes;
}

// Mark played (with `playedAt` as DatePlayed, dropped if the server rejects it) or unplayed by native Id.
async function setEmbyPlayedById(config, itemId, played, { lane = "sync", playedAt = "" } = {}) {
  requireEmbyConfig(config);
  if (!itemId) return { platform: "emby", status: "not_found" };
  const decision = embyLibraryEnforced(config) ? await resolveItemLibraryMembership("emby", config, { Id: itemId }, { lane }) : { allowed: true };
  if (!decision.allowed) return { platform: "emby", status: "skipped", detail: decision.reason || "Emby item is outside monitored libraries" };
  const date = played ? embyDatePlayedParam({ watched_at: playedAt }) : "";
  const send = (withDate) => {
    const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/PlayedItems/${itemId}`);
    url.searchParams.set("api_key", config.apiKey);
    if (withDate && date) url.searchParams.set("DatePlayed", date);
    return fetchWithTimeout(url, { method: played ? "POST" : "DELETE", headers: authHeaders(config), lane });
  };
  let response = await send(true);
  let dateKept = Boolean(date);
  if (!response.ok && date && response.status >= 400 && response.status < 500 && response.status !== 404) {
    dateKept = false;
    response = await send(false);
  }
  if (!response.ok) throw new Error(`Emby mark ${played ? "played" : "unplayed"} failed with status ${response.status} for item ${itemId}`);
  return { platform: "emby", status: "fulfilled", itemId, httpStatus: response.status, ...(dateKept ? { datePlayed: date } : {}) };
}
export const markEmbyUnplayedById = (c, id, o) => setEmbyPlayedById(c, id, false, o);
export const markEmbyPlayedById = (c, id, o) => setEmbyPlayedById(c, id, true, o);

export async function hideEmbyFromResume(config, itemId, { lane = "interactive" } = {}) {
  requireEmbyConfig(config);
  if (!itemId) return { platform: "emby", status: "not_found" };
  if (embyLibraryEnforced(config)) {
    const decision = await resolveItemLibraryMembership("emby", config, { Id: itemId }, { lane });
    if (!decision.allowed) {
      return { platform: "emby", status: "skipped", detail: decision.reason || "Emby item is outside monitored libraries" };
    }
  }
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(itemId)}/HideFromResume`);
  url.searchParams.set("Hide", "true");
  const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders(config), lane });
  if (!response.ok) throw new Error(`Emby resume removal failed with status ${response.status} for item ${itemId}`);
  return { platform: "emby", status: "fulfilled", itemId: String(itemId), httpStatus: response.status };
}

function buildEmbyWatchedItemsUrl(config, { limit = 0, parentId = "" } = {}) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/Users/${config.userId}/Items`);
  url.searchParams.set("Recursive", "true");
  url.searchParams.set("Filters", "IsPlayed");
  url.searchParams.set("IncludeItemTypes", "Movie,Episode");
  url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear");
  // Full scans use cheap stable identity ordering; only bounded recent feeds
  // need the more expensive play-date sort.
  url.searchParams.set("SortBy", Number(limit) > 0 ? "DatePlayed,SortName,Id" : "Id");
  url.searchParams.set("SortOrder", Number(limit) > 0 ? "Descending" : "Ascending");
  url.searchParams.set("EnableTotalRecordCount", "true");
  // No caller reads artwork from this feed. Skipping image tags also skips
  // per-item image enhancer plugins, which slowed this query on a reported server.
  url.searchParams.set("EnableImages", "false");
  if (parentId) url.searchParams.set("ParentId", String(parentId));
  if (Number(limit) > 0) url.searchParams.set("Limit", String(Math.max(1, Math.round(Number(limit)))));
  url.searchParams.set("api_key", config.apiKey);
  return url;
}

// Paged so a large watch history never depends on one response finishing
// inside the outbound timeout; a single unpaged request timed out on big libraries.
export async function fetchEmbyWatchedItems(config, { limit = 0, libraryIds, isCancelled, strict = false, onPage = null, resumePage = null } = {}) {
  requireEmbyConfig(config);
  const scopedIds = effectiveEmbyLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const parents = Array.isArray(scopedIds) && scopedIds.length ? scopedIds : [""];
  const items = [];
  for (const parentId of parents) {
    let verified = false;
    const page = await fetchPagedFeed(
      config,
      (start, pageSize) => {
        const url = buildEmbyWatchedItemsUrl(config, { parentId, limit });
        url.searchParams.set("StartIndex", String(start));
        url.searchParams.set("Limit", String(pageSize));
        return url;
      },
      limit,
      { pageSize: 500, isCancelled, completeScan: true, ...(onPage ? { onPage: (p) => onPage({ ...p, libraryId: String(parentId) }) } : {}), ...(resumePage ? { resumePage: (p) => resumePage({ ...p, libraryId: String(parentId) }) } : {}), ...(strict ? { onSnapshot: ({ complete }) => { verified = complete; } } : {}) },
    );
    if (strict && !verified) throw new Error("Emby watched inventory completeness could not be verified.");
    items.push(...(parentId ? page.map((item) => ({ ...item, __queryLibraryId: String(parentId) })) : page));
  }
  return items;
}

function buildEmbyLibraryItemsUrl(config, { parentId = "" } = {}) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/Users/${config.userId}/Items`);
  url.searchParams.set("Recursive", "true");
  url.searchParams.set("Filters", "IsUnplayed");
  url.searchParams.set("IncludeItemTypes", "Movie,Episode");
  url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear");
  url.searchParams.set("EnableUserData", "true");
  url.searchParams.set("StartIndex", "0");
  url.searchParams.set("EnableTotalRecordCount", "true");
  if (parentId) url.searchParams.set("ParentId", String(parentId));
  url.searchParams.set("api_key", config.apiKey);
  return url;
}

// Full paginated unplayed inventory used by the scheduled availability
// reconciliation. A new duplicate/quality variant is normally unplayed on
// Emby even when Plembfin already knows that the same episode was watched.
export async function fetchEmbyLibraryItems(config, { limit = 0, libraryIds, isCancelled, strict = false, onPage = null, resumePage = null } = {}) {
  requireEmbyConfig(config);
  const scopedIds = effectiveEmbyLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const parents = Array.isArray(scopedIds) && scopedIds.length ? scopedIds : [""];
  const items = [];
  for (const parentId of parents) {
    let verified = false;
    items.push(...await fetchPagedFeed(
      config,
      (start, pageSize) => {
        const url = buildEmbyLibraryItemsUrl(config, { parentId });
        url.searchParams.set("StartIndex", String(start));
        url.searchParams.set("Limit", String(pageSize));
        return url;
      },
      limit,
      { pageSize: 500, isCancelled, completeScan: strict, ...(onPage ? { onPage: (p) => onPage({ ...p, libraryId: String(parentId) }) } : {}), ...(resumePage ? { resumePage: (p) => resumePage({ ...p, libraryId: String(parentId) }) } : {}), ...(strict ? { onSnapshot: ({ complete }) => { verified = complete; } } : {}) },
    ));
    if (strict && !verified) throw new Error("Emby unplayed inventory completeness could not be verified.");
  }
  return items;
}

// User-visible video-capable libraries (views) with their stable ids.
// Includes movies, tvshows, homevideos, musicvideos, and mixed libraries.
export async function listEmbyLibraries(config) {
  requireEmbyConfig(config);
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/Users/${config.userId}/Views`);
  url.searchParams.set("api_key", config.apiKey);
  const data = await fetchJson(url, config);
  const excluded = new Set(["music", "books", "audiobooks", "photos", "playlists", "livetv", "boxsets", "folders", "trailers"]);
  return (data?.Items || [])
    .filter((item) => {
      const col = String(item.CollectionType || "").trim().toLowerCase();
      return Boolean(item?.Id) && (!col || !excluded.has(col));
    })
    .map((item) => {
      const col = String(item.CollectionType || "").trim().toLowerCase();
      return {
        id: String(item.Id),
        name: String(item.Name || item.Id),
        type: col === "movies" ? "movie" : col === "tvshows" ? "show" : (col || "mixed"),
        collectionType: col,
      };
    });
}

// Cheap watched-item count via TotalRecordCount, for plan staleness checks.
export async function countEmbyWatchedItems(config, { libraryIds } = {}) {
  requireEmbyConfig(config);
  const scopedIds = effectiveEmbyLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return 0;
  const parents = Array.isArray(scopedIds) && scopedIds.length ? scopedIds : [""];
  let total = 0;
  for (const parentId of parents) {
    const url = buildEmbyWatchedItemsUrl(config, { limit: 1, parentId });
    const data = await fetchJson(url, config);
    total += Number(data?.TotalRecordCount ?? (data?.Items || []).length);
  }
  return total;
}

export async function fetchEmbyResumableItems(config, { limit = 0, onNativeSnapshot, strictNative = false } = {}) {
  requireEmbyConfig(config);
  const enforced = embyLibraryEnforced(config);
  if (enforced && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const buildNativeResumeUrl = (start, pageSize) => {
    const url = new URL(`${baseUrl}/Users/${encodeURIComponent(config.userId)}/Items/Resume`);
    url.searchParams.set("Recursive", "true");
    // Emby exposes Continue Watching through the dedicated Resume endpoint.
    // The generic Items?Filters=IsResumable query returns an empty snapshot on
    // some Emby versions even while the native Continue Watching rail is full.
    url.searchParams.set("MediaTypes", "Video");
    // Emby omits UserData.LastPlayedDate here unless it is requested. Without
    // it the observation has no source time, so any explicit unwatch outranks
    // a genuinely newer part-watch (docs/decisions.md entry 35).
    url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear,RunTimeTicks");
    url.searchParams.set("StartIndex", String(start));
    url.searchParams.set("Limit", String(pageSize));
    url.searchParams.set("EnableTotalRecordCount", "true");
    url.searchParams.set("api_key", config.apiKey);
    return url;
  };

  const buildLegacyResumeUrl = (start, pageSize) => {
    const url = new URL(`${baseUrl}/Users/${encodeURIComponent(config.userId)}/Items`);
    url.searchParams.set("Recursive", "true");
    url.searchParams.set("Filters", "IsResumable");
    url.searchParams.set("IncludeItemTypes", "Movie,Episode");
    url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear,RunTimeTicks");
    url.searchParams.set("SortBy", "DatePlayed");
    url.searchParams.set("SortOrder", "Descending");
    url.searchParams.set("StartIndex", String(start));
    url.searchParams.set("Limit", String(pageSize));
    url.searchParams.set("api_key", config.apiKey);
    return url;
  };

  const filterIfEnforced = async (items) => (
    enforced ? (await filterAuthorizedTargetItems("emby", config, items, { lane: "sync" })).allowed : items
  );

  let rawSnapshot = null;
  let snapshotEmitted = false;
  let explicitIncomplete = false;
  const captureSnapshot = typeof onNativeSnapshot === "function" || strictNative
    ? (snapshot) => {
      rawSnapshot = snapshot;
      if (snapshot && snapshot.complete === false && snapshot.items?.length) explicitIncomplete = false;
    }
    : null;
  const emitNativeSnapshot = async (items, complete) => {
    if (typeof onNativeSnapshot !== "function" || snapshotEmitted) return;
    snapshotEmitted = true;
    await onNativeSnapshot({ items, complete: Boolean(complete) });
  };

  let native;
  try {
    native = await fetchPagedFeed(config, buildNativeResumeUrl, limit, {
      onSnapshot: captureSnapshot,
      onPage: strictNative ? ({ raw, cursorOut, total }) => {
        if (Number.isSafeInteger(total) && cursorOut < total && (!Array.isArray(raw?.Items) || !raw.Items.length)) {
          explicitIncomplete = true;
        }
        if (raw?.StartIndex !== undefined && Number.isSafeInteger(raw?.StartIndex) && raw.StartIndex < 0) {
          explicitIncomplete = true;
        }
      } : null,
    });
  } catch (error) {
    // A real auth/upstream failure must stay visible to the caller; only a
    // missing route falls through to the legacy query unless strictNative is requested.
    if (strictNative || Number(error?.status) !== 404) {
      if (rawSnapshot) await emitNativeSnapshot(rawSnapshot.items || [], false);
      throw error;
    }
    await emitNativeSnapshot([], false);
    return filterIfEnforced(await fetchPagedFeed(config, buildLegacyResumeUrl, limit));
  }
  if (strictNative && (explicitIncomplete || (rawSnapshot && !rawSnapshot.complete && (native.length > 0 && rawSnapshot.items?.some((row, idx, arr) => {
    const id = String(row?.Id ?? row?.id ?? "").trim();
    return !id || arr.findIndex((other) => String(other?.Id ?? other?.id ?? "").trim() === id) !== idx;
  }))))) {
    const err = new Error("Emby Continue Watching readback was incomplete");
    err.incomplete = true;
    throw err;
  }
  if (native.length) {
    let filtered;
    try {
      filtered = await filterIfEnforced(native);
    } catch (error) {
      await emitNativeSnapshot([], false);
      throw error;
    }
    const snapshotItems = rawSnapshot?.complete
      ? filtered
      : (enforced ? await filterIfEnforced(rawSnapshot?.items || []).catch(() => []) : (rawSnapshot?.items || filtered));
    await emitNativeSnapshot(snapshotItems, Boolean(rawSnapshot?.complete));
    return filtered;
  }
  await emitNativeSnapshot([], Boolean(rawSnapshot?.complete));
  if (strictNative) return [];
  // Both queries exist on modern Emby and either one can come back empty
  // depending on the server: the generic IsResumable filter returns nothing
  // on some versions while Continue Watching is full, and on others
  // /Items/Resume answers 200 with an empty list while IsResumable lists
  // every resumable item - including genuine part-watches with a position
  // over half an hour. An empty answer from one is therefore not evidence
  // that there is nothing to resume, so ask the other before believing it.
  const fallbackItems = await filterIfEnforced(await fetchPagedFeed(config, buildLegacyResumeUrl, limit));
  for (const item of fallbackItems) {
    if (item && typeof item === "object") {
      Object.defineProperty(item, "_plektFromEmbyFallback", { value: true, enumerable: false, configurable: true });
    }
  }
  return fallbackItems;
}

export async function fetchEmbyItemState(config, itemId, { lane = "sync" } = {}) {
  requireEmbyConfig(config);
  const id = String(itemId || "").trim();
  if (!id) return null;
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(id)}`);
  url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear,RunTimeTicks");
  url.searchParams.set("api_key", config.apiKey);
  const response = await fetchWithTimeout(url, { headers: authHeaders(config), lane });
  if (response.status === 404) return null;
  if (!response.ok) {
    const error = new Error(`Emby request failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function fetchEmbyNextUpItems(config, { limit = 0 } = {}) {
  requireEmbyConfig(config);
  const enforced = embyLibraryEnforced(config);
  if (enforced && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const items = await fetchPagedFeed(config, (start, pageSize) => {
    const url = new URL(`${baseUrl}/Shows/NextUp`);
    url.searchParams.set("UserId", config.userId);
    url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,PremiereDate,ProductionYear,RunTimeTicks,MediaSources");
    url.searchParams.set("EnableResumable", "true");
    url.searchParams.set("EnableUserData", "true");
    url.searchParams.set("StartIndex", String(start));
    url.searchParams.set("Limit", String(pageSize));
    url.searchParams.set("api_key", config.apiKey);
    return url;
  }, limit);
  return enforced ? (await filterAuthorizedTargetItems("emby", config, items, { lane: "sync" })).allowed : items;
}

// Keep the reserved device identity for the native rail refresh and for
// filtering callbacks during upgrades. Older builds used a short-lived
// synthetic playback session with a fake resume position; current pushes use
// the same client-facing index refresh at position zero, so no resume progress
// is created and the session is not treated as real playback.
export const UP_NEXT_SEED_DEVICE_ID = "plembfin-up-next-seed";
export function isUpNextSeedDeviceId(value = "") {
  return String(value ?? "").trim().toLowerCase() === UP_NEXT_SEED_DEVICE_ID;
}

const UP_NEXT_RAIL_AUTHORIZATION = `MediaBrowser Client="Plembfin", Device="Plekt Up Next", DeviceId="${UP_NEXT_SEED_DEVICE_ID}", Version="1.0.0"`;

async function embyRailSessionReport(config, path, payload, { lane = "interactive" } = {}) {
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}${path}`);
  url.searchParams.set("api_key", config.apiKey);
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      ...authHeaders(config),
      "Content-Type": "application/json",
      "X-Emby-Authorization": UP_NEXT_RAIL_AUTHORIZATION,
    },
    lane,
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const error = new Error(`Emby native rail refresh failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.status;
}

// Emby's Continue Watching/Resume index is populated by its playback-session
// handlers, even when the item has no resume position. A zero-position,
// immediately stopped session makes that native index recalculate the ready
// episode after its predecessor is marked watched. The reserved device id is
// deliberately retained so the live-session poller and webhook path ignore
// this bookkeeping as playback. Each session raises Emby's PlayCount, so the
// item's play count, watched flag and position are written back afterwards,
// keeping the session's LastPlayedDate that places it on the rail.
async function fetchEmbyUserData(config, id, lane) {
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(id)}`);
  url.searchParams.set("Fields", "UserData");
  url.searchParams.set("api_key", config.apiKey);
  const item = await fetchJson(url, config, { lane });
  return item?.UserData || {};
}

export async function touchEmbyResumeRail(config, itemId, { lane = "interactive" } = {}) {
  requireEmbyConfig(config);
  const id = String(itemId || "").trim();
  if (!id) return { platform: "emby", status: "not_found" };
  // Session reports act as the token's own user. A user linked via the
  // administrator's token would move the administrator's rail, so skip.
  if (config.linkedViaAdmin) return { platform: "emby", status: "skipped", reason: "linked_via_admin" };

  const before = await fetchEmbyUserData(config, id, lane);
  const payload = {
    ItemId: id,
    MediaSourceId: id,
    PositionTicks: 0,
    IsPaused: true,
    CanSeek: true,
    PlayMethod: "DirectStream",
    PlaySessionId: `plembfin-up-next-refresh-${id}`,
  };
  await embyRailSessionReport(config, "/Sessions/Playing", payload, { lane });
  await embyRailSessionReport(config, "/Sessions/Playing/Progress", payload, { lane });
  await embyRailSessionReport(config, "/Sessions/Playing/Stopped", payload, { lane });
  const after = await fetchEmbyUserData(config, id, lane);
  const restoreUrl = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(id)}/UserData`);
  restoreUrl.searchParams.set("api_key", config.apiKey);
  const restored = await fetchWithTimeout(restoreUrl, {
    method: "POST",
    headers: { ...authHeaders(config), "Content-Type": "application/json" },
    lane,
    body: JSON.stringify({
      PlayCount: Number(before.PlayCount || 0),
      Played: before.Played === true,
      PlaybackPositionTicks: Number(before.PlaybackPositionTicks || 0),
      ...(after.LastPlayedDate ? { LastPlayedDate: after.LastPlayedDate } : {}),
    }),
  });
  if (!restored.ok) {
    const error = new Error(`Emby rail refresh UserData restore failed with status ${restored.status}`);
    error.status = restored.status;
    throw error;
  }
  console.log("Emby native Continue Watching rail refreshed", { itemId: id });
  return { platform: "emby", status: "fulfilled", itemId: id, positionMs: 0 };
}

// Emby's Continue Watching index is populated by playback-session handlers,
// not by a UserData position alone. Report the short-lived, paused session and
// then restore the unplayed state at the exact seed position. The reserved
// device identity keeps this bookkeeping out of live-playback ingestion.
// Runtime for an item whose native id is already known. An item resolved
// straight from a stored provider id never passes through a search result that
// carries its runtime, so native-rail verification can fetch it here.
export async function fetchEmbyItemRuntimeMs(config, itemId) {
  requireEmbyConfig(config);
  const id = String(itemId || "").trim();
  if (!id) return 0;
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${encodeURIComponent(config.userId)}/Items/${encodeURIComponent(id)}`);
  url.searchParams.set("api_key", config.apiKey);
  const item = await fetchJson(url, config);
  const ticks = Number(item?.RunTimeTicks || 0);
  return Number.isFinite(ticks) && ticks > 0 ? Math.round(ticks / 10000) : 0;
}

// ---------------------------------------------------------------------------
// Personal ratings
// ---------------------------------------------------------------------------

function embyProviderIds(item = {}) {
  const ids = item.ProviderIds || {};
  return {
    imdb: ids.Imdb || ids.imdb || "",
    tmdb: ids.Tmdb || ids.tmdb || "",
    tvdb: ids.Tvdb || ids.tvdb || "",
    emby: item.Id || "",
  };
}

function embyRatingRecord(item = {}) {
  const type = String(item.Type || item.type || "").toLowerCase();
  const isEpisode = type === "episode";
  const isShow = type === "series";
  const providerIds = embyProviderIds(item);
  const seriesIds = isEpisode ? {
    imdb: item.SeriesProviderIds?.Imdb || item.SeriesProviderIds?.imdb || "",
    tmdb: item.SeriesProviderIds?.Tmdb || item.SeriesProviderIds?.tmdb || "",
    tvdb: item.SeriesProviderIds?.Tvdb || item.SeriesProviderIds?.tvdb || "",
  } : providerIds;
  return {
    media: {
      media_type: isEpisode ? "episode" : isShow ? "tv" : "movie",
      title: String(item.Name || item.Title || "Untitled"),
      tmdb_id: seriesIds.tmdb || "",
      tvdb_id: seriesIds.tvdb || "",
      imdb_id: seriesIds.imdb || "",
      show_title: isEpisode ? String(item.SeriesName || item.SeriesName || "") : "",
      show_tmdb_id: isEpisode ? seriesIds.tmdb || "" : "",
      show_tvdb_id: isEpisode ? seriesIds.tvdb || "" : "",
      show_imdb_id: isEpisode ? seriesIds.imdb || "" : "",
      episode_tmdb_id: isEpisode ? providerIds.tmdb || "" : "",
      episode_tvdb_id: isEpisode ? providerIds.tvdb || "" : "",
      episode_imdb_id: isEpisode ? providerIds.imdb || "" : "",
      season: isEpisode ? Number(item.ParentIndexNumber) : null,
      episode: isEpisode ? Number(item.IndexNumber) : null,
      year: Number(item.ProductionYear || 0) || null,
      poster_url: "",
    },
    providerItemId: String(item.Id || ""),
    providerIds,
    rating: Number(item.UserData?.Rating),
    ratedAt: null,
  };
}

export async function fetchEmbyPersonalRatingSnapshot(config, { libraryIds } = {}) {
  requireEmbyConfig(config);
  const scopedIds = effectiveEmbyLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const parents = Array.isArray(scopedIds) && scopedIds.length ? scopedIds : [""];
  const records = [];
  const seenItemIds = new Set();
  const pageSize = 200;
  for (const parentId of parents) {
    let completed = false;
    for (let start = 0; start <= 10_000_000; start += pageSize) {
      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/Items`);
      url.searchParams.set("Recursive", "true");
      url.searchParams.set("IncludeItemTypes", "Movie,Series,Episode");
      url.searchParams.set("Fields", "ProviderIds,SeriesProviderIds,UserData,UserDataLastPlayedDate,PremiereDate,ProductionYear");
      if (parentId) url.searchParams.set("ParentId", String(parentId));
      url.searchParams.set("StartIndex", String(start));
      url.searchParams.set("Limit", String(pageSize));
      url.searchParams.set("api_key", config.apiKey);
      const response = await fetchWithTimeout(url, { headers: authHeaders(config), lane: "sync" });
      if (!response.ok) {
        const error = new Error(`Emby rating scan failed with status ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      const page = ratingSnapshotPage(data, start, pageSize, "Emby");
      for (const item of page) {
        const id = String(item.Id || "");
        if (id && seenItemIds.has(id)) continue;
        if (id) seenItemIds.add(id);
        const rating = Number(item.UserData?.Rating);
        if (!Number.isFinite(rating) || rating < 1 || rating > 10) continue;
        const record = embyRatingRecord(item);
        record.rating = Math.round(rating);
        if (Number.isInteger(record.rating) && record.rating >= 1 && record.rating <= 10) records.push(record);
      }
      const total = Number(data?.TotalRecordCount || 0);
      if (!page.length || page.length < pageSize || (total > 0 && start + page.length >= total)) {
        completed = true;
        break;
      }
    }
    if (!completed) throw new Error("Emby rating snapshot exceeded the pagination safety limit");
  }
  return records;
}

async function writeEmbyPersonalRating(config, media, rating, { lane = "sync" } = {}) {
  requireEmbyConfig(config);
  if (embyLibraryEnforced(config) && !getProviderLibrarySelection(config, "emby").hasSelectedLibraries) {
    return { platform: "emby", status: "skipped", detail: "No monitored Emby libraries selected" };
  }
  const type = media.media_type || media.mediaType || media.type;
  const hasEpisodeCoordsInTitle = /(?:\s*-\s*|\s+)S\d+E\d+/i.test(String(media.title || ""));
  const lookup = {
    ...media,
    lane,
    type,
    ...(type === "episode" && media.show_title && !hasEpisodeCoordsInTitle ? { title: media.show_title } : {}),
    ids: {
      tmdb: media.show_tmdb_id || media.tmdb_id,
      tvdb: media.show_tvdb_id || media.tvdb_id,
      imdb: media.show_imdb_id || media.imdb_id,
    },
  };
  const items = await findEmbyItemsForMutation(config, lookup);
  if (!items?.length) return { platform: "emby", status: "not_found" };
  let lastHttpStatus = 200;
  for (const item of items) {
    const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/Items/${item.Id}/UserData`);
    url.searchParams.set("api_key", config.apiKey);
    const body = { Rating: rating == null ? null : Math.max(1, Math.min(10, Math.round(Number(rating)))) };
    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers: { ...authHeaders(config), "Content-Type": "application/json" },
      lane,
      body: JSON.stringify(body),
    });
    if (response.status === 404) return { platform: "emby", status: "not_found", itemId: item.Id };
    if (!response.ok) {
      const error = new Error(`Emby personal rating update failed with status ${response.status}`);
      error.status = response.status;
      throw error;
    }
    lastHttpStatus = response.status;
    await verifyEmbyPersonalRating(config, item.Id, body.Rating, lane);
  }
  return { platform: "emby", status: "fulfilled", itemId: items[0].Id, itemIds: items.map((item) => item.Id), httpStatus: lastHttpStatus };
}

// Emby 4.9.5.0 answers 204 to a UserData Rating write without storing it, so a
// successful response is not evidence of delivery. Read the item back and fail
// the write unless the stored rating matches what was sent.
async function verifyEmbyPersonalRating(config, itemId, expected, lane) {
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/Users/${config.userId}/Items/${itemId}`);
  url.searchParams.set("Fields", "UserData");
  url.searchParams.set("api_key", config.apiKey);
  const response = await fetchWithTimeout(url, { headers: authHeaders(config), lane });
  if (!response.ok) {
    const error = new Error(`Emby personal rating read-back failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const item = await response.json();
  const raw = item?.UserData?.Rating;
  const stored = raw == null || raw === "" ? null : Number(raw);
  const matches = expected == null
    ? stored == null || !Number.isFinite(stored) || stored < 1
    : Number.isFinite(stored) && Math.round(stored) === expected;
  if (!matches) {
    throw new Error(expected == null
      ? `Emby accepted the rating clear but item ${itemId} still reports rating ${stored}`
      : `Emby accepted the rating write but did not store it (item ${itemId} reports ${stored == null ? "no rating" : `rating ${stored}`}, expected ${expected})`);
  }
}

export function setEmbyPersonalRating(config, media, rating, options = {}) {
  return writeEmbyPersonalRating(config, media, rating, options);
}

export function clearEmbyPersonalRating(config, media, options = {}) {
  return writeEmbyPersonalRating(config, media, null, options);
}
