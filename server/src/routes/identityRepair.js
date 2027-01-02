import { requireInstallAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { db, writeAuditLog } from "../db.js";
import { applyIdentityRepair } from "../utils/identityRepair.js";
import { deleteListedFilm, matchListedFilm } from "../utils/identityFilmActions.js";
import { getIdentityRepairState, runIdentityRepairScan } from "../utils/identityRepairScan.js";

// Settings -> Tools -> Check my library -> Films stored without an ID.
//   GET  /api/movie-identity-repair         stored scan (from the upgrade) and last apply
//   POST /api/movie-identity-repair/scan    rescan (read-only) and store the result
//   POST /api/movie-identity-repair/apply   back up, then merge "mergeable" rows only
//   POST /api/movie-identity-repair/match   { key, tmdb_id } or { key, youtube_url }: Fix Match one listed film
//   POST /api/movie-identity-repair/delete  { key, confirm: "DELETE" }: delete one listed film from Plekt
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
    if (path === "movie-identity-repair/match") {
      const body = await readJson(req);
      const result = await matchListedFilm(body.key, { tmdbId: body.tmdb_id, youtubeUrl: body.youtube_url, posterUrl: body.poster_url, title: body.title });
      writeAuditLog("history.film_without_id_matched", { ip, detail: { key: body.key, tmdbId: body.tmdb_id || null, youtube: Boolean(body.youtube_url), ...result } });
      return sendJson(res, { ok: true, ...result });
    }
    if (path === "movie-identity-repair/delete") {
      const body = await readJson(req);
      if (String(body.confirm || "") !== "DELETE") return sendJson(res, { error: "Confirmation required" }, 400);
      const result = await deleteListedFilm(body.key);
      writeAuditLog("history.film_without_id_deleted", { ip, detail: { key: body.key, ...result } });
      return sendJson(res, { ok: true, ...result });
    }
    return sendJson(res, { error: "Unknown movie identity repair action" }, 404);
  } catch (error) {
    return sendJson(res, { error: error.message }, error.status || 500);
  }
}
