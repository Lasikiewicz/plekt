import test from "node:test";
import assert from "node:assert/strict";

import { applyNewestWinsPartial, newestWinsCandidate, NEWEST_WINS_UNPLAYED_OPTIONS } from "../server/src/utils/resumeNewestWinsApply.js";

const DAY = 86400000;
const WATCHED_AT = Date.parse("2026-11-24T20:00:00Z");
const watched = { state: "watched", updated_at: WATCHED_AT, source: "manual" };
const SOURCE_AT = WATCHED_AT + 13 * DAY;
const media = {
  source: "silo", title: "The Curse of Oak Island", phase: "stopped",
  positionMs: 286000, offsetMs: 286000, durationMs: 2580000, updatedAt: SOURCE_AT, playedAt: "2026-12-07T10:00:00Z",
};

function recorder({ restoreBlocked = false } = {}) {
  const calls = [];
  const deps = {
    isRestoreBlocked: () => restoreBlocked,
    writeLocalPartial: async (m, sourceAt) => { calls.push(["writeLocalPartial", sourceAt]); },
    storeProgress: async (m) => { calls.push(["storeProgress", m.updatedAt]); return m; },
    dispatchUnplayed: async (m) => { calls.push(["dispatchUnplayed", NEWEST_WINS_UNPLAYED_OPTIONS.includeTrackers]); return { status: "success", targetStates: [] }; },
    dispatchProgress: async (m) => { calls.push(["dispatchProgress"]); return { status: "success", targetStates: [{ target: "plex", status: "success" }] }; },
    finishProgress: async () => { calls.push(["finishProgress"]); },
  };
  return { calls, deps };
}

test("a winning partial clears the watch, dispatches unplayed without trackers, then pushes progress", async () => {
  const { calls, deps } = recorder();
  const result = await applyNewestWinsPartial({
    media, playstate: watched, candidate: newestWinsCandidate({ ...media }, SOURCE_AT + 60000), deps,
  });
  assert.equal(result.applied, true);
  assert.deepEqual(calls.map((c) => c[0]), ["writeLocalPartial", "storeProgress", "dispatchUnplayed", "dispatchProgress", "finishProgress"]);
  assert.equal(calls[0][1], SOURCE_AT);
  assert.equal(calls[2][1], false, "trackers must never receive the unwatch");
  assert.equal(result.summary.status, "success");
});

test("the stored progress is newer than the watched mark it replaces, so its own playstate cannot block it", async () => {
  const { calls, deps } = recorder();
  await applyNewestWinsPartial({ media, playstate: watched, candidate: newestWinsCandidate({ ...media }, SOURCE_AT + 60000), deps });
  const stored = calls.find((c) => c[0] === "storeProgress")[1];
  assert.ok(stored > watched.updated_at);
});

test("a played-flag-only event leaves the watched mark alone and writes nothing", async () => {
  const { calls, deps } = recorder();
  const result = await applyNewestWinsPartial({
    media: { ...media, playedFlagOnly: true }, playstate: watched,
    candidate: newestWinsCandidate({ ...media, playedFlagOnly: true }, SOURCE_AT + 60000), deps,
  });
  assert.equal(result.applied, false);
  assert.equal(calls.length, 0);
});

test("a completed phase is watched evidence, never a partial", () => {
  const candidate = newestWinsCandidate({ ...media, phase: "completed" }, SOURCE_AT + 60000);
  assert.equal(candidate.exactEvidence, false);
});

test("an older partial never replaces a newer watched mark", async () => {
  const { calls, deps } = recorder();
  const result = await applyNewestWinsPartial({
    media, playstate: { ...watched, updated_at: SOURCE_AT + DAY }, candidate: newestWinsCandidate({ ...media }, SOURCE_AT + 60000), deps,
  });
  assert.equal(result.applied, false);
  assert.equal(result.reason, "watched is newer");
  assert.equal(calls.length, 0);
});

test("nothing is written while an authoritative restore owns writes", async () => {
  const { calls, deps } = recorder({ restoreBlocked: true });
  const result = await applyNewestWinsPartial({
    media, playstate: watched, candidate: newestWinsCandidate({ ...media }, SOURCE_AT + 60000), deps,
  });
  assert.deepEqual(result, { applied: false, reason: "restore active" });
  assert.equal(calls.length, 0);
});

test("the candidate reads a stop as exact evidence and keeps the source time", () => {
  const candidate = newestWinsCandidate({ ...media }, SOURCE_AT + 60000);
  assert.equal(candidate.exactEvidence, true);
  assert.equal(candidate.sourceAt, SOURCE_AT);
  assert.equal(candidate.positionMs, 286000);
});
