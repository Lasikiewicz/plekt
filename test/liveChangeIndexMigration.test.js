import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { resolveDbPath } from "../server/src/paths.js";

const INDEX = "idx_live_change_events_cursor";
const root = path.resolve(import.meta.dirname, "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-live-change-index-"));
const userDir = path.join(dataDir, "users", "alice");
const files = [dataDir, userDir];
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// One start of the app's databases: the administrator's, then a user's.
function start(before = "", after = "") {
  const script = `${before}
    const { db } = await import("./server/src/db.js");
    const { openTenantDatabase } = await import("./server/src/utils/tenantDatabase.js");
    openTenantDatabase(${JSON.stringify(userDir)});
    ${after}
    db.close();`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env: { ...process.env, DATA_DIR: dataDir, NODE_TEST_CONTEXT: "" }, encoding: "utf8" });
}
function each(work) {
  return files.map((folder) => {
    const database = new Database(resolveDbPath(folder));
    try { return work(database); } finally { database.close(); }
  });
}
const state = () => each((database) => ({
  index: Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(INDEX)),
  applied: database.prepare("SELECT COUNT(*) FROM schema_migrations WHERE id = 92").pluck().get(),
  events: database.prepare("SELECT COUNT(*) || ':' || SUM(id) FROM live_change_events").pluck().get(),
}));

test("the duplicate change log index goes once, in every user's database, and an interrupted upgrade starts over", () => {
  assert.equal(start().status, 0);
  assert.deepEqual(state().map(({ index, applied }) => [index, applied]), [[false, 1], [false, 1]], "a new database never has it");

  each((database) => {
    database.exec(`CREATE INDEX ${INDEX} ON live_change_events(id); DELETE FROM schema_migrations WHERE id = 92`);
    const add = database.prepare("INSERT INTO live_change_events (source_table, change_kind, created_at) VALUES ('watch_history', 'upsert', 1)");
    for (let i = 0; i < 50; i += 1) add.run();
  });
  const old = state();
  assert.deepEqual(old.map(({ index, applied }) => [index, applied]), [[true, 0], [true, 0]]);

  const stopped = start(`
    const { default: Database } = await import("better-sqlite3");
    const exec = Database.prototype.exec;
    Database.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql.includes("DROP INDEX IF EXISTS ${INDEX}")) process.kill(process.pid, "SIGKILL");
      return result;
    };`);
  assert.notEqual(stopped.status, 0);
  assert.deepEqual(state(), old, "a stop half way leaves the database as it was");

  for (let restart = 0; restart < 2; restart += 1) {
    const run = start();
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(state(), old.map((entry) => ({ ...entry, index: false, applied: 1 })));
  }

  // An older version creates the index again on its start; nothing else differs for it.
  each((database) => database.exec(`CREATE INDEX IF NOT EXISTS ${INDEX} ON live_change_events(id)`));
  assert.equal(start().status, 0);
  assert.deepEqual(state().map(({ applied, events }) => [applied, events]), old.map(({ events }) => [1, events]));
});

test("change log reads and pruning seek without the index, also once statistics exist", () => {
  each((database) => {
    const add = database.prepare("INSERT INTO live_change_events (source_table, change_kind, record_id, created_at) VALUES ('watch_history', 'upsert', ?, ?)");
    database.transaction(() => { for (let i = 0; i < 3_000; i += 1) add.run(`row-${i}`, 1_000 + i); })();
    const plan = (sql, ...values) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((row) => row.detail).join(" | ");
    database.exec(`DROP INDEX IF EXISTS ${INDEX}`);
    for (const analyzed of [false, true]) {
      if (analyzed) database.exec("ANALYZE");
      assert.match(plan("SELECT id, record_id FROM live_change_events WHERE id > ? ORDER BY id ASC LIMIT ?", 100, 50), /^SEARCH live_change_events USING INTEGER PRIMARY KEY \(rowid>\?\)$/);
      assert.match(plan("SELECT DISTINCT record_id FROM live_change_events WHERE id > ? AND source_table = 'watch_history' LIMIT ?", 100, 50), /USING INTEGER PRIMARY KEY/);
      assert.doesNotMatch(plan("SELECT (SELECT MIN(id) FROM live_change_events) AS first, (SELECT MAX(id) FROM live_change_events) AS last"), /SCAN live_change_events/);
      const byCount = plan("DELETE FROM live_change_events WHERE id < (SELECT MAX(id) - ? FROM live_change_events)", 20);
      assert.match(byCount, /USING INTEGER PRIMARY KEY \(rowid<\?\)/);
      assert.doesNotMatch(byCount, /SCAN/);
      assert.match(plan("DELETE FROM live_change_events WHERE created_at < ?", 1_010), /idx_live_change_events_created/);
    }
  });
});

test("a concurrent prune cannot hide a change between reading the log bounds and entries", () => {
  const run = start("", `
    const { default: Database } = await import("better-sqlite3");
    const assert = (await import("node:assert/strict")).default;
    const { historyChangesSince } = await import("./server/src/utils/historyChangeLog.js");
    const writer = new Database(db.name);
    const insert = writer.prepare("INSERT INTO live_change_events (source_table, change_kind, record_id, created_at) VALUES ('watch_history', 'upsert', ?, 1)");
    const cursor = Number(insert.run("cursor").lastInsertRowid);
    const changed = Number(insert.run("changed").lastInsertRowid);
    insert.run("later");
    const prototype = Object.getPrototypeOf(insert);
    const get = prototype.get;
    let pruned = false;
    prototype.get = function (...args) {
      const result = get.apply(this, args);
      if (!pruned && this.source.includes(" AS first,")) {
        writer.prepare("DELETE FROM live_change_events WHERE id <= ?").run(changed);
        pruned = true;
      }
      return result;
    };
    try {
      assert.deepEqual(historyChangesSince(cursor, 10).ids, new Set(["changed", "later"]));
      assert.equal(pruned, true);
    } finally {
      prototype.get = get;
      writer.close();
    }`);
  assert.equal(run.status, 0, run.stderr);
});
