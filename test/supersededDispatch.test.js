import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-superseded-dispatch-");

const repo = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const { createTrackerWriteIntent } = await import("../server/src/utils/trackerWriteIntents.js");
const { db } = await import("../server/src/db.js");

const sentTo = (server, action) => [
  "Origin: emby", `Action: ${action}`, "Dispatch status: success", `Target ${server} status: success`,
].join("\n");
const at = (id, time) => db.prepare("UPDATE watch_history SET created_at = ? WHERE id = ?").run(time, id);
const T1 = Date.now() - 60_000;
// A server linked after both rows were sent. No request succeeds, so a try to send is recorded as a failure.
const config = { connections: { "new-server": { provider: "jellyfin", connectionId: "new-server", serverId: "new", serverName: "new",
  userId: "user", baseUrl: "http://new.invalid:8096", apiKey: "key", status: "connected", sync: { preset: "bidirectional" } } } };
globalThis.fetch = async () => { throw new Error("offline"); };

function episode(name, ids, extra) {
  return { title: `${name} - S01E01`, media_type: "episode", show_title: name, season: 1, episode: 1, watched_at: "2026-10-01T00:00:00.000Z", source: "emby", ...ids, ...extra };
}
const attempted = (row) => parseDispatchTelemetry(row).targets.some((entry) => entry.connectionId === "new-server");
const sweep = () => syncPendingManualDispatches(config, createLoopStore(), () => {});

test("a server linked later is not sent an unwatch that a newer watch replaced", async () => {
  // The same episode under other show details, so marking it watched did not remove the older unwatch.
  const old = await repo.insertWatchRecord(episode("Two Names", { tmdb_id: "901", imdb_id: "tt901" }, { sync_action: "unwatched", sync_dispatch_telemetry: sentTo("emby", "Marked Unwatched") }), { prefetch: false });
  const newer = await repo.insertWatchRecord(episode("Zwei Namen", { tmdb_id: "901", imdb_id: "tt901" }, { watched_at: "2026-10-02T00:00:00.000Z", sync_dispatch_telemetry: sentTo("emby", "Marked Watched") }), { prefetch: false });
  at(old.id, T1);
  at(newer.id, T1 + 10_000);
  await repo.upsertPlaystateForMedia({ title: "Zwei Namen - S01E01", type: "episode", season: 1, episode: 1, ids: { tmdb: "901", imdb: "tt901" }, source: "emby" }, "watched");

  await sweep();
  const state = await repo.getPlaystateForMedia({ title: "Two Names - S01E01", type: "episode", season: 1, episode: 1, ids: { tmdb: "901", imdb: "tt901" } });
  assert.equal(state.state, "watched", "the older unwatch is not made the current state again");
  const oldRow = await repo.getWatchRecordByIdLight(old.id);
  const telemetry = parseDispatchTelemetry(oldRow);
  assert.equal(telemetry.settled, true);
  assert.equal(attempted(oldRow), false, "nothing was sent for the older unwatch");
  assert.equal(attempted(await repo.getWatchRecordByIdLight(newer.id)), true, "the newer watch is still sent");

  const before = oldRow.updated_at;
  await sweep();
  assert.equal((await repo.getWatchRecordByIdLight(old.id)).updated_at, before, "a settled row is not looked at again");
});

test("a newer row that did not reach the current state yet also replaces the older one", async () => {
  const old = await repo.insertWatchRecord(episode("Late State", { tmdb_id: "902" }, { sync_action: "unwatched", sync_dispatch_telemetry: sentTo("emby", "Marked Unwatched") }), { prefetch: false });
  const newer = await repo.insertWatchRecord(episode("Late State", { tmdb_id: "902" }, { watched_at: "2026-10-02T00:00:00.000Z", sync_dispatch_telemetry: "Dispatch status: pending" }), { prefetch: false });
  at(old.id, T1);
  at(newer.id, T1 + 10_000);
  await sweep();
  assert.equal(parseDispatchTelemetry(await repo.getWatchRecordByIdLight(old.id)).settled, true);
  assert.equal(attempted(await repo.getWatchRecordByIdLight(newer.id)), true);
});

test("an unwatch newer than the watch is still sent, also when an older play was imported after it", async () => {
  const unwatch = await repo.insertWatchRecord(episode("Still Unwatched", { tmdb_id: "903" }, { sync_action: "unwatched", sync_dispatch_telemetry: sentTo("emby", "Marked Unwatched") }), { prefetch: false });
  at(unwatch.id, T1);
  await repo.upsertPlaystateForMedia({ title: "Still Unwatched - S01E01", type: "episode", season: 1, episode: 1, ids: { tmdb: "903" }, source: "emby" }, "unwatched");
  await repo.batchInsertWatchRecords([episode("Still Unwatched", { tmdb_id: "903" }, { watched_at: "2020-01-01T00:00:00.000Z", source: "trakt_import" })], { prefetch: false });
  await sweep();
  assert.equal(attempted(await repo.getWatchRecordByIdLight(unwatch.id)), true);
});

test("a watch that a newer unwatch replaced is not sent", async () => {
  const watch = await repo.insertWatchRecord(episode("Unwatched Later", { tmdb_id: "904" }, { sync_dispatch_telemetry: "Dispatch status: pending" }), { prefetch: false });
  at(watch.id, T1);
  await repo.upsertPlaystateForMedia({ title: "Unwatched Later - S01E01", type: "episode", season: 1, episode: 1, ids: { tmdb: "904" }, source: "manual" }, "unwatched");
  await sweep();
  const row = await repo.getWatchRecordByIdLight(watch.id);
  assert.equal(parseDispatchTelemetry(row).settled, true);
  assert.equal(attempted(row), false);
});

test("a due tracker write intent for a superseded unwatch is cancelled and not sent", async () => {
  const conn = saveTrackerConnection({ provider: "trakt", clientId: "c1", accessToken: "a1", refreshToken: "r1", remoteUserId: "u1", accessTokenExpiresAt: Date.now() + 3600_000 });
  const old = await repo.insertWatchRecord(episode("Tracker Superseded", { tmdb_id: "905" }, { sync_action: "unwatched", sync_dispatch_telemetry: "Dispatch status: pending" }), { prefetch: false });
  at(old.id, T1);
  const media = { title: "Tracker Superseded - S01E01", type: "episode", show_title: "Tracker Superseded", season: 1, episode: 1, ids: { tmdb: "905" }, source: "emby", watched_at: "2026-10-01T00:00:00.000Z" };
  const created = createTrackerWriteIntent({ provider: "trakt", connection: conn, media, action: "unwatched", watchRecordId: old.id });
  db.prepare("UPDATE tracker_write_intents SET created_at = ?, due_at = ? WHERE id = ?").run(T1, T1, created.id);
  await repo.upsertPlaystateForMedia({ title: "Tracker Superseded - S01E01", type: "episode", season: 1, episode: 1, ids: { tmdb: "905" }, source: "emby" }, "watched");

  await sweep();
  const intent = db.prepare("SELECT status, attempts, last_error FROM tracker_write_intents WHERE id = ?").get(created.id);
  assert.equal(intent.status, "cancelled");
  assert.equal(intent.attempts, 0);
  assert.match(intent.last_error, /newer state/);
});
