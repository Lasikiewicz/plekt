import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-library-deferral-");
const { db } = await import("../server/src/db.js");
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { deferPendingLibraryWatch, isLibraryDeferred, pendingLibraryDeferrals } = await import("../server/src/utils/pendingLibraryDeferrals.js");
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
