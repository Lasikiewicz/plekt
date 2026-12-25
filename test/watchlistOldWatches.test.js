import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

// Item 89: an imported old watch must never remove a title from the person's Plex watchlist.
makeTempDataDir("plekt-watchlist-old-watches-");

const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/personalWatchlistRepository.js");
const { normalizePersonalWatchlistMedia } = await import("../server/src/utils/personalWatchlistIdentity.js");
const { runWatchlistSync, processWatchlistQueue } = await import("../server/src/utils/personalWatchlistSync.js");
const { batchInsertWatchRecords, insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { createWatchlistRestoreRevision } = await import("../server/src/utils/backup.js");

const originalFetch = globalThis.fetch;
const config = {
  plex: { baseUrl: "https://plex.example", accountToken: "account-secret" },
  watchlistSync: { enabled: true, providers: { plex: { enabled: true, representation: "native", writeEnabled: true } } },
};
const scope = repo.watchlistProviderScope("plex", config, config.watchlistSync.providers.plex);

let plexList = [];
let removals = [];
let failWrites = false;
globalThis.fetch = async (url) => {
  const address = String(url);
  if (address.includes("removeFromWatchlist")) {
    const key = new URL(address).searchParams.get("ratingKey");
    removals.push(key);
    if (failWrites) return new Response("busy", { status: 500 });
    plexList = plexList.filter((item) => item.ratingKey !== key);
    return new Response(null, { status: 204 });
  }
  if (address.includes("/library/sections/watchlist")) {
    return new Response(JSON.stringify({ MediaContainer: { Metadata: plexList, totalSize: plexList.length } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ MediaContainer: { Metadata: [] } }), { status: 200, headers: { "content-type": "application/json" } });
};

test.after(() => { globalThis.fetch = originalFetch; db.close(); });
test.beforeEach(() => {
  plexList = []; removals = []; failWrites = false;
  for (const table of ["personal_watchlist", "personal_watchlist_mutations", "personal_watchlist_provider_items", "personal_watchlist_sync_queue", "personal_watchlist_sync_runs", "watch_history", "playstate"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  repo.clearWatchlistRestorePending();
});

const plexEntry = (id, title) => ({ type: "movie", ratingKey: `plex-${id}`, title, guid: `tmdb://${id}`, year: 2015, watchlistedAt: Math.floor(Date.parse("2024-03-01T00:00:00Z") / 1000) });
const mediaFor = (id, title) => normalizePersonalWatchlistMedia({ type: "movie", title, tmdb_id: String(id) });
const importedWatch = (id, title, watchedAt = "2019-05-01T20:00:00.000Z") => ({ title, media_type: "movie", tmdb_id: String(id), watched_at: watchedAt, source: "trakt_import", sync_action: "watched" });
const sync = (mode = "reconcile") => runWatchlistSync({ mode, config });

// What a version before this fix stored for the import of a watch of an unlisted title.
function storeOldRemoval(id, title, { origin = "watched", createdAt = Date.now() } = {}) {
  const media = mediaFor(id, title);
  const revision = repo.getWatchlistRevision() + 1;
  db.prepare("UPDATE personal_watchlist_meta SET revision = ? WHERE id = 1").run(revision);
  db.prepare(`INSERT INTO personal_watchlist_mutations (id, media_key, media_json, desired_state, origin, reason, canonical_revision, event_fingerprint, source_timestamp, created_at, tombstone, applied_at)
    VALUES (?, ?, ?, 'absent', ?, 'completed_watch', ?, ?, ?, ?, 1, ?)`)
    .run(`old-${revision}`, media.media_key, JSON.stringify(media), origin, revision, `old:${revision}`, Date.parse("2019-05-01"), createdAt, createdAt);
  return { media, revision };
}

for (const [name, store] of [
  ["batch import", (record) => batchInsertWatchRecords([record], { source: "trakt_import", prefetch: false })],
  ["single insert", (record) => insertWatchRecord(record, { prefetch: false })],
]) {
  test(`an old watch stored by ${name} leaves the Plex entry alone and the first sync adds it to Plekt`, async () => {
    plexList = [plexEntry(9001, "Old Watch")];
    await store(importedWatch(9001, "Old Watch"));
    assert.equal(repo.listWatchlistMutations().length, 0, "no removal is stored for a title that is not listed");
    await sync(); await sync();
    assert.deepEqual(removals, []);
    assert.equal(plexList.length, 1);
    assert.ok(repo.getCanonicalWatchlist(mediaFor(9001, "Old Watch")));
  });
}

test("a database that already holds the old removal record adds the title and sends no removal", async () => {
  plexList = [plexEntry(9002, "Held Record")];
  const { media } = storeOldRemoval(9002, "Held Record");
  await sync(); await sync();
  assert.deepEqual(removals, []);
  assert.ok(repo.getCanonicalWatchlist(media));
  assert.ok(repo.listWatchlistMutations().some((row) => row.origin === "watched"), "the old record is kept");
});

test("the same holds after a restore, also when an earlier restore already copied the old removal", async () => {
  plexList = [plexEntry(9003, "Restored"), plexEntry(9004, "Restored Twice")];
  const first = storeOldRemoval(9003, "Restored");
  storeOldRemoval(9004, "Restored Twice");
  const second = storeOldRemoval(9004, "Restored Twice", { origin: "restore" });
  createWatchlistRestoreRevision();
  await sync(); await sync();
  assert.deepEqual(removals, []);
  assert.ok(repo.getCanonicalWatchlist(first.media));
  assert.ok(repo.getCanonicalWatchlist(second.media));
});

test("a removal by hand survives a restore and a later import of an old watch", async () => {
  const media = mediaFor(9005, "Removed By Hand");
  repo.applyWatchlistMutation(media, "present", { origin: "local" });
  repo.applyWatchlistMutation(media, "absent", { origin: "local" });
  storeOldRemoval(9005, "Removed By Hand");
  createWatchlistRestoreRevision();
  plexList = [plexEntry(9005, "Removed By Hand")];
  await sync();
  assert.deepEqual(removals, ["plex-9005"]);
  assert.equal(repo.getCanonicalWatchlist(media), null);
});

for (const status of ["failed", "reauth_required", "pending"]) {
  test(`an unfounded removal left ${status} before the upgrade is not sent by Retry or the next sync`, async () => {
    plexList = [plexEntry(9006, "Queued Before")];
    const { media, revision } = storeOldRemoval(9006, "Queued Before");
    repo.upsertProviderWatchlistItem({ ...scope, media, providerItemId: "plex-9006", remoteState: "present" });
    repo.queueWatchlistMutationForProvider({ ...scope, media, desiredState: "absent", sourceMutationId: `old-${revision}`, canonicalRevision: revision });
    db.prepare("UPDATE personal_watchlist_sync_queue SET status = ?").run(status);
    await sync("retry");
    await sync();
    assert.deepEqual(removals, []);
    assert.ok(repo.getCanonicalWatchlist(media));
  });
}

test("the check just before sending also stops an unfounded removal", async () => {
  const { media, revision } = storeOldRemoval(9007, "Last Check");
  repo.upsertProviderWatchlistItem({ ...scope, media, providerItemId: "plex-9007", remoteState: "present" });
  repo.queueWatchlistMutationForProvider({ ...scope, media, desiredState: "absent", sourceMutationId: `old-${revision}`, canonicalRevision: revision });
  const result = await processWatchlistQueue({ config, provider: "plex" });
  assert.equal(result.claimed, 1);
  assert.deepEqual(removals, []);
  assert.equal(repo.listWatchlistQueue({ provider: "plex" }).length, 0);
});

test("a title watched while on the list is removed from both, and a second watch does not undo that", async () => {
  plexList = [plexEntry(9008, "Listed Then Watched")];
  await sync();
  const media = mediaFor(9008, "Listed Then Watched");
  assert.ok(repo.getCanonicalWatchlist(media));
  failWrites = true;
  await insertWatchRecord({ ...importedWatch(9008, "Listed Then Watched", new Date(Date.now() + 1000).toISOString()), source: "plex" }, { watchlistConfig: config, prefetch: false });
  assert.equal(repo.getCanonicalWatchlist(media), null);
  await sync();
  assert.deepEqual(removals, ["plex-9008"]);
  storeOldRemoval(9008, "Listed Then Watched");
  failWrites = false;
  await sync("retry");
  assert.deepEqual(removals, ["plex-9008", "plex-9008"], "a real removal is still retried");
  await sync();
  assert.equal(plexList.length, 0);
  assert.equal(repo.getCanonicalWatchlist(media), null);
});

test("a title removed and added again stays on both lists", async () => {
  plexList = [plexEntry(9009, "Added Again")];
  await sync();
  const media = mediaFor(9009, "Added Again");
  repo.applyWatchlistMutation(media, "absent", { origin: "local", config });
  repo.applyWatchlistMutation(media, "present", { origin: "local", config });
  await sync(); await sync();
  assert.deepEqual(removals, []);
  assert.ok(repo.getCanonicalWatchlist(media));
});

test("a listed title without any stored record is only removed by a watch newer than its entry", async () => {
  const media = mediaFor(9010, "Before Records");
  repo.applyWatchlistMutation(media, "present", { origin: "local" });
  db.prepare("DELETE FROM personal_watchlist_mutations").run();
  await insertWatchRecord(importedWatch(9010, "Before Records"), { prefetch: false });
  assert.ok(repo.getCanonicalWatchlist(media), "an old watch does not remove it");
  await insertWatchRecord(importedWatch(9010, "Before Records", new Date(Date.now() + 1000).toISOString()), { prefetch: false });
  assert.equal(repo.getCanonicalWatchlist(media), null);
  assert.equal(repo.getLatestWatchlistMutation(media.media_key)?.desired_state, "absent");
});

test("600 imported watches queue no removals", async () => {
  await batchInsertWatchRecords(Array.from({ length: 600 }, (_, index) => importedWatch(20000 + index, `Bulk ${index}`)), { source: "trakt_import", prefetch: false });
  for (let index = 0; index < 600; index += 1) storeOldRemoval(30000 + index, `Old Bulk ${index}`);
  await sync();
  assert.equal(repo.listWatchlistQueue({ provider: "plex", limit: 2000 }).length, 0);
  assert.deepEqual(removals, []);
});
