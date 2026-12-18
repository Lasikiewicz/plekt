import test from "node:test";
import assert from "node:assert/strict";
import { createBackgroundPacer } from "../server/src/utils/eventLoop.js";

test("background pacer rests after each burst so requests get the event loop", async () => {
  let clock = 0;
  const rests = [];
  const pace = createBackgroundPacer({ burstMs: 15, restMs: 15, now: () => clock, rest: async (ms) => { rests.push(ms); clock += ms; } });
  clock = 10;
  assert.equal(await pace(), false, "no rest inside a burst");
  clock = 16;
  assert.equal(await pace(), true, "rests once the burst is spent");
  assert.deepEqual(rests, [15]);
  clock += 5;
  assert.equal(await pace(), false, "a new burst starts after the rest");
});
