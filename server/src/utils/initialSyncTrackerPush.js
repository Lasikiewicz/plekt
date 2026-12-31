import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { getActiveUserName } from './userContext.js';
import { readReconciliationSnapshot } from './reconciliationSnapshot.js';
import { createTrackerHandlers } from './syncWizardTrackers.js';
import { createBackgroundPacer } from './eventLoop.js';

// Onboarding's tracker push (Import & sync) uses the Full Sync wizard's tracker stage as it is: Plekt's final watched
// items (plektWatchedItems) are compared with the tracker's complete watch history (planTrackerDiff), dated per the
// connection's prefer-earliest setting (datedForTracker), and sent through the stage's own handlers - the recheck
// (same account, Plekt still watched, no open normal-sync write, tracker still missing the play), the write and the
// tracker readback. Only missing plays are ever added: no removal, unwatch or re-dating exists in this path.
// Items the plan cannot send (no verified id, ambiguous identity, tracker_ambiguous, pending_write, undated) are
// reported as review rows and never written.

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const LABEL = { trakt: 'Trakt', simkl: 'Simkl' };
const HELD_TEXT = {
  no_verified_id: 'Plekt has no verified id for this item, so nothing was sent.',
  no_watched_date: 'Plekt has no watched date for this item, so nothing was sent.',
  implausible_watch_date: 'Plekt\'s watched date for this item is a placeholder, so nothing was sent.',
  ambiguous_identity: 'The match is ambiguous, so nothing was sent.',
  tracker_ambiguous: 'The tracker\'s ids for this title disagree with Plekt\'s, so nothing was sent.',
  pending_write: 'A normal sync write for this item is already open on the tracker, so nothing was sent.',
};
const SKIP_TEXT = {
  already_on_tracker: 'Already on the tracker.',
  connection_changed: 'The tracker connection changed; it was not sent.',
  plekt_changed_since_preview: 'Plekt changed this item after the plan was made; it was not sent.',
  plekt_no_longer_watched: 'Plekt no longer has this item as watched; it was not sent.',
  pending_write: 'A normal sync write for this item is open on the tracker; it was not sent.',
  tracker_ambiguous: 'The tracker\'s ids for this title disagree with Plekt\'s; it was not sent.',
  out_of_scope: 'The tracker is outside this run; it was not sent.',
};
const mediaOf = (item) => ({ type: item.type, title: item.title, showTitle: item.showTitle || '', season: item.season ?? null, episode: item.episode ?? null, ids: item.ids });
const rowOf = (id, media, patch = {}) => ({ id, title: media.title, showTitle: media.showTitle || '', type: media.type, season: media.season, episode: media.episode, media, status: 'pending', detail: '', ...patch });

/**
 * Plan and send one tracker's missing plays. `setItems(rows)` stores the destination's rows, `updateItems(outcomes)`
 * changes them, `current()` is the async guard, `lease()` the synchronous one called before each write, and `backup()`
 * runs once before the first write.
 */
export async function runInitialTrackerPush({ provider, current, lease, setItems, updateItems, backup, deps = {} }) {
  const readSnapshot = deps.readSnapshot || (() => readReconciliationSnapshot(db, { tenantId: getActiveUserName() }));
  const run = { scope: { trackers: { [provider]: true } } };
  const handlers = (deps.createHandlers || createTrackerHandlers)({ loadRun: () => run, assertLease: lease, ...(deps.handlerDeps || {}) });
  const built = await handlers.buildPreview({ run, snapshot: await readSnapshot() });
  const excluded = (built.summary?.excludedTrackers || []).find((entry) => entry.provider === provider);
  if (excluded?.reason === 'import_only') { setItems([], { already: null, planned: 0 }); return { sent: 0, held: 0, importOnly: true }; }
  if (excluded) throw new Error(`${LABEL[provider] || provider} watch history could not be read completely (${excluded.reason}); no items sent.`);
  await current();
  const sends = built.actions.map((action) => ({ action, row: rowOf(digest([provider, action.key]), mediaOf(action.payload.item)) }));
  const held = (built.unresolvedAll || []).map((entry, index) => rowOf(digest([provider, 'held', index, entry.reason, entry.title, entry.season, entry.episode, entry.ids || '']),
    { type: entry.season != null ? 'episode' : 'movie', title: entry.title || '', showTitle: entry.showTitle || '', season: entry.season ?? null, episode: entry.episode ?? null, ids: {} },
    { status: 'review', reason: entry.reason, detail: HELD_TEXT[entry.reason] || 'This item was held.',
      // Which of the tracker's ids disagree with Plekt's, so the page can show both side by side.
      ...(Array.isArray(entry.conflicts) && entry.conflicts.length ? { conflicts: entry.conflicts.slice(0, 6).map(({ namespace, plekt, tracker }) => ({ namespace, plekt, tracker })) } : {}) }));
  setItems([...sends.map(({ row }) => row), ...held], { already: built.summary?.trackers?.find(t => t.provider === provider)?.present ?? null, planned: sends.length });
  if (!sends.length) return { sent: 0, held: held.length };
  await backup();
  const ctx = { runId: 'onboarding' };
  const pace = createBackgroundPacer();
  const size = Math.max(1, Number(handlers.groupSize) || 100);
  let start = 0;
  try {
    for (; start < sends.length; start += size) {
      const batch = sends.slice(start, start + size);
      await current();
      updateItems(batch.map(({ row }) => ({ id: row.id, status: 'sending' })));
      const outcomes = new Map();
      const ready = [];
      for (const entry of batch) {
        // The check before sending reads Plekt's history per item; resting between bursts keeps the pages quick.
        await pace();
        try {
          const checked = await handlers.recheck(entry.action, ctx);
          if (!checked.skip) { ready.push(entry); continue; }
          outcomes.set(entry.row.id, checked.reason === 'already_on_tracker' ? { status: 'completed', detail: SKIP_TEXT.already_on_tracker }
            : { status: 'review', reason: checked.reason, detail: SKIP_TEXT[checked.reason] || `Skipped before sending (${checked.reason}).` });
        } catch (error) {
          outcomes.set(entry.row.id, { status: 'review', detail: `The check before sending failed: ${String(error?.message || error).slice(0, 200)}` });
        }
      }
      if (ready.length) {
        let written;
        try { written = await handlers.applyBatch(ready.map((entry) => entry.action), ctx); } catch (error) {
          written = ready.map(() => ({ error: String(error?.message || error).slice(0, 200) }));
        }
        const sent = [];
        ready.forEach((entry, index) => {
          if (written[index]?.error) outcomes.set(entry.row.id, { status: 'review', detail: `Not sent: ${written[index].error}` });
          else sent.push(entry);
        });
        if (sent.length) {
          let read;
          try { read = await handlers.readbackBatch(sent.map((entry) => entry.action), ctx); } catch { read = sent.map(() => ({ applied: null })); }
          sent.forEach((entry, index) => outcomes.set(entry.row.id, read[index]?.applied === true ? { status: 'completed', detail: '' }
            : { status: 'review', detail: read[index]?.applied === false ? 'The tracker did not show this play after the write.' : 'The tracker could not confirm this play after the write.' }));
        }
      }
      updateItems(batch.map(({ row }) => ({ id: row.id, ...(outcomes.get(row.id) || { status: 'review', detail: 'This item was not confirmed.' }) })));
    }
  } catch (error) {
    // Guard failed: remaining planned writes are retryable at the destination, not per-title review.
    updateItems(sends.slice(start).map(({ row }) => ({
      id: row.id,
      status: 'review',
      reason: 'interrupted_send',
      detail: 'Not sent yet. Recheck this destination to continue.',
    })));
    throw error;
  }
  return { sent: sends.length, held: held.length };
}
