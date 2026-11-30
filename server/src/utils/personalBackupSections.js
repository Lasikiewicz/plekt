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

export const PERSONAL_BACKUP_SECTIONS = ["ratings", "watchlist", "lists", "upNext"];

// Tables per section, in insert order (parents first).
const SECTION_TABLES = {
  ratings: ["personal_ratings"],
  watchlist: ["personal_watchlist", "personal_watchlist_mutations"],
  lists: ["personal_lists", "personal_list_items", "personal_list_item_exclusions", "personal_list_handoffs"],
  upNext: ["up_next_dismissals", "up_next_manual_shows", "recommendation_exclusions"],
};

const SHARED_ID = "watchBackupSections";
const USER_ID = "watchBackupUserSections";

const selectSetting = db.prepare("SELECT data FROM settings WHERE id = ?");
const upsertSetting = db.prepare(`
  INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);
const deleteSetting = db.prepare("DELETE FROM settings WHERE id = ?");

export function normalizeSections(value) {
  const list = Array.isArray(value) ? value.map((item) => String(item || "").trim()) : [];
  return PERSONAL_BACKUP_SECTIONS.filter((section) => list.includes(section));
}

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

function tableExists(table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function tableColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

// { ratings: { personal_ratings: [rows] }, ... } for the chosen sections.
export function collectPersonalSections(sections = backupSectionsStatus().effective) {
  const personal = {};
  for (const section of normalizeSections(sections)) {
    personal[section] = {};
    for (const table of SECTION_TABLES[section]) {
      personal[section][table] = tableExists(table) ? db.prepare(`SELECT * FROM ${table}`).all() : [];
    }
  }
  return personal;
}

export function personalSectionCounts(personal = {}) {
  const counts = {};
  for (const section of normalizeSections(Object.keys(personal || {}))) {
    counts[section] = Object.values(personal[section] || {}).reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
  }
  return counts;
}

export function validatePersonalSections(personal) {
  if (personal == null) return;
  if (typeof personal !== "object" || Array.isArray(personal)) throw new Error("Backup personal data is invalid");
  for (const [section, tables] of Object.entries(personal)) {
    if (!SECTION_TABLES[section]) throw new Error(`Backup has an unknown section: ${section}`);
    for (const [table, rows] of Object.entries(tables || {})) {
      if (!SECTION_TABLES[section].includes(table) || !Array.isArray(rows)) throw new Error(`Backup section ${section} is invalid`);
    }
  }
}

function insertRows(table, rows = []) {
  if (!rows.length || !tableExists(table)) return;
  const columns = new Set(tableColumns(table));
  for (const row of rows) {
    const keys = Object.keys(row || {}).filter((key) => columns.has(key));
    if (!keys.length) continue;
    db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
      .run(...keys.map((key) => row[key]));
  }
}

function clearTables(tables) {
  for (const table of tables) if (tableExists(table)) db.prepare(`DELETE FROM ${table}`).run();
}

function restoreRatings(tables) {
  clearTables(["personal_ratings"]);
  // Undelivered intents from before the restore would push values that no longer match.
  if (tableExists("personal_rating_sync_queue")) {
    db.prepare("DELETE FROM personal_rating_sync_queue WHERE status IN ('pending', 'failed', 'reauth_required', 'held')").run();
  }
  insertRows("personal_ratings", tables.personal_ratings);
}

function restoreWatchlist(tables) {
  clearTables(["personal_watchlist", "personal_watchlist_mutations"]);
  insertRows("personal_watchlist", tables.personal_watchlist);
  insertRows("personal_watchlist_mutations", tables.personal_watchlist_mutations);
  const highest = Math.max(0, ...(tables.personal_watchlist_mutations || []).map((row) => Number(row.canonical_revision) || 0));
  db.prepare("UPDATE personal_watchlist_meta SET revision = MAX(revision, ?), updated_at = ? WHERE id = 1").run(highest, Date.now());
  // Same as a full-backup restore: old provider observations are not current truth.
  if (tableExists("personal_watchlist_provider_items")) {
    db.prepare(`
      UPDATE personal_watchlist_provider_items
      SET remote_state = 'unknown', sync_status = 'unknown', last_confirmed_present_at = NULL,
          last_seen_at = NULL, last_complete_generation = NULL, last_outbound_state = NULL,
          last_outbound_intent_id = NULL, last_outbound_at = NULL, last_error = NULL, updated_at = ?
    `).run(Date.now());
  }
}

function restoreLists(tables) {
  // Deleting the lists cascades to items, exclusions, handoffs, provider links and
  // availability; ledgers and held changes for those links go too (decision 6).
  clearTables(["personal_list_entry_ledger", "personal_list_held_changes", "personal_lists"]);
  for (const table of SECTION_TABLES.lists) {
    const rows = table === "personal_lists"
      ? (tables.personal_lists || []).map((row) => ({ ...row, rule_hold_json: null, rule_error: null }))
      : tables[table];
    insertRows(table, rows);
  }
}

function restoreUpNext(tables) {
  clearTables(SECTION_TABLES.upNext);
  for (const table of SECTION_TABLES.upNext) insertRows(table, tables[table]);
}

const RESTORERS = { ratings: restoreRatings, watchlist: restoreWatchlist, lists: restoreLists, upNext: restoreUpNext };

// Runs inside the caller's transaction. Returns the sections it replaced.
export function replacePersonalSections(personal = {}) {
  const restored = normalizeSections(Object.keys(personal || {}));
  for (const section of restored) RESTORERS[section](personal[section] || {});
  return restored;
}

// After the transaction commits. Playlists need nothing here: their provider links
// are gone, so a playlist sync already queued finds nothing to push.
export function finishPersonalRestore(restored = []) {
  if (restored.includes("watchlist")) createWatchlistRestoreRevision();
}
