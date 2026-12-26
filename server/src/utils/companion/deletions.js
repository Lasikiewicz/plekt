import crypto from "node:crypto";
import { db } from "../../db.js";

// What the user deleted from Plekt, whatever its source, so that an older play still
// waiting in a browser cannot bring it back. A record with no season covers a whole
// show. A record with watched_at covers that one watch, because others were kept.
const forget = db.prepare(`DELETE FROM companion_deletions WHERE media_type = @media_type AND media_key = @media_key
  AND season IS @season AND episode IS @episode AND show_title = @show_title AND watched_at IS @watched_at`);
const insert = db.prepare(`INSERT INTO companion_deletions
  (id, media_type, media_key, title, show_title, season, episode, imdb_id, tmdb_id, tvdb_id, deleted_at, watched_at)
  VALUES (@id, @media_type, @media_key, @title, @show_title, @season, @episode, @imdb_id, @tmdb_id, @tvdb_id, @deleted_at, @watched_at)`);
const isWatch = (row) => !["unwatched", "unplayed"].includes(String(row.sync_action || "watched").toLowerCase());

/** Call inside the transaction that deletes `rows` (watch_history rows) for the user. */
export function recordDeletedWatches(rows, { wholeShow = false, othersKept = false, now = Date.now() } = {}) {
  const records = new Map();
  for (const row of rows) {
    if (!["movie", "episode"].includes(row.media_type) || !isWatch(row)) continue;
    const watchedAt = othersKept ? Date.parse(row.watched_at) : null;
    if (Number.isNaN(watchedAt)) continue;
    const ids = { imdb_id: row.imdb_id || null, tmdb_id: row.tmdb_id || null, tvdb_id: row.tvdb_id || null };
    const show = wholeShow && row.show_title;
    const record = {
      media_type: row.media_type,
      media_key: show ? `show:${JSON.stringify(ids)}` : row.media_key || "",
      title: show ? row.show_title : row.title || "",
      show_title: row.show_title || "",
      season: show ? null : row.season ?? null,
      episode: show ? null : row.episode ?? null,
      ...ids,
      watched_at: watchedAt,
    };
    records.set(JSON.stringify([record.media_key, record.show_title, record.season, record.episode, watchedAt]), record);
  }
  for (const record of records.values()) {
    forget.run(record);
    insert.run({ ...record, id: crypto.randomUUID(), deleted_at: now });
  }
}
