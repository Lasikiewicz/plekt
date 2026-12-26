import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-scheduler-step-timing-");

const { runScheduledTick, runWithTimeBudget, schedulerStepDidWork, schedulerTimingTelemetry } = await import("../server/src/scheduler.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { loadRuntimeState, setRuntimeState } = await import("../server/src/utils/configStore.js");
const { setVerboseLogging } = await import("../server/src/utils/logVerbose.js");

test("scheduled sync without sources neither records an execution nor logs at normal verbosity", async () => {
  setVerboseLogging(false);
  await setRuntimeState({ lastCronExecution: 12345 });
  const lines = [];
  assert.equal((await runScheduledSync((line) => lines.push(line))).skipped, true);
  assert.equal((await loadRuntimeState()).lastCronExecution, 12345);
  assert.deepEqual(lines, []);
  await runScheduledSync((line) => lines.push(line), { forceCatchup: true });
  assert.ok(lines.some((line) => line.includes("no active configured media servers")));
});

async function captureConsole(run) {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(original)) {
    console[level] = (...args) => lines.push([level, args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" ")]);
  }
  try {
    await run();
  } finally {
    Object.assign(console, original);
  }
  return lines;
}

const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

test("scheduler work detection honors explicit provider result contracts", () => {
  assert.equal(schedulerStepDidWork({ didWork: true, jellyfinNextUpFetched: 24 }), true);
  assert.equal(schedulerStepDidWork({ didWork: false, results: [{ snapshot: "not_due" }] }), false);
  assert.equal(schedulerStepDidWork({ skipped: true, reason: "not-due" }), false);
});

test("a step that outlasts its budget is logged as still running, not failed, and its finish is logged", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishStep;
  const stepDone = new Promise((resolve) => { finishStep = resolve; });
  const lines = await captureConsole(async () => {
    const budgetRun = runWithTimeBudget("Slow budget step", () => stepDone, 10);
    t.mock.timers.tick(10);
    await budgetRun;
    finishStep();
    await flush();
  });
  assert.ok(lines.some(([level, text]) => level === "warn" && text.includes("Slow budget step is still running after 10ms")));
  assert.ok(lines.some(([level, text]) => level === "log" && text.includes("Slow budget step finished in the background")));
  assert.ok(!lines.some(([, text]) => text.includes("failed")), JSON.stringify(lines));
});

test("a step that fails after outlasting its budget still logs the failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let failStep;
  const stepDone = new Promise((_, reject) => { failStep = reject; });
  const lines = await captureConsole(async () => {
    const budgetRun = runWithTimeBudget("Late failing step", () => stepDone, 10);
    t.mock.timers.tick(10);
    await budgetRun;
    failStep(new Error("disk full"));
    await flush();
  });
  assert.ok(lines.some(([level, text]) => level === "error" && text.includes("Late failing step failed") && text.includes("disk full")), JSON.stringify(lines));
});

test("a step that fails within its budget is logged as failed", async () => {
  const lines = await captureConsole(async () => {
    await runWithTimeBudget("Quick failing step", () => { throw new Error("bad config"); }, 1000);
  });
  assert.ok(lines.some(([level, text]) => level === "error" && text.includes("Quick failing step failed") && text.includes("bad config")));
  assert.ok(!lines.some(([, text]) => text.includes("still running")));
});

test("a tick is recorded even when it returns before running a step", async () => {
  const before = schedulerTimingTelemetry().ticksObserved;
  const result = await runScheduledTick({ isLeader: () => false });
  assert.deepEqual(result, { skipped: true, reason: "lease-lost" });

  const telemetry = schedulerTimingTelemetry();
  assert.equal(telemetry.ticksObserved, before + 1);
  const tick = telemetry.ticks[telemetry.ticks.length - 1];
  assert.equal(tick.skipped, true);
  assert.equal(tick.reason, "lease-lost");
  assert.deepEqual(tick.steps, []);
  assert.ok(Number.isFinite(tick.durationMs));
});

test("the achieved interval is the gap between tick starts, not the nominal cadence", async () => {
  await runScheduledTick({ isLeader: () => false });
  await runScheduledTick({ isLeader: () => false });

  const telemetry = schedulerTimingTelemetry();
  const tick = telemetry.ticks[telemetry.ticks.length - 1];
  assert.ok(Number.isFinite(tick.achievedIntervalMs), "a tick after the first carries an achieved interval");
  assert.ok(tick.achievedIntervalMs < 60_000, "back-to-back ticks report their real gap, not 60s");
  assert.ok(telemetry.achievedIntervalMs);
  assert.ok(Number.isFinite(telemetry.achievedIntervalMs.mean));
});

test("the telemetry snapshot is a copy, so a caller cannot mutate the history", async () => {
  await runScheduledTick({ isLeader: () => false });
  const telemetry = schedulerTimingTelemetry();
  telemetry.ticks[0].durationMs = -1;
  assert.notEqual(schedulerTimingTelemetry().ticks[0].durationMs, -1);
});
