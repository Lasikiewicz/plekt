import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-db-maintenance-");

const { runDbOptimizeIfDue, runDatabaseMaintenance, DB_OPTIMIZE_INTERVAL_MS } = await import("../server/src/utils/dbMaintenance.js");
const { hasPendingDatabaseUpgrade, startStartupDatabaseUpgrade } = await import("../server/src/utils/storageUpgrade.js");
const { adminDb, db, getActiveUserDb } = await import("../server/src/db.js");
const { closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { getSharedMetadataDb } = await import("../server/src/utils/sharedMetadataStore.js");
const { DATA_DIR } = await import("../server/src/paths.js");
const { sweepOrphanArtwork } = await import("../server/src/utils/diskMaintenance.js");

test("PRAGMA optimize runs at most once per interval", async () => {
  let calls = 0;
  const optimize = () => { calls += 1; };
  const start = Date.now() + 10 * DB_OPTIMIZE_INTERVAL_MS;

  assert.equal((await runDbOptimizeIfDue(start, optimize)).ran, true);
  assert.equal((await runDbOptimizeIfDue(start + 60_000, optimize)).ran, false);
  assert.equal((await runDbOptimizeIfDue(start + DB_OPTIMIZE_INTERVAL_MS - 1, optimize)).ran, false);
  assert.equal((await runDbOptimizeIfDue(start + DB_OPTIMIZE_INTERVAL_MS, optimize)).ran, true);
  assert.equal(calls, 2);
});

test("a failed maintenance attempt is not retried every minute", async () => {
  let calls = 0;
  const start = Date.now() + 20 * DB_OPTIMIZE_INTERVAL_MS;
  const optimize = () => { calls += 1; throw new Error("maintenance failed"); };
  await assert.rejects(async () => runDbOptimizeIfDue(start, optimize), /maintenance failed/);
  assert.equal((await runDbOptimizeIfDue(start + 60_000, optimize)).ran, false);
  assert.equal(calls, 1);
  await assert.rejects(async () => runDbOptimizeIfDue(start + DB_OPTIMIZE_INTERVAL_MS, optimize), /maintenance failed/);
  assert.equal(calls, 2);
});

test("daily maintenance truncates both database WALs", async () => {
  const shared = getSharedMetadataDb();
  for (const database of [db, shared]) {
    database.pragma("wal_autocheckpoint = 0");
    database.exec("CREATE TABLE IF NOT EXISTS maintenance_probe (data TEXT)");
    database.prepare("INSERT INTO maintenance_probe VALUES (?)").run("x".repeat(200000));
    assert.ok(fs.statSync(`${database.name}-wal`).size > 0);
  }
  await runDatabaseMaintenance();
  for (const database of [db, shared]) {
    assert.equal(fs.statSync(`${database.name}-wal`).size, 0);
    assert.equal(database.pragma("journal_size_limit", { simple: true }), 16777216);
  }
});

test("artwork sweep preserves every user's references and unknown or temporary files", () => {
  const mediaDir = path.join(DATA_DIR, "sweep-test");
  const posters = path.join(mediaDir, "posters");
  fs.mkdirSync(posters, { recursive: true });
  const kept = `${"a".repeat(40)}.webp`;
  const orphan = `${"b".repeat(64)}.jpg`;
  for (const name of [kept, orphan, "upload.jpg", `${orphan}.tmp`]) fs.writeFileSync(path.join(posters, name), "image");
  const settled = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(path.join(posters, orphan), settled, settled);
  const fakeDb = (rows) => ({ prepare: () => ({ all: () => rows }) });
  assert.deepEqual(sweepOrphanArtwork({ mediaDir, databases: [fakeDb([]), fakeDb([{ storage_path: `posters/${kept}` }])] }), { removed: 1 });
  assert.deepEqual(fs.readdirSync(posters).sort(), [kept, "upload.jpg", `${orphan}.tmp`].sort());
});

const TEXT_PAYLOAD = JSON.stringify({ note: "diagnostic detail ".repeat(60) });
const addTextPayload = (database) => database
  .prepare("INSERT INTO watch_audit_events (created_at, timestamp, event_type, payload) VALUES (?, ?, 'test', ?)")
  .run(Date.now(), Date.now(), TEXT_PAYLOAD).lastInsertRowid;
const payloadType = (database, id) => database.prepare("SELECT typeof(payload) FROM watch_audit_events WHERE id = ?").pluck().get(id);
const rewritten = [];
for (const database of [adminDb, getSharedMetadataDb()]) {
  const exec = database.exec.bind(database);
  database.exec = (sql) => {
    if (/^VACUUM\b/.test(sql)) rewritten.push(path.basename(database.name));
    return exec(sql);
  };
}

test("compressing one row or pruning one plan does not rewrite the database", async () => {
  const shared = getSharedMetadataDb();
  rewritten.length = 0;
  const id = addTextPayload(adminDb);
  shared.prepare("INSERT INTO omdb_cache (id, data, updated_at_ms) VALUES ('tt159', ?, 1)").run(TEXT_PAYLOAD);
  await runDatabaseMaintenance();
  assert.equal(payloadType(adminDb, id), "blob");
  assert.equal(shared.prepare("SELECT typeof(data) FROM omdb_cache WHERE id = 'tt159'").pluck().get(), "blob");
  assert.deepEqual(rewritten, []);

  adminDb.prepare("INSERT INTO settings (id, data, updated_at) VALUES ('tracker-full-sync-plan:simkl', ?, 1)").run(JSON.stringify({ expiresAt: 1 }));
  await runDatabaseMaintenance();
  assert.equal(adminDb.prepare("SELECT COUNT(*) FROM settings WHERE id = 'tracker-full-sync-plan:simkl'").pluck().get(), 0);
  assert.deepEqual(rewritten, []);
});

function freeManyPages(database, table) {
  database.exec(`CREATE TABLE ${table} (data BLOB)`);
  const insert = database.prepare(`INSERT INTO ${table} VALUES (zeroblob(1048576))`);
  database.transaction(() => { for (let i = 0; i < 20; i += 1) insert.run(); })();
  database.exec(`DROP TABLE ${table}`);
}

test("freed space is left for the next startup, and a reader defers only the checkpoint", async () => {
  freeManyPages(adminDb, "freed_pages");
  rewritten.length = 0;
  const reader = new Database(adminDb.name, { readonly: true });
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM settings").get();
    addTextPayload(adminDb);
    const result = await runDatabaseMaintenance();
    assert.equal(result.checkpoints[0].busy, true);
    assert.equal(adminDb.pragma("busy_timeout", { simple: true }), 5000);
  } finally {
    reader.close();
  }

  const result = await runDatabaseMaintenance();
  assert.equal(result.checkpoints[0].busy, false);
  assert.equal(fs.statSync(`${adminDb.name}-wal`).size, 0);
  assert.deepEqual(rewritten, [], "a daily run never rewrites a file, even over both thresholds");
  assert.equal(hasPendingDatabaseUpgrade(), true, "the next startup does it");

  const sizeBefore = fs.statSync(adminDb.name).size;
  await startStartupDatabaseUpgrade();
  assert.ok(fs.statSync(adminDb.name).size < sizeBefore - 16 * 1024 * 1024);
  assert.equal(hasPendingDatabaseUpgrade(), false);
  assert.equal(adminDb.pragma("integrity_check", { simple: true }), "ok");
});

test("overlapping runs each stay in their own user's database, and one whose user is removed stops", async () => {
  const names = ["ann", "ben", "cara"];
  const databases = names.map((name) => runWithUserContext({ name }, () => getActiveUserDb()));
  const ids = databases.map((database) => addTextPayload(database));
  const runs = names.map((name) => runWithUserContext({ name }, () => runDatabaseMaintenance()));
  closeTenantDatabase(path.dirname(databases[2].name));
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((result) => Boolean(result.stopped)), [false, false, true]);
  assert.equal(payloadType(databases[0], ids[0]), "blob");
  assert.equal(payloadType(databases[1], ids[1]), "blob");
  assert.equal(databases[2].open, false);
});
