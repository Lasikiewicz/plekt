// Show rewatch (plan/active/show-rewatch, Step 1): a full Plekt backup carries
// the rewatch collections and a full restore brings them back, with open
// targets quarantined so nothing is sent before a fresh read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-full-restore-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const { writeEncryptedPlektBackup } = await import("../server/src/utils/plektBackups.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");

const PASSPHRASE = "correct horse battery staple";
test.after(() => db.close());

test("a full restore brings back rewatch runs, episodes and quarantined targets", async () => {
  const now = Date.now();
  db.prepare(`INSERT INTO rewatch_runs (id, request_id, show_key, show_title, scope, status, original_episode_count, started_at, created_at, updated_at)
    VALUES ('run-1', 'req-1', 'tvdb:1', 'Dig', 'show', 'active', 1, ?, ?, ?)`).run(now, now, now);
  db.prepare(`INSERT INTO rewatch_episodes (run_id, episode_key, show_key, title, season, episode, sort_order, status, created_at, updated_at)
    VALUES ('run-1', '1:1', 'tvdb:1', 'Dig - S01E01', 1, 1, 1, 'pending', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO rewatch_targets (id, run_id, episode_key, provider, connection_id, baseline, original_watched, desired_state, operation, status, generation, created_at, updated_at)
    VALUES ('target-1', 'run-1', '1:1', 'jellyfin', 'conn-1', 'watched', 1, 'unplayed', 'reset', 'in_flight', 3, ?, ?)`).run(now, now);

  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const filePath = path.join(FULL_BACKUPS_DIR, "plekt-backup-20261218T000000Z.encrypted.json");
  writeEncryptedPlektBackup(filePath, PASSPHRASE);

  // After the backup the run is stopped and its rows removed.
  db.prepare("DELETE FROM rewatch_runs WHERE id = 'run-1'").run();

  const job = await runPlektRestore({ filePath, passphrase: PASSPHRASE });
  assert.equal(job.status, "complete", job.error);
  assert.equal(db.prepare("SELECT status FROM rewatch_runs WHERE id = 'run-1'").get()?.status, "active");
  assert.equal(db.prepare("SELECT status FROM rewatch_episodes WHERE run_id = 'run-1'").get()?.status, "pending");
  const target = db.prepare("SELECT status, generation, quarantined_at FROM rewatch_targets WHERE id = 'target-1'").get();
  assert.ok(target, "the target is restored");
  assert.equal(target.status, "uncertain", "an in-flight write comes back uncertain");
  assert.ok(target.generation > 3, "the generation moves on so stale work is fenced");
  assert.ok(target.quarantined_at, "the target is quarantined until a fresh read");
  fs.rmSync(filePath);
});
