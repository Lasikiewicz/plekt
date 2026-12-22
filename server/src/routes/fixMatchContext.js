import { requireAdmin } from "../utils/auth.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { getWatchRecordById } from "../utils/dataRepo.js";
import { buildFixMatchContext } from "../utils/fixMatchContext.js";

export async function handleFixMatchContext(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const url = new URL(req.url, "http://localhost");
  const id = String(url.searchParams.get("id") || "").trim();
  if (!id) return sendJson(res, { error: "id is required" }, 400);

  const record = await getWatchRecordById(id).catch(() => null);
  if (!record) return sendJson(res, { error: "Watch record not found" }, 404);

  const context = await buildFixMatchContext(record);
  return sendJson(res, { ok: true, context }, 200, { "Cache-Control": "no-store" });
}
