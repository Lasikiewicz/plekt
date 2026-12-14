import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-up-next-rail-verify-");

const { loadMediaConfig, loadRuntimeState, saveMediaConfig, setRuntimeState } = await import("../server/src/utils/configStore.js");
const { recordUpNextDismissal, restoreAllUpNextDismissals } = await import("../server/src/utils/upNextDismissals.js");
const { completeUpNextProviderFeed, startUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
const { previewUpNextMirror, validateUpNextMirrorEnable } = await import("../server/src/utils/upNextMirror.js");
const { normalizeUpNextCandidate } = await import("../server/src/utils/upNextIdentity.js");
const { buildUpNextSyncStatusSummary, upNextSyncCompleted } = await import("../server/src/utils/upNextAutoSync.js");
const { syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { readNativeRailSnapshot, verifyProviderRail } = await import("../server/src/utils/upNextRailVerify.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function desiredEpisode(slug, {
  showTitle = `Show ${slug}`,
  season = 1,
  episode = 2,
  tmdb = `tmdb-${slug}`,
  providerItems = {},
  positionMs = 0,
} = {}) {
  return {
    id: `episode|series:tmdb:${tmdb}|s:${season}|e:${episode}`,
    media_key: `episode:${season}:${episode}:tmdb:${tmdb}`,
    media_type: "episode",
    queue_kind: positionMs > 0 ? "resume" : "next_up",
    title: `${showTitle} - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
    show_title: showTitle,
    season,
    episode,
    show_tmdb_id: tmdb,
    position_ms: positionMs,
    progress: positionMs > 0 ? 25 : 0,
    provider_items: providerItems,
  };
}

test("accepted rail refresh with unchanged native rail fails membership verification", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    calls.push({ url, method });
    if (method !== "GET") return new Response(null, { status: 204 });
    if (url.hostname === "plex-unchanged.test") {
      if (url.pathname === "/hubs/continueWatching") {
        return jsonResponse({ MediaContainer: { size: 1, Hub: [{ size: 0, more: false, Metadata: [] }] } });
      }
      if (url.pathname === "/library/all") {
        return jsonResponse({ MediaContainer: { Metadata: [{ ratingKey: "plex-s-1", type: "show", title: "Show U1" }] } });
      }
      if (url.pathname === "/library/metadata/plex-s-1/allLeaves") {
        return jsonResponse({
          MediaContainer: {
            Metadata: [
              { ratingKey: "plex-u1-e1", type: "episode", parentIndex: 1, index: 1, viewCount: 1, viewOffset: 0, originallyAvailableAt: "2026-01-01" },
              { ratingKey: "plex-u1-e2", type: "episode", parentIndex: 1, index: 2, viewCount: 0, viewOffset: 0, originallyAvailableAt: "2026-01-02" },
            ],
          },
        });
      }
      if (url.pathname === "/:/scrobble" || url.pathname === "/:/unscrobble") return new Response("", { status: 200 });
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const config = {
    plex: { baseUrl: "http://plex-unchanged.test", token: "tok" },
    tuning: { plexHistoricalWatchedSync: true },
  };
  const summary = await syncUpNextToProviders({
    desiredItems: [desiredEpisode("u1", { providerItems: { plex: ["plex-u1-e2"] } })],
    config,
    providers: ["plex"],
  });

  const rail = summary.providerRails.find((entry) => entry.provider === "plex");
  assert.equal(rail.status, "failed");
  assert.equal(rail.refreshed_count, 0);
  assert.equal(rail.failed_count, 1);
  assert.equal(rail.results[0].write_status, "accepted");
  assert.equal(rail.results[0].status, "failed");
  assert.equal(rail.results[0].verification.status, "failed");
  assert.equal(rail.results[0].verification.baseline_present, false);
  assert.equal(rail.results[0].verification.readback_present, false);
  assert.equal(rail.verification.membership.passed, false);
  assert.equal(summary.pushedProviders.includes("plex"), false);
  assert.equal(upNextSyncCompleted(["plex"], summary), false);
  assert.equal(calls.filter((c) => c.url.pathname === "/hubs/continueWatching").length, 2, "initial read + post-write readback");
});

test("hide-only Mirror change detects accepted hide with unchanged rail and isolates Emby IsResumable fallback", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  const matureAt = Date.now() - 60 * 60_000;
  let hideWorks = false;

  const embyStaleItem = {
    Id: "emby-hide-only",
    Type: "Episode",
    Name: "E1",
    SeriesId: "emby-hide-series",
    SeriesName: "Hide Only Show",
    ParentIndexNumber: 1,
    IndexNumber: 1,
    SeriesProviderIds: { Tvdb: "77001" },
    ProviderIds: { Tvdb: "7700101" },
    UserData: { Played: false, PlaybackPositionTicks: 0, LastPlayedDate: new Date(matureAt).toISOString() },
  };
  recordUpNextDismissal(normalizeUpNextCandidate({
    provider: "emby",
    feed_kind: "resume",
    provider_item_id: "emby-hide-only",
    media_type: "episode",
    show_title: "Hide Only Show",
    season: 1,
    episode: 1,
    show_tvdb_id: "77001",
  }), { now: Date.now() - 30_000 });

  const seed = () => {
    const g1 = startUpNextProviderFeed("emby", "resume", { now: matureAt });
    completeUpNextProviderFeed("emby", "resume", g1, [{ ...embyStaleItem, show_ids: { tvdb: "77001" } }], { now: matureAt, triggerAutoSync: false });
    const g2 = startUpNextProviderFeed("emby", "next_up", { now: matureAt });
    completeUpNextProviderFeed("emby", "next_up", g2, [], { now: matureAt, triggerAutoSync: false });
  };

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method === "POST" && url.pathname.includes("/HideFromResume")) return new Response(null, { status: 204 });
    if (url.pathname.includes("/Items/Resume")) {
      const items = hideWorks ? [] : [embyStaleItem];
      return jsonResponse({ Items: items, TotalRecordCount: items.length });
    }
    if (url.pathname.endsWith("/Items") && url.searchParams.get("Filters") === "IsResumable") {
      // Hidden items stay IsResumable on Emby even when removed from /Items/Resume.
      return jsonResponse({ Items: [embyStaleItem], TotalRecordCount: 1 });
    }
    if (url.pathname.includes("/Items/emby-hide-series") || url.searchParams.get("Ids")?.includes("emby-hide-series")) {
      return jsonResponse({ Items: [{ Id: "emby-hide-series", Type: "Series", Name: "Hide Only Show", ProviderIds: { Tvdb: "77001" } }] });
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    restoreAllUpNextDismissals();
  });

  await saveMediaConfig({
    emby: { baseUrl: "http://emby-hide-only.test", apiKey: "ek", userId: "eu" },
    upNextSync: { enabled: true, mirror: { emby: false } },
  });
  seed();
  const builtAt = Date.now() - 10_000;
  const preview = await previewUpNextMirror(await loadMediaConfig(), "emby", { items: [], builtAt });
  assert.equal(preview.hides.length, 1);
  assert.equal(await validateUpNextMirrorEnable({ upNextSync: { mirror: { emby: true } }, upNextMirrorPreview: { emby: preview.token } }), true);
  await saveMediaConfig({ upNextSync: { enabled: true, mirror: { emby: true } } });

  const unlockedCfg = (cfg) => ({
    ...cfg,
    emby: { ...cfg.emby, libraryMonitoringEnforced: false, monitoredLibraryIds: null },
  });

  // Case 1: Hide returns 204, but /Items/Resume still includes the item -> failed.
  seed();
  const unchangedHide = await syncUpNextToProviders({
    desiredItems: [],
    builtAt,
    config: unlockedCfg(await loadMediaConfig()),
    providers: ["emby"],
  });
  assert.equal(unchangedHide.mirrorHides.length, 1);
  assert.equal(unchangedHide.mirrorHides[0].write_status, "accepted");
  assert.equal(unchangedHide.mirrorHides[0].status, "failed");
  assert.equal(unchangedHide.mirrorHides[0].verification.readback_present, true);
  assert.equal(unchangedHide.pushedProviders.includes("emby"), false);
  assert.match(unchangedHide.railFailedProviders[0].reason, /mirror hide failed/);

  // Case 2: /Items/Resume removes the item while Filters=IsResumable still lists it -> verified hidden.
  seed();
  hideWorks = true;
  const verifiedHide = await syncUpNextToProviders({
    desiredItems: [],
    builtAt,
    config: unlockedCfg(await loadMediaConfig()),
    providers: ["emby"],
  });
  assert.equal(verifiedHide.mirrorHides.length, 1);
  assert.equal(verifiedHide.mirrorHides[0].status, "hidden");
  assert.equal(verifiedHide.mirrorHides[0].verification.status, "verified");
  assert.equal(verifiedHide.mirrorHides[0].verification.baseline_present, true);
  assert.equal(verifiedHide.mirrorHides[0].verification.readback_present, false);
  assert.equal(verifiedHide.pushedProviders.includes("emby"), true);
});

test("single-item Mirror order, relative-order failure vs membership, and duplicate-copy verification work independently", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  let reverseOrder = true;
  let use4kCopy = false;
  let singleItemAppears = true;

  const showData = {
    a: { seriesId: "jf-sa", tmdb: "88101", prevId: "jf-a1", targetIds: ["jf-a2"], title: "Order A" },
    b: { seriesId: "jf-sb", tmdb: "88102", prevId: "jf-b1", targetIds: ["jf-b2-1080", "jf-b2-4k"], title: "Order B" },
    c: { seriesId: "jf-sc", tmdb: "88103", prevId: "jf-c1", targetIds: ["jf-c2"], title: "Single C" },
  };

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") return new Response(null, { status: 204 });
    if (url.pathname === "/Shows/NextUp") {
      if (url.searchParams.get("Limit") === "100" && reverseOrder && !use4kCopy && singleItemAppears) {
        // Post-write vs initial read: check call count or only return items after UserData POST?
      }
      const nextItems = [];
      if (singleItemAppears && url.hostname === "jf-single.test") {
        nextItems.push({ Id: "jf-c2", Type: "Episode", Name: "E2", SeriesId: "jf-sc", SeriesName: "Single C", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "88103" } });
      }
      if (url.hostname === "jf-order.test") {
        const bId = use4kCopy ? "jf-b2-4k" : "jf-b2-1080";
        const rowA = { Id: "jf-a2", Type: "Episode", Name: "E2", SeriesId: "jf-sa", SeriesName: "Order A", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "88101" } };
        const rowB = { Id: bId, Type: "Episode", Name: "E2", SeriesId: "jf-sb", SeriesName: "Order B", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "88102" } };
        nextItems.push(...(reverseOrder ? [rowB, rowA] : [rowA, rowB]));
      }
      return jsonResponse({ Items: nextItems, TotalRecordCount: nextItems.length });
    }
    if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
      const term = url.searchParams.get("AnyProviderIdEquals");
      const entry = Object.values(showData).find((s) => term.includes(s.tmdb));
      return jsonResponse({ Items: entry ? [{ Id: entry.seriesId, Type: "Series", Name: entry.title, ProviderIds: { Tmdb: entry.tmdb } }] : [] });
    }
    if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("ParentId")) {
      const parentId = url.searchParams.get("ParentId");
      const entry = Object.values(showData).find((s) => s.seriesId === parentId);
      if (!entry) return jsonResponse({ Items: [] });
      const episodes = [
        { Id: entry.prevId, Type: "Episode", Name: "E1", SeriesName: entry.title, ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: "2026-01-03T10:00:00.000Z" } },
        ...entry.targetIds.map((id) => ({
          Id: id, Type: "Episode", Name: "E2", SeriesName: entry.title, ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2026-01-02", UserData: { Played: false, PlaybackPositionTicks: 0 },
        })),
      ];
      return jsonResponse({ Items: episodes, TotalRecordCount: episodes.length });
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  // 1) Mirror order [A, B] where both are present, but native order is [B, A]:
  //    membership passes independently while order fails, and Mirror signature is NOT saved.
  await saveMediaConfig({
    jellyfin: { baseUrl: "http://jf-order.test", apiKey: "jk", userId: "j-user" },
    upNextSync: { enabled: true, mirror: { jellyfin: false } },
  });
  const g1 = startUpNextProviderFeed("jellyfin", "resume");
  completeUpNextProviderFeed("jellyfin", "resume", g1, [], { triggerAutoSync: false });
  const g2 = startUpNextProviderFeed("jellyfin", "next_up");
  completeUpNextProviderFeed("jellyfin", "next_up", g2, [], { triggerAutoSync: false });
  const previewOrder = await previewUpNextMirror(await loadMediaConfig(), "jellyfin", { items: [], builtAt: Date.now() });
  assert.equal(await validateUpNextMirrorEnable({ upNextSync: { mirror: { jellyfin: true } }, upNextMirrorPreview: { jellyfin: previewOrder.token } }), true);
  await saveMediaConfig({ upNextSync: { enabled: true, mirror: { jellyfin: true } } });

  const unlockedJf = (cfg) => ({
    ...cfg,
    jellyfin: { ...cfg.jellyfin, libraryMonitoringEnforced: false, monitoredLibraryIds: null },
  });
  const itemsAB = [
    desiredEpisode("a", { showTitle: "Order A", tmdb: "88101", providerItems: { jellyfin: ["jf-a2"] } }),
    desiredEpisode("b", { showTitle: "Order B", tmdb: "88102", providerItems: { jellyfin: ["jf-b2-1080", "jf-b2-4k"] } }),
  ];
  const misordered = await syncUpNextToProviders({
    desiredItems: itemsAB,
    builtAt: Date.now(),
    config: unlockedJf(await loadMediaConfig()),
    providers: ["jellyfin"],
  });
  const jfMisordered = misordered.jellyfinRail;
  assert.equal(jfMisordered.status, "partial");
  assert.equal(jfMisordered.verification.membership.passed, true);
  assert.equal(jfMisordered.verification.order.checked, true);
  assert.equal(jfMisordered.verification.order.passed, false);
  assert.equal(jfMisordered.verification.order.relative_order_passed, false);
  assert.deepEqual(jfMisordered.verification.order.out_of_order_ids, ["jf-b2-1080"]);
  assert.match(jfMisordered.reason, /confirmed episode membership, but not the requested Mirror order/);
  assert.equal((await loadRuntimeState())["upNextMirrorOrder:jellyfin"] ?? null, null);

  // 2) Mirror order [A, B] succeeds when Jellyfin shows [jf-a2, jf-b2-4k] (duplicate copy id!) -> saves signature.
  reverseOrder = false;
  use4kCopy = true;
  const reordered = await syncUpNextToProviders({
    desiredItems: itemsAB,
    builtAt: Date.now(),
    config: unlockedJf(await loadMediaConfig()),
    providers: ["jellyfin"],
  });
  assert.equal(reordered.jellyfinRail.status, "succeeded");
  assert.equal(reordered.jellyfinRail.verification.membership.passed, true);
  assert.equal(reordered.jellyfinRail.verification.order.passed, true);
  assert.deepEqual(reordered.jellyfinRail.results[1].verification.observed_copy_ids, ["jf-b2-4k"]);
  assert.equal(reordered.pushedProviders.includes("jellyfin"), true);
  assert.ok((await loadRuntimeState())["upNextMirrorOrder:jellyfin"]);

  // 3) Single-item Mirror change (expected.length === 1) still verifies membership!
  await saveMediaConfig({
    jellyfin: { baseUrl: "http://jf-single.test", apiKey: "jk", userId: "j-user" },
    upNextSync: { enabled: true, mirror: { jellyfin: false } },
  });
  const g3 = startUpNextProviderFeed("jellyfin", "resume");
  completeUpNextProviderFeed("jellyfin", "resume", g3, [], { triggerAutoSync: false });
  const g4 = startUpNextProviderFeed("jellyfin", "next_up");
  completeUpNextProviderFeed("jellyfin", "next_up", g4, [], { triggerAutoSync: false });
  const previewSingle = await previewUpNextMirror(await loadMediaConfig(), "jellyfin", { items: [], builtAt: Date.now() });
  assert.equal(await validateUpNextMirrorEnable({ upNextSync: { mirror: { jellyfin: true } }, upNextMirrorPreview: { jellyfin: previewSingle.token } }), true);
  await saveMediaConfig({ upNextSync: { enabled: true, mirror: { jellyfin: true } } });

  singleItemAppears = false;
  const singleMissing = await syncUpNextToProviders({
    desiredItems: [desiredEpisode("c", { showTitle: "Single C", tmdb: "88103", providerItems: { jellyfin: ["jf-c2"] } })],
    builtAt: Date.now(),
    config: unlockedJf(await loadMediaConfig()),
    providers: ["jellyfin"],
  });
  assert.equal(singleMissing.jellyfinRail.status, "failed");
  assert.equal(singleMissing.jellyfinRail.results[0].verification.status, "failed");
  assert.equal(singleMissing.pushedProviders.includes("jellyfin"), false);
});

test("failed or stale post-write readback preserves writes and hides as unverified without faking success or failure", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  let plexReadCount = 0;

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") return new Response(null, { status: 204 });
    if (url.hostname === "plex-readback-fail.test") {
      if (url.pathname === "/hubs/continueWatching") {
        plexReadCount += 1;
        // Initial feed succeeds; post-write readback returns 500 (must NOT fall back to section scan!).
        if (plexReadCount > 1) return new Response("boom", { status: 500 });
        return jsonResponse({ MediaContainer: { size: 1, Hub: [{ size: 0, more: false, Metadata: [] }] } });
      }
      if (url.pathname === "/library/all") {
        return jsonResponse({ MediaContainer: { Metadata: [{ ratingKey: "plex-sf", type: "show", title: "Show F1" }] } });
      }
      if (url.pathname === "/library/metadata/plex-sf/allLeaves") {
        return jsonResponse({
          MediaContainer: {
            Metadata: [
              { ratingKey: "plex-f1-e1", type: "episode", parentIndex: 1, index: 1, viewCount: 1, viewOffset: 0, originallyAvailableAt: "2026-01-01" },
              { ratingKey: "plex-f1-e2", type: "episode", parentIndex: 1, index: 2, viewCount: 0, viewOffset: 0, originallyAvailableAt: "2026-01-02" },
            ],
          },
        });
      }
      if (url.pathname === "/:/scrobble" || url.pathname === "/:/unscrobble") return new Response("", { status: 200 });
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const summary = await syncUpNextToProviders({
    desiredItems: [desiredEpisode("f1", { showTitle: "Show F1", tmdb: "89001", providerItems: { plex: ["plex-f1-e2"] } })],
    config: {
      plex: { baseUrl: "http://plex-readback-fail.test", token: "tok" },
      tuning: { plexHistoricalWatchedSync: true },
    },
    providers: ["plex"],
  });

  const rail = summary.providerRails.find((entry) => entry.provider === "plex");
  assert.equal(rail.status, "unverified");
  assert.equal(rail.unverified_count, 1);
  assert.equal(rail.refreshed_count, 0);
  assert.equal(rail.failed_count, 0);
  assert.equal(rail.results[0].write_status, "accepted");
  assert.equal(rail.results[0].status, "unverified");
  assert.equal(rail.results[0].verification.status, "unverified");
  assert.equal(rail.results[0].verification.readback_present, null);
  assert.equal(summary.readbackFeeds[0].status, "failed");
  assert.equal(summary.pushedProviders.includes("plex"), false);
  assert.match(summary.railFailedProviders[0].reason, /^rail unverified:/);

  const diag = buildUpNextSyncStatusSummary({
    providers: ["plex"],
    summary,
    itemCount: 1,
  });
  assert.equal(diag.railOutcomes[0].status, "unverified");

  // Direct readNativeRailSnapshot & verifyProviderRail checks for stale and incomplete feeds:
  const staleReadback = await readNativeRailSnapshot("plex", { plex: { baseUrl: "http://example.test", token: "k" } }, {
    writeStartedAt: Date.parse("2026-12-14T14:00:00Z"),
    fetchFeed: async () => ({ items: [], fetchedAt: "2026-12-14T13:55:00Z" }),
  });
  assert.equal(staleReadback.status, "stale");
  const mockRail = {
    provider: "plex",
    status: "succeeded",
    refreshed_count: 1,
    promoted_count: 1,
    failed_count: 0,
    unverified_count: 0,
    results: [{ title: "Show S1 - S01E02", provider_item_id: "p2", status: "refreshed", write_accepted: true }],
  };
  const mockHides = [{ provider: "plex", providerItemId: "p-old", title: "Old", reason: "Dismissed", status: "hidden" }];
  const verifiedStale = verifyProviderRail({
    provider: "plex",
    baselineFeed: { items: [{ provider_item_id: "p-old" }] },
    readback: staleReadback,
    rail: mockRail,
    mirrorHides: mockHides,
  });
  assert.equal(verifiedStale.unverified, true);
  assert.equal(mockRail.status, "unverified");
  assert.equal(mockRail.results[0].status, "unverified");
  assert.equal(mockHides[0].status, "unverified");
  assert.equal(mockHides[0].verification.status, "unverified");
});

test("partial provider write success verifies succeeded items while keeping failed items failed, and repeat on unchanged data makes zero redundant corrections", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  const writes = [];
  const nextUpByShow = new Set();

  const shows = {
    p1: { seriesId: "jf-p1", tmdb: "90101", prevId: "jf-p1-e1", targetId: "jf-p1-e2", title: "Partial One", predWatched: true },
    p2: { seriesId: "jf-p2", tmdb: "90102", prevId: "jf-p2-e1", targetId: "jf-p2-e2", title: "Partial Two", predWatched: false },
  };

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") {
      writes.push({ method, pathname: url.pathname });
      if (url.pathname.includes("jf-p2-e1")) return new Response("write error", { status: 500 });
      if (url.pathname.includes("jf-p1-e1")) nextUpByShow.add("p1");
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/Shows/NextUp") {
      const items = [...nextUpByShow].map((key) => ({
        Id: shows[key].targetId,
        Type: "Episode",
        Name: "E2",
        SeriesId: shows[key].seriesId,
        SeriesName: shows[key].title,
        ParentIndexNumber: 1,
        IndexNumber: 2,
        SeriesProviderIds: { Tmdb: shows[key].tmdb },
      }));
      return jsonResponse({ Items: items, TotalRecordCount: items.length });
    }
    if (url.pathname === "/Users/j-rep/Items" && url.searchParams.get("AnyProviderIdEquals")) {
      const term = url.searchParams.get("AnyProviderIdEquals");
      const entry = Object.values(shows).find((s) => term.includes(s.tmdb));
      return jsonResponse({ Items: entry ? [{ Id: entry.seriesId, Type: "Series", Name: entry.title, ProviderIds: { Tmdb: entry.tmdb } }] : [] });
    }
    if (url.pathname === "/Users/j-rep/Items" && url.searchParams.get("ParentId")) {
      const parentId = url.searchParams.get("ParentId");
      const entry = Object.values(shows).find((s) => s.seriesId === parentId);
      if (!entry) return jsonResponse({ Items: [] });
      const episodes = [
        { Id: entry.prevId, Type: "Episode", Name: "E1", SeriesName: entry.title, ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: "2026-01-03T10:00:00.000Z" } },
        { Id: entry.targetId, Type: "Episode", Name: "E2", SeriesName: entry.title, ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2026-01-02", UserData: { Played: false, PlaybackPositionTicks: 0 } },
      ];
      return jsonResponse({ Items: episodes, TotalRecordCount: episodes.length });
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const cfg = {
    jellyfin: { baseUrl: "http://jf-repeat.test", apiKey: "jk", userId: "j-rep" },
  };
  const desiredPartial = [
    desiredEpisode("p1", { showTitle: "Partial One", tmdb: "90101", providerItems: { jellyfin: ["jf-p1-e2"] } }),
    desiredEpisode("p2", { showTitle: "Partial Two", tmdb: "90102", providerItems: { jellyfin: ["jf-p2-e2"] } }),
  ];

  const partial = await syncUpNextToProviders({ desiredItems: desiredPartial, config: cfg, providers: ["jellyfin"] });
  assert.equal(partial.jellyfinRail.status, "partial");
  assert.equal(partial.jellyfinRail.refreshed_count, 1);
  assert.equal(partial.jellyfinRail.failed_count, 1);
  assert.equal(partial.jellyfinRail.results.find((r) => r.provider_item_id === "jf-p1-e2").verification.status, "verified");
  assert.equal(partial.jellyfinRail.results.find((r) => r.provider_item_id === "jf-p2-e2").status, "failed");

  // Repeat sync on unchanged data with verified item already on Jellyfin Next Up: zero writes!
  writes.length = 0;
  const repeat = await syncUpNextToProviders({
    desiredItems: [desiredPartial[0]],
    config: cfg,
    providers: ["jellyfin"],
  });
  assert.equal(repeat.jellyfinRail.status, "skipped");
  assert.equal(repeat.jellyfinRail.skipped_count, 1);
  assert.equal(repeat.jellyfinRail.refreshed_count, 0);
  assert.equal(writes.length, 0, "repeat on unchanged data must issue zero redundant writes");
  assert.equal(repeat.pushedProviders.includes("jellyfin"), true);
});

test("duplicate copies on rail, truncated readback preserved as unverified, and protected progress on repeat", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  const writes = [];
  let truncateJellyfinReadback = false;

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") {
      writes.push({ host: url.hostname, method, pathname: url.pathname });
      return new Response(null, { status: 204 });
    }
    if (url.hostname === "plex-dup.test") {
      if (url.pathname === "/hubs/continueWatching") {
        // Truncated page (more: true) on Plex readback.
        return jsonResponse({ MediaContainer: { size: 1, Hub: [{ size: 1, more: true, Metadata: [{ ratingKey: "plex-dup-1", type: "episode" }] }] } });
      }
    }
    if (url.hostname === "jf-dup.test") {
      if (url.pathname === "/Users/u/Items/Resume") {
        return jsonResponse({
          Items: [{
            Id: "jf-d2-1080",
            Type: "Episode",
            Name: "E2 (1080p)",
            SeriesId: "jf-sd",
            SeriesName: "Dup Show",
            ParentIndexNumber: 1,
            IndexNumber: 2,
            SeriesProviderIds: { Tmdb: "91200" },
            UserData: { Played: false, PlaybackPositionTicks: 120_000 * 10_000 },
          }],
          TotalRecordCount: 1,
        });
      }
      if (url.pathname === "/Shows/NextUp") {
        if (truncateJellyfinReadback) {
          // TotalRecordCount says 2, only 1 returned -> incomplete!
          return jsonResponse({
            Items: [{ Id: "jf-d2-1080", Type: "Episode", Name: "E2", SeriesId: "jf-sd", SeriesName: "Dup Show", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "91200" } }],
            TotalRecordCount: 2,
          });
        }
        const items = [
          { Id: "jf-d2-1080", Type: "Episode", Name: "E2 (1080p)", SeriesId: "jf-sd", SeriesName: "Dup Show", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "91200" } },
          { Id: "jf-d2-4k", Type: "Episode", Name: "E2 (4K)", SeriesId: "jf-sd", SeriesName: "Dup Show", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "91200" } },
        ];
        return jsonResponse({ Items: items, TotalRecordCount: 2 });
      }
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  // 1) Truncated Plex readback via readNativeRailSnapshot -> incomplete -> unverified.
  const plexTruncated = await readNativeRailSnapshot("plex", { plex: { baseUrl: "http://plex-dup.test", token: "t" } }, { recordFeed: false });
  assert.equal(plexTruncated.status, "incomplete");
  assert.equal(plexTruncated.incomplete, true);

  // 2) Truncated Jellyfin readback -> incomplete -> unverified.
  truncateJellyfinReadback = true;
  const jfTruncated = await readNativeRailSnapshot("jellyfin", { jellyfin: { baseUrl: "http://jf-dup.test", apiKey: "k", userId: "u" } }, { recordFeed: false });
  assert.equal(jfTruncated.status, "incomplete");

  // 3) Both duplicate copies on rail are captured in per-item verification evidence.
  truncateJellyfinReadback = false;
  const jfDupReadback = await readNativeRailSnapshot("jellyfin", { jellyfin: { baseUrl: "http://jf-dup.test", apiKey: "k", userId: "u" } }, { recordFeed: false });
  assert.equal(jfDupReadback.status, "succeeded");
  const dupRail = {
    provider: "jellyfin",
    status: "succeeded",
    refreshed_count: 1,
    promoted_count: 1,
    failed_count: 0,
    unverified_count: 0,
    results: [{
      title: "Dup Show - S01E02",
      provider_item_id: "jf-d2-1080",
      target_item_ids: ["jf-d2-1080", "jf-d2-4k"],
      status: "refreshed",
      write_accepted: true,
    }],
  };
  const dupCheck = verifyProviderRail({
    provider: "jellyfin",
    baselineFeed: { items: [] },
    readback: jfDupReadback,
    rail: dupRail,
  });
  assert.equal(dupCheck.verified, true);
  assert.equal(dupRail.results[0].verification.duplicate_copies_on_rail, true);
  assert.deepEqual(dupRail.results[0].verification.observed_copy_ids, ["jf-d2-1080", "jf-d2-4k"]);
  assert.equal(dupRail.verification.duplicate_copies.multi_copy_items, 1);

  // 4) Protected genuine progress is skipped with zero writes on repeat sync.
  const protectedItem = desiredEpisode("prot", {
    showTitle: "Dup Show",
    tmdb: "91200",
    positionMs: 120_000,
    providerItems: { jellyfin: ["jf-d2-1080"] },
  });
  const repeatProtected = await syncUpNextToProviders({
    desiredItems: [protectedItem],
    config: { jellyfin: { baseUrl: "http://jf-dup.test", apiKey: "k", userId: "u" } },
    providers: ["jellyfin"],
  });
  assert.equal(repeatProtected.jellyfinRail.status, "skipped");
  assert.equal(writes.length, 0);
});
