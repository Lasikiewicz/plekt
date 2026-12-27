import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-matching-");
process.env.TMDB_API_KEY = "test-key";
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleCompanionReview } = await import("../server/src/routes/companionReview.js");
const { enqueueBackgroundJob, getLatestBackgroundJob, cancelSyncJobsForAuthoritativeRestore } = await import("../server/src/utils/backgroundJobs.js");
const { createCompanionItemMatcher, editionName } = await import("../server/src/utils/companion/itemMatcher.js");
const { COMPANION_MATCH_JOB, queueCompanionMatching, runCompanionMatchChunk } = await import("../server/src/utils/companion/matchJob.js");
const { parseItem } = await import("../server/src/utils/companion/contract.js");
const { episodesByNumber } = await import("../server/src/utils/companion/netflixNumbers.js");
const { createNetflixIds } = await import("../server/src/utils/companion/netflixIds.js");
const { rememberMatch } = await import("../server/src/utils/companion/matches.js");
const { MATCH_STALE_MS, matchingDue } = await import("../server/src/utils/companion/matchStore.js");
const { applyCompanionFirstSync, companionStatus, storeCompanionUpload } = await import("../server/src/utils/companion/observations.js");
const { companionState } = await import("../server/src/utils/companion/history.js");
const { approveItems, chooseMatch, dismissItems, reviewList } = await import("../server/src/utils/companion/review.js");
const { companionDateProblem } = await import("../server/src/utils/companion/reviewReasons.js");
const { createCompanionToken } = await import("../server/src/utils/companion/tokens.js");
const { claimSyncOperation, releaseSyncOperation } = await import("../server/src/utils/configStore.js");
const { closeEpisode, supportsEpisode } = await import("../server/src/utils/companion/episodeNames.js");
const { createNetflixCatalogue } = await import("../server/src/utils/netflixCatalogue.js");

test.after(() => db.close());

const NOW = Date.UTC(2026, 11, 24, 12);
const WATCHED = Date.UTC(2024, 2, 12, 20, 15);
const MATCHES = { mediaType: "movie", tmdbId: "7", title: "Arrival", year: "2016", posterPath: "", releaseDate: "2016-11-10" };

// A small stand-in for TMDB.
const TV = {
  1: { id: 1, name: "The Boys", first_air_date: "2019-07-25", seasons: { 1: ["The Name of the Game", "Cherry", "Get Some"] } },
  2: { id: 2, name: "Same Name", first_air_date: "2001-01-01", seasons: { 1: ["Dawn", "Dusk"] } },
  3: { id: 3, name: "Same Name", first_air_date: "2015-01-01", seasons: { 1: ["Alpha", "Beta", "Gamma"] } },
  4: { id: 4, name: "Paw Friends", first_air_date: "2013-01-01", seasons: { 1: ["Pups Make a Splash", "Pups Fall Festival", "Pups Save Easter"] } },
  5: { id: 5, name: "Renumbered", first_air_date: "2013-01-01", seasons: { 1: ["Start"], 2: ["One Fine Day", "Two Rivers", "Three Kings", "Four Winds"], 3: ["Other"] } },
  6: { id: 6, name: "No Data", first_air_date: "2013-01-01", seasons: {} },
};
const MOVIES = [
  { id: 7, title: "Arrival", release_date: "2016-11-10" },
  { id: 8, title: "Twin", release_date: "1990-05-05" },
  { id: 9, title: "Twin", release_date: "2020-05-05" },
];
const calls = [];
const lists = (id) => Object.entries(TV[id]?.seasons || {}).map(([season, names]) => ({ season: Number(season), episodes: names.map((name, index) => ({ id: Number(id) * 1000 + Number(season) * 100 + index, name, episode_number: index + 1, air_date: "2019-07-25" })) }));
const metadata = {
  search: async ({ query, mediaType }) => {
    calls.push(query);
    const key = (value) => value.toLowerCase();
    return { results: (mediaType === "tv" ? Object.values(TV) : MOVIES).filter((entry) => key(entry.name || entry.title).includes(key(query))) };
  },
  getSeasonLists: async ({ tmdbId }) => lists(tmdbId),
  getEpisodeAliases: async ({ tmdbLists }) => tmdbLists,
  getAlternativeTitles: async () => [],
  verifiedRow: async () => null,
  catalogue: createNetflixCatalogue(),
};
const getDetails = async ({ mediaType, tmdbId }) => (mediaType === "tv" ? TV[tmdbId] : MOVIES.find((movie) => String(movie.id) === tmdbId)) || {};
const chunk = (options = {}) => runCompanionMatchChunk({ clock: () => NOW, metadataAnswers: async () => false, ...metadata, ...options });

let token;
let importId;
test.beforeEach(() => {
  for (const table of ["companion_watch_links", "companion_observations", "companion_first_syncs", "companion_matches", "companion_tokens", "companion_state", "background_jobs"]) db.prepare(`DELETE FROM ${table}`).run();
  calls.length = 0;
  token = createCompanionToken("Chrome");
  token = { id: token.browser.id };
  importId = {};
});

function upload(items, service = "netflix", now = NOW) {
  const base = { historyId: companionState().history_id, service, profileId: "P1", profileName: "Jason", client: { version: "1", browser: "chrome" }, timeZone: null };
  importId[service] ??= applyCompanionFirstSync({ ...base, importId: "", action: "start", takeover: false }, token, now).importId;
  // These tests are about matches and answers, so the import counts as over. companionImportLock.test.js is about one that is not.
  db.prepare("UPDATE companion_first_syncs SET settled_at = 1").run();
  return storeCompanionUpload({ ...base, importId: importId[service], items: items.map((item) => ({ item })) }, token, now).map((entry) => entry.result);
}
let itemCounter = 0;
const item = (extra) => ({ kind: "episode", contentType: "main", serviceItemId: `i${++itemCounter}`, title: "The Boys", episodeTitle: "", season: null, episode: null, year: null, watchedAt: WATCHED, progress: 96, serviceFinished: false, ...extra });
const film = (extra) => item({ kind: "movie", title: "Arrival", ...extra });
const rows = () => db.prepare("SELECT * FROM companion_observations ORDER BY id").all().map((row) => ({ ...row, reasons: JSON.parse(row.reasons), match: JSON.parse(row.match_json), suggestions: JSON.parse(row.suggestions_json) }));
const covered = (match) => match.episodes.map((entry) => `${entry.season}x${entry.episode}`);
const matcher = (options = {}) => createCompanionItemMatcher({ service: "netflix", ...metadata, ...options });

test("an episode matches by its title, and the service's numbers alone never decide", async () => {
  const found = await matcher().match(item({ episodeTitle: "Cherry", season: 1, episode: 2 }));
  assert.deepEqual([found.match.mediaType, found.match.tmdbId, found.match.title, covered(found.match)], ["episode", "1", "The Boys", ["1x2"]]);
  // The number says episode 1, the title says episode 2.
  assert.deepEqual(covered((await matcher().match(item({ episodeTitle: "Cherry", season: 1, episode: 1 }))).match), ["1x2"]);
  for (const episodeTitle of ["", "Something else entirely"]) {
    const missed = await matcher().match(item({ episodeTitle, season: 1, episode: 2 }));
    assert.equal(missed.match, undefined, episodeTitle);
    assert.equal(missed.suggestions.show.tmdbId, "1");
  }
});

test("a season label inside the episode title is read", async () => {
  assert.deepEqual(covered((await matcher().match(item({ episodeTitle: "Season 1: Get Some" }))).match), ["1x3"]);
});

test("one Netflix item that covers several episodes gives each episode once", async () => {
  const found = await matcher().match(item({ title: "Paw Friends", episodeTitle: "Pups Make a Splash / Pups Fall Festival", season: 1, episode: 1 }));
  assert.deepEqual(covered(found.match), ["1x1", "1x2"]);
  // One unknown part keeps the whole item in review.
  assert.equal((await matcher().match(item({ title: "Paw Friends", episodeTitle: "Pups Make a Splash / Unknown", season: 1 }))).match, undefined);
});

test("same-named shows are told apart by several episodes, never by one guess", async () => {
  const one = item({ title: "Same Name", episodeTitle: "Alpha" });
  assert.deepEqual((await matcher().match(one)).suggestions.options.map((option) => option.tmdbId).sort(), ["2", "3"]);
  const siblingsOf = () => ["Alpha", "Beta", "Gamma"].map((episodeTitle) => item({ title: "Same Name", episodeTitle }));
  assert.equal((await matcher({ siblingsOf }).match(one)).match.tmdbId, "3");
});

test("a renumbered season needs three agreeing titles (Decision 55)", async () => {
  const siblings = (names) => ({ siblingsOf: () => names.map((episodeTitle) => item({ title: "Renumbered", episodeTitle, season: 3 })) });
  const wanted = item({ title: "Renumbered", episodeTitle: "Two Rivers (Part 1)", season: 3 });
  assert.equal((await matcher(siblings(["One Fine Day", "Three Kings"])).match(wanted)).match, undefined);
  assert.deepEqual(covered((await matcher(siblings(["One Fine Day", "Three Kings", "Four Winds"])).match(wanted)).match), ["2x2"]);
});

test("a film's year separates films with the same name, and a wrong year is not matched", async () => {
  assert.equal((await matcher().match(film({}))).match.tmdbId, "7");
  assert.equal((await matcher().match(film({ title: "Twin", year: 2020 }))).match.tmdbId, "9");
  assert.equal((await matcher().match(film({ title: "Twin" }))).match, undefined);
  assert.equal((await matcher().match(film({ year: 1953 }))).match, undefined);
});

test("Decision 54 uses Netflix's own reports for Netflix items only", async () => {
  const popular = { ...metadata, catalogue: undefined, search: async () => ({ results: [{ id: 21, title: "Twin", release_date: "2020-05-05", vote_count: 5000 }, { id: 22, title: "Twin", release_date: "1990-05-05", vote_count: 3 }] }) };
  const near = { ...popular, search: async () => ({ results: [{ id: 21, title: "Twin", release_date: "2020-05-05", vote_count: 5000 }, { id: 22, title: "Twin", release_date: "2021-05-05", vote_count: 3 }, { id: 23, title: "Twin", release_date: "1990-05-05", vote_count: 900 }] }) };
  const reported = createNetflixCatalogue({ schemaVersion: 1, sources: [], entries: [{ mediaType: "movie", titles: ["Twin (2020)"], sourcePeriods: [] }] });
  assert.equal((await matcher({ ...popular, catalogue: reported }).match(film({ title: "Twin" }))).match.tmdbId, "21");
  assert.equal((await matcher({ ...near, service: "primevideo" }).match(film({ title: "Twin" }))).match, undefined);
  // Without a year a clear winner by votes is enough, for either service.
  assert.equal((await matcher({ ...popular, service: "primevideo" }).match(film({ title: "Twin" }))).match.tmdbId, "21");
});

test("dates: before release, placeholders and the future wait; real release-day plays do not", () => {
  const release = (releaseDate) => ({ mediaType: "movie", releaseDate });
  const at = (iso) => Date.parse(iso);
  const problem = (iso, date) => companionDateProblem(at(iso), release(date), NOW);
  assert.equal(problem("2016-11-10T20:00:00Z", "2016-11-10"), "");
  assert.equal(problem("2016-11-09T22:00:00Z", "2016-11-10"), "", "the evening before a US release date");
  assert.equal(problem("2016-11-08T22:00:00Z", "2016-11-10"), "earlier_than_release");
  assert.equal(problem("2016-11-10T00:00:00Z", "2016-11-10"), "release_day");
  assert.equal(problem("2016-01-01T15:00:00Z", "2015-06-01"), "");
  assert.equal(problem("2020-01-01T15:00:00Z", ""), "");
  assert.equal(problem("2020-01-01T00:00:00Z", ""), "placeholder");
  assert.equal(companionDateProblem(NOW + 5 * 60_000, null, NOW), "");
  assert.equal(companionDateProblem(NOW + 11 * 60_000, null, NOW), "future");
});

test("the job matches finished items, and items with no progress are matched before they wait", async () => {
  upload([item({ episodeTitle: "Cherry" }), item({ episodeTitle: "Get Some", progress: null }), film({ contentType: "unknown" }), film({ watchedAt: NOW + 11 * 60_000 }), item({ title: "Nothing like it", episodeTitle: "X" }), item({ episodeTitle: "Cherry", progress: 40 })]);
  const result = await chunk();
  assert.deepEqual([result.matched, result.review, result.more], [1, 4, false]);
  const stored = rows();
  assert.deepEqual(stored.map((row) => [row.status, row.reasons]), [
    ["matched", []], ["needs_review", ["progress"]], ["needs_review", ["type"]], ["needs_review", ["date"]], ["needs_review", ["match"]], ["below_threshold", []],
  ]);
  assert.deepEqual(covered(stored[1].match), ["1x3"]);
  assert.equal(stored[5].match, null);
  assert.deepEqual(companionStatus().review, { total: 3, reasons: { type: 1, date: 1, match: 1 } });
});

test("later uploads update matched and waiting items without undoing them", async () => {
  const waiting = item({ episodeTitle: "Cherry", progress: null });
  const typed = film({ contentType: "unknown" });
  const unmatched = item({ title: "Nothing", episodeTitle: "X", progress: null });
  upload([waiting, typed, unmatched]);
  await chunk();
  assert.deepEqual(upload([{ ...waiting, progress: 97 }, { ...typed, contentType: "main" }, { ...unmatched, progress: 97 }]), ["accepted", "duplicate", "accepted"]);
  assert.deepEqual(rows().map((row) => [row.status, row.reasons]), [["matched", []], ["matched", []], ["needs_review", ["match"]]]);
  assert.deepEqual(upload([{ ...waiting, progress: 20 }, { ...unmatched, progress: 99 }]), ["duplicate", "duplicate"]);
  assert.deepEqual(rows().map((row) => row.status), ["matched", "matched", "needs_review"]);
  // An item that turns out to be half watched leaves the list and may finish later.
  const half = film({ progress: null });
  upload([half]);
  await chunk();
  assert.deepEqual(upload([{ ...half, progress: 40 }]), ["below_threshold"]);
  assert.deepEqual(upload([{ ...half, progress: 95 }]), ["accepted"]);
  await chunk();
  assert.equal(rows().at(-1).status, "matched");
});

test("progress that arrives while an item is being matched is not lost", async () => {
  const moving = film({ progress: null });
  upload([moving]);
  await chunk({ search: async (query) => { upload([{ ...moving, progress: 96 }]); return metadata.search(query); } });
  assert.deepEqual([rows()[0].status, rows()[0].reasons, rows()[0].progress], ["matched", [], 96]);
});

test("later episodes settle the show for the ones already waiting", async () => {
  upload([item({ title: "Same Name", episodeTitle: "Alpha" })]);
  await chunk();
  assert.equal(rows()[0].status, "needs_review");
  upload([item({ title: "Same Name", episodeTitle: "Beta" }), item({ title: "Same Name", episodeTitle: "Gamma" })]);
  await chunk();
  assert.deepEqual(rows().map((row) => [row.status, row.match.tmdbId]), [["matched", "3"], ["matched", "3"], ["matched", "3"]]);
});

test("a chunk stops at its limit and at its time budget, and the next one carries on", async () => {
  upload(Array.from({ length: 10 }, () => film({})));
  assert.deepEqual(await chunk({ limit: 4 }), { success: true, matched: 4, review: 0, postponed: 0, more: true });
  let time = NOW;
  const slow = await chunk({ clock: () => (time += 4000), budgetMs: 10_000 });
  assert.equal(slow.more, true);
  assert.ok(slow.matched > 0 && slow.matched < 6);
  assert.equal(rows().filter((row) => row.status === "matching").length, 0, "untouched items go back at once");
  assert.equal((await chunk()).more, false);
  assert.ok(rows().every((row) => row.status === "matched"));
});

test("an item left by a crash is picked up again once it is stale", async () => {
  upload([film({})]);
  db.prepare("UPDATE companion_observations SET status = 'matching', updated_at = ?").run(NOW);
  assert.equal(queueCompanionMatching(NOW + 1000), false, "another worker may still have it");
  assert.equal(queueCompanionMatching(NOW + MATCH_STALE_MS), true);
  assert.equal(queueCompanionMatching(NOW + MATCH_STALE_MS), false, "one job at a time");
  await chunk({ clock: () => NOW + MATCH_STALE_MS });
  assert.equal(rows()[0].status, "matched");
});

test("a restore cancels the job, stops a running chunk, and matching starts again afterwards", async () => {
  upload([film({}), film({}), film({})]);
  assert.equal(queueCompanionMatching(NOW), true);
  cancelSyncJobsForAuthoritativeRestore(NOW);
  assert.equal(getLatestBackgroundJob(COMPANION_MATCH_JOB).status, "cancelled");

  let checks = 0;
  const cancelled = await chunk({ isCancelled: async () => ++checks > 2 });
  assert.equal(cancelled.matched, 1);
  assert.equal(cancelled.more, false);
  assert.deepEqual(rows().map((row) => row.status).sort(), ["matched", "received", "received"]);

  const claim = await claimSyncOperation({ kind: "restore", ownerId: "run-12345678", activeField: "restoreSyncActive", preempt: true, startedAt: Date.now(), values: { restoreSyncRunId: "run-12345678", restoreSyncKind: "restore" } });
  assert.equal(claim.ok, true);
  assert.equal(queueCompanionMatching(NOW), false);
  assert.throws(() => enqueueBackgroundJob(COMPANION_MATCH_JOB), { code: "RESTORE_ACTIVE" });
  assert.equal((await chunk()).matched, 0);
  assert.throws(() => approveItems([{ id: rows()[0].id }]), { code: "RESTORE_ACTIVE" });
  assert.throws(() => dismissItems([rows()[0].id]), { code: "RESTORE_ACTIVE" });
  await releaseSyncOperation({ kind: "restore", ownerId: "run-12345678", values: { restoreSyncActive: false, restoreSyncRunId: "", restoreSyncKind: "" } });

  assert.equal(queueCompanionMatching(NOW), true);
  await chunk();
  assert.ok(rows().every((row) => row.status === "matched"));
});

test("a metadata outage sends nothing to review; a title without episode data is asked about after several tries", async (t) => {
  upload([film({}), film({})]);
  const down = () => { throw Object.assign(new Error("TMDB request failed with 503"), { status: 503 }); };
  const failed = await chunk({ search: down });
  assert.deepEqual([failed.success, failed.more, failed.review], [false, false, 0]);
  assert.ok(rows().every((row) => row.status === "received" && row.match_attempts === 0));
  assert.equal(queueCompanionMatching(NOW + 1000), false, "it rests before trying again");
  assert.equal(queueCompanionMatching(NOW + 6 * 60_000), true);
  await chunk();

  t.mock.method(console, "error", () => {});
  upload([item({ title: "No Data", episodeTitle: "One" })]);
  let time = NOW;
  let tries = 0;
  while (rows().at(-1).status === "received" && tries < 10) {
    tries += 1;
    await chunk({ clock: () => time });
    time += 24 * 60 * 60_000;
  }
  assert.equal(tries, 6);
  assert.deepEqual([rows().at(-1).status, rows().at(-1).reasons], ["needs_review", ["match"]]);
});

test("a remembered match is used without a lookup, for that service only", async () => {
  rememberMatch({ service: "netflix", serviceItemId: "same", serviceTitle: "Odd name", match: MATCHES, now: NOW });
  upload([film({ serviceItemId: "same", title: "Odd name" })]);
  await chunk();
  assert.equal(rows()[0].match.tmdbId, "7");
  assert.equal(calls.length, 0);
  upload([film({ serviceItemId: "same", title: "Odd name" })], "primevideo");
  await chunk();
  assert.equal(rows()[1].status, "needs_review");
});

test("approve saves the decision and date, and never guesses a match", async () => {
  const future = NOW + 11 * 60_000;
  upload([film({ progress: null }), film({ watchedAt: future }), item({ title: "Nothing", episodeTitle: "X" }), film({ progress: null })]);
  await chunk();
  const [first, dated, unmatched, other] = rows().map((row) => row.id);
  const chosen = Date.UTC(2024, 5, 1, 20);
  assert.deepEqual(approveItems([{ id: first }, { id: dated, watchedAt: chosen }, { id: unmatched }, { id: 99999 }], NOW), { approved: 2, skipped: [{ id: unmatched, reason: "match" }, { id: 99999, reason: "changed" }] });
  const stored = rows();
  assert.deepEqual(stored.map((row) => [row.status, row.approved_watched_at]), [["matched", null], ["matched", chosen], ["needs_review", null], ["needs_review", null]]);
  assert.equal(stored[1].watched_at, future, "the time the service reported is kept");
  assert.throws(() => approveItems([{ id: other, watchedAt: NOW + 1000 }], NOW), /future/);
  assert.throws(() => approveItems([], NOW), /between 1/);
  // A later report that it was half watched does not undo the user's decision.
  const { service_item_id: serviceItemId, watched_at: watchedAt } = stored[0];
  assert.deepEqual(upload([film({ serviceItemId, watchedAt, progress: 20 })]), ["duplicate"]);
  assert.equal(rows()[0].status, "matched");
  assert.deepEqual(reviewList(NOW).items.map((entry) => entry.id), [other, unmatched]);
});

test("a chosen film is remembered and answers the same title at other times", async () => {
  upload([film({ serviceItemId: "odd", title: "Odd name" }), film({ serviceItemId: "odd", title: "Odd name", watchedAt: WATCHED + 90 * 86_400_000, progress: null })]);
  await chunk();
  const outcome = await chooseMatch({ ids: [rows()[0].id], mediaType: "movie", tmdbId: "7" }, { getDetails, now: NOW, ...metadata });
  assert.deepEqual(outcome, { matched: 1, unresolved: 0, changed: 0 });
  assert.deepEqual(rows().map((row) => [row.status, row.reasons, row.match.tmdbId]), [["matched", [], "7"], ["needs_review", ["progress"], "7"]]);
  upload([film({ serviceItemId: "odd", title: "Odd name", watchedAt: WATCHED + 1000 })]);
  await chunk();
  assert.equal(rows()[2].status, "matched");
});

test("a film can be matched and confirmed as watched in one answer, on another date", async () => {
  upload([film({ serviceItemId: "odd", title: "Odd name", progress: null }), film({ serviceItemId: "two", title: "Odd too" })]);
  await chunk();
  const [first, second] = rows().map((row) => row.id);
  const pick = (extra) => chooseMatch({ ids: [first], mediaType: "movie", tmdbId: "7", watched: true, ...extra }, { now: NOW, getDetails });
  await assert.rejects(pick({ watchedAt: NOW + 1000 }), /future/);
  await assert.rejects(pick({ ids: [first, second] }), /one film or episode/);
  const chosen = Date.UTC(2024, 5, 1, 12);
  assert.equal((await pick({ watchedAt: chosen })).matched, 1);
  const [row] = rows();
  assert.deepEqual([row.status, row.approved_watched_at, row.reasons.length > 2], ["matched", chosen, false]);
  assert.equal(rows()[1].status, "needs_review");
});

test("choosing a show matches its episodes by title and keeps the rest waiting", async () => {
  upload([item({ title: "Same Name", episodeTitle: "Dawn" }), item({ title: "Same Name", episodeTitle: "Unknown one" })]);
  await chunk();
  const ids = rows().map((row) => row.id);
  assert.deepEqual(await chooseMatch({ ids, mediaType: "tv", tmdbId: "2" }, { getDetails, now: NOW, ...metadata }), { matched: 1, unresolved: 1, changed: 0 });
  assert.deepEqual(rows().map((row) => row.status), ["matched", "needs_review"]);
  assert.equal(rows()[1].suggestions.show.tmdbId, "2");
  // Named episodes settle the other one, each once.
  const episodes = [{ season: 1, episode: 2 }, { season: 1, episode: 2 }, { season: 1, episode: 1 }];
  await chooseMatch({ ids: [ids[1]], mediaType: "tv", tmdbId: "2", episodes }, { getDetails, now: NOW, ...metadata });
  assert.deepEqual(covered(rows()[1].match), ["1x2", "1x1"]);
  // The next episode under that name goes to the show the user picked.
  upload([item({ title: "Same Name", episodeTitle: "Dusk" })]);
  await chunk();
  assert.equal(rows()[2].match.tmdbId, "2");
  await assert.rejects(chooseMatch({ ids: [ids[1]], mediaType: "tv", tmdbId: "2; DROP" }, { getDetails }), /search results/);
});

test("the review page's routes need a sign-in, and nothing they do records, sends or unwatches", async () => {
  const call = async (path, { method = "POST", body = {}, headers = { "x-api-key": AUTH.apiKey }, query = {} } = {}) => {
    const out = { status: 200 };
    const res = { status(value) { out.status = value; return res; }, set() { return res; }, setHeader() {}, clearCookie() { return res; }, cookie() { return res; }, send(text) { out.body = text ? JSON.parse(text) : null; return res; } };
    await handleCompanionReview({ method, body, headers, query, get: (name) => headers[name.toLowerCase()], ip: "10.1.1.1", socket: {} }, res, path);
    return out;
  };
  assert.equal((await call("companion-review", { method: "GET", headers: {} })).status, 401);
  assert.equal((await call("companion-review/dismiss", { headers: {} })).status, 401);
  const tables = ["watch_history", "playstate", "playback_progress", "manual_watch_reviews", "sync_history", "tracker_write_intents", "personal_watchlist", "companion_watch_links", "background_jobs", "live_change_events"];
  const snapshot = () => tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c]);
  const before = snapshot();
  upload([film({ progress: null }), film({ progress: null, title: "Twin" }), film({ progress: null })]);
  await chunk();
  const listed = await call("companion-review", { method: "GET" });
  assert.equal(listed.body.total, 1, "only the one without a match counts");
  assert.deepEqual((await call("companion-review", { method: "GET", query: { summary: "1" } })).body, { ok: true, total: 1, unfinished: true, importing: false, reasons: { match: 1, progress: 1 } });
  const [first, second] = listed.body.items.map((entry) => entry.id);
  assert.deepEqual((await call("companion-review/approve", { body: { items: [{ id: first }] } })).body, { ok: true, approved: 1, skipped: [] });
  assert.deepEqual((await call("companion-review/dismiss", { body: { ids: [second] } })).body, { ok: true, dismissed: 1 });
  assert.equal((await call("companion-review/dismiss", { body: { ids: ["1"] } })).status, 400);
  assert.equal((await call("companion-review/approve", { method: "GET" })).status, 405);
  assert.equal(rows().filter((row) => row.status === "dismissed").length, 1);
  assert.deepEqual(snapshot(), before);
});

test("a show without a TVDB entry can be chosen, and a provider failure says what went wrong", async (t) => {
  const { getTmdbTitle } = await import("../server/src/utils/tmdbGateway.js");
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const asked = [];
  let status = 200;
  globalThis.fetch = async (input) => {
    asked.push(new URL(String(input?.url || input)).pathname);
    return new Response(JSON.stringify(status === 200 ? { id: 4321, name: "Only on TMDB", first_air_date: "2020-01-01" } : { status_message: "Not found" }), { status, headers: { "content-type": "application/json" } });
  };
  assert.equal((await getTmdbTitle({ mediaType: "tv", tmdbId: "4321", lane: "interactive" })).name, "Only on TMDB");
  assert.deepEqual(asked, ["/3/tv/4321"], "TVDB is never asked");

  status = 404;
  upload([film({ title: "No such film anywhere" })]);
  await chunk();
  const out = {};
  const res = { status(value) { out.status = value; return res; }, set() { return res; }, send(text) { out.body = JSON.parse(text); return res; } };
  const headers = { "x-api-key": AUTH.apiKey };
  await handleCompanionReview({ method: "POST", body: { ids: [rows()[0].id], mediaType: "movie", tmdbId: "999" }, headers, query: {}, get: (name) => headers[name.toLowerCase()], ip: "10.1.1.1", socket: {} }, res, "companion-review/match");
  assert.equal(out.status, 424);
  assert.match(out.body.error, /could not be looked up/);
  assert.equal(rows()[0].status, "needs_review");
});

test("a film of exactly the service's year wins over a neighbour, unless that one is better known", async () => {
  const twins = (votes) => ({ search: async () => ({ results: [{ id: 21, title: "Memory", release_date: "2022-04-28", vote_count: 900 }, { id: 22, title: "Memory", release_date: "2023-09-08", vote_count: votes }] }) });
  const wanted = film({ title: "Memory", year: 2022 });
  assert.equal((await matcher(twins(300)).match(wanted)).match.tmdbId, "21");
  assert.equal((await matcher(twins(5000)).match(wanted)).match, undefined);
});

test("Netflix's own title number names the film or show, unless the dates say otherwise", async () => {
  const netflixIds = createNetflixIds({ movie: { 700: 8, 701: 404 }, tv: { 800: 1, 801: 3 } });
  const find = async (entry, options = {}) => (await matcher({ netflixIds, getTitle: async ({ mediaType, tmdbId }) => {
    if (tmdbId === "404") throw Object.assign(new Error("gone"), { status: 404 });
    return getDetails({ mediaType, tmdbId });
  }, ...options }).match(entry)).match;
  const twin = (extra) => film({ title: "Twin", serviceItemId: "700", ...extra });
  assert.equal((await find(twin())).tmdbId, "8");
  assert.equal((await find(film({ title: "Unnamed Netflix film 700", serviceItemId: "700" }))).title, "Twin");
  assert.equal((await find(twin({ year: 2020 }))).tmdbId, "9", "the service's year is far from the numbered film");
  assert.equal(await find(twin({ watchedAt: Date.UTC(1989, 1, 1) })), undefined, "it was not out yet");
  assert.equal(await find(twin(), { service: "primevideo" }), undefined);
  assert.equal((await find(film({ serviceItemId: "701" }))).tmdbId, "7", "TMDB dropped the numbered film, so the name decides");
  await assert.rejects(find(twin(), { getTitle: async () => { throw Object.assign(new Error("down"), { status: 503 }); } }), /down/);

  assert.deepEqual(covered(await find(item({ title: "Unnamed Netflix show 800", episodeTitle: "Cherry" }))), ["1x2"]);
  assert.equal((await find(item({ title: "Same Name", episodeTitle: "Alpha" }))).tmdbId, "3", "only one of the two was on Netflix");
  assert.equal(await find(item({ title: "Same Name", episodeTitle: "Alpha" }), { service: "primevideo" }), undefined);
});

test("an episode name that differs a little is still that episode, when no other comes close", () => {
  const list = ["The One Where Rain Falls", "The One Where Snow Falls Down", "Pilot", "Chapter 2: Home", "Alpha (1)", "Alpha (2)"].map((name) => ({ name }));
  const close = (name) => closeEpisode(name, "Some Show", list)?.name;
  assert.equal(close("3. Pilot"), "Pilot");
  assert.equal(close("Some Show Presents: The Pilot"), "Pilot");
  assert.equal(close("One Where the Rain Falls"), "The One Where Rain Falls");
  assert.equal(close("Alpha (3)"), undefined, "other numbers are another episode");
  assert.equal(close("Episode 3"), undefined);
  assert.equal(close("The One Where Hail Falls"), undefined);
  assert.equal(closeEpisode("Pilot", "Some Show", [{ name: "Pilot" }, { name: "The Pilot" }]), null, "two answers are none");
  assert.equal(supportsEpisode("Home", "Some Show", { name: "Home Again" }), true);
  assert.equal(supportsEpisode("Away", "Some Show", { name: "Home Again" }), false);
});

test("of two films with the service's name and year, only a clear winner by votes is taken", async () => {
  const twins = (votes) => ({ search: async () => ({ results: [{ id: 21, title: "Memory", release_date: "2022-04-28", vote_count: 900 }, { id: 22, title: "Memory", release_date: "2022-09-08", vote_count: votes }] }) });
  const wanted = film({ title: "Memory", year: 2022 });
  assert.equal((await matcher(twins(3)).match(wanted)).match.tmdbId, "21");
  assert.equal((await matcher(twins(200)).match(wanted)).match, undefined);
});

test("a same-named show with only numbered episodes is no evidence, unless the service uses the same names", async () => {
  const shows = [{ id: 31, name: "Echo", first_air_date: "2019-01-01" }, { id: 32, name: "Echo", first_air_date: "1997-01-01" }];
  const names = { 31: ["Dawn", "Noon", "Dusk"], 32: ["Episode 1", "Episode 2", "Episode 3"] };
  const twin = (titles) => matcher({
    search: async () => ({ results: shows }),
    getSeasonLists: async ({ tmdbId }) => [{ season: 1, episodes: names[tmdbId].map((name, index) => ({ name, episode_number: index + 1, air_date: "" })) }],
    siblingsOf: () => titles.map((episodeTitle, index) => item({ title: "Echo", episodeTitle, season: 1, episode: index + 1 })),
  });
  const wanted = (episodeTitle) => item({ title: "Echo", episodeTitle, season: 1, episode: 1 });
  assert.equal((await twin(["Dawn", "Noon", "Dusk"]).match(wanted("Dawn"))).match.tmdbId, "31");
  names[32] = ["Chapter 1", "Chapter 2", "Chapter 3"];
  assert.equal((await twin(["Chapter 1", "Chapter 2", "Chapter 3"]).match(wanted("Chapter 1"))).match.tmdbId, "32");
});

test("Prime Video's edition names give the show and the season, and only when the full name finds nothing", async () => {
  assert.deepEqual(["Some Show - Season 2, Part 1", "Some Show? - The Complete First Season", "Some Show, Volume 4", "Some Show: The Complete Series", "The First Season", "Volume 4"].map(editionName),
    [{ name: "Some Show", season: 2 }, { name: "Some Show?", season: 1 }, { name: "Some Show", season: null }, { name: "Some Show", season: null }, null, null]);
  const wanted = item({ title: "The Boys, Volume 1", episodeTitle: "Cherry" });
  assert.deepEqual(covered((await matcher({ service: "primevideo" }).match(wanted)).match), ["1x2"]);
  assert.equal((await matcher().match(wanted)).match, undefined, "not for Netflix");
});

test("a bare episode number is an ordinary episode when a special has the same number", async () => {
  const getSeasonLists = async () => [0, 1].map((season) => ({ season, episodes: [{ name: "Episode 1", episode_number: 1, air_date: "" }] }));
  assert.deepEqual(covered((await matcher({ getSeasonLists }).match(item({ episodeTitle: "Episode 1" }))).match), ["1x1"]);
});

test("Netflix's numbering says the season of Episode 5, and only a likely one waits for the user", async () => {
  const getSeasonLists = async () => [1, 2, 3].map((season) => ({ season, episodes: [1, 2, 3].map((number) => ({ name: `Episode ${number}`, episode_number: number, air_date: "2019-07-25" })) }));
  const numbered = (ids, title = "The Boys") => ids.map(([id, number], index) => item({ title, serviceItemId: String(id), episodeTitle: `Episode ${number}`, watchedAt: WATCHED + index * 86_400_000 }));
  upload(numbered([[501, 1], [502, 2], [503, 3], [505, 1], [506, 2], [509, 1]]));
  await chunk({ getSeasonLists });
  assert.deepEqual(rows().map((row) => covered(row.match).join()), ["1x1", "1x2", "1x3", "2x1", "2x2", "3x1"]);
  assert.ok(rows().every((row) => row.status === "matched" && row.match.title === "The Boys"));
});

test("a likely season is a suggestion that one click confirms", async () => {
  const getSeasonLists = async () => [1, 2, 3, 4].map((season) => ({ season, episodes: [1, 2, 3].map((number) => ({ name: season === 1 ? `Real name ${number}` : `Episode ${number}`, episode_number: number, air_date: "2019-07-25" })) }));
  upload([item({ serviceItemId: "501", episodeTitle: "Real name 1" }), item({ serviceItemId: "601", episodeTitle: "Episode 1", watchedAt: WATCHED + 86_400_000 })]);
  await chunk({ getSeasonLists });
  const waiting = rows()[1];
  assert.deepEqual([waiting.status, waiting.match, waiting.suggestions.guess.season], ["needs_review", null, 2]);
  assert.deepEqual(await chooseMatch({ ids: [waiting.id], suggested: true }, { now: NOW }), { matched: 1, unresolved: 0, changed: 0 });
  assert.deepEqual(covered(rows()[1].match), ["2x1"]);
  // An item without a suggestion keeps waiting.
  upload([item({ title: "Nothing like it", serviceItemId: "900", episodeTitle: "Episode 1" })]);
  await chunk({ getSeasonLists });
  assert.deepEqual(await chooseMatch({ ids: [rows().at(-1).id], suggested: true }, { now: NOW }), { matched: 0, unresolved: 1, changed: 0 });
});

test("choosing a season gives every numbered episode its place, and one with another number keeps waiting", async () => {
  const getSeasonLists = async () => [1, 2, 3].map((season) => ({ season, episodes: [1, 2].map((number) => ({ name: `Episode ${number}`, episode_number: number, air_date: "2019-07-25" })) }));
  upload([["701", 1], ["702", 2], ["709", 7]].map(([serviceItemId, number]) => item({ serviceItemId, episodeTitle: `Episode ${number}`, season: undefined, episode: undefined })));
  await chunk({ getSeasonLists });
  assert.deepEqual(reviewList(NOW).items.map((entry) => entry.block), ["700", "700", "702"]);
  const pick = (season) => chooseMatch({ ids: rows().map((row) => row.id), mediaType: "tv", tmdbId: "1", season }, { now: NOW, getDetails, ...metadata, getSeasonLists });
  await assert.rejects(pick(9), /Choose a season from the list/);
  assert.deepEqual(await pick(2), { matched: 2, unresolved: 1, changed: 0 });
  assert.deepEqual(rows().map((row) => row.match && covered(row.match).join()), ["2x1", "2x2", null]);
});

test("episodes by number: only one possible answer is certain", () => {
  const episodes = [[1, 6], [2, 8], [3, 6], [4, 6]].flatMap(([season, count]) => Array.from({ length: count }, (_, index) => ({ season_number: season, episode_number: index + 1, air_date: `20${10 + season}-01-01` })));
  episodes.push({ season_number: 0, episode_number: 1, air_date: "2011-12-25" });
  const at = (day, year = 2024) => Date.UTC(year, 0, day);
  const guess = (list, year) => {
    const found = episodesByNumber(list.map(([id, number, season], index) => ({ id, watchedAt: at(index + 1, year), ...(season !== undefined ? { season, episode: number } : { number }) })), episodes);
    return list.filter(([, , season]) => season === undefined).map(([id]) => { const answer = found.get(id); return answer ? `${answer.episode.season_number}x${answer.episode.episode_number}${answer.certain ? "" : "?"}` : "-"; }).join(" ");
  };
  assert.equal(guess([[101, 1], [108, 1]]), "1x1 2x1", "from the first episode each time, with one id between the seasons");
  assert.equal(guess([[108, 7]]), "2x7", "only one season has an episode 7");
  assert.equal(guess([[104, 4]]), "-", "it could be any season");
  assert.equal(guess([[104, 4]], 2011), "1x4", "only the first season had been shown");
  assert.equal(guess([[101, 1, 1], [108, 1], [109, 2], [110, 3]]), "2x1 2x2 2x3", "the next id block is the next season");
  assert.equal(guess([[101, 1, 1], [108, 1]]), "2x1?", "a short block after an anchored season waits for review");
  assert.equal(guess([[101, 1, 1], [102, 2]]), "1x2", "the same block is the same season");
  assert.equal(guess([[101, 1, 1], [500, 1]]), "2x1?", "very likely the next one");
  assert.equal(guess([[101, 1, 1], [500, 3]]), "-");
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [103, 3, 1], [104, undefined]]), "1x4?", "beside known ones on one side");
  assert.equal(guess([[106, 6], [120, 1, 0], [140, 1]]), "1x6 2x1?", "a special shown between seasons 1 and 2 lies between their ids");
  // A name TMDB does not have, between known episodes of one unbroken block.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [103, undefined], [104, 4, 1]]), "1x3");
  assert.equal(guess([[101, 1, 1], [103, undefined], [104, 4, 1]]), "-", "two neighbours prove too little");
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [103, undefined], [105, 4, 1]]), "-", "the numbering is broken");
});

test("episodes by number: split or inverted anchored seasons, mid-season fragments, and wider odd-name gaps wait for review", () => {
  const episodes = [[1, 8], [2, 8], [3, 8]].flatMap(([season, count]) => Array.from({ length: count }, (_, index) => ({ season_number: season, episode_number: index + 1, air_date: `20${10 + season}-01-01` })));
  const at = (day) => Date.UTC(2024, 0, day);
  const guess = (list) => {
    const found = episodesByNumber(list.map(([id, number, season], index) => ({ id, watchedAt: at(index + 1), ...(season !== undefined ? { season, episode: number } : { number }) })), episodes);
    return list.filter(([, , season]) => season === undefined).map(([id]) => { const answer = found.get(id); return answer ? `${answer.episode.season_number}x${answer.episode.episode_number}${answer.certain ? "" : "?"}` : "-"; }).join(" ");
  };

  // Monotonic anchored seasons still auto-match a full 3-episode block starting at episode 1.
  assert.equal(guess([[101, 1, 1], [201, 1], [202, 2], [203, 3], [301, 1, 3]]), "2x1 2x2 2x3");
  // Split known season (PAW Patrol): unique placement is downgraded to a suggestion for review.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [156, 6, 1], [157, 7, 1], [201, 1], [202, 2], [203, 3], [301, 1, 3]]), "2x1? 2x2? 2x3?");
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [124, 4], [125, 5], [156, 6, 1], [157, 7, 1]]), "1x4? 1x5?");
  // Inverted known seasons (PAW Patrol): never auto-matched.
  assert.equal(guess([[101, 1, 2], [102, 2, 2], [201, 1, 1], [202, 2, 1], [301, 1], [302, 2], [303, 3]]), "- - -");

  // Mid-season fragment on a different base (Good Girls): downgraded even when known seasons are monotonic.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [103, 3, 1], [154, 4], [155, 5], [156, 6], [201, 1, 2], [204, 4, 2], [205, 5, 2], [206, 6, 2]]), "1x4? 1x5? 1x6?");
  // Short block (< 3 episodes) starting at episode 1 on an anchored show waits for review.
  assert.equal(guess([[101, 1, 1], [201, 1], [202, 2], [301, 1, 3]]), "2x1? 2x2?");
  // Same base as an anchored season still auto-matches directly.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [105, 5], [201, 1, 2]]), "1x5");

  // Wider-gap odd-name interpolation (Everwood): requires immediate neighbours on both sides for certainty.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [104, undefined], [106, 6, 1]]), "1x4?");
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [103, undefined], [106, 6, 1]]), "1x3?");
  // Plain episode numbers inside a wider gap still match cleanly.
  assert.equal(guess([[101, 1, 1], [102, 2, 1], [104, 4], [106, 6, 1]]), "1x4");
});

test("wider-gap odd-name suggestions wait for review unless the episode name supports TMDB's title", async () => {
  const getSeasonLists = async () => [{
    season: 1,
    episodes: ["Pilot", "Second", "Third", "Home Again", "Fifth", "Sixth"].map((name, index) => ({ name, episode_number: index + 1, air_date: "2019-07-25" })),
  }];
  upload([
    item({ serviceItemId: "101", episodeTitle: "Pilot" }),
    item({ serviceItemId: "102", episodeTitle: "Second" }),
    item({ serviceItemId: "104", episodeTitle: "Completely Different Name" }),
    item({ serviceItemId: "106", episodeTitle: "Sixth" }),
  ]);
  await chunk({ getSeasonLists });
  const odd = rows().find((row) => row.service_item_id === "104");
  assert.deepEqual([odd.status, odd.match, odd.suggestions.guess.season, odd.suggestions.guess.episode], ["needs_review", null, 1, 4]);

  // A wider-gap episode whose name supports TMDB's title still auto-matches via supportsEpisode().
  db.prepare("DELETE FROM companion_observations").run();
  upload([
    item({ serviceItemId: "101", episodeTitle: "Pilot" }),
    item({ serviceItemId: "102", episodeTitle: "Second" }),
    item({ serviceItemId: "104", episodeTitle: "Home" }),
    item({ serviceItemId: "106", episodeTitle: "Sixth" }),
  ]);
  await chunk({ getSeasonLists });
  const confirmed = rows().find((row) => row.service_item_id === "104");
  assert.deepEqual([confirmed.status, covered(confirmed.match)], ["matched", ["1x4"]]);
});

test("a same-named show released after the watch, or hardly known, is not in question", async () => {
  const shows = (votes, year = "2008") => async () => ({ results: [{ id: 41, name: "Echo", first_air_date: "2015-01-01", vote_count: 800 }, { id: 42, name: "Echo", first_air_date: `${year}-06-01`, vote_count: votes }] });
  const getSeasonLists = async ({ tmdbId }) => [{ season: 1, episodes: [{ name: `Only in ${tmdbId}`, episode_number: 1, air_date: "" }] }];
  const find = (search) => matcher({ search, getSeasonLists }).match(item({ title: "Echo", episodeTitle: "Another name", season: undefined, episode: undefined }));
  assert.equal((await find(shows(3))).suggestions.show.tmdbId, "41", "a clear winner by votes");
  assert.equal((await find(shows(500))).suggestions.show, undefined, "both are well known");
  // WATCHED is 12 March 2024, so June of that year was still to come.
  assert.equal((await find(shows(500, "2024"))).suggestions.show.tmdbId, "41");
});

test("items that wait without a match are looked at once more when the rules improve", async () => {
  upload([film({ title: "Twin" }), film({ progress: null })]);
  await chunk();
  assert.equal(matchingDue(NOW), false);
  const before = rows()[1].revision;
  db.prepare("UPDATE companion_observations SET match_rules = 1").run();
  assert.equal(matchingDue(NOW), true);
  const found = { search: async () => ({ results: [{ id: 9, title: "Twin", release_date: "2020-05-05" }] }) };
  await chunk(found);
  assert.deepEqual(rows().map((row) => row.status), ["matched", "needs_review"]);
  assert.equal(rows()[1].revision, before, "an item that has a match is left alone");
});

test("an item without a date is matched, waits for one, and is never saved with a made-up date", async () => {
  const [parsed, absent] = [null, undefined].map((watchedAt) => parseItem({ kind: "movie", contentType: "main", serviceItemId: "x", title: "Arrival", watchedAt, progress: 96 }, "netflix"));
  assert.equal(absent.reason, "missing_watched_at");
  upload([parsed.item]);
  await chunk();
  assert.deepEqual([rows()[0].status, rows()[0].reasons, rows()[0].match.tmdbId], ["needs_review", ["date"], "7"]);
  const [listed] = reviewList(NOW).items;
  assert.deepEqual([listed.watchedAt, listed.dateProblem], [null, "missing"]);
  assert.deepEqual(approveItems([{ id: listed.id }], NOW), { approved: 0, skipped: [{ id: listed.id, reason: "date" }] });
  assert.equal(approveItems([{ id: listed.id, watchedAt: WATCHED }], NOW).approved, 1);
  assert.deepEqual([rows()[0].status, rows()[0].approved_watched_at], ["matched", WATCHED]);
});
