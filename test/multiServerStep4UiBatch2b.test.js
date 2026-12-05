import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { state } = await import("../public/modules/state.js");
const { renderStatsPlatformRows } = await import("../public/modules/stats.js");
const { renderSyncHealthMarkup } = await import("../public/modules/tools-health.js");
const { createOnboardingSections } = await import("../public/modules/onboarding-sections.js");

function makeMultiConfig() {
  return {
    connections: {
      "plex-home": {
        connectionId: "plex-home",
        provider: "plex",
        serverId: "srv-home",
        serverName: "Home Plex",
        serverOwned: true,
        configured: true,
        status: "connected",
        isPrimary: true,
        baseUrl: "http://127.0.0.1:32400",
      },
      "plex-studio": {
        connectionId: "plex-studio",
        provider: "plex",
        serverId: "srv-studio",
        serverName: "Studio Plex",
        serverOwned: false,
        configured: true,
        status: "connected",
        isPrimary: false,
        baseUrl: "https://studio.plex.example:32400",
      },
      "emby-home": {
        connectionId: "emby-home",
        provider: "emby",
        serverId: "srv-emby",
        serverName: "Living Room Emby",
        serverOwned: true,
        configured: true,
        status: "connected",
        isPrimary: true,
        baseUrl: "http://127.0.0.1:8096",
      },
    },
  };
}

test("stats renderStatsPlatformRows keeps single-server output unchanged and disambiguates multi-server serverBreakdown", () => {
  const prevConfig = state.savedConfig;
  try {
    state.savedConfig = {
      connections: {
        "plex-home": makeMultiConfig().connections["plex-home"],
        "emby-home": makeMultiConfig().connections["emby-home"],
      },
    };
    const singleEl = { innerHTML: "" };
    renderStatsPlatformRows(singleEl, [
      { source: "plex", count: 12 },
      { source: "emby", count: 4 },
    ]);
    assert.match(singleEl.innerHTML, /<b>Plex<\/b>/);
    assert.match(singleEl.innerHTML, /<b>Emby<\/b>/);
    assert.doesNotMatch(singleEl.innerHTML, /Home Plex/);

    state.savedConfig = makeMultiConfig();
    const multiEl = { innerHTML: "" };
    renderStatsPlatformRows(multiEl, [
      { connectionId: "plex-home", serverId: "srv-home", serverName: "Home Plex", provider: "plex", count: 12, runtimeMinutes: 1400 },
      { connectionId: "plex-studio", serverId: "srv-studio", serverName: "Studio Plex", provider: "plex", count: 5, runtimeMinutes: 600 },
      { connectionId: "emby-home", serverId: "srv-emby", serverName: "Living Room Emby", provider: "emby", count: 4, runtimeMinutes: 420 },
    ]);
    assert.match(multiEl.innerHTML, /Home Plex/);
    assert.match(multiEl.innerHTML, /Studio Plex/);
    assert.match(multiEl.innerHTML, />Emby<\/b>/);
    assert.match(multiEl.innerHTML, /Plex · Home Plex \(Owned\) · 1400 min/);
    assert.match(multiEl.innerHTML, /Plex · Studio Plex \(Shared\) · 600 min/);
  } finally {
    state.savedConfig = prevConfig;
  }
});

test("tools-health renders server-named outbound destinations and per-connection matchFailures", () => {
  const config = makeMultiConfig();
  const html = renderSyncHealthMarkup({
    counts: { watchHistoryRows: { value: 100, status: "normal" } },
    outbound: {
      destinations: [
        { host: "127.0.0.1:32400", requests: 18, throttled: 0, cooldowns: 0 },
        { host: "studio.plex.example:32400", requests: 6, throttled: 1, cooldowns: 1 },
        { host: "127.0.0.1:8096", requests: 4, throttled: 0, cooldowns: 0 },
      ],
    },
    matchFailures: {
      connections: [
        {
          connectionId: "plex-studio",
          provider: "plex",
          serverId: "srv-studio",
          serverName: "Studio Plex",
          rowCount: 3,
          uniqueMediaCount: 2,
          movies: 1,
          episodes: 1,
          samples: [{ title: "Lost Signal" }],
        },
        {
          connectionId: "emby-home",
          provider: "emby",
          serverId: "srv-emby",
          serverName: "Living Room Emby",
          rowCount: 1,
          uniqueMediaCount: 1,
          movies: 1,
          episodes: 0,
          samples: [],
        },
      ],
    },
    recommendations: [],
  }, config);

  assert.match(html, />Home Plex<\/b>/);
  assert.match(html, />Studio Plex<\/b>/);
  assert.match(html, />Emby<\/b>/);
  assert.match(html, /Unmatched sync items/);
  assert.match(html, /3 rows · 2 titles \(1 movies, 1 episodes\)/);
  assert.match(html, /Plex · Studio Plex \(Shared\) — e\.g\. Lost Signal/);
});

test("onboarding sections render 3 starter cards, multi-server sub-rows, + Add another server, and per-server Webhooks/Imports/Review", () => {
  const prevConfig = state.savedConfig;
  try {
    state.savedConfig = makeMultiConfig();
    const status = {
      trackers: [],
      servers: [
        { provider: "plex", connected: true, tested: true, serverName: "Home Plex", baseUrl: "http://127.0.0.1:32400" },
        { provider: "emby", connected: true, tested: true, serverName: "Living Room Emby", baseUrl: "http://127.0.0.1:8096" },
        { provider: "jellyfin", connected: false, tested: false, serverName: "" },
      ],
      connections: [
        { connectionId: "plex-home", provider: "plex", serverId: "srv-home", serverName: "Home Plex", serverOwned: true, connected: true, status: "connected", baseUrl: "http://127.0.0.1:32400", remoteUsername: "alice", tested: true },
        { connectionId: "plex-studio", provider: "plex", serverId: "srv-studio", serverName: "Studio Plex", serverOwned: false, connected: true, status: "connected", baseUrl: "https://studio.plex.example:32400", remoteUsername: "bob", tested: true },
        { connectionId: "emby-home", provider: "emby", serverId: "srv-emby", serverName: "Living Room Emby", serverOwned: true, connected: true, status: "connected", baseUrl: "http://127.0.0.1:8096", remoteUsername: "carol", tested: true },
      ],
      metadata: { tmdbConfigured: true, builtInAvailable: { tvdb: true, fanart: true } },
      seerr: { configured: false },
      onboarding: {
        acknowledgements: { webhooks: { emby: { method: "plugin" } } },
        backgroundImports: { servers: {}, trackers: {} },
      },
      options: {},
    };
    const sections = createOnboardingSections({
      getStatus: () => status,
      getBackupData: () => null,
      MEDIA_SERVERS: ["plex", "emby", "jellyfin"],
      WATCH_IMPORT_MODES: [{ value: "review", label: "Require review" }],
      isPreClaimSetup: () => false,
      serverImportPending: () => true,
      watchlistSyncPending: () => true,
      seasonSourcePending: () => "tvdb",
      setupWatchImportMode: () => "review",
      setupFastLocalPacing: () => false,
      setupUpNextSync: () => true,
      setupPlexHistoricalSync: () => true,
      currentStep: () => "servers",
      api: async () => ({}),
      setMessage() {},
      loadBackupSetupData: async () => {},
      isNonAdminView: () => false,
    });

    const serversHtml = sections.renderServers();
    assert.equal((serversHtml.match(/data-setup-server="/g) || []).length, 3, "one collapsible card per connected server");
    assert.match(serversHtml, /Home Plex/);
    assert.match(serversHtml, /Studio Plex/);
    assert.doesNotMatch(serversHtml, /\+ Add another Plex server/, "Plex takes one server per account");
    assert.match(serversHtml, /\+ Add another Emby server/);
    assert.match(serversHtml, /<details class="user-card-details" data-server-details="plex-home">/);
    assert.match(serversHtml, /<details class="user-card-details" data-server-details="plex-studio">/);
    assert.doesNotMatch(serversHtml, /data-library-monitoring-connection=/, "libraries live in each card's editor now");
    assert.match(serversHtml, /data-setup-import-toggle="plex-home"/);
    assert.match(serversHtml, /data-setup-import-toggle="plex-studio"/);

    const webhooksHtml = sections.renderWebhooks();
    assert.match(webhooksHtml, /data-setup-webhook-connection-id="plex-home"/);
    assert.match(webhooksHtml, /data-setup-webhook-connection-id="plex-studio"/);

    const importsHtml = sections.renderImports();
    assert.match(importsHtml, /data-setup-connection-id="plex-home"/);
    assert.match(importsHtml, /data-setup-connection-id="plex-studio"/);
    assert.match(importsHtml, /data-setup-connection-id="emby-home"/);

    const reviewHtml = sections.renderReview(true);
    assert.match(reviewHtml, /3 connected/);
    assert.match(reviewHtml, /Home Plex, Studio Plex, Emby/);
  } finally {
    state.savedConfig = prevConfig;
  }
});
