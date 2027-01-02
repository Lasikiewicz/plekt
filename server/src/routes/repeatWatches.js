import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { db, writeAuditLog } from "../db.js";
import {
  coalesceWatchDateRemovals, dedupeHistory, deleteWatchDates, getCachedHistory,
  isPlektTrackedWatchRow, normalizeMediaType, sameEventChains,
} from "../utils/dataRepo.js";
import { classifyRepeatWatch, loadRepeatWatchEvidence, setRepeatWatchKept } from "../utils/repeatWatchPolicy.js";
import { propagateWatchDateRemoval } from "./media.js";
import { namesDifferToChange } from "../utils/mediaRecordIdentity.js";
import { watchPageLinker } from "../utils/watchPageLinks.js";

const BATCH_SIZE = 300;

// Every film or episode with more than one recorded watch, each repeat judged by
// repeatWatchPolicy.js. Uses isPlektTrackedWatchRow, not the looser episode-row
// filter: that one keeps rows that were later unwatched, and such a row could be
// kept as the "oldest" while the real watch was deleted.
async function findRepeatWatches(mediaType) {
  const rows = (await getCachedHistory()).filter((row) => row.media_type === mediaType && isPlektTrackedWatchRow(row));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chainOf = new Map(sameEventChains(rows).flatMap((ids) => ids.map((id) => [id, ids])));
  const evidence = loadRepeatWatchEvidence(db);
  const found = { removable: [], review: [], protected: [], kept: [] };
  const apart = (a, b) => byId.has(a) && byId.has(b)
    && namesDifferToChange(byId.get(a), byId.get(b), normalizeMediaType(byId.get(a).media_type) === "episode");
  for (const item of dedupeHistory(rows)) {
    const [oldest, ...repeats] = item.playHistory || [];
    for (const repeat of repeats) {
      if (!repeat.id || apart(oldest.id, repeat.id)) continue;
      const ids = (chainOf.get(repeat.id) || [repeat.id]).filter((id) => !apart(repeat.id, id));
      const entry = {
        id: repeat.id, ids, watchedAt: repeat.watched_at, source: repeat.source, oldestWatchedAt: oldest.watched_at,
        title: item.title, showTitle: item.show_title, season: item.season, episode: item.episode,
      };
      found[classifyRepeatWatch(ids.map((id) => byId.get(id)).filter(Boolean), evidence)].push(entry);
      if (ids.some((id) => evidence.keptIds.has(id))) found.kept.push(entry);
    }
  }
  return found;
}

function requestedMediaType(value) {
  const mediaType = normalizeMediaType(String(value || "").toLowerCase());
  return ["movie", "episode"].includes(mediaType) ? mediaType : "";
}

const publicRow = ({ ids, ...row }) => row;

export async function handleDuplicateWatchScan(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const mediaType = requestedMediaType(req.query.mediaType || req.query.type);
  if (!mediaType) return sendJson(res, { error: "mediaType must be 'movie' or 'episode'" }, 400);

  const found = await findRepeatWatches(mediaType);
  const pageOf = await watchPageLinker();
  const linkedRow = (row) => ({ ...publicRow(row), page: pageOf(row.id) });
  return sendJson(res, {
    ok: true,
    mediaType,
    removable: found.removable.length,
    removableIds: found.removable.map((row) => row.id),
    removableRows: found.removable.map(linkedRow),
    review: found.review.length,
    reviewRows: found.review.map(linkedRow),
    protected: found.protected.length,
    keptRows: found.kept.map(linkedRow),
  }, 200, { "Cache-Control": "no-store" });
}

// "Keep this" stops a repeat being listed and protects it from every
// cleanup. keep: false lists it for review again. No watch changes either way.
export async function handleDuplicateWatchKeep(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const body = await readJson(req);
  const mediaType = requestedMediaType(body.mediaType);
  if (!mediaType) return sendJson(res, { error: "mediaType must be 'movie' or 'episode'" }, 400);
  if (typeof body.keep !== "boolean") return sendJson(res, { error: "keep must be true or false" }, 400);

  const found = await findRepeatWatches(mediaType);
  const row = (body.keep ? [...found.removable, ...found.review] : found.kept).find((entry) => entry.id === String(body.id || ""));
  if (!row) return sendJson(res, { error: "That watch is no longer listed. Check my library again." }, 404);
  setRepeatWatchKept(db, row.ids, body.keep);
  writeAuditLog("media.duplicate_watch_kept", { ip: req.ip || req.socket?.remoteAddress, detail: { id: row.id, keep: body.keep } });
  return sendJson(res, { ok: true });
}

// Judges every repeat again. Without `listed`, only removable ones are deleted,
// whatever the caller asks for; `ids` narrows it further. `listed: "review"`
// removes the one possible rewatch the user picked, if it is still listed.
// `listed: "all"` is Remove all: the named rows of both lists, never a protected
// or kept one.
export async function handleDuplicateWatchCleanup(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const body = await readJson(req);
  const mediaType = requestedMediaType(body.mediaType || body.type);
  if (!mediaType) return sendJson(res, { error: "mediaType must be 'movie' or 'episode'" }, 400);
  if (body.ids !== undefined && !Array.isArray(body.ids)) return sendJson(res, { error: "ids must be a list" }, 400);
  if (body.listed !== undefined && !["review", "removable", "all"].includes(body.listed)) return sendJson(res, { error: "Invalid listed category" }, 400);
  const review = body.listed === "review";
  if (review && body.ids?.length !== 1) return sendJson(res, { error: "Name one watch to remove" }, 400);
  const all = body.listed === "all";
  if (all && !body.ids?.length) return sendJson(res, { error: "Name the watches to remove" }, 400);

  const wanted = body.ids ? new Set(body.ids.map(String)) : null;
  const found = await findRepeatWatches(mediaType);
  const listed = all ? [...found.removable, ...found.review] : review ? found.review : found.removable;
  const rows = listed.filter((row) => !wanted || wanted.has(row.id));
  let removed = 0;
  for (let index = 0; index < rows.length; index += BATCH_SIZE) {
    const batch = rows.slice(index, index + BATCH_SIZE);
    const { affectedMedia, deleted } = await deleteWatchDates(batch.flatMap((row) => row.ids), { onlyThese: true });
    const gone = new Set(deleted);
    removed += batch.filter((row) => gone.has(row.id)).length;
    for (const media of coalesceWatchDateRemovals(affectedMedia || [])) {
      await propagateWatchDateRemoval(media.remainingRow, media.deletedRow, { lane: "sync", deletedRows: media.deletedRows });
    }
  }
  writeAuditLog(wanted?.size === 1 ? "media.duplicate_watch_removed" : "media.duplicate_watches_bulk_removed", { ip: req.ip || req.socket?.remoteAddress, detail: { mediaType, removed, ...(wanted ? { ids: [...wanted] } : {}) } });
  return sendJson(res, { ok: true, mediaType, removed, ...(wanted ? { skipped: wanted.size - removed } : {}) }, 200, { "Cache-Control": "no-store" });
}
