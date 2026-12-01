// Links between Plekt users and people on the install administrator's Emby,
// Jellyfin and Plex servers ("Add users from your server"). Rows live only in
// the administrator's database (adminDb), whatever user context is active, and
// hold no passwords, tokens or keys. One remote user (provider + server ID +
// remote user ID) belongs to at most one Plekt user.
import crypto from "node:crypto";
import { adminDb } from "../db.js";
import { normalizeUserName } from "./tenancy.js";

export const LINK_PROVIDERS = Object.freeze(["emby", "jellyfin", "plex"]);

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
    createdAt: row.created_at,
  };
}

// Validates and trims a link from a request. Throws a 400 error on bad input.
export function normalizeLink(input = {}) {
  const provider = clean(input.provider).toLowerCase();
  if (!LINK_PROVIDERS.includes(provider)) throw linkError("Choose Emby, Jellyfin or Plex for the link.", 400, "INVALID_PROVIDER");
  const serverId = clean(input.serverId);
  const remoteUserId = clean(input.remoteUserId);
  if (!serverId || serverId.length > 200) throw linkError("The link needs a server ID.", 400, "INVALID_SERVER_ID");
  if (!remoteUserId || remoteUserId.length > 200) throw linkError("The link needs a remote user ID.", 400, "INVALID_REMOTE_USER");
  return { provider, serverId, remoteUserId, remoteUsername: clean(input.remoteUsername).slice(0, 200) };
}

export function listLinks() {
  return adminDb.prepare("SELECT * FROM user_server_links ORDER BY plekt_user, provider, created_at").all().map(rowToLink);
}

export function listLinksForUser(username) {
  return adminDb.prepare("SELECT * FROM user_server_links WHERE plekt_user=? ORDER BY provider, created_at")
    .all(normalizeUserName(username)).map(rowToLink);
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
    if (existing) { result = { added: false, link: existing }; return; }
    const id = crypto.randomUUID();
    adminDb.prepare(`INSERT INTO user_server_links (id,plekt_user,provider,server_id,remote_user_id,remote_username,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, name, link.provider, link.serverId, link.remoteUserId, link.remoteUsername, Date.now());
    result = { added: true, link: rowToLink(adminDb.prepare("SELECT * FROM user_server_links WHERE id=?").get(id)) };
  }).immediate();
  return result;
}

// Whether a user's Plex setup is valid. It is only valid when a Plex link
// exists for the administrator's Plex server AND the user's own Plex connection
// (saved by Link Plex) is that same account on that same server. A Tautulli
// username or imported history is never a link. Returns
// { state: "linked"|"not_linked"|"needs_relink", reason? }:
//   not_linked    no Plex link at all (never linked, or unlinked)
//   needs_relink  a link exists but does not match the connection or the server
export function plexSetupState({ links = [], connection = null, adminServerId = "" } = {}) {
  const link = links.find((entry) => entry.provider === "plex");
  if (!link) return { state: "not_linked" };
  if (!adminServerId) return { state: "needs_relink", reason: "ADMIN_PLEX_NOT_CONNECTED" };
  if (link.serverId !== adminServerId) return { state: "needs_relink", reason: "SERVER_CHANGED" };
  if (!connection || clean(connection.remoteUserId) !== link.remoteUserId || clean(connection.serverId) !== link.serverId) {
    return { state: "needs_relink", reason: "CONNECTION_MISMATCH" };
  }
  return { state: "linked" };
}

// Removes one link of a Plekt user. Watch history is never touched here.
export function removeLink(username, { provider, serverId, remoteUserId } = {}) {
  return adminDb.prepare("DELETE FROM user_server_links WHERE plekt_user=? AND provider=? AND server_id=? AND remote_user_id=?")
    .run(normalizeUserName(username), clean(provider).toLowerCase(), clean(serverId), clean(remoteUserId)).changes > 0;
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
