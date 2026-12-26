// Personal sections of a watch-history backup: ratings, watchlist, playlists and
// Up Next choices, chosen by the install administrator for everyone (with an
// optional per-user override). No credentials, provider links or sync ledgers
// are ever included. A restore replaces each section the file holds:
// - ratings are restored locally; provider rating ledgers are kept, so nothing is
//   pushed and the next scan does not revert them;
// - the watchlist gets a restore revision and waits for "Publish restored watchlist";
// - playlists come back unlinked from media-server playlists.
import { db, parseJson, toJson } from "../db.js";
import { inRootScope } from "./sharedBackupScope.js";
import { createWatchlistRestoreRevision } from "./backup.js";
import { PERSONAL_BACKUP_SECTIONS, SECTION_TABLES, normalizeSections, tableExists } from "./personalSectionTables.js";

export { PERSONAL_BACKUP_SECTIONS };

const SHARED_ID = "watchBackupSections";
const USER_ID = "watchBackupUserSections";

const selectSetting = db.prepare("SELECT data FROM settings WHERE id = ?");
const upsertSetting = db.prepare(`
  INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);
const deleteSetting = db.prepare("DELETE FROM settings WHERE id = ?");

// The install administrator's shared choice. All four until it is first saved.
export function loadSharedBackupSections() {
  return inRootScope(() => {
    const stored = parseJson(selectSetting.get(SHARED_ID)?.data, null);
    return stored && Array.isArray(stored.sections) ? normalizeSections(stored.sections) : [...PERSONAL_BACKUP_SECTIONS];
  });
}

export function saveSharedBackupSections(sections) {
  const value = normalizeSections(sections);
  inRootScope(() => upsertSetting.run(SHARED_ID, toJson({ sections: value }), Date.now()));
  return value;
}

// The active user's override, or null when they follow the shared choice.
export function loadUserBackupSections() {
  const stored = parseJson(selectSetting.get(USER_ID)?.data, null);
  return stored && Array.isArray(stored.sections) ? normalizeSections(stored.sections) : null;
}

// null (or a non-array) clears the override.
export function saveUserBackupSections(sections) {
  if (!Array.isArray(sections)) {
    deleteSetting.run(USER_ID);
    return null;
  }
  const value = normalizeSections(sections);
  upsertSetting.run(USER_ID, toJson({ sections: value }), Date.now());
  return value;
}

export function backupSectionsStatus() {
  const shared = loadSharedBackupSections();
  const override = loadUserBackupSections();
  return { available: [...PERSONAL_BACKUP_SECTIONS], shared, override, effective: override || shared };
}

// { ratings: { personal_ratings: [rows] }, ... } for the chosen sections.
export function collectPersonalSections(sections = backupSectionsStatus().effective) {
  const personal = {};
  for (const section of normalizeSections(sections)) {
    personal[section] = {};
    for (const table of SECTION_TABLES[section]) {
      personal[section][table] = tableExists(db, table) ? db.prepare(`SELECT * FROM ${table}`).all() : [];
    }
  }
  return personal;
}

// After the transaction commits. Playlists need nothing here: their provider links
// are gone, so a playlist sync already queued finds nothing to push.
export function finishPersonalRestore(restored = []) {
  if (restored.includes("watchlist")) createWatchlistRestoreRevision();
}
