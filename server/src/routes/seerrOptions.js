// What the pages read before somebody requests: the states for the watchlist cards, and what the request dialog
// can offer the open account. Which Seerr is asked, and as whom, is decided in utils/seerrAccess.js.
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { isStalePage, publicSeerrAccess, readSeerrAccountFor, resolveSeerr, seerrRefusal, visibleSeerrFailure } from "../utils/seerrAccess.js";
import { readRequestOptions, readServerChoices } from "../utils/seerrChoices.js";
import { parseTitles, readTitleStates } from "../utils/seerrTitleStates.js";
import { sendRefusal } from "./seerr.js";

const badRequest = (res, error) => sendJson(res, { ok: false, error }, 400);

function readTarget({ mediaType, mediaId, is4k }) {
  const id = Number(mediaId);
  return ["movie", "tv"].includes(mediaType) && Number.isInteger(id) && id > 0 ? { mediaType, mediaId: id, is4k: is4k === "true" } : null;
}

/**
 * Asks Seerr with `read(access, account)` for the account and connection the page shows, and sends the answer unless
 * either has changed meanwhile. A failure says which connection is in use now.
 */
export async function answerPage(req, res, principal, read, { fresh = false } = {}) {
  let access = await resolveSeerr(principal);
  const refuse = async (answer) => {
    const { code, error } = visibleSeerrFailure(access, answer);
    access = await resolveSeerr(principal);
    return sendRefusal(res, { code, error }, "", { seerr: publicSeerrAccess(access) });
  };
  if (isStalePage(principal, access, req.query)) return refuse(seerrRefusal("stale_page"));
  const who = await readSeerrAccountFor(access, { fresh });
  if (!who.ok) return refuse(who);
  const answer = await read(access, who.account);
  if ((await resolveSeerr(principal)).connection !== access.connection) return refuse(seerrRefusal("stale_page"));
  return answer.ok ? sendJson(res, { ...answer, seerr: publicSeerrAccess(access) }) : refuse(answer);
}

/** The request limit, the servers to choose from, and whether Seerr takes specials. */
export async function handleSeerrRequestOptions(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const target = readTarget(req.query);
  if (!target) return badRequest(res, "Valid mediaType ('movie' or 'tv') and positive integer mediaId are required.");
  return answerPage(req, res, principal, async (access, account) => ({ ok: true, ...await readRequestOptions(access, account, target) }), { fresh: true });
}

/** The profiles, folders and tags of one server, only for an account that may choose. */
export async function handleSeerrServerChoices(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const target = readTarget(req.query);
  const serverId = /^\d{1,9}$/.test(String(req.query.serverId)) ? Number(req.query.serverId) : -1;
  if (!target || serverId < 0) return badRequest(res, "Valid mediaType ('movie' or 'tv'), mediaId and serverId are required.");
  return answerPage(req, res, principal, (access, account) => (
    account.choosesServer ? readServerChoices(access, { ...target, serverId }) : seerrRefusal("no_permission")
  ), { fresh: true });
}

/** What is requested of up to 20 titles, as Seerr knows it. The media servers are not asked. */
export async function handleSeerrTitleStates(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const titles = parseTitles(req.query.titles);
  if (!titles) return badRequest(res, "A list of up to 20 titles such as movie:603,tv:1399 is required.");
  return answerPage(req, res, principal, async (access, account) => {
    const { titles: states, failure } = await readTitleStates(access, account, titles);
    // Without Seerr there is nothing to say. What it did answer is kept for the next try.
    return failure || { ok: true, titles: states };
  });
}
