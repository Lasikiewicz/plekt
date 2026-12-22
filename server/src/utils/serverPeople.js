// Lists the people on the install administrator's connected Emby and Jellyfin
// servers and in the administrator's Tautulli, for "Add users from your
// server". Always reads the administrator's own configuration, whatever user
// context is active. Results never carry a URL, key or token; errors are
// replaced with fixed, plain messages so a raw upstream error cannot leak one.
import { randomBytes, scryptSync } from "node:crypto";
import { loadMediaConfig } from "./configStore.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { fetchWithTimeout } from "./outbound.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";
import { createTautulliClient } from "./tautulliClient.js";
import { runAsAdmin } from "./userContext.js";
import { listLinks } from "./userLinks.js";
import { fetchSiloPaged, fetchSiloServerIdentity } from "./siloClient.js";

const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin" };
let fetcher = fetchWithTimeout;
const siloDirectories = new Map();
const siloDirectoryFingerprintKey = randomBytes(32);
const SILO_DIRECTORY_TTL_MS = 60_000;

// Test hook: replace the outbound fetch used here.
export function __setServerPeopleFetcher(fn) {
  fetcher = fn || fetchWithTimeout;
  siloDirectories.clear();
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

function normalizeAdminEmbyLike(provider, entry = {}) {
  const apiKey = String(entry.apiKey || entry.credential || "").trim();
  const baseUrl = String(entry.baseUrl || "").trim();
  return {
    connectionId: String(entry.connectionId || entry.id || ""),
    provider,
    configured: Boolean(baseUrl && apiKey && !entry.disabled && entry.status !== "disabled"),
    baseUrl,
    apiKey,
    ownUserId: String(entry.userId || entry.remoteUserId || ""),
    serverId: String(entry.serverId || ""),
    serverName: String(entry.serverName || ""),
    serverOwned: typeof entry.serverOwned === "boolean" ? entry.serverOwned : null,
  };
}

function normalizeAdminPlex(entry = {}) {
  const token = String(entry.token || entry.serverCredential || entry.credential || "").trim();
  const baseUrl = String(entry.baseUrl || "").trim();
  return {
    connectionId: String(entry.connectionId || entry.id || ""),
    provider: "plex",
    configured: Boolean(baseUrl && token && !entry.disabled && entry.status !== "disabled"),
    serverId: String(entry.serverId || ""),
    serverName: String(entry.serverName || ""),
    baseUrl,
    ownUserId: String(entry.remoteUserId || ""),
    serverOwned: typeof entry.serverOwned === "boolean" ? entry.serverOwned : null,
  };
}

function emptyAdminEmbyLike(provider) {
  return { connectionId: "", provider, configured: false, baseUrl: "", apiKey: "", ownUserId: "", serverId: "", serverName: "", serverOwned: null };
}

function emptyAdminPlex() {
  return { connectionId: "", provider: "plex", configured: false, serverId: "", serverName: "", baseUrl: "", ownUserId: "", serverOwned: null };
}

// The administrator's provider settings, with secrets. Never return this.
export async function loadAdminServerConfig() {
  const config = await runAsAdmin(() => loadMediaConfig());
  const effective = listEffectiveServerConnections(config, { includeDisabled: false })
    .filter((conn) => conn.serverOwned !== false && !conn.linkedViaAdmin);

  const embyLikeList = (provider) => {
    const list = effective
      .filter((conn) => conn.provider === provider)
      .map((conn) => normalizeAdminEmbyLike(provider, conn))
      .filter((entry) => entry.configured);
    if (list.length) return list;
    const legacy = config?.[provider];
    if (legacy && legacy.serverOwned !== false && !legacy.linkedViaAdmin) {
      const fallback = normalizeAdminEmbyLike(provider, { ...legacy, connectionId: legacy.connectionId || `legacy:${provider}` });
      if (fallback.configured) return [fallback];
    }
    return [];
  };

  const plexList = (() => {
    const list = effective
      .filter((conn) => conn.provider === "plex")
      .map((conn) => normalizeAdminPlex(conn))
      .filter((entry) => entry.configured || entry.serverId);
    if (list.length) return list;
    const legacy = config?.plex;
    if (legacy && legacy.serverOwned !== false && !legacy.linkedViaAdmin && (legacy.serverId || legacy.baseUrl)) {
      return [normalizeAdminPlex({ ...legacy, connectionId: legacy.connectionId || "legacy:plex" })];
    }
    return [];
  })();

  const embyServers = embyLikeList("emby");
  const jellyfinServers = embyLikeList("jellyfin");
  const siloServers = effective.filter((entry) => entry.provider === "silo" && entry.configured && entry.serverId)
    .map((entry) => ({
      configured: true,
      connectionId: entry.connectionId,
      baseUrl: entry.baseUrl,
      serverId: entry.serverId,
      serverName: entry.serverName,
      ownUserId: entry.profileId,
      apiKey: entry.apiKey,
      monitoringApiKey: entry.monitoringApiKey,
    }));
  const tautulli = config?.tautulli || {};
  return {
    emby: embyServers[0] || emptyAdminEmbyLike("emby"),
    jellyfin: jellyfinServers[0] || emptyAdminEmbyLike("jellyfin"),
    plex: plexList[0] || emptyAdminPlex(),
    servers: {
      emby: embyServers,
      jellyfin: jellyfinServers,
      plex: plexList,
      silo: siloServers,
    },
    tautulli: { configured: Boolean(tautulli.baseUrl && tautulli.apiKey && !tautulli.disabled), baseUrl: tautulli.baseUrl || "", apiKey: tautulli.apiKey || "" },
    publicBaseUrl: config?.publicBaseUrl || "",
  };
}

async function listSiloPeople(section, ownProfiles, linksByKey) {
  const { connectionId, serverId, serverName, baseUrl, monitoringApiKey } = section;
  const column = { configured: true, connectionId, serverId, serverName, people: [] };
  if (!monitoringApiKey) {
    return { ...column, error: peopleError("NEEDS_SILO_MONITORING_KEY", "Add a Silo monitoring key to list household profiles.") };
  }
  const opts = { fetchImpl: fetcher, lane: "interactive" };
  const signature = scryptSync(`${baseUrl}\0${monitoringApiKey}`, siloDirectoryFingerprintKey, 32).toString("hex");
  const applyLocalLinks = (people) => people.map((person) => ({
    ...person,
    connectionId,
    serverName,
    ownConnection: ownProfiles.has(person.remoteUserId),
    linkedUser: linksByKey.get(`silo\0${serverId}\0${person.remoteUserId}`)?.username || "",
  }));
  const cached = siloDirectories.get(serverId);
  if (cached?.signature === signature && cached.expiresAt > Date.now()) {
    return { ...column, people: applyLocalLinks(cached.people) };
  }
  try {
    const identity = await fetchSiloServerIdentity(baseUrl, monitoringApiKey, opts);
    if (identity.serverId !== serverId) {
      return { ...column, error: peopleError("SERVER_ID_CHANGED", "Reconnect this Silo server before listing profiles.") };
    }
    const accounts = await fetchSiloPaged(baseUrl, monitoringApiKey, { ...opts, path: "/api/v2/admin/users", query: { limit: 200 } });
    for (const account of accounts.items) {
      const remoteAccountId = String(account?.id || "");
      if (!remoteAccountId) continue;
      const { items } = await fetchSiloPaged(baseUrl, monitoringApiKey, { ...opts, path: `/api/v2/admin/users/${encodeURIComponent(remoteAccountId)}/profiles` });
      for (const profile of items) {
        const remoteUserId = String(profile?.id || "");
        if (!remoteUserId) continue;
        column.people.push({
          provider: "silo", serverId, remoteUserId, remoteAccountId,
          remoteUsername: String(profile.name || remoteUserId),
          accountName: String(account.username || remoteAccountId),
          disabled: account.disabled === true || account.is_disabled === true || account.enabled === false,
        });
      }
    }
    siloDirectories.set(serverId, { signature, people: column.people, expiresAt: Date.now() + SILO_DIRECTORY_TTL_MS });
    return { ...column, people: applyLocalLinks(column.people) };
  } catch (error) {
    if (error?.status === 429) {
      return { ...column, people: [], error: peopleError("SILO_RATE_LIMITED", "Silo is limiting directory requests. Wait a minute and try again.") };
    }
    const forbidden = error?.status === 401 || error?.status === 403;
    return { ...column, people: [], error: forbidden
      ? peopleError("NEEDS_SILO_MONITORING_KEY", "Reconnect Silo with a key that has monitoring access.")
      : peopleError("UNREACHABLE", "Plekt could not list the profiles on your Silo server.") };
  }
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
  const connectionId = String(section?.connectionId || "");
  if (!section?.configured) return { configured: false, connectionId, serverId: "", serverName: "", people: [] };
  try {
    const { serverId, serverName } = await resolveEmbyLikeServerId(provider, section);
    if (!serverId) return { configured: true, connectionId, serverId: "", serverName, people: [], error: peopleError("SERVER_ID_UNKNOWN", `Plekt could not read your ${label} server's ID.`) };
    const { status, body } = await getJson(`${baseUrlOf(section)}/Users`, embyLikeHeaders(provider, section));
    if (status === 401 || status === 403) {
      return { configured: true, connectionId, serverId, serverName, people: [], error: peopleError("NEEDS_SERVER_ADMIN", `Your saved ${label} sign-in needs server administrator rights to list users.`) };
    }
    if (status < 200 || status >= 300 || !body) {
      return { configured: true, connectionId, serverId, serverName, people: [], error: peopleError("UNREACHABLE", `Plekt could not list the users on your ${label} server.`) };
    }
    const rows = Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : [];
    const people = rows.filter((row) => row?.Id).map((row) => {
      const remoteUserId = String(row.Id);
      const link = linksByKey.get(`${provider}\0${serverId}\0${remoteUserId}`);
      return {
        provider,
        connectionId,
        serverId,
        serverName,
        remoteUserId,
        remoteUsername: String(row.Name || remoteUserId),
        disabled: Boolean(row.Policy?.IsDisabled),
        serverAdministrator: Boolean(row.Policy?.IsAdministrator),
        // The account Plekt itself signs in with belongs to the administrator.
        ownConnection: remoteUserId === section.ownUserId,
        linkedUser: link?.username || "",
      };
    });
    return { configured: true, connectionId, serverId, serverName, people };
  } catch {
    return { configured: true, connectionId, serverId: String(section.serverId || ""), serverName: String(section.serverName || ""), people: [], error: peopleError("UNREACHABLE", `Plekt could not reach your ${label} server.`) };
  }
}

// Tautulli users are Plex people; their Tautulli user ID is their plex.tv
// account ID. Plex links themselves are made through Link Plex.
export async function listTautulliPeople(tautulli, plexOrList, linksByKey = new Map()) {
  const plexList = Array.isArray(plexOrList) ? plexOrList.filter(Boolean) : (plexOrList ? [plexOrList] : []);
  const primaryPlex = plexList[0] || {};
  const connectionId = String(primaryPlex.connectionId || "");
  const serverName = String(primaryPlex.serverName || "");
  if (!tautulli.configured) return { configured: false, connectionId, serverId: "", serverName: "", people: [] };
  try {
    const client = createTautulliClient({ baseUrl: tautulli.baseUrl, apiKey: tautulli.apiKey, fetcher });
    let serverId = String(primaryPlex.serverId || "");
    if (!serverId) {
      const info = await client.getServerInfo().catch(() => ({}));
      serverId = String(info?.pms_identifier || "");
    }
    const adminPlexServerIds = [...new Set([serverId, ...plexList.map((entry) => String(entry.serverId || ""))].filter(Boolean))];
    const ownUserIds = new Set(plexList.map((entry) => String(entry.ownUserId || "")).filter(Boolean));
    const users = await client.getUsers();
    // Account types are optional detail: when get_users fails every type stays unknown.
    const types = await client.getUserAccountTypes().catch(() => new Map());
    const people = users.filter((user) => user.id !== "0").map((user) => {
      const link = adminPlexServerIds.map((sid) => linksByKey.get(`plex\0${sid}\0${user.id}`)).find(Boolean) || null;
      // The administrator's own plex.tv account (the server owner) can't be added.
      return {
        provider: "plex",
        connectionId,
        serverId,
        serverName,
        remoteUserId: user.id,
        remoteUsername: user.name,
        accountType: types.get(user.id) || "unknown",
        ownConnection: ownUserIds.has(user.id),
        linkedUser: link?.username || "",
      };
    });
    return { configured: true, connectionId, serverId, serverName, people };
  } catch {
    return { configured: true, connectionId, serverId: "", serverName: "", people: [], error: peopleError("UNREACHABLE", "Plekt could not list the users in your Tautulli.") };
  }
}

function aggregateEmbyLikePlatform(results = []) {
  if (!results.length) {
    return { configured: false, connectionId: "", serverId: "", serverName: "", people: [], servers: [] };
  }
  const primary = results[0];
  if (results.length === 1) {
    return { ...primary, servers: results };
  }
  const people = results.flatMap((entry) => entry.people || []);
  const firstError = results.find((entry) => entry.error)?.error || null;
  return {
    configured: results.some((entry) => entry.configured),
    connectionId: primary.connectionId || "",
    serverId: primary.serverId || "",
    serverName: primary.serverName || "",
    people,
    ...(firstError && !people.length ? { error: firstError } : {}),
    servers: results,
  };
}

export async function loadServerPeople() {
  const admin = await loadAdminServerConfig();
  const linksByKey = new Map(listLinks().map((link) => [`${link.provider}\0${link.serverId}\0${link.remoteUserId}`, link]));
  const embyConfigs = admin.servers?.emby?.length ? admin.servers.emby : (admin.emby?.configured ? [admin.emby] : []);
  const jellyfinConfigs = admin.servers?.jellyfin?.length ? admin.servers.jellyfin : (admin.jellyfin?.configured ? [admin.jellyfin] : []);
  const plexConfigs = admin.servers?.plex?.length ? admin.servers.plex : (admin.plex?.serverId ? [admin.plex] : []);
  const siloConfigs = admin.servers.silo || [];
  const siloByServer = new Map();
  for (const section of siloConfigs) {
    if (!siloByServer.get(section.serverId)?.monitoringApiKey) siloByServer.set(section.serverId, section);
  }

  const [embyResults, jellyfinResults, tautulli, siloResults] = await Promise.all([
    Promise.all(embyConfigs.map((section) => listEmbyLikePeople("emby", section, linksByKey))),
    Promise.all(jellyfinConfigs.map((section) => listEmbyLikePeople("jellyfin", section, linksByKey))),
    listTautulliPeople(admin.tautulli, plexConfigs, linksByKey),
    Promise.all([...siloByServer.values()].map((section) => listSiloPeople(section,
      new Set(siloConfigs.filter((entry) => entry.serverId === section.serverId).map((entry) => entry.ownUserId)), linksByKey))),
  ]);
  const emby = aggregateEmbyLikePlatform(embyResults);
  const jellyfin = aggregateEmbyLikePlatform(jellyfinResults);
  const servers = [
    ...embyResults.map((entry) => ({ provider: "emby", ...entry })),
    ...jellyfinResults.map((entry) => ({ provider: "jellyfin", ...entry })),
    ...siloResults.map((entry) => ({ provider: "silo", ...entry })),
  ];
  return { emby, jellyfin, tautulli, silo: aggregateEmbyLikePlatform(siloResults), servers };
}
