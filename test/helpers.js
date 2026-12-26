import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Creates a fresh temp data directory and points DATA_DIR at it. Must be
// called before any server module is imported, because db.js opens the SQLite
// database at import time. Typical usage at the top of a test file:
//
//   import { makeTempDataDir } from "./helpers.js";
//   makeTempDataDir("plembfin-mytest-");
//   const { db } = await import("../server/src/db.js");
export function makeTempDataDir(prefix = "plembfin-test-") {
  const previousDataDir = process.env.DATA_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.DATA_DIR = dataDir;
  test.after(() => {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
  });
  process.on("exit", () => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows may still hold an open SQLite handle */ }
  });
  return dataDir;
}

// Set process.env keys for a test file and restore them when the file finishes.
export function setTestEnv(entries = {}) {
  const previous = Object.entries(entries).map(([key]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  test.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// Issue an administrator-promotion timestamp just before the test's next
// signSession() call. verifySession rejects tokens whose iat is <= this value,
// so pinning Date.now only during the synchronous promotion avoids a
// same-millisecond fixture race without weakening the assertion or auth rule.
export function setUserAdministratorForTest(setUserAdministrator, options) {
  const realNow = Date.now;
  const promotionTime = realNow() - 1;
  Date.now = () => promotionTime;
  try {
    return setUserAdministrator(options);
  } finally {
    Date.now = realNow;
  }
}
