import { writeAuditLog } from "../db.js";
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { CompanionError } from "../utils/companion/errors.js";
import { companionServices } from "../utils/companion/observations.js";
import { createCompanionToken, listCompanionTokens, revokeCompanionToken } from "../utils/companion/tokens.js";

// GET/POST /api/companion-tokens and DELETE /api/companion-tokens/:id: the
// Settings card. An ordinary signed-in route that follows the active user, so
// everyone manages only their own browsers.
export async function handleCompanionTokens(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return undefined;
  const id = path.split("/")[1] || "";
  const audit = (action, browser) => writeAuditLog(action, {
    ip: req.ip || req.socket?.remoteAddress,
    detail: { id: browser.id, label: browser.label, by: principal.loginUsername },
  });

  if (!id && req.method === "GET") {
    return sendJson(res, { ok: true, browsers: listCompanionTokens(), services: companionServices() });
  }
  if (!id && req.method === "POST") {
    try {
      const created = createCompanionToken((await readJson(req))?.label);
      audit("companion_token.created", created.browser);
      // The only time the token leaves the server.
      return sendJson(res, { ok: true, ...created }, 201, { "Cache-Control": "no-store" });
    } catch (error) {
      if (!(error instanceof CompanionError)) throw error;
      return sendJson(res, { error: error.message, code: error.code }, error.status);
    }
  }
  if (id && req.method === "DELETE") {
    const revoked = revokeCompanionToken(id);
    if (!revoked) return sendJson(res, { error: "That browser is no longer connected.", code: "NOT_FOUND" }, 404);
    audit("companion_token.revoked", revoked);
    return sendJson(res, { ok: true });
  }
  return methodNotAllowed(res);
}
