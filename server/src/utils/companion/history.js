import crypto from "node:crypto";
import { db } from "../../db.js";
import { replaceCompanionHistoryIn } from "./historyTables.js";

// The history id names one version of this user's watch history. The extension
// sends it with every write, so items it read before a wipe or restore are
// refused afterwards. It is never part of a backup.
const selectState = db.prepare("SELECT history_id, changed_at, last_upload_at FROM companion_state WHERE id = 1");
const createState = db.prepare("INSERT OR IGNORE INTO companion_state (id, history_id, changed_at) VALUES (1, ?, ?)");
const markUpload = db.prepare("UPDATE companion_state SET last_upload_at = ? WHERE id = 1");
const selectJob = db.prepare("SELECT job_json FROM companion_state WHERE id = 1").pluck();
const saveJob = db.prepare("UPDATE companion_state SET job_json = ? WHERE id = 1");

export function companionState() {
  const row = selectState.get();
  if (row) return row;
  createState.run(crypto.randomUUID(), Date.now());
  return selectState.get();
}

export function noteCompanionUpload(now) {
  markUpload.run(now);
}

/** What the Companion job last said about itself. Saved, because the page can be served by another process than the job. */
export const companionJobStatus = () => JSON.parse(selectJob.get() || "{}");

export function noteCompanionJob(change) {
  companionState();
  saveJob.run(JSON.stringify({ ...companionJobStatus(), ...change }));
}

// Call it inside the transaction that wipes or replaces watch history.
export function replaceCompanionHistory(now = Date.now()) {
  replaceCompanionHistoryIn(db, now);
}
