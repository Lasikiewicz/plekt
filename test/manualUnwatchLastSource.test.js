import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-manual-unwatch-source-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
const runtime = await import("../server/src/utils/configStore.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { applyManualUnwatch } = await import("../server/src/routes/sync.js");
const { playbackOutranksUnwatch } = await import("../server/src/utils/watchStateTransitions.js");
const { readReconciliationSnapshot, reconciliationRecordsFromSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const { db } = await import("../server/src/db.js");

test.after(() => db.close());

const config = { plex: { baseUrl: "http://plex.test", token: "t" } };

test("an explicit Plekt unwatch stores last_source manual, a provider unwatch keeps its provider", async () => {
  const media = { title: "Manual Source Movie", type: "movie", mediaType: "movie", source: "plex", ids: { tmdb: "manual-source" }, isValid: true };
  const watchedAt = "2026-07-17T07:38:26.506Z";
  const watched = await repo.insertWatchRecord({ title: media.title, media_type: "movie", tmdb_id: "manual-source", watched_at: watchedAt, source: "plex", sync_action: "watched" });
  await repo.upsertPlaystateForMedia(media, "watched", watchedAt);
  // Hold outbound projection (restore) so the manual path commits locally without network.
  const ownerId = "manual-source-test";
  const claimed = await runtime.claimSyncOperation({ kind: runtime.RESTORE_KIND_BACKUP, ownerId, activeField: "restoreSyncActive",
    values: { restoreSyncActive: true, restoreSyncRunId: ownerId, restoreSyncKind: runtime.RESTORE_KIND_BACKUP } });
  assert.equal(claimed.ok, true);
  try {
    await applyManualUnwatch(media, config, createLoopStore(), watched.id, { includeSourcePlatform: true, trackDispatch: false, force: true, lane: "interactive" });
  } finally {
    await runtime.releaseSyncOperation({ kind: runtime.RESTORE_KIND_BACKUP, ownerId, values: { restoreSyncActive: false, restoreSyncRunId: "", restoreSyncKind: "" } });
  }
  assert.equal((await repo.getPlaystateForMedia(media)).source, "manual");
  const records = reconciliationRecordsFromSnapshot(readReconciliationSnapshot(db));
  assert.equal(records.find((r) => r.kind === "playstate" && r.media.tmdb_id === "manual-source").plektUnwatch, true);

  const other = { title: "Provider Source Movie", type: "movie", mediaType: "movie", source: "emby", ids: { tmdb: "provider-source" }, isValid: true };
  await repo.setPlaystateForMediaIdentity(other, "unwatched", watchedAt);
  const row = await repo.getPlaystateForMedia(other);
  assert.equal(row.state, "unwatched");
  assert.equal(row.source, "emby");
});

test("a threshold-reaching provider play no longer revives a manual unwatch", () => {
  const watchDate = { sourceTimestamp: "2026-08-01T00:00:00Z" };
  const base = { state: "unwatched", updated_at: Date.parse("2026-07-01T00:00:00Z") };
  assert.equal(playbackOutranksUnwatch({ ...base, source: "manual" }, watchDate), false);
  assert.equal(playbackOutranksUnwatch({ ...base, source: "plex" }, watchDate), true);
  assert.equal(playbackOutranksUnwatch({ ...base, source: "plex" }, { ...watchDate, manualMark: true }), false);
});
