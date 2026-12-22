// Silo-specific orchestration for the install-admin Users flow. Members' keys
// are verified here and persisted only through the encrypted connection repo
// inside the target user's tenant.
import crypto from "node:crypto";
import { bumpDataVersion, db, parseJson, toJson } from "../db.js";
import { getMediaConnectionById, getOrCreateAuthDevice, listMediaConnections, saveMediaConnection, disableMediaConnection } from "../utils/mediaConnectionRepo.js";
import { createSiloMemberKey, deleteSiloMemberKey, keyLeftBehind } from "../utils/siloAdminKeys.js";
import { normalizeLibraryMonitoringProvider } from "../utils/librarySelection.js";
import { loadAdminServerConfig } from "../utils/serverPeople.js";
import { setCreatedSiloKey } from "../utils/userLinks.js";
import { verifySiloMonitoringKey, verifySiloProfileKey } from "../utils/siloClient.js";
import { autoProvisionSiloWriteback, clearSiloWriteback, getSiloWritebackPublicStatus } from "../utils/siloWriteback.js";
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

// Every failure names its cause, with a 4xx status because sendJson hides 5xx texts. The text never includes the key or Silo's reply body.
function siloKeyError(error, profileName) {
  const who = profileName || "the chosen profile";
  if (error?.code === "SILO_UNAUTHORIZED") return siloFailure("Silo did not accept this key. Copy the whole key again, or create a new one: it may be mistyped or deleted.", 400, error.code);
  if (error?.code === "SILO_WATCH_SCOPE_REQUIRED" || error?.code === "SILO_FORBIDDEN") return siloFailure("This key is missing access Plekt needs. Create one in Silo with Full access, or with catalog:read, watch:read and watch:write.", 400, "SILO_WATCH_SCOPE_REQUIRED");
  if (error?.code === "SILO_PROFILE_MISMATCH" || error?.code === "SILO_PROFILE_MISSING") return siloFailure(`This key belongs to a different Silo account or profile, not ${who}. Create the key again with the right person chosen in Silo's User field.`, 409, "SILO_PROFILE_MISMATCH");
  if (error?.code === "SILO_SERVER_MISMATCH") return siloFailure("This key is for a different Silo server.", 409, error.code);
  if (error?.status) return siloFailure(`Silo could not check this key (HTTP ${error.status}). Try again in a minute.`, 409, "SILO_PROFILE_VERIFY_FAILED");
  return siloFailure("Plekt could not reach your Silo server. Check that Silo is running, then try again.", 409, "SILO_UNREACHABLE");
}

// Deletes keys Plekt created, from the server each belongs to. Returns a message
// naming every key that is still in Silo, or "" when all are gone.
export async function deleteCreatedSiloKeys(keys, admin = null) {
  const list = keys.filter(Boolean);
  if (!list.length) return "";
  const servers = profilesFor(admin || await loadAdminServerConfig().catch(() => ({})));
  const results = await Promise.all(list.map((key) => deleteSiloMemberKey(servers.filter((entry) => String(entry.serverId || "") === key.serverId), key)));
  return results.filter((result) => !result.deleted).map((result) => keyLeftBehind(result.label)).join("").trim();
}

// For a link that failed: removes the key made for it and adds any leftover to the error.
export async function discardSiloLinkKeys(connections, admin, error) {
  const left = await deleteCreatedSiloKeys(connections.map((entry) => entry?.createdKey), admin);
  if (!left) return error;
  if (!error?.expose) return siloFailure(`The link could not be saved. ${left}`, 409, "SILO_LINK_FAILED");
  error.message = `${error.message} ${left}`;
  return error;
}

// Without a pasted key, Plekt creates one with the administrator's own key.
// Silo's admin screen only makes account keys, so those are accepted as well as
// profile keys. The account and profile must still be exactly the ones chosen.
export async function verifySiloHouseholdLink(raw, admin = {}, username = "") {
  const serverId = String(raw?.serverId || "").trim();
  const profileId = String(raw?.remoteUserId || "").trim();
  const accountId = String(raw?.remoteAccountId || "").trim();
  const pastedKey = String(raw?.profileApiKey || "").trim();
  const servers = profilesFor(admin).filter((entry) => entry?.configured && String(entry.serverId || "") === serverId);
  const server = servers.find((entry) => Boolean(entry.monitoringApiKey));
  if (!server) throw siloFailure("Choose a profile from a Silo server connected by the administrator.", 409, "SILO_SERVER_MISMATCH");
  if (server.serverOwned === false) throw siloFailure("Silo household linking requires a server connected by its owner.", 409, "SILO_OWNER_CONNECTION_REQUIRED");
  if (!server.monitoringApiKey) throw siloFailure("The administrator's Silo server needs a verified monitoring key before profiles can be linked.", 409, "SILO_MONITORING_REQUIRED");
  if (!serverId || !profileId || !accountId) throw siloFailure("Choose a Silo profile.", 400, "SILO_PROFILE_REQUIRED");
  if (servers.some((entry) => String(entry.ownUserId || entry.profileId || "") === profileId
    && (!entry.accountId || String(entry.accountId) === accountId))) {
    throw siloFailure("The administrator's own Silo profile cannot be linked to another Plekt user.", 409, "SILO_OWN_PROFILE");
  }

  // Checked before a key is created, so a profile that can't be linked leaves nothing in Silo.
  try {
    const monitor = await verifySiloMonitoringKey(server.baseUrl, server.monitoringApiKey, { expectedServerId: serverId, accountId, profileId });
    if (monitor.profileVisible !== true) throw siloFailure("Selected profile is outside the monitoring key's account visibility.");
  } catch (error) {
    if (!error?.status) throw siloKeyError(error);
    throw siloFailure("The administrator's Silo monitoring key no longer grants access to this profile.", 409, "SILO_MONITORING_PROFILE_MISMATCH");
  }

  const made = pastedKey ? null : await createSiloMemberKey(servers, { accountId, username });
  const createdKey = made ? { id: made.id, label: made.label, accountId, serverId } : null;
  const profileApiKey = pastedKey || made.key;
  const profileName = String(raw?.remoteUsername || "").trim();
  try {
    let verified;
    try {
      verified = await verifySiloProfileKey(server.baseUrl, profileApiKey, { expectedServerId: serverId, profileId, requireWatchRead: true, lane: "interactive" });
    } catch (error) {
      throw siloKeyError(error, profileName);
    }
    if (verified.serverId !== serverId || verified.profileId !== profileId || verified.accountId !== accountId) {
      throw siloKeyError({ code: "SILO_PROFILE_MISMATCH" }, profileName);
    }
    return { server, verified, profileApiKey, createdKey };
  } catch (error) {
    throw await discardSiloLinkKeys([{ createdKey }], admin, error);
  }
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

async function saveSiloHouseholdConnection(username, link, { server, verified, profileApiKey, createdKey = null }) {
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
        const identity = await verifySiloProfileKey(candidate.baseUrl, candidate.credential, { expectedServerId: link.serverId, profileId: link.remoteUserId, requireWatchRead: true });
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
    // Only a first link picks libraries. A choice made earlier is never replaced.
    const pickLibraries = !previousEntry?.siloHouseholdLink && !previousEntry?.libraryMonitoring;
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
        ...(pickLibraries ? {
          libraryMonitoring: normalizeLibraryMonitoringProvider({
            serverId: link.serverId, serverName: server.serverName || verified.serverName || "Silo", revision: 1,
            selectedIds: verified.libraries.map((library) => library.id), selectedLibraries: verified.libraries, updatedAt: Date.now(),
          }),
        } : {}),
      };
      writeStoredConfig(stored);
    }).immediate();
    // Same tick as the save, so the recorded key is always the one in use. A
    // connection the user made keeps its own key, so a new one is not needed.
    const replacedKey = setCreatedSiloKey(username, link, wasIndependent ? null : createdKey);
    return {
      connectionId: connection.id,
      reusedIndependentConnection: wasIndependent,
      librariesSelected: pickLibraries ? verified.libraries.length : null,
      unusedKeys: [replacedKey, wasIndependent ? createdKey : null].filter(Boolean),
    };
  });
}

// Saves the link's connection, sets up sending to Silo, then deletes any key it no longer uses.
export async function connectSiloHouseholdLink(username, link, siloConnection, admin) {
  const { unusedKeys, ...connection } = await saveSiloHouseholdConnection(username, link, siloConnection);
  const writeback = await setUpSiloHouseholdWriteback(username, connection.connectionId, siloConnection);
  const keyWarning = await deleteCreatedSiloKeys(unusedKeys, admin);
  return { ...connection, writeback, keyCreated: Boolean(siloConnection.createdKey), ...(keyWarning ? { keyWarning } : {}) };
}

// Plekt can only send watches to Silo through a Silo webhook. A Full access key
// lets Plekt create it; otherwise the link stands and the reason is reported.
async function setUpSiloHouseholdWriteback(username, connectionId, { server, verified, profileApiKey }) {
  const context = { name: username, role: "user", dataDir: tenantDataDir(username) };
  return runWithUserContext(context, async () => {
    if (getSiloWritebackPublicStatus(connectionId).configured) return { configured: true };
    try {
      const result = await autoProvisionSiloWriteback({
        connectionId, baseUrl: server.baseUrl, apiKey: profileApiKey, profileId: verified.profileId, profileName: verified.profileName,
      });
      if (result?.ok) {
        bumpDataVersion("silo-household-writeback");
        return { configured: true };
      }
      return { configured: false, reason: result?.code === "SILO_WEBHOOK_SYNC_UNAVAILABLE" ? "unavailable" : result?.fallbackToManual ? "manual" : "failed" };
    } catch {
      return { configured: false, reason: "failed" };
    }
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
        clearSiloWriteback(id);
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
