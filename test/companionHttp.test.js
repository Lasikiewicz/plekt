import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";

// The Companion routes through the real server: both routing layers, cookies,
// the cross-site check, body limits, other users, and what reaches the logs.
const root = path.resolve(import.meta.dirname, "..");
const ADMIN = { username: "admin", password: "admin-password-123" };
const API_KEY = "companion-test-api-key-32-characters";
const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnop";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(t, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-companion-http-"));
  const port = await freePort();
  let output = "";
  const child = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: {
      ...process.env, ROLE: "web", PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, PLEKT_TEST_MODE: "1", PLEKT_DEMO_MODE: "",
      API_KEY, WEBHOOK_SECRET: "companion-test-webhook-secret-32-ok", SESSION_SECRET: "companion-test-session-secret-32-ok",
      ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password,
      PLEX_ENABLED: "false", EMBY_ENABLED: "false", JELLYFIN_ENABLED: "false", TMDB_API_KEY: "", TVDB_API_KEY: "", FANART_API_KEY: "", OMDB_API_KEY: "", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null) { child.kill("SIGTERM"); await Promise.race([exited, delay(3000).then(() => child.kill())]); }
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows may still hold the file */ }
  });
  const deadline = Date.now() + 20_000;
  while (!output.includes("listening on") && Date.now() < deadline && child.exitCode === null) await delay(25);
  assert.ok(output.includes("listening on"), `server did not start:\n${output}`);
  const base = `http://127.0.0.1:${port}`;
  const request = async (route, { method = "GET", body, headers = {}, raw } = {}) => {
    const response = await fetch(`${base}${route}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body: json, code: json?.code, headers: response.headers };
  };
  const signIn = async ({ username, password }) => {
    const response = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    assert.equal(response.status, 200);
    return response.headers.getSetCookie()[0].split(";")[0];
  };
  return { base, dataDir, request, signIn, get output() { return output; } };
}

const ROUTES = [["GET", "status"], ["POST", "watches"], ["POST", "first-sync"]];
const bearer = (token, extra = {}) => ({ authorization: `Bearer ${token}`, ...extra });

test("Companion routes on a running server", async (t) => {
  const app = await startServer(t);
  const admin = { cookie: await app.signIn(ADMIN) };
  const own = (extra) => ({ origin: app.base, ...extra });
  const manage = (action, name = "mia", extra = {}) => app.request("/api/users/manage", { method: "POST", headers: own(admin), body: { action, name, ...extra } });
  const addMia = async () => {
    const added = await app.request("/api/users", { method: "POST", headers: own(admin), body: { name: "mia", password: "mia-password-123" } });
    assert.equal(added.status, 201, JSON.stringify(added.body));
  };
  await addMia();
  let mia = { cookie: await app.signIn({ username: "mia", password: "mia-password-123" }) };

  const create = async (headers, label) => {
    const created = await app.request("/api/companion-tokens", { method: "POST", headers: own(headers), body: { label } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  };
  const adminToken = (await create(admin, "Admin Chrome")).token;
  const miaCreated = await create(mia, "Mia Firefox");
  let miaToken = miaCreated.token;

  const status = (prefix, headers) => app.request(`${prefix}/api/companion/status`, { headers });
  const historyId = async (prefix, token) => (await status(prefix, bearer(token))).body.historyId;
  const envelope = async (prefix, token, extra) => ({ contract: 1, historyId: await historyId(prefix, token), service: "netflix", profile: { id: "P1" }, client: { version: "0.1.0" }, ...extra });
  const item = (id) => ({ kind: "movie", contentType: "main", serviceItemId: id, title: "Film", watchedAt: Date.now() + 1000, progress: 97 });

  await t.test("each user lists and revokes only their own browsers from the normal path", async () => {
    const labels = async (headers) => (await app.request("/api/companion-tokens", { headers })).body.browsers.map((row) => row.label);
    assert.deepEqual(await labels(admin), ["Admin Chrome"]);
    assert.deepEqual(await labels(mia), ["Mia Firefox"]);
    const stolen = await app.request(`/api/companion-tokens/${miaCreated.browser.id}`, { method: "DELETE", headers: own(admin) });
    assert.equal(stolen.status, 404);
    assert.equal((await app.request("/api/companion-tokens")).status, 401);
    assert.equal((await app.request("/u/mia/api/companion-tokens", { headers: mia })).body.browsers.length, 1);
    assert.equal((await app.request("/u/admin/api/companion-tokens", { headers: mia })).status, 401);
  });

  await t.test("the token alone decides who a request belongs to, whatever cookie comes with it", async () => {
    const adminHistory = await historyId("", adminToken);
    const miaHistory = await historyId("/u/mia", miaToken);
    assert.notEqual(adminHistory, miaHistory);
    // Failed sign-ins from one address slow down after ten, so this whole test makes nine.
    for (const [index, cookie] of [undefined, admin.cookie, mia.cookie, `${admin.cookie.split("=")[0]}=broken`].entries()) {
      const extra = cookie ? { cookie } : {};
      assert.equal((await status("", bearer(adminToken, extra))).body.historyId, adminHistory);
      assert.equal((await status("/u/mia", bearer(miaToken, extra))).body.historyId, miaHistory);
      const [method, route] = ROUTES[index % ROUTES.length];
      assert.equal((await app.request(`/api/companion/${route}`, { method, headers: extra, body: method === "POST" ? {} : undefined })).status, 401, "a cookie alone is refused");
    }
  });

  await t.test("another user's token and other kinds of key are refused", async () => {
    const refusals = [["", bearer(miaToken, mia)], ["/u/mia", bearer(adminToken, admin)]];
    for (const [prefix, headers] of refusals) assert.equal((await status(prefix, headers)).status, 401);
    assert.equal((await status("", { "x-api-key": API_KEY })).status, 401);
    assert.equal((await status("", bearer(API_KEY))).status, 401);
    assert.equal((await status("", bearer(adminToken))).status, 200, "a good token still works after many refusals");
    assert.equal((await app.request("/api/history", { headers: bearer(adminToken) })).status, 401, "a Companion token opens nothing else");
    assert.equal((await app.request("/api/companion-tokens", { headers: bearer(adminToken) })).status, 401);
  });

  await t.test("an extension origin works on the Companion routes and is still refused everywhere else", async () => {
    const skip = await envelope("", adminToken, { action: "skip" });
    for (const site of [undefined, "none", "same-origin", "cross-site"]) {
      const headers = bearer(adminToken, { origin: EXTENSION_ORIGIN, ...(site ? { "sec-fetch-site": site } : {}) });
      assert.equal((await app.request("/api/companion/first-sync", { method: "POST", headers, body: skip })).status, 200);
      assert.equal((await status("", headers)).status, 200);
    }
    for (const [method, route] of [["POST", "/api/companion-tokens"], ["DELETE", `/api/companion-tokens/${miaCreated.browser.id}`], ["POST", "/api/companion/other"], ["POST", "/api/companion/status/"], ["POST", "/api/config"], ["POST", "/api/auth/sessions/revoke-all"], ["POST", "/u/mia/api/companion-tokens"]]) {
      const answer = await app.request(route, { method, headers: { ...admin, origin: EXTENSION_ORIGIN }, body: method === "POST" ? { label: "x" } : undefined });
      assert.equal(answer.code, "ORIGIN_REJECTED", `${method} ${route}`);
    }
  });

  await t.test("OPTIONS is refused with no cross-origin permission", async () => {
    for (const prefix of ["", "/u/mia"]) {
      const answer = await app.request(`${prefix}/api/companion/watches`, { method: "OPTIONS", headers: { origin: EXTENSION_ORIGIN, "access-control-request-method": "POST" } });
      assert.equal(answer.status, 405);
      assert.equal(answer.headers.get("access-control-allow-origin"), null);
    }
  });

  await t.test("the 256 KB limit applies to both paths and only to Companion", async () => {
    const big = JSON.stringify({ pad: "x".repeat(257 * 1024) });
    for (const [route, token] of [["/api/companion/watches", adminToken], ["/u/mia/api/companion/watches", miaToken], ["/u/mia/api/companion%2Fwatches", miaToken]]) {
      const answer = await app.request(route, { method: "POST", headers: bearer(token), raw: big });
      assert.deepEqual([answer.status, answer.code], [413, "COMPANION_TOO_LARGE"], route);
    }
    assert.equal((await app.request("/api/companion-tokens", { method: "POST", headers: own(admin), raw: big })).status, 400, "other routes keep their own limit");
  });

  await t.test("the review page needs a sign-in, refuses tokens and other sites, and follows the user", async () => {
    const review = "/api/companion-review";
    assert.equal((await app.request(review)).status, 401);
    assert.equal((await app.request(review, { headers: bearer(adminToken) })).status, 401);
    for (const headers of [admin, mia]) assert.equal((await app.request(review, { headers })).status, 200);
    const { ok, progress } = (await app.request(`${review}?progress=1`, { headers: mia })).body;
    assert.deepEqual([ok, progress.imports, progress.pending], [true, [], []]);
    assert.equal((await app.request("/u/admin/api/companion-review", { headers: mia })).status, 401);
    for (const action of ["approve", "dismiss", "match"]) {
      const body = { ids: [], items: [] };
      assert.equal((await app.request(`${review}/${action}`, { method: "POST", headers: { origin: EXTENSION_ORIGIN, ...admin }, body })).status, 403, action);
      assert.equal((await app.request(`${review}/${action}`, { method: "POST", headers: own(mia), body })).status, 400, action);
    }
    assert.equal((await app.request(`${review}/show?tmdbId=x`, { headers: mia })).status, 400);
    assert.equal((await app.request(`${review}/other`, { headers: admin })).status, 404);
  });

  await t.test("identical uploads at once store one item, only for that user", async () => {
    await app.request("/u/mia/api/companion/first-sync", { method: "POST", headers: bearer(miaToken), body: await envelope("/u/mia", miaToken, { action: "skip" }) });
    const body = await envelope("/u/mia", miaToken, { items: [item("1")] });
    const answers = await Promise.all(Array.from({ length: 6 }, () => app.request("/u/mia/api/companion/watches", { method: "POST", headers: bearer(miaToken, admin), body })));
    assert.deepEqual(answers.map((answer) => answer.body.results[0].result).sort(), ["accepted", "duplicate", "duplicate", "duplicate", "duplicate", "duplicate"]);
    const stored = async (headers) => (await app.request("/api/companion-tokens", { headers })).body.services.reduce((sum, row) => sum + row.added + row.already + row.checking + row.waiting, 0);
    assert.deepEqual([await stored(mia), await stored(admin)], [1, 0]);
  });

  await t.test("signing out every session leaves tokens working", async () => {
    const answer = await app.request("/api/auth/sessions/revoke-all", { method: "POST", headers: own(mia) });
    assert.equal(answer.status, 200);
    assert.equal((await app.request("/api/companion-tokens", { headers: mia })).status, 401);
    assert.equal((await status("/u/mia", bearer(miaToken))).status, 200);
    mia = { cookie: await app.signIn({ username: "mia", password: "mia-password-123" }) };
  });

  await t.test("a promoted administrator can sign out only their own sessions", async () => {
    assert.equal((await manage("make-admin")).status, 200);
    await delay(5);
    const promoted = { cookie: await app.signIn({ username: "mia", password: "mia-password-123" }) };
    const answer = await app.request("/api/auth/sessions/revoke-all", { method: "POST", headers: own(promoted) });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal((await app.request("/api/auth/status", { headers: promoted })).body.authenticated, false);
    assert.equal((await app.request("/api/auth/status", { headers: admin })).body.authenticated, true);
    assert.equal((await manage("remove-admin")).status, 200);
  });

  await t.test("stopped, disabled and unknown users give one answer, with or without a cookie", async () => {
    const states = [["stop", "start"], ["disable", "enable"], [null, null]];
    for (const [off, on] of states) {
      if (off) assert.equal((await manage(off)).status, 200);
      const answers = [];
      for (const extra of [{}, admin, mia]) {
        for (const [method, route] of ROUTES) {
          const answer = await app.request(`/u/${off ? "mia" : "nobody"}/api/companion/${route}`, { method, headers: bearer(miaToken, extra), body: method === "POST" ? {} : undefined });
          answers.push(JSON.stringify([answer.status, answer.body]));
        }
      }
      assert.deepEqual([...new Set(answers)], [JSON.stringify([404, { error: "Unknown user", code: "TENANT_NOT_FOUND" }])], off || "unknown");
      if (off === "stop") assert.equal((await app.request("/u/mia/api/history", { headers: admin })).code, "INSTANCE_STOPPED", "other routes still tell the administrator");
      if (on) assert.equal((await manage(on)).status, 200);
    }
    assert.equal((await status("/u/mia", bearer(miaToken))).status, 200);
  });

  await t.test("a user removed with their data kept and added again does not accept the old token", async () => {
    const removed = await manage("remove");
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.warning, undefined);
    assert.equal((await status("/u/mia", bearer(miaToken))).status, 404);
    await addMia();
    assert.equal((await status("/u/mia", bearer(miaToken))).status, 401);
    mia = { cookie: await app.signIn({ username: "mia", password: "mia-password-123" }) };
    const card = (await app.request("/api/companion-tokens", { headers: mia })).body;
    assert.deepEqual(card.browsers, []);
    assert.equal(card.services.length, 1, "their kept data is back");
    miaToken = (await create(mia, "Mia again")).token;
    assert.equal((await status("/u/mia", bearer(miaToken))).status, 200);
  });

  await t.test("no token reaches the console, any file or any database in the data folder", async () => {
    await app.request(`/api/companion/status?token=${adminToken}`, { headers: bearer(adminToken) });
    for (const file of fs.readdirSync(app.dataDir, { recursive: true })) {
      if (/\.db$/.test(String(file))) new Database(path.join(app.dataDir, String(file))).pragma("wal_checkpoint(FULL)");
    }
    const secrets = [adminToken, miaToken, miaCreated.token];
    assert.ok(secrets.every((secret) => !app.output.includes(secret)));
    let checked = 0;
    for (const file of fs.readdirSync(app.dataDir, { recursive: true })) {
      const full = path.join(app.dataDir, String(file));
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full);
      checked += 1;
      for (const secret of secrets) assert.ok(!content.includes(secret), `${file} holds a token`);
    }
    assert.ok(checked > 3);
  });
});

test("the public demo refuses every Companion call", async (t) => {
  const app = await startServer(t, { PLEKT_DEMO_MODE: "1" });
  for (const prefix of ["", "/u/mia"]) {
    for (const [method, route] of [...ROUTES, ["OPTIONS", "watches"]]) {
      const answer = await app.request(`${prefix}/api/companion/${route}`, { method, headers: bearer("plkc_x"), body: method === "POST" ? {} : undefined });
      assert.deepEqual([answer.status, answer.code], [403, "DEMO_DISABLED"], `${method} ${prefix} ${route}`);
    }
  }
  assert.equal((await app.request("/api/companion-tokens")).code, "DEMO_DISABLED");
});

test("an install that is not claimed yet refuses every Companion call", async (t) => {
  const app = await startServer(t, { ADMIN_USERNAME: "", ADMIN_PASSWORD: "" });
  for (const cookie of [{}, { cookie: "plembfin_session=x" }]) {
    for (const [method, route] of ROUTES) {
      const answer = await app.request(`/api/companion/${route}`, { method, headers: bearer("plkc_x", cookie), body: method === "POST" ? {} : undefined });
      assert.deepEqual([answer.status, answer.code], [403, "CLAIM_REQUIRED"]);
    }
  }
});
