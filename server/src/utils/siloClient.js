// Dedicated Silo /api/v2 client and provider capability descriptor.
// Uses Plekt's shared outbound URL safety and bounded timeout helpers so
// LAN/localhost Silo servers work while cloud metadata endpoints stay blocked.
import { assertSafeOutboundUrl, boundedFetchTimeoutMs, fetchWithTimeout, normalizeHttpUrl } from "./outbound.js";
import { noteOutboundRetry } from "./outboundGovernor.js";
import { retryAfterMs } from "./retryAfter.js";

const DEFAULT_SILO_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PAGES = 200;
const SILO_RATE_LIMIT_MAX_RETRIES = 4;
const profileExportQueues = new Map();
export const DEFAULT_SILO_EXPORT_MAX_BYTES = 25 * 1024 * 1024;

function sleepMs(ms, signal = null) {
  const waitMs = Math.max(1, Math.trunc(Number(ms) || 1));
  if (!signal) return new Promise((resolve) => setTimeout(resolve, waitMs));
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason || new Error("Silo request cancelled")); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error("Silo request cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener?.("abort", onAbort); resolve(); }, waitMs);
    signal.addEventListener?.("abort", onAbort, { once: true });
  });
}

function enqueueProfileExport(lockKey, work) {
  const previous = profileExportQueues.get(lockKey) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const tail = next.catch(() => {});
  profileExportQueues.set(lockKey, tail);
  tail.finally(() => { if (profileExportQueues.get(lockKey) === tail) profileExportQueues.delete(lockKey); });
  return next;
}

export const SILO_CAPABILITIES = Object.freeze({
  watchedSync: true,
  playlists: false,
  episodeRatings: false,
  movieRatings: false,
  showRatings: false,
  watchlist: false,
  webhooks: false,
  historicalWatchedSync: true,
  historyExportImport: true,
  supportsMonitoringKey: true,
  supportsMultiProfilePerServer: true,
});

function cleanString(value = "") {
  return String(value ?? "").trim();
}

export function normalizeSiloBaseUrl(url = "") {
  const normalized = normalizeHttpUrl(url, { label: "Silo server URL" });
  if (!normalized) {
    const error = new Error("Silo server URL is required");
    error.status = 400;
    error.code = "SILO_URL_REQUIRED";
    throw error;
  }
  assertSafeOutboundUrl(normalized, { label: "Silo server URL" });
  return normalized.replace(/\/+$/, "");
}

export function mapSiloLibraryType(rawType = "") {
  const value = cleanString(rawType).toLowerCase();
  if (value === "movie" || value === "movies") return "movie";
  if (value === "show" || value === "shows" || value === "tv" || value === "tvshows" || value === "series") return "show";
  return value || "mixed";
}

function requireApiKey(apiKey, label = "Silo API key") {
  const key = cleanString(apiKey);
  if (!key) {
    const error = new Error(`${label} is required`);
    error.status = 400;
    error.code = "SILO_API_KEY_REQUIRED";
    throw error;
  }
  return key;
}

function buildSiloUrl(baseUrl, path, query = {}) {
  const cleanPath = String(path || "").startsWith("/") ? String(path) : `/${path}`;
  const url = new URL(`${baseUrl}${cleanPath}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

function extractErrorDetail(body) {
  if (!body || typeof body !== "object") return "";
  const candidate = body?.detail || body?.title || body?.error?.message || body?.message || "";
  return cleanString(candidate).slice(0, 200);
}

export async function siloRequestJson(baseUrl, path, apiKey, opts = {}) {
  const {
    method = "GET",
    query = null,
    body = undefined,
    profileId = "",
    timeoutMs = DEFAULT_SILO_TIMEOUT_MS,
    lane = "sync",
    fetchImpl = fetchWithTimeout,
    retryOnRateLimit = true,
    headers: extraHeaders = {},
    onResponse = null,
  } = opts;

  const url = buildSiloUrl(baseUrl, path, query);
  const cleanProfileId = cleanString(profileId);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(cleanProfileId ? { "X-Profile-Id": cleanProfileId } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...extraHeaders,
  };

  const maxAttempts = retryOnRateLimit ? (SILO_RATE_LIMIT_MAX_RETRIES + 1) : 1;
  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: boundedFetchTimeoutMs(timeoutMs),
      lane,
    });
    if (response.status === 429 && attempt < maxAttempts) {
      await response?.body?.cancel?.().catch?.(() => {});
      noteOutboundRetry(url);
      const waitMs = retryAfterMs(response?.headers?.get?.("retry-after") || "", { fallbackMs: 500 * attempt, maximumMs: 30_000 });
      await sleepMs(waitMs);
      continue;
    }
    break;
  }

  let parsed = null;
  try {
    const text = await response.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = extractErrorDetail(parsed);
    let message = detail || `Silo request failed with status ${response.status}`;
    let code = "SILO_HTTP_ERROR";
    if (response.status === 401) {
      code = "SILO_UNAUTHORIZED";
      message = detail || "Silo rejected the API key (invalid or revoked)";
    } else if (response.status === 403) {
      code = "SILO_FORBIDDEN";
      message = detail || "Silo API key is missing required permissions for this endpoint";
    }
    const error = new Error(message);
    error.status = response.status;
    error.code = code;
    error.siloPath = path;
    throw error;
  }

  onResponse?.(response);
  return parsed ?? {};
}

export async function fetchSiloPaged(url, apiKey, {
  path,
  query = {},
  profileId = "",
  limit = 0,
  maxPages = DEFAULT_MAX_PAGES,
  timeoutMs = DEFAULT_SILO_TIMEOUT_MS,
  lane = "sync",
  isCancelled = async () => false,
  fetchImpl = fetchWithTimeout,
  strictResponse = false,
  onPage = null,
  resumePage = null,
} = {}) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(apiKey);
  const requestedLimit = Number(limit) > 0 ? Math.max(1, Math.trunc(Number(limit))) : 0;
  const pageCap = Math.max(1, Math.trunc(Number(maxPages) || DEFAULT_MAX_PAGES));

  const items = [];
  const seenCursors = new Set();
  let cursor = "";

  for (let page = 0; page < pageCap; page += 1) {
    if (await isCancelled()) throw new Error("Silo request cancelled");
    const pageQuery = cursor ? { ...query, cursor } : { ...query };
    // A page persisted by an interrupted scan replays through the same checks as a live one.
    const replayed = typeof resumePage === "function" ? await resumePage({ path, cursorIn: cursor }) : null;
    const data = replayed || await siloRequestJson(baseUrl, path, key, { query: pageQuery, profileId, timeoutMs, lane, fetchImpl });
    if (strictResponse && !Array.isArray(data) && !Array.isArray(data?.items)) throw new Error("Silo returned an invalid inventory page");
    const batch = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    if (typeof onPage === "function") await onPage({ cursorIn: cursor, cursorOut: cleanString(data?.page?.next_cursor ?? data?.next_cursor ?? data?.nextCursor), count: batch.length, raw: data, replayed: Boolean(replayed) });
    for (const item of batch) {
      items.push(item);
      if (requestedLimit && items.length >= requestedLimit) {
        return { items: items.slice(0, requestedLimit), nextCursor: "" };
      }
    }
    const nextCursor = cleanString(data?.page?.next_cursor ?? data?.next_cursor ?? data?.nextCursor);
    const hasMore = data?.page?.has_more ?? data?.has_more ?? data?.hasMore ?? Boolean(nextCursor);
    if (!hasMore) {
      return { items, nextCursor: "" };
    }
    if (!nextCursor || seenCursors.has(nextCursor)) throw new Error("Silo returned an invalid continuation cursor");
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { items, nextCursor: cursor };
}

export async function fetchSiloServerIdentity(url, apiKey, opts = {}) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(apiKey);
  const [identity, info] = await Promise.all([
    siloRequestJson(baseUrl, "/api/v2/system/identity", key, opts),
    siloRequestJson(baseUrl, "/api/v2/system/info", key, opts),
  ]);

  const serverId = cleanString(identity?.server_id || identity?.serverId || identity?.id);
  if (!serverId) {
    const error = new Error("Silo server did not return a server_id");
    error.status = 502;
    error.code = "SILO_INVALID_IDENTITY";
    throw error;
  }

  const serverName = cleanString(
    identity?.server_name
      || identity?.name
      || info?.server_name
      || info?.name
      || "",
  );
  const serverVersion = cleanString(info?.server_version || info?.version || "");
  const apiMajorRaw = Number(info?.api_major ?? info?.apiMajor);
  const apiMajor = Number.isFinite(apiMajorRaw) && apiMajorRaw > 0 ? Math.trunc(apiMajorRaw) : null;
  const contractDigest = cleanString(info?.contract_digest || info?.contractDigest || "");
  const requestOrigin = cleanString(info?.request_origin || info?.requestOrigin || "");

  return {
    baseUrl,
    serverId,
    serverName,
    serverVersion,
    apiMajor,
    contractDigest,
    requestOrigin,
  };
}

export async function fetchSiloUserLibraries(url, profileApiKey, opts = {}) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(profileApiKey, "Silo API key");
  const { items } = await fetchSiloPaged(baseUrl, key, {
    path: "/api/v2/user/libraries",
    profileId: opts.profileId,
    timeoutMs: opts.timeoutMs,
    lane: opts.lane,
    isCancelled: opts.isCancelled,
    fetchImpl: opts.fetchImpl,
  });

  return items
    .map((item) => {
      const id = cleanString(item?.id);
      if (!id) return null;
      const rawType = cleanString(item?.type).toLowerCase();
      return {
        id,
        name: cleanString(item?.name || id),
        type: mapSiloLibraryType(rawType),
        rawType,
        collectionType: rawType,
        sortOrder: Number.isFinite(Number(item?.sort_order ?? item?.sortOrder))
          ? Number(item?.sort_order ?? item?.sortOrder)
          : null,
        boxSetsEnabled: Boolean(item?.box_sets_enabled ?? item?.boxSetsEnabled),
      };
    })
    .filter(Boolean);
}

export async function verifySiloProfileKey(url, profileApiKey, opts = {}) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(profileApiKey, "Silo API key");
  const baseOpts = { ...opts, profileId: "" };

  const identity = await fetchSiloServerIdentity(baseUrl, key, baseOpts);
  const expectedServerId = cleanString(opts.expectedServerId);
  if (expectedServerId && identity.serverId !== expectedServerId) {
    const error = new Error("These credentials belong to a different Silo server than the existing connection.");
    error.status = 409;
    error.code = "SILO_SERVER_MISMATCH";
    throw error;
  }
  const [account, profilesPayload] = await Promise.all([
    siloRequestJson(baseUrl, "/api/v2/account/me", key, baseOpts),
    siloRequestJson(baseUrl, "/api/v2/profiles", key, baseOpts),
  ]);

  const accountId = cleanString(account?.id);
  const username = cleanString(account?.username);
  const role = cleanString(account?.role);
  if (!accountId) {
    const error = new Error("Silo server did not return an account ID");
    error.status = 502;
    error.code = "SILO_INVALID_ACCOUNT";
    throw error;
  }

  const rawProfiles = Array.isArray(profilesPayload?.items)
    ? profilesPayload.items
    : (Array.isArray(profilesPayload) ? profilesPayload : []);
  if (rawProfiles.length === 0) {
    const error = new Error("Silo API key is not bound to any accessible profile");
    error.status = 403;
    error.code = "SILO_PROFILE_MISSING";
    throw error;
  }

  const normalizedProfiles = rawProfiles
    .map((profile) => {
      const id = cleanString(profile?.id);
      if (!id) return null;
      const allowedLibraryIds = Array.isArray(profile?.allowed_library_ids)
        ? profile.allowed_library_ids.map(cleanString).filter(Boolean)
        : [];
      return {
        id,
        name: cleanString(profile?.name || username || id),
        hasPin: Boolean(profile?.has_pin),
        isPrimary: Boolean(profile?.is_primary),
        isChild: Boolean(profile?.is_child),
        libraryRestrictionsEnabled: Boolean(profile?.library_restrictions_enabled),
        allowedLibraryIds,
      };
    })
    .filter(Boolean);

  if (normalizedProfiles.length === 0) {
    const error = new Error("Silo server did not return a profile ID");
    error.status = 502;
    error.code = "SILO_INVALID_PROFILE";
    throw error;
  }

  const requestedProfileId = cleanString(opts.profileId);
  let selectedProfile = null;
  if (normalizedProfiles.length === 1) {
    selectedProfile = normalizedProfiles[0];
    if (requestedProfileId && requestedProfileId !== selectedProfile.id) {
      const error = new Error("Selected Silo profile does not match the profile accessible to this API key");
      error.status = 409;
      error.code = "SILO_PROFILE_MISMATCH";
      throw error;
    }
  } else if (!requestedProfileId) {
    const error = new Error("Select a Silo profile to connect");
    error.status = 400;
    error.code = "SILO_PROFILE_REQUIRED";
    error.profiles = normalizedProfiles;
    throw error;
  } else {
    selectedProfile = normalizedProfiles.find((entry) => entry.id === requestedProfileId) || null;
    if (!selectedProfile) {
      const error = new Error("Selected Silo profile is not accessible to this API key");
      error.status = 403;
      error.code = "SILO_PROFILE_MISSING";
      throw error;
    }
  }

  if (opts.requireWatchRead) {
    // Naming the profile works for both key kinds: Silo's admin screen only makes account keys.
    try {
      await siloRequestJson(baseUrl, "/api/v2/progress", key, { ...opts, profileId: selectedProfile.id, query: { limit: 1 } });
    } catch (error) {
      if (error?.status !== 403) throw error;
      const denied = new Error("This Silo key cannot read watch history. Create one with Full access, or with catalog:read, watch:read and watch:write.");
      denied.status = 403;
      denied.code = "SILO_WATCH_SCOPE_REQUIRED";
      throw denied;
    }
  }

  let libraries = await fetchSiloUserLibraries(baseUrl, key, { ...opts, profileId: selectedProfile.id });
  if (selectedProfile.libraryRestrictionsEnabled) {
    const allowedSet = new Set(selectedProfile.allowedLibraryIds);
    libraries = libraries.filter((lib) => allowedSet.has(lib.id));
  }

  return {
    baseUrl: identity.baseUrl,
    serverId: identity.serverId,
    serverName: identity.serverName,
    serverVersion: identity.serverVersion,
    apiMajor: identity.apiMajor,
    contractDigest: identity.contractDigest,
    accountId,
    username,
    role,
    profileId: selectedProfile.id,
    profileName: selectedProfile.name,
    hasPin: selectedProfile.hasPin,
    isPrimary: selectedProfile.isPrimary,
    isChild: selectedProfile.isChild,
    libraryRestrictionsEnabled: selectedProfile.libraryRestrictionsEnabled,
    allowedLibraryIds: selectedProfile.allowedLibraryIds,
    libraries,
  };
}

export async function verifySiloMonitoringKey(
  url,
  monitoringApiKey,
  { expectedServerId = "", accountId = "", profileId = "" } = {},
  opts = {},
) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(monitoringApiKey, "Silo monitoring API key");

  const identity = await siloRequestJson(baseUrl, "/api/v2/system/identity", key, opts);
  const serverId = cleanString(identity?.server_id || identity?.serverId || identity?.id);
  if (!serverId) {
    const error = new Error("Silo server did not return a server_id for the monitoring key");
    error.status = 502;
    error.code = "SILO_INVALID_IDENTITY";
    throw error;
  }

  const expected = cleanString(expectedServerId);
  if (expected && serverId !== expected) {
    const error = new Error("Monitoring API key belongs to a different Silo server than the profile key");
    error.status = 400;
    error.code = "SILO_SERVER_MISMATCH";
    throw error;
  }

  let usersPayload;
  try {
    usersPayload = await siloRequestJson(baseUrl, "/api/v2/admin/users", key, opts);
  } catch (error) {
    if (error?.status === 403) {
      const wrapped = new Error("Monitoring API key does not have admin:monitor:read access");
      wrapped.status = 403;
      wrapped.code = "SILO_MONITORING_SCOPE_REQUIRED";
      throw wrapped;
    }
    throw error;
  }

  const users = Array.isArray(usersPayload?.items)
    ? usersPayload.items
    : (Array.isArray(usersPayload) ? usersPayload : []);

  const targetAccountId = cleanString(accountId);
  const targetProfileId = cleanString(profileId);
  let profileVisible = null;

  if (targetAccountId) {
    try {
      const profilesPayload = await siloRequestJson(
        baseUrl,
        `/api/v2/admin/users/${encodeURIComponent(targetAccountId)}/profiles`,
        key,
        opts,
      );
      const profiles = Array.isArray(profilesPayload?.items)
        ? profilesPayload.items
        : (Array.isArray(profilesPayload) ? profilesPayload : []);
      if (targetProfileId) {
        profileVisible = profiles.some((entry) => cleanString(entry?.id) === targetProfileId);
      } else {
        profileVisible = profiles.length > 0;
      }
    } catch (error) {
      if (error?.status === 403) {
        const wrapped = new Error("Monitoring API key does not have admin:monitor:read access to user profiles");
        wrapped.status = 403;
        wrapped.code = "SILO_MONITORING_SCOPE_REQUIRED";
        throw wrapped;
      }
      if (error?.status === 404) {
        profileVisible = false;
      } else {
        throw error;
      }
    }
  }

  return {
    ok: true,
    serverId,
    accountId: targetAccountId,
    profileId: targetProfileId,
    profileVisible,
    userCount: users.length,
  };
}

export async function probeSiloMonitoringAccess(
  url,
  apiKey,
  { expectedServerId = "", accountId = "", profileId = "" } = {},
  opts = {},
) {
  try {
    await verifySiloMonitoringKey(url, apiKey, { expectedServerId, accountId, profileId }, opts);
    return true;
  } catch {
    return false;
  }
}

function makeSiloError(message, { status = 502, code = "SILO_HTTP_ERROR", retryable = false, siloPath = "" } = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.retryable = Boolean(retryable);
  if (siloPath) error.siloPath = siloPath;
  return error;
}

function sanitizeExportIdentity(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const keys = [
    "type",
    "kind",
    "title",
    "year",
    "imdb_id",
    "tmdb_id",
    "tvdb_id",
    "imdb",
    "tmdb",
    "tvdb",
    "series_id",
    "series_title",
    "series_imdb_id",
    "series_tmdb_id",
    "series_tvdb_id",
    "season_number",
    "episode_number",
    "season",
    "episode",
    "is_specials",
    "content_id",
    "library_id",
  ];
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== "") {
      out[key] = raw[key];
    }
  }
  const stableType = cleanString(raw.stable_type).toLowerCase();
  if (!out.type && (stableType === "movie" || stableType === "episode")) out.type = stableType;
  const providerIds = stableType === "episode" ? raw.series_provider_ids : raw.provider_ids;
  if (providerIds && typeof providerIds === "object") {
    for (const provider of ["imdb", "tmdb", "tvdb"]) {
      const field = stableType === "episode" ? `series_${provider}_id` : `${provider}_id`;
      const value = cleanString(providerIds[provider]);
      if (!out[field] && value) out[field] = value;
    }
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeSiloItemDescriptor(raw = {}, fallbackLibraryId = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const contentId = cleanString(raw.content_id ?? raw.contentId ?? raw.id);
  const type = cleanString(raw.type ?? raw.kind ?? raw.media_type);
  const kind = cleanString(raw.kind ?? raw.type ?? raw.media_type);
  const title = cleanString(raw.title ?? raw.name);
  const libraryId = cleanString(raw.library_id ?? raw.libraryId ?? fallbackLibraryId);
  const identity = sanitizeExportIdentity(raw.identity);
  const out = {
    content_id: contentId,
    type,
    ...(kind ? { kind } : {}),
    title,
    year: raw.year ?? null,
    tmdb_id: cleanString(raw.tmdb_id ?? raw.tmdbId ?? raw.tmdb ?? ""),
    tvdb_id: cleanString(raw.tvdb_id ?? raw.tvdbId ?? raw.tvdb ?? ""),
    imdb_id: cleanString(raw.imdb_id ?? raw.imdbId ?? raw.imdb ?? ""),
    series_id: cleanString(raw.series_id ?? raw.seriesId ?? ""),
    series_title: cleanString(raw.series_title ?? raw.seriesTitle ?? ""),
    series_tmdb_id: cleanString(raw.series_tmdb_id ?? raw.seriesTmdbId ?? ""),
    series_tvdb_id: cleanString(raw.series_tvdb_id ?? raw.seriesTvdbId ?? ""),
    series_imdb_id: cleanString(raw.series_imdb_id ?? raw.seriesImdbId ?? ""),
    season_number: raw.season_number ?? raw.seasonNumber ?? raw.season ?? null,
    episode_number: raw.episode_number ?? raw.episodeNumber ?? raw.episode ?? null,
    is_specials: Boolean(raw.is_specials ?? raw.isSpecials ?? false),
    library_id: libraryId,
    ...(fallbackLibraryId ? { libraryId } : {}),
    ...(identity ? { identity } : {}),
  };
  return out;
}

function sanitizeSiloHistoryRow(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = typeof raw.item === "string" || typeof raw.item === "number"
    ? cleanString(raw.item)
    : cleanString(raw.item?.content_id ?? raw.item?.id ?? raw.content_id ?? raw.contentId ?? "");
  const identity = sanitizeExportIdentity(raw.identity);
  return {
    item,
    watched_at: cleanString(raw.watched_at ?? raw.watchedAt ?? ""),
    duration_seconds: raw.duration_seconds ?? raw.durationSeconds ?? null,
    completed: raw.completed === true,
    source: cleanString(raw.source ?? ""),
    ...(identity ? { identity } : {}),
    progress_seconds: raw.progress_seconds ?? raw.progressSeconds ?? null,
    position_seconds: raw.position_seconds ?? raw.positionSeconds ?? null,
  };
}

async function readBoundedResponseText(response, maxBytes) {
  const contentLengthRaw = response?.headers?.get?.("content-length");
  if (contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== "") {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response?.body?.cancel?.().catch?.(() => {});
      throw makeSiloError("Silo profile export exceeds the maximum supported size.", {
        status: 413,
        code: "SILO_EXPORT_TOO_LARGE",
        retryable: false,
        siloPath: "/api/v2/profile/export",
      });
    }
  }

  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value || "");
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw makeSiloError("Silo profile export exceeds the maximum supported size.", {
            status: 413,
            code: "SILO_EXPORT_TOO_LARGE",
            retryable: false,
            siloPath: "/api/v2/profile/export",
          });
        }
        chunks.push(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    } finally {
      reader.releaseLock?.();
    }
    return { text: Buffer.concat(chunks, totalBytes).toString("utf8"), rawBytes: totalBytes };
  }

  if (typeof response?.arrayBuffer === "function") {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      throw makeSiloError("Silo profile export exceeds the maximum supported size.", {
        status: 413,
        code: "SILO_EXPORT_TOO_LARGE",
        retryable: false,
        siloPath: "/api/v2/profile/export",
      });
    }
    return { text: buf.toString("utf8"), rawBytes: buf.byteLength };
  }

  const text = typeof response?.text === "function" ? await response.text() : "";
  const rawBytes = Buffer.byteLength(text, "utf8");
  if (rawBytes > maxBytes) {
    throw makeSiloError("Silo profile export exceeds the maximum supported size.", {
      status: 413,
      code: "SILO_EXPORT_TOO_LARGE",
      retryable: false,
      siloPath: "/api/v2/profile/export",
    });
  }
  return { text, rawBytes };
}

export async function fetchSiloProfileExport(
  url,
  profileApiKey,
  {
    profileId = "",
    timeoutMs = 60_000,
    maxBytes = DEFAULT_SILO_EXPORT_MAX_BYTES,
    signal = null,
    fetchImpl = null,
    retryBusy = false,
    retryOnRateLimit = true,
  } = {},
) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(profileApiKey, "Silo API key");
  const byteLimit = Math.max(1024, Math.trunc(Number(maxBytes) || DEFAULT_SILO_EXPORT_MAX_BYTES));
  const fetcher = typeof fetchImpl === "function" ? fetchImpl : fetchWithTimeout;
  const exportPath = "/api/v2/profile/export";
  const requestUrl = buildSiloUrl(baseUrl, exportPath);
  const cleanProfileId = cleanString(profileId);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`,
    ...(cleanProfileId ? { "X-Profile-Id": cleanProfileId } : {}),
  };

  const lockKey = JSON.stringify([baseUrl, cleanProfileId]);
  return enqueueProfileExport(lockKey, async () => {
    const maxAttempts = (retryBusy || retryOnRateLimit) ? (SILO_RATE_LIMIT_MAX_RETRIES + 1) : 1;
    let response;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        response = await fetcher(requestUrl, {
          method: "GET",
          headers,
          timeoutMs: boundedFetchTimeoutMs(timeoutMs),
          lane: "sync",
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (error?.code && String(error.code).startsWith("SILO_")) throw error;
        const isTimeout = error?.name === "TimeoutError" || /timed?\s*out/i.test(String(error?.message || ""));
        throw makeSiloError("Silo profile export was interrupted before finishing. You can retry.", {
          status: isTimeout ? 504 : 502,
          code: "SILO_EXPORT_INTERRUPTED",
          retryable: true,
          siloPath: exportPath,
        });
      }
      const canRetry = (response?.status === 429 && retryOnRateLimit) || (response?.status === 409 && retryBusy);
      if (canRetry && attempt < maxAttempts) {
        await response?.body?.cancel?.().catch?.(() => {});
        noteOutboundRetry(requestUrl);
        const waitMs = retryAfterMs(response?.headers?.get?.("retry-after") || "", { fallbackMs: 350 * attempt, maximumMs: 30_000 });
        await sleepMs(waitMs, signal);
        continue;
      }
      break;
    }

  if (!response?.ok) {
    let parsedError = null;
    try {
      const { text } = await readBoundedResponseText(response, 64 * 1024);
      parsedError = text ? JSON.parse(text) : null;
    } catch {
      parsedError = null;
    }
    const detail = extractErrorDetail(parsedError);
    if (response.status === 409) {
      throw makeSiloError(detail || "Silo is busy preparing another export. Wait a moment and retry.", {
        status: 409,
        code: "SILO_EXPORT_BUSY",
        retryable: true,
        siloPath: exportPath,
      });
    }
    if (response.status === 413) {
      throw makeSiloError(detail || "Silo profile export exceeds the maximum supported size.", {
        status: 413,
        code: "SILO_EXPORT_TOO_LARGE",
        retryable: false,
        siloPath: exportPath,
      });
    }
    if (response.status === 401) {
      throw makeSiloError(detail || "Silo rejected the API key (invalid or revoked)", {
        status: 401,
        code: "SILO_UNAUTHORIZED",
        retryable: false,
        siloPath: exportPath,
      });
    }
    if (response.status === 403) {
      throw makeSiloError(detail || "Silo API key is missing required permissions for this endpoint", {
        status: 403,
        code: "SILO_FORBIDDEN",
        retryable: false,
        siloPath: exportPath,
      });
    }
    throw makeSiloError(detail || `Silo profile export failed with status ${response.status}`, {
      status: response.status || 502,
      code: "SILO_HTTP_ERROR",
      retryable: response.status >= 500 || response.status === 429,
      siloPath: exportPath,
    });
  }

  let bodyText = "";
  let rawBytes = 0;
  try {
    const readResult = await readBoundedResponseText(response, byteLimit);
    bodyText = readResult.text;
    rawBytes = readResult.rawBytes;
  } catch (error) {
    if (error?.code === "SILO_EXPORT_TOO_LARGE") throw error;
    const isTimeout = error?.name === "TimeoutError" || /timed?\s*out/i.test(String(error?.message || ""));
    throw makeSiloError("Silo profile export was interrupted before finishing. You can retry.", {
      status: isTimeout ? 504 : 502,
      code: "SILO_EXPORT_INTERRUPTED",
      retryable: true,
      siloPath: exportPath,
    });
  }

  let parsed = null;
  try {
    parsed = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    throw makeSiloError("Silo profile export was interrupted before finishing. You can retry.", {
      status: 502,
      code: "SILO_EXPORT_INTERRUPTED",
      retryable: true,
      siloPath: exportPath,
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw makeSiloError("Silo profile export was interrupted before finishing. You can retry.", {
      status: 502,
      code: "SILO_EXPORT_INTERRUPTED",
      retryable: true,
      siloPath: exportPath,
    });
  }

  // Privacy & memory protection: keep ONLY the minimal watch-history fields and
  // discard all unrelated profile/account/settings/device data immediately.
  const rawItems = Array.isArray(parsed?.data?.items)
    ? parsed.data.items
    : Array.isArray(parsed?.data?.watch_history?.items)
      ? parsed.data.watch_history.items
      : Array.isArray(parsed?.items)
        ? parsed.items
        : [];
  const rawHistory = Array.isArray(parsed?.data?.watch_history?.history)
    ? parsed.data.watch_history.history
    : Array.isArray(parsed?.watch_history?.history)
      ? parsed.watch_history.history
      : [];

  return {
    format: cleanString(parsed.format),
    version: parsed.version ?? null,
    exportedAt: cleanString(parsed.exported_at ?? parsed.exportedAt ?? ""),
    items: rawItems.map((entry) => sanitizeSiloItemDescriptor(entry)).filter(Boolean),
    history: rawHistory.map((row) => sanitizeSiloHistoryRow(row)).filter(Boolean),
    rawBytes,
  };
  });
}

export async function fetchSiloCatalogItems(
  url,
  profileApiKey,
  {
    libraryIds = [],
    profileId = "",
    limit = 200,
    maxPages = 200,
    timeoutMs = 20_000,
    isCancelled = null,
    fetchImpl = null,
  } = {},
) {
  const baseUrl = normalizeSiloBaseUrl(url);
  const key = requireApiKey(profileApiKey, "Silo API key");
  const cleanLibraryIds = [...new Set((Array.isArray(libraryIds) ? libraryIds : []).map(cleanString).filter(Boolean))];
  if (!cleanLibraryIds.length) return [];

  const pageSize = Number(limit) > 0 ? Math.max(1, Math.trunc(Number(limit))) : 0;
  const cancelCheck = typeof isCancelled === "function" ? isCancelled : (async () => false);
  const fetcher = typeof fetchImpl === "function" ? fetchImpl : fetchWithTimeout;
  const catalogItems = [];

  for (const libId of cleanLibraryIds) {
    if (await cancelCheck()) throw new Error("Silo request cancelled");
    const { items, nextCursor } = await fetchSiloPaged(baseUrl, key, {
      path: "/api/v2/catalog",
      query: { library_id: libId, ...(pageSize ? { limit: pageSize } : {}) },
      profileId,
      limit: 0,
      maxPages,
      timeoutMs,
      lane: "sync",
      isCancelled: cancelCheck,
      fetchImpl: fetcher,
    });
    // Anything picking one item must not take a list cut short at the page cap as complete.
    if (nextCursor) catalogItems.truncated = true;
    for (const rawItem of items) {
      const normalized = sanitizeSiloItemDescriptor(rawItem, libId);
      if (normalized) {
        normalized.libraryId = libId;
        catalogItems.push(normalized);
      }
    }
  }

  return catalogItems;
}
