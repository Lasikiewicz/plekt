import test from "node:test";
import assert from "node:assert/strict";
import {
  comparePluginVersions,
  dismissPluginUpdate,
  displayPluginVersion,
  normalizePluginVersion,
  notePluginWebhook,
  pickLatestRelease,
  pluginUpdateStatus,
  resetPluginReleaseCache,
  webhookPluginReport,
  latestPluginRelease,
  recheckInstalledPlugin,
} from "../server/src/utils/pluginUpdates.js";
import { getOnboardingState, saveOnboardingState } from "../server/src/utils/onboardingStore.js";
import { loadRuntimeState, setRuntimeState } from "../server/src/utils/configStore.js";

test("plugin versions normalize and compare across three and four parts", () => {
  assert.equal(normalizePluginVersion("v0.1.1"), "0.1.1.0");
  assert.equal(normalizePluginVersion("0.1.0.10"), "0.1.0.10");
  assert.equal(normalizePluginVersion("beta"), "");
  assert.equal(comparePluginVersions("0.1.1", "0.1.1.0"), 0);
  assert.equal(comparePluginVersions("0.1.0.10", "0.1.1"), -1);
  assert.equal(comparePluginVersions("0.1.2.0", "v0.1.1"), 1);
  assert.equal(displayPluginVersion("0.1.2.0"), "0.1.2");
  assert.equal(displayPluginVersion("0.1.0.10"), "0.1.0.10");
});

test("latest release includes pre-releases and skips drafts", () => {
  const latest = pickLatestRelease([
    { tag_name: "v0.1.0.1", prerelease: true, html_url: "a" },
    { tag_name: "v0.1.3", draft: true, html_url: "draft" },
    { tag_name: "v0.1.2", prerelease: true, html_url: "https://example.test/v0.1.2" },
    { tag_name: "nightly", html_url: "x" },
  ]);
  assert.deepEqual(latest, { version: "0.1.2.0", url: "https://example.test/v0.1.2", prerelease: true });
});

test("plugin reports identify the provider from the event shape", () => {
  assert.deepEqual(webhookPluginReport({ NotificationType: "UserDataSaved", PluginVersion: "0.1.2.0" }), { provider: "jellyfin", version: "0.1.2.0" });
  assert.deepEqual(webhookPluginReport({ Event: "playback.start" }), { provider: "emby", version: "" });
  assert.equal(webhookPluginReport({ event: "media.play" }), null);
  assert.equal(webhookPluginReport(null), null);
});

test("release lookups are cached and failures stay silent", async () => {
  resetPluginReleaseCache();
  let calls = 0;
  const fetchRelease = async () => { calls += 1; return { version: "0.1.2.0", url: "u" }; };
  assert.equal((await latestPluginRelease("emby", { now: 1000, fetchRelease })).version, "0.1.2.0");
  await latestPluginRelease("emby", { now: 2000, fetchRelease });
  assert.equal(calls, 1);
  await latestPluginRelease("emby", { now: 30000, fetchRelease, refresh: true });
  assert.equal(calls, 1, "refresh within a minute reuses the cache");
  await latestPluginRelease("emby", { now: 70000, fetchRelease, refresh: true });
  assert.equal(calls, 2, "refresh after a minute re-checks");
  resetPluginReleaseCache();
  assert.equal(await latestPluginRelease("jellyfin", { now: 1000, fetchRelease: async () => { throw new Error("offline"); } }), null);
  assert.equal(await latestPluginRelease("plex", { now: 1000, fetchRelease }), null);
});

test("notice shows only for plugin-connected providers that are behind, and dismisses per version", async () => {
  resetPluginReleaseCache();
  const original = getOnboardingState();
  const latestRelease = async () => ({ version: "0.1.2.0", url: "https://example.test/release" });
  const connected = () => true;
  try {
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
    saveOnboardingState({ acknowledgements: { ...original.acknowledgements, webhooks: { emby: { method: "plugin" }, jellyfin: { method: "webhook" } } } });
    const now = Date.now();

    await notePluginWebhook({ Event: "item.markplayed" }, now);
    await notePluginWebhook({ NotificationType: "UserDataSaved" }, now);
    let status = await pluginUpdateStatus({ now, latestRelease, connected });
    assert.deepEqual(status.updates, [], "versionless events cannot establish that an update is available");

    const onlyOld = async () => ({ version: "0.1.1.0", url: "u" });
    assert.equal((await pluginUpdateStatus({ now, latestRelease: onlyOld, connected })).updates.length, 0, "a 0.1.1 user is not told to install 0.1.1");

    await notePluginWebhook({ Event: "playback.start", PluginVersion: "0.1.2.0" }, now + 1);
    status = await pluginUpdateStatus({ now, latestRelease, connected });
    assert.equal(status.updates.length, 0);

    await notePluginWebhook({ Event: "playback.start", PluginVersion: "0.1.1.0" }, now + 2);
    assert.equal((await pluginUpdateStatus({ now, latestRelease, connected })).updates[0].installedVersion, "0.1.1");
    assert.equal(await dismissPluginUpdate("emby", "0.1.2"), true);
    assert.equal((await pluginUpdateStatus({ now, latestRelease, connected })).updates[0].dismissed, true);
    const newer = async () => ({ version: "0.1.3.0", url: "u" });
    assert.equal((await pluginUpdateStatus({ now, latestRelease: newer, connected })).updates[0].dismissed, false);
    assert.equal(await dismissPluginUpdate("plex", "1.0"), false);

    await notePluginWebhook({ NotificationType: "UserDataSaved", PluginVersion: "0.1.1.0" }, now + 3);
    assert.deepEqual((await pluginUpdateStatus({ now, latestRelease, connected })).updates.map((u) => u.provider), ["emby", "jellyfin"], "a reported version proves the plugin even when the saved method is webhook or missing");
    assert.deepEqual((await pluginUpdateStatus({ now, latestRelease, connected: () => false })).updates, [], "removed servers cannot produce updates");

    const later = now + 31 * 24 * 60 * 60 * 1000;
    assert.equal((await pluginUpdateStatus({ now: later, latestRelease, connected })).updates.length, 0);
  } finally {
    saveOnboardingState({ acknowledgements: original.acknowledgements });
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
  }
});

test("recheck records the version the server reports and explains failures", async () => {
  const now = Date.now();
  const status = async () => ({ updates: [] });
  const connected = () => true;
  await setRuntimeState({ pluginVersionsSeen: {} });

  const ok = await recheckInstalledPlugin("emby", { now, connected, status, readInstalled: async () => "0.1.2.0" });
  assert.deepEqual(ok, { installedVersion: "0.1.2", updates: [] });
  assert.deepEqual((await loadRuntimeState()).pluginVersionsSeen.emby, { version: "0.1.2.0", seenAt: now });

  assert.match((await recheckInstalledPlugin("emby", { connected: () => false, status })).error, /not connected to Emby/);
  assert.match((await recheckInstalledPlugin("jellyfin", { connected, status, readInstalled: async () => { throw new Error("down"); } })).error, /Could not reach Jellyfin/);
  assert.match((await recheckInstalledPlugin("jellyfin", { connected, status, readInstalled: async () => null })).error, /does not list the Plekt plugin/);
  assert.equal((await recheckInstalledPlugin("plex", { connected, status })).error, "Unknown plugin");
  assert.equal((await loadRuntimeState()).pluginVersionsSeen.jellyfin, undefined);
});

test("status lists the installed plugin version reported by recent events", async () => {
  const now = Date.now();
  await setRuntimeState({ pluginVersionsSeen: { emby: { version: "0.1.2.0", seenAt: now }, jellyfin: { version: "", seenAt: now } } });
  const { installed } = await pluginUpdateStatus({ now, latestRelease: async () => ({ version: "0.1.2.0", url: "u" }) });
  assert.deepEqual(installed, { emby: "0.1.2" });
});

test("a configured legacy server keeps update detection without a connection row", async () => {
  const env = { EMBY_SERVER_URL: "http://legacy-emby.test", EMBY_API_KEY: "test", EMBY_USER_ID: "user" };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const now = Date.now();
  const latestRelease = async () => ({ version: "0.1.3", url: "u" });
  try {
    Object.assign(process.env, env);
    const report = { version: "0.1.2.0", seenAt: now };
    await setRuntimeState({ pluginVersionsSeen: { emby: report, "emby:server-id": report }, pluginUpdateDismissed: {} });
    const { updates, serverPlugins } = await pluginUpdateStatus({ now, latestRelease });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].connectionId, undefined);
    assert.equal(updates[0].installedVersion, "0.1.2");
    assert.equal(serverPlugins["legacy:emby"].version, "0.1.2");
    const eventFeeds = { "legacy:emby": { state: "connected", pluginVersion: "0.1.3.0" } };
    assert.deepEqual((await pluginUpdateStatus({ now, latestRelease, eventFeeds })).updates, []);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
  }
});

test("opening Media Servers refreshes installed plugin versions from connected servers", async () => {
  resetPluginReleaseCache();
  const now = Date.now();
  const latestRelease = async () => ({ version: "0.1.2.0", url: "u" });
  await setRuntimeState({ pluginVersionsSeen: { emby: { version: "0.1.2.0", seenAt: now }, jellyfin: { version: "", seenAt: now } } });
  const asked = [];
  const readInstalled = async (provider) => { asked.push(provider); return "0.1.2.0"; };
  const connected = () => true;
  assert.deepEqual((await pluginUpdateStatus({ now, latestRelease, connected, readInstalled })).installed, { emby: "0.1.2" }, "no lookup without refresh");
  const { installed } = await pluginUpdateStatus({ now, latestRelease, connected, readInstalled, refresh: true });
  assert.deepEqual(asked, ["emby", "jellyfin"], "recorded versions are refreshed too");
  assert.deepEqual(installed, { emby: "0.1.2", jellyfin: "0.1.2" });
  assert.deepEqual((await loadRuntimeState()).pluginVersionsSeen.jellyfin, { version: "0.1.2.0", seenAt: now });

  await setRuntimeState({ pluginVersionsSeen: {} });
  resetPluginReleaseCache();
  asked.length = 0;
  await pluginUpdateStatus({ now, latestRelease, connected: (p) => p === "emby", readInstalled: async (p) => { asked.push(p); return null; }, refresh: true });
  assert.deepEqual(asked, ["emby"], "unconnected providers are not asked");
  assert.deepEqual((await loadRuntimeState()).pluginVersionsSeen, {}, "an unlisted plugin records nothing");
  await pluginUpdateStatus({ now: now + 1000, latestRelease, connected, readInstalled: async (p) => { asked.push(p); return null; }, refresh: true });
  assert.deepEqual(asked, ["emby"], "lookups are throttled per provider");
  await setRuntimeState({ pluginVersionsSeen: {} });
});

test("each update names the Media Servers card it belongs to", async () => {
  resetPluginReleaseCache();
  const original = getOnboardingState();
  const now = Date.now();
  const latestRelease = async () => ({ version: "0.1.2.0", url: "u" });
  const connected = () => true;
  try {
    saveOnboardingState({ acknowledgements: { ...original.acknowledgements, webhooks: {} } });
    await setRuntimeState({ pluginVersionsSeen: {
      "emby:srv-a": { version: "0.1.2.0", seenAt: now },
      "emby:srv-b": { version: "0.1.1.0", seenAt: now },
      jellyfin: { version: "0.1.1.0", seenAt: now },
    }, pluginUpdateDismissed: {} });
    const connections = ({ provider }) => provider === "emby"
      ? [{ id: "conn-a", serverId: "srv-a" }, { id: "conn-b", serverId: "srv-b" }]
      : [{ id: "conn-j", serverId: "" }];
    const status = await pluginUpdateStatus({ now, latestRelease, connected, connections });
    assert.deepEqual(status.updates.map((u) => [u.provider, u.serverId || "", u.connectionId || ""]), [
      ["emby", "srv-b", "conn-b"],
      ["jellyfin", "", "conn-j"],
    ], "a scoped report maps to its connection; an unscoped one to the only server of its platform");
    assert.equal(status.serverPlugins["conn-a"].version, "0.1.2");
    assert.equal(status.serverPlugins["conn-b"].version, "0.1.1");
  } finally {
    saveOnboardingState({ acknowledgements: original.acknowledgements });
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
  }
});

test("shared plugin feeds override stale webhook versions for their own connections", async () => {
  const now = Date.now();
  const connections = ({ provider }) => provider === "emby" ? [
    { id: "owned", serverId: "owned-server" },
    { id: "shared", serverId: "shared-server" },
    { id: "behind", serverId: "behind-server" },
    { id: "starting", serverId: "starting-server" },
    { id: "failed", serverId: "failed-server" },
    { id: "starting-after-error", serverId: "starting-after-error-server" },
    { id: "unknown", serverId: "unknown-server" },
  ] : [];
  const latestRelease = async () => ({ version: "0.1.3", url: "u" });
  const eventFeeds = {
    owned: { state: "webhook" },
    shared: { state: "connected", pluginVersion: "0.1.3.0" },
    behind: { state: "disabled", pluginVersion: "0.1.2.0" },
    starting: { state: "checking", previousState: "connected", pluginVersion: "0.1.2.0" },
    failed: { state: "error", pluginVersion: "0.1.3.0" },
    "starting-after-error": { state: "checking", previousState: "error", pluginVersion: "0.1.3.0" },
    unknown: { state: "connected", pluginVersion: "" },
  };
  const options = { now, connections, connected: (provider) => provider === "emby", latestRelease, eventFeeds };

  try {
    await setRuntimeState({ pluginVersionsSeen: {
      "emby:owned-server": { version: "0.1.3.0", seenAt: now },
      "emby:shared-server": { version: "0.1.2.0", seenAt: now },
      "emby:starting-server": { version: "0.1.2.0", seenAt: now },
      "emby:failed-server": { version: "0.1.2.0", seenAt: now },
      "emby:starting-after-error-server": { version: "0.1.2.0", seenAt: now },
      "emby:unknown-server": { version: "0.1.2.0", seenAt: now },
    }, pluginUpdateDismissed: {} });

    const result = await pluginUpdateStatus(options);
    assert.deepEqual(result.updates.map(({ connectionId, installedVersion }) => [connectionId, installedVersion]), [["behind", "0.1.2"]]);
    assert.equal(result.serverPlugins.shared.version, "0.1.3");
    assert.equal(result.serverPlugins.behind.version, "0.1.2");

    const rechecked = await recheckInstalledPlugin("emby", {
      now,
      connectionId: "shared",
      connectionById: () => ({ serverId: "shared-server", provider: "emby" }),
      readInstalled: async () => ({ forbidden: true }),
      status: (input) => pluginUpdateStatus({ ...input, ...options, readInstalled: async () => ({ forbidden: true }) }),
    });
    assert.equal(rechecked.forbidden, true);
    assert.deepEqual(rechecked.updates, result.updates);
  } finally {
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
    resetPluginReleaseCache();
  }
});

test("a card's Recheck asks only its own server and refuses another platform's connection", async () => {
  const now = Date.now();
  const status = async () => ({ updates: [] });
  const connected = () => true;
  const connections = () => [{ id: "conn-a", serverId: "srv-a" }, { id: "conn-b", serverId: "srv-b" }];
  const connectionById = (id) => ({ "conn-b": { id: "conn-b", provider: "emby", serverId: "srv-b" }, "conn-j": { id: "conn-j", provider: "jellyfin" } })[id] || null;
  await setRuntimeState({ pluginVersionsSeen: {} });
  const asked = [];
  const readInstalled = async (provider, options = {}) => { asked.push(options.connectionId); return "0.1.2.0"; };
  const ok = await recheckInstalledPlugin("emby", { now, connectionId: "conn-b", connected, connections, connectionById, readInstalled, status });
  assert.equal(ok.installedVersion, "0.1.2");
  assert.deepEqual(asked, ["conn-b"]);
  const seen = (await loadRuntimeState()).pluginVersionsSeen;
  assert.deepEqual(seen["emby:srv-b"], { version: "0.1.2.0", seenAt: now });
  assert.equal(seen.emby, undefined, "a second server does not overwrite the platform-wide report");
  assert.match((await recheckInstalledPlugin("emby", { connectionId: "conn-j", connected, connections, connectionById, readInstalled, status })).error, /not connected/);
  assert.match((await recheckInstalledPlugin("emby", { connectionId: "gone", connected, connections, connectionById, readInstalled, status })).error, /not connected/);
  await setRuntimeState({ pluginVersionsSeen: {} });
});


test("refresh clears outdated versions and ignores older aliases for the same server", async () => {
  resetPluginReleaseCache();
  const now = Date.now();
  const connections = ({ provider }) => provider === "emby" ? [{ id: "conn-a", serverId: "srv-a" }] : [];
  const connected = (provider) => provider === "emby";
  const latestRelease = async () => ({ version: "0.1.2.0", url: "u" });
  let calls = 0;
  const readInstalled = async () => { calls += 1; return "0.1.2.0"; };
  try {
    await setRuntimeState({ pluginVersionsSeen: {
      "emby:conn-a": { version: "0.1.1.0", seenAt: now - 1000 },
      "emby:srv-a": { version: "0.1.1.0", seenAt: now - 1000 },
    }, pluginUpdateDismissed: {} });
    assert.equal((await pluginUpdateStatus({ now, connections, connected, latestRelease })).updates.length, 1);
    const status = await pluginUpdateStatus({ now, connections, connected, latestRelease, readInstalled, refresh: true });
    assert.equal(status.updates.length, 0);
    assert.equal(status.serverPlugins["conn-a"].version, "0.1.2");
    await pluginUpdateStatus({ now: now + 1000, connections, connected, latestRelease, readInstalled, refresh: true });
    assert.equal(calls, 1, "installed-version lookups remain throttled");
  } finally {
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
    resetPluginReleaseCache();
  }
});
