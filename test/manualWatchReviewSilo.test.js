import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-manual-watch-review-silo-");

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveManualSiloWriteback } = await import("../server/src/utils/siloWriteback.js");
const { saveConnectionLibraryMonitoring, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { handleManualWatchReview } = await import("../server/src/routes/manualWatchReview.js");
const { enqueueManualWatchReview, getManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");

test.after(() => db.close());

function callDismiss(reviewId) {
  const request = {
    method: "POST",
    headers: { "x-api-key": AUTH.apiKey },
    cookies: {},
    get(name) { return this.headers[String(name).toLowerCase()] || ""; },
  };
  const result = { status: 200, body: null };
  const response = {
    status(code) { result.status = code; return this; },
    set() { return this; },
    send(payload) { result.body = JSON.parse(payload); return this; },
  };
  return handleManualWatchReview(request, response, `manual-watch-review/${encodeURIComponent(reviewId)}/dismiss`)
    .then(() => result);
}

async function configureEmbyAndSilo() {
  const embyDev = getOrCreateAuthDevice("emby", { deviceName: "Emby Test" });
  const siloDev = getOrCreateAuthDevice("silo", { deviceName: "Silo Test" });
  const emby = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby.test", serverId: "emby-server", serverName: "Emby Test",
    authDeviceId: embyDev.id, remoteUserId: "emby-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key", isPrimary: true,
  });
  const silo = saveMediaConnection({
    provider: "silo", baseUrl: "http://silo.test", serverId: "silo-server", serverName: "Silo Test",
    authDeviceId: siloDev.id, accountId: "silo-acc", remoteUserId: "silo-profile", remoteUsername: "owner",
    authKind: "silo_api_key", credential: "silo-key", isPrimary: true,
  });
  saveManualSiloWriteback({ connectionId: silo.id, baseUrl: "http://silo.test" }, {
    webhookUrl: "http://silo.test/api/v2/webhook-sync/webhooks/test-hook",
    externalUserId: "plekt:silo",
  });
  await saveMediaConfig({});
  saveConnectionLibraryMonitoring(emby.id, { serverId: "emby-server", serverName: "Emby Test", selectedIds: ["emby-lib"] });
  saveConnectionLibraryMonitoring(silo.id, { serverId: "silo-server", serverName: "Silo Test", selectedIds: ["5"] });
  return { emby, silo };
}

function enqueueReview(source, connectionId, serverId, suffix) {
  const itemId = `${source}-item-${suffix}`;
  return enqueueManualWatchReview({
    title: `Silo Dismiss Movie ${suffix}`,
    type: "movie",
    source,
    itemId,
    ids: { tmdb: `silo-dismiss-${suffix}` },
    libraryId: source === "silo" ? "5" : "emby-lib",
    connectionId,
    sourceConnectionId: connectionId,
    serverId,
    sourceServerId: serverId,
    releaseDate: "2026-07-01",
    isValid: true,
  }, {
    releaseDate: "2026-07-01T00:00:00.000Z",
    sourceFingerprint: `${source}|silo-dismiss|${suffix}`,
  }).review;
}

// Live defect (18 December 2026): Dismiss on a Silo-reported review returned
// 400 "no supported reporting app" because the review route only knew Plex,
// Emby and Jellyfin. Silo is now a supported reporting app and an unplayed
// target. Every provider call fails here, so the response names each target
// that was asked to apply the correction.
test("dismissing a Silo review is accepted and sends the unplayed correction to Silo and the other apps", async (t) => {
  const { emby, silo } = await configureEmbyAndSilo();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const hosts = new Set();
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    hosts.add(parsed.hostname);
    if (parsed.hostname === "emby.test" && parsed.pathname.endsWith("/Ancestors")) {
      return Response.json([{ Id: "emby-lib", Type: "CollectionFolder", CollectionType: "movies" }]);
    }
    return new Response("Server Error", { status: 503 });
  };

  const review = enqueueReview("silo", silo.id, "silo-server", "a");
  const result = await callDismiss(review.id);

  assert.notEqual(result.status, 400, result.body?.error);
  assert.doesNotMatch(String(result.body?.error || ""), /no supported reporting app/);
  const targets = (result.body?.targetStates || []).map((target) => target.target);
  assert.ok(targets.includes("silo"), `Silo was not a target: ${JSON.stringify(result.body)}`);
  assert.ok(targets.includes("emby"), `Emby was not a target: ${JSON.stringify(result.body)}`);
  assert.ok(hosts.has("silo.test"));
  if (result.status === 409) {
    assert.match(result.body.error, /remains pending/);
    assert.equal(getManualWatchReview(review.id).status, "pending");
  }
  assert.equal(emby.provider, "emby");
});

test("dismissing an Emby review also sends the unplayed correction to Silo", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const hosts = new Set();
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    hosts.add(parsed.hostname);
    if (parsed.hostname === "emby.test" && parsed.pathname.endsWith("/Ancestors")) {
      return Response.json([{ Id: "emby-lib", Type: "CollectionFolder", CollectionType: "movies" }]);
    }
    return new Response("Server Error", { status: 503 });
  };
  const connections = db.prepare("SELECT id, provider FROM media_connections WHERE status = 'connected'").all();
  const emby = connections.find((row) => row.provider === "emby");

  const review = enqueueReview("emby", emby.id, "emby-server", "b");
  const result = await callDismiss(review.id);

  const targets = (result.body?.targetStates || []).map((target) => target.target);
  assert.ok(targets.includes("silo"), `Silo was not a target: ${JSON.stringify(result.body)}`);
  assert.ok(hosts.has("silo.test"));
});

// Live defect (18 December 2026): episode rows carry the show's ids, and the
// "already answered locally" check matched any manual unwatch of the show by
// those ids. A Futurama S02E05 unwatch closed the pending S02E01 to S02E04
// Silo reviews as resolved_by_local_state. Episodes now need the same numbers.
test("a manual unwatch of one episode does not close another episode's pending review", async () => {
  const { listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
  const showIds = { imdb: "tt7770001", tmdb: "77701", tvdb: "777001" };
  const enqueueEpisode = (episode) => enqueueManualWatchReview({
    title: `Sibling Show - S02E0${episode}`, showTitle: "Sibling Show", type: "episode", source: "silo",
    ids: showIds, showIds, season: 2, episode, itemId: `episode-tvdb-777001-2-${episode}`,
    releaseDate: "1999-10-01", isValid: true,
    watchProvenance: { source: "silo", event: "silo_state_reconcile", item_id: `episode-tvdb-777001-2-${episode}` },
  }, { releaseDate: "1999-10-01T00:00:00.000Z", sourceFingerprint: `silo|sibling|${episode}` }).review;
  const first = enqueueEpisode(1);
  const second = enqueueEpisode(2);
  db.prepare(`INSERT INTO watch_history (id, media_key, title, media_type, show_title, season, episode, imdb_id, tmdb_id, tvdb_id, source, sync_action, watched_at, updated_at)
    VALUES ('sibling-unwatch', 'episode:2:5:imdb:tt7770001', 'Sibling Show - S02E05', 'episode', 'Sibling Show', 2, 5, 'tt7770001', '77701', '777001', 'manual', 'unwatched', '1999-10-31T00:00:00.000Z', ?)`)
    .run(Date.now());
  const pendingIds = listPendingManualWatchReviews({ includeWatchContext: false }).map((review) => review.id);
  assert.ok(pendingIds.includes(first.id), "S02E01 review was closed by the S02E05 unwatch");
  assert.ok(pendingIds.includes(second.id), "S02E02 review was closed by the S02E05 unwatch");
  assert.equal(getManualWatchReview(first.id).status, "pending");

  db.prepare(`INSERT INTO watch_history (id, media_key, title, media_type, show_title, season, episode, imdb_id, tmdb_id, tvdb_id, source, sync_action, watched_at, updated_at)
    VALUES ('sibling-unwatch-own', 'episode:2:1:imdb:tt7770001', 'Sibling Show - S02E01', 'episode', 'Sibling Show', 2, 1, 'tt7770001', '77701', '777001', 'manual', 'unwatched', '1999-10-31T00:00:00.000Z', ?)`)
    .run(Date.now());
  listPendingManualWatchReviews({ includeWatchContext: false });
  assert.equal(getManualWatchReview(first.id).status, "dismissed", "the episode's own unwatch still closes its review");
  assert.equal(getManualWatchReview(second.id).status, "pending");
});

// Step 6 (18 December 2026): a Silo review for a show set to DVD order was refused on approval
// ("no verified episode-order identity"). Silo's item id is the aired episode, so it now resolves.
test("approving a Silo review of a DVD-order show records the aired episode with its identity", async (t) => {
  const { toJson } = await import("../server/src/db.js");
  const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
  const showId = "778001";
  const ep = (id, season, episode) => ({ id, seriesId: 778001, season, episode, name: `Order ${id}`, air_date: "1999-10-01", overview: "", still_path: null, runtime: 22 });
  const orders = { tvdbId: 778001, orders: { official: [ep(31, 2, 1), ep(35, 2, 5)], dvd: [ep(35, 2, 1), ep(31, 2, 5)], absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [] }, labels: {}, fetchedAt: Date.now() + 3600000 };
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)").run(`order_catalogue_v4_${showId}`, showId, "Order Review Show", toJson(orders), orders.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run(`episode-order:v1:${showId}`, toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource(showId, "tvdb", { rowNumbering: "tvdb" });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("Server Error", { status: 503 });
  const silo = db.prepare("SELECT id FROM media_connections WHERE provider = 'silo' AND status = 'connected'").get();
  // Only Silo here: the Emby fixture cannot list the series, which correctly refuses an order mapping.
  db.prepare("UPDATE media_connections SET status = 'disabled' WHERE provider = 'emby'").run();
  t.after(() => db.prepare("UPDATE media_connections SET status = 'connected' WHERE provider = 'emby'").run());
  const showIds = { tvdb: showId };
  const review = enqueueManualWatchReview({
    title: "Order Review Show - S02E01", showTitle: "Order Review Show", type: "episode", source: "silo",
    ids: showIds, showIds, season: 2, episode: 1, itemId: "episode-tvdb-778001-2-1", libraryId: "5",
    connectionId: silo.id, sourceConnectionId: silo.id, serverId: "silo-server", sourceServerId: "silo-server",
    releaseDate: "1999-10-01", isValid: true,
    watchProvenance: { source: "silo", event: "user_state.changed", item_id: "episode-tvdb-778001-2-1" },
  }, { releaseDate: "1999-10-01T00:00:00.000Z", sourceFingerprint: "silo|order-approve|1" }).review;
  const request = { method: "POST", body: { mode: "now" }, headers: { "x-api-key": AUTH.apiKey }, cookies: {}, get(name) { return this.headers[String(name).toLowerCase()] || ""; } };
  const result = { status: 200, body: null };
  const response = { status(code) { result.status = code; return this; }, set() { return this; }, send(payload) { result.body = JSON.parse(payload); return this; } };
  await handleManualWatchReview(request, response, `manual-watch-review/${encodeURIComponent(review.id)}/approve`);
  assert.doesNotMatch(String(result.body?.error || ""), /no verified episode-order identity/);
  const row = db.prepare("SELECT season, episode, watch_provenance FROM watch_history WHERE tvdb_id = ? AND sync_action != 'unwatched'").get(showId);
  assert.ok(row, `no watch row: ${JSON.stringify(result.body)}`);
  assert.deepEqual([row.season, row.episode], [2, 1]);
  assert.equal(JSON.parse(row.watch_provenance).episode_order.airedId, 31);
});

// A destination of a DVD-order show that cannot be read fails like any unreachable server:
// Dismiss names it with its reason (a 409, not a bare 500) and the review stays pending.
test("a Silo Dismiss with a destination that cannot be read is a 409 with the reason and stays pending", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("Server Error", { status: 503 });
  const silo = db.prepare("SELECT id FROM media_connections WHERE provider = 'silo' AND status = 'connected'").get();
  const showIds = { tvdb: "778001" };
  const review = enqueueManualWatchReview({
    title: "Order Review Show - S02E05", showTitle: "Order Review Show", type: "episode", source: "silo",
    ids: showIds, showIds, season: 2, episode: 5, itemId: "episode-tvdb-778001-2-5", libraryId: "5",
    connectionId: silo.id, sourceConnectionId: silo.id, serverId: "silo-server", sourceServerId: "silo-server",
    releaseDate: "1999-10-01", isValid: true,
    watchProvenance: { source: "silo", event: "user_state.changed", item_id: "episode-tvdb-778001-2-5" },
  }, { releaseDate: "1999-10-01T00:00:00.000Z", sourceFingerprint: "silo|order-dismiss|5" }).review;
  const result = await callDismiss(review.id);
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(result.body.error, /Emby was not changed, because .*Retry it later.*remains pending/);
  assert.equal(getManualWatchReview(review.id).status, "pending");
});

// Step 6 (18 December 2026, user decision "Skip clear no-file cases"): Emby lists the
// DVD-order series in full but holds no file for the aired episode. Emby is skipped and
// named; it is never written by the aired numbers, where it holds a different episode.
test("a Silo Dismiss skips and names an app whose series has no file for the episode", async (t) => {
  const { toJson } = await import("../server/src/db.js");
  const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
  const showId = "779001";
  const ep = (id, season, episode) => ({ id, seriesId: 779001, season, episode, name: `No File ${id}`, air_date: "1999-10-01", overview: "", still_path: null, runtime: 22 });
  const orders = { tvdbId: 779001, orders: { official: [ep(41, 2, 1), ep(45, 2, 5)], dvd: [ep(45, 2, 1), ep(41, 2, 5)], absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [] }, labels: {}, fetchedAt: Date.now() + 3600000 };
  db.prepare("INSERT OR REPLACE INTO tvdb_metadata_cache (id,tvdb_id,title,details,updated_at_ms) VALUES (?,?,?,?,?)").run(`order_catalogue_v4_${showId}`, showId, "No File Show", toJson(orders), orders.fetchedAt);
  db.prepare("INSERT OR REPLACE INTO settings(id,data,updated_at) VALUES(?,?,?)").run(`episode-order:v1:${showId}`, toJson({ order: "dvd", mappings: [] }), Date.now());
  setShowSeasonSource(showId, "tvdb", { rowNumbering: "tvdb" });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const method = String(options.method || "GET").toUpperCase();
    if (parsed.hostname === "silo.test") {
      if (method !== "GET") writes.push(`silo ${method} ${parsed.pathname}`);
      return Response.json({ ok: true });
    }
    if (parsed.hostname !== "emby.test") return new Response("Server Error", { status: 503 });
    if (parsed.pathname.includes("/PlayedItems/")) {
      writes.push(`emby ${method} ${parsed.pathname}`);
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname.endsWith("/Ancestors")) return Response.json([{ Id: "emby-lib", Type: "CollectionFolder", CollectionType: "tvshows" }]);
    if (parsed.searchParams.has("AnyProviderIdEquals")) return Response.json({ Items: [{ Id: "emby-series", Type: "Series", Name: "No File Show", ProviderIds: { Tvdb: "779001" } }], TotalRecordCount: 1 });
    if (parsed.searchParams.get("ParentId") === "emby-series") {
      // DVD S02E01 here is aired S02E05 (TVDB 45); aired S02E01 (TVDB 41) has no file.
      return Response.json({ Items: [{ Id: "emby-dvd-s2e1", Type: "Episode", ParentIndexNumber: 2, IndexNumber: 1, ProviderIds: { Tvdb: "45" }, UserData: { Played: true } }], TotalRecordCount: 1 });
    }
    return Response.json({ Items: [], TotalRecordCount: 0 });
  };
  const silo = db.prepare("SELECT id FROM media_connections WHERE provider = 'silo' AND status = 'connected'").get();
  const showIds = { tvdb: showId };
  const review = enqueueManualWatchReview({
    title: "No File Show - S02E01", showTitle: "No File Show", type: "episode", source: "silo",
    ids: showIds, showIds, season: 2, episode: 1, itemId: "episode-tvdb-779001-2-1", libraryId: "5",
    connectionId: silo.id, sourceConnectionId: silo.id, serverId: "silo-server", sourceServerId: "silo-server",
    releaseDate: "1999-10-01", isValid: true,
    watchProvenance: { source: "silo", event: "user_state.changed", item_id: "episode-tvdb-779001-2-1" },
  }, { releaseDate: "1999-10-01T00:00:00.000Z", sourceFingerprint: "silo|order-dismiss-nofile|1" }).review;
  const result = await callDismiss(review.id);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const emby = (result.body?.targetStates || []).find((target) => target.target === "emby");
  assert.equal(emby?.status, "skipped", JSON.stringify(result.body));
  assert.match(emby.detail, /^No matching episode was found: Emby has no file for TVDB episode 41 \(aired S02E01\)/);
  assert.deepEqual(writes.filter((write) => write.startsWith("emby")), []);
  assert.ok((result.body?.targetStates || []).some((target) => target.target === "silo"), "Silo was not a target");
  assert.equal(getManualWatchReview(review.id).status, "dismissed");
});
