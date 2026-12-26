import { db } from "../../db.js";
import { createWatchHistoryBackup, limitSafetyBackups } from "../watchHistoryBackups.js";

// One watch-history backup per first sync, made just before its first watch is saved.
// Its name stays on the first sync, so a retry or a takeover reuses it.
const REASON = "pre_companion_first_sync";
const KEEP = 5;
const selectName = db.prepare("SELECT backup_name FROM companion_first_syncs WHERE service = ? AND profile_id = ?");
const saveName = db.prepare("UPDATE companion_first_syncs SET backup_name = ? WHERE service = ? AND profile_id = ? AND backup_name IS NULL");
const namesInUse = db.prepare("SELECT backup_name FROM companion_first_syncs WHERE state = 'importing' AND backup_name IS NOT NULL");

export function firstSyncNeedsBackup(service, profileId) {
  const row = selectName.get(service, profileId);
  return Boolean(row) && !row.backup_name;
}

/** Throws when the backup cannot be made, and then nothing of the first sync is saved. */
export async function backUpBeforeFirstSync(service, profileId, createBackup = createWatchHistoryBackup) {
  const { name } = await createBackup({ reason: REASON, mirrorRemote: false });
  saveName.run(name, service, profileId);
  limitSafetyBackups(REASON, KEEP, namesInUse.all().map((row) => row.backup_name));
}
