import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-companion-");
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const { handleCompanion } = await import("../server/src/routes/companion.js");
const { handleCompanionTokens } = await import("../server/src/routes/companionTokens.js");
const { handleWipeData } = await import("../server/src/routes/wipeData.js");
const { companionHistoryMigration, companionImportStateMigration, companionMatchRulesMigration, companionMigration } = await import("../server/src/utils/companion/schema.js");
const { companionState } = await import("../server/src/utils/companion/history.js");
const { createCompanionToken, listCompanionTokens, MAX_COMPANION_TOKENS } = await import("../server/src/utils/companion/tokens.js");
const { getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");
const { createWatchHistoryBackup, restoreWatchHistoryBackup } = await import("../server/src/utils/watchHistoryBackups.js");
const { claimSyncOperation, releaseSyncOperation } = await import("../server/src/utils/configStore.js");
const { applyTuningConfig } = await import("../server/src/utils/tuning.js");

test.after(() => db.close());

const COMPANION_TABLES = ["companion_watch_links", "companion_observations", "companion_first_syncs", "companion_deletions", "companion_matches", "companion_tokens", "companion_state"];
const DAY = 86_400_000;
let token = "";
let ipCounter = 0;
let ip = "";

test.beforeEach(() => {
  for (const table of [...COMPANION_TABLES, "watch_history", "audit_log"]) db.prepare(`DELETE FROM ${table}`).run();
  ip = `10.0.0.${++ipCounter}`;
  token = createCompanionToken("Chrome on laptop").token;
});

async function call(handler, { method = "POST", path: route, body = {}, headers = {}, query = {} }) {
  const out = { status: 200, headers: {}, cookies: [] };
  const res = {
    status(value) { out.status = value; return res; },
    set(values) { Object.assign(out.headers, values); return res; },
    setHeader() {}, clearCookie() { return res; }, cookie() { return res; },
    send(text) { out.body = text ? JSON.parse(text) : null; return res; },
  };
  await handler({ method, body, headers, query, get: (name) => headers[name.toLowerCase()], ip, socket: {} }, res, route);
  return out;
}
const send = (route, body, { bearer = token, method = "POST" } = {}) => call(handleCompanion, { method, path: `companion/${route}`, body, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
const status = (options) => send("status", {}, { method: "GET", ...options });
const signedIn = { "x-api-key": AUTH.apiKey };

const historyId = () => companionState().history_id;
const envelope = (extra = {}) => ({ contract: 1, historyId: historyId(), service: "netflix", profile: { id: "P1", name: "Jason" }, client: { version: "0.1.0", browser: "chrome", timeZone: "Europe/London" }, ...extra });
const episode = (extra = {}) => ({ kind: "episode", contentType: "main", serviceItemId: "81", title: "Show", episodeTitle: "One", season: 1, episode: 1, watchedAt: Date.now() + 1000, progress: 96, ...extra });
const firstSync = (action, extra = {}, options) => send("first-sync", envelope({ action, ...extra }), options);
const upload = (items, extra = {}, options) => send("watches", envelope({ items, ...extra }), options);
const rows = () => db.prepare("SELECT * FROM companion_observations ORDER BY id").all();
const resultsOf = (answer) => {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.results.map((entry) => entry.reason || entry.result);
};
async function refused(promise, code, statusCode = 409) {
  const answer = await promise;
  assert.equal(answer.body.code, code, JSON.stringify(answer.body));
  assert.equal(answer.status, statusCode);
}
async function wipe(body) {
  const answer = await call(handleWipeData, { body: { ...body, confirm: "DELETE" }, headers: signedIn });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
}

test("the migration and schema.sql define the same Companion tables", () => {
  const old = new Database(":memory:");
  for (const migration of [companionMigration, companionMigration, companionHistoryMigration, companionHistoryMigration, companionMatchRulesMigration, companionMatchRulesMigration, companionImportStateMigration, companionImportStateMigration]) migration.up(old);
  const named = (database, type) => database.prepare("SELECT name, sql FROM sqlite_master WHERE type = ? AND name LIKE '%companion_%' AND sql IS NOT NULL ORDER BY name").all(type);
  assert.deepEqual(named(old, "index"), named(db, "index"));
  // Added columns come last in an upgraded table, so the columns are compared by name.
  const columns = (database) => named(database, "table").map(({ name }) => [name, database.pragma(`table_info(${name})`)
    .map(({ name: column, type, notnull, dflt_value, pk }) => ({ column, type, notnull, dflt_value, pk })).sort((a, b) => a.column.localeCompare(b.column))]);
  assert.deepEqual(columns(old), columns(db));
  assert.equal(columns(old).length, COMPANION_TABLES.length);
  old.close();
});

test("a token is shown once, stored as a hash, listed without it and revoked alone", async () => {
  const created = await call(handleCompanionTokens, { path: "companion-tokens", body: { label: "  Firefox   desktop " }, headers: signedIn });
  assert.equal(created.status, 201);
  assert.match(created.body.token, /^plkc_[\w-]{43}$/);
  assert.equal(created.body.browser.label, "Firefox desktop");
  const listed = await call(handleCompanionTokens, { method: "GET", path: "companion-tokens", headers: signedIn });
  assert.equal(listed.body.browsers.length, 2);
  assert.ok(!JSON.stringify(listed.body).includes(created.body.token));
  assert.ok(created.body.token.startsWith(created.body.browser.prefix));
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM companion_tokens").all()).includes(created.body.token));

  assert.equal((await status({ bearer: created.body.token })).status, 200);
  const revoked = await call(handleCompanionTokens, { method: "DELETE", path: `companion-tokens/${created.body.browser.id}`, headers: signedIn });
  assert.equal(revoked.status, 200);
  await refused(status({ bearer: created.body.token }), "COMPANION_TOKEN_INVALID", 401);
  assert.equal((await status()).status, 200, "the other browser keeps working");

  const audit = db.prepare("SELECT action, detail FROM audit_log ORDER BY id").all();
  assert.deepEqual(audit.map((row) => row.action), ["companion_token.created", "companion_token.revoked", "companion_token.refused"]);
  assert.ok(!JSON.stringify(audit).includes(created.body.token));
});

test("token management needs a sign-in, a name and stays within the limit", async () => {
  assert.equal((await call(handleCompanionTokens, { method: "GET", path: "companion-tokens" })).status, 401);
  assert.equal((await call(handleCompanionTokens, { method: "GET", path: "companion-tokens", headers: { authorization: `Bearer ${token}` } })).status, 401, "a Companion token cannot manage tokens");
  for (const label of ["", "   ", 5, "x".repeat(61)]) {
    assert.equal((await call(handleCompanionTokens, { path: "companion-tokens", body: { label }, headers: signedIn })).status, 400);
  }
  while (listCompanionTokens().length < MAX_COMPANION_TOKENS) createCompanionToken("Extra");
  await refused(call(handleCompanionTokens, { path: "companion-tokens", body: { label: "One more" }, headers: signedIn }), "COMPANION_TOKEN_LIMIT");
});

test("missing and wrong tokens are refused and then slowed down, without locking out a good one", async () => {
  await refused(status({ bearer: "" }), "COMPANION_TOKEN_INVALID", 401);
  for (let attempt = 0; attempt < 9; attempt += 1) await refused(status({ bearer: "plkc_wrong" }), "COMPANION_TOKEN_INVALID", 401);
  const slowed = await status({ bearer: "plkc_wrong" });
  assert.equal(slowed.status, 429);
  assert.ok(Number(slowed.headers["Retry-After"]) > 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get().c, 10);
  assert.equal((await status()).status, 200);
});

test("one browser cannot send without limit", async () => {
  let last;
  for (let count = 0; count < 121; count += 1) last = await status();
  assert.equal(last.status, 429);
  assert.equal(last.body.code, "RATE_LIMITED");
});

test("only the documented method works on each route", async () => {
  for (const [route, method] of [["watches", "GET"], ["first-sync", "GET"], ["status", "POST"], ["watches", "OPTIONS"], ["status", "OPTIONS"]]) {
    await refused(send(route, {}, { method }), "METHOD_NOT_ALLOWED", 405);
  }
});

test("status reports the contract, history id, choices, review counts and last upload", async () => {
  await firstSync("skip");
  await upload([episode()]);
  db.prepare("UPDATE companion_observations SET status='needs_review', reasons='[\"match\",\"date\"]'").run();
  const { body } = await status();
  assert.equal(body.contract, 1);
  assert.equal(body.minimumExtensionVersion, "0.1.0");
  assert.equal(body.historyId, historyId());
  assert.deepEqual(body.firstSyncs.map((entry) => [entry.service, entry.profile, entry.state]), [["netflix", { id: "P1", name: "Jason" }, "skipped"]]);
  assert.deepEqual(body.review, { total: 1, reasons: { match: 1, date: 1 } });
  assert.ok(body.lastUploadAt > 0 && body.serverTime > 0);
  assert.ok(!JSON.stringify(body).includes(token));
  assert.deepEqual(listCompanionTokens().map((row) => [row.extensionVersion, row.browser]), [["0.1.0", "chrome"]]);
});

test("uploads need a first-sync choice, and an import needs its own id", async () => {
  await refused(upload([episode()]), "COMPANION_FIRST_SYNC_REQUIRED");
  await refused(firstSync("finish", { importId: "nope" }), "COMPANION_FIRST_SYNC_REQUIRED");
  const started = await firstSync("start");
  assert.equal(started.body.state, "importing");
  await refused(upload([episode()]), "COMPANION_IMPORT_ACTIVE");
  await refused(upload([episode()], { importId: "wrong" }), "COMPANION_IMPORT_REPLACED");
  assert.deepEqual(resultsOf(await upload([episode()], { importId: started.body.importId })), ["accepted"]);
  await refused(upload([episode()], { profile: { id: "P2" } }), "COMPANION_FIRST_SYNC_REQUIRED");
  await refused(upload([episode({ serviceItemId: "x" })], { service: "primevideo" }), "COMPANION_FIRST_SYNC_REQUIRED");
  assert.equal(rows()[0].sync_class, "first_sync");
});

test("start, finish and skip can be repeated safely and an empty history can finish", async () => {
  const started = await firstSync("start");
  assert.deepEqual((await firstSync("start")).body, started.body, "a lost start answer is given again to the same browser");
  await refused(firstSync("skip"), "COMPANION_IMPORT_ACTIVE");
  await refused(firstSync("finish"), "COMPANION_IMPORT_ACTIVE");
  const finished = await firstSync("finish", { importId: started.body.importId });
  assert.deepEqual(finished.body, { ok: true, state: "finished", cutoff: started.body.cutoff });
  assert.deepEqual((await firstSync("finish", { importId: started.body.importId })).body, finished.body, "a lost finish answer is given again");
  assert.deepEqual((await firstSync("skip")).body, finished.body);
  assert.equal(rows().length, 0);
});

test("another browser takes over an import, the first is refused, and it stays a first sync", async () => {
  const other = createCompanionToken("Firefox").token;
  const first = (await firstSync("start")).body;
  await upload([episode()], { importId: first.importId });
  await refused(firstSync("start", {}, { bearer: other }), "COMPANION_IMPORT_ACTIVE");
  const second = (await firstSync("start", { takeover: true }, { bearer: other })).body;
  assert.notEqual(second.importId, first.importId);
  assert.equal(second.cutoff, first.cutoff);
  await refused(upload([episode({ serviceItemId: "82" })], { importId: first.importId }), "COMPANION_IMPORT_REPLACED");
  await refused(firstSync("finish", { importId: first.importId }), "COMPANION_IMPORT_REPLACED");
  await upload([episode({ serviceItemId: "82" })], { importId: second.importId }, { bearer: other });
  assert.deepEqual(rows().map((row) => row.sync_class), ["first_sync", "first_sync"]);
});

test("a finished profile imports again only when asked, and keeps its first cutoff", async () => {
  const first = (await firstSync("start")).body;
  await firstSync("finish", { importId: first.importId });
  const unasked = (await firstSync("start")).body;
  assert.equal(unasked.state, "finished");
  assert.equal(unasked.importId, undefined);
  const asked = (await firstSync("start", { takeover: true })).body;
  assert.equal(asked.state, "importing");
  assert.equal(asked.cutoff, first.cutoff);
});

test("items keep their first-sync class by watch time and by the part-watched original", async () => {
  const started = (await firstSync("start")).body;
  const before = started.cutoff - DAY;
  await upload([episode({ watchedAt: before, progress: 40 })], { importId: started.importId });
  await firstSync("finish", { importId: started.importId });
  await upload([
    episode({ serviceItemId: "late", watchedAt: before }),
    episode({ serviceItemId: "new" }),
    episode({ watchedAt: Date.now() + 5000, progress: 96 }),
  ]);
  await upload([episode({ serviceItemId: "queued" })], { importId: started.importId });
  assert.deepEqual(rows().map((row) => [row.service_item_id, row.sync_class]), [["81", "first_sync"], ["late", "first_sync"], ["new", "normal"], ["81", "first_sync"], ["queued", "first_sync"]]);
});

test("after a skip, older items are ignored and never stored", async () => {
  const { cutoff } = (await firstSync("skip")).body;
  assert.deepEqual(resultsOf(await upload([episode({ watchedAt: cutoff - 1 }), episode({ watchedAt: cutoff })])), ["ignored", "accepted"]);
  assert.deepEqual(rows().map((row) => row.watched_at), [cutoff]);
});

test("the same item stays one observation, twice and at once", async () => {
  await firstSync("skip");
  const item = episode();
  assert.deepEqual(resultsOf(await upload([item, item])), ["accepted", "duplicate"]);
  const both = await Promise.all([upload([item]), upload([item])]);
  assert.deepEqual(both.map(resultsOf), [["duplicate"], ["duplicate"]]);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].revision, 1);
});

test("a crash between any two writes stores nothing, and the retry stores each item once", async () => {
  await firstSync("skip");
  const items = [episode(), episode({ serviceItemId: "82" })];
  const breakpoints = {
    token: "BEFORE UPDATE ON companion_tokens",
    first: "AFTER INSERT ON companion_observations WHEN NEW.service_item_id='81'",
    second: "AFTER INSERT ON companion_observations WHEN NEW.service_item_id='82'",
    state: "BEFORE UPDATE ON companion_state",
  };
  for (const [name, when] of Object.entries(breakpoints)) {
    db.exec(`CREATE TRIGGER crash_${name} ${when} BEGIN SELECT RAISE(ABORT, 'crash'); END`);
    await assert.rejects(upload(items), /crash/);
    db.exec(`DROP TRIGGER crash_${name}`);
    assert.equal(rows().length, 0, name);
  }
  assert.deepEqual(resultsOf(await upload(items)), ["accepted", "accepted"]);
  assert.deepEqual(resultsOf(await upload(items)), ["duplicate", "duplicate"]);
  assert.equal(rows().length, 2);
});

test("progress only rises, serviceFinished only turns on, and a missing progress replaces nothing", async () => {
  await firstSync("skip");
  const at = Date.now() + 1000;
  const report = async (extra) => {
    const [result] = resultsOf(await upload([episode({ watchedAt: at, ...extra })]));
    const [row] = rows();
    return [result, row.status, row.progress, row.service_finished];
  };
  assert.deepEqual(await report({ progress: 40 }), ["below_threshold", "below_threshold", 40, 0]);
  assert.deepEqual(await report({ progress: 60 }), ["below_threshold", "below_threshold", 60, 0]);
  assert.deepEqual(await report({ progress: undefined }), ["below_threshold", "below_threshold", 60, 0]);
  assert.deepEqual(await report({ progress: 88, serviceFinished: true }), ["accepted", "received", 88, 1]);
  assert.deepEqual(await report({ progress: 40, serviceFinished: false }), ["duplicate", "received", 88, 1]);
  assert.deepEqual(await report({ progress: 96 }), ["duplicate", "received", 96, 1]);
  assert.deepEqual(await report({ title: "Renamed", kind: "movie", season: 9 }), ["duplicate", "received", 96, 1]);
  assert.deepEqual([rows()[0].title, rows()[0].kind, rows()[0].season], ["Show", "episode", 1]);
});

test("an item with no progress waits with that reason until progress arrives", async () => {
  await firstSync("skip");
  const at = Date.now() + 1000;
  const item = (extra) => episode({ watchedAt: at, progress: undefined, ...extra });
  assert.deepEqual(resultsOf(await upload([item(), item({ serviceItemId: "82" })])), ["accepted", "accepted"]);
  assert.deepEqual(rows().map((row) => [row.status, row.reasons, row.progress]), [["received", '["progress"]', null], ["received", '["progress"]', null]]);
  assert.deepEqual(resultsOf(await upload([item({ progress: 96 }), item({ serviceItemId: "82", progress: 20 })])), ["accepted", "below_threshold"]);
  assert.deepEqual(rows().map((row) => [row.status, row.reasons]), [["received", "[]"], ["below_threshold", "[]"]]);
});

test("extras are ignored and an unknown type waits, then can become known", async () => {
  await firstSync("skip");
  const at = Date.now() + 1000;
  const item = (serviceItemId, contentType) => episode({ serviceItemId, contentType, watchedAt: at });
  assert.deepEqual(resultsOf(await upload([item("a", "trailer"), item("b", "other"), item("c", "unknown"), item("d", undefined)])), ["ignored", "ignored", "accepted", "accepted"]);
  assert.deepEqual(rows().map((row) => [row.status, row.reasons]), [["ignored", "[]"], ["ignored", "[]"], ["received", '["type"]'], ["received", '["type"]']]);
  assert.deepEqual(resultsOf(await upload([item("a", "main"), item("c", "main"), item("d", "trailer")])), ["ignored", "duplicate", "ignored"]);
  assert.deepEqual(rows().map((row) => [row.status, row.reasons]), [["ignored", "[]"], ["ignored", "[]"], ["received", "[]"], ["ignored", "[]"]]);
});

test("a Prime Video clip is left out by its name, and nothing else is", async () => {
  const at = Date.now() + 1000;
  for (const service of ["netflix", "primevideo"]) await firstSync("skip", { service });
  const clip = (serviceItemId, title, extra) => episode({ serviceItemId, title, episodeTitle: "", contentType: "unknown", watchedAt: at, ...extra });
  const sent = [clip("a", "Clip: Some game"), clip("b", "Some show", { episodeTitle: "clip: A scene" }), clip("c", "The Clip: A Story"), clip("d", "Clip: A film", { contentType: "main" })];
  const names = (service) => upload(sent.map((entry) => ({ ...entry })), { service }).then(resultsOf);
  assert.deepEqual(await names("primevideo"), ["ignored", "ignored", "accepted", "accepted"]);
  assert.deepEqual(await names("netflix"), ["accepted", "accepted", "accepted", "accepted"]);
});

test("recorded and dismissed items never change", async () => {
  await firstSync("skip");
  const item = episode({ progress: 20 });
  await upload([item]);
  for (const settled of ["recorded", "dismissed", "duplicate"]) {
    db.prepare("UPDATE companion_observations SET status=?").run(settled);
    const before = rows();
    assert.deepEqual(resultsOf(await upload([{ ...item, progress: 99, serviceFinished: true }])), ["duplicate"]);
    assert.deepEqual(rows(), before);
  }
});

test("finished follows Plekt's own threshold", async () => {
  await firstSync("skip");
  try {
    for (const [threshold, expected] of [[80, "accepted"], [90, "below_threshold"], [95, "below_threshold"]]) {
      applyTuningConfig({ watchedThresholdPercent: threshold });
      assert.deepEqual(resultsOf(await upload([episode({ serviceItemId: `t${threshold}`, progress: 88 }), episode({ serviceItemId: `f${threshold}`, progress: 60, serviceFinished: true })])), [expected, "accepted"]);
    }
  } finally {
    applyTuningConfig({ watchedThresholdPercent: 90 });
  }
});

test("bad items are rejected one by one with a reason", async () => {
  await firstSync("skip");
  const cases = [
    [{ kind: "show" }, "invalid_kind"], [{ contentType: "advert" }, "invalid_content_type"], [{ serviceItemId: 81 }, "invalid_service_item_id"],
    [{ title: " " }, "missing_title"], [{ watchedAt: undefined }, "missing_watched_at"], [{ watchedAt: "2026-12-24" }, "invalid_watched_at"], [{ watchedAt: -5 }, "invalid_watched_at"],
    [{ progress: -1 }, "invalid_progress"], [{ progress: 140 }, "invalid_progress"], [{ progress: "96" }, "invalid_progress"],
    [{ kind: "movie", serviceFinished: true }, "service_finished_not_supported"], [{ serviceFinished: "yes" }, "invalid_service_finished"], [{ season: 1.5 }, "invalid_number"],
    [{ sessionMs: -1 }, "invalid_session_length"], [{ sessionMs: 1.5 }, "invalid_session_length"], [{ sessionMs: 8 * 86_400_000 }, "invalid_session_length"],
  ];
  assert.deepEqual(resultsOf(await upload([...cases.map(([extra]) => episode(extra)), null, episode({ progress: 101 })])), [...cases.map(([, reason]) => reason), "invalid_item", "accepted"]);
  assert.deepEqual(rows().map((row) => row.progress), [100]);
  await firstSync("skip", { service: "primevideo" });
  assert.deepEqual(resultsOf(await upload([episode({ serviceFinished: true })], { service: "primevideo" })), ["service_finished_not_supported"]);
  assert.deepEqual(resultsOf(await upload([episode({ sessionMs: 1000 })], { service: "primevideo" })), ["session_length_not_supported"]);
});

test("a bad request is refused whole", async () => {
  await firstSync("skip");
  await refused(upload([episode()], { contract: 2 }), "COMPANION_CONTRACT_UNSUPPORTED", 400);
  await refused(upload(Array.from({ length: 51 }, () => episode())), "COMPANION_TOO_MANY_ITEMS", 400);
  for (const extra of [{ items: [] }, { items: "x" }, { historyId: "" }, { service: "hulu" }, { profile: {} }, { importId: 7 }]) await refused(upload([episode()], extra), "VALIDATION_FAILED", 400);
  await refused(firstSync("pause"), "VALIDATION_FAILED", 400);
  await refused(firstSync("start", { takeover: "yes" }), "VALIDATION_FAILED", 400);
  await refused(send("watches", Buffer.from("{oops")), "VALIDATION_FAILED", 400);
  await refused(send("watches", Buffer.alloc(256 * 1024 + 1, 32)), "COMPANION_TOO_LARGE", 413);
  assert.equal(rows().length, 0);
});

test("the browser's time zone is kept, and an unknown one is dropped", async () => {
  await firstSync("skip");
  await upload([episode()]);
  await upload([episode({ serviceItemId: "82" })], { client: { timeZone: "Mars/Base" } });
  assert.deepEqual(rows().map((row) => row.time_zone), ["Europe/London", null]);
});

const addSupporting = () => {
  db.prepare("INSERT INTO companion_matches (id, service, service_item_id, media_json, created_at, updated_at) VALUES ('m', 'netflix', '81', '{}', 1, 1)").run();
  db.prepare("INSERT INTO companion_deletions (id, media_type, media_key, title, deleted_at) VALUES ('d', 'movie', 'movie:1', 'Film', 5)").run();
  db.prepare("INSERT INTO companion_watch_links (watch_record_id, observation_id, relation, created_at) SELECT 'w', id, 'recorded', 1 FROM companion_observations LIMIT 1").run();
};
const counts = () => Object.fromEntries(COMPANION_TABLES.map((table) => [table.replace("companion_", ""), db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c]));

test("a history wipe changes the history id, clears uploads and keeps tokens and matches", async () => {
  for (const body of [{ scope: "history" }, { scopes: ["history", "logs"] }, { scope: "all" }]) {
    await firstSync("skip");
    await upload([episode()]);
    addSupporting();
    const old = historyId();
    const oldUpload = envelope({ items: [episode()] });
    await wipe(body);
    assert.notEqual(historyId(), old);
    assert.deepEqual(counts(), { watch_links: 0, observations: 0, first_syncs: 0, deletions: 0, matches: 1, tokens: 1, state: 1 });
    await refused(send("watches", oldUpload), "COMPANION_HISTORY_CHANGED");
    await refused(firstSync("start", { historyId: old }), "COMPANION_HISTORY_CHANGED");
    assert.equal(rows().length, 0);
    db.prepare("DELETE FROM companion_matches").run();
  }
  const kept = historyId();
  await wipe({ scope: "logs" });
  assert.equal(historyId(), kept, "wiping only logs changes nothing");
});

test("a factory reset removes every Companion row and starts a new history id", async () => {
  await firstSync("skip");
  await upload([episode()]);
  addSupporting();
  const old = historyId();
  await wipe({ scope: "factory" });
  assert.ok(Object.values(counts()).every((count) => count === 0), JSON.stringify(counts()));
  assert.notEqual(historyId(), old);
});

test("a full restore changes the history id in its first history batch, even if it stops there", async () => {
  await firstSync("skip");
  await upload([episode()]);
  addSupporting();
  const old = historyId();
  importCollectionBatch("playstate", [], { reset: true });
  assert.equal(historyId(), old);
  importCollectionBatch("watchHistory", [], { reset: true });
  assert.notEqual(historyId(), old);
  assert.deepEqual([counts().observations, counts().first_syncs, counts().watch_links, counts().tokens, counts().matches], [0, 0, 0, 1, 1]);
  const next = historyId();
  importCollectionBatch("watchHistory", [], { reset: false });
  assert.equal(historyId(), next, "later batches keep the new id");
  await refused(upload([episode()], { historyId: old }), "COMPANION_HISTORY_CHANGED");
});

test("a failed first history batch keeps the old id and its uploads together", async () => {
  await firstSync("skip");
  await upload([episode()]);
  const old = historyId();
  assert.throws(() => importCollectionBatch("watchHistory", [{ data: {} }], { reset: true }));
  assert.equal(historyId(), old);
  assert.equal(rows().length, 1);
});

test("full backups hold matches and deletions but no token, history id or upload, and refuse uploads while restoring", async () => {
  await firstSync("skip");
  await upload([episode({ title: "Private upload title" })]);
  addSupporting();
  const backup = getFullBackup();
  const text = JSON.stringify(backup);
  const hash = db.prepare("SELECT token_hash FROM companion_tokens").get().token_hash;
  for (const secret of [token, hash, historyId(), "Private upload title"]) assert.ok(!text.includes(secret));
  assert.equal(backup.collections.companionMatches.length, 1);
  assert.equal(backup.collections.companionDeletions.length, 1);

  const old = historyId();
  db.prepare("DELETE FROM companion_matches").run();
  db.prepare("DELETE FROM companion_deletions").run();
  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const filePath = path.join(FULL_BACKUPS_DIR, "companion-test.json");
  fs.writeFileSync(filePath, text);
  const restoring = runPlektRestore({ filePath });
  await refused(upload([episode()]), "RESTORE_ACTIVE");
  await refused(firstSync("start"), "RESTORE_ACTIVE");
  await refused(status(), "RESTORE_ACTIVE");
  await restoring;
  assert.notEqual(historyId(), old);
  assert.deepEqual(counts(), { watch_links: 0, observations: 0, first_syncs: 0, deletions: 1, matches: 1, tokens: 1, state: 1 });
  assert.equal((await status()).status, 200);
});

test("a watch-history backup carries deletions only, and a replacing restore changes the history id", async () => {
  await firstSync("skip");
  await upload([episode()]);
  addSupporting();
  const backup = await createWatchHistoryBackup();
  const old = historyId();
  db.prepare("UPDATE companion_deletions SET id='later'").run();
  await restoreWatchHistoryBackup(backup.filename || backup.name, { mode: "replace", dryRun: true });
  assert.equal(historyId(), old, "a preview changes nothing");
  await restoreWatchHistoryBackup(backup.filename || backup.name, { mode: "replace" });
  assert.notEqual(historyId(), old);
  assert.deepEqual(counts(), { watch_links: 0, observations: 0, first_syncs: 0, deletions: 1, matches: 1, tokens: 1, state: 1 });
  assert.equal(db.prepare("SELECT id FROM companion_deletions").get().id, "d");
  await refused(upload([episode()], { historyId: old }), "COMPANION_HISTORY_CHANGED");
});

test("a watch-history restore in progress refuses every Companion call", async () => {
  await firstSync("skip");
  const claim = await claimSyncOperation({ kind: "restore", ownerId: "run-12345678", activeField: "restoreSyncActive", preempt: true, startedAt: Date.now(), values: { restoreSyncRunId: "run-12345678", restoreSyncKind: "restore" } });
  assert.equal(claim.ok, true);
  await refused(upload([episode()]), "RESTORE_ACTIVE");
  await refused(status(), "RESTORE_ACTIVE");
  await releaseSyncOperation({ kind: "restore", ownerId: "run-12345678", values: { restoreSyncActive: false, restoreSyncRunId: "", restoreSyncKind: "" } });
  assert.equal((await status()).status, 200);
});

test("storing uploads creates no watch, playstate, sync job or tracker write", async () => {
  const tables = ["watch_history", "playstate", "playback_progress", "manual_watch_reviews", "sync_history", "background_jobs", "tracker_write_intents", "personal_watchlist"];
  const snapshot = () => tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c]);
  const before = snapshot();
  const started = (await firstSync("start")).body;
  await upload(Array.from({ length: 50 }, (_, index) => episode({ serviceItemId: `s${index}` })), { importId: started.importId });
  await firstSync("finish", { importId: started.importId });
  await upload([episode()]);
  assert.equal(rows().length, 51);
  assert.deepEqual(snapshot(), before);
});
