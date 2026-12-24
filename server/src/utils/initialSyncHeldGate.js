import { db } from '../db.js';
import { readInitialSyncHeader } from './initialSyncStore.js';
import { titleKey } from './initialSyncMatches.js';

// While the person has chosen to come back to the Initial sync list later, normal syncing runs again but the titles
// still held for a tracker (identity or date holds) are not sent to it. Their plays reach the tracker through the
// Initial sync recheck once they are resolved, which compares Plekt's full history with the tracker's.
const TITLE_HOLD_REASONS = new Set([
  'ambiguous_identity', 'tracker_ambiguous', 'no_verified_id',
  'no_watched_date', 'implausible_watch_date', 'plekt_no_longer_watched', 'plekt_changed_since_preview',
]);
const CACHE_MS = 5000;
let cache = { at: 0, jobId: '', keys: new Set() };

const heldKey = (title, season, episode) => {
  const name = titleKey(title);
  if (!name) return '';
  return season != null && episode != null && season !== '' && episode !== '' ? `${name}|${Number(season)}|${Number(episode)}` : name;
};

// Rows stored by v2.7.1 carry only a label ("Show S01E01"). The code is removed only when it is the row's own
// season and episode, so a show whose real name ends in an episode code is left alone.
function showNameFromLabel(title, season, episode) {
  const match = /^(.+?)\s+(?:-\s+)?S(\d+)E(\d+)(?:\s+-\s+.*)?$/i.exec(String(title || ''));
  return match && season != null && episode != null && Number(match[2]) === Number(season) && Number(match[3]) === Number(episode) ? match[1] : '';
}

function heldKeys(job) {
  if (cache.jobId === job.id && Date.now() - cache.at < CACHE_MS) return cache.keys;
  const trackerKeys = new Set((job.destinations || []).filter((destination) => destination.kind === 'tracker' && (job.deferredTrackers === true || destination.leftOut)).map((destination) => destination.key || destination.provider));
  const keys = new Set();
  const rows = db.prepare("SELECT destination, item_json FROM initial_sync_items WHERE job_id=? AND status='review'").all(job.id);
  for (const row of rows) {
    if (!trackerKeys.has(row.destination)) continue;
    let item;
    try { item = JSON.parse(row.item_json); } catch { continue; }
    if (!TITLE_HOLD_REASONS.has(String(item.reason || '').toLowerCase())) continue;
    const names = item.showTitle ? [item.showTitle] : [item.title, showNameFromLabel(item.title, item.season, item.episode)];
    for (const name of names) {
      const key = heldKey(name, item.season, item.episode);
      if (key) keys.add(key);
    }
  }
  cache = { at: Date.now(), jobId: job.id, keys };
  return keys;
}

export function resetInitialSyncHeldGate() {
  cache = { at: 0, jobId: '', keys: new Set() };
}

// A reason when this play is for a title still held on the Initial sync page, otherwise an empty string.
export function initialSyncHeldSkipReason(media = {}, label = 'the tracker') {
  const job = readInitialSyncHeader();
  // The choice itself, not deferredTrackersOnly: held titles stay out while a media app is being rechecked too.
  // A tracker left out of the first sync keeps its held titles out in the same way.
  if (job?.deferredTrackers !== true && !(job?.destinations || []).some((destination) => destination.kind === 'tracker' && destination.leftOut)) return '';
  const type = String(media.type || media.media_type || media.mediaType || '');
  const season = media.season ?? null;
  const episode = media.episode ?? null;
  const names = type === 'episode'
    ? [media.showTitle, media.show_title, media.seriesTitle, String(media.title || '').replace(/\s+-\s+S\d+E\d+.*$/i, '')]
    : [media.title];
  const keys = heldKeys(job);
  for (const name of names) {
    const key = heldKey(name, type === 'episode' ? season : null, type === 'episode' ? episode : null);
    if (key && keys.has(key)) return `Held on the Initial sync page until it is resolved there, so it is not sent to ${label} yet`;
  }
  return '';
}
