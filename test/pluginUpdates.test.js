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
  try {
    await setRuntimeState({ pluginVersionsSeen: {}, pluginUpdateDismissed: {} });
    saveOnboardingState({ acknowledgements: { ...original.acknowledgements, webhooks: { emby: { method: "plugin" }, jellyfin: { method: "webhook" } } } });
    const now = Date.now();

    await notePluginWebhook({ Event: "item.markplayed" }, now);
    await notePluginWebhook({ NotificationType: "UserDataSaved" }, now);
    let status = await pluginUpdateStatus({ now, latestRelease });
    assert.deepEqual(status.updates.map((u) => [u.provider, u.title, u.installedVersion, u.latestVersion, u.dismissed]), [
      ["emby", "Emby Plugin Update Available", null, "0.1.2", false],
    ]);

    const onlyOld = async () => ({ version: "0.1.1.0", url: "u" });
    assert.equal((await pluginUpdateStatus({ now, latestRelease: onlyOld })).updates.length, 0, "a 0.1.1 user is not told to install 0.1.1");

    await notePluginWebhook({ Event: "playback.start", PluginVersion: "0.1.2.0" }, now + 1);
    status = await pluginUpdateStatus({ now, latestRelease });
    assert.equal(status.updates.length, 0);

    await notePluginWebhook({ Event: "playback.start", PluginVersion: "0.1.1.0" }, now + 2);
    assert.equal((await pluginUpdateStatus({ now, latestRelease })).updates[0].installedVersion, "0.1.1");
    assert.equal(await dismissPluginUpdate("emby", "0.1.2"), true);
    assert.equal((await pluginUpdateStatus({ now, latestRelease })).updates[0].dismissed, true);
    const newer = async () => ({ version: "0.1.3.0", url: "u" });
    assert.equal((await pluginUpdateStatus({ now, latestRelease: newer })).updates[0].dismissed, false);
    assert.equal(await dismissPluginUpdate("plex", "1.0"), false);

    await notePluginWebhook({ NotificationType: "UserDataSaved", PluginVersion: "0.1.1.0" }, now + 3);
    assert.deepEqual((await pluginUpdateStatus({ now, latestRelease })).updates.map((u) => u.provider), ["emby", "jellyfin"], "a reported version proves the plugin even when the saved method is webhook or missing");

    const later = now + 31 * 24 * 60 * 60 * 1000;
    assert.equal((await pluginUpdateStatus({ now: later, latestRelease })).updates.length, 0);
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

test("opening Settings > Webhooks reads a missing plugin version from the connected server", async () => {
  resetPluginReleaseCache();
  const now = Date.now();
  const latestRelease = async () => ({ version: "0.1.2.0", url: "u" });
  await setRuntimeState({ pluginVersionsSeen: { emby: { version: "0.1.2.0", seenAt: now }, jellyfin: { version: "", seenAt: now } } });
  const asked = [];
  const readInstalled = async (provider) => { asked.push(provider); return "0.1.2.0"; };
  const connected = () => true;
  assert.deepEqual((await pluginUpdateStatus({ now, latestRelease, connected, readInstalled })).installed, { emby: "0.1.2" }, "no lookup without refresh");
  const { installed } = await pluginUpdateStatus({ now, latestRelease, connected, readInstalled, refresh: true });
  assert.deepEqual(asked, ["jellyfin"], "only the provider without a version is asked");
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
