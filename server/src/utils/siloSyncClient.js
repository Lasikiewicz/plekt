// Ongoing sync HTTP client for Silo /api/v2: admin playback history,
// catalog/season/episode readback, profile progress, realtime WS tickets,
// webhook-sync provisioning, and timestamped webhook delivery.
import { assertSafeOutboundUrl, boundedFetchTimeoutMs, fetchWithTimeout, normalizeHttpUrl } from "./outbound.js";
import { noteOutboundRetry } from "./outboundGovernor.js";
import { retryAfterMs } from "./retryAfter.js";
import { fetchSiloCatalogItems, fetchSiloUserLibraries, mapSiloLibraryType, normalizeSiloBaseUrl } from "./siloClient.js";
import { runWithConcurrency } from "./concurrency.js";
import { nativeProviderItemIds } from "./providerItemIds.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 15_000;
const TICKS_PER_SECOND = 10_000_000;
const SILO_SYNC_RATE_LIMIT_MAX_RETRIES = 4;
const sleepSyncMs = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.trunc(Number(ms) || 1))));

const cleanString = (value = "") => String(value ?? "").trim();

function requireKey(value, label = "Silo API key") {
  const key = cleanString(value);
  if (!key) {
    const error = new Error(`${label} is required`);
    error.status = 400;
    error.code = "SILO_API_KEY_REQUIRED";
    throw error;
  }
  return key;
}

function buildSiloUrl(baseUrl, path, query = {}) {
  const url = new URL(`${baseUrl}${String(path || "").startsWith("/") ? String(path) : `/${path}`}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url;
}

function parseServerDateMs(response) {
  const parsed = Date.parse(response?.headers?.get?.("date") || "");
  return Number.isFinite(parsed) ? parsed : null;
}

function extractProblemInfo(body) {
  if (!body || typeof body !== "object") return { detail: "", problemType: "" };
  const detail = cleanString(body?.detail || body?.title || body?.error?.message || body?.message || "").slice(0, 240);
  const rawType = cleanString(body?.type || body?.error?.code || body?.code || "");
  return { detail, problemType: rawType === "about:blank" ? "" : rawType };
}

function normalizeProviderId(kind, value) {
  const raw = cleanString(value);
  if (!raw) return "";
  if (kind === "imdb") return raw.replace(/^imdb:\/\//i, "").toLowerCase();
  if (kind === "tmdb") return raw.replace(/^tmdb:\/\//i, "");
  return kind === "tvdb" ? raw.replace(/^tvdb:\/\//i, "") : raw;
}

function extractOwnProviderIds(item = {}) {
  const nested = (item?.provider_ids && typeof item.provider_ids === "object")
    ? item.provider_ids : ((item?.providerIds && typeof item.providerIds === "object") ? item.providerIds : {});
  return {
    tmdb: normalizeProviderId("tmdb", item?.tmdb_id ?? item?.tmdbId ?? nested?.tmdb ?? nested?.Tmdb ?? ""),
    imdb: normalizeProviderId("imdb", item?.imdb_id ?? item?.imdbId ?? nested?.imdb ?? nested?.Imdb ?? ""),
    tvdb: normalizeProviderId("tvdb", item?.tvdb_id ?? item?.tvdbId ?? nested?.tvdb ?? nested?.Tvdb ?? ""),
  };
}

function compactProviderIds(ids = {}) {
  const out = {};
  for (const kind of ["tmdb", "imdb", "tvdb"]) { const val = normalizeProviderId(kind, ids[kind]); if (val) out[kind] = val; }
  return out;
}

function resolveDurationSeconds(item = {}) {
  const direct = Number(item?.duration_seconds ?? item?.durationSeconds);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const ticks = Number(item?.runtime_ticks ?? item?.runtimeTicks);
  if (Number.isFinite(ticks) && ticks > 0) return ticks / TICKS_PER_SECOND;
  const mins = Number(item?.runtime_minutes ?? item?.runtimeMinutes ?? item?.runtime);
  return Number.isFinite(mins) && mins > 0 ? mins * 60 : 0;
}

const toNonNegativeInt = (value) => (value === undefined || value === null || value === "" ? null : (Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null));

async function siloSyncRequest({
  baseUrl, path, apiKey = "", profileId = "", method = "GET", query = null, body = undefined,
  allowNotFound = false, timeoutMs = DEFAULT_TIMEOUT_MS, lane = "sync", fetchImpl = fetchWithTimeout,
  retryOnRateLimit = true,
}) {
  const normalizedBase = normalizeSiloBaseUrl(baseUrl);
  const url = buildSiloUrl(normalizedBase, path, query);
  const cleanKey = cleanString(apiKey);
  const cleanProfile = cleanString(profileId);
  const fetcher = typeof fetchImpl === "function" ? fetchImpl : fetchWithTimeout;
  const maxAttempts = retryOnRateLimit ? (SILO_SYNC_RATE_LIMIT_MAX_RETRIES + 1) : 1;

  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    response = await fetcher(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {}),
        ...(cleanProfile ? { "X-Profile-Id": cleanProfile } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: boundedFetchTimeoutMs(timeoutMs),
      lane,
    });
    if (response.status === 429 && attempt < maxAttempts) {
      await response?.body?.cancel?.().catch?.(() => {});
      noteOutboundRetry(url.hostname);
      const waitMs = retryAfterMs(response?.headers?.get?.("retry-after") || "", { fallbackMs: 500 * attempt, maximumMs: 30_000 });
      await sleepSyncMs(waitMs);
      continue;
    }
    break;
  }

  const serverDateMs = parseServerDateMs(response);
  let parsed = null;
  try {
    const text = typeof response?.text === "function" ? await response.text() : "";
    parsed = text ? JSON.parse(text) : null;
  } catch (error) {
    // A timeout while consuming the body is retryable just like a header timeout.
    if (error.code === "UPSTREAM_TIMEOUT") throw error;
    parsed = null;
  }

  if (allowNotFound && response.status === 404) {
    return { data: null, status: 404, notFound: true, serverDateMs };
  }

  if (!response.ok) {
    const { detail, problemType } = extractProblemInfo(parsed);
    const code = response.status === 401 ? "SILO_UNAUTHORIZED"
      : response.status === 403 ? "SILO_FORBIDDEN"
        : response.status === 404 ? "SILO_NOT_FOUND" : "SILO_HTTP_ERROR";
    const fallbackMsg = response.status === 401 ? "Silo rejected the API key (invalid or revoked)"
      : response.status === 403 ? "Silo API key is missing required permissions for this endpoint"
        : response.status === 404 ? "Requested Silo resource was not found"
          : `Silo request failed with status ${response.status}`;
    const error = new Error(detail || fallbackMsg);
    error.status = response.status;
    error.code = code;
    error.problemType = problemType;
    error.siloPath = path;
    error.serverDateMs = serverDateMs;
    throw error;
  }
  return { data: parsed ?? {}, status: response.status, notFound: false, serverDateMs };
}

function extractPagePayload(data) {
  const items = Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(items)) throw new Error("Silo returned an invalid paginated response");
  const nextCursor = cleanString(data?.page?.next_cursor ?? data?.next_cursor ?? data?.nextCursor);
  const hasMore = data?.page?.has_more ?? data?.has_more ?? data?.hasMore ?? Boolean(nextCursor);
  return { items, nextCursor, hasMore };
}

async function fetchSiloPagedPath({
  baseUrl, apiKey, profileId = "", path, query = {}, limit = 200, maxPages = 50,
  allowNotFound = false, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const key = requireKey(apiKey);
  const pageSize = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
  const pageCap = Math.max(1, Math.trunc(Number(maxPages) || 50));
  const items = [];
  const seenCursors = new Set();
  let cursor = "";
  let serverDateMs = null;

  for (let page = 0; page < pageCap; page += 1) {
    const res = await siloSyncRequest({
      baseUrl, path, apiKey: key, profileId,
      query: { ...query, limit: pageSize, ...(cursor ? { cursor } : {}) },
      allowNotFound: allowNotFound && page === 0, fetchImpl, timeoutMs,
    });
    serverDateMs = res.serverDateMs ?? serverDateMs;
    if (res.notFound) return { items: [], nextCursor: "", notFound: true, serverDateMs };
    const batch = extractPagePayload(res.data);
    items.push(...batch.items);
    if (!batch.hasMore) {
      if (batch.nextCursor) throw new Error("Silo returned a continuation cursor on a page marked complete");
      return { items, nextCursor: "", notFound: false, serverDateMs };
    }
    if (!batch.nextCursor || seenCursors.has(batch.nextCursor)) throw new Error("Silo returned an invalid continuation cursor");
    seenCursors.add(batch.nextCursor);
    cursor = batch.nextCursor;
  }
  return { items, nextCursor: cursor, notFound: false, serverDateMs };
}

export async function fetchSiloAdminPlaybackHistory({
  baseUrl, monitoringApiKey, profileId = "", userId = "", libraryId = "",
  completed = "all", endedAfter = "", endedBefore = "", limit = 100, cursor = "",
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const key = requireKey(monitoringApiKey, "Silo monitoring API key");
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
  const completedParam = completed === true ? "true" : (completed === false ? "false" : cleanString(completed));
  // Admin monitoring lane: never send X-Profile-Id.
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: "/api/v2/admin/playback-history", apiKey: key, profileId: "",
    query: {
      limit: safeLimit, cursor: cleanString(cursor), profile_id: cleanString(profileId),
      user_id: cleanString(userId), library_id: cleanString(libraryId),
      completed: completedParam, ended_after: cleanString(endedAfter), ended_before: cleanString(endedBefore),
    },
    fetchImpl, timeoutMs,
  });
  const { items, nextCursor, hasMore } = extractPagePayload(data);
  return { items, nextCursor, hasMore, serverDateMs };
}

export async function fetchSiloCatalogItemDetail({
  baseUrl, apiKey, profileId = "", contentId, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const id = cleanString(contentId);
  if (!id) throw new Error("contentId is required");
  const { data, notFound, serverDateMs } = await siloSyncRequest({
    baseUrl, path: `/api/v2/catalog/items/${encodeURIComponent(id)}`, apiKey: requireKey(apiKey),
    profileId, allowNotFound: true, fetchImpl, timeoutMs,
  });
  return notFound ? { item: null, notFound: true, serverDateMs } : { item: data, notFound: false, serverDateMs };
}

export function extractSiloItemLibraryMembership(item = {}, { mediaFileId = "", selectedLibraryIds = [] } = {}) {
  if (!item || typeof item !== "object") return { libraryId: "", libraryIds: [] };
  const targetFileId = cleanString(mediaFileId);
  const versions = Array.isArray(item.versions) ? item.versions : [];
  if (targetFileId && versions.length) {
    const matchedVersion = versions.find((v) => cleanString(v?.file_id ?? v?.fileId) === targetFileId);
    const versionLibId = cleanString(matchedVersion?.library_id ?? matchedVersion?.libraryId);
    if (versionLibId) return { libraryId: versionLibId, libraryIds: [versionLibId] };
  }
  const collected = new Set();
  const direct = cleanString(item.library_id ?? item.libraryId);
  if (direct) collected.add(direct);
  for (const id of Array.isArray(item.library_ids) ? item.library_ids : (Array.isArray(item.libraryIds) ? item.libraryIds : [])) {
    const clean = cleanString(id);
    if (clean) collected.add(clean);
  }
  for (const v of versions) {
    const clean = cleanString(v?.library_id ?? v?.libraryId);
    if (clean) collected.add(clean);
  }
  const libraryIds = [...collected];
  if (libraryIds.length === 1) return { libraryId: libraryIds[0], libraryIds };
  const selectedSet = new Set((Array.isArray(selectedLibraryIds) ? selectedLibraryIds : []).map(cleanString).filter(Boolean));
  if (libraryIds.length > 1 && selectedSet.size > 0) {
    const selectedOnly = libraryIds.filter((id) => selectedSet.has(id));
    if (selectedOnly.length === libraryIds.length) {
      return { libraryId: selectedOnly[0], libraryIds };
    }
  }
  return { libraryId: "", libraryIds };
}

export async function fetchSiloCatalogItemMembership({
  baseUrl,
  apiKey,
  profileId = "",
  contentId,
  mediaFileId = "",
  selectedLibraryIds = [],
  searchTitle = "",
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane = "interactive",
} = {}) {
  const id = cleanString(contentId);
  if (!id) throw new Error("contentId is required");
  const key = requireKey(apiKey);
  const cleanProfile = cleanString(profileId);
  let item = null;
  let libraryId = "";
  let libraryIds = [];

  try {
    const { data } = await siloSyncRequest({
      baseUrl,
      path: "/api/v2/admin/catalog/items",
      apiKey: key,
      profileId: cleanProfile,
      query: { content_ids: id, limit: 10 },
      fetchImpl,
      timeoutMs,
      lane,
    });
    const candidates = extractPagePayload(data).items;
    item = candidates.find((row) => cleanString(row?.content_id ?? row?.contentId ?? row?.id) === id) || null;
    if (item) {
      ({ libraryId, libraryIds } = extractSiloItemLibraryMembership(item, { mediaFileId, selectedLibraryIds }));
    }
  } catch (error) {
    const status = Number(error?.status || 0);
    if (status !== 401 && status !== 403 && status !== 404) throw error;
  }

  if (!libraryId && !item) {
    const detail = await fetchSiloCatalogItemDetail({ baseUrl, apiKey: key, profileId: cleanProfile, contentId: id, fetchImpl, timeoutMs }).catch(() => null);
    if (detail?.item) {
      item = detail.item;
      ({ libraryId, libraryIds } = extractSiloItemLibraryMembership(item, { mediaFileId, selectedLibraryIds }));
    }
  }

  // Fallback for non-admin API keys when /admin/catalog/items is inaccessible:
  // probe selected libraries via /api/v2/catalog?library_id=<id>&q=<title>.
  const libs = (Array.isArray(selectedLibraryIds) ? selectedLibraryIds : []).map(cleanString).filter(Boolean);
  const query = cleanString(searchTitle || item?.series_title || item?.title);
  if (!libraryId && !libraryIds.length && libs.length && query) {
    const matchTargetId = cleanString(item?.series_id ?? item?.seriesId) || id;
    const matchedLibs = [];
    for (const libId of libs) {
      try {
        const { data } = await siloSyncRequest({
          baseUrl,
          path: "/api/v2/catalog",
          apiKey: key,
          profileId: cleanProfile,
          query: { library_id: libId, q: query, limit: 50 },
          fetchImpl,
          timeoutMs,
          lane,
        });
        const rows = extractPagePayload(data).items;
        if (rows.some((row) => {
          const rid = cleanString(row?.content_id ?? row?.contentId ?? row?.id);
          return rid === id || rid === matchTargetId;
        })) {
          matchedLibs.push(libId);
        }
      } catch { /* try next selected library */ }
    }
    if (matchedLibs.length) {
      libraryIds = matchedLibs;
      libraryId = matchedLibs[0];
    }
  }

  return { item, libraryId, libraryIds };
}

async function fetchSiloSeriesCollection({ baseUrl, apiKey, profileId, path, libraryId, fetchImpl, timeoutMs }) {
  const { data, notFound, serverDateMs } = await siloSyncRequest({
    baseUrl, apiKey: requireKey(apiKey), profileId, path,
    query: { library_id: cleanString(libraryId) }, allowNotFound: true, fetchImpl, timeoutMs,
  });
  return { items: notFound ? [] : extractPagePayload(data).items, notFound, serverDateMs };
}

export async function fetchSiloSeriesSeasons({
  baseUrl, apiKey, profileId = "", seriesId, libraryId = "",
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const id = cleanString(seriesId);
  if (!id) throw new Error("seriesId is required");
  return fetchSiloSeriesCollection({
    baseUrl, apiKey, profileId, path: `/api/v2/catalog/series/${encodeURIComponent(id)}/seasons`,
    libraryId, fetchImpl, timeoutMs,
  });
}

export async function fetchSiloSeasonEpisodes({
  baseUrl, apiKey, profileId = "", seriesId, seasonNumber, libraryId = "",
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const id = cleanString(seriesId);
  if (!id) throw new Error("seriesId is required");
  const seasonNum = toNonNegativeInt(seasonNumber);
  if (seasonNum === null) throw new Error("seasonNumber must be a non-negative integer");
  return fetchSiloSeriesCollection({
    baseUrl, apiKey, profileId,
    path: `/api/v2/catalog/series/${encodeURIComponent(id)}/seasons/${seasonNum}/episodes`,
    libraryId, fetchImpl, timeoutMs,
  });
}

export async function fetchSiloHistoryCatalogItems(baseUrl, apiKey, options = {}) {
  const catalogItems = await fetchSiloCatalogItems(baseUrl, apiKey, options);
  const seriesByProviderId = new Map();
  for (const item of catalogItems) {
    if (item.type !== "series") continue;
    for (const [provider, id] of Object.entries(extractOwnProviderIds(item))) {
      if (!id) continue;
      const key = `${provider}:${id}`;
      const matches = seriesByProviderId.get(key) || [];
      matches.push(item);
      seriesByProviderId.set(key, matches);
    }
  }
  const bySeason = new Map();
  for (const row of options.history || []) {
    const identity = row.identity;
    if (!row.completed || identity?.type !== "episode") continue;
    const seasonNumber = toNonNegativeInt(identity.season_number ?? identity.season);
    if (seasonNumber === null || !row.item) continue;
    const ids = ["tvdb", "tmdb", "imdb"].map((provider) => [provider, identity[`series_${provider}_id`]]);
    const candidates = ids.flatMap(([provider, id]) => id ? seriesByProviderId.get(`${provider}:${id}`) || [] : []);
    for (const series of new Set(candidates)) {
      const seriesIds = extractOwnProviderIds(series);
      if (ids.some(([provider, id]) => id && seriesIds[provider] && id !== seriesIds[provider])) continue;
      const key = JSON.stringify([series.libraryId, series.content_id, seasonNumber]);
      if (!bySeason.has(key)) bySeason.set(key, { series, seriesIds, seasonNumber, requested: new Set() });
      bySeason.get(key).requested.add(row.item);
    }
  }
  await runWithConcurrency([...bySeason.values()], async ({ series, seriesIds, seasonNumber, requested }) => {
    if (await options.isCancelled?.()) return;
    const { items } = await fetchSiloSeasonEpisodes({
      baseUrl, apiKey, profileId: options.profileId, seriesId: series.content_id,
      libraryId: series.libraryId, seasonNumber, fetchImpl: options.fetchImpl || fetchWithTimeout,
    });
    for (const episode of items) {
      if (!requested.has(episode.content_id)) continue;
      catalogItems.push({
        ...episode, type: "episode", library_id: series.libraryId,
        series_title: series.title, series_imdb_id: seriesIds.imdb,
        series_tmdb_id: seriesIds.tmdb, series_tvdb_id: seriesIds.tvdb,
      });
    }
  }, 4);
  return catalogItems;
}

export async function fetchSiloProgressList({
  baseUrl, apiKey, profileId = "", status = "in_progress", libraryId = "",
  limit = 200, cursor = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: "/api/v2/progress", apiKey: requireKey(apiKey), profileId,
    query: { status: cleanString(status), library_id: cleanString(libraryId), limit: safeLimit, cursor: cleanString(cursor) },
    fetchImpl, timeoutMs,
  });
  const { items, nextCursor, hasMore } = extractPagePayload(data);
  return { items, nextCursor, hasMore, serverDateMs };
}

export async function fetchAllSiloProgress({
  baseUrl, apiKey, profileId = "", status = "in_progress", libraryId = "",
  limit = 200, maxPages = 50, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const res = await fetchSiloPagedPath({
    baseUrl, apiKey, profileId, path: "/api/v2/progress",
    query: { status: cleanString(status), library_id: cleanString(libraryId) },
    limit, maxPages, allowNotFound: false, fetchImpl, timeoutMs,
  });
  return { items: res.items, truncated: Boolean(res.nextCursor), serverDateMs: res.serverDateMs };
}

/**
 * Watched titles whose Silo date is at or after `sinceMs`, as content id to `{ at, positionSeconds }`.
 * Times are on Plekt's clock. `/progress` lists the newest change first, so reading stops at the first older row.
 */
export async function fetchSiloCompletedSince({ sinceMs, maxPages = 100, now = Date.now, ...options } = {}) {
  const rows = new Map();
  let cursor = "";
  for (let page = 0; page < maxPages; page += 1) {
    const res = await fetchSiloProgressList({ ...options, status: "completed", limit: 200, cursor });
    // The Date header has whole seconds, so a smaller difference says nothing about Silo's clock.
    const ahead = res.serverDateMs === null ? 0 : res.serverDateMs - now();
    const skew = Math.abs(ahead) < 2000 ? 0 : ahead;
    let older = false;
    for (const row of res.items) {
      const id = cleanString(row?.media_item_id ?? row?.content_id);
      // A row without a readable date is kept as new: better one review too many than a lost watch.
      const at = (Date.parse(row?.updated_at || "") || Infinity) - skew;
      if (at < sinceMs) older = true;
      else if (id) rows.set(id, { at, positionSeconds: Number(row?.position_seconds) || 0 });
    }
    cursor = res.nextCursor;
    if (older || !cursor) break;
  }
  return rows;
}

function homeSectionRows(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.sections)) return data.sections;
  if (Array.isArray(data?.layout?.sections)) return data.layout.sections;
  if (Array.isArray(data?.layout)) return data.layout;
  return null;
}

function isContinueWatchingSection(section = {}) {
  return [section.type, section.section_type, section.sectionType, section.key, section.kind]
    .some((value) => cleanString(value).toLowerCase().replace(/[ -]/g, "_") === "continue_watching");
}

export async function fetchSiloContinueWatchingSection({
  baseUrl, apiKey, profileId = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: "/api/v2/home/layout", apiKey: requireKey(apiKey), profileId, fetchImpl, timeoutMs,
  });
  const sections = homeSectionRows(data);
  if (!sections) throw new Error("Silo returned an invalid Home layout");
  const matches = sections.filter(isContinueWatchingSection);
  if (matches.length !== 1) throw new Error("Silo Home layout did not resolve one Continue Watching section");
  const sectionId = cleanString(matches[0]?.id ?? matches[0]?.section_id ?? matches[0]?.sectionId);
  if (!sectionId) throw new Error("Silo Continue Watching section has no id");
  return { sectionId, serverDateMs };
}

export async function fetchSiloHomeSectionItems({
  baseUrl, apiKey, profileId = "", sectionId, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const id = cleanString(sectionId);
  if (!id) throw new Error("sectionId is required");
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: `/api/v2/home/sections/${encodeURIComponent(id)}/items`,
    apiKey: requireKey(apiKey), profileId, fetchImpl, timeoutMs,
  });
  const items = Array.isArray(data) ? data : data?.items;
  const totalCount = toNonNegativeInt(data?.total_count ?? data?.totalCount);
  const itemLimit = toNonNegativeInt(data?.item_limit ?? data?.itemLimit);
  const hasMore = data?.has_more ?? data?.hasMore ?? data?.page?.has_more ?? data?.page?.hasMore;
  const complete = Array.isArray(items) && totalCount !== null && totalCount === items.length
    && itemLimit !== null && items.length < itemLimit && (hasMore === undefined || hasMore === false);
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const row = item?.item && typeof item.item === "object" ? { ...item.item, ...item } : item;
    const itemId = cleanString(row?.content_id ?? row?.contentId ?? row?.media_item_id ?? row?.mediaItemId ?? row?.id);
    if (!itemId || seen.has(itemId)) return { items: [], complete: false, totalCount, itemLimit, serverDateMs };
    seen.add(itemId);
  }
  return { items: Array.isArray(items) ? items : [], complete, totalCount, itemLimit, serverDateMs };
}

export async function clearSiloResumePosition({
  baseUrl,
  apiKey,
  profileId = "",
  contentId,
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane = "interactive",
} = {}) {
  const id = cleanString(contentId);
  if (!id) throw new Error("contentId is required");
  try {
    const { notFound, serverDateMs, status } = await siloSyncRequest({
      baseUrl,
      path: `/api/v2/progress/${encodeURIComponent(id)}/position`,
      method: "DELETE",
      apiKey: requireKey(apiKey),
      profileId: cleanString(profileId),
      allowNotFound: true,
      fetchImpl,
      timeoutMs,
      lane,
    });
    return { ok: true, cleared: true, forbidden: false, notFound: Boolean(notFound), status: status || 204, serverDateMs };
  } catch (error) {
    if (Number(error?.status || 0) === 403 || cleanString(error?.code).toUpperCase() === "SILO_FORBIDDEN") {
      return { ok: false, cleared: false, forbidden: true, notFound: false, status: 403, error: error?.message || "Forbidden" };
    }
    throw error;
  }
}

async function mutateSiloWatchedState({
  baseUrl,
  apiKey,
  profileId = "",
  contentId,
  watched = true,
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane = "sync",
} = {}) {
  const id = cleanString(contentId);
  if (!id) throw new Error("contentId is required");
  try {
    const { notFound, serverDateMs, status } = await siloSyncRequest({
      baseUrl,
      path: `/api/v2/watched/${encodeURIComponent(id)}`,
      method: watched ? "POST" : "DELETE",
      apiKey: requireKey(apiKey),
      profileId: cleanString(profileId),
      allowNotFound: true,
      fetchImpl,
      timeoutMs,
      lane,
    });
    return {
      ok: !notFound,
      applied: !notFound,
      forbidden: false,
      notFound: Boolean(notFound),
      status: status || (watched ? 200 : 204),
      serverDateMs,
    };
  } catch (error) {
    if (Number(error?.status || 0) === 403 || cleanString(error?.code).toUpperCase() === "SILO_FORBIDDEN") {
      return { ok: false, applied: false, forbidden: true, notFound: false, status: 403, error: error?.message || "Forbidden" };
    }
    throw error;
  }
}

export async function markSiloItemWatched(options = {}) {
  return mutateSiloWatchedState({ ...options, watched: true });
}

export async function unmarkSiloItemWatched(options = {}) {
  return mutateSiloWatchedState({ ...options, watched: false });
}

export async function syncSiloProgressItem({
  baseUrl,
  apiKey,
  profileId = "",
  contentId,
  positionSeconds = 0,
  durationSeconds = 0,
  updatedAt = "",
  forceOverwrite = true,
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane = "sync",
} = {}) {
  const id = cleanString(contentId);
  if (!id) throw new Error("contentId is required");
  const posMs = Math.max(0, Math.round((Number(positionSeconds) || 0) * 1000));
  const durMs = Math.max(0, Math.round((Number(durationSeconds) || 0) * 1000));
  const parsedUpdated = updatedAt ? new Date(updatedAt) : null;
  const cleanUpdatedAt = parsedUpdated && !Number.isNaN(parsedUpdated.getTime()) ? parsedUpdated.toISOString() : "";
  try {
    const { data, notFound, serverDateMs, status } = await siloSyncRequest({
      baseUrl,
      path: "/api/v2/sync/progress",
      method: "POST",
      apiKey: requireKey(apiKey),
      profileId: cleanString(profileId),
      body: {
        items: [{
          media_item_id: id,
          position_ms: posMs,
          duration_ms: durMs,
          ...(cleanUpdatedAt ? { updated_at: cleanUpdatedAt } : {}),
          force_overwrite: Boolean(forceOverwrite),
        }],
      },
      allowNotFound: true,
      fetchImpl,
      timeoutMs,
      lane,
    });
    if (notFound) {
      return { ok: false, applied: false, forbidden: false, notFound: true, status: status || 404, serverDateMs };
    }
    const itemResult = Array.isArray(data?.items) ? data.items[0] : null;
    if (itemResult && itemResult.status === "failure") {
      const failStatus = Number(itemResult?.failure?.status || 0);
      const errMsg = cleanString(itemResult?.failure?.detail || itemResult?.failure?.title) || "Silo progress sync failed";
      return {
        ok: false,
        applied: false,
        forbidden: failStatus === 403,
        notFound: failStatus === 404,
        status: failStatus || status || 200,
        error: errMsg,
        serverDateMs,
      };
    }
    return { ok: true, applied: true, forbidden: false, notFound: false, status: status || 200, serverDateMs };
  } catch (error) {
    if (Number(error?.status || 0) === 403 || cleanString(error?.code).toUpperCase() === "SILO_FORBIDDEN") {
      return { ok: false, applied: false, forbidden: true, notFound: false, status: 403, error: error?.message || "Forbidden" };
    }
    throw error;
  }
}

export async function mintSiloWsTicket({
  baseUrl, apiKey, profileId = "", includeProfileHeader = false,
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const effectiveProfile = includeProfileHeader && cleanString(profileId) ? cleanString(profileId) : "";
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: "/api/v2/events/ws-ticket", method: "POST", apiKey: requireKey(apiKey),
    profileId: effectiveProfile, fetchImpl, timeoutMs,
  });
  return {
    ticket: cleanString(data?.ticket),
    protocol: cleanString(data?.protocol ?? data?.subprotocol ?? ""),
    expiresIn: Number(data?.expires_in ?? data?.expiresIn) || null,
    maxConnectionSeconds: Number(data?.max_connection_seconds ?? data?.maxConnectionSeconds) || null,
    serverDateMs,
  };
}

export async function fetchSiloEventsCapabilities({
  baseUrl, apiKey, profileId = "", includeProfileHeader = false,
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const effectiveProfile = includeProfileHeader && cleanString(profileId) ? cleanString(profileId) : "";
  const { data, serverDateMs } = await siloSyncRequest({
    baseUrl, path: "/api/v2/events/capabilities", apiKey: requireKey(apiKey),
    profileId: effectiveProfile, fetchImpl, timeoutMs,
  });
  return { ...data, serverDateMs };
}

export async function fetchSiloWebhookSyncCapabilities({
  baseUrl, apiKey = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  try {
    const { data, serverDateMs } = await siloSyncRequest({
      baseUrl, path: "/api/v2/webhook-sync/capabilities", apiKey, fetchImpl, timeoutMs,
    });
    return { available: data?.enabled !== false && data?.available !== false, ...data, serverDateMs };
  } catch (error) {
    if ([404, 405, 501].includes(error?.status)) {
      return { available: false, status: error.status, serverDateMs: error.serverDateMs ?? null };
    }
    throw error;
  }
}

function forbiddenProvisionResult(error, fallback) {
  return {
    ok: false, code: "SILO_WEBHOOK_PROVISION_FORBIDDEN", status: 403,
    problemType: error?.problemType || "", message: error?.message || fallback,
  };
}

async function listWebhookConnectionsWithFallback({
  baseUrl, apiKey, profileId = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let effectiveProfileHeader = cleanString(profileId);
  try {
    const res = await siloSyncRequest({
      baseUrl, path: "/api/v2/webhook-sync/connections",
      apiKey, profileId: effectiveProfileHeader, fetchImpl, timeoutMs,
    });
    return { ok: true, res, effectiveProfileHeader };
  } catch (error) {
    if (error?.status !== 403) throw error;
    if (!effectiveProfileHeader) return { ok: false, error };
    // Silo lets only the account's primary profile manage webhooks, also when the webhook maps another profile.
    const primaryId = await siloSyncRequest({ baseUrl, path: "/api/v2/profiles", apiKey, fetchImpl, timeoutMs })
      .then(({ data }) => cleanString((Array.isArray(data?.items) ? data.items : []).find((entry) => entry?.is_primary)?.id))
      .catch(() => "");
    if (primaryId && primaryId !== effectiveProfileHeader) {
      try {
        const res = await siloSyncRequest({
          baseUrl, path: "/api/v2/webhook-sync/connections",
          apiKey, profileId: primaryId, fetchImpl, timeoutMs,
        });
        return { ok: true, res, effectiveProfileHeader: primaryId };
      } catch (primaryError) {
        if (primaryError?.status !== 403) throw primaryError;
      }
    }
    effectiveProfileHeader = "";
    try {
      const res = await siloSyncRequest({
        baseUrl, path: "/api/v2/webhook-sync/connections",
        apiKey, profileId: "", fetchImpl, timeoutMs,
      });
      return { ok: true, res, effectiveProfileHeader };
    } catch (retryError) {
      if (retryError?.status === 403) return { ok: false, error: retryError };
      throw retryError;
    }
  }
}

export async function probeSiloWebhookAutoConfigureAccess({
  baseUrl, apiKey, profileId = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const normalizedBase = normalizeSiloBaseUrl(baseUrl);
  const key = requireKey(apiKey);
  const caps = await fetchSiloWebhookSyncCapabilities({ baseUrl: normalizedBase, apiKey: key, fetchImpl, timeoutMs });
  if (!caps?.available) {
    return { available: false, canAutoConfigure: false, reason: "unavailable" };
  }
  const check = await listWebhookConnectionsWithFallback({
    baseUrl: normalizedBase, apiKey: key, profileId, fetchImpl, timeoutMs,
  });
  if (!check.ok) {
    return { available: true, canAutoConfigure: false, reason: "forbidden" };
  }
  return { available: true, canAutoConfigure: true, reason: "ok" };
}

export async function provisionSiloWebhookSyncConnection({
  baseUrl, apiKey, profileId, serverName = "Plekt", externalUserId, externalUserName = "Plekt",
  existingWebhookConnectionId = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const normalizedBase = normalizeSiloBaseUrl(baseUrl);
  const key = requireKey(apiKey);
  const cleanProfileId = cleanString(profileId);
  const cleanExternalUserId = cleanString(externalUserId);
  const cleanExternalUserName = cleanString(externalUserName) || "Plekt";
  const cleanServerName = cleanString(serverName) || "Plekt";
  if (!cleanProfileId) throw new Error("profileId is required");
  if (!cleanExternalUserId) throw new Error("externalUserId is required");

  const caps = await fetchSiloWebhookSyncCapabilities({ baseUrl: normalizedBase, apiKey: key, fetchImpl, timeoutMs });
  if (!caps?.available) {
    return { ok: false, code: "SILO_WEBHOOK_SYNC_UNAVAILABLE", status: caps?.status || 404, message: "Silo webhook-sync is not available on this server" };
  }

  const listed = await listWebhookConnectionsWithFallback({
    baseUrl: normalizedBase, apiKey: key, profileId: cleanProfileId, fetchImpl, timeoutMs,
  });
  if (!listed.ok) {
    return forbiddenProvisionResult(listed.error, "Silo API key cannot manage webhook-sync connections");
  }
  const effectiveProfileHeader = listed.effectiveProfileHeader;
  const connectionsListRes = listed.res;

  const listData = connectionsListRes.data;
  const connections = Array.isArray(listData?.items) ? listData.items
    : (Array.isArray(listData?.connections) ? listData.connections : (Array.isArray(listData) ? listData : []));

  const wantedId = cleanString(existingWebhookConnectionId);
  let targetConn = (wantedId ? connections.find((c) => cleanString(c?.id) === wantedId) : null)
    || connections.find((c) => (
      cleanString(c?.provider).toLowerCase() === "jellyfin"
      && cleanString(c?.server_name ?? c?.serverName) === cleanServerName
      && cleanString(c?.default_profile_id ?? c?.defaultProfileId) === cleanProfileId
    )) || null;

  const reused = Boolean(targetConn);
  let rawWebhookUrl = "";
  try {
    if (!targetConn) {
      const created = (await siloSyncRequest({
        baseUrl: normalizedBase, path: "/api/v2/webhook-sync/connections", method: "POST",
        apiKey: key, profileId: effectiveProfileHeader,
        body: { provider: "jellyfin", server_name: cleanServerName, default_profile_id: cleanProfileId },
        fetchImpl, timeoutMs,
      })).data;
      targetConn = created?.connection ?? created;
      rawWebhookUrl = cleanString(created?.webhook_url ?? created?.webhookUrl);
    }

    const webhookConnectionId = cleanString(targetConn?.id);
    if (!webhookConnectionId) {
      return { ok: false, code: "SILO_WEBHOOK_INVALID_RESPONSE", status: 502, message: "Silo webhook-sync connection response omitted an id" };
    }

    rawWebhookUrl ||= cleanString(targetConn?.webhook_url ?? targetConn?.webhookUrl);
    if (!rawWebhookUrl) {
      const detail = (await siloSyncRequest({
        baseUrl: normalizedBase, path: `/api/v2/webhook-sync/connections/${encodeURIComponent(webhookConnectionId)}`,
        apiKey: key, profileId: effectiveProfileHeader, fetchImpl, timeoutMs,
      })).data;
      rawWebhookUrl = cleanString(detail?.webhook_url ?? detail?.webhookUrl);
    }
    if (!rawWebhookUrl) {
      return { ok: false, code: "SILO_WEBHOOK_URL_MISSING", status: 502, message: "Silo did not return a webhook_url for the webhook-sync connection" };
    }

    const mappingsPath = `/api/v2/webhook-sync/connections/${encodeURIComponent(webhookConnectionId)}/profile-mappings`;
    const mapData = (await siloSyncRequest({
      baseUrl: normalizedBase, path: mappingsPath, apiKey: key, profileId: effectiveProfileHeader, fetchImpl, timeoutMs,
    })).data;
    const rawList = Array.isArray(mapData?.mappings) ? mapData.mappings
      : (Array.isArray(mapData?.items) ? mapData.items : (Array.isArray(mapData) ? mapData : []));
    const existingMappings = rawList.map((e) => ({
      external_user_id: cleanString(e?.external_user_id ?? e?.externalUserId),
      external_user_name: cleanString(e?.external_user_name ?? e?.externalUserName),
      silo_profile_id: cleanString(e?.silo_profile_id ?? e?.siloProfileId),
    })).filter((e) => e.external_user_id && e.silo_profile_id);

    const mergedMappings = existingMappings.filter((e) => e.external_user_id !== cleanExternalUserId);
    mergedMappings.push({ external_user_id: cleanExternalUserId, external_user_name: cleanExternalUserName, silo_profile_id: cleanProfileId });

    await siloSyncRequest({
      baseUrl: normalizedBase, path: mappingsPath, method: "PUT",
      apiKey: key, profileId: effectiveProfileHeader, body: { mappings: mergedMappings }, fetchImpl, timeoutMs,
    });

    const safeWebhookUrl = normalizeHttpUrl(new URL(rawWebhookUrl, `${normalizedBase}/`).toString(), { label: "Silo webhook URL" });
    assertSafeOutboundUrl(safeWebhookUrl, { label: "Silo webhook URL" });
    return { ok: true, webhookConnectionId, webhookUrl: safeWebhookUrl, externalUserId: cleanExternalUserId, profileId: cleanProfileId, reused };
  } catch (error) {
    if (error?.status === 403) return forbiddenProvisionResult(error, "Silo API key cannot configure webhook-sync connections");
    throw error;
  }
}

export async function fetchSiloWebhookSyncEvents({
  baseUrl, apiKey, profileId = "", webhookConnectionId, limit = 20,
  fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const id = cleanString(webhookConnectionId);
  if (!id) return { ok: false, status: 400, code: "SILO_WEBHOOK_ID_REQUIRED", error: "webhookConnectionId is required", events: [] };
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
  try {
    const { data, serverDateMs } = await siloSyncRequest({
      baseUrl, path: `/api/v2/webhook-sync/connections/${encodeURIComponent(id)}/events`,
      apiKey: requireKey(apiKey), profileId, query: { limit: safeLimit }, fetchImpl, timeoutMs,
    });
    const events = Array.isArray(data?.items) ? data.items
      : (Array.isArray(data?.events) ? data.events : (Array.isArray(data) ? data : []));
    return { ok: true, events, serverDateMs };
  } catch (error) {
    return { ok: false, status: error?.status || 0, code: error?.code || "SILO_HTTP_ERROR", error: error?.message || "Failed to fetch Silo webhook-sync events", events: [] };
  }
}

export function buildSiloWebhookPayload({
  action, media = {}, siloTarget = null, silotarget = null, externalUserId, externalUserName = "Plekt",
  sourceTimestamp, positionSeconds = 0, durationSeconds = 0, manualFlagOnly = false, mode = "",
} = {}) {
  const target = siloTarget || silotarget || {};
  const cleanAction = cleanString(action).toLowerCase();
  if (!["watched", "unwatched", "progress"].includes(cleanAction)) throw new Error(`Unsupported Silo webhook action: ${action}`);
  const parsedTime = new Date(sourceTimestamp);
  if (Number.isNaN(parsedTime.getTime())) throw new Error("Valid sourceTimestamp is required for Silo webhook payload");
  const userId = cleanString(externalUserId);
  if (!userId) throw new Error("externalUserId is required for Silo webhook payload");
  const contentId = cleanString(target.contentId ?? target.content_id ?? target.id);
  if (!contentId) throw new Error("siloTarget.contentId is required for Silo webhook payload");

  const mediaType = cleanString(target.mediaType ?? media.mediaType ?? media.type).toLowerCase() === "episode" ? "episode" : "movie";
  // CRITICAL: episodes must carry ONLY the episode's own provider IDs from Silo catalog.
  const targetIds = target.providerIds || target.provider_ids || extractOwnProviderIds(target);
  const providerIds = mediaType === "episode"
    ? compactProviderIds(targetIds)
    : compactProviderIds({
      tmdb: targetIds?.tmdb || media?.tmdbId || media?.tmdb_id || "",
      imdb: targetIds?.imdb || media?.imdbId || media?.imdb_id || "",
      tvdb: targetIds?.tvdb || media?.tvdbId || media?.tvdb_id || "",
    });

  const effectiveDuration = Number(durationSeconds) > 0
    ? Number(durationSeconds)
    : (Number(target.durationSeconds) > 0 ? Number(target.durationSeconds) : (Number(media.durationSeconds) || 0));
  const runtimeTicks = effectiveDuration > 0 ? Math.round(effectiveDuration * TICKS_PER_SECOND) : 0;
  const positionTicks = Math.round(Math.max(0, Number(positionSeconds) || 0) * TICKS_PER_SECOND);
  const yearRaw = Number(target.year ?? media.year);

  const base = {
    timestamp: parsedTime.toISOString(),
    user: { id: userId, name: cleanString(externalUserName) || "Plekt" },
    item: {
      id: contentId,
      type: mediaType,
      name: cleanString(target.title || media.episodeTitle || media.title || ""),
      ...(mediaType === "episode" ? {
        series_name: cleanString(target.seriesTitle || media.showTitle || media.seriesTitle || ""),
        season_number: toNonNegativeInt(target.seasonNumber ?? media.season ?? media.seasonNumber),
        episode_number: toNonNegativeInt(target.episodeNumber ?? media.episode ?? media.episodeNumber),
      } : {}),
      ...(Number.isInteger(yearRaw) && yearRaw > 0 ? { year: yearRaw } : {}),
      ...(runtimeTicks > 0 ? { runtime_ticks: runtimeTicks } : {}),
      provider_ids: providerIds,
    },
  };

  if (cleanAction === "unwatched") {
    return { ...base, notification_type: "UserDataSaved", user_data: { save_reason: "TogglePlayed", played: false } };
  }
  if (cleanAction === "watched") {
    const useManual = Boolean(manualFlagOnly) || ["manual", "user_data"].includes(cleanString(mode).toLowerCase());
    if (useManual) {
      return { ...base, notification_type: "UserDataSaved", user_data: { save_reason: "TogglePlayed", played: true } };
    }
    const completedTicks = runtimeTicks > 0 ? runtimeTicks : Math.max(positionTicks, 1);
    return { ...base, notification_type: "PlaybackStop", playback: { played_to_completion: true, position_ticks: completedTicks, runtime_ticks: completedTicks } };
  }
  return { ...base, notification_type: "PlaybackStop", playback: { played_to_completion: false, position_ticks: positionTicks, runtime_ticks: runtimeTicks } };
}

export async function postSiloTimestampedWebhook({
  webhookUrl, payload, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS,
} = {}) {
  let safeUrl;
  try {
    safeUrl = normalizeHttpUrl(cleanString(webhookUrl), { label: "Silo webhook URL" });
    if (!safeUrl) throw new Error("Silo webhook URL is required");
    assertSafeOutboundUrl(safeUrl, { label: "Silo webhook URL" });
  } catch (error) {
    return { ok: false, status: 0, uncertain: false, error: error?.message || "Invalid Silo webhook URL", problemType: "", serverDateMs: null };
  }

  const fetcher = typeof fetchImpl === "function" ? fetchImpl : fetchWithTimeout;
  const maxAttempts = SILO_SYNC_RATE_LIMIT_MAX_RETRIES + 1;
  let parsedUrlHost = "";
  try { parsedUrlHost = new URL(safeUrl).hostname; } catch { parsedUrlHost = ""; }
  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      response = await fetcher(safeUrl, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeoutMs: boundedFetchTimeoutMs(timeoutMs),
        lane: "sync",
      });
    } catch (error) {
      return { ok: false, status: 0, uncertain: true, error: error?.message || "Silo webhook delivery failed before acknowledgement", problemType: "", serverDateMs: null };
    }
    if (response.status === 429 && attempt < maxAttempts) {
      await response?.body?.cancel?.().catch?.(() => {});
      if (parsedUrlHost) noteOutboundRetry(parsedUrlHost);
      const waitMs = retryAfterMs(response?.headers?.get?.("retry-after") || "", { fallbackMs: 500 * attempt, maximumMs: 30_000 });
      await sleepSyncMs(waitMs);
      continue;
    }
    break;
  }

  const serverDateMs = parseServerDateMs(response);
  if (response.ok) return { ok: true, status: response.status, uncertain: false, serverDateMs };

  let parsed = null;
  try {
    const text = typeof response?.text === "function" ? await response.text() : "";
    parsed = text ? JSON.parse(text) : null;
  } catch { parsed = null; }
  const { detail, problemType } = extractProblemInfo(parsed);
  const status = Number(response.status) || 0;
  return {
    ok: false, status, uncertain: status === 0 || status >= 500,
    error: detail || `Silo webhook returned status ${status}`, problemType, serverDateMs,
  };
}

const cacheGet = (cache, key) => (!cache ? undefined : (cache instanceof Map ? cache.get(key) : cache[key]));
const cacheSet = (cache, key, value) => {
  if (cache instanceof Map) cache.set(key, value);
  else if (cache) cache[key] = value;
  return value;
};
const cacheDelete = (cache, key) => {
  if (cache instanceof Map) cache.delete(key);
  else if (cache) delete cache[key];
};

// Coalesces concurrent loads for the same catalog/season/episode key onto one
// shared in-flight promise so parallel Force Sync workers don't stampede Silo.
async function getOrLoadCache(cache, key, loader) {
  const existing = cacheGet(cache, key);
  if (existing !== undefined) return existing;
  const pending = Promise.resolve().then(loader).catch((error) => {
    cacheDelete(cache, key);
    throw error;
  });
  cacheSet(cache, key, pending);
  const resolved = await pending;
  cacheSet(cache, key, resolved);
  return resolved;
}

function findByPriorityIds(items, wanted, order) {
  for (const kind of order) {
    if (!wanted[kind]) continue;
    const hit = items.find((entry) => {
      const candidate = extractOwnProviderIds(entry);
      return candidate[kind] === wanted[kind]
        && order.every((id) => !candidate[id] || !wanted[id] || candidate[id] === wanted[id]);
    });
    if (hit) return hit;
  }
  return null;
}

function formatResolvedTarget({ contentId, mediaType, libraryId, seriesId = null, seasonNumber = null, episodeNumber = null, base, detail, series = null }) {
  const merged = { ...base, ...(detail || {}) };
  const providerIds = extractOwnProviderIds(merged);
  const yearRaw = Number(merged.year ?? base?.year ?? series?.year);
  return {
    contentId, mediaType, libraryId, seriesId, seasonNumber, episodeNumber,
    title: cleanString(merged.title ?? merged.name ?? base?.title),
    seriesTitle: mediaType === "episode" ? cleanString(merged.series_title ?? merged.seriesTitle ?? series?.title ?? series?.name) : "",
    year: Number.isInteger(yearRaw) && yearRaw > 0 ? yearRaw : null,
    durationSeconds: resolveDurationSeconds(merged), providerIds,
    hasWebhookProviderIds: Boolean(providerIds.tmdb || providerIds.imdb || providerIds.tvdb),
    userState: merged.user_state ?? merged.userState ?? null, userData: merged.user_data ?? merged.userData ?? null,
  };
}

export async function resolveSiloCatalogTarget({
  baseUrl, apiKey, profileId = "", allowedLibraryIds = [], selectedLibraryIds = [],
  media = {}, fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_TIMEOUT_MS, catalogCache = null, fetchDetail = true,
} = {}) {
  const normalizedBase = normalizeSiloBaseUrl(baseUrl);
  const key = requireKey(apiKey);
  const selected = [...new Set((Array.isArray(selectedLibraryIds) ? selectedLibraryIds : []).map(cleanString).filter(Boolean))];
  if (!selected.length) return null;
  const allowed = [...new Set((Array.isArray(allowedLibraryIds) ? allowedLibraryIds : []).map(cleanString).filter(Boolean))];
  const scopedIds = allowed.length ? selected.filter((id) => allowed.includes(id)) : selected;
  if (!scopedIds.length) return null;

  const cache = catalogCache || new Map();
  const scopeKey = (resource) => JSON.stringify([normalizedBase, profileId, resource]);
  const libraries = await getOrLoadCache(cache, scopeKey("libraries"), () => (
    fetchSiloUserLibraries(normalizedBase, key, { profileId, timeoutMs, fetchImpl })
  ));
  const libraryById = new Map(libraries.map((lib) => [lib.id, lib]));
  const mediaType = cleanString(media?.mediaType ?? media?.media_type ?? media?.type).toLowerCase() === "episode" ? "episode" : "movie";
  const wantLibType = mediaType === "episode" ? "show" : "movie";
  const targetLibraryIds = scopedIds.filter((id) => {
    const lib = libraryById.get(id);
    if (!lib) return false;
    const libType = mapSiloLibraryType(lib.type || lib.rawType);
    return libType === wantLibType || libType === "mixed";
  });
  if (!targetLibraryIds.length) return null;

  const loadLibraryItems = (libId) => getOrLoadCache(cache, scopeKey(`catalog:${libId}`), () => (
    fetchSiloCatalogItems(normalizedBase, key, { libraryIds: [libId], profileId, timeoutMs, fetchImpl })
  ));
  const maybeFetchDetail = async (contentId) => {
    if (!fetchDetail) return { item: null, notFound: false };
    return fetchSiloCatalogItemDetail({ baseUrl: normalizedBase, apiKey: key, profileId, contentId, fetchImpl, timeoutMs });
  };

  const scanTargetLibraries = async (wanted, order) => {
    for (const libId of targetLibraryIds) {
      const hit = findByPriorityIds(await loadLibraryItems(libId), wanted, order);
      if (hit) return { hit, libId };
    }
    return null;
  };

  if (mediaType === "movie") {
    const wanted = {
      tmdb: normalizeProviderId("tmdb", media?.tmdbId ?? media?.tmdb_id ?? ""),
      imdb: normalizeProviderId("imdb", media?.imdbId ?? media?.imdb_id ?? ""),
      tvdb: normalizeProviderId("tvdb", media?.tvdbId ?? media?.tvdb_id ?? ""),
    };
    if (!wanted.tmdb && !wanted.imdb && !wanted.tvdb) return null;
    const found = await scanTargetLibraries(wanted, ["tmdb", "imdb", "tvdb"]);
    const contentId = cleanString(found?.hit?.content_id ?? found?.hit?.contentId ?? found?.hit?.id);
    if (!found || !contentId) return null;
    const detailRes = await maybeFetchDetail(contentId);
    if (detailRes.notFound) return null;
    return formatResolvedTarget({ contentId, mediaType: "movie", libraryId: found.libId, base: found.hit, detail: detailRes.item });
  }

  const seasonNumber = toNonNegativeInt(media?.season ?? media?.seasonNumber ?? media?.season_number);
  const episodeNumber = toNonNegativeInt(media?.episode ?? media?.episodeNumber ?? media?.episode_number);
  if (seasonNumber === null || episodeNumber === null) return null;

  const wantedSeries = {
    tvdb: normalizeProviderId("tvdb", media?.showTvdbId ?? media?.show_tvdb_id ?? media?.seriesTvdbId ?? media?.series_tvdb_id ?? ""),
    tmdb: normalizeProviderId("tmdb", media?.showTmdbId ?? media?.show_tmdb_id ?? media?.seriesTmdbId ?? media?.series_tmdb_id ?? ""),
    imdb: normalizeProviderId("imdb", media?.showImdbId ?? media?.show_imdb_id ?? media?.seriesImdbId ?? media?.series_imdb_id ?? ""),
  };
  if (!wantedSeries.tvdb && !wantedSeries.tmdb && !wantedSeries.imdb) return null;
  const foundSeries = await scanTargetLibraries(wantedSeries, ["tvdb", "tmdb", "imdb"]);
  const seriesId = cleanString(foundSeries?.hit?.content_id ?? foundSeries?.hit?.contentId ?? foundSeries?.hit?.id);
  if (!foundSeries || !seriesId) return null;
  const matchedSeries = foundSeries.hit;
  const matchedLibId = foundSeries.libId;

  const seasons = await getOrLoadCache(cache, scopeKey(`seasons:${matchedLibId}:${seriesId}`), async () => {
    const res = await fetchSiloSeriesSeasons({ baseUrl: normalizedBase, apiKey: key, profileId, seriesId, libraryId: matchedLibId, fetchImpl, timeoutMs });
    return res.notFound ? null : res.items;
  });
  if (!seasons) return null;
  const hasSeason = seasons.some((s) => {
    const num = toNonNegativeInt(s?.season_number ?? s?.seasonNumber ?? s?.number);
    return num !== null ? num === seasonNumber : (seasonNumber === 0 && Boolean(s?.is_specials ?? s?.isSpecials));
  });
  if (!hasSeason) return null;

  const episodes = await getOrLoadCache(cache, scopeKey(`episodes:${matchedLibId}:${seriesId}:${seasonNumber}`), async () => {
    const res = await fetchSiloSeasonEpisodes({ baseUrl: normalizedBase, apiKey: key, profileId, seriesId, seasonNumber, libraryId: matchedLibId, fetchImpl, timeoutMs });
    return res.notFound ? null : res.items;
  });
  if (!episodes) return null;
  const matchedEpisode = episodes.find((ep) => (
    toNonNegativeInt(ep?.season_number ?? ep?.seasonNumber ?? ep?.season) === seasonNumber
    && toNonNegativeInt(ep?.episode_number ?? ep?.episodeNumber ?? ep?.episode) === episodeNumber
  ));
  const contentId = cleanString(matchedEpisode?.content_id ?? matchedEpisode?.contentId ?? matchedEpisode?.id);
  if (!matchedEpisode || !contentId) return null;
  const detailRes = await maybeFetchDetail(contentId);
  if (detailRes.notFound) return null;
  return formatResolvedTarget({
    contentId, mediaType: "episode", libraryId: matchedLibId, seriesId, seasonNumber, episodeNumber,
    base: matchedEpisode, detail: detailRes.item, series: matchedSeries,
  });
}

function normalizeTitleForLookup(value = "") {
  return cleanString(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export async function findSiloItem(config = {}, media = {}, {
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const rawUrl = cleanString(config?.baseUrl);
  const apiKey = cleanString(config?.apiKey || config?.credential || config?.monitoringApiKey || config?.serverCredential);
  if (!rawUrl || !apiKey) return null;

  const mediaType = cleanString(media?.type ?? media?.mediaType ?? media?.media_type).toLowerCase();
  const isMovie = mediaType === "movie";
  const isSeries = mediaType === "series" || mediaType === "show" || mediaType === "tv";
  const isEpisode = mediaType === "episode";
  if (!isMovie && !isSeries && !isEpisode) return null;

  if (!media?.__skipDirectIds && (isMovie || isEpisode)) {
    const [directId] = nativeProviderItemIds(media, "silo", {
      connectionId: config?.connectionId,
      serverId: config?.serverId,
    });
    if (directId) return { contentId: directId };
  }

  const baseUrl = normalizeSiloBaseUrl(rawUrl);
  const profileId = cleanString(config?.profileId || config?.remoteUserId || config?.userId);
  const libraries = await fetchSiloUserLibraries(baseUrl, apiKey, { profileId, timeoutMs, lane: "interactive", fetchImpl });
  const allowed = config?.libraryRestrictionsEnabled && Array.isArray(config?.allowedLibraryIds)
    ? new Set(config.allowedLibraryIds.map(cleanString).filter(Boolean))
    : null;
  const wantLibType = isMovie ? "movie" : "show";
  const targetLibraryIds = libraries
    .filter((lib) => {
      if (allowed && allowed.size > 0 && !allowed.has(lib.id)) return false;
      const libType = mapSiloLibraryType(lib.type || lib.rawType);
      return libType === wantLibType || libType === "mixed";
    })
    .map((lib) => lib.id);
  if (!targetLibraryIds.length) return null;

  const ids = media?.ids || {};
  const wanted = isMovie
    ? {
        tmdb: normalizeProviderId("tmdb", ids.tmdb ?? media?.tmdbId ?? media?.tmdb_id ?? ""),
        imdb: normalizeProviderId("imdb", ids.imdb ?? media?.imdbId ?? media?.imdb_id ?? ""),
        tvdb: normalizeProviderId("tvdb", ids.tvdb ?? media?.tvdbId ?? media?.tvdb_id ?? ""),
      }
    : {
        tvdb: normalizeProviderId("tvdb", media?.showTvdbId ?? media?.show_tvdb_id ?? ids.tvdb ?? media?.tvdbId ?? media?.tvdb_id ?? ""),
        tmdb: normalizeProviderId("tmdb", media?.showTmdbId ?? media?.show_tmdb_id ?? ids.tmdb ?? media?.tmdbId ?? media?.tmdb_id ?? ""),
        imdb: normalizeProviderId("imdb", media?.showImdbId ?? media?.show_imdb_id ?? ids.imdb ?? media?.imdbId ?? media?.imdb_id ?? ""),
      };
  const hasAnyId = Boolean(wanted.tmdb || wanted.imdb || wanted.tvdb);
  const idOrder = isMovie ? ["tmdb", "imdb", "tvdb"] : ["tvdb", "tmdb", "imdb"];
  const searchQuery = cleanString(isEpisode ? (media?.showTitle || media?.show_title || media?.title) : media?.title);
  const normalizedQuery = normalizeTitleForLookup(searchQuery);

  const matchCatalogList = (items = []) => {
    const filtered = items.filter((entry) => {
      const entryType = cleanString(entry?.type ?? entry?.kind).toLowerCase();
      if (isMovie) return !entryType || entryType === "movie";
      return !entryType || entryType === "series" || entryType === "show";
    });
    if (hasAnyId) {
      const byId = findByPriorityIds(filtered, wanted, idOrder);
      if (byId) return byId;
    }
    if (!hasAnyId && normalizedQuery) {
      return filtered.find((entry) => normalizeTitleForLookup(entry?.title ?? entry?.name) === normalizedQuery) || null;
    }
    return null;
  };

  let matched = null;
  let matchedLibId = "";

  if (searchQuery) {
    for (const libId of targetLibraryIds) {
      const { data } = await siloSyncRequest({
        baseUrl,
        path: "/api/v2/catalog",
        apiKey,
        profileId,
        query: { library_id: libId, q: searchQuery, limit: 50 },
        fetchImpl,
        timeoutMs,
        lane: "interactive",
      });
      const hit = matchCatalogList(extractPagePayload(data).items);
      if (hit) {
        matched = hit;
        matchedLibId = libId;
        break;
      }
    }
  }

  if (!matched && hasAnyId) {
    for (const libId of targetLibraryIds) {
      const items = await fetchSiloCatalogItems(baseUrl, apiKey, {
        libraryIds: [libId],
        profileId,
        limit: 200,
        timeoutMs,
        fetchImpl,
      });
      const hit = matchCatalogList(items);
      if (hit) {
        matched = hit;
        matchedLibId = libId;
        break;
      }
    }
  }

  const contentId = cleanString(matched?.content_id ?? matched?.contentId ?? matched?.id);
  if (!contentId) return null;
  if (!isEpisode) return { contentId, libraryId: matchedLibId };

  const seasonNumber = toNonNegativeInt(media?.season ?? media?.seasonNumber ?? media?.season_number);
  const episodeNumber = toNonNegativeInt(media?.episode ?? media?.episodeNumber ?? media?.episode_number);
  if (seasonNumber === null || episodeNumber === null) return null;

  const seasonsRes = await fetchSiloSeriesSeasons({
    baseUrl, apiKey, profileId, seriesId: contentId, libraryId: matchedLibId, fetchImpl, timeoutMs,
  });
  const hasSeason = (seasonsRes.items || []).some((s) => {
    const num = toNonNegativeInt(s?.season_number ?? s?.seasonNumber ?? s?.number);
    return num !== null ? num === seasonNumber : (seasonNumber === 0 && Boolean(s?.is_specials ?? s?.isSpecials));
  });
  if (!hasSeason) return null;

  const episodesRes = await fetchSiloSeasonEpisodes({
    baseUrl, apiKey, profileId, seriesId: contentId, seasonNumber, libraryId: matchedLibId, fetchImpl, timeoutMs,
  });
  const matchedEpisode = (episodesRes.items || []).find((ep) => (
    toNonNegativeInt(ep?.season_number ?? ep?.seasonNumber ?? ep?.season) === seasonNumber
    && toNonNegativeInt(ep?.episode_number ?? ep?.episodeNumber ?? ep?.episode) === episodeNumber
  ));
  const episodeContentId = cleanString(matchedEpisode?.content_id ?? matchedEpisode?.contentId ?? matchedEpisode?.id);
  return episodeContentId ? { contentId: episodeContentId, seriesId: contentId, libraryId: matchedLibId } : null;
}

function matchesScopedSession(row = {}, profileId = "", accountId = "") {
  const rowProfileId = cleanString(row?.profile_id ?? row?.profileId);
  if (profileId && (!rowProfileId || rowProfileId.toLowerCase() !== profileId.toLowerCase())) {
    return false;
  }
  const rowUserId = cleanString(row?.user_id ?? row?.userId);
  if (accountId && rowUserId && rowUserId.toLowerCase() !== accountId.toLowerCase()) {
    return false;
  }
  return true;
}

export async function fetchSiloLiveSessions({
  baseUrl,
  apiKey = "",
  monitoringApiKey = "",
  profileId = "",
  accountId = "",
  fetchImpl = fetchWithTimeout,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lane = "interactive",
} = {}) {
  const cleanMonitoringKey = cleanString(monitoringApiKey);
  const cleanApiKey = cleanString(apiKey);
  const cleanProfileId = cleanString(profileId);
  const cleanAccountId = cleanString(accountId);
  const useAdmin = Boolean(cleanMonitoringKey);
  const key = useAdmin ? cleanMonitoringKey : requireKey(cleanApiKey);
  const path = useAdmin ? "/api/v2/admin/sessions" : "/api/v2/profiles/household/sessions";

  try {
    const { data, serverDateMs } = await siloSyncRequest({
      baseUrl,
      path,
      apiKey: key,
      // Admin sessions omit X-Profile-Id; household sessions include X-Profile-Id when known.
      profileId: useAdmin ? "" : cleanProfileId,
      fetchImpl,
      timeoutMs,
      lane,
    });
    const rawItems = Array.isArray(data?.items)
      ? data.items
      : (Array.isArray(data?.sessions) ? data.sessions : (Array.isArray(data) ? data : []));
    const items = rawItems.filter((row) => matchesScopedSession(row, cleanProfileId, cleanAccountId));
    return { ok: true, forbidden: false, mode: useAdmin ? "admin" : "household", items, serverDateMs };
  } catch (error) {
    if (Number(error?.status || 0) === 403 || cleanString(error?.code).toUpperCase() === "SILO_FORBIDDEN") {
      return { ok: true, forbidden: true, mode: useAdmin ? "admin" : "household", items: [], serverDateMs: null };
    }
    throw error;
  }
}
