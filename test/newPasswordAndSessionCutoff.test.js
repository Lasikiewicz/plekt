import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

// Setup test fixes, step 1: the browser's demo check (72), the reset cutoff's
// edge cases (87) and the shared new-password check (82).

for (const key of ["ADMIN_USERNAME", "ADMIN_PASSWORD", "SESSION_SECRET"]) delete process.env[key];
const dataDir = makeTempDataDir("plekt-new-password-");
const configPath = path.join(dataDir, "config.json");
const appConfig = await import("../server/src/appConfig.js");
const auth = await import("../server/src/utils/auth.js");
const tenancy = await import("../server/src/utils/tenancy.js");
const { handleUserPassword, handleUsers } = await import("../server/src/routes/users.js");
const { isDemoMode } = await import("../public/modules/utils.js");

const BLANK = " ".repeat(8);
const GOOD = "good-password";

async function post(handler, body, cookie = "") {
  const res = { statusCode: 200, payload: null, cookieValue: "" };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = () => res;
  res.send = (text) => { res.payload = text ? JSON.parse(text) : null; return res; };
  res.cookie = (name, value) => { res.cookieValue = value; };
  await handler({
    method: "POST",
    cookies: { [auth.sessionCookieName()]: cookie },
    headers: {},
    get: () => undefined,
    body,
    resume() {},
    ip: "127.0.0.1",
  }, res);
  return res;
}

function atTime(now, run) {
  const realNow = Date.now;
  Date.now = () => now;
  try { return run(); } finally { Date.now = realNow; }
}

test("the browser is in demo mode only for the flag or the demo hostname, never for port 5057", () => {
  const originalWindow = globalThis.window;
  const inBrowser = (hostname, port, plektDemo) => {
    globalThis.window = { location: { hostname, port }, document: { documentElement: { dataset: plektDemo ? { plektDemo } : {} } } };
    return isDemoMode();
  };
  try {
    for (const hostname of ["localhost", "127.0.0.1", "::1", "192.168.1.20"]) assert.equal(inBrowser(hostname, "5057"), false, hostname);
    assert.equal(inBrowser("localhost", "5057", "1"), true);
    assert.equal(inBrowser("192.168.1.20", "5056", "1"), true);
    assert.equal(inBrowser("demo.plekt.net", ""), true);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test("no cutoff signs nobody out", () => {
  assert.equal("sessionsValidAfter" in JSON.parse(fs.readFileSync(configPath, "utf8")), false);
  assert.ok(auth.verifySession(atTime(Date.now() - 60_000, () => auth.signSession("admin"))));
});

test("a claim refuses a password of only spaces", async () => {
  const claim = (password) => post(auth.handleAuthClaim, { username: "owner", password, confirmPassword: password });
  const refused = await claim(BLANK);
  assert.equal(refused.statusCode, 400);
  assert.match(refused.payload.error, /only spaces/);
  assert.equal(appConfig.isClaimRequired(), true, "a refused password must not use up the claim");
  assert.equal((await claim("short")).payload.error, "Password must be at least 8 characters");
  assert.equal((await claim(GOOD)).statusCode, 200);
});

test("the administrator's new password cannot be only spaces, and empty still means no change", async () => {
  const cookie = () => auth.signSession("owner");
  const change = (newPassword) => post(auth.handleAuthCredentials, { username: "owner", currentPassword: GOOD, newPassword }, cookie());
  const refused = await change(BLANK);
  assert.equal(refused.statusCode, 400);
  assert.match(refused.payload.error, /only spaces/);
  assert.equal((await change("")).statusCode, 200);
  assert.equal(appConfig.verifyRootAdminPassword(GOOD), true);

  // Settings > Users sets the administrator's password on its own route.
  const fromUsers = await post(handleUserPassword, { name: "owner", current: GOOD, password: BLANK }, cookie());
  assert.equal(fromUsers.statusCode, 400);
  assert.equal(fromUsers.payload.code, "PASSWORD_BLANK");
  assert.equal(appConfig.verifyRootAdminPassword(GOOD), true);
});

test("an added user's password cannot be only spaces, but a user without a password still works", async () => {
  const cookie = () => auth.signSession("owner");
  const added = await post(handleUsers, { name: "alice", password: BLANK }, cookie());
  assert.equal(added.statusCode, 400);
  assert.equal(added.payload.code, "PASSWORD_BLANK");
  assert.equal(tenancy.addUserAccount({ name: "alice", password: GOOD }).status, 201);
  assert.equal(tenancy.addUserAccount({ name: "carol", withoutPassword: true }).status, 201);

  const reset = await post(handleUserPassword, { name: "alice", password: BLANK }, cookie());
  assert.equal(reset.statusCode, 400);
  assert.equal(reset.payload.code, "PASSWORD_BLANK");

  await new Promise((resolve) => setTimeout(resolve, 5));
  const aliceCookie = auth.signSession("alice", { role: "user" });
  // As server.js does it: the request runs in the signed-in user's own context.
  const { runWithUserContext } = await import("../server/src/utils/userContext.js");
  const own = await runWithUserContext(tenancy.resolveActiveTenant("alice"), () =>
    post(auth.handleAuthCredentials, { currentPassword: GOOD, newPassword: BLANK }, aliceCookie));
  assert.equal(own.statusCode, 400);
  assert.match(own.payload.error, /only spaces/);
});

test("an existing password of only spaces still signs in", async () => {
  appConfig.updateAdminCredentials({ username: "owner", password: BLANK });
  assert.equal((await post(auth.handleLogin, { username: "owner", password: BLANK })).statusCode, 200);
});

test("signing in within the same millisecond as a reset works, and older sessions end", () => {
  process.env.SESSION_SECRET = "session-cutoff-test-secret-32-characters";
  try {
    const now = Date.now();
    atTime(now, () => {
      appConfig.resetAdminAccount();
      const between = auth.signSession("admin");
      const betweenAlice = auth.signSession("alice", { role: "user" });
      assert.ok(auth.verifySession(between), "administrator sign-in right after the reset");
      assert.ok(auth.verifySession(betweenAlice), "added-user sign-in right after the reset");
      appConfig.resetAdminAccount();
      assert.equal(auth.verifySession(between), null, "a second reset ends it too");
      assert.equal(auth.verifySession(betweenAlice), null);
      assert.ok(auth.verifySession(auth.signSession("admin")));
    });
    assert.ok(JSON.parse(fs.readFileSync(configPath, "utf8")).sessionsValidAfter > now);
  } finally {
    delete process.env.SESSION_SECRET;
  }
});
