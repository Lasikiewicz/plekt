import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

// Review of items 196 and 202, finding 2: merging a backup from before the title
// key move must not write over another title or put one back on the old key.
makeTempDataDir("plekt-review-restore-");

const { db } = await import("../server/src/db.js");
const { importCollectionBatch } = await import("../server/src/utils/backup.js");
const { personalMediaKey } = await import("../server/src/utils/personalMediaKey.js");
const watchlist = await import("../server/src/utils/personalWatchlistRepository.js");
const { createDroppedTitleFilter } = await import("../server/src/utils/droppedTitles.js");
const { createUpNextDismissalFilter } = await import("../server/src/utils/upNextDismissals.js");
const { rekeyTitleKeys } = await import("../server/src/utils/rekeyTitleKeys.js");

test.after(() => db.close());

const clearWatchlist = () => db.exec("DELETE FROM personal_watchlist; DELETE FROM personal_watchlist_mutations; DELETE FROM personal_watchlist_sync_queue;");
const listed = () => db.prepare("SELECT media_key, title FROM personal_watchlist ORDER BY title").all().map((row) => `${row.title}|${row.media_key}`);
const keyOf = (title) => personalMediaKey({ media_type: "movie", title });
const oldRow = (key, title) => [{ id: key, data: { media_type: "movie", title, created_at: 100, updated_at: 100 } }];
const oldRecord = (id, key, title, extra = {}) => [{ id, data: { media_key: key, media_json: JSON.stringify({ media_key: key, media_type: "movie", title }), desired_state: "present", origin: "local", reason: "manual_add", canonical_revision: 1, created_at: 100, superseded_at: null, tombstone: 0, ...extra } }];
const historyTitles = (key) => [...new Set(watchlist.listWatchlistMutations({ mediaKey: key }).map((row) => row.media.title))];

test("an old backup never puts a removed title back on the shared old key", () => {
  for (const [title, oldKey] of [["東京物語", "movie:title:"], ["Heat", "movie:title:heat"]]) {
    clearWatchlist();
    watchlist.applyWatchlistMutation({ type: "movie", title }, "present");
    watchlist.applyWatchlistMutation({ type: "movie", title }, "absent");
    importCollectionBatch("personalWatchlist", oldRow(oldKey, title));
    importCollectionBatch("personalWatchlistMutations", oldRecord("old-add", oldKey, title));
    // A merge brings a listed title back, as it does for English titles.
    assert.deepEqual(listed(), [`${title}|${keyOf(title)}`]);
    assert.deepEqual(historyTitles(keyOf(title)), [title]);
    if (oldKey !== keyOf(title)) assert.deepEqual(historyTitles(oldKey), []);
  }
});

test("an old backup never writes a title over the English title that owns its old key", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation({ type: "movie", title: "Z" }, "present");
  importCollectionBatch("personalWatchlist", oldRow("movie:title:z", "ドラゴンボールZ"));
  importCollectionBatch("personalWatchlistMutations", oldRecord("old-ball", "movie:title:z", "ドラゴンボールZ"));
  assert.deepEqual(listed(), ["Z|movie:title:z", `ドラゴンボールZ|${keyOf("ドラゴンボールZ")}`]);
  assert.deepEqual(historyTitles("movie:title:z"), ["Z"]);
  assert.deepEqual(historyTitles(keyOf("ドラゴンボールZ")), ["ドラゴンボールZ"]);
});

test("an old removal of another title does not join the history of the key's owner", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation({ type: "movie", title: "Z" }, "present");
  watchlist.applyWatchlistMutation({ type: "movie", title: "Z" }, "absent");
  const revision = db.prepare("SELECT MAX(canonical_revision) FROM personal_watchlist_mutations").pluck().get() + 5;
  importCollectionBatch("personalWatchlistMutations", oldRecord("old-gone", "movie:title:z", "ドラゴンボールZ", { desired_state: "absent", tombstone: 1, canonical_revision: revision }));
  assert.deepEqual(historyTitles("movie:title:z"), ["Z"]);
  assert.deepEqual(historyTitles(keyOf("ドラゴンボールZ")), ["ドラゴンボールZ"]);
});

const posters = () => db.prepare("SELECT identity_key, title, poster_url FROM media_artwork ORDER BY poster_url").all().map((row) => `${row.poster_url}|${row.identity_key}`);
const seasons = () => db.prepare("SELECT identity_key, poster_url FROM season_artwork ORDER BY poster_url").all().map((row) => `${row.poster_url}|${row.identity_key}`);
const clearArtwork = () => db.exec("DELETE FROM media_artwork; DELETE FROM season_artwork; DELETE FROM dropped_titles;");
const artwork = (key, title, poster, updatedAt = 100) => ({ id: key, data: { mediaType: "movie", title, posterUrl: poster, updatedAt } });
const season = (key, poster, updatedAt = 100) => ({ id: `${key}:season:1`, data: { identityKey: key, seasonNumber: 1, posterUrl: poster, updatedAt } });

test("old posters and dropped titles arrive on their own keys", () => {
  clearArtwork();
  const key = personalMediaKey({ media_type: "movie", title: "ドラゴンボールZ" });
  importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "ドラゴンボールZ", "/dbz.jpg")]);
  importCollectionBatch("seasonArtwork", [season("movie:title:z", "/dbz-s1.jpg")]);
  importCollectionBatch("droppedTitles", [{ id: "d1", data: { media_type: "show", aliases_json: '["show:title:z"]', title: "ドラゴンボールZ", dropped_at: 100, updated_at: 100 } }]);
  assert.deepEqual(posters(), [`/dbz.jpg|${key}`]);
  assert.deepEqual(seasons(), [`/dbz-s1.jpg|${key}`]);
  const dropped = createDroppedTitleFilter();
  assert.equal(dropped.isDropped({ media_type: "show", title: "ドラゴンボールZ" }), true);
  assert.equal(dropped.isDropped({ media_type: "show", title: "Z" }), false);
});

test("an old poster never writes over the English title that owns its old key", () => {
  clearArtwork();
  const key = personalMediaKey({ media_type: "movie", title: "ドラゴンボールZ" });
  importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "Z", "/z.jpg", 500)]);
  importCollectionBatch("seasonArtwork", [season("movie:title:z", "/z-s1.jpg", 500)]);
  importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "ドラゴンボールZ", "/dbz.jpg")]);
  // A season poster carries no title, so it cannot tell whose it is: Z keeps its own.
  importCollectionBatch("seasonArtwork", [season("movie:title:z", "/dbz-s1.jpg")]);
  assert.deepEqual(posters(), [`/dbz.jpg|${key}`, "/z.jpg|movie:title:z"]);
  assert.deepEqual(seasons(), ["/z-s1.jpg|movie:title:z"]);

  // A newer poster already on the title's own key stays.
  importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "ドラゴンボールZ", "/older.jpg", 50)]);
  assert.deepEqual(posters(), [`/dbz.jpg|${key}`, "/z.jpg|movie:title:z"]);
});

test("Up Next dismissal aliases written as key: and legacy: canonical keys move too", () => {
  db.exec("DELETE FROM up_next_dismissals");
  const aliases = ["key:episode|title:z|s:1|e:2", "legacy:episode|title:z|s:1|e:2", "key:movie|title:z|year:1995"];
  db.prepare("INSERT INTO up_next_dismissals (id,media_type,title,show_title,season,episode,dismissed_at,aliases_json) VALUES ('d','episode',?,?,1,2,100,?)")
    .run("ドラゴンボールZ", "ドラゴンボールZ", JSON.stringify(aliases.slice(0, 2)));
  db.prepare("INSERT INTO up_next_dismissals (id,media_type,title,dismissed_at,aliases_json) VALUES ('m','movie',?,100,?)").run("ドラゴンボールZ", JSON.stringify(aliases.slice(2)));
  rekeyTitleKeys(db);
  const filter = createUpNextDismissalFilter();
  const card = (show_title) => ({ media_type: "episode", show_title, season: 1, episode: 2, source: "plex" });
  assert.equal(filter.isDismissed(card("Z")), false);
  assert.equal(filter.isDismissed(card("ドラゴンボールZ")), true);
  const stored = db.prepare("SELECT aliases_json FROM up_next_dismissals ORDER BY id").pluck().all().join(" ");
  assert.doesNotMatch(stored, /title:z[|"]/);
});

test("an old season poster never writes over a newer one before its show poster has arrived", () => {
  for (const owned of [true, false]) {
    clearArtwork();
    if (owned) importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "Z", "/z.jpg", 500)]);
    importCollectionBatch("seasonArtwork", [season("movie:title:z", "/z-s1.jpg", 500)]);
    // No show poster for the old backup's title yet, or no show poster at all.
    importCollectionBatch("seasonArtwork", [season("movie:title:z", "/dbz-s1.jpg", 100)]);
    assert.deepEqual(seasons(), ["/z-s1.jpg|movie:title:z"], `owned: ${owned}`);
    importCollectionBatch("seasonArtwork", [season("movie:title:z", "/newer-s1.jpg", 900)]);
    assert.deepEqual(seasons(), ["/newer-s1.jpg|movie:title:z"], "a newer backup still replaces it");
  }
});

test("only a personal restore merges artwork, and dropped titles are never merged", () => {
  const key = personalMediaKey({ media_type: "movie", title: "ドラゴンボールZ" });
  const restore = (options) => {
    clearArtwork();
    importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "Z", "/z.jpg", 500)], options);
    importCollectionBatch("seasonArtwork", [season("movie:title:z", "/z-s1.jpg", 500)], options);
    importCollectionBatch("seasonArtwork", [season("movie:title:z", "/old-s1.jpg")], options);
    importCollectionBatch("mediaArtwork", [artwork("movie:title:z", "ドラゴンボールZ", "/dbz.jpg")], options);
  };
  restore();
  assert.deepEqual(posters(), [`/dbz.jpg|${key}`, "/z.jpg|movie:title:z"]);
  assert.deepEqual(seasons(), ["/z-s1.jpg|movie:title:z"]);

  // A full restore writes each row as the backup has it.
  restore({ fullRestore: new Map() });
  assert.deepEqual(posters(), ["/dbz.jpg|movie:title:z"]);
  assert.deepEqual(seasons(), ["/old-s1.jpg|movie:title:z"]);

  // No newer-row check for dropped titles: the backup's row replaces the one here.
  const dropped = (at) => [{ id: "d1", data: { media_type: "show", aliases_json: '["show:title:heat"]', title: "Heat", dropped_at: at, updated_at: at } }];
  for (const options of [undefined, { fullRestore: new Map() }]) {
    clearArtwork();
    importCollectionBatch("droppedTitles", dropped(500), options);
    importCollectionBatch("droppedTitles", dropped(100), options);
    assert.deepEqual(db.prepare("SELECT title, updated_at FROM dropped_titles").all().map((row) => ({ ...row })), [{ title: "Heat", updated_at: 100 }]);
  }
});
