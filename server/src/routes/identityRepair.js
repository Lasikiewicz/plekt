import { requireInstallAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { db, writeAuditLog } from "../db.js";
import { applyIdentityRepair } from "../utils/identityRepair.js";
import { getIdentityRepairState, runIdentityRepairScan } from "../utils/identityRepairScan.js";

// Settings -> Tools -> Database repairs -> Repair Remake Film Identities.
//   GET  /api/movie-identity-repair         stored scan (from the upgrade) and last apply
//   POST /api/movie-identity-repair/scan    rescan (read-only) and store the result
//   POST /api/movie-identity-repair/apply   back up, then merge "mergeable" rows only
// Local database only: no provider client is called from here.
export async function handleIdentityRepair(req, res, path) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireInstallAdmin(req, res))) return;
  const ip = req.ip || req.socket?.remoteAddress;
  try {
    if (path === "movie-identity-repair") {
      if (req.method !== "GET") return methodNotAllowed(res);
      let state = getIdentityRepairState({ database: db });
      if (!state.scan) {
        runIdentityRepairScan({ database: db });
        state = getIdentityRepairState({ database: db });
      }
      return sendJson(res, { ok: true, ...state }, 200, { "Cache-Control": "no-store" });
    }
    if (req.method !== "POST") return methodNotAllowed(res);
    if (path === "movie-identity-repair/scan") {
      runIdentityRepairScan({ database: db });
      return sendJson(res, { ok: true, ...getIdentityRepairState({ database: db }) });
    }
    if (path === "movie-identity-repair/apply") {
      const { scan, ...result } = await applyIdentityRepair({ database: db });
      writeAuditLog("history.movie_identity_repair", { ip, detail: result });
      return sendJson(res, { ok: true, ...result, ...getIdentityRepairState({ database: db }) });
    }
    return sendJson(res, { error: "Unknown movie identity repair action" }, 404);
  } catch (error) {
    return sendJson(res, { error: error.message }, error.status || 500);
  }
}
