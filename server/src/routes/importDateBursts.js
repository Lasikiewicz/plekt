// Dashboard card for watches dated only the day they were imported (see utils/importDateBursts.js).
//
// GET  dashboard/import-date-bursts         -> { bursts: [{ id, source, day, count, movies, episodes, sample }] }
// POST dashboard/import-date-bursts/redate  -> { ok, updated, skipped, backup }   body: { id, mode: release_date | neighbour_episode }
import { isSameOrigin, requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { writeAuditLog } from "../db.js";
import { listImportDateBursts, redateImportBurst } from "../utils/importDateBursts.js";

export function isImportDateBurstPath(path) {
  return path === "dashboard/import-date-bursts" || path === "dashboard/import-date-bursts/redate";
}

export async function handleImportDateBursts(req, res, path) {
  if (!(await requireAdmin(req, res))) return;
  if (path === "dashboard/import-date-bursts") {
    if (req.method !== "GET") return methodNotAllowed(res);
    return sendJson(res, { bursts: listImportDateBursts() }, 200, { "Cache-Control": "no-store" });
  }
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!isSameOrigin(req)) return sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED" }, 403);
  const body = await readJson(req).catch(() => ({}));
  const id = String(body.id || "");
  const result = await redateImportBurst({ id, mode: String(body.mode || "") }).catch((error) => ({ ok: false, status: 500, error: error.message }));
  if (!result.ok) return sendJson(res, { error: result.error }, result.status || 500);
  writeAuditLog("history.import_dates_redated", { ip: req.ip || req.socket?.remoteAddress, detail: { burst: id, mode: body.mode, updated: result.updated, skipped: result.skipped, backup: result.backup } });
  return sendJson(res, result, 200, { "Cache-Control": "no-store" });
}
