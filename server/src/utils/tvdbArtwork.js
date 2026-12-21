// TVDB's season `image` can be a landscape season background instead of a poster.
const SEASON_POSTER_TYPE = 7;

export function isTvdbSeasonBackground(url) {
  return /\/banners\/v4\/season\/\d+\/backgrounds\//i.test(String(url || ""));
}

// The season's own image when it is a poster, otherwise the first real poster
// TVDB lists for that season.
export function tvdbSeasonPosterPath(season = {}, artworks = []) {
  if (season.image && !isTvdbSeasonBackground(season.image)) return season.image;
  const poster = (Array.isArray(artworks) ? artworks : []).find((item) =>
    item?.image && season.id && Number(item.seasonId) === Number(season.id) && Number(item.type) === SEASON_POSTER_TYPE);
  return poster?.image || null;
}
