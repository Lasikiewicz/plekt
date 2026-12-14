import test from "node:test";
import assert from "node:assert/strict";
import { getStoredUpcomingCalendarMonth } from "../server/src/utils/upcomingCalendarCache.js";
import { db, bumpDataVersion } from "../server/src/db.js";

// Upcoming search is filtered in the browser (public/modules/upcoming.js); the
// server only serves whole months, so there is no server-side search to test.

test("an episode whose air date moves to another month appears under the new date only", async () => {
  db.prepare(`INSERT INTO watch_history
    (id, title, title_lower, show_title, show_title_lower, media_type, source, watched_at, tmdb_id, tvdb_id, season, episode)
    VALUES ('moving-ep', 'Moving show - S01E01', 'moving show - s01e01', 'Moving show', 'moving show', 'episode', 'plex', '2024-01-05T12:00:00.000Z', '29501', '30501', 1, 1)`).run();
  db.prepare("INSERT INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details) VALUES (?, ?, 'tv', ?, ?)")
    .run("tv_29501", "29501", "Moving show", JSON.stringify({
      id: 29501, name: "Moving show", original_language: "en", external_ids: { tvdb_id: 30501 }, seasons: [{ season_number: 1 }],
    }));
  const setAired = (aired) => db.prepare("INSERT OR REPLACE INTO tvdb_season_cache (id, tvdb_id, season_number, details) VALUES (?, ?, 1, ?)")
    .run("30501_1", "30501", JSON.stringify({ episodes: [{ number: 1, name: "Moves", aired }] }));
  const dates = async (month) => (await getStoredUpcomingCalendarMonth(month, { feed: true })).episodes.map((item) => item.airDate);

  setAired("2024-05-10");
  assert.deepEqual(await dates("2024-05"), ["2024-05-10"]);
  assert.deepEqual(await dates("2024-06"), []);

  setAired("2024-06-20");
  bumpDataVersion("test-air-date-change");
  assert.deepEqual(await dates("2024-06"), ["2024-06-20"]);
  assert.deepEqual(await dates("2024-05"), []);
});
