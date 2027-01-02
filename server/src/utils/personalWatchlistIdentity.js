// Identity helpers for the local personal watchlist.  This identity is
// deliberately separate from watched-state identity: a watchlist row is a
// movie or a series, while a watched event may describe an episode.

import { personalTitlePart } from "./personalTitleKey.js";
import { personalTitleSlug } from "./personalMediaKey.js";
import { recognisedTitleName } from "./titleMatch.js";

const MEDIA_TYPES = new Set(["movie", "tv"]);
const MAX_TITLE_LENGTH = 300;

function clean(value, maxLength = 1000) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function titleKey(value) {
  return personalTitlePart(clean(value, MAX_TITLE_LENGTH), personalTitleSlug);
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

export function normalizePersonalWatchlistType(value) {
  const type = clean(value, 40).toLowerCase();
  if (["show", "series", "tv"].includes(type)) return "tv";
  return type === "movie" ? "movie" : "";
}

function providerIdsFrom(item = {}) {
  const read = (name) => item[name]
    ?? item[`${name}Id`]
    ?? item[`${name}_id`]
    ?? item.ids?.[name]
    ?? item.provider_ids?.[name]
    ?? item.providerIds?.[name];
  return {
    tmdb: clean(read("tmdb"), 100),
    tvdb: clean(read("tvdb"), 100),
    imdb: clean(read("imdb"), 100),
  };
}

export function personalWatchlistMediaKey(item = {}) {
  const type = normalizePersonalWatchlistType(item.media_type || item.mediaType || item.type) || "movie";
  const ids = providerIdsFrom(item);
  if (ids.tmdb) return `${type}:tmdb:${ids.tmdb}`;
  if (ids.tvdb) return `${type}:tvdb:${ids.tvdb}`;
  if (ids.imdb) return `${type}:imdb:${ids.imdb}`;
  return `${type}:title:${titleKey(item.title || item.name)}`;
}

export function normalizePersonalWatchlistMedia(item = {}, { mediaKey = "" } = {}) {
  const mediaType = normalizePersonalWatchlistType(item.media_type || item.mediaType || item.type);
  if (!MEDIA_TYPES.has(mediaType)) throw new Error("Watchlist media type must be movie or tv");
  const ids = providerIdsFrom(item);
  const title = clean(item.title || item.name || item.show_title || item.showTitle || "Untitled", MAX_TITLE_LENGTH);
  const releaseDate = clean(item.release_date || item.releaseDate || item.first_air_date || item.firstAirDate, 40);
  const normalized = {
    media_key: mediaKey || clean(item.media_key || item.mediaKey, 400) || personalWatchlistMediaKey({ ...item, media_type: mediaType, title, ...ids }),
    media_type: mediaType,
    type: mediaType,
    title,
    tmdb_id: ids.tmdb,
    tvdb_id: ids.tvdb,
    imdb_id: ids.imdb,
    poster_url: clean(item.poster_url || item.posterUrl || item.imageUrl, 2000),
    overview: clean(item.overview || item.description, 4000),
    release_date: releaseDate,
    year: numberOrNull(item.year || item.production_year || item.productionYear || releaseDate.slice(0, 4)),
    provider_item_ids: item.provider_item_ids && typeof item.provider_item_ids === "object"
      ? Object.fromEntries(Object.entries(item.provider_item_ids).map(([key, value]) => [key, clean(value, 200)]).filter(([, value]) => value))
      : item.providerItemIds && typeof item.providerItemIds === "object"
        ? Object.fromEntries(Object.entries(item.providerItemIds).map(([key, value]) => [key, clean(value, 200)]).filter(([, value]) => value))
        : {},
  };
  return normalized;
}

const ID_KINDS = ["tmdb", "tvdb", "imdb"];
const idOf = (media, kind) => clean(media?.[`${kind}_id`] || media?.[kind], 100).toLowerCase();
export const sharesId = (left, right) => ID_KINDS.some((kind) => idOf(left, kind) && idOf(left, kind) === idOf(right, kind));
const hasIds = (media) => ID_KINDS.some((kind) => idOf(media, kind));

// Two ids of one kind differ and none agrees: two titles, whatever their names.
export function idsConflict(left = {}, right = {}) {
  return !sharesId(left, right) && ID_KINDS.some((kind) => idOf(left, kind) && idOf(right, kind));
}

const yearOf = (media = {}) => Number(media.year) || Number(String(media.release_date || "").slice(0, 4)) || 0;
// Two known years more than one apart are two titles. Providers date one release
// a year apart often enough that a single year says nothing.
const yearsApart = (left, right) => Boolean(yearOf(left) && yearOf(right) && Math.abs(yearOf(left) - yearOf(right)) > 1);

const recognisedName = (media) => recognisedTitleName(media.title, personalTitleSlug);

function sameName(left, right, change) {
  const name = change ? titleKey : (value) => recognisedTitleName(value, personalTitleSlug);
  const first = name(left.title);
  return first !== "" && first === name(right.title);
}

// Index keys that bring possible matches together. They propose; findWatchlistMatch decides.
export function personalWatchlistMediaAliases(media = {}) {
  const normalized = normalizePersonalWatchlistMedia(media);
  const aliases = [normalized.media_key];
  for (const kind of ID_KINDS) {
    const value = idOf(normalized, kind);
    if (value) aliases.push(`${normalized.media_type}:${kind}:${value}`);
  }
  const name = recognisedName(normalized);
  if (name) aliases.push(`${normalized.media_type}:name:${name}`);
  return [...new Set(aliases)];
}

// Which of `candidates` is this title. A shared id decides, and different ids
// always keep two apart, as do years apart without a shared id. Otherwise the name decides: punctuation is ignored to
// recognise a title, but `change` (overwrite or remove) needs the stored name.
// A change that could be either of two titles reaches neither.
export function findWatchlistMatch(media = {}, candidates = [], { change = false } = {}) {
  const wanted = normalizePersonalWatchlistMedia(media);
  const possible = candidates.filter((row) => row && row.media_type === wanted.media_type && !idsConflict(wanted, row)
    && (sharesId(wanted, row) || !yearsApart(wanted, row)));
  const exactKey = possible.find((row) => row.media_key === wanted.media_key
    && (!wanted.media_key.includes(":title:") || sameName(wanted, row, change)));
  if (exactKey && (!change || sharesId(wanted, exactKey) || !hasIds(exactKey))) return exactKey;
  const byId = possible.find((row) => sharesId(wanted, row));
  if (byId) return byId;
  const byName = possible.filter((row) => sameName(wanted, row, change));
  // A title key can be on a row that was later given ids. Among two titles of
  // one name it names neither.
  if (change && byName.some((row, at) => byName.slice(at + 1).some((other) => !sharesId(row, other)))) return null;
  return exactKey || byName[0] || null;
}

export function watchlistMediaForStorage(media = {}) {
  const normalized = normalizePersonalWatchlistMedia(media);
  return {
    media_key: normalized.media_key,
    media_type: normalized.media_type,
    title: normalized.title,
    tmdb_id: normalized.tmdb_id || null,
    tvdb_id: normalized.tvdb_id || null,
    imdb_id: normalized.imdb_id || null,
    poster_url: normalized.poster_url || null,
    overview: normalized.overview || null,
    release_date: normalized.release_date || null,
    provider_item_ids: normalized.provider_item_ids,
    year: normalized.year,
  };
}

