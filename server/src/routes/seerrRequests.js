// The Requests page: the open account's own requests on Seerr and, for a request manager, everybody's.
// Which Seerr is asked, and as whom, is decided in utils/seerrAccess.js.
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { invalidateSeerrMediaStatus } from "../utils/mediaAppLinks.js";
import { readJson } from "../utils/requestBody.js";
import {
  authorizeSeerrWrite, checkRecordedActor, findChanger, isOtherAccount, isUnclear, publicSeerrAccess, readSeerrAccountFor, recordedChanger, resolveSeerr,
  seerrRefusal, settleByKeyOwner, visibleSeerrFailure, wasMisfiled,
} from "../utils/seerrAccess.js";
import { callSeerr } from "../utils/seerrClient.js";
import { getCachedTmdbDetails } from "../utils/tmdbGateway.js";
import { sendRefusal } from "./seerr.js";

const FILTERS = ["pending", "approved", "failed", "declined", "completed", "all"];
const PAGE_ROWS = 20;
// Seerr cannot filter on declined, so those are picked out of larger pages of everything.
const SIFTED_PAGE_ROWS = 100;
const MAX_PAGES = 5;
const READ_MS = 20 * 1000;
// The state a request has to be in. Seerr would also approve a declined one, and let a manager delete any.
const ACTIONS = { cancel: "pending", approve: "pending", decline: "pending", retry: "failed" };

/** One request as the browser gets it. Who asked is named only in a manager's list of everybody's requests. */
function publicRequest(request, account, everyone) {
  const { id, state, mediaType, tmdbId, is4k, seasons, downloading, requestedAt, requester } = request;
  const details = tmdbId ? getCachedTmdbDetails({ mediaType, tmdbId: String(tmdbId) }) || {} : {};
  const actions = state === "pending" ? (everyone ? ["approve", "decline"] : ["cancel"]) : state === "failed" && account.managesRequests ? ["retry"] : [];
  return {
    id, state, mediaType, tmdbId, is4k, seasons, downloading, requestedAt, actions,
    title: String(details.title || details.name || ""),
    year: String(details.release_date || details.first_air_date || "").slice(0, 4),
    posterPath: String(details.poster_path || ""),
    ...(everyone ? { requester: requester.name } : {}),
  };
}

/**
 * The next rows from `skip` on, which counts Seerr's rows, not the ones kept here. `next` is where to go on, or null at
 * the end. Pages without a row to keep are passed over, up to a limit.
 */
async function readRequests({ seerr, actor }, account, { everyone, filter, skip }) {
  const isSifted = filter === "declined";
  const startedAt = Date.now();
  let requests = [];
  let next = skip;
  let total = 0;
  const silent = new Set();
  for (let page = 0; page < MAX_PAGES && !requests.length && next !== null && Date.now() - startedAt < READ_MS; page += 1) {
    const answer = await callSeerr(seerr, "requests", {
      actor, skip: next, take: isSifted ? SIFTED_PAGE_ROWS : PAGE_ROWS, filter: isSifted ? "all" : filter, requestedBy: everyone ? 0 : account.id,
    });
    if (!answer.ok) return answer.code === "timed_out" ? seerrRefusal("list_timed_out") : answer;
    const rows = answer.body.requests;
    for (const service of answer.body.silent) silent.add(service);
    requests = rows.filter((request) => (everyone || request.requester.id === account.id) && (filter === "all" || request.state === filter));
    total = answer.body.total;
    next = rows.length && next + rows.length < total ? next + rows.length : null;
  }
  return { ok: true, requests, next, total, silent: [...silent] };
}

/** `scope` mine or all. All needs the manage permission. A filter is only used there. */
export async function handleSeerrRequests(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  let access = await resolveSeerr(principal);
  if (isOtherAccount(access, req.query?.account)) return sendRefusal(res, seerrRefusal("stale_page"));
  const refuse = async (answer, rest = {}) => {
    const { code, error } = visibleSeerrFailure(access, answer);
    // The match can have turned out to be broken while Seerr was asked.
    if (code === "unmatched") access = await resolveSeerr(principal);
    return sendRefusal(res, { code, error }, "", { ...rest, seerr: publicSeerrAccess(access) });
  };
  const everyone = req.query?.scope === "all";
  const who = await readSeerrAccountFor(access, { fresh: everyone });
  if (!who.ok) return refuse(who);
  const { account } = who;
  if (everyone && !account.managesRequests) return refuse(seerrRefusal("not_manager"), { managesRequests: false });

  const filter = everyone && FILTERS.includes(req.query.filter) ? req.query.filter : "all";
  const skip = Math.max(0, Math.trunc(Number(req.query?.skip)) || 0);
  const list = await readRequests(access, account, { everyone, filter, skip });
  // Seerr can take a while, and the match or the connection may have been changed or taken away meanwhile.
  const now = await resolveSeerr(principal);
  if (now.connection !== access.connection) {
    access = now;
    return refuse(seerrRefusal("stale_page"));
  }
  if (!list.ok) return refuse(list);
  return sendJson(res, {
    ...list,
    requests: list.requests.map((request) => publicRequest(request, account, everyone)),
    managesRequests: account.managesRequests,
    seerr: publicSeerrAccess(access),
  });
}

/** Cancels, approves, declines or retries one request, if it is still in the state that needs. */
export async function handleSeerrRequestAction(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const body = await readJson(req);
  const { action, requestId } = body;
  if (!Object.hasOwn(ACTIONS, String(action)) || !Number.isInteger(requestId) || requestId <= 0) {
    return sendJson(res, { ok: false, error: "A valid action and requestId are required." }, 400);
  }

  const allowed = await authorizeSeerrWrite(principal, body);
  if (!allowed.ok) return sendRefusal(res, allowed);
  const { access, account } = allowed;
  if (action !== "cancel" && !account.managesRequests) return sendRefusal(res, seerrRefusal("not_manager"));
  const { seerr, actor } = access;
  const read = () => callSeerr(seerr, "request", { actor, requestId });
  // The row as it is now goes along, so the page can show it. No answer about it leaves the row alone.
  const asRow = (request) => ({ request: publicRequest(request, account, body.scope === "all" && account.managesRequests) });
  const refuseChanged = (now) => {
    if (now.ok) return sendRefusal(res, seerrRefusal("request_changed"), "", asRow(now.body));
    return now.code === "not_found" ? sendRefusal(res, seerrRefusal("request_gone"), "", { removed: true }) : sendRefusal(res, seerrRefusal("request_changed"));
  };

  const current = await read();
  if (!current.ok) return current.code === "not_found" ? refuseChanged(current) : sendRefusal(res, visibleSeerrFailure(access, current));
  const before = current.body;
  if (action === "cancel" && before.requester.id !== account.id) return sendRefusal(res, seerrRefusal("not_own_request"));
  if (before.state !== ACTIONS[action]) {
    invalidateSeerrMediaStatus(before.mediaType, before.tmdbId);
    return refuseChanged(current);
  }

  const startedAt = Date.now();
  const answer = await callSeerr(seerr, action === "cancel" ? "cancelRequest" : "changeRequest", { actor, requestId, action });
  invalidateSeerrMediaStatus(before.mediaType, before.tmdbId);
  if (!answer.ok) {
    if (["request_changed", "not_found"].includes(answer.code)) return refuseChanged(await read());
    if (action !== "cancel" && await wasMisfiled(access, answer, findChanger(access, before, action, startedAt), startedAt, before)) return sendRefusal(res, seerrRefusal("wrong_requester"));
    return sendRefusal(res, visibleSeerrFailure(access, answer), isUnclear(answer) ? " It may still have gone through, so refresh the list before you try again." : "");
  }
  if (action === "cancel") return sendJson(res, { ok: true, removed: true });
  settleByKeyOwner(access, before);
  const row = asRow({ ...before, state: answer.body.state });
  const misfiled = checkRecordedActor(access, recordedChanger(access, before, answer.body, action));
  return misfiled ? sendRefusal(res, misfiled, "", row) : sendJson(res, { ok: true, ...row });
}
