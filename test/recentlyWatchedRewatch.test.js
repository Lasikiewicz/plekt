import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-recently-watched-rewatch-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const { rewatchShowKey } = await import("../server/src/utils/rewatchRunner.js");
const { selectTvPreviewRows } = await import("../server/src/utils/historyCacheState.js");

// Brothers has an active run; Other has no run at all.
const BROTHERS = { tvdb_id: "801", tmdb_id: "", imdb_id: "", title: "Brothers" };
const EPISODES = [
  { key: "ep:1:1", title: "Pilot", season: 1, episode: 1, ids: { tvdb: "b1" } },
  { key: "ep:1:2", title: "Second", season: 1, episode: 2, ids: { tvdb: "b2" } },
];

function startBrothersRun() {
  const withKey = { key: rewatchShowKey(BROTHERS), titleKey: "brothers", ids: { tvdb: BROTHERS.tvdb_id } };
  return rw.createRewatchRun({
    requestId: crypto.randomUUID(),
    show: withKey,
    scope: "show",
    episodes: EPISODES,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "conn-a", itemId: `item-${ep.key}` })),
  });
}

function resetState() {
  db.prepare("DELETE FROM rewatch_runs").run();
  db.prepare("DELETE FROM playback_progress").run();
}

// Preview rows as enrichment produces them: episode rows carrying series ids.
const at = (minutesAgo) => new Date(Date.UTC(2026, 11, 17, 12, 0, 0) - minutesAgo * 60_000).toISOString();
function brothersRow(id, episode, minutesAgo) {
  return {
    id, media_type: "episode", title: `Brothers - S01E0${episode}`, show_title: "Brothers",
    show_tvdb_id: "801", season: 1, episode, watched_at: at(minutesAgo),
  };
}
const otherRow = { id: "other-1", media_type: "episode", title: "Other - S01E01", show_title: "Other", show_tvdb_id: "902", season: 1, episode: 1, watched_at: at(500) };

const shows = (rows) => [...new Set(rows.map((row) => row.show_title))];

test("an active run with only pending episodes drops the show, even with an old history row", () => {
  resetState();
  startBrothersRun();
  const rows = [brothersRow("b-old", 1, 10), otherRow];
  const preview = selectTvPreviewRows(rows, 120);
  assert.deepEqual(shows(preview), ["Other"]);
});

test("a completed run episode brings the show back into the rail", () => {
  resetState();
  startBrothersRun();
  db.prepare("UPDATE rewatch_episodes SET status = 'completed', completed_at = ? WHERE episode_key = 'ep:1:1'").run(Date.now());
  const preview = selectTvPreviewRows([brothersRow("b-old", 1, 10), otherRow], 120);
  assert.deepEqual(shows(preview).sort(), ["Brothers", "Other"]);
});

// Up Next's partly-watched rule: position at or past the minimum resume position
// and progress short of the watched threshold (tuning.js).
const resumeAt = (key, { positionMs, progress, updatedAt }) => db.prepare(`INSERT INTO playback_progress
  (media_key, title, media_type, season, episode, position_ms, progress, updated_at)
  VALUES (?, 'Brothers - S01E02', 'episode', 1, 2, ?, ?, ?)`).run(key, positionMs, progress, updatedAt);

test("a part-watched run episode brings the show back, but progress from before the run does not", () => {
  resetState();
  resumeAt("before-run", { positionMs: 600_000, progress: 40, updatedAt: Date.now() - 60 * 60_000 });
  startBrothersRun();
  let preview = selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120);
  assert.deepEqual(shows(preview), [], "progress older than the run does not count");

  resumeAt("in-run", { positionMs: 600_000, progress: 40, updatedAt: Date.now() + 1000 });
  preview = selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120);
  assert.deepEqual(shows(preview), ["Brothers"]);
});

test("a run start below the partly-watched threshold does not bring the show back; at or above it does", () => {
  resetState();
  startBrothersRun();
  // Below the minimum resume position (tuning.js minResumePositionSec, 60 s).
  resumeAt("too-early", { positionMs: 30_000, progress: 2, updatedAt: Date.now() + 1000 });
  assert.deepEqual(shows(selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120)), [], "below the resume position");
  db.prepare("DELETE FROM playback_progress WHERE media_key = 'too-early'").run();

  // Inside the band: past the minimum position, short of the watched threshold.
  resumeAt("in-band", { positionMs: 600_000, progress: 50, updatedAt: Date.now() + 1000 });
  assert.deepEqual(shows(selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120)), ["Brothers"], "partly watched");
  db.prepare("DELETE FROM playback_progress WHERE media_key = 'in-band'").run();

  // At the watched threshold the episode is watched, not partly watched, so it
  // does not count as part-watched progress for the run.
  resumeAt("watched", { positionMs: 600_000, progress: 95, updatedAt: Date.now() + 1000 });
  assert.deepEqual(shows(selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120)), [], "at the watched threshold");
});

// User decision 18 December 2026: a run that cannot progress does not hide its show.
test("a run whose every pending episode is not in the library leaves the show in the rail; one available episode still hides it", () => {
  resetState();
  startBrothersRun();
  const notFound = db.prepare(`UPDATE rewatch_targets SET settlement = 'removed', progress_status = 'skipped', status = 'confirmed'
    WHERE episode_key = ?`);
  notFound.run("ep:1:1");
  assert.deepEqual(shows(selectTvPreviewRows([brothersRow("b-old", 1, 10), otherRow], 120)), ["Other"]);
  notFound.run("ep:1:2");
  assert.deepEqual(shows(selectTvPreviewRows([brothersRow("b-old", 1, 10), otherRow], 120)).sort(), ["Brothers", "Other"]);
});

test("a show with no run is unchanged", () => {
  resetState();
  const rows = [brothersRow("b-old", 1, 10), otherRow];
  const preview = selectTvPreviewRows(rows, 120);
  assert.deepEqual(preview.map((row) => row.id).sort(), ["b-old", "other-1"]);
});

test("a stopped or completed run no longer hides the show", () => {
  resetState();
  startBrothersRun();
  db.prepare("UPDATE rewatch_runs SET status = 'stopped', ended_at = ?").run(Date.now());
  const preview = selectTvPreviewRows([brothersRow("b-old", 1, 10)], 120);
  assert.deepEqual(shows(preview), ["Brothers"]);
});

// Now Playing sessions carry rewatch_active for the card banner while their show has an active run.
test("a Now Playing session of a show in an active run is flagged, others and ended runs are not", async () => {
  resetState();
  const { mergeNowPlayingSessions } = await import("../server/src/routes/nowPlayingSessions.js");
  const active = (title, ids) => ({ key: `k-${title}`, source: "jellyfin", title, mediaType: "episode", progress: 5, offsetMs: 60_000, durationMs: 1_800_000, season: 1, episode: 2, ids, updatedAt: 1 });
  const rows = [active("Brothers - S01E02", { tvdb: "801" }), active("Other - S01E02", { tvdb: "902" })];
  const flagged = () => mergeNowPlayingSessions([], rows).filter((session) => session.rewatch_active === true).map((session) => session.title);
  assert.deepEqual(flagged(), []);
  startBrothersRun();
  assert.deepEqual(flagged(), ["Brothers - S01E02"]);
  db.prepare("UPDATE rewatch_runs SET status = 'stopped', ended_at = ?").run(Date.now());
  assert.deepEqual(flagged(), []);
});

// Run start and stop must refresh the cached rail with no other history write.
test("starting and stopping a run changes the cached Recently watched preview without a history write", async () => {
  resetState();
  const repo = await import("../server/src/utils/dataRepo.js");
  repo.insertWatchRecordSync({
    title: "Brothers - S01E01", show_title: "Brothers", media_type: "episode", tmdb_id: "brothers-s01e01",
    season: 1, episode: 1, source: "plex", watched_at: new Date().toISOString(), sync_dispatch_telemetry: "Dispatch status: success",
  });
  const brothersRows = async () => (await repo.queryWatchHistoryPreview({ limit: 120 })).filter((row) => /^Brothers/.test(row.title || ""));

  assert.equal((await brothersRows()).length, 1, "no run: the show is in the rail");
  const run = startBrothersRun();
  assert.equal((await brothersRows()).length, 0, "run start: pending-only show leaves the rail at once");
  rw.stopRewatchRun(run.run.id);
  assert.equal((await brothersRows()).length, 1, "run stop: the show returns at once");
});
