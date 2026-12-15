import test from "node:test";
import assert from "node:assert/strict";

const { createRunPoller, backoffDelay } = await import("../public/modules/full-sync-poller.js");

// Fake clock and fake document/window so the poller never touches real timers or a browser.
function harness({ active = true, visibility = "hidden" } = {}) {
  const timers = new Map();
  let nextId = 1;
  const listeners = { doc: {}, win: {} };
  const doc = { visibilityState: visibility, addEventListener: (n, fn) => { listeners.doc[n] = fn; }, removeEventListener: (n) => { delete listeners.doc[n]; } };
  const win = { addEventListener: (n, fn) => { listeners.win[n] = fn; }, removeEventListener: (n) => { delete listeners.win[n]; } };
  const h = {
    active, calls: 0, fail: false, statuses: [], timers, listeners, doc,
    delays: [],
    async refresh() { h.calls += 1; if (h.fail) throw new Error("offline"); },
    async fire() { const [id, entry] = [...timers.entries()][0]; timers.delete(id); await entry.fn(); await new Promise((r) => setImmediate(r)); },
  };
  h.poller = createRunPoller({
    refresh: () => h.refresh(), isActive: () => h.active, onStatus: (v) => h.statuses.push(v), doc, win,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); h.delays.push(ms); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  return h;
}

test("backoff doubles from 3 s and caps at 30 s", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map((n) => backoffDelay(n)), [3000, 6000, 12000, 24000, 30000, 30000, 30000]);
});

test("polling continues while the document is hidden", async () => {
  const h = harness({ visibility: "hidden" });
  h.poller.start();
  h.poller.sync();
  assert.equal(h.timers.size, 1, "a timer is armed even though the tab is hidden");
  await h.fire();
  await h.fire();
  assert.equal(h.calls, 2);
  assert.equal(h.timers.size, 1, "the loop re-arms after each hidden poll");
});

test("becoming visible, regaining focus or going online refreshes immediately", async () => {
  const h = harness({ visibility: "hidden" });
  h.poller.start();
  h.poller.sync();
  h.doc.visibilityState = "visible";
  h.listeners.doc.visibilitychange();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls, 1);
  h.listeners.win.focus();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls, 2);
  h.listeners.win.online();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls, 3);
  assert.equal(h.timers.size, 1, "only one pending timer after wake-ups");
});

test("becoming hidden does not trigger a refresh", async () => {
  const h = harness({ visibility: "visible" });
  h.poller.start();
  h.doc.visibilityState = "hidden";
  h.listeners.doc.visibilitychange();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls, 0);
});

test("a failed poll keeps polling with 3 s, 6 s, 12 s backoff and recovers", async () => {
  const h = harness();
  h.poller.start();
  h.poller.sync();
  h.fail = true;
  await h.fire();
  await h.fire();
  await h.fire();
  assert.deepEqual(h.delays, [3000, 3000, 6000, 12000]);
  assert.deepEqual(h.statuses, [true, true, true]);
  h.fail = false;
  await h.fire();
  assert.equal(h.statuses.at(-1), false, "checking clears after a good poll");
  assert.equal(h.delays.at(-1), 3000, "back to the normal cadence");
});

test("a failure keeps retrying even when the last known state looked idle", async () => {
  const h = harness();
  h.poller.start();
  h.poller.sync();
  h.fail = true;
  h.active = false; // e.g. state not refreshed
  h.poller.wake();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.poller.failures, 0, "wake ignores an inactive, healthy poller");
  h.active = true;
  h.poller.wake();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.poller.failures, 1);
  assert.equal(h.timers.size, 1);
});

test("polling stops at a finished state after one final fetch", async () => {
  const h = harness();
  h.poller.start();
  h.poller.sync();
  h.refresh = async () => { h.calls += 1; h.active = false; }; // the poll returns the finished run
  await h.fire();
  assert.equal(h.calls, 1, "exactly one final fetch");
  assert.equal(h.timers.size, 0, "no further timer once finished");
  h.listeners.win.focus();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls, 1, "wake-ups do nothing once finished");
});


test("loadFullSyncRuns({ force: true }) waits past an in-flight stale poll and fetches the completed run", async () => {
  globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
  globalThis.window ??= globalThis;
  globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document ??= {
    documentElement: { classList: { contains: (cls) => cls === "admin-session" } },
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
  };
  const { state } = await import("../public/modules/state.js");
  state.token = "tok";
  const indicator = await import("../public/modules/full-sync-indicator.js");

  let releaseStale;
  const staleGate = new Promise((resolve) => { releaseStale = resolve; });
  let calls = 0;
  const fetchImpl = async () => {
    const call = ++calls;
    if (call === 1) {
      await staleGate;
      return { ok: true, status: 200, json: async () => ({ ok: true, active: { id: "r1", stage: "push_out", stageStatus: "done" }, runs: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, active: null, latestCompleted: { id: "r1", stage: "completed", stageStatus: "completed", active: false }, runs: [] }) };
  };

  const stalePoll = indicator.loadFullSyncRuns({ fetchImpl });
  const forcedRefresh = indicator.loadFullSyncRuns({ force: true, fetchImpl });
  releaseStale();
  const [staleBody, forcedBody] = await Promise.all([stalePoll, forcedRefresh]);
  assert.equal(calls, 2);
  assert.equal(staleBody.active.stage, "push_out");
  assert.equal(forcedBody.active, null);
  assert.equal(state.fullSyncRuns.active, null);
  assert.equal(state.fullSyncRuns.latestCompleted.stage, "completed");
});
