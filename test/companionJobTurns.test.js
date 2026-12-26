import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-turns-");
Object.assign(process.env, {
  PLEKT_TEST_MODE: "1", PLEKT_TEST_LEASE_ACQUIRE_MS: "50", PLEKT_TEST_LEASE_RENEW_MS: "1000", PLEKT_TEST_TICK_MS: "3600000",
  PLEKT_TEST_FIRST_TICK_MS: "25", PLEKT_TEST_JOB_POLL_MS: "25", PLEKT_TEST_COMPANION_CHECK_MS: "100", PLEKT_PAUSE_SCHEDULED_WORKER: "",
  ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123",
});
const { db } = await import("../server/src/db.js");
const { addUserAccount, listActiveTenants } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { enqueueBackgroundJob, getBackgroundJob } = await import("../server/src/utils/backgroundJobs.js");
const { rememberMatch } = await import("../server/src/utils/companion/matches.js");
const { createWorkerCoordinator } = await import("../server/src/workerCoordinator.js");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (status) => db.prepare("SELECT COUNT(*) AS c FROM companion_observations WHERE status = ?").get(status).c;

// Remembered matches need no lookup, so this runs without a metadata service.
const seed = (total) => db.transaction(() => {
  const insert = db.prepare(`INSERT INTO companion_observations (service, profile_id, service_item_id, watched_at, kind, content_type, title, progress, sync_class, status, received_at, updated_at)
    VALUES ('netflix', 'P', ?, ?, 'movie', 'main', ?, 96, 'first_sync', 'received', 1, 1)`);
  for (let index = 0; index < total; index += 1) {
    const [id, title] = [`x${index}`, `Film ${index}`];
    rememberMatch({ service: "netflix", serviceItemId: id, serviceTitle: title, match: { mediaType: "movie", tmdbId: String(1000 + index), title, year: "2016", releaseDate: "2016-01-05" }, now: 1 });
    insert.run(id, Date.UTC(2024, 0, 2) + index * 60_000, title);
  }
})();

async function until(check, label, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await delay(10);
  }
}

test("a 3,000 item first sync lets other users' and scheduled jobs run between its chunks", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.equal(addUserAccount({ name: "mia", password: "mia-password-123" }).status, 201);
  const mia = listActiveTenants().find((tenant) => tenant.name === "mia");
  const asMia = (run) => runWithUserContext(mia, run);
  seed(3000);
  asMia(() => seed(200));

  const coordinator = createWorkerCoordinator({ holderId: "companion-turns", role: "all" });
  await coordinator.start();
  try {
    await until(() => count("recorded") >= 40, "the first chunk");
    const { id } = asMia(() => enqueueBackgroundJob("repair_playstate_episode_ids"));
    const own = enqueueBackgroundJob("repair_playstate_episode_ids");
    await until(() => asMia(() => getBackgroundJob(id)).status === "succeeded" && getBackgroundJob(own.id).status === "succeeded", "the other jobs");
    assert.ok(count("received") > 2000, "both ran long before the first sync was done");
    await until(() => asMia(() => count("recorded")) === 200, "the other user's own items");
    assert.ok(count("received") > 1000, "the users take turns");
    await until(() => count("recorded") === 3000, "every item", 180_000);
    const jobs = db.prepare("SELECT status FROM background_jobs WHERE type = 'companion_match'").all();
    assert.ok(jobs.length <= 2, "one job carries the whole sync");
  } finally {
    await coordinator.stop();
    db.close();
  }
});
