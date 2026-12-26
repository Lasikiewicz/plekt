import { db } from "../../db.js";
import { DELETION_COLUMNS } from "./historyTables.js";

// What backups keep for Plekt Companion: the user's remembered matches (full
// backups) and the record of deleted watches (full and watch-history backups).
// Tokens, the history id, first syncs, observations and watch links are never
// written to a backup.
const MATCH_COLUMNS = ["service", "service_item_id", "media_json", "created_at", "updated_at"];

export function companionBackupCollections(rawCollection) {
  return {
    companionMatches: rawCollection("companion_matches", "id", MATCH_COLUMNS),
    companionDeletions: rawCollection("companion_deletions", "id", DELETION_COLUMNS, { title: "", show_title: "" }),
  };
}

const selectDeletions = db.prepare(`SELECT id, ${DELETION_COLUMNS.join(", ")} FROM companion_deletions ORDER BY id`);

export function companionDeletionRows() {
  return selectDeletions.all();
}
