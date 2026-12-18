import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-unknown-watch-date-");
const { db } = await import("../server/src/db.js");
const { plektWatchedItems } = await import("../server/src/utils/syncWizardTrackerDiff.js");
const { isImportDayDate, normalizeUnknownWatchDate, unknownWatchDatePolicy } = await import("../server/src/utils/unknownWatchDate.js");
const { saveOnboardingState, getOnboardingState } = await import("../server/src/utils/onboardingStore.js");
test.after(() => db.close());

const snapshot = ({ playstate = [], history = [] } = {}) => ({ tenantId: "t", playstate, history, progress: [], queryCount: 3 });
const movie = (tmdb, extra = {}) => ({ media_type: "movie", title: `Movie ${tmdb}`, tmdb_id: String(tmdb), state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-03T10:00:00.000Z", ...extra });
const episode = (season, number, extra = {}) => ({ media_type: "episode", title: "Show", tvdb_id: "77", season, episode: number, state: "watched", last_source: "manual", updated_at: 5, watched_at: "2024-03-0" + number + "T10:00:00.000Z", ...extra });
const releases = { "movie:1": "2020-05-06", "movie:2": "2019-01-02" };
const releaseDateOf = (group) => (group.type === "movie" ? releases[`movie:${group.ids.tmdb}`] : "2021-02-03") || "";

test("an undated title is held by default", () => {
  const result = plektWatchedItems(snapshot({ playstate: [movie(1, { watched_at: null })] }), { releaseDateOf });
  assert.deepEqual(result.items, []);
  assert.equal(result.unresolved[0].reason, "no_watched_date");
});

test("release_date dates an undated movie and an undated episode with its air date", () => {
  const result = plektWatchedItems(snapshot({ playstate: [movie(1, { watched_at: null }), episode(1, 1, { watched_at: null })] }), { releaseDateOf, unknownDate: "release_date" });
  assert.deepEqual(result.unresolved, []);
  const byType = Object.fromEntries(result.items.map((item) => [item.type, [item.watchedAt, item.dateSource]]));
  assert.deepEqual(byType.movie, ["2020-05-06T00:00:00.000Z", "release_date"]);
  assert.deepEqual(byType.episode, ["2021-02-03T00:00:00.000Z", "release_date"]);
});

test("neighbour_episode borrows the nearest earlier watched episode, then a later one, then the air date", () => {
  const rows = [episode(1, 1), episode(1, 2, { watched_at: null }), episode(1, 3, { watched_at: "2024-03-09T10:00:00.000Z" }), episode(1, 5, { watched_at: null })];
  const result = plektWatchedItems(snapshot({ playstate: rows }), { releaseDateOf, unknownDate: "neighbour_episode" });
  const dates = Object.fromEntries(result.items.map((item) => [item.episode, [item.watchedAt, item.dateSource]]));
  assert.deepEqual(dates[2], ["2024-03-01T10:00:00.000Z", "preceding_episode"]);
  assert.deepEqual(dates[5], ["2024-03-09T10:00:00.000Z", "preceding_episode"]);
  const lone = plektWatchedItems(snapshot({ playstate: [episode(1, 4, { watched_at: null })] }), { releaseDateOf, unknownDate: "neighbour_episode" });
  assert.deepEqual([lone.items[0].watchedAt, lone.items[0].dateSource], ["2021-02-03T00:00:00.000Z", "release_date"]);
  const movieResult = plektWatchedItems(snapshot({ playstate: [movie(2, { watched_at: null })] }), { releaseDateOf, unknownDate: "neighbour_episode" });
  assert.equal(movieResult.items[0].dateSource, "release_date");
});

test("a title with no release date stays held even when a fallback is chosen", () => {
  const result = plektWatchedItems(snapshot({ playstate: [movie(9, { watched_at: null })] }), { releaseDateOf, unknownDate: "release_date" });
  assert.deepEqual(result.items, []);
  assert.equal(result.unresolved[0].reason, "no_watched_date");
});

test("a real date is never replaced by the fallback", () => {
  const result = plektWatchedItems(snapshot({ playstate: [movie(1)] }), { releaseDateOf, unknownDate: "release_date" });
  assert.deepEqual([result.items[0].watchedAt, result.items[0].dateSource], ["2024-03-03T10:00:00.000Z", "plekt_watched_at"]);
});

test("an import row dated the day it was imported is not a known date", () => {
  const created = Date.parse("2026-12-17T12:31:34.000Z");
  const history = (extra = {}) => ({ media_type: "movie", title: "Movie 1", tmdb_id: "1", sync_action: "watched", source: "silo_import", watched_at: "2026-12-17T09:05:22.000Z", created_at: created, ...extra });
  assert.equal(isImportDayDate(history()), true);
  assert.equal(isImportDayDate(history({ watched_at: "2026-12-07T09:05:22.000Z" })), false);
  assert.equal(isImportDayDate(history({ source: "plex_personal_media", watch_provenance: JSON.stringify({ ingest_path: "plex_notification" }) })), false);
  assert.equal(isImportDayDate({ last_source: "silo_import", watched_at: "2026-12-17T09:05:22.000Z", updated_at: created }), true);
  const held = plektWatchedItems(snapshot({ history: [history()] }), { releaseDateOf });
  assert.deepEqual(held.items, []);
  assert.equal(held.unresolved[0].reason, "implausible_watch_date");
  const dated = plektWatchedItems(snapshot({ history: [history()] }), { releaseDateOf, unknownDate: "release_date" });
  assert.equal(dated.items[0].watchedAt, "2020-05-06T00:00:00.000Z");
});

test("the setup choice is stored and read back, and anything else means hold", () => {
  assert.equal(unknownWatchDatePolicy(), "hold");
  saveOnboardingState({ acknowledgements: { ...getOnboardingState().acknowledgements, unknownWatchDate: "release_date" } });
  assert.equal(unknownWatchDatePolicy(), "release_date");
  assert.equal(normalizeUnknownWatchDate("nonsense"), "hold");
});

test("the dashboard preview leaves out rows dated only the day they were imported", async () => {
  const { insertWatchRecord, mediaToWatchRecord, queryWatchHistoryPreview } = await import("../server/src/utils/dataRepo.js");
  const today = new Date().toISOString();
  const imported = mediaToWatchRecord({ title: "Imported Today", type: "movie", ids: { tmdb: "501" }, watched_at: today, watchProvenance: { source: "silo_import", ingest_path: "historical_import", confidence: "exact" } }, "silo_import");
  const real = mediaToWatchRecord({ title: "Played Today", type: "movie", ids: { tmdb: "502" }, watched_at: today }, "plex");
  await insertWatchRecord(imported);
  await insertWatchRecord(real);
  const titles = (await queryWatchHistoryPreview({ limit: 50 })).map((row) => row.title);
  assert.ok(titles.includes("Played Today"));
  assert.ok(!titles.includes("Imported Today"));
});
