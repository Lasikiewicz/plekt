import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-now-playing-");

const { fetchSiloLiveSessions } = await import("../server/src/utils/siloSyncClient.js");
const { fetchLiveSessions, resetLiveSessionBackoff } = await import("../server/src/utils/liveSessions.js");
const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
const { viewerPollConnectionIds } = await import("../server/src/utils/liveSessionViewers.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const repo = await import("../server/src/utils/dataRepo.js");

const BASE_URL = "http://192.168.1.50:8090";

test("fetchSiloLiveSessions scopes admin monitoring sessions by profile/account and falls back cleanly to household sessions", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    requests.push({ path: parsed.pathname, headers: init.headers });
    if (parsed.pathname === "/api/v2/admin/sessions") {
      return Response.json({
        items: [
          { session_id: "s1", user_id: "acct-1", profile_id: "prof-a", media_item_id: "m1", media_type: "movie", media_title: "Movie A", file_duration: 1000, position_seconds: 120, is_paused: false },
          { session_id: "s2", user_id: "acct-1", profile_id: "prof-b", media_item_id: "m2", media_type: "movie", media_title: "Movie B", file_duration: 1000, position_seconds: 60, is_paused: false },
          { session_id: "s3", user_id: "acct-other", profile_id: "prof-a", media_item_id: "m3", media_type: "movie", media_title: "Movie C", file_duration: 1000, position_seconds: 60, is_paused: false },
        ],
      });
    }
    if (parsed.pathname === "/api/v2/profiles/household/sessions") {
      if (init.headers["X-Profile-Id"] === "prof-secondary") {
        return Response.json({ detail: "forbidden" }, { status: 403 });
      }
      return Response.json({
        items: [
          { id: "h1", user_id: "acct-1", profile_id: "prof-a", media_item_id: "m1", media_type: "movie", media_title: "Household Film", file_duration: 500, position_seconds: 250, is_paused: true },
        ],
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const adminRes = await fetchSiloLiveSessions({
    baseUrl: BASE_URL,
    apiKey: "profile-key",
    monitoringApiKey: "monitor-key",
    profileId: "prof-a",
    accountId: "acct-1",
    fetchImpl,
  });
  assert.equal(adminRes.ok, true);
  assert.equal(adminRes.mode, "admin");
  assert.deepEqual(adminRes.items.map((item) => item.session_id), ["s1"]);
  assert.equal(requests[0].path, "/api/v2/admin/sessions");
  assert.equal(requests[0].headers.Authorization, "Bearer monitor-key");
  assert.equal(requests[0].headers["X-Profile-Id"], undefined);

  const householdRes = await fetchSiloLiveSessions({
    baseUrl: BASE_URL,
    apiKey: "profile-key",
    profileId: "prof-a",
    accountId: "acct-1",
    fetchImpl,
  });
  assert.equal(householdRes.ok, true);
  assert.equal(householdRes.mode, "household");
  assert.deepEqual(householdRes.items.map((item) => item.id), ["h1"]);
  assert.equal(requests[1].path, "/api/v2/profiles/household/sessions");
  assert.equal(requests[1].headers["X-Profile-Id"], "prof-a");

  const forbiddenRes = await fetchSiloLiveSessions({
    baseUrl: BASE_URL,
    apiKey: "profile-key",
    profileId: "prof-secondary",
    accountId: "acct-1",
    fetchImpl,
  });
  assert.equal(forbiddenRes.ok, true);
  assert.equal(forbiddenRes.forbidden, true);
  assert.deepEqual(forbiddenRes.items, []);
});

test("fetchLiveSessions normalizes playing and paused Silo sessions, resolves series IDs, and enforces monitored libraries", async (t) => {
  resetLiveSessionBackoff();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetLiveSessionBackoff();
  });

  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/api/v2/admin/sessions") {
      return Response.json({
        items: [
          {
            session_id: "ep-sess",
            user_id: "acct-1",
            profile_id: "prof-a",
            profile_name: "Alice",
            media_item_id: "ep-1",
            media_type: "episode",
            media_title: "Pilot",
            series_title: "Harbor Nine",
            season_number: 1,
            episode_number: 2,
            file_duration: 2400,
            position_seconds: 600,
            is_paused: true,
            client_label: "Silo Web",
          },
          {
            session_id: "unselected-sess",
            user_id: "acct-1",
            profile_id: "prof-a",
            media_item_id: "mov-hidden",
            media_type: "movie",
            media_title: "Hidden 4K",
            file_duration: 6000,
            position_seconds: 1200,
            is_paused: false,
          },
        ],
      });
    }
    if (path === "/api/v2/catalog/items/ep-1") {
      return Response.json({ content_id: "ep-1", library_id: "tv-selected", series_id: "show-1", tmdb_id: "9999" });
    }
    if (path === "/api/v2/catalog/items/show-1") {
      return Response.json({ content_id: "show-1", library_id: "tv-selected", tmdb_id: "4455", tvdb_id: "8899", imdb_id: "tt1234567" });
    }
    if (path === "/api/v2/catalog/items/mov-hidden") {
      return Response.json({ content_id: "mov-hidden", library_id: "movies-unselected", tmdb_id: "7777" });
    }
    return new Response("Not found", { status: 404 });
  };

  const config = {
    plex: {},
    emby: {},
    jellyfin: {},
    libraryMonitoring: true,
    connections: {
      "silo-main": {
        connectionId: "silo-main",
        provider: "silo",
        baseUrl: BASE_URL,
        serverId: "srv-1",
        serverName: "My Silo",
        accountId: "acct-1",
        profileId: "prof-a",
        profileName: "Alice",
        apiKey: "prof-key",
        monitoringApiKey: "mon-key",
        hasMonitoringKey: true,
        libraryMonitoring: { serverId: "srv-1", selectedIds: ["tv-selected"], updatedAt: 1 },
      },
    },
  };

  const result = await fetchLiveSessions(config);
  assert.equal(result.failedConnections.size, 0);
  assert.equal(result.sessions.length, 1);
  const [session] = result.sessions;
  assert.equal(session.source, "silo");
  assert.equal(session.sessionId, "ep-sess");
  assert.equal(session.title, "Harbor Nine - S01E02");
  assert.equal(session.showTitle, "Harbor Nine");
  assert.equal(session.episodeTitle, "Pilot");
  assert.equal(session.paused, true);
  assert.equal(session.playbackState, "paused");
  assert.equal(session.progress, 25);
  assert.equal(session.libraryId, "tv-selected");
  assert.deepEqual(session.ids, { imdb: "tt1234567", tmdb: "4455", tvdb: "8899" });
  assert.deepEqual(session.client, { deviceName: "Silo Web", deviceId: "", userName: "Alice" });
});

test("refreshLiveSessions removes ended monitoring-backed Silo cache rows without duplicating watches, while household-only completes", async (t) => {
  resetLiveSessionBackoff();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetLiveSessionBackoff();
  });

  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/api/v2/admin/sessions") return Response.json({ items: [] });
    if (path === "/api/v2/profiles/household/sessions") return Response.json({ items: [] });
    return new Response("Not found", { status: 404 });
  };

  const baseMovie = {
    source: "silo",
    mediaType: "movie",
    offsetMs: 5700_000,
    durationMs: 6000_000,
    progress: 95,
    playbackState: "playing",
    paused: false,
  };
  await repo.upsertLiveTrackingCache([
    {
      session_id: "silo:silo-mon:mon-s1:mov-mon:none:none",
      title: "Monitoring Film",
      source_platform: "silo",
      connectionId: "silo-mon",
      last_progress: 95,
      updated_at: Date.now() - 5_000,
      completed_at: null,
      payload_json: JSON.stringify({ ...baseMovie, title: "Monitoring Film", mediaId: "mov-mon", connectionId: "silo-mon", sourceConnectionId: "silo-mon", ids: { tmdb: "61001" } }),
    },
    {
      session_id: "silo:silo-house:house-s1:mov-house:none:none",
      title: "Household Film",
      source_platform: "silo",
      connectionId: "silo-house",
      last_progress: 95,
      updated_at: Date.now() - 5_000,
      completed_at: null,
      payload_json: JSON.stringify({ ...baseMovie, title: "Household Film", mediaId: "mov-house", connectionId: "silo-house", sourceConnectionId: "silo-house", ids: { tmdb: "61002" } }),
    },
  ]);

  const config = {
    plex: {},
    emby: {},
    jellyfin: {},
    connections: {
      "silo-mon": { provider: "silo", connectionId: "silo-mon", baseUrl: BASE_URL, profileId: "prof-a", apiKey: "k1", monitoringApiKey: "mon-key" },
      "silo-house": { provider: "silo", connectionId: "silo-house", baseUrl: BASE_URL, profileId: "prof-primary", apiKey: "k2" },
    },
  };

  const loopStore = createLoopStore();
  await refreshLiveSessions(config, loopStore);
  const second = await refreshLiveSessions(config, loopStore);
  assert.equal(second.completions.length, 1);
  assert.equal(second.completions[0].record.title, "Household Film");

  const viewerIds = await viewerPollConnectionIds(config, { readEvents: async () => ({}), feedConnected: () => false });
  assert.equal(viewerIds.has("silo-mon"), false);
  assert.equal(viewerIds.has("silo-house"), true);
});

test("fetchLiveSessions resolves Silo library membership via admin/catalog/items media_file_id and catalog query fallback", async (t) => {
  resetLiveSessionBackoff();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetLiveSessionBackoff();
  });

  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/v2/admin/sessions") {
      return Response.json({
        items: [
          {
            session_id: "mv-sess",
            user_id: "acct-1",
            profile_id: "prof-a",
            media_item_id: "movie-tmdb-969681",
            media_file_id: "281",
            media_type: "movie",
            media_title: "Spider-Man: Brand New Day",
            file_duration: 8701,
            position_seconds: 120,
            is_paused: false,
          },
          {
            session_id: "mv-4k-sess",
            user_id: "acct-1",
            profile_id: "prof-a",
            media_item_id: "movie-tmdb-969681",
            media_file_id: "999",
            media_type: "movie",
            media_title: "Spider-Man: Brand New Day",
            file_duration: 8701,
            position_seconds: 60,
            is_paused: false,
          },
        ],
      });
    }
    if (parsed.pathname === "/api/v2/admin/catalog/items") {
      return Response.json({
        items: [
          {
            content_id: "movie-tmdb-969681",
            type: "movie",
            title: "Spider-Man: Brand New Day",
            imdb_id: "tt22084616",
            tmdb_id: "969681",
            library_ids: ["3", "4"],
            versions: [
              { file_id: "281", library_id: "3" },
              { file_id: "999", library_id: "4" },
            ],
          },
        ],
      });
    }
    if (parsed.pathname === "/api/v2/profiles/household/sessions") {
      return Response.json({
        items: [
          {
            id: "hh-sess",
            user_id: "acct-2",
            profile_id: "prof-primary",
            media_item_id: "movie-hh",
            media_file_id: "501",
            media_type: "movie",
            media_title: "Household Search Film",
            file_duration: 5000,
            position_seconds: 500,
            is_paused: false,
          },
        ],
      });
    }
    if (parsed.pathname === "/api/v2/catalog/items/movie-hh") {
      return Response.json({ content_id: "movie-hh", type: "movie", title: "Household Search Film", tmdb_id: "8888" });
    }
    if (parsed.pathname === "/api/v2/catalog") {
      return Response.json({
        items: parsed.searchParams.get("library_id") === "hh-lib"
          ? [{ content_id: "movie-hh", title: "Household Search Film" }]
          : [],
      });
    }
    return new Response("Not found", { status: 404 });
  };

  // Multi-version movie picks only the selected library version (file_id 281 -> lib "3"), drops unselected lib "4".
  const adminRes = await fetchLiveSessions({
    plex: {},
    emby: {},
    jellyfin: {},
    libraryMonitoring: true,
    connections: {
      "silo-multi": {
        connectionId: "silo-multi",
        provider: "silo",
        baseUrl: BASE_URL,
        serverId: "srv-1",
        accountId: "acct-1",
        profileId: "prof-a",
        apiKey: "prof-key",
        monitoringApiKey: "mon-key",
        libraryMonitoring: { serverId: "srv-1", selectedIds: ["3"], updatedAt: 1 },
      },
    },
  });
  assert.deepEqual(adminRes.sessions.map((s) => [s.sessionId, s.libraryId]), [["mv-sess", "3"]]);

  // Household fallback resolves library via /api/v2/catalog?library_id=...&q=... when /admin/catalog/items lacks the item.
  const hhRes = await fetchLiveSessions({
    plex: {},
    emby: {},
    jellyfin: {},
    libraryMonitoring: true,
    connections: {
      "silo-hh": {
        connectionId: "silo-hh",
        provider: "silo",
        baseUrl: BASE_URL,
        serverId: "srv-1",
        accountId: "acct-2",
        profileId: "prof-primary",
        apiKey: "hh-key",
        libraryMonitoring: { serverId: "srv-1", selectedIds: ["hh-lib"], updatedAt: 1 },
      },
    },
  });
  assert.deepEqual(hhRes.sessions.map((s) => [s.sessionId, s.libraryId, s.ids?.tmdb]), [["hh-sess", "hh-lib", "8888"]]);
});
