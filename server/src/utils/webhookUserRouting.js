// Webhook user checks and routing of linked people's plays ("Add users from
// your server", plan step 2 item 6).
//
// The install administrator's Emby/Jellyfin plugin and Plex server send every
// user's plays to the administrator's webhook. Plays by anyone other than the
// administrator's configured user are dropped, unless that remote user
// (provider + the administrator's server ID + remote user ID) is linked to a
// Plekt user. A linked play is then handed to handleWebhook again inside that
// user's context, exactly as if it had arrived at their own webhook, so their
// echo suppression, deduplication, library choices and Trakt/Simkl dispatch
// apply unchanged. The administrator processes nothing for a routed play, and
// the plugin gets the linked user's normal webhook response.
//
// An Emby/Jellyfin account that another Plekt user has as their own connection
// is never routed to a linked user: one account belongs to one Plekt user.
//
// Identity is by ID only: Emby/Jellyfin `UserId`, Plex `Account.id`. A Plex
// username is used only to keep the owner's own plays with the administrator.
import { getMediaConnection, listMediaConnections } from "./mediaConnectionRepo.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { sameServerUrl } from "./outbound.js";
import { otherPlektUserOwningServerAccount } from "./serverAccountClaims.js";
import { resolveActiveTenant } from "./tenancy.js";
import { isNonAdminTenantContext, runWithUserContext } from "./userContext.js";
import { findLinkByRemote } from "./userLinks.js";
import { resolveWebhookConnection } from "./webhookConnectionScope.js";

// Set on the request (a symbol, so no client can send it) for a routed play.
// handleWebhook skips its token check for it: the administrator's token was
// already checked before routing.
export const ROUTED_WEBHOOK = Symbol("plekt.routedWebhook");

const ROUTED_PROVIDERS = ["emby", "jellyfin", "plex"];
const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin", plex: "Plex" };
// The server owner's local account on a Plex server, whatever their plex.tv ID.
const PLEX_OWNER_LOCAL_ID = "1";

function normalizedIdentity(value = "") {
  const text = String(value || "").trim().toLowerCase();
  // Jellyfin's webhook sends user GUIDs with dashes, but the stored id has none.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text) ? text.replace(/-/g, "") : text;
}

function looksLikeServerUserId(value = "") {
  const text = normalizedIdentity(value);
  return /^[0-9a-f-]{16,}$/i.test(text) || /^[a-z0-9_-]{20,}$/i.test(text);
}

export function shouldIgnoreWebhookUser(mediaUser = "", configuredUser = "", { strictName = false } = {}) {
  const incoming = normalizedIdentity(mediaUser);
  const configured = normalizedIdentity(configuredUser);
  if (!configured || !incoming) return false;
  if (incoming === configured) return false;
  if (strictName) return true;
  return looksLikeServerUserId(incoming);
}

// The per-source user check in handleWebhook. Returns the provider label when
// the play is someone else's and must be dropped, or "" to continue. A routed
// play was already matched to this user by ID, so it is not checked again by
// name (a renamed Plex account still routes).
export function webhookUserMismatch(media = {}, config = {}, req = null, resolvedConnection = null) {
  const routed = req?.[ROUTED_WEBHOOK];
  if (routed && routed.provider === media.source && routed.remoteUserId === remoteUserIdOf(media)) return "";
  const resolved = resolvedConnection || resolveWebhookConnection(media, config, req);
  const conn = resolved?.connection || resolved?.providerConfig || config?.[media.source] || {};
  if (media.source === "plex") {
    const expectedUsername = conn.remoteUsername || conn.username || (!resolved?.connection ? config?.plex?.username : "");
    return shouldIgnoreWebhookUser(media.user, expectedUsername, { strictName: true }) ? "Plex" : "";
  }
  if (media.source === "emby" || media.source === "jellyfin") {
    const expectedUserId = conn.userId || conn.remoteUserId || (!resolved?.connection ? config?.[media.source]?.userId : "");
    return shouldIgnoreWebhookUser(media.user, expectedUserId) ? PROVIDER_LABELS[media.source] : "";
  }
  return "";
}

function remoteUserIdOf(media = {}) {
  if (media.source === "plex") return String(media.accountId ?? "").trim();
  return String(media.user ?? "").trim();
}

// True when the play belongs to the administrator (their configured user), so
// it keeps today's behavior and is never routed.
function isAdministratorsPlay(media, config, req = null, resolvedConnection = null) {
  const resolved = resolvedConnection || resolveWebhookConnection(media, config, req);
  const matched = resolved?.connection && !resolved?.disabled && !resolved?.mismatch ? resolved.connection : null;
  const section = config?.[media.source] || {};
  if (media.source === "plex") {
    const accountId = remoteUserIdOf(media);
    if (!accountId || accountId === PLEX_OWNER_LOCAL_ID) return true;
    if (matched?.remoteUserId && String(matched.remoteUserId) === accountId) return true;
    const incomingServer = String(media.serverId || "").trim().toLowerCase();
    const plexDbMatch = listMediaConnections({ provider: "plex" }).some((c) => (
      (!incomingServer || !c.serverId || c.serverId.toLowerCase() === incomingServer)
      && String(c.remoteUserId ?? "") === accountId
    ));
    if (plexDbMatch || String(getMediaConnection("plex")?.remoteUserId ?? "") === accountId) return true;
    const configuredUsername = String(matched?.remoteUsername || matched?.username || (!matched ? section.username : "") || "").trim();
    if (configuredUsername) return !shouldIgnoreWebhookUser(media.user, configuredUsername, { strictName: true });
    if (matched?.remoteUserId || getMediaConnection("plex")?.remoteUserId) return false;
    return !shouldIgnoreWebhookUser(media.user, section.username, { strictName: true });
  }
  const enabledConns = listEffectiveServerConnections(config, { provider: media.source, includeDisabled: false });
  const targetConn = matched || enabledConns.find((c) => c.isPrimary) || enabledConns[0] || null;
  const configuredUserId = String(targetConn?.userId || targetConn?.remoteUserId || (!targetConn ? section.userId : "") || "").trim();
  if (configuredUserId) return !shouldIgnoreWebhookUser(media.user, configuredUserId);
  const configuredUsername = String(targetConn?.remoteUsername || targetConn?.username || (!targetConn ? section.username : "") || "").trim();
  if (configuredUsername) return !shouldIgnoreWebhookUser(media.user, configuredUsername, { strictName: true });
  return true;
}

function adminServerId(media, config) {
  const effective = listEffectiveServerConnections(config, { provider: media.source, includeDisabled: false });
  const dbConns = listMediaConnections({ provider: media.source });
  const legacyServerId = !config?.[media.source]?.disabled ? String(config?.[media.source]?.serverId || "").trim() : "";
  const knownServerIds = [...new Set([
    ...effective.map((c) => String(c.serverId || "").trim()),
    ...dbConns.map((c) => String(c.serverId || "").trim()),
    legacyServerId,
  ].filter(Boolean))];
  const incoming = String(media.serverId || "").trim();
  if (incoming) {
    const matched = knownServerIds.find((id) => id.toLowerCase() === incoming.toLowerCase());
    if (matched) return matched;
    return knownServerIds.length > 0 ? "" : incoming;
  }
  const primary = effective.find((c) => c.isPrimary && String(c.serverId || "").trim())
    || effective.find((c) => String(c.serverId || "").trim())
    || dbConns.find((c) => String(c.serverId || "").trim());
  return String(primary?.serverId || legacyServerId || "").trim();
}

function findLink(media, serverId) {
  const raw = remoteUserIdOf(media);
  const link = findLinkByRemote(media.source, serverId, raw);
  if (link || media.source === "plex") return link;
  const compact = normalizedIdentity(raw);
  return compact !== raw ? findLinkByRemote(media.source, serverId, compact) : null;
}

// Runs inside the linked user's context. Decides whether their own data may
// take the routed play.
//
// Emby/Jellyfin: only while their config is the link itself (no personal
// connection; the administrator's server ID still matches). With a personal
// connection their own webhook (or plugin "Additional user" row) is the one
// route, so a routed copy would be a second route and is ignored.
//
// Plex: Link Plex always saves a personal Plex connection for the person, on
// the administrator's server, with their own plex.tv account. That connection
// is the expected state, not a competing route: Plex sends a server's webhooks
// to the server owner's webhook URLs (the administrator's), and the person's
// own Plekt URL only gets Plex webhooks if they set one up in their own Plex
// account. So the play is routed when the personal connection is exactly the
// linked account on the administrator's server. A connection for another
// account or another server means the person has their own Plex setup, and
// with no connection there is nothing to process the play against; both are
// dropped as today.
async function linkedUserAccepts(media, link, loadConfig, adminBaseUrl = "") {
  const tenantConfig = (await loadConfig()) || {};
  const effective = listEffectiveServerConnections(tenantConfig, { provider: media.source, includeDisabled: false });
  const dbConns = listMediaConnections({ provider: media.source })
    .filter((conn) => !tenantConfig?.connections?.[conn.id]?.disabled);

  if (media.source === "plex") {
    const matchesLink = (conn) => Boolean(
      conn
      && String(conn.remoteUserId ?? "") === link.remoteUserId
      && String(conn.serverId ?? "") === link.serverId,
    );
    return effective.some(matchesLink) || dbConns.some(matchesLink);
  }

  const wantedUser = normalizedIdentity(link.remoteUserId);
  const hasSameServerPersonalConn = effective.some((conn) => {
    if (conn.linkedViaAdmin) return false;
    const connUser = normalizedIdentity(conn.userId || conn.remoteUserId);
    if (!connUser || connUser !== wantedUser) return false;
    const connServerId = String(conn.serverId || "").trim();
    if (connServerId) return connServerId === link.serverId;
    return Boolean(adminBaseUrl && conn.baseUrl && sameServerUrl(conn.baseUrl, adminBaseUrl));
  });
  if (hasSameServerPersonalConn) return false;

  const matchesLinkedConn = effective.some((conn) => (
    Boolean(conn.linkedViaAdmin)
    && !conn.disabled
    && conn.status !== "disabled"
    && normalizedIdentity(conn.userId || conn.remoteUserId) === wantedUser
    && (!String(conn.serverId || "").trim() || String(conn.serverId).trim() === link.serverId)
  ));
  if (matchesLinkedConn) return true;

  const section = tenantConfig?.[media.source] || {};
  return Boolean(section.linkedViaAdmin && !section.disabled
    && normalizedIdentity(section.userId) === wantedUser
    && (!String(section.serverId || "").trim() || String(section.serverId).trim() === link.serverId));
}

// The hook in handleWebhook, right after the administrator's config loads.
// Returns true when the play was routed and the response already sent;
// false to carry on in the current context (which then drops it if it is not
// the administrator's play).
export async function routeLinkedWebhook(req, res, media, config, handleWebhook, loadConfig) {
  if (!req || req[ROUTED_WEBHOOK] || isNonAdminTenantContext()) return false;
  if (!media?.isValid || !ROUTED_PROVIDERS.includes(media.source) || !config) return false;
  const resolved = resolveWebhookConnection(media, config, req);
  if (resolved.mismatch || resolved.disabled) return false;
  const enabledConns = listEffectiveServerConnections(config, { provider: media.source, includeDisabled: false });
  if (!resolved.connection && !enabledConns.length && config[media.source]?.disabled) return false;
  if (isAdministratorsPlay(media, config, req, resolved)) return false;
  const serverId = adminServerId(media, config);
  if (!serverId) return false;
  const link = findLink(media, serverId);
  if (!link) return false;
  const adminBaseUrl = resolved?.providerConfig?.baseUrl || config[media.source]?.baseUrl;
  // The account is another Plekt user's own connection (a link made before
  // that check existed). That user gets the play on their own route, and a
  // routed copy would turn their Plekt writes into plays for the linked user.
  const owner = otherPlektUserOwningServerAccount(media.source, { serverId, remoteUserId: link.remoteUserId, baseUrl: adminBaseUrl }, { exceptUser: link.username });
  if (owner) {
    console.warn("Webhook not routed: the account is another Plekt user's own connection", { source: media.source, title: media.title, linkedUser: link.username, owner });
    return false;
  }
  const tenant = resolveActiveTenant(link.username);
  if (!tenant) return false;
  return runWithUserContext(tenant, async () => {
    if (!(await linkedUserAccepts(media, link, loadConfig, adminBaseUrl))) return false;
    req[ROUTED_WEBHOOK] = { provider: media.source, remoteUserId: remoteUserIdOf(media), username: tenant.name, serverId };
    console.log("Webhook routed to linked user", { source: media.source, title: media.title, phase: media.phase, user: tenant.name });
    await handleWebhook(req, res);
    return true;
  });
}
