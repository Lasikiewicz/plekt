// Item 103: a title the person is part way through on a server keeps its position there during the first sync, and
// scheduled sync's repair leaves it alone while the position is still there.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { configFor, destinationsOf } from "./leftOutTitlesHelpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/initialSyncStore.js");
const { runInitialDestination } = await import("../server/src/utils/initialOutwardSync.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { createPositionReader, isPartWatched, listKeptPositions } = await import("../server/src/utils/keptPositions.js");
const { readState } = await import("../server/src/utils/syncWizardProviderOps.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { transferLineMarkup } = await import("../public/modules/initial-sync.js");

const AT = "2021-05-17T20:30:00.000Z";
const HOUR = 3_600_000;
const film = (tmdb) => ({ type: "movie", title: `Film ${tmdb}`, ids: { tmdb: String(tmdb) } });
const items = new Map();
const marked = [];
let listReads = 0;
const put = (id, tmdb, positionMs = 0) => items.set(id, { id, tmdb, played: false, positionMs });
const ops = {
  readState: async (provider, _connection, id) => ({ played: items.get(id).played, positionMs: provider === "silo" ? 0 : items.get(id).positionMs, durationMs: 2 * HOUR }),
  readPlayed: async (_provider, _connection, id) => items.get(id).played,
  readSiloPositions: async () => { listReads += 1; return new Map([...items.values()].filter((item) => item.positionMs).map((item) => [item.id, { positionMs: item.positionMs, durationMs: 2 * HOUR }])); },
  markPlayed: async (_provider, _connection, { itemId }) => { marked.push(itemId); Object.assign(items.get(itemId), { played: true, positionMs: 0 }); return { status: "fulfilled", itemId, dateApplied: true }; },
};
const feed = (method) => (connection, options) => fakeAdapter({ libraries: { lib: [...items.values()].map((item) => ({ id: item.id, state: item.played ? "watched" : "unwatched", tmdb: item.tmdb })) } })[method](connection, options);
const adapter = { verifiesCompleteness: true, fetchPlayed: feed("fetchPlayed"), fetchUnplayed: feed("fetchUnplayed"),
  normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: film(item.tmdb) }) };
const watch = async (tmdb, at = AT) => {
  await insertWatchRecord(mediaToWatchRecord({ ...film(tmdb), isValid: true, watched_at: at }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...film(tmdb), source: "plex" }, "watched", at, { skipInvalidate: true });
};
async function firstSync(provider) {
  const config = configFor({ [`${provider}-a`]: provider });
  if (provider === "plex") config.connections["plex-a"].historicalWatchedSync = true;
  const [destination] = destinationsOf(config);
  assert.equal(destination.reason, "", "the fixture server is ready");
  store.saveInitialSync({ id: "job", status: "running", startedAt: Date.now() - 1000, destinations: [{ ...destination, status: "waiting", items: [] }] });
  await runInitialDestination("job", destination, { configRead: async () => config, backup: async () => ({ name: "b" }), verifyBackup() {}, pushDeps: { clients: Object.fromEntries(["Plex", "Emby", "Jellyfin", "Silo"].map((name) => [`list${name}Libraries`, async () => [{ id: "lib" }]])), adapters: { [provider]: adapter }, handlerDeps: { ops } } });
  store.finalizeInitialSync("job");
  return config;
}

beforeEach(() => {
  items.clear(); marked.length = 0; listReads = 0;
  for (const table of ["settings", "initial_sync_items", "left_out_titles", "watch_history", "playstate", "loop_keys", "media_connections"]) db.prepare(`DELETE FROM ${table}`).run();
});

for (const provider of ["plex", "emby", "jellyfin", "silo"]) {
  test(`${provider}: a part-watched title keeps its position, the rest are sent, and nothing is left waiting`, async () => {
    await watch(1); await watch(2); await watch(3);
    put("a", 1, HOUR); put("b", 2); put("c", 3, 20_000);
    await firstSync(provider);
    assert.deepEqual(marked.sort(), ["b", "c"], "a few seconds do not count as part watched");
    assert.equal(items.get("a").positionMs, HOUR);
    const summary = store.initialSyncSummary();
    assert.equal(summary.status, "completed", JSON.stringify(summary.destinations));
    assert.equal(store.initialSyncHoldsScheduledSync(), false);
    const [entry] = summary.destinations;
    assert.deepEqual([entry.confirmed, entry.already, entry.keptPositions, entry.held, entry.remaining], [2, 0, 1, 0, 0]);
    assert.match(transferLineMarkup(entry, summary.holds), /2 added · 0 already there\. 1 not marked: you are part way through it there, so the position was kept\./);
    if (provider === "silo") assert.equal(listReads, 1, "Silo's list is read once, not per title");
  });
}

test("one copy with a position keeps every copy of the title on that server", async () => {
  await watch(1); put("a", 1); put("b", 1, HOUR);
  await firstSync("emby");
  assert.deepEqual(marked, []);
  assert.equal(store.initialSyncSummary().destinations[0].keptPositions, 2);
});

const inventory = () => [...items.values()].map((item) => ({ Id: item.id, Type: "Movie", Name: `Film ${item.tmdb}`, ProviderIds: { Tmdb: String(item.tmdb) }, UserData: { Played: item.played, PlaybackPositionTicks: item.positionMs * 10_000 } }));
const repair = async (config) => {
  const sent = [];
  await reconcileAvailableWatchedItems({ ...config, emby: { ...config.connections["emby-a"] } }, {
    clients: { emby: { fetch: async () => inventory() } }, positionReader: createPositionReader(ops),
    markWatched: async (media) => { sent.push([media.title, media.syncTargetConnections?.map((target) => target.connectionId) ?? null]); return { status: "success" }; },
  });
  return sent;
};

test("scheduled repair leaves a kept title alone until its position is gone or it is watched again", async () => {
  await watch(1); await watch(2); put("a", 1, HOUR);
  const config = await firstSync("emby");
  assert.equal(listKeptPositions().length, 1);
  put("b", 2, HOUR);
  assert.deepEqual(await repair(config), [["Film 2", null]], "a position the first sync did not keep is repaired as before");
  items.get("a").positionMs = 0; items.delete("b");
  assert.deepEqual(await repair(config), [["Film 1", null]], "the position is gone");
  items.get("a").positionMs = HOUR;
  await watch(1, new Date(Date.now() + 1000).toISOString());
  assert.deepEqual(await repair(config), [["Film 1", null]], "a watch from after the first sync goes everywhere");
});

test("scheduled repair still marks the title on another server of the same app", async () => {
  await watch(1); put("a", 1, HOUR);
  await firstSync("emby");
  const config = configFor({ "emby-a": "emby", "emby-b": "emby" });
  assert.deepEqual(await repair(config), [["Film 1", ["emby-b"]]]);
});

test("a server that cannot be read keeps the title protected", async () => {
  await watch(1); put("a", 1, HOUR);
  const config = await firstSync("emby");
  const read = ops.readState;
  ops.readState = async () => { throw new Error("down"); };
  try { assert.deepEqual(await repair(config), []); } finally { ops.readState = read; }
});

test("the position comes from each app's own item, and a played item is never part watched", async () => {
  const originalFetch = globalThis.fetch;
  const answers = {
    plex: { MediaContainer: { Metadata: [{ ratingKey: "1", viewOffset: HOUR, duration: 2 * HOUR }] } },
    emby: { Id: "1", RunTimeTicks: 2 * HOUR * 10_000, UserData: { Played: false, PlaybackPositionTicks: HOUR * 10_000 } },
    silo: { content_id: "1", user_state: { played: false, position_seconds: 3600 }, runtime: 120 },
  };
  try {
    for (const provider of ["plex", "emby", "jellyfin", "silo"]) {
      globalThis.fetch = async () => Response.json(answers[provider] || answers.emby);
      const state = await readState(provider, { baseUrl: "https://media.test", token: "t", apiKey: "k", userId: "u", profileId: "p" }, "1");
      assert.deepEqual([state.played, state.positionMs, isPartWatched(state)], [false, HOUR, true], provider);
    }
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(isPartWatched({ played: true, positionMs: HOUR, durationMs: 2 * HOUR }), false);
});
