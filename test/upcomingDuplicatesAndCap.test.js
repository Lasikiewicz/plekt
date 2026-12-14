import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getStoredUpcomingCalendarMonth, sortAndDedupeEpisodes } from "../server/src/utils/upcomingCalendarCache.js";
import { db, getDataVersion } from "../server/src/db.js";

const upcomingSource = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/upcoming.js"), "utf8");

function episode(overrides = {}) {
  return {
    airDate: "2026-08-05",
    showTitle: "Sterling Point",
    showId: "tmdb:283297",
    tmdbId: "283297",
    tvdbId: "459552",
    posterUrl: "",
    posterRecordId: "",
    season: 1,
    episode: 1,
    ...overrides,
  };
}

test("one series tracked as a tmdb-keyed and a tvdb-keyed show lists each episode once", () => {
  const result = sortAndDedupeEpisodes([
    episode({ showId: "tvdb:459552" }),
    episode({ showId: "tmdb:283297" }),
    episode({ showId: "tvdb:459552", episode: 2 }),
    episode({ showId: "tmdb:283297", episode: 2 }),
  ]);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((item) => item.episode), [1, 2]);
  assert.ok(result.every((item) => item.showId === "tmdb:283297"));
});

test("one TVDB series tracked under two different tmdb ids lists each episode once", () => {
  const result = sortAndDedupeEpisodes([
    episode({ showId: "tmdb:7204102", tmdbId: "7204102" }),
    episode({ showId: "tmdb:283297", tmdbId: "283297" }),
    episode({ showId: "tmdb:7204102", tmdbId: "7204102", episode: 2 }),
    episode({ showId: "tmdb:283297", tmdbId: "283297", episode: 2 }),
  ]);
  assert.equal(result.length, 2);
});

test("different TVDB series with the same title and date stay separate", () => {
  const result = sortAndDedupeEpisodes([
    episode({ tvdbId: "1", tmdbId: "10", showId: "tmdb:10" }),
    episode({ tvdbId: "2", tmdbId: "20", showId: "tmdb:20" }),
  ]);
  assert.equal(result.length, 2);
});

test("the duplicate that carries artwork wins when neither show is tmdb-keyed", () => {
  const result = sortAndDedupeEpisodes([
    episode({ showId: "tvdb:1" }),
    episode({ showId: "tvdb:2", posterUrl: "/poster.jpg" }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].showId, "tvdb:2");
});

test("different shows or episodes that merely share a date stay separate", () => {
  const result = sortAndDedupeEpisodes([
    episode(),
    episode({ tmdbId: "999", tvdbId: "777", showId: "tmdb:999", showTitle: "Other" }),
    episode({ season: 2 }),
    episode({ airDate: "2026-08-06" }),
  ]);
  assert.equal(result.length, 4);
});

test("episodes with neither a TVDB nor a tmdb id are only merged within the same show id", () => {
  const result = sortAndDedupeEpisodes([
    episode({ tmdbId: "", tvdbId: "", showId: "tvdb:1" }),
    episode({ tmdbId: "", tvdbId: "", showId: "tvdb:1" }),
    episode({ tmdbId: "", tvdbId: "", showId: "tvdb:2" }),
  ]);
  assert.equal(result.length, 2);
});

test("the Upcoming month range stops 24 months from the current month", () => {
  assert.match(upcomingSource, /const UPCOMING_MAX_MONTHS_FROM_CURRENT = 24;/);
  const past = upcomingSource.match(/function extendRangePast\(\) \{[\s\S]*?\n\}/)[0];
  const future = upcomingSource.match(/function extendRangeFuture\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(past, /UPCOMING_MAX_MONTHS_FROM_CURRENT\)\) return false;/);
  assert.match(future, /UPCOMING_MAX_MONTHS_FROM_CURRENT\)\) return false;/);
  // A capped extend returns false, so a loop that retries it must stop on false.
  assert.match(upcomingSource, /&& extendRangePast\(\)\);/);
  assert.match(upcomingSource, /&& extendRangeFuture\(\)\);/);
});

const insertEpisode = db.prepare(`INSERT INTO watch_history
  (id, title, title_lower, show_title, show_title_lower, media_type, source, watched_at, tmdb_id, tvdb_id, season, episode)
  VALUES (@id, @show || ' - S01E01', LOWER(@show || ' - S01E01'), @show, LOWER(@show), 'episode', 'plex', '2026-02-24T12:00:00.000Z', @tmdb, @tvdb, 1, 1)`);

test("a stored historical month survives its old age but loses a show removed from the library", async () => {
  insertEpisode.run({ id: "removed-episode", show: "Removed show", tmdb: "28765", tvdb: "30001" });
  insertEpisode.run({ id: "retained-episode", show: "Retained show", tmdb: "29444", tvdb: "30002" });
  const storedEpisodes = [
    episode({ showId: "tmdb:28765", tmdbId: "28765", tvdbId: "30001", showTitle: "Removed show", airDate: "2024-02-25" }),
    episode({ showId: "tmdb:29444", tmdbId: "29444", tvdbId: "30002", showTitle: "Retained show", airDate: "2024-02-29" }),
  ];
  const payload = { month: "2024-02", start: "2024-02-01", end: "2024-02-29", episodes: storedEpisodes };
  fs.writeFileSync(path.join(process.env.DATA_DIR, "upcoming-calendar-cache.json"), JSON.stringify({ months: {
    "2024-02": { builtAt: 1, historyVersion: getDataVersion({ fresh: true }), showKeys: ["tmdb:28765", "tmdb:29444"], payload },
  } }));
  assert.equal((await getStoredUpcomingCalendarMonth("2024-02", { feed: true })).episodes.length, 2);
  db.prepare("DELETE FROM watch_history WHERE id = ?").run("removed-episode");
  const result = await getStoredUpcomingCalendarMonth("2024-02", { feed: true });
  assert.deepEqual(result.episodes.map((item) => item.showTitle), ["Retained show"]);
  assert.equal(result.end, "2024-02-29");
});

test("a cold calendar month uses the saved episode schedule without fetching or writing a cache", async () => {
  insertEpisode.run({ id: "cached-season-episode", show: "Stored season", tmdb: "29445", tvdb: "30003" });
  db.prepare("INSERT INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details) VALUES (?, ?, 'tv', ?, ?)")
    .run("tv_29445", "29445", "Stored season", JSON.stringify({
      id: 29445, name: "Stored season", original_language: "en", external_ids: { tvdb_id: 30003 }, seasons: [{ season_number: 1 }],
    }));
  db.prepare("INSERT INTO tvdb_season_cache (id, tvdb_id, season_number, details) VALUES (?, ?, 1, ?)")
    .run("30003_1", "30003", JSON.stringify({ episodes: [
      { number: 1, name: "First", aired: "2024-03-10" },
      { number: 2, name: "Outside", aired: "2024-04-01" },
    ] }));
  const cacheFile = path.join(process.env.DATA_DIR, "upcoming-calendar-cache.json");
  const initial = fs.readFileSync(cacheFile, "utf8");
  const result = await getStoredUpcomingCalendarMonth("2024-03", { feed: true });
  assert.deepEqual(result.episodes.map(({ airDate, episodeTitle }) => [airDate, episodeTitle]), [["2024-03-10", "First"]]);
  assert.equal(result.pending, false);
  assert.equal(fs.readFileSync(cacheFile, "utf8"), initial);
});
