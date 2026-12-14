import test from "node:test";
import assert from "node:assert/strict";
import { createSiloScanPacer } from "../server/src/utils/siloScanPacer.js";

// Virtual clock: sleep() advances time instantly, so no real waiting or network.
function makeClock() {
  const clock = { t: 1000, sleeps: [] };
  clock.now = () => clock.t;
  // Overlapping sleeps share one timeline: each wakes at its own deadline, never later than needed.
  clock.sleep = async (ms) => { clock.sleeps.push(ms); const wake = clock.t + ms; await Promise.resolve(); clock.t = Math.max(clock.t, wake); };
  return clock;
}
const res = (status, retryAfter) => ({ status, ok: status < 400, headers: { get: (n) => (n === "retry-after" ? retryAfter ?? null : null) }, body: { cancel: async () => {} } });

test("never more than 2 requests in flight", async () => {
  const clock = makeClock();
  let inFlight = 0, peak = 0;
  const fetchImpl = async () => { inFlight += 1; peak = Math.max(peak, inFlight); await new Promise((r) => setImmediate(r)); inFlight -= 1; return res(200); };
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep }).wrap(fetchImpl);
  await Promise.all(Array.from({ length: 12 }, () => fetch("u")));
  assert.equal(peak, 2);
});

test("request starts are at least 150 ms apart", async () => {
  const clock = makeClock();
  const starts = [];
  const fetchImpl = async () => { starts.push(clock.now()); return res(200); };
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep }).wrap(fetchImpl);
  await Promise.all(Array.from({ length: 6 }, () => fetch("u")));
  assert.equal(starts.length, 6);
  for (let i = 1; i < starts.length; i += 1) assert.ok(starts[i] - starts[i - 1] >= 150, `gap ${starts[i] - starts[i - 1]}`);
});

test("429 with Retry-After waits that long then retries the same request", async () => {
  const clock = makeClock();
  const seen = [];
  const replies = [res(429, "7"), res(200)];
  const fetchImpl = async (url) => { seen.push(url); return replies.shift(); };
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep }).wrap(fetchImpl);
  const out = await fetch("same-url");
  assert.equal(out.status, 200);
  assert.deepEqual(seen, ["same-url", "same-url"]);
  assert.ok(clock.sleeps.includes(7000));
});

test("429 without Retry-After backs off 2s, 4s then succeeds", async () => {
  const clock = makeClock();
  const replies = [res(429), res(429), res(200)];
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep }).wrap(async () => replies.shift());
  const out = await fetch("u");
  assert.equal(out.status, 200);
  const backoffs = clock.sleeps.filter((ms) => ms >= 1000);
  assert.deepEqual(backoffs, [2000, 4000]);
});

test("backoff is capped at 30 seconds, also for a large Retry-After", async () => {
  const clock = makeClock();
  const replies = [...Array.from({ length: 7 }, () => res(429)), res(429, "600"), res(200)];
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep }).wrap(async () => replies.shift());
  const out = await fetch("u");
  assert.equal(out.status, 200);
  const backoffs = clock.sleeps.filter((ms) => ms >= 1000);
  assert.deepEqual(backoffs, [2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
  assert.ok(Math.max(...clock.sleeps) <= 30000);
});

test("gives the last 429 back after the retry limit so the caller can fail", async () => {
  const clock = makeClock();
  let calls = 0;
  const fetch = createSiloScanPacer({ now: clock.now, sleep: clock.sleep, maxRateLimitRetries: 2 }).wrap(async () => { calls += 1; return res(429); });
  const out = await fetch("u");
  assert.equal(out.status, 429);
  assert.equal(calls, 3);
});
