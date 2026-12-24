import { activeSyncOperation, loadMediaConfig, loadRuntimeState, SYNC_OPERATION_SCHEDULED } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import { getMediaConnection, listMediaConnections } from "./mediaConnectionRepo.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { ensurePlexServerOwnership } from "./plexTokenManager.js";
import { resolvePlexAccountId } from "./plexClient.js";
import { fetchPlexSessions } from "./liveSessions.js";
import { refreshLiveSessions } from "./liveSessionCompletion.js";
import { listActiveTenants, resolveAdminUserName } from "./tenancy.js";
import { isRecentNowPlayingViewer, recentNowPlayingViewers, viewerPollConnectionIds } from "./liveSessionViewers.js";
import { runWithUserContext } from "./userContext.js";
import { DATA_DIR } from "../paths.js";

function inTenant(tenant, work) {
  return runWithUserContext(tenant, work);
}

function filterSnapshotSessionsForUser(snapshot, serverId, available) {
  if (!snapshot?.ok) return [];
  return (snapshot.sessions || []).filter((session) => {
    const id = String(session.client?.userId ?? "").trim();
    // Anonymous/bypassed playback can report player ID 1 with an empty
    // User element, even when the person intended a shared account.
    if (id === "1" && session.client?.userIdSource === "player") return false;
    return Boolean(serverId && id && available.includes(id));
  });
}

// A missing ID never matches. Deterministic first claimant (admin first) also
// keeps pre-existing duplicate connections from showing the same play twice.
export function routePlexSessions(entries, snapshots) {
  const routed = new Map();
  const claims = new Set();
  for (const entry of entries) {
    if (Array.isArray(entry.plexConnections)) {
      const byConnection = new Map();
      for (const conn of entry.plexConnections) {
        const { connectionId, serverId, userIds = [], owned } = conn;
        const snapshot = serverId ? snapshots.get(serverId) : null;
        // If no owner on this Plekt instance owns this server, let the tenant's
        // own connection poll or read its WS-backed sessions directly.
        if (!snapshot) continue;
        const ids = userIds.map((id) => String(id ?? "").trim()).filter(Boolean);
        const available = ids.filter((id) => !claims.has(`${serverId}:${id}`));
        for (const id of ids) claims.add(`${serverId}:${id}`);
        if (connectionId) {
          byConnection.set(connectionId, {
            ok: Boolean(snapshot.ok),
            sessions: filterSnapshotSessionsForUser(snapshot, serverId, available),
          });
        } else if (owned !== false) {
          continue;
        }
      }
      if (byConnection.size > 0) {
        routed.set(entry.tenant.name, { byConnection });
      }
      continue;
    }

    const { serverId, userIds = [], owned } = entry;
    const snapshot = snapshots.get(serverId);
    if (!snapshot && owned !== false) continue; // Legacy/unknown: retain its own poll.
    const ids = userIds.map((id) => String(id ?? "").trim()).filter(Boolean);
    const available = ids.filter((id) => !claims.has(`${serverId}:${id}`));
    for (const id of ids) claims.add(`${serverId}:${id}`);
    routed.set(entry.tenant.name, {
      ok: snapshot?.ok ?? false,
      sessions: filterSnapshotSessionsForUser(snapshot, serverId, available),
    });
  }
  return routed;
}

async function readTenantConfig() {
  const runtime = await loadRuntimeState();
  const operation = activeSyncOperation(runtime);
  if (operation && operation.kind !== SYNC_OPERATION_SCHEDULED) return null;
  return loadMediaConfig();
}

async function readEntry(tenant) {
  const config = await readTenantConfig();
  if (!config) return null;
  const effectivePlex = listEffectiveServerConnections(config, { provider: "plex" });
  const dbPlexById = new Map(listMediaConnections({ provider: "plex" }).map((row) => [row.id, row]));
  const plexConnections = [];

  for (const conn of effectivePlex) {
    const dbRow = dbPlexById.get(conn.connectionId) || null;
    const isReal = Boolean(conn.connectionId && !conn.isLegacy && !String(conn.connectionId).startsWith("legacy:"));
    let owned = conn.serverOwned ?? dbRow?.serverOwned ?? null;
    if (owned == null && isReal && conn.baseUrl && conn.token) {
      owned = await ensurePlexServerOwnership(conn.connectionId).catch(() => null);
    }
    const userIds = [];
    const remoteUserId = String(dbRow?.remoteUserId || conn.remoteUserId || "").trim();
    if (remoteUserId) userIds.push(remoteUserId);
    // Server-local owner IDs (often 1) can differ from plex.tv's account ID.
    if (owned === true) {
      const localId = await resolvePlexAccountId(conn, { lane: "interactive" }).catch(() => null);
      if (localId != null) userIds.push(String(localId));
      else if (String(conn.username || "").trim()) throw new Error("Unable to resolve Plex owner account ID");
    }
    plexConnections.push({
      connectionId: conn.connectionId,
      serverId: String(conn.serverId || dbRow?.serverId || ""),
      owned,
      userIds: [...new Set(userIds)],
      config: conn,
    });
  }

  const primary = plexConnections.find((item) => item.config?.isPrimary) || plexConnections[0] || null;
  const fallbackConn = !primary && config.plex?.connectionId ? getMediaConnection("plex") : null;
  return {
    tenant,
    config,
    serverId: primary?.serverId || fallbackConn?.serverId || "",
    owned: primary?.owned ?? null,
    userIds: primary?.userIds || (fallbackConn?.remoteUserId ? [fallbackConn.remoteUserId] : []),
    plexConnections,
  };
}

// Viewer short tick: polls only the viewer-poll connections (liveSessionViewers.js)
// of Plekt users with an open dashboard. Plex and every other connection get no request.
async function refreshViewerTenants({ logger, trace }, { tenants, viewerNames, readConfig, qualify, refresh }) {
  let hasActiveSession = false;
  let viewerConnections = 0;
  for (const tenant of tenants) {
    if (!isRecentNowPlayingViewer(tenant.name, viewerNames)) continue;
    try {
      await inTenant(tenant, async () => {
        const config = await readConfig();
        if (!config) return;
        const onlyConnections = await qualify(config);
        if (!onlyConnections.size) return;
        viewerConnections += onlyConnections.size;
        const result = await refresh(config, createLoopStore(), { logger, trace, onlyConnections });
        hasActiveSession ||= result.currentRows.length > 0 || result.pendingConfirmations > 0;
      });
    } catch (error) {
      logger(`Live session viewer check failed for ${tenant.name}: ${error?.message || error}`);
    }
  }
  return { hasActiveSession, failed: false, viewerConnections };
}

// Only normalized session data is handed over. Owner tokens remain inside the
// owner's context; all tracking/completion/writes use the receiving user's config.
// viewerConnections counts viewer-poll connections of users with an open dashboard,
// so the poller knows whether a 30-second idle check has anything to do.
export async function refreshTenantLiveSessions({ logger = () => {}, trace = () => {}, viewerOnly = false } = {}, {
  tenants = [{ name: resolveAdminUserName(), role: "admin", dataDir: DATA_DIR }, ...listActiveTenants()],
  read = readEntry,
  fetchOwner = (entry, conn) => fetchPlexSessions(entry.config, { allUsers: true, connection: conn?.config || null }),
  refresh = refreshLiveSessions,
  viewerNames = recentNowPlayingViewers(),
  readConfig = readTenantConfig,
  qualify = (config) => viewerPollConnectionIds(config),
} = {}) {
  if (viewerOnly) return refreshViewerTenants({ logger, trace }, { tenants, viewerNames, readConfig, qualify, refresh });
  const entries = [];
  let hasActiveSession = false;
  let failed = false;
  for (const tenant of tenants) {
    try {
      const entry = await inTenant(tenant, () => read(tenant));
      if (entry) entries.push(entry);
    } catch (error) {
      failed = true;
      logger(`Live session configuration failed for ${tenant.name}: ${error?.message || error}`);
    }
  }
  const snapshots = new Map();
  for (const entry of entries) {
    const ownerCandidates = Array.isArray(entry.plexConnections)
      ? entry.plexConnections.filter((conn) => conn.owned === true && conn.serverId)
      : (entry.owned === true && entry.serverId ? [{ serverId: entry.serverId, config: null }] : []);
    for (const conn of ownerCandidates) {
      if (snapshots.has(conn.serverId)) continue;
      try {
        snapshots.set(conn.serverId, await inTenant(entry.tenant, () => fetchOwner(entry, conn)));
      } catch {
        snapshots.set(conn.serverId, { ok: false, sessions: [] });
      }
    }
  }
  const routed = routePlexSessions(entries, snapshots);
  let tenantsWithConfiguredServers = 0;
  let tenantsWhereAllServersFailed = 0;
  for (const entry of entries) {
    try {
      const result = await inTenant(entry.tenant, () => refresh(entry.config, createLoopStore(), {
        logger, trace, plexSessions: routed.get(entry.tenant.name),
      }));
      hasActiveSession ||= result.currentRows.length > 0 || result.pendingConfirmations > 0;
      if (Number(result.totalConfiguredConnections || 0) > 0) {
        tenantsWithConfiguredServers += 1;
        if (result.allConfiguredFailed) tenantsWhereAllServersFailed += 1;
      }
    } catch (error) {
      failed = true;
      logger(`Live session refresh failed for ${entry.tenant.name}: ${error?.message || error}`);
    }
  }
  if (!failed && tenantsWithConfiguredServers > 0 && tenantsWhereAllServersFailed >= tenantsWithConfiguredServers) {
    failed = true;
  }
  let viewerConnections = 0;
  if (!hasActiveSession) {
    for (const entry of entries) {
      if (!isRecentNowPlayingViewer(entry.tenant.name, viewerNames)) continue;
      viewerConnections += await inTenant(entry.tenant, () => qualify(entry.config)).then((ids) => ids.size, () => 0);
    }
  }
  return { hasActiveSession, failed, viewerConnections };
}
