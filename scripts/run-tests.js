// Runs the application test suite. Without file arguments only test/**/*.test.js
// runs. Named files (npm test -- test/foo.test.js) run on their own, as before.
//
// Every temporary folder a run makes goes inside one folder of its own, which is
// deleted after the tests have closed. Windows cannot delete a SQLite file while
// the test that opened it is still running, so tests cannot reliably do it alone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_PREFIX = "plekt-test-run-";
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

function remove(folder) {
  try {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`Could not delete the temporary test folder ${folder}: ${error.message}`);
  }
}

// A stopped or crashed run cannot tidy up, so a later run does.
function removeAbandonedRuns(tempRoot) {
  for (const entry of fs.readdirSync(tempRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_PREFIX)) continue;
    const folder = path.join(tempRoot, entry.name);
    try {
      if (Date.now() - fs.statSync(folder).mtimeMs > ABANDONED_AFTER_MS) remove(folder);
    } catch { /* another run has just deleted it */ }
  }
}

const args = process.argv.slice(2);
const files = args.some((arg) => !arg.startsWith("-")) ? [] : ["test/**/*.test.js"];
removeAbandonedRuns(os.tmpdir());
const runTemp = fs.mkdtempSync(path.join(os.tmpdir(), RUN_PREFIX));
let status = 1;
try {
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/test-data-setup.js", "--test", ...args, ...files],
    { cwd: root, stdio: "inherit", env: { ...process.env, TEMP: runTemp, TMP: runTemp, TMPDIR: runTemp } },
  );
  status = result.status ?? 1;
} finally {
  remove(runTemp);
}
process.exit(status);
