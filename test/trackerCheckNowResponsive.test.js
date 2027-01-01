import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-check-now-responsive-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { pollConnectedTrackers } = await import("../server/src/utils/trackerSync.js");

const FILMS = 40;
const film = (index) => ({ plays: 1, last_watched_at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 3_600_000).toISOString(),
  movie: { title: `Check film ${index}`, year: 2001, ids: { trakt: 6000 + index, imdb: `tt9100${String(index).padStart(3, "0")}`, tmdb: 7000 + index } } });

test("requests are answered while Check now stores a long list, and nothing is queued to send", async (t) => {
  await saveMediaConfig({ plex: { disabled: true, authMode: "manual" }, emby: { disabled: true, authMode: "manual" }, jellyfin: { disabled: true, authMode: "manual" } });
  saveTrackerConnection({ provider: "trakt", status: "connected", remoteUserId: "user-1", remoteUsername: "tester", clientId: "client", clientSecret: "secret", accessToken: "access", refreshToken: "refresh",
    accessTokenExpiresAt: Date.now() + 3_600_000, syncDirection: "import_only", initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now() });
  const writes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input?.url || input));
    if ((options.method || "GET") !== "GET") writes.push(url.pathname);
    const list = url.pathname === "/sync/watched/movies" ? Array.from({ length: FILMS }, (_, index) => film(index)) : [];
    return Response.json(list, { headers: { "x-pagination-page": "1", "x-pagination-page-count": "1" } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  // Every look at the clock is far past the last one, so the poll gives way at each pause.
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 1000));
  const stored = db.prepare("SELECT COUNT(*) FROM watch_history").pluck();
  const seen = new Set();
  let running = true;
  const request = () => { seen.add(stored.get()); if (running) setImmediate(request); };
  setImmediate(request);
  let result;
  try { result = await pollConnectedTrackers({ provider: "trakt", trigger: "user" }); } finally { running = false; }

  assert.equal(stored.get(), FILMS, JSON.stringify(result));
  assert.ok(seen.size > FILMS / 2, `other work only saw ${seen.size} different counts`);
  assert.deepEqual(writes, []);
  const rows = db.prepare("SELECT title, sync_dispatch_telemetry AS telemetry FROM watch_history ORDER BY watched_at").all();
  assert.deepEqual(rows.map((row) => row.title), Array.from({ length: FILMS }, (_, index) => `Check film ${index}`));
  assert.ok(rows.every((row) => row.telemetry && !/status: pending/i.test(row.telemetry)));
  await pollConnectedTrackers({ provider: "trakt", trigger: "user" });
  assert.equal(stored.get(), FILMS, "a repeat adds nothing");
});

test("storing a watch does not read every movie, and other plays of the film stay", () => {
  const insert = (title, tmdb, at) => repo.insertWatchRecordSync({ title, media_type: "movie", tmdb_id: tmdb, watched_at: at, source: "manual", sync_action: "watched" });
  insert("Twice seen", "8001", "2024-01-01T00:00:00.000Z");
  const added = insert("Twice seen", "8001", "2025-01-01T00:00:00.000Z");
  assert.equal(repo.supersedeUnwatchedTransitionsForRecordSync({ ...added.record, id: added.id }), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history WHERE title = 'Twice seen'").pluck().get(), 2);
  // A movie marker that was itself unwatched is still retired.
  const marker = insert("Marked", "8002", "2025-01-01T00:00:00.000Z");
  assert.equal(repo.supersedeUnwatchedTransitionsForRecordSync({ ...marker.record, id: marker.id, sync_action: "unwatched" }), 1);
});
