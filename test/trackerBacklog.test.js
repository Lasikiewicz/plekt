import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tracker-backlog-");
const { db, toJson } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const inbox = await import("../server/src/utils/trackers/simklObservations.js");
const { pollConnectedTrackers, partitionBacklogUnwatches } = await import("../server/src/utils/trackerSync.js");
const { syncSimklObservations } = await import("../server/src/utils/trackers/simklSync.js");
const { trackerMediaKey } = await import("../server/src/utils/traktClient.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { parseDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");

const DAY = 24 * 60 * 60_000;
const originalFetch = globalThis.fetch;
// The test clock only ever moves forward: request pacing would wait out a clock that jumped back.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const advanceMinutes = (minutes) => { clockOffset += minutes * 60_000; };
const movie = (tmdb, title) => ({ type: "movie", mediaType: "movie", title, ids: { tmdb }, isValid: true });
const futurama = (season, episode) => ({ type: "episode", mediaType: "episode", title: `Futurama - S0${season}E0${episode}`, showTitle: "Futurama", season, episode, ids: { tvdb: "73871" }, isValid: true });
const stateOf = async (media) => (await repo.getPlaystateForMedia(media))?.state || null;
const connect = (provider) => trackers.saveTrackerConnection({ provider, clientId: "client", clientSecret: "secret", remoteUserId: "user-1", remoteUsername: "tester",
  accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 30 * DAY, baselineComplete: true });

// A DVD-order show: aired S02E01 has no DVD entry, so nothing proves which episode "S02E01" means.
const ep = (id, season, episode) => ({ id, seriesId: 73871, season, episode, name: `Episode ${id}`, air_date: "2000-01-01", overview: "", still_path: null, runtime: 22 });
function seedDvdShow() {
  const show = { tvdbId: 73871, fetchedAt: Date.now() + 60 * 60_000, labels: {}, orders: { official: [ep(131183, 2, 1), ep(131187, 2, 5)], dvd: [ep(131187, 2, 1)], absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [] } };
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)").run("order_catalogue_v4_73871", "73871", "Futurama", toJson(show), show.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource("73871", "tvdb", { rowNumbering: "tvdb" });
}

const requests = [];
const movieRow = (tmdb, title, watchedAt) => ({ plays: 1, last_watched_at: watchedAt, movie: { title, year: 2020, ids: { trakt: Number(tmdb), tmdb: Number(tmdb) } } });
function traktReads({ movies = [], shows = [], playedMovies = [], playedEpisodes = [] } = {}) {
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    requests.push(`${options.method || "GET"} ${href}`);
    const page = /[?&]page=(\d+)/.exec(href)?.[1];
    if (href.includes("/sync/watched/movies")) return Response.json(movies);
    if (href.includes("/sync/watched/shows")) return Response.json(shows);
    if (href.includes("/sync/history/movies")) return Response.json(page > 1 ? [] : playedMovies);
    if (href.includes("/sync/history/episodes")) return Response.json(page > 1 ? [] : playedEpisodes);
    if (href.includes("/users/hidden/")) return Response.json([]);
    throw new Error(`Unexpected request ${href}`);
  };
}
const writes = () => requests.filter((line) => !line.startsWith("GET "));

test.beforeEach(async () => {
  requests.length = 0;
  for (const table of ["tracker_observations", "tracker_observation_cursors", "tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "watch_history", "playstate", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM settings WHERE id LIKE 'episode-order:%'").run();
  await saveMediaConfig({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: { disabled: false, baseUrl: "http://emby.invalid", apiKey: "test", userId: "test" } });
  saveProviderLibraryMonitoring("emby", { serverId: "emby-srv", selectedIds: ["lib"] });
});
test.after(() => { globalThis.fetch = originalFetch; db.close(); });

async function seedMissingFromTrakt(media, lastSeenAt) {
  await repo.upsertPlaystateForMedia(media, "watched", "2026-01-01T00:00:00.000Z", { skipInvalidate: true });
  await repo.insertWatchRecord(repo.mediaToWatchRecord({ ...media, watched_at: "2026-01-01T00:00:00.000Z" }, "plex"), { skipInvalidate: true });
  trackers.replaceTrackerSnapshot("trakt", [{ mediaKey: trackerMediaKey(media), media, watchedAt: Date.parse("2026-01-01T00:00:00.000Z") }]);
  db.prepare("UPDATE tracker_connections SET last_snapshot_at=? WHERE provider='trakt'").run(lastSeenAt);
  db.prepare("UPDATE playstate SET updated_at=?").run(lastSeenAt);
}

test("the gap is measured from the last good check, and only a gap of over a day keeps the watch", () => {
  const now = Date.parse("2026-12-23T06:00:00Z");
  const item = (mediaKey, age) => ({ mediaKey, lastSeenAt: now - age });
  const { recent, kept } = partitionBacklogUnwatches([item("a", 60_000), item("b", DAY), item("c", DAY + 1), item("d", 7 * DAY)], now);
  assert.deepEqual(recent.map((i) => i.mediaKey), ["a", "b"]);
  assert.deepEqual(kept.map((i) => i.mediaKey), ["c", "d"]);
});

test("a Trakt removal found after a long gap stays watched, sends nothing and does not come back on later polls", async () => {
  connect("trakt");
  const media = movie("501", "Gone while checks failed");
  await seedMissingFromTrakt(media, Date.now() - 6 * DAY);
  traktReads();
  for (const minutes of [0, 11, 11]) {
    advanceMinutes(minutes);
    const result = await pollConnectedTrackers({ provider: "trakt" });
    assert.equal(result.unwatched, 0);
    assert.equal(result.deferredUnwatched, 0, "a kept watch is not held for another look");
    assert.equal(await stateOf(media), "watched");
  }
  assert.equal(trackers.listTrackerItemStates("trakt").length, 0);
  assert.deepEqual(writes(), []);
  assert.ok(requests.every((line) => line.includes("trakt")), "no media server was contacted");
});

test("a Trakt removal made while checks work still waits out the grace period and then unwatches", async () => {
  connect("trakt");
  const media = movie("502", "Removed today");
  await seedMissingFromTrakt(media, Date.now() - 2 * 60 * 60_000);
  await saveMediaConfig({ plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } });
  traktReads();
  const first = await pollConnectedTrackers({ provider: "trakt" });
  assert.deepEqual([first.unwatched, first.deferredUnwatched], [0, 1], "the Held back guard still applies");
  advanceMinutes(11);
  const second = await pollConnectedTrackers({ provider: "trakt" });
  assert.equal(second.unwatched, 1);
  assert.equal(await stateOf(media), "unwatched");
});

test("a title unchanged for days while checks work is still unwatched when Trakt removes it", async () => {
  connect("trakt");
  await saveMediaConfig({ plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } });
  const media = movie("505", "Unchanged for days");
  await seedMissingFromTrakt(media, Date.now());
  const written = db.prepare("SELECT last_seen_at FROM tracker_item_state WHERE provider='trakt'").pluck();
  const writtenAt = written.get();
  for (let check = 0; check < 4; check += 1) {
    traktReads({ movies: [movieRow("505", media.title, "2026-01-01T00:00:00.000Z")] });
    advanceMinutes(20 * 60);
    await pollConnectedTrackers({ provider: "trakt" });
  }
  assert.ok(trackers.listTrackerItemStates("trakt")[0].lastSeenAt - writtenAt > 3 * DAY);
  traktReads();
  advanceMinutes(1);
  assert.equal((await pollConnectedTrackers({ provider: "trakt" })).deferredUnwatched, 1);
  advanceMinutes(11);
  assert.equal((await pollConnectedTrackers({ provider: "trakt" })).unwatched, 1);
  assert.equal(await stateOf(media), "unwatched");
});

test("a gap of over a day full of failed checks is still a gap", async () => {
  connect("trakt");
  const media = movie("506", "Gone during an outage");
  await seedMissingFromTrakt(media, Date.now());
  globalThis.fetch = async () => Response.json({ error: "bad request" }, { status: 400 });
  for (let check = 0; check < 4; check += 1) {
    advanceMinutes(7 * 60);
    await pollConnectedTrackers({ provider: "trakt" }).catch(() => null);
    assert.ok(trackers.getTrackerConnection("trakt").lastError);
  }
  assert.ok(Date.now() - trackers.getTrackerConnection("trakt").lastPolledAt < DAY, "a failed check counts as a poll");
  requests.length = 0;
  traktReads();
  for (const minutes of [1, 11, 11]) {
    advanceMinutes(minutes);
    assert.equal((await pollConnectedTrackers({ provider: "trakt" })).unwatched, 0);
  }
  assert.equal(await stateOf(media), "watched");
  assert.deepEqual(writes(), []);
});

test("one refused episode does not stop the rest of the Trakt poll or the play history import", async () => {
  connect("trakt");
  db.prepare("UPDATE tracker_connections SET connected_at=? WHERE provider='trakt'").run(Date.parse("2026-01-01T00:00:00Z"));
  await saveMediaConfig({ plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } });
  await repo.upsertPlaystateForMedia(futurama(2, 1), "unwatched", "2026-01-02T00:00:00.000Z", { skipInvalidate: true });
  seedDvdShow();
  const watchedAt = "2026-06-01T10:00:00.000Z";
  const show = { title: "Futurama", year: 1999, ids: { trakt: 1, tvdb: 73871 } };
  const play = (id, extra) => ({ id, watched_at: watchedAt, action: "watch", ...extra });
  traktReads({
    movies: [movieRow("503", "Behind the refusal", watchedAt)],
    shows: [{ show, seasons: [{ number: 2, episodes: [{ number: 1, plays: 1, last_watched_at: watchedAt }] }] }],
    playedEpisodes: [play(9001, { type: "episode", show, episode: { season: 2, number: 1, title: "x", ids: {} } })],
    playedMovies: [play(9002, { type: "movie", movie: { title: "Only in history", year: 2020, ids: { trakt: 504, tmdb: 504 } } })],
  });
  const result = await pollConnectedTrackers({ provider: "trakt" });
  assert.equal(result.watched, 1);
  assert.equal(result.deferredWatched, 1);
  assert.equal(await stateOf(movie("503")), "watched");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE tmdb_id='504'").get().n, 1, "history behind the refused play is imported");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE tvdb_id='73871'").get().n, 0, "the refused episode is never guessed");
  const connection = trackers.getTrackerConnection("trakt");
  assert.ok(!connection.lastError);
  assert.equal(trackers.listTrackerItemStates("trakt").find((i) => i.media.season === 2).remoteWatchedAt, null, "it is tried again on the next poll");
});

const cursor = "2026-10-21T12:00:00Z";
function simklWaiting(items, { waited = 0 } = {}) {
  const connection = connect("simkl");
  const envelope = (at, watched, complete) => ({ watched, ratings: [], review: [], activities: { all: at }, cursor: at, complete, absenceReconciliation: false });
  inbox.persistSimklObservations(connection, envelope(cursor, [], true));
  const later = "2026-10-21T13:00:00Z";
  inbox.persistSimklObservations(connection, envelope(later, items.map(([media, watchedAt]) => ({ media, watchedAt: Date.parse(watchedAt), timestampProvenance: "observed" })), false), { expectedCursor: cursor });
  db.prepare("UPDATE tracker_observations SET created_at=created_at-?").run(waited);
  globalThis.fetch = async (url, options = {}) => {
    requests.push(`${options.method || "GET"} ${url}`);
    if (new URL(url).pathname === "/sync/activities") return Response.json({ all: later });
    throw new Error("blocked");
  };
  return connection;
}
const toServers = () => requests.filter((line) => !line.includes("/sync/activities"));

test("a Simkl watch that waited over a day is added to Plekt only, settled so nothing sends it later", async () => {
  simklWaiting([[movie("601", "Waited"), "2021-03-05T22:48:00.000Z"]], { waited: 2 * DAY });
  const result = await syncSimklObservations({ trigger: "user" });
  assert.deepEqual([result.watched, result.pending], [1, 0]);
  assert.equal(await stateOf(movie("601")), "watched");
  assert.deepEqual(toServers(), [], "no media server or other tracker was contacted");
  const row = db.prepare("SELECT * FROM watch_history WHERE tmdb_id='601'").get();
  assert.equal(row.watched_at, "2021-03-05T22:48:00.000Z");
  assert.match(row.sync_dispatch_telemetry, /waited over a day/);
  assert.match(row.sync_dispatch_telemetry, /not re-propagated/, "the marker the dispatch sweep treats as settled");
  assert.equal(parseDispatchTelemetry(row.sync_dispatch_telemetry).status, "skipped");
});

test("a fresh Simkl watch still goes to the media servers", async () => {
  simklWaiting([[movie("602", "Fresh"), "2026-10-20T20:00:00.000Z"]]);
  await syncSimklObservations({ trigger: "user" });
  assert.equal(await stateOf(movie("602")), "watched");
  assert.ok(toServers().some((line) => line.includes("emby.invalid")));
});

test("a Plekt unwatch newer than the Simkl watch date wins and the old watch stops waiting; an older one does not", async () => {
  const connection = simklWaiting([[movie("603", "Unwatched later"), "2026-10-14T23:23:00.000Z"], [movie("604", "Watched again"), "2026-10-14T23:23:00.000Z"]], { waited: 2 * DAY });
  for (const id of ["603", "604"]) await repo.upsertPlaystateForMedia(movie(id, `Movie ${id}`), "unwatched", "2026-10-15T00:00:00.000Z", { skipInvalidate: true });
  db.prepare("UPDATE playstate SET updated_at=? WHERE tmdb_id='603'").run(Date.parse("2026-11-11T15:20:00Z"));
  db.prepare("UPDATE playstate SET updated_at=? WHERE tmdb_id='604'").run(Date.parse("2026-10-01T00:00:00Z"));
  await syncSimklObservations({ trigger: "user" });
  assert.equal(await stateOf(movie("603")), "unwatched");
  assert.equal(await stateOf(movie("604")), "watched");
  assert.equal(inbox.pendingSimklObservations(connection).length, 0);
  assert.deepEqual(toServers(), []);
});

test("one refused episode does not stop the Simkl watches behind it, and its own numbers settle nothing", async () => {
  await repo.upsertPlaystateForMedia(futurama(2, 1), "unwatched", "2026-10-15T00:00:00.000Z", { skipInvalidate: true });
  seedDvdShow();
  const connection = simklWaiting([[futurama(2, 1), "2026-10-14T23:23:00.000Z"], [movie("605", "Behind"), "2026-10-14T23:23:00.000Z"]]);
  await syncSimklObservations({ trigger: "user" });
  assert.equal(await stateOf(movie("605")), "watched");
  assert.deepEqual(inbox.pendingSimklObservations(connection).map((row) => row.observation.media.title), ["Futurama - S02E01"]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history WHERE tvdb_id='73871'").get().n, 0);
});
