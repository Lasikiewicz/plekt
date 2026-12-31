import { fetchWithTimeout } from "./outbound.js";
import { canReceiveState } from "./syncRoles.js";
import { getTrackerConnection, listTrackerConnections } from "./trackerConnectionRepo.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { hydrateTraktAppCredentials } from "./traktAppConfig.js";
import { watchTargetPolicy, resolveWatchSyncIntent } from "./watchSyncPolicy.js";
import { fetchPlexSeriesCopies } from "./plexSeriesCopies.js";
import { fetchEmbySeriesEpisodes } from "./embyClient.js";
import { fetchJellyfinSeriesEpisodes } from "./jellyfinClient.js";
import { AIRED_ORDER, isAlternateOrder } from "./tvdbOrderTypes.js";
import { unmonitoredLibraryDetail } from "./unmonitoredLibraryDetail.js";

/**
 * On a media item: a Map that keeps the episode lists read for it, so that a job which marks a whole show reads each list
 * once. Only for one job, because the lists of a server change.
 */
export const EPISODE_LISTS = Symbol("episode lists of this job");

export function episodeListKey(provider, section = {}, monitoredOnly = false) {
  const enforced = Boolean(section.libraryMonitoringEnforced || Array.isArray(section.monitoredLibraryIds));
  return JSON.stringify([provider, section.connectionId || "", section.baseUrl || "", monitoredOnly && enforced]);
}

// The episode lists of a show: one for each Plex library it is in, else one.
async function readSeriesLists(provider, section, seriesMedia, { fetcher, monitoredOnly = false } = {}) {
  const read = async () => {
    // The lookups carry on past some errors and note them here. An empty answer after such an error is not a missing show.
    const lookupIssues = [];
    const media = { ...seriesMedia, lookupIssues };
    const result = fetcher
      ? { copies: [await fetcher(section, media)], failures: [] }
      : await fetchPlexSeriesCopies(section, media, { monitoredOnly });
    if (result.copies.some((rows) => rows?.length)) return result;
    if (lookupIssues.some((issue) => /failed/.test(issue))) return { ...result, failures: [...result.failures, new Error("the search for the show failed")] };
    return { ...result, ambiguousTitle: lookupIssues.includes("ambiguous title") };
  };
  const kept = seriesMedia[EPISODE_LISTS];
  if (!kept) return read();
  const key = episodeListKey(provider, section, monitoredOnly);
  if (!kept.has(key)) kept.set(key, read().catch((error) => { kept.delete(key); throw error; }));
  return kept.get(key);
}

const API_BASE = "https://api.trakt.tv";
const API_VERSION = "2";
const USER_AGENT = "Plekt (https://github.com/Lasikiewicz/plekt)";

function normalizedId(value) {
  return String(value ?? "").trim().toLowerCase();
}

function positiveInteger(value) {
  if (value == null || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function episodeIdFromAired(aired = {}) {
  return String(aired.id ?? aired.episodeId ?? aired.episode_id ?? "").trim();
}

function spansMultipleEpisodes(item = {}) {
  const pairs = [
    [item.index, item.indexEnd],
    [item.IndexNumber, item.IndexNumberEnd],
    [item.IndexNumber, item.IndexNumberEnd ?? item.IndexNumberEndIncludingSpecials],
  ];
  return pairs.some(([start, end]) => end != null && Number(end) !== Number(start));
}

function plexTvdbIds(item = {}) {
  const ids = [];
  for (const entry of item.Guid || []) {
    const guid = String(entry?.id || entry || "");
    const match = guid.match(/(?:^|\.)tvdb:\/\/(\d+)(?:$|[/?#])/i);
    if (match) ids.push(match[1]);
  }
  return ids;
}

function providerEpisodeId(item = {}, provider) {
  if (provider === "plex") {
    const ids = plexTvdbIds(item);
    return ids.length === 1 ? ids[0] : "";
  }
  const providerIds = item.ProviderIds || {};
  return String(providerIds.Tvdb ?? providerIds.tvdb ?? "").trim();
}

function nativeCoordinates(item = {}, provider) {
  const season = provider === "plex" ? item.parentIndex : item.ParentIndexNumber;
  const episode = provider === "plex" ? item.index : item.IndexNumber;
  const parsedSeason = positiveInteger(season);
  const parsedEpisode = Number(episode);
  if (parsedSeason === null || !Number.isInteger(parsedEpisode) || parsedEpisode < 1) return null;
  return { season: parsedSeason, episode: parsedEpisode };
}

function nativeItemId(item = {}, provider) {
  return String(provider === "plex" ? item.ratingKey || "" : item.Id || "").trim();
}

function sourceProvider(source) {
  const normalized = String(source || "").trim().toLowerCase();
  return ["plex", "emby", "jellyfin"].find((provider) => normalized.startsWith(provider)) || "";
}

function sourceEpisodeId(media = {}) {
  let provenance = media.watchProvenance ?? media.watch_provenance ?? {};
  if (typeof provenance === "string") {
    try { provenance = JSON.parse(provenance); } catch { provenance = {}; }
  }
  const hinted = media.itemId ?? media.providerItemId ?? media.provider_item_id ?? media.item_id
    ?? provenance?.item_id;
  if (hinted != null && String(hinted).trim()) return String(hinted).trim();
  const provider = sourceProvider(media.source);
  const keyed = media.providerItems?.[provider] ?? media.provider_items?.[provider];
  const value = Array.isArray(keyed) ? keyed[0] : keyed;
  return value == null ? "" : String(value).trim();
}


function matchingSourceEpisode(items, { provider, season, episode, itemId }) {
  const list = Array.isArray(items) ? items : [];
  const targetSeason = positiveInteger(season);
  const targetEpisode = Number(episode);
  if (targetSeason === null || !Number.isInteger(targetEpisode) || targetEpisode < 1) return null;
  let matches;
  if (itemId) {
    matches = list.filter((item) => nativeItemId(item, provider) === itemId);
  } else {
    matches = list.filter((item) => {
      const coordinates = nativeCoordinates(item, provider);
      return coordinates?.season === targetSeason && coordinates?.episode === targetEpisode;
    });
  }
  if (matches.length !== 1) return null;
  const item = matches[0];
  if (spansMultipleEpisodes(item)) return null;
  const coordinates = nativeCoordinates(item, provider);
  if (!coordinates || coordinates.season !== targetSeason || coordinates.episode !== targetEpisode) return null;
  const tvdbEpisodeId = providerEpisodeId(item, provider);
  if (!nativeItemId(item, provider) || !tvdbEpisodeId) return null;
  return { tvdbEpisodeId, ...coordinates };
}

function tvdbEpisodeMatches(items, { episodeId, provider }) {
  const exactId = String(episodeId || "").trim();
  if (!exactId || !["plex", "emby", "jellyfin"].includes(provider)) return [];
  return (Array.isArray(items) ? items : []).filter((item) => providerEpisodeId(item, provider) === exactId);
}

/** Match only an exact, unique episode TVDB id in a result already scoped to the verified series. */
export function matchEpisodeOrderTarget(items, { episodeId, provider }) {
  const exactId = String(episodeId || "").trim();
  const matches = tvdbEpisodeMatches(items, { episodeId: exactId, provider });
  if (matches.length !== 1) return null;
  const item = matches[0];
  if (spansMultipleEpisodes(item)) return null;
  const id = nativeItemId(item, provider);
  const coordinates = nativeCoordinates(item, provider);
  if (!id || !coordinates) return null;
  return { id, ...coordinates, episodeId: exactId };
}

export function describeEpisodeOrderTargetMismatch(items, { episodeId, provider }) {
  const matches = tvdbEpisodeMatches(items, { episodeId, provider });
  if (matches.length > 1) return "multiple episodes in the verified series share the same TVDB episode id (duplicate or misidentified files)";
  if (matches.length === 0) return "no episode with an exact matching TVDB episode id was found in the verified series";
  if (spansMultipleEpisodes(matches[0])) return "the matched item spans multiple episodes and cannot be updated individually";
  return "no unique, single-episode exact TVDB-id match was found in the verified series";
}

// The app's episode list for the verified series was read in full, has episodes, and
// none carries this exact TVDB episode id, so the app holds no file for the episode.
function episodeListHasNoFile(rows, { episodeId, provider }) {
  if (!Array.isArray(rows) || !rows.length || rows.incomplete) return false;
  return tvdbEpisodeMatches(rows, { episodeId, provider }).length === 0;
}

const PROVIDER_LABELS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin" };

function airedLabel(aired) {
  const pad = (value) => (value == null ? "?" : String(value).padStart(2, "0"));
  return `TVDB episode ${episodeIdFromAired(aired)} (aired S${pad(aired.season)}E${pad(aired.episode)})`;
}

function noFileDetail(provider, aired, rows = []) {
  const unknown = rows.filter((item) => !providerEpisodeId(item, provider)).length;
  return `No matching episode was found: ${PROVIDER_LABELS[provider] || provider} has no file for ${airedLabel(aired)} in this series, so it was skipped`
    + (unknown ? `. Episodes there without a TVDB episode ID: ${unknown}. They cannot be compared` : "");
}

function noShowDetail(provider, aired) {
  return `No matching episode was found: ${PROVIDER_LABELS[provider] || provider} does not have this show, so ${airedLabel(aired)} was skipped`;
}

function mappingWarning(destination, aired, reason) {
  const season = aired.season == null ? "?" : aired.season;
  const episode = aired.episode == null ? "?" : aired.episode;
  return new Error(`DVD order mapping warning: ${destination} cannot safely match TVDB episode ${aired.id} (S${season}E${episode}): ${reason}`);
}

// Trakt could not be asked, or did not answer. Without a proven Trakt episode nothing may be sent, but it can be retried.
const retryLater = (error) => Object.assign(error, { retryable: true });

function isConfigured(config, provider) {
  const section = config?.[provider] || {};
  if (section.disabled) return false;
  if (provider === "plex") return Boolean(section.baseUrl && section.token);
  return Boolean(section.baseUrl && section.apiKey && section.userId);
}

// A target list can name the app or one server of it.
function destinationAllowed(media, provider, section = {}) {
  return !Array.isArray(media?.syncTargets) || [provider, section.connectionId, `legacy:${provider}`].some((id) => id && media.syncTargets.includes(id));
}

async function traktGet(path, connection) {
  const response = await fetchWithTimeout(`${API_BASE}${path}`, {
    lane: "interactive",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      "trakt-api-version": API_VERSION,
      "trakt-api-key": connection.clientId,
      authorization: `Bearer ${connection.accessToken}`,
    },
  }, 20_000);
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function fetchTraktEpisode(connection, aired) {
  const episodeId = episodeIdFromAired(aired);
  if (!episodeId) throw mappingWarning("Trakt", aired, "the aired-order TVDB episode id is missing");
  const { response, body: rows } = await traktGet(`/search/tvdb/${encodeURIComponent(episodeId)}?type=episode&extended=full&limit=10`, connection);
  if (!response.ok) throw retryLater(mappingWarning("Trakt", aired, `the exact-id lookup returned HTTP ${response.status}`));
  if (Number(response.headers.get("x-pagination-item-count") || 0) > (Array.isArray(rows) ? rows.length : 0)) throw mappingWarning("Trakt",aired,"the episode lookup was truncated");
  const matches = (Array.isArray(rows) ? rows : []).filter((row) => {
    const episode = row?.episode;
    return normalizedId(episode?.ids?.tvdb) === normalizedId(episodeId);
  });
  if (matches.length !== 1) throw mappingWarning("Trakt", aired, matches.length ? "the exact TVDB episode is ambiguous" : "Trakt did not return the exact TVDB episode");
  const { episode } = matches[0];
  let traktShowId = String(matches[0]?.show?.ids?.trakt || "").trim();
  if (!traktShowId) {
    const { response: showSearchResponse, body: showRows } = await traktGet(
      `/search/tvdb/${encodeURIComponent(String(aired.seriesId))}?type=show&extended=full&limit=10`,
      connection,
    );
    if (!showSearchResponse.ok) throw retryLater(mappingWarning("Trakt", aired, `the parent series lookup returned HTTP ${showSearchResponse.status}`));
    if (Number(showSearchResponse.headers.get("x-pagination-item-count") || 0) > (Array.isArray(showRows) ? showRows.length : 0)) throw mappingWarning("Trakt",aired,"the series lookup was truncated");
    const exactShows = (Array.isArray(showRows) ? showRows : []).filter((row) => normalizedId(row?.show?.ids?.tvdb) === normalizedId(aired.seriesId));
    if (exactShows.length !== 1) throw mappingWarning("Trakt", aired, "the parent series TVDB id did not resolve uniquely");
    traktShowId = String(exactShows[0]?.show?.ids?.trakt || "").trim();
  }
  if (!traktShowId) throw mappingWarning("Trakt", aired, "the exact episode result did not identify its parent series");
  const { response: showResponse, body: showResult } = await traktGet(`/shows/${encodeURIComponent(traktShowId)}?extended=full`, connection);
  if (!showResponse.ok) throw retryLater(mappingWarning("Trakt", aired, `the parent series verification returned HTTP ${showResponse.status}`));
  const show = showResult?.show || showResult;
  if (normalizedId(show?.ids?.trakt) !== normalizedId(traktShowId)
    || normalizedId(show?.ids?.tvdb) !== normalizedId(aired.seriesId)) {
    throw mappingWarning("Trakt", aired, "the Trakt parent series does not match the expected TVDB series id");
  }
  const season = positiveInteger(episode.season);
  const number = Number(episode.number);
  const traktEpisodeId = String(episode.ids?.trakt || "").trim();
  const tmdbId = String(show.ids?.tmdb || "").trim();
  if (season === null || !Number.isInteger(number) || number < 1 || !traktEpisodeId || !show.ids?.trakt || !tmdbId) {
    throw mappingWarning("Trakt", aired, "the exact episode result lacks verified Trakt ids or coordinates");
  }
  const {response:leafResponse,body:leaf} = await traktGet(`/shows/${encodeURIComponent(traktShowId)}/seasons/${season}/episodes/${number}?extended=full`,connection);
  if (!leafResponse.ok && leafResponse.status !== 404) throw retryLater(mappingWarning("Trakt", aired, `the episode verification returned HTTP ${leafResponse.status}`));
  if (!leafResponse.ok || normalizedId(leaf?.ids?.trakt) !== normalizedId(traktEpisodeId) || normalizedId(leaf?.ids?.tvdb) !== normalizedId(episodeId)) throw mappingWarning("Trakt",aired,"the episode does not belong to the verified parent series and native coordinates");
  return {
    id: traktEpisodeId,
    showId: traktShowId,
    episodeId,
    season,
    episode: number,
    traktOverride: { tmdb_id: tmdbId, season, episode: number, tvdb_episode_id: episodeId, trakt_episode_id: traktEpisodeId },
  };
}

// The episode's item in each copy of the show, or why this app gets no write. Every copy is matched on its own, because an
// episode that is there twice in one list is a wrong file. A target never refuses the watch itself: the other apps and the
// history still get it. An app that could not be read is `incomplete`, so its write fails and can be retried. An app that
// was read in full gets nothing when the show or the episode is not there, or is there but cannot be told apart.
function matchInCopies({ copies, failures = [], unmonitoredLibraryIds = [], ambiguousTitle = false }, { provider, aired, episodeId }) {
  const label = PROVIDER_LABELS[provider] || provider;
  const targets = [];
  const unread = failures.map((error) => error?.message || String(error));
  const problems = [];
  for (const rows of copies) {
    const target = matchEpisodeOrderTarget(rows, { episodeId, provider });
    if (target) targets.push(target);
    else if (rows?.incomplete) unread.push("not every episode could be read");
    else if (rows?.length && !episodeListHasNoFile(rows, { episodeId, provider })) problems.push(describeEpisodeOrderTargetMismatch(rows, { episodeId, provider }));
  }
  if (targets.length) {
    if (problems.length || unread.length) console.warn(`Episode order: a copy of the show on ${label} was left out; ${problems[0] || unread[0]}`);
    return { targets };
  }
  if (unread.length) return { targets, incomplete: true, skipped: `${label} was not changed, because a copy of the show that may have this episode could not be read (${unread[0]}). Retry it later.` };
  if (!problems.length && ambiguousTitle) problems.push("more than one show there has this title, and none has the show's TVDB ID");
  if (problems.length) return { targets, skipped: `${mappingWarning(label, aired, problems[0]).message}. Nothing was changed on ${label}` };
  if (copies.some((rows) => rows?.length)) return { targets, skipped: noFileDetail(provider, aired, copies.flat()) };
  return { targets, skipped: unmonitoredLibraryDetail(label, { type: "episode" }, unmonitoredLibraryIds) || noShowDetail(provider, aired) };
}

/**
 * Read-only preflight for one aired-order episode. Provider series APIs scope
 * their returned episode lists to a series identity established from media.
 * A target that has no proven item is given in `skipped` or `traktProblem` and never stops the others.
 */
export async function resolveEpisodeOrderTargets({ aired = {}, media = {}, config = {}, stateType = "watched", dependencies = {} } = {}) {
  const episodeId = episodeIdFromAired(aired);
  const seriesId = String(aired.seriesId ?? aired.series_id ?? "").trim();
  if (!episodeId || !seriesId) throw mappingWarning("all destinations", aired, "an exact TVDB episode id and parent series id are required");

  const {
    provider_items: _providerItems,
    providerItems: _camelProviderItems,
    provider_item_id: _providerItemId,
    providerItemId: _camelProviderItemId,
    item_id: _itemId,
    itemId: _camelItemId,
    ...mediaForSeries
  } = media;
  const seriesMedia = {
    ...mediaForSeries,
    type: "episode",
    media_type: "episode",
    ids: {
      tvdb: seriesId,
      ...(media.show_tmdb_id || media.showTmdbId ? { tmdb: String(media.show_tmdb_id || media.showTmdbId) } : {}),
      ...(media.show_imdb_id || media.showImdbId ? { imdb: String(media.show_imdb_id || media.showImdbId) } : {}),
    },
    tvdb_id: seriesId,
    show_tvdb_id: seriesId,
    tvdb: seriesId,
    season: positiveInteger(aired.season),
    episode: Number(aired.episode),
    title: media.show_title || media.showTitle || media.title || aired.name || "",
  };
  const providerItems = {};
  const targets = {};

  const syncEnabled = dependencies.watchedPlayedSyncEnabled?.() ?? watchedPlayedSyncEnabled();
  // As in the dispatch: a restore goes to every server, also one that takes no changes otherwise.
  const isRestore = String(media.source || "").trim().toLowerCase().startsWith("restore");
  const configured = ["plex", "emby", "jellyfin"].filter((provider) => (
    (isRestore || syncEnabled) && isConfigured(config, provider)
    && (isRestore || canReceiveState(config, provider, stateType))
    && destinationAllowed(media, provider, config[provider])
    && watchTargetPolicy({target:provider,connectionId:config[provider].connectionId || "",config,intent:resolveWatchSyncIntent(media),state:stateType}).decision === "send"
  ));
  const fetchers = {
    emby: fetchEmbySeriesEpisodes,
    jellyfin: fetchJellyfinSeriesEpisodes,
    ...(dependencies.fetchEpisodes || {}),
  };
  const skipped = {};
  const incomplete = [];
  const fetched = await Promise.all(configured.map(async (provider) => {
    try {
      const read = await readSeriesLists(provider, config[provider], seriesMedia, { fetcher: fetchers[provider], monitoredOnly: true });
      return [provider, matchInCopies(read, { provider, aired, episodeId })];
    } catch (error) {
      return [provider, matchInCopies({ copies: [], failures: [error || new Error("the episode list could not be read")] }, { provider, aired, episodeId })];
    }
  }));
  for (const [provider, { targets: found, skipped: detail, incomplete: partlyRead }] of fetched) {
    const [target] = found;
    if (!target) {
      // Never let this app fall back to the aired numbers: under its own order
      // they can name a different episode.
      skipped[provider] = detail;
      if (partlyRead) incomplete.push(provider);
      continue;
    }
    providerItems[provider] = found.map((item) => item.id);
    targets[provider] = { id: target.id, season: target.season, episode: target.episode, episodeId };
  }

  const listConnections = dependencies.listTrackerConnections || listTrackerConnections;
  let traktProblem = null;
  // Trackers get no resume positions.
  const trackerConnections = syncEnabled && stateType !== "progress"
    ? listConnections().filter((connection) => connection.status === "connected" && destinationAllowed(media, connection.provider))
    : [];
  for (const connection of trackerConnections) {
    // Simkl has no read API that proves a unique episode from its TVDB id, so
    // it is skipped for non-Aired orders (the dispatcher records the skip)
    // rather than blocking the watch for every other destination.
    if (connection.provider === "simkl") continue;
    if (connection.provider === "trakt") {
      try {
        const getConnection = dependencies.getTrackerConnection || getTrackerConnection;
        const storedConnection = getConnection("trakt", { includeCredentials: true });
        const authenticatedConnection = (dependencies.hydrateTraktAppCredentials || hydrateTraktAppCredentials)(storedConnection);
        if (!authenticatedConnection?.clientId || !authenticatedConnection?.accessToken) {
          throw retryLater(mappingWarning("Trakt", aired, "connected account credentials are unavailable for a read-only exact-id lookup"));
        }
        const target = await (dependencies.fetchTraktEpisode || fetchTraktEpisode)(authenticatedConnection, aired);
        targets.trakt = { id: target.id, showId: target.showId, season: target.season, episode: target.episode, episodeId };
        targets.traktOverride = target.traktOverride;
      } catch (error) {
        const proven = String(error?.message || "").startsWith("DVD order mapping warning:");
        traktProblem = {
          detail: proven ? error.message : mappingWarning("Trakt", aired, error?.message || "the lookup failed").message,
          retryable: !proven || error.retryable === true,
        };
      }
    }
  }

  return { providerItems, targets, skipped, incomplete, traktProblem };
}

const SILO_EPISODE_CONTENT_ID = /^episode-tvdb-(\d+)-(\d+)-(\d+)$/i;

function siloContentIds(media = {}) {
  const ids = [media.itemId, media.providerItemId, media.provider_item_id, media.item_id];
  for (const map of [media.providerItems, media.provider_items]) {
    for (const [key, value] of Object.entries(map && typeof map === "object" ? map : {})) {
      if (key === "silo" || key.startsWith("silo:")) ids.push(...(Array.isArray(value) ? value : [value]));
    }
  }
  return [...new Set(ids.map((id) => String(id ?? "").trim()).filter((id) => SILO_EPISODE_CONTENT_ID.test(id)))];
}

/**
 * Silo numbers episodes in TVDB aired order: its episode content id is
 * episode-tvdb-<series>-<aired season>-<aired episode>, whatever order the show is set to in Plekt.
 * The content id (or, without one, the reported numbers) must name exactly one aired episode of the series.
 */
export function siloAiredEpisode(catalogue = {}, media = {}) {
  const contentIds = siloContentIds(media);
  if (contentIds.length > 1) throw mappingWarning("Silo", media, "the Silo item ids name more than one episode");
  let season = positiveInteger(media.season);
  let episode = Number(media.episode);
  const seriesId = String(catalogue.tvdbId ?? catalogue.seriesId ?? media.show_tvdb_id ?? media.showTvdbId ?? "").trim();
  if (contentIds.length === 1) {
    const [, idSeries, idSeason, idEpisode] = contentIds[0].match(SILO_EPISODE_CONTENT_ID);
    if (seriesId && normalizedId(idSeries) !== normalizedId(seriesId)) throw mappingWarning("Silo", media, "the Silo item belongs to a different TVDB series");
    const reportedSeason = season;
    const reportedEpisode = episode;
    season = Number(idSeason);
    episode = Number(idEpisode);
    if ((reportedSeason !== null && reportedSeason !== season) || (Number.isInteger(reportedEpisode) && reportedEpisode > 0 && reportedEpisode !== episode)) {
      throw mappingWarning("Silo", media, "the reported numbers conflict with the Silo item id");
    }
  }
  if (season === null || !Number.isInteger(episode) || episode < 1) throw mappingWarning("Silo", media, "the Silo episode numbers are missing");
  const official = catalogue?.orders?.[AIRED_ORDER];
  if (!Array.isArray(official)) throw mappingWarning("Silo", media, "the aired-order catalogue is missing");
  const matches = official.filter((item) => item.season === season && item.episode === episode);
  if (matches.length !== 1) throw mappingWarning("Silo", media, matches.length ? "more than one aired episode has these numbers" : "no aired episode has these numbers");
  return matches[0];
}

/**
 * A play with no media-server item (manual, tracker) carries the show's TVDB id and its numbers in the
 * show's alternate order (such as DVD). Those numbers pick one episode in that order's TVDB table; TVDB gives
 * the same episode id in aired order, so that aired episode is the play's episode. Plekt's saved links are
 * used, so a manual mapping wins and an aired episode claimed twice stays unproven.
 */
export function airedEpisodeForAlternateNumbers(catalogue = {}, { order, links, media = {} } = {}) {
  if (!isAlternateOrder(order) || !Array.isArray(links)) return null;
  const season = positiveInteger(media.season);
  const episode = Number(media.episode);
  if (season === null || !Number.isInteger(episode) || episode < 1) return null;
  const sourceMatches = (catalogue?.orders?.[order] || []).filter((item) => item.season === season && item.episode === episode);
  // The order has no episode at these numbers, so they can only be the actual (aired) episode: match that.
  if (sourceMatches.length === 0) {
    const actual = (catalogue?.orders?.[AIRED_ORDER] || []).filter((item) => item.season === season && item.episode === episode);
    return actual.length === 1 ? actual[0] : null;
  }
  if (sourceMatches.length !== 1) return null;
  const link = links.find((item) => item.dvdId === sourceMatches[0].id);
  if (!link) return null;
  const airedMatches = (catalogue?.orders?.[AIRED_ORDER] || []).filter((item) => item.id === link.airedId);
  return airedMatches.length === 1 ? airedMatches[0] : null;
}

/** Resolve an inbound episode's numbers to one exact aired TVDB episode. Media-server events use their native item id. */
export async function resolveSourceOrderEpisode({ media = {}, config = {}, catalogue = {}, order = "", links = null, dependencies = {} } = {}) {
  const provider = sourceProvider(media.source);
  if (String(media.source || "").trim().toLowerCase().startsWith("silo")) return siloAiredEpisode(catalogue, media);
  if (!provider) {
    const aired = airedEpisodeForAlternateNumbers(catalogue, { order, links, media });
    if (aired) return aired;
    throw mappingWarning("source", media, "only Plex, Emby, Jellyfin, and Silo source events can be resolved, and these numbers are not one exact episode in the show's alternate order");
  }
  const seriesId = String(catalogue.tvdbId ?? catalogue.seriesId ?? media.show_tvdb_id ?? media.showTvdbId ?? "").trim();
  if (!seriesId) {
    throw mappingWarning(provider, media, "the verified TVDB series id is missing");
  }
  const explicitSeriesId = String(media.show_tvdb_id ?? media.showTvdbId ?? media.seriesId ?? media.series_id ?? "").trim();
  if (explicitSeriesId && normalizedId(explicitSeriesId) !== normalizedId(seriesId)) {
    throw mappingWarning(provider, media, "the source event parent series conflicts with the TVDB catalogue");
  }
  const { provider_items: _providerItems, providerItems: _camelProviderItems, provider_item_id: _providerItemId,
    providerItemId: _camelProviderItemId, item_id: _itemId, itemId: _camelItemId, ...mediaForSeries } = media;
  const seriesMedia = {
    ...mediaForSeries,
    type: "episode",
    media_type: "episode",
    ids: {
      tvdb: seriesId,
      ...(media.show_tmdb_id || media.showTmdbId ? { tmdb: String(media.show_tmdb_id || media.showTmdbId) } : {}),
      ...(media.show_imdb_id || media.showImdbId ? { imdb: String(media.show_imdb_id || media.showImdbId) } : {}),
    },
    tvdb_id: seriesId,
    show_tvdb_id: seriesId,
    season: media.season,
    episode: media.episode,
    title: media.show_title || media.showTitle || media.title || "",
  };
  const fetcher = (dependencies.fetchEpisodes || {})[provider] || {
    emby: fetchEmbySeriesEpisodes,
    jellyfin: fetchJellyfinSeriesEpisodes,
  }[provider];
  const itemId = sourceEpisodeId(media);
  // One list per copy of the show: Plex has one for each library it is in. Without an item ID the numbers have to mean
  // the same episode in every monitored copy, so all of them have to be read.
  let sourceLists;
  try {
    const { copies, failures } = await readSeriesLists(provider, config?.[provider] || {}, seriesMedia, { fetcher, monitoredOnly: !itemId });
    if (!itemId && failures.length) throw failures[0];
    sourceLists = copies;
  } catch (error) {
    throw mappingWarning(provider, media, error?.message || "the source series episode list could not be read");
  }
  const sourceMatches = sourceLists
    .map((items) => matchingSourceEpisode(items, { provider, season: media.season, episode: media.episode, itemId }))
    .filter(Boolean);
  // Copies that give these numbers to different episodes prove nothing.
  const sourceMatch = new Set(sourceMatches.map((match) => match.tvdbEpisodeId)).size === 1 ? sourceMatches[0] : null;
  if (!sourceMatch) {
    throw mappingWarning(provider, media, itemId
      ? "the source item id was missing, ambiguous, multi-episode, or conflicted with its native coordinates"
      : "the native source coordinates did not identify one exact TVDB episode");
  }
  const official = catalogue?.orders?.official;
  if (!Array.isArray(official)) throw mappingWarning(provider, media, "the official-order catalogue is missing");
  const airedMatches = official.filter((episode) => normalizedId(episode?.id) === normalizedId(sourceMatch.tvdbEpisodeId)
    && normalizedId(episode?.seriesId ?? seriesId) === normalizedId(seriesId));
  if (airedMatches.length !== 1) {
    throw mappingWarning(provider, media, airedMatches.length ? "the TVDB episode occurs more than once in the official catalogue" : "the exact source TVDB episode is absent from the official catalogue");
  }
  return airedMatches[0];
}
