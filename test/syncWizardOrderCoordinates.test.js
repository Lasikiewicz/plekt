import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-wizard-order-coords-");
const { db } = await import("../server/src/db.js");
const { planPullIn, createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
const { planPushOut } = await import("../server/src/utils/syncWizardPushOut.js");
const { airedCoordinateFor, fillPlexEpisodeIds, loadAlternateOrders } = await import("../server/src/utils/syncWizardOrderCoordinates.js");
test.after(() => db.close());

// A DVD-order show: DVD S02E01..S02E04 are aired S02E05..S02E08 (TVDB episode ids 501..504), and
// aired S02E01 (id 401) is DVD S01E14.
const SHOW = "73871";
const aired = [
  { id: 401, seriesId: 73871, season: 2, episode: 1, name: "A" },
  ...[1, 2, 3, 4].map((n) => ({ id: 500 + n, seriesId: 73871, season: 2, episode: 4 + n, name: `D${n}` })),
];
const dvd = [
  { id: 401, seriesId: 73871, season: 1, episode: 14, name: "A" },
  ...[1, 2, 3, 4].map((n) => ({ id: 500 + n, seriesId: 73871, season: 2, episode: n, name: `D${n}` })),
];
const catalogue = { tvdbId: SHOW, orders: { official: aired, dvd }, labels: {} };
const orders = () => loadAlternateOrders([{ records: [{ media: { type: "episode", ids: { tvdb: SHOW } } }] }], {
  readOrder: () => ({ order: "dvd", mappings: [] }), getCatalogue: async () => catalogue,
});

const ep = (season, episode, episodeTvdb, extra = {}) => ({
  source: "provider", kind: "playstate", connectionId: "c1", itemId: `i${season}${episode}`, state: "watched", copies: [`i${season}${episode}`], lastPlayedAt: 1_700_000_000_000,
  media: { type: "episode", title: "Futurama", idScope: "series", ids: { tvdb: SHOW }, season, episode, ...(episodeTvdb ? { episodeIds: { tvdb: String(episodeTvdb) } } : {}), ...extra },
});
const inv = (...records) => [{ connectionId: "c1", provider: "plex", records }];
const plektPlay = (season, episode, state) => ({ media_type: "episode", title: "Futurama", show_title: "Futurama", tvdb_id: SHOW, season, episode, state, last_source: "manual", updated_at: 5 });
const snap = (playstate) => ({ tenantId: "t", playstate, history: [], progress: [], queryCount: 3 });
// The real insert guard refuses an unproven DVD coordinate; the planner's stand-in does the same.
const unplaceable = () => "episode_order_unplaceable";

test("a DVD server episode is matched to the aired episode Plekt holds", async () => {
  const map = await orders();
  assert.deepEqual(airedCoordinateFor(ep(2, 4, 504).media, map), { season: 2, episode: 8, identity: { tvdbId: SHOW, dvdId: 504, airedId: 504, order: "dvd" } });
  assert.deepEqual(airedCoordinateFor(ep(2, 8, 504).media, map)?.season, 2, "a server already in aired order");
  assert.deepEqual(airedCoordinateFor(ep(2, 8, 504).media, map)?.episode, 8);
  assert.equal(airedCoordinateFor(ep(2, 6, 504).media, map), null, "numbers that are neither slot of that episode are not trusted");
  assert.equal(airedCoordinateFor(ep(2, 4, 999).media, map), null, "an episode id TVDB does not list");
});

test("already in sync: a DVD episode Plekt has watched at its aired numbers is not queued", async () => {
  const result = planPullIn({ snapshot: snap([plektPlay(2, 8, "watched"), plektPlay(2, 4, "unwatched")]), inventories: inv(ep(2, 4, 504)), placementProblem: unplaceable, orders: await orders() });
  assert.equal(result.reviews.length + result.imports.length, 0);
  // Without the order lookup the same row meets aired S02E04 (another episode, unwatched) and is queued.
  const before = planPullIn({ snapshot: snap([plektPlay(2, 8, "watched"), plektPlay(2, 4, "unwatched")]), inventories: inv(ep(2, 4, 504)), placementProblem: unplaceable });
  assert.equal(before.reviews.length, 1);
  assert.equal(before.reviews[0].payload.wizard.kind, "plekt_unwatch");
});

test("a real difference is still queued, with the server's own numbers", async () => {
  const result = planPullIn({ snapshot: snap([plektPlay(2, 8, "unwatched")]), inventories: inv(ep(2, 4, 504)), placementProblem: unplaceable, orders: await orders() });
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].payload.wizard.kind, "plekt_unwatch");
  assert.equal(result.reviews[0].payload.media.season, 2);
  assert.equal(result.reviews[0].payload.media.episode, 4, "the review keeps the server's DVD numbers for the resolver");
  // Missing from Plekt entirely: still the episode-order review it was before.
  const missing = planPullIn({ snapshot: snap([]), inventories: inv(ep(2, 4, 504)), placementProblem: unplaceable, orders: await orders() });
  assert.deepEqual(missing.reviews.map((r) => [r.payload.wizard.reasons, r.payload.media.episode]), [[["episode_order_unplaceable"], 4]]);
});

test("a server item with no TVDB episode id keeps the old behaviour", async () => {
  const options = { snapshot: snap([plektPlay(2, 8, "watched"), plektPlay(2, 4, "unwatched")]), inventories: inv(ep(2, 4, null)), placementProblem: unplaceable };
  const withOrders = planPullIn({ ...options, orders: await orders() });
  const without = planPullIn(options);
  assert.deepEqual(withOrders.reviews.map((r) => r.key), without.reviews.map((r) => r.key));
  assert.equal(withOrders.reviews.length, 1);
});

test("a group mixing a moved server episode and an unmoved one gives each server its own numbers and never imports", async () => {
  const emby = { ...ep(2, 2, 502), connectionId: "c2", itemId: "e22" };
  const inventories = [...inv(ep(2, 6, null)), { connectionId: "c2", provider: "emby", records: [emby] }];
  const unwatched = planPullIn({ snapshot: snap([plektPlay(2, 6, "unwatched")]), inventories, orders: await orders() });
  assert.deepEqual(unwatched.reviews.map((r) => [r.connectionId, r.payload.media.episode, r.payload.media.title, r.payload.wizard.itemIds[0]]),
    [["c1", 6, "Futurama - S02E06", "i26"], ["c2", 2, "Futurama - S02E02", "e22"]]);
  const missing = planPullIn({ snapshot: snap([]), inventories, orders: await orders() });
  assert.equal(missing.imports.length, 0);
  assert.deepEqual(missing.reviews.map((r) => r.payload.wizard.reasons[0]), ["episode_order_unplaceable", "episode_order_unplaceable"]);
});

test("Plex episodes with no TVDB id get it from the show's episode list, then match like Emby and Jellyfin", async () => {
  const map = await orders();
  const calls = [];
  const filled = await fillPlexEpisodeIds(inv(ep(2, 4, null), ep(2, 3, null), ep(2, 2, 502), { ...ep(1, 1, null), media: { ...ep(1, 1, null).media, ids: { tvdb: "999" } } }), map, {
    loadConfig: async () => ({}), connectionOf: () => ({ baseUrl: "http://plex" }),
    fetchEpisodes: async (connection, media) => { calls.push(media.ids.tvdb); return [{ ratingKey: "i24", Guid: [{ id: "tvdb://504" }, { id: "imdb://tt1" }] }, { ratingKey: "i23", Guid: [{ id: "tvdb://503" }, { id: "tvdb://9" }] }]; },
  });
  assert.deepEqual(calls, [SHOW], "one read per alternate-order show, none for other shows");
  assert.deepEqual(filled[0].records.map((r) => r.media.episodeIds?.tvdb ?? null), ["504", null, "502", null], "two TVDB Guids are not one proof");
  const result = planPullIn({ snapshot: snap([plektPlay(2, 8, "watched"), plektPlay(2, 4, "unwatched")]), inventories: filled.slice(0, 1).map((i) => ({ ...i, records: i.records.slice(0, 1) })), placementProblem: unplaceable, orders: map });
  assert.equal(result.reviews.length, 0, "the Plex DVD S02E04 row is in sync with aired S02E08");
});

test("only alternate orders are looked up and unreadable ones remain flagged", async () => {
  const fetched = [];
  const map = await loadAlternateOrders([{ records: [ep(1, 1, 1).media, ep(1, 1, 1, { ids: { tvdb: "222" } }).media, ep(1, 1, 1, { ids: { tvdb: "333" } }).media].map((media) => ({ media })) }], {
    readOrder: (id) => ({ order: id === "222" ? "official" : "dvd", mappings: [] }),
    getCatalogue: async (id) => { fetched.push(id); if (id === "333") throw new Error("offline"); return catalogue; },
  });
  assert.deepEqual(fetched.sort(), ["333", SHOW]);
  assert.deepEqual([...map.keys()], [SHOW, "333"]);
});

test("the Pull in preview uses the order lookup and writes nothing for an in-sync row", async () => {
  const handlers = createPullInHandlers({
    loadBlockedOwnIds: async () => [], hasPendingReview: () => false, placementProblem: unplaceable,
    loadOrders: async () => orders(),
  });
  const built = await handlers.buildPreview({ run: { id: "r" }, inventories: inv(ep(2, 4, 504)), snapshot: snap([plektPlay(2, 8, "watched")]) });
  assert.equal(built.actions.length, 0);
  assert.equal(built.summary.reviewsToQueue, 0);
});

// ---- push out ----
const unwatchedEp = (season, episode, episodeTvdb, extra = {}) => ({ ...ep(season, episode, episodeTvdb), state: "unwatched", lastPlayedAt: 0, libraryIds: ["1"], ...extra });

test("push out holds DVD S02E04 when its aired S02E08 mapping cannot be loaded", async () => {
  const inventories = inv(unwatchedEp(2, 4, 504));
  const snapshot = snap([plektPlay(2, 4, "watched"), plektPlay(2, 8, "unwatched")]);
  for (const getCatalogue of [async () => { throw new Error("offline"); }, async () => ({ orders: {} })]) {
    const orders = await loadAlternateOrders(inventories, { readOrder: () => ({ order: "dvd", mappings: [] }), getCatalogue });
    const plan = planPushOut({ snapshot, inventories, orders });
    assert.equal(plan.writes.length, 0);
    assert.ok(plan.unresolved.some((row) => row.detail === "episode_order_unproven"));
  }
});

test("push out compares aired numbers: a DVD server item is never written because Plekt has the aired episode with the same numbers", async () => {
  const map = await orders();
  // Plekt: aired S02E04 watched, aired S02E08 unwatched. The server's DVD S02E04 is aired S02E08.
  const options = { snapshot: snap([plektPlay(2, 4, "watched"), plektPlay(2, 8, "unwatched")]), inventories: inv(unwatchedEp(2, 4, 504)) };
  assert.equal(planPushOut(options).writes.length, 1, "by numbers alone it would mark the wrong episode");
  assert.equal(planPushOut({ ...options, orders: map }).writes.length, 0);
});

test("push out writes a DVD server item for the aired episode Plekt has watched, with its proven identity", async () => {
  const result = planPushOut({ snapshot: snap([plektPlay(2, 8, "watched")]), inventories: inv(unwatchedEp(2, 4, 504)), orders: await orders() });
  assert.equal(result.writes.length, 1);
  const { media, itemId } = result.writes[0].payload;
  assert.equal(itemId, "i24");
  assert.deepEqual([media.season, media.episode, media.title], [2, 8, "Futurama - S02E08"]);
  assert.deepEqual(media.watchProvenance.episode_order, { tvdbId: SHOW, dvdId: 504, airedId: 504, order: "dvd" });
});

test("push out never writes an unproven episode of an alternate-order show on a server that numbers its own episodes", async () => {
  const result = planPushOut({ snapshot: snap([plektPlay(2, 4, "watched")]), inventories: inv(unwatchedEp(2, 4, null)), orders: await orders() });
  assert.equal(result.writes.length, 0);
  assert.deepEqual(result.unresolved.map((u) => [u.reason, u.detail]), [["ambiguous_identity", "episode_order_unproven"]]);
});
