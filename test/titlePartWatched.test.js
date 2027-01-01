import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-title-part-watched-");

const { db } = await import("../server/src/db.js");
const { moviePartWatched, visiblePlaybackProgress, withEarlierWatches } = await import("../server/src/utils/titlePartWatched.js");
const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
const { dropTitle } = await import("../server/src/utils/droppedTitles.js");

const AT = Date.parse("2026-12-30T12:00:00Z");
const HOUR = 3_600_000;
const key = (id, type, season, episode) => (type === "movie" ? `movie:none:none:tmdb:${id}` : `episode:${season}:${episode}:tmdb:${id}`);

function progress({ id, title, type = "movie", season = null, episode = null, position = 1_900_000, duration = 6_560_508, at = AT, percent = 29 }) {
  db.prepare(`INSERT INTO playback_progress (media_key, title, media_type, source, tmdb_id, season, episode, position_ms, duration_ms, progress, updated_at)
    VALUES (?, ?, ?, 'plex', ?, ?, ?, ?, ?, ?, ?)`).run(key(id, type, season, episode), title, type, id, season, episode, position, duration, percent, at);
  return { media_key: key(id, type, season, episode), title, media_type: type, tmdb_id: id, season, episode, position_ms: position, updated_at: at };
}
function state({ id, title, type = "movie", season = null, episode = null, value = "watched", at }) {
  db.prepare("INSERT INTO playstate (media_key, title, media_type, tmdb_id, season, episode, state, last_source, watched_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'plex', ?, ?)")
    .run(key(id, type, season, episode), title, type, id, season, episode, value, new Date(at).toISOString(), at);
}
const onDashboard = async (id) => (await buildUpNextProjection({ shows: [], localFallback: false })).items.some((item) => item.tmdb_id === id && item.queue_kind === "resume");
const agrees = async (movie, expected) => {
  assert.equal(Boolean(await moviePartWatched({ tmdbId: movie.id, title: movie.title })), expected, `${movie.title} page`);
  assert.equal(await onDashboard(movie.id), expected, `${movie.title} dashboard`);
};

test("a movie never watched shows its position, and none shows without one", async () => {
  const movie = { id: "9001", title: "Zztest First Time" };
  assert.equal(await moviePartWatched({ tmdbId: movie.id, title: movie.title }), null);
  progress(movie);
  const row = await moviePartWatched({ tmdbId: movie.id, title: movie.title });
  assert.deepEqual([row.position_ms, row.duration_ms, row.updated_at], [1_900_000, 6_560_508, AT]);
  await agrees(movie, true);
});

test("a rewatch shows, and a watch finished after the position hides it, as on the dashboard", async () => {
  const rewatch = { id: "9002", title: "Zztest Rewatch" };
  progress(rewatch);
  state({ ...rewatch, at: AT - HOUR });
  await agrees(rewatch, true);
  const finished = { id: "9003", title: "Zztest Finished" };
  progress(finished);
  state({ ...finished, at: AT + HOUR });
  await agrees(finished, false);
});

test("an unknown length keeps the position without a length", async () => {
  const movie = { id: "9004", title: "Zztest No Length" };
  progress({ ...movie, duration: null });
  const row = await moviePartWatched({ tmdbId: movie.id, title: movie.title });
  assert.ok(row);
  assert.ok(!row.duration_ms);
});

test("cleared, dropped and barely started movies show nothing", async () => {
  const cleared = { id: "9005", title: "Zztest Cleared" };
  progress(cleared);
  db.prepare("DELETE FROM playback_progress WHERE tmdb_id = '9005'").run();
  await agrees(cleared, false);
  const dropped = { id: "9006", title: "Zztest Dropped" };
  progress(dropped);
  dropTitle({ media_type: "movie", title: dropped.title, tmdb_id: dropped.id }, { sync: false });
  await agrees(dropped, false);
  const started = { id: "9007", title: "Zztest Barely Started" };
  progress({ ...started, position: 20_000, percent: 1 });
  await agrees(started, false);
});

test("a different film with the same title does not borrow the position", async () => {
  progress({ id: "9008", title: "Zztest Namesake" });
  assert.equal(await moviePartWatched({ tmdbId: "9009", title: "Zztest Namesake" }), null);
});

test("an episode keeps a rewatch position and loses one older than its finished watch", async () => {
  const show = { id: "9100", type: "episode", season: 1 };
  const again = progress({ ...show, episode: 1, title: "Zztest Show - S01E01" });
  state({ ...show, episode: 1, title: "Zztest Show - S01E01", at: AT - HOUR });
  assert.equal((await visiblePlaybackProgress(again)).media_key, again.media_key);
  const done = progress({ ...show, episode: 2, title: "Zztest Show - S01E02" });
  state({ ...show, episode: 2, title: "Zztest Show - S01E02", at: AT + HOUR });
  assert.equal(await visiblePlaybackProgress(done), null);
  const first = progress({ ...show, episode: 3, title: "Zztest Show - S01E03" });
  assert.ok(await visiblePlaybackProgress(first));
});

test("dashboard cards know when a clear would remove earlier watches", () => {
  db.prepare(`INSERT INTO watch_history (id, media_key, title, title_lower, media_type, tmdb_id, watched_at, source, sync_action)
    VALUES ('zz1', ?, 'Zztest Rewatch', 'zztest rewatch', 'movie', '9002', '2020-01-01T12:00:00.000Z', 'plex', 'watched')`).run(key("9002", "movie"));
  const card = (id, title) => ({ queue_kind: "resume", media_type: "movie", media_key: key(id, "movie"), title, tmdb_id: id, position_ms: 5 });
  const [seen, unseen] = withEarlierWatches([card("9002", "Zztest Rewatch"), card("9001", "Zztest First Time")]);
  assert.equal(seen.watched_before, true);
  assert.equal(unseen.watched_before, undefined);
});
