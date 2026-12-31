// A mark on a season from a server that numbers a show in DVD order. The same numbers name another aired episode in Plekt.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-dvd-server-marks-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db, toJson } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
__setOutboundDnsLookupForTest(async () => [{ address: "192.0.2.10", family: 4 }]);
globalThis.fetch = async () => { throw new Error("offline"); };
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { getPlaystateForMedia, insertWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
test.after(() => { __setOutboundDnsLookupForTest(null); db.close(); });

const IDS = { imdb: "tt0149460", tmdb: "615", tvdb: "73871" };
// The DVD order swaps the first two episodes: aired 1 (TVDB 901) is DVD 2, and aired 2 (902) is DVD 1.
const swapped = { 1: 2, 2: 1, 3: 3 };
const orderOf = (number) => [1, 2, 3].map((n) => ({ id: Number(`90${n}`), seriesId: 73871, season: 1, episode: number(n), name: `Part ${n}`, runtime: 22 }));
const catalogue = { tvdbId: 73871, fetchedAt: Date.now() + 3_600_000, orders: { official: orderOf((n) => n), dvd: orderOf((n) => swapped[n]) } };
db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache(id,tvdb_id,title,details,updated_at_ms) VALUES(?,?,?,?,?)")
  .run("order_catalogue_v4_73871", "73871", "Futurama", toJson(catalogue), catalogue.fetchedAt);
db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order: "dvd", mappings: [] }), Date.now());
setShowSeasonSource(IDS.tvdb, "tvdb", { rowNumbering: "tvdb" });

const media = (episode) => ({ title: `Futurama - S01E0${episode}`, show_title: "Futurama", type: "episode", season: 1, episode, ids: IDS });
const state = async (episode) => (await getPlaystateForMedia(media(episode)))?.state || null;
const watch = async (episode) => {
  await insertWatchRecord({ title: `Futurama - S01E0${episode}`, show_title: "Futurama", media_type: "episode", source: "manual", season: 1, episode,
  tvdb_id: IDS.tvdb, tmdb_id: IDS.tmdb, imdb_id: IDS.imdb, watched_at: "2026-01-02T10:00:00.000Z", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: success",
  watch_provenance: { episode_order: { tvdbId: IDS.tvdb, dvdId: 900 + episode, airedId: 900 + episode, order: "dvd" } } }, { prefetch: false });
  await upsertPlaystateForMedia({ ...media(episode), watch_provenance: { episode_order: { tvdbId: IDS.tvdb, dvdId: 900 + episode, airedId: 900 + episode, order: "dvd" } } }, "watched", "2026-01-02T10:00:00.000Z");
};

const device = connections.getOrCreateAuthDevice("emby", { deviceName: "emby" });
connections.saveMediaConnection({ provider: "emby", baseUrl: "https://emby.dvd.test", serverId: "emby-srv", serverName: "emby", authDeviceId: device.id, serverOwned: true,
  remoteUserId: "emby-user", remoteUsername: "Alice", authKind: "emby_user", credential: "tok" });
saveProviderLibraryMonitoring("emby", { serverId: "emby-srv", selectedIds: ["emby-lib"] });
await saveMediaConfig({ tuning: { watchImportMode: "release_day" } });

// Only aired episode 2 (DVD 1) is unplayed on the server.
const played = { 1: true, 2: false, 3: true };
const episodes = () => [1, 2, 3].map((n) => ({ Id: `ep-90${n}`, Type: "Episode", Name: `Part ${n}`, SeriesName: "Futurama", SeriesId: "show-1", ParentIndexNumber: 1, IndexNumber: swapped[n],
  ProviderIds: { Tvdb: `90${n}` }, PremiereDate: "2015-01-01T00:00:00Z", UserData: { Played: played[n] } }));
const show = { Id: "show-1", Type: "Series", Name: "Futurama", ProviderIds: { Imdb: IDS.imdb, Tmdb: IDS.tmdb, Tvdb: IDS.tvdb } };

test("a season marked unwatched on a server in DVD order unwatches the episode that was marked", async () => {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const list = (Items) => Response.json({ Items, TotalRecordCount: Items.length });
    if (/\/(show-1)$/.test(url.pathname)) return Response.json(show);
    const own = episodes().find((item) => url.pathname.endsWith(`/${item.Id}`));
    if (own) return Response.json(own);
    if (url.pathname.endsWith("/Episodes") || /^(season-1|show-1)$/.test(url.searchParams.get("ParentId") || "")) return list(episodes());
    if (/Series/.test(url.searchParams.get("IncludeItemTypes") || "")) return list([show]);
    return list([]);
  };
  await watch(1);
  await watch(2);
  assert.deepEqual([await state(1), await state(2)], ["watched", "watched"]);
  const headers = { "x-plekt-webhook-secret": AUTH.webhookSecret, "content-type": "application/json" };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handleWebhook({ method: "POST", query: {}, headers, get: (name) => headers[String(name).toLowerCase()] || "", body: {
    Event: "item.markunplayed", Server: { Id: "emby-srv" }, User: { Id: "emby-user", Name: "Alice" },
    LibraryContext: { Version: 1, ServerId: "emby-srv", ItemId: "season-1", LibraryId: "emby-lib", ResolutionStatus: "resolved" },
    Item: { Id: "season-1", Type: "Season", Name: "Season 1", SeriesName: "Futurama", SeriesId: "show-1", IndexNumber: 1, ProviderIds: {}, UserData: { Played: false } },
  } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([await state(1), await state(2)], ["watched", "unwatched"], JSON.stringify(res.body));
});

// Played on the server: aired 1 (its number 2). Plekt also has aired 2, which the server shows as number 1 and not played.
const remote = { title: "Futurama - S01E02", type: "episode", season: 1, episode: 2, tvdb: IDS.tvdb, tmdb: IDS.tmdb, imdb: IDS.imdb, source: "emby", timestamp: "2026-01-02T10:00:00.000Z" };

test("a whole-library Force Sync writes nothing for a show in another order, and still writes its other titles", async () => {
  const { buildForceSyncPlan } = await import("../server/src/utils/forceSyncPlanner.js");
  const row = (id, extra) => ({ id, media_key: id, sync_action: "watched", watched_at: "2026-01-02T10:00:00.000Z", ...extra });
  const plan = buildForceSyncPlan({
    itemsByServer: { emby: [remote] }, scannedServers: ["emby"],
    historyRows: [row("aired-1", { title: "Futurama - S01E01", media_type: "episode", season: 1, episode: 1, tvdb_id: IDS.tvdb }), row("movie", { title: "Movie", media_type: "movie", tmdb_id: "5" })],
    config: { emby: { baseUrl: "https://emby.dvd.test", apiKey: "k", userId: "u" } },
  });
  assert.deepEqual(plan.actions.map((action) => action.media.title), ["Movie"]);
  assert.ok(plan.skipped.some((entry) => entry.mediaKey === "aired-1" && /another episode order/.test(entry.reason)));
});

test("the first sync with a new server neither imports nor pushes a show in another order by its numbers", async () => {
  const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
  await watch(1);
  await watch(2);
  const connection = { connectionId: "emby-new", provider: "emby", serverName: "New", serverId: "new-srv", baseUrl: "http://new.dvd.test", apiKey: "k", userId: "u", libraryMonitoring: { serverId: "new-srv", selectedIds: ["1"], updatedAt: 1 } };
  const pushed = [];
  for (const mode of ["combine", "server_source_of_truth"]) {
    const result = await executeServerInitialSync({ connectionId: "emby-new", mode, confirmed: true }, { config: { libraryMonitoring: true, connections: { "emby-new": connection } }, deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "emby-new": [remote] } }), withLibrarySeriesIds: async (items) => items, loadTrackerWatchedDateIndex: async () => null,
      syncCanonicalPlaystate: async (item) => { pushed.push(item.title); return { status: "success" }; },
    } });
    assert.equal(result.ok, true, `${mode}: ${JSON.stringify(result)}`);
    assert.deepEqual([await state(1), await state(2)], ["watched", "watched"], mode);
  }
  assert.deepEqual(pushed, []);
});
