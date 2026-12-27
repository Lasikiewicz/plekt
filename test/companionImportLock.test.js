// While an import runs nobody can answer its entries, and every import gets to its end by itself or says what it waits for.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-lock-");
const { browser, DAY, db, episode, film, history, HOUR, items, jobOptions, MINUTE, outages, record, reset, statuses } = await import("./companionHistoryHelpers.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleCompanionReview } = await import("../server/src/routes/companionReview.js");
const { runCompanionChunk } = await import("../server/src/utils/companion/job.js");
const { noteCompanionJob } = await import("../server/src/utils/companion/history.js");
const { queueCompanionMatching } = await import("../server/src/utils/companion/matchJob.js");
const { claimForMatching } = await import("../server/src/utils/companion/matchStore.js");
const { metadataIsAway } = await import("../server/src/utils/companion/outage.js");
const { companionServices, companionStatus } = await import("../server/src/utils/companion/observations.js");
const { importProgress } = await import("../server/src/utils/companion/progress.js");
const { reviewList, reviewSummary } = await import("../server/src/utils/companion/review.js");
const { companionImportStateMigration } = await import("../server/src/utils/companion/schema.js");
const { revokeCompanionToken } = await import("../server/src/utils/companion/tokens.js");
const { createCompanionItemMatcher } = await import("../server/src/utils/companion/itemMatcher.js");
const { importProgressHtml } = await import("../public/modules/companion-review-progress.js");
const { companionServicesHtml } = await import("../public/modules/companion-settings.js");

const START = Date.UTC(2020, 5, 1, 20);
const unknown = { progress: null };
const importing = (extra) => browser({ mode: "importing", cutoff: Date.now(), ...extra });
const stage = (service = "netflix", now) => importProgress(now).imports.find((entry) => entry.service === service)?.stage;
const waits = (service = "netflix", now) => importProgress(now).imports.find((entry) => entry.service === service).waiting.map(({ reason }) => reason);
const revoke = () => { for (const id of db.prepare("SELECT id FROM companion_tokens").pluck().all()) revokeCompanionToken(id); };
/** A title that is not remembered, so it has to be looked up. */
const stranger = (serviceItemId, extra = {}) => ({ ...film("heat", START), serviceItemId, title: `Film ${serviceItemId}`, ...extra });
async function answer(action, body) {
  const out = {};
  const res = { status(value) { out.status = value; return res; }, set() { return res; }, setHeader() {}, send(text) { out.body = JSON.parse(text); return res; } };
  const headers = { "x-api-key": AUTH.apiKey };
  await handleCompanionReview({ method: "POST", body, headers, query: {}, get: (name) => headers[name.toLowerCase()], ip: "10.0.0.1", socket: {} }, res, `companion-review/${action}`);
  return out;
}
test.after(() => db.close());
beforeEach(reset);

test("no answer is taken while the import runs, in any step, and each is taken once it is over", async (t) => {
  t.mock.method(console, "error", () => {});
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), film("heat", START + DAY, unknown), episode(3, START, unknown)]);
  await record();
  const [first, second, third] = items().map(({ id }) => id);
  const before = JSON.stringify(items());
  const answers = [["approve", { items: [{ id: first }] }], ["dismiss", { ids: [first, second] }], ["match", { ids: [first], mediaType: "movie", tmdbId: "11" }], ["match", { ids: [third], suggested: true }]];
  const refusedAll = async (when) => {
    for (const [action, body] of answers) {
      const { status, body: said } = await answer(action, body);
      assert.deepEqual([status, said.code], [409, "COMPANION_IMPORT_RUNNING"], `${action} while ${when}`);
      assert.equal(said.error, "The Netflix import is still running, so nothing was changed. You can answer when it is finished.");
    }
  };
  await refusedAll("reading");
  netflix.finish();
  assert.equal(stage(), "rules", "the browser is done and Plekt is not");
  await refusedAll("checking");
  assert.equal(JSON.stringify(items()), before);

  await record();
  assert.equal(stage(), "finished");
  assert.equal((await answer("dismiss", { ids: [second] })).body.dismissed, 1);
  assert.equal((await answer("approve", { items: [{ id: first }] })).body.approved, 1);
  assert.deepEqual([stage(), reviewList().items.map(({ id }) => id)], ["finished", [third]], "an answer does not start the import again");
  await record();
  assert.deepEqual(statuses(), ["recorded", "dismissed", "needs_review progress"]);
});

test("Netflix and Prime Video are locked apart, and only what can be answered is counted", async () => {
  const prime = importing({ service: "primevideo" });
  prime.upload(film("heat", Date.now() + DAY, { progress: 96 }));
  prime.finish();
  await record();
  const netflix = importing();
  netflix.upload([film("arrival", Date.now() + DAY), film("heat", START, unknown)]);
  await record();
  assert.deepEqual([stage("primevideo"), stage()], ["finished", "reading"]);
  assert.deepEqual(reviewList().items.map(({ service }) => service), ["primevideo"], "the server does not list the locked ones");
  assert.deepEqual([reviewSummary().total, reviewSummary().unfinished, reviewSummary().importing, companionStatus().review], [1, false, true, { total: 1, reasons: { date: 1 } }]);
  assert.deepEqual(companionServices().map(({ service, importing: runs, waiting }) => [service, runs, waiting]), [["netflix", true, 0], ["primevideo", false, 1]]);
  const [card, other] = companionServicesHtml(companionServices()).split("</li>");
  assert.match(card, /Importing<.*See import/s);
  assert.match(other, /1 to check<.*Review/s);
  const [mine, theirs] = items().map(({ id }) => id);
  assert.equal((await answer("dismiss", { ids: [theirs] })).status, 409);
  assert.equal((await answer("dismiss", { ids: [mine, theirs] })).status, 409, "nothing of a mixed answer is saved");
  assert.equal((await answer("dismiss", { ids: [mine] })).body.dismissed, 1);
  netflix.finish();
  await record();
  assert.deepEqual([reviewSummary().total, reviewSummary().unfinished, reviewSummary().importing], [1, true, false]);
});

test("a profile whose import is over can answer while another profile of the service imports", async () => {
  const one = importing({ profileId: "P1" });
  one.upload(film("arrival", START, unknown));
  one.finish();
  await record();
  importing({ profileId: "P2" }).upload(film("heat", START, unknown));
  await record();
  assert.equal(reviewList().items.length, 0, "the service's page shows the import only");
  assert.equal((await answer("dismiss", { ids: [items()[1].id] })).status, 409);
  assert.equal((await answer("dismiss", { ids: [items()[0].id] })).body.dismissed, 1);
});

test("an import ends without the browser once that has sent everything, also when nothing came", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START), film("heat", START, unknown)]);
  netflix.finish();
  importing({ service: "primevideo" }).finish();
  db.prepare("UPDATE companion_tokens SET last_used_at = 1").run();
  assert.equal(queueCompanionMatching(), true, "the worker finds it by itself");
  await record();
  assert.deepEqual([stage(), stage("primevideo"), statuses()], ["finished", "finished", ["recorded", "needs_review progress"]]);
  db.prepare("DELETE FROM background_jobs").run();
  assert.equal(queueCompanionMatching(), false, "and nothing is left to do");
});

test("later plays and late entries never lock a finished import again, and a new import does", async () => {
  const netflix = importing({ cutoff: START + 10 * DAY });
  netflix.upload(film("arrival", START, unknown));
  netflix.finish();
  await record();
  netflix.upload([film("heat", START + DAY), film("arrival", Date.now() - HOUR, unknown)]);
  assert.deepEqual([stage(), reviewList().items.length, importProgress().pending], ["finished", 1, [{ service: "netflix", count: 2, later: 0, laterAt: null }]]);
  await record();
  assert.equal(reviewList().items.length, 2);
  netflix.restart();
  assert.deepEqual([stage(), reviewList().items.length], ["reading", 0]);
  assert.equal((await answer("dismiss", { ids: [items()[0].id] })).status, 409);
});

test("a finished import gets to its end while another one is still being read", async () => {
  const netflix = importing();
  netflix.upload([1, 3, 5, 7].map((number) => episode(number, START + number * DAY, unknown)));
  netflix.finish();
  const prime = importing({ service: "primevideo" });
  let sent = 0;
  // Something new of Prime Video before every item that is checked: its own check would never be over.
  const clock = () => { if (sent < 400) prime.upload(film("heat", START - ++sent * DAY, unknown)); return Date.now(); };
  for (let turn = 0; turn < 3 && stage() !== "finished"; turn += 1) await runCompanionChunk({ ...jobOptions, clock, limit: 5 });
  assert.deepEqual([stage(), stage("primevideo")], ["finished", "reading"]);
  assert.ok(sent < 400, "Prime Video was still sending");
});

test("titles of a finished import are looked up before those of one that is still being read", async () => {
  importing({ service: "primevideo" }).upload(Array.from({ length: 6 }, (_, index) => episode(index + 1, START)));
  const netflix = importing();
  netflix.upload(film("arrival", START));
  netflix.finish();
  assert.deepEqual(claimForMatching.immediate(2, Date.now()).map(({ service }) => service), ["netflix", "primevideo"]);
});

test("a browser disconnected in Settings ends its import with what it sent, and the page says the rest is missing", async () => {
  importing().upload([film("arrival", START), film("heat", START, unknown)]);
  revoke();
  assert.equal(stage(), "matching", "what arrived is still checked");
  assert.match(importProgressHtml(importProgress()), /no longer connected, so Plekt goes on with what it received/);
  assert.equal(queueCompanionMatching(), true);
  await record();
  assert.deepEqual([stage(), reviewList().items.length], ["finished", 1]);
  const later = Date.now() + 9 * DAY;
  assert.match(importProgressHtml(importProgress(later)), /the rest of your Netflix history was not read\. To import it, connect a browser in .*Take over the import/s);
  assert.equal(db.prepare("SELECT state FROM companion_first_syncs").pluck().get(), "importing", "the extension is still told to take over");

  // A new browser that takes over reads everything, and then nothing is missing.
  const again = importing();
  assert.equal(stage(), "reading");
  again.upload([film("arrival", START), film("heat", START, unknown), film("unknown", START)]);
  again.finish();
  await record();
  assert.equal(stage(), "finished");
  assert.doesNotMatch(importProgressHtml(importProgress()), /was not read/);
});

test("the same browser, connected again with a new token, goes on where it stopped and the page waits for it", async () => {
  const netflix = importing();
  netflix.upload(film("heat", START, unknown));
  revoke();
  await record();
  assert.equal(stage(), "finished");
  netflix.reconnect();
  netflix.upload(film("arrival", START));
  assert.equal(stage(), "reading");
  netflix.finish();
  await record();
  assert.deepEqual([stage(), importProgress().imports[0].unread, statuses()], ["finished", false, ["needs_review progress", "recorded"]]);
});

test("an entry that keeps failing holds the import up for about 7 minutes, and is tried again later", async (t) => {
  t.mock.method(console, "error", () => {});
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), stranger("x1"), stranger("x2")]);
  netflix.finish();
  const failing = { search: async () => { throw new TypeError("no answer"); }, metadataAnswers: async () => true };
  let time = Date.now();
  const started = time;
  while (stage("netflix", time) !== "finished" && time - started < HOUR) {
    await record({ ...failing, clock: () => time });
    if (stage("netflix", time) !== "finished") assert.deepEqual(waits("netflix", time), ["retry"]);
    time += 30_000;
  }
  assert.ok(time - started > 5 * MINUTE && time - started < 10 * MINUTE, `${(time - started) / MINUTE} minutes`);
  assert.deepEqual([reviewList().items.length, items().slice(1).map(({ status, match_attempts: tries }) => [status, tries])], [1, [["received", 3], ["received", 3]]]);
  const [{ later, laterAt }] = importProgress(time).pending;
  assert.deepEqual([later, laterAt > time], [2, true]);
  // In the end they wait for the user, and that does not lock anything.
  for (let day = 1; day < 4; day += 1) await record({ ...failing, clock: () => time + day * DAY });
  assert.deepEqual([stage(), statuses().slice(1)], ["finished", ["needs_review match", "needs_review match"]]);
});

test("one title the metadata service cannot answer for does not stop the others, and a real outage does", async (t) => {
  t.mock.method(console, "error", () => {});
  const netflix = importing();
  netflix.upload([stranger("bad", { title: "A bad one" }), film("arrival", START)]);
  netflix.finish();
  const search = async () => { throw Object.assign(new Error("TMDB request failed with 500"), { status: 500 }); };
  const before = Date.now() - 6 * MINUTE;
  await record({ search, metadataAnswers: async () => false, clock: () => before });
  assert.deepEqual([items()[0].status, items()[0].match_attempts, waits("netflix", before)], ["received", 0, ["metadata"]], "TMDB is away: nothing is counted, and the page says so");
  assert.equal(importProgress(before).imports[0].waiting[0].until, before + 5 * MINUTE);
  await record({ search, metadataAnswers: async () => true });
  assert.deepEqual([items()[0].match_attempts, statuses()[1]], [1, "recorded"], "TMDB answers, so it is this title");
  // After a rate limit Plekt asks nothing for a while, so that is always the service.
  assert.equal(await metadataIsAway(Object.assign(new Error("cooling down"), { status: 429 }), async () => true), true);
});

test("a watch whose runtime cannot be read is asked about after three tries, and holds up nothing else", async (t) => {
  t.mock.method(console, "error", () => {});
  await (await import("../server/src/utils/dataRepo.js")).insertWatchRecord({ title: "Heat", media_type: "movie", tmdb_id: "11", watched_at: new Date(START - HOUR).toISOString(), source: "trakt_import", sync_action: "unwatched" });
  const netflix = importing();
  netflix.upload([film("heat", START), film("arrival", START + DAY)]);
  netflix.finish();
  outages.runtimes = true;
  const options = { metadataAnswers: async () => true };
  await record(options);
  assert.deepEqual(statuses(), ["matched", "recorded"]);
  for (const minute of [2, 4]) await record({ ...options, clock: () => Date.now() + minute * MINUTE });
  assert.equal(statuses()[0], "matched", "a few minutes without an answer are no question for the user yet");
  await record({ ...options, clock: () => Date.now() + 8 * MINUTE });
  assert.deepEqual([statuses()[0], stage()], ["needs_review save", "finished"]);
});

test("one entry whose progress cannot be checked waits for the user and the rest is still checked", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const netflix = importing();
  // Each is the last play of a season run, so its runtime is looked up. The first show's lists cannot be read.
  netflix.upload([episode(28, START), episode(29, START + HOUR), episode(30, START + 2 * HOUR, unknown), film("arrival", START + 6 * HOUR)]);
  netflix.finish();
  await record({ getSeasonLists: async () => { throw new TypeError("broken answer"); } });
  assert.deepEqual([statuses()[2], stage()], ["needs_review progress", "finished"]);
  assert.match(said.mock.calls[0].arguments[0], /could not check how far/);
});

test("a server that stopped in the middle ends the import after the claims run out", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START), film("heat", START, unknown)]);
  netflix.finish();
  claimForMatching.immediate(40, Date.now());
  await record();
  assert.deepEqual([stage(), waits()], ["matching", ["claimed"]]);
  const later = Date.now() + 5 * MINUTE + 1;
  assert.deepEqual([waits("netflix", later + 20_000), waits("netflix", later + MINUTE)], [[], ["turn"]], "the time before that was not waiting for other work");
  assert.equal(queueCompanionMatching(later), true);
  await record({ clock: () => later });
  assert.equal(stage(), "finished");
});

test("a pause that an earlier start of Plekt wrote down is over as soon as the job works again", async () => {
  const netflix = importing();
  netflix.upload(stranger("x1"));
  netflix.finish();
  noteCompanionJob({ matchingUntil: Date.now() + 5 * MINUTE });
  assert.deepEqual(waits(), ["metadata"]);
  queueCompanionMatching();
  const seen = [];
  await record({ search: async () => { seen.push(waits()); return []; } });
  assert.deepEqual([seen[0], stage()], [[], "finished"]);
});

test("a failed backup keeps the import locked, with the reason and the next try", async (t) => {
  t.mock.method(console, "error", () => {});
  const netflix = importing();
  netflix.upload(film("arrival", START));
  netflix.finish();
  await record({ createBackup: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } });
  assert.deepEqual([stage(), waits(), history().length], ["saving", ["backup"], 0]);
  assert.match(importProgressHtml(importProgress()), /nothing is added yet\. Plekt may not write to its backup folder\. It tries again at about \d/);
  await record({ clock: () => Date.now() + 6 * MINUTE });
  assert.deepEqual([stage(), history().length], ["finished", 1]);
});

test("a job that fails says so, and one that waits behind other work names that", () => {
  const netflix = importing();
  netflix.upload(film("arrival", START));
  netflix.finish();
  queueCompanionMatching();
  assert.deepEqual(waits("netflix", Date.now() + MINUTE), ["turn"]);
  db.prepare("UPDATE background_jobs SET status = 'failed', finished_at = ?").run(Date.now());
  assert.deepEqual(waits(), ["error"]);
  assert.match(importProgressHtml(importProgress()), /Something went wrong in Plekt\. It tries again within a minute/);
});

test("an upgrade keeps the lists of imports that were over open, and holds the others until they are done", async () => {
  for (const [service, status] of [["netflix", "needs_review"], ["primevideo", "matched"]]) {
    const companion = importing({ service });
    companion.upload(film("arrival", START, unknown));
    companion.finish();
    db.prepare("UPDATE companion_observations SET status = ? WHERE service = ?").run(status, service);
  }
  db.exec("ALTER TABLE companion_first_syncs DROP COLUMN settled_at");
  companionImportStateMigration.up(db);
  assert.deepEqual([stage(), stage("primevideo")], ["finished", "saving"]);
  db.prepare("UPDATE companion_first_syncs SET settled_at = NULL").run();
  companionImportStateMigration.up(db);
  assert.equal(stage(), "rules", "it only fills in what the upgrade itself added");
});

test("a matcher that fails is not mistaken for an empty answer", async () => {
  await assert.rejects(createCompanionItemMatcher({ service: "netflix", search: async () => { throw new TypeError("x"); }, verifiedRow: async () => null }).match(stranger("z")), TypeError);
});
