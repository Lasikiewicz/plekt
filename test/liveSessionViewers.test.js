import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-live-viewers-");
const { createLiveSessionPoller } = await import("../server/src/utils/liveSessionPoller.js");
const {
  noteNowPlayingViewer,
  recentNowPlayingViewers,
  resetNowPlayingViewers,
  viewerPollConnectionIds,
  noteConnectionEventReceived,
  resetConnectionEventWrites,
} = await import("../server/src/utils/liveSessionViewers.js");
const { refreshTenantLiveSessions } = await import("../server/src/utils/liveSessionTenants.js");
const { fetchLiveSessions, resetLiveSessionBackoff } = await import("../server/src/utils/liveSessions.js");
const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { loadRuntimeState, setRuntimeState } = await import("../server/src/utils/configStore.js");
const mediaConnRepo = await import("../server/src/utils/mediaConnectionRepo.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { UP_NEXT_SEED_DEVICE_ID } = await import("../server/src/utils/embyClient.js");
const repo = await import("../server/src/utils/dataRepo.js");

const CONFIG = {
  plex: {},
  emby: {},
  jellyfin: {},
  connections: {
    "emby-shared": { provider: "emby", baseUrl: "http://shared-emby.test", apiKey: "k", userId: "u" },
    "emby-owned": { provider: "emby", baseUrl: "http://owned-emby.test", apiKey: "k", userId: "u" },
    "jf-shared": { provider: "jellyfin", baseUrl: "http://shared-jf.test", apiKey: "k", userId: "u" },
    "plex-main": { provider: "plex", baseUrl: "http://plex.test", token: "t" },
  },
};

function pollerHarness(t, results) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const calls = [];
  let viewer = true;
  const poller = createLiveSessionPoller({
    logger: () => {},
    hasViewer: () => viewer,
    refresh: async (options) => {
      calls.push(options.viewerOnly ? "viewer" : "full");
      return results(options);
    },
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  };
  return { calls, poller, tick, setViewer: (value) => { viewer = value; } };
}

test("an open dashboard with a viewer-poll connection checks every 30 seconds, then returns to five minutes", async (t) => {
  const { calls, poller, tick, setViewer } = pollerHarness(t, () => ({ hasActiveSession: false, failed: false, viewerConnections: 1 }));
  try {
    poller.start();
    await tick(1000);
    assert.deepEqual(calls, ["full"]);
    await tick(29_999);
    assert.equal(calls.length, 1);
    await tick(1);
    assert.deepEqual(calls, ["full", "viewer"], "the short tick polls only viewer-poll connections");
    for (let i = 0; i < 9; i += 1) await tick(30_000);
    // Nine short ticks fill the 300 seconds; the tenth slot is the regular full tick.
    assert.deepEqual(calls.slice(-1), ["full"], "the five-minute full tick still runs on schedule");
    assert.equal(calls.filter((kind) => kind === "full").length, 2);
    assert.equal(calls.filter((kind) => kind === "viewer").length, 9);
    setViewer(false);
    const before = calls.length;
    await tick(30_000);
    assert.equal(calls.length, before, "no requests on a short tick once the dashboard closed");
    await tick(269_999);
    assert.equal(calls.length, before);
    await tick(1);
    assert.deepEqual(calls.slice(before), ["full"], "idle checks wait five minutes again");
  } finally {
    poller.stop();
  }
});

test("without a viewer-poll connection an open dashboard keeps the five-minute idle check", async (t) => {
  const { calls, poller, tick } = pollerHarness(t, () => ({ hasActiveSession: false, failed: false, viewerConnections: 0 }));
  try {
    poller.start();
    await tick(1000);
    await tick(299_999);
    assert.deepEqual(calls, ["full"]);
    await tick(1);
    assert.deepEqual(calls, ["full", "full"]);
  } finally {
    poller.stop();
  }
});

test("playback found on a short tick switches to the ten-second full cadence", async (t) => {
  let playing = false;
  const { calls, poller, tick } = pollerHarness(t, () => ({ hasActiveSession: playing, failed: false, viewerConnections: 1 }));
  try {
    poller.start();
    await tick(1000);
    playing = true;
    await tick(30_000);
    assert.deepEqual(calls, ["full", "viewer"]);
    await tick(10_000);
    assert.deepEqual(calls, ["full", "viewer", "full"]);
    await tick(10_000);
    assert.deepEqual(calls, ["full", "viewer", "full", "full"]);
  } finally {
    poller.stop();
  }
});

test("dashboard viewers are tracked per Plekt user with a 30-second window", () => {
  resetNowPlayingViewers();
  assert.equal(noteNowPlayingViewer({ name: "Admin", now: 100_000 }), true, "first request pokes");
  assert.equal(noteNowPlayingViewer({ name: "admin", now: 110_000 }), false, "dashboard polling does not poke again");
  assert.equal(noteNowPlayingViewer({ name: "friend", now: 115_000 }), true, "another user's first request pokes");
  assert.deepEqual([...recentNowPlayingViewers(139_999)], ["admin", "friend"]);
  assert.deepEqual([...recentNowPlayingViewers(141_000)], ["friend"]);
  assert.equal(noteNowPlayingViewer({ name: "admin", now: 141_000 }), true, "a returning viewer pokes");
  resetNowPlayingViewers();
});

test("viewer-poll connections are Emby/Jellyfin connections with no delivered event in 7 days", async () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  await setRuntimeState({
    // An installed-plugin report alone (Media Servers recheck) does not count as delivery.
    pluginVersionsSeen: { "emby:emby-shared": { version: "0.1.2.0", seenAt: now } },
    connectionEventsReceived: { "emby-owned": now - 6 * day, "jf-shared": now - 7 * day, "plex-main": now },
  });
  try {
    const ids = await viewerPollConnectionIds(CONFIG, { now });
    assert.deepEqual([...ids].sort(), ["emby-shared", "jf-shared"], "never delivered, or last event 7 days ago, qualifies; Plex never does");
    const failing = await viewerPollConnectionIds(CONFIG, { readEvents: () => { throw new Error("lookup failed"); } });
    assert.equal(failing.size, 0, "a failed lookup adds no requests");
  } finally {
    await setRuntimeState({ pluginVersionsSeen: {}, connectionEventsReceived: {} });
  }
});

test("delivered-event timestamps are written per connection and throttled to one write per 10 minutes", async () => {
  resetConnectionEventWrites();
  await setRuntimeState({ connectionEventsReceived: {} });
  try {
    await noteConnectionEventReceived("emby-owned", { now: 1_000_000 });
    await noteConnectionEventReceived("jf-shared", { now: 1_000_100 });
    await noteConnectionEventReceived("emby-owned", { now: 1_000_000 + 9 * 60_000 });
    await noteConnectionEventReceived("");
    assert.deepEqual((await loadRuntimeState()).connectionEventsReceived, { "emby-owned": 1_000_000, "jf-shared": 1_000_100 });
    await noteConnectionEventReceived("emby-owned", { now: 1_000_000 + 10 * 60_000 });
    assert.equal((await loadRuntimeState()).connectionEventsReceived["emby-owned"], 1_000_000 + 10 * 60_000);
  } finally {
    resetConnectionEventWrites();
    await setRuntimeState({ connectionEventsReceived: {} });
  }
});

test("a routed webhook records its connection; a synthetic Up Next seed callback does not", async () => {
  resetConnectionEventWrites();
  await setRuntimeState({ connectionEventsReceived: {} });
  const device = mediaConnRepo.getOrCreateAuthDevice("jellyfin", { deviceName: "Viewer events test" });
  const conn = mediaConnRepo.saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-events.test", serverId: "jf-events-srv", serverName: "Events",
    authDeviceId: device.id, remoteUserId: "jf-user", remoteUsername: "Plekt", authKind: "jellyfin_user", credential: "secret",
  });
  const post = async (body) => {
    const headers = { "content-type": "application/json", "x-plekt-webhook-secret": AUTH.webhookSecret };
    const res = { statusCode: 200, headers: {}, body: null, status(code) { this.statusCode = code; return this; }, set(h) { Object.assign(this.headers, h); return this; }, send(b) { this.body = JSON.parse(b); return this; } };
    await handleWebhook({ method: "POST", query: {}, body, headers, get: (name) => headers[String(name).toLowerCase()] || "" }, res);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return res;
  };
  try {
    const seed = await post({ NotificationType: "PlaybackStart", ServerId: "jf-events-srv", UserId: "jf-user", DeviceId: UP_NEXT_SEED_DEVICE_ID, Name: "Seed", ItemType: "Movie" });
    assert.equal(seed.body?.skipped, true);
    assert.equal((await loadRuntimeState()).connectionEventsReceived?.[conn.id], undefined, "synthetic seeds are not delivery evidence");
    await post({ NotificationType: "PlaybackProgress", ServerId: "jf-events-srv", UserId: "jf-user", DeviceId: "real-device", Name: "Real", ItemType: "Movie" });
    assert.equal(typeof (await loadRuntimeState()).connectionEventsReceived?.[conn.id], "number");
  } finally {
    resetConnectionEventWrites();
    await setRuntimeState({ connectionEventsReceived: {} });
  }
});

test("a short tick requests only the named connections and never Plex", async () => {
  resetLiveSessionBackoff();
  const originalFetch = globalThis.fetch;
  const hosts = [];
  globalThis.fetch = async (url) => {
    hosts.push(new URL(url).host);
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await fetchLiveSessions(CONFIG, { onlyConnections: new Set(["emby-shared"]) });
    assert.deepEqual([...new Set(hosts)], ["shared-emby.test"]);
    assert.equal(result.totalConfiguredConnections, 1);
    assert.equal(result.failedConnections.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
    resetLiveSessionBackoff();
  }
});

async function seedRow(sessionId, source, connectionId) {
  await repo.upsertLiveTrackingCache([{
    session_id: sessionId,
    title: `Viewer ${sessionId}`,
    source_platform: source,
    last_progress: 40,
    updated_at: Date.now() - 10_000,
    completed_at: null,
    payload_json: JSON.stringify({ title: `Viewer ${sessionId}`, mediaType: "movie", source, connectionId, ids: { tmdb: "910001" }, progress: 40, offsetMs: 40 * 60_000, durationMs: 100 * 60_000, playbackState: "playing" }),
  }]);
}

test("a short tick never treats sessions on unpolled connections as stopped", async () => {
  const empty = { plex: {}, emby: {}, jellyfin: {} };
  await seedRow("viewer-unpolled", "jellyfin", "jf-owned");
  await seedRow("viewer-legacy", "plex", "");
  await seedRow("viewer-polled", "emby", "emby-shared");
  const loop = createLoopStore();
  const onlyConnections = new Set(["emby-shared"]);
  for (let i = 0; i < 3; i += 1) await refreshLiveSessions(empty, loop, { onlyConnections });
  const ids = (await repo.loadLiveTrackingCache({ includeCompleted: true })).map((row) => row.session_id).sort();
  assert.deepEqual(ids, ["viewer-legacy", "viewer-unpolled"], "only the polled connection's missing session is reconciled");
  await repo.deleteLiveTrackingCacheRows(ids);
});

test("tenant short ticks poll only users with an open dashboard, with their own viewer-poll connections", async () => {
  const admin = { name: "admin", role: "admin", dataDir };
  const friend = { name: "friend", role: "user", dataDir: path.join(dataDir, "users", "friend") };
  const refreshed = [];
  const result = await refreshTenantLiveSessions({ viewerOnly: true }, {
    tenants: [admin, friend],
    viewerNames: new Set(["friend"]),
    readConfig: async () => CONFIG,
    qualify: async () => new Set(["emby-shared"]),
    refresh: async (_config, _loop, options) => {
      refreshed.push({ onlyConnections: [...options.onlyConnections], plexSessions: options.plexSessions });
      return { currentRows: [], pendingConfirmations: 0 };
    },
    read: () => { throw new Error("a short tick must not read Plex routing"); },
    fetchOwner: () => { throw new Error("a short tick must not poll Plex"); },
  });
  assert.deepEqual(refreshed, [{ onlyConnections: ["emby-shared"], plexSessions: undefined }]);
  assert.deepEqual(result, { hasActiveSession: false, failed: false, viewerConnections: 1 });
});

test("full ticks count viewer-poll connections only for users with an open dashboard", async () => {
  const admin = { name: "admin", role: "admin", dataDir };
  const friend = { name: "friend", role: "user", dataDir: path.join(dataDir, "users", "friend") };
  const qualified = [];
  const result = await refreshTenantLiveSessions({}, {
    tenants: [admin, friend],
    viewerNames: new Set(["admin"]),
    read: async (tenant) => ({ tenant, config: CONFIG, plexConnections: [] }),
    refresh: async () => ({ currentRows: [], pendingConfirmations: 0, totalConfiguredConnections: 1 }),
    qualify: async () => { qualified.push("called"); return new Set(["emby-shared", "jf-shared"]); },
  });
  assert.equal(qualified.length, 1);
  assert.deepEqual(result, { hasActiveSession: false, failed: false, viewerConnections: 2 });
});
