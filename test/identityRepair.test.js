import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-identity-repair-");
const { db } = await import("../server/src/db.js");
const scanner = await import("../server/src/utils/identityRepairScan.js");
const repair = await import("../server/src/utils/identityRepair.js");

test.after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const idKey = (type, id) => `movie:none:none:${type}:${id}`;
const titleKey = (slug) => `movie:none:none:title:${slug}`;

const insertPlaystate = db.prepare(`INSERT INTO playstate
  (media_key, title, title_lower, media_type, state, watched_at, last_source, sources, imdb_id, tmdb_id, tvdb_id, poster_url, updated_at)
  VALUES (@key, @title, @lower, 'movie', @state, @watched, 'plex', @sources, @imdb, @tmdb, NULL, @poster, @updated)`);
const insertHistory = db.prepare(`INSERT INTO watch_history
  (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, media_key, created_at, updated_at)
  VALUES (@id, @title, @lower, 'movie', '2026-01-01T00:00:00.000Z', 'plex', @imdb, @tmdb, @key, 1, 1)`);

function playstate(title, key, { state = "watched", watched = "2025-05-05T00:00:00.000Z", sources = ["plex"], imdb = null, tmdb = null, poster = null, updated = 100 } = {}) {
  insertPlaystate.run({ key, title, lower: title.toLowerCase(), state, watched, sources: JSON.stringify(sources), imdb, tmdb, poster, updated });
}
function history(id, title, key, { imdb = null, tmdb = null } = {}) {
  insertHistory.run({ id, title, lower: title.toLowerCase(), key, imdb, tmdb });
}

// Dune: one ID sibling in playstate, with a title-only shadow. Mergeable.
playstate("Dune", idKey("imdb", "tt1160419"), { imdb: "tt1160419", tmdb: "438631", sources: ["plex"], watched: "2024-02-02T00:00:00.000Z" });
playstate("Dune", titleKey("dune"), { sources: ["trakt"], watched: "2020-01-01T00:00:00.000Z", poster: "p.jpg" });
history("dune-title", "Dune", titleKey("dune"));
history("dune-id", "Dune", idKey("imdb", "tt1160419"), { imdb: "tt1160419", tmdb: "438631" });
// Heat: the only ID is in watch_history, so the playstate row is rekeyed.
history("heat-id", "Heat", idKey("tmdb", "949"), { tmdb: "949" });
playstate("Heat", titleKey("heat"), { sources: ["emby"] });
// Moana: two films share the title. Review.
playstate("Moana", idKey("imdb", "tt3521164"), { imdb: "tt3521164", tmdb: "277834" });
playstate("Moana", idKey("imdb", "tt27419466"), { imdb: "tt27419466", tmdb: "1108427" });
playstate("Moana", titleKey("moana"), { watched: "2020-08-23T12:32:00.000Z" });
// Orphan: no sibling at all. Review.
playstate("Obscure Film", titleKey("obscure-film"));
// Tenet: title-only row is newer and disagrees with the one sibling. Review.
playstate("Tenet", idKey("imdb", "tt6723592"), { imdb: "tt6723592", state: "watched", updated: 100 });
playstate("Tenet", titleKey("tenet"), { state: "unwatched", updated: 500 });
// Different title, same words: never a sibling of Moana.
playstate("Moana 2", idKey("imdb", "tt13622970"), { imdb: "tt13622970" });

const snapshot = () => ({
  playstate: db.prepare("SELECT * FROM playstate ORDER BY media_key").all(),
  history: db.prepare("SELECT id, media_key, imdb_id, tmdb_id, updated_at FROM watch_history ORDER BY id").all(),
});

test("classifier: one ID identity is mergeable, none or several is review", () => {
  const titleRows = [
    { table: "playstate", key: titleKey("a"), title: "A", titleLower: "a" },
    { table: "playstate", key: titleKey("b"), title: "B", titleLower: "b" },
    { table: "playstate", key: titleKey("c"), title: "C", titleLower: "c" },
    { table: "playstate", key: titleKey("d"), title: "D", titleLower: "d", newerDisagrees: true },
  ];
  const idRows = [
    { table: "playstate", key: idKey("imdb", "tt1"), titleLower: "a", ids: { imdb: "tt1" } },
    { table: "watch_history", key: idKey("imdb", "tt1"), titleLower: "a", ids: { imdb: "tt1" } },
    { table: "playstate", key: idKey("imdb", "tt2"), titleLower: "b", ids: { imdb: "tt2" } },
    { table: "playstate", key: idKey("tmdb", "3"), titleLower: "b", ids: { tmdb: "3" } },
    { table: "playstate", key: idKey("imdb", "tt4"), titleLower: "d", ids: { imdb: "tt4" } },
  ];
  const result = Object.fromEntries(scanner.classifyTitleOnlyMovies(titleRows, idRows).map((entry) => [entry.titleLower, entry]));
  assert.equal(result.a.class, "mergeable");
  assert.equal(result.a.siblingKey, idKey("imdb", "tt1"));
  assert.equal(result.b.class, "review");
  assert.equal(result.b.reason, "multiple_ids");
  assert.equal(result.c.class, "review");
  assert.equal(result.c.reason, "no_sibling");
  assert.equal(result.d.class, "review");
  assert.equal(result.d.reason, "state_conflict");
});

test("scan counts each class per table and changes no row", () => {
  const before = snapshot();
  const scan = scanner.scanIdentityRepair({ database: db });
  assert.deepEqual(scan.counts.mergeable, { playstate: 2, watch_history: 1 });
  assert.deepEqual(scan.counts.review, { playstate: 3, watch_history: 0 });
  assert.deepEqual(scan.review.map((row) => row.title).sort(), ["Moana", "Obscure Film", "Tenet"]);
  assert.ok(scan.mergeableSamples.length <= 10);
  assert.deepEqual(snapshot(), before);
});

test("upgrade migration 78 stores the scan and changes no watch or playstate row", () => {
  assert.ok(db.prepare("SELECT 1 FROM schema_migrations WHERE id = 78").get());
  const before = snapshot();
  scanner.runIdentityRepairScanOnUpgrade(db);
  const stored = scanner.getIdentityRepairState({ database: db });
  assert.equal(stored.scan.totals.mergeable, 3);
  assert.equal(stored.lastApplied, null);
  assert.deepEqual(snapshot(), before);
});

test("apply merges mergeable rows, leaves review rows, backs up first and calls no provider", async () => {
  const realFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async () => { outbound += 1; throw new Error("no outbound calls allowed"); };
  const order = [];
  const invalidations = [];
  try {
    const reviewBefore = db.prepare("SELECT * FROM playstate WHERE media_key IN (?, ?, ?, ?)").all(titleKey("moana"), titleKey("obscure-film"), titleKey("tenet"), idKey("imdb", "tt6723592"));
    const result = await repair.applyIdentityRepair({
      database: db,
      backup: async (options) => { order.push(`backup:${options.reason}`); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playstate WHERE media_key = ?").get(titleKey("dune")).n, 1, "no write before the backup"); return { name: "test-backup" }; },
      invalidate: async (reason) => { invalidations.push(reason); },
    });
    assert.deepEqual(order, ["backup:identity-repair"]);
    assert.deepEqual(invalidations, ["identityRepair"]);
    assert.equal(outbound, 0);
    assert.equal(result.backup, "test-backup");
    assert.deepEqual(result.merged, { playstate: 2, watch_history: 1 });
    assert.equal(result.left, 3);

    // Dune: sources joined, the ID row kept its own date and gained the poster; the title row is gone.
    const dune = db.prepare("SELECT * FROM playstate WHERE media_key = ?").get(idKey("imdb", "tt1160419"));
    assert.deepEqual(JSON.parse(dune.sources), ["plex", "trakt"]);
    assert.equal(dune.watched_at, "2024-02-02T00:00:00.000Z");
    assert.equal(dune.poster_url, "p.jpg");
    assert.equal(db.prepare("SELECT 1 FROM playstate WHERE media_key = ?").get(titleKey("dune")), undefined);
    assert.equal(db.prepare("SELECT media_key FROM watch_history WHERE id = 'dune-title'").get().media_key, idKey("imdb", "tt1160419"));
    // Heat: rekeyed onto the id found in watch_history.
    const heat = db.prepare("SELECT * FROM playstate WHERE title = 'Heat'").get();
    assert.equal(heat.media_key, idKey("tmdb", "949"));
    assert.equal(heat.tmdb_id, "949");
    // Review rows are untouched.
    const reviewAfter = db.prepare("SELECT * FROM playstate WHERE media_key IN (?, ?, ?, ?)").all(titleKey("moana"), titleKey("obscure-film"), titleKey("tenet"), idKey("imdb", "tt6723592"));
    assert.deepEqual(reviewAfter, reviewBefore);
    assert.equal(db.prepare("SELECT watched_at FROM playstate WHERE media_key = ?").get(titleKey("moana")).watched_at, "2020-08-23T12:32:00.000Z");

    const state = scanner.getIdentityRepairState({ database: db });
    assert.equal(state.scan.totals.mergeable, 0);
    assert.deepEqual(state.lastApplied.merged, { playstate: 2, watch_history: 1 });
    assert.equal(state.lastApplied.backup, "test-backup");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("apply stops without writing when the backup fails", async () => {
  playstate("Arrival", idKey("imdb", "tt2543164"), { imdb: "tt2543164" });
  playstate("Arrival", titleKey("arrival"));
  const before = snapshot();
  await assert.rejects(
    repair.applyIdentityRepair({ database: db, backup: async () => { throw new Error("no passphrase"); }, invalidate: async () => {} }),
    { status: 409 },
  );
  assert.deepEqual(snapshot(), before);
});

const noInvalidate = async () => {};
const okBackup = async () => ({ name: "test-backup" });
const row = (key) => db.prepare("SELECT * FROM playstate WHERE media_key = ?").get(key);

test("a title-only movie is not merged into an ID row from a different key prefix", async () => {
  const otherId = "movie:plex:7:imdb:tt0000777";
  const classified = scanner.classifyTitleOnlyMovies(
    [{ table: "playstate", key: titleKey("zed"), title: "Zed", titleLower: "zed" }],
    [{ table: "playstate", key: otherId, titleLower: "zed", ids: { imdb: "tt0000777" } }],
  );
  assert.equal(classified[0].class, "review");
  assert.equal(classified[0].reason, "no_sibling");
  const sameFamily = scanner.classifyTitleOnlyMovies(
    [{ table: "playstate", key: titleKey("zed"), title: "Zed", titleLower: "zed" }],
    [{ table: "playstate", key: idKey("imdb", "tt0000777"), titleLower: "zed", ids: { imdb: "tt0000777" } }],
  );
  assert.equal(sameFamily[0].class, "mergeable");

  playstate("Zed", otherId, { imdb: "tt0000777" });
  playstate("Zed", titleKey("zed"));
  const before = row(titleKey("zed"));
  const scan = scanner.scanIdentityRepair({ database: db });
  assert.ok(scan.review.some((entry) => entry.key === titleKey("zed") && entry.reason === "no_sibling"));
  await repair.applyIdentityRepair({ database: db, backup: okBackup, invalidate: noInvalidate, isBusy: () => "" });
  assert.deepEqual(row(titleKey("zed")), before);
  assert.ok(row(otherId));
});

test("apply returns 409 and writes nothing while a sync run or wizard run is active", async () => {
  playstate("Busy One", idKey("imdb", "tt0000101"), { imdb: "tt0000101" });
  playstate("Busy One", titleKey("busy-one"));
  const before = snapshot();
  let backups = 0;
  const backup = async () => { backups += 1; return { name: "x" }; };
  const runtimeBefore = db.prepare("SELECT data FROM runtime_state WHERE id = 'main'").get();
  const write = (data) => db.prepare(`INSERT INTO runtime_state (id, data, updated_at) VALUES ('main', ?, 1)
    ON CONFLICT(id) DO UPDATE SET data = excluded.data`).run(JSON.stringify(data));
  try {
    write({ syncOperation: { active: true, kind: "force_sync", ownerId: "t", startedAt: Date.now(), heartbeat: Date.now() } });
    await assert.rejects(repair.applyIdentityRepair({ database: db, backup, invalidate: noInvalidate }), { status: 409, code: "SYNC_BUSY" });
    write({ syncOperation: { active: true, kind: "backup_restore", ownerId: "t", startedAt: Date.now(), heartbeat: Date.now() } });
    await assert.rejects(repair.applyIdentityRepair({ database: db, backup, invalidate: noInvalidate }), { status: 409 });
  } finally {
    if (runtimeBefore) write(JSON.parse(runtimeBefore.data));
    else db.prepare("DELETE FROM runtime_state WHERE id = 'main'").run();
  }
  const { createWizardRun, cancelWizardRun } = await import("../server/src/utils/syncWizardStore.js");
  const run = createWizardRun({ scope: { servers: [{ connectionId: "c1", libraryIds: ["l1"] }] } });
  try {
    await assert.rejects(repair.applyIdentityRepair({ database: db, backup, invalidate: noInvalidate }), { status: 409, code: "SYNC_BUSY" });
  } finally {
    cancelWizardRun(run.id);
  }
  assert.equal(backups, 0);
  assert.deepEqual(snapshot(), before);

  // A run that starts during the backup is caught inside the transaction.
  const during = await import("../server/src/utils/syncWizardStore.js");
  let started = null;
  await assert.rejects(
    repair.applyIdentityRepair({
      database: db,
      invalidate: noInvalidate,
      backup: async () => { started = during.createWizardRun({ scope: { servers: [{ connectionId: "c1", libraryIds: ["l1"] }] } }); return { name: "x" }; },
    }),
    { status: 409 },
  );
  during.cancelWizardRun(started.id);
  assert.deepEqual(snapshot(), before);
});

test("classification is recomputed after the backup, inside the transaction", async () => {
  // Alien has one sibling now but gains a second distinct ID during the backup: review, not merged.
  playstate("Alien", idKey("imdb", "tt0078748"), { imdb: "tt0078748" });
  playstate("Alien", titleKey("alien"));
  // Predator has no sibling now but gains one during the backup: merged.
  playstate("Predator", titleKey("predator"), { sources: ["emby"] });
  const alienBefore = row(titleKey("alien"));
  const result = await repair.applyIdentityRepair({
    database: db,
    invalidate: noInvalidate,
    isBusy: () => "",
    backup: async () => {
      playstate("Alien", idKey("imdb", "tt0090605"), { imdb: "tt0090605" });
      playstate("Predator", idKey("imdb", "tt0093773"), { imdb: "tt0093773", sources: ["plex"] });
      return { name: "b" };
    },
  });
  assert.deepEqual(row(titleKey("alien")), alienBefore, "stale mergeable row was not merged");
  assert.equal(row(titleKey("predator")), undefined);
  assert.deepEqual(JSON.parse(row(idKey("imdb", "tt0093773")).sources), ["emby", "plex"]);
  const fresh = scanner.scanIdentityRepair({ database: db });
  assert.equal(fresh.totals.mergeable, 0);
  assert.ok(result.merged.playstate >= 1);
  assert.ok(fresh.review.some((entry) => entry.key === titleKey("alien") && entry.reason === "multiple_ids"));
});

test("a failure inside the transaction rolls every merge back", async () => {
  playstate("Roll A", idKey("imdb", "tt0000201"), { imdb: "tt0000201" });
  playstate("Roll A", titleKey("roll-a"));
  history("roll-b-id", "Roll B", idKey("tmdb", "202"), { tmdb: "202" });
  history("roll-b-title", "Roll B", titleKey("roll-b"));
  const before = snapshot();
  const storedBefore = scanner.getIdentityRepairState({ database: db });
  db.exec(`CREATE TRIGGER identity_repair_fail BEFORE UPDATE ON watch_history WHEN NEW.media_key LIKE '%:tmdb:202' AND OLD.media_key LIKE '%:title:%'
    BEGIN SELECT RAISE(ABORT, 'forced conflict'); END`);
  try {
    await assert.rejects(
      repair.applyIdentityRepair({ database: db, backup: okBackup, invalidate: async () => { throw new Error("must not invalidate"); }, isBusy: () => "" }),
      /forced conflict/,
    );
  } finally {
    db.exec("DROP TRIGGER identity_repair_fail");
  }
  assert.deepEqual(snapshot(), before, "playstate merges done before the failure were rolled back");
  assert.deepEqual(scanner.getIdentityRepairState({ database: db }).lastApplied, storedBefore.lastApplied);
});

test("apply twice is idempotent", async () => {
  const first = await repair.applyIdentityRepair({ database: db, backup: okBackup, invalidate: noInvalidate, isBusy: () => "" });
  assert.ok(first.merged.playstate + first.merged.watch_history > 0);
  const after = snapshot();
  const second = await repair.applyIdentityRepair({ database: db, backup: okBackup, invalidate: noInvalidate, isBusy: () => "" });
  assert.deepEqual(second.merged, { playstate: 0, watch_history: 0 });
  assert.deepEqual(snapshot(), after);
});
