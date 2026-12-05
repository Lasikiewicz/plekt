import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Decision 13 (plan/active/shared-server-live-events): an added Plekt user sees
// plugin and feed status for their own connections only; the administrator's
// answer from GET /api/plugin-updates is unchanged.

makeTempDataDir("plekt-plugin-updates-scope-");

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { addUserAccount } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { setRuntimeState } = await import("../server/src/utils/configStore.js");
const repo = await import("../server/src/utils/mediaConnectionRepo.js");
const { handlePluginUpdates, scopePluginStatusForUser } = await import("../server/src/routes/pluginUpdates.js");

const created = addUserAccount({ name: "alice", password: "alice-password-123" });
assert.ok(!created.status || created.status < 300, JSON.stringify(created.body || created));

let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");

function makeReq(cookie) {
  return { method: "GET", query: {}, cookies: { [COOKIE]: cookie }, headers: {}, get: () => undefined, ip: "127.0.0.1" };
}

function makeRes() {
  const res = { statusCode: 200, payload: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = () => res;
  res.send = (text) => { res.payload = text ? JSON.parse(text) : null; return res; };
  return res;
}

async function call(req) {
  const res = makeRes();
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => handlePluginUpdates(req, res, "plugin-updates")) : handlePluginUpdates(req, res, "plugin-updates"));
  return res;
}

function saveJellyfin(baseUrl) {
  const device = repo.getOrCreateAuthDevice("jellyfin", { deviceName: "Scope test" });
  return repo.saveMediaConnection({
    provider: "jellyfin", baseUrl, serverId: `srv-${baseUrl}`, serverName: baseUrl,
    authDeviceId: device.id, remoteUserId: "u", remoteUsername: "u", authKind: "jellyfin_user", credential: "secret",
  });
}

const feed = (state) => ({ state, pluginInstalled: true, serverAdmin: false, since: 1 });

test("an added user gets feed status for their own connections only; the admin's answer is unchanged", async () => {
  const adminTenant = auth.resolveSessionTenantContext(makeReq(auth.signSession(AUTH.username, { role: "admin" })));
  const adminConn = adminTenant
    ? await runWithUserContext(adminTenant, async () => saveJellyfin("http://admin-jf.test"))
    : saveJellyfin("http://admin-jf.test");
  if (!adminTenant) await setRuntimeState({ pluginEventFeeds: { [adminConn.id]: feed("unavailable") } });

  const aliceReq = makeReq(auth.signSession("alice", { role: "user" }));
  const aliceTenant = auth.resolveSessionTenantContext(aliceReq);
  assert.ok(aliceTenant, "an added user's session runs in their own context");
  const aliceConn = await runWithUserContext(aliceTenant, async () => {
    const conn = saveJellyfin("http://alice-jf.test");
    await setRuntimeState({ pluginEventFeeds: {
      [conn.id]: feed("unavailable"),
      [adminConn.id]: feed("connected"),
      "linked:jellyfin": feed("connected"),
    } });
    return conn;
  });

  const alice = await call(aliceReq);
  assert.equal(alice.statusCode, 200);
  assert.deepEqual(Object.keys(alice.payload.eventFeeds), [aliceConn.id], "only the user's own connection");
  assert.equal(alice.payload.eventFeeds[aliceConn.id].pluginInstalled, true);
  assert.equal(alice.payload.installed, undefined, "the provider-wide installed field stays admin-only");
  assert.deepEqual(Object.keys(alice.payload).sort(), ["eventFeeds", "serverPlugins", "updates"]);

  const admin = await call(makeReq(auth.signSession(AUTH.username, { role: "admin" })));
  assert.equal(admin.statusCode, 200);
  assert.ok("installed" in admin.payload, "the admin keeps the full answer");
  assert.deepEqual(Object.keys(admin.payload.eventFeeds), [adminConn.id], "the admin sees their own context, not the user's");
});

test("a user session outside its own context is refused", async () => {
  const res = makeRes();
  await handlePluginUpdates(makeReq(auth.signSession("alice", { role: "user" })), res, "plugin-updates");
  assert.equal(res.statusCode, 403);
});

test("scopePluginStatusForUser keeps own and legacy ids and drops unscoped or foreign updates", () => {
  const scoped = scopePluginStatusForUser({
    updates: [{ provider: "emby", connectionId: "mine" }, { provider: "emby", connectionId: "theirs" }, { provider: "jellyfin" }],
    installed: { emby: "0.1.2" },
    serverPlugins: { mine: { version: "0.1.2" }, theirs: { version: "0.1.1" }, "legacy:emby": { method: "plugin" } },
    eventFeeds: { mine: { state: "connected" }, "linked:emby": { state: "connected" } },
  }, ["mine"]);
  assert.deepEqual(scoped, {
    updates: [{ provider: "emby", connectionId: "mine" }],
    serverPlugins: { mine: { version: "0.1.2" }, "legacy:emby": { method: "plugin" } },
    eventFeeds: { mine: { state: "connected" } },
  });
});
