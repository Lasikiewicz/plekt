import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

// Each user's database counts its own data versions, so anything remembered
// under a version number alone mixes up two users standing at the same number.

const root = makeTempDataDir("plekt-per-user-version-keys-");
const { db, bumpDataVersion, dataVersionTrigger, getDataVersion, refreshDataVersion } = await import("../server/src/db.js");
const { closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { listImportDateBursts, redateImportBurst, MIN_BURST_SIZE } = await import("../server/src/utils/importDateBursts.js");
const { recordCacheRebuild, cacheRebuildTelemetry, resetCacheRebuildTelemetry } = await import("../server/src/utils/cacheTelemetry.js");
const { getUpNextCacheSnapshot, markIdentityRepairGeneration } = await import("../server/src/utils/upNextCache.js");
test.after(() => db.close());

const tenant = (name) => {
  const dataDir = path.join(root, "users", name);
  fs.mkdirSync(dataDir, { recursive: true });
  return (fn) => runWithUserContext({ name, dataDir, role: "user" }, fn);
};
const users = { admin: runAsAdmin, alice: tenant("alice"), bob: tenant("bob") };
const each = (fn) => Object.fromEntries(Object.entries(users).map(([name, run]) => [name, run(() => fn(name))]));

function levelVersions() {
  const highest = Math.max(...Object.values(each(() => refreshDataVersion())));
  each(() => { while (refreshDataVersion() < highest) bumpDataVersion(); });
  assert.deepEqual(new Set(Object.values(each(() => getDataVersion()))), new Set([highest]));
  return highest;
}

const DAY = Date.parse("2025-01-01T09:00:00.000Z");
each((name) => {
  const insert = db.prepare(`INSERT INTO watch_history (id, title, media_type, watched_at, source, sync_action, tmdb_id, created_at, updated_at)
    VALUES (?, ?, 'movie', '2025-01-01T00:00:00.000Z', 'silo_import', 'watched', ?, ?, ?)`);
  for (let i = 0; i < MIN_BURST_SIZE; i += 1) insert.run(`row-${i}`, `${name} ${i}`, String(i + 1), DAY, DAY);
});

const owners = () => each(() => [...new Set(listImportDateBursts().flatMap((burst) => burst.sample.map((title) => title.split(" ")[0])))]);
const OWN = { admin: ["admin"], alice: ["alice"], bob: ["bob"] };

test("users at the same version each see their own import-date bursts", () => {
  levelVersions();
  assert.deepEqual(owners(), OWN);
  assert.deepEqual(owners(), OWN);
  const first = users.alice(() => listImportDateBursts());
  users.bob(() => listImportDateBursts());
  assert.strictEqual(users.alice(() => listImportDateBursts()), first, "another user's read keeps this user's list");
});

test("a change to one user's play rebuilds only that user's list", () => {
  const before = each(() => listImportDateBursts());
  users.alice(() => { db.prepare("UPDATE watch_history SET updated_at = updated_at + 1 WHERE id = 'row-0'").run(); bumpDataVersion(); });
  const after = each(() => listImportDateBursts());
  assert.notStrictEqual(after.alice, before.alice);
  assert.strictEqual(after.admin, before.admin);
  assert.strictEqual(after.bob, before.bob);
});

test("redating one user's burst leaves the others' rows and lists alone, even when it ends in another context", async () => {
  levelVersions();
  const before = each(() => listImportDateBursts());
  let backupTaken;
  const backup = new Promise((resolve) => { backupTaken = resolve; });
  const written = [];
  const pending = users.alice(() => redateImportBurst({ id: before.alice[0].id, mode: "release_date" }, {
    createWatchHistoryBackup: () => backup,
    verifyWatchBackup: () => {},
    fetchMissingSeasons: async () => ({ fetched: 0, failed: 0 }),
    releaseDateOf: () => "2020-02-02",
    // Writes without moving the version, so only the reset can refresh the list.
    updateWatchDates: async (updates) => { written.push(...updates); return { ok: true, updated_ids: updates.map((row) => row.id) }; },
  }));
  users.bob(() => backupTaken({ name: "b" }));
  assert.equal((await pending).updated, MIN_BURST_SIZE);
  assert.equal(written.length, MIN_BURST_SIZE);
  const after = each(() => listImportDateBursts());
  assert.notStrictEqual(after.alice, before.alice, "the redated user's list is read again");
  assert.strictEqual(after.admin, before.admin);
  assert.strictEqual(after.bob, before.bob);
  assert.deepEqual(owners(), OWN);
});

test("version labels belong to the user whose version they name", () => {
  const version = levelVersions() + 1;
  each((name) => assert.equal(bumpDataVersion(name === "bob" ? "" : `${name}-write`), version));
  assert.deepEqual(each(() => dataVersionTrigger(version)), { admin: "admin-write", alice: "alice-write", bob: "observed" });
});

test("each user keeps their newest 64 version labels, until their database closes", () => {
  const first = users.alice(() => bumpDataVersion("oldest"));
  users.admin(() => { for (let i = 0; i < 100; i += 1) bumpDataVersion("busy admin"); });
  assert.equal(users.alice(() => dataVersionTrigger(first)), "oldest", "another user's writes push nothing out");
  users.alice(() => { for (let i = 0; i < 63; i += 1) bumpDataVersion("filler"); });
  assert.equal(users.alice(() => dataVersionTrigger(first)), "oldest");
  const last = users.alice(() => bumpDataVersion("newest"));
  assert.equal(users.alice(() => dataVersionTrigger(first)), "observed");
  assert.equal(users.alice(() => dataVersionTrigger(last)), "newest");
  closeTenantDatabase(path.join(root, "users", "alice"));
  assert.equal(users.alice(() => dataVersionTrigger(last)), "observed");
});

test("rebuild telemetry is kept per user", () => {
  each(() => resetCacheRebuildTelemetry());
  each((name) => recordCacheRebuild("history", { version: 9, trigger: `${name}-write`, durationMs: 1 }));
  users.bob(() => resetCacheRebuildTelemetry());
  assert.deepEqual(each(() => cacheRebuildTelemetry().recent.map((entry) => entry.trigger)), { admin: ["admin-write"], alice: ["alice-write"], bob: [] });
});

test("an identity repair holds back the Up Next push of its own user only", async () => {
  const version = levelVersions();
  users.admin(() => markIdentityRepairGeneration(version));
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(" ")); };
  const notQueued = () => lines.splice(0).some((line) => line.includes("provider auto-sync not queued"));
  try {
    const build = async () => [{ id: "same-for-both" }];
    await users.alice(() => getUpNextCacheSnapshot(build, { refresh: true }));
    assert.equal(notQueued(), false, "alice's change is not a side effect of the admin's repair");
    await users.admin(() => getUpNextCacheSnapshot(build, { refresh: true }));
    assert.equal(notQueued(), true);
  } finally {
    console.log = original;
  }
});
