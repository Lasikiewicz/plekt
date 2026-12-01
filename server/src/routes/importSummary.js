// The signed-in user's one-time history import summary, for the dismissible
// Dashboard card ("Add users from your server"). Counts only; the import itself
// lives in utils/userHistoryImport.js.
//
// GET  dashboard/import-summary          -> { summary: null | { status, startedAt, completedAt,
//        backupFailed, dismissed, providers: { emby|jellyfin|plex: { status, imported, skipped, failed, ambiguous?, code? } } } }
// POST dashboard/import-summary/dismiss  -> { ok, summary }
import { isSameOrigin, requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson } from "../utils/http.js";
import { dismissImportSummary, loadImportSummary } from "../utils/userHistoryImport.js";

export function isImportSummaryPath(path) {
  return path === "dashboard/import-summary" || path === "dashboard/import-summary/dismiss";
}

export async function handleImportSummary(req, res, path) {
  if (!(await requireAdmin(req, res))) return;
  if (path === "dashboard/import-summary") {
    if (req.method !== "GET") return methodNotAllowed(res);
    return sendJson(res, { summary: loadImportSummary() }, 200, { "Cache-Control": "no-store" });
  }
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!isSameOrigin(req)) return sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED" }, 403);
  return sendJson(res, { ok: true, summary: dismissImportSummary() });
}
