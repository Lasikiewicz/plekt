import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

// The server side of the Requests page, against a small stand-in for Seerr's request list.
makeTempDataDir("plekt-seerr-requests-page-");
setTestEnv({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "admin-password-123" });
const SEERR = "http://10.0.0.4:5055";
const KEY = "shared-key-SECRET";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { adminDb } = await import("../server/src/db.js");
const { dispatch } = await import("../server/src/index.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const { getSharedMetadataDb } = await import("../server/src/utils/sharedMetadataStore.js");

const PEOPLE = { alice: 2, mona: 3, vera: 4 };
for (const name of Object.keys(PEOPLE)) assert.equal(tenancy.addUserAccount({ name, password: "a-long-password" }).status, 201);
let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
const ADMIN = AUTH.username;

async function call(route, { as = ADMIN, open = "", method = "GET", query = {}, body } = {}) {
  const cookie = as ? auth.signSession(as, { role: as === ADMIN ? "admin" : "user", activeUser: open || (as === ADMIN ? "admin" : as) }) : "";
  const headers = { "content-type": "application/json", host: "plekt.test" };
  const req = { method, path: `/api/${route}`, url: `/api/${route}`, query, body, ip: "127.0.0.1", cookies: cookie ? { [COOKIE]: cookie } : {}, headers, get: (name) => headers[String(name).toLowerCase()], resume() {} };
  const res = { statusCode: 200, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant ? runWithUserContext(tenant, () => dispatch(req, res)) : dispatch(req, res));
  assert.doesNotMatch(String(res.text), route.startsWith("seerr/") ? /SECRET|10\.0\.0\.4|@/ : /SECRET/, `${route} as ${as}`);
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const [VIEW, MANAGE] = [16384, 16];
const user = (id, username, permissions) => ({ id, email: `u${id}@example.com`, displayName: `u${id}@example.com`, username, userType: 2, permissions, createdAt: "2026-01-01T00:00:00.000Z" });
let users;
let requests;
let sent;
let override; // (entry) => Response, for one-off answers
let dropsHeader; // a proxy that removes X-API-User from writes

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.origin !== SEERR) return json({}, 404);
  const headers = new Headers(options.headers);
  const route = url.pathname.replace("/api/v1", "");
  const entry = { method: options.method || "GET", route, query: Object.fromEntries(url.searchParams), user: headers.get("x-api-user") };
  sent.push(entry);
  const special = await override?.(entry);
  if (special) return special;
  if (route === "/status") return json({ version: "3.5.2" });
  if (route === "/settings/public") return json({ movie4kEnabled: false, series4kEnabled: false, mediaServerType: 2 });
  const isWrite = entry.method !== "GET";
  const actor = users.get((isWrite && dropsHeader) || !entry.user ? 1 : Number(entry.user));
  const may = (...bits) => [2, ...bits].some((bit) => actor.permissions & bit);
  if (route === "/auth/me") return json(actor);
  if (route === "/user") return json({ pageInfo: { results: users.size }, results: [...users.values()] });
  if (/^\/user\/\d+$/.test(route)) return json(users.get(Number(route.split("/")[2])));
  if (route === "/request") {
    const by = Number(entry.query.requestedBy) || 0;
    if (!may(MANAGE, VIEW) && by && by !== actor.id) return json({ message: "no" }, 403);
    const status = { pending: 1, approved: 2, failed: 4, completed: 5 }[entry.query.filter];
    const listed = requests.filter((request) => (!status || request.status === status) && (may(MANAGE, VIEW) ? !by || request.requestedBy.id === by : request.requestedBy.id === actor.id)).sort((a, b) => b.id - a.id);
    const [take, skip] = [Number(entry.query.take), Number(entry.query.skip)];
    return json({ pageInfo: { results: listed.length }, results: listed.slice(skip, skip + take), serviceErrors: { radarr: [], sonarr: [] } });
  }
  const [, id, action] = /^\/request\/(\d+)(?:\/(\w+))?$/.exec(route) || [];
  const request = requests.find((candidate) => candidate.id === Number(id));
  if (!request) return json({ message: "Request not found." }, 404);
  if (entry.method === "GET") return request.requestedBy.id === actor.id || may(MANAGE, VIEW) ? json(request) : json({ message: "You do not have permission to view this request." }, 403);
  if (entry.method === "DELETE") {
    if (!may(MANAGE) && (request.requestedBy.id !== actor.id || request.status !== 1)) return json({ message: "no" }, 401);
    requests.splice(requests.indexOf(request), 1);
    return new Response(null, { status: 204 });
  }
  if (!may(MANAGE)) return json({ message: "You do not have permission to access this endpoint" }, 403);
  // As Overseerr does it, whatever state the request is in.
  Object.assign(request, { status: action === "decline" ? 3 : 2, modifiedBy: actor, updatedAt: new Date().toISOString() });
  return json(request);
};
test.after(() => { globalThis.fetch = realFetch; });

const add = (by, status = 1, extra = {}) => {
  const request = { id: requests.length ? Math.max(...requests.map(({ id }) => id)) + 1 : 1, type: "movie", status, is4k: false, media: { tmdbId: 1000 + requests.length, downloadStatus: [] }, requestedBy: users.get(by), createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...extra };
  requests.push(request);
  return request;
};
const list = async (as, query = {}, options = {}) => (await call("seerr/requests", { as, query, ...options })).body;
const page = async (options) => { const { account, connection } = (await call("seerr/status", options)).body.seerr; return { account, connection }; };
async function act(as, action, requestId, extra = {}) {
  const shown = await page({ as });
  sent = [];
  return (await call("seerr/request-action", { as, method: "POST", body: { action, requestId, ...shown, ...extra } })).body;
}
const writes = () => sent.filter(({ method }) => method !== "GET");

test.beforeEach(async () => {
  users = new Map([user(1, "owner", 2), user(2, "alice@example.com", 32), user(3, "mona", 32 | MANAGE), user(4, "vera", 32 | VIEW)].map((one) => [one.id, one]));
  requests = [];
  override = null;
  dropsHeader = false;
  adminDb.exec("DELETE FROM seerr_matches; DELETE FROM seerr_proxy_problem;");
  sent = [];
  await runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: SEERR, apiKey: KEY, disabled: false } }));
  for (const [name, id] of Object.entries(PEOPLE)) assert.deepEqual((await call("users/seerr", { method: "POST", body: { name, seerrUserId: id, server: SEERR } })).body, { ok: true });
  sent = [];
});

test("everybody sees their own requests only, and nobody's name", async () => {
  add(1); add(2); add(3); add(4); add(2, 3);
  for (const [as, id] of [[ADMIN, 1], ["alice", 2], ["mona", 3], ["vera", 4]]) {
    sent = [];
    const body = await list(as);
    assert.deepEqual(body.requests.map((row) => row.id), requests.filter((request) => request.requestedBy.id === id).map((request) => request.id).reverse(), as);
    assert.ok(body.requests.every((row) => !("requester" in row)));
    assert.equal(sent.find(({ route }) => route === "/request").query.requestedBy, String(id), `${as} is always named in the question`);
  }
  // A Seerr that answers with other people's rows anyway.
  override = ({ route }) => (route === "/request" ? json({ pageInfo: { results: 5 }, results: requests }) : null);
  assert.deepEqual((await list("alice")).requests.map((row) => row.id), [2, 5]);
});

test("only a request manager sees everybody's requests, with safe names", async () => {
  add(1); add(2); add(4);
  const all = await list("mona", { scope: "all", filter: "all" });
  assert.deepEqual(all.requests.map((row) => row.requester), ["vera", "User 2", "owner"], "an email address is not a name");
  assert.deepEqual((await list(ADMIN, { scope: "all", filter: "all" })).requests.length, 3);
  for (const as of ["alice", "vera"]) {
    sent = [];
    const body = await list(as, { scope: "all" });
    assert.deepEqual([body.ok, body.code, body.managesRequests, body.requests], [false, "not_manager", false, undefined], as);
    assert.ok(!sent.some(({ route }) => route === "/request"), "Seerr is not asked, because it would show them to a view-only account");
  }
  // Taken away on Seerr a moment ago.
  users.set(3, user(3, "mona", 32 | VIEW));
  assert.equal((await list("mona", { scope: "all" })).code, "not_manager");
});

test("pages follow Seerr's own rows, so a dropped one never skips or repeats another", async () => {
  for (let index = 0; index < 50; index += 1) add(2);
  const foreign = new Set([49, 31, 30, 12]);
  // Rows of somebody else that Seerr should not have sent.
  override = ({ route, query }) => {
    if (route !== "/request") return null;
    const rows = [...requests].reverse().map((request) => (foreign.has(request.id) ? { ...request, requestedBy: users.get(4) } : request));
    return json({ pageInfo: { results: 50 }, results: rows.slice(Number(query.skip), Number(query.skip) + Number(query.take)) });
  };
  const seen = [];
  const skips = [];
  for (let skip = 0; skip !== null;) {
    skips.push(skip);
    const body = await list("alice", { skip });
    seen.push(...body.requests.map((row) => row.id));
    skip = body.next;
  }
  assert.deepEqual(skips, [0, 20, 40]);
  assert.deepEqual(seen, requests.map(({ id }) => id).reverse().filter((id) => !foreign.has(id)));
});

test("declined requests are picked out of everything, page after page", async () => {
  const old = add(2, 3);
  for (let index = 0; index < 230; index += 1) add(2, 2);
  sent = [];
  const body = await list("mona", { scope: "all", filter: "declined" });
  assert.deepEqual([body.requests.map((row) => row.id), body.next], [[old.id], null]);
  assert.deepEqual(sent.filter(({ route }) => route === "/request").map(({ query }) => [query.filter, query.skip, query.take]), [["all", "0", "100"], ["all", "100", "100"], ["all", "200", "100"]]);
  // It gives up after a while, and says where to go on.
  for (let index = 0; index < 400; index += 1) add(2, 2);
  const early = await list("mona", { scope: "all", filter: "declined" });
  assert.deepEqual([early.requests, early.next], [[], 500]);
  assert.deepEqual((await list("mona", { scope: "all", filter: "declined", skip: 500 })).requests.map((row) => row.id), [old.id]);
});

test("a row says what it is, and what can be done with it", async () => {
  getSharedMetadataDb().prepare("INSERT INTO tmdb_metadata_cache (id, tmdb_id, media_type, details, updated_at_ms) VALUES ('tv_77', '77', 'tv', ?, 1)").run(JSON.stringify({ id: 77, name: "A <b>show</b>", first_air_date: "2020-02-02", poster_path: "/p.jpg" }));
  const episode = (seasonNumber) => ({ status: "downloading", episode: { seasonNumber } });
  const show = (seasons, downloadStatus, extra) => add(2, 2, { type: "tv", seasons: seasons.map((seasonNumber) => ({ seasonNumber })), media: { tmdbId: 77, downloadStatus, ...extra } });
  show([3, 1], [episode(3)]);
  show([2], [episode(3)]);
  show([1], []);
  add(2, 2, { is4k: true, media: { tmdbId: 5, downloadStatus: [{}], downloadStatus4k: [] } });
  add(2, 4);
  add(2);
  const rows = (await list("alice")).requests.reverse();
  assert.deepEqual(rows.map((row) => row.downloading), [true, false, false, false, false, false], "processing alone, another season or another quality is no download");
  const { id, ...first } = rows[0];
  assert.deepEqual(first, { state: "approved", mediaType: "tv", tmdbId: 77, is4k: false, seasons: [1, 3], downloading: true, requestedAt: Date.parse("2026-12-01T10:00:00.000Z"), actions: [], title: "A <b>show</b>", year: "2020", posterPath: "/p.jpg" });
  assert.deepEqual(rows.slice(4).map((row) => [row.state, row.actions, row.title]), [["failed", [], ""], ["pending", ["cancel"], ""]]);
  assert.deepEqual((await list("mona", { scope: "all", filter: "all" })).requests.slice(0, 2).map((row) => row.actions), [["approve", "decline"], ["retry"]]);
});

test("a slow or failing server is an error, never an empty list", async () => {
  add(2);
  const answers = [
    [() => new Response(new ReadableStream({ start(stream) { stream.error(createUpstreamTimeoutError(5)); } })), "list_timed_out"],
    [() => json({ message: `broken ${KEY}` }, 500), "shared_unavailable"],
    [() => new Response("<html>Sign in</html>"), "shared_unavailable"],
    [() => json({ results: [] }), "shared_unavailable"],
  ];
  for (const [answer, code] of answers) {
    override = ({ route }) => (route === "/request" ? answer() : null);
    const body = await list("alice");
    assert.deepEqual([body.ok, body.code, body.requests], [false, code, undefined]);
    assert.equal(body.seerr.mode, "shared");
  }
  override = ({ route }) => (route === "/request" ? json({ pageInfo: { results: 1 }, results: requests, serviceErrors: { radarr: [{ id: 0, name: "Radarr at 10.0.0.4" }], sonarr: [] } }) : null);
  const partly = await list("alice");
  assert.deepEqual([partly.ok, partly.silent, partly.requests.length], [true, ["radarr"], 1], "the list is there, and says which of them did not answer");
});

test("without a usable connection there is no list, and another account's page gets nothing", async () => {
  add(2);
  assert.equal((await list(ADMIN, { account: "admin" }, { open: "alice" })).code, "stale_page");
  assert.deepEqual((await list(ADMIN, { account: "alice" }, { open: "alice" })).requests.map((row) => row.id), [1]);
  adminDb.exec("DELETE FROM seerr_matches");
  let body = await list("alice");
  assert.deepEqual([body.ok, body.code, body.seerr.mode], [false, "unmatched", "unmatched"]);
  await runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: SEERR, apiKey: KEY, disabled: true } }));
  body = await list("alice");
  assert.deepEqual([body.ok, body.code, body.seerr.mode], [false, "not_configured", "none"]);
  for (const route of ["seerr/requests", "seerr/request-action"]) assert.equal((await call(route, { as: "", method: route.endsWith("s") ? "GET" : "POST", body: {} })).statusCode, 401);
});

test("cancelling needs an own request that is still pending", async () => {
  const mine = add(2);
  const other = add(4);
  const monas = add(3);
  assert.deepEqual(await act("alice", "cancel", mine.id), { ok: true, removed: true }, "an empty 204 is a success");
  assert.deepEqual(writes().map(({ method, route, user: actor }) => [method, route, actor]), [["DELETE", `/request/${mine.id}`, "2"]]);
  // Seerr itself would let Mona delete anybody's, and shows Vera everybody's.
  for (const as of ["alice", "mona", ADMIN]) {
    assert.deepEqual(Object.values(await act(as, "cancel", other.id)).slice(0, 2), [false, "not_own_request"], as);
    assert.deepEqual(writes(), []);
  }
  assert.equal((await act("vera", "cancel", monas.id)).code, "not_own_request");
  assert.equal((await act("mona", "cancel", monas.id)).ok, true, "a manager cancels their own");
  assert.equal((await act("alice", "cancel", 999)).code, "request_gone");
  for (const requestId of ["1", 0, 1.5, undefined]) assert.equal((await act("alice", "cancel", requestId)).ok, false);
  assert.equal((await act("alice", "pending", other.id)).ok, false);

  // Anything but an empty 204 is no proof that it is gone.
  const last = add(2);
  override = ({ method }) => (method === "DELETE" ? json({}, 200) : null);
  assert.match((await act("alice", "cancel", last.id)).error, /may still have gone through/);
});

test("a request that changed since the page was loaded is shown as it is now", async () => {
  const request = add(2, 2);
  let body = await act("alice", "cancel", request.id);
  assert.deepEqual([body.ok, body.code, body.request.state, body.request.actions], [false, "request_changed", "approved", []]);
  assert.deepEqual(writes(), []);
  // Approved between Plekt's look and the delete.
  request.status = 1;
  override = ({ method }) => { if (method === "DELETE") request.status = 2; };
  body = await act("alice", "cancel", request.id);
  assert.deepEqual([body.code, body.request.state], ["request_changed", "approved"]);
  // Seerr says 404 for its own errors too, so it is looked up again.
  request.status = 1;
  override = ({ method }) => (method === "DELETE" ? json({ message: "Request not found." }, 404) : null);
  assert.deepEqual(((answer) => [answer.code, answer.request.state])(await act("alice", "cancel", request.id)), ["request_changed", "pending"]);
  override = ({ method }) => { if (method === "DELETE") requests.length = 0; };
  assert.deepEqual(((answer) => [answer.code, answer.removed])(await act("alice", "cancel", request.id)), ["request_gone", true]);
});

test("only a manager approves, declines and retries, and only what is in the right state", async () => {
  const [first, second, failed, declined] = [add(2), add(2), add(2, 4), add(2, 3)];
  for (const as of ["alice", "vera"]) {
    for (const action of ["approve", "decline", "retry"]) assert.equal((await act(as, action, first.id, { scope: "all" })).code, "not_manager", `${as} ${action}`);
    assert.deepEqual(writes(), []);
  }
  const approved = await act("mona", "approve", first.id, { scope: "all" });
  assert.deepEqual([approved.ok, approved.request.state, approved.request.requester], [true, "approved", "User 2"]);
  assert.deepEqual(writes().map(({ route, user: actor }) => [route, actor]), [[`/request/${first.id}/approve`, "3"]]);
  assert.equal((await act("mona", "decline", second.id, { scope: "all" })).request.state, "declined");
  const retried = await act("mona", "retry", failed.id);
  assert.deepEqual([retried.request.state, "requester" in retried.request], ["approved", false], "no name for a page of own requests");
  assert.equal((await act(ADMIN, "approve", add(2).id)).ok, true);
  // Seerr would approve a declined request on any of these.
  for (const [action, id] of [["approve", declined.id], ["retry", declined.id], ["retry", add(2).id], ["decline", first.id]]) {
    const body = await act("mona", action, id);
    assert.deepEqual([body.ok, body.code], [false, "request_changed"], `${action} ${id}`);
    assert.deepEqual(writes(), []);
  }
  // Seerr refuses it itself when it changed in between.
  override = ({ method }) => (method === "POST" ? json({ message: "Only pending requests can be approved or declined." }, 409) : null);
  assert.equal((await act("mona", "approve", add(2).id)).code, "request_changed");
  // An answer that does not say what was asked for is no success.
  override = ({ method }) => (method === "POST" ? json({ ...second, status: 2 }) : null);
  assert.equal((await act("mona", "decline", add(2).id)).ok, false);
});

test("a page of another account or connection cannot act", async () => {
  const request = add(2);
  const alice = await page({ as: "alice" });
  const press = async (options, shown) => { sent = []; const { body } = await call("seerr/request-action", { ...options, method: "POST", body: { action: "cancel", requestId: request.id, ...shown } }); assert.deepEqual(writes(), []); return body.code; };
  assert.equal(await press({ as: ADMIN, open: "mona" }, alice), "stale_page");
  assert.equal(await press({ as: "alice" }, { ...alice, connection: "old" }), "stale_page");
  assert.equal(await press({ as: "alice" }, {}), "stale_page");
});

test("a change recorded under the key owner is reported and stops the shared writes", async () => {
  const [first, second, third, fourth] = [add(2), add(2), add(2), add(2, 4, { modifiedBy: users.get(1) })];
  const testAgain = () => call("test-connection", { method: "POST", body: { type: "seerr", url: SEERR } });
  dropsHeader = true;
  const body = await act("mona", "approve", first.id, { scope: "all" });
  assert.deepEqual([body.ok, body.code, body.request.state], [false, "wrong_requester", "approved"]);
  assert.equal((await act("mona", "decline", second.id)).code, "shared_stopped");
  assert.equal((await act(ADMIN, "decline", second.id)).ok, true, "the administrator's own calls carry no header");
  await testAgain();
  // The same with the answer lost: Seerr is asked who did it.
  let lost = true;
  override = async ({ method }) => { if (method !== "POST" || !lost) return null; Object.assign(third, { status: 3, modifiedBy: users.get(1) }); throw new TypeError("fetch failed"); };
  assert.equal((await act("mona", "decline", third.id)).code, "wrong_requester");
  assert.equal((await act("mona", "decline", second.id)).code, "shared_stopped");
  await testAgain();
  // Lost, but done as Mona: said to be unclear, and nothing waits.
  const fifth = add(2);
  override = async ({ method }) => { if (method !== "POST" || !lost) return null; Object.assign(fifth, { status: 2, modifiedBy: users.get(3) }); throw new TypeError("fetch failed"); };
  assert.match((await act("mona", "approve", fifth.id)).error, /may still have gone through/);
  lost = false;
  dropsHeader = false;
  // Overseerr does not record who retried, so the name from before proves nothing.
  override = ({ method }) => { if (method !== "POST") return null; fourth.status = 2; return json(fourth); };
  assert.equal((await act("mona", "retry", fourth.id)).ok, true);
});

test("only a change by the key owner that can be the lost one stops the shared writes", async (t) => {
  const now = Date.now;
  let ahead = 0;
  Date.now = () => now() + ahead;
  // Calls to a host are spaced by the clock, so one that goes back would hold them.
  t.after(() => { Date.now = now; resetOutboundGovernor(); });
  const waitTwoHours = () => { ahead += 7_200_000; };
  const arrives = (request, action) => Object.assign(request, { status: action === "decline" ? 3 : 2, modifiedBy: users.get(1), updatedAt: new Date(Date.now()).toISOString() });
  // `late` keeps Seerr from telling what became of it.
  const lose = async (request, { arrived = false, late = false } = {}) => {
    override = ({ method, route }) => {
      if (method === "POST") { if (arrived) arrives(request); throw new TypeError("fetch failed"); }
      return late && arrived && route === `/request/${request.id}` && request.status !== 1 ? json({}, 500) : null;
    };
    const { code } = await act("mona", "approve", request.id);
    override = null;
    return code;
  };
  const [lost, next, other, third, misfiled, last] = Array.from({ length: 6 }, () => add(2));

  // It never got to Seerr. The administrator approves it there, hours later.
  assert.notEqual(await lose(lost), "wrong_requester");
  assert.equal((await act("mona", "approve", next.id)).code, "shared_unavailable", "Seerr may still be busy with it");
  waitTwoHours();
  arrives(lost);
  assert.equal((await act("mona", "approve", next.id)).ok, true);

  // Or in Plekt, right away.
  await lose(other);
  assert.equal((await act("mona", "approve", third.id)).code, "shared_unavailable");
  assert.equal((await act(ADMIN, "approve", other.id)).ok, true);
  assert.equal((await act("mona", "approve", third.id)).ok, true, "nothing waits for it any more");

  // One that did arrive, under the key owner, is still found when Seerr can tell only later.
  assert.notEqual(await lose(misfiled, { arrived: true, late: true }), "wrong_requester");
  assert.equal((await act(ADMIN, "decline", misfiled.id)).code, "request_changed", "the administrator's own look at it settles nothing");
  waitTwoHours();
  assert.equal((await act("mona", "approve", last.id)).code, "shared_stopped");
  assert.equal(last.status, 1);
});

test("a list that was read through a match that is gone by now is not sent", async () => {
  add(2);
  const during = (change) => { override = async ({ route }) => { if (route === "/request") { override = null; await change(); } return null; }; };
  during(() => adminDb.exec("DELETE FROM seerr_matches"));
  let body = await list("alice");
  assert.deepEqual([body.ok, body.code, body.requests, body.seerr.mode], [false, "stale_page", undefined, "unmatched"]);
  assert.deepEqual((await call("users/seerr", { method: "POST", body: { name: "alice", seerrUserId: 2, server: SEERR } })).body, { ok: true });
  const before = (await page({ as: "mona" })).connection;
  during(() => runAsAdmin(() => saveMediaConfig({ seerr: { baseUrl: SEERR, apiKey: KEY, disabled: true } })));
  body = await list(ADMIN, { scope: "all" });
  assert.deepEqual([body.ok, body.requests, body.seerr.mode], [false, undefined, "none"]);
  assert.notEqual(body.seerr.connection, before);
});

test("a title's remembered status is asked for again after a change", async () => {
  const request = add(2, 1, { media: { tmdbId: 42 } });
  override = ({ route }) => (route === "/movie/42" ? json({ id: 42, mediaInfo: { requests } }) : null);
  const status = async () => (await call("seerr/media-status", { as: "alice", query: { mediaType: "movie", mediaId: "42" } })).body.requestState;
  assert.equal(await status(), "pending");
  assert.equal((await act("mona", "approve", request.id)).ok, true);
  assert.equal(await status(), "approved");
});

test("the demo refuses both routes", async (t) => {
  const before = process.env.PLEKT_DEMO_MODE;
  process.env.PLEKT_DEMO_MODE = "1";
  t.after(() => { if (before === undefined) delete process.env.PLEKT_DEMO_MODE; else process.env.PLEKT_DEMO_MODE = before; });
  assert.equal((await call("seerr/requests")).statusCode, 403);
  const { body } = await call("seerr/request-action", { method: "POST", body: { action: "approve", requestId: 1 } });
  assert.ok(!body.request);
  assert.deepEqual(sent, []);
});
