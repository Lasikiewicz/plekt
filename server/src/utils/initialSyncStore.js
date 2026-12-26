import { managedMoveLeftOut } from './managedProfilePause.js';
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getOnboardingState, saveOnboardingState } from './onboardingStore.js';
import { leftOutTitleReason, listLeftOutTitles } from './leftOutTitles.js';

const ID='initial-outward-sync';
// A title left part watched on a server (keptPositions.js).
export const POSITION_KEPT='in_progress_on_server';
// Same statuses the sidebar chip shows: until these clear, scheduled sync stays held.
export const INITIAL_SYNC_HOLDING_STATUSES = new Set([
  'waiting', 'planning', 'running', 'waiting_quota', 'interrupted', 'partial', 'failed',
]);
// Destinations in these states still need the media apps' own transfer settled before normal syncing can resume.
const SERVER_BLOCKING_STATUSES = new Set(['waiting', 'planning', 'running', 'queued', 'waiting_quota', 'interrupted', 'partial', 'failed']);
// Titles the destination's libraries do not have are information, not a problem.
const NOT_IN_LIBRARY_REASONS = new Set(['missing_item', 'server_item_missing']);
const isNotInLibrary = (item) => NOT_IN_LIBRARY_REASONS.has(String(item?.reason || '').toLowerCase());
const isInterrupted = (item) => item?.reason === 'interrupted_send'
  || /stopped before this item was (sent|confirmed)/i.test(String(item?.detail || ''))
  || /^Not sent yet\./i.test(String(item?.detail || ''));
const stoppedEarly = (error) => /History or sync state changed|Initial sync stopped/i.test(error || '');
const unfinishedRows = db.prepare("SELECT item_json,status,detail FROM initial_sync_items WHERE job_id=? AND destination=? AND status<>'completed'");

// The one rule for a destination's outcome, shared by the stored job, the page and the scheduler: a "partial"
// destination is finished once the only titles left are ones its libraries do not have. A stop-early error from an
// earlier run no longer matters once a finished plan has nothing left to send. Header rows carry no items, so they
// are read from the item table.
export function settleDestination(jobId, destination) {
  if (String(destination.status || '').toLowerCase() !== 'partial') return destination;
  const error = destination.error || '';
  if (error && !(stoppedEarly(error) && destination.counts?.planned != null)) return destination;
  const open = destination.items ? destination.items.filter((item) => item.status !== 'completed')
    : unfinishedRows.all(jobId, destination.key || destination.provider).map((row) => ({ ...JSON.parse(row.item_json), status: row.status, detail: row.detail }));
  return open.every((item) => item.status === 'review' && !isInterrupted(item) && isNotInLibrary(item))
    ? { ...destination, status: 'completed', error: '' } : destination;
}
// A server's own "No libraries are in scope" row stands for the whole server, so it cannot be left out like a title.
export const WHOLE_SERVER_HOLD = 'no_library_scope';
export const isHeldRow = (item) => item.status === 'review' && !isInterrupted(item) && !isNotInLibrary(item);
/** The person left this held title out of the server it was held on. */
export const isLeftOutRow = (destination, item) => destination.kind !== 'tracker' && isHeldRow(item) && item.reason !== WHOLE_SERVER_HOLD
  && Boolean(leftOutTitleReason(item, { provider: destination.provider, connectionId: item.connectionId || destination.connectionId || '' }, { itemIds: item.itemIds }));
/** Held titles still waiting for an answer, from rows read with their status. */
export const openHeldRows = (destination, items) => items.filter((item) => isHeldRow(item) && !isLeftOutRow(destination, item));

/** The rows a finished server still has open, or null while it is working, was interrupted or failed as a whole. */
export function finishedRows(jobId, destination) {
  if (destination.kind === 'tracker' || String(destination.status || '').toLowerCase() !== 'partial') return null;
  const error = destination.error || '';
  if (error && !(stoppedEarly(error) && destination.counts?.planned != null)) return null;
  const open = destination.items ? destination.items.filter((item) => item.status !== 'completed')
    : unfinishedRows.all(jobId, destination.key || destination.provider).map((row) => ({ ...JSON.parse(row.item_json), status: row.status, detail: row.detail }));
  return open.every((item) => item.status === 'review' && !isInterrupted(item)) ? open : null;
}
// A server that finished with held titles is answered once every one of them was left out.
export function serverHoldsAnswered(jobId, destination) {
  const open = finishedRows(jobId, destination);
  return Boolean(open?.length) && open.every((item) => isNotInLibrary(item) || isLeftOutRow(destination, item));
}
const allFinished = (destinations) => destinations.some((d) => ['completed', 'skipped'].includes(d.status))
  && destinations.every((d) => ['completed', 'skipped', 'waiting'].includes(d.status));

// Brings a stored "partial" job in line with settleDestination. v2.7.1 stored such jobs as partial and kept
// scheduled sync held for good; this runs at startup and on each scheduler check, so they recover by themselves.
export function settleInitialSync() {
  const header = readInitialSyncHeader();
  if (String(header?.status || '').toLowerCase() !== 'partial') return header;
  const destinations = header.destinations || [];
  const settled = destinations.map((destination) => settleDestination(header.id, destination));
  if (!allFinished(settled) && settled.every((destination, index) => destination === destinations[index])) return header;
  return patchInitialSync(header.id, (job) => {
    if (job.status !== 'partial') return {};
    const current = job.destinations.map((destination) => settleDestination(job.id, destination));
    return { destinations: current, ...(allFinished(current) ? { status: 'completed', error: '' } : {}) };
  });
}
// "Come back to this later": once every media app is done and only trackers still hold titles, the person can let
// scheduled sync resume. Held titles stay out of the trackers (initialSyncHeldGate.js) until they are resolved.
// A media app that goes back to work (a recheck, a failure) takes the hold back automatically.
export function deferredTrackersOnly(job = readInitialSyncHeader()) {
  if (job?.deferredTrackers !== true) return false;
  return !(job.destinations || []).some((destination) => destination.kind !== 'tracker'
    && SERVER_BLOCKING_STATUSES.has(String(settleDestination(job.id, destination).status || '').toLowerCase())
    && !serverHoldsAnswered(job.id, destination));
}
// Every destination is finished, left out or answered, and at least one server's held titles were left out.
function everyHoldAnswered(job) {
  const destinations = job?.destinations || [];
  let leftOut = false;
  return destinations.every((destination) => {
    if (['completed', 'skipped'].includes(settleDestination(job.id, destination).status)) return true;
    if (destination.kind === 'tracker' || !serverHoldsAnswered(job.id, destination)) return false;
    leftOut = true;
    return true;
  }) && leftOut;
}
export function initialSyncHoldsScheduledSync(job = settleInitialSync()) {
  if (deferredTrackersOnly(job)) return false;
  return INITIAL_SYNC_HOLDING_STATUSES.has(String(job?.status || '').toLowerCase()) && !everyHoldAnswered(job);
}
// The servers and trackers a person left out of the first sync (unticked before Continue, or left out on the Initial
// sync page) and when it started. Scheduled sync sends them no watch from before that; Sync tools fills those gaps.
// Empty when no first sync was ever started. Jobs armed before `excluded` was stored fall back to the choice saved by setup.
export function firstSyncLeftOut(job = readInitialSyncHeader()) {
  if (!job) return { connectionIds: [], trackers: [], startedAt: 0 };
  const included = new Set((job.destinations || []).filter((destination) => !destination.leftOut).map((destination) => destination.key));
  const keys = [...(job.excluded || getOnboardingState().acknowledgements?.migration?.excluded || []),
    ...(job.destinations || []).filter((destination) => destination.leftOut).map((destination) => destination.key)];
  const leftOut = (prefix) => [...new Set(keys.filter((key) => String(key || '').startsWith(prefix) && !included.has(key)).map((key) => key.slice(prefix.length)))];
  return { connectionIds: leftOut('server:'), trackers: leftOut('tracker:'), startedAt: Number(job.startedAt) || 0 };
}
// For a watch scheduled sync found in a server's library: one from before the first sync stays out of the servers left
// out of it; a newer one goes everywhere as usual.
export function leftOutForOlderWatch(watchedAt) {
  const { connectionIds, startedAt } = firstSyncLeftOut();
  return [...(Date.parse(watchedAt) < startedAt ? connectionIds : []), ...managedMoveLeftOut(watchedAt)];
}
// The same rule for a tracker, applied where every automatic tracker send is checked (trackers/backlogGate.js).
export function trackerLeftOutForOlderWatch(provider, watchedAt) {
  const { trackers, startedAt } = firstSyncLeftOut();
  return trackers.includes(provider) && Date.parse(watchedAt) < startedAt;
}
// Start fresh: scheduled sync imports no watch from before Continue. 0 for the other goals, and without a first sync.
export function freshStartAt() {
  if (getOnboardingState().acknowledgements?.migration?.goal !== 'fresh') return 0;
  return Number(readInitialSyncHeader()?.startedAt) || 0;
}
export function readInitialSyncHeader() {
  const raw=db.prepare('SELECT data FROM settings WHERE id=?').get(ID)?.data;
  return raw?JSON.parse(raw):null;
}
export function readInitialSync() {
  try {
    const job=readInitialSyncHeader();
    if(!job)return null;
    const rows=db.prepare('SELECT * FROM initial_sync_items WHERE job_id=? ORDER BY rowid').all(job.id);
    job.destinations=job.destinations.map(destination=>({...destination,
      items:rows.filter(row=>row.destination===(destination.key || destination.provider)).map(row=>({...JSON.parse(row.item_json),status:row.status,detail:row.detail}))}));
    return job;
  }
  catch {return null;}
}
function saveHeader(job) {
  const header={...job,destinations:job.destinations.map(({items,...destination})=>destination)};
  db.prepare('INSERT INTO settings(id,data,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
    .run(ID,JSON.stringify(header),Date.now());
  saveOnboardingState({pushSync:{status:job.status,startedAt:job.startedAt,completedAt:job.completedAt||null,error:job.error||''}});
  return job;
}
export function replaceInitialSyncItems(id,destination,items) {
  db.transaction(()=>{
    db.prepare('DELETE FROM initial_sync_items WHERE job_id=? AND destination=?').run(id,destination);
    const insert=db.prepare('INSERT INTO initial_sync_items(job_id,destination,item_id,item_json,status,detail) VALUES(?,?,?,?,?,?)');
    for(const {status='pending',detail='',...item} of items)insert.run(id,destination,item.id,JSON.stringify(item),status,detail);
  }).immediate();
}
export function updateInitialSyncItems(id,destination,outcomes) {
  db.transaction(()=>{
    const update=db.prepare("UPDATE initial_sync_items SET status=?,detail=?,item_json=CASE WHEN ? IS NULL THEN item_json ELSE json_set(item_json,'$.reason',?) END WHERE job_id=? AND destination=? AND item_id=?");
    for(const item of outcomes)update.run(item.status,item.detail||'',item.reason||null,item.reason||null,id,destination,item.id);
  }).immediate();
}
export function saveInitialSync(job) {
  return db.transaction(()=>{
    // Only one initial-sync header is retained per household member. Do not
    // leave its superseded item rows in subsequent backups after a retry.
    const prior = readInitialSyncHeader();
    if (prior && prior.id !== job.id) db.prepare('DELETE FROM initial_sync_items WHERE job_id=?').run(prior.id);
    for(const destination of job.destinations)replaceInitialSyncItems(job.id,destination.key || destination.provider,destination.items||[]);
    return saveHeader(job);
  }).immediate();
}
export function patchInitialSync(id,patch) {
  return db.transaction(()=>{
    const job=readInitialSync();
    if(job?.id!==id)return null;
    return saveHeader({...job,...(typeof patch==='function'?patch(job):patch)});
  }).immediate();
}
// True until setup's Continue has started the first transfer. Imports then save to Plekt only, and scheduled sync and
// Up Next send nothing to a server.
const TRANSFER_NOT_STARTED = new Set(["waiting", "interrupted"]);
export function setupImportIsPlektOnly(state = getOnboardingState(), job = readInitialSyncHeader()) {
  if (state.runState !== "in_progress" || state.initialSyncEligible !== true) return false;
  return !job || TRANSFER_NOT_STARTED.has(job.status);
}
export function initialImportsPending(state=getOnboardingState()) {
  return Object.values(state.backgroundImports||{}).flatMap(group=>Object.values(group||{}))
    .some(entry=>entry?.enabled!==false&&['importing','running','failed','preview_required'].includes(entry?.status));
}
// Import & sync only lets Continue start the first transfer once every chosen
// import is in: none still running, failed, or interrupted by a restart
// (cancelled while still enabled). Skipping an import disables it.
export function setupImportsSettled(state=getOnboardingState()) {
  if(initialImportsPending(state))return false;
  const {servers={},trackers={}}=state.backgroundImports||{};
  return ![...Object.values(servers),...Object.values(trackers)].some(entry=>entry?.enabled!==false&&entry?.status==='cancelled');
}
export function initialImportsCompleted(state=getOnboardingState()) {
  return Object.values(state.backgroundImports||{}).flatMap(group=>Object.values(group||{}))
    .some(entry=>entry?.enabled!==false&&entry?.status==='complete');
}
export function assertInitialImportsOpen() {
  const job=readInitialSync();
  if(job&&['planning','running','waiting_quota'].includes(job.status))throw Object.assign(
    new Error('Initial sync has started. Finish setup before importing more history from Settings.'),{status:409,code:'INITIAL_SYNC_STARTED'});
}

// Count commits, not previews: a completed preview has not changed history. Continue
// leaves uncommitted previews skipped. An in-flight commit remains a hard barrier.
export async function withInitialInboundImport(source, work, meta = {}) {
  const state=getOnboardingState();
  const job=readInitialSync();
  if(!state.accountClaimed||(state.runState!=='in_progress'&&job?.status!=='waiting'))return work();
  assertInitialImportsOpen();
  const token=randomUUID();
  const connectionId = typeof meta.connectionId === "string" && meta.connectionId.trim() ? meta.connectionId.trim() : undefined;
  const base = { source, enabled: true, ...(connectionId ? { connectionId } : {}) };
  const old=state.backgroundImports.oneTime||{};
  // A setup auto-import may already be waiting on review for this connection;
  // cancel that barrier so the commit's new complete entry is the one that counts.
  const oneTime=Object.fromEntries(Object.entries(old).map(([key,entry])=>[key,
    entry.source===source&&(
      entry.status==='failed'
      || (connectionId && entry.connectionId===connectionId && ['importing','preview_required','failed'].includes(entry.status))
    )?{...entry,enabled:false,status:'cancelled'}:entry]));
  saveOnboardingState({backgroundImports:{...state.backgroundImports,oneTime}});
  const change=patch=>{
    const current=getOnboardingState(),imports=current.backgroundImports;
    saveOnboardingState({backgroundImports:{...imports,oneTime:{...imports.oneTime,[token]:{...base,...patch}}}});
  };
  change({status:'importing'});
  try {
    const result = await work();
    const itemCount = Number.isFinite(Number(result?.inserted)) ? Number(result.inserted) : null;
    change({ status: "complete", ...(itemCount == null ? {} : { itemCount }) });
    return result;
  }
  catch(error) {change({status:'failed',error:'One-time history import failed. Retry or cancel it before initial sync.'});throw error;}
}

// A destination handed to a durable paced run (Simkl) keeps going after a
// restart; its run worker owns its items and finishes the job.
const pacedActive=destination=>Boolean(destination.pacedRunId)&&['queued','running','waiting_quota'].includes(destination.status);
export function recoverInitialSync() {
  const job=readInitialSync();
  if(job?.status==='partial') {settleInitialSync();return readInitialSync();}
  if(!job||!['waiting','planning','running','waiting_quota'].includes(job.status))return job;
  const destinations=job.destinations.map(destination=>pacedActive(destination)?destination:({...destination,status:['waiting','planning','running'].includes(destination.status)?'interrupted':destination.status,
    items:destination.items.map(item=>(['sending','pending'].includes(item.status)
      ? {...item, status: 'review', reason: 'interrupted_send', detail: 'Not sent yet. Recheck this destination to continue.'}
      : item))}));
  if(destinations.some(pacedActive))return saveInitialSync({...job,destinations});
  return saveInitialSync({...job,status:'interrupted',completedAt:Date.now(),
    error:'Initial sync was interrupted by a server restart. Continue sending from each destination to finish remaining watches.',destinations});
}

// Settle the job once no destination is still in progress. Called after the
// in-process destinations finish and again whenever a paced run publishes.
export function finalizeInitialSync(id) {
  const job=readInitialSync();
  if(job?.id!==id||!['running','waiting_quota'].includes(job.status))return job;
  // 'waiting' destinations never started (nothing to send); they are not active.
  if(job.destinations.some(d=>['planning','running','queued','waiting_quota'].includes(d.status))) {
    const status=job.destinations.some(d=>['planning','running','queued'].includes(d.status))?'running':'waiting_quota';
    return status===job.status?job:patchInitialSync(id,{status});
  }
  const destinations=job.destinations.map(d=>settleDestination(id,d));
  const incomplete=destinations.some(d=>['failed','partial','interrupted','cancelled'].includes(d.status));
  const hasItems=destinations.some(d=>(d.items.length&&!d.leftOut) || d.status === "completed");
  const onlyCancelled=incomplete&&!destinations.some(d=>['failed','partial','interrupted'].includes(d.status));
  const cancelled=destinations.filter(d=>d.status==='cancelled').map(d=>d.label||d.provider).join(', ');
  return patchInitialSync(id,{destinations,status:incomplete?'partial':hasItems?'completed':'skipped',completedAt:Date.now(),
    error:onlyCancelled?`Sending to ${cancelled} was cancelled; its remaining items were not sent. Start a full sync from Settings to send them.`
      :incomplete?'Some destinations need review. Open Settings full sync or Sync Activity to resolve them.':''});
}

export function initialSyncSummary(job=readInitialSync()) {
  if(!job)return {status:'not_started',remaining:0,total:0,destinations:[],items:[]};
  const inFirstSync=job.destinations.map(destination=>destination.leftOut?{...destination,items:[]}:destination);
  const destinations=inFirstSync.map(destination=>{
    const remaining=destination.items.filter(item=>item.status!=='completed').length;
    const completed = destination.items.filter(item => item.status === "completed");
    const interrupted = destination.items.filter((item) => item.status === "review" && isInterrupted(item)).length;
    const notInLibrary = destination.items.filter((item) => item.status === "review" && !isInterrupted(item) && isNotInLibrary(item)).length;
    const heldRows = destination.items.filter(isHeldRow);
    const held = openHeldRows(destination, heldRows).length;
    const answeredRows = heldRows.length - held;
    // A left-out title can lose its row (a recheck no longer found it on the server); the choice still stands.
    const leftOutTitles = destination.kind === 'tracker' ? 0
      : Math.max(answeredRows, destination.connectionId ? listLeftOutTitles(destination.connectionId).length : 0);
    const known = destination.counts?.already;
    const added = completed.filter(item => !item.detail).length;
    // What earlier runs added stays "added" after a retry (initialOutwardSync.js takes it off "already").
    const confirmed = added + (destination.counts?.earlier || 0);
    const datesNotKept = completed.filter(item => item.reason === 'date_not_kept').length + (destination.counts?.earlierDatesNotKept || 0);
    const keptPositions = completed.filter(item => item.reason === POSITION_KEPT).length;
    const already = known == null ? null : known + completed.length - added - keptPositions;
    // Destinations that stopped after planning still have reviewable items; show partial.
    const pending = Math.max(0, remaining - heldRows.length - interrupted - notInLibrary);
    const settled = settleDestination(job.id, destination.status === "failed" && remaining > 0 ? { ...destination, status: "partial" } : destination);
    const status = serverHoldsAnswered(job.id, settled) ? "completed" : settled.status;
    let error = settled.error || "";
    if (stoppedEarly(error)) {
      error = interrupted || held
        ? "Stopped early. Use Continue sending to finish remaining watches."
        : "Stopped early before anything was planned. Use Recheck to try again.";
    }
    return {key: destination.key || destination.provider, kind: destination.kind || null, confirmed, already, datesNotKept, keptPositions, held, leftOutTitles, retryError: destination.retryError || '', interrupted, notInLibrary, pending, planned: destination.counts?.planned,
      connectionId: destination.kind === "server" ? destination.connectionId : undefined, provider:destination.provider,label:destination.label,status,total:destination.items.length,remaining,error,leftOut:destination.leftOut===true,
      nextRunAt:destination.nextRunAt||null,pacing:destination.pacing||null};
  });
  // True holds roll up by destination + reason. Only identity/date holds keep title samples.
  const TITLE_HOLD_REASONS = new Set([
    "ambiguous_identity", "tracker_ambiguous", "no_verified_id",
    "no_watched_date", "implausible_watch_date", "plekt_no_longer_watched", "plekt_changed_since_preview",
  ]);
  const holdItems=inFirstSync.flatMap(destination=>destination.items.filter(item=>item.status!=='completed' && !['pending','sending'].includes(item.status) && !isInterrupted(item) && !isLeftOutRow(destination, item))
    .map(({media,...item})=>({...item,destination:destination.label,destinationKey:destination.key||destination.provider,provider:destination.provider,
      connectionId:destination.kind==='server'?destination.connectionId:undefined})));
  // Holds without a reason code carry their cause only in the detail text. Split them by cause so one
  // group never merges quota waits, "accepted but not recorded" and numbering problems under one label.
  const detailKind = (item) => {
    if (item.reason) return "";
    const text = String(item.detail || "");
    if (/quota/i.test(text)) return "quota";
    if (/recorded 0 plays|not in its watched history/i.test(text)) return "not_recorded";
    if (/numbering/i.test(text)) return "numbering";
    if (/not in the .+ catalog|could not match this title/i.test(text)) return "catalog";
    return "";
  };
  const holdGroups = new Map();
  for (const item of holdItems) {
    const reason = String(item.reason || "review").toLowerCase();
    const key = `${item.destinationKey}|${reason}|${detailKind(item)}`;
    const existing = holdGroups.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    holdGroups.set(key, {
      destination: item.destination,
      destinationKey: item.destinationKey,
      provider: item.provider,
      connectionId: item.connectionId,
      reason,
      detail: item.detail || "",
      count: 1,
    });
  }
  const holds = [...holdGroups.values()].sort((a, b) => b.count - a.count || String(a.destination).localeCompare(String(b.destination)));
  const titleHolds = holdItems.filter((item) => TITLE_HOLD_REASONS.has(String(item.reason || "").toLowerCase()));
  const interruptedTotal = destinations.reduce((sum, destination) => sum + (destination.interrupted || 0), 0);
  const holdTotal = destinations.reduce((sum, destination) => sum + (destination.held || 0), 0);
  // Title samples are capped per destination and reason so a large hold can crowd out neither
  // another tracker nor a small hold (one bad date) on the same destination.
  const ITEM_LIMIT = 40;
  const perGroup = new Map();
  const items = titleHolds.filter((item) => {
    const groupKey = `${item.destinationKey}|${String(item.reason || "").toLowerCase()}`;
    const seen = perGroup.get(groupKey) || 0;
    perGroup.set(groupKey, seen + 1);
    return seen < ITEM_LIMIT;
  });
  const truncated = items.length < titleHolds.length;
  const allItemsCount = destinations.reduce((sum, destination) => sum + destination.remaining, 0);
  const imports = Object.values(getOnboardingState().backgroundImports || {}).flatMap(sources =>
    Object.entries(sources || {}).filter(([, entry]) => entry?.enabled !== false).map(([key, entry]) => ({
      source: entry.source || entry.serverName || entry.provider || key, status: entry.status, count: entry.imported ?? entry.itemCount ?? null,
    })));
  // Only not-in-library titles left: the transfer did everything it could.
  const status = job.status === "partial" && allFinished(destinations) ? "completed" : job.status;
  // Deferral is offered when every media app is finished with nothing held and only trackers still hold titles.
  const serverFinished = (d) => d.kind === 'tracker' || (['completed', 'skipped'].includes(d.status) && !d.held && !d.interrupted);
  const trackersOpen = destinations.some((d) => d.kind === 'tracker' && (d.held || d.interrupted));
  const jobActive = ['waiting', 'planning', 'running', 'waiting_quota'].includes(job.status);
  const deferred = deferredTrackersOnly(job) && trackersOpen;
  const deferrable = !deferred && !jobActive && trackersOpen && destinations.every(serverFinished) && destinations.some((d) => d.kind === 'tracker');
  return {imports,status,holdsSync:initialSyncHoldsScheduledSync(job),deferred,deferrable,error:job.error||'',startedAt:job.startedAt,completedAt:job.completedAt,
    nextRunAt:destinations.find(d=>d.status==='waiting_quota')?.nextRunAt||null,
    total:destinations.reduce((sum,d)=>sum+d.total,0),remaining:allItemsCount,held:holdTotal,interrupted:interruptedTotal,
    notInLibrary:destinations.reduce((sum, destination) => sum + destination.notInLibrary, 0),
    destinations,holds,items,truncated};
}
