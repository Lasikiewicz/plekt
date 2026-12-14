import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-library-deferral-");
const { db } = await import("../server/src/db.js");
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const {
  clearPendingLibraryDeferral,
  deferPendingLibraryWatch,
  deferPendingLibraryWatchBackoff,
  isLibraryDeferred,
  libraryDeferralDelayMs,
  pendingLibraryDeferrals,
} = await import("../server/src/utils/pendingLibraryDeferrals.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");

test("library deferrals leave history version unchanged and expire with the watch intent", async () => {
  const row = await insertWatchRecord({
    title: "Deferred Movie", media_type: "movie", source: "plex",
    watched_at: "2026-10-01T00:00:00Z", sync_action: "watched",
    sync_dispatch_telemetry: "Dispatch status: pending",
  }, { prefetch: false });
  const current = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(row.id);
  const version = () => db.prepare("SELECT version FROM cache_versions WHERE id = 'history'").get().version;
  const initial = version();
  deferPendingLibraryWatch(current, 2000);
  assert.equal(version(), initial);
  assert.equal(isLibraryDeferred(current, pendingLibraryDeferrals(1000), 1000), true);
  assert.equal(isLibraryDeferred(current, pendingLibraryDeferrals(2000), 2000), false);

  deferPendingLibraryWatch(current, 3000);
  db.prepare("UPDATE watch_history SET sync_action = 'unwatched', updated_at = updated_at + 1 WHERE id = ?").run(row.id);
  const newer = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(row.id);
  assert.equal(isLibraryDeferred(newer, pendingLibraryDeferrals(1000), 1000), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending_library_deferrals").get().count, 0);
});

test("a library-held dispatch does not invalidate history on repeated sweeps", async () => {
  db.prepare("DELETE FROM watch_history").run();
  const row = await insertWatchRecord({
    title: "Held Movie", media_type: "movie", source: "plex",
    watched_at: "2026-10-02T00:00:00Z", sync_action: "watched",
    sync_dispatch_telemetry: "Dispatch status: pending",
  }, { prefetch: false });
  const version = () => db.prepare("SELECT version FROM cache_versions WHERE id = 'history'").get().version;
  const events = () => db.prepare("SELECT COUNT(*) AS count FROM live_change_events").get().count;
  const initial = version();
  const initialEvents = events();
  const config = { plex: { libraryMonitoringEnforced: true } };
  await syncPendingManualDispatches(config, createLoopStore(), () => {});
  assert.ok(db.prepare("SELECT retry_at FROM pending_library_deferrals WHERE record_id = ?").get(row.id));
  assert.equal(version(), initial);
  assert.equal(events(), initialEvents);
  await syncPendingManualDispatches(config, createLoopStore(), () => {});
  assert.equal(version(), initial);
  assert.equal(events(), initialEvents);
});

test("held entries do not consume the next sweep's batch slots", async () => {
  db.prepare("DELETE FROM watch_history").run();
  for (let i = 0; i < 16; i++) {
    await insertWatchRecord({
      title: `Held Queue Movie ${i}`, media_type: "movie", source: "plex",
      watched_at: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00Z`, sync_action: "watched",
      sync_dispatch_telemetry: "Dispatch status: pending",
    }, { prefetch: false });
  }
  await insertWatchRecord({
    title: "Dispatchable Queue Movie", media_type: "movie", source: "manual",
    watched_at: "2026-09-01T00:00:00Z", sync_action: "watched",
    sync_dispatch_telemetry: "Dispatch status: pending",
  }, { prefetch: false });
  const config = { plex: { libraryMonitoringEnforced: true } };
  await syncPendingManualDispatches(config, createLoopStore(), () => {});
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending_library_deferrals").get().count, 15);
  let dispatched = false;
  await syncPendingManualDispatches(config, createLoopStore(), (message) => {
    if (message.includes("retrying/dispatching sync for Dispatchable Queue Movie")) dispatched = true;
  });
  assert.equal(dispatched, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending_library_deferrals").get().count, 16);
});

test("library deferrals escalate backoff across repeated failures and clear on demand", async () => {
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM pending_library_deferrals").run();
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => libraryDeferralDelayMs(n)),
    [5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000, 24 * 60 * 60_000],
  );
  const inserted = await insertWatchRecord({
    title: "Backoff Movie", media_type: "movie", source: "plex",
    watched_at: "2026-10-03T00:00:00Z", sync_action: "watched",
    sync_dispatch_telemetry: "Dispatch status: pending",
  }, { prefetch: false });
  const row = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(inserted.id);

  const first = deferPendingLibraryWatchBackoff(row, 1000);
  assert.deepEqual(first, { deferCount: 1, retryAt: 1000 + 5 * 60_000 });
  // Expired deferral still stays in the table so the second failure escalates to 15m.
  const mapAfterExpiry = pendingLibraryDeferrals(first.retryAt + 1000);
  assert.ok(mapAfterExpiry.has(row.id));
  assert.equal(isLibraryDeferred(row, mapAfterExpiry, first.retryAt + 1000), false);

  const second = deferPendingLibraryWatchBackoff(row, first.retryAt + 1000);
  assert.deepEqual(second, { deferCount: 2, retryAt: first.retryAt + 1000 + 15 * 60_000 });

  clearPendingLibraryDeferral(row.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending_library_deferrals WHERE record_id = ?").get(row.id).count, 0);
});

test("completed Set Plekt as Source of Truth rows are skipped by the retry queue", async () => {
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM pending_library_deferrals").run();
  await insertWatchRecord({
    title: "Force Sync Skipped Movie",
    media_type: "movie",
    source: "emby",
    watched_at: "2026-10-04T00:00:00Z",
    sync_action: "watched",
    sync_dispatch_telemetry: [
      "Origin: manual",
      "Action: Set Plekt as Source of Truth",
      "Media: Force Sync Skipped Movie",
      "Loop-check: Passed",
      "Dispatch status: skipped",
      "Details: Synced to no targets; no match on Silo",
      "Silo status: skipped - No matching item found",
    ].join("\n"),
    sync_dispatch_json: JSON.stringify({
      v: 1,
      origin: "manual",
      action: "set plekt as source of truth",
      media: "Force Sync Skipped Movie",
      loopCheck: "Passed",
      status: "skipped",
      details: "Synced to no targets; no match on Silo",
      settled: false,
      forceSyncResolved: false,
      targets: [{ target: "silo", status: "skipped", detail: "No matching item found" }],
    }),
  }, { prefetch: false });

  const logs = [];
  const config = { plex: { baseUrl: "http://plex.test", token: "tok", libraryMonitoringEnforced: true } };
  await syncPendingManualDispatches(config, createLoopStore(), (msg) => logs.push(msg));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pending_library_deferrals").get().count, 0);
  assert.equal(logs.some((msg) => msg.includes("retrying/dispatching sync")), false);
});

test("expired library deferrals sort behind historical_import retries so Trakt imports are not starved", async (t) => {
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM pending_library_deferrals").run();
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async () => new Response(null, { status: 503 });

  const expiredDue = Date.now() - 10_000;
  for (let i = 0; i < 16; i++) {
    const inserted = await insertWatchRecord({
      title: `Expired Deferred Movie ${i}`,
      media_type: "movie",
      source: "plex",
      watched_at: `2026-08-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      sync_action: "watched",
      sync_dispatch_telemetry: "Dispatch status: pending",
    }, { prefetch: false });
    const row = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(inserted.id);
    deferPendingLibraryWatch(row, expiredDue - (16 - i) * 1000);
  }
  const importRow = await insertWatchRecord({
    title: "Stuck Trakt Import Movie",
    media_type: "movie",
    source: "trakt_import",
    watched_at: "2022-11-14T17:42:00.000Z",
    sync_action: "watched",
    sync_dispatch_telemetry: [
      "Origin: trakt_import",
      "Action: Marked Watched",
      "Media: Stuck Trakt Import Movie",
      "Dispatch status: error",
      "Ingest path: historical_import",
      "Target emby status: skipped - A newer unwatched state took precedence",
      "Target plex status: error - Upstream request timed out",
    ].join("\n"),
    sync_dispatch_json: JSON.stringify({
      v: 1,
      origin: "trakt_import",
      action: "watched",
      media: "Stuck Trakt Import Movie",
      status: "error",
      ingestPath: "historical_import",
      settled: false,
      targets: [{ target: "emby", status: "skipped" }, { target: "plex", status: "error", detail: "Upstream request timed out" }],
    }),
  }, { prefetch: false });
  db.prepare("UPDATE watch_history SET sync_retry_count = 1, sync_next_retry_at = ? WHERE id = ?").run(expiredDue, importRow.id);

  const dispatched = [];
  const config = { plex: { baseUrl: "http://plex.test", token: "tok", libraryMonitoringEnforced: true } };
  await syncPendingManualDispatches(config, createLoopStore(), (msg) => {
    if (msg.includes("retrying/dispatching sync")) dispatched.push(msg);
  });
  assert.ok(dispatched.some((msg) => msg.includes("Stuck Trakt Import Movie")));
});
