// Fix Match and Delete for one film listed under Films stored without an ID
// (identityRepairScan.js). Both change Plekt only; a history row that gets a new
// id is then sent to apps the way every Fix Match is.
import { db, transaction } from "../db.js";
import {
  clearRelatedWatchArtworkUrls, deletePosterCacheByMediaKey, invalidateHistoryDerivedCaches,
  recordDeletedWatchSuppression, updateWatchRecord,
} from "./dataRepo.js";
import { identityRepairBusyReason, mergePlaystate } from "./identityRepair.js";
import { scanIdentityRepair } from "./identityRepairScan.js";
import { mediaKeyFor } from "./mediaRecordIdentity.js";
import { deleteProgressByKey } from "./playbackProgressRepository.js";
import { recordDeletedWatches } from "./companion/deletions.js";
import { recordWatchAuditEvent } from "./watchAudit.js";

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// The film must still be listed, and no sync or restore may be writing.
function listedFilm(key) {
  const busy = identityRepairBusyReason(db);
  if (busy) fail(409, `Nothing was changed because ${busy}. Try again when it finishes.`);
  const film = scanIdentityRepair({ database: db }).films.find((entry) => entry.key === String(key || ""));
  if (!film) fail(404, "That film is no longer listed. Check my library again.");
  return film;
}

// Watched rows first, newest first.
const filmRows = (key) => db.prepare(`SELECT * FROM watch_history WHERE media_key = ? AND media_type = 'movie'
  ORDER BY LOWER(COALESCE(sync_action, 'watched')) IN ('unwatched', 'unplayed'), watched_at DESC`).all(key);

const playstateFor = (key) => db.prepare("SELECT * FROM playstate WHERE media_key = ?").get(key);

// Where the picked film already lives in Plekt, or a new key for it.
function targetFilm(tmdbId) {
  const select = (table) => db.prepare(`SELECT media_key, imdb_id, tmdb_id, tvdb_id FROM ${table} WHERE media_type = 'movie' AND tmdb_id = ? AND media_key NOT LIKE 'movie:%:%:title:%' LIMIT 1`).get(tmdbId);
  const found = select("playstate") || select("watch_history");
  if (!found) return { key: mediaKeyFor({ media_type: "movie", tmdb_id: tmdbId }), ids: { tmdb: tmdbId } };
  // A key is built from the strongest id given, so pass nothing stronger than the one it uses.
  const imdb = found.media_key.includes(":imdb:") ? found.imdb_id : "";
  return { key: found.media_key, ids: { imdb, tmdb: found.media_key.includes(":tvdb:") ? "" : tmdbId, tvdb: found.tvdb_id } };
}

function restorePlaystate(row) {
  const columns = Object.keys(row).filter((column) => column !== "media_key");
  db.prepare(`UPDATE playstate SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE media_key = ?`)
    .run(...columns.map((column) => row[column]), row.media_key);
}

export async function matchListedFilm(key, { tmdbId = "", youtubeUrl = "", posterUrl = "", title = "" } = {}) {
  const film = listedFilm(key);
  const rows = filmRows(film.key);

  if (youtubeUrl) {
    // A watched mark alone has nowhere to keep the video.
    if (!rows.length) fail(400, "This film has no watch record, so it cannot be matched to a YouTube video.");
    for (const row of rows) {
      const result = await updateWatchRecord(row.id, { youtube_url: youtubeUrl, ...(posterUrl ? { poster_url: posterUrl } : {}), ...(title ? { title } : {}) }, { preserveDispatchState: true });
      if (!result.ok) fail(400, result.error);
    }
    return { rows: rows.length };
  }

  const id = String(tmdbId || "").trim();
  if (!/^\d+$/.test(id)) fail(400, "Pick a film with a TMDB id.");
  const target = targetFilm(id);

  // The mark moves first. A film that already has one keeps its state; otherwise
  // this film's state (watched or unwatched) goes across unchanged.
  let kept = null;
  transaction(() => {
    if (playstateFor(film.key)) {
      mergePlaystate(db, { key: film.key, siblingKey: target.key, siblingIds: target.ids }, Date.now());
    }
    kept = playstateFor(target.key) || null;
    if (db.prepare("SELECT 1 FROM playback_progress WHERE media_key = ?").get(target.key)) deleteProgressByKey(film.key);
    else db.prepare("UPDATE playback_progress SET media_key = ? WHERE media_key = ?").run(target.key, film.key);
  });

  const ids = Object.fromEntries(Object.entries({ imdb_id: target.ids.imdb, tmdb_id: target.ids.tmdb, tvdb_id: target.ids.tvdb }).filter(([, value]) => value));
  for (const [index, row] of rows.entries()) {
    // One row queues the apps update, as Fix Match on the film page does.
    const result = await updateWatchRecord(row.id, ids, { preserveDispatchState: index > 0 });
    if (!result.ok) fail(400, result.error);
    await clearRelatedWatchArtworkUrls(row.id).catch(() => null);
  }
  if (kept) restorePlaystate(kept);
  await deletePosterCacheByMediaKey(film.key).catch(() => null);
  await invalidateHistoryDerivedCaches("matchListedFilm");
  return { rows: rows.length };
}

// Removes the film's history, watched mark and progress. Nothing is sent to apps;
// the deletion is remembered so an older play is not imported again.
export async function deleteListedFilm(key) {
  const film = listedFilm(key);
  const rows = filmRows(film.key);
  transaction(() => {
    const watches = rows.filter((row) => !["unwatched", "unplayed"].includes(String(row.sync_action || "").toLowerCase()));
    recordDeletedWatches(watches);
    for (const row of watches) recordDeletedWatchSuppression(row);
    for (const row of rows) {
      db.prepare("DELETE FROM watch_history WHERE id = ?").run(row.id);
      recordWatchAuditEvent({
        eventType: "history_deleted", timestamp: Date.now(), action: row.sync_action || "watched", watchRecordId: row.id,
        mediaKey: row.media_key, mediaType: row.media_type, title: row.title, source: row.source, status: "deleted",
        details: "A film stored without an ID was deleted from Plekt.", payload: { record: row },
      });
    }
    db.prepare("DELETE FROM playstate WHERE media_key = ?").run(film.key);
    deleteProgressByKey(film.key);
  });
  await invalidateHistoryDerivedCaches("deleteListedFilm");
  return { title: film.title, rows: rows.length };
}
