import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "66".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
makeTempDataDir("plekt-step6-plex-shares-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { dispatch } = await import("../server/src/index.js");
const { loadMediaConfig, publicMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const {
  authoriseAuthFlow,
  createAuthFlow,
  disableMediaConnection,
  getPlexLegacyAuthDevice,
  listMediaConnections,
  saveMediaConnection,
} = await import("../server/src/utils/mediaConnectionRepo.js");
const { clearServerIdentityCache } = await import("../server/src/utils/librarySelection.js");
const { requestFingerprint } = await import("../server/src/routes/mediaAuth.js");
const {
  groupPlexShareServers,
  plexAccountConflict,
  plexAccountLayout,
} = await import("../server/src/utils/plexAccountLayout.js");

let SESSION_COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { SESSION_COOKIE = name; } }, "probe");
assert.ok(SESSION_COOKIE);
const adminCookie = () => auth.signSession(AUTH.username, { role: "admin" });

function makeReq({ method = "GET", path = "", body = null, cookie = null } = {}) {
  const headers = { host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
  const url = `/api/${path.replace(/^\/+/, "")}`;
  return {
    method, path: url, originalUrl: url, url, query: {}, body, headers,
    cookies: cookie ? { [SESSION_COOKIE]: cookie } : {},
    ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" },
    get(name) { return headers[String(name).toLowerCase()] || ""; },
  };
}

function makeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.send = (text) => { res.body = text ? JSON.parse(text) : null; return res; };
  return res;
}

async function callDispatch(options) {
  const req = makeReq(options);
  const res = makeRes();
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  return res;
}

test.after(() => { db.close(); });

const RESOURCES = [
  { product: "Plex Media Server", provides: "server", clientIdentifier: "main-srv", name: "Home Plex", owned: true, accessToken: "main-token", connections: [{ uri: "http://192.168.30.10:32400" }] },
  { product: "Plex Media Server", provides: "server", clientIdentifier: "lasikie-srv", name: "Lasikie", owned: false, sourceTitle: "Lasikie", accessToken: "lasikie-token", connections: [{ uri: "http://192.168.30.20:32400" }] },
  { product: "Plex Media Server", provides: "server", clientIdentifier: "nas-srv", name: "NAS Plex", owned: true, accessToken: "nas-token", connections: [{ uri: "http://192.168.30.30:32400" }] },
  { product: "Plex Web", provides: "client", clientIdentifier: "web-client", name: "Browser" },
];

const SERVERS_BY_HOST = {
  "192.168.30.10:32400": { id: "main-srv", sections: [{ key: "1", title: "Movies", type: "movie" }] },
  "192.168.30.20:32400": { id: "lasikie-srv", sections: [{ key: "20", title: "Lasikie Movies", type: "movie" }, { key: "21", title: "Lasikie TV", type: "show" }, { key: "22", title: "Music", type: "artist" }] },
  "192.168.30.30:32400": { id: "nas-srv", sections: [{ key: "30", title: "NAS TV", type: "show" }] },
};

function stubPlexFetch(t, { accountId = "acct-1", username = "lasikplex", resources = RESOURCES } = {}) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(`${url.host}${url.pathname}`);
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return Response.json({ id: accountId, username });
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/resources") return Response.json(resources);
    const server = SERVERS_BY_HOST[url.host];
    if (server && url.pathname === "/identity") return Response.json({ MediaContainer: { machineIdentifier: server.id } });
    if (server && url.pathname === "/library/sections") return Response.json({ MediaContainer: { Directory: server.sections } });
    throw new Error(`Unexpected fetch: ${url}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; clearServerIdentityCache(); });
  return calls;
}

function connectMainServer() {
  const device = getPlexLegacyAuthDevice();
  return saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.30.10:32400",
    serverId: "main-srv",
    serverName: "Home Plex",
    authDeviceId: device.id,
    remoteUserId: "acct-1",
    remoteUsername: "lasikplex",
    authKind: "plex_legacy",
    credential: "acct-token-1",
    serverCredential: "main-token",
    serverOwned: true,
  });
}

function cleanupPlex(t) {
  t.after(() => {
    for (const conn of listMediaConnections({ provider: "plex" })) disableMediaConnection(conn.id);
  });
}

test("groupPlexShareServers lists every other server once, grouped per server, owned first", () => {
  const groups = groupPlexShareServers(
    [
      ...RESOURCES.filter((server) => server.provides === "server"),
      { clientIdentifier: "lasikie-srv", name: "Lasikie duplicate", owned: false },
      { clientIdentifier: "bob-srv", name: "Bob's Plex", owned: false, sourceTitle: "Bob" },
    ],
    { mainServerId: "main-srv", connections: [{ id: "c-bob", provider: "plex", serverId: "bob-srv", status: "connected" }] },
  );
  assert.deepEqual(groups.map((g) => g.machineIdentifier), ["nas-srv", "bob-srv", "lasikie-srv"]);
  const lasikie = groups.find((g) => g.machineIdentifier === "lasikie-srv");
  assert.equal(lasikie.heading, "Shared by Lasikie");
  assert.equal(lasikie.connected, false);
  assert.equal(groups.find((g) => g.machineIdentifier === "nas-srv").heading, "Your server NAS Plex");
  const bob = groups.find((g) => g.machineIdentifier === "bob-srv");
  assert.equal(bob.connected, true);
  assert.equal(bob.connectionId, "c-bob");
});

test("plexAccountLayout picks the owned server first, then the earliest connected, and leaves a second account alone", () => {
  const rows = [
    { id: "share-early", provider: "plex", remoteUserId: "acct-1", serverOwned: false, createdAt: 1, status: "connected" },
    { id: "owned-late", provider: "plex", remoteUserId: "acct-1", serverOwned: true, createdAt: 5, status: "connected" },
    { id: "owned-later", provider: "plex", remoteUserId: "acct-1", serverOwned: true, createdAt: 9, status: "connected" },
    { id: "other-account", provider: "plex", remoteUserId: "acct-2", serverOwned: true, createdAt: 20, status: "connected" },
    { id: "manual", provider: "plex", remoteUserId: "unverified:legacy", serverOwned: true, createdAt: 0, status: "connected" },
  ];
  const layout = plexAccountLayout(rows);
  assert.equal(layout.main.id, "owned-late");
  assert.deepEqual(layout.shares.map((c) => c.id), ["owned-later", "share-early"]);
  assert.deepEqual(layout.otherAccounts.map((c) => c.id), ["other-account"]);
  const shareOnly = plexAccountLayout(rows.filter((row) => row.id === "share-early"));
  assert.equal(shareOnly.main.id, "share-early", "a share-only account uses its chosen server as main");
  assert.equal(plexAccountConflict(rows, "acct-1"), null);
  assert.equal(plexAccountConflict(rows, "acct-2"), null, "older data with two accounts still re-authenticates either one");
  assert.equal(plexAccountConflict([], "acct-9"), null);
  assert.equal(plexAccountConflict(rows.slice(0, 3), "acct-9").connectedAccountId, "acct-1");
});

test("GET media-auth/plex/shares lists the account's other servers grouped per server with their libraries", async (t) => {
  stubPlexFetch(t);
  cleanupPlex(t);
  const main = connectMainServer();
  const res = await callDispatch({ method: "GET", path: "media-auth/plex/shares", cookie: adminCookie() });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.available, true);
  assert.equal(res.body.mainConnectionId, main.id);
  assert.deepEqual(res.body.servers.map((s) => s.machineIdentifier), ["nas-srv", "lasikie-srv"]);
  const lasikie = res.body.servers.find((s) => s.machineIdentifier === "lasikie-srv");
  assert.equal(lasikie.heading, "Shared by Lasikie");
  assert.equal(lasikie.connected, false);
  assert.deepEqual(lasikie.libraries.map((lib) => lib.id), ["20", "21"], "only video libraries are listed");
  assert.equal(JSON.stringify(res.body).includes("lasikie-token"), false, "server tokens never reach the browser");
});

test("ticking a share library creates exactly one connection, re-ticking reuses it, and unticking all keeps it connected", async (t) => {
  stubPlexFetch(t);
  cleanupPlex(t);
  const main = connectMainServer();
  const cookie = adminCookie();

  const first = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: ["20"] } });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.created, true);
  assert.deepEqual(first.body.saved.selectedIds, ["20"]);
  const shareId = first.body.connection.id;
  let plex = listMediaConnections({ provider: "plex", includeCredential: true });
  assert.equal(plex.length, 2);
  const share = plex.find((conn) => conn.id === shareId);
  assert.equal(share.serverId, "lasikie-srv");
  assert.equal(share.serverOwned, false);
  assert.equal(share.remoteUserId, "acct-1");
  assert.equal(share.serverCredential, "lasikie-token");

  const again = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: ["20", "21"] } });
  assert.equal(again.statusCode, 200, JSON.stringify(again.body));
  assert.equal(again.body.created, false);
  assert.equal(again.body.connection.id, shareId);
  assert.deepEqual(again.body.saved.selectedIds, ["20", "21"]);
  assert.equal(listMediaConnections({ provider: "plex" }).length, 2, "re-ticking does not duplicate the share");

  const publicConfig = publicMediaConfig(await loadMediaConfig());
  assert.equal(publicConfig.connections[main.id].plexRole, "main");
  assert.equal(publicConfig.connections[shareId].plexRole, "share");
  assert.equal(publicConfig.connections[shareId].plexMainConnectionId, main.id);
  assert.deepEqual(publicConfig.libraryMonitoring.connections[shareId].selectedIds, ["20", "21"]);

  const listed = await callDispatch({ method: "GET", path: "media-auth/plex/shares", cookie });
  const lasikie = listed.body.servers.find((s) => s.machineIdentifier === "lasikie-srv");
  assert.equal(lasikie.connected, true);
  assert.equal(lasikie.connectionId, shareId);

  const untick = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: [] } });
  assert.equal(untick.statusCode, 200, JSON.stringify(untick.body));
  assert.deepEqual(untick.body.saved.selectedIds, []);
  const viaMonitoring = await callDispatch({ method: "PUT", path: `library-monitoring/${shareId}`, cookie, body: { selectedIds: [], serverId: "lasikie-srv" } });
  assert.equal(viaMonitoring.statusCode, 200, JSON.stringify(viaMonitoring.body));
  plex = listMediaConnections({ provider: "plex" });
  assert.ok(plex.some((conn) => conn.id === shareId), "unticking every library keeps the share connected");
  const afterUntick = publicMediaConfig(await loadMediaConfig());
  assert.equal(afterUntick.libraryMonitoring.connections[shareId].hasSelectedLibraries, false);

  const mainAgain = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "main-srv", selectedIds: ["1"] } });
  assert.equal(mainAgain.statusCode, 400);
  const invalid = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "nas-srv", selectedIds: ["999"] } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(listMediaConnections({ provider: "plex" }).length, 2, "an invalid library selection creates no connection");
});

test("Plex sign-in with a different Plex account is rejected; the same account re-authenticates", async (t) => {
  cleanupPlex(t);
  connectMainServer();
  const cookie = adminCookie();
  const fp = requestFingerprint({ cookies: { [SESSION_COOKIE]: cookie } });
  const device = getPlexLegacyAuthDevice();
  const newFlow = (token) => {
    const flow = createAuthFlow({ provider: "plex", authDeviceId: device.id, remoteFlowId: `pin-${token}`, secret: `code-${token}`, flowKind: "plex_legacy_pin", adminSessionFingerprint: fp, expiresAt: Date.now() + 60_000 });
    assert.equal(authoriseAuthFlow(flow.id, fp, token), true);
    return flow;
  };

  await t.test("second account", async (st) => {
    stubPlexFetch(st, { accountId: "acct-2", username: "someoneelse" });
    const flow = newFlow("acct-token-2");
    const status = await callDispatch({ method: "GET", path: `media-auth/plex/${flow.id}`, cookie });
    assert.equal(status.statusCode, 409);
    assert.equal(status.body.code, "PLEX_ACCOUNT_MISMATCH");
    assert.match(status.body.error, /one Plex account per Plekt user/);
    assert.match(status.body.error, /lasikplex/);
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { machineIdentifiers: ["nas-srv"] } });
    assert.equal(post.statusCode, 409);
    assert.equal(post.body.code, "PLEX_ACCOUNT_MISMATCH");
    assert.equal(listMediaConnections({ provider: "plex" }).length, 1, "the rejected account adds no connection");
  });

  await t.test("same account", async (st) => {
    stubPlexFetch(st, { accountId: "acct-1", username: "lasikplex" });
    const flow = newFlow("acct-token-1b");
    const status = await callDispatch({ method: "GET", path: `media-auth/plex/${flow.id}`, cookie });
    assert.equal(status.statusCode, 200);
    assert.equal(status.body.status, "authorised");
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { machineIdentifiers: ["main-srv"] } });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    assert.equal(post.body.ok, true);
    const plex = listMediaConnections({ provider: "plex" });
    assert.equal(plex.length, 1);
    assert.equal(plex[0].serverId, "main-srv");
  });
});

function newAuthorisedFlow(cookie, token) {
  const fp = requestFingerprint({ cookies: { [SESSION_COOKIE]: cookie } });
  const device = getPlexLegacyAuthDevice();
  const flow = createAuthFlow({ provider: "plex", authDeviceId: device.id, remoteFlowId: `pin-${token}`, secret: `code-${token}`, flowKind: "plex_legacy_pin", adminSessionFingerprint: fp, expiresAt: Date.now() + 60_000 });
  assert.equal(authoriseAuthFlow(flow.id, fp, token), true);
  return flow;
}

const plexRowCount = () => db.prepare("SELECT COUNT(*) AS n FROM media_connections WHERE provider='plex'").get().n;
const storedPlexSection = () => JSON.parse(db.prepare("SELECT data FROM settings WHERE id = ?").get("mediaConfig")?.data || "{}").plex || {};

test("re-authenticating the same Plex account keeps connection ids, settings and selections, and refreshes share credentials", async (t) => {
  cleanupPlex(t);
  const cookie = adminCookie();
  const firstStub = (st) => stubPlexFetch(st);
  await t.test("setup", async (st) => {
    firstStub(st);
    const main = connectMainServer();
    const share = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: ["20"] } });
    assert.equal(share.statusCode, 200, JSON.stringify(share.body));
    const mainLibs = await callDispatch({ method: "PUT", path: `library-monitoring/${main.id}`, cookie, body: { selectedIds: ["1"], serverId: "main-srv" } });
    assert.equal(mainLibs.statusCode, 200, JSON.stringify(mainLibs.body));
    const settings = await callDispatch({ method: "POST", path: "config", cookie, body: { connections: { [main.id]: { provider: "plex", sync: { preset: "source_only" } } } } });
    assert.equal(settings.statusCode, 200, JSON.stringify(settings.body));
  });

  const before = listMediaConnections({ provider: "plex" });
  const mainId = before.find((conn) => conn.serverId === "main-srv").id;
  const shareId = before.find((conn) => conn.serverId === "lasikie-srv").id;
  const rowsBefore = plexRowCount();

  await t.test("re-auth", async (st) => {
    const refreshed = RESOURCES.map((server) => (server.clientIdentifier === "lasikie-srv" ? { ...server, accessToken: "lasikie-token-2" } : server.clientIdentifier === "main-srv" ? { ...server, accessToken: "main-token-2" } : server));
    stubPlexFetch(st, { resources: refreshed });
    const flow = newAuthorisedFlow(cookie, "acct-token-new");
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { machineIdentifiers: ["main-srv"] } });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    assert.equal(post.body.connection.id, mainId, "the connection is updated in place");
  });

  assert.equal(plexRowCount(), rowsBefore, "no new row is created and nothing is superseded");
  const after = listMediaConnections({ provider: "plex", includeCredential: true });
  assert.deepEqual(after.map((conn) => conn.id).sort(), [mainId, shareId].sort());
  const main = after.find((conn) => conn.id === mainId);
  const share = after.find((conn) => conn.id === shareId);
  assert.equal(main.status, "connected");
  assert.equal(main.credential, "acct-token-new");
  assert.equal(main.serverCredential, "main-token-2");
  assert.equal(share.credential, "acct-token-new", "a share not ticked in the picker gets the fresh account credential");
  assert.equal(share.serverCredential, "lasikie-token-2", "and the fresh per-server token");
  const config = publicMediaConfig(await loadMediaConfig());
  assert.deepEqual(config.libraryMonitoring.connections[mainId].selectedIds, ["1"]);
  assert.deepEqual(config.libraryMonitoring.connections[shareId].selectedIds, ["20"]);
  assert.equal(config.connections[mainId].sync.preset, "source_only");
  assert.equal(config.connections[shareId].plexRole, "share");
  assert.equal(storedPlexSection().connectionId, mainId, "the primary is unchanged");
});

test("a first Plex connect and a legacy manual upgrade still create fresh rows", async (t) => {
  cleanupPlex(t);
  const cookie = adminCookie();
  await t.test("first connect", async (st) => {
    stubPlexFetch(st);
    const before = plexRowCount();
    const flow = newAuthorisedFlow(cookie, "acct-token-first");
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { machineIdentifiers: ["main-srv"] } });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    assert.equal(plexRowCount(), before + 1);
    assert.equal(storedPlexSection().connectionId, post.body.connection.id);
    for (const conn of listMediaConnections({ provider: "plex" })) disableMediaConnection(conn.id);
  });
  await t.test("legacy upgrade", async (st) => {
    stubPlexFetch(st);
    await saveMediaConfig({ plex: { baseUrl: "http://192.168.30.10:32400", token: "manual-token", username: "lasikplex", authMode: "manual", disabled: false } });
    assert.equal(storedPlexSection().token, "manual-token");
    const before = plexRowCount();
    const flow = newAuthorisedFlow(cookie, "acct-token-upgrade");
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { machineIdentifiers: ["main-srv"] } });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    assert.equal(plexRowCount(), before + 2, "a disabled legacy row and a new account row");
    const legacyRow = db.prepare("SELECT status, remote_user_id FROM media_connections WHERE provider='plex' AND remote_user_id LIKE 'unverified:%' ORDER BY created_at DESC LIMIT 1").get();
    assert.equal(legacyRow.status, "disabled");
    const active = listMediaConnections({ provider: "plex" });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, post.body.connection.id);
    assert.equal(active[0].remoteUserId, "acct-1");
    const section = storedPlexSection();
    assert.equal(section.token, undefined, "the manual token is cleared");
    assert.equal(section.authMode, "account");
    assert.equal(section.connectionId, active[0].id);
  });
});

test("public library monitoring marks an enabled share as connected and keeps the main on the provider selection", async () => {
  const { monitoringConnectionsWithRows } = await import("../server/src/utils/connectionConfig.js");
  const { publicLibraryMonitoringConfig } = await import("../server/src/utils/librarySelection.js");
  const rows = [
    { id: "main", provider: "plex", baseUrl: "https://main.example", serverId: "srv-main", status: "connected" },
    { id: "share", provider: "plex", baseUrl: "https://share.example", serverId: "srv-share", status: "connected" },
    { id: "gone", provider: "plex", baseUrl: "https://gone.example", serverId: "srv-gone", status: "disabled" },
  ];
  const stored = {
    main: { provider: "plex", serverId: "srv-main", pacing: { fastLocal: true } },
    share: { provider: "plex", serverId: "srv-share", libraryMonitoring: { serverId: "srv-share", selectedIds: ["1"], revision: 1 } },
    gone: { provider: "plex", serverId: "srv-gone" },
  };
  const connections = monitoringConnectionsWithRows(stored, rows, {});
  assert.equal(connections.main.isPrimary, true);
  assert.equal(connections.share.isPrimary, false);
  assert.equal(connections.gone.credential, undefined, "a disabled row is not marked connected");
  const config = {
    plex: { baseUrl: "https://main.example", token: "configured", serverId: "srv-main" },
    libraryMonitoring: { plex: { serverId: "srv-main", selectedIds: ["2", "1"], revision: 3 } },
    connections,
  };
  const pub = publicLibraryMonitoringConfig(config);
  assert.equal(pub.connections.share.connected, true);
  assert.deepEqual(pub.connections.share.selectedIds, ["1"]);
  assert.equal(pub.connections.main.connected, true);
  assert.deepEqual(pub.connections.main.selectedIds, ["2", "1"], "the main reads the provider-level selection");
  assert.equal(pub.connections.gone.connected, false);
  assert.equal(/"(credential|apiKey|baseUrl)"/.test(JSON.stringify(pub)), false, "placeholders and URLs never reach the browser");
});

const librarySelectionOf = async (connectionId) => publicMediaConfig(await loadMediaConfig()).libraryMonitoring.connections[connectionId]?.selectedIds;

test("the sign-in dialog lists every server with its libraries and pre-ticks connected servers' selections", async (t) => {
  stubPlexFetch(t);
  cleanupPlex(t);
  const cookie = adminCookie();
  const main = connectMainServer();
  assert.equal((await callDispatch({ method: "PUT", path: `library-monitoring/${main.id}`, cookie, body: { selectedIds: ["1"], serverId: "main-srv" } })).statusCode, 200);
  const share = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: ["20"] } });
  assert.equal(share.statusCode, 200);

  const flow = newAuthorisedFlow(cookie, "acct-token-picker");
  const status = await callDispatch({ method: "GET", path: `media-auth/plex/${flow.id}`, cookie });
  assert.equal(status.statusCode, 200, JSON.stringify(status.body));
  const servers = status.body.servers;
  assert.deepEqual(servers.map((s) => s.machineIdentifier), ["main-srv", "nas-srv", "lasikie-srv"], "owned servers first");
  const byId = Object.fromEntries(servers.map((s) => [s.machineIdentifier, s]));
  assert.equal(byId["main-srv"].alreadyConnected, true);
  assert.equal(byId["main-srv"].connectionId, main.id);
  assert.deepEqual(byId["main-srv"].selectedIds, ["1"]);
  assert.deepEqual(byId["main-srv"].libraries.map((lib) => lib.id), ["1"]);
  assert.equal(byId["lasikie-srv"].alreadyConnected, true);
  assert.deepEqual(byId["lasikie-srv"].selectedIds, ["20"]);
  assert.deepEqual(byId["lasikie-srv"].libraries.map((lib) => lib.id), ["20", "21"]);
  assert.equal(byId["lasikie-srv"].ownerName, "Lasikie");
  assert.equal(byId["nas-srv"].alreadyConnected, false);
  assert.deepEqual(byId["nas-srv"].selectedIds, []);
  assert.deepEqual(byId["nas-srv"].libraries.map((lib) => lib.id), ["30"]);
  assert.equal(JSON.stringify(status.body).includes("-token"), false, "no server tokens reach the browser");
});

test("saving the sign-in dialog applies library choices, refreshes every connection and adds a newly ticked server once", async (t) => {
  cleanupPlex(t);
  const cookie = adminCookie();
  let mainId = "";
  let shareId = "";
  await t.test("setup", async (st) => {
    stubPlexFetch(st);
    mainId = connectMainServer().id;
    const share = await callDispatch({ method: "POST", path: "media-auth/plex/shares/connect", cookie, body: { machineIdentifier: "lasikie-srv", selectedIds: ["20"] } });
    shareId = share.body.connection.id;
  });

  await t.test("save with changes", async (st) => {
    const refreshed = RESOURCES.map((server) => (server.clientIdentifier === "lasikie-srv" ? { ...server, accessToken: "lasikie-token-3" } : server));
    stubPlexFetch(st, { resources: refreshed });
    const flow = newAuthorisedFlow(cookie, "acct-token-dialog");
    const post = await callDispatch({
      method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie,
      body: { selections: [
        { machineIdentifier: "main-srv", selectedIds: ["1"] },
        { machineIdentifier: "lasikie-srv", selectedIds: ["20", "21"] },
        { machineIdentifier: "nas-srv", selectedIds: ["30"] },
      ] },
    });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    const plex = listMediaConnections({ provider: "plex", includeCredential: true });
    assert.equal(plex.length, 3, "the ticked NAS server is added once");
    assert.ok(plex.some((conn) => conn.id === mainId) && plex.some((conn) => conn.id === shareId), "connected servers keep their ids");
    for (const conn of plex) assert.equal(conn.credential, "acct-token-dialog");
    assert.equal(plex.find((conn) => conn.id === shareId).serverCredential, "lasikie-token-3");
    assert.deepEqual(await librarySelectionOf(mainId), ["1"]);
    assert.deepEqual(await librarySelectionOf(shareId), ["20", "21"]);
    const nas = plex.find((conn) => conn.serverId === "nas-srv");
    assert.deepEqual(await librarySelectionOf(nas.id), ["30"]);
  });

  await t.test("unticking a connected server keeps it with 0 libraries", async (st) => {
    stubPlexFetch(st);
    const flow = newAuthorisedFlow(cookie, "acct-token-dialog-2");
    const post = await callDispatch({
      method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie,
      body: { selections: [
        { machineIdentifier: "main-srv", selectedIds: ["1"] },
        { machineIdentifier: "lasikie-srv", selectedIds: [] },
        { machineIdentifier: "nas-srv", selectedIds: ["30"] },
      ] },
    });
    assert.equal(post.statusCode, 200, JSON.stringify(post.body));
    assert.equal(listMediaConnections({ provider: "plex" }).length, 3);
    assert.deepEqual(await librarySelectionOf(shareId), []);
  });

  await t.test("an invalid library id saves nothing", async (st) => {
    stubPlexFetch(st);
    const flow = newAuthorisedFlow(cookie, "acct-token-dialog-3");
    const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { selections: [{ machineIdentifier: "main-srv", selectedIds: ["999"] }] } });
    assert.equal(post.statusCode, 400);
    assert.deepEqual(await librarySelectionOf(mainId), ["1"]);
  });
});

test("a first sign-in needs at least one ticked library and saves only servers with ticks", async (t) => {
  stubPlexFetch(t);
  cleanupPlex(t);
  const cookie = adminCookie();
  const empty = newAuthorisedFlow(cookie, "acct-token-first-empty");
  const rejected = await callDispatch({ method: "POST", path: `media-auth/plex/${empty.id}/server`, cookie, body: { selections: [{ machineIdentifier: "main-srv", selectedIds: [] }, { machineIdentifier: "nas-srv", selectedIds: [] }] } });
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body.error, /Tick at least one library/);
  assert.equal(listMediaConnections({ provider: "plex" }).length, 0);

  const flow = newAuthorisedFlow(cookie, "acct-token-first-ok");
  const post = await callDispatch({ method: "POST", path: `media-auth/plex/${flow.id}/server`, cookie, body: { selections: [{ machineIdentifier: "main-srv", selectedIds: ["1"] }, { machineIdentifier: "nas-srv", selectedIds: [] }] } });
  assert.equal(post.statusCode, 200, JSON.stringify(post.body));
  const plex = listMediaConnections({ provider: "plex" });
  assert.deepEqual(plex.map((conn) => conn.serverId), ["main-srv"]);
  assert.deepEqual(await librarySelectionOf(plex[0].id), ["1"]);
  assert.equal(storedPlexSection().connectionId, plex[0].id);
});
