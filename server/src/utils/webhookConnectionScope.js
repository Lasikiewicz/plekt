import { MEDIA_PROVIDERS, listEffectiveServerConnections } from "./connectionConfig.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";

function cleanString(value = "") {
  return String(value ?? "").trim();
}

function isLegacyConnectionId(provider, connectionId) {
  const cleanProvider = cleanString(provider).toLowerCase();
  const cleanConn = cleanString(connectionId);
  return Boolean(cleanConn && cleanProvider && cleanConn.toLowerCase() === `legacy:${cleanProvider}`);
}

function publicConnectionId(provider, conn) {
  if (!conn) return "";
  const rawId = cleanString(conn.connectionId || conn.id);
  if (!rawId || conn.isLegacy || isLegacyConnectionId(provider, rawId)) return "";
  return rawId;
}

function isConnectionEnabled(conn) {
  return Boolean(conn && !conn.disabled && conn.status !== "disabled");
}

function sameServerId(left, right) {
  const a = cleanString(left).toLowerCase();
  const b = cleanString(right).toLowerCase();
  return Boolean(a && b && a === b);
}

function listFallbackConnections(config, provider) {
  const raw = config?.connections && typeof config.connections === "object" ? config.connections : {};
  return Object.entries(raw)
    .filter(([, entry]) => entry && typeof entry === "object" && cleanString(entry.provider).toLowerCase() === provider)
    .map(([id, entry]) => ({ ...entry, connectionId: cleanString(entry.connectionId || id), provider }));
}

function buildResolvedResult(provider, conn, fallbackServerId = "", config = {}) {
  if (!conn) {
    return {
      connection: null,
      connectionId: "",
      serverId: cleanString(fallbackServerId),
      serverName: "",
      disabled: false,
      mismatch: false,
      providerConfig: config?.[provider] || null,
    };
  }
  return {
    connection: conn,
    connectionId: publicConnectionId(provider, conn),
    serverId: cleanString(conn.serverId || fallbackServerId),
    serverName: cleanString(conn.serverName),
    disabled: !isConnectionEnabled(conn),
    mismatch: false,
    providerConfig: conn,
  };
}

/**
 * Reads an optional `?server=<connectionId>` query parameter from a webhook request.
 */
export function extractRequestedConnectionId(req) {
  if (!req || typeof req !== "object") return "";
  const direct = cleanString(req.query?.server);
  if (direct) return direct;
  const rawUrl = cleanString(req.url);
  if (!rawUrl) return "";
  try {
    return cleanString(new URL(rawUrl, "http://localhost").searchParams.get("server"));
  } catch {
    return "";
  }
}

/**
 * Resolves the effective server connection that produced an inbound webhook.
 */
export function resolveWebhookConnection(media = {}, config = {}, req = null) {
  const provider = cleanString(media?.source).toLowerCase();
  const incomingServerId = cleanString(media?.serverId || media?.sourceServerId || media?.server_id);
  if (!MEDIA_PROVIDERS.includes(provider)) {
    return {
      connection: null,
      connectionId: "",
      serverId: incomingServerId,
      serverName: "",
      disabled: false,
      mismatch: false,
      providerConfig: config?.[provider] || null,
    };
  }

  const requestedConnId = extractRequestedConnectionId(req);
  const effective = listEffectiveServerConnections(config, { provider, includeDisabled: true });
  const connections = effective.length ? effective : listFallbackConnections(config, provider);

  if (incomingServerId) {
    const serverMatches = connections.filter((c) => sameServerId(c.serverId, incomingServerId));
    if (serverMatches.length) {
      const exactWithQuery = requestedConnId
        ? serverMatches.find((c) => cleanString(c.connectionId) === requestedConnId && isConnectionEnabled(c))
          || serverMatches.find((c) => cleanString(c.connectionId) === requestedConnId)
        : null;
      const chosen = exactWithQuery
        || serverMatches.find((c) => isConnectionEnabled(c))
        || serverMatches[0];
      return buildResolvedResult(provider, chosen, incomingServerId, config);
    }

    if (requestedConnId) {
      const queryMatch = connections.find((c) => cleanString(c.connectionId) === requestedConnId);
      if (queryMatch && (!cleanString(queryMatch.serverId) || sameServerId(queryMatch.serverId, incomingServerId))) {
        return buildResolvedResult(provider, queryMatch, incomingServerId, config);
      }
    }

    const legacySection = config?.[provider] && typeof config[provider] === "object" ? config[provider] : null;
    const hasDifferentConfiguredServer = connections.some((c) => cleanString(c.serverId) && !sameServerId(c.serverId, incomingServerId))
      || Boolean(connections.length === 0 && cleanString(legacySection?.serverId) && !sameServerId(legacySection.serverId, incomingServerId));

    if (hasDifferentConfiguredServer || requestedConnId) {
      return {
        connection: null,
        connectionId: "",
        serverId: incomingServerId,
        serverName: "",
        disabled: false,
        mismatch: true,
        providerConfig: legacySection,
      };
    }
  } else if (requestedConnId) {
    const queryMatch = connections.find((c) => cleanString(c.connectionId) === requestedConnId);
    if (queryMatch) {
      return buildResolvedResult(provider, queryMatch, "", config);
    }
    return {
      connection: null,
      connectionId: "",
      serverId: "",
      serverName: "",
      disabled: false,
      mismatch: true,
      providerConfig: config?.[provider] || null,
    };
  }

  if (connections.length) {
    const primary = connections.find((c) => isConnectionEnabled(c) && c.isPrimary)
      || connections.find((c) => isConnectionEnabled(c))
      || connections.find((c) => c.isPrimary)
      || connections[0];
    return buildResolvedResult(provider, primary, incomingServerId, config);
  }

  const section = config?.[provider] && typeof config[provider] === "object" ? config[provider] : null;
  return {
    connection: null,
    connectionId: "",
    serverId: cleanString(section?.serverId || incomingServerId),
    serverName: cleanString(section?.serverName),
    disabled: Boolean(section?.disabled),
    mismatch: false,
    providerConfig: section,
  };
}

/**
 * Stamps resolved connection and server identity onto a normalized webhook media
 * object and isolates its native provider item ID under the resolved scope.
 */
export function annotateWebhookMediaConnection(media, resolved = null) {
  if (!media || typeof media !== "object") return media;
  const connId = cleanString(resolved?.connectionId);
  const serverId = cleanString(resolved?.serverId || media.serverId || media.sourceServerId);
  if (connId) {
    media.sourceConnectionId = connId;
    media.connectionId = connId;
  } else {
    media.sourceConnectionId = media.sourceConnectionId || "";
    if (!cleanString(media.connectionId)) delete media.connectionId;
  }
  if (serverId) {
    media.sourceServerId = serverId;
    if (!cleanString(media.serverId)) media.serverId = serverId;
  }
  const provider = cleanString(media.source).toLowerCase();
  const nativeId = cleanString(media.provider_item_id || media.providerItemId || media.itemId);
  if (provider && nativeId && (connId || serverId)) {
    const attached = attachNativeProviderItemId(media, provider, nativeId, {
      connectionId: connId,
      serverId,
    });
    media.provider_items = attached.provider_items;
    media.providerItems = attached.providerItems;
  }
  return media;
}

/**
 * Returns a shallow config view whose `config[provider]` reflects the resolved
 * webhook connection so single-provider helpers target the originating server.
 */
export function configForWebhookConnection(config, provider = "", resolved = null) {
  if (!config || typeof config !== "object") return config;
  const target = cleanString(provider || resolved?.provider || resolved?.connection?.provider).toLowerCase();
  const providerConfig = resolved?.providerConfig;
  if (!target || !providerConfig || typeof providerConfig !== "object") return config;
  return {
    ...config,
    [target]: {
      ...(config[target] && typeof config[target] === "object" ? config[target] : {}),
      ...providerConfig,
    },
  };
}

/**
 * Checks a scoped outbound echo guard and falls back to the legacy unscoped
 * key when at most one connection is configured for the provider.
 */
export async function checkWebhookOutboundEcho(checkFn, argsPrefix, connOpts = {}, config = {}, provider = "") {
  if (await checkFn(...argsPrefix, connOpts).catch(() => false)) return true;
  if (connOpts?.connectionId && listEffectiveServerConnections(config, { provider, includeDisabled: true }).length <= 1) {
    return checkFn(...argsPrefix, { connectionId: "" }).catch(() => false);
  }
  return false;
}

/**
 * Clears scoped outbound played marks, and any legacy unscoped mark when at
 * most one connection is configured for the provider.
 */
export async function clearWebhookOutboundMarks(clearFn, media, provider, loopStore, connOpts = {}, config = {}) {
  await clearFn(media, provider, loopStore, connOpts).catch(() => null);
  if (connOpts?.connectionId && listEffectiveServerConnections(config, { provider, includeDisabled: true }).length <= 1) {
    await clearFn(media, provider, loopStore, { connectionId: "" }).catch(() => null);
  }
}
