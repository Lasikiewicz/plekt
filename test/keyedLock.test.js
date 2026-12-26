import test from "node:test";
import assert from "node:assert/strict";

const { acquireKeyedLock } = await import("../server/src/utils/keyedLock.js");

test("waiters on one key run one at a time, in arrival order", async () => {
  const order = [];
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const run = async (name, waitOnGate) => {
    const release = await acquireKeyedLock("keyed-lock-test:order");
    order.push(`${name}:start`);
    if (waitOnGate) await gate;
    order.push(`${name}:end`);
    release();
  };
  const first = run("a", true);
  const second = run("b", false);
  const third = run("c", false);
  await Promise.resolve();
  assert.deepEqual(order, ["a:start"]);
  releaseGate();
  await Promise.all([first, second, third]);
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
});

test("different keys do not block each other", async () => {
  const first = await acquireKeyedLock("keyed-lock-test:x");
  let otherAcquired = false;
  const other = await Promise.race([
    acquireKeyedLock("keyed-lock-test:y").then((release) => { otherAcquired = true; return release; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("second key blocked on first")), 250)),
  ]);
  assert.equal(otherAcquired, true);
  other();
  first();
});

test("releasing twice is harmless and a released key can be taken again", async () => {
  const release = await acquireKeyedLock("keyed-lock-test:repeat");
  release();
  assert.doesNotThrow(() => release());
  let reacquired = false;
  const again = await Promise.race([
    acquireKeyedLock("keyed-lock-test:repeat").then((fn) => { reacquired = true; return fn; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("released key could not be reacquired")), 250)),
  ]);
  assert.equal(reacquired, true);
  again();
});
