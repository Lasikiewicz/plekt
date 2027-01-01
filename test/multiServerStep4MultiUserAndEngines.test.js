// Step 4 Batch 1B tests: multi-server user linking, personal+linked coexistence,
// Force Sync multi-server targeting, multi-server playlists, match reports,
// stats serverBreakdown, and onboarding multi-connection payloads.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-ms-step4-1b-");
process.env.ROLE = "web";

const { AUTH } = await import("../server/src/appConfig.js");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, listMediaConnections, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
const { addUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addLink, listLinksForUser, plexSetupState } = await import("../server/src/utils/userLinks.js");
const { __setServerPeopleFetcher, loadAdminServerConfig, loadServerPeople } = await import("../server/src/utils/serverPeople.js");
const { hasPersonalConnection, needsOwnWebhook, publicLinkedState, withInheritedLibraryMonitoring } = await import("../server/src/utils/linkedProviderConfig.js");
const { handleUserSetup, userMediaServers } = await import("../server/src/routes/userSetup.js");
const { buildForceSyncPlan, collectServerWatchedItems, normalizeScope } = await import("../server/src/utils/forceSyncPlanner.js");
const { listAllSyncLibraries } = await import("../server/src/utils/syncConnectionRouting.js");
const { handlePersonalMedia, playlistPayload, playlistProviderAvailability } = await import("../server/src/routes/personal.js");
const { listPlaylistImportCandidates } = await import("../server/src/utils/playlistImport.js");
const { readPlaylistRuleGenres } = await import("../server/src/utils/playlistRuleEngine.js");
const { buildSyncMatchReport, buildUnresolvedSyncMatchReport } = await import("../server/src/utils/syncMatchReport.js");
const { getWatchStats, insertWatchRecord, mediaKeyFor } = await import("../server/src/utils/dataRepo.js");
const { importCollectionBatch } = await import("../server/src/utils/backup.js");
const { statsPayloadForPeriod } = await import("../server/src/utils/statsPayload.js");
const { handleSetupImport, handleSetupStatus } = await import("../server/src/routes/onboarding.js");
const { saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");

const HOST = "localhost:5056";

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeReq({ method = "GET", body = null, query = {}, cookies = {}, apiKey = "" } = {}) {
  const headers = {
    host: HOST,
    origin: `http://${HOST}`,
    "sec-fetch-site": "same-origin",
    ...(apiKey ? { "x-api-key": apiKey } : {}),
  };
  return {
    method,
    headers,
    query,
    body: body && typeof body === "object" ? body : body,
    cookies,
    get(name) { return headers[String(name).toLowerCase()] || ""; },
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

const cookieOf = (token) => ({ [sessionCookieName()]: token });

let installCookies;
let plexHomeConn;
let plexStudioConn;
let embyHomeConn;
let embyCabinConn;
let embyFriendConn;

const realFetch = globalThis.fetch;
__setOutboundDnsLookupForTest(async () => { throw new Error("no dns in tests"); });

test.after(() => {
  globalThis.fetch = realFetch;
  __setServerPeopleFetcher(null);
  __setOutboundDnsLookupForTest(null);
});

test.before(async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: Buffer.from(JSON.stringify({ username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" })) }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  installCookies = cookieOf(signSession("rootadmin"));
  addUserAccount({ dataDir, name: "maya", password: "MayaPassword123!" });

  await runAsAdmin(async () => {
    const plexDev = getOrCreatePlexAuthDevice();
    const embyDev = getOrCreateAuthDevice("emby");

    plexHomeConn = saveMediaConnection({
      provider: "plex",
      baseUrl: "https://plex-home.example.test:32400",
      serverId: "plex-srv-home",
      serverName: "Home Plex",
      authDeviceId: plexDev.id,
      remoteUserId: "1",
      remoteUsername: "rootadmin",
      authKind: "plex_legacy",
      credential: "ADMIN-PLEX-HOME",
      serverOwned: true,
    });
    plexStudioConn = saveMediaConnection({
      provider: "plex",
      baseUrl: "https://plex-studio.example.test:32400",
      serverId: "plex-srv-studio",
      serverName: "Studio Plex",
      authDeviceId: plexDev.id,
      remoteUserId: "1",
      remoteUsername: "rootadmin",
      authKind: "plex_legacy",
      credential: "ADMIN-PLEX-STUDIO",
      serverOwned: true,
    });

    embyHomeConn = saveMediaConnection({
      provider: "emby",
      baseUrl: "https://emby-home.example.test",
      serverId: "emby-srv-home",
      serverName: "Home Emby",
      authDeviceId: embyDev.id,
      remoteUserId: "admin-home",
      remoteUsername: "AdminHome",
      authKind: "emby_user",
      credential: "EMBY-HOME-TOKEN",
      serverOwned: true,
    });
    embyCabinConn = saveMediaConnection({
      provider: "emby",
      baseUrl: "https://emby-cabin.example.test",
      serverId: "emby-srv-cabin",
      serverName: "Cabin Emby",
      authDeviceId: embyDev.id,
      remoteUserId: "admin-cabin",
      remoteUsername: "AdminCabin",
      authKind: "emby_user",
      credential: "EMBY-CABIN-TOKEN",
      serverOwned: true,
    });
    // Non-owned friend Emby server must be excluded from admin user-discovery.
    embyFriendConn = saveMediaConnection({
      provider: "emby",
      baseUrl: "https://emby-friend.example.test",
      serverId: "emby-srv-friend",
      serverName: "Friend Emby",
      authDeviceId: embyDev.id,
      remoteUserId: "guest-admin",
      remoteUsername: "GuestAdmin",
      authKind: "emby_user",
      credential: "EMBY-FRIEND-TOKEN",
      serverOwned: false,
    });

    await saveMediaConfig({
      connections: {
        [embyHomeConn.id]: {
          connectionId: embyHomeConn.id,
          provider: "emby",
          serverId: "emby-srv-home",
          serverName: "Home Emby",
          serverOwned: true,
          libraryMonitoring: { serverId: "emby-srv-home", serverName: "Home Emby", revision: 2, selectedIds: ["lib-home-1"], selectedLibraries: [{ id: "lib-home-1", name: "Movies" }] },
        },
        [embyCabinConn.id]: {
          connectionId: embyCabinConn.id,
          provider: "emby",
          serverId: "emby-srv-cabin",
          serverName: "Cabin Emby",
          serverOwned: true,
        },
        [embyFriendConn.id]: {
          connectionId: embyFriendConn.id,
          provider: "emby",
          serverId: "emby-srv-friend",
          serverName: "Friend Emby",
          serverOwned: false,
        },
      },
    });
  });
});

// ---------------------------------------------------------------------------
// 1. Multi-server serverPeople discovery across 2 admin-owned servers
// ---------------------------------------------------------------------------
test("serverPeople discovers users across 2 admin-owned Emby servers and excludes friend-shared servers", async () => {
  __setServerPeopleFetcher(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "emby-home.example.test" && url.pathname === "/Users") {
      return jsonResp([
        { Id: "admin-home", Name: "AdminHome", Policy: { IsAdministrator: true } },
        { Id: "home-maya", Name: "Maya", Policy: { IsAdministrator: false } },
      ]);
    }
    if (url.hostname === "emby-cabin.example.test" && url.pathname === "/Users") {
      return jsonResp([
        { Id: "admin-cabin", Name: "AdminCabin", Policy: { IsAdministrator: true } },
        { Id: "cabin-leo", Name: "Leo", Policy: { IsAdministrator: false } },
      ]);
    }
    if (url.hostname === "emby-friend.example.test") {
      throw new Error("Friend server should not be queried for admin server people");
    }
    return jsonResp({}, 404);
  });

  const admin = await loadAdminServerConfig();
  assert.equal(admin.servers.emby.length, 2, "only the 2 owned Emby servers are included");
  assert.equal(admin.servers.plex.length, 2, "both owned Plex servers are included");

  const result = await loadServerPeople();
  assert.equal(result.emby.configured, true);
  assert.equal(result.emby.servers.length, 2);
  assert.deepEqual(
    result.emby.servers.map((srv) => [srv.connectionId, srv.serverId, srv.serverName]),
    [
      [embyHomeConn.id, "emby-srv-home", "Home Emby"],
      [embyCabinConn.id, "emby-srv-cabin", "Cabin Emby"],
    ],
  );
  const mayaPerson = result.emby.people.find((p) => p.remoteUserId === "home-maya");
  const leoPerson = result.emby.people.find((p) => p.remoteUserId === "cabin-leo");
  assert.equal(mayaPerson.connectionId, embyHomeConn.id);
  assert.equal(mayaPerson.serverName, "Home Emby");
  assert.equal(leoPerson.connectionId, embyCabinConn.id);
  assert.equal(leoPerson.serverName, "Cabin Emby");
  assert.equal(result.servers.filter((s) => s.provider === "emby").length, 2);
});

// ---------------------------------------------------------------------------
// 2. Multi-server Plex linking + Decision #5 personal/admin coexistence
// ---------------------------------------------------------------------------
test("plexSetupState and userSetup support multiple admin Plex servers and side-by-side personal+linked servers", async () => {
  const mayaCtx = { name: "maya", role: "user", dataDir: tenantDataDir("maya", dataDir) };

  // Non-admin Maya adds her own personal friend Plex & friend Emby servers.
  let mayaFriendPlex;
  let mayaFriendEmby;
  await runWithUserContext(mayaCtx, () => {
    const plexDev = getOrCreatePlexAuthDevice();
    const embyDev = getOrCreateAuthDevice("emby");
    mayaFriendPlex = saveMediaConnection({
      provider: "plex",
      baseUrl: "https://maya-friend-plex.example.test:32400",
      serverId: "plex-srv-maya-friend",
      serverName: "Maya Friend Plex",
      authDeviceId: plexDev.id,
      remoteUserId: "505",
      remoteUsername: "maya_plex",
      authKind: "plex_legacy",
      credential: "MAYA-FRIEND-PLEX-TOKEN",
      serverOwned: false,
    });
    mayaFriendEmby = saveMediaConnection({
      provider: "emby",
      baseUrl: "https://maya-friend-emby.example.test",
      serverId: "emby-srv-maya-friend",
      serverName: "Maya Friend Emby",
      authDeviceId: embyDev.id,
      remoteUserId: "maya-friend-uid",
      remoteUsername: "MayaFriend",
      authKind: "emby_user",
      credential: "MAYA-FRIEND-EMBY-TOKEN",
      serverOwned: false,
    });
  });

  // Admin links Maya to BOTH Home Emby and Cabin Emby alongside her personal Emby server!
  addLink("maya", { provider: "emby", serverId: "emby-srv-home", remoteUserId: "home-maya", remoteUsername: "Maya" });
  addLink("maya", { provider: "emby", serverId: "emby-srv-cabin", remoteUserId: "cabin-maya", remoteUsername: "MayaCabin" });

  // Mock Plex OAuth flow where Maya's Plex account sees BOTH admin Plex servers in one sign-in.
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "clients.plex.tv" || url.hostname === "plex.tv") {
      if (url.pathname === "/api/v2/pins") return jsonResp({ id: 4242, code: "MULTI2", expiresIn: 600 });
      if (url.pathname === "/api/v2/pins/4242") return jsonResp({ id: 4242, authToken: "MAYA-PLEX-OAUTH" });
      if (url.pathname === "/api/v2/user") return jsonResp({ id: 505, username: "maya_plex" });
      if (url.pathname === "/api/v2/resources") {
        return jsonResp([
          { product: "Plex Media Server", provides: "server", clientIdentifier: "plex-srv-home", name: "Home Plex", owned: false, accessToken: "MAYA-HOME-TOK", connections: [{ uri: "https://plex-home.example.test:32400" }] },
          { product: "Plex Media Server", provides: "server", clientIdentifier: "plex-srv-studio", name: "Studio Plex", owned: false, accessToken: "MAYA-STUDIO-TOK", connections: [{ uri: "https://plex-studio.example.test:32400" }] },
        ]);
      }
    }
    if (url.hostname === "plex-home.example.test" && url.pathname === "/identity") {
      return jsonResp({ MediaContainer: { machineIdentifier: "plex-srv-home" } });
    }
    if (url.hostname === "plex-studio.example.test" && url.pathname === "/identity") {
      return jsonResp({ MediaContainer: { machineIdentifier: "plex-srv-studio" } });
    }
    return jsonResp({ error: `unexpected ${url}` }, 599);
  };

  const startRes = makeRes();
  await handleUserSetup(makeReq({ method: "POST", cookies: installCookies }), startRes, "users/maya/plex/link");
  assert.equal(startRes.statusCode, 200);
  const flowId = startRes.body.flowId;

  const pollRes = makeRes();
  await handleUserSetup(makeReq({ method: "GET", cookies: installCookies }), pollRes, `users/maya/plex/link/${flowId}`);
  assert.equal(pollRes.statusCode, 200);
  assert.equal(pollRes.body.serverAccessible, true);
  assert.equal(pollRes.body.accessibleServers.length, 2);

  const completeRes = makeRes();
  await handleUserSetup(makeReq({ method: "POST", body: Buffer.from("{}"), cookies: installCookies }), completeRes, `users/maya/plex/link/${flowId}`);
  assert.equal(completeRes.statusCode, 200, JSON.stringify(completeRes.body));
  assert.equal(completeRes.body.links.length, 2);

  // Verify Maya's personal friend Plex AND personal friend Emby were NOT wiped!
  await runWithUserContext(mayaCtx, async () => {
    const plexConns = listMediaConnections({ provider: "plex" });
    assert.equal(plexConns.length, 3, "Maya keeps her personal friend Plex + both admin-linked Plex servers");
    assert.ok(plexConns.some((c) => c.id === mayaFriendPlex.id));

    const links = listLinksForUser("maya");
    const setupState = plexSetupState({
      links,
      connections: plexConns,
      adminServerIds: ["plex-srv-home", "plex-srv-studio", "plex-srv-third"],
    });
    assert.equal(setupState.state, "linked");
    assert.equal(setupState.linked, true);
    assert.deepEqual(setupState.linkedServerIds, ["plex-srv-home", "plex-srv-studio"]);
    assert.deepEqual(setupState.pendingServerIds, ["plex-srv-third"]);
    assert.equal(setupState.links.length, 2);

    // Decision #5 checks in linkedProviderConfig
    const stored = await loadMediaConfig({ resolveConnections: false });
    assert.equal(hasPersonalConnection("emby", stored.emby, { serverId: "emby-srv-maya-friend" }), true);
    assert.equal(hasPersonalConnection("emby", stored.emby, { serverId: "emby-srv-home" }), false);
    assert.equal(publicLinkedState("emby", stored.emby, { serverId: "emby-srv-home" }).linkedViaAdmin, true);
    assert.equal(await needsOwnWebhook(() => loadMediaConfig({ resolveConnections: false })), true);

    const inherited = await withInheritedLibraryMonitoring(stored, loadMediaConfig);
    assert.ok(inherited.connections["linked:emby:emby-srv-home"], "admin-linked Home Emby present in connections");
    assert.ok(inherited.connections["linked:emby:emby-srv-cabin"], "admin-linked Cabin Emby present in connections");
    assert.deepEqual(inherited.connections["linked:emby:emby-srv-home"].adminLibraryMonitoring.selectedIds, ["lib-home-1"]);

    // userMediaServers returns ALL admin-linked AND personal/friend servers side-by-side!
    const adminCfg = await loadAdminServerConfig();
    const servers = await userMediaServers(links, setupState, {}, adminCfg, {});
    const embyEntries = servers.filter((s) => s.provider === "emby");
    const plexEntries = servers.filter((s) => s.provider === "plex");
    assert.equal(embyEntries.length, 3, "1 personal friend Emby + 2 admin-linked Emby servers");
    assert.ok(embyEntries.some((s) => s.connectionId === mayaFriendEmby.id && s.linkedViaAdmin === false));
    assert.ok(embyEntries.some((s) => s.connectionId === "linked:emby:emby-srv-home" && s.linkedViaAdmin === true && s.serverName === "Home Emby"));
    assert.ok(embyEntries.some((s) => s.connectionId === "linked:emby:emby-srv-cabin" && s.linkedViaAdmin === true && s.serverName === "Cabin Emby"));
    assert.equal(plexEntries.length, 3, "1 personal friend Plex + 2 admin-linked Plex servers");
    assert.ok(plexEntries.some((s) => s.connectionId === mayaFriendPlex.id && s.linkedViaAdmin === false));
    assert.equal(plexEntries.filter((s) => s.linkedViaAdmin === true).length, 2);
  });

  // Verify GET users/setup-status includes Maya's side-by-side connections and multi-server plexSetup
  const statusRes = makeRes();
  await handleUserSetup(makeReq({ method: "GET", cookies: installCookies }), statusRes, "users/setup-status");
  assert.equal(statusRes.statusCode, 200);
  const mayaStatus = statusRes.body.users.find((u) => u.username === "maya");
  assert.equal(mayaStatus.plexSetup.linked, true);
  assert.deepEqual(mayaStatus.plexSetup.linkedServerIds.sort(), ["plex-srv-home", "plex-srv-studio"]);
  assert.equal(mayaStatus.connections.length, 6);
  assert.equal(statusRes.body.adminServers.length, 4);
});

// ---------------------------------------------------------------------------
// 3. Force Sync multi-server targeting + listAllSyncLibraries
// ---------------------------------------------------------------------------
test("forceSyncPlanner builds distinct per-connection targets across 2 Plex servers and honors connectionIds scope", async () => {
  const multiConfig = {
    connections: {
      "plex-home": {
        connectionId: "plex-home",
        provider: "plex",
        baseUrl: "http://plex-home.invalid:32400",
        token: "tok-home",
        serverId: "srv-home",
        serverName: "Home Plex",
        serverOwned: true,
        disabled: false,
        forceSyncEnabled: true,
        sync: { preset: "bidirectional" },
      },
      "plex-friend": {
        connectionId: "plex-friend",
        provider: "plex",
        baseUrl: "http://plex-friend.invalid:32400",
        token: "tok-friend",
        serverId: "srv-friend",
        serverName: "Friend Plex",
        serverOwned: false,
        disabled: false,
        forceSyncEnabled: true,
        sync: { preset: "bidirectional" },
      },
    },
  };

  const arrivalKey = mediaKeyFor({ title: "Arrival", type: "movie", ids: { tmdb: "329865" } });
  const historyRows = [{
    id: "h-1",
    media_key: arrivalKey,
    title: "Arrival",
    media_type: "movie",
    tmdb_id: "329865",
    sync_action: "watched",
    watched_at: "2026-07-18T12:00:00.000Z",
  }];

  // Movie is already watched on Home Plex, NOT watched on Friend Plex.
  const collected = await collectServerWatchedItems(multiConfig, {
    clients: {
      fetchPlexWatchedItems: async (cfg) => {
        if (cfg.serverId === "srv-home") {
          return [{ title: "Arrival", type: "movie", viewCount: 1, lastViewedAt: 1752840000, Guid: [{ id: "tmdb://329865" }] }];
        }
        return [];
      },
    },
  });

  assert.equal(collected.scannedConnections.length, 2);
  const plan = buildForceSyncPlan({ ...collected, config: multiConfig, historyRows });
  assert.equal(plan.actions.length, 1, "only Friend Plex needs mark_played");
  assert.equal(plan.actions[0].target, "plex");
  assert.equal(plan.actions[0].connectionId, "plex-friend");
  assert.equal(plan.actions[0].serverId, "srv-friend");
  assert.equal(plan.actions[0].serverName, "Friend Plex");
  assert.equal(plan.actions[0].serverOwned, false);
  assert.equal(plan.summary.byConnection["plex-friend"].additive, 1);

  // Scope filter to connectionIds: ["plex-home"] only scans Home Plex -> 0 actions!
  const scopedScope = normalizeScope({
    connectionIds: ["plex-home"],
    libraries: [{ server: "plex", connectionId: "plex-home", id: "1", name: "Movies" }],
  });
  assert.deepEqual(scopedScope.connectionIds, ["plex-home"]);
  assert.equal(scopedScope.libraries[0].connectionId, "plex-home");

  const scopedCollected = await collectServerWatchedItems(multiConfig, {
    scope: scopedScope,
    clients: {
      listPlexLibraries: async () => [{ id: "1", title: "Movies" }],
      fetchPlexWatchedItems: async (cfg) => {
        assert.equal(cfg.serverId, "srv-home", "only scoped connection should be fetched");
        return [{ title: "Arrival", type: "movie", viewCount: 1, lastViewedAt: 1752840000, Guid: [{ id: "tmdb://329865" }] }];
      },
    },
  });
  assert.equal(scopedCollected.scannedConnections.length, 1);
  assert.equal(scopedCollected.scannedConnections[0].connectionId, "plex-home");

  // listAllSyncLibraries returns libraries tagged per connectionId & serverName
  const libsPayload = await listAllSyncLibraries(multiConfig, {
    listPlexLibraries: async (cfg) => [{ id: "1", name: `Movies on ${cfg.serverName}` }],
  });
  assert.equal(libsPayload.libraries.length, 2);
  assert.deepEqual(
    libsPayload.libraries.map((l) => [l.connectionId, l.serverName]).sort(),
    [["plex-friend", "Friend Plex"], ["plex-home", "Home Plex"]],
  );
});

// ---------------------------------------------------------------------------
// 4. Playlists multi-server targeting, availability isolation, import & rule genres
// ---------------------------------------------------------------------------
test("playlists target 2 Plex connections independently without clobbering availability and tag import/rule genres", async () => {
  const avail = await playlistProviderAvailability();
  assert.ok(Array.isArray(avail.providers));
  assert.ok(Array.isArray(avail.connections));
  const plexConns = avail.connections.filter((c) => c.provider === "plex");
  assert.equal(plexConns.length, 2);

  // Create playlist targeting BOTH Plex connections via targetConnections
  const createRes = makeRes();
  await handlePersonalMedia(makeReq({
    method: "POST",
    apiKey: AUTH.apiKey,
    body: {
      action: "list-create",
      name: "Dual Plex Mix",
      kind: "movie",
      targetConnections: [plexHomeConn.id, plexStudioConn.id],
    },
  }), createRes);
  assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
  const listId = createRes.body.list.id;
  assert.equal(createRes.body.list.providers.length, 2);

  // Add an item and insert per-connection availability rows with DIFFERENT statuses
  const addRes = makeRes();
  await handlePersonalMedia(makeReq({
    method: "POST",
    apiKey: AUTH.apiKey,
    body: { action: "list-add", list_id: listId, media_type: "movie", tmdb_id: "550", title: "Fight Club" },
  }), addRes);
  assert.equal(addRes.statusCode, 200);
  const mediaKey = addRes.body.media_key;

  const now = Date.now();
  db.prepare(`INSERT INTO personal_list_item_availability (list_id, media_key, provider, connection_id, status, reason, checked_at)
    VALUES (?, ?, 'plex', ?, 'available', '', ?), (?, ?, 'plex', ?, 'missing', 'Not in Studio library', ?)`).run(
    listId, mediaKey, plexHomeConn.id, now,
    listId, mediaKey, plexStudioConn.id, now,
  );

  const listRow = db.prepare("SELECT * FROM personal_lists WHERE id = ?").get(listId);
  const byId = new Map(avail.connections.map((c) => [c.connectionId, c]));
  const payload = playlistPayload(listRow, byId);
  const item = payload.items[0];
  assert.equal(item.availabilityByConnection[plexHomeConn.id].status, "available");
  assert.equal(item.availabilityByConnection[plexStudioConn.id].status, "missing");
  assert.equal(item.availabilityByConnection[plexStudioConn.id].reason, "Not in Studio library");

  // Update playlist to keep ONLY plexHomeConn.id (deselects plexStudioConn.id independently)
  const updateRes = makeRes();
  await handlePersonalMedia(makeReq({
    method: "POST",
    apiKey: AUTH.apiKey,
    body: { action: "list-update", list_id: listId, providers: [plexHomeConn.id] },
  }), updateRes);
  assert.equal(updateRes.statusCode, 200);
  const remainingTargets = db.prepare("SELECT provider, connection_id FROM personal_list_targets WHERE list_id = ? AND desired_state = 'present'").all(listId);
  assert.deepEqual(remainingTargets, [{ provider: "plex", connection_id: plexHomeConn.id }]);

  // listPlaylistImportCandidates & readPlaylistRuleGenres support optional connectionId and tag serverName
  const runtimeCfg = await loadMediaConfig();
  const importCandidates = await listPlaylistImportCandidates({
    config: runtimeCfg,
    connectionId: plexStudioConn.id,
    clientFor: () => ({
      fetchPlaylists: async (cfg) => [{ id: "rp-1", title: `Favorites (${cfg.serverName})`, smart: false, itemCount: 1 }],
      fetchPlaylistItems: async () => [{ type: "movie" }],
    }),
  });
  assert.equal(importCandidates.apps.length, 1);
  assert.equal(importCandidates.apps[0].connectionId, plexStudioConn.id);
  assert.equal(importCandidates.apps[0].serverName, "Studio Plex");
  assert.equal(importCandidates.apps[0].playlists[0].connectionId, plexStudioConn.id);
  assert.equal(importCandidates.apps[0].playlists[0].serverName, "Studio Plex");

  const genresResult = await readPlaylistRuleGenres({
    kind: "movie",
    config: runtimeCfg,
    connectionId: plexHomeConn.id,
    readCatalogues: async () => ({
      plex: {
        status: "ok",
        items: [{ media_type: "movie", genres: ["Sci-Fi"], genre_keys: ["sciencefiction"] }],
      },
    }),
  });
  assert.equal(genresResult.connectionId, plexHomeConn.id);
  assert.equal(genresResult.serverName, "Home Plex");
  assert.equal(genresResult.connections[0].connectionId, plexHomeConn.id);
  assert.equal(genresResult.connections[0].serverName, "Home Plex");
});

// ---------------------------------------------------------------------------
// 5. Sync Match Report, Stats serverBreakdown, and Onboarding multi-connection
// ---------------------------------------------------------------------------
test("syncMatchReport, stats serverBreakdown, and onboarding expose per-connection summaries", async () => {
  // Match report per connectionId with serverName
  const matchRows = [
    {
      id: "r1",
      title: "Lost Signal",
      media_type: "movie",
      media_key: "movie:title:lost-signal",
      watched_at: "2026-08-01T10:00:00.000Z",
      sync_dispatch_json: JSON.stringify({
        v: 1,
        origin: "emby",
        status: "partial",
        targets: [
          { target: "plex", connectionId: plexHomeConn.id, serverId: "plex-srv-home", serverName: "Home Plex", status: "success", detail: "200 OK" },
          { target: "plex", connectionId: plexStudioConn.id, serverId: "plex-srv-studio", serverName: "Studio Plex", status: "skipped", detail: "No matching item found" },
        ],
      }),
    },
  ];
  const report = buildSyncMatchReport(matchRows);
  assert.equal(report.platforms.plex.rowCount, 1);
  assert.equal(report.connections.length, 1);
  assert.equal(report.connections[0].connectionId, plexStudioConn.id);
  assert.equal(report.connections[0].serverName, "Studio Plex");
  assert.equal(report.connections[0].rowCount, 1);
  const unresolved = buildUnresolvedSyncMatchReport(matchRows);
  assert.equal(unresolved.connections.length, 1);
  assert.equal(unresolved.connections[0].connectionId, plexStudioConn.id);

  // Stats serverBreakdown grouped by source_connection_id with resolved serverName and runtimeMinutes
  importCollectionBatch("tmdbMetadataCache", [[438631, 155], [329865, 116]].map(([id, runtime]) => ({
    id: `movie_${id}`,
    data: { tmdbId: id, mediaType: "movie", details: { id, runtime, overview: "A long overview. ".repeat(50) } },
  })));
  assert.equal(db.prepare("SELECT typeof(details) AS type FROM tmdb_metadata_cache WHERE id = 'movie_438631'").get().type, "blob");
  await insertWatchRecord({
    title: "Dune",
    media_type: "movie",
    watched_at: "2026-08-01T12:00:00.000Z",
    source: "plex",
    source_connection_id: plexHomeConn.id,
    source_server_id: "plex-srv-home",
    tmdb_id: "438631",
  });
  await insertWatchRecord({
    title: "Arrival",
    media_type: "movie",
    watched_at: "2026-08-02T12:00:00.000Z",
    source: "plex",
    source_connection_id: plexStudioConn.id,
    source_server_id: "plex-srv-studio",
    tmdb_id: "329865",
  });
  bumpDataVersion("test-stats-breakdown");

  const stats = await getWatchStats();
  assert.equal(stats.serverBreakdown.length, 2);
  const homeStat = stats.serverBreakdown.find((s) => s.connectionId === plexHomeConn.id);
  const studioStat = stats.serverBreakdown.find((s) => s.connectionId === plexStudioConn.id);
  assert.equal(homeStat.serverName, "Home Plex");
  assert.equal(homeStat.provider, "plex");
  assert.equal(homeStat.count, 1);
  assert.equal(homeStat.runtimeMinutes, 155);
  assert.equal(studioStat.serverName, "Studio Plex");
  assert.equal(studioStat.runtimeMinutes, 116);

  const shaped = statsPayloadForPeriod(stats, "all");
  assert.equal(shaped.serverBreakdown.length, 2);
  assert.equal(shaped.reports.all.serverBreakdown.length, 2);

  // Onboarding setup status returns all configured connections, and setup/import accepts connectionId
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", currentStep: "imports" });
  const setupRes = makeRes();
  await handleSetupStatus(makeReq({ method: "GET", apiKey: AUTH.apiKey }), setupRes);
  assert.equal(setupRes.statusCode, 200);
  assert.ok(Array.isArray(setupRes.body.connections));
  assert.equal(setupRes.body.connections.length, 5, "2 Plex + 3 Emby connections exposed in onboarding");
  assert.ok(setupRes.body.connections.some((c) => c.connectionId === plexStudioConn.id && c.serverName === "Studio Plex" && c.serverOwned === true && c.connected === true));
  assert.ok(setupRes.body.connections.some((c) => c.connectionId === embyFriendConn.id && c.serverOwned === false));

  // Cancel import by connectionId succeeds and resolves provider
  const cancelRes = makeRes();
  await handleSetupImport(makeReq({
    method: "POST",
    apiKey: AUTH.apiKey,
    body: { action: "cancel", connectionId: plexStudioConn.id },
  }), cancelRes);
  assert.equal(cancelRes.statusCode, 200, JSON.stringify(cancelRes.body));
  assert.equal(cancelRes.body.ok, true);
  assert.equal(cancelRes.body.connectionId, plexStudioConn.id);
  assert.equal(cancelRes.body.provider, "plex");

  // Unknown connectionId returns 404
  const badRes = makeRes();
  await handleSetupImport(makeReq({
    method: "POST",
    apiKey: AUTH.apiKey,
    body: { action: "cancel", connectionId: "non-existent-conn" },
  }), badRes);
  assert.equal(badRes.statusCode, 404);
  assert.equal(badRes.body.code, "CONNECTION_NOT_FOUND");
});
