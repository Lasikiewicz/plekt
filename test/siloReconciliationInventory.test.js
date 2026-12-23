import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-silo-reconciliation-");
const { createSiloReconciliationAdapter } = await import("../server/src/utils/siloReconciliationInventory.js");
const { fetchSiloPaged } = await import("../server/src/utils/siloClient.js");
const { fetchSiloCatalogItemDetail } = await import("../server/src/utils/siloSyncClient.js");

const detailStub = async ({ contentId }) => ({ item: { versions: [{ file_id: `file-${contentId}` }] }, notFound: false });
const connection = { connectionId: "silo-test", config: { baseUrl: "https://example.test", apiKey: "test", profileId: "profile" } };
const options = { libraryIds: ["movies", "tv"], isCancelled: async () => false };

test("a Silo detail body timeout reaches the retry handler", async () => {
  const timeout = Object.assign(new Error("body timeout"), { code: "UPSTREAM_TIMEOUT" });
  await assert.rejects(fetchSiloCatalogItemDetail({
    baseUrl: "http://127.0.0.1:8090", apiKey: "test", contentId: "a",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => { throw timeout; } }),
  }), error => error === timeout);
});

test("Silo rejects a truncated progress feed and never retries a cancelled detail", async () => {
  const fetchPaged = async () => ({ items: [{ id: "a", type: "movie", played: false }] });
  const incomplete = createSiloReconciliationAdapter({
    fetchPaged, fetchDetail: detailStub, fetchProgress: async () => ({ truncated: true, items: [] }),
  });
  await assert.rejects(incomplete.fetchPlayed(connection, options), /progress feed is incomplete/);
  let attempts = 0;
  const cancelled = createSiloReconciliationAdapter({
    fetchPaged, fetchDetail: async () => {
      attempts++;
      throw Object.assign(new Error("timeout"), { code: "UPSTREAM_TIMEOUT" });
    },
  });
  await assert.rejects(cancelled.fetchPlayed(connection, { ...options, isCancelled: () => attempts > 0 }), /cancelled/);
  assert.equal(attempts, 1);
});

test("Silo retries just the timed-out detail and identifies persistent failures", async () => {
  const reads = [];
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async () => ({ items: ["a", "b"].map(id => ({ id, type: "movie", played: false })) }),
    fetchDetail: async request => {
      assert.equal(request.timeoutMs, 30000);
      reads.push(request.contentId);
      if (request.contentId === "b") throw Object.assign(new Error("timeout"), { code: "UPSTREAM_TIMEOUT" });
      return detailStub(request);
    },
  });
  const messages = [];
  await assert.rejects(adapter.fetchPlayed(connection, { ...options, log: msg => messages.push(msg) }), /library movies item b .*attempt 2.*timeout/);
  assert.deepEqual(messages, ["Retrying Silo library movies item b after UPSTREAM_TIMEOUT"]);
  assert.deepEqual(reads, ["a", "b", "b"]);
});

test("Silo recovers a slow detail and joins timestamped seconds by exact profile library and item", async () => {
  let attempts = 0;
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async (_url, _key, { path }) => {
      if (path.endsWith("/catalog")) return { items: [{ id: "show", type: "series" }] };
      if (path.endsWith("/seasons")) return { items: [{ season_number: 14 }] };
      return { items: [{ id: "oak", episode_number: 3 }, { id: "other", episode_number: 4 }] };
    },
    fetchDetail: async () => {
      if (++attempts === 1) throw Object.assign(new Error("timeout"), { code: "UPSTREAM_TIMEOUT" });
      return { item: { user_state: { played: false }, user_data: { position_seconds: 286 } } };
    },
    fetchProgress: async ({ profileId, libraryId }) => {
      assert.equal(profileId, "profile");
      assert.equal(libraryId, "tv");
      return { items: [
        { media_item_id: "oak", position_seconds: 286, updated_at: "2026-12-11T15:57:24Z" },
        { media_item_id: "other", position_seconds: 123 },
        { media_item_id: "foreign", position_seconds: 1, updated_at: "2026-12-12T00:00:00Z" },
      ] };
    },
  });
  await adapter.fetchPlayed(connection, { ...options, libraryIds: ["tv"] });
  const rows = await adapter.fetchUnplayed(connection);
  assert.equal(attempts, 3);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].progress, { positionMs: 286000, updatedAt: Date.parse("2026-12-11T15:57:24Z") });
  assert.equal(rows[1].progress, undefined);
});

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

function seasonListAdapter({ counts, episodes }) {
  const detailCalls = [];
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async (_u, _k, r) => {
      if (r.path === "/api/v2/catalog") return { items: [{ id: "show", type: "series", title: "Show", imdb_id: "tt1" }], nextCursor: "" };
      if (r.path.endsWith("/seasons")) return { items: [{ season_number: 1, user_data: counts }], nextCursor: "" };
      return { items: episodes, nextCursor: "" };
    },
    fetchDetail: async ({ contentId }) => { detailCalls.push(contentId); return { item: { user_state: { played: false }, versions: [{ file_id: "detail" }] }, notFound: false }; },
  });
  return { adapter, detailCalls };
}
const listed = (n, extra = {}) => ({ content_id: `e${n}`, episode_number: n, files: [{ file_id: `f${n}` }], ...extra });
const seen = { user_data: { played: true } };

test("Silo reads no episode details when the season counts account for every listed episode", async () => {
  const { adapter, detailCalls } = seasonListAdapter({ counts: { watched_count: 1, unplayed_count: 2 }, episodes: [listed(1, seen), listed(2), listed(3, { user_data: { played: false } })] });
  const played = await adapter.fetchPlayed(connection, tvOptions);
  const unplayed = await adapter.fetchUnplayed(connection);
  assert.deepEqual(detailCalls, []);
  assert.deepEqual(played.map((item) => [item.itemId, item.copies]), [["e1", ["f1"]]]);
  assert.deepEqual(unplayed.map((item) => [item.itemId, item.copies]), [["e2", ["f2"]], ["e3", ["f3"]]]);
});

test("Silo reads unflagged episodes one by one when the season list is not proven", async () => {
  const run = async (counts, episodes) => { const { adapter, detailCalls } = seasonListAdapter({ counts, episodes }); await adapter.fetchPlayed(connection, tvOptions).catch(() => {}); return detailCalls; };
  const episodes = [listed(1, seen), listed(2)];
  assert.deepEqual(await run({ watched_count: 1 }, episodes), ["e2"], "unplayed count missing");
  assert.deepEqual(await run(undefined, episodes), ["e2"], "no counts");
  assert.deepEqual(await run({ watched_count: 1, unplayed_count: 5 }, episodes), ["e2"], "episodes missing from the list");
  assert.deepEqual(await run({ watched_count: 2, unplayed_count: 0 }, episodes), ["e2"], "a watched episode is unflagged");
  assert.deepEqual(await run({ watched_count: 1, unplayed_count: 1 }, [listed(1, seen), listed(2, { files: undefined })]), ["e2"], "no file list");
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
