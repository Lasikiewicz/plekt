import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Item 90: the tracker date preference and connection time are part of a backup.
makeTempDataDir("plekt-backup-tracker-preference-");
const { db } = await import("../server/src/db.js");
const { getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const repo = await import("../server/src/utils/trackerConnectionRepo.js");
test.after(() => db.close());

test("the date preference and connection time survive backup and restore; older backups keep the defaults", () => {
  for (const preferEarlierWatchedDate of [false, true]) {
    db.prepare("DELETE FROM tracker_connections").run();
    repo.saveTrackerConnection({ provider: "trakt", clientId: "c", remoteUserId: "x", accessToken: "a", refreshToken: "b", preferEarlierWatchedDate });
    db.prepare("UPDATE tracker_connections SET created_at=1000, connected_at=2000").run();
    const backup = getFullBackup();
    const documents = JSON.parse(JSON.stringify((backup.collections || backup.data || backup).trackerConnections));
    importCollectionBatch("trackerConnections", documents, { reset: true });
    const restored = repo.getTrackerConnection("trakt", { includeCredentials: true });
    assert.equal(restored.preferEarlierWatchedDate, preferEarlierWatchedDate);
    assert.equal(restored.connectedAt, 2000);
    assert.equal(restored.accessToken, "a");

    for (const { data } of documents) { delete data.prefer_earlier_watched_date; delete data.connected_at; }
    importCollectionBatch("trackerConnections", documents, { reset: true });
    const row = db.prepare("SELECT prefer_earlier_watched_date AS prefer, connected_at FROM tracker_connections").get();
    assert.deepEqual({ ...row }, { prefer: 1, connected_at: 1000 });
  }
});
