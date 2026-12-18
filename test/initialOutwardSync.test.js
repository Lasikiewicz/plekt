import test,{beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {makeTempDataDir} from './helpers.js';
makeTempDataDir('plekt-initial-outward-');
process.env.PLEKT_DISABLE_METADATA_PREFETCH='1';
const {db}=await import('../server/src/db.js');
const {saveOnboardingState,getOnboardingState}=await import('../server/src/utils/onboardingStore.js');
const store=await import('../server/src/utils/initialSyncStore.js');
const {initialSyncDestinations,armInitialSync,runInitialSync,runInitialDestination,resendInitialDestination}=await import('../server/src/utils/initialOutwardSync.js');
const {setupImportIsPlektOnly}=await import('../server/src/utils/onboardingImportCoordinator.js');
const {saveMediaConfig}=await import('../server/src/utils/configStore.js');
const {loadMediaConfig}=await import('../server/src/utils/configStore.js');
const {migrationReview}=await import('../server/src/utils/migrationReview.js');
const {insertWatchRecord,mediaToWatchRecord,upsertPlaystateForMedia}=await import('../server/src/utils/dataRepo.js');
const {fakeAdapter}=await import('./syncWizardHelpers.js');
const config={plex:{disabled:true},emby:{baseUrl:'https://emby.test',apiKey:'fake',userId:'u'},jellyfin:{disabled:true}};
const movie=(id=1)=>({type:'movie',title:`Movie ${id}`,ids:{tmdb:id},watched_at:'2021-05-17T20:30:00.000Z'});
const dest=()=>initialSyncDestinations(config,[])[0];
function seed(status='running',destination=dest()) {
  return store.saveInitialSync({id:'job',status,startedAt:1,destinations:[destination]});
}
const readDestination=()=>store.readInitialSync().destinations[0];
// Fake media servers and Plekt history: no network. Plekt's own copy is in the real test database.
const world={items:new Map(),calls:[],noop:new Set()};
const put=(connectionId,id,tmdb,played)=>world.items.set(id,{connectionId,id,tmdb,played,title:`Movie ${tmdb}`});
const serverItems=connectionId=>[...world.items.values()].filter(item=>item.connectionId===connectionId).map(item=>({id:item.id,state:item.played?'watched':'unwatched',tmdb:item.tmdb,title:item.title}));
const adapterFor=()=>{
  const wrap=method=>(connection,opts)=>fakeAdapter({libraries:{get lib(){return serverItems(connection.connectionId);}}})[method](connection,opts);
  return {verifiesCompleteness:true,fetchPlayed:wrap('fetchPlayed'),fetchUnplayed:wrap('fetchUnplayed'),
    normalize:async item=>({itemId:item.id,copies:[item.id],lastPlayedAt:1,media:{type:'movie',title:item.title,ids:{tmdb:item.tmdb}}})};
};
const ops={
  readPlayed:async(_p,_c,id)=>world.items.has(id)?world.items.get(id).played:null,
  markPlayed:async(provider,_c,{itemId,playedAt})=>{world.calls.push({provider,itemId,playedAt});if(!world.noop.has(itemId))world.items.get(itemId).played=true;return {status:'fulfilled',itemId,dateApplied:true};},
};
const pushDeps=(extra={})=>({clients:{listEmbyLibraries:async()=>[{id:'lib'}],listSiloLibraries:async()=>[{id:'lib'}]},
  adapters:{emby:adapterFor(),silo:adapterFor()},handlerDeps:{ops},...extra});
const plektWatches=async(id,at='2021-05-17T20:30:00.000Z',extraIds={})=>{
  const media={type:'movie',title:`Movie ${id}`,ids:{tmdb:String(id),...extraIds},isValid:true};
  await insertWatchRecord(mediaToWatchRecord({...media,watched_at:at},'plex'),{skipInvalidate:true});
  await upsertPlaystateForMedia({...media,source:'plex'},'watched',at,{skipInvalidate:true});
};
const options=()=>({configRead:async()=>config,localRead:()=>[movie()],pushDeps:pushDeps(),
  backup:async()=>({name:'verified'}),verifyBackup:()=>{}});
beforeEach(async()=>{
  world.items.clear();world.calls.length=0;world.noop.clear();
  for(const table of ['settings','initial_sync_items','watch_history','playstate','tracker_connections','tracker_write_intents','loop_keys'])db.prepare(`DELETE FROM ${table}`).run();
  await saveMediaConfig({plex:{disabled:true},emby:{disabled:true},jellyfin:{disabled:true}});
  saveOnboardingState({accountClaimed:true,runState:'in_progress',initialSyncEligible:true,currentStep:'imports',backgroundImports:{servers:{},trackers:{}}});
});

test('reviewed Continue rejects stale revisions, replaces a waiting list and retries only interrupted jobs',async()=>{
  const review=migrationReview(await loadMediaConfig());
  const opts={launch:false,requireReview:true,revision:review.revision,excluded:review.targets.map(t=>t.key)};
  seed('waiting');
  await assert.rejects(armInitialSync({...opts,revision:'stale'}),/changed/);
  assert.equal(store.readInitialSync().id,'job');
  const first=await armInitialSync(opts);
  assert.deepEqual(first.destinations,[]);
  assert.notEqual(first.id,'job');
  assert.equal(await runInitialSync('job'),false);
  assert.equal((await armInitialSync(opts)).id,first.id);
  store.replaceInitialSyncItems(first.id,'server:old',[{id:'previous',status:'sending'}]);
  store.recoverInitialSync();
  const retry=await armInitialSync(opts);
  assert.notEqual(retry.id,first.id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM initial_sync_items WHERE job_id=?').get(first.id).n,0);
  assert.equal(retry.status,'waiting');
  assert.equal(await runInitialSync(retry.id),true);
  assert.equal((await armInitialSync(opts)).id,retry.id);
});

test('only writable media servers and connected registered trackers become destinations',()=>{
  const destinations=initialSyncDestinations({...config,emby:{...config.emby,sync:{preset:'source_only'}},jellyfin:{baseUrl:'https://jelly.test',apiKey:'fake',userId:'u'}},[
    {provider:'trakt',id:'t',remoteUserId:'a',status:'connected'},
    {provider:'simkl',id:'s',remoteUserId:'b',status:'reauth_required'},
    {provider:'netflix',status:'connected'},
  ]);
  assert.deepEqual(destinations.map(d=>d.provider),['jellyfin','trakt']);
  assert.equal(destinations[1].connectionId,'t');assert.equal(destinations[1].accountId,'a');
  assert.doesNotMatch(JSON.stringify(destinations),/apiKey|fake/);
});
test('initial Silo sync compares writable profiles separately and ignores changing verification timestamps',async()=>{
  const silo=(id,writebackConfigured=true)=>({
    provider:'silo',connectionId:id,profileId:id,baseUrl:'https://silo.test',apiKey:'fake',writebackConfigured,
  });
  const siloConfig={connections:{alpha:silo('alpha'),beta:silo('beta'),readOnly:silo('readOnly',false)}};
  const destination=initialSyncDestinations(siloConfig,[])[0];
  seed('running',destination);
  await plektWatches(1);await plektWatches(2);
  put('alpha','a1','1',true);put('alpha','a2','2',false);put('beta','b1','1',false);put('beta','b2','2',false);
  const listed=[];
  await runInitialDestination('job',destination,{
    ...options(),configRead:async()=>siloConfig,localRead:()=>[movie(1),movie(2)],
    pushDeps:pushDeps({clients:{listSiloLibraries:async conn=>{listed.push(conn.profileId);return [{id:'lib'}];}},handlerDeps:{ops:{...ops,
      markPlayed:async(...args)=>{siloConfig.connections[args[1].connectionId].writebackLastVerifiedAt=new Date().toISOString();return ops.markPlayed(...args);}}}}),
  });
  assert.deepEqual(listed.sort(),['alpha','beta'],'only the writable profiles are listed');
  assert.deepEqual(world.calls.map(call=>call.itemId).sort(),['a2','b1','b2']);
  assert.equal(readDestination().status,'completed',JSON.stringify(readDestination()));
});
test('arming is explicit, idempotent and unavailable on existing completed installs',async()=>{
  saveOnboardingState({runState:'completed'});assert.equal(await armInitialSync({launch:false}),null);
  saveOnboardingState({runState:'in_progress',initialSyncEligible:false});assert.equal(await armInitialSync({launch:false}),null);
  saveOnboardingState({runState:'in_progress',initialSyncEligible:true});
  const first=await armInitialSync({launch:false}),second=await armInitialSync({launch:false});
  assert.equal(first.id,second.id);assert.equal(first.status,'waiting');
});
test('all tracker, server and one-time imports are completion barriers, including failures',()=>{
  for(const group of ['trackers','servers','oneTime']) {
    for(const status of ['importing','running','failed','preview_required']) {
      assert.equal(store.initialImportsPending({backgroundImports:{[group]:{x:{enabled:true,status}}}}),true);
    }
    for(const status of ['complete','cancelled'])assert.equal(store.initialImportsPending({backgroundImports:{[group]:{x:{status}}}}),false);
  }
});
test('concurrent one-time commits stay pending until both finish, even after finishing the wizard',async()=>{
  seed('waiting');let releaseA,releaseB;
  const a=store.withInitialInboundImport('netflix',()=>new Promise(resolve=>releaseA=resolve));
  saveOnboardingState({runState:'completed'});
  const b=store.withInitialInboundImport('tautulli',()=>new Promise(resolve=>releaseB=resolve));
  releaseA({});await a;assert.equal(store.initialImportsPending(),true);
  releaseB({});await b;assert.equal(store.initialImportsPending(),false);assert.equal(store.initialImportsCompleted(),true);
});
test('a failed one-time import blocks until retried; successful retry clears the old failure',async()=>{
  await assert.rejects(store.withInitialInboundImport('netflix',async()=>{throw new Error('injected');}),/injected/);
  assert.equal(store.initialImportsPending(),true);
  await store.withInitialInboundImport('netflix',async()=>({}));
  assert.equal(store.initialImportsPending(),false);
  seed();await assert.rejects(store.withInitialInboundImport('netflix',async()=>assert.fail('must not start')),{code:'INITIAL_SYNC_STARTED'});
});
test('all-skipped imports skip outward work even with existing local history',async()=>{
  seed('waiting');let calls=0;
  await runInitialSync('job',{runTarget:async()=>calls++});
  assert.equal(calls,0);assert.equal(store.readInitialSync().status,'skipped');
});
test('active selected imports prevent the runner starting',async()=>{
  seed('waiting');saveOnboardingState({backgroundImports:{trackers:{trakt:{enabled:true,status:'importing'}}}});
  assert.equal(await runInitialSync('job',{runTarget:()=>assert.fail('pending import')}),false);
  assert.equal(store.readInitialSync().status,'waiting');
});
test('media sends are add-only, destination-scoped and backed up first',async()=>{
  seed();const calls=[];await plektWatches(1);put('legacy:emby','e1','1',false);
  await runInitialDestination('job',dest(),{...options(),backup:async()=>{calls.push('backup');return {name:'b'};},verifyBackup:()=>calls.push('verified'),
    pushDeps:pushDeps({handlerDeps:{ops:{...ops,markPlayed:async(provider,conn,args)=>{
      calls.push('send');assert.equal(provider,'emby');assert.equal(args.itemId,'e1');assert.equal(args.playedAt,'2021-05-17T20:30:00.000Z');
      assert.equal(readDestination().items[0].status,'sending');
      return ops.markPlayed(provider,conn,args);
    }}}})});
  assert.deepEqual(calls,['backup','verified','send']);assert.equal(readDestination().status,'completed',JSON.stringify(readDestination()));
  assert.equal(store.initialSyncSummary().remaining,0);
  assert.equal(world.items.get('e1').played,true,'the readback saw the server item watched');
});
test('a successful rerun clears the error left by an earlier failed run',async()=>{
  seed('running',{...dest(),status:'partial',error:'Media-server watched-state read failed; no items sent.'});
  await plektWatches(1);put('legacy:emby','e1','1',false);
  await runInitialDestination('job',dest(),options());
  assert.equal(readDestination().error,'');
  assert.equal(readDestination().status,'completed');
  const summary=store.initialSyncSummary().destinations[0];
  assert.equal(summary.status,'completed');assert.equal(summary.error,'');
});
test('already watched media never gets a duplicate send or backup',async()=>{
  seed();await plektWatches(1);put('legacy:emby','e1','1',true);
  await runInitialDestination('job',dest(),{...options(),backup:()=>assert.fail('nothing missing')});
  assert.equal(readDestination().items.length,0);assert.equal(readDestination().status,'completed');assert.deepEqual(world.calls,[]);
});
test('incomplete scans and changed destination identity fail closed',async()=>{
  seed();await plektWatches(1);put('legacy:emby','e1','1',false);
  const broken={verifiesCompleteness:true,fetchPlayed:async()=>{throw new Error('feed down');},fetchUnplayed:async()=>[],normalize:async()=>({})};
  await runInitialDestination('job',dest(),{...options(),pushDeps:pushDeps({adapters:{emby:broken}})});
  assert.equal(readDestination().status,'failed');assert.match(readDestination().error,/read failed/);assert.deepEqual(world.calls,[]);
  seed();await runInitialDestination('job',dest(),{...options(),configRead:async()=>({...config,emby:{...config.emby,userId:'other'}})});
  assert.equal(readDestination().status,'failed');assert.match(readDestination().error,/connection/);assert.deepEqual(world.calls,[]);
});
for (const provider of ['plex', 'emby', 'jellyfin']) {
  test(`reviewed ${provider} transfer stops when the account changes during the destination read`, async () => {
    const section = provider === 'plex' ? { token: 'fixture-account-A' } : { apiKey: 'fixture', userId: 'A' };
    const cfg = { [provider]: { ...section, baseUrl: 'https://media.test', serverId: 'same-server' },
      libraryMonitoring: { [provider]: { selectedIds: ['lib'] } } };
    const [target] = migrationReview(cfg, []).targets;
    assert.equal(target.reason, '');
    seed('running', { ...target, status: 'waiting', items: [] });
    await plektWatches(1);
    put(target.connectionId, 'native', '1', false);
    let current = cfg;
    const readPlayed = async () => {
      const replacement = provider === 'plex' ? { token: 'fixture-account-B' } : { userId: 'B' };
      current = { ...cfg, [provider]: { ...cfg[provider], ...replacement } };
      return false;
    };
    await runInitialDestination('job', target, { ...options(), configRead: async () => current,
      pushDeps: pushDeps({ adapters: { [provider]: adapterFor() }, handlerDeps: { ops: { ...ops, readPlayed } } }) });
    assert.notEqual(current, cfg);
    assert.deepEqual(world.calls, []);
    // Planned rows remain for destination retry; this is not a hard empty failure.
    assert.equal(readDestination().status, 'partial');
    assert.match(readDestination().error, /account/);
    assert.equal(readDestination().items[0].status, 'review');
    assert.doesNotMatch(JSON.stringify(store.readInitialSync()), /fixture-account/);
  });
}

for (const provider of ['emby', 'jellyfin']) {
  test(`interrupted ${provider} transfer after acceptance rechecks on reconnect without replay`, async () => {
    const cfg = { [provider]: { baseUrl: 'https://media.test', serverId: 'same-server', apiKey: 'expired', userId: 'A' },
      libraryMonitoring: { [provider]: { selectedIds: ['lib'] } } };
    const [target] = migrationReview(cfg, []).targets;
    assert.equal(target.reason, '');
    seed('running', { ...target, status: 'running', items: [{ id: 'uncertain', status: 'sending' }] });
    await plektWatches(1);
    await plektWatches(2);
    // The first write reached the provider before the process lost its response.
    put(target.connectionId, 'accepted', '1', true);
    put(target.connectionId, 'missing', '2', false);
    const recovered = store.recoverInitialSync();
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.destinations[0].items[0].status, 'review');
    assert.equal(await runInitialSync('job'), false);
    const reconnected = { ...cfg, [provider]: { ...cfg[provider], apiKey: 'renewed' } };
    assert.equal(migrationReview(reconnected, []).targets[0].revision, target.revision);
    const retry = { ...target, status: 'waiting', items: [] };
    store.saveInitialSync({ id: 'retry', status: 'running', destinations: [retry] });
    const deps = { ...options(), configRead: async () => reconnected,
      pushDeps: pushDeps({ adapters: { [provider]: adapterFor() } }) };
    await runInitialDestination('retry', retry, deps);
    assert.deepEqual(world.calls.map(call => call.itemId), ['missing']);
    assert.equal(readDestination().counts.already, 1);
    assert.equal(store.finalizeInitialSync('retry').status, 'completed');
    assert.equal(await runInitialSync('retry'), false);
    assert.equal(world.calls.length, 1);
  });
}

test('unrelated local history changes no longer abort a destination mid-prepare', async () => {
  // Add-only outbound sync already rechecks each item; overnight plugin/tracker
  // arrivals must not dump thousands of identical review rows.
  seed();
  let local = [movie()];
  await plektWatches(1);
  put('legacy:emby', 'e1', '1', false);
  await runInitialDestination('job', dest(), {
    ...options(),
    localRead: () => local,
    configRead: async () => {
      local = [];
      return config;
    },
  });
  assert.notEqual(readDestination().status, 'failed');
  assert.doesNotMatch(readDestination().error || '', /History/);
});
// Fake tracker with the wizard's op shape: complete reads, add-only writes, no removal op exists.
const tracker={conn:{id:'c',remoteUserId:'a',status:'connected',baselineComplete:true},entries:[],uncertain:[],writes:[],open:[],accept:true};
const trackerOps={
  connection:()=>tracker.conn,
  readWatched:async()=>({complete:true,entries:[...tracker.entries],uncertain:[...tracker.uncertain]}),
  readWindow:async()=>null,translator:async()=>media=>media,
  write:async(_provider,items)=>{
    tracker.writes.push(...items);
    if(tracker.accept)for(const item of items)tracker.entries.push({type:item.type,ids:item.ids});
    return items.map(item=>({key:item.key,status:'success'}));
  },
  openIntents:()=>tracker.open,ownedIntents:()=>[],settleOwnedIntent(){},
};
const trackerOptions=()=>({...options(),connectionRead:()=>tracker.conn,
  pushDeps:{handlerDeps:{ops:trackerOps,fetchMissingSeasons:async()=>({fetched:0,failed:[]})}}});
const simklDestination=()=>({provider:'simkl',kind:'tracker',label:'Simkl',connectionId:'c',accountId:'a',status:'waiting',items:[]});
test('tracker push sends only missing plays; ambiguous and pending-write items are reported, never sent; nothing is removed or re-dated',async()=>{
  Object.assign(tracker,{entries:[],uncertain:[],writes:[],open:[],accept:true});
  const destination=simklDestination();seed('running',destination);
  await plektWatches(1);await plektWatches(2);await plektWatches(3,'2021-05-17T20:30:00.000Z',{imdb:'tt3'});await plektWatches(4);
  tracker.entries.push({type:'movie',ids:{tmdb:'2'}},{type:'movie',ids:{tmdb:'3',imdb:'tt9'}},{type:'movie',ids:{tmdb:'99'}});
  tracker.open=[{type:'movie',ids:{tmdb:'4'}}];
  await runInitialDestination('job',destination,trackerOptions());
  assert.deepEqual(tracker.writes.map(item=>item.ids.tmdb),['1'],'only the missing movie is written');
  assert.equal(tracker.writes[0].watchedAt,'2021-05-17T20:30:00.000Z','Plekt\'s date is kept');
  assert.ok(tracker.entries.some(entry=>entry.ids.tmdb==='99'),'tracker-only entries are untouched');
  const items=readDestination().items;
  assert.equal(readDestination().status,'partial');
  assert.deepEqual(items.map(item=>[item.title,item.status]).sort(),[['Movie 1','completed'],['Movie 3','review'],['Movie 4','review']]);
  assert.match(items.find(item=>item.title==='Movie 3').detail,/disagree/);
  assert.match(items.find(item=>item.title==='Movie 4').detail,/already open/);
});
test('tracker push rechecks each play: a play already on the tracker or no longer watched in Plekt is not sent',async()=>{
  Object.assign(tracker,{entries:[],uncertain:[],writes:[],open:[],accept:true});
  const destination=simklDestination();seed('running',destination);
  await plektWatches(1);await plektWatches(2);
  // After the plan and before the sends: the tracker gains movie 1, and Plekt unwatches movie 2.
  const changeAfterPlan=async()=>{
    tracker.entries.push({type:'movie',ids:{tmdb:'1'}});
    await upsertPlaystateForMedia({type:'movie',title:'Movie 2',ids:{tmdb:'2'},source:'manual'},'unwatched',new Date().toISOString(),{skipInvalidate:true});
    return {name:'b'};
  };
  await runInitialDestination('job',destination,{...trackerOptions(),backup:changeAfterPlan});
  assert.deepEqual(tracker.writes,[]);
  const items=readDestination().items;
  assert.deepEqual(items.map(item=>[item.title,item.status]).sort(),[['Movie 1','completed'],['Movie 2','review']]);
});
test('an incomplete tracker read fails the destination closed and sends nothing',async()=>{
  Object.assign(tracker,{entries:[],uncertain:[],writes:[],open:[],accept:true});
  const destination=simklDestination();seed('running',destination);await plektWatches(1);
  const ops={...trackerOps,readWatched:async()=>{throw new Error('list incomplete');}};
  await runInitialDestination('job',destination,{...trackerOptions(),pushDeps:{handlerDeps:{ops,fetchMissingSeasons:async()=>({fetched:0,failed:[]})}}});
  assert.equal(readDestination().status,'failed');assert.match(readDestination().error,/could not be read completely/);assert.deepEqual(tracker.writes,[]);
});
test('replacement-account generation is rejected before planning a tracker write',async()=>{
  const destination={provider:'simkl',kind:'tracker',label:'Simkl',connectionId:'old',accountId:'a',items:[]};seed('running',destination);
  await runInitialDestination('job',destination,{...options(),connectionRead:()=>({id:'new',remoteUserId:'b',status:'connected'}),trackerPush:()=>assert.fail('replacement account')});
  assert.equal(readDestination().status,'failed');
});
test('restart preserves completed rows and turns uncertain sends into retryable interrupted rows',()=>{
  const destination=dest();destination.items=[{id:'one',title:'one',media:movie(),status:'completed'},{id:'two',title:'two',media:movie(2),status:'sending'}];seed('running',destination);
  store.recoverInitialSync();const recovered=store.readInitialSync();
  assert.equal(recovered.status,'interrupted');assert.deepEqual(recovered.destinations[0].items.map(i=>i.status),['completed','review']);
  assert.equal(recovered.destinations[0].items[1].reason, 'interrupted_send');
  assert.match(recovered.error,/restart/);
  const summary = store.initialSyncSummary();
  assert.equal(summary.remaining, 1);
  assert.equal(summary.interrupted, 1);
  assert.equal(summary.items.length, 0, 'interrupted unsent rows are destination retries, not title review');
  assert.equal(getOnboardingState().pushSync.status,'interrupted');
});

test('a finished plan with only not-in-library titles reads completed despite an old stop-early error',()=>{
  const destination={...dest(),status:'partial',counts:{already:520,planned:0},
    error:'History or sync state changed; review remaining items before sending again.',
    items:[{id:'gone',title:'gone',media:movie(),status:'review',reason:'missing_item'}]};
  store.saveInitialSync({id:'job',status:'partial',startedAt:1,destinations:[destination]});
  const summary=store.initialSyncSummary();
  assert.equal(summary.destinations[0].status,'completed');
  assert.equal(summary.destinations[0].error,'');
  assert.equal(summary.destinations[0].notInLibrary,1);
  assert.equal(summary.status,'completed');
  const unplanned={...destination,counts:undefined,items:[]};
  store.saveInitialSync({id:'job',status:'partial',startedAt:1,destinations:[{...unplanned,status:'failed'}]});
  assert.match(store.initialSyncSummary().destinations[0].error,/before anything was planned/);
});

test('reasonless tracker holds split by cause and title samples are capped per destination',()=>{
  const held=(id,detail)=>({id,title:id,media:movie(),status:'review',detail});
  const ambiguous=(id)=>({id,title:id,media:movie(),status:'review',reason:'ambiguous_identity',detail:'The match is ambiguous, so nothing was sent.'});
  const simkl={provider:'simkl',kind:'tracker',label:'Simkl',status:'partial',counts:{already:1,planned:3},
    items:[held('q','Not sent: Simkl did not accept this play: Simkl batch quota is held until the next quota reset'),
      held('z','Not sent: Simkl did not accept this play: Simkl accepted the request but recorded 0 plays (added 0)'),
      held('n','Not sent: Simkl did not accept this play: Simkl episode numbering needs review'),
      ...Array.from({length:45},(_,i)=>ambiguous(`s${i}`)),
      {id:'d',title:'d',media:movie(),status:'review',reason:'implausible_watch_date',detail:'placeholder date'}]};
  const trakt={provider:'trakt',kind:'tracker',label:'Trakt',status:'partial',counts:{already:1,planned:1},items:[ambiguous('t1')]};
  store.saveInitialSync({id:'job',status:'partial',startedAt:1,destinations:[simkl,trakt]});
  const summary=store.initialSyncSummary();
  const simklHolds=summary.holds.filter(h=>h.destination==='Simkl'&&h.reason==='review');
  assert.equal(simklHolds.length,3,'quota, not recorded and numbering stay separate groups');
  assert.equal(summary.items.filter(i=>i.destination==='Simkl').length,41);
  assert.ok(summary.items.some(i=>i.destination==='Simkl'&&i.reason==='implausible_watch_date'),'a small hold keeps its own samples');
  assert.equal(summary.items.filter(i=>i.destination==='Trakt').length,1,'a big tracker does not crowd out the other');
  assert.equal(summary.truncated,true);
});

test('the real Trakt planner and dispatcher send only a missing movie and persist the acknowledged outcome',async()=>{
  const {saveTrackerConnection}=await import('../server/src/utils/trackerConnectionRepo.js');
  const connection=saveTrackerConnection({provider:'trakt',remoteUserId:'offline',clientId:'offline',accessToken:'fake',refreshToken:'fake',accessTokenExpiresAt:Date.now()+3600_000,baselineComplete:true});
  const destination={provider:'trakt',kind:'tracker',label:'Trakt',connectionId:connection.id,accountId:'offline',status:'waiting',items:[]};
  for(const id of [1,2])db.prepare("INSERT INTO watch_history(id,title,media_type,watched_at,source,tmdb_id,sync_action,media_key,created_at,updated_at) VALUES(?,?,'movie','2021-05-17T20:30:00Z','plex',?,'watched',?,?,?)")
    .run(`movie-${id}`,`Movie ${id}`,String(id),`movie:tmdb:${id}`,Date.now(),Date.now());
  saveOnboardingState({backgroundImports:{trackers:{trakt:{status:'complete',enabled:true}}}});seed('waiting',destination);
  const previous=globalThis.fetch,writes=[];
  globalThis.fetch=async(url,init={})=>{
    const u=new URL(url);assert.equal(u.hostname,'api.trakt.tv');
    if(init.method==='POST') {
      assert.equal(u.pathname,'/sync/history');writes.push(JSON.parse(init.body));
      const {listWatchBackups}=await import('../server/src/utils/watchHistoryBackups.js');assert.ok(listWatchBackups().length);
      return Response.json({added:{movies:1},not_found:{movies:[],shows:[],episodes:[]}});
    }
    const watched=[{last_watched_at:'2021-05-17T20:30:00Z',movie:{title:'Movie 1',ids:{tmdb:1}}},...(writes.length?[{last_watched_at:'2021-05-17T20:30:00Z',movie:{title:'Movie 2',ids:{tmdb:2}}}]:[])];
    if(u.pathname==='/sync/watched/movies')return Response.json(watched,{headers:{'x-pagination-page-count':'1'}});
    if(u.pathname==='/sync/watched/shows')return Response.json([],{headers:{'x-pagination-page-count':'1'}});
    return Response.json([{type:'movie',movie:{title:'Movie 2',ids:{trakt:2,tmdb:2}}}]);
  };
  try {
    assert.equal(await runInitialSync('job'),true);
    assert.equal(writes.length,1);assert.deepEqual(writes[0].movies.map(m=>m.ids.tmdb),[2]);
    assert.equal(store.readInitialSync().status,'completed',JSON.stringify(store.readInitialSync()));
    assert.equal(store.initialSyncSummary().remaining,0);assert.equal(readDestination().items.length,1);
  } finally {globalThis.fetch=previous;}
});

test('missing tracker item outcomes stay held rather than being reported completed',async()=>{
  Object.assign(tracker,{entries:[],uncertain:[],writes:[],open:[],accept:false});
  const destination=simklDestination();seed('running',destination);await plektWatches(1);
  await runInitialDestination('job',destination,trackerOptions());
  assert.equal(tracker.writes.length,1,'the tracker accepted the request but never shows the play');
  assert.equal(readDestination().status,'partial');assert.equal(readDestination().items[0].status,'review');
  assert.match(readDestination().items[0].detail,/did not show this play/);
});

test('backup round-trip keeps confirmed items and quarantines unfinished items and active headers',async()=>{
  const {exportCollectionPage,importCollectionBatch}=await import('../server/src/utils/backup.js');
  const destination=dest();destination.items=[{id:'done',media:movie(),status:'completed'},{id:'uncertain',media:movie(2),status:'sending'}];seed('running',destination);
  const items=exportCollectionPage('initialSyncItems').documents;
  const settings=exportCollectionPage('settings').documents.filter(row=>['initial-outward-sync','onboarding'].includes(row.id));
  importCollectionBatch('initialSyncItems',items,{reset:true});
  importCollectionBatch('settings',settings,{reset:true});
  assert.equal(store.readInitialSync().status,'interrupted');
  assert.deepEqual(readDestination().items.map(item=>item.status),['completed','review']);
  assert.equal(getOnboardingState().pushSync.status,'interrupted');
  assert.equal(await runInitialSync('job'),false);
});

test('Continue sending reruns one settled destination in place and settles the job again',async()=>{
  const destination={...dest(),key:'server:emby-1',kind:'server',connectionId:'emby-1',status:'partial'};
  destination.items=[{id:'one',title:'one',media:movie(),status:'review',reason:'interrupted_send',detail:'Not sent yet. Recheck this destination to continue.'}];
  store.saveInitialSync({id:'job',status:'partial',startedAt:1,destinations:[destination]});
  assert.throws(()=>resendInitialDestination('server:other'),error=>error.status===404);
  assert.throws(()=>resendInitialDestination('server:emby-1',{syncActive:()=>true}),error=>error.status===409);
  const ran=[];
  const {done}=resendInitialDestination('server:emby-1',{run:async(id,target)=>{
    ran.push([id,target.key,store.readInitialSyncHeader().status]);
    store.replaceInitialSyncItems(id,'server:emby-1',[{id:'one',title:'one',status:'completed'}]);
    store.patchInitialSync(id,job=>({destinations:job.destinations.map(d=>({...d,status:'completed'}))}));
  }});
  assert.equal(store.readInitialSyncHeader().status,'running');
  assert.throws(()=>resendInitialDestination('server:emby-1'),error=>error.status===409,'a running job is never resent twice');
  await done;
  assert.deepEqual(ran,[['job','server:emby-1','running']]);
  assert.equal(store.readInitialSyncHeader().status,'completed');
  assert.equal(store.initialSyncSummary().interrupted,0);
});

test('setup imports save to Plekt only until the first transfer starts; nothing rechecks afterwards',()=>{
  const open={runState:'in_progress',initialSyncEligible:true};
  assert.equal(setupImportIsPlektOnly(open,null),true,'no transfer yet: Continue sends it later');
  assert.equal(setupImportIsPlektOnly(open,{id:'job',status:'waiting'}),true);
  assert.equal(setupImportIsPlektOnly(open,{id:'job',status:'interrupted'}),true,'Continue re-arms an interrupted transfer');
  for(const status of ['planning','running','partial','completed']) {
    assert.equal(setupImportIsPlektOnly(open,{id:'job',status}),false,`${status}: a later import keeps its live sends`);
  }
  assert.equal(setupImportIsPlektOnly({runState:'in_progress',initialSyncEligible:false},null),false);
  assert.equal(setupImportIsPlektOnly({runState:'completed',initialSyncEligible:true},{id:'job',status:'partial'}),false);
});

test('Continue can only start the first transfer once every chosen import is in',()=>{
  const imports=(servers={},trackers={},oneTime={})=>({backgroundImports:{servers,trackers,oneTime}});
  assert.equal(store.setupImportsSettled(imports({plex:{enabled:true,status:'complete'}},{trakt:{enabled:true,status:'complete'}})),true);
  assert.equal(store.setupImportsSettled(imports({},{trakt:{enabled:true,status:'importing'}})),false);
  assert.equal(store.setupImportsSettled(imports({},{simkl:{enabled:true,status:'cancelled'}})),false,'interrupted by a restart');
  assert.equal(store.setupImportsSettled(imports({},{simkl:{enabled:false,status:'cancelled'}})),true,'skipped');
  assert.equal(store.setupImportsSettled(imports({plex:{enabled:true,status:'failed'}})),false);
  assert.equal(store.setupImportsSettled(imports({},{},{t:{enabled:true,status:'failed'}})),false);
});

test('scheduled sync stays held until initial sync is complete',()=>{
  assert.equal(store.initialSyncHoldsScheduledSync(null),false);
  assert.equal(store.initialSyncHoldsScheduledSync({status:'completed'}),false);
  assert.equal(store.initialSyncHoldsScheduledSync({status:'skipped'}),false);
  for (const status of ['waiting','planning','running','waiting_quota','interrupted','partial','failed']) {
    assert.equal(store.initialSyncHoldsScheduledSync({status}),true,status);
  }
  seed('partial');
  assert.equal(store.initialSyncHoldsScheduledSync(),true);
  store.patchInitialSync('job',{status:'completed',completedAt:2});
  assert.equal(store.initialSyncHoldsScheduledSync(),false);
});
