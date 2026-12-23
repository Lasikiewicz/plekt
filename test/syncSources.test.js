// Get watched from servers: which servers a manual check reads (server/src/utils/syncSources.js,
// scheduled.js) and how its output reaches the page (routes/sessionSync.js).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-sources-");
const { db } = await import("../server/src/db.js");
const { loadMediaConfig, saveMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { recordUpNextProviderFeed, listActiveUpNextProviderItems } = await import("../server/src/utils/upNextRepository.js");
const { createSourceReport, listSyncSources, parseExcludedSources } = await import("../server/src/utils/syncSources.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { createResponseCompression } = await import("../server/src/utils/httpPerformance.js");
const { handleCronSync, handleCronSyncServers } = await import("../server/src/routes/sessionSync.js");
const { claimNextBackgroundJob, finishBackgroundJob, appendBackgroundJobLog } = await import("../server/src/utils/backgroundJobs.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { claimSchedulerLease } = await import("../server/src/utils/schedulerLease.js");

const quiet = () => {};
const movie = (id, played) => ({
  Id: id, Type: "Movie", Name: "Arrival", ProductionYear: 2016, ProviderIds: { Tmdb: "329865", Imdb: "tt2543164" },
  RunTimeTicks: 69_600_000_000, UserData: { Played: played, PlayCount: played ? 1 : 0, PlaybackPositionTicks: 0, ...(played ? { LastPlayedDate: new Date(Date.now() - 3_600_000).toISOString() } : {}) },
});

let ids;
test.before(async () => {
  await saveMediaConfig({ features: {} });
  const device = getOrCreateAuthDevice("emby");
  ids = ["a", "b"].map((key) => saveMediaConnection({
    provider: "emby", baseUrl: `http://emby-${key}.test`, serverId: `emby-${key}`, serverName: `Emby ${key.toUpperCase()}`,
    authDeviceId: device.id, remoteUserId: `user-${key}`, remoteUsername: "Anna", authKind: "emby_user",
    credential: `token-${key}`, isPrimary: key === "a",
  }).id);
  for (const [index, id] of ids.entries()) {
    await saveConnectionLibraryMonitoring(id, {
      serverId: `emby-${"ab"[index]}`, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }], revision: 1,
    });
  }
});

// Emby A holds the movie unwatched, Emby B has played it.
function stubEmby(t, { failB = false } = {}) {
  const calls = [];
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input?.url || input));
    const method = String(init.method || "GET").toUpperCase();
    calls.push({ host: url.hostname, method, path: url.pathname, query: url.search });
    if (failB && url.hostname === "emby-b.test") return Response.json({}, { status: 503 });
    if (method !== "GET") return Response.json({});
    if (url.pathname.endsWith("/Ancestors")) return Response.json([{ Id: "1", Type: "CollectionFolder" }]);
    if (/\/Items\/movie-/.test(url.pathname)) return Response.json(movie(url.pathname.split("/").pop(), url.hostname === "emby-b.test"));
    if (/Resume$|NextUp$/.test(url.pathname)) return Response.json({ Items: [], TotalRecordCount: 0 });
    if (/\/Items$/.test(url.pathname)) {
      if (/IsResumable/.test(url.search)) return Response.json({ Items: [], TotalRecordCount: 0 });
      const played = url.hostname === "emby-b.test";
      const wantsPlayed = /IsPlayed(=true|%2C|&|$)/i.test(url.search);
      const items = wantsPlayed && !played ? [] : [movie(`movie-${played ? "b" : "a"}`, played)];
      return Response.json({ Items: items, TotalRecordCount: items.length });
    }
    return Response.json({ Items: [], TotalRecordCount: 0 });
  };
  return calls;
}
const readsHistory = (calls, host) => calls.some((call) => call.host === host && call.method === "GET" && /Resume$|NextUp$/.test(call.path));

test("a switched-off server is not read, still receives the play, and is read by the next automatic check", async (t) => {
  const [a, b] = ids;
  recordUpNextProviderFeed("emby", "resume", [movie("movie-a", false)], { triggerAutoSync: false });
  const feed = JSON.stringify(listActiveUpNextProviderItems());
  const calls = stubEmby(t);

  const result = await runScheduledSync(quiet, { forceCatchup: true, excludedConnectionIds: [a] });
  assert.deepEqual(result.servers, [{ connectionId: b, found: 1, resumed: 0, error: "" }]);
  assert.equal(readsHistory(calls, "emby-a.test"), false);
  assert.equal(readsHistory(calls, "emby-b.test"), true);
  assert.ok(calls.some((call) => call.host === "emby-a.test" && call.method === "POST" && /PlayedItems/.test(call.path)), "Emby A is still marked watched");
  assert.equal(JSON.stringify(listActiveUpNextProviderItems()), feed, "the stored Up Next feed keeps the skipped server's items");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM up_next_removal_snapshots WHERE connection_id = ?").get(a).n, 0);

  calls.length = 0;
  const tick = await runScheduledSync(quiet);
  assert.equal(readsHistory(calls, "emby-a.test"), true, "the automatic check is not postponed");
  assert.equal("servers" in tick, false);
  calls.length = 0;
  await runScheduledSync(quiet);
  assert.equal(readsHistory(calls, "emby-a.test"), false, "the automatic interval then applies as before");
});

test("two servers of one app report their own result, and a failure stays with its server", async (t) => {
  stubEmby(t, { failB: true });
  const { servers } = await runScheduledSync(quiet, { forceCatchup: true });
  assert.deepEqual(servers.map((server) => server.connectionId), ids);
  assert.equal(servers[0].error, "");
  assert.match(servers[1].error, /503/);
});

test("the server list explains roles and refuses exclusions that do not match", async () => {
  const config = await loadMediaConfig();
  const sources = listSyncSources(config);
  assert.deepEqual(sources.map(({ connectionId, reason, note }) => [connectionId, reason, note]), ids.map((id) => [id, "", ""]));
  assert.match(sources[0].label, /Emby · Emby A · Anna/);

  const receiver = structuredClone(config);
  receiver.connections[ids[0]].sync = { preset: "destination_only" };
  const [first] = listSyncSources(receiver);
  assert.equal(first.reason, "", "it is still read");
  assert.match(first.note, /keeps plays in Plekt only/);

  assert.deepEqual(parseExcludedSources([ids[0], ids[0]], sources), { excludedConnectionIds: [ids[0]] });
  assert.match(parseExcludedSources(["gone"], sources).error, /servers have changed/);
  assert.match(parseExcludedSources("x", sources).error, /must be a list/);
  assert.match(parseExcludedSources(ids, sources).error, /Switch on/);
});

test("a report ignores servers that were not read and keeps the first error", () => {
  const report = createSourceReport([{ connectionId: "x" }]);
  report.found("other", 1);
  report.found("x", 2);
  report.found("x", undefined);
  report.error("x", new Error("first"));
  report.error("x", new Error("second"));
  assert.deepEqual(report.list(), [{ connectionId: "x", found: 2, resumed: 0, error: "first" }]);
});

test("each output line reaches the browser while the check is still running", async (t) => {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 100 }));
  app.use(createResponseCompression());
  app.use(express.raw({ type: () => true }));
  app.use((req, _res, next) => { req.cookies = { [sessionCookieName()]: signSession("rootadmin") }; next(); });
  app.post("/claim", handleAuthClaim);
  app.post("/api/cron-sync", handleCronSync);
  app.get("/api/cron-sync/servers", handleCronSyncServers);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "Accept-Encoding": "gzip", "Sec-Fetch-Site": "same-origin", Origin: base }, body: JSON.stringify(body) });
  assert.equal((await post("/claim", { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" })).status, 200);

  const refused = await post("/api/cron-sync", { excludedConnectionIds: ["gone"] });
  assert.equal(refused.status, 400);
  assert.equal((await (await fetch(`${base}/api/cron-sync/servers`)).json()).servers.length, 2);

  db.prepare("DELETE FROM background_jobs").run();
  const lease = claimSchedulerLease({ holderId: "test", role: "all" });
  const response = await post("/api/cron-sync", { excludedConnectionIds: [ids[0]] });
  assert.equal(response.headers.get("content-encoding"), null);
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /queued/, "the first line arrives before the job has even started");

  const job = claimNextBackgroundJob({ holderId: "test", generation: lease.generation });
  assert.deepEqual(job.payload, { forceCatchup: true, excludedConnectionIds: [ids[0]] });
  appendBackgroundJobLog(job.id, "Cron Sync started...");
  assert.match(new TextDecoder().decode((await reader.read()).value), /started/);
  finishBackgroundJob({ id: job.id, holderId: "test", generation: lease.generation, result: { servers: [] } });
  assert.match(new TextDecoder().decode((await reader.read()).value), /RESULT: /);
});
