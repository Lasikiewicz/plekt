// Run the real wizard stages against an isolated SQLite database and a loopback Emby fixture.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const scenario = process.argv[2] || "baseline";
assert.ok(["baseline", "slow", "interrupted", "resumed"].includes(scenario), `Unknown scenario: ${scenario}`);
const slowMs = scenario === "baseline" ? 0 : 80;
const watchedAt = "2024-05-05T10:00:00.000Z";
const resumeTicks = 36 * 60 * 10_000_000;
const libraryId = "movies";
const catalog = new Map(["fast", "slow"].map((user) => [user, Array.from({ length: 523 }, (_, index) => {
  const id = index + 1;
  const played = id <= 520 || id === (user === "fast" ? 523 : 521);
  return { Id: String(id), Type: "Movie", Name: `Fixture Movie ${id}`, ProviderIds: { Tmdb: String(id) },
    PremiereDate: "2020-02-10T10:00:00.000Z", RunTimeTicks: 72_000_000_000,
    UserData: { Played: played, LastPlayedDate: played ? watchedAt : null, PlaybackPositionTicks: user === "slow" && id === 523 ? resumeTicks : 0 } };
})]));

const requests = [];
const writes = [];
const unexpected = [];
const logs = [];
let drops = 0;
let stopping = false;

function json(response, value, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function respond(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  const [, users, user, resource, itemId] = url.pathname.split("/");
  const items = catalog.get(user);
  const item = itemId && items?.find(({ Id }) => Id === itemId);
  const valid = users === "Users" && items;
  if (valid && resource === "Items" && request.method === "GET" && !itemId) {
    const start = Number(url.searchParams.get("StartIndex") || 0);
    const limit = Number(url.searchParams.get("Limit"));
    const feed = url.searchParams.get("Filters");
    assert.equal(url.searchParams.get("ParentId"), libraryId);
    assert.ok(["IsPlayed", "IsUnplayed"].includes(feed));
    requests.push({ user, kind: limit === 1 ? "fingerprint" : "page", feed, start });
    if (user === "slow" && slowMs) await delay(slowMs);
    if (["interrupted", "resumed"].includes(scenario) && !drops && user === "slow" && feed === "IsPlayed" && start === 500) {
      drops++;
      stopping = scenario === "resumed";
      response.destroy();
      return;
    }
    const filtered = items.filter((entry) => entry.UserData.Played === (feed === "IsPlayed"));
    json(response, { Items: filtered.slice(start, start + limit), TotalRecordCount: filtered.length, StartIndex: start });
  } else if (valid && resource === "Items" && item && request.method === "GET") {
    requests.push({ user, kind: "item", itemId });
    if (user === "slow" && slowMs) await delay(slowMs);
    json(response, item);
  } else if (valid && resource === "PlayedItems" && item && request.method === "POST") {
    requests.push({ user, kind: "write", itemId });
    if (user === "slow" && slowMs) await delay(slowMs);
    writes.push({ user, itemId, date: url.searchParams.get("DatePlayed") });
    item.UserData = { ...item.UserData, Played: true, PlaybackPositionTicks: 0 };
    json(response, item.UserData);
  } else if (users === "Items" && user && resource === "Ancestors" && request.method === "GET" && catalog.has(url.searchParams.get("userId"))) {
    const ancestorUser = url.searchParams.get("userId");
    requests.push({ user: ancestorUser, kind: "ancestors", itemId: user });
    if (ancestorUser === "slow" && slowMs) await delay(slowMs);
    json(response, [{ Id: libraryId, Name: "Movies", Type: "CollectionFolder", CollectionType: "movies" }]);
  } else {
    unexpected.push(`${request.method} ${url.pathname}`);
    json(response, {}, 404);
  }
}

const dataDir = mkdtempSync(path.join(os.tmpdir(), "plekt-full-sync-benchmark-"));
process.env.DATA_DIR = dataDir;
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
const server = createServer((request, response) => {
  respond(request, response).catch((error) => {
    unexpected.push(error.message);
    if (!response.destroyed) response.destroy();
  });
});
const originalFetch = globalThis.fetch;
let db;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (input, options) => {
    const url = new URL(input?.url || input);
    if (url.origin !== baseUrl) throw new Error("The benchmark only permits requests to its loopback provider");
    return originalFetch(input, options);
  };
  ({ db } = await import("../server/src/db.js"));
  const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
  const { saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  const { insertWatchRecordSync, mediaToWatchRecord, upsertPlaystateForMediaSync } = await import("../server/src/utils/dataRepo.js");
  const store = await import("../server/src/utils/syncWizardStore.js");
  const { runWizardStage, approveWizardPreview, completeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");
  const { createWizardDeps } = await import("../server/src/utils/syncWizardRuntime.js");
  const device = getOrCreateAuthDevice("emby");
  const servers = [...catalog.keys()].map((user) => {
    const { id } = saveMediaConnection({ provider: "emby", baseUrl, serverId: user, serverName: user,
      authDeviceId: device.id, remoteUserId: user, authKind: "emby_user", credential: "fixture-key" });
    saveConnectionLibraryMonitoring(id, { serverId: user, selectedIds: [libraryId] });
    return { connectionId: id, libraryIds: [libraryId] };
  });
  const seeds = [...Array.from({ length: 519 }, (_, index) => index + 2), 523];
  db.transaction(() => {
    for (const id of seeds) {
      const media = { title: `Fixture Movie ${id}`, type: "movie", ids: { tmdb: String(id) }, isValid: true, source: "manual" };
      insertWatchRecordSync(mediaToWatchRecord({ ...media, watched_at: watchedAt }, "manual"), { skipInvalidate: true });
      upsertPlaystateForMediaSync(media, "watched", watchedAt, { skipInvalidate: true });
    }
  })();

  const run = store.createWizardRun({ scope: { servers } });
  const stages = {};
  async function measure(label, stage, mode) {
    const start = performance.now();
    const first = requests.length;
    const deps = await createWizardDeps({ stage, logger: (message) => logs.push(message), overrides: { isCancelled: () => stopping } });
    const result = await runWizardStage({ runId: run.id, stage, mode }, deps);
    const byKind = {};
    for (const { kind } of requests.slice(first)) byKind[kind] = (byKind[kind] || 0) + 1;
    stages[label] = { ms: Math.round(performance.now() - start), requests: byKind };
    return result;
  }

  assert.ok(store.setWizardStage(run.id, "scan", "queued"));
  let scan = await measure("scan", "scan");
  if (scenario === "resumed") {
    assert.equal(scan.status, "cancelled");
    const slow = servers[1].connectionId;
    assert.equal(store.loadScanPages(run.id, slow, libraryId).size, 1);
    stopping = false;
    scan = await measure("scanResume", "scan");
  }
  assert.equal(scan.status, "done", logs.join("\n"));
  assert.equal(scan.included.length, 2, JSON.stringify(scan));
  const watchedPages = (connection) => requests.filter(({ user, kind, feed }) => user === connection && kind === "page" && feed === "IsPlayed").map(({ start }) => start);
  assert.deepEqual(watchedPages("fast"), [0, 500], "the healthy connection kept its completed scan");
  const slowPlayedPages = watchedPages("slow");
  const expectedPages = { interrupted: [0, 500, 0, 500], resumed: [0, 500, 500] };
  assert.deepEqual(slowPlayedPages, expectedPages[scenario] || [0, 500]);
  assert.equal(drops, expectedPages[scenario] ? 1 : 0);
  assert.ok(store.setWizardStage(run.id, "pull_in", "queued"));
  const pull = await measure("pullPreview", "pull_in");
  assert.equal(pull.status, "preview_ready");
  assert.equal(store.getPreview(pull.previewId).summary.imports, 2);
  approveWizardPreview(run.id, pull.previewId);
  const imported = await measure("pullApply", "pull_in", "apply");
  assert.deepEqual([imported.status, imported.succeeded], ["done", 2]);
  assert.deepEqual(db.prepare("SELECT tmdb_id, watched_at FROM watch_history WHERE tmdb_id IN ('1', '521') ORDER BY tmdb_id").all(), [
    { tmdb_id: "1", watched_at: watchedAt }, { tmdb_id: "521", watched_at: watchedAt },
  ]);

  assert.ok(store.setWizardStage(run.id, "review", "awaiting_approval"));
  await measure("pushPreview", "review", "prepare");
  const push = store.getCurrentPreview(run.id, "push_out");
  assert.ok(push);
  assert.equal(writes.length, 0, "scan and previews must not write to the provider");
  const planned = store.listActionsByStatus(push.id, "pending");
  assert.deepEqual(planned.map(({ payload }) => payload.itemId).sort(), ["521", "523"]);
  const approved = planned.find(({ payload }) => payload.itemId === "521");
  approveWizardPreview(run.id, push.id, { actionIds: [approved.id] });
  assert.ok(store.setWizardStage(run.id, "push_out", "queued"));
  const pushed = await measure("pushApply", "push_out", "apply");
  assert.deepEqual([pushed.status, pushed.succeeded, pushed.failed], ["done", 1, 0],
    JSON.stringify({ unexpected, failed: store.listActionsByStatus(push.id, "failed").map(({ error }) => error) }));
  assert.deepEqual(writes, [{ user: "fast", itemId: "521", date: "20240505100000" }]);
  assert.equal(catalog.get("slow").at(-1).UserData.PlaybackPositionTicks, resumeTicks);
  assert.equal(completeWizardRun(run.id).stage, "completed");
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ scenario, slowMs, items: 1046, stages, drops, slowPlayedPages, imports: imported.succeeded, writes: writes.length, preservedResumeMinutes: 36 }, null, 2));
} finally {
  globalThis.fetch = originalFetch;
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  db?.close();
  assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()));
  rmSync(dataDir, { recursive: true, force: true });
}
