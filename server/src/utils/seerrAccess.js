// Which Seerr a person uses and who Seerr sees them as. Decided only from the account that is open
// and who is signed in, never from anything the browser sends.
import crypto from "node:crypto";
import fs from "node:fs";
import { db } from "../db.js";
import { DATA_DIR, resolveDbPath } from "../paths.js";
import { isInstallAdminPrincipal, viewsOwnAccount } from "./auth.js";
import { loadMediaConfig } from "./configStore.js";
import { KEY_OWNER, SEERR_MESSAGES, SYSTEM, callSeerr, listSeerrAccounts, reporterOfNew, requesterBetween } from "./seerrClient.js";
import { breakSeerrMatch, clearSeerrProxyProblem, findSeerrMatch, isSameSeerrAccount, noteSeerrProxyProblem, readSeerrProxyProblem, seerrServerKey } from "./seerrMatches.js";
import { ADMIN_KEY, INSTALL_ADMIN_ID, ensureUserAccountId, normalizeUserName } from "./tenancy.js";
import { getActiveUserName, isNonAdminTenantContext, runAsAdmin, runWithUserContext } from "./userContext.js";

const MESSAGES = {
  unmatched: "This Plekt account is not matched to a Seerr account. Ask the administrator to match it in Settings > Users.",
  own_account_only: "This is the administrator's account. Open your own account to request.",
  stale_page: "Another account or Seerr connection has been opened since this page was loaded. Reload the page and try again.",
  shared_unavailable: "Plekt cannot use the administrator's Seerr right now. Try again later, or ask the administrator to check it.",
  shared_stopped: "Requests through the administrator's Seerr are stopped, because one was recorded under the wrong account. Ask the administrator to test the Seerr connection.",
  wrong_requester: "Seerr recorded this under the wrong account, because something between Plekt and Seerr removed your name from it. No more requests are sent until the administrator tests the Seerr connection.",
};
// Answers about the title or the account. Anything else is about the connection, and its text can hold the shared address.
const TITLE_CODES = new Set([
  "nothing_to_request", "already_requested", "quota_reached", "blocklisted", "nothing_to_retry", "no_permission", "not_found", "rate_limited",
  "not_manager", "not_own_request", "request_changed", "request_gone", "list_timed_out", "specials_off", "choice_not_offered", "choices_unavailable",
  "no_record", "not_reporter",
]);
const PROOF_TTL_MS = 60 * 1000;
const proofs = new Map();

export const seerrRefusal = (code) => ({ ok: false, code, status: 0, error: MESSAGES[code] || SEERR_MESSAGES[code] });

export const isUsableSeerr = (seerr) => Boolean(seerr?.baseUrl && seerr.apiKey && !seerr.disabled);

/** The administrator's Seerr, or null when it is not set up or is turned off. */
export async function loadSharedSeerr() {
  const { seerr } = await runAsAdmin(() => loadMediaConfig({ resolveConnections: false }));
  return isUsableSeerr(seerr) ? seerr : null;
}

/** Deletes a user's own Seerr address and key from their folder, which can be kept for a new user of the same name. */
export function deleteOwnSeerrInFolder(name, dataDir) {
  if (!fs.existsSync(resolveDbPath(dataDir))) return;
  runWithUserContext({ name, dataDir, role: "user" }, () => db.prepare("UPDATE settings SET data=json_remove(data,'$.seerr'), updated_at=? WHERE id='mediaConfig'").run(Date.now()));
}

const activeAccountKey = () => (isNonAdminTenantContext(DATA_DIR) ? normalizeUserName(getActiveUserName()) : ADMIN_KEY);

/**
 * The connection for the open account:
 * { mode, seerr, actor, match, connection, account, actsFor }. `mode` is own, shared, unmatched or none.
 * `connection` changes with the account, the Seerr in use and the match. `actsFor` names the Plekt user
 * when somebody else has their account open.
 */
export async function resolveSeerr(principal) {
  const account = activeAccountKey();
  const inUserAccount = account !== ADMIN_KEY;
  const accountId = inUserAccount ? ensureUserAccountId(account) : INSTALL_ADMIN_ID;
  const actsFor = inUserAccount && !principal.apiKey && !viewsOwnAccount(principal) ? account : "";
  const result = (mode, scope, rest = {}) => ({
    mode, account, actsFor, seerr: null, actor: null, match: null, ...rest,
    connection: crypto.createHash("sha256").update(JSON.stringify([accountId, mode, scope])).digest("hex").slice(0, 32),
  });

  if (!inUserAccount && !isInstallAdminPrincipal(principal)) return result("none", "not-own");
  const { seerr: own } = await loadMediaConfig({ resolveConnections: false });
  if (isUsableSeerr(own)) return result("own", seerrServerKey(own.baseUrl), { seerr: own, actor: KEY_OWNER });
  if (!inUserAccount) return result("none", "");
  const shared = await loadSharedSeerr();
  if (!shared) return result("none", "");
  const match = accountId ? findSeerrMatch(accountId) : null;
  if (match?.state !== "confirmed" || match.serverKey !== seerrServerKey(shared.baseUrl)) return result("unmatched", "");
  return result("shared", match.revision, { seerr: shared, actor: match.seerrUserId, match });
}

/** What the browser may know about it. */
export const publicSeerrAccess = ({ mode, connection, account, actsFor }) => ({ mode, connection, account, actsFor });

/** Whether the page was drawn for the account that is open now. A page that does not say is taken at its word. */
export const isOtherAccount = (access, account) => Boolean(account) && normalizeUserName(account) !== access.account;

/** Checks a write against what the page was showing. A call with an API key has no page, and its key fixes the account. */
export function isStalePage(principal, access, { account, connection } = {}) {
  if (principal.apiKey && account === undefined && connection === undefined) return false;
  return normalizeUserName(account) !== access.account || connection !== access.connection;
}

/** An answer as this person may see it: the state of a shared connection is the administrator's to know. */
export function visibleSeerrFailure(access, answer) {
  if (answer.ok || access.mode !== "shared" || TITLE_CODES.has(answer.code) || MESSAGES[answer.code]) return answer;
  return { ...seerrRefusal("shared_unavailable"), status: answer.status };
}

/**
 * Asks Seerr who it takes the matched user for, and compares the answer with the confirmed account.
 * Returns { ok, account } or a refusal. Only a different or a deleted account breaks the match.
 */
export async function proveMatchedAccount(seerr, match, { fresh = false } = {}) {
  const known = proofs.get(match.revision);
  if (!fresh && known && Date.now() - known.at < PROOF_TTL_MS) return known;
  proofs.delete(match.revision);
  const answer = await callSeerr(seerr, "me", { actor: match.seerrUserId });
  if (!answer.ok) {
    if (answer.code === "refused" && await isDeletedAccount(seerr, match.seerrUserId)) {
      breakSeerrMatch(match);
      return seerrRefusal("unmatched");
    }
    return answer;
  }
  const account = answer.body;
  if (account.id === 1) {
    noteSeerrProxyProblem(seerr.baseUrl);
    return seerrRefusal("shared_unavailable");
  }
  if (account.id !== match.seerrUserId) return seerrRefusal("shared_unavailable");
  clearSeerrProxyProblem(seerr.baseUrl);
  if (!isSameSeerrAccount(match.proof, account)) {
    breakSeerrMatch(match);
    return seerrRefusal("unmatched");
  }
  const proof = { ok: true, account, at: Date.now() };
  if (proofs.size >= 200) proofs.delete(proofs.keys().next().value);
  proofs.set(match.revision, proof);
  return proof;
}

/** Seerr answers 404 for its own database errors too, so the whole list has to lack the account as well. */
export async function isDeletedAccount(seerr, userId) {
  const answer = await callSeerr(seerr, "user", { actor: SYSTEM, userId });
  if (answer.ok || answer.code !== "not_found") return false;
  const list = await listSeerrAccounts(seerr);
  return list.ok && !list.accounts.some((account) => account.id === userId);
}

const KEY_OWNER_RIGHTS = Object.freeze({ id: 1, managesRequests: true, choosesServer: true, movie4k: true, tv4k: true, reportsIssues: true });

/** Who a read is for, as { ok, account }. The answer for a matched user may be a minute old unless `fresh` is set. */
export async function readSeerrAccountFor(access, { fresh = false } = {}) {
  if (access.mode === "own") return { ok: true, account: KEY_OWNER_RIGHTS };
  if (access.mode === "shared") return proveMatchedAccount(access.seerr, access.match, { fresh });
  return seerrRefusal(access.mode === "unmatched" ? "unmatched" : "not_configured");
}

/**
 * The gate in front of every write: { ok, access, account } or a refusal. The page has to show the account that is
 * open, the matched account is proved right now, and nothing may have changed while that was being asked.
 */
export async function authorizeSeerrWrite(principal, page) {
  const access = await resolveSeerr(principal);
  if (isStalePage(principal, access, page)) return seerrRefusal("stale_page");
  if (access.mode === "own") return { ok: true, access, account: KEY_OWNER_RIGHTS };
  if (access.mode === "unmatched") return seerrRefusal("unmatched");
  if (access.mode === "none") return seerrRefusal(access.account === ADMIN_KEY && !isInstallAdminPrincipal(principal) ? "own_account_only" : "not_configured");
  const isStopped = () => readSeerrProxyProblem(access.seerr.baseUrl)?.stopped;
  if (isStopped()) return seerrRefusal("shared_stopped");
  if (!(await settleUnclearWrites(access.seerr))) return seerrRefusal(isStopped() ? "shared_stopped" : "shared_unavailable");
  const proof = await proveMatchedAccount(access.seerr, access.match, { fresh: true });
  if (!proof.ok) return visibleSeerrFailure(access, proof);
  if (isStopped()) return seerrRefusal("shared_stopped");
  if ((await resolveSeerr(principal)).connection !== access.connection) return seerrRefusal("stale_page");
  return { ok: true, access, account: proof.account };
}

function stopSharedWrites(seerr) {
  noteSeerrProxyProblem(seerr.baseUrl, { stopped: true });
  console.warn("[seerr] What a matched user did was recorded under another Seerr account. The proxy in front of Seerr has to forward the X-API-User header.");
}

/** After a write: a refusal when Seerr recorded it under somebody else, else null. `recorded` is who Seerr names. */
export function checkRecordedActor(access, recorded) {
  if (access.mode !== "shared" || recorded === access.actor) return null;
  stopSharedWrites(access.seerr);
  return seerrRefusal("wrong_requester");
}

// Writes for matched users that got no usable answer, so nobody knows yet who Seerr recorded them under.
const unclear = new Map();
// How long Seerr may still be busy with a write that does not show yet.
const UNCLEAR_MS = 60 * 1000;
// Seerr's clock is not Plekt's.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
// What the key owner does on Seerr after this has nothing to do with the write that got no answer.
const latestMoment = (startedAt) => startedAt + UNCLEAR_MS + CLOCK_SLACK_MS;

/** Finds who a request that got no usable answer was filed under. */
export const findRequester = (access, payload, startedAt) => async (seerr) => {
  const title = await callSeerr(seerr, payload.mediaType, { actor: access.actor, mediaId: payload.mediaId });
  return title.ok ? requesterBetween(title.body.mediaInfo, payload, [startedAt - CLOCK_SLACK_MS, latestMoment(startedAt)], [access.actor, 1]) : null;
};

/** Finds who an issue report that got no usable answer was filed under. `known` are the issues the title had before it. */
export const findReporter = (access, { mediaType, mediaId }, payload, known, startedAt) => async (seerr) => {
  const title = await callSeerr(seerr, mediaType, { actor: access.actor, mediaId });
  return title.ok ? reporterOfNew(title.body.mediaInfo, payload, { known, until: latestMoment(startedAt) }, [access.actor, 1]) : null;
};

/** Finds who an approve, decline or retry that got no usable answer was recorded under. `before` is the request as it was. */
export const findChanger = (access, before, action, startedAt) => async (seerr) => {
  const answer = await callSeerr(seerr, "request", { actor: access.actor, requestId: before.id });
  if (!answer.ok) return answer.code === "not_found" ? access.actor : null;
  const isChanged = answer.body.state !== before.state || answer.body.changedBy !== before.changedBy;
  if (!isChanged) return 0;
  // Changed since `before` was read, so only a change that is too late needs to be ruled out.
  return answer.body.changedAt > latestMoment(startedAt) ? access.actor : recordedChanger(access, before, answer.body, action);
};

/** Who Seerr names for a change. Only newer versions of Seerr record a retry, so an unchanged name proves nothing. */
export const recordedChanger = (access, before, after, action) => (
  !after.changedBy || (action === "retry" && after.changedBy === before.changedBy) ? access.actor : after.changedBy
);

/**
 * Looks up on Seerr who the unclear writes belong to. True when none is left to worry about. One found
 * under the key owner stops shared writes. While one is not found, or Seerr cannot be asked, nothing more is sent.
 */
async function settleUnclearWrites(seerr) {
  const waiting = [...unclear.values()].filter((entry) => entry.serverKey === seerrServerKey(seerr.baseUrl));
  const settled = await Promise.all(waiting.map(async (entry) => {
    const recorded = await entry.find(seerr);
    if (recorded === null || (!recorded && Date.now() - entry.startedAt < UNCLEAR_MS)) return false;
    unclear.delete(entry.id);
    if (recorded !== 1) return true;
    stopSharedWrites(seerr);
    return false;
  }));
  return settled.every(Boolean);
}

/** Whether a failed write may still have gone through. Only a refusal by Seerr itself says that it did not. */
export const isUnclear = ({ status }) => status !== 202 && !(status >= 400 && status < 500);

/**
 * After a write that got no usable answer: whether Seerr recorded it under the key owner. `find` looks that up:
 * the account, 0 when the write does not show, or null when Seerr could not be asked. Until it is known, shared writes wait.
 * `before` is the request as it was, for a change to one.
 */
export async function wasMisfiled(access, answer, find, startedAt, before = null) {
  if (access.mode !== "shared" || !isUnclear(answer)) return false;
  const id = crypto.randomUUID();
  unclear.set(id, { id, serverKey: seerrServerKey(access.seerr.baseUrl), find, startedAt, before });
  await settleUnclearWrites(access.seerr);
  return !unclear.has(id) && Boolean(readSeerrProxyProblem(access.seerr.baseUrl)?.stopped);
}

/** The key owner has changed a request here. One that an unclear write left as it was proves that the write never arrived. */
export function settleByKeyOwner(access, before) {
  if (access.mode !== "own" || !before.changedAt) return;
  for (const entry of unclear.values()) {
    if (entry.serverKey === seerrServerKey(access.seerr.baseUrl) && entry.before?.id === before.id && entry.before.state === before.state && entry.before.changedAt === before.changedAt) unclear.delete(entry.id);
  }
}
