import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDataDir } from './helpers.js';

// Database-backed imports must follow private DATA_DIR setup.
makeTempDataDir('plekt-simkl-backlog-');
const { db } = await import('../server/src/db.js');
const repo = await import('../server/src/utils/trackerConnectionRepo.js');
const data = await import('../server/src/utils/dataRepo.js');
const { listDueTrackerWriteIntents, cancelTrackerWriteIntent, maintainTrackerWriteIntents } = await import('../server/src/utils/trackerWriteIntents.js');
const { appendSyncHistory } = await import('../server/src/utils/configStore.js');
const { syncPendingTrackerWriteIntents } = await import('../server/src/utils/trackerIntentWorker.js');
const { simklTransport } = await import('../server/src/utils/trackers/simklTransport.js');
const { recheckHeldSimklWrites } = await import('../server/src/utils/trackers/simklHeldWrites.js');

const watchedAt = '2026-10-22T12:34:56.000Z';
function reset() {
  for (const table of ['tracker_write_intents', 'tracker_observations', 'tracker_connections', 'watch_history', 'playstate', 'sync_history']) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM settings WHERE id LIKE 'simkl-batch-budget:%'").run();
  repo.saveTrackerConnection({ provider: 'simkl', clientId: 'offline-client', remoteUserId: 'offline-account',
    accessToken: 'fake-access', refreshToken: 'fake-refresh', accessTokenExpiresAt: Date.now() + 3_600_000 });
  simklTransport.resetForTests();
}
function addWatch(i, source = 'manual') {
  const media = { type: 'movie', title: `Offline Backlog ${i}`, ids: { tmdb: i + 10000 }, tmdb_id: i + 10000,
    watched_at: watchedAt, source, sync_action: 'watched', sync_dispatch_telemetry: 'Target plex status: success\nTarget emby status: success\nTarget jellyfin status: success\nTarget simkl status: pending\nDispatch status: pending' };
  const inserted = data.insertWatchRecordSync(media);
  const intent = db.prepare('SELECT * FROM tracker_write_intents WHERE watch_record_id=? AND provider=?').get(inserted.id, 'simkl');
  assert.ok(intent, 'watch insert should capture the connected Simkl destination');
  // Worker tests cover intents that are already due after the coalesce window.
  db.prepare('UPDATE tracker_write_intents SET due_at=? WHERE id=?').run(Date.now(), intent.id);
  return { id: inserted.id, intent: db.prepare('SELECT * FROM tracker_write_intents WHERE id=?').get(intent.id) };
}
async function withFetch(work, { failPost = false, onPreflight, recheckDates = {} } = {}) {
  const previous = globalThis.fetch;
  const calls = [];
  let posted = false;
  simklTransport.resetForTests();
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'api.simkl.com', 'offline test must not call another service');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: parsed.pathname, body, url: parsed });
    if (parsed.pathname === '/sync/history' && method === 'POST') {
      if (failPost) throw new Error('simulated lost response');
      posted = true;
      return Response.json({ added: { movies: body.movies.length, episodes: 0 }, not_found: {} }, { headers: { 'x-ratelimit-remaining': '400' } });
    }
    if (parsed.pathname === '/sync/activities') {if(!posted)onPreflight?.();return Response.json({ all: posted ? '2026-10-22T13:00:00.000Z' : '2026-10-22T12:00:00.000Z' }, { headers: { 'x-ratelimit-remaining': '400' } });}
    assert.equal(parsed.pathname, '/sync/watched');
    const sent = calls.findLast(call => call.path === '/sync/history')?.body.movies || [];
    return Response.json(body.map(({ ids }) => ({ ids, result: true, list: 'completed',
      last_watched_at: sent.find(item => item.ids.tmdb === ids.tmdb)?.watched_at ?? recheckDates[ids.tmdb] })), { headers: { 'x-ratelimit-remaining': '400' } });
  };
  try { await work(calls); } finally { globalThis.fetch = previous; simklTransport.resetForTests(); }
}

test('100 linked due Simkl intents gather through the worker into one POST and retain per-row telemetry', async () => {
  reset();
  const fixtures = Array.from({ length: 100 }, (_, i) => addWatch(i));
  assert.equal(listDueTrackerWriteIntents(Date.now(), 100, 'simkl').length, 0);
  assert.equal(listDueTrackerWriteIntents(Date.now(), 100, 'simkl', { includeLinked: true }).length, 100);
  await withFetch(async calls => {
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/sync/history').length, 1);
    assert.equal(calls.length, 4);
    assert.equal(calls.find(call => call.path === '/sync/history').body.movies.length, 100);
  });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tracker_write_intents WHERE status='settled'").get().n, 100, JSON.stringify(db.prepare('SELECT status,last_error,attempts FROM tracker_write_intents LIMIT 1').get()));
  for (const { id } of fixtures) {
    const row = db.prepare('SELECT sync_dispatch_telemetry FROM watch_history WHERE id=?').get(id);
    assert.match(row.sync_dispatch_telemetry, /Target simkl status: success/);
    for (const provider of ['plex', 'emby', 'jellyfin']) assert.match(row.sync_dispatch_telemetry, new RegExp(`Target ${provider} status: success`));
    assert.match(row.sync_dispatch_telemetry, /Dispatch status: success/);
  }
});

test('a queued Plex watch with no verified monitored library never reaches Simkl', async () => {
  reset();
  const fixture = addWatch(103, 'plex');
  await withFetch(async (calls) => {
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(calls, []);
  });
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).status, 'pending');
});

test('changed watch date and unwatched playstate cancel linked backlog without sending', async () => {
  for (const change of ['date', 'playstate']) {
    reset(); const fixture = addWatch(1);
    if (change === 'date') db.prepare('UPDATE watch_history SET watched_at=? WHERE id=?').run('2026-10-23T12:00:00.000Z', fixture.id);
    else data.upsertPlaystateForMediaSync({ type: 'movie', title: `Offline Backlog 1`, ids: { tmdb: 10001 }, tmdb_id: 10001 }, 'unwatched', watchedAt);
    await withFetch(async calls => { await syncPendingTrackerWriteIntents(message => console.log(message)); assert.equal(calls.length, 0); });
    assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).status, 'cancelled');
  }
});

test('an alternate-order policy skip closes the intent and a later pass writes nothing', async () => {
  const { getDataVersion } = await import('../server/src/db.js');
  reset(); const fixture = addWatch(3);
  const media = JSON.parse(fixture.intent.media_json);
  db.prepare('UPDATE tracker_write_intents SET media_json=? WHERE id=?')
    .run(JSON.stringify({ ...media, watch_provenance: { ...(media.watch_provenance || {}), episode_order: 'dvd' } }), fixture.intent.id);
  await withFetch(async calls => { await syncPendingTrackerWriteIntents(() => {}); assert.equal(calls.length, 0); });
  const intent = db.prepare('SELECT status,last_error FROM tracker_write_intents WHERE id=?').get(fixture.intent.id);
  assert.equal(intent.status, 'cancelled');
  assert.match(intent.last_error, /alternate episode orders/);
  assert.match(db.prepare('SELECT sync_dispatch_telemetry t FROM watch_history WHERE id=?').get(fixture.id).t, /Target simkl status: skipped/);
  // The closed intent is not due again, so a second pass changes no row and
  // leaves the data version (and every history cache) alone.
  const version = getDataVersion();
  await withFetch(async calls => { await syncPendingTrackerWriteIntents(() => {}); assert.equal(calls.length, 0); });
  assert.equal(getDataVersion(), version);
});

test('uncertain Simkl sends move to review and are never blindly resent', async () => {
  reset(); const fixture = addWatch(2);
  db.prepare("UPDATE tracker_write_intents SET status='uncertain',attempts=1 WHERE id=?").run(fixture.intent.id);
  await withFetch(async calls => { await syncPendingTrackerWriteIntents(message => console.log(message)); assert.equal(calls.length, 0); });
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).status, 'review');
});

test('the worker rechecks held Simkl writes in one read and settles only matching dates', async () => {
  reset();
  const [matching, different, unsent] = [2, 3, 4].map((index) => addWatch(index));
  const hold = db.prepare("UPDATE tracker_write_intents SET status='review',attempts=1,last_error=? WHERE id=?");
  hold.run("Interrupted send", matching.intent.id);
  hold.run("Interrupted send", different.intent.id);
  hold.run("Not sent: invalid identity", unsent.intent.id);
  const status = (fixture) => db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(fixture.intent.id).status;

  await withFetch(async (calls) => {
    assert.equal(await syncPendingTrackerWriteIntents(() => {}), 1);
    assert.deepEqual(calls.map((call) => call.path), ["/sync/watched"]);
    assert.deepEqual(calls[0].body.map(({ ids }) => ids.tmdb).sort(), ["10002", "10003"]);
    assert.equal(status(matching), "settled");
    assert.equal(status(different), "review");
    assert.equal(status(unsent), "review");
    assert.match(db.prepare("SELECT sync_dispatch_telemetry FROM watch_history WHERE id=?").get(matching.id).sync_dispatch_telemetry, /Watch date confirmed on Simkl/);
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(calls.length, 1, "inconclusive writes wait before the next read");
  }, { recheckDates: { 10002: watchedAt, 10003: "2026-10-22T12:35:56.000Z" } });
  await withFetch(async (calls) => {
    const result = await recheckHeldSimklWrites(() => {}, { ids: [different.intent.id] });
    assert.equal(result.completed, 1);
    assert.deepEqual(calls.map((call) => call.path), ["/sync/watched"]);
    assert.equal(status(different), "settled");
  }, { recheckDates: { 10003: watchedAt } });
});

test('disabled Simkl connection makes zero requests for linked backlog', async () => {
  reset(); const fixture = addWatch(3);
  db.prepare("UPDATE tracker_connections SET status='disabled' WHERE provider='simkl'").run();
  await withFetch(async calls => { await syncPendingTrackerWriteIntents(message => console.log(message)); assert.equal(calls.length, 0); });
  assert.equal(db.prepare('SELECT attempts FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).attempts, 0);
});

test('a local date edit does not cancel away an uncertain remote outcome',async()=>{
  reset();const fixture=addWatch(5);
  db.prepare("UPDATE tracker_write_intents SET status='uncertain',attempts=1 WHERE id=?").run(fixture.intent.id);
  db.prepare('UPDATE watch_history SET watched_at=? WHERE id=?').run('2026-10-23T12:00:00.000Z',fixture.id);
  await withFetch(async calls=>{await syncPendingTrackerWriteIntents(()=>{});assert.equal(calls.length,0);});
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).status,'review');
});

test('a watch changed during preflight stops the whole claim before any POST',async()=>{
  reset();const fixture=addWatch(4);
  await withFetch(async calls=>{
    await syncPendingTrackerWriteIntents(()=>{});
    assert.equal(calls.length,1);assert.ok(calls.every(c=>c.method==='GET'));
    assert.equal(db.prepare('SELECT attempts FROM tracker_write_intents WHERE id=?').get(fixture.intent.id).attempts,0);
  },{onPreflight:()=>db.prepare('UPDATE watch_history SET watched_at=? WHERE id=?').run('2026-10-23T12:00:00.000Z',fixture.id)});
});

test('a backlog of 101 keeps the 100-per-run bound and finishes in two confirmed chunks',async()=>{
  reset();Array.from({length:101},(_,i)=>addWatch(i));
  await withFetch(async calls=>{
    await syncPendingTrackerWriteIntents(()=>{});
    assert.equal(calls.length,4);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tracker_write_intents WHERE status='pending'").get().n,1);
    await syncPendingTrackerWriteIntents(()=>{});
    assert.equal(calls.length,8);
    assert.deepEqual(calls.filter(c=>c.path==='/sync/history').map(c=>c.body.movies.length),[100,1]);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tracker_write_intents WHERE status='settled'").get().n,101);
  });
});

test('queued Simkl outcomes update sync_history target_states on settle, review hold, recheck, and cancel', async () => {
  reset();
  const settledFixture = addWatch(201);
  const heldFixture = addWatch(202);
  const cancelFixture = addWatch(203);
  const seedActivity = async (index) => appendSyncHistory({
    mediaType: 'movie',
    title: `Offline Backlog ${index}`,
    source: 'plex',
    status: 'success',
    details: 'Successfully synced to Emby, Jellyfin & Trakt',
    action: 'watched',
    targetStates: [
      { target: 'emby', status: 'success', detail: '200 OK' },
      { target: 'jellyfin', status: 'success', detail: '200 OK' },
      { target: 'simkl', status: 'pending', detail: 'Queued for the next Simkl batch send' },
      { target: 'trakt', status: 'success', detail: 'Marked watched on Trakt' },
    ],
  });
  await seedActivity(201);
  await seedActivity(202);
  await seedActivity(203);

  const activityFor = (index) => {
    const row = db.prepare('SELECT status, details, target_states FROM sync_history WHERE title = ? ORDER BY id DESC LIMIT 1').get(`Offline Backlog ${index}`);
    return { ...row, targetStates: JSON.parse(row.target_states) };
  };

  // 201 confirms immediately; 202 and 203 are unconfirmed on readback and held for review.
  const previous = globalThis.fetch;
  simklTransport.resetForTests();
  let posted = false;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (parsed.pathname === '/sync/history' && init.method === 'POST') {
      posted = true;
      return Response.json({ added: { movies: 1, episodes: 0 }, not_found: {} }, { headers: { 'x-ratelimit-remaining': '400' } });
    }
    if (parsed.pathname === '/sync/activities') {
      return Response.json({ all: posted ? '2026-10-22T13:00:00.000Z' : '2026-10-22T12:00:00.000Z' }, { headers: { 'x-ratelimit-remaining': '400' } });
    }
    return Response.json(body.map(({ ids }) => ({
      ids,
      result: ids.tmdb === '10201',
      list: ids.tmdb === '10201' ? 'completed' : null,
      last_watched_at: ids.tmdb === '10201' ? watchedAt : null,
    })), { headers: { 'x-ratelimit-remaining': '400' } });
  };
  try {
    await syncPendingTrackerWriteIntents(() => {});
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }

  const settledRow = activityFor(201);
  assert.equal(settledRow.status, 'success');
  assert.equal(settledRow.targetStates.find((t) => t.target === 'simkl')?.status, 'success');
  assert.match(settledRow.details, /Simkl/);

  const heldRow = activityFor(202);
  assert.equal(heldRow.status, 'partial');
  assert.equal(heldRow.targetStates.find((t) => t.target === 'simkl')?.status, 'error');
  assert.match(heldRow.details, /failed Simkl/);

  // Recheck confirms 202 and flips its Sync Activity row from error -> success.
  await withFetch(async () => {
    const result = await recheckHeldSimklWrites(() => {}, { ids: [heldFixture.intent.id] });
    assert.equal(result.completed, 1);
  }, { recheckDates: { 10202: watchedAt } });
  const recheckedRow = activityFor(202);
  assert.equal(recheckedRow.status, 'success');
  assert.equal(recheckedRow.targetStates.find((t) => t.target === 'simkl')?.status, 'success');

  // Cancelling held write 203 clears the Simkl error pill to skipped.
  assert.equal(cancelTrackerWriteIntent(cancelFixture.intent.id), true);
  const cancelledRow = activityFor(203);
  assert.equal(cancelledRow.status, 'partial');
  assert.equal(cancelledRow.targetStates.find((t) => t.target === 'simkl')?.status, 'skipped');
  assert.match(cancelledRow.details, /Simkl cancelled/);

  // A superseded queued write cancelled by simklBacklogIntentCurrent also clears
  // its Sync Activity pending pill so no row stays stuck on "Simkl: pending".
  const supersededFixture = addWatch(204);
  await seedActivity(204);
  db.prepare('UPDATE watch_history SET watched_at = ? WHERE id = ?').run('2026-10-25T12:00:00.000Z', supersededFixture.id);
  await withFetch(async (calls) => {
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(calls.length, 0);
  });
  const supersededRow = activityFor(204);
  assert.equal(supersededRow.targetStates.find((t) => t.target === 'simkl')?.status, 'skipped');
  assert.match(supersededRow.targetStates.find((t) => t.target === 'simkl')?.detail || '', /Local watch changed/);
});

test('Simkl held write recheck confirms split watch-through episodes via /sync/all-items delta fallback', async () => {
  reset();
  const matching = data.insertWatchRecordSync({
    type: 'episode', title: 'The Curse of Oak Island - S14E02', show_title: 'The Curse of Oak Island',
    season: 14, episode: 2, ids: { tmdb: '60603', tvdb: '276515', imdb: 'tt3455408' },
    tmdb_id: '60603', tvdb_id: '276515', imdb_id: 'tt3455408',
    watched_at: '2026-11-17T12:00:00.000Z', source: 'manual', sync_action: 'watched',
    sync_dispatch_telemetry: 'Target simkl status: pending\nDispatch status: pending',
  });
  const different = data.insertWatchRecordSync({
    type: 'episode', title: 'The Curse of Oak Island - S14E03', show_title: 'The Curse of Oak Island',
    season: 14, episode: 3, ids: { tmdb: '60603', tvdb: '276515', imdb: 'tt3455408' },
    tmdb_id: '60603', tvdb_id: '276515', imdb_id: 'tt3455408',
    watched_at: '2026-11-24T12:00:00.000Z', source: 'manual', sync_action: 'watched',
    sync_dispatch_telemetry: 'Target simkl status: pending\nDispatch status: pending',
  });
  const intents = [matching.id, different.id].map((id) => {
    const row = db.prepare("SELECT * FROM tracker_write_intents WHERE watch_record_id=? AND provider='simkl'").get(id);
    db.prepare("UPDATE tracker_write_intents SET status='review',attempts=1,due_at=?,last_error='Simkl batch item was not confirmed by readback' WHERE id=?")
      .run(Date.now() - 1000, row.id);
    return row;
  });

  const previous = globalThis.fetch;
  const calls = [];
  simklTransport.resetForTests();
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, query: Object.fromEntries(parsed.searchParams) });
    if (parsed.pathname === '/sync/watched') {
      // Primary /sync/watched record shows S14 as unwatched.
      return Response.json([{
        ids: { tmdb: '60603', tvdb: '276515', imdb: 'tt3455408' },
        result: true, list: 'watching',
        seasons: [{ number: 14, episodes: [
          { number: 2, watched: false, aired: true, last_watched_at: null },
          { number: 3, watched: false, aired: true, last_watched_at: null },
        ] }],
      }], { headers: { 'x-ratelimit-remaining': '400' } });
    }
    if (parsed.pathname === '/sync/all-items') {
      // Secondary record returned by date_from delta holds exact-second S14E02, different second for S14E03.
      return Response.json({
        shows: [{
          status: 'watching',
          show: { title: 'The Curse of Oak Island', ids: { simkl: 46016, tmdb: '60603', tvdb: '276515', imdb: 'tt3455408' } },
          seasons: [{ number: 14, episodes: [
            { number: 2, watched_at: '2026-11-17T12:00:00Z' },
            { number: 3, watched_at: '2026-11-24T12:00:05Z' },
          ] }],
        }],
      }, { headers: { 'x-ratelimit-remaining': '399' } });
    }
    throw new Error(`Unexpected Simkl path: ${parsed.pathname}`);
  };
  try {
    const result = await recheckHeldSimklWrites(() => {});
    assert.equal(result.completed, 1);
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }

  assert.deepEqual(calls.map((c) => c.path), ['/sync/watched', '/sync/all-items']);
  assert.ok(calls[1].query.date_from);
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(intents[0].id).status, 'settled');
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(intents[1].id).status, 'review');
});

test('held Simkl writes with a different remote watch date settle after 24h while fresh ones stay held', async () => {
  reset();
  const stale = addWatch(10);
  const fresh = addWatch(11);
  const oldCreated = Date.now() - 25 * 3600_000;
  const freshCreated = Date.now() - 2 * 3600_000;
  const due = Date.now() - 1000;
  db.prepare("UPDATE tracker_write_intents SET status='review',attempts=1,created_at=?,due_at=?,last_error=? WHERE id=?")
    .run(oldCreated, due, 'Simkl batch item was not confirmed by readback', stale.intent.id);
  db.prepare("UPDATE tracker_write_intents SET status='review',attempts=1,created_at=?,due_at=?,last_error=? WHERE id=?")
    .run(freshCreated, due, 'Simkl batch item was not confirmed by readback', fresh.intent.id);

  await withFetch(async (calls) => {
    const result = await recheckHeldSimklWrites(() => {});
    assert.equal(result.completed, 1);
    assert.equal(result.telemetryWritten, true);
    assert.deepEqual(calls.map((c) => c.path), ['/sync/watched']);
  }, {
    recheckDates: {
      10010: '2026-10-22T15:00:00.000Z',
      10011: '2026-10-22T15:00:00.000Z',
    },
  });

  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(stale.intent.id).status, 'settled');
  assert.match(db.prepare('SELECT sync_dispatch_telemetry FROM watch_history WHERE id=?').get(stale.id).sync_dispatch_telemetry, /Already watched on Simkl/);
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(fresh.intent.id).status, 'review');
});

test('season 0 held Simkl episodes cancel without contacting Simkl', async () => {
  reset();
  const addSpecial = (episode) => {
    const inserted = data.insertWatchRecordSync({
      type: 'episode',
      title: `Letterkenny - S00E0${episode}`,
      show_title: 'Letterkenny',
      season: 0,
      episode,
      ids: { tmdb: '65798', tvdb: '302938', imdb: 'tt4647692' },
      tmdb_id: '65798',
      tvdb_id: '302938',
      imdb_id: 'tt4647692',
      watched_at: '2026-07-06T20:29:00.000Z',
      source: 'manual',
      sync_action: 'watched',
      sync_dispatch_telemetry: 'Target simkl status: pending\nDispatch status: pending',
    });
    const intent = db.prepare("SELECT * FROM tracker_write_intents WHERE watch_record_id=? AND provider='simkl'").get(inserted.id);
    return { id: inserted.id, intent };
  };

  const zeroAttempt = addSpecial(1);
  const attempted = addSpecial(2);
  db.prepare("UPDATE tracker_write_intents SET status='review',attempts=0,due_at=?,last_error='Full Sync wizard could not confirm this play' WHERE id=?")
    .run(Date.now() - 1000, zeroAttempt.intent.id);
  db.prepare("UPDATE tracker_write_intents SET status='review',attempts=1,due_at=?,last_error='Interrupted Simkl write needs review' WHERE id=?")
    .run(Date.now() - 1000, attempted.intent.id);

  maintainTrackerWriteIntents();
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(zeroAttempt.intent.id).status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(attempted.intent.id).status, 'review');

  const previous = globalThis.fetch;
  let fetchCalls = 0;
  simklTransport.resetForTests();
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('Should not contact Simkl for Season 0 specials');
  };
  try {
    const result = await recheckHeldSimklWrites(() => {});
    assert.equal(fetchCalls, 0);
    assert.equal(result.completed, 0);
    assert.equal(result.telemetryWritten, true);
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }

  const cancelledAttempted = db.prepare('SELECT status, last_error FROM tracker_write_intents WHERE id=?').get(attempted.intent.id);
  assert.equal(cancelledAttempted.status, 'cancelled');
  assert.match(cancelledAttempted.last_error, /Season 0 specials/);
  assert.match(db.prepare('SELECT sync_dispatch_telemetry FROM watch_history WHERE id=?').get(attempted.id).sync_dispatch_telemetry, /Season 0 specials/);
});


test('held Simkl checks only release an ordinary missing play once, keeping wizard ownership and local history', async () => {
  reset();
  const now = Date.now();
  const rows = [201, 202, 203, 204].map(i => addWatch(i));
  const [ordinary, wizard, old, recent] = rows;
  for (const row of rows) {
    const age = 7 * 86400_000 - (row === recent ? 60_000 : 0);
    db.prepare("UPDATE tracker_write_intents SET status='review',attempts=?,created_at=?,due_at=?,last_error=? WHERE id=?")
      .run(Number(row === old || row === recent), now - age, now - 1000, 'Simkl readback was unavailable', row.intent.id);
  }
  db.prepare("UPDATE tracker_write_intents SET logical_key='wizard:offline:202',last_error='Full Sync wizard could not confirm this play' WHERE id=?").run(wizard.intent.id);
  const previous = globalThis.fetch;
  const reads = [];
  globalThis.fetch = async (url, init) => {
    reads.push(new URL(url));
    if (new URL(url).pathname === '/sync/watched') return Response.json(JSON.parse(init.body).map(({ ids }) => ({ ids, result: false })));
    assert.equal(new URL(url).pathname, '/sync/all-items');
    return Response.json({ movies: [] });
  };
  try {
    await recheckHeldSimklWrites(() => {});
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }
  const state = () => rows.map(({ intent }) => db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(intent.id).status);
  assert.equal(reads.length, 3);
  assert.equal(reads[1].searchParams.has('date_from'), false, 'first fallback reads unfiltered primary history');
  assert.equal(reads[2].searchParams.has('date_from'), true, 'second fallback checks secondary watch-throughs after connectedAt');
  assert.deepEqual(state(), ['pending', 'review', 'cancelled', 'review']);
  const { trackerWriteAttentionItems } = await import('../server/src/utils/trackerWriteIntents.js');
  const attention = trackerWriteAttentionItems().find(row => row.intentId === wizard.intent.id);
  assert.equal(attention.mayQueueAfterCheck, false);
  assert.equal(attention.notSent, false);
  assert.ok(attention.nextCheckAt >= now + 6 * 3600_000);
  assert.deepEqual(listDueTrackerWriteIntents(Date.now(), 100, 'simkl', { includeLinked: true }).map(row => row.id), [ordinary.intent.id]);
  await withFetch(async calls => {
    await syncPendingTrackerWriteIntents(() => {});
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(calls.filter(c => c.path === '/sync/history').length, 1);
  });
  assert.deepEqual(state(), ['settled', 'review', 'cancelled', 'review']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM watch_history WHERE watched_at=?').get(watchedAt).n, 4);
});

test('orphaned wizard pending plays reconcile by receipt only after all owners stop', async () => {
  reset();
  const { createTrackerWriteIntent } = await import('../server/src/utils/trackerWriteIntents.js');
  const { createWizardRun, cancelWizardRun } = await import('../server/src/utils/syncWizardStore.js');
  const { saveInitialSync } = await import('../server/src/utils/initialSyncStore.js');
  const connection = repo.getTrackerConnection('simkl');
  const now = Date.now();
  const add = (id, patch = {}) => createTrackerWriteIntent({
    provider: 'simkl', connection, action: 'watched', logicalKey: 'wizard:' + connection.id + ':' + id,
    media: { type: 'movie', title: 'Offline ' + id, ids: { tmdb: id }, watched_at: watchedAt },
    dueAt: now - 1, ...patch,
  });
  const confirmed = add(401);
  const missing = add(402);
  const different = add(403);
  const future = add(404, { dueAt: now + 3600_000 });
  const foreign = add(405, { connection: { ...connection, remoteUserId: 'other' } });
  const rejected = add(406, { status: 'rejected' });
  const attempted = [add(407), add(408)];
  for (const item of attempted) {
    db.prepare('UPDATE tracker_write_intents SET attempts=1,created_at=? WHERE id=?').run(now - 8 * 86400_000, item.id);
  }
  const untouched = [future, foreign, rejected];
  const row = intent => db.prepare('SELECT * FROM tracker_write_intents WHERE id=?').get(intent.id);
  const before = untouched.map(row);
  const wizard = createWizardRun({ scope: { servers: [{ connectionId: 'fixture', libraryIds: ['one'] }] } });
  const job = { id: 'offline-transfer', destinations: [], status: 'running' };
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/sync/all-items') return Response.json({ movies: [] });
    assert.equal(path, '/sync/watched');
    return Response.json(JSON.parse(init.body).map(({ ids }) => [402, 407].includes(Number(ids.tmdb))
      ? { ids, result: false }
      : { ids, result: true, list: 'completed', last_watched_at: Number(ids.tmdb) === 401 ? watchedAt : '2026-10-22T12:00:00Z' }));
  };
  try {
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(row(confirmed), confirmed);
    cancelWizardRun(wizard.id);
    saveInitialSync(job);
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(row(confirmed), confirmed);
    assert.deepEqual(calls, []);
    saveInitialSync({ ...job, status: 'interrupted' });
    await syncPendingTrackerWriteIntents(() => {});
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(calls, ['/sync/watched', '/sync/all-items', '/sync/all-items']);
    assert.equal(row(confirmed).status, 'settled');
    // Explicit recheck ignores both: attempted[0] stopped after its full check and attempted[1] was auto-cancelled.
    await recheckHeldSimklWrites(() => {}, { ids: attempted.map(item => item.id) });
    assert.deepEqual(calls, ['/sync/watched', '/sync/all-items', '/sync/all-items']);
    assert.equal(row(attempted[0]).status, 'review', 'absent legacy hold stops rechecking in review');
    assert.match(row(attempted[0]).last_error, /stopped after full Simkl history check/);
    assert.equal(row(attempted[0]).attempts, 1);
    assert.equal(row(attempted[1]).status, 'cancelled', 'aged different-date legacy hold auto-cancels');
    assert.match(row(attempted[1]).last_error, /already watched on Simkl under a different date/);
    assert.equal(row(attempted[1]).attempts, 1);
    assert.equal(row(missing).status, 'review');
    assert.equal(row(missing).attempts, 0);
    assert.match(row(missing).last_error, /stopped after full Simkl history check/);
    assert.equal(row(different).status, 'review');
    assert.equal(row(different).attempts, 0);
    assert.ok(row(different).due_at >= now + 6 * 3600_000);
    assert.match(row(different).last_error, /will not be sent again automatically/);
    // Stopped legacy-absent holds stay out of automatic rechecks, even with attempts > 0.
    db.prepare('UPDATE tracker_write_intents SET due_at=? WHERE id IN (?,?)').run(now - 1, missing.id, attempted[0].id);
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(calls, ['/sync/watched', '/sync/all-items', '/sync/all-items']);
    // Once a different-date legacy hold passes 24h, the next check auto-cancels it without sending.
    db.prepare('UPDATE tracker_write_intents SET created_at=?, due_at=? WHERE id=?').run(now - 25 * 3600_000, now - 1, different.id);
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(row(different).status, 'cancelled');
    assert.match(row(different).last_error, /already watched on Simkl under a different date/);
    assert.deepEqual(untouched.map(row), before);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM watch_history').get().n, 0);
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }
});

test('legacy Simkl check survives a failed read and ignores receipts after a wizard starts', async () => {
  reset();
  const { createTrackerWriteIntent } = await import('../server/src/utils/trackerWriteIntents.js');
  const { createWizardRun, cancelWizardRun } = await import('../server/src/utils/syncWizardStore.js');
  const connection = repo.getTrackerConnection('simkl');
  const intent = createTrackerWriteIntent({
    provider: 'simkl', connection, action: 'watched', logicalKey: 'wizard:' + connection.id + ':501',
    media: { type: 'movie', title: 'Offline 501', ids: { tmdb: 501 }, watched_at: watchedAt },
    dueAt: Date.now() - 1,
  });
  const state = () => db.prepare('SELECT status, attempts, due_at FROM tracker_write_intents WHERE id=?').get(intent.id);
  const previous = globalThis.fetch;
  const calls = [];
  let wizard;
  globalThis.fetch = async url => {
    calls.push(new URL(url).pathname);
    if (calls.length === 1) return Response.json([]);
    if (calls.length === 2) wizard = createWizardRun({ scope: { servers: [{ connectionId: 'fixture', libraryIds: ['one'] }] } });
    return Response.json([{ ids: { tmdb: 501 }, result: true, list: 'completed', last_watched_at: watchedAt }]);
  };
  try {
    await recheckHeldSimklWrites(() => {});
    assert.equal(state().status, 'review');
    assert.ok(state().due_at > Date.now());
    await recheckHeldSimklWrites(() => {}, { ids: [intent.id] });
    assert.equal(state().status, 'review');
    assert.equal(state().attempts, 0);
    await recheckHeldSimklWrites(() => {}, { ids: [intent.id] });
    assert.equal(calls.length, 2);
    cancelWizardRun(wizard.id);
    await recheckHeldSimklWrites(() => {}, { ids: [intent.id] });
    assert.equal(state().status, 'settled');
    assert.deepEqual(calls, Array(3).fill('/sync/watched'));
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }
});

for (const phase of ['before pickup', 'during preflight']) {
  test('Simkl holds a formerly linked watch deleted ' + phase + ' without sending it', async () => {
    reset();
    const { id, intent } = addWatch(42);
    const remove = () => db.prepare('DELETE FROM watch_history WHERE id=?').run(id);
    if (phase === 'before pickup') remove();
    await withFetch(async calls => {
      await syncPendingTrackerWriteIntents(() => {});
      await syncPendingTrackerWriteIntents(() => {});
      assert.equal(calls.filter(call => call.path === '/sync/history').length, 0);
      const row = db.prepare('SELECT status,attempts,last_error FROM tracker_write_intents WHERE id=?').get(intent.id);
      assert.equal(row.status, 'review');
      assert.equal(row.attempts, 0);
      assert.match(row.last_error, /local watch.*missing/i);
    }, { onPreflight: remove });
  });
}

test('244 stranded wizard plays drain into readback review in bounded passes without replay', async () => {
  reset();
  const { createTrackerWriteIntent } = await import('../server/src/utils/trackerWriteIntents.js');
  const connection = repo.getTrackerConnection('simkl');
  const now = Date.now();
  for (let i = 0; i < 244; i++) {
    const row = createTrackerWriteIntent({
      provider: 'simkl', connection, action: 'watched', logicalKey: 'wizard:' + connection.id + ':' + i,
      media: { type: 'episode', title: 'Fixture', ids: { tmdb: 2000 + i }, season: 1, episode: 1, watched_at: watchedAt },
      dueAt: now - 1,
    });
    if (i >= 242) db.prepare('UPDATE tracker_write_intents SET attempts=2 WHERE id=?').run(row.id);
  }
  const previous = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/sync/all-items') return Response.json({ shows: [], anime: [] });
    if (path !== '/sync/watched') throw new Error('unexpected write');
    return Response.json(JSON.parse(options.body).map(({ ids }) => ({ ids, result: false })));
  };
  try {
    for (const remaining of [144, 44, 0, 0]) {
      await syncPendingTrackerWriteIntents(() => {});
      assert.equal(db.prepare("SELECT COUNT(*) n FROM tracker_write_intents WHERE status='pending'").get().n, remaining);
    }
    assert.deepEqual(requests, Array(3).fill(['/sync/watched', '/sync/all-items', '/sync/all-items']).flat());
    const stats = db.prepare("SELECT COUNT(*) n,SUM(attempts) attempts FROM tracker_write_intents WHERE status='review' AND due_at>=? AND last_error LIKE 'Legacy Full Sync hold stopped%'").get(now + 6 * 3600_000);
    assert.equal(stats.n, 244);
    assert.equal(stats.attempts, 4);
    db.prepare('UPDATE tracker_write_intents SET due_at=?').run(now - 1);
    await syncPendingTrackerWriteIntents(() => {});
    assert.equal(requests.length, 9, 'stopped legacy-absent holds are not rechecked again');
  } finally {
    globalThis.fetch = previous;
    simklTransport.resetForTests();
  }
});
