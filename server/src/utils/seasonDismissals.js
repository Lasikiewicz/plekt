// Next seasons the open account does not want offered again. They stay dismissed until its data is wiped.
import { db } from "../db.js";

const insertStmt = db.prepare("INSERT OR IGNORE INTO season_offer_dismissals (id, tmdb_id, season, title, dismissed_at) VALUES (?, ?, ?, ?, ?)");
const listStmt = db.prepare("SELECT id FROM season_offer_dismissals");

export const seasonKey = (tmdbId, season) => `tmdb:${tmdbId}:${season}`;

export function dismissSeason({ tmdbId, season, title = "" }, { now = Date.now() } = {}) {
  insertStmt.run(seasonKey(tmdbId, season), tmdbId, season, String(title).slice(0, 300), now);
}

/** The keys of every dismissed season, as `seasonKey` writes them. */
export const dismissedSeasons = () => new Set(listStmt.all().map(({ id }) => id));
