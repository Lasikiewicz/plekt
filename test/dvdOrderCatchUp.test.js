// A server can number a show in DVD order while Plekt's history has aired numbers. Catching up on watched episodes has to
// find the episode by its TVDB ID, because the same numbers name another episode.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-dvd-catch-up-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db, toJson } = await import("../server/src/db.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
__setOutboundDnsLookupForTest(async () => [{ address: "192.0.2.10", family: 4 }]);
test.after(() => __setOutboundDnsLookupForTest(null));
globalThis.fetch = async () => { throw new Error("offline"); };
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { applyWatchedStateToNewItem } = await import("../server/src/routes/newItemSync.js");
const { __resetEmbySeriesCache } = await import("../server/src/utils/embyClient.js");
const { __resetJellyfinSeriesCache } = await import("../server/src/utils/jellyfinClient.js");

const IDS = { imdb: "tt0149460", tmdb: "615", tvdb: "73871" };
// The DVD order swaps the first two episodes: aired 1 (TVDB 901) is DVD 2, and aired 2 (902) is DVD 1.
const swapped = { 1: 2, 2: 1, 3: 3 };
const orderOf = (number) => [1, 2, 3].map((n) => ({ id: Number(`90${n}`), seriesId: 73871, season: 1, episode: number(n), name: `Part ${n}`, runtime: 22 }));
const catalogue = { tvdbId: 73871, fetchedAt: Date.now() + 3_600_000, orders: { official: orderOf((n) => n), dvd: orderOf((n) => swapped[n]) } };
db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache(id,tvdb_id,title,details,updated_at_ms) VALUES(?,?,?,?,?)")
  .run("order_catalogue_v4_73871", "73871", "Futurama", toJson(catalogue), catalogue.fetchedAt);
db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order: "dvd", mappings: [] }), Date.now());
setShowSeasonSource(IDS.tvdb, "tvdb", { rowNumbering: "tvdb" });
// Aired 1 is watched, 2 and 3 never were.
await insertWatchRecord({ title: "Futurama - S01E01", show_title: "Futurama", media_type: "episode", source: "manual", season: 1, episode: 1,
  tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb, imdb_id: IDS.imdb, watched_at: "2026-01-02T10:00:00.000Z", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: success",
  watch_provenance: { episode_order: { tvdbId: IDS.tvdb, dvdId: 901, airedId: 901, order: "dvd" } } }, { prefetch: false });

function server(t, provider, { seriesIds = { Imdb: IDS.imdb, Tmdb: IDS.tmdb, Tvdb: IDS.tvdb }, noEpisodeIds = false } = {}) {
  const state = { seriesId: "series-old", played: [] };
  const episodes = () => [1, 2, 3].map((n) => ({ Id: `${state.seriesId}-tvdb90${n}`, Type: "Episode", Name: `Part ${n}`, SeriesName: "Futurama", SeriesId: state.seriesId,
    ParentIndexNumber: 1, IndexNumber: swapped[n], ProviderIds: noEpisodeIds ? {} : { Tvdb: `90${n}` }, UserData: { Played: false, PlayCount: 0 } }));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  __resetEmbySeriesCache();
  __resetJellyfinSeriesCache();
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input?.url || input));
    const list = (Items) => Response.json({ Items, TotalRecordCount: Items.length });
    const show = { Id: state.seriesId, Type: "Series", Name: "Futurama", ProviderIds: seriesIds };
    const method = String(options.method || "GET").toUpperCase();
    const playedItem = url.pathname.match(/PlayedItems\/([^/]+)$/)?.[1];
    if (playedItem && method === "POST") { state.played.push(playedItem); return Response.json({}); }
    if (url.searchParams.get("AnyProviderIdEquals") || url.searchParams.get("SearchTerm")) return list(/Series/.test(url.searchParams.get("IncludeItemTypes") || "") ? [show] : []);
    const container = url.searchParams.get("ParentId") || url.pathname.match(/Shows\/([^/]+)\/Episodes/)?.[1];
    if (container) return container === state.seriesId ? list(episodes()) : new Response("gone", { status: 404 });
    if (url.pathname.endsWith(`/Items/${state.seriesId}`)) return Response.json(show);
    const item = episodes().find((entry) => url.pathname.endsWith(`/Items/${entry.Id}`));
    return item ? Response.json(item) : list([]);
  };
  const config = { [provider]: { baseUrl: `http://dvd-${provider}-${Math.random().toString(36).slice(2)}.test`, apiKey: "k", userId: "u" } };
  return { state, config, episodes };
}
const catchUp = async (config, provider, episodes, extra = {}) => {
  const marked = [];
  const result = await reconcileAvailableWatchedItems(config, {
    clients: { [provider]: { fetch: async () => episodes } }, keptPositions: [],
    markWatched: async (media) => { marked.push(media); return { status: "success" }; }, ...extra,
  });
  return { marked, result };
};

for (const provider of ["emby", "jellyfin"]) {
  test(`the scheduled catch-up marks the watched episode of a DVD-order show on ${provider}, not the one with its numbers`, async (t) => {
    const { config, episodes } = server(t, provider);
    const { marked } = await catchUp(config, provider, episodes());
    assert.deepEqual(marked.map((media) => media.provider_items[provider]), [["series-old-tvdb901"]]);
    assert.equal(marked[0].episode, 1, "with its aired number");
  });

  test(`the catch-up on ${provider} writes only to that episode`, async (t) => {
    const { state, config, episodes } = server(t, provider);
    const { result } = await catchUp(config, provider, episodes(), { markWatched: null, loopStore: createLoopStore() });
    assert.equal(result.marked, 1);
    assert.deepEqual([...new Set(state.played)], ["series-old-tvdb901"]);
  });

  test(`a DVD-order show that is removed and added again on ${provider} is marked at once`, async (t) => {
    const { state, config, episodes } = server(t, provider);
    const added = () => {
      const [item] = episodes();
      return applyWatchedStateToNewItem({ type: "episode", phase: "added", source: provider, title: "Futurama - S01E02", show_title: "Futurama", season: 1, episode: 2,
        ids: IDS, show_tvdb_id: IDS.tvdb, itemId: item.Id, seriesItemId: item.SeriesId, isValid: true }, config);
    };
    assert.equal((await added()).applied, true);
    state.seriesId = "series-new";
    const again = await added();
    assert.equal(again.applied, true, again.reason);
    assert.deepEqual([...new Set(state.played)], ["series-old-tvdb901", "series-new-tvdb901"]);
  });
}

test("the scheduled catch-up marks nothing of a DVD-order show whose episodes are not proven", async (t) => {
  const { config, episodes } = server(t, "emby", { noEpisodeIds: true });
  const { marked, result } = await catchUp(config, "emby", episodes());
  assert.deepEqual(marked, []);
  assert.equal(result.providers.emby.skipped, 3);
});

test("a show with the same title in aired order keeps its own numbers", async (t) => {
  const { config, episodes } = server(t, "emby", { seriesIds: { Tmdb: "999", Tvdb: "88888" } });
  let asked = 0;
  const { marked } = await catchUp(config, "emby", episodes(), { resolveOrder: async (media) => { asked += 1; return media; } });
  assert.equal(asked, 0);
  assert.deepEqual(marked, []);
});
