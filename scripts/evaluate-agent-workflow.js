// Opt-in local pilot. Keep this out of the build so the suite never invokes itself.
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["agentSkills", "planLayout", "workflowCheck", "promoteAlphaToMainPreview"]
  .map(name => "test/" + name + ".test.js");
const samples = { duplicate: [], single: [] };
let expected;

function runSuite() {
  const result = spawnSync(process.execPath, ["--import", "./scripts/test-data-setup.js",
    "--test", "--test-reporter=tap", ...files], { cwd: root, encoding: "utf8" });
  const passed = Number(result.stdout?.match(/^# pass (\d+)/m)?.[1]);
  const total = Number(result.stdout?.match(/^# tests (\d+)/m)?.[1]);
  if (result.error || result.status !== 0 || !passed || passed !== total || (expected && passed !== expected)) {
    throw result.error ?? new Error("Failed or inconsistent fixture results.\n" + result.stdout + result.stderr);
  }
  expected = passed;
}

for (let pair = 1; pair <= 3; pair++) {
  const order = pair % 2 ? ["duplicate", "single"] : ["single", "duplicate"];
  for (const mode of order) {
    const start = performance.now();
    runSuite();
    if (mode === "duplicate") runSuite();
    samples[mode].push(Math.round(performance.now() - start));
  }
}
const median = values => [...values].sort((a, b) => a - b)[1];
console.log(JSON.stringify({
  node: process.version, platform: process.platform, passedPerRun: expected,
  samplesMs: samples, medianMs: { duplicate: median(samples.duplicate), single: median(samples.single) },
}, null, 2));
