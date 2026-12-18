// Show rewatch: Up Next shows a part-watched rewatch episode as the run's
// resume card although the episode is still marked watched.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-resume-upnext-");
const { db } = await import("../server/src/db.js");
const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
const repo = await import("../server/src/utils/dataRepo.js");
const rw = await import("../server/src/utils/rewatchState.js");
const { rewatchShowKey, stopRewatch } = await import("../server/src/utils/rewatchRunner.js");
const { rewatchShowTitleKey } = await import("../server/src/utils/rewatchShield.js");

const ID = "95001";
const TITLE = "Rewatch Resume";
db.prepare("INSERT INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, schema_version, updated_at_ms) VALUES (?, ?, 'tv', ?, ?, 1, ?)")
  .run(`tv_${ID}`, ID, TITLE, JSON.stringify({ id: Number(ID), name: TITLE, external_ids: { tvdb_id: ID }, seasons: [{ season_number: 1 }] }), Date.now());
db.prepare("INSERT INTO tvdb_season_cache (id, tvdb_id, season_number, details, updated_at_ms) VALUES (?, ?, 1, ?, ?)")
  .run(`${ID}_1`, ID, JSON.stringify({ episodes: [1, 2, 3].map((number) => ({ number, name: `Episode ${number}`, aired: `2020-01-0${number}` })) }), Date.now());

const media = (episode) => ({ type: "episode", source: "jellyfin", title: `${TITLE} - S01E0${episode}`, showTitle: TITLE, ids: { tmdb: ID, tvdb: ID }, season: 1, episode });
for (const episode of [1, 2, 3]) {
  const watchedAt = `2026-01-0${episode}T20:00:00.000Z`;
  repo.insertWatchRecordSync({ title: `${TITLE} - S01E0${episode}`, show_title: TITLE, media_type: "episode", season: 1, episode, tmdb_id: ID, tvdb_id: ID, watched_at: watchedAt, source: "manual" });
  await repo.upsertPlaystateForMedia(media(episode), "watched", watchedAt);
}
const startedAt = Date.now() - 60_000;
const { run } = rw.createRewatchRun({
  requestId: "r1", scope: "show", now: startedAt,
  show: { key: rewatchShowKey({ title: TITLE, tmdb_id: ID }), title: TITLE, titleKey: rewatchShowTitleKey(TITLE), ids: { tmdb: ID, tvdb: ID } },
  episodes: [1, 2, 3].map((episode) => ({ key: repo.mediaKeyFor(media(episode)), title: `${TITLE} - S01E0${episode}`, season: 1, episode })),
});

const project = () => buildUpNextProjection({
  shows: [{ id: "show", title: TITLE, tmdb_id: ID, tvdb_id: ID, episode_count: 3, latest_watched_at: "2026-01-03T20:00:00.000Z" }],
  providerItems: [], resolveProviderItems: async (candidate) => ({ plex: [`e${candidate.episode}`] }),
});
const cards = async () => (await project()).items.map((item) => ({ episode: item.episode, lane: item.up_next_lane, run: item.rewatch_run_id, position: item.position_ms || 0 }));
const history = () => db.prepare("SELECT COUNT(*) AS c FROM watch_history").get().c;

test("the part-watched episode is the run's only card, with its position", async () => {
  assert.deepEqual(await cards(), [{ episode: 1, lane: "rewatch", run: run.id, position: 0 }]);
  await repo.upsertPlaybackProgress(repo.mediaToPlaybackProgressRecord({ ...media(2), positionMs: 600_000, durationMs: 1_800_000, progress: 33, updatedAt: Date.now() }, "jellyfin"));
  assert.deepEqual(await cards(), [{ episode: 2, lane: "rewatch", run: run.id, position: 600_000 }]);
  assert.equal(history(), 3, "kept history is untouched");
});

test("Stop takes the rewatch position with it", async () => {
  await (await stopRewatch({ runId: run.id }, { loadConfig: async () => ({ connections: {} }), appendHistory: async () => {} })).work;
  assert.equal((await cards()).some((card) => card.position > 0), false);
});
