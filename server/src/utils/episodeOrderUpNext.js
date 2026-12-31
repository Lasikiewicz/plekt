import { alternateOrderShowId, readEpisodeOrder, episodeOrderRevision, orderLinks } from "./episodeOrder.js";
import { getCachedTvdbOrderCatalogue, getTvdbOrderCatalogue } from "./tvdbOrderGateway.js";
import { matchEpisodeOrderTarget } from "./episodeOrderTargets.js";
import { fetchPlexSeriesCopies } from "./plexSeriesCopies.js";
import { fetchEmbySeriesEpisodes } from "./embyClient.js";
import { fetchJellyfinSeriesEpisodes } from "./jellyfinClient.js";
import { getCachedTmdbDetails as cachedDetails, getCachedTmdbSeason as cachedSeason } from "./tmdbGateway.js";

import { airDayOf } from "./watchDates.js";
import { normalizeUpNextCandidate } from "./upNextIdentity.js";

const idOf = item => String(item.show_tvdb_id || item.tvdb_id || item.ids?.tvdb || "");
function airedCatalogue(id) {
  return id && readEpisodeOrder(id).order !== "official" ? getCachedTvdbOrderCatalogue(id) : null;
}
export function orderDisplayMap(tvdbId, catalogueOverride = null) {
  const id = String(tvdbId || "").trim();
  if (!id) return null;
  const saved = readEpisodeOrder(id);
  if (saved.order === "official") return null;
  const catalogue = catalogueOverride || getCachedTvdbOrderCatalogue(id);
  const displayList = catalogue?.orders?.[saved.order];
  const officialList = catalogue?.orders?.official;
  if (!Array.isArray(displayList) || !displayList.length || !Array.isArray(officialList)) return null;
  const links = orderLinks(catalogue, saved, saved.order);
  const airedById = new Map(officialList.map((ep) => [ep.id, ep]));
  const linkByDvdId = new Map(links.map((link) => [link.dvdId, airedById.get(link.airedId)]));
  const displayByAiredKey = new Map();
  const seasons = new Map();
  for (const ep of displayList) {
    if (!(ep.season > 0) || !(ep.episode > 0)) continue;
    const aired = linkByDvdId.get(ep.id);
    if (!aired || !(aired.season > 0) || !(aired.episode > 0)) continue;
    displayByAiredKey.set(`${aired.season}:${aired.episode}`, { season: ep.season, episode: ep.episode });
    if (!seasons.has(ep.season)) seasons.set(ep.season, []);
    seasons.get(ep.season).push({
      season_number: aired.season,
      episode_number: aired.episode,
      display_season: ep.season,
      display_episode: ep.episode,
      name: ep.name || aired.name || "",
      air_date: aired.air_date || ep.air_date || "",
    });
  }
  const orderedSeasons = [...seasons.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seasonNumber, episodes]) => ({
      season_number: seasonNumber,
      episodes: episodes.sort((a, b) => a.display_episode - b.display_episode),
    }));
  return { order: saved.order, displayByAiredKey, seasons: orderedSeasons };
}
export function orderDetails(options) {
  const details = cachedDetails(options);
  const catalogue = airedCatalogue(options.ids?.tvdbId || details?.external_ids?.tvdb_id);
  return catalogue ? { ...details, seasons: [...new Set(catalogue.orders.official.map(e => e.season))].map(season_number => ({ season_number })) } : details;
}
export function orderSeason(options) {
  const catalogue = airedCatalogue(options.tvdbId);
  return catalogue ? { episodes: catalogue.orders.official.filter(e => e.season === Number(options.seasonNumber)).map(e => ({ ...e, season_number: e.season, episode_number: e.episode })) } : cachedSeason(options);
}
export function createUpNextMetadataCache() {
  const detailsMap = new Map(), seasonMap = new Map(), displayMap = new Map();
  return {
    orderDetails(options = {}) {
      const key = `${options.mediaType || ""}|${options.tmdbId || ""}|${options.ids?.tvdbId || ""}|${options.ids?.imdbId || ""}|${options.title || ""}`;
      if (!detailsMap.has(key)) detailsMap.set(key, orderDetails(options));
      return detailsMap.get(key);
    },
    orderSeason(options = {}) {
      const key = `${options.tmdbId || ""}|${options.tvdbId || ""}|${options.seasonNumber ?? ""}`;
      if (!seasonMap.has(key)) seasonMap.set(key, orderSeason(options));
      return seasonMap.get(key);
    },
    orderDisplayMap(tvdbId, catalogueOverride = null) {
      if (catalogueOverride) return orderDisplayMap(tvdbId, catalogueOverride);
      const key = String(tvdbId || "").trim();
      if (!key) return null;
      if (!displayMap.has(key)) displayMap.set(key, orderDisplayMap(key));
      return displayMap.get(key);
    },
  };
}
export function orderRevision(item) {
  const id = idOf(item), saved = readEpisodeOrder(id);
  return saved.order === "official" ? "" : episodeOrderRevision(getCachedTvdbOrderCatalogue(id), saved);
}

// Native coordinates cannot identify an alternate-order episode. Inventory
// entries must carry the episode's exact TVDB ID and resolve to aired storage.
export function orderCoordinate(provider, episode, show, fallback) {
  const id = idOf(show);
  if (readEpisodeOrder(id).order === "official") return fallback;
  const catalogue = getCachedTvdbOrderCatalogue(id);
  const ids = provider === "plex"
    ? (episode.Guid || []).map(g => /^tvdb:\/\/(\d+)$/.exec(g.id || "")?.[1]).filter(Boolean)
    : [episode.ProviderIds?.Tvdb || episode.ProviderIds?.tvdb].filter(Boolean).map(String);
  if (ids.length !== 1 || !matchEpisodeOrderTarget([episode], { episodeId: ids[0], provider })) return null;
  const aired = catalogue?.orders.official.find(e => String(e.id) === ids[0]);
  return aired ? { season: aired.season, episode: aired.episode } : null;
}

/**
 * An item of a server's own rail, under its aired numbers. A server lists a show in an alternate order under its own
 * numbers, which are another episode in Plekt, so only the episode's TVDB ID counts. Null when that is not known.
 */
export function airedObservation(candidate) {
  if (candidate?.media_type !== "episode") return candidate;
  const showId = alternateOrderShowId({ ...candidate, ids: null, tvdb_id: candidate.show_tvdb_id, tmdb_id: candidate.show_tmdb_id, imdb_id: candidate.show_imdb_id });
  if (!showId) return candidate;
  const aired = getCachedTvdbOrderCatalogue(showId)?.orders.official.find(e => String(e.id) === String(candidate.episode_tvdb_id || ""));
  const pad = value => String(value).padStart(2, "0");
  // The keys were made from the server's numbers, so they are made again.
  return aired ? normalizeUpNextCandidate({ ...candidate, season: aired.season, episode: aired.episode, id: "", canonical_key: "", media_key: "",
    title: String(candidate.title || "").replace(/\bS\d+E\d+\b/i, `S${pad(aired.season)}E${pad(aired.episode)}`) }) : null;
}

export async function resolveOrderUpNextItem(provider, config, item) {
  const id = idOf(item);
  if (!id || readEpisodeOrder(id).order === "official" || (item.media_type || item.type) !== "episode") return null;
  const catalogue = await getTvdbOrderCatalogue(id);
  const aired = catalogue.orders.official.find(e => e.season === Number(item.season) && e.episode === Number(item.episode));
  if (!aired) return { providerItemId: "", reason: "No verified aired episode identity." };
  const media = { type: "episode", title: item.show_title || item.title, showTitle: item.show_title || item.title,
    ids: { tvdb: id, imdb: item.show_imdb_id, tmdb: item.show_tmdb_id } };
  const match = (rows) => matchEpisodeOrderTarget(rows, { episodeId: String(aired.id), provider });
  let target;
  if (provider === "plex") {
    // Each library's copy on its own: an episode that is there twice in one list counts as a wrong file.
    const { copies, failures } = await fetchPlexSeriesCopies(config, media, { monitoredOnly: true });
    target = copies.map(match).find(Boolean);
    if (!target && failures.length) throw failures[0];
  } else target = match(await { emby: fetchEmbySeriesEpisodes, jellyfin: fetchJellyfinSeriesEpisodes }[provider](config, media));
  return { providerItemId: target?.id || "", direct: false, runtimeMs: 0 };
}

// Native suggestions can outlive the episode in the library. Keep an older
// suggestion during a provider outage, but require positive proof for an
// episode with a future air date, even when the native rail lists it.
export async function availableUpNextEpisode(item, { metadataCache, today, lookup }) {
  if (item.media_type !== "episode") return item;
  const { show_tmdb_id: tmdbId, show_tvdb_id: tvdbId, season, episode } = item;
  const metadata = (tmdbId || tvdbId) && metadataCache.orderSeason({ tmdbId, tvdbId, seasonNumber: season })
    ?.episodes?.find((row) => Number(row.episode_number) === Number(episode));
  const airDay = airDayOf(metadata?.air_date) || airDayOf(item.air_date);
  const future = Boolean(airDay && airDay > today);
  const hasNativeSuggestion = item.queue_kind === "next_up" && item.sources.some((source) => ["plex", "emby", "jellyfin"].includes(source));
  if (!future && (!lookup || !hasNativeSuggestion)) return item;

  const result = await lookup?.({ ...item, provider_item_id: "", provider_items: {} }, { detailed: true }).catch(() => null);
  if (!result) return future ? null : item;
  const confirmed = result.providerItems ?? result;
  const unanswered = new Set(future ? [] : result.unanswered || []);
  const retained = Object.entries(item.provider_items || {}).filter(([provider]) => unanswered.has(provider));
  const providerItems = { ...Object.fromEntries(retained), ...confirmed };
  if (!Object.values(providerItems).some((ids) => Array.isArray(ids) && ids.length)) return null;
  return { ...item, provider_items: providerItems };
}
