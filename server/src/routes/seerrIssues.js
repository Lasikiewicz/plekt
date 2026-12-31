// Reporting a problem with a title to Seerr. Which Seerr is told, and as whom, is decided in utils/seerrAccess.js.
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { invalidateSeerrMediaStatus } from "../utils/mediaAppLinks.js";
import { authorizeSeerrWrite, checkRecordedActor, findReporter, isUnclear, seerrRefusal, visibleSeerrFailure, wasMisfiled } from "../utils/seerrAccess.js";
import { ISSUE_TYPES, callSeerr, isReportable, issueIds, reporterId } from "../utils/seerrClient.js";
import { hasOwnNumbering } from "../utils/seerrNextSeasons.js";
import { readWrite, sendRefusal } from "./seerr.js";

const MAX_MESSAGE = 2000;
const UNSURE = " The report may still have arrived, so check Seerr before you send it again.";

/** What the report is about, or null for a season or episode that cannot be one. Both are null for the whole title. */
function readPlace(mediaType, { season = null, episode = null }) {
  if (season === null) return episode === null ? { season, episode } : null;
  if (mediaType !== "tv" || !Number.isInteger(season) || season < 0) return null;
  return episode === null || (Number.isInteger(episode) && episode > 0) ? { season, episode } : null;
}

/**
 * How Seerr is told the place. It reads a 0 as "all of them", so the specials have no number of their own there. They,
 * and a season or episode Seerr does not list under the same number, are named in the message instead.
 */
function describePlace({ season, episode }, { seasons, externalIds }, message) {
  if (season === null) return { problemSeason: 0, problemEpisode: 0, message };
  const listed = (Array.isArray(seasons) ? seasons : []).find((entry) => entry?.seasonNumber === season);
  const isSame = season > 0 && listed && (episode === null || episode <= Number(listed.episodeCount)) && !hasOwnNumbering(externalIds?.tvdbId);
  if (isSame) return { problemSeason: season, problemEpisode: episode ?? 0, message };
  const place = `${season === 0 ? "Specials" : `Season ${season}`}${episode === null ? "" : `, episode ${episode}`}`;
  return { problemSeason: 0, problemEpisode: 0, message: `${place}: ${message}` };
}

export async function handleSeerrIssue(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const write = await readWrite(req, res, principal);
  if (!write) return;
  const { account, body, mediaType, mediaId } = write;
  const issueType = Object.hasOwn(ISSUE_TYPES, String(body.issueType)) ? ISSUE_TYPES[body.issueType] : 0;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const place = readPlace(mediaType, body);
  if (!issueType || !place) return sendJson(res, { ok: false, error: "A valid issueType is required, and season and episode must be numbers of this show." }, 400);
  if (!message || message.length > MAX_MESSAGE) return sendJson(res, { ok: false, error: `Say what is wrong, in ${MAX_MESSAGE} characters at most.` }, 400);
  if (!account.reportsIssues) return sendRefusal(res, seerrRefusal("not_reporter"));

  // Seerr files a report under its own number for the title. That one is read here and never taken from the page.
  const title = await callSeerr(write.access.seerr, mediaType, { actor: write.access.actor, mediaId });
  if (!title.ok) return sendRefusal(res, visibleSeerrFailure(write.access, title));
  const { mediaInfo } = title.body;
  if (!isReportable(mediaInfo, { mediaType, mediaId })) {
    invalidateSeerrMediaStatus(mediaType, mediaId);
    return sendRefusal(res, seerrRefusal("no_record"));
  }
  // That took a while, so who reports is checked once more, right before the report goes out.
  const allowed = await authorizeSeerrWrite(principal, body);
  if (!allowed.ok) return sendRefusal(res, allowed);
  if (!allowed.account.reportsIssues) return sendRefusal(res, seerrRefusal("not_reporter"));

  const { access } = allowed;
  const payload = { issueType, mediaId: mediaInfo.id, ...describePlace(place, title.body, message) };
  const startedAt = Date.now();
  const answer = await callSeerr(access.seerr, "createIssue", { actor: access.actor, payload });
  if (!answer.ok) {
    if (await wasMisfiled(access, answer, findReporter(access, { mediaType, mediaId }, payload, issueIds(mediaInfo), startedAt), startedAt)) return sendRefusal(res, seerrRefusal("wrong_requester"));
    return isUnclear(answer) ? sendRefusal(res, visibleSeerrFailure(access, answer), UNSURE, { unsure: true }) : sendRefusal(res, visibleSeerrFailure(access, answer));
  }
  const misfiled = checkRecordedActor(access, reporterId(answer.body));
  return misfiled ? sendRefusal(res, misfiled) : sendJson(res, { ok: true, issueId: answer.body.id });
}
