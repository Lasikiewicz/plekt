// Shared keys and identity matching for history, playstate and resume progress.
import { decodeStoredWatchTitle as decodeBasicHtmlEntities } from "./watchDerivedFields.js";
import { normalizeWatchProvenance } from "./watchProvenance.js";
import { createHash } from "node:crypto";
import { titleIdentityKey, titleSharesStoredKey, unifyTitleText } from "./titleMatch.js";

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

// Frozen on disk. Changing the trigger, normalization, encoding or digest
// requires a migration. Search can ignore punctuation, storage cannot.
const episodeSuffix = /\s+-\s+S\d{1,3}E\d{1,4}\b.*$/i;
export function titleKeyPart(value) {
  const raw = cleanString(value);
  if (!raw || (!titleSharesStoredKey(raw) && !titleSharesStoredKey(raw.replace(episodeSuffix, "")))) return normalizeKeyPart(value);
  const folded = unifyTitleText(raw, true);
  if (!folded) return normalizeKeyPart(value);
  if (/^[a-z0-9]+$/.test(folded)) return folded;
  return "u." + createHash("sha256").update(folded, "utf8").digest("hex").slice(0, 32);
}

// Only the title portion belongs to this migration. Preserve coordinates,
// provider decisions, and any scope suffix on a stored review.
export function rekeyMediaTitle(key, title) {
  if (!cleanString(title)) return key;
  const match = /^((?:movie|episode|tv):[^:|]*:[^:|]*:title:)([^|]*)(\|(?:rewatch|wizard)\|.*)?$/.exec(key);
  if (!match || /^u\.[a-f0-9]{32}$/.test(match[2])) return key;
  return match[1] + titleKeyPart(title) + (match[3] || "");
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
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return typeof value === "string" ? rememberTitle(canonicalTitleKeyMemo, value, key) : key;
}

// Initial sync also expands '&' and removes apostrophes. Keep its stored
// exclusions in step with the lookup without importing the database.
export function initialTitleKey(value) {
  return String(value ?? "").toLowerCase().normalize("NFC").replace(/['\u2019`]/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

function removeTrailingYear(title) {
  return cleanString(title).replace(/\(\d{4}\)$/, "").trimEnd();
}

// A show identity that survives a media-server metadata rematch (which
// swaps every episode's provider ids and can toggle a trailing "(YYYY)" on
// or off the show title) or an inconsistent import. Deliberately looser than
// canonicalTitleKey alone - "Ludwig" and "Ludwig (2024)" must resolve to the
// same show, or the same real show ends up split into two in the app.
export function canonicalShowTitleKey(value) {
  return canonicalTitleKey(removeTrailingYear(value || ""));
}

// Two kinds of comparison for titles without provider IDs; pick one at every use.
//
// Recognising (already watched, echo guard, duplicates, lists, counts): servers
// punctuate one name differently, so titleMatch.js decides, as for English.
// Changing (unwatch, delete, overwrite, rewrite, merge, repair): titles stored
// under different digests are never touched together.
//
// Both keys are canonicalTitleKey for a title whose stored key is not a digest.
const DIGEST_KEY = /^u\.[a-f0-9]{32}$/;
function digestAwareKey(memo, value, ofDigest) {
  if (typeof value === "string") {
    const cached = memo.get(value);
    if (cached !== undefined) return cached;
  }
  const text = decodeBasicHtmlEntities(value);
  const part = titleKeyPart(text);
  const key = DIGEST_KEY.test(part) ? ofDigest(part, text) : canonicalTitleKey(value);
  return typeof value === "string" ? rememberTitle(memo, value, key) : key;
}
const recognisedTitleKeyMemo = new Map();
const storedTitleGroupKeyMemo = new Map();

export function recognisedTitleKey(value) {
  return digestAwareKey(recognisedTitleKeyMemo, value, (_part, text) => titleIdentityKey(text));
}

export function recognisedShowTitleKey(value) {
  return recognisedTitleKey(removeTrailingYear(value || ""));
}

export function storedTitleGroupKey(value) {
  return digestAwareKey(storedTitleGroupKeyMemo, value, (part) => part);
}

// One key per title, for grouping. A wordless name has an empty recognised key,
// which matches nothing, so it is told apart by its stored key instead.
export function comparableTitleKey(value) {
  return recognisedTitleKey(value) || storedTitleGroupKey(value);
}

export function comparableShowTitleKey(value) {
  return comparableTitleKey(removeTrailingYear(value || ""));
}

// "shared" when any provider id is on both sides and equal, "conflict" when ids
// of one kind differ and none is shared. An id on one side only says nothing.
export function idEvidence(left, right, kinds = ["imdb", "tmdb", "tvdb"]) {
  const idOf = (row, name) => String(row?.[name + "_id"] || row?.ids?.[name] || row?.[name] || "").trim().toLowerCase();
  let conflict = false;
  for (const name of kinds) {
    const a = idOf(left, name), b = idOf(right, name);
    if (!a || !b) continue;
    if (a === b) return "shared";
    conflict = true;
  }
  return conflict ? "conflict" : "";
}

// True when two records name different titles. It only speaks for a pair where
// one title is stored under a digest; ASCII titles keep each caller's own rules.
// A change is strict: an equal stored key, and one conflicting id separates.
function namesDiffer(left, right, episode, changing) {
  const name = (row) => (episode ? showTitleFrom(row.show_title || row.showTitle || row.title) : row.title);
  const a = titleKeyPart(name(left)), b = titleKeyPart(name(right));
  if (!DIGEST_KEY.test(a) && !DIGEST_KEY.test(b)) return false;
  const ids = idEvidence(left, right);
  if (ids === "shared") return false;
  // Recognising follows the English rules, so that a server disagreeing on an id
  // does not record a watch twice: episodes leave a conflict to the caller
  // (episodeRecordsNameDifferentShows), and films ignore TVDB ids.
  if (ids === "conflict" && (changing || (!episode && idEvidence(left, right, ["imdb", "tmdb"]) === "conflict"))) return true;
  // Wordless names have an empty canonical key, and an empty key matches nothing.
  const identity = (row) => titleIdentityKey(removeTrailingYear(decodeBasicHtmlEntities(name(row) || "")));
  const first = identity(left);
  if (!first || first !== identity(right)) return true;
  return changing && a !== b;
}

const isUnwatch = (row) => ["unwatched", "unplayed"].includes(String(row?.sync_action || row?.syncAction || row?.state || "").toLowerCase());

// A broad title fallback can otherwise erase a second resume or unwatch a
// different film. Keep existing ASCII alias and provider-ID rules intact.
export function namesDifferToChange(left, right, episode = false) {
  return namesDiffer(left, right, episode, true);
}

// The ids whose rows may be changed along with the target rows.
export function withoutNamedApart(ids, targetIds, rows) {
  const byId = new Map(rows.map((row) => [row?.id, row]));
  return ids.filter((id) => !targetIds.some((target) => byId.get(target) && byId.get(id)
    && namesDifferToChange(byId.get(target), byId.get(id), normalizeMediaType(byId.get(id).media_type) === "episode")));
}

// Callers compare years themselves, as they do for English titles. An unwatched
// row or an unwatch changes state, so it only applies to its exact title.
export function namesDifferToRecognise(left, right, episode = false) {
  return namesDiffer(left, right, episode, isUnwatch(left) || isUnwatch(right));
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
    return `${coordinates}:plex-local:${provenance?.item_id || record.itemId || titleKeyPart(record.title)}`;
  }
  const ids = record.ids || {};
  if (record.imdb_id || record.imdb || ids.imdb) return `${coordinates}:imdb:${normalizeKeyPart(record.imdb_id || record.imdb || ids.imdb)}`;
  if (record.tmdb_id || record.tmdb || ids.tmdb) return `${coordinates}:tmdb:${normalizeKeyPart(record.tmdb_id || record.tmdb || ids.tmdb)}`;
  if (record.tvdb_id || record.tvdb || ids.tvdb) return `${coordinates}:tvdb:${normalizeKeyPart(record.tvdb_id || record.tvdb || ids.tvdb)}`;
  return `${coordinates}:title:${titleKeyPart(record.title)}`;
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
