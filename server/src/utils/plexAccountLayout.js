// One Plex account per Plekt user (multi-server decisions 10 to 14). Pure
// helpers over media_connections rows (listMediaConnections() shape), so the
// public config, the Plex share routes, and sign-in all agree on which Plex
// connection is the main one and which are its shares.
//
// Main Plex connection: among the active, verified Plex account connections,
// an owned server comes first (unknown ownership counts as owned, matching
// PRIMARY_ORDER_SQL in mediaConnectionRepo.js), then the earliest created,
// then the lowest id. Every other active connection of the same Plex account
// is a share of it. A connection of a different Plex account (data from
// before one-account-per-user was enforced) is left alone and keeps its own
// card.

const PLEX_ACCOUNT_AUTH_KINDS = new Set(["plex_jwt", "plex_managed_jwt", "plex_legacy"]);

export function isVerifiedPlexAccountId(value) {
  const id = String(value ?? "").trim();
  return Boolean(id) && !id.startsWith("unverified:");
}

export function isPlexAccountAuthKind(authKind) {
  return PLEX_ACCOUNT_AUTH_KINDS.has(String(authKind || ""));
}

function ownedRank(conn) {
  return conn?.serverOwned === false ? 0 : 1;
}

export function comparePlexMainOrder(a, b) {
  const owned = ownedRank(b) - ownedRank(a);
  if (owned !== 0) return owned;
  const created = (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0);
  if (created !== 0) return created;
  return String(a?.id || "").localeCompare(String(b?.id || ""));
}

function activeAccountPlexConnections(connections = []) {
  return (Array.isArray(connections) ? connections : [])
    .filter((conn) => conn?.provider === "plex" && conn.id && isVerifiedPlexAccountId(conn.remoteUserId))
    .filter((conn) => !conn.status || ["connected", "reauth_required"].includes(conn.status))
    .sort(comparePlexMainOrder);
}

// Returns { main, accountId, shares, otherAccounts }.
export function plexAccountLayout(connections = []) {
  const plex = activeAccountPlexConnections(connections);
  const main = plex[0] || null;
  if (!main) return { main: null, accountId: "", shares: [], otherAccounts: [] };
  const accountId = String(main.remoteUserId);
  return {
    main,
    accountId,
    shares: plex.filter((conn) => conn !== main && String(conn.remoteUserId) === accountId),
    otherAccounts: plex.filter((conn) => String(conn.remoteUserId) !== accountId),
  };
}

// Plex role per connection id for the public config: "main" or "share".
export function plexRolesByConnectionId(connections = []) {
  const { main, shares } = plexAccountLayout(connections);
  const roles = new Map();
  if (!main) return roles;
  roles.set(main.id, { plexRole: "main", plexMainConnectionId: main.id });
  for (const share of shares) roles.set(share.id, { plexRole: "share", plexMainConnectionId: main.id });
  return roles;
}

// A Plex sign-in for an account other than the one this Plekt user already
// has connected. Returns null when the sign-in is allowed (no Plex account yet,
// or the same account re-authenticating, including when older data already
// holds two accounts and this is one of them).
export function plexAccountConflict(connections = [], accountId = "") {
  const incoming = String(accountId ?? "").trim();
  const plex = activeAccountPlexConnections(connections);
  if (!plex.length || !incoming) return null;
  if (plex.some((conn) => String(conn.remoteUserId) === incoming)) return null;
  const { main } = plexAccountLayout(plex);
  return { connectedAccountId: String(main?.remoteUserId || ""), connectedUsername: String(main?.remoteUsername || "") };
}

export function plexAccountConflictMessage(conflict) {
  const name = conflict?.connectedUsername ? ` "${conflict.connectedUsername}"` : "";
  return `Plekt supports one Plex account per Plekt user, and this user is already connected to the Plex account${name}. Sign in with that account, or disconnect all Plex servers first to switch accounts.`;
}

function resourceId(server) {
  return String(server?.clientIdentifier || server?.machineIdentifier || "").trim();
}

// Lists the other Plex servers this account can reach, one group per server,
// for the main server's Monitored libraries. Owned servers come first, then
// shares by owner and server name.
export function groupPlexShareServers(resources = [], { mainServerId = "", connections = [] } = {}) {
  const mainId = String(mainServerId || "").trim();
  const connectedByServerId = new Map();
  for (const conn of Array.isArray(connections) ? connections : []) {
    if (conn?.provider !== "plex" || !conn.serverId) continue;
    if (conn.status && !["connected", "reauth_required"].includes(conn.status)) continue;
    if (!connectedByServerId.has(conn.serverId)) connectedByServerId.set(conn.serverId, conn);
  }
  const seen = new Set();
  const groups = [];
  for (const server of Array.isArray(resources) ? resources : []) {
    const machineIdentifier = resourceId(server);
    if (!machineIdentifier || machineIdentifier === mainId || seen.has(machineIdentifier)) continue;
    seen.add(machineIdentifier);
    const name = String(server.name || "Plex Media Server");
    const owned = server.owned === true;
    const ownerName = owned ? "" : String(server.sourceTitle || server.ownerName || "").trim();
    const connection = connectedByServerId.get(machineIdentifier) || null;
    groups.push({
      machineIdentifier,
      name,
      owned,
      ownerName,
      heading: owned ? `Your server ${name}` : `Shared by ${ownerName || name}`,
      connectionId: connection?.id || "",
      connected: Boolean(connection),
    });
  }
  return groups.sort((a, b) => {
    if (a.owned !== b.owned) return a.owned ? -1 : 1;
    const owner = a.ownerName.toLowerCase().localeCompare(b.ownerName.toLowerCase());
    if (owner !== 0) return owner;
    const name = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return name !== 0 ? name : a.machineIdentifier.localeCompare(b.machineIdentifier);
  });
}
