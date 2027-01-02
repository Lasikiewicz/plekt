import { db, parseJson, refreshDataVersion } from "../db.js";
import { markIdentityRepairGeneration } from "./upNextCache.js";
import { activeSyncOperation } from "./configStore.js";
import { getActiveWizardRun } from "./syncWizardStore.js";
import { createPlektBackup } from "./plektBackups.js";
import { invalidateHistoryDerivedCaches } from "./dataRepo.js";
import { classifyTitleOnlyMovies, loadIdentityRows, parseSources, scanIdentityRepair, storeIdentityState, runIdentityRepairScan } from "./identityRepairScan.js";

// Remake-film identity repair (plan/active/full-sync-convergence/step6-wizard-ui-verification.md).
//
// A movie stored under a title-only key (`movie:...:title:<slug>`) has no
// IMDb, TMDB or TVDB id. When an ID-keyed row for the same title exists, the
// two are probably one film. When the title belongs to more than one film
// (Moana 2016 and 2026) nothing may be assumed.
//
// Apply half. See identityRepairScan.js for the classes and the read-only scan.
// Apply is user-triggered only, backs up first, merges "mergeable" rows and
// never changes "review" rows. It touches only Plekt's own database.

// Merges a title-only playstate row into its ID-keyed sibling, or rekeys it
// onto the sibling's ids when no playstate row exists for that identity.
export function mergePlaystate(database, entry, now) {
  const title = database.prepare("SELECT * FROM playstate WHERE media_key = ?").get(entry.key);
  if (!title) return 0;
  const target = database.prepare("SELECT * FROM playstate WHERE media_key = ?").get(entry.siblingKey);
  if (!target) {
    const { imdb, tmdb, tvdb } = entry.siblingIds || {};
    return database.prepare("UPDATE playstate SET media_key = ?, imdb_id = ?, tmdb_id = ?, tvdb_id = ?, updated_at = ? WHERE media_key = ?")
      .run(entry.siblingKey, imdb || null, tmdb || null, tvdb || null, now, entry.key).changes;
  }
  const sources = [...new Set([...parseSources(target.sources), ...parseSources(title.sources)])].sort();
  // The ID-keyed row stays authoritative for state and date. It only gains
  // sources, and a date or poster it lacks.
  const watchedAt = target.watched_at || (target.state === title.state ? title.watched_at : null) || null;
  const poster = target.poster_url || title.poster_url || null;
  database.prepare("UPDATE playstate SET sources = ?, watched_at = ?, poster_url = ? WHERE media_key = ?")
    .run(JSON.stringify(sources), watchedAt, poster, entry.siblingKey);
  return database.prepare("DELETE FROM playstate WHERE media_key = ?").run(entry.key).changes;
}

function rekeyWatchHistory(database, entry, now) {
  const { imdb, tmdb, tvdb } = entry.siblingIds || {};
  return database.prepare("UPDATE watch_history SET media_key = ?, imdb_id = ?, tmdb_id = ?, tvdb_id = ?, updated_at = ? WHERE media_key = ? AND media_type = 'movie' AND title_lower = ?")
    .run(entry.siblingKey, imdb || null, tmdb || null, tvdb || null, now, entry.key, entry.titleLower).changes;
}

// Reuses the existing busy signals: the shared sync-operation row (force sync,
// scheduled sync, rebuild, any restore; configStore.activeSyncOperation) and the
// active Full Sync wizard run (syncWizardStore.getActiveWizardRun). Synchronous,
// so it can run again inside the write transaction.
export function identityRepairBusyReason(database = db) {
  const runtime = parseJson(database.prepare("SELECT data FROM runtime_state WHERE id = 'main'").get()?.data, {}) || {};
  const operation = activeSyncOperation(runtime);
  if (operation) return `a ${operation.kind} operation is running`;
  if (getActiveWizardRun()) return "a Full Sync wizard run is active";
  return "";
}

function assertNotBusy(database, isBusy) {
  const reason = isBusy(database);
  if (reason) throw Object.assign(new Error(`Identity repair was not applied because ${reason}. Try again when it finishes.`), { status: 409, code: "SYNC_BUSY" });
}

function mergeableEntries(database) {
  const { titleRows, idRows } = loadIdentityRows(database);
  return classifyTitleOnlyMovies(titleRows, idRows).filter((entry) => entry.class === "mergeable");
}

// User-triggered. Refuses (409) while a sync, restore or wizard run is active.
// Backs up first, then re-classifies from the current rows INSIDE the write
// transaction and merges only what is mergeable at that moment. Any error in the
// transaction rolls everything back. Throws before writing when the backup fails.
export async function applyIdentityRepair({
  database = db,
  backup = (options) => createPlektBackup(options),
  invalidate = (reason) => invalidateHistoryDerivedCaches(reason, { skipUpNextAutoSync: true }),
  isBusy = identityRepairBusyReason,
  now = Date.now(),
} = {}) {
  assertNotBusy(database, isBusy);
  if (!mergeableEntries(database).length) {
    const scan = runIdentityRepairScan({ database, now });
    return { backup: null, merged: { playstate: 0, watch_history: 0 }, left: scan.totals.review, scan };
  }

  let backupResult;
  try {
    backupResult = await backup({ reason: "identity-repair" });
  } catch (error) {
    const wrapped = new Error(`Backup failed, so nothing was changed: ${error?.message || error}`);
    wrapped.status = 409;
    throw wrapped;
  }

  const merged = { playstate: 0, watch_history: 0 };
  database.transaction(() => {
    // The backup took time; a run may have started and rows may have changed.
    assertNotBusy(database, isBusy);
    for (const entry of mergeableEntries(database)) {
      if (entry.table === "playstate") merged.playstate += mergePlaystate(database, entry, now) ? 1 : 0;
      else if (entry.table === "watch_history") merged.watch_history += rekeyWatchHistory(database, entry, now);
    }
  }).immediate();
  if (merged.playstate || merged.watch_history) {
    await invalidate("identityRepair");
    markIdentityRepairGeneration(refreshDataVersion());
  }

  const backupName = backupResult?.name || null;
  const scan = scanIdentityRepair({ database, now });
  storeIdentityState({ scan, lastApplied: { at: now, backup: backupName, merged } }, database, now);
  return { backup: backupName, merged, left: scan.totals.review, scan };
}
