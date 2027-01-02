import { db } from "../../db.js";
import { canonicalShowTitleKey, getPlaystateForMediaSync, isPlektTrackedEpisodeRow, sameFilmAs, sameShowAs, showTitleFrom } from "../dataRepo.js";
import { movieRowsForTitleKeyOrIds } from "../titleCandidates.js";
import { isCompanionSource } from "./sources.js";
import { namesDifferToRecognise } from "../mediaRecordIdentity.js";

// What Plekt already holds about one film or episode, read synchronously so the
// saving transaction can check it. A title is found by any shared id, or by its name
// when no id says it is another title, so a film stored under a second identity counts.
const MOVIE_COLUMNS = "id, title, imdb_id, tmdb_id, tvdb_id";
const listMovies = db.prepare(`SELECT ${MOVIE_COLUMNS} FROM watch_history WHERE media_type = 'movie'`);
const readWatch = db.prepare("SELECT * FROM watch_history WHERE id = ?");
const listEpisodes = db.prepare("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ?");
const progressOf = {
  movie: db.prepare("SELECT * FROM playback_progress WHERE media_type = 'movie'"),
  episode: db.prepare("SELECT * FROM playback_progress WHERE media_type = 'episode' AND season = ? AND episode = ?"),
};
const listDeletions = db.prepare("SELECT * FROM companion_deletions WHERE media_type = ?");
const readLink = db.prepare(`SELECT o.id, o.service, o.service_item_id, o.watched_at AS listed_at, COALESCE(o.approved_watched_at, o.watched_at) AS play_at, l.relation
  FROM companion_watch_links l JOIN companion_observations o ON o.id = l.observation_id WHERE l.watch_record_id = ?`);

const listShowNames = db.prepare(`SELECT DISTINCT show_title, tmdb_id, imdb_id, tvdb_id, CASE WHEN COALESCE(show_title, '') = '' THEN title END AS title
  FROM watch_history WHERE media_type = 'episode'`);
const listShowRows = db.prepare(`SELECT * FROM watch_history WHERE media_type = 'episode'
  AND show_title IS @show_title AND tmdb_id IS @tmdb_id AND imdb_id IS @imdb_id AND tvdb_id IS @tvdb_id AND (@title IS NULL OR title = @title)`);

const ID_COLUMNS = [["imdb", "imdb_id"], ["tmdb", "tmdb_id"], ["tvdb", "tvdb_id"]];
const lower = (value) => String(value ?? "").toLowerCase();
const isWatch = (row) => !["unwatched", "unplayed"].includes(lower(row.sync_action || "watched"));
const code = (value) => String(value).padStart(2, "0");

/** The film or episodes a match covers, in the shape the history functions read. */
export function matchedMedia(match, ids = {}) {
  const known = { ...ids, tmdb: String(match.tmdbId) };
  if (match.mediaType === "movie") return [{ type: "movie", title: match.title, year: match.year, ids: known }];
  return match.episodes.map(({ season, episode, title }) => ({
    type: "episode", title: `${match.title} - S${code(season)}E${code(episode)}`, showTitle: match.title, episodeTitle: title, season, episode, ids: known,
  }));
}

/** `media` is one film or episode of a match. */
function sameTitle(media) {
  const sharesId = (row) => ID_COLUMNS.some(([name, column]) => media.ids[name] && lower(row[column]) === lower(media.ids[name]));
  if (media.type === "movie") {
    const key = canonicalShowTitleKey(media.title);
    const sameFilm = sameFilmAs({ ...media, title: media.year ? `${media.title} (${media.year})` : media.title }, namesDifferToRecognise);
    return (row) => sharesId(row) || (canonicalShowTitleKey(row.title) === key && sameFilm(row));
  }
  const key = canonicalShowTitleKey(media.showTitle);
  const sameShow = sameShowAs({ ...media, media_type: "episode" }, namesDifferToRecognise);
  return (row) => sharesId(row) || (canonicalShowTitleKey(showTitleFrom(row.show_title || row.title)) === key && sameShow(row));
}

const moviesLike = (media) => movieRowsForTitleKeyOrIds(canonicalShowTitleKey(media.title), media.ids) || listMovies.all();

const coordinates = (media) => (media.type === "episode" ? [media.season, media.episode] : []);

/** A simple Netflix CSV holds days, stored at noon UTC. Rows from before the precision was kept count by that noon. */
function isDayOnly(row) {
  if (!String(row.watched_at || "").endsWith("T12:00:00.000Z")) return false;
  let precision = "";
  try { precision = JSON.parse(row.watch_provenance || "{}")?.time_precision || ""; } catch { /* an old row without details */ }
  return precision === "day" || (!precision && row.source === "netflix_import");
}

export function storedTitle(media) {
  const same = sameTitle(media);
  const rows = (media.type === "movie" ? moviesLike(media).filter(same).map(({ id }) => readWatch.get(id)) : listEpisodes.all(media.season, media.episode).filter(same))
    .filter(isPlektTrackedEpisodeRow);
  const watches = rows.filter(isWatch).map((row) => {
    const link = readLink.get(row.id) || null;
    const at = Date.parse(row.watched_at);
    return { id: row.id, at, link, dayOnly: isDayOnly(row), companionAt: link ? link.play_at : isCompanionSource(row.source) ? at : null };
  }).filter((watch) => Number.isFinite(watch.at));
  const unwatches = rows.filter((row) => !isWatch(row)).map((row) => ({ id: row.id, at: Number(row.created_at || row.updated_at) || 0 }));
  const progress = progressOf[media.type].all(...coordinates(media)).filter(same).filter((row) => Number(row.position_ms) > 0);
  const covers = (row) => media.type === "movie" || row.season === null || (Number(row.season) === media.season && Number(row.episode) === media.episode);
  const deletions = listDeletions.all(media.type).filter((row) => covers(row) && same(row));
  // A newer partial turns the title back to unwatched without an unwatch of its own (Decision 75).
  const playstate = getPlaystateForMediaSync(media);
  const unwatchedState = playstate?.state === "unwatched" ? Number(playstate.updated_at) || 0 : 0;
  return {
    watches,
    unwatches,
    partlyWatchedAt: Math.max(unwatchedState, ...progress.map((row) => Number(row.updated_at) || 0)),
    deletedAt: Math.max(0, ...deletions.filter((row) => row.watched_at === null).map((row) => row.deleted_at)),
    deletedWatches: deletions.filter((row) => row.watched_at !== null),
  };
}

/** Whether every part of a matched first-sync entry already has a watch in Plekt. */
export function importedMatchIsWatched(row, match) {
  if (row.sync_class !== "first_sync") return false;
  const media = matchedMedia(match);
  return media.length > 0 && media.every((part) => storedTitle(part).watches.length > 0);
}

/** The episodes Plekt holds as watched, by TMDB show id: { "42": [[season, episode, latest watch], ...] }. */
export function watchedEpisodes(shows) {
  if (!shows.length) return {};
  const names = listShowNames.all().map((row) => ({ ...row, key: canonicalShowTitleKey(showTitleFrom(row.show_title || row.title)) }));
  return Object.fromEntries(shows.map(({ tmdbId, title }) => {
    const key = canonicalShowTitleKey(title);
    const same = sameTitle({ type: "episode", title, showTitle: title, ids: { tmdb: String(tmdbId) } });
    const latest = new Map();
    for (const name of names) {
      if (lower(name.tmdb_id) !== lower(tmdbId) && name.key !== key) continue;
      for (const row of listShowRows.all({ show_title: name.show_title, tmdb_id: name.tmdb_id, imdb_id: name.imdb_id, tvdb_id: name.tvdb_id, title: name.title })) {
        const at = Date.parse(row.watched_at);
        if (!isWatch(row) || row.season === null || row.episode === null || !Number.isFinite(at) || !isPlektTrackedEpisodeRow(row) || !same(row)) continue;
        const place = `${row.season}:${row.episode}`;
        if (!(latest.get(place)?.[2] >= at)) latest.set(place, [Number(row.season), Number(row.episode), at]);
      }
    }
    return [String(tmdbId), [...latest.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])];
  }));
}
