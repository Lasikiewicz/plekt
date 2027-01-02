// A restored watch is not sent to a server that was connected after the backup was made (bug 210).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-restored-sends-");

const { db } = await import("../server/src/db.js");
const { FULL_BACKUPS_DIR } = await import("../server/src/paths.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { exportCollectionPage, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { writeEncryptedPlektBackup } = await import("../server/src/utils/plektBackups.js");
const { runPlektRestore } = await import("../server/src/utils/plektRestore.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");

test.after(() => db.close());

const server = (provider, connectionId) => ({
  provider, connectionId, serverId: `server-${connectionId}`, serverName: connectionId, userId: "user",
  baseUrl: `http://${connectionId}.invalid:8096`, apiKey: "key", status: "connected", sync: { preset: "bidirectional" },
});
const config = (suffix) => ({ connections: {
  [`jf-${suffix}`]: server("jellyfin", `jf-${suffix}`), [`em-${suffix}`]: server("emby", `em-${suffix}`),
} });
const line = (target, connectionId, status = "success", detail = "200 OK") => ({ target, connectionId, serverId: `server-${connectionId}`, serverName: connectionId, status, detail });

let next = 0;
function addRow(title, { status = "success", targets = [], ...record } = {}) {
  const telemetry = serializeDispatchTelemetry({ origin: record.source || "manual", action: record.sync_action || "watched", status, targets });
  next += 1;
  return repo.insertWatchRecordSync({
    title, media_type: "movie", tmdb_id: `restored-${next}`, source: "manual", watched_at: `2026-01-${String(next).padStart(2, "0")}T00:00:00.000Z`,
    sync_dispatch_telemetry: telemetry.text, sync_dispatch_json: telemetry.json, ...record,
  }).id;
}

/** Runs one sweep with every server offline and returns, per row id, the connections it tried. */
async function sweep(suffix) {
  await repo.invalidateHistoryDerivedCaches("restored sends test");
  const tried = new Set();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline"); };
  try {
    await syncPendingManualDispatches(config(suffix), { get: async () => null, put: async () => {}, delete: async () => {} },
      (text) => { const id = /retrying\/dispatching sync for .* \(([^)]+)\)\.\.\.$/.exec(text)?.[1]; if (id) tried.add(id); });
  } finally { globalThis.fetch = realFetch; }
  return Object.fromEntries([...tried].map((id) => [id, parseDispatchTelemetry(db.prepare("SELECT * FROM watch_history WHERE id=?").get(id)).targets
    .filter((entry) => entry.connectionId.endsWith(`-${suffix}`)).map((entry) => entry.connectionId).sort()]));
}

async function restoreFull() {
  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const filePath = path.join(FULL_BACKUPS_DIR, `plekt-backup-restored-${next}.encrypted.json`);
  writeEncryptedPlektBackup(filePath, "a long enough passphrase");
  const job = await runPlektRestore({ filePath, passphrase: "a long enough passphrase" });
  assert.equal(job.status, "complete", job.error);
}

function restoreInBrowser() {
  const documents = exportCollectionPage("watchHistory", { limit: 250 }).documents;
  assert.ok(documents.length);
  importCollectionBatch("watchHistory", documents, { reset: true, portable: true });
}

for (const [name, restore] of [["full", restoreFull], ["browser", restoreInBrowser]]) {
  test(`a ${name} restore sends finished watches to no newly connected server, and keeps every other send`, async () => {
    db.prepare("DELETE FROM watch_history").run();
    db.prepare("DELETE FROM playstate").run();
    const delivered = [line("jellyfin", "jf-old"), line("emby", "em-old")];
    const finished = [
      addRow("Delivered", { targets: delivered }),
      addRow("Delivered unwatch", { sync_action: "unwatched", targets: delivered }),
      addRow("Came from the old Jellyfin", { source: "jellyfin", source_connection_id: "jf-old", targets: [line("emby", "em-old")] }),
      addRow("Old text only", { sync_dispatch_telemetry: "Origin: manual\nDispatch status: success\nTarget jellyfin [Home] status: success\nTarget emby [Home] status: success", sync_dispatch_json: null }),
      addRow("Never sent, no details", { status: "success" }),
      addRow("Missing on the old server", { status: "partial", targets: [line("jellyfin", "jf-old", "not_found"), line("emby", "em-old")] }),
      addRow("One of two old servers failed", { status: "partial", targets: [...delivered, line("jellyfin", "jf-old-2", "error", "500")] }),
    ];
    const pending = addRow("Waiting everywhere", { status: "pending" });
    const halfPending = addRow("Waiting for Emby", { status: "pending", targets: [line("jellyfin", "jf-old"), line("emby", "em-old", "pending", "")] });

    await restore();
    const local = addRow("Watched after the restore", { status: "pending" });
    const unwatched = addRow("Unwatched after the restore", { status: "pending", sync_action: "unwatched" });

    const sent = await sweep("new");
    for (const id of finished) assert.equal(sent[id], undefined, db.prepare("SELECT title FROM watch_history WHERE id=?").pluck().get(id));
    assert.deepEqual(sent, {
      [pending]: ["em-new", "jf-new"], [halfPending]: ["em-new"], [local]: ["em-new", "jf-new"], [unwatched]: ["em-new", "jf-new"],
    });
  });
}

test("the same servers after a restore keep retrying only what had failed on them", async () => {
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM playstate").run();
  addRow("Delivered", { targets: [line("jellyfin", "jf-old"), line("emby", "em-old")] });
  const failed = addRow("Failed on Emby", { status: "partial", targets: [line("jellyfin", "jf-old"), line("emby", "em-old", "error", "500")] });
  await restoreFull();
  const sent = await sweep("old");
  assert.deepEqual(Object.keys(sent), [failed]);
});

test("a restored watch that is marked again is sent like any other", async () => {
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM playstate").run();
  const id = addRow("Marked again", { targets: [line("jellyfin", "jf-old"), line("emby", "em-old")] });
  await restoreFull();
  await repo.updateWatchTelemetry(id, "Origin: manual\nDispatch status: pending");
  assert.deepEqual(await sweep("new"), { [id]: ["em-new", "jf-new"] });
});
