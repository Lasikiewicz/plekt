import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

// Setup test fixes, step 1 (bugs 72, 74 and 87): opening, claiming and factory
// resetting, against real servers on throwaway data folders.

const root = path.resolve(import.meta.dirname, "..");
const FIXED_SECRET = "claim-reset-test-session-secret-32-chars";
const SESSION_COOKIE = /^\w+_session=/;
const running = new Set();
const dataDirs = [];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function newDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-claim-reset-"));
  dataDirs.push(dir);
  return dir;
}

async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
  running.delete(child);
}

async function start(dataDir, env = {}) {
  const port = await freePort();
  // Empty values keep a developer's own .env out of the test.
  const blank = Object.fromEntries([
    "ADMIN_USERNAME", "ADMIN_PASSWORD", "API_KEY", "WEBHOOK_SECRET", "SESSION_SECRET", "PLEKT_DEMO_MODE",
    "PLEX_SERVER_URL", "PLEX_TOKEN", "EMBY_SERVER_URL", "EMBY_API_KEY", "JELLYFIN_SERVER_URL", "JELLYFIN_API_KEY",
    "TMDB_API_KEY", "TVDB_API_KEY", "FANART_API_KEY", "OMDB_API_KEY", "YOUTUBE_API_KEY", "TRAKT_CLIENT_ID", "TRAKT_CLIENT_SECRET",
  ].map((key) => [key, ""]));
  const child = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: { ...process.env, ...blank, ROLE: "all", PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const deadline = Date.now() + 20_000;
  while (!output.includes("listening on") && child.exitCode === null && Date.now() < deadline) await delay(25);
  assert.ok(output.includes("listening on"), `server did not start:\n${output}`);
  const base = `http://127.0.0.1:${port}`;

  async function call(url, { body, cookie } = {}) {
    const response = await fetch(`${base}${url}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.getSetCookie().find((value) => SESSION_COOKIE.test(value)) || "";
    return { status: response.status, json: await response.json().catch(() => null), setCookie, cookie: setCookie.split(";")[0] };
  }
  return {
    base,
    call,
    stop: () => stop(child),
    claim: (username, password) => call("/api/auth/claim", { body: { username, password, confirmPassword: password } }),
    login: (username, password) => call("/api/login", { body: { username, password } }),
    status: async (cookie) => (await call("/api/auth/status", { cookie })).json,
    factoryReset: (cookie) => call("/api/wipe-data", { cookie, body: { scope: "factory", confirm: "DELETE" } }),
  };
}

test.after(async () => {
  for (const child of [...running]) await stop(child);
  for (const dir of dataDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

for (const [label, env] of [["generated", {}], ["fixed", { SESSION_SECRET: FIXED_SECRET }]]) {
  test(`factory reset, claim and sign in work without a restart and after one (${label} session secret)`, async () => {
    const dataDir = newDataDir();
    let app = await start(dataDir, env);
    assert.equal((await app.claim("first", "first-password")).status, 200);
    // A restart puts a fixed SESSION_SECRET back in use, as on a long-running install.
    await app.stop();
    app = await start(dataDir, env);

    const oldAdmin = (await app.login("first", "first-password")).cookie;
    assert.equal((await app.call("/api/users", { cookie: oldAdmin, body: { name: "bob", password: "bob-password" } })).status, 201);
    await delay(5);
    const oldBob = (await app.login("bob", "bob-password")).cookie;
    assert.equal((await app.status(oldAdmin)).authenticated, true);
    assert.equal((await app.status(oldBob)).authenticated, true);

    const reset = await app.factoryReset(oldAdmin);
    assert.equal(reset.status, 200);
    assert.match(reset.setCookie, /^\w+_session=;.*Expires=Thu, 01 Jan 1970/, "the reset response clears the cookie");

    const assertOldAccessEnded = async (when) => {
      assert.equal((await app.status(oldAdmin)).authenticated, false, `old administrator session ${when}`);
      assert.equal((await app.status(oldBob)).authenticated, false, `old added-user session ${when}`);
      assert.equal((await app.login("first", "first-password")).status, 401, `old password ${when}`);
    };
    await assertOldAccessEnded("after the reset");
    assert.equal((await app.status()).claimRequired, true);

    // The same name again, so only the cutoff can refuse the old session.
    const claimed = await app.claim("first", "second-password");
    assert.equal(claimed.status, 200);
    assert.equal((await app.status(claimed.cookie)).authenticated, true);
    const signedIn = await app.login("first", "second-password");
    assert.equal(signedIn.status, 200);
    assert.equal((await app.status(signedIn.cookie)).authenticated, true);
    await assertOldAccessEnded("after claiming again");

    await app.stop();
    app = await start(dataDir, env);
    await assertOldAccessEnded("after a restart");
    const again = await app.login("first", "second-password");
    assert.equal(again.status, 200);
    assert.equal((await app.status(again.cookie)).authenticated, true);
    const newBob = await app.login("bob", "bob-password");
    assert.equal((await app.status(newBob.cookie)).authenticated, true);
    await app.stop();
  });
}

// Item 91: the environment value replaces the rotated secret at startup, so only
// the stored cutoff keeps these sessions ended.
for (const [label, url, body, password] of [
  ["a password change", "/api/auth/credentials", { username: "first", currentPassword: "first-password", newPassword: "second-password" }, "second-password"],
  ["revoke all", "/api/auth/sessions/revoke-all", {}, "first-password"],
  ["the administrator's password in Settings > Users", "/api/users/password", { name: "first", current: "first-password", password: "second-password" }, "second-password"],
]) {
  test(`sessions ended by ${label} stay ended after a restart with a fixed session secret`, async () => {
    const dataDir = newDataDir();
    const env = { SESSION_SECRET: FIXED_SECRET };
    let app = await start(dataDir, env);
    const claimed = await app.claim("first", "first-password");
    assert.equal((await app.status(claimed.cookie)).authenticated, true, "the first claim signs in");
    await app.stop();
    app = await start(dataDir, env);

    const oldAdmin = (await app.login("first", "first-password")).cookie;
    assert.equal((await app.call("/api/users", { cookie: oldAdmin, body: { name: "bob", password: "bob-password" } })).status, 201);
    await delay(5);
    const oldBob = (await app.login("bob", "bob-password")).cookie;
    assert.equal((await app.status(oldBob)).authenticated, true);

    const changed = await app.call(url, { cookie: oldAdmin, body });
    assert.equal(changed.status, 200);
    assert.equal((await app.status(changed.cookie)).authenticated, true, "the caller's fresh cookie works at once");

    const check = async (when) => {
      assert.equal((await app.status(oldAdmin)).authenticated, false, `old administrator session ${when}`);
      assert.equal((await app.status(oldBob)).authenticated, false, `old added-user session ${when}`);
      const fresh = await app.login("first", password);
      assert.equal((await app.status(fresh.cookie)).authenticated, true, `new sign-in ${when}`);
    };
    await check("before the restart");
    await app.stop();
    app = await start(dataDir, env);
    await check("after the restart");
    await app.stop();
  });
}

test("with ADMIN_PASSWORD set, a factory reset leads to sign-in with that password and no claim screen", async () => {
  const app = await start(newDataDir(), { ADMIN_USERNAME: "owner", ADMIN_PASSWORD: "env-password" });
  const first = await app.login("owner", "env-password");
  const changed = await app.call("/api/auth/credentials", {
    cookie: first.cookie,
    body: { username: "owner", currentPassword: "env-password", newPassword: "changed-in-app" },
  });
  assert.equal(changed.status, 200);
  assert.equal((await app.factoryReset(changed.cookie)).status, 200);
  assert.equal((await app.status()).claimRequired, false);
  assert.equal((await app.login("owner", "changed-in-app")).status, 401);
  const signedIn = await app.login("owner", "env-password");
  assert.equal(signedIn.status, 200);
  assert.equal((await app.status(signedIn.cookie)).authenticated, true);
  await app.stop();
});

test("only a server in demo mode marks index.html as the demo", async () => {
  const routes = ["/", "/index.html", "/index", "/movies", "/settings/media-servers"];
  for (const [mode, expected] of [["1", true], ["", false]]) {
    const app = await start(newDataDir(), { PLEKT_DEMO_MODE: mode });
    for (const route of routes) {
      const response = await fetch(`${app.base}${route}`);
      const html = await response.text();
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get("content-type"), /text\/html/, route);
      assert.equal(response.headers.get("cache-control"), "no-cache", route);
      assert.match(html, /<title>Plekt<\/title>/, route);
      assert.equal(/<html[^>]* data-plekt-demo="1"/.test(html), expected, `${route} with demo mode "${mode}"`);
    }
    await app.stop();
  }
});
