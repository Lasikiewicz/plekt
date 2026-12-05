// Plex shares added from the main Plex server's Monitored libraries
// (multi-server decisions 10 to 14). The other servers the connected Plex
// account can reach are listed per server; ticking a library on a server that
// is not connected yet creates that server's own connection and saves its
// library selection. Each share stays its own media_connections row.
import { db, writeAuditLog } from "../db.js";
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { loadMediaConfig, saveConnectionLibraryMonitoring } from "../utils/configStore.js";
import { getOrCreatePlexAuthDevice, getPlexLegacyAuthDevice, listMediaConnections, saveMediaConnection } from "../utils/mediaConnectionRepo.js";
import { getValidPlexToken } from "../utils/plexTokenManager.js";
import { otherPlektUserOnPlexAccount } from "../utils/plexAccountClaims.js";
import { groupPlexShareServers, isPlexAccountAuthKind, plexAccountLayout } from "../utils/plexAccountLayout.js";
import { getConnectionConfig } from "../utils/connectionConfig.js";
import { validateLibrarySelectionSave } from "../utils/librarySelection.js";
import { discoverPlexResourceLibraries, plexLibraryConfig, plexResourceId as resourceId, plexServerCredential as serverCredentialFor, verifyPlexServer } from "../utils/plexServerLibraries.js";
import { clearSeerrMediaStatusCache } from "../utils/mediaAppLinks.js";
import { clearEmptyAppLinksCache } from "./admin.js";
import { plexResources, requireMediaAuthAdmin } from "./mediaAuth.js";

const NO_STORE = { "Cache-Control": "no-store" };

// Resolves the main Plex connection and the account's server list, or a
// reason why shares are unavailable.
async function loadShareContext() {
  const connections = listMediaConnections({ provider: "plex" });
  const { main } = plexAccountLayout(connections);
  if (!main) return { unavailable: "no_account", connections };
  if (!isPlexAccountAuthKind(main.authKind)) return { unavailable: "manual_credentials", connections, main };
  const accountToken = await getValidPlexToken({ connectionId: main.id });
  const device = main.authKind === "plex_legacy" ? getPlexLegacyAuthDevice() : getOrCreatePlexAuthDevice();
  const resources = await plexResources(device, accountToken);
  return { connections, main, accountToken, resources };
}

async function listShares(res) {
  const context = await loadShareContext();
  if (context.unavailable) {
    return sendJson(res, { available: false, reason: context.unavailable, mainConnectionId: context.main?.id || "", servers: [] }, 200, NO_STORE);
  }
  const { connections, main, accountToken, resources } = context;
  const groups = groupPlexShareServers(resources, { mainServerId: main.serverId, connections });
  const byId = new Map(resources.map((server) => [resourceId(server), server]));
  const servers = await Promise.all(groups.map(async (group) => {
    if (group.connected) return { ...group, libraries: [], error: "" };
    const discovered = await discoverPlexResourceLibraries(byId.get(group.machineIdentifier), accountToken);
    return { ...group, libraries: discovered.libraries, error: discovered.error };
  }));
  return sendJson(res, {
    available: true,
    mainConnectionId: main.id,
    account: { username: main.remoteUsername || "" },
    servers,
  }, 200, NO_STORE);
}

function activeConnectionForServer(serverId) {
  return listMediaConnections({ provider: "plex" }).find((conn) => conn.serverId === serverId) || null;
}

async function saveExistingShareLibraries(existing, requestedIds) {
  const config = await loadMediaConfig();
  const conn = getConnectionConfig(config, existing.id);
  if (!conn?.baseUrl) throw Object.assign(new Error("This Plex share is not available right now."), { status: 409 });
  const { selection } = await validateLibrarySelectionSave({
    provider: "plex",
    providerConfig: conn,
    requestedIds,
    currentMonitoring: conn.libraryMonitoring || {},
    expectedServerId: existing.serverId,
  });
  return saveConnectionLibraryMonitoring(existing.id, selection, { provider: "plex" });
}

async function connectShare(req, res) {
  const body = await readJson(req).catch(() => ({}));
  const machineIdentifier = String(body?.machineIdentifier || "").trim();
  if (!machineIdentifier) return sendJson(res, { error: "A Plex server machineIdentifier is required" }, 400);
  if (!Array.isArray(body?.selectedIds)) return sendJson(res, { error: "selectedIds must be an array of library IDs" }, 400);
  const requestedIds = body.selectedIds;

  const context = await loadShareContext();
  if (context.unavailable) {
    const error = context.unavailable === "manual_credentials"
      ? "Sign in with your Plex account to add other Plex servers."
      : "Connect your Plex account first.";
    return sendJson(res, { error, code: "PLEX_ACCOUNT_REQUIRED" }, 409);
  }
  const { main, accountToken, resources } = context;
  if (machineIdentifier === main.serverId) return sendJson(res, { error: "This is already your main Plex server." }, 400);
  const server = resources.find((item) => resourceId(item) === machineIdentifier);
  if (!server) return sendJson(res, { error: "Selected Plex server is not accessible to this Plex account" }, 400);

  const existing = activeConnectionForServer(machineIdentifier);
  if (existing) {
    const saved = await saveExistingShareLibraries(existing, requestedIds);
    return sendJson(res, { ok: true, created: false, connection: existing, saved });
  }

  const serverCredential = serverCredentialFor(server, accountToken);
  const verified = await verifyPlexServer(server, serverCredential);
  const { selection } = await validateLibrarySelectionSave({
    provider: "plex",
    providerConfig: plexLibraryConfig(verified, serverCredential),
    requestedIds,
    currentMonitoring: {},
    expectedServerId: verified.serverId,
  });

  // Check after network work, with no await between the checks and the save.
  if (otherPlektUserOnPlexAccount(main.remoteUserId)) {
    return sendJson(res, { error: "This Plex account is already connected to another Plekt user. Each Plekt user needs their own Plex account, otherwise their watch history would mix." }, 409);
  }
  let connection = null;
  let created = false;
  let saved = null;
  db.transaction(() => {
    // A second tick that raced this one may have connected the server already.
    connection = activeConnectionForServer(verified.serverId);
    if (!connection) {
      connection = saveMediaConnection({
        provider: "plex",
        ...verified,
        authDeviceId: main.authDeviceId,
        remoteUserId: main.remoteUserId,
        remoteUsername: main.remoteUsername,
        authKind: main.authKind,
        credential: accountToken,
        serverCredential,
        accessTokenExpiresAt: main.authKind === "plex_legacy" ? null : main.accessTokenExpiresAt ?? null,
        serverOwned: typeof server.owned === "boolean" ? server.owned : null,
        lastValidatedAt: Date.now(),
      });
      created = true;
    }
    saved = saveConnectionLibraryMonitoring(connection.id, selection, { provider: "plex" });
  }).immediate();

  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  writeAuditLog(created ? "media-auth.plex.share-connected" : "library-monitoring.updated", {
    ip: req.ip || req.socket?.remoteAddress,
    detail: { connectionId: connection.id, serverId: connection.serverId, mainConnectionId: main.id, selectedCount: saved.selectedIds.length },
  });
  return sendJson(res, { ok: true, created, connection, saved });
}

export async function handlePlexShares(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  try {
    if (path === "media-auth/plex/shares") {
      if (req.method !== "GET") return methodNotAllowed(res);
      return await listShares(res);
    }
    if (path === "media-auth/plex/shares/connect") {
      if (req.method !== "POST") return methodNotAllowed(res);
      return await connectShare(req, res);
    }
    return sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    const status = Number(error?.status);
    return sendJson(res, {
      error: error?.message || "Plex share request failed",
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.invalidIds ? { invalidIds: error.invalidIds } : {}),
    }, status >= 400 && status < 600 ? status : 502);
  }
}
