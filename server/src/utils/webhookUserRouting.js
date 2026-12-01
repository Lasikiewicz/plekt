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
import { getMediaConnection } from "./mediaConnectionRepo.js";
import { otherPlektUserOwningServerAccount } from "./serverAccountClaims.js";
import { resolveActiveTenant } from "./tenancy.js";
import { isNonAdminTenantContext, runWithUserContext } from "./userContext.js";
import { findLinkByRemote } from "./userLinks.js";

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
export function webhookUserMismatch(media = {}, config = {}, req = null) {
  const routed = req?.[ROUTED_WEBHOOK];
  if (routed && routed.provider === media.source && routed.remoteUserId === remoteUserIdOf(media)) return "";
  if (media.source === "plex") return shouldIgnoreWebhookUser(media.user, config.plex?.username, { strictName: true }) ? "Plex" : "";
  if (media.source === "emby" || media.source === "jellyfin") {
    return shouldIgnoreWebhookUser(media.user, config[media.source]?.userId) ? PROVIDER_LABELS[media.source] : "";
  }
  return "";
}

function remoteUserIdOf(media = {}) {
  if (media.source === "plex") return String(media.accountId ?? "").trim();
  return String(media.user ?? "").trim();
}

// True when the play belongs to the administrator (their configured user), so
// it keeps today's behavior and is never routed.
function isAdministratorsPlay(media, config) {
  const section = config?.[media.source] || {};
  if (media.source === "plex") {
    const accountId = remoteUserIdOf(media);
    if (!accountId || accountId === PLEX_OWNER_LOCAL_ID) return true;
    if (String(getMediaConnection("plex")?.remoteUserId ?? "") === accountId) return true;
    return !shouldIgnoreWebhookUser(media.user, section.username, { strictName: true });
  }
  return !shouldIgnoreWebhookUser(media.user, section.userId);
}

function adminServerId(media, config) {
  const configured = String(config?.[media.source]?.serverId || "").trim();
  const incoming = String(media.serverId || "").trim();
  // A play from a different server than the administrator's connected one is
  // never routed: link IDs belong to that one server.
  if (configured && incoming && configured !== incoming) return "";
  return configured || incoming;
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
async function linkedUserAccepts(media, link, loadConfig) {
  if (media.source === "plex") {
    const connection = getMediaConnection("plex");
    return Boolean(connection
      && String(connection.remoteUserId ?? "") === link.remoteUserId
      && String(connection.serverId ?? "") === link.serverId);
  }
  const section = (await loadConfig())?.[media.source] || {};
  return Boolean(section.linkedViaAdmin && !section.disabled
    && normalizedIdentity(section.userId) === normalizedIdentity(link.remoteUserId));
}

// The hook in handleWebhook, right after the administrator's config loads.
// Returns true when the play was routed and the response already sent;
// false to carry on in the current context (which then drops it if it is not
// the administrator's play).
export async function routeLinkedWebhook(req, res, media, config, handleWebhook, loadConfig) {
  if (!req || req[ROUTED_WEBHOOK] || isNonAdminTenantContext()) return false;
  if (!media?.isValid || !ROUTED_PROVIDERS.includes(media.source) || !config || config[media.source]?.disabled) return false;
  if (isAdministratorsPlay(media, config)) return false;
  const serverId = adminServerId(media, config);
  if (!serverId) return false;
  const link = findLink(media, serverId);
  if (!link) return false;
  // The account is another Plekt user's own connection (a link made before
  // that check existed). That user gets the play on their own route, and a
  // routed copy would turn their Plekt writes into plays for the linked user.
  const owner = otherPlektUserOwningServerAccount(media.source, { serverId, remoteUserId: link.remoteUserId, baseUrl: config[media.source]?.baseUrl }, { exceptUser: link.username });
  if (owner) {
    console.warn("Webhook not routed: the account is another Plekt user's own connection", { source: media.source, title: media.title, linkedUser: link.username, owner });
    return false;
  }
  const tenant = resolveActiveTenant(link.username);
  if (!tenant) return false;
  return runWithUserContext(tenant, async () => {
    if (!(await linkedUserAccepts(media, link, loadConfig))) return false;
    req[ROUTED_WEBHOOK] = { provider: media.source, remoteUserId: remoteUserIdOf(media), username: tenant.name };
    console.log("Webhook routed to linked user", { source: media.source, title: media.title, phase: media.phase, user: tenant.name });
    await handleWebhook(req, res);
    return true;
  });
}
