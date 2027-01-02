// Which catalog entry a Silo lookup or write means. Pure: no requests, and the
// answer does not depend on the order Silo lists things in.
import { titleMatchKey } from "./titleMatch.js";
import { compareIds, copiesClash, idsOf } from "./titleResolver.js";

const clean = (value) => String(value ?? "").trim();
const number = (value) => (clean(value) === "" ? NaN : Number(value));
export const CUT_SHORT = "Silo's list stopped at its page limit, so the right item cannot be proven";

export function normalizeProviderId(kind, value) {
  const raw = clean(value);
  if (!raw) return "";
  if (kind === "imdb") return raw.replace(/^imdb:\/\//i, "").toLowerCase();
  if (kind === "tmdb") return raw.replace(/^tmdb:\/\//i, "");
  return kind === "tvdb" ? raw.replace(/^tvdb:\/\//i, "") : raw;
}

export function extractOwnProviderIds(item = {}) {
  const nested = (item?.provider_ids && typeof item.provider_ids === "object")
    ? item.provider_ids : ((item?.providerIds && typeof item.providerIds === "object") ? item.providerIds : {});
  return {
    tmdb: normalizeProviderId("tmdb", item?.tmdb_id ?? item?.tmdbId ?? nested?.tmdb ?? nested?.Tmdb ?? ""),
    imdb: normalizeProviderId("imdb", item?.imdb_id ?? item?.imdbId ?? nested?.imdb ?? nested?.Imdb ?? ""),
    tvdb: normalizeProviderId("tvdb", item?.tvdb_id ?? item?.tvdbId ?? nested?.tvdb ?? nested?.Tvdb ?? ""),
  };
}

export const siloContentId = (entry) => clean(entry?.content_id ?? entry?.contentId ?? entry?.id);
// Copies of one title are ordinary (4K and 1080p): the lowest id is picked, however they are listed.
export const byContentId = (left, right) => siloContentId(left).localeCompare(siloContentId(right), "en", { numeric: true });

// A mixed library can hold a film and a show under one TMDB number.
export function ofSiloKind(items, isMovie) {
  const others = isMovie ? ["series", "show", "tv", "tvshow", "season", "episode"] : ["movie", "movies", "season", "episode"];
  return items.filter((entry) => !others.includes(clean(entry?.type ?? entry?.kind).toLowerCase()));
}

// Every item that shares a wanted id and differs in none.
export function idMatches(items, wanted, order) {
  const [want, kinds] = [idsOf(wanted), order];
  return items.filter((entry) => {
    const candidate = idsOf(extractOwnProviderIds(entry));
    return kinds.some((kind) => want[kind] && candidate[kind] === want[kind])
      && kinds.every((kind) => !candidate[kind] || !want[kind] || candidate[kind] === want[kind]);
  });
}

// The first of `found` ({ entry, libId }) by id priority, unless two of them are
// not the same title: a write never picks between conflicting copies (decision 96).
export function pickCopy(found, wanted, order) {
  if (!found.length || copiesClash(found.map(({ entry }) => idsOf(extractOwnProviderIds(entry))))) return null;
  const first = found.filter(({ libId }) => libId === found[0].libId).sort((a, b) => byContentId(a.entry, b.entry));
  const want = idsOf(wanted);
  for (const kind of order) {
    const hit = want[kind] && first.find(({ entry }) => idsOf(extractOwnProviderIds(entry))[kind] === want[kind]);
    if (hit) return hit;
  }
  return null;
}

export const hasSeason = (seasons, seasonNumber) => (seasons || []).some((season) => {
  const value = number(season?.season_number ?? season?.seasonNumber ?? season?.number);
  return Number.isNaN(value) ? seasonNumber === 0 && Boolean(season?.is_specials ?? season?.isSpecials) : value === seasonNumber;
});

// Two rows at one place are one episode when an id agrees and none differs, or,
// with no id to compare, when they have one name.
function oneEpisode(left, right) {
  if (siloContentId(left) === siloContentId(right)) return true;
  const verdict = compareIds(idsOf(extractOwnProviderIds(left)), idsOf(extractOwnProviderIds(right)));
  if (verdict !== "unknown") return verdict === "same";
  const name = titleMatchKey(left?.title ?? left?.name);
  return Boolean(name) && name === titleMatchKey(right?.title ?? right?.name);
}

// The episode at a season and episode number, asking every copy of the show so
// that two which disagree are seen. episodesOf(seriesId) lists one copy's season.
export async function pickEpisode(seriesCopies, episodesOf, seasonNumber, episodeNumber) {
  const matches = [];
  for (const series of [...seriesCopies].sort(byContentId)) {
    const episodes = await episodesOf(siloContentId(series));
    if (episodes.truncated) return { refused: CUT_SHORT };
    for (const episode of episodes) {
      if (number(episode?.season_number ?? episode?.seasonNumber ?? episode?.season) !== seasonNumber) continue;
      if (number(episode?.episode_number ?? episode?.episodeNumber ?? episode?.episode) !== episodeNumber) continue;
      if (siloContentId(episode)) matches.push({ episode, series });
    }
  }
  if (!matches.length) return null;
  if (!matches.every((a, at) => matches.slice(at + 1).every((b) => oneEpisode(a.episode, b.episode)))) {
    return { refused: "Silo lists more than one episode at this season and episode number" };
  }
  return matches.sort((a, b) => byContentId(a.episode, b.episode))[0];
}
