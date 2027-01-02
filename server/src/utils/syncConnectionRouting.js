// Per-connection sync target routing, scope-key builders, and result summarization.
// Keeps multi-server connection routing and key scoping out of syncOrchestrator.js.
import { isOlderCompanionSource } from "./companion/sources.js";
import { canReceiveState, canSendState } from "./syncRoles.js";
import { MEDIA_PROVIDERS, listEffectiveServerConnections, providerSupportsWatchedSync } from "./connectionConfig.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { showTitleFrom } from "./dataRepo.js";
import { PLEX_ALREADY_MATCHING_DETAIL, TARGET_DECISIONS } from "./watchSyncPolicy.js";
import { statusWithSkips } from "./syncHistoryTelemetry.js";
import { recognisedTitleKey, recognisedShowTitleKey } from "./mediaRecordIdentity.js";

function cleanText(value = "") {
  return String(value ?? "").trim();
}

function sourceMediaProvider(source = "") {
  const baseSource = cleanText(source).toLowerCase();
  if (!baseSource) return "";
  return MEDIA_PROVIDERS.find((platform) => baseSource === platform || baseSource.startsWith(platform)) || "";
}

function isLegacyConnectionId(provider, connectionId) {
  const cleanProvider = cleanText(provider).toLowerCase();
  const cleanConn = cleanText(connectionId);
  return Boolean(cleanConn && cleanProvider && cleanConn.toLowerCase() === `legacy:${cleanProvider}`);
}

export function normalizeCachePart(value) {
  return String(value ?? "none").trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, "-");
}

/**
 * Scope key for loop keys, outbound marks, rail-refresh markers, and leases.
 * Uses `${provider}:${connectionId}` for real multi-server connection IDs,
 * and bare `${provider}` when connectionId is omitted or `legacy:${provider}`.
 */
export function targetScopeKey(target, options = {}) {
  const isObj = Boolean(target && typeof target === "object");
  const provider = cleanText(isObj ? (target.provider || target.target) : target).toLowerCase();
  if (!provider) return "unknown";
  const rawConnId = cleanText(
    options && Object.prototype.hasOwnProperty.call(options, "connectionId")
      ? options.connectionId
      : (isObj ? (target.connectionId || target.connection_id || "") : ""),
  );
  if (rawConnId && !isLegacyConnectionId(provider, rawConnId)) {
    return `${provider}:${rawConnId}`;
  }
  return provider;
}

/**
 * Resolve the connectionId for an inbound echo check on `target`.
 * Explicit `options.connectionId` always wins; otherwise inherits
 * `media.sourceConnectionId || media.connectionId` only when the media's source
 * matches `target` (or is unspecified) so cross-provider checks never leak
 * another provider's connectionId.
 */
export function inboundTargetConnectionId(media = {}, target = "", options = {}) {
  if (options && Object.prototype.hasOwnProperty.call(options, "connectionId")) {
    return cleanText(options.connectionId);
  }
  if (target && typeof target === "object") {
    return cleanText(target.connectionId || target.connection_id);
  }
  const targetProvider = cleanText(target).toLowerCase();
  const mediaSource = cleanText(media?.source || media?.provider).toLowerCase();
  const sourceMatches = !mediaSource
    || !targetProvider
    || mediaSource === targetProvider
    || mediaSource.startsWith(`${targetProvider}_`);
  if (!sourceMatches) return "";
  return cleanText(
    media?.sourceConnectionId
      || media?.source_connection_id
      || media?.connectionId
      || media?.connection_id,
  );
}

export function mediaCacheParts(media = {}) {
  const coordinates = [
    normalizeCachePart(media.type),
    normalizeCachePart(media.season),
    normalizeCachePart(media.episode),
  ].join(":");

  // Emby/Jellyfin can send a played callback without provider ids. Their
  // native item id is still stable across the outbound mark and the callback,
  // so keep it alongside the provider/title fallbacks for echo detection.
  const itemKey = media.itemId ? `${coordinates}:item:${normalizeCachePart(media.itemId)}` : "";

  const providerKeys = Object.entries(media.ids || {})
    .filter(([, value]) => Boolean(value))
    .map(([provider, value]) => `${coordinates}:${normalizeCachePart(provider)}:${normalizeCachePart(value)}`);

  // The title key is always included, never only as a fallback. An outbound
  // sync for a record Plekt holds no provider ids for claims title keys,
  // while the echo the target server sends back carries that server's own
  // imdb/tmdb/tvdb ids and so checks provider keys. Built from a canonicalized
  // show/movie title so trailing-year differences match across platforms.
  const rawTitleForKey = media.type === "episode"
    ? (media.show_title || media.showTitle || showTitleFrom(media.title || ""))
    : media.title;
  // A guard recognises: another server may punctuate the name differently.
  const canonicalTitleForKey = rawTitleForKey
    ? (media.type === "episode" ? recognisedShowTitleKey(rawTitleForKey) : recognisedTitleKey(rawTitleForKey))
    : "";
  const titleKey = canonicalTitleForKey ? `${coordinates}:title:${canonicalTitleForKey}` : "";
  return [...new Set([itemKey, ...providerKeys, titleKey].filter(Boolean))];
}

export function targetCacheKeys(media, target, prefix = "loop", options = {}) {
  const scope = targetScopeKey(target, options);
  const source = sourceMediaProvider(media?.source);
  const sourceConn = cleanText(media?.sourceConnectionId || media?.source_connection_id || media?.connectionId || media?.connection_id);
  const targetProvider = cleanText(typeof target === "object" ? target.provider || target.target : target).toLowerCase();
  const targetConn = cleanText(options.connectionId || (typeof target === "object" && (target.connectionId || target.connection_id)));
  const foreignItem = source && (source !== targetProvider || (sourceConn && targetConn && sourceConn !== targetConn));
  const hasIds = Object.values(media?.ids || {}).some(Boolean);
  return mediaCacheParts(media)
    .filter((part) => !(foreignItem && part.includes(":item:")))
    .filter((part) => !(prefix === "progress_loop" && media?.type !== "episode" && hasIds && part.includes(":title:")))
    .map((part) => `${prefix}:${part}:target:${normalizeCachePart(scope)}`);
}

export function railRefreshKey(media, target, options = {}) {
  const itemId = cleanText(media?.itemId || media?.provider_item_id);
  if (!itemId || !target) return "";
  const scope = targetScopeKey(target, options);
  return `rail_refresh:item:${normalizeCachePart(itemId)}:target:${normalizeCachePart(scope)}`;
}

function isConnectionLibraryReady(config, conn) {
  if (Array.isArray(conn?.monitoredLibraryIds) && !config?.libraryMonitoring && !conn?.libraryMonitoring) {
    return conn.monitoredLibraryIds.length > 0;
  }
  if (config?.libraryMonitoring || conn?.libraryMonitoringEnforced || Array.isArray(conn?.monitoredLibraryIds)) {
    const lookupKey = config?.connections?.[conn.connectionId] ? conn.connectionId : conn.provider;
    return getProviderLibrarySelection(config, lookupKey).hasSelectedLibraries;
  }
  return true;
}

function providerEnabledInConfig(config, platform, stateType, isRestore) {
  const connections = config?.connections && typeof config.connections === "object"
    ? Object.entries(config.connections).filter(([, entry]) => entry && entry.provider === platform)
    : [];
  if (connections.length > 0) {
    return connections.some(([id, entry]) => (
      !entry.disabled
      && entry.status !== "disabled"
      && (platform !== "silo" || entry.writebackConfigured === true)
      && (isRestore || canReceiveState(config, cleanText(entry.connectionId || id), stateType))
    ));
  }
  return !config?.[platform]?.disabled
    && (platform !== "silo" || config?.silo?.writebackConfigured === true)
    && (isRestore || canReceiveState(config, platform, stateType));
}

// True when at least one enabled Silo connection has its Watch Sync writeback
// set up, the same gate the dispatcher uses before writing to Silo.
export function siloWritebackReady(config = {}) {
  return providerEnabledInConfig(config, "silo", "watched", true);
}

// A Silo write older than Silo's own last change for the item is refused
// (siloWriteback.js "silo_newer_local_state"). Restores keep the original
// watch dates, so they count this as an expected skip (user decision,
// 18 December 2026), not a restore issue.
export function siloKeptNewerState(targetState = {}) {
  return targetState?.status === "skipped" && targetState?.reason === "silo_newer_local_state";
}

/**
 * Pure platform-level routing preserved for backwards compatibility.
 * Does not require live credentials so standalone routing callers and tests
 * continue to work with partial/empty configs.
 */
export function getTargetsForSource(source = "manual", config = {}, stateType = "watched") {
  const baseSource = cleanText(source || "manual").toLowerCase();
  const isRestore = baseSource.startsWith("restore");
  if (isRestore) {
    // A restore is an explicit authoritative projection. It must not inherit
    // a normal server's source/destination role and silently omit the very
    // app it is meant to repair.
    return MEDIA_PROVIDERS.filter((platform) => providerSupportsWatchedSync(platform) && providerEnabledInConfig(config, platform, stateType, true));
  }
  const srcProvider = sourceMediaProvider(baseSource);
  const candidates = srcProvider
    ? MEDIA_PROVIDERS.filter((platform) => platform !== srcProvider && providerSupportsWatchedSync(platform))
    : MEDIA_PROVIDERS.filter((platform) => providerSupportsWatchedSync(platform));
  return candidates.filter((platform) => providerEnabledInConfig(config, platform, stateType, false));
}

/**
 * Connection-aware target resolution using listEffectiveServerConnections(config).
 * When a media-server origin specifies a connectionId or serverId, sibling
 * connections of the same provider (e.g. Plex A -> Plex B) are included.
 * When neither is specified, legacy platform-level exclusion is preserved.
 */
export function getTargetConnectionsForSource(source = "manual", config = {}, stateType = "watched", options = {}) {
  const baseSource = cleanText(source || "manual").toLowerCase();
  const isRestore = baseSource.startsWith("restore");
  const srcProvider = isRestore ? "" : sourceMediaProvider(baseSource);
  const media = options?.media || {};
  const originConnectionId = cleanText(
    options?.originConnectionId
      ?? options?.sourceConnectionId
      ?? media.sourceConnectionId
      ?? media.source_connection_id
      ?? media.connectionId
      ?? media.connection_id,
  );
  const originServerId = cleanText(
    options?.originServerId
      ?? options?.sourceServerId
      ?? media.sourceServerId
      ?? media.source_server_id
      ?? media.serverId
      ?? media.server_id,
  );
  const enforceLibraryMonitoring = options?.enforceLibraryMonitoring !== false;

  const effective = listEffectiveServerConnections(config, { includeDisabled: false });
  const origin = originConnectionId ? effective.find((c) => c.connectionId === originConnectionId) : null;
  const hasMatchingOriginServer = Boolean(
    originServerId && effective.some((c) => (!srcProvider || c.provider === srcProvider) && c.serverId === originServerId),
  );

  const descriptors = [];
  for (const conn of effective) {
    const provider = conn.provider;
    if (!providerSupportsWatchedSync(provider)) continue;
    if (provider === "silo" && conn.writebackConfigured !== true) continue;
    const isLegacy = Boolean(conn.isLegacy || isLegacyConnectionId(provider, conn.connectionId));
    const connectionId = isLegacy ? "" : cleanText(conn.connectionId);

    if (!isRestore && srcProvider) {
      if (originConnectionId || originServerId) {
        if (originConnectionId && conn.connectionId === originConnectionId) continue;
        if (originServerId && conn.provider === srcProvider && conn.serverId === originServerId) {
          if (provider !== "silo" || !origin?.profileId || !conn.profileId || conn.profileId === origin.profileId) continue;
        }
        if (isLegacy && conn.provider === srcProvider && !origin && !hasMatchingOriginServer) continue;
      } else if (conn.provider === srcProvider) {
        continue;
      }
    }

    if (!isRestore) {
      const roleKey = config?.connections?.[conn.connectionId] ? conn.connectionId : provider;
      if (!canReceiveState(config, roleKey, stateType)) continue;
    }

    if (enforceLibraryMonitoring && !isConnectionLibraryReady(config, conn)) continue;

    descriptors.push({
      targetKey: connectionId || provider,
      provider,
      connectionId,
      serverId: cleanText(conn.serverId),
      serverName: cleanText(conn.serverName),
      config: conn,
      serverOwned: conn.serverOwned ?? null,
    });
  }

  return descriptors;
}

function matchesRequestedConnection(desc, requestedEntry) {
  if (typeof requestedEntry === "string") {
    const clean = cleanText(requestedEntry);
    if (!clean) return false;
    return (desc.connectionId && desc.connectionId === clean)
      || desc.targetKey === clean
      || desc.provider === clean.toLowerCase();
  }
  if (!requestedEntry || typeof requestedEntry !== "object") return false;
  const reqConnId = cleanText(requestedEntry.connectionId || requestedEntry.connection_id || requestedEntry.id);
  const reqProvider = cleanText(requestedEntry.provider || requestedEntry.target).toLowerCase();
  const reqServerId = cleanText(requestedEntry.serverId || requestedEntry.server_id);
  if (reqConnId) {
    if (desc.connectionId) return desc.connectionId === reqConnId;
    if (isLegacyConnectionId(desc.provider, reqConnId)) return true;
    return false;
  }
  if (reqServerId) {
    return desc.serverId === reqServerId && (!reqProvider || desc.provider === reqProvider);
  }
  if (reqProvider) {
    return desc.provider === reqProvider;
  }
  return false;
}

export function targetsForMedia(media = {}, config = {}, stateType = "watched") {
  const descriptors = getTargetConnectionsForSource(media.source, config, stateType, { media });
  if (Array.isArray(media.syncTargetConnections)) {
    return descriptors.filter((desc) => media.syncTargetConnections.some((entry) => matchesRequestedConnection(desc, entry)));
  }
  if (Array.isArray(media.syncTargets)) {
    const exact = new Set(media.syncTargets.map((target) => cleanText(target)).filter(Boolean));
    const lower = new Set(media.syncTargets.map((target) => cleanText(target).toLowerCase()).filter(Boolean));
    return descriptors.filter((desc) => (
      lower.has(desc.provider)
      || (desc.connectionId && (exact.has(desc.connectionId) || lower.has(desc.connectionId.toLowerCase())))
      || exact.has(desc.targetKey)
    ));
  }
  return descriptors;
}

export function canSourceSendState(config = {}, media = {}, stateType = "watched") {
  const source = cleanText(media?.source).toLowerCase();
  if (isOlderCompanionSource(source)) return false;
  const sourceConnId = cleanText(
    media?.sourceConnectionId
      || media?.source_connection_id
      || media?.connectionId
      || media?.connection_id,
  );
  if (sourceConnId && config?.connections?.[sourceConnId]) {
    return canSendState(config, sourceConnId, stateType);
  }
  return canSendState(config, source, stateType);
}

export function allSyncDestinationsDisabled(config = {}) {
  const connections = config?.connections && typeof config.connections === "object"
    ? Object.values(config.connections).filter((entry) => entry && typeof entry === "object")
    : [];
  if (connections.length > 0) {
    const allConnsDisabled = connections.every((entry) => entry.disabled === true || entry.status === "disabled");
    const anyLegacyEnabled = MEDIA_PROVIDERS.some((platform) => (
      config?.[platform]
      && !config[platform].disabled
      && !config[platform].linkedViaAdmin
      && (!config[platform].connectionId || !config.connections?.[config[platform].connectionId])
      && Boolean(config[platform].baseUrl)
    ));
    return allConnsDisabled && !anyLegacyEnabled;
  }
  return MEDIA_PROVIDERS.every((platform) => !providerEnabledInConfig(config, platform, "watched", true));
}

export function targetStateMetadata(target) {
  if (target && typeof target === "object") {
    const provider = cleanText(target.provider || target.target).toLowerCase();
    return {
      target: provider,
      provider,
      connectionId: cleanText(target.connectionId || target.connection_id),
      serverId: cleanText(target.serverId || target.server_id),
      serverName: cleanText(target.serverName || target.server_name),
    };
  }
  const provider = cleanText(target).toLowerCase();
  return {
    target: provider,
    provider,
    connectionId: "",
    serverId: "",
    serverName: "",
  };
}

export function targetLabel(target) {
  if (target && typeof target === "object") {
    const provider = cleanText(target.provider || target.target).toLowerCase();
    const base = provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : "Unknown";
    const serverName = cleanText(target.serverName || target.server_name);
    const connId = cleanText(target.connectionId || target.connection_id);
    if (connId && serverName) return `${base} (${serverName})`;
    return base;
  }
  const text = cleanText(target);
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "Unknown";
}

export function formatTargetList(targets = []) {
  const labels = targets.map(targetLabel);
  if (!labels.length) return "no targets";
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(", ")} & ${labels.at(-1)}`;
}

// `policyStates` carries targets the provider matrix removed before dispatch
// (see watchSyncPolicy.js). They are real, reported outcomes - not failures,
// and never retryable - so they belong in targetStates and in the summary text,
// but must not be counted as errors or as missing library items.
export function summarizeResults(targets, results, policyStates = []) {
  const successfulTargets = [];
  const alreadyMatchingTargets = [];
  const failedTargets = [];
  const missingTargets = [];
  const deferredTargets = [];
  const policySkippedTargets = [...policyStates];
  const targetStates = policyStates.map((entry) => ({
    ...targetStateMetadata(entry),
    status: "skipped",
    decision: entry.decision || TARGET_DECISIONS.SKIPPED_BY_POLICY,
    detail: entry.detail || "Skipped by the configured sync policy",
  }));

  if (!targets.length && !policySkippedTargets.length) {
    return {
      status: "skipped",
      details: "No enabled sync destinations.",
      targetStates,
    };
  }

  results.forEach((result, index) => {
    const target = targets[index];
    const meta = targetStateMetadata(target);
    if (result.status === "rejected") {
      failedTargets.push(target);
      targetStates.push({ ...meta, status: "error", decision: TARGET_DECISIONS.FAILED, detail: String(result.reason?.message || result.reason) });
      return;
    }

    if (result.value?.status === "skipped_by_policy") {
      policySkippedTargets.push(target);
      targetStates.push({
        ...meta,
        status: "skipped",
        decision: TARGET_DECISIONS.SKIPPED_BY_POLICY,
        detail: result.value?.detail || "Skipped by the configured sync policy",
      });
      return;
    }

    if (result.value?.status === "not_found") {
      missingTargets.push(target);
      targetStates.push({
        ...meta,
        status: "skipped",
        decision: TARGET_DECISIONS.UNSUPPORTED,
        detail: result.value?.detail || "No matching item found",
      });
      return;
    }

    if (result.value?.deferred || result.value?.status === "deferred") {
      deferredTargets.push(target);
      targetStates.push({ ...meta, status: "skipped", detail: result.value?.detail || "A newer state took precedence" });
      return;
    }

    // The provider already agreed with Plekt, so no write was made. That is
    // the desired end state, not a skip to retry - and for Plex it is what
    // keeps a reconcile pass from refreshing its activity timestamp forever.
    if (result.value?.status === "already_matching") {
      alreadyMatchingTargets.push(target);
      successfulTargets.push(target);
      targetStates.push({
        ...meta,
        status: "success",
        decision: TARGET_DECISIONS.ALREADY_MATCHING,
        detail: result.value?.detail || PLEX_ALREADY_MATCHING_DETAIL,
        itemId: result.value?.itemId || "",
        itemIds: Array.isArray(result.value?.itemIds) ? result.value.itemIds : undefined,
      });
      return;
    }

    successfulTargets.push(target);
    targetStates.push({
      ...meta,
      status: "success",
      decision: TARGET_DECISIONS.SENT,
      detail: [result.value?.httpStatus ? `${result.value.httpStatus} OK` : "Marked played", result.value?.progressClearError && `resume progress not cleared (${result.value.progressClearError})`].filter(Boolean).join("; "),
      itemId: result.value?.itemId || "",
      itemIds: Array.isArray(result.value?.itemIds) ? result.value.itemIds : undefined,
      httpStatus: result.value?.httpStatus || null,
    });
  });

  const policyNote = policySkippedTargets.length
    ? `${formatTargetList(policySkippedTargets)} skipped by the historical sync policy`
    : "";
  const matchNote = alreadyMatchingTargets.length
    ? `${formatTargetList(alreadyMatchingTargets)} already matching`
    : "";

  if (failedTargets.length) {
    return {
      status: successfulTargets.length ? "partial" : "error",
      details: [`Synced to ${formatTargetList(successfulTargets)}; failed ${formatTargetList(failedTargets)}`, matchNote, policyNote].filter(Boolean).join("; "),
      targetStates,
      deferred: deferredTargets.length > 0,
    };
  }

  if (missingTargets.length || deferredTargets.length) {
    const skippedTargets = [...missingTargets, ...deferredTargets];
    return {
      status: successfulTargets.length ? "partial" : "skipped",
      details: [
        deferredTargets.length
          ? `Synced to ${formatTargetList(successfulTargets)}; held ${formatTargetList(skippedTargets)} for a newer state`
          : `Synced to ${formatTargetList(successfulTargets)}; no match on ${formatTargetList(missingTargets)}`,
        matchNote,
        policyNote,
      ].filter(Boolean).join("; "),
      targetStates,
      deferred: deferredTargets.length > 0,
    };
  }

  if (policySkippedTargets.length) {
    return {
      status: statusWithSkips(targetStates),
      details: successfulTargets.length
        ? [`Synced to ${formatTargetList(successfulTargets)}`, matchNote, policyNote].filter(Boolean).join("; ")
        : policyNote,
      targetStates,
    };
  }

  return {
    status: "success",
    details: [`Successfully synced to ${formatTargetList(successfulTargets)}`, matchNote].filter(Boolean).join("; "),
    targetStates,
  };
}

// `leftOut` carries servers the title was left out of on the Initial sync page: reported, never retried.
export function summarizeProgressResults(targets, results, leftOut = []) {
  const successfulTargets = [];
  const failedTargets = [];
  const missingTargets = [];
  const skippedTargets = [...leftOut];
  const targetStates = leftOut.map((entry) => ({ ...targetStateMetadata(entry), status: "skipped", decision: entry.decision, detail: entry.detail }));

  if (!targets.length) {
    return {
      status: "skipped",
      details: leftOut[0]?.detail || "No enabled sync destinations for resume progress.",
      targetStates,
    };
  }

  results.forEach((result, index) => {
    const target = targets[index];
    const meta = targetStateMetadata(target);
    if (result.status === "rejected") {
      failedTargets.push(target);
      targetStates.push({ ...meta, status: "error", detail: String(result.reason?.message || result.reason) });
      return;
    }

    if (result.value?.status === "not_found") {
      missingTargets.push(target);
      targetStates.push({ ...meta, status: "skipped", detail: "No matching item found" });
      return;
    }

    if (result.value?.status === "skipped") {
      skippedTargets.push(target);
      targetStates.push({ ...meta, status: "skipped", detail: result.value?.detail || "Progress update skipped" });
      return;
    }

    successfulTargets.push(target);
    targetStates.push({
      ...meta,
      status: "success",
      detail: result.value?.positionMs ? `Resume set to ${Math.round(result.value.positionMs / 1000)}s` : "Resume position updated",
      itemId: result.value?.itemId || "",
      itemIds: Array.isArray(result.value?.itemIds) ? result.value.itemIds : undefined,
      positionMs: result.value?.positionMs ?? null,
      httpStatus: result.value?.httpStatus || null,
    });
  });

  if (failedTargets.length) {
    return {
      status: successfulTargets.length ? "partial" : "error",
      details: `Progress synced to ${formatTargetList(successfulTargets)}; failed ${formatTargetList(failedTargets)}`,
      targetStates,
    };
  }

  if (missingTargets.length || skippedTargets.length) {
    return {
      status: statusWithSkips(targetStates),
      details: `Progress synced to ${formatTargetList(successfulTargets)}; no update on ${formatTargetList([...missingTargets, ...skippedTargets])}`,
      targetStates,
    };
  }

  return {
    status: "success",
    details: `Successfully synced resume progress to ${formatTargetList(successfulTargets)}`,
    targetStates,
  };
}

/**
 * Lists libraries across ALL enabled effective server connections (Plex, Emby, Jellyfin, Silo)
 * for GET /api/sync/libraries, tagging each library with connectionId/serverId/serverName.
 */
export async function listAllSyncLibraries(config = {}, { listPlexLibraries, listEmbyLibraries, listJellyfinLibraries, listSiloLibraries } = {}) {
  const listByProvider = {
    plex: listPlexLibraries,
    emby: listEmbyLibraries,
    jellyfin: listJellyfinLibraries,
    silo: listSiloLibraries,
  };
  const libraries = [];
  const errors = [];
  const connections = listEffectiveServerConnections(config, { includeDisabled: false });
  await Promise.all(connections.map(async (conn) => {
    const listFn = listByProvider[conn.provider];
    if (typeof listFn !== "function") return;
    const isLegacy = Boolean(conn.isLegacy || isLegacyConnectionId(conn.provider, conn.connectionId));
    const connectionId = isLegacy ? "" : cleanText(conn.connectionId);
    const serverId = cleanText(conn.serverId);
    const serverName = cleanText(conn.serverName);
    const serverOwned = typeof conn.serverOwned === "boolean" ? conn.serverOwned : null;
    try {
      const items = await listFn(conn);
      libraries.push(...(Array.isArray(items) ? items : []).map((library) => ({
        ...library,
        server: conn.provider,
        provider: conn.provider,
        ...(connectionId ? { connectionId } : {}),
        ...(serverId ? { serverId } : {}),
        ...(serverName ? { serverName } : {}),
        ...(serverOwned !== null ? { serverOwned } : {}),
      })));
    } catch (error) {
      errors.push({
        server: conn.provider,
        provider: conn.provider,
        ...(connectionId ? { connectionId } : {}),
        ...(serverId ? { serverId } : {}),
        ...(serverName ? { serverName } : {}),
        error: error?.message || String(error),
      });
    }
  }));
  return { libraries, errors };
}
