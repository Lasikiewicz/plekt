// Reading a Plex managed profile into the holding area: right person only, whole reads only, and never watch history.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { makeTempDataDir, setUserAdministratorForTest } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-managed-profile-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const { closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const closeFolder = (folder) => closeTenantDatabase(folder);
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const holding = await import("../server/src/utils/managedProfileHolding.js");
const { isManagedProfile } = await import("../server/src/utils/managedProfileSource.js");
const { startManagedProfileRead } = await import("../server/src/utils/managedProfileRead.js");
const { handleManagedProfileMoves } = await import("../server/src/routes/managedProfileMoves.js");
const { handleUserManage } = await import("../server/src/routes/users.js");
const { BROWSER_BACKUP_COLLECTIONS } = await import("../server/src/utils/backup.js");
const { writeEncryptedPlektBackup } = await import("../server/src/utils/plektBackups.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");

const PROFILE = 900000001;
const PUBLIC = "https://plex.example.test";
const LAN = "http://192.0.2.10:32400";
const TOKEN = "server-token";
const managed = { id: PROFILE, title: "Kid", username: null, email: null, restricted: true, admin: false, guest: false };
const wait = async () => {};
let connectionId;

const movie = (n, patch = {}) => ({ historyKey: `/status/sessions/history/${n}`, ratingKey: "10", type: "movie", title: "Dig", originallyAvailableAt: "2020-08-26", viewedAt: 1_700_000_000 + n, accountID: PROFILE, ...patch });
const episode = (n, patch = {}) => ({ historyKey: `/status/sessions/history/${n}`, ratingKey: "22", type: "episode", title: "Two", grandparentTitle: "Show", parentIndex: 1, index: 2, originallyAvailableAt: "2019-06-28", viewedAt: 1_700_000_000 + n, accountID: PROFILE, ...patch });

// A Plex server with the two addresses the test server has: one that checks sign-in and one that lets everybody in.
function fakePlex(rows, patch = {}) {
  const plex = {
    rows, requests: [], home: [managed], beforePage: () => {}, historyStatus: () => 200, lanAccepts: () => true,
    movies: [{ ratingKey: "10", title: "Dig", originallyAvailableAt: "2020-08-26", Guid: [{ id: "tmdb://100" }, { id: "imdb://tt0100" }] }],
    shows: [{ ratingKey: "20", title: "Show", Guid: [{ id: "tvdb://200" }] }],
    episodes: [{ ratingKey: "22", grandparentRatingKey: "20", title: "Two", grandparentTitle: "Show", parentIndex: 1, index: 2, originallyAvailableAt: "2019-06-28", Guid: [{ id: "tvdb://999" }] }],
    ...patch,
  };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const page = (list, url) => {
    const start = Number(url.searchParams.get("X-Plex-Container-Start"));
    const items = list.slice(start, start + Number(url.searchParams.get("X-Plex-Container-Size")));
    return reply({ MediaContainer: { size: items.length, totalSize: list.length, Metadata: items } });
  };
  plex.fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    assert.equal(options.method || "GET", "GET", "Plex is only read");
    if (url.hostname === "clients.plex.tv") return reply({ users: plex.home });
    const token = options.headers["X-Plex-Token"];
    plex.requests.push({ origin: url.origin, path: url.pathname, token });
    if (plex.down?.(url)) throw new Error("connect failed");
    if (url.pathname === "/identity") return reply({ MediaContainer: { machineIdentifier: plex.machine || "machine-1" } });
    if (!(url.origin === LAN && plex.lanAccepts(token)) && token !== TOKEN) return reply({}, 401);
    if (url.pathname === "/library/sections") return reply({ MediaContainer: { Directory: [{ key: "1", type: "movie" }, { key: "2", type: "show" }, { key: "3", type: "artist" }] } });
    if (url.pathname === "/status/sessions/history/all") {
      assert.equal(url.searchParams.get("accountID"), String(PROFILE));
      assert.equal(url.searchParams.get("sort"), "viewedAt:asc");
      const status = plex.historyStatus(url);
      if (status !== 200) return reply({}, status);
      plex.beforePage(url);
      return page(plex.rows, url);
    }
    return page({ 1: plex.movies, 2: plex.shows, 4: plex.episodes }[url.searchParams.get("type")], url);
  };
  plex.deps = { fetchImpl: plex.fetchImpl, serverToken: async () => TOKEN, accountToken: async () => "a.b.c", checkOwnership: async () => true, addresses: [PUBLIC], wait };
  return plex;
}

let userCount = 0;
function newUser() {
  const name = `user${userCount += 1}`;
  assert.equal(tenancy.addUserAccount({ dataDir, name, password: "Password123!" }).status, 201);
  return name;
}
const inside = (name, work) => runWithUserContext(tenancy.resolveUserAccount(name), work);
const moves = (name) => inside(name, () => holding.listHeldMoves());
const plays = (name) => inside(name, () => { const [move] = holding.listHeldMoves(); return move ? holding.heldPlays(move.id, { limit: 200_000 }) : []; });
const stored = (name) => inside(name, () => db.prepare("SELECT COUNT(*) AS n FROM managed_profile_plays").get().n);
async function read(name, plex, options = {}) {
  const { done } = await startManagedProfileRead({ userName: name, connectionId, accountId: PROFILE, ...options }, plex.deps);
  return done;
}
const range = (from, to, make = movie) => Array.from({ length: to - from + 1 }, (_, i) => make(from + i));

const HOST = "localhost:5055";
function makeReq({ method = "GET", body = null, query = {}, cookies = {} } = {}) {
  const headers = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin" };
  return { method, headers, query, cookies, body: body ? Buffer.from(JSON.stringify(body)) : null, get: (name) => headers[String(name).toLowerCase()] };
}
function makeRes() {
  return {
    statusCode: 200, body: null, setHeader() {}, getHeader() {}, set() { return this; }, cookie() { return this; }, end() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = typeof body === "string" ? JSON.parse(body) : body; return this; },
  };
}
const cookie = (token) => ({ [sessionCookieName()]: token });

test.before(async () => {
  const res = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), res);
  assert.equal(res.statusCode, 200);
  runAsAdmin(() => {
    const device = getOrCreatePlexAuthDevice();
    connectionId = saveMediaConnection({ provider: "plex", baseUrl: PUBLIC, serverId: "machine-1", serverName: "Home", authDeviceId: device.id, remoteUserId: "1", remoteUsername: "owner", authKind: "plex_jwt", serverOwned: true, credential: "a.b.c" }).id;
  });
});

test("only a clear managed profile is accepted", async () => {
  assert.equal(isManagedProfile(managed), true);
  for (const patch of [{ restricted: false }, { restricted: undefined }, { guest: true }, { guest: undefined }, { admin: true }, { username: "x" }, { email: "x" }, { id: "900000001" }, { id: 1 }]) {
    assert.equal(isManagedProfile({ ...managed, ...patch }), false, JSON.stringify(patch));
  }
  const samples = new URL("../plan/active/plex-managed-user-migration/checks/fixtures.json", import.meta.url);
  if (fs.existsSync(samples)) assert.deepEqual(JSON.parse(fs.readFileSync(samples)).homeUsers.map(isManagedProfile), [false, false, true, true]);
  const name = newUser();
  await assert.rejects(read(name, fakePlex([], { home: [{ ...managed, email: "a@example.test" }] })), { code: "NOT_A_MANAGED_PROFILE" });
  await assert.rejects(startManagedProfileRead({ userName: "rootadmin", connectionId, accountId: PROFILE }, fakePlex([]).deps), { code: "USER_IS_SERVER_OWNER" });
  const plex = fakePlex([]);
  await assert.rejects(read(name, { deps: { ...plex.deps, checkOwnership: async () => null } }), { code: "NOT_SERVER_OWNER" });
});

test("a whole read is held with rewatches, dates and show IDs, and watch history stays empty", async () => {
  const name = newUser();
  const rows = [movie(1), movie(2), movie(3, { viewedAt: 1_700_000_002 }), episode(4), { ...movie(5), type: "track" }];
  const result = await read(name, fakePlex(rows));
  assert.deepEqual(result, { ok: true, counts: { total: 4, matched: 4, deleted: 0, changed: 0, no_ids: 0, other: 1 } });
  const held = plays(name);
  assert.deepEqual(held.map((play) => play.history_key.split("/").pop()), ["1", "2", "3", "4"]);
  assert.equal(held[1].viewed_at, held[2].viewed_at);
  assert.equal(held[0].viewed_at, 1_700_000_001_000);
  assert.deepEqual([held[0].imdb_id, held[0].tmdb_id], ["tt0100", "100"]);
  assert.equal(held[3].tvdb_id, "200", "the show's ID, not the episode's 999");
  await read(name, fakePlex(rows));
  assert.equal(plays(name).length, 4, "a repeated read adds nothing");
  assert.equal(stored(name), 4, "the replaced read is cleared");
  for (const table of ["watch_history", "playstate", "playback_progress", "sync_history", "tracker_write_intents"]) {
    assert.equal(inside(name, () => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n), 0, table);
  }
});

test("a missing or foreign account ID stops the read and keeps the last complete one", async () => {
  const name = newUser();
  await read(name, fakePlex(range(1, 3)));
  for (const accountID of [undefined, 1, String(PROFILE)]) {
    const result = await read(name, fakePlex([...range(1, 600), movie(601, { accountID })]));
    assert.equal(result.code, "WRONG_ACCOUNT_IN_HISTORY");
    assert.equal(plays(name).length, 3);
    assert.equal(stored(name), 3);
  }
  assert.equal(moves(name)[0].status, "failed");
  assert.equal(moves(name)[0].hasCompleteRead, true);
});

test("an address that lets everybody in is refused before the owner's token is sent", async () => {
  const name = newUser();
  const plex = fakePlex(range(1, 3));
  plex.deps.addresses = [LAN];
  assert.equal((await read(name, plex)).code, "ADDRESS_WITHOUT_SIGN_IN");
  assert.equal(plex.requests.some((request) => request.token === TOKEN), false);
  assert.equal(plays(name).length, 0);

  for (const lanAccepts of [(token) => !token, (token) => Boolean(token)]) {
    const half = fakePlex(range(1, 3), { lanAccepts });
    half.deps.addresses = [LAN];
    assert.equal((await read(name, half)).code, "ADDRESS_WITHOUT_SIGN_IN");
  }

  const other = fakePlex(range(1, 3), { machine: "someone-else" });
  assert.equal((await read(name, other)).code, "PLEX_UNREACHABLE");
  assert.equal(other.requests.some((request) => request.token), false, "another server never sees a token");

  const both = fakePlex(range(1, 3));
  both.deps.addresses = [LAN, PUBLIC];
  assert.equal((await read(name, both)).ok, true);
  assert.equal(both.requests.some((request) => request.origin === LAN && request.token === TOKEN), false);
});

test("a read never moves to another address, and a failed page keeps the last complete read", async () => {
  const name = newUser();
  await read(name, fakePlex(range(1, 3)));
  const second = "https://plex-two.example.test";
  const plex = fakePlex(range(1, 1200));
  plex.deps.addresses = [PUBLIC, second];
  plex.down = (url) => url.searchParams.get("X-Plex-Container-Start") === "499";
  assert.equal((await read(name, plex)).code, "PLEX_READ_FAILED");
  assert.equal(plex.requests.some((request) => request.origin === second), false);
  assert.equal(plays(name).length, 3);
  let failures = 0;
  const flaky = fakePlex(range(1, 1200), { historyStatus: (url) => (url.searchParams.get("X-Plex-Container-Start") === "499" && failures++ < 2 ? 503 : 200) });
  assert.equal((await read(name, flaky)).ok, true, "a short fault is retried on the same address");
  assert.equal(plays(name).length, 1200);
});

test("a server token is renewed once, and an account JWT is never sent to the server", async () => {
  const name = newUser();
  const plex = fakePlex(range(1, 3));
  let refused = 0;
  plex.historyStatus = () => (refused++ === 0 ? 401 : 200);
  const forced = [];
  plex.deps.serverToken = async ({ force }) => { forced.push(force); return TOKEN; };
  assert.equal((await read(name, plex)).ok, true);
  assert.deepEqual(forced, [false, true]);
  const jwt = fakePlex(range(1, 3));
  jwt.deps.serverToken = async () => "a.b.c";
  assert.equal((await read(name, jwt)).code, "NO_SERVER_TOKEN");
  assert.equal(jwt.requests.length, 0);
});

test("pages that shift, grow or repeat are read again until they settle", async () => {
  const name = newUser();
  const onSecondPage = (change) => { let done = false; return (url) => { if (!done && url.searchParams.get("X-Plex-Container-Start") !== "0") { done = true; change(); } }; };
  const cases = {
    "a play lands during the read": (rows) => rows.push(movie(1201)),
    "a play is deleted": (rows) => rows.splice(3, 1),
    "one play goes and one arrives, so the total is unchanged": (rows) => { rows.splice(3, 1); rows.push(movie(1201)); },
  };
  for (const [label, change] of Object.entries(cases)) {
    const plex = fakePlex(range(1, 1200));
    plex.beforePage = onSecondPage(() => change(plex.rows));
    assert.equal((await read(name, plex)).ok, true, label);
    assert.deepEqual(plays(name).map((play) => play.history_key), plex.rows.map((row) => row.historyKey), label);
  }
  const before = plays(name).length;
  const repeating = fakePlex([...range(1, 700), movie(700)]);
  assert.equal((await read(name, repeating)).code, "PLEX_LIST_CHANGING", "a repeated row is never counted as whole");
  let next = 5000;
  const restless = fakePlex(range(1, 1200));
  restless.beforePage = () => restless.rows.push(movie(next++));
  assert.equal((await read(name, restless)).code, "PLEX_LIST_CHANGING");
  assert.equal(plays(name).length, before);
});

test("deleted titles and reused rating keys are kept but never identified", async () => {
  const name = newUser();
  const bare = ({ ratingKey, ...row }) => row;
  const rows = [
    bare(movie(1)), bare(episode(2)), movie(3, { ratingKey: "404" }),
    movie(4, { title: "Another film" }), movie(5, { originallyAvailableAt: "1988-01-01" }), episode(6, { index: 7 }),
    movie(7, { ratingKey: "22" }), episode(8, { grandparentTitle: "Other show" }), movie(9, { title: "DIG", originallyAvailableAt: undefined }),
  ];
  const { counts } = await read(name, fakePlex(rows));
  assert.deepEqual(counts, { total: 9, matched: 1, deleted: 3, changed: 5, no_ids: 0, other: 0 });
  for (const play of plays(name).slice(0, 8)) assert.equal(play.imdb_id + play.tmdb_id + play.tvdb_id, "", play.history_key);
  assert.deepEqual([plays(name)[1].show_title, plays(name)[1].season, plays(name)[1].episode], ["Show", 1, 2]);
  const noIds = await read(name, fakePlex([movie(1)], { movies: [{ ratingKey: "10", title: "Dig", guid: "local://10" }] }));
  assert.equal(noIds.counts.no_ids, 1);
});

test("held plays follow a renamed user, and never reach a new user of the same name", async () => {
  const name = newUser();
  await read(name, fakePlex(range(1, 3)));
  assert.equal(tenancy.renameUserAccount({ dataDir, name, newName: `${name}-new`, beforeFolderMove: closeFolder }).status, 200);
  assert.equal(plays(`${name}-new`).length, 3);

  // The folder is kept, and something put the rows back (an older version, a copied file).
  const id = tenancy.userAccountId(`${name}-new`);
  assert.equal(tenancy.removeUserAccount({ dataDir, name: `${name}-new` }).status, 200);
  tenancy.addUserAccount({ dataDir, name: `${name}-new`, password: "Password123!" });
  assert.notEqual(tenancy.userAccountId(`${name}-new`), id);
  assert.equal(stored(`${name}-new`), 3);
  assert.deepEqual(moves(`${name}-new`), []);
  inside(`${name}-new`, () => holding.pruneHeldMoves());
  assert.equal(stored(`${name}-new`), 0);

  // The normal removal clears them even though the folder stays.
  const removed = newUser();
  await read(removed, fakePlex(range(1, 3)));
  const res = makeRes();
  await handleUserManage(makeReq({ method: "POST", cookies: cookie(signSession("rootadmin")), body: { name: removed, action: "remove", confirmName: removed } }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.ok(fs.existsSync(path.join(dataDir, "users", removed)));
  tenancy.addUserAccount({ dataDir, name: removed, password: "Password123!" });
  assert.equal(stored(removed), 0);
});

test("a rename during a read is followed, a removal ends it", async () => {
  const name = newUser();
  const plex = fakePlex(range(1, 1200));
  let changed = false;
  plex.beforePage = () => { if (!changed) { changed = true; tenancy.renameUserAccount({ dataDir, name, newName: `${name}-b`, beforeFolderMove: closeFolder }); } };
  assert.equal((await read(name, plex)).ok, true);
  assert.equal(plays(`${name}-b`).length, 1200);
  const leaving = fakePlex(range(1, 1200));
  leaving.beforePage = () => tenancy.removeUserAccount({ dataDir, name: `${name}-b` });
  assert.equal((await read(`${name}-b`, leaving)).code, "USER_REMOVED");
});

test("users from before lasting IDs get one, which survives other changes", () => {
  const name = newUser();
  const registry = tenancy.loadUsersRegistry(dataDir);
  delete registry.users.find((user) => user.name === name).id;
  tenancy.saveUsersRegistry(registry, dataDir);
  assert.equal(tenancy.userAccountId(name), "");
  const id = tenancy.ensureUserAccountId(name);
  assert.ok(id);
  tenancy.signOutUser({ dataDir, name });
  assert.equal(tenancy.ensureUserAccountId(name), id);
  assert.equal(tenancy.findUserByAccountId(id).name, name);
});

test("one read at a time, a cut-off read shows as interrupted, and 90 days clears everything", async () => {
  const name = newUser();
  const plex = fakePlex(range(1, 3));
  const first = await startManagedProfileRead({ userName: name, connectionId, accountId: PROFILE }, plex.deps);
  await assert.rejects(read(name, plex), { code: "READ_RUNNING" });
  assert.equal(moves(name)[0].status, "reading");
  await first.done;
  inside(name, () => db.prepare("UPDATE managed_profile_moves SET status='reading', reading_id='from-before-a-restart'").run());
  assert.equal(moves(name)[0].status, "interrupted");
  assert.equal(plays(name).length, 3, "the last complete read is still there");
  assert.equal((await read(name, plex)).ok, true);
  const later = Date.now() + 91 * 86_400_000;
  assert.deepEqual(inside(name, () => holding.listHeldMoves(later)), []);
  inside(name, () => holding.pruneHeldMoves(later));
  assert.equal(stored(name), 0);
});

test("full backups carry held plays, browser exports do not, and a restore interrupts the move and any running read", async () => {
  assert.equal(BROWSER_BACKUP_COLLECTIONS.some((name) => name.startsWith("managedProfile")), false);
  const seed = () => {
    const begun = holding.beginHeldRead({ serverId: "machine-1", accountId: PROFILE, profileTitle: "Kid" });
    holding.saveHeldBatch(begun, [{ historyKey: "h1", ratingKey: "", type: "movie", title: "Dig", showTitle: "", season: null, episode: null, releaseDate: "", viewedAt: 5, match: "deleted", ids: {} }]);
    return begun;
  };
  const done = seed();
  holding.completeHeldRead(done, { total: 1, deleted: 1 });
  holding.finishHeldRead(done);
  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const filePath = path.join(FULL_BACKUPS_DIR, "plekt-backup-20261225T000000Z.encrypted.json");
  writeEncryptedPlektBackup(filePath, "correct horse battery staple");
  const running = seed();
  const job = await runPlektRestore({ filePath, passphrase: "correct horse battery staple" });
  assert.equal(job.status, "complete", job.error);
  const [move] = holding.listHeldMoves();
  assert.equal(move.status, "interrupted");
  assert.deepEqual(holding.heldPlays(move.id).map((play) => [play.history_key, play.viewed_at, play.season]), [["h1", 5, null]]);
  assert.equal(holding.saveHeldBatch(running, []), false, "a read running through the restore cannot carry on");
  assert.equal(holding.completeHeldRead(running, {}), false);
  holding.finishHeldRead(running);
  holding.clearHeldMoves();
});

test("the routes are for the install administrator only", async () => {
  const name = newUser();
  setUserAdministratorForTest(tenancy.setUserAdministrator, { dataDir, name, administrator: true });
  const plex = fakePlex([movie(1)]);
  const call = async (action, cookies, options = {}) => { const res = makeRes(); await handleManagedProfileMoves(makeReq({ cookies, ...options }), res, action, plex.deps); return res; };
  for (const action of ["profiles", "status", "read"]) {
    for (const cookies of [{}, cookie(signSession(name, { role: "user", activeUser: name })), cookie(signSession(name, { activeUser: name }))]) {
      assert.ok([401, 403].includes((await call(action, cookies, { method: action === "read" ? "POST" : "GET", body: {} })).statusCode), action);
    }
  }
  const admin = cookie(signSession("rootadmin"));
  const listed = await call("profiles", admin, { query: { connectionId } });
  assert.deepEqual(listed.body.profiles, [{ id: PROFILE, title: "Kid" }]);
  assert.equal(listed.body.servers[0].serverId, "machine-1");
  assert.equal((await call("read", admin, { method: "POST", body: { user: name, connectionId, accountId: PROFILE } })).statusCode, 202);
  let status;
  for (let i = 0; i < 100 && status?.body.moves[0].status !== "ready"; i += 1) { await new Promise((resolve) => setTimeout(resolve, 10)); status = await call("status", admin, { query: { user: name } }); }
  assert.equal(status.body.moves[0].recent[0].title, "Dig");
  assert.doesNotMatch(JSON.stringify(status.body) + JSON.stringify(listed.body), /server-token|a\.b\.c|https?:/);
});

test("100,000 plays are read without holding up the server", { timeout: 180_000 }, async (t) => {
  const name = newUser();
  const plex = fakePlex(range(1, 100_000, (n) => (n % 2 ? movie(n) : episode(n))));
  const delay = monitorEventLoopDelay({ resolution: 5 });
  for (const label of ["first read", "repeat read"]) {
    delay.reset(); delay.enable();
    const started = Date.now();
    assert.equal((await read(name, plex)).counts.matched, 100_000);
    delay.disable();
    const max = Math.round(delay.max / 1e6);
    t.diagnostic(`${label}: ${Date.now() - started} ms, longest pause ${max} ms, p99 ${Math.round(delay.percentile(99) / 1e6)} ms`);
    assert.ok(max < 500, `longest pause ${max} ms`);
  }
  assert.equal(stored(name), 100_000);
});
