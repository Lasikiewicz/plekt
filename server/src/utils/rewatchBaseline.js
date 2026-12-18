// Show rewatch baseline readers (plan/active/show-rewatch, Step 4). One
// show-scoped read per connection returns every episode's played flag, so a
// whole-show Start costs a few paged requests per server, never one request per
// episode. Readers never write.
//
//   plex      fetchPlexSeriesEpisodes   (one series lookup + /allLeaves)
//   emby      fetchEmbySeriesEpisodes   (series lookup + recursive Episode items)
//   jellyfin  fetchJellyfinSeriesEpisodes (series lookup + recursive Episode items)
//   silo      findSiloItem(series) + seasons + one request per season
//
// A reader resolves to { found, conclusive, episodes: Map("season:episode" -> state) }
// or throws when the server cannot be read (offline, auth). A state is
// { watched, itemId, watchedAt, resumeMs }. `conclusive` is false when a lookup
// step failed or was ambiguous, so "not there" cannot be trusted.
import { fetchPlexSeriesEpisodes, plexSectionMonitored } from "./plexClient.js";
import { fetchEmbySeriesEpisodes } from "./embyClient.js";
import { fetchJellyfinSeriesEpisodes } from "./jellyfinClient.js";
import { fetchSiloSeasonEpisodes, fetchSiloSeriesSeasons, findSiloItem } from "./siloSyncClient.js";

const text = (value) => String(value ?? "").trim();
const int = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));
export const coordinateKey = (season, episode) => `${int(season)}:${int(episode)}`;
const isoFromSeconds = (value) => (Number(value) > 0 ? new Date(Number(value) * 1000).toISOString() : null);
const isoFrom = (value) => {
  const parsed = Date.parse(text(value));
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : null;
};

// The lookup media for a show: Plekt episode media carries show IDs in `ids`.
export function showLookupMedia(run = {}) {
  return {
    type: "episode", source: "manual", isValid: true, lane: "interactive",
    title: run.show_title, showTitle: run.show_title,
    ids: { imdb: run.show_imdb_id || undefined, tmdb: run.show_tmdb_id || undefined, tvdb: run.show_tvdb_id || undefined },
  };
}

function collect(items, map) {
  const episodes = new Map();
  for (const item of items || []) {
    const state = map(item);
    if (!state || state.season == null || state.episode == null) continue;
    episodes.set(coordinateKey(state.season, state.episode), state);
  }
  return episodes;
}

// Lookups that swallow an error record it in lookupIssues.
const strictLookup = (run) => ({ ...showLookupMedia(run), lookupIssues: [] });

async function readPlex(connection, run) {
  const media = strictLookup(run);
  // The write honours the connection's monitored libraries, so the read must
  // too: a copy in an unmonitored section is "not on this server", not a
  // watched target whose reset can never succeed.
  const items = (await fetchPlexSeriesEpisodes(connection, media))
    .filter((item) => plexSectionMonitored(connection, item.librarySectionID));
  return { found: items.length > 0, conclusive: !media.lookupIssues.length, episodes: collect(items, (item) => ({
    season: int(item.parentIndex), episode: int(item.index), itemId: text(item.ratingKey),
    watched: Number(item.viewCount || 0) > 0, watchedAt: isoFromSeconds(item.lastViewedAt), resumeMs: int(item.viewOffset),
  })) };
}

const embyLike = (fetcher) => async (connection, run) => {
  const media = strictLookup(run);
  const items = await fetcher(connection, media);
  return { found: items.length > 0, conclusive: !media.lookupIssues.length, episodes: collect(items, (item) => ({
    season: int(item.ParentIndexNumber), episode: int(item.IndexNumber), itemId: text(item.Id),
    watched: item.UserData?.Played === true, watchedAt: isoFrom(item.UserData?.LastPlayedDate),
    resumeMs: item.UserData?.PlaybackPositionTicks ? Math.round(Number(item.UserData.PlaybackPositionTicks) / 10_000) : null,
  })) };
};

function siloPlayed(item = {}) {
  const state = item.user_state || item.userState || {};
  const data = item.user_data || item.userData || {};
  const flag = state.played ?? data.played ?? state.is_played ?? data.is_played ?? state.watched ?? data.watched ?? item.played ?? item.watched;
  return flag === true;
}

async function readSilo(connection, run) {
  const series = await findSiloItem(connection, { ...showLookupMedia(run), type: "series", title: run.show_title });
  const seriesId = text(series?.contentId || series?.id);
  if (!seriesId) return { found: false, conclusive: Boolean(connection.baseUrl && (connection.apiKey || connection.credential)), episodes: new Map() };
  const base = {
    baseUrl: connection.baseUrl, apiKey: connection.apiKey || connection.credential,
    profileId: text(connection.profileId || connection.remoteUserId || connection.userId), seriesId, libraryId: text(series.libraryId),
  };
  const seasons = await fetchSiloSeriesSeasons(base);
  const items = [];
  for (const season of seasons.items || []) {
    const number = int(season.season_number ?? season.seasonNumber ?? season.index);
    if (number == null) continue;
    const page = await fetchSiloSeasonEpisodes({ ...base, seasonNumber: number });
    for (const item of page.items || []) items.push({ ...item, __season: number });
  }
  return { found: items.length > 0, episodes: collect(items, (item) => ({
    season: int(item.season_number ?? item.__season), episode: int(item.episode_number ?? item.episodeNumber ?? item.index),
    itemId: text(item.content_id || item.contentId || item.id), watched: siloPlayed(item),
    watchedAt: isoFrom((item.user_state || item.userState || {}).last_played_at), resumeMs: null,
  })) };
}

export const REWATCH_BASELINE_READERS = Object.freeze({
  plex: readPlex,
  emby: embyLike(fetchEmbySeriesEpisodes),
  jellyfin: embyLike(fetchJellyfinSeriesEpisodes),
  silo: readSilo,
});
