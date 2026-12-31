// The next seasons of finished shows, offered on the show page and the Requests page. The request itself goes through
// /api/seerr/request like any other.
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { dismissSeason } from "../utils/seasonDismissals.js";
import { isStalePage, resolveSeerr, seerrRefusal } from "../utils/seerrAccess.js";
import { readQuota } from "../utils/seerrChoices.js";
import { nextSeasonsEnabled, readNextSeasons } from "../utils/seerrNextSeasons.js";
import { sendRefusal } from "./seerr.js";
import { answerPage } from "./seerrOptions.js";

const isId = (value) => Number.isInteger(value) && value > 0;

/** The offers for the open account, or for one show with `mediaId`, and how many season requests it has left. */
export async function handleNextSeasons(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const { mediaId } = req.query;
  const only = mediaId === undefined ? 0 : Number(mediaId);
  if (mediaId !== undefined && !isId(only)) return sendJson(res, { ok: false, error: "mediaId must be a positive integer." }, 400);
  // Turned off means that nothing is worked out and nobody is asked.
  if (!await nextSeasonsEnabled()) return sendJson(res, { ok: true, offers: [], remaining: 0 });
  return answerPage(req, res, principal, async (access) => {
    const found = await readNextSeasons(access, { only });
    return { ok: true, ...found, ...(found.offers.length ? { quota: await readQuota(access, "tv") } : {}) };
  });
}

/** Never offers this season to the open account again. Seerr is not told. */
export async function handleDismissSeason(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const body = await readJson(req);
  if (!isId(body.mediaId) || !isId(body.season)) return sendJson(res, { ok: false, error: "A valid mediaId and season are required." }, 400);
  if (isStalePage(principal, await resolveSeerr(principal), body)) return sendRefusal(res, seerrRefusal("stale_page"));
  dismissSeason({ tmdbId: body.mediaId, season: body.season, title: body.title });
  return sendJson(res, { ok: true });
}
