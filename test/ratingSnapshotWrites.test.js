import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rating-snapshot-writes-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/personalRatingRepository.js");
const { runRatingSync } = await import("../server/src/utils/personalRatingSync.js");

const config = {
  emby: { baseUrl: "https://emby.example.test", apiKey: "key", userId: "user" },
  jellyfin: { baseUrl: "https://jellyfin.example.test", apiKey: "key", userId: "user" },
  ratingSync: { enabled: true, providers: { emby: "bidirectional", jellyfin: "bidirectional" } },
};
const originalFetch = globalThis.fetch;
const realNow = Date.now;
let clock = Date.parse("2026-12-01T00:00:00Z");
test.beforeEach(() => {
  Date.now = () => clock;
  for (const table of ["personal_ratings", "personal_rating_sources", "personal_rating_sync_queue", "personal_rating_sync_runs"]) db.exec(`DELETE FROM ${table}`);
});
test.afterEach(() => { globalThis.fetch = originalFetch; Date.now = realNow; });
test.after(() => db.close());

// Counts every row SQLite inserts, updates or deletes for Emby, whatever statement does it.
db.exec(`CREATE TEMP TABLE rating_writes (media_key TEXT);
  CREATE TEMP TRIGGER rating_write_insert AFTER INSERT ON main.personal_rating_sources WHEN NEW.provider = 'emby' BEGIN INSERT INTO rating_writes VALUES (NEW.media_key); END;
  CREATE TEMP TRIGGER rating_write_update AFTER UPDATE ON main.personal_rating_sources WHEN NEW.provider = 'emby' BEGIN INSERT INTO rating_writes VALUES (NEW.media_key); END;
  CREATE TEMP TRIGGER rating_write_delete AFTER DELETE ON main.personal_rating_sources WHEN OLD.provider = 'emby' BEGIN INSERT INTO rating_writes VALUES (OLD.media_key); END;`);

const key = (id) => `movie:tmdb:${id}`;
const library = (ratings) => Object.entries(ratings).map(([id, Rating]) => ({ Id: id, Name: `Movie ${id}`, Type: "Movie", ProviderIds: { Tmdb: id }, UserData: { Rating } }));
const eight = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index + 1), 8]));
const ratingOf = (id) => repo.getCanonicalPersonalRating(key(id))?.rating ?? null;
const source = (id) => repo.getRatingSourceRow("emby", key(id));

// One scheduled check, 15 minutes after the last.
async function check(ratings, { status = 200 } = {}) {
  clock += 15 * 60_000;
  const items = library(ratings);
  globalThis.fetch = async () => new Response(JSON.stringify({ Items: items, TotalRecordCount: items.length }), { status, headers: { "Content-Type": "application/json" } });
  db.exec("DELETE FROM rating_writes");
  const result = await runRatingSync({ providers: ["emby"], config, drain: false });
  return { result, written: [...new Set(db.prepare("SELECT media_key FROM rating_writes").pluck().all())].sort() };
}

test("a check that finds the same ratings writes no rating rows, and a change writes only its own", async () => {
  const ratings = eight(10);
  assert.equal((await check(ratings)).written.length, 10);
  await check(ratings);
  for (let round = 0; round < 3; round += 1) assert.deepEqual((await check(ratings)).written, []);
  const run = repo.getPersonalRatingSyncRun("emby");
  assert.equal(run.completed_at, clock, "the check itself is still recorded");
  assert.equal(run.status, "succeeded");
  assert.equal(run.scanned_count, 10);

  assert.deepEqual((await check({ ...ratings, 3: 5, 11: 9 })).written, [key(11), key(3)]);
  assert.deepEqual([ratingOf(3), ratingOf(11), source(3).last_inbound_at], [5, 9, clock]);
});

test("ratings left alone by many checks are not seen as removed, and a real removal is found once", async () => {
  const ratings = eight(10);
  for (let round = 0; round < 6; round += 1) await check(ratings);
  assert.equal(repo.personalRatingRepositoryStatus().canonicalCount, 10);

  const { 4: _removed, ...rest } = ratings;
  assert.deepEqual((await check(rest)).written, [key(4)]);
  assert.equal(ratingOf(4), null);
  assert.equal(source(4).remote_state, "unrated");
  assert.equal(repo.personalRatingRepositoryStatus().canonicalCount, 9);
  const cleared = db.prepare("SELECT desired_state FROM personal_rating_sync_queue WHERE provider='jellyfin' AND media_key=?").pluck();
  assert.equal(cleared.get(key(4)), "unrated", "the removal still goes to the other server");
  assert.deepEqual((await check(rest)).written, []);

  await check({ ...rest, 4: 6 });
  assert.equal(ratingOf(4), 6, "rated again");
});

test("a failed or partial check changes no unchanged row, clears nothing, and the next good check finds the removal", async (t) => {
  const ratings = eight(10);
  await check(ratings);
  await check(ratings);
  const { 7: _removed, ...rest } = ratings;

  const failed = await check(rest, { status: 500 });
  assert.deepEqual(failed.written, []);
  assert.equal(repo.getPersonalRatingSyncRun("emby").status, "failed");
  assert.equal(ratingOf(7), 8);

  db.exec("CREATE TEMP TRIGGER refuse_one BEFORE INSERT ON main.personal_rating_sources WHEN NEW.media_key = 'movie:tmdb:99' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  t.after(() => db.exec("DROP TRIGGER IF EXISTS refuse_one"));
  const partial = await check({ ...rest, 99: 8 });
  assert.deepEqual(partial.written, []);
  assert.equal(repo.getPersonalRatingSyncRun("emby").status, "partial");
  assert.equal(ratingOf(7), 8);

  db.exec("DROP TRIGGER refuse_one");
  assert.deepEqual((await check({ ...rest, 99: 8 })).written, [key(7), key(99)]);
  assert.deepEqual([ratingOf(7), ratingOf(99)], [null, 8]);
});

test("an unchanged rating still clears an old error, and new details about the title are saved", async () => {
  await check(eight(5));
  await check(eight(5));
  repo.updateRatingSourceSyncStatus("emby", key(2), "failed", "offline");
  assert.deepEqual((await check(eight(5))).written, [key(2)]);
  assert.deepEqual([source(2).sync_status, source(2).last_error], ["synced", null]);

  const observation = { provider: "emby", media: source(1).media, providerItemId: "1", providerIds: source(1).provider_ids, remoteRating: 8, remoteState: "rated" };
  db.exec("DELETE FROM rating_writes");
  repo.upsertRatingSourceObservation(observation);
  assert.equal(db.prepare("SELECT COUNT(*) FROM rating_writes").pluck().get(), 0);
  for (const change of [{ media: { ...observation.media, title: "Renamed" } }, { providerItemId: "1b" }, { providerIds: { tmdb: "1", imdb: "tt1" } }, { remoteRatedAt: 5 }, { syncStatus: "conflict" }]) {
    db.exec("DELETE FROM rating_writes");
    Object.assign(observation, change);
    repo.upsertRatingSourceObservation(observation);
    assert.equal(db.prepare("SELECT COUNT(*) FROM rating_writes").pluck().get(), 1, JSON.stringify(Object.keys(change)));
  }
  assert.equal(source(1).media.title, "Renamed");
});
