// Two rules for titles that came from a Plex managed user's plays: when an unwatch may be believed, and what automatic
// repair must leave alone.
import { db } from "../db.js";
import { getPlaystateForMediaSync } from "./dataRepo.js";
import { MANAGED_IMPORT_SOURCE, managedMoveConnectionIds, managedMoveLeftOut, watchedOnlyThroughManagedImport } from "./managedProfilePause.js";
import { isTargetFulfilled } from "./syncHistoryTelemetry.js";
import { MEDIA_PROVIDERS } from "./connectionConfig.js";

const anyImported = db.prepare("SELECT 1 FROM managed_profile_imported LIMIT 1");
const WATCHED = "COALESCE(sync_action,'watched') NOT IN ('unwatched','unplayed')";
const COLUMNS = "id,source,source_connection_id,sync_dispatch_telemetry,sync_dispatch_json,imdb_id,tmdb_id,tvdb_id";
const moviesBy = Object.fromEntries(["imdb", "tmdb"].map((name) => [name, db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE ${name}_id=? AND media_type='movie' AND ${WATCHED}`)]));
const episodesBy = Object.fromEntries(["imdb", "tmdb", "tvdb"].map((name) => [name, db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE ${name}_id=? AND media_type='episode' AND season=? AND episode=? AND ${WATCHED}`)]));
const episodesByTitle = db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE media_type='episode' AND season=? AND episode=? AND show_title_lower=? AND ${WATCHED}`);
const moviesByTitle = db.prepare(`SELECT ${COLUMNS} FROM watch_history WHERE media_type='movie' AND title_lower=? AND ${WATCHED}`);

export function watchedRows(media = {}) {
  const ids = media.ids || {};
  const rows = new Map();
  const add = (found) => found.forEach((row) => rows.set(row.id, row));
  const type = media.type || media.media_type || media.mediaType;
  if (type === "movie") {
    for (const [name, statement] of Object.entries(moviesBy)) if (ids[name]) add(statement.all(String(ids[name])));
    if (!rows.size && media.title) add(moviesByTitle.all(String(media.title).toLowerCase()));
  } else if (media.season != null && media.episode != null) {
    for (const [name, statement] of Object.entries(episodesBy)) if (ids[name]) add(statement.all(String(ids[name]), Number(media.season), Number(media.episode)));
    // A notification often carries the episode's own IDs, which never equal the stored show IDs.
    const show = media.showTitle || media.show_title;
    if (!rows.size && show) add(episodesByTitle.all(Number(media.season), Number(media.episode), String(show).toLowerCase()));
  }
  return [...rows.values()];
}

function confirmedOn(row, provider, connectionId, moveConnection) {
  const source = String(row.source || "").toLowerCase();
  const rowConnection = String(row.source_connection_id || "");
  if (source === provider || source.startsWith(`${provider}_`)) {
    if (!connectionId || rowConnection === connectionId) return true;
    if (!rowConnection && !moveConnection) return true;
  }
  return isTargetFulfilled(row, provider, { connectionId });
}

// The new account starts empty, so "not watched" there says nothing until a watch of that title was confirmed on it.
export function unwatchNeedsConfirmation(media = {}) {
  const provider = String(media.source || "").toLowerCase();
  if (!MEDIA_PROVIDERS.includes(provider)) return false;
  const connectionId = String(media.sourceConnectionId || media.source_connection_id || "").replace(/^legacy:.*/, "");
  const moveConnection = Boolean(connectionId) && managedMoveConnectionIds().includes(connectionId);
  if (!moveConnection && !anyImported.get()) return false;
  const rows = watchedRows(media);
  if (!moveConnection && !rows.some((row) => row.source === MANAGED_IMPORT_SOURCE)) return false;
  return !rows.some((row) => confirmedOn(row, provider, connectionId, moveConnection));
}

export function unconfirmedUnwatchResult(id = "") {
  const details = "Not watched yet on this server, so its unwatched mark was ignored. The plays came from a moved Plex user.";
  return { wasDeleted: false, id, alreadyUnwatched: true, deferred: true, summary: { skipped: true, status: "skipped", details, targetStates: [] } };
}

// Automatic repair never sends such a title anywhere; sending it is the person's choice.
export const isManagedImportOnly = (media) => Boolean(anyImported.get()) && watchedOnlyThroughManagedImport(watchedRows(media));

// The same two rules for a server that disagrees with Plekt and would be put right without anybody asking: null when the
// title is left alone, otherwise the connections to leave out.
export function managedMoveRestoreLimits(media) {
  if (isManagedImportOnly(media)) return null;
  return managedMoveConnectionIds().length ? managedMoveLeftOut(getPlaystateForMediaSync(media)?.watched_at || media.watched_at) : [];
}
