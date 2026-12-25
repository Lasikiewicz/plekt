import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("netflix-import-unwatch-");
const { saveNetflixPreview, commitNetflixImport } = await import("../server/src/utils/netflixImport.js");
const { insertWatchRecord, upsertPlaystateForMedia, getPlaystateForMediaSync } = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");
test.after(() => db.close());

const film = (tmdb) => ({ type: "movie", title: `Film ${tmdb}`, ids: { tmdb } });
const episode = (tmdb) => ({ type: "episode", title: `Show ${tmdb} - S01E02`, showTitle: `Show ${tmdb}`, ids: { tmdb }, season: 1, episode: 2 });
const rowFor = (media, watchedAt, extra = {}) => ({
  title: media.title, show_title: media.showTitle, media_type: media.type, tmdb_id: media.ids.tmdb,
  season: media.season ?? null, episode: media.episode ?? null, watched_at: watchedAt, source: "netflix_import", sync_action: "watched", ...extra,
});
const commit = (records) => commitNetflixImport(saveNetflixPreview({ records, reviews: [], sourceRows: [], skippedRows: [], skipped: 0, needsReview: 0, matched: records.length }));
const rows = (tmdb) => db.prepare("SELECT sync_action FROM watch_history WHERE tmdb_id = ?").all(tmdb).map((row) => row.sync_action);
const unwatch = async (media, at, { history = true } = {}) => {
  if (history) {
    const { id } = await insertWatchRecord(rowFor(media, at, { source: "manual", sync_action: "unwatched" }), { prefetch: false });
    db.prepare("UPDATE watch_history SET created_at = ? WHERE id = ?").run(Date.parse(at), id);
  }
  await upsertPlaystateForMedia(media, "unwatched", at);
  db.prepare("UPDATE playstate SET updated_at = ? WHERE tmdb_id = ?").run(Date.parse(at), media.ids.tmdb);
};

for (const [name, make, first] of [["film", film, 9100], ["episode", episode, 9200]]) {
  test(`a Netflix play from before the unwatch leaves the ${name} unwatched`, async () => {
    const [both, stateOnly, newer, untouched] = [0, 1, 2, 3].map((n) => make(String(first + n)));
    await unwatch(both, "2026-06-01T12:00:00.000Z");
    await unwatch(stateOnly, "2026-06-01T12:00:00.000Z", { history: false });
    await unwatch(newer, "2026-01-01T12:00:00.000Z");
    const result = await commit([both, stateOnly, newer, untouched].map((media) => rowFor(media, "2026-03-01T00:00:00.000Z")));

    assert.equal(result.skippedNewerUnwatch, 2);
    assert.equal(result.inserted, 2);
    assert.deepEqual([both, stateOnly, newer, untouched].map((media) => getPlaystateForMediaSync(media)?.state), ["unwatched", "unwatched", "watched", "watched"]);
    assert.deepEqual(rows(both.ids.tmdb), ["unwatched"]);
    assert.deepEqual(rows(stateOnly.ids.tmdb), []);
  });
}

test("a play added by any history import from before the unwatch is kept as history only", async () => {
  const { batchInsertWatchRecords } = await import("../server/src/utils/dataRepo.js");
  const [older, newer] = [film("9301"), film("9302")];
  await unwatch(older, "2026-06-01T12:00:00.000Z");
  await unwatch(newer, "2026-01-01T12:00:00.000Z");
  const result = await batchInsertWatchRecords([older, newer].map((media) => rowFor(media, "2026-03-01T00:00:00.000Z", { source: "manual_import" })), { prefetch: false });
  assert.equal(result.inserted, 2);
  assert.deepEqual([older, newer].map((media) => getPlaystateForMediaSync(media).state), ["unwatched", "watched"]);
  const telemetry = (media) => db.prepare("SELECT sync_dispatch_telemetry AS t FROM watch_history WHERE tmdb_id = ? AND sync_action = 'watched'").get(media.ids.tmdb).t;
  assert.match(telemetry(older), /Dispatch status: settled/);
  assert.match(telemetry(newer), /Dispatch status: pending/);
});
