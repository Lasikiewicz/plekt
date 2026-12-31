import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

// Reporting a problem to Seerr, for the administrator and for users of the administrator's Seerr. Seerr is a stand-in
// that files a report under whatever number and account it is given, as the real one does.
makeTempDataDir("plekt-seerr-issues-");
setTestEnv({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123" });

const SHARED = "http://10.0.0.4:5055";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { adminDb, db, toJson } = await import("../server/src/db.js");
const { dispatch } = await import("../server/src/index.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { clearSeerrMediaStatusCache } = await import("../server/src/utils/mediaAppLinks.js");
const { isReportable, readSeerrAccount, reporterOfNew } = await import("../server/src/utils/seerrClient.js");
const { saveSeerrMatch } = await import("../server/src/utils/seerrMatches.js");

const CREATE_ISSUES = 4194304;
const MANAGE_ISSUES = 1048576;
const VIEW_ISSUES = 2097152;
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
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  if (as !== ADMIN) assert.doesNotMatch(String(res.text), /SECRET|10\.0\.0\.4|@example/, `${route} as ${as}`);
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** A stand-in for a timeout: the answer starts, and then nothing more comes. */
const stalled = (error) => new Response(new ReadableStream({ pull(controller) { controller.error(error); } }), { status: 201 });
const user = (id, permissions) => ({ id, email: `u${id}@example.com`, username: `seerr${id}`, userType: 2, permissions, createdAt: `2026-01-0${id}T00:00:00.000Z` });

let users;
let titles; // by path
let issues;
let dropsHeader;
let override;
let sent = [];
// A write without a clear answer holds back the next ones for a minute, so each test starts later than the last.
let later = 0;
const realNow = Date.now;
Date.now = () => realNow() + later;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.origin !== SHARED) return json({}, 404);
  const path = url.pathname.replace("/api/v1", "");
  const entry = { method: options.method || "GET", path, user: new Headers(options.headers).get("x-api-user"), body: options.body ? JSON.parse(options.body) : null };
  sent.push(entry);
  const file = (as = entry.user) => { const issue = { id: issues.length + 1, ...entry.body, media: { id: entry.body.mediaId }, createdBy: users.get(Number(!dropsHeader && as) || 1), createdAt: new Date().toISOString() }; issues.push(issue); return issue; };
  const special = await override?.(entry, file);
  if (special) return special;
  if (path === "/settings/public") return json({ movie4kEnabled: false, series4kEnabled: false, mediaServerType: 1 });
  if (path === "/auth/me") return json(users.get(Number(entry.user) || 1));
  if (path === "/issue" && entry.method === "POST") return json(file(), 201);
  const title = titles[path];
  return title ? json({ ...title, mediaInfo: title.mediaInfo && { ...title.mediaInfo, issues: issues.filter(({ mediaId }) => mediaId === title.mediaInfo.id) } }) : json({ message: "no" }, 404);
};
test.after(() => { globalThis.fetch = realFetch; Date.now = realNow; });

const access = async (as, open) => (await call("seerr/status", { as, open })).body.seerr;
async function report(as, body = {}, { open = "", page } = {}) {
  const { account, connection } = page || await access(as, open);
  sent = [];
  return call("seerr/issue", { as, open, method: "POST", body: { mediaType: "movie", mediaId: 42, issueType: "video", message: "It stops halfway", account, connection, ...body } });
}
const posted = () => sent.filter(({ method }) => method === "POST").map(({ body, user: actor }) => ({ ...body, as: actor }));
const show = (extra = {}) => ({ id: 50, seasons: [{ seasonNumber: 0, episodeCount: 4 }, { seasonNumber: 1, episodeCount: 8 }, { seasonNumber: 2, episodeCount: 6 }], externalIds: { tvdbId: 950 }, mediaInfo: { id: 7, tmdbId: 50, mediaType: "tv", status: 4 }, ...extra });

test.beforeEach(async () => {
  later += 120_000;
  users = new Map([[1, user(1, 2)], [2, user(2, 32 | CREATE_ISSUES)], [3, user(3, 32)]]);
  titles = { "/movie/42": { id: 42, mediaInfo: { id: 5, tmdbId: 42, mediaType: "movie", status: 5 } }, "/tv/50": show() };
  issues = [];
  dropsHeader = false;
  override = null;
  adminDb.exec("DELETE FROM seerr_matches; DELETE FROM seerr_proxy_problem;");
  await runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: SHARED, apiKey: "key-SECRET", disabled: false } }));
  for (const [name, id] of [["alice", 2], ["bob", 3]]) {
    inside(name, () => { db.exec("DELETE FROM settings"); clearSeerrMediaStatusCache(); });
    saveSeerrMatch(tenancy.ensureUserAccountId(name), SHARED, readSeerrAccount(users.get(id)));
  }
  clearSeerrMediaStatusCache();
});

test("each type goes out under Seerr's own number for the title, as the matched account", async () => {
  for (const [index, issueType] of ["video", "audio", "subtitles", "other"].entries()) {
    const { body } = await report("alice", { issueType, message: "  Something is wrong \n" });
    assert.deepEqual(body, { ok: true, issueId: index + 1 });
    assert.deepEqual(posted(), [{ issueType: index + 1, mediaId: 5, problemSeason: 0, problemEpisode: 0, message: "Something is wrong", as: "2" }]);
    assert.deepEqual(sent.filter(({ path }) => path !== "/settings/public").map(({ user: actor }) => actor), ["2", "2", "2", "2"]);
    assert.deepEqual(sent.map(({ path }) => path).slice(-2), ["/auth/me", "/issue"], "who reports is proved again after the title was read");
  }
  // The administrator in their own account, and with Alice's open.
  await report(ADMIN);
  assert.equal(posted()[0].as, null);
  await report(ADMIN, {}, { open: "alice" });
  assert.equal(posted()[0].as, "2");
  // A user with a Seerr of their own reports there as whoever owns the key. What their match may do does not matter then.
  await inside("bob", () => saveMediaConfig({ seerr: { baseUrl: SHARED, apiKey: "bobs-SECRET", disabled: false } }));
  assert.equal((await report("bob")).body.ok, true);
  assert.equal(posted()[0].as, null);
  assert.deepEqual(issues.map(({ createdBy }) => createdBy.id), [2, 2, 2, 2, 1, 2, 1]);
});

test("the place in a show is passed on as Seerr counts it, and otherwise said in the message", async () => {
  const cases = [
    [{}, [0, 0, "x"]], [{ season: null, episode: null }, [0, 0, "x"]], [{ season: 2 }, [2, 0, "x"]], [{ season: 2, episode: 6 }, [2, 6, "x"]],
    [{ season: 2, episode: 7 }, [0, 0, "Season 2, episode 7: x"]], [{ season: 9 }, [0, 0, "Season 9: x"]],
    // A 0 means all seasons to Seerr.
    [{ season: 0 }, [0, 0, "Specials: x"]], [{ season: 0, episode: 3 }, [0, 0, "Specials, episode 3: x"]],
  ];
  const place = async (extra) => { await report("alice", { mediaType: "tv", mediaId: 50, message: "x", ...extra }); return posted().map(({ problemSeason, problemEpisode, message }) => [problemSeason, problemEpisode, message])[0]; };
  for (const [extra, expected] of cases) assert.deepEqual(await place(extra), expected, JSON.stringify(extra));
  // In another episode order the same number is another episode.
  inside("alice", () => db.prepare("INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES ('episode-order:v1:950', ?, 1)").run(toJson({ order: "dvd" })));
  assert.deepEqual(await place({ season: 2, episode: 1 }), [0, 0, "Season 2, episode 1: x"]);
  assert.equal(posted()[0].mediaId, 7);
});

test("a report that makes no sense never reaches Seerr", async () => {
  const wrong = [
    { issueType: "1" }, { issueType: 1 }, { issueType: undefined }, { issueType: "toString" }, { message: "" }, { message: "   " }, { message: 5 }, { message: "x".repeat(2001) },
    { season: 1 }, { mediaType: "tv", season: "1" }, { mediaType: "tv", season: -1 }, { mediaType: "tv", episode: 2 }, { mediaType: "tv", season: 1, episode: 0 }, { mediaType: "person" }, { mediaId: 0 },
  ];
  for (const body of wrong) {
    assert.equal((await report("alice", body)).statusCode, 400, JSON.stringify(body));
    assert.deepEqual(posted(), []);
  }
  assert.equal((await report("alice", { message: "x".repeat(2000) })).body.ok, true);
});

test("the number is never taken from the page, and another title's record is refused", async () => {
  await report("alice", { mediaInfoId: 99, seerrMediaId: 99, mediaId: 42 });
  assert.equal(posted()[0].mediaId, 5);
  // The movie with the TMDB ID 5 is unknown to Seerr, but 5 is its number for another one.
  titles["/movie/5"] = { id: 5 };
  assert.equal((await report("alice", { mediaId: 5 })).body.code, "no_record");
  // A record that belongs to something else, in whichever way.
  for (const mediaInfo of [{ id: 5, tmdbId: 43, mediaType: "movie", status: 5 }, { id: 5, tmdbId: 42, mediaType: "tv", status: 5 }, { tmdbId: 42, mediaType: "movie", status: 5 }]) {
    titles["/movie/42"] = { id: 42, mediaInfo };
    assert.equal((await report("alice")).body.code, "no_record", JSON.stringify(mediaInfo));
  }
  titles["/movie/42"] = { id: 43, mediaInfo: { id: 5, tmdbId: 42, mediaType: "movie", status: 5 } };
  assert.equal((await report("alice")).body.ok, false, "Seerr answered about another title");
  assert.deepEqual(issues.map(({ mediaId }) => mediaId), [5]);
});

test("only a title that Seerr has in part or in full can be reported", () => {
  const record = (extra) => isReportable({ id: 5, tmdbId: 42, mediaType: "movie", status: 1, ...extra }, { mediaType: "movie", mediaId: 42 });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].filter((status) => record({ status })), [4, 5]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].filter((status4k) => record({ status4k })), [4, 5]);
  assert.equal(isReportable(null, { mediaType: "movie", mediaId: 42 }), false);
});

test("an account that may not report is refused by Plekt, and is not shown the choice", async () => {
  const seen = async (as) => { const { account } = await access(as); inside(as, () => clearSeerrMediaStatusCache()); return Boolean((await call("seerr/media-status", { as, query: { mediaType: "movie", mediaId: "42", account } })).body.canReport); };
  for (const [permissions, may] of [[32, false], [32 | VIEW_ISSUES, false], [32 | CREATE_ISSUES, true], [32 | MANAGE_ISSUES, true], [16, false], [2, true]]) {
    users.set(3, user(3, permissions));
    const { body } = await report("bob");
    assert.deepEqual([body.ok, body.code], may ? [true, undefined] : [false, "not_reporter"], String(permissions));
    assert.equal(posted().length, may ? 1 : 0);
    assert.equal(sent.some(({ path }) => path === "/movie/42"), may, "a refused account asks nothing about the title");
  }
  users.set(3, user(3, 32));
  assert.deepEqual([await seen("alice"), await seen("bob")], [true, false]);
  titles["/movie/42"].mediaInfo.status = 3;
  assert.equal(await seen("alice"), false, "it is still on its way");
  delete titles["/movie/42"].mediaInfo;
  assert.equal(await seen("alice"), false, "Seerr has no record");
});

test("the right counts as it is when the report goes out", async () => {
  override = ({ path }) => { if (path === "/movie/42") users.set(2, user(2, 32)); };
  assert.equal((await report("alice")).body.code, "not_reporter");
  users.set(2, user(2, CREATE_ISSUES));
  override = ({ path }) => { if (path === "/movie/42") saveSeerrMatch(tenancy.ensureUserAccountId("alice"), SHARED, readSeerrAccount(user(4, CREATE_ISSUES))); };
  assert.equal((await report("alice")).body.code, "stale_page");
  assert.deepEqual(issues, []);
});

test("a stale page is refused", async () => {
  const { account, connection } = await access("alice");
  for (const page of [{ account: "bob", connection }, { account, connection: "old" }, { account }, {}]) assert.equal((await report("alice", {}, { page })).body.code, "stale_page");
  assert.deepEqual(sent, []);
});

test("Seerr's refusals and odd answers are said in Plekt's own words", async () => {
  const cases = [
    [() => json({ message: "Media does not exist." }, 404), "no_record", false],
    [() => json({ message: "key-SECRET" }, 403), "shared_unavailable", false],
    [() => json({ message: "http://10.0.0.4 SECRET" }, 500), "shared_unavailable", true],
    [() => json({ id: 9, issueType: 2, media: { id: 5 }, createdBy: { id: 2 } }, 201), "shared_unavailable", true],
    [() => json({ id: 9, issueType: 1, media: { id: 6 }, createdBy: { id: 2 } }, 201), "shared_unavailable", true],
  ];
  for (const [answer, code, unsure] of cases) {
    later += 120_000;
    override = ({ path }) => (path === "/issue" ? answer() : null);
    const { statusCode, body } = await report("alice");
    assert.deepEqual([statusCode, body.ok, body.code, body.unsure === true, posted().length], [200, false, code, unsure, 1]);
    assert.equal(/may still have arrived/.test(body.error), unsure);
  }
});

test("a proxy that drops the user stops every later write of matched users", async () => {
  override = ({ path }) => { if (path === "/issue") dropsHeader = true; };
  assert.equal((await report("alice")).body.code, "wrong_requester");
  assert.deepEqual(issues.map(({ createdBy }) => createdBy.id), [1]);
  override = null;
  dropsHeader = false;
  assert.equal((await report("alice")).body.code, "shared_stopped");
  assert.equal(issues.length, 1);
});

test("a lost answer is never sent again, and is looked up on Seerr before the next write", async () => {
  const lose = (as) => { override = ({ path, method }, file) => { if (path !== "/issue" || method !== "POST") return null; file(as); return stalled(createUpstreamTimeoutError(5)); }; };
  // An older report of the same kind is no answer to who made this one.
  issues.push({ id: 1, issueType: 1, mediaId: 5, createdBy: users.get(1), createdAt: new Date().toISOString() });
  lose();
  let { body } = await report("alice");
  assert.deepEqual([body.ok, body.unsure, posted().length], [false, true, 1]);
  assert.match(body.error, /may still have arrived, so check Seerr/);
  override = null;
  assert.equal((await report("alice")).body.ok, true, "it was found under Alice, so the next one may go out");

  // Filed under the owner of the key.
  lose("1");
  ({ body } = await report("alice"));
  assert.equal(body.code, "wrong_requester");
  override = null;
  assert.equal((await report("alice")).body.code, "shared_stopped");
});

test("a lost answer that does not show holds back the next write of matched users", async () => {
  override = ({ path }) => (path === "/issue" ? stalled(createUpstreamTimeoutError(5)) : null);
  assert.equal((await report("alice")).body.unsure, true);
  override = null;
  const { body } = await report("alice");
  assert.deepEqual([body.ok, body.code, posted()], [false, "shared_unavailable", []]);
  // The administrator's own reports are not held back.
  assert.equal((await report(ADMIN)).body.ok, true);
});

test("a report that somebody makes much later says nothing about the lost one", async () => {
  override = ({ path, method }) => (path === "/issue" && method === "POST" ? stalled(createUpstreamTimeoutError(5)) : null);
  assert.equal((await report("alice")).body.unsure, true);
  override = null;
  // The owner of the key reports the same kind of problem on Seerr itself.
  issues.push({ id: 9, issueType: 1, mediaId: 5, createdBy: users.get(1), createdAt: new Date(Date.now() + 7 * 60_000).toISOString() });
  later += 90_000;
  assert.notEqual((await report("alice")).body.code, "shared_stopped");
  assert.equal(adminDb.prepare("SELECT COUNT(*) AS count FROM seerr_proxy_problem").get().count, 0);
});

test("who made a lost report is read from the new ones of its kind only", () => {
  const issue = (id, extra = {}) => ({ id, issueType: 1, createdBy: { id: 2 }, createdAt: "2026-05-01T10:00:00.000Z", ...extra });
  const until = Date.parse("2026-05-01T10:06:00.000Z");
  const who = (list, known = []) => reporterOfNew({ issues: list }, { issueType: 1 }, { known, until }, [2, 1]);
  assert.equal(who([issue(1)]), 2);
  assert.equal(who([issue(1, { createdBy: { id: 1 } }), issue(2)]), 2);
  assert.equal(who([issue(1, { createdBy: { id: 1 } })]), 1);
  assert.equal(who([issue(1)], [1]), 0);
  assert.equal(who([issue(1, { issueType: 2 })]), 0);
  assert.equal(who([issue(1, { createdAt: "2026-05-01T11:00:00.000Z" })]), 0);
  assert.equal(who([issue(1, { createdBy: { id: 8 } })]), 0);
  assert.equal(reporterOfNew(null, { issueType: 1 }, { known: [], until }, [2, 1]), 0);
});

test("the demo refuses reports, offers and dismissals", async () => {
  process.env.PLEKT_DEMO_MODE = "1";
  test.after(() => { delete process.env.PLEKT_DEMO_MODE; });
  for (const route of ["issue", "next-seasons", "dismiss-season"]) assert.equal((await call(`seerr/${route}`, { as: ADMIN, method: "POST", body: {} })).statusCode, 403, route);
});
