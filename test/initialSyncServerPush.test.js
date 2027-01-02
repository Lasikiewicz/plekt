import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDataDir } from './helpers.js';
import { fakeAdapter, scopeOf } from './syncWizardHelpers.js';

makeTempDataDir('plekt-initial-server-push-');
process.env.PLEKT_DISABLE_METADATA_PREFETCH = '1';
const { db } = await import('../server/src/db.js');
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import('../server/src/utils/dataRepo.js');
const { runInitialServerPush, planInitialServerPush, serverConnectionsFor } = await import('../server/src/utils/initialSyncServerPush.js');
const { createPushOutHandlers, planPushOut } = await import('../server/src/utils/syncWizardPushOut.js');
const wizardStore = await import('../server/src/utils/syncWizardStore.js');

const config = { plex: { disabled: true }, emby: { baseUrl: 'https://emby.test', apiKey: 'fake', userId: 'u' }, jellyfin: { disabled: true } };
const CONNECTION = 'legacy:emby';
const AT = '2021-05-17T20:30:00.000Z';

// Fake media server and Plekt history. No network: every provider call goes through these fakes.
const world = { items: new Map(), calls: [], noop: new Set(), fetched: [] };
const put = (id, tmdb, played, extra = {}) => world.items.set(id, { id, tmdb, played, title: extra.title || `Movie ${tmdb}`, ids: extra.ids || { tmdb } });
const serverItems = () => [...world.items.values()].map((item) => ({ id: item.id, state: item.played ? 'watched' : 'unwatched', title: item.title, ids: item.ids }));
const adapter = () => {
  const wrap = (method) => (connection, options) => fakeAdapter({
    libraries: new Proxy({}, { get: (_, libraryId) => { world.fetched.push(String(libraryId)); return serverItems(); } }),
  })[method](connection, options);
  return { verifiesCompleteness: true, fetchPlayed: wrap('fetchPlayed'), fetchUnplayed: wrap('fetchUnplayed'),
    normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: { type: 'movie', title: item.title, ids: item.ids } }) };
};
const ops = {
  readPlayed: async (_provider, _connection, id) => (world.items.has(id) ? world.items.get(id).played : null),
  markPlayed: async (provider, _connection, { itemId, playedAt }) => {
    world.calls.push({ provider, itemId, playedAt });
    if (!world.noop.has(itemId)) world.items.get(itemId).played = true;
    return { status: 'fulfilled', itemId, dateApplied: true };
  },
};
const plektWatches = async (tmdb, extraIds = {}) => {
  const media = { type: 'movie', title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb), ...extraIds }, isValid: true };
  await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: AT }, 'plex'), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...media, source: 'plex' }, 'watched', AT, { skipInvalidate: true });
};
const plektUnwatches = (tmdb) => upsertPlaystateForMedia({ type: 'movie', title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb) }, source: 'manual' }, 'unwatched', new Date().toISOString(), { skipInvalidate: true });
const baseDeps = (extra = {}) => ({ clients: { listEmbyLibraries: async () => [{ id: 'lib' }] }, adapters: { emby: adapter() }, handlerDeps: { ops }, ...extra });
async function push({ cfg = config, deps = baseDeps(), backup = async () => {}, current } = {}) {
  const rows = new Map();
  const result = await runInitialServerPush({
    config: cfg, provider: 'emby', current: current || (async () => cfg), lease() {}, backup, deps,
    setItems: (items) => items.forEach((item) => rows.set(item.id, { ...item })),
    updateItems: (outcomes) => outcomes.forEach((outcome) => Object.assign(rows.get(outcome.id), outcome)),
  });
  return { rows: [...rows.values()], result };
}
const byTitle = (rows, title) => rows.find((row) => row.title === title);

beforeEach(() => {
  world.items.clear(); world.calls.length = 0; world.noop.clear(); world.fetched.length = 0;
  for (const table of ['watch_history', 'playstate', 'loop_keys', 'tracker_write_intents', 'manual_watch_reviews']) db.prepare(`DELETE FROM ${table}`).run();
});

for (const provider of ['emby', 'jellyfin']) {
  test(`Plex to ${provider} after reauthentication adds only the missing watch on the selected profile once`, async () => {
    await plektWatches('1'); await plektWatches('2');
    const profile = userId => ({ provider, connectionId: userId, userId, serverId: 'shared',
      baseUrl: 'https://media.test', apiKey: 'fixture', sync: { preset: 'bidirectional' } });
    const cfg = { connections: { A: profile('A'), B: profile('B') } };
    const original = structuredClone(cfg);
    const profiles = new Map(['A', 'B'].map(id => [id, new Map([
      ['one', { tmdb: '1', at: '2020-01-01', position: 42 }],
      ['two', { tmdb: '2', at: null, position: 0 }],
      ['three', { tmdb: '3', at: '2019-01-01', position: 0 }],
    ])]));
    const expected = structuredClone(profiles);
    expected.get('A').get('two').at = AT;
    const calls = [];
    let expired = true;
    const inventory = (method) => (connection, options) => {
      if (expired) throw new Error('401');
      const records = [...profiles.get(connection.connectionId)].map(([id, item]) => ({
        id, state: item.at ? 'watched' : 'unwatched', title: 'Movie ' + item.tmdb, ids: { tmdb: item.tmdb },
      }));
      return fakeAdapter({ libraries: { lib: records } })[method](connection, options);
    };
    const deps = {
      clients: { listEmbyLibraries: async () => [{ id: 'lib' }], listJellyfinLibraries: async () => [{ id: 'lib' }] },
      adapters: { [provider]: { ...adapter(), fetchPlayed: inventory('fetchPlayed'), fetchUnplayed: inventory('fetchUnplayed') } },
      handlerDeps: { ops: {
        readPlayed: async (_, conn, id) => Boolean(profiles.get(conn.userId).get(id).at),
        markPlayed: async (_, conn, { itemId, playedAt }) => {
          calls.push([conn.userId, itemId]);
          profiles.get(conn.userId).get(itemId).at = playedAt;
          return { status: 'fulfilled', itemId, dateApplied: true };
        },
      } },
    };
    const transfer = () => runInitialServerPush({ config: cfg, provider, connectionIds: ['A'], deps,
      current: async () => cfg, lease() {}, backup: async () => {}, setItems() {}, updateItems() {} });
    await assert.rejects(transfer(), /read failed/);
    assert.deepEqual(calls, []);
    expired = false;
    assert.equal((await transfer()).writes, 1);
    assert.equal((await transfer()).writes, 0);
    assert.deepEqual(calls, [['A', 'two']]);
    assert.deepEqual(profiles, expected);
    assert.deepEqual(cfg, original);
  });
}

test('a missing server item and an ambiguous identity are reported for review and never written', async () => {
  await plektWatches('1'); await plektWatches('5', { imdb: 'tt1' });
  put('x', '9', false);
  // Same TMDB id as Plekt's movie 5 but a different IMDb id: conflicting verified ids.
  put('q', '5', false, { title: 'Movie 5', ids: { tmdb: '5', imdb: 'tt2' } });
  const { rows } = await push();
  assert.deepEqual(world.calls, [], 'nothing is written');
  assert.equal(byTitle(rows, 'Movie 1').status, 'review');
  assert.match(byTitle(rows, 'Movie 1').detail, /not found on the server/);
  assert.ok(rows.some((row) => /ambiguous/.test(row.detail)), JSON.stringify(rows));
  assert.ok(rows.every((row) => row.status === 'review'));
});

test('provider limitation and unproven alternate episode order come back as review rows from the planner and are never written', async () => {
  await plektWatches('1'); put('a', '1', false);
  const planner = (options) => ({ ...planPushOut(options), writes: [], unresolved: [
    { reason: 'provider_limitation', detail: 'provider_cannot_mark_played', connectionId: CONNECTION, title: 'Show A', season: 1, episode: 2 },
    { reason: 'ambiguous_identity', detail: 'episode_order_unproven', connectionId: CONNECTION, title: 'Show B', season: 2, episode: 4 },
  ] });
  const { rows } = await push({ deps: baseDeps({ planner }) });
  assert.deepEqual(world.calls, []);
  assert.deepEqual(rows.map((row) => row.status), ['review', 'review']);
  assert.match(byTitle(rows, 'Show A').detail, /cannot mark the item played/);
  assert.match(byTitle(rows, 'Show B').detail, /episode_order_unproven/);
});

test('a watched Plekt item the server holds unwatched is written, read back and completed', async () => {
  await plektWatches('1'); put('a', '1', false);
  const { rows } = await push();
  assert.deepEqual(world.calls.map((call) => [call.itemId, call.playedAt]), [['a', AT]]);
  assert.deepEqual(rows.map((row) => [row.status, row.detail]), [['completed', '']]);
});

test('recheck skips an item the server already shows watched when the write comes up', async () => {
  await plektWatches('1'); put('a', '1', false);
  const { rows } = await push({ backup: async () => { world.items.get('a').played = true; } });
  assert.deepEqual(world.calls, []);
  assert.deepEqual(rows.map((row) => [row.status, row.detail]), [['completed', 'Already watched on the server.']]);
});

test('recheck skips an item whose Plekt copy changed after the plan', async () => {
  await plektWatches('1'); put('a', '1', false);
  const { rows } = await push({ backup: async () => { await plektUnwatches('1'); } });
  assert.deepEqual(world.calls, []);
  assert.equal(rows[0].status, 'review');
  assert.match(rows[0].detail, /Plekt (changed|no longer)/);
});

test('a write the server accepts but does not show afterwards is marked review', async () => {
  await plektWatches('1'); put('a', '1', false); world.noop.add('a');
  const { rows } = await push();
  assert.equal(world.calls.length, 1);
  assert.equal(rows[0].status, 'review');
  assert.match(rows[0].detail, /did not show this item as watched/);
});

test('a server with no library in scope is reported and not scanned', async () => {
  await plektWatches('1'); put('a', '1', false);
  const deps = baseDeps({ clients: { listEmbyLibraries: async () => [] } });
  const { rows, result } = await push({ deps });
  assert.deepEqual(world.fetched, [], 'no library was scanned');
  assert.deepEqual(world.calls, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'review');
  assert.match(rows[0].detail, /No libraries are in scope/);
  assert.equal(result.writes, 0);
});

test('monitored libraries are the scope when monitoring is enforced; the live listing is not used', async () => {
  await plektWatches('1'); put('a', '1', false);
  const monitored = { ...config, libraryMonitoring: { emby: { selectedIds: ['m1', 'm2'] } } };
  let listed = 0;
  const deps = baseDeps({ clients: { listEmbyLibraries: async () => { listed += 1; return [{ id: 'other' }]; } } });
  const plan = await planInitialServerPush({ config: monitored, provider: 'emby', deps });
  assert.equal(listed, 0);
  assert.deepEqual([...new Set(world.fetched)].sort(), ['m1', 'm2']);
  assert.deepEqual(plan.scope[0].libraryIds, ['m1', 'm2']);
  // An enforced server with nothing monitored has no scope at all.
  world.fetched.length = 0;
  const none = await planInitialServerPush({ config: { ...config, libraryMonitoring: { emby: { selectedIds: [] } } }, provider: 'emby', deps });
  assert.deepEqual([none.notScanned.length, world.fetched], [1, []]);
});

test('an incomplete library read fails the destination before any write', async () => {
  await plektWatches('1'); put('a', '1', false);
  const broken = { verifiesCompleteness: true, fetchPlayed: async () => { throw new Error('feed down'); }, fetchUnplayed: async () => [], normalize: async () => ({}) };
  await assert.rejects(push({ deps: baseDeps({ adapters: { emby: broken } }) }), /read failed/);
  assert.deepEqual(world.calls, []);
});

test('the guard is checked before every write: a failed guard holds the remaining items for review and stops', async () => {
  await plektWatches('1'); await plektWatches('2'); put('a', '1', false); put('b', '2', false);
  let calls = 0;
  const rows = new Map();
  await assert.rejects(runInitialServerPush({
    config, provider: 'emby', lease() {}, backup: async () => {}, deps: baseDeps(),
    current: async () => { calls += 1; if (calls > 3) throw new Error('History or sync state changed'); return config; },
    setItems: (items) => items.forEach((item) => rows.set(item.id, { ...item })),
    updateItems: (outcomes) => outcomes.forEach((outcome) => Object.assign(rows.get(outcome.id), outcome)),
  }), /History or sync state changed/);
  assert.equal(world.calls.length, 1, 'only the first write went out');
  const remaining = [...rows.values()].find((row) => row.status === 'review');
  assert.equal(remaining?.reason, 'interrupted_send');
  assert.match(remaining?.detail || '', /Not sent yet/);
  assert.deepEqual([...rows.values()].map((row) => row.status).sort(), ['completed', 'review']);
});

test('Plex historical writes respect each connection override even when the global setting differs', () => {
  const plex = { provider: 'plex', baseUrl: 'https://plex.test', token: 'fake', configured: true };
  const connections = {
    allowed: { ...plex, connectionId: 'allowed', historicalWatchedSync: true },
    blocked: { ...plex, connectionId: 'blocked', historicalWatchedSync: false },
  };
  for (const plexHistoricalWatchedSync of [true, false]) {
    const cfg = { connections, tuning: { plexHistoricalWatchedSync } };
    assert.deepEqual(serverConnectionsFor(cfg, 'plex').map(c => c.connectionId), ['allowed']);
  }
});

test('a cancelled transfer does not scan libraries or write anything', async () => {
  await assert.rejects(planInitialServerPush({ config, provider: 'emby', deps: baseDeps(), isCancelled: () => true }), /cancelled/);
  assert.deepEqual(world.fetched, []);
  assert.deepEqual(world.calls, []);
});

test('a local unwatch during destination read prevents the add-only transfer from sending stale history', async () => {
  await plektWatches('1'); put('a', '1', false);
  const deps = baseDeps({ handlerDeps: { ops: { ...ops, readPlayed: async () => {
    await plektUnwatches('1');
    return false;
  } } } });
  const { rows } = await push({ deps });
  assert.deepEqual(world.calls, []);
  assert.equal(rows[0].status, 'review');
  assert.equal(rows[0].reason, 'plekt_changed_since_preview');
});

test('a local unwatch during the final profile refresh also holds the transfer', async () => {
  await plektWatches('1'); put('a', '1', false);
  let read = false;
  const deps = baseDeps({ handlerDeps: { ops: { ...ops, readPlayed: async () => {
    read = true;
    return false;
  } } } });
  const { rows } = await push({ deps, current: async () => {
    if (read) await plektUnwatches('1');
    return config;
  } });
  assert.deepEqual(world.calls, []);
  assert.equal(rows[0].reason, 'plekt_changed_since_preview');
});

test('a profile change during remote read stops the transfer before any write', async () => {
  await plektWatches('1'); put('a', '1', false);
  let changed = false;
  const deps = baseDeps({ handlerDeps: { ops: { ...ops, readPlayed: async () => {
    changed = true;
    return false;
  } } } });
  await assert.rejects(push({ deps, current: async () => {
    if (changed) throw new Error('Destination changed');
    return config;
  } }), /Destination changed/);
  assert.deepEqual(world.calls, []);
});

test('createPushOutHandlers: the run comes from the wizard store by default and from loadRun when injected', async () => {
  const connectionConfig = { connections: { c1: { provider: 'emby', connectionId: 'c1' } } };
  await plektWatches('1'); put('a', '1', false);
  const payload = { connectionId: 'c1', provider: 'emby', itemId: 'a', libraryIds: ['lib'], media: { type: 'movie', title: 'Movie 1', ids: { tmdb: '1' }, isValid: true } };
  const action = { kind: 'push_watched', payload };
  const make = (extra = {}) => createPushOutHandlers({ ops, loadConfig: async () => connectionConfig, assertLease() {}, ...extra });
  // Default: no wizard run with this id, so the item is out of scope.
  assert.deepEqual(await make().recheck(action, { runId: 'missing-run' }), { skip: true, reason: 'out_of_scope' });
  // Default with a real wizard run in scope: the stored run is used.
  const run = wizardStore.createWizardRun({ scope: scopeOf([['c1', 'lib']]) });
  try {
    assert.deepEqual(await make().recheck(action, { runId: run.id }), { ok: true });
  } finally { wizardStore.cancelWizardRun(run.id); }
  // Injected: no wizard run is read at all.
  const seen = [];
  const injected = make({ loadRun: (id) => { seen.push(id); return { scope: { servers: [{ connectionId: 'c1', libraryIds: ['lib'] }] } }; } });
  assert.deepEqual(await injected.recheck(action, { runId: 'onboarding' }), { ok: true });
  assert.deepEqual(seen, ['onboarding']);
  const narrower = make({ loadRun: () => ({ scope: { servers: [{ connectionId: 'c1', libraryIds: ['other'] }] } }) });
  assert.deepEqual(await narrower.recheck(action, { runId: 'onboarding' }), { skip: true, reason: 'out_of_scope' });
});

test('episodes being rewatched on a server are left out of the plan, so they are never counted as missing', async () => {
  const { isRewatchTargetShielded } = await import('../server/src/utils/rewatchShield.js');
  let used = null;
  const planner = (input) => { used = input.rewatchProtected; return planPushOut(input); };
  await planInitialServerPush({ config, provider: 'emby', deps: baseDeps({ planner }) });
  assert.equal(used, isRewatchTargetShielded);
});

// Which date a server gets: the newest real play, never a placeholder or the day the history was imported.
const stored = (tmdb, watchedAt, extra = {}) => insertWatchRecord({ ...mediaToWatchRecord({ type: 'movie', title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb) }, isValid: true, watched_at: watchedAt }, 'plex'), ...extra }, { skipInvalidate: true });
const importedToday = (tmdb) => stored(tmdb, new Date().toISOString(), { source: 'emby_import', watch_provenance: { ingest_path: 'historical_import' } });

test('a server gets the newest real play, not a newer import-day or placeholder date', async () => {
  await stored('1', '2018-03-02T20:00:00.000Z'); await stored('1', AT); await importedToday('1');
  put('a', '1', false);
  await push();
  assert.deepEqual(world.calls.map((call) => call.playedAt), [AT]);
});

test('a title without a real date follows the setup choice for unknown dates', async () => {
  await importedToday('1'); await stored('2', '2005-01-01T00:00:00.000Z');
  put('a', '1', false); put('b', '2', false);
  const held = await push();
  assert.deepEqual(world.calls, [], 'the default asks for each title');
  assert.deepEqual(held.rows.map((row) => [row.title, row.status, row.reason]), [['Movie 1', 'review', 'implausible_watch_date'], ['Movie 2', 'review', 'implausible_watch_date']]);
  const releases = { 1: '2010-06-04' };
  const { rows } = await push({ deps: baseDeps({ unknownWatchDate: () => 'release_date', releaseDateOf: (group) => releases[group.ids.tmdb] || '' }) });
  assert.deepEqual(world.calls.map((call) => [call.itemId, call.playedAt]), [['a', '2010-06-04T00:00:00.000Z']]);
  assert.equal(byTitle(rows, 'Movie 2').reason, 'implausible_watch_date', 'no release date known: still held');
});

test('an undated episode borrows a neighbour date, and is held under its show name otherwise', async () => {
  const episode = (n, source) => ({ type: 'episode', title: `Show - S01E0${n}`, showTitle: 'Show', season: 1, episode: n, ids: { tvdb: '77' }, isValid: true, ...source });
  const save = (n, at, extra = {}) => insertWatchRecord({ ...mediaToWatchRecord({ ...episode(n), watched_at: at }, 'plex'), ...extra }, { skipInvalidate: true });
  await save(1, AT); await save(2, new Date().toISOString(), { source: 'emby_import', watch_provenance: { ingest_path: 'historical_import' } });
  const records = [1, 2].map((n) => ({ id: `e${n}`, state: n === 1 ? 'watched' : 'unwatched', title: 'Show', ids: { tvdb: '77' }, season: 1, episode: n }));
  world.items.set('e2', { id: 'e2', played: false });
  const fetched = [];
  const deps = (policy) => baseDeps({ unknownWatchDate: () => policy, fetchMissingSeasons: async (missing) => fetched.push(...missing.keys()),
    adapters: { emby: { ...adapter(), fetchPlayed: fakeAdapter({ libraries: { lib: records } }).fetchPlayed, fetchUnplayed: fakeAdapter({ libraries: { lib: records } }).fetchUnplayed,
      normalize: async (item) => ({ itemId: item.id, copies: [item.id], media: { type: 'episode', title: 'Show', ids: item.ids, season: item.season, episode: item.episode } }) } } });
  const held = await push({ deps: deps('hold') });
  assert.deepEqual(held.rows.map((row) => [row.title, row.season, row.episode, row.reason]), [['Show', 1, 2, 'implausible_watch_date']]);
  assert.deepEqual(fetched, ['77|1'], 'only the season about to be written is fetched');
  await push({ deps: deps('neighbour_episode') });
  assert.deepEqual(world.calls.map((call) => [call.itemId, call.playedAt]), [['e2', AT]]);
});

test('Plex is never held for a date, and the Full Sync wizard keeps sending the stored date', async () => {
  const at = '2005-01-01T00:00:00.000Z';
  await stored('1', at);
  const { readReconciliationSnapshot } = await import('../server/src/utils/reconciliationSnapshot.js');
  const snapshot = readReconciliationSnapshot(db, {});
  const inventory = (provider) => ({ connectionId: provider, provider, libraryIds: ['lib'], records: [{ source: 'provider', kind: 'playstate', provider, connectionId: provider, itemId: 'a', copies: ['a'], libraryIds: ['lib'], state: 'unwatched', media: { type: 'movie', title: 'Movie 1', ids: { tmdb: '1' } } }] });
  assert.equal(planPushOut({ snapshot, inventories: [inventory('plex')], unknownDate: 'hold' }).writes.length, 1);
  assert.equal(planPushOut({ snapshot, inventories: [inventory('emby')], unknownDate: 'hold' }).writes.length, 0);
  assert.equal(planPushOut({ snapshot, inventories: [inventory('emby')] }).writes[0].payload.watchedAt, at);
});

test('a restored lost watch is not planned or sent, while its neighbour is', async () => {
  await plektWatches('1'); await plektWatches('2');
  db.prepare("UPDATE watch_history SET sync_dispatch_telemetry = 'Dispatch status: settled\nDetails: Restored in Plekt only' WHERE tmdb_id = '1'").run();
  put('a', '1', false); put('b', '2', false);
  const { rows } = await push();
  assert.deepEqual(world.calls.map((call) => call.itemId), ['b']);
  assert.equal(byTitle(rows, 'Movie 1'), undefined);
});
