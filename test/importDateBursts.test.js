import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-import-date-bursts-");
const { db } = await import("../server/src/db.js");
const { insertWatchRecord, mediaToWatchRecord, getWatchRecordById } = await import("../server/src/utils/dataRepo.js");
const { listImportDateBursts, redateImportBurst, redateFor, MIN_BURST_SIZE } = await import("../server/src/utils/importDateBursts.js");
test.after(() => db.close());

const now = new Date().toISOString();
const imported = (media) => mediaToWatchRecord({ ...media, watched_at: now, watchProvenance: { source: "silo_import", ingest_path: "historical_import", confidence: "exact" } }, "silo_import");
const ids = [];
async function seed() {
  for (let n = 1; n <= MIN_BURST_SIZE; n += 1) {
    const result = await insertWatchRecord(imported({ title: `Burst Movie ${n}`, type: "movie", ids: { tmdb: String(900 + n) } }));
    ids.push(result.id);
  }
  // Episodes of one show: 1 and 3 are known plays on real dates, 2 is import-dated.
  await insertWatchRecord(mediaToWatchRecord({ title: "Known Show - S01E01", type: "episode", season: 1, episode: 1, ids: { tvdb: "4400" }, watched_at: "2024-02-01T20:00:00.000Z" }, "plex"));
  await insertWatchRecord(mediaToWatchRecord({ title: "Known Show - S01E03", type: "episode", season: 1, episode: 3, ids: { tvdb: "4400" }, watched_at: "2024-02-03T20:00:00.000Z" }, "plex"));
  const episode = await insertWatchRecord(imported({ title: "Known Show - S01E02", type: "episode", season: 1, episode: 2, ids: { tvdb: "4400" } }));
  ids.push(episode.id);
  await insertWatchRecord(mediaToWatchRecord({ title: "Real Today", type: "movie", ids: { tmdb: "950" }, watched_at: now }, "plex"));
}

test("a burst needs MIN_BURST_SIZE import-dated rows from one source and day", async () => {
  await seed();
  const bursts = listImportDateBursts();
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0].source, "silo_import");
  assert.equal(bursts[0].count, MIN_BURST_SIZE + 1);
  assert.equal(bursts[0].episodes, 1);
  assert.equal(bursts[0].movies, MIN_BURST_SIZE);
});

test("redateFor: nearby episode, release date, and nothing known", () => {
  const episodes = new Map([["tvdb_id:4400", [{ pos: 100001, at: Date.parse("2024-02-01T20:00:00.000Z") }, { pos: 100003, at: Date.parse("2024-02-03T20:00:00.000Z") }]]]);
  const row = { media_type: "episode", season: 1, episode: 2, tvdb_id: "4400" };
  assert.equal(redateFor(row, "neighbour_episode", { releaseDateOf: () => "", episodes }), "2024-02-01T20:00:00.000Z");
  assert.equal(redateFor(row, "release_date", { releaseDateOf: () => "2023-05-06", episodes }), "2023-05-06T00:00:00.000Z");
  assert.equal(redateFor(row, "release_date", { releaseDateOf: () => "", episodes }), null);
  assert.equal(redateFor(row, "release_date", { releaseDateOf: () => "2999-01-01", episodes }), null, "an unreleased date is never used");
});

test("redating a burst backs up first, changes only its rows, and leaves rows with no known date", async () => {
  const calls = [];
  const deps = {
    createWatchHistoryBackup: async (options) => { calls.push(["backup", options.reason]); return { name: "b.json.gz" }; },
    verifyWatchBackup: (name) => calls.push(["verify", name]),
    fetchMissingSeasons: async () => ({ fetched: 0, failed: 0 }),
    releaseDateOf: (group) => (group.ids.tmdb && Number(group.ids.tmdb) % 2 === 0 ? "2020-01-0" + (Number(group.ids.tmdb) % 9 + 1) : ""),
  };
  assert.equal((await redateImportBurst({ id: "x", mode: "bogus" }, deps)).status, 400);
  assert.equal((await redateImportBurst({ id: "nobody|2000-01-01", mode: "release_date" }, deps)).status, 404);
  const burst = listImportDateBursts()[0];
  const result = await redateImportBurst({ id: burst.id, mode: "neighbour_episode" }, deps);
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ["backup", "pre-bulk-redate"]);
  assert.deepEqual(calls[1], ["verify", "b.json.gz"]);
  assert.equal(result.updated + result.skipped, MIN_BURST_SIZE + 1);
  assert.equal(result.skipped, MIN_BURST_SIZE / 2, "odd tmdb ids had no release date");
  const episode = await getWatchRecordById(ids[ids.length - 1]);
  assert.equal(episode.watched_at, "2024-02-01T20:00:00.000Z");
  const real = db.prepare("SELECT watched_at FROM watch_history WHERE title = 'Real Today'").get();
  assert.ok(real.watched_at.startsWith(now.slice(0, 10)), "a real play is untouched");
  assert.equal(listImportDateBursts().length, 0, "the five undated rows are below the burst size");
});
