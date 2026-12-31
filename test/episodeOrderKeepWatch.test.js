// A show in DVD order on Emby (its own numbers) and aired order on Jellyfin, through the real webhook route. A watch or
// a resume position means one TVDB episode, and a server where that episode is missing, unclear or unread is left out alone.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-order-keep-watch-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db, toJson } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { __setOutboundDnsLookupForTest } = await import("../server/src/utils/outbound.js");
__setOutboundDnsLookupForTest(async () => [{ address: "192.0.2.10", family: 4 }]);
globalThis.fetch = async () => { throw new Error("offline"); };
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const { loadMediaConfig, saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { applyWatchedStateToNewItem } = await import("../server/src/routes/newItemSync.js");
const { getPlaybackProgressForMedia, progressRowToMedia, listPlaybackProgressRowsForReplay, upsertPlaybackProgress, deletePlaybackProgress } = await import("../server/src/utils/dataRepo.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { __resetEmbySeriesCache, setEmbyProgress } = await import("../server/src/utils/embyClient.js");
const { __resetJellyfinSeriesCache } = await import("../server/src/utils/jellyfinClient.js");
const { __clearOrderProgressProofs, resolveOrderProgress } = await import("../server/src/utils/episodeOrderProgress.js");
const { syncMediaProgress } = await import("../server/src/utils/syncOrchestrator.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { applyConfirmedContinueWatchingRemoval } = await import("../server/src/utils/upNextRemovalPropagation.js");
test.after(() => { __setOutboundDnsLookupForTest(null); db.close(); });

const IDS = { Imdb: "tt0149460", Tmdb: "615", Tvdb: "73871" };
const ids = { imdb: IDS.Imdb, tmdb: IDS.Tmdb, tvdb: IDS.Tvdb };
// The DVD order swaps the first two episodes: aired 1 (TVDB 901) is DVD 2, and aired 2 (902) is DVD 1.
const swapped = { 1: 2, 2: 1, 3: 3 };
const orderOf = (number) => [1, 2, 3].map((n) => ({ id: Number(`90${n}`), seriesId: 73871, season: 1, episode: number(n), name: `Part ${n}`, runtime: 22 }));
const catalogue = { tvdbId: 73871, fetchedAt: Date.now() + 3_600_000, orders: { official: orderOf((n) => n), dvd: orderOf((n) => swapped[n]) } };
db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache(id,tvdb_id,title,details,updated_at_ms) VALUES(?,?,?,?,?)")
  .run("order_catalogue_v4_73871", "73871", "Futurama", toJson(catalogue), catalogue.fetchedAt);
setShowSeasonSource(IDS.Tvdb, "tvdb", { rowNumbering: "tvdb" });
const useOrder = (order) => db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run("episode-order:v1:73871", toJson({ order, mappings: [] }), Date.now());

for (const provider of ["emby", "jellyfin"]) {
  const device = connections.getOrCreateAuthDevice(provider, { deviceName: provider });
  connections.saveMediaConnection({ provider, baseUrl: `https://${provider}.keep.test`, serverId: `${provider}-srv`, serverName: provider, authDeviceId: device.id, serverOwned: true,
    remoteUserId: "user", remoteUsername: "Alice", authKind: `${provider}_user`, credential: "tok" });
  saveProviderLibraryMonitoring(provider, { serverId: `${provider}-srv`, selectedIds: ["lib"] });
}
await saveMediaConfig({ tuning: { watchImportMode: "now" }, upNextSync: { enabled: false } });

const NUMBERS = { emby: (n) => swapped[n], jellyfin: (n) => n };
const items = (provider, list = [1, 2, 3]) => list.map((n) => ({ Id: `${provider}-90${n}`, Type: "Episode", Name: `Part ${n}`, SeriesName: "Futurama", SeriesId: `${provider}-show`,
  ParentIndexNumber: 1, IndexNumber: NUMBERS[provider](n), ProviderIds: { Tvdb: `90${n}` }, RunTimeTicks: 12_000_000_000, UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 0 } }));

let requests;
let writes;
let servers;
function reset(order = "dvd") {
  useOrder(order);
  for (const table of ["watch_history", "playstate", "playback_progress", "manual_watch_reviews", "sync_history", "up_next_dismissals", "up_next_removal_jobs"]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM loop_keys").run();
  __resetEmbySeriesCache(); __resetJellyfinSeriesCache(); __clearOrderProgressProofs();
  requests = []; writes = [];
  servers = { emby: { rows: items("emby") }, jellyfin: { rows: items("jellyfin") } };
}
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.hostname === "api.trakt.tv" && servers?.trakt) {
    if (options.method === "POST" && url.pathname.startsWith("/sync/history")) writes.push(`trakt ${options.body}`);
    return servers.trakt(url.pathname);
  }
  const provider = url.hostname.split(".")[0];
  const server = servers?.[provider];
  if (!server || !url.hostname.endsWith(".keep.test")) throw new Error(`offline ${url.hostname}`);
  const method = String(options.method || "GET").toUpperCase();
  requests.push(`${method} ${provider} ${url.pathname}`);
  if (server.down) return new Response("down", { status: 503 });
  const list = (Items) => Response.json({ Items, TotalRecordCount: Items.length });
  const written = url.pathname.match(/PlayedItems\/([^/]+)$/)?.[1] || url.pathname.match(/Items\/([^/]+)\/UserData$/)?.[1] || url.pathname.match(/Items\/([^/]+)\/HideFromResume$/)?.[1];
  if (written && method !== "GET") {
    if (/Hide/.test(url.pathname) && url.searchParams.get("Hide") !== "true") return Response.json({});
    const position = options.body ? JSON.parse(options.body).PlaybackPositionTicks : undefined;
    writes.push(`${/PlayedItems/.test(url.pathname) ? (method === "DELETE" ? "unplayed" : "played") : /Hide/.test(url.pathname) ? "hide" : `position ${position / 10_000_000}`} ${written}`);
    return Response.json({});
  }
  if (url.pathname.endsWith("/Items/Resume")) return list(server.resume || []);
  if (url.pathname.endsWith("/Ancestors")) return Response.json([{ Id: "lib", Type: "CollectionFolder", CollectionType: "tvshows" }]);
  const show = { Id: `${provider}-show`, Type: "Series", Name: "Futurama", ProviderIds: IDS };
  const shows = server.noShow ? [] : [show];
  if (url.searchParams.get("AnyProviderIdEquals") || url.searchParams.get("SearchTerm")) return list(/Series/.test(url.searchParams.get("IncludeItemTypes") || "") ? shows : []);
  if ((url.searchParams.get("ParentId") || url.pathname.match(/Shows\/([^/]+)\/Episodes/)?.[1]) === show.Id) return list(server.noShow ? [] : server.rows);
  if (url.pathname.endsWith(`/${show.Id}`)) return Response.json(show);
  const own = server.rows.find((row) => url.pathname.endsWith(`/${row.Id}`) || url.searchParams.get("Ids") === row.Id);
  return own ? (url.searchParams.get("Ids") ? list([own]) : Response.json(own)) : list([]);
};

const headers = { "x-plekt-webhook-secret": AUTH.webhookSecret, "content-type": "application/json" };
async function send(provider, event, aired, { positionSeconds = 0, tvdb = `90${aired}` } = {}) {
  const row = { ...items(provider, [aired])[0], ProviderIds: { Tvdb: tvdb }, UserData: { Played: /markplayed/i.test(event), PlaybackPositionTicks: positionSeconds * 10_000_000 } };
  const body = provider === "emby"
    ? { Event: event, Server: { Id: "emby-srv" }, User: { Id: "user", Name: "Alice" }, PlaybackInfo: { PositionTicks: positionSeconds * 10_000_000 }, Item: row }
    : { NotificationType: event, ServerId: "jellyfin-srv", UserId: "user", DeviceId: "tv", SessionId: "s", Client: "Web", PlaybackPositionTicks: positionSeconds * 10_000_000, Item: row };
  body.LibraryContext = { Version: 1, ServerId: `${provider}-srv`, ItemId: row.Id, LibraryId: "lib", ResolutionStatus: "resolved" };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  requests.length = 0; writes.length = 0;
  await handleWebhook({ method: "POST", query: {}, headers, get: (name) => headers[String(name).toLowerCase()] || "", body }, res);
  return res;
}
const history = () => db.prepare("SELECT season, episode, sync_action, watch_provenance, sync_dispatch_telemetry FROM watch_history").all()
  .map((row) => ({ at: `${row.season}:${row.episode} ${row.sync_action}`, airedId: JSON.parse(row.watch_provenance || "{}").episode_order?.airedId, telemetry: row.sync_dispatch_telemetry || "" }));
const positions = () => db.prepare("SELECT * FROM playback_progress ORDER BY episode").all()
  .map((row) => [row.episode, row.position_ms / 1000, row.source, JSON.parse(row.episode_order || "null")?.airedId ?? null]);

test("a watch reaches the servers that have the episode, and is kept when another one cannot take it", async (t) => {
  const cases = [
    ["has it", () => {}, ["played jellyfin-901"], /\[jellyfin\] status: (success|fulfilled)/i],
    ["no show", (s) => { s.noShow = true; }, [], /\[jellyfin\] status: skipped.*does not have this show/i],
    ["no file", (s) => { s.rows = items("jellyfin", [2, 3]); }, [], /\[jellyfin\] status: skipped.*has no file for TVDB episode 901 \(aired S01E01\)/i],
    ["ambiguous", (s) => { s.rows = [...items("jellyfin"), { ...items("jellyfin", [1])[0], Id: "copy" }]; }, [], /\[jellyfin\] status: skipped.*multiple episodes.*Nothing was changed on Jellyfin/i],
    ["no IDs", (s) => { s.rows = items("jellyfin").map((row) => ({ ...row, ProviderIds: {} })); }, [], /\[jellyfin\] status: skipped.*without a TVDB episode ID: 3/i],
    ["down", (s) => { s.down = true; }, [], /\[jellyfin\] status: (error|failed).*could not be read.*Retry it later/i],
  ];
  for (const [name, change, expected, telemetry] of cases) {
    await t.test(name, async () => {
      reset();
      change(servers.jellyfin);
      const res = await send("emby", "item.markplayed", 1);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.deepEqual(history().map((row) => [row.at, row.airedId]), [["1:1 watched", 901]]);
      assert.match(history()[0].telemetry, telemetry);
      assert.deepEqual(writes, expected);
    });
  }
});

test("a problem on Trakt keeps the watch, and only a failed read is tried again", async () => {
  const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
  saveTrackerConnection({ provider: "trakt", clientId: "id", clientSecret: "secret", remoteUserId: "me", accessToken: "token", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 86_400_000 });
  try {
    for (const [answer, status, telemetry] of [
      [() => Response.json([]), "rejected", /Trakt/],
      [() => new Response("down", { status: 503 }), "pending", /Trakt.*HTTP 503/s],
    ]) {
      reset();
      db.prepare("DELETE FROM tracker_write_intents").run();
      servers.trakt = answer;
      const res = await send("emby", "item.markplayed", 1);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.deepEqual(history().map((row) => row.at), ["1:1 watched"]);
      assert.match(history()[0].telemetry, telemetry);
      assert.deepEqual(writes, ["played jellyfin-901"]);
      assert.deepEqual(db.prepare("SELECT status FROM tracker_write_intents").all().map((row) => row.status), [status]);
    }
  } finally {
    db.prepare("DELETE FROM tracker_connections").run();
  }
});

test("an unwatch is kept as well when another server does not have the show", async () => {
  reset();
  servers.jellyfin.noShow = true;
  await send("emby", "item.markplayed", 1);
  const res = await send("emby", "item.markunplayed", 1);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(db.prepare("SELECT state FROM playstate").get()?.state, "unwatched");
  assert.deepEqual(writes, []);
});

test("an episode that is unclear on the server it was watched on is still refused", async () => {
  reset();
  servers.emby.rows = [...items("emby"), { ...items("emby", [1])[0] }];
  const res = await send("emby", "item.markplayed", 1);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.deepEqual([history(), writes], [[], []]);
});

test("the watch is caught up when the server gets the show later, also while another server cannot be read", async () => {
  reset();
  servers.jellyfin.noShow = true;
  await send("emby", "item.markplayed", 1);
  const config = await loadMediaConfig();
  const added = (n) => ({ ...items("jellyfin", [n])[0] });
  const announce = (n) => applyWatchedStateToNewItem({ title: `Futurama - S01E0${n}`, showTitle: "Futurama", type: "episode", source: "jellyfin", season: 1, episode: n, ids, itemId: added(n).Id, isValid: true }, config);
  servers.jellyfin.noShow = false;
  servers.emby.down = true;
  writes.length = 0;
  assert.equal((await announce(1)).applied, true);
  assert.equal((await announce(2)).applied, false, "never watched");
  assert.deepEqual(writes, ["played jellyfin-901"]);
});

test("a resume position goes to the same episode in both directions", async () => {
  reset();
  let res = await send("emby", "playback.stop", 1, { positionSeconds: 400 }); // Emby calls it S01E02
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(positions(), [[1, 400, "emby", 901]]);
  assert.deepEqual(writes.filter((write) => write.startsWith("position")), ["position 400 jellyfin-901"]);

  reset();
  res = await send("jellyfin", "PlaybackStop", 2, { positionSeconds: 500 }); // Emby calls it S01E01
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(positions(), [[2, 500, "jellyfin", 902]]);
  assert.deepEqual(writes.filter((write) => write.startsWith("position")), ["position 500 emby-902"]);
});

test("a position whose episode is not proven is neither stored nor sent", async () => {
  reset();
  servers.emby.rows = items("emby").map((row) => ({ ...row, ProviderIds: {} }));
  const res = await send("emby", "playback.stop", 1, { positionSeconds: 400, tvdb: undefined });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.match(res.body.reason, /not proven which episode/);
  assert.deepEqual([positions(), writes], [[], []]);
});

test("a server that cannot be read fails alone, and the position is kept", async () => {
  reset();
  servers.jellyfin.down = true;
  const res = await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  assert.match(res.body.resumeProgress.status, /error|failed/);
  assert.match(db.prepare("SELECT sync_dispatch_telemetry AS t FROM playback_progress").get().t, /could not be read/);
  assert.deepEqual(positions(), [[1, 400, "emby", 901]]);
});

test("a watch, an unwatch and a clear remove the position of that episode only", async () => {
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  await send("emby", "playback.stop", 2, { positionSeconds: 300 });
  assert.deepEqual(positions().map((row) => row[0]), [1, 2]);
  const res = await send("emby", "item.markunplayed", 1);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(positions().map((row) => row[0]), [2]);
  assert.ok(writes.length && writes.every((write) => /jellyfin-901$/.test(write)), JSON.stringify(writes));
});

const nativeRow = (extra = {}) => ({ title: "Futurama - S01E02", media_type: "episode", source: "emby", season: 1, episode: 2, tvdb_id: IDS.Tvdb, tmdb_id: IDS.Tmdb, position_ms: 700_000, duration_ms: 1_200_000, updated_at: Date.now(), ...extra });

test("a position stored with a server's own numbers is never sent, shown as another episode, or mixed with a proven one", async () => {
  reset();
  const config = await loadMediaConfig();
  await upsertPlaybackProgress(nativeRow());
  const [row] = await listPlaybackProgressRowsForReplay({ limit: 5 });
  for (const source of ["manual", "emby"]) {
    const summary = await syncMediaProgress(progressRowToMedia(row, source), config, createLoopStore());
    assert.match(summary.details, /not proven which episode/);
  }
  const restored = await setEmbyProgress(config.emby, progressRowToMedia(row, "manual"));
  assert.equal(restored.status, "not_found");
  assert.match(restored.detail, /not proven which episode/);
  assert.deepEqual(writes, []);
  // It holds no authority over the real aired S01E02, and clearing that one does not take it.
  const proven = await resolveOrderProgress({ title: "Futurama - S01E02", type: "episode", source: "jellyfin", season: 1, episode: 2, ids, itemId: "jellyfin-902", positionMs: 1 }, config);
  assert.equal(await getPlaybackProgressForMedia(proven), null);
  await deletePlaybackProgress(proven);
  assert.equal(positions().length, 1);
});

test("a proven stored position can be sent again, to the verified items", async () => {
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  const [row] = await listPlaybackProgressRowsForReplay({ limit: 5 });
  const config = await loadMediaConfig();
  writes.length = 0;
  // Up Next and the first sync of a server rebuild the media from the row without its proof.
  const media = { title: row.title, type: "episode", source: "manual", season: row.season, episode: row.episode, ids, positionMs: row.position_ms, durationMs: row.duration_ms, progress: row.progress, updatedAt: row.updated_at, isValid: true };
  await syncMediaProgress(media, config, createLoopStore());
  assert.deepEqual(writes.sort(), ["position 400 emby-901", "position 400 jellyfin-901"]);
  writes.length = 0;
  await syncMediaProgress({ ...media, positionMs: 401_000 }, config, createLoopStore());
  assert.deepEqual(writes, [], "another position is not the stored one");
});

test("a title removed from Continue Watching is hidden at the same episode elsewhere, and only that position goes", async () => {
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  await send("jellyfin", "PlaybackStop", 2, { positionSeconds: 300 });
  const base = await loadMediaConfig();
  const config = { ...base, upNextSync: { enabled: true } };
  const native = { title: "Futurama - S01E02", show_title: "Futurama", type: "episode", media_type: "episode", source: "emby", season: 1, episode: 2, ids, itemId: "emby-901" };
  writes.length = 0;
  const removal = { media: native, provider: "emby", connectionId: base.emby.connectionId, providerItemId: "emby-901", detectedAt: Date.now() + 1000, windowEndAt: Date.now() + 1000, windowStartAt: Date.now() + 500, priorSourceUpdatedAt: Date.now(), config };
  const result = await applyConfirmedContinueWatchingRemoval(removal);
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.deepEqual(positions().map((row) => row[0]), [2]);
  assert.deepEqual([...new Set(writes.map((write) => write.split(" ").at(-1)))], ["jellyfin-901"]);
  servers.emby.rows = [];
  __clearOrderProgressProofs();
  assert.deepEqual(await applyConfirmedContinueWatchingRemoval(removal), { applied: false, reason: "episode_order_unresolved" });
});

test("repeated positions of one item ask the server for its episode once", async () => {
  reset();
  const config = await loadMediaConfig();
  const media = { title: "Futurama - S01E02", type: "episode", source: "emby", season: 1, episode: 2, ids, itemId: "emby-901", positionMs: 1 };
  requests.length = 0;
  assert.equal((await resolveOrderProgress(media, config)).episode, 1);
  assert.ok(requests.length > 0);
  requests.length = 0;
  const again = await resolveOrderProgress({ ...media, positionMs: 2 }, config);
  assert.deepEqual([again.episode, again.positionMs, requests], [1, 2, []]);
  // The mapping changed, so the answer is not reused.
  db.prepare("UPDATE settings SET data=? WHERE id='episode-order:v1:73871'").run(toJson({ order: "dvd", mappings: [{ dvdId: 903, airedId: 903, signature: "x", order: "dvd" }] }));
  await resolveOrderProgress(media, config);
  assert.ok(requests.length > 0);
});

test("movies and shows in aired order pass through untouched, without a request", async () => {
  reset("official");
  const config = await loadMediaConfig();
  requests.length = 0;
  for (const media of [{ type: "movie", title: "Heat", ids: { tmdb: "949" }, positionMs: 5 }, { type: "episode", title: "Futurama - S01E02", season: 1, episode: 2, ids, positionMs: 5 }, { type: "episode", title: "Other - S01E02", season: 1, episode: 2, ids: {}, positionMs: 5 }]) {
    assert.equal(await resolveOrderProgress(media, config), media);
  }
  assert.deepEqual(requests, []);
  // Aired order: the numbers are used as before.
  servers.emby.rows = items("jellyfin").map((row) => ({ ...row, Id: row.Id.replace("jellyfin", "emby") }));
  await send("jellyfin", "PlaybackStop", 2, { positionSeconds: 500 });
  assert.deepEqual(positions(), [[2, 500, "jellyfin", null]]);
  assert.deepEqual(writes.filter((write) => write.startsWith("position")), ["position 500 emby-902"]);
  // The count from before resume positions had an episode order.
  assert.equal(requests.filter((entry) => entry.startsWith("GET")).length, 5, JSON.stringify(requests));
});

// The other ways in: the aired S01E01 (TVDB 901, which Emby calls S01E02) at 400 seconds, or an episode that is not proven.
const resumeItem = (patch = {}) => ({ ...items("emby", [1])[0], ...patch, UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 4_000_000_000, LastPlayedDate: new Date(Date.now() - 60_000).toISOString() } });
const positionWrites = () => writes.filter((write) => write.startsWith("position"));
const noIds = () => { servers.emby.rows = items("emby").map((row) => ({ ...row, ProviderIds: {} })); };

test("the scheduled read of Continue Watching stores and sends the aired episode, or nothing", async () => {
  const { runScheduledSync } = await import("../server/src/scheduled.js");
  reset();
  servers.emby.resume = [resumeItem()];
  await runScheduledSync(() => {});
  assert.deepEqual(positions(), [[1, 400, "emby", 901]]);
  assert.deepEqual([...new Set(positionWrites())], ["position 400 jellyfin-901"]);
  reset();
  noIds();
  servers.emby.resume = [resumeItem({ ProviderIds: {} })];
  await runScheduledSync(() => {});
  assert.deepEqual([positions(), positionWrites()], [[], []]);
});

test("a session that ends without a stop event stores and sends the aired episode, or nothing", async () => {
  const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
  const { upsertLiveTrackingCache } = await import("../server/src/utils/liveTrackingCache.js");
  const config = await loadMediaConfig();
  for (const proven of [true, false]) {
    reset();
    if (!proven) noIds();
    const payload = { title: "Futurama - S01E02", showTitle: "Futurama", mediaType: "episode", source: "emby", season: 1, episode: 2, ids, itemId: "emby-901", librarySectionId: "lib",
      sourceConnectionId: config.emby.connectionId, sourceServerId: "emby-srv", progress: 33, offsetMs: 400_000, durationMs: 1_200_000, playbackState: "playing" };
    await upsertLiveTrackingCache([{ session_id: `gone-${proven}`, title: payload.title, source_platform: "emby", last_progress: 33, updated_at: Date.now() - 10_000, completed_at: null, payload_json: toJson(payload) }]);
    const loop = createLoopStore();
    await refreshLiveSessions(config, loop);
    await refreshLiveSessions(config, loop);
    assert.deepEqual(positions(), proven ? [[1, 400, "emby", 901]] : []);
    assert.deepEqual(positionWrites(), proven ? ["position 400 jellyfin-901"] : []);
  }
});

// Silo numbers episodes in aired order, and its item ID says which one it is.
test("a partial Silo play is stored and sent under the aired episode, or tried again later", async () => {
  const { syncSiloPlaybackHistoryForConnection } = await import("../server/src/utils/siloPlaybackSync.js");
  const { handleSiloUserStateEvent } = await import("../server/src/utils/siloStateReconciler.js");
  const base = await loadMediaConfig();
  const silo = { connectionId: "silo-order", serverId: "silo-srv", accountId: "account", profileId: "prof", apiKey: "key", monitoringApiKey: "monitor", baseUrl: "https://silo.example.test" };
  const config = { ...base, connections: { ...base.connections, [silo.connectionId]: { provider: "silo", ...silo, syncRole: "bidirectional" } } };
  const at = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000).toISOString();
  for (const proven of [true, false]) {
    const itemId = proven ? "episode-tvdb-73871-1-1" : "episode-tvdb-73871-1-2"; // the second one contradicts the numbers
    const detail = { content_id: itemId, type: "episode", title: "Part 1", series_id: "silo-show", series_title: "Futurama", season_number: 1, episode_number: 1, library_id: "lib", duration_seconds: 1200,
      user_state: { played: false, position_seconds: 400, duration_seconds: 1200, updated_at: at(60) } };
    const show = { content_id: "silo-show", type: "series", title: "Futurama", library_id: "lib", tvdb_id: IDS.Tvdb, tmdb_id: IDS.Tmdb, imdb_id: IDS.Imdb };
    let sent = [];
    const options = {
      selectedLibraryIds: ["lib"], scopedLibraryIds: ["lib"], prefetch: false,
      fetchImpl: async () => Response.json({ items: [{ id: "lib", name: "TV", type: "show" }] }),
      fetchCatalogItemDetail: async (request) => ({ item: request.contentId === "silo-show" ? show : detail }),
      fetchPlaybackHistory: async () => ({ hasMore: false, items: [{ session_id: `silo-${proven}`, user_id: "account", profile_id: "prof", library_id: "lib", media_item_id: itemId, media_type: "episode",
        duration_seconds: 1200, end_reason: "stopped", completed: false, end_position_seconds: 400, ended_at: at(60) }] }),
      dispatchProgress: async (media) => { sent.push(`${media.season}:${media.episode}`); return { status: "success", targetStates: [] }; },
      deps: { fetchSiloCatalogItemDetail: async (request) => ({ item: request.contentId === "silo-show" ? show : detail }),
        syncMediaProgress: async (media) => { sent.push(`${media.season}:${media.episode}`); return { status: "success", targetStates: [] }; },
        recordSyncHistory: async () => {} },
      recordSyncHistory: async () => {},
    };
    for (const read of [
      () => syncSiloPlaybackHistoryForConnection(silo, config, null, options),
      () => handleSiloUserStateEvent(silo, { content_id: itemId, profile_id: "prof", library_id: "lib", change: "progress" }, config, null, options),
    ]) {
      reset();
      sent = [];
      const result = await read();
      assert.deepEqual(positions(), proven ? [[1, 400, "silo", 901]] : [], JSON.stringify(result));
      assert.deepEqual(sent, proven ? ["1:1"] : []);
    }
  }
});

test("Up Next shows one card for a stored position and the same episode in a server's own list", async () => {
  const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
  const native = (n, episodeId) => ({ source: "emby", feed_kind: "resume", media_type: "episode", title: `Futurama - S01E0${n}`, show_title: "Futurama", season: 1, episode: n, provider_item_id: `emby-${episodeId}`,
    show_tvdb_id: IDS.Tvdb, show_tmdb_id: IDS.Tmdb, episode_tvdb_id: episodeId, position_ms: 400_000, duration_ms: 1_200_000, progress: 33, playback_position_known: true, updated_at: Date.now() });
  const build = async (providerItems, progressRows) => (await buildUpNextProjection({ providerItems, progressRows, playstateRows: [], shows: [], localFallback: false })).items.map((item) => `${item.season}:${item.episode}`);
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  const rows = db.prepare("SELECT * FROM playback_progress").all();
  assert.deepEqual(await build([native(2, "901")], rows), ["1:1"]);
  assert.deepEqual(await build([native(2, "")], rows), ["1:1"], "a list entry without an episode ID is left out");
  assert.deepEqual(await build([], [{ ...rows[0], episode_order: null }]), [], "an unproven position is not sent on through Up Next");
});

test("marking a stored position as watched records the aired episode, and refuses an unproven one", async () => {
  const { handlePlaybackProgressWatch } = await import("../server/src/routes/progressSync.js");
  const act = async (mediaKey) => {
    const own = { "x-api-key": AUTH.apiKey };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
    await handlePlaybackProgressWatch({ method: "POST", query: {}, headers: own, cookies: {}, get: (name) => own[String(name).toLowerCase()] || "", body: { media_key: mediaKey } }, res);
    return res;
  };
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  writes.length = 0;
  let res = await act(db.prepare("SELECT media_key FROM playback_progress").get().media_key);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(history().map((row) => [row.at, row.airedId]), [["1:1 watched", 901]]);
  reset();
  await upsertPlaybackProgress(nativeRow());
  res = await act(db.prepare("SELECT media_key FROM playback_progress").get().media_key);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.deepEqual([history(), writes], [[], []]);
});

test("a backup keeps the proof of a position, and an older backup without it restores as unproven", async () => {
  const backups = await import("../server/src/utils/watchHistoryBackups.js");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { default: zlib } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  reset();
  await send("emby", "playback.stop", 1, { positionSeconds: 400 });
  await send("emby", "item.markplayed", 3);
  const backup = await backups.createWatchHistoryBackup({ reason: "test" });
  db.prepare("DELETE FROM playback_progress").run();
  await backups.restoreWatchHistoryBackup(backup.name, { mode: "replace" });
  assert.deepEqual(positions(), [[1, 400, "emby", 901]]);
  const folder = backups.watchBackupStatus().backupsDir;
  const document = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(folder, backup.name))));
  for (const row of document.data.playbackProgress) delete row.episode_order;
  document.dataChecksum = createHash("sha256").update(JSON.stringify(document.data)).digest("hex");
  const old = "plekt-watch-history-20200101T000000Z.json.gz";
  fs.writeFileSync(path.join(folder, old), zlib.gzipSync(JSON.stringify(document)));
  await backups.restoreWatchHistoryBackup(old, { mode: "replace" });
  assert.deepEqual(positions(), [[1, 400, "emby", null]]);
});
