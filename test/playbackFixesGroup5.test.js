import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-playback-g5-");

const { db, adminDb, bumpDataVersion } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handlePlaybackProgressWatch } = await import("../server/src/routes/progressSync.js");
const { handleLiveUpdates } = await import("../server/src/routes/liveUpdates.js");
const { handleConfig } = await import("../server/src/routes/admin.js");
const { handleWebhookTest } = await import("../server/src/routes/webhookTest.js");
const {
  captureWebhookTestMark,
  resetWebhookTestForTests,
  startWebhookTest,
} = await import("../server/src/utils/webhookTest.js");
const { buildWebhookPortFindings, readJellyfinWebhookDestinations } = await import("../server/src/utils/webhookPortCheck.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveMediaConfig, loadMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { signSession, sessionCookieName } = await import("../server/src/utils/auth.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function jsonRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: "",
    status(code) { this.statusCode = code; return this; },
    set(headers) { Object.assign(this.headers, headers); return this; },
    setHeader(name, value) { this.headers[name] = value; return this; },
    send(body) { this.body = typeof body === "string" ? body : JSON.stringify(body); return this; },
    json(body) { return this.send(body); },
    end(body) { if (body) this.send(body); return this; },
  };
  return res;
}

function apiReq({ method = "GET", body = null, cookies = {}, headers = {} } = {}) {
  const hdrs = { "x-api-key": AUTH.apiKey, ...headers };
  return {
    method,
    body,
    cookies,
    headers: hdrs,
    query: {},
    ip: "127.0.0.1",
    socket: {},
    get(name) { return hdrs[String(name).toLowerCase()] || hdrs[name] || ""; },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function requestUrl(input) {
  return String(input?.url || input);
}

async function callConfig(tuning) {
  const req = apiReq({ method: "POST", body: { tuning } });
  const res = jsonRes();
  try {
    await handleConfig(req, res);
  } catch (error) {
    return { status: Number(error.status) || 500, body: { error: error.message } };
  }
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
}

function ssePair({ cookies = {}, headers = {} } = {}) {
  const req = new http.IncomingMessage(null);
  req.method = "GET";
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.cookies = cookies;
  req.get = (name) => req.headers[name.toLowerCase()] || "";
  const chunks = [];
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const res = {
    statusCode: 200,
    writableEnded: false,
    destroyed: false,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    flushHeaders() {},
    write(chunk) { chunks.push(chunk); return true; },
    end(chunk) {
      if (chunk) chunks.push(chunk);
      this.writableEnded = true;
      resolveClosed();
      return this;
    },
    once() {},
  };
  req.once = () => {};
  req.on = () => {};
  return { req, res, closed, output: () => chunks.join("") };
}

beforeEach(() => {
  resetWebhookTestForTests();
});

test("item 48: webhook test unmark and timeout check the connection that was tested", async (t) => {
  const device = getOrCreateAuthDevice("jellyfin", { deviceName: "JF G5" });
  const connA = saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-a.g5.test", serverId: "jf-a", serverName: "JF A",
    authDeviceId: device.id, remoteUserId: "user-a", remoteUsername: "owner", authKind: "jellyfin_user",
    credential: "key-a", isPrimary: true,
  });
  const connB = saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-b.g5.test", serverId: "jf-b", serverName: "JF B",
    authDeviceId: device.id, remoteUserId: "user-b", remoteUsername: "owner", authKind: "jellyfin_user",
    credential: "key-b", isPrimary: false,
  });
  saveConnectionLibraryMonitoring(connA.id, {
    serverId: "jf-a", selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }], revision: 1,
  });
  saveConnectionLibraryMonitoring(connB.id, {
    serverId: "jf-b", selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }], revision: 1,
  });

  const hits = [];
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    hits.push({ url, method: String(init.method || input?.method || "GET").toUpperCase() });
    if (url.includes("/Ancestors")) {
      return jsonResponse([{ Id: "1", Type: "CollectionFolder" }]);
    }
    if (url.includes("/Items/m21")) {
      return jsonResponse({ Id: "m21", Type: "Movie", Name: "Film B" });
    }
    if (url.includes("/Users/") && url.includes("/Items")) {
      const marked = url.includes("jf-b.g5.test");
      return jsonResponse({
        Items: marked ? [{
          Id: "m21", Name: "Film B", Type: "Movie",
          UserData: { Played: true, LastPlayedDate: new Date().toISOString() },
        }] : [],
        TotalRecordCount: marked ? 1 : 0,
      });
    }
    return jsonResponse({});
  };

  startWebhookTest("jellyfin");
  captureWebhookTestMark({
    source: "jellyfin", event: "UserDataSaved", phase: "completed", playedFlagOnly: true,
    itemId: "m21", title: "Film B", type: "movie", connectionId: connB.id, serverId: "jf-b",
  });

  const unmarkRes = jsonRes();
  await handleWebhookTest(apiReq({ method: "POST", body: {} }), unmarkRes, "webhook-test/unmark");
  assert.equal(unmarkRes.statusCode, 200);
  const unmarkHits = hits.filter((hit) => hit.method === "DELETE" && hit.url.includes("/PlayedItems/"));
  assert.equal(unmarkHits.length, 1);
  assert.match(unmarkHits[0].url, /jf-b\.g5\.test/);
  assert.doesNotMatch(unmarkHits[0].url, /jf-a\.g5\.test/);
  assert.ok(connA.id);

  resetWebhookTestForTests();
  hits.length = 0;
  const startedAt = Date.now() - 6 * 60 * 1000;
  startWebhookTest("jellyfin", startedAt, { connectionId: connB.id, serverId: "jf-b" });
  const statusRes = jsonRes();
  await handleWebhookTest(apiReq({ method: "GET" }), statusRes, "webhook-test/status");
  assert.equal(statusRes.statusCode, 200);
  const status = JSON.parse(statusRes.body);
  assert.equal(status.status, "timeout");
  assert.equal(status.embyCheck?.checked, true);
  assert.equal(status.embyCheck?.marked, true);
  assert.ok(hits.some((hit) => hit.url.includes("jf-b.g5.test")));
  assert.ok(!hits.some((hit) => hit.url.includes("jf-a.g5.test") && hit.url.includes("/Items")));
});

test("item 49: live-updates SSE closes after session sign-out and stops delivering events", async () => {
  const token = signSession("admin");
  const { req, res, closed, output } = ssePair({ cookies: { [sessionCookieName()]: token } });
  await handleLiveUpdates(req, res);
  assert.equal(res.statusCode, 200);
  assert.match(output(), /"type":"ready"/);

  adminDb.prepare("INSERT OR IGNORE INTO revoked_sessions (token_hash, expires_at) VALUES (?, ?)").run(
    crypto.createHash("sha256").update(token).digest("hex"),
    Date.now() + 60_000,
  );
  bumpDataVersion();
  let timer;
  try {
    await Promise.race([
      closed,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("SSE did not close after sign-out")), 4000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }

  const after = output();
  assert.equal(res.writableEnded, true);
  const eventsAfterReady = after.split("data: ").slice(2).join("data: ");
  assert.equal(eventsAfterReady.includes("history-version"), false);
});

test("item 62: concurrent playback-progress watch requests serialize per media_key", async () => {
  const mediaKey = "movie:tmdb:g5-concurrent";
  db.prepare(`
    INSERT INTO playback_progress (media_key, title, media_type, source, tmdb_id, position_ms, duration_ms, progress, updated_at)
    VALUES (?, 'Concurrent Film', 'movie', 'jellyfin', '9001', 120000, 600000, 0.2, ?)
  `).run(mediaKey, Date.now());

  const sendWatch = async () => {
    const res = jsonRes();
    await handlePlaybackProgressWatch(apiReq({ method: "POST", body: { media_key: mediaKey } }), res);
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
  };

  const [first, second] = await Promise.all([sendWatch(), sendWatch()]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 404]);
  const rows = db.prepare("SELECT id FROM watch_history WHERE title = 'Concurrent Film' AND sync_action = 'watched'").all();
  assert.equal(rows.length, 1);
});

test("item 64: webhook port check reads every enabled Jellyfin connection", async (t) => {
  const device = getOrCreateAuthDevice("jellyfin", { deviceName: "JF Ports" });
  saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-port-a.g5.test", serverId: "port-a", serverName: "Port A",
    authDeviceId: device.id, remoteUserId: "user-a", remoteUsername: "owner", authKind: "jellyfin_user",
    credential: "key-a", isPrimary: true,
  });
  saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jf-port-b.g5.test", serverId: "port-b", serverName: "Port B",
    authDeviceId: device.id, remoteUserId: "user-b", remoteUsername: "owner", authKind: "jellyfin_user",
    credential: "key-b", isPrimary: false,
  });

  const asked = [];
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async (input) => {
    const url = requestUrl(input);
    asked.push(url);
    if (url.endsWith("/Plugins")) {
      return jsonResponse([{ Name: "Webhook", Id: "plug-1" }]);
    }
    if (url.includes("/Plugins/plug-1/Configuration")) {
      const port = url.includes("jf-port-b") ? 5055 : 5056;
      return jsonResponse({
        GenericOptions: [{ EnableWebhook: true, WebhookName: "Plekt", WebhookUri: `http://plekt.local:${port}/api/webhook?token=x` }],
      });
    }
    return jsonResponse({}, 404);
  };

  const destinations = await readJellyfinWebhookDestinations();
  assert.ok(asked.some((url) => url.includes("jf-port-a.g5.test")));
  assert.ok(asked.some((url) => url.includes("jf-port-b.g5.test")));
  assert.ok(destinations.some((entry) => String(entry.uri).includes(":5055/")));
});

test("item 65: webhook port findings ignore destinations that do not target Plekt", () => {
  const findings = buildWebhookPortFindings({
    publishedPort: 5056,
    jellyfinDestinations: [
      { name: "Home Assistant", uri: "http://homeassistant.local:8123/api/webhook/abc123" },
      { name: "Plekt", uri: "http://plekt.local:5055/api/webhook?token=secret" },
    ],
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "wrong_port");
  assert.equal(findings[0].webhookPort, 5055);
  assert.match(findings[0].message, /Plekt/);
  assert.doesNotMatch(findings[0].message, /Home Assistant/);
});

test("item 66: invalid tuning types are rejected with HTTP 400", async () => {
  await saveMediaConfig({ tuning: { watchedThresholdPercent: 80 } });
  for (const value of ["abc", [95], true]) {
    const result = await callConfig({ watchedThresholdPercent: value });
    assert.equal(result.status, 400, `expected 400 for ${JSON.stringify(value)}`);
  }
  const still = await loadMediaConfig();
  assert.equal(still.tuning.watchedThresholdPercent, 80);
  const range = await callConfig({ watchedThresholdPercent: 500 });
  assert.equal(range.status, 400);
});

test("item 67: Now Playing header padding does not collapse the title at 390px", () => {
  const css = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
  const rule = "html:root #nowPlayingGrid .live-now-card:has(.stream-indicator:not(.is-paused)) .now-card-header";
  assert.match(css, new RegExp(rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const mediaMatches = [...css.matchAll(/@media\s*\(max-width:\s*420px\)\s*\{/g)];
  let narrowPadding = null;
  for (const m of mediaMatches) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < css.length && depth > 0; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
    }
    const block = css.slice(m.index, i);
    const pad = block.match(/now-card-header\s*\{[^}]*padding-right:\s*([^;]+);/);
    if (pad) narrowPadding = pad[1].trim();
  }
  assert.ok(narrowPadding, "expected a @media (max-width: 420px) override setting .now-card-header padding-right");
  assert.notEqual(narrowPadding, "9rem");
  const rem = narrowPadding.match(/^([\d.]+)rem$/);
  if (rem) assert.ok(Number(rem[1]) < 4, `narrow padding-right ${narrowPadding} is still too large`);
});
