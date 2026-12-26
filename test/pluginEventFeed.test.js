import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-plugin-feed-");
const feed = await import("../server/src/utils/pluginEventFeed.js");
const feedState = await import("../server/src/utils/pluginEventFeedState.js");
const { viewerPollConnectionIds, resetConnectionEventWrites } = await import("../server/src/utils/liveSessionViewers.js");
const { getActiveUserName, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { loadRuntimeState, setRuntimeState } = await import("../server/src/utils/configStore.js");
const mediaConnRepo = await import("../server/src/utils/mediaConnectionRepo.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { UP_NEXT_SEED_DEVICE_ID } = await import("../server/src/utils/embyClient.js");

const { createPluginEventFeedManager, feedWebhookRequest, pluginEventFeedStatus, FEED_STATES } = feed;
const REFRESH_MS = 987_654;
const DAY = 24 * 60 * 60 * 1000;

const configWith = (connections) => ({ plex: {}, emby: {}, jellyfin: {}, connections });
const EMBY = { provider: "emby", baseUrl: "http://emby-a.test", apiKey: "tok-a", userId: "ua" };
const JF = { provider: "jellyfin", baseUrl: "http://jf-b.test", apiKey: "tok-b", userId: "ub" };

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

const ok = (extra = {}) => ({ enabled: true, pluginVersion: "0.1.3", serverId: "srv", bootId: "boot-1", latestSeq: 0, gap: false, events: [], ...extra });
const ev = (seq, name = `E${seq}`) => ({ seq, payload: { Event: "playback.start", Name: name } });

// Builds a manager whose fetch replays a script per host. A loop whose script has run
// out waits on its next request; run() stops the manager once every loop is waiting.
function harness({ tenants = [{ name: "admin", role: "admin", dataDir: "/data/admin" }], configs, scripts, runtime = {}, loadConfig, probes = {} } = {}) {
  const calls = [];
  const probeCalls = [];
  const waits = [];
  const ingested = [];
  const logs = [];
  const backoffClears = [];
  let pokes = 0;
  const exhausted = new Set();
  const store = new Map(tenants.map((t) => [t.dataDir, structuredClone(runtime[t.dataDir] || {})]));
  const queues = new Map(Object.entries(scripts).map(([host, list]) => [host, [...list]]));
  let manager;
  const activeTenant = () => tenants.find((t) => t.name === getActiveUserName()) || tenants[0];
  manager = createPluginEventFeedManager({
    handleWebhook: async (req, res) => {
      ingested.push({ tenant: getActiveUserName(), server: req.query.server, name: req.body.Name, feed: feedState.isPluginFeedRequest(req) });
      res.status(200).send(JSON.stringify({ ok: true }));
    },
    pokeLiveSessions: () => { pokes += 1; },
    clearSessionBackoff: (provider, connectionId) => backoffClears.push(`${getActiveUserName()}|${provider}|${connectionId}`),
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      calls.push({ host: parsed.host, after: parsed.searchParams.get("after"), wait: parsed.searchParams.get("wait"), headers: options.headers, tenant: getActiveUserName() });
      const queue = queues.get(parsed.host) || [];
      if (!queue.length) {
        exhausted.add(`${getActiveUserName()}|${parsed.host}`);
        return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next() : next;
    },
    // Plugin-installed and admin probes after a 404: answered from `probes` by
    // host+path, otherwise 404, so tests never reach the network.
    probeFetch: async (url, options) => {
      const parsed = new URL(url);
      const key = `${parsed.host}${parsed.pathname}${parsed.search}`;
      probeCalls.push({ key, headers: options.headers });
      const next = probes[key];
      return typeof next === "function" ? next() : next || json({}, 404);
    },
    logger: (line) => logs.push(line),
    listTenants: () => tenants,
    loadConfig: loadConfig || (async () => configs[activeTenant().dataDir]),
    loadRuntime: async () => store.get(activeTenant().dataDir),
    saveRuntime: async (patch) => { store.set(activeTenant().dataDir, { ...store.get(activeTenant().dataDir), ...patch }); },
    runInTenant: runWithUserContext,
    wait: (ms, signal) => {
      if (ms === REFRESH_MS) return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      waits.push(ms);
      return Promise.resolve();
    },
    refreshIntervalMs: REFRESH_MS,
    enabled: () => true,
  });
  return {
    manager, calls, probeCalls, waits, ingested, logs, store, backoffClears,
    get pokes() { return pokes; },
    async run() {
      manager.start();
      await manager.refresh();
      for (let i = 0; i < 500 && exhausted.size < manager.snapshot().length; i += 1) await new Promise((r) => setImmediate(r));
      manager.stop();
      await manager.settled();
    },
  };
}

test.beforeEach(() => feedState.resetPluginEventFeedState());

test("first poll learns the cursor without replaying old events, then long-polls and ingests in order", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY }) },
    scripts: {
      "emby-a.test": [
        json(ok({ latestSeq: 7, gap: true, events: [ev(6, "old"), ev(7, "old")] })),
        json(ok({ latestSeq: 10, events: [ev(9), ev(8), ev(7, "dup")] })),
        json(ok({ latestSeq: 10, events: [] })),
      ],
    },
  });
  await h.run();
  assert.deepEqual(h.calls.map((c) => [c.after, c.wait]), [[null, "0"], ["7", "25"], ["9", "25"], ["10", "25"]], "an empty answer with a higher latestSeq skips past dropped events");
  assert.equal(h.calls[0].headers["X-Emby-Token"], "tok-a");
  assert.deepEqual(h.ingested.map((i) => i.name), ["E8", "E9"], "old buffered events are not replayed; order by seq; seq <= cursor skipped");
  assert.ok(h.ingested.every((i) => i.feed && i.server === "emby-a"));
  assert.equal(h.pokes, 1, "first poll reconciles");
  const saved = h.store.get("/data/admin").pluginEventFeeds["emby-a"];
  assert.equal(saved.state, FEED_STATES.CONNECTED);
  assert.equal(saved.pluginVersion, "0.1.3");
  assert.ok(saved.lastEventAt > 0);
});

test("a new bootId resets the cursor and reconciles; a gap reconciles but still delivers", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "jf-b": JF }) },
    scripts: {
      "jf-b.test": [
        json(ok({ latestSeq: 5 })),
        json(ok({ bootId: "boot-2", latestSeq: 2, events: [ev(1), ev(2)] })),
        json(ok({ bootId: "boot-2", latestSeq: 4, gap: true, events: [ev(4)] })),
      ],
    },
  });
  await h.run();
  assert.deepEqual(h.calls.map((c) => c.after), [null, "5", "2", "4"]);
  assert.match(h.calls[0].headers.Authorization, /^MediaBrowser .*Token="tok-b"/);
  assert.deepEqual(h.ingested.map((i) => i.name), ["E4"]);
  assert.equal(h.pokes, 3);
});

test("404 and enabled:false stop for 30 minutes; 401/403 wait 5 minutes; 429 honours Retry-After; network errors back off", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY }) },
    scripts: {
      "emby-a.test": [
        json({}, 404),
        json({ enabled: false, pluginVersion: "0.1.3", serverId: "srv" }),
        json({}, 401),
        json({}, 403),
        json({}, 429, { "Retry-After": "7" }),
        new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED"),
        json({}, 500),
      ],
    },
  });
  await h.run();
  assert.deepEqual(h.waits, [
    30 * 60_000, 30 * 60_000, 5 * 60_000, 5 * 60_000, 7_000,
    30_000, 60_000, 120_000, 300_000, 300_000, 300_000,
  ]);
  assert.ok(h.logs.some((l) => /not available on this server/.test(l)));
  assert.ok(h.logs.some((l) => /turned off by the server owner/.test(l)));
  assert.equal(h.logs.filter((l) => /request failed/.test(l)).length, 1, "repeated network failures log once");
  assert.equal(h.store.get("/data/admin").pluginEventFeeds["emby-a"].state, FEED_STATES.ERROR);
});

test("the server answering again after an outage ends the live-session backoff and reconciles once", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY, "jf-b": JF }) },
    scripts: {
      "emby-a.test": [
        json(ok({ latestSeq: 3 })),
        new Error("getaddrinfo EAI_AGAIN"), new Error("getaddrinfo EAI_AGAIN"),
        json(ok({ latestSeq: 4 })),
        json(ok({ latestSeq: 5, events: [ev(5)] })),
      ],
      "jf-b.test": [
        new Error("getaddrinfo EAI_AGAIN"),
        json({ enabled: false, pluginVersion: "0.1.3", serverId: "srv" }),
      ],
    },
  });
  await h.run();
  assert.deepEqual(h.backoffClears.sort(), ["admin|emby|emby-a", "admin|jellyfin|jf-b"], "once per recovery, never on a healthy poll");
  // emby: first poll 1 + recovery 1 (not doubled by the cursor reset); jellyfin: recovery into disabled 1.
  assert.equal(h.pokes, 3);
  assert.deepEqual(h.ingested.map((i) => i.name), ["E5"]);
  assert.equal(h.store.get("/data/admin").pluginEventFeeds["jf-b"].state, FEED_STATES.DISABLED);
});

const at = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000).toISOString();
const embyEvent = (seq, Event, item, extra = {}) => ({ seq, payload: { Event, Date: at(60 - seq), Item: { Id: item }, Name: `${Event}:${item}`, ...extra } });

for (const [name, fail] of [
  ["a dropped request", () => { throw new Error("socket hang up"); }],
  ["a server error", () => json({}, 502)],
  ["a refused sign-in", () => json({}, 401)],
  ["a busy server", () => json({}, 429)],
]) {
  test(`marks made during ${name} arrive once, and playback that is over is not replayed`, async () => {
    const missed = [
      embyEvent(6, "item.markplayed", "a"), embyEvent(7, "playback.start", "b"), embyEvent(8, "playback.progress", "b"), embyEvent(9, "playback.pause", "b"),
      embyEvent(10, "playback.stop", "b"), embyEvent(11, "item.markunplayed", "c"),
    ];
    const h = harness({
      configs: { "/data/admin": configWith({ "emby-a": EMBY }) },
      scripts: { "emby-a.test": [
        json(ok({ latestSeq: 5 })), fail,
        json(ok({ latestSeq: 11, events: missed })),
        json(ok({ latestSeq: 12, events: [embyEvent(12, "playback.start", "d")] })),
      ] },
    });
    await h.run();
    assert.deepEqual(h.calls.map((c) => [c.after, c.wait]), [[null, "0"], ["5", "25"], ["5", "0"], ["11", "25"], ["12", "25"]]);
    assert.deepEqual(h.ingested.map((i) => i.name), ["item.markplayed:a", "playback.stop:b", "item.markunplayed:c", "playback.start:d"]);
  });
}

test("after a failure a restarted plugin still starts from its newest event, and 404 or disabled forget the place", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY }) },
    scripts: { "emby-a.test": [
      json(ok({ latestSeq: 5 })), new Error("ECONNRESET"),
      json(ok({ bootId: "boot-2", latestSeq: 2, events: [embyEvent(1, "item.markplayed", "a"), embyEvent(2, "item.markplayed", "b")] })),
      json({}, 404), json(ok({ bootId: "boot-2", latestSeq: 4, events: [embyEvent(4, "item.markplayed", "c")] })),
      json({ enabled: false }), json(ok({ bootId: "boot-2", latestSeq: 6, events: [embyEvent(6, "item.markplayed", "d")] })),
    ] },
  });
  await h.run();
  assert.deepEqual(h.calls.map((c) => c.after), [null, "5", "5", "2", null, "4", null, "6"]);
  assert.deepEqual(h.ingested, []);
});

test("of several missed marks on one item only the last is delivered", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY }) },
    scripts: { "emby-a.test": [json(ok({ latestSeq: 5 })), new Error("ECONNRESET"), json(ok({ latestSeq: 9, events: [
      embyEvent(6, "item.markplayed", "a"), embyEvent(7, "item.markplayed", "b"), embyEvent(8, "item.markunplayed", "a"), embyEvent(9, "playback.stop", "b"),
    ] }))] },
  });
  await h.run();
  assert.deepEqual(h.ingested.map((i) => i.name), ["item.markplayed:b", "item.markunplayed:a", "playback.stop:b"]);
});

test("only connections without a recent webhook use the feed; linked and credential-less ones never do", async () => {
  const now = Date.now();
  const h = harness({
    configs: {
      "/data/admin": configWith({
        "emby-a": EMBY,
        "emby-hook": { ...EMBY, baseUrl: "http://emby-hook.test" },
        "emby-old": { ...EMBY, baseUrl: "http://emby-old.test" },
        "emby-linked": { ...EMBY, baseUrl: "http://emby-linked.test", linkedViaAdmin: true },
        "plex-p": { provider: "plex", baseUrl: "http://plex.test", token: "t" },
      }),
    },
    runtime: { "/data/admin": { connectionEventsReceived: { "emby-hook": now - DAY, "emby-old": now - 8 * DAY } } },
    scripts: {},
  });
  await h.run();
  assert.deepEqual([...new Set(h.calls.map((c) => c.host))].sort(), ["emby-a.test", "emby-old.test"]);
  assert.equal(h.store.get("/data/admin").pluginEventFeeds["emby-hook"].state, FEED_STATES.WEBHOOK);
});

test("an edited connection restarts its loop, a removed one stops, and stale states are pruned", async () => {
  const configs = { "/data/admin": configWith({ "emby-a": EMBY, "jf-b": JF }) };
  const pending = new Map();
  const hang = (host) => () => new Promise((resolve) => pending.set(host, resolve));
  const h = harness({
    configs,
    scripts: { "emby-a.test": [hang("emby-a.test")], "jf-b.test": [hang("jf-b.test")], "emby-new.test": [hang("emby-new.test")] },
    runtime: { "/data/admin": { pluginEventFeeds: { gone: { state: "connected" } } } },
  });
  h.manager.start();
  await h.manager.refresh();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.manager.snapshot().length, 2);
  assert.equal(h.store.get("/data/admin").pluginEventFeeds.gone, undefined);
  configs["/data/admin"] = configWith({ "emby-a": { ...EMBY, baseUrl: "http://emby-new.test" } });
  await h.manager.refresh();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.manager.snapshot().map((s) => s.connectionId), ["emby-a"]);
  assert.ok(h.calls.some((c) => c.host === "emby-new.test"));
  h.manager.stop();
  for (const resolve of pending.values()) resolve(json(ok()));
  await h.manager.settled();
  assert.equal(h.manager.snapshot().length, 0);
});

test("each Plekt user polls with their own connection and context; one failing user does not stop another", async () => {
  const tenants = [
    { name: "admin", role: "admin", dataDir: "/data/admin" },
    { name: "alice", role: "user", dataDir: "/data/alice" },
    { name: "bob", role: "user", dataDir: "/data/bob" },
  ];
  const configs = {
    "/data/admin": configWith({ "emby-a": EMBY }),
    "/data/alice": configWith({ "jf-b": JF }),
  };
  const h = harness({
    tenants,
    configs,
    loadConfig: async () => {
      if (getActiveUserName() === "bob") throw new Error("broken config");
      return configs[tenants.find((t) => t.name === getActiveUserName()).dataDir];
    },
    scripts: {
      "emby-a.test": [json(ok({ latestSeq: 1 })), json(ok({ latestSeq: 2, events: [ev(2, "admin-play")] }))],
      "jf-b.test": [json(ok({ latestSeq: 3 })), json(ok({ latestSeq: 4, events: [ev(4, "alice-play")] }))],
    },
  });
  await h.run();
  assert.deepEqual(h.calls.filter((c) => c.host === "jf-b.test").map((c) => c.tenant), ["alice", "alice", "alice"]);
  assert.deepEqual(h.ingested.map((i) => `${i.tenant}:${i.name}`).sort(), ["admin:admin-play", "alice:alice-play"]);
  assert.equal(h.store.get("/data/alice").pluginEventFeeds["jf-b"].state, "connected");
  assert.equal(h.store.get("/data/admin").pluginEventFeeds["jf-b"], undefined);
  assert.ok(h.logs.some((l) => /could not read connections for bob/.test(l)));
});

test("a connected feed takes its connection out of the 30-second dashboard check", async () => {
  const config = configWith({ "emby-a": EMBY, "jf-b": JF });
  const ids = await viewerPollConnectionIds(config, { readEvents: async () => ({}) });
  assert.deepEqual([...ids].sort(), ["emby-a", "jf-b"]);
  feedState.setPluginFeedConnected(dataDir, "emby-a", true);
  const after = await viewerPollConnectionIds(config, { readEvents: async () => ({}) });
  assert.deepEqual([...after], ["jf-b"]);
});

test("cross-route dedupe drops the other route's copy only", () => {
  const media = { source: "emby", event: "playback.start", phase: "active", itemId: "i1", user: "u", offsetMs: 1000 };
  const base = { tenantKey: "/d", connectionId: "c1", now: 1000 };
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, media, via: "webhook" }), false);
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, media, via: "webhook", now: 2000 }), false, "same route repeats are not dropped");
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, media, via: "feed", now: 3000 }), true);
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, media: { ...media, offsetMs: 2000 }, via: "feed", now: 3000 }), false, "a new position is a new event");
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, tenantKey: "/other", media, via: "feed", now: 3000 }), false, "per user");
  assert.equal(feedState.isDuplicatePluginEvent({ ...base, media, via: "feed", now: 3000 + 6 * 60_000 }), false, "window expires");
});

test("feed events go through the webhook core: no token needed, guards apply, deliveries are not webhook evidence, dedupe with a webhook copy", async () => {
  resetConnectionEventWrites();
  await setRuntimeState({ connectionEventsReceived: {} });
  const device = mediaConnRepo.getOrCreateAuthDevice("jellyfin", { deviceName: "Feed test" });
  const conn = mediaConnRepo.saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-feed.test", serverId: "jf-feed-srv", serverName: "Feed",
    authDeviceId: device.id, remoteUserId: "jf-user", remoteUsername: "Plekt", authKind: "jellyfin_user", credential: "secret",
  });
  const respond = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(b) { this.body = JSON.parse(b); return this; } });
  const viaFeed = async (payload) => { const res = respond(); await handleWebhook(feedWebhookRequest(payload, conn.id), res); return res; };
  const viaWebhook = async (payload) => {
    const headers = { "content-type": "application/json", "x-plekt-webhook-secret": AUTH.webhookSecret };
    const res = respond();
    await handleWebhook({ method: "POST", query: { server: conn.id }, body: payload, headers, get: (n) => headers[String(n).toLowerCase()] || "" }, res);
    return res;
  };
  try {
    const seed = await viaFeed({ NotificationType: "PlaybackStart", ServerId: "jf-feed-srv", UserId: "jf-user", DeviceId: UP_NEXT_SEED_DEVICE_ID, Name: "Seed", ItemType: "Movie" });
    assert.equal(seed.statusCode, 200);
    assert.match(seed.body.reason, /Up Next rail seed/);
    const real = { NotificationType: "PlaybackProgress", ServerId: "jf-feed-srv", UserId: "jf-user", DeviceId: "real", ItemId: "it-1", PlaybackPositionTicks: 10_000_000, Name: "Real", ItemType: "Movie" };
    const first = await viaFeed(real);
    assert.notEqual(first.statusCode, 401, "feed events need no webhook token");
    assert.doesNotMatch(String(first.body?.reason || ""), /already arrived/);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await loadRuntimeState()).connectionEventsReceived?.[conn.id], undefined, "feed deliveries never count as webhook delivery");
    const copy = await viaWebhook(real);
    assert.match(copy.body.reason, /already arrived by webhook or plugin event feed/);
    const unauth = respond();
    await handleWebhook({ method: "POST", query: {}, body: real, headers: {}, get: () => "" }, unauth);
    assert.equal(unauth.statusCode, 401, "ordinary requests still need the token");
  } finally {
    resetConnectionEventWrites();
    await setRuntimeState({ connectionEventsReceived: {} });
  }
});

test("missed events: a completed play keeps the time it ended, and a mark older than a change in Plekt is dropped", async () => {
  const { db } = await import("../server/src/db.js");
  const { getPlaystateForMedia, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ Items: [], TotalRecordCount: 0 });
  const device = mediaConnRepo.getOrCreateAuthDevice("emby", { deviceName: "Missed" });
  const conn = mediaConnRepo.saveMediaConnection({
    provider: "emby", baseUrl: "http://emby-missed.test", serverId: "missed-srv", serverName: "Missed",
    authDeviceId: device.id, remoteUserId: "emby-user", remoteUsername: "Plekt", authKind: "emby_user", credential: "secret",
  });
  const { saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  saveProviderLibraryMonitoring(conn.id, { serverId: "missed-srv", selectedIds: ["lib"] });
  const film = (tmdb) => ({ title: `Film ${tmdb}`, type: "movie", ids: { tmdb } });
  const payload = (Event, tmdb, when, extra = {}) => ({
    Event, Date: when, Server: { Id: "missed-srv" }, User: { Id: "emby-user", Name: "Plekt" },
    LibraryContext: { Version: 1, ServerId: "missed-srv", ItemId: `i${tmdb}`, LibraryId: "lib", ResolutionStatus: "resolved" },
    Item: { Id: `i${tmdb}`, Type: "Movie", Name: `Film ${tmdb}`, ProviderIds: { Tmdb: tmdb }, RunTimeTicks: 60_000_000_000 }, ...extra,
  });
  const deliveredAt = Date.now();
  const missedAt = new Date(deliveredAt - 120_000).toISOString();
  const setChangeTime = db.prepare("UPDATE playstate SET updated_at = ? WHERE tmdb_id = '9102'");
  const deliver = async (body) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(b) { this.body = JSON.parse(b); return this; } };
    await handleWebhook(feedWebhookRequest(feed.missedFeedPayload(body), conn.id, { at: Date.parse(body.Date), deliveredAt }), res);
    return res.body;
  };
  try {
    const endedAt = at(600);
    const stop = await deliver(payload("playback.stop", "9101", endedAt, { PlaybackInfo: { PositionTicks: 59_000_000_000, PlayedToCompletion: true } }));
    assert.equal(stop.inserted, true, JSON.stringify(stop));
    assert.equal(db.prepare("SELECT watched_at FROM watch_history WHERE tmdb_id = '9101'").get().watched_at, endedAt);

    await upsertPlaystateForMedia({ ...film("9102"), source: "manual" }, "watched", new Date().toISOString());
    setChangeTime.run(deliveredAt - 60_000);
    const stale = await deliver(payload("item.markunplayed", "9102", missedAt));
    assert.match(stale.reason, /changed in Plekt after this missed mark/);
    assert.equal((await getPlaystateForMedia(film("9102"))).state, "watched");

    setChangeTime.run(deliveredAt - 3_600_000);
    await deliver(payload("item.markunplayed", "9102", missedAt));
    assert.equal((await getPlaystateForMedia(film("9102"))).state, "unwatched", "an unwatch made after Plekt's last change counts");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pluginEventFeedStatus exposes per-connection state for Settings", async () => {
  const status = await pluginEventFeedStatus({ loadRuntime: async () => ({ pluginEventFeeds: {
    a: { state: "connected", pluginVersion: "0.1.3", lastEventAt: 5, since: 4, pluginInstalled: true },
    b: { state: "error", reason: "sign-in refused (401)", since: 3 },
    c: null,
    d: { state: "unavailable", since: 2, pluginInstalled: false, serverAdmin: false },
  } }), startedAt: 1 });
  assert.deepEqual(status, {
    a: { state: "connected", pluginVersion: "0.1.3", lastEventAt: 5, since: 4, pluginInstalled: true, serverAdmin: null },
    b: { state: "error", reason: "sign-in refused (401)", pluginVersion: "", lastEventAt: null, since: 3, pluginInstalled: null, serverAdmin: null },
    d: { state: "unavailable", pluginVersion: "", lastEventAt: null, since: 2, pluginInstalled: false, serverAdmin: false },
  });
});

test("states saved before the feed started in this process read as checking", async () => {
  const feeds = { pluginEventFeeds: {
    old: { state: "unavailable", since: 100 },
    hook: { state: "webhook", since: 100 },
    fresh: { state: "connected", pluginVersion: "0.1.3.0", since: 300 },
  } };
  const status = await pluginEventFeedStatus({ loadRuntime: async () => feeds, startedAt: 200 });
  assert.equal(status.old.state, "checking");
  assert.equal(status.old.previousState, "unavailable");
  assert.equal(status.hook.state, "webhook", "webhook state comes from evaluation, not from a feed answer");
  assert.equal(status.fresh.state, "connected");
  assert.equal(status.fresh.previousState, undefined);
  const notStarted = await pluginEventFeedStatus({ loadRuntime: async () => feeds, startedAt: 0 });
  assert.equal(notStarted.fresh.state, "checking", "before the worker starts the feed, nothing saved is current");
});

test("a recheck ends the 30-minute wait after a 404 at once, at most once a minute", async () => {
  let release;
  const waits = [];
  let fetches = 0;
  const manager = createPluginEventFeedManager({
    handleWebhook: async () => {},
    fetchImpl: async () => { fetches += 1; return fetches === 1 ? json({}, 404) : json(ok({ latestSeq: 3 })); },
    probeFetch: async () => json([], 200),
    logger: () => {},
    listTenants: () => [{ name: "admin", role: "admin", dataDir: "/data/admin" }],
    loadConfig: async () => configWith({ "emby-a": EMBY }),
    loadRuntime: async () => ({}),
    saveRuntime: async () => {},
    runInTenant: runWithUserContext,
    wait: (ms, signal) => new Promise((resolve) => {
      waits.push(ms);
      if (ms === 30 * 60_000) release = resolve;
      signal.addEventListener("abort", resolve, { once: true });
    }),
    refreshIntervalMs: REFRESH_MS,
    enabled: () => true,
  });
  manager.start();
  await manager.refresh();
  for (let i = 0; i < 200 && !release; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(manager.snapshot()[0].state, FEED_STATES.UNAVAILABLE);
  assert.equal(manager.recheck({ connectionId: "other" }), 0);
  assert.equal(manager.recheck({ tenantKey: "/data/admin", connectionId: "emby-a" }), 1);
  for (let i = 0; i < 200 && manager.snapshot()[0].state !== FEED_STATES.CONNECTED; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(manager.snapshot()[0].state, FEED_STATES.CONNECTED);
  assert.equal(fetches >= 2, true);
  assert.equal(manager.recheck(), 0, "a connected loop is never woken");
  manager.stop();
  await manager.settled();
});

test("Emby configuration page list: Plekt matched by PluginId first, by name only without one", () => {
  const { embyPagesListPlekt, EMBY_PLEKT_PLUGIN_ID } = feed;
  assert.equal(embyPagesListPlekt([{ Name: "Other", PluginId: "1111" }, { DisplayName: "Plekt", PluginId: EMBY_PLEKT_PLUGIN_ID.toUpperCase() }]), true);
  assert.equal(embyPagesListPlekt([{ DisplayName: "Something", PluginId: EMBY_PLEKT_PLUGIN_ID.replaceAll("-", "") }]), true, "the id decides, not the name");
  assert.equal(embyPagesListPlekt([{ DisplayName: "Plekt", PluginId: "2222" }]), false, "another plugin named Plekt is not ours");
  assert.equal(embyPagesListPlekt([{ DisplayName: "Plekt" }]), true, "an entry without PluginId falls back to the name");
  assert.equal(embyPagesListPlekt([{ Name: "Trakt" }]), false);
  assert.equal(embyPagesListPlekt([]), false);
  assert.equal(embyPagesListPlekt({ error: "x" }), null);
});

test("plugin detection: Emby page list, Jellyfin plugin page 200/404, admin flag; errors are unknown", async () => {
  const { detectPluginInstalled, detectServerAdmin, EMBY_PLEKT_PLUGIN_ID } = feed;
  const seen = [];
  const fetcher = (map) => async (url, options) => {
    seen.push({ url, headers: options.headers });
    const answer = map[url];
    if (answer instanceof Error) throw answer;
    return answer || json({}, 404);
  };
  const emby = { provider: "emby", baseUrl: "http://e.test", apiKey: "tok-e", userId: "ue" };
  assert.equal(await detectPluginInstalled(emby, fetcher({ "http://e.test/web/ConfigurationPages": json([{ DisplayName: "Plekt", PluginId: EMBY_PLEKT_PLUGIN_ID }]) })), true);
  assert.equal(seen.at(-1).headers["X-Emby-Token"], "tok-e");
  assert.equal(await detectPluginInstalled(emby, fetcher({ "http://e.test/web/ConfigurationPages": json([{ DisplayName: "Other", PluginId: "x" }]) })), false);
  assert.equal(await detectPluginInstalled(emby, fetcher({})), null, "Emby 404 on the list is unknown");
  assert.equal(await detectPluginInstalled(emby, fetcher({ "http://e.test/web/ConfigurationPages": new Error("down") })), null);

  const jf = { provider: "jellyfin", baseUrl: "http://j.test", apiKey: "tok-j", userId: "uj" };
  assert.equal(await detectPluginInstalled(jf, fetcher({ "http://j.test/web/ConfigurationPage?name=Plekt": new Response("<div></div>", { status: 200 }) })), true);
  assert.match(seen.at(-1).headers.Authorization, /^MediaBrowser .*Token="tok-j"/, "Jellyfin uses the MediaBrowser Authorization header");
  assert.equal(await detectPluginInstalled(jf, fetcher({})), false, "Jellyfin 404 means no Plekt plugin page");
  assert.equal(await detectPluginInstalled(jf, fetcher({ "http://j.test/web/ConfigurationPage?name=Plekt": json({}, 500) })), null);

  assert.equal(await detectServerAdmin(emby, fetcher({ "http://e.test/Users/ue": json({ Policy: { IsAdministrator: false } }) })), false);
  assert.equal(await detectServerAdmin(jf, fetcher({ "http://j.test/Users/uj": json({ Policy: { IsAdministrator: true } }) })), true);
  assert.equal(await detectServerAdmin({ ...jf, userId: "" }, fetcher({ "http://j.test/Users/Me": json({ Policy: { IsAdministrator: false } }) })), false);
  assert.equal(await detectServerAdmin({ ...emby, userId: "" }, fetcher({})), null, "Emby without a user id is unknown");
  assert.equal(await detectServerAdmin(emby, fetcher({})), null);
});

test("a 404 records whether the plugin is installed and rechecks it with the 30-minute retry", async () => {
  const h = harness({
    configs: { "/data/admin": configWith({ "emby-a": EMBY, "jf-b": JF }) },
    scripts: { "emby-a.test": [json({}, 404), json({}, 404)], "jf-b.test": [json({}, 404)] },
    probes: {
      "emby-a.test/web/ConfigurationPages": () => json([{ DisplayName: "Plekt", PluginId: feed.EMBY_PLEKT_PLUGIN_ID }]),
      "emby-a.test/Users/ua": () => json({ Policy: { IsAdministrator: false } }),
    },
  });
  await h.run();
  const feeds = h.store.get("/data/admin").pluginEventFeeds;
  assert.equal(feeds["emby-a"].state, FEED_STATES.UNAVAILABLE);
  assert.equal(feeds["emby-a"].pluginInstalled, true);
  assert.equal(feeds["emby-a"].serverAdmin, false);
  assert.equal(feeds["jf-b"].pluginInstalled, false, "Jellyfin plugin page 404: not installed");
  assert.equal(feeds["jf-b"].serverAdmin, null);
  assert.equal(h.probeCalls.filter((c) => c.key === "emby-a.test/web/ConfigurationPages").length, 2, "asked again at each 30-minute recheck");
  assert.ok(h.probeCalls.some((c) => c.key === "jf-b.test/web/ConfigurationPage?name=Plekt"));
});
