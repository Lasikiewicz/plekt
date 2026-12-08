import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";

test("startup replaces an incompatible snapshot cache while preserving its old rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-snapshot-migration-"));
  const dbPath = path.join(dir, "plekt.db");
  try {
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER);
      INSERT INTO schema_migrations VALUES (71, 1);
      CREATE TABLE up_next_removal_snapshots (
        provider TEXT NOT NULL, connection_id TEXT NOT NULL, scope_key TEXT NOT NULL,
        scope_json TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'idle', continuity_valid INTEGER NOT NULL DEFAULT 0,
        items_json TEXT NOT NULL DEFAULT '{}', last_success_at INTEGER,
        started_at INTEGER, updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, connection_id, scope_key)
      );
      INSERT INTO up_next_removal_snapshots VALUES ('plex', 'one', 'scope', '{}', 3, 'succeeded', 1, '{"kept":true}', 10, 9, 11);
    `);
    legacy.close();
    const start = () => spawnSync(process.execPath, ["-e", "import('./server/src/utils/upNextRemovalSnapshots.js')"], {
      cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir }, encoding: "utf8",
    });
    const first = start();
    assert.equal(first.status, 0, first.stderr);
    const second = start();
    assert.equal(second.status, 0, second.stderr);
    const migrated = new Database(dbPath, { readonly: true });
    assert.equal(migrated.prepare("SELECT items_json FROM up_next_removal_snapshots_legacy").get().items_json, '{"kept":true}');
    assert.equal(migrated.prepare("SELECT count(*) AS count FROM up_next_removal_snapshots").get().count, 0);
    const columns = migrated.pragma("table_info(up_next_removal_snapshots)");
    assert.ok(columns.some(({ name }) => name === "ids_json"));
    assert.deepEqual(columns.filter(({ pk }) => pk).sort((a, b) => a.pk - b.pk).map(({ name }) => name), ["provider", "connection_id"]);
    assert.ok(migrated.prepare("SELECT 1 FROM schema_migrations WHERE id = 72").get());
    migrated.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
