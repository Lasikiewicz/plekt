import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";
import { mediaKeyFor } from "../server/src/utils/mediaRecordIdentity.js";
import { writeBackupFile } from "../server/src/utils/watchHistoryBackupFile.js";
import { restoreBackupFile } from "../server/src/utils/watchHistoryRestoreFile.js";

const root = makeTempDataDir("plekt-title-restore-");
const { db, getActiveUserDb } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { importCollectionBatch } = await import("../server/src/utils/backup.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const key = "movie:none:none:title:-";
const when = "2026-07-01T00:00:00.000Z";
const title = "東京";
const row = {
  id: "old",
  data: {
    mediaType: "movie",
    title,
    mediaKey: key,
    source: "emby",
    watchedAt: when,
    syncAction: "watched",
    syncDispatchTelemetry: "Dispatch Status: settled",
    updatedAt: 100,
    createdAt: 50,
  },
};
const collections = { watchHistory: [row], playstate: [{ ...row, id: key }], playbackProgress: [{ ...row, id: key }] };
const tables = ["watch_history", "playstate", "playback_progress"];
const clear = () => db.exec("DELETE FROM watch_history; DELETE FROM playstate; DELETE FROM playback_progress");
const seed = () =>
  db
    .prepare(
      "INSERT INTO watch_history (id,media_key,title,media_type,watched_at) VALUES ('current','movie:none:none:title:test','Test','movie',?)"
    )
    .run(when);
const check = (mode) => {
  for (const table of tables)
    assert.match(
      db
        .prepare("SELECT media_key FROM " + table + " WHERE title=?")
        .pluck()
        .get(title),
      /^movie:none:none:title:u\.[0-9a-f]{32}$/,
      table
    );
  assert.equal(db.prepare("SELECT count(*) FROM watch_history").pluck().get(), mode === "replace" ? 1 : 2);
};
test.after(() => db.close());
for (const owner of ["main", "other"]) {
  const asOwner = (fn) => (owner === "main" ? fn() : runWithUserContext({ name: owner, dataDir: path.join(root, owner) }, fn));
  for (const mode of ["merge", "replace"]) {
    test(owner + " " + mode + " browser collection restore", () =>
      asOwner(() => {
        clear();
        seed();
        for (const [name, rows] of Object.entries(collections)) importCollectionBatch(name, rows, { reset: mode === "replace" });
        check(mode);
      })
    );
    test(owner + " " + mode + " watch file restore commits converted rows", () =>
      asOwner(async () => {
        clear();
        const dbPath = getActiveUserDb().name;
        const file = path.join(root, owner + mode + ".json.gz");
        db.prepare("INSERT INTO watch_history (id,media_key,title,media_type,watched_at) VALUES ('old',?,?,'movie',?)").run(key, title, when);
        for (const table of tables.slice(1))
          db.prepare("INSERT INTO " + table + " (media_key,title,media_type,updated_at) VALUES (?,?,'movie',1)").run(key, title);
        writeBackupFile({ dbPath, file });
        clear();
        seed();
        await restoreBackupFile(
          { file, dbPath, mode },
          {
            ready() {},
            committed() {
              check(mode);
            },
          }
        );
      })
    );
  }
  test(owner + " Plekt full restore replaces included collections", () =>
    asOwner(async () => {
      clear();
      seed();
      const filePath = path.join(root, owner + "full.json");
      fs.writeFileSync(filePath, JSON.stringify({ format: "plekt-backup", version: 1, collections }));
      const job = await runPlektRestore({ filePath });
      assert.equal(job.status, "complete", job.error);
      check("replace");
    })
  );
}
test("merging an old title cannot overwrite an unrelated ASCII state at its former key", async () => {
  for (const browser of [true, false]) {
    clear();
    const shared = "movie:none:none:title:a-";
    const save = (title, ts) => {
      for (const table of tables.slice(1))
        db.prepare("INSERT INTO " + table + " (media_key,title,media_type,updated_at) VALUES (?,?,'movie',?)").run(shared, title, ts);
    };
    const file = path.join(root, "collision.json.gz");
    const dbPath = getActiveUserDb().name;
    save("A界", 2);
    writeBackupFile({ dbPath, file });
    clear();
    save("A!", 1);
    if (browser)
      for (const name of ["playstate", "playbackProgress"]) {
        importCollectionBatch(name, [{ id: shared, data: { ...row.data, title: "A界", mediaKey: shared } }]);
      }
    else await restoreBackupFile({ file, dbPath, mode: "merge" }, { ready() {}, committed() {} });
    for (const table of tables.slice(1)) {
      const data = db.prepare("SELECT title,media_key FROM " + table + " ORDER BY title").all();
      assert.deepEqual(
        data,
        ["A!", "A界"].map((title) => ({ title, media_key: mediaKeyFor({ title, type: "movie" }) }))
      );
    }
  }
});
test("full restore keeps pending review, episode, target and run keys together across collections", async () => {
  const { createRewatchRun } = await import("../server/src/utils/rewatchState.js");
  const episode = "episode:1:1:title:---s01e01",
    name = "काल - S01E01";
  const { run } = createRewatchRun({
    requestId: "r",
    scope: "show",
    show: { key: "title:क-ल", title: "काल", titleKey: "क-ल" },
    episodes: [{ key: episode, title: name, season: 1, episode: 1 }],
    targets: [{ episodeKey: episode, provider: "emby", connectionId: "c" }],
  });
  db.prepare(
    "INSERT INTO manual_watch_reviews(id,media_key,source,title,media_type,source_fingerprint,media_json,created_at,updated_at,rewatch_run_id,rewatch_episode_key) VALUES ('r',?,'emby',?,'episode','f',?,1,2,?,?)"
  ).run(episode + "|rewatch|" + run.id + "|c", name, JSON.stringify({ rewatchEpisodeKey: episode }), run.id, episode);
  const rows = (table) =>
    db
      .prepare("SELECT rowid AS docid,* FROM " + table)
      .all()
      .map((data) => ({ id: String(data.id || data.docid), data }));
  const collections = {
    manualWatchReviews: rows("manual_watch_reviews"),
    rewatchRuns: rows("rewatch_runs"),
    rewatchEpisodes: rows("rewatch_episodes"),
    rewatchTargets: rows("rewatch_targets"),
  };
  db.exec("DELETE FROM manual_watch_reviews; DELETE FROM rewatch_runs");
  const filePath = path.join(root, "rewatch.json");
  fs.writeFileSync(filePath, JSON.stringify({ format: "plekt-backup", version: 1, collections }));
  const job = await runPlektRestore({ filePath });
  assert.equal(job.status, "complete", job.error);
  const saved = rows("rewatch_episodes")[0].data;
  assert.equal(saved.show_title_key, "काल");
  assert.equal(saved.show_key, rows("rewatch_runs")[0].data.show_key);
  assert.match(saved.episode_key, /:title:u\./);
  assert.equal(rows("rewatch_targets")[0].data.episode_key, saved.episode_key);
  assert.equal(rows("manual_watch_reviews")[0].data.rewatch_episode_key, saved.episode_key);
});
test("a scheduled cycle after opening legacy settled watches sends no plays", async (t) => {
  const dataDir = path.join(root, "restart");
  const { openTenantDatabase, closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
  const oldDb = openTenantDatabase(dataDir);
  oldDb
    .prepare(
      "INSERT INTO watch_history(id,title,media_type,media_key,sync_action,source,watched_at,sync_dispatch_json,sync_dispatch_telemetry) VALUES ('a',?,'movie',?,'watched','manual',?,?,?)"
    )
    .run(title, key, when, JSON.stringify({ v: 1, settled: true, status: "success" }), "Dispatch Status: success");
  closeTenantDatabase(dataDir);
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (!["GET", "HEAD"].includes(init.method || "GET")) writes.push(String(url));
    return Response.json(String(url).includes("Sessions") ? [] : { Items: [], TotalRecordCount: 0 });
  });
  await runWithUserContext({ name: "restart", dataDir }, async () => {
    const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
    for (const provider of ["trakt", "simkl"])
      saveTrackerConnection({
        provider,
        remoteUserId: "account",
        clientId: "client",
        accessToken: "stub",
        refreshToken: "stub",
        accessTokenExpiresAt: Date.now() + 86400000,
        baselineComplete: true,
      });
    await saveMediaConfig({ emby: { baseUrl: "http://emby.test", apiKey: "key", userId: "1" } });
    const result = await runScheduledSync(() => {}, { forceCatchup: true });
    assert.ok(!result.skipped);
    assert.equal(result.manualDispatchesSynced, 0);
    assert.equal(db.prepare("SELECT count(*) FROM tracker_write_intents").pluck().get(), 0);
    assert.deepEqual(writes, []);
    assert.notEqual(db.prepare("SELECT media_key FROM watch_history WHERE id='a'").pluck().get(), key);
    assert.equal(db.prepare("SELECT media_key FROM watch_history WHERE id='a'").pluck().get(), mediaKeyFor({ type: "movie", title }));
  });
});
