// What Plekt settles by itself when a first sync brings items with no progress.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-unknown-");
const { browser, DAY, db, episode, film, history, HOUR, iso, items, MINUTE, record, reset, statuses } = await import("./companionHistoryHelpers.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { approveItems, reviewList } = await import("../server/src/utils/companion/review.js");
const { companionServices } = await import("../server/src/utils/companion/observations.js");
const { queueCompanionMatching } = await import("../server/src/utils/companion/matchJob.js");
const { stayedToTheEnd, unknownProgressDue } = await import("../server/src/utils/companion/unknownProgress.js");

const START = Date.UTC(2020, 5, 1, 20);
const unknown = { progress: null };
const importing = () => browser({ mode: "importing", cutoff: Date.now() });
const watched = (at, extra) => repo.insertWatchRecord({ title: "Arrival", media_type: "movie", tmdb_id: "10", watched_at: iso(at), source: "trakt_import", sync_action: "watched", ...extra });
test.after(() => db.close());
beforeEach(reset);

test("a title Plekt already holds as watched is left out, and an unwatched one still asks", async () => {
  await watched(START + 400 * DAY);
  await watched(START, { title: "Heat", tmdb_id: "11", sync_action: "unwatched" });
  importing().upload([film("arrival", START, unknown), film("heat", START, unknown)]);
  await record();
  assert.deepEqual(statuses(), ["ignored watched", "needs_review progress"]);
  assert.equal(history("sync_action = 'watched'").length, 1);
});

test("an episode counts as finished when the next one was started 15 minutes to 30 days later", async () => {
  for (const [gap, expected] of [[14 * MINUTE, "needs_review progress"], [15 * MINUTE, "recorded"], [30 * DAY, "recorded"], [30 * DAY + 1, "needs_review progress"], [-HOUR, "needs_review progress"]]) {
    await reset();
    importing().upload([episode(1, START, unknown), episode(2, START + gap)]);
    await record();
    assert.deepEqual(statuses(), [expected, "recorded"], `${gap / MINUTE} minutes`);
  }
  // A skipped episode says nothing, and an item of two episodes counts from its last.
  await reset();
  importing().upload([episode(1, START, unknown), episode(3, START + 2 * HOUR), episode([5, 6], START, unknown), episode(7, START + 2 * HOUR)]);
  await record();
  assert.deepEqual(statuses(), ["needs_review progress", "recorded", "recorded", "recorded"]);
  assert.equal(history("source = 'companion_history'").length, 4);
});

test("staying with an episode for its whole length counts when the show is being watched", () => {
  const play = (number, at, season = 1) => ({ at, episodes: [{ season, episode: number }] });
  const item = play(10, START);
  const stayed = (plays, minutes, extra) => stayedToTheEnd(item, plays, { nextStart: START + minutes * MINUTE, runtimeMs: HOUR, endsSeason: false, ...extra });
  const one = [play(9, START - HOUR)];
  const run = [play(8, START - 2 * HOUR), ...one];
  assert.deepEqual([53, 54, 78, 79].map((minutes) => stayed(one, minutes)), [false, true, true, false]);
  assert.equal(stayed([], 60), false, "nothing says the show is being watched");
  assert.equal(stayed([play(12, START + DAY)], 60), true, "a later episode does");
  assert.equal(stayed([play(12, START + 31 * DAY)], 60), false);
  assert.equal(stayed([play(9, START - 31 * DAY)], 60), false);
  // The last episode of a season has no next one, so the run before it counts, however long the break after it.
  assert.equal(stayed(run, 5000, { endsSeason: true }), true);
  assert.equal(stayed(one, 5000, { endsSeason: true }), false);
  assert.equal(stayed(run, 40, { endsSeason: true }), false, "something else was started before it was over");
  assert.equal(stayed(run, 60, { runtimeMs: 0, endsSeason: true }), false, "without a runtime nothing is known");
  assert.equal(stayedToTheEnd(item, run, { nextStart: null, runtimeMs: HOUR, endsSeason: true }), false);
});

test("the last episode of a season is settled from the profile's next play, for Netflix episodes only", async () => {
  const plays = (extra) => [episode(28, START), episode(29, START + HOUR), episode(30, START + 2 * HOUR, unknown), film("arrival", START + extra)];
  importing().upload(plays(4 * HOUR));
  await record();
  assert.equal(statuses()[2], "recorded");
  await reset();
  importing().upload(plays(2 * HOUR + 40 * MINUTE));
  await record();
  assert.equal(statuses()[2], "needs_review progress", "a film was started before it was over");
  await reset();
  browser({ mode: "importing", cutoff: Date.now(), service: "primevideo" }).upload(plays(4 * HOUR));
  await record();
  assert.equal(statuses()[2], "needs_review progress", "Prime Video gives the time a play ended");
  await reset();
  importing().upload(plays(4 * HOUR));
  await record({ getSeasonLists: async () => { throw Object.assign(new Error("down"), { status: 503 }); } });
  assert.deepEqual([statuses()[2], unknownProgressDue()], ["needs_review progress", false], "an outage leaves it waiting and holds nothing up");
  await reset();
  importing().upload([film("heat", START, unknown), film("arrival", START + 3 * HOUR)]);
  await record();
  assert.equal(statuses()[0], "needs_review progress", "a film is never assumed");
});

test("another profile's or service's next episode proves nothing", async () => {
  importing().upload(episode(1, START, unknown));
  browser({ mode: "importing", cutoff: Date.now(), profileId: "P2" }).upload(episode(2, START + HOUR));
  browser({ mode: "importing", cutoff: Date.now(), service: "primevideo" }).upload(episode(2, START + 3 * DAY));
  await record();
  assert.equal(statuses()[0], "needs_review progress");
});

test("an older page that arrives later is checked again, and a finished check does not repeat", async () => {
  const companion = importing();
  companion.upload(episode(2, START, unknown));
  await record();
  assert.deepEqual([statuses(), unknownProgressDue()], [["needs_review progress"], false]);
  companion.upload(episode(3, START + HOUR));
  await record();
  assert.deepEqual([statuses(), unknownProgressDue()], [["recorded", "recorded"], false]);
});

test("the group question waits while the job still has something to check", async () => {
  importing().upload(film("arrival", START, unknown));
  assert.equal(reviewList().checking, false);
  assert.equal(queueCompanionMatching(), true);
  assert.equal(reviewList().checking, true);
});

test("the server counts the same rows as the page shows", async () => {
  const { reviewFilters, serviceTabs } = await import("../public/modules/companion-review-view.js");
  const rowsShown = () => serviceTabs(reviewList().items).reduce((sum, tab) => sum + tab.count, 0);
  const companion = importing();
  companion.upload([film("arrival", START, unknown), ...[1, 3, 5, 7, 9, 11, 13, 15].map((number) => episode(number, START, unknown))]);
  await record();
  assert.deepEqual([reviewList().items.length, reviewList().total, rowsShown()], [9, 0, 0], "they may not have been watched at all");
  assert.deepEqual([reviewList().reasons, reviewList().unfinished], [{}, true]);
  assert.deepEqual(reviewFilters(reviewList().items).map(([key, , count]) => [key, count]), [["films", 1], ["tv", 1]]);
  companion.upload([17, 19].map((number) => episode(number, START, unknown)));
  await record();
  assert.deepEqual([reviewList().items.length, reviewList().total, rowsShown()], [11, 0, 0]);
  browser({ mode: "importing", cutoff: Date.now(), service: "primevideo" }).upload([1, 3, 5].map((number) => episode(number, START - 60 * DAY, unknown)));
  await record();
  assert.deepEqual(companionServices().map(({ service, waiting, unfinished }) => [service, waiting, unfinished]), [["netflix", 0, true], ["primevideo", 0, true]]);
});

test("a long list is settled over several turns", async () => {
  importing().upload([...Array.from({ length: 6 }, (_, index) => episode(index + 1, START + index * HOUR, unknown)), episode(7, START + 6 * HOUR)]);
  let time = Date.now();
  await record({ clock: () => (time += 10), settleBudgetMs: 25 });
  assert.deepEqual([...new Set(statuses())], ["recorded"]);
});

test("plays after the first sync wait one by one, and the group can be approved", async () => {
  browser({ cutoff: START - DAY }).upload([episode(1, START, unknown), episode(2, START + HOUR)]);
  await record();
  assert.deepEqual(statuses(), ["needs_review progress", "recorded"]);
  await reset();
  const companion = importing();
  companion.upload(film("arrival", START, unknown));
  await record();
  assert.deepEqual([reviewList().importing, reviewList().items[0].firstSync], [true, true]);
  companion.finish();
  assert.equal(reviewList().importing, false);
  approveItems([{ id: items()[0].id }]);
  await record();
  assert.deepEqual(statuses(), ["recorded"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM tracker_write_intents").get().count, 0);
});
