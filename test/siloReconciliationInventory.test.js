import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-silo-reconciliation-");
const { createSiloReconciliationAdapter } = await import("../server/src/utils/siloReconciliationInventory.js");
const { fetchSiloPaged } = await import("../server/src/utils/siloClient.js");

const detailStub = async ({ contentId }) => ({ item: { versions: [{ file_id: `file-${contentId}` }] }, notFound: false });
const connection = { connectionId: "silo-test", config: { baseUrl: "https://example.test", apiKey: "test", profileId: "profile" } };
const options = { libraryIds: ["movies", "tv"], isCancelled: async () => false };

test("cancelling a Silo preview stops the next movie detail request", async () => {
  const reads = [];
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async () => ({ items: ["a", "b"].map(id => ({ id, type: "movie", played: false })) }),
    fetchDetail: async request => { reads.push(request.contentId); return detailStub(request); },
  });
  await assert.rejects(adapter.fetchPlayed(connection, { ...options, isCancelled: () => reads.length > 0 }), /cancelled/);
  assert.deepEqual(reads, ["a"]);
});

test("Silo inventory scans both states once and retains series identity and timestamped resume", async () => {
  const calls = [];
  const adapter = createSiloReconciliationAdapter({ fetchDetail: detailStub, fetchPaged: async (_url, _key, request) => {
    calls.push(request.path + ":" + request.query.library_id);
    if (request.path !== "/api/v2/catalog") assert.deepEqual(request.query, {});
    if (request.path === "/api/v2/catalog" && request.query.library_id === "movies") return { items: [{ id: "movie", type: "movie", title: "Film", imdb_id: "tt1234567", user_state: { played: false, position_ms: 12000, progress_updated_at: "2026-01-01T00:00:00Z" } }], nextCursor: "" };
    if (request.path === "/api/v2/catalog") return { items: [{ id: "show", type: "series", title: "Show", provider_ids: { imdb: "tt7654321" } }], nextCursor: "" };
    if (request.path.endsWith("/seasons")) return { items: [{ season_number: 1 }], nextCursor: "" };
    return { items: [{ id: "episode", episode_number: 2, user_state: { played: true } }], nextCursor: "" };
  } });
  const played = await adapter.fetchPlayed(connection, options);
  const unplayed = await adapter.fetchUnplayed(connection, options);
  assert.equal(calls.length, 4);
  assert.equal(played[0].media.ids.imdb, "tt7654321");
  assert.equal(played[0].media.ids.tmdb, undefined);
  assert.equal(played[0].media.episode, 2);
  assert.equal(unplayed[0].progress.positionMs, 12000);
  assert.equal(unplayed[0].progress.updatedAt, Date.parse("2026-01-01T00:00:00Z"));
});

test("Silo inventory fails closed for incomplete pages or missing watched flags", async () => {
  const truncated = createSiloReconciliationAdapter({ fetchPaged: async () => ({ items: [], nextCursor: "next" }) });
  await assert.rejects(truncated.fetchPlayed(connection, options), /incomplete/);
  const missing = createSiloReconciliationAdapter({ fetchDetail: detailStub, fetchPaged: async () => ({ items: [{ id: "m", type: "movie" }], nextCursor: "" }) });
  await assert.rejects(missing.fetchPlayed(connection, options), /explicit watched state/);
});

test("strict Silo pagination rejects malformed pages instead of treating them as an empty inventory", async () => {
  await assert.rejects(fetchSiloPaged("http://127.0.0.1:8090", "test", {
    path: "/api/v2/catalog", strictResponse: true,
    fetchImpl: async () => new Response(JSON.stringify({ error: "not an inventory" }), { status: 200, headers: { "Content-Type": "application/json" } }),
  }), /invalid inventory page/);
});

const tvOptions = { libraryIds: ["tv"], isCancelled: async () => false };
function detailAdapter({ seasonWatched, seriesWatched, detail }) {
  const detailCalls = [];
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async (_u, _k, r) => {
      if (r.path === "/api/v2/catalog") return { items: [{ id: "show", type: "series", title: "Show", imdb_id: "tt1", user_state: { watched_count: seriesWatched } }], nextCursor: "" };
      if (r.path.endsWith("/seasons")) return { items: [{ season_number: 1, user_data: { watched_count: seasonWatched } }], nextCursor: "" };
      return { items: [{ content_id: "e1", episode_number: 1 }, { content_id: "e2", episode_number: 2 }], nextCursor: "" };
    },
    fetchDetail: async (request) => { detailCalls.push(request.contentId); return detail(request.contentId); },
  });
  return { adapter, detailCalls };
}

test("Silo episode state comes from the per-item endpoint and must match season and series counts", async () => {
  const detail = (id) => ({ item: { user_state: { played: id === "e1" }, versions: [{ file_id: "f1" }, { file_id: "f2" }] }, notFound: false });
  const ok = detailAdapter({ seasonWatched: 1, seriesWatched: 1, detail });
  const played = await ok.adapter.fetchPlayed(connection, tvOptions);
  assert.deepEqual(ok.detailCalls.sort(), ["e1", "e2"]);
  assert.deepEqual(played.map((item) => item.itemId), ["e1"]);
  assert.deepEqual((await ok.adapter.normalize(played[0])).copies, ["f1", "f2"]);
  await assert.rejects(detailAdapter({ seasonWatched: 2, seriesWatched: 1, detail }).adapter.fetchPlayed(connection, tvOptions), /season watched count/);
  await assert.rejects(detailAdapter({ seasonWatched: 1, seriesWatched: 2, detail }).adapter.fetchPlayed(connection, tvOptions), /series watched count/);
});

test("Silo episode state fails closed when the per-item read is missing or has no played flag", async () => {
  await assert.rejects(detailAdapter({ detail: () => ({ item: null, notFound: true }) }).adapter.fetchPlayed(connection, tvOptions), /could not be read/);
  await assert.rejects(detailAdapter({ detail: () => ({ item: { user_state: {} }, notFound: false }) }).adapter.fetchPlayed(connection, tvOptions), /explicit watched state/);
  await assert.rejects(detailAdapter({ detail: () => { throw new Error("boom"); } }).adapter.fetchPlayed(connection, tvOptions), /boom/);
});

test("Silo movies take per-copy IDs from versions, parse content-id IDs and report verified completeness", async () => {
  const adapter = createSiloReconciliationAdapter({ fetchDetail: async () => ({ item: { versions: [{ file_id: "200" }, { file_id: "201" }] }, notFound: false }),
    fetchPaged: async () => ({ items: [
      { content_id: "movie-tmdb-1108427", type: "movie", title: "Moana", user_state: { played: true } },
      { content_id: "local-abc", type: "movie", title: "No IDs", user_state: { played: false } }], nextCursor: "" }) });
  assert.equal(adapter.verifiesCompleteness, true);
  const played = await adapter.fetchPlayed(connection, { libraryIds: ["movies"], isCancelled: async () => false });
  assert.equal(played[0].media.ids.tmdb, "1108427");
  assert.ok(!played[0].media.ids.imdb && !played[0].media.ids.tvdb);
  assert.deepEqual((await adapter.normalize(played[0])).copies, ["200", "201"]);
  const unplayed = await adapter.fetchUnplayed(connection);
  assert.equal(Object.values(unplayed[0].media.ids).filter(Boolean).length, 0);
  const failing = createSiloReconciliationAdapter({ fetchDetail: async () => ({ item: null, notFound: true }),
    fetchPaged: async () => ({ items: [{ content_id: "m", type: "movie", user_state: { played: true } }], nextCursor: "" }) });
  await assert.rejects(failing.fetchPlayed(connection, { libraryIds: ["movies"], isCancelled: async () => false }), /could not be read/);
});
