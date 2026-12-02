// Lists the people on the install administrator's connected Emby and Jellyfin
// servers and in the administrator's Tautulli, for "Add users from your
// server". Always reads the administrator's own configuration, whatever user
// context is active. Results never carry a URL, key or token; errors are
// replaced with fixed, plain messages so a raw upstream error cannot leak one.
import { loadMediaConfig } from "./configStore.js";
import { fetchWithTimeout } from "./outbound.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";
import { createTautulliClient } from "./tautulliClient.js";
import { runAsAdmin } from "./userContext.js";
import { listLinks } from "./userLinks.js";

const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin" };
let fetcher = fetchWithTimeout;

// Test hook: replace the outbound fetch used here.
export function __setServerPeopleFetcher(fn) {
  fetcher = fn || fetchWithTimeout;
}

function peopleError(code, message) {
  return { code, message };
}

function embyLikeHeaders(provider, section) {
  return provider === "jellyfin"
    ? jellyfinAuthHeaders({ apiKey: section.apiKey, userId: section.ownUserId })
    : { Accept: "application/json", "X-Emby-Token": section.apiKey };
}

function baseUrlOf(section) {
  return String(section.baseUrl || "").replace(/\/+$/, "");
}

// The administrator's provider settings, with secrets. Never return this.
export async function loadAdminServerConfig() {
  const config = await runAsAdmin(() => loadMediaConfig());
  const embyLike = (provider) => {
    const section = config?.[provider] || {};
    return {
      configured: Boolean(section.baseUrl && section.apiKey && !section.disabled),
      baseUrl: section.baseUrl || "",
      apiKey: section.apiKey || "",
      ownUserId: String(section.userId || ""),
      serverId: String(section.serverId || ""),
      serverName: String(section.serverName || ""),
    };
  };
  const tautulli = config?.tautulli || {};
  return {
    emby: embyLike("emby"),
    jellyfin: embyLike("jellyfin"),
    plex: { serverId: String(config?.plex?.serverId || ""), serverName: String(config?.plex?.serverName || ""), baseUrl: String(config?.plex?.baseUrl || ""), ownUserId: String(config?.plex?.remoteUserId || "") },
    tautulli: { configured: Boolean(tautulli.baseUrl && tautulli.apiKey && !tautulli.disabled), baseUrl: tautulli.baseUrl || "", apiKey: tautulli.apiKey || "" },
    publicBaseUrl: config?.publicBaseUrl || "",
  };
}

async function getJson(url, headers) {
  const response = await fetcher(url, { headers, lane: "interactive" });
  if (!response.ok) return { status: response.status, body: null };
  return { status: response.status, body: await response.json().catch(() => null) };
}

// The server ID of the administrator's Emby or Jellyfin server: the saved
// connection's, or the server's own public system info when none is saved.
export async function resolveEmbyLikeServerId(provider, section) {
  if (section.serverId) return { serverId: section.serverId, serverName: section.serverName };
  const { body } = await getJson(`${baseUrlOf(section)}/System/Info/Public`, { Accept: "application/json" });
  return { serverId: String(body?.Id || ""), serverName: String(body?.ServerName || section.serverName || "") };
}

export async function listEmbyLikePeople(provider, section, linksByKey = new Map()) {
  const label = PROVIDER_LABELS[provider];
  if (!section.configured) return { configured: false, serverId: "", serverName: "", people: [] };
  try {
    const { serverId, serverName } = await resolveEmbyLikeServerId(provider, section);
    if (!serverId) return { configured: true, serverId: "", serverName, people: [], error: peopleError("SERVER_ID_UNKNOWN", `Plekt could not read your ${label} server's ID.`) };
    const { status, body } = await getJson(`${baseUrlOf(section)}/Users`, embyLikeHeaders(provider, section));
    if (status === 401 || status === 403) {
      return { configured: true, serverId, serverName, people: [], error: peopleError("NEEDS_SERVER_ADMIN", `Your saved ${label} sign-in needs server administrator rights to list users.`) };
    }
    if (status < 200 || status >= 300 || !body) {
      return { configured: true, serverId, serverName, people: [], error: peopleError("UNREACHABLE", `Plekt could not list the users on your ${label} server.`) };
    }
    const rows = Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : [];
    const people = rows.filter((row) => row?.Id).map((row) => {
      const remoteUserId = String(row.Id);
      const link = linksByKey.get(`${provider}\0${serverId}\0${remoteUserId}`);
      return {
        provider,
        serverId,
        remoteUserId,
        remoteUsername: String(row.Name || remoteUserId),
        disabled: Boolean(row.Policy?.IsDisabled),
        serverAdministrator: Boolean(row.Policy?.IsAdministrator),
        // The account Plekt itself signs in with belongs to the administrator.
        ownConnection: remoteUserId === section.ownUserId,
        linkedUser: link?.username || "",
      };
    });
    return { configured: true, serverId, serverName, people };
  } catch {
    return { configured: true, serverId: "", serverName: "", people: [], error: peopleError("UNREACHABLE", `Plekt could not reach your ${label} server.`) };
  }
}

// Tautulli users are Plex people; their Tautulli user ID is their plex.tv
// account ID. Plex links themselves are made through Link Plex.
export async function listTautulliPeople(tautulli, plex, linksByKey = new Map()) {
  if (!tautulli.configured) return { configured: false, serverId: "", people: [] };
  try {
    const client = createTautulliClient({ baseUrl: tautulli.baseUrl, apiKey: tautulli.apiKey, fetcher });
    let serverId = plex.serverId;
    if (!serverId) {
      const info = await client.getServerInfo().catch(() => ({}));
      serverId = String(info?.pms_identifier || "");
    }
    const users = await client.getUsers();
    // Account types are optional detail: when get_users fails every type stays unknown.
    const types = await client.getUserAccountTypes().catch(() => new Map());
    const people = users.filter((user) => user.id !== "0").map((user) => {
      const link = serverId ? linksByKey.get(`plex\0${serverId}\0${user.id}`) : null;
      // The administrator's own plex.tv account (the server owner) can't be added.
      return { provider: "plex", serverId, remoteUserId: user.id, remoteUsername: user.name, accountType: types.get(user.id) || "unknown", ownConnection: Boolean(plex.ownUserId) && user.id === plex.ownUserId, linkedUser: link?.username || "" };
    });
    return { configured: true, serverId, people };
  } catch {
    return { configured: true, serverId: "", people: [], error: peopleError("UNREACHABLE", "Plekt could not list the users in your Tautulli.") };
  }
}

export async function loadServerPeople() {
  const admin = await loadAdminServerConfig();
  const linksByKey = new Map(listLinks().map((link) => [`${link.provider}\0${link.serverId}\0${link.remoteUserId}`, link]));
  const [emby, jellyfin, tautulli] = await Promise.all([
    listEmbyLikePeople("emby", admin.emby, linksByKey),
    listEmbyLikePeople("jellyfin", admin.jellyfin, linksByKey),
    listTautulliPeople(admin.tautulli, admin.plex, linksByKey),
  ]);
  return { emby, jellyfin, tautulli };
}
