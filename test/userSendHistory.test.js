// Settings > Users "Send history to their servers": server/src/routes/userSendHistory.js
// and the row texts in public/modules/user-setup-logic.js. Who may call the route is
// covered with the other user setup routes in userSetupRoutes.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-send-history-");
const { adminDb } = await import("../server/src/db.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, setUserStopped, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { listEffectiveServerConnections } = await import("../server/src/utils/connectionConfig.js");
const { reviewServer } = await import("../server/src/utils/migrationReview.js");
const { previewBackfill } = await import("../server/src/utils/migrationBackfill.js");
const { getActiveMediaForceSyncActivity } = await import("../server/src/utils/mediaForceSyncActivity.js");
const { addLink } = await import("../server/src/utils/userLinks.js");
const { handleUserSetup } = await import("../server/src/routes/userSetup.js");
const { __setSendHistoryDepsForTest, handleAddMissingWatches } = await import("../server/src/routes/userSendHistory.js");
const { sendHistoryServerText, sendHistorySummary } = await import("../public/modules/user-setup-logic.js");

const EMBY = "linked:emby:emby-server-1";
const JELLYFIN = "linked:jellyfin:jf-server-1";
const PATH = "users/anna/send-history";
let cookies;

async function call(method, { path = PATH, body = null, query = {} } = {}) {
  const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin" };
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, end() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = typeof payload === "string" ? JSON.parse(payload) : payload; return this; },
  };
  const req = { method, headers, query, cookies, body: body && Buffer.from(JSON.stringify(body)), get: (name) => headers[String(name).toLowerCase()] };
  await (path === "claim" ? handleAuthClaim(req, res) : path === "add-missing-watches" ? handleAddMissingWatches(req, res) : handleUserSetup(req, res, path));
  return res;
}
const start = (servers, extra = {}) => call("POST", { body: { action: "start", servers, ...extra } });
const both = [{ connectionId: EMBY, revision: "r1" }, { connectionId: JELLYFIN, revision: "r2" }];
async function finished(id) {
  for (let i = 0; i < 200; i += 1) {
    const { body } = await call("GET", { query: { id } });
    if (body.status !== "running") return body;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error("transfer did not finish");
}
const anna = (fn) => runWithUserContext({ name: "anna", role: "user", dataDir: tenantDataDir("anna", dataDir) }, fn);

test.before(async () => {
  const claim = await call("POST", { path: "claim", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } });
  assert.equal(claim.statusCode, 200);
  cookies = { [sessionCookieName()]: signSession("rootadmin") };
  for (const name of ["anna", "ben"]) addUserAccount({ dataDir, name, password: "SomePassword123!" });
  const libraries = (serverId) => ({ serverId, revision: 1, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }] });
  await runAsAdmin(async () => {
    await saveMediaConfig({
      emby: { baseUrl: "https://emby.example.test", apiKey: "EMBY-SECRET", userId: "admin-emby", authMode: "manual", serverId: "emby-server-1", serverName: "Home Emby" },
      jellyfin: { baseUrl: "https://jf.example.test", apiKey: "JF-SECRET", userId: "admin-jf", authMode: "manual", serverId: "jf-server-1", serverName: "Home Jellyfin" },
    });
    const data = JSON.parse(adminDb.prepare("SELECT data FROM settings WHERE id='mediaConfig'").get().data);
    data.libraryMonitoring = { emby: libraries("emby-server-1"), jellyfin: libraries("jf-server-1") };
    adminDb.prepare("UPDATE settings SET data=?, updated_at=? WHERE id='mediaConfig'").run(JSON.stringify(data), Date.now() + 2000);
    addLink("anna", { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna", remoteUsername: "Anna" });
    addLink("anna", { provider: "jellyfin", serverId: "jf-server-1", remoteUserId: "jf-anna", remoteUsername: "Anna" });
  });
});
test.afterEach(() => __setSendHistoryDepsForTest(null));

test("lists the user's servers without addresses or keys; a linked server can receive only through this route", async () => {
  const { statusCode, body } = await call("GET");
  assert.equal(statusCode, 200);
  assert.deepEqual(body.servers.map((entry) => [entry.connectionId, entry.libraries, entry.reason]), [[EMBY, ["Movies"], ""], [JELLYFIN, ["Movies"], ""]]);
  assert.equal(body.activity, null);
  assert.ok(!/SECRET|example\.test/.test(JSON.stringify(body)));
  await anna(async () => {
    const config = await loadMediaConfig();
    const conn = listEffectiveServerConnections(config).find((entry) => entry.connectionId === EMBY);
    assert.equal(reviewServer(config, conn).reason, "Test or reconnect this account.");
    await assert.rejects(previewBackfill(config, EMBY, () => false), /Test or reconnect this account/);
  });
});

test("an unknown user, the administrator, a stopped user and an unknown action are refused", async () => {
  assert.equal((await call("GET", { path: "users/nobody/send-history" })).statusCode, 404);
  assert.equal((await call("GET", { path: "users/admin/send-history" })).statusCode, 400);
  assert.equal((await call("POST", { body: { action: "overwrite" } })).statusCode, 400);
  setUserStopped({ dataDir, name: "ben", stopped: true });
  const stopped = await call("GET", { path: "users/ben/send-history" });
  assert.deepEqual([stopped.statusCode, stopped.body.code], [409, "USER_NOT_RUNNING"]);
});

test("the check runs in the user's data and says why a server can't be checked", async () => {
  __setSendHistoryDepsForTest({
    previewBackfill: async (config, connectionId, _cancelled, options) => {
      assert.equal(config.connections[connectionId].remoteUserId, "emby-anna");
      assert.deepEqual(options, { allowLinked: true });
      return { revision: "r1", missing: 2, already: 5, held: 1 };
    },
  });
  const ok = await call("POST", { body: { action: "preview", connectionId: EMBY } });
  assert.deepEqual([ok.statusCode, ok.body.missing], [200, 2]);
  __setSendHistoryDepsForTest({ previewBackfill: async () => { throw new Error("Media-server watched-state read failed; no items sent."); } });
  const failed = await call("POST", { body: { action: "preview", connectionId: EMBY } });
  assert.deepEqual([failed.statusCode, failed.body.error], [400, "Media-server watched-state read failed; no items sent."]);
});

test("a transfer is always add only, and one failing server does not stop the next", async () => {
  const calls = [];
  __setSendHistoryDepsForTest({
    executeServerInitialSync: async (input, options) => {
      calls.push(input);
      assert.equal(options.allowLinked, true);
      if (input.connectionId === EMBY) throw new Error("The transfer changed. Preview it again.");
      options.onProgress({ done: 1, total: 2, confirmed: 1 });
      return { confirmed: 2, already: 5, held: 1 };
    },
  });
  const res = await start(both.map((entry) => ({ ...entry, mode: "plekt_source_of_truth" })), { mode: "plekt_source_of_truth" });
  assert.equal(res.statusCode, 202);
  const activity = await finished(res.body.operationId);
  assert.deepEqual(calls.map(({ connectionId, mode, revision }) => [connectionId, mode, revision]), [[EMBY, "add_missing", "r1"], [JELLYFIN, "add_missing", "r2"]]);
  assert.deepEqual(activity.meta.servers.map((entry) => [entry.status, entry.error || "", entry.confirmed]), [["error", "The transfer changed. Preview it again.", undefined], ["completed", "", 2]]);
  assert.equal((await start([])).statusCode, 400);
  assert.equal((await start([{ connectionId: "linked:emby:someone-else", revision: "r" }])).statusCode, 404);
});

test("one transfer runs at a time, reopening finds it, and Stop leaves later servers untouched", async () => {
  let release;
  const calls = [];
  __setSendHistoryDepsForTest({
    executeServerInitialSync: async (input, { isCancelled }) => {
      calls.push(input.connectionId);
      await new Promise((resolve) => { release = resolve; });
      if (isCancelled()) throw new Error("History transfer cancelled.");
      return { confirmed: 1, already: 0, held: 0 };
    },
  });
  const id = (await start(both)).body.operationId;
  while (!release) await new Promise((resolve) => { setTimeout(resolve, 2); });
  assert.equal((await start(both)).body.code, "TRANSFER_RUNNING");
  assert.equal((await call("GET")).body.activity.id, id);
  await anna(() => assert.equal(getActiveMediaForceSyncActivity("initial_sync"), null, "the user's own banner stays quiet"));
  assert.equal((await call("POST", { body: { action: "cancel", id } })).statusCode, 200);
  release();
  const activity = await finished(id);
  assert.equal(activity.status, "cancelled");
  assert.deepEqual(activity.meta.servers.map((entry) => entry.status), ["cancelled", "cancelled"]);
  assert.deepEqual(calls, [EMBY]);
  assert.equal((await call("POST", { body: { action: "cancel", id: "missing" } })).statusCode, 404);
});

test("the window says what each server needs and never promises more than was done", () => {
  assert.equal(sendHistoryServerText({ reason: "Select monitored libraries." }), "Can't receive watches: Select monitored libraries.");
  assert.equal(sendHistoryServerText({ status: "ready", missing: 3, already: 9, held: 0 }), "3 missing, 9 already watched.");
  assert.equal(sendHistoryServerText({ status: "completed", confirmed: 2, already: 9, held: 1 }), "2 sent, 9 already watched, 1 left out because the match or watch date is uncertain.");
  assert.equal(sendHistoryServerText({ status: "error", error: "Watched sync paused.", confirmed: 4 }), "Watched sync paused. 4 sent before it stopped.");
  assert.equal(sendHistorySummary({ phase: "ready", servers: [{ status: "ready", missing: 1 }, { status: "ready", missing: 0 }] }), "1 missing title on 1 server.");
  assert.equal(sendHistorySummary({ phase: "ready", servers: [{ status: "ready", missing: 0 }] }), "Nothing is missing.");
  assert.equal(sendHistorySummary({ phase: "done", servers: [{ status: "completed" }, { status: "error" }] }), "Finished with problems. Check again to send what is still missing.");
});

test("the signed-in user's own servers use the same add-only transfer, kept apart from a user card's", async () => {
  const path = "add-missing-watches";
  const calls = [];
  __setSendHistoryDepsForTest({
    previewBackfill: async (_config, connectionId, _cancelled, options) => { calls.push(["preview", connectionId, options.allowLinked]); return { revision: "r1", missing: 2, already: 1, held: 0 }; },
    executeServerInitialSync: async (input, options) => { calls.push([input.mode, input.connectionId, options.allowLinked]); return { confirmed: 2, already: 1, held: 0 }; },
  });
  const { body: listed } = await call("GET", { path });
  const target = listed.servers[0].connectionId;
  assert.ok(target && !target.startsWith("linked:"));
  assert.ok(!/SECRET|example\.test/.test(JSON.stringify(listed)));
  assert.equal((await call("POST", { path, body: { action: "preview", connectionId: target } })).body.missing, 2);
  const started = await call("POST", { path, body: { action: "start", mode: "plekt_source_of_truth", servers: [{ connectionId: target, revision: "r1" }] } });
  assert.equal(started.statusCode, 202);
  let activity;
  for (let i = 0; i < 200; i += 1) {
    activity = (await call("GET", { path, query: { id: started.body.operationId } })).body;
    if (activity.status !== "running") break;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  assert.deepEqual([activity.status, activity.meta.servers[0].confirmed], ["completed", 2]);
  assert.deepEqual(calls, [["preview", target, false], ["add_missing", target, false]]);
  assert.equal((await call("GET", { query: { id: started.body.operationId } })).statusCode, 404);
  assert.equal((await call("POST", { path, body: { action: "start", servers: [] } })).statusCode, 400);
});

test("signed-out callers cannot list or send", async () => {
  const saved = cookies;
  cookies = {};
  try {
    assert.equal((await call("GET", { path: "add-missing-watches" })).statusCode, 401);
    assert.equal((await call("POST", { path: "add-missing-watches", body: { action: "start", servers: both } })).statusCode, 401);
  } finally {
    cookies = saved;
  }
});
