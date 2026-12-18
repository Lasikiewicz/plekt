// Show rewatch Decision 29: Show Detail "Mark watched (rewatch)" on a pending
// episode goes through manualRewatchInsert and the Decision 15 date rule.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-markwatched-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const shield = await import("../server/src/utils/rewatchShield.js");
const { markRewatchEpisodeWatched } = await import("../server/src/routes/rewatch.js");

// Rewatch card markers stay static: no animation on the rewatch badge or cue (the Now Playing banner keeps its sheen).
test("rewatch card markers declare no animation", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  for (const selector of [".rewatch-badge {", ".up-next-cue--rewatch {", ".rewatch-status-text {", ".rewatch-text-action {"]) {
    const at = styles.indexOf(`\n${selector}`);
    assert.ok(at >= 0, `${selector} rule is present`);
    const block = styles.slice(at, styles.indexOf("}", at));
    assert.doesNotMatch(block, /animation/, `${selector} must not animate`);
  }
  assert.match(styles, /\.stream-indicator:not\(\.is-paused\)::after \{[^}]*animation: now-playing-live-sheen/);
});

const SHOW = { key: "show:tvdb:100", title: "Test Show", titleKey: shield.rewatchShowTitleKey("Test Show"), ids: { tvdb: "100", tmdb: "200" } };
const EPISODES = [1, 2].map((n) => ({ key: `ep:1:${n}`, title: `Test Show - S01E0${n}`, season: 1, episode: n }));
const offline = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
const MIN = 60_000;
const sent = [];
const deps = {
  loadConfig: async () => offline,
  loopStore: () => ({ get: async () => null, put: async () => {}, delete: async () => {} }),
  send: async (media) => { sent.push(media); return { status: "success", targetStates: [{ target: "plex", status: "success" }] }; },
};
const episodeRow = (runId, n) => db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? AND episode_key = ?").get(runId, `ep:1:${n}`);
const watchRows = (n) => db.prepare("SELECT * FROM watch_history WHERE season = 1 AND episode = ? AND sync_action = 'watched'").all(n);

test.beforeEach(() => {
  for (const table of ["rewatch_runs", "manual_watch_reviews", "tracker_write_intents", "watch_history", "playstate", "playback_progress"]) db.prepare(`DELETE FROM ${table}`).run();
  sent.length = 0;
});

function startRun(startedAt = Date.now() - 60 * MIN) {
  const { run } = rw.createRewatchRun({
    requestId: crypto.randomUUID(), show: SHOW, scope: "show", episodes: EPISODES, now: startedAt,
    targets: EPISODES.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "plex-a", itemId: `rk-${ep.episode}` })),
  });
  return run;
}

test("marks a pending episode watched: a new play row, the episode completes and the play propagates", async () => {
  const run = startRun();
  const { body } = await markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:1" }, deps);
  assert.equal(body.ok, true);
  assert.equal(episodeRow(run.id, 1).status, "completed");
  assert.equal(episodeRow(run.id, 1).watch_ref, body.id);
  assert.equal(watchRows(1).length, 1);
  assert.equal(episodeRow(run.id, 2).status, "pending", "other episodes stay pending");
  assert.equal(sent.length, 1, "the play is dispatched once after commit");
  assert.equal(sent[0].rewatchRunId, run.id, "the play is marked as a rewatch play, so Trakt only adds it");
  await assert.rejects(markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:1" }, deps), (error) => error.status === 409 && error.code === "REWATCH_EPISODE_NOT_PENDING");
});

test("Decision 15: a chosen date before the run started is refused and the episode stays pending", async () => {
  const startedAt = Date.now() - 60 * MIN;
  const run = startRun(startedAt);
  await assert.rejects(
    markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:1", watchedAt: new Date(startedAt - MIN).toISOString() }, deps),
    (error) => error.status === 409 && error.code === "REWATCH_DATE_BEFORE_START",
  );
  assert.equal(episodeRow(run.id, 1).status, "pending");
  assert.equal(watchRows(1).length, 0);
  assert.equal(sent.length, 0);
  const { body } = await markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:1", watchedAt: new Date(startedAt + MIN).toISOString() }, deps);
  assert.equal(body.ok, true, "a date after Start is accepted");
});

test("rejects a stopped run, an unknown run or episode, and missing fields", async () => {
  const run = startRun();
  await assert.rejects(markRewatchEpisodeWatched({ runId: run.id }, deps), (error) => error.status === 400);
  await assert.rejects(markRewatchEpisodeWatched({ runId: "nope", episodeKey: "ep:1:1" }, deps), (error) => error.status === 404);
  await assert.rejects(markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:9:9" }, deps), (error) => error.status === 404);
  await assert.rejects(markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:1", watchedAt: "not a date" }, deps), (error) => error.status === 400);
  rw.stopRewatchRun(run.id, { now: Date.now() });
  await assert.rejects(markRewatchEpisodeWatched({ runId: run.id, episodeKey: "ep:1:2" }, deps), (error) => error.status === 409 && error.code === "REWATCH_NOT_ACTIVE");
  assert.equal(watchRows(2).length, 0);
});
