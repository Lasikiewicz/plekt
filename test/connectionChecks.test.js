// Connecting, checking and disconnecting (setup test bugs 75, 77, 78, 79, 88).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "45".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
for (const name of Object.keys(process.env)) if (/^(PLEX|EMBY|JELLYFIN|TMDB|OMDB|YOUTUBE)_/.test(name)) delete process.env[name];
makeTempDataDir("plekt-connection-checks-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { addUserAccount } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { dispatch } = await import("../server/src/index.js");
const { loadMediaConfig, saveConnectionLibraryMonitoring, saveMediaConfig, saveSharedProviderKeys } = await import("../server/src/utils/configStore.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { describeNetworkFailure, runConnectionCheck, __setInContainerForTest } = await import("../server/src/utils/connectionChecks.js");
const { recordConnectionCheck } = await import("../server/src/utils/connectionCheckStore.js");
const { migrationReview } = await import("../server/src/utils/migrationReview.js");
const { listEffectiveServerConnections } = await import("../server/src/utils/connectionConfig.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");
const { listConfiguredConnections } = await import("../public/modules/server-disambiguation.js");

let SESSION_COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { SESSION_COOKIE = name; } }, "probe");
addUserAccount({ name: "bob", password: "bob-password-123" });
const cookies = { admin: () => auth.signSession(AUTH.username, { role: "admin" }), bob: () => auth.signSession("bob", { role: "user" }) };

async function api(method, path, body, { as = "admin" } = {}) {
  const cookie = cookies[as]();
  const headers = { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin" };
  const req = {
    method, url: `/api/${path}`, originalUrl: `/api/${path}`, path: `/api/${path}`, params: { path }, query: {}, body: body || {}, headers,
    cookies: { [SESSION_COOKIE]: cookie }, protocol: "http", ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" },
    get(name) { return headers[String(name).toLowerCase()]; },
  };
  const res = {
    statusCode: 200, headers: {},
    status(code) { this.statusCode = code; return this; },
    set() { return this; }, setHeader() { return this; }, cookie() { return this; },
    send(value) { this.body = value ? JSON.parse(value) : null; return this; },
    end() { return this; },
  };
  try {
    // index.js picks the user's own database before it routes the request.
    const tenant = as === "admin" ? null : auth.resolveSessionTenantContext(req);
    await (tenant ? runWithUserContext(tenant, () => dispatch(req, res, path)) : dispatch(req, res, path));
  } catch (error) {
    // The same rule index.js applies: only a 4xx keeps its message.
    res.statusCode = Number(error.status) || 500;
    res.body = { error: res.statusCode < 500 ? error.message : "API route failed" };
  }
  return { status: res.statusCode, body: res.body };
}

const KEYS = { plex: "good-plex", emby: "good-emby", jellyfin: "good-jelly", seerr: "good-seerr", tautulli: "good-taut", tmdb: "good-tmdb", omdb: "good-omdb", youtube: "good-yt" };
const HOSTS = { plex: "http://10.0.0.1:32400", emby: "http://10.0.0.2:8096", jellyfin: "http://10.0.0.3:8096", seerr: "http://10.0.0.4:5055", tautulli: "http://10.0.0.5:8181" };
const DEAD = "http://10.0.0.99:8096";
const reply = (body, status = 200) => Response.json(body, { status });
let calls = [];

// One fake of every service. The key is echoed in every refusal, as a careless server would.
function fakeFetch(input, init = {}) {
  const url = new URL(String(input));
  const headers = new Headers(init.headers || {});
  calls.push({ url: String(url), headers });
  const at = (service) => url.origin === HOSTS[service];
  const refuse = (key, status = 401) => new Response(`<h1>denied ${key}</h1>`, { status });
  if (url.origin === DEAD) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  if (at("plex")) {
    if (url.pathname === "/identity") return reply({ MediaContainer: { machineIdentifier: "plex-1" } });
    if (url.pathname === "/library/sections") return headers.get("x-plex-token") === KEYS.plex ? reply({ MediaContainer: { size: 0 } }) : refuse(headers.get("x-plex-token"));
  }
  for (const type of ["emby", "jellyfin"]) {
    if (!at(type)) continue;
    if (url.pathname === "/System/Info/Public") return reply({ Id: `${type}-1`, Version: "10", ServerName: type, ...(type === "jellyfin" ? { ProductName: "Jellyfin Server" } : {}) });
    // A key that belongs to an ordinary user is refused here, but still works for that user.
    if (url.pathname === "/System/Info") return refuse("admin only", 403);
    const key = type === "emby" ? headers.get("x-emby-token") : String(headers.get("authorization")).match(/Token="([^"]+)"/)?.[1];
    if (url.pathname.startsWith("/Users/")) {
      if (key !== KEYS[type]) return refuse(key);
      return url.pathname === "/Users/user-1" ? reply({ Id: "user-1", Name: "Sam" }) : refuse("no user", 404);
    }
  }
  if (at("seerr")) {
    if (url.pathname === "/api/v1/status") return reply({ version: "2.0.0" });
    if (headers.get("x-api-key") !== KEYS.seerr) return refuse(headers.get("x-api-key"), 403);
    if (url.pathname === "/api/v1/auth/me") return reply({ id: 1, displayName: "Owner" });
    return reply([{ is4k: url.pathname.endsWith("radarr") }]);
  }
  if (at("tautulli")) {
    if (url.searchParams.get("apikey") !== KEYS.tautulli) return reply({ response: { result: "error", message: "Invalid apikey", data: {} } }, 400);
    return reply({ response: { result: "success", data: url.searchParams.get("cmd") === "get_server_info" ? { pms_identifier: "p", pms_version: "1" } : [] } });
  }
  if (url.hostname === "api.themoviedb.org") return url.searchParams.get("api_key") === KEYS.tmdb ? reply({ images: {} }) : refuse(url.searchParams.get("api_key"));
  if (url.hostname === "www.omdbapi.com") {
    if (url.searchParams.get("apikey") === "limited") return reply({ Response: "False", Error: "Request limit reached!" }, 401);
    return url.searchParams.get("apikey") === KEYS.omdb ? reply({ Response: "True" }) : reply({ Response: "False", Error: "Invalid API key!" }, 401);
  }
  if (url.hostname === "www.googleapis.com") return headers.get("x-goog-api-key") === KEYS.youtube ? reply({ items: [] }) : reply({ error: { errors: [{ reason: "badRequest" }], message: `bad ${headers.get("x-goog-api-key")}` } }, 400);
  return new Response("<html>a page</html>", { status: 200 });
}

const realFetch = globalThis.fetch;
test.beforeEach(() => {
  calls = [];
  globalThis.fetch = async (...args) => fakeFetch(...args);
  db.prepare("DELETE FROM settings WHERE id IN ('mediaConfig', 'connectionChecks')").run();
  db.prepare("DELETE FROM media_connections").run();
  saveSharedProviderKeys({}, 0);
});
test.after(() => { globalThis.fetch = realFetch; });

const withUser = (type) => (["emby", "jellyfin"].includes(type) ? { userId: "user-1" } : {});
const testBody = (type, patch = {}) => ({ type, url: HOSTS[type] || "", token: KEYS[type], ...withUser(type), ...patch });

test("every service: right details pass and a wrong key is refused without repeating it", async () => {
  for (const type of Object.keys(KEYS)) {
    const good = await api("POST", "test-connection", testBody(type));
    assert.equal(good.body.ok, true, `${type}: ${JSON.stringify(good.body)}`);
    const bad = await api("POST", "test-connection", testBody(type, { token: "WRONG-KEY-123" }));
    assert.equal(bad.status, 200, type);
    assert.deepEqual([bad.body.ok, bad.body.code], [false, "refused"], type);
    assert.match(bad.body.error, /refused the key/, type);
    assert.doesNotMatch(JSON.stringify(bad.body), /WRONG-KEY-123|denied/, type);
  }
});

test("every server type: wrong product, unreachable, invalid address and blank details", async () => {
  for (const type of Object.keys(HOSTS)) {
    for (const [other, url] of [...Object.entries(HOSTS), ["page", "http://10.0.0.50"]]) {
      if (other === type) continue;
      const res = await api("POST", "test-connection", testBody(type, { url }));
      assert.deepEqual([res.body.ok, res.body.code], [false, "wrong_product"], `${type} at ${other}`);
    }
    const dead = await api("POST", "test-connection", testBody(type, { url: DEAD }));
    assert.deepEqual([dead.status, dead.body.code], [200, "unreachable"], type);
    assert.match(dead.body.error, /could not reach .*connection refused/, type);
    for (const url of ["not an address", "ftp://10.0.0.1", "http://me:pw@10.0.0.1"]) {
      const invalid = await api("POST", "test-connection", testBody(type, { url }));
      assert.deepEqual([invalid.body.ok, invalid.body.code], [false, "invalid_address"], `${type} ${url}`);
    }
    const blank = await api("POST", "test-connection", testBody(type, { token: "" }));
    assert.equal(blank.status, 400, type);
  }
  for (const type of ["tmdb", "omdb", "youtube"]) {
    assert.deepEqual((await api("POST", "test-connection", testBody(type, { token: "" }))).body.code, "missing", type);
  }
});

test("a token is not sent to an address that is not Plex", async () => {
  await api("POST", "test-connection", testBody("plex", { url: "http://10.0.0.50" }));
  assert.ok(calls.length);
  assert.ok(calls.every((call) => !call.headers.has("x-plex-token")));
});

test("Emby and Jellyfin: a key that is not an administrator's passes, a wrong or missing user does not", async () => {
  for (const type of ["emby", "jellyfin"]) {
    assert.equal((await api("POST", "test-connection", testBody(type))).body.ok, true);
    assert.ok(!calls.some((call) => call.url.endsWith("/System/Info")), "never asks for the administrator page");
    assert.equal((await api("POST", "test-connection", testBody(type, { userId: "nobody" }))).body.code, "unknown_user");
    const old = await api("POST", "test-connection", testBody(type, { userId: undefined }));
    assert.equal(old.status, 400);
    assert.match(old.body.error, /user ID/);
  }
});

test("an OMDb key that is out of requests is not called wrong", async () => {
  assert.equal((await api("POST", "test-connection", testBody("omdb", { token: "limited" }))).body.code, "rate_limited");
});

test("timeouts and localhost inside Docker are explained", () => {
  const down = Object.assign(new Error("Upstream request failed (connection refused)"), { code: "UPSTREAM_REQUEST_FAILED" });
  __setInContainerForTest(true);
  assert.equal(describeNetworkFailure(createUpstreamTimeoutError(5), "Emby", "http://10.0.0.1").code, "timed_out");
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.match(describeNetworkFailure(down, "Emby", `http://${host}:8096`).error, /means the Plekt container/);
  assert.doesNotMatch(describeNetworkFailure(down, "Emby", "http://10.0.0.1").error, /container/);
  __setInContainerForTest(false);
  assert.doesNotMatch(describeNetworkFailure(down, "Emby", "http://localhost").error, /container/);
  __setInContainerForTest(null);
});

test("signing in to a server that is not there says so", async () => {
  for (const path of ["emby/login", "jellyfin/login", "jellyfin/quick-connect/start"]) {
    const res = await api("POST", `media-auth/${path}`, { baseUrl: DEAD, username: "sam", password: "pw" });
    assert.ok(res.status >= 400 && res.status < 500, `${path} ${res.status}`);
    assert.match(res.body.error, /could not reach/, path);
  }
  const silo = await api("POST", "test-connection", { type: "silo", url: DEAD, token: "k" });
  assert.deepEqual([silo.status, silo.body.ok, silo.body.code], [200, false, "unreachable"]);
});

test("added users can check their own services, not the shared metadata keys", async () => {
  for (const type of ["seerr", "tautulli", "emby"]) {
    assert.equal((await api("POST", "test-connection", testBody(type), { as: "bob" })).body.ok, true, type);
  }
  for (const type of ["tmdb", "omdb", "youtube"]) {
    assert.equal((await api("POST", "test-connection", testBody(type), { as: "bob" })).status, 403, type);
    assert.equal((await api("POST", "config", { [type]: { apiKey: "x" }, connectionCheck: "save_anyway" }, { as: "bob" })).status, 403, type);
  }
  assert.equal(calls.filter((call) => /themoviedb|omdbapi|googleapis/.test(call.url)).length, 0);
  assert.equal((await api("POST", "config", { seerr: { baseUrl: HOSTS.seerr, apiKey: KEYS.seerr }, connectionCheck: "required" }, { as: "bob" })).body.ok, true);
});

const sections = (key = null) => ({
  plex: { baseUrl: HOSTS.plex, token: key || KEYS.plex, username: "sam", authMode: "manual" },
  emby: { baseUrl: HOSTS.emby, apiKey: key || KEYS.emby, userId: "user-1", authMode: "manual" },
  jellyfin: { baseUrl: HOSTS.jellyfin, apiKey: key || KEYS.jellyfin, userId: "user-1", authMode: "manual" },
  seerr: { baseUrl: HOSTS.seerr, apiKey: key || KEYS.seerr },
  tautulli: { baseUrl: HOSTS.tautulli, apiKey: key || KEYS.tautulli },
  tmdb: { apiKey: key || KEYS.tmdb }, omdb: { apiKey: key || KEYS.omdb }, youtube: { apiKey: key || KEYS.youtube },
});
const publicConfig = async () => (await api("GET", "config")).body.config;

test("failing details are saved only with Save anyway, then show as failed until a check passes", async () => {
  for (const [section, values] of Object.entries(sections("BAD-KEY-456"))) {
    const refused = await api("POST", "config", { [section]: values, connectionCheck: "required" });
    assert.deepEqual([refused.status, refused.body.ok, refused.body.saved, refused.body.check?.code], [200, false, false, "refused"], section);
    assert.equal((await publicConfig())[section].configured, false, `${section} was not saved`);

    const saved = await api("POST", "config", { [section]: values, connectionCheck: "save_anyway" });
    assert.equal(saved.body.ok, true, section);
    assert.deepEqual([saved.body.config[section].configured, saved.body.config[section].check.ok], [true, false], section);
    assert.doesNotMatch(JSON.stringify(saved.body), /BAD-KEY-456/, section);

    const fixed = await api("POST", "config", { [section]: sections()[section], connectionCheck: "required" });
    assert.equal(fixed.body.config[section].check.ok, true, `${section} ${JSON.stringify(fixed.body.check)}`);
  }
});

test("testing the saved details updates their result, testing others does not", async () => {
  await saveMediaConfig({ seerr: { baseUrl: HOSTS.seerr, apiKey: KEYS.seerr } });
  assert.equal((await publicConfig()).seerr.check, undefined, "details from before the upgrade show no result");
  recordConnectionCheck("seerr", { baseUrl: HOSTS.seerr, apiKey: KEYS.seerr }, { ok: false, code: "unreachable", error: "x" });
  await api("POST", "test-connection", testBody("seerr", { token: "other" }));
  assert.equal((await publicConfig()).seerr.check.ok, false);
  await api("POST", "test-connection", { type: "seerr", url: HOSTS.seerr, token: "" });
  assert.equal((await publicConfig()).seerr.check.ok, true);
  await saveMediaConfig({ seerr: { baseUrl: "http://10.0.0.44:5055", apiKey: KEYS.seerr } });
  assert.equal((await publicConfig()).seerr.check, undefined, "changed details never keep an old result");
});

test("Test never saves", async () => {
  await api("POST", "test-connection", testBody("seerr"));
  await api("POST", "tautulli/test", { baseUrl: HOSTS.tautulli, apiKey: KEYS.tautulli });
  const config = await publicConfig();
  assert.equal(config.seerr.configured, false);
  assert.equal(config.tautulli.configured, false);
});

test("Save anyway does not skip the address, required field or saved key rules", async () => {
  const save = (body) => api("POST", "config", { ...body, connectionCheck: "save_anyway" });
  assert.equal((await save({ seerr: { baseUrl: "http://169.254.169.254", apiKey: "k" } })).status, 400);
  assert.equal((await save({ seerr: { baseUrl: "ftp://10.0.0.4", apiKey: "k" } })).status, 400);
  assert.equal((await save({ seerr: { baseUrl: HOSTS.seerr } })).body.code, "missing");
  assert.equal((await save({ tmdb: { apiKey: "" } })).body.code, "missing");
  assert.equal((await save({ emby: { ...sections().emby, userId: "" } })).status, 400);
  assert.equal((await save({ plex: { ...sections().plex, username: "" } })).status, 400);

  await saveMediaConfig(sections());
  calls = [];
  for (const section of ["plex", "emby", "jellyfin", "seerr", "tautulli"]) {
    const moved = { ...sections()[section], baseUrl: "http://10.0.0.77:1234", token: "", apiKey: "" };
    assert.equal((await save({ [section]: moved })).status, 400, `${section} save`);
    assert.equal((await api("POST", "test-connection", testBody(section, { url: "http://10.0.0.77:1234", token: "" }))).status, 400, `${section} test`);
  }
  assert.equal((await api("POST", "tautulli/test", { baseUrl: "http://10.0.0.77:1234" })).status, 400);
  assert.deepEqual(calls, [], "no saved key went anywhere");
});

test("a saved Seerr can still be cleared, and a disabled one is not checked", async () => {
  await saveMediaConfig(sections());
  assert.equal((await api("POST", "config", { seerr: { baseUrl: HOSTS.seerr, disabled: true }, connectionCheck: "required" })).body.ok, true);
  assert.equal((await api("POST", "config", { seerr: { baseUrl: "", disabled: false }, connectionCheck: "required" })).body.ok, true);
  assert.deepEqual(calls, []);
});

test("other API callers save as before, unchecked", async () => {
  const saved = await api("POST", "config", { seerr: { baseUrl: DEAD, apiKey: "k" } });
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.config.seerr.check, undefined);
  assert.deepEqual(calls.filter((call) => call.url.startsWith(DEAD) && call.url.includes("/api/v1/status")), []);
});

test("a manual server that failed its check cannot be a first-sync target", async () => {
  const reason = async () => migrationReview(await loadMediaConfig(), []).targets.find((target) => target.connectionId === "legacy:emby").reason;
  await saveMediaConfig({ emby: sections().emby });
  saveConnectionLibraryMonitoring("legacy:emby", { serverId: "emby-1", selectedIds: ["1"] });
  assert.equal(await reason(), "", "never checked, from before the upgrade");
  recordConnectionCheck("emby", sections().emby, { ok: false, code: "refused", error: "x" });
  assert.match(await reason(), /connection check failed/);
  await api("POST", "test-connection", { type: "emby" });
  assert.equal(await reason(), "", "a later successful check clears it");
});

function saveAccount(id, provider = "emby") {
  return saveMediaConnection({
    provider, baseUrl: `http://10.0.1.${id}:8096`, serverId: `${provider}-acc-${id}`, serverName: `Account ${id}`,
    authDeviceId: getOrCreateAuthDevice(provider, { deviceName: "Plekt" }).id, remoteUserId: `u${id}`, remoteUsername: `user${id}`,
    authKind: `${provider}_user`, credential: `acc-key-${id}`, lastValidatedAt: Date.now(),
  });
}
const effectiveIds = async () => listEffectiveServerConnections(await loadMediaConfig()).map((conn) => conn.connectionId).sort();
const shownIds = async () => listConfiguredConnections(await publicConfig()).map((conn) => conn.connectionId).sort();

test("disconnecting a manual server leaves the accounts, and an account leaves everything else", async () => {
  for (const provider of ["emby", "jellyfin"]) {
    db.prepare("DELETE FROM media_connections").run();
    const [one, two] = [saveAccount(1, provider), saveAccount(2, provider)];
    await saveMediaConfig({ [provider]: sections()[provider] });
    const manual = `legacy:${provider}`;
    assert.deepEqual(await effectiveIds(), [one.id, two.id, manual].sort());
    assert.deepEqual(await shownIds(), [one.id, two.id, manual].sort(), "all three have a card");

    calls = [];
    const res = await api("DELETE", `media-connections/${encodeURIComponent(manual)}`);
    assert.deepEqual([res.status, res.body.ok, res.body.removed], [200, true, true]);
    assert.deepEqual(calls, [], "no remote sign-out");
    assert.deepEqual(await effectiveIds(), [one.id, two.id].sort());
    assert.doesNotMatch(db.prepare("SELECT data FROM settings WHERE id = 'mediaConfig'").get().data, new RegExp(KEYS[provider]));

    await saveMediaConfig({ [provider]: sections()[provider] });
    assert.equal((await api("DELETE", `media-connections/${one.id}`)).body.removed, true);
    assert.deepEqual(await effectiveIds(), [two.id, manual].sort());
    await api("DELETE", `media-connections/${encodeURIComponent(manual)}`);
  }
});

test("a manual server keeps its card after its libraries are chosen, or beside another server", async () => {
  await saveMediaConfig({ emby: sections().emby });
  assert.deepEqual(await shownIds(), ["legacy:emby"]);
  saveConnectionLibraryMonitoring("legacy:emby", { serverId: "emby-1", selectedIds: ["1"] });
  assert.deepEqual(await shownIds(), ["legacy:emby"]);
  const other = saveAccount(3, "jellyfin");
  assert.deepEqual(await shownIds(), [other.id, "legacy:emby"].sort());
  const config = await publicConfig();
  assert.doesNotMatch(JSON.stringify(config), new RegExp(`${KEYS.emby}|acc-key-3`));

  await api("DELETE", "media-connections/legacy%3Aemby");
  assert.deepEqual(await shownIds(), [other.id]);
  assert.deepEqual((await loadMediaConfig()).libraryMonitoring.emby.selectedIds, [], "its libraries do not pass to the next Emby");
});

test("removing nothing is a failure, for manual servers and accounts", async () => {
  assert.deepEqual((({ status, body }) => [status, body.removed])(await api("DELETE", "media-connections/legacy%3Aemby")), [404, false]);
  const account = saveAccount(4);
  assert.equal((await api("DELETE", `media-connections/${account.id}`)).status, 200);
  assert.equal((await api("DELETE", `media-connections/${account.id}`)).status, 404);
  for (const provider of ["plex", "emby", "jellyfin", "silo"]) assert.equal((await api("DELETE", `media-connections/${provider}`)).status, 404, provider);
});

test("details from environment variables cannot be disconnected, and it says so", async (t) => {
  Object.assign(process.env, { EMBY_URL: HOSTS.emby, EMBY_API_KEY: KEYS.emby, EMBY_USER_ID: "user-1" });
  t.after(() => { for (const name of ["EMBY_URL", "EMBY_API_KEY", "EMBY_USER_ID"]) delete process.env[name]; });
  assert.deepEqual(await shownIds(), ["legacy:emby"]);
  const res = await api("DELETE", "media-connections/legacy%3Aemby");
  assert.deepEqual([res.status, res.body.code], [409, "SET_BY_ENVIRONMENT"]);
  assert.match(res.body.error, /environment variables/);
  assert.deepEqual(await effectiveIds(), ["legacy:emby"]);
});

test("a check never rejects, whatever the server answers", async () => {
  globalThis.fetch = async () => new Response("null", { status: 200 });
  for (const type of Object.keys(KEYS)) {
    const result = await runConnectionCheck(type, { baseUrl: HOSTS[type], key: KEYS[type], userId: "user-1" });
    assert.equal(typeof result.ok, "boolean", type);
  }
  globalThis.fetch = async () => new Response("boom", { status: 500 });
  for (const type of Object.keys(KEYS)) {
    const result = await runConnectionCheck(type, { baseUrl: HOSTS[type], key: KEYS[type], userId: "user-1" });
    assert.equal(result.code, "server_error", type);
  }
});
