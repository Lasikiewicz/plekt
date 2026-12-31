import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

// The offer to request the next season of a finished show. Seerr, a Plex server and a Silo server are stand-ins.
makeTempDataDir("plekt-next-seasons-");
setTestEnv({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123" });

const SHARED = "http://10.0.0.4:5055";
const PLEX = "http://10.0.0.1:32400";
const SILO = "http://10.0.0.2:9000";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { adminDb, bumpDataVersion, db, toJson } = await import("../server/src/db.js");
const { dispatch } = await import("../server/src/index.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { dropTitle } = await import("../server/src/utils/droppedTitles.js");
const { clearSeerrMediaStatusCache, invalidateSeerrMediaStatus } = await import("../server/src/utils/mediaAppLinks.js");
const { __resetNextSeasons } = await import("../server/src/utils/seerrNextSeasons.js");
const { BROWSER_BACKUP_COLLECTIONS, getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { resolveDbPath } = await import("../server/src/paths.js");
const { readSeerrAccount } = await import("../server/src/utils/seerrClient.js");
const { encryptCredential } = await import("../server/src/utils/credentialVault.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveSeerrMatch } = await import("../server/src/utils/seerrMatches.js");

for (const name of ["alice", "bob"]) assert.equal(tenancy.addUserAccount({ name, password: "a-long-password" }).status, 201);
const ADMIN = AUTH.username;
let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
const inside = (name, work) => { const { accountId, ...context } = tenancy.resolveActiveTenant(name); return runWithUserContext(context, work); };

async function call(route, { as = "alice", open = "", method = "GET", query = {}, body } = {}) {
  const headers = { "content-type": "application/json", host: "plekt.test" };
  const req = { method, path: `/api/${route}`, url: `/api/${route}`, query, body, ip: "127.0.0.1", cookies: { [COOKIE]: auth.signSession(as, { role: as === ADMIN ? "admin" : "user", activeUser: open || (as === ADMIN ? "admin" : as) }) }, headers, get: (name) => headers[String(name).toLowerCase()], resume() {} };
  const res = { statusCode: 200, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.clearCookie = () => res;
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const user = (id, permissions) => ({ id, email: `u${id}@example.com`, username: `seerr${id}`, userType: 2, permissions, createdAt: `2026-01-0${id}T00:00:00.000Z` });
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const range = (count) => Array.from({ length: count }, (_, index) => index + 1);

let library; // by show: the episodes Plex has, as [season, episode]
let silo; // by show: the seasons Silo has, or null for a server that is off
let requested; // extra fields of a title on Seerr, by show
let override; // (entry) => Response, for one-off answers from anybody
let quota;
let shows; // what was made by `makeShow`
let asked = [];
let later = 0; // added to the clock, which only ever goes forward
const realNow = Date.now;
Date.now = () => realNow() + later;
const minutes = (count) => { later += count * 60_000; };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  const actor = Number(new Headers(options.headers).get("x-api-user")) || 1;
  const entry = { origin: url.origin, method: options.method || "GET", path: url.pathname.replace("/api/v1", ""), search: url.search, actor };
  asked.push(entry);
  const special = await override?.(entry);
  if (special) return special;
  if (url.origin === PLEX) {
    if (entry.path.endsWith("/allLeaves")) return json({ MediaContainer: { Metadata: (library[entry.path.split("/")[3]] || []).map(([parentIndex, index]) => ({ ratingKey: `${parentIndex}${index}`, type: "episode", parentIndex, index })) } });
    const id = Object.keys(library).find((key) => url.searchParams.get("guid")?.endsWith(`//${key}`) || url.searchParams.get("guid")?.endsWith(`//9${key}`));
    return json({ MediaContainer: { Metadata: id ? [{ ratingKey: id, type: "show", title: shows[id].title }] : [] } });
  }
  if (url.origin === SILO) {
    if (entry.path.endsWith("/libraries")) return json({ items: [{ id: "tv", type: "series", name: "TV" }] });
    if (entry.path.endsWith("/seasons")) return json({ items: (silo[entry.path.split("/").at(-2)] || []).map((season_number) => ({ season_number })) });
    return json({ items: Object.keys(silo).map((id) => ({ content_id: id, type: "series", title: shows[id].title, tmdb_id: id })) });
  }
  if (url.origin !== SHARED) return json({}, 404);
  if (entry.path === "/settings/public") return json({ movie4kEnabled: false, series4kEnabled: false, mediaServerType: 1 });
  if (entry.path === "/auth/me") return json(user(actor, actor === 1 ? 2 : 32));
  if (entry.path.endsWith("/quota")) return quota();
  const show = shows[/^\/tv\/(\d+)$/.exec(entry.path)?.[1]];
  if (!show) return json({ message: "no" }, 404);
  return json({ id: show.id, seasons: Object.entries(show.seasons).map(([number, dates]) => ({ seasonNumber: Number(number), episodeCount: dates.length, airDate: dates[0] })), ...requested[show.id] });
};
test.after(() => { globalThis.fetch = realFetch; Date.now = realNow; });

const metadataStmt = db.prepare("INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, tvdb_id, media_type, title, details, status, schema_version, updated_at_ms) VALUES (?, ?, ?, 'tv', ?, ?, ?, 99, ?)");
const seasonStmt = db.prepare("INSERT OR REPLACE INTO tvdb_season_cache (id, tvdb_id, season_number, details, updated_at_ms) VALUES (?, ?, ?, ?, ?)");
/** A show with its seasons as lists of air dates. Its TVDB ID is its TMDB ID with a 9 in front. */
function makeShow(id, seasons, { status = "Continuing" } = {}) {
  const tvdb = `9${id}`;
  const show = { id, title: `Show ${id}`, seasons };
  shows[id] = show;
  const details = { id, name: show.title, status, first_air_date: "2020-01-01", external_ids: { tvdb_id: Number(tvdb), tmdb_id: id }, tv_synopsis_language_version: 1, original_language: "en", seasons: Object.entries(seasons).map(([number, dates]) => ({ season_number: Number(number), episode_count: dates.length })) };
  adminDb.transaction(() => {
    metadataStmt.run(`tv_${id}`, String(id), tvdb, show.title, toJson(details), status, Date.now());
    for (const [number, dates] of Object.entries(seasons)) seasonStmt.run(`${tvdb}_${number}`, tvdb, Number(number), JSON.stringify({ episodes: dates.map((aired, index) => ({ id: Number(`${id}${number}${index}`), name: "x", overview: "x", number: index + 1, seasonNumber: Number(number), aired })) }), Date.now());
  })();
  return show;
}
let plays = 0;
const watch = (as, id, season, episodes, extra = {}) => inside(as, async () => {
  for (const episode of episodes) {
    plays += 1;
    await insertWatchRecord({ title: `Episode ${episode}`, media_type: "episode", show_title: shows[id].title, tmdb_id: String(id), show_tmdb_id: String(id), show_tvdb_id: `9${id}`, season, episode, source: "plex", watched_at: new Date(Date.now() - 86_400_000 + plays * 1000).toISOString(), sync_dispatch_telemetry: "Dispatch status: success", ...extra });
  }
});
const OLD = [day(-800), day(-793), day(-786)];
const NEW = [day(-60), day(-53), day(-46)];
const whole = (season, count = 3) => range(count).map((episode) => [season, episode]);
/** Two seasons, of which the first is there and watched by alice. */
async function finishedShow(id, seasons = { 1: OLD, 2: NEW }) {
  makeShow(id, seasons);
  library[id] = whole(1);
  await watch("alice", id, 1, [1, 2, 3]);
}

const access = async (as, open) => (await call("seerr/status", { as, open })).body.seerr;
async function offersOf(as = "alice", { only, open = "", page } = {}) {
  const { account, connection } = page || await access(as, open);
  asked = [];
  return (await call("seerr/next-seasons", { as, open, query: { account, connection, ...(only ? { mediaId: String(only) } : {}) } })).body;
}
const seasonsOf = ({ offers }) => offers.map(({ mediaId, season }) => [mediaId, season]);
const dismiss = async (as, mediaId, season, open = "") => { const { account, connection } = await access(as, open); return (await call("seerr/dismiss-season", { as, open, method: "POST", body: { mediaId, season, title: "x", account, connection } })).body; };
const setSwitch = (as, nextSeasons) => call("config", { as, method: "POST", body: { requests: { nextSeasons } } });
/** Forgets everything that was looked up, as a restart does. */
const forget = (...names) => { for (const name of names.length ? names : ["alice", "bob"]) inside(name, () => { clearSeerrMediaStatusCache(); __resetNextSeasons(); }); };

test.beforeEach(async () => {
  [library, silo, requested, shows] = [{}, {}, {}, {}];
  override = null;
  quota = () => json({ movie: { limit: 0 }, tv: { limit: 0 } });
  adminDb.exec("DELETE FROM seerr_matches; DELETE FROM seerr_proxy_problem; DELETE FROM tmdb_metadata_cache; DELETE FROM tvdb_season_cache; DELETE FROM tmdb_season_cache;");
  await runAsAdmin(() => saveMediaConfig({ tmdb: { apiKey: "k" }, seerr: { baseUrl: SHARED, apiKey: "key-SECRET", disabled: false } }));
  for (const [name, id] of [["alice", 2], ["bob", 3]]) {
    await inside(name, async () => {
      db.exec("DELETE FROM watch_history; DELETE FROM playstate; DELETE FROM dropped_titles; DELETE FROM season_offer_dismissals; DELETE FROM show_season_source; DELETE FROM settings; DELETE FROM media_connections;");
      await saveMediaConfig({ requests: { nextSeasons: true }, plex: { baseUrl: PLEX, token: "t", username: "sam", authMode: "manual" }, connections: {} });
      bumpDataVersion();
    });
    saveSeerrMatch(tenancy.ensureUserAccountId(name), SHARED, readSeerrAccount(user(id, 32)));
  }
  forget();
  asked = [];
});

test("a finished last season offers the next one, asked of Seerr as the matched account", async () => {
  await finishedShow(10);
  const answer = await offersOf();
  assert.deepEqual(answer.offers, [{ mediaId: 10, title: "Show 10", posterUrl: "", finished: 1, season: 2 }]);
  assert.deepEqual([answer.ok, answer.remaining, answer.quota], [true, 0, { known: true, limit: 0, remaining: 0, days: 0 }]);
  assert.deepEqual([...new Set(asked.filter(({ origin, path: at }) => origin === SHARED && at !== "/settings/public").map(({ actor }) => actor))], [2]);
  assert.deepEqual(seasonsOf(await offersOf("alice", { only: 10 })), [[10, 2]]);
  assert.deepEqual(seasonsOf(await offersOf("alice", { only: 11 })), []);
  // Nobody else has watched it.
  assert.deepEqual(seasonsOf(await offersOf("bob")), []);
});

test("nothing is offered before every aired episode is watched, and one that has not aired does not count", async () => {
  makeShow(10, { 1: OLD, 2: NEW });
  library[10] = whole(1);
  await watch("alice", 10, 1, [1, 2]);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  assert.deepEqual(asked.filter(({ path: at }) => at === "/tv/10"), [], "what Plekt knows itself is enough to say no");
  await watch("alice", 10, 1, [3]);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  // An episode of the finished season with no date, or one in the future, is not an aired one.
  makeShow(11, { 1: [day(-800), day(-793), null], 2: NEW });
  library[11] = whole(1, 2);
  await watch("alice", 11, 1, [1, 2]);
  assert.deepEqual(seasonsOf(await offersOf("alice", { only: 11 })), [[11, 2]]);
});

test("an episode marked unwatched again ends the offer, and a second play of one does not", async () => {
  await finishedShow(10);
  await watch("alice", 10, 1, [1]);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  inside("alice", () => { db.prepare("UPDATE watch_history SET sync_action='unwatched' WHERE season=1 AND episode=2").run(); bumpDataVersion(); });
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("the next season has to have started, and one still running counts", async () => {
  const cases = [[20, [day(1), day(8)], []], [21, [null, null], []], [22, [day(0), day(7)], [[22, 2]]], [23, [day(-7), day(0), day(7)], [[23, 2]]]];
  for (const [id, dates, expected] of cases) {
    await finishedShow(id, { 1: OLD, 2: dates });
    assert.deepEqual(seasonsOf(await offersOf("alice", { only: id })), expected, String(dates));
  }
  await finishedShow(24, { 1: OLD });
  assert.deepEqual(seasonsOf(await offersOf("alice", { only: 24 })), [], "there is no next season");
});

test("a season that is there, even in part, is not offered, and a part of the finished one is enough", async () => {
  await finishedShow(10);
  library[10] = [...whole(1), [2, 1]];
  assert.deepEqual(seasonsOf(await offersOf()), []);
  forget();
  // Everything was watched, but only one episode is still there.
  library[10] = [[1, 3]];
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  forget();
  library[10] = [];
  assert.deepEqual(seasonsOf(await offersOf()), [], "a show that is not in the library has no last season");
});

test("the offer follows the last season in the library, not the last one watched", async () => {
  makeShow(10, { 1: OLD, 2: [day(-407), day(-400)], 3: [day(-300)], 4: [day(-200)] });
  library[10] = [...whole(1), [2, 1]];
  await watch("alice", 10, 1, [1, 2, 3]);
  assert.deepEqual(seasonsOf(await offersOf()), [], "season 2 is there and not started");
  await watch("alice", 10, 2, [1]);
  assert.deepEqual(seasonsOf(await offersOf()), [], "season 2 is started and not finished, though season 1 is");
  await watch("alice", 10, 2, [2]);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 3]]);
  // Seen somewhere else already.
  await watch("alice", 10, 3, [1]);
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("specials are never offered and never needed", async () => {
  makeShow(10, { 0: [day(-700)], 1: OLD, 2: NEW });
  library[10] = whole(1);
  await watch("alice", 10, 1, [1, 2, 3]);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]], "a special that was not watched changes nothing");
  makeShow(11, { 0: [day(-700)], 1: OLD });
  library[11] = [[0, 1]];
  await watch("alice", 11, 0, [1]);
  assert.deepEqual(seasonsOf(await offersOf("alice", { only: 11 })), [], "finished specials do not offer season 1");
  assert.deepEqual(asked.filter(({ path: at }) => at === "/tv/11"), [], "and nobody is asked about them");
});

test("a season Seerr has, or was asked for, is not offered, and a declined or deleted one is", async () => {
  const request = (status, id = 2) => ({ mediaInfo: { status: 3, requests: [{ id: 1, status, is4k: false, requestedBy: { id }, seasons: [{ seasonNumber: 2 }] }] } });
  const cases = [
    [request(1), []], [request(2, 9), []], [request(4), []], [request(3), [[10, 2]]], [request(5), [[10, 2]]],
    [{ mediaInfo: { status: 4, seasons: [{ seasonNumber: 2, status: 5 }] } }, []],
    [{ mediaInfo: { status: 4, seasons: [{ seasonNumber: 2, status: 7 }] } }, [[10, 2]]],
    [{ mediaInfo: { status: 3, downloadStatus: [{ episode: { seasonNumber: 2 } }] } }, []],
    [{ mediaInfo: { status: 6 } }, []],
    // What is there or asked for only in 4K leaves the standard quality open.
    [{ mediaInfo: { status: 3, requests: [{ id: 1, status: 1, is4k: true, requestedBy: { id: 2 }, seasons: [{ seasonNumber: 2 }] }] } }, [[10, 2]]],
    [{ mediaInfo: { status: 1, status4k: 4, seasons: [{ seasonNumber: 2, status: 1, status4k: 5 }] } }, [[10, 2]]],
    [{ mediaInfo: { status: 1, status4k: 3, downloadStatus4k: [{ episode: { seasonNumber: 2 } }] } }, [[10, 2]]],
  ];
  await finishedShow(10);
  for (const [extra, expected] of cases) {
    requested[10] = extra;
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), expected, JSON.stringify(extra));
  }
});

test("a media server, Seerr or its settings that do not answer mean no offer", async () => {
  await finishedShow(10);
  const down = [
    ["Plex", ({ origin }) => (origin === PLEX ? json({}, 500) : null)],
    ["Seerr's title", ({ path: at }) => (at === "/tv/10" ? json({ message: "x" }, 500) : null)],
    ["Seerr's settings", ({ path: at }) => (at === "/settings/public" ? json({}, 500) : null)],
  ];
  for (const [name, answer] of down) {
    override = answer;
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [], name);
    override = null;
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]], `${name} is back`);
  }
});

test("one server that is off hides what another one says is missing", async () => {
  await finishedShow(10);
  await inside("alice", () => saveMediaConfig({ jellyfin: { baseUrl: "http://10.0.0.3:8096", apiKey: "k", userId: "u", authMode: "manual" } }));
  override = ({ origin }) => (origin === "http://10.0.0.3:8096" ? json({}, 500) : null);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  override = ({ origin }) => (origin === "http://10.0.0.3:8096" ? json({ Items: [] }) : null);
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
});

test("Silo is asked as well, though it does not count for request states", async () => {
  await finishedShow(10);
  await inside("alice", async () => {
    const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
    saveMediaConnection({ provider: "silo", baseUrl: SILO, serverId: "s", serverName: "Silo", authDeviceId: getOrCreateAuthDevice("silo").id, remoteUserId: "p", remoteUsername: "Alice", authKind: "silo_api_key", credential: "k" });
  });
  silo = { 10: [1, 2] };
  assert.deepEqual(seasonsOf(await offersOf()), []);
  assert.ok(asked.some(({ origin }) => origin === SILO), "Silo was asked");
  silo = { 10: [1] };
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  override = ({ origin }) => (origin === SILO ? json({}, 500) : null);
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("a show whose seasons Plekt and Seerr count differently is left alone", async () => {
  await finishedShow(10);
  requested[10] = { seasons: [{ seasonNumber: 1, airDate: OLD[0] }, { seasonNumber: 2, airDate: day(-500) }] };
  assert.deepEqual(seasonsOf(await offersOf()), [], "season 2 started at another time on Seerr");
  requested[10] = { seasons: [{ seasonNumber: 1, airDate: OLD[0] }] };
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), [], "Seerr has no season 2");
  requested = {};
  forget();
  const { readEpisodeOrder } = await import("../server/src/utils/episodeOrder.js");
  await inside("alice", () => {
    db.prepare("INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES ('episode-order:v1:910', ?, 1)").run(toJson({ order: "dvd" }));
    assert.equal(readEpisodeOrder("910").order, "dvd");
  });
  assert.deepEqual(seasonsOf(await offersOf()), [], "another episode order was chosen for it");
});

test("a dropped show and one without a TMDB ID are left alone", async () => {
  await finishedShow(10);
  await inside("alice", () => dropTitle({ media_type: "tv", title: "Show 10", tmdb_id: "10" }, { sync: false }));
  assert.deepEqual(seasonsOf(await offersOf()), []);
  shows[12] = { id: 12, title: "Nameless Show", seasons: {} };
  await watch("alice", 12, 1, [1], { tmdb_id: null, show_tmdb_id: null, show_tvdb_id: null });
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("a dismissed season stays away for that account only, also after the database is opened again", async () => {
  await finishedShow(10, { 1: OLD, 2: NEW, 3: [day(-7)] });
  await watch("bob", 10, 1, [1, 2, 3]);
  assert.deepEqual(await dismiss("alice", 10, 2), { ok: true });
  assert.deepEqual(await dismiss("alice", 10, 2), { ok: true }, "twice is no problem");
  assert.deepEqual(seasonsOf(await offersOf()), []);
  assert.deepEqual(asked.filter(({ path: at }) => at === "/tv/10"), [], "nobody is asked about it any more");
  assert.deepEqual(seasonsOf(await offersOf("bob")), [[10, 2]]);
  const stored = new Database(resolveDbPath(tenancy.resolveActiveTenant("alice").dataDir), { readonly: true });
  assert.deepEqual(stored.prepare("SELECT tmdb_id, season, title FROM season_offer_dismissals").all(), [{ tmdb_id: 10, season: 2, title: "x" }]);
  stored.close();
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), []);
  // Season 2 has arrived and is finished, so season 3 is a new question.
  library[10] = [...whole(1), ...whole(2)];
  await watch("alice", 10, 2, [1, 2, 3]);
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 3]]);
});

test("a dismissal while the show is being checked counts at once", async () => {
  await finishedShow(10);
  const page = await access("alice");
  override = async ({ path: at }) => { if (at === "/tv/10") { override = null; await inside("alice", async () => (await import("../server/src/utils/seasonDismissals.js")).dismissSeason({ tmdbId: 10, season: 2 })); } };
  assert.deepEqual(seasonsOf(await offersOf("alice", { page })), []);
});

test("an administrator with a user's account open sees, dismisses and asks as that user", async () => {
  await finishedShow(10);
  const answer = await offersOf(ADMIN, { open: "alice" });
  assert.deepEqual([seasonsOf(answer), answer.seerr.actsFor], [[[10, 2]], "alice"]);
  assert.deepEqual([...new Set(asked.filter(({ origin, path: at }) => origin === SHARED && at !== "/settings/public").map(({ actor }) => actor))], [2]);
  assert.deepEqual(seasonsOf(await offersOf(ADMIN)), [], "not in their own account");
  await dismiss(ADMIN, 10, 2, "alice");
  assert.deepEqual(seasonsOf(await offersOf("alice")), []);
});

test("turned off, nothing is worked out and nobody is asked, for that user only", async () => {
  await finishedShow(10);
  await watch("bob", 10, 1, [1, 2, 3]);
  const page = await access("alice");
  assert.equal((await setSwitch("alice", false)).statusCode, 200);
  const answer = await offersOf("alice", { page });
  assert.deepEqual([answer.ok, answer.offers, asked], [true, [], []]);
  assert.equal((await inside("alice", () => loadMediaConfig())).requests.nextSeasons, false);
  assert.deepEqual(seasonsOf(await offersOf("bob")), [[10, 2]]);
  await setSwitch("alice", true);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  // Nobody has to turn it on.
  const untouched = await inside("bob", () => { db.exec("DELETE FROM settings"); bumpDataVersion(); return loadMediaConfig(); });
  assert.equal(untouched.requests.nextSeasons, true);
  // Turned off while the shows are being checked.
  forget();
  override = async ({ path: at }) => { if (at === "/tv/10") { override = null; await setSwitch("alice", false); } };
  assert.deepEqual(seasonsOf(await offersOf("alice", { page })), []);
});

test("a user without a match or a Seerr gets no offer", async () => {
  await finishedShow(10);
  const page = await access("alice");
  adminDb.exec("DELETE FROM seerr_matches");
  const old = await offersOf("alice", { page });
  assert.deepEqual([old.ok, old.code, old.offers], [false, "stale_page", undefined]);
  assert.equal((await offersOf("alice")).code, "unmatched");
  await runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: "", apiKey: "", disabled: false } }));
  assert.equal((await offersOf("alice")).code, "not_configured");
  await inside("alice", () => saveMediaConfig({ seerr: { baseUrl: SHARED, apiKey: "own-SECRET", disabled: false } }));
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]], "a Seerr of their own needs no match");
});

test("what was found through one Seerr account does not count for another", async () => {
  await finishedShow(10);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  requested[10] = { mediaInfo: { status: 3, requests: [{ id: 1, status: 1, is4k: false, requestedBy: { id: 4 }, seasons: [{ seasonNumber: 2 }] }] } };
  saveSeerrMatch(tenancy.ensureUserAccountId("alice"), SHARED, readSeerrAccount(user(4, 32)));
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("a stale page can neither read nor dismiss", async () => {
  await finishedShow(10);
  const { account, connection } = await access("alice");
  for (const page of [{ account: "bob", connection }, { account, connection: "old" }, {}]) {
    assert.equal((await offersOf("alice", { page })).code, "stale_page");
    assert.equal((await call("seerr/dismiss-season", { method: "POST", body: { mediaId: 10, season: 2, ...page } })).body.code, "stale_page");
  }
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  for (const mediaId of ["abc", "0", "", "-1", "1.5"]) {
    assert.equal((await call("seerr/next-seasons", { query: { account, connection, mediaId } })).statusCode, 400, mediaId);
  }
  for (const body of [{ mediaId: 10, season: 0 }, { mediaId: 10 }, { mediaId: "10", season: 2 }, { mediaId: -1, season: 2 }]) {
    assert.equal((await call("seerr/dismiss-season", { method: "POST", body: { ...body, account, connection } })).statusCode, 400);
  }
});

test("the limit goes along, and one that cannot be read is said to be unknown", async () => {
  await finishedShow(10);
  quota = () => json({ movie: { limit: 0 }, tv: { limit: 2, used: 2, remaining: 0, days: 7 } });
  let answer = await offersOf();
  assert.deepEqual([seasonsOf(answer), answer.quota], [[[10, 2]], { known: true, limit: 2, remaining: 0, days: 7 }]);
  quota = () => json({ message: "x" }, 500);
  answer = await offersOf();
  assert.deepEqual([seasonsOf(answer), answer.quota.known], [[[10, 2]], false]);
  await dismiss("alice", 10, 2);
  assert.equal("quota" in await offersOf(), false, "without an offer the limit is not asked for");
});

test("a season requested through Plekt is no longer offered", async () => {
  await finishedShow(10);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  const { account, connection } = await access("alice");
  override = ({ method }) => (method === "POST" ? json({ id: 5, status: 1, type: "tv", media: { tmdbId: 10 }, requestedBy: { id: 2 }, seasons: [{ seasonNumber: 2 }] }, 201) : null);
  assert.equal((await call("seerr/request", { method: "POST", body: { mediaType: "tv", mediaId: 10, seasons: [2], account, connection } })).body.ok, true);
  override = null;
  requested[10] = { mediaInfo: { status: 2, requests: [{ id: 5, status: 1, is4k: false, requestedBy: { id: 2 }, seasons: [{ seasonNumber: 2 }] }] } };
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("one answer checks a few shows, the last watched first, and the next one goes on with the rest", async () => {
  for (const id of range(20).map((number) => 100 + number)) await finishedShow(id);
  const askedShows = () => asked.filter(({ path: at }) => at.startsWith("/tv/")).map(({ path: at }) => Number(at.slice(4)));
  const first = await offersOf();
  assert.deepEqual([first.offers.length, first.remaining, askedShows().sort()], [8, 12, range(8).map((number) => 112 + number)]);
  const second = await offersOf();
  assert.deepEqual([second.offers.length, second.remaining, askedShows().length], [16, 4, 8]);
  const third = await offersOf();
  assert.deepEqual([third.offers.length, third.remaining], [20, 0]);
  assert.deepEqual(third.offers.map(({ mediaId }) => mediaId), range(20).map((number) => 121 - number));
  await offersOf();
  assert.deepEqual(askedShows(), [], "what is known is not asked again");
  // One user's findings are not another's.
  assert.deepEqual(seasonsOf(await offersOf("bob")), []);
});

test("a server that is off is not asked for show after show", async () => {
  for (const id of range(8).map((number) => 200 + number)) await finishedShow(id);
  override = ({ path: at }) => (at.startsWith("/tv/") ? json({ message: "x" }, 502) : null);
  const answer = await offersOf();
  assert.deepEqual([answer.ok, answer.offers, answer.remaining], [true, [], 0]);
  assert.ok(asked.filter(({ path: at }) => at.startsWith("/tv/")).length <= 5, "the ones under way, but not all eight");
  // Two shows that Seerr cannot answer about say nothing about the others.
  forget();
  override = ({ path: at }) => (["/tv/208", "/tv/207"].includes(at) ? json({ message: "x" }, 502) : null);
  assert.equal((await offersOf()).offers.length, 6);
});

/** Plex with a copy of the show per library, each a list of episodes, or null for one that cannot be read. */
const inCopies = (copies) => ({ origin, path: at }) => {
  if (origin !== PLEX) return null;
  const show = (ratingKey) => ({ ratingKey, type: "show", title: "Show 10" });
  const [, key, leaves] = /metadata\/(\w+)(\/allLeaves)?$/.exec(at) || [];
  if (!key) return json({ MediaContainer: { Metadata: Object.keys(copies).map(show) } });
  if (!leaves) return json({ MediaContainer: { Metadata: [show(key)] } });
  return copies[key] ? json({ MediaContainer: { Metadata: copies[key].map(([parentIndex, index]) => ({ ratingKey: `${key}${parentIndex}${index}`, type: "episode", parentIndex, index })) } }) : json({}, 500);
};

test("a show in two Plex libraries counts with everything both have", async () => {
  await finishedShow(10);
  const both = [...whole(1), ...whole(2)];
  for (const [copies, expected] of [
    [{ uhd: whole(1), hd: both }, []], [{ hd: both, uhd: whole(1) }, []], [{ uhd: whole(1), hd: whole(1) }, [[10, 2]]],
    // What the other copy has is not known then.
    [{ uhd: whole(1), hd: null }, []], [{ hd: null, uhd: whole(1) }, []],
  ]) {
    __resetPlexIdentityCache();
    override = inCopies(copies);
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), expected, JSON.stringify(Object.keys(copies)));
  }
  __resetPlexIdentityCache();
});

/** The same Plex when it does not know the outside IDs, so that the copies are found by name. The details of `broken` cannot be read. */
const byName = (copies, broken = []) => {
  const byId = inCopies(copies);
  return (entry) => {
    if (entry.origin === PLEX && entry.path === "/accounts") return json({ MediaContainer: { Account: [{ id: 1, name: "sam" }] } });
    if (entry.origin === PLEX && entry.path === "/library/all") return json({ MediaContainer: { Metadata: [] } });
    const key = /metadata\/(\w+)$/.exec(entry.path)?.[1];
    if (entry.origin !== PLEX || !key) return byId(entry);
    return broken.includes(key) ? json({}, 500) : json({ MediaContainer: { Metadata: [{ ratingKey: key, type: "show", title: "Show 10", Guid: [{ id: "tmdb://10" }] }] } });
  };
};

test("a Plex copy found by name whose details cannot be read is not known, and the search is not kept", async () => {
  await finishedShow(10);
  const both = [...whole(1), ...whole(2)];
  // The tests before have a Plex without the account, which is remembered for a while.
  minutes(60);
  const status = async () => (await call("seerr/media-status", { query: { mediaType: "tv", mediaId: "10", account: (await access("alice")).account, forceRefresh: "1" } })).body;
  for (const copies of [{ uhd: whole(1), hd: both }, { hd: both, uhd: whole(1) }]) {
    __resetPlexIdentityCache();
    forget();
    override = byName(copies, ["hd"]);
    assert.deepEqual(seasonsOf(await offersOf()), []);
    const { unknown, sources, seasons } = await status();
    assert.deepEqual([unknown, sources[0].failed, seasons[0].available], [true, true, 3], "what the other copy has still counts");
    override = byName(copies);
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [], "Plex is well again, and the copy with season 2 is found");
    assert.deepEqual((await status()).seasons.map(({ available }) => available), [3, 3]);
  }
  // The failed read is what stood in the way.
  __resetPlexIdentityCache();
  override = byName({ uhd: whole(1), hd: whole(1) }, ["hd"]);
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), []);
  override = byName({ uhd: whole(1), hd: whole(1) });
  minutes(2);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  __resetPlexIdentityCache();
});

test("a server shared with the user counts once it is included in the Seerr checks", async () => {
  await finishedShow(10);
  const connection = await inside("alice", async () => {
    await saveMediaConfig({ plex: { baseUrl: "", token: "" } });
    const device = getOrCreateAuthDevice("plex", { publicJwk: { kid: "k" }, encryptedPrivateKey: encryptCredential("x") });
    return saveMediaConnection({ provider: "plex", baseUrl: PLEX, serverId: "s", serverName: "Admin Plex", serverOwned: false, authDeviceId: device.id, remoteUserId: "p", remoteUsername: "Alice", authKind: "plex_legacy", credential: "k", serverCredential: "k" });
  });
  forget();
  assert.deepEqual(seasonsOf(await offersOf()), []);
  // As the switch in the server's settings saves it.
  const include = (seerrInclude) => call("config", { method: "POST", body: { connections: { [connection.id]: { provider: "plex", seerrInclude } } } });
  assert.equal((await include(true)).statusCode, 200);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  await include(false);
  assert.deepEqual(seasonsOf(await offersOf()), []);
});

test("Emby and Jellyfin are asked like Plex", async () => {
  const EMBY = "http://10.0.0.3:8096";
  for (const provider of ["emby", "jellyfin"]) {
    await inside("alice", () => saveMediaConfig({ plex: { baseUrl: "", token: "", disabled: true }, emby: { baseUrl: "", apiKey: "", disabled: true }, [provider]: { baseUrl: EMBY, apiKey: "k", userId: "u1", disabled: false } }));
    await finishedShow(10);
    let owned = whole(1);
    override = ({ origin, path: at, search }) => {
      if (origin !== EMBY) return null;
      const items = (list) => json({ Items: list, TotalRecordCount: list.length });
      const episodes = () => items(owned.map(([ParentIndexNumber, IndexNumber]) => ({ Id: `${ParentIndexNumber}${IndexNumber}`, Type: "Episode", SeriesId: "s10", ParentIndexNumber, IndexNumber, UserData: {} })));
      if (/\/Shows\/s10\/Episodes/.test(at) || /ParentId=s10/i.test(search)) return episodes();
      return items([{ Id: "s10", Type: "Series", Name: "Show 10", ProviderIds: { Tmdb: "10", Tvdb: "910" } }]);
    };
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]], provider);
    owned = [...whole(1), [2, 1]];
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [], provider);
    override = ({ origin }) => (origin === EMBY ? json({}, 500) : null);
    owned = whole(1);
    forget();
    assert.deepEqual(seasonsOf(await offersOf()), [], `${provider} is off`);
    override = null;
    inside("alice", () => db.exec("DELETE FROM watch_history"));
  }
});

test("a season that counts its episodes on from the one before is finished under either count", async () => {
  makeShow(10, { 1: OLD, 2: [day(-407), day(-400)], 3: NEW });
  // Season 2 has the episodes 4 and 5, and the server calls them 1 and 2.
  seasonStmt.run("910_2", "910", 2, JSON.stringify({ episodes: [[4, -407], [5, -400]].map(([number, offset]) => ({ id: 1000 + number, name: "x", overview: "x", number, seasonNumber: 2, aired: day(offset) })) }), Date.now());
  library[10] = [...whole(1), ...whole(2, 2)];
  await watch("alice", 10, 2, [1]);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  await watch("alice", 10, 2, [2]);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 3]]);
});

test("two pages that ask at once share one check", async () => {
  await finishedShow(10);
  const page = await access("alice");
  const answers = await Promise.all([offersOf("alice", { page }), offersOf("alice", { page, only: 10 })]);
  assert.deepEqual(answers.map(seasonsOf), [[[10, 2]], [[10, 2]]]);
  assert.equal(asked.filter(({ path: at }) => at === "/tv/10").length, 1);
});

test("a status read before a change, or before the servers were changed, is not kept", async () => {
  await finishedShow(10);
  const { account } = await access("alice");
  const read = async () => { asked = []; await call("seerr/media-status", { query: { mediaType: "tv", mediaId: "10", account } }); return asked.filter(({ path: at }) => at === "/tv/10").length; };
  for (const change of [() => invalidateSeerrMediaStatus("tv", 10), () => inside("alice", () => clearSeerrMediaStatusCache()), () => {}]) {
    forget();
    override = ({ path: at }) => { if (at === "/tv/10") change(); };
    await read();
    override = null;
    assert.equal(await read(), change.toString() === "() => {}" ? 0 : 1, change.toString());
  }
});

test("an answer read through one connection is not given to the next", async () => {
  await finishedShow(10);
  const page = await access("alice");
  override = ({ path: at }) => { if (at === "/tv/10") saveSeerrMatch(tenancy.ensureUserAccountId("alice"), SHARED, readSeerrAccount(user(4, 32))); };
  assert.equal((await offersOf("alice", { page })).code, "stale_page");
});

test("an answer waits only so long for a slow server, and says that a show is left", async (t) => {
  await finishedShow(10);
  const page = await access("alice");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Each question to Plex takes a while, and one comes after the other.
  override = ({ origin }) => (origin === PLEX ? new Promise((resolve) => { setTimeout(resolve, 7000); }) : null);
  let answer = null;
  void offersOf("alice", { page }).then((body) => { answer = body; });
  let waited = 0;
  while (!answer && waited < 60) {
    for (let step = 0; step < 20; step += 1) await new Promise((resolve) => { setImmediate(resolve); });
    if (answer) break;
    waited += 1;
    t.mock.timers.tick(1000);
  }
  t.mock.timers.reset();
  assert.deepEqual([answer.offers, answer.remaining, waited], [[], 1, 12]);
});

// The clock moves in the tests below.

test("a verdict is looked at again after its time", async () => {
  await finishedShow(10);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  library[10] = [...whole(1), ...whole(2)];
  minutes(2);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  minutes(2);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  library[10] = whole(1);
  minutes(20);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  minutes(11);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
});

test("what a change through Plekt has overtaken never counts again", async () => {
  // A show that no other test has changed.
  await finishedShow(40);
  const pending = { mediaInfo: { status: 2, requests: [{ id: 5, status: 1, is4k: false, requestedBy: { id: 9 }, seasons: [{ seasonNumber: 2 }] }] } };
  requested[40] = pending;
  assert.deepEqual(seasonsOf(await offersOf()), []);
  requested = {};
  minutes(1);
  invalidateSeerrMediaStatus("tv", 40);
  // Old changes are forgotten with the next one.
  minutes(25);
  invalidateSeerrMediaStatus("movie", 1);
  assert.deepEqual(seasonsOf(await offersOf()), [[40, 2]]);

  // The change comes while the show is being checked, after Seerr was read and before Plex has answered.
  forget();
  requested[40] = pending;
  override = async ({ path: at }) => {
    if (!at.endsWith("/allLeaves")) return;
    override = null;
    while (!asked.some(({ path: other }) => other === "/tv/40")) await new Promise((resolve) => { setTimeout(resolve, 5); });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    requested = {};
    invalidateSeerrMediaStatus("tv", 40);
  };
  assert.deepEqual(seasonsOf(await offersOf()), []);
  assert.deepEqual(seasonsOf(await offersOf()), [[40, 2]]);
});

test("a changed media server ends every verdict", async () => {
  await finishedShow(10);
  const moveTo = (baseUrl) => call("config", { method: "POST", body: { plex: { baseUrl, token: `t${later}`, username: "sam", authMode: "manual" } } });
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
  await moveTo("http://10.0.0.9:32400");
  assert.deepEqual(seasonsOf(await offersOf()), [], "the new server does not answer");
  library[10] = [...whole(1), ...whole(2)];
  minutes(2);
  await moveTo(PLEX);
  assert.deepEqual(seasonsOf(await offersOf()), []);
  library[10] = whole(1);
  minutes(2);
  await moveTo(PLEX);
  assert.deepEqual(seasonsOf(await offersOf()), [[10, 2]]);
});

test("every show has its turn when there are more than one visit checks, and an offer stays", async () => {
  // Watched longest ago, behind many shows that have their next season already.
  await finishedShow(300);
  for (const id of range(30).map((number) => 300 + number)) { await finishedShow(id); library[id] = [...whole(1), ...whole(2)]; }
  const visit = async () => { let answer; for (let round = 0; round < 2; round += 1) answer = await offersOf(); minutes(40); return seasonsOf(answer); };
  assert.deepEqual([await visit(), await visit(), await visit(), await visit()], [[], [[300, 2]], [[300, 2]], [[300, 2]]]);
});

test("dismissals are in the backup, and go with the watch history when it is wiped", async () => {
  await inside("alice", async () => {
    const { dismissSeason, dismissedSeasons } = await import("../server/src/utils/seasonDismissals.js");
    dismissSeason({ tmdbId: 10, season: 2, title: "Show 10" }, { now: 5 });
    assert.ok(BROWSER_BACKUP_COLLECTIONS.includes("seasonOfferDismissals"));
    const documents = getFullBackup("test").collections.seasonOfferDismissals;
    db.exec("DELETE FROM season_offer_dismissals");
    importCollectionBatch("seasonOfferDismissals", JSON.parse(JSON.stringify(documents)), { reset: true, portable: true });
    assert.deepEqual([[...dismissedSeasons()], db.prepare("SELECT title, dismissed_at FROM season_offer_dismissals").all()], [["tmdb:10:2"], [{ title: "Show 10", dismissed_at: 5 }]]);
  });
  for (const scope of ["history", "factory"]) {
    db.prepare("INSERT INTO season_offer_dismissals (id, tmdb_id, season, dismissed_at) VALUES ('tmdb:1:2', 1, 2, 5)").run();
    const { statusCode, body } = await call("wipe-data", { as: ADMIN, method: "POST", body: { scope, confirm: "DELETE" } });
    assert.deepEqual([statusCode, body.deleted?.season_offer_dismissals], [200, 1], scope);
  }
});
