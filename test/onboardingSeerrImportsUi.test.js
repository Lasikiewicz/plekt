import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { createOnboardingSections } = await import("../public/modules/onboarding-sections.js");
const { state } = await import("../public/modules/state.js");

function fixture(status = {}, { nonAdmin = false, webhookPluginConfirmed = () => false, serverImportPending = (_key, provider) => provider === "silo" } = {}) {
  const base = {
    trackers: [],
    servers: [],
    connections: [],
    metadata: { tmdbConfigured: false, builtInAvailable: { tvdb: false, fanart: false } },
    seerr: { configured: false },
    onboarding: { acknowledgements: { webhooks: {} }, backgroundImports: { servers: {}, trackers: {}, oneTime: {} } },
    options: {},
    ...status,
  };
  return createOnboardingSections({
    getStatus: () => base,
    getBackupData: () => null,
    MEDIA_SERVERS: ["plex", "emby", "jellyfin", "silo"],
    WATCH_IMPORT_MODES: [],
    isPreClaimSetup: () => false,
    serverImportPending,
    watchlistSyncPending: () => false,
    seasonSourcePending: () => "tmdb",
    setupWatchImportMode: () => "require_review",
    setupFastLocalPacing: () => false,
    setupUpNextSync: () => true,
    setupPlexHistoricalSync: () => true,
    currentStep: () => "imports",
    api: async () => ({}),
    setMessage() {},
    loadBackupSetupData: async () => {},
    isNonAdminView: () => nonAdmin,
    webhookPluginConfirmed,
  });
}

function withSavedConfig(config, run) {
  const previous = state.savedConfig;
  try {
    state.savedConfig = config;
    return run();
  } finally {
    state.savedConfig = previous;
  }
}

const homeConnection = {
  connectionId: "plex-home",
  provider: "plex",
  serverId: "srv-plex",
  serverName: "Home",
  serverOwned: true,
  configured: true,
  status: "connected",
  isPrimary: true,
  baseUrl: "http://127.0.0.1:32400",
};

test("Connections step renders Seerr and the Tautulli live connection for administrators", () => {
  assert.match(fixture().renderConnections(), /<details class="settings-card setup-service-row" data-setup-service-details="seerr">/);
  assert.match(fixture().renderConnections(), /data-setup-service-editor="seerr"/);
  assert.doesNotMatch(fixture().renderConnections(), /data-setup-connect="seerr"/);
  assert.match(fixture({ seerr: { configured: true } }).renderConnections(), /Configured/);
  const admin = fixture().renderConnections();
  assert.match(admin, /setupTautulliLiveHost/, "the borrowed Tautulli live card mounts here");
  assert.match(admin, /Tautulli/);
  assert.doesNotMatch(admin, /—/, "no em dashes");
});

test("Connections step shows Seerr only to non-admin views", () => {
  const user = fixture({}, { nonAdmin: true }).renderConnections();
  assert.match(user, /data-setup-service-editor="seerr"/);
  assert.doesNotMatch(user, /setupTautulliLiveHost/, "no Tautulli connection for non-admin views");
  assert.doesNotMatch(user, /Tautulli/);
});

test("Metadata providers use expandable inline editors", () => {
  const html = fixture().renderMetadata();
  for (const provider of ["tmdb", "tvdb", "fanart", "omdb", "youtube"]) {
    assert.match(html, new RegExp(`data-setup-service-details="${provider}"`));
    assert.match(html, new RegExp(`data-setup-service-editor="${provider}"`));
    assert.doesNotMatch(html, new RegExp(`data-setup-connect="${provider}"`));
  }
});

test("Plugins rows show server icons and end with the status check, leaving the right edge to the shared chevron", () => {
  const html = fixture({ connections: [{ connectionId: "emby-home", provider: "emby", serverName: "Home", tested: true, connected: true }] }).renderWebhooks();
  assert.match(html, /user-card-server-icon/);
  assert.match(html, /data-setup-plugin-status="emby-home"[^>]*>Checking plugin\.\.\.<\/span>\s*<\/span>\s*<\/summary>/);
  assert.doesNotMatch(html, />Setup needed</);
});

test("Plugins step puts each server-specific URL in both the plugin and webhook boxes when a platform has two servers", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { ...previousWindow, location: { ...previousWindow?.location, origin: "http://plekt.test", pathname: "/" } };
  try {
    for (const provider of ["emby", "jellyfin"]) {
      const connections = ["one", "two"].map((name) => ({ connectionId: `${provider}-${name}`, provider, serverName: name, tested: true, connected: true }));
      withSavedConfig({ webhookToken: "tok", connections: Object.fromEntries(connections.map((c) => [c.connectionId, { ...c, configured: true }])) }, () => {
        const html = fixture({ connections }).renderWebhooks();
        for (const { connectionId } of connections) {
          const card = html.split("<details class=\"settings-card setup-webhook-row").find((part) => part.includes(`data-setup-webhook-connection-id="${connectionId}"`));
          const urls = [...card.matchAll(/data-copy="(http[^"]*\/api\/webhook[^"]*)"/g)].map((match) => match[1]);
          assert.equal(urls.length, 2, `${connectionId} has a plugin URL and a webhook URL`);
          for (const url of urls) assert.match(url, new RegExp(`server=${connectionId}$`));
          assert.equal((card.match(/Server-specific webhook URL \(/g) || []).length, 1, "only the webhook box is labelled");
        }
      });
    }
  } finally {
    globalThis.window = previousWindow;
  }
});

test("Media Servers renders each connected server as a collapsible Settings-style card with its own options", () => {
  withSavedConfig({ connections: { "plex-home": homeConnection } }, () => {
    const html = fixture({
      connections: [{ connectionId: "plex-home", provider: "plex", serverName: "Home", tested: true, connected: true }],
      servers: [{ provider: "plex", tested: true, connected: true, serverName: "Home" }],
    }).renderServers();
    assert.match(html, /<details class="user-card-details" data-server-details="plex-home">/, "a collapsible card per server");
    assert.match(html, /media-server-card/, "the Settings card class");
    assert.match(html, /data-server-editor-host/, "the Settings editor mounts inside the card");
    assert.match(html, /data-setup-import-toggle="plex-home"/, "a tested server offers its watched-status import");
    assert.match(html, /data-setup-connect="emby"/, "untested providers can still be set up");
    assert.doesNotMatch(html, /data-setup-watchlist-toggle/, "watchlist sync lives in the server editor");
    assert.doesNotMatch(html, /Refresh library metadata/, "the Plex note lives on the Plugins step");
  });
});

test("Media Servers with no connection offers a setup button per provider", () => {
  withSavedConfig({ connections: {} }, () => {
    const html = fixture().renderServers();
    assert.match(html, /setup-step-intro--nowrap">Connect and test each server/);
    assert.doesNotMatch(html, /No media server is connected yet/);
    assert.match(html, /Set up Plex/);
    assert.match(html, /Set up Emby/);
    assert.match(html, /Set up Jellyfin/);
    assert.match(html, /Set up Silo/);
    assert.doesNotMatch(html, /data-server-details=/);
  });
});

test("media server imports with Manual Watch items pause on Needs review until deferred or cleared", () => {
  const emby = { connectionId: "emby-1", provider: "emby", serverName: "Lounge", tested: true, connected: true };
  const completeWithReview = {
    enabled: true,
    status: "complete",
    counts: { scanned: 533, imported: 0, existing: 0, duplicates: 0, review: 511, skipped: 22, errors: 0, processed: 533, total: 533 },
  };

  function reviewFixture(onboarding) {
    return createOnboardingSections({
      getStatus: () => ({
        trackers: [],
        servers: [],
        connections: [emby],
        metadata: { tmdbConfigured: false, builtInAvailable: { tvdb: false, fanart: false } },
        seerr: { configured: false },
        onboarding,
        options: {},
      }),
      getBackupData: () => null,
      MEDIA_SERVERS: ["plex", "emby", "jellyfin", "silo"],
      WATCH_IMPORT_MODES: [],
      isPreClaimSetup: () => false,
      serverImportPending: (key) => key === emby.connectionId,
      watchlistSyncPending: () => false,
      seasonSourcePending: () => "tmdb",
      setupWatchImportMode: () => "require_review",
      setupFastLocalPacing: () => false,
      setupUpNextSync: () => true,
      setupPlexHistoricalSync: () => true,
      currentStep: () => "imports",
      api: async () => ({}),
      setMessage() {},
      loadBackupSetupData: async () => {},
      isNonAdminView: () => false,
      webhookPluginConfirmed: () => false,
    });
  }

  withSavedConfig({ connections: { [emby.connectionId]: { ...emby, configured: true } } }, () => {
    const needsReview = reviewFixture({
      acknowledgements: { webhooks: {} },
      backgroundImports: { servers: { [emby.connectionId]: completeWithReview }, trackers: {}, oneTime: {} },
      pendingManualWatchReviewsByConnection: { [emby.connectionId]: 511 },
    });
    const html = needsReview.renderImports();
    assert.match(html, /Needs review/);
    assert.match(html, /Review 511 watches/);
    assert.match(html, /data-setup-manual-watch-review="emby-1"/);
    assert.match(html, /data-setup-manual-watch-defer="emby-1"/);
    assert.doesNotMatch(html, /is-indeterminate/);
    assert.equal(needsReview.importsSettled(), false);

    const deferred = reviewFixture({
      acknowledgements: { webhooks: {}, manualWatchReviewDeferred: { [emby.connectionId]: true } },
      backgroundImports: { servers: { [emby.connectionId]: completeWithReview }, trackers: {}, oneTime: {} },
      pendingManualWatchReviewsByConnection: { [emby.connectionId]: 511 },
    });
    assert.match(deferred.renderImports(), /badge-success">Complete</);
    assert.match(deferred.renderImports(), /511 still pending/);
    assert.match(deferred.renderImports(), /Review 511/);
    assert.equal(deferred.importsSettled(), true);

    const cleared = reviewFixture({
      acknowledgements: { webhooks: {} },
      backgroundImports: { servers: { [emby.connectionId]: completeWithReview }, trackers: {}, oneTime: {} },
      pendingManualWatchReviewsByConnection: { [emby.connectionId]: 0 },
    });
    const clearedHtml = cleared.renderImports();
    assert.match(clearedHtml, /badge-success">Complete</, "empty live queue must not offer a dead-end Review");
    assert.doesNotMatch(clearedHtml, /for review/, "empty queue must not keep saying for review");
    assert.doesNotMatch(clearedHtml, /Review 511/);
    assert.doesNotMatch(clearedHtml, /still pending/);
    assert.equal(cleared.importsSettled(), true);

    const unknownLive = reviewFixture({
      acknowledgements: { webhooks: {} },
      backgroundImports: { servers: { [emby.connectionId]: completeWithReview }, trackers: {}, oneTime: {} },
      pendingManualWatchReviewsByConnection: {},
    });
    assert.match(unknownLive.renderImports(), /Needs review/, "missing live key falls back to snapshot");
    assert.equal(unknownLive.importsSettled(), false);
  });
});

test("Silo onboarding auto-imports like other servers and skips mandatory plugin setup", () => {
  const silo = { connectionId: "silo-profile-a", provider: "silo", serverName: "Alex", remoteUsername: "alex", tested: true, connected: true };
  withSavedConfig({ connections: { [silo.connectionId]: { ...silo, configured: true } } }, () => {
    const servers = fixture({ connections: [silo] }).renderServers();
    assert.match(servers, /Add another Silo server/);
    assert.match(servers, /Only ambiguous matches pause for review/);
    assert.doesNotMatch(servers, /Silo does not auto-import/);
    assert.match(servers, /data-setup-import-toggle="silo-profile-a" data-setup-import-provider="silo" checked/);
    const imports = fixture({ connections: [silo] }).renderImports();
    assert.match(imports, /data-setup-silo-import-connection="silo-profile-a"/);
    assert.match(imports, />Selected</);
    assert.match(imports, /Starting\./);
    assert.doesNotMatch(imports, /Preview and import history/);
    assert.match(imports, /src="\/icons\/silo\.svg/);
    assert.doesNotMatch(imports, /data-setup-import-retry/);
    assert.match(fixture({ connections: [silo] }).renderWebhooks(), /Silo needs no inbound plugin.*verify outbound writeback/);
    assert.match(fixture({ connections: [silo] }).renderReview(true), /Silo/);

    const completed = fixture({
      connections: [silo],
      onboarding: {
        backgroundImports: {
          servers: {},
          trackers: {},
          oneTime: { a: { source: "silo", enabled: true, status: "complete", itemCount: 503, connectionId: "silo-profile-a" } },
        },
      },
    }).renderImports();
    assert.match(completed, /badge-success">Complete</);
    assert.match(completed, /503 items imported/);
    assert.match(completed, /Import again/);
    assert.equal([...completed.matchAll(/data-setup-silo-import-connection="/g)].length, 1, "complete status replaces the separate preview row");
    assert.doesNotMatch(completed, />Silo history</);

    const needsReview = fixture({
      connections: [silo],
      onboarding: {
        backgroundImports: {
          servers: {},
          trackers: {},
          oneTime: {
            a: {
              source: "silo",
              enabled: true,
              status: "preview_required",
              connectionId: "silo-profile-a",
              jobId: "job-1",
              reviewCount: 2,
            },
          },
        },
      },
    });
    const needsReviewHtml = needsReview.renderImports();
    assert.match(needsReviewHtml, /Needs review/);
    assert.match(needsReviewHtml, /Review 2 watches/);
    assert.match(needsReviewHtml, /data-setup-silo-resume-job="job-1"/);
    assert.doesNotMatch(needsReviewHtml, /is-indeterminate/, "Needs review must not look like it is still scanning");
    assert.equal(needsReview.importsSettled(), false);

    const importing = fixture({
      connections: [silo],
      onboarding: {
        backgroundImports: {
          servers: {},
          trackers: {},
          oneTime: {
            a: {
              source: "silo",
              enabled: true,
              status: "importing",
              connectionId: "silo-profile-a",
              progress: {
                phase: "importing",
                done: 40,
                total: 200,
                startedAt: Date.now() - 60_000,
              },
            },
          },
        },
      },
    }).renderImports();
    assert.match(importing, /40 of 200 watches imported/);
    assert.match(importing, /about .* left/);
  });
});

test("onboarding holds Continue until tested servers have libraries and hides the app-wide banner", async () => {
  const fs = await import("node:fs");
  const onboarding = fs.readFileSync(new URL("../public/modules/onboarding.js", import.meta.url), "utf8");
  assert.doesNotMatch(onboarding, /renderLibraryMonitoringPanels\(\)/, "the editor's libraries checklist mounts with its card");
  assert.match(onboarding, /if \(serversMissingLibraries\(\)\.length\) return;/);
  assert.match(onboarding, /data-setup-action="continue" disabled/);
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.page-shell\[data-active-view="setup"\] #librarySelectionBanner \{\s*display: none;/);
  const servers = fs.readFileSync(new URL("../public/modules/settings-servers.js", import.meta.url), "utf8");
  assert.match(servers, /libHost\.setAttribute\("data-library-monitoring-select-all", ""\)/, "the wizard's editor offers Select all");
  assert.doesNotMatch(servers, /libHost\.setAttribute\("data-library-monitoring-autosave"/, "several libraries are ticked, then saved once");
  assert.match(servers, /if \(!onboarding\) mountServerPluginSection\(overlay\);/, "the wizard's editor leaves out the plugin section");
});

test("Import & sync hosts One-time imports for Tautulli and Netflix, without the live connection", () => {
  const html = fixture().renderImports();
  assert.doesNotMatch(html, /setupTautulliLiveHost/, "the live connection now lives on the Connections step");
  assert.match(html, /setupOneTimeImportsHost/);
  assert.match(html, /One-time imports/);
  assert.doesNotMatch(html, /One Time Imports/);
  assert.match(html, /Tautulli or Netflix/);
  assert.match(html, /Import selected watch history\. Optional one-time and Silo imports are below\./);
  assert.match(html, /Optional\. Copy past completed plays from Tautulli or Netflix viewing activity once\. Skip either if you do not use them\./);
  assert.doesNotMatch(html, /—/, "no em dashes");
  assert.match(html, /nothing is sent to your apps yet\. When every import is in, Continue starts adding missing watches/);
  assert.doesNotMatch(html, /setup-one-time-imports--netflix-only/);
});

test("Import & sync shows Tautulli to administrators and only Netflix to non-admin views", async () => {
  const admin = fixture().renderImports();
  assert.match(admin, /Tautulli/);
  const user = fixture({}, { nonAdmin: true }).renderImports();
  assert.doesNotMatch(user, /Tautulli/);
  assert.match(user, /setup-one-time-imports--netflix-only/);
  assert.match(user, /Netflix import/);
  assert.match(user, /Continue moves on to the next step\. New plays sync automatically to your connected apps\./);
  assert.doesNotMatch(user, /Continue starts adding missing watches/);
  assert.doesNotMatch(user, /—/, "no em dashes");
  assert.match(user, /setupOneTimeImportsHost/, "the borrowed Netflix importer still mounts");
  assert.doesNotMatch(user, /setupTautulliLiveHost/, "no Tautulli connection for non-admin views");

  // The borrowed Settings cards are hidden by one rule shared with Settings >
  // One-time imports, for a user's sign-in and the administrator's Open view.
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const hideRule = css.match(/([^{}]*)\{ display: none !important; \}/g)?.find((rule) => rule.includes("#tautulliImportDetails")) || "";
  assert.match(hideRule, /html\.non-admin-user #tautulliImportDetails/);
  assert.match(hideRule, /html\.non-admin-user \.one-time-imports-row \.tautulli-help-item/);
  assert.match(hideRule, /html\.non-admin-user #tautulli-live/);
  assert.match(hideRule, /html\.non-admin-user #tautulliLiveDetails/);
  assert.doesNotMatch(css, /html\.admin-session[^{]*#tautulliImportDetails/);
  const auth = fs.readFileSync(new URL("../public/modules/auth.js", import.meta.url), "utf8");
  assert.match(auth, /const isNonAdminUser = data\.role === "user" \|\| isAdminOnNonAdminTenant;/);
  assert.match(auth, /classList\.toggle\("non-admin-user", isNonAdminUser\)/);
  const onboarding = fs.readFileSync(new URL("../public/modules/onboarding.js", import.meta.url), "utf8");
  assert.match(onboarding, /classList\.contains\("non-admin-user"\)/);
});

test("One-time imports copy is not held to the 75ch reading measure", async () => {
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.setup-one-time-imports \.setup-options-heading p \{ max-width: none; \}/);
});

test("review summarizes Seerr when configured or skipped", () => {
  assert.match(fixture().renderReview(false), /Seerr/);
  assert.match(fixture().renderReview(false), /Not configured/);
  assert.match(fixture({ seerr: { configured: true } }).renderReview(true), /Media requests from detail pages/);
});

test("review Updates treats a live Emby/Jellyfin plugin as ready without a separate ack", () => {
  const emby = { connectionId: "emby-home", provider: "emby", serverName: "Emby", tested: true, connected: true };
  const jellyfin = { connectionId: "jf-home", provider: "jellyfin", serverName: "Jellyfin", tested: true, connected: true };
  const status = { connections: [emby, jellyfin] };
  const pending = fixture(status).renderReview(true);
  assert.match(pending, /Setup pending/);
  assert.match(pending, /An Emby or Jellyfin webhook still needs confirmation/);
  const ready = fixture(status, {
    webhookPluginConfirmed: (id) => id === "emby-home" || id === "jf-home",
  }).renderReview(true);
  assert.match(ready, />Ready</);
  assert.match(ready, /Plex automatic updates and configured server webhooks are ready/);
  assert.doesNotMatch(ready, /Setup pending/);
});

const siloProfile = { connectionId: "silo-profile-a", provider: "silo", serverName: "Alex", tested: true, connected: true };
const siloImport = (entry) => ({ connections: [siloProfile], onboarding: { acknowledgements: { webhooks: {} }, backgroundImports: { servers: {}, trackers: {}, oneTime: entry ? { a: { source: "silo", enabled: true, connectionId: "silo-profile-a", ...entry } } : {} } } });

test("an unticked Silo import, as under Start fresh, never starts and does not hold Continue", () => {
  const off = fixture(siloImport(null), { serverImportPending: () => false });
  assert.equal(off.siloImportNeedsStart(siloProfile), false);
  assert.equal(off.importsSettled(), true);
  assert.match(off.renderImports(), /Not requested/);
  const on = fixture(siloImport(null));
  assert.equal(on.siloImportNeedsStart(siloProfile), true);
  assert.equal(on.importsSettled(), false);
});

test("a Silo import refused for having no library waits for Retry instead of restarting itself", () => {
  const refused = fixture(siloImport({ status: "failed", code: "SILO_NO_LIBRARIES", error: "No Silo library is selected." }));
  assert.equal(refused.siloImportNeedsStart(siloProfile), false);
  assert.equal(refused.importsSettled(), false);
  assert.match(refused.renderImports(), /No Silo library is selected\..*data-setup-silo-retry/);
  assert.equal(fixture(siloImport({ status: "failed", error: "timeout" })).siloImportNeedsStart(siloProfile), true);
});

test("a non-admin view can review or skip the Silo import that holds its Continue", () => {
  const user = fixture(siloImport({ status: "preview_required", jobId: "job-1", reviewCount: 2 }), { nonAdmin: true });
  assert.equal(user.importsSettled(), false);
  const html = user.renderImports();
  assert.match(html, /data-setup-silo-history-import="silo-profile-a"/);
  assert.match(html, /data-setup-one-time-skip="silo"/);
});
