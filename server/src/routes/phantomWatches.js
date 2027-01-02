import { requireInstallAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { db, writeAuditLog } from "../db.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { getActiveTargetsForConfig } from "../utils/syncDispatchQueue.js";
import {
  coalesceWatchDateRemovals, deleteWatchDates, getCachedHistory, invalidateHistoryDerivedCaches, isPlektTrackedWatchRow,
  otherWatchesFor, sameEventChains, survivingWatchFor,
} from "../utils/dataRepo.js";
import { auditPhantomWatchHistory } from "../utils/phantomWatchAudit.js";
import { findMalformedScheduledEpisodeRows, previewPhantomWatchRepair, repairMalformedScheduledEpisodeRows, repairPhantomWatchBursts } from "../utils/phantomWatchRepair.js";
import { loadKeptSuspiciousIds, setSuspiciousWatchKept, watchKind } from "../utils/repeatWatchPolicy.js";
import { watchPageLinker } from "../utils/watchPageLinks.js";
import { propagateWatchDateRemoval } from "./media.js";

// Settings -> Tools -> Check my library -> Suspicious watches.
//   GET  /api/phantom-watch-audit    what is listed, and the watches kept
//   POST /api/phantom-watch-repair   remove every row that can be removed
//   POST /api/phantom-watch-remove   { id, preview } or { id, expect }: one listed watch
//   POST /api/phantom-watch-remove-all  { preview } or { ids, unwatched }: every listed watch
//   POST /api/phantom-watch-keep     { id, keep }

// Which record ids History shows as one watch.
async function sameViewingTest() {
  const rows = (await getCachedHistory()).filter(isPlektTrackedWatchRow);
  const chainOf = new Map(sameEventChains(rows).flatMap((ids, index) => ids.map((id) => [id, index])));
  return (left, right) => chainOf.has(left) && chainOf.get(left) === chainOf.get(right);
}

// A watch is listed only when removing it leaves the title watched.
async function findSuspiciousWatches() {
  const audit = auditPhantomWatchHistory(db, { sameViewing: await sameViewingTest() });
  const malformed = findMalformedScheduledEpisodeRows(db);
  const config = await loadMediaConfig().catch(() => ({}));
  const seen = new Map();
  const otherWatches = (id) => {
    if (!seen.has(id)) seen.set(id, otherWatchesFor(id));
    return seen.get(id);
  };
  const preview = previewPhantomWatchRepair(db, { candidates: audit.candidates, malformed, otherWatches, activeTargets: getActiveTargetsForConfig(config) });
  return { audit, malformed, preview, otherWatches };
}

function keptRows() {
  const select = db.prepare("SELECT id, title, show_title, season, episode, watched_at, source FROM watch_history WHERE id = ?");
  return [...loadKeptSuspiciousIds(db)].map((id) => select.get(id)).filter(Boolean);
}

// The rows the page lists: removable ones, and the later watch of each pair to review.
function listedIds({ preview }) {
  return new Set([...preview.removable_rows.map((row) => row.id), ...preview.review_only.map((group) => group.records.at(-1).id)]);
}

export async function handlePhantomWatchAudit(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  const { audit, malformed, preview, otherWatches } = await findSuspiciousWatches();
  const pageOf = await watchPageLinker();
  const select = db.prepare("SELECT source, watched_at, watch_provenance FROM watch_history WHERE id = ?");
  const linked = (row) => ({ ...row, page: pageOf(row.id), kind: watchKind(select.get(row.id) || row, otherWatches(row.id)) });
  return sendJson(res, {
    ok: true,
    ...audit,
    ...preview,
    removable_rows: preview.removable_rows.map(linked),
    review_only: preview.review_only.map((group) => ({ ...group, records: group.records.map(linked) })),
    kept_rows: keptRows().map(linked),
    malformed_episode_count: malformed.count,
    malformed_episode_rows: malformed.rows,
  }, 200, { "Cache-Control": "no-store" });
}

export async function handlePhantomWatchRepair(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  try {
    const config = await loadMediaConfig().catch(() => ({}));
    const activeTargets = getActiveTargetsForConfig(config);
    // Exactly the rows the page counted.
    const only = new Set((await findSuspiciousWatches()).preview.removable_rows.map((row) => row.id));
    const result = repairPhantomWatchBursts(db, { activeTargets, only });
    const malformed = repairMalformedScheduledEpisodeRows(db, { only });
    const deleted = result.deleted + malformed.deleted;
    if (deleted) await invalidateHistoryDerivedCaches("handlePhantomWatchRepair").catch(() => null);
    writeAuditLog("history.phantom_burst_repair", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: { deleted, burstDeleted: result.deleted, malformedEpisodeDeleted: malformed.deleted, bursts: result.bursts, malformedRows: malformed.rows },
    });
    return sendJson(res, {
      ok: true,
      ...result,
      deleted,
      burst_deleted: result.deleted,
      malformed_episode_deleted: malformed.deleted,
      malformed_episode_rows: malformed.rows,
    }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error("Phantom watch repair failed", error);
    return sendJson(res, { error: "Phantom watch repair failed" }, 500);
  }
}

const GONE = "That watch is no longer listed. Check my library again.";

// Removes exactly one listed watch. Another watch of the same title keeps it
// watched; without one it becomes unwatched. Either way the apps are told.
export async function handlePhantomWatchRemove(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  const body = await readJson(req);
  const id = String(body.id || "").trim();
  if (!listedIds(await findSuspiciousWatches()).has(id)) return sendJson(res, { error: GONE }, 404);
  const other = survivingWatchFor(id);
  const outcome = other ? "watched" : "unwatched";
  if (body.preview) return sendJson(res, { ok: true, outcome, other_watched_at: other?.watched_at || null });
  // The confirmation named one outcome; never do the other one.
  if (body.expect !== outcome || body.other_watched_at !== (other?.watched_at || null)) return sendJson(res, { error: "This watch changed since the question was asked. Check my library again." }, 409);
  const { affectedMedia, deleted } = await deleteWatchDates([id], { onlyThese: true });
  if (!deleted.length) return sendJson(res, { error: GONE }, 404);
  for (const media of affectedMedia) {
    await propagateWatchDateRemoval(media.remainingRow, media.deletedRow, { deletedRows: media.deletedRows });
  }
  writeAuditLog("history.suspicious_watch_removed", { ip: req.ip || req.socket?.remoteAddress, detail: { id, outcome } });
  return sendJson(res, { ok: true, outcome });
}

// Of `ids`, the ones whose title has no watch left once all of them are removed.
const leftUnwatched = (ids, otherWatches) => {
  const going = new Set(ids);
  return ids.filter((id) => !otherWatches(id).some((other) => !going.has(other.id)));
};

// Every listed watch in one request, each removing only itself like Remove.
// { preview: true } names them and what would be left. Removing takes the ids
// that question named and judges them again: one no longer listed or since kept
// is skipped, and nothing is removed if a title would now become unwatched
// without the question having said so.
export async function handlePhantomWatchRemoveAll(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  const body = await readJson(req);
  if (!body.preview && (!Array.isArray(body.ids) || !Array.isArray(body.unwatched))) return sendJson(res, { error: "ids and unwatched must be lists" }, 400);
  const found = await findSuspiciousWatches();
  const listed = listedIds(found);
  if (body.preview) {
    const ids = [...listed];
    const select = db.prepare("SELECT id, source, watched_at, watch_provenance FROM watch_history WHERE id = ?");
    const rows = ids.map((id) => {
      const row = select.get(id);
      return { id, source: row.source, kind: watchKind(row, found.otherWatches(id)) };
    });
    return sendJson(res, { ok: true, rows, unwatched: leftUnwatched(ids, found.otherWatches) }, 200, { "Cache-Control": "no-store" });
  }
  const wanted = [...new Set(body.ids.map(String))];
  const ids = wanted.filter((id) => listed.has(id));
  const unwatched = leftUnwatched(ids, found.otherWatches);
  const confirmed = new Set(body.unwatched.map(String));
  if (unwatched.some((id) => !confirmed.has(id))) return sendJson(res, { error: "These watches changed since the question was asked. Check my library again." }, 409);
  const { affectedMedia, deleted } = await deleteWatchDates(ids, { onlyThese: true });
  for (const media of coalesceWatchDateRemovals(affectedMedia || [])) {
    await propagateWatchDateRemoval(media.remainingRow, media.deletedRow, { lane: "sync", deletedRows: media.deletedRows });
  }
  const gone = new Set(deleted);
  const result = { removed: gone.size, unwatched: unwatched.filter((id) => gone.has(id)).length, skipped: wanted.length - gone.size };
  writeAuditLog("history.suspicious_watches_removed", { ip: req.ip || req.socket?.remoteAddress, detail: { ...result, ids: deleted } });
  return sendJson(res, { ok: true, ...result });
}

// "Keep" stops the watch being listed and protects it from every cleanup.
// keep: false lists it again. No watch changes either way.
export async function handlePhantomWatchKeep(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  const body = await readJson(req);
  const id = String(body.id || "").trim();
  if (typeof body.keep !== "boolean") return sendJson(res, { error: "keep must be true or false" }, 400);
  const listed = body.keep ? listedIds(await findSuspiciousWatches()) : loadKeptSuspiciousIds(db);
  if (!listed.has(id)) return sendJson(res, { error: GONE }, 404);
  setSuspiciousWatchKept(db, [id], body.keep);
  writeAuditLog("history.suspicious_watch_kept", { ip: req.ip || req.socket?.remoteAddress, detail: { id, keep: body.keep } });
  return sendJson(res, { ok: true });
}
