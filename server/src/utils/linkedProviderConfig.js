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
import { getMediaConnection } from "./mediaConnectionRepo.js";
import { sameServerUrl } from "./outbound.js";
import { getActiveUserName, isNonAdminTenantContext, runAsAdmin } from "./userContext.js";
import { listLinksForUser } from "./userLinks.js";

export const LINKED_ADMIN_PROVIDERS = Object.freeze(["emby", "jellyfin"]);

function credentialOf(section = {}) {
  return String(section.apiKey || section.api_key || section.token || "").trim();
}

// True when the current user has their own Emby/Jellyfin connection (a saved
// sign-in, or a manual URL and key in their settings). A personal connection
// wins over a link at run time; the install administrator can replace a
// same-server one from Settings > Users (Link or Use link), which disconnects it.
export function hasPersonalConnection(provider, section = {}) {
  if (getMediaConnection(provider)) return true;
  return Boolean(String(section.baseUrl || "").trim() && credentialOf(section));
}

// The current user's link for a provider, or null (always null for the
// administrator and when no user context is active).
export function currentUserLink(provider) {
  if (!LINKED_ADMIN_PROVIDERS.includes(provider) || !isNonAdminTenantContext()) return null;
  return listLinksForUser(getActiveUserName()).find((link) => link.provider === provider) || null;
}

// Rewrites `merged.emby` / `merged.jellyfin` (and their library choices) in
// place for a linked user. `loadAdminConfig` is configStore's loadMediaConfig,
// passed in to avoid a circular import. Returns the providers it filled in.
export async function applyAdminLinkedProviders(merged, loadAdminConfig) {
  if (!isNonAdminTenantContext()) return [];
  const pending = [];
  for (const provider of LINKED_ADMIN_PROVIDERS) {
    if (hasPersonalConnection(provider, merged[provider])) continue;
    const link = currentUserLink(provider);
    if (link) pending.push({ provider, link });
  }
  const plexLink = linkedPlexLink();
  if (!pending.length && !plexLink) return [];
  const admin = await runAsAdmin(() => loadAdminConfig());
  const applied = [];
  if (plexLink && String(admin?.plex?.serverId || "") === plexLink.serverId) {
    inheritAdminLibraries(merged, admin, "plex", plexLink.serverId);
  }
  for (const { provider, link } of pending) {
    const source = admin?.[provider] || {};
    if (source.disabled || !String(source.baseUrl || "").trim() || !credentialOf(source)) continue;
    // A link made for a previous server does not apply to a different one:
    // its remote user ID belongs to the old server.
    if (source.serverId && String(source.serverId) !== link.serverId) continue;
    const own = merged[provider] || {};
    merged[provider] = {
      ...own,
      baseUrl: source.baseUrl,
      apiKey: credentialOf(source),
      userId: link.remoteUserId,
      serverId: source.serverId || link.serverId,
      serverName: source.serverName || "",
      authKind: source.authKind || "",
      authMode: "account",
      disabled: Boolean(own.disabled),
      linkedViaAdmin: true,
      linkedRemoteUsername: link.remoteUsername,
    };
    inheritAdminLibraries(merged, admin, provider, merged[provider].serverId);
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
  const plexLink = linkedPlexLink();
  const links = LINKED_ADMIN_PROVIDERS
    .filter((provider) => !hasPersonalConnection(provider, storedConfig[provider]))
    .map((provider) => ({ provider, link: currentUserLink(provider) }))
    .filter((entry) => entry.link);
  if (!plexLink && !links.length) return storedConfig;
  const admin = await runAsAdmin(() => loadAdminConfig());
  const next = { ...storedConfig };
  if (plexLink && String(admin?.plex?.serverId || "") === plexLink.serverId) {
    inheritAdminLibraries(next, admin, "plex", plexLink.serverId);
  }
  for (const { provider, link } of links) {
    const serverId = String(admin?.[provider]?.serverId || "");
    if (serverId && serverId !== link.serverId) continue;
    inheritAdminLibraries(next, admin, provider, serverId || link.serverId);
  }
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

function inheritAdminLibraries(merged, admin, provider, serverId) {
  const adminChoice = admin?.libraryMonitoring?.[provider];
  if (!adminChoice) return;
  const own = merged.libraryMonitoring?.[provider];
  if (hasOwnLibraryChoice(own, serverId)) return;
  merged.libraryMonitoring = { ...(merged.libraryMonitoring || {}), [provider]: structuredClone(adminChoice) };
  merged.libraryMonitoringInherited = {
    ...(merged.libraryMonitoringInherited || {}),
    [provider]: { ownRevision: normalizeLibraryMonitoringProvider(own).revision },
  };
}

// The user's Plex link when their Plex connection is the one Link Plex made
// (the linked account on the administrator's server). Their Plex library
// choices then follow the administrator's at run time, like Emby/Jellyfin
// links, until they choose their own. Never saved into the user's data.
function linkedPlexLink() {
  if (!isNonAdminTenantContext()) return null;
  const link = listLinksForUser(getActiveUserName()).find((entry) => entry.provider === "plex");
  const connection = link ? getMediaConnection("plex") : null;
  if (!connection || String(connection.remoteUserId ?? "") !== link.remoteUserId || String(connection.serverId ?? "") !== link.serverId) return null;
  return link;
}

// True when the current non-admin user has a personal Emby or Jellyfin
// connection to a server that isn't the administrator's. Their plays then
// arrive on their own webhook, so the minimal Settings still show Setup Guides
// and Webhook Secret. Only the boolean leaves the server: no URL, key or ID.
// `loadStoredConfig` is configStore's stored-config loader (no circular import).
export async function needsOwnWebhook(loadStoredConfig) {
  if (!isNonAdminTenantContext()) return false;
  const own = await loadStoredConfig();
  const personal = LINKED_ADMIN_PROVIDERS.filter((provider) => hasPersonalConnection(provider, own?.[provider]));
  if (!personal.length) return false;
  const ownServers = Object.fromEntries(personal.map((provider) => [provider, serverIdentity(provider, own?.[provider])]));
  const adminServers = await runAsAdmin(async () => {
    const admin = await loadStoredConfig();
    return Object.fromEntries(personal.map((provider) => [provider, serverIdentity(provider, admin?.[provider])]));
  });
  return personal.some((provider) => !sameServer(ownServers[provider], adminServers[provider]));
}

// The current user's personal Emby/Jellyfin connection compared with the
// administrator's server `adminServer` ({ serverId, baseUrl }): "none",
// "same_server" or "other_server". Linking from Settings > Users replaces a
// same-server personal connection (routes/userSetup.js).
export function personalConnectionServer(provider, storedSection = {}, adminServer = {}) {
  if (!hasPersonalConnection(provider, storedSection)) return "none";
  const admin = { configured: true, serverId: String(adminServer.serverId || ""), baseUrl: String(adminServer.baseUrl || "") };
  return sameServer(serverIdentity(provider, storedSection), admin) ? "same_server" : "other_server";
}

function serverIdentity(provider, section = {}) {
  const connection = getMediaConnection(provider);
  return {
    configured: Boolean(connection || (String(section.baseUrl || "").trim() && credentialOf(section))),
    serverId: String(section.serverId || connection?.serverId || ""),
    baseUrl: String(section.baseUrl || connection?.baseUrl || ""),
  };
}

function sameServer(own, admin) {
  if (!admin?.configured) return false;
  if (own.serverId && admin.serverId) return own.serverId === admin.serverId;
  return sameServerUrl(own.baseUrl, admin.baseUrl);
}

// Non-secret link state for the browser-facing config: no URL, key, token or
// remote user ID, only that the provider is linked via the administrator.
export function publicLinkedState(provider, storedSection = {}) {
  const link = currentUserLink(provider);
  if (!link || hasPersonalConnection(provider, storedSection)) return {};
  return { linkedViaAdmin: true, linkedRemoteUsername: link.remoteUsername };
}
