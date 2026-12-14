import test from "node:test";
import assert from "node:assert/strict";

import { partialIsCountable, partialWinsOverWatched } from "../server/src/utils/resumeAuthority.js";

const DAY = 86400000;
const WATCHED_AT = Date.parse("2026-11-24T20:00:00Z");
const watched = { state: "watched", updated_at: WATCHED_AT, source: "manual" };
const partialSeen = {
  positionMs: 286000,
  durationMs: 2580000,
  sourceAt: WATCHED_AT + 13 * DAY,
  receivedAt: WATCHED_AT + 13 * DAY + 60000,
  exactEvidence: true,
};

test("the trigger case: a newer 286 second partial beats a manual watch on both clocks", () => {
  assert.deepEqual(partialWinsOverWatched(watched, partialSeen), { wins: true, reason: "newer partial" });
});

test("a played-flag-only event never beats a watched mark", () => {
  assert.equal(partialWinsOverWatched(watched, { ...partialSeen, playedFlagOnly: true }).wins, false);
});

test("an Up Next rail seed never beats a watched mark", () => {
  assert.equal(partialWinsOverWatched(watched, { ...partialSeen, railSeed: true }).wins, false);
});

test("a manual watch newer than the partial keeps the watch", () => {
  const newerWatch = { ...watched, updated_at: partialSeen.sourceAt + DAY };
  assert.equal(partialWinsOverWatched(newerWatch, partialSeen).wins, false);
});

test("a skewed provider clock cannot win alone: receive time must be newer too", () => {
  const skewed = { ...partialSeen, receivedAt: WATCHED_AT - DAY };
  assert.deepEqual(partialWinsOverWatched(watched, skewed), { wins: false, reason: "watched is newer" });
});

test("a tie keeps the watched mark", () => {
  assert.equal(partialWinsOverWatched(watched, { ...partialSeen, sourceAt: WATCHED_AT }).wins, false);
});

test("a partial below 60 seconds or 2% of runtime is not countable", () => {
  assert.equal(partialIsCountable({ positionMs: 59000, durationMs: 1200000 }), false);
  assert.equal(partialIsCountable({ positionMs: 60000, durationMs: 6000000 }), false);
  assert.equal(partialIsCountable({ positionMs: 60000, durationMs: 1200000 }), true);
  assert.equal(partialIsCountable({ positionMs: 286000, durationMs: 0 }), false);
  assert.equal(partialWinsOverWatched(watched, { ...partialSeen, positionMs: 30000 }).wins, false);
});

test("only a watched playstate is compared", () => {
  assert.equal(partialWinsOverWatched({ state: "unwatched", updated_at: WATCHED_AT }, partialSeen).wins, false);
});
