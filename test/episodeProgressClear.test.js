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

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const version = read("../public/modules/show-seasons.js").match(/state\.js(\?v=[^"]+)"/)[1];
const state = (await import(`../public/modules/state.js${version}`)).state;
const { clearEpisodeProgress } = await import("../public/modules/episode-progress-clear.js");
const { renderEpisodeRowHtml } = await import(`../public/modules/show-seasons.js${version}`);

const makeEpisode = () => ({
  key: "3:2", showTitle: "Example Show", seasonNumber: 3, episodeNumber: 2, title: "Second", overview: "", airDate: "2024-05-16",
  watched: null,
  progress: { media_key: "episode:9:1:imdb:tt1", title: "Example Show - S09E01", tmdb_id: "77", season: 9, episode: 1, progress: 61 },
});
const makeButton = () => ({ dataset: { clearEpisodeProgress: "3:2" }, disabled: false, setAttribute() {}, removeAttribute() {} });
const setup = () => {
  const episode = makeEpisode();
  state.showModalEpisodes = [episode];
  state.activeShowRenderContext = { show: { title: "Example Show", episodes: [] } };
  state.partWatchedRaw = [{ ...episode.progress }, { media_key: "movie:other" }];
  return episode;
};

test("a part watched episode shows its percentage once, with a clear button", () => {
  const html = renderEpisodeRowHtml(makeEpisode(), {});
  assert.doesNotMatch(html, /Part watched/);
  assert.equal(html.match(/<span>61% watched<\/span>/g).length, 1);
  assert.match(html, /data-clear-episode-progress="3:2"[^>]*aria-label="Clear progress for S03E02 Second"/);
  // A rewatch keeps its bar beside the earlier watch, and the episode still counts as watched.
  const watched = renderEpisodeRowHtml({ ...makeEpisode(), watched: { id: "w", sync_action: "watched" } }, {});
  assert.match(watched, /immersive-episode-row is-watched/);
  assert.match(watched, /data-clear-episode-progress/);
  // html.light-mode button sets var(--text) in 150-light-and-shared-controls.css, so light mode needs higher specificity to stay red.
  assert.match(read("../public/styles.css"), /html\.light-mode button\.episode-progress-clear\s*\{\s*color:\s*#dc2626;/);
});

test("clearing sends the stored episode and removes the position from the page", async () => {
  const episode = setup();
  let sent = null;
  const done = await clearEpisodeProgress(makeButton(), {
    confirm: async () => true,
    request: async (url, options) => { sent = { url, body: JSON.parse(options.body) }; return { ok: true, json: async () => ({ ok: true }) }; },
  });
  assert.equal(done, true);
  assert.equal(sent.url, "/api/playback-progress/unwatch");
  assert.deepEqual([sent.body.media_key, sent.body.season, sent.body.episode, sent.body.tmdb_id], ["episode:9:1:imdb:tt1", 9, 1, "77"]);
  assert.equal(episode.progress, null);
  assert.deepEqual(state.partWatchedRaw.map((row) => row.media_key), ["movie:other"]);
});

test("cancelling or a failed clear keeps the position", async () => {
  const episode = setup();
  let calls = 0;
  assert.equal(await clearEpisodeProgress(makeButton(), { confirm: async () => false, request: async () => { calls += 1; } }), false);
  assert.equal(calls, 0);
  const button = makeButton();
  assert.equal(await clearEpisodeProgress(button, { confirm: async () => true, request: async () => ({ ok: false, status: 500, json: async () => ({ error: "no" }) }) }), false);
  assert.equal(episode.progress.progress, 61);
  assert.equal(button.disabled, false);
});

test("Mark watched at that time instead sends a watch, not a clear", async () => {
  const at = Date.parse("2026-12-20T21:04:00.000Z");
  const episode = setup();
  episode.progress.updated_at = at;
  state.showModalEpisodeIndex = new Map([[episode.key, episode]]);
  const previousFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, options = {}) => { sent.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null }); return { ok: false, status: 500, json: async () => ({ error: "stop here" }) }; };
  let options;
  try {
    await clearEpisodeProgress(makeButton(), {
      confirm: async (value) => { options = value; return "alternate"; },
      request: async () => assert.fail("must not clear"),
    });
  } finally { globalThis.fetch = previousFetch; }
  assert.equal(options.alternateLabel, "Mark watched at that time instead");
  const records = sent.flatMap((call) => call.body?.records || []);
  assert.ok(records.length, "a watch record is submitted");
  assert.ok(records.every((record) => record.watched_at === new Date(at).toISOString()));
});
