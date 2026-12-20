import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-art-");
const repo = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");

test("related artwork writes and clearing preserve watch dates and unrelated rows", async () => {
  const insert = db.prepare(`
    INSERT INTO watch_history
      (id, title, title_lower, media_type, watched_at, source, season, episode,
       media_key, show_title, show_title_lower, sync_action, created_at, updated_at)
    VALUES (@id, @title, lower(@title), 'episode', @date, 'emby', 1, @episode,
            @id, @title, lower(@title), 'watched', 1, 1)
  `);
  const [a, b, other] = ["harbor-1", "harbor-2", "beacon-1"];
  for (const [id, title, episode] of [[a, "Harbor", 1], [b, "Harbor", 2], [other, "Beacon", 1]]) {
    insert.run({ id, title, episode, date: "2026-01-0" + episode + "T12:00:00.000Z" });
  }
  const read = db.prepare("SELECT watched_at, poster_url, backdrop_url FROM watch_history WHERE id = ?");
  const original = read.get(b);
  const poster = "https://example.test/harbor.jpg";
  assert.deepEqual(new Set(repo.relatedPosterRows(a).map(row => row.id)), new Set([a, b]));
  assert.equal(await repo.setWatchPosterUrls([{ id: a, posterUrl: poster }, { id: b, posterUrl: poster }, { id: other, posterUrl: " " }]), 2);
  assert.equal(await repo.updateWatchPosterUrl(a, poster), false);
  assert.equal(await repo.setWatchBackdropUrl(b, poster), true);
  assert.equal(read.get(b).backdrop_url, poster);
  assert.equal(read.get(other).poster_url, null);
  const { historyArtwork, version } = await repo.queryHistoryArtwork([a, b, "missing"]);
  assert.equal(version, repo.getStoredHistoryVersion());
  assert.deepEqual(new Set(historyArtwork.map(row => row.id)), new Set([a, b]));
  assert.equal(await repo.clearRelatedWatchArtworkUrls(a), true);
  assert.deepEqual(read.get(b), original);
  assert.equal(read.get(a).poster_url, null);
  assert.equal(await repo.clearRelatedWatchArtworkUrls("missing"), false);
});
