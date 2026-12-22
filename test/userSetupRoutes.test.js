// "Add users from your server" step 2 task (a): links table, backup inclusion
// and the install-administrator-only routes in server/src/routes/userSetup.js.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setUserAdministratorForTest } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-user-setup-");

const { adminDb } = await import("../server/src/db.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, findUser, setUserAdministrator, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, getMediaConnection, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
const { addLink, findLinkByRemote, listLinksForUser, removeLink } = await import("../server/src/utils/userLinks.js");
const { BACKUP_COLLECTIONS, BROWSER_BACKUP_COLLECTIONS, getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { handleUserSetup, isUserSetupPath } = await import("../server/src/routes/userSetup.js");
const { __setHistoryImportHooks, __waitForHistoryImports, isHistoryImportRunning } = await import("../server/src/utils/userHistoryImport.js");
const { handleLogin } = await import("../server/src/utils/auth.js");
const { handleUserManage, handleUserPassword } = await import("../server/src/routes/users.js");
const { handleConfig } = await import("../server/src/routes/admin.js");
const { handleLibraryMonitoring } = await import("../server/src/routes/libraryMonitoring.js");
const { loadMediaConfig, publicMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { db } = await import("../server/src/db.js");
const { getSiloWritebackConfig } = await import("../server/src/utils/siloSyncRepo.js");

const SECRETS = ["EMBY-SECRET-KEY", "DAVE-OWN-KEY", "JF-SECRET-TOKEN", "TAUTULLI-SECRET", "ADMIN-PLEX-TOKEN", "CARA-PLEX-TOKEN", "CARA-SERVER-TOKEN", "SILO-MONITOR-TEST-KEY", "SILO-PROFILE-TEST-KEY", "SILO-SCREEN-FULL"];
const HOST = "localhost:5055";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Keys as Silo's admin screen makes them: they act for the whole account, so
// history needs a named profile, and only the primary profile manages webhooks.
// siloKeys is Silo's own key list. Only the administrator's main key may change it, and only when `allowed`.
const siloKeys = { allowed: false, list: new Map(), next: 1, noWatch: false, failDelete: false, loseReply: false };
function siloAdminKeysReply(url, headers, options) {
  if (!url.pathname.startsWith("/api/v2/admin/api-keys")) return null;
  if (!siloKeys.allowed || headers.get("authorization") !== "Bearer SILO-ADMIN-PROFILE-TEST-KEY") return json({ title: "Forbidden" }, 403);
  const id = url.pathname.split("/")[5] || "";
  if (options.method === "POST") {
    const body = JSON.parse(options.body);
    const entry = { id: String(siloKeys.next), user_id: body.user_id, label: body.label, scopes: [] };
    siloKeys.next += 1;
    siloKeys.list.set(entry.id, entry);
    if (siloKeys.loseReply) return json({ title: "Bad gateway" }, 502);
    return json({ ...entry, key: `${siloKeys.noWatch ? "SILO-SCREEN-NO-WATCH" : "SILO-SCREEN-FULL"}-${entry.id}` }, 201);
  }
  if (!id) return json({ items: [...siloKeys.list.values()], page: { has_more: false } });
  const entry = siloKeys.list.get(id);
  if (!entry) return json({ title: "Not found" }, 404);
  if (options.method !== "DELETE") return new Response(JSON.stringify(entry), { status: 200, headers: { etag: `"${id}"` } });
  if (siloKeys.failDelete) return json({ title: "Server error" }, 500);
  if (headers.get("if-match") !== `"${id}"`) return json({ title: "Precondition required" }, 428);
  siloKeys.list.delete(id);
  return new Response(null, { status: 204 });
}
const siloWebhook = { connections: [], mappings: [], created: 0 };
function siloKeyReply(url, headers, options) {
  const key = String(headers.get("authorization") || "").replace("Bearer ", "");
  if (!key.startsWith("SILO-SCREEN-")) return null;
  const profile = headers.get("x-profile-id") || "";
  if (!url.pathname.startsWith("/api/v2/webhook-sync/") && key.startsWith("SILO-SCREEN-FULL-") && !siloKeys.list.has(key.split("-").pop())) return json({ title: "Unauthorized" }, 401);
  if (key === "SILO-SCREEN-MISTYPED") return json({ title: "Unauthorized" }, 401);
  if (url.pathname === "/api/v2/account/me") return json(key === "SILO-SCREEN-OTHER-ACCOUNT" ? { id: "neighbour" } : { id: "family", username: "Family" });
  if (url.pathname === "/api/v2/profiles") {
    return json({ items: key === "SILO-SCREEN-OTHER-ACCOUNT" ? [{ id: "next-door", name: "Next", is_primary: true }]
      : [{ id: "parent", name: "Parent", is_primary: true }, { id: "tv-only", name: "TV", is_primary: false }] });
  }
  if (url.pathname === "/api/v2/progress") {
    if (key.startsWith("SILO-SCREEN-NO-WATCH")) return json({ title: "Forbidden" }, 403);
    return profile ? json({ items: [] }) : json({ title: "Validation failed" }, 422);
  }
  if (!url.pathname.startsWith("/api/v2/webhook-sync/")) return null;
  if (url.pathname.endsWith("/capabilities")) return json({ enabled: true, available: true });
  if (!key.startsWith("SILO-SCREEN-FULL") || profile !== "parent") return json({ title: "Forbidden" }, 403);
  if (url.pathname.endsWith("/profile-mappings")) {
    if (options.method === "PUT") siloWebhook.mappings = JSON.parse(options.body).mappings;
    return json({ mappings: siloWebhook.mappings });
  }
  if (options.method === "POST") {
    siloWebhook.created += 1;
    return json({ connection: { id: "wh-1" }, webhook_url: "/api/v2/webhook-sync/webhooks/whs_fixture" }, 201);
  }
  return json({ items: [] });
}

const realFetch = globalThis.fetch;
__setOutboundDnsLookupForTest(async () => { throw new Error("no dns in tests"); });
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "silo.example.test") {
    const headers = new Headers(options.headers);
    const monitoring = headers.get("authorization") === "Bearer SILO-MONITOR-TEST-KEY";
    const special = siloAdminKeysReply(url, headers, options) || siloKeyReply(url, headers, options);
    if (special) return special;
    if (url.pathname === "/api/v2/system/identity") return json({ server_id: "home-silo", server_name: "Home Silo" });
    if (url.pathname === "/api/v2/system/info") return json({ api_major: 2 });
    if (url.pathname === "/api/v2/admin/users") return monitoring ? json({ items: [{ id: "family", username: "Family" }] }) : json({}, 403);
    if (url.pathname === "/api/v2/admin/users/family/profiles") {
      return monitoring ? json({ items: [{ id: "parent", name: "Parent" }, { id: "tv-only", name: "TV" }] }) : json({}, 403);
    }
    if (url.pathname === "/api/v2/account/me") return json({ id: "family", username: "Family" });
    if (url.pathname === "/api/v2/profiles") return json({ items: [{ id: "tv-only", name: "TV", library_restrictions_enabled: true, allowed_library_ids: ["5"] }] });
    if (url.pathname === "/api/v2/progress") return json({ items: [] });
    if (url.pathname === "/api/v2/user/libraries") return json({ items: [{ id: "5", name: "TV", type: "tv" }] });
  }
  if (url.hostname === "emby.example.test") {
    if (url.pathname === "/System/Info/Public") return json({ Id: "emby-server-1", ServerName: "Home Emby" });
    if (url.pathname === "/Users") {
      return json([
        { Id: "admin-emby", Name: "PlektService", Policy: { IsAdministrator: true } },
        { Id: "emby-anna", Name: "Anna", Policy: { IsAdministrator: false } },
        { Id: "emby-ben", Name: "Ben", Policy: { IsDisabled: true } },
      ]);
    }
  }
  if (url.hostname === "jf.example.test") {
    if (url.pathname === "/System/Info/Public") return json({ Id: "jf-server-1", ServerName: "Home Jellyfin" });
    if (url.pathname === "/Users") return json({}, 403);
  }
  if (url.hostname === "tautulli.example.test") {
    const cmd = url.searchParams.get("cmd");
    if (cmd === "get_user_names") return json({ response: { result: "success", data: [{ user_id: 0, friendly_name: "Local" }, { user_id: 777, friendly_name: "Cara" }] } });
    if (cmd === "get_users") return json({ response: { result: "success", data: [{ user_id: 0, friendly_name: "Local", is_restricted: null, is_home_user: null }, { user_id: 777, friendly_name: "Cara", is_restricted: 1, is_home_user: 1 }] } });
    if (cmd === "get_server_info") return json({ response: { result: "success", data: { pms_identifier: "plex-machine-1" } } });
  }
  if (url.hostname === "clients.plex.tv" || url.hostname === "plex.tv") {
    if (url.pathname === "/api/v2/pins") return json({ id: 9001, code: "PINCODE", expiresIn: 600 });
    if (url.pathname === "/api/v2/pins/9001") return json({ id: 9001, authToken: "CARA-PLEX-TOKEN" });
    if (url.pathname === "/api/v2/user") return json({ id: 777, username: "cara" });
    if (url.pathname === "/api/v2/resources") {
      return json([{ product: "Plex Media Server", provides: "server", clientIdentifier: "plex-machine-1", name: "Home Plex", owned: false, accessToken: "CARA-SERVER-TOKEN", connections: [{ uri: "https://plex.example.test:32400" }] }]);
    }
  }
  if (url.hostname === "plex.example.test" && url.pathname === "/library/sections") {
    return json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Movies" }, { key: "2", type: "show", title: "TV Shows" }] } });
  }
  if (url.hostname === "plex.example.test" && url.pathname === "/identity") return json({ MediaContainer: { machineIdentifier: "plex-machine-1" } });
  return json({ error: `unexpected ${url}` }, 599);
};
test.after(() => {
  globalThis.fetch = realFetch;
  __setOutboundDnsLookupForTest(null);
});

function makeReq({ method = "GET", body = null, cookies = {}, origin = `http://${HOST}` } = {}) {
  const headers = { host: HOST, origin, "sec-fetch-site": origin.includes(HOST) ? "same-origin" : "cross-site" };
  return {
    method,
    headers,
    query: {},
    body: body ? Buffer.from(JSON.stringify(body)) : null,
    cookies,
    get(name) { return headers[String(name).toLowerCase()]; },
  };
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
let installCookies;
let userCookies;
let promotedCookies;

async function call(path, { context = null, cookies = installCookies, ...options } = {}) {
  assert.ok(isUserSetupPath(path), path);
  const res = makeRes();
  const run = () => handleUserSetup(makeReq({ cookies, ...options }), res, path);
  await (context ? runWithUserContext(context, run) : run());
  return res;
}

// allowServerHosts: the install administrator's setup-status may show a server's
// host[:port], but never a full URL, path, query or credential.
function assertNoSecrets(res, { allowServerHosts = false } = {}) {
  const text = JSON.stringify(res.body);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `response leaked ${secret}`);
  if (allowServerHosts) assert.ok(!/https?:|\/\/|[?&](api_key|token|X-Plex-Token)=|@[a-z]/i.test(text), "response leaked a server URL or credential");
  else assert.ok(!/example\.test/.test(text), "response leaked a server URL");
}

test.before(async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  addUserAccount({ dataDir, name: "dave", password: "DavePassword123!" });
  addUserAccount({ dataDir, name: "erin", password: "ErinPassword123!" });
  setUserAdministratorForTest(setUserAdministrator, { dataDir, name: "erin", administrator: true });
  installCookies = cookie(signSession("rootadmin"));
  userCookies = cookie(signSession("dave", { role: "user", activeUser: "dave" }));
  promotedCookies = cookie(signSession("erin", { activeUser: "erin" }));
  await runAsAdmin(async () => {
    await saveMediaConfig({
      emby: { baseUrl: "https://emby.example.test", apiKey: "EMBY-SECRET-KEY", userId: "admin-emby", authMode: "manual" },
      jellyfin: { baseUrl: "https://jf.example.test", apiKey: "JF-SECRET-TOKEN", userId: "admin-jf", authMode: "manual" },
      tautulli: { baseUrl: "https://tautulli.example.test", apiKey: "TAUTULLI-SECRET" },
    });
    const device = getOrCreatePlexAuthDevice();
    saveMediaConnection({ provider: "plex", baseUrl: "https://plex.example.test:32400", serverId: "plex-machine-1", serverName: "Home Plex", authDeviceId: device.id, remoteUserId: "1", remoteUsername: "rootadmin", authKind: "plex_legacy", credential: "ADMIN-PLEX-TOKEN" });
  });
});

const ROUTES = [
  ["GET", "users/server-people", null],
  ["GET", "users/setup-status", null],
  ["POST", "users/add-from-server", { users: [{ username: "zed", password: "ZedPassword123!", links: [{ provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ben" }] }] }],
  ["POST", "users/dave/links", { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ben" }],
  ["POST", "users/dave/plex/link", {}],
  ["GET", "users/dave/plex/link/00000000-0000-0000-0000-000000000000", null],
  ["GET", "users/dave/send-history", null],
  ["POST", "users/dave/send-history", { action: "start", servers: [{ connectionId: "x", revision: "y" }] }],
];

test("only the install administrator reaches the routes; users, promoted admins and cross-site calls get 403", async () => {
  const dave = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const erin = { name: "erin", role: "user", dataDir: tenantDataDir("erin", dataDir) };
  for (const [method, path, body] of ROUTES) {
    const user = await call(path, { method, body, cookies: userCookies });
    assert.equal(user.statusCode, 403, `user ${method} ${path}`);
    const userOwn = await call(path, { method, body, cookies: userCookies, context: dave });
    assert.ok([401, 403].includes(userOwn.statusCode), `user in own context ${method} ${path}`);
    const promoted = await call(path, { method, body, cookies: promotedCookies });
    assert.equal(promoted.statusCode, 403, `promoted admin ${method} ${path}`);
    const promotedOwn = await call(path, { method, body, cookies: promotedCookies, context: erin });
    assert.equal(promotedOwn.statusCode, 403, `promoted admin in own context ${method} ${path}`);
    const crossSite = await call(path, { method, body, origin: "https://evil.example" });
    assert.equal(crossSite.statusCode, 403, `cross-site ${method} ${path}`);
    assert.equal(crossSite.body.code, "ORIGIN_REJECTED");
  }
  assert.equal(findUser("zed", dataDir), null, "nothing was created by a refused call");
  assert.deepEqual(listLinksForUser("dave"), []);
});

test("server-people lists Emby users, reports Jellyfin admin rights, lists Tautulli users, and returns no secrets", async () => {
  const res = await call("users/server-people");
  assert.equal(res.statusCode, 200);
  assertNoSecrets(res);
  const { emby, jellyfin, tautulli } = res.body;
  assert.equal(emby.serverId, "emby-server-1");
  assert.deepEqual(emby.people.map((person) => person.remoteUsername), ["PlektService", "Anna", "Ben"]);
  assert.equal(emby.people.find((person) => person.remoteUserId === "admin-emby").ownConnection, true);
  assert.equal(emby.people.find((person) => person.remoteUserId === "emby-ben").disabled, true);
  assert.equal(jellyfin.error.code, "NEEDS_SERVER_ADMIN");
  assert.match(jellyfin.error.message, /Jellyfin sign-in needs server administrator rights/);
  assert.deepEqual(tautulli.people.map((person) => [person.remoteUserId, person.remoteUsername, person.serverId]), [["777", "Cara", "plex-machine-1"]]);
  assert.equal(tautulli.people[0].accountType, "managed", "Tautulli's is_restricted flag marks a managed Plex Home profile");
});

test("add-from-server creates the user with links, starts the import hook, and marks the person as linked", async () => {
  const res = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "Anna", password: "AnnaPassword123!", links: [{ provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna", remoteUsername: "Anna" }] }] } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assertNoSecrets(res);
  assert.equal(res.body.users[0].username, "anna");
  assert.deepEqual(res.body.users[0].historyImport, { queued: true });
  await __waitForHistoryImports();
  assert.ok(findUser("anna", dataDir));
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-anna").username, "anna");
  const people = await call("users/server-people");
  assert.equal(people.body.emby.people.find((person) => person.remoteUserId === "emby-anna").linkedUser, "anna");
});

test("a remote user cannot be linked to two Plekt users", async () => {
  const again = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "anna2", password: "AnnaPassword123!", links: [{ provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna" }] }] } });
  assert.equal(again.statusCode, 409);
  assert.equal(again.body.code, "LINK_TAKEN");
  assert.equal(again.body.linkedUser, "anna");
  assert.equal(findUser("anna2", dataDir), null, "no user is created when a link is taken");

  const viaLinks = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna" } });
  assert.equal(viaLinks.statusCode, 409);
  assert.equal(viaLinks.body.code, "LINK_TAKEN");
  assert.throws(() => addLink("dave", { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna" }), (error) => error.status === 409);
  assert.throws(() => adminDb.prepare("INSERT INTO user_server_links (id,plekt_user,provider,server_id,remote_user_id,created_at) VALUES ('x','dave','emby','emby-server-1','emby-anna',1)").run(), /UNIQUE/);
});

test("an account that is another Plekt user's own Emby connection cannot be linked to someone else", async () => {
  addUserAccount({ dataDir, name: "fran", password: "FranPassword123!" });
  const fran = { name: "fran", role: "user", dataDir: tenantDataDir("fran", dataDir) };
  await runWithUserContext(fran, () => saveMediaConfig({ emby: { baseUrl: "https://emby.example.test/", apiKey: "FRAN-OWN-KEY", userId: "emby-fran", authMode: "manual" } }));
  const viaLinks = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-fran" } });
  assert.equal(viaLinks.statusCode, 409, JSON.stringify(viaLinks.body));
  assert.equal(viaLinks.body.code, "ACCOUNT_TAKEN");
  assert.equal(viaLinks.body.linkedUser, "fran");
  const added = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "fran2", links: [{ provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-fran" }] }] } });
  assert.equal(added.statusCode, 409);
  assert.equal(added.body.code, "ACCOUNT_TAKEN");
  assert.equal(findUser("fran2", dataDir), null);
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-fran"), null);
  const own = await call("users/fran/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-fran" } });
  assert.equal(own.statusCode, 409, "linking the owner's account would replace their own connection, so it must be confirmed");
  assert.equal(own.body.code, "PERSONAL_CONNECTION");
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-fran"), null);
});

test("a Plex-only person with a Tautulli user and no links is added; an entry with neither is refused", async () => {
  const neither = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "nolinks", links: [] }] } });
  assert.equal(neither.statusCode, 400);
  assert.equal(neither.body.code, "NO_LINKS");
  assert.equal(findUser("nolinks", dataDir), null);

  const plexOnly = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "plexonly", tautulliUserId: "777" }] } });
  assert.equal(plexOnly.statusCode, 201, JSON.stringify(plexOnly.body));
  assertNoSecrets(plexOnly);
  assert.deepEqual(plexOnly.body.users[0].links, []);
  assert.deepEqual(plexOnly.body.users[0].historyImport, { queued: true });
  await __waitForHistoryImports();
  assert.ok(findUser("plexonly", dataDir));
  assert.deepEqual(listLinksForUser("plexonly"), []);
});

test("setup-status lists each added user's links, password state, watch count and import summary, with no secrets", async () => {
  const res = await call("users/setup-status");
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assertNoSecrets(res, { allowServerHosts: true });
  const byName = Object.fromEntries(res.body.users.map((user) => [user.username, user]));
  assert.ok(!byName.rootadmin, "the install administrator is not listed");
  assert.equal(byName.anna.hasPassword, false);
  assert.equal(byName.dave.hasPassword, true);
  assert.deepEqual(byName.anna.links.map((link) => [link.provider, link.remoteUsername]), [["emby", "Anna"]]);
  assert.equal(typeof byName.anna.watchCount, "number");
  assert.equal(byName.anna.importRunning, false);
  assert.ok(["complete", "failed"].includes(byName.anna.historyImport.status), JSON.stringify(byName.anna.historyImport));
  assert.ok(byName.plexonly.historyImport.providers.plex);
  assert.equal(byName.dave.historyImport, null);
  const post = await call("users/setup-status", { method: "POST", body: {} });
  assert.equal(post.statusCode, 405);
});

test("links route adds and removes; Plex, other servers and the admin's own account are refused", async () => {
  const add = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ben", remoteUsername: "Ben" } });
  assert.equal(add.statusCode, 200);
  assert.deepEqual(add.body.links.map((link) => link.remoteUserId), ["emby-ben"]);
  const plex = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "plex", serverId: "plex-machine-1", remoteUserId: "777" } });
  assert.equal(plex.body.code, "PLEX_NEEDS_SIGN_IN");
  const other = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "someone-elses-server", remoteUserId: "x" } });
  assert.equal(other.body.code, "SERVER_MISMATCH");
  const own = await call("users/dave/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "admin-emby" } });
  assert.equal(own.body.code, "OWN_CONNECTION");
  const admin = await call("users/rootadmin/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-x" } });
  assert.equal(admin.body.code, "ADMIN_TARGET");
  const remove = await call("users/dave/links", { method: "POST", body: { action: "remove", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ben" } });
  assert.equal(remove.statusCode, 200);
  assert.equal(remove.body.removed, true);
  assert.deepEqual(remove.body.links, []);
});

async function plexSetupOf(name) {
  const res = await call("users/setup-status");
  assert.equal(res.statusCode, 200);
  return res.body.users.find((user) => user.username === name);
}

test("before Link Plex, a user added from Tautulli history only has Plex not linked, and the history import still ran", async () => {
  const plexonly = await plexSetupOf("plexonly");
  assert.deepEqual(plexonly.links, []);
  assert.deepEqual(plexonly.plexSetup, { state: "not_linked" });
  assert.ok(plexonly.historyImport.providers.plex, "the Tautulli import works without a link");
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "not_linked" });
});

test("a failed Link Plex sign-in leaves Plex not linked", async () => {
  const missing = await call("users/dave/plex/link/00000000-0000-0000-0000-000000000000", { method: "POST" });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "not_linked" });
});

test("Link Plex saves the person's own Plex connection in their data and a Plex link, with no token in any response", async () => {
  const start = await call("users/dave/plex/link", { method: "POST" });
  assert.equal(start.statusCode, 200, JSON.stringify(start.body));
  assertNoSecrets(start);
  assert.match(start.body.authUrl, /^https:\/\/app\.plex\.tv\/auth#\?/);
  const flowPath = `users/dave/plex/link/${start.body.flowId}`;
  const status = await call(flowPath);
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.status, "authorised");
  assert.equal(status.body.serverAccessible, true);
  assertNoSecrets(status);
  const done = await call(flowPath, { method: "POST" });
  assert.equal(done.statusCode, 200, JSON.stringify(done.body));
  assertNoSecrets(done);
  assert.deepEqual({ ...done.body.link, id: undefined, createdAt: undefined }, { id: undefined, createdAt: undefined, username: "dave", provider: "plex", serverId: "plex-machine-1", remoteUserId: "777", remoteUsername: "cara" });
  const dave = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const connection = runWithUserContext(dave, () => getMediaConnection("plex", { includeCredential: true }));
  assert.equal(connection.remoteUserId, "777");
  assert.equal(connection.serverId, "plex-machine-1");
  assert.equal(connection.credential, "CARA-PLEX-TOKEN", "the person's own token, not the administrator's");
  assert.equal(runAsAdmin(() => getMediaConnection("plex")).remoteUserId, "1", "the administrator's Plex connection is untouched");
  const after = await call(flowPath);
  assert.equal(after.body.status, "linked");
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "linked" }, "a valid link on this server with the matching connection enables Plex");
});

test("a Plex account already linked to another Plekt user is refused and leaves Plex not linked", async () => {
  const start = await call("users/plexonly/plex/link", { method: "POST" });
  assert.equal(start.statusCode, 200, JSON.stringify(start.body));
  const done = await call(`users/plexonly/plex/link/${start.body.flowId}`, { method: "POST" });
  assert.equal(done.statusCode, 409);
  assert.equal(done.body.code, "PLEX_ACCOUNT_TAKEN");
  assertNoSecrets(done);
  const plexonly = await plexSetupOf("plexonly");
  assert.deepEqual(plexonly.links, []);
  assert.deepEqual(plexonly.plexSetup, { state: "not_linked" });
  assert.equal(runWithUserContext({ name: "plexonly", role: "user", dataDir: tenantDataDir("plexonly", dataDir) }, () => getMediaConnection("plex")), null, "no Plex connection was saved");
});

test("a Plex link that no longer matches the connection or server needs Link Plex again; unlinking returns to not linked", async () => {
  const dave = (await plexSetupOf("dave")).links.find((link) => link.provider === "plex");
  const ghost = { provider: "plex", serverId: "plex-machine-1", remoteUserId: "888", remoteUsername: "other" };
  const swapped = await call("users/dave/links", { method: "POST", body: { action: "remove", ...dave } });
  assert.equal(swapped.body.removed, true);
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "not_linked" }, "unlinked");
  addLink("dave", ghost);
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "needs_relink", reason: "CONNECTION_MISMATCH" });
  removeLink("dave", ghost);
  addLink("dave", { ...dave, serverId: "old-server" });
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "needs_relink", reason: "SERVER_CHANGED" });
  removeLink("dave", { ...dave, serverId: "old-server" });
  addLink("dave", dave);
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "needs_relink", reason: "CONNECTION_MISMATCH" }, "unlinking disabled the connection, so a bare link row is not enough");
  removeLink("dave", dave);
});

async function linkPlexFor(name) {
  const start = await call(`users/${name}/plex/link`, { method: "POST" });
  assert.equal(start.statusCode, 200, JSON.stringify(start.body));
  return call(`users/${name}/plex/link/${start.body.flowId}`, { method: "POST" });
}

const plexConnectionOf = (name) => runWithUserContext({ name, role: "user", dataDir: tenantDataDir(name, dataDir) }, () => getMediaConnection("plex"));
const plexRowsOf = (name) => runWithUserContext({ name, role: "user", dataDir: tenantDataDir(name, dataDir) }, () => db.prepare("SELECT status, length(credential_ciphertext) AS len FROM media_connections WHERE provider='plex' AND remote_user_id='777'").all());

test("unlinking Plex disables the user's own connection so another user can link that account, and Link Plex again re-links cleanly", async () => {
  const first = await linkPlexFor("dave");
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "linked" });
  const link = (await plexSetupOf("dave")).links.find((entry) => entry.provider === "plex");
  const taken = await linkPlexFor("plexonly");
  assert.equal(taken.body.code, "PLEX_ACCOUNT_TAKEN", "still claimed while dave is linked");

  const removed = await call("users/dave/links", { method: "POST", body: { action: "remove", ...link } });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.body.removed, true);
  assertNoSecrets(removed);
  assert.equal(plexConnectionOf("dave"), null, "no active Plex connection remains");
  assert.ok(plexRowsOf("dave").length > 0 && plexRowsOf("dave").every((row) => row.status === "disabled" && row.len === 0), "disabled, with the token wiped, not deleted");
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "not_linked" });

  const other = await linkPlexFor("plexonly");
  assert.equal(other.statusCode, 200, JSON.stringify(other.body));
  const blocked = await linkPlexFor("dave");
  assert.equal(blocked.body.code, "PLEX_ACCOUNT_TAKEN", "the account now belongs to plexonly");
  const otherLink = (await plexSetupOf("plexonly")).links.find((entry) => entry.provider === "plex");
  await call("users/plexonly/links", { method: "POST", body: { action: "remove", ...otherLink } });
  assert.equal(plexConnectionOf("plexonly"), null);

  const again = await linkPlexFor("dave");
  assert.equal(again.statusCode, 200, JSON.stringify(again.body));
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "linked" });
  assert.equal(plexConnectionOf("dave").remoteUserId, "777");
  assert.equal(plexRowsOf("dave").filter((row) => row.status === "connected").length, 1, "exactly one active connection");
});

test("links are in the administrator's backup collections and restore", () => {
  assert.ok(BACKUP_COLLECTIONS.includes("userServerLinks"));
  assert.ok(BROWSER_BACKUP_COLLECTIONS.includes("userServerLinks"));
  const documents = runAsAdmin(() => getFullBackup("test").collections.userServerLinks);
  assert.ok(documents.some((doc) => doc.data.plekt_user === "anna" && doc.data.remote_user_id === "emby-anna"));
  assert.ok(!JSON.stringify(documents).match(/SECRET|TOKEN/));
  removeLink("anna", { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-anna" });
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-anna"), null);
  runAsAdmin(() => importCollectionBatch("userServerLinks", JSON.parse(JSON.stringify(documents)), { reset: true }));
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-anna").username, "anna");
});

async function login(username, password) {
  const res = makeRes();
  await handleLogin(makeReq({ method: "POST", body: { username, password } }), res);
  return res;
}

test("users added from the server have no password and can't sign in until the administrator sets one", async () => {
  assert.equal(findUser("anna", dataDir).passwordHash, null, "the password sent to add-from-server is ignored");
  for (const password of ["", "AnnaPassword123!", "x"]) {
    const res = await login("anna", password);
    assert.equal(res.statusCode, 401, `password ${JSON.stringify(password)}`);
  }
  const set = makeRes();
  await handleUserPassword(makeReq({ method: "POST", body: { name: "anna", password: "AnnaNewPass123!" }, cookies: installCookies }), set);
  assert.equal(set.statusCode, 200, JSON.stringify(set.body));
  assert.equal((await login("anna", "AnnaPassword123!")).statusCode, 401);
  const ok = await login("anna", "AnnaNewPass123!");
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.username, "anna");
});

test("removing a Plekt user deletes their links", async () => {
  addUserAccount({ dataDir, name: "gus", password: "GusPassword123!" });
  addLink("gus", { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-gus" });
  assert.equal(listLinksForUser("gus").length, 1);
  const res = makeRes();
  await handleUserManage(makeReq({ method: "POST", body: { action: "remove", name: "gus" }, cookies: installCookies }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(findUser("gus", dataDir), null);
  assert.deepEqual(listLinksForUser("gus"), []);
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-gus"), null);
});

const tenant = (name) => ({ name, role: "user", dataDir: tenantDataDir(name, dataDir) });
const ADMIN_EMBY_LIBRARIES = { serverId: "emby-server-1", serverName: "Home Emby", revision: 3, selectedIds: ["lib-movies"], selectedLibraries: [{ id: "lib-movies", name: "Movies" }], updatedAt: 1 };

test("a linked user's Emby config is the administrator's server with the linked user ID, resolved at run time and never stored", async () => {
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-anna").username, "anna");
  runAsAdmin(() => {
    const row = adminDb.prepare("SELECT data FROM settings WHERE id='mediaConfig'").get();
    const data = JSON.parse(row.data);
    data.libraryMonitoring = { ...(data.libraryMonitoring || {}), emby: ADMIN_EMBY_LIBRARIES };
    adminDb.prepare("UPDATE settings SET data=?, updated_at=? WHERE id='mediaConfig'").run(JSON.stringify(data), Date.now() + 1000);
  });
  const config = await runWithUserContext(tenant("anna"), () => loadMediaConfig());
  assert.equal(config.emby.baseUrl, "https://emby.example.test");
  assert.equal(config.emby.apiKey, "EMBY-SECRET-KEY");
  assert.equal(config.emby.userId, "emby-anna", "the linked remote user, not the administrator's own user");
  assert.equal(config.emby.serverId, "emby-server-1");
  assert.equal(config.emby.linkedViaAdmin, true);
  assert.deepEqual(config.libraryMonitoring.emby.selectedIds, ["lib-movies"], "library choices follow the administrator's");
  assert.equal(config.jellyfin.linkedViaAdmin, undefined, "no Jellyfin link, so nothing for Jellyfin");

  await runWithUserContext(tenant("anna"), async () => {
    const stored = JSON.stringify(db.prepare("SELECT * FROM settings").all()) + JSON.stringify(db.prepare("SELECT * FROM media_connections").all());
    assert.ok(!stored.includes("EMBY-SECRET-KEY") && !stored.includes("emby.example.test"), "nothing is copied into the user's data");
    const storedConfig = await loadMediaConfig({ resolveConnections: false });
    assert.equal(storedConfig.emby.apiKey, "");
    for (const view of [publicMediaConfig(storedConfig), publicMediaConfig(config)]) {
      assert.equal(view.emby.linkedViaAdmin, true);
      assert.equal(view.emby.baseUrl, "");
      assert.equal(view.emby.userId, "");
      assertNoSecrets({ body: view });
    }
  });
  const annaCookies = cookie(signSession("anna", { role: "user", activeUser: "anna" }));
  const res = makeRes();
  await runWithUserContext(tenant("anna"), () => handleConfig(makeReq({ cookies: annaCookies }), res));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.config.emby.linkedViaAdmin, true);
  assertNoSecrets(res);
});

test("a personal connection wins over a link, and an unlinked user gets nothing from the administrator", async () => {
  addLink("dave", { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ben" });
  addLink("dave", { provider: "jellyfin", serverId: "jf-server-1", remoteUserId: "jf-dave" });
  await runWithUserContext(tenant("dave"), () => saveMediaConfig({ emby: { baseUrl: "https://dave-emby.example.test", apiKey: "DAVE-OWN-KEY", userId: "dave-own", authMode: "manual" } }));
  const dave = await runWithUserContext(tenant("dave"), () => loadMediaConfig());
  assert.equal(dave.emby.apiKey, "DAVE-OWN-KEY");
  assert.equal(dave.emby.userId, "dave-own");
  assert.equal(dave.emby.linkedViaAdmin, undefined);
  assert.equal(dave.jellyfin.linkedViaAdmin, true);
  assert.equal(dave.jellyfin.userId, "jf-dave");
  assert.equal(dave.jellyfin.apiKey, "JF-SECRET-TOKEN");
  const davePublic = await runWithUserContext(tenant("dave"), async () => publicMediaConfig(await loadMediaConfig({ resolveConnections: false })));
  assert.equal(davePublic.emby.linkedViaAdmin, undefined);
  assert.equal(davePublic.jellyfin.linkedViaAdmin, true);

  addUserAccount({ dataDir, name: "hal", password: "HalPassword123!" });
  const hal = await runWithUserContext(tenant("hal"), () => loadMediaConfig());
  for (const provider of ["emby", "jellyfin"]) {
    assert.equal(hal[provider].linkedViaAdmin, undefined);
    assert.ok(!hal[provider].apiKey && !hal[provider].baseUrl, `${provider} stays empty for an unlinked user`);
  }
  const admin = await runAsAdmin(() => loadMediaConfig());
  assert.equal(admin.emby.userId, "admin-emby", "the administrator's own config is unchanged");
  assert.equal(admin.emby.linkedViaAdmin, undefined);
});

test("Emby rail session reports are skipped for a linked user, since they would act as the administrator's account", async () => {
  const { touchEmbyResumeRail } = await import("../server/src/utils/embyClient.js");
  const rail = await touchEmbyResumeRail({ baseUrl: "https://emby.example.test", apiKey: "EMBY-SECRET-KEY", userId: "emby-anna", linkedViaAdmin: true }, "item-1");
  assert.equal(rail.status, "skipped");
});

function setAdminLibraryMonitoring(provider, value) {
  runAsAdmin(() => {
    const row = adminDb.prepare("SELECT data FROM settings WHERE id='mediaConfig'").get();
    const data = JSON.parse(row.data);
    data.libraryMonitoring = { ...(data.libraryMonitoring || {}), [provider]: value };
    adminDb.prepare("UPDATE settings SET data=?, updated_at=? WHERE id='mediaConfig'").run(JSON.stringify(data), Date.now() + 2000);
  });
}

async function asDave(handler, options = {}) {
  const res = makeRes();
  await runWithUserContext(tenant("dave"), () => handler(makeReq({ cookies: userCookies, ...options }), res));
  return res;
}

test("a linked Plex user with no library choice of their own uses the administrator's, shown as monitored, until they save their own", async () => {
  assert.deepEqual((await plexSetupOf("dave")).plexSetup, { state: "linked" });
  setAdminLibraryMonitoring("plex", { serverId: "plex-machine-1", serverName: "Home Plex", revision: 4, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }], updatedAt: 1 });

  const before = await asDave(handleConfig);
  assert.equal(before.statusCode, 200, JSON.stringify(before.body));
  const publicPlex = before.body.config.libraryMonitoring.providers.plex;
  assert.equal(publicPlex.connected, true);
  assert.equal(publicPlex.hasSelectedLibraries, true, "no paused pill for the inherited choice");
  assert.deepEqual(publicPlex.selectedIds, ["1"]);
  assert.equal(publicPlex.inheritedFromAdmin, true);
  assert.equal(publicPlex.revision, 0, "the revision a save sends back is the user's own");
  assert.ok(!before.body.config.libraryMonitoring.unselectedConnectedProviders.some((entry) => entry.provider === "plex"), "no No libraries selected banner");
  for (const secret of SECRETS) assert.ok(!JSON.stringify(before.body).includes(secret), `config leaked ${secret}`);

  const libraries = await asDave((req, res) => handleLibraryMonitoring(req, res, "library-monitoring/plex/libraries"));
  assert.equal(libraries.statusCode, 200, JSON.stringify(libraries.body));
  assert.deepEqual(libraries.body.selection.selectedIds, publicPlex.selectedIds, "the card list and the banner agree");
  assert.equal(libraries.body.selection.revision, publicPlex.revision);

  const saved = await asDave((req, res) => handleLibraryMonitoring(req, res, "library-monitoring/plex"), {
    method: "PUT",
    body: { selectedIds: ["2"], serverId: "plex-machine-1", expectedRevision: publicPlex.revision },
  });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.saved.selectedIds, ["2"]);
  assert.equal(saved.body.saved.revision, 1);
  assert.equal(saved.body.libraryMonitoring.providers.plex.inheritedFromAdmin, false);
  assert.deepEqual(saved.body.libraryMonitoring.providers.plex.selectedIds, ["2"]);

  const after = await asDave(handleConfig);
  assert.deepEqual(after.body.config.libraryMonitoring.providers.plex.selectedIds, ["2"], "the user's own choice wins once saved");
  assert.equal(after.body.config.libraryMonitoring.providers.plex.inheritedFromAdmin, false);
  const runtime = await runWithUserContext(tenant("dave"), () => loadMediaConfig());
  assert.deepEqual(runtime.libraryMonitoring.plex.selectedIds, ["2"], "the enforced choice is the user's own");
  assert.equal(runtime.libraryMonitoringInherited?.plex, undefined);
  const admin = await runAsAdmin(() => loadMediaConfig());
  assert.deepEqual(admin.libraryMonitoring.plex.selectedIds, ["1"], "the administrator's choice is untouched");

  const stale = await asDave((req, res) => handleLibraryMonitoring(req, res, "library-monitoring/plex"), {
    method: "PUT",
    body: { selectedIds: ["1"], serverId: "plex-machine-1", expectedRevision: 0 },
  });
  assert.equal(stale.statusCode, 409, "a stale revision still conflicts");

  const paused = await asDave((req, res) => handleLibraryMonitoring(req, res, "library-monitoring/plex"), {
    method: "PUT",
    body: { selectedIds: [], serverId: "plex-machine-1", expectedRevision: 1 },
  });
  assert.equal(paused.statusCode, 200, JSON.stringify(paused.body));
  const pausedConfig = await runWithUserContext(tenant("dave"), () => loadMediaConfig());
  assert.deepEqual(pausedConfig.libraryMonitoring.plex.selectedIds, [], "a saved empty choice is the user's own and pauses monitoring");
});

test("linking an existing user from their card starts the same one-time history import and refuses while one runs", async () => {
  addUserAccount({ dataDir, name: "gail", password: "GailPassword123!" });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const backups = [];
  __setHistoryImportHooks({ backup: async (options) => { backups.push(options.reason); await gate; } });
  try {
    const add = await call("users/gail/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-gail", remoteUsername: "Gail" } });
    assert.equal(add.statusCode, 200, JSON.stringify(add.body));
    assertNoSecrets(add);
    assert.equal(add.body.added, true);
    assert.deepEqual(add.body.historyImport, { queued: true });
    assert.deepEqual(add.body.links.map((link) => [link.provider, link.remoteUserId]), [["emby", "emby-gail"]]);
    assert.equal(isHistoryImportRunning("gail"), true);
    assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-gail").username, "gail", "webhook routing reads this link");

    const busy = await call("users/gail/links", { method: "POST", body: { action: "add", provider: "jellyfin", serverId: "jf-server-1", remoteUserId: "jf-gail" } });
    assert.equal(busy.statusCode, 409);
    assert.equal(busy.body.code, "IMPORT_RUNNING");
    assert.equal(findLinkByRemote("jellyfin", "jf-server-1", "jf-gail"), null, "no link is saved without its import");

    release();
    await __waitForHistoryImports();
    assert.deepEqual(backups, ["pre_history_import"], "the user's history is backed up before the import");
    const status = await call("users/setup-status");
    assert.deepEqual(status.body.servers, { emby: true, jellyfin: true });
    const gail = status.body.users.find((user) => user.username === "gail");
    assert.ok(gail.historyImport.providers.emby, JSON.stringify(gail.historyImport));
    assert.equal(gail.importRunning, false);

    const again = await call("users/gail/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-gail" } });
    assert.equal(again.body.added, false);
    assert.equal(again.body.historyImport.queued, false, "an existing link does not import again");

    const unlink = await call("users/gail/links", { method: "POST", body: { action: "remove", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-gail" } });
    assert.equal(unlink.body.removed, true);
    assert.deepEqual(unlink.body.links, []);
  } finally {
    release();
    __setHistoryImportHooks({});
  }
});

test("linking replaces the user's own same-server Emby connection: backup, disconnect, then link and import", async () => {
  const { getOrCreateAuthDevice } = await import("../server/src/utils/mediaConnectionRepo.js");
  addUserAccount({ dataDir, name: "hana", password: "HanaPassword123!" });
  const hana = { name: "hana", role: "user", dataDir: tenantDataDir("hana", dataDir) };
  await runWithUserContext(hana, () => {
    const device = getOrCreateAuthDevice("emby");
    saveMediaConnection({ provider: "emby", baseUrl: "https://emby.example.test", serverId: "emby-server-1", serverName: "Home Emby", authDeviceId: device.id, remoteUserId: "emby-hana", remoteUsername: "Hana", authKind: "emby_user", credential: "HANA-OWN-TOKEN" });
  });
  const before = await call("users/setup-status");
  assert.deepEqual(before.body.users.find((user) => user.username === "hana").personal, { emby: "same_server", jellyfin: "none" });

  const link = { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-hana", remoteUsername: "Hana" };
  const unconfirmed = await call("users/hana/links", { method: "POST", body: link });
  assert.equal(unconfirmed.statusCode, 409);
  assert.equal(unconfirmed.body.code, "PERSONAL_CONNECTION");
  assert.match(unconfirmed.body.error, /hana has their own Emby connection; linking replaces it/);
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-hana"), null);
  assert.ok(await runWithUserContext(hana, () => getMediaConnection("emby")), "nothing changes without confirmation");

  const order = [];
  __setHistoryImportHooks({ backup: async (options) => { order.push(options.reason); } });
  try {
    const replaced = await call("users/hana/links", { method: "POST", body: { ...link, replacePersonal: true } });
    assert.equal(replaced.statusCode, 200, JSON.stringify(replaced.body));
    assertNoSecrets(replaced);
    assert.equal(replaced.body.replacedPersonal, true);
    assert.equal(replaced.body.added, true);
    assert.deepEqual(replaced.body.historyImport, { queued: true });
    await __waitForHistoryImports();
    assert.deepEqual(order, ["pre_link_replace", "pre_history_import"], "backed up before the disconnect, then again before the import");
  } finally {
    __setHistoryImportHooks({});
  }
  await runWithUserContext(hana, async () => {
    assert.equal(getMediaConnection("emby"), null, "the personal connection is disabled");
    const row = db.prepare("SELECT status, credential_ciphertext FROM media_connections WHERE provider = 'emby'").get();
    assert.deepEqual([row.status, row.credential_ciphertext], ["disabled", ""], "its credentials are wiped");
    const resolved = await loadMediaConfig();
    assert.equal(resolved.emby.linkedViaAdmin, true, "the resolved config uses the link at once");
    assert.equal(resolved.emby.userId, "emby-hana");
  });
  const after = await call("users/setup-status");
  const status = after.body.users.find((user) => user.username === "hana");
  assert.equal(status.personal.emby, "none");
  assert.notEqual(status.historyImport.providers.emby.code, "PERSONAL_CONNECTION");
  assert.notEqual(status.historyImport.providers.emby.code, "NOT_LINKED");
});

test("a link overridden by the user's own connection fails its import with PERSONAL_CONNECTION, and Use link fixes it", async () => {
  const { startHistoryImport } = await import("../server/src/utils/userHistoryImport.js");
  addUserAccount({ dataDir, name: "ivy", password: "IvyPassword123!" });
  const ivy = { name: "ivy", role: "user", dataDir: tenantDataDir("ivy", dataDir) };
  const link = { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-ivy", remoteUsername: "Ivy" };
  addLink("ivy", link);
  await runWithUserContext(ivy, () => saveMediaConfig({ emby: { baseUrl: "https://emby.example.test/", apiKey: "IVY-OWN-KEY", userId: "emby-ivy-own", authMode: "manual" } }));
  __setHistoryImportHooks({ backup: async () => {} });
  try {
    assert.deepEqual(await startHistoryImport("ivy", [link]), { queued: true });
    await __waitForHistoryImports();
    let status = (await call("users/setup-status")).body.users.find((user) => user.username === "ivy");
    assert.equal(status.historyImport.providers.emby.code, "PERSONAL_CONNECTION");
    assert.equal(status.personal.emby, "same_server");

    const used = await call("users/ivy/links", { method: "POST", body: { action: "add", ...link, replacePersonal: true } });
    assert.equal(used.statusCode, 200, JSON.stringify(used.body));
    assert.equal(used.body.added, false, "the link already existed");
    assert.equal(used.body.replacedPersonal, true);
    assert.deepEqual(used.body.historyImport, { queued: true }, "re-applying an overridden link imports its history");
    await __waitForHistoryImports();
    status = (await call("users/setup-status")).body.users.find((user) => user.username === "ivy");
    assert.equal(status.personal.emby, "none");
    assert.notEqual(status.historyImport.providers.emby.code, "PERSONAL_CONNECTION");
    await runWithUserContext(ivy, async () => {
      const stored = await loadMediaConfig({ resolveConnections: false });
      assert.ok(!stored.emby.apiKey, "the manual key is wiped");
      assert.equal((await loadMediaConfig()).emby.linkedViaAdmin, true);
    });
  } finally {
    __setHistoryImportHooks({});
  }
});

test("a personal connection to another server is never replaced", async () => {
  addUserAccount({ dataDir, name: "jo", password: "JoPassword123!" });
  const jo = { name: "jo", role: "user", dataDir: tenantDataDir("jo", dataDir) };
  await runWithUserContext(jo, () => saveMediaConfig({ emby: { baseUrl: "https://other-emby.example.test", apiKey: "JO-OWN-KEY", userId: "jo-own", authMode: "manual" } }));
  const res = await call("users/jo/links", { method: "POST", body: { action: "add", provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-jo", replacePersonal: true } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PERSONAL_OTHER_SERVER");
  assert.equal(findLinkByRemote("emby", "emby-server-1", "emby-jo"), null);
  await runWithUserContext(jo, async () => assert.equal((await loadMediaConfig({ resolveConnections: false })).emby.apiKey, "JO-OWN-KEY"));
});

test("a second provider's import merges into the user's summary instead of replacing it", async () => {
  const { startHistoryImport } = await import("../server/src/utils/userHistoryImport.js");
  addUserAccount({ dataDir, name: "kim", password: "KimPassword123!" });
  const emby = { provider: "emby", serverId: "emby-server-1", remoteUserId: "emby-kim" };
  const jellyfin = { provider: "jellyfin", serverId: "jf-server-1", remoteUserId: "jf-kim" };
  addLink("kim", emby);
  addLink("kim", jellyfin);
  __setHistoryImportHooks({ backup: async () => {} });
  try {
    assert.deepEqual(await startHistoryImport("kim", [emby]), { queued: true });
    await __waitForHistoryImports();
    const first = (await call("users/setup-status")).body.users.find((user) => user.username === "kim").historyImport;
    assert.deepEqual(Object.keys(first.providers), ["emby"]);
    assert.deepEqual(await startHistoryImport("kim", [jellyfin]), { queued: true });
    await __waitForHistoryImports();
    const second = (await call("users/setup-status")).body.users.find((user) => user.username === "kim").historyImport;
    assert.deepEqual(Object.keys(second.providers).sort(), ["emby", "jellyfin"], "Jellyfin's result is added next to Emby's");
    assert.deepEqual(second.providers.emby, first.providers.emby, "Emby's earlier result is kept");
  } finally {
    __setHistoryImportHooks({});
  }
});

test("setup-status gives each link type's server as host[:port] only, for the install administrator", async () => {
  const { serverAddress } = await import("../server/src/routes/userSetup.js");
  assert.equal(serverAddress("https://user:pass@emby.example.com:8920/emby/web/index.html?api_key=SECRET#x"), "emby.example.com:8920");
  assert.equal(serverAddress("https://emby.example.com/"), "emby.example.com", "a default port is left out");
  assert.equal(serverAddress("http://192.168.1.5:8096"), "192.168.1.5:8096");
  assert.equal(serverAddress("javascript:alert(1)"), "");
  assert.equal(serverAddress("not a url"), "");
  assert.equal(serverAddress(""), "");

  const res = await call("users/setup-status");
  assert.equal(res.statusCode, 200);
  assertNoSecrets(res, { allowServerHosts: true });
  assert.deepEqual(res.body.serverAddresses, {
    emby: { serverId: "", address: "emby.example.test" },
    jellyfin: { serverId: "", address: "jf.example.test" },
    plex: { serverId: "plex-machine-1", address: "plex.example.test:32400" },
  });
  const denied = await call("users/setup-status", { cookies: promotedCookies });
  assert.equal(denied.statusCode, 403, "a promoted administrator gets nothing");
  assert.equal(denied.body.serverAddresses, undefined);
  const user = await call("users/setup-status", { cookies: userCookies, context: { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) } });
  assert.notEqual(user.statusCode, 200, "a signed-in user gets nothing");
});

test("setup-status lists the media servers each user's plays come from, and the install administrator's own", async () => {
  const res = await call("users/setup-status");
  assert.equal(res.statusCode, 200);
  assertNoSecrets(res, { allowServerHosts: true });
  assert.deepEqual(res.body.admin.mediaServers, [
    { provider: "plex", account: "rootadmin", address: "plex.example.test:32400" },
    { provider: "emby", account: "", address: "emby.example.test" },
    { provider: "jellyfin", account: "", address: "jf.example.test" },
  ]);
  const byName = Object.fromEntries(res.body.users.map((user) => [user.username, user]));
  assert.deepEqual(byName.anna.mediaServers, [{ provider: "emby", account: "Anna", address: "emby.example.test" }], "an Emby link on the administrator's server");
  assert.deepEqual(byName.hana.mediaServers, [{ provider: "emby", account: "Hana", address: "emby.example.test" }], "after a replace the link is the source");
  assert.deepEqual(byName.jo.mediaServers, [{ provider: "emby", account: "", address: "other-emby.example.test" }], "their own connection to another server");
  assert.deepEqual(byName.plexonly.mediaServers, [], "a Tautulli history import is not a media server");
  assert.deepEqual(byName.gail.mediaServers, [], "no links and no connections (her link was removed)");
});

test("Silo household directory and links isolate a restricted profile and keep credentials private", async () => {
  runAsAdmin(() => {
    const device = getOrCreateAuthDevice("silo");
    saveMediaConnection({
      provider: "silo", authDeviceId: device.id, authKind: "silo_api_key",
      baseUrl: "https://silo.example.test", serverId: "home-silo", serverName: "Home Silo", serverOwned: true,
      remoteUserId: "parent", credential: "SILO-ADMIN-PROFILE-TEST-KEY", serverCredential: "SILO-MONITOR-TEST-KEY",
    });
  });
  const directory = await call("users/server-people");
  const silo = directory.body.servers.find((entry) => entry.provider === "silo");
  assert.deepEqual(silo.people.map((person) => [person.remoteAccountId, person.remoteUserId, person.ownConnection]), [
    ["family", "parent", true], ["family", "tv-only", false],
  ]);
  assertNoSecrets(directory);

  const selection = {
    provider: "silo", serverId: "home-silo", remoteUserId: "tv-only", remoteAccountId: "family",
    remoteUsername: "TV", profileApiKey: "SILO-PROFILE-TEST-KEY",
  };
  const context = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const linked = await call("users/dave/links", { method: "POST", body: { action: "add", ...selection } });
  assert.equal(linked.statusCode, 200, JSON.stringify(linked.body));
  assertNoSecrets(linked, { allowServerHosts: true });
  assert.equal(findLinkByRemote("silo", "home-silo", "tv-only").remoteAccountId, "family");
  await runWithUserContext(context, async () => {
    const stored = getMediaConnection("silo", { includeCredential: true });
    assert.equal(stored.credential, selection.profileApiKey);
    assert.equal(stored.serverCredential, "");
    const config = await loadMediaConfig();
    const runtime = config.connections[stored.id];
    assert.equal(runtime.monitoringApiKey, "SILO-MONITOR-TEST-KEY");
    assert.deepEqual(runtime.allowedLibraryIds, ["5"]);
    const publicConfig = JSON.stringify(publicMediaConfig(config));
    assert.ok(!SECRETS.some((secret) => publicConfig.includes(secret)));
  });

  const setupStatus = await call("users/setup-status");
  assert.equal(setupStatus.statusCode, 200);
  assertNoSecrets(setupStatus, { allowServerHosts: true });
  assert.equal(setupStatus.body.servers.silo, true);
  assert.deepEqual(setupStatus.body.serverAddresses.silo, { serverId: "home-silo", address: "silo.example.test" });
  assert.ok(setupStatus.body.adminServers.some((entry) => entry.provider === "silo" && entry.serverId === "home-silo"));
  assert.ok(setupStatus.body.admin.mediaServers.some((entry) => entry.provider === "silo" && entry.address === "silo.example.test"));
  const daveStatus = setupStatus.body.users.find((entry) => entry.username === "dave");
  assert.ok(daveStatus?.mediaServers.some((entry) => entry.provider === "silo" && entry.address === "silo.example.test"));
  assert.deepEqual(daveStatus.connections.filter((entry) => entry.provider === "silo").map((entry) => entry.linkedViaAdmin), [true], "a linked Silo profile is not listed as the user's own server");

  const removed = await call("users/dave/links", { method: "POST", body: { action: "remove", ...selection } });
  assert.equal(removed.statusCode, 200, JSON.stringify(removed.body));
  assert.equal(findLinkByRemote("silo", "home-silo", "tv-only"), null);
  assert.equal(runWithUserContext(context, () => getMediaConnection("silo")), null);
});

const siloAdminScreenLink = (profileApiKey, action = "add") => call("users/dave/links", { method: "POST", body: {
  action, provider: "silo", serverId: "home-silo", remoteUserId: "tv-only", remoteAccountId: "family", remoteUsername: "TV", profileApiKey,
} });

test("Silo keys made on the admin screen link, and a Full access key sets up writeback through the primary profile", async () => {
  const context = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const scoped = await siloAdminScreenLink("SILO-SCREEN-SCOPED");
  assert.equal(scoped.statusCode, 200, JSON.stringify(scoped.body));
  assert.deepEqual(scoped.body.writeback, { configured: false, reason: "manual" });
  assert.equal(siloWebhook.created, 0);

  const full = await siloAdminScreenLink("SILO-SCREEN-FULL");
  assert.equal(full.statusCode, 200, JSON.stringify(full.body));
  assert.deepEqual(full.body.writeback, { configured: true });
  assert.equal(siloWebhook.created, 1);
  assert.deepEqual(siloWebhook.mappings.map((entry) => entry.silo_profile_id), ["tv-only"]);
  const saved = runWithUserContext(context, () => getSiloWritebackConfig(full.body.connectionId, { includeSecret: true }));
  assert.equal(saved.webhookUrl, "https://silo.example.test/api/v2/webhook-sync/webhooks/whs_fixture");
  assert.ok(!JSON.stringify(full.body).includes("whs_fixture"));

  const removed = await siloAdminScreenLink("", "remove");
  assert.equal(removed.statusCode, 200, JSON.stringify(removed.body));
  assert.equal(runWithUserContext(context, () => getSiloWritebackConfig(full.body.connectionId, { includeSecret: true })), null);
});

test("each rejected Silo key says what to fix and saves nothing", async () => {
  for (const [key, status, code, text] of [
    ["SILO-SCREEN-MISTYPED", 400, "SILO_UNAUTHORIZED", /did not accept this key/],
    ["SILO-SCREEN-NO-WATCH", 400, "SILO_WATCH_SCOPE_REQUIRED", /Full access, or with catalog:read, watch:read and watch:write/],
    ["SILO-SCREEN-OTHER-ACCOUNT", 409, "SILO_PROFILE_MISMATCH", /not TV\..*User field/],
  ]) {
    const reply = await siloAdminScreenLink(key);
    assert.equal(reply.statusCode, status, key + JSON.stringify(reply.body));
    assert.equal(reply.body.code, code);
    assert.match(reply.body.error, text);
    assert.ok(!JSON.stringify(reply.body).includes(key));
    assert.equal(findLinkByRemote("silo", "home-silo", "tv-only"), null);
  }
});

const manageUser = async (body) => {
  const res = makeRes();
  await handleUserManage(makeReq({ method: "POST", body, cookies: installCookies }), res);
  return res;
};
const daveContext = () => ({ name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) });
const daveCredential = () => runWithUserContext(daveContext(), () => getMediaConnection("silo", { includeCredential: true })?.credential || "");
const daveLibraries = async (connectionId) => (await runWithUserContext(daveContext(), () => loadMediaConfig())).connections[connectionId]?.libraryMonitoring;

test("without a pasted key, an administrator key that can't create keys asks for pasting and saves nothing", async () => {
  const refused = await siloAdminScreenLink("");
  assert.equal(refused.statusCode, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "SILO_KEY_CREATE_REFUSED");
  assert.match(refused.body.error, /Paste a key/);
  assert.equal(findLinkByRemote("silo", "home-silo", "tv-only"), null);
  const added = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "silokid", links: [{ provider: "silo", serverId: "home-silo", remoteUserId: "tv-only", remoteAccountId: "family" }] }] } });
  assert.equal(added.body.code, "SILO_KEY_CREATE_REFUSED");
  assert.equal(findUser("silokid", dataDir), null);
});

test("Plekt creates the Silo key, selects every library, rotates on relink and deletes the key on unlink", async () => {
  siloKeys.allowed = true;
  const linked = await siloAdminScreenLink("");
  assert.equal(linked.statusCode, 200, JSON.stringify(linked.body));
  assert.deepEqual([linked.body.keyCreated, linked.body.librariesSelected, linked.body.writeback.configured], [true, 1, true]);
  assertNoSecrets(linked, { allowServerHosts: true });
  const [first] = siloKeys.list.values();
  assert.equal(first.user_id, "family");
  assert.match(first.label, /^Plekt for dave \([0-9a-f]{6}\)$/);
  assert.ok(!JSON.stringify(linked.body).includes(first.label), "the reply doesn't describe the key");
  assert.equal(daveCredential(), `SILO-SCREEN-FULL-${first.id}`);
  assert.deepEqual((await daveLibraries(linked.body.connectionId)).selectedIds, ["5"]);

  // The user unticks everything; relinking keeps that and swaps the key.
  await runWithUserContext(daveContext(), async () => saveConnectionLibraryMonitoring(linked.body.connectionId, { serverId: "home-silo", selectedIds: [], selectedLibraries: [] }, { provider: "silo" }));
  const relinked = await siloAdminScreenLink("");
  assert.equal(relinked.body.librariesSelected, null);
  assert.deepEqual((await daveLibraries(relinked.body.connectionId)).selectedIds, []);
  assert.deepEqual([...siloKeys.list.keys()], [String(Number(first.id) + 1)], "the replaced key is deleted");

  const removed = await siloAdminScreenLink("", "remove");
  assert.equal(removed.body.keyDeleted, true);
  assert.equal(siloKeys.list.size, 0);
  assert.equal(daveCredential(), "");
});

test("a pasted key is never deleted, and pasting over a created key deletes only the created one", async () => {
  await siloAdminScreenLink("");
  assert.equal(siloKeys.list.size, 1);
  siloKeys.list.set("900", { id: "900", user_id: "family", label: "Plekt" });
  const pasted = await siloAdminScreenLink("SILO-SCREEN-FULL-900");
  assert.equal(pasted.body.keyCreated, false);
  assert.deepEqual([...siloKeys.list.keys()], ["900"]);
  const removed = await siloAdminScreenLink("", "remove");
  assert.equal(removed.body.keyDeleted, undefined);
  assert.deepEqual([...siloKeys.list.keys()], ["900"]);
  siloKeys.list.clear();
});

test("a link that fails after the key was made, or whose creation reply was lost, leaves no key behind", async () => {
  siloKeys.noWatch = true;
  const failed = await siloAdminScreenLink("");
  siloKeys.noWatch = false;
  assert.equal(failed.body.code, "SILO_WATCH_SCOPE_REQUIRED");
  assert.equal(siloKeys.list.size, 0);

  siloKeys.loseReply = true;
  const lost = await siloAdminScreenLink("");
  siloKeys.loseReply = false;
  assert.equal(lost.body.code, "SILO_KEY_CREATE_FAILED");
  assert.equal(siloKeys.list.size, 0);

  // One person fails, so the key already made for the other is removed as well.
  const link = { provider: "silo", serverId: "home-silo", remoteUserId: "tv-only", remoteAccountId: "family" };
  const both = await call("users/add-from-server", { method: "POST", body: { users: [
    { username: "silokid", links: [link] }, { username: "siloother", links: [{ provider: "emby", serverId: "wrong-server", remoteUserId: "x" }] },
  ] } });
  assert.equal(both.body.code, "SERVER_MISMATCH");
  assert.equal(siloKeys.next > 1 && siloKeys.list.size, 0);
  assert.equal(findUser("silokid", dataDir), null);
});

test("when Silo can't delete the key the unlink still happens and names the key", async () => {
  await siloAdminScreenLink("");
  const [entry] = siloKeys.list.values();
  siloKeys.failDelete = true;
  const removed = await siloAdminScreenLink("", "remove");
  siloKeys.failDelete = false;
  assert.equal(removed.statusCode, 200);
  assert.deepEqual([removed.body.removed, removed.body.keyDeleted], [true, false]);
  assert.ok(removed.body.keyWarning.includes(entry.label));
  assert.equal(findLinkByRemote("silo", "home-silo", "tv-only"), null);

  // A key that was changed in Silo since is not the one Plekt made any more.
  siloKeys.list.clear();
  await siloAdminScreenLink("");
  [...siloKeys.list.values()][0].label = "renamed by the admin";
  assert.equal((await siloAdminScreenLink("", "remove")).body.keyDeleted, false);
  assert.equal(siloKeys.list.size, 1);
  siloKeys.list.clear();
});

test("adding someone from the server creates their key, and removing that user deletes it", async () => {
  const added = await call("users/add-from-server", { method: "POST", body: { users: [{ username: "silokid", links: [{ provider: "silo", serverId: "home-silo", remoteUserId: "tv-only", remoteAccountId: "family", profileApiKey: "" }] }] } });
  assert.equal(added.statusCode, 201, JSON.stringify(added.body));
  assertNoSecrets(added, { allowServerHosts: true });
  assert.deepEqual([added.body.users[0].links[0].keyCreated, added.body.users[0].links[0].librariesSelected], [true, 1]);
  assert.equal(siloKeys.list.size, 1);
  const removed = await manageUser({ action: "remove", name: "silokid", deleteData: true });
  assert.equal(removed.body.warning, undefined, JSON.stringify(removed.body));
  assert.equal(siloKeys.list.size, 0);
  siloKeys.allowed = false;
});
