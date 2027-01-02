import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTempDataDir} from './helpers.js';
makeTempDataDir('plekt-preview-apply-');
process.env.PLEKT_DISABLE_METADATA_PREFETCH='1';
const {db}=await import('../server/src/db.js');
const repo=await import('../server/src/utils/trackerConnectionRepo.js');
const {saveMediaConfig,saveProviderLibraryMonitoring}=await import('../server/src/utils/configStore.js');
const {compareTrackerWithPlekt,startTrackerFullSync}=await import('../server/src/utils/trackers/fullSync.js');
const {insertWatchRecord}=await import('../server/src/utils/dataRepo.js');
const {leaveOutTitles}=await import('../server/src/utils/leftOutTitles.js');
const {listWatchBackups,verifyWatchBackup}=await import('../server/src/utils/watchHistoryBackups.js');

test('Simkl preview recovers audited rejection holds before offering sends without provider calls',async()=>{
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:true},jellyfin:{disabled:true}});
  const connection=repo.saveTrackerConnection({provider:'simkl',remoteUserId:'simkl-review',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  const media={type:'episode',title:'Audited episode',ids:{tvdb:'123'},season:1,episode:2,watched_at:'2020-01-01T00:00:00Z'};
  db.prepare("INSERT INTO watch_history(id,title,media_type,watched_at,source,tvdb_id,season,episode,sync_action,media_key,created_at,updated_at) VALUES('held-episode',?,'episode',?,'plex','123',1,2,'watched','episode:tvdb:123:1:2',?,?)")
    .run(media.title,media.watched_at,Date.now(),Date.now());
  const ledger=await import('../server/src/utils/trackerWriteIntents.js');
  const intent=ledger.createTrackerWriteIntent({provider:'simkl',connection,media,action:'watched'});
  ledger.finishTrackerWriteIntent(intent.id,'rejected','Not watched on Simkl current progress after full-apply audit (23 October); not resent');
  const previous=globalThis.fetch;globalThis.fetch=()=>assert.fail('Preview must not call a provider');
  try {
    const result=await compareTrackerWithPlekt('simkl');
    const row=result.preview.items.find(row=>row.title===media.title&&row.side==='tracker');
    assert.ok(row);assert.equal(row.selectable,false);assert.match(row.reason,/Sync Attention/);
    assert.equal(db.prepare('SELECT status FROM tracker_write_intents WHERE id=?').get(intent.id).status,'review');
  } finally {globalThis.fetch=previous;}
});

test('selected push verifies a backup before the first write and never sends deselected items',async()=>{
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:true},jellyfin:{disabled:true}});
  repo.saveTrackerConnection({provider:'trakt',clientId:'offline',remoteUserId:'offline',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  for(const id of [1,2])db.prepare('INSERT INTO playstate(media_key,title,media_type,state,watched_at,tmdb_id,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(`movie:tmdb:${id}`,`Offline ${id}`,'movie','watched','2020-01-01T00:00:00Z',String(id),Date.now());
  for(const id of [1,2])db.prepare("INSERT INTO watch_history(id,title,media_type,watched_at,source,tmdb_id,sync_action,media_key,created_at,updated_at) VALUES(?,?,'movie','2020-01-01T00:00:00Z','plex',?,'watched',?,?,?)")
    .run(`offline-${id}`,`Offline ${id}`,String(id),`movie:tmdb:${id}`,Date.now(),Date.now());
  const previous=globalThis.fetch,writes=[];
  globalThis.fetch=async(url,init={})=>{
    const u=new URL(url);assert.equal(u.hostname,'api.trakt.tv');
    if(init.method==='POST') {
      assert.equal(u.pathname,'/sync/history');
      const backups=listWatchBackups();assert.ok(backups.length>0);verifyWatchBackup(backups[0].name);
      writes.push(JSON.parse(init.body));
      return Response.json({added:{movies:1},not_found:{movies:[],shows:[],episodes:[]}});
    }
    if(u.pathname.startsWith('/sync/watched/'))return Response.json([],{headers:{'x-pagination-page-count':'1'}});
    return Response.json([{type:'movie',movie:{title:'Offline 1',ids:{trakt:1,tmdb:1}}}]);
  };
  try {
    const state=await compareTrackerWithPlekt('trakt');
    const chosen=state.preview.items.find(r=>r.title==='Offline 1'&&r.selectable);
    const run=await startTrackerFullSync('trakt','push',{planId:state.preview.id,selectedIds:[chosen.id]});
    await run.promise;
    const result=repo.getTrackerConnection('trakt').fullSync;
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.equal(result.sent,1,JSON.stringify(result));assert.ok(result.backup.name);
    assert.equal(writes.length,1);assert.equal(writes[0].movies.length,1);
    assert.equal(String(writes[0].movies[0].ids.tmdb),'1');
    await assert.rejects(startTrackerFullSync('trakt','push',{planId:state.preview.id,selectedIds:[chosen.id]}),{code:'FULL_SYNC_PREVIEW_REQUIRED'});
  } finally {globalThis.fetch=previous;}
});

test('missing preview and unknown selections fail before provider calls',async()=>{
  const previous=globalThis.fetch;globalThis.fetch=()=>assert.fail('Invalid approval must not fetch');
  try {
    await assert.rejects(startTrackerFullSync('trakt','push'),{code:'FULL_SYNC_PREVIEW_REQUIRED'});
    const state=await compareTrackerWithPlekt('trakt');
    await assert.rejects(startTrackerFullSync('trakt','push',{planId:state.preview.id,selectedIds:['unknown']}),{code:'FULL_SYNC_SELECTION_INVALID'});
  } finally {globalThis.fetch=previous;}
});

test('approved import propagates only to the listed missing LAN destination after backup',async()=>{
  for(const table of ['tracker_connections','tracker_write_intents','tracker_item_state','watch_history','playstate'])db.prepare(`DELETE FROM ${table}`).run();
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:false,baseUrl:'https://emby.test',apiKey:'fake',userId:'u'},jellyfin:{disabled:true}});
  saveProviderLibraryMonitoring('emby',{serverId:'emby-srv',selectedIds:['emby-lib-1']});
  repo.saveTrackerConnection({provider:'trakt',clientId:'offline',remoteUserId:'offline-import',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  const date='2020-01-01T00:00:00.000Z';
  const previous=globalThis.fetch,writes=[];
  globalThis.fetch=async(url,init={})=>{
    const u=new URL(url);
    if(u.hostname==='api.trakt.tv') {
      assert.notEqual(init.method,'POST','Import must not echo into a tracker');
      return Response.json(u.pathname==='/sync/watched/movies'?[{last_watched_at:date,movie:{title:'Import movie',year:2020,ids:{tmdb:3}}}]:[],{headers:{'x-pagination-page-count':'1'}});
    }
    assert.equal(u.hostname,'emby.test');
    if(u.pathname.endsWith('/Ancestors'))return Response.json([{Id:'emby-lib-1',Type:'CollectionFolder',CollectionType:'movies'}]);
    if(init.method==='POST') {
      assert.equal(u.pathname,'/Users/u/PlayedItems/e3');assert.ok(listWatchBackups().length);
      writes.push(u.pathname);return new Response();
    }
    if(u.searchParams.get('Filters')==='IsPlayed')return Response.json({Items:[],TotalRecordCount:0});
    const item={Id:'e3',Name:'Import movie',Type:'Movie',ProviderIds:{Tmdb:'3'},UserData:{Played:false,PlayCount:0}};
    return Response.json(u.pathname==='/Users/u/Items'?{Items:[item],TotalRecordCount:1}:item);
  };
  try {
    let state=await compareTrackerWithPlekt('trakt');
    // Stored observations are initially empty: first fresh read replaces the
    // preview, without executing an unseen remote watch.
    const makeSelection=()=>state.preview.items.filter(r=>r.side==='plekt'&&r.selectable).map(r=>r.id);
    assert.equal(makeSelection().length,0);
    repo.replaceTrackerSnapshot('trakt',[{mediaKey:'movie:tmdb:3',media:{type:'movie',title:'Import movie',ids:{tmdb:'3'}},watchedAt:Date.parse(date)}]);
    state=await compareTrackerWithPlekt('trakt');
    try {await startTrackerFullSync('trakt','import',{planId:state.preview.id,selectedIds:makeSelection()});assert.fail('Fresh source differences must require review');}
    catch(error) {assert.equal(error.code,'FULL_SYNC_PLAN_STALE');}
    assert.equal(writes.length,0);state=repo.getTrackerConnection('trakt').fullSync;
    assert.deepEqual(state.preview.items.find(r=>r.side==='plekt'&&r.selectable).destinations,['plekt','emby']);
    // Every progress save during the run must stay small: no preview in it.
    db.exec("CREATE TEMP TABLE saved_progress(body TEXT); CREATE TEMP TRIGGER log_progress AFTER UPDATE OF full_sync_json ON main.tracker_connections BEGIN INSERT INTO saved_progress VALUES(NEW.full_sync_json); END");
    const run=await startTrackerFullSync('trakt','import',{planId:state.preview.id,selectedIds:makeSelection()});await run.promise;
    const saved=db.prepare('SELECT body FROM saved_progress').all().map(row=>JSON.parse(row.body));
    db.exec('DROP TRIGGER temp.log_progress; DROP TABLE temp.saved_progress');
    assert.ok(saved.length>=3);assert.ok(saved.every(row=>!('preview' in row)));
    assert.equal(saved.at(-1).examples,null);
    const result=repo.getTrackerConnection('trakt').fullSync;
    assert.equal(result.status,'completed',JSON.stringify(result));assert.equal(result.imported,1);
    assert.deepEqual(writes,['/Users/u/PlayedItems/e3']);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM watch_history').get().n,1);
  } finally {globalThis.fetch=previous;}
});

// Bug 216: one server took the watch and the other was left out on purpose, so nothing is unconfirmed.
for(const [name,refuse,expected] of [['an intentional skip on one server leaves the import completed',false,'completed'],['a refused server still makes the import partial',true,'partial']])
test(name,async()=>{
  for(const table of ['tracker_connections','tracker_write_intents','tracker_item_state','watch_history','playstate','left_out_titles','loop_keys'])db.prepare(`DELETE FROM ${table}`).run();
  const server=host=>({disabled:false,baseUrl:`https://${host}.test`,apiKey:'fake',userId:'u'});
  await saveMediaConfig({plex:{disabled:true},emby:server('emby'),jellyfin:server('jelly')});
  for(const provider of ['emby','jellyfin'])saveProviderLibraryMonitoring(provider,{serverId:`${provider}-srv`,selectedIds:['lib-1']});
  repo.saveTrackerConnection({provider:'trakt',clientId:'offline',remoteUserId:'offline-skip',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  const date='2020-01-01T00:00:00.000Z',media={type:'movie',title:'Skip movie',ids:{tmdb:'4'}};
  repo.replaceTrackerSnapshot('trakt',[{mediaKey:'movie:tmdb:4',media,watchedAt:Date.parse(date)}]);
  const previous=globalThis.fetch,writes=[];
  globalThis.fetch=async(url,init={})=>{
    const u=new URL(url);
    if(u.hostname==='api.trakt.tv')return Response.json(u.pathname==='/sync/watched/movies'?[{last_watched_at:date,movie:{title:media.title,year:2020,ids:{tmdb:4}}}]:[],{headers:{'x-pagination-page-count':'1'}});
    if(u.pathname.endsWith('/Ancestors'))return Response.json([{Id:'lib-1',Type:'CollectionFolder',CollectionType:'movies'}]);
    if(init.method==='POST') {
      if(refuse&&u.hostname==='jelly.test')return new Response('no',{status:403});
      writes.push(u.hostname);return new Response();
    }
    if(u.searchParams.get('Filters')==='IsPlayed')return Response.json({Items:[],TotalRecordCount:0});
    const item={Id:'i4',Name:media.title,Type:'Movie',ProviderIds:{Tmdb:'4'},UserData:{Played:false,PlayCount:0}};
    return Response.json(/\/Items\/?$/.test(u.pathname)?{Items:[item],TotalRecordCount:1}:item);
  };
  try {
    let state=await compareTrackerWithPlekt('trakt');
    const pick=()=>state.preview.items.filter(r=>r.side==='plekt'&&r.selectable);
    // The first start reads both servers fresh, so it asks for a review of the updated preview.
    await assert.rejects(startTrackerFullSync('trakt','import',{planId:state.preview.id,selectedIds:pick().map(r=>r.id)}),{code:'FULL_SYNC_PLAN_STALE'});
    state=repo.getTrackerConnection('trakt').fullSync;
    const chosen=pick();
    assert.deepEqual(chosen.map(r=>r.destinations),[['plekt','emby','jellyfin']]);
    // The title is left out after the preview, so the run still asks for both servers.
    if(!refuse)leaveOutTitles([{...media,connectionId:'legacy:jellyfin',provider:'jellyfin',reason:'write_not_confirmed',itemIds:[]}]);
    await (await startTrackerFullSync('trakt','import',{planId:state.preview.id,selectedIds:chosen.map(r=>r.id)})).promise;
    const result=repo.getTrackerConnection('trakt').fullSync;
    assert.deepEqual([result.status,result.imported,result.propagationFailed,writes],[expected,1,refuse?1:0,['emby.test']],JSON.stringify(result));
  } finally {globalThis.fetch=previous;}
});

test('the local watched set comes from history, not a bare or unwatched playstate flag',async()=>{
  for(const table of ['tracker_connections','tracker_write_intents','tracker_item_state','watch_history','playstate'])db.prepare(`DELETE FROM ${table}`).run();
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:true},jellyfin:{disabled:true}});
  repo.saveTrackerConnection({provider:'trakt',clientId:'offline',remoteUserId:'offline-local',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  const history=(id,tmdb,action,at)=>db.prepare("INSERT INTO watch_history(id,title,media_type,watched_at,source,tmdb_id,sync_action,media_key,created_at,updated_at) VALUES(?,?,'movie',?,'trakt_import',?,?,?,?,?)")
    .run(id,`Movie ${tmdb}`,at,String(tmdb),action,`movie:tmdb:${tmdb}`,Date.parse(at),Date.parse(at));
  const flag=(tmdb,state)=>db.prepare("INSERT INTO playstate(media_key,title,media_type,state,watched_at,tmdb_id,updated_at) VALUES(?,?,'movie',?,'2020-01-01T00:00:00Z',?,?)").run(`movie:tmdb:${tmdb}`,`Movie ${tmdb}`,state,String(tmdb),Date.now());
  history('h1',1,'watched','2020-01-01T00:00:00Z');                 // history only: watched
  flag(2,'watched');                                                  // flag only: not a play
  history('h3',3,'watched','2020-01-01T00:00:00Z');flag(3,'unwatched'); // unwatched under an alias
  history('h4a',4,'watched','2020-01-01T00:00:00Z');history('h4b',4,'unwatched','2021-01-01T00:00:00Z'); // latest is unwatch
  const state=await compareTrackerWithPlekt('trakt');
  assert.deepEqual(state.preview.items.filter(r=>r.side==='tracker'&&r.selectable).map(r=>r.title),['Movie 1']);
});

// The limit only ends a run that waits for ever; it does not measure speed.
test('an import completes while show totals still wait for metadata',{timeout:60_000},async()=>{
  for(const table of ['tracker_connections','tracker_write_intents','tracker_item_state','watch_history','playstate'])db.prepare(`DELETE FROM ${table}`).run();
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:true},jellyfin:{disabled:true},tmdb:{apiKey:'fake'}});
  const date='2021-02-03T04:05:06.000Z';
  repo.saveTrackerConnection({provider:'trakt',clientId:'offline',remoteUserId:'offline-totals',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  repo.replaceTrackerSnapshot('trakt',[{mediaKey:'movie:tmdb:7',media:{type:'movie',title:'Quick movie',ids:{tmdb:'7'}},watchedAt:Date.parse(date)}]);
  const previous=globalThis.fetch;
  let release,asked,stored;
  const answer=new Promise((resolve)=>{release=resolve;}),lookupStarted=new Promise((resolve)=>{asked=resolve;});
  globalThis.fetch=async(url)=>{
    const u=new URL(url);
    if(u.hostname==='api.trakt.tv')return Response.json(u.pathname==='/sync/watched/movies'?[{last_watched_at:date,movie:{title:'Quick movie',year:2021,ids:{tmdb:7}}}]:[],{headers:{'x-pagination-page-count':'1'}});
    asked();await answer;
    return Response.json({},{status:404});
  };
  try {
    // Storing this watch waits for its show totals, which the held lookup blocks.
    stored=insertWatchRecord({media_type:'episode',title:'Slow show - S01E01',show_title:'Slow show',season:1,episode:1,show_tmdb_id:'70',watched_at:'2021-01-01T00:00:00.000Z',source:'manual'});
    await lookupStarted;
    let state=await compareTrackerWithPlekt('trakt');
    const start=()=>startTrackerFullSync('trakt','import',{planId:state.preview.id,selectedIds:state.preview.items.filter(r=>r.side==='plekt'&&r.selectable).map(r=>r.id)});
    // The first fresh read adds the year, so its updated preview is the one applied.
    await assert.rejects(start(),{code:'FULL_SYNC_PLAN_STALE'});
    state=repo.getTrackerConnection('trakt').fullSync;
    await (await start()).promise;
    assert.equal(repo.getTrackerConnection('trakt').fullSync.status,'completed');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE media_type='movie'").get().n,1);
  } finally {release();await stored;globalThis.fetch=previous;}
});
