// The new full Plex account a managed user moves to. Its sign-in is kept in a table of its own, where nothing that syncs
// looks, until the move starts. Works in the active (receiving) user's context; owner checks run as the administrator.
import { db } from "../db.js";
import { disableStoredLegacyCredential, loadMediaConfig, saveConnectionLibraryMonitoring } from "./configStore.js";
import { decryptCredential, encryptCredential } from "./credentialVault.js";
import { validateLibrarySelectionSave } from "./librarySelection.js";
import { getMediaConnectionById, getPlexLegacyAuthDevice, listMediaConnections, saveMediaConnection } from "./mediaConnectionRepo.js";
import { listOwnedPlexServers, ManagedProfileError, ownedPlexConnection } from "./managedProfileSource.js";
import { otherPlektUserOnPlexAccount } from "./plexAccountClaims.js";
import { isVerifiedPlexAccountId, plexAccountConflict, plexAccountConflictMessage } from "./plexAccountLayout.js";
import { createPlexPin, plexAuthUrl, pollPlexPin } from "./plexAuth.js";
import { discoverPlexResourceLibraries, plexAccount, plexLibraryConfig, plexResourceId, plexResources } from "./plexServerLibraries.js";
import { runAsAdmin } from "./userContext.js";

const readRow = db.prepare("SELECT * FROM managed_profile_accounts WHERE move_id=?");
const dropRow = db.prepare("DELETE FROM managed_profile_accounts WHERE move_id=? AND status<>'connected'");
const secretOf = (row) => (row.secret_json ? JSON.parse(decryptCredential(JSON.parse(row.secret_json))) : {});
const seal = (secret) => JSON.stringify(encryptCredential(JSON.stringify(secret)));
const setRow = (moveId, values) => db.prepare(`UPDATE managed_profile_accounts SET ${Object.keys(values).map((name) => `${name}=@${name}`).join(",")},updated_at=@now
  WHERE move_id=@moveId`).run({ ...values, moveId, now: Date.now() }).changes === 1;

export function moveAccount(moveId) {
  const row = readRow.get(moveId);
  if (!row) return null;
  const server = JSON.parse(row.server_json);
  return { status: row.status, accountId: row.account_id, username: row.username, serverId: server.serverId || "", serverName: server.serverName || "", addresses: server.addresses || [],
    libraryIds: JSON.parse(row.libraries_json).selectedIds || [], servers: JSON.parse(row.servers_json), connectionId: row.connection_id, resumePositions: server.resumePositions || "" };
}

// What the administrator may see: no addresses and no tokens.
export function publicMoveAccount(moveId) {
  const account = moveAccount(moveId);
  if (!account) return null;
  const { addresses, ...rest } = account;
  return rest;
}

export const setMoveServers = (moveId, connectionIds) => setRow(moveId, { servers_json: JSON.stringify(connectionIds) });
// How the places went, for the result. A move finished by an older version may hold "home": it sent none to Plex Home members.
export const setMovePositions = (moveId, resumePositions) => setRow(moveId, { server_json: JSON.stringify({ ...JSON.parse(readRow.get(moveId).server_json), resumePositions }) });

const cannotCheck = (what) => new ManagedProfileError("CANNOT_CHECK_ACCOUNT", `Plekt could not check ${what}, so this account was not accepted. Try again.`);

export async function ownerConnectionFor(serverId, deps = {}) {
  return runAsAdmin(async () => {
    const server = (await listOwnedPlexServers(deps)).find((entry) => entry.serverId === serverId);
    if (!server) throw new ManagedProfileError("SERVER_MISSING", "The old profile's Plex server is no longer connected by its owner.");
    return ownedPlexConnection(server.connectionId, deps);
  });
}

// Checks that need only what is saved. Repeated right before the connection is saved, with nothing awaited in between.
function refuseClaimedAccount(accountId) {
  let other;
  try { other = otherPlektUserOnPlexAccount(accountId, { strict: true }); } catch { throw cannotCheck("the other Plekt users"); }
  if (other) throw new ManagedProfileError("ACCOUNT_IN_USE", "This Plex account is already connected to another Plekt user.");
  const mine = listMediaConnections({ provider: "plex" });
  if (mine.some((entry) => !isVerifiedPlexAccountId(entry.remoteUserId))) throw cannotCheck("which Plex account this Plekt user already has");
  const conflict = plexAccountConflict(mine, accountId);
  if (conflict) throw new ManagedProfileError("OTHER_PLEX_ACCOUNT", plexAccountConflictMessage(conflict));
}

function refuseWrongAccount(account, move, owner, resource) {
  if (!/^\d+$/.test(account.id) || !account.username) throw new ManagedProfileError("NOT_A_FULL_ACCOUNT", "Plex did not describe this as a full account. Sign in with the person's own Plex account.");
  if (!isVerifiedPlexAccountId(owner.remoteUserId)) throw cannotCheck("who owns the server");
  if (account.id === String(owner.remoteUserId) || resource?.owned === true) throw new ManagedProfileError("ACCOUNT_IS_OWNER", "This is the server owner's account. Sign in with the person's own Plex account.");
  if (account.id === String(move.accountId)) throw new ManagedProfileError("ACCOUNT_IS_OLD_PROFILE", "This is the old profile. Sign in with the new Plex account.");
  refuseClaimedAccount(account.id);
}

// A manual address-and-token setup does not say whose it is.
async function refuseManualPlex() {
  const { plex } = await loadMediaConfig({ resolveConnections: false });
  if (plex?.token && !listMediaConnections({ provider: "plex" }).length) throw new ManagedProfileError("OTHER_PLEX_ACCOUNT", "This Plekt user has a Plex server added by address and token. Remove it first.");
}

export async function startMoveSignIn(move, { originUrl = "", createPin = createPlexPin } = {}) {
  const row = readRow.get(move.id);
  if (row?.status === "connected" && getMediaConnectionById(row.connection_id)) throw new ManagedProfileError("ALREADY_CONNECTED", "The new account is already connected.");
  await refuseManualPlex();
  const device = getPlexLegacyAuthDevice();
  const pin = await createPin(device, { strong: true, includeJwk: false, originUrl });
  db.prepare(`INSERT OR REPLACE INTO managed_profile_accounts(move_id,status,secret_json,expires_at,updated_at) VALUES(?,'waiting',?,?,?)`)
    .run(move.id, seal({ pinId: pin.id }), pin.expiresAt, Date.now());
  return { status: "waiting", authUrl: plexAuthUrl({ device, code: pin.code, publicBaseUrl: originUrl }), expiresAt: pin.expiresAt };
}

const addressesOf = (resource) => [...new Set((resource.connections || resource.Connection || []).map((entry) => String(entry.uri || "")).filter(Boolean))]
  .sort((a, b) => Number(b.startsWith("https:")) - Number(a.startsWith("https:")));

// Who signed in, checked against everyone they must not be, and whether the server is shared with them.
async function identify(move, token, deps) {
  const { account: readAccount = plexAccount, resources: readResources = plexResources } = deps;
  const device = getPlexLegacyAuthDevice();
  const [account, resources, owner] = await Promise.all([readAccount(device, token), readResources(device, token), ownerConnectionFor(move.serverId, deps)]);
  const resource = resources.find((entry) => plexResourceId(entry) === move.serverId);
  refuseWrongAccount(account, move, owner, resource);
  return { account, resource };
}

export async function checkMoveSignIn(move, deps = {}) {
  const row = readRow.get(move.id);
  if (!row) throw new ManagedProfileError("SIGN_IN_NOT_STARTED", "Start the sign-in first.");
  if (["confirmed", "connected"].includes(row.status)) return { ...publicMoveAccount(move.id) };
  const secret = secretOf(row);
  if (!secret.token) {
    if (row.expires_at <= Date.now()) { dropRow.run(move.id); throw new ManagedProfileError("SIGN_IN_EXPIRED", "The sign-in ran out of time. Start it again."); }
    const result = await (deps.pollPin || pollPlexPin)({ device: getPlexLegacyAuthDevice(), privateKey: null, pinId: secret.pinId, strong: false });
    if (!result.authorised) return { status: "waiting", expiresAt: row.expires_at };
    secret.token = result.token;
    setRow(move.id, { status: "signed_in", secret_json: seal(secret) });
  }
  let found;
  try {
    found = await identify(move, secret.token, deps);
  } catch (error) {
    // A refused account's sign-in is not kept.
    if (error instanceof ManagedProfileError && !["CANNOT_CHECK_ACCOUNT", "SERVER_MISSING"].includes(error.code)) dropRow.run(move.id);
    throw error;
  }
  const { account, resource } = found;
  setRow(move.id, { account_id: account.id, username: account.username });
  if (!resource) throw new ManagedProfileError("INVITE_NOT_ACCEPTED", "This account cannot see the server yet. Share the libraries with it, let the person accept the invite, then check again.");
  const reached = await (deps.discover || discoverPlexResourceLibraries)(resource, secret.token);
  if (!reached.verified) throw new ManagedProfileError("PLEX_UNREACHABLE", "Plekt could not reach the Plex server with this account.", 502);
  secret.serverToken = reached.serverCredential;
  setRow(move.id, { secret_json: seal(secret), server_json: JSON.stringify({ ...reached.verified, addresses: addressesOf(resource) }) });
  return { status: "signed_in", accountId: account.id, username: account.username, serverId: move.serverId, serverName: reached.verified.serverName,
    libraries: reached.libraries.map(({ id, title, name, type }) => ({ id: String(id), title: title || name || "", type })) };
}

// The administrator names the account they saw. Only then is anything kept for the move.
export async function confirmMoveSignIn(move, { accountId, libraryIds }, deps = {}) {
  const row = readRow.get(move.id);
  if (!row || !["signed_in", "confirmed"].includes(row.status)) throw new ManagedProfileError("SIGN_IN_NOT_STARTED", "Sign in with the new account first.");
  const secret = secretOf(row);
  const server = JSON.parse(row.server_json);
  if (!secret.serverToken || !row.account_id) throw new ManagedProfileError("SIGN_IN_NOT_CHECKED", "Check the sign-in first.");
  if (String(accountId || "") !== row.account_id) throw new ManagedProfileError("WRONG_ACCOUNT", "The confirmed account is not the one that signed in. Check it again.");
  if (!Array.isArray(libraryIds) || !libraryIds.length) throw new ManagedProfileError("NO_LIBRARIES", "Choose at least one library.", 400);
  await verifyMoveAccount(move, deps);
  const { selection } = await (deps.validateLibraries || validateLibrarySelectionSave)({ provider: "plex", providerConfig: plexLibraryConfig(server, secret.serverToken), requestedIds: libraryIds.map(String), currentMonitoring: {}, expectedServerId: move.serverId })
    .catch((error) => { throw new ManagedProfileError(error.code || "LIBRARY_CHECK_FAILED", error.message, error.status || 502); });
  if (!setRow(move.id, { status: "confirmed", libraries_json: JSON.stringify(selection) })) throw new ManagedProfileError("SIGN_IN_NOT_STARTED", "The sign-in was removed. Start it again.");
  return publicMoveAccount(move.id);
}

// Asked again before the pause and before the connection is saved: the saved token must still be that person's.
export async function verifyMoveAccount(move, deps = {}) {
  const row = readRow.get(move.id);
  const { token } = secretOf(row);
  const { account, resource } = await identify(move, token, deps);
  if (account.id !== row.account_id) throw new ManagedProfileError("WRONG_ACCOUNT", "The sign-in now belongs to a different Plex account.");
  if (!resource) throw new ManagedProfileError("INVITE_NOT_ACCEPTED", "This account can no longer see the server.");
}

export function forgetMoveSignIn(moveId) {
  if (readRow.get(moveId)?.status === "connected") throw new ManagedProfileError("ALREADY_CONNECTED", "The new account is already connected. Disconnect it in the user's settings.");
  return dropRow.run(moveId).changes === 1;
}

export const moveSignInToken = (moveId) => secretOf(readRow.get(moveId)).serverToken || "";

// Saves the one chosen server as an ordinary connection. Called in the transaction that turns the pause on, so syncing
// never sees the connection without it.
export function connectMoveAccount(moveId) {
  const row = readRow.get(moveId);
  if (row?.status === "connected" && getMediaConnectionById(row.connection_id)) return row.connection_id;
  if (row?.status !== "confirmed") throw new ManagedProfileError("NOT_CONNECTED", "Connect the new Plex account first.");
  refuseClaimedAccount(row.account_id);
  const { token, serverToken } = secretOf(row);
  const { baseUrl, serverId, serverName } = JSON.parse(row.server_json);
  const before = listMediaConnections({ provider: "plex" });
  const connection = saveMediaConnection({
    id: before.find((entry) => entry.serverId === serverId)?.id, provider: "plex", baseUrl, serverId, serverName, authDeviceId: getPlexLegacyAuthDevice().id,
    remoteUserId: row.account_id, remoteUsername: row.username, authKind: "plex_legacy", credential: token, serverCredential: serverToken, serverOwned: false,
  });
  saveConnectionLibraryMonitoring(connection.id, JSON.parse(row.libraries_json), { provider: "plex" });
  if (!before.length) disableStoredLegacyCredential("plex", connection.id, { authMode: "account", activate: true });
  setRow(moveId, { status: "connected", connection_id: connection.id, secret_json: "" });
  return connection.id;
}
