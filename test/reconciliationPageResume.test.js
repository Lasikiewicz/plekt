import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-page-resume-");
const { fetchEmbyWatchedItems, fetchEmbyLibraryItems } = await import("../server/src/utils/embyClient.js");
const { fetchJellyfinWatchedItems, fetchJellyfinLibraryItems } = await import("../server/src/utils/jellyfinClient.js");
const { fetchPlexWatchedItems, fetchPlexLibraryItems } = await import("../server/src/utils/plexClient.js");
const { fetchSiloPaged } = await import("../server/src/utils/siloClient.js");
const { createSiloReconciliationAdapter } = await import("../server/src/utils/siloReconciliationInventory.js");

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => handler(new URL(String(input)));
  try { return await run(); } finally { globalThis.fetch = original; }
}
const ids = (items, key) => items.map((item) => item[key]);

// For each provider: scan once and keep every page's raw response, then resume from a
// middle page: only later pages are requested and the result is identical.
const providers = [
  { label: "Plex watched", size: 200, total: 450, key: "ratingKey", startParam: "X-Plex-Container-Start",
    config: { baseUrl: "https://plex-resume.example.test", token: "t" }, fn: fetchPlexWatchedItems,
    serve: (url, items, total) => (url.pathname === "/library/sections" ? json({ MediaContainer: { Directory: [{ key: "1", type: "movie" }] } })
      : json({ MediaContainer: { totalSize: total, Metadata: items.slice(Number(url.searchParams.get("X-Plex-Container-Start")), Number(url.searchParams.get("X-Plex-Container-Start")) + 200) } })),
    item: (i) => ({ ratingKey: `r${i}`, viewCount: 1 }) },
  { label: "Plex unplayed", size: 200, total: 450, key: "ratingKey", startParam: "X-Plex-Container-Start",
    config: { baseUrl: "https://plex-resume.example.test", token: "t" }, fn: fetchPlexLibraryItems,
    serve: (url, items, total) => (url.pathname === "/library/sections" ? json({ MediaContainer: { Directory: [{ key: "1", type: "movie" }] } })
      : json({ MediaContainer: { totalSize: total, Metadata: items.slice(Number(url.searchParams.get("X-Plex-Container-Start")), Number(url.searchParams.get("X-Plex-Container-Start")) + 200) } })),
    item: (i) => ({ ratingKey: `r${i}` }) },
  ...[["Emby", fetchEmbyWatchedItems, fetchEmbyLibraryItems, "https://emby-resume.example.test"], ["Jellyfin", fetchJellyfinWatchedItems, fetchJellyfinLibraryItems, "https://jf-resume.example.test"]]
    .flatMap(([name, watched, library, baseUrl]) => [["watched", watched], ["unplayed", library]].map(([feed, fn]) => ({
      label: `${name} ${feed}`, size: 500, total: 1200, key: "Id", startParam: "StartIndex", config: { baseUrl, apiKey: "k", userId: "u" }, fn,
      serve: (url, items, total) => { const start = Number(url.searchParams.get("StartIndex")); return json({ Items: items.slice(start, start + 500), TotalRecordCount: total, StartIndex: start }); },
      item: (i) => ({ Id: `i${i}` }) }))),
];

for (const p of providers) {
  const items = Array.from({ length: p.total }, (_, i) => p.item(i));
  const run = (options, source = items, total = source.length, starts = []) => withFetch((url) => {
    if (url.searchParams.has(p.startParam)) starts.push(Number(url.searchParams.get(p.startParam)));
    return p.serve(url, source, total);
  }, () => p.fn(p.config, { strict: true, libraryIds: ["1"], ...options }));

  test(`${p.label}: resumes from a middle page, requesting only later pages, with the same result`, async () => {
    const raws = [];
    const full = await run({ onPage: (page) => raws.push(page) });
    assert.equal(raws.length, 3);
    assert.ok(raws.every((page) => page.raw && page.replayed === false));
    const starts = [];
    const replayedFlags = [];
    const resumed = await run({ resumePage: ({ cursorIn }) => raws.find((page) => page.cursorIn === cursorIn && page.cursorIn < p.size * 2)?.raw ?? null, onPage: (page) => replayedFlags.push(page.replayed) }, items, items.length, starts);
    assert.deepEqual(starts, [p.size * 2], "only the page after the persisted ones is requested");
    assert.deepEqual(replayedFlags, [true, true, false]);
    assert.deepEqual(ids(resumed, p.key), ids(full, p.key));
  });

  test(`${p.label}: a total that changed since the checkpoint fails closed`, async () => {
    const raws = [];
    await run({ onPage: (page) => raws.push(page) });
    const grown = [...items, p.item(9999)];
    await assert.rejects(run({ resumePage: ({ cursorIn }) => (cursorIn < p.size * 2 ? raws.find((page) => page.cursorIn === cursorIn)?.raw : null) }, grown), /completeness|incomplete|verified/);
  });

  test(`${p.label}: a live page overlapping a persisted page fails closed`, async () => {
    const raws = [];
    await run({ onPage: (page) => raws.push(page) });
    // The server now repeats the first page's items where the third page should be.
    const shifted = [...items.slice(0, p.size * 2), ...items.slice(0, p.total - p.size * 2)];
    await assert.rejects(run({ resumePage: ({ cursorIn }) => (cursorIn < p.size * 2 ? raws.find((page) => page.cursorIn === cursorIn)?.raw : null) }, shifted), /duplicate|invalid item state|completeness|incomplete|paging|verified/);
  });
}

test("Silo list pages resume from the stored cursor and replay through the same checks", async () => {
  const pages = { "": { items: [{ id: "a" }], page: { next_cursor: "c1", has_more: true } }, c1: { items: [{ id: "b" }], page: { next_cursor: "c2", has_more: true } }, c2: { items: [{ id: "c" }], page: { has_more: false } } };
  const live = [];
  const fetchImpl = async (url) => { const cursor = new URL(String(url)).searchParams.get("cursor") || ""; live.push(cursor); return json(pages[cursor]); };
  const raws = [];
  const full = await fetchSiloPaged("http://127.0.0.1:8090", "k", { path: "/api/v2/catalog", strictResponse: true, fetchImpl, onPage: (p) => raws.push(p) });
  assert.deepEqual(raws.map((p) => p.cursorIn), ["", "c1", "c2"]);
  live.length = 0;
  const resumed = await fetchSiloPaged("http://127.0.0.1:8090", "k", { path: "/api/v2/catalog", strictResponse: true, fetchImpl,
    resumePage: ({ cursorIn }) => raws.find((p) => p.cursorIn === cursorIn && cursorIn !== "c2")?.raw ?? null });
  assert.deepEqual(live, ["c2"]);
  assert.deepEqual(resumed.items, full.items);
  // A continuation that loops back on a stored cursor is still rejected.
  const looping = { ...pages, c2: { items: [{ id: "c" }], page: { next_cursor: "c1", has_more: true } } };
  await assert.rejects(fetchSiloPaged("http://127.0.0.1:8090", "k", { path: "/p", strictResponse: true, fetchImpl: async (url) => json(looping[new URL(String(url)).searchParams.get("cursor") || ""]),
    resumePage: ({ cursorIn }) => raws.find((p) => p.cursorIn === cursorIn && cursorIn !== "c2")?.raw ?? null }), /continuation cursor/);
});

test("Silo per-item detail reads resume: stored details are replayed and only the rest are read", async () => {
  const episodes = Array.from({ length: 6 }, (_, i) => ({ content_id: `e${i}`, episode_number: i + 1 }));
  const detailCalls = [];
  const build = () => createSiloReconciliationAdapter({
    fetchPaged: async (_u, _k, r) => {
      const page = r.path === "/api/v2/catalog" ? { items: [{ id: "show", type: "series", title: "Show", imdb_id: "tt1", user_state: { watched_count: 3 } }] }
        : r.path.endsWith("/seasons") ? { items: [{ season_number: 1, user_data: { watched_count: 3 } }] } : { items: episodes };
      return { ...page, nextCursor: "" };
    },
    fetchDetail: async ({ contentId }) => { detailCalls.push(contentId); return { item: { user_state: { played: Number(contentId.slice(1)) % 2 === 0 }, versions: [{ file_id: `f-${contentId}` }] } }; },
  });
  const stored = [];
  const connection = { connectionId: "s", config: { baseUrl: "https://silo.example.test", apiKey: "k", profileId: "p" } };
  const first = build();
  const played = await first.fetchPlayed(connection, { libraryIds: ["tv"], isCancelled: async () => false, onPage: (p) => p.detail && stored.push(p) });
  assert.equal(stored.length, 6);
  detailCalls.length = 0;
  const second = build();
  const keep = new Set(stored.slice(0, 4).map((p) => p.detail));
  const replayedFlags = [];
  const resumed = await second.fetchPlayed(connection, { libraryIds: ["tv"], isCancelled: async () => false,
    resumePage: ({ detail }) => (detail && keep.has(detail) ? stored.find((p) => p.detail === detail).raw : null), onPage: (p) => p.detail && replayedFlags.push(p.replayed) });
  assert.deepEqual(detailCalls.sort(), ["e4", "e5"], "only the unstored items are read");
  assert.equal(replayedFlags.filter(Boolean).length, 4);
  assert.deepEqual(resumed.map((i) => i.itemId), played.map((i) => i.itemId));
});
