import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";
import { compareRuns, summarizeRuns } from "../scripts/benchmark-compare.js";
import { canonicalHash } from "../scripts/benchmark-history-suite.js";

const root = makeTempDataDir("plekt-benchmark-tools-");
const node = (script, args) => spawnSync(process.execPath, ["--expose-gc", script, ...args], { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "" } });
const generate = (name, args) => {
  const result = node("scripts/generate-synthetic-library.js", ["--data-dir", path.join(root, name), "--posters", "1", "--tmdb-entries", "5", ...args]);
  assert.equal(result.status, 0, result.stderr);
  return path.join(root, name);
};
const realistic = ["--profile", "realistic", "--history-rows", "3000", "--tenants", "2", "--tenant-rows", "600"];
const query = (dir, sql) => {
  const database = new Database(path.join(dir, "plekt.db"), { readonly: true });
  try { return database.prepare(sql).all(); } finally { database.close(); }
};

test("the default profile keeps its flags and shape", () => {
  const dir = generate("default", ["--movies", "20", "--shows", "3", "--episodes-per-show", "4", "--history-rows", "50"]);
  assert.deepEqual(query(dir, "SELECT COUNT(*) AS n, COUNT(DISTINCT media_key) AS items, SUM(source = 'synthetic') AS own FROM watch_history"), [{ n: 50, items: 32, own: 50 }]);
  const marker = JSON.parse(fs.readFileSync(path.join(dir, "synthetic-library.json"), "utf8"));
  assert.equal(marker.parameters.profile, undefined);
});

test("the realistic profile repeats exactly and holds the shapes it promises", () => {
  const first = generate("first", realistic);
  const second = generate("second", realistic);
  const rows = "SELECT * FROM watch_history ORDER BY rowid";
  for (const folder of ["", "users/synthetic-user-1", "users/synthetic-user-2"]) {
    assert.deepEqual(query(path.join(first, folder), rows), query(path.join(second, folder), rows));
  }
  const [counts] = query(first, `SELECT COUNT(*) AS total, SUM(imdb_id IS NULL) AS nullIds, SUM(imdb_id = '') AS emptyIds, SUM(sync_action = 'unwatched') AS unwatched,
    COUNT(DISTINCT source) AS sources, SUM(watched_at IS NULL) AS nullDates, COUNT(watched_at) - COUNT(DISTINCT watched_at) AS ties, COUNT(*) - COUNT(DISTINCT media_key) AS replays,
    SUM(watch_provenance IS NULL OR sync_dispatch_telemetry IS NULL) AS bare FROM watch_history`);
  assert.equal(counts.total, 3000);
  for (const name of ["nullIds", "emptyIds", "unwatched", "nullDates", "ties", "replays"]) assert.ok(counts[name] > 0, name);
  assert.ok(counts.sources >= 5);
  assert.equal(counts.bare, 0);
  assert.ok(query(first, "SELECT COUNT(*) AS n FROM live_change_events")[0].n <= 20_001);
  assert.equal(query(path.join(first, "users/synthetic-user-1"), "SELECT COUNT(*) AS n FROM watch_history")[0].n, 600);
});

test("the history suite reports the same results for two copies, and refuses a folder that is not a fixture", () => {
  const run = (name) => {
    fs.cpSync(path.join(root, "first"), path.join(root, name), { recursive: true });
    const output = path.join(root, `${name}.json`);
    const result = node("scripts/benchmark-surfaces.js", ["--suite", "history", "--samples", "2", "--data-dir", path.join(root, name), "--output", output]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(fs.readFileSync(output, "utf8"));
  };
  const one = run("copy-1");
  const two = run("copy-2");
  assert.deepEqual(one.hashes, two.hashes);
  assert.notEqual(one.hashes["tenant-1-bursts"], one.hashes["tenant-2-bursts"], "the two users have different bursts at one version");
  assert.equal(new Set(one.workload.tenantVersions).size, 1);
  assert.ok(one.heap["history-cold"] > 0);
  const { results } = compareRuns(summarizeRuns([one]), summarizeRuns([two]));
  assert.ok(results.length > 15 && results.every((entry) => entry.equal));

  fs.mkdirSync(path.join(root, "plain"));
  assert.equal(node("scripts/benchmark-surfaces.js", ["--suite", "history", "--data-dir", path.join(root, "plain")]).status, 1);
});

test("a result hash equals the hash of its whole sorted JSON", () => {
  const whole = (json) => createHash("sha256").update(json).digest("hex").slice(0, 16);
  assert.equal(canonicalHash([{ b: 1, a: [2, { d: undefined, c: "x" }] }, undefined, null]), whole('[{"a":[2,{"c":"x"}],"b":1},null,null]'));
  assert.equal(canonicalHash([]), whole("[]"));
  assert.equal(canonicalHash({ b: 1, a: 2 }), whole('{"a":2,"b":1}'));
  assert.equal(canonicalHash(undefined), whole("null"));
});

test("a comparison gives the change in percent and never hides a different result", () => {
  const report = (ms, hash) => ({ suite: "history", mode: "history", operations: { page: { samples: 30, medianMs: ms, p95Ms: ms * 2 } }, hashes: { page: hash } });
  const compared = compareRuns(summarizeRuns([report(10, "a"), report(30, "a"), report(20, "a")]), summarizeRuns([report(5, "a"), report(5, "b")]));
  assert.deepEqual(compared.metrics[0], { name: "page median ms", before: 20, after: 5, percent: -75 });
  assert.deepEqual(compared.results, [{ name: "page", equal: false }]);
  const oneSided = compareRuns(summarizeRuns([report(1, "a")]), summarizeRuns([{ ...report(1, "a"), hashes: {} }]));
  assert.deepEqual(oneSided.results, [{ name: "page", equal: false }]);
});
