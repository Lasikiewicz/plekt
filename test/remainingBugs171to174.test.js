import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-bugs-171-174-");

const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { openTenantDatabase, closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { partitionPendingTrackerUnwatches, TRAKT_UNWATCH_CONFIRMATION_MS } = await import("../server/src/utils/trackerSync.js");
const { syncMediaProgress } = await import("../server/src/utils/syncOrchestrator.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");

test("Item 171: pending tracker unwatches stay isolated per user", () => {
  const dirA = path.join(dataDir, "users", "alice");
  const dirB = path.join(dataDir, "users", "bob");
  const candidate = [{ mediaKey: "movie:tmdb:550", title: "Fight Club" }];
  const t0 = 1_700_000_000_000;

  const firstA = runWithUserContext({ name: "alice", dataDir: dirA }, () =>
    partitionPendingTrackerUnwatches("trakt", candidate, new Map(), t0));
  assert.equal(firstA.unwatched.length, 0);
  assert.equal(firstA.heldBack.length, 1);

  // User B seeing the same missing title after the grace period must start its own grace period, not confirm User A's.
  const firstB = runWithUserContext({ name: "bob", dataDir: dirB }, () =>
    partitionPendingTrackerUnwatches("trakt", candidate, new Map(), t0 + TRAKT_UNWATCH_CONFIRMATION_MS + 1_000));
  assert.equal(firstB.unwatched.length, 0);
  assert.equal(firstB.heldBack.length, 1);

  // User A confirms after the grace period as expected.
  const secondA = runWithUserContext({ name: "alice", dataDir: dirA }, () =>
    partitionPendingTrackerUnwatches("trakt", candidate, new Map(), t0 + TRAKT_UNWATCH_CONFIRMATION_MS + 1_000));
  assert.equal(secondA.unwatched.length, 1);
});

test("Item 172: in-flight work for a removed user cannot reopen the folder database for a recreated user", async () => {
  const dir = path.join(dataDir, "users", "recreated");
  let releaseWait;
  const paused = new Promise((resolve) => { releaseWait = resolve; });
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });

  const oldTask = runWithUserContext({ name: "recreated", dataDir: dir }, async () => {
    const firstDb = openTenantDatabase(dir);
    firstDb.prepare("INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES ('owner', 'old', 1)").run();
    startedResolve();
    await paused;
    // Simulates an async task resuming after the account was removed and recreated.
    openTenantDatabase(dir);
  });

  await started;
  closeTenantDatabase(dir, { retire: true });
  fs.rmSync(dir, { recursive: true, force: true });

  // A new user with the same name creates a fresh database in the same folder.
  runWithUserContext({ name: "recreated", dataDir: dir }, () => {
    const freshDb = openTenantDatabase(dir);
    freshDb.prepare("INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES ('owner', 'new', 2)").run();
  });

  releaseWait();
  await assert.rejects(oldTask, (err) => err?.code === "TENANT_CONTEXT_STALE");

  const owner = runWithUserContext({ name: "recreated", dataDir: dir }, () =>
    openTenantDatabase(dir).prepare("SELECT data FROM settings WHERE id = 'owner'").get()?.data);
  assert.equal(owner, "new");
  closeTenantDatabase(dir, { retire: true });
});

test("Item 174: syncMediaProgress dispatches cleared progress (positionMs 0, clearProgress true) to other servers", async () => {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", body: init.body });
    if (u.includes("/Users/u1/Items?")) {
      return new Response(JSON.stringify({ Items: [{ Id: "emby-item-1", Name: "Fight Club", Type: "Movie", ProviderIds: { Tmdb: "550" }, UserData: { PlaybackPositionTicks: 6000000000 } }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const config = {
      connections: {
        "silo-1": { provider: "silo", connectionId: "silo-1", serverId: "silo-srv", baseUrl: "http://silo.invalid", apiKey: "k", profileId: "p1", status: "connected", sync: { preset: "bidirectional" } },
        "emby-1": { provider: "emby", connectionId: "emby-1", serverId: "emby-srv", baseUrl: "http://emby.invalid", apiKey: "k", userId: "u1", status: "connected", sync: { preset: "bidirectional" } },
      },
    };
    const media = {
      title: "Fight Club",
      type: "movie",
      source: "silo",
      sourceConnectionId: "silo-1",
      isValid: true,
      ids: { tmdb: "550" },
      positionMs: 0,
      offsetMs: 0,
      progress: 0,
      clearProgress: true,
      updatedAt: Date.now(),
    };
    const result = await syncMediaProgress(media, config, createLoopStore(), { lane: "sync" });
    assert.equal(result.skipped, false, `expected cleared progress to dispatch, got: ${JSON.stringify(result)}`);
    assert.equal(result.status, "success");
    assert.ok(calls.some((c) => c.url.includes("emby.invalid") && c.method === "POST"), "expected Emby progress clear POST");
  } finally {
    globalThis.fetch = prevFetch;
  }
});
