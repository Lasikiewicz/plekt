// A batch of manual marks reaches each named server once: the pending sweep must not send it again (bug 211).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-manual-once-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { loadMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { invalidateHistoryDerivedCaches } = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { handleManualWatch } = await import("../server/src/routes/manualWatches.js");

test.after(() => db.close());

const MOVIES = [1, 2, 3].map((n) => ({ media_type: "movie", title: `Marked Film ${n}`, tmdb_id: String(9100 + n), watched_at: `2026-08-1${n}T12:00:00.000Z` }));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const connections = {};
for (const provider of ["jellyfin", "emby"]) {
  connections[provider] = saveMediaConnection({
    provider, authDeviceId: getOrCreateAuthDevice(provider, { deviceName: "Manual once test" }).id, baseUrl: `http://${provider}.test:8096`, serverId: `server-${provider}`, serverName: `Home ${provider}`,
    remoteUserId: "user", remoteUsername: "viewer", authKind: `${provider}_user`, credential: "key", status: "connected", isPrimary: true,
  }).id;
  saveConnectionLibraryMonitoring(connections[provider], {
    serverId: `server-${provider}`, serverName: `Home ${provider}`, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Films", type: "movie" }],
  });
}

/** Jellyfin and Emby holding every film. Counts the watched marks per server and film. */
function stubServers({ onMark = async () => {}, failing = new Set() } = {}) {
  const marks = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const provider = url.hostname.split(".")[0];
    if (!connections[provider]) return json({}, 404);
    const item = (movie) => ({ Id: `item-${movie.tmdb_id}`, Type: "Movie", Name: movie.title, ProviderIds: { Tmdb: movie.tmdb_id }, UserData: { Played: false, PlaybackPositionTicks: 0, PlayCount: 0 } });
    const marked = /PlayedItems\/item-(\d+)/.exec(url.pathname)?.[1];
    if (marked) {
      marks[`${provider} ${marked}`] = (marks[`${provider} ${marked}`] || 0) + 1;
      await onMark();
      return failing.has(provider) ? json({}, 500) : json({ Played: true });
    }
    if (/Ancestors/.test(url.pathname)) return json([{ Id: "1", Type: "CollectionFolder" }]);
    if (/VirtualFolders|Views/.test(url.pathname)) return json({ Items: [{ Id: "1", Name: "Films", CollectionType: "movies" }], TotalRecordCount: 1 });
    const one = /\/Items\/item-(\d+)/.exec(url.pathname)?.[1];
    if (one) return json(item(MOVIES.find((movie) => movie.tmdb_id === one)));
    const items = MOVIES.map(item);
    return json({ Items: items, TotalRecordCount: items.length });
  };
  return { marks, restore: () => { globalThis.fetch = real; } };
}

async function mark(records) {
  const headers = { "x-api-key": AUTH.apiKey };
  let body = null;
  await handleManualWatch(
    { method: "POST", body: { records }, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "" },
    { status() { return this; }, set() { return this; }, send(text) { body = JSON.parse(text); return this; } },
  );
  return body;
}

async function sweep() {
  await invalidateHistoryDerivedCaches("manual once test");
  await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), () => {});
}

const clear = () => { for (const table of ["watch_history", "playstate"]) db.prepare(`DELETE FROM ${table}`).run(); };
const once = (movies, providers = ["jellyfin", "emby"]) => Object.fromEntries(providers.flatMap((provider) => movies.map((movie) => [`${provider} ${movie.tmdb_id}`, 1])));

for (const count of [3, 1]) {
  test(`${count} manual mark(s) are not sent again by the next sweep`, async () => {
    clear();
    const movies = MOVIES.slice(0, count);
    const servers = stubServers();
    try {
      const body = await mark(movies);
      assert.equal(body.propagated, count, JSON.stringify(body));
      assert.deepEqual(servers.marks, once(movies));
      await sweep();
      assert.deepEqual(servers.marks, once(movies), "the sweep sends nothing again");
    } finally { servers.restore(); }
    const row = db.prepare("SELECT * FROM watch_history LIMIT 1").get();
    assert.deepEqual(parseDispatchTelemetry(row).targets.map((entry) => entry.connectionId).sort(), Object.values(connections).sort());
    assert.match(row.sync_dispatch_telemetry, /Jellyfin \[Home jellyfin\] status: success/);
  });
}

test("a sweep that runs while the batch is still being sent leaves it alone", async () => {
  clear();
  let swept = null;
  // The first mark is held until the sweep ends. The limit is for a sweep that sends the same title and waits for it.
  const servers = stubServers({ onMark: async () => {
    if (swept) return;
    swept = sweep();
    await Promise.race([swept, new Promise((resolve) => setTimeout(resolve, 2000))]);
  } });
  try {
    await mark(MOVIES);
    await swept;
    assert.deepEqual(servers.marks, once(MOVIES));
  } finally { servers.restore(); }
});

test("only the server that failed is tried again", async () => {
  clear();
  const failing = new Set(["emby"]);
  const servers = stubServers({ failing });
  try {
    await mark(MOVIES.slice(0, 2));
    const before = { ...servers.marks };
    failing.clear();
    await sweep();
    for (const movie of MOVIES.slice(0, 2)) {
      assert.equal(servers.marks[`jellyfin ${movie.tmdb_id}`], 1);
      assert.equal(servers.marks[`emby ${movie.tmdb_id}`], before[`emby ${movie.tmdb_id}`] + 1);
    }
  } finally { servers.restore(); }
});
