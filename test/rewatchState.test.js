import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-state-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db, getUpNextVersion } = await import("../server/src/db.js");
const rw = await import("../server/src/utils/rewatchState.js");
const { rewatchMigration, REWATCH_MIGRATION_ID } = await import("../server/src/utils/rewatchSchema.js");
const repo = await import("../server/src/utils/mediaConnectionRepo.js");
const { getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { handleWipeData, handleWipeDataPreview } = await import("../server/src/routes/wipeData.js");
const { AUTH } = await import("../server/src/appConfig.js");

const SHOW = { key: "show:tvdb:100", title: "Test Show", titleKey: "test-show", ids: { tvdb: "100", tmdb: "200" } };
const episodes = (count = 3, season = 1) => Array.from({ length: count }, (_, index) => ({
  key: `ep:${season}:${index + 1}`, title: `Test Show - S0${season}E0${index + 1}`, season, episode: index + 1,
  ids: { tvdb: `9${season}${index + 1}`, imdb: `tt${season}${index + 1}` },
}));
const targetsFor = (eps, connections) => eps.flatMap((ep) => connections.map(([provider, connectionId]) => ({
  episodeKey: ep.key, provider, connectionId, itemId: `${connectionId}-${ep.key}`,
})));

function resetRewatch() {
  db.prepare("DELETE FROM rewatch_runs").run();
  db.prepare("DELETE FROM manual_watch_reviews").run();
}

function start(requestId = crypto.randomUUID(), { show = SHOW, eps = episodes(), connections = [["plex", "conn-a"], ["emby", "conn-b"]] } = {}) {
  return rw.createRewatchRun({ requestId, show, scope: "show", episodes: eps, targets: targetsFor(eps, connections) });
}

const target = (runId, episodeKey, connectionId) => db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ? AND connection_id = ?").get(runId, episodeKey, connectionId);

function baseline(row, watched) {
  const result = rw.recordTargetBaseline(row.id, { generation: row.generation, watched, watchedAt: "2026-12-01T20:00:00Z" });
  assert.equal(result.ok, true, result.reason);
  return result.target;
}

function confirmReset(row) {
  const begun = rw.beginTargetWrite(row.id, { generation: row.generation });
  assert.equal(begun.ok, true, begun.reason);
  return rw.recordTargetWriteResult(row.id, { generation: begun.target.generation, outcome: "confirmed" }).target;
}

test("migration creates rewatch tables, indexes and cache triggers on fresh and existing databases", () => {
  const applied = db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get(REWATCH_MIGRATION_ID);
  assert.ok(applied, "migration 79 applied");
  const names = new Set(db.prepare("SELECT name FROM sqlite_master").all().map((row) => row.name));
  for (const name of ["rewatch_runs", "rewatch_episodes", "rewatch_targets", "idx_rewatch_runs_one_active", "idx_rewatch_episodes_imdb",
    "idx_rewatch_targets_connection", "trg_rewatch_targets_cache_update", "trg_rewatch_runs_revision_update",
    "idx_manual_watch_reviews_media_key", "idx_manual_watch_reviews_rewatch_binding"]) assert.ok(names.has(name), name);

  // An existing database with the old review table and a live review.
  const old = new Database(":memory:");
  old.exec(`CREATE TABLE cache_versions (id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO cache_versions VALUES ('history', 1, 0), ('up_next', 1, 0);
    CREATE TABLE manual_watch_reviews (id TEXT PRIMARY KEY, media_key TEXT NOT NULL, connection_id TEXT NOT NULL DEFAULT '', status TEXT);
    CREATE UNIQUE INDEX idx_manual_watch_reviews_media_key ON manual_watch_reviews(media_key);
    INSERT INTO manual_watch_reviews VALUES ('r1', 'episode:x', 'c1', 'pending');`);
  rewatchMigration.up(old);
  rewatchMigration.up(old); // idempotent
  for (const table of ["rewatch_runs", "rewatch_episodes", "rewatch_targets"]) {
    const shape = (database) => database.pragma(`table_info(${table})`).map((c) => `${c.name}:${c.type}:${c.notnull}:${c.dflt_value}:${c.pk}`);
    assert.deepEqual(shape(old), shape(db), `${table} matches schema.sql`);
  }
  const review = old.prepare("SELECT * FROM manual_watch_reviews").get();
  assert.equal(review.media_key, "episode:x");
  assert.equal(review.rewatch_run_id, null);
  const before = old.prepare("SELECT version FROM cache_versions WHERE id='up_next'").get().version;
  old.prepare("INSERT INTO rewatch_runs (id, request_id, show_key, scope, original_episode_count, started_at, created_at, updated_at) VALUES ('r', 'q', 's', 'show', 1, 1, 1, 1)").run();
  assert.ok(old.prepare("SELECT version FROM cache_versions WHERE id='up_next'").get().version > before);
  old.close();
});

test("start is atomic, idempotent by request ID and rejects overlaps", () => {
  resetRewatch();
  const upNextBefore = getUpNextVersion();
  const first = start("req-1");
  assert.equal(first.duplicate, false);
  assert.equal(first.run.original_episode_count, 3);
  assert.equal(rw.listRewatchTargets(first.run.id).length, 6);
  assert.ok(rw.listRewatchTargets(first.run.id).every((row) => row.operation === "read" && row.status === "pending" && row.desired_state === "none"));
  assert.ok(getUpNextVersion() > upNextBefore);

  const again = start("req-1");
  assert.equal(again.duplicate, true);
  assert.equal(again.run.id, first.run.id);
  assert.throws(() => start("req-2"), (error) => error.code === "active_run");
  assert.throws(() => start("req-1", { show: { ...SHOW, key: "other" } }), (error) => error.code === "request_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_runs").get().c, 1);
  // Invalid target rows abort the whole start.
  assert.throws(() => rw.createRewatchRun({ requestId: "bad", show: { ...SHOW, key: "x" }, scope: "show", episodes: episodes(1), targets: [{ episodeKey: "ep:1:1", provider: "trakt", connectionId: "t" }] }));
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_runs WHERE show_key = 'x'").get().c, 0);
});

test("unread and unknown targets authorize reads only; snapshots are never overwritten", () => {
  resetRewatch();
  const { run } = start();
  const unread = target(run.id, "ep:1:1", "conn-a");
  assert.equal(rw.beginTargetWrite(unread.id, { generation: unread.generation }).reason, "read_only");
  assert.deepEqual(rw.listOutstandingRewatchTargets({ connectionId: "conn-a" }).map((row) => row.action), ["read", "read", "read"]);

  const unknown = baseline(unread, null);
  assert.equal(unknown.baseline, "unknown");
  assert.equal(rw.beginTargetWrite(unknown.id, { generation: unknown.generation }).reason, "read_only");
  const watched = baseline(unknown, true);
  assert.equal(watched.operation, "reset");
  assert.equal(watched.original_watched_at, "2026-12-01T20:00:00Z");
  assert.equal(rw.recordTargetBaseline(watched.id, { generation: watched.generation, watched: false }).reason, "not_reading");
  assert.equal(target(run.id, "ep:1:1", "conn-a").original_watched, 1);
  assert.throws(() => db.prepare("UPDATE rewatch_targets SET operation='reset', desired_state='unplayed' WHERE id = ?").run(target(run.id, "ep:1:2", "conn-a").id), /CHECK/);
});

test("stale results are ignored and restart recovery requires reconciliation", () => {
  resetRewatch();
  const { run } = start();
  const row = baseline(target(run.id, "ep:1:1", "conn-a"), true);
  const begun = rw.beginTargetWrite(row.id, { generation: row.generation });
  assert.equal(rw.recordTargetWriteResult(row.id, { generation: row.generation, outcome: "confirmed" }).reason, "stale_generation");
  assert.equal(rw.recoverRewatchAfterRestart(), 1);
  const recovered = rw.getRewatchTarget(row.id);
  assert.equal(recovered.status, "uncertain");
  assert.equal(rw.recordTargetWriteResult(row.id, { generation: begun.target.generation, outcome: "confirmed" }).reason, "stale_generation");
  assert.equal(rw.beginTargetWrite(row.id, { generation: recovered.generation }).reason, "reconcile_first");
  const reconciled = rw.reconcileTarget(row.id, { generation: recovered.generation, watched: false }).target;
  assert.equal(reconciled.status, "confirmed");
  assert.equal(rw.targetState(reconciled).confirmedUnplayed, true);
});

test("Stop restores only originally watched resets; protection is episode-wide inbound and per connection outbound", () => {
  resetRewatch();
  const { run } = start();
  const a1 = confirmReset(baseline(target(run.id, "ep:1:1", "conn-a"), true));
  baseline(target(run.id, "ep:1:1", "conn-b"), false);
  baseline(target(run.id, "ep:1:2", "conn-a"), true); // reset never sent
  baseline(target(run.id, "ep:1:2", "conn-b"), null); // unknown

  const byImdb = { ids: { imdb: "tt11" } };
  const byTitle = { showTitleKey: "test-show", season: 1, episode: 1 };
  assert.equal(rw.isRewatchEpisodeInboundProtected(byImdb), true);
  assert.equal(rw.isRewatchEpisodeInboundProtected({ showIds: { tmdb: "200" }, season: 1, episode: 3 }), true);
  assert.equal(rw.isRewatchEpisodeInboundProtected({ ids: { tvdb: "911" } }), true);
  assert.equal(rw.isRewatchEpisodeInboundProtected({ showTitleKey: "test-show", season: 2, episode: 1 }), false);
  assert.equal(rw.isRewatchConnectionProtected(byTitle, "conn-a"), true);
  assert.equal(rw.isRewatchConnectionProtected(byTitle, "conn-unselected"), false);

  const stopped = rw.stopRewatchRun(run.id);
  assert.equal(stopped.run.status, "stopped");
  assert.ok(stopped.run.ended_at);
  const restoring = rw.getRewatchTarget(a1.id);
  assert.equal(restoring.operation, "restore");
  assert.equal(restoring.desired_state, "watched");
  assert.equal(restoring.status, "pending");
  for (const [ep, conn] of [["ep:1:1", "conn-b"], ["ep:1:2", "conn-a"], ["ep:1:2", "conn-b"], ["ep:1:3", "conn-a"]]) {
    const row = target(run.id, ep, conn);
    assert.equal(row.settlement, "cancelled", `${ep} ${conn}`);
    assert.notEqual(row.operation, "restore");
  }
  // Still protected through Stop, offline polling and a failed retry.
  assert.equal(rw.isRewatchEpisodeInboundProtected(byImdb), true);
  assert.equal(rw.isRewatchConnectionProtected(byTitle, "conn-a"), true);
  assert.equal(rw.isRewatchConnectionProtected(byTitle, "conn-b"), false);
  assert.equal(rw.isRewatchEpisodeInboundProtected({ ids: { imdb: "tt12" } }), false);
  let begun = rw.beginTargetWrite(a1.id, { generation: restoring.generation });
  rw.recordTargetWriteResult(a1.id, { generation: begun.target.generation, outcome: "failed", error: "offline" });
  assert.equal(rw.isRewatchEpisodeInboundProtected(byImdb), true);
  assert.throws(() => start(), (error) => error.code === "restore_unresolved");
  const failed = rw.getRewatchTarget(a1.id);
  begun = rw.beginTargetWrite(a1.id, { generation: failed.generation });
  const restored = rw.recordTargetWriteResult(a1.id, { generation: begun.target.generation, outcome: "confirmed", echoExpiresAt: Date.now() + 60_000 }).target;
  assert.equal(rw.targetState(restored).restored, true);
  assert.equal(restored.settlement, "cancelled");
  assert.equal(rw.isRewatchEpisodeInboundProtected(byImdb), false);
  assert.equal(start().duplicate, false);
});

test("completions and stops keep the original total", () => {
  resetRewatch();
  const { run } = start();
  const progress = rw.recordTargetBaseline(target(run.id, "ep:1:1", "conn-a").id, { generation: 0, watched: true });
  assert.equal(progress.ok, true);
  assert.equal(rw.snapshotEpisodeProgress(run.id, "ep:1:1", { progress: { positionMs: 5 }, source: "plex", revision: 3 }), true);
  assert.equal(rw.snapshotEpisodeProgress(run.id, "ep:1:1", { progress: { positionMs: 9 } }), false);
  assert.equal(rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:1", watchRef: "w1" }).ok, true);
  assert.equal(rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:1", watchRef: "w2" }).reason, "episode_not_pending");
  assert.equal(target(run.id, "ep:1:1", "conn-a").settlement, "completed");
  assert.equal(rw.isRewatchEpisodeInboundProtected({ ids: { imdb: "tt11" } }), false);
  assert.equal(rw.isRewatchEpisodeInboundProtected({ ids: { imdb: "tt12" } }), true);
  rw.stopRewatchRun(run.id);
  assert.equal(rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:2" }).reason, "run_not_active");
  const summary = rw.rewatchRunProgress(run.id);
  assert.deepEqual([summary.total, summary.completed, summary.cancelled, summary.pending], [3, 1, 2, 0]);

  const second = start();
  for (const ep of episodes()) rw.completeRewatchEpisode({ runId: second.run.id, episodeKey: ep.key });
  const done = rw.getRewatchRun(second.run.id);
  assert.equal(done.status, "completed");
  assert.equal(done.original_episode_count, 3);
});

test("removing or superseding a connection settles its targets; an offline one is untouched", () => {
  resetRewatch();
  const device = repo.getOrCreateAuthDevice("jellyfin", { deviceName: "Plekt test" });
  const base = { provider: "jellyfin", baseUrl: "http://192.168.1.20:8096", serverName: "Test", authDeviceId: device.id, authKind: "jellyfin_user" };
  const old = repo.saveMediaConnection({ ...base, serverId: "srv-1", remoteUserId: "u1", credential: "s1" });
  const removed = repo.saveMediaConnection({ ...base, serverId: "srv-2", remoteUserId: "u2", credential: "s2" });
  const offline = repo.saveMediaConnection({ ...base, serverId: "srv-3", remoteUserId: "u3", credential: "s3" });
  const { run } = start(undefined, { connections: [["jellyfin", old.id], ["jellyfin", removed.id], ["jellyfin", offline.id]] });
  for (const id of [old.id, removed.id, offline.id]) confirmReset(baseline(target(run.id, "ep:1:1", id), true));
  rw.stopRewatchRun(run.id);

  repo.saveMediaConnection({ ...base, serverId: "srv-1", remoteUserId: "u1b", credential: "s1b" }); // supersede
  repo.disableMediaConnection(removed.id);
  assert.equal(target(run.id, "ep:1:1", old.id).settlement, "removed");
  assert.equal(target(run.id, "ep:1:1", removed.id).settlement, "removed");
  assert.equal(target(run.id, "ep:1:1", offline.id).settlement, null);
  assert.throws(() => start(), (error) => error.code === "restore_unresolved");
  const row = target(run.id, "ep:1:1", offline.id);
  const begun = rw.beginTargetWrite(row.id, { generation: row.generation });
  rw.recordTargetWriteResult(row.id, { generation: begun.target.generation, outcome: "confirmed" });
  assert.equal(start().duplicate, false);
});

test("backup round trip keeps progress and protection but quarantines writes until reconciliation", () => {
  resetRewatch();
  const { run } = start();
  const reset = confirmReset(baseline(target(run.id, "ep:1:1", "conn-a"), true));
  const pendingReset = baseline(target(run.id, "ep:1:2", "conn-a"), true);
  rw.completeRewatchEpisode({ runId: run.id, episodeKey: "ep:1:3" });
  const backup = getFullBackup(); // "Monday"

  rw.stopRewatchRun(run.id); // "Tuesday": Stop and restore
  for (const name of ["rewatchRuns", "rewatchEpisodes", "rewatchTargets"]) importCollectionBatch(name, backup.collections[name], { reset: true });
  const restoredRun = rw.getRewatchRun(run.id);
  assert.equal(restoredRun.status, "active");
  assert.equal(rw.rewatchRunProgress(run.id).completed, 1);
  const quarantined = rw.getRewatchTarget(pendingReset.id);
  assert.ok(quarantined.quarantined_at);
  assert.equal(quarantined.original_watched, 1);
  assert.equal(rw.beginTargetWrite(quarantined.id, { generation: quarantined.generation }).reason, "quarantined");
  assert.ok(rw.listOutstandingRewatchTargets().every((row) => row.action === "read"));
  assert.equal(rw.isRewatchEpisodeInboundProtected({ ids: { imdb: "tt11" } }), true);
  // Tuesday's restore made the item watched again: reconcile pauses, never re-sends.
  const changed = rw.getRewatchTarget(reset.id);
  const paused = rw.reconcileTarget(reset.id, { generation: changed.generation, watched: true }).target;
  assert.equal(paused.status, "failed");
  assert.match(paused.error, /changed since the backup/);

  // An older backup without rewatch data leaves current rows quarantined.
  db.prepare("UPDATE rewatch_targets SET quarantined_at = NULL").run();
  assert.ok(rw.quarantineRewatchAfterRestore() > 0);
  assert.ok(db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets WHERE settlement IS NULL AND quarantined_at IS NULL").get().c === 0);
});

test("rewatch reviews bind to run, episode and connection without colliding with ordinary reviews", () => {
  resetRewatch();
  const insert = db.prepare(`INSERT INTO manual_watch_reviews (id, media_key, source, connection_id, title, media_type, source_fingerprint, media_json, created_at, updated_at, rewatch_run_id, rewatch_episode_key)
    VALUES (?, ?, 'plex', ?, 't', 'episode', 'f', '{}', 1, 1, ?, ?)`);
  insert.run("ordinary", "episode:k", "conn-a", null, null);
  insert.run("rw-old-a", rw.rewatchReviewMediaKey("episode:k", "run-old", "conn-a"), "conn-a", "run-old", "ep:1:1");
  insert.run("rw-new-a", rw.rewatchReviewMediaKey("episode:k", "run-new", "conn-a"), "conn-a", "run-new", "ep:1:1");
  insert.run("rw-new-b", rw.rewatchReviewMediaKey("episode:k", "run-new", "conn-b"), "conn-b", "run-new", "ep:1:1");
  assert.throws(() => insert.run("dup", "episode:k|other", "conn-a", "run-new", "ep:1:1"), /UNIQUE/);
  assert.equal(db.prepare("SELECT id FROM manual_watch_reviews WHERE media_key = ?").all("episode:k").length, 1);
  db.prepare("UPDATE manual_watch_reviews SET status = 'dismissed' WHERE media_key = ?").run(rw.rewatchReviewMediaKey("episode:k", "run-new", "conn-b"));
  assert.deepEqual(db.prepare("SELECT id FROM manual_watch_reviews WHERE status = 'dismissed'").all().map((row) => row.id), ["rw-new-b"]);
});

async function call(handler, req) {
  let status = 200;
  let body = null;
  const res = {
    statusCode: 200,
    writeHead(code) { status = code; return this; },
    setHeader() {}, getHeader() {}, end(data) { if (data) body = JSON.parse(String(data)); },
    status(code) { status = code; return this; }, set() { return this; }, clearCookie() { return this; }, send(data) { body = JSON.parse(data); return this; },
  };
  await handler({ headers: { authorization: `Bearer ${AUTH.apiKey}` }, get(name) { return this.headers[name.toLowerCase()]; }, ...req }, res);
  return { status, body };
}
const wipe = (scope, rewatchRevision) => call(handleWipeData, { method: "POST", body: { scope, confirm: "DELETE", ...(rewatchRevision === undefined ? {} : { rewatchRevision }) } });
const previewFor = async (scope) => (await call(handleWipeDataPreview, { method: "GET" })).body.scopes.find((entry) => entry.scope === scope);

function tagTrackerIntent(runId) {
  db.prepare(`INSERT INTO tracker_write_intents (id, provider, connection_id, account_id, logical_key, media_key, media_json, action, watched_at, event_type, fingerprint, status, due_at, expires_at, created_at, updated_at)
    VALUES (?, 'trakt', 'tc', 'acct', ?, 'episode:k', ?, 'watched', '2026-12-16', 'play', 'fp', 'pending', 0, 9e15, 1, 1)`)
    .run(crypto.randomUUID(), crypto.randomUUID(), JSON.stringify({ [rw.REWATCH_INTENT_MARKER]: runId }));
}

for (const scope of ["history", "all", "factory"]) {
  test(`${scope} wipe: stale, missing and cross-tenant revisions get 409; a fresh one clears rewatch state locally`, async () => {
    resetRewatch();
    const { run } = start();
    const preview = await previewFor(scope);
    assert.equal(preview.rewatch.activeRuns, 1);
    assert.equal((await wipe(scope)).status, 409);
    const tenant = crypto.createHash("sha256").update(JSON.stringify(["other-tenant.db", scope, [[run.id, rw.getRewatchRun(run.id).revision]]])).digest("hex").slice(0, 32);
    assert.equal((await wipe(scope, tenant)).status, 409);

    // Replace the run with an identical-count run after the preview.
    rw.stopRewatchRun(run.id);
    db.prepare("DELETE FROM rewatch_runs").run();
    const replacement = start();
    const stale = await wipe(scope, preview.rewatch.revision);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.preview.rewatch.activeRuns, preview.rewatch.activeRuns);
    assert.notEqual(stale.body.preview.rewatch.revision, preview.rewatch.revision);
    assert.ok(rw.getRewatchRun(replacement.run.id), "nothing deleted on 409");
    assert.ok(db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets").get().c > 0);

    tagTrackerIntent(replacement.run.id);
    const inFlight = baseline(target(replacement.run.id, "ep:1:1", "conn-a"), true);
    const claimed = rw.beginTargetWrite(inFlight.id, { generation: inFlight.generation });
    const ok = await wipe(scope, (await previewFor(scope)).rewatch.revision);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    for (const table of ["rewatch_runs", "rewatch_episodes", "rewatch_targets"]) assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c, 0, table);
    // The late result of the in-flight reset finds nothing and recreates nothing.
    assert.equal(rw.recordTargetWriteResult(inFlight.id, { generation: claimed.target.generation, outcome: "failed", error: "late" }).reason, "missing");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets").get().c, 0);
    const intents = db.prepare("SELECT status FROM tracker_write_intents").all();
    assert.ok(intents.length === 0 || intents.every((row) => row.status === "cancelled"));
  });
}

test("each wipe tick-box combination clears only what was chosen, with the history revision check", async () => {
  const wipeScopes = (body) => call(handleWipeData, { method: "POST", body: { confirm: "DELETE", ...body } });
  const counts = () => Object.fromEntries(Object.entries({ history: "rewatch_runs", watchlist: "personal_watchlist_activity", logs: "diagnostic_log" })
    .map(([scope, table]) => [scope, db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c]));
  const seed = () => {
    resetRewatch();
    start();
    for (const table of ["personal_watchlist_activity", "diagnostic_log"]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().filter((column) => column.notnull && column.dflt_value === null && !(column.pk && /INT/i.test(column.type)));
      db.prepare(`DELETE FROM ${table}`).run();
      db.prepare(`INSERT INTO ${table} (${columns.map((column) => column.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...columns.map((column) => (/INT|REAL/i.test(column.type) ? 1 : "x")));
    }
  };
  const scopes = ["history", "watchlist", "logs"];
  for (let mask = 1; mask < 8; mask++) {
    const chosen = scopes.filter((_, index) => mask & (1 << index));
    seed();
    assert.deepEqual(counts(), { history: 1, watchlist: 1, logs: 1 });
    if (chosen.includes("history")) {
      const stale = await wipeScopes({ scopes: chosen });
      assert.equal(stale.status, 409);
      assert.deepEqual(counts(), { history: 1, watchlist: 1, logs: 1 }, "a refused wipe deletes nothing, not even the other choices");
    }
    const revision = (await previewFor("history")).rewatch.revision;
    const result = await wipeScopes({ scopes: [...chosen].reverse(), rewatchRevision: revision });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(counts(), Object.fromEntries(scopes.map((scope) => [scope, chosen.includes(scope) ? 0 : 1])), chosen.join("+"));
  }

  seed();
  for (const body of [{ scopes: [] }, { scopes: ["factory"] }, { scopes: ["logs", "all"] }, { scopes: "logs" }, { scopes: ["logs"], scope: "logs" }, { scope: "toString" }, { scopes: ["logs"], confirm: "yes" }]) {
    assert.equal((await wipeScopes(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(counts(), { history: 1, watchlist: 1, logs: 1 });
});

test("watchlist and logs wipes leave rewatch state alone and need no revision", async () => {
  resetRewatch();
  start();
  for (const scope of ["watchlist", "logs"]) {
    assert.equal((await previewFor(scope)).rewatch, undefined);
    assert.equal((await wipe(scope)).status, 200);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM rewatch_runs").get().c, 1);
});
