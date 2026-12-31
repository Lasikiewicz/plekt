import { requireAdmin } from '../utils/auth.js';
import { readJson } from '../utils/requestBody.js';
import { sendJson,sendOptions,methodNotAllowed } from '../utils/http.js';
import { writeAuditLog } from '../db.js';
import { activeSyncOperation, loadMediaConfig, loadRuntimeState } from '../utils/configStore.js';
import { initialSyncSummary, patchInitialSync, readInitialSync, readInitialSyncHeader } from '../utils/initialSyncStore.js';
import { resetInitialSyncHeldGate } from '../utils/initialSyncHeldGate.js';
import { leaveOutInitialDestination, resendInitialDestination } from '../utils/initialOutwardSync.js';
import { withDestinationChanges } from '../utils/initialSyncDestinationReview.js';
import { heldTitlesPage, holdTitlesAgain, leaveOutHeldTitles, withLeaveOutOffers } from '../utils/initialSyncLeaveOut.js';
import { initialSyncMatchCandidates, watchRowsForTitle } from '../utils/initialSyncMatches.js';
import { clusterRowsByIdentity, neverWatchedScopeForAnchor } from '../utils/dataRepo.js';
import { getTargetConnectionsForSource } from '../utils/syncConnectionRouting.js';
import { listTrackerConnections } from '../utils/trackerConnectionRepo.js';
import { trackerWritesAllowed } from '../utils/trackers/direction.js';
import { manualUnwatchRecords } from './sync.js';

// The summary the page draws, with any server that no longer matches what was approved shown as it is now.
async function summaryNow() {
  const job=readInitialSync();
  const summary=initialSyncSummary(job);
  if(!job)return summary;
  const config=await loadMediaConfig();
  return withLeaveOutOffers(withDestinationChanges(summary,job,config),job,config);
}

export async function handleInitialSyncStatus(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='GET')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  return sendJson(res,await summaryNow(),200,{'Cache-Control':'no-store'});
}

// Which shows (or films) Plekt holds under each held title, so the page can offer Fix match and the
// watch-date dialog in place. Read-only.
export async function handleInitialSyncMatches(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='POST')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const body=await readJson(req).catch(()=>({}));
  return sendJson(res,{matches:initialSyncMatchCandidates(body?.items)},200,{'Cache-Control':'no-store'});
}

// "Come back to this later": once every media app is done and only trackers still hold titles, scheduled sync can
// resume while the held titles stay out of the trackers. `{ deferred: false }` takes the hold back.
export async function handleInitialSyncDefer(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='POST')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const body=await readJson(req).catch(()=>({}));
  const deferred=body?.deferred!==false;
  const job=readInitialSyncHeader();
  if(!job)return sendJson(res,{error:'No initial sync to come back to.'},404);
  const summary=initialSyncSummary();
  if(deferred&&!summary.deferred&&!summary.deferrable)return sendJson(res,{error:'Your media apps are not finished yet. Come back to the tracker list once they are.'},409);
  patchInitialSync(job.id,{deferredTrackers:deferred});
  resetInitialSyncHeldGate();
  writeAuditLog('initial-sync.defer',{ip:req.ip||req.socket?.remoteAddress,detail:{deferred}});
  return sendJson(res,{ok:true,...await summaryNow()},200,{'Cache-Control':'no-store'});
}

// Every held or left-out title of one destination, a page at a time. Read-only.
export async function handleInitialSyncHeld(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='GET')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const query=new URL(req.url,'http://localhost').searchParams;
  try {
    return sendJson(res,heldTitlesPage(query.get('destination')||'',{config:await loadMediaConfig(),offset:query.get('offset'),limit:query.get('limit')||undefined}),200,{'Cache-Control':'no-store'});
  } catch(error) {
    if(!error.status)throw error;
    return sendJson(res,{error:error.message},error.status);
  }
}

// "Leave these out and resume sync" for the titles one media server held, and "Hold sync again" (`leftOut: false`).
export async function handleInitialSyncLeftOutTitles(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='POST')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const body=await readJson(req).catch(()=>({}));
  const key=typeof body?.destination==='string'?body.destination.trim():'';
  if(!key||typeof body?.leftOut!=='boolean')return sendJson(res,{error:'Choose a server first.'},400);
  const runtime=await loadRuntimeState().catch(()=>({}));
  const config=await loadMediaConfig();
  let count;
  try {
    count=body.leftOut?leaveOutHeldTitles(key,{config}):holdTitlesAgain(key,{config,syncActive:()=>Boolean(activeSyncOperation(runtime))});
  } catch(error) {
    if(!error.status)throw error;
    return sendJson(res,{error:error.message},error.status);
  }
  resetInitialSyncHeldGate();
  writeAuditLog('initial-sync.left-out-titles',{ip:req.ip||req.socket?.remoteAddress,detail:{destination:key,leftOut:body.leftOut,titles:count}});
  return sendJson(res,{ok:true,...await summaryNow()},200,{'Cache-Control':'no-store'});
}

// Continue sending / Recheck for one destination of the first transfer. No
// preview: it only adds watches the destination is still missing. A server that changed since it was approved
// needs `confirm` (the revision shown on the page) or `leaveOut: true`.
export async function handleInitialSyncResend(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='POST')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const body=await readJson(req).catch(()=>({}));
  const key=typeof body?.destination==='string'?body.destination.trim():'';
  if(!key)return sendJson(res,{error:'Choose a destination to continue.'},400);
  const confirm=typeof body?.confirm==='string'?body.confirm:'';
  const leaveOut=body?.leaveOut===true;
  const runtime=await loadRuntimeState().catch(()=>({}));
  try {
    const options={config:await loadMediaConfig(),syncActive:()=>Boolean(activeSyncOperation(runtime))};
    if(leaveOut) {leaveOutInitialDestination(key,options);resetInitialSyncHeldGate();}
    else resendInitialDestination(key,{...options,confirm});
  } catch(error) {
    return sendJson(res,{error:error.message},error.status||500);
  }
  writeAuditLog(leaveOut?'initial-sync.leave-out':'initial-sync.resend',{ip:req.ip||req.socket?.remoteAddress,detail:{destination:key,...(confirm?{confirmed:true}:{})}});
  return sendJson(res,{ok:true,...await summaryNow()},202);
}

// "Never watched" on one of two same-named shows (`rowId`), or "Mark unwatched" on the held titles of one row
// (`items`). Without `confirm` it is read-only: it says which rows would be
// removed from Plekt and which servers and trackers would be told "unwatched". With `confirm: true` it removes
// that show's watch rows through the normal Mark unwatched path (the other same-named show is never touched).
const NEVER_WATCHED_MAX_ROWS = 500;
const TRACKERS_WITHOUT_UNWATCH = new Set(['simkl']);
const titleCase = (value) => String(value || '').charAt(0).toUpperCase() + String(value || '').slice(1);

function seasonSummary(rows = []) {
  const seasons = new Map();
  for (const row of rows) {
    if (row.season == null || row.episode == null) continue;
    (seasons.get(row.season) || seasons.set(row.season, new Set()).get(row.season)).add(Number(row.episode));
  }
  return [...seasons.entries()].sort((a, b) => a[0] - b[0]).map(([season, set]) => {
    const list = [...set].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < list.length;) {
      let j = i;
      while (list[j + 1] === list[j] + 1) j += 1;
      out.push(j > i ? `E${list[i]}-E${list[j]}` : `E${list[i]}`);
      i = j + 1;
    }
    return `S${season}: ${out.join(', ')}`;
  }).join('; ');
}

const idsOf = (row = {}) => ({ tvdb: String(row.tvdb_id ?? '').trim(), tmdb: String(row.tmdb_id ?? '').trim(), imdb: String(row.imdb_id ?? '').trim() });

function showSummary(rows = []) {
  const ids = rows.map(idsOf).find((entry) => entry.tvdb || entry.tmdb || entry.imdb) || { tvdb: '', tmdb: '', imdb: '' };
  const first = rows.map((row) => row.watched_at).filter(Boolean).sort()[0] || '';
  return { ids, episodes: rows.length, seasons: seasonSummary(rows), firstWatchedAt: first };
}

async function neverWatchedTargets() {
  const config = await loadMediaConfig();
  const servers = getTargetConnectionsForSource('manual', config, 'unwatched', { media: {} })
    .map((target) => ({ kind: 'server', provider: target.provider, label: target.serverName ? `${titleCase(target.provider)} (${target.serverName})` : titleCase(target.provider) }));
  const trackers = listTrackerConnections().filter((entry) => entry.status !== 'disabled')
    .map((entry) => ({ kind: 'tracker', provider: entry.provider, label: titleCase(entry.provider) }));
  const importOnly = new Set(listTrackerConnections().filter((entry) => !trackerWritesAllowed(entry)).map((entry) => entry.provider));
  const leftAlone = (entry) => TRACKERS_WITHOUT_UNWATCH.has(entry.provider) || importOnly.has(entry.provider);
  // Simkl never receives unwatches (simklDispatch.js: removing a play there can also remove list membership), so
  // the page must not promise it. It is listed apart so the person knows to remove those plays there themselves.
  return {
    targets: [...servers, ...trackers.filter((entry) => !leftAlone(entry))],
    notSent: trackers.filter(leftAlone),
  };
}

// "Mark unwatched" on a held title: the watches of exactly the listed episodes (or the film), found by title the
// same way the match lookup finds them. Refused when more than one show or film shares the name.
function heldTitleScope(items = []) {
  const wanted = items.slice(0, 60).map((item) => ({
    title: String(item?.title ?? '').trim(), type: String(item?.type ?? '').trim(),
    season: Number.isInteger(Number(item?.season)) && item?.season !== '' && item?.season != null ? Number(item.season) : null,
    episode: Number.isInteger(Number(item?.episode)) && item?.episode !== '' && item?.episode != null ? Number(item.episode) : null,
  })).filter((item) => item.title);
  if (!wanted.length) return { ok: false, status: 400, error: 'Choose a title first.' };
  const found = new Map();
  for (const query of wanted) for (const row of watchRowsForTitle(query, '*')) found.set(row.id, row);
  const rows = [...found.values()];
  if (clusterRowsByIdentity(rows).length > 1) return { ok: false, status: 409, error: `Plekt holds more than one ${wanted[0].type === 'movie' ? 'film' : 'show'} called ${wanted[0].title}. Use Fix match to choose the right one.` };
  return { ok: true, title: wanted[0].title, type: wanted[0].type === 'movie' ? 'movie' : 'episode', rows, twins: [] };
}

export async function handleInitialSyncNeverWatched(req,res) {
  if(req.method==='OPTIONS')return sendOptions(res);
  if(req.method!=='POST')return methodNotAllowed(res);
  if(!(await requireAdmin(req,res)))return;
  const body=await readJson(req).catch(()=>({}));
  const rowId=typeof body?.rowId==='string'?body.rowId.trim():'';
  if(!rowId&&!Array.isArray(body?.items))return sendJson(res,{error:'Choose a show first.'},400);
  const scope=rowId?neverWatchedScopeForAnchor(rowId):heldTitleScope(body.items);
  if(!scope.ok)return sendJson(res,{error:scope.error},scope.status||409);
  if(!scope.rows.length)return sendJson(res,{error:`Plekt holds no watches of ${scope.title} to remove.`},409);
  if(scope.rows.length>NEVER_WATCHED_MAX_ROWS)return sendJson(res,{error:`This show has more than ${NEVER_WATCHED_MAX_ROWS} watches. Use Mark unwatched on its title page.`},413);
  const show={title:scope.title,type:scope.type||'episode',...showSummary(scope.rows)};
  const twins=scope.twins.map((rows)=>showSummary(rows));
  const { targets, notSent }=await neverWatchedTargets();
  if(body?.confirm!==true)return sendJson(res,{ok:true,applied:false,show,twins,targets,notSent},200,{'Cache-Control':'no-store'});
  let outcome;
  try {
    outcome=await manualUnwatchRecords(scope.rows.map((row)=>String(row.id)));
  } catch(error) {
    if(error.code==='EPISODE_MAPPING_REQUIRED')return sendJson(res,{error:error.message,code:error.code},409);
    console.error('Never watched failed',error);
    return sendJson(res,{error:'Never watched failed.'},500);
  }
  const perTarget=new Map();
  for(const result of outcome.results){
    for(const state of result?.targetStates||[]){
      const key=String(state.target||state.provider||'');
      if(!key)continue;
      const entry=perTarget.get(key)||{target:key,success:0,skipped:0,failed:0};
      if(state.status==='success')entry.success+=1;
      else if(['error','failed'].includes(state.status))entry.failed+=1;
      else entry.skipped+=1;
      perTarget.set(key,entry);
    }
  }
  writeAuditLog('initial-sync.never-watched',{ip:req.ip||req.socket?.remoteAddress,detail:{title:scope.title,ids:show.ids,rows:scope.rows.length,succeeded:outcome.succeeded,failed:outcome.failed}});
  return sendJson(res,{ok:true,applied:true,show,succeeded:outcome.succeeded,failed:outcome.failed,queued:outcome.queued,targets:[...perTarget.values()]},200,{'Cache-Control':'no-store'});
}
