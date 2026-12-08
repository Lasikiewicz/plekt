import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-removal-snapshots-");
const {
  beginUpNextRemovalSnapshot,
  completeUpNextRemovalSnapshot,
  failUpNextRemovalSnapshot,
  resetUpNextRemovalSnapshotContinuity,
} = await import("../server/src/utils/upNextRemovalSnapshots.js");
const { db } = await import("../server/src/db.js");

const scope = { accountId: "acct", librarySelection: ["lib-a"], endpoint: "/native/resume" };
const params = { provider: "plex", connectionId: "plex-1", scope };
const begin = (p = params, now = 100) => beginUpNextRemovalSnapshot(p, { now });
const complete = (p, gen, items, at, completeFlag = true) => completeUpNextRemovalSnapshot(p, gen, items, {
  complete: completeFlag, scanStartedAt: at - 10, scanEndedAt: at,
});

test("compares complete native generations and returns scoped missing-id candidates", () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const first = begin(params, 100);
  const baseline = complete(params, first.generation, ["movie-1", "movie-2"], 110);
  assert.deepEqual(baseline.candidates, []);
  assert.equal(baseline.baseline, true);

  const second = begin(params, 200);
  const result = complete(params, second.generation, ["movie-2"], 220);
  assert.deepEqual(result.candidates, [{
    provider: "plex", connectionId: "plex-1", providerItemId: "movie-1",
    previousLastSeenAt: 110, scanStartedAt: 210, scanEndedAt: 220,
  }]);
});

test("partial, failed, interrupted, reset, or stale attempts cannot bridge continuity", () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const first = begin(params, 100);
  complete(params, first.generation, ["item"], 110);
  let generation = begin(params, 200).generation;
  complete(params, generation, [], 220, false);
  generation = begin(params, 300).generation;
  assert.equal(complete(params, generation, [], 310).baseline, true);

  generation = begin(params, 400).generation;
  failUpNextRemovalSnapshot(params, generation, { now: 410 });
  generation = begin(params, 500).generation;
  assert.equal(complete(params, generation, [], 510).baseline, true);

  const older = begin(params, 600);
  const newer = begin(params, 601);
  assert.equal(complete(params, older.generation, [], 610).ignored, true);
  complete(params, newer.generation, ["item"], 620);
  assert.equal(resetUpNextRemovalSnapshotContinuity({ provider: "plex", connectionId: "plex-1" }), 1);
  generation = begin(params, 700).generation;
  assert.equal(complete(params, generation, [], 710).baseline, true);
  const duringRequest = begin(params, 720);
  resetUpNextRemovalSnapshotContinuity({ provider: "plex", connectionId: "plex-1" });
  assert.equal(complete(params, duringRequest.generation, [], 730).ignored, true);

  const changedScope = { ...params, scope: { ...scope, librarySelection: ["lib-b"] } };
  generation = begin(changedScope, 800).generation;
  assert.deepEqual(complete(changedScope, generation, [], 810).candidates, []);
});

test("scope A to B to A starts fresh and fences the older in-flight scope", () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const scopeA = params;
  const scopeB = { ...params, scope: { ...scope, librarySelection: ["lib-b"] } };
  let attempt = begin(scopeA, 100);
  complete(scopeA, attempt.generation, ["a"], 110);
  const inFlightA = begin(scopeA, 200);
  const b = begin(scopeB, 201);
  assert.equal(complete(scopeA, inFlightA.generation, [], 210).ignored, true);
  assert.equal(complete(scopeB, b.generation, ["b"], 220).baseline, true);

  const returnedA = begin(scopeA, 300);
  assert.equal(returnedA.scopeChanged, true);
  assert.equal(complete(scopeA, returnedA.generation, [], 310).baseline, true);
});

test("malformed IDs break continuity and special native IDs round-trip", () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  let attempt = begin(params, 100);
  complete(params, attempt.generation, ["__proto__", "constructor"], 110);
  attempt = begin(params, 200);
  assert.deepEqual(complete(params, attempt.generation, ["constructor"], 210).candidates.map((c) => c.providerItemId), ["__proto__"]);

  attempt = begin(params, 300);
  const malformed = complete(params, attempt.generation, [{ id: "valid" }, {}], 310);
  assert.equal(malformed.complete, false);
  attempt = begin(params, 400);
  assert.equal(complete(params, attempt.generation, [], 410).baseline, true);
});
