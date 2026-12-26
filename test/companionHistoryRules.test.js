// Which Companion plays become watches: duplicates, dates, deletions, repeats and reviews.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-rules-");
const { browser, DAY, db, episode, film, history, HOUR, iso, items, MINUTE, outages, record, reset, statuses } = await import("./companionHistoryHelpers.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { applyUnwatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { applyTuningConfig, resetTuningForTests } = await import("../server/src/utils/tuning.js");
const { isFullSession, localDay } = await import("../server/src/utils/companion/playRules.js");
const { approveItems, dismissItems, reviewList } = await import("../server/src/utils/companion/review.js");
const { prepareNetflixImport } = await import("../server/src/utils/netflixImport.js");

const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error(`Unexpected request: ${url}`); };
test.after(() => { globalThis.fetch = realFetch; db.close(); });
test.beforeEach(reset);

const EVENING = Date.UTC(2026, 5, 12, 20);
const arrival = (watchedAt, source, extra = {}) => repo.insertWatchRecord({ title: "Arrival", media_type: "movie", tmdb_id: "10", imdb_id: "tt10", watched_at: iso(watchedAt), source, sync_action: "watched", ...extra });
const csvDay = (day, precision) => arrival(Date.parse(`${day}T12:00:00.000Z`), "netflix_import", precision ? { watch_provenance: { source: "netflix_import", ingest_path: "import", time_precision: precision } } : {});
const session = (minutes) => ({ sessionMs: minutes * MINUTE });
const offline = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
const unwatch = (media) => applyUnwatchedTransition({ isValid: true, source: "manual", ...media }, offline, createLoopStore(), { trackDispatch: false });
const times = () => history("sync_action = 'watched'").map((row) => row.watched_at);

/** Uploads plays one after another into a finished first sync and saves each. */
async function send(...plays) {
  const companion = browser({ cutoff: Date.UTC(2015, 0, 1) });
  for (const item of plays) { companion.upload(item); await record(); }
  return companion;
}

test("a new film and every episode of a two-part item become watches with their evidence", async () => {
  await send(film("arrival", EVENING), episode([1, 2], EVENING + HOUR));
  assert.deepEqual(statuses(), ["recorded", "recorded"]);
  const [movie, first, second] = history();
  assert.deepEqual([movie.title, movie.tmdb_id, movie.watched_at, movie.sync_action], ["Arrival", "10", iso(EVENING), "watched"]);
  assert.equal(movie.provenance.ingest_path, "companion");
  assert.equal(movie.provenance.percent_complete, 96);
  assert.equal(movie.provenance.client, "Netflix");
  assert.deepEqual([first.show_title, first.season, ...[first.episode, second.episode].sort()], ["The Boys", 1, 1, 2]);
  const links = db.prepare("SELECT relation, COUNT(*) AS count FROM companion_watch_links GROUP BY relation").all();
  assert.deepEqual(links, [{ relation: "recorded", count: 3 }]);
  assert.equal((await repo.getPlaystateForMedia({ type: "movie", title: "Arrival", ids: { tmdb: "10" } })).state, "watched");
});

test("initial imports skip watched films even after the import finishes, and later syncs still ask about repeats", async () => {
  await arrival(EVENING, "trakt_import");
  const companion = browser({ mode: "importing", cutoff: EVENING + DAY });
  companion.upload([film("arrival", EVENING + 2 * HOUR), film("arrival", EVENING - 2 * DAY, session(116))]);
  companion.finish();
  await record();
  assert.deepEqual(items().map(({ sync_class }) => sync_class), ["first_sync", "first_sync"]);
  assert.deepEqual(statuses(), ["ignored watched", "ignored watched"]);
  assert.deepEqual(times(), [iso(EVENING)]);
  assert.equal(reviewList().total, 0);

  companion.upload(film("arrival", EVENING + 2 * DAY));
  await record();
  assert.equal(items().at(-1).sync_class, "normal");
  assert.equal(statuses().at(-1), "needs_review repeat");
  assert.equal(reviewList().total, 1);
});

test("initial import skips watched episodes and saves the new part of a multi-episode match", async () => {
  await send(episode(1, EVENING));
  const companion = browser({ mode: "importing", profileId: "P2", cutoff: EVENING + DAY });
  companion.upload([episode(1, EVENING + 2 * HOUR), episode([1, 2], EVENING + 3 * HOUR)]);
  await record();
  assert.deepEqual(statuses(), ["recorded", "ignored watched", "recorded watched"]);
  assert.deepEqual(history().map(({ episode, watched_at }) => [episode, watched_at]), [[1, iso(EVENING)], [2, iso(EVENING + 3 * HOUR)]]);
  assert.equal(reviewList().total, 0);
});

test("a CSV day and a Companion time on that day are one watch, near midnight in the account's own time zone too", async () => {
  assert.equal(localDay(Date.UTC(2026, 5, 12, 23, 30), "Europe/Berlin"), "2026-06-13");
  // 23:30 UTC on the 12th is 01:30 on the 13th in Berlin, and that is the day the CSV holds.
  for (const [day, timeZone, at, status, count] of [
    ["2026-06-12", "UTC", EVENING, "duplicate", 1],
    ["2026-06-13", "Europe/Berlin", Date.UTC(2026, 5, 12, 23, 30), "duplicate", 1],
    ["2026-06-12", "America/New_York", Date.UTC(2026, 5, 13, 2), "duplicate", 1],
    ["2026-06-12", "Europe/Berlin", Date.UTC(2026, 5, 12, 23, 30), "recorded", 2],
  ]) {
    await reset();
    await csvDay(day, "day");
    browser({ cutoff: 1, timeZone }).upload(film("arrival", at, session(116)));
    await record();
    assert.deepEqual([statuses(), history().length], [[status], count], `${day} ${timeZone}`);
  }
});

test("two uploads cannot both claim one CSV day, and a real noon play is not a day-only date", async () => {
  await csvDay("2026-06-12");
  await send(film("arrival", EVENING - 6 * HOUR, session(116)), film("arrival", EVENING, session(116)));
  assert.deepEqual(statuses(), ["duplicate", "needs_review duplicate"], "the second play cannot claim the row, so the user is asked");
  assert.equal(history().length, 1);

  await reset();
  await csvDay("2026-06-12", "exact");
  await send(film("arrival", EVENING, session(116)));
  assert.deepEqual(statuses(), ["needs_review duplicate"]);
  assert.equal(history().length, 1);
});

test("a CSV imported after Companion does not add the same viewing again", async () => {
  browser({ cutoff: 1, timeZone: "Europe/Berlin" }).upload(film("arrival", Date.UTC(2026, 5, 12, 23, 30)));
  await record();
  const search = async ({ mediaType }) => ({ results: mediaType === "movie" ? [{ id: 10, title: "Arrival", release_date: "2016-11-10" }] : [] });
  const preview = (csv) => prepareNetflixImport(csv, { search, getAlternativeTitles: async () => [], getMovieRuntime: async () => 116, getHistory: repo.getCachedHistory });
  assert.equal((await preview("Title,Date\nArrival,6/13/26\nArrival,6/14/26")).records.length, 1, "only the other day is new");
  assert.equal((await preview("Title,Date\nArrival,6/12/26\nArrival,6/14/26")).records.length, 2, "the UTC day is not the day Netflix lists");
});

test("a start time here and an end time elsewhere are one viewing; a second play the same evening asks", async () => {
  await arrival(EVENING + 118 * MINUTE, "trakt_import");
  await send(film("arrival", EVENING, session(116)), film("arrival", EVENING + 5 * HOUR, session(116)));
  assert.deepEqual(statuses(), ["duplicate", "needs_review duplicate"]);
  assert.deepEqual(times(), [iso(EVENING + 118 * MINUTE)]);
});

test("a play within a day of another watch asks once, before or after it, and a day later it is new", async () => {
  for (const [hours, expected, count] of [[-24, "needs_review duplicate", 1], [24, "needs_review duplicate", 1], [-25, "recorded", 2], [25, "recorded", 2]]) {
    await reset();
    await arrival(EVENING, "trakt_import");
    await send(film("arrival", EVENING + hours * HOUR, session(116)));
    assert.deepEqual([statuses(), history().length], [[expected], count], `${hours} hours`);
  }
  // Answering that it is a separate play saves it, whichever question was asked.
  for (const [length, reason] of [[session(116), "duplicate"], [{}, "repeat"]]) {
    await reset();
    await arrival(EVENING, "trakt_import");
    await send(film("arrival", EVENING + 10 * HOUR, length));
    assert.deepEqual(statuses(), [`needs_review ${reason}`]);
    approveItems([{ id: items()[0].id }]);
    await record();
    assert.deepEqual([statuses(), history().length], [["recorded"], 2]);
  }
  // Two Companion plays, also from two services.
  await reset();
  await send(film("arrival", EVENING, session(116)));
  browser({ service: "primevideo", cutoff: 1 }).upload(film("arrival", EVENING + 10 * HOUR));
  await record();
  assert.deepEqual([statuses(), history().length], [["recorded", "needs_review duplicate"], 1]);
});

test("two possible matches, or no known runtime, ask the user, and the answer is kept", async () => {
  await csvDay("2026-06-12");
  await arrival(EVENING + 60 * MINUTE, "plex");
  await send(film("arrival", EVENING, session(116)));
  assert.deepEqual(statuses(), ["needs_review duplicate"]);
  await reset();
  await repo.insertWatchRecord({ title: "No Runtime", media_type: "movie", tmdb_id: "12", watched_at: iso(EVENING + 2 * HOUR), source: "plex", sync_action: "watched" });
  await send(film("unknown", EVENING));
  assert.deepEqual(statuses(), ["needs_review duplicate"]);
  assert.equal(approveItems([{ id: items()[0].id }]).approved, 1);
  await record();
  // Without a session length the repeat question comes next, once.
  assert.deepEqual(statuses(), ["needs_review repeat"]);
  approveItems([{ id: items()[0].id }]);
  await record();
  assert.deepEqual(statuses(), ["recorded"]);
  assert.equal(history().length, 2);
});

test("a film stored under a second identity still counts as the same film", async () => {
  await repo.insertWatchRecord({ title: "Arrival (2016)", media_type: "movie", imdb_id: "tt10", watched_at: iso(EVENING), source: "plex", sync_action: "watched" });
  await send(film("arrival", EVENING + 5 * MINUTE));
  assert.deepEqual([statuses(), history().length], [["duplicate"], 1]);
});

test("Netflix repeats need a session about as long as the title (Decision 82)", async () => {
  assert.deepEqual([87, 116, 232, 86, 233].map((minutes) => isFullSession(minutes * MINUTE, 116 * MINUTE)), [true, true, true, false, false]);
  assert.equal(isFullSession(null, 116 * MINUTE), false);
  const cases = [["a full session", session(116), ["recorded"], 2], ["18 seconds", { sessionMs: 18_000, progress: 90 }, ["needs_review repeat"], 1],
    ["the second half", session(50), ["needs_review repeat"], 1], ["no length", {}, ["needs_review repeat"], 1]];
  for (const [label, extra, expected, count] of cases) {
    await reset();
    await arrival(EVENING - 60 * DAY, "plex");
    await send(film("arrival", EVENING, extra));
    assert.deepEqual([statuses(), history().length], [expected, count], label);
  }
  // The extension can send the length later, and then nothing is left to ask.
  browser({ cutoff: 1 }).upload(film("arrival", EVENING, session(116)));
  await record();
  assert.deepEqual(statuses(), ["recorded"]);
});

test("two sittings arrive as two observations and give one watch", async () => {
  await send(film("arrival", EVENING, { progress: 45, ...session(50) }), film("arrival", EVENING + DAY, session(66)));
  assert.deepEqual([statuses(), times()], [["below_threshold", "recorded"], [iso(EVENING + DAY)]]);
  // The next sitting of a finished film is only a reopening.
  await send(film("arrival", EVENING + 2 * DAY, { sessionMs: 20_000 }));
  assert.deepEqual(statuses(), ["below_threshold", "recorded", "needs_review repeat"]);
});

test("Prime Video: finished again is a new watch, and a reopening at 1% changes nothing", async () => {
  const prime = browser({ service: "primevideo", cutoff: 1 });
  prime.upload([film("arrival", EVENING), film("arrival", EVENING + 60 * DAY), film("arrival", EVENING + 61 * DAY, { progress: 1 })]);
  await record();
  assert.deepEqual([statuses(), times()], [["recorded", "recorded", "below_threshold"], [iso(EVENING), iso(EVENING + 60 * DAY)]]);
});

test("two browsers reporting one play at once give one watch", async () => {
  const [one, two] = [browser({ cutoff: 1 }), browser({ profileId: "P2", cutoff: 1 })];
  one.upload(film("arrival", EVENING));
  two.upload(film("arrival", EVENING + 4_000));
  await Promise.all([record(), record()]);
  assert.deepEqual([statuses(), history().length], [["recorded", "duplicate"], 1]);
  assert.equal(one.upload(film("arrival", EVENING))[0], "duplicate");
});

test("a film deleted in Plekt does not come back, and a play after the deletion counts", async () => {
  await send(film("arrival", EVENING));
  await repo.deleteMovieByWatchId(history()[0].id);
  assert.equal(history().length, 0);
  browser({ service: "primevideo", profileId: "P2", cutoff: 1 }).upload(film("arrival", EVENING + 2 * HOUR));
  await record();
  assert.deepEqual([statuses(), history().length], [["recorded", "ignored deleted"], 0]);

  db.prepare("UPDATE companion_deletions SET deleted_at = ?").run(Date.now() - 2 * DAY);
  await send(film("heat", EVENING), film("arrival", Date.now() - DAY, session(116)));
  const last = items().at(-1);
  assert.equal(last.status, "needs_review", "Netflix listed it before, so the user says if it is a new play");
  approveItems([{ id: last.id }]);
  await record();
  assert.ok(history().some((row) => row.title === "Arrival"));
});

test("deleting one of two watches keeps only that one away", async () => {
  await arrival(EVENING - 90 * DAY, "plex");
  const second = await arrival(EVENING, "plex");
  await repo.deleteWatchRecordById(second.id || history()[1].id, { byUser: true });
  await send(film("arrival", EVENING + 3 * MINUTE, session(116)), film("arrival", EVENING + 5 * DAY, session(116)));
  assert.deepEqual(statuses(), ["ignored deleted", "recorded"]);
  assert.equal(history().length, 2);
});

test("a deleted show keeps every episode away", async () => {
  await send(episode(1, EVENING));
  await repo.deleteShowByWatchId(history()[0].id);
  await send(episode(1, EVENING), episode(7, EVENING + HOUR));
  assert.deepEqual([statuses(), history().length], [["recorded", "ignored deleted"], 0]);
});

test("a play older than an unwatch changes nothing; a later one is a watch and the unwatch goes", async () => {
  await arrival(EVENING, "plex");
  await unwatch({ type: "movie", title: "Arrival", ids: { tmdb: "10", imdb: "tt10" } });
  const before = history();
  await send(film("arrival", EVENING, session(116)));
  assert.deepEqual([statuses(), history()], [["ignored unwatched"], before]);

  db.prepare("UPDATE watch_history SET created_at = ?").run(Date.now() - 2 * DAY);
  db.prepare("UPDATE playstate SET updated_at = ?").run(Date.now() - 2 * DAY);
  const later = Date.now() - DAY;
  browser({ service: "primevideo", profileId: "P2", cutoff: 1 }).upload(film("arrival", later));
  await record();
  assert.deepEqual([statuses().at(-1), history().map((row) => [row.sync_action, row.watched_at])], ["recorded", [["watched", iso(later)]]]);
  assert.equal((await repo.getPlaystateForMedia({ type: "movie", title: "Arrival", ids: { tmdb: "10" } })).state, "watched");
});

test("matched Netflix watches keep their reported time while missing and future dates still need an answer", async () => {
  const release = Date.UTC(2016, 10, 10);
  for (const at of [release + 19 * HOUR, release - 3 * HOUR, Date.UTC(2017, 0, 1, 20), release - 3 * DAY]) {
    await reset();
    await send(film("arrival", at));
    assert.deepEqual(statuses(), ["recorded"], iso(at));
    assert.deepEqual(times(), [iso(at)]);
  }

  await reset();
  await send(film("arrival", Date.now() + DAY));
  assert.deepEqual(statuses(), ["needs_review date"]);
  // The user's own date is the one that is saved.
  approveItems([{ id: items()[0].id, watchedAt: EVENING }]);
  await record();
  assert.deepEqual(times(), [iso(EVENING)]);
});

test("existing Netflix date and first-sync rewatch questions are rechecked from their stored match", async () => {
  await arrival(EVENING, "trakt_import");
  const started = Date.UTC(2016, 0, 8, 20);
  const companion = browser({ mode: "importing", cutoff: EVENING + DAY });
  companion.upload([episode([3, 4], started), film("arrival", EVENING - DAY, { contentType: "unknown", progress: null }), episode(5, started + HOUR, { progress: null })]);
  const { runCompanionMatchChunk } = await import("../server/src/utils/companion/matchJob.js");
  await runCompanionMatchChunk();
  db.prepare(`UPDATE companion_observations SET status = 'needs_review', match_rules = 4,
    reasons = CASE service_item_id WHEN 'arrival' THEN '["repeat"]' WHEN 'e5' THEN '["date","progress"]' ELSE '["date"]' END`).run();
  companion.finish();
  await record({ limit: 1 });
  assert.deepEqual(statuses(), ["recorded", "ignored watched", "needs_review progress"]);
  assert.deepEqual(history("media_type = 'episode'").map(({ episode }) => episode).sort(), [3, 4]);
  assert.deepEqual(times(), [iso(started), iso(started), iso(EVENING)]);
});

test("a title partly watched again since keeps its position, and the play still joins the history (Decision 75)", async () => {
  const media = { type: "movie", title: "Arrival", ids: { tmdb: "10", imdb: "tt10" }, isValid: true };
  const at = Date.now() - 2 * DAY;
  await repo.upsertPlaybackProgress({ ...media, source: "plex", offset_ms: 30 * MINUTE, position_ms: 30 * MINUTE, duration_ms: 116 * MINUTE, runtime_ms: 116 * MINUTE });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM playback_progress").get().c, 1, "the test needs a stored position");
  await send(film("arrival", at, session(116)));
  assert.deepEqual(history().map((row) => row.source), ["companion_history"]);
  assert.equal(db.prepare("SELECT position_ms FROM playback_progress").get().position_ms, 30 * MINUTE);
  assert.notEqual((await repo.getPlaystateForMedia(media))?.state, "watched");
});

test("finished follows the threshold in Plekt, and Netflix's own end point for episodes", async () => {
  try {
    for (const threshold of [80, 90, 95]) {
      await reset();
      applyTuningConfig({ watchedThresholdPercent: threshold });
      // One upload, because background work reloads the settings and with them the threshold.
      browser({ cutoff: 1 }).upload([film("arrival", EVENING, { progress: threshold - 1 }), film("heat", EVENING, { progress: threshold }), episode(3, EVENING, { progress: 60, serviceFinished: true })]);
      await record();
      assert.deepEqual(statuses(), ["below_threshold", "recorded", "recorded"], `${threshold}%`);
    }
  } finally { resetTuningForTests(); }
});

test("one unsure episode keeps the whole item waiting, and dismissing it changes nothing", async () => {
  await repo.insertWatchRecord({ title: "The Boys - S01E02", show_title: "The Boys", media_type: "episode", season: 1, episode: 2, tmdb_id: "900", watched_at: iso(EVENING - 60 * DAY), source: "plex", sync_action: "watched" });
  await send(episode([1, 2], EVENING));
  assert.deepEqual([statuses(), history().length], [["needs_review repeat"], 1]);
  assert.deepEqual(reviewList().reasons, { repeat: 1 });
  dismissItems([items()[0].id]);
  await record();
  assert.deepEqual([statuses(), history().length], [["dismissed"], 1]);
});

test("while the metadata service is away, only plays that need a runtime wait", async (t) => {
  t.mock.method(console, "error", () => {});
  await arrival(EVENING - 60 * DAY, "plex");
  outages.runtimes = true;
  const companion = browser({ cutoff: 1 });
  companion.upload([film("heat", EVENING - DAY), film("arrival", EVENING, session(116))]);
  const result = await record();
  assert.deepEqual([result.success, statuses()], [false, ["recorded", "matched"]]);
  outages.runtimes = false;
  await record({ clock: () => Date.now() + 6 * MINUTE });
  assert.deepEqual(statuses(), ["recorded", "recorded"]);
});

test("a watch that cannot be saved is retried and then shown to the user", async (t) => {
  t.mock.method(console, "error", () => {});
  browser({ cutoff: 1 }).upload(film("arrival", EVENING));
  db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON watch_history BEGIN SELECT RAISE(ABORT, 'refused'); END");
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) await record({ clock: () => Date.now() + (attempt + 6) * 2 * MINUTE });
  } finally { db.exec("DROP TRIGGER refuse"); }
  assert.deepEqual([statuses(), history().length], [["needs_review save"], 0]);
  approveItems([{ id: items()[0].id }]);
  await record({ clock: () => Date.now() + 20 * MINUTE });
  assert.deepEqual([statuses(), history().length], [["recorded"], 1]);
});
