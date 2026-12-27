import { db } from "../../db.js";
import { loadMediaConfig } from "../configStore.js";
import { invalidateHistoryDerivedCaches, prefetchWatchRecordAssets } from "../dataRepo.js";
import { isEpisodeOrderRefusal } from "../episodeOrder.js";
import { yieldToEventLoop } from "../eventLoop.js";
import { createPerUserState } from "../perUserState.js";
import { backUpBeforeFirstSync } from "./firstSyncBackup.js";
import { metadataIsAway } from "./outage.js";
import { saveMatchedItem } from "./recorder.js";
import { companionRestoreActive } from "./restoreGate.js";
import { createRuntimeLookup } from "./runtimes.js";

// Saves matched and approved items as watches, a short chunk at a time. An item stays
// `matched` until its transaction commits, so a crash or a cancelled job loses nothing.
export const RECORD_CHUNK_ITEMS = 100;
const RECORD_CHUNK_MS = 5_000;
const PAUSE_MS = 5 * 60_000;
// Three tries over about 6 minutes, so a short TMDB failure does not turn a watch into a question.
const RETRY_DELAYS_MS = [60_000, 5 * 60_000];

const DUE = "status = 'matched' AND (retry_at IS NULL OR retry_at <= @now) AND (@firstSync OR sync_class = 'normal')";
const anyDue = db.prepare(`SELECT 1 FROM companion_observations WHERE ${DUE} LIMIT 1`);
// Oldest play first, so a later listing of the same title is judged against it.
const selectDue = db.prepare(`SELECT id FROM companion_observations WHERE ${DUE} ORDER BY watched_at, id LIMIT @limit`);
const selectItem = db.prepare("SELECT * FROM companion_observations WHERE id = ?");
const retryLater = db.prepare("UPDATE companion_observations SET match_attempts = match_attempts + 1, retry_at = @retryAt, updated_at = @now WHERE id = @id AND status = 'matched'");
const askUser = db.prepare(`UPDATE companion_observations SET status = 'needs_review', reasons = '["save"]', match_attempts = 0, retry_at = NULL,
  revision = revision + 1, updated_at = @now WHERE id = @id AND status = 'matched'`);

const pause = createPerUserState(() => ({ until: 0, firstSyncUntil: 0, backupProblem: "" }));
/** Until when nothing (`until`) or nothing of a first sync (`firstSyncUntil`) is saved, and the error code of the backup that failed. */
export const recordingPauses = () => ({ ...pause() });
const dueParams = (now) => ({ now, firstSync: now >= pause().firstSyncUntil ? 1 : 0 });

export function recordingDue(now = Date.now()) {
  return now >= pause().until && Boolean(anyDue.get(dueParams(now)));
}

function saveFailed(row, error, now) {
  console.error("Plekt Companion could not save a watch", error);
  if (isEpisodeOrderRefusal(error) || row.match_attempts >= RETRY_DELAYS_MS.length) askUser.run({ id: row.id, now });
  else retryLater.run({ id: row.id, now, retryAt: now + RETRY_DELAYS_MS[row.match_attempts] });
}

/** `isCancelled` covers a cancelled job, a restore and a shutdown. The other options are for tests. */
export async function runCompanionRecordChunk({
  isCancelled = async () => false, clock = Date.now, recordLimit = RECORD_CHUNK_ITEMS, recordBudgetMs = RECORD_CHUNK_MS,
  getRuntimeDetails, getSeasonLists, createBackup, metadataAnswers,
} = {}) {
  const result = { success: true, recorded: 0, duplicates: 0, more: false };
  const stopped = async () => companionRestoreActive() || await isCancelled();
  if (!recordingDue(clock()) || await stopped()) return result;
  const lookup = createRuntimeLookup({ ...(getRuntimeDetails ? { getDetails: getRuntimeDetails } : {}), ...(getSeasonLists ? { getSeasonLists } : {}) });
  const config = await loadMediaConfig();
  const startedAt = clock();
  const saved = [];
  for (const { id } of selectDue.all({ ...dueParams(startedAt), limit: recordLimit })) {
    if (await stopped() || clock() - startedAt > recordBudgetMs) break;
    const row = selectItem.get(id);
    if (row?.status !== "matched" || (row.sync_class === "first_sync" && clock() < pause().firstSyncUntil)) continue;
    const attempt = (facts) => saveMatchedItem.immediate(id, row.revision, { facts, config, now: clock() });
    try {
      let facts = null;
      let outcome = attempt(facts);
      if (outcome?.needs === "facts") {
        try {
          facts = await lookup(JSON.parse(row.match_json));
        } catch (error) {
          if (!await metadataIsAway(error, metadataAnswers)) throw error;
          pause().until = clock() + PAUSE_MS;
          Object.assign(result, { success: false, error: error.message });
          break;
        }
        outcome = attempt(facts);
      }
      if (outcome?.needs === "backup") {
        try {
          await backUpBeforeFirstSync(row.service, row.profile_id, createBackup);
        } catch (error) {
          console.error("Plekt Companion could not make the backup before a first sync, so nothing of it is saved", error);
          Object.assign(pause(), { firstSyncUntil: clock() + PAUSE_MS, backupProblem: String(error?.code || "") });
          Object.assign(result, { success: false, error: "The backup before the first sync could not be made" });
          continue;
        }
        outcome = attempt(facts);
        // A title that arrived meanwhile needs its runtime. The next run looks it up.
      }
      saved.push(...outcome?.saved || []);
      if (outcome?.status === "recorded") result.recorded += 1;
      if (outcome?.status === "duplicate") result.duplicates += 1;
    } catch (error) {
      saveFailed(row, error, clock());
    }
    await yieldToEventLoop();
  }
  if (saved.length) {
    const sent = saved.filter((watch) => !watch.older);
    // Older watches change Plekt only, so they do not start an Up Next push either.
    await invalidateHistoryDerivedCaches("plektCompanion", { skipUpNextAutoSync: !sent.length });
    for (const watch of sent) void prefetchWatchRecordAssets(watch);
  }
  result.more = !await stopped() && recordingDue(clock());
  return result;
}
