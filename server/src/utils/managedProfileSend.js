// Sends one move's titles to the new Plex account: the watched mark first, then a resume position from the old profile.
// Every title is read just before and just after its write, and its result is saved, so a stop anywhere repeats nothing.
import { db } from "../db.js";
import { loadMediaConfig } from "./configStore.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { getMediaConnectionById, getPlexLegacyAuthDevice } from "./mediaConnectionRepo.js";
import { getPlaystateForMediaSync } from "./dataRepo.js";
import { managedPlayMedia } from "./managedProfileImport.js";
import { isRestoredOnly } from "./lostWatchHolds.js";
import { isSameServerTitle, ManagedProfileError, managedProfileToken, openPinnedPlexServer, readLibraryMap, readProfilePositions } from "./managedProfileSource.js";
import { moveAccount, ownerConnectionFor } from "./managedProfileAccount.js";
import { withManagedMovePermit } from "./managedProfilePause.js";
import { plexAccount } from "./plexServerLibraries.js";
import { getValidPlexToken } from "./plexTokenManager.js";
import { mergeTargetTelemetry } from "./syncHistoryTelemetry.js";
import { runAsAdmin } from "./userContext.js";
import { plexHistoricalSyncAllowed } from "./watchSyncPolicy.js";

export const MIN_POSITION_MS = 60_000;
export const SEND_BATCH = 25;
const POSITION_SLACK_MS = 10_000;
const READ_BATCH = 50;
const ATTEMPTS = 3;
const MAX_FAILURES_IN_A_ROW = 3;
const LIBRARY = "com.plexapp.plugins.library";
export const HISTORICAL_OFF_MESSAGE = "\"Sync historical watched items to Plex\" is off, so nothing from the move would reach the new account. Turn it on, then start again.";

const stopped = () => new ManagedProfileError("STOPPED", "The move was stopped.");
const sendStopped = (message) => new ManagedProfileError("SEND_STOPPED", message, 502);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const importedPlays = db.prepare(`SELECT p.*, i.watch_record_id FROM managed_profile_plays p JOIN managed_profile_imported i ON i.server_id=? AND i.account_id=? AND i.history_key=p.history_key
  WHERE p.move_id=? AND p.read_id=? AND i.outcome IN ('added','existing') ORDER BY p.viewed_at DESC, p.history_key`);
const readSend = db.prepare("SELECT * FROM managed_profile_sends WHERE connection_id=? AND item_key=?");
const saveSend = db.prepare(`INSERT INTO managed_profile_sends(connection_id,item_key,move_id,title,mark_state,position_state,position_ms,detail,view_count,view_offset,last_viewed_at,updated_at)
  VALUES(@connection_id,@item_key,@move_id,@title,@mark_state,@position_state,@position_ms,@detail,@view_count,@view_offset,@last_viewed_at,@updated_at)
  ON CONFLICT(connection_id,item_key) DO UPDATE SET move_id=excluded.move_id,title=excluded.title,mark_state=excluded.mark_state,position_state=excluded.position_state,position_ms=excluded.position_ms,
    detail=excluded.detail,view_count=excluded.view_count,view_offset=excluded.view_offset,last_viewed_at=excluded.last_viewed_at,updated_at=excluded.updated_at`);
const EMPTY = { mark_state: "", position_state: "", position_ms: 0, detail: "", view_count: null, view_offset: null, last_viewed_at: null };

export function recordSend(connectionId, itemKey, moveId, values) {
  saveSend.run({ ...EMPTY, title: "", ...(readSend.get(connectionId, itemKey) || {}), ...values, connection_id: connectionId, item_key: itemKey, move_id: moveId, updated_at: Date.now() });
}

export const cutOffSends = (connectionId, moveId) => db.prepare("SELECT item_key AS itemKey FROM managed_profile_sends WHERE connection_id=? AND move_id=? AND mark_state='sending'").all(connectionId, moveId);
export const DONE_MARKS = ["sent", "already", "part_watched"];
const DONE_PLACES = ["sent", "kept_newer", "watched"];

export function moveSendCounts(moveId) {
  const counts = {};
  for (const row of db.prepare(`SELECT connection_id, mark_state, position_state, COUNT(*) AS n FROM managed_profile_sends WHERE move_id=? GROUP BY 1,2,3`).all(moveId)) {
    const entry = counts[row.connection_id] ||= { marks: {}, positions: {} };
    if (row.mark_state) entry.marks[row.mark_state] = (entry.marks[row.mark_state] || 0) + row.n;
    if (row.position_state) entry.positions[row.position_state] = (entry.positions[row.position_state] || 0) + row.n;
  }
  return counts;
}

// Everything that did not end as a watched mark or a set position on that server.
export const unmovedTitles = (moveId, { limit = 500, offset = 0 } = {}) => db.prepare(`SELECT connection_id AS connectionId, item_key AS itemKey, title, mark_state AS mark, position_state AS position, position_ms AS positionMs, detail
  FROM managed_profile_sends WHERE move_id=? AND (mark_state NOT IN ('','sent','already') OR position_state NOT IN ('','sent')) ORDER BY title, item_key LIMIT ? OFFSET ?`).all(moveId, limit, offset);

const titleKey = (play) => (play.match_state === "matched" && play.rating_key ? play.rating_key : `gone:${play.history_key}`);

// One entry per item on the old server, newest play first.
export function titlesOf(plays) {
  const titles = new Map();
  for (const play of plays) {
    const key = titleKey(play);
    const title = titles.get(key) || { key, play, media: managedPlayMedia(play), recordIds: new Set() };
    if (play.watch_record_id) title.recordIds.add(play.watch_record_id);
    titles.set(key, title);
  }
  return [...titles.values()];
}

export const movedTitles = (move) => titlesOf(importedPlays.all(move.serverId, move.accountId, move.id, move.readId));

const rowTelemetry = db.prepare("SELECT id, source, sync_dispatch_telemetry, sync_dispatch_json FROM watch_history WHERE id=?");
const setTelemetry = db.prepare("UPDATE watch_history SET sync_dispatch_telemetry=?, sync_dispatch_json=? WHERE id=?");

// Saves on the watch itself that this very server was read as watched. Only then is a later unwatch there believed.
export function confirmWatches(recordIds, connection, detail) {
  for (const id of recordIds) {
    const row = rowTelemetry.get(id);
    if (!row) continue;
    const merged = mergeTargetTelemetry(row, { targets: [{ target: connection.provider, connectionId: connection.id, serverId: connection.serverId, serverName: connection.serverName, status: "success", detail }] });
    setTelemetry.run(merged.text, merged.json, id);
  }
}

// ---- One Plex account, one address ----------------------------------------------------------------------------------

async function patient(work, wait) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await work(); } catch (error) {
      if (error instanceof ManagedProfileError && error.code !== "SEND_STOPPED") throw error;
      if (attempt >= ATTEMPTS) throw sendStopped("The Plex server stopped answering. What was already sent is saved; continue or cancel the move.");
      await wait(500 * attempt);
    }
  }
}

// The new account's own view of these items. An item it cannot see is simply missing from the answer.
async function readItems(server, keys, wait) {
  const { status, items } = await patient(async () => {
    const response = await server.raw(`/library/metadata/${keys.map(encodeURIComponent).join(",")}?includeGuids=1`);
    if (response.status === 404) return { status: 404, items: [] };
    if (!response.ok) throw sendStopped(`Plex answered HTTP ${response.status}.`);
    return { status: response.status, items: (await response.json())?.MediaContainer?.Metadata || [] };
  }, wait);
  if (status === 404 && keys.length > 1) {
    const found = new Map();
    for (const key of keys) for (const [name, item] of await readItems(server, [key], wait)) found.set(name, item);
    return found;
  }
  return new Map(items.filter((item) => keys.includes(String(item.ratingKey))).map((item) => [String(item.ratingKey), item]));
}

// Why an item is left alone, or "" when it can be written.
function itemProblem(play, item, libraryIds) {
  if (!item) return "not_available";
  if (!isSameServerTitle(play, item)) return "changed";
  return libraryIds.includes(String(item.librarySectionID)) ? "" : "not_chosen";
}
export function markProblem(title, item, libraryIds) {
  if (title.key.startsWith("gone:")) return "not_available";
  // Watched only through a restored lost watch is not something to send.
  if (getPlaystateForMediaSync(title.media)?.state !== "watched" || isRestoredOnly(title.media)) return "unwatched";
  return itemProblem(title.play, item, libraryIds) || (Number(item.viewCount || 0) > 0 ? "already" : Number(item.viewOffset || 0) > 0 ? "part_watched" : "");
}

const counted = (item) => ({ view_count: Number(item?.viewCount || 0), view_offset: Number(item?.viewOffset || 0), last_viewed_at: Number(item?.lastViewedAt || 0) });

// Read-only, before the move: what each title would do, with the sign-in that is still kept aside.
export async function previewAccountSend({ titles, positions, account, connection = null, serverToken }, deps = {}) {
  const wait = deps.wait || pause;
  const server = await (connection
    ? openPinnedPlexServer(connection, { ...deps, addresses: [...new Set([connection.baseUrl, ...account.addresses])] })
    : openPinnedPlexServer({ serverId: account.serverId }, { ...deps, addresses: account.addresses, serverToken: async () => serverToken }));
  const libraryIds = connection ? (getProviderLibrarySelection(await loadMediaConfig(), account.connectionId).selectedIds || []).map(String) : account.libraryIds;
  // What an earlier run dealt with is not sent again, whatever happened to it on the account since.
  const saved = (key) => (connection ? readSend.get(account.connectionId, key) : null);
  const counts = { done: 0, send: 0, already: 0, part_watched: 0, not_available: 0, not_chosen: 0, changed: 0 };
  const items = new Map();
  const keys = [...new Set([...titles.map((title) => title.key).filter((key) => !key.startsWith("gone:")), ...(positions.items || []).map((entry) => entry.ratingKey)])];
  for (let index = 0; index < keys.length; index += READ_BATCH) for (const [key, item] of await readItems(server, keys.slice(index, index + READ_BATCH), wait)) items.set(key, item);
  const marked = new Set();
  for (const title of titles) {
    const item = items.get(title.key);
    const before = saved(title.key)?.mark_state;
    // A title left part watched by an earlier run is still left as it is, not watched.
    const problem = DONE_MARKS.includes(before) ? (before === "part_watched" ? before : "done") : title.key.startsWith("gone:") ? "not_available" : itemProblem(title.play, item, libraryIds)
      || (Number(item.viewCount || 0) > 0 ? "already" : Number(item.viewOffset || 0) > 0 ? "part_watched" : "");
    counts[problem || "send"] += 1;
    if (!problem) marked.add(title.key);
  }
  const place = (entry) => {
    const item = items.get(entry.ratingKey);
    if (DONE_PLACES.includes(saved(entry.ratingKey)?.position_state) || itemProblem(entry.play, item, libraryIds) || Number(item.viewOffset || 0) > 0) return false;
    return entry.viewCount > 0 || !(Number(item.viewCount || 0) > 0 || marked.has(entry.ratingKey) || getPlaystateForMediaSync(entry.media)?.state === "watched");
  };
  const partWatched = (positions.items || []).length;
  const carried = positions.state === "read" ? positions.items.filter(place).length : 0;
  return { titles: counts, positions: { state: positions.state, partWatched, send: carried, stay: partWatched - carried } };
}

// ---- The old profile's places ---------------------------------------------------------------------------------------

// The profile's own token is only held in this call. It is used where Plex refuses an invalid one and does not answer this
// one as the owner.
export async function readOldPositions(move, deps = {}) {
  const owner = await ownerConnectionFor(move.serverId, deps);
  return runAsAdmin(async () => {
    const token = await managedProfileToken(owner, move.accountId, deps);
    if (!token) return { state: "no_token", items: [] };
    const server = await openPinnedPlexServer(owner, { ...deps, serverToken: async () => token });
    if ((await server.raw("/accounts")).status !== 403) return { state: "not_checked", items: [] };
    const found = (await readProfilePositions(server.get)).filter((entry) => entry.viewOffset >= MIN_POSITION_MS);
    if (!found.length) return { state: "read", items: [] };
    // Show IDs, so Plekt's own state of each title can be looked up.
    const library = await readLibraryMap((await openPinnedPlexServer(owner, deps)).get, found);
    return { state: "read", items: found.map((entry) => {
      const ids = library.get(entry.ratingKey)?.ids || {};
      const play = { media_type: entry.type, title: entry.title, show_title: entry.showTitle, season: entry.season, episode: entry.episode, release_date: entry.releaseDate, imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb };
      return { ratingKey: entry.ratingKey, viewOffset: entry.viewOffset, viewCount: entry.viewCount, play, media: managedPlayMedia(play) };
    }) };
  });
}

// ---- Sending --------------------------------------------------------------------------------------------------------

// `mayContinue` is asked before every write; `progress` is told how far it is.
export async function sendToNewAccount({ move, connectionId, mayContinue, progress = () => {} }, deps = {}) {
  const { wait = pause, readAccount = plexAccount, accountToken = getValidPlexToken, batchSize = SEND_BATCH } = deps;
  const account = moveAccount(move.id);
  let server = null;
  let libraryIds = [];

  // Account, server, access and settings, before each batch.
  const check = async () => {
    const connection = getMediaConnectionById(connectionId);
    if (!connection || connection.remoteUserId !== account.accountId || connection.serverId !== move.serverId) throw sendStopped("The new account's connection was changed or removed.");
    if (!plexHistoricalSyncAllowed({ config: await loadMediaConfig(), connectionId })) throw new ManagedProfileError("HISTORICAL_OFF", HISTORICAL_OFF_MESSAGE);
    server ||= await openPinnedPlexServer(connection, { ...deps, addresses: [...new Set([connection.baseUrl, ...account.addresses])] });
    const person = await patient(async () => readAccount(getPlexLegacyAuthDevice(), await accountToken({ connectionId })), wait);
    if (person.id !== account.accountId) throw sendStopped("The new account's sign-in now belongs to someone else.");
    // Only the owner may list accounts: an answer here would mean these marks land on the owner.
    const [identity, accounts, sections] = await patient(async () => Promise.all([server.raw("/identity"), server.raw("/accounts"), server.raw("/library/sections")]), wait);
    const machine = identity.ok ? (await identity.json())?.MediaContainer?.machineIdentifier : "";
    if (machine !== move.serverId || ![401, 403].includes(accounts.status) || !sections.ok) throw sendStopped("The Plex server no longer answers as this account's server.");
    const visible = ((await sections.json())?.MediaContainer?.Directory || []).map((entry) => String(entry.key));
    libraryIds = (getProviderLibrarySelection(await loadMediaConfig(), connectionId).selectedIds || []).map(String).filter((id) => visible.includes(id));
    return connection;
  };

  const save = (key, values) => recordSend(connectionId, key, move.id, values);
  const readOne = async (key) => (await readItems(server, [key], wait)).get(key) || null;
  // One exact address and nothing else may leave while the pause is on.
  const write = async (path, values) => {
    if (!mayContinue()) throw stopped();
    const exact = new URL(`${server.base}${path}?${new URLSearchParams({ ...values, identifier: LIBRARY })}`);
    await withManagedMovePermit(move.id, (url, method) => method === "GET" && String(url) === exact.href, () => server.raw(`${path}${exact.search}`)).catch(() => null);
  };
  // The answer to a write proves nothing either way: the item itself is read, and written once more only if it did not change.
  const writeAndRead = async (key, path, values, landed) => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await write(path, values);
      for (let look = 1; look <= ATTEMPTS; look += 1) {
        const item = await readOne(key);
        if (item && landed(item)) return { item, ok: true };
        if (look < ATTEMPTS) await wait(400 * look);
      }
    }
    return { item: await readOne(key), ok: false };
  };

  const markOne = async (title, connection) => {
    const before = readSend.get(connectionId, title.key);
    if (DONE_MARKS.includes(before?.mark_state)) return "done";
    const item = title.key.startsWith("gone:") ? null : await readOne(title.key);
    const problem = markProblem(title, item, libraryIds);
    const name = title.media.title;
    // A write that was cut off and did land is this move's own mark.
    if (["already", "part_watched"].includes(problem)) {
      const mine = problem === "already" && before?.mark_state === "sending";
      save(title.key, { title: name, mark_state: mine ? "sent" : problem, detail: "", ...(mine ? counted(item) : {}) });
      if (problem === "already") confirmWatches(title.recordIds, connection, mine ? "Watched mark sent by the move" : "Already watched there");
      return "done";
    }
    if (problem) { save(title.key, { title: name, mark_state: problem }); return "done"; }
    save(title.key, { title: name, mark_state: "sending" });
    const result = await writeAndRead(title.key, "/:/scrobble", { key: title.key }, (now) => Number(now.viewCount || 0) > 0);
    if (!result.ok) { save(title.key, { mark_state: "failed", detail: "Plex did not show it as watched afterwards." }); return "failed"; }
    db.transaction(() => {
      save(title.key, { mark_state: "sent", detail: "", ...counted(result.item) });
      confirmWatches(title.recordIds, connection, "Watched mark sent by the move");
    }).immediate();
    return "done";
  };

  const placeOne = async (entry) => {
    const key = entry.ratingKey;
    const before = readSend.get(connectionId, key);
    if (DONE_PLACES.includes(before?.position_state)) return;
    const values = { title: entry.media.title, position_ms: entry.viewOffset };
    const near = (item) => Math.abs(Number(item.viewOffset || 0) - entry.viewOffset) <= POSITION_SLACK_MS;
    const item = await readOne(key);
    const problem = itemProblem(entry.play, item, libraryIds);
    if (problem) return save(key, { ...values, position_state: problem });
    if (Number(item.viewOffset || 0) > 0) {
      const mine = before?.position_state === "sending" && near(item);
      return save(key, { ...values, position_state: mine ? "sent" : "kept_newer", ...(mine ? counted(item) : {}) });
    }
    // The mark goes first, so a title still waiting for its mark waits for its place too.
    if (["sending", "failed"].includes(before?.mark_state)) return save(key, { ...values, position_state: "unconfirmed" });
    const watched = Number(item.viewCount || 0) > 0;
    if ((watched || getPlaystateForMediaSync(entry.media)?.state === "watched") && !entry.viewCount) return save(key, { ...values, position_state: "watched" });
    save(key, { ...values, position_state: "sending" });
    const result = await writeAndRead(key, "/:/progress", { key, time: String(entry.viewOffset), state: "stopped" }, near);
    const keptMark = !watched || Number(result.item?.viewCount || 0) > 0;
    save(key, { position_state: result.ok && keptMark ? "sent" : "unconfirmed", ...(result.item ? counted(result.item) : {}) });
  };

  let connection = await check();
  const titles = movedTitles(move);
  let failures = 0;
  for (const [index, title] of titles.entries()) {
    if (!mayContinue()) throw stopped();
    if (index && index % batchSize === 0) connection = await check();
    failures = await markOne(title, connection) === "failed" ? failures + 1 : 0;
    if (failures >= MAX_FAILURES_IN_A_ROW) throw sendStopped("Plex did not accept several watched marks in a row.");
    progress({ step: "marks", done: index + 1, total: titles.length });
  }

  const positions = await readOldPositions(move, deps);
  for (const [index, entry] of positions.items.entries()) {
    if (!mayContinue()) throw stopped();
    if (index % batchSize === 0) connection = await check();
    await placeOne(entry);
    progress({ step: "positions", done: index + 1, total: positions.items.length });
  }
  return { titles: titles.length, positions: positions.state };
}
