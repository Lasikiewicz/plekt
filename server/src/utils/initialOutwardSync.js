import { migrationReview, confirmedTargets } from "./migrationReview.js";
import { destinationChange, destinationKeyOf, mediaRevision, writable, writableSiloConnections } from "./initialSyncDestinationReview.js";
import { createHash, randomUUID } from 'node:crypto';
import { loadMediaConfig, loadRuntimeState, activeSyncOperation, isAuthoritativeRestoreActive } from './configStore.js';
import { getOnboardingState } from './onboardingStore.js';
import { readInitialSync, readInitialSyncHeader, saveInitialSync, patchInitialSync, initialImportsPending, initialImportsCompleted, replaceInitialSyncItems, updateInitialSyncItems, finalizeInitialSync, settleDestination } from './initialSyncStore.js';
import { configuredSyncServers } from './forceSyncPlanner.js';
import { watchedPlayedSyncEnabled } from './syncFlags.js';
import { listTrackerConnections, getTrackerConnection } from './trackerConnectionRepo.js';
import { trackerProviderIds } from './trackers/registry.js';
import { localWatchedItems } from './trackers/fullSync.js';
import { runInitialServerPush } from './initialSyncServerPush.js';
import { runInitialTrackerPush } from './initialSyncTrackerPush.js';
import { createLoopStore } from './loopStore.js';
import { createWatchHistoryBackup, verifyWatchBackup } from './watchHistoryBackups.js';

const labels={plex:'Plex',emby:'Emby',jellyfin:'Jellyfin',silo:'Silo',trakt:'Trakt',simkl:'Simkl'};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active=new Map();

export function initialSyncDestinations(config,connections) {
  if(!watchedPlayedSyncEnabled())return [];
  return [
    ...configuredSyncServers(config).filter(provider=>writable(config,provider)).map(provider=>({provider,kind:'server',revision:mediaRevision(config,provider)})),
    ...connections.filter(c=>c.status==='connected'&&trackerProviderIds().includes(c.provider)).map(c=>({provider:c.provider,kind:'tracker',connectionId:c.id,accountId:c.remoteUserId})),
  ].map(destination=>({...destination,label:labels[destination.provider]||destination.provider,status:'waiting',items:[]}));
}

// Called only by the wizard's explicit Continue on Import & sync. Existing installs
// and later Settings connections never arm this job. No work is inferred from history.
export async function armInitialSync({launch=true, revision, excluded, requireReview=false}={}) {
  const state=getOnboardingState();
  if(state.runState!=='in_progress'||!state.initialSyncEligible)return null;
  const config=await loadMediaConfig();
  const latest=getOnboardingState();
  if(latest.runState!=='in_progress'||!latest.initialSyncEligible)return null;
  const existing=readInitialSyncHeader();
  if(existing&&!requireReview)return existing;
  const saved=latest.acknowledgements?.migration?.excluded;
  if(requireReview && saved && (!Array.isArray(excluded) || saved.length!==excluded.length || saved.some(key=>!excluded.includes(key)))) {
    throw new Error('Destination exclusions changed. Refresh setup and review your choices again.');
  }
  const destinations=requireReview ? confirmedTargets(migrationReview(config), revision, excluded) : initialSyncDestinations(config,listTrackerConnections());
  const confirmation = requireReview ? digest([revision, destinations.map(d=>d.key)]) : null;
  if(existing && existing.status!=='interrupted') {
    if(existing.confirmation===confirmation)return readInitialSync();
    if(existing.status!=='waiting')throw new Error('Initial sync already started. Review its results in Sync tools before making another transfer.');
  }
  // A replacement gets a fresh id. An old poll cannot run the superseded list.
  const job=saveInitialSync({id:randomUUID(),status:'waiting',startedAt:Date.now(),completedAt:null,
    destinations,confirmation,excluded:Array.isArray(excluded)?excluded:[],error:''});
  if(launch)launchInitialSync(job.id);
  return job;
}

function updateDestination(id,provider,patch) {
  return patchInitialSync(id,job=>({destinations:job.destinations.map(destination=>{
    if((destination.key || destination.provider)!==provider)return destination;
    const next=typeof patch==='function'?patch(destination):patch;
    if(next.items)replaceInitialSyncItems(id,provider,next.items);
    return {...destination,...next};
  })}));
}

export async function runInitialDestination(id,destination,{
  configRead=loadMediaConfig,connectionRead=getTrackerConnection,
  trackerPush=runInitialTrackerPush,serverPush=runInitialServerPush,pushDeps={},
  backup=createWatchHistoryBackup,verifyBackup=verifyWatchBackup,loopStore=createLoopStore,
}={}) {
  const provider=destination.provider;
  const key=destination.key || provider;
  // Per-item state tokens already catch Plekt unwatches/edits for a planned send.
  // A whole-history digest here aborted overnight runs when unrelated watches arrived
  // (plugins, tracker checks) and dumped thousands of identical "review" rows.
  const lease=()=>{
    const job=readInitialSyncHeader();
    if(job?.id!==id||job.status!=='running'||isAuthoritativeRestoreActive()||!watchedPlayedSyncEnabled()) {
      throw new Error('Initial sync stopped for this destination. Recheck it to continue sending remaining watches.');
    }
  };
  const current=async()=>{
    lease();
    const config=await configRead();
    const latest=readInitialSyncHeader();
    if(latest?.id!==id||latest.status!=='running'||isAuthoritativeRestoreActive()||!watchedPlayedSyncEnabled()) {
      throw new Error('Initial sync stopped while preparing this destination. Recheck it to continue.');
    }
    if(destinationChange(config,destination,{connectionRead})) {
      throw new Error(destination.kind==='tracker'?'Tracker connection changed; remaining items were not sent.'
        :destination.key?'Server, account, role or libraries changed. Review this destination again.'
          :'Media-server connection or sync policy changed; remaining items were not sent.');
    }
    return config;
  };
  // A retry of a server that fails before it sends anything puts the earlier result back: its rows are replaced as
  // soon as the new plan is ready, before the backup and the first write.
  const before=destination.kind==='tracker'?null:readInitialSync()?.destinations?.find(entry=>destinationKeyOf(entry)===key);
  const addedBefore=(before?.items||[]).filter(item=>item.status==='completed'&&!item.detail);
  const earlier=(before?.counts?.earlier||0)+addedBefore.length;
  const earlierDatesNotKept=(before?.counts?.earlierDatesNotKept||0)+addedBefore.filter(item=>item.reason==='date_not_kept').length;
  const withEarlier=counts=>earlier?{...counts,already:Math.max(0,(counts.already||0)-earlier),earlier,earlierDatesNotKept}:counts;
  let sending=false;
  try {
    // A new run starts clean: an error from an earlier attempt must not keep a finished destination "partial".
    updateDestination(id,key,{status:'planning',error:'',retryError:''});
    const config=await current();
    // Both branches use the Full Sync wizard's planners and handlers (recheck, write, readback); this job only
    // supplies its own guard, row storage and the pre-send backup.
    const common={current,lease,updateItems:outcomes=>{sending||=outcomes.some(item=>item.status==='sending');updateInitialSyncItems(id,key,outcomes);},
      setItems:(items,counts)=>updateDestination(id,key,{status:"running",items,counts:withEarlier(counts)}),
      backup:async()=>{const snapshot=await backup({reason:'pre-initial-sync',mirrorRemote:false});verifyBackup(snapshot.name);}};
    if(destination.kind==='tracker') {
      await trackerPush({provider,...common,deps:pushDeps});
    } else {
      const scopedIds=destination.key?[destination.connectionId]:provider==='silo'?writableSiloConnections(config).map(conn=>conn.connectionId):[];
      await serverPush({config,provider,connectionIds:scopedIds.length?scopedIds:null,...common,keepPositions:true,loopStore:loopStore(),deps:pushDeps});
    }
    updateDestination(id,key,d=>{
      const status=d.items.some(item=>item.status!=='completed')?'partial':'completed';
      return {status:settleDestination(id,{...d,status,error:''}).status,error:''};
    });
  } catch(error) {
    if(before?.counts&&!sending) {
      updateDestination(id,key,{status:before.status,error:before.error||'',counts:before.counts,items:before.items,retryError:String(error.message||error).slice(0,300)});
      return;
    }
    // Header rows omit items; check the item table so planned holds stay partial.
    const planned = readInitialSync()?.destinations?.find((entry) => (entry.key || entry.provider) === key)?.items || [];
    updateDestination(id, key, {
      status: planned.length ? "partial" : "failed",
      error: String(error.message || error).slice(0, 300),
    });
  }
}

export async function runInitialSync(id,{runTarget=runInitialDestination}={}) {
  const runtime=await loadRuntimeState();
  const job=readInitialSync();
  if(job?.id!==id||job.status!=='waiting')return false;
  if(initialImportsPending()||isAuthoritativeRestoreActive()||activeSyncOperation(runtime))return false;
  patchInitialSync(id,{status:'running'});
  if(initialImportsCompleted()&&localWatchedItems().length)await Promise.all(job.destinations.map(destination=>runTarget(id,destination)));
  // A paced destination keeps the job open until its run finishes.
  finalizeInitialSync(id);
  return true;
}

// One destination of a job that is not sending, or the reason it cannot be changed now.
const SETTLED_DESTINATION=new Set(['waiting','completed','partial','failed','interrupted','cancelled','skipped']);

function idleDestination(key,syncActive) {
  const job=readInitialSyncHeader();
  const fail=(status,message)=>Object.assign(new Error(message),{status});
  if(!job)throw fail(404,'No initial sync to continue.');
  if(['waiting','planning','running'].includes(job.status))throw fail(409,'The first transfer is still running.');
  const destination=job.destinations.find(entry=>(entry.key||entry.provider)===key);
  if(!destination)throw fail(404,'This destination is not part of the first transfer.');
  if(!SETTLED_DESTINATION.has(destination.status)||destination.pacedRunId&&destination.status!=='completed')throw fail(409,'This destination is still sending.');
  if(isAuthoritativeRestoreActive()||syncActive())throw fail(409,'Another sync is running. Try again when it finishes.');
  return {job,destination};
}
const conflict=message=>Object.assign(new Error(message),{status:409});
const reopen=(id,key,patch={})=>patchInitialSync(id,job=>({status:'running',completedAt:null,error:'',
  destinations:job.destinations.map(destination=>destinationKeyOf(destination)===key?{...destination,...patch}:destination)}));

// Setup's Continue sending / Recheck: run one destination of the existing job
// again, in the background. It re-plans add-only against the destination, so
// watches sent earlier read back as already there and only the rest are sent.
// `confirm` is the revision of the changed connection the person was shown: it becomes the approved one.
export function resendInitialDestination(key,{run=runInitialDestination,syncActive=()=>false,config=null,confirm='',connectionRead}={}) {
  const {job,destination}=idleDestination(key,syncActive);
  const change=config?destinationChange(config,destination,{connectionRead}):null;
  if(change) {
    if(!confirm)throw conflict(`${destination.label||destination.provider} changed after the first sync started. Open Initial sync to confirm it again or leave it out.`);
    if(change.state==='removed')throw conflict('This connection is no longer there. Leave it out to continue.');
    if(change.state==='blocked')throw conflict(`This server cannot receive watches yet. ${change.reason}`);
    if(change.revision!==confirm)throw conflict('The connection changed again. Check it once more, then confirm.');
  }
  const approved={...destination,...(change?.patch||{}),leftOut:false};
  reopen(job.id,key,{...(change?.patch||{}),leftOut:false});
  const done=Promise.resolve()
    .then(()=>run(job.id,approved))
    .catch(()=>{})
    .finally(()=>finalizeInitialSync(job.id));
  return {id:job.id,key,done};
}

// Leaves a connection that changed or was removed out of the first sync. Nothing is sent to it; its rows are kept,
// so titles held for a tracker stay out of that tracker (initialSyncHeldGate.js).
export function leaveOutInitialDestination(key,{syncActive=()=>false,config,connectionRead}={}) {
  const {job,destination}=idleDestination(key,syncActive);
  const change=destinationChange(config,destination,{connectionRead});
  if(!change)throw conflict('This connection has not changed. Recheck it instead.');
  if(destination.kind==='tracker'&&change.state!=='removed')throw conflict('This tracker is connected. Confirm it again instead.');
  reopen(job.id,key,{status:'skipped',leftOut:true,error:''});
  return finalizeInitialSync(job.id);
}

function launchInitialSync(id) {
  if(active.has(id))return;
  const poll=async()=>{
    try {
      if(readInitialSync()?.id!==id||readInitialSync()?.status!=='waiting'||await runInitialSync(id)) {active.delete(id);return;}
      const timer=setTimeout(poll,2000);timer.unref?.();active.set(id,timer);
    } catch(error) {
      patchInitialSync(id,{status:'failed',error:String(error.message||error).slice(0,300),completedAt:Date.now()});active.delete(id);
    }
  };
  active.set(id,true);queueMicrotask(poll);
}
