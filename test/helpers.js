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

// Text that gzip cannot make smaller, for the rows storage compaction passes
// over. The mix of character widths spreads the bytes; JSON never looks like this.
export function incompressibleText(seed) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let text = "";
  while (text.length < 600) {
    const kind = random();
    const [first, count] = kind < 0.88 ? [1, 127] : kind < 0.975 ? [0x80, 0x780] : [0x800, 0xc800];
    text += String.fromCharCode(first + Math.floor(random() * count));
  }
  return text;
}
