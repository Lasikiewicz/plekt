import { requireAdmin } from "../utils/auth.js";
import { queryMovieDetail } from "../utils/dataRepo.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readSeasonSource } from "../utils/seasonSource.js";
import { withDisplaySeasons } from "../utils/showSeasonTranslation.js";
import { moviePartWatched } from "../utils/titlePartWatched.js";
import { getCachedMediaPageDetails, getTmdbDetails } from "../utils/tmdbGateway.js";

export async function handleMediaDetailCore(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const mediaType = String(req.query.mediaType || "");
  const tmdbId = String(req.query.tmdbId || "").trim();
  const title = String(req.query.title || "").trim();
  const ids = { imdbId: String(req.query.imdbId || "").trim(), tvdbId: String(req.query.tvdbId || "").trim() };
  if (!["movie", "tv"].includes(mediaType) || !(tmdbId || title || ids.imdbId || ids.tvdbId)) {
    return sendJson(res, { error: "A media type and identity are required" }, 400);
  }

  const lookup = { mediaType, tmdbId, title, ids };
  try {
    let details = getCachedMediaPageDetails(lookup);
    if (!details && req.query.provider === "true") {
      details = await getTmdbDetails({ ...lookup, core: true, lane: "interactive" });
    }
    if (mediaType === "tv" && details) {
      details = await withDisplaySeasons(details, { cachedOnly: true });
      const tvdbId = details.external_ids?.tvdb_id;
      const seasonSourcePending = (details.episode_order && !details.episode_order_label)
        || (tvdbId && readSeasonSource(String(tvdbId)) === "tmdb" && details.season_source !== "tmdb" && !details.episode_order);
      if (seasonSourcePending) {
        details = { ...details, details_light: true, season_source_pending: true, seasons: [], number_of_seasons: 0, number_of_episodes: 0 };
      }
    }

    const payload = { details };
    if (mediaType === "movie") {
      const identity = {
        tmdbId: details?.id || tmdbId,
        imdbId: details?.imdb_id || details?.external_ids?.imdb_id || ids.imdbId,
        tvdbId: ids.tvdbId,
        title: details?.title || title,
      };
      payload.movie = queryMovieDetail(identity);
      payload.partWatched = await moviePartWatched(identity).catch((error) => {
        console.error("Part watched lookup failed", error);
        return null;
      });
      // No local movie row and no cached details means the watch state is not
      // known yet. Report it as pending, never as unwatched; the client resolves
      // it with a provider lookup and then the legacy title lookup.
      payload.watchPending = !payload.movie && !details;
    }
    return sendJson(res, payload, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" });
  } catch (error) {
    return sendJson(res, { error: error.message || "Could not load media details" }, error.status || 500);
  }
}
