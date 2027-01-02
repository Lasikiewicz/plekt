import { db } from "../db.js";
import { insertWatchRecordSync, invalidateHistoryDerivedCaches, mediaKeyFor, mediaToWatchRecord } from "./dataRepo.js";
import { isPlexPersonalEcho } from "./plexPersonalEcho.js";
import { isPlexPersonalSuppressed } from "./plexPersonalSuppression.js";

// One row per item: Plex repeats a completed viewstate event for the same item
// with later times, so dedupe by media key, not by the new event's time.

const existingWatch = db.prepare("SELECT id FROM watch_history WHERE media_key = ? AND source = 'plex_personal_media' LIMIT 1");
const insertOnce = db.transaction((record) => {
  const mediaKey = mediaKeyFor(record);
  if (isPlexPersonalSuppressed(mediaKey) || existingWatch.get(mediaKey)) return false;
  insertWatchRecordSync(record);
  return true;
});

// `viewedAt` is Plex's own time for the view, where `watchedAt` may be a release date.
export async function storePlexPersonalWatch(media, watchedAt, viewedAt = watchedAt) {
  if (!media.isValid || !media.itemId || !["movie", "episode"].includes(media.type)) return false;
  if (await isPlexPersonalEcho(media.itemId, viewedAt, media.sourceConnectionId || media.connectionId)) return false;
  const record = mediaToWatchRecord({
    ...media,
    ids: {},
    watched_at: watchedAt,
    syncDispatchTelemetry: "Origin: plex\nDispatch status: skipped\nDetails: Plex Personal Media is stored only in Plekt.",
  }, "plex_personal_media");
  const inserted = insertOnce.immediate(record);
  if (inserted) await invalidateHistoryDerivedCaches("Plex Personal Media watch");
  return inserted;
}
