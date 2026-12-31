// The Fast Local-Network Sync and Mirror switches in a server's own settings.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "55".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
const root = makeTempDataDir("plekt-server-sync-switches-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { dispatch } = await import("../server/src/index.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { loadMediaConfig, loadRuntimeState, saveMediaConfig, setRuntimeState } = await import("../server/src/utils/configStore.js");
const { getConnectionPacingProfile, isConnectionFastLocal, isUpNextMirrorOn } = await import("../server/src/utils/connectionConfig.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { previewUpNextMirror, upNextMirrorsWaiting } = await import("../server/src/utils/upNextMirror.js");
const { recordUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
const { syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { buildUpNextRailReport } = await import("../server/src/utils/upNextRailReport.js");
const { acquireOutboundSlot, outboundGovernorTelemetry, resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const { failoverPlexBaseUrl, rememberPlexResourceConnections } = await import("../server/src/utils/plexConnectionFailover.js");

let sessionCookie = "";
auth.setSessionCookie({ cookie: (name) => { sessionCookie = name; } }, "probe");
const cookies = { [sessionCookie]: auth.signSession(AUTH.username, { role: "admin" }) };
async function api(method, body = null) {
  const headers = { host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
  const req = { method, path: "/api/config", originalUrl: "/api/config", url: "/api/config", query: {}, body, headers, cookies, ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" }, get: (name) => headers[String(name).toLowerCase()] || "" };
  const res = { statusCode: 200, body: null, set: () => res, status: (code) => { res.statusCode = code; return res; },
    send: (text) => { res.body = text ? JSON.parse(text) : null; return res; } };
  await dispatch(req, res);
  return res;
}

const addEmby = (id, port) => saveMediaConnection({
  provider: "emby", baseUrl: `http://emby.test:${port}`, serverId: id, serverName: id,
  authDeviceId: getOrCreateAuthDevice("emby", { deviceName: "Plekt" }).id,
  remoteUserId: `user-${id}`, remoteUsername: "me", authKind: "emby_user", credential: `key-${id}`,
});
const main = addEmby("main", 8096);
const extra = addEmby("extra", 8097);

function stored(change) {
  const data = JSON.parse(db.prepare("SELECT data FROM settings WHERE id = 'mediaConfig'").get().data);
  change(data);
  db.prepare("UPDATE settings SET data = ?, updated_at = updated_at + 1 WHERE id = 'mediaConfig'").run(JSON.stringify(data));
}
const mirrorOnly = (id, on) => ({ connections: { [id]: { provider: "emby", upNextMirror: on } } });
const shown = async () => (await api("GET")).body.config.upNextMirrors.emby;
async function previewToken() {
  for (const feed of ["resume", "next_up"]) recordUpNextProviderFeed("emby", feed, []);
  const preview = await previewUpNextMirror(await loadMediaConfig(), "emby", { items: [], builtAt: Date.now() });
  assert.equal(preview.complete, true);
  return preview.token;
}
async function profileOf(url) {
  (await acquireOutboundSlot(url))();
  const { port } = new URL(url);
  return outboundGovernorTelemetry().destinations.find(({ host }) => host.endsWith(`:${port}`))?.profile;
}

test.beforeEach(async () => {
  db.prepare("DELETE FROM settings").run();
  resetOutboundGovernor();
  await setRuntimeState({ "upNextMirrorApproved:emby": null, "upNextMirrorPreview:emby": null });
  await saveMediaConfig({ upNextSync: { enabled: true }, emby: { disabled: false } });
});
test.after(() => { resetOutboundGovernor(); db.close(); });

test("Fast Local-Network Sync works per server, and earlier saves keep the app-wide profile", async () => {
  await saveMediaConfig({ pacing: { profile: "gentle" }, connections: {
    [main.id]: { provider: "emby", pacing: { profile: "fast", fastLocal: true } },
    [extra.id]: { provider: "emby", pacing: { profile: "standard", fastLocal: false } },
  } });
  const config = await loadMediaConfig();
  assert.deepEqual([isConnectionFastLocal(config, main.id), getConnectionPacingProfile(config, extra.id)], [true, "gentle"]);
  assert.deepEqual([await profileOf("http://emby.test:8096"), await profileOf("http://emby.test:8097")], ["fast", "gentle"]);

  await saveMediaConfig({ connections: { [main.id]: { pacing: { profile: null, fastLocal: false } } } });
  await loadMediaConfig({ resolveConnections: false });
  assert.equal(await profileOf("http://emby.test:8096"), "fast", "a load without the servers changes nothing");
  await loadMediaConfig();
  assert.equal(await profileOf("http://emby.test:8096"), "gentle");
});

test("a server entered by hand and another user's own server are paced too", async () => {
  await saveMediaConfig({ jellyfin: { baseUrl: "http://jf.test:8920", apiKey: "k", userId: "u", authMode: "manual" },
    connections: { "legacy:jellyfin": { provider: "jellyfin", pacing: { fastLocal: true } } } });
  await loadMediaConfig();
  assert.equal(await profileOf("http://jf.test:8920"), "fast");

  const bob = { name: "bob", role: "user", dataDir: path.join(root, "users", "bob") };
  await runWithUserContext(bob, async () => {
    await saveMediaConfig({ emby: { baseUrl: "http://bob.test:9096", apiKey: "k", userId: "u", authMode: "manual" },
      connections: { "legacy:emby": { provider: "emby", pacing: { fastLocal: true } } } });
    await loadMediaConfig();
  });
  await loadMediaConfig();
  assert.deepEqual([await profileOf("http://bob.test:9096"), await profileOf("http://jf.test:8920")], ["fast", "fast"]);
});

test("Plex keeps its pacing when requests move to another address", async () => {
  const plex = saveMediaConnection({ provider: "plex", baseUrl: "http://plex.test:32400", serverId: "plex-1", serverName: "Plex",
    authDeviceId: getOrCreatePlexAuthDevice({ deviceName: "Plekt" }).id, remoteUserId: "p", remoteUsername: "me", authKind: "plex_legacy", credential: "t", serverOwned: true });
  await saveMediaConfig({ connections: { [plex.id]: { provider: "plex", pacing: { fastLocal: true } } } });
  const config = await loadMediaConfig();
  rememberPlexResourceConnections(plex.id, { clientIdentifier: "plex-1", connections: [{ uri: "http://10.0.0.9:32401", local: true }] });
  const next = await failoverPlexBaseUrl(config.plex, "http://plex.test:32400", {
    fetchImpl: async () => Response.json({ MediaContainer: { machineIdentifier: "plex-1" } }),
  });
  assert.equal(next, "http://10.0.0.9:32401");
  assert.equal(await profileOf(next), "fast");
  db.prepare("DELETE FROM media_connections WHERE id = ?").run(plex.id);
});

test("a config load that ends after a user was removed does not register their servers again", async () => {
  const { setOutboundServers, outboundServersRevision } = await import("../server/src/utils/outboundGovernor.js");
  const { closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
  const gone = { name: "gone", role: "user", dataDir: path.join(root, "users", "gone") };
  await runWithUserContext(gone, async () => {
    await saveMediaConfig({ emby: { baseUrl: "http://gone.test:9196", apiKey: "k", userId: "u", authMode: "manual" },
      connections: { "legacy:emby": { provider: "emby", pacing: { fastLocal: true } } } });
    await loadMediaConfig();
    assert.equal(await profileOf("http://gone.test:9196"), "fast");
    const load = loadMediaConfig();
    closeTenantDatabase(gone.dataDir);
    await load.catch(() => null);
  });
  assert.notEqual(await profileOf("http://gone.test:9196"), "fast");
  setOutboundServers(gone.dataDir, [{ url: "http://gone.test:9196", choice: "fast" }], { revision: outboundServersRevision(gone.dataDir) });
  assert.equal(await profileOf("http://gone.test:9196"), "fast", "a later load of a new user with the same folder does");
  closeTenantDatabase(gone.dataDir);
});

test("the main server's own Mirror choice comes before the app-wide one", () => {
  const config = { emby: { connectionId: "a" }, connections: { a: {}, b: { upNextMirror: true } }, upNextSync: { mirror: { emby: true, silo: true } } };
  assert.equal(isUpNextMirrorOn(config, "emby"), true);
  config.connections.a.upNextMirror = false;
  assert.equal(isUpNextMirrorOn(config, "emby"), false);
  config.upNextSync.mirror.emby = false;
  delete config.connections.a.upNextMirror;
  assert.equal(isUpNextMirrorOn(config, "emby"), false, "an extra server's switch counts for nothing");
  assert.equal(isUpNextMirrorOn({ jellyfin: { baseUrl: "x" }, manualServerSettings: { "legacy:jellyfin": { upNextMirror: true } } }, "jellyfin"), true);
  assert.equal(isUpNextMirrorOn(config, "silo"), false);
});

test("a Mirror saved as on without a preview waits, and other settings can still be saved", async () => {
  stored((data) => { data.connections = { [main.id]: { provider: "emby", upNextMirror: true } }; });
  assert.deepEqual(await shown(), { connectionId: main.id, on: true, waiting: true });

  const saved = await api("POST", { connections: { [main.id]: { provider: "emby", serverName: "Main", upNextMirror: true, seerrInclude: false } } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.config.connections[main.id].seerrInclude, false);
  assert.equal(saved.body.config.upNextMirrors.emby.waiting, true, "saving something else approves nothing");
  assert.doesNotMatch(JSON.stringify(saved.body.config.upNextMirrors), /key-main|user-main|token/);

  assert.equal((await api("POST", { ...mirrorOnly(main.id, true), upNextMirrorPreview: { emby: "made-up" } })).statusCode, 409);
  const accepted = await api("POST", { ...mirrorOnly(main.id, true), upNextMirrorPreview: { emby: await previewToken() } });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.body.config.upNextMirrors.emby, { connectionId: main.id, on: true, waiting: false });
});

test("switching Mirror on needs an accepted preview through every field, and again after switching it off", async () => {
  const byId = { upNextSync: { mirrorByConnection: { [main.id]: true } } };
  for (const body of [mirrorOnly(main.id, true), byId, { upNextSync: { mirror: { emby: true } } }, mirrorOnly(extra.id, true)]) {
    assert.equal((await api("POST", body)).statusCode, 409);
  }
  assert.equal((await shown()).on, false, "a refused save changes nothing");

  const token = await previewToken();
  assert.equal((await api("POST", { ...mirrorOnly(main.id, true), upNextMirrorPreview: { emby: token } })).statusCode, 200);
  assert.deepEqual(upNextMirrorsWaiting(await loadMediaConfig(), await loadRuntimeState()), []);
  assert.equal((await api("POST", mirrorOnly(main.id, false))).statusCode, 200);
  assert.equal((await loadRuntimeState())["upNextMirrorApproved:emby"], null);
  assert.equal((await api("POST", { ...mirrorOnly(main.id, true), upNextMirrorPreview: { emby: token } })).statusCode, 409, "a used preview cannot be used again");
  assert.equal((await api("POST", mirrorOnly(main.id, true))).statusCode, 409);
});

test("an approved app-wide Mirror keeps working and an off switch on the server stops it", async () => {
  assert.equal((await api("POST", { upNextSync: { mirror: { emby: true } }, upNextMirrorPreview: { emby: await previewToken() } })).statusCode, 200);
  assert.deepEqual(await shown(), { connectionId: main.id, on: true, waiting: false });
  assert.equal((await api("POST", mirrorOnly(main.id, true))).statusCode, 200, "it is already on and approved");
  assert.equal((await shown()).waiting, false);
  assert.equal((await api("POST", mirrorOnly(main.id, false))).statusCode, 200);
  assert.equal((await shown()).on, false);
  assert.equal((await api("POST", { connections: { [main.id]: { provider: "emby", upNextMirror: null } } })).statusCode, 409, "back to the app-wide choice is switching it on");
});

test("a push never hides for a waiting Mirror and does after its preview is accepted", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const { recordUpNextDismissal } = await import("../server/src/utils/upNextDismissals.js");
  const { normalizeUpNextCandidate } = await import("../server/src/utils/upNextIdentity.js");
  const { completeUpNextProviderFeed, startUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
  const item = { Id: "ep-1", Type: "Episode", Name: "E1", SeriesId: "show-1", SeriesName: "Hide Me", ParentIndexNumber: 1, IndexNumber: 1,
    SeriesProviderIds: { Tvdb: "777" }, ProviderIds: { Tvdb: "77701" }, UserData: { Played: false, PlaybackPositionTicks: 0 } };
  const hidden = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (options.method === "POST" && url.pathname.includes("/HideFromResume")) { hidden.push(url.pathname); return new Response(null, { status: 204 }); }
    const resume = url.pathname.includes("/Items/Resume") || url.searchParams.get("Filters") === "IsResumable";
    return Response.json({ Items: resume && !hidden.length ? [item] : url.searchParams.get("Ids")?.includes("show-1")
      ? [{ Id: "show-1", Type: "Series", Name: "Hide Me", ProviderIds: { Tvdb: "777" } }] : [] });
  };
  recordUpNextDismissal(normalizeUpNextCandidate({ provider: "emby", feed_kind: "resume", provider_item_id: "ep-1", media_type: "episode",
    show_title: "Hide Me", season: 1, episode: 1, show_tvdb_id: "777" }), { now: Date.now() - 30_000 });
  const seed = () => {
    const at = Date.now() - 60 * 60_000;
    for (const [feed, items] of [["resume", []], ["resume", [{ ...item, show_ids: { tvdb: "777" } }]], ["next_up", []]]) {
      completeUpNextProviderFeed("emby", feed, startUpNextProviderFeed("emby", feed, { now: at }), items, { now: at, triggerAutoSync: false });
    }
  };
  const push = async () => {
    seed();
    const config = await loadMediaConfig();
    config.emby = { ...config.emby, libraryMonitoringEnforced: false, monitoredLibraryIds: null };
    return syncUpNextToProviders({ desiredItems: [], builtAt: Date.now() - 10_000, config, providers: ["emby"] });
  };
  stored((data) => { data.connections = { [main.id]: { provider: "emby", upNextMirror: true } }; });
  const waiting = await push();
  assert.equal(hidden.length, 0);
  assert.match(JSON.stringify(waiting.railReport), /until you accept its preview/);

  assert.equal((await api("POST", { ...mirrorOnly(main.id, true), upNextMirrorPreview: { emby: await previewToken() } })).statusCode, 200);
  await push();
  assert.equal(hidden.length, 1);
});

test("the rail report says why Mirror does nothing", () => {
  const config = { emby: { connectionId: "a" }, connections: { a: { upNextMirror: true } } };
  const item = (id, title) => ({ provider_item_id: id, media_type: "episode", title, show_title: title, season: 1, episode: 1, show_tmdb_id: id });
  const report = (options) => buildUpNextRailReport({
    desiredItems: [item("1", "One"), item("2", "Two")], providers: ["emby"], config, cachedShows: [],
    feeds: [{ provider: "emby", feed_kind: "resume", status: "succeeded", items: [item("2", "Two"), item("1", "One")] }], ...options,
  }).providers.emby.order;
  assert.match(report({ mirrorWaiting: ["emby"] }).reason, /until you accept its preview/);
  assert.equal(report({ mirrorWaiting: ["emby"] }).mirror_enabled, false);
  assert.match(report({ config: {} }).reason, /ordering is turned off for emby/);
  assert.equal(report({}).mirror_enabled, true);
});

test("an accepted Mirror follows a Plex server that Plekt moves to another address, and nothing else", async () => {
  const mirror = await import("../server/src/utils/upNextMirror.js");
  const PLEX_ID = "plex-conn";
  const plex = (extra = {}) => ({ plex: { baseUrl: "http://plex.test:32400", connectionId: PLEX_ID, serverId: "srv", remoteUserId: "p", ...extra } });
  const approval = (value) => ({ "upNextMirrorApproved:plex": value });
  const approved = (value, config) => mirror.upNextMirrorDestinationApproved(config, approval(value), "plex");
  const moved = plex({ baseUrl: "http://10.0.0.9:32401" });
  const current = mirror.upNextMirrorDestination(plex(), "plex");
  assert.equal(approved(current, moved), true);
  for (const change of [{ connectionId: "other" }, { serverId: "other" }, { remoteUserId: "other" }]) assert.equal(approved(current, plex(change)), false);
  assert.equal(await mirror.createUpNextDestinationCheck(plex(), async () => moved)("plex"), true, "a push that is running goes on");

  // Saved by an earlier version, with the address.
  const old = JSON.stringify(["http://plex.test:32400", PLEX_ID, "p"]);
  assert.equal(approved(old, plex()), true);
  assert.equal(approved(old, moved), false, "the address is not known to be the same server");
  rememberPlexResourceConnections(PLEX_ID, { clientIdentifier: "srv", connections: [{ uri: "http://plex.test:32400" }, { uri: "http://10.0.0.9:32401", local: true }] });
  assert.equal(approved(old, moved), true);
  for (const change of [{ connectionId: "other" }, { serverId: "other" }, { remoteUserId: "other" }]) assert.equal(approved(old, { plex: { ...moved.plex, ...change } }), false);
  assert.equal(mirror.sameUpNextMirrorOrder(JSON.stringify([old, ["1", "2"]]), moved, "plex", ["1", "2"]), true, "the same order is not sent again");
  assert.equal(mirror.sameUpNextMirrorOrder(JSON.stringify([old, ["1", "2"]]), moved, "plex", ["2", "1"]), false);
  assert.equal(mirror.sameUpNextMirrorOrder(undefined, moved, "plex", []), false);

  await setRuntimeState(approval(old));
  await mirror.renewUpNextMirrorApprovals(moved, await loadRuntimeState());
  assert.equal((await loadRuntimeState())["upNextMirrorApproved:plex"], current);
  await setRuntimeState(approval(null));

  const byHand = { plex: { baseUrl: "http://a.test", token: "t", serverId: "srv", authMode: "manual" } };
  const byHandKey = mirror.upNextMirrorDestination(byHand, "plex");
  assert.equal(approved(byHandKey, { plex: { ...byHand.plex, baseUrl: "http://b.test" } }), false, "a server entered by hand is its address");
});

test("switching Mirror off also ends an approval for another address", async () => {
  await setRuntimeState({ "upNextMirrorApproved:emby": JSON.stringify(["http://old.test", main.id, "user-main"]) });
  stored((data) => { data.connections = { [main.id]: { provider: "emby", upNextMirror: true } }; });
  assert.equal((await shown()).waiting, true);
  assert.equal((await api("POST", mirrorOnly(main.id, false))).statusCode, 200);
  assert.equal((await loadRuntimeState())["upNextMirrorApproved:emby"], null);
});

test("the rail report does not send a user to settings an administrator-linked server does not have", () => {
  const item = { provider_item_id: "1", media_type: "episode", title: "One", show_title: "One", season: 1, episode: 1, show_tmdb_id: "1" };
  const second = { ...item, provider_item_id: "2", title: "Two", show_title: "Two", show_tmdb_id: "2" };
  const report = (options) => buildUpNextRailReport({
    desiredItems: [item, second], providers: ["emby"], cachedShows: [], config: { emby: { linkedViaAdmin: true, serverId: "s" }, upNextSync: { mirror: { emby: true } } },
    feeds: [{ provider: "emby", feed_kind: "resume", status: "succeeded", items: [second, item] }], ...options,
  }).providers.emby.order;
  assert.match(report({ mirrorWaiting: ["emby"] }).reason, /administrator linked this server/);
  assert.doesNotMatch(report({ mirrorWaiting: ["emby"] }).reason, /in that server's settings/);
  assert.equal(report({}).mirror_enabled, true, "an accepted app-wide choice is reported as on");
});
