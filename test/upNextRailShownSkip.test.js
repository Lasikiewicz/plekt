import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-up-next-rail-shown-");
const { refreshProviderRail } = await import("../server/src/utils/upNextProviderSync.js");

const item = {
  media_type: "episode",
  title: "Shown Rail - S01E02",
  show_title: "Shown Rail",
  season: 1,
  episode: 2,
  show_tmdb_id: "shown-rail",
  position_ms: 0,
  progress: 0,
};

function fixture(t, { plexFeed = [], embyFeedStatus = 200, embyFeed = [] } = {}) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    calls.push({ url, method, body: String(options.body || "") });
    if (method !== "GET") return new Response(null, { status: 204 });
    let body = { Items: [] };
    let status = 200;
    if (url.hostname === "plex-shown.test") {
      if (url.pathname === "/library/all") body = { MediaContainer: { Metadata: [{ ratingKey: "p-series", type: "show", title: "Shown Rail" }] } };
      else if (url.pathname === "/library/metadata/p-series/allLeaves") {
        body = { MediaContainer: { Metadata: [
          { ratingKey: "p-prev", type: "episode", parentIndex: 1, index: 1, viewCount: 2, viewOffset: 0, originallyAvailableAt: "2026-01-01" },
          { ratingKey: "p-target", type: "episode", parentIndex: 1, index: 2, viewCount: 0, viewOffset: 0, originallyAvailableAt: "2026-01-02" },
        ] } };
      } else if (url.pathname === "/hubs/continueWatching") {
        body = { MediaContainer: { Hub: [{ Metadata: plexFeed }] } };
      }
    } else if (url.hostname === "emby-shown.test") {
      if (url.pathname === "/Users/e-user/Items/Resume") {
        status = embyFeedStatus;
        body = { Items: embyFeed, TotalRecordCount: embyFeed.length };
      } else if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
        body = { Items: [{ Id: "e-series", Type: "Series", Name: "Shown Rail", ProviderIds: { Tmdb: "shown-rail" } }] };
      } else if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("ParentId") === "e-series") {
        const episodes = [
          { Id: "e-prev", Type: "Episode", SeriesName: "Shown Rail", ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: true, PlaybackPositionTicks: 0 } },
          { Id: "e-target", Type: "Episode", SeriesName: "Shown Rail", ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2026-01-02", UserData: { Played: false, PlaybackPositionTicks: 0 } },
        ];
        body = { Items: episodes, TotalRecordCount: episodes.length };
      } else if (url.pathname === "/Users/e-user/Items/e-target") {
        body = { Id: "e-target", UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 0 } };
      }
    }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const config = {
    plex: { baseUrl: "http://plex-shown.test", token: "plex-token" },
    emby: { baseUrl: "http://emby-shown.test", apiKey: "emby-key", userId: "e-user" },
  };
  const run = (provider, providerItemId) => refreshProviderRail({ provider, config, targets: [{ item, providerItemId }] });
  const writes = () => calls.filter((call) => call.method !== "GET" || /scrobble/.test(call.url.pathname));
  return { run, writes };
}

test("a target already in Plex Continue Watching leaves the predecessor untouched", async (t) => {
  const { run, writes } = fixture(t, { plexFeed: [{ ratingKey: "p-target", type: "episode" }] });
  const result = await run("plex", "p-target");
  assert.equal(result.refreshed_count, 0);
  assert.match(JSON.stringify(result.results), /already shown/);
  assert.equal(writes().length, 0);
});

test("a target missing from Plex Continue Watching still refreshes the predecessor", async (t) => {
  const { run, writes } = fixture(t, { plexFeed: [{ ratingKey: "someone-else", type: "episode" }] });
  const result = await run("plex", "p-target");
  assert.equal(result.refreshed_count, 1);
  assert.ok(writes().some((call) => call.url.pathname === "/:/unscrobble" && call.url.searchParams.get("key") === "p-prev"));
  assert.ok(writes().some((call) => call.url.pathname === "/:/scrobble" && call.url.searchParams.get("key") === "p-prev"));
});

test("a target already in Emby Continue Watching is not refreshed", async (t) => {
  const { run, writes } = fixture(t, { embyFeed: [{ Id: "e-target", Type: "Episode", UserData: { PlaybackPositionTicks: 0 } }] });
  const result = await run("emby", "e-target");
  assert.equal(result.refreshed_count, 0);
  assert.equal(writes().length, 0);
});

test("an unreadable feed falls back to refreshing the predecessor as before", async (t) => {
  const { run, writes } = fixture(t, { embyFeedStatus: 500 });
  const result = await run("emby", "e-target");
  assert.equal(result.refreshed_count, 1);
  assert.ok(writes().some((call) => call.method === "DELETE" && call.url.pathname.endsWith("/PlayedItems/e-prev")));
  assert.ok(writes().some((call) => call.method === "POST" && call.url.pathname.endsWith("/PlayedItems/e-prev")));
});
