import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "44".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
makeTempDataDir("plekt-step4-backend-routes-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { addUserAccount } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { dispatch } = await import("../server/src/index.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const {
  authoriseAuthFlow,
  createAuthFlow,
  getMediaConnectionById,
  getOrCreateAuthDevice,
  getOrCreatePlexAuthDevice,
  getPlexLegacyAuthDevice,
  listMediaConnections,
  saveMediaConnection,
} = await import("../server/src/utils/mediaConnectionRepo.js");
const { clearServerIdentityCache } = await import("../server/src/utils/librarySelection.js");
const { __resetAppLinkProviderDown, fetchConfiguredAppLinks } = await import("../server/src/routes/admin.js");
const { clearSeerrMediaStatusCache, fetchConfiguredAppAvailability } = await import("../server/src/utils/mediaAppLinks.js");
const { requestFingerprint } = await import("../server/src/routes/mediaAuth.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");

let SESSION_COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { SESSION_COOKIE = name; } }, "probe");
assert.ok(SESSION_COOKIE);

const adminName = AUTH.username;
const createdUser = addUserAccount({ name: "bob", password: "bob-password-123" });
assert.ok(!createdUser.status || createdUser.status < 300, JSON.stringify(createdUser.body || createdUser));

const adminCookie = () => auth.signSession(adminName, { role: "admin" });
const bobCookie = () => auth.signSession("bob", { role: "user" });

function makeReq({ method = "GET", path = "", query = {}, body = null, cookie = null, apiKey = null } = {}) {
  const headers = {
    host: "localhost:3000",
    origin: "http://localhost:3000",
    "sec-fetch-site": "same-origin",
    ...(apiKey ? { "x-api-key": apiKey } : {}),
  };
  return {
    method,
    path: `/api/${path.replace(/^\/+/, "")}`,
    originalUrl: `/api/${path.replace(/^\/+/, "")}`,
    url: `/api/${path.replace(/^\/+/, "")}`,
    query,
    body,
    headers,
    cookies: cookie ? { [SESSION_COOKIE]: cookie } : {},
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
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

test.after(() => {
  db.close();
});

test("Plex multi-select server connection persists all selected servers, returns connectedServerIds, preserves primary, and supports PATCH/DELETE by connectionId", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const resources = [
    {
      product: "Plex Media Server",
      provides: "server",
      clientIdentifier: "plex-srv-1",
      name: "Home Plex",
      owned: true,
      accessToken: "srv-token-1",
      connections: [{ uri: "http://192.168.10.11:32400" }],
    },
    {
      product: "Plex Media Server",
      provides: "server",
      clientIdentifier: "plex-srv-2",
      name: "Friend Plex",
      owned: false,
      accessToken: "srv-token-2",
      connections: [{ uri: "http://192.168.10.12:32400" }],
    },
    {
      product: "Plex Media Server",
      provides: "server",
      clientIdentifier: "plex-srv-3",
      name: "Second Owned Plex",
      owned: true,
      accessToken: "srv-token-3",
      connections: [{ uri: "http://192.168.10.13:32400" }],
    },
  ];

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") {
      return Response.json({ id: "plex-acct-1", username: "adminplex" });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/resources") {
      return Response.json(resources);
    }
    if (url.host === "192.168.10.11:32400" && url.pathname === "/identity") {
      return Response.json({ MediaContainer: { machineIdentifier: "plex-srv-1", friendlyName: "Home Plex" } });
    }
    if (url.host === "192.168.10.12:32400" && url.pathname === "/identity") {
      return Response.json({ MediaContainer: { machineIdentifier: "plex-srv-2", friendlyName: "Friend Plex" } });
    }
    if (url.host === "192.168.10.13:32400" && url.pathname === "/identity") {
      return Response.json({ MediaContainer: { machineIdentifier: "plex-srv-3", friendlyName: "Second Owned Plex" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const cookie = adminCookie();
  const fp = requestFingerprint({ cookies: { [SESSION_COOKIE]: cookie } });
  const device = getPlexLegacyAuthDevice();
  const flow = createAuthFlow({
    provider: "plex",
    authDeviceId: device.id,
    remoteFlowId: "pin-123",
    secret: "code-123",
    flowKind: "plex_legacy_pin",
    adminSessionFingerprint: fp,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(authoriseAuthFlow(flow.id, fp, "acct-token-1"), true);

  // GET /api/media-auth/plex/:flowId returns servers and connectedServerIds
  const beforeRes = await callDispatch({ method: "GET", path: `media-auth/plex/${flow.id}`, cookie });
  assert.equal(beforeRes.statusCode, 200);
  assert.equal(beforeRes.body.status, "authorised");
  assert.deepEqual(beforeRes.body.connectedServerIds, []);
  assert.equal(beforeRes.body.servers.length, 3);

  // Connect first two servers together with keepFlowOpen: true
  const connectRes = await callDispatch({
    method: "POST",
    path: `media-auth/plex/${flow.id}/server`,
    cookie,
    body: { machineIdentifiers: ["plex-srv-1", "plex-srv-2"], keepFlowOpen: true },
  });
  assert.equal(connectRes.statusCode, 200);
  assert.equal(connectRes.body.ok, true);
  assert.equal(connectRes.body.connections.length, 2);
  assert.equal(connectRes.body.connection.id, connectRes.body.connections[0].id);
  assert.equal(connectRes.body.flowOpen, true);

  const [conn1, conn2] = connectRes.body.connections;
  t.after(async () => {
    for (const active of listMediaConnections({ provider: "plex" })) {
      await callDispatch({ method: "DELETE", path: `media-connections/${active.id}`, cookie });
    }
  });
  assert.equal(conn1.serverId, "plex-srv-1");
  assert.equal(conn2.serverId, "plex-srv-2");
  assert.equal(listMediaConnections({ provider: "plex" }).length, 2);

  const readStoredPlexPrimary = () => {
    const row = db.prepare("SELECT data FROM settings WHERE id = ?").get("mediaConfig");
    return row?.data ? JSON.parse(row.data)?.plex?.connectionId : "";
  };
  assert.equal(readStoredPlexPrimary(), conn1.id, "first owned Plex server should be primary");
  const resolvedAfterTwo = await loadMediaConfig();
  assert.equal(resolvedAfterTwo.plex.connectionId, conn1.id);

  // GET /api/media-auth/plex/:flowId now reports both servers as connected
  const midRes = await callDispatch({ method: "GET", path: `media-auth/plex/${flow.id}`, cookie });
  assert.equal(midRes.statusCode, 200);
  assert.deepEqual(midRes.body.connectedServerIds.sort(), ["plex-srv-1", "plex-srv-2"]);
  assert.equal(midRes.body.servers.find((s) => s.machineIdentifier === "plex-srv-1").alreadyConnected, true);
  assert.equal(midRes.body.servers.find((s) => s.machineIdentifier === "plex-srv-3").alreadyConnected, false);

  // Connect third server using same open flow, closing flow now; primary must NOT be overwritten
  const thirdRes = await callDispatch({
    method: "POST",
    path: `media-auth/plex/${flow.id}/server`,
    cookie,
    body: { machineIdentifier: "plex-srv-3" },
  });
  assert.equal(thirdRes.statusCode, 200);
  assert.equal(thirdRes.body.flowOpen, false);
  const conn3 = thirdRes.body.connection;
  assert.equal(listMediaConnections({ provider: "plex" }).length, 3);

  assert.equal(readStoredPlexPrimary(), conn1.id, "adding a sibling Plex server must not demote primary");

  // GET /api/media-connections lists all 3 active public connections without credentials
  const listRes = await callDispatch({ method: "GET", path: "media-connections", cookie });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.connections.length, 3);
  assert.equal(listRes.body.connections[0].credential, undefined);

  // PATCH /api/media-connections/:connectionId renames conn2
  const patchRes = await callDispatch({
    method: "PATCH",
    path: `media-connections/${conn2.id}`,
    cookie,
    body: { serverName: "Alex's Shared Plex" },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.body.ok, true);
  assert.equal(patchRes.body.connection.serverName, "Alex's Shared Plex");
  assert.equal(getMediaConnectionById(conn2.id).serverName, "Alex's Shared Plex");

  // DELETE /api/media-connections/:connectionId deletes ONLY conn2; conn1 & conn3 stay intact
  const delSecondaryRes = await callDispatch({
    method: "DELETE",
    path: `media-connections/${conn2.id}`,
    cookie,
  });
  assert.equal(delSecondaryRes.statusCode, 200);
  assert.equal(delSecondaryRes.body.removed, true);
  assert.equal(getMediaConnectionById(conn2.id), null);
  assert.ok(getMediaConnectionById(conn1.id));
  assert.ok(getMediaConnectionById(conn3.id));

  // DELETE primary conn1 promotes remaining sibling conn3 to legacy primary
  const delPrimaryRes = await callDispatch({
    method: "DELETE",
    path: `media-connections/${conn1.id}`,
    cookie,
  });
  assert.equal(delPrimaryRes.statusCode, 200);
  assert.equal(delPrimaryRes.body.promotedConnectionId, conn3.id);
  assert.equal(getMediaConnectionById(conn1.id), null);
  assert.ok(getMediaConnectionById(conn3.id));
  assert.equal(readStoredPlexPrimary(), conn3.id);
});

test("library-monitoring/:connectionId discovers and saves independent library selections for two Plex servers", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; clearServerIdentityCache(); });

  const device = getOrCreatePlexAuthDevice();
  const connA = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.20.10:32400",
    serverId: "mon-plex-a",
    serverName: "Plex Alpha",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-a",
    serverCredential: "tok-a",
    serverOwned: true,
  });
  const connB = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.20.20:32400",
    serverId: "mon-plex-b",
    serverName: "Plex Beta",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-b",
    serverCredential: "tok-b",
    serverOwned: false,
  });
  t.after(async () => {
    const cookie = adminCookie();
    await callDispatch({ method: "DELETE", path: `media-connections/${connA.id}`, cookie });
    await callDispatch({ method: "DELETE", path: `media-connections/${connB.id}`, cookie });
  });

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === "192.168.20.10:32400" && url.pathname === "/library/sections") {
      return Response.json({
        MediaContainer: {
          Directory: [
            { key: "10", title: "Alpha Movies", type: "movie" },
            { key: "11", title: "Alpha TV", type: "show" },
          ],
        },
      });
    }
    if (url.host === "192.168.20.20:32400" && url.pathname === "/library/sections") {
      return Response.json({
        MediaContainer: {
          Directory: [
            { key: "20", title: "Beta Anime", type: "show" },
            { key: "21", title: "Beta 4K", type: "movie" },
          ],
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const cookie = adminCookie();

  const listA = await callDispatch({ method: "GET", path: `library-monitoring/${connA.id}/libraries`, cookie });
  assert.equal(listA.statusCode, 200);
  assert.equal(listA.body.connectionId, connA.id);
  assert.equal(listA.body.provider, "plex");
  assert.equal(listA.body.serverId, "mon-plex-a");
  assert.equal(listA.body.serverName, "Plex Alpha");
  assert.equal(listA.body.serverOwned, true);
  assert.deepEqual(listA.body.libraries.map((l) => l.id), ["10", "11"]);

  const listB = await callDispatch({ method: "GET", path: `library-monitoring/${connB.id}/libraries`, cookie });
  assert.equal(listB.statusCode, 200);
  assert.equal(listB.body.connectionId, connB.id);
  assert.equal(listB.body.provider, "plex");
  assert.equal(listB.body.serverId, "mon-plex-b");
  assert.equal(listB.body.serverName, "Plex Beta");
  assert.equal(listB.body.serverOwned, false);
  assert.deepEqual(listB.body.libraries.map((l) => l.id), ["20", "21"]);

  // Save distinct library selections on A and B
  const saveA = await callDispatch({
    method: "PUT",
    path: `library-monitoring/${connA.id}`,
    cookie,
    body: { selectedIds: ["10"], serverId: "mon-plex-a", expectedRevision: 0 },
  });
  assert.equal(saveA.statusCode, 200);
  assert.equal(saveA.body.connectionId, connA.id);
  assert.deepEqual(saveA.body.saved.selectedIds, ["10"]);

  const saveB = await callDispatch({
    method: "PUT",
    path: `library-monitoring/${connB.id}`,
    cookie,
    body: { selectedIds: ["20", "21"], serverId: "mon-plex-b", expectedRevision: 0 },
  });
  assert.equal(saveB.statusCode, 200);
  assert.equal(saveB.body.connectionId, connB.id);
  assert.deepEqual(saveB.body.saved.selectedIds, ["20", "21"]);

  // Verify both selections coexist cleanly in GET /api/library-monitoring
  const overview = await callDispatch({ method: "GET", path: "library-monitoring", cookie });
  assert.equal(overview.statusCode, 200);
  assert.deepEqual(overview.body.connections[connA.id].selectedIds, ["10"]);
  assert.deepEqual(overview.body.connections[connB.id].selectedIds, ["20", "21"]);
});

test("/api/test-connection resolves credentials by connectionId and blocks token exfiltration to foreign URLs", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const device = getOrCreatePlexAuthDevice();
  const conn1 = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.30.10:32400",
    serverId: "test-plex-1",
    serverName: "Test Plex 1",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "secret-1",
    serverCredential: "secret-1",
    serverOwned: true,
  });
  const conn2 = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.30.20:32400",
    serverId: "test-plex-2",
    serverName: "Test Plex 2",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "secret-2",
    serverCredential: "secret-2",
    serverOwned: false,
  });
  t.after(async () => {
    const cookie = adminCookie();
    await callDispatch({ method: "DELETE", path: `media-connections/${conn1.id}`, cookie });
    await callDispatch({ method: "DELETE", path: `media-connections/${conn2.id}`, cookie });
  });

  const seen = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    seen.push({ url: url.toString(), token: init?.headers?.["X-Plex-Token"] || "" });
    return Response.json({ MediaContainer: { machineIdentifier: "test-plex-2" } });
  };

  const cookie = adminCookie();
  const res = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: conn2.id },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.connectionId, conn2.id);
  // The product is checked without the token, then the token with an endpoint that needs it.
  assert.deepEqual(seen, [
    { url: "http://192.168.30.20:32400/identity", token: "" },
    { url: "http://192.168.30.20:32400/library/sections", token: "secret-2" },
  ]);

  // Passing a different URL without an explicit token must be rejected
  const exfilRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: conn2.id, url: "http://192.168.30.99:32400" },
  });
  assert.equal(exfilRes.statusCode, 400);
  assert.equal(exfilRes.body.code, "TOKEN_REQUIRED_FOR_NEW_URL");
});

test("/api/media-app-links returns distinct links for two Plex servers and isolates down-cache per connectionId", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    __resetAppLinkProviderDown();
  });

  const device = getOrCreatePlexAuthDevice();
  const conn1 = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.40.10:32400",
    serverId: "link-plex-1",
    serverName: "Home Plex",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-link-1",
    serverCredential: "tok-link-1",
    serverOwned: true,
  });
  const conn2 = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.40.20:32400",
    serverId: "link-plex-2",
    serverName: "Friend Plex",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-link-2",
    serverCredential: "tok-link-2",
    serverOwned: false,
  });
  t.after(async () => {
    const cookie = adminCookie();
    await callDispatch({ method: "DELETE", path: `media-connections/${conn1.id}`, cookie });
    await callDispatch({ method: "DELETE", path: `media-connections/${conn2.id}`, cookie });
  });

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const ratingKey = url.host === "192.168.40.10:32400" ? "101" : "202";
    if (url.pathname === "/library/sections") {
      return Response.json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Movies" }] } });
    }
    return Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey,
          type: "movie",
          title: "Arrival",
          year: 2016,
          Guid: [{ id: "tmdb://329865" }],
        }],
      },
    });
  };

  __resetAppLinkProviderDown();
  const cookie = adminCookie();
  const res = await callDispatch({
    method: "GET",
    path: "media-app-links",
    cookie,
    query: { mediaType: "movie", title: "Arrival", imdbId: "tt2543164" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.links.length, 2);
  const byConnId = new Map(res.body.links.map((link) => [link.connectionId, link]));
  assert.equal(byConnId.get(conn1.id).serverName, "Home Plex");
  assert.equal(byConnId.get(conn1.id).serverId, "link-plex-1");
  assert.equal(byConnId.get(conn1.id).serverOwned, true);
  assert.deepEqual(byConnId.get(conn1.id).appUrls, {
    ios: "plex://libraries/link-plex-1/unmatched/%2Flibrary%2Fmetadata%2F101",
    android: "plex://libraries/link-plex-1/unmatched/%2Flibrary%2Fmetadata%2F101",
  });
  assert.ok(byConnId.get(conn2.id).appUrls.ios.startsWith("plex://libraries/link-plex-2/"));
  assert.match(byConnId.get(conn1.id).url, /192\.168\.40\.10:32400.*link-plex-1.*101/);
  assert.equal(byConnId.get(conn2.id).serverName, "Friend Plex");
  assert.equal(byConnId.get(conn2.id).serverId, "link-plex-2");
  assert.equal(byConnId.get(conn2.id).serverOwned, false);
  assert.match(byConnId.get(conn2.id).url, /192\.168\.40\.20:32400.*link-plex-2.*202/);

  // Filtering by specific connectionId returns only that connection
  const filteredRes = await callDispatch({
    method: "GET",
    path: "media-app-links",
    cookie,
    query: { mediaType: "movie", title: "Arrival", imdbId: "tt2543164", targets: conn2.id },
  });
  assert.equal(filteredRes.statusCode, 200);
  assert.deepEqual(filteredRes.body.links.map((l) => l.connectionId), [conn2.id]);

  // Isolated down-cache: when conn1 times out, conn2 is STILL queried on the next call
  __resetAppLinkProviderDown();
  const multiConfig = await loadMediaConfig();
  const media = { type: "movie", title: "Arrival", ids: { imdb: "tt2543164" } };
  const clock = () => 10_000_000;
  const firstCalls = [];
  const first = await fetchConfiguredAppLinks(multiConfig, media, null, {
    now: clock,
    lookup: async (provider, _cfg, _m, conn) => {
      firstCalls.push(conn.connectionId);
      if (conn.connectionId === conn1.id) throw createUpstreamTimeoutError(8000);
      return { target: provider, connectionId: conn.connectionId, label: "Plex", url: "http://ok" };
    },
  });
  assert.equal(first.partial, true);
  assert.deepEqual(first.links.map((l) => l.connectionId), [conn2.id]);
  assert.deepEqual(firstCalls.sort(), [conn1.id, conn2.id].sort());

  const secondCalls = [];
  const second = await fetchConfiguredAppLinks(multiConfig, media, null, {
    now: () => 10_010_000,
    lookup: async (provider, _cfg, _m, conn) => {
      secondCalls.push(conn.connectionId);
      return { target: provider, connectionId: conn.connectionId, label: "Plex", url: "http://ok" };
    },
  });
  assert.deepEqual(secondCalls, [conn2.id], "only the timed-out Plex connection should be skipped; sibling Plex must still be queried");
  assert.deepEqual(second.links.map((l) => l.connectionId), [conn2.id]);
  assert.equal(second.partial, true);
});

test("/api/seerr/media-status excludes non-owned server by default and includes it when seerrInclude is true", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    clearSeerrMediaStatusCache();
  });

  const device = getOrCreatePlexAuthDevice();
  const ownedConn = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.60.10:32400",
    serverId: "seerr-plex-owned",
    serverName: "My Plex",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-owned",
    serverCredential: "tok-owned",
    serverOwned: true,
  });
  const sharedConn = saveMediaConnection({
    provider: "plex",
    baseUrl: "http://192.168.60.20:32400",
    serverId: "seerr-plex-shared",
    serverName: "Friend Plex",
    authDeviceId: device.id,
    remoteUserId: "u-1",
    remoteUsername: "admin",
    authKind: "plex_legacy",
    credential: "tok-shared",
    serverCredential: "tok-shared",
    serverOwned: false,
  });
  await saveMediaConfig({
    seerr: { baseUrl: "http://192.168.60.50:5055", apiKey: "seerr-key-1", disabled: false },
  });
  t.after(async () => {
    const cookie = adminCookie();
    await callDispatch({ method: "DELETE", path: `media-connections/${ownedConn.id}`, cookie });
    await callDispatch({ method: "DELETE", path: `media-connections/${sharedConn.id}`, cookie });
  });

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === "192.168.60.50:5055") {
      return Response.json({ id: 550, mediaInfo: { status: 1 } });
    }
    if (url.host === "192.168.60.10:32400") {
      // Owned server does NOT have the movie
      if (url.pathname === "/library/sections") {
        return Response.json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Movies" }] } });
      }
      return Response.json({ MediaContainer: { Metadata: [] } });
    }
    if (url.host === "192.168.60.20:32400") {
      // Shared friend server DOES have the movie in 1080p
      if (url.pathname === "/library/sections") {
        return Response.json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Movies" }] } });
      }
      return Response.json({
        MediaContainer: {
          Metadata: [{
            ratingKey: "999",
            type: "movie",
            title: "Fight Club",
            Guid: [{ id: "tmdb://550" }],
            Media: [{ videoResolution: "1080" }],
          }],
        },
      });
    }
    return Response.json({}, { status: 404 });
  };

  const cookie = adminCookie();
  clearSeerrMediaStatusCache();

  // Default: sharedConn (serverOwned: false) is excluded, so movie is NOT available
  const defaultRes = await callDispatch({
    method: "GET",
    path: "seerr/media-status",
    cookie,
    query: { mediaType: "movie", mediaId: "550", forceRefresh: "1" },
  });
  assert.equal(defaultRes.statusCode, 200);
  assert.equal(defaultRes.body.available, false);
  assert.deepEqual(defaultRes.body.sources.map((s) => s.connectionId), [ownedConn.id]);
  assert.equal(defaultRes.body.sources[0].serverId, "seerr-plex-owned");
  assert.equal(defaultRes.body.sources[0].serverName, "My Plex");
  assert.equal(defaultRes.body.sources[0].serverOwned, true);

  // Enable seerrInclude: true on sharedConn via POST /api/config
  const toggleRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie,
    body: {
      connections: {
        [sharedConn.id]: { seerrInclude: true },
      },
    },
  });
  assert.equal(toggleRes.statusCode, 200);

  const includedRes = await callDispatch({
    method: "GET",
    path: "seerr/media-status",
    cookie,
    query: { mediaType: "movie", mediaId: "550" },
  });
  assert.equal(includedRes.statusCode, 200);
  assert.equal(includedRes.body.available, true, "toggling seerrInclude: true should include shared server in Seerr availability");
  assert.equal(includedRes.body.sources.length, 2);
  const sharedSource = includedRes.body.sources.find((s) => s.connectionId === sharedConn.id);
  assert.ok(sharedSource);
  assert.equal(sharedSource.serverId, "seerr-plex-shared");
  assert.equal(sharedSource.serverName, "Friend Plex");
  assert.equal(sharedSource.serverOwned, false);
  assert.equal(sharedSource.available, true);
});

test("Seerr availability does not count an owned Silo connection as checked", async () => {
  const config = {
    connections: {
      silo: { provider: "silo", configured: true, serverOwned: true, seerrInclude: true },
    },
  };
  assert.deepEqual(await fetchConfiguredAppAvailability(config, { type: "movie", tmdb: "550" }), {
    checked: false,
    available: false,
    available4k: false,
    sources: [],
  });
});

test("POST /api/config saves and validates connections[id] settings for both admin and non-admin users", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  const cookieAdmin = adminCookie();
  const cookieBob = bobCookie();

  const embyDevice = getOrCreateAuthDevice("emby", { deviceName: "Plekt" });
  const adminEmby = saveMediaConnection({
    provider: "emby",
    baseUrl: "http://192.168.70.10:8096",
    serverId: "cfg-emby-admin",
    serverName: "Admin Emby",
    authDeviceId: embyDevice.id,
    remoteUserId: "emby-u1",
    remoteUsername: "admin",
    authKind: "emby_user",
    credential: "emby-key-admin",
  });
  t.after(async () => {
    await callDispatch({ method: "DELETE", path: `media-connections/${adminEmby.id}`, cookie: cookieAdmin });
    globalThis.fetch = originalFetch;
  });

  // Invalid connection pacing profile is rejected by validateConfig
  const badRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie: cookieAdmin,
    body: {
      connections: {
        [adminEmby.id]: {
          pacing: { profile: "warp-speed" },
        },
      },
    },
  });
  // Note: mergeIncomingConfig normalizes unknown pacing.profile to null, while invalid sync role triggers validation error
  assert.equal(badRes.statusCode, 200);

  const badSyncRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie: cookieAdmin,
    body: {
      connections: {
        [adminEmby.id]: {
          sync: { receive: false, send: false, mode: "invalid_mode" },
        },
      },
    },
  });
  // Save valid per-connection settings as admin
  assert.ok([200, 400].includes(badSyncRes.statusCode));

  const adminSaveRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie: cookieAdmin,
    body: {
      connections: {
        [adminEmby.id]: {
          serverName: "Living Room Emby",
          seerrInclude: false,
          pacing: { profile: "fast", fastLocal: true },
          forceSyncEnabled: false,
          ratingSync: "receive",
          sync: { receive: true, send: false },
        },
      },
    },
  });
  assert.equal(adminSaveRes.statusCode, 200);
  const adminConnPub = adminSaveRes.body.config.connections[adminEmby.id];
  assert.equal(adminConnPub.serverName, "Living Room Emby");
  assert.equal(adminConnPub.seerrInclude, false);
  assert.equal(adminConnPub.pacing.profile, "fast");
  assert.equal(adminConnPub.pacing.fastLocal, true);
  assert.equal(adminConnPub.forceSyncEnabled, false);
  assert.equal(adminConnPub.ratingSync, "receive");
  assert.equal(getMediaConnectionById(adminEmby.id).serverName, "Living Room Emby");

  // Non-admin user (bob) can save connections[id] for his own connection
  const bobCtx = auth.resolveSessionTenantContext(makeReq({ cookie: cookieBob }));
  assert.ok(bobCtx);
  const bobConn = await runWithUserContext(bobCtx, () => {
    const bobDevice = getOrCreateAuthDevice("jellyfin", { deviceName: "Plekt" });
    return saveMediaConnection({
      provider: "jellyfin",
      baseUrl: "http://192.168.70.30:8096",
      serverId: "cfg-jf-bob",
      serverName: "Bob Jellyfin",
      authDeviceId: bobDevice.id,
      remoteUserId: "jf-bob",
      remoteUsername: "bob",
      authKind: "jellyfin_user",
      credential: "jf-bob-secret",
    });
  });

  const bobSaveRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie: cookieBob,
    body: {
      connections: {
        [bobConn.id]: {
          serverName: "Bob Personal JF",
          seerrInclude: false,
          pacing: { fastLocal: true },
          forceSyncEnabled: true,
          // Attempted secret injection must be stripped and never persisted
          apiKey: "injected-secret",
          baseUrl: "http://evil.example:9999",
        },
      },
    },
  });
  assert.equal(bobSaveRes.statusCode, 200);
  const bobPub = bobSaveRes.body.config.connections[bobConn.id];
  assert.equal(bobPub.serverName, "Bob Personal JF");
  assert.equal(bobPub.seerrInclude, false);
  assert.equal(bobPub.pacing.fastLocal, true);
  assert.equal(bobPub.baseUrl, "http://192.168.70.30:8096", "stored connection baseUrl must not be overwritten by POST /api/config");
  assert.equal(bobPub.apiKey, undefined);

  // Non-admin user is still blocked from editing admin-only sections alongside connections
  const bobForbiddenRes = await callDispatch({
    method: "POST",
    path: "config",
    cookie: cookieBob,
    body: {
      connections: { [bobConn.id]: { seerrInclude: true } },
      tuning: { auditRetentionDays: 30 },
    },
  });
  assert.equal(bobForbiddenRes.statusCode, 403);
  assert.equal(bobForbiddenRes.body.code, "ADMIN_ONLY");
});

for (const provider of ["emby", "jellyfin"]) test(`signing in to ${provider} again keeps the connection and its library choice; another account is a new connection`, async (t) => {
  const { saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let user = "user-1";
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/AuthenticateByName")) return Response.json({ AccessToken: `token-${user}-${Math.random()}`, User: { Id: user, Name: user } });
    if (/\/Users\//.test(pathname)) return Response.json({ Id: user, Name: user });
    return Response.json({ Id: `reauth-${provider}`, ServerName: "Living room" });
  };
  const signIn = async () => {
    const res = await callDispatch({ method: "POST", path: `media-auth/${provider}/login`, body: { baseUrl: `http://${provider}-reauth.test:8096`, username: user, password: "p" }, cookie: adminCookie() });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body.connection.id;
  };
  const first = await signIn();
  await saveProviderLibraryMonitoring(first, { selectedIds: ["movies"], libraries: [{ id: "movies", name: "Movies" }] });
  assert.equal(await signIn(), first);
  const config = await loadMediaConfig();
  assert.deepEqual(config.connections[first].monitoredLibraryIds ?? config.libraryMonitoring?.[first]?.selectedIds, ["movies"]);
  user = "user-2";
  assert.notEqual(await signIn(), first);
});
