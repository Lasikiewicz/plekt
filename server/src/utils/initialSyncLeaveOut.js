import { isAuthoritativeRestoreActive } from './configStore.js';
import { destinationChange, destinationKeyOf } from './initialSyncDestinationReview.js';
import { serverConnectionsFor } from './initialSyncServerPush.js';
import { finishedRows, isHeldRow, isLeftOutRow, readInitialSync, WHOLE_SERVER_HOLD } from './initialSyncStore.js';
import { leaveOutTitles, listLeftOutTitles, takeBackLeftOutTitles } from './leftOutTitles.js';

// "Leave these out and resume sync" on the Initial sync page: the person answers the titles a media server held, and
// scheduled sync resumes once nothing else is waiting. The choice itself is kept in leftOutTitles.js.

const PAGE_SIZE = 50;
const WORKING = new Set(['waiting', 'planning', 'running', 'queued', 'waiting_quota']);
const RECHECK_FIRST = 'Recheck this server first. Plekt stored these titles before it recorded which server each one belongs to.';
const fail = (status, message) => Object.assign(new Error(message), { status });

const REASONS = {
  missing_item: 'It was not found on this destination.',
  server_item_missing: 'It is no longer on this destination.',
  ambiguous_identity: 'Plekt could not tell which show or film this is.',
  tracker_ambiguous: 'Plekt could not tell which show or film this is.',
  no_verified_id: 'It has no confirmed ID.',
  no_watched_date: 'Plekt has no watched date for it.',
  implausible_watch_date: 'Its watched date in Plekt looks like a placeholder.',
  provider_limitation: 'This destination cannot mark it watched.',
  check_failed: 'Plekt could not check it on the server.',
  write_not_confirmed: 'The server did not confirm it as watched.',
  newer_state_kept: 'The server has a newer change of its own, which was kept.',
  plekt_changed_since_preview: 'It changed in Plekt before it could be sent.',
  plekt_no_longer_watched: 'Plekt no longer has it as watched.',
  shared_file_state: 'Its file also holds an episode Plekt does not have as watched.',
  connection_unavailable: 'The connection was not available.',
  connection_changed: 'The connection changed.',
  out_of_scope: 'It is outside the libraries in scope.',
  pending_write: 'Another change to it is still being sent.',
  [WHOLE_SERVER_HOLD]: 'No libraries are in scope on this server.',
};
const reasonFor = (item) => REASONS[String(item.reason || '').toLowerCase()] || item.detail || 'It was held for review.';

// The connections one destination covers. A job stored before each server had its own row can name several at once.
function connectionsOf(config, destination) {
  if (destination.connectionId) return [destination.connectionId];
  return serverConnectionsFor(config, destination.provider, destination.connectionIds).map((conn) => conn.connectionId);
}

/** Whether the held titles of this server can be left out now, and why not when only a recheck is missing. */
export function leaveOutOffer(job, destination, config) {
  const none = { offered: false, reason: '', rows: [] };
  if (!job || WORKING.has(job.status) || destination.kind === 'tracker' || destination.leftOut || destinationChange(config, destination)) return none;
  // null while it is working, was interrupted or failed as a whole.
  const held = (finishedRows(job.id, destination) || []).filter(isHeldRow);
  const open = held.filter((item) => !isLeftOutRow(destination, item));
  if (!open.length || held.some((item) => item.reason === WHOLE_SERVER_HOLD)) return none;
  const connections = connectionsOf(config, destination);
  const rows = open.map((item) => ({ ...item, provider: destination.provider, connectionId: item.connectionId || (connections.length === 1 ? connections[0] : '') }));
  return rows.every((item) => item.connectionId) ? { offered: true, reason: '', rows } : { offered: false, reason: RECHECK_FIRST, rows: [] };
}

/** Adds `leaveOut` ({ offered, reason }) to each server of the page's summary. */
export function withLeaveOutOffers(summary, job, config) {
  if (!job) return summary;
  const byKey = new Map(job.destinations.map((destination) => [destinationKeyOf(destination), destination]));
  return { ...summary, destinations: summary.destinations.map((entry) => {
    const destination = entry.held ? byKey.get(entry.key) : null;
    if (!destination || destination.kind === 'tracker') return entry;
    const { offered, reason } = leaveOutOffer(job, destination, config);
    return { ...entry, leaveOut: { offered, reason } };
  }) };
}

function destinationOf(key) {
  const job = readInitialSync();
  const destination = job?.destinations.find((entry) => destinationKeyOf(entry) === key);
  if (!destination) throw fail(404, 'This destination is not part of the first transfer.');
  return { job, destination };
}

/** Leaves every held title of one server out of it. Returns how many. */
export function leaveOutHeldTitles(key, { config }) {
  const { job, destination } = destinationOf(key);
  const offer = leaveOutOffer(job, destination, config);
  if (!offer.offered) throw fail(409, offer.reason || 'This server has no held titles that can be left out now. Refresh and check it again.');
  return leaveOutTitles(offer.rows);
}

/** "Hold sync again": takes the choice back for one server. Returns how many titles are waiting for an answer again. */
export function holdTitlesAgain(key, { config, syncActive = () => false }) {
  const { job, destination } = destinationOf(key);
  // A sync already under way would send these titles before the hold could stop it.
  if (WORKING.has(job.status) || isAuthoritativeRestoreActive() || syncActive()) throw fail(409, 'Another sync is running. Try again when it finishes.');
  const connections = new Set([...connectionsOf(config, destination), ...destination.items.map((item) => item.connectionId).filter(Boolean)]);
  let count = 0;
  for (const connectionId of connections) count += takeBackLeftOutTitles(connectionId);
  if (!count) throw fail(409, 'No titles are left out of this server.');
  return count;
}

function labelOf(item) {
  const title = String(item.title || item.showTitle || 'Untitled').trim() || 'Untitled';
  const show = String(item.showTitle || '').trim();
  const name = show && !title.toLowerCase().startsWith(show.toLowerCase()) ? `${show} · ${title}` : title;
  return item.season != null && item.episode != null && !/\bS\d+E\d+\b/i.test(name) ? `${name} · S${item.season}E${item.episode}` : name;
}

/** One page of every held and left-out title of a destination, each with a plain reason. */
export function heldTitlesPage(key, { config, offset = 0, limit = PAGE_SIZE } = {}) {
  const { destination } = destinationOf(key);
  const rows = destination.items.filter(isHeldRow).map((item) => ({ ...item, leftOut: isLeftOutRow(destination, item) }));
  // A left-out title can lose its row when a recheck no longer finds it on the server; the choice still stands.
  const known = new Set(rows.filter((item) => item.leftOut).map((item) => labelOf(item).toLowerCase()));
  const kept = destination.kind === 'tracker' ? [] : connectionsOf(config, destination).flatMap(listLeftOutTitles)
    .filter((item) => !known.has(labelOf(item).toLowerCase())).map((item) => ({ ...item, leftOut: true }));
  const all = [...rows, ...kept];
  const start = Math.max(0, Math.trunc(Number(offset)) || 0);
  const size = Math.min(200, Math.max(1, Math.trunc(Number(limit)) || PAGE_SIZE));
  return { destination: key, total: all.length, offset: start,
    items: all.slice(start, start + size).map((item) => ({ label: labelOf(item), reason: reasonFor(item), leftOut: item.leftOut })) };
}
