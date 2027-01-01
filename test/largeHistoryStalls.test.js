import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import { makeTempDataDir } from "./helpers.js";

// Item 107: on a large history, one bulk Plex mark re-read the whole table per episode and held the event loop for
// seconds at a time. These count what is read, never how long it takes.
const dataDir = makeTempDataDir("plekt-large-history-");

// Record every statement run, with its arguments and how many rows it returned.
let captured = null;
let beforeSecondPage = null;
let pages = 0;
const statement = Object.getPrototypeOf(new Database(":memory:").prepare("SELECT 1"));
for (const method of ["get", "all"]) {
  const original = statement[method];
  statement[method] = function (...args) {
    if (beforeSecondPage && /rowid > \?/.test(this.source) && ++pages === 2) {
      const run = beforeSecondPage;
      beforeSecondPage = null;
      run();
    }
    const result = original.apply(this, args);
    if (captured && /watch_history/.test(this.source)) captured.push({ sql: this.source, args, rows: method === "all" ? result.length : 1 });
    return result;
  };
}
async function reads(run) {
  captured = [];
  try { await run(); return captured; } finally { captured = null; }
}

const { db } = await import("../server/src/db.js");
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { handlePlexLibraryItemChange } = await import("../server/src/scheduler.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { resolveStoredEpisodeName } = await import("../server/src/utils/episodeTitleRepair.js");
const { hasPendingManualWatchReviewForMedia, plektHasUnwatch } = await import("../server/src/utils/manualWatchReview.js");
const { episodeTimingRows, episodeRowsAtCoordinate } = await import("../server/src/utils/historyTargetedReads.js");
const { episodeTimingWatchMatch } = await import("../server/src/utils/watchDates.js");
const { cacheRebuildTelemetry, resetCacheRebuildTelemetry } = await import("../server/src/utils/cacheTelemetry.js");
const { batches, runInSlices, runToEnd } = await import("../server/src/utils/eventLoop.js");

const SHOWS = 40;
const EPISODES = SHOWS * 20;
const insert = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode,
  sync_action, media_key, show_title, show_title_lower, episode_title, created_at, updated_at)
  VALUES (@id, @title, @title_lower, @media_type, @watched_at, @source, NULL, @tmdb_id, @tvdb_id, @season, @episode, @sync_action, @media_key, @show_title, @show_title_lower, @episode_title, 1, 1)`);
function addEpisode(show, season, episode, overrides = {}) {
  const showTitle = `Large Show ${show}`;
  const title = `${showTitle} - S0${season}E${String(episode).padStart(2, "0")}`;
  const row = {
    id: `s${show}-${season}-${episode}`, title, title_lower: title.toLowerCase(), media_type: "episode", source: "plex",
    watched_at: new Date(1.6e12 + ((show * 31 + season * 7 + episode) % 90) * 86_400_000).toISOString(),
    tmdb_id: String(9000 + show), tvdb_id: String(7000 + show), season, episode, sync_action: "watched",
    media_key: `episode:${season}:${episode}:tmdb:${9000 + show}`, show_title: showTitle, show_title_lower: showTitle.toLowerCase(), episode_title: `Part ${episode}`, ...overrides,
  };
  insert.run(row);
  return row;
}
db.transaction(() => {
  for (let show = 0; show < SHOWS; show += 1) for (let season = 1; season <= 2; season += 1) for (let episode = 1; episode <= 10; episode += 1) addEpisode(show, season, episode);
})();

const originalFetch = globalThis.fetch;
const plexItems = new Map();
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  if (url.hostname !== "plex.large.test") return Response.json({});
  if (url.pathname === "/accounts") return Response.json({ MediaContainer: { Account: [{ id: 5000, name: "Alice" }] } });
  const key = url.pathname.match(/^\/library\/metadata\/([^/]+)/)?.[1] || "";
  const list = /\/(children|allLeaves)$/.test(url.pathname) ? [...plexItems.values()].filter((item) => item.parentRatingKey === key) : [plexItems.get(key)].filter(Boolean);
  return Response.json({ MediaContainer: { Metadata: list } });
};
test.after(() => { globalThis.fetch = originalFetch; db.close(); });

const device = connections.getOrCreatePlexAuthDevice();
const connectionId = connections.saveMediaConnection({
  provider: "plex", baseUrl: "https://plex.large.test", serverId: "plex-srv", serverName: "plex", authDeviceId: device.id, serverOwned: true,
  remoteUserId: "5000", remoteUsername: "Alice", authKind: "plex_legacy", credential: "tok",
}).id;
saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
await saveMediaConfig({ tuning: { watchImportMode: "episode_timing" } });

function plexSeason(show, season, played, count = 6) {
  plexItems.clear();
  const lastViewedAt = played ? Math.floor(Date.now() / 1000) : undefined;
  const guids = [{ id: `tmdb://${9000 + show}` }, { id: `tvdb://${7000 + show}` }];
  plexItems.set("show", { ratingKey: "show", type: "show", title: `Large Show ${show}`, librarySectionID: "1", Guid: guids });
  plexItems.set("season", { ratingKey: "season", parentRatingKey: "show", type: "season", title: `Season ${season}`, index: season, librarySectionID: "1", viewCount: played ? 1 : 0, lastViewedAt });
  for (let episode = 1; episode <= count; episode += 1) {
    plexItems.set(`e${episode}`, {
      ratingKey: `e${episode}`, parentRatingKey: "season", grandparentRatingKey: "show", type: "episode", title: `Part ${episode}`, grandparentTitle: `Large Show ${show}`,
      parentIndex: season, index: episode, librarySectionID: "1", originallyAvailableAt: "2015-01-01", duration: 2_700_000, viewCount: played ? 1 : 0, lastViewedAt, Guid: [{ id: `tvdb://${400000 + show * 100 + episode}` }],
    });
  }
}
const episodeMedia = (show, season, episode) => ({
  title: `Large Show ${show} - S0${season}E${String(episode).padStart(2, "0")}`, showTitle: `Large Show ${show}`, type: "episode", season, episode, ids: { tmdb: String(9000 + show) }, source: "plex", isValid: true,
});
const wholeTable = (list) => list.filter((read) => read.rows >= EPISODES * 0.9);
const fullReads = () => cacheRebuildTelemetry().caches.find((entry) => entry.cache === "historyFullRead")?.rebuilds || 0;
const storedOrder = () => db.prepare("SELECT id FROM watch_history ORDER BY watched_at DESC, rowid").pluck().all();

test("marking and unmarking a season on Plex does not read the whole history per episode", async () => {
  plexSeason(3, 5, true);
  const marking = await reads(() => handlePlexLibraryItemChange("season", { connectionId, liveNotification: true }));
  assert.equal(db.prepare("SELECT COUNT(*) FROM manual_watch_reviews WHERE status = 'pending'").pluck().get()
    + db.prepare("SELECT COUNT(*) FROM watch_history WHERE show_title = 'Large Show 3' AND season = 5").pluck().get(), 6);
  plexSeason(4, 1, false);
  const unmarking = await reads(() => handlePlexLibraryItemChange("season", { connectionId, liveNotification: true }));
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history WHERE show_title = 'Large Show 4' AND season = 1 AND sync_action = 'unwatched'").pluck().get(), 6);
  // One read is the shared series identity index, built at most once a minute.
  assert.deepEqual(wholeTable([...marking, ...unmarking]).slice(1).map((read) => read.sql), []);
});

test("a name lookup that finds nothing does not walk every episode by date", async () => {
  const lookups = await reads(() => resolveStoredEpisodeName({ tmdb_id: "1", tvdb_id: "2", show_title: "Not Stored", season: 9, episode: 9 }));
  const [lookup] = lookups.filter((read) => /episode_title/.test(read.sql));
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${lookup.sql}`).all(...lookup.args).map((step) => step.detail).join(" ");
  // Every step is an id or title lookup, so only this show is read.
  assert.match(plan, /tmdb_id=\?/);
  assert.doesNotMatch(plan, /type_watched|\bSCAN\b/);
});

test("looking for a pending review costs the same however long the queue is", async () => {
  const media = episodeMedia(30, 1, 1);
  const before = await reads(() => hasPendingManualWatchReviewForMedia(media));
  plexSeason(5, 6, true, 12);
  await handlePlexLibraryItemChange("season", { connectionId, liveNotification: true });
  assert.ok(db.prepare("SELECT COUNT(*) FROM manual_watch_reviews WHERE status = 'pending'").pluck().get() >= 12);
  const after = await reads(() => hasPendingManualWatchReviewForMedia(media));
  assert.equal(after.length, before.length);
});

test("episode timing reads only the show and picks what the full history gives", async () => {
  addEpisode(6, 1, 3, { id: "rewatch", watched_at: "2024-01-01T00:00:00.000Z" });
  addEpisode(6, 3, 1, { id: "year", show_title: "Large Show 6 (2020)", show_title_lower: "large show 6 (2020)", watched_at: "2024-02-01T00:00:00.000Z" });
  addEpisode(6, 3, 2, { id: "encoded", show_title: "Tom &amp; Large", show_title_lower: "tom &amp; large" });
  addEpisode(6, 3, 2, { id: "untitled", title: "Large Show 6", title_lower: "large show 6", show_title: null, show_title_lower: null, watched_at: "2024-03-01T00:00:00.000Z" });
  const history = await repo.getCachedHistory();
  for (const media of [episodeMedia(6, 1, 4), episodeMedia(6, 3, 3), episodeMedia(6, 2, 1), { ...episodeMedia(6, 3, 3), showTitle: "Tom & Large" }, episodeMedia(99, 1, 1)]) {
    assert.deepEqual(episodeTimingWatchMatch(media, episodeTimingRows(media)), episodeTimingWatchMatch(media, history));
  }
  assert.equal(wholeTable(await reads(() => episodeTimingRows(episodeMedia(6, 1, 4)))).length, 0);
});

test("a coordinate read counts a missing season or episode as 0", () => {
  addEpisode(7, 1, 1, { id: "no-season", season: null });
  addEpisode(7, 0, 1, { id: "special" });
  assert.deepEqual(episodeRowsAtCoordinate(0, 1).map((row) => row.id).sort(), ["no-season", "special"]);
  assert.deepEqual(episodeRowsAtCoordinate(null, 1), []);
  assert.deepEqual(episodeRowsAtCoordinate("x", 1), []);
});

test("a manual unwatch kept only in history is still found for its episode alone", () => {
  addEpisode(8, 4, 1, { id: "manual-unwatch", source: "manual", sync_action: "unwatched" });
  assert.equal(plektHasUnwatch(episodeMedia(8, 4, 1)), true);
  assert.equal(plektHasUnwatch(episodeMedia(8, 4, 2)), false);
});

test("after a write only the changed rows are read again, and the result matches the table", async () => {
  await repo.getCachedHistory();
  resetCacheRebuildTelemetry();
  const kept = (await repo.getCachedHistory()).find((row) => row.id === "s9-1-1");
  addEpisode(10, 3, 1, { id: "tie", watched_at: kept.watched_at });
  db.prepare("UPDATE watch_history SET watched_at = '2025-01-01T00:00:00.000Z' WHERE id IN ('s1-1-1', 's2-1-1')").run();
  db.prepare("UPDATE watch_history SET watched_at = NULL WHERE id = 's1-1-2'").run();
  db.prepare("DELETE FROM watch_history WHERE id = 's1-1-3'").run();
  db.prepare("INSERT OR REPLACE INTO watch_history (id, title, media_type, watched_at, sync_action) VALUES ('s1-1-4', 'Replaced', 'movie', ?, 'watched')").run(kept.watched_at);
  let rows;
  const list = await reads(async () => { rows = await repo.getCachedHistory(); });
  assert.deepEqual(rows.map((row) => row.id), storedOrder());
  assert.equal(rows.find((row) => row.id === "s1-1-4").title, "Replaced");
  assert.equal(rows.find((row) => row.id === "s9-1-1"), kept, "an unchanged row is carried over");
  assert.equal(list.filter((read) => /history_rowid/.test(read.sql)).length, 6);
  assert.equal(fullReads(), 0);
});

test("a row that borrows its show's TMDB id follows the progress cache", async () => {
  const { initShowProgressCache, flushShowProgressUpdates, queueShowProgressUpdate } = await import("../server/src/utils/showProgressCache.js");
  // Give the unrelated shows recent cache entries so only the new show's refresh runs here.
  const existingShows = Array.from({ length: SHOWS }, (_, show) => ({
    key: `large-show-${show}`,
    title: `Large Show ${show}`,
    tmdbId: String(9000 + show),
    episodeCount: EPISODES / SHOWS,
  }));
  existingShows.push({ key: "tom-large", title: "Tom &amp; Large", tmdbId: "9006", episodeCount: 1 });
  const checkedAt = Date.now();
  const progress = Object.fromEntries(existingShows.map(({ key, title, tmdbId, episodeCount }) => [key, {
    title,
    tmdb_id: tmdbId,
    episode_count: episodeCount,
    total_episodes: 0,
    total_checked_at: checkedAt,
    schema_version: 3,
  }]));
  writeFileSync(path.join(dataDir, "tv_progress_cache.json"), JSON.stringify(progress));
  await initShowProgressCache();
  addEpisode(50, 1, 1, { id: "borrower", tmdb_id: null, tvdb_id: null });
  const tmdbId = async () => (await repo.getCachedHistory()).find((row) => row.id === "borrower").tmdb_id;
  assert.equal(await tmdbId(), null);
  addEpisode(50, 1, 2, { id: "lender" });
  queueShowProgressUpdate("Large Show 50");
  await flushShowProgressUpdates();
  assert.equal(await tmdbId(), "9050");
});

test("a pruned change log falls back to a full read", async () => {
  await repo.getCachedHistory();
  resetCacheRebuildTelemetry();
  db.prepare("UPDATE watch_history SET title = 'Pruned one' WHERE id = 's11-1-1'").run();
  db.prepare("DELETE FROM live_change_events").run();
  db.prepare("UPDATE watch_history SET title = 'Pruned two' WHERE id = 's11-1-2'").run();
  const titles = new Map((await repo.getCachedHistory()).map((row) => [row.id, row.title]));
  assert.equal(titles.get("s11-1-1"), "Pruned one");
  assert.equal(titles.get("s11-1-2"), "Pruned two");
  assert.equal(fullReads(), 1);
});

test("a write or a VACUUM between two pages of the first read is not lost", async () => {
  for (const [name, change] of [
    ["write", () => { db.prepare("UPDATE watch_history SET title = 'Mid read' WHERE id = 's13-1-1'").run(); db.prepare("DELETE FROM watch_history WHERE id = 's13-1-2'").run(); }],
    ["vacuum", () => { db.prepare("DELETE FROM watch_history WHERE id LIKE 's14-%'").run(); db.exec("VACUUM"); }],
  ]) {
    db.prepare("UPDATE watch_history SET title = title WHERE id = 's0-1-1'").run();
    db.prepare("DELETE FROM live_change_events").run();
    db.prepare("UPDATE watch_history SET title = title WHERE id = 's0-1-1'").run();
    pages = 0;
    beforeSecondPage = change;
    const rows = await repo.getCachedHistory();
    assert.equal(beforeSecondPage, null, `${name}: ran between pages`);
    assert.deepEqual(rows.map((row) => row.id), storedOrder(), name);
    assert.equal(rows.find((row) => row.id === "s13-1-1").title, "Mid read", name);
  }
});

test("concurrent readers share one refresh and see the write that woke them", async () => {
  db.prepare("UPDATE watch_history SET title = 'Shared' WHERE id = 's12-1-1'").run();
  resetCacheRebuildTelemetry();
  const results = await Promise.all(Array.from({ length: 6 }, () => repo.getCachedHistory()));
  assert.ok(results.every((rows) => rows === results[0]));
  assert.equal(results[0].find((row) => row.id === "s12-1-1").title, "Shared");
  assert.equal(cacheRebuildTelemetry().caches.find((entry) => entry.cache === "history").rebuilds, 1);
});

test("a sliced loop gives the synchronous result and lets other work in", async () => {
  function* sum(rows) { let total = 0; for (const batch of batches(rows, 10)) { for (const row of batch) total += row; yield; } return total; }
  const rows = Array.from({ length: 95 }, (_, index) => index);
  let turns = 0;
  const count = () => { turns += 1; if (turns < 50) setImmediate(count); };
  setImmediate(count);
  const total = await runInSlices(sum(rows), 0);
  assert.ok(turns > 1);
  assert.equal(total, runToEnd(sum(rows)));
  assert.equal(total, 4465);
});

test("a reader sees its own write even when a refresh is just finishing", async () => {
  // The refresh reads in one go and then settles over a few microtasks: write at each point in between.
  for (let ticks = 0; ticks < 8; ticks += 1) {
    addEpisode(300 + ticks, 1, 1);
    repo.signalHistoryDataChanged();
    const refresh = repo.getCachedHistory();
    for (let tick = 0; tick < ticks; tick += 1) await null;
    const written = addEpisode(400 + ticks, 1, 1);
    repo.signalHistoryDataChanged();
    assert.ok((await repo.getCachedHistory()).some((row) => row.id === written.id), `after ${ticks} microtasks`);
    await refresh;
  }
});
