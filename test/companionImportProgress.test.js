// What the Companion review page says about an import: the server's figures and the text.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-progress-");
const { browser, DAY, db, episode, film, HOUR, MINUTE, outages, record, reset } = await import("./companionHistoryHelpers.js");
const { importProgress } = await import("../server/src/utils/companion/progress.js");
const { queueCompanionMatching } = await import("../server/src/utils/companion/matchJob.js");
const { reviewList } = await import("../server/src/utils/companion/review.js");
const { beginManagedMovePause } = await import("../server/src/utils/managedProfilePause.js");
const { importActive, importProgressHtml, serviceActivity } = await import("../public/modules/companion-review-progress.js");

const START = Date.UTC(2020, 5, 1, 20);
const importing = (extra) => browser({ mode: "importing", cutoff: Date.now(), ...extra });
const only = (now) => { const { imports } = importProgress(now); assert.equal(imports.length, 1); return imports[0]; };
const reasons = (now) => only(now).waiting.map((wait) => wait.reason);
const sum = ({ left, added, already, tooLittle, leftOut, review }) => left + added + already + tooLittle + leftOut + review;
test.after(() => db.close());
beforeEach(async () => { await reset(); db.prepare("DELETE FROM managed_profile_pause").run(); });

test("nothing is shown without an import, or for a profile that started from now", () => {
  assert.deepEqual(importProgress(), { imports: [], otherPending: 0 });
  browser().upload(film("arrival", Date.now() - HOUR));
  assert.deepEqual(importProgress(), { imports: [], otherPending: 1 });
  assert.equal(importProgressHtml(importProgress()), "");
});

test("an import goes from reading to finished, and every entry is counted once", async () => {
  const companion = importing({ service: "primevideo" });
  companion.upload([film("arrival", START), film("heat", START, { progress: 5 }), film("heat", START + DAY, { progress: null }), episode(1, START, { contentType: "trailer" }), episode(2, START)]);
  let entry = only();
  assert.deepEqual([entry.stage, entry.counts.total, entry.counts.left, entry.counts.tooLittle, entry.counts.leftOut], ["reading", 5, 3, 1, 1]);
  assert.equal(sum(entry.counts), 5);
  assert.match(importProgressHtml(importProgress()), /5 entries received so far: 2 checked, 3 left\. Prime Video does not say how long the history is/);
  assert.doesNotMatch(importProgressHtml(importProgress()), /<progress/, "no bar without a total");

  companion.finish();
  assert.equal(only().stage, "matching");
  assert.match(importProgressHtml(importProgress()), /2 of 5 entries checked, 3 left/);
  assert.match(importProgressHtml(importProgress()), /<progress max="5" value="2"/);
  db.prepare("UPDATE companion_observations SET status = 'matched' WHERE status = 'received'").run();
  assert.equal(only().stage, "saving");
  db.prepare("UPDATE companion_observations SET status = 'received' WHERE status = 'matched'").run();

  await record();
  entry = only();
  assert.deepEqual([entry.stage, entry.counts.left, entry.counts.added, entry.counts.review, sum(entry.counts)], ["finished", 0, 2, 1, 5]);
  assert.equal(importActive(importProgress()), false);
  assert.match(importProgressHtml(importProgress()), /is finished\. 5 entries: 2 added to your history, 1 too little watched, 1 left out\./);
  assert.deepEqual(reviewList().progress.imports.map((item) => item.stage), ["finished"], "the list carries it too");
  assert.deepEqual(importProgress(Date.now() + 2 * DAY).imports, [], "and it goes after a day");
});

test("the first-import rules are named only for the import that brought the newest entries", async () => {
  const netflix = importing();
  netflix.upload(film("arrival", START, { progress: null }));
  netflix.finish();
  await record();
  const prime = importing({ service: "primevideo" });
  prime.upload(film("heat", START, { progress: null }));
  prime.finish();
  const stages = () => Object.fromEntries(importProgress().imports.map((entry) => [entry.service, entry.stage]));
  assert.deepEqual(stages(), { netflix: "finished", primevideo: "matching" });
  db.prepare("UPDATE companion_observations SET status = 'needs_review', reasons = '[\"progress\"]', match_json = '{\"mediaType\":\"movie\",\"tmdbId\":\"11\",\"title\":\"Heat\"}' WHERE service = 'primevideo'").run();
  assert.deepEqual(stages(), { netflix: "finished", primevideo: "rules" });
  assert.match(importProgressHtml(importProgress()), /settling what it can of the entries Prime Video gave no progress for/);
  await record();
  assert.deepEqual(stages(), { netflix: "finished", primevideo: "finished" });
});

test("a quiet or disconnected browser is named while an import is being read", () => {
  importing().upload(film("arrival", START));
  assert.deepEqual(reasons(), []);
  const later = Date.now() + 4 * MINUTE;
  assert.ok(reasons(later).includes("browser"));
  assert.match(importProgressHtml(importProgress(later), later), /Waiting for the browser: Plekt last heard from the extension at/);
  db.prepare("DELETE FROM companion_tokens").run();
  assert.deepEqual(reasons(), ["revoked"]);
});

test("a job that has work and does not run says so, and a running one does not", () => {
  const companion = importing();
  companion.upload(film("arrival", START));
  companion.finish();
  const later = Date.now() + MINUTE;
  assert.deepEqual(reasons(), [], "a short pause between two turns is normal");
  assert.deepEqual(reasons(later), ["turn"]);
  queueCompanionMatching();
  assert.deepEqual(reasons(later), ["turn"], "queued is still waiting");
  db.prepare("UPDATE background_jobs SET status = 'running', heartbeat_at = ?").run(later);
  assert.deepEqual(reasons(later), []);
  beginManagedMovePause("move", []);
  assert.deepEqual(reasons(), ["move"]);
});

test("entries a stopped Plekt was checking say when they are taken up again", () => {
  const companion = importing();
  companion.upload(film("arrival", START));
  companion.finish();
  const claimedAt = Date.now();
  db.prepare("UPDATE companion_observations SET status = 'matching', updated_at = ?").run(claimedAt);
  assert.deepEqual(only().waiting, [{ reason: "claimed", until: claimedAt + 5 * MINUTE }]);
  assert.match(importProgressHtml(importProgress()), /Plekt was stopped while it was checking these/);
  queueCompanionMatching(claimedAt + 6 * MINUTE);
  assert.deepEqual(reasons(), [], "a queued job takes them");
});

test("an entry that waits for another try, and a metadata service that is away, both give the time", async () => {
  const companion = importing();
  companion.upload([film("arrival", START), film("heat", START)]);
  companion.finish();
  const until = Date.now() + 5 * MINUTE;
  db.prepare("UPDATE companion_observations SET retry_at = ? WHERE service_item_id = 'heat'").run(until);
  assert.deepEqual(only().waiting, [{ reason: "retry", until, count: 1 }]);
  db.prepare("UPDATE companion_observations SET retry_at = NULL").run();
  await (await import("../server/src/utils/dataRepo.js")).insertWatchRecord({ title: "Heat", media_type: "movie", tmdb_id: "11", watched_at: new Date(START - HOUR).toISOString(), source: "trakt_import", sync_action: "unwatched" });
  outages.runtimes = true;
  await record();
  outages.runtimes = false;
  const [wait] = only().waiting;
  assert.equal(wait.reason, "metadata");
  assert.match(importProgressHtml(importProgress()), /\(TMDB\) is not answering\. It tries again at about/);
});

test("a second import of a profile says how many entries came earlier, and names are escaped", async () => {
  const companion = importing();
  companion.upload(film("arrival", START));
  companion.finish();
  await new Promise((resolve) => setTimeout(resolve, 5));
  companion.restart();
  companion.upload([film("arrival", START), film("heat", START)]);
  assert.equal(only().counts.earlier, 1);
  assert.match(importProgressHtml(importProgress()), /1 entry came with an earlier import/);
  importing({ profileId: "P2" });
  db.prepare("UPDATE companion_first_syncs SET profile_name = '<b>x' WHERE profile_id = 'P2'").run();
  assert.match(importProgressHtml(importProgress()), /Netflix, &lt;b&gt;x/);
});

test("service buttons show active stages and distinguish a waiting import", () => {
  const imports = [
    { service: "netflix", stage: "reading", waiting: [] },
    { service: "primevideo", stage: "matching", waiting: [{ reason: "retry" }] },
  ];
  assert.deepEqual(serviceActivity({ imports }, "netflix"), { label: "Syncing", moving: true });
  assert.deepEqual(serviceActivity({ imports }, "primevideo"), { label: "Waiting", moving: false });
  imports[1].waiting = [];
  assert.deepEqual(serviceActivity({ imports }, "primevideo"), { label: "Matching titles", moving: true });
  imports[0].stage = "finished";
  assert.deepEqual(serviceActivity({ imports }, "netflix"), { label: "", moving: false });
});
