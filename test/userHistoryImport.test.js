// "Add users from your server" step 2 task (c): the one-time history import
// (server/src/utils/userHistoryImport.js), the install-admin Tautulli import
// route and the Dashboard summary routes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir, setUserAdministratorForTest } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-history-import-");

const { db } = await import("../server/src/db.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, setUserAdministrator, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
const { handleUserSetup } = await import("../server/src/routes/userSetup.js");
const { handleImportSummary, isImportSummaryPath } = await import("../server/src/routes/importSummary.js");
const { __setHistoryImportHooks, __waitForHistoryImports } = await import("../server/src/utils/userHistoryImport.js");
const { createWatchHistoryBackup } = await import("../server/src/utils/watchHistoryBackups.js");
const { isTargetSynced } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { traktNeedsRetry } = await import("../server/src/utils/syncDispatchQueue.js");

const SECRETS = ["EMBY-SECRET-KEY", "TAUTULLI-SECRET"];
const HOST = "localhost:5055";
const events = [];
const embyRequests = [];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const stopped = (iso) => Math.floor(Date.parse(iso) / 1000);
const TAUTULLI_HISTORY = {
  movie: [
    // A new play for Cara.
    { media_type: "movie", watched_status: 1, user_id: 777, title: "Alien", year: 1979, guid: "com.plexapp.agents.imdb://tt0078748", stopped: stopped("2026-03-01T21:00:00Z") },
    // Heat again 9 days after the Emby play: a possible rewatch, left out.
    { media_type: "movie", watched_status: 1, user_id: 777, title: "Heat", year: 1995, guid: "com.plexapp.agents.imdb://tt0113277", stopped: stopped("2026-05-10T21:00:00Z") },
    // Someone else's play, filtered out.
    { media_type: "movie", watched_status: 1, user_id: 888, title: "Jaws", year: 1975, guid: "com.plexapp.agents.imdb://tt0073195", stopped: stopped("2026-03-02T21:00:00Z") },
  ],
  episode: [],
};

const realFetch = globalThis.fetch;
__setOutboundDnsLookupForTest(async () => { throw new Error("no dns in tests"); });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "emby.example.test") {
    if (url.pathname === "/System/Info/Public") return json({ Id: "emby-server-1", ServerName: "Home Emby" });
    const items = url.pathname.match(/^\/Users\/([^/]+)\/Items$/);
    if (items && url.searchParams.get("Filters") === "IsPlayed") {
      events.push("emby-items");
      embyRequests.push({ userId: items[1], token: new Headers(init.headers || {}).get("x-emby-token") || url.searchParams.get("api_key") || "" });
      const Items = items[1] === "emby-anna" && Number(url.searchParams.get("StartIndex") || 0) === 0
        ? [{ Id: "heat-1", Name: "Heat", Type: "Movie", ProductionYear: 1995, ProviderIds: { Imdb: "tt0113277", Tmdb: "949" }, UserData: { Played: true, LastPlayedDate: "2026-05-01T20:00:00.0000000Z" } }]
        : [];
      return json({ Items, TotalRecordCount: Items.length });
    }
    return json({ Items: [], TotalRecordCount: 0 });
  }
  if (url.hostname === "tautulli.example.test") {
    assert.equal(url.searchParams.get("apikey"), "TAUTULLI-SECRET", "the administrator's Tautulli key is used");
    const cmd = url.searchParams.get("cmd");
    if (cmd === "get_user_names") return json({ response: { result: "success", data: [{ user_id: 0, friendly_name: "Local" }, { user_id: 777, friendly_name: "Cara" }] } });
    if (cmd === "get_server_info") return json({ response: { result: "success", data: { pms_identifier: "plex-machine-1" } } });
    if (cmd === "get_history") {
      events.push("tautulli-history");
      const start = Number(url.searchParams.get("start") || 0);
      const rows = start > 0 ? [] : (TAUTULLI_HISTORY[url.searchParams.get("media_type")] || []);
      return json({ response: { result: "success", data: { data: rows, recordsFiltered: rows.length } } });
    }
  }
  return json({ error: `unexpected ${url}` }, 599);
};
test.after(() => {
  globalThis.fetch = realFetch;
  __setOutboundDnsLookupForTest(null);
  __setHistoryImportHooks({});
});

function makeReq({ method = "GET", body = null, cookies = {}, origin = `http://${HOST}` } = {}) {
  const headers = { host: HOST, origin, "sec-fetch-site": origin.includes(HOST) ? "same-origin" : "cross-site" };
  return { method, headers, query: {}, body: body ? Buffer.from(JSON.stringify(body)) : null, cookies, get(name) { return headers[String(name).toLowerCase()]; } };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
    cookie() { return this; },
    getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = typeof payload === "string" ? JSON.parse(payload) : payload; return this; },
    end() { return this; },
  };
}

const cookie = (token) => ({ [sessionCookieName()]: token });
const ctx = (name) => ({ name, role: "user", dataDir: tenantDataDir(name, dataDir) });
let installCookies;
let userCookies;
let promotedCookies;

async function call(handler, routePath, { context = null, cookies = installCookies, ...options } = {}) {
  const res = makeRes();
  const run = () => handler(makeReq({ cookies, ...options }), res, routePath);
  await (context ? runWithUserContext(context, run) : run());
  return res;
}

function assertNoSecrets(value) {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.ok(!/example\.test/.test(text), "leaked a server URL");
}

// Every file in the user's data folder except compressed backups.
function assertNoSecretsOnDisk(name) {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
  for (const file of walk(tenantDataDir(name, dataDir)).filter((file) => !file.endsWith(".gz"))) {
    const bytes = fs.readFileSync(file).toString("latin1");
    for (const secret of SECRETS) assert.ok(!bytes.includes(secret), `${secret} found in ${file}`);
  }
}

function watchRows(context) {
  const read = () => db.prepare("SELECT title, source, sync_action, sync_dispatch_telemetry FROM watch_history ORDER BY title").all();
  return context ? runWithUserContext(context, read) : runAsAdmin(read);
}

function assertSettled(rows) {
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const telemetry = row.sync_dispatch_telemetry || "";
    assert.ok(!telemetry.includes("Dispatch status: pending"), `${row.title} is pending`);
    for (const target of ["plex", "emby", "jellyfin", "trakt", "simkl"]) {
      assert.ok(isTargetSynced(telemetry, target, row.source), `${row.title} would dispatch to ${target}`);
    }
    assert.equal(traktNeedsRetry(telemetry, row.source), false);
  }
}

test.before(async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  for (const name of ["dave", "erin", "fay"]) addUserAccount({ dataDir, name, password: `${name}Password123!` });
  setUserAdministratorForTest(setUserAdministrator, { dataDir, name: "erin", administrator: true });
  installCookies = cookie(signSession("rootadmin"));
  userCookies = cookie(signSession("dave", { role: "user", activeUser: "dave" }));
  promotedCookies = cookie(signSession("erin", { activeUser: "erin" }));
  await runAsAdmin(() => saveMediaConfig({
    emby: { baseUrl: "https://emby.example.test", apiKey: "EMBY-SECRET-KEY", userId: "admin-emby", authMode: "manual", serverId: "emby-server-1" },
    tautulli: { baseUrl: "https://tautulli.example.test", apiKey: "TAUTULLI-SECRET" },
  }));
  runAsAdmin(() => saveProviderLibraryMonitoring("emby", { serverId: "emby-server-1", serverName: "Home Emby", selectedIds: ["lib-movies"], selectedLibraries: [{ id: "lib-movies", name: "Movies" }] }));
  __setHistoryImportHooks({ backup: async (options) => { events.push("backup"); return createWatchHistoryBackup(options); } });
});

test("only the install administrator can start a Tautulli import; users, promoted admins and cross-site calls get 403", async () => {
  const body = { tautulliUserId: "777" };
  const routePath = "users/fay/import/tautulli";
  assert.equal((await call(handleUserSetup, routePath, { method: "POST", body, cookies: userCookies })).statusCode, 403);
  assert.ok([401, 403].includes((await call(handleUserSetup, routePath, { method: "POST", body, cookies: userCookies, context: ctx("dave") })).statusCode));
  assert.equal((await call(handleUserSetup, routePath, { method: "POST", body, cookies: promotedCookies })).statusCode, 403);
  assert.equal((await call(handleUserSetup, routePath, { method: "POST", body, cookies: promotedCookies, context: ctx("erin") })).statusCode, 403);
  const crossSite = await call(handleUserSetup, routePath, { method: "POST", body, origin: "https://evil.example" });
  assert.equal(crossSite.statusCode, 403);
  assert.equal(crossSite.body.code, "ORIGIN_REJECTED");
  assert.equal((await call(handleUserSetup, "users/fay/import/tautulli", { method: "POST", body: { tautulliUserId: "999" } })).body.code, "TAUTULLI_USER_NOT_FOUND");
  await __waitForHistoryImports();
  assert.equal(events.length, 0, "nothing ran");
  assert.deepEqual(watchRows(ctx("fay")), []);
});

test("add-from-server backs up first, then imports Emby through the link and Plex through the administrator's Tautulli into that user only", async () => {
  events.length = 0;
  const res = await call(handleUserSetup, "users/add-from-server", { method: "POST", body: { users: [{ username: "anna", tautulliUserId: "777", links: [{ provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna", remoteUsername: "Anna" }] }] } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body.users[0].historyImport, { queued: true });
  assertNoSecrets(res.body);
  await __waitForHistoryImports();

  assert.equal(events[0], "backup", "the backup is taken before anything is read");
  assert.ok(events.includes("emby-items") && events.includes("tautulli-history"));
  assert.ok(embyRequests.length > 0);
  for (const request of embyRequests) assert.equal(request.userId, "emby-anna", "the linked remote user is read");

  const rows = watchRows(ctx("anna"));
  assert.deepEqual(rows.map((row) => [row.title, row.source]), [["Alien", "tautulli_import"], ["Heat", "emby"]]);
  assertSettled(rows);
  assert.deepEqual(watchRows(null), [], "nothing lands in the administrator");
  assert.deepEqual(watchRows(ctx("dave")), [], "nothing lands in another user");
  assertNoSecretsOnDisk("anna");

  const backups = fs.readdirSync(tenantDataDir("anna", dataDir), { recursive: true }).map(String).filter((file) => file.endsWith(".safety"));
  assert.equal(backups.length, 1, "one pre-import backup in the user's data");

  const annaCookies = cookie(signSession("anna", { role: "user", activeUser: "anna" }));
  assert.ok(isImportSummaryPath("dashboard/import-summary"));
  const summary = await call(handleImportSummary, "dashboard/import-summary", { cookies: annaCookies, context: ctx("anna") });
  assert.equal(summary.statusCode, 200);
  assertNoSecrets(summary.body);
  const { status, dismissed, providers } = summary.body.summary;
  assert.equal(status, "complete");
  assert.equal(dismissed, false);
  assert.deepEqual(providers.emby, { status: "complete", imported: 1, skipped: 0, failed: 0 });
  assert.equal(providers.plex.imported, 1);
  assert.equal(providers.plex.ambiguous, 1, "the possible rewatch is left out");
  assert.ok(providers.plex.skipped >= 0);

  const crossSite = await call(handleImportSummary, "dashboard/import-summary/dismiss", { method: "POST", cookies: annaCookies, context: ctx("anna"), origin: "https://evil.example" });
  assert.equal(crossSite.statusCode, 403);
  const dismissed2 = await call(handleImportSummary, "dashboard/import-summary/dismiss", { method: "POST", cookies: annaCookies, context: ctx("anna") });
  assert.equal(dismissed2.body.summary.dismissed, true);
  const again = await call(handleImportSummary, "dashboard/import-summary", { cookies: annaCookies, context: ctx("anna") });
  assert.equal(again.body.summary.dismissed, true);
  const daveSummary = await call(handleImportSummary, "dashboard/import-summary", { cookies: userCookies, context: ctx("dave") });
  assert.equal(daveSummary.body.summary, null, "another user has no summary");

  const history = runAsAdmin(() => db.prepare("SELECT title, details, status FROM sync_history WHERE source = 'history_import'").all());
  assert.equal(history.length, 1);
  assert.equal(history[0].title, "History import for anna");
  assert.match(history[0].details, /emby: 1 imported/);
  assertNoSecrets(history);
});

test("the Tautulli route imports into the target only, refuses a second import while one runs, and returns no secrets", async () => {
  events.length = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  __setHistoryImportHooks({ backup: async (options) => { events.push("backup"); await gate; return createWatchHistoryBackup(options); } });
  const first = await call(handleUserSetup, "users/dave/import/tautulli", { method: "POST", body: { tautulliUserId: "777" } });
  assert.equal(first.statusCode, 202, JSON.stringify(first.body));
  assert.deepEqual(first.body.historyImport, { queued: true });
  assertNoSecrets(first.body);
  const second = await call(handleUserSetup, "users/dave/import/tautulli", { method: "POST", body: { tautulliUserId: "777" } });
  assert.equal(second.statusCode, 409);
  assert.equal(second.body.code, "IMPORT_RUNNING");
  release();
  await __waitForHistoryImports();

  const rows = watchRows(ctx("dave"));
  assert.deepEqual(rows.map((row) => row.title), ["Alien", "Heat"]);
  assertSettled(rows);
  assert.ok(!rows.some((row) => row.title === "Jaws"), "another Tautulli user's plays are filtered out");
  assertNoSecretsOnDisk("dave");
  const config = await runWithUserContext(ctx("dave"), () => db.prepare("SELECT data FROM settings").all());
  assertNoSecrets(config);
});

test("a failed backup imports nothing and records the failure", async () => {
  events.length = 0;
  __setHistoryImportHooks({ backup: async () => { events.push("backup"); throw new Error("disk full"); } });
  const res = await call(handleUserSetup, "users/fay/import/tautulli", { method: "POST", body: { tautulliUserId: "777" } });
  assert.equal(res.statusCode, 202);
  await __waitForHistoryImports();
  assert.deepEqual(events, ["backup"], "no history was read");
  assert.deepEqual(watchRows(ctx("fay")), []);
  const fayCookies = cookie(signSession("fay", { role: "user", activeUser: "fay" }));
  const summary = await call(handleImportSummary, "dashboard/import-summary", { cookies: fayCookies, context: ctx("fay") });
  assert.equal(summary.body.summary.status, "failed");
  assert.equal(summary.body.summary.backupFailed, true);
  assert.equal(summary.body.summary.providers.plex.code, "BACKUP_FAILED");
  const history = runAsAdmin(() => db.prepare("SELECT details FROM sync_history WHERE title = 'History import for fay'").all());
  assert.match(history[0].details, /backup failed/);
});
