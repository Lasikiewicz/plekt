// The next season of a show the open account has finished, when its media servers do not have that season and Seerr
// takes a request for it. Nothing is offered on a guess: whatever could not be checked is left out until it can be.
import { getDataVersion } from "../db.js";
import { runWithConcurrency } from "./concurrency.js";
import { loadMediaConfig } from "./configStore.js";
import { getCachedShows, loadTrackedEpisodeRowsYielding, queryShowDetail } from "./dataRepo.js";
import { createDroppedTitleFilter } from "./droppedTitles.js";
import { readEpisodeOrder } from "./episodeOrder.js";
import { activeMediaConnections, loadSeerrMediaStatus, seasonEpisodeList, seerrStatusRevision, seerrTitleChange } from "./mediaAppLinks.js";
import { createPerUserState } from "./perUserState.js";
import { dismissedSeasons, seasonKey } from "./seasonDismissals.js";
import { readShowNumbering } from "./seasonSource.js";
import { fetchSiloSeriesSeasons, findSiloItem } from "./siloSyncClient.js";
import { getCachedTmdbDetails, getCachedTmdbSeason } from "./tmdbGateway.js";
import { AIRED_ORDER } from "./tvdbOrderTypes.js";
import { airDayOf, todayLocalDate } from "./watchDates.js";

// One answer checks this many shows, a few at a time, and waits this long. The page asks again for the rest.
const CHECKS_PER_ANSWER = 8;
const CHECKS_AT_ONCE = 3;
const ANSWER_MS = 12 * 1000;
// An offer is checked again soon. That a season is there or requested already changes less often.
const OFFER_KEPT_MS = 3 * 60 * 1000;
const NO_OFFER_KEPT_MS = 30 * 60 * 1000;
const UNKNOWN_KEPT_MS = 60 * 1000;
const MAX_KEPT = 1000;
// Seerr counts seasons as TMDB does, and Plekt can count them as TVDB does. The same number is the same season only
// when both start it at about the same time.
const SAME_START_DAYS = 14;
const YIELD_EVERY = 10;

const perUser = createPerUserState(() => ({ kept: new Map(), checking: new Map(), watched: { version: -1, byShow: new Map() } }), { maxEntries: 8 });

/** Whether Plekt numbers the episodes of this show in a way neither Seerr nor the media servers do. */
export function hasOwnNumbering(tvdbId) {
  const id = String(tvdbId || "");
  return Boolean(id) && (readEpisodeOrder(id).order !== AIRED_ORDER || readShowNumbering(id).translate);
}

/** Season number to the numbers of its watched episodes, without the specials. */
function watchedEpisodes(rows) {
  const seasons = new Map();
  for (const row of rows) {
    const season = Number(row.season);
    const episode = Number(row.episode);
    if (!(season > 0) || !(episode > 0) || ["unwatched", "unplayed"].includes(String(row.sync_action || "").toLowerCase())) continue;
    if (!seasons.has(season)) seasons.set(season, new Set());
    seasons.get(season).add(episode);
  }
  return seasons;
}

const hasAired = (episode) => { const day = airDayOf(episode?.air_date); return Boolean(day) && day <= todayLocalDate(); };
const inOrder = (answer) => (answer?.episodes || []).filter((episode) => Number(episode?.episode_number) > 0).sort((a, b) => a.episode_number - b.episode_number);

/** Whether every aired episode of a listed season is watched. Some shows count on across seasons, and a server may still start at 1. */
function isFinished(episodes, watched = new Set()) {
  const numbers = new Set(episodes.map((episode) => Number(episode.episode_number)));
  const isWatched = (episode, index) => watched.has(Number(episode.episode_number)) || (!numbers.has(index + 1) && watched.has(index + 1));
  return episodes.some(hasAired) && episodes.every((episode, index) => !hasAired(episode) || isWatched(episode, index));
}

/**
 * Whether what Plekt has stored already leaves room for an offer: some watched season is finished, and the one after
 * it is known, not watched and not dismissed. What is not stored counts as possible.
 */
function mayHaveOffer({ tmdbId, tvdbId, watched }, dismissed) {
  const listed = getCachedTmdbDetails({ mediaType: "tv", tmdbId })?.seasons;
  const total = (number) => Number((listed || []).find((season) => Number(season.season_number) === number)?.episode_count || 0);
  return [...watched.keys()].some((number) => {
    const next = number + 1;
    if (dismissed.has(seasonKey(tmdbId, next))) return false;
    if (listed && !total(next)) return false;
    if (listed && watched.has(next) && watched.get(next).size >= total(next)) return false;
    const episodes = inOrder(getCachedTmdbSeason({ tmdbId, tvdbId, seasonNumber: number }));
    return episodes.length ? isFinished(episodes, watched.get(number)) : watched.get(number).size >= total(number);
  });
}

/** What the open account has watched of a show. The page asks a few times in a row, so that is kept until the history changes. */
async function watchedOf(summary, readRows) {
  const cache = perUser();
  const version = getDataVersion();
  if (cache.watched.version !== version) cache.watched = { version, byShow: new Map() };
  const { byShow } = cache.watched;
  if (!byShow.has(summary.id)) {
    const detail = await queryShowDetail({ tmdbId: String(summary.tmdb_id), title: summary.title, episodeRows: await readRows() });
    const watched = watchedEpisodes(detail?.episodes || []);
    const signature = [...watched].sort(([a], [b]) => a - b).map(([season, episodes]) => `${season}:${[...episodes].sort((a, b) => a - b).join(",")}`).join("|");
    byShow.set(summary.id, { watched, signature });
  }
  return byShow.get(summary.id);
}

/** The shows worth asking about, the last watched first. `only` is one TMDB ID. Nothing outside Plekt is asked. */
async function findCandidates(only) {
  const { isDropped } = createDroppedTitleFilter();
  const dismissed = dismissedSeasons();
  const shows = (await getCachedShows()).filter((show) => Number(show.tmdb_id) > 0 && (!only || Number(show.tmdb_id) === only) && !isDropped({ ...show, media_type: "tv" }));
  let rows;
  const readRows = () => (rows ??= loadTrackedEpisodeRowsYielding());
  const candidates = [];
  for (const [index, summary] of shows.entries()) {
    if (index % YIELD_EVERY === YIELD_EVERY - 1) await new Promise((resolve) => { setImmediate(resolve); });
    const tvdbId = String(summary.tvdb_id || "");
    if (hasOwnNumbering(tvdbId)) continue;
    const show = { tmdbId: Number(summary.tmdb_id), tvdbId, title: summary.title, posterUrl: summary.poster_url || "", lastWatchedAt: summary.latest_watched_at, ...await watchedOf(summary, readRows) };
    if (mayHaveOffer(show, dismissed)) candidates.push(show);
  }
  return candidates.sort((a, b) => new Date(b.lastWatchedAt || 0) - new Date(a.lastWatchedAt || 0));
}

/** Silo is not part of the availability check, so it is asked for itself: whether it has `season` or a later one. */
async function siloHasSeason(config, { media }, season) {
  const servers = activeMediaConnections(config).filter((connection) => connection.provider === "silo");
  const answers = await Promise.all(servers.map(async (connection) => {
    const show = await findSiloItem(connection, media);
    if (!show) return false;
    const { items } = await fetchSiloSeriesSeasons({
      baseUrl: connection.baseUrl, apiKey: connection.apiKey || connection.credential, profileId: connection.profileId || connection.userId, seriesId: show.contentId, libraryId: show.libraryId,
    });
    return items.some((item) => Number(item?.season_number ?? item?.seasonNumber ?? item?.number) >= season);
  }));
  return answers.some(Boolean);
}

const NO_OFFER = Object.freeze({ kind: "none" });
const UNKNOWN = Object.freeze({ kind: "unknown" });

/** What is true of one show right now: an offer, none, or not known. */
async function checkShow(config, access, show) {
  const { body, incomplete, listed } = await loadSeerrMediaStatus(config, access, "tv", show.tmdbId);
  if (incomplete || !body.checked || body.seerrReachable !== true) return UNKNOWN;
  const last = Math.max(0, ...body.seasons.filter((season) => season.available > 0).map((season) => season.seasonNumber));
  const next = body.seasons.find((season) => season.seasonNumber === last + 1);
  if (!last || !next || !show.watched.has(last) || body.blocked) return NO_OFFER;
  if (next.held || next.downloading || !["", "declined", "completed"].includes(next.requestState)) return NO_OFFER;

  const tvdbId = listed.media.ids.tvdb || show.tvdbId;
  if (hasOwnNumbering(tvdbId)) return NO_OFFER;
  const read = async (seasonNumber) => inOrder(await seasonEpisodeList({ tmdbId: String(show.tmdbId), tvdbId, seasonNumber }));
  const [finished, coming] = await Promise.all([read(last), read(next.seasonNumber)]);
  if (!isFinished(finished, show.watched.get(last)) || !hasAired(coming[0]) || isFinished(coming, show.watched.get(next.seasonNumber))) return NO_OFFER;
  const seerrStart = Date.parse(airDayOf(listed.seasons.find((season) => season.seasonNumber === next.seasonNumber)?.airDate));
  if (!(Math.abs(seerrStart - Date.parse(airDayOf(coming[0].air_date))) <= SAME_START_DAYS * 24 * 60 * 60 * 1000)) return NO_OFFER;
  if (await siloHasSeason(config, listed, next.seasonNumber)) return NO_OFFER;
  return { kind: "offer", finished: last, season: next.seasonNumber };
}

const KEPT_MS = { offer: OFFER_KEPT_MS, none: NO_OFFER_KEPT_MS, unknown: UNKNOWN_KEPT_MS };

/** What a verdict rests on besides time: what was watched, the servers in use, and changes made through Plekt. */
const basisOf = (show) => `${seerrStatusRevision()} ${seerrTitleChange(`tv:${show.tmdbId}`)} ${show.signature}`;

function readKept({ kept }, key, show) {
  const known = kept.get(key);
  return known && known.basis === basisOf(show) && Date.now() - known.at < KEPT_MS[known.verdict.kind] ? known.verdict : null;
}

/**
 * The order to check in. What was offered before goes first, so it does not come and go. Then what is not known, the last
 * watched first, and then the oldest verdicts: a visit checks only some shows, and each one has its turn.
 */
function inTurn(shows, { kept }, keyOf) {
  const rank = (show) => {
    const known = kept.get(keyOf(show));
    if (known?.verdict.kind === "offer") return -1;
    return known?.basis === basisOf(show) ? known.at : 0;
  };
  return shows.map((show) => ({ show, at: rank(show) })).sort((a, b) => a.at - b.at).map(({ show }) => show);
}

/** Checks a show once at a time, however many pages ask, and keeps the verdict. */
function check(cache, config, access, show, key) {
  const basis = basisOf(show);
  const running = `${key} ${basis}`;
  if (cache.checking.has(running)) return cache.checking.get(running);
  const work = checkShow(config, access, show).catch((error) => {
    console.warn(`[seerr] Next season check failed for tv:${show.tmdbId}: ${error.message || error}`);
    return UNKNOWN;
  }).then((verdict) => {
    cache.kept.delete(key);
    if (cache.kept.size >= MAX_KEPT) cache.kept.delete(cache.kept.keys().next().value);
    cache.kept.set(key, { verdict, basis, at: Date.now() });
    return verdict;
  }).finally(() => cache.checking.delete(running));
  cache.checking.set(running, work);
  return work;
}

export const nextSeasonsEnabled = async () => (await loadMediaConfig({ resolveConnections: false })).requests.nextSeasons;

/**
 * `{ offers, remaining }` for the open account, or for one show with `only`. `remaining` counts the shows that were not
 * reached this time. A check that takes too long carries on, and the next answer has it.
 */
export async function readNextSeasons(access, { only = 0 } = {}) {
  const candidates = await findCandidates(only);
  const cache = perUser();
  const keyOf = (show) => `${access.connection}:${show.tmdbId}`;
  const waiting = inTurn(candidates.filter((show) => !readKept(cache, keyOf(show), show)), cache, keyOf);
  if (waiting.length) {
    const config = await loadMediaConfig();
    const until = Date.now() + ANSWER_MS;
    const told = { offer: 0, none: 0, unknown: 0 };
    // When not one of the first shows could be checked, a server is off, and the others would only wait for it as well.
    const isStopped = () => told.unknown >= CHECKS_AT_ONCE && !told.offer && !told.none;
    const work = runWithConcurrency(waiting.slice(0, CHECKS_PER_ANSWER), async (show) => {
      if (isStopped() || Date.now() > until) return;
      const verdict = await check(cache, config, access, show, keyOf(show));
      told[verdict.kind] += 1;
    }, CHECKS_AT_ONCE);
    let timer;
    await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, ANSWER_MS); })]);
    clearTimeout(timer);
    if (isStopped()) return { offers: offersOf(candidates, cache, keyOf), remaining: 0 };
  }
  return { offers: offersOf(candidates, cache, keyOf), remaining: candidates.filter((show) => !readKept(cache, keyOf(show), show)).length };
}

/** Something may have been dismissed while the shows were being checked. A saved setting, such as the switch, ends every verdict. */
function offersOf(candidates, cache, keyOf) {
  const dismissed = dismissedSeasons();
  return candidates.flatMap((show) => {
    const verdict = readKept(cache, keyOf(show), show);
    if (verdict?.kind !== "offer" || dismissed.has(seasonKey(show.tmdbId, verdict.season))) return [];
    return [{ mediaId: show.tmdbId, title: show.title, posterUrl: show.posterUrl, finished: verdict.finished, season: verdict.season }];
  });
}

export function __resetNextSeasons() {
  const cache = perUser();
  cache.kept.clear();
  cache.checking.clear();
  cache.watched.version = -1;
}
