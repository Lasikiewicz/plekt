import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("plekt-live-cache-");
const dataDir = path.join(root, "users", "reader");
fs.mkdirSync(dataDir, { recursive: true });
const { db } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const cache = await import("../server/src/utils/dataRepo.js");
const reader = (fn) => runWithUserContext({ name: "reader", role: "user", dataDir }, fn);
const ids = () => db.prepare("SELECT session_id FROM live_tracking_cache ORDER BY session_id").all().map(row => row.session_id);
const insert = db.prepare("INSERT INTO live_tracking_cache (session_id, updated_at, completed_at) VALUES (?, ?, ?)");

test("purge matches the original JS cutoff and only touches the selected database", async () => {
  const cutoff = 100;
  const rows = [
    ["active", 1, null], ["paused", null, null], ["before", 99, 0],
    ["equal", 100, 1], ["after", 101, 1], ["missing", null, 1],
    ["empty", "", 1], ["invalid", "unknown", 1], ["zero", 0, 1],
  ];
  for (const row of rows) insert.run(...row);
  await reader(async () => {
    insert.run("before", 99, 1);
    await cache.purgeCompletedLiveTrackingCache(cutoff);
    assert.deepEqual(ids(), []);
  });
  assert.equal(ids().length, rows.length);
  await cache.purgeCompletedLiveTrackingCache(cutoff);
  const expected = rows.filter(([, updated, completed]) => completed == null || !(Number(updated || 0) < cutoff));
  assert.deepEqual(ids(), expected.map(([id]) => id).sort());
  await cache.purgeCompletedLiveTrackingCache(cutoff);
  assert.deepEqual(ids(), expected.map(([id]) => id).sort());
});

test("cache writes preserve identity, payload, completion, ordering and explicit deletion", async () => {
  await reader(async () => {
    await cache.upsertLiveTrackingCache([
      { session_id: "older", title: "A", source_platform: "emby", updated_at: 10 },
      { session_id: "recent", title: "B", source_platform: "plex", updated_at: 20, connection_id: " c ", serverId: " s ", last_progress: 32, payload_json: '{"paused":true}' },
    ]);
    const rows = await cache.loadLiveTrackingCache();
    assert.deepEqual(rows.map(row => row.session_id), ["recent", "older"]);
    assert.deepEqual(rows[0], { session_id: "recent", title: "B", source_platform: "plex", connectionId: "c", serverId: "s", last_progress: 32, updated_at: 20, completed_at: null, payload_json: '{"paused":true}' });
    await cache.markLiveTrackingComplete("recent", 30);
    assert.deepEqual((await cache.loadLiveTrackingCache()).map(row => row.session_id), ["older"]);
    assert.equal((await cache.loadLiveTrackingCache({ includeCompleted: true }))[0].completed_at, 30);
    await cache.deleteLiveTrackingCacheRows([" older ", "", "recent"]);
    assert.deepEqual(ids(), []);
  });
});

test("the default one-day purge keeps active sessions and recent completions", async () => {
  await reader(async () => {
    const now = Date.now();
    insert.run("active", now - 48 * 3600000, null);
    insert.run("old", now - 25 * 3600000, now);
    insert.run("recent", now - 23 * 3600000, 1);
    await cache.purgeCompletedLiveTrackingCache();
    assert.deepEqual(ids(), ["active", "recent"]);
    await cache.deleteLiveTrackingCacheRows(ids());
  });
});

test("failed cleanup rolls back earlier deletions", async () => {
  await reader(async () => {
    insert.run("a", 1, 1);
    insert.run("b", 2, 2);
    db.exec("CREATE TRIGGER reject_purge BEFORE DELETE ON live_tracking_cache WHEN OLD.session_id='b' BEGIN SELECT RAISE(ABORT,'blocked'); END");
    try {
      await assert.rejects(cache.purgeCompletedLiveTrackingCache(100), /blocked/);
      assert.deepEqual(ids(), ["a", "b"]);
    } finally {
      db.exec("DROP TRIGGER reject_purge");
    }
  });
});
