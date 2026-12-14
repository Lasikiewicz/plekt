import test from "node:test";
import assert from "node:assert/strict";
import { groupReconciliationRecords } from "../server/src/utils/reconciliationIdentity.js";
import { readReconciliationSnapshot, reconciliationRecordsFromSnapshot } from "../server/src/utils/reconciliationSnapshot.js";
import { collectReconciliationInventory } from "../server/src/utils/reconciliationInventory.js";
import { buildReconciliationReport } from "../server/src/utils/reconciliationReport.js";
import { createSiloReconciliationAdapter } from "../server/src/utils/siloReconciliationInventory.js";

const ep = (ids, extra = {}, media = {}) => ({ media: { type: "episode", season: 1, episode: 1, title: "Show", ids, ...media }, ...extra });

function fakeDb(tables, log = []) {
  return { transaction: (fn) => () => fn(), prepare: (sql) => { log.push(sql); return { all: () => tables[sql.split(" ").at(-1)] }; } };
}

test("snapshot is tenant scoped, reads playstate first and carries last_source", () => {
  const log = [];
  const tenantA = fakeDb({ playstate: [{ media_type: "movie", imdb_id: "tt1", state: "unwatched", last_source: "manual" }], watch_history: [], playback_progress: [] }, log);
  const tenantB = fakeDb({ playstate: [{ media_type: "movie", imdb_id: "tt1", state: "watched", last_source: "emby" }], watch_history: [], playback_progress: [] });
  const a = readReconciliationSnapshot(tenantA, { tenantId: "a" });
  assert.deepEqual(log, ["SELECT * FROM playstate", "SELECT * FROM watch_history", "SELECT * FROM playback_progress"]);
  assert.equal(a.queryCount, 3);
  const records = reconciliationRecordsFromSnapshot(a);
  assert.equal(records[0].plektUnwatch, true);
  assert.equal(records[0].tenantId, "a");
  assert.equal(reconciliationRecordsFromSnapshot(readReconciliationSnapshot(tenantB, { tenantId: "b" }))[0].plektUnwatch, false);
  const inventory = { complete: true, inventories: [] };
  assert.equal(buildReconciliationReport({ snapshot: a, inventory, mode: "plekt", tenantId: "b" }).reason, "tenant_mismatch");
});

test("playstate-only unwatch beats stale history and only Plekt unwatches propagate", () => {
  const snapshot = (lastSource) => ({ tenantId: "t", queryCount: 3,
    playstate: [{ media_type: "movie", imdb_id: "tt1", state: "unwatched", last_source: lastSource, updated_at: 5 }],
    history: [{ media_type: "movie", imdb_id: "tt1", sync_action: "watched", watched_at: "2025-01-01T00:00:00Z" }], progress: [] });
  const inventory = { complete: true, inventories: [{ connectionId: "c", records: [
    { source: "provider", kind: "playstate", connectionId: "c", itemId: "x", state: "watched", media: { type: "movie", ids: { imdb: "tt1" } } }] }] };
  const manual = buildReconciliationReport({ snapshot: snapshot("manual"), inventory, mode: "plekt", tenantId: "t" });
  assert.deepEqual(manual.actions.map((a) => [a.itemId, a.state]), [["x", "unwatched"]]);
  const webhook = buildReconciliationReport({ snapshot: snapshot("emby"), inventory, mode: "plekt", tenantId: "t" });
  assert.equal(webhook.actions.length, 0);
  assert.equal(webhook.unresolved[0].reason, "unwatch_not_made_in_plekt");
});

test("connection scope: merge app ignores other connections and unknown connections fail", () => {
  const snapshot = { tenantId: "t", playstate: [], history: [], progress: [] };
  const rec = (connectionId, state) => ({ source: "provider", kind: "playstate", connectionId, itemId: connectionId, state, media: { type: "movie", ids: { imdb: "tt1" } } });
  const inventory = { complete: true, inventories: [{ connectionId: "a", records: [rec("a", "watched")] }, { connectionId: "b", records: [rec("b", "unwatched")] }] };
  const report = buildReconciliationReport({ snapshot, inventory, mode: "merge_app", connectionId: "a" });
  assert.ok(report.actions.every((a) => a.target === "plekt"));
  assert.equal(report.actions.some((a) => a.itemId === "b"), false);
  assert.equal(buildReconciliationReport({ snapshot, inventory, mode: "merge_app", connectionId: "zzz" }).complete, false);
});

test("flags conflicting IDs, remakes, episode/series mismatches, alternate order and aliases", () => {
  const series = { idScope: "series" };
  const conflict = groupReconciliationRecords([ep({ tvdb: "1" }, {}, series), ep({ tvdb: "1", imdb: "tt1" }, {}, series), ep({ imdb: "tt2", tvdb: "1" }, {}, series)]);
  assert.equal(conflict.ambiguous[0].reason, "conflicting_verified_ids");
  const remake = groupReconciliationRecords([ep({ imdb: "tt10" }, {}, { title: "Remake" }), ep({ imdb: "tt20" }, {}, { title: "Remake" })]);
  assert.equal(remake.groups.length, 2);
  assert.equal(remake.flagged.find((f) => f.reason === "ambiguous_same_title").groups.length, 2);
  const episodeScoped = groupReconciliationRecords([ep({ imdb: "tt5" }, {}, { idScope: "episode" })]);
  assert.equal(episodeScoped.ambiguous[0].reason, "episode_id_not_series_id");
  assert.equal(episodeScoped.groups.length, 0);
  const mismatch = groupReconciliationRecords([
    { media: { type: "movie", title: "A", ids: { imdb: "tt77" } } }, ep({ imdb: "tt77" }, {}, { title: "B" })]);
  assert.ok(mismatch.flagged.some((f) => f.reason === "episode_series_id_mismatch"));
  const order = groupReconciliationRecords([
    ep({ tvdb: "9" }, { connectionId: "a" }, { season: 1, episode: 1, episodeIds: { tvdb: "555" } }),
    ep({ tvdb: "9" }, { connectionId: "b" }, { season: 1, episode: 2, episodeIds: { tvdb: "555" } })]);
  assert.equal(order.groups.length, 2);
  assert.ok(order.flagged.some((f) => f.reason === "alternate_episode_order"));
  const alias = groupReconciliationRecords([ep({ imdb: "tt1", tmdb: "2" }), ep({ tmdb: "2" })]);
  assert.equal(alias.groups.length, 1);
  assert.equal(alias.groups[0].multipleIds, true);
  assert.ok(alias.flagged.some((f) => f.reason === "multiple_ids"));
  const unordered = groupReconciliationRecords([ep({ imdb: "tt1" }, {}, { episode: undefined })]);
  assert.equal(unordered.ambiguous[0].reason, "invalid_episode_coordinate");
});

test("duplicate quality copies keep native IDs in one group and are both targeted", () => {
  const snapshot = { tenantId: "t", playstate: [{ media_type: "episode", imdb_id: "tt1", season: 1, episode: 1, state: "watched", last_source: "manual" }], history: [], progress: [] };
  const copy = (itemId, state) => ({ source: "provider", kind: "playstate", connectionId: "c", itemId, copies: [itemId], state,
    media: { type: "episode", season: 1, episode: 1, ids: { imdb: "tt1" } } });
  const inventory = { complete: true, inventories: [{ connectionId: "c", records: [copy("1080p", "unwatched"), copy("4k", "unwatched")] }] };
  const report = buildReconciliationReport({ snapshot, inventory, mode: "plekt", tenantId: "t" });
  assert.deepEqual(report.actions.map((a) => a.itemId).sort(), ["1080p", "4k"]);
});

test("inventory returns an error result, never empty, and emits page checkpoints", async () => {
  const connection = { connectionId: "c", provider: "p", libraryIds: ["l"] };
  const checkpoints = [];
  const adapter = { verifiesCompleteness: true,
    fetchPlayed: async (_c, o) => { await o.onPage({ libraryId: "l", cursorIn: 0, cursorOut: 1, count: 1 }); return []; },
    fetchUnplayed: async () => { throw new Error("Upstream truncated"); }, normalize: async () => ({}) };
  const result = await collectReconciliationInventory({ connections: [connection], adapters: { p: adapter }, onCheckpoint: (c) => checkpoints.push(c) });
  assert.equal(result.complete, false);
  assert.equal(result.inventories.length, 0);
  assert.match(result.errors[0].message, /truncated/);
  assert.deepEqual(checkpoints, [{ connectionId: "c", provider: "p", feed: "played", libraryId: "l", cursorIn: 0, cursorOut: 1, count: 1 }]);
});

test("Silo inventory is complete only when every library, series and season is exhausted", async () => {
  const connection = { connectionId: "s", config: { baseUrl: "https://silo.example.test", apiKey: "k", profileId: "p" } };
  const pages = [];
  const make = (episodeCursor) => createSiloReconciliationAdapter({ fetchPaged: async (_u, _k, r) => {
    if (r.path === "/api/v2/catalog") return { items: [{ id: "show", type: "series", title: "Show", imdb_id: "tt9" }], nextCursor: "" };
    if (r.path.endsWith("/seasons")) return { items: [{ season_number: 1 }], nextCursor: "" };
    await r.onPage?.({ cursorIn: "", cursorOut: "", count: 2 });
    return { items: [{ id: "e1", episode_number: 1, user_state: { played: true, last_played_at: "2026-01-01T00:00:00Z" } },
      { id: "e2", episode_number: 2, user_state: { played: false } }], nextCursor: episodeCursor };
  } });
  const options = { libraryIds: ["tv"], isCancelled: async () => false, onPage: (p) => pages.push(p) };
  const adapter = make("");
  const played = await adapter.fetchPlayed(connection, options);
  assert.equal(played.length, 1);
  assert.equal(played[0].lastPlayedAt, Date.parse("2026-01-01T00:00:00Z"));
  assert.equal((await adapter.fetchUnplayed(connection)).length, 1);
  assert.equal(pages.length, 1);
  await assert.rejects(make("more").fetchPlayed(connection, options), /incomplete/);
});

test("bounded snapshot benchmark: 50k rows, one query per table, grouped quickly", () => {
  const n = 50000;
  const playstate = Array.from({ length: n }, (_, i) => ({ media_type: "movie", title: `M${i}`, imdb_id: `tt${i}`, state: i % 2 ? "watched" : "unwatched", last_source: "manual", updated_at: i }));
  const log = [];
  const started = performance.now();
  const snapshot = readReconciliationSnapshot(fakeDb({ playstate, watch_history: [], playback_progress: [] }, log), { tenantId: "big" });
  const grouped = groupReconciliationRecords(reconciliationRecordsFromSnapshot(snapshot));
  const elapsed = performance.now() - started;
  assert.equal(log.length, 3);
  assert.equal(grouped.groups.length, n);
  assert.deepEqual(grouped.flagged, []);
  assert.ok(elapsed < 5000, `snapshot and grouping took ${elapsed}ms`);
});

test("Silo sends library_id and limit only to the catalog, with an empty query for seasons and episodes", async () => {
  const seen = [];
  const adapter = createSiloReconciliationAdapter({ fetchPaged: async (_u, _k, r) => {
    seen.push([r.path, { ...r.query }]);
    if (r.path === "/api/v2/catalog") return { items: [{ id: "s", type: "series", title: "S", imdb_id: "tt1" }], nextCursor: "" };
    if (r.path.endsWith("/seasons")) return { items: [{ season_number: 1 }], nextCursor: "" };
    return { items: [{ id: "e", episode_number: 1, user_state: { played: true } }], nextCursor: "" };
  } });
  await adapter.fetchPlayed({ connectionId: "s", config: { baseUrl: "https://silo.example.test", apiKey: "k", profileId: "p" } }, { libraryIds: ["tv"], isCancelled: async () => false });
  assert.deepEqual(seen.map(([path, query]) => [path, Object.keys(query)]), [
    ["/api/v2/catalog", ["library_id", "limit"]], ["/api/v2/catalog/series/s/seasons", []], ["/api/v2/catalog/series/s/seasons/1/episodes", []]]);
});

test("Plex episodes and movies resolve external IDs from show metadata, cached and fail closed", async () => {
  const { createReconciliationProviderAdapters } = await import("../server/src/utils/reconciliationProviderAdapters.js");
  const lookups = [];
  const adapter = createReconciliationProviderAdapters({ fetchPlexMetadata: async (_c, key) => {
    lookups.push(key);
    if (key === "show1") return { Guid: [{ id: "imdb://tt0149460" }, { id: "tvdb://73871" }] };
    if (key === "boom") throw new Error("network");
    return null;
  } }).plex;
  const connection = { connectionId: "p", config: {} };
  const episode = (key, index) => ({ type: "episode", ratingKey: `e${index}`, grandparentGuid: "plex://show/abc", grandparentRatingKey: key,
    grandparentTitle: "Futurama", parentIndex: 1, index, Guid: [{ id: "imdb://tt0584449" }] });
  const a = await adapter.normalize(episode("show1", 1), connection);
  const b = await adapter.normalize(episode("show1", 2), connection);
  assert.equal(a.media.ids.tvdb, "73871");
  assert.equal(a.media.idScope, "series");
  assert.equal(a.media.episodeIds.imdb, "tt0584449");
  assert.deepEqual(lookups, ["show1"]);
  assert.equal(groupReconciliationRecords([{ ...a, source: "provider" }, { ...b, source: "provider" }]).groups.length, 2);
  for (const key of ["boom", "unknown"]) {
    const missing = await adapter.normalize(episode(key, 1), connection);
    assert.equal(groupReconciliationRecords([{ ...missing, source: "provider" }]).ambiguous[0].reason, "missing_verified_id");
  }
  const movie = await adapter.normalize({ type: "movie", ratingKey: "show1", title: "Film" }, connection);
  assert.equal(movie.media.ids.imdb, "tt0149460");
});

test("episode-scope IDs are never compared with series IDs; unclassifiable scope is ambiguous", () => {
  const provider = { source: "provider", itemId: "p", media: { type: "episode", title: "Futurama", season: 1, episode: 1, idScope: "series",
    ids: { imdb: "tt0149460", tvdb: "73871" }, episodeIds: { imdb: "tt0584449" } } };
  // Plekt row holding the episode imdb id plus the series tvdb id: the episode id is reclassified.
  const plekt = { source: "plekt", media: { media_type: "episode", title: "Futurama", season: 1, episode: 1, imdb_id: "tt0584449", tvdb_id: "73871" } };
  const joined = groupReconciliationRecords([provider, plekt]);
  assert.equal(joined.ambiguous.length, 0);
  assert.equal(joined.groups.length, 1);
  assert.equal(joined.groups[0].records.length, 2);
  // Unknown scope that matches no provider episode ID and clashes: ambiguous, not conflicting.
  const odd = { source: "plekt", media: { media_type: "episode", title: "Futurama", season: 1, episode: 1, imdb_id: "tt9999999", tvdb_id: "73871" } };
  const clash = groupReconciliationRecords([provider, odd]);
  assert.equal(clash.groups.length, 0);
  assert.equal(clash.ambiguous[0].reason, "unclassified_id_scope");
  // Two declared series-scope records that clash remain a true conflict.
  const second = { ...provider, media: { ...provider.media, ids: { imdb: "tt1", tvdb: "73871" } } };
  assert.equal(groupReconciliationRecords([provider, second]).ambiguous[0].reason, "conflicting_verified_ids");
});
