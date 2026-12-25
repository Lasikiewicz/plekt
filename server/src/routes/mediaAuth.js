import crypto from "node:crypto";
import { isSameOriginBrowserRequest, requireAdmin } from "../utils/auth.js";
import { bumpDataVersion, db, parseJson, toJson, writeAuditLog } from "../db.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { disableStoredLegacyCredential, loadMediaConfig, mediaAccountAuthEnabled, saveConnectionLibraryMonitoring } from "../utils/configStore.js";
import { getProviderLibrarySelection, validateLibrarySelectionSave } from "../utils/librarySelection.js";
import { discoverPlexResourceLibraries, plexLibraryConfig, plexResourceId, verifyPlexServer } from "../utils/plexServerLibraries.js";
import { describeSiloFailure } from "../utils/connectionChecks.js";
import { clearManualServer } from "../utils/manualServerConfig.js";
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
import { findLinkByRemote } from "../utils/userLinks.js";
import { getActiveUserName } from "../utils/userContext.js";
import { plexAccountConflict, plexAccountConflictMessage } from "../utils/plexAccountLayout.js";
import { authenticateEmbyLike, initiateJellyfinQuickConnect, jellyfinQuickConnectEnabled, logoutEmbyLike, pollJellyfinQuickConnect } from "../utils/embyLikeAuth.js";
import { SILO_CAPABILITIES, probeSiloMonitoringAccess, verifySiloMonitoringKey, verifySiloProfileKey } from "../utils/siloClient.js";
import { normalizeSyncRoles } from "../utils/syncRoles.js";
import {
  autoProvisionSiloWriteback,
  clearSiloWriteback,
  getSiloWritebackPublicStatus,
  saveManualSiloWriteback,
  defaultSiloExternalUserId,
  pastedSiloWebhookUrl,
} from "../utils/siloWriteback.js";
import { announceSiloWebhookUser } from "../utils/siloWebhookAnnounce.js";
import { clearEmptyAppLinksCache } from "./admin.js";
import { clearSeerrMediaStatusCache } from "../utils/mediaAppLinks.js";

const BARE_PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const SETTINGS_ID = "mediaConfig";
const NO_STORE = { "Cache-Control": "no-store" };

function siloProvisionFailure(result) {
  const fallbackToManual = result?.fallbackToManual === true || result?.status === 403;
  const unavailable = result?.code === "SILO_WEBHOOK_SYNC_UNAVAILABLE";
  return {
    fallbackToManual,
    code: fallbackToManual ? "SILO_WEBHOOK_PROVISION_FORBIDDEN"
      : unavailable ? "SILO_WEBHOOK_SYNC_UNAVAILABLE" : "SILO_WEBHOOK_PROVISION_FAILED",
    message: fallbackToManual ? "This Silo key can't create the webhook. Use a Full access key, or add a webhook from Silo Settings → Webhook Sync."
      : unavailable ? "Silo Webhook Sync is unavailable on this server." : "Could not configure Silo writeback. Check your Silo key and Webhook Sync settings.",
  };
}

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

// Re-authenticating the same account updates that server's existing
// connection in place (decision 18), so its id, settings, library selection
// and history stay attached. Matches on server and remote account id.
function existingAccountConnection(provider, serverId, accountId) {
  return listMediaConnections({ provider })
    .find((conn) => conn.serverId === String(serverId || "") && String(conn.remoteUserId) === String(accountId || ""));
}

export function existingPlexConnectionId(serverId, accountId) {
  return existingAccountConnection("plex", serverId, accountId)?.id || undefined;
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
  if (provider === "silo") {
    return "Silo profile disconnected locally. Revoke the API key(s) in Silo if you no longer want them active.";
  }
  const label = provider === "emby" ? "Emby" : "Jellyfin";
  return revoked
    ? `${label} account disconnected and its session was revoked.`
    : `${label} account disconnected locally. Remove the Plekt (or Plembfin) device in the media server if it remains listed.`;
}

const SILO_WEBHOOK_NOT_FOUND = Object.freeze({
  error: "Silo does not recognise this webhook URL. Copy it again from Silo Settings → Webhook Sync.",
  code: "SILO_WEBHOOK_NOT_FOUND",
});

function siloErrorStatus(error) {
  const code = String(error?.code || "");
  if (code === "SILO_UNAUTHORIZED") return 401;
  if (code === "SILO_FORBIDDEN" || code === "SILO_MONITORING_SCOPE_REQUIRED" || code === "SILO_WATCH_SCOPE_REQUIRED" || code === "SILO_PROFILE_MISSING") return 403;
  if (code === "SILO_PROFILE_MISMATCH") return 409;
  if (code === "SILO_SERVER_MISMATCH") return Number(error?.status) === 409 ? 409 : 400;
  if (code === "SILO_PROFILE_REQUIRED" || code === "SILO_URL_REQUIRED" || code === "SILO_API_KEY_REQUIRED") return 400;
  if ([400, 409].includes(Number(error?.status))) return Number(error.status);
  return 502;
}

// A 5xx answer never carries its message, so a server that did not answer properly is a 424.
function sendSiloFailure(res, error, baseUrl) {
  const status = siloErrorStatus(error);
  const { error: message, code } = describeSiloFailure(error, baseUrl);
  return sendJson(res, { error: message, code }, status < 500 ? status : 424);
}

const NOTHING_REMOVED = { ok: false, removed: false, error: "Nothing was disconnected. This server is no longer connected; refresh the page.", code: "NOT_CONNECTED" };

function disconnectManualServer(req, res, provider) {
  const outcome = clearManualServer(provider);
  if (outcome === "environment") {
    return sendJson(res, {
      ok: false, removed: false, code: "SET_BY_ENVIRONMENT",
      error: `This server is set by environment variables (${provider.toUpperCase()}_...), so Plekt cannot disconnect it. Remove them from your container settings and restart Plekt.`,
    }, 409);
  }
  if (outcome !== "removed") return sendJson(res, NOTHING_REMOVED, 404);
  cleanupDeletedConnectionSettings({ id: `legacy:${provider}`, provider });
  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  writeAuditLog(`media-auth.${provider}.disconnected`, { ip: req.ip || req.socket?.remoteAddress, detail: { removed: true, manual: true } });
  return sendJson(res, { ok: true, removed: true, connectionId: `legacy:${provider}`, provider, guidance: "Server disconnected. Its saved address and key were removed from Plekt." });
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
  if (!removed) return sendJson(res, NOTHING_REMOVED, 404);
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
    // Looked up before the legacy row below can supersede a same-server row.
    const existing = existingAccountConnection(provider, verified.serverId, verified.userId);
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
      ...(existing ? { id: existing.id } : {}),
      provider,
      baseUrl: verified.baseUrl,
      serverId: verified.serverId,
      serverName: existing?.serverName || verified.serverName,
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
  if (!removed) return sendJson(res, NOTHING_REMOVED, 404);
  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();
  writeAuditLog(`media-auth.${provider}.disconnected`, { ip: req.ip || req.socket?.remoteAddress, detail: { removed, remoteLogout: revoked } });
  return sendJson(res, { ok: true, removed, remoteLogout: revoked, guidance: disconnectGuidance(provider, revoked) });
}

export async function handleSiloConnect(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  if (req.method !== "POST") return methodNotAllowed(res);

  const body = await readJson(req);
  const connectionId = String(body.connectionId || "").trim();
  const submittedUrl = String(body.url ?? body.baseUrl ?? "").trim();
  const submittedApiKey = String(body.apiKey ?? "").trim();
  const submittedProfileId = String(body.profileId ?? "").trim();
  const submittedMonitoringKey = String(body.monitoringApiKey ?? "").trim();
  const clearMonitoringKey = body.clearMonitoringKey === true;
  const skipAutoWriteback = body.skipAutoWriteback === true || body.autoProvisionWriteback === false;
  const requestedServerName = String(body.serverName ?? "").trim().slice(0, 200);
  const rawSyncPreset = String(body.syncPreset ?? body.sync?.preset ?? "").trim();
  const hasSyncPreset = Boolean(rawSyncPreset);
  const requestedSyncPreset = hasSyncPreset ? normalizeSyncRoles({ preset: rawSyncPreset }) : null;
  const rawFastLocal = body.fastLocal ?? body.pacing?.fastLocal;
  const hasFastLocal = typeof rawFastLocal === "boolean";
  const requestedLibraryIds = Array.isArray(body.selectedLibraryIds)
    ? body.selectedLibraryIds
    : (Array.isArray(body.selectedIds) ? body.selectedIds : null);
  const submittedWebhookUrl = String(body.webhookUrl ?? "").trim();
  const submittedExternalUserId = String(body.externalUserId ?? "").trim();

  let existing = null;
  if (connectionId) {
    existing = getMediaConnectionById(connectionId, { includeCredential: true });
    if (!existing || existing.provider !== "silo") {
      return sendJson(res, { error: "Silo connection not found", code: "SILO_CONNECTION_NOT_FOUND" }, 404);
    }
  }

  const effectiveUrl = submittedUrl || existing?.baseUrl || "";
  const effectiveApiKey = submittedApiKey || existing?.credential || "";
  const effectiveProfileId = submittedProfileId || existing?.profileId || existing?.remoteUserId || "";
  const effectiveMonitoringKey = clearMonitoringKey
    ? ""
    : (submittedMonitoringKey || existing?.serverCredential || "");
  const householdLink = existing ? findLinkByRemote("silo", existing.serverId, existing.remoteUserId) : null;

  let verified;
  try {
    verified = await verifySiloProfileKey(effectiveUrl, effectiveApiKey, {
      profileId: effectiveProfileId,
      expectedServerId: existing?.serverId || "",
      requireWatchRead: Boolean(householdLink),
    });
  } catch (error) {
    if (error?.code === "SILO_PROFILE_REQUIRED") {
      return sendJson(res, {
        ok: false,
        error: error.message || "Select a Silo profile to connect",
        code: "SILO_PROFILE_REQUIRED",
        profiles: Array.isArray(error.profiles) ? error.profiles : [],
      }, 400);
    }
    return sendSiloFailure(res, error, effectiveUrl);
  }

  if (existing) {
    if (verified.serverId !== existing.serverId) {
      return sendJson(res, {
        error: "These credentials belong to a different Silo server than the existing connection.",
        code: "SILO_SERVER_MISMATCH",
      }, 409);
    }
    if (verified.profileId !== existing.remoteUserId) {
      return sendJson(res, {
        error: "These credentials belong to a different Silo profile than the existing connection.",
        code: "SILO_PROFILE_MISMATCH",
      }, 409);
    }
  }

  const activeLink = householdLink || findLinkByRemote("silo", verified.serverId, verified.profileId);
  if (activeLink && (!existing || activeLink.username !== getActiveUserName() || activeLink.remoteAccountId !== verified.accountId)) {
    return sendJson(res, {
      error: activeLink.username === getActiveUserName()
        ? "This Silo profile is already linked to you. Use its card under Settings → Media servers instead of adding it again."
        : "This Silo profile is already linked to another Plekt user. Choose a different profile, or ask your Plekt admin to unlink it under Settings → Users.",
      code: "SILO_HOUSEHOLD_LINK_EXISTS",
    }, 409);
  }

  let monitoringViaPrimaryKey = false;
  if (effectiveMonitoringKey) {
    try {
      await verifySiloMonitoringKey(effectiveUrl, effectiveMonitoringKey, {
        expectedServerId: verified.serverId,
        accountId: verified.accountId,
        profileId: verified.profileId,
      }, { lane: "interactive" });
    } catch (error) {
      return sendSiloFailure(res, error, effectiveUrl);
    }
  } else {
    monitoringViaPrimaryKey = Boolean(await probeSiloMonitoringAccess(
      effectiveUrl,
      effectiveApiKey,
      {
        expectedServerId: verified.serverId,
        accountId: verified.accountId,
        profileId: verified.profileId,
      },
      { lane: "interactive" },
    ));
  }
  const hasSeparateMonitoringKey = Boolean(effectiveMonitoringKey);
  const hasMonitoringKey = Boolean(hasSeparateMonitoringKey || monitoringViaPrimaryKey);

  const effectiveServerName = requestedServerName || verified.serverName || existing?.serverName || "Silo";
  if (submittedWebhookUrl) {
    try {
      const webhookUrl = pastedSiloWebhookUrl(submittedWebhookUrl, verified.baseUrl);
      if (submittedExternalUserId) {
        const announced = await announceSiloWebhookUser({ webhookUrl, externalUserId: submittedExternalUserId, profileName: verified.profileName || verified.username });
        if (announced.invalidUrl) return sendJson(res, SILO_WEBHOOK_NOT_FOUND, 400);
      }
    } catch (error) {
      const status = Number(error?.status);
      return sendJson(res, {
        error: "Enter a valid Silo Webhook Sync URL for this server.",
        code: error?.code || "SILO_INVALID_WEBHOOK_URL",
      }, Number.isInteger(status) && status >= 400 && status < 500 ? status : 400);
    }
  }
  let librarySelection = null;
  if (requestedLibraryIds !== null) {
    try {
      ({ selection: librarySelection } = await validateLibrarySelectionSave({
        provider: "silo",
        providerConfig: {
          baseUrl: verified.baseUrl,
          apiKey: effectiveApiKey,
          profileId: verified.profileId,
          serverId: verified.serverId,
          libraryRestrictionsEnabled: verified.libraryRestrictionsEnabled,
          allowedLibraryIds: verified.allowedLibraryIds,
        },
        requestedIds: requestedLibraryIds,
        currentMonitoring: {},
        expectedServerId: verified.serverId,
        discover: async () => ({
          serverId: verified.serverId,
          serverName: effectiveServerName,
          libraries: Array.isArray(verified.libraries) ? verified.libraries : [],
        }),
      }));
    } catch (error) {
      const status = Number(error?.status) || 400;
      return sendJson(res, {
        error: error?.message || "Invalid Silo library selection",
        ...(error?.code ? { code: error.code } : {}),
      }, status);
    }
  }
  let connection;
  db.transaction(() => {
    const device = getOrCreateAuthDevice("silo", { deviceName: "Plekt" });
    connection = saveMediaConnection({
      ...(existing ? { id: existing.id } : {}),
      provider: "silo",
      authKind: "silo_api_key",
      authDeviceId: device.id,
      baseUrl: verified.baseUrl,
      serverId: verified.serverId,
      serverName: effectiveServerName,
      remoteUserId: verified.profileId,
      remoteUsername: verified.profileName || verified.username,
      credential: effectiveApiKey,
      serverCredential: effectiveMonitoringKey || null,
      lastValidatedAt: Date.now(),
    });
    if (existing && new URL(existing.baseUrl).origin !== new URL(verified.baseUrl).origin) {
      clearSiloWriteback(connection.id);
    }
    const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID);
    const stored = parseJson(row?.data, {}) || {};
    stored.connections = stored.connections && typeof stored.connections === "object" ? stored.connections : {};
    const prevEntry = stored.connections[connection.id] && typeof stored.connections[connection.id] === "object"
      ? stored.connections[connection.id]
      : {};
    stored.connections[connection.id] = {
      ...prevEntry,
      connectionId: connection.id,
      provider: "silo",
      serverId: verified.serverId,
      serverName: effectiveServerName,
      accountId: verified.accountId,
      profileId: verified.profileId,
      profileName: verified.profileName || verified.username,
      serverVersion: verified.serverVersion || "",
      apiMajor: verified.apiMajor ?? null,
      hasMonitoringKey,
      hasSeparateMonitoringKey,
      monitoringViaPrimaryKey,
      libraryRestrictionsEnabled: Boolean(verified.libraryRestrictionsEnabled),
      allowedLibraryIds: Array.isArray(verified.allowedLibraryIds) ? verified.allowedLibraryIds : [],
      ...(requestedSyncPreset ? { sync: requestedSyncPreset } : {}),
      ...(hasFastLocal ? { pacing: { profile: rawFastLocal ? "fast" : "standard", fastLocal: Boolean(rawFastLocal) } } : {}),
      disabled: false,
    };
    db.prepare(
      `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ).run(SETTINGS_ID, toJson(stored), Date.now());
    if (librarySelection) saveConnectionLibraryMonitoring(connection.id, librarySelection, { provider: "silo" });
    writeAuditLog("media-auth.silo.connected", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: {
        connectionId: connection.id,
        serverId: connection.serverId,
        profileId: verified.profileId,
        hasMonitoringKey,
        hasSeparateMonitoringKey,
        monitoringViaPrimaryKey,
        reconnect: Boolean(existing),
      },
    });
  }).immediate();

  clearEmptyAppLinksCache();
  clearSeerrMediaStatusCache();

  let writebackProvision = null;
  if (submittedWebhookUrl) {
    saveManualSiloWriteback(
      { ...connection, connectionId: connection.id, baseUrl: verified.baseUrl },
      { webhookUrl: submittedWebhookUrl, externalUserId: submittedExternalUserId || undefined },
    );
    if (!submittedExternalUserId) {
      await announceSiloWebhookUser({
        webhookUrl: pastedSiloWebhookUrl(submittedWebhookUrl, verified.baseUrl),
        externalUserId: defaultSiloExternalUserId(connection.id), profileName: verified.profileName || verified.username,
      });
    }
  } else if (!existing && !skipAutoWriteback) {
    try {
      writebackProvision = await autoProvisionSiloWriteback({
        ...connection,
        apiKey: effectiveApiKey,
        profileId: verified.profileId,
        profileName: verified.profileName || verified.username,
      }, {
        externalUserId: submittedExternalUserId || undefined,
      });
    } catch (error) {
      writebackProvision = error;
    }
  }

  const writebackStatus = getSiloWritebackPublicStatus(connection.id);
  const provisionFailure = writebackProvision && !writebackProvision.ok ? siloProvisionFailure(writebackProvision) : null;
  const writeback = {
    ...writebackStatus,
    ...(provisionFailure
      ? {
          autoProvisionError: provisionFailure.message,
          autoProvisionCode: provisionFailure.code,
          fallbackToManual: provisionFailure.fallbackToManual,
        }
      : {}),
  };

  const refreshedConnection = getMediaConnectionById(connection.id) || connection;
  const publicConnection = {
    ...refreshedConnection,
    connectionId: connection.id,
    accountId: verified.accountId,
    profileId: verified.profileId,
    profileName: verified.profileName || verified.username,
    serverVersion: verified.serverVersion || "",
    apiMajor: verified.apiMajor ?? null,
    hasApiKey: true,
    hasMonitoringKey,
    hasSeparateMonitoringKey,
    monitoringViaPrimaryKey,
    libraryRestrictionsEnabled: Boolean(verified.libraryRestrictionsEnabled),
    allowedLibraryIds: Array.isArray(verified.allowedLibraryIds) ? verified.allowedLibraryIds : [],
    writebackConfigured: Boolean(writebackStatus.configured),
    writebackMode: writebackStatus.mode || null,
    writebackWebhookConnectionId: writebackStatus.webhookConnectionId || null,
    writebackExternalUserId: writebackStatus.externalUserId || null,
    writebackProvisionedAt: writebackStatus.provisionedAt || null,
    writebackLastVerifiedAt: writebackStatus.lastVerifiedAt || null,
    writebackLastError: writebackStatus.lastError || null,
    capabilities: SILO_CAPABILITIES,
  };
  return sendJson(res, {
    ok: true,
    connectionId: connection.id,
    connection: publicConnection,
    profile: {
      accountId: verified.accountId,
      username: verified.username,
      profileId: verified.profileId,
      profileName: verified.profileName,
      libraryRestrictionsEnabled: verified.libraryRestrictionsEnabled,
      allowedLibraryIds: verified.allowedLibraryIds,
    },
    libraries: verified.libraries,
    hasMonitoringKey,
    hasSeparateMonitoringKey,
    monitoringViaPrimaryKey,
    writeback,
  }, 200, NO_STORE);
}

export async function handleSiloWritebackConfig(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal || !(await requireMediaAuthAdmin(req, res, principal))) return;
  if (req.method !== "POST") return methodNotAllowed(res);

  const body = await readJson(req);
  const connectionId = String(body.connectionId || "").trim();
  const action = String(body.action || "status").trim().toLowerCase();
  if (!connectionId) {
    return sendJson(res, { ok: false, error: "connectionId is required", code: "SILO_CONNECTION_ID_REQUIRED" }, 400);
  }
  if (!["status", "auto_provision", "save_manual", "clear"].includes(action)) {
    return sendJson(res, { ok: false, error: "Unsupported Silo writeback action", code: "SILO_WRITEBACK_INVALID_ACTION" }, 400);
  }

  const conn = getMediaConnectionById(connectionId, { includeCredential: action === "auto_provision" });
  if (!conn || conn.provider !== "silo") {
    return sendJson(res, { ok: false, error: "Silo connection not found", code: "SILO_CONNECTION_NOT_FOUND" }, 404);
  }

  if (action === "status") {
    return sendJson(res, { ok: true, writeback: getSiloWritebackPublicStatus(conn.id) }, 200, NO_STORE);
  }

  if (action === "clear") {
    clearSiloWriteback(conn.id);
    bumpDataVersion("silo-writeback-clear");
    writeAuditLog("media-auth.silo.writeback.cleared", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: { connectionId: conn.id, serverId: conn.serverId },
    });
    return sendJson(res, { ok: true, writeback: getSiloWritebackPublicStatus(conn.id) }, 200, NO_STORE);
  }

  if (action === "save_manual") {
    let announced;
    try {
      announced = await announceSiloWebhookUser({
        webhookUrl: pastedSiloWebhookUrl(body.webhookUrl, conn.baseUrl),
        externalUserId: String(body.externalUserId ?? "").trim() || defaultSiloExternalUserId(conn.id),
        profileName: conn.remoteUsername,
      });
      if (announced.invalidUrl) {
        return sendJson(res, { ok: false, writeback: getSiloWritebackPublicStatus(conn.id), ...SILO_WEBHOOK_NOT_FOUND }, 400, NO_STORE);
      }
      saveManualSiloWriteback(
        { ...conn, connectionId: conn.id },
        {
          webhookUrl: String(body.webhookUrl ?? "").trim(),
          externalUserId: String(body.externalUserId ?? "").trim() || undefined,
        },
      );
    } catch (error) {
      const status = Number(error?.status);
      return sendJson(res, {
        ok: false,
        writeback: getSiloWritebackPublicStatus(conn.id),
        error: "Enter a valid Silo Webhook Sync URL for this server.",
        code: error?.code || "SILO_INVALID_WEBHOOK_URL",
      }, Number.isInteger(status) && status >= 400 && status < 500 ? status : 400, NO_STORE);
    }
    bumpDataVersion("silo-writeback-manual");
    writeAuditLog("media-auth.silo.writeback.manual_saved", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: { connectionId: conn.id, serverId: conn.serverId },
    });
    return sendJson(res, { ok: true, announced: announced.ok, writeback: getSiloWritebackPublicStatus(conn.id) }, 200, NO_STORE);
  }

  let result;
  try {
    result = await autoProvisionSiloWriteback(
      {
        ...conn,
        connectionId: conn.id,
        apiKey: conn.credential,
        profileId: conn.remoteUserId,
        profileName: conn.remoteUsername,
      },
      { externalUserId: String(body.externalUserId ?? "").trim() || undefined },
    );
  } catch (error) {
    result = error;
  }

  if (!result?.ok) {
    const failure = siloProvisionFailure(result);
    return sendJson(res, {
      ok: false,
      writeback: getSiloWritebackPublicStatus(conn.id),
      error: failure.message,
      code: failure.code,
      fallbackToManual: failure.fallbackToManual,
    }, failure.fallbackToManual ? 403 : (result?.status === 400 ? 400 : 502), NO_STORE);
  }

  bumpDataVersion("silo-writeback-auto");
  writeAuditLog("media-auth.silo.writeback.auto_provisioned", {
    ip: req.ip || req.socket?.remoteAddress,
    detail: { connectionId: conn.id, serverId: conn.serverId, reused: Boolean(result.reused) },
  });
  return sendJson(res, { ok: true, writeback: getSiloWritebackPublicStatus(conn.id) }, 200, NO_STORE);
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
    const manualProvider = normalizedLower.match(/^legacy:(plex|emby|jellyfin)$/)?.[1];
    if (manualProvider) return disconnectManualServer(req, res, manualProvider);
    if (isBareProvider) {
      if (normalizedLower === "plex") return handlePlexConnection(req, res);
      if (normalizedLower === "silo") {
        const removed = disableMediaConnection("silo");
        if (!removed) return sendJson(res, NOTHING_REMOVED, 404);
        clearEmptyAppLinksCache();
        clearSeerrMediaStatusCache();
        writeAuditLog("media-auth.silo.disconnected", { ip: req.ip || req.socket?.remoteAddress, detail: { removed } });
        return sendJson(res, { ok: true, removed, guidance: disconnectGuidance("silo") });
      }
      return handleEmbyLikeConnection(req, res, normalizedLower);
    }
    const conn = getMediaConnectionById(target, { includeCredential: true });
    if (!conn) return sendJson(res, { error: "Media connection not found" }, 404);
    let revoked = false;
    if (conn.provider === "emby" || conn.provider === "jellyfin") {
      revoked = await logoutEmbyLike(conn, getActiveAuthDevice(conn.provider));
    }
    const removed = disableMediaConnection(conn.id);
    if (!removed) return sendJson(res, NOTHING_REMOVED, 404);
    const promotedConnectionId = cleanupDeletedConnectionSettings(conn);
    clearEmptyAppLinksCache();
    clearSeerrMediaStatusCache();
    const hasRemoteLogout = conn.provider === "emby" || conn.provider === "jellyfin";
    writeAuditLog(`media-auth.${conn.provider}.disconnected`, {
      ip: req.ip || req.socket?.remoteAddress,
      detail: {
        connectionId: conn.id,
        serverId: conn.serverId,
        removed,
        ...(promotedConnectionId ? { promotedConnectionId } : {}),
        ...(hasRemoteLogout ? { remoteLogout: revoked } : {}),
      },
    });
    return sendJson(res, {
      ok: true,
      removed,
      connectionId: conn.id,
      provider: conn.provider,
      promotedConnectionId,
      ...(hasRemoteLogout ? { remoteLogout: revoked } : {}),
      guidance: disconnectGuidance(conn.provider, revoked),
    });
  }

  return methodNotAllowed(res);
}
