// Per-connection Plex URI candidate caching, failover on network/TLS failure,
// and periodic plex.tv/api/v2/resources URI refresh + relay-to-direct promotion.
import { db, parseJson, toJson } from "../db.js";
import { assertSafeOutboundUrl, fetchWithTimeout, normalizeHttpUrl, sameServerUrl } from "./outbound.js";
import { moveOutboundServer } from "./outboundGovernor.js";
import { createPerUserState } from "./perUserState.js";
import { plexClientHeaders } from "./plexAuth.js";
import { getActiveDataDir } from "./userContext.js";

const RUNTIME_ID = "main";
export const PLEX_URI_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
export const PLEX_RELAY_URI_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
export const PLEX_FAILOVER_CACHE_STALE_MS = 15 * 60 * 1000;
const FAILED_URI_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MAX_FAILOVER_PROBES = 5;

const selectRuntimeStmt = db.prepare("SELECT data FROM runtime_state WHERE id = ?");
const upsertRuntimeStmt = db.prepare(`
  INSERT INTO runtime_state (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);

const perUserUriCache = createPerUserState(() => ({
  entries: new Map(),
  failedUntil: new Map(),
  loadedFromDb: false,
}));

// Registered by plexTokenManager.js at load time to avoid circular static imports.
let accountTokenProvider = null;

export function registerPlexAccountTokenProvider(providerFn) {
  accountTokenProvider = typeof providerFn === "function" ? providerFn : null;
}

async function resolveAccountToken(options = {}) {
  if (typeof options.getAccountToken === "function") {
    return options.getAccountToken(options);
  }
  if (accountTokenProvider) {
    return accountTokenProvider({ connectionId: options.connectionId, force: Boolean(options.force), vaultOptions: options.vaultOptions });
  }
  const mod = await import("./plexTokenManager.js");
  return mod.getValidPlexToken({ connectionId: options.connectionId, force: Boolean(options.force), vaultOptions: options.vaultOptions });
}

function truthyFlag(value) {
  return value === true || value === 1 || value === "1" || String(value || "").toLowerCase() === "true";
}

export function normalizePlexConnectionCandidate(raw) {
  const input = typeof raw === "string" ? { uri: raw } : (raw && typeof raw === "object" ? raw : null);
  if (!input?.uri) return null;
  let uri;
  let parsed;
  try {
    uri = normalizeHttpUrl(input.uri, { label: "Plex server URL" });
    if (!uri) return null;
    parsed = assertSafeOutboundUrl(uri, { label: "Plex server URL" });
  } catch {
    return null;
  }
  const protocol = String(input.protocol || parsed.protocol.replace(":", "")).trim().toLowerCase() === "https" ? "https" : "http";
  const local = truthyFlag(input.local);
  const relay = truthyFlag(input.relay);
  const address = String(input.address || parsed.hostname || "").trim();
  const port = Number(input.port || parsed.port || (protocol === "https" ? 443 : 80)) || (protocol === "https" ? 443 : 80);
  return { uri, local, relay, protocol, address, port };
}

// Direct local HTTPS -> direct remote HTTPS -> direct local HTTP -> direct remote HTTP -> Plex Relay (HTTPS/HTTP) last.
export function rankPlexConnectionCandidate(candidate = {}) {
  const isHttps = String(candidate.protocol || "").toLowerCase() === "https" || String(candidate.uri || "").startsWith("https:");
  if (candidate.relay) return isHttps ? 4 : 5;
  if (candidate.local) return isHttps ? 0 : 2;
  return isHttps ? 1 : 3;
}

export function sortPlexConnectionCandidates(rawConnections = []) {
  const byUri = new Map();
  for (const raw of Array.isArray(rawConnections) ? rawConnections : []) {
    const normalized = normalizePlexConnectionCandidate(raw);
    if (!normalized) continue;
    const key = normalized.uri.toLowerCase();
    const existing = byUri.get(key);
    if (!existing || rankPlexConnectionCandidate(normalized) < rankPlexConnectionCandidate(existing)) {
      byUri.set(key, normalized);
    }
  }
  return [...byUri.values()].sort((a, b) => rankPlexConnectionCandidate(a) - rankPlexConnectionCandidate(b));
}

function hydrateCacheFromRuntimeState(state) {
  if (state.loadedFromDb) return;
  state.loadedFromDb = true;
  try {
    const runtime = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
    const stored = runtime?.plexConnectionUris;
    if (!stored || typeof stored !== "object") return;
    for (const [connectionId, rawEntry] of Object.entries(stored)) {
      if (!connectionId || !rawEntry || typeof rawEntry !== "object") continue;
      const candidates = sortPlexConnectionCandidates(rawEntry.candidates || []);
      state.entries.set(connectionId, {
        serverId: String(rawEntry.serverId || ""),
        refreshedAt: Number(rawEntry.refreshedAt || 0) || 0,
        candidates,
      });
    }
  } catch {
    // Ignore when runtime_state is not yet initialized (e.g. unit test stubs).
  }
}

function persistCacheEntry(connectionId, entry) {
  try {
    db.transaction(() => {
      const current = parseJson(selectRuntimeStmt.get(RUNTIME_ID)?.data, {}) || {};
      const existingMap = current?.plexConnectionUris && typeof current.plexConnectionUris === "object"
        ? { ...current.plexConnectionUris }
        : {};
      existingMap[connectionId] = {
        serverId: entry.serverId || "",
        refreshedAt: Number(entry.refreshedAt || 0) || 0,
        candidates: entry.candidates || [],
      };
      const now = Date.now();
      upsertRuntimeStmt.run(RUNTIME_ID, toJson({ ...current, plexConnectionUris: existingMap, updatedAt: now }), now);
    }).immediate();
  } catch {
    // Persistence is best-effort; in-memory cache still serves the current process.
  }
}

function activePlexRowById(connectionId) {
  const id = String(connectionId || "").trim();
  if (!id) return null;
  try {
    return db.prepare("SELECT * FROM media_connections WHERE id=? AND provider='plex' AND status IN ('connected','reauth_required') LIMIT 1").get(id);
  } catch {
    return null;
  }
}

function plexDeviceForRow(row) {
  const device = db.prepare("SELECT * FROM media_auth_devices WHERE id=? AND provider='plex' AND retired_at IS NULL").get(row.auth_device_id);
  if (!device) throw new Error("Active Plex device identity is unavailable");
  return {
    id: device.id,
    deviceIdentifier: device.device_identifier,
    deviceName: device.device_name,
    publicJwk: device.public_jwk ? JSON.parse(device.public_jwk) : null,
  };
}

function persistConnectionBaseUrl(connectionId, nextBaseUrl) {
  const normalized = normalizeHttpUrl(nextBaseUrl, { label: "Plex server URL" });
  assertSafeOutboundUrl(normalized, { label: "Plex server URL" });
  try {
    const row = db.prepare("SELECT base_url FROM media_connections WHERE id=? AND provider='plex'").get(String(connectionId));
    // The server keeps its own pacing on the new address.
    if (row?.base_url) moveOutboundServer(getActiveDataDir(), row.base_url, normalized);
    db.prepare("UPDATE media_connections SET base_url=?, updated_at=? WHERE id=? AND provider='plex'").run(normalized, Date.now(), String(connectionId));
  } catch {
    // Best-effort DB update (e.g. in-memory test configs without a DB row).
  }
  return normalized;
}

export function rememberPlexResourceConnections(connectionId, serverResource, { now = Date.now(), persist = true } = {}) {
  const id = String(connectionId || "").trim();
  if (!id || !serverResource || typeof serverResource !== "object") return [];
  const state = perUserUriCache();
  hydrateCacheFromRuntimeState(state);
  const rawConnections = serverResource.connections || serverResource.Connection || [];
  const candidates = sortPlexConnectionCandidates(rawConnections);
  const entry = {
    serverId: String(serverResource.clientIdentifier || serverResource.machineIdentifier || ""),
    refreshedAt: Number(now) || Date.now(),
    candidates,
  };
  state.entries.set(id, entry);
  if (persist) persistCacheEntry(id, entry);
  return candidates;
}

export function getCachedPlexConnectionUris(connectionId) {
  const id = String(connectionId || "").trim();
  if (!id) return null;
  const state = perUserUriCache();
  hydrateCacheFromRuntimeState(state);
  return state.entries.get(id) || null;
}

export function isPlexRelayUri(connectionId, currentBaseUrl = "") {
  const baseUrl = String(currentBaseUrl || "").trim();
  if (!baseUrl) return false;
  const entry = connectionId ? getCachedPlexConnectionUris(connectionId) : null;
  if (entry?.candidates?.length) {
    const matched = entry.candidates.find((candidate) => sameServerUrl(candidate.uri, baseUrl));
    if (matched) return Boolean(matched.relay);
  }
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith(".plex.direct")) return false;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return port === "443" || port === "8443" || host.includes("relay");
  } catch {
    return false;
  }
}

export function isPlexUriRefreshDue(connectionId, { now = Date.now(), currentBaseUrl = "" } = {}) {
  const id = String(connectionId || "").trim();
  if (!id) return false;
  const entry = getCachedPlexConnectionUris(id);
  if (!entry || !entry.refreshedAt) return true;
  const resolvedBaseUrl = currentBaseUrl || activePlexRowById(id)?.base_url || "";
  const interval = isPlexRelayUri(id, resolvedBaseUrl)
    ? PLEX_RELAY_URI_REFRESH_INTERVAL_MS
    : PLEX_URI_REFRESH_INTERVAL_MS;
  return (Number(now) || Date.now()) - Number(entry.refreshedAt || 0) >= interval;
}

async function probePlexIdentity(baseUrl, { token = "", clientIdentifier = "", expectedServerId = "", fetchImpl = fetchWithTimeout, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
  try {
    const safeBase = assertSafeOutboundUrl(normalizeHttpUrl(baseUrl, { label: "Plex server URL" }), { label: "Plex server URL" })
      .toString()
      .replace(/\/+$/, "");
    const headers = { Accept: "application/json" };
    if (token) headers["X-Plex-Token"] = String(token);
    if (clientIdentifier) headers["X-Plex-Client-Identifier"] = String(clientIdentifier);
    const response = await fetchImpl(`${safeBase}/identity`, { headers, lane: "sync" }, timeoutMs);
    if (!response?.ok) return false;
    if (expectedServerId) {
      const body = await response.json().catch(() => null);
      const actual = String(body?.MediaContainer?.machineIdentifier || body?.machineIdentifier || "").trim();
      if (actual && actual !== String(expectedServerId)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function failedKey(connectionId, uri) {
  return `${String(connectionId || "").trim()}|${String(uri || "").trim().replace(/\/+$/, "").toLowerCase()}`;
}

export function markPlexUriFailed(connectionId, failedUrl, { now = Date.now(), cooldownMs = FAILED_URI_COOLDOWN_MS } = {}) {
  const id = String(connectionId || "").trim();
  if (!id || !failedUrl) return;
  const state = perUserUriCache();
  state.failedUntil.set(failedKey(id, failedUrl), (Number(now) || Date.now()) + cooldownMs);
}

export async function refreshPlexConnectionUris({
  connectionId = "",
  fetchImpl = fetchWithTimeout,
  force = false,
  now = Date.now(),
  getAccountToken = null,
  vaultOptions = {},
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const targetRow = connectionId
    ? activePlexRowById(connectionId)
    : db.prepare("SELECT * FROM media_connections WHERE provider='plex' AND status IN ('connected','reauth_required') ORDER BY COALESCE(server_owned, 1) DESC, updated_at DESC LIMIT 1").get();
  if (!targetRow) return { refreshed: [], promoted: [] };

  const siblingRows = targetRow.remote_user_id
    ? db.prepare("SELECT * FROM media_connections WHERE provider='plex' AND remote_user_id=? AND status IN ('connected','reauth_required') ORDER BY COALESCE(server_owned, 1) DESC, created_at ASC").all(targetRow.remote_user_id)
    : [targetRow];

  if (!force && !siblingRows.some((row) => isPlexUriRefreshDue(row.id, { now, currentBaseUrl: row.base_url }))) {
    return { refreshed: [], promoted: [], skipped: true };
  }

  const device = plexDeviceForRow(targetRow);
  let accountToken = await resolveAccountToken({ connectionId: targetRow.id, force: false, getAccountToken, vaultOptions });
  const request = () => fetchImpl("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", {
    headers: plexClientHeaders(device, { token: accountToken }),
    lane: "sync",
  });
  let response = await request();
  if (response.status === 401) {
    accountToken = await resolveAccountToken({ connectionId: targetRow.id, force: true, getAccountToken, vaultOptions });
    response = await request();
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Plex resource URI refresh failed with HTTP ${response.status}`), { status: response.status });
  }
  const body = await response.json();
  const resources = Array.isArray(body) ? body : body?.MediaContainer?.Device || [];

  const refreshed = [];
  const promoted = [];
  for (const row of siblingRows) {
    const match = resources.find((item) => String(item.clientIdentifier || item.machineIdentifier || "") === String(row.server_id));
    if (!match) continue;
    const candidates = rememberPlexResourceConnections(row.id, match, { now });
    if (row.server_owned == null && typeof match.owned === "boolean") {
      db.prepare("UPDATE media_connections SET server_owned=? WHERE id=?").run(match.owned ? 1 : 0, row.id);
    }
    refreshed.push(row.id);

    // If currently on a relay URI and a direct URI now responds to /identity, promote it.
    if (isPlexRelayUri(row.id, row.base_url)) {
      const directCandidates = candidates.filter((candidate) => !candidate.relay && !sameServerUrl(candidate.uri, row.base_url));
      for (const candidate of directCandidates.slice(0, MAX_FAILOVER_PROBES)) {
        const ok = await probePlexIdentity(candidate.uri, {
          clientIdentifier: device.deviceIdentifier,
          expectedServerId: row.server_id,
          fetchImpl,
          timeoutMs: probeTimeoutMs,
        });
        if (!ok) continue;
        const promotedUrl = persistConnectionBaseUrl(row.id, candidate.uri);
        perUserUriCache().failedUntil.delete(failedKey(row.id, promotedUrl));
        promoted.push({ connectionId: row.id, from: row.base_url, to: promotedUrl });
        break;
      }
    }
  }

  return { refreshed, promoted };
}

export async function failoverPlexBaseUrl(config, failedUrl, {
  fetchImpl = fetchWithTimeout,
  now = Date.now(),
  getAccountToken = null,
  vaultOptions = {},
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const connectionId = String(config?.connectionId || "").trim();
  if (!connectionId) return null;
  const currentTime = Number(now) || Date.now();
  const failed = String(failedUrl || config?.baseUrl || "").trim();
  if (failed) markPlexUriFailed(connectionId, failed, { now: currentTime });

  let entry = getCachedPlexConnectionUris(connectionId);
  if (!entry?.candidates?.length || currentTime - Number(entry.refreshedAt || 0) > PLEX_FAILOVER_CACHE_STALE_MS) {
    await refreshPlexConnectionUris({
      connectionId,
      fetchImpl,
      force: true,
      now: currentTime,
      getAccountToken,
      vaultOptions,
      probeTimeoutMs,
    }).catch(() => null);
    entry = getCachedPlexConnectionUris(connectionId);
  }
  const candidates = entry?.candidates || [];
  if (!candidates.length) return null;

  const state = perUserUriCache();
  const expectedServerId = String(config?.serverId || entry?.serverId || "").trim();
  const eligible = candidates.filter((candidate) => {
    if (failed && sameServerUrl(candidate.uri, failed)) return false;
    const blockedUntil = Number(state.failedUntil.get(failedKey(connectionId, candidate.uri)) || 0);
    return blockedUntil <= currentTime;
  });

  for (const candidate of eligible.slice(0, MAX_FAILOVER_PROBES)) {
    const ok = await probePlexIdentity(candidate.uri, {
      token: config?.token || "",
      clientIdentifier: config?.clientIdentifier || "",
      expectedServerId,
      fetchImpl,
      timeoutMs: probeTimeoutMs,
    });
    if (!ok) {
      markPlexUriFailed(connectionId, candidate.uri, { now: currentTime });
      continue;
    }
    state.failedUntil.delete(failedKey(connectionId, candidate.uri));
    const nextBaseUrl = persistConnectionBaseUrl(connectionId, candidate.uri);
    if (config && typeof config === "object") config.baseUrl = nextBaseUrl;
    return nextBaseUrl;
  }

  return null;
}

export async function refreshDuePlexConnectionUris({
  fetchImpl = fetchWithTimeout,
  now = Date.now(),
  getAccountToken = null,
  vaultOptions = {},
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const rows = db.prepare("SELECT * FROM media_connections WHERE provider='plex' AND status IN ('connected','reauth_required') ORDER BY COALESCE(server_owned, 1) DESC, created_at ASC").all();
  const groups = new Map();
  for (const row of rows) {
    const key = String(row.remote_user_id || row.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const refreshed = [];
  const promoted = [];
  const errors = [];
  for (const groupRows of groups.values()) {
    const due = groupRows.some((row) => isPlexUriRefreshDue(row.id, { now, currentBaseUrl: row.base_url }));
    if (!due) continue;
    try {
      const result = await refreshPlexConnectionUris({
        connectionId: groupRows[0].id,
        fetchImpl,
        force: true,
        now,
        getAccountToken,
        vaultOptions,
        probeTimeoutMs,
      });
      refreshed.push(...(result.refreshed || []));
      promoted.push(...(result.promoted || []));
    } catch (error) {
      errors.push({ connectionId: groupRows[0].id, error });
    }
  }
  return { refreshed, promoted, errors };
}

export function resetPlexConnectionFailoverState() {
  const state = perUserUriCache();
  state.entries.clear();
  state.failedUntil.clear();
  state.loadedFromDb = false;
}
