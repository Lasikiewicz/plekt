import { dedupePlexItemsByRatingKey, onePlexItemPerWatchState } from "./plexWatchCopies.js";
import { heldSend, isRestoredOnly } from "./lostWatchHolds.js";
import { isVerboseLogging, traceLog } from "./logVerbose.js"; import { unmonitoredLibraryIds, unmonitoredLibraryDetail } from "./unmonitoredLibraryDetail.js"; import { prepareEpisodeOrderTarget, episodeOrderSkipResult, isOrderProgress, writesExactItems } from "./episodeOrderWatch.js";
import { plexRatingSnapshotPage, ratingSnapshotArray } from "./ratingSnapshotSafety.js";
import { fetchPlexWithRefresh } from "./plexFetch.js";
import { compoundEpisodeForMedia, compoundEpisodeItemsForMedia } from "./compoundEpisode.js";
import { restoreLookupKey } from "./restoreLookupCache.js";
import { sameTitleIgnoringYear as titleMatches, titleIdentityKey, titleMatchKey } from "./titleMatch.js";
import { nativeProviderItemIds } from "./providerItemIds.js";
import {
  filterAuthorizedTargetItems,
  getProviderLibrarySelection,
  registerLibrarySelectionInvalidator,
  resolveItemLibraryMembership,
} from "./librarySelection.js";
import {
  PLEX_ALREADY_MATCHING_DETAIL,
  PLEX_POLICY_SKIP_DETAIL,
  isHistoricalWatchIntent,
  plexHistoricalWatchedAllowed,
  resolveWatchSyncIntent,
} from "./watchSyncPolicy.js";
// Plex accepts the token as a header everywhere the query parameter works; the
// header keeps it out of Plex/reverse-proxy access logs and our own error logs.

function trimTrailingSlash(value = "") {
  return String(value).replace(/\/+$/, "");
}

function requirePlexConfig(config = {}) {
  if (!config.baseUrl || !config.token) {
    throw new Error("Missing Plex baseUrl or token");
  }
}

function normalizePlexIdentity(value = "") {
  return String(value || "").trim().toLowerCase();
}

function isOwnerPlexUsername(username = "") {
  return username === "admin" || username === "owner";
}

function accountMatchesUsername(account = {}, username = "") {
  return [
    account.name,
    account.title,
    account.username,
    account.accountName,
  ]
    .map(normalizePlexIdentity)
    .some((value) => value === username);
}

// Memoized username → accountID resolution. Without this every playstate
// operation re-fetches /accounts (an N+1 during full syncs). Failed/unmatched
// lookups are cached briefly so a misconfigured username doesn't hammer Plex.
const accountIdCache = new Map();
const ACCOUNT_ID_TTL_MS = 10 * 60 * 1000;
const ACCOUNT_ID_NEGATIVE_TTL_MS = 60 * 1000;
// A transport or HTTP failure is not "not found", so it is never stored as a
// negative account id. A short cooldown still stops a 5-second poller from
// retrying /accounts on every failing tick.
const ACCOUNT_ID_FAILURE_COOLDOWN_MS = 15 * 1000;
const accountIdFailureUntil = new Map();
// One warning per account until it resolves, so a retrying poller does not flood the log.
const accountWarned = new Set();
function warnAccountMappingOnce(key, message) {
  if (accountWarned.has(key)) return;
  accountWarned.add(key);
  console.warn(message);
}

function noteAccountLookupFailure(cacheKey) {
  accountIdFailureUntil.set(cacheKey, Date.now() + ACCOUNT_ID_FAILURE_COOLDOWN_MS);
}

export function resetPlexAccountIdCacheForTests() {
  accountIdCache.clear();
  accountIdFailureUntil.clear();
  accountWarned.clear();
}

export async function resolvePlexAccountId(config = {}, { lane = "sync" } = {}) {
  const username = normalizePlexIdentity(config.username);
  if (!username) return null;
  if (isOwnerPlexUsername(username)) return 1;

  const baseUrl = trimTrailingSlash(config.baseUrl);
  const cacheKey = `${baseUrl}|${username}`;
  const cached = accountIdCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const failedUntil = Number(accountIdFailureUntil.get(cacheKey) || 0);
  if (failedUntil > Date.now()) return null;

  const accountsUrl = new URL(`${baseUrl}/accounts`);

  // A token that does not belong to the server owner (friend or Home user) cannot
  // read /accounts, but its local account id is the plex.tv user id stored with the
  // connection. serverOwned === false proves non-owner; a 401/403 from /accounts is
  // the same proof when ownership was never recorded.
  const linkedId = Number(config.remoteUserId);
  const hasLinkedId = Number.isInteger(linkedId) && linkedId > 0;
  if (hasLinkedId && config.serverOwned === false) {
    accountIdCache.set(cacheKey, { value: linkedId, expiresAt: Date.now() + ACCOUNT_ID_TTL_MS });
    return linkedId;
  }

  let accountId = null;
  // Only a definite answer from /accounts is cached as an id or a not-found.
  // A failed request is not "not found", so account-scoped reads still abort.
  // The short cooldown below only delays the next /accounts retry.
  let definite = false;
  try {
    const response = await fetchPlexWithRefresh(config, accountsUrl, { lane });
    if ((response.status === 401 || response.status === 403) && hasLinkedId) {
      accountId = linkedId;
      definite = true;
    } else if (!response.ok) {
      warnAccountMappingOnce(cacheKey, `Plex account mapping failed with HTTP ${response.status}`);
    } else {
      const body = await response.json();
      const accounts = body?.MediaContainer?.Account || [];
      const matchedAccount = accounts.find((account) => accountMatchesUsername(account, username));
      const parsed = Number(matchedAccount?.id);
      if (Number.isFinite(parsed)) accountId = parsed;
      else console.warn(`Plex account mapping did not find configured username "${config.username}"`);
      definite = true;
    }
  } catch (error) {
    warnAccountMappingOnce(cacheKey, `Plex account mapping failed: ${error.message}`);
  }
  if (!definite) {
    noteAccountLookupFailure(cacheKey);
    return null;
  }
  accountIdFailureUntil.delete(cacheKey);
  if (accountId != null) accountWarned.delete(cacheKey);

  accountIdCache.set(cacheKey, {
    value: accountId,
    expiresAt: Date.now() + (accountId != null ? ACCOUNT_ID_TTL_MS : ACCOUNT_ID_NEGATIVE_TTL_MS),
  });
  return accountId;
}

// A configured Home user whose id cannot be resolved must not fall back to the
// token owner's account, which is what an unscoped Plex request answers for.
// Abort the account-scoped read or write instead (10 November 2026 audit, step 3).
export async function resolveRequiredPlexAccountId(config = {}, { lane = "sync" } = {}) {
  const accountId = await resolvePlexAccountId(config, { lane });
  if (accountId == null && normalizePlexIdentity(config.username)) {
    const error = new Error(`Plex account "${config.username}" could not be resolved; the request was not sent`);
    error.code = "PLEX_ACCOUNT_UNRESOLVED";
    throw error;
  }
  return accountId;
}

async function addConfiguredPlexAccountId(url, config = {}, { lane = "sync" } = {}) {
  const accountId = await resolveRequiredPlexAccountId(config, { lane });
  if (accountId != null) {
    url.searchParams.set("accountID", String(accountId));
  }
  return accountId;
}

function plexGuidCandidates(media) {
  const candidates = [];

  if (media.ids?.imdb) {
    candidates.push(`imdb://${media.ids.imdb}`);
    candidates.push(`com.plexapp.agents.imdb://${media.ids.imdb}`);
  }

  if (media.ids?.tmdb) {
    candidates.push(`tmdb://${media.ids.tmdb}`);
    candidates.push(`themoviedb://${media.ids.tmdb}`);
    candidates.push(`com.plexapp.agents.themoviedb://${media.ids.tmdb}`);
  }

  if (media.ids?.tvdb) {
    candidates.push(`tvdb://${media.ids.tvdb}`);
    candidates.push(`thetvdb://${media.ids.tvdb}`);
    candidates.push(`com.plexapp.agents.thetvdb://${media.ids.tvdb}`);
  }

  return [...new Set(candidates)];
}

function extractYear(title) {
  const match = String(title || "").match(/\((\d{4})\)/);
  return match ? Number(match[1]) : undefined;
}

function removeTrailingYear(title) {
  return String(title || "").replace(/\s*\(\d{4}\)\s*$/, "").trim();
}

function yearMatches(dbTitle, resultYear, explicitYear = null) {
  const dbYear = Number(explicitYear || 0) || extractYear(dbTitle);
  if (!dbYear || !resultYear) return true;
  return Number(dbYear) === Number(resultYear);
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

function plexGuidIds(item = {}) {
  const ids = {};
  for (const guid of item.Guid || []) {
    const match = String(guid?.id || guid || "").match(/(?:^|\.)(imdb|tmdb|tvdb|themoviedb|thetvdb):\/\/([^/?]+)/i);
    if (match) ids[match[1].toLowerCase().replace("themoviedb", "tmdb").replace("thetvdb", "tvdb")] = match[2].toLowerCase();
  }
  return ids;
}

// A year-less title such as "Scrubs" matches both "Scrubs" (2001) and
// "Scrubs (2026)", and /search results carry no Guids, so the first hit used to
// win: the reboot's Up Next card resolved to the 2001 show's episodes. When the
// request has ids, read each candidate's Guids and return the first one that
// shares an id with it. A differing id alone is not a conflict: watch records
// mix the episode's own imdb/tvdb ids with the show's tmdb id. With no shared
// id anywhere, keep the first title match as before. Explicit show ids are
// different: a candidate whose own TMDB or TVDB id differs from the request's
// show id is another show with the same name, even when it is the only title
// match (the Australian "The Assembly" must not resolve to the UK show).
function showIdsConflict(media = {}, ids = {}) {
  return ["tmdb", "tvdb"].some((provider) => {
    const wanted = String(media?.[`show_${provider}_id`] || "").trim().toLowerCase();
    return Boolean(wanted && ids[provider] && ids[provider] !== wanted);
  });
}

function packPlexMatchItems(items = []) {
  const unique = dedupePlexItemsByRatingKey(items);
  if (!unique.length) return undefined;
  return unique.length > 1 ? { ...unique[0], __compoundItems: unique } : unique[0];
}

export function samePlexIdentityAcrossLibraries(primary = {}, candidate = {}) {
  const primaryKey = String(primary?.ratingKey || "").trim();
  const candidateKey = String(candidate?.ratingKey || "").trim();
  if (!primaryKey || !candidateKey || primaryKey === candidateKey) return false;
  const primaryGuid = String(primary?.guid || "").trim().toLowerCase();
  const candidateGuid = String(candidate?.guid || "").trim().toLowerCase();
  if (primaryGuid && candidateGuid && primaryGuid === candidateGuid) return true;
  const primaryIds = plexGuidIds(primary);
  const candidateIds = plexGuidIds(candidate);
  const providers = ["imdb", "tmdb", "tvdb"];
  const shared = providers.some((p) => primaryIds[p] && candidateIds[p] && primaryIds[p] === candidateIds[p]);
  const conflict = providers.some((p) => primaryIds[p] && candidateIds[p] && primaryIds[p] !== candidateIds[p]);
  return shared && !conflict;
}

async function pickShowSearchResultByIds(config, media, candidates, { requireSharedId = media?.sharedIdOnly === true } = {}) {
  const requested = Object.fromEntries(["imdb", "tmdb", "tvdb"]
    .map((provider) => [provider, String(media?.ids?.[provider] || "").trim().toLowerCase()])
    .filter(([, value]) => value));
  const hasShowIds = ["tmdb", "tvdb"].some((provider) => String(media?.[`show_${provider}_id`] || "").trim());
  if (requireSharedId && !Object.keys(requested).length) return undefined;
  if (!candidates.length) return undefined;
  if (!Object.keys(requested).length) {
    const primary = candidates[0];
    const siblings = candidates.filter((c) => samePlexIdentityAcrossLibraries(primary, c));
    return packPlexMatchItems([primary, ...siblings]);
  }
  if (candidates.length < 2 && !hasShowIds && !requireSharedId) return candidates[0];
  let first;
  const matched = [];
  const hydrated = [];
  for (const candidate of candidates) {
    let item = candidate;
    if (!(item.Guid || []).length && item.ratingKey) {
      try {
        item = (await fetchPlexMetadataItem(config, item.ratingKey, { lane: media?.lane || "sync" })) || candidate;
      } catch (error) {
        media.unreadCopies.push(candidate); console.warn(`Plex search fallback could not read Guids for ${candidate.ratingKey}`, error.message);
      }
    }
    const ids = plexGuidIds(item);
    if (showIdsConflict(media, ids)) continue;
    hydrated.push(item);
    if (Object.keys(requested).some((provider) => ids[provider] === requested[provider])) {
      matched.push(item);
    }
    first ||= item;
  }
  if (matched.length) return packPlexMatchItems(matched);
  if (requireSharedId || !first) return undefined;
  const siblings = hydrated.filter((c) => samePlexIdentityAcrossLibraries(first, c));
  return packPlexMatchItems([first, ...siblings]);
}

async function pickMovieSearchResultByIds(config, media, candidates) {
  if (!candidates.length) return undefined;
  const requested = Object.fromEntries(["imdb", "tmdb", "tvdb"]
    .map((provider) => [provider, String(media?.ids?.[provider] || "").trim().toLowerCase()])
    .filter(([, value]) => value));
  if (!Object.keys(requested).length) {
    if (candidates.length === 1) return candidates[0];
    const primary = candidates[0];
    const sameGuidAll = candidates.every((c) => c === primary || samePlexIdentityAcrossLibraries(primary, c));
    return sameGuidAll ? packPlexMatchItems(candidates) : undefined;
  }
  const matched = [];
  const nonConflicting = [];
  for (const candidate of candidates) {
    let item = candidate;
    if (!(item.Guid || []).length && item.ratingKey) {
      try {
        item = (await fetchPlexMetadataItem(config, item.ratingKey, { lane: media?.lane || "sync" })) || candidate;
      } catch (error) {
        media.unreadCopies.push(candidate); console.warn(`Plex movie search fallback could not read Guids for ${candidate.ratingKey}`, error.message);
      }
    }
    const ids = plexGuidIds(item);
    const conflicts = Object.keys(requested).some((provider) => ids[provider] && ids[provider] !== requested[provider]);
    if (conflicts) continue;
    if (Object.keys(requested).some((provider) => ids[provider] === requested[provider])) {
      matched.push(item);
    }
    nonConflicting.push(item);
  }
  if (matched.length || media.sharedIdOnly) return matched.length ? packPlexMatchItems(matched) : undefined;
  if (nonConflicting.length === 1) return nonConflicting[0];
  if (nonConflicting.length > 1) {
    const primary = nonConflicting[0];
    if (nonConflicting.every((c) => c === primary || samePlexIdentityAcrossLibraries(primary, c))) {
      return packPlexMatchItems(nonConflicting);
    }
  }
  return undefined;
}

// Plex names a show that shares its title with another country's version
// "The Assembly (UK)", while watch records and Up Next cards carry "The
// Assembly". The guid lookup cannot bridge the two: this server's
// /library/all?guid= matches only Plex's own plex:// guid, never an external
// id. So a show search also accepts a title that differs only by a trailing
// qualifier, but only on a candidate whose Guids share an id with the request.
function removeTrailingQualifier(title) {
  return String(title || "").replace(/\s*\([^()]*\)\s*$/, "").trim();
}

async function searchPlexFallback(config, media, targetType) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  media = { ...media, unreadCopies: media.unreadCopies || [] };
  const parsed = parseShowTitle(media.title);
  const isShowSearch = targetType === "show" || targetType === "series";
  const primaryQueryTitle = isShowSearch ? parsed.title : media.title;
  const retryQueryTitle = isShowSearch ? removeTrailingYear(primaryQueryTitle) : primaryQueryTitle;
  const queryTitles = [...new Set([primaryQueryTitle, retryQueryTitle].map((title) => String(title || "").trim()).filter(Boolean))];

  let anySucceeded = false;
  let lastErrorStatus = 0;
  for (const queryTitle of queryTitles) {
    const url = new URL(`${baseUrl}/search`);
    url.searchParams.set("query", queryTitle);

    traceLog("Plex search fallback started", { query: queryTitle, targetType });
    const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });

    if (!response.ok) {
      lastErrorStatus = response.status;
      media.lookupIssues?.push("search failed"); console.error("Plex search fallback failed", { status: response.status });
      continue;
    }
    anySucceeded = true;

    const body = await response.json();
    const results = body?.MediaContainer?.Metadata || [];

    const typeMatched = results.filter((item) => {
      const itemType = item.type === "series" ? "show" : item.type;
      const expectedType = targetType === "series" ? "show" : targetType;
      return itemType === expectedType && yearMatches(media.title, item.year, media.year);
    });
    const titleMatched = typeMatched.filter((item) => titleMatches(queryTitle, item.title));
    let matched = isShowSearch
      ? await pickShowSearchResultByIds(config, media, titleMatched)
      : await pickMovieSearchResultByIds(config, media, titleMatched);
    if (!matched && isShowSearch) {
      const qualified = typeMatched.filter((item) => !titleMatches(queryTitle, item.title)
        && titleMatches(queryTitle, removeTrailingQualifier(item.title)));
      if (qualified.length) matched = await pickShowSearchResultByIds(config, media, qualified, { requireSharedId: true });
    }

    if (matched?.ratingKey) {
      if (media.unreadCopies.length) partialMatches.add(matched);
      traceLog("Plex search fallback matched item", { ratingKey: matched.ratingKey, title: matched.title, year: matched.year, query: queryTitle });
      return matched;
    }
  }

  if (!anySucceeded && lastErrorStatus > 0) {
    throw new Error(`Plex search failed with status ${lastErrorStatus}`);
  }

  return undefined;
}

// In-memory cache for resolved Plex rating keys to avoid repetitive slow queries/searches.
const plexRatingKeyCache = new Map();
// Matches of a search that could not read every copy. A caller that passes `unreadCopies` does not use them from the cache.
const partialMatches = new WeakSet();
const plexSeriesIdentityCache = new Map();
const plexSeriesInFlight = new Map();
const plexEpisodeSeriesMetadataCache = new Map();
const plexEpisodeSeriesMetadataInFlight = new Map();
const PLEX_IDENTITY_TTL_MS = 10 * 60 * 1000;
const PLEX_IDENTITY_MAX_ENTRIES = 100;
const PLEX_EPISODE_SERIES_METADATA_TTL_MS = 10 * 60 * 1000;
const PLEX_EPISODE_SERIES_METADATA_NEGATIVE_TTL_MS = 20 * 1000;
const PLEX_EPISODE_SERIES_METADATA_MAX_ENTRIES = 200;
let plexCacheNow = () => Date.now();

function mediaIdentitiesCompatible(left = {}, right = {}) {
  return ["imdb", "tmdb", "tvdb"].every((provider) => {
    const a = String(left?.ids?.[provider] || "").trim().toLowerCase();
    const b = String(right?.ids?.[provider] || "").trim().toLowerCase();
    return !a || !b || a === b;
  });
}

function plexConnectionScope(config = {}) {
  return `${trimTrailingSlash(config.baseUrl).toLowerCase()}|${normalizePlexIdentity(config.username || config.userId || "owner")}`;
}

function getCacheKey(media, config = {}, { series = false } = {}) {
  const type = String(media?.type || "").toLowerCase();
  const season = series ? "x" : (media?.season != null ? String(media.season) : "x");
  const episode = series ? "x" : (media?.episode != null ? String(media.episode) : "x");
  const imdb = media?.ids?.imdb || media?.imdb || "";
  const tmdb = media?.ids?.tmdb || media?.tmdb || "";
  const tvdb = media?.ids?.tvdb || media?.tvdb || "";
  const title = titleIdentityKey(media?.title);
  
  const scope = plexConnectionScope(config) + (media?.sharedIdOnly ? ":shared-id" : "");
  if (imdb) return `${scope}:${type}:${season}:${episode}:imdb:${imdb}`;
  if (tmdb) return `${scope}:${type}:${season}:${episode}:tmdb:${tmdb}`;
  if (tvdb) return `${scope}:${type}:${season}:${episode}:tvdb:${tvdb}`;
  return `${scope}:${type}:${season}:${episode}:title:${title}`;
}

function plexSeriesAliases(config, media) {
  const scope = plexConnectionScope(config) + (media?.sharedIdOnly ? ":shared-id" : "");
  const aliases = [];
  for (const [provider, value] of Object.entries(media.ids || {})) {
    if (value) aliases.push(`${scope}|${provider}:${String(value).toLowerCase()}`);
  }
  const title = titleMatchKey(removeTrailingYear(parseShowTitle(media.title).title));
  const year = extractYear(media.title);
  if (title && !media.sharedIdOnly) aliases.push(`${scope}|title:${title}${year ? `|year:${year}` : ""}`);
  return [...new Set(aliases)];
}

function getRatingKeyCache(key, media) {
  const entry = plexRatingKeyCache.get(key);
  if (!entry || (entry.partial && media.unreadCopies)) return null;
  if (entry.expiresAt <= plexCacheNow()) { plexRatingKeyCache.delete(key); return null; }
  return entry.ratingKeys || (entry.ratingKey ? [entry.ratingKey] : null);
}

function setRatingKeyCache(key, ratingKeyOrKeys, partial = false) {
  const ratingKeys = [...new Set((Array.isArray(ratingKeyOrKeys) ? ratingKeyOrKeys : [ratingKeyOrKeys])
    .map((value) => String(value || "").trim())
    .filter(Boolean))];
  if (!ratingKeys.length) return;
  plexRatingKeyCache.set(key, { ratingKey: ratingKeys[0], ratingKeys, partial, expiresAt: plexCacheNow() + PLEX_IDENTITY_TTL_MS });
  while (plexRatingKeyCache.size > PLEX_IDENTITY_MAX_ENTRIES * 4) {
    plexRatingKeyCache.delete(plexRatingKeyCache.keys().next().value);
  }
}

export function __resetPlexIdentityCache() {
  plexRatingKeyCache.clear();
  plexSeriesIdentityCache.clear();
  plexSeriesInFlight.clear();
  plexEpisodeSeriesMetadataCache.clear();
  plexEpisodeSeriesMetadataInFlight.clear();
  plexCacheNow = () => Date.now();
}

registerLibrarySelectionInvalidator(({ provider }) => {
  if (!provider || provider === "plex") {
    plexRatingKeyCache.clear();
    plexSeriesIdentityCache.clear();
    plexEpisodeSeriesMetadataCache.clear();
  }
});

function plexLibraryEnforced(config = {}) {
  return Boolean(config?.libraryMonitoringEnforced || Array.isArray(config?.monitoredLibraryIds));
}

function effectivePlexLibraryIds(config = {}, requestedLibraryIds = null) {
  if (!plexLibraryEnforced(config)) return requestedLibraryIds;
  const monitored = getProviderLibrarySelection(config, "plex").selectedIds;
  if (!monitored.length) return [];
  if (Array.isArray(requestedLibraryIds)) {
    if (!requestedLibraryIds.length) return [];
    const allowed = new Set(monitored.map(String));
    return requestedLibraryIds.map(String).filter((id) => allowed.has(id));
  }
  return monitored;
}

// True unless the connection enforces monitored libraries and the item's
// section is known and outside them. An item with no section id is kept.
export function plexSectionMonitored(config = {}, sectionId) {
  if (!plexLibraryEnforced(config) || sectionId == null || sectionId === "") return true;
  return effectivePlexLibraryIds(config, null).map(String).includes(String(sectionId));
}

async function findPlexSeries(config, media) {
  // Namespaced separately from the item cache. For an episode both lookups derive
  // the same key from `media`, so a shared slot lets the episode's ratingKey
  // overwrite its series' - and a later series lookup then returns the episode,
  // whose /allLeaves is empty, so the episode stops matching.
  const cacheKey = `series:${getCacheKey(media, config, { series: true })}`;
  {
    const ratingKeys = getRatingKeyCache(cacheKey, media);
    if (ratingKeys?.length) {
      try {
        const items = (await Promise.all(
          ratingKeys.map((ratingKey) => fetchPlexMetadataItem(config, ratingKey, { lane: media?.lane || "sync" }).catch(() => null)),
        )).filter((item) => item?.ratingKey);
        if (items.length === ratingKeys.length) {
          return packPlexMatchItems(items);
        }
      } catch (error) {
        console.warn(`Direct Plex series lookup by cached ratingKey ${ratingKeys[0]} failed, falling back to search`, error.message);
      }
      plexRatingKeyCache.delete(cacheKey);
    }
  }

  const baseUrl = trimTrailingSlash(config.baseUrl);
  const candidates = plexGuidCandidates(media);
  let series;
  if (candidates.length > 0) {
    // One line for the whole fan-out. Logging per candidate meant three or more
    // near-identical entries for every single lookup.
    traceLog("Plex series lookup started", { guids: candidates });
    const lookups = await Promise.allSettled(candidates.map(async (guid) => {
      const url = new URL(`${baseUrl}/library/all`);
      url.searchParams.set("guid", guid);
      url.searchParams.set("type", "2"); // 2 is Show/Series in Plex
      const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
      if (!response.ok) {
        media.lookupIssues?.push("id lookup failed"); console.error("Plex series lookup failed", { status: response.status, guid });
        return [];
      }
      const body = await response.json();
      const metadata = body?.MediaContainer?.Metadata || [];
      const shows = metadata.filter((m) => m.type === "show" || m.type === "series");
      return shows.length ? shows : metadata;
    }));

    const matchedShows = dedupePlexItemsByRatingKey(
      lookups.flatMap((r) => (r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [])),
    );
    if (lookups.some((r) => r.status === "rejected")) media.lookupIssues?.push("id lookup failed");
    if (matchedShows.length) {
      traceLog("Plex series lookup matched item", { ratingKey: matchedShows[0].ratingKey, ratingKeys: matchedShows.map((s) => s.ratingKey) });
      series = packPlexMatchItems(matchedShows);
    }
  }

  series ||= await searchPlexFallback(config, media, "show");

  if (series?.ratingKey) {
    const seriesKeys = (series.__compoundItems || [series]).map((s) => s.ratingKey).filter(Boolean);
    setRatingKeyCache(cacheKey, seriesKeys, partialMatches.has(series));
  }

  return series;
}

export { findPlexSeries };

export async function fetchPlexSeriesEpisodes(config, media, resolvedSeries = null) {
  requirePlexConfig(config);
  const series = resolvedSeries || await findPlexSeries(config, media);
  if (!series?.ratingKey) return [];

  const baseUrl = trimTrailingSlash(config.baseUrl);
  const url = new URL(`${baseUrl}/library/metadata/${series.ratingKey}/allLeaves`);
  url.searchParams.set("includeGuids", "1");
  url.searchParams.set("includeMedia", "1");

  const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
  if (!response.ok) {
    throw new Error(`Plex allLeaves lookup failed with status ${response.status} for series ${series.ratingKey}`);
  }

  const body = await response.json();
  const container = body?.MediaContainer || {};
  const sectionId = container.librarySectionID ?? series.librarySectionID;
  return (container.Metadata || []).map((item) => (item.librarySectionID != null || sectionId == null
    ? item : { ...item, librarySectionID: String(sectionId) }));
}

async function findPlexMovie(config, media) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const candidates = plexGuidCandidates(media);

  if (candidates.length > 0) {
    const lookups = await Promise.allSettled(candidates.map(async (guid) => {
      const url = new URL(`${baseUrl}/library/all`);
      url.searchParams.set("guid", guid);
      url.searchParams.set("type", "1"); // 1 is Movie in Plex
      if (isVerboseLogging()) console.log("Plex movie lookup started", { guid });
      const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
      if (!response.ok) {
        media.lookupIssues?.push("id lookup failed"); console.error("Plex movie lookup failed", { status: response.status, guid });
        return [];
      }
      const body = await response.json();
      const metadata = body?.MediaContainer?.Metadata || [];
      const movies = metadata.filter((m) => m.type === "movie");
      return movies.length ? movies : metadata;
    }));

    const matchedMovies = dedupePlexItemsByRatingKey(
      lookups.flatMap((r) => (r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [])),
    );
    if (lookups.some((r) => r.status === "rejected")) media.lookupIssues?.push("id lookup failed");
    if (matchedMovies.length) {
      if (isVerboseLogging()) console.log("Plex movie lookup matched item", { ratingKey: matchedMovies[0].ratingKey, ratingKeys: matchedMovies.map((m) => m.ratingKey) });
      return packPlexMatchItems(matchedMovies);
    }
  }

  return searchPlexFallback(config, media, "movie");
}

function plexProviderIdsFromSeries(series = {}, fallback = {}) {
  const ids = { ...fallback };
  for (const guid of series.Guid || []) {
    const value = String(guid?.id || guid || "");
    const match = value.match(/(?:^|\.)(imdb|tmdb|tvdb|themoviedb|thetvdb):\/\/([^/?]+)/i);
    if (!match) continue;
    const provider = match[1].toLowerCase().replace("themoviedb", "tmdb").replace("thetvdb", "tvdb");
    ids[provider] = match[2];
  }
  return ids;
}

function plexSeriesEntryCompatible(entry, media) {
  const requested = media.ids || {};
  return ["imdb", "tmdb", "tvdb"].every((provider) =>
    !requested[provider] || !entry.providerIds[provider]
      || String(requested[provider]).toLowerCase() === String(entry.providerIds[provider]).toLowerCase());
}

function deletePlexSeriesEntry(entry) {
  for (const [alias, value] of plexSeriesIdentityCache) if (value === entry) plexSeriesIdentityCache.delete(alias);
}

export function invalidatePlexSeriesIdentity(config, media) {
  for (const entry of plexSeriesAliases(config, media).map((alias) => plexSeriesIdentityCache.get(alias))) if (entry) deletePlexSeriesEntry(entry);
  // Series, season and episode lookups each keep the show's copies under their own type and first known ID.
  const ids = Object.entries(media?.ids || {}).filter(([, id]) => id).map(([kind, id]) => `:${kind}:${id}`);
  for (const key of plexRatingKeyCache.keys()) if (key.includes(`${plexConnectionScope(config)}:`) && ids.some((id) => key.endsWith(id))) plexRatingKeyCache.delete(key);
  for (const key of [getCacheKey(media, config), `series:${getCacheKey(media, config, { series: true })}`]) plexRatingKeyCache.delete(key);
  media?.restoreLookupCache?.delete?.(restoreLookupKey("plex", config, media));
}

// Keep cached /allLeaves episode user state aligned with live Plex mutations
// and notifications without discarding the series leaf index that sibling
// episode operations share.
export function syncPlexCachedEpisodeState(config = {}, update = {}) {
  if (!update || typeof update !== "object") return 0;
  const scopePrefix = config?.baseUrl ? `${plexConnectionScope(config)}|` : "";
  const type = String(update.type || "").trim().toLowerCase();
  const seriesKeyToInvalidate = ["show", "series", "season"].includes(type)
    ? String(update.parentRatingKey || update.grandparentRatingKey || update.ratingKey || "").trim()
    : "";

  const entries = new Set();
  for (const [alias, entry] of plexSeriesIdentityCache) {
    if (scopePrefix && !alias.startsWith(scopePrefix)) continue;
    if (entry) entries.add(entry);
  }

  if (seriesKeyToInvalidate) {
    for (const entry of entries) {
      const entrySeriesKeys = (entry.seriesList || (entry.series ? [entry.series] : []))
        .map((s) => String(s?.ratingKey || ""));
      if (entrySeriesKeys.includes(seriesKeyToInvalidate)) {
        deletePlexSeriesEntry(entry);
      }
    }
    return 0;
  }

  const rawKeys = Array.isArray(update.ratingKeys)
    ? update.ratingKeys
    : [update.ratingKey ?? update.itemId ?? update.key];
  const targetKeys = new Set(
    rawKeys
      .map((value) => plexRatingKeyFromReference(value))
      .filter(Boolean),
  );
  if (!targetKeys.size) return 0;

  let updated = 0;
  for (const entry of entries) {
    if (!(entry.episodesByCoordinate instanceof Map)) continue;
    for (const episodes of entry.episodesByCoordinate.values()) {
      if (!Array.isArray(episodes)) continue;
      for (const child of episodes) {
        const childKey = plexRatingKeyFromReference(child?.ratingKey ?? child?.key);
        if (!childKey || !targetKeys.has(childKey)) continue;
        if (update.viewCount !== undefined) {
          const parsedCount = Number(update.viewCount || 0);
          child.viewCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;
        }
        if (update.viewOffset !== undefined) {
          const parsedOffset = Number(update.viewOffset || 0);
          child.viewOffset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
        }
        if (update.lastViewedAt !== undefined) {
          child.lastViewedAt = update.lastViewedAt;
        }
        updated += 1;
      }
    }
  }
  return updated;
}

async function resolvePlexSeriesIdentity(config, media) {
  const aliases = plexSeriesAliases(config, media);
  // A provider-id lookup can legitimately fall back to a title search. Keep
  // that fallback in-flight across sibling episodes, while guarding against
  // sharing a pending lookup for two conflicting remakes.
  const inFlightAliases = aliases;
  for (const alias of aliases) {
    const entry = plexSeriesIdentityCache.get(alias);
    if (!entry) continue;
    if (entry.expiresAt <= plexCacheNow()) { deletePlexSeriesEntry(entry); continue; }
    if (plexSeriesEntryCompatible(entry, media)) return entry;
  }
  for (const alias of inFlightAliases) {
    const pending = plexSeriesInFlight.get(alias);
    if (pending && mediaIdentitiesCompatible(pending.media, media)) return pending.promise;
  }
  const promise = (async () => {
    const series = await findPlexSeries(config, media);
    const now = plexCacheNow();
    if (!series?.ratingKey) {
      const empty = { series: null, seriesList: [], providerIds: media.ids || {}, episodesByCoordinate: new Map(), expiresAt: now + 20_000, createdAt: now };
      for (const alias of aliases) plexSeriesIdentityCache.set(alias, empty);
      return empty;
    }
    const seriesList = dedupePlexItemsByRatingKey(series.__compoundItems || [series]);
    // Pass each already-resolved series so this cold lookup performs one
    // series resolution and one allLeaves request per matching library copy.
    const leafLists = await Promise.all(
      seriesList.map((seriesItem) => fetchPlexSeriesEpisodes(config, media, seriesItem)),
    );
    const children = dedupePlexItemsByRatingKey(leafLists.flat());
    const episodesByCoordinate = new Map();
    for (const child of children) {
      const key = `${Number(child.parentIndex)}:${Number(child.index)}`;
      if (!episodesByCoordinate.has(key)) episodesByCoordinate.set(key, []);
      episodesByCoordinate.get(key).push(child);
    }
    // Evict any earlier snapshot for any matched series ratingKey in this connection
    // scope so an older allLeaves entry (for example cached under the show's IMDb
    // ID before an episode-ID fallback search refreshed the show) cannot survive
    // alongside the newer snapshot with stale leaf viewCount values.
    const scopePrefix = `${plexConnectionScope(config)}|`;
    const matchedSeriesKeySet = new Set(seriesList.map((s) => String(s.ratingKey)));
    for (const [existingAlias, existingEntry] of plexSeriesIdentityCache) {
      if (!existingAlias.startsWith(scopePrefix)) continue;
      const existingKeys = (existingEntry?.seriesList || (existingEntry?.series ? [existingEntry.series] : []))
        .map((s) => String(s?.ratingKey || ""));
      if (existingKeys.some((k) => matchedSeriesKeySet.has(k))) {
        deletePlexSeriesEntry(existingEntry);
      }
    }
    const providerIds = seriesList.reduce(
      (acc, seriesItem) => plexProviderIdsFromSeries(seriesItem, acc),
      { ...(media.ids || {}) },
    );
    const entry = { series: seriesList[0], seriesList, providerIds, episodesByCoordinate, expiresAt: now + PLEX_IDENTITY_TTL_MS, createdAt: now };
    const discoveredAliases = [...aliases, ...plexSeriesAliases(config, { ...media, ids: providerIds })];
    for (const alias of new Set(discoveredAliases)) plexSeriesIdentityCache.set(alias, entry);
    const entries = [...new Set(plexSeriesIdentityCache.values())].sort((a, b) => a.createdAt - b.createdAt);
    while (entries.length > PLEX_IDENTITY_MAX_ENTRIES) deletePlexSeriesEntry(entries.shift());
    return entry;
  })();
  const pendingEntry = { media, promise };
  for (const alias of inFlightAliases) plexSeriesInFlight.set(alias, pendingEntry);
  try { return await promise; } finally {
    for (const [alias, pending] of plexSeriesInFlight) if (pending === pendingEntry) plexSeriesInFlight.delete(alias);
  }
}

async function findPlexEpisodeItems(config, media) {
  const parsed = parseShowTitle(media.title);
  const season = media.season ?? parsed.season;
  const episodeNum = media.episode ?? parsed.episode;
  // Personal-rating snapshots keep the leaf title in `title` and the series
  // title in `show_title`. Use the series title when the combined
  // "Show - S01E01" form is not available, otherwise the fallback search can
  // look for an episode title and miss a perfectly valid Plex series.
  const seriesMedia = parsed.season != null || parsed.episode != null || !media.show_title
    ? media
    : { ...media, title: media.show_title };
  const entry = await resolvePlexSeriesIdentity(config, seriesMedia);
  const episodes = compoundEpisodeItemsForMedia(entry.episodesByCoordinate, {
    ...media,
    season,
    episode: episodeNum,
  });
  const episode = episodes[0];

  if (episode?.ratingKey) {
    traceLog("Plex episode matched from series leaves", {
      seriesId: entry.series?.ratingKey,
      itemId: episode.ratingKey,
      itemIds: episodes.map((item) => item.ratingKey).filter(Boolean),
      season,
      episode: episodeNum,
    });
    return episodes;
  }

  return [];
}

async function findPlexItemUncached(config, media) {
  const cacheKey = getCacheKey(media, config);
  const compoundEpisode = compoundEpisodeForMedia(media);
  // A combined source may need more than the one ratingKey cached for its
  // first local part. Resolve the series leaves so a split Plex catalogue can
  // receive both items instead of reusing only the cached first half.
  if (compoundEpisode?.sourceRepresentation !== "combined") {
    const ratingKeys = getRatingKeyCache(cacheKey, media);
    if (ratingKeys?.length) {
      try {
        const items = (await Promise.all(
          ratingKeys.map((ratingKey) => fetchPlexMetadataItem(config, ratingKey, { lane: media?.lane || "sync" }).catch(() => null)),
        )).filter((item) => item?.ratingKey);
        if (items.length === ratingKeys.length) {
          return packPlexMatchItems(items);
        }
      } catch (error) {
        console.warn(`Direct Plex lookup by cached ratingKey ${ratingKeys[0]} failed, falling back to search`, error.message);
      }
      plexRatingKeyCache.delete(cacheKey);
    }
  }

  let item;
  if (media.type === "movie") {
    item = await findPlexMovie(config, media);
  } else if (media.type === "episode") {
    const episodes = await findPlexEpisodeItems(config, media);
    item = packPlexMatchItems(episodes);
  } else if (media.type === "tv" || media.type === "series" || media.type === "show") {
    item = await findPlexSeries(config, media);
  }

  if (item?.ratingKey) {
    const itemKeys = (item.__compoundItems || [item]).map((x) => x.ratingKey).filter(Boolean);
    setRatingKeyCache(cacheKey, itemKeys, partialMatches.has(item));
  }

  return item;
}

export async function findPlexItem(config, media) {
  const [directRatingKey] = media?.__skipDirectIds
    ? []
    : nativeProviderItemIds(media, "plex", { connectionId: config?.connectionId, serverId: config?.serverId });
  if (directRatingKey) return { ratingKey: directRatingKey };

  const cache = media?.restoreLookupCache;
  const resolved = cache && typeof cache.resolve === "function"
    ? await cache.resolve(
      restoreLookupKey("plex", config, media),
      media,
      () => findPlexItemUncached(config, media),
    )
    : await findPlexItemUncached(config, media);
  if (resolved?.ratingKey || media?.__skipDirectIds) return resolved;
  const rawHint = media?.upNextProviderItems?.plex;
  const hintKey = String(Array.isArray(rawHint) ? (rawHint[0]?.id || rawHint[0] || "") : (rawHint || "")).trim();
  return hintKey ? { ratingKey: hintKey } : resolved;
}

async function findPlexItemForMutation(config, media, { includeAllMatches = false } = {}) {
  if (plexLibraryEnforced(config) && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) {
    return null;
  }
  const directKeys = media?.__skipDirectIds ? [] : nativeProviderItemIds(media, "plex", { connectionId: config?.connectionId, serverId: config?.serverId });
  // Aired numbers can be another episode in Plex, so an exact target is never looked up by them.
  const exact = writesExactItems(media);
  const canSearchBeyondDirect = includeAllMatches && !exact && directKeys.length > 0
    && Boolean(media?.title || Object.values(media?.ids || {}).some(Boolean));

  let resolved = exact
    ? packPlexMatchItems(directKeys.map((ratingKey) => ({ ratingKey })))
    : await findPlexItem(config, canSearchBeyondDirect ? { ...media, __skipDirectIds: true } : media);
  if (!resolved?.ratingKey && !exact && media.type === "episode" && !media.__identityRetry) {
    // The cached allLeaves list can predate an item added or reindexed in Plex.
    // Refresh once on an exact episode miss before reporting not_found.
    traceLog("Plex episode lookup missed; refreshing the cached series index", {
      title: media.title,
      season: media.season,
      episode: media.episode,
    });
    invalidatePlexSeriesIdentity(config, media);
    resolved = await findPlexItem(config, { ...media, __identityRetry: true, ...(canSearchBeyondDirect ? { __skipDirectIds: true } : {}) });
  }
  if (canSearchBeyondDirect) {
    const foundItems = resolved?.__compoundItems || (resolved?.ratingKey ? [resolved] : []);
    const merged = dedupePlexItemsByRatingKey([
      ...foundItems,
      ...directKeys.map((ratingKey) => ({ ratingKey })),
    ]);
    resolved = packPlexMatchItems(merged);
  }
  if (!resolved?.ratingKey || !plexLibraryEnforced(config)) return resolved;
  const candidates = resolved.__compoundItems || [resolved];
  const authorized = [];
  const denied = [];
  for (const candidate of candidates) {
    const decision = await resolveItemLibraryMembership("plex", config, candidate, { lane: media?.lane || "sync" });
    if (decision.allowed) authorized.push(candidate);
    else denied.push(decision);
  }
  if (!authorized.length) return { unmonitoredLibraryIds: unmonitoredLibraryIds(denied) };
  return packPlexMatchItems(authorized);
}

function noMatchingPlexItem(media = {}, lookup = null) {
  return {
    platform: "plex",
    status: "not_found",
    detail: unmonitoredLibraryDetail("Plex", media, lookup?.unmonitoredLibraryIds) || (media.type === "episode"
      ? "No matching episode was found after refreshing the series episode list"
      : "No matching item found"),
  };
}

// True only when every item Plex resolved for this media is already watched, so
// a mark-watched request would change nothing. Plex records `/:/scrobble` using
// its own clock, which means a redundant scrobble silently moves the item's
// activity date to today - exactly what a reconcile pass must not keep doing.
//
// The item Plex returned usually already carries `viewCount`. When it does not
// (a cached ratingKey resolved without metadata), one extra lookup is worth
// spending on a projection of state Plembfin already holds - a historical
// import, or a user's explicit mark-watched - but not on a live playback event,
// which is a new state change we intend to write regardless.
async function filterUnwatchedPlexItems(config, items, media) {
  const lane = media?.lane || "sync";
  const intent = resolveWatchSyncIntent(media);
  const compareBeforeWriting = isHistoricalWatchIntent(intent) || intent === "manual";
  const states = await Promise.all(items.map(async (targetItem) => {
    if (targetItem?.viewCount !== undefined && targetItem?.viewCount !== null) {
      return Number(targetItem.viewCount) > 0;
    }
    if (!compareBeforeWriting || !targetItem?.ratingKey) return null;
    const metadata = await fetchPlexMetadataItem(config, targetItem.ratingKey, { lane }).catch(() => null);
    if (!metadata) return null;
    return Number(metadata.viewCount || 0) > 0;
  }));
  return items.filter((_, index) => states[index] !== true);
}

export async function markPlexPlayed(config, media) {
  if (isRestoredOnly(media)) return heldSend("plex");
  try {
    requirePlexConfig(config);
    if (plexLibraryEnforced(config) && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) {
      return { platform: "plex", status: "skipped", detail: "No monitored Plex libraries selected" };
    }
    media = await prepareEpisodeOrderTarget(media,"plex",config,"watched");
    const orderSkip = episodeOrderSkipResult(media,"plex",config);
    if (orderSkip) return orderSkip;

    // Adapter-level enforcement of the provider matrix, deliberately redundant
    // with syncOrchestrator's target filtering: `/:/scrobble` is the only
    // supported watched-state write Plex offers and it always stamps the
    // server's current time, so a historical projection the user has disabled
    // must not be able to reach this client from any entry point.
    if (!plexHistoricalWatchedAllowed(media)) {
      console.log("Plex mark played skipped by historical sync policy", { title: media?.title });
      return { platform: "plex", status: "skipped_by_policy", detail: PLEX_POLICY_SKIP_DETAIL };
    }

    const includeAllMatches = media?.watchProvenance?.event !== "library.availability";
    const item = await findPlexItemForMutation(config, media, { includeAllMatches });
    if (!item?.ratingKey) {
      console.log(`[NOT FOUND] No matching item in Plex library for: "${media.title}"`);
      return noMatchingPlexItem(media, item);
    }

    const items = item.__compoundItems || [item];
    // Native Up Next refresh deliberately performs an unscrobble immediately
    // before this call. A stale Plex metadata response must not collapse the
    // second half of that transition into an idempotent no-op.
    const itemsToWrite = media?.forcePlayedWrite
      ? items
      : await filterUnwatchedPlexItems(config, items, media);
    if (!itemsToWrite.length) {
      console.log("Plex item already watched; no mark-played request sent", { ratingKey: items[0].ratingKey });
      return {
        platform: "plex",
        status: "already_matching",
        detail: PLEX_ALREADY_MATCHING_DETAIL,
        itemId: items[0].ratingKey,
        itemIds: items.map((targetItem) => targetItem.ratingKey),
      };
    }
    const lane = media?.lane || "sync";
    const writes = await onePlexItemPerWatchState(itemsToWrite, (ratingKey) => fetchPlexMetadataItem(config, ratingKey, { lane }));
    let lastHttpStatus = 200;
    await Promise.all(writes.map(async (targetItem) => {
      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/:/scrobble`);
      url.searchParams.set("key", targetItem.ratingKey);
      url.searchParams.set("identifier", "com.plexapp.plugins.library");
      await addConfiguredPlexAccountId(url, config, { lane: media?.lane || "sync" });

      const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
      if (!response.ok) {
        const error = new Error(`Plex scrobble failed with status ${response.status}`);
        error.status = response.status;
        throw error;
      }
      lastHttpStatus = response.status;
      console.log("Plex item marked played", { ratingKey: targetItem.ratingKey });
    }));
    const itemIds = items.map((targetItem) => targetItem.ratingKey);
    syncPlexCachedEpisodeState(config, {
      ratingKeys: itemIds,
      viewCount: 1,
      viewOffset: 0,
      lastViewedAt: Math.floor(Date.now() / 1000),
    });
    return { platform: "plex", status: "fulfilled", itemId: items[0].ratingKey, itemIds, httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && media.type === "episode" && !media.__identityRetry) {
      invalidatePlexSeriesIdentity(config, media);
      return markPlexPlayed(config, { ...media, __identityRetry: true });
    }
    console.error("Plex client failed", error);
    throw error;
  }
}

export async function markPlexUnplayed(config, media) {
  try {
    requirePlexConfig(config);
    if (plexLibraryEnforced(config) && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) {
      return { platform: "plex", status: "skipped", detail: "No monitored Plex libraries selected" };
    }
    media = await prepareEpisodeOrderTarget(media,"plex",config,"unwatched");
    const orderSkip = episodeOrderSkipResult(media,"plex",config);
    if (orderSkip) return orderSkip;

    const item = await findPlexItemForMutation(config, media, { includeAllMatches: true });
    if (!item?.ratingKey) {
      console.log(`[NOT FOUND] No matching item in Plex library for: "${media.title}"`);
      return noMatchingPlexItem(media, item);
    }

    const items = item.__compoundItems || [item];
    let lastHttpStatus = 200;
    await Promise.all(items.map(async (targetItem) => {
      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/:/unscrobble`);
      url.searchParams.set("key", targetItem.ratingKey);
      url.searchParams.set("identifier", "com.plexapp.plugins.library");
      await addConfiguredPlexAccountId(url, config, { lane: media?.lane || "sync" });

      const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
      if (!response.ok) {
        const error = new Error(`Plex unscrobble failed with status ${response.status}`);
        error.status = response.status;
        throw error;
      }
      lastHttpStatus = response.status;
      console.log("Plex item marked unplayed", { ratingKey: targetItem.ratingKey });
    }));
    const itemIds = items.map((targetItem) => targetItem.ratingKey);
    syncPlexCachedEpisodeState(config, {
      ratingKeys: itemIds,
      viewCount: 0,
      viewOffset: 0,
    });
    return { platform: "plex", status: "fulfilled", itemId: items[0].ratingKey, itemIds, httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && media.type === "episode" && !media.__identityRetry) {
      invalidatePlexSeriesIdentity(config, media);
      return markPlexUnplayed(config, { ...media, __identityRetry: true });
    }
    console.error("Plex client failed", error);
    throw error;
  }
}

export async function setPlexProgress(config, media, { protectNewerView = false, orderState = "progress" } = {}) {
  try {
    requirePlexConfig(config);
    if (plexLibraryEnforced(config) && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) {
      return { platform: "plex", status: "skipped", detail: "No monitored Plex libraries selected" };
    }

    // An episode with an order identity is written only at its verified item,
    // never at its aired numbers (see prepareEpisodeOrderTarget).
    if (isOrderProgress(media)) {
      media = await prepareEpisodeOrderTarget(media,"plex",config,orderState);
      const orderSkip = episodeOrderSkipResult(media,"plex",config);
      if (orderSkip) return orderSkip;
    }
    const item = await findPlexItemForMutation(config, media, { includeAllMatches: true });
    if (!item?.ratingKey) {
      console.log(`[NOT FOUND] No matching item in Plex library for: "${media.title}"`);
      return noMatchingPlexItem(media, item);
    }

    const positionMs = Math.max(0, Math.round(Number(media.positionMs ?? media.offsetMs ?? 0)));
    const hasPosition = media.positionMs !== undefined || media.offsetMs !== undefined;
    if (!hasPosition) {
      return { platform: "plex", status: "skipped", detail: "No resume position supplied" };
    }

    const items = item.__compoundItems || [item];
    const itemIds = items.map((targetItem) => targetItem.ratingKey);

    // The unscrobble below un-watches the item. A propagated resume position
    // must not erase a completed view Plex recorded after that position was
    // observed: a stale Emby resume echo did exactly that to a just-finished
    // episode, and the unwatched fallback poll then spread it to every server.
    if (protectNewerView) {
      for (const targetItem of items) {
        const current = await fetchPlexMetadataItem(config, targetItem.ratingKey, { lane: media?.lane || "sync" }).catch(() => null) || targetItem;
        const viewedAtMs = Number(current.lastViewedAt || 0) * 1000;
        if (Number(current.viewCount || 0) > 0 && viewedAtMs > 0 && viewedAtMs >= Number(media.updatedAt || 0)) {
          console.log("Plex resume progress skipped: Plex has a newer completed view", {
            ratingKey: targetItem.ratingKey,
            positionMs,
            lastViewedAt: new Date(viewedAtMs).toISOString(),
          });
          return { platform: "plex", status: "skipped", itemId: targetItem.ratingKey, itemIds, detail: "Plex has a completed view newer than this resume position" };
        }
      }
    }

    let lastHttpStatus = 200;
    await Promise.all(items.map(async (targetItem) => {
      const unscrobbleUrl = new URL(`${trimTrailingSlash(config.baseUrl)}/:/unscrobble`);
      unscrobbleUrl.searchParams.set("key", targetItem.ratingKey);
      unscrobbleUrl.searchParams.set("identifier", "com.plexapp.plugins.library");
      await addConfiguredPlexAccountId(unscrobbleUrl, config, { lane: media?.lane || "sync" });

      const unscrobbleResponse = await fetchPlexWithRefresh(config, unscrobbleUrl, { lane: media?.lane || "sync" });
      if (!unscrobbleResponse.ok) {
        const error = new Error(`Plex progress unscrobble failed with status ${unscrobbleResponse.status}`);
        error.status = unscrobbleResponse.status;
        throw error;
      }
      lastHttpStatus = unscrobbleResponse.status;

      if (positionMs <= 0) {
        console.log("Plex item resume progress cleared", { ratingKey: targetItem.ratingKey, positionMs: 0 });
        return;
      }

      const url = new URL(`${trimTrailingSlash(config.baseUrl)}/:/progress`);
      url.searchParams.set("key", targetItem.ratingKey);
      url.searchParams.set("identifier", "com.plexapp.plugins.library");
      url.searchParams.set("time", String(positionMs));
      url.searchParams.set("state", "stopped");
      await addConfiguredPlexAccountId(url, config, { lane: media?.lane || "sync" });

      const response = await fetchPlexWithRefresh(config, url, { lane: media?.lane || "sync" });
      if (!response.ok) {
        const error = new Error(`Plex progress update failed with status ${response.status}`);
        error.status = response.status;
        throw error;
      }
      lastHttpStatus = response.status;
      console.log("Plex item resume progress updated", { ratingKey: targetItem.ratingKey, positionMs });
    }));

    // On shared Plex connections /:/progress?time=0&state=stopped leaves viewOffset set,
    // whereas /:/unscrobble clears it cleanly without leaving stale resume state.
    if (positionMs <= 0) {
      syncPlexCachedEpisodeState(config, {
        ratingKeys: itemIds,
        viewCount: 0,
        viewOffset: 0,
      });
      return { platform: "plex", status: "fulfilled", itemId: items[0].ratingKey, itemIds, positionMs: 0, httpStatus: lastHttpStatus };
    }

    syncPlexCachedEpisodeState(config, {
      ratingKeys: itemIds,
      viewCount: 0,
      viewOffset: positionMs,
    });
    return { platform: "plex", status: "fulfilled", itemId: items[0].ratingKey, itemIds, positionMs, httpStatus: lastHttpStatus };
  } catch (error) {
    if (error?.status === 404 && media.type === "episode" && !media.__identityRetry) {
      invalidatePlexSeriesIdentity(config, media);
      return setPlexProgress(config, { ...media, __identityRetry: true }, { protectNewerView, orderState });
    }
    console.error("Plex progress client failed", error);
    throw error;
  }
}

export async function clearPlexProgress(config, media = {}, options = {}) {
  return setPlexProgress(config, { ...media, positionMs: 0, offsetMs: 0 }, options);
}

// Mark unplayed directly by ratingKey, skipping the search/match step. Used by the
// authoritative restore clear pass, which already has the native ratingKey from
// fetchPlexWatchedItems and doesn't need to re-resolve the item.
// Plex's scrobble cannot carry a play date: it always stamps the server's current time.
async function setPlexPlayedByRatingKey(config, ratingKey, played, { lane = "sync" } = {}) {
  requirePlexConfig(config);
  if (!ratingKey) return { platform: "plex", status: "not_found" };
  if (plexLibraryEnforced(config)) {
    const decision = await resolveItemLibraryMembership("plex", config, { ratingKey }, { lane });
    if (!decision.allowed) return { platform: "plex", status: "skipped", detail: decision.reason || "Plex item is outside monitored libraries" };
  }
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/:/${played ? "scrobble" : "unscrobble"}`);
  url.searchParams.set("key", String(ratingKey));
  url.searchParams.set("identifier", "com.plexapp.plugins.library");
  await addConfiguredPlexAccountId(url, config, { lane });
  const response = await fetchPlexWithRefresh(config, url, { lane });
  if (!response.ok) throw new Error(`Plex ${played ? "scrobble" : "unscrobble"} failed with status ${response.status} for ratingKey ${ratingKey}`);
  syncPlexCachedEpisodeState(config, { ratingKey, viewCount: played ? 1 : 0, viewOffset: 0 });
  return { platform: "plex", status: "fulfilled", itemId: ratingKey, httpStatus: response.status };
}
export const markPlexUnplayedByRatingKey = (config, ratingKey, options) => setPlexPlayedByRatingKey(config, ratingKey, false, options);
export const markPlexPlayedByRatingKey = (config, ratingKey, options) => setPlexPlayedByRatingKey(config, ratingKey, true, options);

// Plex stores Continue Watching dismissal separately from playstate. Apply the
// native dismissal as well as Plembfin's canonical progress clear so the item
// disappears from both dashboards without pretending that one implies the other.
export async function hidePlexFromContinueWatching(config, ratingKey, { lane = "interactive" } = {}) {
  requirePlexConfig(config);
  if (!ratingKey) return { platform: "plex", status: "not_found" };
  if (plexLibraryEnforced(config)) {
    const decision = await resolveItemLibraryMembership("plex", config, { ratingKey }, { lane });
    if (!decision.allowed) {
      return { platform: "plex", status: "skipped", detail: decision.reason || "Plex item is outside monitored libraries" };
    }
  }
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/actions/removeFromContinueWatching`);
  url.searchParams.set("ratingKey", String(ratingKey));
  await addConfiguredPlexAccountId(url, config, { lane });
  const response = await fetchPlexWithRefresh(config, url, { method: "PUT", lane });
  if (!response.ok) throw new Error(`Plex Continue Watching removal failed with status ${response.status} for ratingKey ${ratingKey}`);
  return { platform: "plex", status: "fulfilled", itemId: String(ratingKey), httpStatus: response.status };
}

// Fetches a single library item by its native ratingKey, including provider GUIDs and
// the requesting token's user data (viewCount / viewOffset). Used by the notification
// listener to resolve a changed ratingKey into a media object and decide whether the
// item transitioned to unwatched. Returns null when the item no longer exists.
export async function fetchPlexMetadataItem(config, ratingKey, { lane = "sync" } = {}) {
  requirePlexConfig(config);
  if (!ratingKey) return null;

  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/library/metadata/${encodeURIComponent(ratingKey)}`);
  url.searchParams.set("includeGuids", "1");
  url.searchParams.set("includeUserState", "1");
  await addConfiguredPlexAccountId(url, config, { lane });

  const response = await fetchPlexWithRefresh(config, url, { lane });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Plex metadata lookup failed with status ${response.status} for ratingKey ${ratingKey}`);
  }
  const body = await response.json();
  return body?.MediaContainer?.Metadata?.[0] || null;
}

function plexRatingKeyFromReference(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const match = raw.match(/\/library\/metadata\/([^/?#]+)/i);
  if (!match) return raw.replace(/^\/+/, "").split(/[/?#]/, 1)[0];
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function plexEpisodeSeriesMetadataCacheKey(config, ratingKey) {
  return `${plexConnectionScope(config)}:${ratingKey}`;
}

function cachedPlexEpisodeSeriesMetadata(cacheKey) {
  const entry = plexEpisodeSeriesMetadataCache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= plexCacheNow()) {
    plexEpisodeSeriesMetadataCache.delete(cacheKey);
    return undefined;
  }
  return entry.series;
}

function cachePlexEpisodeSeriesMetadata(cacheKey, series) {
  const now = plexCacheNow();
  plexEpisodeSeriesMetadataCache.set(cacheKey, {
    series,
    expiresAt: now + (series ? PLEX_EPISODE_SERIES_METADATA_TTL_MS : PLEX_EPISODE_SERIES_METADATA_NEGATIVE_TTL_MS),
  });
  while (plexEpisodeSeriesMetadataCache.size > PLEX_EPISODE_SERIES_METADATA_MAX_ENTRIES) {
    plexEpisodeSeriesMetadataCache.delete(plexEpisodeSeriesMetadataCache.keys().next().value);
  }
}

function mergePlexEpisodeSeriesMetadata(metadata, series) {
  if (!series) return metadata;
  const merged = { ...metadata };
  if (!merged.grandparentTitle && series.title) merged.grandparentTitle = series.title;
  if (!merged.grandparentRatingKey && series.ratingKey) merged.grandparentRatingKey = series.ratingKey;
  if (!merged.grandparentGuid && !merged.grandparentGUID && series.guid) merged.grandparentGuid = series.guid;

  const seriesGuids = Array.isArray(series.Guid)
    ? series.Guid
    : series.Guid
      ? [series.Guid]
      : series.guid
        ? [{ id: series.guid }]
        : [];
  const existingSeriesGuids = merged.GrandparentGuid || merged.GrandparentGUID;
  if ((!Array.isArray(existingSeriesGuids) || existingSeriesGuids.length === 0) && seriesGuids.length) {
    merged.GrandparentGuid = seriesGuids;
  }
  return merged;
}

// Plex episode metadata sometimes contains the native grandparent key but omits
// grandparentGuid/GrandparentGuid from the response. Trakt and the other media
// servers need the series identity, not the episode's own provider ids. Resolve
// that parent by Plex's native key before normalizing the notification, then cache
// it so a bulk show change does not fetch the same series once per episode.
export async function hydratePlexEpisodeMetadata(config, metadata, { lane = "sync" } = {}) {
  if (String(metadata?.type || "").toLowerCase() !== "episode") return metadata;

  const parentReference = metadata.grandparentRatingKey
    || metadata.grandparentKey
    || metadata.grandparentId;
  const parentRatingKey = plexRatingKeyFromReference(parentReference);
  if (!parentRatingKey || parentRatingKey === String(metadata.ratingKey || "")) return metadata;

  const cacheKey = plexEpisodeSeriesMetadataCacheKey(config, parentRatingKey);
  const cached = cachedPlexEpisodeSeriesMetadata(cacheKey);
  if (cached !== undefined) return mergePlexEpisodeSeriesMetadata(metadata, cached);

  let pending = plexEpisodeSeriesMetadataInFlight.get(cacheKey);
  if (!pending) {
    pending = fetchPlexMetadataItem(config, parentRatingKey, { lane })
      .then((series) => {
        const type = String(series?.type || "").toLowerCase();
        const normalizedSeries = !series || !type || type === "show" || type === "series" ? series : null;
        cachePlexEpisodeSeriesMetadata(cacheKey, normalizedSeries);
        return normalizedSeries;
      });
    plexEpisodeSeriesMetadataInFlight.set(cacheKey, pending);
  }

  try {
    return mergePlexEpisodeSeriesMetadata(metadata, await pending);
  } finally {
    if (plexEpisodeSeriesMetadataInFlight.get(cacheKey) === pending) {
      plexEpisodeSeriesMetadataInFlight.delete(cacheKey);
    }
  }
}

// Adaptive history rows contain the current user watch state but can omit the
// provider Guid collection. Keep those state fields authoritative while
// retaining the richer identity returned by /library/metadata/{ratingKey}.
export function mergePlexMetadataItem(authoritative = null, stateOverride = null) {
  if (!authoritative) return stateOverride || null;
  if (!stateOverride) return authoritative;
  const merged = { ...authoritative, ...stateOverride };
  if (Array.isArray(authoritative.Guid) && authoritative.Guid.length) merged.Guid = authoritative.Guid;
  if (authoritative.guid) merged.guid = authoritative.guid;
  return merged;
}

// Expands a show/season notification into the episodes whose user state Plex changed.
// Plex emits container timeline entries for bulk "mark watched/unwatched" actions, so
// listening only for episode entries leaves those actions invisible until fallback polling.
export async function fetchPlexContainerEpisodes(config, ratingKey, containerType = "show", { lane = "sync" } = {}) {
  requirePlexConfig(config);
  if (!ratingKey) return [];

  const suffix = containerType === "season" ? "children" : "allLeaves";
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/library/metadata/${encodeURIComponent(ratingKey)}/${suffix}`);
  url.searchParams.set("includeGuids", "1");
  await addConfiguredPlexAccountId(url, config, { lane });

  const response = await fetchPlexWithRefresh(config, url, { lane });
  if (response.status === 404) return [];
  if (!response.ok) {
    throw new Error(`Plex ${containerType} episode lookup failed with status ${response.status} for ratingKey ${ratingKey}`);
  }
  const body = await response.json();
  return (body?.MediaContainer?.Metadata || []).filter((item) => item?.type === "episode");
}

async function fetchPlexLibraryDirectories(config, ratingScan = false) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const sectionsUrl = new URL(`${baseUrl}/library/sections`);
  const sectionsRes = await fetchPlexWithRefresh(config, sectionsUrl);
  if (!sectionsRes.ok) {
    throw new Error(`Plex failed to fetch library sections: ${sectionsRes.status}`);
  }
  const sectionsData = await sectionsRes.json();
  return ratingScan ? ratingSnapshotArray(sectionsData?.MediaContainer?.Directory, "Plex libraries", { empty: sectionsData?.MediaContainer?.size === 0 }) : sectionsData?.MediaContainer?.Directory || [];
}

// Movie/show library sections with their stable section keys, for sync scope
// selection. The section key is Plex's stable library identity.
export async function listPlexLibraries(config) {
  requirePlexConfig(config);
  const directories = await fetchPlexLibraryDirectories(config);
  return directories
    .filter((dir) => dir.type === "movie" || dir.type === "show")
    .map((dir) => ({ id: String(dir.key), name: String(dir.title || dir.key), type: dir.type === "movie" ? "movie" : "show" }));
}

function selectPlexSections(directories, libraryIds) {
  if (Array.isArray(libraryIds) && libraryIds.length === 0) return [];
  const wanted = Array.isArray(libraryIds) ? new Set(libraryIds.map(String)) : null;
  return directories.filter((dir) => {
    if (dir.type !== "movie" && dir.type !== "show") return false;
    return !wanted || wanted.has(String(dir.key));
  });
}

// Full, paginated library inventory used by the scheduled availability
// reconciliation. Unlike fetchPlexWatchedItems this intentionally includes
// unplayed items, because a newly added quality/library variant is normally
// unplayed on Plex even when Plembfin already knows the episode was watched.
export async function fetchPlexLibraryItems(config, { libraryIds, isCancelled = async () => false, strict = false, onPage = null, resumePage = null } = {}) {
  requirePlexConfig(config);
  const scopedIds = effectivePlexLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const accountId = await resolveRequiredPlexAccountId(config);
  const directories = await fetchPlexLibraryDirectories(config);
  const libraryItems = [];
  const pageSize = 200;

  const selectedDirectories = selectPlexSections(directories, scopedIds);
  if (strict && Array.isArray(scopedIds) && scopedIds.some((id) => !selectedDirectories.some((dir) => String(dir.key) === String(id)))) throw new Error("Plex selected library is unavailable.");
  for (const dir of selectedDirectories) {
    let start = 0;
    let totalSize = 0;
    const seen = new Set();
    let expectedTotal = null;
    while (start <= 10_000_000) {
      if (await isCancelled()) throw new Error("Plex library scan cancelled.");
      const allUrl = new URL(`${baseUrl}/library/sections/${dir.key}/all`);
      allUrl.searchParams.set("type", dir.type === "movie" ? "1" : "4");
      allUrl.searchParams.set("unwatched", "1");
      allUrl.searchParams.set("includeGuids", "1");
      allUrl.searchParams.set("includeMedia", "1");
      allUrl.searchParams.set("includeUserState", "1");
      allUrl.searchParams.set("X-Plex-Container-Start", String(start));
      allUrl.searchParams.set("X-Plex-Container-Size", String(pageSize));
      if (accountId != null) allUrl.searchParams.set("accountID", String(accountId));

      // A page persisted by an interrupted scan replays through the same checks as a live one.
      const replayed = typeof resumePage === "function" ? await resumePage({ libraryId: String(dir.key), cursorIn: start }) : null;
      let body = replayed;
      if (!replayed) {
        const response = await fetchPlexWithRefresh(config, allUrl, { lane: "sync" });
        if (!response.ok) {
          throw new Error(`Plex library inventory failed with status ${response.status} for section ${dir.key}`);
        }
        body = await response.json();
      }
      const container = body?.MediaContainer || {};
      if (strict) {
        const total = container.totalSize;
        if (!Number.isSafeInteger(total) || total < 0 || (expectedTotal !== null && expectedTotal !== total)
          || (!Array.isArray(container.Metadata) && !(total === 0 && container.Metadata == null))) throw new Error("Plex library inventory completeness could not be verified.");
        expectedTotal = total;
      }
      const page = Array.isArray(container.Metadata) ? container.Metadata : [];
      if (typeof onPage === "function") await onPage({ libraryId: String(dir.key), cursorIn: start, cursorOut: start + page.length, count: page.length, total: Number.isSafeInteger(container.totalSize) ? container.totalSize : null, raw: body, replayed: Boolean(replayed) });
      let newItems = 0;
      for (const item of page) {
        const id = String(item?.ratingKey || item?.key || "").trim();
        if (strict && (!id || seen.has(id))) throw new Error("Plex library inventory contained missing or duplicate item IDs.");
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        // Keep the evidence that this item came from the explicit
        // `unwatched=1` inventory. A few Plex versions omit viewCount when a
        // filtered library feed is requested, even with includeUserState=1.
        libraryItems.push({ ...item, __plembfinUnwatchedFeed: true });
        newItems += 1;
      }

      totalSize = Number(container.totalSize || 0);
      if (strict && ((!page.length && start < totalSize) || start + page.length > totalSize)) throw new Error("Plex library inventory paging did not advance.");
      if (!page.length || !newItems || (totalSize > 0 && start + page.length >= totalSize) || (totalSize <= 0 && page.length < pageSize)) break;
      start += page.length;
    }
    if (strict && seen.size !== expectedTotal) throw new Error("Plex library inventory was incomplete.");
  }

  return libraryItems;
}

export async function fetchPlexWatchedItems(config, { libraryIds, isCancelled = async () => false, strict = false, onPage = null, resumePage = null } = {}) {
  requirePlexConfig(config);
  const scopedIds = effectivePlexLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const accountId = await resolveRequiredPlexAccountId(config);
  const directories = await fetchPlexLibraryDirectories(config);

  const watchedItems = [];
  const pageSize = 200;

  const selectedDirectories = selectPlexSections(directories, scopedIds);
  if (strict && Array.isArray(scopedIds) && scopedIds.some((id) => !selectedDirectories.some((dir) => String(dir.key) === String(id)))) throw new Error("Plex selected library is unavailable.");
  for (const dir of selectedDirectories) {
    const sectionId = dir.key;
    const type = dir.type;

    const allUrl = new URL(`${baseUrl}/library/sections/${sectionId}/all`);
    allUrl.searchParams.set("unwatched", "0");
    // Plex leaves the external ids out of a section listing unless asked. Without them every watch is stored by title only.
    allUrl.searchParams.set("includeGuids", "1");
    if (accountId != null) {
      allUrl.searchParams.set("accountID", String(accountId));
    }

    if (type === "movie") {
      allUrl.searchParams.set("type", "1");
    } else {
      allUrl.searchParams.set("type", "4");
    }

    let start = 0;
    const seen = new Set();
    let expectedTotal = null;
    while (true) {
      if (start > 10_000_000) throw new Error(`Plex watched scan exceeded paging limit for section ${sectionId}`);
      if (await isCancelled()) throw new Error("Plex watched scan cancelled.");
      allUrl.searchParams.set("X-Plex-Container-Start", String(start));
      allUrl.searchParams.set("X-Plex-Container-Size", String(pageSize));
      const replayed = typeof resumePage === "function" ? await resumePage({ libraryId: String(dir.key), cursorIn: start }) : null;
      let allData = replayed;
      if (!replayed) {
        const allRes = await fetchPlexWithRefresh(config, allUrl);
        if (!allRes.ok) {
          throw new Error(`Plex watched scan failed with status ${allRes.status} for section ${sectionId}`);
        }
        allData = await allRes.json();
      }
      const container = allData?.MediaContainer;
      if (!container || typeof container !== "object" || Array.isArray(container)
          || (!Array.isArray(container.Metadata) && container.size !== 0)) {
        throw new Error(`Plex watched scan returned incomplete metadata for section ${sectionId}`);
      }
      const totalSize = Number(container.totalSize || 0);
      if (strict) {
        const total = container.totalSize;
        if (!Number.isSafeInteger(total) || total < 0 || (expectedTotal !== null && expectedTotal !== total)) throw new Error("Plex watched inventory completeness could not be verified.");
        expectedTotal = total;
      }
      if ((container.Metadata != null && !Array.isArray(container.Metadata)) || (!container.Metadata && totalSize > start)) {
        throw new Error(`Plex watched scan returned incomplete metadata for section ${sectionId}`);
      }
      const page = Array.isArray(container.Metadata) ? container.Metadata : [];
      if (typeof onPage === "function") await onPage({ libraryId: String(dir.key), cursorIn: start, cursorOut: start + page.length, count: page.length, total: Number.isSafeInteger(container.totalSize) ? container.totalSize : null, raw: allData, replayed: Boolean(replayed) });
      let newItems = 0;
      for (const item of page) {
        const id = String(item?.ratingKey || item?.key || "").trim();
        if (strict && (!id || seen.has(id) || !Number.isFinite(Number(item.viewCount)) || Number(item.viewCount) <= 0)) throw new Error("Plex watched inventory contained invalid item state.");
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        newItems += 1;
        if (Number(item.viewCount || 0) > 0) {
          watchedItems.push(item.librarySectionID != null ? item : { ...item, librarySectionID: String(container.librarySectionID ?? sectionId) });
        }
      }
      if ((!page.length && totalSize > start) || (page.length && !newItems)) {
        throw new Error(`Plex watched scan paging did not advance for section ${sectionId}`);
      }
      if (strict && start + page.length > totalSize) throw new Error("Plex watched inventory exceeded its stated size.");
      if (!page.length || (totalSize > 0 && start + page.length >= totalSize)) break;
      start += page.length;
    }
    if (strict && seen.size !== expectedTotal) throw new Error("Plex watched inventory was incomplete.");
  }

  return watchedItems;
}

// Cheap watched-item count (no metadata payload): asks each section for a
// zero-size container and reads totalSize. Used for plan staleness checks.
export async function countPlexWatchedItems(config, { libraryIds } = {}) {
  requirePlexConfig(config);
  const scopedIds = effectivePlexLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return 0;
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const accountId = await resolveRequiredPlexAccountId(config);
  const directories = await fetchPlexLibraryDirectories(config);

  let total = 0;
  for (const dir of selectPlexSections(directories, scopedIds)) {
    const allUrl = new URL(`${baseUrl}/library/sections/${dir.key}/all`);
    allUrl.searchParams.set("unwatched", "0");
    allUrl.searchParams.set("type", dir.type === "movie" ? "1" : "4");
    if (accountId != null) allUrl.searchParams.set("accountID", String(accountId));
    allUrl.searchParams.set("X-Plex-Container-Start", "0");
    allUrl.searchParams.set("X-Plex-Container-Size", "0");

    const allRes = await fetchPlexWithRefresh(config, allUrl);
    if (!allRes.ok) throw new Error(`Plex watched count failed with status ${allRes.status} for section ${dir.key}`);
    const allData = await allRes.json();
    const container = allData?.MediaContainer || {};
    total += Number(container.totalSize ?? container.size ?? 0);
  }
  return total;
}

export async function fetchPlexResumableItems(config, { limit = 0, libraryIds } = {}) {
  requirePlexConfig(config);
  const scopedIds = effectivePlexLibraryIds(config, libraryIds);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const accountId = await resolveRequiredPlexAccountId(config);

  const sectionsUrl = new URL(`${baseUrl}/library/sections`);
  const sectionsRes = await fetchPlexWithRefresh(config, sectionsUrl);
  if (!sectionsRes.ok) {
    throw new Error(`Plex failed to fetch library sections: ${sectionsRes.status}`);
  }

  const sectionsData = await sectionsRes.json();
  const directories = selectPlexSections(sectionsData?.MediaContainer?.Directory || [], scopedIds);
  const resumableItems = [];
  const maxItems = Math.max(0, Math.round(Number(limit) || 0));

  for (const dir of directories) {
    const sectionId = dir.key;
    const type = dir.type;
    if (type !== "movie" && type !== "show") continue;

    // A section that cannot be read fails the whole feed. A partial feed would be
    // stored as complete, which reads as "these items are no longer resumable".
    const sectionItems = await fetchPlexSectionResumeItems(config, { sectionId, type, accountId });
    for (const item of sectionItems) {
      if (Number(item.viewOffset || 0) <= 0) continue;
      resumableItems.push(item.librarySectionID != null ? item : { ...item, librarySectionID: String(sectionId) });
      if (maxItems && resumableItems.length >= maxItems) return resumableItems;
    }
  }

  return resumableItems;
}

const PLEX_SECTION_PAGE_SIZE = 200;

// Every item in one section, paged. Throws on a failed page, an unrecognised body,
// or a page that ends before the reported total.
async function fetchPlexSectionResumeItems(config, { sectionId, type, accountId }) {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const items = [];
  let total = null;
  for (;;) {
    const allUrl = new URL(`${baseUrl}/library/sections/${sectionId}/all`);
    if (accountId != null) allUrl.searchParams.set("accountID", String(accountId));
    allUrl.searchParams.set("sort", "lastViewedAt:desc");
    allUrl.searchParams.set("type", type === "movie" ? "1" : "4");
    allUrl.searchParams.set("includeGuids", "1");
    allUrl.searchParams.set("X-Plex-Container-Start", String(items.length));
    allUrl.searchParams.set("X-Plex-Container-Size", String(PLEX_SECTION_PAGE_SIZE));

    const allRes = await fetchPlexWithRefresh(config, allUrl);
    if (!allRes.ok) throw new Error(`Plex resumable scan failed with status ${allRes.status} for section ${sectionId}`);
    const container = (await allRes.json())?.MediaContainer;
    if (!container || typeof container !== "object") throw new Error(`Plex resumable scan returned an unrecognised body for section ${sectionId}`);
    const page = Array.isArray(container.Metadata) ? container.Metadata : [];
    if (total == null) total = Number(container.totalSize ?? 0);
    items.push(...page);
    if ((total > 0 && items.length >= total) || (total === 0 && page.length < PLEX_SECTION_PAGE_SIZE)) return items;
    if (!page.length) throw new Error(`Plex resumable scan ended at ${items.length} of ${total} items for section ${sectionId}`);
  }
}

function plexContinueWatchingItems(body) {
  const hubs = body?.MediaContainer?.Hub || body?.Hub || [];
  const normalizedHubs = Array.isArray(hubs) ? hubs : [hubs];
  // Continue Watching is already a provider-curated membership feed. Plex's
  // hub response does not consistently include viewOffset (the connected
  // Plex app's response omits it entirely), so filtering on that field would
  // discard every valid item from the native rail.
  return normalizedHubs.flatMap((hub) => Array.isArray(hub?.Metadata) ? hub.Metadata : [])
    .filter((item) => ["movie", "episode"].includes(String(item.type || "").toLowerCase()))
    .filter((item) => String(item.ratingKey || item.key || "").trim());
}

// Plex exposes Continue Watching as an account-scoped hub. Some older servers
// do not expose that hub, so the section scan remains the fallback.
export async function fetchPlexContinueWatchingItems(config, { limit = 0, onNativeSnapshot, strictNative = false } = {}) {
  requirePlexConfig(config);
  const enforced = plexLibraryEnforced(config);
  if (enforced && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) return [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const accountId = await resolveRequiredPlexAccountId(config);
  const requestedLimit = Number(limit) > 0 ? Math.max(1, Math.round(Number(limit))) : 0;

  // The observer is used by removal detection, so it must prove one complete
  // native rail. Plex's `count` parameter caps items inside that rail; the
  // X-Plex-Container-* headers instead page the outer list of hubs and cannot
  // establish that the inner Continue Watching rail is complete.
  if (typeof onNativeSnapshot === "function" || strictNative) {
    const count = Math.min(requestedLimit || 100, 100);
    let snapshotItems = [];
    let snapshotComplete = false;
    let body = null;
    let hasNativeHubResponse = false;
    let foundNativeHub = false;
    let explicitIncomplete = false;
    const notifySnapshot = async () => {
      if (typeof onNativeSnapshot !== "function") return;
      try {
        await onNativeSnapshot({ items: snapshotItems, complete: snapshotComplete });
      } catch (error) {
        // Snapshot persistence is best-effort and must not interrupt the feed.
        console.warn(`Plex Continue Watching snapshot could not be recorded: ${error?.message || error}`);
      }
    };

    try {
      const url = new URL(`${baseUrl}/hubs/continueWatching`);
      url.searchParams.set("includeGuids", "1");
      url.searchParams.set("includeUserState", "1");
      url.searchParams.set("includeMeta", "1");
      url.searchParams.set("sort", "lastViewedAt:desc");
      url.searchParams.set("count", String(count));
      if (accountId != null) url.searchParams.set("accountID", String(accountId));

      const response = await fetchPlexWithRefresh(config, url);
      if (!response.ok) throw new Error(`Plex Continue Watching fetch failed with status ${response.status}`);
      body = await response.json();
      const container = body?.MediaContainer;
      const hubs = container?.Hub;
      hasNativeHubResponse = Array.isArray(hubs) || Boolean(hubs && typeof hubs === "object")
        || Array.isArray(body?.Hub) || Boolean(body?.Hub && typeof body.Hub === "object");
      const rail = Array.isArray(hubs) && hubs.length === 1 ? hubs[0] : null;
      foundNativeHub = Boolean(rail && Array.isArray(rail.Metadata));

      if (foundNativeHub) {
        snapshotItems = rail.Metadata;
        const ids = new Set();
        let rowsValid = true;
        for (const item of snapshotItems) {
          const rawId = item && (item.ratingKey ?? item.key);
          const id = typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId))
            ? String(rawId).trim()
            : "";
          if (!id || ids.has(id)) rowsValid = false;
          ids.add(id);
        }

        const outerSizeValid = container.size === undefined
          || (Number.isSafeInteger(container.size) && container.size === hubs.length);
        explicitIncomplete = rail.more === true
          || (Number.isSafeInteger(rail.size) && rail.size !== snapshotItems.length)
          || snapshotItems.length >= count
          || !outerSizeValid
          || !rowsValid;
        snapshotComplete = requestedLimit === 0
          && outerSizeValid
          && Number.isSafeInteger(rail.size)
          && rail.size === snapshotItems.length
          && rail.more === false
          && snapshotItems.length < count
          && rowsValid;

        if (enforced && snapshotItems.length) {
          const scoped = await filterAuthorizedTargetItems("plex", config, snapshotItems, { lane: "sync" });
          snapshotItems = scoped.allowed;
          const unresolved = scoped.blocked.some(({ decision }) =>
            ["ambiguous", "unresolved", "error", "permissions_denied", "server_mismatch"].includes(decision?.status));
          if (unresolved) {
            snapshotComplete = false;
            explicitIncomplete = true;
          }
        }
      }
    } catch (error) {
      await notifySnapshot();
      if (strictNative) throw error;
      console.warn(`Plex Continue Watching feed unavailable; using section fallback: ${error.message}`);
    }

    await notifySnapshot();
    if (strictNative) {
      if (!foundNativeHub) throw new Error("Plex Continue Watching hub was missing in native readback");
      if (explicitIncomplete) {
        const err = new Error("Plex Continue Watching readback was incomplete");
        err.incomplete = true;
        throw err;
      }
      const items = plexContinueWatchingItems({ MediaContainer: { Hub: [{ Metadata: snapshotItems }] } });
      return requestedLimit ? items.slice(0, requestedLimit) : items;
    }
    if (hasNativeHubResponse && snapshotComplete) {
      const items = plexContinueWatchingItems({ MediaContainer: { Hub: [{ Metadata: snapshotItems }] } });
      return requestedLimit ? items.slice(0, requestedLimit) : items;
    }
    // Preserve the established progress feed/pagination for capped or legacy
    // responses. The second read has no observer, so its fallback data cannot
    // be mistaken for a native snapshot.
    return fetchPlexContinueWatchingItems(config, { limit });
  }

  // Ordinary feed callers retain their existing array behavior and the legacy
  // outer-container paging path used by servers/mocks with explicit totals.
  try {
    const pageSize = requestedLimit ? Math.min(requestedLimit, 100) : 100;
    const collected = [];
    const seen = new Set();
    let foundHub = false;
    for (let start = 0; start <= 10_000_000; start += pageSize) {
      const url = new URL(`${baseUrl}/hubs/continueWatching`);
      url.searchParams.set("includeGuids", "1");
      url.searchParams.set("includeUserState", "1");
      url.searchParams.set("includeMeta", "1");
      url.searchParams.set("sort", "lastViewedAt:desc");
      url.searchParams.set("X-Plex-Container-Start", String(start));
      url.searchParams.set("X-Plex-Container-Size", String(pageSize));
      if (accountId != null) url.searchParams.set("accountID", String(accountId));

      const response = await fetchPlexWithRefresh(config, url);
      // A later page that fails must not return the earlier pages as a complete feed.
      if (!response.ok) {
        if (foundHub) throw new Error(`Plex Continue Watching page failed with status ${response.status}`);
        break;
      }
      const body = await response.json();
      const hub = body?.MediaContainer?.Hub ?? body?.Hub;
      if (!(Array.isArray(hub) || (hub && typeof hub === "object"))) {
        if (foundHub) throw new Error("Plex Continue Watching page had no hub after earlier pages");
        break;
      }
      foundHub = true;
      const page = plexContinueWatchingItems(body);
      let newItems = 0;
      for (const item of page) {
        const id = String(item?.ratingKey || item?.key || "").trim();
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        collected.push(item);
        newItems++;
        if (!enforced && requestedLimit && collected.length >= requestedLimit) {
          return collected.slice(0, requestedLimit);
        }
      }
      const total = Number(body?.MediaContainer?.totalSize || 0);
      const feedPageLength = page.length;
      if (!feedPageLength || (page.length && !newItems) || (total > 0 && start + feedPageLength >= total) || (total <= 0 && feedPageLength < pageSize)) break;
    }
    if (foundHub) {
      const authorized = enforced
        ? (await filterAuthorizedTargetItems("plex", config, collected, { lane: "sync" })).allowed
        : collected;
      return requestedLimit ? authorized.slice(0, requestedLimit) : authorized;
    }
  } catch (error) {
    console.warn(`Plex Continue Watching feed unavailable; using section fallback: ${error.message}`);
  }
  return fetchPlexResumableItems(config, { limit });
}

// ---------------------------------------------------------------------------
// Personal ratings
// ---------------------------------------------------------------------------

function plexRatingProviderIds(item = {}, parent = null) {
  const values = [];
  const add = (value) => {
    if (Array.isArray(value)) values.push(...value);
    else if (value) values.push(value);
  };
  add(item.Guid);
  add(item.guid);
  add(parent?.Guid);
  add(parent?.guid);
  const ids = {};
  for (const raw of values) {
    const value = String(raw?.id || raw || "");
    const match = value.match(/(?:^|\.)(imdb|tmdb|tvdb|themoviedb|thetvdb):\/\/([^/?]+)/i);
    if (!match) continue;
    const provider = match[1].toLowerCase().replace("themoviedb", "tmdb").replace("thetvdb", "tvdb");
    ids[provider] = match[2];
  }
  return ids;
}

function plexRatingParentProviderIds(item = {}) {
  const values = [];
  const add = (value) => {
    if (Array.isArray(value)) values.push(...value);
    else if (value) values.push(value);
  };
  add(item.GrandparentGuid);
  add(item.GrandparentGUID);
  add(item.grandparentGuid);
  add(item.grandparentGUID);
  const ids = {};
  for (const raw of values) {
    const value = String(raw?.id || raw || "");
    const match = value.match(/(?:^|\.)(imdb|tmdb|tvdb|themoviedb|thetvdb):\/\/([^/?]+)/i);
    if (!match) continue;
    const provider = match[1].toLowerCase().replace("themoviedb", "tmdb").replace("thetvdb", "tvdb");
    ids[provider] = match[2];
  }
  return ids;
}

async function fetchPlexRatingSectionItems(config, directory, type, accountId) {
  const items = [];
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const pageSize = 500;
  for (let start = 0; start <= 10_000_000; start += pageSize) {
    const url = new URL(`${baseUrl}/library/sections/${directory.key}/all`);
    url.searchParams.set("type", String(type));
    url.searchParams.set("includeGuids", "1");
    url.searchParams.set("includeUserState", "1");
    url.searchParams.set("X-Plex-Container-Start", String(start));
    url.searchParams.set("X-Plex-Container-Size", String(pageSize));
    if (accountId != null) url.searchParams.set("accountID", String(accountId));
    const response = await fetchPlexWithRefresh(config, url, { lane: "sync" });
    if (!response.ok) {
      const error = new Error(`Plex rating scan failed with status ${response.status} for section ${directory.key}`);
      error.status = response.status;
      throw error;
    }
    const body = await response.json();
    const page = plexRatingSnapshotPage(body?.MediaContainer, start, pageSize);
    items.push(...page);
    const total = Number(body?.MediaContainer?.totalSize || 0);
    if (!page.length || page.length < pageSize || (total > 0 && start + page.length >= total)) return items;
  }
  throw new Error("Plex rating snapshot exceeded the pagination safety limit");
}

function plexRatingMedia(item, mediaType, parent = null) {
  const ids = plexRatingProviderIds(item, parent);
  const isEpisode = mediaType === "episode";
  const parentIds = isEpisode ? { ...plexRatingParentProviderIds(item), ...plexRatingProviderIds(parent || {}) } : {};
  return {
    media_type: isEpisode ? "episode" : mediaType === "show" ? "tv" : "movie",
    title: String(item.title || item.grandparentTitle || item.parentTitle || "Untitled"),
    tmdb_id: isEpisode ? parentIds.tmdb || "" : ids.tmdb || "",
    tvdb_id: isEpisode ? parentIds.tvdb || "" : ids.tvdb || "",
    imdb_id: isEpisode ? parentIds.imdb || "" : ids.imdb || "",
    show_title: isEpisode ? String(item.grandparentTitle || item.parentTitle || "") : "",
    show_tmdb_id: isEpisode ? parentIds.tmdb || "" : "",
    show_tvdb_id: isEpisode ? parentIds.tvdb || "" : "",
    show_imdb_id: isEpisode ? parentIds.imdb || "" : "",
    episode_tmdb_id: isEpisode ? ids.tmdb || "" : "",
    episode_tvdb_id: isEpisode ? ids.tvdb || "" : "",
    episode_imdb_id: isEpisode ? ids.imdb || "" : "",
    season: isEpisode ? Number(item.parentIndex) : null,
    episode: isEpisode ? Number(item.index) : null,
    year: Number(item.year || 0) || null,
    poster_url: "",
  };
}

export async function fetchPlexPersonalRatingSnapshot(config) {
  requirePlexConfig(config);
  const scopedIds = effectivePlexLibraryIds(config, null);
  if (Array.isArray(scopedIds) && scopedIds.length === 0) return [];
  const accountId = await resolveRequiredPlexAccountId(config);
  const directories = await fetchPlexLibraryDirectories(config, true);
  const records = [];
  for (const directory of selectPlexSections(directories, scopedIds)) {
    const types = directory.type === "movie" ? [{ type: 1, mediaType: "movie" }] : [
      { type: 2, mediaType: "show" },
      { type: 4, mediaType: "episode" },
    ];
    const showsByRatingKey = new Map();
    for (const entry of types) {
      const items = await fetchPlexRatingSectionItems(config, directory, entry.type, accountId);
      for (const item of items) {
        if (entry.mediaType === "show" && item.ratingKey) {
          showsByRatingKey.set(String(item.ratingKey), item);
        }
        const rating = Number(item.userRating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 10) continue;
        const parent = entry.mediaType === "episode"
          ? showsByRatingKey.get(String(item.grandparentRatingKey || "")) || null
          : null;
        records.push({
          media: plexRatingMedia(item, entry.mediaType, parent),
          providerItemId: String(item.ratingKey || ""),
          providerIds: { plex: String(item.ratingKey || ""), ...plexRatingProviderIds(item) },
          rating,
          ratedAt: null,
        });
      }
    }
  }
  return records;
}

async function writePlexPersonalRating(config, media, rating, { lane = "sync" } = {}) {
  requirePlexConfig(config);
  if (plexLibraryEnforced(config) && !getProviderLibrarySelection(config, "plex").hasSelectedLibraries) {
    return { platform: "plex", status: "skipped", detail: "No monitored Plex libraries selected" };
  }
  const lookup = {
    ...media,
    lane,
    type: media.media_type || media.mediaType || media.type,
    ids: {
      tmdb: media.show_tmdb_id || media.tmdb_id,
      tvdb: media.show_tvdb_id || media.tvdb_id,
      imdb: media.show_imdb_id || media.imdb_id,
    },
  };
  const item = await findPlexItemForMutation(config, lookup);
  if (!item?.ratingKey) return { platform: "plex", status: "not_found" };
  const url = new URL(`${trimTrailingSlash(config.baseUrl)}/:/rate`);
  url.searchParams.set("key", String(item.ratingKey));
  url.searchParams.set("rating", String(rating));
  url.searchParams.set("identifier", "com.plexapp.plugins.library");
  await addConfiguredPlexAccountId(url, config, { lane });
  const response = await fetchPlexWithRefresh(config, url, { method: "PUT", lane });
  if (response.status === 404) return { platform: "plex", status: "not_found", itemId: item.ratingKey };
  if (!response.ok) {
    const error = new Error(`Plex personal rating update failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return { platform: "plex", status: "fulfilled", itemId: item.ratingKey, httpStatus: response.status };
}

export function setPlexPersonalRating(config, media, rating, options = {}) {
  return writePlexPersonalRating(config, media, Math.max(1, Math.min(10, Math.round(Number(rating)))), options);
}

export function clearPlexPersonalRating(config, media, options = {}) {
  // Plex clears a user rating through the same endpoint with rating=0.
  return writePlexPersonalRating(config, media, 0, options);
}
