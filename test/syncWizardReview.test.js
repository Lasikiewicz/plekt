import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-sync-wizard-review-");
const { db } = await import("../server/src/db.js");
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const reviews = await import("../server/src/utils/manualWatchReview.js");
const wizardReview = await import("../server/src/utils/syncWizardReview.js");
const { lastOutboundUnplayedMarkAt } = await import("../server/src/utils/syncOrchestrator.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { runWizardStage } = await import("../server/src/utils/syncWizardEngine.js");
const { makeDeps, scopeOf } = await import("./syncWizardHelpers.js");
const { upsertPlaystateForMedia, insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { saveProviderLibraryMonitoring, loadMediaConfig } = await import("../server/src/utils/configStore.js");
const { parseDispatchTelemetry, isTargetSynced } = await import("../server/src/utils/syncHistoryTelemetry.js");
saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }, { name: "carol", role: "user", passwordHash: "x" }] }, dataDir);
const users = ["bob", "carol"].map((name) => ({ name, role: "user", dataDir: ensureTenantDataDir(name, dataDir) }));
test.after(() => { closeAllTenantDatabases(); db.close(); });

const config = { connections: { p1: { provider: "plex", baseUrl: "http://plex" }, p2: { provider: "emby" }, s1: { provider: "silo" } } };
const reset = () => { for (const table of ["manual_watch_reviews", "watch_history", "playstate", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run(); };
const movie = (tmdb, extra = {}) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb }, isValid: true, source: "plex", ...extra });

function queue(media, connectionId = "p1", itemIds = ["hd"], extra = {}) {
  const provider = extra.provider || (connectionId === "p2" ? "emby" : connectionId === "s1" ? "silo" : "plex");
  const result = reviews.enqueueWizardManualWatchReview({ ...media, source: provider }, {
    connectionId, observedWatchedAt: "2026-03-03T00:00:00.000Z", reason: "test",
    wizard: { kind: "plekt_unwatch", reasons: ["plekt_unwatch"], provider, itemIds, watchedItemIds: itemIds, runId: "run-1", ...extra.wizard },
  });
  return result.review;
}

// A fake server: native item state, an ordered log and optional failures.
function fakeOps({ played = {}, failWrite = new Set(), noEffect = new Set() } = {}) {
  const log = [];
  return {
    played, log,
    readPlayed: async (_provider, _config, itemId) => { log.push(`read:${itemId}`); return itemId in played ? played[itemId] : null; },
    markUnplayed: async (_provider, _config, { itemId }) => {
      log.push(`write:${itemId}`);
      if (failWrite.has(itemId)) throw new Error("server rejected the write");
      if (!noEffect.has(itemId)) played[itemId] = false;
      return { status: "fulfilled", itemId };
    },
  };
}
const reject = (review, ops, extra = {}) => wizardReview.rejectWizardReview(review, {
  ops, loadConfig: async () => config, loopStore: createLoopStore(), assertLease: () => ops.log.push("lease"), ...extra,
});

test("reject marks every copy on the source server unwatched: lease before each write, readback after", async () => {
  reset();
  const review = queue(movie("1"), "p1", ["hd", "uhd"]);
  const ops = fakeOps({ played: { hd: true, uhd: true } });
  const loopStore = createLoopStore();
  const result = await reject(review, ops, { loopStore });
  assert.deepEqual(ops.log, ["read:hd", "lease", "write:hd", "read:hd", "read:uhd", "lease", "write:uhd", "read:uhd"]);
  assert.deepEqual(result.written, ["hd", "uhd"]);
  assert.deepEqual(ops.played, { hd: false, uhd: false });
  const stored = reviews.getManualWatchReview(review.id);
  assert.equal(stored.status, "dismissed");
  assert.equal(stored.decision_mode, wizardReview.WIZARD_REJECTED);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 0, "Plekt is not changed by a reject");
});

test("echo suppression: the outbound unplayed marker is recorded for the server and each written item", async () => {
  reset();
  const review = queue(movie("2"), "p1", ["hd"]);
  const loopStore = createLoopStore();
  await reject(review, fakeOps({ played: { hd: true } }), { loopStore });
  const media = reviews.manualWatchReviewMedia(review);
  const target = { provider: "plex", connectionId: "p1", serverId: "", serverName: "" };
  assert.ok(await lastOutboundUnplayedMarkAt({ ...media, itemId: "hd" }, target, loopStore) > 0, "item-scoped marker (the webhook echo is keyed by native id)");
  assert.ok(await lastOutboundUnplayedMarkAt(media, target, loopStore) > 0, "identity-scoped marker");
  const other = { provider: "emby", connectionId: "p2", serverId: "", serverName: "" };
  assert.equal(await lastOutboundUnplayedMarkAt({ ...media, itemId: "hd" }, other, loopStore), 0, "scoped to the one server");
});

test("a copy that is already unwatched is not written again", async () => {
  reset();
  const review = queue(movie("3"), "p1", ["hd", "uhd"]);
  const ops = fakeOps({ played: { hd: true, uhd: false } });
  const result = await reject(review, ops);
  assert.deepEqual(result.written, ["hd"]);
  assert.deepEqual(result.alreadyUnwatched, ["uhd"]);
  assert.equal(ops.log.filter((entry) => entry.startsWith("write")).length, 1);
});

test("provider failure keeps the review pending with the error recorded, and a retry writes only what is left", async () => {
  reset();
  const review = queue(movie("4"), "p1", ["hd", "uhd"]);
  const ops = fakeOps({ played: { hd: true, uhd: true }, failWrite: new Set(["uhd"]) });
  await assert.rejects(reject(review, ops), (error) => error.status === 409 && error.code === "WIZARD_REJECT_FAILED" && /uhd/.test(error.message));
  let stored = reviews.getManualWatchReview(review.id);
  assert.equal(stored.status, "pending");
  assert.equal(stored.media.wizardReview.attempts, 1);
  assert.match(stored.media.wizardReview.lastError, /server rejected the write/);
  assert.deepEqual(stored.media.wizardReview.failedItems.map((item) => item.itemId), ["uhd"]);
  assert.deepEqual(ops.played, { hd: false, uhd: true }, "the first copy was written and read back");

  const retry = fakeOps({ played: { ...ops.played } });
  await reject(stored, retry);
  assert.deepEqual(retry.log.filter((entry) => entry.startsWith("write")), ["write:uhd"]);
  stored = reviews.getManualWatchReview(review.id);
  assert.equal(stored.status, "dismissed");
  assert.equal(stored.media.wizardReview.lastError, "");
});

test("a write the server does not honour is a failure, never a silent success", async () => {
  reset();
  const review = queue(movie("5"));
  await assert.rejects(reject(review, fakeOps({ played: { hd: true }, noEffect: new Set(["hd"]) })), /still reports it watched/);
  assert.equal(reviews.getManualWatchReview(review.id).status, "pending");
});

test("a lost worker lease aborts before the write and leaves the review untouched", async () => {
  reset();
  const review = queue(movie("6"), "p1", ["hd", "uhd"]);
  const ops = fakeOps({ played: { hd: true, uhd: true } });
  const lost = () => { throw Object.assign(new Error("lost"), { code: "LEASE_LOST" }); };
  await assert.rejects(reject(review, ops, { assertLease: lost }), { code: "LEASE_LOST" });
  assert.equal(ops.log.some((entry) => entry.startsWith("write")), false);
  assert.equal(reviews.getManualWatchReview(review.id).status, "pending");
  assert.equal(reviews.getManualWatchReview(review.id).media.wizardReview.attempts ?? 0, 0);
});

test("if Plekt watched the item since, the review closes and nothing is unwatched on the server", async () => {
  reset();
  const review = queue(movie("7"));
  await upsertPlaystateForMedia(movie("7"), "watched", new Date().toISOString());
  const ops = fakeOps({ played: { hd: true } });
  const result = await reject(review, ops);
  assert.equal(result.action, "resolved_by_local_state");
  assert.equal(ops.log.length, 0);
  assert.equal(reviews.getManualWatchReview(review.id).decision_mode, reviews.RESOLVED_BY_LOCAL_STATE);
});

test("an unavailable server connection is a recorded, retryable failure", async () => {
  reset();
  const review = queue(movie("8"), "gone");
  await assert.rejects(reject(review, fakeOps(), { loadConfig: async () => config }), /connection is not available/);
  assert.equal(reviews.getManualWatchReview(review.id).status, "pending");
});

test("Silo is written through its own adapter and records only the wizard echo marker, never the ordinary one", async () => {
  reset();
  const review = queue(movie("9"), "s1", ["content-1"]);
  const loopStore = createLoopStore();
  await reject(review, fakeOps({ played: { "content-1": true } }), { loopStore });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM loop_keys WHERE key LIKE '%unmark%' AND key NOT LIKE '%wizard_unmark%'").get().n, 0);
  assert.equal(reviews.getManualWatchReview(review.id).status, "dismissed");
});

test("duplicate suppression: one pending review per item and server, a new conflict after a decision queues again", () => {
  reset();
  const first = reviews.enqueueWizardManualWatchReview({ ...movie("10"), source: "plex" }, { connectionId: "p1", wizard: { itemIds: ["a"] } });
  assert.equal(first.queued, true);
  assert.equal(reviews.enqueueWizardManualWatchReview({ ...movie("10"), source: "plex" }, { connectionId: "p1", wizard: { itemIds: ["a"] } }).status, "already_pending");
  assert.equal(reviews.enqueueWizardManualWatchReview({ ...movie("10"), source: "emby" }, { connectionId: "p2", wizard: { itemIds: ["b"] } }).queued, true, "another server is its own review");
  assert.equal(reviews.hasPendingReviewForConnection(movie("10"), "p1"), true);
  assert.equal(reviews.hasPendingReviewForConnection(movie("10"), "p3"), false);
  reviews.setManualWatchReviewStatus(first.review.id, "dismissed", "wizard_rejected");
  const again = reviews.enqueueWizardManualWatchReview({ ...movie("10"), source: "plex" }, { connectionId: "p1", wizard: { itemIds: ["a"] } });
  assert.equal(again.queued, true);
  assert.equal(again.review.id, first.review.id, "the decided row is reopened rather than duplicated");
  assert.equal(reviews.listPendingWizardReviews().length, 2);
});

test("a wizard review of a Plekt-unwatched item stays pending instead of auto-closing", async () => {
  reset();
  await upsertPlaystateForMedia({ ...movie("11"), source: "manual" }, "unwatched", new Date().toISOString());
  const review = queue(movie("11"));
  assert.deepEqual(reviews.listPendingManualWatchReviews({ includeWatchContext: false }).map((r) => r.id), [review.id]);
});

const approve = (id) => wizardReview.approveWizardReview(reviews.getManualWatchReview(id));

test("approve imports by verified IDs with settled telemetry and no tracker dispatch or echo to other servers", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  await upsertPlaystateForMedia({ ...movie("12"), source: "manual" }, "unwatched", new Date().toISOString());
  const review = queue(movie("12", { librarySectionId: "1" }));
  const result = await approve(review.id);
  assert.equal(result.status, "approved");
  assert.equal(result.syncStatus, "settled");
  assert.deepEqual(result.targetStates, []);
  assert.equal(result.watchedAt, "2026-03-03T00:00:00.000Z", "dated by the server's own last play");
  const row = db.prepare("SELECT * FROM watch_history WHERE tmdb_id = '12'").get();
  const telemetry = parseDispatchTelemetry(row);
  assert.equal(telemetry.settled, true);
  for (const target of ["plex", "emby", "jellyfin", "trakt", "simkl"]) assert.equal(isTargetSynced(telemetry, target, { source: row.source }), true, target);
  assert.equal(db.prepare("SELECT state FROM playstate WHERE tmdb_id = '12'").get().state, "watched");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM loop_keys").get().n, 0);
  assert.equal(reviews.listPendingWizardReviews().length, 0);
});

// DVD-order show: the review's Plex item (native S2E1) is TVDB 131187, which is aired S2E5.
// The approve must place it on that aired episode, or refuse with no watch row written.
const dvdShow = () => {
  const ep = (id, season, episode) => ({ id, seriesId: 73871, season, episode, name: `Episode ${id}`, air_date: "2000-01-01", overview: "", still_path: null, runtime: 22 });
  return { tvdbId: 73871, fetchedAt: Date.now() + 60 * 60 * 1000, labels: {}, orders: {
    official: [ep(131183, 2, 1), ep(131187, 2, 5)], dvd: [ep(131187, 2, 1)], absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [],
  } };
};
async function seedDvdShow() {
  const { toJson } = await import("../server/src/db.js");
  const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
  const show = dvdShow();
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)")
    .run("order_catalogue_v4_73871", "73871", "Futurama", toJson(show), show.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource("73871", "tvdb", { rowNumbering: "tvdb" });
}
function stubPlex(status = 200) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (new URL(String(url)).host !== "plex.test") return new Response("not found", { status: 404 });
    if (status !== 200) return new Response("unavailable", { status });
    if (String(url).includes("allLeaves")) return Response.json({ MediaContainer: { Metadata: [{ ratingKey: "6497", parentIndex: 2, index: 1, Guid: [{ id: "tvdb://131187" }], Media: [{ Part: [] }] }] } });
    return Response.json({ MediaContainer: { Metadata: [{ ratingKey: "100", type: "show", title: "Futurama", Guid: [{ id: "tvdb://73871" }] }] } });
  };
  return () => { globalThis.fetch = original; };
}
const dvdConfig = async () => { const saved = await loadMediaConfig(); return { ...saved, plex: { ...(saved.plex || {}), serverId: "plex-srv", baseUrl: "http://plex.test", token: "t" } }; };

test("approve places a DVD-order review on the aired episode its server item proves, and refuses without proof", async () => {
  reset();
  await seedDvdShow();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["2"] });
  const media = { type: "episode", title: "Futurama - S02E01", showTitle: "Futurama", season: 2, episode: 1, ids: { tvdb: "73871" }, isValid: true, librarySectionId: "2" };
  const review = queue(media, "p1", ["6497"]);
  const restore = stubPlex();
  try {
    const result = await wizardReview.approveWizardReview(reviews.getManualWatchReview(review.id), { loadConfig: dvdConfig });
    assert.equal(result.status, "approved");
    const rows = db.prepare("SELECT * FROM watch_history WHERE tvdb_id = '73871'").all();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].season, rows[0].episode], [2, 5], "stored at the aired coordinate, not the Plex-native S2E1");
    assert.deepEqual(JSON.parse(rows[0].watch_provenance).episode_order, { tvdbId: "73871", dvdId: 131187, airedId: 131187, order: "dvd" });
  } finally { restore(); }

  reset();
  await seedDvdShow();
  const unproven = queue(media, "p1", ["6497"]);
  const restoreDown = stubPlex(503);
  try {
    await assert.rejects(wizardReview.approveWizardReview(reviews.getManualWatchReview(unproven.id), { loadConfig: dvdConfig }), /DVD order mapping warning|cannot be safely matched/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE tvdb_id = '73871'").get().n, 0);
    assert.equal(reviews.getManualWatchReview(unproven.id).status, "pending");
  } finally { restoreDown(); }
});

test("a DVD-order review is closed by Plekt's aired episode, never by the aired episode with the same numbers", async () => {
  reset();
  await seedDvdShow();
  const { toJson } = await import("../server/src/db.js");
  const show = dvdShow();
  const ep = (id, season, episode) => ({ id, seriesId: 73871, season, episode, name: `Episode ${id}`, air_date: "2000-01-01", overview: "", still_path: null, runtime: 22 });
  show.orders.official.push(ep(131191, 2, 9));
  show.orders.dvd.push(ep(131191, 2, 5));
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)").run("order_catalogue_v4_73871", "73871", "Futurama", toJson(show), show.fetchedAt);
  const airedIds = { 5: 131187, 9: 131191 };
  const aired = (episode, proven = false) => ({ type: "episode", title: `Futurama - S02E${String(episode).padStart(2, "0")}`, showTitle: "Futurama", season: 2, episode, ids: { tvdb: "73871" }, isValid: true,
    ...(proven ? { watchProvenance: { episode_order: { tvdbId: "73871", dvdId: airedIds[episode], airedId: airedIds[episode], order: "dvd" } } } : {}) });
  // Plekt has aired S02E05 watched; DVD S02E05 is aired S02E09, which Plekt does not have.
  await upsertPlaystateForMedia(aired(5, true), "watched", "2026-11-11T00:00:00.000Z", { skipInvalidate: true });
  const proven = queue(aired(5), "p1", ["6501"], { wizard: { episodeTvdbId: "131191" } });
  const unproven = queue(aired(5), "p2", ["e1"]);
  assert.equal(reviews.wizardReviewPlaystateWatched(reviews.manualWatchReviewMedia(proven), proven.media.wizardReview), false);
  assert.deepEqual(reviews.listPendingWizardReviews().map((r) => r.id).sort(), [proven.id, unproven.id].sort());
  reviews.listPendingManualWatchReviews();
  assert.equal(reviews.getManualWatchReview(proven.id).status, "pending", "aired S02E05 being watched does not close DVD S02E05");
  assert.equal(reviews.getManualWatchReview(unproven.id).status, "pending", "no stored episode id: aired numbers unknown, never closed");
  // Reject does not treat it as already watched either (it would go on to the server; here it only reads the check).
  assert.equal(reviews.wizardReviewPlaystateWatched(reviews.manualWatchReviewMedia(unproven), unproven.media.wizardReview), false);
  // Once Plekt has aired S02E09 watched, the proven review closes.
  await upsertPlaystateForMedia(aired(9, true), "watched", "2026-11-11T00:00:00.000Z", { skipInvalidate: true });
  reviews.listPendingManualWatchReviews();
  assert.equal(reviews.getManualWatchReview(proven.id).status, "dismissed");
  assert.equal(reviews.getManualWatchReview(unproven.id).status, "pending");
});

test("approve never matches by title: a same-title remake under other IDs is left alone", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  await insertWatchRecord(mediaToWatchRecord({ ...movie("20", { title: "Same Title" }), watched_at: "2001-01-01T00:00:00Z" }, "plex"), { skipInvalidate: true });
  const review = queue(movie("21", { title: "Same Title", librarySectionId: "1" }), "p1", ["hd"], { wizard: { kind: "uncertain_identity", reasons: ["ambiguous_same_title"] } });
  await approve(review.id);
  const rows = db.prepare("SELECT tmdb_id, watched_at FROM watch_history ORDER BY tmdb_id").all();
  assert.deepEqual(rows.map((r) => r.tmdb_id), ["20", "21"], "a new row was added for the verified IDs");
  assert.equal(rows[0].watched_at.slice(0, 4), "2001", "the remake's own watch date is untouched");
});

test("approve updates the one exact match instead of duplicating it", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  await insertWatchRecord(mediaToWatchRecord({ ...movie("22"), watched_at: "2001-01-01T00:00:00Z" }, "trakt"), { skipInvalidate: true });
  const review = queue(movie("22", { librarySectionId: "1" }));
  const result = await approve(review.id);
  assert.equal(result.existing, true);
  const rows = db.prepare("SELECT watched_at FROM watch_history WHERE tmdb_id = '22'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].watched_at.slice(0, 10), "2001-01-01", "Plekt already had the watch, so its own date stays");
  assert.equal(reviews.getManualWatchReview(review.id).status, "approved");
});

test("approve after a newer Plekt unwatch takes the server's date, because the item is not watched any more", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  await insertWatchRecord(mediaToWatchRecord({ ...movie("23"), watched_at: "2001-01-01T00:00:00Z" }, "trakt"), { skipInvalidate: true });
  await upsertPlaystateForMedia(movie("23"), "unwatched", "2026-01-01T00:00:00.000Z", { skipInvalidate: true });
  await approve(queue(movie("23", { librarySectionId: "1" })).id);
  assert.equal(db.prepare("SELECT watched_at FROM watch_history WHERE tmdb_id='23' AND sync_action='watched'").get().watched_at.slice(0, 10), "2026-03-03");
});

test("a review closes itself when Plekt has the title watched, whatever a film sharing only its TVDB ID says", async () => {
  reset();
  const ring = movie("565", { title: "The Ring", ids: { tmdb: "565", imdb: "tt0298130", tvdb: "1599" } });
  await upsertPlaystateForMedia(movie("565", { title: "The Ring", ids: { tmdb: "565", imdb: "tt0298130" } }), "watched", "2002-10-18T00:00:00.000Z", { skipInvalidate: true });
  await upsertPlaystateForMedia(movie("120", { title: "The Fellowship of the Ring", ids: { tmdb: "120", imdb: "tt0120737", tvdb: "1599" } }), "unwatched", "2026-12-18T00:00:00.000Z", { skipInvalidate: true });
  const review = queue(ring);
  const newerUnwatch = queue(movie("120", { title: "The Fellowship of the Ring", ids: { tmdb: "120", imdb: "tt0120737", tvdb: "1599" } }), "p2");
  reviews.listPendingManualWatchReviews();
  assert.equal(reviews.getManualWatchReview(review.id).status, "dismissed");
  assert.equal(reviews.getManualWatchReview(newerUnwatch.id).status, "pending");
});

test("a Silo review of a DVD-order show closes on Plekt's aired episode, because Silo numbers by aired order", async () => {
  reset();
  await seedDvdShow();
  const episode5 = { type: "episode", title: "Futurama - S02E05", showTitle: "Futurama", season: 2, episode: 5, ids: { tvdb: "73871" }, isValid: true };
  await upsertPlaystateForMedia({ ...episode5, watchProvenance: { episode_order: { tvdbId: "73871", dvdId: 131187, airedId: 131187, order: "dvd" } } }, "watched", "2026-11-23T20:46:00.000Z", { skipInvalidate: true });
  const silo = queue(episode5, "s1", ["episode-tvdb-73871-2-5"]);
  const otherItem = queue(episode5, "s1", ["episode-tvdb-73871-2-1"]);
  reviews.listPendingManualWatchReviews();
  assert.equal(reviews.getManualWatchReview(silo.id).status, "dismissed");
  if (otherItem && otherItem.id !== silo.id) assert.equal(reviews.getManualWatchReview(otherItem.id).status, "pending");
});

test("a new state brings a stale second row of the same episode along, and leaves another title's row alone", async () => {
  reset();
  const base = { type: "episode", title: "Some Show - S02E06", showTitle: "Some Show", season: 2, episode: 6, isValid: true };
  await upsertPlaystateForMedia({ ...base, ids: { imdb: "tt0149460", tvdb: "123456" } }, "unwatched", "2026-11-09T00:00:00.000Z", { skipInvalidate: true });
  // The same episode stored long ago under a key made from its own IMDb ID, with the same id columns.
  const columns = db.prepare("SELECT * FROM playstate").get();
  const insert = (over) => { const row = { ...columns, ...over }; db.prepare(`INSERT INTO playstate (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map((k) => "@" + k).join(",")})`).run(row); };
  insert({ media_key: "episode:2:6:imdb:tt0766796" });
  insert({ media_key: "episode:2:6:imdb:tt9999999", imdb_id: "tt9999999" });
  await upsertPlaystateForMedia({ ...base, ids: { imdb: "tt0149460", tvdb: "123456" } }, "watched", "2026-11-23T20:46:00.000Z", { skipInvalidate: true });
  const states = Object.fromEntries(db.prepare("SELECT media_key,state FROM playstate").all().map((row) => [row.media_key, row.state]));
  assert.equal(states["episode:2:6:imdb:tt0766796"], "watched");
  assert.equal(states["episode:2:6:imdb:tt9999999"], "unwatched");
  assert.equal(states[columns.media_key], "watched");
});

test("approve fails clearly, and leaves the review pending, when IDs cannot name a single Plekt item", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  const noIds = queue({ type: "movie", title: "No Ids", ids: {}, isValid: true, librarySectionId: "1" });
  await assert.rejects(approve(noIds.id), (error) => error.code === "WIZARD_APPROVE_IDENTITY" && error.status === 409);
  await insertWatchRecord(mediaToWatchRecord({ ...movie("23", { ids: { imdb: "tt23", tmdb: "99" } }), watched_at: "2001-01-01T00:00:00Z" }, "plex"), { skipInvalidate: true });
  const conflict = queue(movie("23", { ids: { imdb: "tt23", tmdb: "23" }, librarySectionId: "1" }));
  await assert.rejects(approve(conflict.id), /conflicting IDs/);
  assert.equal(reviews.getManualWatchReview(conflict.id).status, "pending");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 1);
});

test("an undated review is approved at approval time", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  const review = reviews.enqueueWizardManualWatchReview({ ...movie("24", { librarySectionId: "1" }), source: "plex" }, { connectionId: "p1", wizard: { kind: "undated_import", itemIds: ["x"], provider: "plex" } }).review;
  const before = Date.now();
  const result = await approve(review.id);
  assert.ok(Date.parse(result.watchedAt) >= before - 1000);
});

test("the library guard still applies, using the stored library id", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  const review = queue(movie("25", { librarySectionId: "9" }));
  await assert.rejects(approve(review.id), { code: "LIBRARY_NOT_MONITORED" });
  assert.equal(reviews.getManualWatchReview(review.id).status, "pending");
});

// ---- grouping and bulk decisions ----
function episode(show, tmdb, season, number) {
  return { type: "episode", title: `${show} - S0${season}E0${number}`, showTitle: show, ids: { tmdb }, showIds: { tmdb }, season, episode: number, isValid: true };
}
function seed() {
  reset();
  const ids = {};
  ids.a1 = queue(episode("Alpha", "100", 1, 1), "p1", ["a1"]).id;
  ids.a2 = queue(episode("Alpha", "100", 1, 2), "p1", ["a2"]).id;
  ids.a3 = queue(episode("Alpha", "100", 2, 1), "p1", ["a3"]).id;
  ids.b1 = queue(episode("Beta", "200", 1, 1), "p1", ["b1"]).id;
  ids.m1 = queue(movie("300"), "p1", ["m1"]).id;
  ids.e1 = queue(episode("Alpha", "100", 1, 1), "p2", ["e1"]).id;
  return ids;
}

test("pending reviews are grouped by server, show and season", () => {
  seed();
  const servers = wizardReview.groupWizardReviews();
  assert.deepEqual(servers.map((s) => [s.connectionId, s.count]), [["p1", 5], ["p2", 1]]);
  const p1 = servers[0];
  assert.deepEqual(p1.shows.map((show) => [show.title, show.count]), [["Alpha", 3], ["Beta", 1], ["Movies", 1]]);
  const alpha = p1.shows[0];
  assert.deepEqual(alpha.seasons.map((season) => [season.season, season.reviews.map((r) => r.episode)]), [[1, [1, 2]], [2, [1]]]);
  assert.equal(alpha.seasons[0].reviews[0].kind, "plekt_unwatch");
});

test("bulk decisions are scoped to one server and optionally one show and season", () => {
  const ids = seed();
  const all = wizardReview.selectWizardReviews({ connectionId: "p1" });
  assert.equal(all.length, 5);
  assert.throws(() => wizardReview.selectWizardReviews({}), /Choose a server/);
  const show = wizardReview.groupWizardReviews()[0].shows[0];
  assert.deepEqual(wizardReview.selectWizardReviews({ connectionId: "p1", showKey: show.showKey }).map((r) => r.id).sort(), [ids.a1, ids.a2, ids.a3].sort());
  assert.deepEqual(wizardReview.selectWizardReviews({ connectionId: "p1", showKey: show.showKey, season: 2 }).map((r) => r.id), [ids.a3]);
  assert.deepEqual(wizardReview.selectWizardReviews({ connectionId: "p2" }).map((r) => r.id), [ids.e1]);
  assert.deepEqual(wizardReview.selectWizardReviews({ connectionId: "p1", ids: [ids.b1, ids.e1] }).map((r) => r.id), [ids.b1], "ids from another server are ignored");
});

// ---- bulk decisions: a background stage on the wizard executor ----
function reviewRun() {
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  store.setWizardStage(run.id, "review", "done");
  return run;
}
function reviewDeps(handlerDeps, extra = {}) {
  const { deps } = makeDeps({ adapters: {}, handlers: { review: wizardReview.createReviewHandlers({ loadConfig: async () => config, ...handlerDeps }) }, ...extra });
  return deps;
}
const decide = (run, decision, reviewsToDecide) => wizardReview.startReviewDecisions({ runId: run.id, decision, reviews: reviewsToDecide });
const runDecisions = (run, deps) => runWizardStage({ runId: run.id, stage: "review", mode: "apply" }, deps);

test("bulk reject runs as an approved review preview through the wizard executor; one failure does not stop the rest", async () => {
  const ids = seed();
  const run = reviewRun();
  const ops = fakeOps({ played: { a1: true, a2: true, a3: true, b1: true, m1: true }, failWrite: new Set(["a2"]) });
  const preview = decide(run, "reject", wizardReview.selectWizardReviews({ connectionId: "p1" }));
  assert.equal(preview.stage, "review");
  assert.ok(preview.approvedAt);
  assert.equal(store.getWizardRun(run.id).stageStatus, "queued");
  assert.equal(reviews.getManualWatchReview(ids.a1).status, "pending", "nothing runs until the job does");
  const result = await runDecisions(run, reviewDeps({ ops, loopStore: createLoopStore() }));
  assert.deepEqual([result.status, result.succeeded, result.failed], ["done", 4, 1]);
  assert.equal(reviews.getManualWatchReview(ids.a2).status, "pending");
  assert.match(store.listActionsByStatus(preview.id, "failed")[0].error, /server rejected the write/);
  assert.equal(reviews.getManualWatchReview(ids.a1).status, "dismissed");
  assert.equal(reviews.getManualWatchReview(ids.e1).status, "pending", "the other server is untouched");
  // Step 7: Review stays open for push out's decisions after its own decisions are applied.
  assert.equal(store.getWizardRun(run.id).stageStatus, "awaiting_approval");
  assert.equal(store.actionCounts(run.id, "review").review.succeeded, 4);
  store.cancelWizardRun(run.id);
});

test("bulk approve imports each item by verified IDs through the same executor", async () => {
  const ids = seed();
  for (const row of db.prepare("SELECT id, media_json FROM manual_watch_reviews").all()) {
    const media = JSON.parse(row.media_json);
    db.prepare("UPDATE manual_watch_reviews SET media_json = ? WHERE id = ?").run(JSON.stringify({ ...media, librarySectionId: "1" }), row.id);
  }
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  const run = reviewRun();
  decide(run, "approve", wizardReview.selectWizardReviews({ connectionId: "p1" }));
  const result = await runDecisions(run, reviewDeps({ loadConfig: loadMediaConfig }));
  assert.deepEqual([result.status, result.succeeded], ["done", 5]);
  assert.equal(reviews.getManualWatchReview(ids.a1).status, "approved");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM loop_keys").get().n, 0);
  store.cancelWizardRun(run.id);
});

test("cancel then resume: finished decisions are not repeated and the rest complete", async () => {
  seed();
  const run = reviewRun();
  const ops = fakeOps({ played: { a1: true, a2: true, a3: true, b1: true, m1: true } });
  const preview = decide(run, "reject", wizardReview.selectWizardReviews({ connectionId: "p1" }));
  let stopAfter = 2;
  const first = reviewDeps({ ops, loopStore: createLoopStore() }, { batchSize: 1 });
  first.isCancelled = async () => ops.log.filter((entry) => entry.startsWith("write")).length >= stopAfter;
  assert.equal((await runDecisions(run, first)).status, "cancelled");
  assert.equal(store.getWizardRun(run.id).stageStatus, "idle");
  const writesSoFar = ops.log.filter((entry) => entry.startsWith("write")).length;
  assert.equal(writesSoFar, 2);
  stopAfter = Infinity;
  const resumed = await runDecisions(run, reviewDeps({ ops, loopStore: createLoopStore() }));
  assert.equal(resumed.status, "done");
  assert.equal(ops.log.filter((entry) => entry.startsWith("write")).length, 5, "exactly one write per item overall");
  assert.equal(store.actionCounts(run.id, "review").review.succeeded, 5);
  assert.equal(preview.id, store.getCurrentPreview(run.id, "review").id);
  store.cancelWizardRun(run.id);
});

test("an in-flight decision left by a stopped worker is settled by readback, never blindly repeated", async () => {
  const ids = seed();
  const run = reviewRun();
  const ops = fakeOps({ played: { a1: false, a2: true, a3: true, b1: true, m1: true } });
  const preview = decide(run, "reject", wizardReview.selectWizardReviews({ connectionId: "p1" }));
  const [first, second] = store.nextPendingActions(preview.id, 2);
  store.markActionInFlight(first.id);
  store.markActionInFlight(second.id);
  reviews.setManualWatchReviewStatus(first.payload.reviewId, "dismissed", "wizard_rejected"); // it landed before the worker stopped
  const result = await runDecisions(run, reviewDeps({ ops, loopStore: createLoopStore() }));
  assert.equal(result.reconciled.succeeded, 1, "the landed decision is settled by readback");
  assert.equal(result.reconciled.requeued, 1, "the one that did not land is retried once");
  assert.equal(store.actionCounts(run.id, "review").review.succeeded, 5);
  assert.equal(ops.log.filter((entry) => entry === `write:${reviews.getManualWatchReview(first.payload.reviewId).media.wizardReview.itemIds[0]}`).length, 0, "the landed one was not written again");
  assert.ok(ids.a1);
  store.cancelWizardRun(run.id);
});

test("a replaced worker is fenced out: a lost lease stops decisions before any write", async () => {
  seed();
  const run = reviewRun();
  const ops = fakeOps({ played: { a1: true, a2: true, a3: true, b1: true, m1: true } });
  decide(run, "reject", wizardReview.selectWizardReviews({ connectionId: "p1" }));
  const deps = reviewDeps({ ops, loopStore: createLoopStore() });
  const result = await runWizardStage({ runId: run.id, stage: "review", mode: "apply" }, { ...deps, handlers: { review: { ...deps.handlers.review,
    recheck: async (action, ctx) => { db.prepare("UPDATE sync_wizard_runs SET lease_epoch = lease_epoch + 1 WHERE id = ?").run(run.id); return deps.handlers.review.recheck(action, ctx); } } } });
  assert.equal(result.status, "lease_lost");
  assert.equal(ops.log.some((entry) => entry.startsWith("write")), false);
  store.cancelWizardRun(run.id);
});

test("deciding needs an active run at the review stage and refuses to overlap a running batch", () => {
  seed();
  const run = store.createWizardRun({ scope: scopeOf([["p1", "lib"]]) });
  const selected = wizardReview.selectWizardReviews({ connectionId: "p1" });
  assert.throws(() => decide(run, "reject", selected), { code: "STAGE_ORDER" });
  store.setWizardStage(run.id, "review", "done");
  assert.throws(() => decide(run, "maybe", selected), /approve or reject/);
  assert.equal(decide(run, "reject", []), null);
  decide(run, "reject", selected);
  assert.throws(() => decide(run, "approve", selected), { code: "DECISIONS_RUNNING" });
  store.cancelWizardRun(run.id);
  assert.throws(() => decide(run, "reject", selected), { code: "RUN_NOT_ACTIVE" });
});

test("wizard reviews are isolated per tenant", () => {
  reset();
  const [bob, carol] = users;
  const own = runWithUserContext(bob, () => queue(movie("400"), "p1", ["x"]).id);
  runWithUserContext(bob, () => {
    assert.deepEqual(reviews.listPendingWizardReviews().map((r) => r.id), [own]);
    assert.equal(wizardReview.groupWizardReviews().length, 1);
  });
  runWithUserContext(carol, () => {
    assert.equal(reviews.listPendingWizardReviews().length, 0);
    assert.deepEqual(wizardReview.groupWizardReviews(), []);
    assert.equal(reviews.hasPendingReviewForConnection(movie("400"), "p1"), false);
    assert.equal(reviews.getManualWatchReview(own), null);
  });
  assert.equal(reviews.listPendingWizardReviews().length, 0, "the default tenant sees neither");
});

test("auto-dismiss follows playstate before history: a stale history row does not resolve a wizard review", async () => {
  reset();
  await upsertPlaystateForMedia({ ...movie("60"), source: "manual" }, "unwatched", new Date().toISOString());
  await insertWatchRecord(mediaToWatchRecord({ ...movie("60"), watched_at: "2001-01-01T00:00:00Z" }, "plex"), { skipInvalidate: true });
  const review = queue(movie("60"));
  assert.equal(reviews.listPendingManualWatchReviews().length, 1, "watched history under unwatched playstate stays pending");
  assert.equal(reviews.getManualWatchReview(review.id).status, "pending");
});

test("approving on one server resolves the other servers' reviews for the item and they are not rejected", async () => {
  reset();
  saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["1"] });
  await upsertPlaystateForMedia({ ...movie("61"), source: "manual" }, "unwatched", new Date().toISOString());
  const first = queue(movie("61", { librarySectionId: "1" }), "p1");
  const second = queue(movie("61"), "p2", ["emby-item"]);
  await approve(first.id);
  assert.equal(reviews.listPendingManualWatchReviews().length, 0);
  const resolved = reviews.getManualWatchReview(second.id);
  assert.equal(resolved.status, "dismissed");
  
  const ops = fakeOps({ played: { "emby-item": true } });
  await reject(resolved, ops).catch(() => null);
  assert.equal(ops.log.filter((entry) => /unplayed|markUnplayed/i.test(JSON.stringify(entry))).length, 0, "no server write for a resolved review");
});

test("rejecting reviews in bulk leaves a left-out title alone; picking that review sends it and resolves the title", async () => {
  const { leaveOutTitles } = await import("../server/src/utils/leftOutTitles.js");
  const remembered = () => db.prepare("SELECT COUNT(*) AS c FROM left_out_titles").get().c;
  const ids = seed();
  leaveOutTitles([{ connectionId: "p1", provider: "plex", type: "movie", title: "Movie 300", ids: { tmdb: "300" } }]);
  try {
    const bulk = wizardReview.selectWizardReviews({ connectionId: "p1", decision: "reject" }).map((review) => review.id);
    assert.equal(bulk.length, 4);
    assert.equal(bulk.includes(ids.m1), false);
    assert.equal(wizardReview.selectWizardReviews({ connectionId: "p1", decision: "approve" }).length, 5, "importing into Plekt writes nothing to the server");
    assert.deepEqual(wizardReview.selectWizardReviews({ connectionId: "p1", decision: "reject", ids: [ids.m1] }).map((review) => review.id), [ids.m1]);
    const ops = fakeOps({ played: { m1: true } });
    await reject(reviews.getManualWatchReview(ids.m1), ops);
    assert.equal(ops.played.m1, false);
    assert.equal(remembered(), 0);
  } finally { db.prepare("DELETE FROM left_out_titles").run(); }
});
