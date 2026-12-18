import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

globalThis.document.querySelector = () => null;
globalThis.document.querySelectorAll = () => [];

const { dashboardQueueItems, nowPlayingFirst, oneCardPerEpisode } = await import("../public/modules/up-next-shared.js");

const tedLasso = { id: "ted", media_type: "episode", show_title: "Ted Lasso", season: 4, episode: 4 };
const scrubs = { id: "scrubs", media_type: "episode", show_title: "Scrubs", season: 1, episode: 2 };
const quietPlace = { id: "quiet", media_type: "movie", title: "A Quiet Place" };

test("Up Next puts the episode that is playing first", () => {
  const sessions = [{ mediaType: "episode", title: "Ted Lasso (2020) - S04E04", season: 4, episode: 4 }];
  assert.deepEqual(nowPlayingFirst([scrubs, tedLasso], sessions).map((item) => item.id), ["ted", "scrubs"]);
});

test("Up Next keeps a different episode of the playing show in its place", () => {
  const sessions = [{ mediaType: "episode", title: "Ted Lasso - S04E03", season: 4, episode: 3 }];
  assert.deepEqual(nowPlayingFirst([scrubs, tedLasso], sessions).map((item) => item.id), ["scrubs", "ted"]);
});

test("Up Next puts the movie that is playing first", () => {
  const sessions = [{ mediaType: "movie", title: "A Quiet Place" }];
  assert.deepEqual(nowPlayingFirst([tedLasso, quietPlace], sessions).map((item) => item.id), ["quiet", "ted"]);
});

test("Up Next shows one card per episode, keeping the part-watched one", () => {
  const nextUp = { id: "ted-next", media_type: "episode", show_title: "Ted Lasso", season: 4, episode: 4, queue_kind: "next_up" };
  const resume = { id: "ted-resume", media_type: "episode", show_title: "Ted Lasso", season: 4, episode: 4, queue_kind: "resume", progress: 40 };
  const sessions = [{ mediaType: "episode", title: "Ted Lasso - S04E04", season: 4, episode: 4 }];
  const items = nowPlayingFirst(oneCardPerEpisode([scrubs, nextUp, resume]), sessions);
  assert.deepEqual(items.map((item) => item.id), ["ted-resume", "scrubs"]);
});

test("same-title shows keep separate cards and ambiguous playback does not promote either", () => {
  const original = { ...scrubs, show_tmdb_id: "100" };
  const revival = { ...scrubs, id: "scrubs-revival", show_tmdb_id: "200" };
  const sessions = [{ mediaType: "episode", showTitle: "Scrubs", season: 1, episode: 2 }];
  const items = nowPlayingFirst(oneCardPerEpisode([tedLasso, original, revival]), sessions);
  assert.deepEqual(items.map((item) => item.id), ["ted", "scrubs", "scrubs-revival"]);
});

test("Up Next keeps a different episode of the same show as its own card", () => {
  const nextEpisode = { id: "ted-e5", media_type: "episode", show_title: "Ted Lasso", season: 4, episode: 5, queue_kind: "next_up" };
  assert.deepEqual(oneCardPerEpisode([tedLasso, nextEpisode]).map((item) => item.id), ["ted", "ted-e5"]);
});

test("Up Next is unchanged with nothing playing", () => {
  const items = [tedLasso, scrubs];
  assert.equal(nowPlayingFirst(items, []), items);
});

test("Sweetpea playback reserves the show across dashboard rows until the session ends", () => {
  const next = { media_type: "episode", show_title: "Sweetpea", season: 1, episode: 2, up_next_lane: "rewatch" };
  const live = { mediaType: "episode", title: "Sweetpea (2024) - S01E01", season: 1, episode: 1 };
  for (const status of ["playing", "paused"]) {
    assert.deepEqual(dashboardQueueItems([next, scrubs], [{ ...live, status }]), [scrubs]);
  }
  const later = { ...next, episode: 5, up_next_lane: "new" };
  assert.deepEqual(dashboardQueueItems([later, next]), [next]);
  const resume = { ...later, queue_kind: "resume" };
  assert.deepEqual(dashboardQueueItems([next, resume]), [resume]);
});

test("dashboard queue distinguishes same-title shows and keeps movie filtering", () => {
  const revival = { ...scrubs, show_tmdb_id: "200" };
  const original = { ...scrubs, show_tmdb_id: "100" };
  assert.deepEqual(dashboardQueueItems([original, revival, quietPlace], [original, { mediaType: "movie", title: quietPlace.title }]), [revival]);
});
