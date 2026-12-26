import crypto from "node:crypto";
import { db } from "../../db.js";

// Matches the user chose, kept by service and item id so the same title is never
// asked about twice. They survive a history wipe and are part of full backups.
const selectMatch = db.prepare("SELECT media_json FROM companion_matches WHERE service = ? AND service_item_id = ?");
const saveMatch = db.prepare(`INSERT INTO companion_matches (id, service, service_item_id, media_json, created_at, updated_at)
  VALUES (@id, @service, @serviceItemId, @media, @now, @now)
  ON CONFLICT(service, service_item_id) DO UPDATE SET media_json = excluded.media_json, updated_at = excluded.updated_at`);
const selectShows = db.prepare(`SELECT media_json FROM companion_matches
  WHERE service = ? AND json_extract(media_json, '$.serviceTitle') = ? AND json_extract(media_json, '$.mediaType') = 'episode'`);

export function rememberedMatch(service, serviceItemId) {
  const row = selectMatch.get(service, serviceItemId);
  if (!row) return null;
  const { serviceTitle, ...match } = JSON.parse(row.media_json);
  return { ...match, chosen: true };
}

export function rememberMatch({ service, serviceItemId, serviceTitle, match, now }) {
  saveMatch.run({ id: crypto.randomUUID(), service, serviceItemId, media: JSON.stringify({ ...match, serviceTitle }), now });
}

/** The show the user picked for other episodes under this name, when it was always the same one. */
export function rememberedShow(service, showTitle) {
  const shows = new Map(selectShows.all(service, showTitle).map((row) => JSON.parse(row.media_json)).map((show) => [show.tmdbId, show]));
  if (shows.size !== 1) return null;
  const [show] = shows.values();
  return { id: show.tmdbId, name: show.title, first_air_date: show.year, poster_path: show.posterPath };
}
