import test from "node:test";
import assert from "node:assert/strict";

import { fetchEmbyResumableItems } from "../server/src/utils/embyClient.js";
import { fetchJellyfinResumableItems } from "../server/src/utils/jellyfinClient.js";
import { fetchPlexContinueWatchingItems } from "../server/src/utils/plexClient.js";

const adapters = [
  {
    name: "Emby",
    fetch: fetchEmbyResumableItems,
    config: { baseUrl: "https://emby.example.test", apiKey: "key", userId: "user" },
    nativePath: "/Users/user/Items/Resume",
  },
  {
    name: "Jellyfin",
    fetch: fetchJellyfinResumableItems,
    config: { baseUrl: "https://jellyfin.example.test", apiKey: "key", userId: "user" },
    nativePath: "/Users/user/Items/Resume",
  },
];

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

for (const adapter of adapters) {
  test(`${adapter.name} native resume observation reports complete raw snapshots`, async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => response({ Items: [{ Id: "native-1" }, { Id: "native-2" }], TotalRecordCount: 2 });
    t.after(() => { globalThis.fetch = originalFetch; });

    let observed;
    const items = await adapter.fetch(adapter.config, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
    assert.deepEqual(items.map((item) => item.Id), ["native-1", "native-2"]);
    assert.deepEqual(observed, { items, complete: true });
  });

  test(`${adapter.name} native fallback is never observed as a native snapshot`, async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname === adapter.nativePath) return response({}, 404);
      return response({ Items: [{ Id: "legacy-1" }], TotalRecordCount: 1 });
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const observed = [];
    const items = await adapter.fetch(adapter.config, { onNativeSnapshot: (snapshot) => observed.push(snapshot) });
    assert.deepEqual(items.map((item) => item.Id), ["legacy-1"]);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].complete, false);
    assert.deepEqual(observed[0].items, []);
    assert.equal(calls.length, 2);
  });

  test(`${adapter.name} capped or malformed native reads cannot authorize a complete snapshot`, async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => response({ Items: [{ Id: "native-1" }, { Name: "missing-id" }], TotalRecordCount: 2 });
    t.after(() => { globalThis.fetch = originalFetch; });

    const observed = [];
    await adapter.fetch(adapter.config, { limit: 1, onNativeSnapshot: (snapshot) => observed.push(snapshot) });
    assert.equal(observed.length, 1);
    assert.equal(observed[0].complete, false);
    assert.equal(observed[0].items.length, 2);
  });

  test(`${adapter.name} paginated native failure reports only an incomplete snapshot`, async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get("StartIndex") === "100") return response({ error: "temporary failure" }, 503);
      return response({
        Items: Array.from({ length: 100 }, (_, index) => ({ Id: `native-${index}` })),
        TotalRecordCount: 101,
        StartIndex: 0,
      });
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    let observed;
    await assert.rejects(adapter.fetch(adapter.config, { onNativeSnapshot: (snapshot) => { observed = snapshot; } }), /status 503/);
    assert.equal(observed.complete, false);
    assert.equal(observed.items.length, 100);
  });
}

const plexConfig = { baseUrl: "https://plex.example.test", token: "key" };

test("Plex native hub observation accepts one complete counted rail and preserves raw rows", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const rawItems = [
    { ratingKey: "movie-1", type: "movie" },
    { ratingKey: "episode-1", type: "episode" },
    { ratingKey: "other-1", type: "clip" },
  ];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    return response({
      MediaContainer: {
        size: 1,
        allowSync: true,
        identifier: "com.plexapp.plugins.library",
        Hub: [{ size: 3, more: false, Metadata: rawItems }],
      },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  let observed;
  const items = await fetchPlexContinueWatchingItems(plexConfig, {
    onNativeSnapshot: (snapshot) => { observed = snapshot; },
  });
  assert.deepEqual(items.map((item) => item.ratingKey), ["movie-1", "episode-1"]);
  assert.deepEqual(observed, { items: rawItems, complete: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get("count"), "100");
  assert.equal(calls[0].searchParams.has("X-Plex-Container-Start"), false);
  assert.equal(calls[0].searchParams.has("X-Plex-Container-Size"), false);
});

test("Plex native hub without explicit row size and more flag is incomplete", async (t) => {
  const originalFetch = globalThis.fetch;
  const rawItems = Array.from({ length: 10 }, (_, index) => ({ ratingKey: `item-${index}`, type: "movie" }));
  globalThis.fetch = async () => response({ MediaContainer: { size: 1, Hub: [{ Metadata: rawItems }] } });
  t.after(() => { globalThis.fetch = originalFetch; });

  let observed;
  await fetchPlexContinueWatchingItems(plexConfig, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
  assert.equal(observed.complete, false);
  assert.deepEqual(observed.items, rawItems);
});

test("Plex native hub rejects inconsistent row size, malformed IDs, and multiple rails", async (t) => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { size: 1, more: false, Metadata: [{ ratingKey: "row-1", type: "movie" }, { ratingKey: "row-2", type: "movie" }] },
    { size: 1, more: false, Metadata: [{ type: "movie" }] },
  ];
  t.after(() => { globalThis.fetch = originalFetch; });

  for (const Hub of [
    [cases[0]],
    [cases[1]],
    [cases[0], { size: 0, more: false, Metadata: [] }],
  ]) {
    globalThis.fetch = async () => response({ MediaContainer: { size: 1, Hub } });
    let observed;
    await fetchPlexContinueWatchingItems(plexConfig, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
    assert.equal(observed.complete, false);
  }
});

test("Plex duplicate native rating keys cannot complete a counted rail", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response({
    MediaContainer: {
      size: 1,
      Hub: [{ size: 2, more: false, Metadata: [
        { ratingKey: "duplicate", type: "movie" },
        { ratingKey: "duplicate", type: "movie" },
      ] }],
    },
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  let observed;
  await fetchPlexContinueWatchingItems(plexConfig, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
  assert.equal(observed.items.length, 2);
  assert.equal(observed.complete, false);
});

test("Plex native more=true invalidates the snapshot and retries ordinary paginated progress", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.searchParams.get("count") === "100") {
      return response({
        MediaContainer: {
          size: 1,
          Hub: [{ size: 100, more: true, Metadata: Array.from({ length: 100 }, (_, index) => ({ ratingKey: `capped-${index}`, type: "movie" })) }],
        },
      });
    }
    const start = Number(url.searchParams.get("X-Plex-Container-Start") || 0);
    return response({
      MediaContainer: {
        totalSize: 2,
        Hub: [{ Metadata: [{ ratingKey: start === 0 ? "legacy-1" : "legacy-2", type: "movie" }] }],
      },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  let observed;
  const items = await fetchPlexContinueWatchingItems(plexConfig, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
  assert.deepEqual(items.map((item) => item.ratingKey), ["legacy-1", "legacy-2"]);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].searchParams.get("count"), "100");
  assert.equal(calls[0].searchParams.has("X-Plex-Container-Start"), false);
  assert.equal(calls[0].searchParams.has("X-Plex-Container-Size"), false);
  assert.equal(calls[1].searchParams.get("X-Plex-Container-Start"), "0");
  assert.equal(calls[2].searchParams.get("X-Plex-Container-Start"), "100");
  assert.equal(observed.complete, false);
  assert.equal(observed.items.length, 100);
});

test("Plex native rail at the requested count is incomplete even when more is false", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response({
    MediaContainer: {
      size: 1,
      Hub: [{ size: 100, more: false, Metadata: Array.from({ length: 100 }, (_, index) => ({ ratingKey: `item-${index}`, type: "movie" })) }],
    },
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  let observed;
  await fetchPlexContinueWatchingItems(plexConfig, { onNativeSnapshot: (snapshot) => { observed = snapshot; } });
  assert.equal(observed.complete, false);
  assert.equal(observed.items.length, 100);
});
