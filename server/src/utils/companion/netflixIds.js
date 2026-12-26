import fs from "node:fs";

// Which TMDB title a Netflix title number belongs to, from Wikidata. The file ships with Plekt
// (scripts/update-netflix-ids.js), so nothing about what somebody watched is ever looked up online.
const FILE = new URL("../../../resources/netflix-ids.json", import.meta.url);
let bundled;

export function createNetflixIds({ movie = {}, tv = {} } = {}) {
  const shows = new Set(Object.values(tv).map(String));
  const find = (map, id) => (Object.hasOwn(map, id) ? String(map[id]) : "");
  return { film: (netflixId) => find(movie, netflixId), show: (netflixId) => find(tv, netflixId), knowsShow: (tmdbId) => shows.has(String(tmdbId)) };
}

export const NO_NETFLIX_IDS = createNetflixIds();

export function getNetflixIds() {
  if (!bundled) {
    try {
      bundled = createNetflixIds(JSON.parse(fs.readFileSync(FILE, "utf8")));
    } catch {
      bundled = NO_NETFLIX_IDS;
    }
  }
  return bundled;
}
