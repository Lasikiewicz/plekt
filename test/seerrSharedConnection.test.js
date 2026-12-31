import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

// The administrator's Seerr, used by other Plekt users as themselves. Seerr is a small stand-in that
// keeps accounts and reads X-API-User the way Seerr does, with a proxy in front that can drop it.
const dataDir = makeTempDataDir("plekt-seerr-shared-");
setTestEnv({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123" });

const SHARED = "http://10.0.0.4:5055";
const SHARED_KEY = "shared-key-SECRET";
const OWN = "http://10.0.0.5:5055";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { adminDb, db } = await import("../server/src/db.js");
const { dispatch } = await import("../server/src/index.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { readSeerrAccount } = await import("../server/src/utils/seerrClient.js");
const { addLink } = await import("../server/src/utils/userLinks.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const matches = await import("../server/src/utils/seerrMatches.js");
const { BACKUP_FORMAT, BROWSER_BACKUP_COLLECTIONS, getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

for (const name of ["alice", "bob", "carol"]) assert.equal(tenancy.addUserAccount({ name, password: "a-long-password" }).status, 201);
let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
const ADMIN = AUTH.username;
const inUser = (name, work) => runWithUserContext({ name, dataDir: tenancy.tenantDataDir(name) }, work);
const accountId = (name) => tenancy.ensureUserAccountId(name);

/** One call as the server runs it: the session decides whose account is open. */
async function call(route, { as = ADMIN, open = "", method = "GET", query = {}, body, apiKey = "" } = {}) {
  const role = as === ADMIN || tenancy.findUser(as)?.role === "administrator" ? "admin" : "user";
  const cookie = apiKey ? "" : auth.signSession(as, { role, activeUser: open || (as === ADMIN ? "admin" : as) });
  const headers = { "content-type": "application/json", host: "plekt.test", ...(apiKey ? { "x-api-key": apiKey } : {}) };
  const req = { method, path: `/api/${route}`, url: `/api/${route}`, query, body, ip: "127.0.0.1", cookies: cookie ? { [COOKIE]: cookie } : {}, headers, get: (name) => headers[String(name).toLowerCase()], resume() {} };
  const res = { statusCode: 200, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  const tenant = apiKey ? (open ? tenancy.resolveActiveTenant(open) : null) : auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  const isAdminView = as === ADMIN && !open;
  if (!isAdminView && !apiKey) assert.doesNotMatch(JSON.stringify([res.headers, res.text]), /SECRET|10\.0\.0\.4|@example/, `${route} as ${as}`);
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const REFUSED = () => json({ status: 403, error: "You do not have permission to access this endpoint" }, 403);
let users;
let drops; // "", "all" or "request": which calls the proxy removes X-API-User from
let key;
let override; // (entry) => Response, for one-off answers
let sent = [];
const requests = [];
const user = (id, extra = {}) => ({ id, email: `u${id}@example.com`, displayName: `u${id}@example.com`, username: `seerr${id}`, userType: 2, plexId: null, jellyfinUserId: null, permissions: 32, createdAt: `2026-01-0${(id % 9) + 1}T00:00:00.000Z`, ...extra });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (![SHARED, OWN].includes(url.origin)) return json({}, 404);
  const headers = new Headers(options.headers);
  const route = url.pathname.replace("/api/v1", "");
  const entry = { origin: url.origin, method: options.method || "GET", route, user: headers.get("x-api-user"), body: options.body ? JSON.parse(options.body) : null };
  sent.push(entry);
  const special = override?.(entry);
  if (special) return special;
  if (route === "/status") return json({ version: "3.5.2" });
  if (route === "/settings/public") return json({ movie4kEnabled: true, series4kEnabled: true, mediaServerType: 2 });
  if (url.origin === SHARED && headers.get("x-api-key") !== key) return REFUSED();
  const dropped = drops === "all" || (drops === "request" && entry.method === "POST");
  const actor = users.get(dropped || !entry.user ? 1 : Number(entry.user));
  if (!actor) return REFUSED();
  if (route === "/auth/me") return json(actor);
  if (route === "/settings/jellyfin") return json({ serverId: "AAAA-BBBB", apiKey: "jellyfin-SECRET", ip: "10.0.0.4" });
  if (route === "/user") {
    const [take, skip] = ["take", "skip"].map((name) => Number(url.searchParams.get(name)));
    return json({ pageInfo: { results: users.size }, results: [...users.values()].slice(skip, skip + take) });
  }
  const one = /^\/user\/(\d+)$/.exec(route);
  if (one) return users.has(Number(one[1])) ? json(users.get(Number(one[1]))) : json({ message: "User not found." }, 404);
  if (route === "/request") {
    const request = { id: requests.length + 1, type: entry.body.mediaType, status: 1, is4k: Boolean(entry.body.is4k), media: { tmdbId: entry.body.mediaId }, requestedBy: actor };
    requests.push(request);
    return json(request, 201);
  }
  const retry = /^\/request\/(\d+)\/retry$/.exec(route);
  if (retry) return json({ ...requests.find(({ id }) => id === Number(retry[1])), status: 2 });
  const title = Number(/^\/(?:movie|tv)\/(\d+)$/.exec(route)?.[1]);
  return title ? json({ id: title, mediaInfo: { requests: requests.filter((request) => request.media.tmdbId === title) } }) : json({}, 404);
};
test.after(() => { globalThis.fetch = realFetch; });

const saveShared = (settings = {}) => runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: SHARED, apiKey: SHARED_KEY, disabled: false, ...settings } }));
const match = async (name, id) => (await call("users/seerr", { method: "POST", body: { name, seerrUserId: id, server: SHARED } })).body;
const status = async (options, id = 42) => (await call("seerr/media-status", { ...options, query: { mediaType: "movie", mediaId: String(id), account: options.open || options.as || "admin" } })).body;
const access = async (options) => (await call("seerr/status", options)).body.seerr;
const writes = () => sent.filter(({ method }) => method === "POST");
/** A press of Request on a page of that account. */
async function request(options, body = {}) {
  const { account, connection } = await access(options);
  sent = [];
  return (await call("seerr/request", { ...options, method: "POST", body: { mediaType: "movie", mediaId: 42, account, connection, ...body } })).body;
}

test.beforeEach(async () => {
  users = new Map([1, 2, 3, 4].map((id) => [id, user(id, id === 1 ? { permissions: 2 } : {})]));
  drops = "";
  key = SHARED_KEY;
  override = null;
  requests.length = 0;
  adminDb.exec("DELETE FROM seerr_matches; DELETE FROM seerr_proxy_problem; DELETE FROM user_server_links;");
  for (const name of ["alice", "bob", "carol"]) inUser(name, () => db.prepare("DELETE FROM settings WHERE id='mediaConfig'").run());
  tenancy.setUserAdministrator({ name: "carol", administrator: false });
  await saveShared();
  sent = [];
});

test("each account uses the connection and the Seerr account of the table", async () => {
  assert.deepEqual(await match("alice", 2), { ok: true });
  tenancy.setUserAdministrator({ name: "carol", administrator: true });
  await inUser("bob", () => saveMediaConfig({ seerr: { baseUrl: OWN, apiKey: "bobs-own", disabled: false } }));

  const cases = [
    // who, mode, where the request goes, as whom
    [{ as: ADMIN }, "own", SHARED, null],
    [{ as: "alice" }, "shared", SHARED, "2"],
    [{ as: ADMIN, open: "alice" }, "shared", SHARED, "2"],
    [{ as: "bob" }, "own", OWN, null],
    [{ as: ADMIN, open: "bob" }, "own", OWN, null],
  ];
  for (const [who, mode, origin, actor] of cases) {
    assert.equal((await access(who)).mode, mode, JSON.stringify(who));
    assert.equal((await request(who)).ok, true, JSON.stringify(who));
    assert.deepEqual(writes().map((entry) => [entry.origin, entry.user]), [[origin, actor]], JSON.stringify(who));
  }
  for (const [who, mode, code] of [[{ as: "carol" }, "unmatched", "unmatched"], [{ as: "carol", open: "admin" }, "none", "own_account_only"]]) {
    assert.equal((await access(who)).mode, mode);
    assert.equal((await request(who)).code, code);
    // A user with nobody on Seerr never has Seerr asked for them.
    assert.deepEqual(sent, [], JSON.stringify(who));
    const seen = await status(who);
    assert.deepEqual([seen.ok, seen.seerr.mode, "seerrReachable" in seen, seen.seerrUrl], [true, mode, false, undefined], "availability still loads");
  }
  assert.equal((await access({ as: ADMIN, open: "alice" })).actsFor, "alice");
  assert.equal((await access({ as: "alice" })).actsFor, "");
});

test("an API key acts for its own account, without a page", async () => {
  await match("alice", 2);
  sent = [];
  const body = { mediaType: "movie", mediaId: 42 };
  assert.equal((await call("seerr/request", { method: "POST", body, apiKey: AUTH.apiKey })).body.ok, true);
  const aliceKey = inUser("alice", () => AUTH.apiKey);
  assert.notEqual(aliceKey, AUTH.apiKey);
  assert.equal((await call("seerr/request", { method: "POST", body, apiKey: aliceKey, open: "alice" })).body.ok, true);
  assert.deepEqual(writes().map((entry) => entry.user), [null, "2"]);
});

test("nothing the browser sends chooses the Seerr account", async () => {
  await match("alice", 2);
  assert.equal((await request({ as: "alice" }, { userId: 3, seerrUserId: 3, actor: 1, requestedBy: 3 })).ok, true);
  assert.deepEqual(writes().map(({ user: actor, body }) => [actor, body]), [["2", { mediaType: "movie", mediaId: 42, is4k: false }]]);
});

test("a page of another account or an earlier connection cannot write", async () => {
  await match("alice", 2);
  await match("bob", 3);
  const alicePage = await access({ as: ADMIN, open: "alice" });
  const press = async (page, options = { as: ADMIN, open: "bob" }) => {
    sent = [];
    const { body } = await call("seerr/request", { ...options, method: "POST", body: { mediaType: "movie", mediaId: 42, ...page } });
    assert.deepEqual(writes(), []);
    return body.code;
  };
  assert.equal(await press({ account: alicePage.account, connection: alicePage.connection }), "stale_page");
  assert.equal(await press({}), "stale_page", "a page that does not say what it shows");
  assert.equal(await press({ account: "bob", connection: alicePage.connection }), "stale_page");
  assert.equal((await call("seerr/retry", { as: ADMIN, open: "bob", method: "POST", body: { mediaType: "movie", mediaId: 42, ...alicePage } })).body.code, "stale_page");
  // A page of Alice is not told about Bob either.
  for (const route of ["seerr/status", "seerr/media-status"]) {
    const { body } = await call(route, { as: ADMIN, open: "bob", query: { account: "alice", mediaType: "movie", mediaId: "42" } });
    assert.deepEqual([body.ok, body.code, body.seerr], [false, "stale_page", undefined], route);
  }
  // The same account, matched to somebody else in between.
  await match("alice", 4);
  assert.equal(await press({ account: alicePage.account, connection: alicePage.connection }, { as: ADMIN, open: "alice" }), "stale_page");
});

test("a match changed while Seerr was being asked stops the write", async () => {
  await match("alice", 2);
  const { account, connection } = await access({ as: "alice" });
  sent = [];
  override = ({ route }) => { if (route === "/auth/me") matches.removeSeerrMatch(accountId("alice")); };
  const { body } = await call("seerr/request", { as: "alice", method: "POST", body: { mediaType: "movie", mediaId: 42, account, connection } });
  assert.equal(body.code, "stale_page");
  assert.deepEqual(writes(), []);
});

test("a proxy that drops the header stops the write and leaves the match alone", async () => {
  await match("alice", 2);
  drops = "all";
  assert.equal((await request({ as: "alice" })).code, "shared_unavailable");
  assert.deepEqual(writes(), []);
  const list = (await call("users/seerr")).body;
  assert.equal(list.users.find(({ name }) => name === "alice").state, "confirmed");
  assert.equal(list.proxyProblem.stopped, false);
  assert.equal((await match("bob", 3)).code, "not_proved", "and nobody new can be matched");
  drops = "";
  assert.equal((await request({ as: "alice" })).ok, true);
  assert.equal((await call("users/seerr")).body.proxyProblem, null);
});

test("a header dropped only on the request is reported, and nothing more is sent until the connection is tested", async () => {
  await match("alice", 2);
  await match("bob", 3);
  drops = "request";
  const first = await request({ as: "alice" });
  assert.deepEqual([first.ok, first.code], [false, "wrong_requester"]);
  assert.equal(writes().length, 1);
  drops = "";
  for (const as of ["alice", "bob"]) {
    assert.equal((await request({ as })).code, "shared_stopped");
    assert.deepEqual(writes(), []);
  }
  assert.equal((await request({ as: ADMIN })).ok, true, "the administrator's own requests carry no header");
  assert.equal((await call("config")).body.config.seerr.proxyProblem.stopped, true);
  assert.equal((await call("config", { as: "alice" })).body.config.seerr.proxyProblem, undefined);
  // A user testing a Seerr of their own does not lift it. The administrator's test does.
  await call("test-connection", { as: "alice", method: "POST", body: { type: "seerr", url: OWN, token: "x" } });
  assert.equal((await request({ as: "alice" })).code, "shared_stopped");
  assert.equal((await call("test-connection", { method: "POST", body: { type: "seerr", url: SHARED } })).body.ok, true);
  assert.equal((await request({ as: "alice" })).ok, true);
});

test("a request without a usable answer holds the next one until its requester is known", async () => {
  await match("alice", 2);
  await match("bob", 3);
  // Seerr takes the request, but the answer never arrives in a form Plekt can read.
  const lose = (requestedBy, response) => { override = ({ method, body }) => {
    if (method !== "POST") return null;
    if (requestedBy) requests.push({ id: 900 + requests.length, status: 1, is4k: false, media: { tmdbId: body.mediaId }, requestedBy: users.get(requestedBy), createdAt: new Date().toISOString() });
    return response();
  }; };
  const unreadable = () => new Response("<html>", { status: 201 });

  lose(2, unreadable);
  assert.notEqual((await request({ as: "alice" })).code, "wrong_requester");
  override = null;
  assert.equal((await request({ as: "bob" }, { mediaId: 43 })).ok, true, "found under the right account, so nothing waits");

  lose(0, () => json({}, 504));
  await request({ as: "alice" }, { mediaId: 44 });
  override = null;
  assert.equal((await request({ as: "bob" }, { mediaId: 45 })).code, "shared_unavailable", "Seerr may still be busy with it");
  assert.deepEqual(writes(), []);
  assert.equal((await request({ as: ADMIN }, { mediaId: 45 })).ok, true);
  requests.push({ id: 950, status: 1, is4k: false, media: { tmdbId: 44 }, requestedBy: users.get(1), createdAt: new Date().toISOString() });
  assert.equal((await request({ as: "bob" }, { mediaId: 46 })).code, "shared_stopped", "it arrived late, under the key owner");
  await call("test-connection", { method: "POST", body: { type: "seerr", url: SHARED } });

  lose(1, () => { throw new TypeError("fetch failed"); });
  assert.equal((await request({ as: "alice" }, { mediaId: 47 })).code, "wrong_requester");
  override = null;
  assert.equal((await request({ as: "bob" }, { mediaId: 48 })).code, "shared_stopped");
  await call("test-connection", { method: "POST", body: { type: "seerr", url: SHARED } });

  requests.push({ id: 960, status: 1, is4k: false, media: { tmdbId: 49 }, requestedBy: users.get(1), createdAt: "2026-01-01T00:00:00.000Z" });
  lose(0, unreadable);
  assert.notEqual((await request({ as: "alice" }, { mediaId: 49 })).code, "wrong_requester", "an old request by the key owner proves nothing");
  override = null;
  const now = Date.now;
  Date.now = () => now() + 61_000;
  try { assert.equal((await request({ as: "bob" }, { mediaId: 50 })).ok, true, "a request that never arrives holds the others for a minute"); } finally { Date.now = now; resetOutboundGovernor(); }

  // Hours later the administrator asks for the same title, which has nothing to do with it.
  lose(0, unreadable);
  await request({ as: "alice" }, { mediaId: 51 });
  override = null;
  requests.push({ id: 970, status: 1, is4k: false, media: { tmdbId: 51 }, requestedBy: users.get(1), createdAt: new Date(now() + 7_200_000).toISOString() });
  Date.now = () => now() + 7_260_000;
  try { assert.equal((await request({ as: "bob" }, { mediaId: 52 })).ok, true); } finally { Date.now = now; resetOutboundGovernor(); }
});

test("Make admin gets no key, address or say over the administrator's Seerr", async () => {
  await match("alice", 2);
  tenancy.setUserAdministrator({ name: "carol", administrator: true });
  const carol = { as: "carol", open: "admin" };
  const keyOf = async (options) => { const { statusCode, body } = await call("auth/apikey", options); return [statusCode, body.apiKey]; };
  assert.deepEqual(await keyOf(carol), [403, undefined]);
  assert.deepEqual(await keyOf({}), [200, AUTH.apiKey]);
  assert.deepEqual(await keyOf({ as: "carol" }), [200, inUser("carol", () => AUTH.apiKey)]);
  assert.equal((await call("users/seerr", { apiKey: AUTH.apiKey, method: "POST", body: { name: "carol", seerrUserId: 3, server: SHARED } })).statusCode, 403, "a key does not say who uses it");

  assert.deepEqual((({ configured, statusOnly, baseUrl }) => ({ configured, statusOnly, baseUrl }))((await call("config", carol)).body.config.seerr), { configured: true, statusOnly: true, baseUrl: undefined });
  matches.noteSeerrProxyProblem(SHARED, { stopped: true });
  assert.equal((await call("test-connection", { ...carol, method: "POST", body: { type: "seerr" } })).statusCode, 403);
  assert.equal((await call("config", { ...carol, method: "POST", body: { connectionCheck: "required", seerr: { baseUrl: "", disabled: true } } })).statusCode, 403);
  assert.equal((await request({ as: "alice" })).code, "shared_stopped");
  assert.equal((await call("config", { ...carol, method: "POST", body: { nowPlaying: {} } })).statusCode, 200, "other settings still save");
  assert.equal((await call("config")).body.config.seerr.baseUrl, SHARED);
});

test("a Seerr number that is somebody else now breaks the match, and nothing is sent", async () => {
  for (const change of [{ createdAt: "2026-09-09T00:00:00.000Z" }, { plexId: 77 }, { jellyfinUserId: "ff" }, { userType: 3 }]) {
    users.set(2, user(2));
    assert.equal((await match("alice", 2)).ok, true);
    users.set(2, user(2, change));
    assert.equal((await request({ as: "alice" })).code, "unmatched", JSON.stringify(change));
    assert.deepEqual(writes(), []);
    assert.equal(matches.findSeerrMatch(accountId("alice")).state, "broken");
  }
  // It stays broken when the old account comes back, until the administrator confirms it again.
  users.set(2, user(2));
  assert.equal((await access({ as: "alice" })).mode, "unmatched");
});

test("only a deleted account breaks a match, never a connection problem", async () => {
  await match("alice", 2);
  await match("bob", 3);
  const state = (name) => matches.findSeerrMatch(accountId(name)).state;
  const problems = [
    () => REFUSED(), () => json({}, 401), () => json({}, 500), () => { throw new Error(`connect ${SHARED}`); }, () => new Response("<html>Sign in</html>", { status: 200 }),
  ];
  for (const problem of problems) {
    override = problem;
    const page = await inUserAccess("alice");
    const { body } = await call("seerr/request", { as: "alice", method: "POST", body: { mediaType: "movie", mediaId: 42, ...page } });
    assert.equal(body.ok, false);
    assert.equal(state("alice"), "confirmed", String(problem));
  }
  // Seerr's database hiccups: no account by number, but the list still has it.
  override = ({ route, user: actor }) => (route === "/auth/me" && actor ? REFUSED() : route === "/user/2" ? json({}, 404) : null);
  assert.notEqual((await request({ as: "alice" })).ok, true);
  assert.equal(state("alice"), "confirmed");
  // A changed key does not matter once it is saved, and refuses until then.
  override = null;
  key = "new-key-SECRET";
  assert.equal((await request({ as: "alice" })).code, "shared_unavailable");
  assert.equal(state("alice"), "confirmed");
  await saveShared({ apiKey: key });
  assert.equal((await request({ as: "alice" })).ok, true);
  users.delete(2);
  assert.equal((await request({ as: "alice" })).code, "unmatched");
  assert.deepEqual([state("alice"), state("bob")], ["broken", "confirmed"]);
});
const inUserAccess = async (name) => { const saved = override; override = null; const { account, connection } = await access({ as: name }); override = saved; return { account, connection }; };

test("a new Seerr address stops the old matches at once", async () => {
  await match("alice", 2);
  const page = await inUserAccess("alice");
  await saveShared({ baseUrl: OWN, apiKey: "other" });
  sent = [];
  assert.equal((await call("seerr/request", { as: "alice", method: "POST", body: { mediaType: "movie", mediaId: 42, ...page } })).body.code, "stale_page");
  assert.equal((await access({ as: "alice" })).mode, "unmatched");
  assert.deepEqual(sent, []);
  assert.equal((await call("users/seerr")).body.users.find(({ name }) => name === "alice").addressChanged, true);
  assert.equal((await match("alice", 2)).code, "SEERR_CHANGED", "the list on screen was of the old Seerr");
});

test("only the install administrator matches, one to one, and never to user 1", async () => {
  tenancy.setUserAdministrator({ name: "carol", administrator: true });
  for (const who of [{ as: "carol" }, { as: "carol", open: "admin" }, { as: "alice" }]) {
    for (const method of ["GET", "POST"]) assert.ok([401, 403].includes((await call("users/seerr", { ...who, method, body: { name: "carol", seerrUserId: 2, server: SHARED } })).statusCode), JSON.stringify(who));
  }
  for (const id of [1, 0, -2, "2", 2.5]) assert.equal((await match("alice", id)).code, "INVALID_ACCOUNT", String(id));
  assert.equal((await match("alice", 99)).code, "not_found");
  assert.equal((await match("admin", 2)).code, "NO_SUCH_USER");
  assert.equal((await match("alice", 2)).ok, true);
  assert.equal((await match("bob", 2)).code, "ACCOUNT_TAKEN");
  assert.equal((await match("alice", 3)).ok, true, "moving a match frees the account");
  assert.equal((await match("bob", 2)).ok, true);
  assert.throws(() => adminDb.prepare("UPDATE seerr_matches SET seerr_user_id=1").run(), /CHECK/);
  const { accounts } = (await call("users/seerr")).body;
  assert.deepEqual(accounts.map(({ id }) => id), [2, 3, 4]);
});

test("a match is suggested only for the same media server account", async () => {
  for (let id = 5; id <= 250; id += 1) users.set(id, user(id));
  users.set(250, user(250, { userType: 3, jellyfinUserId: "ABCD1234" }));
  users.set(249, user(249, { username: "bob" }));
  const suggestion = async (name) => { const row = (await call("users/seerr")).body.users.find((entry) => entry.name === name); return [row.state, row.account?.id]; };
  const link = (name, serverId, remoteUserId, provider = "jellyfin") => addLink(name, { provider, serverId, remoteUserId, remoteUsername: name });
  link("alice", "aaaabbbb", "abcd-1234");
  assert.deepEqual(await suggestion("alice"), ["suggested", 250], "found on the third page, whatever the dashes and letter case");
  assert.deepEqual(await suggestion("bob"), ["none", undefined], "a name is not enough");
  assert.equal((await access({ as: "alice" })).mode, "unmatched", "a suggestion is not a match");
  users.set(248, user(248, { userType: 3, jellyfinUserId: "abcd1234" }));
  assert.deepEqual(await suggestion("alice"), ["none", undefined], "two candidates");
  users.set(248, user(248, { userType: 4, jellyfinUserId: "abcd1234" }));
  assert.deepEqual(await suggestion("alice"), ["suggested", 250], "an Emby account is not a Jellyfin one");
  link("bob", "another-server", "abcd1234");
  assert.deepEqual(await suggestion("bob"), ["none", undefined], "another server");
  // A server a user signed in to can claim any ID, so it counts only at an address the administrator uses.
  const signIn = (baseUrl) => saveMediaConnection({ provider: "jellyfin", baseUrl, serverId: "aaaabbbb", serverName: "J", authDeviceId: getOrCreateAuthDevice("jellyfin").id, remoteUserId: "c0de", remoteUsername: "carol", authKind: "jellyfin_quick_connect", credential: "x" });
  users.set(247, user(247, { userType: 3, jellyfinUserId: "c0de" }));
  await inUser("carol", () => signIn("http://10.0.0.99:8096"));
  assert.deepEqual(await suggestion("carol"), ["none", undefined], "a server of the user's own");
  await runAsAdmin(() => saveMediaConfig({ jellyfin: { baseUrl: "http://10.0.0.99:8096", apiKey: "x", userId: "admin" } }));
  assert.deepEqual(await suggestion("carol"), ["suggested", 247]);
  await match("bob", 250);
  assert.deepEqual(await suggestion("alice"), ["none", undefined], "already somebody else's");
});

test("a list that changes while it is read counts as no list", async () => {
  await match("alice", 2);
  for (let id = 5; id <= 150; id += 1) users.set(id, user(id));
  users.delete(2);
  let pages = 0;
  override = ({ route }) => { if (route === "/user" && (pages += 1) === 2) users.set(500, user(500)); };
  const list = (await call("users/seerr")).body;
  assert.match(list.listError, /could not be read in full/);
  assert.equal(list.users.find(({ name }) => name === "alice").state, "confirmed");
  override = null;
  assert.equal((await call("users/seerr")).body.users.find(({ name }) => name === "alice").state, "broken");
});

test("4K and retry follow the matched account's own permissions", async () => {
  await match("alice", 2);
  const rights = async (permissions) => { users.set(2, user(2, { permissions })); await match("alice", 2); return (await call("seerr/status", { as: "alice" })).body.capabilities; };
  assert.deepEqual(await rights(32), { movie4k: false, tv4k: false });
  assert.deepEqual(await rights(32 | 2048), { movie4k: true, tv4k: false });
  assert.deepEqual(await rights(32 | 4096), { movie4k: false, tv4k: true });
  assert.deepEqual(await rights(1024), { movie4k: true, tv4k: true });
  assert.deepEqual(await rights(2), { movie4k: true, tv4k: true });

  requests.push({ id: 1, status: 4, is4k: false, media: { tmdbId: 42 }, requestedBy: users.get(3) });
  const retry = async () => { const page = await access({ as: "alice" }); sent = []; return (await call("seerr/retry", { as: "alice", method: "POST", body: { mediaType: "movie", mediaId: 42, account: page.account, connection: page.connection } })).body; };
  await rights(32);
  assert.deepEqual([(await status({ as: "alice" })).requestState, (await status({ as: "alice" })).canRetry], ["other", false]);
  assert.equal((await retry()).code, "no_permission");
  assert.deepEqual(writes(), []);
  await rights(16);
  assert.equal((await status({ as: "alice" })).canRetry, true);
  assert.equal((await retry()).ok, true);
  assert.deepEqual(writes().map(({ route, user: actor }) => [route, actor]), [["/request/1/retry", "2"]]);

  // An API key has no page, so its calls follow a match that changes between two retries.
  for (const [index, id] of [1, 2].entries()) requests[index] = { id, status: 4, is4k: false, media: { tmdbId: 42 }, requestedBy: users.get(2) };
  users.set(3, user(3, { permissions: 16 }));
  override = ({ route }) => { if (route === "/request/1/retry") matches.saveSeerrMatch(accountId("alice"), SHARED, readSeerrAccount(users.get(3))); };
  sent = [];
  assert.equal((await call("seerr/retry", { apiKey: inUser("alice", () => AUTH.apiKey), open: "alice", method: "POST", body: { mediaType: "movie", mediaId: 42 } })).body.retried, 2);
  assert.deepEqual(writes().map(({ user: actor }) => actor), ["2", "3"]);
});

test("statuses are kept apart per account and match, and a request is seen by everyone at once", async () => {
  await match("alice", 2);
  await match("bob", 3);
  assert.equal((await status({ as: "bob" })).requestState, "");
  assert.equal((await request({ as: "alice" })).ok, true);
  assert.equal((await status({ as: "alice" })).requestState, "pending");
  assert.equal((await status({ as: "bob" })).requestState, "other", "Bob's remembered answer is not used");
  assert.equal((await status({ as: ADMIN })).requestState, "other");
  // Alice becomes another Seerr account: what was hers there is somebody else's now.
  await match("alice", 4);
  assert.equal((await status({ as: "alice" })).requestState, "other");
});

test("an answer that was on its way when somebody else requested is not remembered", async () => {
  await match("alice", 2);
  await match("bob", 3);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  override = ({ route, user: actor }) => (route === "/movie/42" && actor === "3" ? held.then(() => json({ id: 42, mediaInfo: { requests: [] } })) : null);
  const late = status({ as: "bob" });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal((await request({ as: "alice" })).ok, true);
  override = null;
  release();
  assert.equal((await late).requestState, "");
  assert.equal((await status({ as: "bob" })).requestState, "other");
});

test("a non-admin never sees the shared address, key or an email address", async () => {
  await match("alice", 2);
  requests.push({ id: 1, status: 1, is4k: false, media: { tmdbId: 42 }, requestedBy: users.get(3) });
  // `call` checks every answer and its headers.
  for (const route of ["config", "setup/status", "seerr/status"]) assert.equal((await call(route, { as: "alice" })).statusCode, 200, route);
  assert.equal((await status({ as: "alice" })).seerrUrl, undefined);
  assert.equal((await status({ as: ADMIN, open: "alice" })).seerrUrl, undefined);
  for (const failure of [() => { throw new Error(`connect ECONNREFUSED ${SHARED}`); }, () => json({ message: SHARED_KEY }, 500), () => json({}, 401)]) {
    override = failure;
    const seen = await status({ as: "alice" }, 43);
    assert.deepEqual([seen.seerrReachable, seen.seerrCode], [false, "shared_unavailable"]);
    assert.equal((await call("seerr/status", { as: "alice" })).body.code, "shared_unavailable");
  }
  const list = JSON.stringify((await call("users/seerr")).body);
  assert.doesNotMatch(list, /@example|SECRET/);
  users.set(4, user(4, { username: "somebody@example.com", plexUsername: null }));
  override = null;
  assert.equal((await call("users/seerr")).body.accounts.at(-1).name, "User 4");
});

test("renaming keeps a match, and removing a user deletes it with their own key", async () => {
  tenancy.addUserAccount({ name: "dave", password: "a-long-password" });
  assert.equal((await match("dave", 2)).ok, true);
  const manage = (body) => call("users/manage", { method: "POST", body });
  assert.equal((await manage({ action: "rename", name: "dave", newName: "david" })).statusCode, 200);
  assert.equal((await access({ as: "david" })).mode, "shared");
  await inUser("david", () => saveMediaConfig({ seerr: { baseUrl: OWN, apiKey: "davids-own", disabled: false } }));
  const oldId = accountId("david");
  assert.equal((await manage({ action: "remove", name: "david", deleteData: false })).statusCode, 200);
  assert.equal(matches.findSeerrMatch(oldId), null);
  assert.ok(fs.existsSync(path.join(dataDir, "users", "david")), "the folder is kept");
  tenancy.addUserAccount({ name: "david", password: "a-long-password" });
  assert.deepEqual((({ baseUrl, apiKey }) => [baseUrl, apiKey])((await inUser("david", () => loadMediaConfig())).seerr), ["", ""]);
  assert.equal((await access({ as: "david" })).mode, "unmatched");
  await manage({ action: "remove", name: "david", deleteData: true });
});

test("matches are in a full backup only, and only the install administrator's restore writes them", async () => {
  await match("alice", 2);
  await match("bob", 3);
  const backup = runAsAdmin(() => getFullBackup("test"));
  const saved = structuredClone(backup.collections.seerrMatches);
  assert.equal(saved.length, 2);
  assert.ok(!BROWSER_BACKUP_COLLECTIONS.includes("seerrMatches"));
  assert.deepEqual(inUser("alice", () => getFullBackup("test").collections.seerrMatches), []);
  assert.equal((await call("backup/export", { query: { collection: "seerrMatches" } })).statusCode, 400);
  const refused = await call("backup/import", { method: "POST", body: { format: BACKUP_FORMAT, version: 1, collection: "seerrMatches", documents: saved, reset: true } });
  assert.deepEqual([refused.statusCode, matches.listSeerrMatches().length], [400, 2]);
  assert.throws(() => importCollectionBatch("seerrMatches", saved, { reset: true }), /full backup/);

  const file = path.join(dataDir, "matches.json");
  const document = (id, data) => ({ id, data: { ...saved[0].data, ...data } });
  const restore = async (options, extra = {}) => {
    fs.writeFileSync(file, JSON.stringify({ ...backup, ...extra, collections: { seerrMatches: [...saved, document("gone", { seerr_user_id: 4 }), document(accountId("carol"), { seerr_user_id: 1 })], loopKeys: [] } }));
    const job = await runAsAdmin(() => runPlektRestore({ filePath: file, ...options }));
    assert.equal(job.status, "complete", job.error);
    return matches.listSeerrMatches().map((entry) => entry.seerrUserId).sort();
  };
  const before = matches.findSeerrMatch(accountId("alice")).revision;
  adminDb.exec("DELETE FROM seerr_matches");
  assert.deepEqual(await restore({}), [], "a Make admin user's restore leaves them out");
  assert.deepEqual(await restore({ seerrMatches: true }, { portable: true }), [], "and so does a browser export");
  assert.deepEqual(await restore({ seerrMatches: true }), [2, 3], "users who are gone and user 1 are dropped");
  // Proved again before it is used.
  assert.notEqual(matches.findSeerrMatch(accountId("alice")).revision, before);
  users.set(2, user(2, { createdAt: "2026-10-10T00:00:00.000Z" }));
  assert.equal((await request({ as: "alice" })).code, "unmatched");
  assert.deepEqual(writes(), []);
});
