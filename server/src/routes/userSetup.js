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
//   -> { ok, added?, replacedPersonal?, removed?, links, historyImport? }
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
import { DATA_DIR } from "../paths.js";
import { db, writeAuditLog } from "../db.js";
import { isInstallAdminPrincipal, isSameOrigin, requireAdmin } from "../utils/auth.js";
import { sendJson, methodNotAllowed } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { disableStoredLegacyCredential, loadMediaConfig } from "../utils/configStore.js";
import { hasPersonalConnection, personalConnectionServer } from "../utils/linkedProviderConfig.js";
import { authoriseAuthFlow, completeAuthFlow, createAuthFlow, disableMediaConnection, getAuthFlow, getMediaConnection, getPlexLegacyAuthDevice, saveMediaConnection } from "../utils/mediaConnectionRepo.js";
import { createPlexPin, plexAuthUrl, plexTokenExpiresAt, pollPlexPin } from "../utils/plexAuth.js";
import { otherPlektUserOnPlexAccount } from "../utils/plexAccountClaims.js";
import { otherPlektUserOwningServerAccount } from "../utils/serverAccountClaims.js";
import { ADMINISTRATOR_ROLE, USER_ROLE, addUserAccount, findUser, isAdminUserName, listNonAdminUsers, normalizeUserName, tenantDataDir, validateAccountUserName } from "../utils/tenancy.js";
import { runAsAdmin, runWithUserContext } from "../utils/userContext.js";
import { addLink, findLinkByRemote, listLinksForUser, normalizeLink, plexSetupState, removeLink } from "../utils/userLinks.js";
import { listTautulliPeople, loadAdminServerConfig, loadServerPeople, resolveEmbyLikeServerId } from "../utils/serverPeople.js";
import { backupBeforeLinkReplace, isHistoryImportRunning, loadImportSummary, startHistoryImport, TAUTULLI_USER_ID_PATTERN } from "../utils/userHistoryImport.js";
import { plexAccount, plexResources, requestFingerprint, requireMediaAuthAdmin, verifyPlexServer } from "./mediaAuth.js";

const NAME = "([a-z\\d_-]{1,32})";
const LINKS_PATH = new RegExp(`^users/${NAME}/links$`, "i");
const PLEX_START_PATH = new RegExp(`^users/${NAME}/plex/link$`, "i");
const PLEX_FLOW_PATH = new RegExp(`^users/${NAME}/plex/link/([a-f\\d-]+)$`, "i");
const TAUTULLI_IMPORT_PATH = new RegExp(`^users/${NAME}/import/tautulli$`, "i");
const MAX_USERS_PER_REQUEST = 50;
const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin", plex: "Plex" };

export function isUserSetupPath(path) {
  return path === "users/server-people" || path === "users/add-from-server" || path === "users/setup-status"
    || LINKS_PATH.test(path) || PLEX_START_PATH.test(path) || PLEX_FLOW_PATH.test(path) || TAUTULLI_IMPORT_PATH.test(path);
}

function fail(message, status, code, extra = {}) {
  return Object.assign(new Error(message), { status, code, expose: true, ...extra });
}

// Run after requireAdmin: refuses promoted administrators and cross-site calls.
function refuseUnlessInstallAdmin(principal, req, res) {
  if (!isInstallAdminPrincipal(principal)) {
    sendJson(res, { error: "Only the original administrator can add or link users from the server.", code: "INSTALL_ADMIN_ONLY" }, 403);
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
  return { name, context: { name, role: "user", dataDir: tenantDataDir(name, DATA_DIR) } };
}

// Checks an Emby/Jellyfin link points at the administrator's connected server
// and is not the account Plekt itself signs in with. Server IDs are cached in
// `serverIds` for one request.
async function checkEmbyLikeLink(link, admin, serverIds) {
  if (link.provider === "plex") throw fail("Plex is linked through Link Plex, so the person signs in with their own Plex account.", 400, "PLEX_NEEDS_SIGN_IN");
  const section = admin[link.provider];
  const label = PROVIDER_LABELS[link.provider];
  if (!section?.configured) throw fail(`${label} is not connected for the administrator.`, 409, "PROVIDER_NOT_CONNECTED");
  if (!(link.provider in serverIds)) {
    serverIds[link.provider] = await resolveEmbyLikeServerId(link.provider, section).then((info) => info.serverId).catch(() => "");
  }
  if (!serverIds[link.provider] || serverIds[link.provider] !== link.serverId) {
    throw fail(`That ${label} user is not on your connected ${label} server.`, 409, "SERVER_MISMATCH");
  }
  if (section.ownUserId && section.ownUserId === link.remoteUserId) {
    throw fail(`That ${label} user is the account Plekt signs in with, which belongs to the administrator.`, 409, "OWN_CONNECTION");
  }
}

// One server account belongs to one Plekt user: a link owned by another user,
// or another user's own Emby/Jellyfin connection to the account, is a 409.
function assertLinkFree(link, username, admin = null) {
  const existing = findLinkByRemote(link.provider, link.serverId, link.remoteUserId);
  if (existing && existing.username !== username) {
    throw fail(`This ${PROVIDER_LABELS[link.provider]} user is already linked to the Plekt user ${existing.username}.`, 409, "LINK_TAKEN", { linkedUser: existing.username });
  }
  const owner = otherPlektUserOwningServerAccount(link.provider, { ...link, baseUrl: admin?.[link.provider]?.baseUrl }, { exceptUser: username });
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

// The administrator's Emby/Jellyfin server identity for comparing a user's
// personal connection (the link's server ID when the admin config has none).
function adminServerOf(admin, provider, serverId = "") {
  return { serverId: admin[provider]?.serverId || serverId, baseUrl: admin[provider]?.baseUrl || "" };
}

// Run in the user's context: their personal Emby/Jellyfin connection per provider.
async function personalConnections(name, admin) {
  const stored = await loadMediaConfig({ resolveConnections: false });
  const links = listLinksForUser(name);
  return Object.fromEntries(EMBY_LIKE.map((provider) => {
    const link = links.find((entry) => entry.provider === provider);
    return [provider, personalConnectionServer(provider, stored?.[provider], adminServerOf(admin, provider, link?.serverId))];
  }));
}

// A server address for display (see serverAddress): a plex.direct host is a
// long generated name, so a Plex server's name is used instead.
function displayAddress(baseUrl, serverName, { preferName = false } = {}) {
  const host = serverAddress(baseUrl);
  if (preferName && (!host || /\.plex\.direct(:\d+)?$/i.test(host))) return String(serverName || host || "");
  return host || String(serverName || "");
}

// Run in a user's (or the administrator's) context: their own active
// connection for a provider as { provider, account, address }, or null.
function ownMediaServer(provider, storedSection = {}) {
  const connection = getMediaConnection(provider);
  if (connection) return { provider, account: String(connection.remoteUsername || ""), address: displayAddress(connection.baseUrl, connection.serverName, { preferName: provider === "plex" }) };
  if (provider === "plex" || storedSection?.disabled || !hasPersonalConnection(provider, storedSection)) return null;
  return { provider, account: String(storedSection.username || ""), address: displayAddress(storedSection.baseUrl, storedSection.serverName) };
}

// Run in the user's context: the servers their plays come from now.
async function userMediaServers(links, plexSetup, personal, admin, addresses) {
  const stored = await loadMediaConfig({ resolveConnections: false });
  const servers = [];
  const plexLink = links.find((link) => link.provider === "plex");
  if (plexLink && plexSetup.state === "linked") servers.push({ provider: "plex", account: plexLink.remoteUsername || "", address: addresses.plex?.address || "" });
  else {
    const own = ownMediaServer("plex");
    if (own) servers.push(own);
  }
  for (const provider of EMBY_LIKE) {
    if (personal[provider] !== "none") {
      const own = ownMediaServer(provider, stored?.[provider]);
      if (own) servers.push(own);
      continue;
    }
    const link = links.find((entry) => entry.provider === provider);
    const section = admin[provider];
    if (link && section?.configured && (!section.serverId || section.serverId === link.serverId)) {
      servers.push({ provider, account: link.remoteUsername || "", address: addresses[provider]?.address || "" });
    }
  }
  return servers;
}

// The install administrator's own connections for their card.
async function adminMediaServers() {
  return runAsAdmin(async () => {
    const stored = await loadMediaConfig({ resolveConnections: false });
    return ["plex", ...EMBY_LIKE].map((provider) => ownMediaServer(provider, stored?.[provider])).filter(Boolean);
  });
}

async function userSetupStatus(user, admin, addresses = {}) {
  const name = user.name;
  let watchCount = null;
  let historyImport = null;
  let connection = null;
  let personal = { emby: "none", jellyfin: "none" };
  let mediaServers = [];
  const links = listLinksForUser(name);
  try {
    await runWithUserContext({ name, role: "user", dataDir: tenantDataDir(name, DATA_DIR) }, async () => {
      watchCount = Number(db.prepare(WATCH_COUNT_SQL).get()?.c) || 0;
      historyImport = loadImportSummary();
      connection = getMediaConnection("plex");
      personal = await personalConnections(name, admin);
      const plexSetup = plexSetupState({ links, connection, adminServerId: admin.plex.serverId });
      mediaServers = await userMediaServers(links, plexSetup, personal, admin, addresses);
    });
  } catch {
    // A user whose data can't be opened still gets their links listed.
  }
  return { username: name, hasPassword: Boolean(user.passwordHash), links, plexSetup: plexSetupState({ links, connection, adminServerId: admin.plex.serverId }), watchCount, importRunning: isHistoryImportRunning(name), historyImport, personal, mediaServers };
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
  return {
    emby: admin.emby?.configured ? entry(admin.emby) : null,
    jellyfin: admin.jellyfin?.configured ? entry(admin.jellyfin) : null,
    plex: admin.plex?.serverId ? entry(admin.plex, { preferName: true }) : null,
  };
}

async function handleUserSetupStatus(req, res) {
  if (req.method !== "GET") return methodNotAllowed(res);
  const admin = await loadAdminServerConfig();
  const serverAddresses = adminServerAddresses(admin);
  const users = [];
  for (const user of listNonAdminUsers(DATA_DIR).filter((entry) => [USER_ROLE, ADMINISTRATOR_ROLE].includes(entry.role))) users.push(await userSetupStatus(user, admin, serverAddresses));
  const servers = { emby: Boolean(admin.emby?.configured), jellyfin: Boolean(admin.jellyfin?.configured) };
  return sendJson(res, { users, servers, serverAddresses, admin: { mediaServers: await adminMediaServers() } }, 200, { "Cache-Control": "no-store" });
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
      await checkEmbyLikeLink(link, admin, serverIds);
      const key = `${link.provider}\0${link.serverId}\0${link.remoteUserId}`;
      if (linkKeys.has(key)) throw fail(`The ${PROVIDER_LABELS[link.provider]} user ${link.remoteUsername || link.remoteUserId} is chosen twice.`, 400, "DUPLICATE_LINK", { username: name });
      linkKeys.add(key);
      assertLinkFree(link, name, admin);
      links.push(link);
    }
    plan.push({ name, links, tautulliUserId });
  }

  const results = [];
  for (const item of plan) {
    const created = addUserAccount({ dataDir: DATA_DIR, name: item.name, withoutPassword: true });
    if (created.status !== 201) {
      results.push({ username: item.name, created: false, error: created.body?.error || "The user could not be created.", code: created.body?.code || "CREATE_FAILED" });
      continue;
    }
    const saved = [];
    const linkErrors = [];
    for (const link of item.links) {
      try {
        saved.push(addLink(item.name, link).link);
      } catch (error) {
        linkErrors.push({ provider: link.provider, remoteUserId: link.remoteUserId, error: error.message, code: error.code || "LINK_FAILED" });
      }
    }
    const historyImport = await startHistoryImport(item.name, saved, { tautulliUserId: item.tautulliUserId }).catch(() => ({ queued: false, code: "IMPORT_NOT_STARTED" }));
    audit(req, "users.added-from-server", { name: item.name, links: saved.map((link) => link.provider), by: principal.loginUsername || principal.username });
    results.push({ username: item.name, created: true, links: saved, ...(linkErrors.length ? { linkErrors } : {}), historyImport });
  }
  const ok = results.every((result) => result.created && !result.linkErrors);
  return sendJson(res, { ok, users: results }, ok ? 201 : 200);
}

// Before an Emby/Jellyfin link is added or re-applied: the user's personal
// connection for that provider on the administrator's server overrides links,
// so with replacePersonal it is backed up and disconnected (credentials wiped,
// local only). Returns true when one was replaced.
async function replacePersonalConnection(name, context, link, admin, replacePersonal) {
  const label = PROVIDER_LABELS[link.provider];
  return runWithUserContext(context, async () => {
    const stored = await loadMediaConfig({ resolveConnections: false });
    const state = personalConnectionServer(link.provider, stored?.[link.provider], adminServerOf(admin, link.provider, link.serverId));
    if (state === "none") return false;
    if (state === "other_server") throw fail(`${name} has their own ${label} connection to another server, so it can't be replaced from here.`, 409, "PERSONAL_OTHER_SERVER");
    if (!replacePersonal) throw fail(`${name} has their own ${label} connection; linking replaces it.`, 409, "PERSONAL_CONNECTION");
    try {
      await backupBeforeLinkReplace();
    } catch {
      throw fail(`Plekt could not back up ${name}'s watch history, so their ${label} connection was not changed.`, 500, "BACKUP_FAILED");
    }
    disableMediaConnection(link.provider);
    // A manual URL and key in their settings is a personal connection too.
    const after = await loadMediaConfig({ resolveConnections: false });
    if (hasPersonalConnection(link.provider, after?.[link.provider])) disableStoredLegacyCredential(link.provider, "", { authMode: "account" });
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
    const removed = removeLink(name, link);
    // Unlinking Plex also disables the person's own Plex connection (credentials
    // wiped), so it stops claiming that Plex account against other users.
    // Link Plex later saves a fresh connection.
    const connectionDisabled = link.provider === "plex"
      && runWithUserContext(targetUser(name).context, () => disableMediaConnection("plex"));
    if (removed || connectionDisabled) audit(req, "users.link-removed", { name, provider: link.provider, ...(connectionDisabled ? { connectionDisabled: true } : {}) });
    return sendJson(res, { ok: true, removed, links: listLinksForUser(name) });
  }
  const admin = await loadAdminServerConfig();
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
  if (replacedPersonal) audit(req, "users.personal-connection-replaced", { name, provider: link.provider });
  if (result.added || replacedPersonal) audit(req, "users.link-added", { name, provider: link.provider, historyImport: historyImport.queued === true });
  return sendJson(res, { ok: true, added: result.added, replacedPersonal, links: listLinksForUser(name), historyImport });
}

async function handlePlexStart(req, res, principal, rawName) {
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireMediaAuthAdmin(req, res, principal))) return;
  const { name, context } = targetUser(rawName);
  const admin = await loadAdminServerConfig();
  if (!admin.plex.serverId) throw fail("Connect your own Plex server in Plekt first.", 409, "ADMIN_PLEX_NOT_CONNECTED");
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
  const fingerprint = requestFingerprint(req);
  const outcome = await runWithUserContext(context, async () => {
    const state = await authorisedFlow(flowId, fingerprint);
    if (state.reply) return state;
    const [account, resources] = await Promise.all([plexAccount(state.device, state.token), plexResources(state.device, state.token)]);
    const selected = resources.find((server) => String(server.clientIdentifier || server.machineIdentifier || "") === admin.plex.serverId);
    if (req.method === "GET") {
      return { reply: [{ status: "authorised", account: { id: account.id, username: account.username }, serverAccessible: Boolean(selected) }, 200] };
    }
    if (!admin.plex.serverId) throw fail("Connect your own Plex server in Plekt first.", 409, "ADMIN_PLEX_NOT_CONNECTED");
    if (!selected) throw fail("This Plex account cannot see your Plex server. Share your server with them in Plex first.", 409, "SERVER_NOT_SHARED");
    const serverCredential = String(selected.accessToken || selected.access_token || state.token);
    const verified = await verifyPlexServer(selected, serverCredential);
    const legacyConfig = await loadMediaConfig({ resolveConnections: false });
    // Check after network work, with no await between the checks and the save.
    const claimedBy = otherPlektUserOnPlexAccount(account.id);
    if (claimedBy) throw fail("This Plex account is already connected to another Plekt user. Each Plekt user needs their own Plex account.", 409, "PLEX_ACCOUNT_TAKEN");
    const link = { provider: "plex", serverId: verified.serverId, remoteUserId: account.id, remoteUsername: account.username };
    assertLinkFree(link, name);
    db.transaction(() => {
      if (legacyConfig.plex?.token) {
        saveMediaConnection({ provider: "plex", baseUrl: legacyConfig.plex.baseUrl || verified.baseUrl, serverId: verified.serverId, serverName: verified.serverName, authDeviceId: state.flow.authDeviceId, remoteUserId: `unverified:${legacyConfig.plex.username || "legacy"}`, remoteUsername: legacyConfig.plex.username || "Legacy account", authKind: "legacy", credential: legacyConfig.plex.token, status: "disabled", lastValidatedAt: null });
      }
      const managedJwt = state.token.split(".").length === 3;
      const connection = saveMediaConnection({ provider: "plex", ...verified, authDeviceId: state.flow.authDeviceId, remoteUserId: account.id, remoteUsername: account.username, authKind: managedJwt ? "plex_jwt" : "plex_legacy", credential: state.token, serverCredential, accessTokenExpiresAt: managedJwt ? plexTokenExpiresAt(state.token) : null, serverOwned: typeof selected.owned === "boolean" ? selected.owned : null, lastValidatedAt: Date.now() });
      disableStoredLegacyCredential("plex", connection.id, { authMode: "account", activate: true });
      completeAuthFlow(state.flow.id, fingerprint);
    }).immediate();
    return { link };
  });
  if (outcome.reply) return sendJson(res, ...outcome.reply);
  const saved = addLink(name, outcome.link).link;
  audit(req, "users.plex-link.connected", { name, serverId: saved.serverId });
  return sendJson(res, { ok: true, link: saved });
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
  if (!principal || refuseUnlessInstallAdmin(principal, req, res)) return;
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
    return sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    if (!error?.expose || !error.status) throw error;
    const { status, code, username, linkedUser } = error;
    return sendJson(res, { error: error.message, code, ...(username ? { username } : {}), ...(linkedUser ? { linkedUser } : {}) }, status);
  }
}
