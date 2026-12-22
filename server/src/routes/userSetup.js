// "Add users from your server": install-administrator-only routes that list the
// people on the administrator's connected servers, create Plekt users linked to
// them, add or remove links, and run the Plex sign-in for a linked user.
//
// Every route needs requireAdmin + isInstallAdminPrincipal + isSameOrigin
// (promoted administrators are refused). Responses never contain a URL, key or
// token of the administrator's servers. Links live in the administrator's
// database (utils/userLinks.js).
//
// GET  users/server-people
//   -> { emby, jellyfin, tautulli } each { configured, serverId, serverName?,
//      people: [{ provider, serverId, remoteUserId, remoteUsername, linkedUser, ... }],
//      (Tautulli people also carry accountType: "managed"|"home"|"standard"|"unknown")
//      error?: { code, message } }
// POST users/add-from-server
//   body { users: [{ username, links: [{ provider, serverId, remoteUserId, remoteUsername }], tautulliUserId? }] }
//   Users are created without a password (any password sent is ignored) and
//   can't sign in until the administrator sets one from their user card.
//   Emby/Jellyfin links only (Plex is linked through Link Plex). A Plex-only
//   person may have no links but a tautulliUserId; an entry with neither is a
//   400 NO_LINKS. Everything is
//   checked before any user is created; a link owned by another user is a 409
//   LINK_TAKEN, and an account that is another user's own Emby/Jellyfin
//   connection is a 409 ACCOUNT_TAKEN.
//   -> 201 { ok, users: [{ username, created, links, historyImport }] }
//      (200 with ok:false when some users could not be created)
//   historyImport is { queued: true } when the one-time import was started in
//   the background (utils/userHistoryImport.js), or { queued: false, code }.
// POST users/:name/links
//   body { action: "add"|"remove", provider, serverId, remoteUserId, remoteUsername }
//   Add is Emby/Jellyfin only (409 LINK_TAKEN / ACCOUNT_TAKEN as above, 409
//   IMPORT_RUNNING while the user's history import runs). A new link starts the
//   same one-time history import as add-from-server for that account (backup
//   first, rows already recorded are skipped, nothing re-propagated); webhook
//   plays route through the link as for an added user (webhookUserRouting.js).
//   When the user has their own connection for that provider on the same
//   server, add needs replacePersonal: true (else 409 PERSONAL_CONNECTION): the
//   user's watch history is backed up, their personal connection is disabled
//   with its credentials wiped (local only, as Plex unlink does), then the link
//   is saved and the import started. The same request re-applies an existing
//   link that their connection overrides ("Use link"). A personal connection to
//   another server is never replaced (409 PERSONAL_OTHER_SERVER).
//   remove works for any provider and keeps history.
//   Silo: without profileApiKey, Plekt creates a key for that Silo account
//   (409 SILO_KEY_CREATE_REFUSED when the administrator's own key can't), and a
//   first link selects every library the profile sees. remove deletes only a key
//   Plekt created; keyWarning names one that Silo did not delete. No key is returned.
//   -> { ok, added?, replacedPersonal?, removed?, links, historyImport?, keyCreated?,
//        keyDeleted?, keyWarning?, librariesSelected? }
// POST users/:name/plex/link            -> { flowId, authUrl, expiresAt }
// GET  users/:name/plex/link/:flowId    -> { status: "pending"|"authorised"|"linked", account?, serverAccessible? }
// POST users/:name/plex/link/:flowId    -> { ok, link } once the person has signed in
//   Saves a personal Plex connection on the administrator's Plex server in the
//   target user's data (their own token) and a Plex link with their plex.tv ID.
// GET  users/setup-status
//   -> { users: [{ username, hasPassword, links, plexSetup, watchCount, importRunning, historyImport,
//                  personal: { emby, jellyfin } ("none"|"same_server"|"other_server": their own connection),
//                  mediaServers: [{ provider, account, address }] the servers their plays come from now:
//                  an active link (Plex only when signed in) or their own active connection, in the
//                  order Plex, Emby, Jellyfin; address is host[:port] or a server name, never a URL or key }],
//        servers: { emby, jellyfin } (true when the administrator has that server connected),
//        admin: { mediaServers } for the install administrator's own card,
//        serverAddresses: { emby, jellyfin, plex } each { serverId, address } or null: the
//        administrator's server a link points to, as host[:port] only (no scheme, path, query,
//        user info or token; a Plex server's name when its address is a plex.direct one) }
//   plexSetup is { state: "linked"|"not_linked"|"needs_relink", reason? }: Plex counts as
//   set up only with a Plex link for the administrator's server whose account matches the
//   user's own saved Plex connection (utils/userLinks.js plexSetupState). A Tautulli user
//   ID or imported history never counts.
//   One entry per added user, for their Settings > Users card. historyImport
//   is the user's import summary (counts only) or null; watchCount is null
//   when the user's data could not be read.
// POST users/:name/import/tautulli      body { tautulliUserId }
//   -> 202 { ok, historyImport: { queued: true } }; 409 TAUTULLI_NOT_CONNECTED
//   or IMPORT_RUNNING; 400 TAUTULLI_USER_NOT_FOUND. Imports that Tautulli
//   user's plays from the administrator's Tautulli into the target user.
// GET|POST users/:name/send-history     see routes/userSendHistory.js
import { DATA_DIR } from "../paths.js";
import { db, writeAuditLog } from "../db.js";
import { isInstallAdminPrincipal, isSameOrigin, requireAdmin } from "../utils/auth.js";
import { sendJson, methodNotAllowed } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { disableStoredLegacyCredential, loadMediaConfig } from "../utils/configStore.js";
import { hasPersonalConnection, personalConnectionServer } from "../utils/linkedProviderConfig.js";
import { authoriseAuthFlow, completeAuthFlow, createAuthFlow, disableMediaConnection, getAuthFlow, getMediaConnection, getPlexLegacyAuthDevice, listMediaConnections, saveMediaConnection } from "../utils/mediaConnectionRepo.js";
import { sameServerUrl } from "../utils/outbound.js";
import { createPlexPin, plexAuthUrl, plexTokenExpiresAt, pollPlexPin } from "../utils/plexAuth.js";
import { otherPlektUserOnPlexAccount } from "../utils/plexAccountClaims.js";
import { plexAccountConflict, plexAccountConflictMessage } from "../utils/plexAccountLayout.js";
import { otherPlektUserOwningServerAccount } from "../utils/serverAccountClaims.js";
import { ADMINISTRATOR_ROLE, USER_ROLE, addUserAccount, findUser, isAdminUserName, listNonAdminUsers, normalizeUserName, tenantDataDir, validateAccountUserName } from "../utils/tenancy.js";
import { runAsAdmin, runWithUserContext } from "../utils/userContext.js";
import { addLink, findLinkByRemote, getCreatedSiloKey, listLinksForUser, normalizeLink, plexSetupState, removeLink } from "../utils/userLinks.js";
import { listTautulliPeople, loadAdminServerConfig, loadServerPeople, resolveEmbyLikeServerId } from "../utils/serverPeople.js";
import { backupBeforeLinkReplace, isHistoryImportRunning, loadImportSummary, startHistoryImport, TAUTULLI_USER_ID_PATTERN } from "../utils/userHistoryImport.js";
import { existingPlexConnectionId, plexAccount, plexResources, refreshPlexAccountShares, requestFingerprint, requireMediaAuthAdmin, verifyPlexServer } from "./mediaAuth.js";
import { handleUserSendHistory } from "./userSendHistory.js";
import { connectSiloHouseholdLink, deleteCreatedSiloKeys, discardSiloLinkKeys, removeSiloHouseholdConnection, verifySiloHouseholdLink } from "./userSetupSilo.js";

const NAME = "([a-z\\d_-]{1,32})";
const LINKS_PATH = new RegExp(`^users/${NAME}/links$`, "i");
const PLEX_START_PATH = new RegExp(`^users/${NAME}/plex/link$`, "i");
const PLEX_FLOW_PATH = new RegExp(`^users/${NAME}/plex/link/([a-f\\d-]+)$`, "i");
const TAUTULLI_IMPORT_PATH = new RegExp(`^users/${NAME}/import/tautulli$`, "i");
const SEND_HISTORY_PATH = new RegExp(`^users/${NAME}/send-history$`, "i");
const MAX_USERS_PER_REQUEST = 50;
const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin", plex: "Plex", silo: "Silo" };

export function isUserSetupPath(path) {
  return path === "users/server-people" || path === "users/add-from-server" || path === "users/setup-status"
    || LINKS_PATH.test(path) || PLEX_START_PATH.test(path) || PLEX_FLOW_PATH.test(path) || TAUTULLI_IMPORT_PATH.test(path) || SEND_HISTORY_PATH.test(path);
}

function fail(message, status, code, extra = {}) {
  return Object.assign(new Error(message), { status, code, expose: true, ...extra });
}

// Run after requireAdmin: refuses promoted administrators and cross-site calls.
function refuseUnlessInstallAdmin(principal, req, res, path) {
  if (!isInstallAdminPrincipal(principal)) {
    const error = SEND_HISTORY_PATH.test(path)
      ? "Only the original administrator can send a user's history to their servers."
      : "Only the original administrator can add or link users from the server.";
    sendJson(res, { error, code: "INSTALL_ADMIN_ONLY" }, 403);
    return true;
  }
  if (!isSameOrigin(req)) {
    sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED" }, 403);
    return true;
  }
  return false;
}

function audit(req, action, detail) {
  runAsAdmin(() => writeAuditLog(action, { ip: req.ip || req.socket?.remoteAddress, detail }));
}

// An added (non-administrator) Plekt user and the context that opens their data.
function targetUser(rawName) {
  const name = normalizeUserName(rawName);
  if (!name || isAdminUserName(name, DATA_DIR)) throw fail("Links are for added users, not the administrator.", 400, "ADMIN_TARGET");
  const user = findUser(name, DATA_DIR);
  if (!user || ![USER_ROLE, ADMINISTRATOR_ROLE].includes(user.role)) throw fail("No such user.", 404, "NO_SUCH_USER");
  return { name, active: !user.stopped && !user.disabled, context: { name, role: "user", dataDir: tenantDataDir(name, DATA_DIR) } };
}

function adminServersOf(admin = {}, provider = "") {
  const fromList = Array.isArray(admin?.servers?.[provider]) ? admin.servers[provider].filter(Boolean) : [];
  if (fromList.length) return fromList;
  const single = admin?.[provider];
  if (!single) return [];
  if (provider === "plex") return single.serverId || single.configured ? [single] : [];
  return single.configured ? [single] : [];
}

// Checks an Emby/Jellyfin link points at one of the administrator's connected
// owned servers and is not the account Plekt itself signs in with. Server IDs
// are cached in `serverIds` for one request.
async function checkEmbyLikeLink(link, admin, serverIds) {
  if (link.provider === "plex") throw fail("Plex is linked through Link Plex, so the person signs in with their own Plex account.", 400, "PLEX_NEEDS_SIGN_IN");
  const sections = adminServersOf(admin, link.provider).filter((section) => section?.configured);
  const label = PROVIDER_LABELS[link.provider];
  if (!sections.length) throw fail(`${label} is not connected for the administrator.`, 409, "PROVIDER_NOT_CONNECTED");
  let matched = null;
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    const cacheKey = `${link.provider}:${section.connectionId || section.baseUrl || i}`;
    if (!(cacheKey in serverIds)) {
      serverIds[cacheKey] = await resolveEmbyLikeServerId(link.provider, section).then((info) => info.serverId).catch(() => "");
    }
    if (serverIds[cacheKey] && serverIds[cacheKey] === link.serverId) {
      matched = section;
      break;
    }
  }
  if (!matched) {
    throw fail(`That ${label} user is not on your connected ${label} server.`, 409, "SERVER_MISMATCH");
  }
  if (matched.ownUserId && matched.ownUserId === link.remoteUserId) {
    throw fail(`That ${label} user is the account Plekt signs in with, which belongs to the administrator.`, 409, "OWN_CONNECTION");
  }
  return matched;
}

// One server account belongs to one Plekt user: a link owned by another user,
// or another user's own Emby/Jellyfin connection to the account, is a 409.
function assertLinkFree(link, username, admin = null) {
  const existing = findLinkByRemote(link.provider, link.serverId, link.remoteUserId);
  if (existing && existing.username !== username) {
    throw fail(`This ${PROVIDER_LABELS[link.provider]} user is already linked to the Plekt user ${existing.username}.`, 409, "LINK_TAKEN", { linkedUser: existing.username });
  }
  const adminServer = admin ? adminServerOf(admin, link.provider, link.serverId) : null;
  const owner = otherPlektUserOwningServerAccount(link.provider, { ...link, baseUrl: adminServer?.baseUrl || admin?.[link.provider]?.baseUrl }, { exceptUser: username });
  if (owner) {
    throw fail(`This ${PROVIDER_LABELS[link.provider]} user is already connected to the Plekt user ${owner}. Each Plekt user needs their own ${PROVIDER_LABELS[link.provider]} account.`, 409, "ACCOUNT_TAKEN", { linkedUser: owner });
  }
}

async function handleServerPeople(req, res) {
  if (req.method !== "GET") return methodNotAllowed(res);
  return sendJson(res, await loadServerPeople(), 200, { "Cache-Control": "no-store" });
}

// Watched rows only: unwatched/unplayed markers are not plays.
const WATCH_COUNT_SQL = "SELECT COUNT(*) AS c FROM watch_history WHERE sync_action IS NULL OR sync_action NOT IN ('unwatched', 'unplayed')";

const EMBY_LIKE = ["emby", "jellyfin"];

// The administrator's server identity for a provider (matched by serverId when
// provided, or the primary configured server).
function adminServerOf(admin, provider, serverId = "") {
  const targetId = String(serverId || "").trim();
  const candidates = adminServersOf(admin, provider);
  const matched = (targetId && candidates.find((entry) => String(entry.serverId || "") === targetId))
    || candidates[0]
    || admin?.[provider]
    || {};
  return {
    connectionId: String(matched.connectionId || ""),
    serverId: String(matched.serverId || targetId),
    serverName: String(matched.serverName || ""),
    serverOwned: typeof matched.serverOwned === "boolean" ? matched.serverOwned : null,
    baseUrl: String(matched.baseUrl || ""),
  };
}

// Run in the user's context: their personal Emby/Jellyfin connection per provider
// compared against all admin-owned servers of that provider.
async function personalConnections(name, admin) {
  const stored = await loadMediaConfig({ resolveConnections: false });
  const links = listLinksForUser(name);
  return Object.fromEntries(EMBY_LIKE.map((provider) => {
    const providerLinks = links.filter((entry) => entry.provider === provider);
    const adminCandidates = adminServersOf(admin, provider).map((entry) => ({
      serverId: String(entry.serverId || ""),
      baseUrl: String(entry.baseUrl || ""),
    }));
    for (const link of providerLinks) {
      if (link.serverId && !adminCandidates.some((entry) => entry.serverId === link.serverId)) {
        adminCandidates.push(adminServerOf(admin, provider, link.serverId));
      }
    }
    return [provider, personalConnectionServer(provider, stored?.[provider], adminCandidates.length ? adminCandidates : adminServerOf(admin, provider))];
  }));
}

// A server address for display (see serverAddress): a plex.direct host is a
// long generated name, so a Plex server's name is used instead.
function displayAddress(baseUrl, serverName, { preferName = false } = {}) {
  const host = serverAddress(baseUrl);
  if (preferName && (!host || /\.plex\.direct(:\d+)?$/i.test(host))) return String(serverName || host || "");
  return host || String(serverName || "");
}

// Run in a user's (or the administrator's) context: all of their own active
// connections for a provider (media_connections rows + any manual legacy entry).
function ownMediaServersForProvider(provider, storedSection = {}) {
  const results = [];
  const seenServerIds = new Set();
  const seenUrls = [];
  for (const connection of listMediaConnections({ provider })) {
    const serverId = String(connection.serverId || "");
    if (serverId) seenServerIds.add(serverId);
    if (connection.baseUrl) seenUrls.push(connection.baseUrl);
    results.push({
      provider,
      account: String(connection.remoteUsername || ""),
      address: displayAddress(connection.baseUrl, connection.serverName, { preferName: provider === "plex" }),
      connectionId: String(connection.id || ""),
      serverId,
      serverName: String(connection.serverName || ""),
      serverOwned: typeof connection.serverOwned === "boolean" ? connection.serverOwned : null,
      linkedViaAdmin: false,
      _baseUrl: String(connection.baseUrl || ""),
      _remoteUserId: String(connection.remoteUserId || ""),
    });
  }
  if (provider !== "plex" && !storedSection?.disabled && !storedSection?.linkedViaAdmin && hasPersonalConnection(provider, storedSection)) {
    const manualServerId = String(storedSection.serverId || "");
    const manualBaseUrl = String(storedSection.baseUrl || "");
    const covered = (manualServerId && seenServerIds.has(manualServerId))
      || (manualBaseUrl && seenUrls.some((url) => sameServerUrl(url, manualBaseUrl)));
    if (!covered && manualBaseUrl) {
      results.push({
        provider,
        account: String(storedSection.username || ""),
        address: displayAddress(manualBaseUrl, storedSection.serverName),
        connectionId: `legacy:${provider}`,
        serverId: manualServerId,
        serverName: String(storedSection.serverName || ""),
        serverOwned: typeof storedSection.serverOwned === "boolean" ? storedSection.serverOwned : null,
        linkedViaAdmin: false,
        _baseUrl: manualBaseUrl,
      });
    }
  }
  return results;
}

function stripInternalServerFields({ _baseUrl, _remoteUserId, ...publicEntry }) {
  return publicEntry;
}

function legacyMediaServerEntry({ provider, account, address }) {
  return { provider, account, address };
}

// Run in the user's context: ALL servers their plays come from now — both
// admin-linked servers AND personal/friend servers side-by-side (Decision #5).
export async function userMediaServers(links = [], plexSetup = {}, personal = {}, admin = {}, addresses = {}) {
  void personal;
  const stored = await loadMediaConfig({ resolveConnections: false });
  const servers = [];

  // 1. Plex: every active user Plex connection — admin-linked ones are tagged
  //    `linkedViaAdmin: true`, while personal/friend Plex connections run
  //    alongside them with `linkedViaAdmin: false`.
  const plexLinks = links.filter((link) => link.provider === "plex");
  const adminPlexServers = adminServersOf(admin, "plex");
  const ownPlex = ownMediaServersForProvider("plex", stored?.plex);
  const linkedPlexByServerId = new Map();
  for (const link of plexLinks) {
    const adminPlex = adminPlexServers.find((entry) => String(entry.serverId || "") === link.serverId);
    if (!adminPlex) continue;
    const isLinked = Array.isArray(plexSetup?.links)
      ? plexSetup.links.some((entry) => entry.serverId === link.serverId && entry.state === "linked")
      : plexSetup?.state === "linked";
    if (isLinked) linkedPlexByServerId.set(link.serverId, { link, adminPlex });
  }
  const coveredPlexServerIds = new Set();
  for (const own of ownPlex) {
    const matched = own.serverId ? linkedPlexByServerId.get(own.serverId) : null;
    if (matched) {
      coveredPlexServerIds.add(own.serverId);
      const addr = displayAddress(matched.adminPlex.baseUrl, matched.adminPlex.serverName, { preferName: true }) || addresses.plex?.address || own.address;
      servers.push(stripInternalServerFields({
        ...own,
        account: matched.link.remoteUsername || own.account,
        address: addr,
        serverName: own.serverName || matched.adminPlex.serverName || "",
        linkedViaAdmin: true,
      }));
    } else {
      servers.push(stripInternalServerFields(own));
    }
  }
  for (const [serverId, { link, adminPlex }] of linkedPlexByServerId.entries()) {
    if (coveredPlexServerIds.has(serverId)) continue;
    servers.push({
      provider: "plex",
      account: link.remoteUsername || "",
      address: displayAddress(adminPlex.baseUrl, adminPlex.serverName, { preferName: true }) || addresses.plex?.address || "",
      connectionId: `linked:plex:${serverId}`,
      serverId,
      serverName: String(adminPlex.serverName || ""),
      serverOwned: typeof adminPlex.serverOwned === "boolean" ? adminPlex.serverOwned : null,
      linkedViaAdmin: true,
    });
  }

  // 2. Emby & Jellyfin: personal/friend connections AND all admin-linked
  //    servers coexist side-by-side (deduplicated only on the exact same server).
  for (const provider of EMBY_LIKE) {
    const ownList = ownMediaServersForProvider(provider, stored?.[provider]);
    for (const own of ownList) {
      servers.push(stripInternalServerFields(own));
    }
    const adminList = adminServersOf(admin, provider).filter((section) => section?.configured);
    for (const link of links.filter((entry) => entry.provider === provider)) {
      const section = adminList.find((entry) => !entry.serverId || entry.serverId === link.serverId);
      if (!section) continue;
      const samePersonal = ownList.some((own) => (
        (own.serverId && link.serverId && own.serverId === link.serverId)
        || (own._baseUrl && section.baseUrl && sameServerUrl(own._baseUrl, section.baseUrl))
      ));
      if (samePersonal) continue;
      const addr = displayAddress(section.baseUrl, section.serverName) || addresses[provider]?.address || "";
      servers.push({
        provider,
        account: link.remoteUsername || "",
        address: addr,
        connectionId: `linked:${provider}:${link.serverId}`,
        serverId: String(section.serverId || link.serverId || ""),
        serverName: String(section.serverName || ""),
        serverOwned: typeof section.serverOwned === "boolean" ? section.serverOwned : null,
        linkedViaAdmin: true,
      });
    }
  }

  // 3. Silo: a linked profile is stored as the user's own connection, so match it to its link.
  for (const own of ownMediaServersForProvider("silo", {})) {
    const linked = links.some((link) => link.provider === "silo" && link.serverId === own.serverId && link.remoteUserId === own._remoteUserId);
    servers.push(stripInternalServerFields({ ...own, linkedViaAdmin: linked }));
  }

  return servers;
}

// The install administrator's own connections for their card.
async function adminMediaServers() {
  return runAsAdmin(async () => {
    const stored = await loadMediaConfig({ resolveConnections: false });
    return ["plex", ...EMBY_LIKE, "silo"].flatMap((provider) => ownMediaServersForProvider(provider, stored?.[provider]).map(stripInternalServerFields));
  });
}

async function userSetupStatus(user, admin, addresses = {}) {
  const name = user.name;
  let watchCount = null;
  let historyImport = null;
  let plexConnections = [];
  let personal = { emby: "none", jellyfin: "none" };
  let fullMediaServers = [];
  const links = listLinksForUser(name);
  const adminPlexServerIds = adminServersOf(admin, "plex").map((entry) => String(entry.serverId || "")).filter(Boolean);
  const plexLinks = links.filter((entry) => entry.provider === "plex");
  try {
    await runWithUserContext({ name, role: "user", dataDir: tenantDataDir(name, DATA_DIR) }, async () => {
      watchCount = Number(db.prepare(WATCH_COUNT_SQL).get()?.c) || 0;
      historyImport = loadImportSummary();
      plexConnections = listMediaConnections({ provider: "plex" });
      personal = await personalConnections(name, admin);
      const plexSetupFull = plexSetupState({ links, connections: plexConnections, adminServerIds: adminPlexServerIds });
      fullMediaServers = await userMediaServers(links, plexSetupFull, personal, admin, addresses);
    });
  } catch {
    // A user whose data can't be opened still gets their links listed.
  }
  const plexSetupDetails = plexSetupState({ links, connections: plexConnections, adminServerIds: adminPlexServerIds });
  const multiPlex = adminPlexServerIds.length > 1 || plexLinks.length > 1;
  const plexSetup = multiPlex
    ? plexSetupDetails
    : { state: plexSetupDetails.state, ...(plexSetupDetails.reason ? { reason: plexSetupDetails.reason } : {}) };
  return {
    username: name,
    hasPassword: Boolean(user.passwordHash),
    links,
    plexSetup,
    plexSetupDetails,
    watchCount,
    importRunning: isHistoryImportRunning(name),
    historyImport,
    personal,
    mediaServers: fullMediaServers.map(legacyMediaServerEntry),
    connections: fullMediaServers,
  };
}

// host[:port] of a server URL for display: no scheme, path, query, user info
// or token. "" when the URL can't be parsed.
export function serverAddress(rawUrl) {
  try {
    const url = new URL(String(rawUrl || "").trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return "";
    return `${url.hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return "";
  }
}

// The administrator's server each link type points to, for the Links rows.
function adminServerAddresses(admin) {
  const entry = (section, { preferName = false } = {}) => {
    const address = displayAddress(section?.baseUrl, section?.serverName, { preferName });
    return address ? { serverId: String(section?.serverId || ""), address } : null;
  };
  const siloSection = adminServersOf(admin, "silo").find((s) => s?.configured);
  const silo = siloSection ? entry(siloSection) : null;
  return {
    emby: admin.emby?.configured ? entry(admin.emby) : null,
    jellyfin: admin.jellyfin?.configured ? entry(admin.jellyfin) : null,
    plex: admin.plex?.serverId ? entry(admin.plex, { preferName: true }) : null,
    ...(silo ? { silo } : {}),
  };
}

function adminServerAddressList(admin) {
  const entries = [];
  for (const provider of ["plex", ...EMBY_LIKE, "silo"]) {
    for (const section of adminServersOf(admin, provider)) {
      if (provider === "plex" ? !section?.serverId : !section?.configured) continue;
      entries.push({
        connectionId: String(section.connectionId || ""),
        provider,
        serverId: String(section.serverId || ""),
        serverName: String(section.serverName || ""),
        serverOwned: typeof section.serverOwned === "boolean" ? section.serverOwned : null,
        address: displayAddress(section.baseUrl, section.serverName, { preferName: provider === "plex" }),
      });
    }
  }
  return entries;
}

async function handleUserSetupStatus(req, res) {
  if (req.method !== "GET") return methodNotAllowed(res);
  const admin = await loadAdminServerConfig();
  const serverAddresses = adminServerAddresses(admin);
  const adminServers = adminServerAddressList(admin);
  const users = [];
  for (const user of listNonAdminUsers(DATA_DIR).filter((entry) => [USER_ROLE, ADMINISTRATOR_ROLE].includes(entry.role))) users.push(await userSetupStatus(user, admin, serverAddresses));
  const hasSilo = adminServersOf(admin, "silo").some((s) => s.configured);
  const servers = {
    emby: adminServersOf(admin, "emby").some((s) => s.configured),
    jellyfin: adminServersOf(admin, "jellyfin").some((s) => s.configured),
    ...(hasSilo ? { silo: true } : {}),
  };
  const adminConnections = await adminMediaServers();
  return sendJson(
    res,
    {
      users,
      servers,
      serverAddresses,
      adminServers,
      admin: {
        mediaServers: adminConnections.map(legacyMediaServerEntry),
        connections: adminConnections,
      },
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleAddFromServer(req, res, principal) {
  if (req.method !== "POST") return methodNotAllowed(res);
  const body = await readJson(req);
  const entries = Array.isArray(body?.users) ? body.users : [];
  if (!entries.length) throw fail("Choose at least one person to add.", 400, "NO_USERS");
  if (entries.length > MAX_USERS_PER_REQUEST) throw fail(`Add at most ${MAX_USERS_PER_REQUEST} people at a time.`, 400, "TOO_MANY_USERS");

  // Check everything before creating anyone.
  const admin = await loadAdminServerConfig();
  const serverIds = {};
  const names = new Set();
  const linkKeys = new Set();
  const plan = [];
  const siloConnections = [];
  try {
    for (const entry of entries) {
      const validated = validateAccountUserName(entry?.username);
      if (!validated.ok) throw fail(validated.error, 400, "INVALID_NAME", { username: String(entry?.username || "") });
      const name = validated.name;
      if (names.has(name)) throw fail(`The user name ${name} is used twice.`, 400, "DUPLICATE_NAME", { username: name });
      names.add(name);
      if (isAdminUserName(name, DATA_DIR) || findUser(name, DATA_DIR)) throw fail("That user name is already taken.", 409, "NAME_TAKEN", { username: name });
      const tautulliUserId = String(entry?.tautulliUserId ?? "").trim();
      if (tautulliUserId && !TAUTULLI_USER_ID_PATTERN.test(tautulliUserId)) throw fail("Choose a Tautulli user from the list.", 400, "INVALID_TAUTULLI_USER", { username: name });
      if (tautulliUserId && !admin.tautulli.configured) throw fail("Tautulli is not connected for the administrator.", 409, "TAUTULLI_NOT_CONNECTED", { username: name });
      const rawLinks = Array.isArray(entry?.links) ? entry.links : [];
      // A Plex-only person has no Emby/Jellyfin link, only a Tautulli user for the history import.
      if (!rawLinks.length && !tautulliUserId) throw fail("Each user needs a server link or a Tautulli user.", 400, "NO_LINKS", { username: name });
      const links = [];
      for (const raw of rawLinks) {
        const link = normalizeLink(raw);
        let siloConnection = null;
        if (link.provider !== "silo") await checkEmbyLikeLink(link, admin, serverIds);
        const key = `${link.provider}\0${link.serverId}\0${link.remoteUserId}`;
        if (linkKeys.has(key)) throw fail(`The ${PROVIDER_LABELS[link.provider]} user ${link.remoteUsername || link.remoteUserId} is chosen twice.`, 400, "DUPLICATE_LINK", { username: name });
        linkKeys.add(key);
        assertLinkFree(link, name, admin);
        // Last, because this can create a key in Silo.
        if (link.provider === "silo") {
          siloConnection = await verifySiloHouseholdLink(raw, admin, name);
          siloConnections.push(siloConnection);
          link.remoteUsername = siloConnection.verified.profileName || link.remoteUsername;
        }
        links.push({ link, siloConnection });
      }
      plan.push({ name, links, tautulliUserId });
    }
  } catch (error) {
    // Nobody was added, so keys already made for this request are not needed.
    throw await discardSiloLinkKeys(siloConnections, admin, error);
  }

  const results = [];
  for (const item of plan) {
    const created = addUserAccount({ dataDir: DATA_DIR, name: item.name, withoutPassword: true });
    if (created.status !== 201) {
      const failure = await discardSiloLinkKeys(item.links.map((entry) => entry.siloConnection), admin, fail(created.body?.error || "The user could not be created.", 409, "CREATE_FAILED"));
      results.push({ username: item.name, created: false, error: failure.message, code: created.body?.code || "CREATE_FAILED" });
      continue;
    }
    const saved = [];
    const linkErrors = [];
    for (const { link, siloConnection } of item.links) {
      let newLink = false;
      try {
        const linkResult = addLink(item.name, link);
        newLink = linkResult.added;
        const savedLink = linkResult.link;
        if (link.provider === "silo") {
          saved.push({ ...savedLink, ...await connectSiloHouseholdLink(item.name, link, siloConnection, admin) });
        } else saved.push(savedLink);
      } catch (error) {
        if (newLink) removeLink(item.name, link);
        await discardSiloLinkKeys([siloConnection], admin, error);
        linkErrors.push({ provider: link.provider, remoteUserId: link.remoteUserId, error: error.message, code: error.code || "LINK_FAILED" });
      }
    }
    const importLinks = saved.filter((link) => link.provider !== "silo");
    const historyImport = importLinks.length || item.tautulliUserId
      ? await startHistoryImport(item.name, importLinks, { tautulliUserId: item.tautulliUserId }).catch(() => ({ queued: false, code: "IMPORT_NOT_STARTED" }))
      : { queued: false, code: "SILO_HISTORY_IMPORT_AVAILABLE_IN_SETTINGS" };
    audit(req, "users.added-from-server", { name: item.name, links: saved.map((link) => link.provider), by: principal.loginUsername || principal.username });
    results.push({ username: item.name, created: true, links: saved, ...(linkErrors.length ? { linkErrors } : {}), historyImport });
  }
  const ok = results.every((result) => result.created && !result.linkErrors);
  return sendJson(res, { ok, users: results }, ok ? 201 : 200);
}

// Before an Emby/Jellyfin link is added or re-applied: if the user has a
// personal connection to this exact administrator server, replacePersonal
// backs up history and disconnects only that same-server personal connection.
// A personal connection to another (friend/own) server is never replaced: if
// replacePersonal is explicitly requested it returns 409 PERSONAL_OTHER_SERVER,
// otherwise both run side-by-side (Decision #5).
async function replacePersonalConnection(name, context, link, admin, replacePersonal) {
  const label = PROVIDER_LABELS[link.provider];
  const adminServer = adminServerOf(admin, link.provider, link.serverId);
  return runWithUserContext(context, async () => {
    const stored = await loadMediaConfig({ resolveConnections: false });
    const state = personalConnectionServer(link.provider, stored?.[link.provider], adminServer);
    if (state === "none") return false;
    if (state === "other_server") {
      if (replacePersonal) throw fail(`${name} has their own ${label} connection to another server, so it can't be replaced from here.`, 409, "PERSONAL_OTHER_SERVER");
      return false;
    }
    if (!replacePersonal) throw fail(`${name} has their own ${label} connection; linking replaces it.`, 409, "PERSONAL_CONNECTION");
    try {
      await backupBeforeLinkReplace();
    } catch {
      throw fail(`Plekt could not back up ${name}'s watch history, so their ${label} connection was not changed.`, 500, "BACKUP_FAILED");
    }
    const matchingConns = listMediaConnections({ provider: link.provider }).filter((conn) => (
      (conn.serverId && adminServer.serverId && conn.serverId === adminServer.serverId)
      || (conn.baseUrl && adminServer.baseUrl && sameServerUrl(conn.baseUrl, adminServer.baseUrl))
    ));
    for (const conn of matchingConns) disableMediaConnection(conn.id);
    if (!matchingConns.length && link.serverId) disableMediaConnection(link.provider, { serverId: link.serverId });
    // A manual URL and key in their settings pointing to this same server is replaced too.
    const after = await loadMediaConfig({ resolveConnections: false });
    const manualSection = after?.[link.provider];
    if (manualSection?.baseUrl && adminServer.baseUrl && sameServerUrl(manualSection.baseUrl, adminServer.baseUrl)) {
      disableStoredLegacyCredential(link.provider, "", { authMode: "account" });
    }
    return true;
  });
}

async function handleLinks(req, res, rawName) {
  if (req.method !== "POST") return methodNotAllowed(res);
  const { name } = targetUser(rawName);
  const body = await readJson(req);
  const action = String(body?.action || "");
  if (!["add", "remove"].includes(action)) throw fail("Unknown action.", 400, "UNKNOWN_ACTION");
  const link = normalizeLink(body);
  if (action === "remove") {
    const createdKey = link.provider === "silo" ? getCreatedSiloKey(name, link) : null;
    if (link.provider === "silo") await removeSiloHouseholdConnection(name, link);
    const removed = removeLink(name, link);
    // Unlinking Plex disables only that server's Plex connection (credentials
    // wiped), preserving any other admin-linked or personal/friend Plex servers.
    const connectionDisabled = link.provider === "plex"
      && runWithUserContext(targetUser(name).context, () => disableMediaConnection("plex", { serverId: link.serverId }));
    if (removed || connectionDisabled) audit(req, "users.link-removed", { name, provider: link.provider, serverId: link.serverId, ...(connectionDisabled ? { connectionDisabled: true } : {}) });
    // The unlink stands even when Silo can't delete the key; the reply then names the key.
    const keyWarning = await deleteCreatedSiloKeys([createdKey]);
    if (createdKey) audit(req, keyWarning ? "users.silo-key-delete-failed" : "users.silo-key-deleted", { name, serverId: link.serverId, keyId: createdKey.id });
    return sendJson(res, { ok: true, removed, links: listLinksForUser(name), ...(createdKey ? { keyDeleted: !keyWarning } : {}), ...(keyWarning ? { keyWarning } : {}) });
  }
  const admin = await loadAdminServerConfig();
  if (link.provider === "silo") {
    assertLinkFree(link, name, admin);
    const verified = await verifySiloHouseholdLink(body, admin, name);
    link.remoteUsername = verified.verified.profileName || link.remoteUsername;
    let result = null;
    let connection;
    try {
      assertLinkFree(link, name, admin);
      result = addLink(name, link);
      connection = await connectSiloHouseholdLink(name, link, verified, admin);
    } catch (error) {
      if (result?.added) removeLink(name, link);
      throw await discardSiloLinkKeys([verified], admin, error);
    }
    audit(req, result.added ? "users.link-added" : "users.link-credential-rotated", {
      name, provider: "silo", serverId: link.serverId, profileId: link.remoteUserId, keyCreated: connection.keyCreated,
    });
    return sendJson(res, {
      ok: true,
      added: result.added,
      links: listLinksForUser(name),
      ...connection,
      historyImport: { queued: false, code: "SILO_HISTORY_IMPORT_AVAILABLE_IN_SETTINGS" },
    });
  }
  await checkEmbyLikeLink(link, admin, {});
  assertLinkFree(link, name, admin);
  // Refused rather than linked without its import: a second import can't start while one runs.
  if (isHistoryImportRunning(name)) throw fail("A history import is already running for this user. Try again when it finishes.", 409, "IMPORT_RUNNING");
  const replacedPersonal = await replacePersonalConnection(name, targetUser(name).context, link, admin, body?.replacePersonal === true);
  const result = addLink(name, link);
  // A new link (or one their own connection overrode until now) brings in that
  // account's past history once, as add-from-server does.
  const historyImport = result.added || replacedPersonal
    ? await startHistoryImport(name, [result.link]).catch(() => ({ queued: false, code: "IMPORT_NOT_STARTED" }))
    : { queued: false, code: "ALREADY_LINKED" };
  if (replacedPersonal) audit(req, "users.personal-connection-replaced", { name, provider: link.provider, serverId: link.serverId });
  if (result.added || replacedPersonal) audit(req, "users.link-added", { name, provider: link.provider, serverId: link.serverId, historyImport: historyImport.queued === true });
  return sendJson(res, { ok: true, added: result.added, replacedPersonal, links: listLinksForUser(name), historyImport });
}

async function handlePlexStart(req, res, principal, rawName) {
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireMediaAuthAdmin(req, res, principal))) return;
  const { name, context } = targetUser(rawName);
  const admin = await loadAdminServerConfig();
  const adminPlexServers = adminServersOf(admin, "plex").filter((entry) => entry.serverId);
  if (!adminPlexServers.length) throw fail("Connect your own Plex server in Plekt first.", 409, "ADMIN_PLEX_NOT_CONNECTED");
  const fingerprint = requestFingerprint(req);
  const started = await runWithUserContext(context, async () => {
    const device = getPlexLegacyAuthDevice();
    const pin = await createPlexPin(device, { strong: true, includeJwk: false, originUrl: admin.publicBaseUrl });
    const flow = createAuthFlow({ provider: "plex", authDeviceId: device.id, remoteFlowId: pin.id, secret: pin.code, flowKind: "plex_legacy_pin", adminSessionFingerprint: fingerprint, expiresAt: pin.expiresAt });
    return { flowId: flow.id, authUrl: plexAuthUrl({ device, code: pin.code, publicBaseUrl: admin.publicBaseUrl }), expiresAt: pin.expiresAt };
  });
  audit(req, "users.plex-link.started", { name, flowId: started.flowId });
  return sendJson(res, started);
}

// Polls the PIN in the target user's data. Returns the flow with its token
// once authorised, or a response body to send as-is.
async function authorisedFlow(flowId, fingerprint) {
  const flow = getAuthFlow(flowId, fingerprint);
  if (!flow || flow.provider !== "plex") throw fail("Plex sign-in not found.", 404, "FLOW_NOT_FOUND");
  if (flow.status === "expired") return { reply: [{ status: "expired" }, 410] };
  if (flow.status === "completed") return { reply: [{ status: "linked" }, 200] };
  const device = getPlexLegacyAuthDevice();
  if (flow.status === "authorised") return { flow, device, token: flow.secret };
  const result = await pollPlexPin({ device, privateKey: null, pinId: flow.remoteFlowId, strong: false });
  if (!result.authorised) return { reply: [{ status: "pending", expiresAt: flow.expiresAt }, 200] };
  if (!authoriseAuthFlow(flow.id, fingerprint, result.token)) throw fail("Plex sign-in could not be confirmed.", 409, "FLOW_NOT_AUTHORISED");
  return { flow: { ...flow, status: "authorised", secret: result.token }, device, token: result.token };
}

async function handlePlexFlow(req, res, principal, rawName, flowId) {
  if (!["GET", "POST"].includes(req.method)) return methodNotAllowed(res);
  if (!(await requireMediaAuthAdmin(req, res, principal))) return;
  const { name, context } = targetUser(rawName);
  const admin = await loadAdminServerConfig();
  const adminPlexServers = adminServersOf(admin, "plex").filter((entry) => entry.serverId);
  const body = req.method === "POST" ? await readJson(req).catch(() => ({})) : {};
  const requestedServerIds = [
    ...(Array.isArray(body?.serverIds) ? body.serverIds : []),
    ...(body?.serverId ? [body.serverId] : []),
    ...(req.query?.serverId ? [req.query.serverId] : []),
  ].map((id) => String(id || "").trim()).filter(Boolean);
  const targetAdminServers = requestedServerIds.length
    ? adminPlexServers.filter((entry) => requestedServerIds.includes(entry.serverId))
    : adminPlexServers;
  const targetServerIdSet = new Set(targetAdminServers.map((entry) => entry.serverId));
  const fingerprint = requestFingerprint(req);
  const outcome = await runWithUserContext(context, async () => {
    const state = await authorisedFlow(flowId, fingerprint);
    if (state.reply) return state;
    const [account, resources] = await Promise.all([plexAccount(state.device, state.token), plexResources(state.device, state.token)]);
    const matchedResources = resources.filter((server) => targetServerIdSet.has(String(server.clientIdentifier || server.machineIdentifier || "")));
    if (req.method === "GET") {
      return {
        reply: [{
          status: "authorised",
          account: { id: account.id, username: account.username },
          serverAccessible: matchedResources.length > 0,
          accessibleServers: matchedResources.map((server) => ({
            serverId: String(server.clientIdentifier || server.machineIdentifier || ""),
            serverName: String(server.name || ""),
            owned: typeof server.owned === "boolean" ? server.owned : null,
          })),
        }, 200],
      };
    }
    if (!adminPlexServers.length) throw fail("Connect your own Plex server in Plekt first.", 409, "ADMIN_PLEX_NOT_CONNECTED");
    if (!matchedResources.length) throw fail("This Plex account cannot see your Plex server. Share your server with them in Plex first.", 409, "SERVER_NOT_SHARED");
    const verifiedEntries = [];
    for (const selected of matchedResources) {
      const serverCredential = String(selected.accessToken || selected.access_token || state.token);
      const verified = await verifyPlexServer(selected, serverCredential);
      verifiedEntries.push({ selected, serverCredential, verified });
    }
    const legacyConfig = await loadMediaConfig({ resolveConnections: false });
    // Check after network work, with no await between the checks and the save.
    const claimedBy = otherPlektUserOnPlexAccount(account.id);
    if (claimedBy) throw fail("This Plex account is already connected to another Plekt user. Each Plekt user needs their own Plex account.", 409, "PLEX_ACCOUNT_TAKEN");
    const accountConflict = plexAccountConflict(listMediaConnections({ provider: "plex" }), account.id);
    if (accountConflict) throw fail(plexAccountConflictMessage(accountConflict), 409, "PLEX_ACCOUNT_MISMATCH");
    const linksToSave = verifiedEntries.map(({ verified }) => ({
      provider: "plex",
      serverId: verified.serverId,
      remoteUserId: account.id,
      remoteUsername: account.username,
    }));
    for (const link of linksToSave) assertLinkFree(link, name);
    db.transaction(() => {
      const firstVerified = verifiedEntries[0].verified;
      // Looked up before the legacy row below can supersede a same-server row.
      const reuseIds = new Map(verifiedEntries.map(({ verified }) => [verified.serverId, existingPlexConnectionId(verified.serverId, account.id)]));
      if (legacyConfig.plex?.token) {
        saveMediaConnection({ provider: "plex", baseUrl: legacyConfig.plex.baseUrl || firstVerified.baseUrl, serverId: firstVerified.serverId, serverName: firstVerified.serverName, authDeviceId: state.flow.authDeviceId, remoteUserId: `unverified:${legacyConfig.plex.username || "legacy"}`, remoteUsername: legacyConfig.plex.username || "Legacy account", authKind: "legacy", credential: legacyConfig.plex.token, status: "disabled", lastValidatedAt: null });
      }
      const managedJwt = state.token.split(".").length === 3;
      let primaryConnectionId = "";
      const savedIds = new Set();
      for (const { selected, serverCredential, verified } of verifiedEntries) {
        const connection = saveMediaConnection({ id: reuseIds.get(verified.serverId), provider: "plex", ...verified, authDeviceId: state.flow.authDeviceId, remoteUserId: account.id, remoteUsername: account.username, authKind: managedJwt ? "plex_jwt" : "plex_legacy", credential: state.token, serverCredential, accessTokenExpiresAt: managedJwt ? plexTokenExpiresAt(state.token) : null, serverOwned: typeof selected.owned === "boolean" ? selected.owned : null, lastValidatedAt: Date.now() });
        savedIds.add(connection.id);
        if (!primaryConnectionId) primaryConnectionId = connection.id;
      }
      refreshPlexAccountShares({ accountId: account.id, savedIds, resources, credential: state.token, authKind: managedJwt ? "plex_jwt" : "plex_legacy", accessTokenExpiresAt: managedJwt ? plexTokenExpiresAt(state.token) : null, remoteUsername: account.username });
      disableStoredLegacyCredential("plex", primaryConnectionId, { authMode: "account", activate: true });
      completeAuthFlow(state.flow.id, fingerprint);
    }).immediate();
    return { links: linksToSave };
  });
  if (outcome.reply) return sendJson(res, ...outcome.reply);
  const savedLinks = outcome.links.map((entry) => addLink(name, entry).link);
  audit(req, "users.plex-link.connected", { name, serverIds: savedLinks.map((entry) => entry.serverId) });
  return sendJson(res, { ok: true, link: savedLinks[0], links: savedLinks });
}

async function handleTautulliImport(req, res, rawName) {
  if (req.method !== "POST") return methodNotAllowed(res);
  const { name } = targetUser(rawName);
  const body = await readJson(req);
  const tautulliUserId = String(body?.tautulliUserId ?? "").trim();
  if (!TAUTULLI_USER_ID_PATTERN.test(tautulliUserId)) throw fail("Choose a Tautulli user from the list.", 400, "INVALID_TAUTULLI_USER");
  const admin = await loadAdminServerConfig();
  if (!admin.tautulli.configured) throw fail("Tautulli is not connected for the administrator.", 409, "TAUTULLI_NOT_CONNECTED");
  if (isHistoryImportRunning(name)) throw fail("A history import is already running for this user.", 409, "IMPORT_RUNNING");
  const tautulli = await listTautulliPeople(admin.tautulli, admin.plex);
  if (tautulli.error) throw fail(tautulli.error.message, 502, tautulli.error.code);
  if (!tautulli.people.some((person) => person.remoteUserId === tautulliUserId)) throw fail("That Tautulli user was not found.", 400, "TAUTULLI_USER_NOT_FOUND");
  const historyImport = await startHistoryImport(name, [], { tautulliUserId });
  if (!historyImport.queued) throw fail("A history import is already running for this user.", 409, historyImport.code || "IMPORT_RUNNING");
  audit(req, "users.history-import.tautulli", { name });
  return sendJson(res, { ok: true, historyImport }, 202);
}

export async function handleUserSetup(req, res, path) {
  const principal = await requireAdmin(req, res);
  if (!principal || refuseUnlessInstallAdmin(principal, req, res, path)) return;
  try {
    if (path === "users/server-people") return await handleServerPeople(req, res);
    if (path === "users/add-from-server") return await handleAddFromServer(req, res, principal);
    if (path === "users/setup-status") return await handleUserSetupStatus(req, res);
    let match = path.match(LINKS_PATH);
    if (match) return await handleLinks(req, res, match[1]);
    match = path.match(PLEX_START_PATH);
    if (match) return await handlePlexStart(req, res, principal, match[1]);
    match = path.match(PLEX_FLOW_PATH);
    if (match) return await handlePlexFlow(req, res, principal, match[1], match[2]);
    match = path.match(TAUTULLI_IMPORT_PATH);
    if (match) return await handleTautulliImport(req, res, match[1]);
    match = path.match(SEND_HISTORY_PATH);
    if (match) return await handleUserSendHistory(req, res, { ...targetUser(match[1]), audit: (action, detail) => audit(req, action, detail) });
    return sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    if (!error?.expose || !error.status) throw error;
    const { status, code, username, linkedUser } = error;
    return sendJson(res, { error: error.message, code, ...(username ? { username } : {}), ...(linkedUser ? { linkedUser } : {}) }, status);
  }
}
