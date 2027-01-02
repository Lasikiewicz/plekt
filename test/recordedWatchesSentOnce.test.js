// Live session completions, Silo plays, library imports, approved reviews, a Sync Activity retry, Plex notifications, Tautulli
// plays and rewatch plays save their results by connection, so the pending sweep sends nothing again (bugs 212, 213 and 215).
// Webhook paths are in watchPathsSentOnce.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-recorded-once-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { appendSyncHistory, loadMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { upsertLiveTrackingCache } = await import("../server/src/utils/liveTrackingCache.js");
const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
const { syncSiloPlaybackHistoryForConnection } = await import("../server/src/utils/siloPlaybackSync.js");
const { syncRecentlyWatchedFromEmby, syncRecentlyWatchedFromJellyfin, syncRecentlyWatchedFromPlex } = await import("../server/src/utils/recentWatchImport.js");
const { enqueueManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { handlePlexLibraryItemChange } = await import("../server/src/scheduler.js");
const { dispatchRewatchPlay } = await import("../server/src/utils/rewatchCompletion.js");
const { __resetTautulliReviewEvidenceState, __setTautulliReviewEvidenceHooks, resolvePlexReviewFromTautulli } = await import("../server/src/utils/tautulliReviewEvidence.js");
const { applyUnwatchedTransition, applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { forceSyncMediaState } = await import("../server/src/utils/mediaForceSync.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const { recordSimklBacklogResult } = await import("../server/src/utils/trackers/simklBacklogDispatch.js");
const { handleManualWatchReview } = await import("../server/src/routes/manualWatchReview.js");
const { handleRetrySyncHistory } = await import("../server/src/routes/syncRetries.js");

test.after(() => db.close());

const PLAYED_AT = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
const FILM = { Id: "item-film", Type: "Movie", Name: "Recorded Film", RunTimeTicks: 6_000_000_000, ProviderIds: { Tmdb: "9401" } };
const SILO_FILM = { content_id: "silo-film", type: "movie", title: FILM.Name, tmdb_id: FILM.ProviderIds.Tmdb, library_id: "1" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SERVERS = { jellyfin: "jellyfin", emby: "emby", attic: "emby" };
const connections = {};
for (const [name, provider] of Object.entries(SERVERS)) {
  connections[name] = saveMediaConnection({
    provider, authDeviceId: getOrCreateAuthDevice(provider, { deviceName: "Recorded once test" }).id, baseUrl: `http://${name}.test:8096`, serverId: `server-${name}`, serverName: `Home ${name}`,
    remoteUserId: "user", remoteUsername: "viewer", authKind: `${provider}_user`, credential: "key", status: "connected", isPrimary: name === provider,
  }).id;
  saveConnectionLibraryMonitoring(connections[name], { serverId: `server-${name}`, serverName: `Home ${name}`, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Films", type: "movie" }] });
}

/** A Plex or Silo server the watch comes from. Only the tests that need it have it, so it is never a target. */
async function connectSource(provider, fields) {
  const device = provider === "plex" ? getOrCreatePlexAuthDevice({ deviceName: "Recorded once test" }) : getOrCreateAuthDevice(provider, { deviceName: "Recorded once test" });
  const { id } = saveMediaConnection({ provider, authDeviceId: device.id, serverId: `server-${provider}`, serverName: `Home ${provider}`, status: "connected", isPrimary: true, ...fields });
  saveConnectionLibraryMonitoring(id, { serverId: `server-${provider}`, serverName: `Home ${provider}`, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Films", type: "movie" }] });
  return (await loadMediaConfig()).connections[id];
}

let playedOn = "";
let marks = {};
let failing = new Set();
let onMark = async () => {};
/** One Jellyfin and two Emby servers holding the film, played only on `playedOn`, and a Plex server whose history lists it. */
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  const name = url.hostname.split(".")[0];
  if (name === "plex") {
    const played = { type: "movie", title: FILM.Name, ratingKey: "77", librarySectionID: "1", lastViewedAt: Date.parse(PLAYED_AT) / 1000, viewedAt: Date.parse(PLAYED_AT) / 1000, viewCount: 1, duration: 600_000, Guid: [{ id: `tmdb://${FILM.ProviderIds.Tmdb}` }] };
    return json({ MediaContainer: { Metadata: /history\/all|metadata\/77/.test(url.pathname) ? [played] : [], Directory: [] } });
  }
  if (name === "silo") return json({ items: [/libraries/.test(url.pathname) ? { id: "1", name: "Films", type: "movie" } : SILO_FILM] });
  if (/trakt/.test(url.hostname)) return json([]);
  if (!connections[name]) return json({}, 404);
  const played = name === playedOn;
  const item = { ...FILM, UserData: { Played: played, PlaybackPositionTicks: 0, PlayCount: played ? 1 : 0, ...(played ? { LastPlayedDate: PLAYED_AT } : {}) } };
  if (/PlayedItems\/item-film/.test(url.pathname)) {
    marks[name] = (marks[name] || 0) + 1;
    await onMark();
    return failing.has(name) ? json({}, 500) : json({ Played: true });
  }
  if (/Ancestors/.test(url.pathname)) return json([{ Id: "1", Type: "CollectionFolder" }]);
  if (/VirtualFolders|Views/.test(url.pathname)) return json({ Items: [{ Id: "1", Name: "Films", CollectionType: "movies" }], TotalRecordCount: 1 });
  if (/Sessions/.test(url.pathname)) return json([]);
  if (/\/Items\/item-film/.test(url.pathname)) return json(item);
  const listed = /IsPlayed/i.test(url.search) && !played ? [] : [item];
  return json({ Items: listed, TotalRecordCount: listed.length });
};

async function call(handler, body, path) {
  const headers = { "content-type": "application/json", "x-api-key": AUTH.apiKey };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handler({ method: "POST", query: {}, body, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "" }, res, path);
  assert.ok([200, 202].includes(res.statusCode), JSON.stringify(res.body));
  return res.body;
}

async function sweep() {
  await repo.invalidateHistoryDerivedCaches("recorded once test");
  await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), () => {});
}

function reset() {
  for (const table of ["watch_history", "playstate", "playback_progress", "sync_history", "loop_keys", "live_tracking_cache", "manual_watch_reviews", "silo_playback_checkpoints", "silo_playback_receipts", "silo_state_observations"]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM media_connections WHERE provider IN ('plex', 'silo')").run();
  marks = {};
  failing = new Set();
  playedOn = "";
  onMark = async () => {};
}

/** Runs a sweep while the first mark is still being sent. The limit is for a sweep that waits for that same send. */
function sweepDuringFirstMark() {
  let swept = null;
  onMark = async () => {
    if (swept) return;
    swept = sweep();
    await Promise.race([swept, new Promise((resolve) => { setTimeout(resolve, 2000); })]);
  };
  return () => swept;
}

const rows = () => db.prepare("SELECT * FROM watch_history").all();
const statuses = () => Object.fromEntries(parseDispatchTelemetry(rows()[0]).targets.map((entry) => [Object.keys(connections).find((name) => connections[name] === entry.connectionId), entry.status]));
const once = (...names) => Object.fromEntries(names.map((name) => [name, 1]));
const until = async (ready) => {
  for (let turn = 0; turn < 250 && !ready(); turn += 1) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.ok(ready(), "the results were saved");
};
const media = (source) => ({ title: FILM.Name, type: "movie", ids: { tmdb: FILM.ProviderIds.Tmdb }, source, isValid: true, watched_at: PLAYED_AT });

function queueReview() {
  playedOn = "jellyfin";
  return enqueueManualWatchReview({ ...media("jellyfin"), itemId: FILM.Id, sourceConnectionId: connections.jellyfin, sourceServerId: "server-jellyfin" }, {
    observedWatchedAt: PLAYED_AT, sourceFingerprint: "recorded-once", reason: "fixture", connectionId: connections.jellyfin, serverId: "server-jellyfin",
  }).review.id;
}

/** A stored watch with what each server answered last time, and the Sync Activity entry of that send. */
async function storeSent(status, { action = "watched" } = {}) {
  const saved = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media("manual"), "manual"), sync_action: action });
  await saved.assetPrefetch?.catch(() => null);
  await repo.upsertPlaystateForMedia(media("manual"), action, PLAYED_AT);
  const targets = Object.entries(status).map(([name, state]) => ({ target: SERVERS[name], connectionId: connections[name], serverId: `server-${name}`, serverName: `Home ${name}`, status: state }));
  await repo.updateWatchTelemetry(saved.id, serializeDispatchTelemetry({ origin: "manual", action, media: FILM.Name, status: "partial", targets }));
  await appendSyncHistory({ mediaType: "movie", title: FILM.Name, source: "manual", status: "partial", details: "", action: "watched", targetStates: targets, rawPayloadDebug: { watchRecordId: saved.id, ids: { tmdb: FILM.ProviderIds.Tmdb } } });
  return String(db.prepare("SELECT id FROM sync_history").get().id);
}

const importFrom = (sync, source) => async () => {
  playedOn = source;
  if (source === "plex") await connectSource("plex", PLEX);
  await sync(await loadMediaConfig(), createLoopStore(), () => {});
};

const PLEX = { baseUrl: "http://plex.test:32400", remoteUserId: "1", remoteUsername: "", authKind: "plex_legacy", credential: "token", serverCredential: "token", serverOwned: true };

/** A pending Plex review that one completed Tautulli play of the same account resolves. */
async function resolveFromTautulli() {
  const plex = await connectSource("plex", PLEX);
  const played = { media_type: "movie", watched_status: 1, user_id: 1, rating_key: 77, title: FILM.Name, stopped: Date.parse(PLAYED_AT) / 1000, percent_complete: 98 };
  __resetTautulliReviewEvidenceState();
  __setTautulliReviewEvidenceHooks({
    loadAdmin: async () => ({ tautulli: { configured: true, baseUrl: "http://tautulli.test:8181", apiKey: "key" } }),
    linksForUser: () => [],
    fetcher: async (url) => json({ response: { result: "success", data: /get_server_info/.test(String(url)) ? { pms_identifier: "server-plex" } : { data: [played] } } }),
  });
  const { review } = enqueueManualWatchReview({ ...media("plex"), itemId: "77", sourceConnectionId: plex.connectionId, sourceServerId: "server-plex" }, { reason: "flag_only", connectionId: plex.connectionId, serverId: "server-plex" });
  const result = await resolvePlexReviewFromTautulli(review, { config: await loadMediaConfig(), logger: () => {} });
  assert.equal(result.status, "resolved");
}

/** A rewatch play, sent the way the winning transaction's caller sends it. */
async function sendRewatchPlay() {
  const saved = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media("manual"), "manual"), sync_action: "watched", sync_dispatch_telemetry: "Origin: manual\nDispatch status: pending" });
  await saved.assetPrefetch?.catch(() => null);
  await repo.upsertPlaystateForMedia(media("manual"), "watched", PLAYED_AT);
  await dispatchRewatchPlay(saved, media("manual"), await loadMediaConfig(), createLoopStore());
}

const PATHS = {
  "a finished live session": {
    send: async () => {
      const at = Date.now() - 90_000;
      await upsertLiveTrackingCache([{
        session_id: "session-film", source_platform: "jellyfin", media_type: "movie", title: FILM.Name, updated_at: at, last_progress: 97,
        payload_json: JSON.stringify({ title: FILM.Name, mediaType: "movie", source: "jellyfin", ids: { tmdb: FILM.ProviderIds.Tmdb }, itemId: FILM.Id, progress: 97, sourceConnectionId: connections.jellyfin, sourceServerId: "server-jellyfin" }),
      }]);
      for (let poll = 0; poll < 3; poll += 1) await refreshLiveSessions(await loadMediaConfig(), createLoopStore());
    },
    marks: once("emby", "attic"),
  },
  "a finished Silo play": {
    send: async () => {
      const silo = { ...await connectSource("silo", { baseUrl: "http://silo.test:8080", remoteUserId: "profile", remoteUsername: "Viewer", authKind: "silo_api_key", credential: "profile-key", serverCredential: "monitor-key" }), accountId: "account" };
      await syncSiloPlaybackHistoryForConnection(silo, await loadMediaConfig(), createLoopStore(), {
        nowMs: Date.now(), initialLookbackMs: 6 * 60 * 60_000, selectedLibraryIds: ["1"], prefetch: false,
        fetchPlaybackHistory: async () => ({ ok: true, items: [{ session_id: `silo-${Math.random()}`, user_id: "account", profile_id: "profile", library_id: "1", media_item_id: "silo-film", media_type: "movie", duration_seconds: 600, end_position_seconds: 600, completed: true, ended_at: PLAYED_AT }], page: { has_more: false } }),
        fetchCatalogItemDetail: async () => ({ item: SILO_FILM }),
      });
    },
    marks: once("jellyfin", "emby", "attic"),
  },
  "a Plex library import": { send: importFrom(syncRecentlyWatchedFromPlex, "plex"), marks: once("jellyfin", "emby", "attic") },
  "an Emby library import": { send: importFrom(syncRecentlyWatchedFromEmby, "emby"), marks: once("jellyfin", "attic"), refusedBy: "jellyfin" },
  "a Jellyfin library import": { send: importFrom(syncRecentlyWatchedFromJellyfin, "jellyfin"), marks: once("emby", "attic") },
  "an approved review": {
    send: () => call(handleManualWatchReview, { mode: "detected" }, `manual-watch-reviews/${queueReview()}/approve`),
    marks: once("emby", "attic"),
  },
  "a review approved in bulk": {
    send: async () => {
      await call(handleManualWatchReview, { action: "approve", items: [{ id: queueReview(), mode: "detected" }] }, "manual-watch-reviews/bulk");
      await until(() => /Dispatch status: (?!pending)/.test(rows()[0]?.sync_dispatch_telemetry || ""));
    },
    marks: once("emby", "attic"),
  },
  "a Sync Activity retry": {
    send: async () => call(handleRetrySyncHistory, { id: await storeSent({ jellyfin: "success", emby: "error", attic: "error" }) }),
    marks: once("emby", "attic"),
  },
  "a watch Plex announced itself": {
    send: async () => {
      const plex = await connectSource("plex", PLEX);
      await upsertLiveTrackingCache([{
        session_id: "session-plex", source_platform: "plex", media_type: "movie", title: FILM.Name, updated_at: Date.now(), last_progress: 97,
        payload_json: JSON.stringify({ title: FILM.Name, mediaType: "movie", source: "plex", ids: { tmdb: FILM.ProviderIds.Tmdb }, progress: 97, connectionId: plex.connectionId, sourceConnectionId: plex.connectionId }),
      }]);
      await handlePlexLibraryItemChange("77", null, { connectionId: plex.connectionId });
    },
    marks: once("jellyfin", "emby", "attic"),
  },
  "a Plex review resolved by Tautulli": { send: resolveFromTautulli, marks: once("jellyfin", "emby", "attic") },
  "a watch from a tracker": {
    send: async () => applyWatchedTransition(media("trakt"), await loadMediaConfig(), createLoopStore()),
    marks: once("jellyfin", "emby", "attic"),
  },
  "an unwatch made in Plekt": {
    send: async () => {
      const id = await storeSent({ jellyfin: "success", emby: "success", attic: "success" }).then(() => rows()[0].id);
      await applyUnwatchedTransition(media("manual"), await loadMediaConfig(), createLoopStore(), { recordId: id, includeSourcePlatform: true });
    },
    marks: once("jellyfin", "emby", "attic"),
  },
  "a detail page push": {
    send: async () => {
      await storeSent({ jellyfin: "success", emby: "success", attic: "success" });
      await repo.invalidateHistoryDerivedCaches("recorded once test");
      await forceSyncMediaState({ type: "movie", title: FILM.Name, tmdb_id: FILM.ProviderIds.Tmdb, mode: "push" }, { config: await loadMediaConfig() });
    },
    marks: once("jellyfin", "emby", "attic"),
  },
  "a rewatch play": { send: sendRewatchPlay, marks: once("jellyfin", "emby", "attic") },
};

for (const [name, path] of Object.entries(PATHS)) {
  test(`${name} is not sent again by the next sweep`, async () => {
    reset();
    await path.send();
    assert.deepEqual(marks, path.marks);
    assert.equal(rows().length, 1);
    await sweep();
    assert.deepEqual(marks, path.marks, "the sweep sends nothing again");
    for (const server of Object.keys(path.marks)) assert.equal(statuses()[server], "success", server);
  });

  test(`${name} is left alone by a sweep that runs while it is being sent`, async () => {
    reset();
    const swept = sweepDuringFirstMark();
    await path.send();
    await swept();
    assert.deepEqual(marks, path.marks);
  });

  test(`${name} that one server refused is sent again to that server only`, async () => {
    reset();
    const server = path.refusedBy || "attic";
    failing.add(server);
    await path.send();
    failing.clear();
    await sweep();
    assert.deepEqual(marks, { ...path.marks, [server]: 2 });
    assert.equal(statuses()[server], "success");
  });
}

test("a Sync Activity retry of a watch leaves a row that is now unwatched as it is", async () => {
  reset();
  const id = await storeSent({ jellyfin: "success", emby: "error", attic: "error" }, { action: "unwatched" });
  const before = rows()[0].sync_dispatch_json;
  await call(handleRetrySyncHistory, { id });
  assert.equal(rows()[0].sync_dispatch_json, before);
});

for (const trakt of [false, true]) test(`a queued Simkl result leaves the servers' results as they were, so nothing is sent again${trakt ? ", also with Trakt connected" : ""}`, async () => {
  reset();
  await storeSent({ jellyfin: "success", emby: "success", attic: "success" });
  const before = statuses();
  saveTrackerConnection({ provider: "simkl", accessToken: "access", refreshToken: "refresh", remoteUserId: "1", clientId: "client" });
  if (trakt) saveTrackerConnection({ provider: "trakt", accessToken: "access", accessTokenExpiresAt: Date.now() + 3600_000, refreshToken: "refresh", remoteUserId: "1", clientId: "client" });
  const simkl = db.prepare("SELECT id FROM tracker_connections WHERE provider = 'simkl'").get();
  const [row] = rows();
  await recordSimklBacklogResult({ provider: "simkl", connection_id: simkl.id, account_id: "1", watch_record_id: row.id, watched_at: row.watched_at, action: "watched" }, [{ target: "simkl", status: "success" }]);
  const { undefined: simklStatus, ...servers } = statuses();
  assert.equal(simklStatus, "success");
  assert.deepEqual(servers, before);
  await sweep();
  db.prepare("DELETE FROM tracker_connections").run();
  assert.deepEqual(marks, {});
});
