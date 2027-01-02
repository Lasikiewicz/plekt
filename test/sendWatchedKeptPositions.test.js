// Item 114: Send watched to servers leaves a title alone on a server where the person is part way through it, says so,
// and scheduled sync's repair leaves it alone afterwards.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { configFor } from "./leftOutTitlesHelpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

const { db } = await import("../server/src/db.js");
const { saveMediaConfig, loadMediaConfig } = await import("../server/src/utils/configStore.js");
const { previewBackfill, runBackfill } = await import("../server/src/utils/migrationBackfill.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { createPositionReader, listKeptPositions } = await import("../server/src/utils/keptPositions.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { exportCollectionPage, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { missingWatchesMarkup, missingWatchesText } = await import("../public/modules/add-missing-watches.js");
const { sendHistoryServerText } = await import("../public/modules/user-setup-logic.js");
const { transferOutcome } = await import("../public/modules/server-initial-sync.js");

const AT = "2021-05-17T20:30:00.000Z";
const HOUR = 3_600_000;
const film = (tmdb) => ({ type: "movie", title: `Film ${tmdb}`, ids: { tmdb: String(tmdb) } });
const items = new Map();
const marked = [];
const put = (id, tmdb, positionMs = 0) => items.set(id, { id, tmdb, played: false, positionMs });
const ops = {
  readState: async (_provider, _connection, id) => ({ played: items.get(id).played, positionMs: items.get(id).positionMs, durationMs: 2 * HOUR }),
  readPlayed: async (_provider, _connection, id) => items.get(id).played,
  markPlayed: async (_provider, _connection, { itemId }) => { marked.push(itemId); Object.assign(items.get(itemId), { played: true, positionMs: 0 }); return { status: "fulfilled", itemId, dateApplied: true }; },
};
const feed = (method) => (connection, options) => fakeAdapter({ libraries: { lib: [...items.values()].map((item) => ({ id: item.id, state: item.played ? "watched" : "unwatched", tmdb: item.tmdb })) } })[method](connection, options);
const adapter = { verifiesCompleteness: true, fetchPlayed: feed("fetchPlayed"), fetchUnplayed: feed("fetchUnplayed"),
  normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: film(item.tmdb) }) };
const deps = { clients: { listEmbyLibraries: async () => [{ id: "lib" }] }, adapters: { emby: adapter }, handlerDeps: { ops } };
const watch = async (tmdb, at = AT) => {
  await insertWatchRecord(mediaToWatchRecord({ ...film(tmdb), isValid: true, watched_at: at }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...film(tmdb), source: "plex" }, "watched", at, { skipInvalidate: true });
};
async function send(config, { isCancelled = async () => false } = {}) {
  const log = [];
  const { revision } = await previewBackfill(config, "emby-a", async () => false, { deps });
  const result = await runBackfill({ connectionId: "emby-a", revision, config, isCancelled, logger: (line) => log.push(line), deps: { ...deps, configRead: async () => config, backup: async () => {} } });
  return { result, log };
}
const inventory = () => [...items.values()].map((item) => ({ Id: item.id, Type: "Movie", Name: `Film ${item.tmdb}`, ProviderIds: { Tmdb: String(item.tmdb) }, UserData: { Played: item.played, PlaybackPositionTicks: item.positionMs * 10_000 } }));
async function repair(config) {
  const sent = [];
  await reconcileAvailableWatchedItems({ ...config, emby: { ...config.connections["emby-a"] } }, {
    clients: { emby: { fetch: async () => inventory() } }, positionReader: createPositionReader(ops),
    markWatched: async (media) => { sent.push(media.title); return { status: "success" }; },
  });
  return sent;
}

beforeEach(() => {
  items.clear(); marked.length = 0;
  for (const table of ["settings", "initial_sync_items", "left_out_titles", "watch_history", "playstate", "loop_keys", "media_connections"]) db.prepare(`DELETE FROM ${table}`).run();
});

test("a part-watched title keeps its place, is counted apart from already watched, and is named in the log", async () => {
  await watch(1); await watch(2); await watch(3); await watch(4);
  put("a", 1, HOUR); put("b", 2); put("c", 3, 20_000); put("d", 4); items.get("d").played = true;
  const { result, log } = await send(configFor({ "emby-a": "emby" }));
  assert.deepEqual(marked.sort(), ["b", "c"], "a few seconds do not count as part watched");
  assert.equal(items.get("a").positionMs, HOUR);
  assert.deepEqual(result, { confirmed: 2, already: 1, held: 0, leftOut: 0, keptPositions: 1 });
  assert.ok(log.some((line) => /^Film 1: part watched/i.test(line)), log.join("\n"));
  assert.match(log.at(-1), /2 added, 1 already watched, 0 held, 1 part watched\./);
});

test("scheduled repair leaves the kept title alone until its position is gone or it is watched again", async () => {
  await watch(1); put("a", 1, HOUR);
  const config = configFor({ "emby-a": "emby" });
  assert.deepEqual(await repair(config), ["Film 1"], "nothing protects it before the send");
  await send(config);
  assert.deepEqual(await repair(config), []);
  const saved = exportCollectionPage("initialSyncItems").documents;
  importCollectionBatch("initialSyncItems", saved, { reset: true });
  assert.deepEqual(await repair(config), [], "a restored backup keeps the protection");
  items.get("a").positionMs = 0;
  assert.deepEqual(await repair(config), ["Film 1"], "the position is gone");
  items.get("a").positionMs = HOUR;
  await watch(1, new Date(Date.now() + 1000).toISOString());
  assert.deepEqual(await repair(config), ["Film 1"], "a watch from after the send goes everywhere");
});

test("a later send that marks the title ends its protection, and a repeat send lists it once", async () => {
  await watch(1); put("a", 1, HOUR);
  const config = configFor({ "emby-a": "emby" });
  await send(config); await send(config);
  assert.equal(listKeptPositions().length, 1);
  items.get("a").positionMs = 0;
  assert.equal((await send(config)).result.confirmed, 1);
  assert.equal(listKeptPositions().length, 0);
});

test("both windows say the title was not marked and why", () => {
  const server = { connectionId: "e", provider: "emby", label: "Emby", libraries: [], reason: "", status: "completed", confirmed: 2, already: 1, held: 0, keptPositions: 1 };
  assert.equal(missingWatchesText(server).text, "2 sent");
  assert.match(missingWatchesMarkup({ servers: [server] }), /1 title not marked watched because it is part watched there, so the position was kept\./);
  assert.equal(sendHistoryServerText(server), "2 sent, 1 already watched, 1 not marked because it is part watched there.");
  assert.equal(transferOutcome(server), "2 added, 1 already watched, 0 held, 1 not marked because it is part watched there.");
});

test("every held title is counted and named with the server, also past twenty and without any id", async () => {
  for (let n = 1; n <= 22; n += 1) {
    const bare = { type: "movie", title: `Bare ${n}`, ids: {} };
    await insertWatchRecord(mediaToWatchRecord({ ...bare, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
    await upsertPlaystateForMedia({ ...bare, source: "plex" }, "watched", AT, { skipInvalidate: true });
  }
  // The server's copy of film 5 carries another IMDb id than Plekt's.
  await insertWatchRecord(mediaToWatchRecord({ ...film(5), ids: { tmdb: "5", imdb: "tt0000005" }, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...film(5), ids: { tmdb: "5", imdb: "tt0000005" }, source: "plex" }, "watched", AT, { skipInvalidate: true });
  put("e", 5);
  const normalize = adapter.normalize;
  adapter.normalize = async (item) => ({ ...await normalize(item), media: { ...film(5), ids: { tmdb: "5", imdb: "tt0000009" } } });
  try {
    const config = configFor({ "emby-a": "emby" });
    assert.equal((await previewBackfill(config, "emby-a", async () => false, { deps })).held, 23);
    const { result, log } = await send(config);
    assert.equal(result.held, 23, log.join("\n"));
    assert.deepEqual(marked, []);
    const held = log.filter((line) => line.startsWith("Held: "));
    assert.equal(held.length, 23);
    assert.match(held.find((line) => line.startsWith('Held: "Bare 22"')), /was not sent to .+\. Plekt has no IMDb, TMDB or TVDB id/);
    assert.match(held.find((line) => line.startsWith('Held: "Film 5"')), /was not sent to .+ambiguous.+ It was confused with "Film 5" \(.*tt0000005/);
    assert.match(log.at(-1), /23 held\./);
  } finally {
    adapter.normalize = normalize;
  }
});
