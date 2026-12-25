// A review left by a server import can be decided, and before Continue in setup a decision changes Plekt only.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-setup-review-decisions-");
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { mapEmbyLikeWatchedItem } = await import("../server/src/utils/forceSyncPlanner.js");
const { mergeLibraryItems, plannerMediaToSyncMedia } = await import("../server/src/utils/libraryForceSync.js");
const { routeImplausibleDatesToReview } = await import("../server/src/utils/forceSyncDateReview.js");
const { getPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { enqueueManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { parseDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { handleManualWatchReview, waitForManualWatchReviewBulkIdle } = await import("../server/src/routes/manualWatchReview.js");

const ids = {};
for (const [name, primary] of [["home", true], ["second", false]]) {
  const device = connections.getOrCreateAuthDevice("emby", { deviceName: name });
  ids[name] = connections.saveMediaConnection({
    provider: "emby", baseUrl: `https://${name}.emby.test`, serverId: `${name}-srv`, serverName: name, authDeviceId: device.id, serverOwned: true, isPrimary: primary,
    remoteUserId: "user", remoteUsername: "Alice", authKind: "emby_user", credential: "tok",
  }).id;
  saveProviderLibraryMonitoring(ids[name], { serverId: `${name}-srv`, selectedIds: ["lib"] });
}
const originalFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input?.url || input));
  calls.push({ method: options.method || "GET", host: url.hostname, path: url.pathname });
  if (/\/Ancestors$/.test(url.pathname)) return Response.json([{ Id: "lib", Type: "CollectionFolder", Name: "Movies" }]);
  return Response.json({ Items: [], TotalRecordCount: 0 });
};
test.after(() => { globalThis.fetch = originalFetch; db.close(); });
const writes = () => calls.filter((call) => call.method !== "GET" && /emby\.test$/.test(call.host));

const watched = (number, connection) => ({
  ...mapEmbyLikeWatchedItem({ Id: `item-${number}`, Name: `Odd Date ${number}`, Type: "Movie", ProviderIds: { Tmdb: `88020${number}` }, PremiereDate: "2015-01-01T00:00:00Z", UserData: { Played: true, LastPlayedDate: "1970-01-02T00:00:00Z" } }, "emby"),
  connectionId: ids[connection], serverId: `${connection}-srv`,
});
const importItem = (item) => routeImplausibleDatesToReview([plannerMediaToSyncMedia(item, Date.now(), "emby")]);
const row = (number) => db.prepare("SELECT * FROM manual_watch_reviews WHERE title = ?").get(`Odd Date ${number}`);
async function decide(number, action, body = {}) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
  await handleManualWatchReview({ method: "POST", query: {}, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "", async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } }, res, `manual-watch-review/${row(number).id}/${action}`);
  await waitForManualWatchReviewBulkIdle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return res;
}
const media = (number) => ({ title: `Odd Date ${number}`, type: "movie", ids: { tmdb: `88020${number}` } });

test("an import review keeps the item, connection and server it came from", () => {
  assert.equal(importItem(watched(1, "second")).length, 0);
  assert.deepEqual([row(1).source_item_id, row(1).connection_id, row(1).server_id], ["item-1", ids.second, "second-srv"]);
  const [merged] = mergeLibraryItems([watched(2, "home"), { ...watched(2, "home"), source: "jellyfin", nativeItemId: "jf-2", connectionId: "jf" }]);
  assert.equal(plannerMediaToSyncMedia(merged, Date.now(), "emby").reviewOrigin.itemId, "item-2");
  assert.equal(plannerMediaToSyncMedia(merged, Date.now(), "jellyfin").reviewOrigin.itemId, "jf-2");
});

test("a review stored without its item is completed when the import runs again", () => {
  importItem(watched(3, "home"));
  db.prepare("UPDATE manual_watch_reviews SET source_item_id = NULL WHERE title = 'Odd Date 3'").run();
  importItem(watched(3, "home"));
  assert.equal(row(3).source_item_id, "item-3");
});

test("before Continue in setup, Confirm and Dismiss change Plekt only", async () => {
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true });
  importItem(watched(4, "home")); importItem(watched(5, "home"));
  const confirmed = await decide(4, "approve", { mode: "release_day", background_sync: true });
  assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body));
  const saved = db.prepare("SELECT * FROM watch_history WHERE title = 'Odd Date 4'").get();
  assert.match(saved.sync_dispatch_telemetry, /Dispatch status: settled/);
  assert.equal(parseDispatchTelemetry(saved).settled, true, "the background queue leaves it to the first sync");
  assert.equal((await getPlaystateForMedia(media(4)))?.state, "watched");

  const dismissed = await decide(5, "dismiss");
  assert.equal(dismissed.statusCode, 200, JSON.stringify(dismissed.body));
  assert.equal(row(5).status, "dismissed");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE title = 'Odd Date 5'").get().n, 0);
  assert.equal(await getPlaystateForMedia(media(5)), null);
  assert.deepEqual(writes(), []);
  importItem(watched(5, "home"));
  assert.equal(row(5).status, "dismissed", "importing again does not ask again");
});

test("a title left out in setup stays out when a later check finds the old mark, and a new mark asks again", async () => {
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true });
  importItem(watched(7, "home"));
  await decide(7, "dismiss");
  const item = { ...media(7), source: "emby", itemId: "item-7", sourceConnectionId: ids.home, isValid: true };
  const check = (observedWatchedAt, options = {}) => enqueueManualWatchReview(item, { observedWatchedAt, sourceFingerprint: `emby|watched_library|item-7|${observedWatchedAt}`, ...options }).status;
  assert.equal(check("1970-01-02T00:00:00.000Z"), "dismissed");
  assert.equal(check(""), "dismissed");
  assert.equal(check("1970-01-02T00:00:00.000Z", { reopenApproved: true, allowWhenUnwatched: true }), "pending");
  db.prepare("UPDATE manual_watch_reviews SET status = 'dismissed', decision_mode = 'left_out_in_setup' WHERE title = 'Odd Date 7'").run();
  assert.equal(check(new Date(Date.now() + 60_000).toISOString()), "pending");
});

test("after setup, Dismiss still clears the watched mark on the server", async () => {
  saveOnboardingState({ accountClaimed: true, runState: "completed", initialSyncEligible: true });
  importItem(watched(6, "home"));
  await decide(6, "dismiss");
  assert.ok(writes().length > 0);
});
