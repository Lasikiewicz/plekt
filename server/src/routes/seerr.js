// Requesting on Seerr. Which Seerr is asked, and as whom, is decided in utils/seerrAccess.js.
import { requireAdmin } from "../utils/auth.js";
import { recordConnectionCheck, storedConnectionCheck } from "../utils/connectionCheckStore.js";
import { runConnectionCheck } from "../utils/connectionChecks.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { handleSeerrMediaStatus as serveSeerrMediaStatus, invalidateSeerrMediaStatus } from "../utils/mediaAppLinks.js";
import { readJson } from "../utils/requestBody.js";
import {
  authorizeSeerrWrite, checkRecordedActor, findRequester, isOtherAccount, publicSeerrAccess, readSeerrAccountFor, resolveSeerr, seerrRefusal, visibleSeerrFailure, wasMisfiled,
} from "../utils/seerrAccess.js";
import { checkChoices } from "../utils/seerrChoices.js";
import { acceptedSeasons, callSeerr, createdRequestState, failedRequestIds, requesterId, seerr4kSupport, seerrTakesSpecials } from "../utils/seerrClient.js";

// Refusals answer 200 with ok: false, because the message of a 5xx answer is always hidden.
export const sendRefusal = (res, { code, error }, note = "", rest = {}) => sendJson(res, { ok: false, code, error: `${error}${note}`, ...rest });

/** Which Seerr the open account uses, whether it answers, and whether this account may ask for 4K. */
export async function handleSeerrStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  let access = await resolveSeerr(principal);
  if (isOtherAccount(access, req.query?.account)) return sendRefusal(res, seerrRefusal("stale_page"));
  const configured = ["own", "shared"].includes(access.mode);
  const answer = (body) => sendJson(res, { ...body, configured, seerr: publicSeerrAccess(access) });
  if (!configured) {
    const { code, error } = seerrRefusal(access.mode === "unmatched" ? "unmatched" : "not_configured");
    return answer({ ok: false, code, error });
  }
  if (access.mode === "shared") {
    const who = await readSeerrAccountFor(access, { fresh: true });
    if (!who.ok) {
      const { code, error } = visibleSeerrFailure(access, who);
      access = await resolveSeerr(principal);
      return answer({ ok: false, code, error });
    }
    const support = await seerr4kSupport(access.seerr);
    return answer({ ok: true, capabilities: { movie4k: support.movie4k && who.account.movie4k, tv4k: support.tv4k && who.account.tv4k } });
  }
  const { ok, code, error, capabilities } = await runConnectionCheck("seerr", access.seerr);
  if (!ok) return answer({ ok: false, code, error });
  // This runs when pages load, so a Seerr that is back stops showing as not working.
  if (storedConnectionCheck("seerr", access.seerr)?.ok === false) recordConnectionCheck("seerr", access.seerr, { ok: true });
  return answer({ ok: true, capabilities });
}

/** One title: what the media servers have of it and, with a Seerr to ask, what is requested. */
export async function handleSeerrMediaStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return serveSeerrMediaStatus(req, res);
}

// The title a request or retry is about and who it goes out as, or null after the refusal has been sent.
export async function readWrite(req, res, principal) {
  const body = await readJson(req);
  const mediaType = String(body.mediaType || "").trim().toLowerCase();
  const mediaId = Number(body.mediaId);
  if (!["movie", "tv"].includes(mediaType) || !Number.isInteger(mediaId) || mediaId <= 0) {
    sendJson(res, { ok: false, error: "Valid mediaType ('movie' or 'tv') and positive integer mediaId are required." }, 400);
    return null;
  }
  const allowed = await authorizeSeerrWrite(principal, body);
  if (!allowed.ok) return sendRefusal(res, allowed), null;
  return { access: allowed.access, account: allowed.account, body, mediaType, mediaId };
}

// Season 0 is the specials, so an empty or odd value must not read as a 0.
const readSeasons = (seasons) => [...new Set((Array.isArray(seasons) ? seasons : [])
  .filter((season) => typeof season === "number" || (typeof season === "string" && /^\d+$/.test(season)))
  .map(Number).filter((season) => Number.isInteger(season) && season >= 0))].sort((a, b) => a - b);

/**
 * Asks Seerr about the parts of a request it would take or drop without a word: specials, and what was chosen under
 * Advanced. Returns { ok, write, fields, ignored } or a refusal. `ignored` says that this account may not choose.
 */
async function checkRequest(principal, write, payload) {
  const { access, account, body } = write;
  const { choices } = body;
  const isChosen = choices !== undefined && choices !== null;
  const mayChoose = isChosen && account.choosesServer;
  const hasSpecials = Boolean(payload.seasons?.includes(0));
  if (!mayChoose && !hasSpecials) return { ok: true, write, fields: {}, ignored: isChosen };
  if (mayChoose && typeof choices !== "object") return seerrRefusal("choice_not_offered");

  const [specials, checked] = await Promise.all([hasSpecials ? seerrTakesSpecials(access.seerr) : true, mayChoose ? checkChoices(access, payload, choices) : { ok: true, fields: {} }]);
  if (specials !== true) return seerrRefusal("specials_off");
  if (!checked.ok) return checked;
  // That took a while, so who asks and what they may do is checked once more, right before the request goes out.
  const allowed = await authorizeSeerrWrite(principal, body);
  if (!allowed.ok) return allowed;
  const mayStill = allowed.account.choosesServer;
  return { ok: true, write: { ...write, ...allowed }, fields: mayStill ? checked.fields : {}, ignored: isChosen && !mayStill };
}

const unsureNote = ({ code }) => (["timed_out", "check_failed", "shared_unavailable"].includes(code) ? " The request may still have arrived, so check Seerr before you try again." : "");

export async function handleSeerrRequest(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const write = await readWrite(req, res, principal);
  if (!write) return;
  const { body, mediaType, mediaId } = write;

  // Overseerr finds an earlier request for the same title only when the quality is spelled out.
  const payload = { mediaType, mediaId, is4k: body.is4k === true };
  if (mediaType === "tv") {
    payload.seasons = readSeasons(body.seasons);
    // Seerr reads a missing list as every season, so a show is never asked for without one.
    if (!payload.seasons.length) return sendJson(res, { ok: false, code: "no_seasons", error: "Choose at least one season to request." }, 400);
  }
  const checked = await checkRequest(principal, write, payload);
  if (!checked.ok) return sendRefusal(res, checked);
  const { access } = checked.write;
  Object.assign(payload, checked.fields);

  const startedAt = Date.now();
  const answer = await callSeerr(access.seerr, "createRequest", { actor: access.actor, payload });
  // A refusal can mean the status on screen is out of date, and a request that got no answer may
  // still have arrived, so the next status check always asks again.
  invalidateSeerrMediaStatus(mediaType, mediaId);
  if (!answer.ok) {
    if (await wasMisfiled(access, answer, findRequester(access, payload, startedAt), startedAt)) return sendRefusal(res, seerrRefusal("wrong_requester"));
    const shown = visibleSeerrFailure(access, answer);
    return sendRefusal(res, shown, unsureNote(answer) || unsureNote(shown));
  }
  const misfiled = checkRecordedActor(access, requesterId(answer.body));
  if (misfiled) return sendRefusal(res, misfiled);
  const accepted = mediaType === "tv" ? acceptedSeasons(answer.body) : null;
  // Seerr falls back to its own settings without a word when it does not take the server.
  const choicesIgnored = checked.ignored || (payload.serverId !== undefined && answer.body.serverId !== payload.serverId);
  return sendJson(res, {
    ok: true,
    requestId: answer.body.id,
    state: createdRequestState(answer.body),
    ...(choicesIgnored ? { choicesIgnored } : {}),
    ...(accepted ? { seasons: accepted, refusedSeasons: payload.seasons.filter((season) => !accepted.includes(season)) } : {}),
  });
}

// Sends a title's failed requests on again. Seerr would also approve a declined request this way, so
// they are read from Seerr first and only the failed ones are retried.
export async function handleSeerrRetry(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const write = await readWrite(req, res, principal);
  if (!write) return;
  const { access, account, body, mediaType, mediaId } = write;
  if (!account.managesRequests) return sendRefusal(res, seerrRefusal("no_permission"));
  // Left out for all of the title. 0 is the specials, so a value that is no season must not turn into either.
  const season = body.season ?? null;
  if (season !== null && !(Number.isInteger(season) && season >= 0)) return sendJson(res, { ok: false, error: "season must be a season number. Leave it out for all of the title." }, 400);

  const [title, specials] = await Promise.all([
    callSeerr(access.seerr, mediaType, { actor: access.actor, mediaId }),
    season === 0 ? seerrTakesSpecials(access.seerr) : true,
  ]);
  if (!title.ok) return sendRefusal(res, visibleSeerrFailure(access, title));
  if (specials !== true) return sendRefusal(res, seerrRefusal("specials_off"));
  const ids = failedRequestIds(title.body.mediaInfo, { is4k: body.is4k === true, season });
  let answer = seerrRefusal("nothing_to_retry");
  for (const [index, requestId] of ids.entries()) {
    // Each retry is a write of its own, and the account can change between two of them.
    const allowed = index ? await authorizeSeerrWrite(principal, body) : { ok: true, access, account };
    if (allowed.ok && !allowed.account.managesRequests) answer = seerrRefusal("no_permission");
    else answer = allowed.ok ? await callSeerr(allowed.access.seerr, "changeRequest", { actor: allowed.access.actor, requestId, action: "retry" }) : allowed;
    if (!answer.ok) break;
  }
  invalidateSeerrMediaStatus(mediaType, mediaId);
  if (!answer.ok) {
    const shown = visibleSeerrFailure(access, answer);
    return sendRefusal(res, shown, unsureNote(answer) || unsureNote(shown));
  }
  return sendJson(res, { ok: true, retried: ids.length });
}
