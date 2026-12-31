import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";
import { buildSizeReport, describeDatabase } from "../scripts/database-size-report.js";

const dataDir = makeTempDataDir("plekt-secretfolder-");
const SECRETS = ["secretfolder", "secretuser", "Secret Title", "tt7654321", "Secret Table"];

function seed(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const database = new Database(file);
  database.pragma("journal_mode = WAL");
  database.exec("CREATE TABLE watch_history (id TEXT PRIMARY KEY, title TEXT); CREATE INDEX idx_title ON watch_history(title); CREATE TABLE \"Secret Table\" (x)");
  const insert = database.prepare("INSERT INTO watch_history VALUES (?, ?)");
  database.transaction(() => { for (let i = 0; i < rows; i += 1) insert.run(`tt7654321-${i}`, `Secret Title ${i}`); })();
  return database;
}

const admin = seed(path.join(dataDir, "plekt.db"), 500);
seed(path.join(dataDir, "users", "secretuser", "plekt.db"), 20).close();
seed(path.join(dataDir, "shared-metadata.db"), 5).close();
test.after(() => admin.close());

const byLabel = (report, label) => report.databases.find((entry) => entry.database === label);

test("every database is reported by role, with sizes, rows and no private text", () => {
  const report = buildSizeReport(dataDir);
  assert.deepEqual(report.databases.map((entry) => entry.database), ["admin", "user-1", "shared-metadata"]);
  const entry = byLabel(report, "admin");
  assert.ok(entry.pageSize > 0 && entry.pageCount > 0 && entry.fileBytes > 0);
  assert.ok(entry.walBytes > 0, "the open writer still has a WAL");
  assert.equal(entry.freelistRatio, 0);
  assert.equal(entry.dbstat, "available");
  const table = entry.objects.find((object) => object.name === "watch_history");
  assert.equal(table.rows, 500);
  assert.ok(table.bytes > 0);
  const index = entry.objects.find((object) => object.name === "idx_title");
  assert.equal(index.table, "watch_history");
  assert.ok(index.bytes > 0);
  assert.equal(byLabel(report, "user-1").objects.find((object) => object.name === "watch_history").rows, 20);
  const text = JSON.stringify(report);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${secret} must not appear`);
});

test("without dbstat the report still has files, pages and row counts", () => {
  const withoutDbstat = {
    pragma: (...args) => admin.pragma(...args),
    prepare: (sql) => {
      if (/dbstat/i.test(sql)) throw new Error("no such table: dbstat");
      return admin.prepare(sql);
    },
  };
  const entry = describeDatabase(withoutDbstat, { label: "admin", file: path.join(dataDir, "plekt.db"), limit: 2 });
  assert.equal(entry.dbstat, "unavailable");
  assert.equal(entry.objects.find((object) => object.name === "watch_history").rows, 500);
  assert.ok(entry.objects.every((object) => object.bytes === null));
  assert.equal(entry.omitted.bytes, null);
});

test("the object list is bounded and says what it left out", () => {
  const entry = byLabel(buildSizeReport(dataDir, { limit: 1 }), "admin");
  assert.equal(entry.objects.length, 1);
  assert.ok(entry.omitted.objects >= 2);
  assert.ok(entry.omitted.bytes > 0);
});

test("an unreadable file gives an error code and no path", (t) => {
  const file = path.join(dataDir, "users", "secretuser-broken", "plekt.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "this is not a database, and it mentions Secret Title".repeat(100));
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true }));
  const report = buildSizeReport(dataDir);
  assert.equal(byLabel(report, "user-2").error, "SQLITE_NOTADB");
  for (const secret of SECRETS) assert.ok(!JSON.stringify(report).includes(secret));
});

test("the command prints the report, and asks for a folder when it has none", () => {
  const run = (args) => spawnSync(process.execPath, ["scripts/database-size-report.js", ...args], { encoding: "utf8", env: { ...process.env, DATA_DIR: "" } });
  const printed = run(["--data-dir", dataDir, "--limit", "1"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(JSON.parse(printed.stdout).databases.length, 3);
  assert.equal(run([]).status, 1);
});
