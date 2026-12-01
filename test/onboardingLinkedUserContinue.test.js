// A user added from Settings > Users > Add from server has their own data
// directory whose onboarding state is never claimed (runState "not_started").
// Continue on Import & sync posts startInitialSync, which used to answer 409
// for that state; the wizard then stayed on the step with no visible error.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-onboarding-linked-continue-");

const { runAsAdmin, runWithUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { handleSetupStep } = await import("../server/src/routes/onboarding.js");
const { getOnboardingState, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { readInitialSync } = await import("../server/src/utils/initialSyncStore.js");

const HOST = "localhost:5055";

function makeReq({ method = "POST", body = null, cookies = {} } = {}) {
  const headers = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin" };
  return { method, headers, query: {}, body: body ? Buffer.from(JSON.stringify(body)) : null, cookies, get(name) { return headers[String(name).toLowerCase()]; } };
}

function makeRes() {
  return {
    statusCode: 200, headers: {}, body: null,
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

const elyssa = () => ({ name: "elyssa", role: "user", dataDir: tenantDataDir("elyssa", dataDir) });

async function postStep(body, cookies) {
  const res = makeRes();
  await runWithUserContext(elyssa(), () => handleSetupStep(makeReq({ body, cookies }), res));
  return res;
}

let supervisedCookies;
let userCookies;

test.before(async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  assert.equal(addUserAccount({ dataDir, name: "elyssa", password: "ElyssaPassword123!" }).status, 201);
  const fresh = runWithUserContext(elyssa(), () => getOnboardingState());
  assert.equal(fresh.runState, "not_started", "a new user's onboarding state is never claimed");
  assert.equal(fresh.accountClaimed, false);
  // The administrator's Open view of the user, and the user's own sign-in.
  supervisedCookies = { [sessionCookieName()]: signSession("rootadmin", { activeUser: "elyssa" }) };
  userCookies = { [sessionCookieName()]: signSession("elyssa", { role: "user", activeUser: "elyssa" }) };
});

for (const [label, cookies] of [["administrator's Open view", () => supervisedCookies], ["user's own sign-in", () => userCookies]]) {
  test(`Continue on Import & sync succeeds for a non-admin user (${label})`, async () => {
    runWithUserContext(elyssa(), () => saveOnboardingState({ currentStep: "imports", runState: "not_started", accountClaimed: false }));

    const res = await postStep({ startInitialSync: true }, cookies());
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    // A user's wizard is not eligible for the first-run outward sync, so
    // nothing is armed in their data or the administrator's.
    assert.equal(runWithUserContext(elyssa(), () => readInitialSync()), null);
    assert.equal(runAsAdmin(() => readInitialSync()), null);
  });
}

test("Continue's initial-sync request is still refused once setup is finished or off the step", async () => {
  runWithUserContext(elyssa(), () => saveOnboardingState({ currentStep: "imports", runState: "completed" }));
  assert.equal((await postStep({ startInitialSync: true }, supervisedCookies)).statusCode, 409);
  runWithUserContext(elyssa(), () => saveOnboardingState({ currentStep: "options", runState: "not_started" }));
  assert.equal((await postStep({ startInitialSync: true }, supervisedCookies)).statusCode, 409);
});
