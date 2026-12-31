#!/usr/bin/env node
// Compares history-suite reports from benchmark-surfaces.js.
//
// Usage:
//   node scripts/benchmark-compare.js <before> [<after>]
//
// Each side is one report or a folder of them (one per fresh process). Prints a
// Markdown table: the median over the runs of each run's median and p95, the
// change in percent, and whether both sides returned the same results. Exits 1
// when a result differs, never because of a timing.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { percentile } from "./benchmark-history-suite.js";

export function readReports(target) {
  const files = fs.statSync(target).isDirectory()
    ? fs.readdirSync(target).filter((name) => name.endsWith(".json")).sort().map((name) => path.join(target, name))
    : [target];
  return files.map((file) => JSON.parse(fs.readFileSync(file, "utf8"))).filter((report) => report.suite === "history");
}

/** Every number of a set of runs, as the median over the runs. */
export function summarizeRuns(reports) {
  const values = new Map();
  const add = (name, value) => { if (Number.isFinite(value)) (values.get(name) || values.set(name, []).get(name)).push(value); };
  const hashes = new Map();
  for (const report of reports) {
    for (const [name, entry] of Object.entries(report.operations)) {
      add(`${name} median ms`, entry.medianMs);
      if (entry.samples >= 10) add(`${name} p95 ms`, entry.p95Ms);
      add(`${name} loop max ms`, entry.loopMaxMs);
      add(`${name} rows/s`, entry.rowsPerSecond);
      add(`${name} probe p95 ms`, entry.probe?.p95Ms);
      add(`${name} probe max ms`, entry.probe?.maxMs);
    }
    for (const [name, value] of Object.entries(report.heap || {})) add(`${report.mode}: heap after ${name} MiB`, value);
    add(`${report.mode}: peak RSS MiB`, report.peakRssMiB);
    for (const [name, entry] of Object.entries(report.filesAfter || {})) {
      add(`${report.mode}: ${name} file MiB`, entry.databaseBytes / 1048576);
      add(`${report.mode}: ${name} WAL MiB`, entry.walBytes / 1048576);
    }
    for (const [name, hash] of Object.entries(report.hashes || {})) (hashes.get(name) || hashes.set(name, new Set()).get(name)).add(hash);
  }
  return { runs: reports.length, metrics: new Map([...values].map(([name, list]) => [name, percentile(list, 0.5)])), hashes };
}

export function compareRuns(before, after) {
  const metrics = [...new Set([...before.metrics.keys(), ...after.metrics.keys()])].map((name) => {
    const left = before.metrics.get(name) ?? null;
    const right = after.metrics.get(name) ?? null;
    return { name, before: left, after: right, percent: left && right != null ? ((right - left) / left) * 100 : null };
  });
  // A result only counts as equal when both sides have it and every run agrees.
  const results = [...new Set([...before.hashes.keys(), ...after.hashes.keys()])].map((name) => {
    const all = new Set([...(before.hashes.get(name) || ["missing before"]), ...(after.hashes.get(name) || ["missing after"])]);
    return { name, equal: all.size === 1 };
  });
  return { metrics, results };
}

const show = (value) => (value == null ? "-" : value >= 100 ? value.toFixed(0) : value.toFixed(2));

function main([beforePath, afterPath]) {
  if (!beforePath) {
    console.error("Usage: node scripts/benchmark-compare.js <before> [<after>]");
    return 1;
  }
  const before = summarizeRuns(readReports(beforePath));
  if (!afterPath) {
    console.log(`Runs: ${before.runs}\n\n| Measure | Value |\n|---|---:|`);
    for (const [name, value] of before.metrics) console.log(`| ${name} | ${show(value)} |`);
    const unstable = [...before.hashes].filter(([, values]) => values.size > 1).map(([name]) => name);
    console.log(`\nResults: ${before.hashes.size}, ${unstable.length ? `differ between runs: ${unstable.join(", ")}` : "the same in every run"}`);
    return unstable.length ? 1 : 0;
  }
  const after = summarizeRuns(readReports(afterPath));
  const { metrics, results } = compareRuns(before, after);
  console.log(`Runs: ${before.runs} before, ${after.runs} after\n\n| Measure | Before | After | Change |\n|---|---:|---:|---:|`);
  for (const row of metrics) console.log(`| ${row.name} | ${show(row.before)} | ${show(row.after)} | ${row.percent == null ? "-" : `${row.percent > 0 ? "+" : ""}${row.percent.toFixed(1)}%`} |`);
  const different = results.filter((row) => !row.equal);
  console.log(`\nResults: ${results.length - different.length} of ${results.length} the same${different.length ? `; different: ${different.map((row) => row.name).join(", ")}` : ""}`);
  return different.length || !results.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
