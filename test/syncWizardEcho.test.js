import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-wizard-echo-");
const { db } = await import("../server/src/db.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const repo = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveProviderLibraryMonitoring, loadMediaConfig } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { recordOutboundUnplayedMarks, isRecentWizardUnplayedEcho } = await import("../server/src/utils/syncOrchestrator.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const reviews = await import("../server/src/utils/manualWatchReview.js");
const { rejectWizardReview } = await import("../server/src/utils/syncWizardReview.js");
test.after(() => db.close());

const response = () => ({ statusCode: 200, headers: {}, body: null, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(body) { this.body = JSON.parse(body); return this; } });
const request = (body) => {
  const headers = { "content-type": "application/json", "x-plekt-webhook-secret": AUTH.webhookSecret };
  return { method: "POST", query: {}, body, headers, get: (name) => headers[String(name).toLowerCase()] || "" };
};

const device = repo.getOrCreateAuthDevice("jellyfin", { deviceName: "Echo test" });
const connection = repo.saveMediaConnection({
  provider: "jellyfin", baseUrl: "http://192.168.1.20:8096", serverId: "jf-echo-srv", serverName: "Jellyfin", authDeviceId: device.id,
  remoteUserId: "jf-user", remoteUsername: "Alice", authKind: "jellyfin_user", credential: "secret",
});
saveProviderLibraryMonitoring("jellyfin", { serverId: "jf-echo-srv", selectedIds: ["jf-lib"] });

const show = { type: "episode", title: "Gold Rush - S15E14", showTitle: "Gold Rush", ids: { tvdb: "5150" }, season: 15, episode: 14, isValid: true };
const unplayedCallback = (itemId) => request({
  ServerId: "jf-echo-srv", NotificationType: "ItemMarkUnplayed",
  LibraryContext: { Version: 1, ServerId: "jf-echo-srv", ItemId: itemId, LibraryId: "jf-lib", ResolutionStatus: "resolved" },
  Item: { Id: itemId, Type: "Episode", Name: "Episode", SeriesName: "Gold Rush", ParentIndexNumber: 15, IndexNumber: 14, SeriesProviderIds: { Tvdb: "5150" }, UserData: { Played: false } },
});
const counts = () => ({
  history: db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n,
  intents: db.prepare("SELECT COUNT(*) AS n FROM tracker_write_intents").get().n,
  playstate: db.prepare("SELECT state, updated_at, last_source FROM playstate").all(),
  syncHistory: db.prepare("SELECT COUNT(*) AS n FROM sync_history").get().n,
});

async function scenario(itemId) {
  for (const table of ["watch_history", "playstate", "manual_watch_reviews", "loop_keys", "tracker_write_intents"]) db.prepare(`DELETE FROM ${table}`).run();
  // The conflict being rejected: Plekt holds the episode unwatched (made in Plekt) and a copy of it watched in history.
  await insertWatchRecord(mediaToWatchRecord({ ...show, watched_at: "2026-01-01T00:00:00Z" }, "jellyfin"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...show, source: "manual" }, "unwatched", "2026-02-01T00:00:00Z");
  return reviews.enqueueWizardManualWatchReview({ ...show, source: "jellyfin" }, {
    connectionId: connection.id, wizard: { kind: "plekt_unwatch", reasons: ["plekt_unwatch"], provider: "jellyfin", itemIds: [itemId], watchedItemIds: [itemId], runId: "r" },
  }).review;
}
const fakeOps = (itemId) => { const state = { [itemId]: true }; return { readPlayed: async (_p, _c, id) => state[id], markUnplayed: async (_p, _c, { itemId: id }) => { state[id] = false; return { status: "fulfilled", itemId: id }; } }; };

test("root cause: while Plekt is already unwatched the ordinary unplayed marker is bypassed and the callback is processed", async () => {
  const review = await scenario("jf-ep-1");
  const loopStore = createLoopStore();
  await recordOutboundUnplayedMarks({ ...show, itemId: "jf-ep-1" }, [{ provider: "jellyfin", connectionId: connection.id, serverId: "", serverName: "" }], loopStore);
  const res = response();
  await handleWebhook(unplayedCallback("jf-ep-1"), res);
  assert.doesNotMatch(String(res.body?.reason || ""), /wizard/i);
  assert.ok(review.id);
});

test("a wizard reject's own unplayed callback is dropped: no playstate change, no dispatch, no tracker intent", async () => {
  const review = await scenario("jf-ep-2");
  const before = counts();
  await rejectWizardReview(reviews.getManualWatchReview(review.id), { ops: fakeOps("jf-ep-2"), loadConfig: loadMediaConfig, loopStore: createLoopStore(), assertLease: () => {} });
  const res = response();
  await handleWebhook(unplayedCallback("jf-ep-2"), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.skipped, true);
  assert.match(res.body.reason, /wizard reject/i);
  assert.deepEqual(counts(), before, "history, playstate, tracker intents and sync history are untouched");
});

test("the wizard marker is scoped to the server and item and expires", async () => {
  const loopStore = createLoopStore();
  const target = { provider: "jellyfin", connectionId: connection.id, serverId: "", serverName: "" };
  const { recordOutboundWizardUnplayedMarks } = await import("../server/src/utils/syncOrchestrator.js");
  await recordOutboundWizardUnplayedMarks({ ...show, itemId: "x1" }, [target], loopStore);
  const media = { ...show, itemId: "x1" };
  assert.equal(await isRecentWizardUnplayedEcho(media, target, loopStore), true);
  assert.equal(await isRecentWizardUnplayedEcho({ type: "movie", title: "Other", ids: { tmdb: "9" }, itemId: "zzz" }, target, loopStore), false, "another item");
  assert.equal(await isRecentWizardUnplayedEcho(media, { ...target, connectionId: "other" }, loopStore), false, "another server");
  assert.equal(await isRecentWizardUnplayedEcho(media, target, loopStore, { now: Date.now() + 16 * 60 * 1000 }), false, "after the window");
});

test("every provider path is covered: a reject records the wizard marker for plex, emby and silo too", async () => {
  for (const provider of ["plex", "emby", "silo"]) {
    for (const table of ["manual_watch_reviews", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
    const review = reviews.enqueueWizardManualWatchReview({ ...show, source: provider }, { connectionId: `c-${provider}`, wizard: { kind: "plekt_unwatch", provider, itemIds: ["i1"], runId: "r" } }).review;
    const loopStore = createLoopStore();
    await rejectWizardReview(reviews.getManualWatchReview(review.id), {
      ops: fakeOps("i1"), loadConfig: async () => ({ connections: { [`c-${provider}`]: { provider } } }), loopStore, assertLease: () => {},
    });
    const target = { provider, connectionId: `c-${provider}`, serverId: "", serverName: "" };
    assert.equal(await isRecentWizardUnplayedEcho({ ...show, itemId: "i1" }, target, loopStore), true, provider);
  }
});
