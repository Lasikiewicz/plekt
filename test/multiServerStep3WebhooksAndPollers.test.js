import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "44".repeat(32);
const dataDir = makeTempDataDir("plekt-step3-webhooks-pollers-");
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const { db } = await import("../server/src/db.js");
const { resolveWebhookConnection } = await import("../server/src/utils/webhookConnectionScope.js");
const {
  ROUTED_WEBHOOK,
  routeLinkedWebhook,
  webhookUserMismatch,
} = await import("../server/src/utils/webhookUserRouting.js");
const { addUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { addLink } = await import("../server/src/utils/userLinks.js");
const { getUserContext, runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const {
  extractPlexPlayingNotifications,
  getPlexWsSessionsForConnection,
  recordPlexWsPlayingFrame,
  resetPlexWsSessionsState,
} = await import("../server/src/utils/plexWsSessions.js");
const {
  fetchLiveSessions,
  clearLiveSessionBackoff,
  getLiveSessionBackoffState,
  resetLiveSessionBackoff,
  sessionIdentity,
} = await import("../server/src/utils/liveSessions.js");
const { createLiveSessionPoller } = await import("../server/src/utils/liveSessionPoller.js");
const {
  isJellyfinConnectionUnwatchedPollEnabled,
  resetUnwatchedPollState,
  wasConfirmedWatchedOnConnection,
} = await import("../server/src/utils/unwatchedStatusPoll.js");
const { serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { notePluginWebhook, resetPluginReleaseCache } = await import("../server/src/utils/pluginUpdates.js");
const { createPlexNotificationListenerPool } = await import("../server/src/utils/plexNotificationListener.js");
const { createPlexAdaptivePollerPool } = await import("../server/src/utils/plexAdaptivePoller.js");
const { configureOutboundGovernor, resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

test.after(() => {
  db.close();
});

function buildTwoOfEachConfig() {
  return {
    plex: {
      connectionId: "conn-plex-a",
      serverId: "srv-plex-a",
      serverName: "Primary Plex",
      baseUrl: "http://192.168.100.10:32400",
      token: "tok-plex-a",
      username: "admin-a",
      remoteUsername: "admin-a",
      remoteUserId: "1001",
      serverOwned: true,
    },
    emby: {
      connectionId: "conn-emby-a",
      serverId: "srv-emby-a",
      serverName: "Primary Emby",
      baseUrl: "http://192.168.100.30:8096",
      apiKey: "key-emby-a",
      userId: "aaaa1111bbbb2222cccc3333dddd4444",
      remoteUserId: "aaaa1111bbbb2222cccc3333dddd4444",
    },
    connections: {
      "conn-plex-a": {
        connectionId: "conn-plex-a",
        provider: "plex",
        serverId: "srv-plex-a",
        serverName: "Primary Plex",
        baseUrl: "http://192.168.100.10:32400",
        token: "tok-plex-a",
        username: "admin-a",
        remoteUsername: "admin-a",
        remoteUserId: "1001",
        serverOwned: true,
        isPrimary: true,
      },
      "conn-plex-b": {
        connectionId: "conn-plex-b",
        provider: "plex",
        serverId: "srv-plex-b",
        serverName: "Secondary Plex",
        baseUrl: "http://192.168.100.20:32400",
        token: "tok-plex-b",
        username: "admin-b",
        remoteUsername: "admin-b",
        remoteUserId: "1002",
        serverOwned: false,
        isPrimary: false,
      },
      "conn-emby-a": {
        connectionId: "conn-emby-a",
        provider: "emby",
        serverId: "srv-emby-a",
        serverName: "Primary Emby",
        baseUrl: "http://192.168.100.30:8096",
        apiKey: "key-emby-a",
        userId: "aaaa1111bbbb2222cccc3333dddd4444",
        remoteUserId: "aaaa1111bbbb2222cccc3333dddd4444",
        isPrimary: true,
      },
      "conn-emby-b": {
        connectionId: "conn-emby-b",
        provider: "emby",
        serverId: "srv-emby-b",
        serverName: "Secondary Emby",
        baseUrl: "http://192.168.100.40:8096",
        apiKey: "key-emby-b",
        userId: "bbbb1111cccc2222dddd3333eeee4444",
        remoteUserId: "bbbb1111cccc2222dddd3333eeee4444",
        isPrimary: false,
      },
    },
  };
}

test("resolveWebhookConnection routes by (provider, serverId), falls back to ?server=<connectionId>, and blocks spoofing/unknown servers", () => {
  const config = buildTwoOfEachConfig();

  // Exact (provider, serverId) matching across two Plex and two Emby servers
  const plexB = resolveWebhookConnection({ source: "plex", serverId: "srv-plex-b" }, config);
  assert.equal(plexB.mismatch, false);
  assert.equal(plexB.connectionId, "conn-plex-b");
  assert.equal(plexB.serverId, "srv-plex-b");

  const embyB = resolveWebhookConnection({ source: "emby", serverId: "srv-emby-b" }, config);
  assert.equal(embyB.mismatch, false);
  assert.equal(embyB.connectionId, "conn-emby-b");
  assert.equal(embyB.serverId, "srv-emby-b");

  // Fallback to ?server=<connectionId> when serverId is omitted (via req.query or req.url)
  const viaQuery = resolveWebhookConnection({ source: "plex" }, config, { query: { server: "conn-plex-b" } });
  assert.equal(viaQuery.mismatch, false);
  assert.equal(viaQuery.connectionId, "conn-plex-b");

  const viaUrl = resolveWebhookConnection({ source: "emby" }, config, { url: "/api/webhook?server=conn-emby-b" });
  assert.equal(viaUrl.mismatch, false);
  assert.equal(viaUrl.connectionId, "conn-emby-b");

  // Spoofing resistance: conflicting media.serverId vs ?server=<connectionId>
  // Case 1: unknown media.serverId with a valid ?server=<connectionId> pointing to a server with a different serverId -> mismatch
  const spoofUnknown = resolveWebhookConnection(
    { source: "plex", serverId: "srv-spoofed-evil" },
    config,
    { query: { server: "conn-plex-b" } },
  );
  assert.equal(spoofUnknown.mismatch, true);
  assert.equal(spoofUnknown.connection, null);

  // Case 2: known media.serverId (srv-plex-a) cannot be redirected to conn-plex-b via ?server=conn-plex-b
  const spoofSibling = resolveWebhookConnection(
    { source: "plex", serverId: "srv-plex-a" },
    config,
    { query: { server: "conn-plex-b" } },
  );
  assert.equal(spoofSibling.mismatch, false);
  assert.equal(spoofSibling.connectionId, "conn-plex-a", "authoritative serverId wins over conflicting ?server query param");

  // Unknown serverId without ?server -> mismatch: true
  const unknownServer = resolveWebhookConnection({ source: "emby", serverId: "srv-unknown-999" }, config);
  assert.equal(unknownServer.mismatch, true);
  assert.equal(unknownServer.connection, null);

  // Unknown ?server=<connectionId> when serverId is omitted -> mismatch: true
  const unknownQuery = resolveWebhookConnection({ source: "plex" }, config, { query: { server: "conn-does-not-exist" } });
  assert.equal(unknownQuery.mismatch, true);
  assert.equal(unknownQuery.connection, null);
});

test("webhookUserMismatch and routeLinkedWebhook match users against secondary/non-primary server connections by serverId", async () => {
  const config = buildTwoOfEachConfig();

  // Secondary Emby server expects user bbbb..., NOT primary Emby server's aaaa...
  assert.equal(
    webhookUserMismatch({ source: "emby", serverId: "srv-emby-b", user: "bbbb1111cccc2222dddd3333eeee4444" }, config),
    "",
  );
  assert.equal(
    webhookUserMismatch({ source: "emby", serverId: "srv-emby-b", user: "aaaa1111bbbb2222cccc3333dddd4444" }, config),
    "Emby",
  );
  // Secondary Plex server expects username admin-b, NOT primary's admin-a
  assert.equal(
    webhookUserMismatch({ source: "plex", serverId: "srv-plex-b", user: "admin-b" }, config),
    "",
  );
  assert.equal(
    webhookUserMismatch({ source: "plex", serverId: "srv-plex-b", user: "admin-a" }, config),
    "Plex",
  );

  // Linked tenant user on secondary Emby server AND secondary Plex server
  addUserAccount({ dataDir, name: "alice", password: "alicePassword123!" });
  const aliceCtx = { name: "alice", role: "user", dataDir: tenantDataDir("alice", dataDir) };
  const ALICE_EMBY_ID = "cccc1111dddd2222eeee3333ffff4444";
  const ALICE_PLEX_ID = "9009";

  addLink("alice", {
    provider: "emby",
    serverId: "srv-emby-b",
    remoteUserId: ALICE_EMBY_ID,
    remoteUsername: "Alice",
  });
  addLink("alice", {
    provider: "plex",
    serverId: "srv-plex-b",
    remoteUserId: ALICE_PLEX_ID,
    remoteUsername: "alice-plex",
  });

  await runWithUserContext(aliceCtx, async () => {
    const device = getOrCreatePlexAuthDevice({ deviceName: "Alice Plex Test" });
    saveMediaConnection({
      provider: "plex",
      baseUrl: "http://192.168.100.20:32400",
      serverId: "srv-plex-b",
      serverName: "Secondary Plex",
      authDeviceId: device.id,
      remoteUserId: ALICE_PLEX_ID,
      remoteUsername: "alice-plex",
      authKind: "plex_legacy",
      credential: "alice-plex-token",
      serverOwned: false,
    });
  });

  // Route Emby event from secondary server srv-emby-b to Alice
  let handledEmby = null;
  const embyReq = { query: {}, headers: {} };
  const embyMedia = {
    isValid: true,
    source: "emby",
    serverId: "srv-emby-b",
    user: ALICE_EMBY_ID,
    title: "Secondary Emby Movie",
    phase: "completed",
  };
  const routedEmby = await runAsAdmin(() => routeLinkedWebhook(
    embyReq,
    {},
    embyMedia,
    config,
    async (req) => {
      handledEmby = { user: getUserContext()?.name, routed: req[ROUTED_WEBHOOK] };
    },
    async () => ({
      emby: { linkedViaAdmin: true, serverId: "srv-emby-b", userId: ALICE_EMBY_ID },
    }),
  ));
  assert.equal(routedEmby, true);
  assert.equal(handledEmby?.user, "alice");
  assert.equal(handledEmby?.routed?.serverId, "srv-emby-b");
  assert.equal(handledEmby?.routed?.provider, "emby");

  // Route Plex event from secondary server srv-plex-b to Alice
  let handledPlex = null;
  const plexReq = { query: {}, headers: {} };
  const plexMedia = {
    isValid: true,
    source: "plex",
    serverId: "srv-plex-b",
    accountId: ALICE_PLEX_ID,
    user: "alice-plex",
    title: "Secondary Plex Movie",
    phase: "completed",
  };
  const routedPlex = await runAsAdmin(() => routeLinkedWebhook(
    plexReq,
    {},
    plexMedia,
    config,
    async (req) => {
      handledPlex = { user: getUserContext()?.name, routed: req[ROUTED_WEBHOOK] };
    },
    async () => ({}),
  ));
  assert.equal(routedPlex, true);
  assert.equal(handledPlex?.user, "alice");
  assert.equal(handledPlex?.routed?.serverId, "srv-plex-b");
  assert.equal(handledPlex?.routed?.provider, "plex");
});

test("plexWsSessions parses PlaySessionStateNotification, caches metadata per (connectionId, ratingKey), and clears on stopped", async () => {
  resetPlexWsSessionsState();

  const rawFrame = JSON.stringify({
    NotificationContainer: {
      type: "playing",
      PlaySessionStateNotification: [
        {
          sessionKey: "14",
          clientIdentifier: "client-appletv",
          ratingKey: "/library/metadata/5512",
          viewOffset: 120000,
          state: "playing",
        },
      ],
    },
  });

  const parsed = extractPlexPlayingNotifications(rawFrame);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].ratingKey, "5512");
  assert.equal(parsed[0].state, "playing");
  assert.equal(parsed[0].viewOffset, 120000);
  assert.equal(parsed[0].clientIdentifier, "client-appletv");

  // Non-playing frames are ignored
  assert.deepEqual(
    extractPlexPlayingNotifications(JSON.stringify({ NotificationContainer: { type: "timeline", TimelineEntry: [] } })),
    [],
  );

  const sharedConn = {
    connectionId: "conn-plex-shared",
    serverId: "srv-plex-shared",
    serverName: "Friend Plex",
    serverOwned: false,
    baseUrl: "http://192.168.110.20:32400",
    token: "shared-tok",
    remoteUserId: "7001",
    remoteUsername: "frienduser",
  };

  let metadataFetches = 0;
  const fetchMetadata = async (_cfg, key) => {
    metadataFetches += 1;
    return {
      ratingKey: key,
      type: "movie",
      title: "Ex Machina",
      duration: 6480000,
      Guid: [{ id: "tmdb://264660" }, { id: "imdb://tt0470752" }],
    };
  };

  const now = 1_700_000_000_000;
  const playingRes = await recordPlexWsPlayingFrame(sharedConn, parsed[0], { fetchMetadata, now });
  assert.equal(playingRes.stopped, false);
  assert.equal(metadataFetches, 1);

  // Subsequent paused frame for same (connectionId, ratingKey) hits metadata cache
  const pausedRes = await recordPlexWsPlayingFrame(
    sharedConn,
    { ...parsed[0], state: "paused", viewOffset: 240000 },
    { fetchMetadata, now: now + 5000 },
  );
  assert.equal(pausedRes.stopped, false);
  assert.equal(metadataFetches, 1, "metadata should be cached per (connectionId, ratingKey)");

  const active = getPlexWsSessionsForConnection("conn-plex-shared", { now: now + 6000 });
  assert.equal(active.length, 1);
  assert.equal(active[0].connectionId, "conn-plex-shared");
  assert.equal(active[0].mediaId, "5512");
  assert.equal(active[0].playbackState, "paused");
  assert.equal(active[0].paused, true);
  assert.equal(active[0].offsetMs, 240000);
  assert.equal(active[0].wsBacked, true);

  // Stopped frame removes the session cleanly
  const stoppedRes = await recordPlexWsPlayingFrame(
    sharedConn,
    { ...parsed[0], state: "stopped", viewOffset: 240000 },
    { fetchMetadata, now: now + 10000 },
  );
  assert.equal(stoppedRes.stopped, true);
  assert.equal(stoppedRes.removed, true);
  assert.deepEqual(getPlexWsSessionsForConnection("conn-plex-shared", { now: now + 11000 }), []);
});

test("fetchLiveSessions skips /status/sessions for shared or 403 Plex connections and includes connectionId in sessionIdentity", async (t) => {
  resetPlexWsSessionsState();
  resetLiveSessionBackoff();

  const now = 1_700_010_000_000;
  const sharedConn = {
    connectionId: "conn-plex-shared",
    provider: "plex",
    serverId: "srv-plex-shared",
    serverName: "Shared Plex",
    serverOwned: false,
    baseUrl: "http://192.168.120.20:32400",
    token: "tok-shared",
    isPrimary: false,
  };
  const forbiddenConn = {
    connectionId: "conn-plex-403",
    provider: "plex",
    serverId: "srv-plex-403",
    serverName: "Unknown-Owned 403 Plex",
    serverOwned: null,
    baseUrl: "http://192.168.120.30:32400",
    token: "tok-403",
    isPrimary: true,
  };

  await recordPlexWsPlayingFrame(
    sharedConn,
    { sessionKey: "1", clientIdentifier: "client-1", ratingKey: "801", viewOffset: 60000, state: "playing" },
    {
      now,
      fetchMetadata: async () => ({ ratingKey: "801", type: "movie", title: "Shared Film", duration: 6000000 }),
    },
  );
  await recordPlexWsPlayingFrame(
    forbiddenConn,
    { sessionKey: "2", clientIdentifier: "client-2", ratingKey: "802", viewOffset: 90000, state: "playing" },
    {
      now,
      fetchMetadata: async () => ({ ratingKey: "802", type: "movie", title: "403 Fallback Film", duration: 6000000 }),
    },
  );

  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  globalThis.fetch = async (input) => {
    const urlStr = String(input);
    fetchedUrls.push(urlStr);
    if (urlStr.startsWith("http://192.168.120.30:32400/status/sessions")) {
      return new Response("Forbidden", { status: 403 });
    }
    throw new Error(`Unexpected HTTP call: ${urlStr}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetPlexWsSessionsState();
    resetLiveSessionBackoff();
  });

  const config = {
    connections: {
      "conn-plex-shared": sharedConn,
      "conn-plex-403": forbiddenConn,
    },
  };

  const first = await fetchLiveSessions(config, { now: now + 1000 });
  assert.equal(first.allConfiguredFailed, false);
  assert.equal(first.failedConnections.size, 0);
  assert.equal(first.sessions.length, 2);
  assert.equal(
    fetchedUrls.some((u) => u.includes("192.168.120.20:32400")),
    false,
    "non-owned Plex connection must skip /status/sessions immediately",
  );
  assert.equal(
    fetchedUrls.filter((u) => u.includes("192.168.120.30:32400/status/sessions")).length,
    1,
    "403 connection probes /status/sessions once then switches to WS-backed",
  );

  const sharedSession = first.sessions.find((s) => s.connectionId === "conn-plex-shared");
  assert.ok(sharedSession);
  assert.ok(
    sessionIdentity(sharedSession).startsWith("plex:conn-plex-shared:"),
    "sessionKey/sessionIdentity must include connectionId for real connections",
  );

  // Second poll: both connections now skip /status/sessions completely
  fetchedUrls.length = 0;
  const second = await fetchLiveSessions(config, { now: now + 2000 });
  assert.equal(second.sessions.length, 2);
  assert.equal(fetchedUrls.length, 0, "after 403, /status/sessions must not be called again");
});

test("isolated poller error backoff keeps healthy servers polling, handles Emby/Jellyfin 403 gracefully, and avoids global 30s error backoff", async (t) => {
  resetLiveSessionBackoff();
  const originalFetch = globalThis.fetch;
  const hitCounts = { embyA: 0, embyB: 0, jfForbidden: 0 };

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === "192.168.130.10:8096") {
      hitCounts.embyA += 1;
      return new Response(JSON.stringify([{
        Id: "sess-a",
        UserId: "user-a",
        NowPlayingItem: { Id: "item-a", Name: "Healthy Movie", Type: "Movie", RunTimeTicks: 60_000_000_000 },
        PlayState: { PositionTicks: 10_000_000_000, IsPaused: false },
      }]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.host === "192.168.130.20:8096") {
      hitCounts.embyB += 1;
      throw new Error("ECONNREFUSED offline server B");
    }
    if (url.host === "192.168.130.30:8096") {
      hitCounts.jfForbidden += 1;
      return new Response("Forbidden", { status: 403 });
    }
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetLiveSessionBackoff();
  });

  const config = {
    connections: {
      "conn-emby-a": {
        connectionId: "conn-emby-a",
        provider: "emby",
        serverId: "srv-emby-a",
        baseUrl: "http://192.168.130.10:8096",
        apiKey: "key-a",
        userId: "user-a",
        isPrimary: true,
      },
      "conn-emby-b": {
        connectionId: "conn-emby-b",
        provider: "emby",
        serverId: "srv-emby-b",
        baseUrl: "http://192.168.130.20:8096",
        apiKey: "key-b",
        userId: "user-b",
        isPrimary: false,
      },
      "conn-jf-403": {
        connectionId: "conn-jf-403",
        provider: "jellyfin",
        serverId: "srv-jf-403",
        baseUrl: "http://192.168.130.30:8096",
        apiKey: "key-jf",
        userId: "user-jf",
        isPrimary: true,
      },
    },
  };

  const t0 = 1_700_020_000_000;
  const poll1 = await fetchLiveSessions(config, { now: t0 });
  assert.equal(poll1.sessions.length, 1);
  assert.equal(poll1.sessions[0].connectionId, "conn-emby-a");
  assert.equal(poll1.allConfiguredFailed, false);
  assert.equal(poll1.failedConnections.has("conn-emby-b"), true);
  assert.equal(poll1.failedConnections.has("conn-emby-a"), false);
  assert.equal(poll1.failedConnections.has("conn-jf-403"), false, "non-admin 403 on Jellyfin /Sessions must not mark connection failed");
  assert.equal(poll1.failedSources.has("emby"), false, "emby provider should not be marked fully failed while sibling Emby A succeeded");

  const backoffState = getLiveSessionBackoffState();
  assert.ok(backoffState["emby:conn-emby-b"]?.nextEligibleAt > t0);
  assert.equal(backoffState["jellyfin:conn-jf-403"]?.forbidden403, true);

  // Poll 5s later: Server B and 403 Jellyfin are skipped via per-connection backoff, while Emby A polls normally
  const poll2 = await fetchLiveSessions(config, { now: t0 + 5_000 });
  assert.equal(hitCounts.embyA, 2, "healthy Server A continues polling");
  assert.equal(hitCounts.embyB, 1, "failing Server B is skipped during backoff");
  assert.equal(hitCounts.jfForbidden, 1, "403 Jellyfin server is cooled down");
  assert.equal(poll2.skippedBackoffConnections.has("conn-emby-b"), true);
  assert.equal(poll2.sessions.length, 1);
  assert.equal(poll2.allConfiguredFailed, false);

  // The plugin event feed reaching Server B again ends only B's backoff, so the next poll asks it at once.
  clearLiveSessionBackoff("emby", "conn-emby-b");
  assert.equal(getLiveSessionBackoffState()["emby:conn-emby-b"], undefined);
  assert.equal(getLiveSessionBackoffState()["jellyfin:conn-jf-403"]?.forbidden403, true, "other connections keep theirs");

  // Verify liveSessionPoller stays on 5-minute idle cadence when partial server failure yields failed: false
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let pollerCalls = 0;
  const poller = createLiveSessionPoller({
    refresh: async () => {
      pollerCalls += 1;
      return { hasActiveSession: false, failed: false };
    },
  });
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  try {
    poller.start();
    await advance(1_000);
    assert.equal(pollerCalls, 1);
    await advance(30_000);
    assert.equal(pollerCalls, 1, "partial failure (allConfiguredFailed=false) must NOT drop to 30s global error backoff");
    await advance(269_999);
    assert.equal(pollerCalls, 1);
    await advance(1);
    assert.equal(pollerCalls, 2, "stays on normal 5-minute idle interval");
  } finally {
    poller.stop();
  }
});

test("wasConfirmedWatchedOnConnection prevents partial-library unwatch leaks across sibling Plex servers", () => {
  // Watched on Plex A, fulfilled only to Emby (NOT to Plex B)
  const plexAOnlyDispatch = serializeDispatchTelemetry({
    origin: "plex",
    originConnectionId: "conn-plex-a",
    originServerId: "srv-plex-a",
    action: "watched",
    status: "partial",
    targetStates: [
      { target: "emby", connectionId: "conn-emby-a", status: "success" },
      { target: "plex", connectionId: "conn-plex-b", status: "skipped", detail: "No matching item found" },
    ],
  });
  const recordOnlyPlexA = {
    source: "plex",
    source_connection_id: "conn-plex-a",
    sync_dispatch_json: plexAOnlyDispatch.json,
  };

  assert.equal(
    wasConfirmedWatchedOnConnection(recordOnlyPlexA, "plex", { connectionId: "conn-plex-a", isPrimary: true }, 2),
    true,
  );
  assert.equal(
    wasConfirmedWatchedOnConnection(recordOnlyPlexA, "plex", { connectionId: "conn-plex-b", isPrimary: false }, 2),
    false,
    "unfulfilled item on Plex B must NOT be treated as confirmed watched on Plex B",
  );

  // Watched on Plex A AND fulfilled to Plex B in sync_dispatch_json
  const fulfilledToPlexBDispatch = serializeDispatchTelemetry({
    origin: "plex",
    originConnectionId: "conn-plex-a",
    originServerId: "srv-plex-a",
    action: "watched",
    status: "success",
    targetStates: [
      { target: "plex", connectionId: "conn-plex-b", status: "success" },
      { target: "emby", connectionId: "conn-emby-a", status: "success" },
    ],
  });
  const recordFulfilledPlexB = {
    source: "plex",
    source_connection_id: "conn-plex-a",
    sync_dispatch_json: fulfilledToPlexBDispatch.json,
  };
  assert.equal(
    wasConfirmedWatchedOnConnection(recordFulfilledPlexB, "plex", { connectionId: "conn-plex-b", isPrimary: false }, 2),
    true,
  );
});

test("isJellyfinConnectionUnwatchedPollEnabled gates per Jellyfin connection by recent plugin webhook and respects env overrides", async () => {
  resetPluginReleaseCache();
  resetUnwatchedPollState();
  const now = Date.now();

  const connA = { connectionId: "conn-jf-a", serverId: "srv-jf-a" };
  const connB = { connectionId: "conn-jf-b", serverId: "srv-jf-b" };

  // Record a recent Jellyfin plugin webhook ONLY on connB / srv-jf-b
  await notePluginWebhook(
    { NotificationType: "PlaybackStop", ServerId: "srv-jf-b", PluginVersion: "0.2.1" },
    { now, serverId: "srv-jf-b", connectionId: "conn-jf-b" },
  );

  assert.equal(
    await isJellyfinConnectionUnwatchedPollEnabled(connA, { now: now + 1000 }),
    true,
    "Jellyfin server without recent plugin webhook should enable unwatched fallback poll",
  );
  assert.equal(
    await isJellyfinConnectionUnwatchedPollEnabled(connB, { now: now + 1000 }),
    false,
    "sibling Jellyfin server WITH recent plugin webhook should disable unwatched fallback poll",
  );

  // Verify explicit env overrides in isolated child processes (env is read at module load)
  const runEnvCheck = (envValue, script) => new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-jf-env-"));
    const child = spawn(process.execPath, ["--input-type=module", "-"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATA_DIR: tmpDir, JELLYFIN_UNWATCHED_POLL_ENABLED: envValue },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    child.on("exit", (code) => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (code === 0) resolve(output);
      else reject(new Error(output || `exit ${code}`));
    });
    child.stdin.end(script);
  });

  await runEnvCheck("false", `
    import assert from "node:assert/strict";
    const { db } = await import("./server/src/db.js");
    const { isJellyfinConnectionUnwatchedPollEnabled } = await import("./server/src/utils/unwatchedStatusPoll.js");
    assert.equal(await isJellyfinConnectionUnwatchedPollEnabled({ connectionId: "conn-jf-a", serverId: "srv-jf-a" }), false);
    db.close();
  `);

  await runEnvCheck("true", `
    import assert from "node:assert/strict";
    const { db } = await import("./server/src/db.js");
    const { notePluginWebhook } = await import("./server/src/utils/pluginUpdates.js");
    const { isJellyfinConnectionUnwatchedPollEnabled } = await import("./server/src/utils/unwatchedStatusPoll.js");
    const now = Date.now();
    await notePluginWebhook({ NotificationType: "PlaybackStop", ServerId: "srv-jf-b", PluginVersion: "0.2.1" }, { now, serverId: "srv-jf-b", connectionId: "conn-jf-b" });
    assert.equal(await isJellyfinConnectionUnwatchedPollEnabled({ connectionId: "conn-jf-b", serverId: "srv-jf-b" }, { now: now + 1000 }), true);
    db.close();
  `);
});

test("plexNotificationListenerPool and plexAdaptivePollerPool manage multiple connections independently", async (t) => {
  // 1. Notification listener pool
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socketsByHost = new Map();
  const itemChanges = [];
  const playingFrames = [];
  let activeConfigs = [
    {
      key: "admin:conn-plex-a",
      connectionId: "conn-plex-a",
      serverId: "srv-plex-a",
      baseUrl: "http://127.0.0.1:32401",
      token: "tok-a",
    },
    {
      key: "admin:conn-plex-b",
      connectionId: "conn-plex-b",
      serverId: "srv-plex-b",
      baseUrl: "http://127.0.0.1:32402",
      token: "tok-b",
    },
  ];

  const listenerPool = createPlexNotificationListenerPool({
    getPlexConfigs: async () => activeConfigs,
    onLibraryItemChange: async (ratingKey, context) => {
      itemChanges.push({ ratingKey, connectionId: context.connectionId, serverId: context.serverId });
    },
    onPlayingFrame: (entries, cfg) => {
      playingFrames.push({ count: entries.length, connectionId: cfg?.connectionId, serverId: cfg?.serverId });
    },
    logger: () => {},
    socketFactory: (url) => {
      const parsed = new URL(String(url));
      const fakeSocket = {
        url: String(url),
        readyState: WebSocket.CONNECTING,
        closed: false,
        open() {
          this.readyState = WebSocket.OPEN;
          this.onopen?.();
        },
        close() {
          this.readyState = WebSocket.CLOSED;
          this.closed = true;
        },
      };
      socketsByHost.set(parsed.host, fakeSocket);
      return fakeSocket;
    },
  });
  t.after(() => listenerPool.stop());

  listenerPool.start();
  await listenerPool.syncConnections();
  await new Promise(setImmediate);

  const sockA = socketsByHost.get("127.0.0.1:32401");
  const sockB = socketsByHost.get("127.0.0.1:32402");
  assert.ok(sockA && sockB, "pool should open an independent socket for each Plex connection");
  assert.equal(listenerPool.getStatus().total, 2);

  // Open only socket A; B remains disconnected
  sockA.open();
  assert.equal(listenerPool.isConnected("conn-plex-a"), true);
  assert.equal(listenerPool.isConnected("conn-plex-b"), false);

  // Playing & timeline notifications on socket B carry conn-plex-b / srv-plex-b context
  sockB.open();
  assert.equal(listenerPool.isConnected("conn-plex-b"), true);
  sockB.onmessage?.({
    data: JSON.stringify({
      NotificationContainer: {
        type: "playing",
        PlaySessionStateNotification: [{ ratingKey: "4242", state: "playing", viewOffset: 10000 }],
      },
    }),
  });
  await new Promise(setImmediate);
  assert.deepEqual(playingFrames, [{ count: 1, connectionId: "conn-plex-b", serverId: "srv-plex-b" }]);

  sockB.onmessage?.({
    data: JSON.stringify({
      NotificationContainer: {
        type: "timeline",
        size: 1,
        TimelineEntry: [{ identifier: "com.plexapp.plugins.library", itemID: "4242", type: 1 }],
      },
    }),
  });
  t.mock.timers.tick(3_000);
  await new Promise(setImmediate);
  assert.deepEqual(itemChanges, [{ ratingKey: "4242", connectionId: "conn-plex-b", serverId: "srv-plex-b" }]);

  // Removing conn-plex-b stops only B and keeps A connected
  activeConfigs = [activeConfigs[0]];
  await listenerPool.syncConnections();
  assert.equal(sockB.closed, true);
  assert.equal(sockA.closed, false);
  assert.equal(listenerPool.getStatus().total, 1);
  assert.equal(listenerPool.isConnected("conn-plex-a"), true);
  assert.equal(listenerPool.isConnected("conn-plex-b"), false);
  listenerPool.stop();

  // 2. Adaptive poller pool
  configureOutboundGovernor("fast");
  t.after(resetOutboundGovernor);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    MediaContainer: { Metadata: [], Directory: [{ key: "1", type: "movie" }] },
  }), { status: 200, headers: { "content-type": "application/json" } });
  t.after(() => { globalThis.fetch = originalFetch; });

  let pollerConfigs = [
    {
      key: "admin:conn-plex-a",
      connectionId: "conn-plex-a",
      serverId: "srv-plex-a",
      baseUrl: "http://127.0.0.1:32401",
      token: "tok-a",
    },
    {
      key: "admin:conn-plex-b",
      connectionId: "conn-plex-b",
      serverId: "srv-plex-b",
      baseUrl: "http://127.0.0.1:32402",
      token: "tok-b",
    },
  ];
  const connectedChecks = new Set();
  const pollerPool = createPlexAdaptivePollerPool({
    getPlexConfigs: async () => pollerConfigs,
    isNotificationConnected: (poolKey) => {
      connectedChecks.add(poolKey);
      return poolKey === "admin:conn-plex-a";
    },
    onLibraryItemChange: async () => {},
    checkUnwatched: async () => {},
    logger: () => {},
    activeIntervalMs: 5000,
    idleIntervalMs: 60000,
  });
  t.after(() => pollerPool.stop());

  pollerPool.start();
  await pollerPool.syncConnections();
  const statusTwo = pollerPool.getStatus();
  assert.equal(statusTwo.running, true);
  assert.equal(statusTwo.total, 2);
  assert.deepEqual(
    statusTwo.connections.map((c) => c.key).sort(),
    ["admin:conn-plex-a", "admin:conn-plex-b"],
  );

  // Removing conn-plex-b leaves conn-plex-a running cleanly
  pollerConfigs = [pollerConfigs[0]];
  await pollerPool.syncConnections();
  const statusOne = pollerPool.getStatus();
  assert.equal(statusOne.total, 1);
  assert.equal(statusOne.connections[0].key, "admin:conn-plex-a");
  pollerPool.stop();
  assert.equal(pollerPool.getStatus().total, 0);
});
