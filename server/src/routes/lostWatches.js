// Settings, Tools, Check my library: "Watches removed by mistake" (bug 191).
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { isAuthoritativeRestoreActive } from "../utils/configStore.js";
import { listLostWatches, restoreLostWatches } from "../utils/lostWatches.js";

export async function handleLostWatches(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return sendJson(res, listLostWatches(), 200, { "Cache-Control": "no-store" });
}

export async function handleLostWatchRestore(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const ids = (await readJson(req))?.ids;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string")) {
    return sendJson(res, { error: "ids must be a list of removed watch ids" }, 400);
  }
  if (isAuthoritativeRestoreActive()) return sendJson(res, { error: "A backup is being restored. Try again when it has finished." }, 409);
  return sendJson(res, await restoreLostWatches(ids));
}
