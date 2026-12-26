import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("plekt-scheduled-live-prune-");
const aliceDir = path.join(root, "users", "alice");
fs.mkdirSync(aliceDir, { recursive: true });
const { adminDb, db } = await import("../server/src/db.js");
const { getSharedMetadataDb } = await import("../server/src/utils/sharedMetadataStore.js");
const { runScheduledTick } = await import("../server/src/scheduler.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const asAlice = (fn) => runWithUserContext({ name: "alice", dataDir: aliceDir, role: "user" }, fn);

test("admin, tenant and shared SQLite connections have the configured WAL performance pragmas", () => {
  const check = (connection, cacheSize) => {
    const pragma = (key) => connection.pragma(key, { simple: true });
    assert.equal(pragma("journal_mode"), "wal");
    assert.equal(pragma("synchronous"), 1);
    assert.equal(pragma("temp_store"), 2);
    assert.equal(pragma("cache_size"), cacheSize);
  };
  check(adminDb, -32768);
  asAlice(() => check(db, -16384));
  check(getSharedMetadataDb(), -16384);
});

test("scheduled ticks prune old live changes in each database without a browser", async () => {
  const insert = () => db.prepare(`INSERT INTO live_change_events (source_table, change_kind, media_key, record_id, media_type, title, show_title, season, episode, created_at)
    VALUES ('watch_history','upsert','movie:tt1',1,'movie','Old','',NULL,NULL,?)`).run(Date.now() - 2 * 86400_000);
  const count = () => db.prepare("SELECT count(*) AS n FROM live_change_events WHERE title='Old'").get().n;
  const tick = () => { let checks = 0; return runScheduledTick({ isLeader: () => ++checks === 1 }); };
  await runAsAdmin(insert);
  await asAlice(insert);
  await runAsAdmin(tick);
  await asAlice(tick);
  assert.equal(await runAsAdmin(count), 0);
  assert.equal(await asAlice(count), 0);
});

test("scheduled ticks maintain tracker write intents for each tenant without a browser", async () => {
  const seed = () => db.prepare(`INSERT INTO tracker_write_intents
    (id, provider, connection_id, account_id, logical_key, media_key, media_json, action, watched_at, event_type, fingerprint, due_at, expires_at, created_at, updated_at)
    VALUES ('expired', 'trakt', 'connection', 'account', 'expired', 'movie:tt1', '{}', 'watched', '2024-01-01', 'watch', 'fingerprint', 0, 0, 0, 0)`).run();
  const read = () => db.prepare("SELECT status FROM tracker_write_intents WHERE id = 'expired'").get()?.status;
  const tick = () => { let checks = 0; return runScheduledTick({ isLeader: () => ++checks === 1 }); };
  await runAsAdmin(seed);
  await asAlice(seed);
  await runAsAdmin(tick);
  assert.equal(await runAsAdmin(read), "review");
  assert.equal(await asAlice(read), "pending");
  await asAlice(tick);
  assert.equal(await asAlice(read), "review");
});
