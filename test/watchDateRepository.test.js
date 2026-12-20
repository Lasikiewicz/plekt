import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("plekt-watch-date-repo-");
const dataDir = path.join(root, "users", "reader");
fs.mkdirSync(dataDir, { recursive: true });
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const repo = await import("../server/src/utils/dataRepo.js");

test("deleted dates suppress only the same source, user, item and instant", async () => {
  const media = { title: "Harbor", media_type: "movie", source: "emby", imdb_id: "tt1234567" };
  const row = { ...media, media_key: repo.mediaKeyFor(media), watched_at: "2026-06-01T13:00:00+01:00" };
  const stamp = "2026-06-01T12:00:00.000Z";
  assert.equal(repo.recordDeletedWatchSuppression(row), 1);
  assert.equal(repo.isDeletedWatchSuppressed(media, stamp), true);
  assert.equal(repo.isDeletedWatchSuppressed(media, "2026-06-01T12:00:01Z"), false);
  assert.equal(repo.isDeletedWatchSuppressed({ ...media, source: "plex" }, stamp), false);
  assert.equal(repo.isDeletedWatchSuppressed({ ...media, imdb_id: "tt7654321" }, stamp), false);
  await runWithUserContext({ name: "reader", dataDir, role: "user" }, async () => {
    assert.equal(repo.isDeletedWatchSuppressed(media, stamp), false);
    assert.equal(await repo.getWatchDatesForRecord("missing"), null);
    assert.deepEqual(await repo.deleteWatchDate("missing"), { ok: false, error: "Watch record not found" });
  });
  assert.equal(repo.isDeletedWatchSuppressed(media, stamp), true);
});
