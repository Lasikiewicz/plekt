import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tracker-import-only-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const direction = await import("../server/src/utils/trackers/direction.js");
const { recoverTrackerReplays } = await import("../server/src/utils/trackers/replayRecovery.js");
const { dispatchTrackerWatchState, dispatchTraktWatchStateBatch, replayTraktWatchHistory } = await import("../server/src/utils/trackerDispatcher.js");
const intents = await import("../server/src/utils/trackerWriteIntents.js");
const trakt = await import("../server/src/utils/trackers/traktClient.js");
const simkl = await import("../server/src/utils/trackers/simklClient.js");
const { simklTransport } = await import("../server/src/utils/trackers/simklTransport.js");
const { trackerBacklogSkipReason } = await import("../server/src/utils/trackers/backlogGate.js");
const { localWatchedItems, importOnlyPeriod, trackerFullSyncDirections } = await import("../server/src/utils/trackers/fullSync.js");
const { queuePersonalRatingMutation } = await import("../server/src/utils/personalRatingSync.js");
const { dropTitle } = await import("../server/src/utils/droppedTitles.js");
const { importCollectionBatch, getFullBackup } = await import("../server/src/utils/backup.js");
const { policySkipNote } = await import("../server/src/utils/watchSyncPolicy.js");

const originalFetch = globalThis.fetch;
const DAY = 86400_000;
let requests = [];
let respond = null;
// Records every request and answers like the trackers do. A write is any POST except token refresh and Simkl's lookup.
globalThis.fetch = async (url, options = {}) => {
  const entry = { url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null };
  requests.push(entry);
  const custom = await respond?.(entry);
  if (custom) return custom;
  if (entry.url.includes("/sync/watched")) return Response.json(entry.body.map(() => ({ result: false })));
  if (entry.method === "GET") return Response.json([]);
  return Response.json({ added: { movies: 1, episodes: 0 }, deleted: { movies: 1, episodes: 0 }, not_found: { movies: [], shows: [], episodes: [] } });
};
const writes = () => requests.filter(({ method, url }) => method !== "GET" && !/oauth|sync\/watched/.test(url));
const movie = (tmdb, extra = {}) => ({ type: "movie", mediaType: "movie", title: `Film ${tmdb}`, ids: { tmdb: String(tmdb) }, isValid: true, source: "manual", watched_at: "2026-12-01T20:00:00.000Z", ...extra });
const connect = (provider, syncDirection) => trackers.saveTrackerConnection({ provider, clientId: "client", clientSecret: "secret", remoteUserId: "user-1", remoteUsername: "tester",
  accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 30 * DAY, baselineComplete: true, syncDirection });
const stored = (provider) => trackers.getTrackerConnection(provider, { includeCredentials: true });
const recordWatch = (id, tmdb, createdAt = Date.now()) => {
  db.prepare(`INSERT INTO watch_history (id,media_key,title,media_type,tmdb_id,watched_at,sync_action,source,created_at,updated_at)
    VALUES (?,?,?,'movie',?,'2026-12-01T20:00:00.000Z','watched','plex',?,?)`).run(id, `tmdb:movie:${tmdb}`, `Film ${tmdb}`, String(tmdb), createdAt, createdAt);
};
const intentRow = (id) => db.prepare("SELECT status,last_error FROM tracker_write_intents WHERE id=?").get(id);

test.beforeEach(() => {
  requests = []; respond = null; simklTransport.resetForTests();
  for (const table of ["tracker_replays", "tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "watch_history", "dropped_titles", "dropped_title_tracker_state", "personal_rating_sync_queue"]) db.prepare(`DELETE FROM ${table}`).run();
});
test.after(() => { globalThis.fetch = originalFetch; db.close(); });

test("every Trakt and Simkl write operation is refused before a request leaves when the tracker is import only", async () => {
  connect("trakt", "import_only"); connect("simkl", "import_only");
  const t = stored("trakt"), s = stored("simkl");
  const blocked = { code: "TRACKER_IMPORT_ONLY" };
  const media = movie(1);
  await assert.rejects(trakt.setTraktWatchState(t, media, "watched"), blocked);
  await assert.rejects(trakt.setTraktWatchState(t, media, "unwatched"), blocked);
  await assert.rejects(trakt.setTraktWatchHistoryBatch(t, [media], "watched"), blocked);
  await assert.rejects(trakt.removeTraktHistoryIds(t, [5]), blocked);
  await assert.rejects(trakt.addTraktDroppedShows(t, [{ ids: { tmdb: 1 } }]), blocked);
  await assert.rejects(trakt.removeTraktDroppedShows(t, [{ ids: { tmdb: 1 } }]), blocked);
  await assert.rejects(trakt.setTraktPersonalRating(t, { ...media, media_type: "movie" }, 8), blocked);
  await assert.rejects(trakt.clearTraktPersonalRating(t, { ...media, media_type: "movie" }), blocked);
  for (const path of ["/sync/history", "/sync/add-to-list", "/sync/ratings", "/sync/ratings/remove", "/sync/anything-new"]) {
    await assert.rejects(simkl.simklRequest(s, path, { body: { movies: [] } }), blocked);
  }
  assert.deepEqual(writes(), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracker_write_intents").get().n, 0, "nothing is left queued");
});

test("reads, token refresh and Simkl's watched lookup still work when import only", async () => {
  connect("trakt", "import_only"); connect("simkl", "import_only");
  await trakt.fetchTraktHistoryWindow(stored("trakt"), "movie", { startAt: "2026-12-01T00:00:00Z", endAt: "2026-12-02T00:00:00Z" });
  await trakt.refreshTraktToken({ refreshToken: "r", clientId: "c", clientSecret: "s" });
  await simkl.simklRequest(stored("simkl"), "/sync/watched", { body: [{ ids: { tmdb: 1 } }], arrayResponse: true });
  assert.equal(requests.length, 3);
});

test("the stored row decides, even when a caller holds an old two-way copy or the value is unknown", async () => {
  connect("trakt", "two_way");
  const old = stored("trakt");
  direction.changeTrackerDirection("trakt", "import_only");
  await assert.rejects(trakt.removeTraktHistoryIds(old, [1]), { code: "TRACKER_IMPORT_ONLY" });
  // Two-way again: work that started before the changes is still refused, new work is not.
  direction.changeTrackerDirection("trakt", "two_way");
  await assert.rejects(trakt.removeTraktHistoryIds(old, [1]), { code: "TRACKER_IMPORT_ONLY" });
  await trakt.removeTraktHistoryIds(stored("trakt"), [1]);
  assert.equal(writes().length, 1);
  db.prepare("UPDATE tracker_connections SET sync_direction='from_the_future'").run();
  assert.equal(stored("trakt").syncDirection, "unknown");
  await assert.rejects(trakt.removeTraktHistoryIds(stored("trakt"), [1]), { code: "TRACKER_IMPORT_ONLY" });
});

test("dispatch, batch, restore, captures, ratings and dropped titles skip an import-only tracker as a plain skip", async () => {
  connect("trakt", "import_only"); connect("simkl", "import_only");
  for (const state of ["watched", "unwatched"]) {
    const results = await dispatchTrackerWatchState(movie(2), state);
    assert.deepEqual(results.map(({ status, detail }) => [status, /^Import only/.test(detail)]), [["skipped", true], ["skipped", true]]);
  }
  const batch = await dispatchTraktWatchStateBatch([movie(3)], "watched");
  assert.equal(batch.results[0].status, "skipped");
  assert.equal((await replayTraktWatchHistory([{ id: "x", media_type: "movie", title: "Film", tmdb_id: "4", watched_at: "2026-12-01T20:00:00.000Z" }])).skipped, true);
  assert.deepEqual(intents.captureTrackerDestinations({ media_type: "movie", title: "Film", tmdb_id: "5", source: "plex", watched_at: "2026-12-01T20:00:00.000Z" }, "w1"), []);
  const rating = queuePersonalRatingMutation({ media_type: "movie", title: "Film", tmdb_id: "6" }, 8,
    { config: { ratingSync: { enabled: true, providers: { trakt: "bidirectional", simkl: "bidirectional" } } } });
  assert.deepEqual(rating.providers, []);
  dropTitle({ type: "movie", title: "Film", ids: { tmdb: "7" } });
  assert.deepEqual(db.prepare("SELECT DISTINCT write_status FROM dropped_title_tracker_state").all().map((row) => row.write_status), ["import_only"]);
  assert.deepEqual(trackerFullSyncDirections("trakt"), ["import"]);
  assert.deepEqual(writes(), []);
  assert.equal(stored("trakt").lastError, "", "a skip is not a connection error");
});

test("queued work is cancelled by the change and is not sent after changing back; a late failure cannot reopen it", async () => {
  connect("trakt", "two_way");
  recordWatch("old", 10);
  const connection = stored("trakt");
  const queued = intents.createTrackerWriteIntent({ provider: "trakt", connection, media: movie(10), action: "watched", watchRecordId: "old", now: Date.now() - 1000 });
  const sending = intents.createTrackerWriteIntent({ provider: "trakt", connection, media: movie(11), action: "watched", now: Date.now() - 1000 });
  assert.equal(intents.claimTrackerWriteIntent(sending.id), true);
  const result = direction.changeTrackerDirection("trakt", "import_only");
  assert.equal(result.intents, 2);
  intents.finishTrackerWriteIntent(sending.id, "uncertain", "socket closed");
  assert.equal(intentRow(sending.id).status, "cancelled");
  await new Promise((resolve) => setTimeout(resolve, 5));
  direction.changeTrackerDirection("trakt", "two_way");
  assert.equal(intentRow(queued.id).status, "cancelled");
  // The automatic retry sets syncTargets, which is an exception to the older-history rule.
  const [retry] = await dispatchTrackerWatchState(movie(10, { watchRecordId: "old", syncTargets: ["trakt"], trackerHoldApplies: true, source: "plex" }), "watched");
  assert.equal(retry.status, "skipped");
  assert.match(retry.detail, /changed to Two-way/);
  assert.deepEqual(writes(), []);
});

test("after changing back only what Plekt records from then on is sent, whatever its watch date", async () => {
  connect("trakt", "import_only");
  recordWatch("during", 20);
  await new Promise((resolve) => setTimeout(resolve, 5));
  direction.changeTrackerDirection("trakt", "two_way");
  const connection = stored("trakt");
  recordWatch("after", 21, Date.now() + 1);
  assert.match(trackerBacklogSkipReason(connection, movie(20, { watchRecordId: "during", source: "plex" }), "Trakt"), /changed to Two-way/);
  assert.equal(trackerBacklogSkipReason(connection, movie(21, { watchRecordId: "after", source: "plex", watched_at: "2001-01-01T00:00:00.000Z" }), "Trakt"), "");
  // An unwatch today can reuse an older row; the write captured for it shows it is new.
  intents.createTrackerWriteIntent({ provider: "trakt", connection, media: movie(20), action: "unwatched", watchRecordId: "during" });
  assert.equal(trackerBacklogSkipReason(connection, movie(20, { watchRecordId: "during", source: "plex" }), "Trakt", { state: "unwatched" }), "");
});

test("the preview after changing back lists only titles recorded in the import-only period, dated by that watch", async () => {
  connect("trakt", "two_way");
  assert.equal(importOnlyPeriod(stored("trakt")), null);
  recordWatch("before", 30, Date.now() - DAY);
  direction.changeTrackerDirection("trakt", "import_only");
  recordWatch("during", 31, Date.now() + 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  direction.changeTrackerDirection("trakt", "two_way");
  recordWatch("after", 32, Date.now() + 5);
  const period = importOnlyPeriod(stored("trakt"));
  assert.deepEqual(localWatchedItems({ period }).map((item) => item.title), ["Film 31"]);
  assert.equal(localWatchedItems().length, 3);
});

test("a direction change is refused between Trakt's remove and add, and the play ends up on Trakt", async () => {
  connect("trakt", "two_way");
  let refusal = null;
  respond = ({ url }) => {
    if (url.endsWith("/sync/history")) { try { direction.changeTrackerDirection("trakt", "import_only"); } catch (error) { refusal = error.code; } }
  };
  const [result] = await dispatchTrackerWatchState(movie(40), "watched");
  assert.equal(result.status, "success");
  assert.equal(refusal, "TRACKER_DIRECTION_BUSY");
  assert.deepEqual(writes().map(({ url }) => url.split("/sync/")[1]), ["history/remove", "history"]);
  assert.deepEqual(direction.listTrackerReplays("trakt"), []);
  assert.equal(direction.changeTrackerDirection("trakt", "import_only").changed, true);
});

test("an add that fails after the remove keeps the direction until the play is put back, once", async () => {
  for (const send of [(media) => dispatchTrackerWatchState(media, "watched"), (media) => dispatchTraktWatchStateBatch([media], "watched")]) {
    db.prepare("DELETE FROM tracker_connections").run(); db.prepare("DELETE FROM tracker_write_intents").run();
    connect("trakt", "two_way");
    requests = [];
    respond = ({ url }) => (url.endsWith("/sync/history") ? Response.json({}, { status: 400 }) : null);
    await send(movie(41));
    assert.throws(() => direction.changeTrackerDirection("trakt", "import_only"), { code: "TRACKER_DIRECTION_BUSY" });
    assert.equal(await recoverTrackerReplays("trakt"), 0, "still failing: the record stays");
    assert.equal(direction.listTrackerReplays("trakt").length, 1);
    respond = null; requests = [];
    assert.equal(await recoverTrackerReplays("trakt"), 1);
    assert.deepEqual(writes().map(({ url }) => url.split("/sync/")[1]), ["history"]);
    assert.equal(direction.changeTrackerDirection("trakt", "import_only").changed, true);
  }
});

test("recovery after a restart does not add a play that already reached Trakt, and leaves a running one alone", async () => {
  connect("trakt", "two_way");
  const media = movie(42);
  const id = direction.beginTrackerReplay("trakt", stored("trakt"), "title", [media]);
  assert.equal(await recoverTrackerReplays("trakt"), 0, "its process is still running");
  db.prepare("UPDATE tracker_replays SET lease_until=0 WHERE id=?").run(id);
  respond = ({ method }) => (method === "GET" ? Response.json([{ id: 9, watched_at: media.watched_at, type: "movie", movie: { title: media.title, ids: { tmdb: 42 } } }]) : null);
  assert.equal(await recoverTrackerReplays("trakt"), 1);
  assert.deepEqual(writes(), []);
  assert.deepEqual(direction.listTrackerReplays("trakt"), []);
});

test("the activity summary names Import only as the reason, not the historical rule", () => {
  const skipped = (target, detail) => ({ target, status: "skipped", decision: "skipped_by_policy", detail });
  const note = policySkipNote([skipped("Plex", "Historical sync is off"), skipped("Simkl", direction.IMPORT_ONLY_REASON)], (entries) => entries.map(({ target }) => target).join(" & "));
  assert.equal(note, "Plex skipped by the historical sync policy; Simkl skipped because it is Import only");
});

test("signing in again keeps the stored direction; a backup keeps it and an older backup is two-way", () => {
  connect("trakt", "import_only");
  connect("trakt", "two_way");
  assert.equal(stored("trakt").syncDirection, "import_only");
  trackers.saveTrackerConnection({ provider: "trakt", clientId: "c", remoteUserId: "other", accessToken: "a", refreshToken: "b", syncDirection: "two_way" });
  assert.equal(stored("trakt").syncDirection, "import_only", "another account keeps it too");
  const backup = getFullBackup();
  const documents = JSON.parse(JSON.stringify((backup.collections || backup.data || backup).trackerConnections));
  importCollectionBatch("trackerConnections", documents, { reset: true });
  assert.equal(stored("trakt").syncDirection, "import_only");
  for (const { data } of documents) for (const key of ["sync_direction", "writes_allowed_since", "import_only_since", "direction_epoch"]) delete data[key];
  importCollectionBatch("trackerConnections", documents, { reset: true });
  assert.deepEqual([stored("trakt").syncDirection, stored("trakt").directionEpoch], ["two_way", 0]);
});

test("the upgrade makes existing connections two-way and expires unfinished sign-ins", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { MIGRATIONS_FROM_64 } = await import("../server/src/migrationsFrom64.js").then((module) => ({ MIGRATIONS_FROM_64: Object.values(module).find(Array.isArray) }));
  const old = new Database(":memory:");
  old.exec("CREATE TABLE tracker_connections (id TEXT, provider TEXT); INSERT INTO tracker_connections VALUES ('a','trakt'); CREATE TABLE tracker_auth_flows (id TEXT, status TEXT); INSERT INTO tracker_auth_flows VALUES ('p','pending'),('d','completed')");
  const migration = MIGRATIONS_FROM_64.find(({ id }) => id === 93);
  migration.up(old); migration.up(old);
  assert.deepEqual({ ...old.prepare("SELECT sync_direction, direction_epoch FROM tracker_connections").get() }, { sync_direction: "two_way", direction_epoch: 0 });
  assert.deepEqual(old.prepare("SELECT status FROM tracker_auth_flows ORDER BY id").all().map(({ status }) => status), ["completed", "expired"]);
  old.close();
});
