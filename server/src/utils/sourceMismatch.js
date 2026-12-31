import { db } from "../db.js";
import { getTmdbSeasonEpisodes } from "./tmdbGateway.js";
import { getTvdbSeasonEpisodes } from "./tvdbGateway.js";
import { enqueueSourceMismatchReview } from "./manualWatchReview.js";
import { readShowNumbering } from "./seasonSource.js";

// One result per show and import run. A run ends without telling this module, so
// a run nothing has asked about for an hour is dropped when a new one is stored.
const RUN_IDLE_MS = 60 * 60 * 1000;
const seenByRun = new Map();
function seenInRun(runKey, showKey) {
  const run = seenByRun.get(runKey);
  if (run) run.usedAt = Date.now();
  return run?.results.get(showKey);
}
function rememberInRun(runKey, showKey, result) {
  const now = Date.now();
  let run = seenByRun.get(runKey);
  if (!run) {
    for (const [key, { usedAt }] of seenByRun) if (now - usedAt > RUN_IDLE_MS) seenByRun.delete(key);
    run = { results: new Map() };
    seenByRun.set(runKey, run);
  }
  run.usedAt = now;
  run.results.set(showKey, result);
  return result;
}
export const sourceMismatchRunCount = () => seenByRun.size;

// The unary plus signs keep SQLite on the two id indexes. Left to choose, it read
// every episode in date order, which took 100 ms per incoming episode on a large
// history. Rows with one date stay in rowid order, as that date index gave them.
const showRowsStmt = db.prepare(`
  SELECT id, title, show_title, episode_title, season, episode, imdb_id, tmdb_id, tvdb_id, watched_at
  FROM watch_history
  WHERE +media_type='episode' AND +sync_action='watched'
    AND ((@tmdb <> '' AND tmdb_id=@tmdb) OR (@tvdb <> '' AND tvdb_id=@tvdb))
  ORDER BY +watched_at DESC, rowid LIMIT 500
`);
export const newestShowWatches = ({ tmdb = "", tvdb = "" } = {}) => showRowsStmt.all({ tmdb, tvdb });

function clean(value) { return String(value ?? "").trim(); }
function idsOf(media = {}) {
  const ids = media.ids || {};
  return { tmdb: clean(media.showIds?.tmdb || ids.tmdb || media.tmdb_id), tvdb: clean(media.showIds?.tvdb || ids.tvdb || media.tvdb_id) };
}
function episodeNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}
function normalizeEpisodes(result) {
  return (Array.isArray(result?.episodes) ? result.episodes : []).map((item) => ({
    season: episodeNumber(item.season_number ?? item.seasonNumber),
    episode: episodeNumber(item.episode_number ?? item.number),
    title: clean(item.name),
    airDate: clean(item.air_date ?? item.aired),
  })).filter((item) => item.season !== null && item.episode !== null);
}
function titleKey(value) { return clean(value).toLocaleLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "").trim(); }

// Only called at inbound episode boundaries. Same-number title differences are
// deliberately ignored: episode titles vary between providers routinely.
export async function checkIncomingEpisodeSourceMismatch(media = {}, {
  runKey = "default",
  loadTmdbSeasonEpisodes = getTmdbSeasonEpisodes,
  loadTvdbSeasonEpisodes = getTvdbSeasonEpisodes,
} = {}) {
  if (String(media.type || media.media_type).toLowerCase() !== "episode") return { status: "no_match" };
  const season = episodeNumber(media.season);
  const episode = episodeNumber(media.episode);
  const ids = idsOf(media);
  if (season === null || episode === null || (!ids.tmdb && !ids.tvdb)) return { status: "unknown" };
  const showKey = `${ids.tmdb}:${ids.tvdb}`;
  const seen = seenInRun(runKey, showKey);
  if (seen) return seen;
  const incomingTitle = clean(media.episodeTitle || media.episode_title);
  if (!incomingTitle) return { status: "unknown" };
  const incomingKey = titleKey(incomingTitle);
  const stored = newestShowWatches(ids).find((row) => titleKey(row.episode_title) === incomingKey);
  if (!stored || (Number(stored.season) === season && Number(stored.episode) === episode)) return { status: "no_match" };
  const rowNumbering = readShowNumbering(ids.tvdb || ids.tmdb).rowNumbering;
  const alternate = rowNumbering === "tmdb" ? "tvdb" : "tmdb";
  if ((alternate === "tmdb" && !ids.tmdb) || (alternate === "tvdb" && !ids.tvdb)) {
    return rememberInRun(runKey, showKey, { status: "unknown" });
  }
  const lookup = alternate === "tmdb"
    ? loadTmdbSeasonEpisodes({ tmdbId: ids.tmdb, seasonNumber: season, lane: "sync" })
    : loadTvdbSeasonEpisodes({ tvdbId: ids.tvdb, seasonNumber: season, lane: "sync" });
  try {
    const otherEpisodes = normalizeEpisodes(await lookup);
    const other = otherEpisodes.find((item) => titleKey(item.title) === incomingKey);
    if (!other || other.season !== season || other.episode !== episode) {
      return rememberInRun(runKey, showKey, { status: "no_match" });
    }
    const signature = JSON.stringify(ids);
    const reviewMedia = {
      ...media,
      type: "episode",
      showTitle: media.showTitle || media.show_title || "",
      ids,
      mismatch: { stored: { season: stored.season, episode: stored.episode }, incoming: { season, episode }, otherSource: alternate, other, ids },
      reviewKind: "source_mismatch",
      reviewSourceIds: signature,
    };
    const queued = enqueueSourceMismatchReview(reviewMedia, { fingerprint: signature });
    return rememberInRun(runKey, showKey, { status: "match", queued: Boolean(queued.queued), review: queued.review });
  } catch (error) {
    return rememberInRun(runKey, showKey, { status: "unknown", error: error.message || String(error) });
  }
}
