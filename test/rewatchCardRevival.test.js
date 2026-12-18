import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-revival-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const { rewatchShowKey } = await import("../server/src/utils/rewatchRunner.js");
const { dismissRewatchLaneCard } = await import("../server/src/utils/upNextActiveRewatch.js");
const { createUpNextDismissalFilter, listUpNextDismissals } = await import("../server/src/utils/upNextDismissals.js");
const { guardPlaybackProgressAgainstDismissal } = await import("../server/src/utils/upNextRemovalPropagation.js");

// Decision 31: real playback of a hidden rewatch episode brings its card back.
// The run-scoped hide keeps the run's other episodes hidden until then.
const SHOW = { tvdb_id: "700", tmdb_id: "", imdb_id: "", title: "Revival Show" };
const EPISODES = [
  { key: "ep:1:1", title: "S1E1", season: 1, episode: 1, ids: { tvdb: "b1" } },
  { key: "ep:1:2", title: "S1E2", season: 1, episode: 2, ids: { tvdb: "b2" } },
];

function startRun() {
  const withKey = { key: rewatchShowKey(SHOW), titleKey: "revival-show", ids: { tvdb: SHOW.tvdb_id } };
  return rw.createRewatchRun({
    requestId: crypto.randomUUID(),
    show: withKey,
    scope: "show",
    episodes: EPISODES,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "conn-a", itemId: `item-${ep.key}` })),
  });
}

function resetAll() {
  db.prepare("DELETE FROM rewatch_runs").run();
  db.prepare("DELETE FROM up_next_dismissals").run();
}

// The rewatch card as Up Next emits it (lane and run id are set by upNextActiveRewatch.js).
function rewatchCard(runId, season, episode) {
  return {
    media_type: "episode", queue_kind: "next_up", show_title: SHOW.title, show_tvdb_id: SHOW.tvdb_id,
    title: `S${season}E${episode}`, season, episode, media_key: `revival-show-s${season}e${episode}`,
    up_next_lane: "rewatch", rewatch_run_id: runId,
  };
}

// A playback item as the playback paths hand it to the guard.
function playback(season, episode, extra = {}) {
  return {
    media_type: "episode", show_title: SHOW.title, show_tvdb_id: SHOW.tvdb_id,
    title: `S${season}E${episode}`, season, episode, media_key: `revival-show-s${season}e${episode}`, ...extra,
  };
}

async function hide(runId, season, episode) {
  const out = await dismissRewatchLaneCard({ ...rewatchCard(runId, season, episode), dismissal_scope: "rewatch" }, { refresh: false });
  assert.equal(out.status, 200);
}

const rewatchRows = () => listUpNextDismissals().filter((row) => row.dismissal_scope === "rewatch");
const hiddenNow = (runId, season, episode) => createUpNextDismissalFilter().isDismissed(rewatchCard(runId, season, episode));

test("genuine playback of the hidden rewatch episode brings its card back", async () => {
  resetAll();
  const { run } = startRun();
  await hide(run.id, 1, 1);
  assert.equal(hiddenNow(run.id, 1, 1), true, "hidden before playback");

  const later = Date.now() + 60000;
  const out = guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "plex", source_connection_id: "conn-a" }), { sourceUpdatedAt: later, hasRealProgress: true });
  assert.equal(out.allowed, true);
  assert.equal(rewatchRows().length, 0, "the run-scoped hide row is retired");
  assert.equal(hiddenNow(run.id, 1, 1), false, "the card is back");
});

test("the run-scoped hide keeps the other episodes hidden until the hidden one is played", async () => {
  resetAll();
  const { run } = startRun();
  await hide(run.id, 1, 1);
  guardPlaybackProgressAgainstDismissal(playback(1, 2, { source: "plex", source_connection_id: "conn-a" }), { sourceUpdatedAt: Date.now() + 60000, hasRealProgress: true });
  assert.equal(rewatchRows().length, 1, "playing another episode does not revive the hidden card");
  assert.equal(hiddenNow(run.id, 1, 2), true, "the run still hides its other rewatch cards");
});

test("playback before the hide, played flags and Plekt manual marks do not revive it", async () => {
  resetAll();
  const { run } = startRun();
  await hide(run.id, 1, 1);
  const later = Date.now() + 60000;
  const before = Date.now() - 60000;
  guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "plex", source_connection_id: "conn-a" }), { sourceUpdatedAt: before, hasRealProgress: true });
  guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "plex", source_connection_id: "conn-a", playedFlagOnly: true }), { sourceUpdatedAt: later, hasRealProgress: true });
  guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "manual" }), { sourceUpdatedAt: later, hasRealProgress: true });
  guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "emby", source_connection_id: "conn-b", played_flag: true }), { sourceUpdatedAt: later, hasRealProgress: true });
  guardPlaybackProgressAgainstDismissal(playback(1, 1, { source: "plex", source_connection_id: "conn-a" }), { sourceUpdatedAt: later, hasRealProgress: false });
  assert.equal(rewatchRows().length, 1, "no revival from any of these");
  assert.equal(hiddenNow(run.id, 1, 1), true);
});

test("a restore echo does not revive the card; a play after its echo window does", async () => {
  resetAll();
  const { run } = startRun();
  await hide(run.id, 1, 1);
  rw.stopRewatchRun(run.id, { now: Date.now() });
  // Stop moved this target to restore; the restore confirmed with an echo window (as in upNextActiveRewatch tests).
  const echoUntil = Date.now() + 10 * 60000;
  db.prepare(`UPDATE rewatch_targets SET baseline = 'watched', original_watched = 1, operation = 'restore', desired_state = 'watched',
      status = 'confirmed', settlement = NULL, echo_expires_at = ?, updated_at = ? WHERE run_id = ? AND episode_key = 'ep:1:1'`).run(echoUntil, Date.now(), run.id);

  const echo = playback(1, 1, { source: "plex", source_connection_id: "conn-a" });
  guardPlaybackProgressAgainstDismissal(echo, { sourceUpdatedAt: Date.now() + 1000, hasRealProgress: true });
  assert.equal(rewatchRows().length, 1, "Plex shows the restore time as last viewed, so it is not playback");

  guardPlaybackProgressAgainstDismissal(echo, { sourceUpdatedAt: echoUntil + 60000, hasRealProgress: true });
  assert.equal(rewatchRows().length, 0, "a genuine play after the echo window revives the card");
  assert.equal(hiddenNow(run.id, 1, 1), false);
});

// Live finding (18 December 2026): the kept "watched" playstate and the rewatch shield stop a partial
// rewatch play before the dismissal guard runs, so the card never came back after real playback.
test("a partial rewatch play of the hidden episode brings its card back even though the kept watch blocks the resume write", async () => {
  resetAll();
  const { run } = startRun();
  await hide(run.id, 1, 1);
  const { tryNewestWinsPartial } = await import("../server/src/utils/resumeNewestWinsDeps.js");
  const playstate = { state: "watched", updated_at: Date.now() - 3600000 };
  const stopped = (extra = {}) => playback(1, 1, {
    type: "episode", source: "jellyfin", source_connection_id: "conn-a", phase: "stopped",
    positionMs: 158000, offsetMs: 158000, durationMs: 2057000, updatedAt: Date.now() + 60000, ...extra,
  });

  const flag = await tryNewestWinsPartial({ media: stopped({ playedFlagOnly: true }), playstate, config: {}, loopStore: null });
  assert.equal(flag.applied, false);
  assert.equal(rewatchRows().length, 1, "a played flag does not revive it");

  const out = await tryNewestWinsPartial({ media: stopped(), playstate, config: {}, loopStore: null });
  assert.equal(out.applied, false, "the kept watch is still protected");
  assert.equal(out.reason, "rewatch_protected");
  assert.equal(rewatchRows().length, 0, "the hide row is retired by the real play");
  assert.equal(hiddenNow(run.id, 1, 1), false, "the card is back");
});
