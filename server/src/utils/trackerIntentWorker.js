import { dispatchTrackerWatchState } from "./trackerDispatcher.js";
import { finishTrackerWriteIntent, listDueTrackerWriteIntents } from "./trackerWriteIntents.js";
import { simklBacklogIntentCurrent, recordSimklBacklogResult } from './trackers/simklBacklogDispatch.js';
import { invalidateHistoryDerivedCaches } from './dataRepo.js';
import { db } from '../db.js';
import { isManagedMovePaused } from './managedProfilePause.js';
import { authorizeQueuedLibraryWatch } from "./queuedLibraryMonitoring.js";
import { recoverTrackerReplays } from "./trackers/replayRecovery.js";
import { recheckHeldSimklWrites } from "./trackers/simklHeldWrites.js";
import { recheckHeldTraktWrites } from "./trackerWriteReviewActions.js";
import { supersededByNewerState } from "./supersededDispatch.js";

const deferUnverifiedIntent = db.prepare(`UPDATE tracker_write_intents SET due_at = ?
  WHERE id = ? AND status = ? AND due_at = ?`);

export async function syncPendingTrackerWriteIntents(logger = console.log) {
  if (isManagedMovePaused()) return 0;
  await recoverTrackerReplays("trakt", { logger });
  let completed = 0;
  let telemetryWritten = false;
  const dispatch = async (intent) => {
    try {
      if(isManagedMovePaused())return;
      if(intent.provider==='simkl'&&!simklBacklogIntentCurrent(intent))return;
      const media = { ...JSON.parse(intent.media_json), watched_at: intent.watched_at,
        watchRecordId: intent.watch_record_id, trackerWriteIntentId: intent.id, syncTargets: [intent.provider], trackerHoldApplies: true };
      const linkedRow = intent.watch_record_id
        ? db.prepare("SELECT * FROM watch_history WHERE id = ?").get(intent.watch_record_id)
        : null;
      const checkRow = linkedRow || {
        id: intent.watch_record_id || "",
        sync_action: intent.action,
        created_at: intent.created_at,
        updated_at: intent.created_at,
        media_type: media.type || media.media_type,
        title: media.title,
        show_title: media.show_title || media.showTitle,
        season: media.season,
        episode: media.episode,
        imdb_id: media.ids?.imdb || media.imdb_id,
        tmdb_id: media.ids?.tmdb || media.tmdb_id,
        tvdb_id: media.ids?.tvdb || media.tvdb_id,
      };
      if (supersededByNewerState(checkRow, media)) {
        finishTrackerWriteIntent(intent.id, "cancelled", "Not sent, because Plekt holds a newer state of this title");
        logger(`Tracker intent ${intent.id}: cancelled (${intent.provider}) - Plekt holds a newer state of this title`);
        return;
      }
      const isLibraryCurrent = await authorizeQueuedLibraryWatch(media);
      if (!isLibraryCurrent) {
        deferUnverifiedIntent.run(Date.now() + 5 * 60_000, intent.id, intent.status, intent.due_at);
        logger(`Tracker intent ${intent.id}: deferred (${intent.provider}) - library monitoring could not verify source item`);
        return;
      }
      const results = await dispatchTrackerWatchState(media, intent.action, { isCancelled: () => !isLibraryCurrent() });
      if(intent.provider==='simkl'&&await recordSimklBacklogResult(intent,results))telemetryWritten=true;
      // A deliberate policy skip (for example an alternate-order show for Simkl)
      // returns before the adapter, so nothing finished the intent and it was
      // dispatched again on every tick. Close it, as the adapter does for its
      // own terminal skips.
      const own = results.find((result) => result.target === intent.provider);
      if (own?.status === "skipped" && own.dismissed && !own.held) finishTrackerWriteIntent(intent.id, "cancelled", own.detail || "Not sent by policy");
      if (results.some((result) => result.status === "success")) completed++;
      else logger(`Tracker intent ${intent.id}: ${results.map((result) => result.detail).join("; ")}`);
    } catch (error) {
      // The request layer already records retry/uncertain outcomes for
      // provider responses. Preserve those dispositions; only unexpected
      // failures that left the intent open are quarantined for review.
      const current = db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(intent.id);
      if (current && !["retry", "uncertain", "review", "settled", "cancelled", "rejected"].includes(current.status)) {
        finishTrackerWriteIntent(intent.id, "review", error.message || String(error));
      }
      logger(`Tracker intent ${intent.id}: dispatch failed (${current?.status || "missing"}): ${error.message || String(error)}`);
    }
  };
  for (const intent of listDueTrackerWriteIntents().filter(intent => intent.provider !== 'simkl')) await dispatch(intent);
  // Simkl's adapter coalesces concurrent eligible intents into one bounded
  // chunk. Retain sequential delivery for other trackers and their play logs.
  const simkl=listDueTrackerWriteIntents(Date.now(),100,'simkl',{includeLinked:true});
  await Promise.all(simkl.map(dispatch));
  const recheckedTrakt = await recheckHeldTraktWrites(logger);
  const rechecked = await recheckHeldSimklWrites(logger);
  // Only a changed row moves the data version; an unchanged pass must not
  // make every history cache rebuild.
  if(telemetryWritten || rechecked.telemetryWritten)await invalidateHistoryDerivedCaches('simkl-backlog-dispatch');
  return completed + rechecked.completed + recheckedTrakt.completed;
}
