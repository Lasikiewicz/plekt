import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";
import { mediaKeyFor } from "../server/src/utils/mediaRecordIdentity.js";
import { activityGroupKeyFor, activityItemKeyFor } from "../server/src/utils/syncActivityIdentity.js";
import { toCompressedJson } from "../server/src/utils/jsonCompression.js";
import { writeBackupFile } from "../server/src/utils/watchHistoryBackupFile.js";
import { restoreBackupFile } from "../server/src/utils/watchHistoryRestoreFile.js";

const root = makeTempDataDir("plekt-title-review-");
const { db: activeDb, adminDb: main, getActiveUserDb } = await import("../server/src/db.js");
const { openTenantDatabase, closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { createRewatchRun } = await import("../server/src/utils/rewatchState.js");
const { importCollectionBatch } = await import("../server/src/utils/backup.js");
const { rekeyTitleKeys, undoTitleKeys } = await import("../server/src/utils/rekeyTitleKeys.js");

test.after(() => main.close());

const OLD = "movie:none:none:title:-";
const NAME = "काल - S01E01";
const EPISODE_OLD = "episode:1:1:title:---s01e01";
const episodeKey = (title) => mediaKeyFor({ type: "episode", title, season: 1, episode: 1 });
const movieKey = (title) => mediaKeyFor({ type: "movie", title });
const all = (db, table) => db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all();
const ids = (db, table) => db.prepare("SELECT id FROM " + table + " ORDER BY id").pluck().all();

async function owned(t, fn) {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const db = openTenantDatabase(dir);
  t.after(() => closeTenantDatabase(dir));
  await runWithUserContext({ name: path.basename(dir), dataDir: dir }, () => fn(db, dir));
}

function review(db, id, key, { run = null, episode = null, title = NAME, updated = 2, media = {}, connection = "c" } = {}) {
  db.prepare(
    "INSERT INTO manual_watch_reviews(id,media_key,source,connection_id,title,media_type,source_fingerprint,media_json,created_at,updated_at,rewatch_run_id,rewatch_episode_key) VALUES (?,?,'emby',?,?,'episode','f',?,1,?,?,?)"
  ).run(id, key, connection, title, JSON.stringify(media), updated, run, episode);
}

function rewatch(episodes, { requestId = "r", showTitle = "काल", showKey = "title:क-ल", titleKey = "क-ल", targets = true } = {}) {
  return createRewatchRun({
    requestId,
    scope: "show",
    show: { key: showKey, title: showTitle, titleKey },
    episodes: episodes.map(([key, title, episode = 1]) => ({ key, title, season: 1, episode })),
    targets: targets ? episodes.map(([key]) => ({ episodeKey: key, provider: "emby", connectionId: "c" })) : [],
  }).run;
}

// ---- finding 1: nothing the move rewrites may collide ----

for (const newer of ["legacy", "bound"]) {
  test("two reviews for one rewatch binding, newest " + newer + ": one stays, the other is logged and undoable", async (t) => {
    await owned(t, (db) => {
      const run = rewatch([[EPISODE_OLD, NAME]]);
      const moved = episodeKey(NAME);
      review(db, "bound", "episode:1:1:tmdb:5|rewatch|" + run.id + "|c", { run: run.id, episode: moved, updated: newer === "bound" ? 9 : 2 });
      review(db, "legacy", EPISODE_OLD + "|rewatch|" + run.id + "|c", { run: run.id, episode: EPISODE_OLD, updated: newer === "legacy" ? 9 : 2 });
      const before = all(db, "manual_watch_reviews");
      rekeyTitleKeys(db);
      assert.deepEqual(ids(db, "manual_watch_reviews"), [newer]);
      assert.equal(all(db, "manual_watch_reviews")[0].rewatch_episode_key, moved);
      assert.equal(db.prepare("SELECT count(*) FROM title_key_log WHERE table_name='manual_watch_reviews' AND new_values IS NULL").pluck().get(), 1);
      undoTitleKeys(db);
      assert.deepEqual(all(db, "manual_watch_reviews").sort((a, b) => a.id.localeCompare(b.id)), before.sort((a, b) => a.id.localeCompare(b.id)));
    });
  });
}

test("a losing review with its own pending change is removed once", async (t) => {
  await owned(t, (db) => {
    const run = rewatch([[EPISODE_OLD, NAME]]);
    // Already on its new media key, only the binding is old: it loses to the newer row.
    review(db, "loser", movieKey("काल") + "|rewatch|" + run.id + "|c", { run: run.id, episode: EPISODE_OLD, updated: 1, media: { rewatchEpisodeKey: EPISODE_OLD } });
    review(db, "winner", "episode:1:1:tmdb:5|rewatch|" + run.id + "|c", { run: run.id, episode: episodeKey(NAME), updated: 9 });
    rekeyTitleKeys(db);
    assert.deepEqual(ids(db, "manual_watch_reviews"), ["winner"]);
  });
});

test("an orphan rewatch target at the destination does not stop the database opening", async (t) => {
  await owned(t, (db) => {
    const run = rewatch([[EPISODE_OLD, NAME]]);
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO rewatch_targets(id,run_id,episode_key,provider,connection_id,created_at,updated_at) VALUES ('orphan',?,?,'emby','c',1,1)").run(run.id, episodeKey(NAME));
    db.prepare("INSERT INTO rewatch_targets(id,run_id,episode_key,provider,connection_id,created_at,updated_at) VALUES ('stray','gone','x','emby','c',1,1)").run();
    db.pragma("foreign_keys = ON");
    assert.doesNotThrow(() => rekeyTitleKeys(db));
    assert.equal(all(db, "rewatch_episodes")[0].episode_key, EPISODE_OLD);
  });
});

// ---- finding 7 and its sibling on active runs: swaps and chains ----

for (const shape of ["swap", "chain"]) {
  test("rewatch episode keys in a " + shape + " all move, with their targets and reviews", async (t) => {
    await owned(t, (db) => {
      const titles = shape === "swap" ? ["Alien", "Dune"] : ["Dune", "Heat"];
      const oldKeys = shape === "swap" ? [episodeKey("Dune - S01E01"), episodeKey("Alien - S01E01")] : [episodeKey("Alien - S01E01"), episodeKey("Dune - S01E01")];
      const run = rewatch(oldKeys.map((key, i) => [key, titles[i] + " - S01E01"]), { showTitle: "Mixed", showKey: "title:mixed", titleKey: "mixed" });
      // Old-format keys that belong to another title of the same run.
      oldKeys.forEach((key, i) =>
        review(db, "v" + i, key + "|rewatch|" + run.id + "|c", { run: run.id, episode: key, title: titles[i] + " - S01E01" })
      );
      const snapshot = () => ["rewatch_episodes", "rewatch_targets", "manual_watch_reviews"].map((table) => all(db, table));
      const before = snapshot();
      rekeyTitleKeys(db);
      const [episodes, targets, reviews] = snapshot();
      const wanted = titles.map((title) => episodeKey(title + " - S01E01"));
      assert.deepEqual(episodes.map((e) => e.episode_key), wanted);
      assert.deepEqual(targets.map((e) => e.episode_key), wanted);
      assert.deepEqual(reviews.map((e) => e.rewatch_episode_key), wanted);
      assert.deepEqual(reviews.map((e) => e.media_key), wanted.map((key) => key + "|rewatch|" + run.id + "|c"));
      assert.deepEqual(db.pragma("foreign_key_check"), []);
      undoTitleKeys(db);
      assert.deepEqual(snapshot(), before);
    });
  });
}

test("active rewatch runs whose show keys chain all move", async (t) => {
  await owned(t, (db) => {
    const one = rewatch([["episode:1:1:tmdb:1", "A"]], { requestId: "a", showTitle: "Beta", showKey: "title:alpha", titleKey: "alpha", targets: false });
    const two = rewatch([["episode:1:1:tmdb:2", "B"]], { requestId: "b", showTitle: "Gamma", showKey: "title:beta", titleKey: "beta", targets: false });
    const keys = () => db.prepare("SELECT show_key FROM rewatch_runs WHERE id IN (?,?) ORDER BY request_id").pluck().all(one.id, two.id);
    rekeyTitleKeys(db);
    assert.deepEqual(keys(), ["title:beta", "title:gamma"]);
    undoTitleKeys(db);
    assert.deepEqual(keys(), ["title:alpha", "title:beta"]);
  });
});

// ---- finding 2: one safety copy per restore ----

const copiesIn = (dir) =>
  (fs.existsSync(path.join(dir, "backups")) ? fs.readdirSync(path.join(dir, "backups")) : []).filter((name) => name.startsWith("plekt-before-title-keys-"));
const watch = (id, title, key = OLD) => ({ id, data: { mediaType: "movie", title, mediaKey: key, source: "emby", watchedAt: "2026-07-01T00:00:00.000Z" } });
const readCopy = (dir, name, sql) => {
  const copy = new Database(path.join(dir, "backups", name), { readonly: true });
  try {
    return copy.prepare(sql).pluck().all();
  } finally {
    copy.close();
  }
};

test("a browser restore takes one copy, before its first change, through an interruption and a repeat", async (t) => {
  await owned(t, (db, dir) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    db.prepare("INSERT INTO watch_history (id,media_key,title,media_type) VALUES ('before','movie:none:none:title:test','Test','movie')").run();
    // The first batches hold nothing to move, later ones do.
    importCollectionBatch("watchHistory", [watch("a", "Arrival", "movie:none:none:title:arrival")], { reset: true });
    for (const [id, title] of [["b", "東京"], ["c", "京都"]]) importCollectionBatch("watchHistory", [watch(id, title)]);
    t.mock.timers.tick(20 * 60 * 1000);
    importCollectionBatch("watchHistory", [watch("d", "広島")]);
    // Started again straight away.
    for (const [id, title] of [["b", "東京"], ["c", "京都"]]) importCollectionBatch("watchHistory", [watch(id, title)], { reset: id === "b" });
    const copies = copiesIn(dir);
    assert.equal(copies.length, 1);
    assert.deepEqual(readCopy(dir, copies[0], "SELECT id FROM watch_history"), ["before"]);
    assert.equal(db.prepare("SELECT count(*) FROM watch_history WHERE media_key=?").pluck().get(OLD), 0);
  });
});

test("later restores get their own copy and old copies are removed, keeping the first", async (t) => {
  await owned(t, (db, dir) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    let first = "";
    for (let i = 0; i < 6; i++) {
      importCollectionBatch("watchHistory", [watch("w" + i, "東京" + i)]);
      t.mock.timers.tick(3 * 60 * 60 * 1000);
      const names = copiesIn(dir);
      first ||= names[0];
      // Give each copy its own age: the file system does not follow the mocked clock.
      for (const name of names) {
        const file = path.join(dir, "backups", name);
        if (fs.statSync(file).mtimeMs > 1_000_000) fs.utimesSync(file, 1000 - 100 + i, 1000 - 100 + i);
      }
    }
    const names = copiesIn(dir);
    assert.equal(names.length, 3);
    assert.ok(names.includes(first), "the copy from before the first restore stays");
  });
});

test("a move that fails leaves no copy behind", async (t) => {
  await owned(t, (db, dir) => {
    db.prepare("INSERT INTO watch_history (id,media_key,title,media_type) VALUES ('a',?,'東京','movie')").run(OLD);
    db.exec("CREATE TRIGGER stop_move BEFORE UPDATE OF media_key ON watch_history BEGIN SELECT RAISE(ABORT,'move blocked'); END");
    for (let i = 0; i < 3; i++) assert.throws(() => rekeyTitleKeys(db), /move blocked/);
    assert.deepEqual(copiesIn(dir), []);
  });
});

test("a watch history file restore takes one copy of the state before it", async () => {
  const dbPath = getActiveUserDb().name;
  const dir = path.dirname(dbPath);
  const file = path.join(root, "file.json.gz");
  activeDb.prepare("INSERT INTO watch_history (id,media_key,title,media_type,watched_at) VALUES ('old',?,'東京','movie','2026-07-01T00:00:00.000Z')").run(OLD);
  writeBackupFile({ dbPath, file });
  activeDb.exec("DELETE FROM watch_history");
  activeDb.prepare("INSERT INTO watch_history (id,media_key,title,media_type) VALUES ('before','movie:none:none:title:test','Test','movie')").run();
  const had = new Set(copiesIn(dir));
  await restoreBackupFile({ file, dbPath, mode: "replace" }, { ready() {}, committed() {} });
  const added = copiesIn(dir).filter((name) => !had.has(name));
  assert.equal(added.length, 1);
  assert.deepEqual(readCopy(dir, added[0], "SELECT id FROM watch_history"), ["before"]);
});

// ---- finding 5: reviews that arrive or merge with old keys ----

for (const route of ["open", "batch"]) {
  test("a legacy review arriving after its rewatch episode moved follows it (" + route + ")", async (t) => {
    await owned(t, (db) => {
      const run = rewatch([[EPISODE_OLD, NAME]]);
      rekeyTitleKeys(db);
      const data = {
        media_key: EPISODE_OLD + "|rewatch|" + run.id + "|c", source: "emby", connection_id: "c", title: NAME, media_type: "episode",
        source_fingerprint: "f", media_json: JSON.stringify({ rewatchEpisodeKey: EPISODE_OLD }), created_at: 1, updated_at: 2,
        rewatch_run_id: run.id, rewatch_episode_key: EPISODE_OLD,
      };
      if (route === "batch") importCollectionBatch("manualWatchReviews", [{ id: "late", data }]);
      else {
        review(db, "late", data.media_key, { run: run.id, episode: EPISODE_OLD, media: { rewatchEpisodeKey: EPISODE_OLD } });
        rekeyTitleKeys(db);
      }
      const [row] = all(db, "manual_watch_reviews");
      assert.equal(row.rewatch_episode_key, episodeKey(NAME));
      assert.equal(JSON.parse(row.media_json).rewatchEpisodeKey, episodeKey(NAME));
    });
  });
}

test("merging a legacy review over an ASCII one rewrites the key inside its payload too", async (t) => {
  await owned(t, (db) => {
    const shared = "movie:none:none:title:a-";
    const data = (title) => ({
      media_key: shared, source: "emby", title, media_type: "movie", source_fingerprint: "f",
      media_json: JSON.stringify({ media_key: shared, mediaKey: shared, title }), created_at: 1, updated_at: 2,
    });
    importCollectionBatch("manualWatchReviews", [{ id: "ascii", data: data("A!") }]);
    importCollectionBatch("manualWatchReviews", [{ id: "legacy", data: data("A界") }]);
    const row = db.prepare("SELECT * FROM manual_watch_reviews WHERE id='legacy'").get();
    assert.equal(row.media_key, movieKey("A界"));
    const media = JSON.parse(row.media_json);
    assert.deepEqual([media.media_key, media.mediaKey], [row.media_key, row.media_key]);
    assert.equal(all(db, "manual_watch_reviews").length, 2);
  });
});

// ---- finding 6: activity rows whose only non-ASCII or wordless part is the show ----

test("activity keys move for wordless show names, compressed payloads and wide episode suffixes", async (t) => {
  await owned(t, (db) => {
    const cases = [
      ["plain", "Episode 1", { showTitle: "!!!", season: 1, episode: 1 }, "show|title:episode-1", "episode|title:episode-1"],
      ["snake", "Episode 1", { show_title: "???", season: 1, episode: 1 }, "show|title:episode-1", "episode|title:episode-1"],
      ["packed", "Episode 1", { showTitle: "東京", season: 1, episode: 1, pad: "x".repeat(2000) }, "show|title:episode-1", "episode|title:episode-1"],
      ["spaced", "!!! -  S01E01", null, "show|title:s01e01", "episode|title:s01e01"],
      ["spaced2", "!!!  -  S01E02", null, "show|title:s01e02", "episode|title:s01e02"],
    ];
    const put = db.prepare("INSERT INTO sync_history(media_type,title,raw_payload_debug,activity_group_key,activity_item_key) VALUES ('episode',?,?,?,?)");
    for (const [, title, payload, group, item] of cases) put.run(title, toCompressedJson(payload), group, item);
    assert.ok(Buffer.isBuffer(db.prepare("SELECT raw_payload_debug FROM sync_history WHERE rowid=3").pluck().get()), "one payload is compressed");
    rekeyTitleKeys(db);
    const rows = all(db, "sync_history");
    cases.forEach(([name, title, payload], i) => {
      const record = { type: "episode", title, rawPayloadDebug: payload || {} };
      assert.equal(rows[i].activity_item_key, activityItemKeyFor(record), name + " item");
      assert.equal(rows[i].activity_group_key, activityGroupKeyFor(record), name + " group");
    });
    undoTitleKeys(db);
    assert.deepEqual(all(db, "sync_history").map((row) => row.activity_item_key), cases.map((c) => c[4]));
  });
});

// A compressed payload is read once; a plain open must still catch every row
// that could have old keys.
test("compressed activity rows are read again after a new row, a reused row number, a restore or an undo", async (t) => {
  await owned(t, (db) => {
    const packed = toCompressedJson({ showTitle: "東京", season: 1, episode: 1, pad: "x".repeat(2000) });
    const record = { type: "episode", title: "Episode 1", rawPayloadDebug: { showTitle: "東京", season: 1, episode: 1 } };
    const moved = activityItemKeyFor(record);
    const old = "episode|title:episode-1";
    const put = (created) => db.prepare("INSERT INTO sync_history(media_type,title,raw_payload_debug,activity_group_key,activity_item_key,created_at) VALUES ('episode','Episode 1',?,'show|title:episode-1',?,?)").run(packed, old, created).lastInsertRowid;
    const key = (rowid) => db.prepare("SELECT activity_item_key FROM sync_history WHERE rowid=?").pluck().get(rowid);
    const putBack = () => db.prepare("UPDATE sync_history SET activity_group_key='show|title:episode-1',activity_item_key=?").run(old);

    const first = put(1);
    rekeyTitleKeys(db);
    assert.equal(key(first), moved);

    const later = put(2);
    rekeyTitleKeys(db);
    assert.equal(key(later), moved, "a row added since the last open");

    db.prepare("DELETE FROM sync_history WHERE rowid=?").run(later);
    db.prepare("INSERT INTO sync_history(id,media_type,title,raw_payload_debug,activity_group_key,activity_item_key,created_at) VALUES (?,'episode','Episode 1',?,'show|title:episode-1',?,3)").run(later, packed, old);
    rekeyTitleKeys(db);
    assert.equal(key(later), moved, "a row number filled again");

    putBack();
    rekeyTitleKeys(db, { covered: true });
    assert.equal(key(first), moved, "a restore reads every row");

    undoTitleKeys(db);
    assert.equal(key(first), old);
    rekeyTitleKeys(db);
    assert.equal(key(first), moved, "after an undo");
  });
});

// ---- second review, findings 4 and 5 ----

test("a late legacy review follows its episode when its own title has more words", async (t) => {
  await owned(t, (db) => {
    const run = rewatch([[EPISODE_OLD, NAME]]);
    rekeyTitleKeys(db);
    review(db, "late", EPISODE_OLD + "|rewatch|" + run.id + "|c", { run: run.id, episode: EPISODE_OLD, title: NAME + " - आरंभ", media: { rewatchEpisodeKey: EPISODE_OLD } });
    rekeyTitleKeys(db);
    const [row] = all(db, "manual_watch_reviews");
    assert.equal(row.rewatch_episode_key, episodeKey(NAME));
    assert.equal(JSON.parse(row.media_json).rewatchEpisodeKey, episodeKey(NAME));
  });
});

test("merging an older review without its episodes does not replace the newer one", async (t) => {
  await owned(t, (db) => {
    const run = rewatch([[EPISODE_OLD, NAME]]);
    rekeyTitleKeys(db);
    const moved = episodeKey(NAME);
    review(db, "newer", moved + "|rewatch|" + run.id + "|c", { run: run.id, episode: moved, updated: 9 });
    importCollectionBatch("manualWatchReviews", [{ id: "older", data: {
      media_key: EPISODE_OLD + "|rewatch|" + run.id + "|c", source: "emby", connection_id: "c", title: NAME, media_type: "episode",
      source_fingerprint: "f", media_json: JSON.stringify({ rewatchEpisodeKey: EPISODE_OLD }), created_at: 1, updated_at: 2,
      rewatch_run_id: run.id, rewatch_episode_key: EPISODE_OLD,
    } }]);
    assert.deepEqual(ids(db, "manual_watch_reviews"), ["newer"]);
  });
});

for (const route of ["move", "browser batch"]) {
  test("a failed " + route + " does not cost an older safety copy", async (t) => {
    await owned(t, (db, dir) => {
      db.prepare("INSERT INTO watch_history (id,media_key,title,media_type) VALUES ('a',?,'東京','movie')").run(OLD);
      const folder = path.join(dir, "backups");
      fs.mkdirSync(folder, { recursive: true });
      const names = [1, 2, 3].map((n) => "plekt-before-title-keys-00000000-0000-4000-8000-00000000000" + n + ".sqlite");
      names.forEach((name, i) => {
        fs.writeFileSync(path.join(folder, name), "copy");
        fs.utimesSync(path.join(folder, name), 1000 + i, 1000 + i);
      });
      db.exec("CREATE TRIGGER stop_move BEFORE UPDATE OF media_key ON watch_history BEGIN SELECT RAISE(ABORT,'move blocked'); END");
      db.exec("CREATE TRIGGER stop_batch BEFORE INSERT ON watch_history BEGIN SELECT RAISE(ABORT,'batch blocked'); END");
      if (route === "move") assert.throws(() => rekeyTitleKeys(db), /move blocked/);
      else assert.throws(() => importCollectionBatch("watchHistory", [watch("b", "京都")]), /batch blocked/);
      for (const name of names) assert.ok(copiesIn(dir).includes(name), name);
    });
  });
}

test("an older review on the same rewatch binding does not replace the newer one", async (t) => {
  await owned(t, (db) => {
    const run = rewatch([[EPISODE_OLD, NAME]]);
    rekeyTitleKeys(db);
    const moved = episodeKey(NAME);
    const data = (media_key, updated_at) => ({
      media_key, source: "emby", connection_id: "c", title: NAME, media_type: "episode", source_fingerprint: "f",
      media_json: "{}", created_at: 1, updated_at, rewatch_run_id: run.id, rewatch_episode_key: moved,
    });
    review(db, "newer", moved + "|rewatch|" + run.id + "|c", { run: run.id, episode: moved, updated: 9 });
    importCollectionBatch("manualWatchReviews", [{ id: "older", data: data(EPISODE_OLD + "|rewatch|" + run.id + "|c", 2) }]);
    assert.deepEqual(ids(db, "manual_watch_reviews"), ["newer"]);
    importCollectionBatch("manualWatchReviews", [{ id: "newest", data: data(EPISODE_OLD + "|rewatch|" + run.id + "|c", 20) }]);
    assert.deepEqual(ids(db, "manual_watch_reviews"), ["newest"]);
  });
});
