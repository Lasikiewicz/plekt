// Which Plekt user personally owns an Emby/Jellyfin account on a server.
//
// One account on a media server must belong to one Plekt user. If a person's
// account is a personal connection of one Plekt user and also linked to a
// different Plekt user through "Add users from your server", every play and
// every Plekt write on that account reaches both: the owner through their own
// route, and the linked user through the administrator's webhook and their
// linked library-history polls. A Plekt write by the owner then comes back to
// the linked user as a "new" play, which their echo suppression cannot
// recognise because they never made the write.
//
// Used to refuse such a link and to stop routing the administrator's copy of a
// play to a linked user when another Plekt user owns the account.
import { adminDb } from "../db.js";
import { DATA_DIR } from "../paths.js";
import { sameServerUrl } from "./outbound.js";
import { listNonAdminUsers, resolveAdminUserName } from "./tenancy.js";
import { getTenantDatabaseForUser } from "./tenantDatabase.js";

const CLAIM_PROVIDERS = ["emby", "jellyfin", "silo"];
const ACTIVE_CONNECTIONS_SQL = "SELECT server_id AS serverId, remote_user_id AS remoteUserId FROM media_connections WHERE provider=? AND status IN ('connected','reauth_required','legacy')";
const MEDIA_CONFIG_SQL = "SELECT data FROM settings WHERE id='mediaConfig'";

// Emby/Jellyfin user IDs are GUIDs, sent with or without dashes.
function compactId(value = "") {
  return String(value || "").trim().toLowerCase().replace(/-/g, "");
}

function ownsAccount(database, provider, { serverId, remoteUserId, baseUrl }) {
  if (provider === "silo") {
    return database.prepare(ACTIVE_CONNECTIONS_SQL).all(provider)
      .some((row) => row.serverId === serverId && row.remoteUserId === remoteUserId);
  }
  const wanted = compactId(remoteUserId);
  const server = String(serverId || "").trim();
  const connected = database.prepare(ACTIVE_CONNECTIONS_SQL).all(provider)
    .some((row) => compactId(row.remoteUserId) === wanted && (!server || String(row.serverId || "") === server));
  if (connected) return true;
  // A manual connection (URL, key and user ID in settings) has no server ID,
  // so it counts only when it points at the same server URL.
  if (!baseUrl) return false;
  let section = null;
  try {
    section = JSON.parse(database.prepare(MEDIA_CONFIG_SQL).get()?.data || "{}")?.[provider] || null;
  } catch {
    return false;
  }
  const hasKey = Boolean(String(section?.apiKey || section?.api_key || section?.token || "").trim());
  return Boolean(section && !section.disabled && hasKey && compactId(section.userId) === wanted && sameServerUrl(section.baseUrl, baseUrl));
}

// Returns the name of a Plekt user other than `exceptUser` with their own
// connection to this Emby/Jellyfin account, or "" when there is none.
// `baseUrl` (the administrator's server URL) lets manual connections match.
export function otherPlektUserOwningServerAccount(provider, account = {}, { exceptUser = "", rootDataDir = DATA_DIR } = {}) {
  if (!CLAIM_PROVIDERS.includes(provider) || !compactId(account.remoteUserId)) return "";
  const adminName = resolveAdminUserName(rootDataDir);
  const users = [{ name: adminName, database: () => adminDb }]
    .concat(listNonAdminUsers(rootDataDir).map((user) => ({ name: user.name, database: () => getTenantDatabaseForUser(user.name, rootDataDir) })));
  for (const user of users) {
    if (!user.name || user.name === exceptUser) continue;
    try {
      if (ownsAccount(user.database(), provider, account)) return user.name;
    } catch {
      // A user whose database cannot be read holds no claim we can check.
    }
  }
  return "";
}
