// The tables behind each personal backup section, and replacing them from a backup.
// Database-free, so the restore worker can use it on its own connection.
export const PERSONAL_BACKUP_SECTIONS = ["ratings", "watchlist", "lists", "upNext"];

// Tables per section, in insert order (parents first).
export const SECTION_TABLES = {
  ratings: ["personal_ratings"],
  watchlist: ["personal_watchlist", "personal_watchlist_mutations"],
  lists: ["personal_lists", "personal_list_items", "personal_list_item_exclusions", "personal_list_handoffs"],
  upNext: ["up_next_dismissals", "up_next_manual_shows", "recommendation_exclusions"],
};

export function normalizeSections(value) {
  const list = Array.isArray(value) ? value.map((item) => String(item || "").trim()) : [];
  return PERSONAL_BACKUP_SECTIONS.filter((section) => list.includes(section));
}

export function tableExists(database, table) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function tableColumns(database, table) {
  return database.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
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

function insertRows(database, table, rows = []) {
  if (!rows.length || !tableExists(database, table)) return;
  const columns = new Set(tableColumns(database, table));
  for (const row of rows) {
    const keys = Object.keys(row || {}).filter((key) => columns.has(key));
    if (!keys.length) continue;
    database.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
      .run(...keys.map((key) => row[key]));
  }
}

function clearTables(database, tables) {
  for (const table of tables) if (tableExists(database, table)) database.prepare(`DELETE FROM ${table}`).run();
}

function restoreRatings(database, tables) {
  clearTables(database, ["personal_ratings"]);
  // Undelivered intents from before the restore would push values that no longer match.
  if (tableExists(database, "personal_rating_sync_queue")) {
    database.prepare("DELETE FROM personal_rating_sync_queue WHERE status IN ('pending', 'failed', 'reauth_required', 'held')").run();
  }
  insertRows(database, "personal_ratings", tables.personal_ratings);
}

function restoreWatchlist(database, tables) {
  clearTables(database, ["personal_watchlist", "personal_watchlist_mutations"]);
  insertRows(database, "personal_watchlist", tables.personal_watchlist);
  insertRows(database, "personal_watchlist_mutations", tables.personal_watchlist_mutations);
  const highest = Math.max(0, ...(tables.personal_watchlist_mutations || []).map((row) => Number(row.canonical_revision) || 0));
  database.prepare("UPDATE personal_watchlist_meta SET revision = MAX(revision, ?), updated_at = ? WHERE id = 1").run(highest, Date.now());
  // Same as a full-backup restore: old provider observations are not current truth.
  if (tableExists(database, "personal_watchlist_provider_items")) {
    database.prepare(`
      UPDATE personal_watchlist_provider_items
      SET remote_state = 'unknown', sync_status = 'unknown', last_confirmed_present_at = NULL,
          last_seen_at = NULL, last_complete_generation = NULL, last_outbound_state = NULL,
          last_outbound_intent_id = NULL, last_outbound_at = NULL, last_error = NULL, updated_at = ?
    `).run(Date.now());
  }
}

function restoreLists(database, tables) {
  // Deleting the lists cascades to items, exclusions, handoffs, provider links and
  // availability; ledgers and held changes for those links go too (decision 6).
  clearTables(database, ["personal_list_entry_ledger", "personal_list_held_changes", "personal_lists"]);
  for (const table of SECTION_TABLES.lists) {
    const rows = table === "personal_lists"
      ? (tables.personal_lists || []).map((row) => ({ ...row, rule_hold_json: null, rule_error: null }))
      : tables[table];
    insertRows(database, table, rows);
  }
}

function restoreUpNext(database, tables) {
  clearTables(database, SECTION_TABLES.upNext);
  for (const table of SECTION_TABLES.upNext) insertRows(database, table, tables[table]);
}

const RESTORERS = { ratings: restoreRatings, watchlist: restoreWatchlist, lists: restoreLists, upNext: restoreUpNext };

// Runs inside the caller's transaction. Returns the sections it replaced.
export function replacePersonalSections(database, personal = {}) {
  const restored = normalizeSections(Object.keys(personal || {}));
  for (const section of restored) RESTORERS[section](database, personal[section] || {});
  return restored;
}
