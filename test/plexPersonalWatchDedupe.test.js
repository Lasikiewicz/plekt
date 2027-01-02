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

// Item 207: Plex reports Plekt's own mark back as a viewed item.
const { fetchPlexWithRefresh } = await import("../server/src/utils/plexFetch.js");
const plexMarks = (itemId, status = 200, connectionId = undefined) => fetchPlexWithRefresh(
  { baseUrl: "http://plex.invalid", token: "t", connectionId },
  new URL(`http://plex.invalid/:/scrobble?key=${itemId}&identifier=com.plexapp.plugins.library`),
  {},
  undefined,
  { fetchImpl: async () => ({ ok: status === 200, status }) },
);
const fromNow = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

test("Plekt's own mark on a personal media item is not recorded as a watch", async () => {
  await plexMarks("local-20");
  assert.equal(await storePlexPersonalWatch(episode(20), fromNow(1)), false);
  // The recent watch poll may date a marked item by its release date.
  assert.equal(await storePlexPersonalWatch(episode(20), "2020-01-01T00:00:00.000Z", fromNow(1)), false);
  // A webhook without a viewed time arrives right after the mark.
  assert.equal(await storePlexPersonalWatch(episode(20), ""), false);
  assert.equal(rows(20).length, 0);
});

test("a watch the user made is recorded although Plekt marked the item at another time", async () => {
  await plexMarks("local-21");
  assert.equal(await storePlexPersonalWatch(episode(21), fromNow(-3600)), true);
  await plexMarks("local-22");
  assert.equal(await storePlexPersonalWatch(episode(22), fromNow(3600)), true);
  assert.equal(await storePlexPersonalWatch(episode(23), fromNow(1)), true);
});

test("a mark on one Plex server does not hide a watch on another", async () => {
  await plexMarks("local-30", 200, "server-a");
  assert.equal(await storePlexPersonalWatch({ ...episode(30), sourceConnectionId: "server-a" }, fromNow(1)), false);
  assert.equal(await storePlexPersonalWatch({ ...episode(30), sourceConnectionId: "server-b" }, fromNow(1)), true);
  // A single legacy server has no connection id on either side.
  await plexMarks("local-31", 200, "legacy:plex");
  assert.equal(await storePlexPersonalWatch(episode(31), fromNow(1)), false);
});

test("a mark Plex refused hides nothing; one it may have made still does", async () => {
  for (const [number, status] of [[32, 500], [33, 404]]) {
    await plexMarks(`local-${number}`, status);
    assert.equal(await storePlexPersonalWatch(episode(number), fromNow(1)), true, String(status));
  }
  await plexMarks("local-34", 504);
  assert.equal(await storePlexPersonalWatch(episode(34), fromNow(1)), false);
});
