// Shared keys and identity matching for history, playstate and resume progress.
import { decodeStoredWatchTitle as decodeBasicHtmlEntities } from "./watchDerivedFields.js";
import { normalizeWatchProvenance } from "./watchProvenance.js";

export function cleanString(value) {
  return String(value || "").trim();
}

export function emptyToNull(value) {
  const text = cleanString(value);
  return text || null;
}

export function numberOrNull(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function normalizeMediaType(value) {
  const type = cleanString(value).toLowerCase();
  if (["movie", "movies", "film"].includes(type)) return "movie";
  if (["episode", "episodes", "show", "tv", "series"].includes(type)) return "episode";
  return type;
}

export function normalizeWatchMediaType(value) {
  const type = cleanString(value).toLowerCase();
  if (["tv", "show", "series"].includes(type)) return "tv";
  return normalizeMediaType(type);
}

export function normalizeKeyPart(value) {
  return String(value ?? "none").trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, "-");
}

// Title normalisation is pure, but show lookups run it for every history and
// playstate row: queryShowDetail once per show during an Up Next rebuild, and
// getPlaystateForMediaSync for every row at an episode's coordinates during the
// scheduled availability pass. Profiling showed those loops holding the event
// loop for several seconds at a time, stalling unrelated page loads. Memoize by
// the raw string; the bound stops a pathological library from growing it
// without limit (clearing only costs recomputation).
const TITLE_MEMO_LIMIT = 20000;
const canonicalTitleKeyMemo = new Map();
const showTitleFromMemo = new Map();
function rememberTitle(memo, value, result) {
  if (memo.size >= TITLE_MEMO_LIMIT) memo.clear();
  memo.set(value, result);
  return result;
}

export function canonicalTitleKey(value) {
  if (typeof value === "string") {
    const cached = canonicalTitleKeyMemo.get(value);
    if (cached !== undefined) return cached;
  }
  const key = decodeBasicHtmlEntities(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return typeof value === "string" ? rememberTitle(canonicalTitleKeyMemo, value, key) : key;
}

function removeTrailingYear(title) {
  return cleanString(title).replace(/\s*\(\d{4}\)\s*$/, "").trim();
}

// A show identity that survives a media-server metadata rematch (which
// swaps every episode's provider ids and can toggle a trailing "(YYYY)" on
// or off the show title) or an inconsistent import. Deliberately looser than
// canonicalTitleKey alone - "Ludwig" and "Ludwig (2024)" must resolve to the
// same show, or the same real show ends up split into two in the app.
export function canonicalShowTitleKey(value) {
  return canonicalTitleKey(removeTrailingYear(value || ""));
}

export function showTitleFrom(title = "") {
  if (typeof title === "string") {
    const cached = showTitleFromMemo.get(title);
    if (cached !== undefined) return cached;
    return rememberTitle(showTitleFromMemo, title, computeShowTitleFrom(title));
  }
  return computeShowTitleFrom(title);
}

function computeShowTitleFrom(title = "") {
  const text = cleanString(decodeBasicHtmlEntities(title)) || "Unknown Show";
  const seasonMatch = text.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i);
  if (seasonMatch?.[1]) return removeTrailingYear(seasonMatch[1]) || "Unknown Show";
  const alternateMatch = text.match(/^(.*?)(?:\s+-\s+Season\s+\d+.*)$/i);
  if (alternateMatch?.[1]) return removeTrailingYear(alternateMatch[1]) || "Unknown Show";
  return removeTrailingYear(text.split(" - ")[0]) || "Unknown Show";
}

export function mediaKeyFor(record = {}) {
  const type = normalizeWatchMediaType(record.media_type || record.mediaType || record.type);
  const coordinates = [normalizeKeyPart(type), normalizeKeyPart(record.season), normalizeKeyPart(record.episode)].join(":");
  if (record.source === "plex_personal_media") {
    const provenance = normalizeWatchProvenance(record.watch_provenance || record.watchProvenance);
    return `${coordinates}:plex-local:${provenance?.item_id || record.itemId || normalizeKeyPart(record.title)}`;
  }
  const ids = record.ids || {};
  if (record.imdb_id || record.imdb || ids.imdb) return `${coordinates}:imdb:${normalizeKeyPart(record.imdb_id || record.imdb || ids.imdb)}`;
  if (record.tmdb_id || record.tmdb || ids.tmdb) return `${coordinates}:tmdb:${normalizeKeyPart(record.tmdb_id || record.tmdb || ids.tmdb)}`;
  if (record.tvdb_id || record.tvdb || ids.tvdb) return `${coordinates}:tvdb:${normalizeKeyPart(record.tvdb_id || record.tvdb || ids.tvdb)}`;
  return `${coordinates}:title:${normalizeKeyPart(record.title)}`;
}

export function playbackProgressKey(record = {}) {
  return mediaKeyFor(record);
}

export function sameEpisodeCoordinates(a = {}, b = {}) {
  if (normalizeMediaType(a.media_type || a.mediaType) !== "episode") return true;
  return Number(a.season ?? -1) === Number(b.season ?? -1) && Number(a.episode ?? -1) === Number(b.episode ?? -1);
}

export function newestByUpdatedAt(rows = []) {
  return rows
    .filter(Boolean)
    .sort((a, b) => Number(b.updated_at || b.updatedAt || 0) - Number(a.updated_at || a.updatedAt || 0))[0] || null;
}

export function identityRows(record = {}, selectors = {}) {
  const type = normalizeWatchMediaType(record.media_type || record.mediaType || record.type);
  const rows = [];
  const add = (row) => {
    if (row && sameEpisodeCoordinates(record, row) && !rows.some((item) => item.media_key === row.media_key)) rows.push(row);
  };
  if (record.imdb_id) selectors.imdb?.all(type, record.imdb_id).forEach(add);
  if (record.tmdb_id) selectors.tmdb?.all(type, record.tmdb_id).forEach(add);
  if (record.tvdb_id) selectors.tvdb?.all(type, record.tvdb_id).forEach(add);
  return rows.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
}

export function progressProfileForIds(ids = {}, profiles = []) {
  const matches = profiles.filter((profile) => ["imdb", "tmdb", "tvdb"].some((provider) => (
    ids[provider] && profile.ids[provider] && ids[provider].toLowerCase() === profile.ids[provider].toLowerCase()
  )));
  return matches.length === 1 ? matches[0] : null;
}

// True when ids carry their own series-level resolution (TMDB/TVDB) that shares
// no id with the title's sole proven profile. Such a row keeps its identity
// instead of being folded onto that profile; see docs/decisions.md entry 34.
export function disagreesWithSoleProfile(ids = {}, profile = null) {
  if (!profile || !(ids.tmdb || ids.tvdb)) return false;
  return !["imdb", "tmdb", "tvdb"].some((provider) => (
    ids[provider] && profile.ids[provider] && ids[provider].toLowerCase() === profile.ids[provider].toLowerCase()
  ));
}
