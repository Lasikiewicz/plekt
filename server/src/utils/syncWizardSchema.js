// Schema for the resumable Full Sync wizard. Lives outside db.js (a
// grandfathered file) and is registered as one migration. Every table lives in
// the tenant's own database, so rows never cross tenants.
export const SYNC_WIZARD_MIGRATION_ID = 74;

export const syncWizardMigration = {
  id: SYNC_WIZARD_MIGRATION_ID,
  up(database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS sync_wizard_runs (
        id TEXT PRIMARY KEY,
        stage TEXT NOT NULL,
        stage_status TEXT NOT NULL DEFAULT 'idle',
        active INTEGER NOT NULL DEFAULT 1,
        scope_json TEXT NOT NULL DEFAULT '{}',
        snapshot_json TEXT NOT NULL DEFAULT 'null',
        plekt_revision INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT NOT NULL DEFAULT 'null',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_wizard_one_active_run
        ON sync_wizard_runs(active) WHERE active = 1;
      CREATE TABLE IF NOT EXISTS sync_wizard_scan_units (
        run_id TEXT NOT NULL REFERENCES sync_wizard_runs(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        cursor_json TEXT NOT NULL DEFAULT '{}',
        item_count INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        fingerprint TEXT NOT NULL DEFAULT '',
        inventory_json TEXT,
        error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, connection_id, library_id)
      );
      CREATE TABLE IF NOT EXISTS sync_wizard_previews (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES sync_wizard_runs(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'current',
        plekt_revision INTEGER NOT NULL DEFAULT 0,
        fingerprints_json TEXT NOT NULL DEFAULT '{}',
        summary_json TEXT NOT NULL DEFAULT '{}',
        approved_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_wizard_previews_run ON sync_wizard_previews(run_id, stage, status);
      CREATE TABLE IF NOT EXISTS sync_wizard_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES sync_wizard_runs(id) ON DELETE CASCADE,
        preview_id TEXT NOT NULL REFERENCES sync_wizard_previews(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        connection_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        outcome_json TEXT NOT NULL DEFAULT 'null',
        error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        UNIQUE (preview_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_sync_wizard_actions_status ON sync_wizard_actions(preview_id, status, id);
    `);
  },
};

// Raw provider pages (and Silo per-item details) of an in-progress scan unit, so a
// restart replays them instead of fetching them again. Cleared when the unit
// completes, fails closed or is reset.
export const syncWizardScanPagesMigration = {
  id: 75,
  up(database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS sync_wizard_scan_pages (
        run_id TEXT NOT NULL REFERENCES sync_wizard_runs(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        page_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, connection_id, library_id, page_key)
      );
    `);
  },
};

// Fencing token for the worker that executes a stage: each worker that starts a stage
// bumps the epoch, and every write it makes must still match it.
export const syncWizardLeaseMigration = {
  id: 76,
  up(database) {
    const columns = new Set(database.pragma("table_info(sync_wizard_runs)").map((column) => column.name));
    if (!columns.has("lease_epoch")) database.exec("ALTER TABLE sync_wizard_runs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("lease_owner")) database.exec("ALTER TABLE sync_wizard_runs ADD COLUMN lease_owner TEXT NOT NULL DEFAULT ''");
  },
};

// Partial approval: a held action is part of an approved preview but not yet approved itself.
export const syncWizardHeldActionsMigration = {
  id: 77,
  up(database) {
    const columns = new Set(database.pragma("table_info(sync_wizard_actions)").map((column) => column.name));
    if (!columns.has("held")) database.exec("ALTER TABLE sync_wizard_actions ADD COLUMN held INTEGER NOT NULL DEFAULT 0");
  },
};

export const syncWizardMigrations = [syncWizardMigration, syncWizardScanPagesMigration, syncWizardLeaseMigration, syncWizardHeldActionsMigration];
