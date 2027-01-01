// Part watched progress for a title's own page. It follows the dashboard's Up
// Next rule, so a page never shows a position the dashboard treats as finished:
// progress older than a completed watch is hidden, and a newer one (a rewatch)
// shows beside the earlier watch.

import { db } from "../db.js";
import { findLatestWatchedByAnyMediaKeySync, getPlaystateForMedia } from "./dataRepo.js";
import { pendingRewatchMedia } from "./rewatchResume.js";
import { peekUpNextItems } from "./upNextCache.js";
import { listActiveUpNextProviderItems } from "./upNextRepository.js";
import { buildUpNextProjection } from "./upNextService.js";

const ID_FIELDS = ["imdb_id", "tmdb_id", "tvdb_id"];
const text = (value) => String(value ?? "").trim().toLowerCase();

const movieRowsStmt = (table) => db.prepare(`SELECT * FROM ${table} WHERE media_type = 'movie'
  AND (tmdb_id = @tmdb_id OR imdb_id = @imdb_id OR tvdb_id = @tvdb_id OR LOWER(title) = @title)
  ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC`);
const movieProgressStmt = movieRowsStmt("playback_progress");
const moviePlaystateStmt = movieRowsStmt("playstate");

// A shared id proves the movie. The title alone only counts when no id says
// it is a different film (Decision 73).
function sameMovie(row, movie) {
  let shared = false;
  for (const field of ID_FIELDS) {
    const left = text(row[field]);
    const right = text(movie[field]);
    if (!left || !right) continue;
    if (left !== right) return false;
    shared = true;
  }
  return shared || Boolean(text(movie.title) && text(row.title) === text(movie.title));
}

const hasPosition = (item) => Number(item?.position_ms || 0) > 0 || Number(item?.progress || 0) > 0;

// The movie's part watched position, or null. It runs the dashboard's own
// projection over this one movie's rows, so both always agree, including
// dismissed and dropped titles and a position only a server's feed knows.
export async function moviePartWatched({ tmdbId = "", imdbId = "", tvdbId = "", title = "" } = {}) {
  const movie = { tmdb_id: String(tmdbId || ""), imdb_id: String(imdbId || ""), tvdb_id: String(tvdbId || ""), title: String(title || "") };
  if (!ID_FIELDS.some((field) => movie[field]) && !movie.title) return null;
  const lookup = Object.fromEntries([...ID_FIELDS.map((field) => [field, movie[field] || null]), ["title", movie.title.toLowerCase() || null]]);
  const matches = (row) => sameMovie(row, movie);
  const progressRows = movieProgressStmt.all(lookup).filter((row) => Number(row.position_ms) > 0).filter(matches);
  const providerItems = listActiveUpNextProviderItems().filter((item) => item.media_type === "movie" && matches(item));
  if (!progressRows.length && !providerItems.some(hasPosition)) return null;
  const { items } = await buildUpNextProjection({
    progressRows, providerItems, playstateRows: moviePlaystateStmt.all(lookup).filter(matches), shows: [], localFallback: false,
  });
  return items.find((item) => item.media_type === "movie" && item.queue_kind === "resume" && hasPosition(item)) || null;
}

const mediaOf = (row) => ({
  type: row.media_type, title: row.title, season: row.season ?? undefined, episode: row.episode ?? undefined, media_key: row.media_key,
  ids: { imdb: row.imdb_id || undefined, tmdb: row.tmdb_id || undefined, tvdb: row.tvdb_id || undefined },
});

// True when a completed watch is newer than the saved position. Same timestamp
// rule as stateBlocksCandidate() in upNextService.js, where a watch with no
// recorded state time also wins.
export async function progressSupersededByWatch(row) {
  const media = mediaOf(row);
  const playstate = await getPlaystateForMedia(media).catch(() => null);
  if (!playstate) return Boolean(findLatestWatchedByAnyMediaKeySync(media));
  if (playstate.state !== "watched") return false;
  const watchedAt = Number(playstate.updated_at || 0);
  const progressAt = Number(row.updated_at || 0);
  return watchedAt <= 0 || progressAt <= 0 || watchedAt >= progressAt;
}

// What a page may show for a stored position. `rewatch_run` marks a position
// whose clear removes only the position (an active show rewatch).
export async function visiblePlaybackProgress(row) {
  if (!row || await progressSupersededByWatch(row)) return null;
  return row.media_type === "episode" && pendingRewatchMedia(mediaOf(row)) ? { ...row, rewatch_run: true } : row;
}

// Part watched episodes the dashboard knows only from a server's feed. They
// come from the current dashboard snapshot; an outdated one is not used.
export async function feedOnlyPartWatchedEpisodes(rows = []) {
  const coordinate = (row) => `${Number(row.season)}:${Number(row.episode)}`;
  const known = new Set(rows.flatMap((row) => [row.media_key, `${text(row.show_title)}|${coordinate(row)}`]));
  return (await peekUpNextItems()).filter((item) => item.media_type === "episode" && item.queue_kind === "resume" && hasPosition(item)
    && !known.has(item.media_key) && !known.has(`${text(item.show_title)}|${coordinate(item)}`));
}

// Tells the dashboard's Clear question that earlier watches would go too.
export function withEarlierWatches(items = []) {
  return items.map((item) => (item.queue_kind === "resume" && hasPosition(item) && findLatestWatchedByAnyMediaKeySync(mediaOf({
    ...item,
    title: item.media_type === "episode" ? `${item.show_title || ""} - S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}` : item.title,
    ...(item.media_type === "episode" ? { imdb_id: item.show_imdb_id, tmdb_id: item.show_tmdb_id, tvdb_id: item.show_tvdb_id } : {}),
  })) ? { ...item, watched_before: true } : item));
}
