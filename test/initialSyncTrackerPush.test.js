import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDataDir } from './helpers.js';
import { scopeOf } from './syncWizardHelpers.js';

makeTempDataDir('plekt-initial-tracker-push-');
process.env.PLEKT_DISABLE_METADATA_PREFETCH = '1';
const { db } = await import('../server/src/db.js');
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import('../server/src/utils/dataRepo.js');
const { createTrackerHandlers } = await import('../server/src/utils/syncWizardTrackers.js');
const { defaultTrackerOps } = await import('../server/src/utils/syncWizardTrackerOps.js');
const { runInitialTrackerPush } = await import('../server/src/utils/initialSyncTrackerPush.js');
const { readReconciliationSnapshot } = await import('../server/src/utils/reconciliationSnapshot.js');
const wizardStore = await import('../server/src/utils/syncWizardStore.js');

const AT = '2021-05-17T20:30:00.000Z';
const conn = { id: 'c', remoteUserId: 'a', status: 'connected', baselineComplete: true };
const state = { entries: [], writes: [], open: [] };
const ops = {
  connection: () => conn,
  readWatched: async () => ({ complete: true, entries: [...state.entries], uncertain: [] }),
  readWindow: async () => null, translator: async () => (media) => media,
  write: async (_provider, items) => { state.writes.push(...items); for (const item of items) state.entries.push({ type: item.type, ids: item.ids }); return items.map((item) => ({ key: item.key, status: 'success' })); },
  openIntents: () => state.open, ownedIntents: () => [], settleOwnedIntent() {},
};
const noSeasons = async () => ({ fetched: 0, failed: [] });
const plektWatches = async (tmdb, extra = {}) => {
  const media = { type: 'movie', title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb) }, isValid: true };
  await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: AT, ...extra }, 'plex'), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...media, source: 'plex' }, 'watched', AT, { skipInvalidate: true });
};
const reset = () => { Object.assign(state, { entries: [], writes: [], open: [] }); for (const table of ['watch_history', 'playstate', 'tracker_write_intents']) db.prepare(`DELETE FROM ${table}`).run(); };
async function push(extraOps = {}) {
  const rows = new Map();
  await runInitialTrackerPush({
    provider: 'simkl', current: async () => {}, lease() {}, backup: async () => {},
    setItems: (items) => items.forEach((item) => rows.set(item.id, { ...item })),
    updateItems: (outcomes) => outcomes.forEach((outcome) => Object.assign(rows.get(outcome.id), outcome)),
    deps: { handlerDeps: { ops: { ...ops, ...extraOps }, fetchMissingSeasons: noSeasons } },
  });
  return [...rows.values()];
}

test('a stale connection cannot create write intents in the real tracker dispatcher', async () => {
  reset();
  for (const provider of ['trakt', 'simkl']) {
    await assert.rejects(defaultTrackerOps.write(provider, [{}], 'stale-connection'), { code: 'TRACKER_CONNECTION_STALE' });
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM tracker_write_intents').get().count, 0);
});

test('a tracker replacement during the final history read holds the batch before dispatch', async () => {
  reset();
  await plektWatches('1');
  for (const change of [{ remoteUserId: 'b' }, { id: 'replacement' }, { status: 'disconnected' }]) {
    let connection = conn;
    let reads = 0;
    const rows = await push({
      connection: () => connection,
      readWatched: async () => {
        if (++reads === 2) connection = { ...conn, ...change };
        return { complete: true, entries: [], uncertain: [] };
      },
    });
    assert.equal(reads, 2);
    assert.equal(state.writes.length, 0);
    assert.equal(rows[0].status, 'review');
    assert.match(rows[0].detail, /connection changed/i);
  }
});

test('an item Plekt holds without a usable watched date or verified id is held and never sent', async () => {
  reset();
  await plektWatches('1');
  // Placeholder date (1 January, midnight): never sent to a tracker.
  const placeholder = { type: 'movie', title: 'Placeholder', ids: { tmdb: '2' }, isValid: true };
  await insertWatchRecord(mediaToWatchRecord({ ...placeholder, watched_at: '2020-01-01T00:00:00.000Z' }, 'plex'), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...placeholder, source: 'plex' }, 'watched', '2020-01-01T00:00:00.000Z', { skipInvalidate: true });
  const rows = await push();
  assert.deepEqual(state.writes.map((item) => item.ids.tmdb), ['1']);
  assert.deepEqual(rows.map((row) => [row.title, row.status]).sort(), [['Movie 1', 'completed'], ['Placeholder', 'review']]);
});

test('the date sent is Plekt\'s and nothing already on the tracker is rewritten, removed or re-dated', async () => {
  reset();
  await plektWatches('1'); await plektWatches('2');
  state.entries.push({ type: 'movie', ids: { tmdb: '2' } }, { type: 'movie', ids: { tmdb: '77' } });
  await push();
  assert.deepEqual(state.writes.map((item) => [item.ids.tmdb, item.watchedAt]), [['1', AT]]);
  assert.equal(state.entries.length, 3, 'the tracker-only play and the existing play are untouched; one play was added');
  assert.equal(typeof ops.remove, 'undefined', 'the op set has no removal or unwatch operation');
});

test('an open normal-sync write on the tracker holds the item; it is reported, not sent', async () => {
  reset();
  await plektWatches('1');
  state.open = [{ type: 'movie', ids: { tmdb: '1' } }];
  const rows = await push();
  assert.deepEqual(state.writes, []);
  assert.deepEqual(rows.map((row) => row.status), ['review']);
  assert.match(rows[0].detail, /already open/);
});

test('createTrackerHandlers: the run comes from the wizard store by default and from loadRun when injected', async () => {
  reset();
  await plektWatches('1');
  const snapshot = readReconciliationSnapshot(db, { tenantId: 't' });
  const run = { scope: { trackers: { simkl: true } } };
  const built = await createTrackerHandlers({ ops, fetchMissingSeasons: noSeasons }).buildPreview({ run, snapshot });
  assert.equal(built.actions.length, 1);
  const action = built.actions[0];
  // Default: no stored wizard run with this id, so the tracker is out of scope.
  assert.deepEqual(await createTrackerHandlers({ ops }).recheck(action, { runId: 'missing-run' }), { skip: true, reason: 'out_of_scope' });
  const stored = wizardStore.createWizardRun({ scope: scopeOf([['c1', 'lib']]) });
  try {
    assert.deepEqual(await createTrackerHandlers({ ops }).recheck(action, { runId: stored.id }), { skip: true, reason: 'out_of_scope' }, 'a stored run without this tracker in scope');
  } finally { wizardStore.cancelWizardRun(stored.id); }
  // Injected run with the tracker in scope: the shared checks run and the item is sendable.
  assert.deepEqual(await createTrackerHandlers({ ops, loadRun: () => run }).recheck(action, { runId: 'onboarding' }), { ok: true });
  assert.deepEqual(await createTrackerHandlers({ ops, loadRun: () => ({ scope: { trackers: { simkl: false } } }) }).recheck(action, { runId: 'onboarding' }), { skip: true, reason: 'out_of_scope' });
  assert.equal(built.unresolvedAll.length, 0);
});
