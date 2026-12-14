import test from "node:test";
import assert from "node:assert/strict";
import { groupReconciliationRecords, resolveReconciliationState } from "../server/src/utils/reconciliationIdentity.js";
import { readReconciliationSnapshot, reconciliationRecordsFromSnapshot } from "../server/src/utils/reconciliationSnapshot.js";
import { collectReconciliationInventory } from "../server/src/utils/reconciliationInventory.js";
import { buildReconciliationReport } from "../server/src/utils/reconciliationReport.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const episode = (ids, extra = {}) => ({ media: { type: "episode", season: 1, episode: 2, ids }, ...extra });

test("groups verified aliases and quality copies without joining a different episode", () => {
  const a = episode({ imdb: "tt1", tmdb: "2" }, { source: "plekt" });
  const b = episode({ tmdb: "2" }, { source: "provider", itemId: "1080" });
  const c = episode({ imdb: "tt1" }, { source: "provider", itemId: "4k" });
  const d = { media: { type: "episode", season: 1, episode: 3, ids: { imdb: "tt1" } } };
  const result = groupReconciliationRecords([a, b, c, d]);
  assert.deepEqual(result.groups.map((g) => g.records.length).sort(), [1, 3]);
  assert.deepEqual(result.ambiguous, []);
});

test("rejects conflicting ID bridges and never joins on title alone", () => {
  const result = groupReconciliationRecords([
    { title: "Same", type: "movie", ids: { imdb: "tt1", tmdb: "1" } },
    { title: "Same", type: "movie", ids: { tmdb: "1", imdb: "tt2" } },
    { title: "Same", type: "movie" },
    { title: "Same", type: "movie", ids: { imdb: "tt3" } },
  ]);
  assert.deepEqual(result.ambiguous.map((v) => v.reason).sort(), ["conflicting_verified_ids", "missing_verified_id"]);
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].ids.imdb, "tt3");
});

test("merge watched wins and only selected connection participates in merge app", () => {
  const records = [
    { source: "plekt", kind: "playstate", state: "unwatched" },
    { source: "provider", kind: "playstate", state: "watched", connectionId: "a" },
    { source: "provider", kind: "playstate", state: "unwatched", connectionId: "b" },
  ];
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).state, "unwatched");
  assert.equal(resolveReconciliationState(records, { mode: "merge_all" }).state, "watched");
  assert.equal(resolveReconciliationState(records, { mode: "merge_app", connectionId: "b" }).state, "unwatched");
  assert.equal(resolveReconciliationState(records, { mode: "merge_app", connectionId: "a" }).state, "watched");
  assert.throws(() => resolveReconciliationState(records, { mode: "merge_app" }));
});

test("canonical current unwatch overrides old history and conflicts fail closed", () => {
  const records = [{ source: "plekt", kind: "playstate", state: "unwatched" },
    { source: "plekt", kind: "history", state: "watched", updatedAt: 1 }];
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).state, "unwatched");
  records.push({ source: "plekt", kind: "playstate", state: "watched" });
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).state, null);
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).canonicalConflict, true);
});

test("resume chooses newest timestamp and blocks tied conflicting positions", () => {
  const records = [{ source: "plekt", kind: "progress", positionMs: 100, updatedAt: 2 },
    { source: "provider", connectionId: "a", kind: "progress", positionMs: 50, updatedAt: 3 }];
  assert.deepEqual(resolveReconciliationState(records, { mode: "merge_all" }).progress, { positionMs: 50, updatedAt: 3 });
  records.push({ source: "provider", connectionId: "b", kind: "progress", positionMs: 0, updatedAt: 3 });
  assert.equal(resolveReconciliationState(records, { mode: "merge_all" }).progressConflict, true);
  assert.equal(resolveReconciliationState(records, { mode: "merge_all" }).progress, null);
});

test("snapshot requires an explicit database and reads all state in one transaction", () => {
  assert.throws(() => readReconciliationSnapshot());
  let inTransaction = false;
  const rows = { playstate: [{ media_type: "movie", imdb_id: "tt1", state: "unwatched" }],
    watch_history: [{ media_type: "movie", imdb_id: "tt1", sync_action: "watched", watched_at: "2025-01-01T00:00:00Z" }],
    playback_progress: [{ media_type: "movie", imdb_id: "tt1", position_ms: 12, updated_at: 100 }] };
  const db = { transaction: (fn) => () => { inTransaction = true; try { return fn(); } finally { inTransaction = false; } },
    prepare: (sql) => ({ all: () => { assert.ok(inTransaction); return rows[sql.split(" ").at(-1)]; } }) };
  const records = reconciliationRecordsFromSnapshot(readReconciliationSnapshot(db));
  assert.equal(records.length, 3);
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).state, "unwatched");
  assert.equal(resolveReconciliationState(records, { mode: "plekt" }).progress.positionMs, 12);
});

test("inventory requires both scoped feeds and rejects conflicting item states", async () => {
  const connection = { connectionId: "one", provider: "test", libraryIds: ["movies"] };
  const adapter = { verifiesCompleteness: true, fetchPlayed: async () => [{ id: "1" }], fetchUnplayed: async () => [{ id: "2" }],
    normalize: async (item) => ({ itemId: item.id, media: { type: "movie", ids: { imdb: `tt${item.id}` } } }) };
  const result = await collectReconciliationInventory({ connections: [connection], adapters: { test: adapter } });
  assert.equal(result.complete, true);
  assert.deepEqual(result.inventories[0].records.map((record) => record.state), ["watched", "unwatched"]);
  const bad = await collectReconciliationInventory({ connections: [connection], adapters: { test: { ...adapter, fetchUnplayed: async () => [{ id: "1" }] } } });
  assert.equal(bad.complete, false);
  assert.equal(bad.inventories.length, 0);
  assert.equal((await collectReconciliationInventory({ connections: [{ ...connection, libraryIds: [] }], adapters: { test: adapter } })).complete, false);
  assert.equal((await collectReconciliationInventory({ connections: [connection], adapters: { test: { ...adapter, verifiesCompleteness: false } } })).complete, false);
});

test("Plex episode adapter never treats an episode GUID as a series ID", async () => {
  process.env.DATA_DIR ||= mkdtempSync(join(tmpdir(), "plekt-reconciliation-"));
  const { createReconciliationProviderAdapters } = await import("../server/src/utils/reconciliationProviderAdapters.js");
  const adapter = createReconciliationProviderAdapters().plex;
  const normalized = await adapter.normalize({ type: "episode", ratingKey: "1", guid: "imdb://tt1234567", parentIndex: 1, index: 2 });
  assert.equal(Object.values(normalized.media.ids).filter(Boolean).length, 0);
  const result = groupReconciliationRecords([{ ...normalized, source: "provider" }]);
  assert.equal(result.ambiguous[0].reason, "missing_verified_id");
});

test("preview targets verified copies, leaves provider-only items unresolved in Plekt mode", () => {
  const snapshot = { playstate: [{ media_type: "movie", imdb_id: "tt1", state: "unwatched", last_source: "manual" }], history: [], progress: [] };
  const item = (itemId, imdb, state) => ({ source: "provider", kind: "playstate", connectionId: "one", itemId,
    state, media: { type: "movie", ids: { imdb } } });
  const inventory = { complete: true, inventories: [{ connectionId: "one", progressComplete: false,
    records: [item("a", "tt1", "watched"), item("b", "tt1", "watched"), item("c", "tt2", "watched")] }] };
  const report = buildReconciliationReport({ snapshot, inventory, mode: "plekt" });
  assert.deepEqual(report.actions.map((entry) => entry.itemId), ["a", "b"]);
  assert.equal(report.unresolved[0].reason, "unknown_state");
  assert.equal(report.progressComplete, false);
  const merged = buildReconciliationReport({ snapshot, inventory, mode: "merge_all" });
  assert.equal(merged.actions.filter((entry) => entry.target === "plekt").length, 2);
  assert.equal(buildReconciliationReport({ snapshot, inventory: { complete: false }, mode: "plekt" }).actions.length, 0);
});
