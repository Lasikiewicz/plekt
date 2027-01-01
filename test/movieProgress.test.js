import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

globalThis.window ??= { location: { origin: "http://localhost", pathname: "/", search: "" }, matchMedia: () => ({ matches: false }), addEventListener() {} };
globalThis.history ??= { state: null };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document ??= {
  body: { querySelector: () => null, querySelectorAll: () => [] },
  documentElement: { classList: { contains: () => false, toggle() {} }, dataset: {} },
  addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
};

const source = fs.readFileSync(new URL("../public/modules/movie-progress.js", import.meta.url), "utf8");
const version = source.match(/state\.js(\?v=[^"]+)"/)[1];
const { state } = await import(`../public/modules/state.js${version}`);
const { bindMovieProgressPage, clearMovieProgress, knownMovieProgress, movieProgressSlotHtml, refreshMovieProgress } = await import("../public/modules/movie-progress.js");

const row = () => ({ media_key: "movie:none:none:tmdb:9", media_type: "movie", queue_kind: "resume", title: "Zztest Film", tmdb_id: "9", position_ms: 1_900_000, duration_ms: 6_560_508, progress: 28.9, updated_at: Date.parse("2026-12-30T12:00:00Z") });
const button = () => ({ disabled: false, setAttribute() {}, removeAttribute() {} });
const open = ({ watched = false, progress = row() } = {}) => {
  let refreshes = 0;
  bindMovieProgressPage({ isCurrent: () => true, progress: () => progress, movie: () => ({ tmdbId: "9", title: "Zztest Film", watched }), refresh: async () => { refreshes += 1; } });
  return () => refreshes;
};

test("the bar shows the percentage, time left and last watched, in place of the empty unwatched bar", () => {
  const html = movieProgressSlotHtml(row());
  assert.match(html, /29% watched/);
  assert.match(html, /1h 18m left/);
  assert.match(html, /Last watched /);
  assert.match(html, /data-clear-movie-progress/);
  assert.doesNotMatch(html, /Unwatched/);
  assert.match(movieProgressSlotHtml(null), /Unwatched \(local archive\)/);
  assert.match(movieProgressSlotHtml(null, { watched: true }), /data-movie-progress-slot="watched"><\/div>/);
});

test("time left is left out when the length is unknown", () => {
  const html = movieProgressSlotHtml({ ...row(), duration_ms: null, progress: 29 }, { watched: true });
  assert.match(html, /29% watched/);
  assert.doesNotMatch(html, / left</);
});

test("the dashboard's card seeds the page only for a part watched movie", () => {
  state.upNextItems = [{ ...row(), queue_kind: "next_up" }];
  assert.equal(knownMovieProgress({ tmdbId: "9" }), null);
  state.upNextItems = [row()];
  assert.equal(knownMovieProgress({ tmdbId: "9" }).media_key, row().media_key);
});

test("clear asks, warns about earlier watches, then sends the dashboard's clear", async () => {
  let asked;
  let sent;
  const request = async (url, options) => { sent = { url, body: JSON.parse(options.body) }; return { ok: true, json: async () => ({ ok: true }) }; };
  state.upNextItems = [row()];
  const refreshes = open({ watched: true });
  assert.equal(await clearMovieProgress(button(), { confirm: async (value) => { asked = value; return false; }, request }), false);
  assert.match(asked.body, /You have watched it before/);
  assert.equal(asked.alternateLabel, "Mark watched at that time instead");
  assert.equal(sent, undefined);
  open();
  await clearMovieProgress(button(), { confirm: async (value) => { asked = value; return false; }, request });
  assert.equal(asked.body, "Mark this movie unwatched and remove it from Resume across connected apps?");
  const after = open();
  assert.equal(await clearMovieProgress(button(), { confirm: async () => true, request }), true);
  assert.equal(sent.url, "/api/playback-progress/unwatch");
  assert.deepEqual([sent.body.media_key, sent.body.media_type, sent.body.tmdb_id], [row().media_key, "movie", "9"]);
  assert.deepEqual(state.upNextItems, []);
  assert.equal(after(), 1);
  assert.equal(refreshes(), 0);
});

test("changes that arrive during a refresh share one more", async () => {
  let release;
  let calls = 0;
  bindMovieProgressPage({ isCurrent: () => true, refresh: () => { calls += 1; return calls === 1 ? new Promise((done) => { release = done; }) : Promise.resolve(); } });
  const first = refreshMovieProgress();
  refreshMovieProgress();
  refreshMovieProgress();
  release();
  await first;
  await refreshMovieProgress();
  assert.ok(calls >= 2 && calls <= 3);
});
