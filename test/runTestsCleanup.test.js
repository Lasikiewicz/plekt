import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");

function runSuite(temp, body) {
  const file = path.join(temp, "sample.test.js");
  fs.writeFileSync(file, body);
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  // Node marks its own test children; a nested run must not look like one.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["scripts/run-tests.js", file], { cwd: root, env, encoding: "utf8" });
}

const leavesFolderOpen = (passes) => `
  import test from "node:test";
  import fs from "node:fs";
  import os from "node:os";
  import path from "node:path";
  test("leaves a folder behind with a file still open", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-sample-"));
    fs.openSync(path.join(folder, "open.db"), "w");
    if (!${passes}) throw new Error("fails on purpose");
  });
`;

test("a test run deletes everything its tests left behind, and keeps their result", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-run-tests-"));
  try {
    for (const passes of [true, false]) {
      const result = runSuite(temp, leavesFolderOpen(passes));
      assert.equal(result.status === 0, passes, result.stdout + result.stderr);
      assert.match(result.stdout, /leaves a folder behind/);
      assert.deepEqual(fs.readdirSync(temp), ["sample.test.js"]);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("a test run clears an abandoned run, but not one that may still be going", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-run-tests-"));
  try {
    const abandoned = path.join(temp, "plekt-test-run-oldone");
    const recent = path.join(temp, "plekt-test-run-recent");
    const other = path.join(temp, "someone-elses-folder");
    for (const folder of [abandoned, recent, other]) fs.mkdirSync(folder);
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(abandoned, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(other, twoDaysAgo, twoDaysAgo);
    assert.equal(runSuite(temp, leavesFolderOpen(true)).status, 0);
    assert.deepEqual(fs.readdirSync(temp).sort(), ["plekt-test-run-recent", "sample.test.js", "someone-elses-folder"]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
