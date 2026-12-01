// "Add users from your server" step 4: /api/auth/status tells a signed-in user
// whether they still need Webhooks (a personal Emby/Jellyfin connection to a
// server that isn't the administrator's), as a boolean only.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-own-webhook-");

const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, handleAuthStatus, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");

const HOST = "localhost:5055";
__setOutboundDnsLookupForTest(async () => { throw new Error("no dns in tests"); });
test.after(() => __setOutboundDnsLookupForTest(null));

function makeReq({ method = "GET", body = null, cookies = {} } = {}) {
  const headers = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin" };
  return { method, headers, query: {}, body: body ? Buffer.from(JSON.stringify(body)) : null, cookies, get(name) { return headers[String(name).toLowerCase()]; } };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
    cookie() { return this; },
    getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = typeof payload === "string" ? JSON.parse(payload) : payload; return this; },
    end() { return this; },
  };
}

const tenant = (name) => ({ name, role: "user", dataDir: tenantDataDir(name, dataDir) });
const userCookies = (name) => ({ [sessionCookieName()]: signSession(name, { role: "user", activeUser: name }) });

async function status(name, cookies = userCookies(name), context = tenant(name)) {
  const res = makeRes();
  await runWithUserContext(context, () => handleAuthStatus(makeReq({ cookies }), res));
  assert.equal(res.statusCode, 200);
  return res.body;
}

test.before(async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  for (const name of ["linked", "sameserver", "ownserver"]) addUserAccount({ dataDir, name, password: "UserPassword123!" });
  await runAsAdmin(() => saveMediaConfig({ emby: { baseUrl: "https://emby.example.test", apiKey: "ADMIN-EMBY-KEY", userId: "admin", authMode: "manual" } }));
  await runWithUserContext(tenant("sameserver"), () => saveMediaConfig({ emby: { baseUrl: "https://emby.example.test/", apiKey: "OWN-KEY", userId: "u1", authMode: "manual" } }));
  await runWithUserContext(tenant("ownserver"), () => saveMediaConfig({ jellyfin: { baseUrl: "https://my-jellyfin.example.test", apiKey: "OWN-JF-KEY", userId: "u2", authMode: "manual" } }));
});

test("needsOwnWebhook is true only for a personal connection to a server that isn't the administrator's", async () => {
  assert.equal((await status("linked")).needsOwnWebhook, false);
  assert.equal((await status("sameserver")).needsOwnWebhook, false);
  const own = await status("ownserver");
  assert.equal(own.needsOwnWebhook, true);
  assert.equal(own.role, "user");
  const text = JSON.stringify(own);
  assert.ok(!/example\.test|KEY/.test(text), "status never carries a server URL or key");
});

test("needsOwnWebhook stays false for administrators, including the Open view of a user", async () => {
  const adminCookies = { [sessionCookieName()]: signSession("rootadmin") };
  const res = makeRes();
  await runAsAdmin(() => handleAuthStatus(makeReq({ cookies: adminCookies }), res));
  assert.equal(res.body.needsOwnWebhook, false);
  const openView = { [sessionCookieName()]: signSession("rootadmin", { activeUser: "ownserver" }) };
  const viewed = await status("ownserver", openView);
  assert.equal(viewed.supervisedView, true);
  assert.equal(viewed.needsOwnWebhook, false);
});
