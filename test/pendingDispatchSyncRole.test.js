// The retry queue only waits for servers whose sync role receives the state.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-dispatch-role-");

const repo = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");

const { serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");

const jellyfin = (connectionId, preset) => ({
  provider: "jellyfin", connectionId, serverId: `server-${connectionId}`, serverName: connectionId, userId: "user",
  baseUrl: `http://${connectionId}.invalid:8096`, apiKey: "key", status: "connected", sync: { preset },
});

test("a delivered play is not retried for a server that does not receive watches", async () => {
  // Delivered to jf-a. There is no line for jf-b, as when the dispatcher skipped it for its role.
  const sent = serializeDispatchTelemetry({
    origin: "plex", action: "watched", status: "success",
    targets: [{ target: "jellyfin", connectionId: "jf-a", serverId: "server-jf-a", serverName: "jf-a", status: "success", detail: "200 OK" }],
  });
  const row = repo.insertWatchRecordSync({
    title: "Role Retry", media_type: "movie", tmdb_id: "role-retry-1", source: "plex", watched_at: "2026-01-01T00:00:00.000Z",
    sync_dispatch_telemetry: sent.text, sync_dispatch_json: sent.json,
  });
  await repo.invalidateHistoryDerivedCaches("role retry test");
  const run = async (preset) => {
    const logs = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("offline"); };
    try {
      await syncPendingManualDispatches({ connections: { "jf-a": jellyfin("jf-a", "bidirectional"), "jf-b": jellyfin("jf-b", preset) } },
        { get: async () => null, put: async () => {}, delete: async () => {} }, (line) => logs.push(line));
    } finally { globalThis.fetch = realFetch; }
    return logs.some((line) => line.includes(`(${row.id})`));
  };
  assert.equal(await run("source_only"), false, "send only");
  assert.equal(await run("monitor"), false, "monitor only");
  assert.equal(await run("bidirectional"), true, "a server that receives still gets the retry");
});
