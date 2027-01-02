// Bug 191 step 3: watches removed by mistake are listed and restored in Plekt only.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-lost-watches-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { recordWatchAuditEvent, pruneExpiredWatchAuditEvents } = await import("../server/src/utils/watchAudit.js");
const { listLostWatches, restoreLostWatches, saveLostWatchCandidates } = await import("../server/src/utils/lostWatches.js");
const { isRestoredOnly, isRestoreHeldShow } = await import("../server/src/utils/lostWatchHolds.js");
const { readWatchIndex } = await import("../server/src/utils/playlistWatched.js");
const { finishedMirrorShows } = await import("../server/src/utils/upNextMirror.js");
const { refreshProviderRail } = await import("../server/src/utils/upNextProviderSync.js");
const { syncCanonicalPlaystate } = await import("../server/src/utils/syncOrchestrator.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { applyWatchedStateToNewItem } = await import("../server/src/routes/newItemSync.js");
const { markProblem } = await import("../server/src/utils/managedProfileSend.js");
const { planUpNextMirrorHides } = await import("../server/src/utils/upNextMirror.js");
const { normalizeUpNextCandidate } = await import("../server/src/utils/upNextIdentity.js");
const { getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { handleLostWatches, handleLostWatchRestore } = await import("../server/src/routes/lostWatches.js");

const FILM_KEY = "movie:none:none:title:-";
const EPISODE_KEY = "episode:1:2:title:-";
const AT = "2026-05-17T20:30:00.000Z";

let realFetch = globalThis.fetch;
const requests = [];
beforeEach(() => {
  for (const table of ["watch_history", "playstate", "playback_progress", "watch_audit_events", "lost_watch_candidates", "runtime_state",
    "deleted_watch_suppressions", "companion_deletions", "tracker_write_intents", "personal_watchlist_mutations", "personal_watchlist_sync_queue"]) db.prepare(`DELETE FROM ${table}`).run();
  requests.length = 0;
  globalThis.fetch = async (input) => { requests.push(String(input?.url || input)); return new Response("{}", { status: 200 }); };
});
test.after(() => { globalThis.fetch = realFetch; });

// A row as version 2.8.0 stored it: every non-Latin title under one key.
function oldRow(title, { key = FILM_KEY, at = AT, type = "movie", season, episode, showTitle, source = "jellyfin" } = {}) {
  const { id } = repo.insertWatchRecordSync({ title, media_type: type, watched_at: at, source, season, episode, show_title: showTitle,
    sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: settled" }, { plektOnly: true });
  db.prepare("UPDATE watch_history SET media_key = ? WHERE id = ?").run(key, id);
  return id;
}

// What 2.8.0 wrote after deleting the rows under a shared key: the marker of the title the user meant.
const marker = (title, { key = FILM_KEY, type = "movie", season, episode } = {}) => recordWatchAuditEvent({
  eventType: "history_state_recorded", action: "unwatched", mediaKey: key, mediaType: type, title, season, episode, source: "manual",
});

function bug191Film({ lost = "Брат", meant = "Тайна", at = AT } = {}) {
  const id = oldRow(lost, { at });
  repo.deleteWatchRecordByIdSync(id);
  marker(meant);
  return id;
}

const listed = () => listLostWatches().rows.map((row) => row.title);

test("a film and an episode removed by another title's unwatch are listed", () => {
  bug191Film();
  const episode = oldRow("Кухня - S01E02", { key: EPISODE_KEY, type: "episode", season: 1, episode: 2, showTitle: "Кухня" });
  repo.deleteWatchRecordByIdSync(episode);
  marker("Сваты - S01E02", { key: EPISODE_KEY, type: "episode", season: 1, episode: 2 });

  const found = listLostWatches();
  assert.deepEqual(found.rows.map((row) => row.title).sort(), ["Брат", "Кухня - S01E02"]);
  const film = found.rows.find((row) => row.title === "Брат");
  assert.equal(film.removedWith, "Тайна");
  assert.equal(film.watchedAt, AT);
  assert.equal(film.source, "jellyfin");
  const show = found.rows.find((row) => row.episode === 2);
  assert.equal(show.showTitle, "Кухня");
  assert.ok(found.coveredFrom > 0);
});

test("deliberate removals are not listed", async () => {
  // The same title, punctuated differently by the server that unwatched it.
  repo.deleteWatchRecordByIdSync(oldRow("Брат: начало"));
  marker("Брат - начало");
  // A delete with no unwatch marker under its key.
  repo.deleteWatchRecordByIdSync(oldRow("Сталкер", { key: "movie:none:none:title:--" }));
  assert.deepEqual(listed(), []);
});

test("date deletes, duplicate cleanup and a watch already present are not listed", async () => {
  await repo.deleteWatchDate(oldRow("Брат"));
  marker("Тайна");
  await repo.deleteWatchDates([oldRow("Сталкер", { at: "2026-05-18T20:30:00.000Z" })]);
  marker("Тайна");
  bug191Film({ lost: "Левиафан", at: "2026-05-19T20:30:00.000Z" });
  oldRow("Левиафан", { key: "movie:none:none:title:u." + "a".repeat(32), at: "2026-05-19T20:30:00.000Z" });
  assert.deepEqual(listed(), []);
});

test("an echoed row of a date delete is listed when the picked row names another title", () => {
  const record = { id: "echo", title: "Брат", media_type: "movie", watched_at: AT, source: "emby", media_key: FILM_KEY };
  const event = (title, details, row) => recordWatchAuditEvent({ eventType: "history_deleted", mediaKey: FILM_KEY, mediaType: "movie", title, details,
    payload: { record: row, operation: "delete_watch_date" } });
  event("Тайна", "A single watch date was deleted from Plekt history.", { ...record, id: "picked", title: "Тайна" });
  event("Брат", "An echoed duplicate row chained to the deleted watch date was removed with it.", record);
  assert.deepEqual(listed(), ["Брат"]);
});

test("a title marked unwatched later stays off the list and cannot be restored", async () => {
  bug191Film();
  const [row] = listLostWatches().rows;
  marker("Брат", { key: "movie:none:none:title:u." + "b".repeat(32) });
  assert.deepEqual(listed(), []);
  assert.deepEqual(await restoreLostWatches([row.id]), { ok: true, restored: 0, skipped: 1 });
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_history").pluck().get(), 0);
});

test("restoring adds one settled row in Plekt only, and a repeat adds none", async () => {
  const originalId = bug191Film();
  const [row] = listLostWatches().rows;
  const newKey = repo.mediaKeyFor({ title: "Брат", type: "movie" });
  assert.match(newKey, /:title:u\./);
  db.prepare("INSERT INTO deleted_watch_suppressions (source, identity_key, watched_at, deleted_at) VALUES ('jellyfin', ?, ?, 1)").run(`media:${newKey}`, AT);
  db.prepare("INSERT INTO deleted_watch_suppressions (source, identity_key, watched_at, deleted_at) VALUES ('jellyfin', ?, ?, 1)").run(`media:${FILM_KEY}`, AT);

  assert.deepEqual(await restoreLostWatches([row.id, "no-such-id"]), { ok: true, restored: 1, skipped: 1 });
  assert.deepEqual(await restoreLostWatches([row.id]), { ok: true, restored: 0, skipped: 1 });

  const rows = db.prepare("SELECT * FROM watch_history").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, originalId);
  assert.equal(rows[0].media_key, newKey);
  assert.equal(rows[0].watched_at, AT);
  assert.match(rows[0].sync_dispatch_telemetry, /Dispatch status: settled/);
  assert.match(rows[0].sync_dispatch_telemetry, /Restored in Plekt only/);
  const state = db.prepare("SELECT * FROM playstate WHERE media_key = ?").get(newKey);
  assert.equal(state.state, "watched");
  assert.equal(state.watched_at, AT);
  assert.equal(db.prepare("SELECT COUNT(*) FROM deleted_watch_suppressions").pluck().get(), 0);
  for (const table of ["tracker_write_intents", "personal_watchlist_mutations", "personal_watchlist_sync_queue"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0, table);
  }
  assert.equal(db.prepare("SELECT COUNT(*) FROM watch_audit_events WHERE event_type = 'history_restored'").pluck().get(), 1);
  const after = listLostWatches();
  assert.deepEqual([after.total, after.restored], [0, 1]);
  // The retry queue of a later scheduled cycle leaves the row alone.
  const config = { emby: { baseUrl: "http://emby.test", apiKey: "k", userId: "u" }, jellyfin: { baseUrl: "http://jelly.test", apiKey: "k", userId: "u" },
    plex: { baseUrl: "http://plex.test", token: "t" } };
  await syncPendingManualDispatches(config, createLoopStore(), () => {});
  assert.equal(requests.length, 0);
});

test("a restored watch is held back from everything that sends by itself", async () => {
  bug191Film();
  await restoreLostWatches([listLostWatches().rows[0].id]);
  const film = { type: "movie", title: "Брат", ids: { tmdb: "1" } };
  assert.equal(isRestoredOnly(film), true);
  assert.equal(isRestoredOnly({ type: "movie", title: "Тайна" }), false);
  const sent = await syncCanonicalPlaystate({ ...film, isValid: true, source: "emby" }, {}, null, "watched", { automatic: true });
  assert.equal(sent.skipped, true);
  assert.match(sent.details, /Restored in Plekt only/);
  // A restored row that has gained an ID still does not count for playlists.
  db.prepare("UPDATE watch_history SET tmdb_id = '1'").run();
  assert.equal(readWatchIndex().movie({ tmdb: "1" }), false);

  // Availability check: a copy that reads unplayed is not marked.
  const marked = [];
  const emby = { emby: { baseUrl: "http://emby.test", apiKey: "k", userId: "u" }, plex: { disabled: true }, jellyfin: { disabled: true } };
  const copy = { Id: "m1", Type: "Movie", Name: "Брат", ProviderIds: {}, UserData: { Played: false, PlayCount: 0 } };
  const checkLibrary = () => reconcileAvailableWatchedItems(emby, { clients: { emby: { fetch: async () => [copy] } },
    markWatched: async (media) => { marked.push(media.title); return { status: "success" }; } });
  const availability = await checkLibrary();
  assert.deepEqual([availability.scanned, marked.length], [1, 0]);

  // A newly added item is not marked either.
  const added = await applyWatchedStateToNewItem({ source: "emby", type: "movie", title: "Брат", ids: {}, itemId: "m1" }, emby);
  assert.equal(added.applied, false);
  assert.match(added.reason, /Restored in Plekt only/);

  // A move from a Plex managed user sends no mark for it.
  const move = () => markProblem({ key: "5", media: { type: "movie", title: "Брат", ids: {} }, play: {} }, {}, []);
  assert.equal(move(), "unwatched");

  // Mirror does not hide it as finished.
  const now = Date.now();
  const row = { provider_item_id: "m1", media_type: "movie", title: "Брат", position_ms: 0, updated_at: 0 };
  const hides = () => planUpNextMirrorHides({ provider: "emby", visible: [row], builtAt: now, now: now + 3_600_000,
    prior: [{ ...normalizeUpNextCandidate(row), observed_at: now - 86_400_000 }] });
  assert.deepEqual(hides(), []);
  assert.equal(requests.filter((url) => /PlayedItems|UserData|scrobble/.test(url)).length, 0);

  // A real watch of the film releases it.
  oldRow("Брат", { at: new Date(Date.now() + 1000).toISOString() });
  assert.equal(isRestoredOnly(film), false);
  await checkLibrary();
  assert.deepEqual(marked, ["Брат"]);
  assert.notEqual(move(), "unwatched");
  assert.deepEqual(hides().map((hide) => hide.reason), ["Finished"]);
  assert.equal(readWatchIndex().movie({ tmdb: "1" }), false, "the restored row itself still does not count");
});

test("the show hold ends with the user's next watch or unwatch, or when the restored watch is removed", async () => {
  const key = "episode:1:1:title:-";
  const episode = { key, type: "episode", season: 1, episode: 1, showTitle: "Кухня" };
  const restore = async () => {
    db.prepare("DELETE FROM watch_history").run();
    db.prepare("DELETE FROM playstate").run();
    db.prepare("DELETE FROM lost_watch_candidates").run();
    db.prepare("DELETE FROM watch_audit_events").run();
    db.prepare("DELETE FROM runtime_state").run();
    repo.deleteWatchRecordByIdSync(oldRow("Кухня - S01E01", episode));
    marker("Сваты - S01E01", episode);
    await restoreLostWatches([listLostWatches().rows[0].id]);
    assert.equal(isRestoreHeldShow({ show_title: "Кухня" }), true);
  };
  const later = () => new Date(Date.now() + 1000).toISOString();
  const add = (patch) => repo.insertWatchRecordSync({ title: "Кухня - S01E02", show_title: "Кухня", media_type: "episode", season: 1, episode: 2,
    sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: settled", ...patch }, { plektOnly: true });
  const held = () => { db.prepare("UPDATE watch_history SET created_at = created_at + 5 WHERE title LIKE '%S01E02'").run(); return isRestoreHeldShow({ show_title: "Кухня" }); };

  await restore();
  add({ source: "trakt_import", watched_at: AT });
  assert.equal(held(), true, "an imported older play does not release it");
  add({ source: "plex", watched_at: later() });
  assert.equal(held(), false);

  await restore();
  add({ source: "manual", watched_at: AT });
  assert.equal(held(), false, "a watch entered by hand with an old date");

  await restore();
  add({ source: "manual", watched_at: later(), sync_action: "unwatched" });
  assert.equal(held(), false);

  await restore();
  await repo.deleteWatchRecordById(db.prepare("SELECT id FROM watch_history").pluck().get());
  assert.equal(isRestoreHeldShow({ show_title: "Кухня" }), false);
});

test("the rail refresh does not restamp a server for a restored show, and resumes after a new watch", async () => {
  const lost = oldRow("Unwatch Race - S01E01", { key: "episode:1:1:title:-", type: "episode", season: 1, episode: 1, showTitle: "Unwatch Race" });
  repo.deleteWatchRecordByIdSync(lost);
  marker("Сваты - S01E01", { key: "episode:1:1:title:-", type: "episode", season: 1, episode: 1 });
  await restoreLostWatches([listLostWatches().rows[0].id]);
  assert.equal(isRestoreHeldShow({ show_title: "Unwatch Race" }), true);
  // Mirror does not hide the show's next episode as finished either.
  const now = Date.now();
  const row = { provider_item_id: "e2", media_type: "episode", title: "Unwatch Race - S01E02", show_title: "Unwatch Race", season: 1, episode: 2, show_tmdb_id: "77", position_ms: 0, updated_at: 0 };
  const hides = () => planUpNextMirrorHides({ provider: "emby", visible: [row], builtAt: now, now: now + 3_600_000,
    prior: [{ ...normalizeUpNextCandidate(row), observed_at: now - 86_400_000 }], finished: [{ show_tmdb_id: "77" }] }).map((hide) => hide.reason);
  assert.deepEqual(hides(), []);

  const writes = [];
  const episodes = [
    { Id: "e1", Type: "Episode", Name: "E1", SeriesName: "Unwatch Race", ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: "2025-01-01", UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: "2025-01-03T10:00:00.000Z" } },
    { Id: "e2", Type: "Episode", Name: "E2", SeriesName: "Unwatch Race", ParentIndexNumber: 1, IndexNumber: 2, PremiereDate: "2025-01-02", UserData: { Played: false, PlaybackPositionTicks: 0 } },
  ];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (String(options.method || "GET").toUpperCase() !== "GET") { writes.push(url.pathname); return new Response(null, { status: 204 }); }
    let body = { Items: [] };
    if (url.searchParams.get("AnyProviderIdEquals")) body = { Items: [{ Id: "series", Type: "Series", Name: "Unwatch Race", ProviderIds: { Tmdb: "77" } }] };
    else if (url.searchParams.get("ParentId") === "series") body = { Items: episodes, TotalRecordCount: 2 };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const run = () => refreshProviderRail({
    provider: "jellyfin",
    config: { jellyfin: { baseUrl: "http://jelly.test", apiKey: "key", userId: "user" } },
    targets: [{ providerItemId: "e2", item: { media_type: "episode", title: "Unwatch Race - S01E02", show_title: "Unwatch Race", season: 1, episode: 2, show_tmdb_id: "77", position_ms: 0 } }],
  });

  const held = await run();
  assert.equal(held.refreshed_count, 0);
  assert.match(held.results[0].reason, /restored in Plekt only/);
  assert.deepEqual(writes, []);

  // Control: a newer watch of the show releases the hold and the same refresh writes.
  oldRow("Unwatch Race - S01E01", { key: "episode:1:1:title:unwatchrace", type: "episode", season: 1, episode: 1, showTitle: "Unwatch Race", at: new Date(Date.now() + 1000).toISOString() });
  await run();
  assert.ok(writes.length > 0);
  assert.deepEqual(hides(), ["Finished"]);
});

test("saved candidates outlive log retention", () => {
  bug191Film();
  assert.equal(saveLostWatchCandidates(), 1);
  assert.equal(saveLostWatchCandidates(), 0);
  assert.equal(pruneExpiredWatchAuditEvents(Date.now() + 100 * 86_400_000, { retentionDays: 0 }), 0);
  assert.ok(listLostWatches().coveredFrom <= Date.now());
  assert.ok(pruneExpiredWatchAuditEvents(Date.now() + 100 * 86_400_000, { retentionDays: 90 }) > 0);
  const after = listLostWatches();
  assert.equal(after.total, 1);
  assert.equal(after.coveredFrom, after.rows[0].removedAt);
});

test("a full backup keeps the list and the holds", async () => {
  bug191Film();
  await restoreLostWatches([listLostWatches().rows[0].id]);
  bug191Film({ lost: "Сталкер", at: "2026-05-18T20:30:00.000Z" });
  saveLostWatchCandidates();
  const documents = JSON.parse(JSON.stringify(getFullBackup("test").collections.lostWatchCandidates));
  db.prepare("DELETE FROM lost_watch_candidates").run();
  importCollectionBatch("lostWatchCandidates", documents, { reset: true });
  assert.deepEqual(listed(), ["Сталкер"]);
  assert.equal(isRestoredOnly({ type: "movie", title: "Брат" }), true);
});

test("the routes refuse a caller who is not signed in", async () => {
  for (const [handler, method] of [[handleLostWatches, "GET"], [handleLostWatchRestore, "POST"]]) {
    const res = { code: 0, status(code) { this.code = code; return this; }, set() { return this; }, setHeader() {}, send() { return this; } };
    await handler({ method, headers: {}, query: {}, body: { ids: ["x"] }, socket: {}, get: () => "" }, res);
    assert.ok([401, 403].includes(res.code), `${method} answered ${res.code}`);
  }
});

// A name with no letters or digits compares by its stored key, as everywhere else: two of them are not one title.
test("wordless titles are told apart, for a film and an episode", async () => {
  bug191Film({ lost: "???", meant: "!!!" });
  const episode = oldRow("??? - S01E02", { key: EPISODE_KEY, type: "episode", season: 1, episode: 2, showTitle: "???" });
  repo.deleteWatchRecordByIdSync(episode);
  marker("!!! - S01E02", { key: EPISODE_KEY, type: "episode", season: 1, episode: 2 });
  assert.deepEqual(listed().sort(), ["???", "??? - S01E02"]);

  // Another wordless title watched at the same moment is not this watch.
  oldRow("…", { key: "movie:none:none:title:other" });
  assert.ok(listed().includes("???"));

  const rows = listLostWatches().rows;
  assert.equal((await restoreLostWatches(rows.map((row) => row.id))).restored, 2);
  assert.equal(isRestoredOnly({ media_type: "movie", title: "???" }), true);
  assert.equal(isRestoredOnly({ media_type: "movie", title: "!!!" }), false);
  assert.equal(isRestoreHeldShow({ show_title: "???" }), true);
  assert.equal(isRestoreHeldShow({ show_title: "!!!" }), false);
});

// One server lists both spellings, so they are two titles (decision 96), and unwatching one removed the other's watch.
test("a watch removed with a title spelled with other punctuation on the same server is listed", async () => {
  const removeTogether = (rows, meant, options = {}) => {
    for (const id of rows) repo.deleteWatchRecordByIdSync(id);
    marker(meant, options);
  };
  removeTogether([oldRow("けいおん!"), oldRow("けいおん!!")], "けいおん!");
  const episode = { key: EPISODE_KEY, type: "episode", season: 1, episode: 2 };
  removeTogether([
    oldRow("らき!すた - S01E02", { ...episode, showTitle: "らき!すた" }),
    oldRow("らき!!すた - S01E02", { ...episode, showTitle: "らき!!すた" }),
  ], "らき!すた - S01E02", episode);

  // The one the user unwatched stays off the list, even though both were watched at one moment.
  assert.deepEqual(listed().sort(), ["けいおん!!", "らき!!すた - S01E02"]);
  const ids = listLostWatches().rows.map((row) => row.id);
  assert.deepEqual(await restoreLostWatches(ids), { ok: true, restored: 2, skipped: 0 });
  assert.equal(db.prepare("SELECT media_key FROM watch_history WHERE title = 'けいおん!!'").pluck().get(), repo.mediaKeyFor({ title: "けいおん!!", type: "movie" }));
});

test("a later unwatch of that exact spelling takes it off the list", () => {
  for (const id of [oldRow("けいおん!"), oldRow("けいおん!!")]) repo.deleteWatchRecordByIdSync(id);
  marker("けいおん!");
  assert.deepEqual(listed(), ["けいおん!!"]);
  marker("けいおん!!", { key: "movie:none:none:title:u." + "c".repeat(32) });
  assert.deepEqual(listed(), []);
});

test("one title punctuated differently on two servers is not listed", () => {
  const rows = [oldRow("けいおん!", { source: "jellyfin" }), oldRow("けいおん!!", { source: "emby" })];
  for (const id of rows) repo.deleteWatchRecordByIdSync(id);
  marker("けいおん!");
  assert.deepEqual(listed(), []);
});
