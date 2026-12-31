import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "55".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
const tempDir = makeTempDataDir("plekt-silo-step2-routes-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { dispatch } = await import("../server/src/index.js");
const {
  getMediaConnectionById,
  listMediaConnections,
} = await import("../server/src/utils/mediaConnectionRepo.js");
const { clearServerIdentityCache } = await import("../server/src/utils/librarySelection.js");
const { fetchSiloPaged } = await import("../server/src/utils/siloClient.js");
const { hydrateRuntimeConnections, publicConnectionsConfig } = await import("../server/src/utils/connectionConfig.js");
const { loadMediaConfig } = await import("../server/src/utils/configStore.js");

let SESSION_COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { SESSION_COOKIE = name; } }, "probe");
assert.ok(SESSION_COOKIE);

const adminCookie = () => auth.signSession(AUTH.username, { role: "admin" });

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

async function cleanupAllSiloConnections() {
  const cookie = adminCookie();
  for (const conn of listMediaConnections({ provider: "silo" })) {
    await callDispatch({ method: "DELETE", path: `media-connections/${conn.id}`, cookie });
  }
}

function createSiloMockFetch(state = {}) {
  const revokedKeys = new Set(state.revokedKeys || []);
  const calls = [];

  const servers = {
    "192.168.80.10:8090": {
      serverId: "silo-srv-home",
      serverName: "Home Silo",
      serverVersion: "build-3330",
      apiMajor: 2,
      profilesByKey: {
        "silo-key-alex-secret": {
          account: { id: "acc-alex", username: "alex", role: "user" },
          profile: {
            id: "prof-alex",
            name: "Alex",
            has_pin: false,
            is_primary: true,
            is_child: false,
            library_restrictions_enabled: true,
            allowed_library_ids: ["lib-home-movies", "lib-home-shows"],
          },
          libraries: [
            { id: "lib-home-movies", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true },
            { id: "lib-home-shows", name: "TV Shows", type: "shows", sort_order: 2, box_sets_enabled: false },
          ],
        },
        "silo-key-sam-secret": {
          account: { id: "acc-sam", username: "sam", role: "user" },
          profile: {
            id: "prof-sam",
            name: "Sam",
            has_pin: true,
            is_primary: false,
            is_child: false,
            library_restrictions_enabled: true,
            allowed_library_ids: ["lib-sam-tv", "lib-sam-anime"],
          },
          libraries: [
            { id: "lib-sam-tv", name: "Sam TV", type: "tv", sort_order: 1, box_sets_enabled: false },
            { id: "lib-sam-anime", name: "Anime", type: "series", sort_order: 2, box_sets_enabled: false },
          ],
        },
        "silo-key-account-secret": {
          account: { id: "acc-family", username: "family", role: "user" },
          profiles: [
            {
              id: "prof-fam-main",
              name: "Main",
              has_pin: false,
              is_primary: true,
              is_child: false,
              library_restrictions_enabled: false,
              allowed_library_ids: [],
            },
            {
              id: "prof-fam-kids",
              name: "Kids",
              has_pin: false,
              is_primary: false,
              is_child: true,
              library_restrictions_enabled: true,
              allowed_library_ids: ["lib-kids-movies"],
            },
          ],
          librariesByProfile: {
            "prof-fam-main": [
              { id: "lib-home-movies", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true },
              { id: "lib-kids-movies", name: "Kids Movies", type: "movies", sort_order: 2, box_sets_enabled: false },
            ],
            "prof-fam-kids": [
              { id: "lib-home-movies", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true },
              { id: "lib-kids-movies", name: "Kids Movies", type: "movies", sort_order: 2, box_sets_enabled: false },
            ],
          },
          libraries: [
            { id: "lib-home-movies", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true },
            { id: "lib-kids-movies", name: "Kids Movies", type: "movies", sort_order: 2, box_sets_enabled: false },
          ],
        },
        "silo-key-no-lib-scope": {
          account: { id: "acc-noscope", username: "noscope", role: "user" },
          profile: {
            id: "prof-noscope",
            name: "NoScope",
            has_pin: false,
            is_primary: true,
            is_child: false,
            library_restrictions_enabled: false,
            allowed_library_ids: [],
          },
          librariesStatus: 403,
        },
        "silo-key-admin-allinone-secret": {
          account: { id: "acc-admin", username: "admin", role: "admin" },
          profile: {
            id: "prof-admin",
            name: "Admin",
            has_pin: false,
            is_primary: true,
            is_child: false,
            library_restrictions_enabled: false,
            allowed_library_ids: [],
          },
          libraries: [
            { id: "lib-home-movies", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true },
          ],
        },
      },
      monitorKeys: {
        "silo-mon-home-secret": { serverId: "silo-srv-home", scopeOk: true },
        "silo-mon-home-v2-secret": { serverId: "silo-srv-home", scopeOk: true },
        "silo-mon-noscope-secret": { serverId: "silo-srv-home", scopeOk: false },
        "silo-mon-wrong-srv-secret": { serverId: "silo-srv-other", scopeOk: true },
        "silo-key-admin-allinone-secret": { serverId: "silo-srv-home", scopeOk: true },
      },
    },
    "192.168.80.20:8090": {
      serverId: "silo-srv-cabin",
      serverName: "Cabin Silo",
      serverVersion: "build-3335",
      apiMajor: 2,
      profilesByKey: {
        "silo-key-cabin-secret": {
          account: { id: "acc-jordan", username: "jordan", role: "admin" },
          profile: {
            id: "prof-jordan",
            name: "Jordan",
            has_pin: false,
            is_primary: true,
            is_child: false,
            library_restrictions_enabled: false,
            allowed_library_ids: ["lib-cabin-movies"],
          },
          libraries: [
            { id: "lib-cabin-movies", name: "Cabin Movies", type: "movie", sort_order: 1, box_sets_enabled: false },
          ],
        },
      },
      monitorKeys: {
        "silo-mon-cabin-secret": { serverId: "silo-srv-cabin", scopeOk: true },
      },
    },
  };

  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const authHeader = String(init?.headers?.Authorization || init?.headers?.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const profileIdHeader = String(init?.headers?.["X-Profile-Id"] || init?.headers?.["x-profile-id"] || "");
    calls.push({ host: url.host, path: url.pathname, query: url.search, bearer, profileIdHeader });

    const server = servers[url.host];
    if (!server) return Response.json({ message: "Unknown test host" }, { status: 404 });

    if (!bearer || revokedKeys.has(bearer)) {
      return Response.json({ message: "Invalid or revoked API key" }, { status: 401 });
    }

    const profEntry = server.profilesByKey[bearer];
    const monEntry = server.monitorKeys[bearer];

    if (!profEntry && !monEntry) {
      return Response.json({ message: "Invalid API key" }, { status: 401 });
    }

    if (url.pathname === "/api/v2/system/identity") {
      return Response.json({
        server_id: monEntry ? monEntry.serverId : server.serverId,
        server_name: server.serverName,
      });
    }
    if (url.pathname === "/api/v2/system/info") {
      return Response.json({
        server_version: server.serverVersion,
        api_major: server.apiMajor,
        contract_digest: "sha256:test",
        request_origin: `http://${url.host}`,
      });
    }

    if (profEntry) {
      if (url.pathname === "/api/v2/account/me") return Response.json(profEntry.account);
      if (url.pathname === "/api/v2/profiles") {
        const items = Array.isArray(profEntry.profiles) ? profEntry.profiles : [profEntry.profile];
        return Response.json({ items });
      }
      if (url.pathname === "/api/v2/user/libraries") {
        if (profEntry.librariesStatus === 403) {
          return Response.json({ message: "Missing user:libraries:read scope" }, { status: 403 });
        }
        const libs = (profileIdHeader && profEntry.librariesByProfile?.[profileIdHeader]) || profEntry.libraries;
        return Response.json({ items: libs, next_cursor: "" });
      }
    }

    if (monEntry) {
      if (url.pathname === "/api/v2/admin/users") {
        if (!monEntry.scopeOk) return Response.json({ message: "Forbidden" }, { status: 403 });
        return Response.json({
          items: [
            { id: "acc-alex", username: "alex" },
            { id: "acc-sam", username: "sam" },
            { id: "acc-jordan", username: "jordan" },
            { id: "acc-admin", username: "admin" },
          ],
        });
      }
      if (/^\/api\/v2\/admin\/users\/[^/]+\/profiles$/.test(url.pathname)) {
        if (!monEntry.scopeOk) return Response.json({ message: "Forbidden" }, { status: 403 });
        return Response.json({
          items: [
            { id: "prof-alex", name: "Alex" },
            { id: "prof-sam", name: "Sam" },
            { id: "prof-jordan", name: "Jordan" },
            { id: "prof-admin", name: "Admin" },
          ],
        });
      }
    }

    if (profEntry && (url.pathname === "/api/v2/admin/users" || /^\/api\/v2\/admin\/users\/[^/]+\/profiles$/.test(url.pathname))) {
      return Response.json({ message: "Missing admin:monitor:read scope" }, { status: 403 });
    }

    return Response.json({ message: "Not found" }, { status: 404 });
  };

  return { fetchMock, calls, revokedKeys };
}

test.after(() => {
  db.close();
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
  }
});

test("POST /api/media-auth/silo/connect: initial connect (with and without monitoring key) masks secrets everywhere and encrypts at rest", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  // 1. Valid URL + profile key without monitoring key
  const connectRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090/",
      apiKey: "silo-key-alex-secret",
    },
  });
  assert.equal(connectRes.statusCode, 200);
  assert.equal(connectRes.body.ok, true);
  assert.ok(connectRes.body.connectionId);
  assert.equal(connectRes.body.hasMonitoringKey, false);
  assert.equal(connectRes.body.connection.provider, "silo");
  assert.equal(connectRes.body.connection.serverId, "silo-srv-home");
  assert.equal(connectRes.body.connection.hasApiKey, true);
  assert.equal(connectRes.body.connection.hasMonitoringKey, false);
  assert.equal(connectRes.body.profile.accountId, "acc-alex");
  assert.equal(connectRes.body.profile.profileId, "prof-alex");
  assert.equal(connectRes.body.profile.profileName, "Alex");
  assert.equal(connectRes.body.libraries.length, 2);
  assert.deepEqual(connectRes.body.libraries.map((l) => l.type), ["movie", "show"]);

  // Secrets must not leak in connect response, GET /api/media-connections, or GET /api/config
  assert.ok(!JSON.stringify(connectRes.body).includes("silo-key-alex-secret"));

  const listRes = await callDispatch({ method: "GET", path: "media-connections", cookie });
  assert.equal(listRes.statusCode, 200);
  assert.ok(!JSON.stringify(listRes.body).includes("silo-key-alex-secret"));

  const cfgRes = await callDispatch({ method: "GET", path: "config", cookie });
  assert.equal(cfgRes.statusCode, 200);
  assert.ok(!JSON.stringify(cfgRes.body).includes("silo-key-alex-secret"));
  const pubConn = cfgRes.body.config.connections[connectRes.body.connectionId];
  assert.equal(pubConn.hasApiKey, true);
  assert.equal(pubConn.hasMonitoringKey, false);
  assert.equal(pubConn.apiKey, undefined);
  assert.equal(pubConn.monitoringApiKey, undefined);

  // 2. Valid URL + profile key + admin:monitor:read key
  const monRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.20:8090",
      apiKey: "silo-key-cabin-secret",
      monitoringApiKey: "silo-mon-cabin-secret",
    },
  });
  assert.equal(monRes.statusCode, 200);
  assert.equal(monRes.body.ok, true);
  assert.equal(monRes.body.hasMonitoringKey, true);
  assert.equal(monRes.body.connection.hasMonitoringKey, true);

  const monConnId = monRes.body.connectionId;
  const monJson = JSON.stringify(monRes.body);
  assert.ok(!monJson.includes("silo-key-cabin-secret"));
  assert.ok(!monJson.includes("silo-mon-cabin-secret"));

  // Verify encrypted storage at rest in SQLite
  const rawRow = db.prepare(
    "SELECT credential_ciphertext, server_credential_ciphertext FROM media_connections WHERE id = ?",
  ).get(monConnId);
  assert.ok(rawRow.credential_ciphertext);
  assert.ok(rawRow.server_credential_ciphertext);
  assert.ok(!String(rawRow.credential_ciphertext).includes("silo-key-cabin-secret"));
  assert.ok(!String(rawRow.server_credential_ciphertext).includes("silo-mon-cabin-secret"));

  const decrypted = getMediaConnectionById(monConnId, { includeCredential: true });
  assert.equal(decrypted.credential, "silo-key-cabin-secret");
  assert.equal(decrypted.serverCredential, "silo-mon-cabin-secret");

  // Neither secret leaks in GET /api/media-connections or GET /api/config
  const listRes2 = await callDispatch({ method: "GET", path: "media-connections", cookie });
  assert.ok(!JSON.stringify(listRes2.body).includes("silo-key-cabin-secret"));
  assert.ok(!JSON.stringify(listRes2.body).includes("silo-mon-cabin-secret"));

  const cfgRes2 = await callDispatch({ method: "GET", path: "config", cookie });
  assert.ok(!JSON.stringify(cfgRes2.body).includes("silo-key-cabin-secret"));
  assert.ok(!JSON.stringify(cfgRes2.body).includes("silo-mon-cabin-secret"));
  assert.equal(cfgRes2.body.config.connections[monConnId].hasMonitoringKey, true);
});

test("POST /api/media-auth/silo/connect: two profiles on the same Silo server and multiple Silo servers coexist with isolated credentials", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  const alexRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      monitoringApiKey: "silo-mon-home-secret",
    },
  });
  const samRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-sam-secret",
    },
  });
  const cabinRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.20:8090",
      apiKey: "silo-key-cabin-secret",
      monitoringApiKey: "silo-mon-cabin-secret",
    },
  });

  assert.equal(alexRes.statusCode, 200);
  assert.equal(samRes.statusCode, 200);
  assert.equal(cabinRes.statusCode, 200);

  const ids = [alexRes.body.connectionId, samRes.body.connectionId, cabinRes.body.connectionId];
  assert.equal(new Set(ids).size, 3, "all three Silo connections must have distinct connectionIds");

  // Both profiles on the same Silo server stay active simultaneously with distinct library lists
  assert.equal(alexRes.body.connection.serverId, "silo-srv-home");
  assert.equal(samRes.body.connection.serverId, "silo-srv-home");
  assert.deepEqual(alexRes.body.libraries.map((l) => l.id), ["lib-home-movies", "lib-home-shows"]);
  assert.deepEqual(samRes.body.libraries.map((l) => l.id), ["lib-sam-tv", "lib-sam-anime"]);

  // Multiple Silo servers have isolated credentials
  const active = listMediaConnections({ provider: "silo", includeCredential: true });
  assert.equal(active.length, 3);
  const byId = Object.fromEntries(active.map((c) => [c.id, c]));
  assert.equal(byId[alexRes.body.connectionId].credential, "silo-key-alex-secret");
  assert.equal(byId[alexRes.body.connectionId].serverCredential, "silo-mon-home-secret");
  assert.equal(byId[samRes.body.connectionId].credential, "silo-key-sam-secret");
  assert.equal(byId[samRes.body.connectionId].serverCredential, "");
  assert.equal(byId[cabinRes.body.connectionId].credential, "silo-key-cabin-secret");
  assert.equal(byId[cabinRes.body.connectionId].serverCredential, "silo-mon-cabin-secret");
});

test("POST /api/media-auth/silo/connect: rejects auth failure (401), missing scopes (403), and cross-server monitoring key (400)", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  // 401 invalid / revoked profile key (never echoes secret)
  const unauthRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "super-secret-invalid-key",
    },
  });
  assert.equal(unauthRes.statusCode, 401);
  assert.equal(unauthRes.body.code, "SILO_UNAUTHORIZED");
  assert.ok(!JSON.stringify(unauthRes.body).includes("super-secret-invalid-key"));

  // 403 missing scope on /api/v2/user/libraries
  const noLibScopeRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-no-lib-scope",
    },
  });
  assert.equal(noLibScopeRes.statusCode, 403);
  assert.equal(noLibScopeRes.body.code, "SILO_FORBIDDEN");

  // 403 missing admin:monitor:read scope on /api/v2/admin/users
  const noMonScopeRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      monitoringApiKey: "silo-mon-noscope-secret",
    },
  });
  assert.equal(noMonScopeRes.statusCode, 403);
  assert.equal(noMonScopeRes.body.code, "SILO_MONITORING_SCOPE_REQUIRED");
  assert.ok(!JSON.stringify(noMonScopeRes.body).includes("silo-mon-noscope-secret"));

  // 400 monitoring key from a different Silo server (server_id mismatch)
  const mismatchRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      monitoringApiKey: "silo-mon-wrong-srv-secret",
    },
  });
  assert.equal(mismatchRes.statusCode, 400);
  assert.equal(mismatchRes.body.code, "SILO_SERVER_MISMATCH");

  // None of the failed attempts persisted a connection
  assert.equal(listMediaConnections({ provider: "silo" }).length, 0);
});

test("POST /api/media-auth/silo/connect (reconnect/update): preserves profile key, clears monitoring key, and returns 409 on server or profile mismatch", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  const initial = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
    },
  });
  assert.equal(initial.statusCode, 200);
  const connId = initial.body.connectionId;
  assert.equal(initial.body.hasMonitoringKey, false);

  // Update monitoring key while omitting apiKey -> keeps existing profile key
  const addMon = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      connectionId: connId,
      monitoringApiKey: "silo-mon-home-secret",
    },
  });
  assert.equal(addMon.statusCode, 200);
  assert.equal(addMon.body.connectionId, connId);
  assert.equal(addMon.body.hasMonitoringKey, true);
  const afterAddMon = getMediaConnectionById(connId, { includeCredential: true });
  assert.equal(afterAddMon.credential, "silo-key-alex-secret");
  assert.equal(afterAddMon.serverCredential, "silo-mon-home-secret");

  // Clear monitoring key -> removes stored monitoring key while preserving profile key
  const clearMon = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      connectionId: connId,
      clearMonitoringKey: true,
    },
  });
  assert.equal(clearMon.statusCode, 200);
  assert.equal(clearMon.body.connectionId, connId);
  assert.equal(clearMon.body.hasMonitoringKey, false);
  const afterClear = getMediaConnectionById(connId, { includeCredential: true });
  assert.equal(afterClear.credential, "silo-key-alex-secret");
  assert.equal(afterClear.serverCredential, "");

  // Reconnect with credentials for a different Silo server -> 409 SILO_SERVER_MISMATCH
  const wrongServer = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      connectionId: connId,
      url: "http://192.168.80.20:8090",
      apiKey: "silo-key-cabin-secret",
    },
  });
  assert.equal(wrongServer.statusCode, 409);
  assert.equal(wrongServer.body.code, "SILO_SERVER_MISMATCH");

  // Reconnect with credentials for a different profile on the same server -> 409 SILO_PROFILE_MISMATCH
  const wrongProfile = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      connectionId: connId,
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-sam-secret",
    },
  });
  assert.equal(wrongProfile.statusCode, 409);
  assert.equal(wrongProfile.body.code, "SILO_PROFILE_MISMATCH");

  // Existing connection preserved intact after both 409 conflicts
  const preserved = getMediaConnectionById(connId, { includeCredential: true });
  assert.equal(preserved.serverId, "silo-srv-home");
  assert.equal(preserved.remoteUserId, "prof-alex");
  assert.equal(preserved.credential, "silo-key-alex-secret");
});

test("POST /api/test-connection for Silo tests stored profile + monitoring keys by connectionId and detects revocation", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock, revokedKeys } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  const connected = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      monitoringApiKey: "silo-mon-home-secret",
    },
  });
  assert.equal(connected.statusCode, 200);
  const connId = connected.body.connectionId;

  // Both stored keys valid -> 200 with ok: true, monitoringOk: true
  const okRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: connId },
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.ok, true);
  assert.equal(okRes.body.monitoringOk, true);
  assert.equal(okRes.body.hasMonitoringKey, true);
  assert.equal(okRes.body.connectionId, connId);
  assert.equal(okRes.body.serverId, "silo-srv-home");
  assert.equal(okRes.body.profileId, "prof-alex");

  // Foreign URL without explicit token -> blocked with 400 TOKEN_REQUIRED_FOR_NEW_URL
  const exfilRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: connId, url: "http://192.168.80.99:8090" },
  });
  assert.equal(exfilRes.statusCode, 400);
  assert.equal(exfilRes.body.code, "TOKEN_REQUIRED_FOR_NEW_URL");

  // Revoke monitoring key -> 401 SILO_UNAUTHORIZED
  revokedKeys.add("silo-mon-home-secret");
  const monRevokedRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: connId },
  });
  assert.equal(monRevokedRes.statusCode, 401);
  assert.equal(monRevokedRes.body.ok, false);
  assert.equal(monRevokedRes.body.code, "SILO_UNAUTHORIZED");
  assert.ok(!JSON.stringify(monRevokedRes.body).includes("silo-mon-home-secret"));

  // Restore monitoring key, revoke profile key -> 401 SILO_UNAUTHORIZED
  revokedKeys.delete("silo-mon-home-secret");
  revokedKeys.add("silo-key-alex-secret");
  const profRevokedRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: connId },
  });
  assert.equal(profRevokedRes.statusCode, 401);
  assert.equal(profRevokedRes.body.ok, false);
  assert.equal(profRevokedRes.body.code, "SILO_UNAUTHORIZED");
  assert.ok(!JSON.stringify(profRevokedRes.body).includes("silo-key-alex-secret"));
});

test("Library monitoring discovers Silo libraries, rejects foreign IDs, and isolates selections between sibling profiles on the same server", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  const alexConn = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-alex-secret" },
  });
  const samConn = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-sam-secret" },
  });
  const alexId = alexConn.body.connectionId;
  const samId = samConn.body.connectionId;

  // Discover libraries for Alex (movies -> movie, shows -> show)
  const alexDisc = await callDispatch({
    method: "GET",
    path: `library-monitoring/${alexId}/libraries`,
    cookie,
  });
  assert.equal(alexDisc.statusCode, 200);
  assert.equal(alexDisc.body.provider, "silo");
  assert.equal(alexDisc.body.connectionId, alexId);
  assert.equal(alexDisc.body.serverId, "silo-srv-home");
  assert.deepEqual(
    alexDisc.body.libraries.map((l) => ({ id: l.id, type: l.type })),
    [
      { id: "lib-home-movies", type: "movie" },
      { id: "lib-home-shows", type: "show" },
    ],
  );

  // Discover libraries for Sam (tv -> show, series -> show)
  const samDisc = await callDispatch({
    method: "GET",
    path: `library-monitoring/${samId}/libraries`,
    cookie,
  });
  assert.equal(samDisc.statusCode, 200);
  assert.deepEqual(
    samDisc.body.libraries.map((l) => ({ id: l.id, type: l.type })),
    [
      { id: "lib-sam-tv", type: "show" },
      { id: "lib-sam-anime", type: "show" },
    ],
  );

  // Rejects forged / other provider / sibling profile library IDs
  const invalidSave = await callDispatch({
    method: "POST",
    path: `library-monitoring/${alexId}`,
    cookie,
    body: {
      selectedIds: ["lib-home-movies", "plex-section-1", "lib-sam-tv"],
      serverId: "silo-srv-home",
      expectedRevision: 0,
    },
  });
  assert.equal(invalidSave.statusCode, 400);
  assert.equal(invalidSave.body.code, "INVALID_LIBRARY_SELECTION");

  // Save Alex's selection without affecting Sam
  const saveAlex = await callDispatch({
    method: "PUT",
    path: `library-monitoring/${alexId}`,
    cookie,
    body: {
      selectedIds: ["lib-home-movies"],
      serverId: "silo-srv-home",
      expectedRevision: 0,
    },
  });
  assert.equal(saveAlex.statusCode, 200);
  assert.equal(saveAlex.body.connectionId, alexId);
  assert.deepEqual(saveAlex.body.saved.selectedIds, ["lib-home-movies"]);

  // Save Sam's selection via POST without affecting Alex
  const saveSam = await callDispatch({
    method: "POST",
    path: `library-monitoring/${samId}`,
    cookie,
    body: {
      selectedIds: ["lib-sam-anime"],
      serverId: "silo-srv-home",
      expectedRevision: 0,
    },
  });
  assert.equal(saveSam.statusCode, 200);
  assert.equal(saveSam.body.connectionId, samId);
  assert.deepEqual(saveSam.body.saved.selectedIds, ["lib-sam-anime"]);

  // Verify both selections are stored independently in GET /api/library-monitoring
  const overview = await callDispatch({ method: "GET", path: "library-monitoring", cookie });
  assert.equal(overview.statusCode, 200);
  assert.deepEqual(overview.body.connections[alexId].selectedIds, ["lib-home-movies"]);
  assert.deepEqual(overview.body.connections[samId].selectedIds, ["lib-sam-anime"]);
});

test("PATCH and DELETE /api/media-connections/:id rename and disconnect a Silo profile without affecting its sibling on the same server", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  const alexConn = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-alex-secret" },
  });
  const samConn = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-sam-secret" },
  });
  const alexId = alexConn.body.connectionId;
  const samId = samConn.body.connectionId;

  // Rename Alex's Silo connection
  const renameRes = await callDispatch({
    method: "PATCH",
    path: `media-connections/${alexId}`,
    cookie,
    body: { serverName: "Living Room Silo" },
  });
  assert.equal(renameRes.statusCode, 200);
  assert.equal(renameRes.body.ok, true);
  assert.equal(renameRes.body.connection.serverName, "Living Room Silo");
  assert.equal(getMediaConnectionById(alexId).serverName, "Living Room Silo");
  assert.equal(getMediaConnectionById(samId).serverName, "Home Silo");

  const cfgAfterRename = await callDispatch({ method: "GET", path: "config", cookie });
  assert.equal(cfgAfterRename.body.config.connections[alexId].serverName, "Living Room Silo");
  assert.equal(cfgAfterRename.body.config.connections[samId].serverName, "Home Silo");

  // Disconnect Alex's Silo connection; Sam's connection on the same server remains active
  const delRes = await callDispatch({
    method: "DELETE",
    path: `media-connections/${alexId}`,
    cookie,
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.body.ok, true);
  assert.equal(delRes.body.removed, true);
  assert.equal(delRes.body.provider, "silo");
  assert.match(delRes.body.guidance, /Silo profile disconnected/i);

  assert.equal(getMediaConnectionById(alexId), null);
  assert.equal(getMediaConnectionById(alexId, { includeDisabled: true }).status, "disabled");
  assert.equal(getMediaConnectionById(samId).status, "connected");
  assert.equal(listMediaConnections({ provider: "silo" }).length, 1);
});

test("fetchSiloPaged collects all items across multi-page cursor pagination and guards against repeated cursors", async () => {
  const seenCursors = [];
  const multiPageFetch = async (url) => {
    const parsed = new URL(String(url));
    const cursor = parsed.searchParams.get("cursor") || "";
    seenCursors.push(cursor);
    if (!cursor) {
      return Response.json({ items: [{ id: "1" }, { id: "2" }], page: { has_more: true, next_cursor: "c2" } });
    }
    if (cursor === "c2") {
      return Response.json({ items: [{ id: "3" }, { id: "4" }], next_cursor: "c3" });
    }
    if (cursor === "c3") {
      return Response.json({ items: [{ id: "5" }], next_cursor: "" });
    }
    throw new Error(`Unexpected cursor: ${cursor}`);
  };

  const result = await fetchSiloPaged("http://192.168.80.10:8090", "silo-key", {
    path: "/api/v2/user/libraries",
    fetchImpl: multiPageFetch,
  });
  assert.deepEqual(seenCursors, ["", "c2", "c3"]);
  assert.deepEqual(result.items.map((item) => item.id), ["1", "2", "3", "4", "5"]);
  assert.equal(result.nextCursor, "");

  // Do not present a truncated scan as complete.
  let loopCalls = 0;
  const loopingFetch = async (url) => {
    loopCalls += 1;
    const cursor = new URL(String(url)).searchParams.get("cursor") || "";
    if (!cursor) return Response.json({ items: [{ id: "a" }], next_cursor: "stuck" });
    return Response.json({ items: [{ id: "b" }], next_cursor: "stuck" });
  };
  await assert.rejects(fetchSiloPaged("http://192.168.80.10:8090", "silo-key", {
    path: "/api/v2/user/libraries",
    fetchImpl: loopingFetch,
  }), /invalid continuation cursor/);
  assert.equal(loopCalls, 2);
});

test("Account-level Silo API key prompts for profile selection, sends X-Profile-Id, filters restricted libraries, and connects multiple profiles with the same key", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock, calls } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  // 1. Connect without profileId -> 400 SILO_PROFILE_REQUIRED with profiles[]
  const needProfileConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-account-secret" },
  });
  assert.equal(needProfileConnect.statusCode, 400);
  assert.equal(needProfileConnect.body.ok, false);
  assert.equal(needProfileConnect.body.code, "SILO_PROFILE_REQUIRED");
  assert.deepEqual(
    needProfileConnect.body.profiles.map((p) => ({ id: p.id, name: p.name, isPrimary: p.isPrimary })),
    [
      { id: "prof-fam-main", name: "Main", isPrimary: true },
      { id: "prof-fam-kids", name: "Kids", isPrimary: false },
    ],
  );

  // 2. POST /api/test-connection without profileId -> 200 ok: true, needsProfileSelection: true
  const needProfileTest = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { type: "silo", url: "http://192.168.80.10:8090", apiKey: "silo-key-account-secret" },
  });
  assert.equal(needProfileTest.statusCode, 200);
  assert.equal(needProfileTest.body.ok, true);
  assert.equal(needProfileTest.body.needsProfileSelection, true);
  assert.equal(needProfileTest.body.profiles.length, 2);

  // 3. Connect first profile (Main) with account key + profileId
  calls.length = 0;
  const mainConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-account-secret", profileId: "prof-fam-main" },
  });
  assert.equal(mainConnect.statusCode, 200);
  assert.equal(mainConnect.body.ok, true);
  assert.equal(mainConnect.body.profile.profileId, "prof-fam-main");
  assert.deepEqual(mainConnect.body.libraries.map((l) => l.id), ["lib-home-movies", "lib-kids-movies"]);
  assert.ok(calls.some((c) => c.path === "/api/v2/user/libraries" && c.profileIdHeader === "prof-fam-main"));

  // 4. Connect second profile (Kids) with the SAME account key + profileId -> restricted libraries filtered
  calls.length = 0;
  const kidsConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: { url: "http://192.168.80.10:8090", apiKey: "silo-key-account-secret", profileId: "prof-fam-kids" },
  });
  assert.equal(kidsConnect.statusCode, 200);
  assert.equal(kidsConnect.body.ok, true);
  assert.equal(kidsConnect.body.profile.profileId, "prof-fam-kids");
  assert.notEqual(kidsConnect.body.connectionId, mainConnect.body.connectionId);
  assert.deepEqual(kidsConnect.body.libraries.map((l) => l.id), ["lib-kids-movies"]);
  assert.ok(calls.some((c) => c.path === "/api/v2/user/libraries" && c.profileIdHeader === "prof-fam-kids"));

  // 5. POST /api/test-connection by connectionId sends stored profileId cleanly
  calls.length = 0;
  const kidsTest = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: kidsConnect.body.connectionId },
  });
  assert.equal(kidsTest.statusCode, 200);
  assert.equal(kidsTest.body.ok, true);
  assert.equal(kidsTest.body.profileId, "prof-fam-kids");
  assert.ok(calls.some((c) => c.path === "/api/v2/user/libraries" && c.profileIdHeader === "prof-fam-kids"));

  // 6. Library discovery passes X-Profile-Id for account-key connections
  calls.length = 0;
  const kidsDisc = await callDispatch({
    method: "GET",
    path: `library-monitoring/${kidsConnect.body.connectionId}/libraries`,
    cookie,
  });
  assert.equal(kidsDisc.statusCode, 200);
  assert.ok(calls.some((c) => c.path === "/api/v2/user/libraries" && c.profileIdHeader === "prof-fam-kids"));
});

test("Silo primary API key with admin:monitor:read auto-detects monitoring access without duplicating credentials, while non-admin keys connect cleanly", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();

  // 1. Pre-connect test with single admin key -> auto-detects monitoring included
  const preTest = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: {
      type: "silo",
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-admin-allinone-secret",
    },
  });
  assert.equal(preTest.statusCode, 200);
  assert.equal(preTest.body.ok, true);
  assert.equal(preTest.body.monitoringOk, true);
  assert.equal(preTest.body.hasMonitoringKey, true);
  assert.equal(preTest.body.monitoringViaPrimaryKey, true);
  assert.equal(preTest.body.hasSeparateMonitoringKey, false);
  assert.equal(preTest.body.detail, "Silo profile verified (monitoring included)");

  // 2. Connect with single admin key -> auto-detects monitoringViaPrimaryKey and keeps server_credential_ciphertext NULL
  const adminConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-admin-allinone-secret",
    },
  });
  assert.equal(adminConnect.statusCode, 200);
  assert.equal(adminConnect.body.ok, true);
  assert.equal(adminConnect.body.hasMonitoringKey, true);
  assert.equal(adminConnect.body.monitoringViaPrimaryKey, true);
  assert.equal(adminConnect.body.hasSeparateMonitoringKey, false);
  assert.equal(adminConnect.body.connection.hasMonitoringKey, true);
  assert.equal(adminConnect.body.connection.monitoringViaPrimaryKey, true);
  assert.equal(adminConnect.body.connection.hasSeparateMonitoringKey, false);
  assert.ok(!JSON.stringify(adminConnect.body).includes("silo-key-admin-allinone-secret"));

  const adminConnId = adminConnect.body.connectionId;
  const rawAdminRow = db.prepare(
    "SELECT credential_ciphertext, server_credential_ciphertext FROM media_connections WHERE id = ?",
  ).get(adminConnId);
  assert.ok(rawAdminRow.credential_ciphertext);
  assert.equal(rawAdminRow.server_credential_ciphertext, null);

  // 3. Post-connect test by connectionId still detects monitoringViaPrimaryKey
  const savedTest = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { connectionId: adminConnId },
  });
  assert.equal(savedTest.statusCode, 200);
  assert.equal(savedTest.body.ok, true);
  assert.equal(savedTest.body.monitoringOk, true);
  assert.equal(savedTest.body.hasMonitoringKey, true);
  assert.equal(savedTest.body.monitoringViaPrimaryKey, true);
  assert.equal(savedTest.body.hasSeparateMonitoringKey, false);
  assert.equal(savedTest.body.detail, "Silo profile verified (monitoring included)");

  // 4. Runtime hydration resolves monitoringApiKey to primary key, while publicConnectionsConfig masks all secrets
  const storedConfig = await loadMediaConfig({ resolveConnections: false });
  const activeWithCreds = listMediaConnections({ provider: "silo", includeCredential: true });
  const hydrated = hydrateRuntimeConnections(storedConfig, { activeConnections: activeWithCreds });
  assert.equal(hydrated[adminConnId].apiKey, "silo-key-admin-allinone-secret");
  assert.equal(hydrated[adminConnId].monitoringApiKey, "silo-key-admin-allinone-secret");
  assert.equal(hydrated[adminConnId].hasMonitoringKey, true);
  assert.equal(hydrated[adminConnId].monitoringViaPrimaryKey, true);
  assert.equal(hydrated[adminConnId].hasSeparateMonitoringKey, false);

  const activePublic = listMediaConnections({ provider: "silo" });
  const pubConns = publicConnectionsConfig(storedConfig, activePublic);
  assert.equal(pubConns[adminConnId].hasMonitoringKey, true);
  assert.equal(pubConns[adminConnId].monitoringViaPrimaryKey, true);
  assert.equal(pubConns[adminConnId].hasSeparateMonitoringKey, false);
  assert.equal(pubConns[adminConnId].apiKey, undefined);
  assert.equal(pubConns[adminConnId].monitoringApiKey, undefined);
  assert.ok(!JSON.stringify(pubConns).includes("silo-key-admin-allinone-secret"));

  // 5. Regular non-admin key (403 on /api/v2/admin/users) connects cleanly with monitoring disabled
  const regularTest = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: {
      type: "silo",
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
    },
  });
  assert.equal(regularTest.statusCode, 200);
  assert.equal(regularTest.body.ok, true);
  assert.equal(regularTest.body.hasMonitoringKey, false);
  assert.equal(regularTest.body.monitoringViaPrimaryKey, false);
  assert.equal(regularTest.body.hasSeparateMonitoringKey, false);

  const regularConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
    },
  });
  assert.equal(regularConnect.statusCode, 200);
  assert.equal(regularConnect.body.ok, true);
  assert.equal(regularConnect.body.hasMonitoringKey, false);
  assert.equal(regularConnect.body.monitoringViaPrimaryKey, false);
  assert.equal(regularConnect.body.hasSeparateMonitoringKey, false);
});

test("POST /api/test-connection returns Silo libraries and POST /api/media-auth/silo/connect persists options and selected libraries in one step", async (t) => {
  const originalFetch = globalThis.fetch;
  const { fetchMock } = createSiloMockFetch();
  globalThis.fetch = fetchMock;
  t.after(async () => {
    await cleanupAllSiloConnections();
    globalThis.fetch = originalFetch;
    clearServerIdentityCache();
  });

  const cookie = adminCookie();
  const testRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: {
      type: "silo",
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
    },
  });
  assert.equal(testRes.statusCode, 200);
  assert.equal(testRes.body.ok, true);
  assert.equal(testRes.body.writebackAutoAvailable, false);
  assert.equal(testRes.body.writebackCheckReason, "unavailable");
  assert.deepEqual(testRes.body.libraries.map((lib) => lib.id), ["lib-home-movies", "lib-home-shows"]);

  let allowWebhookManage = true;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/v2/webhook-sync/capabilities") {
      return new Response(JSON.stringify({ enabled: true, available: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.pathname === "/api/v2/webhook-sync/connections") {
      return allowWebhookManage
        ? new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(JSON.stringify({ detail: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
    }
    return fetchMock(url, init);
  };

  const wbOkRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { type: "silo", url: "http://192.168.80.10:8090", apiKey: "silo-key-alex-secret" },
  });
  assert.equal(wbOkRes.statusCode, 200);
  assert.equal(wbOkRes.body.writebackAutoAvailable, true);
  assert.equal(wbOkRes.body.writebackCheckReason, "ok");

  allowWebhookManage = false;
  const wbForbiddenRes = await callDispatch({
    method: "POST",
    path: "test-connection",
    cookie,
    body: { type: "silo", url: "http://192.168.80.10:8090", apiKey: "silo-key-alex-secret" },
  });
  assert.equal(wbForbiddenRes.statusCode, 200);
  assert.equal(wbForbiddenRes.body.writebackAutoAvailable, false);
  assert.equal(wbForbiddenRes.body.writebackCheckReason, "forbidden");
  globalThis.fetch = fetchMock;

  const badLibConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      selectedLibraryIds: ["lib-does-not-exist"],
    },
  });
  assert.equal(badLibConnect.statusCode, 400);
  assert.equal(badLibConnect.body.code, "INVALID_LIBRARY_SELECTION");

  const connectRes = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-alex-secret",
      serverName: "Living Room Silo",
      syncPreset: "source_only",
      fastLocal: true,
      selectedLibraryIds: ["lib-home-movies"],
    },
  });
  assert.equal(connectRes.statusCode, 200);
  assert.equal(connectRes.body.ok, true);
  const connId = connectRes.body.connectionId;

  const cfgRes = await callDispatch({ method: "GET", path: "config", cookie });
  assert.equal(cfgRes.statusCode, 200);
  const conn = cfgRes.body.config.connections[connId];
  assert.equal(conn.serverName, "Living Room Silo");
  assert.equal(conn.sync.preset, "source_only");
  assert.equal(conn.pacing.fastLocal, true);
  assert.equal(conn.pacing.profile, "fast");
  assert.deepEqual(conn.libraryMonitoring.selectedIds, ["lib-home-movies"]);
  assert.equal(cfgRes.body.config.libraryMonitoring.connections[connId].hasSelectedLibraries, true);

  // Invalid webhookUrl on connect fails with 400 before creating a connection
  const badWebhookConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-sam-secret",
      webhookUrl: "http://192.168.80.10:8090/not-a-webhook/abc",
    },
  });
  assert.equal(badWebhookConnect.statusCode, 400);
  assert.equal(badWebhookConnect.body.code, "SILO_INVALID_WEBHOOK_URL");

  // Silo's Copy button uses the browser's address. Plekt only ever posts to the connected server.
  const webhookPosts = [];
  const beforeWebhooks = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    if (!target.pathname.startsWith("/api/v2/webhook-sync/webhooks/")) return beforeWebhooks(url, init);
    webhookPosts.push({ url: target.href, body: JSON.parse(init.body) });
    return new Response("{}", { status: target.pathname.endsWith("/unknown") ? 404 : 200, headers: { "Content-Type": "application/json" } });
  };
  const connectionsBefore = listMediaConnections().length;
  const unknownWebhook = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090", apiKey: "silo-key-sam-secret", externalUserId: "plekt:custom-sam",
      webhookUrl: "https://silo.public.example/api/v2/webhook-sync/webhooks/unknown",
    },
  });
  assert.equal(unknownWebhook.statusCode, 400);
  assert.equal(unknownWebhook.body.code, "SILO_WEBHOOK_NOT_FOUND");
  assert.equal(listMediaConnections().length, connectionsBefore);

  // Valid manual webhookUrl + externalUserId persists on connect in one step
  const webhookConnect = await callDispatch({
    method: "POST",
    path: "media-auth/silo/connect",
    cookie,
    body: {
      url: "http://192.168.80.10:8090",
      apiKey: "silo-key-sam-secret",
      selectedLibraryIds: ["lib-sam-tv"],
      webhookUrl: "http://192.168.80.10:8090/api/v2/webhook-sync/webhooks/manual-secret-123",
      externalUserId: "plekt:custom-sam",
    },
  });
  assert.equal(webhookConnect.statusCode, 200);
  assert.equal(webhookConnect.body.writeback.configured, true);
  assert.equal(webhookConnect.body.writeback.mode, "manual");
  assert.equal(webhookConnect.body.writeback.externalUserId, "plekt:custom-sam");
  assert.deepEqual(webhookPosts.map((post) => post.url), [
    "http://192.168.80.10:8090/api/v2/webhook-sync/webhooks/unknown",
    "http://192.168.80.10:8090/api/v2/webhook-sync/webhooks/manual-secret-123",
  ]);

  const saveManual = (webhookUrl) => callDispatch({
    method: "POST", path: "media-auth/silo/writeback", cookie,
    body: { connectionId: webhookConnect.body.connectionId, action: "save_manual", webhookUrl },
  });
  const refused = await saveManual("/api/v2/webhook-sync/webhooks/unknown");
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.code, "SILO_WEBHOOK_NOT_FOUND");
  const pathOnly = await saveManual("/api/v2/webhook-sync/webhooks/path-only");
  assert.equal(pathOnly.statusCode, 200);
  assert.equal(pathOnly.body.announced, true);
  assert.equal(webhookPosts.at(-1).url, "http://192.168.80.10:8090/api/v2/webhook-sync/webhooks/path-only");
});
