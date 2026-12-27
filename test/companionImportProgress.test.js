// What the Companion review page says about an import: the server's figures and the text.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-progress-");
const { browser, DAY, db, episode, film, HOUR, jobOptions, MINUTE, outages, record, reset } = await import("./companionHistoryHelpers.js");
const { importProgress } = await import("../server/src/utils/companion/progress.js");
const { queueCompanionMatching, runCompanionMatchChunk } = await import("../server/src/utils/companion/matchJob.js");
const { runUnknownProgressChunk } = await import("../server/src/utils/companion/unknownProgress.js");
const { reviewList } = await import("../server/src/utils/companion/review.js");
const { beginManagedMovePause } = await import("../server/src/utils/managedProfilePause.js");
const { importProgressHtml, importStepText, pendingText, serviceActivity } = await import("../public/modules/companion-review-progress.js");

const START = Date.UTC(2020, 5, 1, 20);
const importing = (extra) => browser({ mode: "importing", cutoff: Date.now(), ...extra });
const only = (now) => { const { imports } = importProgress(now); assert.equal(imports.length, 1); return imports[0]; };
const shown = () => importProgressHtml(importProgress());
const reasons = (now) => only(now).waiting.map((wait) => wait.reason);
const sum = ({ left, added, already, tooLittle, leftOut, review }) => left + added + already + tooLittle + leftOut + review;
test.after(() => db.close());
beforeEach(async () => { await reset(); db.prepare("DELETE FROM managed_profile_pause").run(); });

test("nothing is shown without an import, or for a profile that started from now", () => {
  assert.deepEqual([importProgress(5).imports, importProgress(5).pending, importProgress(5).now], [[], [], 5]);
  browser().upload(film("arrival", Date.now() - HOUR));
  assert.deepEqual([importProgress().imports, importProgress().pending], [[], [{ service: "netflix", count: 1, later: 0, laterAt: null }]]);
  assert.equal(importProgressHtml(importProgress()), "");
  assert.equal(pendingText(importProgress(), "netflix"), "Plekt is working on 1 entry. You can go on here.");
  assert.equal(pendingText(importProgress(), "primevideo"), "");
});

test("an import goes from reading to finished, and every entry is counted once", async () => {
  const companion = importing({ service: "primevideo" });
  companion.upload([film("arrival", START), film("heat", START, { progress: 5 }), film("heat", START + DAY, { progress: null }), episode(1, START, { contentType: "trailer" }), episode(2, START)]);
  let entry = only();
  assert.deepEqual([entry.stage, entry.counts.total, entry.counts.left, entry.counts.tooLittle, entry.counts.leftOut], ["reading", 5, 3, 1, 1]);
  assert.equal(sum(entry.counts), 5);
  assert.match(shown(), /5 entries received so far: 2 checked, 3 left to check\. Prime Video does not say how long your history is/);
  assert.match(shown(), /keep the browser with Plekt Companion open/);
  assert.doesNotMatch(shown(), /<progress/, "no bar without a total");

  companion.finish();
  assert.equal(only().stage, "matching");
  assert.match(shown(), /2 of 5 entries checked, 3 left/);
  assert.match(shown(), /<progress max="5" value="2"/);
  assert.match(shown(), /Your browser has sent everything, so you can close it/);
  db.prepare("UPDATE companion_observations SET status = 'matched' WHERE status = 'received'").run();
  assert.equal(only().stage, "saving");
  assert.match(shown(), /2 of 5 entries done, 3 left/);
  db.prepare("UPDATE companion_observations SET status = 'received' WHERE status = 'matched'").run();

  await record();
  entry = only();
  assert.deepEqual([entry.stage, entry.counts.left, entry.counts.added, entry.counts.review, sum(entry.counts)], ["finished", 0, 2, 1, 5]);
  assert.match(shown(), /is finished\. 5 entries: 2 added to your history, 1 too little watched, 1 left out\./);
  assert.deepEqual(reviewList().progress.imports.map((item) => item.stage), ["finished"], "the list carries it too");
  assert.deepEqual(importProgress(Date.now() + 2 * DAY).imports, [], "and it goes after a day");
});

test("the card names every step with its state, what the numbers mean, and when something last happened", () => {
  const companion = importing();
  companion.upload([film("arrival", START), film("heat", START, { progress: 5 })]);
  companion.finish();
  const html = importProgressHtml(importProgress(Date.now() + 8_000));
  const steps = [...html.matchAll(/<li data-state="(\w+)"[^>]*><b>([^<]+)<\/b> <span>([^<]+)</g)].map(([, state, name, text]) => [state, name, text]);
  assert.deepEqual(steps, [["done", "Reading from your browser", "Done"], ["now", "Matching titles", "Now"], ["next", "Adding watches to your history", "Still to come"],
    ["next", "Checking entries without progress", "Still to come"], ["next", "Ready to review", "Still to come"]]);
  assert.equal(html.match(/aria-current="step"/g).length, 1);
  assert.match(html, /the list opens here by itself and you can answer\. You can leave this page/);
  assert.match(html, /Last progress: \d+ seconds ago\./);
  assert.match(html, /<dt>Too little watched<\/dt><dd><b>1<\/b> <span>You stopped too early for it to count as watched\.</);
  assert.match(html, /<dt>For you to answer<\/dt><dd><b>0<\/b>/, "shown from the start, so a growing number is no surprise");
  assert.doesNotMatch(html, /role="status"|aria-live/, "a number that changes every few seconds is not read aloud");
  assert.match(importProgressHtml(importProgress(Date.now() + 5 * MINUTE)), /Last progress: 5 minutes ago, at \d/);
  assert.equal(importStepText(importProgress(), "netflix"), "Netflix import: Matching titles.");
  assert.doesNotMatch(html, /\w \? \w/, "no lost separator");
});

test("the check of entries without progress says how many it has done, for each import on its own", async () => {
  const netflix = importing();
  netflix.upload([1, 3, 5, 7, 9].map((number) => episode(number, START + number * DAY, { progress: null })));
  netflix.finish();
  await runCompanionMatchChunk(jobOptions);
  const prime = importing({ service: "primevideo" });
  prime.upload(film("heat", START, { progress: null }));
  prime.finish();
  const stages = () => Object.fromEntries(importProgress().imports.map((entry) => [entry.service, entry.stage]));
  const check = (service) => importProgress().imports.find((entry) => entry.service === service).check;
  assert.deepEqual([stages(), check("netflix")], [{ netflix: "rules", primevideo: "matching" }, { total: 5, left: 5 }]);
  let time = Date.now();
  await runUnknownProgressChunk({ ...jobOptions, clock: () => (time += 100), settleBudgetMs: 400 });
  const { total, left } = check("netflix");
  assert.ok(total === 5 && left > 0 && left < 5, `${left} left`);
  assert.match(shown(), new RegExp(`${5 - left} of 5 entries checked, ${left} left`));
  assert.match(shown(), /For some entries Netflix did not say how much you watched/);
  await record();
  assert.deepEqual(stages(), { netflix: "finished", primevideo: "finished" });
});

test("a quiet browser is named while an import is being read, and the text says what to do", () => {
  importing().upload(film("arrival", START));
  assert.deepEqual(reasons(), []);
  const later = Date.now() + 4 * MINUTE;
  assert.ok(reasons(later).includes("browser"));
  const html = importProgressHtml(importProgress(later), later);
  assert.match(html, /Waiting for your browser\. Nothing has come in since .* reading goes on from where it stopped/);
  assert.match(html, /Netflix: the import is waiting/);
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
  assert.deepEqual(serviceActivity({ imports }, "netflix"), { label: "Reading", moving: true, locked: true });
  assert.deepEqual(serviceActivity({ imports }, "primevideo"), { label: "Waiting", moving: false, locked: true });
  imports[1].waiting = [];
  assert.deepEqual(serviceActivity({ imports }, "primevideo"), { label: "Matching titles", moving: true, locked: true });
  imports[0].stage = "finished";
  assert.deepEqual(serviceActivity({ imports }, "netflix"), { label: "", moving: false, locked: false });
});
