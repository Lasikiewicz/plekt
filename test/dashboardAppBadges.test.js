import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";

const clickHandlers = [];
let shownButtons = [];
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window = { addEventListener() {}, location: { origin: "http://localhost:5056", pathname: "/" } };
globalThis.document = {
  addEventListener: (type, handler) => { if (type === "click") clickHandlers.push(handler); },
  querySelector: () => null,
  querySelectorAll: () => shownButtons,
};

const { renderDashboardUpNextCard, renderDashboardHistoryPageCard } = await import("../public/modules/dashboard.js");
const { initDashboardAppBadges, openDashboardApp, resumeAppBadges } = await import(`../public/modules/dashboard-app-badges.js?v=${assetVersion}`);
const { state } = await import("../public/modules/state.js");

let messages = [];
initDashboardAppBadges({ setMessage: (text) => messages.push(text) });

const resumeEpisode = {
  id: "ep", media_type: "episode", queue_kind: "resume", title: "Sweetpea - S01E05", show_title: "Sweetpea",
  season: 1, episode: 5, position_ms: 1000, duration_ms: 10000, source: "plex", sources: ["plex", "emby"],
  tmdb_id: "leaf-tmdb", tvdb_id: "leaf-tvdb", imdb_id: "tt-leaf", show_tmdb_id: "100", show_imdb_id: "tt-show",
};

function button(card = "ep", target = "plex", extra = {}) {
  return {
    dataset: {
      appBadgeTarget: target, appBadgeType: "tv", appBadgeTitle: "Sweetpea", appBadgeTmdb: "100", appBadgeImdb: "tt-show", appBadgeTvdb: "", ...extra,
    },
    closest: (selector) => (selector === "[data-up-next-card-id]" ? { dataset: { upNextCardId: card } } : null),
  };
}

function setup({ servers = 1, links, ok = true, blockPopups = false, userAgent = "Mozilla/5.0 (Windows NT 10.0)" } = {}) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent, platform: "", maxTouchPoints: 0 } });
  state.activeView = "dashboard";
  state.token = "session";
  state.savedConfig = {
    connections: ["a", "b"].slice(0, servers).map((id) => ({ connectionId: id, provider: "plex", serverName: id.toUpperCase(), baseUrl: `http://${id}`, configured: true })),
  };
  messages = [];
  shownButtons = [button()];
  const run = { requests: [], tabs: [], pickers: [], actions: [] };
  globalThis.window.open = (url) => {
    if (blockPopups && run.requests.length) return null;
    const tab = { url, location: { href: url }, closed: false, close() { this.closed = true; } };
    run.tabs.push(tab);
    return tab;
  };
  globalThis.fetch = async (url) => {
    run.requests.push(new URL(url, "http://localhost"));
    const body = { ok, links: links ?? [{ target: "plex", connectionId: "a", url: "http://a/item" }] };
    return { ok, json: async () => body };
  };
  run.deps = { pick: (options) => run.pickers.push(options), showActions: (...args) => run.actions.push(args) };
  return run;
}

test("only resume cards turn media server badges into buttons", () => {
  state.savedConfig = null;
  const resume = renderDashboardUpNextCard(resumeEpisode);
  assert.equal((resume.match(/data-app-badge-target=/g) || []).length, 2);
  assert.match(resume, /<button[^>]*dashboard-app-badge[^>]*data-app-badge-target="plex"/);
  assert.match(resume, /aria-label="Open in Emby"/);
  for (const html of [
    renderDashboardUpNextCard({ ...resumeEpisode, queue_kind: "next_up" }),
    renderDashboardHistoryPageCard({ ...resumeEpisode, watched_at: "2026-12-01T00:00:00Z" }),
  ]) {
    assert.doesNotMatch(html, /data-app-badge-target|<button[^>]*source-badge/);
    assert.match(html, /source-badge/);
  }
});

test("sources that are not a media server stay plain", () => {
  for (const source of ["manual", "trakt", "netflix"]) {
    assert.doesNotMatch(resumeAppBadges({ media_type: "movie", source, sources: [source] }), /<button/, source);
  }
  assert.equal((resumeAppBadges({ media_type: "movie", sources: ["jellyfin", "silo", "trakt"] }).match(/<button/g) || []).length, 2);
});

test("an episode asks for its show, never for the episode's own ids", () => {
  const html = resumeAppBadges(resumeEpisode);
  assert.match(html, /data-app-badge-type="tv"/);
  assert.match(html, /data-app-badge-title="Sweetpea"/);
  assert.match(html, /data-app-badge-tmdb="100"/);
  assert.match(html, /data-app-badge-imdb="tt-show"/);
  assert.match(html, /data-app-badge-tvdb=""/);
  assert.doesNotMatch(html, /leaf/);
  assert.match(resumeAppBadges({ media_type: "movie", title: "Film", tmdb_id: "5", source: "plex" }), /data-app-badge-type="movie"[\s\S]*data-app-badge-tmdb="5"/);
});

test("with one server the tab opened by the click goes to the title", async () => {
  const run = setup();
  await openDashboardApp(button(), {}, run.deps);
  assert.equal(run.tabs.length, 1);
  assert.equal(run.tabs[0].location.href, "http://a/item");
  assert.equal(run.tabs[0].opener, null);
  assert.equal(run.requests[0].searchParams.get("targets"), "plex");
  assert.equal(run.requests[0].searchParams.get("tmdbId"), "100");
  assert.equal(run.requests[0].searchParams.has("tvdbId"), false);
  assert.equal(run.pickers.length, 0);
});

test("several servers open no blank tab and offer the choice", async () => {
  const run = setup({ servers: 2, links: ["a", "b"].map((id) => ({ target: "plex", connectionId: id, url: `http://${id}/item` })) });
  await openDashboardApp(button(), {}, run.deps);
  assert.equal(run.tabs.length, 0);
  assert.deepEqual(run.pickers[0].choices.map((choice) => [choice.label, choice.url]), [["A", "http://a/item"], ["B", "http://b/item"]]);
});

test("one result among several servers opens directly, or falls back to the picker when blocked", async () => {
  const open = setup({ servers: 2 });
  await openDashboardApp(button(), {}, open.deps);
  assert.equal(open.tabs[0].location.href, "http://a/item");
  assert.equal(open.pickers.length, 0);
  const blocked = setup({ servers: 2, blockPopups: true });
  await openDashboardApp(button(), {}, blocked.deps);
  assert.equal(blocked.tabs.length, 0);
  assert.equal(blocked.pickers[0].showSingle, true);
  assert.equal(blocked.pickers[0].choices.length, 1);
});

test("no link and a failed lookup close the tab and say so", async () => {
  for (const options of [{ links: [] }, { ok: false }, { links: [{ target: "emby", url: "http://e/item" }] }]) {
    const run = setup(options);
    await openDashboardApp(button(), {}, run.deps);
    assert.equal(run.tabs[0].closed, true);
    assert.deepEqual(messages, ["Could not open Plex."]);
  }
  const offline = setup();
  globalThis.fetch = async () => { throw new Error("offline"); };
  await openDashboardApp(button(), {}, offline.deps);
  assert.equal(offline.tabs[0].closed, true);
  assert.deepEqual(messages, ["offline"]);
});

test("a second tap during the lookup does nothing", async () => {
  const run = setup();
  await Promise.all([openDashboardApp(button(), {}, run.deps), openDashboardApp(button(), {}, run.deps)]);
  assert.equal(run.requests.length, 1);
  assert.equal(run.tabs.length, 1);
});

test("a card copied into Now Playing is served by the one document handler", async () => {
  const run = setup();
  const copy = button();
  let prevented = false;
  assert.equal(clickHandlers.length > 0, true);
  for (const handler of clickHandlers) {
    handler({ target: { closest: (selector) => (selector === "[data-app-badge-target]" ? copy : null) }, preventDefault: () => { prevented = true; } });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prevented, true);
  assert.equal(run.requests.length, 1);
  assert.equal(run.tabs[0].location.href, "http://a/item");
});

test("the phone app shows the action dialog without a blank tab, unless the card has gone", async () => {
  const userAgent = "Mozilla/5.0 (Linux; Android 16)";
  const links = [{ target: "plex", connectionId: "a", url: "http://a/item", appUrls: { android: "plex://x" } }];
  const run = setup({ userAgent, links });
  await openDashboardApp(button(), {}, run.deps);
  assert.equal(run.tabs.length, 0);
  assert.equal(run.actions.length, 1);
  assert.deepEqual(run.actions[0].slice(0, 2), ["plex", "http://a/item"]);

  const gone = setup({ userAgent, links });
  shownButtons = [button("other")];
  await openDashboardApp(button(), {}, gone.deps);
  assert.equal(gone.actions.length, 0);
  assert.equal(gone.tabs.length, 0);
});
