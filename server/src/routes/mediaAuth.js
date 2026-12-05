import crypto from "node:crypto";
import { isSameOriginBrowserRequest, requireAdmin } from "../utils/auth.js";
import { db, parseJson, toJson, writeAuditLog } from "../db.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { disableStoredLegacyCredential, loadMediaConfig, mediaAccountAuthEnabled, saveConnectionLibraryMonitoring } from "../utils/configStore.js";
import { getProviderLibrarySelection, validateLibrarySelectionSave } from "../utils/librarySelection.js";
import { discoverPlexResourceLibraries, plexLibraryConfig, plexResourceId, verifyPlexServer } from "../utils/plexServerLibraries.js";
import { fetchWithTimeout } from "../utils/outbound.js";
import {
  authoriseAuthFlow,
  completeAuthFlow,
  createAuthFlow,
  disableMediaConnection,
  getActiveAuthDevice,
  getAuthFlow,
  getMediaConnection,
  getMediaConnectionById,
  getOrCreateAuthDevice,
  getOrCreatePlexAuthDevice,
  getPlexLegacyAuthDevice,
  getPlexPrivateKey,
  getReusableAuthorisedAuthFlow,
  listMediaConnections,
  refreshMediaConnectionCredentials,
  resolveDefaultConnectionId,
  saveMediaConnection,
} from "../utils/mediaConnectionRepo.js";
import { createPlexPin, plexAuthUrl, plexClientHeaders, plexTokenExpiresAt, pollPlexPin } from "../utils/plexAuth.js";
import { otherPlektUserOnPlexAccount } from "../utils/plexAccountClaims.js";
import { plexAccountConflict, plexAccountConflictMessage } from "../utils/plexAccountLayout.js";
import { authenticateEmbyLike, initiateJellyfinQuickConnect, jellyfinQuickConnectEnabled, logoutEmbyLike, pollJellyfinQuickConnect } from "../utils/embyLikeAuth.js";
import { clearEmptyAppLinksCache } from "./admin.js";
import { clearSeerrMediaStatusCache } from "../utils/mediaAppLinks.js";

const BARE_PROVIDERS = new Set(["plex", "emby", "jellyfin"]);
const SETTINGS_ID = "mediaConfig";

export function requestFingerprint(req) {
  return crypto.createHash("sha256").update(String(req.cookies?.plembfin_session || "")).digest("base64url");
}

export async function requireMediaAuthAdmin(req, res, principal) {
  if (!mediaAccountAuthEnabled()) { sendJson(res, { error: "Media account authentication is disabled" }, 404); return null; }
  if (principal.via !== "session") { sendJson(res, { error: "An administrator browser session is required" }, 403); return null; }
  if (!isSameOriginBrowserRequest(req)) { sendJson(res, { error: "Same-origin request required" }, 403); return null; }
  return principal;
}

export async function plexAccount(device, token) {
  const response = await fetchWithTimeout("https://plex.tv/api/v2/user", { headers: plexClientHeaders(device, { token }) });
  if (!response.ok) throw Object.assign(new Error(`Plex account verification failed with HTTP ${response.status}`), { status: 502 });
  const body = await response.json();
  const id = String(body.id || body.uuid || "");
  if (!id) throw new Error("Plex account response did not contain a stable user ID");
  return { id, username: String(body.username || body.friendlyName || body.title || "") };
}

export async function plexResources(device, token) {
  const response = await fetchWithTimeout("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", { headers: plexClientHeaders(device, { token }) });
  if (!response.ok) throw Object.assign(new Error(`Plex server discovery failed with HTTP ${response.status}`), { status: 502 });
  const body = await response.json();
  const resources = Array.isArray(body) ? body : body?.MediaContainer?.Device || [];
  return resources.filter((item) => item.product === "Plex Media Server" || String(item.provides || "").split(",").includes("server"));
}

function connectedPlexServerIds() {
  return [...new Set(
    listMediaConnections({ provider: "plex" })
      .map((conn) => String(conn.serverId || "").trim())
      .filter(Boolean),
  )];
}

// One Plex account per Plekt user: a sign-in with another Plex account is
// refused; the same account re-authenticating is allowed.
function rejectOtherPlexAccount(res, accountId) {
  const conflict = plexAccountConflict(listMediaConnections({ provider: "plex" }), accountId);
  if (!conflict) return false;
  sendJson(res, { error: plexAccountConflictMessage(conflict), code: "PLEX_ACCOUNT_MISMATCH" }, 409);
  return true;
}

// Re-authenticating the same Plex account updates that server's existing
// connection in place (decision 18), so its id, settings, library selection
// and history stay attached. Matches on server and plex.tv account id.
export function existingPlexConnectionId(serverId, accountId) {
  const match = listMediaConnections({ provider: "plex" })
    .find((conn) => conn.serverId === String(serverId || "") && String(conn.remoteUserId) === String(accountId || ""));
  return match?.id || undefined;
}

// On re-auth, every other connection of the same Plex account (shares not
// ticked in the picker) gets the fresh account credential, and its server
// token when plex.tv returned one.
export function refreshPlexAccountShares({ accountId, savedIds, resources, credential, authKind, accessTokenExpiresAt, remoteUsername }) {
  for (const conn of listMediaConnections({ provider: "plex" })) {
    if (String(conn.remoteUserId) !== String(accountId) || savedIds.has(conn.id)) continue;
    const resource = resources.find((server) => String(server.clientIdentifier || server.machineIdentifier || "") === conn.serverId);
    const serverToken = String(resource?.accessToken || resource?.access_token || "");
    refreshMediaConnectionCredentials(conn.id, { credential, serverCredential: serverToken || null, authKind, accessTokenExpiresAt, remoteUsername });
  }
}

// Decision 19: the sign-in dialog lists every server on the account with its
// libraries. Servers this account already has connected carry their current
// library selection so the dialog can pre-tick it. Owned servers come first.
export async function plexPickerServers(resources, accountId, accountToken) {
  const config = await loadMediaConfig();
  const servers = await Promise.all(resources.map(async (server) => {
    const machineIdentifier = plexResourceId(server);
    if (!machineIdentifier) return null;
    const connectionId = existingPlexConnectionId(machineIdentifier, accountId) || "";
    const discovered = await discoverPlexResourceLibraries(server, accountToken);
    const selectedIds = connectionId ? getProviderLibrarySelection(config, connectionId).selectedIds.map(String) : [];
    return {
      machineIdentifier,
      name: String(server.name || "Plex Media Server"),
      owned: Boolean(server.owned),
      ownerName: server.owned ? "" : String(server.sourceTitle || "").trim(),
      alreadyConnected: Boolean(connectionId),
      connectionId,
      libraries: discovered.libraries,
      selectedIds,
      error: discovered.error,
    };
  }));
  return servers.filter(Boolean).sort((a, b) => {
    if (a.owned !== b.owned) return a.owned ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.machineIdentifier.localeCompare(b.machineIdentifier);
  });
}

// Normalizes the dialog's per-server library choices: Map(machineIdentifier ->
// selected library ids), or null when the request uses plain server ids.
function normalizeSelections(raw) {
  if (!Array.isArray(raw)) return null;
  const map = new Map();
  for (const entry of raw) {
    const id = String(entry?.machineIdentifier || "").trim();
    if (!id || !Array.isArray(entry?.selectedIds)) continue;
    map.set(id, [...new Set(entry.selectedIds.map((value) => String(value ?? "").trim()).filter(Boolean))]);
  }
  return map;
}

// Moved to utils/plexServerLibraries.js; re-exported for existing importers.
export { verifyPlexServer };

function readRawProviderSection(provider) {
  const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID);
  const stored = parseJson(row?.data, {}) || {};
  return stored[provider] && typeof stored[provider] === "object" ? stored[provider] : {};
}

function captureExistingPrimary(provider, legacySection = {}) {
  const existingActive = listMediaConnections({ provider });
  const rawSection = readRawProviderSection(provider);
  const existingPrimaryId = String(rawSection.connectionId || legacySection?.connectionId || "").trim();
  const existingPrimaryRow = existingPrimaryId
    ? existingActive.find((conn) => conn.id === existingPrimaryId) || null
    : existingActive[0] || null;
  return {
    existingPrimaryId,
    existingPrimaryServerId: String(existingPrimaryRow?.serverId || ""),
    existingActiveIds: existingActive.map((conn) => conn.id),
  };
}

function finalizePrimaryAfterSave(provider, { legacySection, prior, savedConnections }) {
  const primaryStillActive = Boolean(prior.existingPrimaryId && getMediaConnectionById(prior.existingPrimaryId));
  let primaryId = "";
  if (primaryStillActive) {
    primaryId = prior.existingPrimaryId;
  } else if (prior.existingPrimaryServerId) {
    const replacement = savedConnections.find((conn) => conn.serverId === prior.existingPrimaryServerId);
    if (replacement) primaryId = replacement.id;
  }
  if (!primaryId) {
    for (const id of prior.existingActiveIds) {
      if (getMediaConnectionById(id)) {
        primaryId = id;
        break;
      }
    }
  }
  if (!primaryId) {
    primaryId = resolveDefaultConnectionId(provider) || savedConnections[0]?.id || "";
  }
  const hasLegacySecret = provider === "plex"
    ? Boolean(legacySection?.token)
    : Boolean(legacySection?.apiKey);
  if (!primaryStillActive || hasLegacySecret || legacySection?.authMode !== "account") {
    disableStoredLegacyCredential(provider, primaryId, { authMode: "account", activate: !primaryStillActive });
  }
}

function cleanupDeletedConnectionSettings(conn) {
  if (!conn?.id || !conn?.provider) return "";
  let promotedConnectionId = "";
  db.transaction(() => {
    const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID);
    const stored = parseJson(row?.data, {}) || {};
    let changed = false;
    if (stored.connections && typeof stored.connections === "object" && Object.prototype.hasOwnProperty.call(stored.connections, conn.id)) {
      delete stored.connections[conn.id];
      changed = true;
    }
    if (stored.ratingSync?.connections && Object.prototype.hasOwnProperty.call(stored.ratingSync.connections, conn.id)) {
      delete stored.ratingSync.connections[conn.id];
      changed = true;
    }
    if (stored.upNextSync?.mirrorByConnection && Object.prototype.hasOwnProperty.call(stored.upNextSync.mirrorByConnection, conn.id)) {
      delete stored.upNextSync.mirrorByConnection[conn.id];
      changed = true;
    }
    promotedConnectionId = resolveDefaultConnectionId(conn.provider) || "";
    if (stored[conn.provider]?.connectionId === conn.id) {
      stored[conn.provider] = {
        ...stored[conn.provider],
        connectionId: promotedConnectionId,
      };
      if (promotedConnectionId && stored.connections?.[promotedConnectionId]?.libraryMonitoring) {
        stored.libraryMonitoring = {
          ...(stored.libraryMonitoring || {}),
          [conn.provider]: stored.connections[promotedConnectionId].libraryMonitoring,
        };
      }
      changed = true;
    }
    if (changed) {
      db.prepare(
        `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      ).run(SETTINGS_ID, toJson(stored), Date.now());
    }
  }).immediate();
  return promotedConnectionId;
}

function syncConnectionRenameSettings(connectionId, serverName) {
  db.transaction(() => {
    const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID);
    const stored = parseJson(row?.data, {}) || {};
    if (stored.connections && typeof stored.connections === "object" && stored.connections[connectionId]) {
      stored.connections[connectionId] = {
        ...stored.connections[connectionId],
        serverName,
      };
      db.prepare(
        `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      ).run(SETTINGS_ID, toJson(stored), Date.now());
    }
  }).immediate();
}

function disconnectGuidance(provider, revoked = false) {
  if (provider === "plex") {
    return "If Plekt (or Plembfin, its earlier name) still appears in Plex Authorized Devices, remove it there to revoke the remote device registration.";
  }
  const label = provider === "emby" ? "Emby" : "Jellyfin";
  return revoked
    ? `${label} account disconnected and its session was revoked.`
    : `${label} account disconnected locally. Remove the Plekt (or Plembfin) device in the media server if it remains listed.`;
}

export async function handlePlexAuth(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  const fingerprint = requestFingerprint(req);
  if (path === "media-auth/plex/start") {
    if (req.method !== "POST") return methodNotAllowed(res);
    const reusable = getReusableAuthorisedAuthFlow("plex", fingerprint);
    if (reusable) {
      writeAuditLog("media-auth.plex.resumed", { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: reusable.id } });
      return sendJson(res, { flowId: reusable.id, status: "authorised", resumed: true, expiresAt: reusable.expiresAt, connectedServerIds: connectedPlexServerIds() });
    }
    const config = await loadMediaConfig({ resolveConnections: false });
    // app.plex.tv/auth requires a strong, long-form PIN. Omitting the JWK keeps
    // the returned account credential in Plex's opaque-token format, which is
    // accepted by both older and newer Plex Media Server releases.
    const device = getPlexLegacyAuthDevice();
    const pin = await createPlexPin(device, { strong: true, includeJwk: false, originUrl: config.publicBaseUrl });
    const flow = createAuthFlow({ provider: "plex", authDeviceId: device.id, remoteFlowId: pin.id, secret: pin.code, flowKind: "plex_legacy_pin", adminSessionFingerprint: fingerprint, expiresAt: pin.expiresAt });
    writeAuditLog("media-auth.plex.started", { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: flow.id } });
    return sendJson(res, { flowId: flow.id, authUrl: plexAuthUrl({ device, code: pin.code, publicBaseUrl: config.publicBaseUrl }), expiresAt: pin.expiresAt });
  }

  const match = path.match(/^media-auth\/plex\/([a-f\d-]+)(?:\/(status|server))?$/i);
  if (!match) return sendJson(res, { error: "Not found" }, 404);
  const [, flowId, rawAction = ""] = match;
  const action = rawAction.toLowerCase();
  const flow = getAuthFlow(flowId, fingerprint);
  if (!flow) return sendJson(res, { error: "Authentication flow not found" }, 404);
  if (flow.status === "expired") return sendJson(res, { status: "expired" }, 410);

  if (action === "" || action === "status") {
    if (req.method !== "GET") return methodNotAllowed(res);
    const connectedServerIds = connectedPlexServerIds();
    if (flow.status === "completed") {
      return sendJson(res, { status: "completed", connectedServerIds });
    }
    const strong = flow.flowKind !== "plex_legacy_pin";
    const device = strong ? getOrCreatePlexAuthDevice() : getPlexLegacyAuthDevice();
    let token = flow.status === "authorised" ? flow.secret : "";
    if (!token) {
      const result = await pollPlexPin({ device, privateKey: strong ? getPlexPrivateKey() : null, pinId: flow.remoteFlowId, strong });
      if (!result.authorised) return sendJson(res, { status: "pending", expiresAt: flow.expiresAt, connectedServerIds });
      token = result.token;
      if (!authoriseAuthFlow(flow.id, fingerprint, token)) return sendJson(res, { error: "Authentication flow could not be authorised" }, 409);
    }
    const [account, resources] = await Promise.all([plexAccount(device, token), plexResources(device, token)]);
    if (rejectOtherPlexAccount(res, account.id)) return;
    return sendJson(res, {
      status: "authorised",
      account: { id: account.id, username: account.username },
      servers: await plexPickerServers(resources, account.id, token),
      connectedServerIds,
    });
  }

  if (req.method !== "POST") return methodNotAllowed(res);
  if (flow.status !== "authorised") return sendJson(res, { error: "Plex authentication is not complete" }, 409);
  const body = await readJson(req);
  const selections = normalizeSelections(body.selections);
  let requestedIds = Array.isArray(body.machineIdentifiers)
    ? [...new Set(body.machineIdentifiers.map((id) => String(id || "").trim()).filter(Boolean))]
    : (String(body.machineIdentifier || "").trim() ? [String(body.machineIdentifier).trim()] : []);
  if (!selections && !requestedIds.length) {
    return sendJson(res, { error: "At least one Plex server machineIdentifier is required" }, 400);
  }

  const device = flow.flowKind === "plex_legacy_pin" ? getPlexLegacyAuthDevice() : getOrCreatePlexAuthDevice();
  const [account, resources] = await Promise.all([plexAccount(device, flow.secret), plexResources(device, flow.secret)]);
  if (selections) {
    // Saved: servers this account already has connected (their selection may be
    // empty, decision 13) and other servers with at least one library ticked.
    requestedIds = [...selections].filter(([id, ids]) => ids.length || existingPlexConnectionId(id, account.id)).map(([id]) => id);
    if (!requestedIds.length) return sendJson(res, { error: "Tick at least one library to connect a Plex server." }, 400);
  }
  const selectedServers = [];
  for (const machineIdentifier of requestedIds) {
    const selected = resources.find((server) => String(server.clientIdentifier || server.machineIdentifier || "") === machineIdentifier);
    if (!selected) return sendJson(res, { error: "Selected Plex server is not accessible to this account" }, 400);
    selectedServers.push(selected);
  }

  const verifiedServers = [];
  for (const selected of selectedServers) {
    const serverCredential = String(selected.accessToken || selected.access_token || flow.secret);
    const verified = await verifyPlexServer(selected, serverCredential);
    // Library ids are checked against the live server before anything is saved.
    let librarySelection = null;
    if (selections) {
      try {
        ({ selection: librarySelection } = await validateLibrarySelectionSave({
          provider: "plex",
          providerConfig: plexLibraryConfig(verified, serverCredential),
          requestedIds: selections.get(plexResourceId(selected)) || [],
          currentMonitoring: {},
          expectedServerId: verified.serverId,
        }));
      } catch (error) {
        const status = Number(error?.status) || 502;
        return sendJson(res, { error: `${verified.serverName}: ${error?.message || "could not check its libraries"}`, ...(error?.code ? { code: error.code } : {}) }, status);
      }
    }
    verifiedServers.push({
      selected,
      serverCredential,
      verified,
      librarySelection,
    });
  }

  const legacyConfig = await loadMediaConfig({ resolveConnections: false });
  // Check after network work, with no await between the claim check and save.
  if (otherPlektUserOnPlexAccount(account.id)) {
    writeAuditLog("media-auth.plex.shared-account-blocked", { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: flow.id } });
    return sendJson(res, { error: "This Plex account is already connected to another Plekt user. Each Plekt user needs their own Plex account, otherwise their watch history would mix." }, 409);
  }
  if (rejectOtherPlexAccount(res, account.id)) {
    writeAuditLog("media-auth.plex.second-account-blocked", { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: flow.id } });
    return;
  }

  const keepFlowOpen = body.keepFlowOpen === true;
  const connections = [];
  db.transaction(() => {
    const prior = captureExistingPrimary("plex", legacyConfig.plex);
    // Looked up before the legacy row below can supersede a same-server row.
    const reuseIds = new Map(verifiedServers.map(({ verified }) => [verified.serverId, existingPlexConnectionId(verified.serverId, account.id)]));
    if (legacyConfig.plex?.token && verifiedServers[0]) {
      const firstVerified = verifiedServers[0].verified;
      saveMediaConnection({
        provider: "plex",
        baseUrl: legacyConfig.plex.baseUrl || firstVerified.baseUrl,
        serverId: firstVerified.serverId,
        serverName: firstVerified.serverName,
        authDeviceId: flow.authDeviceId,
        remoteUserId: `unverified:${legacyConfig.plex.username || "legacy"}`,
        remoteUsername: legacyConfig.plex.username || "Legacy account",
        authKind: "legacy",
        credential: legacyConfig.plex.token,
        status: "disabled",
        lastValidatedAt: null,
      });
    }
    const managedJwt = flow.secret.split(".").length === 3;
    const expiresAt = managedJwt ? plexTokenExpiresAt(flow.secret) : null;
    for (const { selected, serverCredential, verified, librarySelection } of verifiedServers) {
      const connection = saveMediaConnection({
        id: reuseIds.get(verified.serverId),
        provider: "plex",
        ...verified,
        authDeviceId: flow.authDeviceId,
        remoteUserId: account.id,
        remoteUsername: account.username,
        authKind: managedJwt ? "plex_jwt" : "plex_legacy",
        credential: flow.secret,
        serverCredential,
        accessTokenExpiresAt: expiresAt,
        serverOwned: typeof selected.owned === "boolean" ? selected.owned : null,
        lastValidatedAt: Date.now(),
      });
      if (librarySelection) saveConnectionLibraryMonitoring(connection.id, librarySelection, { provider: "plex" });
      connections.push(connection);
      writeAuditLog("media-auth.plex.connected", {
        ip: req.ip || req.socket?.remoteAddress,
        detail: { connectionId: connection.id, serverId: connection.serverId },
      });
    }
    refreshPlexAccountShares({
      accountId: account.id,
      savedIds: new Set(connections.map((conn) => conn.id)),
      resources,
      credential: flow.secret,
      authKind: managedJwt ? "plex_jwt" : "plex_legacy",
      accessTokenExpiresAt: expiresAt,
      remoteUsername: account.username,
    });
    finalizePrimaryAfterSave("plex", { legacySection: legacyConfig.plex, prior, savedConnections: connections });
    if (!keepFlowOpen) completeAuthFlow(flow.id, fingerprint);
  }).immediate();

  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  return sendJson(res, {
    ok: true,
    connections,
    connection: connections[0] || null,
    flowOpen: keepFlowOpen,
  });
}

export async function handlePlexConnection(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  if (req.method !== "DELETE") return methodNotAllowed(res);
  const removed = disableMediaConnection("plex");
  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  writeAuditLog("media-auth.plex.disconnected", { ip: req.ip || req.socket?.remoteAddress, detail: { removed } });
  return sendJson(res, {
    ok: true,
    removed,
    guidance: disconnectGuidance("plex"),
  });
}

function saveEmbyLikeAccount({ provider, authKind, verified, device, legacyConfig, req }) {
  let connection;
  db.transaction(() => {
    const prior = captureExistingPrimary(provider, legacyConfig);
    if (legacyConfig?.apiKey) {
      saveMediaConnection({
        provider,
        baseUrl: legacyConfig.baseUrl || verified.baseUrl,
        serverId: verified.serverId,
        serverName: verified.serverName,
        authDeviceId: device.id,
        remoteUserId: `unverified:${legacyConfig.userId || "legacy"}`,
        remoteUsername: "Legacy manual credential",
        authKind: "legacy",
        credential: legacyConfig.apiKey,
        status: "disabled",
        lastValidatedAt: null,
      });
    }
    connection = saveMediaConnection({
      provider,
      baseUrl: verified.baseUrl,
      serverId: verified.serverId,
      serverName: verified.serverName,
      authDeviceId: device.id,
      remoteUserId: verified.userId,
      remoteUsername: verified.username,
      authKind,
      credential: verified.token,
      lastValidatedAt: Date.now(),
    });
    finalizePrimaryAfterSave(provider, { legacySection: legacyConfig, prior, savedConnections: [connection] });
    writeAuditLog(`media-auth.${provider}.connected`, { ip: req.ip || req.socket?.remoteAddress, detail: { connectionId: connection.id, serverId: connection.serverId } });
  }).immediate();
  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  return connection;
}

export async function handleEmbyLikeAuth(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  const fingerprint = requestFingerprint(req);

  if (path === "media-auth/emby/login" || path === "media-auth/jellyfin/login") {
    if (req.method !== "POST") return methodNotAllowed(res);
    const provider = path.includes("/emby/") ? "emby" : "jellyfin";
    const body = await readJson(req);
    const device = getOrCreateAuthDevice(provider, { deviceName: "Plekt" });
    const verified = await authenticateEmbyLike({ provider, baseUrl: body.baseUrl, username: body.username, password: body.password, device });
    const stored = await loadMediaConfig({ resolveConnections: false });
    const connection = saveEmbyLikeAccount({ provider, authKind: `${provider}_user`, verified, device, legacyConfig: stored[provider], req });
    return sendJson(res, { ok: true, connection });
  }

  if (path === "media-auth/jellyfin/quick-connect/start") {
    if (req.method !== "POST") return methodNotAllowed(res);
    const body = await readJson(req);
    const device = getOrCreateAuthDevice("jellyfin", { deviceName: "Plekt" });
    if (!(await jellyfinQuickConnectEnabled(body.baseUrl, device))) {
      return sendJson(res, { error: "Quick Connect is disabled on this Jellyfin server", code: "quick_connect_disabled" }, 409);
    }
    const result = await initiateJellyfinQuickConnect(body.baseUrl, device);
    const flow = createAuthFlow({ provider: "jellyfin", authDeviceId: device.id, baseUrl: result.baseUrl, remoteFlowId: result.code, secret: result.secret, flowKind: "jellyfin_quick_connect", adminSessionFingerprint: fingerprint, expiresAt: result.expiresAt });
    writeAuditLog("media-auth.jellyfin.started", { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: flow.id } });
    return sendJson(res, { flowId: flow.id, code: result.code, expiresAt: result.expiresAt });
  }

  const match = path.match(/^media-auth\/jellyfin\/quick-connect\/([a-f\d-]+)\/status$/i);
  if (!match) return sendJson(res, { error: "Not found" }, 404);
  if (req.method !== "GET") return methodNotAllowed(res);
  const flow = getAuthFlow(match[1], fingerprint);
  if (!flow || flow.provider !== "jellyfin") return sendJson(res, { error: "Authentication flow not found" }, 404);
  if (flow.status === "expired") return sendJson(res, { status: "expired" }, 410);
  if (flow.status !== "pending") return sendJson(res, { error: "Authentication flow is no longer pending" }, 409);
  const device = getActiveAuthDevice("jellyfin");
  const state = await pollJellyfinQuickConnect(flow.baseUrl, device, flow.secret);
  if (!state.authorised) return sendJson(res, { status: "pending", code: flow.remoteFlowId, expiresAt: flow.expiresAt });
  const verified = await authenticateEmbyLike({ provider: "jellyfin", baseUrl: flow.baseUrl, device, quickConnectSecret: flow.secret });
  if (!authoriseAuthFlow(flow.id, fingerprint, verified.token)) return sendJson(res, { error: "Quick Connect could not be completed" }, 409);
  const stored = await loadMediaConfig({ resolveConnections: false });
  const connection = saveEmbyLikeAccount({ provider: "jellyfin", authKind: "jellyfin_quick_connect", verified, device, legacyConfig: stored.jellyfin, req });
  completeAuthFlow(flow.id, fingerprint);
  return sendJson(res, { ok: true, status: "authorised", connection });
}

export async function handleEmbyLikeConnection(req, res, provider) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  if (req.method !== "DELETE") return methodNotAllowed(res);
  const connection = getMediaConnection(provider, { includeCredential: true });
  const revoked = await logoutEmbyLike(connection, getActiveAuthDevice(provider));
  const removed = disableMediaConnection(provider);
  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  writeAuditLog(`media-auth.${provider}.disconnected`, { ip: req.ip || req.socket?.remoteAddress, detail: { removed, remoteLogout: revoked } });
  return sendJson(res, { ok: true, removed, remoteLogout: revoked, guidance: disconnectGuidance(provider, revoked) });
}

export async function handleMediaConnections(req, res, path = "media-connections") {
  if (req.method === "OPTIONS") return sendOptions(res);

  if (path === "media-connections") {
    if (req.method !== "GET") return methodNotAllowed(res);
    if (!(await requireAdmin(req, res))) return;
    return sendJson(res, { connections: listMediaConnections() }, 200, { "Cache-Control": "no-store" });
  }

  const rawTarget = path.slice("media-connections/".length);
  let target = rawTarget;
  try { target = decodeURIComponent(rawTarget); } catch { /* keep raw */ }
  target = target.trim();
  if (!target || target.includes("/")) return sendJson(res, { error: "Not found" }, 404);

  const normalizedLower = target.toLowerCase();
  const isBareProvider = BARE_PROVIDERS.has(normalizedLower);

  if (req.method === "GET") {
    if (!(await requireAdmin(req, res))) return;
    const connection = isBareProvider ? getMediaConnection(normalizedLower) : getMediaConnectionById(target);
    if (!connection) return sendJson(res, { error: "Media connection not found" }, 404);
    return sendJson(res, { connection }, 200, { "Cache-Control": "no-store" });
  }

  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;

  if (req.method === "PATCH") {
    const existing = isBareProvider ? getMediaConnection(normalizedLower) : getMediaConnectionById(target);
    if (!existing) return sendJson(res, { error: "Media connection not found" }, 404);
    const body = await readJson(req);
    if (body.serverName !== undefined) {
      const nextName = String(body.serverName ?? "").trim().slice(0, 200);
      if (!nextName) return sendJson(res, { error: "serverName must be a non-empty string" }, 400);
      db.prepare("UPDATE media_connections SET server_name = ?, updated_at = ? WHERE id = ?").run(nextName, Date.now(), existing.id);
      syncConnectionRenameSettings(existing.id, nextName);
      writeAuditLog(`media-auth.${existing.provider}.updated`, {
        ip: req.ip || req.socket?.remoteAddress,
        detail: { connectionId: existing.id, serverName: nextName },
      });
    }
    const updated = getMediaConnectionById(existing.id);
    return sendJson(res, { ok: true, connection: updated });
  }

  if (req.method === "DELETE") {
    if (isBareProvider) {
      if (normalizedLower === "plex") return handlePlexConnection(req, res);
      return handleEmbyLikeConnection(req, res, normalizedLower);
    }
    const conn = getMediaConnectionById(target, { includeCredential: true });
    if (!conn) return sendJson(res, { error: "Media connection not found" }, 404);
    let revoked = false;
    if (conn.provider === "emby" || conn.provider === "jellyfin") {
      revoked = await logoutEmbyLike(conn, getActiveAuthDevice(conn.provider));
    }
    const removed = disableMediaConnection(conn.id);
    const promotedConnectionId = cleanupDeletedConnectionSettings(conn);
    clearEmptyAppLinksCache();
    clearSeerrMediaStatusCache();
    writeAuditLog(`media-auth.${conn.provider}.disconnected`, {
      ip: req.ip || req.socket?.remoteAddress,
      detail: {
        connectionId: conn.id,
        serverId: conn.serverId,
        removed,
        ...(promotedConnectionId ? { promotedConnectionId } : {}),
        ...(conn.provider !== "plex" ? { remoteLogout: revoked } : {}),
      },
    });
    return sendJson(res, {
      ok: true,
      removed,
      connectionId: conn.id,
      provider: conn.provider,
      promotedConnectionId,
      ...(conn.provider !== "plex" ? { remoteLogout: revoked } : {}),
      guidance: disconnectGuidance(conn.provider, revoked),
    });
  }

  return methodNotAllowed(res);
}
