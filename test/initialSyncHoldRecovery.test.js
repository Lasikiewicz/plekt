import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-initial-hold-recovery-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/initialSyncStore.js");
const repo = await import("../server/src/utils/trackerConnectionRepo.js");
const ledger = await import("../server/src/utils/trackerWriteIntents.js");
const { getOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { runInitialDestination } = await import("../server/src/utils/initialOutwardSync.js");
const { runInitialTrackerPush } = await import("../server/src/utils/initialSyncTrackerPush.js");
const { planTrackerDiff } = await import("../server/src/utils/syncWizardTrackerDiff.js");
const { initialSyncHeldSkipReason, resetInitialSyncHeldGate } = await import("../server/src/utils/initialSyncHeldGate.js");
const { syncPendingTrackerWriteIntents } = await import("../server/src/utils/trackerIntentWorker.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { dispatchTrackerWatchState } = await import("../server/src/utils/trackerDispatcher.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");

const absent = (id, reason = "missing_item") => ({ id, title: id, type: "movie", status: "review", reason, detail: "not found" });
const server = (items, patch = {}) => ({ key: "server:a", connectionId: "a", provider: "emby", kind: "server", label: "Emby", status: "partial", counts: { already: 0, planned: 1 }, items, ...patch });
const tracker = (items, patch = {}) => ({ provider: "trakt", kind: "tracker", label: "Trakt", status: "partial", items, ...patch });
const heldRow = (patch = {}) => ({ id: "h1", title: "Show S01E01", showTitle: "", type: "episode", season: 1, episode: 1, status: "review", reason: "tracker_ambiguous", detail: "held", ...patch });
const save = (destinations, patch = {}) => store.saveInitialSync({ id: "job", status: "partial", startedAt: 1, completedAt: 2, error: "Some destinations need review.", destinations, ...patch });
const agree = (expected, message) => {
  const holds = store.initialSyncHoldsScheduledSync();
  const stored = store.readInitialSyncHeader();
  assert.deepEqual({ stored: stored.status, shown: store.initialSyncSummary().status, onboarding: getOnboardingState().pushSync.status, holds },
    { stored: expected, shown: expected, onboarding: expected, holds: expected !== "completed" }, message);
};

const realFetch = globalThis.fetch;
let writes = [];
let removes = 0;
beforeEach(() => {
  for (const table of ["settings", "initial_sync_items", "tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "watch_history", "playstate"]) db.prepare(`DELETE FROM ${table}`).run();
  resetInitialSyncHeldGate();
  writes = [];
  removes = 0;
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || "GET") !== "GET") {
      if (String(url).endsWith("/remove")) removes += 1; else writes.push(new URL(url).pathname);
      return Response.json({ added: { movies: 0, episodes: 1 }, deleted: { episodes: 1 }, not_found: { movies: [], shows: [], seasons: [], episodes: [] } });
    }
    return Response.json([], { headers: { "x-pagination-page-count": "1", "x-pagination-limit": "250" } });
  };
});
test.after(() => { globalThis.fetch = realFetch; });

test("a first sync whose only leftovers are not in the library is stored, shown and scheduled as completed", async () => {
  save([server([], { kind: "tracker", connectionId: "c", accountId: "u", status: "waiting" })], { status: "running", completedAt: null, error: "" });
  await runInitialDestination("job", store.readInitialSyncHeader().destinations[0], {
    configRead: async () => ({}), connectionRead: () => ({ id: "c", remoteUserId: "u", status: "connected" }),
    trackerPush: async ({ setItems }) => setItems([{ id: "sent", status: "completed" }, absent("gone"), absent("gone2", "server_item_missing")], { already: 1, planned: 1 }),
  });
  assert.equal(store.readInitialSyncHeader().destinations[0].status, "completed");
  store.finalizeInitialSync("job");
  agree("completed");
  store.recoverInitialSync();
  agree("completed", "unchanged by a restart");
  assert.equal(store.initialSyncSummary().notInLibrary, 2, "absent titles are still listed");
});

test("an install already stuck by v2.7.1 recovers on a restart", () => {
  save([server([{ id: "sent", status: "completed" }, absent("gone")])]);
  store.recoverInitialSync();
  assert.equal(store.readInitialSyncHeader().status, "completed", "before the first scheduler tick");
  agree("completed");
  assert.equal(store.readInitialSyncHeader().completedAt, 2, "the finish time is kept");
  assert.equal(store.readInitialSyncHeader().error, "");
  assert.equal(store.initialSyncSummary().notInLibrary, 1);
});

test("an install already stuck by v2.7.1 also recovers on the next scheduler check", () => {
  save([server([absent("gone")])]);
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  agree("completed");
});

test("genuine holds, failures and unsent titles on a server still hold sync, also after a restart", () => {
  for (const [name, items, patch] of [
    ["ambiguous", [absent("gone"), absent("x", "ambiguous_identity")]],
    ["interrupted", [absent("gone"), absent("x", "interrupted_send")]],
    ["pending", [absent("gone"), { id: "x", status: "pending" }]],
    ["reasonless", [{ id: "x", status: "review", detail: "The write was not confirmed" }]],
    ["error", [absent("gone")], { error: "Media-server watched-state read failed; no items sent." }],
  ]) {
    save([server(items, patch)]);
    agree("partial", name);
    store.recoverInitialSync();
    agree("partial", `${name} after a restart`);
  }
});

test("after Come back later a server recheck with genuine holds takes the hold back; absent titles do not", () => {
  save([server([absent("gone")]), tracker([heldRow()])], { deferredTrackers: true });
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  assert.equal(store.initialSyncSummary().deferred, true);
  save([server([absent("gone")]), tracker([heldRow()])]);
  assert.equal(store.initialSyncSummary().deferrable, true);
  assert.equal(store.initialSyncHoldsScheduledSync(), true, "not chosen yet");
  save([server([absent("x", "ambiguous_identity")]), tracker([heldRow()])], { deferredTrackers: true });
  assert.equal(store.initialSyncHoldsScheduledSync(), true);
  assert.equal(store.initialSyncSummary().deferred, false);
  resetInitialSyncHeldGate();
  assert.match(initialSyncHeldSkipReason({ type: "episode", showTitle: "Show", season: 1, episode: 1 }), /Held/, "the title stays out of the tracker meanwhile");
});

const episode = (show, season = 1, number = 1) => ({ type: "episode", showTitle: show, title: `${show} - S0${season}E0${number}`, season, episode: number });
const isHeld = (media) => { resetInitialSyncHeldGate(); return Boolean(initialSyncHeldSkipReason(media)); };

test("a new tracker_ambiguous row keeps the show title", async () => {
  const item = { key: "k", ...episode("Show"), label: "Show S01E01", ids: { tvdb: "1", tmdb: "2" }, watchedAt: "2026-01-01T00:00:00.000Z" };
  const read = { entries: [{ type: "episode", season: 1, episode: 1, ids: { tvdb: "1", tmdb: "9" } }], uncertain: [] };
  const diff = planTrackerDiff({ plekt: { items: [item], unresolved: [] }, read, translate: (value) => value });
  assert.equal(diff.unresolved[0]?.reason, "tracker_ambiguous");
  let rows;
  await runInitialTrackerPush({ provider: "trakt", current: async () => {}, lease() {}, backup: async () => {}, updateItems() {}, setItems: (value) => { rows = value; },
    deps: { readSnapshot: async () => ({}), createHandlers: () => ({ buildPreview: async () => ({ actions: [], unresolvedAll: diff.unresolved, summary: {} }) }) } });
  assert.equal(rows[0].showTitle, "Show");
  assert.equal(rows[0].title, "Show S01E01");
  save([server([], { status: "completed" }), tracker(rows)], { deferredTrackers: true });
  assert.equal(isHeld(episode("Show")), true);
  assert.equal(isHeld(episode("Show", 1, 2)), false);
});

test("rows stored by v2.7.1 match, and a show named like an episode code is not mangled", () => {
  const deferred = (row) => save([server([], { status: "completed" }), tracker([heldRow(row)])], { deferredTrackers: true });
  deferred({});
  assert.equal(isHeld(episode("Show")), true);
  assert.equal(isHeld(episode("Show", 1, 2)), false);
  assert.equal(isHeld(episode("Other")), false);
  deferred({ title: "Show - S01E01 - Pilot", reason: "ambiguous_identity" });
  assert.equal(isHeld(episode("Show")), true, "the dashed form");
  deferred({ title: "Agent S02E05", reason: "no_verified_id" });
  assert.equal(isHeld(episode("Agent S02E05")), true, "the code is part of the name");
  assert.equal(isHeld(episode("Agent")), false, "another show is not held");
  deferred({ title: "Agent S01E01 S01E01" });
  assert.equal(isHeld(episode("Agent S01E01")), true, "only the row's own label is removed");
  assert.equal(isHeld(episode("Agent")), false);
});

const connect = () => repo.saveTrackerConnection({ provider: "trakt", remoteUserId: "account-a", clientId: "client", accessToken: "test", refreshToken: "test", accessTokenExpiresAt: Date.now() + 3600000 });
const watch = (show = "Show", number = 1) => ({ ...episode(show, 1, number), ids: { tvdb: `12${number}` }, source: "manual", isValid: true, watched_at: "2026-01-01T12:00:00.000Z" });
const intentRow = (id) => db.prepare("SELECT * FROM tracker_write_intents WHERE id=?").get(id);
const failed = (connection, media, status = "retry", action = "watched") => {
  const intent = ledger.createTrackerWriteIntent({ provider: "trakt", connection, media, action });
  db.prepare("UPDATE tracker_write_intents SET status=?,attempts=1,due_at=0 WHERE id=?").run(status, intent.id);
  return intent;
};
const defer = () => save([server([], { status: "completed" }), tracker([heldRow()])], { deferredTrackers: true });

test("the retry worker does not send a held episode, and still sends others", async () => {
  defer();
  const connection = connect();
  const retry = failed(connection, watch());
  const other = failed(connection, watch("Show", 2));
  await syncPendingTrackerWriteIntents(() => {});
  assert.equal(intentRow(retry.id).status, "cancelled", "left to the Initial sync recheck");
  assert.match(intentRow(retry.id).last_error, /Held on the Initial sync page/);
  assert.equal(intentRow(other.id).status, "settled");
  assert.equal(writes.length, 1);
});

test("a retry that may have landed, or an unwatch, waits instead of being dropped", async () => {
  defer();
  const connection = connect();
  const uncertain = failed(connection, watch(), "uncertain");
  const unwatch = failed(connection, watch(), "retry", "unwatched");
  await syncPendingTrackerWriteIntents(() => {});
  assert.deepEqual([intentRow(uncertain.id).status, intentRow(unwatch.id).status], ["uncertain", "retry"]);
  assert.ok(intentRow(uncertain.id).due_at > Date.now() && intentRow(unwatch.id).due_at > Date.now(), "not tried again every tick");
  assert.deepEqual(writes, []);
  assert.equal(removes, 0);
  save([server([], { status: "completed" }), tracker([], { status: "completed" })], { deferredTrackers: true, status: "completed" });
  resetInitialSyncHeldGate();
  db.prepare("UPDATE tracker_write_intents SET due_at=0 WHERE id=?").run(unwatch.id);
  await syncPendingTrackerWriteIntents(() => {});
  assert.equal(intentRow(unwatch.id).status, "settled", "sent once the title is resolved");
});

test("an explicit Force Sync still goes through, directly and when its write is retried", async () => {
  defer();
  const connection = connect();
  const forced = { ...watch(), source: "manual", syncTargets: ["trakt"] };
  const [state] = await dispatchTrackerWatchState(forced, "watched");
  assert.equal(state.status, "success", state.detail);
  assert.equal(writes.length, 1);
  const retry = failed(connection, { ...forced, watched_at: "2026-01-02T12:00:00.000Z" });
  await syncPendingTrackerWriteIntents(() => {});
  assert.equal(intentRow(retry.id).status, "settled");
  assert.equal(writes.length, 2);
});

test("the pending-watch queue does not send a held episode when it retries a watch row", async () => {
  defer();
  const connection = connect();
  const now = Date.now();
  db.prepare(`INSERT INTO watch_history (id,title,media_type,show_title,season,episode,watched_at,source,tvdb_id,sync_action,media_key,sync_dispatch_telemetry,created_at,updated_at)
    VALUES ('w1','Show - S01E01','episode','Show',1,1,'2026-01-01T12:00:00.000Z','manual','121','watched','episode:1:1:tvdb:121',?,?,?)`)
    .run("Dispatch status: error\nTarget trakt status: error - Trakt returned 503", now, now);
  const intent = ledger.createTrackerWriteIntent({ provider: "trakt", connection, media: watch(), action: "watched", watchRecordId: "w1" });
  db.prepare("UPDATE tracker_write_intents SET status='retry',attempts=1,due_at=0 WHERE id=?").run(intent.id);
  await syncPendingManualDispatches({}, createLoopStore(), () => {});
  assert.deepEqual(writes, []);
  assert.equal(intentRow(intent.id).status, "cancelled");
  assert.match(db.prepare("SELECT sync_dispatch_telemetry t FROM watch_history WHERE id='w1'").get().t, /Held on the Initial sync page/);
  assert.equal(ledger.trackerRetryRecordIds().size, 0, "not picked up again every tick");
});
