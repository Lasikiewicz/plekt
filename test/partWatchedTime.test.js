import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const version = read("../public/modules/part-watched-time.js").match(/state\.js(\?v=[^"]+)"/)[1];
const { state } = await import(`../public/modules/state.js${version}`);
const { formatDate } = await import(`../public/modules/utils.js${version}`);
const { loadMoviePartWatchedAt, partWatchedAt, partWatchedClearOptions, partWatchedPickHtml } = await import(`../public/modules/part-watched-time.js${version}`);
const { renderWatchDatePrompt, watchActionFromButton, watchedAtForChoice } = await import(`../public/modules/watch-action.js${version}`);

const AT = Date.parse("2026-12-20T21:04:00.000Z");

test("only a saved position with a past time has a part watched time", () => {
  assert.equal(partWatchedAt({ position_ms: 1000, updated_at: AT }), AT);
  assert.equal(partWatchedAt({ progress: 12, updated_at: "2026-12-20T21:04:00.000Z" }), AT);
  assert.equal(partWatchedAt({ position_ms: 0, progress: 0, updated_at: AT }), 0, "a next-up card was not part watched");
  assert.equal(partWatchedAt({ progress: 12 }), 0);
  assert.equal(partWatchedAt({ progress: 12, updated_at: AT + 3_600_000 }, { now: AT }), 0, "a future time is not offered");
  assert.equal(partWatchedAt(null), 0);
});

test("both Watched dialogs show When part watched with its date and time, and hide it without one", () => {
  const movie = { scope: "movie", movie: { title: "Film" }, label: "Mark Film watched", lastPlayedAt: AT };
  const episode = { scope: "episode", showTitle: "Show", label: "Mark watched", countLabel: "1 episode", episodes: [{ seasonNumber: 1, episodeNumber: 2, title: "Two" }], lastPlayedAt: AT };
  for (const action of [movie, episode]) {
    const html = renderWatchDatePrompt(action);
    assert.match(html, /data-watch-date-choice="last_played"[^>]*>\s*<span class="watch-date-pick-title">When part watched/);
    assert.ok(html.includes(formatDate(AT)));
    assert.doesNotMatch(renderWatchDatePrompt({ ...action, lastPlayedAt: 0 }), /When part watched/);
  }
  assert.equal(partWatchedPickHtml(0), "");
});

test("the part watched time is saved exactly, even early on the release day", () => {
  const episode = { airDate: "2026-12-20", lastPlayedAt: Date.parse("2026-12-20T06:30:00.000Z") };
  assert.equal(watchedAtForChoice("last_played", episode, ""), "2026-12-20T06:30:00.000Z");
});

test("a part watched episode on the show page offers its own time", () => {
  const row = { key: "1:2", showTitle: "Show", seasonNumber: 1, episodeNumber: 2, title: "Two", watched: null, progress: { progress: 40, updated_at: AT } };
  state.showModalEpisodes = [row];
  state.showModalEpisodeIndex = new Map([[row.key, row]]);
  const button = { dataset: { watchScope: "episode", episodeKey: "1:2" } };
  assert.equal(watchActionFromButton(button).lastPlayedAt, AT);
  row.progress = null;
  assert.equal(watchActionFromButton(button).lastPlayedAt, 0);
});

test("Clear progress gets the alternative only when a time is known", () => {
  assert.deepEqual(partWatchedClearOptions(0), {});
  const options = partWatchedClearOptions(AT);
  assert.equal(options.alternateLabel, "Mark watched at that time instead");
  assert.equal(options.note, `When part watched: ${formatDate(AT)}`);
});

test("a movie page finds the saved position in Up Next, then in the saved positions, and never guesses", async () => {
  const request = async () => ({ ok: true, json: async () => ({ progress: [{ media_type: "movie", tmdb_id: "77", progress: 30, updated_at: AT }] }) });
  state.upNextItems = [{ media_type: "movie", tmdb_id: "5", position_ms: 10, updated_at: AT - 1000 }];
  assert.equal(await loadMoviePartWatchedAt({ tmdbId: 5 }, { request: async () => assert.fail("not needed") }), AT - 1000);
  assert.equal(await loadMoviePartWatchedAt({ tmdbId: 77 }, { request }), AT);
  assert.equal(await loadMoviePartWatchedAt({ tmdbId: 78 }, { request }), 0);
  assert.equal(await loadMoviePartWatchedAt({ tmdbId: 77 }, { request: async () => { throw new Error("offline"); } }), 0);
});
