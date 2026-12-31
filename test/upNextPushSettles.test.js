import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-up-next-settles-");

const { bumpDataVersion, db, getDataVersion, getUpNextVersion } = await import("../server/src/db.js");
const { loadMediaConfig, loadRuntimeState, saveMediaConfig, saveProviderLibraryMonitoring, setRuntimeState } = await import("../server/src/utils/configStore.js");
const { getUpNextFeedSourceVersion, completeUpNextProviderFeed, listActiveUpNextProviderItems, startUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
const { requestDueUpNextRetry, runAutomaticUpNextSync } = await import("../server/src/utils/upNextAutoSync.js");
const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
const { refreshUpNextProviderFeeds, syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { readNativeRailSnapshot, verifyProviderRail } = await import("../server/src/utils/upNextRailVerify.js");
const { previewUpNextMirror, upNextMirrorOrderShown, validateUpNextMirrorEnable } = await import("../server/src/utils/upNextMirror.js");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function stubFetch(t, handler) {
  const original = { fetch: globalThis.fetch, error: console.error, warn: console.warn, log: console.log };
  globalThis.fetch = async (input, options = {}) => handler(new URL(String(input)), String(options.method || "GET").toUpperCase());
  Object.assign(console, { error: () => {}, warn: () => {}, log: () => {} });
  t.after(() => { globalThis.fetch = original.fetch; Object.assign(console, { error: original.error, warn: original.warn, log: original.log }); });
}
function skewClock(t) {
  const realNow = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, "now", () => realNow() + skew);
  return (ms) => { skew += ms; };
}

test("a part-watched episode of a show without watch history is one card with the server's own item", async () => {
  const projection = await buildUpNextProjection({
    now: Date.parse("2026-12-30T12:00:00.000Z"),
    localFallback: false,
    shows: [],
    playstateRows: [],
    progressRows: [{
      media_key: "episode:1:3:tmdb:7771", media_type: "episode", title: "Never Seen - S01E03", tmdb_id: "7771",
      season: 1, episode: 3, position_ms: 300_000, duration_ms: 1_800_000, progress: 16.7, updated_at: 500, source: "emby",
    }],
    providerItems: [{
      provider: "emby", feed_kind: "resume", provider_item_id: "9001", media_type: "episode", title: "Three", show_title: "Never Seen",
      season: 1, episode: 3, show_ids: { tmdb: "7771" }, position_ms: 300_000, duration_ms: 1_800_000, updated_at: 500,
    }],
  });
  assert.equal(projection.items.length, 1);
  assert.equal(projection.items[0].show_tmdb_id, "7771");
  assert.deepEqual(projection.items[0].provider_items, { emby: ["9001"] });
});

test("a written resume position is verified by the item the server wrote", () => {
  const progress = [{ id: "x", title: "Never Seen - S01E03", status: "success", position_ms: 300_000, targetStates: [{ target: "emby", status: "success", itemId: "9001", itemIds: ["9001"] }] }];
  const readback = { status: "succeeded", items: [
    { provider_item_id: "9001", canonical_key: "episode|series:tmdb:7771|s:1|e:3", media_type: "episode", position_ms: 300_000, provider_items: { emby: ["9001"] } },
  ] };
  verifyProviderRail({ provider: "emby", readback, rail: { provider: "emby", status: "skipped", results: [] }, progress });
  assert.equal(progress[0].targetStates[0].verification.status, "verified");
});

function writeCache(items) {
  fs.writeFileSync(path.join(dataDir, "up-next-cache.json"), JSON.stringify({
    version: 9, builtAt: Date.now(), sourceVersion: getUpNextFeedSourceVersion(), historyVersion: getDataVersion(), upNextVersion: getUpNextVersion(), items, sourceStatus: [],
  }));
}

test("a push that never settles is limited, also when the queue differs every time", async (t) => {
  const advance = skewClock(t);
  let requests = 0;
  stubFetch(t, (url) => {
    requests += 1;
    // The push's own echo: a new version of the data while the push runs. One Jellyfin feed keeps failing.
    bumpDataVersion("echo of the push");
    return url.pathname === "/Shows/NextUp" ? json({}, 500) : json({ Items: [] });
  });
  await saveMediaConfig({ jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "k", userId: "u", serverId: "settle-jf" } });
  saveProviderLibraryMonitoring("jellyfin", { serverId: "settle-jf", selectedIds: ["lib"] });
  await setRuntimeState({ upNextAutoSyncFingerprint: null, upNextAutoSyncRetry: null, upNextAutoSyncUnsettled: null });
  let n = 0;
  const run = async () => {
    n += 1;
    writeCache([{ id: `movie:${n}`, media_key: `movie:${n}`, media_type: "movie", title: `Queue ${n}`, poster_url: "/posters/x.jpg", provider_items: {} }]);
    const before = requests;
    const result = await runAutomaticUpNextSync();
    return { status: result.status, contacted: requests > before };
  };
  const runs = [];
  for (let i = 0; i < 8; i += 1) runs.push(await run());
  assert.deepEqual(runs.map((entry) => entry.contacted), [true, true, true, false, false, false, false, false]);
  assert.equal(runs.at(-1).status, "retry_pending");

  // What waited is pushed by itself once the wait is over, and the wait grows to at most five minutes.
  assert.equal(await requestDueUpNextRetry(), null);
  const delays = [];
  for (let i = 0; i < 5; i += 1) {
    const { nextAt } = (await loadRuntimeState()).upNextAutoSyncUnsettled;
    delays.push(Math.round((nextAt - Date.now()) / 60_000));
    advance(nextAt - Date.now() + 1);
    if (i === 0) {
      db.prepare("DELETE FROM background_jobs").run();
      assert.equal((await requestDueUpNextRetry())?.queued, true);
    }
    assert.equal((await run()).contacted, true);
    assert.equal((await run()).contacted, false);
  }
  assert.deepEqual(delays, [1, 2, 4, 5, 5]);
});

test("reading a rail again after a push keeps when each item was first seen", async (t) => {
  const advance = skewClock(t);
  stubFetch(t, (url) => {
    if (/Items\/Resume/.test(url.pathname)) {
      return json({ TotalRecordCount: 1, Items: [{ Id: "e-1", Type: "Episode", Name: "One", SeriesId: "series-1", SeriesName: "Grace", ParentIndexNumber: 1, IndexNumber: 1, UserData: { PlaybackPositionTicks: 0 } }] });
    }
    if (/Items\/series-1/.test(url.pathname)) return json({ Id: "series-1", Type: "Series", Name: "Grace", ProviderIds: { Tmdb: "5551" } });
    return json({ Items: [] });
  });
  await saveMediaConfig({ emby: { baseUrl: "http://emby.test", apiKey: "k", userId: "u" }, jellyfin: { disabled: true } });
  const config = await loadMediaConfig();
  config.emby = { ...config.emby, libraryMonitoringEnforced: false, monitoredLibraryIds: null };
  await refreshUpNextProviderFeeds({ config, providers: ["emby"] });
  const row = () => listActiveUpNextProviderItems().find((item) => item.provider === "emby" && item.provider_item_id === "e-1");
  const first = row();
  assert.equal(first.show_tmdb_id, "5551");
  advance(31 * 60_000);
  assert.equal((await readNativeRailSnapshot("emby", config)).status, "succeeded");
  assert.equal(row().observed_at, first.observed_at);
  assert.equal(row().canonical_key, first.canonical_key);
  await refreshUpNextProviderFeeds({ config, providers: ["emby"] });
  assert.equal(row().observed_at, first.observed_at);
});

test("the Mirror order is not saved when the server has none of its items", async (t) => {
  stubFetch(t, () => json({ Items: [] }));
  await saveMediaConfig({ jellyfin: { disabled: false, baseUrl: "http://mirror.test", apiKey: "k", userId: "u" }, upNextSync: { enabled: true, mirror: { jellyfin: false } } });
  for (const kind of ["resume", "next_up"]) completeUpNextProviderFeed("jellyfin", kind, startUpNextProviderFeed("jellyfin", kind), [], { triggerAutoSync: false });
  const preview = await previewUpNextMirror(await loadMediaConfig(), "jellyfin", { items: [], builtAt: Date.now() });
  assert.equal(await validateUpNextMirrorEnable({ upNextSync: { mirror: { jellyfin: true } }, upNextMirrorPreview: { jellyfin: preview.token } }), true);
  await saveMediaConfig({ upNextSync: { enabled: true, mirror: { jellyfin: true } } });
  const config = await loadMediaConfig();
  config.jellyfin = { ...config.jellyfin, libraryMonitoringEnforced: false, monitoredLibraryIds: null };
  const summary = await syncUpNextToProviders({
    config, builtAt: Date.now(), providers: ["jellyfin"],
    desiredItems: [{ id: "a", media_type: "episode", queue_kind: "next_up", title: "Gone - S01E02", show_title: "Gone", season: 1, episode: 2, show_tmdb_id: "661", position_ms: 0, progress: 0, provider_items: {} }],
  });
  assert.equal(summary.jellyfinRail.status, "skipped");
  assert.equal((await loadRuntimeState())["upNextMirrorOrder:jellyfin"] ?? null, null);
});

test("a rail shows the Mirror order only with every item, in that order", () => {
  const mirror = { eligible: [{ providerItemId: "1" }, { providerItemId: "2", item: { provider_items: { plex: ["2", "2b"] } } }] };
  const rail = (...ids) => ids.map((id) => ({ provider_item_id: id }));
  assert.equal(upNextMirrorOrderShown(mirror, "plex", rail("1", "9", "2b")), true);
  assert.equal(upNextMirrorOrderShown(mirror, "plex", rail("2", "1")), false);
  assert.equal(upNextMirrorOrderShown(mirror, "plex", rail("1")), false);
  assert.equal(upNextMirrorOrderShown({ eligible: [] }, "plex", rail("1")), false);
});
