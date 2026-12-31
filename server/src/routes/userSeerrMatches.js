// Settings > Users: which account on the administrator's Seerr each Plekt user requests as.
// Only the install administrator may see or change it, not a user given "Make admin".
import { DATA_DIR } from "../paths.js";
import { writeAuditLog } from "../db.js";
import { isInstallAdminPrincipal, isSameOrigin, requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { listMediaConnections } from "../utils/mediaConnectionRepo.js";
import { sameServerUrl } from "../utils/outbound.js";
import { readJson } from "../utils/requestBody.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { isUsableSeerr, loadSharedSeerr, proveMatchedAccount } from "../utils/seerrAccess.js";
import { SYSTEM, callSeerr, listSeerrAccounts, readSeerrMediaServer } from "../utils/seerrClient.js";
import {
  breakSeerrMatch, findSeerrMatch, isSameSeerrAccount, readSeerrProxyProblem, removeSeerrMatch, saveSeerrMatch, seerrServerKey,
} from "../utils/seerrMatches.js";
import { ensureUserAccountId, findUser, findUserByAccountId, isAdminUserName, listUserAccounts, normalizeUserName, tenantDataDir } from "../utils/tenancy.js";
import { runAsAdmin, runWithUserContext } from "../utils/userContext.js";
import { listLinksForUser } from "../utils/userLinks.js";

const plainId = (value) => String(value || "").trim().replace(/-/g, "").toLowerCase();
const EMBY_LIKE_USER_TYPE = { jellyfin: 3, emby: 4 };

/** The administrator's own addresses for one media server. */
async function adminServerUrls({ provider, serverId }) {
  return runAsAdmin(async () => {
    const manual = (await loadMediaConfig({ resolveConnections: false }))[provider];
    return [
      ...listMediaConnections({ provider }).filter((connection) => plainId(connection.serverId) === plainId(serverId)).map((connection) => connection.baseUrl),
      ...(manual?.baseUrl ? [manual.baseUrl] : []),
    ];
  });
}

/**
 * The people a Plekt user is on one media server: linked by the administrator, or signed in to by themselves.
 * Emby and Jellyfin say themselves who somebody is, so a sign-in there only counts at an address the
 * administrator uses too. For Plex, plex.tv says it.
 */
function remoteUserIds(name, { provider, serverId, urls }) {
  const ids = listLinksForUser(name, { provider }).filter((link) => plainId(link.serverId) === plainId(serverId)).map((link) => link.remoteUserId);
  try {
    const connections = runWithUserContext({ name, dataDir: tenantDataDir(name, DATA_DIR) }, () => listMediaConnections({ provider }));
    const isTrusted = ({ baseUrl }) => provider === "plex" || urls.some((url) => sameServerUrl(url, baseUrl));
    ids.push(...connections.filter((connection) => plainId(connection.serverId) === plainId(serverId) && isTrusted(connection)).map((connection) => connection.remoteUserId));
  } catch (error) {
    console.warn(`[seerr] Could not read a user's media connections: ${error.message}`);
  }
  return new Set(ids.map(plainId).filter(Boolean));
}

/** Whether a user has a Seerr of their own turned on, which is used instead of the match. */
async function usesOwnSeerr(name) {
  try {
    const { seerr } = await runWithUserContext({ name, dataDir: tenantDataDir(name, DATA_DIR) }, () => loadMediaConfig({ resolveConnections: false }));
    return isUsableSeerr(seerr);
  } catch {
    return false;
  }
}

/** The Seerr accounts that are this user on Seerr's own media server. Compared by ID only, never by name or email. */
function accountsOf(name, mediaServer, accounts) {
  if (!mediaServer.provider || !mediaServer.serverId) return [];
  const ids = remoteUserIds(name, mediaServer);
  return accounts.filter((account) => (mediaServer.provider === "plex"
    ? ids.has(plainId(account.plexId))
    : account.userType === EMBY_LIKE_USER_TYPE[mediaServer.provider] && ids.has(account.mediaUserId)));
}

/** Compares a saved match with the full list. Seerr has to deny the account by itself too before the match is broken. */
async function checkMatch(seerr, match, accounts) {
  if (match.state === "broken") return "broken";
  const account = accounts.find((entry) => entry.id === match.seerrUserId);
  if (account ? isSameSeerrAccount(match.proof, account) : (await callSeerr(seerr, "user", { actor: SYSTEM, userId: match.seerrUserId })).code !== "not_found") return "confirmed";
  breakSeerrMatch(match);
  return findSeerrMatch(match.accountId)?.state || "none";
}

async function listMatches(res) {
  const users = listUserAccounts(DATA_DIR).filter((user) => !user.isInstallAdmin);
  const seerr = await loadSharedSeerr();
  if (!seerr) return sendJson(res, { ok: true, configured: false, users: [], accounts: [] });
  const serverKey = seerrServerKey(seerr.baseUrl);
  const list = await listSeerrAccounts(seerr);
  // Seerr user 1 is who the key acts as, so nobody can be matched to it.
  const accounts = list.ok ? list.accounts.filter((account) => account.id !== 1) : [];
  const mediaServer = list.ok ? await readSeerrMediaServer(seerr) : {};
  if (mediaServer.provider && mediaServer.serverId) mediaServer.urls = await adminServerUrls(mediaServer);
  const rows = [];
  for (const { name } of users) {
    const match = findSeerrMatch(ensureUserAccountId(name));
    const current = match?.serverKey === serverKey ? match : null;
    rows.push({
      name,
      state: !current ? "none" : list.ok ? await checkMatch(seerr, current, accounts) : current.state,
      ...(current ? { account: { id: current.seerrUserId, name: accounts.find((entry) => entry.id === current.seerrUserId)?.name || current.name } } : {}),
      ...(await usesOwnSeerr(name) ? { ownSeerr: true } : {}),
      ...(match && !current ? { addressChanged: true } : {}),
      found: list.ok && !current ? accountsOf(name, mediaServer, accounts) : [],
    });
  }
  const taken = new Set(rows.filter((row) => row.state === "confirmed").map((row) => row.account.id));
  const foundBy = (id) => rows.filter((row) => row.found.some((account) => account.id === id)).length;
  return sendJson(res, {
    ok: true,
    configured: true,
    server: serverKey,
    ...(list.ok ? {} : { listError: list.error }),
    proxyProblem: readSeerrProxyProblem(seerr.baseUrl),
    users: rows.map(({ found, ...row }) => {
      const [only] = found;
      const suggested = row.state === "none" && found.length === 1 && !taken.has(only.id) && foundBy(only.id) === 1;
      return suggested ? { ...row, state: "suggested", account: { id: only.id, name: only.name } } : row;
    }),
    accounts: accounts.map(({ id, name }) => ({ id, name })),
  });
}

const refuse = (res, code, error, status = 200) => sendJson(res, { ok: false, code, error }, status);

async function changeMatch(req, res, principal) {
  const body = await readJson(req).catch(() => ({}));
  const name = normalizeUserName(body.name);
  if (!name || isAdminUserName(name, DATA_DIR) || !findUser(name, DATA_DIR)) return refuse(res, "NO_SUCH_USER", "No such user.", 404);
  const accountId = ensureUserAccountId(name);
  const audit = (action, detail) => runAsAdmin(() => writeAuditLog(action, {
    ip: req.ip || req.socket?.remoteAddress, detail: { name, by: principal.loginUsername || principal.username, ...detail },
  }));

  if (body.seerrUserId === null) {
    removeSeerrMatch(accountId);
    audit("users.seerr.removed");
    return sendJson(res, { ok: true });
  }
  const userId = body.seerrUserId;
  if (!Number.isInteger(userId) || userId <= 1) return refuse(res, "INVALID_ACCOUNT", "Choose a Seerr account other than the owner of the key.", 400);
  const seerr = await loadSharedSeerr();
  if (!seerr || seerrServerKey(seerr.baseUrl) !== body.server) return refuse(res, "SEERR_CHANGED", "The Seerr connection has changed. Reload the page and try again.");
  const answer = await callSeerr(seerr, "user", { actor: SYSTEM, userId });
  if (!answer.ok) return refuse(res, answer.code, answer.code === "not_found" ? "That Seerr account no longer exists." : answer.error);

  // Seen by Seerr as this account before anything is saved: a proxy that drops the header shows up here.
  const proof = await proveMatchedAccount(seerr, { accountId, seerrUserId: userId, revision: "", proof: answer.body }, { fresh: true });
  if (!proof.ok) {
    return refuse(res, "not_proved", readSeerrProxyProblem(seerr.baseUrl)
      ? "Seerr did not see who Plekt was asking for. Something between them, such as a reverse proxy, has to forward the X-API-User header."
      : "Seerr did not confirm this account. Check the Seerr connection and try again.");
  }
  // Seerr was asked over the network, so the user and the address are looked at again.
  const now = await loadSharedSeerr();
  if (!now || seerrServerKey(now.baseUrl) !== body.server || !findUserByAccountId(accountId)) return refuse(res, "SEERR_CHANGED", "The Seerr connection has changed. Reload the page and try again.");
  const takenBy = saveSeerrMatch(accountId, seerr.baseUrl, answer.body);
  if (takenBy) return refuse(res, "ACCOUNT_TAKEN", `That Seerr account is already matched to ${findUserByAccountId(takenBy)?.name || "another user"}.`, 409);
  audit("users.seerr.matched", { seerrUserId: userId });
  return sendJson(res, { ok: true });
}

export async function handleUserSeerrMatches(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  // An API key does not say who is using it, so matching needs a sign-in.
  if (principal.apiKey || !isInstallAdminPrincipal(principal)) return sendJson(res, { error: "Only the original administrator can match users to Seerr accounts.", code: "INSTALL_ADMIN_ONLY" }, 403);
  if (req.method === "GET") return listMatches(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!isSameOrigin(req)) return sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED" }, 403);
  return changeMatch(req, res, principal);
}
