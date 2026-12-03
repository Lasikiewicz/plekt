// Run-time Emby/Jellyfin config for a Plekt user linked to a person on the
// install administrator's server ("Add users from your server").
//
// When the current non-admin user has no personal connection for Emby or
// Jellyfin but has a link for it, their resolved config uses the
// administrator's connection (base URL, key or access token, server ID) with
// the linked remote user ID, and the administrator's library choices. It is
// built on every loadMediaConfig() call and never saved into the user's data,
// so a change to the administrator's URL or key is followed automatically.
//
// A user linked through Link Plex who has not chosen Plex libraries of their
// own gets the administrator's Plex library choices the same way, so plays
// routed from the administrator's webhook are not skipped by library monitoring.
// For every provider the inherited choice lasts only until the user saves one
// of their own for that server. An inherited choice is marked in
// `libraryMonitoringInherited[provider]` with the user's own stored revision,
// which is what a save is checked against.
//
// The section carries `linkedViaAdmin: true`. Browser-facing config
// (publicMediaConfig) is built from the stored config, never from this one, so
// the administrator's key or token is never returned to the linked user.
import { normalizeLibraryMonitoringProvider } from "./librarySelection.js";
import { getMediaConnection, listMediaConnections } from "./mediaConnectionRepo.js";
import { sameServerUrl } from "./outbound.js";
import { getActiveUserName, isNonAdminTenantContext, runAsAdmin } from "./userContext.js";
import { listLinksForUser } from "./userLinks.js";

export const LINKED_ADMIN_PROVIDERS = Object.freeze(["emby", "jellyfin"]);

function credentialOf(section = {}) {
  return String(section.apiKey || section.api_key || section.token || section.serverCredential || section.credential || "").trim();
}

function personalServerIdentities(provider, section = {}) {
  const identities = listMediaConnections({ provider }).map((conn) => ({
    configured: true,
    connectionId: String(conn.id || ""),
    serverId: String(conn.serverId || ""),
    baseUrl: String(conn.baseUrl || ""),
  }));
  const manualBaseUrl = String(section?.baseUrl || "").trim();
  const manualCred = credentialOf(section);
  if (manualBaseUrl && manualCred && !section?.disabled && !section?.linkedViaAdmin) {
    const manualServerId = String(section.serverId || "");
    const alreadyCovered = identities.some((entry) => (
      (manualServerId && entry.serverId === manualServerId) || sameServerUrl(entry.baseUrl, manualBaseUrl)
    ));
    if (!alreadyCovered) {
      identities.push({
        configured: true,
        connectionId: `legacy:${provider}`,
        serverId: manualServerId,
        baseUrl: manualBaseUrl,
      });
    }
  }
  return identities;
}

// True when the current user has their own connection for `provider` (or for a
// specific `serverId` when provided). When `serverId` is omitted, preserves
// legacy provider-level semantics; when `serverId` is given, only a personal
// connection to that specific server counts, so personal/friend servers on
// other servers coexist side-by-side with admin-linked servers (Decision #5).
export function hasPersonalConnection(provider, section = {}, { serverId = "" } = {}) {
  const targetServerId = String(serverId || "").trim();
  if (targetServerId) {
    return personalServerIdentities(provider, section).some((entry) => (
      entry.serverId && entry.serverId === targetServerId
    ));
  }
  if (getMediaConnection(provider)) return true;
  return Boolean(String(section?.baseUrl || "").trim() && credentialOf(section) && !section?.linkedViaAdmin);
}

// All links for the active non-admin user (optionally filtered by provider).
export function currentUserLinks(provider = null) {
  if (!isNonAdminTenantContext()) return [];
  const norm = provider ? String(provider).trim().toLowerCase() : "";
  return listLinksForUser(getActiveUserName()).filter((link) => !norm || link.provider === norm);
}

// The current user's link for a provider (and optional serverId), or null
// (always null for the administrator and when no user context is active).
export function currentUserLink(provider, { serverId = "" } = {}) {
  if (!LINKED_ADMIN_PROVIDERS.includes(provider) || !isNonAdminTenantContext()) return null;
  const targetServerId = String(serverId || "").trim();
  const links = listLinksForUser(getActiveUserName()).filter((link) => link.provider === provider);
  if (targetServerId) return links.find((link) => link.serverId === targetServerId) || null;
  return links[0] || null;
}

function findAdminSourceForLink(admin = {}, link = {}) {
  const provider = link.provider;
  const targetServerId = String(link.serverId || "").trim();
  const adminConns = admin?.connections && typeof admin.connections === "object" ? Object.values(admin.connections) : [];
  const matchingConn = adminConns.find((entry) => (
    entry
    && entry.provider === provider
    && !entry.disabled
    && entry.status !== "disabled"
    && entry.serverOwned !== false
    && (!targetServerId || String(entry.serverId || "") === targetServerId)
    && String(entry.baseUrl || "").trim()
    && credentialOf(entry)
  ));
  if (matchingConn) return matchingConn;

  const fallback = admin?.[provider] || {};
  if (fallback.disabled || fallback.serverOwned === false || !String(fallback.baseUrl || "").trim() || !credentialOf(fallback)) return null;
  if (fallback.serverId && targetServerId && String(fallback.serverId) !== targetServerId) return null;
  return fallback;
}

function findAdminLibraryChoice(admin = {}, provider = "", serverId = "") {
  const targetServerId = String(serverId || "").trim();
  const adminConns = admin?.connections && typeof admin.connections === "object" ? Object.values(admin.connections) : [];
  const matchingConn = adminConns.find((entry) => (
    entry
    && entry.provider === provider
    && (!targetServerId || String(entry.serverId || "") === targetServerId)
    && entry.libraryMonitoring
  ));
  if (matchingConn?.libraryMonitoring) return matchingConn.libraryMonitoring;
  const legacy = admin?.libraryMonitoring?.[provider];
  if (!legacy) return null;
  if (targetServerId && legacy.serverId && String(legacy.serverId) !== targetServerId) return null;
  return legacy;
}

// Resolves ALL admin-linked connections (Emby/Jellyfin) for the current
// non-admin tenant under deterministic IDs `linked:${provider}:${serverId}`,
// even if the user also has a personal connection of the same provider.
export async function resolveAdminLinkedConnections(config = {}, loadAdminConfig = null) {
  if (!isNonAdminTenantContext()) return [];
  const links = listLinksForUser(getActiveUserName()).filter((link) => LINKED_ADMIN_PROVIDERS.includes(link.provider));
  if (!links.length) return [];
  const loader = typeof loadAdminConfig === "function"
    ? loadAdminConfig
    : (await import("./configStore.js")).loadMediaConfig;
  const admin = await runAsAdmin(() => loader());
  const resolved = [];
  for (const link of links) {
    const source = findAdminSourceForLink(admin, link);
    if (!source) continue;
    const serverId = String(source.serverId || link.serverId || "").trim();
    if (!serverId) continue;
    const connectionId = `linked:${link.provider}:${serverId}`;
    const cred = credentialOf(source);
    const adminLib = source.libraryMonitoring || admin?.libraryMonitoring?.[link.provider] || null;
    resolved.push({
      id: connectionId,
      connectionId,
      provider: link.provider,
      baseUrl: source.baseUrl,
      apiKey: cred,
      credential: cred,
      userId: link.remoteUserId,
      remoteUserId: link.remoteUserId,
      remoteUsername: link.remoteUsername || "",
      serverId,
      serverName: source.serverName || "",
      serverOwned: typeof source.serverOwned === "boolean" ? source.serverOwned : null,
      authKind: source.authKind || "",
      authMode: "account",
      status: "connected",
      disabled: false,
      linkedViaAdmin: true,
      linkedRemoteUsername: link.remoteUsername || "",
      ...(adminLib ? { adminLibraryMonitoring: structuredClone(adminLib) } : {}),
    });
  }
  return resolved;
}

// Rewrites `merged.emby` / `merged.jellyfin` (and their library choices) in
// place for a linked user. `loadAdminConfig` is configStore's loadMediaConfig,
// passed in to avoid a circular import. Returns the providers it filled in.
export async function applyAdminLinkedProviders(merged, loadAdminConfig) {
  if (!isNonAdminTenantContext()) return [];
  const pending = [];
  for (const provider of LINKED_ADMIN_PROVIDERS) {
    if (hasPersonalConnection(provider, merged[provider])) continue;
    const links = currentUserLinks(provider);
    if (links.length) pending.push({ provider, links });
  }
  const plexLinks = linkedPlexLinks();
  if (!pending.length && !plexLinks.length) return [];
  const admin = await runAsAdmin(() => loadAdminConfig());
  const applied = [];
  for (const { link, connection } of plexLinks) {
    const adminSource = findAdminSourceForLink(admin, link);
    if (!adminSource && String(admin?.plex?.serverId || "") !== link.serverId) continue;
    const adminLib = findAdminLibraryChoice(admin, "plex", link.serverId);
    if (connection?.id && merged.connections?.[connection.id] && adminLib && !hasOwnLibraryChoice(merged.connections[connection.id].libraryMonitoring, link.serverId)) {
      merged.connections[connection.id] = {
        ...merged.connections[connection.id],
        adminLibraryMonitoring: structuredClone(adminLib),
      };
    }
    if (!merged.plex?.serverId || String(merged.plex.serverId) === link.serverId) {
      inheritAdminLibraries(merged, admin, "plex", link.serverId, adminLib);
    }
  }
  for (const { provider, links } of pending) {
    let matchedLink = null;
    let source = null;
    for (const candidate of links) {
      const found = findAdminSourceForLink(admin, candidate);
      if (found) {
        matchedLink = candidate;
        source = found;
        break;
      }
    }
    if (!source || !matchedLink) continue;
    const own = merged[provider] || {};
    const serverId = source.serverId || matchedLink.serverId;
    merged[provider] = {
      ...own,
      baseUrl: source.baseUrl,
      apiKey: credentialOf(source),
      userId: matchedLink.remoteUserId,
      serverId,
      serverName: source.serverName || "",
      authKind: source.authKind || "",
      authMode: "account",
      disabled: Boolean(own.disabled),
      linkedViaAdmin: true,
      linkedRemoteUsername: matchedLink.remoteUsername,
    };
    inheritAdminLibraries(merged, admin, provider, serverId, findAdminLibraryChoice(admin, provider, serverId));
    applied.push(provider);
  }
  return applied;
}

// The same inherited library choices for the browser-facing config, which is
// built from the stored config (no connections resolved), so the Dashboard
// banner and the Monitored libraries card agree with what is enforced.
// Returns a copy; the stored config passed in is never changed.
export async function withInheritedLibraryMonitoring(storedConfig, loadAdminConfig) {
  if (!isNonAdminTenantContext() || !storedConfig) return storedConfig;
  const plexLinks = linkedPlexLinks();
  const allLinks = listLinksForUser(getActiveUserName());
  const embyJellyLinks = allLinks.filter((entry) => LINKED_ADMIN_PROVIDERS.includes(entry.provider));
  const legacyProviders = LINKED_ADMIN_PROVIDERS
    .filter((provider) => !hasPersonalConnection(provider, storedConfig[provider]))
    .map((provider) => ({ provider, links: embyJellyLinks.filter((entry) => entry.provider === provider) }))
    .filter((entry) => entry.links.length > 0);
  if (!plexLinks.length && !embyJellyLinks.length) return storedConfig;
  const admin = await runAsAdmin(() => loadAdminConfig());
  const next = { ...storedConfig };
  const nextConnections = { ...(storedConfig.connections || {}) };
  let touchedConnections = false;

  for (const { link, connection } of plexLinks) {
    const adminSource = findAdminSourceForLink(admin, link);
    if (!adminSource && String(admin?.plex?.serverId || "") !== link.serverId) continue;
    const adminLib = findAdminLibraryChoice(admin, "plex", link.serverId);
    if (connection?.id && adminLib) {
      const ownEntry = nextConnections[connection.id] || {};
      if (!hasOwnLibraryChoice(ownEntry.libraryMonitoring, link.serverId)) {
        nextConnections[connection.id] = {
          ...ownEntry,
          connectionId: connection.id,
          provider: "plex",
          serverId: link.serverId,
          serverName: ownEntry.serverName || connection.serverName || adminSource?.serverName || "",
          adminLibraryMonitoring: structuredClone(adminLib),
        };
        touchedConnections = true;
      }
    }
    if (!storedConfig?.plex?.serverId || String(storedConfig.plex.serverId) === link.serverId) {
      inheritAdminLibraries(next, admin, "plex", link.serverId, adminLib);
    }
  }
  for (const { provider, links } of legacyProviders) {
    const matched = links.map((link) => ({ link, source: findAdminSourceForLink(admin, link) })).find((entry) => entry.source);
    if (!matched) continue;
    const serverId = String(matched.source.serverId || matched.link.serverId || "");
    inheritAdminLibraries(next, admin, provider, serverId, findAdminLibraryChoice(admin, provider, serverId));
  }
  if (embyJellyLinks.length) {
    for (const link of embyJellyLinks) {
      const source = findAdminSourceForLink(admin, link);
      if (!source) continue;
      const serverId = String(source.serverId || link.serverId || "").trim();
      if (!serverId) continue;
      // Do not duplicate if user already holds a personal connection to this exact server.
      if (hasPersonalConnection(link.provider, storedConfig[link.provider], { serverId })) continue;
      const linkedId = `linked:${link.provider}:${serverId}`;
      const ownEntry = nextConnections[linkedId] || {};
      const ownLib = ownEntry.libraryMonitoring;
      const adminLib = findAdminLibraryChoice(admin, link.provider, serverId);
      nextConnections[linkedId] = {
        ...ownEntry,
        connectionId: linkedId,
        provider: link.provider,
        serverId,
        serverName: source.serverName || ownEntry.serverName || "",
        serverOwned: typeof source.serverOwned === "boolean" ? source.serverOwned : (ownEntry.serverOwned ?? null),
        configured: true,
        status: "connected",
        linkedViaAdmin: true,
        linkedRemoteUsername: link.remoteUsername || "",
        ...(!hasOwnLibraryChoice(ownLib, serverId) && adminLib ? { adminLibraryMonitoring: structuredClone(adminLib) } : {}),
      };
      touchedConnections = true;
    }
  }
  if (touchedConnections) next.connections = nextConnections;
  return next;
}

// True when the user has saved library choices of their own for this server:
// any selected library, or a saved (possibly empty) choice for the same server.
// A choice for a different server is stale and does not count.
function hasOwnLibraryChoice(raw, serverId) {
  const own = normalizeLibraryMonitoringProvider(raw);
  if (own.serverId && serverId && own.serverId !== String(serverId)) return false;
  return own.selectedIds.length > 0 || Boolean(own.revision > 0 && own.serverId);
}

function inheritAdminLibraries(merged, admin, provider, serverId, explicitChoice = null) {
  const adminChoice = explicitChoice || admin?.libraryMonitoring?.[provider];
  if (!adminChoice) return;
  const own = merged.libraryMonitoring?.[provider];
  if (hasOwnLibraryChoice(own, serverId)) return;
  merged.libraryMonitoring = { ...(merged.libraryMonitoring || {}), [provider]: structuredClone(adminChoice) };
  merged.libraryMonitoringInherited = {
    ...(merged.libraryMonitoringInherited || {}),
    [provider]: { ownRevision: normalizeLibraryMonitoringProvider(own).revision },
  };
}

// All Plex links of the active non-admin user that match one of their own
// saved Plex connections (on any administrator Plex server).
function linkedPlexLinks() {
  if (!isNonAdminTenantContext()) return [];
  const plexLinks = listLinksForUser(getActiveUserName()).filter((entry) => entry.provider === "plex");
  if (!plexLinks.length) return [];
  const userConnections = listMediaConnections({ provider: "plex" });
  const matched = [];
  for (const link of plexLinks) {
    const connection = userConnections.find((conn) => (
      String(conn.remoteUserId ?? "") === link.remoteUserId && String(conn.serverId ?? "") === link.serverId
    ));
    if (connection) matched.push({ link, connection });
  }
  return matched;
}

function adminServerIdentities(admin = {}, provider = "") {
  const list = [];
  for (const conn of listMediaConnections({ provider })) {
    list.push({ configured: true, serverId: String(conn.serverId || ""), baseUrl: String(conn.baseUrl || "") });
  }
  const section = admin?.[provider] || {};
  if (String(section.baseUrl || "").trim() && credentialOf(section) && !section.disabled) {
    const sid = String(section.serverId || "");
    if (!list.some((entry) => (sid && entry.serverId === sid) || sameServerUrl(entry.baseUrl, section.baseUrl))) {
      list.push({ configured: true, serverId: sid, baseUrl: String(section.baseUrl || "") });
    }
  }
  return list;
}

// True when the current non-admin user has any personal Emby or Jellyfin
// connection to a server that isn't one of the administrator's servers. Their
// plays then arrive on their own webhook, so Settings still show Setup Guides
// and Webhook Secret. Only the boolean leaves the server: no URL, key or ID.
// `loadStoredConfig` is configStore's stored-config loader (no circular import).
export async function needsOwnWebhook(loadStoredConfig) {
  if (!isNonAdminTenantContext()) return false;
  const own = await loadStoredConfig();
  const ownByProvider = Object.fromEntries(
    LINKED_ADMIN_PROVIDERS.map((provider) => [provider, personalServerIdentities(provider, own?.[provider])]),
  );
  const providersWithPersonal = LINKED_ADMIN_PROVIDERS.filter((provider) => ownByProvider[provider].length > 0);
  if (!providersWithPersonal.length) return false;
  const adminByProvider = await runAsAdmin(async () => {
    const admin = await loadStoredConfig();
    return Object.fromEntries(providersWithPersonal.map((provider) => [provider, adminServerIdentities(admin, provider)]));
  });
  return providersWithPersonal.some((provider) => (
    ownByProvider[provider].some((ownServer) => (
      !(adminByProvider[provider] || []).some((adminServer) => sameServer(ownServer, adminServer))
    ))
  ));
}

// The current user's personal Emby/Jellyfin connection compared with the
// administrator's server(s) `adminServer` ({ serverId, baseUrl } or array):
// "none", "same_server" or "other_server". Linking from Settings > Users
// replaces only a same-server personal connection (routes/userSetup.js).
export function personalConnectionServer(provider, storedSection = {}, adminServer = {}) {
  const ownServers = personalServerIdentities(provider, storedSection);
  if (!ownServers.length) return "none";
  const adminList = (Array.isArray(adminServer) ? adminServer : [adminServer])
    .filter(Boolean)
    .map((entry) => ({
      configured: true,
      serverId: String(entry.serverId || ""),
      baseUrl: String(entry.baseUrl || ""),
    }));
  if (ownServers.some((own) => adminList.some((admin) => sameServer(own, admin)))) return "same_server";
  return "other_server";
}

function sameServer(own, admin) {
  if (!admin?.configured) return false;
  if (own.serverId && admin.serverId) return own.serverId === admin.serverId;
  return sameServerUrl(own.baseUrl, admin.baseUrl);
}

// Non-secret link state for the browser-facing config: no URL, key, token or
// remote user ID, only that the provider (or specific serverId) is linked via
// the administrator.
export function publicLinkedState(provider, storedSection = {}, { serverId = "" } = {}) {
  const link = currentUserLink(provider, { serverId });
  if (!link || hasPersonalConnection(provider, storedSection, { serverId })) return {};
  return { linkedViaAdmin: true, linkedRemoteUsername: link.remoteUsername, ...(serverId ? { serverId: link.serverId } : {}) };
}
