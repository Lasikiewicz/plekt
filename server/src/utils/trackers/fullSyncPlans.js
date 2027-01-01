import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { db, parseJson } from '../../db.js';
import { batches, runInSlices, runToEnd } from '../eventLoop.js';
import { trackerMediaIdentityKeys } from './traktClient.js';
import { simklHistoryPayload } from './simklClient.js';
import { SIMKL_FULL_SYNC_NORMAL_POLICY, estimateSimklFullSync } from './simklFullSyncPolicy.js';
import { simklEpisodeOrderIdentity } from './simklEpisodeOrder.js';

export const TRACKER_PREVIEW_TTL_MS=60*60_000;
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const keys=media=>trackerMediaIdentityKeys(media);
const overlaps=(a,b)=>keys(a).some(k=>keys(b).includes(k));
const contradictory=(a,b)=>overlaps(a,b)&&Object.keys(a.ids||{}).some(p=>a.ids[p]&&b.ids?.[p]&&String(a.ids[p]).toLowerCase()!==String(b.ids[p]).toLowerCase());
const stamp=value=>typeof value==='number'?value:Date.parse(value);
const iso=value=>Number.isFinite(stamp(value))&&stamp(value)>1000?new Date(stamp(value)).toISOString():null;

// The canonical JSON of every item, in locale order. A comparison lists a whole
// library, so each item is written once and the sort is a merge of short runs:
// the same order as one stable Array.sort, with places to pause.
function* sortedJsonSteps(items) {
  let runs=[];
  for(const batch of batches([...items])) {
    runs.push(batch.map(item=>JSON.stringify(canonical(item))).sort((a,b)=>a.localeCompare(b)));
    yield;
  }
  while(runs.length>1) {
    const merged=[];
    for(let at=0;at<runs.length;at+=2) {
      const left=runs[at],right=runs[at+1]||[],out=[];
      for(let l=0,r=0;l<left.length||r<right.length;) {
        out.push(r>=right.length||(l<left.length&&left[l].localeCompare(right[r])<=0)?left[l++]:right[r++]);
        if(out.length%1024===0)yield;
      }
      merged.push(out);yield;
    }
    runs=merged;
  }
  return runs[0]||[];
}

// Resolve aliases once per collection instead of rebuilding every item's keys
// for every pair in a library-wide comparison. Preserve source order when an
// item has several matching aliases.
function* identityLookupSteps(items, mediaOf=item=>item) {
  const index=new Map();
  for(const [position,item] of items.entries()) {
    for(const key of keys(mediaOf(item))) {
      if(!index.has(key))index.set(key,[]);
      index.get(key).push(position);
    }
    if(position%256===255)yield;
  }
  return media=>[...new Set(keys(media).flatMap(key=>index.get(key)||[]))].sort((a,b)=>a-b).map(position=>items[position]);
}

// Explicitly identify conflicting aliases rather than dropping an inconvenient
// ID or letting one bad title make an otherwise valid batch fail after claiming.
function conflictingAliases(items) {
  const held=new Set(),index=new Map();
  for(const media of items) {
    const type=media.type||media.mediaType,ids=media.ids||{};
    for(const [provider,id] of Object.entries(ids)) {
      if(!id||Number(id)===0)continue;
      const key=`${type}:${provider}:${String(id).toLowerCase()}`,previous=index.get(key)||[];
      for(const other of previous)if(Object.keys(ids).some(p=>ids[p]&&other.ids?.[p]&&String(ids[p]).toLowerCase()!==String(other.ids[p]).toLowerCase())) {
        held.add(media);held.add(other);
      }
      previous.push(media);index.set(key,previous);
    }
  }
  return held;
}

const idKeys=media=>Object.entries(media?.ids||{}).filter(([,id])=>id&&Number(id)!==0).map(([p,id])=>`${p}:${String(id).toLowerCase()}`);

// A tracker review observation can mean the tracker already counts the item
// watched without a usable date (a rating's implied watch, or a show with no
// episode detail). Sending over it would rewrite that state, so hold the send:
// movies by identity, show coverage reviews for the whole show, episode
// mapping reviews for that episode only.
function reviewHoldLookup(review) {
  const ids=idKeys;
  const movies=new Set(),shows=new Set(),episodes=new Set();
  for(const entry of review) {
    const media=entry?.media;if(!media)continue;
    if((media.type||media.mediaType)==='movie')ids(media).forEach(key=>movies.add(key));
    else if(entry.season!=null&&entry.episode!=null)ids(media).forEach(key=>episodes.add(`${key}:${entry.season}:${entry.episode}`));
    else ids(media).forEach(key=>shows.add(key));
  }
  return media=>(media.type||media.mediaType)==='movie'?ids(media).some(key=>movies.has(key))
    :ids(media).some(key=>shows.has(key)||episodes.has(`${key}:${media.season}:${media.episode}`));
}

// Simkl files an episode dated before a show's newest watched episode into a
// separate past watch-through, not the show's progress (live, 23 October), so
// such a send is held rather than landing outside progress and re-sending.
function simklProgressLookup(remote) {
  const latest=new Map();
  for(const {media,remoteWatchedAt} of remote) {
    if((media?.type||media?.mediaType)!=='episode'||!iso(remoteWatchedAt))continue;
    for(const key of idKeys(media))latest.set(key,Math.max(latest.get(key)??0,stamp(remoteWatchedAt)));
  }
  return media=>(media.type||media.mediaType)==='episode'&&Boolean(iso(media.watched_at))&&idKeys(media).some(key=>latest.get(key)>stamp(media.watched_at));
}

export const buildTrackerFullSyncItems=(...args)=>runToEnd(trackerFullSyncItemSteps(...args));

function* trackerFullSyncItemSteps(provider,local,remote,{pushSupported=true,review=[],lan={},lanTargets=[],syncEnabled=true,writeHolds=[]}={}) {
  const rows=[],remoteMedia=remote.map(r=>r.media),reviewHeld=reviewHoldLookup(review),olderThanProgress=provider==='simkl'?simklProgressLookup(remote):()=>false;
  const remoteMatches=yield* identityLookupSteps(remote,item=>item.media),localMatches=yield* identityLookupSteps(local),holdMatches=yield* identityLookupSteps(writeHolds,item=>item.media);
  const lanMatches={};
  for(const target of lanTargets)lanMatches[target]=yield* identityLookupSteps(lan[target]||[]);
  const conflicts=provider==='simkl'?conflictingAliases([...local,...remoteMedia]):new Set();
  const append=(media,side,operation,watchedAt,reason='',existingWatchedAt=null)=>{
    const row={side,operation,title:media.title||'Untitled item',showTitle:media.showTitle||media.show_title||'',
      type:media.type||media.mediaType,season:media.season??null,episode:media.episode??null,
      watchedAt:iso(watchedAt),existingWatchedAt:iso(existingWatchedAt),reason,
      selectable:operation==='add',media};
    row.id=hash([side,operation,keys(media).sort(),row.watchedAt,reason]);rows.push(row);
  };
  let visited=0;
  for(const media of local) {
    if(++visited%256===0)yield;
    if (provider === 'simkl' && (media.simklOrderActivityId || simklEpisodeOrderIdentity(media)) && !media.simklOrderMatch) {
      append(media,'tracker','skip',media.watched_at,'Plekt could not verify this episode on Simkl. Review its episode match.');
      continue;
    }
    const matches=remoteMatches(media);
    const heldWrite=holdMatches(media)[0];
    if(heldWrite) {append(media,'tracker','skip',media.watched_at,heldWrite.status==='settled'?'Recent delivery is waiting for remote state to settle':`An existing watched write is ${heldWrite.status}; resolve it in Sync Attention`);continue;}
    if(conflicts.has(media)) {append(media,'tracker','skip',media.watched_at,'Conflicting provider identifiers need review');continue;}
    if(!keys(media).length) {append(media,'tracker','skip',media.watched_at,'No supported provider identifiers');continue;}
    if(matches.length) {
      const existing=matches[0].remoteWatchedAt;
      if(iso(media.watched_at)&&iso(existing)&&stamp(media.watched_at)!==stamp(existing))append(media,'tracker','date_difference',media.watched_at,'Existing watched date is preserved by add-only sync',existing);
      else if (media.simklOrderActivityId) append(media,'tracker','skip',media.watched_at,'Already watched on Simkl',existing);
      continue;
    }
    if(reviewHeld(media)) {append(media,'tracker','skip',media.watched_at,'The tracker may already count this watched; resolve its review in Sync Attention');continue;}
    if(olderThanProgress(media)) {append(media,'tracker','skip',media.watched_at,'Simkl has newer progress on this show and would file this older episode as a past watch-through');continue;}
    if(!pushSupported) {append(media,'tracker','skip',media.watched_at,'Sending to this tracker is not supported');continue;}
    if(!syncEnabled) {append(media,'tracker','skip',media.watched_at,'Watched synchronization is disabled');continue;}
    if(!iso(media.watched_at)) {append(media,'tracker','skip',null,'No observed watch date');continue;}
    if(provider==='simkl')try {simklHistoryPayload(media);}catch(error) {append(media,'tracker','skip',media.watched_at,error.message);continue;}
    append(media,'tracker','add',media.watched_at);
  }
  for(const entry of remote) {
    if(++visited%256===0)yield;
    const {media,remoteWatchedAt}=entry;
    if(conflicts.has(media)) {append(media,'plekt','skip',remoteWatchedAt,'Conflicting provider identifiers need review');continue;}
    if(localMatches(media).length)continue;
    if(!keys(media).length||!iso(remoteWatchedAt)) {append(media,'plekt','skip',remoteWatchedAt,'Missing verified identity or observed watch date');continue;}
    append(media,'plekt','add',remoteWatchedAt);
    const imported=rows.at(-1),missing=[];
    for(const target of lanTargets) {
      const matches=lanMatches[target](media);
      if(matches.some(item=>contradictory(item,media)))append(media,target,'skip',remoteWatchedAt,`Conflicting identifiers on ${target}; no update planned`);
      else if(!matches.length)missing.push(target);
      else if(iso(matches[0].watched_at)&&iso(matches[0].watched_at)!==iso(remoteWatchedAt))append(media,target,'date_difference',remoteWatchedAt,`Existing ${target} watched date is preserved`,matches[0].watched_at);
    }
    imported.destinations=['plekt',...missing];imported.targets=missing;
    if(missing.includes('plex'))imported.notes=['Plex records watched time using its server clock; the historical date cannot be set'];
  }
  for(const entry of review)if(entry.media)append(entry.media,'plekt','skip',entry.watchedAt,entry.reason||'Tracker observation requires review');
  const accepted=new Set();
  for(const row of rows.filter(r=>r.selectable)) {
    if(++visited%256===0)yield;
    const aliases=keys(row.media).map(key=>`${row.side}:${key}`);
    if(aliases.some(key=>accepted.has(key))) {
      row.operation='skip';row.selectable=false;row.reason='Duplicate identity represented by another preview item';
      row.id=hash([row.side,row.operation,keys(row.media).sort(),row.watchedAt,row.reason]);
    } else aliases.forEach(key=>accepted.add(key));
  }
  // Identical aliases can appear more than once in stored snapshots.
  return [...new Map(rows.map(row=>[row.id,row])).values()];
}

// The digest of hash({connection,identityGuard,lan,local,localGuard,remote,review,writeHolds}),
// fed in pieces: as one string, a large library held the event loop for seconds.
function* fingerprintSteps(state) {
  const digest=crypto.createHash('sha256');
  const lists={local:state.local,remote:state.remote,review:state.review||[],writeHolds:state.writeHolds||[]};
  function* list(items) {
    digest.update('[');
    let first=true;
    for(const batch of batches(yield* sortedJsonSteps(items),1024)) {digest.update((first?'':',')+batch.join(','));first=false;yield;}
    digest.update(']');
  }
  let first=true;
  const name=key=>{digest.update(`${first?'':','}${JSON.stringify(key)}:`);first=false;};
  digest.update('{');
  for(const key of ['connection','identityGuard','lan','local','localGuard','remote','review','writeHolds']) {
    if(key==='lan') {
      name(key);digest.update('{');first=true;
      for(const target of Object.keys(state.lan||{}).sort()) {name(target);yield* list(state.lan[target]);}
      digest.update('}');first=false;
    } else if(lists[key]) {name(key);yield* list(lists[key]);}
    else if(state[key]!==undefined) {name(key);digest.update(JSON.stringify(canonical(state[key])));}
  }
  digest.update('}');
  return digest.digest('hex');
}
export const trackerFullSyncFingerprint=state=>runToEnd(fingerprintSteps(state));
export const trackerFullSyncFingerprintInSlices=state=>runInSlices(fingerprintSteps(state));

const planRowId=provider=>`tracker-full-sync-plan:${provider}`;
// Plans read here, with the stored value each came from.
const storedAs=new WeakMap();

// `beforeStore` runs in the same turn as the write, after the long work.
export async function storeTrackerFullSyncPlan(provider,state,{pushSupported=true,outboundOnly=false,beforeStore=()=>{}}={}) {
  const items=(await runInSlices(trackerFullSyncItemSteps(provider,state.local,state.remote,{pushSupported,review:state.review,lan:state.lan,lanTargets:state.lanTargets,syncEnabled:state.syncEnabled,writeHolds:state.writeHolds})))
    .filter(row => !(state.activityGroupKey || state.period) || row.side === 'tracker');
  const id=crypto.randomUUID(),createdAt=Date.now(),expiresAt=createdAt+TRACKER_PREVIEW_TTL_MS;
  const publicItems=items.map(({media,...row})=>row);
  const counts={add:items.filter(r=>r.operation==='add').length,update:0,remove:0,dateDifferences:items.filter(r=>r.operation==='date_difference').length,skip:items.filter(r=>r.operation!=='add').length};
  const sends=items.filter(r=>r.side==='tracker'&&r.selectable).length;
  const preview={id,createdAt,expiresAt,items:publicItems,counts,requestEstimate:{batchRequests:provider==='simkl'?4*Math.ceil(sends/100):null,verificationMaxRequests:provider==='simkl'?18:null,remainingQuota:state.quotaRemaining??null,
    // Unknown allowance stays unknown in the estimate; it is never assumed.
    ...(provider==='simkl'?{pacing:estimateSimklFullSync(sends,{quotaLimit:state.quotaLimit,quotaRemaining:state.quotaRemaining,policy:SIMKL_FULL_SYNC_NORMAL_POLICY})}:{})}};
  const plan={id,provider,createdAt,expiresAt,status:'ready',fingerprint:await trackerFullSyncFingerprintInSlices(state),connection:state.connection,items,preview,outboundOnly,activityGroupKey:state.activityGroupKey,period:state.period||null};
  const data=await compressedPlan(plan);
  beforeStore();
  db.prepare('INSERT INTO settings(id,data,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
    .run(planRowId(provider),data,createdAt);
  return plan;
}

// Stored without the preview's own item list: it repeats `items` and only the page reads it.
async function compressedPlan({items,preview,...plan}) {
  const parts=await runInSlices((function*() {
    const written=[];
    for(const batch of batches(items)) {written.push(batch.map(row=>JSON.stringify(row)).join(','));yield;}
    return written;
  })());
  const { items:_shown, ...summary }=preview;
  const rest=JSON.stringify({...plan,preview:summary});
  return promisify(gzip)(`${rest.slice(0,-1)},"items":[${parts.join(',')}]}`,{level:6});
}

export function readTrackerFullSyncPlan(provider,id) {
  const row=db.prepare('SELECT data FROM settings WHERE id=?').get(planRowId(provider));
  const plan=parseJson(row?.data,null);
  if(!plan||plan.id!==id||plan.status!=='ready')throw Object.assign(new Error('Build a new full-sync preview before applying'),{code:'FULL_SYNC_PREVIEW_REQUIRED',status:409});
  assertPlanCurrent(plan);
  storedAs.set(plan,row.data);
  return plan;
}

function assertPlanCurrent(plan) {
  if(plan.expiresAt<=Date.now())throw Object.assign(new Error('This preview expired; build a new preview'),{code:'FULL_SYNC_PLAN_EXPIRED',status:409});
}

// `read` is the plan the caller already holds from readTrackerFullSyncPlan. While
// the stored value is still that one, it need not be unpacked again. A claimed
// plan can never be read again, so its items are not kept.
export function claimTrackerFullSyncPlan(provider,id,read=null) {
  return db.transaction(()=>{
    const data=read?.id===id&&storedAs.get(read),stored=data&&db.prepare('SELECT data FROM settings WHERE id=?').get(planRowId(provider))?.data;
    const same=Boolean(stored)&&(Buffer.isBuffer(data)&&Buffer.isBuffer(stored)?data.equals(stored):data===stored);
    if(same)assertPlanCurrent(read);
    const {items:_items,preview:_preview,...plan}=same?read:readTrackerFullSyncPlan(provider,id);
    plan.status='applying';
    db.prepare('UPDATE settings SET data=?,updated_at=? WHERE id=?').run(JSON.stringify(plan),Date.now(),planRowId(provider));
    return plan;
  }).immediate();
}
