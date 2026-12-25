import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-trakt-restore-add-only-");
const { db } = await import("../server/src/db.js");
const { saveTrackerConnection, listTrackerItemStates, replaceTrackerSnapshot, updateTrackerConnectionStatus } = await import("../server/src/utils/trackerConnectionRepo.js");
const { replayTraktWatchHistory, retryTraktRestoreItem } = await import("../server/src/utils/trackerDispatcher.js");
const { createTrackerWriteIntent, trackerRetryRecordIds } = await import("../server/src/utils/trackerWriteIntents.js");
const { traktNeedsRetry } = await import("../server/src/utils/syncDispatchQueue.js");
const { formatDispatchTelemetryText } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { createWatchHistoryBackup } = await import("../server/src/utils/watchHistoryBackups.js");
const { handleWatchBackups } = await import("../server/src/routes/backups.js");
const { loadRuntimeState } = await import("../server/src/utils/configStore.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; db.close(); });

const JAN = "2024-01-05T20:00:00.000Z";
const FEB = "2024-02-06T20:00:00.000Z";
const MAR = "2024-03-07T20:00:00.000Z";

// A Trakt account in memory. Anything that is not Trakt history is refused.
const trakt = { plays: [], removals: 0, posts: 0, failOnPost: 0, nextId: 1, malformed: false, rejectTmdb: "" };
const idsMatch = (a = {}, b = {}) => ["imdb", "tmdb", "tvdb"].some((key) => a[key] && b[key] && String(a[key]) === String(b[key]));
function seedMovie(tmdb, watchedAt) {
  trakt.plays.push({ id: trakt.nextId++, watched_at: watchedAt, type: "movie", movie: { title: `Movie ${tmdb}`, year: 2000, ids: { trakt: Number(tmdb) + 1000, imdb: `tt${tmdb}`, tmdb: Number(tmdb) } } });
}
function reset(plays = []) {
  Object.assign(trakt, { plays: [], removals: 0, posts: 0, failOnPost: 0, malformed: false, rejectTmdb: "" });
  for (const [tmdb, watchedAt] of plays) seedMovie(tmdb, watchedAt);
  db.prepare("DELETE FROM tracker_write_intents").run();
  db.prepare("DELETE FROM tracker_item_state").run();
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM playstate").run();
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, options = {}) => {
  const href = new URL(String(url));
  assert.equal(href.host, "api.trakt.tv", `unexpected request to ${href.host}`);
  if (href.pathname.endsWith("/sync/history/remove")) { trakt.removals += 1; trakt.plays = []; return json({ deleted: {}, not_found: {} }); }
  if (href.pathname === "/sync/history" && options.method === "POST") {
    trakt.posts += 1;
    if (trakt.failOnPost === trakt.posts) return json({ error: "down" }, 500);
    const body = JSON.parse(options.body);
    const rejected = [];
    for (const movie of body.movies || []) {
      const tmdb = String(movie.ids.tmdb);
      if (tmdb === trakt.rejectTmdb) rejected.push({ ids: movie.ids });
      else seedMovie(tmdb, movie.watched_at);
    }
    return json({ added: { movies: 1 }, not_found: { movies: rejected } });
  }
  if (href.pathname.startsWith("/sync/history/")) {
    if (trakt.malformed) return json(null);
    const kind = href.pathname.endsWith("movies") ? "movie" : "episode";
    const from = Date.parse(href.searchParams.get("start_at") || "") || -Infinity;
    const to = Date.parse(href.searchParams.get("end_at") || "") || Infinity;
    return json(trakt.plays.filter((play) => play.type === kind && Date.parse(play.watched_at) >= from && Date.parse(play.watched_at) <= to));
  }
  throw new Error(`Unexpected Trakt request: ${href}`);
};

function connect() {
  saveTrackerConnection({ provider: "trakt", status: "connected", clientId: "client", clientSecret: "secret", accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 3_600_000 });
  updateTrackerConnectionStatus("trakt", { baselineComplete: true });
}
const row = (tmdb, watchedAt, suffix = "") => ({ id: `row-${tmdb}${suffix}`, media_type: "movie", title: `Movie ${tmdb}`, imdb_id: `tt${tmdb}`, tmdb_id: String(tmdb), watched_at: watchedAt, sync_action: "watched" });
const dates = (tmdb) => trakt.plays.filter((play) => String(play.movie.ids.tmdb) === String(tmdb)).map((play) => play.watched_at).sort();
const detailsResolver = async () => null;
const replay = (rows, options = {}) => replayTraktWatchHistory(rows, { detailsResolver, ...options });

function insertRow({ id, tmdb, watchedAt, action = "watched", telemetry = "Dispatch status: success" }) {
  db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,sync_action,sync_dispatch_telemetry,media_key,created_at,updated_at)
    VALUES (?,?,?,'movie',?,'manual',?,?,?,?,?,?,?)`)
    .run(id, `Movie ${tmdb}`, `movie ${tmdb}`, watchedAt, `tt${tmdb}`, String(tmdb), action, telemetry, `movie:imdb:tt${tmdb}`, Date.now(), Date.now());
}

const makeRes = () => ({ statusCode: 200, body: null, setHeader() {}, set() { return this; }, cookie() { return this; }, getHeader() {},
  status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; },
  send(value) { this.body = typeof value === "string" ? JSON.parse(value) : value; return this; }, end() { return this; } });
const makeReq = (body, cookies = {}) => {
  const headers = { host: "localhost:5055", origin: "http://localhost:5055" };
  return { method: "POST", headers, query: {}, body: Buffer.from(JSON.stringify(body)), cookies, get: (name) => headers[String(name).toLowerCase()] };
};
let claimed = false;
async function restoreThroughApi(filename, clearMode) {
  if (!claimed) {
    const res = makeRes();
    await handleAuthClaim(makeReq({ username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" }), res);
    assert.equal(res.statusCode, 200);
    claimed = true;
  }
  const res = makeRes();
  await handleWatchBackups(makeReq({ action: "restore", filename, clearMode }, { [sessionCookieName()]: signSession("rootadmin") }), res);
  assert.equal(res.statusCode, 202, JSON.stringify(res.body));
  for (let i = 0; i < 400; i += 1) {
    const state = await loadRuntimeState();
    if (state.restoreSyncSummary) return state.restoreSyncSummary;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("restore did not finish");
}

for (const clearMode of ["reconcile", "wipe"]) {
  test(`a ${clearMode} restore keeps Trakt-only plays and adds only what is missing`, async () => {
    connect();
    reset([["1", JAN], ["2", FEB]]);
    insertRow({ id: "a", tmdb: 2, watchedAt: FEB });
    insertRow({ id: "b", tmdb: 3, watchedAt: MAR });
    const backup = await createWatchHistoryBackup({ reason: "test" });
    const summary = await restoreThroughApi(backup.name, clearMode);
    assert.equal(summary.success, true, JSON.stringify(summary));
    assert.equal(trakt.removals, 0, "a restore never sends a removal to Trakt");
    assert.deepEqual([dates(1), dates(2), dates(3)], [[JAN], [FEB], [MAR]]);
  });
}

test("restoring twice adds nothing the second time and both real plays are kept", async () => {
  connect();
  reset([["1", JAN]]);
  const rows = [row(5, JAN, "a"), row(5, MAR, "b"), row(1, JAN)];
  const first = await replay(rows);
  assert.equal(first.replayed, 2);
  assert.deepEqual(dates(5), [JAN, MAR]);
  const posts = trakt.posts;
  const second = await replay(rows);
  assert.equal(second.replayed, 0);
  assert.equal(second.alreadyOnTrakt, 3);
  assert.equal(trakt.posts, posts);
  assert.equal(trakt.removals, 0);
});

test("a title Trakt already has on another date is left as it is", async () => {
  connect();
  reset([["7", MAR], ["8", JAN], ["8", FEB]]);
  const result = await replay([row(7, JAN), row(8, JAN)]);
  assert.equal(result.replayed, 0);
  assert.equal(result.leftOnOtherDate, 1);
  assert.deepEqual([dates(7), dates(8)], [[MAR], [JAN, FEB]]);
  assert.equal(trakt.posts, 0);
});

test("a failure part way removes nothing and the next restore finishes, repeat plays included", async () => {
  connect();
  reset([["1", JAN]]);
  const rows = [row(5, JAN, "a"), row(5, MAR, "b"), row(6, FEB)];
  trakt.failOnPost = 2;
  await assert.rejects(replay(rows));
  assert.deepEqual([dates(1), dates(5)], [[JAN], [JAN]]);
  trakt.failOnPost = 0;
  await replay(rows);
  assert.deepEqual([dates(1), dates(5), dates(6)], [[JAN], [JAN, MAR], [FEB]]);
  assert.equal(trakt.removals, 0);
});

test("a cancelled restore removes nothing and can be run again", async () => {
  connect();
  reset([["1", JAN]]);
  const rows = [row(5, JAN, "a"), row(5, MAR, "b")];
  await assert.rejects(replay(rows, { shouldCancel: async () => trakt.posts >= 1 }), { code: "restore_cancelled" });
  assert.deepEqual([dates(1), dates(5)], [[JAN], [JAN]]);
  await replay(rows);
  assert.deepEqual([dates(1), dates(5)], [[JAN], [JAN, MAR]]);
  assert.equal(trakt.removals, 0);
});

test("a repeat play Trakt accepted but did not keep is not sent on every restore", async () => {
  connect();
  reset();
  const rows = [row(5, JAN, "a"), row(5, MAR, "b")];
  await replay(rows);
  // An account with multiple plays turned off keeps one date only.
  trakt.plays = trakt.plays.filter((play) => play.watched_at === MAR);
  const posts = trakt.posts;
  await replay(rows);
  assert.equal(trakt.posts, posts);
});

test("a play the user removed from Trakt after a restore is added again", async () => {
  connect();
  reset();
  await replay([row(5, JAN)]);
  trakt.plays = [];
  await replay([row(5, JAN)]);
  assert.deepEqual(dates(5), [JAN]);
});

test("an unreadable Trakt history stops the restore before anything is added", async () => {
  connect();
  reset([["5", JAN]]);
  trakt.malformed = true;
  await assert.rejects(replay([row(5, JAN)]), /history/);
  assert.equal(trakt.posts, 0);
});

test("the stored Trakt snapshot keeps Trakt-only titles, so the next check does not import them", async () => {
  connect();
  reset([["1", JAN]]);
  const media = { type: "movie", mediaType: "movie", title: "Movie 1", ids: { trakt: 1001, imdb: "tt1", tmdb: 1 } };
  replaceTrackerSnapshot("trakt", [{ mediaKey: "movie:imdb:tt1", media, watchedAt: Date.parse(JAN) }]);
  await replay([row(5, FEB)]);
  const states = new Map(listTrackerItemStates("trakt").map((item) => [item.mediaKey, item]));
  assert.equal(states.get("movie:imdb:tt1").remoteWatchedAt, Date.parse(JAN));
  assert.equal(states.get("movie:imdb:tt5").remoteWatchedAt, Date.parse(FEB));
  assert.equal(states.get("movie:imdb:tt5").lastOutboundState, "watched");
});

test("retrying one restore issue does not add a play Trakt already has", async () => {
  connect();
  reset([["5", JAN]]);
  const landed = await retryTraktRestoreItem(row(5, JAN), { detailsResolver });
  assert.equal(landed.success, true);
  assert.equal(trakt.posts, 0);
  replaceTrackerSnapshot("trakt", [{ mediaKey: "movie:imdb:tt5", media: { type: "movie", title: "Movie 5", ids: { imdb: "tt5" } }, watchedAt: Date.parse(JAN) }]);
  const otherDate = await retryTraktRestoreItem(row(5, MAR), { detailsResolver });
  assert.equal(otherDate.success, true);
  assert.equal(trakt.posts, 0);
  const missing = await retryTraktRestoreItem(row(6, MAR), { detailsResolver });
  assert.equal(missing.success, true);
  assert.deepEqual(dates(6), [MAR]);
  assert.equal(trakt.removals, 0);
});

test("an unfinished Trakt removal in the backup is not sent after the restore", async () => {
  connect();
  reset([["9", JAN]]);
  const telemetry = formatDispatchTelemetryText({ origin: "manual", action: "unwatched", status: "error", targets: [{ target: "trakt", status: "error", detail: "Trakt request failed with 503" }] });
  insertRow({ id: "gone", tmdb: 9, watchedAt: FEB, action: "unwatched", telemetry });
  assert.equal(traktNeedsRetry(telemetry, "manual"), true, "the row would be retried without the restore");
  const active = db.prepare("SELECT id, remote_user_id AS remoteUserId FROM tracker_connections WHERE provider='trakt'").get();
  createTrackerWriteIntent({ provider: "trakt", connection: active, media: { type: "movie", ids: { imdb: "tt9" }, watched_at: FEB }, action: "unwatched", watchRecordId: "gone", status: "retry", dueAt: 1 });
  assert.equal(trackerRetryRecordIds().has("gone"), true);
  const backup = await createWatchHistoryBackup({ reason: "test" });
  await restoreThroughApi(backup.name, "reconcile");
  const restored = db.prepare("SELECT * FROM watch_history WHERE id='gone'").get();
  assert.equal(traktNeedsRetry(restored, "manual"), false);
  assert.equal(trackerRetryRecordIds().has("gone"), false);
  assert.equal(trakt.removals, 0);
  assert.deepEqual(dates(9), [JAN]);
});

test("Trakt not connected is skipped without a request", async () => {
  reset();
  db.prepare("DELETE FROM tracker_connections").run();
  const result = await replay([row(5, JAN)]);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /not connected/);
  assert.equal(trakt.posts, 0);
});
