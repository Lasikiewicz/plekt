import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-plex-personal-test-"));
process.env.DATA_DIR = tempDir;

const { db } = await import("../server/src/db.js");
const { storePlexPersonalWatch } = await import("../server/src/utils/plexPersonalWatch.js");
const { deleteWatchDate, isDeletedWatchSuppressed, recordDeletedWatchSuppression } = await import("../server/src/utils/dataRepo.js");

test.after(() => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* Windows SQLite lock until exit */ }
});

function episode(number) {
  return {
    isValid: true,
    type: "episode",
    source: "plex",
    itemId: `local-${number}`,
    title: `Young Midwives - S01E0${number}`,
    showTitle: "Young Midwives",
    season: 1,
    episode: number,
  };
}

const rows = (n) => db.prepare("SELECT * FROM watch_history WHERE source = 'plex_personal_media' AND episode = ?").all(n);

test("repeated viewstate events with later times add no rows", async () => {
  assert.equal(await storePlexPersonalWatch(episode(7), "2026-12-11T18:00:00.000Z"), true);
  assert.equal(await storePlexPersonalWatch(episode(7), "2026-12-11T18:15:00.000Z"), false);
  assert.equal(await storePlexPersonalWatch(episode(7), "2026-12-11T18:30:00.000Z"), false);
  assert.equal(rows(7).length, 1);
});

test("a removed personal media episode is not re-added by a later event", async () => {
  const [row] = rows(7);
  const result = await deleteWatchDate(row.id);
  assert.equal(result.ok, true);
  assert.equal(rows(7).length, 0);
  assert.equal(await storePlexPersonalWatch(episode(7), "2026-12-11T19:00:00.000Z"), false);
  assert.equal(await storePlexPersonalWatch(episode(7), "2026-12-12T09:00:00.000Z"), false);
  assert.equal(rows(7).length, 0);
});

test("a different episode is still recorded", async () => {
  assert.equal(await storePlexPersonalWatch(episode(8), "2026-12-11T20:00:00.000Z"), true);
  assert.equal(rows(8).length, 1);
  assert.equal(rows(7).length, 0);
});

test("plex, emby and jellyfin suppression still matches on exact date and source", () => {
  const row = { source: "emby", watched_at: "2026-01-01T00:00:00.000Z", media_key: "episode:1:1:tmdb:99" };
  assert.equal(recordDeletedWatchSuppression(row), 1);
  const media = { source: "emby", type: "episode", season: 1, episode: 1, ids: { tmdb: "99" } };
  assert.equal(isDeletedWatchSuppressed(media, "2026-01-01T00:00:00.000Z"), true);
  assert.equal(isDeletedWatchSuppressed(media, "2026-01-02T00:00:00.000Z"), false);
  assert.equal(isDeletedWatchSuppressed({ ...media, source: "plex" }, "2026-01-01T00:00:00.000Z"), false);
});
