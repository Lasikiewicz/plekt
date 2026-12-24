import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-group2a-");
const { fetchLiveSessions } = await import("../server/src/utils/liveSessions.js");
const { mergeNowPlayingSessions } = await import("../server/src/routes/nowPlayingSessions.js");

test("403 sessions responses and their cooldown mark the connection forbidden so active plays are not ended", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("forbidden", { status: 403 });
  try {
    const config = { jellyfin: { baseUrl: "http://group2a-jellyfin.test", apiKey: "key", userId: "user" } };
    const first = await fetchLiveSessions(config);
    const second = await fetchLiveSessions(config);
    assert.ok(first.forbiddenSources.has("jellyfin"));
    assert.ok(second.forbiddenSources.has("jellyfin"));
  } finally { globalThis.fetch = original; }
});

test("old cached playback is excluded from Now Playing", () => {
  const rows = [{ session_id: "old", title: "Old", source_platform: "plex", updated_at: Date.now() - 72 * 3600000, payload_json: JSON.stringify({ title: "Old", source: "plex", mediaType: "movie" }) }];
  assert.equal(mergeNowPlayingSessions(rows, []).length, 0);
});

test("disconnected shared Plex websocket is a failed poll until a new frame", async () => {
  const { setPlexWsDisconnected } = await import("../server/src/utils/liveSessions.js");
  const config = { plex: { baseUrl: "http://shared-group2a.test", token: "key", connectionId: "legacy:plex", serverOwned: false } };
  setPlexWsDisconnected("legacy:plex");
  try {
    const result = await fetchLiveSessions(config);
    assert.ok(result.failedSources.has("plex"));
  } finally { setPlexWsDisconnected("legacy:plex", false); }
});

test("live completion provenance preserves the native item id", async () => {
  const repo = await import("../server/src/utils/dataRepo.js");
  const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
  const { createLoopStore } = await import("../server/src/utils/loopStore.js");
  const now = Date.now() - 2000;
  const payload = { title: "Group 2A provenance", source: "jellyfin", mediaType: "movie", itemId: "native-id", mediaId: "native-id", progress: 95, ids: { tmdb: "91832818" }, playbackState: "playing" };
  await repo.upsertLiveTrackingCache([{ session_id: "group2a-provenance", title: payload.title, source_platform: "jellyfin", last_progress: 95, updated_at: now, payload_json: JSON.stringify(payload) }]);
  await refreshLiveSessions({}, createLoopStore());
  await refreshLiveSessions({}, createLoopStore());
  const row = (await repo.getCachedHistory()).find((entry) => entry.tmdb_id === "91832818");
  assert.equal(row.watch_provenance.item_id, "native-id");
});

