import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-show-totals-wait-");
const { db, getDataVersion } = await import("../server/src/db.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const progress = await import("../server/src/utils/showProgressCache.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { finishedMirrorShows } = await import("../server/src/utils/upNextMirror.js");
await saveMediaConfig({ tmdb: { apiKey: "stub" } });

const realFetch = globalThis.fetch;
test.after(async () => {
  await progress.flushShowProgressUpdates();
  globalThis.fetch = realFetch;
});

// Every metadata request waits here until the test lets its show go. What the
// lookup then finds is the cached details written by `answer`.
const held = new Map();
globalThis.fetch = async (input) => {
  const url = String(input?.url || input);
  const id = url.match(/\/tv\/(\d+)\/external_ids/)?.[1];
  if (!id) return new Response("{}", { status: 404 });
  const ok = await new Promise((resolve) => held.set(id, resolve));
  return ok ? Response.json({ tvdb_id: Number(id) + 1 }) : new Response("{}", { status: 404 });
};
async function until(condition, label) {
  for (let tries = 0; !condition(); tries += 1) {
    assert.ok(tries < 1000, label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const lookedUp = (id) => until(() => held.has(id), `the lookup of ${id} never started`);
const SYNOPSIS_VERSION = Number(fs.readFileSync(new URL("../server/src/utils/tmdbGateway.js", import.meta.url), "utf8").match(/const TV_SYNOPSIS_LANGUAGE_VERSION = (\d+)/)[1]);
function answer(id, total) {
  const now = Date.now();
  const details = { id: Number(id), name: `Show ${id}`, status: "Ended", number_of_episodes: total, external_ids: { tvdb_id: Number(id) + 1 }, tv_synopsis_language_version: SYNOPSIS_VERSION, tv_synopsis_language_checked_at_ms: now };
  db.prepare("INSERT INTO tmdb_metadata_cache (id, tmdb_id, tvdb_id, media_type, title, details, status, schema_version, updated_at_ms) VALUES (?, ?, ?, 'tv', ?, ?, 'Ended', 999, ?)")
    .run(`tv_${id}`, id, String(Number(id) + 1), details.name, JSON.stringify(details), now);
  held.get(id)(true);
  held.delete(id);
}
function fail(id) {
  held.get(id)(false);
  held.delete(id);
}

const entry = (id) => progress.getCachedShowProgress(`show-${id}`);
const savedEntry = (id) => JSON.parse(fs.readFileSync(path.join(dataDir, "tv_progress_cache.json"), "utf8"))[`show-${id}`];
const watch = (id, episode, extra = {}) => repo.insertWatchRecord({
  title: `Show ${id} - S01E0${episode}`, show_title: `Show ${id}`, media_type: "episode", season: 1, episode, tmdb_id: id,
  watched_at: `2026-01-0${episode}T10:00:00.000Z`, source: "manual", sync_action: "watched",
}, { prefetch: false, ...extra });
async function timed(work) {
  const from = performance.now();
  const value = await work;
  return { value, ms: performance.now() - from };
}

test("an edit of something else does not wait for show totals being looked up", async () => {
  for (const id of ["100", "101", "102", "103", "104", "105"]) await watch(id, 1, { skipInvalidate: true });
  const sync = repo.invalidateHistoryDerivedCaches("test-sync", { skipUpNextAutoSync: true });
  await lookedUp("100");
  const before = getDataVersion();
  const edit = await timed(repo.insertWatchRecord({ title: "A film", media_type: "movie", tmdb_id: "9", watched_at: "2026-01-01T10:00:00.000Z", source: "manual", sync_action: "watched" }, { prefetch: false }));
  assert.ok(edit.ms < 800, `the edit waited ${Math.round(edit.ms)} ms`);
  assert.ok(getDataVersion() > before);
  assert.equal((await repo.getCachedMovies()).length, 1);
  assert.ok((await timed(sync)).ms < 2000, "the sync itself ends without the totals too");
  // Counts are right at once; the totals are unknown, not wrong.
  assert.deepEqual([entry("105").episode_count, entry("105").total_episodes], [1, 0]);

  const beforeTotals = getDataVersion();
  for (const id of ["100", "101", "102", "103", "104", "105"]) { await lookedUp(id); answer(id, 8); }
  await until(() => getDataVersion() > beforeTotals, "late totals never moved the data version");
  assert.equal(entry("105").total_episodes, 8);
  assert.equal(savedEntry("100").total_episodes, 8);
  assert.equal((await repo.getCachedShows()).find((show) => show.title === "Show 105").total_episodes, 8);
});

test("a second edit of the same show during its lookup keeps the newest count", async () => {
  const first = watch("200", 1);
  await lookedUp("200");
  const second = await timed(watch("200", 2));
  await first;
  assert.ok(second.ms < 2000);
  assert.equal(entry("200").episode_count, 2);
  assert.equal(savedEntry("200").episode_count, 2, "the answered edit is on disk");
  const shows = await repo.getCachedShows();
  assert.equal(shows.find((show) => show.title === "Show 200").episode_count, 2);
  answer("200", 12);
  await progress.flushShowProgressUpdates();
  assert.deepEqual([entry("200").episode_count, entry("200").total_episodes], [2, 12]);
});

test("a show deleted during its lookup does not come back", async () => {
  const added = await watch("300", 1);
  assert.equal(entry("300").episode_count, 1);
  const removed = await timed(repo.deleteWatchRecordById(added.id));
  assert.ok(removed.ms < 800);
  assert.equal(entry("300"), null);
  await lookedUp("300");
  answer("300", 5);
  await progress.flushShowProgressUpdates();
  assert.equal(entry("300"), null);
  assert.equal(savedEntry("300"), undefined);
});

test("a failed lookup keeps the known total and the new count, and does not stop the others", async () => {
  await watch("400", 1);
  await lookedUp("400");
  answer("400", 6);
  await progress.flushShowProgressUpdates();
  // The details are gone and the last check is old, so the next edit looks the show up again.
  db.prepare("DELETE FROM tmdb_metadata_cache WHERE id = 'tv_400'").run();
  entry("400").total_checked_at = 1;
  await watch("400", 2, { skipInvalidate: true });
  await watch("401", 1, { skipInvalidate: true });
  const edit = repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
  await lookedUp("400");
  assert.deepEqual([entry("400").episode_count, entry("400").total_episodes], [2, 6]);
  fail("400");
  await lookedUp("401");
  answer("401", 3);
  await edit;
  await progress.flushShowProgressUpdates();
  assert.deepEqual([entry("400").episode_count, entry("400").total_episodes], [2, 6]);
  assert.equal(entry("401").total_episodes, 3);
});

test("the old total is not shown for a show whose identity an edit changed", async () => {
  await watch("500", 1);
  await lookedUp("500");
  answer("500", 40);
  await progress.flushShowProgressUpdates();
  db.prepare("UPDATE watch_history SET tmdb_id = '501' WHERE show_title = 'Show 500'").run();
  progress.queueShowProgressUpdate("Show 500");
  await repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
  assert.equal(entry("500").total_episodes, 0);
  await lookedUp("501");
  answer("501", 7);
  await progress.flushShowProgressUpdates();
  assert.equal(entry("500").total_episodes, 7);

  // Nor when the lookup for the new identity fails.
  db.prepare("UPDATE watch_history SET tmdb_id = '502' WHERE show_title = 'Show 500'").run();
  progress.queueShowProgressUpdate("Show 500");
  await repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
  await lookedUp("502");
  fail("502");
  await progress.flushShowProgressUpdates();
  assert.equal(entry("500").total_episodes, 0);
});

const servedTotal = async (id) => (await repo.getCachedShows()).find((show) => show.title === `Show ${id}`).total_episodes;
// The details are gone and the last check is old, so the next change looks the show up again.
function forgetDetails(id) {
  db.prepare("DELETE FROM tmdb_metadata_cache WHERE id = ?").run(`tv_${id}`);
  entry(id).total_checked_at = 1;
}
async function watchedShow(id, total) {
  const added = await watch(id, 1);
  await lookedUp(id);
  answer(id, total);
  await progress.flushShowProgressUpdates();
  assert.equal(entry(id).total_episodes, total);
  forgetDetails(id);
  return added;
}
const upNextJobs = db.prepare("SELECT COUNT(*) FROM background_jobs WHERE type = 'up_next_sync'").pluck();
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
async function clearUpNextJobs() {
  await settle();
  db.prepare("DELETE FROM background_jobs").run();
}

for (const change of ["telemetry", "retry"]) {
  test(`a late total is served after a film's ${change} write took over its announcement`, async () => {
    const [first, second] = change === "retry" ? ["600", "601"] : ["602", "603"];
    const film = await repo.insertWatchRecord({ title: `Film ${change}`, media_type: "movie", tmdb_id: first, watched_at: "2026-01-01T10:00:00.000Z", source: "manual", sync_action: "watched" }, { prefetch: false });
    await watch(first, 1, { skipInvalidate: true });
    await watch(second, 1, { skipInvalidate: true });
    await repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
    assert.equal(await servedTotal(first), 0);
    await lookedUp(first);
    answer(first, 8);
    await lookedUp(second);
    assert.equal(entry(first).total_episodes, 8);
    if (change === "retry") await repo.updateWatchSyncRetry(film.id, 1, Date.now() + 60_000);
    else await repo.updateWatchTelemetry(film.id, "Origin: manual\nDispatch status: success\nDetails: sent");
    fail(second);
    await progress.flushShowProgressUpdates();
    assert.equal(await servedTotal(first), 8);
  });
}

test("a finished show that gets a new season is not finished while its total is looked up", async () => {
  await watchedShow("700", 1);
  assert.ok((await finishedMirrorShows()).some((show) => show.show_tmdb_id === "700"));
  await watch("700", 2);
  await lookedUp("700");
  assert.equal(entry("700").episode_count, 2);
  assert.ok(!(await finishedMirrorShows()).some((show) => show.show_tmdb_id === "700"), "Up Next would drop the show");
  // A second change of the show meanwhile does not bring the old total back.
  await repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
  progress.queueShowProgressUpdate("Show 700");
  await repo.invalidateHistoryDerivedCaches("test", { skipUpNextAutoSync: true });
  assert.ok(!(await finishedMirrorShows()).some((show) => show.show_tmdb_id === "700"));
  answer("700", 9);
  await progress.flushShowProgressUpdates();
  assert.equal(await servedTotal("700"), 9);
  assert.equal(savedEntry("700").held_total, undefined);
});

test("a show whose new total cannot be looked up gets its known total back, and Up Next is asked again", async () => {
  await watchedShow("710", 2);
  await watch("710", 2);
  await lookedUp("710");
  assert.equal(savedEntry("710").total_episodes, 0);
  await clearUpNextJobs();
  fail("710");
  await progress.flushShowProgressUpdates();
  assert.equal(entry("710").total_episodes, 2);
  await settle();
  assert.equal(upNextJobs.get(), 1);
});

test("a late total that reopens a finished show asks for another Up Next sync, and only then", async () => {
  await watchedShow("720", 1);
  await watch("720", 1); // A rewatch: the count stays, so the show is still finished.
  await lookedUp("720");
  assert.ok((await finishedMirrorShows()).some((show) => show.show_tmdb_id === "720"));
  await clearUpNextJobs();
  const version = getDataVersion();
  answer("720", 9);
  await until(() => getDataVersion() > version, "the late total never moved the data version");
  await settle();
  assert.equal(upNextJobs.get(), 1);
  assert.ok(!(await finishedMirrorShows()).some((show) => show.show_tmdb_id === "720"));

  forgetDetails("720");
  await watch("720", 2);
  await lookedUp("720");
  await clearUpNextJobs();
  answer("720", 10); // Unfinished before and after.
  await progress.flushShowProgressUpdates();
  await settle();
  assert.equal(upNextJobs.get(), 0);
});
