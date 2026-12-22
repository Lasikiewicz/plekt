import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-step4-");

const { fetchSiloAdminPlaybackHistory, provisionSiloWebhookSyncConnection } = await import("../server/src/utils/siloSyncClient.js");
const { fetchSiloSeasonEpisodes, fetchSiloSeriesSeasons, resolveSiloCatalogTarget } = await import("../server/src/utils/siloSyncClient.js");
const { fetchSiloProfileExport } = await import("../server/src/utils/siloClient.js");
const { getSiloPlaybackCheckpoint, getSiloPlaybackReceipt } = await import("../server/src/utils/siloSyncRepo.js");
const { resolveSiloPlaybackMedia, syncSiloPlaybackHistoryForConnection } = await import("../server/src/utils/siloPlaybackSync.js");
const { handleSiloUserStateEvent } = await import("../server/src/utils/siloStateReconciler.js");
const { clearSiloProgressForConnection, markSiloPlayed, markSiloUnplayed, setSiloProgress } = await import("../server/src/utils/siloWriteback.js");
const { getTargetConnectionsForSource } = await import("../server/src/utils/syncConnectionRouting.js");
const { collectServerWatchedItems } = await import("../server/src/utils/forceSyncPlanner.js");

const baseUrl = "http://192.168.1.50:8080";
const connection = {
  provider: "silo", connectionId: "silo-main", serverId: "host", accountId: "account",
  profileId: "profile", apiKey: "fixture-profile", monitoringApiKey: "fixture-monitor", baseUrl,
};
const scope = { connectionId: "silo-main", siloServerId: "host", profileId: "profile" };

test("Silo build-3330 season and episode lookups use item collections scoped to the selected library", async () => {
  const requests = [];
  const fetchImpl = async (url, request) => {
    const parsed = new URL(url);
    requests.push({ path: parsed.pathname, params: [...parsed.searchParams.entries()], request });
    if (parsed.pathname.endsWith("/seasons")) return Response.json({ items: [{ season_number: 2 }] });
    return Response.json({ items: [{ content_id: "silo-episode-native", season_number: 2, episode_number: 4 }] });
  };
  const seasons = await fetchSiloSeriesSeasons({ baseUrl, apiKey: connection.apiKey, profileId: connection.profileId, seriesId: "silo-series-native", libraryId: "tv-selected", fetchImpl });
  const episodes = await fetchSiloSeasonEpisodes({ baseUrl, apiKey: connection.apiKey, profileId: connection.profileId, seriesId: "silo-series-native", seasonNumber: 2, libraryId: "tv-selected", fetchImpl });
  assert.deepEqual(seasons.items, [{ season_number: 2 }]);
  assert.deepEqual(episodes.items, [{ content_id: "silo-episode-native", season_number: 2, episode_number: 4 }]);
  assert.deepEqual(requests.map(({ path, params }) => [path, Object.fromEntries(params)]), [
    ["/api/v2/catalog/series/silo-series-native/seasons", { library_id: "tv-selected" }],
    ["/api/v2/catalog/series/silo-series-native/seasons/2/episodes", { library_id: "tv-selected" }],
  ]);
  for (const { request } of requests) assert.equal(request.headers["X-Profile-Id"], connection.profileId);
});

test("Silo episode catalog resolution returns the native episode and series IDs from the selected library", async () => {
  const requests = [];
  const target = await resolveSiloCatalogTarget({
    baseUrl, apiKey: connection.apiKey, profileId: connection.profileId, selectedLibraryIds: ["tv-selected", "tv-other"],
    media: { mediaType: "episode", showTvdbId: "show-tvdb", season: 2, episode: 4 },
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      requests.push(parsed);
      if (parsed.pathname.endsWith("/user/libraries")) return Response.json({ items: [
        { id: "tv-selected", type: "show" }, { id: "tv-other", type: "show" },
      ] });
      if (parsed.pathname === "/api/v2/catalog") return Response.json({ items: parsed.searchParams.get("library_id") === "tv-selected"
        ? [{ content_id: "silo-series-native", type: "series", tvdb_id: "show-tvdb", title: "Fixture series" }]
        : [{ content_id: "wrong-library-series", type: "series", tvdb_id: "show-tvdb", title: "Wrong library" }] });
      if (parsed.pathname.endsWith("/seasons")) return Response.json({ items: [{ season_number: 2 }] });
      if (parsed.pathname.endsWith("/episodes")) return Response.json({ items: [
        { content_id: "silo-episode-native", season_number: 2, episode_number: 4, title: "Fixture episode" },
      ] });
      if (parsed.pathname.endsWith("/silo-episode-native")) return Response.json({ content_id: "silo-episode-native", type: "episode", title: "Fixture episode" });
      assert.fail(`Unexpected Silo request: ${parsed.pathname}`);
    },
  });
  assert.equal(target.contentId, "silo-episode-native");
  assert.equal(target.mediaType, "episode");
  assert.equal(target.seriesId, "silo-series-native");
  assert.equal(target.libraryId, "tv-selected");
  assert.equal(target.seasonNumber, 2);
  assert.equal(target.episodeNumber, 4);
  assert.equal(target.seriesTitle, "Fixture series");
  assert.deepEqual(requests.filter((url) => url.pathname.includes("/seasons")).map((url) => url.searchParams.get("library_id")), ["tv-selected", "tv-selected"]);
  assert.ok(!requests.some((url) => url.pathname.includes("wrong-library-series")));
});

test("admin playback uses opaque paging and resumes an interrupted window without retaining out-of-scope rows", async () => {
  const cursors = [];
  const nowMs = Date.parse("2026-12-06T12:05:00Z");
  const ended_at = "2026-12-06T12:04:00Z";
  const row = { user_id: "account", profile_id: "profile", library_id: "selected", ended_at, end_reason: "aborted" };
  let online = false;
  const fetchImpl = async (url, request) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/user/libraries")) {
      assert.equal(request.headers["X-Profile-Id"], "profile");
      return Response.json({ items: [{ id: "selected", name: "Selected", type: "movie" }] });
    }
    const params = parsed.searchParams;
    assert.equal(params.get("user_id"), "account");
    assert.equal(params.get("profile_id"), "profile");
    assert.equal(request.headers["X-Profile-Id"], undefined);
    const cursor = params.get("cursor") || "";
    cursors.push([cursor, params.get("ended_before")]);
    if (cursor) {
      if (!online) throw new Error("temporary outage");
      return Response.json({ items: [{ ...row, session_id: "page-two" }], page: { has_more: false } });
    }
    return Response.json({
      items: [
        { ...row, session_id: "selected-stop" },
        { ...row, session_id: "other-library", library_id: "unselected" },
        { ...row, session_id: "other-account", user_id: "other" },
        { ...row, session_id: "other-profile", profile_id: "other" },
      ],
      page: { has_more: true, next_cursor: "opaque:2" },
    });
  };
  const options = { nowMs, fetchPlaybackHistory: fetchSiloAdminPlaybackHistory, fetchImpl, selectedLibraryIds: ["selected"] };
  const failed = await syncSiloPlaybackHistoryForConnection(connection, {}, null, options);
  assert.equal(failed.interrupted, true);
  assert.equal(getSiloPlaybackCheckpoint(scope).activeCursor, "opaque:2");
  assert.equal(getSiloPlaybackReceipt({ ...scope, sessionId: "selected-stop" }).outcome, "ignored_incomplete");
  for (const sessionId of ["other-library", "other-account", "other-profile"]) {
    assert.equal(getSiloPlaybackReceipt({ ...scope, sessionId }), null);
  }
  online = true;
  const recovered = await syncSiloPlaybackHistoryForConnection(connection, {}, null, { ...options, nowMs: nowMs + 60_000 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.resumed, true);
  assert.equal(getSiloPlaybackReceipt({ ...scope, sessionId: "page-two" }).outcome, "ignored_incomplete");
  assert.equal(getSiloPlaybackCheckpoint(scope).activeCursor, null);
  assert.deepEqual(cursors.map(([cursor]) => cursor), ["", "opaque:2", "opaque:2"]);
  assert.equal(new Set(cursors.map(([, end]) => end)).size, 1);
});

test("a Silo special keeps season zero and the series provider identity", async () => {
  const result = await resolveSiloPlaybackMedia({
    session_id: "special-play", media_item_id: "special", media_type: "episode", library_id: "selected",
  }, connection, {
    fetchCatalogItemDetail: async ({ contentId }) => ({ item: contentId === "special"
      ? { content_id: "special", type: "episode", title: "A Special", season_number: 0, episode_number: 2, series_id: "series", tmdb_id: 70 }
      : { content_id: "series", type: "series", title: "A Series", tmdb_id: 71 } }),
  });
  assert.equal(result.status, "resolved");
  assert.equal(result.media.season, 0);
  assert.equal(result.media.episode, 2);
  assert.equal(result.media.ids.tmdb, "71");
});

test("Silo keeps two distinct completions without counting a partial rewatch or a replaced client session", async () => {
  const playbackConnection = { ...connection, connectionId: "silo-rewatch" };
  const receiptScope = { ...scope, connectionId: playbackConnection.connectionId };
  const baseRow = {
    user_id: "account", profile_id: "profile", library_id: "selected", media_item_id: "rewatch-movie",
    media_type: "movie", duration_seconds: 1200, end_reason: "stopped",
  };
  const makeRow = (session_id, ended_at, changes = {}) => ({
    ...baseRow, session_id, ended_at, completed: true, end_position_seconds: 1200, ...changes,
  });
  const watched = [];
  const resume = [];
  const result = await syncSiloPlaybackHistoryForConnection(playbackConnection, {}, null, {
    nowMs: Date.parse("2026-12-06T12:09:00Z"),
    selectedLibraryIds: ["selected"], prefetch: false,
    fetchImpl: async () => Response.json({ items: [{ id: "selected", name: "Selected", type: "movie" }] }),
    fetchCatalogItemDetail: async () => ({
      item: { content_id: "rewatch-movie", type: "movie", title: "Rewatch fixture", tmdb_id: "71", duration_seconds: 1200 },
    }),
    fetchPlaybackHistory: async () => ({
      items: [
        makeRow("rewatch-partial", "2026-12-06T12:08:00Z", { completed: false, end_position_seconds: 310 }),
        makeRow("compat", "2026-12-06T12:07:00Z", { is_jellyfin_client: true }),
        makeRow("replaced", "2026-12-06T12:06:00Z", { completed: false, end_reason: "replaced", compat_origin: true }),
        makeRow("native", "2026-12-06T12:03:00Z"),
      ],
      hasMore: false,
    }),
    dispatchPlaystate: async (media) => { watched.push(media.sessionId); return { status: "success" }; },
    dispatchProgress: async (media) => { resume.push(media.positionMs); return { status: "success" }; },
    recordSyncHistory: async () => {},
  });
  assert.equal(result.recorded, 2);
  assert.equal(result.ignoredReplaced, 1);
  assert.equal(result.partialProgress, 0);
  assert.deepEqual(watched, ["native", "compat"]);
  assert.deepEqual(resume, []);
  assert.equal(getSiloPlaybackReceipt({ ...receiptScope, sessionId: "rewatch-partial" }).outcome, "ignored_incomplete");
  assert.equal(getSiloPlaybackReceipt({ ...receiptScope, sessionId: "replaced" }).outcome, "ignored_replaced");
});

test("automatic provisioning accepts the real nested create response and preserves other profile mappings", async () => {
  const requests = [];
  const result = await provisionSiloWebhookSyncConnection({
    baseUrl, apiKey: connection.apiKey, profileId: connection.profileId, externalUserId: "plekt:test",
    fetchImpl: async (url, req) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/capabilities")) return Response.json({ available: true });
      if (pathname.endsWith("/connections") && req.method === "GET") return Response.json({ items: [] });
      if (pathname.endsWith("/connections") && req.method === "POST") {
        return Response.json({ connection: { id: "auto-1" }, webhook_url: "/api/v2/webhook-sync/webhooks/fixture" }, { status: 201 });
      }
      assert.ok(pathname.endsWith("/auto-1/profile-mappings"));
      if (req.method === "GET") return Response.json({ mappings: [{ external_user_id: "peer", silo_profile_id: "peer-profile" }] });
      requests.push(JSON.parse(req.body));
      return Response.json({});
    },
  });
  assert.equal(result.webhookConnectionId, "auto-1");
  assert.deepEqual(requests[0].mappings.map((entry) => [entry.external_user_id, entry.silo_profile_id]), [
    ["peer", "peer-profile"], ["plekt:test", "profile"],
  ]);
});

test("lost acknowledgement is confirmed from the profile occurrence before any repeat webhook", async () => {
  const timestamp = "2026-12-06T12:01:00.450Z";
  const media = { title: "Fixture film", type: "movie", ids: { tmdb: "12" }, timestamp };
  const webhookUrl = `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`;
  let posts = 0;
  let exports = 0;
  const options = {
    webhookUrl, selectedLibraryIds: ["selected"], nowMs: Date.parse("2026-12-06T12:02:00Z"),
    resolveTarget: async () => ({ contentId: "fixture-film", libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "12" } }),
    fetchImpl: async (url, req) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/webhooks/fixture")) {
        posts += 1;
        assert.equal(JSON.parse(req.body).timestamp, timestamp);
        throw new Error("connection dropped after applying");
      }
      assert.equal(req.headers["X-Profile-Id"], connection.profileId);
      if (pathname.endsWith("/profile/export")) {
        exports += 1;
        return Response.json({
          format: "silo-profile-export", version: 2,
          data: { watch_history: { history: [{ item: "fixture-film", watched_at: timestamp, completed: true, source: "import" }] } },
        });
      }
      return Response.json({ user_state: { played: true } });
    },
  };
  const first = await markSiloPlayed(media, connection, options);
  assert.equal(first.uncertain, true);
  const second = await markSiloPlayed(media, connection, options);
  assert.equal(second.status, "ok");
  assert.equal(second.skippedDuplicateSend, true);
  assert.equal(second.dateApplied, true);
  assert.equal(posts, 1);
  assert.equal(exports, 1);
});

test("Silo writeback preserves a newer native resume observed before sending a stale watch", async () => {
  const timestamp = "2026-12-06T12:01:00.450Z";
  const newerProgress = "2026-12-06T12:01:02.000Z";
  const media = { title: "Fixture film with newer resume", type: "movie", ids: { tmdb: "13" }, timestamp };
  const requests = [];
  const result = await markSiloPlayed(media, connection, {
    webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`,
    selectedLibraryIds: ["selected"],
    nowMs: Date.parse("2026-12-06T12:02:00Z"),
    resolveTarget: async () => ({ contentId: "newer-resume", libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "13" } }),
    fetchImpl: async (url, request) => {
      const path = new URL(url).pathname;
      requests.push([request.method, path]);
      assert.equal(request.headers["X-Profile-Id"], connection.profileId);
      if (path === "/api/v2/progress") return Response.json({
        items: [{ media_item_id: "newer-resume", position_seconds: 410, updated_at: newerProgress }],
      });
      return Response.json({ user_state: { played: false, position_seconds: 410 } });
    },
  });
  assert.deepEqual(requests, [["GET", "/api/v2/catalog/items/newer-resume"], ["GET", "/api/v2/progress"]]);
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "silo_newer_local_state");
});

// Live on Silo b21744ba: an unwatch cutoff taken just before the webhook drops
// the older play, logs the event as applied, and exposes no clock or history row.
function inFlightUnwatchFixture({ contentId, timestamp, playedBefore = false, events = null }) {
  const state = { played: playedBefore, sent: false, requests: [] };
  const fetchImpl = async (url, request = {}) => {
    const path = new URL(url).pathname;
    const method = String(request.method || "GET").toUpperCase();
    state.requests.push([method, path]);
    if (path.endsWith("/webhooks/fixture")) {
      state.sent = true;
      state.played = false;
      return new Response(null, { status: 204 });
    }
    if (path === `/api/v2/watched/${contentId}` && method === "POST") {
      state.played = true;
      return Response.json({ ok: true });
    }
    if (path.endsWith("/events")) {
      return events ? Response.json({ items: events }) : Response.json({ detail: "primary profile required" }, { status: 403 });
    }
    if (path === "/api/v2/profile/export") return Response.json({ format: "silo-profile-export", version: 2, data: { watch_history: { history: [] } } });
    return Response.json({ user_state: { played: state.played }, user_data: { played: state.played, position_seconds: 0 } });
  };
  return { state, fetchImpl };
}

test("a native Silo unwatch logged against an applied webhook is not overwritten by the REST fallback", async () => {
  const timestamp = "2026-12-18T18:40:34.161Z";
  const contentId = "unwatched-in-flight";
  const { state, fetchImpl } = inFlightUnwatchFixture({
    contentId, timestamp,
    events: [{
      id: "1", outcome: "applied", summary: "Applied watch progress event",
      body_excerpt: `{\n  "notification_type": "PlaybackStop",\n  "timestamp": "${timestamp}"\n}`,
      attrs: { matched_media_item_id: contentId, external_item_id: contentId },
    }],
  });
  const result = await markSiloPlayed({ title: "Fixture film unwatched in flight", type: "movie", ids: { tmdb: "14" }, timestamp }, connection, {
    webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`, webhookConnectionId: "wh-1",
    selectedLibraryIds: ["selected"], nowMs: Date.parse("2026-12-18T18:41:00Z"), fetchImpl,
    resolveTarget: async () => ({ contentId, libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "14" } }),
  });
  assert.equal(state.sent, true);
  assert.equal(state.played, false, "the REST fallback must not re-mark an item Silo kept unwatched");
  assert.ok(!state.requests.some(([method, path]) => method === "POST" && path === `/api/v2/watched/${contentId}`));
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "silo_newer_local_state");
});

test("an item unwatched between Plekt's check and its watched webhook keeps the unwatch", async () => {
  const timestamp = "2026-12-18T18:40:34.161Z";
  const contentId = "watched-then-unwatched";
  const { state, fetchImpl } = inFlightUnwatchFixture({ contentId, timestamp, playedBefore: true });
  const result = await markSiloPlayed({ title: "Fixture film unwatched during send", type: "movie", ids: { tmdb: "15" }, timestamp }, connection, {
    webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`, webhookConnectionId: "wh-1",
    selectedLibraryIds: ["selected"], nowMs: Date.parse("2026-12-18T18:41:00Z"), fetchImpl,
    resolveTarget: async () => ({ contentId, libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "15" } }),
  });
  assert.equal(state.played, false);
  assert.ok(!state.requests.some(([method, path]) => method === "POST" && path === `/api/v2/watched/${contentId}`));
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "silo_newer_local_state");
});

test("Silo outbound destination requires both writeback configuration and a receive role", () => {
  const configured = { ...connection, writebackConfigured: true };
  const config = { connections: {
    "silo-main": configured,
    "silo-read-only": { ...configured, connectionId: "silo-read-only", profileId: "other", writebackConfigured: false },
    "silo-send": { ...configured, connectionId: "silo-send", profileId: "sender", sync: { preset: "source_only" } },
  } };
  const targets = getTargetConnectionsForSource("jellyfin", config, "watched", { enforceLibraryMonitoring: false });
  assert.deepEqual(targets.filter((target) => target.provider === "silo").map((target) => target.connectionId), ["silo-main"]);
});

test("Force Sync reads a proven Silo playback date when the catalog only supplies the watched flag", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const timestamp = "2026-12-06T12:01:00.450Z";
  const silo = { ...connection, libraryMonitoring: {
    serverId: connection.serverId, selectedIds: ["selected"], updatedAt: 1,
  } };
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/api/v2/user/libraries") return Response.json({ items: [{ id: "selected", name: "Selected", type: "movie" }] });
    if (path === "/api/v2/catalog") return Response.json({
      items: [{ content_id: "dated-film", type: "movie", title: "Dated fixture", tmdb_id: "41", user_state: { played: true } }],
    });
    assert.equal(path, "/api/v2/profile/export");
    return Response.json({ format: "silo-profile-export", version: 2, data: { watch_history: { history: [
      { item: "dated-film", watched_at: timestamp, source: "playback", completed: true },
      { item: "dated-film", watched_at: "2026-12-06T12:02:00Z", source: "manual", completed: true },
    ] } } });
  };
  const result = await collectServerWatchedItems({ connections: { [silo.connectionId]: silo } }, { scope: { servers: ["silo"] } });
  assert.deepEqual(result.scopeErrors, []);
  assert.equal(new Date(result.itemsByServer.silo[0].timestamp).toISOString(), timestamp);
});

test("Silo state reconciliation preserves a newer local watch and ignores omitted played state", async () => {
  let playedFlag;
  let localDate = "2026-12-06T12:01:00Z";
  let unwatchCount = 0;
  let concurrentDate = "";
  let watchRow = null;
  const options = {
    now: Date.parse("2026-12-06T12:02:00Z"),
    selectedLibraryIds: ["selected"],
    deps: {
      fetchSiloCatalogItemDetail: async () => ({
        item: {
          content_id: "state-movie", type: "movie", library_id: "selected", title: "State fixture", tmdb_id: "31",
          ...(playedFlag === undefined ? {} : { user_state: { played: playedFlag } }),
        },
      }),
      getPlaystateForMedia: async () => ({ state: "watched", watched_at: localDate }),
      getPlaystateForMediaSync: () => ({ state: "watched", watched_at: localDate }),
      findWatchedByAnyMediaKey: async () => watchRow,
      getSiloStateObservation: () => ({ played: true, confirmedPlayedAt: "2026-12-06T12:00:00Z", observedAt: "2026-12-06T12:00:00Z" }),
      applyUnwatchedTransition: async (_media, _config, _loop, { shouldDefer }) => {
        if (concurrentDate) {
          localDate = concurrentDate;
          assert.equal(shouldDefer(), true);
          return { deferred: true };
        }
        unwatchCount += 1;
        return { alreadyUnwatched: false };
      },
      findRecentSiloWritebackDelivery: () => null,
      lastOutboundPlayedMarkAt: async () => null,
      watchedPlayedSyncEnabled: () => true,
      clearOutboundPlayedMarks: async () => {},
      recordSyncHistory: async () => {},
    },
  };
  const event = { profile_id: "profile", content_id: "state-movie", library_id: "selected" };
  const reconcile = () => handleSiloUserStateEvent(connection, event, {}, null, options);
  assert.equal((await reconcile()).outcome.action, "skipped_unknown_state");
  playedFlag = false;
  assert.equal((await reconcile()).outcome.action, "blocked_newer_local_watch");
  assert.equal(unwatchCount, 0);
  // Confirming the Silo mark in Manual Watch review dates it just after the observation: still Silo's own mark.
  watchRow = { source: "silo", source_connection_id: "another", watched_at: localDate, watch_provenance: JSON.stringify({ ingest_path: "manual_watch_review" }) };
  assert.equal((await reconcile()).outcome.action, "blocked_newer_local_watch");
  watchRow = { ...watchRow, source_connection_id: connection.connectionId };
  assert.equal((await reconcile()).outcome.action, "unwatched_applied");
  watchRow = { ...watchRow, watched_at: "2026-12-06T12:00:30Z" };
  assert.equal((await reconcile()).outcome.action, "blocked_newer_local_watch");
  watchRow = null; unwatchCount = 0;
  localDate = "2026-12-06T12:00:00Z";
  assert.equal((await reconcile()).outcome.action, "unwatched_applied");
  assert.equal(unwatchCount, 1);
  concurrentDate = "2026-12-06T12:01:30Z";
  assert.equal((await reconcile()).outcome.action, "unwatch_deferred");
  assert.equal(unwatchCount, 1);
});

test("Silo holds future writeback and suppresses a queued write superseded by newer local state", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const media = { type: "movie", title: "Future fixture", ids: { tmdb: "23" }, watched_at: "2026-12-06T12:03:00Z" };
  const options = {
    nowMs, webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`, selectedLibraryIds: ["selected"],
    resolveTarget: async () => ({ contentId: "future-film", libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "23" } }),
    fetchImpl: async () => assert.fail("The write must stay local"),
  };
  assert.equal((await markSiloPlayed(media, connection, options)).reason, "future_source_timestamp");
  const result = await markSiloPlayed(media, connection, {
    ...options,
    readLocalState: () => ({ state: "unwatched", watched_at: "2026-12-06T12:04:00Z" }),
  });
  assert.equal(result.reason, "plekt_newer_local_state");
});

test("markSiloUnplayed, setSiloProgress(0), and clearSiloProgressForConnection clear retained Silo resume positions", async () => {
  const media = { type: "movie", title: "Resume Fixture", ids: { tmdb: "99001" }, watched_at: "2026-12-06T12:00:00Z" };
  let resumeSeconds = 842;
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    requests.push({ method: init.method || "GET", path: parsed.pathname });
    if (parsed.pathname === "/api/v2/webhook-sync/webhooks/fixture") {
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname === "/api/v2/progress/resume-film/position" && init.method === "DELETE") {
      resumeSeconds = 0;
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname === "/api/v2/catalog/items/resume-film") {
      return Response.json({
        content_id: "resume-film",
        type: "movie",
        library_id: "selected",
        user_state: { played: false },
        user_data: { played: false, position_seconds: resumeSeconds },
      });
    }
    if (parsed.pathname === "/api/v2/progress") {
      return Response.json({
        items: resumeSeconds > 0 ? [{ media_item_id: "resume-film", position_seconds: resumeSeconds, updated_at: "2026-12-06T11:55:00Z" }] : [],
      });
    }
    return new Response("Not found", { status: 404 });
  };
  const sharedOpts = {
    nowMs: Date.parse("2026-12-06T12:00:00Z"),
    webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`,
    selectedLibraryIds: ["selected"],
    resolveTarget: async () => ({ contentId: "resume-film", libraryId: "selected", mediaType: "movie", providerIds: { tmdb: "99001" } }),
    fetchImpl,
  };

  // 1) markSiloUnplayed falls back to DELETE /progress/:id/position when Silo leaves resume progress > 0 after TogglePlayed(false).
  const unwatchRes = await markSiloUnplayed(media, connection, sharedOpts);
  assert.equal(unwatchRes.status, "ok");
  assert.equal(unwatchRes.readback, "confirmed");
  assert.equal(resumeSeconds, 0);
  assert.ok(requests.some((r) => r.method === "DELETE" && r.path === "/api/v2/progress/resume-film/position"));

  // 2) setSiloProgress(0) clears via DELETE /progress/:id/position without touching the webhook.
  resumeSeconds = 420;
  requests.length = 0;
  const zeroRes = await setSiloProgress(media, 0, 3600_000, connection, sharedOpts);
  assert.equal(zeroRes.status, "ok");
  assert.equal(zeroRes.positionMs, 0);
  assert.equal(resumeSeconds, 0);
  assert.ok(!requests.some((r) => r.path.includes("/webhook-sync/")));

  // 3) clearSiloProgressForConnection clears directly even without a configured webhook URL.
  resumeSeconds = 300;
  const directRes = await clearSiloProgressForConnection(media, connection, {
    selectedLibraryIds: ["selected"],
    resolveTarget: sharedOpts.resolveTarget,
    fetchImpl,
  });
  assert.equal(directRes.status, "ok");
  assert.equal(directRes.cleared, true);
  assert.equal(resumeSeconds, 0);
});

test("Silo writeback falls back to native REST endpoints when webhook returns 204 unapplied and preserves newer local state", async () => {
  let played = false;
  let resumeSeconds = 0;
  let progressUpdatedAt = null;
  let stateUpdatedAt = null;
  let forbidNativeWrites = false;
  const calls = [];
  const baseTs = "2026-12-06T12:00:00.000Z";
  const makeOptions = (contentId, extra = {}) => ({
    nowMs: Date.parse("2026-12-06T12:05:00.000Z"),
    webhookUrl: `${baseUrl}/api/v2/webhook-sync/webhooks/fixture`,
    selectedLibraryIds: ["selected"],
    resolveTarget: async () => ({
      contentId,
      libraryId: "selected",
      mediaType: "episode",
      hasWebhookProviderIds: true,
      providerIds: { tvdb: "10617752", tmdb: "5593205" },
      ...extra.target,
    }),
    fetchImpl: async (url, req = {}) => {
      const parsed = new URL(url);
      const method = String(req.method || "GET").toUpperCase();
      calls.push({ method, path: parsed.pathname, body: req.body ? JSON.parse(req.body) : null });
      if (parsed.pathname.endsWith("/webhooks/fixture")) {
        // Simulates Silo accepting and ignoring an unmatched webhook payload with 204.
        return new Response(null, { status: 204 });
      }
      if (parsed.pathname === `/api/v2/watched/${contentId}` && method === "POST") {
        if (forbidNativeWrites) return new Response("Forbidden", { status: 403 });
        played = true;
        resumeSeconds = 0;
        return Response.json({ ok: true });
      }
      if (parsed.pathname === `/api/v2/watched/${contentId}` && method === "DELETE") {
        if (forbidNativeWrites) return new Response("Forbidden", { status: 403 });
        played = false;
        resumeSeconds = 0;
        return new Response(null, { status: 204 });
      }
      if (parsed.pathname === "/api/v2/sync/progress" && method === "POST") {
        if (forbidNativeWrites) return new Response("Forbidden", { status: 403 });
        const entry = calls[calls.length - 1].body.items[0];
        resumeSeconds = Math.round(entry.position_ms / 1000);
        progressUpdatedAt = entry.updated_at || baseTs;
        return Response.json({ items: [{ index: 0, media_item_id: contentId, status: "success" }], summary: { total: 1, succeeded: 1, failed: 0 } });
      }
      if (parsed.pathname === `/api/v2/catalog/items/${contentId}`) {
        return Response.json({
          content_id: contentId,
          type: "episode",
          library_id: "selected",
          user_state: {
            played,
            ...(stateUpdatedAt ? { updated_at: stateUpdatedAt } : {}),
          },
          user_data: {
            played,
            position_seconds: resumeSeconds,
            ...(progressUpdatedAt ? { progress_updated_at: progressUpdatedAt } : {}),
          },
        });
      }
      if (parsed.pathname === "/api/v2/progress") {
        return Response.json({
          items: resumeSeconds > 0 ? [{ media_item_id: contentId, position_seconds: resumeSeconds, updated_at: progressUpdatedAt || "2026-12-06T11:55:00.000Z" }] : [],
        });
      }
      return new Response("Not found", { status: 404 });
    },
    ...extra.options,
  });

  const episode = { title: "Sweetpea - S01E02", type: "episode", season: 1, episode: 2, ids: { tvdb: "421654" }, watched_at: baseTs };

  // 1) Watched fallback: POST /api/v2/watched/:id marks episode played after webhook 204 left played=false.
  const watchedRes = await markSiloPlayed(episode, connection, makeOptions("ep-1"));
  assert.equal(watchedRes.status, "ok");
  assert.equal(watchedRes.via, "rest_api");
  assert.equal(watchedRes.dateApplied, false, "a watched flag alone does not confirm the supplied date");
  assert.equal(played, true);
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/api/v2/watched/ep-1"));

  // 2) Progress fallback: POST /api/v2/sync/progress sets progress when webhook 204 leaves position=0.
  played = false;
  resumeSeconds = 0;
  calls.length = 0;
  const progRes = await setSiloProgress(episode, 450_000, 2500_000, connection, makeOptions("ep-2"));
  assert.equal(progRes.status, "ok");
  assert.equal(progRes.via, "rest_api");
  assert.equal(progRes.positionMs, 450_000);
  assert.equal(resumeSeconds, 450);
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/api/v2/sync/progress"));

  // 3) Unwatched fallback: DELETE /api/v2/watched/:id clears watched state when webhook 204 leaves played=true.
  played = true;
  resumeSeconds = 120;
  progressUpdatedAt = null;
  calls.length = 0;
  const unwatchRes = await markSiloUnplayed(episode, connection, makeOptions("ep-3"));
  assert.equal(unwatchRes.status, "ok");
  assert.equal(unwatchRes.via, "rest_api");
  assert.equal(played, false);
  assert.equal(resumeSeconds, 0);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/api/v2/watched/ep-3"));

  // 4) Newer Silo local state must still short-circuit as skipped_newer without calling native REST writeback.
  played = false;
  stateUpdatedAt = "2026-12-06T12:04:00.000Z";
  calls.length = 0;
  const newerRes = await markSiloPlayed(episode, connection, makeOptions("ep-4"));
  assert.equal(newerRes.status, "skipped");
  assert.equal(newerRes.reason, "silo_newer_local_state");
  assert.ok(!calls.some((c) => c.path.startsWith("/api/v2/watched/")));

  // 5) Episode missing episode-level provider IDs still succeeds via direct REST API without sending webhook.
  stateUpdatedAt = null;
  played = false;
  calls.length = 0;
  const noIdsRes = await markSiloPlayed(episode, connection, makeOptions("ep-5", {
    target: { hasWebhookProviderIds: false, providerIds: {} },
  }));
  assert.equal(noIdsRes.status, "ok");
  assert.equal(noIdsRes.via, "rest_api");
  assert.equal(played, true);
  assert.ok(!calls.some((c) => c.path.endsWith("/webhooks/fixture")));

  // 6) When native REST fallback is also 403 Forbidden, surface actionable error detail.
  played = false;
  forbidNativeWrites = true;
  const forbiddenRes = await markSiloPlayed(episode, connection, makeOptions("ep-6"));
  assert.equal(forbiddenRes.status, "not_found");
  assert.equal(forbiddenRes.reason, "silo_readback_unapplied");
  assert.match(forbiddenRes.detail, /403 Forbidden/);
});

test("Silo clients coalesce concurrent catalog lookups, serialize profile exports, and retry 429/409", async () => {
  const counts = { libraries: 0, catalog: 0, seasons: 0, episodes: 0, detail: 0, export: 0, watched: 0, webhook: 0 };
  let activeExports = 0;
  let maxActiveExports = 0;
  let webhookAttempts = 0;
  let export409Left = 1;
  let catalog429Left = 1;

  const fetchImpl = async (url, req = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/api/v2/user/libraries") {
      counts.libraries += 1;
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({ items: [{ id: "tv", name: "TV", type: "show" }] });
    }
    if (pathname === "/api/v2/catalog") {
      counts.catalog += 1;
      if (catalog429Left > 0) {
        catalog429Left -= 1;
        return new Response(JSON.stringify({ detail: "Too many requests" }), { status: 429, headers: { "retry-after": "0" } });
      }
      return Response.json({ items: [{ content_id: "series-1", type: "series", title: "Show", tvdb_id: "5001" }] });
    }
    if (pathname === "/api/v2/catalog/series/series-1/seasons") {
      counts.seasons += 1;
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({ items: [{ season_number: 1 }] });
    }
    if (pathname === "/api/v2/catalog/series/series-1/seasons/1/episodes") {
      counts.episodes += 1;
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({
        items: [1, 2, 3, 4].map((ep) => ({
          content_id: `ep-${ep}`, type: "episode", season_number: 1, episode_number: ep, tmdb_id: String(7000 + ep),
        })),
      });
    }
    if (pathname.startsWith("/api/v2/catalog/items/")) {
      counts.detail += 1;
      return Response.json({ content_id: pathname.split("/").pop(), type: "episode", tmdb_id: "7001", user_state: { played: false } });
    }
    if (pathname === "/api/v2/profile/export") {
      counts.export += 1;
      activeExports += 1;
      maxActiveExports = Math.max(maxActiveExports, activeExports);
      await new Promise((r) => setTimeout(r, 15));
      activeExports -= 1;
      if (export409Left > 0) {
        export409Left -= 1;
        return new Response(JSON.stringify({ detail: "Another profile export or import is running" }), { status: 409, headers: { "retry-after": "0" } });
      }
      return Response.json({ format: "silo-profile-export", version: 2, data: { watch_history: { history: [] } }, items: [] });
    }
    if (pathname.endsWith("/webhooks/fixture")) {
      counts.webhook += 1;
      webhookAttempts += 1;
      if (webhookAttempts === 1) {
        return new Response(JSON.stringify({ detail: "Too many requests" }), { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(null, { status: 204 });
    }
    if (pathname.startsWith("/api/v2/watched/")) {
      counts.watched += 1;
      return Response.json({ ok: true });
    }
    return new Response("Not found", { status: 404 });
  };

  // 1) Shared catalogCache coalesces concurrent lookups + retries initial 429 on /catalog.
  const catalogCache = new Map();
  const resolved = await Promise.all([1, 2, 3, 4].map((ep) => resolveSiloCatalogTarget({
    baseUrl, apiKey: connection.apiKey, profileId: connection.profileId,
    selectedLibraryIds: ["tv"],
    media: { mediaType: "episode", season: 1, episode: ep, showTvdbId: "5001" },
    catalogCache, fetchImpl,
  })));
  assert.equal(resolved.filter(Boolean).length, 4);
  assert.equal(counts.libraries, 1);
  assert.equal(counts.catalog, 2); // 1 initial 429 + 1 retry
  assert.equal(counts.seasons, 1);
  assert.equal(counts.episodes, 1);

  // Missing show resolves directly from cached catalog with 0 HTTP requests.
  const missing = await resolveSiloCatalogTarget({
    baseUrl, apiKey: connection.apiKey, profileId: connection.profileId,
    selectedLibraryIds: ["tv"],
    media: { mediaType: "episode", season: 1, episode: 1, showTvdbId: "999999" },
    catalogCache, fetchImpl,
  });
  assert.equal(missing, null);
  assert.equal(counts.libraries, 1);
  assert.equal(counts.catalog, 2);

  // 2) Concurrent profile exports serialize per (baseUrl, profileId) and retry 409 when retryBusy is true.
  const exports = await Promise.all([
    fetchSiloProfileExport(baseUrl, connection.apiKey, { profileId: connection.profileId, fetchImpl, retryBusy: true }),
    fetchSiloProfileExport(baseUrl, connection.apiKey, { profileId: connection.profileId, fetchImpl, retryBusy: true }),
  ]);
  assert.equal(exports.length, 2);
  assert.equal(maxActiveExports, 1);
  assert.equal(counts.export, 3); // 1st 409 + 1 retry + 2nd export
});

// Step 6 (18 December 2026): a Silo played flag for a show set to a non-Aired order is translated
// to its verified aired episode before it is saved or queued, and the episode-order identity
// survives the reconcile provenance. A refused translation writes nothing.
test("Silo reconciliation carries the episode-order identity for a non-Aired-order show", async () => {
  const seen = [];
  let resolver = async (media) => ({ ...media, watchProvenance: { episode_order: { tvdbId: "555", dvdId: 9, airedId: 7, order: "dvd" } } });
  const capture = (kind) => async (media) => { seen.push({ kind, media }); return kind === "review" ? { queued: true, review: {} } : { inserted: true, summary: {} }; };
  const options = {
    now: Date.parse("2026-12-18T12:00:00Z"),
    selectedLibraryIds: ["selected"],
    deps: {
      fetchSiloCatalogItemDetail: async () => ({
        item: { content_id: "episode-tvdb-555-2-1", type: "episode", library_id: "selected", title: "Order fixture", series_title: "Order Show",
          tvdb_id: "555", season_number: 2, episode_number: 1, user_state: { played: true, played_at: "2026-12-18T11:00:00Z" } },
      }),
      getPlaystateForMedia: async () => null,
      getPlaystateForMediaSync: () => null,
      findWatchedByAnyMediaKey: async () => null,
      getSiloStateObservation: () => ({ played: false, observedAt: "2026-12-18T10:00:00Z" }),
      upsertSiloStateObservation: () => {},
      resolveOrderMediaForPolling: (media, config, log) => resolver(media, config, log),
      applyWatchedTransition: capture("watched"),
      enqueueManualWatchReview: capture("review"),
      isDeletedWatchSuppressed: () => false,
      findRecentSiloWritebackDelivery: () => null,
      hasSiloPlaybackReceiptForItem: () => false,
      lastOutboundPlayedMarkAt: async () => null,
      watchedPlayedSyncEnabled: () => true,
      canSourceSendState: () => true,
      recordSyncHistory: async () => {},
    },
  };
  const event = { profile_id: "profile", content_id: "episode-tvdb-555-2-1", library_id: "selected", event: "user_state.changed" };
  await handleSiloUserStateEvent(connection, event, {}, null, options);
  assert.equal(seen.length, 1, "the played flag was neither saved nor queued");
  const provenance = seen[0].media.watchProvenance;
  assert.deepEqual(provenance.episode_order, { tvdbId: "555", dvdId: 9, airedId: 7, order: "dvd" });
  assert.equal(provenance.source, "silo");
  assert.deepEqual(seen[0].media.watch_provenance, provenance);

  resolver = async () => null;
  seen.length = 0;
  const refused = await handleSiloUserStateEvent(connection, event, {}, null, options);
  assert.equal(refused.outcome.action, "episode_order_unresolved");
  assert.equal(seen.length, 0);
});

// Step 6 (18 December 2026): a finished Silo episode session is translated through the episode-order
// check before it is saved; the identity reaches the stored provenance and a refusal records nothing.
test("Silo playback carries the episode-order identity and skips an unresolved episode", async () => {
  const playbackConnection = { ...connection, connectionId: "silo-order" };
  const identity = { tvdbId: "556", dvdId: 17, airedId: 17, order: "dvd" };
  const { db, toJson } = await import("../server/src/db.js");
  const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
  const ep = (season, episode) => ({ id: 17, seriesId: 556, season, episode, name: "Order playback", air_date: "2000-01-01", overview: "", still_path: null, runtime: 22 });
  const orders = { tvdbId: 556, orders: { official: [ep(2, 1)], dvd: [ep(1, 3)], absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [] }, labels: {}, fetchedAt: Date.now() + 3600000 };
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)").run("order_catalogue_v4_556", "556", "Order Playback Show", toJson(orders), orders.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:556", toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource("556", "tvdb", { rowNumbering: "tvdb" });
  let resolver = async (media) => ({ ...media, watchProvenance: { episode_order: identity } });
  const watched = [];
  const run = (sessionId) => syncSiloPlaybackHistoryForConnection(playbackConnection, {}, null, {
    nowMs: Date.parse("2026-12-18T12:09:00Z"),
    selectedLibraryIds: ["selected"], prefetch: false,
    fetchImpl: async () => Response.json({ items: [{ id: "selected", name: "Selected", type: "tvshows" }] }),
    fetchCatalogItemDetail: async () => ({
      item: { content_id: "episode-tvdb-556-2-1", type: "episode", title: "Order playback", series_title: "Order Playback Show",
        tvdb_id: "556", season_number: 2, episode_number: 1, duration_seconds: 1200 },
    }),
    fetchPlaybackHistory: async () => ({
      items: [{ user_id: "account", profile_id: "profile", library_id: "selected", media_item_id: "episode-tvdb-556-2-1", media_type: "episode",
        duration_seconds: 1200, end_reason: "stopped", session_id: sessionId, ended_at: "2026-12-18T12:03:00Z", completed: true, end_position_seconds: 1200 }],
      hasMore: false,
    }),
    resolveOrderMedia: (media, config, log) => resolver(media, config, log),
    dispatchPlaystate: async (media) => { watched.push(media); return { status: "success" }; },
    dispatchProgress: async () => ({ status: "success" }),
    recordSyncHistory: async () => {},
  });
  resolver = async () => null;
  const refused = await run("order-refused");
  assert.equal(refused.recorded, 0);
  assert.equal(watched.length, 0);
  resolver = async (media) => ({ ...media, tvdb_id: "556", ids: { ...media.ids, tvdb: "556" }, watchProvenance: { episode_order: identity } });
  const result = await run("order-accepted");
  assert.equal(result.recorded, 1);
  const row = db.prepare("SELECT watch_provenance FROM watch_history WHERE media_type='episode' AND show_title='Order Playback Show'").get();
  assert.deepEqual(JSON.parse(row.watch_provenance).episode_order, identity);
});
