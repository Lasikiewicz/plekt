import { adminDb, getActiveUserDb } from "../db.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { BACKGROUND_BURST_MS, createBackgroundPacer, yieldToEventLoop } from "./eventLoop.js";
import { createPerUserState } from "./perUserState.js";
import { getSharedMetadataDb, purgeMigratedProviderCachesFromAdmin } from "./sharedMetadataStore.js";
import { ownsArtworkFiles } from "./userContext.js";
import { pruneLogArchive } from "./diagnosticLogger.js";
import { sweepOrphanArtwork } from "./diskMaintenance.js";
import { compactSharedMetadataStoreAsync, compactUserDatabaseAsync, truncateWal, withLockWait } from "./storageCompaction.js";
import { pruneHeldMoves } from "./managedProfileHolding.js";
import { pruneExpiredWatchAuditEvents } from "./watchAudit.js";
import { saveLostWatchCandidates } from "./lostWatches.js";

// SQLite's own planner statistics refresh. Cheap when there is little to do,
// and it keeps query plans current as tables grow, so it runs once a day.
export const DB_OPTIMIZE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const optimizeCadence = createPerUserState(() => ({ lastOptimizeAt: 0 }));

// Another process's lock stops the whole app while this waits, so routine work
// gives up quickly and leaves the rest for the next daily run.
const MAINTENANCE_LOCK_WAIT_MS = 250;

function finishDatabase(database) {
  database.pragma("journal_size_limit = 16777216");
  try {
    withLockWait(database, MAINTENANCE_LOCK_WAIT_MS, () => database.pragma("optimize"));
  } catch (error) {
    if (!String(error?.code || "").startsWith("SQLITE_BUSY")) throw error;
  }
  // Never a VACUUM here: it blocks every request for seconds on a large file.
  // The next startup gives the space back (docs/decisions.md 92).
  const checkpoint = truncateWal(database, { lockWaitMs: MAINTENANCE_LOCK_WAIT_MS });
  if (checkpoint.busy) console.log("Database maintenance left the write-ahead log for a later run: another connection is using it.");
  return checkpoint;
}

// Compression runs in short bursts with rests between them. No transaction is
// open during a rest, so requests and other jobs can write in between.
export async function runDatabaseMaintenance() {
  const isOwner = ownsArtworkFiles();
  const shared = isOwner ? getSharedMetadataDb() : null;
  const activeDb = getActiveUserDb();
  // A restore can start, or this user can be removed, during a rest.
  const shouldStop = () => !activeDb.open || isAuthoritativeRestoreActive();
  const compaction = { vacuum: false, sliceMs: BACKGROUND_BURST_MS, lockWaitMs: MAINTENANCE_LOCK_WAIT_MS, shouldStop, pause: createBackgroundPacer() };

  if (isOwner) purgeMigratedProviderCachesFromAdmin(adminDb);
  const sharedCompaction = shared ? await compactSharedMetadataStoreAsync(shared, compaction) : null;
  const userCompaction = await compactUserDatabaseAsync(activeDb, compaction);
  const result = {
    checkpoints: [],
    auditRowsPruned: 0,
    compaction: { user: userCompaction, ...(sharedCompaction ? { shared: sharedCompaction } : {}) },
  };
  if (shouldStop()) return { ...result, stopped: true };
  pruneHeldMoves();
  saveLostWatchCandidates();
  result.auditRowsPruned = pruneExpiredWatchAuditEvents();

  for (const database of [activeDb, ...(shared ? [shared] : [])]) {
    await yieldToEventLoop();
    if (shouldStop()) return { ...result, stopped: true };
    result.checkpoints.push(finishDatabase(database));
  }
  return { ...result, ...(isOwner ? { artwork: sweepOrphanArtwork(), logsRemoved: pruneLogArchive() } : {}) };
}

export async function runDbOptimizeIfDue(now = Date.now(), runOptimize = runDatabaseMaintenance) {
  const cadence = optimizeCadence();
  if (cadence.lastOptimizeAt && now - cadence.lastOptimizeAt < DB_OPTIMIZE_INTERVAL_MS) return { ran: false };
  cadence.lastOptimizeAt = now;
  await runOptimize();
  return { ran: true };
}
