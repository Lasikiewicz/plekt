// Indexed reads for decisions about one episode or one show. A whole-table read
// or the full history cache costs seconds on a large history, and a bulk mark
// asks these questions once per episode.

import { db } from "../db.js";
import { episodeTimingShowKey } from "./watchDates.js";
import { decodeStoredWatchTitle } from "./watchDerivedFields.js";
import { episodeRowsForShowKey } from "./titleCandidates.js";

const selectCoordinateStmt = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND season IS ? AND episode IS ?");
const selectShowTitlesStmt = db.prepare("SELECT DISTINCT show_title_lower FROM watch_history WHERE show_title_lower IS NOT NULL");
const TIMING_COLUMNS = "rowid AS history_rowid, title, show_title, season, episode, watched_at, sync_action";
const selectShowRowsStmt = db.prepare(`SELECT ${TIMING_COLUMNS} FROM watch_history WHERE +media_type = 'episode' AND show_title_lower = ?`);
const selectUntitledRowsStmt = db.prepare(`
  SELECT ${TIMING_COLUMNS} FROM watch_history
  WHERE media_type = 'episode' AND title_lower >= ? AND title_lower <= ? AND COALESCE(+show_title, '') = ''
`);
const selectStoredKeyStmt = db.prepare("SELECT title, media_type, watched_at, sync_action FROM watch_history WHERE media_key = ? ORDER BY rowid");

// Every row under one stored key, with its title as the history cache gives it.
// Titles without provider ids can share a key, so the caller compares the title.
export function historyRowsForStoredKey(storedKey) {
  return selectStoredKeyStmt.all(String(storedKey || "")).map((row) => ({ ...row, title: decodeStoredWatchTitle(row.title) }));
}

// Every episode row at a season and episode number. A stored NULL counts as 0,
// as Number(null) does in the row filters this replaces. With `showKey`, rows that
// cannot have that show title key are left out; the caller still compares it.
export function episodeRowsAtCoordinate(season, episode, showKey = null) {
  const coordinates = [season, episode].map((value) => (value == null ? NaN : Number(value)));
  if (!coordinates.every(Number.isFinite)) return [];
  const [seasons, episodes] = coordinates.map((value) => (value === 0 ? [0, null] : [value]));
  const read = showKey === null ? (s, e) => selectCoordinateStmt.all(s, e) : (s, e) => episodeRowsForShowKey(s, e, showKey);
  return seasons.flatMap((s) => episodes.flatMap((e) => read(s, e)));
}

// The rows episodeTimingWatchMatch can pick from for this episode's show, newest
// first: what it would find in the full history, read straight from the database.
export function episodeTimingRows(media = {}) {
  const showKey = episodeTimingShowKey(media);
  if (!showKey) return [];
  const rows = selectShowTitlesStmt.all()
    .filter((row) => episodeTimingShowKey({ show_title: decodeStoredWatchTitle(row.show_title_lower) }) === showKey)
    .flatMap((row) => selectShowRowsStmt.all(row.show_title_lower));
  rows.push(...selectUntitledRowsStmt.all(showKey, `${showKey} (9999)`));
  return rows
    .sort((a, b) => (a.watched_at === b.watched_at ? a.history_rowid - b.history_rowid : String(a.watched_at || "") > String(b.watched_at || "") ? -1 : 1))
    .map((row) => ({ ...row, show_title: row.show_title ? decodeStoredWatchTitle(row.show_title) : null }));
}
