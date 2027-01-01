import { db, getDataVersion } from "../db.js";
import { updateWatchDates } from "./dataRepo.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";
import { cachedReleaseDateOf, fetchMissingSeasons, missingSeasonsFor } from "./syncWizardReleaseDates.js";
import { isImportDayDate } from "./unknownWatchDate.js";
import { createPerUserState } from "./perUserState.js";
import { historyChangesSince, latestHistoryCursor } from "./historyChangeLog.js";

// Many watches stamped with the day they were imported (a Silo or tracker import that had no real dates) are
// one problem, not hundreds. This finds each burst (an import source's rows all dated the day they were
// written) and re-dates a whole burst in one go, so nobody resolves them one by one.

export const MIN_BURST_SIZE = 10;
export const REDATE_MODES = Object.freeze(["release_date", "neighbour_episode"]);
const REDATE_CHUNK = 500;

// The import test names every row isImportDayDate can accept, and is asked before the
// dates because most rows of a library are live plays of the day they were written.
// Match the source suffix bytewise so an embedded NUL cannot hide it. A backslash
// may hide the provenance behind a JSON escape, so those rows are read too.
const IMPORT_DAY_ROWS = `
  SELECT id, title, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, media_key,
    sync_action, watch_provenance, created_at, updated_at
  FROM watch_history
  WHERE sync_action NOT IN ('unwatched', 'unplayed')
    AND (substr(CAST(source AS BLOB), -length(CAST('_import' AS BLOB))) = CAST('_import' AS BLOB)
      OR instr(watch_provenance, 'historical_import') > 0 OR instr(watch_provenance, char(92)) > 0)
    AND substr(watched_at, 1, 10) = strftime('%Y-%m-%d', created_at / 1000, 'unixepoch')`;
const importDayCandidatesStmt = db.prepare(IMPORT_DAY_ROWS);
const importDayCandidateStmt = db.prepare(`${IMPORT_DAY_ROWS} AND id = ?`);

const burstId = (row) => `${row.source}|${String(row.watched_at).slice(0, 10)}`;
const SHOW_TOKENS = ["imdb_id", "tmdb_id", "tvdb_id"];

function importDayRows() {
  return importDayCandidatesStmt.all().filter((row) => isImportDayDate(row));
}

// Each user has their own version counter, so the list is kept per user: a slot keyed only by the version
// showed one user another user's bursts when both counters stood at the same number.
const RESIDENT_USERS = 8;
const burstCache = createPerUserState(() => ({ version: -1, bursts: [], cursor: null, ids: null }), { maxEntries: RESIDENT_USERS });
// More changed rows than this are not looked up one by one, and more import-day rows are not remembered.
const MAX_CHANGED_ROWS = 500;
const MAX_REMEMBERED_ROWS = 20_000;

// True when no row that is or was dated by its import changed since the list was made.
function listStillHolds(cache) {
  const changes = cache.ids && historyChangesSince(cache.cursor, MAX_CHANGED_ROWS);
  if (!changes) return false;
  for (const id of changes.ids) {
    if (cache.ids.has(id)) return false;
    const row = importDayCandidateStmt.get(id);
    if (row && isImportDayDate(row)) return false;
  }
  cache.cursor = changes.cursor;
  return true;
}

/** Bursts of MIN_BURST_SIZE or more import-day rows from one source on one day, largest first. */
export function listImportDateBursts() {
  const cache = burstCache();
  const version = getDataVersion();
  if (cache.version === version) return cache.bursts;
  if (listStillHolds(cache)) {
    cache.version = version;
    return cache.bursts;
  }
  const cursor = latestHistoryCursor();
  const rows = importDayRows();
  const byId = new Map();
  for (const row of rows) {
    const id = burstId(row);
    const burst = byId.get(id) || byId.set(id, { id, source: row.source, day: String(row.watched_at).slice(0, 10), count: 0, movies: 0, episodes: 0, sample: [] }).get(id);
    burst.count += 1;
    if (row.media_type === "episode") burst.episodes += 1; else burst.movies += 1;
    if (burst.sample.length < 3) burst.sample.push(row.title);
  }
  const bursts = [...byId.values()].filter((burst) => burst.count >= MIN_BURST_SIZE).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  cache.version = version;
  cache.bursts = bursts;
  cache.cursor = cursor;
  cache.ids = rows.length <= MAX_REMEMBERED_ROWS ? new Set(rows.map((row) => row.id)) : null;
  return bursts;
}

const groupOf = (row) => ({
  type: row.media_type === "episode" ? "episode" : "movie",
  ids: Object.fromEntries(["imdb", "tmdb", "tvdb"].map((namespace) => [namespace, row[`${namespace}_id`]]).filter(([, value]) => value)),
  season: row.season, episode: row.episode,
});
const position = (row) => Number(row.season) * 100000 + Number(row.episode);
const showTokens = (row) => SHOW_TOKENS.filter((field) => row[field]).map((field) => `${field}:${String(row[field]).toLowerCase()}`);

// Dated, watched episodes of other titles' shows, indexed by show id, for the nearby-episode choice.
function knownEpisodeIndex(excludedIds) {
  const index = new Map();
  const rows = db.prepare("SELECT id, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, watch_provenance, created_at, updated_at FROM watch_history WHERE media_type = 'episode' AND sync_action NOT IN ('unwatched', 'unplayed') AND season IS NOT NULL AND episode IS NOT NULL").all();
  for (const row of rows) {
    if (excludedIds.has(row.id) || isImportDayDate(row)) continue;
    const at = Date.parse(row.watched_at || "");
    if (!Number.isFinite(at) || at <= 0) continue;
    for (const token of showTokens(row)) (index.get(token) || index.set(token, []).get(token)).push({ pos: position(row), at });
  }
  return index;
}

/** The new date for one row, or null when the choice has nothing to offer for it. Pure given its inputs. */
export function redateFor(row, mode, { releaseDateOf, episodes }) {
  if (mode === "neighbour_episode" && row.media_type === "episode") {
    const mine = position(row);
    const neighbours = [...new Set(showTokens(row).flatMap((token) => episodes.get(token) || []))].filter((entry) => entry.pos !== mine);
    const before = neighbours.filter((entry) => entry.pos < mine).sort((a, b) => b.pos - a.pos)[0];
    if (before) return new Date(before.at).toISOString();
    const after = neighbours.filter((entry) => entry.pos > mine).sort((a, b) => a.pos - b.pos)[0];
    if (after) return new Date(after.at).toISOString();
  }
  const released = Date.parse(`${String(releaseDateOf(groupOf(row)) || "").slice(0, 10)}T00:00:00.000Z`);
  return Number.isFinite(released) && released > 0 && released < Date.now() ? new Date(released).toISOString() : null;
}

/**
 * Re-dates every row of one burst with the chosen rule, after a verified backup. Only the burst's own rows
 * change (updateWatchDates stamps exactly the rows given); nothing is sent to media apps or trackers.
 * Rows the rule has no date for are left as they are and counted.
 */
export async function redateImportBurst({ id, mode }, deps = {}) {
  if (!REDATE_MODES.includes(mode)) return { ok: false, status: 400, error: "Choose how to date these watches." };
  // Taken now, so the reset after the awaits below always reaches the user this was started for.
  const cache = burstCache();
  const ofBurst = () => importDayRows().filter((row) => burstId(row) === id);
  const chosen = new Set(ofBurst().map((row) => row.id));
  if (!chosen.size) return { ok: false, status: 404, error: "These watches are no longer dated the day they were imported." };
  const backup = await (deps.createWatchHistoryBackup || createWatchHistoryBackup)({ reason: "pre-bulk-redate" });
  (deps.verifyWatchBackup || verifyWatchBackup)(backup.name);
  // Read again: a watch deleted or dated by hand during the backup is left alone.
  const rows = ofBurst().filter((row) => chosen.has(row.id));
  const groups = rows.map(groupOf);
  await (deps.fetchMissingSeasons || fetchMissingSeasons)(missingSeasonsFor(groups));
  const releaseDateOf = deps.releaseDateOf || cachedReleaseDateOf;
  const episodes = mode === "neighbour_episode" ? knownEpisodeIndex(new Set(rows.map((row) => row.id))) : new Map();
  const updates = [];
  let skipped = 0;
  for (const row of rows) {
    const watchedAt = redateFor(row, mode, { releaseDateOf, episodes });
    if (watchedAt) updates.push({ id: row.id, watched_at: watchedAt }); else skipped += 1;
  }
  let updated = 0;
  for (let start = 0; start < updates.length; start += REDATE_CHUNK) {
    const result = await (deps.updateWatchDates || updateWatchDates)(updates.slice(start, start + REDATE_CHUNK));
    if (!result.ok) return { ok: false, status: 500, error: result.error, updated, skipped, backup: backup.name };
    updated += result.updated_ids?.length || 0;
  }
  cache.version = -1;
  cache.bursts = [];
  cache.ids = null;
  return { ok: true, updated, skipped, backup: backup.name };
}
