// The pause that holds back everything Plekt would send for one user while a Plex managed user is moved.
// One saved row in that user's own database, so it survives a restart and never touches another user.
// Imports only db.js and outbound.js, so every sending path can use it without an import cycle.
import { AsyncLocalStorage } from "node:async_hooks";
import { db } from "../db.js";
import { MANAGED_IMPORT_SOURCE } from "./managedImportLedger.js";
import { setOutboundWriteCheck } from "./outbound.js";

export { MANAGED_IMPORT_SOURCE };

// Starts every waiting target's detail; the dispatch sweep recognises a waiting Trakt line by it.
export const WAITING_DETAIL = "Waiting: syncing is paused while a Plex user is moved";
export const PAUSED_CODE = "MANAGED_MOVE_PAUSED";
export const PAUSED_MESSAGE = "Syncing is paused for this user while a Plex managed user is being moved. Finish or cancel the move first.";

const readPause = db.prepare("SELECT move_id, state, started_at FROM managed_profile_pause WHERE id=1");
const anyConnections = db.prepare("SELECT connection_id, ended_at FROM managed_profile_connections");

export function managedMovePause() {
  const row = readPause.get();
  return row ? { moveId: row.move_id, state: row.state, startedAt: row.started_at } : null;
}

export const isManagedMovePaused = () => readPause.get()?.state === "on";
export const isManagedMoveDraining = () => readPause.get()?.state === "draining";

export function beginManagedMovePause(moveId, connectionIds = [], now = Date.now()) {
  db.transaction(() => {
    db.prepare(`INSERT INTO managed_profile_pause(id,move_id,state,started_at) VALUES(1,?,'on',?)
      ON CONFLICT(id) DO UPDATE SET move_id=excluded.move_id,state='on',started_at=excluded.started_at`).run(moveId, now);
    const add = db.prepare(`INSERT INTO managed_profile_connections(connection_id,move_id,started_at) VALUES(?,?,?)
      ON CONFLICT(connection_id) DO UPDATE SET move_id=excluded.move_id,started_at=excluded.started_at,ended_at=NULL`);
    for (const id of connectionIds) add.run(id, moveId, now);
  }).immediate();
}

// Waiting changes go first: the next scheduled sync drains them before any catch-up, then clears the row.
export function endManagedMovePause(now = Date.now()) {
  db.transaction(() => {
    db.prepare("UPDATE managed_profile_connections SET ended_at=? WHERE ended_at IS NULL").run(now);
    db.prepare("UPDATE managed_profile_pause SET state='draining' WHERE id=1").run();
  }).immediate();
}

export const finishManagedMoveDrain = () => db.prepare("DELETE FROM managed_profile_pause WHERE id=1 AND state='draining'").run();

// A restored database has no job to carry on with, so nothing may stay paused.
export function clearManagedMovePause(now = Date.now()) {
  db.transaction(() => {
    db.prepare("DELETE FROM managed_profile_pause").run();
    db.prepare("UPDATE managed_profile_connections SET ended_at=? WHERE ended_at IS NULL").run(now);
  }).immediate();
}

export const managedMoveConnectionIds = () => anyConnections.all().map((row) => row.connection_id);

// Connections made by a move that a watch of this date must not be sent to by itself.
export function managedMoveLeftOut(watchedAt) {
  const watched = Date.parse(watchedAt);
  return anyConnections.all().filter((row) => row.ended_at == null || !(watched >= row.ended_at)).map((row) => row.connection_id);
}

// The new connection is not read or listened to until the pause ends, so Plekt's own marks are never taken for plays.
export const isPausedMoveConnection = (connectionId) => isManagedMovePaused()
  && Boolean(connectionId) && anyConnections.all().some((row) => row.ended_at == null && row.connection_id === String(connectionId));

// Titles whose only watches came from a move: nothing sends them to a server by itself.
export function watchedOnlyThroughManagedImport(rows = []) {
  return rows.length > 0 && rows.every((row) => String(row.source || "") === MANAGED_IMPORT_SOURCE);
}

export const isWaitingDetail = (detail) => String(detail || "").startsWith(WAITING_DETAIL);

export function pausedError() {
  return Object.assign(new Error(PAUSED_MESSAGE), { code: PAUSED_CODE, status: 409, expose: true });
}

// ---- The last check, just before a request leaves -------------------------------------------------------------------

const TRACKER_AND_PLEX_HOSTS = /(?:^|\.)(?:trakt\.tv|simkl\.com|plex\.tv)$/i;
// Paths only a media server has, for an address Plekt is not told about (a redirect, an old address).
const MEDIA_SERVER_PATH = /\/:\/|\/(?:PlayedItems|UserPlayedItems|PlayingItems|UserItems|FavoriteItems|UserFavoriteItems|HideFromResume|Sessions\/Playing|Playlists|actions)(?:\/|$)|\/(?:library|playlists)\//i;
const PLEX_STATE_WRITE = /\/:\/(?:scrobble|unscrobble|progress|rate|timeline)\b/i;
const SIGN_IN = /\/(?:oauth|auth|pins|QuickConnect)(?:\/|$)|\/Users\/(?:AuthenticateByName|AuthenticateWithQuickConnect)\b|\/users\/signin\b/i;
// The plugin event feed is a POST that only reads.
const READ_ONLY_POST = /\/Plekt\/Events\b|\/events\/ws-ticket$/i;
const originOf = (value) => { try { return new URL(String(value)).origin; } catch { return ""; } };
const connectionUrls = db.prepare("SELECT base_url FROM media_connections");

export function isPausedWrite(url, method = "GET") {
  const target = url instanceof URL ? url : new URL(String(url));
  const path = decodeURIComponent(target.pathname);
  if (PLEX_STATE_WRITE.test(path)) return true;
  if (["GET", "HEAD", "OPTIONS"].includes(String(method || "GET").toUpperCase())) return false;
  if (SIGN_IN.test(path) || READ_ONLY_POST.test(path)) return false;
  return TRACKER_AND_PLEX_HOSTS.test(target.hostname) || MEDIA_SERVER_PATH.test(path)
    || connectionUrls.all().some((row) => originOf(row.base_url) === target.origin);
}

// The one way through the pause: the move's own writes. A permit belongs to the running call only, names the move, and is
// asked about the exact request, so a redirect or anything started elsewhere is still refused.
const movePermit = new AsyncLocalStorage();
export const withManagedMovePermit = (moveId, allows, work) => movePermit.run({ moveId, allows }, work);

function permitted(url, method) {
  const permit = movePermit.getStore();
  return Boolean(permit) && managedMovePause()?.moveId === permit.moveId && permit.allows(url, String(method || "GET").toUpperCase()) === true;
}

setOutboundWriteCheck((url, options = {}) => {
  if (isPausedWrite(url, options.method) && isManagedMovePaused() && !permitted(url, options.method)) throw pausedError();
});

// ---- Plekt's own marks on the new account ---------------------------------------------------------------------------

export const MOVE_ECHO_MS = 15 * 60 * 1000;
const sentItem = db.prepare(`SELECT s.view_count, s.view_offset, s.last_viewed_at, c.ended_at FROM managed_profile_sends s
  JOIN managed_profile_connections c ON c.connection_id=s.connection_id WHERE s.connection_id=? AND s.item_key=? AND s.view_count IS NOT NULL`);

// Plex dates a mark today, so a title still exactly as the move left it is not a new play, however late it is reported.
// For 15 minutes after the move the counts alone decide, because Plex can still settle its own time.
export function isOwnMoveMark(connectionId, item, now = Date.now()) {
  const sent = connectionId && item?.ratingKey ? sentItem.get(String(connectionId), String(item.ratingKey)) : null;
  if (!sent || Number(item.viewCount || 0) !== sent.view_count || Number(item.viewOffset || 0) !== sent.view_offset) return false;
  return Number(item.lastViewedAt || 0) === sent.last_viewed_at || sent.ended_at == null || now - sent.ended_at < MOVE_ECHO_MS;
}

// ---- Requests refused while paused ----------------------------------------------------------------------------------

const REFUSED_WHILE_PAUSED = [
  /^(?:force-sync|cron-sync|full-sync-watchstates|server-initial-sync|add-missing-watches)$/,
  /^force-sync\/(?:media|plan(?:\/.*)?)$/, /^sync-wizard\//,
  /^(?:import|backup\/import|plembfin-backups\/restore|setup\/import|setup\/restart|setup\/initial-sync\/.*)$/,
  /^(?:tautulli|netflix)\/import$/, /^silo\/history\/import/, /^wipe-data$/, /^retry-sync$/, /^sync-history\/retry(?:-group|-all)?$/,
  /^tracker-connections\/[^/]+\/full-sync$/, /^admin-backfill-trakt$/, /^show-season-source\/trakt-replace$/,
  /^rewatch\/(?:start|retry)$/, /^(?:rating|watchlist)-sync\/(?:run|push|retry)$/, /^up-next\/sync$/,
];

// Whole jobs that send or replace history. Marking one title by hand still works: it is saved and waits.
export function isRefusedWhilePaused(path, method = "GET") {
  if (["GET", "HEAD", "OPTIONS"].includes(String(method).toUpperCase())) return false;
  return REFUSED_WHILE_PAUSED.some((pattern) => pattern.test(path));
}
