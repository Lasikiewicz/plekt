// Pure leaf helper for multi-server normalization, Decision A4 labels/tooltips,
// app links, and sync-target dispatch states. Zero module imports so core and
// lazy route modules can share it without circular dependencies.

export const MEDIA_SERVER_PROVIDERS = Object.freeze(["plex", "emby", "jellyfin", "silo"]);

export const PROVIDER_LABELS = Object.freeze({
  plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo", trakt: "Trakt",
  simkl: "Simkl", letterboxd: "Letterboxd", mdblist: "MDBList", tautulli: "Tautulli",
});

const SYNC_ROLE_LABELS = Object.freeze({
  bidirectional: "Two-way", source_only: "Plekt reads from this server only",
  destination_only: "Plekt writes to this server only", monitor: "Monitor only", custom: "Custom",
});
const RETRYABLE_TARGETS = new Set(["plex", "emby", "jellyfin", "silo", "trakt", "simkl"]);
const SETTLED_STATUSES = new Set(["success", "skipped", "loop", "cancelled"]);
const cleanStr = (value) => String(value ?? "").trim();
const isObj = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function normalizeProviderKey(value) {
  const raw = cleanStr(value).toLowerCase();
  if (!raw) return "";
  if (PROVIDER_LABELS[raw]) return raw;
  const prefix = raw.split(/[\s_-]+/)[0];
  return PROVIDER_LABELS[prefix] ? prefix : raw;
}

const normalizeMediaProvider = (value) => {
  const key = normalizeProviderKey(value);
  return MEDIA_SERVER_PROVIDERS.includes(key) ? key : "";
};

function pickAppUrls(appUrls) {
  const kept = Object.entries(appUrls || {}).filter(([key, value]) => ["ios", "android"].includes(key) && typeof value === "string");
  return kept.length ? { appUrls: Object.fromEntries(kept) } : {};
}

/** Return the human-readable platform label for a provider or source key. */
export function providerDisplayName(provider) {
  const key = normalizeProviderKey(provider);
  return key ? (PROVIDER_LABELS[key] || `${key.charAt(0).toUpperCase()}${key.slice(1)}`) : "";
}

function normalizeConnectionRecord(raw, { providerHint = "", connectionIdHint = "", isLegacy = false } = {}) {
  const entry = isObj(raw) ? raw : {};
  const meta = isObj(entry.connection) ? entry.connection : null;
  const provider = normalizeMediaProvider(entry.provider || meta?.provider || providerHint);
  if (!provider) return null;

  const connectionId = cleanStr(entry.connectionId || entry.id || meta?.id || connectionIdHint || (isLegacy ? `legacy:${provider}` : ""));
  const serverOwned = typeof entry.serverOwned === "boolean" ? entry.serverOwned : (typeof meta?.serverOwned === "boolean" ? meta.serverOwned : null);
  const linkedViaAdmin = Boolean(entry.linkedViaAdmin || connectionId.startsWith("linked:"));
  const status = cleanStr(entry.status || meta?.status).toLowerCase();
  const disabled = Boolean(entry.disabled || status === "disabled");
  const baseUrl = cleanStr(entry.baseUrl || entry.url || meta?.baseUrl || meta?.url).replace(/\/+$/, "");
  const configured = typeof entry.configured === "boolean" ? entry.configured : Boolean(baseUrl || linkedViaAdmin || entry.token || entry.apiKey || entry.hasApiKey || meta);
  const connected = typeof entry.connected === "boolean" ? entry.connected : Boolean(configured && !disabled && status !== "disconnected" && status !== "error");
  const profileName = cleanStr(entry.profileName || meta?.profileName);
  return {
    connectionId, provider, serverOwned, linkedViaAdmin, connected, configured, baseUrl,
    serverId: cleanStr(entry.serverId || meta?.serverId), serverName: cleanStr(entry.serverName || meta?.serverName),
    isPrimary: typeof entry.isPrimary === "boolean" ? entry.isPrimary : (isLegacy ? !linkedViaAdmin : false),
    remoteUsername: cleanStr(entry.remoteUsername || entry.linkedRemoteUsername || entry.username || profileName || meta?.remoteUsername),
    profileId: cleanStr(entry.profileId || meta?.profileId),
    profileName,
    serverVersion: cleanStr(entry.serverVersion || meta?.serverVersion),
    hasMonitoringKey: Boolean(entry.hasMonitoringKey ?? meta?.hasMonitoringKey),
    hasSeparateMonitoringKey: Boolean(entry.hasSeparateMonitoringKey ?? meta?.hasSeparateMonitoringKey ?? ((entry.hasMonitoringKey ?? meta?.hasMonitoringKey) && !(entry.monitoringViaPrimaryKey ?? meta?.monitoringViaPrimaryKey))),
    monitoringViaPrimaryKey: Boolean(entry.monitoringViaPrimaryKey ?? meta?.monitoringViaPrimaryKey),
    capabilities: isObj(entry.capabilities) ? entry.capabilities : (isObj(meta?.capabilities) ? meta.capabilities : null),
    authMethod: cleanStr(entry.authMethod || entry.authKind || entry.authMode || meta?.authKind),
    sync: { preset: "bidirectional", ...(isObj(entry.sync) ? entry.sync : {}) },
    pacing: isObj(entry.pacing) ? entry.pacing : { profile: null, fastLocal: null },
    historicalWatchedSync: typeof entry.historicalWatchedSync === "boolean" ? entry.historicalWatchedSync : null,
    seerrInclude: typeof entry.seerrInclude === "boolean" ? entry.seerrInclude : serverOwned !== false,
    upNextMirror: typeof entry.upNextMirror === "boolean" ? entry.upNextMirror : null,
    ratingSync: entry.ratingSync ?? null,
    forceSyncEnabled: typeof entry.forceSyncEnabled === "boolean" ? entry.forceSyncEnabled : true,
    libraryMonitoring: isObj(entry.libraryMonitoring) ? entry.libraryMonitoring : null,
    raw: entry,
  };
}

function compareConnections(a, b) {
  const providerDelta = MEDIA_SERVER_PROVIDERS.indexOf(a.provider) - MEDIA_SERVER_PROVIDERS.indexOf(b.provider);
  if (providerDelta !== 0) return providerDelta;
  if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
  if (a.linkedViaAdmin !== b.linkedViaAdmin) return a.linkedViaAdmin ? 1 : -1;
  const ownedRank = (val) => (val === true ? 2 : val === false ? 0 : 1);
  const ownedDelta = ownedRank(b.serverOwned) - ownedRank(a.serverOwned);
  if (ownedDelta !== 0) return ownedDelta;
  const nameDelta = a.serverName.toLowerCase().localeCompare(b.serverName.toLowerCase());
  return nameDelta !== 0 ? nameDelta : a.connectionId.localeCompare(b.connectionId);
}

/** Normalize and stably sort configured (or all) media-server connections from config. */
export function listConfiguredConnections(config, { includeUnconfigured = false } = {}) {
  if (!isObj(config)) return [];
  const rawList = [];
  const source = config.connections;
  if (Array.isArray(source)) {
    for (const item of source) { const c = normalizeConnectionRecord(item); if (c) rawList.push(c); }
  } else if (isObj(source)) {
    for (const [key, item] of Object.entries(source)) { const c = normalizeConnectionRecord(item, { connectionIdHint: key }); if (c) rawList.push(c); }
  }
  if (!rawList.length) {
    for (const provider of MEDIA_SERVER_PROVIDERS) {
      if (!isObj(config[provider])) continue;
      const c = normalizeConnectionRecord(config[provider], { providerHint: provider, isLegacy: true });
      if (c) rawList.push(c);
    }
  }
  const filtered = includeUnconfigured ? rawList : rawList.filter((c) => c.configured && !c.raw?.disabled && cleanStr(c.raw?.status).toLowerCase() !== "disabled");
  return filtered.sort(compareConnections);
}

/** Count configured, non-disabled media-server connections per provider. */
export function countConnectionsByProvider(config) {
  const counts = { plex: 0, emby: 0, jellyfin: 0, silo: 0 };
  for (const conn of listConfiguredConnections(config)) counts[conn.provider] += 1;
  return counts;
}

function countDistinctPeerConnectionIds(items, provider) {
  if (!Array.isArray(items) || !provider) return 0;
  const ids = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object" || normalizeMediaProvider(item.provider || item.target) !== provider) continue;
    const id = cleanStr(item.connectionId || item.connection_id || item.id);
    if (id) ids.add(id);
  }
  return ids.size;
}

/** Return true when 2+ connections exist for `provider` in config or an explicit item list. */
export function hasMultipleConnectionsForProvider(config, provider, peerTargets = null) {
  const normalized = normalizeMediaProvider(provider);
  if (!normalized) return false;
  if (Array.isArray(config)) return countDistinctPeerConnectionIds(config, normalized) >= 2;
  return countConnectionsByProvider(config)[normalized] >= 2 || countDistinctPeerConnectionIds(peerTargets, normalized) >= 2;
}

/** Resolve a normalized connection by connectionId, serverId, provider, or target object. */
export function findConnection(config, ref) {
  if (!ref) return null;
  const connections = listConfiguredConnections(config, { includeUnconfigured: true });
  if (!connections.length) return null;
  const ordered = [...connections.filter((c) => c.configured), ...connections.filter((c) => !c.configured)];
  if (typeof ref === "string") {
    const key = cleanStr(ref);
    if (!key) return null;
    const provider = normalizeMediaProvider(key);
    return ordered.find((c) => c.connectionId === key) || ordered.find((c) => c.serverId === key) || (provider ? ordered.find((c) => c.provider === provider) || null : null);
  }
  if (typeof ref !== "object") return null;
  const connId = cleanStr(ref.connectionId || ref.connection_id);
  const serverId = cleanStr(ref.serverId || ref.server_id);
  const provider = normalizeMediaProvider(ref.provider || ref.target);
  if (connId) {
    return ordered.find((c) => c.connectionId === connId) || (serverId ? ordered.find((c) => c.serverId === serverId && (!provider || c.provider === provider)) : null) || null;
  }
  if (serverId) return ordered.find((c) => c.serverId === serverId && (!provider || c.provider === provider)) || null;
  return provider ? ordered.find((c) => c.provider === provider) || null : null;
}

/** Return the ownership tag ("Admin-linked", "Shared", or "Owned") for a connection. */
export function connectionOwnershipTag(conn) {
  if (conn?.linkedViaAdmin) return "Admin-linked";
  return conn?.serverOwned === false ? "Shared" : "Owned";
}

/** Return the human-readable sync role label for a connection's sync preset. */
export function connectionSyncRoleLabel(conn) {
  return SYNC_ROLE_LABELS[cleanStr(conn?.sync?.preset).toLowerCase()] || "Two-way";
}

function resolveTargetContext(config, target) {
  const targetObj = isObj(target) ? target : null;
  const conn = findConnection(config, target);
  const provider = normalizeProviderKey(targetObj?.provider || targetObj?.target || conn?.provider || (typeof target === "string" ? target : ""));
  return {
    targetObj, conn, provider,
    platformLabel: providerDisplayName(provider),
    serverName: cleanStr(targetObj?.serverName || targetObj?.server_name || conn?.serverName),
    profileName: cleanStr(targetObj?.profileName || targetObj?.profile_name || conn?.profileName),
  };
}

function hasDuplicateServerName(config, provider, serverName, peerList) {
  const needle = cleanStr(serverName).toLowerCase();
  if (!needle) return false;
  const seenIds = new Set();
  let matches = 0;
  const inspect = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!isObj(item) || normalizeMediaProvider(item.provider || item.target) !== provider) continue;
      const name = cleanStr(item.serverName || item.server_name).toLowerCase();
      if (name !== needle) continue;
      const id = cleanStr(item.connectionId || item.connection_id || item.id);
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      matches += 1;
    }
  };
  if (!Array.isArray(config)) inspect(listConfiguredConnections(config));
  inspect(peerList);
  return matches >= 2;
}

/** Format a server label per Decision A4: platform name alone when single, serverName (plus profile for duplicate Silo servers) when multi. */
export function formatServerLabel(config, target, { includeProviderPrefix = false, peerTargets = null } = {}) {
  const { provider, platformLabel, serverName, profileName } = resolveTargetContext(config, target);
  if (!MEDIA_SERVER_PROVIDERS.includes(provider)) return platformLabel;
  const peerList = Array.isArray(peerTargets) ? peerTargets : (Array.isArray(config) ? config : null);
  if (!hasMultipleConnectionsForProvider(config, provider, peerList)) return platformLabel;
  let disambiguator = serverName;
  if (provider === "silo" && profileName) {
    if (!serverName) disambiguator = profileName;
    else if (hasDuplicateServerName(config, provider, serverName, peerList)) disambiguator = `${serverName} · ${profileName}`;
  }
  if (!disambiguator) return platformLabel;
  return includeProviderPrefix ? `${platformLabel} (${disambiguator})` : disambiguator;
}

/** Format a rich tooltip including platform, server name, profile (for Silo), and ownership tag. */
export function formatServerTooltip(config, target) {
  const { targetObj, conn, provider, platformLabel, serverName, profileName } = resolveTargetContext(config, target);
  if (!MEDIA_SERVER_PROVIDERS.includes(provider)) return platformLabel;
  const hasOwnership = Boolean(conn || targetObj?.linkedViaAdmin !== undefined || targetObj?.serverOwned !== undefined);
  const tag = hasOwnership ? connectionOwnershipTag({ linkedViaAdmin: targetObj?.linkedViaAdmin ?? conn?.linkedViaAdmin, serverOwned: targetObj?.serverOwned ?? conn?.serverOwned }) : "";
  const detail = [serverName, provider === "silo" ? profileName : ""].filter(Boolean).join(" · ");
  if (detail && tag) return `${platformLabel} · ${detail} (${tag})`;
  return detail ? `${platformLabel} · ${detail}` : (tag ? `${platformLabel} (${tag})` : platformLabel);
}

/** Normalize /api/media-app-links entries while preserving sibling servers on the same platform. */
export function normalizeAppLinksList(config, links) {
  if (!Array.isArray(links)) return [];
  const validLinks = links.filter((link) => isObj(link) && cleanStr(link.target || link.provider));
  const seenKeys = new Set();
  const normalized = [];

  for (const link of validLinks) {
    const conn = findConnection(config, link);
    const provider = normalizeProviderKey(link.provider || link.target || conn?.provider);
    const target = normalizeProviderKey(link.target || provider);
    const connectionId = cleanStr(link.connectionId || link.connection_id || conn?.connectionId);
    const key = connectionId || target;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const serverId = cleanStr(link.serverId || link.server_id || conn?.serverId);
    const serverName = cleanStr(link.serverName || link.server_name || conn?.serverName);
    const profileName = cleanStr(link.profileName || link.profile_name || conn?.profileName);
    const serverOwned = typeof link.serverOwned === "boolean" ? link.serverOwned : (conn?.serverOwned ?? null);
    const peerRef = { provider, target, connectionId, serverId, serverName, profileName, serverOwned, linkedViaAdmin: link.linkedViaAdmin ?? conn?.linkedViaAdmin };
    normalized.push({
      key, target, provider, connectionId, serverId, serverName, serverOwned, url: cleanStr(link.url),
      ...(["plex", "emby", "silo"].includes(target) ? pickAppUrls(link.appUrls) : {}),
      iconUrl: cleanStr(link.iconUrl) || (MEDIA_SERVER_PROVIDERS.includes(provider) ? `/icons/${provider}.svg?v=2.8.0.0.12` : ""),
      label: cleanStr(link.label) || providerDisplayName(provider),
      displayLabel: formatServerLabel(config, peerRef, { peerTargets: validLinks }),
      tooltip: formatServerTooltip(config, peerRef),
    });
  }
  return normalized;
}

function normalizeDispatchStatus(value) {
  const status = cleanStr(value).toLowerCase().replace(/[\s-]+/g, "_");
  if (["fulfilled", "ok", "complete", "completed"].includes(status)) return "success";
  if (["queued", "in_progress", "checking"].includes(status)) return "pending";
  if (["failed", "failure", "timeout"].includes(status)) return "error";
  if (["not_found", "not_attempted", "unavailable"].includes(status)) return "skipped";
  return status || "unknown";
}

function parseDispatchTargetsPayload(entry) {
  if (!entry) return { rawTargets: [], dispatchSettled: false };
  if (Array.isArray(entry.targetStates) && entry.targetStates.length > 0) {
    return { rawTargets: entry.targetStates, dispatchSettled: Boolean(entry.settled) };
  }
  let rawDispatch = entry.sync_dispatch_json ?? entry.syncDispatchJson;
  if (typeof rawDispatch === "string") {
    const trimmed = rawDispatch.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { rawTargets: [], dispatchSettled: false };
    try { rawDispatch = JSON.parse(trimmed); } catch { return { rawTargets: [], dispatchSettled: false }; }
  }
  if (Array.isArray(rawDispatch)) return { rawTargets: rawDispatch, dispatchSettled: false };
  if (!isObj(rawDispatch)) return { rawTargets: [], dispatchSettled: false };

  const targetsNode = rawDispatch.targets ?? rawDispatch.targetStates;
  if (Array.isArray(targetsNode)) return { rawTargets: targetsNode, dispatchSettled: Boolean(rawDispatch.settled) };
  if (isObj(targetsNode)) {
    const rawTargets = Object.entries(targetsNode).map(([mapKey, val]) => (isObj(val) ? { connectionId: val.connectionId || mapKey, ...val } : null)).filter(Boolean);
    return { rawTargets, dispatchSettled: Boolean(rawDispatch.settled) };
  }
  return { rawTargets: [], dispatchSettled: Boolean(rawDispatch.settled) };
}

/** Parse per-target dispatch states from `targetStates` or `sync_dispatch_json` with multi-server labels. */
export function normalizeTargetDispatchStates(config, entry) {
  const { rawTargets, dispatchSettled } = parseDispatchTargetsPayload(entry);
  if (!rawTargets.length) return [];

  const preliminary = [];
  for (const item of rawTargets) {
    if (!isObj(item)) continue;
    const conn = findConnection(config, item);
    const provider = normalizeProviderKey(item.provider || item.target || conn?.provider);
    if (!provider) continue;
    const connectionId = cleanStr(item.connectionId || item.connection_id || conn?.connectionId);
    const baseKey = connectionId || provider;
    const status = normalizeDispatchStatus(item.status);
    preliminary.push({
      key: item.kind === "progress" ? `${baseKey}:progress` : baseKey, connectionId, provider,
      serverId: cleanStr(item.serverId || item.server_id || conn?.serverId),
      serverName: cleanStr(item.serverName || item.server_name || conn?.serverName),
      profileName: cleanStr(item.profileName || item.profile_name || conn?.profileName),
      serverOwned: item.serverOwned ?? conn?.serverOwned, linkedViaAdmin: item.linkedViaAdmin ?? conn?.linkedViaAdmin,
      status, reason: cleanStr(item.detail) || cleanStr(item.message) || cleanStr(item.reason),
      settled: typeof item.settled === "boolean" ? item.settled : (dispatchSettled || SETTLED_STATUSES.has(status)),
      retryable: typeof item.retryable === "boolean" ? item.retryable : (status === "error" && RETRYABLE_TARGETS.has(provider)),
    });
  }
  return preliminary.map(({ serverOwned, linkedViaAdmin, profileName, ...rest }) => ({
    ...rest,
    displayLabel: formatServerLabel(config, { ...rest, profileName }, { peerTargets: preliminary }),
    tooltip: formatServerTooltip(config, { ...rest, profileName, serverOwned, linkedViaAdmin }),
  }));
}
