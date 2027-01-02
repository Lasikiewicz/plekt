// A restored lost watch stays in Plekt: it is never sent to a server or tracker, by any path, and neither is the
// watched state it created. The delivery functions ask isRestoredOnly, and anything that picks history rows to send
// drops restored rows first. Kept apart from lostWatches.js so the senders can ask without importing the restore code.
import { db } from "../db.js";
import { comparableShowTitleKey, comparableTitleKey, idEvidence, normalizeMediaType, showTitleFrom } from "./mediaRecordIdentity.js";

export const RESTORE_DETAIL = "Restored in Plekt only";
export const HELD_DETAIL = "Restored in Plekt only, so it is not sent to any app or tracker";

// The row says so itself, so a backup of watch history alone keeps it. Matches the partial index in schema.sql.
const MARKED = `instr(sync_dispatch_telemetry, 'Details: ${RESTORE_DETAIL}') > 0`;
const CANDIDATE_IDS = "SELECT restored_record_id FROM lost_watch_candidates WHERE state = 'restored' AND restored_record_id IS NOT NULL";
// For queries that pick rows to send: true for every row that is not a restored watch.
export const notRestoredSql = (alias) => `(COALESCE(instr(${alias}.sync_dispatch_telemetry, 'Details: ${RESTORE_DETAIL}'), 0) = 0 AND ${alias}.id NOT IN (${CANDIDATE_IDS}))`;

const COLUMNS = "id, title, show_title, media_type, season, episode, watched_at, imdb_id, tmdb_id, tvdb_id";
const WATCHED = "COALESCE(sync_action, 'watched') NOT IN ('unwatched', 'unplayed')";
// A restored row that has since been deleted holds nothing.
const markedRows = db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE ${MARKED}`);
const candidateRows = db.prepare(`SELECT ${COLUMNS.replace(/(\w+)/g, "w.$1")}, c.restored_at
  FROM lost_watch_candidates c JOIN watch_history w ON w.id = c.restored_record_id WHERE c.state = 'restored'`);
const movieRows = db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE media_type = 'movie' AND ${WATCHED}`);
const episodeRows = db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE media_type = 'episode' AND season = ? AND episode = ? AND ${WATCHED}`);
// What the user has done with a show since: a newer watch or unwatch, or one entered by hand with any date.
// An import of older plays is not either of these.
const newerShowRows = db.prepare(`SELECT id, title, show_title, imdb_id, tmdb_id, tvdb_id FROM watch_history
  WHERE media_type = 'episode' AND created_at > ? AND (watched_at > ? OR source = 'manual')`);

export function restoredWatchRows() {
  const rows = new Map(markedRows.all().map((row) => [row.id, row]));
  for (const row of candidateRows.all()) rows.set(row.id, row);
  return [...rows.values()];
}

export const restoredWatchIds = () => new Set(restoredWatchRows().map((row) => row.id));

export function withoutRestoredWatches(rows = []) {
  const ids = restoredWatchIds();
  return ids.size ? rows.filter((row) => !ids.has(row.id)) : rows;
}

const showName = (value) => value.showTitle || value.show_title || value.seriesTitle || value.grandparentTitle || showTitleFrom(value.title || "");
const typeOf = (value) => normalizeMediaType(value.media_type || value.mediaType || value.type);
const numbered = (value, name, group) => value[name] ?? /\bS(\d{1,3})E(\d{1,4})\b/i.exec(String(value.title || ""))?.[group];

// Conflicting ids with no shared one are always another title. `strict` asks whether a row is a real watch of this
// very title, so its name is compared exactly.
function sameMedia(row, media, strict) {
  const type = typeOf(media);
  if (normalizeMediaType(row.media_type) !== type) return false;
  if (type === "episode" && (Number(row.season) !== Number(numbered(media, "season", 1))
    || Number(row.episode) !== Number(numbered(media, "episode", 2)))) return false;
  const evidence = idEvidence(row, media);
  if (evidence === "shared") return true;
  if (evidence === "conflict") return false;
  if (type === "episode") return comparableShowTitleKey(showName(row)) === comparableShowTitleKey(showName(media));
  const key = strict ? comparableTitleKey : comparableShowTitleKey;
  return Boolean(media.title) && key(row.title) === key(media.title);
}

// An Up Next card's own ids can be the episode's, so its show is known only by the show_* ids.
const showIdsOf = (value) => typeOf(value) !== "episode" ? value
  : { imdb_id: value.show_imdb_id, tmdb_id: value.show_tmdb_id, tvdb_id: value.show_tvdb_id };

// The same rule as above for a whole show: ids decide, the name only when they cannot.
function ofShow(row, show) {
  const evidence = idEvidence(row, showIdsOf(show));
  return evidence === "shared" || (evidence !== "conflict" && comparableShowTitleKey(showName(row)) === comparableShowTitleKey(showName(show)));
}

// Sending this as watched would send a restored watch: Plekt calls the title watched only because of the restore, or
// what would be sent is the restored row or its date.
export function isRestoredOnly(media = {}) {
  const rows = restoredWatchRows();
  if (!rows.length) return false;
  const mine = rows.filter((row) => sameMedia(row, media, false));
  if (!mine.length) return false;
  if (mine.some((row) => row.id === media.watchRecordId)) return true;
  const ids = new Set(rows.map((row) => row.id));
  const real = (typeOf(media) === "movie" ? movieRows.all() : episodeRows.all(Number(numbered(media, "season", 1)), Number(numbered(media, "episode", 2))))
    .filter((row) => !ids.has(row.id) && sameMedia(row, media, true));
  if (!real.length) return true;
  const at = Date.parse(media.watched_at || media.watchedAt || "");
  return mine.some((row) => Date.parse(row.watched_at) === at) && !real.some((row) => Date.parse(row.watched_at) === at);
}

// How many episodes of a show are watched only through a restore. A server must not see them in a show's completion.
export function restoredOnlyEpisodes(show = {}) {
  const mine = restoredWatchRows().filter((row) => normalizeMediaType(row.media_type) === "episode" && ofShow(row, show)
    && isRestoredOnly({ ...row, watched_at: "", type: "episode", showTitle: showName(row) }));
  return new Set(mine.map((row) => `${row.season}:${row.episode}`)).size;
}

// A reconciliation snapshot for planning what to send: without the restored rows and the watched state they created.
export function withoutRestoredSnapshot(snapshot = {}) {
  if (!restoredWatchRows().length) return snapshot;
  return { ...snapshot, history: withoutRestoredWatches(snapshot.history || []),
    playstate: (snapshot.playstate || []).filter((row) => row.state !== "watched" || !isRestoredOnly(row)) };
}

// The result a delivery function returns instead of writing.
export const heldSend = (platform) => ({ platform, status: "skipped", detail: HELD_DETAIL, details: HELD_DETAIL });

// A restore must not move a show on in a server's rail or hide it there. The next watch or unwatch of the show releases it.
export function isRestoreHeldShow(item = {}) {
  const rows = restoredWatchRows().filter((row) => normalizeMediaType(row.media_type) === "episode");
  if (!rows.length) return false;
  const mine = rows.filter((row) => ofShow(row, item));
  if (!mine.length) return false;
  const since = Math.max(...mine.map((row) => Number(row.restored_at) || Date.parse(row.watched_at) || 0));
  const ids = new Set(rows.map((row) => row.id));
  return !newerShowRows.all(since, new Date(since).toISOString())
    .some((row) => !ids.has(row.id) && ofShow(row, item));
}
