import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Seerr is a stub that answers per path, so each answer Seerr can give is checked through the
// real handlers. The key and an internal address are planted in its error text: neither may
// ever reach the browser.
makeTempDataDir("plekt-seerr-requests-");

const KEY = "seerr-key-SECRET";
const SEERR = "http://10.0.0.4:5055";
const PLEX = "http://10.0.0.1:32400";
const EMBY = "http://10.0.0.2:8096";

const { AUTH } = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const { db } = await import("../server/src/db.js");
const { loadMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { handleSeerrMediaStatus, handleSeerrRequest, handleSeerrRetry, handleSeerrStatus } = await import("../server/src/routes/seerr.js");
const { resolveSeerr } = await import("../server/src/utils/seerrAccess.js");
const { airedEpisodesBySeason, clearSeerrMediaStatusCache, fetchConfiguredAppAvailability } = await import("../server/src/utils/mediaAppLinks.js");
const { KEY_OWNER, SYSTEM, callSeerr, readRequestStates } = await import("../server/src/utils/seerrClient.js");
const { createUpstreamTimeoutError } = await import("../server/src/utils/outbound.js");

let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");

async function call(handler, { method = "GET", query = {}, body } = {}) {
  // What the page would send along: the account and the connection it shows.
  if (body) {
    const { account, connection } = await resolveSeerr({ role: "admin", via: "session", username: AUTH.username, loginUsername: AUTH.username });
    body = { account, connection, ...body };
  }
  const res = { statusCode: 200, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.send = (text) => { res.text = text; res.body = text ? JSON.parse(text) : null; return res; };
  await handler({
    method, query, body, ip: "127.0.0.1",
    cookies: { [COOKIE]: auth.signSession(AUTH.username, { role: "admin" }) },
    headers: { "content-type": "application/json" }, get: () => undefined, resume() {},
  }, res);
  // Only the link for the person's own view may name Seerr's address.
  const { seerrUrl, ...rest } = res.body || {};
  assert.doesNotMatch(JSON.stringify([res.headers, rest]), /SECRET|10\.0\.0\.4/, "the key and address stay on the server");
  assert.doesNotMatch(String(seerrUrl), /SECRET/);
  return res;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status = 200) => new Response(`<html>Sign in ${KEY}</html>`, { status, headers: { "content-type": "text/html" } });
// The answer starts and then stops, which is how a slow Seerr looks after the request was sent.
const stalled = (error) => new Response(new ReadableStream({ pull(stream) { stream.error(error); } }), { status: 201 });
let calls = [];
let seerr = () => json({}, 404);
let servers = () => json({}, 404);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.origin !== SEERR) return servers(url);
  const headers = new Headers(options.headers);
  const entry = { method: options.method || "GET", path: url.pathname.replace("/api/v1", ""), key: headers.get("x-api-key"), user: headers.get("x-api-user"), body: options.body ? JSON.parse(options.body) : null };
  calls.push(entry);
  return seerr(entry);
};
test.after(() => { globalThis.fetch = realFetch; });
test.beforeEach(async () => {
  calls = [];
  servers = () => json({}, 404);
  await saveMediaConfig({ seerr: { baseUrl: SEERR, apiKey: KEY, disabled: false } });
  clearSeerrMediaStatusCache();
});

const request = (body) => call(handleSeerrRequest, { method: "POST", body });
const created = (extra = {}) => json({ id: 7, status: 1, type: "tv", media: { tmdbId: 42 }, seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }], ...extra }, 201);

test("a created request succeeds and names the seasons Seerr took", async () => {
  seerr = () => created();
  let res = await request({ mediaType: "tv", mediaId: 42, seasons: [2, 1, 2] });
  assert.deepEqual(res.body, { ok: true, requestId: 7, state: "pending", seasons: [1, 2], refusedSeasons: [] });
  assert.deepEqual(calls.at(-1), { method: "POST", path: "/request", key: KEY, user: null, body: { mediaType: "tv", mediaId: 42, is4k: false, seasons: [1, 2] } });

  seerr = () => created({ seasons: [{ seasonNumber: 2 }] });
  res = await request({ mediaType: "tv", mediaId: 42, seasons: [1, 2], is4k: true });
  assert.deepEqual([res.body.seasons, res.body.refusedSeasons], [[2], [1]]);
  assert.equal(calls.at(-1).body.is4k, true);

  seerr = () => created({ type: "movie", seasons: [] });
  assert.deepEqual((await request({ mediaType: "movie", mediaId: 42 })).body, { ok: true, requestId: 7, state: "pending" });
  for (const [status, state] of [[2, "approved"], [4, "failed"]]) {
    seerr = () => created({ type: "movie", seasons: [], status });
    assert.equal((await request({ mediaType: "movie", mediaId: 42 })).body.state, state);
  }
});

test("every refusal answers 200 with its own code and Plekt's own words", async () => {
  const cases = [
    [() => json({ message: "No seasons available to request" }, 202), "nothing_to_request", /nothing to request/],
    [() => json({ message: `Movie Quota exceeded. ${KEY}` }, 403), "quota_reached", /limit/],
    [() => json({ message: "This media is blocklisted." }, 403), "blocklisted", /blocked/],
    [() => json({ message: "You do not have permission to make 4K movie requests." }, 403), "no_permission", /not allowed/],
    [() => json({ status: 403, error: "You do not have permission to access this endpoint" }, 403), "refused", /refused the key/],
    [() => json({ message: "Request for this media already exists." }, 409), "already_requested", /already been requested/],
    [() => json({ message: `boom ${KEY} ${SEERR}` }, 500), "server_error", /answered with an error/],
    [() => html(500), "server_error", /answered with an error/],
    [() => html(200), "unexpected_answer", /Something other than Seerr/],
    [() => html(202), "unexpected_answer", /Something other than Seerr/],
    [() => html(403), "refused", /refused the key/],
    [() => json({ pageInfo: {}, results: [] }), "unexpected_answer", /Something other than Seerr/],
    [() => created({ media: { tmdbId: 9 } }), "unexpected_answer", /Something other than Seerr/],
    [() => stalled(createUpstreamTimeoutError(5)), "timed_out", /may still have arrived/],
    [() => stalled(new Error(`reset ${SEERR}`)), "check_failed", /may still have arrived/],
    [() => { throw new Error(`connect ${SEERR}`); }, "unreachable", /could not reach Seerr/],
  ];
  for (const [answer, code, text] of cases) {
    seerr = answer;
    const { statusCode, body } = await request({ mediaType: "tv", mediaId: 42, seasons: [1] });
    assert.deepEqual([statusCode, body.ok, body.code], [200, false, code], JSON.stringify(body));
    assert.match(body.error, text);
  }
});

test("a request with a bad type, ID or no seasons never reaches Seerr", async () => {
  seerr = () => created();
  for (const body of [
    { mediaType: "person", mediaId: 42 }, { mediaType: "../settings", mediaId: 42 }, { mediaType: "movie", mediaId: "x" }, { mediaType: "movie", mediaId: -1 },
    { mediaType: "tv", mediaId: 42 }, { mediaType: "tv", mediaId: 42, seasons: [] }, { mediaType: "tv", mediaId: 42, seasons: "all" },
    // None of these is a 0, which would ask for the specials.
    { mediaType: "tv", mediaId: 42, seasons: ["all", null, "", false, [], -1, 1.5] },
  ]) {
    const res = await request(body);
    assert.deepEqual([res.statusCode, res.body.ok], [400, false], JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
  await saveMediaConfig({ seerr: { baseUrl: SEERR, disabled: true } });
  for (const res of [await request({ mediaType: "movie", mediaId: 42 }), await call(handleSeerrStatus)]) {
    assert.deepEqual([res.statusCode, res.body.ok, res.body.code], [200, false, "not_configured"]);
  }
  // Without Seerr a title still says what the media servers have, and that nobody asked Seerr.
  const { body } = await call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } });
  assert.deepEqual([body.ok, body.seerr.mode, "seerrReachable" in body, body.requestState], [true, "none", false, ""]);
  assert.equal(calls.length, 0);
});

const ME = { requestedBy: { id: 1 } };
const SOMEBODY = { requestedBy: { id: 5, displayName: "someone@example.com" } };
const mediaStatus = async (mediaType, mediaInfo, settings) => {
  clearSeerrMediaStatusCache();
  seerr = ({ path }) => (path === "/settings/public" ? settings() : json({ id: 42, mediaInfo: { status: 3, status4k: 3, ...mediaInfo } }));
  return (await call(handleSeerrMediaStatus, { query: { mediaType, mediaId: "42" } })).body;
};

test("the title's request state comes from its requests, and only one address is asked", async () => {
  const states = { 1: "pending", 2: "approved", 3: "declined", 4: "failed", 5: "completed", 9: "" };
  for (const [status, state] of Object.entries(states)) {
    calls = [];
    const body = await mediaStatus("movie", { requests: [{ ...ME, status: Number(status), is4k: false }] });
    assert.deepEqual([body.seerrReachable, body.requestState, body.requestState4k, body.canRetry], [true, state, "", state === "failed"]);
    assert.deepEqual(calls.map((entry) => entry.path), ["/movie/42"]);
  }
  assert.equal((await mediaStatus("movie", { requests: [] })).requestState, "", "processing without a request is not requested");
  assert.equal((await mediaStatus("movie", {})).requestState, "");
  assert.equal((await mediaStatus("movie", { requests: [{ ...ME, status: 3 }, { ...ME, status: 1 }] })).requestState, "pending", "a new request after a declined one");
});

test("somebody else's request is only shown when it stands in the way, and never says whose it is", async () => {
  for (const [status, state] of [[1, "other"], [2, "other"], [3, ""], [4, "other"], [5, ""]]) {
    const body = await mediaStatus("movie", { requests: [{ ...SOMEBODY, status, is4k: true }] });
    assert.deepEqual([body.requestState, body.requestState4k, body.canRetry4k], ["", state, status === 4]);
    assert.doesNotMatch(JSON.stringify(body), /someone|requestedBy/);
  }
  const requests = [{ ...SOMEBODY, status: 4 }, { status: 3 }];
  assert.deepEqual(readRequestStates({ requests }, { id: 7, managesRequests: false }).standard.canRetry, false, "only a request manager may retry");
  assert.equal(readRequestStates({ requests: [{ status: 1 }] }).standard.state, "other", "no requester named");
});

test("season request states are kept apart per quality", () => {
  const { standard, fourK } = readRequestStates({
    requests: [
      { ...ME, status: 2, is4k: false, seasons: [{ seasonNumber: 1 }] },
      { ...ME, status: 3, is4k: false, seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }] },
      { ...ME, status: 4, is4k: true, seasons: [{ seasonNumber: 2 }] },
    ],
    seasons: [1, 2, 3, 4, 5, 6, 7, 8].map((status) => ({ seasonNumber: status + 10, status, status4k: 1 })),
    downloadStatus: [{ title: "x", episode: { seasonNumber: 1 } }], downloadStatus4k: [],
  });
  const states = (quality) => [...quality.seasons].filter(([, entry]) => entry.state).map(([season, entry]) => [season, entry.state]);
  assert.deepEqual([states(standard), states(fourK)], [[[1, "approved"], [2, "declined"]], [[2, "failed"]]]);
  assert.deepEqual([...standard.seasons].filter(([, entry]) => entry.held).map(([season]) => season), [12, 13, 14, 15], "deleted, blocked and unheard-of numbers hold nothing back");
  assert.deepEqual([standard.downloading, standard.seasons.get(1).downloading, standard.seasons.get(2).downloading, fourK.downloading], [true, true, false, false]);
});

test("status 6 is blocked on Seerr and deleted on Overseerr", async () => {
  const settings = (extra) => () => json({ movie4kEnabled: false, series4kEnabled: false, ...extra });
  const cases = [
    [6, settings({ mediaServerType: 1 }), true], [6, settings({}), false], [6, () => json({}, 500), false], [6, () => html(200), false],
    [7, settings({ mediaServerType: 1 }), false], [42, settings({ mediaServerType: 1 }), false],
  ];
  for (const [status, answer, blocked] of cases) {
    for (const [mediaType, field, key] of [["movie", "status", "blocked"], ["tv", "status4k", "blocked4k"]]) {
      calls = [];
      const body = await mediaStatus(mediaType, { requests: [], [field]: status }, answer);
      assert.deepEqual([body.seerrReachable, body[key], body.requestState], [true, blocked, ""], `${status} ${key}`);
      assert.equal(Boolean(body.blockedUnknown), answer().status !== 200 || answer().headers.get("content-type") === "text/html");
      // A show also asks whether Seerr takes specials.
      assert.equal(calls.length, (status === 6 ? 2 : 1) + (mediaType === "tv" ? 1 : 0));
    }
  }
});

test("Seerr and the media servers are asked at the same time", async () => {
  await saveMediaConfig({ seerr: { baseUrl: SEERR, apiKey: KEY }, plex: { baseUrl: PLEX, token: "plex-token", username: "sam", authMode: "manual" } });
  let sawSeerr;
  const seerrAsked = new Promise((resolve) => { sawSeerr = resolve; });
  let sawPlex;
  const plexAsked = new Promise((resolve) => { sawPlex = resolve; });
  // Each waits until the other has been asked, so asking them in turn would never finish.
  seerr = async () => { sawSeerr(); await plexAsked; return json({ id: 42, mediaInfo: { requests: [{ ...ME, status: 1 }] } }); };
  servers = async (url) => { if (url.origin === PLEX) { sawPlex(); await seerrAsked; } return json({ MediaContainer: { Metadata: [] } }); };
  const { body } = await call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } });
  assert.deepEqual([body.requestState, body.sources.length], ["pending", 1]);
  await saveMediaConfig({ plex: { baseUrl: "", token: "" } });
});

test("only the person whose own view it is gets a link to Seerr", async () => {
  assert.equal((await mediaStatus("movie", {})).seerrUrl, `${SEERR}/movie/42`);
  const root = { role: "admin", username: AUTH.username, loginUsername: AUTH.username, via: "session" };
  assert.equal(auth.viewsOwnAccount(root), true);
  assert.equal(auth.viewsOwnAccount({ ...root, loginUsername: "promoted" }), false, "an added administrator in the first administrator's account");
  assert.equal(auth.viewsOwnAccount(null), false);
});

test("a retry sends on only the failed requests that were asked for", async () => {
  const requests = [
    { id: 11, status: 4, is4k: false, seasons: [{ seasonNumber: 1 }] }, { id: 12, status: 4, is4k: false, seasons: [{ seasonNumber: 2 }] },
    { id: 13, status: 3, is4k: false, seasons: [{ seasonNumber: 1 }] }, { id: 14, status: 4, is4k: true, seasons: [{ seasonNumber: 1 }] },
  ];
  const answers = (retry) => ({ method, path }) => (method === "POST" ? retry(path) : json({ id: 42, mediaInfo: { requests } }));
  const good = answers((path) => json({ id: Number(path.split("/")[2]), status: 2 }));
  const retry = async (extra) => { calls = []; const res = await call(handleSeerrRetry, { method: "POST", body: { mediaType: "tv", mediaId: 42, ...extra } }); return [res, calls.filter((entry) => entry.method === "POST").map((entry) => entry.path)]; };
  seerr = good;
  for (const [extra, expected] of [[{ season: 1 }, [11]], [{}, [11, 12]], [{ season: null }, [11, 12]], [{ is4k: true }, [14]]]) {
    const [res, posts] = await retry(extra);
    assert.deepEqual([res.body, posts], [{ ok: true, retried: expected.length }, expected.map((id) => `/request/${id}/retry`)]);
  }
  let [res, posts] = await retry({ season: 3 });
  assert.deepEqual([res.body.code, posts.length], ["nothing_to_retry", 0], "a declined or missing request is never approved by a retry");
  for (const [answer, code] of [[() => json({ message: KEY }, 500), "server_error"], [() => html(200), "unexpected_answer"], [() => json({ id: 99 }), "unexpected_answer"], [() => json({ error: "You do not have permission to access this endpoint" }, 403), "refused"]]) {
    seerr = answers(answer);
    [res, posts] = await retry({});
    assert.deepEqual([res.statusCode, res.body.ok, res.body.code, posts.length], [200, false, code, 1]);
  }
  assert.equal((await retry({ mediaType: "person" }))[0].statusCode, 400);
  for (const odd of ["1", -1, "all", 1.5]) {
    [res, posts] = await retry({ season: odd });
    assert.deepEqual([res.statusCode, posts.length], [400, 0], "an odd season retries neither the specials nor everything");
  }
});

test("a silent Seerr is reported as not answering and is never remembered", async () => {
  for (const answer of [() => html(200), () => json({ message: KEY }, 500), () => { throw createUpstreamTimeoutError(5); }]) {
    clearSeerrMediaStatusCache();
    seerr = answer;
    const { statusCode, body } = await call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } });
    assert.deepEqual([statusCode, body.ok, body.seerrReachable, body.requestState], [200, true, false, ""]);
    assert.ok(body.seerrCode && body.seerrError);
    seerr = () => json({ id: 42, mediaInfo: { requests: [{ ...ME, status: 1 }] } });
    assert.equal((await call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } })).body.requestState, "pending", "the next check asks again");
  }
});

test("a status that was already being read when a request went out is not kept", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  seerr = async (entry) => {
    if (entry.method === "POST") return created({ type: "movie" });
    await held;
    return json({ id: 42, mediaInfo: { requests: [] } });
  };
  const early = call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } });
  while (!calls.length) await new Promise((resolve) => { setTimeout(resolve, 5); });
  await request({ mediaType: "movie", mediaId: 42 });
  release();
  await early;
  seerr = () => json({ id: 42, mediaInfo: { requests: [{ ...ME, status: 1 }] } });
  assert.equal((await call(handleSeerrMediaStatus, { query: { mediaType: "movie", mediaId: "42" } })).body.requestState, "pending");
});

test("4K follows Seerr's public settings, and the check returns only what the pages need", async () => {
  seerr = ({ path }) => {
    if (path === "/status") return json({ version: "2.7.0" });
    if (path === "/auth/me") return json({ id: 1, displayName: "someone@example.com" });
    if (path === "/settings/public") return json({ movie4kEnabled: false, series4kEnabled: true, applicationUrl: SEERR });
    return json([{ is4k: true, isDefault: false }]);
  };
  const res = await call(handleSeerrStatus);
  const { seerr: access, ...answer } = res.body;
  assert.deepEqual(answer, { ok: true, configured: true, capabilities: { movie4k: false, tv4k: true } });
  assert.deepEqual([Object.keys(access).sort(), access.mode, access.account], [["account", "actsFor", "connection", "mode"], "own", "admin"]);
  assert.deepEqual(calls.map(({ path, key }) => [path, key]), [["/status", null], ["/auth/me", KEY], ["/settings/public", null]]);
});

test("a call must name who it acts as", async () => {
  seerr = () => json({ id: 42 });
  const connection = { baseUrl: SEERR, apiKey: KEY };
  for (const actor of [undefined, null, 0, 1, "7", SYSTEM]) {
    await assert.rejects(callSeerr(connection, "movie", { actor, mediaId: 42 }), /must name who/, String(actor));
  }
  assert.equal(calls.length, 0);
  assert.equal((await callSeerr(connection, "movie", { actor: KEY_OWNER, mediaId: 42 })).ok, true);
  assert.equal((await callSeerr(connection, "movie", { actor: 7, mediaId: 42 })).ok, true);
  assert.deepEqual(calls.map((entry) => entry.user), [null, "7"]);
});

// ── What the media servers hold ─────────────────────────────────────────────

const twoServers = async () => {
  await saveMediaConfig({
    plex: { baseUrl: PLEX, token: "plex-token", username: "sam", authMode: "manual" },
    emby: { baseUrl: EMBY, apiKey: "emby-key", userId: "user-1", authMode: "manual" },
  });
  return loadMediaConfig();
};
const plexWith = (metadata) => (url) => json({ MediaContainer: { Metadata: metadata(url) } });
const nothing = (url) => (url.origin === PLEX ? json({ MediaContainer: { Metadata: [] } }) : json({ Items: [] }));

test("a title is only missing when every server answered", async () => {
  const config = await twoServers();
  const movie = (tmdb) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb), imdb: `tt${tmdb}` } });
  servers = nothing;
  let result = await fetchConfiguredAppAvailability(config, movie(1));
  assert.deepEqual([result.sources.length, result.available, result.unknown], [2, false, false]);

  servers = (url) => { if (url.origin === EMBY) throw createUpstreamTimeoutError(5); return nothing(url); };
  result = await fetchConfiguredAppAvailability(config, movie(2));
  assert.deepEqual([result.available, result.unknown, result.unknown4k], [false, true, true]);
  assert.deepEqual(result.sources.map((source) => Boolean(source.failed)), [false, true]);

  // Plex carries on past a failed ID lookup and then finds nothing by title.
  servers = (url) => (url.origin === PLEX && url.pathname === "/library/all" ? json({}, 500) : nothing(url));
  assert.equal((await fetchConfiguredAppAvailability(config, movie(3))).unknown, true);

  servers = (url) => { if (url.origin === EMBY) throw createUpstreamTimeoutError(5); return plexWith(() => [{ ratingKey: "9", type: "movie", title: "Movie 4", Media: [{ videoResolution: "1080" }] }])(url); };
  result = await fetchConfiguredAppAvailability(config, movie(4));
  assert.deepEqual([result.available, result.unknown, result.unknown4k], [true, false, true], "one server is enough to have it");
  assert.equal((await fetchConfiguredAppAvailability(config, { ...movie(5), detailsMissing: true })).unknown4k, true);
});

test("episodes that have not aired are neither released nor missing", async () => {
  const config = await twoServers();
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const insert = db.prepare("INSERT OR REPLACE INTO tvdb_season_cache (id, tvdb_id, season_number, details, updated_at_ms) VALUES (?, ?, ?, ?, ?)");
  const episodes = (season, offsets) => insert.run(`900_${season}`, "900", season, JSON.stringify({ episodes: offsets.map((offset, index) => ({ id: season * 100 + index, name: "x", number: index + 1, seasonNumber: season, aired: offset === null ? null : day(offset) })) }), Date.now());
  episodes(2, [-14, -7, 7, null]);
  episodes(3, [90, 97]);
  const show = {
    type: "series", title: "Airing Show", ids: { tmdb: "77", tvdb: "900" },
    details: { status: "Continuing", first_air_date: day(-400), external_ids: { tvdb_id: "900" }, seasons: [0, 1, 2, 3].map((season) => ({ season_number: season, episode_count: [5, 2, 4, 2][season] })) },
  };
  servers = (url) => {
    if (url.origin !== PLEX) return json({ Items: [] });
    if (url.pathname.endsWith("/allLeaves")) return json({ MediaContainer: { Metadata: [[1, 1], [1, 2], [2, 1], [2, 2]].map(([parentIndex, index]) => ({ ratingKey: `${parentIndex}${index}`, type: "episode", parentIndex, index })) } });
    return json({ MediaContainer: { Metadata: [{ ratingKey: "5", type: "show", title: "Airing Show" }] } });
  };
  const result = await fetchConfiguredAppAvailability(config, show);
  assert.deepEqual(result.seasons.map(({ seasonNumber, total, released, available }) => [seasonNumber, total, released, available]), [[1, 2, 2, 2], [2, 4, 2, 2], [3, 2, 0, 0]]);
  assert.deepEqual([result.available, result.partial, result.availableEpisodes, result.totalEpisodes], [true, false, 4, 4]);
});

test("a season that counts on from the last one is matched by either numbering", async () => {
  const config = await twoServers();
  const list = [13, 14, 15].map((number) => ({ id: number, name: "x", number, seasonNumber: 2, aired: number === 15 ? "2999-01-01" : "2020-01-01" }));
  db.prepare("INSERT OR REPLACE INTO tvdb_season_cache (id, tvdb_id, season_number, details, updated_at_ms) VALUES (?, ?, ?, ?, ?)").run("901_2", "901", 2, JSON.stringify({ episodes: list }), Date.now());
  const show = (id) => ({
    type: "series", title: `Long Show ${id}`, ids: { tmdb: String(id) },
    details: { status: "Continuing", first_air_date: "2019-01-01", external_ids: { tvdb_id: "901" }, seasons: [{ season_number: 1, episode_count: 1 }, { season_number: 2, episode_count: 3 }] },
  });
  const owned = (id, numbers) => (url) => {
    if (url.origin !== PLEX) return json({ Items: [] });
    if (url.pathname.endsWith("/allLeaves")) return json({ MediaContainer: { Metadata: [[1, 1], ...numbers.map((number) => [2, number])].map(([parentIndex, index]) => ({ ratingKey: `${parentIndex}${index}`, type: "episode", parentIndex, index })) } });
    return json({ MediaContainer: { Metadata: [{ ratingKey: String(id), type: "show", title: `Long Show ${id}` }] } });
  };
  for (const [id, numbers, available] of [[78, [], 0], [79, [13, 14], 2], [80, [1, 2], 2]]) {
    servers = owned(id, numbers);
    const result = await fetchConfiguredAppAvailability(config, show(id));
    assert.deepEqual([result.seasons[1].released, result.seasons[1].available, result.available], [2, available, available === 2], `season 2 owned as ${numbers}`);
  }
});

test("aired episodes are worked out from as few season lists as possible", async () => {
  const today = "2026-12-28";
  const details = { status: "Continuing", first_air_date: "2020-01-01", seasons: [1, 2, 3].map((season_number) => ({ season_number, episode_count: 3 })) };
  const asked = [];
  const from = (lists) => async ({ seasonNumber }) => { asked.push(seasonNumber); return { episodes: lists[seasonNumber].map((air_date, index) => ({ air_date, episode_number: index + 1 })) }; };
  const read = async (lists, extra = {}) => [...(await airedEpisodesBySeason({ ...details, ...extra }, "1", { loadSeason: from(lists), today })).seasons]
    .map(([season, episodes]) => [season, episodes.filter((episode) => episode.aired).map((episode) => episode.number)]);
  assert.deepEqual(await read({ 3: ["2026-12-28", "2026-12-29", ""] }), [[3, [1]]]);
  assert.deepEqual(asked, [3]);
  assert.deepEqual(await read({}, { status: "Ended" }), []);
  assert.deepEqual(await read({}, { first_air_date: "2027-01-01" }), [[3, []], [2, []], [1, []]]);
  assert.deepEqual(await read({ 1: [""], 2: [""], 3: [] }), [], "no dates at all says nothing about release");
  const offline = await airedEpisodesBySeason(details, "1", { loadSeason: async () => { throw new Error("offline"); }, today });
  assert.deepEqual([offline.seasons.size, offline.known], [0, false]);
});
