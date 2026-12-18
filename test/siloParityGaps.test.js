// Silo step 6 parity gaps: deleted-watch suppression, the pending-dispatch
// retry sweep, Sync Attention repair, restore replay, and the Silo
// target lines in the match report and the outstanding sync-job filter.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-parity-");

const repo = await import("../server/src/utils/dataRepo.js");
const runtime = await import("../server/src/utils/configStore.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { getActiveTargetDescriptors } = await import("../server/src/utils/syncDispatchQueue.js");
const { buildSyncAttentionItems } = await import("../server/src/utils/syncAttention.js");
const { handleSyncAttention } = await import("../server/src/routes/syncAttention.js");
const { restoreOutcomeIsExpectedSkip, restoreTargetConfigured } = await import("../server/src/routes/backups.js");
const { siloKeptNewerState } = await import("../server/src/utils/syncConnectionRouting.js");
const { buildSyncMatchReport } = await import("../server/src/utils/syncMatchReport.js");

const siloConnection = (writebackConfigured, extra = {}) => ({
  provider: "silo", connectionId: "silo-a", baseUrl: "http://silo.invalid:8090", userId: "profile", profileId: "profile",
  serverId: "silo-server", serverName: "Silo", status: "connected", writebackConfigured, ...extra,
});

test("the retry sweep sends a failed Silo line again but never a row that has no Silo line", async () => {
  const { db } = await import("../server/src/db.js");
  const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
  const telemetry = (siloLine) => ["Origin: plex", "Dispatch status: partial", "Target emby status: success", siloLine].filter(Boolean).join("\n");
  const failed = repo.insertWatchRecordSync({ title: "Silo Retry Failed", media_type: "movie", tmdb_id: "silo-retry-1", source: "plex", watched_at: "2026-01-01T00:00:00.000Z", sync_dispatch_telemetry: telemetry("Target silo status: error - Silo writeback failed") });
  const noLine = repo.insertWatchRecordSync({ title: "Silo Retry Older", media_type: "movie", tmdb_id: "silo-retry-2", source: "plex", watched_at: "2026-01-02T00:00:00.000Z", sync_dispatch_telemetry: telemetry("") });
  await repo.invalidateHistoryDerivedCaches("silo retry test");
  const logs = [];
  const config = { connections: { "silo-a": siloConnection(true) } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline"); };
  try { await syncPendingManualDispatches(config, { get: async () => null, put: async () => {}, delete: async () => {} }, (line) => logs.push(line)); } finally { globalThis.fetch = realFetch; }
  const retried = (id) => logs.some((line) => line.includes(`(${id})`));
  assert.equal(retried(failed.id), true, logs.join("\n"));
  assert.equal(retried(noLine.id), false, logs.join("\n"));
  db.prepare("DELETE FROM watch_history WHERE id IN (?, ?)").run(failed.id, noLine.id);
  await repo.invalidateHistoryDerivedCaches("silo retry test cleanup");
});

test("deleting a Silo-sourced watch records a suppression so Silo cannot import it again", async () => {
  const watchedAt = "2026-11-02T20:15:00.000Z";
  const saved = await repo.insertWatchRecord({
    title: "Silo Parity Movie", media_type: "movie", tmdb_id: "silo-parity-1", watched_at: watchedAt, source: "silo",
    watch_provenance: JSON.stringify({ version: 1, source: "silo", item_id: "silo-content-1" }),
  });
  const media = { source: "silo", title: "Silo Parity Movie", type: "movie", itemId: "silo-content-1", ids: { tmdb: "silo-parity-1" } };
  assert.equal(repo.isDeletedWatchSuppressed(media, watchedAt), false);
  assert.equal((await repo.deleteWatchDate(saved.id)).ok, true);
  assert.equal(repo.isDeletedWatchSuppressed(media, watchedAt), true, "the Silo item id is tombstoned");
  assert.equal(repo.isDeletedWatchSuppressed({ ...media, itemId: undefined }, watchedAt), true, "the media key is tombstoned too");
  assert.equal(repo.isDeletedWatchSuppressed(media, "2026-11-03T20:15:00.000Z"), false, "a later play is not suppressed");
});

test("the retry sweep retries Silo only when its Watch Sync writeback is set up", () => {
  const ready = getActiveTargetDescriptors({ connections: { "silo-a": siloConnection(true) } });
  assert.deepEqual(ready.map((desc) => [desc.target, desc.connectionId]), [["silo", "silo-a"]]);
  assert.deepEqual(getActiveTargetDescriptors({ connections: { "silo-a": siloConnection(false) } }), []);
  assert.deepEqual(getActiveTargetDescriptors({ connections: { "silo-a": siloConnection(true, { disabled: true }) } }), []);
});

const siloRestoreIssue = {
  key: "restore-target:silo:movie:silo-parity-2:x:x",
  provider: "silo", target: "silo",
  sourceMediaKey: "movie:tmdb:silo-parity-2",
  sourceTitle: "Silo Restore Movie", title: "Silo Restore Movie", type: "movie",
  reason: "Silo writeback failed",
};
const restoreResult = (runId) => ({
  success: false, runId, finishedAt: Date.now(),
  error: "1 restored item projection still need attention on silo.",
  restoreIssueCount: 1, restoreIssuesComplete: true, restoreIssues: [siloRestoreIssue],
});

test("a failed Silo restore projection offers Retry on Silo", () => {
  const [item] = buildSyncAttentionItems({
    restoreSyncActive: true, restoreSyncRunId: "restore-silo-1", restoreSyncKind: "backup_restore",
    restoreSyncResult: restoreResult("restore-silo-1"),
  }, {});
  assert.equal(item.context.issueItems[0].canRepair, true);
  assert.equal(item.context.issueItems[0].repairLabel, "Retry on Silo");
});

function mockRequestResponse(method = "GET", body = {}) {
  const request = { method, body, cookies: {}, headers: { "x-api-key": AUTH.apiKey }, get(name) { return this.headers[String(name).toLowerCase()] || ""; } };
  let statusCode = 200;
  let payload = null;
  const response = { status(code) { statusCode = code; return this; }, set() { return this; }, send(value) { payload = JSON.parse(value); return this; } };
  return { request, response, status: () => statusCode, payload: () => payload };
}

test("Retry on Silo reaches the Silo repair path and names a missing writeback", async () => {
  await repo.insertWatchRecord({ title: "Silo Restore Movie", media_type: "movie", tmdb_id: "silo-parity-2", watched_at: "2026-10-01T10:00:00.000Z", source: "manual" });
  await runtime.setRuntimeState({
    restoreSyncActive: true, restoreSyncRunId: "restore-silo-2", restoreSyncKind: runtime.RESTORE_KIND_BACKUP,
    restoreSyncStartedAt: Date.now(), restoreSyncHeartbeat: Date.now(),
    restoreSyncResult: restoreResult("restore-silo-2"), syncOperation: null, syncAttentionSkips: {},
  });
  try {
    const get = mockRequestResponse("GET");
    await handleSyncAttention(get.request, get.response);
    const parent = get.payload().attention[0];
    const post = mockRequestResponse("POST", { id: parent.id, itemKey: siloRestoreIssue.key, action: "repair" });
    await handleSyncAttention(post.request, post.response);
    assert.equal(post.payload().requiresMatch, undefined, JSON.stringify(post.payload()));
    assert.match(post.payload().error, /Silo Watch Sync writeback is not set up/);
    const after = await runtime.loadRuntimeState();
    assert.equal(after.restoreSyncResult.restoreIssues[0].repairAttempts, 1, "the attempt is recorded on the issue");
  } finally {
    await runtime.setRuntimeState({ restoreSyncActive: false, restoreSyncRunId: "", restoreSyncKind: "", restoreSyncResult: null, syncOperation: null, syncAttentionSkips: {} });
  }
});

test("a restore replays to Silo only when its Watch Sync writeback is set up", () => {
  assert.equal(restoreTargetConfigured({ connections: { "silo-a": siloConnection(true) } }, "silo"), true);
  assert.equal(restoreTargetConfigured({ connections: { "silo-a": siloConnection(false) } }, "silo"), false);
  assert.equal(restoreTargetConfigured({ connections: { "silo-a": siloConnection(true, { disabled: true }) } }, "silo"), false);
});

test("a restore counts Silo keeping a newer change as an expected skip, not an issue", () => {
  const kept = { target: "silo", status: "skipped", reason: "silo_newer_local_state", detail: "Silo preserved newer local state on readback" };
  assert.equal(restoreOutcomeIsExpectedSkip({ targetState: kept }), true);
  assert.equal(restoreOutcomeIsExpectedSkip({ targetState: { ...kept, reason: "silo_readback_unapplied", detail: "Silo returned 204 but canonical readback did not reflect the change" } }), false);
  assert.equal(restoreOutcomeIsExpectedSkip({ targetState: { target: "silo", status: "error", detail: "Upstream request timed out" } }), false);
  assert.equal(siloKeptNewerState(kept), true);
  assert.equal(siloKeptNewerState({ ...kept, status: "error" }), false);
});

test("the match report counts Silo no-match lines", () => {
  const report = buildSyncMatchReport([{
    id: "row-1", title: "Silo Missing", media_type: "movie", media_key: "movie:title:silo missing",
    sync_dispatch_telemetry: "Origin: plex\nDispatch status: partial\nTarget silo status: skipped - No matching item found in selected and allowed Silo libraries\nTarget emby status: success",
  }]);
  assert.equal(report.platforms.silo?.rowCount, 1);
  assert.equal(report.totalUnmatchedRows, 1);
});

test("a row whose only unsent target is a Silo not-found is not an outstanding sync job", async () => {
  repo.insertWatchRecordSync({
    title: "Silo Not Found Job", media_type: "movie", tmdb_id: "silo-parity-job", source: "plex", watched_at: "2026-12-01T00:00:00.000Z",
    sync_dispatch_telemetry: "Origin: plex\nDispatch status: error\nTarget emby status: success\nTarget silo status: not_found - No matching item found in selected and allowed Silo libraries",
  });
  const jobs = await repo.querySyncJobs({ limit: 50, fresh: true });
  assert.equal(jobs.some((row) => row.title === "Silo Not Found Job"), false);
});
