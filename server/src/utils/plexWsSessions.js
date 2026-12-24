// WS-backed Now Playing / playback evidence for shared Plex servers.
//
// Shared Plex servers return HTTP 403 on `/status/sessions`, but
// `WS /:/websockets/notifications` accepts the shared user's token and delivers
// strictly user-scoped `playing` frames (`PlaySessionStateNotification`).
// We resolve item metadata via `/library/metadata/{ratingKey}` (5m cache per
// connection + ratingKey) and expose normalized live sessions matching
// liveSessions.js so Now Playing, progress tracking, and completion work even
// without `/status/sessions` access.
import { createPerUserState } from "./perUserState.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { decodeHtmlEntities, parsePlexMediaIds } from "./parsers.js";
import { withSeriesIdentity } from "./seriesIdentity.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { loadMediaConfig } from "./configStore.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { listActiveTenants, resolveAdminUserName } from "./tenancy.js";
import { runWithUserContext } from "./userContext.js";
import { DATA_DIR } from "../paths.js";

const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const METADATA_NEGATIVE_TTL_MS = 30 * 1000;
const DEFAULT_WS_SESSION_MAX_AGE_MS = 120_000;
const ACTIVE_PLAYING_STATES = new Set(["playing", "paused", "buffering"]);
const STOPPED_PLAYING_STATES = new Set(["stopped", "stop", "ended", "completed", "idle"]);

const wsSessionState = createPerUserState(() => ({
  sessions: new Map(),
  metadataCache: new Map(),
  noSessionsApiConnections: new Set(),
}));

function decodeRawFrame(raw) {
  if (raw && typeof raw === "object" && !(raw instanceof ArrayBuffer) && !ArrayBuffer.isView(raw) && !Buffer.isBuffer(raw)) {
    return raw;
  }
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (raw instanceof ArrayBuffer) {
    text = Buffer.from(raw).toString("utf8");
  } else if (ArrayBuffer.isView(raw)) {
    text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  } else {
    try {
      text = Buffer.from(raw).toString("utf8");
    } catch {
      return null;
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function cleanString(value = "") {
  return String(value ?? "").trim();
}

function indexNumberOrNull(value) {
  if (value == null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function formatEpisodeTitle(showTitle, season, episode) {
  const base = cleanString(showTitle || "Unknown Show") || "Unknown Show";
  const seasonText = Number.isFinite(Number(season)) ? String(Number(season)).padStart(2, "0") : "??";
  const episodeText = Number.isFinite(Number(episode)) ? String(Number(episode)).padStart(2, "0") : "??";
  return `${base} - S${seasonText}E${episodeText}`;
}

function flooredProgressPercent(offsetMs, durationMs) {
  if (!durationMs || durationMs <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((offsetMs / durationMs) * 10_000) / 100));
}

function plexPosterPath(metadata = {}, mediaType = "unknown") {
  const path = mediaType === "episode"
    ? metadata.grandparentThumb || metadata.parentThumb || metadata.thumb
    : metadata.thumb || metadata.grandparentThumb || metadata.parentThumb;
  return cleanString(path);
}

function plexTitleFromMetadata(metadata = {}, mediaType = "unknown") {
  if (mediaType === "episode") {
    return formatEpisodeTitle(
      decodeHtmlEntities(metadata.grandparentTitle || metadata.title),
      metadata.parentIndex,
      metadata.index,
    );
  }
  if (mediaType === "track") {
    const artist = decodeHtmlEntities(metadata.grandparentTitle || metadata.originalTitle || "");
    const title = decodeHtmlEntities(metadata.title || "Unknown Track");
    return artist ? `${artist} - ${title}` : title;
  }
  return decodeHtmlEntities(metadata.title) || "Unknown Movie";
}

function normalizedConnectionId(connectionConfig = {}) {
  return cleanString(connectionConfig?.connectionId || connectionConfig?.id || "legacy:plex") || "legacy:plex";
}

/**
 * Parse `NotificationContainer` when `type === "playing"` and return normalized
 * `PlaySessionStateNotification` entries.
 */
export function extractPlexPlayingNotifications(raw) {
  const payload = decodeRawFrame(raw);
  const container = payload?.NotificationContainer;
  if (!container || String(container.type || "").toLowerCase() !== "playing") return [];

  const rawEntries = container.PlaySessionStateNotification;
  const list = Array.isArray(rawEntries)
    ? rawEntries
    : rawEntries && typeof rawEntries === "object"
      ? [rawEntries]
      : [];

  const entries = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const ratingKey = cleanString(entry.ratingKey ?? entry.key ?? "").replace(/^\/library\/metadata\//, "");
    const state = cleanString(entry.state).toLowerCase();
    if (!ratingKey || !state) continue;
    const rawOffset = Number(entry.viewOffset ?? 0);
    entries.push({
      sessionKey: cleanString(entry.sessionKey),
      clientIdentifier: cleanString(entry.clientIdentifier ?? entry.machineIdentifier),
      ratingKey,
      viewOffset: Number.isFinite(rawOffset) && rawOffset > 0 ? Math.round(rawOffset) : 0,
      state,
      guid: cleanString(entry.guid),
      url: cleanString(entry.url),
    });
  }
  return entries;
}

export function markPlexConnectionNoSessionsApi(connectionId) {
  const id = cleanString(connectionId);
  if (!id) return;
  wsSessionState().noSessionsApiConnections.add(id);
}

export function clearPlexConnectionNoSessionsApi(connectionId) {
  const id = cleanString(connectionId);
  if (!id) return;
  wsSessionState().noSessionsApiConnections.delete(id);
}

export function plexConnectionUsesWsSessions(connectionConfig = {}) {
  if (!connectionConfig || typeof connectionConfig !== "object") return false;
  if (connectionConfig.serverOwned === false) return true;
  const id = cleanString(connectionConfig.connectionId || connectionConfig.id);
  if (!id) return false;
  return wsSessionState().noSessionsApiConnections.has(id);
}

async function resolveCachedPlexMetadata(connectionConfig, connectionId, ratingKey, { fetchMetadata, now }) {
  const state = wsSessionState();
  const cacheKey = `${connectionId}:${ratingKey}`;
  const cached = state.metadataCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.metadata;
  }

  const fetcher = typeof fetchMetadata === "function"
    ? fetchMetadata
    : (cfg, key) => fetchPlexMetadataItem(cfg, key, { lane: "interactive" });
  let metadata = null;
  try {
    metadata = await fetcher(connectionConfig, ratingKey);
  } catch {
    metadata = null;
  }
  if (!metadata && cached?.metadata && typeof cached.metadata === "object") {
    state.metadataCache.set(cacheKey, {
      metadata: cached.metadata,
      expiresAt: now + METADATA_NEGATIVE_TTL_MS,
    });
    return cached.metadata;
  }
  state.metadataCache.set(cacheKey, {
    metadata,
    expiresAt: now + (metadata ? METADATA_CACHE_TTL_MS : METADATA_NEGATIVE_TTL_MS),
  });
  return metadata;
}

/**
 * Record one `PlaySessionStateNotification` entry for a Plex connection.
 * Active frames (`playing`/`paused`/`buffering`) populate the WS session map
 * with cached metadata; `stopped` frames remove the session and return
 * `{ stopped: true }` so the listener can poke the live session poller.
 */
export async function recordPlexWsPlayingFrame(
  connectionConfig,
  notification,
  { fetchMetadata = null, now = Date.now(), config = null } = {},
) {
  if (!connectionConfig || !notification) return { ignored: true };
  const timestamp = Number(now) || Date.now();
  const connectionId = normalizedConnectionId(connectionConfig);
  const ratingKey = cleanString(notification.ratingKey).replace(/^\/library\/metadata\//, "");
  const state = cleanString(notification.state).toLowerCase();
  const sessionId = cleanString(notification.clientIdentifier || notification.sessionKey || ratingKey);
  if (!ratingKey || !state) return { ignored: true };

  const store = wsSessionState();
  const key = `${connectionId}:${sessionId}:${ratingKey}`;

  if (STOPPED_PLAYING_STATES.has(state)) {
    let removed = store.sessions.delete(key);
    // Also prune any entry for the same connection+ratingKey whose sessionId matched either identifier.
    if (!removed) {
      const altIds = new Set([cleanString(notification.clientIdentifier), cleanString(notification.sessionKey)].filter(Boolean));
      for (const [existingKey, existing] of store.sessions.entries()) {
        if (existing.connectionId !== connectionId || existing.mediaId !== ratingKey) continue;
        if (!altIds.size || altIds.has(existing.sessionId)) {
          store.sessions.delete(existingKey);
          removed = true;
        }
      }
    }
    return { stopped: true, removed, key, connectionId, ratingKey };
  }

  if (!ACTIVE_PLAYING_STATES.has(state)) {
    return { ignored: true };
  }

  const metadata = await resolveCachedPlexMetadata(connectionConfig, connectionId, ratingKey, {
    fetchMetadata,
    now: timestamp,
  });
  if (!metadata || typeof metadata !== "object") {
    const existing = store.sessions.get(key);
    if (existing) {
      existing.updatedAt = timestamp;
      const offsetMs = Math.max(0, Math.round(Number(notification.viewOffset || 0) || 0));
      if (offsetMs > 0) {
        existing.offsetMs = offsetMs;
        existing.positionMs = offsetMs;
        if (existing.durationMs > 0) {
          const progress = flooredProgressPercent(offsetMs, existing.durationMs);
          existing.progress = progress;
          existing.progressPercent = progress;
        }
      }
      existing.playbackState = state === "paused" ? "paused" : "playing";
      existing.paused = state === "paused";
      store.sessions.set(key, existing);
      return { stopped: false, session: existing, key, connectionId, ratingKey, metadataStale: true };
    }
    return { ignored: true, reason: "metadata_unavailable" };
  }

  const mediaType = cleanString(metadata.type).toLowerCase();
  if (!["movie", "episode", "track"].includes(mediaType)) {
    return { ignored: true, reason: "unsupported_type" };
  }

  const offsetMs = Math.max(0, Math.round(Number(notification.viewOffset || 0) || 0));
  const durationMs = Math.max(0, Math.round(Number(metadata.duration || 0) || 0));
  const progress = flooredProgressPercent(offsetMs, durationMs);
  const season = indexNumberOrNull(metadata.parentIndex);
  const episode = indexNumberOrNull(metadata.index);
  const title = plexTitleFromMetadata(metadata, mediaType);
  const seriesItemId = mediaType === "episode" ? cleanString(metadata.grandparentRatingKey) : "";
  const serverId = cleanString(connectionConfig.serverId);
  const serverName = cleanString(connectionConfig.serverName);
  const parsedIds = parsePlexMediaIds(metadata, mediaType);

  let resolvedIds = parsedIds;
  if (mediaType === "episode" && seriesItemId) {
    const hydrated = await withSeriesIdentity(
      {
        title,
        type: "episode",
        source: "plex",
        season,
        episode,
        seriesItemId,
        ids: parsedIds,
        sourceConnectionId: connectionId,
        sourceServerId: serverId,
      },
      config || { plex: connectionConfig },
      { connectionId, serverId, providerConfig: connectionConfig },
    ).catch(() => null);
    if (hydrated?.ids) resolvedIds = hydrated.ids;
  }

  const isLegacy = connectionId.toLowerCase() === "legacy:plex";
  const baseSession = {
    source: "plex",
    connectionId,
    sourceConnectionId: isLegacy ? "" : connectionId,
    serverId,
    sourceServerId: serverId,
    serverName,
    sessionId,
    mediaId: ratingKey,
    itemId: ratingKey,
    librarySectionId: cleanString(metadata.librarySectionID ?? metadata.librarySectionId),
    rawType: cleanString(metadata.type),
    title,
    type: mediaType,
    mediaType,
    offsetMs,
    positionMs: offsetMs,
    durationMs,
    progress,
    progressPercent: progress,
    playbackState: state === "paused" ? "paused" : "playing",
    paused: state === "paused",
    season,
    episode,
    episodeTitle: mediaType === "episode" ? decodeHtmlEntities(metadata.title || "") : "",
    seriesItemId,
    posterUrl: plexPosterPath(metadata, mediaType),
    ids: resolvedIds,
    mediaIds: resolvedIds,
    client: {
      deviceName: "",
      userName: cleanString(connectionConfig.username || connectionConfig.remoteUsername),
      userId: cleanString(connectionConfig.remoteUserId),
      userIdSource: "ws",
    },
    wsBacked: true,
    updatedAt: timestamp,
  };
  const session = attachNativeProviderItemId(baseSession, "plex", ratingKey, {
    connectionId: isLegacy ? "" : connectionId,
    serverId,
  });

  store.sessions.set(key, session);
  return { stopped: false, session, key, connectionId, ratingKey };
}

export async function handlePlexWsPlayingFrames(
  entries = [],
  connectionConfig = null,
  { fetchMetadata = null, now = Date.now(), config = null, onActivity = null } = {},
) {
  if (!Array.isArray(entries) || !entries.length || !connectionConfig) return [];
  const results = [];
  let shouldPoke = false;
  for (const entry of entries) {
    const result = await recordPlexWsPlayingFrame(connectionConfig, entry, { fetchMetadata, now, config })
      .catch(() => ({ ignored: true }));
    results.push(result);
    if (result?.stopped || result?.session) shouldPoke = true;
  }
  if (shouldPoke && typeof onActivity === "function") {
    try {
      onActivity(connectionConfig);
    } catch {
      /* ignore */
    }
  }
  return results;
}

export function getPlexWsSessionsForConnection(connectionId = "", { now = Date.now(), maxAgeMs = DEFAULT_WS_SESSION_MAX_AGE_MS } = {}) {
  const store = wsSessionState();
  const currentNow = Number(now) || Date.now();
  const limit = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0 ? Number(maxAgeMs) : DEFAULT_WS_SESSION_MAX_AGE_MS;
  const filterId = cleanString(connectionId);
  const active = [];

  for (const [key, session] of store.sessions.entries()) {
    if (currentNow - Number(session.updatedAt || 0) > limit) {
      store.sessions.delete(key);
      continue;
    }
    if (!filterId || session.connectionId === filterId) {
      active.push(session);
    }
  }
  return active;
}

export function clearPlexWsSessions(connectionId = "") {
  const store = wsSessionState();
  const filterId = cleanString(connectionId);
  if (!filterId) {
    store.sessions.clear();
    return;
  }
  for (const [key, session] of store.sessions.entries()) {
    if (session.connectionId === filterId) store.sessions.delete(key);
  }
}

export function resetPlexWsSessionsState() {
  const store = wsSessionState();
  store.sessions.clear();
  store.metadataCache.clear();
  store.noSessionsApiConnections.clear();
}

/**
 * Collect all enabled Plex connections across the admin account and all active
 * tenants for the per-connection notification listener and adaptive poller pools.
 */
export async function collectAllTenantPlexConfigs() {
  const tenants = [
    { name: resolveAdminUserName(), role: "admin", dataDir: DATA_DIR },
    ...listActiveTenants(),
  ];
  const entries = [];
  for (const tenant of tenants) {
    try {
      const tenantEntries = await runWithUserContext(tenant, async () => {
        const config = await loadMediaConfig();
        const connections = listEffectiveServerConnections(config, { provider: "plex" });
        const libraryMonitoringEnforced = Boolean(config?.libraryMonitoring);
        return connections.map((conn) => {
          const selectionKey = config?.connections?.[conn.connectionId] ? conn.connectionId : "plex";
          const selection = getProviderLibrarySelection(config, selectionKey);
          return {
            ...conn,
            key: `${tenant.name}:${conn.connectionId}`,
            tenant,
            libraryMonitoringEnforced: Boolean(libraryMonitoringEnforced || conn.libraryMonitoringEnforced),
            monitoredLibraryIds: selection.selectedIds,
            monitoredLibraryRevision: selection.revision,
            monitoredLibraryServerId: selection.serverId,
          };
        });
      });
      entries.push(...tenantEntries);
    } catch {
      // Isolate per-tenant config load errors so sibling tenants stay connected.
    }
  }
  return entries;
}
