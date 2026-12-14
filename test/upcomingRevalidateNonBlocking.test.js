import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getUpcomingCalendarMonth } from "../server/src/utils/upcomingCalendarCache.js";
import { db, getDataVersion } from "../server/src/db.js";

test("opening a stored Upcoming month with revalidate does not wait for a hung provider rebuild", { timeout: 2000 }, async () => {
  const month = new Date().toISOString().slice(0, 7);
  db.prepare(`INSERT INTO watch_history
    (id, title, title_lower, show_title, show_title_lower, media_type, source, watched_at, tmdb_id, tvdb_id, season, episode)
    VALUES ('revalidate-episode', 'Hung Provider - S01E01', 'hung provider - s01e01', 'Hung Provider', 'hung provider', 'episode', 'plex', '2026-02-24T12:00:00.000Z', '39001', '40001', 1, 1)`).run();
  const payload = {
    month,
    start: `${month}-01`,
    end: `${month}-28`,
    episodes: [{
      airDate: `${month}-10`, showTitle: "Hung Provider", showId: "tmdb:39001", tmdbId: "39001", tvdbId: "40001",
      posterUrl: "", posterRecordId: "", season: 1, episode: 2, episodeTitle: "Stored",
    }],
  };
  fs.writeFileSync(path.join(process.env.DATA_DIR, "upcoming-calendar-cache.json"), JSON.stringify({ months: {
    // Old enough that the background rebuild is allowed to queue.
    [month]: { builtAt: Date.now() - 60 * 60 * 1000, historyVersion: getDataVersion({ fresh: true }), showKeys: ["tmdb:39001"], payload },
  } }));

  const realFetch = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});
  try {
    const result = await getUpcomingCalendarMonth(month, { stored: true, revalidate: true });
    assert.deepEqual(result.episodes.map((item) => item.episodeTitle), ["Stored"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
