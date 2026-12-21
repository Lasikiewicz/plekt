import { requireAdmin } from "../utils/auth.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { getCanonicalSeasonPosterUrls, getSavedSeasonPosterUrls } from "../utils/mediaArtwork.js";
import { getFanartTvSeasonPosters } from "../utils/fanartGateway.js";
import { getCachedTvdbId, getTmdbDetails, getTmdbSeasonArtwork } from "../utils/tmdbGateway.js";
import { getTvdbSeriesExtended, getTvdbSeasonArtworks, resolveTvdbSeriesId } from "../utils/tvdbGateway.js";
import { isTvdbSeasonBackground } from "../utils/tvdbArtwork.js";

// Season artwork for the Edit Images "Season Posters" tab. The options come from
// the same providers as the show Poster tab, narrowed to one season: TMDB's season
// poster, TVDB's season image and fanart.tv season posters.

const TMDB_IMAGE_ROOT = "https://image.tmdb.org/t/p/w500";
const TVDB_ARTWORK_ROOT = "https://artworks.thetvdb.com";
const TVDB_SEASON_POSTER_TYPE = 7;

function seasonNumberParam(req) {
  const number = Number(req.query.seasonNumber ?? req.query.season_number);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function showIdentityQuery(req) {
  return {
    tmdbId: String(req.query.tmdbId || req.query.id || "").trim(),
    tvdbId: String(req.query.tvdbId || req.query.tvdb_id || "").trim(),
    title: String(req.query.title || "").trim(),
  };
}

// Current season posters for the tab's list: the saved override or cached provider
// art per season number. The client falls back to TMDB's season poster for the rest.
export async function handleSeasonPosters(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  try {
    const { tmdbId, tvdbId, title } = showIdentityQuery(req);
    const posters = getCanonicalSeasonPosterUrls({ media_type: "tv", tmdb_id: tmdbId, tvdb_id: tvdbId, title });
    return sendJson(res, { seasons: Object.fromEntries(posters) });
  } catch (error) {
    return sendJson(res, { error: error.message }, error.status || 500);
  }
}

export async function handleSeasonPosterOptions(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  try {
    const seasonNumber = seasonNumberParam(req);
    if (seasonNumber === null) return sendJson(res, { error: "seasonNumber is required" }, 400);
    const { tmdbId, tvdbId: queryTvdbId, title } = showIdentityQuery(req);
    const automatic = req.query.fit === "portrait";
    const artworkIdentity = { media_type: "tv", tmdb_id: tmdbId, tvdb_id: queryTvdbId, imdb_id: req.query.imdbId, title };
    if (automatic && getSavedSeasonPosterUrls(artworkIdentity).has(seasonNumber)) {
      return sendJson(res, { posters: [], season_number: seasonNumber });
    }

    const items = [];
    const seen = new Set();
    const add = (url, source, lang = "", width, height) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      items.push({ url, source, lang, width, height });
    };

    const tmdbDetails = tmdbId && !queryTvdbId && !getCachedTvdbId(tmdbId)
      ? await getTmdbDetails({ mediaType: "tv", tmdbId, title, ids: { tvdbId: queryTvdbId }, lane: "interactive" }).catch(() => null)
      : null;
    const tmdbSeason = tmdbId
      ? await getTmdbSeasonArtwork({ tmdbId, seasonNumber, lane: "interactive" }).catch(() => null)
      : null;
    const seasonPosterPath = String(tmdbSeason?.poster_path || "").trim();
    for (const image of tmdbSeason?.images?.posters || []) {
      if (image.file_path) add(`${TMDB_IMAGE_ROOT}${image.file_path}`, "TMDB", image.iso_639_1, image.width, image.height);
    }
    if (seasonPosterPath) {
      if (/^https?:\/\//i.test(seasonPosterPath)) {
        let source = "TMDB";
        try {
          const host = new URL(seasonPosterPath).hostname.toLowerCase();
          if (host === "thetvdb.com" || host.endsWith(".thetvdb.com")) source = "TVDB";
        } catch { /* The provider response is still passed through as supplied. */ }
        add(seasonPosterPath, source);
      } else {
        add(`${TMDB_IMAGE_ROOT}${seasonPosterPath}`, "TMDB");
      }
    }

    let tvdbId = queryTvdbId;
    if (!tvdbId && tmdbId) tvdbId = getCachedTvdbId(tmdbId);
    if (!tvdbId) tvdbId = String(tmdbDetails?.external_ids?.tvdb_id || "");
    if (!tvdbId && title) tvdbId = await resolveTvdbSeriesId({ title }).catch(() => "");
    if (tvdbId) {
      const extended = await getTvdbSeriesExtended(tvdbId, { lane: "interactive" }).catch(() => null);
      const tvdbSeason = (Array.isArray(extended?.seasons) ? extended.seasons : []).find((season) => Number(season.number) === seasonNumber
        && (season.type?.type === "official" || season.type?.name === "Aired Order"));
      const image = String(tvdbSeason?.image || "");
      if (image && !isTvdbSeasonBackground(image)) add(image.startsWith("/") ? `${TVDB_ARTWORK_ROOT}${image}` : image, "TVDB");
      if (tvdbSeason?.id) {
        const seriesPosters = (extended.artworks || []).filter((item) =>
          Number(item.seasonId) === Number(tvdbSeason.id) && Number(item.type) === TVDB_SEASON_POSTER_TYPE);
        const artwork = seriesPosters.length > 1 ? seriesPosters
          : [...seriesPosters, ...await getTvdbSeasonArtworks(tvdbSeason.id, { lane: "interactive" }).catch(() => [])];
        for (const item of artwork) {
          if (Number(item.type) !== TVDB_SEASON_POSTER_TYPE || !item.image) continue;
          add(item.image.startsWith("/") ? `${TVDB_ARTWORK_ROOT}${item.image}` : item.image, "TVDB", item.language, item.width, item.height);
        }
      }
      const fanart = await getFanartTvSeasonPosters(tvdbId, seasonNumber);
      for (const item of fanart) add(item.url, "Fanart", item.lang);
    }

    return sendJson(res, { posters: items, season_number: seasonNumber });
  } catch (error) {
    return sendJson(res, { error: error.message }, error.status || 500);
  }
}
