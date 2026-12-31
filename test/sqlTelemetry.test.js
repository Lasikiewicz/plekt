import test from "node:test";
import assert from "node:assert/strict";
import { createSqlTelemetry, sqlLabel } from "../server/src/utils/sqlTelemetry.js";

const statement = () => ({ get: (value) => value, all: () => [1, 2], run: () => { throw new Error("busy"); } });

test("off by default: the statement is returned with its own methods", () => {
  const lines = [];
  const telemetry = createSqlTelemetry({ enabled: false, thresholdMs: 0, logger: (line) => lines.push(line) });
  const target = statement();
  const { get, all, run } = target;
  assert.strictEqual(telemetry.time("SELECT 1", target), target);
  assert.deepEqual([target.get, target.all, target.run], [get, all, run]);
  target.all();
  assert.deepEqual([lines, telemetry.slowQueries()], [[], []]);
});

test("a slow statement is recorded by label, with its result or error unchanged", () => {
  const lines = [];
  const telemetry = createSqlTelemetry({ enabled: true, thresholdMs: 0, logger: (line) => lines.push(line) });
  const target = telemetry.time("SELECT * FROM watch_history WHERE title = 'Secret Title'", statement());
  assert.equal(target.get("Secret Value"), "Secret Value");
  assert.deepEqual(target.all(), [1, 2]);
  assert.throws(() => target.run(), /busy/);
  assert.equal(lines.length, 3);
  assert.equal(telemetry.slowQueries()[0].count, 3);
  assert.ok(!JSON.stringify([lines, telemetry.slowQueries()]).includes("Secret"));
});

test("calls under the threshold are not recorded", () => {
  const telemetry = createSqlTelemetry({ enabled: true, thresholdMs: 60_000, logger: () => assert.fail("nothing is slow") });
  telemetry.time("SELECT 1", statement()).all();
  assert.deepEqual(telemetry.slowQueries(), []);
});

test("labels name the verb and table only, and their number is bounded", () => {
  assert.match(sqlLabel("\n  SELECT a FROM watch_history WHERE x = 'from Secret'"), /^SELECT watch_history #[0-9a-f]{8}$/);
  assert.match(sqlLabel("SELECT 'from Secret'"), /^SELECT #[0-9a-f]{8}$/);
  assert.match(sqlLabel("UPDATE playstate SET a = 1"), /^UPDATE playstate #/);
  assert.notEqual(sqlLabel("SELECT a FROM t"), sqlLabel("SELECT b FROM t"));
  const telemetry = createSqlTelemetry({ enabled: true, thresholdMs: 0, logger: () => {} });
  for (let i = 0; i < 250; i += 1) telemetry.time(`SELECT ${i} FROM t`, statement()).all();
  assert.equal(telemetry.slowQueries().length, 101);
});
