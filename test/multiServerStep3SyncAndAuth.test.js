import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "33".repeat(32);
makeTempDataDir("plekt-step3-sync-auth-");

const { db } = await import("../server/src/db.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const {
  getTargetConnectionsForSource,
  isRecentOutboundPlayedEcho,
  isRecentOutboundRailRefresh,
  outboundStateLeaseKey,
  recordOutboundPlayedMarks,
  recordOutboundRailRefresh,
  syncMediaPlaystate,
} = await import("../server/src/utils/syncOrchestrator.js");
const {
  isTargetFulfilled,
  parseDispatchTelemetry,
  serializeDispatchTelemetry,
} = await import("../server/src/utils/syncHistoryTelemetry.js");
const { TARGET_DECISIONS, watchTargetPolicy } = await import("../server/src/utils/watchSyncPolicy.js");
const { attachNativeProviderItemId, nativeProviderItemIds } = await import("../server/src/utils/providerItemIds.js");
const { resetSeriesIdentityCache, resolveSeriesIds } = await import("../server/src/utils/seriesIdentity.js");
const { runWithOutboundStateLease } = await import("../server/src/utils/outboundStateLease.js");
const { clearPlexProgress, setPlexProgress, __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { fetchPlexWithRefresh } = await import("../server/src/utils/plexFetch.js");
const {
  rememberPlexResourceConnections,
  resetPlexConnectionFailoverState,
  sortPlexConnectionCandidates,
} = await import("../server/src/utils/plexConnectionFailover.js");
const {
  getOrCreatePlexAuthDevice,
  saveMediaConnection,
} = await import("../server/src/utils/mediaConnectionRepo.js");
const {
  getValidPlexServerToken,
  getValidPlexToken,
} = await import("../server/src/utils/plexTokenManager.js");
const {
  enabledWatchlistProviderScopes,
  watchlistProviderScopes,
} = await import("../server/src/utils/personalWatchlistRepository.js");
const { authenticateEmbyLike } = await import("../server/src/utils/embyLikeAuth.js");
const {
  hasRecentPluginWebhook,
  notePluginWebhook,
  readInstalledPluginVersion,
  recheckInstalledPlugin,
  resetPluginReleaseCache,
} = await import("../server/src/utils/pluginUpdates.js");

test.after(() => {
  db.close();
});

function buildMultiServerConfig({ plexAHistorical = true, plexBHistorical = true } = {}) {
  return {
    plex: {
      baseUrl: "http://192.168.50.10:32400",
      token: "token-plex-a",
      connectionId: "conn-plex-a",
      serverId: "srv-plex-a",
      serverName: "Owned Plex A",
      serverOwned: true,
    },
    emby: {
      baseUrl: "http://192.168.50.30:8096",
      apiKey: "key-emby-a",
      userId: "emby-user-1",
      connectionId: "conn-emby-a",
      serverId: "srv-emby-a",
      serverName: "Home Emby",
    },
    connections: {
      "conn-plex-a": {
        connectionId: "conn-plex-a",
        provider: "plex",
        baseUrl: "http://192.168.50.10:32400",
        token: "token-plex-a",
        serverId: "srv-plex-a",
        serverName: "Owned Plex A",
        serverOwned: true,
        isPrimary: true,
        historicalWatchedSync: plexAHistorical,
      },
      "conn-plex-b": {
        connectionId: "conn-plex-b",
        provider: "plex",
        baseUrl: "http://192.168.50.20:32400",
        token: "token-plex-b",
        serverId: "srv-plex-b",
        serverName: "Shared Plex B",
        serverOwned: false,
        isPrimary: false,
        historicalWatchedSync: plexBHistorical,
      },
      "conn-emby-a": {
        connectionId: "conn-emby-a",
        provider: "emby",
        baseUrl: "http://192.168.50.30:8096",
        apiKey: "key-emby-a",
        userId: "emby-user-1",
        serverId: "srv-emby-a",
        serverName: "Home Emby",
        isPrimary: true,
      },
    },
  };
}

function stubMultiServerWriteFetch(t) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = String(init?.method || "GET").toUpperCase();
    calls.push({ host: url.host, pathname: url.pathname, search: url.search, method });

    // Plex A & Plex B search / metadata / scrobble
    if (url.host === "192.168.50.10:32400" || url.host === "192.168.50.20:32400") {
      const ratingKey = url.host === "192.168.50.10:32400" ? "191" : "47132";
      if (url.pathname.endsWith("/:/scrobble")) {
        return new Response(null, { status: 200 });
      }
      if (url.pathname.startsWith("/library/metadata/")) {
        return new Response(JSON.stringify({
          MediaContainer: {
            Metadata: [{
              ratingKey,
              type: "movie",
              title: "Arrival",
              year: 2016,
              viewCount: 0,
              Guid: [{ id: "tmdb://329865" }, { id: "imdb://tt2543164" }],
            }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/library/sections") {
        return new Response(JSON.stringify({
          MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Movies" }] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{
            ratingKey,
            type: "movie",
            title: "Arrival",
            year: 2016,
            viewCount: 0,
            Guid: [{ id: "tmdb://329865" }, { id: "imdb://tt2543164" }],
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    // Emby search / mark played
    if (url.host === "192.168.50.30:8096") {
      if (url.pathname.includes("/PlayedItems/")) {
        return new Response(JSON.stringify({ Played: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname.includes("/Users/emby-user-1/Items")) {
        return new Response(JSON.stringify({
          Items: [{
            Id: "emby-item-99",
            Name: "Arrival",
            Type: "Movie",
            ProductionYear: 2016,
            ProviderIds: { Tmdb: "329865", Imdb: "tt2543164" },
            UserData: { Played: false },
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    }

    return new Response(JSON.stringify({}), { status: 404, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return calls;
}

test("Plex-A-to-Plex-B sync routing fans out to Plex B and Emby, never back to Plex A, and records per-connection telemetry", async (t) => {
  const config = buildMultiServerConfig();
  const loopStore = createLoopStore();
  const calls = stubMultiServerWriteFetch(t);

  const media = {
    isValid: true,
    type: "movie",
    title: "Arrival",
    year: 2016,
    source: "plex",
    sourceConnectionId: "conn-plex-a",
    sourceServerId: "srv-plex-a",
    provider_item_id: "191",
    provider_items: {
      "plex:conn:conn-plex-a": ["191"],
      "plex:conn:conn-plex-b": ["47132"],
    },
    ids: { tmdb: "329865", imdb: "tt2543164" },
    watchedAt: "2026-12-01T12:00:00.000Z",
  };

  const resolvedTargets = getTargetConnectionsForSource("plex", config, "watched", { media });
  assert.deepEqual(
    resolvedTargets.map((entry) => entry.connectionId).sort(),
    ["conn-emby-a", "conn-plex-b"],
    "Plex A origin should fan out to sibling Plex B and Emby, never back to Plex A",
  );

  const summary = await syncMediaPlaystate(media, config, loopStore, {
    trackDispatch: false,
    includeTrackers: false,
  });

  assert.equal(summary.status, "success");
  assert.equal(
    calls.some((call) => call.host === "192.168.50.10:32400"),
    false,
    "originating Plex A server must never receive an outbound request",
  );
  assert.ok(
    calls.some((call) => call.host === "192.168.50.20:32400" && call.pathname === "/:/scrobble" && call.search.includes("key=47132")),
    "sibling Plex B server should be scrobbled with its own ratingKey",
  );
  assert.ok(
    calls.some((call) => call.host === "192.168.50.30:8096" && call.pathname.includes("/PlayedItems/emby-item-99")),
    "Emby should be marked played",
  );

  const plexBState = summary.targetStates.find((entry) => entry.connectionId === "conn-plex-b");
  const embyState = summary.targetStates.find((entry) => entry.connectionId === "conn-emby-a");
  assert.ok(plexBState, "targetStates should record conn-plex-b");
  assert.equal(plexBState.status, "success");
  assert.equal(plexBState.serverId, "srv-plex-b");
  assert.ok(embyState, "targetStates should record conn-emby-a");
  assert.equal(embyState.status, "success");
  assert.equal(summary.targetStates.some((entry) => entry.connectionId === "conn-plex-a"), false);

  const serialized = serializeDispatchTelemetry({
    origin: media.source,
    originConnectionId: media.sourceConnectionId,
    originServerId: media.sourceServerId,
    action: "watched",
    media: media.title,
    status: summary.status,
    details: summary.details,
    targetStates: summary.targetStates,
  });
  const parsed = parseDispatchTelemetry({ sync_dispatch_json: serialized.json });
  assert.equal(parsed.originConnectionId, "conn-plex-a");
  assert.equal(parsed.originServerId, "srv-plex-a");
  assert.equal(isTargetFulfilled({ sync_dispatch_json: serialized.json }, "plex", { connectionId: "conn-plex-b" }), true);
  assert.equal(isTargetFulfilled({ sync_dispatch_json: serialized.json }, "emby", { connectionId: "conn-emby-a" }), true);
  assert.equal(isTargetFulfilled({ sync_dispatch_json: serialized.json }, "plex", { connectionId: "conn-plex-a" }), false);
});

test("per-connection historicalWatchedSync policy skips historical sync on Plex B while allowing Plex A and live watches on Plex B", async (t) => {
  const config = buildMultiServerConfig({ plexAHistorical: true, plexBHistorical: false });
  const loopStore = createLoopStore();
  const calls = stubMultiServerWriteFetch(t);

  const policyBHistorical = watchTargetPolicy({
    target: "plex",
    connectionId: "conn-plex-b",
    config,
    intent: "historical",
    state: "watched",
  });
  assert.equal(policyBHistorical.decision, TARGET_DECISIONS.SKIPPED_BY_POLICY);
  assert.equal(policyBHistorical.retryable, false);

  const policyAHistorical = watchTargetPolicy({
    target: "plex",
    connectionId: "conn-plex-a",
    config,
    intent: "historical",
    state: "watched",
  });
  assert.equal(policyAHistorical.decision, TARGET_DECISIONS.SEND);

  const policyBLive = watchTargetPolicy({
    target: "plex",
    connectionId: "conn-plex-b",
    config,
    intent: "live",
    state: "watched",
  });
  assert.equal(policyBLive.decision, TARGET_DECISIONS.SEND);

  // Historical sync (force_sync) should sync Plex A + Emby and skip Plex B by policy
  const historicalMedia = {
    isValid: true,
    type: "movie",
    title: "Interstellar",
    year: 2014,
    source: "force_sync",
    provider_items: {
      "plex:conn:conn-plex-a": ["191"],
      "plex:conn:conn-plex-b": ["47132"],
    },
    ids: { tmdb: "157336" },
    watchedAt: "2024-05-01T12:00:00.000Z",
  };

  const historicalSummary = await syncMediaPlaystate(historicalMedia, config, loopStore, {
    trackDispatch: false,
    includeTrackers: false,
  });

  const histPlexA = historicalSummary.targetStates.find((entry) => entry.connectionId === "conn-plex-a");
  const histPlexB = historicalSummary.targetStates.find((entry) => entry.connectionId === "conn-plex-b");
  assert.equal(histPlexA?.status, "success");
  assert.equal(histPlexB?.status, "skipped");
  assert.equal(histPlexB?.decision, TARGET_DECISIONS.SKIPPED_BY_POLICY);
  assert.equal(
    calls.some((call) => call.host === "192.168.50.20:32400"),
    false,
    "Plex B must not be called for historical watched sync when disabled on that connection",
  );
  assert.ok(
    calls.some((call) => call.host === "192.168.50.10:32400" && call.pathname === "/:/scrobble"),
    "Plex A should still receive historical watched sync",
  );

  // Live watch originating from Emby MUST still sync to Plex B
  calls.length = 0;
  const liveMedia = {
    isValid: true,
    type: "movie",
    title: "Dune",
    year: 2021,
    source: "emby",
    sourceConnectionId: "conn-emby-a",
    sourceServerId: "srv-emby-a",
    syncIntent: "live",
    provider_items: {
      "plex:conn:conn-plex-a": ["191"],
      "plex:conn:conn-plex-b": ["47132"],
    },
    ids: { tmdb: "438631" },
    watchedAt: "2026-12-03T12:00:00.000Z",
  };

  const liveSummary = await syncMediaPlaystate(liveMedia, config, loopStore, {
    trackDispatch: false,
    includeTrackers: false,
  });

  assert.equal(liveSummary.status, "success");
  assert.equal(liveSummary.targetStates.find((entry) => entry.connectionId === "conn-plex-b")?.status, "success");
  assert.ok(
    calls.some((call) => call.host === "192.168.50.20:32400" && call.pathname === "/:/scrobble"),
    "live watches must still sync to Plex B even when historicalWatchedSync is false",
  );
});

test("nativeProviderItemIds prevents cross-server ratingKey collisions while honoring connection-scoped maps", () => {
  const baseMedia = {
    source: "plex",
    sourceConnectionId: "conn-plex-a",
    sourceServerId: "srv-plex-a",
    provider_item_id: "191",
    provider_items: {
      "plex:conn:conn-plex-a": ["191"],
    },
  };

  assert.deepEqual(
    nativeProviderItemIds(baseMedia, "plex", { connectionId: "conn-plex-a", serverId: "srv-plex-a" }),
    ["191"],
  );
  assert.deepEqual(
    nativeProviderItemIds(baseMedia, "plex", { connectionId: "conn-plex-b", serverId: "srv-plex-b" }),
    [],
    "bare provider_item_id from Plex A must never leak to Plex B",
  );

  const withPlexB = attachNativeProviderItemId(baseMedia, "plex", "47132", { connectionId: "conn-plex-b" });
  assert.deepEqual(
    nativeProviderItemIds(withPlexB, "plex", { connectionId: "conn-plex-b", serverId: "srv-plex-b" }),
    ["47132"],
    "connection-scoped provider_items entry for Plex B should resolve cleanly without Plex A's id",
  );
  assert.deepEqual(
    nativeProviderItemIds(withPlexB, "plex", { connectionId: "conn-plex-a", serverId: "srv-plex-a" }),
    ["191"],
  );
});

test("seriesIdentity isolates numeric seriesItemId lookups and caches per Plex server", async (t) => {
  resetSeriesIdentityCache();
  __resetPlexIdentityCache();
  const originalFetch = globalThis.fetch;
  const requestedHosts = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requestedHosts.push(`${url.host}${url.pathname}`);
    if (url.host === "192.168.60.1:32400") {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{ ratingKey: "50", type: "show", title: "Show Alpha", Guid: [{ id: "tmdb://1111" }, { id: "tvdb://10101" }] }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.host === "192.168.60.2:32400") {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{ ratingKey: "50", type: "show", title: "Show Beta", Guid: [{ id: "tmdb://2222" }, { id: "tvdb://20202" }] }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 404 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetSeriesIdentityCache();
    __resetPlexIdentityCache();
  });

  const plexA = { connectionId: "conn-plex-a", serverId: "srv-plex-a", baseUrl: "http://192.168.60.1:32400", token: "tok-a" };
  const plexB = { connectionId: "conn-plex-b", serverId: "srv-plex-b", baseUrl: "http://192.168.60.2:32400", token: "tok-b" };

  const idsA = await resolveSeriesIds("plex", "50", plexA);
  const idsB = await resolveSeriesIds("plex", "50", plexB);
  assert.equal(idsA?.tmdb, "1111");
  assert.equal(idsA?.tvdb, "10101");
  assert.equal(idsB?.tmdb, "2222");
  assert.equal(idsB?.tvdb, "20202");
  assert.equal(requestedHosts.length, 2, "each server should resolve its own numeric seriesItemId 50");

  // Second call for both hits independent cache entries without cross-contamination
  const cachedA = await resolveSeriesIds("plex", "50", plexA);
  const cachedB = await resolveSeriesIds("plex", "50", plexB);
  assert.equal(cachedA?.tmdb, "1111");
  assert.equal(cachedB?.tmdb, "2222");
  assert.equal(requestedHosts.length, 2, "both servers should serve from their own cache entries");
});

test("outbound played marks, rail-refresh markers, and outbound state leases are isolated per connection", async () => {
  const loopStore = createLoopStore();
  const media = {
    type: "movie",
    title: "Blade Runner 2049",
    itemId: "item-505",
    ids: { tmdb: "335984" },
  };

  // 1. Outbound played mark isolation
  await recordOutboundPlayedMarks(media, ["plex"], loopStore, { connectionId: "conn-plex-b" });
  assert.equal(
    await isRecentOutboundPlayedEcho(media, "plex", loopStore, { connectionId: "conn-plex-b" }),
    true,
  );
  assert.equal(
    await isRecentOutboundPlayedEcho(media, "plex", loopStore, { connectionId: "conn-plex-a" }),
    false,
  );

  // 2. Outbound rail-refresh isolation
  await recordOutboundRailRefresh(media, "emby", loopStore, { connectionId: "conn-emby-b" });
  assert.equal(
    await isRecentOutboundRailRefresh(media, "emby", loopStore, { connectionId: "conn-emby-b" }),
    true,
  );
  assert.equal(
    await isRecentOutboundRailRefresh(media, "emby", loopStore, { connectionId: "conn-emby-a" }),
    false,
  );

  // 3. Outbound state lease isolation & concurrent acquisition across two Plex servers
  const leaseKeyA = outboundStateLeaseKey(media, "plex", { connectionId: "conn-plex-a" });
  const leaseKeyB = outboundStateLeaseKey(media, "plex", { connectionId: "conn-plex-b" });
  assert.notEqual(leaseKeyA, leaseKeyB);

  let releaseA;
  const holdA = new Promise((resolve) => { releaseA = resolve; });
  let aAcquiredResolve;
  const aAcquired = new Promise((resolve) => { aAcquiredResolve = resolve; });
  let bFinishedWhileAHeld = false;
  let aStillHeld = false;

  const jobA = runWithOutboundStateLease(leaseKeyA, "watched", async () => {
    aStillHeld = true;
    aAcquiredResolve();
    await holdA;
    aStillHeld = false;
    return "A-done";
  });

  await aAcquired;
  const jobB = runWithOutboundStateLease(leaseKeyB, "watched", async () => {
    bFinishedWhileAHeld = aStillHeld;
    return "B-done";
  });

  const resultB = await jobB;
  assert.equal(resultB, "B-done");
  assert.equal(bFinishedWhileAHeld, true, "lease on Plex B must acquire and complete while Plex A lease is held");
  releaseA();
  assert.equal(await jobA, "A-done");
});

test("setPlexProgress(positionMs: 0) and clearPlexProgress clear via /:/unscrobble without /:/progress", async (t) => {
  const writes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/:/unscrobble") || url.pathname.endsWith("/:/progress")) {
      writes.push(`${url.pathname}${url.search}`);
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify({
      MediaContainer: { Metadata: [{ ratingKey: "777", type: "movie", title: "Shared Movie", viewCount: 0, viewOffset: 600000 }] },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const sharedPlexConfig = {
    connectionId: "conn-plex-shared",
    serverId: "srv-plex-shared",
    serverOwned: false,
    baseUrl: "http://192.168.70.20:32400",
    token: "shared-token",
  };
  const media = {
    isValid: true,
    source: "emby",
    type: "movie",
    title: "Shared Movie",
    ids: { tmdb: "98765" },
    provider_items: { "plex:conn:conn-plex-shared": ["777"] },
  };

  const setZero = await setPlexProgress(sharedPlexConfig, { ...media, positionMs: 0 });
  assert.equal(setZero.status, "fulfilled");
  assert.equal(setZero.positionMs, 0);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].startsWith("/:/unscrobble?"));
  assert.equal(writes.some((entry) => entry.includes("/:/progress")), false);

  writes.length = 0;
  const cleared = await clearPlexProgress(sharedPlexConfig, media);
  assert.equal(cleared.status, "fulfilled");
  assert.equal(cleared.positionMs, 0);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].startsWith("/:/unscrobble?"));
  assert.equal(writes.some((entry) => entry.includes("/:/progress")), false);
});

test("plexTokenManager updates sibling Plex account JWTs while preserving distinct per-server credentials", async () => {
  const device = getOrCreatePlexAuthDevice({ deviceName: "Multi Plex JWT Test" });
  const makeJwt = (exp, label) => `e30.${Buffer.from(JSON.stringify({ exp, label })).toString("base64url")}.sig`;
  const expiredJwt = makeJwt(1, "expired-acct");
  const freshJwt = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400, "fresh-acct");

  const ownedConn = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.80.10:32400",
    serverId: "srv-jwt-owned",
    serverName: "Owned JWT Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-acct-42",
    remoteUsername: "Owner",
    authKind: "plex_jwt",
    credential: expiredJwt,
    serverCredential: "owned-server-token-111",
    accessTokenExpiresAt: 1000,
    serverOwned: true,
  });

  const sharedConn = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.80.20:32400",
    serverId: "srv-jwt-shared",
    serverName: "Shared JWT Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-acct-42",
    remoteUsername: "Owner",
    authKind: "plex_jwt",
    credential: expiredJwt,
    serverCredential: "shared-server-token-222",
    accessTokenExpiresAt: 1000,
    serverOwned: false,
  });

  let refreshCalls = 0;
  const fetchImpl = async () => {
    refreshCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => (refreshCalls === 1 ? { nonce: "nonce-123" } : { auth_token: freshJwt }),
    };
  };

  const tokenOwned = await getValidPlexToken({ connectionId: ownedConn.id, fetchImpl });
  assert.equal(tokenOwned, freshJwt);
  assert.equal(refreshCalls, 2, "one nonce + one token exchange");

  // Sibling connection should immediately return the updated account JWT without refreshing again
  const tokenShared = await getValidPlexToken({
    connectionId: sharedConn.id,
    fetchImpl: async () => { throw new Error("sibling should already hold fresh JWT"); },
  });
  assert.equal(tokenShared, freshJwt);

  // Each server must retain its own distinct server_credential
  const serverTokOwned = await getValidPlexServerToken({
    connectionId: ownedConn.id,
    fetchImpl: async () => { throw new Error("should read stored owned server token"); },
  });
  const serverTokShared = await getValidPlexServerToken({
    connectionId: sharedConn.id,
    fetchImpl: async () => { throw new Error("should read stored shared server token"); },
  });
  assert.equal(serverTokOwned, "owned-server-token-111");
  assert.equal(serverTokShared, "shared-server-token-222");
});

test("plexFetch fails over to ranked direct HTTPS URI before relay on transport error, and refreshes on 401 without failover", async () => {
  resetPlexConnectionFailoverState();

  const candidates = sortPlexConnectionCandidates([
    { uri: "https://relay.plex.direct:443", protocol: "https", local: false, relay: true },
    { uri: "http://198.51.100.12:32400", protocol: "http", local: false, relay: false },
    { uri: "https://remote-direct.example.test:32400", protocol: "https", local: false, relay: false },
    { uri: "https://192.168.90.10:32400", protocol: "https", local: true, relay: false },
  ]);
  assert.deepEqual(
    candidates.map((c) => c.uri),
    [
      "https://192.168.90.10:32400",
      "https://remote-direct.example.test:32400",
      "http://198.51.100.12:32400",
      "https://relay.plex.direct",
    ],
    "direct local/remote HTTPS must rank ahead of HTTP and Plex Relay",
  );

  rememberPlexResourceConnections("conn-failover-1", {
    clientIdentifier: "srv-failover-1",
    connections: candidates,
  }, { persist: false });

  const config = {
    connectionId: "conn-failover-1",
    serverId: "srv-failover-1",
    baseUrl: "https://192.168.90.10:32400",
    token: "tok-1",
    clientIdentifier: "dev-1",
    authKind: "plex_jwt",
  };

  const requestedUrls = [];
  const failoverFetch = async (url) => {
    const str = String(url);
    requestedUrls.push(str);
    if (str.startsWith("https://192.168.90.10:32400")) {
      const err = new Error("connect ECONNREFUSED");
      err.code = "UPSTREAM_REQUEST_FAILED";
      throw err;
    }
    if (str === "https://remote-direct.example.test:32400/identity") {
      return new Response(JSON.stringify({ MediaContainer: { machineIdentifier: "srv-failover-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (str === "https://remote-direct.example.test:32400/library/sections") {
      return new Response(JSON.stringify({ MediaContainer: { Directory: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected URL: ${str}`);
  };

  const failoverRes = await fetchPlexWithRefresh(
    config,
    "https://192.168.90.10:32400/library/sections",
    {},
    undefined,
    { fetchImpl: failoverFetch },
  );
  assert.equal(failoverRes.status, 200);
  assert.equal(config.baseUrl, "https://remote-direct.example.test:32400");
  assert.equal(requestedUrls.some((u) => u.includes("relay.plex.direct")), false, "direct HTTPS should succeed before relay is tried");

  // HTTP 401 should refresh token with { connectionId, force: true } without failing over URL
  let failoverCalled = false;
  let refreshArg = null;
  const authUrls = [];
  const authRes = await fetchPlexWithRefresh(
    config,
    `${config.baseUrl}/library/sections`,
    {},
    undefined,
    {
      fetchImpl: async (url, opts) => {
        authUrls.push({ url: String(url), token: opts.headers["X-Plex-Token"] });
        return { status: authUrls.length === 1 ? 401 : 200 };
      },
      refreshToken: async (opts) => {
        refreshArg = opts;
        return "fresh-tok-2";
      },
      failoverBaseUrl: async () => {
        failoverCalled = true;
        return "https://relay.plex.direct:443";
      },
    },
  );
  assert.equal(authRes.status, 200);
  assert.deepEqual(refreshArg, { connectionId: "conn-failover-1", force: true });
  assert.equal(failoverCalled, false, "HTTP 401 must not trigger URL failover");
  assert.equal(config.baseUrl, "https://remote-direct.example.test:32400");
  assert.equal(config.token, "fresh-tok-2");
  assert.equal(authUrls.length, 2);
  assert.equal(authUrls[0].url, authUrls[1].url);
});

test("personalWatchlistRepository deduplicates Plex Watchlist scopes per remoteUserId and prefers owned server", () => {
  db.prepare("DELETE FROM media_connections WHERE provider = 'plex'").run();
  const device = getOrCreatePlexAuthDevice({ deviceName: "Watchlist Dedup Test" });

  const sharedFirst = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.91.20:32400",
    serverId: "srv-wl-shared",
    serverName: "Shared WL Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-wl-user-1",
    remoteUsername: "Owner",
    authKind: "plex_legacy",
    credential: "acct-wl-token",
    serverOwned: false,
  });

  const ownedSecond = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.91.10:32400",
    serverId: "srv-wl-owned",
    serverName: "Owned WL Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-wl-user-1",
    remoteUsername: "Owner",
    authKind: "plex_legacy",
    credential: "acct-wl-token",
    serverOwned: true,
  });

  const scopes = watchlistProviderScopes({ watchlistSync: { enabled: true }, plex: {} });
  assert.equal(scopes.length, 1, "two Plex connections on the same remoteUserId must produce one Watchlist scope");
  assert.equal(scopes[0].connectionId, ownedSecond.id, "owned Plex connection should be preferred over shared");
  assert.notEqual(scopes[0].connectionId, sharedFirst.id);

  // A connection belonging to a second distinct remoteUserId gets its own Watchlist scope
  const otherAccount = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.91.30:32400",
    serverId: "srv-wl-other",
    serverName: "Second Account Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-wl-user-2",
    remoteUsername: "Friend",
    authKind: "plex_legacy",
    credential: "acct-wl-token-2",
    serverOwned: false,
  });

  const twoAccountScopes = enabledWatchlistProviderScopes({ watchlistSync: { enabled: true }, plex: {} });
  assert.equal(twoAccountScopes.length, 2);
  assert.deepEqual(
    twoAccountScopes.map((s) => s.connectionId).sort(),
    [otherAccount.id, ownedSecond.id].sort(),
  );
});

test("authenticateEmbyLike falls back to /System/Info/Public on HTTP 403 and fails on HTTP 401", async (t) => {
  const originalFetch = globalThis.fetch;
  let infoStatus = 403;
  const seenPaths = [];

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    seenPaths.push(url.pathname);
    if (url.pathname === "/Users/AuthenticateByName") {
      return new Response(JSON.stringify({
        AccessToken: "user-token-xyz",
        User: { Id: "user-nonadmin-1", Name: "NonAdmin" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/Users/user-nonadmin-1") {
      return new Response(JSON.stringify({ Id: "user-nonadmin-1", Name: "NonAdmin" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/System/Info") {
      return new Response(JSON.stringify({ error: "denied" }), {
        status: infoStatus,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/System/Info/Public") {
      return new Response(JSON.stringify({ Id: "emby-srv-nonadmin", ServerName: "Shared Emby" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const device = { deviceIdentifier: "dev-emby-test", deviceName: "Plekt Test" };
  const result = await authenticateEmbyLike({
    provider: "emby",
    baseUrl: "http://192.168.92.10:8096",
    username: "NonAdmin",
    password: "secret",
    device,
  });
  assert.equal(result.serverId, "emby-srv-nonadmin");
  assert.equal(result.serverName, "Shared Emby");
  assert.equal(result.userId, "user-nonadmin-1");
  assert.ok(seenPaths.includes("/System/Info"));
  assert.ok(seenPaths.includes("/System/Info/Public"));

  // HTTP 401 on /System/Info must still fail as unauthorized without falling back
  seenPaths.length = 0;
  infoStatus = 401;
  await assert.rejects(
    () => authenticateEmbyLike({
      provider: "emby",
      baseUrl: "http://192.168.92.10:8096",
      username: "NonAdmin",
      password: "secret",
      device,
    }),
    (error) => error?.status === 401,
  );
  assert.equal(seenPaths.includes("/System/Info/Public"), false, "401 must not fall back to /System/Info/Public");
});

test("pluginUpdates treats HTTP 403 on /Plugins as forbidden without unreachable error and tracks plugin webhooks per server", async (t) => {
  resetPluginReleaseCache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/Plugins") {
      return new Response("Forbidden", { status: 403 });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetPluginReleaseCache();
  });

  const readResult = await readInstalledPluginVersion("emby", {
    config: { baseUrl: "http://192.168.93.10:8096", apiKey: "nonadmin-token" },
  });
  assert.deepEqual(readResult, { status: "forbidden", forbidden: true, version: "" });

  const recheck = await recheckInstalledPlugin("emby", {
    connected: () => true,
    connections: () => [{ id: "conn-emby-nonadmin", serverId: "srv-emby-nonadmin", serverName: "Friend Emby" }],
    readInstalled: async () => ({ status: "forbidden", forbidden: true, version: "" }),
    status: async () => ({ updates: [], installed: {} }),
  });
  assert.equal(recheck.status, "forbidden");
  assert.equal(recheck.forbidden, true);
  assert.equal(recheck.error, undefined, "HTTP 403 must not produce a false unreachable error");

  // Per-server webhook tracking
  const now = Date.now();
  await notePluginWebhook(
    { NotificationType: "PlaybackStop", ServerId: "srv-jf-1", PluginVersion: "0.2.0" },
    { now, serverId: "srv-jf-1", connectionId: "conn-jf-1" },
  );
  assert.equal(
    await hasRecentPluginWebhook("jellyfin", { serverId: "srv-jf-1", connectionId: "conn-jf-1", now: now + 1000 }),
    true,
  );
  assert.equal(
    await hasRecentPluginWebhook("jellyfin", { serverId: "srv-jf-2", connectionId: "conn-jf-2", now: now + 1000 }),
    false,
    "plugin webhook on Jellyfin server 1 must not mark sibling Jellyfin server 2 as active",
  );
});
