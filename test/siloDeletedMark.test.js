// A watch that came from a manual mark in Silo stays deleted while Silo still shows the old mark (Decision 93).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-deleted-mark-");
const { handleSiloUserStateEvent, reconcileSiloStateForConnection } = await import("../server/src/utils/siloStateReconciler.js");
const { enqueueManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { getSiloStateObservation, upsertSiloStateObservation } = await import("../server/src/utils/siloSyncRepo.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");

const HOUR = 3_600_000;
const START = Date.now() - HOUR;
let sequence = 0;

function fixture({ mode = "now", episode = false, realReviews = false } = {}) {
  sequence += 1;
  const id = `item${sequence}`;
  const seriesId = `series${sequence}`;
  const connection = { provider: "silo", connectionId: `silo-${sequence}`, serverId: "host", profileId: "profile", apiKey: "key", baseUrl: "http://192.168.1.50:8080" };
  const scope = { connectionId: connection.connectionId, siloServerId: "host", profileId: "profile" };
  const f = { mark: { played: true, at: START - HOUR, position: 0 }, reviews: 0, reads: [], fail: false, title: `Deleted Mark ${sequence}` };
  const state = () => ({ played: f.mark.played });
  const series = () => ({ content_id: seriesId, type: "series", title: f.title, tvdb_id: `77${sequence}`, library_id: "lib", user_state: { played: f.mark.played, watched_count: f.mark.played ? 1 : 0, unplayed_count: f.mark.played ? 0 : 1 } });
  const item = () => (episode
    ? { content_id: id, type: "episode", title: "Pilot", series_id: seriesId, series_title: f.title, season_number: 1, episode_number: 1, tvdb_id: `88${sequence}`, library_id: "lib", user_state: state() }
    : { content_id: id, type: "movie", title: f.title, tmdb_id: `99${sequence}`, library_id: "lib", user_state: state() });
  const deps = {
    logger: () => {}, siloConnectedAt: () => START - 100 * HOUR, watchImportMode: () => mode,
    fetchSiloUserLibraries: async () => [{ id: "lib" }],
    fetchSiloPaged: async () => ({ items: episode ? [series(), item()] : [item()], nextCursor: "" }),
    fetchSiloCatalogItemDetail: async ({ contentId }) => ({ item: contentId === seriesId ? series() : item() }),
    fetchSiloSeriesSeasons: async () => ({ items: [] }),
    fetchAllSiloProgress: async () => ({ items: [], truncated: false }),
    fetchSiloCompletedSince: async ({ sinceMs }) => {
      f.reads.push(sinceMs);
      if (f.fail) throw Object.assign(new Error("Silo is busy"), { status: 503 });
      return new Map(f.mark.played && f.mark.at >= sinceMs ? [[id, { at: f.mark.at, positionSeconds: f.mark.position }]] : []);
    },
    resolveOrderMediaForPolling: async (media) => media,
    enqueueManualWatchReview: (media, extra) => { f.reviews += 1; return realReviews ? enqueueManualWatchReview(media, extra) : { queued: true }; },
    getCachedHistory: async () => [{ show_title: f.title, title: f.title, season: 1, episode: 2, watched_at: "2026-06-01T20:00:00.000Z" }],
    canSourceSendState: () => true, recordSyncHistory: async () => {},
    applyWatchedTransition: async (media) => {
      const ids = media.ids || {};
      const record = await repo.insertWatchRecord({
        title: media.title, media_type: media.type, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb, show_title: media.showTitle, season: media.season, episode: media.episode,
        watched_at: media.watched_at, source: "silo", watch_provenance: JSON.stringify(media.watchProvenance),
      });
      repo.upsertPlaystateForMediaSync(media, "watched");
      return { inserted: true, record };
    },
  };
  const options = (now) => ({ deps, now, selectedLibraryIds: ["lib"] });
  f.scan = (now = Date.now()) => reconcileSiloStateForConnection(connection, {}, null, options(now));
  f.event = (now = Date.now()) => handleSiloUserStateEvent(connection, { content_id: id, profile_id: "profile" }, {}, null, options(now));
  f.rows = () => db.prepare("SELECT id FROM watch_history WHERE json_extract(watch_provenance, '$.item_id') = ?").all(id);
  f.source = () => getSiloStateObservation({ ...scope, contentId: id })?.lastSource;
  f.positionCleared = () => upsertSiloStateObservation({ ...scope, contentId: id, mediaType: "movie", played: false, positionSeconds: 0, lastSource: "writeback" });
  f.forget = () => db.prepare("DELETE FROM silo_state_observations WHERE connection_id = ?").run(connection.connectionId);
  f.importAndDelete = async (remove = (row) => repo.deleteWatchDate(row.id)) => {
    await f.scan(START);
    const rows = f.rows();
    assert.equal(rows.length, 1, "the mark is imported once");
    await remove(rows[0]);
    assert.equal(f.rows().length, 0);
  };
  return f;
}

for (const episode of [false, true]) {
  const kind = episode ? "episode" : "movie";
  test(`a deleted ${kind} mark stays deleted on later scans and events`, async () => {
    const f = fixture({ episode });
    await f.importAndDelete();
    await f.scan();
    await f.scan(Date.now() + HOUR);
    await f.event(Date.now() + 2 * HOUR);
    assert.equal(f.rows().length, 0);
    assert.equal(f.source(), "suppressed_deleted");
  });

  test(`a deleted ${kind} mark stays deleted when Plekt's saved Silo state is lost`, async () => {
    const f = fixture({ episode });
    await f.importAndDelete();
    f.forget();
    await f.scan();
    assert.equal(f.rows().length, 0);
  });
}

test("unmarking and marking again brings the watch back", async () => {
  const f = fixture();
  await f.importAndDelete();
  await f.scan();
  f.mark = { played: false, at: 0, position: 0 };
  await f.scan(Date.now() + HOUR);
  f.mark = { played: true, at: Date.now() + HOUR + 60_000, position: 0 };
  await f.scan(Date.now() + 2 * HOUR);
  assert.equal(f.rows().length, 1);
});

test("a new mark between two scans is seen by its Silo date, a partial replay is not", async () => {
  const f = fixture();
  await f.importAndDelete();
  await f.scan();
  f.mark = { played: true, at: Date.now() + 60_000, position: 300 };
  await f.scan(Date.now() + HOUR);
  assert.equal(f.rows().length, 0, "a partial replay is no new watch");
  f.mark = { played: true, at: Date.now() + HOUR + 60_000, position: 0 };
  await f.scan(Date.now() + 2 * HOUR);
  assert.equal(f.rows().length, 1);
});

test("a failed list read guesses nothing and is retried", async () => {
  const f = fixture();
  await f.importAndDelete();
  f.fail = true;
  await assert.rejects(f.scan(), /busy/);
  assert.equal(f.rows().length, 0);
  f.fail = false;
  await f.scan();
  assert.equal(f.rows().length, 0);
});

test("later scans only read back to the last one, and titles never deleted read nothing", async () => {
  const f = fixture();
  await f.importAndDelete();
  const later = Date.now() + HOUR;
  await f.scan(later);
  f.reads.length = 0;
  await f.scan(later + HOUR);
  assert.deepEqual(f.reads, [Math.floor(later / 1000) * 1000]);
  const other = fixture();
  await other.scan(START);
  other.reads.length = 0;
  await other.scan();
  assert.deepEqual(other.reads, []);
  assert.equal(other.rows().length, 1);
});

test("review mode does not ask about a deleted mark again", async () => {
  const g = fixture({ mode: "review" });
  await g.scan(START);
  assert.equal(g.reviews, 1);
  const media = { source: "silo", title: g.title, type: "movie", ids: { tmdb: `99${sequence}` } };
  const saved = await repo.insertWatchRecord({ title: g.title, media_type: "movie", tmdb_id: `99${sequence}`, source: "silo", watched_at: new Date(START).toISOString() });
  await repo.deleteWatchDate(saved.id);
  assert.ok(repo.lastDeletedWatchAt(media) > 0);
  assert.equal(repo.lastDeletedWatchAt({ ...media, source: "plex" }), 0, "other servers are not affected");
  await g.scan();
  assert.equal(g.reviews, 1);
});

for (const [name, episode, remove] of [
  ["a movie", false, (row) => repo.deleteMediaByWatchId(row.id, { mediaType: "movie" })],
  ["a show", true, (row) => repo.deleteMediaByWatchId(row.id, { mediaType: "show" })],
  ["one history row", false, (row) => repo.deleteWatchRecordById(row.id, { byUser: true })],
]) {
  test(`deleting ${name} keeps its old mark out too`, async () => {
    const f = fixture({ episode });
    await f.importAndDelete(remove);
    await f.scan();
    assert.equal(f.rows().length, 0);
  });
}

test("a cleared resume position does not count as unmarking", async () => {
  const f = fixture();
  await f.importAndDelete();
  f.positionCleared();
  await f.scan();
  assert.equal(f.rows().length, 0);
});

test("in review mode a new mark asks again after an approved review", async () => {
  const f = fixture({ mode: "review", realReviews: true });
  const review = () => db.prepare("SELECT id, status FROM manual_watch_reviews WHERE title = ?").get(f.title);
  await f.scan(START);
  db.prepare("UPDATE manual_watch_reviews SET status = 'approved' WHERE id = ?").run(review().id);
  const saved = await repo.insertWatchRecord({ title: f.title, media_type: "movie", tmdb_id: `99${sequence}`, source: "silo", watched_at: new Date(START).toISOString() });
  await repo.deleteWatchDate(saved.id);
  await f.scan();
  assert.equal(review().status, "approved");
  f.mark = { played: true, at: Date.now() + 60_000, position: 0 };
  await f.scan(Date.now() + HOUR);
  assert.equal(review().status, "pending");
});

test("in episode_timing mode a new mark returns although it gets the same calculated date", async () => {
  const f = fixture({ mode: "episode_timing", episode: true });
  await f.importAndDelete();
  await f.scan();
  assert.equal(f.rows().length, 0, "the old mark is held");
  f.mark = { played: true, at: Date.now() + 60_000, position: 0 };
  await f.scan(Date.now() + HOUR);
  assert.equal(f.rows().length, 1);
  const { watched_at: watchedAt } = db.prepare("SELECT watched_at FROM watch_history WHERE id = ?").get(f.rows()[0].id);
  const exact = db.prepare("SELECT COUNT(*) AS n FROM deleted_watch_suppressions WHERE source = 'silo' AND watched_at = ?").get(watchedAt).n;
  assert.ok(exact > 0, "the date equals the deleted one");
});
