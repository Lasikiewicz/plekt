import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("plekt-playback-repo-");
const dataDir = path.join(root, "users", "reader");
fs.mkdirSync(dataDir, { recursive: true });
const { getUpNextVersion } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const repo = await import("../server/src/utils/dataRepo.js");
const movie = {
  title: "Harbor", type: "movie", source: "plex", imdb: "tt1234567",
  connectionId: " first ", serverId: " host ", positionMs: 1500, durationMs: 6000, updatedAt: 100,
};

test("replay preserves source identity and timestamp across telemetry and position changes", async () => {
  const before = getUpNextVersion();
  const stored = await repo.upsertPlaybackProgress(movie);
  const version = getUpNextVersion();
  assert.ok(version > before);
  assert.equal(stored.progress, 25);
  assert.equal(stored.media_key, repo.mediaKeyFor(movie));
  await repo.updatePlaybackProgressTelemetry(movie, "Delivered");
  const row = await repo.getPlaybackProgressForMedia(movie);
  assert.equal(row.source_connection_id, "first");
  assert.equal(row.source_server_id, "host");
  assert.equal(row.updated_at, 100);
  assert.equal(row.sync_dispatch_telemetry, "Delivered");
  await repo.upsertPlaybackProgress({ ...movie, updatedAt: 200 });
  assert.equal(getUpNextVersion(), version);
  await repo.upsertPlaybackProgress({ ...movie, updatedAt: 300, positionMs: 3000 });
  assert.ok(getUpNextVersion() > version);
  assert.equal(await repo.countPlaybackProgressRows({ snapshotAt: 299 }), 0);
  assert.deepEqual((await repo.listPlaybackProgressRowsForReplay({ snapshotAt: 300 })).map(r => r.progress), [50]);
  await runWithUserContext({ name: "reader", dataDir, role: "user" }, async () => {
    assert.equal(await repo.getPlaybackProgressForMedia(movie), null);
    await repo.upsertPlaybackProgress(movie);
    assert.equal(repo.deletePlaybackProgressSync(movie), true);
    const cleared = getUpNextVersion();
    assert.equal(await repo.deletePlaybackProgress(movie), false);
    assert.equal(getUpNextVersion(), cleared);
  });
  assert.equal((await repo.getPlaybackProgressForMedia(movie)).progress, 50);
  assert.equal(await repo.deletePlaybackProgress(movie), true);
});

test("invalid progress writes leave the rail version and stored rows unchanged", async () => {
  const version = getUpNextVersion();
  const count = await repo.countPlaybackProgressRows();
  await assert.rejects(repo.upsertPlaybackProgress({ ...movie, positionMs: 0 }), /position_ms is required/);
  await assert.rejects(repo.upsertPlaybackProgress({ ...movie, title: "" }), /title is required/);
  assert.equal(getUpNextVersion(), version);
  assert.equal(await repo.countPlaybackProgressRows(), count);
});
