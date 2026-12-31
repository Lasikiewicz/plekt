import test from "node:test";
import assert from "node:assert/strict";

import { fetchEmbyWatchedItems } from "../server/src/utils/embyClient.js";
import { fetchJellyfinWatchedItems } from "../server/src/utils/jellyfinClient.js";
import { __setOutboundDnsLookupForTest } from "../server/src/utils/outbound.js";
import { applyTuningConfig, resetTuningForTests } from "../server/src/utils/tuning.js";

// The hosts do not exist, and asking the real DNS for them can take seconds.
__setOutboundDnsLookupForTest(async () => [{ address: "192.0.2.10", family: 4 }]);
test.after(() => __setOutboundDnsLookupForTest(null));

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

// Serves `total` played items in whatever StartIndex/Limit window is requested.
function mockWatchedFeed(t, total) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    const start = Number(url.searchParams.get("StartIndex") || 0);
    const limit = Number(url.searchParams.get("Limit") || total);
    const end = Math.min(total, start + limit);
    const Items = [];
    for (let i = start; i < end; i++) Items.push({ Id: `item-${i}`, Type: "Movie", UserData: { Played: true } });
    return jsonResponse({ Items, TotalRecordCount: total });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

const clients = [
  ["Emby", fetchEmbyWatchedItems, { baseUrl: "https://emby.example.test", apiKey: "api-key", userId: "emby-user" }],
  ["Jellyfin", fetchJellyfinWatchedItems, { baseUrl: "https://jellyfin.example.test", apiKey: "api-key", userId: "jellyfin-user" }],
];

test("Emby retries a timed-out page at the same cursor and verifies the complete inventory", async t => {
  applyTuningConfig({ outboundTimeoutSec: 2 });
  t.after(resetTuningForTests);
  const calls = mockWatchedFeed(t, 1201);
  const serve = globalThis.fetch;
  let timedOut = false;
  globalThis.fetch = async (input, { signal }) => {
    const url = new URL(input);
    if (!timedOut && url.searchParams.get("StartIndex") === "500") {
      timedOut = true;
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return serve(input);
  };
  const items = await fetchEmbyWatchedItems(clients[0][2], { strict: true });
  assert.equal(timedOut, true);
  assert.equal(items.length, 1201);
  assert.equal(calls[1].searchParams.get("StartIndex"), "500");
  assert.ok(calls.slice(1).every(url => url.searchParams.get("Limit") === "100"));
});

test("Emby stops after a repeated gateway timeout", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async input => {
    calls.push(new URL(input).searchParams.get("Limit"));
    return new Response(null, { status: 504 });
  });
  await assert.rejects(fetchEmbyWatchedItems(clients[0][2]), /504/);
  assert.deepEqual(calls, ["500", "100"]);
});

test("Emby full scan bounds repeated pages without silently returning a partial result", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return jsonResponse({ Items: [{ Id: "stuck" }] }); });
  await assert.rejects(fetchEmbyWatchedItems(clients[0][2]), /paging did not advance/);
  assert.equal(calls, 11);
});

for (const [name, fetchWatched, config] of clients) {
  test(`${name} watched-items feed pages a large history instead of one unbounded request`, async (t) => {
    const calls = mockWatchedFeed(t, 1201);

    const items = await fetchWatched(config);

    assert.equal(items.length, 1201);
    assert.equal(new Set(items.map((item) => item.Id)).size, 1201);
    assert.deepEqual(calls.map((url) => url.searchParams.get("StartIndex")), ["0", "500", "1000"]);
    for (const url of calls) {
      assert.equal(url.searchParams.get("Limit"), "500");
      assert.equal(url.searchParams.get("Filters"), "IsPlayed");
      // Full scans sort by Id on both servers, so their order is stable across pages.
      assert.equal(url.searchParams.get("SortBy"), "Id");
      assert.equal(url.searchParams.get("SortOrder"), "Ascending");
      assert.equal(url.searchParams.get("EnableImages"), "false");
    }
  });

  test(`${name} watched-items feed keeps a small limit to one request`, async (t) => {
    const calls = mockWatchedFeed(t, 1201);

    const items = await fetchWatched(config, { limit: 25 });

    assert.deepEqual(items.map((item) => item.Id), Array.from({ length: 25 }, (_, i) => `item-${i}`));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].searchParams.get("Limit"), "25");
    if (name === "Emby") assert.equal(calls[0].searchParams.get("SortBy"), "DatePlayed,SortName,Id");
  });

  test(`${name} watched-items feed pages each selected library separately`, async (t) => {
    const calls = mockWatchedFeed(t, 3);

    const items = await fetchWatched(config, { libraryIds: ["movies", "shows"] });

    assert.equal(items.length, 6);
    assert.deepEqual(calls.map((url) => url.searchParams.get("ParentId")), ["movies", "shows"]);
  });
}

test("Emby full scan continues through capped and duplicate-only pages without a total", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const pages = [[{ Id: "one" }], [{ Id: "one" }], [{ Id: "two" }], []];
  const starts = [];
  globalThis.fetch = async (input) => {
    starts.push(new URL(String(input)).searchParams.get("StartIndex"));
    return jsonResponse({ Items: pages.shift() });
  };
  const items = await fetchEmbyWatchedItems(clients[0][2]);
  assert.deepEqual(items.map(item => item.Id), ["one", "two"]);
  assert.deepEqual(starts, ["0", "1", "2", "3"]);
});

for (const [name, fetchWatched, config] of clients) {
  test(`${name} watched scan cancels between pages`, async (t) => {
    const calls = mockWatchedFeed(t, 1201);
    await assert.rejects(fetchWatched(config, { isCancelled: async () => calls.length > 0 }), /cancelled/);
    assert.equal(calls.length, 1);
  });
}
