// Silo-specific orchestration for the install-admin Users flow. Profile keys
// are verified here and persisted only through the encrypted connection repo
// inside the target user's tenant.
import crypto from "node:crypto";
import { bumpDataVersion, db, parseJson, toJson } from "../db.js";
import { getMediaConnectionById, getOrCreateAuthDevice, listMediaConnections, saveMediaConnection, disableMediaConnection } from "../utils/mediaConnectionRepo.js";
import { verifySiloMonitoringKey, verifySiloProfileKey } from "../utils/siloClient.js";
import { runWithUserContext } from "../utils/userContext.js";
import { tenantDataDir } from "../utils/tenancy.js";

const SETTINGS_ID = "mediaConfig";

function siloFailure(message, status = 400, code = "SILO_LINK_INVALID") {
  return Object.assign(new Error(message), { status, code, expose: true });
}

function profilesFor(admin = {}) {
  const list = Array.isArray(admin?.servers?.silo) ? admin.servers.silo : [];
  return list.length ? list : (admin?.silo?.configured ? [admin.silo] : []);
}

// The profile-scoped handshake proves this key can read progress without a
// profile header, which account keys cannot do on tested Silo builds.
export async function verifySiloHouseholdLink(raw, admin = {}) {
  const serverId = String(raw?.serverId || "").trim();
  const profileId = String(raw?.remoteUserId || "").trim();
  const accountId = String(raw?.remoteAccountId || "").trim();
  const profileApiKey = String(raw?.profileApiKey || "").trim();
  const servers = profilesFor(admin).filter((entry) => entry?.configured && String(entry.serverId || "") === serverId);
  const server = servers.find((entry) => Boolean(entry.monitoringApiKey));
  if (!server) throw siloFailure("Choose a profile from a Silo server connected by the administrator.", 409, "SILO_SERVER_MISMATCH");
  if (server.serverOwned === false) throw siloFailure("Silo household linking requires a server connected by its owner.", 409, "SILO_OWNER_CONNECTION_REQUIRED");
  if (!server.monitoringApiKey) throw siloFailure("The administrator's Silo server needs a verified monitoring key before profiles can be linked.", 409, "SILO_MONITORING_REQUIRED");
  if (!serverId || !profileId || !accountId || !profileApiKey) throw siloFailure("A Silo account, profile, and profile API key are required.", 400, "SILO_PROFILE_KEY_REQUIRED");
  if (servers.some((entry) => String(entry.ownUserId || entry.profileId || "") === profileId
    && (!entry.accountId || String(entry.accountId) === accountId))) {
    throw siloFailure("The administrator's own Silo profile cannot be linked to another Plekt user.", 409, "SILO_OWN_PROFILE");
  }

  let verified;
  try {
    verified = await verifySiloProfileKey(server.baseUrl, profileApiKey, { expectedServerId: serverId, profileId, requireProfileScoped: true });
  } catch (error) {
    if (error?.expose) throw error;
    throw siloFailure("Could not verify the selected Silo profile key. Check that it is valid and scoped to this profile.", 400, "SILO_PROFILE_VERIFY_FAILED");
  }
  if (verified.serverId !== serverId || verified.profileId !== profileId || verified.accountId !== accountId) {
    throw siloFailure("The Silo profile key does not match the selected server, account, and profile.", 409, "SILO_PROFILE_MISMATCH");
  }
  try {
    const monitor = await verifySiloMonitoringKey(server.baseUrl, server.monitoringApiKey, { expectedServerId: serverId, accountId, profileId });
    if (monitor.profileVisible !== true) throw new Error("Selected profile is outside the monitoring key's account visibility.");
  } catch {
    throw siloFailure("The administrator's Silo monitoring key no longer grants access to this profile.", 409, "SILO_MONITORING_PROFILE_MISMATCH");
  }
  return { server, verified, profileApiKey };
}

function readStoredConfig() {
  const row = db.prepare("SELECT data FROM settings WHERE id=?").get(SETTINGS_ID);
  return parseJson(row?.data, {}) || {};
}

function writeStoredConfig(stored) {
  db.prepare(`INSERT INTO settings (id,data,updated_at) VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at`)
    .run(SETTINGS_ID, toJson(stored), Date.now());
  bumpDataVersion("silo-household-link");
}

export async function saveSiloHouseholdConnection(username, link, { server, verified, profileApiKey }) {
  const context = { name: username, role: "user", dataDir: tenantDataDir(username) };
  return runWithUserContext(context, async () => {
    const stored = readStoredConfig();
    stored.connections = stored.connections && typeof stored.connections === "object" ? stored.connections : {};
    const matching = listMediaConnections({ provider: "silo" }).filter((entry) => (
      entry.serverId === link.serverId && entry.remoteUserId === link.remoteUserId
    ));
    let connection = matching.find((entry) => stored.connections?.[entry.id]?.accountId === link.remoteAccountId) || null;
    if (!connection && matching.length) {
      // A same-profile row without account metadata may be an older direct
      // connection. Verify its own credential before deciding whether it can
      // safely become the household-bound connection.
      const candidate = getMediaConnectionById(matching[0].id, { includeCredential: true });
      try {
        if (candidate.baseUrl !== server.baseUrl) throw siloFailure("This profile already has a Silo connection through a different server address.", 409, "SILO_CONNECTION_CONFLICT");
        const identity = await verifySiloProfileKey(candidate.baseUrl, candidate.credential, { expectedServerId: link.serverId, profileId: link.remoteUserId, requireProfileScoped: true });
        if (identity.accountId !== link.remoteAccountId || identity.profileId !== link.remoteUserId) {
          throw siloFailure("This profile already has a different Silo account connection in that user's workspace.", 409, "SILO_CONNECTION_CONFLICT");
        }
        connection = candidate;
      } catch (error) {
        if (error?.expose) throw error;
        throw siloFailure("This profile already has a Silo connection that could not be verified.", 409, "SILO_CONNECTION_CONFLICT");
      }
    }

    const previousEntry = connection ? stored.connections?.[connection.id] : null;
    const wasIndependent = Boolean(connection && (previousEntry?.siloLinkedConnectionOwned === false || !previousEntry?.siloHouseholdLink));
    db.transaction(() => {
      if (!connection) {
        const device = getOrCreateAuthDevice("silo", { deviceName: "Plekt" });
        connection = saveMediaConnection({
          id: crypto.randomUUID(),
          provider: "silo",
          authKind: "silo_api_key",
          authDeviceId: device.id,
          baseUrl: server.baseUrl,
          serverId: link.serverId,
          serverName: server.serverName || verified.serverName || "Silo",
          remoteUserId: link.remoteUserId,
          remoteUsername: link.remoteUsername || verified.profileName,
          credential: profileApiKey,
          lastValidatedAt: Date.now(),
        });
      } else if (!wasIndependent) {
        // Repeated household links support key rotation while keeping the same
        // connection ID, library choices, checkpoints, and writeback mapping.
        const existingCredentials = getMediaConnectionById(connection.id, { includeCredential: true });
        connection = saveMediaConnection({
          id: connection.id,
          provider: "silo",
          authKind: "silo_api_key",
          authDeviceId: connection.authDeviceId,
          baseUrl: server.baseUrl,
          serverId: link.serverId,
          serverName: server.serverName || verified.serverName || connection.serverName || "Silo",
          remoteUserId: link.remoteUserId,
          remoteUsername: link.remoteUsername || verified.profileName,
          credential: profileApiKey,
          serverCredential: existingCredentials?.serverCredential || null,
          lastValidatedAt: Date.now(),
        });
      }

      stored.connections[connection.id] = {
        ...(stored.connections[connection.id] || {}),
        connectionId: connection.id,
        provider: "silo",
        serverId: link.serverId,
        serverName: server.serverName || verified.serverName || "Silo",
        accountId: link.remoteAccountId,
        profileId: link.remoteUserId,
        profileName: link.remoteUsername || verified.profileName,
        libraryRestrictionsEnabled: Boolean(verified.libraryRestrictionsEnabled),
        allowedLibraryIds: Array.isArray(verified.allowedLibraryIds) ? verified.allowedLibraryIds : [],
        siloHouseholdLink: true,
        siloAdminConnectionId: server.connectionId || "",
        siloLinkedConnectionOwned: !wasIndependent,
        linkedViaAdmin: true,
        disabled: false,
      };
      writeStoredConfig(stored);
    }).immediate();
    return { connectionId: connection.id, reusedIndependentConnection: wasIndependent };
  });
}

export async function removeSiloHouseholdConnection(username, link) {
  const context = { name: username, role: "user", dataDir: tenantDataDir(username) };
  return runWithUserContext(context, async () => {
    const stored = readStoredConfig();
    const entries = stored.connections && typeof stored.connections === "object" ? stored.connections : {};
    const entry = Object.values(entries).find((candidate) => (
      candidate?.provider === "silo" && candidate.siloHouseholdLink === true
        && String(candidate.serverId || "") === link.serverId
        && String(candidate.profileId || candidate.remoteUserId || "") === link.remoteUserId
        && String(candidate.accountId || "") === link.remoteAccountId
    ));
    if (!entry) return false;
    const id = String(entry.connectionId || "");
    db.transaction(() => {
      if (id && entry.siloLinkedConnectionOwned === true) {
        disableMediaConnection(id);
        delete entries[id];
      } else {
        entry.siloHouseholdLink = false;
        entry.siloAdminConnectionId = "";
        entry.siloLinkedConnectionOwned = false;
        entry.linkedViaAdmin = false;
      }
      stored.connections = entries;
      writeStoredConfig(stored);
    }).immediate();
    return true;
  });
}
