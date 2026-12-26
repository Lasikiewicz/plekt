import { writeAuditLog } from "../db.js";
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { CompanionError, invalid } from "../utils/companion/errors.js";
import { EpisodesUnavailableError } from "../utils/companion/itemMatcher.js";
import { importProgress } from "../utils/companion/progress.js";
import { approveItems, chooseMatch, dismissItems, reviewList, reviewSummary, showEpisodes } from "../utils/companion/review.js";

// GET /api/companion-review (?summary=1 or ?progress=1), GET /api/companion-review/show and
// POST /api/companion-review/{approve,dismiss,match}: the Companion review page.
// An ordinary signed-in route that follows the active user.
const POST_PATHS = new Set(["companion-review/approve", "companion-review/dismiss", "companion-review/match"]);

function applyAnswer(path, body) {
  switch (path) {
    case "companion-review/approve": return approveItems(body.items);
    case "companion-review/dismiss": return dismissItems(body.ids);
    case "companion-review/match": return chooseMatch(body);
    default: return null;
  }
}

async function answer(req, res, path, principal) {
  if (req.method === "GET" && path === "companion-review") {
    if (req.query?.progress === "1") return { progress: importProgress() };
    return req.query?.summary === "1" ? reviewSummary() : reviewList();
  }
  if (req.method === "GET" && path === "companion-review/show") return showEpisodes(req.query?.tmdbId, { title: String(req.query?.title || "") });
  if (req.method !== "POST" || !POST_PATHS.has(path)) return null;
  const body = await readJson(req).catch(() => null);
  if (!body || typeof body !== "object") throw invalid("Invalid JSON body");
  const result = await applyAnswer(path, body);
  const { skipped, ...counts } = result;
  writeAuditLog(`companion_review.${path.split("/")[1]}`, { ip: req.ip || req.socket?.remoteAddress, detail: { ...counts, skipped: skipped?.length, by: principal.loginUsername } });
  return result;
}

export async function handleCompanionReview(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return undefined;
  try {
    const result = await answer(req, res, path, principal);
    return result ? sendJson(res, { ok: true, ...result }, 200, { "Cache-Control": "no-store" }) : methodNotAllowed(res);
  } catch (error) {
    if (error instanceof CompanionError) return sendJson(res, { error: error.message, code: error.code }, error.status);
    // A 5xx answer never carries its message, so a metadata service that did not answer is a 424.
    if (error instanceof EpisodesUnavailableError) return sendJson(res, { error: "This show's episodes could not be loaded. Try again later.", code: "EPISODES_UNAVAILABLE" }, 424);
    if (error?.status || error?.code) return sendJson(res, { error: `The title could not be looked up: ${error.message}`, code: "METADATA_UNAVAILABLE" }, 424);
    throw error;
  }
}
