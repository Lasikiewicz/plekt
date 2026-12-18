import { db } from '../db.js';
import { readInitialSyncHeader, deferredTrackersOnly } from './initialSyncStore.js';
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

function heldKeys(job) {
  if (cache.jobId === job.id && Date.now() - cache.at < CACHE_MS) return cache.keys;
  const trackerKeys = new Set((job.destinations || []).filter((destination) => destination.kind === 'tracker').map((destination) => destination.key || destination.provider));
  const keys = new Set();
  const rows = db.prepare("SELECT destination, item_json FROM initial_sync_items WHERE job_id=? AND status='review'").all(job.id);
  for (const row of rows) {
    if (!trackerKeys.has(row.destination)) continue;
    let item;
    try { item = JSON.parse(row.item_json); } catch { continue; }
    if (!TITLE_HOLD_REASONS.has(String(item.reason || '').toLowerCase())) continue;
    const key = heldKey(item.showTitle || item.title, item.season, item.episode);
    if (key) keys.add(key);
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
  if (!deferredTrackersOnly(job)) return '';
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
