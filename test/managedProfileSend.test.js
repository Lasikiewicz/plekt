// Sending a moved Plex user's titles to their new full account: the right person, only this move's titles, each once, and
// Plekt's own marks never coming back as new plays.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-managed-send-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, sessionCookieName, signSession } = await import("../server/src/utils/auth.js");
const { runWithUserContext, runAsAdmin } = await import("../server/src/utils/userContext.js");
const { getOrCreateAuthDevice, getPlexLegacyAuthDevice, listMediaConnections, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const holding = await import("../server/src/utils/managedProfileHolding.js");
const pause = await import("../server/src/utils/managedProfilePause.js");
const mover = await import("../server/src/utils/managedProfileMove.js");
const { fetchWithTimeout } = await import("../server/src/utils/outbound.js");
const { saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { applyUnwatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { settledDispatchTelemetry } = await import("../server/src/utils/trackers/telemetry.js");
const { getPlaystateForMediaSync, insertWatchRecordSync, upsertPlaystateForMediaSync } = await import("../server/src/utils/dataRepo.js");
const { handlePlexLibraryItemChange } = await import("../server/src/scheduler.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { publicMoveAccount, setMovePositions } = await import("../server/src/utils/managedProfileAccount.js");
const { dispatch } = await import("../server/src/index.js");

const SERVER = "machine-1";
const PROFILE = 900000001;
const PLEX = "http://plex.example.test:32400";
const EMBY = "http://emby.example.test:8096";
const OWNER = "1000";
const DAY = 86_400_000;
const BASE = Date.parse("2024-03-10T20:00:00Z");

// ---- A Plex server and plex.tv that keep state per account ----------------------------------------------------------
const TOKENS = { "owner-token": OWNER, "profile-token": String(PROFILE), "new-token": "2000", "stranger-token": "3000" };
const plex = {};
let nextAccount = 5000;
function resetPlex() {
  nextAccount += 1;
  TOKENS["new-token"] = String(nextAccount);
  Object.assign(plex, { requests: [], state: {}, home: [], shared: true, signIn: "new-token", hidden: new Set(), section: {}, clock: 1_760_000_000, hook: null, history: [], emby: new Map(),
    items: { ...Object.fromEntries([10, 11, 12, 13, 14].map((key) => [key, { type: "movie", title: `Film ${key}`, originallyAvailableAt: "2020-08-26", Guid: [{ id: `tmdb://${key}00` }], librarySectionID: 1 }])),
      22: { type: "episode", title: "Two", grandparentTitle: "Show", grandparentRatingKey: "20", parentIndex: 1, index: 2, originallyAvailableAt: "2019-06-28", librarySectionID: 2 } } });
}
const stateOf = (account, key) => ((plex.state[account] ||= {})[key] ||= { viewCount: 0, viewOffset: 0, lastViewedAt: 0 });
const asItem = (account, key) => {
  const state = stateOf(account, key);
  return { ...plex.items[key], ratingKey: String(key), ...(state.viewCount ? { viewCount: state.viewCount } : {}), ...(state.viewOffset ? { viewOffset: state.viewOffset } : {}), ...(state.lastViewedAt ? { lastViewedAt: state.lastViewedAt } : {}) };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const container = (extra) => json({ MediaContainer: { size: 0, ...extra } });

function plexTv(url, account, method) {
  if (url.pathname === "/api/v2/pins" && method === "POST") return json({ id: 77, code: "code", expiresIn: 600 });
  if (url.pathname.startsWith("/api/v2/pins/")) return json({ authToken: plex.signIn });
  if (!account) return json({}, 401);
  if (url.pathname === "/api/v2/user") return json({ id: Number(account), username: account === OWNER ? "owner" : `person${account}` });
  if (url.pathname === "/api/v2/resources") return json(account === OWNER || plex.shared ? [{ product: "Plex Media Server", provides: "server", name: "Home", clientIdentifier: SERVER, owned: account === OWNER, accessToken: Object.keys(TOKENS).find((name) => TOKENS[name] === account), connections: [{ uri: PLEX }] }] : []);
  if (url.pathname === "/api/v2/home/users") return json({ users: [{ id: PROFILE, title: "Kid", restricted: true, guest: false, admin: false, username: null, email: null }, ...plex.home.map((id) => ({ id: Number(id), title: "x", restricted: false, guest: false, admin: false, username: "x", email: "x" }))] });
  if (/\/shared_servers$/.test(url.pathname)) return new Response(`<MediaContainer><SharedServer id="1" userID="${PROFILE}" accessToken="profile-token"/></MediaContainer>`);
  return json({});
}
function mediaServer(url, account) {
  const path = url.pathname;
  if (path === "/identity") return container({ machineIdentifier: SERVER });
  if (!account) return json({}, 401);
  if (path === "/accounts") return account === OWNER ? container({}) : json({}, 403);
  if (path === "/status/sessions/history/all") return container({ totalSize: plex.history.length, Metadata: plex.history.slice(Number(url.searchParams.get("X-Plex-Container-Start") || 0)) });
  if (path === "/library/sections") return container({ Directory: [{ key: "1", type: "movie", title: "Films", uuid: "a" }, { key: "2", type: "show", title: "Shows", uuid: "b" }] });
  const visible = (key) => plex.items[key] && !(account !== OWNER && plex.hidden.has(Number(key)));
  const single = /^\/library\/metadata\/([\d,]+)$/.exec(path);
  if (single) {
    const found = single[1].split(",").filter(visible).map((key) => asItem(account, key));
    return found.length ? container({ Metadata: found }) : json({}, 404);
  }
  const list = /^\/library\/sections\/(\d+)\/all$/.exec(path);
  if (list) {
    const type = { 1: "movie", 4: "episode", 2: "show" }[url.searchParams.get("type")];
    const all = type === "show" ? [{ ratingKey: "20", type: "show", title: "Show", Guid: [{ id: "tvdb://200" }] }]
      : Object.keys(plex.items).filter((key) => visible(key) && String(plex.items[key].librarySectionID) === list[1] && (!type || plex.items[key].type === type)).map((key) => asItem(account, key));
    const start = Number(url.searchParams.get("X-Plex-Container-Start") || 0);
    return container({ totalSize: all.length, Metadata: all.slice(start, start + Number(url.searchParams.get("X-Plex-Container-Size") || 500)) });
  }
  const state = stateOf(account, url.searchParams.get("key"));
  if (path === "/:/scrobble") { Object.assign(state, { viewCount: state.viewCount + 1, viewOffset: 0, lastViewedAt: plex.clock += 10 }); return json({}); }
  if (path === "/:/unscrobble") { Object.assign(state, { viewCount: 0, viewOffset: 0, lastViewedAt: 0 }); return json({}); }
  if (path === "/:/progress") { const time = Number(url.searchParams.get("time")); if (time >= 60_000) Object.assign(state, { viewOffset: time, lastViewedAt: plex.clock += 10 }); return json({}); }
  return container({ totalSize: 0, Metadata: [] });
}
function embyServer(url, method) {
  const id = /PlayedItems\/(\d+)/.exec(url.pathname)?.[1];
  if (id) { plex.emby.set(id, { Played: method !== "DELETE" }); return json(plex.emby.get(id)); }
  if (/Ancestors/.test(url.pathname)) return json([{ Id: "1", Type: "CollectionFolder" }]);
  if (/VirtualFolders|Views/.test(url.pathname)) return json({ Items: [{ Id: "1", Name: "Films", CollectionType: "movies" }], TotalRecordCount: 1 });
  let items = [10, 11, 12].map((key) => ({ Id: String(500 + key), Type: "Movie", Name: `Film ${key}`, ProviderIds: { Tmdb: `${key}00` }, RunTimeTicks: 36_000_000_000, UserData: { Played: false, PlaybackPositionTicks: 0, PlayCount: 0, ...plex.emby.get(String(500 + key)) } }));
  const one = /\/Items\/(\d+)$/.exec(url.pathname)?.[1];
  if (one) return json(items.find((item) => item.Id === one) || {}, items.some((item) => item.Id === one) ? 200 : 404);
  const filters = `${url.searchParams.get("Filters")} ${url.searchParams.get("IsPlayed")}`;
  if (/IsPlayed|true/.test(filters)) items = items.filter((item) => item.UserData.Played);
  if (/IsUnplayed|false/.test(filters)) items = items.filter((item) => !item.UserData.Played);
  if (/Episode/.test(url.searchParams.get("IncludeItemTypes") || "") && !/Movie/.test(url.searchParams.get("IncludeItemTypes"))) items = [];
  const start = Number(url.searchParams.get("StartIndex") || 0);
  return json(/Items/.test(url.pathname) ? { Items: items.slice(start), TotalRecordCount: items.length } : {});
}
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input?.url || input));
  const method = String(options.method || "GET").toUpperCase();
  const token = new Headers(options.headers).get("x-plex-token") || url.searchParams.get("X-Plex-Token") || "";
  const request = { url, method, account: TOKENS[token] || "", write: method !== "GET" && !/pins|thetvdb/.test(url.href) || /\/:\/(?:scrobble|unscrobble|progress)/.test(url.pathname) };
  plex.requests.push(request);
  const early = await plex.hook?.(request);
  if (early) return early;
  if (/(^|\.)plex\.tv$/.test(url.hostname)) return plexTv(url, request.account, method);
  if (url.href.startsWith(PLEX)) return mediaServer(url, request.account);
  if (url.href.startsWith(EMBY)) return embyServer(url, method);
  return json({});
};
const writes = (host = "") => plex.requests.filter((request) => request.write && request.url.href.startsWith(host));
const marks = () => writes(PLEX).filter(({ url }) => url.pathname === "/:/scrobble").map(({ url }) => url.searchParams.get("key"));
const quiet = () => {};

// ---- Set-up ---------------------------------------------------------------------------------------------------------
const deps = { read: async () => {}, wait: () => new Promise((resolve) => setImmediate(resolve)) };
let userCount = 0;
function newUser() {
  resetPlex();
  const name = `sender${userCount += 1}`;
  assert.equal(tenancy.addUserAccount({ dataDir, name, password: "Password123!" }).status, 201);
  tenancy.ensureUserAccountId(name);
  return name;
}
const inside = (name, work) => runWithUserContext(tenancy.resolveUserAccount(name), work);
let keyCount = 0;
const film = (key, at = BASE, patch = {}) => ({ historyKey: `/h/${String(keyCount += 1).padStart(5, "0")}`, ratingKey: String(key), type: "movie", title: `Film ${key}`, showTitle: "", season: null, episode: null, releaseDate: "2020-08-26", viewedAt: at, match: "matched", ids: { tmdb: `${key}00` }, ...patch });
const part = (at = BASE) => film(22, at, { type: "episode", title: "Two", showTitle: "Show", season: 1, episode: 2, releaseDate: "2019-06-28", ids: { tvdb: "200" } });
function hold(plays) {
  const read = holding.beginHeldRead({ serverId: SERVER, accountId: PROFILE, profileTitle: "Kid" });
  holding.saveHeldBatch(read, plays);
  holding.completeHeldRead(read, { total: plays.length });
  holding.finishHeldRead(read);
  return read.moveId;
}
async function signIn(name, moveId, libraryIds = ["1", "2"]) {
  await mover.startManagedSignIn({ userName: name, moveId }, deps);
  const found = await mover.checkManagedSignIn({ userName: name, moveId }, deps);
  assert.equal(found.status, "signed_in");
  await mover.confirmManagedSignIn({ userName: name, moveId, accountId: found.accountId, libraryIds }, deps);
  return found;
}
async function start(name, moveId, options = {}, more = {}) {
  const { revision } = await mover.previewManagedMove({ userName: name, moveId });
  return (await mover.startManagedMove({ userName: name, moveId, revision, ...options }, { ...deps, ...more })).done;
}
const connection = () => listMediaConnections({ provider: "plex" })[0];
const sends = (id = connection().id) => Object.fromEntries(db.prepare("SELECT * FROM managed_profile_sends WHERE connection_id=? ORDER BY item_key").all(id).map((row) => [row.item_key, row]));
const addEmby = () => {
  const made = saveMediaConnection({ provider: "emby", baseUrl: EMBY, serverId: "emby-1", serverName: "Emby", remoteUserId: "u1", remoteUsername: "kid", authDeviceId: getOrCreateAuthDevice("emby").id, authKind: "emby_user", credential: "emby-token" });
  saveConnectionLibraryMonitoring(made.id, { serverId: "emby-1", serverName: "Emby", selectedIds: ["1"] });
  return made.id;
};
const media = (key) => ({ title: `Film ${key}`, type: "movie", isValid: true, ids: { tmdb: `${key}00` } });
const fresh = (item) => ({ connectionId: connection().id, serverId: SERVER, liveNotification: true, ...item });

test.before(async () => {
  resetPlex();
  const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin" };
  const res = { statusCode: 200, setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, end() { return this; }, status(code) { this.statusCode = code; return this; }, json() { return this; }, send() { return this; } };
  await handleAuthClaim({ method: "POST", headers, query: {}, cookies: {}, get: (n) => headers[String(n).toLowerCase()], body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }, res);
  runAsAdmin(() => saveMediaConnection({ provider: "plex", baseUrl: PLEX, serverId: SERVER, serverName: "Home", authDeviceId: getPlexLegacyAuthDevice().id, remoteUserId: OWNER, remoteUsername: "owner", authKind: "plex_legacy", serverOwned: true, credential: "owner-token", serverCredential: "owner-token" }));
});

test("the sign-in is confirmed by name, kept out of syncing, and refused for anyone it must not be", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(10)]);
    const attempt = async (token) => { plex.signIn = token; await mover.startManagedSignIn({ userName: name, moveId }, deps); return mover.checkManagedSignIn({ userName: name, moveId }, deps); };
    await assert.rejects(attempt("owner-token"), { code: "ACCOUNT_IS_OWNER" });
    await assert.rejects(mover.checkManagedSignIn({ userName: name, moveId }, deps), { code: "SIGN_IN_NOT_STARTED" }, "a refused sign-in is not kept");
    await assert.rejects(attempt("profile-token"), { code: "ACCOUNT_IS_OLD_PROFILE" });
    plex.shared = false;
    await assert.rejects(attempt("new-token"), { code: "INVITE_NOT_ACCEPTED" });
    await assert.rejects(mover.confirmManagedSignIn({ userName: name, moveId, accountId: TOKENS["new-token"], libraryIds: ["1"] }, deps), { code: "SIGN_IN_NOT_CHECKED" });
    plex.shared = true;
    const found = await mover.checkManagedSignIn({ userName: name, moveId }, deps);
    assert.deepEqual([found.username, found.libraries.map((library) => library.id)], [`person${TOKENS["new-token"]}`, ["1", "2"]]);
    await assert.rejects(mover.confirmManagedSignIn({ userName: name, moveId, accountId: "123", libraryIds: ["1"] }, deps), { code: "WRONG_ACCOUNT" });
    await assert.rejects(mover.confirmManagedSignIn({ userName: name, moveId, accountId: found.accountId, libraryIds: ["9"] }, deps), { code: "INVALID_LIBRARY_SELECTION" });
    await mover.confirmManagedSignIn({ userName: name, moveId, accountId: found.accountId, libraryIds: ["1"] }, deps);
    assert.deepEqual(listMediaConnections(), []);
    const saved = JSON.stringify(db.prepare("SELECT * FROM managed_profile_accounts").all());
    for (const secret of Object.keys(TOKENS)) assert.equal(saved.includes(secret), false, "tokens are saved encrypted");
    assert.equal(writes().length, 0);
  });
});

test("an account another Plekt user has, or that cannot be checked, is refused", async () => {
  const other = newUser();
  const name = newUser();
  const taken = TOKENS["new-token"];
  inside(other, () => saveMediaConnection({ provider: "plex", baseUrl: PLEX, serverId: "elsewhere", serverName: "x", authDeviceId: getPlexLegacyAuthDevice().id, remoteUserId: taken, remoteUsername: "x", authKind: "plex_legacy", credential: "t" }));
  await inside(name, async () => {
    const moveId = hold([film(10)]);
    await mover.startManagedSignIn({ userName: name, moveId }, deps);
    await assert.rejects(mover.checkManagedSignIn({ userName: name, moveId }, deps), { code: "ACCOUNT_IN_USE" });
  });
  await inside(other, () => { db.exec("ALTER TABLE media_connections RENAME TO media_connections_away"); });
  try {
    await inside(name, async () => {
      const moveId = holding.listHeldMoves()[0].id;
      await mover.startManagedSignIn({ userName: name, moveId }, deps);
      await assert.rejects(mover.checkManagedSignIn({ userName: name, moveId }, deps), { code: "CANNOT_CHECK_ACCOUNT" });
    });
  } finally { await inside(other, () => { db.exec("ALTER TABLE media_connections_away RENAME TO media_connections"); db.prepare("DELETE FROM media_connections").run(); }); }
  await inside(name, async () => {
    saveMediaConnection({ provider: "plex", baseUrl: PLEX, serverId: "elsewhere", serverName: "x", authDeviceId: getPlexLegacyAuthDevice().id, remoteUserId: "4444", remoteUsername: "x", authKind: "plex_legacy", credential: "t" });
    const moveId = holding.listHeldMoves()[0].id;
    await mover.startManagedSignIn({ userName: name, moveId }, deps);
    await assert.rejects(mover.checkManagedSignIn({ userName: name, moveId }, deps), { code: "OTHER_PLEX_ACCOUNT" });
  });
});

test("only this move's titles are sent, each once, and every other title is listed", async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    saveTrackerConnection({ provider: "trakt", clientId: "c", remoteUserId: "kid", accessToken: "t", refreshToken: "r", accessTokenExpiresAt: Date.now() + DAY });
    upsertPlaystateForMediaSync({ ...media(99), source: "manual" }, "watched", new Date(BASE).toISOString());
    Object.assign(stateOf(account, 11), { viewCount: 1, lastViewedAt: 5 });
    Object.assign(stateOf(account, 12), { viewOffset: 600_000, lastViewedAt: 5 });
    plex.hidden.add(13);
    const moveId = hold([film(10), film(10, BASE + DAY), film(11), film(12), film(13), part()]);
    await signIn(name, moveId, ["1"]);
    const preview = await mover.previewManagedSend({ userName: name, moveId }, deps);
    assert.deepEqual(preview.titles, { done: 0, send: 1, already: 1, part_watched: 1, not_available: 1, not_chosen: 1, changed: 0 });
    assert.equal(writes().length, 0, "a preview writes nothing");
    const result = await start(name, moveId);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(marks(), ["10"]);
    assert.deepEqual(writes().map(({ account: who, url }) => [who, url.origin]), [[account, PLEX]], "nothing for Trakt, the owner or the old profile");
    assert.deepEqual(Object.values(sends()).map((row) => row.mark_state), ["sent", "already", "part_watched", "not_available", "not_chosen"]);
    assert.equal(stateOf(account, 12).viewOffset, 600_000);
    const { notMoved } = await mover.managedMoveResults({ userName: name, moveId, limit: 100, offset: 0 });
    assert.deepEqual(notMoved.map((row) => row.mark).sort(), ["not_available", "not_chosen", "part_watched"]);
    assert.equal(pause.isManagedMovePaused(), true);
    assert.equal((await mover.finishManagedMove({ userName: name, moveId })).status, "finished");
    // Unwatched on the account since: neither shown as left to send nor marked again.
    const left = { ...stateOf(account, 10) };
    Object.assign(stateOf(account, 10), { viewCount: 0 });
    assert.deepEqual((await mover.previewManagedSend({ userName: name, moveId }, deps)).titles, { done: 2, send: 0, already: 0, part_watched: 1, not_available: 1, not_chosen: 1, changed: 0 });
    const again = await start(name, moveId);
    assert.deepEqual([again.ok, again.result.added, marks()], [true, 0, ["10"]], "a second send adds nothing");
    Object.assign(stateOf(account, 10), left);
    await mover.finishManagedMove({ userName: name, moveId });
    await runScheduledSync(quiet, { forceCatchup: true });
    await runScheduledSync(quiet, { forceCatchup: true });
    assert.deepEqual(marks(), ["10"]);
    assert.equal(writes("https://api.trakt.tv").length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 6, "no mark came back as a play");
  });
});

test("the historical setting off stops the move before the pause", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    await saveMediaConfig({ tuning: { plexHistoricalWatchedSync: false } });
    await assert.rejects(start(name, moveId), { code: "HISTORICAL_OFF" });
    assert.equal((await mover.previewManagedSend({ userName: name, moveId }, deps)).historicalSending, false);
    assert.equal(pause.managedMovePause(), null);
    assert.deepEqual(listMediaConnections(), []);
  });
});

test("Plekt's own marks are not new plays however late they are reported; a real play is, and unwatches count only once confirmed", async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    const moveId = hold([film(10), film(11)]);
    await signIn(name, moveId);
    plex.hidden.add(11);
    await start(name, moveId);
    const plays = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n;
    const watched = (key) => getPlaystateForMediaSync(media(key)).state;
    await handlePlexLibraryItemChange("10", null, fresh());
    assert.equal(plays(), 2, "during the pause");
    await mover.finishManagedMove({ userName: name, moveId });
    db.prepare("UPDATE managed_profile_connections SET ended_at=ended_at-?").run(DAY);
    await handlePlexLibraryItemChange("10", null, fresh());
    assert.equal(plays(), 2, "a day late");

    plex.hidden.clear();
    await handlePlexLibraryItemChange("11", null, fresh());
    assert.equal(watched(11), "watched", "never sent there, so not watched there means nothing");
    Object.assign(stateOf(account, 10), { viewCount: 0, viewOffset: 0, lastViewedAt: 0 });
    await handlePlexLibraryItemChange("10", null, fresh());
    assert.equal(watched(10), "unwatched", "its mark was read back, so this is the person's own unwatch");

    Object.assign(stateOf(account, 12), { viewCount: 1, lastViewedAt: Math.floor(Date.now() / 1000) });
    await handlePlexLibraryItemChange("12", null, fresh());
    assert.equal(listPendingManualWatchReviews().length, 1, "a change that is not Plekt's own is handled as always: a hand mark with no playback goes to review");
  });
});

test("a title reported part watched does not get its mark restored", async () => {
  const name = newUser();
  await inside(name, async () => {
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    await start(name, moveId);
    await mover.finishManagedMove({ userName: name, moveId });
    Object.assign(stateOf(TOKENS["new-token"], 10), { viewCount: 0, viewOffset: 900_000, lastViewedAt: plex.clock += 100 });
    const before = writes().length;
    await handlePlexLibraryItemChange("10", null, fresh());
    await runScheduledSync(quiet, { forceCatchup: true });
    assert.equal(writes().length, before);
    assert.equal(stateOf(TOKENS["new-token"], 10).viewOffset, 900_000);
  });
});

test("an unclear write is read again before any retry, and a server that goes away stops the move for Continue", async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    const moveId = hold([film(10), film(11), film(12)]);
    await signIn(name, moveId);
    let down = false;
    plex.hook = ({ url, account: who }) => {
      if (down && url.href.startsWith(PLEX)) throw new TypeError("fetch failed");
      // The mark lands, the answer is lost, and then the server is gone.
      if (url.pathname === "/:/scrobble" && url.searchParams.get("key") === "11") { stateOf(who, 11).viewCount += 1; stateOf(who, 11).lastViewedAt = plex.clock += 10; down = true; throw new TypeError("fetch failed"); }
      // Refused, then not done.
      if (url.pathname === "/:/scrobble" && url.searchParams.get("key") === "10" && marks().length === 1) return json({}, 500);
      return null;
    };
    const first = await start(name, moveId);
    assert.deepEqual([first.ok, first.code], [false, "SEND_STOPPED"]);
    assert.equal(stateOf(account, 10).viewCount, 1, "written once more, because it was read as not done");
    assert.equal(sends()[11].mark_state, "sending");
    assert.equal(pause.isManagedMovePaused(), true);
    await assert.rejects(mover.finishManagedMove({ userName: name, moveId }), { code: "NOT_IMPORTED" });
    plex.hook = null;
    const second = await (await mover.continueManagedMove({ userName: name, moveId }, deps)).done;
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(marks(), ["10", "10", "11", "12"], "the mark that had landed was not repeated");
    assert.deepEqual(Object.values(sends()).map((row) => row.mark_state), ["sent", "sent", "sent"]);
    assert.deepEqual([10, 11, 12].map((key) => stateOf(account, key).viewCount), [1, 1, 1]);
  });
});

test("Cancel part way sends nothing more, then or later, and believes unwatches only of what arrived", async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    const moveId = hold([film(10, BASE + 4 * DAY), film(11, BASE + 3 * DAY), film(12, BASE + 2 * DAY), film(13, BASE + DAY), film(14)]);
    await signIn(name, moveId);
    let cancelled;
    plex.hook = ({ url }) => { if (url.pathname === "/:/scrobble" && url.searchParams.get("key") === "11") cancelled ||= mover.cancelManagedMove({ userName: name, moveId }); return null; };
    assert.equal((await start(name, moveId)).code, "STOPPED");
    assert.equal((await cancelled).status, "cancelled");
    assert.deepEqual(marks(), ["10", "11"]);
    for (let round = 0; round < 3; round += 1) await runScheduledSync(quiet, { forceCatchup: true });
    assert.deepEqual(marks(), ["10", "11"]);
    assert.equal(sends()[11].mark_state, "sent", "the write already under way was still checked");
    Object.assign(stateOf(account, 10), { viewCount: 0, lastViewedAt: 0 });
    for (const key of ["10", "14"]) await handlePlexLibraryItemChange(key, null, fresh());
    assert.deepEqual([getPlaystateForMediaSync(media(10)).state, getPlaystateForMediaSync(media(14)).state], ["unwatched", "watched"]);
  });
});

test("the way through the pause fits one exact request only", async () => {
  const name = newUser();
  await inside(name, async () => {
    pause.beginManagedMovePause("m1");
    const exact = `${PLEX}/:/scrobble?key=10`;
    const only = (url) => String(url) === exact;
    await pause.withManagedMovePermit("m1", only, () => fetchWithTimeout(exact));
    await assert.rejects(pause.withManagedMovePermit("m1", only, () => fetchWithTimeout(`${PLEX}/:/scrobble?key=11`)), { code: pause.PAUSED_CODE });
    await assert.rejects(pause.withManagedMovePermit("another", only, () => fetchWithTimeout(exact)), { code: pause.PAUSED_CODE });
    await assert.rejects(fetchWithTimeout(exact), { code: pause.PAUSED_CODE });
    plex.hook = ({ url }) => (url.searchParams.get("key") === "10" ? new Response(null, { status: 302, headers: { location: `${EMBY}/:/scrobble?key=10` } }) : null);
    await assert.rejects(pause.withManagedMovePermit("m1", only, () => fetchWithTimeout(exact)), { code: pause.PAUSED_CODE }, "not to another address");
    assert.equal(writes(EMBY).length, 0);
  });
});

function oldPlaces() {
  Object.assign(stateOf(String(PROFILE), 10), { viewCount: 1, viewOffset: 700_000 });
  Object.assign(stateOf(String(PROFILE), 12), { viewOffset: 800_000 });
  Object.assign(stateOf(String(PROFILE), 13), { viewOffset: 30_000 });
  Object.assign(stateOf(String(PROFILE), 14), { viewOffset: 500_000 });
}

for (const home of [false, true]) test(`${home ? "in Plex Home" : "on a normal share"}, places follow the watched mark, a rewatch keeps both, and nothing on the new account is overwritten`, async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    if (home) plex.home = [account];
    oldPlaces();
    Object.assign(stateOf(account, 14), { viewOffset: 100_000 });
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    const preview = await mover.previewManagedSend({ userName: name, moveId }, deps);
    assert.deepEqual(preview.positions, { state: "read", partWatched: 3, send: 2, stay: 1 });
    const result = await start(name, moveId);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(writes().map(({ url }) => `${url.pathname} ${url.searchParams.get("key")}`), ["/:/scrobble 10", "/:/progress 10", "/:/progress 12"]);
    assert.deepEqual([stateOf(account, 10).viewCount, stateOf(account, 10).viewOffset, stateOf(account, 12).viewOffset, stateOf(account, 14).viewOffset], [1, 700_000, 800_000, 100_000]);
    assert.deepEqual(Object.values(sends()).map((row) => [row.item_key, row.position_state]), [["10", "sent"], ["12", "sent"], ["14", "kept_newer"]]);
    await mover.finishManagedMove({ userName: name, moveId });
    const before = writes().length;
    for (const key of ["10", "12"]) await handlePlexLibraryItemChange(key, null, fresh());
    await runScheduledSync(quiet, { forceCatchup: true });
    assert.equal(writes().length, before);
    assert.deepEqual([stateOf(account, 10).viewOffset, stateOf(account, 12).viewOffset], [700_000, 800_000], "nothing afterwards clears a place");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 1);
    assert.equal(JSON.stringify([db.prepare("SELECT * FROM managed_profile_accounts").all(), db.prepare("SELECT * FROM managed_profile_sends").all()]).includes("profile-token"), false);
  });
});

test("a sign-in and a result saved as Plex Home by an older version still load, and the places can still be moved", async () => {
  const name = newUser();
  await inside(name, async () => {
    const account = TOKENS["new-token"];
    plex.home = [account];
    oldPlaces();
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    setMovePositions(moveId, "home");
    assert.deepEqual((await mover.previewManagedSend({ userName: name, moveId }, deps)).positions, { state: "read", partWatched: 3, send: 3, stay: 0 });
    assert.equal((await start(name, moveId)).sent.positions, "read");
    await mover.finishManagedMove({ userName: name, moveId });
    assert.equal(publicMoveAccount(moveId).resumePositions, "read");
    // As the older version left a finished move: the marks sent, no places, and "home" saved.
    db.prepare("UPDATE managed_profile_sends SET position_state='', position_ms=0 WHERE move_id=?").run(moveId);
    setMovePositions(moveId, "home");
    const results = await mover.managedMoveResults({ userName: name, moveId, limit: 100, offset: 0 });
    assert.deepEqual([publicMoveAccount(moveId).resumePositions, results.counts[connection().id].positions], ["home", {}]);
  });
});

test("another media server gets the plays once when ticked, and none when not", async () => {
  for (const ticked of [true, false]) {
    const name = newUser();
    await inside(name, async () => {
      const emby = addEmby();
      const moveId = hold([film(10), film(11), part()]);
      await signIn(name, moveId);
      const preview = await mover.previewManagedSend({ userName: name, moveId }, deps);
      assert.deepEqual(preview.servers.map((entry) => [entry.connectionId, entry.titles, entry.error]), [[emby, 2, ""]]);
      await assert.rejects(start(name, moveId, { servers: ["nope"] }), { code: "SERVER_MISSING" });
      const result = await start(name, moveId, { servers: ticked ? [emby] : [] });
      assert.equal(result.ok, true, result.error);
      const wanted = ticked ? ["510", "511"] : [];
      const sent = () => writes(EMBY).map(({ url }) => /PlayedItems\/(\d+)/.exec(url.pathname)?.[1]).filter(Boolean).sort();
      assert.deepEqual(sent(), wanted);
      await mover.finishManagedMove({ userName: name, moveId });
      for (let round = 0; round < 2; round += 1) await runScheduledSync(quiet, { forceCatchup: true });
      assert.deepEqual(sent(), wanted, "the rounds afterwards add nothing");
      const unwatch = await applyUnwatchedTransition({ ...media(10), source: "emby", sourceConnectionId: emby }, await loadMediaConfig(), createLoopStore());
      assert.equal(getPlaystateForMediaSync(media(10)).state, ticked ? "unwatched" : "watched", JSON.stringify(unwatch.summary));
    });
  }
});

test("an episode another server did not take is named with its season and episode", async () => {
  const { sentTitleName } = await import("../server/src/utils/managedProfileOtherServers.js");
  const row = { title: "Some Show", media: { title: "Some Show", season: 1, episode: 5 } };
  assert.equal(sentTitleName(row, [{ media: { title: "Some Show - S01E05" } }]), "Some Show - S01E05");
  assert.equal(sentTitleName(row), "Some Show - S01E05");
  assert.equal(sentTitleName({ ...row, title: "Some Show - S01E05" }), "Some Show - S01E05");
  assert.equal(sentTitleName({ title: "Some Film", media: {} }), "Some Film");
});

test("a place set by the move is not passed to the person's other servers as something they just watched", async () => {
  const name = newUser();
  await inside(name, async () => {
    addEmby();
    oldPlaces();
    const account = TOKENS["new-token"];
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    await start(name, moveId);
    await mover.finishManagedMove({ userName: name, moveId });
    const id = connection().id;
    const own = (key, now) => pause.isOwnMoveMark(id, asItem(account, key), now);
    const later = Date.now() + DAY;
    assert.deepEqual([own(10, later), own(12, later)], [true, true]);
    await handlePlexLibraryItemChange("12", null, fresh());
    await runScheduledSync(quiet, { forceCatchup: true });
    assert.deepEqual(writes(EMBY).map(({ url }) => url.pathname), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playback_progress").get().n, 0);
    stateOf(account, 10).lastViewedAt += 5;
    assert.deepEqual([own(10), own(10, later)], [true, false], "Plex's own time decides once 15 minutes have passed");
    stateOf(account, 12).viewOffset += 60_000;
    assert.equal(own(12), false, "the person went on watching");
  });
});

test("a play Plekt already had from elsewhere is sent too, because the old profile watched it", async () => {
  const name = newUser();
  await inside(name, async () => {
    insertWatchRecordSync({ title: "Film 10", media_type: "movie", tmdb_id: "1000", watched_at: new Date(BASE + 60_000).toISOString(), sync_action: "watched", source: "tautulli_import", sync_dispatch_telemetry: settledDispatchTelemetry("tautulli_import", "test").text });
    upsertPlaystateForMediaSync({ ...media(10), source: "tautulli_import" }, "watched", new Date(BASE + 60_000).toISOString());
    const moveId = hold([film(10)]);
    await signIn(name, moveId);
    const result = await start(name, moveId);
    assert.deepEqual([result.result.existing, result.result.added, marks()], [1, 0, ["10"]]);
  });
});

test("the routes run a whole move for the install administrator only, and never show a token or an address", async () => {
  const name = newUser();
  const moveId = inside(name, () => hold([film(10)]));
  plex.history = [{ historyKey: `/h/${String(keyCount).padStart(5, "0")}`, accountID: PROFILE, ratingKey: "10", type: "movie", title: "Film 10", originallyAvailableAt: "2020-08-26", viewedAt: BASE / 1000 }];
  const cookies = { [sessionCookieName()]: signSession("rootadmin", { role: "admin" }) };
  const call = async (path, body, who = cookies) => {
    const headers = { host: "localhost:5055", origin: "http://localhost:5055", "sec-fetch-site": "same-origin" };
    const res = { statusCode: 200, headersSent: false, setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, send(value) { this.body = typeof value === "string" ? JSON.parse(value) : value; return this; }, end(value) { if (value) this.send(String(value)); return this; } };
    await dispatch({ method: body ? "POST" : "GET", headers, query: { user: name, moveId }, cookies: who, socket: {}, get: (n) => headers[String(n).toLowerCase()], body: body && { user: name, moveId, ...body }, path: `/api/managed-profile-moves/${path}`, url: `/api/managed-profile-moves/${path}` }, res, `managed-profile-moves/${path}`);
    return res;
  };
  const user = { [sessionCookieName()]: signSession(name, { role: "user", activeUser: name }) };
  for (const path of ["sign-in", "sign-in/check", "sign-in/confirm", "sign-in/forget", "send-preview", "start"]) assert.ok([401, 403].includes((await call(path, {}, user)).statusCode), path);
  assert.ok([401, 403].includes((await call("results", null, user)).statusCode));
  assert.match((await call("sign-in", {})).body.authUrl, /^https:\/\/app\.plex\.tv\/auth/);
  const found = (await call("sign-in/check", {})).body;
  const answers = [found, (await call("sign-in/confirm", { accountId: found.accountId, libraryIds: ["1"] })).body];
  answers.push((await call("send-preview", {})).body);
  assert.equal((await call("start", { revision: answers[2].revision })).statusCode, 202);
  let move;
  for (let i = 0; i < 300 && move?.run?.status !== "finished"; i += 1) { await new Promise((resolve) => setTimeout(resolve, 20)); [move] = (await call("status")).body.moves; }
  const results = (await call("results")).body;
  answers.push(move, results);
  assert.deepEqual([move.run.status, move.run.paused, move.account.status, Object.values(move.run.sends)[0].marks], ["finished", false, "connected", { sent: 1 }], "nobody has to press anything for syncing to resume");
  assert.deepEqual([results.connectionId, results.leftOut, results.notMoved], [move.account.connectionId, [], []]);
  const again = (await call("finish", {})).body;
  assert.equal(again.run?.status, "finished", JSON.stringify(again));
  assert.doesNotMatch(JSON.stringify(answers), /-token|example\.test/);
});
