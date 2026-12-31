// Per-connection normalization, runtime hydration, redaction, and lookup helpers.
// Keeps multi-server connection logic out of configStore.js while preserving
// 100% backwards compatibility with legacy config.plex/emby/jellyfin sections.
import { SYNC_STATE_TYPES, normalizeSyncRoles, normalizeAuthority, serverSyncRoles } from "./syncRoles.js";
import { normalizeLibraryMonitoringProvider } from "./librarySelection.js";
import { normalizePlexHistoricalWatchedSync, plexHistoricalWatchedSyncDefault } from "./tuning.js";
import { plexRolesByConnectionId } from "./plexAccountLayout.js";
import { SILO_CAPABILITIES } from "./siloClient.js";
import { pacingChoice, pacingProfile } from "./outboundGovernor.js";

export const MEDIA_PROVIDERS = Object.freeze(["plex", "emby", "jellyfin", "silo"]);
export const PACING_PROFILES = Object.freeze(["gentle", "standard", "fast"]);
export const UP_NEXT_MIRROR_PROVIDERS = Object.freeze(["plex", "emby", "jellyfin"]);
export const RATING_SYNC_DIRECTIONS = Object.freeze(["off", "send", "receive", "bidirectional"]);

const DEFAULT_SERVER_CAPABILITIES = Object.freeze({
  watchedSync: true,
  playlists: true,
  episodeRatings: true,
  movieRatings: true,
  showRatings: true,
  watchlist: false,
  webhooks: true,
  historicalWatchedSync: false,
  supportsMonitoringKey: false,
  supportsMultiProfilePerServer: false,
});

export const PROVIDER_CAPABILITIES = Object.freeze({
  plex: Object.freeze({ ...DEFAULT_SERVER_CAPABILITIES, watchlist: true, historicalWatchedSync: true }),
  emby: Object.freeze({ ...DEFAULT_SERVER_CAPABILITIES }),
  jellyfin: Object.freeze({ ...DEFAULT_SERVER_CAPABILITIES }),
  silo: SILO_CAPABILITIES,
});

export function providerCapabilities(provider = "") {
  const normalized = cleanString(provider).toLowerCase();
  return PROVIDER_CAPABILITIES[normalized] || null;
}

export function providerSupportsWatchedSync(provider = "") {
  return Boolean(providerCapabilities(provider)?.watchedSync);
}

function cleanString(value = "") {
  return String(value ?? "").trim();
}

function normalizeProvider(value = "") {
  const provider = cleanString(value).toLowerCase();
  return MEDIA_PROVIDERS.includes(provider) ? provider : "";
}

function normalizeNullableBoolean(value) {
  return typeof value === "boolean" ? value : null;
}

function normalizeConnectionPacing(raw = {}) {
  const pacing = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const profile = PACING_PROFILES.includes(cleanString(pacing.profile))
    ? cleanString(pacing.profile)
    : null;
  const fastLocal = normalizeNullableBoolean(pacing.fastLocal);
  return { profile, fastLocal };
}

function normalizeConnectionRatingSync(value) {
  const mode = cleanString(value).toLowerCase();
  return RATING_SYNC_DIRECTIONS.includes(mode) ? mode : null;
}

function hasPersistedLibrarySelection(raw = null) {
  if (!raw || typeof raw !== "object") return false;
  const normalized = normalizeLibraryMonitoringProvider(raw);
  return normalized.selectedIds.length > 0 || Boolean(normalized.revision > 0 && normalized.serverId);
}

/**
 * Normalize a single persisted per-connection config entry.
 * Never persists runtime credentials or secret fields.
 */
export function normalizeConnectionEntry(raw = {}, { providerHint = "", serverOwned = null, connectionIdHint = "" } = {}) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const connectionId = cleanString(input.connectionId || connectionIdHint || input.id);
  const provider = normalizeProvider(input.provider || providerHint);
  const resolvedServerOwned = typeof input.serverOwned === "boolean"
    ? input.serverOwned
    : (typeof serverOwned === "boolean" ? serverOwned : null);

  const monitoringViaPrimaryKey = provider === "silo" && Boolean(input.monitoringViaPrimaryKey);
  const hasSeparateMonitoringKey = provider === "silo"
    && Boolean(input.hasSeparateMonitoringKey ?? (input.hasMonitoringKey && !monitoringViaPrimaryKey));
  const allowedLibraryIds = provider === "silo" && Array.isArray(input.allowedLibraryIds)
    ? [...new Set(input.allowedLibraryIds.map(cleanString).filter(Boolean))]
    : [];
  const libraryRestrictionsEnabled = provider === "silo" && Boolean(input.libraryRestrictionsEnabled);
  const siloMeta = provider === "silo"
    ? {
        accountId: cleanString(input.accountId),
        siloHouseholdLink: input.siloHouseholdLink === true,
        siloAdminConnectionId: cleanString(input.siloAdminConnectionId),
        ...(typeof input.siloLinkedConnectionOwned === "boolean" ? { siloLinkedConnectionOwned: input.siloLinkedConnectionOwned } : {}),
        profileId: cleanString(input.profileId || input.remoteUserId),
        profileName: cleanString(input.profileName || input.remoteUsername),
        serverVersion: cleanString(input.serverVersion),
        apiMajor: Number.isFinite(Number(input.apiMajor)) && Number(input.apiMajor) > 0 ? Math.trunc(Number(input.apiMajor)) : null,
        hasMonitoringKey: Boolean(hasSeparateMonitoringKey || monitoringViaPrimaryKey),
        hasSeparateMonitoringKey,
        monitoringViaPrimaryKey,
        libraryRestrictionsEnabled,
        allowedLibraryIds,
      }
    : null;

  return {
    connectionId,
    provider,
    serverId: cleanString(input.serverId),
    serverName: cleanString(input.serverName),
    serverOwned: resolvedServerOwned,
    disabled: Boolean(input.disabled),
    sync: normalizeSyncRoles(input.sync || {}),
    pacing: normalizeConnectionPacing(input.pacing),
    historicalWatchedSync: normalizeNullableBoolean(input.historicalWatchedSync),
    seerrInclude: typeof input.seerrInclude === "boolean"
      ? input.seerrInclude
      : (resolvedServerOwned === false ? false : true),
    upNextMirror: normalizeNullableBoolean(input.upNextMirror),
    ratingSync: normalizeConnectionRatingSync(input.ratingSync),
    libraryMonitoring: input.libraryMonitoring && typeof input.libraryMonitoring === "object"
      ? normalizeLibraryMonitoringProvider(input.libraryMonitoring)
      : null,
    forceSyncEnabled: typeof input.forceSyncEnabled === "boolean" ? input.forceSyncEnabled : true,
    ...(siloMeta || {}),
  };
}

/**
 * Normalize a connections map keyed by connectionId.
 */
export function normalizeConnectionsMap(rawConnections = {}) {
  if (!rawConnections || typeof rawConnections !== "object" || Array.isArray(rawConnections)) return {};
  const result = {};
  for (const [rawId, rawEntry] of Object.entries(rawConnections)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const connectionId = cleanString(rawEntry.connectionId || rawId);
    if (!connectionId) continue;
    result[connectionId] = normalizeConnectionEntry({ ...rawEntry, connectionId }, { connectionIdHint: connectionId });
  }
  return result;
}

/**
 * Normalize syncScope while preserving legacy fields and adding connectionIds
 * plus optional connectionId on each libraries[] item.
 */
export function normalizeSyncScopeWithConnections(scope = {}) {
  const input = scope && typeof scope === "object" ? scope : {};
  const servers = Array.isArray(input.servers)
    ? input.servers.map((value) => cleanString(value).toLowerCase()).filter((value) => MEDIA_PROVIDERS.includes(value))
    : [];
  const connectionIds = [...new Set(
    (Array.isArray(input.connectionIds) ? input.connectionIds : [])
      .map((value) => cleanString(value))
      .filter(Boolean),
  )];
  const libraries = Array.isArray(input.libraries)
    ? input.libraries
      .filter((value) => {
        if (!value || typeof value !== "object") return false;
        const server = cleanString(value.server).toLowerCase();
        const connId = cleanString(value.connectionId);
        return (MEDIA_PROVIDERS.includes(server) || Boolean(connId)) && Boolean(cleanString(value.id));
      })
      .map((value) => {
        const server = cleanString(value.server).toLowerCase();
        const connectionId = cleanString(value.connectionId);
        return {
          server: MEDIA_PROVIDERS.includes(server) ? server : "",
          id: cleanString(value.id),
          name: cleanString(value.name),
          ...(connectionId ? { connectionId } : {}),
        };
      })
    : [];
  const mediaTypes = Array.isArray(input.mediaTypes)
    ? input.mediaTypes.map((value) => cleanString(value).toLowerCase()).filter((value) => ["movie", "episode"].includes(value))
    : [];
  return {
    servers,
    connectionIds,
    libraries,
    mediaTypes,
    watchedAfter: String(input.watchedAfter || ""),
    watchedBefore: String(input.watchedBefore || ""),
    maxChanges: Math.max(0, Math.round(Number(input.maxChanges) || 0)),
  };
}

/**
 * Normalize ratingSync.connections map and keep it aligned with connections[id].ratingSync.
 */
export function normalizeRatingSyncConnections(rawConnections = {}, connectionsMap = {}, { removedConnectionIds = [] } = {}) {
  const removed = new Set((removedConnectionIds || []).map(cleanString).filter(Boolean));
  const result = {};
  if (rawConnections && typeof rawConnections === "object" && !Array.isArray(rawConnections)) {
    for (const [id, rawMode] of Object.entries(rawConnections)) {
      const connId = cleanString(id);
      if (!connId || removed.has(connId)) continue;
      const mode = normalizeConnectionRatingSync(rawMode);
      if (mode) result[connId] = mode;
    }
  }
  for (const [connId, entry] of Object.entries(connectionsMap || {})) {
    if (!entry || typeof entry !== "object") continue;
    const mode = normalizeConnectionRatingSync(entry.ratingSync);
    if (mode) {
      result[connId] = mode;
    } else if (entry.ratingSync === null && removed.has(connId)) {
      delete result[connId];
    }
  }
  return result;
}

/**
 * Normalize upNextSync.mirrorByConnection map and keep it aligned with connections[id].upNextMirror.
 */
export function normalizeUpNextMirrorByConnection(rawMirror = {}, connectionsMap = {}, { removedConnectionIds = [] } = {}) {
  const removed = new Set((removedConnectionIds || []).map(cleanString).filter(Boolean));
  const result = {};
  if (rawMirror && typeof rawMirror === "object" && !Array.isArray(rawMirror)) {
    for (const [id, rawVal] of Object.entries(rawMirror)) {
      const connId = cleanString(id);
      if (!connId || removed.has(connId)) continue;
      if (typeof rawVal === "boolean") result[connId] = rawVal;
    }
  }
  for (const [connId, entry] of Object.entries(connectionsMap || {})) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.upNextMirror === "boolean") {
      result[connId] = entry.upNextMirror;
    } else if (entry.upNextMirror === null && removed.has(connId)) {
      delete result[connId];
    }
  }
  return result;
}

/**
 * Normalize all connection-scoped fields on a stored config object and keep
 * ratingSync.connections / upNextSync.mirrorByConnection synchronized with connections.
 */
export function normalizeConnectionScopedFields(stored = {}) {
  const connections = normalizeConnectionsMap(stored.connections || {});
  const syncScope = normalizeSyncScopeWithConnections(stored.syncScope || {});
  const authority = normalizeAuthority(stored.authority || {});

  const rawRatingConnections = stored.ratingSync?.connections || {};
  for (const [connId, rawMode] of Object.entries(rawRatingConnections)) {
    const mode = normalizeConnectionRatingSync(rawMode);
    if (mode && connections[connId] && connections[connId].ratingSync === null) {
      connections[connId].ratingSync = mode;
    }
  }
  const ratingConnections = normalizeRatingSyncConnections(rawRatingConnections, connections);

  const rawUpNextMirror = stored.upNextSync?.mirrorByConnection || {};
  for (const [connId, rawVal] of Object.entries(rawUpNextMirror)) {
    if (typeof rawVal === "boolean" && connections[connId] && connections[connId].upNextMirror === null) {
      connections[connId].upNextMirror = rawVal;
    }
  }
  const mirrorByConnection = normalizeUpNextMirrorByConnection(rawUpNextMirror, connections);

  return {
    connections,
    syncScope,
    authority,
    ratingSync: {
      ...(stored.ratingSync || {}),
      connections: ratingConnections,
    },
    upNextSync: {
      ...(stored.upNextSync || {}),
      mirrorByConnection,
    },
  };
}

/**
 * Strip all runtime-only credentials, URLs, and derived fields before persisting settings JSON.
 */
export function stripRuntimeConnectionSecrets(connections = {}) {
  return normalizeConnectionsMap(connections);
}

function runtimeCredentialsForActive(conn, config, isPrimary, normalized = null) {
  const provider = conn.provider;
  const legacySection = config?.[provider] || {};
  const token = provider === "plex" ? String(conn.serverCredential || conn.credential || "") : "";
  const apiKey = provider !== "plex" ? String(conn.credential || "") : "";
  const separateMonitoringKey = provider === "silo" ? String(conn.serverCredential || "") : "";
  const monitoringViaPrimaryKey = provider === "silo" && !separateMonitoringKey && Boolean(apiKey) && Boolean(normalized?.monitoringViaPrimaryKey);
  const monitoringApiKey = provider === "silo"
    ? (separateMonitoringKey || (monitoringViaPrimaryKey ? apiKey : ""))
    : "";
  return {
    baseUrl: String(conn.baseUrl || "").replace(/\/+$/, ""),
    ...(provider === "plex"
      ? {
          token,
          username: String(conn.remoteUsername || ""),
          clientIdentifier: String(conn.clientIdentifier || (isPrimary ? legacySection.clientIdentifier : "") || ""),
        }
      : provider === "silo"
        ? {
            apiKey,
            monitoringApiKey,
            hasApiKey: Boolean(apiKey),
            hasSeparateMonitoringKey: Boolean(separateMonitoringKey),
            monitoringViaPrimaryKey,
            hasMonitoringKey: Boolean(monitoringApiKey),
            userId: String(conn.remoteUserId || ""),
            profileId: String(conn.remoteUserId || ""),
            profileName: String(conn.remoteUsername || ""),
            writebackConfigured: Boolean(conn.writebackConfigured),
            writebackMode: conn.writebackMode || null,
            writebackWebhookConnectionId: conn.writebackWebhookConnectionId || null,
            writebackExternalUserId: conn.writebackExternalUserId || null,
            writebackProvisionedAt: conn.writebackProvisionedAt || null,
            writebackLastVerifiedAt: conn.writebackLastVerifiedAt || null,
            writebackLastError: conn.writebackLastError || null,
            allowedLibraryIds: Array.isArray(normalized?.allowedLibraryIds)
              ? normalized.allowedLibraryIds
              : (Array.isArray(conn.allowedLibraryIds) ? conn.allowedLibraryIds : []),
            libraryRestrictionsEnabled: Boolean(normalized?.libraryRestrictionsEnabled ?? conn.libraryRestrictionsEnabled),
          }
        : {
            apiKey,
            userId: String(conn.remoteUserId || ""),
          }),
    credential: String(conn.credential || ""),
    serverCredential: String(conn.serverCredential || ""),
    remoteUserId: String(conn.remoteUserId || ""),
    remoteUsername: String(conn.remoteUsername || ""),
    authKind: String(conn.authKind || ""),
    authMode: "account",
    status: String(conn.status || "connected"),
    configured: Boolean(conn.status !== "disabled" && conn.baseUrl && (token || apiKey)),
    isPrimary,
    linkedViaAdmin: false,
  };
}

/**
 * Hydrate runtime config.connections from:
 * 1) Active media_connections rows (inheriting legacy config[provider] defaults for primary if unstored)
 * 2) Admin-linked connections (linked:${provider}:${serverId}) side-by-side with personal connections
 * 3) Any remaining explicitly stored entries
 */
export function hydrateRuntimeConnections(config = {}, { activeConnections = [], linkedConnections = [], legacyProviders = {} } = {}) {
  const storedConnections = normalizeConnectionsMap(config.connections || {});
  const hydrated = {};
  const seenPrimaryByProvider = new Set();

  for (const conn of Array.isArray(activeConnections) ? activeConnections : []) {
    if (!conn?.id || !MEDIA_PROVIDERS.includes(conn.provider)) continue;
    const provider = conn.provider;
    const explicitPrimaryId = cleanString(config?.[provider]?.connectionId);
    const isPrimary = explicitPrimaryId
      ? explicitPrimaryId === conn.id
      : !seenPrimaryByProvider.has(provider);
    if (isPrimary) seenPrimaryByProvider.add(provider);

    const existingStored = storedConnections[conn.id];
    let normalized;
    if (existingStored) {
      normalized = normalizeConnectionEntry(
        {
          ...existingStored,
          connectionId: conn.id,
          provider,
          serverId: conn.serverId || existingStored.serverId,
          serverName: conn.serverName || existingStored.serverName,
          serverOwned: conn.serverOwned ?? existingStored.serverOwned,
        },
        { providerHint: provider, serverOwned: conn.serverOwned ?? existingStored.serverOwned, connectionIdHint: conn.id },
      );
    } else if (isPrimary) {
      const legacyProvider = legacyProviders?.[provider] || config?.[provider] || {};
      const legacyMonitoring = config?.libraryMonitoring?.[provider];
      const legacyMirror = config?.upNextSync?.mirrorByConnection?.[conn.id]
        ?? (typeof config?.upNextSync?.mirror?.[provider] === "boolean" ? config.upNextSync.mirror[provider] : null);
      const legacyRating = config?.ratingSync?.connections?.[conn.id]
        ?? normalizeConnectionRatingSync(config?.ratingSync?.providers?.[provider]);
      normalized = normalizeConnectionEntry(
        {
          connectionId: conn.id,
          provider,
          serverId: conn.serverId,
          serverName: conn.serverName,
          serverOwned: conn.serverOwned,
          disabled: Boolean(legacyProvider.disabled),
          sync: legacyProvider.sync || {},
          // Any other app-wide profile is followed, not copied.
          pacing: cleanString(config?.pacing?.profile) === "fast" ? { profile: "fast", fastLocal: true } : {},
          historicalWatchedSync: provider === "plex"
            ? normalizePlexHistoricalWatchedSync(config?.tuning?.plexHistoricalWatchedSync)
            : null,
          upNextMirror: legacyMirror,
          ratingSync: legacyRating,
          libraryMonitoring: hasPersistedLibrarySelection(legacyMonitoring) ? legacyMonitoring : null,
        },
        { providerHint: provider, serverOwned: conn.serverOwned, connectionIdHint: conn.id },
      );
    } else {
      normalized = normalizeConnectionEntry(
        {
          connectionId: conn.id,
          provider,
          serverId: conn.serverId,
          serverName: conn.serverName,
          serverOwned: conn.serverOwned,
          ratingSync: config?.ratingSync?.connections?.[conn.id] ?? null,
          upNextMirror: config?.upNextSync?.mirrorByConnection?.[conn.id] ?? null,
        },
        { providerHint: provider, serverOwned: conn.serverOwned, connectionIdHint: conn.id },
      );
    }

    hydrated[conn.id] = {
      ...normalized,
      ...runtimeCredentialsForActive(conn, config, isPrimary, normalized),
    };
  }

  for (const linked of Array.isArray(linkedConnections) ? linkedConnections : []) {
    const provider = normalizeProvider(linked?.provider);
    const serverId = cleanString(linked?.serverId);
    if (!provider || !serverId) continue;
    const linkedId = cleanString(linked.connectionId || linked.id) || `linked:${provider}:${serverId}`;
    const existingStored = storedConnections[linkedId];
    const normalized = normalizeConnectionEntry(
      {
        ...(existingStored || {}),
        connectionId: linkedId,
        provider,
        serverId,
        serverName: linked.serverName || existingStored?.serverName || "",
        serverOwned: linked.serverOwned ?? existingStored?.serverOwned ?? null,
      },
      { providerHint: provider, serverOwned: linked.serverOwned ?? null, connectionIdHint: linkedId },
    );
    hydrated[linkedId] = {
      ...normalized,
      baseUrl: String(linked.baseUrl || "").replace(/\/+$/, ""),
      apiKey: String(linked.apiKey || linked.credential || ""),
      credential: String(linked.credential || linked.apiKey || ""),
      userId: String(linked.remoteUserId || linked.userId || ""),
      remoteUserId: String(linked.remoteUserId || linked.userId || ""),
      remoteUsername: String(linked.remoteUsername || linked.linkedRemoteUsername || ""),
      authKind: String(linked.authKind || ""),
      authMode: "account",
      status: String(linked.status || "connected"),
      configured: Boolean(linked.baseUrl && (linked.apiKey || linked.credential)),
      isPrimary: false,
      linkedViaAdmin: true,
      linkedRemoteUsername: String(linked.linkedRemoteUsername || linked.remoteUsername || ""),
      ...(linked.adminLibraryMonitoring ? { adminLibraryMonitoring: linked.adminLibraryMonitoring } : {}),
    };
  }

  return hydrated;
}

/**
 * Settings saved for servers entered by hand (`legacy:<provider>`). They have no account row, so
 * hydrateRuntimeConnections leaves them out and `config.manualServerSettings` carries them instead.
 */
export function manualServerSettings(config = {}) {
  return Object.fromEntries(Object.entries(normalizeConnectionsMap(config.connections || {}))
    .filter(([id]) => id.startsWith("legacy:"))
    .map(([id, { sync, seerrInclude, pacing, upNextMirror, historicalWatchedSync }]) => (
      [id, { sync, seerrInclude, pacing, upNextMirror, historicalWatchedSync }])));
}

// The sync direction of a server entered by hand is on its provider section and, once its settings window was saved,
// on its own entry too. Saves now write both. Before that a new entry could start at two-way without the user
// choosing it, so two-way there does not undo a direction set on the section.
function manualServerSync(saved, section = {}) {
  const chosen = saved?.sync && normalizeSyncRoles(saved.sync);
  return chosen && SYNC_STATE_TYPES.some((type) => chosen[type] !== "send_receive") ? chosen : section.sync || {};
}

/** Puts the saved sync direction of servers entered by hand on their provider sections, where the sync code reads it. */
export function applyManualServerSync(config = {}) {
  for (const conn of listEffectiveServerConnections(config, { includeDisabled: true })) {
    if (conn.isLegacy) config[conn.provider] = { ...config[conn.provider], sync: normalizeSyncRoles(conn.sync) };
  }
  return config;
}

/**
 * Build safe, secret-free connections map for publicMediaConfig().
 */
export function publicConnectionsConfig(config = {}, activeConnections = []) {
  const storedConnections = normalizeConnectionsMap(config.connections || {});
  const rawConnections = config?.connections && typeof config.connections === "object" ? config.connections : {};
  const activeById = new Map((Array.isArray(activeConnections) ? activeConnections : []).filter((c) => c?.id).map((c) => [c.id, c]));
  const allIds = new Set([...activeById.keys(), ...Object.keys(rawConnections)]);
  const seenPrimary = new Set();
  const result = {};
  // Main Plex card and its nested shares (plexAccountLayout.js).
  const plexRoles = plexRolesByConnectionId([...activeById.values()]);

  for (const id of allIds) {
    const active = activeById.get(id);
    const raw = rawConnections[id];
    const stored = storedConnections[id];
    const isLinked = Boolean(raw?.linkedViaAdmin || id.startsWith("linked:"));
    if (!active && !isLinked && !stored) continue;
    // Skip unbacked non-linked stored entries unless they are legacy:* explicit overrides
    if (!active && !isLinked && !id.startsWith("legacy:") && !raw?.configured) continue;

    const provider = normalizeProvider(active?.provider || raw?.provider || stored?.provider);
    if (!provider) continue;
    const explicitPrimaryId = cleanString(config?.[provider]?.connectionId);
    let isPrimary = Boolean(raw?.isPrimary);
    if (active) {
      isPrimary = explicitPrimaryId ? explicitPrimaryId === id : !seenPrimary.has(provider);
      if (isPrimary) seenPrimary.add(provider);
    }

    const baseEntry = normalizeConnectionEntry(
      {
        ...(stored || {}),
        ...(raw || {}),
        connectionId: id,
        provider,
        serverId: active?.serverId || raw?.serverId || stored?.serverId || "",
        serverName: active?.serverName || raw?.serverName || stored?.serverName || "",
        serverOwned: active?.serverOwned ?? raw?.serverOwned ?? stored?.serverOwned ?? null,
      },
      { providerHint: provider, serverOwned: active?.serverOwned ?? raw?.serverOwned ?? null, connectionIdHint: id },
    );

    if (isLinked) {
      result[id] = {
        ...baseEntry,
        configured: Boolean(raw?.configured ?? true),
        status: String(raw?.status || "connected"),
        baseUrl: "",
        remoteUsername: String(raw?.linkedRemoteUsername || raw?.remoteUsername || ""),
        authKind: String(raw?.authKind || ""),
        linkedViaAdmin: true,
        linkedRemoteUsername: String(raw?.linkedRemoteUsername || raw?.remoteUsername || ""),
        isPrimary: false,
      };
    } else {
      const status = String(active?.status || raw?.status || "connected");
      const baseUrl = String(active?.baseUrl || "").replace(/\/+$/, "");
      const siloHasApiKey = provider === "silo" ? Boolean(active ? active.hasCredential : (raw?.hasApiKey ?? raw?.configured)) : false;
      const siloHasSeparateMonitoringKey = provider === "silo"
        ? Boolean(active ? active.hasServerCredential : (raw?.hasSeparateMonitoringKey ?? baseEntry.hasSeparateMonitoringKey))
        : false;
      const siloMonitoringViaPrimaryKey = provider === "silo"
        ? Boolean(!siloHasSeparateMonitoringKey && siloHasApiKey && (raw?.monitoringViaPrimaryKey ?? baseEntry.monitoringViaPrimaryKey))
        : false;
      const siloWbSource = provider === "silo"
        ? (active && Object.prototype.hasOwnProperty.call(active, "writebackConfigured") ? active : raw)
        : null;
      const siloPublic = provider === "silo"
        ? {
            hasApiKey: siloHasApiKey,
            hasSeparateMonitoringKey: siloHasSeparateMonitoringKey,
            monitoringViaPrimaryKey: siloMonitoringViaPrimaryKey,
            hasMonitoringKey: Boolean(raw?.hasInheritedSiloMonitoringKey || siloHasSeparateMonitoringKey || siloMonitoringViaPrimaryKey),
            profileId: baseEntry.profileId || String(active?.remoteUserId || raw?.remoteUserId || ""),
            profileName: baseEntry.profileName || String(active?.remoteUsername || raw?.remoteUsername || ""),
            writebackConfigured: Boolean(siloWbSource?.writebackConfigured),
            writebackMode: siloWbSource?.writebackMode || null,
            writebackWebhookConnectionId: siloWbSource?.writebackWebhookConnectionId || null,
            writebackExternalUserId: siloWbSource?.writebackExternalUserId || null,
            writebackProvisionedAt: siloWbSource?.writebackProvisionedAt || null,
            writebackLastVerifiedAt: siloWbSource?.writebackLastVerifiedAt || null,
            writebackLastError: siloWbSource?.writebackLastError || null,
            capabilities: SILO_CAPABILITIES,
          }
        : {};
      result[id] = {
        ...baseEntry,
        ...siloPublic,
        configured: Boolean(active ? (active.status !== "disabled" && active.baseUrl) : raw?.configured),
        status,
        baseUrl,
        remoteUsername: String(active?.remoteUsername || raw?.remoteUsername || ""),
        authKind: String(active?.authKind || raw?.authKind || ""),
        linkedViaAdmin: false,
        isPrimary,
        plexRole: plexRoles.get(id)?.plexRole || "",
        plexMainConnectionId: plexRoles.get(id)?.plexMainConnectionId || "",
      };
    }
  }

  // Manual details have no media_connections row, so list them here or their card
  // disappears as soon as another server connects or their libraries are chosen.
  for (const conn of listEffectiveServerConnections(config)) {
    if (!conn.isLegacy || activeById.has(cleanString(config[conn.provider]?.connectionId))) continue;
    const accountRow = [...activeById.values()].some((row) => row.provider === conn.provider && row.status !== "disabled");
    if (accountRow && conn.authMode !== "manual") continue;
    result[conn.connectionId] = {
      ...normalizeConnectionEntry(conn, { providerHint: conn.provider, serverOwned: conn.serverOwned ?? null, connectionIdHint: conn.connectionId }),
      configured: true,
      status: "connected",
      baseUrl: conn.baseUrl,
      remoteUsername: String(conn.username || ""),
      authKind: "manual",
      linkedViaAdmin: false,
      isPrimary: !accountRow,
      plexRole: "",
      plexMainConnectionId: "",
    };
  }

  return result;
}

function legacySectionHasCredentials(provider, section = {}) {
  if (!section || typeof section !== "object") return false;
  const baseUrl = String(section.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl) return false;
  if (provider === "plex") return Boolean(cleanString(section.token));
  return Boolean(cleanString(section.apiKey) && cleanString(section.userId));
}

function connectionHasCredentials(conn = {}) {
  if (!conn || typeof conn !== "object") return false;
  const baseUrl = String(conn.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl) return false;
  if (conn.provider === "plex") return Boolean(cleanString(conn.token || conn.serverCredential || conn.credential));
  const userId = conn.userId || conn.remoteUserId || (conn.provider === "silo" ? conn.profileId : "");
  return Boolean(cleanString(conn.apiKey || conn.credential) && cleanString(userId));
}

/**
 * Return unified effective server connections combining hydrated active/linked
 * connections with synthetic legacy:${provider} entries for manual/env setups.
 */
// Drops the connections a manual check was told not to read.
export function excludeConnections(connections = [], excludedConnectionIds = []) {
  if (!excludedConnectionIds?.length) return connections;
  return connections.filter((conn) => !excludedConnectionIds.includes(cleanString(conn.connectionId)));
}

export function listEffectiveServerConnections(config = {}, { provider = null, includeDisabled = false } = {}) {
  const filterProvider = provider ? normalizeProvider(provider) : "";
  const connections = config?.connections && typeof config.connections === "object" ? config.connections : {};
  const list = [];
  const providersWithPersonalConnection = new Set();

  for (const [id, entry] of Object.entries(connections)) {
    if (!entry || typeof entry !== "object") continue;
    const connProvider = normalizeProvider(entry.provider);
    if (!connProvider) continue;
    if (!entry.linkedViaAdmin && !id.startsWith("linked:") && connectionHasCredentials(entry)) {
      providersWithPersonalConnection.add(connProvider);
    }
    if (filterProvider && connProvider !== filterProvider) continue;
    if (!includeDisabled && (entry.disabled || entry.status === "disabled")) continue;
    if (!connectionHasCredentials(entry) && !entry.configured) continue;
    list.push({
      ...entry,
      connectionId: cleanString(entry.connectionId || id),
      provider: connProvider,
    });
  }

  for (const p of MEDIA_PROVIDERS) {
    if (filterProvider && p !== filterProvider) continue;
    const section = config?.[p];
    if (!section || section.linkedViaAdmin) continue;
    if (section.connectionId && connections[section.connectionId]) continue;
    if (providersWithPersonalConnection.has(p) && section.authMode !== "manual") continue;
    if (!legacySectionHasCredentials(p, section)) continue;
    if (!includeDisabled && section.disabled) continue;

    const legacyId = `legacy:${p}`;
    const storedOverride = connections[legacyId] || config?.manualServerSettings?.[legacyId];
    const normalized = normalizeConnectionEntry(
      {
        ...(storedOverride || {}),
        connectionId: legacyId,
        provider: p,
        serverId: section.serverId || storedOverride?.serverId || "",
        serverName: section.serverName || storedOverride?.serverName || "",
        serverOwned: section.serverOwned ?? storedOverride?.serverOwned ?? null,
        disabled: Boolean(section.disabled),
        sync: manualServerSync(storedOverride, section),
        libraryMonitoring: storedOverride?.libraryMonitoring || (hasPersistedLibrarySelection(config?.libraryMonitoring?.[p]) ? config.libraryMonitoring[p] : null),
      },
      { providerHint: p, serverOwned: section.serverOwned ?? null, connectionIdHint: legacyId },
    );
    list.push({
      ...normalized,
      ...section,
      sync: normalized.sync,
      connectionId: legacyId,
      provider: p,
      isPrimary: true,
      isLegacy: true,
      configured: true,
      linkedViaAdmin: false,
    });
  }

  return list;
}

/**
 * Resolve a single connection entry by connectionId (including "legacy:${provider}")
 * or by legacy provider name ("plex" | "emby" | "jellyfin").
 */
export function getConnectionConfig(config = {}, connectionIdOrProvider = "") {
  const key = cleanString(connectionIdOrProvider);
  if (!key || !config || typeof config !== "object") return null;

  if (config.connections?.[key]) {
    return config.connections[key];
  }

  if (key.startsWith("legacy:")) {
    return listEffectiveServerConnections(config, { includeDisabled: true }).find((c) => c.connectionId === key) || null;
  }

  const provider = normalizeProvider(key);
  if (!provider) return null;

  const section = config[provider];
  if (section?.connectionId && config.connections?.[section.connectionId]) {
    return config.connections[section.connectionId];
  }

  const all = Object.values(config.connections || {}).filter((c) => c && c.provider === provider);
  const primary = all.find((c) => c.isPrimary) || all.find((c) => !c.linkedViaAdmin) || all[0];
  if (primary) return primary;

  const synthetic = listEffectiveServerConnections(config, { provider, includeDisabled: true })[0];
  if (synthetic) return synthetic;

  if (section && typeof section === "object") {
    return {
      ...normalizeConnectionEntry(
        {
          connectionId: `legacy:${provider}`,
          provider,
          serverId: section.serverId || "",
          serverName: section.serverName || "",
          serverOwned: section.serverOwned ?? null,
          disabled: Boolean(section.disabled),
          sync: section.sync || {},
        },
        { providerHint: provider, serverOwned: section.serverOwned ?? null },
      ),
      ...section,
      connectionId: `legacy:${provider}`,
      provider,
      isPrimary: true,
    };
  }
  return null;
}

export function getConnectionSyncRole(config = {}, connectionIdOrProvider = "") {
  return serverSyncRoles(config, connectionIdOrProvider);
}

export function getConnectionPacingProfile(config = {}, connectionIdOrProvider = "") {
  const conn = getConnectionConfig(config, connectionIdOrProvider);
  return pacingProfile(pacingChoice(conn?.pacing), cleanString(config?.pacing?.profile));
}

/**
 * The address and pacing choice of every server this user has set up, for setOutboundServers().
 * An added user (`tenant`) has app-wide pacing of their own only once they changed it from "standard".
 */
export function outboundServerPacing(config = {}, { tenant = false } = {}) {
  const own = tenant && config.pacing?.profile !== "standard" ? cleanString(config.pacing?.profile) : "";
  const servers = [];
  const add = (url, pacing) => {
    const choice = pacingChoice(pacing);
    servers.push({ url, choice: own && (!choice || choice === "not-fast") ? pacingProfile(choice, own) : choice });
  };
  const connections = config.connections || {};
  for (const id in connections) {
    const conn = connections[id];
    if (conn?.baseUrl && !conn.disabled && conn.status !== "disabled") add(conn.baseUrl, conn.pacing);
  }
  for (const provider of MEDIA_PROVIDERS) {
    const section = config[provider];
    if (!section || section.disabled || section.linkedViaAdmin || connections[section.connectionId]) continue;
    if (legacySectionHasCredentials(provider, section)) add(section.baseUrl, config.manualServerSettings?.[`legacy:${provider}`]?.pacing);
  }
  return servers;
}

export function isConnectionFastLocal(config = {}, connectionIdOrProvider = "") {
  return getConnectionPacingProfile(config, connectionIdOrProvider) === "fast";
}

export function isConnectionSeerrIncluded(config = {}, connectionIdOrProvider = "") {
  const conn = getConnectionConfig(config, connectionIdOrProvider);
  if (!conn) return true;
  if (typeof conn.seerrInclude === "boolean") return conn.seerrInclude;
  return conn.serverOwned === false ? false : true;
}

/** The one server per provider that Plekt sends Up Next to, so the only one Mirror can work on. */
export function upNextMirrorServerId(config = {}, provider = "") {
  const section = config?.[provider] || {};
  if (section.connectionId) return section.connectionId;
  return section.linkedViaAdmin ? `linked:${provider}:${section.serverId || ""}` : `legacy:${provider}`;
}

/**
 * Whether Mirror is switched on for a provider's main server: its own choice first, then the app-wide one.
 * On is not enough to change anything on the server, see upNextMirrorDestinationApproved().
 */
export function isUpNextMirrorOn(config = {}, provider = "") {
  if (!UP_NEXT_MIRROR_PROVIDERS.includes(provider)) return false;
  const id = upNextMirrorServerId(config, provider);
  const saved = config?.connections?.[id] || config?.manualServerSettings?.[id];
  const own = saved?.upNextMirror ?? config?.upNextSync?.mirrorByConnection?.[id];
  return typeof own === "boolean" ? own : config?.upNextSync?.mirror?.[provider] === true;
}

export function getConnectionRatingSyncMode(config = {}, connectionIdOrProvider = "") {
  const conn = getConnectionConfig(config, connectionIdOrProvider);
  if (conn?.ratingSync && RATING_SYNC_DIRECTIONS.includes(conn.ratingSync)) {
    return conn.ratingSync;
  }
  if (conn?.connectionId && RATING_SYNC_DIRECTIONS.includes(config?.ratingSync?.connections?.[conn.connectionId])) {
    return config.ratingSync.connections[conn.connectionId];
  }
  const provider = conn?.provider || normalizeProvider(connectionIdOrProvider);
  if (provider && RATING_SYNC_DIRECTIONS.includes(config?.ratingSync?.providers?.[provider])) {
    return config.ratingSync.providers[provider];
  }
  return config?.ratingSync?.enabled ? "bidirectional" : "off";
}

export function isConnectionHistoricalWatchedEnabled(config = {}, connectionIdOrProvider = "") {
  const conn = getConnectionConfig(config, connectionIdOrProvider);
  if (conn && typeof conn.historicalWatchedSync === "boolean") {
    return conn.historicalWatchedSync;
  }
  const globalOverride = normalizePlexHistoricalWatchedSync(config?.tuning?.plexHistoricalWatchedSync);
  return globalOverride === null ? plexHistoricalWatchedSyncDefault() : globalOverride;
}

export function getConnectionLibraryMonitoring(config = {}, connectionIdOrProvider = "") {
  const conn = getConnectionConfig(config, connectionIdOrProvider);
  if (conn?.libraryMonitoring && typeof conn.libraryMonitoring === "object") {
    return normalizeLibraryMonitoringProvider(conn.libraryMonitoring);
  }
  if (conn?.linkedViaAdmin && conn?.adminLibraryMonitoring) {
    return normalizeLibraryMonitoringProvider(conn.adminLibraryMonitoring);
  }
  const provider = conn?.provider || normalizeProvider(connectionIdOrProvider);
  if (provider && (!conn || conn.isPrimary !== false)) {
    return normalizeLibraryMonitoringProvider(config?.libraryMonitoring?.[provider]);
  }
  return normalizeLibraryMonitoringProvider({});
}

// Stored per-connection settings carry no URL or credential, so library
// monitoring would report every non-primary connection as not connected.
// Mark the enabled ones from their media_connections row (placeholders only;
// publicLibraryMonitoringConfig never returns these fields).
export function monitoringConnectionsWithRows(storedConnections, activeConnections = [], config = {}) {
  const byId = new Map(activeConnections.filter((row) => row?.id && row.status !== "disabled").map((row) => [row.id, row]));
  // Same primary rule as hydrateRuntimeConnections: the primary reads the provider-level selection.
  const primaryIds = new Set();
  const seen = new Set();
  for (const row of byId.values()) {
    const explicit = cleanString(config?.[row.provider]?.connectionId);
    if (explicit ? explicit === row.id : !seen.has(row.provider)) primaryIds.add(row.id);
    seen.add(row.provider);
  }
  const out = {};
  for (const [id, entry] of Object.entries(storedConnections || {})) {
    const row = byId.get(id);
    // An admin-linked Emby/Jellyfin entry has no row of its own and never carries the
    // administrator's URL or key, so mark it connected here and keep the inherited
    // choice. Only publicLibraryMonitoringConfig reads this, and it emits no URL or key.
    const raw = config?.connections?.[id];
    if (!row && !entry?.disabled && (entry?.linkedViaAdmin || raw?.linkedViaAdmin) && String(raw?.status || entry?.status || "connected") !== "disabled") {
      const adminLibraryMonitoring = entry?.adminLibraryMonitoring || raw?.adminLibraryMonitoring;
      out[id] = {
        ...entry,
        provider: entry?.provider || raw?.provider,
        serverId: entry?.serverId || raw?.serverId || "",
        linkedViaAdmin: true,
        ...(adminLibraryMonitoring ? { adminLibraryMonitoring } : {}),
        isPrimary: false,
        baseUrl: "linked-via-admin",
        userId: "linked-via-admin",
        credential: "configured",
        apiKey: "configured",
      };
      continue;
    }
    out[id] = row && !entry?.disabled
      ? {
        ...entry,
        provider: entry?.provider || row.provider,
        serverId: entry?.serverId || row.serverId || "",
        baseUrl: entry?.baseUrl || row.baseUrl || "",
        userId: entry?.userId || row.remoteUserId || "",
        isPrimary: primaryIds.has(id),
        credential: "configured",
        apiKey: "configured",
      }
      : entry;
  }
  return out;
}
