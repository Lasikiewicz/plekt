import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import { makeTempDataDir } from "./helpers.js";

// A database from an older version holds a keyless tracker_item_state row
// (a Simkl write for a movie with no ids). Seed it before db.js migrates.
const dataDir = makeTempDataDir("plekt-empty-tracker-key-");
const legacy = new Database(path.join(dataDir, "plekt.db"));
legacy.exec(`CREATE TABLE tracker_item_state (
  provider TEXT NOT NULL, media_key TEXT NOT NULL, media_json TEXT NOT NULL,
  remote_watched_at INTEGER, last_seen_at INTEGER NOT NULL,
  last_outbound_state TEXT CHECK (last_outbound_state IN ('watched','unwatched')), last_outbound_at INTEGER,
  PRIMARY KEY(provider, media_key)
);
INSERT INTO tracker_item_state (provider, media_key, media_json, last_seen_at) VALUES
  ('simkl', '', '{"title":"Tenet","type":"movie"}', 1),
  ('simkl', 'movie:tmdb:1', '{"title":"Kept","type":"movie"}', 1);`);
legacy.close();

const { db } = await import("../server/src/db.js");
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const { BACKUP_FORMAT, exportCollectionPage, fullBackupJsonChunks, getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");
const repo = await import("../server/src/utils/trackerConnectionRepo.js");
const { createTrackerWriteIntent } = await import("../server/src/utils/trackerWriteIntents.js");

test.after(() => db.close());

const keys = () => db.prepare("SELECT media_key FROM tracker_item_state ORDER BY media_key").all().map((row) => row.media_key);
const insertKeyless = () => db.prepare("INSERT OR REPLACE INTO tracker_item_state (provider, media_key, media_json, last_seen_at) VALUES ('simkl', '', '{}', 1)").run();

test("the upgrade migration removes a keyless tracker_item_state row and keeps the rest", () => {
  assert.deepEqual(keys(), ["movie:tmdb:1"]);
});

test("tracker writes and snapshot replacements skip keyless cache entries", () => {
  repo.saveTrackerConnection({ provider: "simkl", clientId: "client", remoteUserId: "acct", accessToken: "token", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 3600_000 });
  const connection = repo.getTrackerConnection("simkl", { includeCredentials: true });
  const intent = createTrackerWriteIntent({ provider: "simkl", connection, media: { type: "movie", title: "Tenet", ids: {}, watched_at: "2026-10-27T00:18:01.000Z" }, action: "watched" });
  assert.equal(intent.media_key, "");
  assert.deepEqual(keys(), ["movie:tmdb:1"]);
  const identified = createTrackerWriteIntent({ provider: "simkl", connection, media: { type: "movie", title: "Dune", ids: { tmdb: 438631 }, watched_at: "2026-10-27T00:18:01.000Z" }, action: "watched" });
  assert.ok(identified.media_key);
  assert.ok(keys().includes(identified.media_key), "an identified write still records its tracker state");
  const media = { type: "movie", title: "Dune", ids: { tmdb: 438631 } };
  repo.replaceTrackerSnapshot("simkl", [
    { mediaKey: "", media: { type: "movie", title: "Tenet", ids: {} } },
    { mediaKey: "movie:tmdb:1", media: { type: "movie", title: "Kept", ids: { tmdb: 1 } } },
    { mediaKey: identified.media_key, media },
  ]);
  assert.deepEqual(keys(), ["movie:tmdb:1", identified.media_key]);
});

test("every export path leaves out a row with an empty key", () => {
  insertKeyless();
  try {
    assert.ok(getFullBackup().collections.trackerItemState.every((document) => document.id !== ""));
    const streamed = JSON.parse([...fullBackupJsonChunks()].join(""));
    assert.ok(streamed.collections.trackerItemState.length > 0);
    assert.ok(streamed.collections.trackerItemState.every((document) => document.id !== ""));
    const page = exportCollectionPage("trackerItemState", { limit: 1 });
    assert.equal(page.documents[0].id, "movie:tmdb:1");
    assert.equal(page.nextCursor, "movie:tmdb:1");
  } finally {
    db.prepare("DELETE FROM tracker_item_state WHERE media_key=''").run();
  }
});

test("restoring an older backup with a keyless trackerItemState document skips that document only", async () => {
  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const filePath = path.join(FULL_BACKUPS_DIR, "keyless-tracker.json");
  fs.writeFileSync(filePath, JSON.stringify({
    format: BACKUP_FORMAT,
    version: 1,
    collections: {
      runtimeState: [{ id: "afterKeylessRestore", data: { ok: true } }],
      trackerItemState: [
        { id: "", data: { provider: "simkl", media_json: "{}", last_seen_at: 1 } },
        { id: "movie:tmdb:2", data: { provider: "simkl", media_json: "{}", last_seen_at: 1 } },
      ],
    },
  }));
  const job = await runPlektRestore({ filePath });
  assert.equal(job.status, "complete", job.error);
  assert.equal(job.counts.trackerItemState, 1);
  assert.deepEqual(job.skipped, { trackerItemState: 1 });
  assert.deepEqual(keys(), ["movie:tmdb:2"]);
  assert.ok(db.prepare("SELECT 1 FROM runtime_state WHERE id='afterKeylessRestore'").get());
  fs.rmSync(filePath);
});

test("the batch import drops a keyless trackerItemState document but still rejects other empty ids", () => {
  importCollectionBatch("trackerItemState", [{ id: "", data: { provider: "simkl", media_json: "{}", last_seen_at: 1 } }, { id: "movie:tmdb:3", data: { provider: "simkl", media_json: "{}", last_seen_at: 1 } }], { reset: true });
  assert.deepEqual(keys(), ["movie:tmdb:3"]);
  assert.throws(() => importCollectionBatch("runtimeState", [{ id: "", data: {} }]), /missing its id/);
});
