import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-group4-");
const { targetCacheKeys } = await import("../server/src/utils/syncConnectionRouting.js");
const { upNextIdentityAliases } = await import("../server/src/utils/upNextIdentity.js");
const { applyTuningConfig, resetTuningForTests } = await import("../server/src/utils/tuning.js");
const { shouldSyncResumeProgress, recordOutboundPlayedMarks, recordOutboundUnplayedMarks, lastOutboundPlayedMarkAt, lastOutboundUnplayedMarkAt } = await import("../server/src/utils/syncOrchestrator.js");
const { db } = await import("../server/src/db.js");
const { deletePlaybackProgressSync } = await import("../server/src/utils/dataRepo.js");
const { sortScheduledResumeCandidates } = await import("../server/src/scheduled.js");

test("scheduled resume candidates propagate newest timestamp first across providers", () => {
  const entries = [{ media: { source: "emby", updatedAt: 100 } }, { media: { source: "jellyfin", updatedAt: 200 } }];
  assert.deepEqual(sortScheduledResumeCandidates(entries).map(({ media }) => media.source), ["jellyfin", "emby"]);
});

test("zero position never propagates when the minimum is zero", () => {
  applyTuningConfig({ minResumePositionSec: 0 });
  try { assert.equal(shouldSyncResumeProgress({ isValid: true, type: "movie", positionMs: 0 }), false); }
  finally { resetTuningForTests(); }
});

test("progress keys distinguish identified same-title films", () => {
  const a = targetCacheKeys({ type: "movie", title: "Dune", ids: { tmdb: "1" } }, "emby", "progress_loop");
  const b = targetCacheKeys({ type: "movie", title: "Dune", ids: { tmdb: "2" } }, "emby", "progress_loop");
  assert.equal(a.some((key) => b.includes(key)), false);
});

test("outbound item keys do not reuse the source connection item ID", () => {
  const media = { type: "movie", title: "A", itemId: "42", source: "jellyfin", sourceConnectionId: "a" };
  const keys = targetCacheKeys(media, { provider: "jellyfin", connectionId: "b" }, "mark");
  assert.equal(keys.some((key) => key.includes(":item:42:")), false);
});

test("opposite outbound marks supersede old echo markers", async () => {
  const values = new Map();
  const kv = { put: async (key, value) => values.set(key, value), get: async (key) => values.get(key), delete: async (key) => values.delete(key) };
  const media = { type: "movie", title: "A", ids: { tmdb: "1" } };
  await recordOutboundUnplayedMarks(media, ["emby"], kv);
  await recordOutboundPlayedMarks(media, ["emby"], kv);
  assert.equal(await lastOutboundUnplayedMarkAt(media, "emby", kv), 0);
  await recordOutboundUnplayedMarks(media, ["emby"], kv);
  assert.equal(await lastOutboundPlayedMarkAt(media, "emby", kv), 0);
});

test("movie aliases include TMDB when IMDb is also present", () => {
  const aliases = upNextIdentityAliases({ canonical_key: "movie|imdb:tt1", media_type: "movie", imdb_id: "tt1", tmdb_id: "42" });
  assert.ok(aliases.includes("movie|tmdb:42"));
});

test("clearing one film preserves a same-title film with a different provider ID", () => {
  const insert = db.prepare("INSERT INTO playback_progress (media_key, title, media_type, source, tmdb_id, position_ms, updated_at) VALUES (?, 'Dune', 'movie', 'emby', ?, 60000, 1)");
  insert.run("movie|tmdb:841", "841");
  insert.run("movie|tmdb:842", "842");
  deletePlaybackProgressSync({ title: "Dune", type: "movie", ids: { tmdb: "841" } });
  assert.deepEqual(db.prepare("SELECT tmdb_id FROM playback_progress WHERE title = 'Dune'").all().map((row) => row.tmdb_id), ["842"]);
});
