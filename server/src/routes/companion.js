import { writeAuditLog } from "../db.js";
import { sendJson } from "../utils/http.js";
import { checkRateLimit } from "../utils/rateLimit.js";
import { readJson } from "../utils/requestBody.js";
import { COMPANION_CONTRACT, COMPANION_MIN_EXTENSION_VERSION, parseFirstSync, parseUpload } from "../utils/companion/contract.js";
import { CompanionError, invalid } from "../utils/companion/errors.js";
import { applyCompanionFirstSync, companionStatus, storeCompanionUpload } from "../utils/companion/observations.js";
import { COMPANION_BODY_LIMIT_BYTES } from "../utils/companion/paths.js";
import { assertNoRestoreForCompanion } from "../utils/companion/restoreGate.js";
import { bearerToken, findCompanionToken, touchCompanionToken } from "../utils/companion/tokens.js";

// POST /api/companion/watches, POST /api/companion/first-sync and
// GET /api/companion/status: what the Plekt Companion extension calls. A
// Companion token is the only accepted sign-in. Cookies are never read here.
const REQUEST_LIMIT = { max: 120, windowMs: 60_000 };
const FAILED_TOKEN_LIMIT = { max: 10, windowMs: 15 * 60_000 };
const METHODS = { "companion/watches": "POST", "companion/first-sync": "POST", "companion/status": "GET" };

const tooFast = (retryAfterSeconds) => new CompanionError(429, "RATE_LIMITED", "Too many requests. Try again later.", { retryAfterSeconds });

function requireCompanionToken(req, path) {
  const presented = bearerToken(req);
  const token = findCompanionToken(presented);
  if (token) {
    if (!checkRateLimit(`companion:${token.id}`, REQUEST_LIMIT)) throw tooFast(60);
    return token;
  }
  // Only failures count here, so one browser with an old token cannot lock out others behind the same address.
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (!checkRateLimit(`companion-refused:${ip}`, FAILED_TOKEN_LIMIT)) throw tooFast(900);
  writeAuditLog("companion_token.refused", { ip, detail: { route: path, reason: presented ? "unknown or revoked" : "missing" } });
  throw new CompanionError(401, "COMPANION_TOKEN_INVALID", "This browser is not connected to Plekt");
}

async function readBody(req) {
  const body = req.body;
  if (Buffer.isBuffer(body) && body.byteLength > COMPANION_BODY_LIMIT_BYTES) {
    throw new CompanionError(413, "COMPANION_TOO_LARGE", "Send fewer items at a time");
  }
  return readJson(req).catch(() => { throw invalid("Invalid JSON body"); });
}

async function respond(req, path, token) {
  if (path === "companion/status") {
    assertNoRestoreForCompanion();
    touchCompanionToken(token.id);
    return { contract: COMPANION_CONTRACT, minimumExtensionVersion: COMPANION_MIN_EXTENSION_VERSION, serverTime: Date.now(), ...companionStatus() };
  }
  const body = await readBody(req);
  if (path === "companion/first-sync") return applyCompanionFirstSync(parseFirstSync(body), token);
  return { results: storeCompanionUpload(parseUpload(body), token) };
}

export async function handleCompanion(req, res, path) {
  try {
    if (req.method !== METHODS[path]) throw new CompanionError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    const token = requireCompanionToken(req, path);
    return sendJson(res, { ok: true, ...(await respond(req, path, token)) });
  } catch (error) {
    if (!(error instanceof CompanionError)) throw error;
    const headers = error.extra.retryAfterSeconds ? { "Retry-After": String(error.extra.retryAfterSeconds) } : {};
    return sendJson(res, { error: error.message, code: error.code, ...error.extra }, error.status, headers);
  }
}
