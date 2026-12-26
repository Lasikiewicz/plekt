// Companion matching runs while a scheduled tick refreshes metadata, and never while it syncs.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-refresh-");
Object.assign(process.env, {
  PLEKT_TEST_MODE: "1", PLEKT_TEST_LEASE_ACQUIRE_MS: "50", PLEKT_TEST_LEASE_RENEW_MS: "1000", PLEKT_TEST_TICK_MS: "3600000",
  PLEKT_TEST_FIRST_TICK_MS: "25", PLEKT_TEST_JOB_POLL_MS: "25", PLEKT_TEST_COMPANION_CHECK_MS: "100", PLEKT_PAUSE_SCHEDULED_WORKER: "",
});
const { db } = await import("../server/src/db.js");
const { enqueueBackgroundJob, getBackgroundJob } = await import("../server/src/utils/backgroundJobs.js");
const { rememberMatch } = await import("../server/src/utils/companion/matches.js");
const { createWorkerCoordinator } = await import("../server/src/workerCoordinator.js");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TOTAL = 400;
const settled = () => db.prepare("SELECT COUNT(*) AS c FROM companion_observations WHERE status <> 'received'").get().c;
async function until(check, label) {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await delay(5);
  }
}

test("Companion items are matched while a tick refreshes metadata, and not while it syncs", async (t) => {
  t.mock.method(console, "log", () => {});
  db.transaction(() => {
    const insert = db.prepare(`INSERT INTO companion_observations (service, profile_id, service_item_id, watched_at, kind, content_type, title, progress, sync_class, status, received_at, updated_at)
      VALUES ('netflix', 'P', ?, ?, 'movie', 'main', ?, 96, 'first_sync', 'received', 1, 1)`);
    for (let index = 0; index < TOTAL; index += 1) {
      const [id, title] = [`x${index}`, `Film ${index}`];
      rememberMatch({ service: "netflix", serviceItemId: id, serviceTitle: title, match: { mediaType: "movie", tmdbId: String(1000 + index), title, year: "2016", releaseDate: "2016-01-05" }, now: 1 });
      insert.run(id, Date.UTC(2024, 0, 2) + index * 60_000, title);
    }
  })();
  const other = enqueueBackgroundJob("repair_playstate_episode_ids");
  const seen = {};
  let finished = false;
  const tick = async ({ refreshing }) => {
    await delay(400);
    seen.whileSyncing = settled();
    await refreshing(true);
    await until(() => settled() > 0, "matching during the refresh");
    seen.other = getBackgroundJob(other.id).status;
    await refreshing(false);
    seen.afterRefresh = settled();
    await delay(400);
    seen.nextSync = settled();
    finished = true;
  };
  const coordinator = createWorkerCoordinator({ holderId: "companion-refresh", role: "all", tick });
  await coordinator.start();
  try {
    await until(() => finished, "the tick");
    assert.equal(seen.whileSyncing, 0, "nothing while the tick syncs");
    assert.equal(seen.other, "queued", "other jobs still wait for the end of the tick");
    assert.equal(seen.nextSync, seen.afterRefresh, "a chunk that began ends before the next user's sync steps");
    assert.ok(seen.afterRefresh < TOTAL);
    await until(() => settled() === TOTAL && getBackgroundJob(other.id).status === "succeeded", "the rest after the tick");
  } finally {
    await coordinator.stop();
    db.close();
  }
});
