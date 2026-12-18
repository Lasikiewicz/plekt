// Show rewatch: part-watched resume positions, and skipping a server that
// cleanly does not have the show or episode.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-resume-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const rw = await import("../server/src/utils/rewatchState.js");
const runner = await import("../server/src/utils/rewatchRunner.js");
const resume = await import("../server/src/utils/rewatchResume.js");
const { activeRewatchCandidate } = await import("../server/src/utils/upNextActiveRewatch.js");

const SHOW = {
  title: "Test Show", tvdb_id: "100", tmdb_id: "200", imdb_id: "tt100",
  episodes: [1, 2, 3].map((episode) => ({ media_key: `ep:1:${episode}`, season: 1, episode, title: `Test Show - S01E0${episode}` })),
};
const CONFIG = {
  connections: {
    "conn-emby": { connectionId: "conn-emby", provider: "emby", baseUrl: "http://10.0.0.2:8096", apiKey: "k", userId: "u", serverId: "srv-emby", serverName: "Emby" },
    "conn-jelly": { connectionId: "conn-jelly", provider: "jellyfin", baseUrl: "http://10.0.0.3:8096", apiKey: "k", userId: "j", serverId: "srv-jelly", serverName: "Jellyfin" },
  },
};
const success = () => ({ status: "success", targetStates: [{ status: "success" }], results: [{ status: "fulfilled", value: {} }] });
const has = (...coords) => ({ found: true, conclusive: true, episodes: new Map(coords.map((key) => [key, { watched: true, itemId: `item-${key}` }])) });

async function start({ emby = has("1:1", "1:2", "1:3"), jellyfin = has("1:1", "1:2", "1:3"), connections = ["conn-emby", "conn-jelly"] } = {}) {
  db.prepare("DELETE FROM rewatch_runs").run();
  db.prepare("DELETE FROM playback_progress").run();
  runner.__resetRewatchRecovery();
  const writes = [];
  const reader = (result) => async () => { if (result instanceof Error) throw result; return result; };
  const deps = {
    loadConfig: async () => CONFIG, loadShow: async () => structuredClone(SHOW),
    readers: { emby: reader(emby), jellyfin: reader(jellyfin) },
    dispatchUnplayed: async (media) => { writes.push(media.syncTargetConnections[0].connectionId); return success(); },
    dispatchWatched: async () => success(), appendHistory: async () => {}, liveSessions: async () => ({ sessions: [] }),
    loopStore: () => ({ get: async () => null, put: async () => {}, delete: async () => {} }),
  };
  const result = await runner.startRewatch({ show: { title: "Test Show" }, scope: "show", requestId: crypto.randomUUID(), targetConnectionIds: connections }, deps);
  await result.work;
  return { runId: result.body.runId, run: rw.getRewatchRun(result.body.runId), writes, deps };
}

const media = (episode, updatedAt, extra = {}) => ({
  type: "episode", source: "jellyfin", title: `Test Show - S01E0${episode}`, showTitle: "Test Show",
  ids: { tvdb: "100", tmdb: "200", imdb: "tt100" }, season: 1, episode, positionMs: 600_000, durationMs: 1_800_000, progress: 33, updatedAt, ...extra,
});
const watched = { state: "watched", updated_at: 1 };
const storeProgress = (episode, updatedAt) => repo.upsertPlaybackProgress(repo.mediaToPlaybackProgressRecord(media(episode, updatedAt), "jellyfin"));
const stored = () => db.prepare("SELECT media_key, updated_at FROM playback_progress").all();
const summaryStates = (runId) => runner.rewatchRunSummary(rw.getRewatchRun(runId)).connections.map((c) => [c.connectionId, c.states]);

test("a position from after the start is not blocked by the kept watch; an earlier one still is", async () => {
  const { run } = await start();
  const after = run.started_at + 1000;
  assert.equal(resume.rewatchResumeBlockReason(media(1, after), watched, after), "");
  assert.equal(resume.rewatchResumeBlockReason(media(1, run.started_at - 1), watched, run.started_at - 1), "item is watched");
  assert.equal(resume.rewatchResumeBlockReason(media(1, 0), watched, 0), "item is watched");
  assert.equal(resume.rewatchResumeBlockReason(media(9, after), watched, after), "item is watched", "not an episode of the run");
  assert.equal(resume.rewatchResumeBlockReason(media(1, after), { state: "unwatched", updated_at: after + 1 }, after), "item is unwatched", "other rules stay");
});

test("a rewatch position goes to the selected apps only", async () => {
  const { run } = await start({ connections: ["conn-emby"] });
  const targets = [{ target: "emby", connectionId: "conn-emby" }, { target: "jellyfin", connectionId: "conn-jelly" }];
  assert.deepEqual(resume.rewatchResumeTargets(media(1, run.started_at + 1000), targets).map((t) => t.connectionId), ["conn-emby"]);
  assert.equal(resume.rewatchResumeTargets(media(1, run.started_at - 1000), targets).length, 2, "an ordinary position is not narrowed");
});

test("the rewatch card moves to the part-watched pending episode, most recent first", async () => {
  const { run } = await start();
  const pick = () => activeRewatchCandidate({ title: "Test Show", tvdb_id: "100", tmdb_id: "200", imdb_id: "tt100" }, {
    seasonEpisodes: () => [1, 2, 3].map((n) => ({ episode_number: n, air_date: "2020-01-01" })),
    resolve: async (season, episode) => ({ season, episode: episode.episode_number }),
    released: () => true,
  });
  assert.equal((await pick()).episode.episode, 1);
  await storeProgress(2, run.started_at + 1000);
  await storeProgress(3, run.started_at + 2000);
  assert.equal((await pick()).episode.episode, 3);
  await storeProgress(2, run.started_at + 3000);
  assert.equal((await pick()).episode.episode, 2);
});

test("Stop removes the run's positions and leaves older ones", async () => {
  const { runId, run, deps } = await start();
  await storeProgress(2, run.started_at + 1000);
  await storeProgress(3, run.started_at - 5000);
  const result = await runner.stopRewatch({ runId }, deps);
  await result.work;
  assert.deepEqual(stored().map((row) => row.updated_at), [run.started_at - 5000]);
});

test("a server that cleanly lacks the show is skipped: no write, no block on a new start", async () => {
  const { runId, writes, deps } = await start({ jellyfin: { found: false, conclusive: true, episodes: new Map() } });
  assert.deepEqual([...new Set(writes)], ["conn-emby"]);
  assert.deepEqual(Object.fromEntries(summaryStates(runId))["conn-jelly"], { not_found: 3 });
  const summary = runner.rewatchRunSummary(rw.getRewatchRun(runId));
  assert.equal(summary.retryTargetIds.length, 0);
  assert.equal(summary.outstandingTargetIds.length, 3);
  const stop = await runner.stopRewatch({ runId }, deps);
  await stop.work;
  assert.equal(runner.rewatchRunSummary(rw.getRewatchRun(runId)), null, "nothing left unresolved");
});

test("one missing episode is skipped on its own", async () => {
  const { runId, writes } = await start({ jellyfin: has("1:1", "1:2") });
  assert.equal(writes.filter((id) => id === "conn-jelly").length, 2);
  assert.deepEqual(Object.fromEntries(summaryStates(runId))["conn-jelly"], { reset: 2, not_found: 1 });
});

test("when no server has the show the run is not stuck in setup", async () => {
  const absent = { found: false, conclusive: true, episodes: new Map() };
  const { runId, writes } = await start({ emby: absent, jellyfin: absent });
  assert.equal(writes.length, 0);
  assert.equal(runner.rewatchRunSummary(rw.getRewatchRun(runId)).setupPending, false);
});

test("lookup errors, unclear lookups and another episode order stay unknown and protected", async () => {
  for (const jellyfin of [new Error("connect ECONNREFUSED"), { found: false, conclusive: false, episodes: new Map() }]) {
    const { runId } = await start({ jellyfin });
    assert.deepEqual(Object.fromEntries(summaryStates(runId))["conn-jelly"], { unknown: 3 });
  }
  db.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)").run("episode-order:v1:100", JSON.stringify({ order: "dvd" }));
  const { runId } = await start({ jellyfin: has("1:1") });
  assert.deepEqual(Object.fromEntries(summaryStates(runId))["conn-jelly"], { reset: 1, unknown: 2 });
});

test("Clear on a rewatch resume card removes the position only", async () => {
  const { runId, run, deps, writes } = await start();
  await storeProgress(2, run.started_at + 1000);
  const before = writes.length;
  const historyBefore = db.prepare("SELECT COUNT(*) AS c FROM watch_history").get().c;
  const result = await runner.clearRewatchPosition(media(2, 0), null, deps);
  assert.equal(result.status, "success");
  assert.deepEqual(writes.slice(before).sort(), ["conn-emby", "conn-jelly"]);
  assert.equal(stored().length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM watch_history").get().c, historyBefore);
  assert.equal(rw.getRewatchRun(runId).status, "active");
  assert.equal(runner.rewatchRunSummary(rw.getRewatchRun(runId)).pending, 3, "the episode stays in the rewatch");
  assert.equal(await runner.clearRewatchPosition(media(9, 0), null, deps), null, "other items take the normal path");
});

test("maintenance recovers a partial library without resetting newer plays or resume positions", async () => {
  db.prepare("DELETE FROM settings WHERE id=?").run("episode-order:v1:100");
  const { deps, writes, run, runId } = await start({ emby: has("1:1"), jellyfin: has("1:1") });
  const restored = has("1:1", "1:2", "1:3");
  restored.episodes.get("1:2").watchedAt = new Date(run.started_at - 10000).toISOString();
  restored.episodes.get("1:3").watchedAt = new Date(run.started_at + 10000).toISOString();
  deps.readers.emby = async () => restored;
  const resumed = structuredClone(restored);
  resumed.episodes.get("1:2").resumeMs = 60000;
  deps.readers.jellyfin = async () => resumed;
  deps.now = () => run.started_at + 600000;
  writes.length = 0;
  await runner.runRewatchMaintenance(deps);
  assert.deepEqual(writes, ["conn-emby"]);
  const target = rw.listRewatchTargets(runId).find((row) => row.provider === "emby" && row.episode_key === "ep:1:2");
  assert.equal(target.original_watched, 1);
  assert.equal(target.settlement, null);
  await runner.runRewatchMaintenance(deps);
  assert.equal(writes.length, 1);
});
