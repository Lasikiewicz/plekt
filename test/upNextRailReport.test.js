import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= { addEventListener() {}, location: { origin: "http://localhost:5055", pathname: "/" } };
globalThis.document = { addEventListener() {}, querySelector: () => null };

makeTempDataDir("plekt-up-next-rail-report-");

const {
  UP_NEXT_RAIL_OUTCOMES,
  buildProviderRailReport,
  buildUpNextRailReport,
} = await import("../server/src/utils/upNextRailReport.js");
const { syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { buildUpNextSyncStatusSummary } = await import("../server/src/utils/upNextAutoSync.js");
const { compareUpNextLocalRails } = await import("../server/src/routes/upNextReport.js");
const { recordUpNextDismissal, restoreAllUpNextDismissals } = await import("../server/src/utils/upNextDismissals.js");
const { dropTitle, undropTitleForMedia } = await import("../server/src/utils/droppedTitles.js");
const { setPlaystateForMediaIdentitySync } = await import("../server/src/utils/dataRepo.js");
const { __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { __resetEmbySeriesCache } = await import("../server/src/utils/embyClient.js");
const { __resetJellyfinSeriesCache } = await import("../server/src/utils/jellyfinClient.js");
const { upNextSyncButtonState } = await import("../public/modules/up-next-shared.js");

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
  tvdb = "",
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
    ...(tvdb ? { show_tvdb_id: tvdb } : {}),
    position_ms: positionMs,
    progress: positionMs > 0 ? 35 : 0,
    provider_items: providerItems,
  };
}

test("rail report covers all eight outcomes, separates membership from order, and reconciles totals", () => {
  const desired = [
    desiredEpisode("matched", { showTitle: "Matched Show", tmdb: "101", providerItems: { plex: ["p-match-1080", "p-match-4k"] } }),
    desiredEpisode("corrected", { showTitle: "Corrected Show", tmdb: "102", providerItems: { plex: ["p-corr"] } }),
    desiredEpisode("protected", { showTitle: "Protected Show", tmdb: "103", positionMs: 90_000, providerItems: { plex: ["p-prot"] } }),
    desiredEpisode("unavailable", { showTitle: "Unavailable Show", tmdb: "104" }),
    desiredEpisode("unsupported", { showTitle: "Off Campus", season: 1, episode: 1, tmdb: "105", providerItems: { plex: ["p-unsup"] } }),
    desiredEpisode("conflict", { showTitle: "Dead City", season: 1, episode: 1, tmdb: "106", providerItems: { plex: ["p-conf-e1"] } }),
    desiredEpisode("failed", { showTitle: "Failed Show", tmdb: "107", providerItems: { plex: ["p-fail"] } }),
    desiredEpisode("unverified", { showTitle: "Unverified Show", tmdb: "108", providerItems: { plex: ["p-unver"] } }),
  ];

  const baselineFeed = {
    provider: "plex",
    feed_kind: "resume",
    status: "succeeded",
    items: [
      { provider_item_id: "p-prot", media_type: "episode", title: "Protected Show - S01E02", show_title: "Protected Show", season: 1, episode: 2, show_tmdb_id: "103", position_ms: 90_000 },
      { provider_item_id: "p-match-1080", media_type: "episode", title: "Matched Show - S01E02", show_title: "Matched Show", season: 1, episode: 2, show_tmdb_id: "101" },
      { provider_item_id: "p-match-4k", media_type: "episode", title: "Matched Show - S01E02", show_title: "Matched Show", season: 1, episode: 2, show_tmdb_id: "101" },
      { provider_item_id: "p-conf-e3", media_type: "episode", title: "Dead City - S01E03", show_title: "Dead City", season: 1, episode: 3, show_tmdb_id: "106" },
      { provider_item_id: "p-hide-ok", media_type: "episode", title: "Dismissed Show - S01E06", show_title: "Dismissed Show", season: 1, episode: 6, show_tmdb_id: "109" },
    ],
  };

  // Notice Protected Show (#3 in Plekt) sits at rank 1 and Matched Show (#1 in Plekt) sits at rank 2:
  // order differs, while episode membership for Matched Show is still Matched!
  const readback = {
    provider: "plex",
    feed_kind: "resume",
    status: "succeeded",
    items: [
      { provider_item_id: "p-prot", media_type: "episode", title: "Protected Show - S01E02", show_title: "Protected Show", season: 1, episode: 2, show_tmdb_id: "103", position_ms: 90_000 },
      { provider_item_id: "p-match-1080", media_type: "episode", title: "Matched Show - S01E02", show_title: "Matched Show", season: 1, episode: 2, show_tmdb_id: "101" },
      { provider_item_id: "p-match-4k", media_type: "episode", title: "Matched Show - S01E02", show_title: "Matched Show", season: 1, episode: 2, show_tmdb_id: "101" },
      { provider_item_id: "p-corr", media_type: "episode", title: "Corrected Show - S01E02", show_title: "Corrected Show", season: 1, episode: 2, show_tmdb_id: "102" },
      { provider_item_id: "p-conf-e3", media_type: "episode", title: "Dead City - S01E03", show_title: "Dead City", season: 1, episode: 3, show_tmdb_id: "106" },
    ],
  };

  const rail = {
    provider: "plex",
    results: [
      { title: "Matched Show - S01E02", status: "skipped", outcome_hint: "matched", provider_item_id: "p-match-1080", target_item_ids: ["p-match-1080", "p-match-4k"], reason: "The target is already shown in plex's Continue Watching, so the predecessor was left untouched." },
      { title: "Corrected Show - S01E02", status: "refreshed", write_accepted: true, provider_item_id: "p-corr", target_item_ids: ["p-corr"], predecessor_item_ids: ["p-corr-e1"], verification: { outcome: "corrected" }, reason: "plex native Up Next rail refreshed." },
      { title: "Protected Show - S01E02", status: "skipped", outcome_hint: "protected", provider_item_id: "p-prot", target_item_ids: ["p-prot"], reason: "plex reports a genuine resume position; it was left untouched." },
      { title: "Off Campus - S01E01", status: "skipped", outcome_hint: "unsupported", provider_item_id: "p-unsup", target_item_ids: ["p-unsup"], reason: "The target has no watched episode immediately before it to order from." },
      { title: "Dead City - S01E01", status: "skipped", outcome_hint: "conflict", provider_item_id: "p-conf-e1", target_item_ids: ["p-conf-e1"], reason: "An earlier released episode is still unwatched; plex shows S01E03 instead." },
      { title: "Failed Show - S01E02", status: "failed", write_accepted: true, provider_item_id: "p-fail", target_item_ids: ["p-fail"], verification: { outcome: "failed" }, reason: "plex accepted the rail refresh, but the target episode did not appear on the native rail." },
      { title: "Unverified Show - S01E02", status: "unverified", write_accepted: true, provider_item_id: "p-unver", target_item_ids: ["p-unver"], verification: { outcome: "unverified" }, reason: "Queue changed before verification completed." },
    ],
  };

  const mirrorHides = [{
    provider: "plex",
    providerItemId: "p-hide-ok",
    title: "Dismissed Show - S01E06",
    reason: "Dismissed",
    status: "hidden",
    verification: { status: "verified", outcome: "corrected" },
  }];

  const report = buildProviderRailReport({
    provider: "plex",
    desiredItems: desired,
    baselineFeed,
    readback,
    rail,
    mirrorHides,
    targetsResult: {
      resolved: [],
      unresolved: [{ title: "Unavailable Show - S01E02", status: "skipped", outcome: "unavailable", lookup_failed: false, reason: "The item was not found in the provider library." }],
    },
    mirrorEnabled: false,
  });

  // All 8 outcomes are represented cleanly, one outcome per check.
  const outcomesByTitle = Object.fromEntries(report.membership.checks.map((c) => [c.title, c.outcome]));
  assert.equal(outcomesByTitle["Matched Show - S01E02"], "matched");
  assert.equal(outcomesByTitle["Corrected Show - S01E02"], "corrected");
  assert.equal(outcomesByTitle["Protected Show - S01E02"], "protected");
  assert.equal(outcomesByTitle["Unavailable Show - S01E02"], "unavailable");
  assert.equal(outcomesByTitle["Off Campus - S01E01"], "unsupported");
  assert.equal(outcomesByTitle["Dead City - S01E01"], "conflict");
  assert.equal(outcomesByTitle["Failed Show - S01E02"], "failed");
  assert.equal(outcomesByTitle["Unverified Show - S01E02"], "unverified");
  assert.equal(outcomesByTitle["Dismissed Show - S01E06"], "corrected");
  assert.equal(outcomesByTitle["Dead City - S01E03"], "conflict");

  for (const outcome of UP_NEXT_RAIL_OUTCOMES) {
    assert.ok(report.membership.outcome_counts[outcome] >= 1, `expected at least 1 ${outcome} outcome`);
  }

  // Affected copies and duplicate copy visibility preserved on Matched Show.
  const matchedCheck = report.membership.checks.find((c) => c.title === "Matched Show - S01E02");
  assert.equal(matchedCheck.affected_copies.duplicate_copies_on_rail, true);
  assert.deepEqual(matchedCheck.affected_copies.observed_copy_ids, ["p-match-1080", "p-match-4k"]);

  // Totals reconcile against baseline (5 items) and readback (5 items).
  assert.equal(report.membership.reconciliation.reconciled, true);
  assert.equal(report.membership.reconciliation.baseline_reconciled, true);
  assert.equal(report.membership.reconciliation.readback_reconciled, true);
  assert.equal(report.membership.reconciliation.baseline_item_count, 5);
  assert.equal(report.membership.reconciliation.baseline_accounted_count, 5);
  assert.equal(report.membership.reconciliation.readback_item_count, 5);
  assert.equal(report.membership.reconciliation.readback_accounted_count, 5);
  assert.equal(report.membership.reconciliation.expected_checks, desired.length);
  assert.equal(report.membership.reconciliation.checks_total, report.membership.reconciliation.outcome_sum);

  // Order-only difference is reported separately and never marks Matched Show as a wrong episode.
  assert.equal(report.order.checked, true);
  assert.equal(report.order.outcome, "unsupported");
  assert.ok(report.order.out_of_order_count >= 1);
  assert.match(report.order.reason, /episode membership is unaffected/i);
});

test("failed library or inventory fetches never imply an unavailable episode across Plex, Emby, and Jellyfin", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  __resetPlexIdentityCache();
  __resetEmbySeriesCache();
  __resetJellyfinSeriesCache();

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    // Initial feeds succeed empty so target lookup & series episode fetches run.
    if (url.pathname === "/hubs/continueWatching") {
      return jsonResponse({ MediaContainer: { size: 1, Hub: [{ size: 0, more: false, Metadata: [] }] } });
    }
    if (url.pathname === "/Users/e-user/Items/Resume" || url.pathname === "/Shows/NextUp" || url.pathname === "/Users/j-user/Items/Resume") {
      return jsonResponse({ Items: [], TotalRecordCount: 0 });
    }
    // Plex /search fails with HTTP 500 -> must NOT report unavailable!
    if (url.hostname === "plex-fail-fetch.test") {
      if (url.pathname === "/library/all") return jsonResponse({ MediaContainer: { Metadata: [] } });
      if (url.pathname === "/search") return new Response("server error", { status: 500 });
    }
    // Emby series episode fetch fails with HTTP 500 -> must NOT report unavailable!
    if (url.hostname === "emby-fail-fetch.test") {
      if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
        return jsonResponse({ Items: [{ Id: "e-series", Type: "Series", Name: "Fetch Fail Show", ProviderIds: { Tmdb: "77701" } }] });
      }
      if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("ParentId") === "e-series") {
        return new Response("emby error", { status: 500 });
      }
    }
    // Jellyfin series episode fetch fails with HTTP 500 -> must NOT report unavailable!
    if (url.hostname === "jf-fail-fetch.test") {
      if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
        return jsonResponse({ Items: [{ Id: "j-series", Type: "Series", Name: "Fetch Fail Show", ProviderIds: { Tmdb: "77701" } }] });
      }
      if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("ParentId") === "j-series") {
        return new Response("jellyfin error", { status: 500 });
      }
      if (url.pathname === "/Shows/j-series/Episodes") {
        return new Response("jellyfin shows error", { status: 500 });
      }
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    console.warn = originalWarn;
    __resetPlexIdentityCache();
    __resetEmbySeriesCache();
    __resetJellyfinSeriesCache();
  });

  const cfg = {
    plex: { baseUrl: "http://plex-fail-fetch.test", token: "tok" },
    emby: { baseUrl: "http://emby-fail-fetch.test", apiKey: "ek", userId: "e-user" },
    jellyfin: { baseUrl: "http://jf-fail-fetch.test", apiKey: "jk", userId: "j-user" },
    tuning: { plexHistoricalWatchedSync: true },
  };

  const summary = await syncUpNextToProviders({
    desiredItems: [
      desiredEpisode("ff", {
        showTitle: "Fetch Fail Show",
        tmdb: "77701",
        providerItems: { emby: ["e-ff-2"], jellyfin: ["j-ff-2"] },
      }),
    ],
    config: cfg,
    providers: ["plex", "emby", "jellyfin"],
  });

  for (const provider of ["plex", "emby", "jellyfin"]) {
    const report = summary.railReport.providers[provider];
    assert.equal(report.membership.outcome_counts.unavailable, 0, `${provider} failed fetch must never report unavailable`);
    assert.equal(report.membership.outcome_counts.unverified, 1, `${provider} failed fetch must report unverified`);
    assert.equal(report.membership.checks[0].outcome, "unverified");
  }
});

test("compareUpNextLocalRails compares Plex, Emby, Jellyfin, and Silo with zero writes and explains dismissals, earlier unwatched episodes, and new-season rules", async (t) => {
  const originalFetch = globalThis.fetch;
  const writes = [];

  recordUpNextDismissal({
    media_type: "episode",
    title: "Dismissed Rail Show - S01E06",
    show_title: "Dismissed Rail Show",
    season: 1,
    episode: 6,
    show_tmdb_id: "99010",
  }, { queueAutoSync: false });
  dropTitle({
    media_type: "show",
    title: "Dropped Rail Show",
    tmdb_id: "99011",
  }, { sync: false });
  setPlaystateForMediaIdentitySync({
    type: "episode",
    media_type: "episode",
    title: "Watched Earlier - S01E04",
    show_title: "Watched Earlier",
    season: 1,
    episode: 4,
    ids: { tmdb: "99012" },
    source: "manual",
  }, "watched", "2026-12-01T00:00:00.000Z");

  const desired = [
    desiredEpisode("shared-1", { showTitle: "Oak Island", season: 14, episode: 4, tmdb: "99001", providerItems: { plex: ["p-oak"], emby: ["e-oak"], jellyfin: ["j-oak"] } }),
    desiredEpisode("shared-2", { showTitle: "Rivals", season: 2, episode: 10, tmdb: "99002", providerItems: { plex: ["p-riv"], emby: ["e-riv"], jellyfin: ["j-riv"] } }),
    desiredEpisode("gap", { showTitle: "Gap Show", season: 1, episode: 3, tmdb: "99003", providerItems: { plex: ["p-gap-3"], emby: ["e-gap-3"], jellyfin: ["j-gap-3"] } }),
    desiredEpisode("new-season", { showTitle: "Daryl Show", season: 2, episode: 1, tmdb: "99004", providerItems: { plex: ["p-dar-s2e1"], emby: ["e-dar-s2e1"], jellyfin: ["j-dar-s2e1"] } }),
  ];

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") writes.push({ method, url: url.href });

    if (url.hostname === "plex-ro.test") {
      if (url.pathname === "/hubs/continueWatching") {
        return jsonResponse({
          MediaContainer: {
            size: 1,
            Hub: [{
              size: 2,
              more: false,
              Metadata: [
                { ratingKey: "p-riv", type: "episode", title: "E10", grandparentTitle: "Rivals", parentIndex: 2, index: 10 },
                { ratingKey: "p-oak", type: "episode", title: "E4", grandparentTitle: "Oak Island", parentIndex: 14, index: 4 },
              ],
            }],
          },
        });
      }
      if (url.pathname === "/library/all") {
        const guid = url.searchParams.get("guid") || "";
        const map = { "tmdb://99003": "p-s-gap", "tmdb://99004": "p-s-dar" };
        const key = map[guid];
        return jsonResponse({ MediaContainer: { Metadata: key ? [{ ratingKey: key, type: "show" }] : [] } });
      }
      if (url.pathname === "/library/metadata/p-s-gap/allLeaves") {
        return jsonResponse({
          MediaContainer: {
            Metadata: [
              { ratingKey: "p-gap-1", type: "episode", parentIndex: 1, index: 1, viewCount: 0, originallyAvailableAt: "2026-01-01" },
              { ratingKey: "p-gap-2", type: "episode", parentIndex: 1, index: 2, viewCount: 1, originallyAvailableAt: "2026-01-02" },
              { ratingKey: "p-gap-3", type: "episode", parentIndex: 1, index: 3, viewCount: 0, originallyAvailableAt: "2026-01-03" },
            ],
          },
        });
      }
      if (url.pathname === "/library/metadata/p-s-dar/allLeaves") {
        return jsonResponse({
          MediaContainer: {
            Metadata: [
              { ratingKey: "p-dar-s2e1", type: "episode", parentIndex: 2, index: 1, viewCount: 0, originallyAvailableAt: "2026-01-01" },
            ],
          },
        });
      }
    }

    if (url.hostname === "emby-ro.test") {
      if (url.pathname === "/Users/e-user/Items/Resume") {
        return jsonResponse({
          Items: [
            { Id: "e-oak", Type: "Episode", Name: "E4", SeriesName: "Oak Island", ParentIndexNumber: 14, IndexNumber: 4, SeriesProviderIds: { Tmdb: "99001" } },
            { Id: "e-riv", Type: "Episode", Name: "E10", SeriesName: "Rivals", ParentIndexNumber: 2, IndexNumber: 10, SeriesProviderIds: { Tmdb: "99002" } },
          ],
          TotalRecordCount: 2,
        });
      }
      if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
        const term = url.searchParams.get("AnyProviderIdEquals");
        if (term.includes("99003")) return jsonResponse({ Items: [{ Id: "e-s-gap", Type: "Series", ProviderIds: { Tmdb: "99003" } }] });
        if (term.includes("99004")) return jsonResponse({ Items: [{ Id: "e-s-dar", Type: "Series", ProviderIds: { Tmdb: "99004" } }] });
      }
      if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("ParentId") === "e-s-gap") {
        return jsonResponse({
          Items: [
            { Id: "e-gap-1", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: false } },
            { Id: "e-gap-2", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2026-01-02", UserData: { Played: true } },
            { Id: "e-gap-3", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 3, PremiereDate: "2026-01-03", UserData: { Played: false } },
          ],
        });
      }
      if (url.pathname === "/Users/e-user/Items" && url.searchParams.get("ParentId") === "e-s-dar") {
        return jsonResponse({
          Items: [
            { Id: "e-dar-s1e6", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 6, PremiereDate: "2025-12-01", UserData: { Played: false } },
            { Id: "e-dar-s2e1", Type: "Episode", ParentIndexNumber: 2, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: false } },
          ],
        });
      }
    }

    if (url.hostname === "jf-ro.test") {
      if (url.pathname === "/Shows/NextUp") {
        return jsonResponse({
          Items: [
            { Id: "j-riv", Type: "Episode", Name: "E10", SeriesName: "Rivals", ParentIndexNumber: 2, IndexNumber: 10, SeriesProviderIds: { Tmdb: "99002" } },
            { Id: "j-oak", Type: "Episode", Name: "E4", SeriesName: "Oak Island", ParentIndexNumber: 14, IndexNumber: 4, SeriesProviderIds: { Tmdb: "99001" } },
            { Id: "j-dis", Type: "Episode", Name: "E6", SeriesName: "Dismissed Rail Show", ParentIndexNumber: 1, IndexNumber: 6, SeriesProviderIds: { Tmdb: "99010" } },
            { Id: "j-drop", Type: "Episode", Name: "E2", SeriesName: "Dropped Rail Show", ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tmdb: "99011" } },
            { Id: "j-wat", Type: "Episode", Name: "E4", SeriesName: "Watched Earlier", ParentIndexNumber: 1, IndexNumber: 4, SeriesProviderIds: { Tmdb: "99012" } },
          ],
          TotalRecordCount: 5,
        });
      }
      if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("AnyProviderIdEquals")) {
        const term = url.searchParams.get("AnyProviderIdEquals");
        if (term.includes("99003")) return jsonResponse({ Items: [{ Id: "j-s-gap", Type: "Series", ProviderIds: { Tmdb: "99003" } }] });
        if (term.includes("99004")) return jsonResponse({ Items: [{ Id: "j-s-dar", Type: "Series", ProviderIds: { Tmdb: "99004" } }] });
      }
      if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("ParentId") === "j-s-gap") {
        return jsonResponse({
          Items: [
            { Id: "j-gap-1", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: false } },
            { Id: "j-gap-2", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2026-01-02", UserData: { Played: true } },
            { Id: "j-gap-3", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 3, PremiereDate: "2026-01-03", UserData: { Played: false } },
          ],
        });
      }
      if (url.pathname === "/Users/j-user/Items" && url.searchParams.get("ParentId") === "j-s-dar") {
        return jsonResponse({
          Items: [
            { Id: "j-dar-s2e1", Type: "Episode", ParentIndexNumber: 2, IndexNumber: 1, PremiereDate: "2026-01-01", UserData: { Played: false } },
          ],
        });
      }
    }

    if (url.hostname === "silo-ro.test") {
      if (url.pathname === "/api/v2/home/layout") {
        return jsonResponse({ sections: [{ id: "cw-silo", type: "continue_watching" }] });
      }
      if (url.pathname === "/api/v2/home/sections/cw-silo/items") {
        return jsonResponse({
          items: [
            { content_id: "s-riv", type: "episode", series_title: "Rivals", season: 2, episode: 10, series_provider_ids: { tmdb: "99002" } },
            { content_id: "s-oak", type: "episode", series_title: "Oak Island", season: 14, episode: 4, series_provider_ids: { tmdb: "99001" } },
            { content_id: "s-dis", type: "episode", series_title: "Dismissed Rail Show", season: 1, episode: 6, series_provider_ids: { tmdb: "99010" } },
          ],
          total_count: 3,
          item_limit: 20,
          has_more: false,
        });
      }
    }
    return jsonResponse({ Items: [] });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    restoreAllUpNextDismissals();
    undropTitleForMedia({ media_type: "show", title: "Dropped Rail Show", tmdb_id: "99011" }, { sync: false });
  });

  const cfg = {
    plex: { baseUrl: "http://plex-ro.test", token: "pt" },
    emby: { baseUrl: "http://emby-ro.test", apiKey: "ek", userId: "e-user" },
    jellyfin: { baseUrl: "http://jf-ro.test", apiKey: "jk", userId: "j-user" },
    connections: {
      "silo-1": { provider: "silo", baseUrl: "http://silo-ro.test", apiKey: "sk", profileId: "sp" },
    },
  };

  const report = await compareUpNextLocalRails({ config: cfg, desiredItems: desired });
  assert.equal(writes.length, 0, "compareUpNextLocalRails must perform zero writes");
  assert.equal(report.summary.all_reconciled, true);

  for (const provider of ["plex", "emby", "jellyfin", "silo"]) {
    const p = report.providers[provider];
    assert.ok(p, `missing report for ${provider}`);
    assert.equal(p.membership.reconciliation.reconciled, true);
    assert.equal(p.membership.checks.find((c) => c.title.startsWith("Oak Island")).outcome, "matched");
    assert.equal(p.membership.checks.find((c) => c.title.startsWith("Rivals")).outcome, "matched");
  }

  // Emby matches display order [Oak Island, Rivals]; Plex, Jellyfin, and Silo differ in order.
  // Plex and Silo have order-only differences (no membership failures or conflicts); Jellyfin also has a membership conflict on Watched Earlier.
  assert.equal(report.providers.emby.order.outcome, "matched");
  assert.equal(report.providers.plex.order.outcome, "unsupported");
  assert.equal(report.providers.jellyfin.order.outcome, "unsupported");
  assert.equal(report.providers.jellyfin.order.out_of_order_count, 1);
  assert.equal(report.providers.silo.order.outcome, "unsupported");
  assert.deepEqual(report.summary.providers_with_order_only_diff.sort(), ["plex", "silo"]);

  // Earlier unwatched episode & new-season boundary explanations:
  const plexGap = report.providers.plex.membership.checks.find((c) => c.title.startsWith("Gap Show"));
  assert.equal(plexGap.outcome, "unsupported");
  assert.match(plexGap.reason, /mid-season episodes require earlier released episodes watched/i);
  const plexSeason = report.providers.plex.membership.checks.find((c) => c.title.startsWith("Daryl Show"));
  assert.equal(plexSeason.outcome, "unsupported");
  assert.match(plexSeason.reason, /new-season rule/i);
  const embySeason = report.providers.emby.membership.checks.find((c) => c.title.startsWith("Daryl Show"));
  assert.equal(embySeason.outcome, "unsupported");
  assert.match(embySeason.reason, /new-season rule/i);

  // Intentional exclusions: Dismissed Rail Show is present on Jellyfin & Silo (unsupported) and matched-absent on Plex & Emby!
  const jfDismissed = report.providers.jellyfin.membership.checks.find((c) => c.title.startsWith("Dismissed Rail Show"));
  assert.equal(jfDismissed.outcome, "unsupported");
  assert.match(jfDismissed.reason, /dismissed/i);
  const plexDismissed = report.providers.plex.membership.checks.find((c) => c.title.startsWith("Dismissed Rail Show"));
  assert.equal(plexDismissed.outcome, "matched");
  assert.match(plexDismissed.reason, /dismissed/i);
  const jfDropped = report.providers.jellyfin.membership.checks.find((c) => c.title.startsWith("Dropped Rail Show"));
  assert.equal(jfDropped.outcome, "unsupported");
  assert.match(jfDropped.reason, /dropped/i);
  const jfWatched = report.providers.jellyfin.membership.checks.find((c) => c.title.startsWith("Watched Earlier"));
  assert.equal(jfWatched.outcome, "conflict");
  assert.match(jfWatched.reason, /watched/i);
});

test("diagnostics summary and button state surface all eight outcome labels and separate order notes without leaking IDs", () => {
  const report = buildUpNextRailReport({
    desiredItems: [desiredEpisode("x", { showTitle: "Order Only", tmdb: "501", providerItems: { plex: ["secret-id-1"] } })],
    providers: ["plex"],
    feeds: [{
      provider: "plex",
      feed_kind: "resume",
      status: "succeeded",
      items: [{ provider_item_id: "secret-id-1", media_type: "episode", title: "Order Only - S01E02", show_title: "Order Only", season: 1, episode: 2, show_tmdb_id: "501" }],
    }],
    providerRails: [{
      provider: "plex",
      results: [{ title: "Conflict Show - S01E01", status: "skipped", outcome: "conflict", reason: "Episode IDs disagree" }],
    }],
    config: { upNextSync: { mirror: { plex: false } } },
  });
  report.providers.plex.order.outcome = "unsupported";
  report.providers.plex.order.out_of_order_count = 2;
  report.providers.plex.order.reason = "Display order differs (2 out of relative order); episode membership is unaffected. Mirror ordering is turned off for plex.";

  const status = buildUpNextSyncStatusSummary({
    at: 2000,
    providers: ["plex"],
    itemCount: 1,
    summary: {
      ok: true,
      pushedProviders: ["plex"],
      providerRails: [{
        provider: "plex",
        results: [
          { title: "Protected Show", status: "skipped", outcome: "protected", reason: "Genuine resume preserved", provider_item_id: "secret-id-1" },
          { title: "Missing Show", status: "skipped", outcome: "unavailable", reason: "Not in library", provider_item_id: "secret-id-2" },
          { title: "Conflict Show", status: "skipped", outcome: "conflict", reason: "Episode IDs disagree" },
        ],
      }],
      railReport: report,
    },
  });
  assert.doesNotMatch(JSON.stringify(status), /secret-id-1|secret-id-2/);
  const btn = upNextSyncButtonState({ signedIn: true, syncEnabled: true, now: 3000, syncStatus: status });
  assert.match(btn.title, /Plex · Protected Show · Protected: Genuine resume preserved/);
  assert.match(btn.title, /Plex · Missing Show · Unavailable: Not in library/);
  assert.match(btn.title, /Plex · Conflict Show · Conflict: Episode IDs disagree/);
  assert.match(btn.title, /Plex order: Display order differs/);
});
