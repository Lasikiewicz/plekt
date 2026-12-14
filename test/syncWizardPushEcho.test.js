import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-wizard-push-echo-");
const { db } = await import("../server/src/db.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const repo = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { recordOutboundWizardPlayedMarks, isRecentWizardPlayedEcho, isRecentWizardUnplayedEcho } = await import("../server/src/utils/wizardEchoMarks.js");
const { handleSiloUserStateEvent } = await import("../server/src/utils/siloStateReconciler.js");
const { createPushOutHandlers } = await import("../server/src/utils/syncWizardPushOut.js");
test.after(() => db.close());

const response = () => ({ statusCode: 200, headers: {}, body: null, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(body) { this.body = JSON.parse(body); return this; } });
const baseHeaders = { "x-plekt-webhook-secret": AUTH.webhookSecret };
const jsonRequest = (body) => { const headers = { ...baseHeaders, "content-type": "application/json" }; return { method: "POST", query: {}, body, headers, get: (name) => headers[String(name).toLowerCase()] || "" }; };
const plexRequest = (payload) => {
  const headers = { ...baseHeaders, "content-type": "application/x-www-form-urlencoded" };
  return { method: "POST", query: {}, rawBody: Buffer.from(new URLSearchParams({ payload: JSON.stringify(payload) }).toString()), headers, get: (name) => headers[String(name).toLowerCase()] || "" };
};

const connections = {};
for (const [provider, serverId, kind] of [["jellyfin", "jellyfin-push-srv", "jellyfin_user"], ["emby", "emby-push-srv", "emby_user"]]) {
  const device = repo.getOrCreateAuthDevice(provider, { deviceName: `${provider} push echo` });
  connections[provider] = repo.saveMediaConnection({
    provider, baseUrl: `http://192.168.1.${provider === "emby" ? 21 : 20}:8096`, serverId, serverName: provider, authDeviceId: device.id,
    remoteUserId: `${provider}-user`, remoteUsername: "Alice", authKind: kind, credential: "secret",
  });
  saveProviderLibraryMonitoring(provider, { serverId, selectedIds: [`${provider}-lib`] });
}
const plexDevice = repo.getOrCreatePlexAuthDevice();
connections.plex = repo.saveMediaConnection({ provider: "plex", baseUrl: "https://plex.push.test:32400", serverId: "plex-push-srv", serverName: "Plex", authDeviceId: plexDevice.id, remoteUserId: "5000", remoteUsername: "admin", authKind: "plex_legacy", credential: "tok" });
saveProviderLibraryMonitoring("plex", { serverId: "plex-push-srv", selectedIds: ["1"] });

const movie = { type: "movie", title: "Push Echo", ids: { tmdb: "880001" }, isValid: true };
const counts = () => ({
  history: db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n,
  intents: db.prepare("SELECT COUNT(*) AS n FROM tracker_write_intents").get().n,
  playstate: db.prepare("SELECT COUNT(*) AS n FROM playstate").get().n,
  syncHistory: db.prepare("SELECT COUNT(*) AS n FROM sync_history").get().n,
});
const item = (itemId) => ({ Id: itemId, Type: "Movie", Name: "Push Echo", ProviderIds: { Tmdb: "880001" }, UserData: { Played: true, LastPlayedDate: "2026-12-08T10:00:00.000Z" } });
const embyLikePlayed = (provider, itemId, serverId) => jsonRequest(provider === "emby"
  ? { Event: "item.markplayed", Server: { Id: serverId, Name: "Emby" }, User: { Id: "emby-user", Name: "Alice" }, LibraryContext: { Version: 1, ServerId: serverId, ItemId: itemId, LibraryId: "emby-lib", ResolutionStatus: "resolved" }, Item: item(itemId) }
  : { ServerId: serverId, NotificationType: "ItemMarkPlayed", LibraryContext: { Version: 1, ServerId: serverId, ItemId: itemId, LibraryId: `${provider}-lib`, ResolutionStatus: "resolved" }, Item: item(itemId) });
const plexScrobble = (itemId) => plexRequest({
  event: "media.scrobble", Account: { title: "admin" }, Server: { uuid: "plex-push-srv", title: "Plex" }, Player: { title: "TV", uuid: "p1" },
  Metadata: { type: "movie", title: "Push Echo", ratingKey: itemId, librarySectionID: 1, Guid: [{ id: "tmdb://880001" }] },
});

// A real push through the stage's apply, with a fake provider write, so the marker is recorded by the code under test.
async function pushThroughHandler(provider, itemId) {
  const handlers = createPushOutHandlers({
    loadConfig: async () => ({ connections: { [connections[provider].id]: { provider, connectionId: connections[provider].id } } }),
    ops: { markPlayed: async () => ({ status: "fulfilled", itemId, dateApplied: provider !== "plex" }), readPlayed: async () => true },
    assertLease: () => {},
  });
  const payload = { connectionId: connections[provider].id, provider, itemId, libraryIds: ["lib"], media: movie, watchedAt: "2026-01-01T00:00:00.000Z", dateSource: "plekt_watched_at" };
  await handlers.apply({ kind: "push_watched", payload }, { runId: "r" });
  return payload;
}
const reset = () => { for (const table of ["watch_history", "playstate", "loop_keys", "tracker_write_intents", "manual_watch_reviews"]) db.prepare(`DELETE FROM ${table}`).run(); };

for (const provider of ["jellyfin", "emby"]) {
  test(`${provider}: a wizard-pushed watch echoed by the plugin webhook creates no history, state, dispatch or tracker intent`, async () => {
    reset();
    await pushThroughHandler(provider, `${provider}-item-1`);
    const before = counts();
    const res = response();
    await handleWebhook(embyLikePlayed(provider, `${provider}-item-1`, `${provider}-push-srv`), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.skipped, true, JSON.stringify(res.body));
    assert.match(res.body.reason, /wizard push/i);
    assert.deepEqual(counts(), before);
  });

  test(`${provider}: the same callback without a wizard marker is an ordinary watch`, async () => {
    reset();
    const res = response();
    await handleWebhook(embyLikePlayed(provider, `${provider}-item-9`, `${provider}-push-srv`), res);
    assert.doesNotMatch(String(res.body?.reason || ""), /wizard/i);
  });
}

test("plex: the scrobble a wizard push causes is dropped by the webhook handler", async () => {
  reset();
  await pushThroughHandler("plex", "rk-1");
  const before = counts();
  const res = response();
  await handleWebhook(plexScrobble("rk-1"), res);
  assert.equal(res.body.skipped, true, JSON.stringify(res.body));
  assert.match(res.body.reason, /wizard push/i);
  assert.deepEqual(counts(), before);
});

test("the marker is scoped to the server and item, expires, and is a separate ledger from the unplayed marker", async () => {
  const loopStore = createLoopStore();
  const target = { provider: "emby", connectionId: connections.emby.id, serverId: "", serverName: "" };
  await recordOutboundWizardPlayedMarks({ ...movie, itemId: "x1" }, [target], loopStore);
  assert.equal(await isRecentWizardPlayedEcho({ ...movie, itemId: "x1" }, target, loopStore), true);
  assert.equal(await isRecentWizardUnplayedEcho({ ...movie, itemId: "x1" }, target, loopStore), false, "not the unplayed ledger");
  assert.equal(await isRecentWizardPlayedEcho({ type: "movie", title: "Other", ids: { tmdb: "9" }, itemId: "zzz" }, target, loopStore), false, "another item");
  assert.equal(await isRecentWizardPlayedEcho({ ...movie, itemId: "x1" }, { ...target, connectionId: "other" }, loopStore), false, "another server");
  assert.equal(await isRecentWizardPlayedEcho({ ...movie, itemId: "x1" }, target, loopStore, { now: Date.now() + 16 * 60 * 1000 }), false, "after the window");
});

test("silo: the Silo reconciler treats a wizard-pushed played flag as the wizard's own write", async () => {
  const connection = { provider: "silo", connectionId: "silo-push", serverId: "host", accountId: "account", profileId: "profile", apiKey: "k", monitoringApiKey: "m", baseUrl: "http://192.168.1.50:8080" };
  const loopStore = createLoopStore();
  const media = { type: "movie", title: "State fixture", ids: { tmdb: "31" }, itemId: "state-movie", isValid: true };
  await recordOutboundWizardPlayedMarks(media, [{ provider: "silo", connectionId: "silo-push", serverId: "", serverName: "" }], loopStore);
  const options = {
    now: Date.now(), selectedLibraryIds: ["selected"],
    deps: {
      fetchSiloCatalogItemDetail: async () => ({ item: { content_id: "state-movie", type: "movie", library_id: "selected", title: "State fixture", tmdb_id: "31", user_state: { played: true } } }),
      getPlaystateForMedia: async () => null, getPlaystateForMediaSync: () => null, getSiloStateObservation: () => null,
      findRecentSiloWritebackDelivery: () => null, lastOutboundPlayedMarkAt: async () => null, watchedPlayedSyncEnabled: () => true,
      clearOutboundPlayedMarks: async () => {}, recordSyncHistory: async () => {},
    },
  };
  const before = counts();
  const result = await handleSiloUserStateEvent(connection, { profile_id: "profile", content_id: "state-movie", library_id: "selected" }, {}, loopStore, options);
  assert.equal(result.outcome.action, "writeback_echo", JSON.stringify(result));
  assert.deepEqual(counts(), before);
  const other = { ...options, deps: { ...options.deps, fetchSiloCatalogItemDetail: async () => ({ item: { content_id: "other-movie", type: "movie", library_id: "selected", title: "Other fixture", tmdb_id: "32", user_state: { played: true } } }) } };
  const unmarked = await handleSiloUserStateEvent(connection, { profile_id: "profile", content_id: "other-movie", library_id: "selected" }, {}, loopStore, other);
  assert.notEqual(unmarked.outcome?.action, "writeback_echo", "an item the wizard did not write is not an echo");
});
