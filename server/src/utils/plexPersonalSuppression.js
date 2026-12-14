import { db } from "../db.js";

// Plex Personal Media rows are local-only and Plex re-sends a completed
// viewstate for the same item every few minutes. A removed row is therefore
// suppressed by media key (identity), not by exact watch date, so a later event
// for the same item cannot bring it back (decisions.md entry 77).
export const PLEX_PERSONAL_SOURCE = "plex_personal_media";
const ANY_DATE = "*";

export function recordPlexPersonalSuppression(row = {}) {
  const mediaKey = row.media_key || row.mediaKey;
  if (!mediaKey) return 0;
  db.prepare("INSERT OR REPLACE INTO deleted_watch_suppressions (source, identity_key, watched_at, deleted_at) VALUES (?, ?, ?, ?)")
    .run(PLEX_PERSONAL_SOURCE, `media:${mediaKey}`, ANY_DATE, Date.now());
  return 1;
}

export function isPlexPersonalSuppressed(mediaKey) {
  if (!mediaKey) return false;
  return Boolean(db.prepare("SELECT 1 FROM deleted_watch_suppressions WHERE source = ? AND identity_key = ? AND watched_at = ? LIMIT 1")
    .get(PLEX_PERSONAL_SOURCE, `media:${mediaKey}`, ANY_DATE));
}
