// "Add users from your server" step 2 task (d): plays by linked people arriving
// on the install administrator's webhook are processed in the linked user's
// context (server/src/utils/webhookUserRouting.js).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-webhook-user-routing-");

const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim } = await import("../server/src/utils/auth.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
const { addLink } = await import("../server/src/utils/userLinks.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { insertWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { recordOutboundPlayedMarks } = await import("../server/src/utils/syncOrchestrator.js");
const { parsePlexWebhook } = await import("../server/src/utils/parsers.js");
const { otherPlektUserOwningServerAccount } = await import("../server/src/utils/serverAccountClaims.js");

const JF_SERVER = "jf-server-1";
// Jellyfin user IDs: links and settings hold the compact form, the plugin's
// webhook sends the GUID with dashes.
const ANNA_ID = "a0a0a0a0b1b1c2c2d3d3e4e4e4e4e4e4";
const BOB_ID = "b0b0b0b0b1b1c2c2d3d3e4e4e4e4e4e4";
const STRANGER_ID = "c0c0c0c0b1b1c2c2d3d3e4e4e4e4e4e4";
const ADMIN_JF_ID = "d0d0d0d0b1b1c2c2d3d3e4e4e4e4e4e4";
const EMBY_SERVER = "emby-server-1";
const ERIK_EMBY_ID = "e0e0e0e0b1b1c2c2d3d3e4e4e4e4e4e4";
const ADMIN_EMBY_ID = "f0f0f0f0b1b1c2c2d3d3e4e4e4e4e4e4";
// Fay's own Jellyfin account: a personal connection in Fay's data. Gus holds an
// older link to the same account (made before links checked for that).
const FAY_ID = "1a1a1a1ab1b1c2c2d3d3e4e4e4e4e4e4";
const dashed = (id) => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
const PLEX_SERVER = "plex-machine-1";

const outboundCalls = [];
const realFetch = globalThis.fetch;
__setOutboundDnsLookupForTest(async () => { throw new Error("no dns in tests"); });
globalThis.fetch = async (input) => {
  outboundCalls.push(String(input));
  return new Response(JSON.stringify({ error: "offline" }), { status: 599, headers: { "content-type": "application/json" } });
};
test.after(() => {
  globalThis.fetch = realFetch;
  __setOutboundDnsLookupForTest(null);
});

const ctx = (name) => ({ name, role: "user", dataDir: tenantDataDir(name, dataDir) });

function responseCapture() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    set(headers) { Object.assign(this.headers, typeof headers === "object" ? headers : {}); return this; },
    send(body) { this.body = JSON.parse(body); return this; },
  };
}

function jsonWebhook(body) {
  const headers = { "content-type": "application/json", "x-plekt-webhook-secret": AUTH.webhookSecret };
  return { method: "POST", query: {}, body, headers, get: (name) => headers[String(name).toLowerCase()] || "" };
}

function plexWebhook(payload) {
  const headers = { "content-type": "application/x-www-form-urlencoded", "x-plekt-webhook-secret": AUTH.webhookSecret };
  const raw = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  return { method: "POST", query: {}, rawBody: Buffer.from(raw), headers, get: (name) => headers[String(name).toLowerCase()] || "" };
}

function jellyfinPlay({ userId, tmdb, title, itemId, event = "PlaybackStop" }) {
  return {
    ServerId: JF_SERVER,
    UserId: dashed(userId),
    LibraryContext: { Version: 1, ServerId: JF_SERVER, ItemId: itemId, LibraryId: "jf-lib-1", ResolutionStatus: "resolved" },
    NotificationType: event,
    PlayedToCompletion: true,
    Item: { Id: itemId, Type: "Movie", Name: title, ProviderIds: { Tmdb: tmdb } },
  };
}

function plexPlay({ accountId, username, tmdb, title }) {
  return {
    event: "media.scrobble",
    Account: { id: accountId, title: username },
    Server: { uuid: PLEX_SERVER, title: "Home Plex" },
    Player: { title: "TV", uuid: "player-1" },
    Metadata: { type: "movie", title, ratingKey: `rk-${tmdb}`, librarySectionID: 1, Guid: [{ id: `tmdb://${tmdb}` }] },
  };
}

async function send(req) {
  const res = responseCapture();
  await handleWebhook(req, res);
  return res;
}

function watchRows(context, tmdb) {
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE tmdb_id=?").get(String(tmdb)).n;
  return context ? runWithUserContext(context, count) : runAsAdmin(count);
}

test.before(async () => {
  const claimRes = responseCapture();
  const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin" };
  await handleAuthClaim({
    method: "POST", headers, query: {}, cookies: {},
    body: Buffer.from(JSON.stringify({ username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" })),
    get: (name) => headers[String(name).toLowerCase()],
  }, Object.assign(claimRes, { cookie() { return this; }, setHeader() {}, json(payload) { this.body = payload; return this; } }));
  for (const name of ["anna", "bob", "cara", "dina", "erik", "fay", "gus"]) addUserAccount({ dataDir, name, password: `${name}Password123!` });

  await runAsAdmin(async () => {
    await saveMediaConfig({
      jellyfin: { baseUrl: "https://jf.example.test", apiKey: "JF-SECRET-KEY", userId: ADMIN_JF_ID, authMode: "manual" },
      emby: { baseUrl: "https://emby.example.test", apiKey: "EMBY-SECRET-KEY", userId: ADMIN_EMBY_ID, authMode: "manual" },
    });
    saveProviderLibraryMonitoring("emby", { serverId: EMBY_SERVER, selectedIds: ["emby-lib-1"] });
    saveProviderLibraryMonitoring("jellyfin", { serverId: JF_SERVER, selectedIds: ["jf-lib-1"] });
    saveProviderLibraryMonitoring("plex", { serverId: PLEX_SERVER, selectedIds: ["1"] });
    const device = getOrCreatePlexAuthDevice();
    saveMediaConnection({ provider: "plex", baseUrl: "https://plex.example.test:32400", serverId: PLEX_SERVER, serverName: "Home Plex", authDeviceId: device.id, remoteUserId: "5000", remoteUsername: "rootadmin", authKind: "plex_legacy", credential: "ADMIN-PLEX-TOKEN" });
  });

  addLink("anna", { provider: "jellyfin", serverId: JF_SERVER, remoteUserId: ANNA_ID, remoteUsername: "Anna" });
  addLink("bob", { provider: "jellyfin", serverId: JF_SERVER, remoteUserId: BOB_ID, remoteUsername: "Bob" });
  // Bob also has his own Jellyfin connection (for example through a plugin
  // "Additional user" row), so that is his one route for Jellyfin plays.
  await runWithUserContext(ctx("bob"), () => saveMediaConfig({
    jellyfin: { baseUrl: "https://jf.example.test", apiKey: "BOB-OWN-KEY", userId: BOB_ID, authMode: "manual" },
  }));
  // Cara is linked through Link Plex: her own Plex connection on the
  // administrator's server and a Plex link with her plex.tv account ID.
  addLink("cara", { provider: "plex", serverId: PLEX_SERVER, remoteUserId: "777", remoteUsername: "cara" });
  await runWithUserContext(ctx("cara"), async () => {
    const device = getOrCreatePlexAuthDevice();
    saveMediaConnection({ provider: "plex", baseUrl: "https://plex.example.test:32400", serverId: PLEX_SERVER, serverName: "Home Plex", authDeviceId: device.id, remoteUserId: "777", remoteUsername: "cara", authKind: "plex_legacy", credential: "CARA-PLEX-TOKEN" });
    saveProviderLibraryMonitoring("plex", { serverId: PLEX_SERVER, selectedIds: ["1"] });
  });
  // Dina is linked through Link Plex too but has not chosen Plex libraries, so
  // hers follow the administrator's.
  addLink("dina", { provider: "plex", serverId: PLEX_SERVER, remoteUserId: "888", remoteUsername: "dina" });
  await runWithUserContext(ctx("dina"), async () => {
    const device = getOrCreatePlexAuthDevice();
    saveMediaConnection({ provider: "plex", baseUrl: "https://plex.example.test:32400", serverId: PLEX_SERVER, serverName: "Home Plex", authDeviceId: device.id, remoteUserId: "888", remoteUsername: "dina", authKind: "plex_legacy", credential: "DINA-PLEX-TOKEN" });
  });
  addLink("erik", { provider: "emby", serverId: EMBY_SERVER, remoteUserId: ERIK_EMBY_ID, remoteUsername: "Erik" });
  await runWithUserContext(ctx("fay"), async () => {
    const device = getOrCreateAuthDevice("jellyfin");
    saveMediaConnection({ provider: "jellyfin", baseUrl: "https://jf.example.test", serverId: JF_SERVER, serverName: "Home Jellyfin", authDeviceId: device.id, remoteUserId: FAY_ID, remoteUsername: "Fay", authKind: "jellyfin_user", credential: "FAY-JF-TOKEN" });
    saveProviderLibraryMonitoring("jellyfin", { serverId: JF_SERVER, selectedIds: ["jf-lib-1"] });
  });
  addLink("gus", { provider: "jellyfin", serverId: JF_SERVER, remoteUserId: FAY_ID, remoteUsername: "Fay" });
});

function reviewRows(context, title) {
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM manual_watch_reviews WHERE title=?").get(title).n;
  return context ? runWithUserContext(context, count) : runAsAdmin(count);
}

test("the Plex webhook parser keeps Account.id as a string next to the username", async () => {
  const media = await parsePlexWebhook(new Map([["payload", JSON.stringify(plexPlay({ accountId: 777, username: "cara", tmdb: "1", title: "Parsed" }))]]));
  assert.equal(media.accountId, "777");
  assert.equal(media.user, "cara");
});

test("a linked person's Jellyfin play lands only in the linked user, once", async () => {
  const play = () => jsonWebhook(jellyfinPlay({ userId: ANNA_ID, tmdb: "910001", title: "Routed Movie", itemId: "jf-item-1" }));
  const first = await send(play());
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.ignored, undefined, JSON.stringify(first.body));
  assert.equal(watchRows(ctx("anna"), "910001"), 1, JSON.stringify(first.body));
  assert.equal(watchRows(null, "910001"), 0, "the administrator gets nothing");
  const telemetry = runWithUserContext(ctx("anna"), () => db.prepare("SELECT sync_dispatch_telemetry AS t FROM watch_history WHERE tmdb_id='910001'").get().t);
  assert.ok(telemetry, "the routed watch carries settled dispatch telemetry, as on the user's own webhook");

  const again = await send(play());
  assert.equal(again.statusCode, 200);
  assert.equal(watchRows(ctx("anna"), "910001"), 1, "replaying the same event does not duplicate");
  assert.equal(watchRows(null, "910001"), 0);
});

test("an unlinked person's play is still dropped, and the administrator's own play stays with the administrator", async () => {
  const stranger = await send(jsonWebhook(jellyfinPlay({ userId: STRANGER_ID, tmdb: "910002", title: "Stranger Movie", itemId: "jf-item-2" })));
  assert.deepEqual(stranger.body, { ok: true, ignored: true, reason: "User mismatch" });
  for (const name of ["anna", "bob", "cara"]) assert.equal(watchRows(ctx(name), "910002"), 0);
  assert.equal(watchRows(null, "910002"), 0);

  const own = await send(jsonWebhook(jellyfinPlay({ userId: ADMIN_JF_ID, tmdb: "910003", title: "Admin Movie", itemId: "jf-item-3" })));
  assert.equal(own.statusCode, 200, JSON.stringify(own.body));
  assert.equal(watchRows(null, "910003"), 1);
  assert.equal(watchRows(ctx("anna"), "910003"), 0);
});

test("a linked user with a personal Jellyfin connection: routed Jellyfin plays are ignored", async () => {
  const res = await send(jsonWebhook(jellyfinPlay({ userId: BOB_ID, tmdb: "910004", title: "Bob Movie", itemId: "jf-item-4" })));
  assert.deepEqual(res.body, { ok: true, ignored: true, reason: "User mismatch" });
  assert.equal(watchRows(ctx("bob"), "910004"), 0);
  assert.equal(watchRows(null, "910004"), 0);
});

test("Plex routes by Account.id, never by username", async () => {
  const sameNameOtherId = await send(plexWebhook(plexPlay({ accountId: 4242, username: "cara", tmdb: "920001", title: "Name Only" })));
  assert.deepEqual(sameNameOtherId.body, { ok: true, ignored: true, reason: "User mismatch" });
  assert.equal(watchRows(ctx("cara"), "920001"), 0);
  assert.equal(watchRows(null, "920001"), 0);

  const renamed = await send(plexWebhook(plexPlay({ accountId: 777, username: "cara-renamed", tmdb: "920002", title: "Id Match" })));
  assert.equal(renamed.statusCode, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.ignored, undefined, JSON.stringify(renamed.body));
  assert.equal(watchRows(ctx("cara"), "920002"), 1);
  assert.equal(watchRows(null, "920002"), 0);
});

test("the Plex owner's plays (local account 1 or the administrator's own ID) are never routed", async () => {
  for (const [accountId, tmdb] of [[1, "920003"], [5000, "920004"]]) {
    const res = await send(plexWebhook(plexPlay({ accountId, username: "someone-else", tmdb, title: `Owner ${tmdb}` })));
    assert.equal(res.body.reason, "User mismatch", JSON.stringify(res.body));
    assert.equal(watchRows(ctx("cara"), tmdb), 0);
  }
});

test("a Plekt-side played write for a linked Jellyfin user echoes back on the administrator's webhook without a new watch or a dispatch", async () => {
  const media = { title: "Echo Linked Movie", type: "movie", mediaType: "movie", ids: { tmdb: "930001" }, isValid: true };
  await runWithUserContext(ctx("anna"), async () => {
    const record = await insertWatchRecord({ title: media.title, media_type: "movie", tmdb_id: "930001", watched_at: "2026-11-30T08:00:00.000Z", source: "manual" });
    await upsertPlaystateForMedia(media, "watched", record.record.watched_at);
    await recordOutboundPlayedMarks(media, ["jellyfin"], createLoopStore());
  });
  const before = outboundCalls.length;
  const res = await send(jsonWebhook({
    ...jellyfinPlay({ userId: ANNA_ID, tmdb: "930001", title: media.title, itemId: "jf-item-echo", event: "ItemMarkPlayed" }),
    PlayedToCompletion: undefined,
    Item: { Id: "jf-item-echo", Type: "Movie", Name: media.title, ProviderIds: { Tmdb: "930001" }, UserData: { Played: true, LastPlayedDate: "2026-11-30T08:01:00.000Z" } },
  }));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.skipped, true, JSON.stringify(res.body));
  assert.match(res.body.reason, /outbound mark/i);
  assert.equal(watchRows(ctx("anna"), "930001"), 1, "no new watch row for the echo");
  assert.equal(watchRows(null, "930001"), 0);
  assert.deepEqual(outboundCalls.slice(before).filter((url) => /trakt|simkl/i.test(url)), [], "no Trakt or Simkl dispatch");
});

test("a routed Plex play lands for a linked user with no Plex library choices of their own (the administrator's apply)", async () => {
  const res = await send(plexWebhook(plexPlay({ accountId: 888, username: "dina", tmdb: "920010", title: "Follows Admin Libraries" })));
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.skipped, undefined, JSON.stringify(res.body));
  assert.equal(watchRows(ctx("dina"), "920010"), 1, JSON.stringify(res.body));
  assert.equal(watchRows(null, "920010"), 0);
});

// Emby's own webhook shape (Event / UserId / Item), as the Emby plugin sends it.
test("a linked person's Emby play lands only in the linked user, once", async () => {
  const play = () => jsonWebhook({
    Event: "playback.stop",
    ServerId: EMBY_SERVER,
    UserId: ERIK_EMBY_ID,
    PlayedToCompletion: true,
    LibraryContext: { Version: 1, ServerId: EMBY_SERVER, ItemId: "emby-item-1", LibraryId: "emby-lib-1", ResolutionStatus: "resolved" },
    Item: { Id: "emby-item-1", Type: "Movie", Name: "Emby Routed Movie", ProviderIds: { Tmdb: "940001" } },
  });
  const first = await send(play());
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(watchRows(ctx("erik"), "940001"), 1, JSON.stringify(first.body));
  assert.equal(watchRows(null, "940001"), 0);
  await send(play());
  assert.equal(watchRows(ctx("erik"), "940001"), 1);
});

// The observed failure: a Plekt write for Fay marked her own Jellyfin account
// played. Jellyfin sent the change to Fay's own webhook and to the
// administrator's, where Gus's older link to the same account routed it to Gus
// as a new played flag, leaving a manual review there.
test("one Jellyfin account is one Plekt user's: another user's own connection is reported by ID, dashed or not", () => {
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: JF_SERVER, remoteUserId: dashed(FAY_ID) }, { exceptUser: "gus" }), "fay");
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: JF_SERVER, remoteUserId: FAY_ID }, { exceptUser: "fay" }), "", "the owner may link their own account");
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: "other-server", remoteUserId: FAY_ID }, { exceptUser: "gus" }), "", "another server's account is a different account");
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: JF_SERVER, remoteUserId: ANNA_ID }, { exceptUser: "gus" }), "");
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: JF_SERVER, remoteUserId: BOB_ID, baseUrl: "https://jf.example.test/" }, { exceptUser: "anna" }), "bob", "a manual connection on the same server URL counts");
  assert.equal(otherPlektUserOwningServerAccount("jellyfin", { serverId: JF_SERVER, remoteUserId: BOB_ID }, { exceptUser: "anna" }), "", "without the server URL a manual connection cannot be matched");
});

test("two Plekt users, same title: a confirmed Jellyfin echo of one user's write creates no watch or review in either, and the other user's own play still lands", async () => {
  const title = "Shared Echo Movie";
  const media = { title, type: "movie", mediaType: "movie", ids: { tmdb: "950001" }, isValid: true };
  await runWithUserContext(ctx("fay"), async () => {
    const record = await insertWatchRecord({ title, media_type: "movie", tmdb_id: "950001", watched_at: "2026-12-01T12:27:15.367Z", source: "plex" });
    await upsertPlaystateForMedia(media, "watched", record.record.watched_at);
    await recordOutboundPlayedMarks(media, ["jellyfin"], createLoopStore());
  });
  const echo = (userId) => ({
    ...jellyfinPlay({ userId, tmdb: "950001", title, itemId: "jf-item-shared", event: "UserDataSaved" }),
    PlayedToCompletion: undefined,
    Item: { Id: "jf-item-shared", Type: "Movie", Name: title, ProviderIds: { Tmdb: "950001" }, UserData: { Played: true, LastPlayedDate: "2026-12-01T12:27:15.367Z" } },
  });
  const before = outboundCalls.length;

  // Fay's own webhook: her echo suppression recognises her write.
  const own = await runWithUserContext(ctx("fay"), () => send(jsonWebhook(echo(FAY_ID))));
  assert.equal(own.statusCode, 200, JSON.stringify(own.body));
  assert.equal(own.body.skipped, true, JSON.stringify(own.body));
  assert.match(own.body.reason, /outbound mark/i);

  // The administrator's webhook: not routed to Gus, whose link points at Fay's account.
  const routed = await send(jsonWebhook(echo(FAY_ID)));
  assert.deepEqual(routed.body, { ok: true, ignored: true, reason: "User mismatch" });

  assert.equal(watchRows(ctx("fay"), "950001"), 1, "no second watch for Fay");
  assert.equal(watchRows(ctx("gus"), "950001"), 0, "no watch for Gus");
  assert.equal(watchRows(null, "950001"), 0);
  for (const context of [ctx("fay"), ctx("gus"), ctx("anna"), null]) assert.equal(reviewRows(context, title), 0, "no manual review in any account");
  assert.deepEqual(outboundCalls.slice(before).filter((url) => /trakt|simkl/i.test(url)), [], "no Trakt or Simkl dispatch");

  // Anna watches the same title on her own Jellyfin account: a genuine play,
  // not hidden by Fay's write to the same item.
  const genuine = await send(jsonWebhook(jellyfinPlay({ userId: ANNA_ID, tmdb: "950001", title, itemId: "jf-item-shared" })));
  assert.equal(genuine.statusCode, 200, JSON.stringify(genuine.body));
  assert.equal(genuine.body.ignored, undefined, JSON.stringify(genuine.body));
  assert.equal(genuine.body.skipped, undefined, JSON.stringify(genuine.body));
  assert.equal(watchRows(ctx("anna"), "950001"), 1, "Anna's own play is recorded");
  assert.equal(watchRows(ctx("fay"), "950001"), 1);
  assert.equal(watchRows(ctx("gus"), "950001"), 0);
});
