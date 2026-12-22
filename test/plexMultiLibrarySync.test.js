import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-plex-multi-library-");

const {
  __resetPlexIdentityCache,
  markPlexUnplayed,
  markPlexPlayed,
  clearPlexProgress,
} = await import("../server/src/utils/plexClient.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const config = { baseUrl: "http://127.0.0.1:32400", token: "token" };

function createMultiLibraryPlexStub({
  ep1080ViewCount = 1,
  ep4kViewCount = 1,
  movie1080ViewCount = 1,
  movie4kViewCount = 1,
  guidLookupEnabled = true,
} = {}) {
  const shows = {
    696365: {
      ratingKey: "696365",
      type: "show",
      title: "Sand Land: The Series",
      year: 2024,
      librarySectionID: "2",
      guid: "plex://show/sandland2024",
      Guid: [{ id: "imdb://tt29958256" }, { id: "tmdb://239478" }, { id: "tvdb://442215" }],
    },
    696380: {
      ratingKey: "696380",
      type: "show",
      title: "Sand Land: The Series",
      year: 2024,
      librarySectionID: "5",
      guid: "plex://show/sandland2024",
      Guid: [{ id: "imdb://tt29958256" }, { id: "tmdb://239478" }, { id: "tvdb://442215" }],
    },
  };
  const episodes = {
    696365: [
      { ratingKey: "696366", type: "episode", parentIndex: 1, index: 1, librarySectionID: "2", viewCount: ep1080ViewCount },
    ],
    696380: [
      { ratingKey: "696381", type: "episode", parentIndex: 1, index: 1, librarySectionID: "5", viewCount: ep4kViewCount },
    ],
  };
  const movies = {
    700100: {
      ratingKey: "700100",
      type: "movie",
      title: "Dune",
      year: 2021,
      librarySectionID: "1",
      guid: "plex://movie/dune2021",
      Guid: [{ id: "imdb://tt1160419" }, { id: "tmdb://438631" }],
      viewCount: movie1080ViewCount,
    },
    700200: {
      ratingKey: "700200",
      type: "movie",
      title: "Dune",
      year: 2021,
      librarySectionID: "4",
      guid: "plex://movie/dune2021",
      Guid: [{ id: "imdb://tt1160419" }, { id: "tmdb://438631" }],
      viewCount: movie4kViewCount,
    },
  };

  const calls = { scrobble: [], unscrobble: [] };
  const allByKey = {
    ...shows,
    696366: episodes[696365][0],
    696381: episodes[696380][0],
    ...movies,
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/library/all") {
      if (!guidLookupEnabled) return json({ MediaContainer: { Metadata: [] } });
      const type = url.searchParams.get("type");
      if (type === "2") return json({ MediaContainer: { Metadata: Object.values(shows) } });
      if (type === "1") return json({ MediaContainer: { Metadata: Object.values(movies) } });
      return json({ MediaContainer: { Metadata: [] } });
    }
    if (url.pathname === "/search") {
      const q = (url.searchParams.get("query") || "").toLowerCase();
      if (q.includes("sand land")) {
        return json({ MediaContainer: { Metadata: Object.values(shows).map(({ Guid, ...rest }) => rest) } });
      }
      if (q.includes("dune")) {
        return json({ MediaContainer: { Metadata: Object.values(movies).map(({ Guid, ...rest }) => rest) } });
      }
      return json({ MediaContainer: { Metadata: [] } });
    }
    const leavesMatch = url.pathname.match(/^\/library\/metadata\/(\d+)\/allLeaves$/);
    if (leavesMatch) {
      return json({ MediaContainer: { Metadata: episodes[leavesMatch[1]] || [] } });
    }
    const metaMatch = url.pathname.match(/^\/library\/metadata\/(\d+)$/);
    if (metaMatch) {
      const item = allByKey[metaMatch[1]];
      return item ? json({ MediaContainer: { Metadata: [item] } }) : json({}, 404);
    }
    if (url.pathname === "/:/scrobble") {
      const key = url.searchParams.get("key");
      calls.scrobble.push(key);
      if (allByKey[key]) allByKey[key].viewCount = 1;
      return new Response("", { status: 200 });
    }
    if (url.pathname === "/:/unscrobble") {
      const key = url.searchParams.get("key");
      calls.unscrobble.push(key);
      if (allByKey[key]) allByKey[key].viewCount = 0;
      return new Response("", { status: 200 });
    }
    return json({ MediaContainer: { Metadata: [] } });
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

test("markPlexUnplayed unscrobbles all copies across separate 1080p and 4K libraries, including on cached repeat calls", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub();
  const media = {
    type: "episode",
    title: "Sand Land: The Series - S01E01",
    show_title: "Sand Land: The Series",
    season: 1,
    episode: 1,
    ids: { imdb: "tt29958256", tmdb: "239478", tvdb: "442215" },
  };
  try {
    const first = await markPlexUnplayed(config, media);
    assert.equal(first.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["696366", "696381"]);
    assert.deepEqual([...first.itemIds].sort(), ["696366", "696381"]);

    stub.calls.unscrobble.length = 0;
    const second = await markPlexUnplayed(config, media);
    assert.equal(second.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["696366", "696381"]);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});

test("markPlexUnplayed still unscrobbles both libraries even when media carries a single direct Plex itemId", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub();
  const media = {
    type: "episode",
    title: "Sand Land: The Series - S01E01",
    show_title: "Sand Land: The Series",
    season: 1,
    episode: 1,
    itemId: "696366",
    provider_items: { plex: ["696366"] },
    ids: { imdb: "tt29958256", tmdb: "239478", tvdb: "442215" },
  };
  try {
    const res = await markPlexUnplayed(config, media);
    assert.equal(res.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["696366", "696381"]);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});

test("markPlexUnplayed resolves both library copies via /search fallback when an imported record has no external IDs", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub({ guidLookupEnabled: false });
  const media = {
    type: "episode",
    title: "Sand Land: The Series - S01E01",
    season: 1,
    episode: 1,
    ids: {},
    itemId: "696366",
    provider_items: { plex: ["696366"] },
  };
  try {
    const res = await markPlexUnplayed(config, media);
    assert.equal(res.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["696366", "696381"]);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});

test("markPlexPlayed only scrobbles the unplayed library copy and skips already-watched copies", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub({ ep1080ViewCount: 1, ep4kViewCount: 0 });
  const media = {
    type: "episode",
    title: "Sand Land: The Series - S01E01",
    season: 1,
    episode: 1,
    syncIntent: "manual",
    ids: { imdb: "tt29958256", tmdb: "239478", tvdb: "442215" },
  };
  try {
    const res = await markPlexPlayed(config, media);
    assert.equal(res.status, "fulfilled");
    assert.deepEqual(stub.calls.scrobble, ["696381"]);

    stub.calls.scrobble.length = 0;
    const repeat = await markPlexPlayed(config, media);
    assert.equal(repeat.status, "already_matching");
    assert.deepEqual(stub.calls.scrobble, []);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});

test("markPlexUnplayed and clearPlexProgress update both 1080p and 4K movie copies", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub();
  const movie = {
    type: "movie",
    title: "Dune (2021)",
    year: 2021,
    ids: { imdb: "tt1160419", tmdb: "438631" },
  };
  try {
    const unwatch = await markPlexUnplayed(config, movie);
    assert.equal(unwatch.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["700100", "700200"]);

    stub.calls.unscrobble.length = 0;
    const cleared = await clearPlexProgress(config, movie);
    assert.equal(cleared.status, "fulfilled");
    assert.deepEqual([...stub.calls.unscrobble].sort(), ["700100", "700200"]);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});

test("markPlexUnplayed respects monitored Plex libraries and leaves unmonitored duplicate libraries alone", async () => {
  resetOutboundGovernor();
  __resetPlexIdentityCache();
  const stub = createMultiLibraryPlexStub();
  const monitoredConfig = {
    ...config,
    libraryMonitoringEnforced: true,
    monitoredLibraryIds: ["2"],
  };
  const media = {
    type: "episode",
    title: "Sand Land: The Series - S01E01",
    season: 1,
    episode: 1,
    ids: { imdb: "tt29958256", tmdb: "239478", tvdb: "442215" },
  };
  try {
    const res = await markPlexUnplayed(monitoredConfig, media);
    assert.equal(res.status, "fulfilled");
    assert.deepEqual(stub.calls.unscrobble, ["696366"]);
  } finally {
    stub.restore();
    __resetPlexIdentityCache();
    resetOutboundGovernor();
  }
});
