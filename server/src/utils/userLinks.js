// Links between Plekt users and people on the install administrator's Emby,
// Jellyfin and Plex servers ("Add users from your server"). Rows live only in
// the administrator's database (adminDb), whatever user context is active, and
// hold no passwords, tokens or keys. One remote user (provider + server ID +
// remote user ID) belongs to at most one Plekt user.
import crypto from "node:crypto";
import { adminDb } from "../db.js";
import { normalizeUserName } from "./tenancy.js";

export const LINK_PROVIDERS = Object.freeze(["emby", "jellyfin", "plex", "silo"]);

function clean(value) {
  return String(value ?? "").trim();
}

function linkError(message, status, code, extra = {}) {
  return Object.assign(new Error(message), { status, code, expose: true, ...extra });
}

function rowToLink(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.plekt_user,
    provider: row.provider,
    serverId: row.server_id,
    remoteUserId: row.remote_user_id,
    remoteUsername: row.remote_username || "",
    ...(row.provider === "silo" ? { remoteAccountId: row.remote_account_id || "" } : {}),
    createdAt: row.created_at,
  };
}

// Validates and trims a link from a request. Throws a 400 error on bad input.
export function normalizeLink(input = {}) {
  const provider = clean(input.provider).toLowerCase();
  if (!LINK_PROVIDERS.includes(provider)) throw linkError("Choose Emby, Jellyfin, Plex or Silo for the link.", 400, "INVALID_PROVIDER");
  const serverId = clean(input.serverId);
  const remoteUserId = clean(input.remoteUserId);
  if (!serverId || serverId.length > 200) throw linkError("The link needs a server ID.", 400, "INVALID_SERVER_ID");
  if (!remoteUserId || remoteUserId.length > 200) throw linkError("The link needs a remote user ID.", 400, "INVALID_REMOTE_USER");
  const remoteAccountId = clean(input.remoteAccountId);
  if (provider === "silo" && (!remoteAccountId || remoteAccountId.length > 200)) {
    throw linkError("The link needs a Silo account ID.", 400, "INVALID_REMOTE_ACCOUNT");
  }
  return { provider, serverId, remoteUserId, remoteUsername: clean(input.remoteUsername).slice(0, 200), ...(provider === "silo" ? { remoteAccountId } : {}) };
}

export function listLinks() {
  return adminDb.prepare("SELECT * FROM user_server_links ORDER BY plekt_user, provider, created_at").all().map(rowToLink);
}

export function listLinksForUser(username, { provider = "", serverId = "" } = {}) {
  const rows = adminDb.prepare("SELECT * FROM user_server_links WHERE plekt_user=? ORDER BY provider, created_at")
    .all(normalizeUserName(username)).map(rowToLink);
  const normProvider = clean(provider).toLowerCase();
  const normServerId = clean(serverId);
  return rows.filter((entry) => (
    (!normProvider || entry.provider === normProvider)
    && (!normServerId || entry.serverId === normServerId)
  ));
}

export function findLinkByRemote(provider, serverId, remoteUserId) {
  return rowToLink(adminDb.prepare("SELECT * FROM user_server_links WHERE provider=? AND server_id=? AND remote_user_id=?")
    .get(clean(provider).toLowerCase(), clean(serverId), clean(remoteUserId)));
}

// Adds a link for a Plekt user. Returns { added: true|false, link }; adding the
// same link to the same user again is a no-op. A remote user already linked to
// another Plekt user throws a 409 LINK_TAKEN error naming that user.
export function addLink(username, input) {
  const name = normalizeUserName(username);
  if (!name) throw linkError("A Plekt user is required.", 400, "INVALID_USER");
  const link = normalizeLink(input);
  let result;
  adminDb.transaction(() => {
    const existing = findLinkByRemote(link.provider, link.serverId, link.remoteUserId);
    if (existing && existing.username !== name) {
      throw linkError(`This ${link.provider} user is already linked to the Plekt user ${existing.username}.`, 409, "LINK_TAKEN", { linkedUser: existing.username });
    }
    if (existing) {
      if (link.provider === "silo" && existing.remoteAccountId !== link.remoteAccountId) {
        throw linkError("This Silo profile is linked to another Silo account.", 409, "SILO_ACCOUNT_MISMATCH");
      }
      result = { added: false, link: existing };
      return;
    }
    const id = crypto.randomUUID();
    adminDb.prepare(`INSERT INTO user_server_links (id,plekt_user,provider,server_id,remote_user_id,remote_username,remote_account_id,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, name, link.provider, link.serverId, link.remoteUserId, link.remoteUsername, link.remoteAccountId || null, Date.now());
    result = { added: true, link: rowToLink(adminDb.prepare("SELECT * FROM user_server_links WHERE id=?").get(id)) };
  }).immediate();
  return result;
}

// Whether a user's Plex setup is valid across one or more administrator Plex
// servers. Each Plex link is valid when its serverId belongs to an active
// administrator Plex server AND the user has a saved Plex connection matching
// that account and serverId. Accepts `adminServerIds` (array) or legacy
// `adminServerId` (string or array) and `connections` (array) or `connection`.
// Returns { state, reason?, linked, linkedServerIds, pendingServerIds, links }.
export function plexSetupState({ links = [], connection = null, connections = null, adminServerId = "", adminServerIds = null } = {}) {
  const rawAdminIds = Array.isArray(adminServerIds)
    ? adminServerIds
    : (Array.isArray(adminServerId) ? adminServerId : [adminServerId]);
  const adminIds = [...new Set(rawAdminIds.map(clean).filter(Boolean))];
  const userConnections = Array.isArray(connections)
    ? connections.filter(Boolean)
    : (Array.isArray(connection) ? connection.filter(Boolean) : (connection ? [connection] : []));
  const plexLinks = (Array.isArray(links) ? links : []).filter((entry) => entry?.provider === "plex");

  const linkStatuses = plexLinks.map((link) => {
    if (!adminIds.length) {
      return { serverId: link.serverId, remoteUserId: link.remoteUserId, remoteUsername: link.remoteUsername || "", state: "needs_relink", reason: "ADMIN_PLEX_NOT_CONNECTED" };
    }
    if (!adminIds.includes(link.serverId)) {
      return { serverId: link.serverId, remoteUserId: link.remoteUserId, remoteUsername: link.remoteUsername || "", state: "needs_relink", reason: "SERVER_CHANGED" };
    }
    const matchedConn = userConnections.find((conn) => (
      clean(conn.remoteUserId) === link.remoteUserId && clean(conn.serverId) === link.serverId
    ));
    if (!matchedConn) {
      return { serverId: link.serverId, remoteUserId: link.remoteUserId, remoteUsername: link.remoteUsername || "", state: "needs_relink", reason: "CONNECTION_MISMATCH" };
    }
    return {
      serverId: link.serverId,
      connectionId: clean(matchedConn.id || matchedConn.connectionId),
      remoteUserId: link.remoteUserId,
      remoteUsername: link.remoteUsername || "",
      state: "linked",
    };
  });

  const linkedServerIds = adminIds.filter((sid) => linkStatuses.some((entry) => entry.serverId === sid && entry.state === "linked"));
  const pendingServerIds = adminIds.filter((sid) => !linkedServerIds.includes(sid));
  const broken = linkStatuses.find((entry) => entry.state !== "linked") || null;

  let state = "not_linked";
  let reason = "";
  if (plexLinks.length) {
    if (broken) {
      state = "needs_relink";
      reason = broken.reason;
    } else {
      state = "linked";
    }
  }

  return {
    state,
    ...(reason ? { reason } : {}),
    linked: linkedServerIds.length > 0,
    linkedServerIds,
    pendingServerIds,
    links: linkStatuses,
  };
}

// Removes one link of a Plekt user. Watch history is never touched here.
export function removeLink(username, { provider, serverId, remoteUserId } = {}) {
  return adminDb.prepare("DELETE FROM user_server_links WHERE plekt_user=? AND provider=? AND server_id=? AND remote_user_id=?")
    .run(normalizeUserName(username), clean(provider).toLowerCase(), clean(serverId), clean(remoteUserId)).changes > 0;
}

function rowToCreatedKey(row) {
  return row?.created_key_id ? { id: row.created_key_id, label: row.created_key_label || "", accountId: row.remote_account_id || "", serverId: row.server_id } : null;
}

// Silo keys Plekt created for a user's links: { id, label, accountId, serverId }, never the key itself.
export function listCreatedSiloKeys(username) {
  return adminDb.prepare("SELECT * FROM user_server_links WHERE plekt_user=? AND provider='silo' AND created_key_id IS NOT NULL")
    .all(normalizeUserName(username)).map(rowToCreatedKey);
}

export function getCreatedSiloKey(username, { serverId, remoteUserId } = {}) {
  return rowToCreatedKey(adminDb.prepare("SELECT * FROM user_server_links WHERE plekt_user=? AND provider='silo' AND server_id=? AND remote_user_id=?")
    .get(normalizeUserName(username), clean(serverId), clean(remoteUserId)));
}

// Records the key a link now uses (null for a pasted one). Returns the replaced key, if Plekt had created it.
export function setCreatedSiloKey(username, link, key = null) {
  const previous = getCreatedSiloKey(username, link);
  adminDb.prepare("UPDATE user_server_links SET created_key_id=?, created_key_label=? WHERE plekt_user=? AND provider='silo' AND server_id=? AND remote_user_id=?")
    .run(key?.id || null, key?.label || null, normalizeUserName(username), clean(link.serverId), clean(link.remoteUserId));
  return previous && previous.id !== key?.id ? previous : null;
}

// Keeps links with their user when the user is renamed.
export function renameLinkedUser(oldName, newName) {
  return adminDb.prepare("UPDATE user_server_links SET plekt_user=? WHERE plekt_user=?")
    .run(normalizeUserName(newName), normalizeUserName(oldName)).changes;
}

// Deletes every link of a Plekt user (used when the user is removed).
export function removeLinksForUser(username) {
  return adminDb.prepare("DELETE FROM user_server_links WHERE plekt_user=?").run(normalizeUserName(username)).changes;
}
