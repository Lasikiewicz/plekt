import { batches } from "./eventLoop.js";
import { canonicalTitleKey, cleanString, normalizeKeyPart, showTitleFrom, recognisedTitleKey } from "./mediaRecordIdentity.js";

function showBucket(row) {
  const title = showTitleFrom(row.show_title || row.title);
  return recognisedTitleKey(title) || normalizeKeyPart(title);
}

export function* partitionStatsEpisodes(rows) {
  const buckets = new Map();
  for (const batch of batches(rows)) {
    for (const row of batch) {
      const title = showBucket(row);
      if (!buckets.has(title)) buckets.set(title, []);
      buckets.get(title).push(row);
    }
    yield;
  }
  return buckets;
}

function identicalRows(left, right) {
  return left === right || Boolean(left && right && left.length === right.length
    && left.every((row, index) => row === right[index]));
}

export function changedStatsShowBucket(before, after) {
  let changed = null;
  for (const [title, old] of before) {
    if (identicalRows(old, after.get(title))) continue;
    if (changed !== null) return null;
    changed = title;
  }
  for (const title of after.keys()) {
    if (before.has(title)) continue;
    if (changed !== null) return null;
    changed = title;
  }
  return changed;
}

export function statsArtworkOwners(rows, index) {
  const owners = new Map();
  const titlesById = new Map(rows.map((row) => [row.id, showBucket(row)]));
  for (const [group, id] of index.firstIdByGroup) owners.set(group, titlesById.get(id));
  return owners;
}

// The grouping and artwork stages link by provider IDs, canonical show names
// and media keys. Also keep title-only episodes in the same bucket as any
// provider matches. A bucket with an edge to another title must use the full
// graph, where identity merges can affect rows outside the edited show.
function collectIdentity(row, projection, tokens) {
  tokens.tmdb.add(cleanString(projection?.showTmdbId || row.show_tmdb_id || row.tmdb_id).toLowerCase());
  tokens.imdb.add(cleanString(projection?.showImdbId || row.show_imdb_id || row.imdb_id).toLowerCase());
  tokens.tvdb.add(cleanString(projection?.showTvdbId || row.show_tvdb_id || row.tvdb_id).toLowerCase());
  tokens.names.add(canonicalTitleKey(row.show_title || showTitleFrom(row.title)));
  tokens.media.add(row.media_key);
}

function touchesIdentity(row, display, tokens) {
  const tmdb = cleanString(display?.showTmdbId || row.show_tmdb_id || row.tmdb_id).toLowerCase();
  const imdb = cleanString(display?.showImdbId || row.show_imdb_id || row.imdb_id).toLowerCase();
  const tvdb = cleanString(display?.showTvdbId || row.show_tvdb_id || row.tvdb_id).toLowerCase();
  return tmdb.includes("\0") || imdb.includes("\0") || tvdb.includes("\0")
    || tokens.tmdb.has(tmdb) || tokens.imdb.has(imdb) || tokens.tvdb.has(tvdb);
}

export function* isClosedStatsShowBucket(title, before, after, previousEntries, changedEntries) {
  const tokens = { tmdb: new Set(), imdb: new Set(), tvdb: new Set(), names: new Set([title]), media: new Set() };
  for (const [buckets, entries] of [[before, previousEntries], [after, changedEntries]]) {
    for (const row of buckets.get(title) || []) {
      // Rows without coordinates can use the fallback identity path instead.
      if (!Number.isFinite(row.season) || !Number.isFinite(row.episode)) return false;
      if (String(row.show_title || row.title).includes("\0")) return false;
      collectIdentity(row, null, tokens);
      collectIdentity(row, entries.get(row.id)?.display, tokens);
    }
  }
  for (const set of [tokens.tmdb, tokens.imdb, tokens.tvdb]) {
    set.delete("");
    if ([...set].some((id) => id.includes("\0"))) return false;
  }
  tokens.media.delete("");
  tokens.media.delete(null);
  tokens.media.delete(undefined);
  const checkedNames = new Set();
  for (const [otherTitle, rows] of after) {
    if (otherTitle === title) continue;
    if (tokens.names.has(otherTitle)) return false;
    for (const batch of batches(rows)) {
      for (const row of batch) {
        const rawName = row.show_title || row.title;
        if (!checkedNames.has(rawName)) {
          const name = row.show_title || showTitleFrom(row.title);
          if (String(rawName).includes("\0") || tokens.names.has(canonicalTitleKey(name))) return false;
          checkedNames.add(rawName);
        }
        if (tokens.media.has(row.media_key) || touchesIdentity(row, null, tokens)) return false;
        const display = previousEntries.get(row.id)?.display;
        if (display && (display.showTmdbId || display.showImdbId || display.showTvdbId) && touchesIdentity(row, display, tokens)) return false;
      }
      yield;
    }
  }
  return true;
}
