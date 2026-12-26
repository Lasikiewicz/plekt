import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeTempDataDir, setTestEnv } from './helpers.js';
import './domStubs.js';

makeTempDataDir('plekt-date-not-kept-');
setTestEnv({ PLEKT_DISABLE_METADATA_PREFETCH: '1' });
const { db } = await import('../server/src/db.js');
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import('../server/src/utils/dataRepo.js');
const { defaultProviderOps } = await import('../server/src/utils/syncWizardProviderOps.js');
const { runInitialServerPush } = await import('../server/src/utils/initialSyncServerPush.js');
const { initialSyncSummary } = await import('../server/src/utils/initialSyncStore.js');
const { destinationDetail } = await import('../public/modules/initial-sync.js');

// A media server that may refuse a dated "mark played", as Emby and Jellyfin versions do.
const AT = '2021-05-17T20:30:00.000Z';
let refuseDates = false;
let played = false;
const requests = [];
test.beforeEach(() => {
  refuseDates = false;
  played = false;
  requests.length = 0;
});
const server = http.createServer((req, res) => {
  const dated = /[?&]dateplayed=/i.test(req.url);
  if (req.method === 'POST' && /\/PlayedItems\//.test(req.url)) {
    requests.push(dated);
    if (dated && refuseDates) { res.statusCode = 400; res.end(); return; }
    played = true;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ Id: 'a', UserData: { Played: played } }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

for (const provider of ['emby', 'jellyfin']) {
  const connection = { baseUrl, apiKey: 'fake', userId: 'u' };

  test(`${provider}: a date is reported as kept only when the server accepted it`, async () => {
    const mark = () => defaultProviderOps.markPlayed(provider, connection, { itemId: 'a', media: {}, playedAt: AT });
    refuseDates = false; requests.length = 0;
    assert.equal((await mark()).dateApplied, true);
    refuseDates = true; requests.length = 0;
    const refused = await mark();
    assert.deepEqual(requests, [true, false], 'sent again without the date');
    assert.equal(refused.status, 'fulfilled');
    assert.equal(refused.dateApplied, false);
    assert.equal(refused.datePlayed, undefined);
  });

  test(`${provider}: the first sync counts the title as added and says its date was not kept`, async () => {
    for (const table of ['watch_history', 'playstate', 'loop_keys']) db.prepare(`DELETE FROM ${table}`).run();
    const media = { type: 'movie', title: 'Movie 1', ids: { tmdb: '1' }, isValid: true };
    await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: AT }, 'plex'), { skipInvalidate: true });
    await upsertPlaystateForMedia({ ...media, source: 'plex' }, 'watched', AT, { skipInvalidate: true });
    refuseDates = true; played = false;
    const config = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true }, [provider]: connection };
    const adapter = { verifiesCompleteness: true, fetchPlayed: async () => [], fetchUnplayed: async () => [{ id: 'a' }],
      normalize: async () => ({ itemId: 'a', copies: ['a'], media }) };
    const rows = new Map();
    let counts;
    await runInitialServerPush({ config, provider, current: async () => config, lease() {}, backup: async () => {},
      setItems: (items, planned) => { counts = planned; items.forEach((item) => rows.set(item.id, { ...item })); },
      updateItems: (outcomes) => outcomes.forEach((outcome) => Object.assign(rows.get(outcome.id), outcome)),
      deps: { clients: { listEmbyLibraries: async () => [{ id: 'lib' }], listJellyfinLibraries: async () => [{ id: 'lib' }] }, adapters: { [provider]: adapter } } });
    const [row] = rows.values();
    assert.equal(row?.status, 'completed', JSON.stringify([...rows.values()]));
    const [destination] = initialSyncSummary({ id: 'job', status: 'completed', destinations: [{ key: provider, kind: 'server', provider, label: provider, status: 'completed', counts, items: [...rows.values()] }] }).destinations;
    assert.equal(destination.confirmed, 1, 'it was added, not already there');
    assert.equal(destination.already, 0);
    assert.equal(destination.datesNotKept, 1);
    assert.match(destinationDetail(destination, 'completed'), /^1 added · 0 already there\. The server set its own watch date on 1\.$/);
  });
}
