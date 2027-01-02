import { db } from '../../db.js';
import { finishTrackerWriteIntent, trackerIntentConnectionCurrent } from '../trackerWriteIntents.js';
import { loadMediaConfig, isAuthoritativeRestoreActive } from '../configStore.js';
import { watchedPlayedSyncEnabled } from '../syncFlags.js';
import { updateWatchTelemetry } from '../dataRepo.js';
import { isTargetSynced, parseDispatchTelemetry, telemetryByConnection } from '../syncHistoryTelemetry.js';
import { listTrackerConnections } from '../trackerConnectionRepo.js';
import { updateSyncHistoryTargetOutcome } from '../syncHistoryTargetUpdate.js';

// Only existing captured intents gain this gather path; this does not discover
// old history or create new write eligibility. Superseded local state wins.
export function simklBacklogIntentCurrent(intent) {
  if(JSON.parse(intent.media_json||'{}').simklFullSyncRunId)return false;
  if(isAuthoritativeRestoreActive()||!watchedPlayedSyncEnabled())return false;
  if(intent.status==='uncertain')return true; // Adapter holds it for review; a local edit cannot resolve an unknown remote outcome.
  const row=db.prepare('SELECT media_key,watched_at,sync_action FROM watch_history WHERE id=?').get(intent.watch_record_id||'');
  // Standalone intents have no link. A deleted source row is different:
  // the old payload alone can no longer authorize a watched write.
  if (!row && intent.watch_record_id && intent.action === 'watched') {
    const prefix = intent.attempts ? '' : 'Not sent: ';
    finishTrackerWriteIntent(intent.id, 'review', prefix + 'The linked local watch is missing. Check history before retrying.');
    return false;
  }
  if (!row) return true;
  const state=db.prepare('SELECT state FROM playstate WHERE media_key=?').get(row.media_key);
  if(['unwatched','unplayed'].includes(row.sync_action)||state?.state==='unwatched'||Date.parse(row.watched_at)!==Date.parse(intent.watched_at)) {
    finishTrackerWriteIntent(intent.id,'cancelled','Local watch changed before queued Simkl delivery');
    return false;
  }
  return true;
}

export async function recordSimklBacklogResult(intent,results) {
  if(!intent.watch_record_id)return;
  const result=results.find(r=>r.target==='simkl');
  if(!result)return;
  const config=await loadMediaConfig();
  if(!trackerIntentConnectionCurrent(intent))return;
  const row=db.prepare('SELECT media_key,media_type,title,show_title,season,episode,source,watched_at,sync_action,sync_dispatch_telemetry,sync_dispatch_json FROM watch_history WHERE id=?').get(intent.watch_record_id);
  if(!row||Date.parse(row.watched_at)!==Date.parse(intent.watched_at)||['unwatched','unplayed'].includes(row.sync_action))return;
  const status=result.status==='failed'?'error':result.status==='not_found'?'skipped':result.status;
  const lines=String(row.sync_dispatch_telemetry||'').split(/\r?\n/).filter(line=>! /^(?:Target\s+)?Simkl status:/i.test(line));
  lines.push(`Target simkl status: ${status}${result.detail?` - ${result.detail}`:''}`);
  const required=listTrackerConnections().filter(c=>c.status==='connected').map(c=>c.provider);
  if(!config.plex?.disabled&&config.plex?.baseUrl&&config.plex?.token)required.push('plex');
  for(const p of ['emby','jellyfin'])if(!config[p]?.disabled&&config[p]?.baseUrl&&config[p]?.apiKey&&config[p]?.userId)required.push(p);
  const telemetry=lines.join('\n');
  const saved=parseDispatchTelemetry(row);
  // Once the watch was sent, a destination without a line was skipped on purpose. Calling the row pending would send it everywhere again.
  const leftOut=p=>saved.status!=='pending'&&!saved.targets.some(t=>t.target===p);
  const overall=required.every(p=>leftOut(p)||isTargetSynced(telemetry,p,row.source))?'success':status==='error'?'error':'pending';
  const next=lines.filter(line=>!/^Dispatch status:/i.test(line));
  next.push(`Dispatch status: ${overall}`);
  const updated=next.join('\n');
  const activityUpdated = updateSyncHistoryTargetOutcome(intent, {
    target: 'simkl',
    status,
    detail: result.detail || '',
    decision: result.decision || '',
    dismissed: Boolean(result.dismissed),
    watchRow: row,
  });
  // Rewriting identical telemetry still fires the history version trigger.
  if(updated===String(row.sync_dispatch_telemetry||''))return activityUpdated;
  // The text alone would drop the connection ids the row holds, and the pending sweep would send it to every server again.
  const targets=[...saved.targets.filter(t=>t.target!=='simkl'),{target:'simkl',status,decision:result.decision,detail:result.detail||''}];
  const structured={...telemetryByConnection(updated,targets).structured,restored:saved.restored};
  await updateWatchTelemetry(intent.watch_record_id,{text:updated,structured},{skipInvalidate:true});
  return true;
}
