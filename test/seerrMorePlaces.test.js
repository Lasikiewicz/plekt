import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

// Specials, the choices under Advanced, request limits and the states for the watchlist cards, for users of the
// administrator's Seerr. Seerr is a stand-in that takes whatever server, profile, folder and tags it is sent, as
// Overseerr does, so only Plekt can keep out what an account may not choose.
makeTempDataDir("plekt-seerr-more-");
setTestEnv({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123" });

const SHARED = "http://10.0.0.4:5055";
const PLEX = "http://10.0.0.1:32400";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { adminDb, db, toJson } = await import("../server/src/db.js");
const { dispatch } = await import("../server/src/index.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { clearSeerrMediaStatusCache, fetchConfiguredAppAvailability } = await import("../server/src/utils/mediaAppLinks.js");
const { __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { failedRequestIds, readRequestStates, readSeerrAccount } = await import("../server/src/utils/seerrClient.js");
const { saveSeerrMatch } = await import("../server/src/utils/seerrMatches.js");

for (const name of ["alice", "bob"]) assert.equal(tenancy.addUserAccount({ name, password: "a-long-password" }).status, 201);
let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
const ADMIN = AUTH.username;

async function call(route, { as = ADMIN, method = "GET", query = {}, body } = {}) {
  const role = as === ADMIN ? "admin" : "user";
  const headers = { "content-type": "application/json", host: "plekt.test" };
  const req = { method, path: `/api/${route}`, url: `/api/${route}`, query, body, ip: "127.0.0.1", cookies: { [COOKIE]: auth.signSession(as, { role, activeUser: as === ADMIN ? "admin" : as }) }, headers, get: (name) => headers[String(name).toLowerCase()], resume() {} };
  const res = { statusCode: 200, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  if (as !== ADMIN) assert.doesNotMatch(String(res.text), /SECRET|10\.0\.0\.4|@example|bobby/, `${route} as ${as}`);
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const user = (id, permissions) => ({ id, email: `u${id}@example.com`, username: `seerr${id}`, userType: 2, permissions, createdAt: `2026-01-0${id}T00:00:00.000Z` });
const DETAILS = { profiles: [{ id: 1, name: "Any" }, { id: 6, name: "HD-1080p" }], rootFolders: [{ id: 1, path: "/media/a", freeSpace: 1 }, { id: 2, path: "/media/b" }], tags: [{ id: 1, label: "kids" }, { id: 2, label: "old" }, { id: 3, label: "3-bobby" }, { id: 4, label: "4 - bobby" }] };
const server = (id, extra = {}) => ({ id, name: `Server ${id}`, is4k: false, isDefault: false, activeDirectory: "/media/a", activeProfileId: 6, activeTags: [1], ...extra });

let users;
let settings;
let servers; // by radarr or sonarr
let quota; // (id) => answer
let titles; // extra fields of a title, by path
let override; // (entry) => Response, for one-off answers
let sent = [];
const requests = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "api.themoviedb.org") return json({}, 404);
  if (url.origin !== SHARED) return json({ MediaContainer: { Metadata: [] } }, 404);
  const headers = new Headers(options.headers);
  const path = url.pathname.replace("/api/v1", "");
  const entry = { method: options.method || "GET", path, user: headers.get("x-api-user"), body: options.body ? JSON.parse(options.body) : null };
  sent.push(entry);
  const special = await override?.(entry);
  if (special) return special;
  if (path === "/settings/public") return json({ movie4kEnabled: true, series4kEnabled: true, mediaServerType: 1, ...settings });
  const actor = users.get(Number(entry.user) || 1);
  if (path === "/auth/me") return json(actor);
  const [, limits] = /^\/user\/(\d+)\/quota$/.exec(path) || [];
  if (limits) return Number(limits) === actor.id ? quota(actor.id) : json({ message: "You do not have permission to view this user's request limits." }, 403);
  const [, service, serverId] = /^\/service\/(radarr|sonarr)(?:\/(\d+))?$/.exec(path) || [];
  if (service && serverId === undefined) return json(servers[service]);
  if (service) {
    const found = servers[service].find(({ id }) => id === Number(serverId));
    return found ? json({ server: found, ...DETAILS, apiKey: "SECRET" }) : json({ message: "does not exist" }, 404);
  }
  if (path === "/request") {
    const request = { id: requests.length + 1, type: entry.body.mediaType, status: 1, media: { tmdbId: entry.body.mediaId }, requestedBy: actor, ...entry.body, seasons: (entry.body.seasons || []).map((seasonNumber) => ({ seasonNumber })) };
    requests.push(request);
    return json(request, 201);
  }
  const [, retried] = /^\/request\/(\d+)\/retry$/.exec(path) || [];
  if (retried) return json({ ...requests.find(({ id }) => id === Number(retried)), status: 2 });
  const [, type, id] = /^\/(movie|tv)\/(\d+)$/.exec(path) || [];
  return type ? json({ id: Number(id), mediaInfo: { requests: requests.filter((request) => request.type === type && request.media.tmdbId === Number(id)) }, ...titles[path] }) : json({}, 404);
};
test.after(() => { globalThis.fetch = realFetch; });

const ADVANCED = 32 | 8192;
const accountId = (name) => tenancy.ensureUserAccountId(name);
const access = async (as) => (await call("seerr/status", { as })).body.seerr;
const read = async (as, route, query) => { const { account, connection } = await access(as); sent = []; return (await call(`seerr/${route}`, { as, query: { account, connection, ...query } })).body; };
const write = async (as, body, route = "request") => { const { account, connection } = await access(as); sent = []; return (await call(`seerr/${route}`, { as, method: "POST", body: { mediaType: "movie", mediaId: 42, account, connection, ...body } })).body; };
const posted = () => sent.filter(({ method }) => method === "POST").map(({ body }) => body);
const asked = () => sent.map(({ path }) => path);

test.beforeEach(async () => {
  users = new Map([[1, user(1, 2)], [2, user(2, 32)], [3, user(3, ADVANCED)]]);
  settings = {};
  servers = { radarr: [server(0, { isDefault: true }), server(1), server(2, { is4k: true, isDefault: true })], sonarr: [server(0, { isDefault: true, activeAnimeProfileId: 1, activeAnimeDirectory: "/media/b", activeAnimeTags: [2] })] };
  quota = () => json({ movie: { limit: 0, used: 0, restricted: false }, tv: { limit: 0, used: 0, restricted: false } });
  titles = {};
  override = null;
  requests.length = 0;
  adminDb.exec("DELETE FROM seerr_matches; DELETE FROM seerr_proxy_problem;");
  await runAsAdmin(() => saveMediaConfig({ tmdb: { apiKey: "tmdb-key" }, seerr: { baseUrl: SHARED, apiKey: "key-SECRET", disabled: false } }));
  // Alice has a normal Seerr account, Bob one that may choose a profile.
  saveSeerrMatch(accountId("alice"), SHARED, readSeerrAccount(users.get(2)));
  saveSeerrMatch(accountId("bob"), SHARED, readSeerrAccount(users.get(3)));
  clearSeerrMediaStatusCache();
  sent = [];
});

test("an account that may choose sends a server, profile, folder and tags that Seerr offers", async () => {
  const choices = { serverId: 1, profileId: 1, rootFolder: "/media/b", tags: [2] };
  assert.deepEqual(await write("bob", { choices }), { ok: true, requestId: 1, state: "pending" });
  assert.deepEqual(posted(), [{ mediaType: "movie", mediaId: 42, is4k: false, ...choices }]);
  assert.deepEqual(sent.filter(({ path }) => path !== "/settings/public").map(({ user: actor }) => actor), sent.map(() => "3"), "all of it is asked as Bob");
  assert.deepEqual(asked().slice(-2), ["/auth/me", "/request"], "who asks is proved again after the choices were checked");

  await write("bob", { choices: { serverId: 0 } });
  assert.deepEqual([posted()[0].serverId, "profileId" in posted()[0], asked().includes("/service/radarr/0")], [0, false, false], "the first server is number 0");
  await write("bob", { choices: { serverId: 0, tags: [] } });
  assert.deepEqual(posted()[0].tags, [], "no tags is a choice");
  await write("bob", { is4k: true, choices: { serverId: 2, profileId: 6 } });
  assert.deepEqual([posted()[0].is4k, posted()[0].serverId], [true, 2]);
  await write("bob", { mediaType: "tv", seasons: [1], choices: { serverId: 0, profileId: 1 } });
  assert.deepEqual([posted()[0].profileId, asked().includes("/service/sonarr/0")], [1, true]);
  // The administrator in their own account.
  assert.equal((await write(ADMIN, { choices })).ok, true);
  assert.equal(posted()[0].profileId, 1);
});

test("an account that may not choose gets nothing passed on, however it is sent", async () => {
  const choices = { serverId: 1, profileId: 1, rootFolder: "/media/b", tags: [2] };
  for (const extra of [{ choices }, { choices, ...choices, managesRequests: true, choosesServer: true, permissions: 2 }]) {
    assert.deepEqual(await write("alice", extra), { ok: true, requestId: requests.length, state: "pending", choicesIgnored: true });
    assert.deepEqual(posted(), [{ mediaType: "movie", mediaId: 42, is4k: false }]);
    assert.equal(asked().some((path) => path.startsWith("/service")), false);
  }
  // Outside `choices` they are not even read, for anybody.
  assert.equal("choicesIgnored" in await write("bob", choices), false);
  assert.deepEqual(posted(), [{ mediaType: "movie", mediaId: 42, is4k: false }]);
});

test("the permission counts as it is when the request goes out", async () => {
  // Taken away while the choices are being checked.
  override = ({ path }) => { if (path === "/service/radarr/1") users.set(3, user(3, 32)); };
  assert.equal((await write("bob", { choices: { serverId: 1, profileId: 1 } })).choicesIgnored, true);
  assert.deepEqual(posted(), [{ mediaType: "movie", mediaId: 42, is4k: false }]);
  // Somebody else's account matched meanwhile.
  users.set(3, user(3, ADVANCED));
  override = ({ path }) => { if (path === "/service/radarr/1") saveSeerrMatch(accountId("bob"), SHARED, readSeerrAccount(user(4, ADVANCED))); };
  assert.equal((await write("bob", { choices: { serverId: 1, profileId: 1 } })).code, "stale_page");
  assert.deepEqual(posted(), []);
});

test("a choice that Seerr does not offer is refused, and nothing is sent", async () => {
  const wrong = [
    { serverId: 9 }, { serverId: 2 }, { serverId: -1 }, { serverId: "1" }, {}, { profileId: 1 }, "x", [],
    { serverId: 1, profileId: 5 }, { serverId: 1, profileId: "1" }, { serverId: 1, rootFolder: "/etc" }, { serverId: 1, rootFolder: 1 },
    { serverId: 1, tags: [9] }, { serverId: 1, tags: ["1"] }, { serverId: 1, tags: "1" }, { serverId: 1, tags: [3] },
  ];
  for (const choices of wrong) {
    assert.equal((await write("bob", { choices })).code, "choice_not_offered", JSON.stringify(choices));
    assert.deepEqual(posted(), []);
  }
  assert.equal((await write("bob", { is4k: true, choices: { serverId: 1 } })).code, "choice_not_offered", "a standard server takes no 4K request");
  override = ({ path }) => (path === "/service/radarr/1" ? json({ message: "http://10.0.0.4 SECRET" }, 500) : null);
  assert.equal((await write("bob", { choices: { serverId: 1, profileId: 1 } })).code, "choices_unavailable");
  override = ({ path }) => (path === "/service/radarr" ? json({ message: "no" }, 500) : null);
  assert.equal((await write("bob", { choices: { serverId: 1 } })).code, "choices_unavailable");
  assert.deepEqual(posted(), []);
});

test("Seerr using another server than the one chosen is said", async () => {
  override = ({ path, body }) => (path === "/request" ? json({ id: 5, status: 2, type: "movie", media: { tmdbId: 42 }, requestedBy: { id: 3 }, ...body, serverId: null }, 201) : null);
  assert.equal((await write("bob", { choices: { serverId: 1 } })).choicesIgnored, true);
});

test("the options show servers only to who may choose, and only those of the quality", async () => {
  const none = { known: true, limit: 0, remaining: 0, days: 0 };
  const shown = async (as, query) => { const { ok, seerr, ...rest } = await read(as, "request-options", { mediaType: "movie", mediaId: "42", ...query }); return ok ? rest : { ok, ...rest }; };
  assert.deepEqual(await shown("alice"), { quota: none, specials: false, canChoose: false, servers: [] });
  assert.equal(asked().some((path) => path.startsWith("/service")), false);
  assert.deepEqual(await shown("bob"), { quota: none, specials: false, canChoose: true, servers: [{ id: 0, name: "Server 0", isDefault: true }, { id: 1, name: "Server 1", isDefault: false }] });
  assert.deepEqual((await shown("bob", { is4k: "true" })).servers.map(({ id }) => id), [2]);
  assert.deepEqual((await shown(ADMIN)).canChoose, true);
  assert.equal(asked().some((path) => path.endsWith("/quota")), false, "the owner of the key never has a limit");
  servers.radarr = [];
  assert.equal((await shown("bob")).canChoose, false, "nothing to choose from");
  override = ({ path }) => (path === "/service/radarr" ? json({}, 500) : null);
  assert.deepEqual(await shown("bob"), { quota: none, specials: false, canChoose: true, servers: [], serversUnknown: true });
});

test("a server's profiles, folders and tags come with Seerr's own defaults and without other users' names", async () => {
  const choices = (as, query) => read(as, "server-choices", { mediaType: "movie", mediaId: "42", serverId: "0", ...query });
  assert.equal((await choices("alice")).code, "no_permission");
  assert.equal(asked().some((path) => path.startsWith("/service")), false);
  const { seerr, ...answer } = await choices("bob");
  assert.deepEqual(answer, {
    ok: true, profiles: DETAILS.profiles, folders: ["/media/a", "/media/b"], tags: [{ id: 1, label: "kids" }, { id: 2, label: "old" }],
    defaults: { profileId: 6, folder: "/media/a", tags: [1] },
  });
  assert.deepEqual((await choices(ADMIN)).tags.map(({ id }) => id), [1, 2, 3, 4], "the administrator's own Seerr hides nothing");
  // Anime has defaults of its own.
  titles["/tv/42"] = { keywords: [{ id: 210024, name: "anime" }] };
  assert.deepEqual((await choices("bob", { mediaType: "tv" })).defaults, { profileId: 1, folder: "/media/b", tags: [2] });
  // When Seerr does not say whether it is anime, a default that differs is not known.
  override = ({ path }) => (path === "/tv/42" ? json({}, 500) : null);
  const unknown = await choices("bob", { mediaType: "tv" });
  assert.deepEqual([unknown.ok, unknown.defaults], [true, { profileId: 0, folder: "", tags: null }]);
  servers.sonarr[0] = server(0, { activeAnimeProfileId: 6, activeAnimeTags: [1] });
  assert.deepEqual((await choices("bob", { mediaType: "tv" })).defaults, { profileId: 6, folder: "/media/a", tags: [1] }, "the same either way");
  override = null;
  // A default that is gone from the server is not replaced by another.
  servers.radarr[0] = server(0, { activeProfileId: 99, activeDirectory: "/gone", activeTags: [99] });
  assert.deepEqual((await choices("bob")).defaults, { profileId: 0, folder: "", tags: [] });
  for (const [query, code] of [[{ serverId: "2" }, "choice_not_offered"], [{ serverId: "9" }, "choice_not_offered"]]) assert.equal((await choices("bob", query)).code, code);
  override = ({ path }) => (path === "/service/radarr/0" ? json({}, 500) : null);
  assert.equal((await choices("bob")).code, "choices_unavailable");
  for (const serverId of ["", "x", "-1", "1/../0"]) assert.equal((await choices("bob", { serverId })).ok, false);
});

test("a default tag that names a user is not shown, and stays on when other tags are chosen", async () => {
  servers.radarr[0] = server(0, { isDefault: true, activeTags: [1, 3] });
  assert.deepEqual((await read("bob", "server-choices", { mediaType: "movie", mediaId: "42", serverId: "0" })).defaults.tags, [1]);
  await write("bob", { choices: { serverId: 0, tags: [2] } });
  assert.deepEqual(posted()[0].tags, [2, 3]);

  // Which hidden ones Seerr adds to an anime show is not guessed when Seerr does not say whether it is one.
  servers.sonarr[0] = server(0, { isDefault: true, activeTags: [1], activeAnimeTags: [3] });
  const show = { mediaType: "tv", seasons: [1], choices: { serverId: 0, tags: [2] } };
  override = ({ path, method }) => (path === "/tv/42" && method === "GET" ? json({}, 500) : null);
  assert.equal((await write("bob", show)).code, "choices_unavailable");
  assert.equal(posted().length, 0);
  servers.sonarr[0] = server(0, { isDefault: true, activeTags: [3], activeAnimeTags: [1, 3] });
  await write("bob", show);
  assert.deepEqual(posted()[0]?.tags, [2, 3], "the same hidden ones either way");
});

test("the request limit is none, some, used up or not known", async () => {
  const limits = async (mediaType = "movie") => (await read("alice", "request-options", { mediaType, mediaId: "42" })).quota;
  assert.deepEqual(await limits(), { known: true, limit: 0, remaining: 0, days: 0 });
  assert.equal(asked().includes("/user/2/quota"), true, "asked as and about the account that requests");
  quota = () => json({ movie: { days: 7, limit: 5, used: 3, remaining: 2, restricted: false }, tv: { limit: 10, used: 10, remaining: 0, restricted: true } });
  assert.deepEqual(await limits(), { known: true, limit: 5, remaining: 2, days: 7 });
  assert.deepEqual(await limits("tv"), { known: true, limit: 10, remaining: 0, days: 0 });
  quota = () => json({ movie: { days: 7, limit: 5, used: 6 }, tv: {} });
  assert.deepEqual(await limits(), { known: true, limit: 5, remaining: 0, days: 7 });
  for (const answer of [() => json({ message: "SECRET" }, 500), () => json({}), () => new Response("<html>", { status: 200 })]) {
    quota = answer;
    assert.deepEqual(await limits(), { known: false, limit: 0, remaining: 0, days: 0 });
  }
});

test("the options and states are refused for a page of another account or connection", async () => {
  for (const [route, query] of [["request-options", { mediaType: "movie", mediaId: "42" }], ["server-choices", { mediaType: "movie", mediaId: "42", serverId: "0" }], ["title-states", { titles: "movie:42" }]]) {
    for (const page of [{ account: "alice" }, { connection: "old" }, { connection: undefined }]) {
      const body = await read("bob", route, { ...query, ...page });
      assert.deepEqual([body.code, body.seerr.account, asked()], ["stale_page", "bob", []], route);
    }
    // The match changes while Seerr is being asked, so the answer belongs to an earlier connection.
    let changed = false;
    override = ({ path }) => { if (!changed && path !== "/auth/me") { changed = true; saveSeerrMatch(accountId("bob"), SHARED, readSeerrAccount(user(4, ADVANCED))); } };
    assert.equal((await read("bob", route, query)).code, "stale_page", `${route}, late`);
    override = null;
    saveSeerrMatch(accountId("bob"), SHARED, readSeerrAccount(users.get(3)));
  }
  adminDb.exec("DELETE FROM seerr_matches");
  assert.equal((await read("bob", "title-states", { titles: "movie:42" })).code, "unmatched");
  assert.deepEqual(asked(), []);
});

test("specials are taken only when Seerr says it takes them", async () => {
  const show = (seasons) => write("alice", { mediaType: "tv", seasons });
  for (const answer of [{}, { enableSpecialEpisodes: false }, { enableSpecialEpisodes: "true" }]) {
    settings = answer;
    for (const seasons of [[0], [0, 1], ["0"]]) {
      assert.equal((await show(seasons)).code, "specials_off", JSON.stringify([answer, seasons]));
      assert.deepEqual(posted(), []);
    }
    assert.equal((await read("alice", "request-options", { mediaType: "tv", mediaId: "42" })).specials, false);
  }
  override = ({ path }) => (path === "/settings/public" ? json({}, 500) : null);
  assert.equal((await show([0])).code, "specials_off", "not known is not on");
  assert.equal((await read("alice", "request-options", { mediaType: "tv", mediaId: "42" })).specials, false);
  assert.deepEqual((await show([1])).seasons, [1], "a season goes out without asking");
  assert.equal(asked().includes("/settings/public"), false);
  override = null;
  settings = { enableSpecialEpisodes: true };
  assert.equal((await read("alice", "request-options", { mediaType: "tv", mediaId: "42" })).specials, true);
  assert.deepEqual(await show([0]), { ok: true, requestId: 2, state: "pending", seasons: [0], refusedSeasons: [] });
  assert.deepEqual((await show([2, 0])).seasons, [0, 2]);
  assert.deepEqual(posted()[0].seasons, [0, 2]);
  // Seerr can still leave them out itself.
  override = ({ path, body }) => (path === "/request" ? json({ id: 9, status: 1, type: "tv", media: { tmdbId: 42 }, requestedBy: { id: 2 }, seasons: body.seasons.filter(Boolean).map((seasonNumber) => ({ seasonNumber })) }, 201) : null);
  assert.deepEqual((await show([0, 3])).refusedSeasons, [0]);
});

test("a retry of the specials retries only those, and only when Seerr takes them", async () => {
  const failed = (id, seasons) => ({ id, status: 4, type: "tv", is4k: false, media: { tmdbId: 42 }, requestedBy: { id: 1 }, seasons: seasons.map((seasonNumber) => ({ seasonNumber })) });
  requests.push(failed(1, [0]), failed(2, [1]), failed(3, [0, 2]));
  const retried = () => sent.filter(({ method }) => method === "POST").map(({ path }) => Number(path.split("/")[2]));
  const retry = (body) => write(ADMIN, { mediaType: "tv", ...body }, "retry");
  for (const answer of [{}, { enableSpecialEpisodes: false }]) {
    settings = answer;
    assert.equal((await retry({ season: 0 })).code, "specials_off");
    assert.deepEqual(retried(), []);
  }
  override = ({ path }) => (path === "/settings/public" ? json({}, 500) : null);
  assert.equal((await retry({ season: 0 })).code, "specials_off");
  override = null;
  settings = { enableSpecialEpisodes: true };
  assert.equal((await retry({ season: 0 })).retried, 2);
  assert.deepEqual(retried(), [1, 3]);
  await retry({ season: 1 });
  assert.deepEqual(retried(), [2]);
  await retry({});
  assert.deepEqual(retried(), [1, 2, 3], "left out means all of the title");
  assert.deepEqual(failedRequestIds({ requests }, { season: 0 }), [1, 3]);
});

test("the status has the specials apart from the seasons, and only while Seerr takes them", async () => {
  const details = { id: 42, name: "Show", status: "Ended", external_ids: { tvdb_id: 4242, tmdb_id: 42 }, tv_synopsis_language_version: 1, seasons: [{ season_number: 0, episode_count: 3 }, { season_number: 1, episode_count: 2 }] };
  db.prepare("INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, tvdb_id, media_type, title, details, status, schema_version, updated_at_ms) VALUES ('tv_42', '42', '4242', 'tv', 'Show', ?, 'Ended', 99, ?)").run(toJson(details), Date.now());
  requests.push({ id: 1, status: 1, type: "tv", is4k: false, media: { tmdbId: 42 }, requestedBy: { id: 2 }, seasons: [{ seasonNumber: 0 }] });
  const status = async (answer) => { settings = answer; clearSeerrMediaStatusCache(); const { account } = await access("alice"); return (await call("seerr/media-status", { as: "alice", query: { mediaType: "tv", mediaId: "42", account, forceRefresh: "1" } })).body; };
  const on = await status({ enableSpecialEpisodes: true });
  assert.deepEqual([on.seasons.map(({ seasonNumber }) => seasonNumber), on.specials.seasonNumber, on.specials.total, on.specials.requestState, on.seasons[0].requestState], [[1], 0, 3, "pending", ""]);
  for (const answer of [{}, { enableSpecialEpisodes: false }]) assert.equal("specials" in await status(answer), false);
  override = ({ path }) => (path === "/settings/public" ? json({}, 500) : null);
  const unknown = await status({ enableSpecialEpisodes: true });
  assert.deepEqual(["specials" in unknown, unknown.seerrReachable, unknown.seasons.length], [false, true, 1]);
});

test("a copy of a film whose details Plex cannot read leaves 4K unknown", async () => {
  const media = { type: "movie", title: "Film", ids: { tmdb: "44" }, details: {} };
  const config = { plex: { baseUrl: PLEX, token: "t", username: "sam", authMode: "manual" } };
  const copies = { hd: "1080", uhd: "4k" };
  const film = (key, extra = {}) => ({ ratingKey: key, type: "movie", title: "Film", Media: [{ videoResolution: copies[key] }], ...extra });
  let broken = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/accounts") return json({ MediaContainer: { Account: [{ id: 1, name: "sam" }] } });
    if (pathname === "/search") return json({ MediaContainer: { Metadata: Object.keys(copies).map((key) => film(key)) } });
    const key = pathname.split("/").at(-1);
    if (broken.includes(key)) return json({}, 500);
    return json({ MediaContainer: { Metadata: copies[key] ? [film(key, { Guid: [{ id: "tmdb://44" }] })] : [] } });
  };
  const read = async (...keys) => { broken = keys; const { available, available4k, unknown, unknown4k } = await fetchConfiguredAppAvailability(config, media); return [available, available4k, unknown, unknown4k]; };
  try {
    __resetPlexIdentityCache();
    assert.deepEqual(await read("uhd"), [true, false, false, true]);
    assert.deepEqual(await read(), [true, true, false, false], "the search before is not used again");
    __resetPlexIdentityCache();
    copies.hd = "720";
    copies.uhd = "1080";
    assert.deepEqual(await read(), [true, false, false, false]);
  } finally { globalThis.fetch = before; __resetPlexIdentityCache(); }
});

test("specials on the media servers never count for the show", async () => {
  const media = { type: "series", title: "Show", ids: { tmdb: "43" }, details: { status: "Ended", seasons: [{ season_number: 0, episode_count: 2 }, { season_number: 1, episode_count: 1 }] } };
  let leaves = [[1, 1], [0, 1], [null, 2]];
  const before = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/allLeaves")) return json({ MediaContainer: { Metadata: leaves.map(([parentIndex, index]) => ({ ratingKey: `${parentIndex}${index}`, type: "episode", ...(parentIndex === null ? {} : { parentIndex }), index, Media: [{ videoResolution: parentIndex === 1 ? "1080" : "480" }] })) } });
    return json({ MediaContainer: { Metadata: [{ ratingKey: "5", type: "show", title: "Show" }] } });
  };
  try {
    const config = { plex: { baseUrl: PLEX, token: "t", username: "sam", authMode: "manual" } };
    const read = (takesSpecials) => fetchConfiguredAppAvailability(config, media, { takesSpecials });
    const on = await read(Promise.resolve(true));
    assert.deepEqual([on.available, on.availableEpisodes, on.totalEpisodes, on.episodeResolutions], [true, 1, 1, { "1|1": "1080p" }]);
    assert.deepEqual([on.specials.released, on.specials.available], [2, 1], "an episode without a season is not a special");
    const off = await read(false);
    assert.deepEqual(["specials" in off, off.ownsSpecials], [false, true], "a problem with one can still be reported");
    assert.equal("specials" in await read(null), false);
    leaves = [[1, 1]];
    assert.deepEqual([(await read(false)).available, "ownsSpecials" in await read(false)], [true, false], "there is no special to report");
  } finally { globalThis.fetch = before; }
  const { standard } = readRequestStates({ downloadStatus: [{ episode: { seasonNumber: 0 } }] });
  assert.deepEqual([standard.downloading, standard.seasons.get(0).downloading], [false, true]);
});

test("a title in two Plex libraries has the qualities of both", async () => {
  const before = globalThis.fetch;
  const copy = (ratingKey, videoResolution) => ({ ratingKey, type: "movie", title: "Movie", Media: [{ videoResolution }] });
  globalThis.fetch = async () => json({ MediaContainer: { Metadata: [copy("1", "1080"), copy("2", "4k")] } });
  try {
    const found = await fetchConfiguredAppAvailability({ plex: { baseUrl: PLEX, token: "t", username: "sam", authMode: "manual" } }, { type: "movie", title: "Movie", ids: { tmdb: "44" }, details: {} });
    assert.deepEqual([found.available, found.available4k], [true, true]);
  } finally { globalThis.fetch = before; }
});

test("a watchlist of 200 titles asks Seerr for four at a time, and never a media server", async () => {
  let open = 0;
  let most = 0;
  let others = 0;
  override = async ({ path }) => {
    if (!path.startsWith("/movie/") && !path.startsWith("/tv/")) return null;
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    open -= 1;
    return null;
  };
  const inner = globalThis.fetch;
  // Without the usual pause between calls, only the limit on the cards holds them back.
  await runAsAdmin(() => saveMediaConfig({ pacing: { profile: "fast" } }));
  globalThis.fetch = (input, options) => { if (!String(input).startsWith(SHARED)) others += 1; return inner(input, options); };
  try {
    const all = Array.from({ length: 200 }, (_, index) => `${index % 2 ? "tv" : "movie"}:${index + 1}`);
    const pages = Array.from({ length: 10 }, (_, page) => all.slice(page * 20, page * 20 + 20).join(","));
    // Two people, and all of their pages at once.
    const { connection } = await access("alice");
    const bob = (await access("bob")).connection;
    sent = [];
    const answers = await Promise.all(pages.flatMap((titles) => [call("seerr/title-states", { as: "alice", query: { titles, account: "alice", connection } }), call("seerr/title-states", { as: "bob", query: { titles, account: "bob", connection: bob } })]));
    assert.deepEqual([most, others], [4, 0]);
    assert.equal(answers.reduce((sum, { body }) => sum + Object.keys(body.titles).length, 0), 400);
    assert.equal(sent.filter(({ path }) => /^\/(movie|tv)\//.test(path)).length, 400);
    // Asked again, nothing goes out for them.
    sent = [];
    await call("seerr/title-states", { as: "alice", query: { titles: pages[0], account: "alice", connection } });
    assert.equal(sent.filter(({ path }) => /^\/(movie|tv)\//.test(path)).length, 0);
  } finally { globalThis.fetch = inner; await runAsAdmin(() => saveMediaConfig({ pacing: { profile: "standard" } })); }
  for (const titles of ["", "movie:0", "person:1", "movie:1,", "movie:1/../../settings", Array.from({ length: 21 }, (_, index) => `movie:${index + 1}`).join(",")]) {
    assert.equal((await read("alice", "title-states", { titles })).ok, false, titles);
  }
});

test("a card state is the account's own view, and a change through Plekt is seen by everyone at once", async () => {
  const state = async (as, title) => (await read(as, "title-states", { titles: title })).titles[title];
  assert.deepEqual(await state("alice", "movie:42"), { inLibrary: false, requestState: "", canRetry: false, downloading: false, blocked: false });
  assert.equal((await state("bob", "movie:42")).requestState, "");
  await write("alice", {});
  assert.deepEqual([(await state("alice", "movie:42")).requestState, (await state("bob", "movie:42")).requestState], ["pending", "other"]);
  titles["/movie/50"] = { mediaInfo: { status: 5 } };
  titles["/tv/51"] = { mediaInfo: { status: 4 } };
  titles["/tv/52"] = { seasons: [{ seasonNumber: 0 }, { seasonNumber: 1 }, { seasonNumber: 2 }], mediaInfo: { seasons: [{ seasonNumber: 2, status: 3 }] } };
  assert.deepEqual([(await state("alice", "movie:50")).inLibrary, (await state("alice", "tv:51")).inLibrary], [true, true]);
  assert.deepEqual((await state("alice", "tv:52")).seasons.map(({ seasonNumber, held }) => [seasonNumber, held]), [[1, false], [2, true]]);
  // An answer from before a change is neither shown nor kept: the title is read once more.
  let release;
  override = ({ path }) => (path === "/movie/60" ? new Promise((resolve) => { release = () => resolve(json({ id: 60, mediaInfo: {} })); }) : null);
  const late = state("alice", "movie:60");
  while (!release) await new Promise((resolve) => { setTimeout(resolve, 1); });
  override = null;
  const { account, connection } = await access("bob");
  await call("seerr/request", { as: "bob", method: "POST", body: { mediaType: "movie", mediaId: 60, account, connection } });
  release();
  assert.equal((await late).requestState, "other");
  assert.equal((await state("alice", "movie:60")).requestState, "other");
});

test("one bad title leaves the others alone, and a silent Seerr is an error and not an empty answer", async () => {
  const states = (list) => read("alice", "title-states", { titles: list });
  override = ({ path }) => (path === "/movie/2" ? json({ message: "tmdb" }, 500) : path === "/movie/3" ? json({ message: "no" }, 404) : null);
  assert.deepEqual(Object.keys((await states("movie:1,movie:2,movie:3,movie:4")).titles).sort(), ["movie:1", "movie:4"]);
  // Whether one of them is blocked takes Seerr's settings, which can fail on their own.
  titles["/movie/6"] = { mediaInfo: { status: 6 } };
  override = ({ path }) => (path === "/settings/public" ? json({}, 500) : null);
  for (const as of ["alice", ADMIN]) {
    if (as === ADMIN) clearSeerrMediaStatusCache();
    const body = await read(as, "title-states", { titles: "movie:5,movie:6,movie:7" });
    assert.deepEqual([body.ok, Object.keys(body.titles || {})], [true, ["movie:5", "movie:7"]], as);
  }
  // One title that is too slow is that title's problem. Two are Seerr's, and so is an error for every title.
  const slow = (...paths) => ({ path }) => (paths.includes(path) ? new Response(new ReadableStream({ pull(stream) { stream.error(createUpstreamTimeoutError(5)); } })) : null);
  override = slow("/movie/11");
  assert.deepEqual(Object.keys((await states("movie:11,movie:12,movie:13")).titles), ["movie:12", "movie:13"]);
  assert.equal((await states("movie:11")).ok, true, "a list of only that title does not say that Seerr is down");
  override = slow("/movie/11", "/movie/14");
  assert.equal((await states("movie:11,movie:14,movie:15")).ok, false);
  override = ({ path }) => (path.startsWith("/movie/") ? json({ message: "tmdb" }, 500) : null);
  assert.equal((await states("movie:16,movie:17")).ok, false);
  override = ({ path }) => { if (/^\/movie\//.test(path)) throw new Error("connect ECONNREFUSED http://10.0.0.4:5055"); };
  const list = Array.from({ length: 20 }, (_, index) => `movie:${index + 100}`).join(",");
  const body = await states(list);
  assert.deepEqual([body.ok, body.code, "titles" in body], [false, "shared_unavailable", false]);
  assert.ok(sent.filter(({ path }) => path.startsWith("/movie/")).length <= 4, "the rest is not asked for");
});

test("the demo refuses the new routes", async (t) => {
  const before = process.env.PLEKT_DEMO_MODE;
  process.env.PLEKT_DEMO_MODE = "1";
  t.after(() => { if (before === undefined) delete process.env.PLEKT_DEMO_MODE; else process.env.PLEKT_DEMO_MODE = before; });
  for (const route of ["request-options", "server-choices", "title-states"]) assert.equal((await call(`seerr/${route}`)).statusCode, 403);
  assert.deepEqual(sent, []);
});
