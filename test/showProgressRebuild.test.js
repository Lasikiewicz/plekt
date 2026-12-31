import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-show-progress-rebuild-"));
// Lookups answer from the local cache or fail at once, without the network.
process.env.PLEKT_DEMO_MODE = "1";
const { db } = await import("../server/src/db.js");
const progress = await import("../server/src/utils/showProgressCache.js");

const cacheFile = path.join(process.env.DATA_DIR, "tv_progress_cache.json");
const saved = () => JSON.parse(fs.readFileSync(cacheFile, "utf8"));
const insert = db.prepare(`
  INSERT INTO watch_history (id, title, title_lower, show_title, show_title_lower, season, episode, tmdb_id, media_type, watched_at, sync_action, sync_dispatch_telemetry, watch_provenance)
  VALUES (@id, @title, lower(@title), @show, lower(@show), @season, @episode, @tmdb_id, 'episode', @watched_at, 'watched', @telemetry, @provenance)
`);
let nextId = 0;
function watch(show, episode, extra = {}) {
  nextId += 1;
  insert.run({
    id: `w${String(nextId).padStart(6, "0")}`, title: `${show} - S01E${String(episode).padStart(2, "0")}`, show, season: 1, episode,
    tmdb_id: null, watched_at: "2026-01-01T00:00:00.000Z", telemetry: "", provenance: null, ...extra,
  });
}
function seed(shows = 30, episodes = 50) {
  db.prepare("DELETE FROM watch_history").run();
  db.transaction(() => {
    // Shows are interleaved, so each one spans several pages.
    for (let episode = 1; episode <= episodes; episode += 1) for (let show = 1; show <= shows; show += 1) watch(`Show ${show}`, episode);
  })();
}

// Makes every slice look used up, so the event loop gets a turn after each page.
function pauseAfterEveryPage(t) {
  let clock = 0;
  t.mock.method(performance, "now", () => clock += 100);
}

test("a rebuild counts every show once across pages", async () => {
  seed();
  watch("Show 1", 1);
  watch("Show 2", 51, { sync_action: "watched" });
  db.prepare("UPDATE watch_history SET sync_action = 'unwatched' WHERE show_title = 'Show 3' AND episode > 10").run();
  await progress.rebuildShowProgressCache();
  const entries = saved();
  assert.equal(Object.keys(entries).length, 30);
  assert.deepEqual([1, 2, 3, 30].map((show) => entries[`show-${show}`].episode_count), [50, 51, 10, 50]);
});

test("the id of the newest play wins, whatever order the rows are stored in", async () => {
  db.prepare("DELETE FROM watch_history").run();
  watch("Twin", 1, { tmdb_id: "11", watched_at: "2024-01-01T00:00:00.000Z" });
  watch("Twin (2020)", 2, { tmdb_id: "22", watched_at: "2026-01-01T00:00:00.000Z" });
  watch("Twin", 3, { tmdb_id: "33", watched_at: "2025-01-01T00:00:00.000Z" });
  watch("Twin", 4, { watched_at: "2026-02-01T00:00:00.000Z" });
  await progress.rebuildShowProgressCache();
  assert.equal(saved().twin.tmdb_id, "22");
  assert.equal(saved().twin.episode_count, 4);
});

test("scheduled library plays with a user and time count in a rebuild and in a single update", async () => {
  db.prepare("DELETE FROM watch_history").run();
  const telemetry = "Watch event fetched from Plex library history";
  const provenance = JSON.stringify({ event: "library_history", user: "sam", source_timestamp: "2026-01-01T00:00:00.000Z" });
  watch("Library Show", 1, { telemetry, provenance });
  watch("Library Show", 2, { telemetry });
  await progress.rebuildShowProgressCache();
  assert.equal(saved()["library-show"].episode_count, 1);
  watch("Library Show", 3, { telemetry, provenance });
  progress.queueShowProgressUpdate("Library Show");
  await progress.flushShowProgressUpdates();
  assert.equal(saved()["library-show"].episode_count, 2);
});

test("a show watched or unwatched while a rebuild runs keeps the newer count", async (t) => {
  seed();
  pauseAfterEveryPage(t);
  const rebuild = progress.rebuildShowProgressCache();
  watch("Show 1", 60);
  progress.queueShowProgressUpdate("Show 1");
  db.prepare("DELETE FROM watch_history WHERE show_title = 'Show 2'").run();
  progress.queueShowProgressUpdate("Show 2");
  await progress.flushShowProgressUpdates();
  await rebuild;
  assert.equal(saved()["show-1"].episode_count, 51);
  assert.equal(saved()["show-2"], undefined);
  assert.equal(progress.getCachedShowProgress("show-1").episode_count, 51);
});

test("a cache file that Windows holds for a moment is still saved", async (t) => {
  seed(1, 2);
  await progress.rebuildShowProgressCache();
  const rename = fs.renameSync;
  let refused = 0;
  t.mock.method(fs, "renameSync", (...args) => {
    if (refused < 2) { refused += 1; throw Object.assign(new Error("held"), { code: "EPERM" }); }
    return rename(...args);
  });
  watch("Show 1", 3);
  progress.queueShowProgressUpdate("Show 1");
  await progress.flushShowProgressUpdates();
  assert.equal(refused, 2);
  assert.equal(saved()["show-1"].episode_count, 3);
});
