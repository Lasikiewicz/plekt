import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";
import { mediaKeyFor } from "../server/src/utils/mediaRecordIdentity.js";
import { OUTSTANDING_WATCH_PREDICATE } from "../server/src/utils/watchHistorySyncQueries.js";
import { activityGroupKeyFor, activityItemKeyFor } from "../server/src/utils/syncActivityIdentity.js";
const root = makeTempDataDir("plekt-rekey-");
const { adminDb: main } = await import("../server/src/db.js");
const { openTenantDatabase, closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { createRewatchRun } = await import("../server/src/utils/rewatchState.js");
const { recordWatchAuditEvent } = await import("../server/src/utils/watchAudit.js");
const { isTraktNotFoundDismissed } = await import("../server/src/utils/traktDismissals.js");
const { getLatestSyncActivityByItemKey } = await import("../server/src/utils/syncHistoryRepository.js");
const migration = () => import("../server/src/utils/rekeyTitleKeys.js");
const old = "movie:none:none:title:-";
const date = "2026-10-14T06:07:08.000Z";
const current = (title) => mediaKeyFor({ type: "movie", title });
const one = (db, sql) => db.prepare(sql).pluck().get();
const counts = (db) => one(db, "SELECT count(*) FROM title_key_log");
const due = (db) =>
  db
    .prepare("SELECT id FROM watch_history WHERE " + OUTSTANDING_WATCH_PREDICATE + " ORDER BY id")
    .pluck()
    .all();
const run = promisify(execFile);
function seed(db, id = "a", title = "東京", key = old, settled = true) {
  db.prepare(
    "INSERT INTO watch_history(id,title,media_type,media_key,watched_at,source,created_at,updated_at,sync_action,sync_dispatch_telemetry,sync_dispatch_json,sync_retry_count,sync_next_retry_at) VALUES (?,?,'movie',?,?,'emby',10,11,'watched',?,?,3,24)"
  ).run(id, title, key, date, settled ? "Dispatch Status: settled" : "pending", JSON.stringify({ v: 1, settled }));
}
function start(dataDir, code = "await import('./server/src/db.js')") {
  return run(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, DATA_DIR: dataDir } });
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const db = openTenantDatabase(dir);
  t.after(() => closeTenantDatabase(dir));
  return { dir, db };
}
test.after(() => main.close());
test("all watches and dispatch fields survive, log undoes collisions, second run is idle", async (t) => {
  const { db } = fixture(t);
  seed(db);
  seed(db, "b", "京都", old, false);
  seed(db, "c", "Arrival", old);
  seed(db, "d", "U.N.C.L.E.", "movie:none:none:title:u.n.c.l.e.");
  seed(db, "e", "東京", "movie:none:none:tmdb:99");
  db.exec("UPDATE watch_history SET imdb_id='tt1' WHERE id='a'");
  for (const table of ["playstate", "playback_progress"]) {
    const put = db.prepare("INSERT INTO " + table + " (media_key,title,updated_at) VALUES (?,?,?)");
    put.run(old, "東京", table === "playstate" ? 20 : 10);
    put.run(current("東京"), "東京", 15);
  }
  const snapshot = () =>
    ["watch_history", "playstate", "playback_progress"].map((table) => db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
  const before = snapshot(),
    waiting = due(db);
  const { rekeyTitleKeys, undoTitleKeys } = await migration();
  const version = () => one(db, "SELECT version FROM cache_versions WHERE id='history'");
  const v = version();
  const result = rekeyTitleKeys(db);
  assert.equal(version(), v + 1);
  const copy = new Database(result.snapshot, { readonly: true });
  try {
    assert.deepEqual(copy.prepare("SELECT * FROM watch_history ORDER BY rowid").all(), before[0]);
  } finally {
    copy.close();
  }
  assert.deepEqual(
    snapshot()[0],
    before[0].map((row) => ({ ...row, media_key: row.media_key === old ? current(row.title) : row.media_key }))
  );
  assert.deepEqual(due(db), waiting);
  for (const [i, time] of [
    [1, 20],
    [2, 15],
  ])
    assert.deepEqual(
      snapshot()[i].map((r) => [r.media_key, r.updated_at]),
      [[current("東京"), time]]
    );
  const n = counts(db);
  rekeyTitleKeys(db);
  assert.equal(counts(db), n);
  assert.equal(version(), v + 1);
  undoTitleKeys(db);
  assert.deepEqual(snapshot(), before);
});
test("edited titles can swap keys, and ambiguous rows and unrelated scopes remain intact", async (t) => {
  const { db } = fixture(t);
  const a = current("Alien"),
    b = current("Dune");
  db.prepare("INSERT INTO playstate(media_key,title) VALUES (?,'Dune'),(?,'Alien')").run(a, b);
  seed(db, "edited", "Arrival", old);
  seed(db, "ambiguous", "", old);
  seed(db, "custom", "東京", "custom:title:-");
  seed(db, "prefix", "東京", "movie:none:none:title:u.old");
  db.prepare(
    "INSERT INTO sync_history(media_type,title,activity_group_key,activity_item_key) VALUES ('movie','東京','custom','movie|media:movie:none:none:title:')"
  ).run();
  const { rekeyTitleKeys, undoTitleKeys } = await migration();
  const snapshot = () => db.prepare("SELECT media_key,title FROM playstate ORDER BY rowid").all();
  const before = snapshot();
  rekeyTitleKeys(db);
  assert.deepEqual(snapshot(), [
    { media_key: b, title: "Dune" },
    { media_key: a, title: "Alien" },
  ]);
  assert.deepEqual(db.prepare("SELECT media_key FROM watch_history ORDER BY rowid").pluck().all(), [
    current("Arrival"),
    old,
    "custom:title:-",
    current("東京"),
  ]);
  const activity = db.prepare("SELECT * FROM sync_history").get();
  assert.equal(activity.activity_group_key, "custom");
  assert.equal(activity.activity_item_key, activityItemKeyFor({ type: "movie", title: "東京" }));
  undoTitleKeys(db);
  assert.deepEqual(snapshot(), before);
});
test("failed safety copy continues, failed move stops opening and rolls back", async (t) => {
  const { dir, db } = fixture(t);
  seed(db);
  db.exec("CREATE TRIGGER stop_move BEFORE UPDATE OF media_key ON watch_history BEGIN SELECT RAISE(ABORT,'move blocked'); END");
  closeTenantDatabase(dir);
  assert.throws(() => openTenantDatabase(dir), /title.*move blocked/i);
  const check = new Database(db.name);
  try {
    assert.equal(one(check, "SELECT media_key FROM watch_history"), old);
    check.exec("DROP TRIGGER stop_move");
    fs.mkdirSync(path.join(dir, "backups"), { recursive: true });
    const bad = path.join(dir, "unwritable");
    fs.writeFileSync(bad, "file");
    const { rekeyTitleKeys } = await migration();
    const result = rekeyTitleKeys(check, { backupDir: bad });
    assert.ok(!result.snapshot && counts(check) > 0);
    assert.equal(one(check, "SELECT media_key FROM watch_history"), current("東京"));
  } finally {
    check.close();
  }
});
test("process death mid-update rolls back, concurrent main opens commit once, downgrade and tenant reopen", async (t) => {
  const { dir, db } = fixture(t);
  seed(db);
  seed(db, "b", "京都");
  const file = db.name;
  closeTenantDatabase(dir);
  await assert.rejects(
    start(
      dir,
      "import Database from 'better-sqlite3'; const db=new Database(" +
        JSON.stringify(file) +
        "); db.function('crash',()=>process.exit(23)); db.exec(\"CREATE TEMP TRIGGER crash_move AFTER UPDATE OF media_key ON watch_history BEGIN SELECT crash(); END\"); (await import('./server/src/utils/rekeyTitleKeys.js')).rekeyTitleKeys(db)"
    ),
    { code: 23 }
  );
  const check = new Database(file);
  try {
    assert.equal(one(check, "SELECT count(*) FROM watch_history WHERE media_key='" + old + "'"), 2);
    await Promise.all([start(dir), start(dir)]);
    assert.equal(counts(check), 2);
    seed(check, "c", "広島");
  } finally {
    check.close();
  }
  const reopened = openTenantDatabase(dir);
  assert.equal(one(reopened, "SELECT count(DISTINCT media_key) FROM watch_history"), 3);
  assert.equal(counts(reopened), 3);
});
test("audit markers, pending reviews and targets, companion, Up Next and Silo round trip", async (t) => {
  const { dir, db } = fixture(t);
  await runWithUserContext({ name: "other", dataDir: dir }, async () => {
    seed(db);
    const record = { media_key: old, source: "silo", watched_at: date, title: "東京", media_type: "movie" };
    repo.recordDeletedWatchSuppression(record);
    recordWatchAuditEvent({
      eventType: "history_deleted",
      mediaKey: old,
      source: "silo",
      title: record.title,
      payload: { record, pad: "x".repeat(1200) },
    });
    const episode = "episode:1:1:title:---s01e01",
      title = "काल - S01E01";
    const { run } = createRewatchRun({
      requestId: "r",
      scope: "show",
      show: { key: "title:क-ल", title: "काल", titleKey: "क-ल" },
      episodes: [{ key: episode, title, season: 1, episode: 1 }],
      targets: [{ episodeKey: episode, provider: "emby", connectionId: "c" }],
    });
    db.prepare(
      "INSERT INTO manual_watch_reviews(id,media_key,source,title,media_type,source_fingerprint,media_json,created_at,updated_at,rewatch_run_id,rewatch_episode_key) VALUES ('r',?,'emby',?,'episode','f',?,1,2,?,?)"
    ).run(episode + "|rewatch|" + run.id + "|c", title, JSON.stringify({ rewatchEpisodeKey: episode }), run.id, episode);
    db.prepare(
      "INSERT INTO manual_watch_reviews(id,media_key,source,title,media_type,source_fingerprint,media_json,created_at,updated_at) VALUES ('w',?,'emby','東京','movie','f','{}',1,2)"
    ).run(old + "|wizard|c");
    db.prepare(
      "INSERT INTO left_out_titles(id,connection_id,provider,media_type,title,title_key,created_at) VALUES ('l','c','emby','movie','काल','क ल',1)"
    ).run();
    db.prepare("INSERT INTO companion_deletions(id,media_type,media_key,title,deleted_at) VALUES ('x','movie',?,'東京',10)").run(old);
    db.prepare("INSERT INTO poster_cache(id,media_key) VALUES ('p',?)").run(old);
    db.prepare(
      "INSERT INTO up_next_removal_jobs(id,dismissal_id,dismissal_at,media_key,media_json,target_provider,target_connection_id,created_at,updated_at) VALUES ('j','d',1,?,?,'emby','c',1,2)"
    ).run(old, JSON.stringify(record));
    db.prepare(
      "INSERT INTO silo_playback_receipts(connection_id,silo_server_id,profile_id,session_id,media_item_id,watch_history_id,media_key,outcome,processed_at) VALUES ('c','s','p','a','i','a',?,'ok','1')"
    ).run(old);
    for (const profile of ["p", "other"])
      db.prepare(
        "INSERT INTO silo_state_observations(connection_id,silo_server_id,profile_id,content_id,media_type,media_key,observed_at) VALUES ('c','s',?,'i','movie',?,'1')"
      ).run(profile, old);
    db.prepare(
      "INSERT INTO silo_writeback_deliveries(connection_id,silo_server_id,profile_id,media_key,action,source_timestamp,payload_json,status,created_at,updated_at) VALUES ('c','s','p',?,'watched','1',?,'pending','1','2')"
    ).run(old, JSON.stringify({ media: { title: "京都" } }));
    const tables = [
      "rewatch_runs",
      "rewatch_episodes",
      "rewatch_targets",
      "manual_watch_reviews",
      "left_out_titles",
      "companion_deletions",
      "poster_cache",
      "up_next_removal_jobs",
      "silo_playback_receipts",
      "silo_state_observations",
      "silo_writeback_deliveries",
      "deleted_watch_suppressions",
    ];
    const snapshot = () => tables.map((table) => db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
    const before = snapshot();
    const { rekeyTitleKeys, undoTitleKeys } = await migration();
    rekeyTitleKeys(db);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    const key = mediaKeyFor({ type: "episode", title, season: 1, episode: 1 });
    const [[r], [e], [target], [review, wizard], [left], [companion], posters, [job], [receipt], [matched, unknown], [delivery], markers] =
      snapshot();
    assert.equal(r.show_title_key, "काल");
    assert.equal(e.show_title_key, "काल");
    assert.equal(left.title_key, "काल");
    for (const value of [e.episode_key, target.episode_key, review.rewatch_episode_key, JSON.parse(review.media_json).rewatchEpisodeKey])
      assert.equal(value, key);
    assert.equal(review.media_key, key + "|rewatch|" + run.id + "|c");
    assert.equal(wizard.media_key, current("東京") + "|wizard|c");
    for (const value of [companion.media_key, job.media_key, JSON.parse(job.media_json).media_key, receipt.media_key, matched.media_key])
      assert.equal(value, current("東京"));
    assert.equal(unknown.media_key, old);
    assert.equal(delivery.media_key, current("京都"));
    assert.equal(posters.length, 0);
    assert.equal(markers.length, 2);
    assert.ok(repo.lastDeletedWatchAt({ ...record, media_key: null }) > 0);
    assert.equal(repo.lastDeletedWatchAt({ ...record, title: "京都" }), 0);
    assert.ok(repo.isDeletedWatchSuppressed(record));
    const n = counts(db);
    rekeyTitleKeys(db);
    assert.equal(counts(db), n);
    undoTitleKeys(db);
    assert.deepEqual(snapshot(), before);
    assert.ok(repo.isDeletedWatchSuppressed(record), "old exact date still blocks a return");
    assert.equal(repo.lastDeletedWatchAt(record), 0);
  });
});
test("old activity splits retries and preserves Trakt decisions including later success", async (t) => {
  const { dir, db } = fixture(t);
  await runWithUserContext({ name: "other", dataDir: dir }, async () => {
    const item = (name) => ({ type: "episode", title: name + " - S01E01", season: 1, episode: 1 });
    for (const [i, title] of ["東京", "京都", "大阪", "大阪"].entries()) {
      const dismissed = i === 0 || i === 2;
      db.prepare(
        "INSERT INTO sync_history(timestamp,media_type,title,activity_group_key,activity_item_key,action,status,raw_payload_debug,target_states) VALUES (?,'episode',?,'show|title:s01e01','episode|title:s01e01','watched',?,?,?)"
      ).run(
        i + 1,
        item(title).title,
        dismissed ? "skipped" : "success",
        JSON.stringify({ dismissalHistory: dismissed ? [{ target: "trakt", reason: "not_found", timestamp: i + 1 }] : [] }),
        JSON.stringify([{ target: "trakt", status: dismissed ? "skipped" : "success" }])
      );
    }
    const { rekeyTitleKeys } = await migration();
    rekeyTitleKeys(db);
    assert.ok(isTraktNotFoundDismissed(item("東京")));
    assert.ok(!isTraktNotFoundDismissed(item("京都")));
    assert.ok(!isTraktNotFoundDismissed(item("大阪")));
    for (const title of ["東京", "京都", "大阪"]) {
      const row = await getLatestSyncActivityByItemKey(activityItemKeyFor(item(title)));
      assert.equal(row.title, item(title).title);
      assert.equal(row.activityGroupKey, activityGroupKeyFor(item(title)));
    }
  });
});
// Opt in where the historical tag and tar are available. Run the actual old
// schema, migrations and key writer twice, with a new-version boot in between.
if (process.env.PLEKT_TIME_KEYS === "1")
  test("v2.8.0 database, update, v2.8.0 write and update again", async () => {
    const dir = path.join(root, "old-source"),
      data = path.join(root, "old-data");
    fs.mkdirSync(dir);
    const archive = path.join(dir, "source.tar");
    await run("git", ["archive", "-o", archive, "v2.8.0", "server/src", "package.json"]);
    await run("tar", ["-xf", archive, "-C", dir]);
    const base = pathToFileURL(path.join(dir, "server", "src")).href;
    const before =
      "import {registerHooks} from 'node:module'; registerHooks({resolve(spec,context,next){return next(spec,/^[a-z@]/.test(spec)?{...context,parentURL:import.meta.url}:context)}});" +
      "const {adminDb:db}=await import('" +
      base +
      "/db.js'); const {mediaKeyFor}=await import('" +
      base +
      "/utils/mediaRecordIdentity.js');";
    const write = (name) =>
      start(
        data,
        before +
          "const title='" +
          name +
          "'; db.prepare(\"INSERT INTO watch_history(id,title,media_type,media_key,watched_at,updated_at) VALUES (?,?,'movie',?,'2026-01-01',17)\").run(title,title,mediaKeyFor({type:'movie',title})); db.close()"
      );
    for (const name of ["東京", "京都"]) {
      await write(name);
      await start(data);
    }
    const db = openTenantDatabase(data);
    try {
      assert.equal(one(db, "SELECT count(*) FROM watch_history WHERE updated_at=17"), 2);
      assert.equal(one(db, "SELECT count(DISTINCT media_key) FROM watch_history"), 2);
    } finally {
      closeTenantDatabase(data);
    }
  });
if (process.env.PLEKT_TIME_KEYS === "1")
  test("100000 watches, 20000 affected", async (t) => {
    const { db } = fixture(t);
    const put = db.prepare("INSERT INTO watch_history(id,title,media_key,media_type,watched_at) VALUES (?,?,?,'movie',?)");
    db.transaction(() => {
      for (let i = 0; i < 100000; i++)
        put.run(String(i), i < 20000 ? "東京" + i : "Film" + i, i < 20000 ? old + i : "movie:none:none:title:film" + i, date);
    })();
    const { rekeyTitleKeys } = await migration();
    const size = () => one(db, "PRAGMA page_count") * one(db, "PRAGMA page_size");
    const before = size(),
      start = performance.now(),
      { snapshot } = rekeyTitleKeys(db),
      elapsed = performance.now() - start;
    console.log("timing:", { ms: Math.round(elapsed), before, after: size(), copy: fs.statSync(snapshot).size });
    assert.equal(counts(db), 20000);
    assert.equal(one(db, "SELECT count(*) FROM watch_history"), 100000);
  });
