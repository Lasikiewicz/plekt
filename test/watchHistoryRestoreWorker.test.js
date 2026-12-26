import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { makeTempDataDir } from "./helpers.js";

// Item 117: a restore ran in one synchronous step on the main thread. It now runs in a worker, and still changes
// everything or nothing.
makeTempDataDir("plekt-restore-worker-");
const { db, expectOtherWriter, getActiveUserDb, latestLiveChangeId } = await import("../server/src/db.js");
const backups = await import("../server/src/utils/watchHistoryBackups.js");
const { waitForHistoryReplacement } = await import("../server/src/utils/watchHistoryRestore.js");
const { withoutHistoryRowTriggers } = await import("../server/src/utils/bulkHistoryWrite.js");
const { getCachedHistory } = await import("../server/src/utils/dataRepo.js");
const { readTableInPages, readWatchedPlaysInPages } = await import("../server/src/utils/pagedTableReads.js");
const runtime = await import("../server/src/utils/syncRuntime.js");
const logger = await import("../server/src/utils/diagnosticLogger.js");
const { buildCompoundEpisodeIndex, buildCompoundEpisodeIndexInSlices } = await import("../server/src/utils/compoundEpisode.js");
test.after(() => db.close());

const ROWS = 3000;
const insert = db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,tmdb_id,media_key,sync_action,created_at,updated_at)
  VALUES (?,?,?,'movie',?,'plex',?,?,'watched',1,1)`);
const addPlay = (id) => insert.run(id, `Film ${id}`, `film ${id}`, new Date(1.6e12 + id.length * 1000).toISOString(), "1", `movie:${id}`);
const TABLES = ["watch_history", "playstate", "playback_progress", "personal_ratings"];
const contents = () => Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT rowid AS r, * FROM ${table} ORDER BY rowid`).all()]));
const triggers = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all();
const claim = (id) => runtime.setRuntimeState({ restoreSyncActive: Boolean(id), restoreSyncRunId: id });

db.transaction(() => {
  for (let index = 0; index < ROWS; index += 1) addPlay(`p${String(index).padStart(5, "0")}`);
  db.exec(`INSERT INTO playstate (media_key,title,title_lower,media_type,state,updated_at) SELECT media_key,title,title_lower,media_type,'watched',1 FROM watch_history ORDER BY id;
    INSERT INTO personal_ratings (media_key,media_type,title,rating,created_at,updated_at) VALUES ('tmdb:movie:1','movie','Film',8,1,1)`);
})();
const saved = contents();
const backup = await backups.createWatchHistoryBackup({ reason: "test" });

// A copy of the backup with its data changed and its checksum made right again.
function editedBackup(name, edit) {
  const folder = backups.watchBackupStatus().backupsDir;
  const document = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(folder, backup.name))));
  edit(document.data);
  document.dataChecksum = crypto.createHash("sha256").update(JSON.stringify(document.data)).digest("hex");
  fs.writeFileSync(path.join(folder, name), zlib.gzipSync(JSON.stringify(document)));
  return name;
}

function changeEverything() {
  db.exec("DELETE FROM watch_history WHERE rowid % 2 = 0; UPDATE playstate SET state='unwatched'; DELETE FROM personal_ratings");
  addPlay("newer-than-the-backup");
}

test("a restore gives the backed-up rows while other work goes on, and later changes are still logged", async () => {
  changeEverything();
  await getCachedHistory();
  const before = { triggers: triggers(), change: latestLiveChangeId() };
  let turns = 0;
  const timer = setInterval(() => {
    // Reads before it writes, which fails outright if another connection commits in between.
    db.transaction(() => {
      const count = Number(db.prepare("SELECT data FROM settings WHERE id='turns'").get()?.data || 0);
      db.prepare("INSERT INTO settings (id,data,updated_at) VALUES ('turns',?,1) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(String(count + 1));
    })();
    turns += 1;
  }, 1);
  await claim("run-1");
  try {
    await backups.restoreWatchHistoryBackup(backup.name, { mode: "replace", ownerId: "run-1" });
  } finally {
    clearInterval(timer);
  }
  assert.deepEqual(contents(), saved);
  assert.ok(turns > 5, "the event loop kept turning");
  assert.equal(db.prepare("SELECT data FROM settings WHERE id='turns'").get().data, String(turns), "no write was lost");
  assert.equal(db.pragma("busy_timeout", { simple: true }), 5000);
  assert.deepEqual(triggers(), before.triggers);
  assert.equal(latestLiveChangeId() - before.change, 3, "one marker per table, not one per row");
  assert.equal((await getCachedHistory()).length, ROWS, "the row cache read the table again");
  addPlay("later");
  assert.equal((await getCachedHistory()).length, ROWS + 1);
  db.prepare("DELETE FROM watch_history WHERE id='later'").run();
});

test("a row that cannot be stored leaves everything as it was", async () => {
  changeEverything();
  const before = { contents: contents(), triggers: triggers(), change: latestLiveChangeId() };
  const early = editedBackup("plekt-watch-history-20200101T000000Z.json.gz", (data) => { data.playstate.at(-1).media_type = { not: "text" }; });
  await assert.rejects(backups.restoreWatchHistoryBackup(early, { mode: "replace" }));
  // This one passes the loading step and fails inside the transaction, after the history rows are in.
  const late = editedBackup("plekt-watch-history-20200102T000000Z.json.gz", (data) => { data.playbackProgress = [{ ...data.playstate[0], source: "plex", position_ms: 1, duration_ms: 2, progress: 50, media_key: "x", updated_at: null, title: null, media_type: null }]; });
  db.exec("CREATE TRIGGER refuse_progress BEFORE INSERT ON playback_progress BEGIN SELECT RAISE(ABORT, 'refused'); END");
  try {
    await assert.rejects(backups.restoreWatchHistoryBackup(late, { mode: "replace" }), /refused/);
  } finally {
    db.exec("DROP TRIGGER refuse_progress");
  }
  assert.deepEqual({ contents: contents(), triggers: triggers(), change: latestLiveChangeId() }, before);
  assert.equal(db.pragma("busy_timeout", { simple: true }), 5000);
});

test("a restore cleared while its file loads changes nothing", async () => {
  await claim("run-2");
  const before = contents();
  const restore = backups.restoreWatchHistoryBackup(backup.name, { mode: "replace", ownerId: "run-2" });
  await claim("");
  await assert.rejects(restore, /cancelled before anything was changed/);
  assert.deepEqual(contents(), before);
});

test("a change asked for during a restore is made to the restored history", async () => {
  const restore = backups.restoreWatchHistoryBackup(backup.name, { mode: "replace" });
  const change = waitForHistoryReplacement().then(() => addPlay("marked-meanwhile"));
  await Promise.all([restore, change]);
  assert.ok(db.prepare("SELECT 1 FROM watch_history WHERE id='marked-meanwhile'").get());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, ROWS + 1);
  await waitForHistoryReplacement();
});

test("a dry run reports the file and changes nothing", async () => {
  const before = contents();
  const result = await backups.restoreWatchHistoryBackup(backup.name, { mode: "replace", dryRun: true });
  assert.deepEqual([result.dryRun, result.watchHistory, result.personal.ratings], [true, ROWS, 1]);
  assert.deepEqual(contents(), before);
  await assert.rejects(backups.restoreWatchHistoryBackup("plekt-watch-history-20190101T000000Z.json.gz", { dryRun: true }), /ENOENT/);
});

test("a bulk change that fails puts the row triggers back", () => {
  const before = triggers();
  assert.throws(() => withoutHistoryRowTriggers(db, () => {}), /open transaction/);
  assert.throws(() => db.transaction(() => withoutHistoryRowTriggers(db, () => { throw new Error("stop"); }))(), /stop/);
  assert.deepEqual(triggers(), before);
});

test("the paged reads after a restore give what one query gives", async () => {
  db.exec("UPDATE watch_history SET watched_at=NULL WHERE rowid % 7 = 0; UPDATE watch_history SET sync_action=NULL WHERE rowid % 5 = 0; UPDATE watch_history SET sync_action='unwatched' WHERE rowid % 11 = 0");
  assert.deepEqual(await readTableInPages("watch_history"), db.prepare("SELECT * FROM watch_history").all());
  assert.deepEqual(await readTableInPages("playstate"), db.prepare("SELECT * FROM playstate").all());
  assert.deepEqual(await readWatchedPlaysInPages(), db.prepare("SELECT * FROM watch_history WHERE sync_action IS NULL OR sync_action NOT IN ('unwatched', 'unplayed') ORDER BY watched_at ASC, id ASC").all());
});

test("log lines wait in memory while the worker may hold the database", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  logger.startCapturing();
  const stored = () => db.prepare("SELECT COUNT(*) AS n FROM diagnostic_log WHERE message LIKE 'restore-log-line%'").get().n;
  const done = expectOtherWriter(getActiveUserDb());
  try {
    // More lines than the size at which the log saves at once, then longer than its timer.
    for (let index = 0; index < 250; index += 1) console.log(`restore-log-line ${index}`);
    logger.getLogs({ limit: 10 });
    t.mock.timers.tick(1300);
    assert.equal(stored(), 0);
  } finally {
    done();
  }
  t.mock.timers.tick(1300);
  assert.equal(stored(), 250, "every line is saved afterwards");
  logger.stopCapturing();
});

test("the episode index built in slices is the index built at once", async () => {
  const rows = [];
  for (let index = 0; index < 900; index += 1) rows.push({ media_type: "episode", show_title: `Show ${index >> 1}`, season: 1, episode: 21 + (index % 2), episode_title: `Finale (${1 + (index % 2)})`, source: "plex" });
  const whole = buildCompoundEpisodeIndex(rows);
  assert.ok(whole.size > 0);
  assert.deepEqual([...await buildCompoundEpisodeIndexInSlices(rows)], [...whole]);
});

test("the worker never loads db.js, which would set the database up and start timers again", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, target] of fs.readFileSync(file, "utf8").matchAll(/^(?:import|export)[^;]*?from\s*"(\.[^"]+)"/gm)) visit(path.resolve(path.dirname(file), target));
  };
  visit(path.resolve("server/src/utils/watchHistoryRestoreWorker.js"));
  assert.ok(seen.size > 5);
  assert.deepEqual([...seen].filter((file) => /[\\/]db\.js$/.test(file)), []);
});
