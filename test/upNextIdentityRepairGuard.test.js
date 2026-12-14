import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-up-next-repair-guard-");

const { bumpDataVersion, refreshDataVersion } = await import("../server/src/db.js");
const { getUpNextCacheSnapshot, markIdentityRepairGeneration } = await import("../server/src/utils/upNextCache.js");

const NOT_QUEUED = "provider auto-sync not queued";

async function withCapturedLog(run) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(" ")); };
  try {
    await run();
  } finally {
    console.log = original;
  }
  return lines;
}

test("a projection built from the identity repair generation does not queue provider auto-sync", async () => {
  bumpDataVersion();
  markIdentityRepairGeneration(refreshDataVersion());

  const lines = await withCapturedLog(() => getUpNextCacheSnapshot(async () => [{ id: "repair-result" }], { refresh: true }));

  assert.ok(lines.some((line) => line.includes(NOT_QUEUED)), "expected the guard to log that auto-sync was skipped");
});

test("a later history write moves the generation and automatic sync resumes", async () => {
  bumpDataVersion();
  markIdentityRepairGeneration(refreshDataVersion());
  await withCapturedLog(() => getUpNextCacheSnapshot(async () => [{ id: "after-repair" }], { refresh: true }));

  bumpDataVersion();
  const lines = await withCapturedLog(() => getUpNextCacheSnapshot(async () => [{ id: "after-real-write" }], { refresh: true }));

  assert.ok(!lines.some((line) => line.includes(NOT_QUEUED)), "a build from a newer generation must queue auto-sync again");
});
