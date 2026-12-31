import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-silo-shared-episodes-");
const { createSiloReconciliationAdapter } = await import("../server/src/utils/siloReconciliationInventory.js");
const { fetchSiloHistoryCatalogItems, findSiloItem, resolveSiloCatalogTarget } = await import("../server/src/utils/siloSyncClient.js");
const { DEFAULT_CLIENTS } = await import("../server/src/utils/forceSyncPlanner.js");

// Silo lists a file holding several episodes (S01E01-E02) as the row of its first episode, with the
// later ones under spanned_episodes and no watched state for them. Its season counts include them all.
const connection = { connectionId: "silo-test", config: { baseUrl: "https://silo.test", apiKey: "test", profileId: "profile" } };
const options = { libraryIds: ["tv"], isCancelled: async () => false };
const row = (n, played, parts = []) => ({
  content_id: `e${n}`, season_number: 1, episode_number: n, title: `Episode ${n}`, files: [{ file_id: `f${n}` }],
  ...(played ? { user_data: { played: true } } : {}),
  ...(parts.length ? { episode_number_end: parts.at(-1), spanned_episodes: parts.map((p) => ({ content_id: `e${p}`, episode_number: p, title: `Episode ${p}` })) } : {}),
});

async function scan({ watched, total, rows, seen, reads = [] }) {
  const adapter = createSiloReconciliationAdapter({
    fetchPaged: async (_u, _k, r) => {
      if (r.path === "/api/v2/catalog") return { items: [{ id: "show", type: "series", title: "Shared Show", tvdb_id: "1" }], nextCursor: "" };
      if (r.path.endsWith("/seasons")) return { items: [{ season_number: 1, user_data: { watched_count: watched, unplayed_count: total - watched } }], nextCursor: "" };
      return { items: rows, nextCursor: "" };
    },
    fetchDetail: async ({ contentId }) => { reads.push(contentId); return { item: { user_state: { played: seen.includes(contentId) }, versions: [{ file_id: `file-${contentId}` }] }, notFound: false }; },
  });
  const played = await adapter.fetchPlayed(connection, options);
  const unplayed = await adapter.fetchUnplayed(connection);
  const numbers = (items) => items.map((item) => item.media.episode).sort((a, b) => a - b);
  return { played: numbers(played), unplayed: numbers(unplayed), items: [...played, ...unplayed] };
}

test("a watched two-episode file counts both episodes", async () => {
  const result = await scan({ watched: 2, total: 3, rows: [row(1, true, [2]), row(3)], seen: ["e1", "e2"] });
  assert.deepEqual([result.played, result.unplayed], [[1, 2], [3]]);
  const second = result.items.find((item) => item.itemId === "e2");
  assert.deepEqual([second.media.season, second.media.episode, second.media.title], [1, 2, "Shared Show"]);
});

test("an unwatched two-episode file lists both episodes as unwatched", async () => {
  const result = await scan({ watched: 0, total: 3, rows: [row(1, false, [2]), row(3)], seen: [] });
  assert.deepEqual([result.played, result.unplayed], [[], [1, 2, 3]]);
});

test("a partly watched shared file keeps each episode's own state", async () => {
  const first = await scan({ watched: 1, total: 2, rows: [row(1, true, [2])], seen: ["e1"] });
  assert.deepEqual([first.played, first.unplayed], [[1], [2]]);
  const second = await scan({ watched: 1, total: 2, rows: [row(1, false, [2])], seen: ["e2"] });
  assert.deepEqual([second.played, second.unplayed], [[2], [1]]);
});

test("a file holding more than two episodes counts them all", async () => {
  const result = await scan({ watched: 4, total: 5, rows: [row(1, true, [2, 3, 4]), row(5)], seen: ["e1", "e2", "e3", "e4"] });
  assert.deepEqual([result.played, result.unplayed], [[1, 2, 3, 4], [5]]);
});

test("ordinary files still need no episode detail reads, and an episode with its own row is not doubled", async () => {
  const reads = [];
  const plain = await scan({ watched: 1, total: 2, rows: [row(1, true), row(2)], seen: ["e1"], reads });
  assert.deepEqual([plain.played, plain.unplayed, reads], [[1], [2], []]);
  const own = await scan({ watched: 2, total: 2, rows: [row(1, true, [2]), row(2, true)], seen: ["e1", "e2"] });
  assert.deepEqual([own.played, own.unplayed], [[1, 2], []]);
});

test("a real mismatch still stops the library and names the show and season", async () => {
  await assert.rejects(scan({ watched: 2, total: 2, rows: [row(1, true), row(2)], seen: ["e1"] }), /Shared Show, season 1.*2.*1/);
  await assert.rejects(scan({ watched: 3, total: 3, rows: [row(1, true, [2])], seen: ["e1", "e2"] }), /Shared Show, season 1.*3.*2/);
});

// Minimal Silo over HTTP for the readers that build their own requests.
const seenOnServer = new Set(["e1", "e2"]);
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const siloFetch = async (input) => {
  const { pathname } = new URL(String(input?.url || input));
  if (pathname.endsWith("/seasons")) return json({ items: [{ season_number: 1 }] });
  if (pathname.endsWith("/seasons/1/episodes")) return json({ items: [row(1, true, [2, 3])] });
  const detail = /\/catalog\/items\/(e\d)$/.exec(pathname);
  if (detail) return json({ content_id: detail[1], type: "episode", season_number: 1, episode_number: Number(detail[1][1]), user_state: { played: seenOnServer.has(detail[1]) } });
  if (pathname.endsWith("/catalog")) return json({ items: [{ content_id: "show", type: "series", title: "Shared Show", tvdb_id: "71", user_state: { watched_count: 2, unplayed_count: 1 } }] });
  if (/libraries/.test(pathname)) return json({ items: [{ id: "tv", name: "TV", type: "series" }], libraries: [{ id: "tv", name: "TV", type: "series" }] });
  return json({ items: [] });
};

test("looking up a later episode of a shared file finds that episode, not the first one", async () => {
  const media = { type: "episode", title: "Shared Show", season: 1, episode: 2, showTvdbId: "71", series_tvdb_id: "71" };
  const found = await findSiloItem({ ...connection.config }, media, { fetchImpl: siloFetch });
  assert.equal(found?.contentId, "e2");
  const target = await resolveSiloCatalogTarget({ baseUrl: "https://silo.test", apiKey: "test", profileId: "profile", media, selectedLibraryIds: ["tv"], fetchImpl: siloFetch });
  assert.equal(target?.contentId, "e2");
});

test("history rows for a later episode of a shared file get their catalogue entry", async () => {
  const history = [{ completed: true, item: "e2", identity: { type: "episode", season_number: 1, series_tvdb_id: "71" } }];
  const items = await fetchSiloHistoryCatalogItems("https://silo.test", "test", { profileId: "profile", history, libraryIds: ["tv"], fetchImpl: siloFetch });
  const episode = items.find((item) => item.content_id === "e2");
  assert.deepEqual([episode?.type, episode?.season_number, episode?.episode_number, episode?.series_tvdb_id], ["episode", 1, 2, "71"]);
});

test("Force Sync reads each episode of a shared file with its own watched state", async (t) => {
  t.mock.method(globalThis, "fetch", siloFetch);
  const watched = await DEFAULT_CLIENTS.fetchSiloWatchedItems({ baseUrl: "https://silo.test", apiKey: "test", profileId: "profile" }, { libraryIds: ["tv"], includeTimestamps: false });
  assert.deepEqual(watched.map((item) => [item.contentId, item.season, item.episode]), [["e1", 1, 1], ["e2", 1, 2]]);
});
