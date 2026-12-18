// Server labels for the rewatch dialogs ("Plex · Living room"). Pure, with no
// imports, so the rules are unit-tested without the dialog's DOM. Silo uses its
// profile name when the connection has no server name, the same fallback as
// server-disambiguation.js, so Silo never shows as a bare platform name.
const PROVIDERS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };

const text = (value) => String(value ?? "").trim();

// The name shown after the platform, or "" when there is none.
export function connectionDisplayName(conn = {}) {
  const serverName = text(conn.serverName);
  const platform = (PROVIDERS[conn.provider] || "").toLowerCase();
  // A server name that only repeats the platform ("Silo" on a Silo connection) is no name.
  if (serverName && serverName.toLowerCase() !== platform) return serverName;
  return conn.provider === "silo" ? text(conn.profileName) : "";
}

function baseLabel(conn = {}) {
  const type = PROVIDERS[conn.provider] || conn.provider || "Server";
  const name = connectionDisplayName(conn);
  // A name that only repeats the platform is not shown twice ("Plex", not "Plex · Plex").
  return name && name.toLowerCase() !== type.toLowerCase() ? `${type} · ${name}` : type;
}

// connectionId -> label. Two connections that would show the same label get the
// account or connection suffix, so the list never shows two identical names.
export function serverLabels(connections = []) {
  const counts = new Map();
  for (const conn of connections) counts.set(baseLabel(conn), (counts.get(baseLabel(conn)) || 0) + 1);
  return new Map(connections.map((conn) => {
    const label = baseLabel(conn);
    const suffix = text(conn.accountId) || text(conn.connectionId).slice(-6);
    return [conn.connectionId, counts.get(label) > 1 && suffix ? `${label} (${suffix})` : label];
  }));
}

// The label for one connection, given the list it is shown beside.
export function serverLabel(conn, connections = []) {
  const list = connections.some((entry) => entry.connectionId === conn.connectionId) ? connections : [...connections, conn];
  return serverLabels(list).get(conn.connectionId);
}
