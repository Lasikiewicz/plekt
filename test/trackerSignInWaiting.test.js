import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTempDataDir } from "./helpers.js";

// Item 84: a waiting Trakt or Simkl code comes back after a refresh, can be cancelled, and stays cancelled.
makeTempDataDir("plekt-tracker-sign-in-");
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { sessionCookieName } = await import("../server/src/utils/auth.js");
const repo = await import("../server/src/utils/trackerConnectionRepo.js");
const { handleTrackerAuth } = await import("../server/src/routes/trackerAuth.js");
const { simklTransport } = await import("../server/src/utils/trackers/simklTransport.js");

const originalFetch = globalThis.fetch;
const now = Date.now();
const SECRETS = ["private-device", "private-secret", "private-access", "private-refresh"];

function request(method, session = 1, body = {}) {
  const payload = Buffer.from(JSON.stringify({ u: "admin", iat: now - session })).toString("base64url");
  const signature = crypto.createHmac("sha256", AUTH.sessionSecret).update(payload).digest("base64url");
  const headers = { host: "localhost:5056", origin: "http://localhost:5056" };
  return { method, body, cookies: { [sessionCookieName()]: `${payload}.${signature}` }, get: (name) => headers[name.toLowerCase()] };
}
async function call(path, method = "GET", session = 1, body = {}) {
  const res = { status(code) { this.code = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handleTrackerAuth(request(method, session, body), res, path);
  assert.equal(SECRETS.some((secret) => JSON.stringify(res.body).includes(secret)), false, "no device code, secret or token is returned");
  return res;
}

const reply = (body, status = 200) => Response.json(body, { status });
// What each tracker answers: its device code, "still waiting", and an approved sign-in.
const TRACKERS = {
  trakt: {
    start: { clientId: "client", clientSecret: "private-secret", syncDirection: "two_way" },
    device: { device_code: "private-device", user_code: "TRAKT1", verification_url: "https://trakt.tv/activate", expires_in: 600, interval: 5 },
    waiting: () => reply({}, 400),
    account: { user: { username: "person", ids: { slug: "person" } } },
  },
  simkl: {
    start: { syncDirection: "two_way" },
    device: { device_code: "private-device", user_code: "SIMKL1", verification_uri: "https://simkl.com/pin", expires_in: 600, interval: 5 },
    waiting: () => reply({ error: "authorization_pending" }, 400),
    account: { account: { id: 123 }, user: { name: "Person" } },
  },
};
const tokens = () => reply({ access_token: "private-access", refresh_token: "private-refresh", token_type: "Bearer", scope: "media:read media:write", expires_in: 3600, created_at: Math.floor(Date.now() / 1000) });

// answer() is the tracker's reply to a status check. It may cancel first, as a person pressing Cancel mid-check does.
function trackerReplies(provider, answer = TRACKERS[provider].waiting) {
  globalThis.fetch = async (url) => {
    if (/\/device(\/code)?$/.test(String(url))) return reply(TRACKERS[provider].device);
    if (/settings/.test(String(url))) return reply(TRACKERS[provider].account);
    return answer();
  };
}
const begin = async (provider, session) => (await call(`tracker-auth/${provider}/start`, "POST", session, TRACKERS[provider].start)).body.flowId;
const pending = async (provider, session) => (await call(`tracker-auth/${provider}/pending`, "GET", session)).body.flow;

test.beforeEach(() => {
  simklTransport.resetForTests();
  for (const table of ["tracker_connections", "tracker_auth_flows"]) db.prepare(`DELETE FROM ${table}`).run();
});
test.after(() => { globalThis.fetch = originalFetch; db.close(); });

for (const provider of ["trakt", "simkl"]) {
  test(`${provider}: the waiting code comes back to the session that started it, and to no other`, async () => {
    trackerReplies(provider);
    const flowId = await begin(provider);
    const flow = await pending(provider);
    assert.deepEqual(Object.keys(flow).sort(), ["expiresAt", "flowId", "intervalSeconds", "userCode", "verificationUrl"]);
    assert.equal(flow.flowId, flowId);
    assert.equal(flow.userCode, TRACKERS[provider].device.user_code);
    assert.equal(await pending(provider, 2), null);
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/status`, "GET", 2)).code, 403);
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/cancel`, "POST", 2)).code, 404);
    assert.ok(await pending(provider), "another session's cancel changed nothing");
  });

  test(`${provider}: an expired code, or one from before a new connection, does not come back`, async () => {
    trackerReplies(provider);
    await begin(provider);
    repo.saveTrackerConnection({ provider, clientId: "c", remoteUserId: "x", accessToken: "a", refreshToken: "b" });
    assert.equal(await pending(provider), null);
    await begin(provider);
    db.prepare("UPDATE tracker_auth_flows SET expires_at=1").run();
    assert.equal(await pending(provider), null);
  });

  test(`${provider}: Cancel ends every waiting code, and a new one can be started`, async () => {
    trackerReplies(provider);
    await begin(provider);
    const flowId = await begin(provider);
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/cancel`, "POST")).body.status, "denied");
    assert.equal(await pending(provider), null);
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/status`)).body.status, "denied");
    const next = await begin(provider);
    assert.equal((await pending(provider)).flowId, next);
  });

  for (const [name, answer] of [["still waiting", TRACKERS[provider].waiting], ["a token", tokens]]) {
    test(`${provider}: cancelled while a check waits, and the answer is ${name}: stays cancelled, nothing connected`, async () => {
      let flowId = "";
      trackerReplies(provider, async () => { await call(`tracker-auth/${provider}/${flowId}/cancel`, "POST"); return answer(); });
      flowId = await begin(provider);
      assert.equal((await call(`tracker-auth/${provider}/${flowId}/status`)).body.status, "denied");
      assert.equal(repo.getTrackerAuthFlow(flowId).status, "denied");
      assert.equal(repo.getTrackerConnection(provider), null);
    });
  }

  test(`${provider}: an approved code connects, and a late Cancel says so`, async () => {
    trackerReplies(provider, tokens);
    const flowId = await begin(provider);
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/status`)).body.status, "completed");
    assert.equal((await call(`tracker-auth/${provider}/${flowId}/cancel`, "POST")).body.status, "completed");
    assert.equal(repo.getTrackerConnection(provider).status, "connected");
    assert.equal(await pending(provider), null);
  });
}

test("only a waiting sign-in changes state, and a refused save leaves it waiting", () => {
  const flow = repo.createTrackerAuthFlow({ provider: "trakt", clientId: "c", deviceCode: "d", userCode: "u", verificationUrl: "https://example.test", expiresAt: Date.now() + 60_000 });
  const save = (extra) => repo.saveTrackerConnection({ provider: "trakt", clientId: "c", remoteUserId: "x", accessToken: "a", refreshToken: "b", authFlowId: flow.id, ...extra });
  assert.throws(() => save({ expectedConnectionId: "another" }), { code: "TRACKER_CONNECTION_STALE" });
  assert.equal(repo.getTrackerAuthFlow(flow.id).status, "pending");
  for (const status of ["expired", "denied", "completed"]) {
    db.prepare("UPDATE tracker_auth_flows SET status=?").run(status);
    for (const late of ["pending", "expired", "completed"]) assert.equal(repo.markTrackerAuthFlow(flow.id, late), false);
    assert.equal(repo.getTrackerAuthFlow(flow.id).status, status);
    assert.throws(() => save(), { code: "TRACKER_AUTH_FLOW_CLOSED" });
  }
  assert.equal(repo.getTrackerConnection("trakt"), null);
});

test("a new tracker sign-in without a direction is refused before the tracker is contacted", async () => {
  db.prepare("DELETE FROM tracker_connections").run();
  let contacted = 0;
  globalThis.fetch = async () => { contacted += 1; return reply({}); };
  for (const provider of Object.keys(TRACKERS)) {
    for (const syncDirection of [undefined, "sideways"]) {
      const res = await call(`tracker-auth/${provider}/start`, "POST", 1, { ...TRACKERS[provider].start, syncDirection });
      assert.deepEqual([res.code, res.body.code], [400, "TRACKER_DIRECTION_REQUIRED"]);
    }
  }
  assert.equal(contacted, 0);
});
