import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-upnext-rewatch-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const { rewatchShowKey } = await import("../server/src/utils/rewatchRunner.js");
const { activeRewatchCandidate, automaticRewatchSuppressed, pendingRewatchEpisodes } = await import("../server/src/utils/upNextActiveRewatch.js");
const { automaticRewatchEpisode, rewatchPosition, withUpNextLanes } = await import("../server/src/utils/upNextRewatch.js");
const { automaticRewatchAfterRun, dismissRewatchLaneCard } = await import("../server/src/utils/upNextActiveRewatch.js");
const { createUpNextDismissalFilter, evaluatePlaybackAgainstDismissal, listUpNextDismissals } = await import("../server/src/utils/upNextDismissals.js");
const { mergeUpNextCandidates } = await import("../server/src/utils/upNextIdentity.js");

// Show identity as the rest of Plekt sees it (rewatchShowKey reads these fields).
const SHOW = { tvdb_id: "700", tmdb_id: "", imdb_id: "", title: "Lane Show" };
const EPISODES = [
  { key: "ep:0:1", title: "Special", season: 0, episode: 1, ids: { tvdb: "a0" } },
  { key: "ep:1:1", title: "S1E1", season: 1, episode: 1, ids: { tvdb: "a1" } },
  { key: "ep:1:2", title: "S1E2", season: 1, episode: 2, ids: { tvdb: "a2" } },
  { key: "ep:2:1", title: "S2E1", season: 2, episode: 1, ids: { tvdb: "a3" } },
];

function startRun({ episodes = EPISODES, show = SHOW } = {}) {
  const key = rewatchShowKey(show);
  const withKey = { key, titleKey: "lane-show", ids: { tvdb: show.tvdb_id } };
  return rw.createRewatchRun({
    requestId: crypto.randomUUID(),
    show: withKey,
    scope: "show",
    episodes,
    targets: episodes.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "conn-a", itemId: `item-${ep.key}` })),
  });
}

function resetRuns() {
  db.prepare("DELETE FROM rewatch_runs").run();
}

// TMDB-shaped season rows, keyed by season number, as readSeason returns them.
const seasons = {
  1: [
    { episode_number: 1, air_date: "2026-01-01" },
    { episode_number: 2, air_date: "2026-01-08" },
  ],
  2: [{ episode_number: 1, air_date: "2026-02-01" }],
};
const seasonEpisodes = (season) => seasons[season] || [];
const released = (airDate) => Boolean(airDate) && airDate <= "2026-12-16";

test("no active run: no suppression and no pending episodes", () => {
  resetRuns();
  assert.equal(automaticRewatchSuppressed(SHOW), false);
  assert.deepEqual(pendingRewatchEpisodes(SHOW).episodes, []);
});

test("an active run suppresses the automatic card and lists pending non-special episodes in order", () => {
  resetRuns();
  startRun();
  assert.equal(automaticRewatchSuppressed(SHOW), true);
  const { episodes } = pendingRewatchEpisodes(SHOW);
  assert.deepEqual(episodes.map((ep) => ep.episode_key), ["ep:1:1", "ep:1:2", "ep:2:1"], "Season 0 is never in Up Next (Decision 28)");
});

test("completed episodes drop out of the lane while the run keeps its total", () => {
  resetRuns();
  const { run } = startRun();
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:1", watchRef: "w1" });
  const { episodes } = pendingRewatchEpisodes(SHOW);
  assert.deepEqual(episodes.map((ep) => ep.episode_key), ["ep:1:2", "ep:2:1"]);
  assert.equal(db.prepare("SELECT original_episode_count AS n FROM rewatch_runs WHERE id = ?").get(run.id).n, 4);
});

test("the earliest released, available episode becomes the rewatch card", async () => {
  resetRuns();
  startRun();
  const result = await activeRewatchCandidate(SHOW, { seasonEpisodes, released, resolve: async (season, tmdb) => ({ title: `S${season}E${tmdb.episode_number}`, season, episode: tmdb.episode_number }) });
  assert.equal(result.card.up_next_lane, "rewatch");
  assert.equal(result.card.title, "S1E1");
  assert.equal(typeof result.card.rewatch_run_id, "string");
});

test("unavailable episodes are skipped, not treated as complete", async () => {
  resetRuns();
  startRun();
  const result = await activeRewatchCandidate(SHOW, {
    seasonEpisodes, released,
    resolve: async (season, tmdb) => (season === 1 && tmdb.episode_number === 1 ? null : { season, episode: tmdb.episode_number }),
  });
  assert.equal(result.episode.episode_key, "ep:1:2");
  assert.equal(result.card.up_next_lane, "rewatch");
});

test("unreleased episodes are skipped", async () => {
  resetRuns();
  startRun({ episodes: [EPISODES[1], EPISODES[3]] });
  const future = { 1: [{ episode_number: 1, air_date: "2027-01-01" }], 2: [{ episode_number: 1, air_date: "2026-02-01" }] };
  const result = await activeRewatchCandidate(SHOW, {
    seasonEpisodes: (season) => future[season] || [], released,
    resolve: async (season, tmdb) => ({ season, episode: tmdb.episode_number }),
  });
  assert.equal(result.episode.episode_key, "ep:2:1");
});

test("a partly watched episode is reported as covered, so the caller keeps the lane marker", async () => {
  resetRuns();
  startRun();
  const result = await activeRewatchCandidate(SHOW, {
    seasonEpisodes, released,
    resolve: async (season, tmdb) => (season === 1 && tmdb.episode_number === 1 ? { covered: { title: "resume" } } : { season }),
  });
  assert.deepEqual(result.covered, { title: "resume", up_next_lane: "rewatch", rewatch_run_id: result.run.id });
  assert.equal(result.card, undefined);
});

test("no card when no run is active", async () => {
  resetRuns();
  assert.equal(await activeRewatchCandidate(SHOW, { seasonEpisodes, released, resolve: async () => ({}) }), null);
});

test("the automatic rewatch position is unchanged when no run is involved", () => {
  const rows = [{ season: 1, episode: 1 }];
  const rewatch = rewatchPosition(rows);
  const none = automaticRewatchEpisode(null, { watched: new Set(), released });
  assert.deepEqual(none, { rewatchTarget: null, rewatchEpisode: null });
  assert.ok(rewatch === null || typeof rewatch === "object");
});


// ---- Dismissal, dual cards, advancing and suppression after the run ----------

const resolveCard = async (season, tmdb) => ({ ...card(season, tmdb.episode_number) });
function card(season, episode, extra = {}) {
  return {
    media_type: "episode", queue_kind: "next_up", show_title: SHOW.title, show_tvdb_id: SHOW.tvdb_id,
    title: `S${season}E${episode}`, season, episode, media_key: `lane-show-s${season}e${episode}`, ...extra,
  };
}
const sameEpisode = (left, right) => Number(left.season) === Number(right.season) && Number(left.episode) === Number(right.episode);

function resetAll() {
  resetRuns();
  db.prepare("DELETE FROM up_next_dismissals").run();
  db.prepare("DELETE FROM watch_history").run();
}

function insertWatch({ id, season, episode, watchedAt, source = "plex", connectionId = "" }) {
  db.prepare(`INSERT INTO watch_history (id, title, media_type, watched_at, source, tvdb_id, season, episode, sync_action, show_title, source_connection_id, created_at, updated_at)
    VALUES (?, ?, 'episode', ?, ?, ?, ?, ?, 'watched', ?, ?, ?, ?)`)
    .run(id, SHOW.title, watchedAt, source, SHOW.tvdb_id, season, episode, SHOW.title, connectionId, Date.now(), Date.now());
}

async function runCard() {
  return activeRewatchCandidate(SHOW, { seasonEpisodes, released, resolve: resolveCard });
}

test("dismissing the rewatch card hides only that run's card, persists, and touches nothing else", async () => {
  resetAll();
  const { run } = startRun();
  insertWatch({ id: "h1", season: 1, episode: 1, watchedAt: "2026-01-02T00:00:00.000Z" });
  const historyBefore = db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n;
  const rewatchCard = (await runCard()).card;
  const newCard = card(3, 1, { up_next_lane: "new" });

  const out = await dismissRewatchLaneCard({ ...rewatchCard, dismissal_scope: "rewatch" }, { refresh: false });
  assert.equal(out.status, 200);
  assert.equal(out.body.clearedResume, false);
  assert.deepEqual(out.body.providerDismissals, []);

  const [row] = listUpNextDismissals();
  assert.equal(row.dismissal_scope, "rewatch");
  assert.deepEqual(row.aliases, [`rewatch-run:${run.id.toLowerCase()}`], "keyed by the run id only");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM up_next_removal_jobs").get().n, 0, "no removal propagation job");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, historyBefore, "watch_history untouched");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rewatch_episodes WHERE run_id = ? AND status = 'pending'").get(run.id).n, 4, "the run keeps going");

  // A fresh filter rereads the table: the dismissal persists.
  const filter = createUpNextDismissalFilter();
  assert.equal(filter.isDismissed(rewatchCard), true);
  assert.equal(filter.isDismissed(newCard), false, "companion new card stays");
  assert.equal(filter.isDismissed(card(1, 1)), false, "the same episode without the run lane is not hidden");
  assert.equal(evaluatePlaybackAgainstDismissal(newCard).dismissed, false);
  assert.equal(evaluatePlaybackAgainstDismissal(card(1, 1)).dismissed, false, "no coordinate fallback for a rewatch dismissal");
  assert.equal(evaluatePlaybackAgainstDismissal(rewatchCard).dismissed, true);

  // The next card of the same run stays hidden too, since the key is the run.
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:1", watchRef: "w1" });
  const next = (await runCard()).card;
  assert.equal(next.title, "S1E2");
  assert.equal(createUpNextDismissalFilter().isDismissed(next), true);
});

test("a later run for the same show shows its card again", async () => {
  resetAll();
  const first = startRun().run;
  await dismissRewatchLaneCard({ ...(await runCard()).card, dismissal_scope: "rewatch" }, { refresh: false });
  rw.stopRewatchRun(first.id);
  const second = startRun().run;
  assert.notEqual(second.id, first.id);
  const secondCard = (await runCard()).card;
  assert.equal(secondCard.rewatch_run_id, second.id);
  assert.equal(createUpNextDismissalFilter().isDismissed(secondCard), false);
});

test("dismissal is refused for a missing or ended run", async () => {
  resetAll();
  const { run } = startRun();
  assert.equal((await dismissRewatchLaneCard({ dismissal_scope: "rewatch" }, { refresh: false })).status, 400);
  rw.stopRewatchRun(run.id);
  const ended = await dismissRewatchLaneCard({ ...card(1, 1), up_next_lane: "rewatch", rewatch_run_id: run.id }, { refresh: false });
  assert.equal(ended.status, 409);
  assert.equal(listUpNextDismissals().length, 0);
});

test("the Up Next Remove route sends a rewatch dismissal to the Plekt-only path before any unwatch or app removal", () => {
  const source = fs.readFileSync(new URL("../server/src/routes/progressSync.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("export async function handleUpNextRemove"));
  const branch = handler.indexOf('body.dismissal_scope === "rewatch"');
  assert.ok(branch > 0);
  assert.ok(branch < handler.indexOf("applyManualUnwatch("), "before applyManualUnwatch");
  assert.ok(branch < handler.indexOf("hideUpNextAcrossProviders("), "before removal propagation");
  assert.match(handler.slice(branch, handler.indexOf("\n", branch)), /return dismissRewatchLaneCard\(/);
});

test("dual cards: rewatch and new lanes survive the merge, and dismissing the rewatch card keeps the new card", async () => {
  resetAll();
  startRun();
  const rewatchCard = (await runCard()).card;
  const newLane = card(3, 1, { up_next_lane: "new" });
  // Provider rows for the same episodes arrive without lanes; the lane and run id are copied on.
  const merged = withUpNextLanes(mergeUpNextCandidates([card(1, 1, { source: "plex" }), card(3, 1, { source: "emby" })]), [rewatchCard, newLane], sameEpisode);
  const rewatchItem = merged.find((item) => item.season === 1);
  const newItem = merged.find((item) => item.season === 3);
  assert.equal(rewatchItem.up_next_lane, "rewatch");
  assert.equal(rewatchItem.rewatch_run_id, rewatchCard.rewatch_run_id);
  assert.equal(newItem.up_next_lane, "new");
  assert.equal(newItem.rewatch_run_id, undefined);
  // A second merge (publicUpNextItems merges again) keeps the run id.
  assert.equal(mergeUpNextCandidates([rewatchItem]).find((item) => item.season === 1).rewatch_run_id, rewatchCard.rewatch_run_id);

  await dismissRewatchLaneCard({ ...rewatchItem, dismissal_scope: "rewatch" }, { refresh: false });
  const filter = createUpNextDismissalFilter();
  assert.deepEqual(merged.filter((item) => !filter.isDismissed(item)).map((item) => item.up_next_lane), ["new"]);
});

test("dual cards with a partly watched rewatch episode: the resume card keeps the lane and run id", async () => {
  resetAll();
  startRun();
  const result = await activeRewatchCandidate(SHOW, {
    seasonEpisodes, released,
    resolve: async (season, tmdb) => (season === 1 && tmdb.episode_number === 1 ? { covered: card(1, 1, { queue_kind: "resume", position_ms: 60000 }) } : card(season, tmdb.episode_number)),
  });
  const resume = withUpNextLanes([card(1, 1, { queue_kind: "resume", position_ms: 60000 }), card(3, 1)], [result.covered, card(3, 1, { up_next_lane: "new" })], sameEpisode);
  assert.equal(resume[0].up_next_lane, "rewatch");
  assert.equal(resume[0].rewatch_run_id, result.run.id);
  await dismissRewatchLaneCard({ ...resume[0], dismissal_scope: "rewatch" }, { refresh: false });
  const filter = createUpNextDismissalFilter();
  assert.equal(filter.isDismissed(resume[0]), true);
  assert.equal(filter.isDismissed(resume[1]), false);
});

test("advancing moves the card S01E01 -> S01E02 -> S02E01 and it disappears after the last episode", async () => {
  resetAll();
  const { run } = startRun();
  const seen = [];
  for (const key of ["ep:1:1", "ep:1:2", "ep:2:1"]) {
    seen.push((await runCard()).card.title);
    rw.completeRewatchEpisode({ runId: run.id, episodeKey: key, watchRef: key });
  }
  assert.deepEqual(seen, ["S1E1", "S1E2", "S2E1"]);
  // The special is still pending (Decision 28 keeps it off Up Next), so the run is active but has no card.
  assert.equal(await runCard(), null);
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:0:1", watchRef: "special" });
  assert.equal(rw.getRewatchRun(run.id).status, "completed");
  assert.equal(await runCard(), null);
  assert.equal(automaticRewatchSuppressed(SHOW), false);
});

// Automatic lane rows: the viewer has watched up to S2E1 and the latest play
// is S1E1, which is behind that frontier, so without a run the lane is open.
const iso = (ms) => new Date(ms).toISOString();
function laneRows(latestAt, extra = {}) {
  return [
    { season: 2, episode: 1, watched_at: "2026-02-02T00:00:00.000Z", source: "plex" },
    { season: 1, episode: 1, watched_at: iso(latestAt), source: "plex", ...extra },
  ];
}

test("automatic lane: unchanged without a run, suppressed during a run", () => {
  resetAll();
  const rows = laneRows(Date.parse("2026-03-01T00:00:00.000Z"));
  assert.deepEqual(automaticRewatchAfterRun(SHOW, rows), rewatchPosition(rows));
  assert.ok(automaticRewatchAfterRun(SHOW, rows));
  startRun();
  assert.equal(automaticRewatchAfterRun(SHOW, rows), null);
});

test("automatic lane after Stop: suppressed until a genuine later play; delayed earlier plays and manual marks do not count", () => {
  resetAll();
  const { run } = startRun({ episodes: [EPISODES[1], EPISODES[2]] });
  const endedAt = Date.parse("2026-12-10T00:00:00.000Z");
  rw.stopRewatchRun(run.id, { now: endedAt });
  // Plays during the run (including rewatch completions) are before the end.
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(endedAt - 60000)), null, "play before the end");
  // A delayed event that arrives now but happened before the end: event time decides.
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(endedAt - 1)), null, "delayed earlier play");
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(endedAt)), null, "a play at the end time is not after it");
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(endedAt + 60000, { source: "manual" })), null, "manual mark in Plekt");
  const genuine = automaticRewatchAfterRun(SHOW, laneRows(endedAt + 60000, { source: "emby" }));
  assert.deepEqual(genuine, { latest: { season: 1, episode: 1 }, frontier: { season: 2, episode: 1 } });
});

test("automatic lane after completion: a genuine later play that does not put the viewer behind the frontier opens nothing", () => {
  resetAll();
  const { run } = startRun({ episodes: [EPISODES[1]] });
  const endedAt = Date.parse("2026-12-11T00:00:00.000Z");
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:1", completedAt: endedAt });
  assert.equal(rw.getRewatchRun(run.id).status, "completed");
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(endedAt - 1000)), null, "the rewatch's own last play");
  // A later play of the frontier episode itself does not independently qualify.
  const frontierPlay = [{ season: 1, episode: 1, watched_at: iso(endedAt - 1000), source: "plex" }, { season: 2, episode: 1, watched_at: iso(endedAt + 1000), source: "plex" }];
  assert.equal(automaticRewatchAfterRun(SHOW, frontierPlay), null);
  assert.ok(automaticRewatchAfterRun(SHOW, laneRows(endedAt + 1000)));
});

test("automatic lane after Stop: a restore echo from the restored connection is not a play", () => {
  resetAll();
  const { run } = startRun({ episodes: [EPISODES[1], EPISODES[2]] });
  const endedAt = Date.parse("2026-12-12T00:00:00.000Z");
  rw.stopRewatchRun(run.id, { now: endedAt });
  // Stop moved this target to restore; the restore then confirmed with an echo window.
  const echoUntil = endedAt + 10 * 60000;
  db.prepare(`UPDATE rewatch_targets SET baseline = 'watched', original_watched = 1, operation = 'restore', desired_state = 'watched',
      status = 'confirmed', settlement = NULL, echo_expires_at = ?, updated_at = ? WHERE run_id = ? AND episode_key = 'ep:1:1'`).run(echoUntil, endedAt + 1000, run.id);
  const echo = laneRows(endedAt + 2000, { source: "plex", source_connection_id: "conn-a" });
  assert.equal(automaticRewatchAfterRun(SHOW, echo), null, "Plex shows the restore time as last viewed");
  assert.ok(automaticRewatchAfterRun(SHOW, laneRows(echoUntil + 60000, { source: "plex", source_connection_id: "conn-a" })), "a play after the echo window counts");
  assert.ok(automaticRewatchAfterRun(SHOW, laneRows(endedAt + 2000, { source: "emby", source_connection_id: "conn-b" })), "another connection's play counts");
  // A restore that has not confirmed yet may still land, so any row from that connection is suspect.
  db.prepare("UPDATE rewatch_targets SET status = 'pending' WHERE run_id = ? AND episode_key = 'ep:1:1'").run(run.id);
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(echoUntil + 60000, { source: "plex", source_connection_id: "conn-a" })), null);
});

// ---- Decision 30: app "mark as played" flag marker ------------------------------

test("a watch row from an app played flag stores played_flag in its provenance; playback rows do not", async () => {
  resetAll();
  const { mediaToWatchRecord, insertWatchRecordSync, loadTrackedEpisodeRows } = await import("../server/src/utils/dataRepo.js");
  const { isPlayedFlagWatch } = await import("../server/src/utils/watchProvenance.js");
  const base = { type: "episode", title: SHOW.title, show_title: SHOW.title, ids: { tvdb: SHOW.tvdb_id }, season: 1, episode: 1, source: "emby", event: "UserDataSaved", phase: "completed" };
  const flagged = mediaToWatchRecord({ ...base, playedFlagOnly: true, watched_at: "2026-12-14T10:00:00.000Z" }, "emby");
  const played = mediaToWatchRecord({ ...base, season: 1, episode: 2, event: "PlaybackStop", watched_at: "2026-12-14T11:00:00.000Z" }, "emby");
  assert.equal(flagged.watch_provenance.played_flag, true);
  assert.equal(played.watch_provenance.played_flag, undefined);
  // Existing provenance is kept and only gains the marker.
  const withProvenance = mediaToWatchRecord({ ...base, playedFlagOnly: true, watchProvenance: { source: "emby", ingest_path: "emby_webhook", event: "UserDataSaved" } }, "emby");
  assert.equal(withProvenance.watch_provenance.ingest_path, "emby_webhook");
  assert.equal(withProvenance.watch_provenance.played_flag, true);
  // The marker survives the database round trip that Up Next reads.
  insertWatchRecordSync(flagged);
  insertWatchRecordSync(played);
  const rows = loadTrackedEpisodeRows().filter((row) => row.show_title === SHOW.title);
  assert.equal(isPlayedFlagWatch(rows.find((row) => Number(row.episode) === 1)), true);
  assert.equal(isPlayedFlagWatch(rows.find((row) => Number(row.episode) === 2)), false);
});

test("automatic lane after Stop: an app played flag after the end does not reopen it; an unmarked older-style row still does", () => {
  resetAll();
  const { run } = startRun({ episodes: [EPISODES[1], EPISODES[2]] });
  const endedAt = Date.parse("2026-12-13T00:00:00.000Z");
  rw.stopRewatchRun(run.id, { now: endedAt });
  const after = endedAt + 60000;
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(after, { source: "emby", watch_provenance: { source: "emby", played_flag: true } })), null, "flag row");
  assert.equal(automaticRewatchAfterRun(SHOW, laneRows(after, { source: "emby", watch_provenance: JSON.stringify({ source: "emby", played_flag: true }) })), null, "flag row stored as JSON text");
  assert.ok(automaticRewatchAfterRun(SHOW, laneRows(after, { source: "emby", watch_provenance: { source: "emby", ingest_path: "emby_webhook" } })), "playback row");
  assert.ok(automaticRewatchAfterRun(SHOW, laneRows(after, { source: "emby" })), "row written before the marker existed keeps current behavior");
});

// ---- Real projection path (browser check: "Brothers", season rewatch) ----------
// Watched episodes pending in the run are watched in Plekt (history is kept),
// so the live resolver must still build their rewatch card.

const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
const { insertWatchRecordSync: insertWatchRow } = await import("../server/src/utils/dataRepo.js");
const { recordUpNextDismissal, restoreAllUpNextDismissals } = await import("../server/src/utils/upNextDismissals.js");

const BRO = { tmdb_id: "94101", tvdb_id: "94101", imdb_id: "", title: "Brothers Lane" };
function seedBrothers() {
  db.prepare(`INSERT INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, schema_version, updated_at_ms)
     VALUES (?, ?, 'tv', ?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET details = excluded.details`)
    .run(`tv_${BRO.tmdb_id}`, BRO.tmdb_id, BRO.title, JSON.stringify({ id: Number(BRO.tmdb_id), name: BRO.title, external_ids: { tvdb_id: BRO.tvdb_id }, seasons: [{ season_number: 1 }] }), Date.now());
  db.prepare(`INSERT INTO tvdb_season_cache (id, tvdb_id, season_number, details, updated_at_ms)
     VALUES (?, ?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET details = excluded.details`)
    .run(`${BRO.tvdb_id}_1`, BRO.tvdb_id, JSON.stringify({ episodes: ["2020-01-01", "2020-01-08", "2020-01-15"].map((aired, index) => ({ number: index + 1, name: `Episode ${index + 1}`, aired })) }), Date.now());
  for (const episode of [1, 2]) {
    insertWatchRow({ title: `${BRO.title} - S1E${episode}`, show_title: BRO.title, episode_title: `Episode ${episode}`, media_type: "episode", season: 1, episode, tmdb_id: BRO.tmdb_id, tvdb_id: BRO.tvdb_id, watched_at: `2026-11-0${episode}T20:00:00.000Z`, source: "plex" });
  }
}
function startBrothersRun() {
  const key = rewatchShowKey(BRO);
  const episodes = [1, 2].map((episode) => ({ key: `bro:1:${episode}`, title: `S1E${episode}`, season: 1, episode, ids: { tmdb: `b${episode}` } }));
  return rw.createRewatchRun({
    requestId: crypto.randomUUID(), show: { key, titleKey: "brothers-lane", ids: { tmdb: BRO.tmdb_id, tvdb: BRO.tvdb_id } }, scope: "season", season: 1, episodes,
    targets: episodes.map((ep) => ({ episodeKey: ep.key, provider: "plex", connectionId: "conn-a", itemId: `item-${ep.key}` })),
  });
}
const everyLibrary = async (candidate) => ({ plex: [`bro-s${candidate.season}e${candidate.episode}`] });
async function brothersRail() {
  const projection = await buildUpNextProjection({
    now: Date.parse("2026-12-16T12:00:00.000Z"),
    shows: [{ id: "show-bro", title: BRO.title, tmdb_id: BRO.tmdb_id, tvdb_id: BRO.tvdb_id, episode_count: 3, latest_watched_at: "2026-11-02T20:00:00.000Z" }],
    progressRows: [], playstateRows: [], providerItems: [], resolveProviderItems: everyLibrary,
  });
  return projection.items.filter((item) => item.show_title === BRO.title);
}
const laneCoords = (items) => items.map((item) => `S${item.season}E${item.episode}:${item.up_next_lane || "-"}`).sort();

test("real path: an active season rewatch shows one card, the rewatch card; the new card is held out (Decision 35)", async () => {
  resetAll();
  seedBrothers();
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E3:-"], "before the run: one ordinary card");
  const { run } = startBrothersRun();
  const items = await brothersRail();
  assert.deepEqual(laneCoords(items), ["S1E1:rewatch"], "during the run the companion new card is not shown");
  assert.equal(items[0].rewatch_run_id, run.id);

  // Advancing: completing S1E1 moves the card to S1E2, then it goes.
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "bro:1:1", watchRef: "x1" });
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E2:rewatch"]);
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "bro:1:2", watchRef: "x2" });
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E3:-"], "run completed: the new episode returns as an ordinary card");
});

test("real path: the new card returns after Stop and after completion (held, never cleared)", async () => {
  resetAll();
  seedBrothers();
  const stopped = startBrothersRun().run;
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E1:rewatch"]);
  rw.stopRewatchRun(stopped.id);
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E3:-"], "after Stop the new episode is back as an ordinary card");

  resetAll();
  seedBrothers();
  const completed = startBrothersRun().run;
  rw.completeRewatchEpisode({ runId: completed.id, episodeKey: "bro:1:1", watchRef: "y1" });
  rw.completeRewatchEpisode({ runId: completed.id, episodeKey: "bro:1:2", watchRef: "y2" });
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E3:-"], "after completion the new episode is back");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE show_title = ? AND season = 1 AND episode = 3").get(BRO.title).n, 0, "the new episode stays unwatched");
});

test("real path: a rewatch-card dismissal leaves no card during the run (the new card stays held); a later run shows its card again", async () => {
  resetAll();
  seedBrothers();
  const first = startBrothersRun().run;
  const card = (await brothersRail()).find((item) => item.up_next_lane === "rewatch");
  await dismissRewatchLaneCard({ ...card, dismissal_scope: "rewatch" }, { refresh: false });
  assert.deepEqual(laneCoords(await brothersRail()), [], "rewatch card hidden; the new card is still held during the run");
  rw.stopRewatchRun(first.id);
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E3:-"], "after Stop the new card is back");
  startBrothersRun();
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E1:rewatch"], "a later run shows its card again, still without the new card");
});

test("real path: a show-wide hide recorded before the run hides the run's card until it is removed", async () => {
  resetAll();
  seedBrothers();
  const before = (await brothersRail())[0];
  recordUpNextDismissal({ ...before, dismissal_scope: "show" }, { now: Date.parse("2026-12-01T00:00:00.000Z"), queueAutoSync: false });
  startBrothersRun();
  assert.deepEqual(laneCoords(await brothersRail()), [], "a stale show-wide hide still hides the run's card (existing dismissal rules)");
  restoreAllUpNextDismissals();
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E1:rewatch"]);
});

test("real path: a fully watched show still gets its rewatch card during a run, and drops off again afterwards", async () => {
  resetAll();
  seedBrothers();
  insertWatchRow({ title: `${BRO.title} - S1E3`, show_title: BRO.title, episode_title: "Episode 3", media_type: "episode", season: 1, episode: 3, tmdb_id: BRO.tmdb_id, tvdb_id: BRO.tvdb_id, watched_at: "2026-11-03T20:00:00.000Z", source: "plex" });
  assert.deepEqual(laneCoords(await brothersRail()), [], "fully watched, no run: nothing to show");
  const { run } = startBrothersRun();
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E1:rewatch"], "the run brings the show back for its rewatch card");
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "bro:1:1", watchRef: "x1" });
  assert.deepEqual(laneCoords(await brothersRail()), ["S1E2:rewatch"]);
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "bro:1:2", watchRef: "x2" });
  assert.deepEqual(laneCoords(await brothersRail()), [], "run completed: a fully watched show leaves Up Next again");
});
