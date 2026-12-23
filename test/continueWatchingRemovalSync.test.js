import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-cw-removal-sync-");

const { db } = await import("../server/src/db.js");
const {
  __resetEmbySeriesCache,
} = await import("../server/src/utils/embyClient.js");
const {
  __resetJellyfinSeriesCache,
} = await import("../server/src/utils/jellyfinClient.js");
const {
  __resetPlexIdentityCache,
} = await import("../server/src/utils/plexClient.js");
const {
  clearServerIdentityCache,
  invalidateLibraryMembershipCache,
} = await import("../server/src/utils/librarySelection.js");
const {
  getOrCreateAuthDevice,
  getOrCreatePlexAuthDevice,
  saveMediaConnection,
} = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveManualSiloWriteback } = await import("../server/src/utils/siloWriteback.js");
const {
  loadMediaConfig,
  saveConnectionLibraryMonitoring,
  saveMediaConfig,
  saveProviderLibraryMonitoring,
} = await import("../server/src/utils/configStore.js");
const {
  getPlaybackProgressForMedia,
  getPlaystateForMedia,
  insertWatchRecordSync,
  mediaToPlaybackProgressRecord,
  upsertPlaybackProgress,
  upsertPlaystateForMedia,
} = await import("../server/src/utils/dataRepo.js");
const {
  findMatchingUpNextDismissals,
  listUpNextDismissals,
  recordUpNextDismissal,
} = await import("../server/src/utils/upNextDismissals.js");
const {
  listUpNextRemovalJobs,
  processPendingUpNextRemovalJobs,
} = await import("../server/src/utils/upNextRemovalPropagation.js");
const {
  completeUpNextProviderFeed,
  failUpNextProviderFeed,
  startUpNextProviderFeed,
} = await import("../server/src/utils/upNextRepository.js");
const { refreshUpNextProviderFeeds, syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { runAutomaticUpNextSync } = await import("../server/src/utils/upNextAutoSync.js");
const { buildUpNextProjection } = await import("../server/src/utils/upNextService.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");

function resetTestState() {
  for (const table of [
    "playback_progress",
    "up_next_dismissals",
    "up_next_removal_jobs",
    "up_next_removal_snapshots",
    "up_next_provider_items",
    "up_next_provider_feed_state",
    "playstate",
    "watch_history",
    "background_job_logs",
    "background_jobs",
    "runtime_state",
    "media_connections",
    "media_auth_devices",
    "silo_playback_checkpoints",
    "silo_playback_receipts",
    "silo_state_observations",
    "silo_writeback_configs",
    "silo_writeback_deliveries",
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  __resetPlexIdentityCache();
  __resetEmbySeriesCache();
  __resetJellyfinSeriesCache();
  invalidateLibraryMembershipCache();
  clearServerIdentityCache();
}

function readNativeRemovalSnapshot(provider, connectionId = "") {
  if (connectionId) {
    return db.prepare(`SELECT status, continuity_valid, generation, ids_json, scope_key
      FROM up_next_removal_snapshots WHERE provider = ? AND connection_id = ?`).get(provider, connectionId);
  }
  return db.prepare(`SELECT status, continuity_valid, generation, ids_json, scope_key
    FROM up_next_removal_snapshots WHERE provider = ? ORDER BY updated_at DESC LIMIT 1`).get(provider);
}

function sampleMovieMedia({ updatedAt = 10_000, positionMs = 600_000 } = {}) {
  return {
    title: "Arrival",
    type: "movie",
    year: 2016,
    ids: { tmdb: "329865", imdb: "tt2543164" },
    positionMs,
    offsetMs: positionMs,
    durationMs: 6_960_000,
    progress: Math.round((positionMs / 6_960_000) * 100),
    updatedAt,
    source: "plex",
  };
}

function plexResumeMovie({ ratingKey = "plex-arrival", viewOffset = 600_000, lastViewedAtSec = 10 } = {}) {
  return {
    ratingKey,
    key: `/library/metadata/${ratingKey}`,
    type: "movie",
    title: "Arrival",
    year: 2016,
    viewOffset,
    duration: 6_960_000,
    lastViewedAt: lastViewedAtSec,
    librarySectionID: "plex-lib",
    // The regression exercises the adapter's conservative full-feed contract.
    // Named TEST Plex currently omits root totalSize, so this does not claim
    // that the observed TEST hub itself is complete.
    Guid: [{ id: "tmdb://329865" }, { id: "imdb://tt2543164" }],
  };
}

function embyResumeMovie({ id = "emby-arrival", positionMs = 600_000, lastPlayedIso = "1970-01-01T00:00:10.000Z" } = {}) {
  return {
    Id: id,
    Type: "Movie",
    Name: "Arrival",
    ProductionYear: 2016,
    ProviderIds: { Tmdb: "329865", Imdb: "tt2543164" },
    RunTimeTicks: 6_960_000 * 10_000,
    UserData: {
      Played: false,
      PlaybackPositionTicks: positionMs * 10_000,
      LastPlayedDate: lastPlayedIso,
    },
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function plexMovieMeta(ratingKey = "plex-arrival") {
  return plexResumeMovie({ ratingKey, lastViewedAtSec: 1733529610 });
}

function embyMovieMeta(id = "emby-arrival") {
  return embyResumeMovie({ id, lastPlayedIso: "2026-12-07T00:00:10.000Z" });
}

function jellyfinResumeMovie({
  id = "jf-arrival", positionMs = 600_000, played = false, playCount = 0, lastPlayedIso = "2026-12-07T00:00:10.000Z",
} = {}) {
  return {
    Id: id,
    Type: "Movie",
    Name: "Arrival",
    ProductionYear: 2016,
    ProviderIds: { Tmdb: "329865", Imdb: "tt2543164" },
    RunTimeTicks: 6_960_000 * 10_000,
    UserData: {
      Played: played,
      PlayCount: playCount,
      PlaybackPositionTicks: positionMs * 10_000,
      LastPlayedDate: lastPlayedIso,
    },
  };
}

function siloCatalogMovie({
  id = "silo-arrival", positionSeconds = 600, played = false, isInProgress = positionSeconds > 0,
  updatedAt = "2026-12-07T00:00:10.000Z", playedAt = null, libraryId = "silo-lib",
} = {}) {
  return {
    content_id: id,
    id,
    type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    library_id: libraryId,
    duration_seconds: 6960,
    user_state: {
      played,
      is_in_progress: isInProgress,
      position_seconds: positionSeconds,
      progress_updated_at: updatedAt,
      ...(playedAt ? { played_at: playedAt, last_played_at: playedAt } : {}),
    },
  };
}

function siloHomeMovie({
  id = "silo-arrival", positionSeconds = 600, updatedAt = "2026-12-07T00:00:10.000Z", libraryId = "silo-lib",
} = {}) {
  return {
    content_id: id,
    type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    library_id: libraryId,
    item_source: "in_progress",
    position_seconds: positionSeconds,
    progress_updated_at: updatedAt,
  };
}

function handleEmbyLikeRequest(url, method, body, state, prefix) {
  const userMatch = url.pathname.match(/^\/Users\/([^/]+)\//);
  const userId = userMatch ? decodeURIComponent(userMatch[1]) : `${prefix}-user`;
  const failFlag = state[`${prefix}Fail`];
  const hideFailFlag = state[`${prefix}HideFail`];
  const resumeList = state[`${prefix}Resume`] || [];
  const isResumableList = state[`${prefix}IsResumable`] ?? resumeList;
  const playedList = state[`${prefix}PlayedItems`] || [];
  const nextUpList = state[`${prefix}NextUp`] || [];
  const seriesList = state[`${prefix}Series`] || [];
  const episodesList = state[`${prefix}Episodes`] || [];
  const libraryMovies = state[`${prefix}LibraryMovies`] || (prefix === "jellyfin" ? [jellyfinResumeMovie()] : [embyResumeMovie()]);
  const itemStateMap = state[`${prefix}ItemState`] || {};
  const defaultLib = state[`${prefix}LibId`] || (prefix === "jellyfin" ? "jf-lib" : (prefix === "emby2" ? "emby2-lib" : "emby-lib"));

  if (url.pathname === `/Users/${userId}/Items/Resume`) {
    if (failFlag) return new Response("Server Error", { status: 500 });
    return jsonResponse({ Items: resumeList, TotalRecordCount: resumeList.length });
  }
  if (url.pathname === "/Shows/NextUp") {
    if (failFlag) return new Response("Server Error", { status: 500 });
    return jsonResponse({ Items: nextUpList, TotalRecordCount: nextUpList.length });
  }
  if (url.pathname === `/Users/${userId}/Items`) {
    if (url.searchParams.get("Filters") === "IsResumable") {
      return jsonResponse({ Items: isResumableList, TotalRecordCount: isResumableList.length });
    }
    if (url.searchParams.get("Filters") === "IsPlayed") {
      return jsonResponse({ Items: playedList, TotalRecordCount: playedList.length });
    }
    if (url.searchParams.get("Filters") === "IsUnplayed") {
      return jsonResponse({ Items: state[`${prefix}UnplayedItems`] || [], TotalRecordCount: (state[`${prefix}UnplayedItems`] || []).length });
    }
    if (url.searchParams.get("IncludeItemTypes") === "Series") {
      return jsonResponse({ Items: seriesList, TotalRecordCount: seriesList.length });
    }
    if (url.searchParams.get("IncludeItemTypes") === "Episode") {
      return jsonResponse({ Items: episodesList, TotalRecordCount: episodesList.length });
    }
    return jsonResponse({ Items: libraryMovies, TotalRecordCount: libraryMovies.length });
  }
  if (url.pathname.endsWith("/HideFromResume")) {
    if (hideFailFlag) return new Response("Hide Error", { status: 500 });
    return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith("/Ancestors")) {
    const idMatch = url.pathname.match(/\/Items\/([^/]+)\/Ancestors$/);
    const id = idMatch ? decodeURIComponent(idMatch[1]) : "";
    const lib = state[`${prefix}ItemLib`]?.[id] || defaultLib;
    return jsonResponse(prefix === "jellyfin" ? [{ Id: lib, Type: "CollectionFolder" }] : { Items: [{ Id: lib, Type: "CollectionFolder" }] });
  }
  if (url.pathname.endsWith("/UserData")) {
    if (hideFailFlag) return new Response("UserData Error", { status: 500 });
    const idMatch = url.pathname.match(/\/Items\/([^/]+)\/UserData$/);
    const id = idMatch ? decodeURIComponent(idMatch[1]) : "";
    if (method === "POST" && body && itemStateMap[id]?.UserData) {
      const patch = JSON.parse(body);
      Object.assign(itemStateMap[id].UserData, patch);
      if (patch.PlaybackPositionTicks === 0) {
        state[`${prefix}Resume`] = resumeList.filter((entry) => String(entry.Id) !== id);
        if (state[`${prefix}IsResumable`]) {
          state[`${prefix}IsResumable`] = state[`${prefix}IsResumable`].filter((entry) => String(entry.Id) !== id);
        }
      }
    }
    return jsonResponse({});
  }
  if (url.pathname.includes("/PlayedItems/")) {
    return jsonResponse({});
  }
  if (url.pathname.startsWith(`/Users/${userId}/Items/`)) {
    const id = decodeURIComponent(url.pathname.slice(`/Users/${userId}/Items/`.length));
    const found = itemStateMap[id]
      || (isResumableList || []).find((m) => String(m.Id) === id)
      || episodesList.find((m) => String(m.Id) === id)
      || libraryMovies.find((m) => String(m.Id) === id)
      || (prefix === "emby" && embyResumeMovie().Id === id ? embyResumeMovie() : null);
    if (!found) return new Response("Not Found", { status: 404 });
    return jsonResponse(found);
  }
  return jsonResponse({ Items: [] });
}

function handleSiloRequest(url, method, body, state) {
  if (url.pathname === "/api/v2/user/libraries") {
    return jsonResponse({ items: state.siloLibraries || [{ id: "silo-lib", name: "Movies", type: "movie" }] });
  }
  if (url.pathname === "/api/v2/home/layout") {
    if (state.siloLayoutFail) return new Response("Server Error", { status: 500 });
    return jsonResponse({ sections: [{ id: state.siloSectionId || "cw-sec", type: "continue_watching" }] });
  }
  if (url.pathname.startsWith("/api/v2/home/sections/") && url.pathname.endsWith("/items")) {
    if (state.siloHomeFail) return new Response("Server Error", { status: 500 });
    const items = state.siloHomeItems || [];
    return jsonResponse({ items, total_count: items.length, item_limit: state.siloHomeLimit || 100, has_more: Boolean(state.siloHomeHasMore) });
  }
  if (url.pathname === "/api/v2/progress") {
    const items = state.siloInProgress || [];
    return jsonResponse({ items, page: { has_more: false } });
  }
  if (url.pathname.startsWith("/api/v2/progress/") && url.pathname.endsWith("/position") && method === "DELETE") {
    if (state.siloClearFail) return new Response("Server Error", { status: 500 });
    const id = decodeURIComponent(url.pathname.slice("/api/v2/progress/".length, -"/position".length));
    state.siloHomeItems = (state.siloHomeItems || []).filter((i) => String(i.content_id || i.id) !== id);
    state.siloInProgress = (state.siloInProgress || []).filter((i) => String(i.content_id || i.id) !== id);
    if (state.siloDetailMap?.[id]?.user_state) {
      state.siloDetailMap[id].user_state.position_seconds = 0;
      state.siloDetailMap[id].user_state.is_in_progress = false;
    }
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/api/v2/catalog") {
    const libId = url.searchParams.get("library_id");
    const items = (state.siloCatalogItems || []).filter((i) => !libId || !i.library_id || i.library_id === libId);
    return jsonResponse({ items, page: { has_more: false } });
  }
  if (url.pathname.startsWith("/api/v2/catalog/series/") && url.pathname.endsWith("/seasons")) {
    return jsonResponse({ items: state.siloSeasons || [{ season_number: 1 }] });
  }
  if (url.pathname.startsWith("/api/v2/catalog/series/") && url.pathname.endsWith("/episodes")) {
    return jsonResponse({ items: state.siloSeriesEpisodes || [] });
  }
  if (url.pathname.startsWith("/api/v2/catalog/items/") && url.pathname.endsWith("/membership")) {
    const id = decodeURIComponent(url.pathname.slice("/api/v2/catalog/items/".length, -"/membership".length));
    const lib = state.siloMembership?.[id] || "silo-lib";
    return jsonResponse({ library_ids: [lib] });
  }
  if (url.pathname.startsWith("/api/v2/catalog/items/")) {
    const id = decodeURIComponent(url.pathname.slice("/api/v2/catalog/items/".length));
    const item = state.siloDetailMap?.[id] || (state.siloCatalogItems || []).find((i) => String(i.content_id || i.id) === id);
    if (!item) return new Response("Not Found", { status: 404 });
    return jsonResponse(item);
  }
  if (url.pathname.startsWith("/api/v2/webhook-sync/webhooks/")) {
    const payload = JSON.parse(body || "{}");
    const cid = String(payload?.item?.id || "");
    if (cid && state.siloDetailMap?.[cid]?.user_state && payload?.playback) {
      const posSec = Math.round(Number(payload.playback.position_ticks || 0) / 10_000_000);
      state.siloDetailMap[cid].user_state.position_seconds = posSec;
      state.siloDetailMap[cid].user_state.is_in_progress = posSec > 0;
      state.siloDetailMap[cid].user_state.progress_updated_at = payload.timestamp;
    }
    return new Response(null, { status: 204 });
  }
  return jsonResponse({ items: [] });
}

function installProviderMock(t, state) {
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = String(options.method || "GET").toUpperCase();
    const body = String(options.body || "");
    calls.push({ url, method, body });

    if (url.hostname === "plex.test") {
      if (url.pathname === "/hubs/continueWatching") {
        if (state.plexFail) return new Response("Server Error", { status: 500 });
        const items = state.plexContinueWatching || [];
        return jsonResponse({
          MediaContainer: {
            size: 1,
            totalSize: items.length,
            offset: Number(url.searchParams.get("X-Plex-Container-Start") || 0),
            Hub: [{ size: items.length, offset: Number(url.searchParams.get("X-Plex-Container-Start") || 0), more: Boolean(state.plexMore), Metadata: items }],
          },
        });
      }
      if (url.pathname.startsWith("/library/metadata/") && url.pathname.endsWith("/allLeaves")) {
        return jsonResponse({ MediaContainer: { Metadata: state.plexEpisodes || [] } });
      }
      if (url.pathname.startsWith("/library/metadata/")) {
        const id = decodeURIComponent(url.pathname.slice("/library/metadata/".length));
        const found = state.plexItemMetadata?.[id]
          || (state.plexEpisodes || []).find((m) => String(m.ratingKey) === id)
          || (state.plexLibraryMovies || []).find((m) => String(m.ratingKey) === id)
          || (plexResumeMovie().ratingKey === id ? plexResumeMovie() : null);
        if (!found) return new Response("Not Found", { status: 404 });
        return jsonResponse({ MediaContainer: { Metadata: [found] } });
      }
      if (url.pathname === "/library/all") {
        const type = url.searchParams.get("type");
        if (type === "2") return jsonResponse({ MediaContainer: { Metadata: state.plexSeries || [] } });
        return jsonResponse({ MediaContainer: { Metadata: state.plexLibraryMovies || [plexResumeMovie()] } });
      }
      if (url.pathname === "/actions/removeFromContinueWatching") {
        if (state.plexHideFail) return new Response("Server Error", { status: 500 });
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/:/progress" || url.pathname === "/:/unscrobble" || url.pathname === "/:/scrobble") {
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/myplex/account") {
        return jsonResponse({ MyPlex: { id: 1 } });
      }
      return jsonResponse({ MediaContainer: { Metadata: [] } });
    }

    if (url.hostname === "emby.test") return handleEmbyLikeRequest(url, method, body, state, "emby");
    if (url.hostname === "emby2.test") return handleEmbyLikeRequest(url, method, body, state, "emby2");
    if (url.hostname === "jellyfin.test") return handleEmbyLikeRequest(url, method, body, state, "jellyfin");
    if (url.hostname === "silo.test") return handleSiloRequest(url, method, body, state);

    throw new Error(`Unexpected fetch URL in test: ${url.toString()}`);
  };

  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

async function configurePlexAndEmby({ upNextEnabled = true } = {}) {
  await saveMediaConfig({
    plex: { baseUrl: "http://plex.test", token: "plex-token", username: "owner" },
    emby: { baseUrl: "http://emby.test", apiKey: "emby-key", userId: "emby-user" },
    upNextSync: { enabled: upNextEnabled },
  });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-server", serverName: "Plex Test", selectedIds: ["plex-lib"] });
  await saveProviderLibraryMonitoring("emby", { serverId: "emby-server", serverName: "Emby Test", selectedIds: ["emby-lib"] });
  return loadMediaConfig();
}

async function configureFourProviders({
  upNextEnabled = true,
  libraryIds = { plex: ["plex-lib"], emby: ["emby-lib"], jellyfin: ["jf-lib"], silo: ["silo-lib"] },
} = {}) {
  const plexDev = getOrCreatePlexAuthDevice({ deviceName: "Plex Test" });
  const embyDev = getOrCreateAuthDevice("emby", { deviceName: "Emby Test" });
  const jfDev = getOrCreateAuthDevice("jellyfin", { deviceName: "JF Test" });
  const siloDev = getOrCreateAuthDevice("silo", { deviceName: "Silo Test" });

  const plex = saveMediaConnection({
    provider: "plex", baseUrl: "http://plex.test", serverId: "plex-server", serverName: "Plex Test",
    authDeviceId: plexDev.id, remoteUserId: "1", remoteUsername: "owner", authKind: "plex_legacy",
    credential: "plex-token", serverCredential: "plex-token", isPrimary: true,
  });
  const emby = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby.test", serverId: "emby-server", serverName: "Emby Test",
    authDeviceId: embyDev.id, remoteUserId: "emby-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key", isPrimary: true,
  });
  const jellyfin = saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://jellyfin.test", serverId: "jf-server", serverName: "JF Test",
    authDeviceId: jfDev.id, remoteUserId: "jf-user", remoteUsername: "owner", authKind: "jellyfin_user",
    credential: "jf-key", isPrimary: true,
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

  await saveMediaConfig({ upNextSync: { enabled: upNextEnabled } });
  saveConnectionLibraryMonitoring(plex.id, { serverId: "plex-server", serverName: "Plex Test", selectedIds: libraryIds.plex });
  saveConnectionLibraryMonitoring(emby.id, { serverId: "emby-server", serverName: "Emby Test", selectedIds: libraryIds.emby });
  saveConnectionLibraryMonitoring(jellyfin.id, { serverId: "jf-server", serverName: "JF Test", selectedIds: libraryIds.jellyfin });
  saveConnectionLibraryMonitoring(silo.id, { serverId: "silo-server", serverName: "Silo Test", selectedIds: libraryIds.silo });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-server", serverName: "Plex Test", selectedIds: libraryIds.plex });
  await saveProviderLibraryMonitoring("emby", { serverId: "emby-server", serverName: "Emby Test", selectedIds: libraryIds.emby });
  await saveProviderLibraryMonitoring("jellyfin", { serverId: "jf-server", serverName: "JF Test", selectedIds: libraryIds.jellyfin });
  await saveProviderLibraryMonitoring("silo", { serverId: "silo-server", serverName: "Silo Test", selectedIds: libraryIds.silo });

  return { plex, emby, jellyfin, silo, config: await loadMediaConfig() };
}

test("removing an item from Emby Continue Watching dismisses it in Plekt, clears stale progress, hides it on Plex, and does not bounce back", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [plexResumeMovie()],
    embyResume: [embyResumeMovie()],
    embyIsResumable: [embyResumeMovie()],
  };
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: 10_000 });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "plex"));
  await runScheduledSync(() => {}, { forceCatchup: true });
  const plexBaseline = readNativeRemovalSnapshot("plex");
  const embyBaseline = readNativeRemovalSnapshot("emby");
  assert.equal(plexBaseline?.status, "succeeded");
  assert.deepEqual(JSON.parse(plexBaseline.ids_json), ["plex-arrival"]);
  assert.equal(embyBaseline?.status, "succeeded");
  assert.deepEqual(JSON.parse(embyBaseline.ids_json), ["emby-arrival"]);

  // User clicks "Remove from Continue Watching" inside Emby (now Emby Resume is empty).
  state.embyResume = [];
  calls.length = 0;

  await refreshUpNextProviderFeeds({ config, triggerOnRecovery: false });
  assert.equal(listUpNextDismissals().length, 0, "dashboard refresh does not infer a Continue Watching removal");
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching" || c.url.pathname.endsWith("/HideFromResume")), false);
  assert.equal(readNativeRemovalSnapshot("plex")?.generation, plexBaseline.generation);
  assert.equal(readNativeRemovalSnapshot("emby")?.generation, embyBaseline.generation);

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  const embyAfterRemoval = readNativeRemovalSnapshot("emby");
  assert.equal(embyAfterRemoval.status, "succeeded");
  assert.equal(embyAfterRemoval.continuity_valid, 1);
  assert.deepEqual(JSON.parse(embyAfterRemoval.ids_json), []);

  assert.equal(listUpNextDismissals().length, 1, "Plekt records an Up Next dismissal when Emby drops the item");
  assert.equal(await getPlaybackProgressForMedia(media), null, "stale resume progress older than the removal is cleared");
  assert.equal(
    calls.some((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching" && c.url.searchParams.get("ratingKey") === "plex-arrival"),
    true,
    "Plex hides the item from Continue Watching",
  );
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.pathname === "/Users/emby-user/Items/emby-arrival/HideFromResume" && c.url.searchParams.get("Hide") === "false"),
    false,
    "Plekt must not unhide and push the item back onto Emby",
  );
});

test("removing an item from Plex Continue Watching dismisses it in Plekt, clears stale progress, hides it on Emby, and does not bounce back", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [plexResumeMovie()],
    embyResume: [embyResumeMovie()],
  };
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: 10_000 });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "emby"));
  await runScheduledSync(() => {}, { forceCatchup: true });
  const plexBaseline = readNativeRemovalSnapshot("plex");
  const embyBaseline = readNativeRemovalSnapshot("emby");
  assert.deepEqual(JSON.parse(plexBaseline.ids_json), ["plex-arrival"]);
  assert.deepEqual(JSON.parse(embyBaseline.ids_json), ["emby-arrival"]);

  // User clicks "Remove from Continue Watching" inside Plex.
  state.plexContinueWatching = [];
  calls.length = 0;

  await refreshUpNextProviderFeeds({ config, triggerOnRecovery: false });
  assert.equal(listUpNextDismissals().length, 0, "dashboard refresh does not infer a Continue Watching removal");
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching" || c.url.pathname.endsWith("/HideFromResume")), false);
  assert.equal(readNativeRemovalSnapshot("plex")?.generation, plexBaseline.generation);
  assert.equal(readNativeRemovalSnapshot("emby")?.generation, embyBaseline.generation);
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  const plexAfterRemoval = readNativeRemovalSnapshot("plex");
  assert.equal(plexAfterRemoval.status, "succeeded");
  assert.equal(plexAfterRemoval.continuity_valid, 1);
  assert.deepEqual(JSON.parse(plexAfterRemoval.ids_json), []);

  assert.equal(listUpNextDismissals().length, 1, "Plekt records an Up Next dismissal when Plex drops the item");
  assert.equal(await getPlaybackProgressForMedia(media), null, "stale resume progress older than the removal is cleared");
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.pathname === "/Users/emby-user/Items/emby-arrival/HideFromResume" && c.url.searchParams.get("Hide") === "true"),
    true,
    "Emby hides the item from Continue Watching via HideFromResume?Hide=true",
  );
  assert.equal(
    calls.some((c) => c.url.pathname === "/:/progress"),
    false,
    "Plekt must not re-push resume progress back to Plex",
  );
});

test("Decision 36 safety: an item never seen in Emby's prior complete snapshot is NOT dismissed or hidden on Plex", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [plexResumeMovie({ ratingKey: "plex-only-arrival" })],
    embyResume: [],
  };
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runScheduledSync(() => {}, { forceCatchup: true });
  await syncUpNextToProviders({ desiredItems: [], config });

  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("plex").ids_json), ["plex-only-arrival"]);
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby").ids_json), []);

  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching"), false);
});

test("failed or partial feed reads never trigger Continue Watching removal sync", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [plexResumeMovie()],
    embyResume: [embyResumeMovie()],
  };
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });

  // Emby fails instead of returning a complete empty snapshot.
  state.embyFail = true;
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Also test explicit failUpNextProviderFeed bookkeeping.
  const gen = startUpNextProviderFeed("emby", "resume");
  failUpNextProviderFeed("emby", "resume", gen, new Error("500 upstream"));

  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching"), false);
});

test("completing a title watched does not record an Up Next dismissal when it drops from Continue Watching", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [plexResumeMovie()],
    embyResume: [embyResumeMovie()],
  };
  installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: 10_000 });
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Title is marked watched after the prior snapshot before Emby drops it from Resume.
  await upsertPlaystateForMedia(media, "watched", new Date(Date.now() + 5_000).toISOString());
  state.embyResume = [];
  state.plexContinueWatching = [];

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0, "completing an item must not create an Up Next dismissal");
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("plex").ids_json), []);
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby").ids_json), []);
});

test("newest change wins: a genuinely newer play after removal revives the item across Plekt and Emby", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby();
  const state = {
    plexContinueWatching: [],
    embyResume: [],
  };
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: 10_000, positionMs: 600_000 });
  recordUpNextDismissal({
    media_key: "movie:arrival:2016",
    media_type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"] },
  }, { now: 20_000 });

  // Seed a newer Plex resume feed and canonical progress after dismissed_at (20_000).
  const newerAt = 30_000;
  const newerMedia = sampleMovieMedia({ updatedAt: newerAt, positionMs: 1_200_000 });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(newerMedia, "plex"));
  const gen = startUpNextProviderFeed("plex", "resume");
  completeUpNextProviderFeed("plex", "resume", gen, [plexResumeMovie({ viewOffset: 1_200_000, lastViewedAtSec: 30 })], { now: newerAt, triggerAutoSync: false });

  await runAutomaticUpNextSync();

  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.pathname === "/Users/emby-user/Items/emby-arrival/HideFromResume" && c.url.searchParams.get("Hide") === "false"),
    true,
    "newer playback after a dismissal unhides and restores Emby Continue Watching",
  );
  assert.ok(await getPlaybackProgressForMedia(media), "newer playback progress remains stored");
});

test("disabled upNextSync does not propagate Continue Watching removals across apps", async (t) => {
  resetTestState();
  const config = await configurePlexAndEmby({ upNextEnabled: false });
  const state = {
    plexContinueWatching: [plexResumeMovie()],
    embyResume: [embyResumeMovie()],
  };
  const calls = installProviderMock(t, state);

  await refreshUpNextProviderFeeds({ config, triggerOnRecovery: false });
  state.embyResume = [];
  calls.length = 0;

  await refreshUpNextProviderFeeds({ config, triggerOnRecovery: false });
  const autoResult = await runAutomaticUpNextSync();

  assert.equal(autoResult.status, "skipped");
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching"), false);
});

function fourProviderMovieState(recentMs = Date.now() - 300_000) {
  const recentIso = new Date(recentMs).toISOString();
  const recentSec = Math.floor(recentMs / 1000);
  const plex = plexResumeMovie({ lastViewedAtSec: recentSec });
  const emby = embyResumeMovie({ lastPlayedIso: recentIso });
  const jf = jellyfinResumeMovie({ lastPlayedIso: recentIso });
  const siloCatalog = siloCatalogMovie({ updatedAt: recentIso });
  const siloHome = siloHomeMovie({ updatedAt: recentIso });
  return {
    plexContinueWatching: [plex],
    plexItemMetadata: { "plex-arrival": plex },
    plexLibraryMovies: [plex],
    embyResume: [emby],
    embyIsResumable: [emby],
    embyItemState: { "emby-arrival": emby },
    embyLibraryMovies: [emby],
    jellyfinResume: [jf],
    jellyfinIsResumable: [jf],
    jellyfinItemState: { "jf-arrival": jf },
    jellyfinLibraryMovies: [jf],
    siloCatalogItems: [siloCatalog],
    siloDetailMap: { "silo-arrival": siloCatalog },
    siloHomeItems: [siloHome],
    siloInProgress: [siloCatalog],
  };
}

function countHideCalls(calls) {
  return {
    plex: calls.filter((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching").length,
    embyHide: calls.filter((c) => c.hostname === "emby.test" ? false : (c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true")).length,
    embyUnhide: calls.filter((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "false").length,
    jellyfinClear: calls.filter((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname.endsWith("/UserData") && c.body === JSON.stringify({ PlaybackPositionTicks: 0 })).length,
    siloClear: calls.filter((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position").length,
  };
}

test("Plex origin removal syncs across Emby, Jellyfin, and Silo with no bounce on second poll", async (t) => {
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: recentMs });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "plex"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  state.plexContinueWatching = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  const dismissals = listUpNextDismissals();
  assert.equal(dismissals.length, 1);
  assert.equal(dismissals[0].source_provider, "plex");
  assert.equal(await getPlaybackProgressForMedia(media), null);

  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname === "/Users/emby-user/Items/emby-arrival/HideFromResume" && c.url.searchParams.get("Hide") === "true"), true);
  const jfPost = calls.find((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname === "/Users/jf-user/Items/jf-arrival/UserData");
  assert.ok(jfPost, "Jellyfin UserData clear is sent");
  assert.deepEqual(JSON.parse(jfPost.body), { PlaybackPositionTicks: 0 });
  assert.equal(calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position"), true);
  assert.equal(calls.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/:/progress"), false);

  // Destinations reflect the hide before second poll.
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/HideFromResume")), false);
});

test("a server skipped in a manual check never looks like an emptied Continue Watching list", async (t) => {
  resetTestState();
  const { emby } = await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);
  const media = sampleMovieMedia({ updatedAt: recentMs });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "emby"));
  await runScheduledSync(() => {}, { forceCatchup: true });
  const before = readNativeRemovalSnapshot("emby", emby.id);
  assert.ok(before);

  state.embyResume = [];
  calls.length = 0;
  const { servers } = await runScheduledSync(() => {}, { forceCatchup: true, excludedConnectionIds: [emby.id] });
  assert.equal(servers.some((server) => server.connectionId === emby.id), false);
  assert.equal(calls.some((c) => c.method === "GET" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/Items/Resume")), false);
  assert.equal(listUpNextDismissals().length, 0);
  assert.ok(await getPlaybackProgressForMedia(media));
  assert.deepEqual(readNativeRemovalSnapshot("emby", emby.id), before);

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 1, "the next full check still sees the real removal");
});

test("Emby origin removal (last item hidden while IsResumable stays positive) hides Plex, Jellyfin, and Silo without unhiding Emby", async (t) => {
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: recentMs });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "emby"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Emby hides the sole Resume item: Items/Resume is empty while IsResumable keeps positive ticks.
  state.embyResume = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(listUpNextDismissals()[0].source_provider, "emby");
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.equal(calls.some((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching" && c.url.searchParams.get("ratingKey") === "plex-arrival"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname === "/Users/jf-user/Items/jf-arrival/UserData"), true);
  assert.equal(calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position"), true);
  assert.equal(calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "false"), false);

  // Second poll: Emby IsResumable still lists the hidden positive item.
  state.plexContinueWatching = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(media), null, "stale IsResumable fallback must not re-import");
  assert.equal(calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume")), false);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
});

test("Jellyfin origin distinguishes explicit PlaybackPositionTicks=0 clear from ordinary completion", async (t) => {
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  state.jellyfinItemState["jf-arrival"].ProviderIds = {
    ...state.jellyfinItemState["jf-arrival"].ProviderIds,
    TmdbCollection: "9485",
  };
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: recentMs });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "jellyfin"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Subcase A: explicit resume clear with unchanged Played/PlayCount/LastPlayedDate.
  state.jellyfinResume = [];
  state.jellyfinIsResumable = [];
  state.jellyfinItemState["jf-arrival"].UserData.PlaybackPositionTicks = 0;
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  const dismissals = listUpNextDismissals();
  assert.equal(dismissals.length, 1);
  assert.equal(dismissals[0].source_provider, "jellyfin");
  assert.equal(dismissals[0].snapshot?.tmdb_id, "329865", "TmdbCollection must not overwrite tmdb");
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.equal(calls.some((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), true);
  assert.equal(calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position"), true);
  assert.equal(listUpNextRemovalJobs().find((j) => j.target_provider === "silo")?.last_error, "");

  state.plexContinueWatching = [];
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });

  // Subcase B: ordinary completion (Played=true, PlayCount increments) must NOT record dismissal.
  resetTestState();
  await configureFourProviders();
  const state2 = fourProviderMovieState(recentMs);
  const calls2 = installProviderMock(t, state2);
  await runScheduledSync(() => {}, { forceCatchup: true });

  state2.jellyfinResume = [];
  state2.jellyfinIsResumable = [];
  state2.jellyfinItemState["jf-arrival"].UserData = {
    Played: true,
    PlayCount: 1,
    PlaybackPositionTicks: 0,
    LastPlayedDate: new Date(recentMs + 120_000).toISOString(),
  };
  calls2.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0, "ordinary Jellyfin completion must not record dismissal");
  assert.equal(calls2.some((c) => c.url.pathname === "/actions/removeFromContinueWatching" || c.url.pathname.endsWith("/HideFromResume")), false);
});

test("Silo origin handles both native Home dismissal (in_progress positive) and explicit resume clear", async (t) => {
  // Subcase A: Silo Home CW dismissal while in_progress stays positive with unchanged timestamp.
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  const media = sampleMovieMedia({ updatedAt: recentMs });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "silo"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  state.siloHomeItems = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(listUpNextDismissals()[0].source_provider, "silo");
  assert.equal(await getPlaybackProgressForMedia(media), null, "stale Silo in_progress must not bounce back");
  assert.equal(calls.some((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname === "/Users/jf-user/Items/jf-arrival/UserData"), true);

  // Second poll with Silo in_progress still positive does not re-import or repeat hides.
  state.plexContinueWatching = [];
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });

  // Subcase B: Silo explicit resume clear (position_seconds === 0 with unchanged played).
  resetTestState();
  await configureFourProviders();
  const state2 = fourProviderMovieState(recentMs);
  const calls2 = installProviderMock(t, state2);
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(media, "silo"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  state2.siloHomeItems = [];
  state2.siloInProgress = [];
  const clearedCatalog = siloCatalogMovie({
    positionSeconds: 0, played: false, isInProgress: false, updatedAt: new Date(recentMs + 10_000).toISOString(),
  });
  const { library_id: _omittedDetailLib, ...clearedDetailWithoutLib } = clearedCatalog;
  state2.siloDetailMap["silo-arrival"] = clearedDetailWithoutLib;
  state2.siloCatalogItems = [clearedCatalog];
  calls2.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(listUpNextDismissals()[0].source_provider, "silo");
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.equal(calls2.some((c) => c.method === "PUT" && c.url.pathname === "/actions/removeFromContinueWatching"), true);
  assert.equal(calls2.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), true);
  assert.equal(calls2.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname === "/Users/jf-user/Items/jf-arrival/UserData"), true);

  state2.plexContinueWatching = [];
  state2.embyResume = [];
  calls2.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(media), null);
  assert.deepEqual(countHideCalls(calls2), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
});

test("movie, partially played episode, and watched rewatch preserve playstate, watch_history, Jellyfin Played/PlayCount, and unrelated Next Up episodes", async (t) => {
  resetTestState();
  const { config } = await configureFourProviders();
  const now = Date.now();
  const oldWatchMs = now - 86_400_000;
  const rewatchProgressMs = now - 120_000;
  const rewatchSec = Math.floor(rewatchProgressMs / 1000);
  const rewatchIso = new Date(rewatchProgressMs).toISOString();

  const s01e01 = {
    title: "Dark Matter - S01E01",
    show_title: "Dark Matter",
    showTitle: "Dark Matter",
    episode_title: "Are You Happy in Your Life?",
    media_type: "episode",
    type: "episode",
    season: 1,
    episode: 1,
    ids: { tmdb: "196322", tvdb: "418197" },
    show_tmdb_id: "196322",
    show_tvdb_id: "418197",
    positionMs: 700_000,
    offsetMs: 700_000,
    durationMs: 3_000_000,
    progress: 23,
    updatedAt: rewatchProgressMs,
    source: "plex",
  };
  const s01e02 = {
    ...s01e01,
    title: "Dark Matter - S01E02",
    episode_title: "Trip of a Lifetime",
    episode: 2,
    positionMs: 400_000,
    offsetMs: 400_000,
    progress: 13,
  };
  const s01e03 = {
    ...s01e01,
    title: "Dark Matter - S01E03",
    episode_title: "The Box",
    episode: 3,
    positionMs: 0,
    offsetMs: 0,
    progress: 0,
  };

  insertWatchRecordSync({
    title: s01e01.title,
    show_title: "Dark Matter",
    episode_title: s01e01.episode_title,
    media_type: "episode",
    season: 1,
    episode: 1,
    tmdb_id: "196322",
    tvdb_id: "418197",
    watched_at: new Date(oldWatchMs).toISOString(),
    source: "plex",
    sync_action: "watched",
  });
  insertWatchRecordSync({
    title: "Dark Matter - S01E02",
    show_title: "Dark Matter",
    episode_title: "Trip of a Lifetime",
    media_type: "episode",
    season: 1,
    episode: 2,
    tmdb_id: "196322",
    tvdb_id: "418197",
    watched_at: new Date(oldWatchMs + 3_600_000).toISOString(),
    source: "plex",
    sync_action: "watched",
  });
  await upsertPlaystateForMedia(s01e01, "watched", new Date(oldWatchMs).toISOString());
  db.prepare("UPDATE playstate SET updated_at = ?").run(oldWatchMs);
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(s01e01, "plex"));
  const historyBefore = db.prepare("SELECT id, title, watched_at, sync_action FROM watch_history ORDER BY id").all();

  const plexEp1 = {
    ratingKey: "plex-dm-e1", key: "/library/metadata/plex-dm-e1", type: "episode",
    title: s01e01.episode_title, grandparentTitle: "Dark Matter", parentIndex: 1, index: 1,
    viewOffset: 700_000, duration: 3_000_000, viewCount: 1, lastViewedAt: rewatchSec, librarySectionID: "plex-lib",
    GrandparentGuid: [{ id: "tmdb://196322" }, { id: "tvdb://418197" }],
  };
  const plexEp2 = {
    ...plexEp1, ratingKey: "plex-dm-e2", key: "/library/metadata/plex-dm-e2",
    title: s01e02.episode_title, index: 2, viewOffset: 400_000, viewCount: 0,
  };
  const embyEp1 = {
    Id: "emby-dm-e1", Type: "Episode", Name: s01e01.episode_title, SeriesName: "Dark Matter",
    ParentIndexNumber: 1, IndexNumber: 1, SeriesProviderIds: { Tmdb: "196322", Tvdb: "418197" },
    RunTimeTicks: 3_000_000 * 10_000,
    UserData: { Played: true, PlayCount: 1, PlaybackPositionTicks: 700_000 * 10_000, LastPlayedDate: rewatchIso },
  };
  const embyEp2 = {
    ...embyEp1, Id: "emby-dm-e2", Name: s01e02.episode_title, IndexNumber: 2,
    UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 400_000 * 10_000, LastPlayedDate: rewatchIso },
  };
  const jfEp1 = {
    Id: "jf-dm-e1", Type: "Episode", Name: s01e01.episode_title, SeriesName: "Dark Matter",
    ParentIndexNumber: 1, IndexNumber: 1, SeriesProviderIds: { Tmdb: "196322", Tvdb: "418197" },
    RunTimeTicks: 3_000_000 * 10_000,
    UserData: { Played: true, PlayCount: 2, PlaybackPositionTicks: 700_000 * 10_000, LastPlayedDate: rewatchIso },
  };
  const jfEp2 = {
    ...jfEp1, Id: "jf-dm-e2", Name: s01e02.episode_title, IndexNumber: 2,
    UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 400_000 * 10_000, LastPlayedDate: rewatchIso },
  };
  const jfEp3 = {
    ...jfEp1, Id: "jf-dm-e3", Name: s01e03.episode_title, IndexNumber: 3,
    UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 0 },
  };
  const siloEp1 = {
    content_id: "silo-dm-e1", id: "silo-dm-e1", type: "episode", title: s01e01.episode_title,
    series_id: "silo-dm-series", series_title: "Dark Matter", season_number: 1, episode_number: 1,
    series_tmdb_id: "196322", series_tvdb_id: "418197", library_id: "silo-lib",
    item_source: "in_progress", position_seconds: 700, progress_updated_at: rewatchIso,
    user_state: { played: true, is_in_progress: true, position_seconds: 700, progress_updated_at: rewatchIso, played_at: new Date(oldWatchMs).toISOString() },
  };
  const siloEp2 = {
    ...siloEp1, content_id: "silo-dm-e2", id: "silo-dm-e2", title: s01e02.episode_title,
    episode_number: 2, position_seconds: 400,
    user_state: { played: false, is_in_progress: true, position_seconds: 400, progress_updated_at: rewatchIso },
  };

  const state = {
    plexContinueWatching: [plexEp1, plexEp2],
    plexSeries: [{ ratingKey: "plex-dm-series", type: "show", title: "Dark Matter", Guid: [{ id: "tmdb://196322" }, { id: "tvdb://418197" }] }],
    plexEpisodes: [plexEp1, plexEp2],
    plexItemMetadata: { "plex-dm-e1": plexEp1, "plex-dm-e2": plexEp2 },
    embyResume: [embyEp1, embyEp2],
    embyIsResumable: [embyEp1, embyEp2],
    embySeries: [{ Id: "emby-dm-series", Type: "Series", Name: "Dark Matter", ProviderIds: { Tmdb: "196322", Tvdb: "418197" } }],
    embyEpisodes: [embyEp1, embyEp2],
    embyItemState: { "emby-dm-e1": embyEp1, "emby-dm-e2": embyEp2 },
    jellyfinResume: [jfEp1, jfEp2],
    jellyfinIsResumable: [jfEp1, jfEp2],
    jellyfinNextUp: [jfEp3],
    jellyfinSeries: [{ Id: "jf-dm-series", Type: "Series", Name: "Dark Matter", ProviderIds: { Tmdb: "196322", Tvdb: "418197" } }],
    jellyfinEpisodes: [jfEp1, jfEp2, jfEp3],
    jellyfinItemState: { "jf-dm-e1": jfEp1, "jf-dm-e2": jfEp2, "jf-dm-e3": jfEp3 },
    siloLibraries: [{ id: "silo-lib", name: "Shows", type: "show" }],
    siloCatalogItems: [{ content_id: "silo-dm-series", id: "silo-dm-series", type: "series", title: "Dark Matter", tmdb_id: "196322", tvdb_id: "418197", library_id: "silo-lib", user_state: { played: false, watched_count: 1, unplayed_count: 2 } }],
    siloSeriesEpisodes: [s01e01, s01e02].map((ep, idx) => idx === 0 ? siloEp1 : siloEp2),
    siloDetailMap: { "silo-dm-e1": siloEp1, "silo-dm-e2": siloEp2 },
    siloHomeItems: [siloEp1, siloEp2],
    siloInProgress: [siloEp1, siloEp2],
  };
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });

  // Remove S01E01 rewatch AND partially played S01E02 from Plex CW.
  state.plexContinueWatching = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  await runAutomaticUpNextSync();

  const dismissals = listUpNextDismissals();
  assert.equal(dismissals.length, 2);
  assert.equal(dismissals.every((d) => d.dismissal_scope === "item"), true);

  // Watched state and watch_history for S01E01 stay untouched.
  const ep1Playstate = await getPlaystateForMedia(s01e01);
  assert.equal(ep1Playstate?.state, "watched");
  const historyAfter = db.prepare("SELECT id, title, watched_at, sync_action FROM watch_history ORDER BY id").all();
  assert.deepEqual(historyAfter, historyBefore);

  // Jellyfin clear preserved Played=true and PlayCount=2.
  assert.equal(state.jellyfinItemState["jf-dm-e1"].UserData.PlaybackPositionTicks, 0);
  assert.equal(state.jellyfinItemState["jf-dm-e1"].UserData.Played, true);
  assert.equal(state.jellyfinItemState["jf-dm-e1"].UserData.PlayCount, 2);
  assert.equal(calls.some((c) => c.url.pathname.includes("/PlayedItems/")), false);

  // Unrelated Next Up episode S01E03 of the SAME show is NOT dismissed and stays in Up Next projection.
  assert.deepEqual(findMatchingUpNextDismissals(s01e03), []);
  const projection = await buildUpNextProjection({ mediaConfig: config, limit: 20 });
  assert.equal(projection.items.some((item) => item.show_title === "Dark Matter" && item.season === 1 && item.episode === 3), true);
});

test("delayed watched updates on Emby, Plex, and canonical playstate never record a dismissal", async (t) => {
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });

  // Emby completed (Played=true, ticks=0) and Plex completed (viewOffset=0), while canonical playstate lagged.
  state.embyResume = [];
  state.embyIsResumable = [];
  state.embyItemState["emby-arrival"].UserData = {
    Played: true, PlayCount: 1, PlaybackPositionTicks: 0, LastPlayedDate: new Date(recentMs + 60_000).toISOString(),
  };
  state.plexContinueWatching = [];
  state.plexItemMetadata["plex-arrival"] = {
    ...plexResumeMovie({ viewOffset: 0, lastViewedAtSec: Math.floor((recentMs + 60_000) / 1000) }),
    viewCount: 1,
  };
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(calls.some((c) => c.url.pathname === "/actions/removeFromContinueWatching" || c.url.pathname.endsWith("/HideFromResume")), false);
});

test("duplicate native item IDs across two Emby connections skip only source_connection_id and still hide secondary Emby", async (t) => {
  resetTestState();
  const plexDev = getOrCreatePlexAuthDevice({ deviceName: "Plex" });
  const embyDev = getOrCreateAuthDevice("emby", { deviceName: "Emby" });
  const plex = saveMediaConnection({
    provider: "plex", baseUrl: "http://plex.test", serverId: "plex-srv", serverName: "Plex",
    authDeviceId: plexDev.id, remoteUserId: "1", remoteUsername: "owner", authKind: "plex_legacy",
    credential: "plex-token", serverCredential: "plex-token", isPrimary: true,
  });
  const embyPrimary = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby.test", serverId: "emby-srv-1", serverName: "Emby Primary",
    authDeviceId: embyDev.id, remoteUserId: "emby-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key-1", isPrimary: true,
  });
  const embySecondary = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby2.test", serverId: "emby-srv-2", serverName: "Emby Secondary",
    authDeviceId: embyDev.id, remoteUserId: "emby2-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key-2", isPrimary: false,
  });
  await saveMediaConfig({ upNextSync: { enabled: true } });
  saveConnectionLibraryMonitoring(plex.id, { serverId: "plex-srv", selectedIds: ["plex-lib"] });
  saveConnectionLibraryMonitoring(embyPrimary.id, { serverId: "emby-srv-1", selectedIds: ["emby-lib"] });
  saveConnectionLibraryMonitoring(embySecondary.id, { serverId: "emby-srv-2", selectedIds: ["emby2-lib"] });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["plex-lib"] });
  await saveProviderLibraryMonitoring("emby", { serverId: "emby-srv-1", selectedIds: ["emby-lib"] });

  const recentMs = Date.now() - 300_000;
  const recentIso = new Date(recentMs).toISOString();
  const dupItem1 = embyResumeMovie({ id: "same-id", lastPlayedIso: recentIso });
  const dupItem2 = embyResumeMovie({ id: "same-id", lastPlayedIso: recentIso });
  const state = {
    plexContinueWatching: [plexResumeMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) })],
    plexItemMetadata: { "plex-arrival": plexResumeMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) }) },
    embyResume: [dupItem1],
    embyIsResumable: [dupItem1],
    embyItemState: { "same-id": dupItem1 },
    embyLibraryMovies: [dupItem1],
    emby2Resume: [dupItem2],
    emby2IsResumable: [dupItem2],
    emby2ItemState: { "same-id": dupItem2 },
    emby2LibraryMovies: [dupItem2],
    emby2LibId: "emby2-lib",
  };
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby", embyPrimary.id).ids_json), ["same-id"]);
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby", embySecondary.id).ids_json), ["same-id"]);

  // Remove from primary Emby only; secondary Emby keeps "same-id".
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });

  const dismissals = listUpNextDismissals();
  assert.equal(dismissals.length, 1);
  assert.equal(dismissals[0].source_connection_id, embyPrimary.id);
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume")),
    false,
    "source Emby connection is skipped",
  );
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.hostname === "emby2.test" && c.url.pathname === "/Users/emby2-user/Items/same-id/HideFromResume" && c.url.searchParams.get("Hide") === "true"),
    true,
    "secondary Emby with identical native ID still gets hidden",
  );
  assert.equal(
    calls.some((c) => c.method === "PUT" && c.url.hostname === "plex.test" && c.url.pathname === "/actions/removeFromContinueWatching"),
    true,
  );
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby", embyPrimary.id).ids_json), []);
  assert.deepEqual(JSON.parse(readNativeRemovalSnapshot("emby", embySecondary.id).ids_json), ["same-id"]);
});

test("one-connection outage, failed secondary destination retry, and next-run recovery retry only the failed destination", async (t) => {
  resetTestState();
  const plexDev = getOrCreatePlexAuthDevice({ deviceName: "Plex" });
  const embyDev = getOrCreateAuthDevice("emby", { deviceName: "Emby" });
  const plex = saveMediaConnection({
    provider: "plex", baseUrl: "http://plex.test", serverId: "plex-srv", serverName: "Plex",
    authDeviceId: plexDev.id, remoteUserId: "1", remoteUsername: "owner", authKind: "plex_legacy",
    credential: "plex-token", serverCredential: "plex-token", isPrimary: true,
  });
  const embyPrimary = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby.test", serverId: "emby-srv-1", serverName: "Emby Primary",
    authDeviceId: embyDev.id, remoteUserId: "emby-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key-1", isPrimary: true,
  });
  const embySecondary = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby2.test", serverId: "emby-srv-2", serverName: "Emby Secondary",
    authDeviceId: embyDev.id, remoteUserId: "emby2-user", remoteUsername: "owner", authKind: "emby_user",
    credential: "emby-key-2", isPrimary: false,
  });
  await saveMediaConfig({ upNextSync: { enabled: true } });
  saveConnectionLibraryMonitoring(plex.id, { serverId: "plex-srv", selectedIds: ["plex-lib"] });
  saveConnectionLibraryMonitoring(embyPrimary.id, { serverId: "emby-srv-1", selectedIds: ["emby-lib"] });
  saveConnectionLibraryMonitoring(embySecondary.id, { serverId: "emby-srv-2", selectedIds: ["emby2-lib"] });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-srv", selectedIds: ["plex-lib"] });
  await saveProviderLibraryMonitoring("emby", { serverId: "emby-srv-1", selectedIds: ["emby-lib"] });

  const recentMs = Date.now() - 300_000;
  const recentIso = new Date(recentMs).toISOString();
  const state = {
    plexContinueWatching: [plexResumeMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) })],
    plexItemMetadata: { "plex-arrival": plexResumeMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) }) },
    embyResume: [embyResumeMovie({ id: "emby-1", lastPlayedIso: recentIso })],
    embyIsResumable: [embyResumeMovie({ id: "emby-1", lastPlayedIso: recentIso })],
    embyItemState: { "emby-1": embyResumeMovie({ id: "emby-1", lastPlayedIso: recentIso }) },
    embyLibraryMovies: [embyResumeMovie({ id: "emby-1", lastPlayedIso: recentIso })],
    emby2Resume: [embyResumeMovie({ id: "emby-2", lastPlayedIso: recentIso })],
    emby2IsResumable: [embyResumeMovie({ id: "emby-2", lastPlayedIso: recentIso })],
    emby2ItemState: { "emby-2": embyResumeMovie({ id: "emby-2", lastPlayedIso: recentIso }) },
    emby2LibraryMovies: [embyResumeMovie({ id: "emby-2", lastPlayedIso: recentIso })],
    emby2LibId: "emby2-lib",
  };
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });

  // Secondary connection has a scan outage: its snapshot fails with continuity_valid=0 and 0 dismissals.
  state.emby2Fail = true;
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(["failed", "partial"].includes(readNativeRemovalSnapshot("emby", embySecondary.id).status), true);
  assert.equal(readNativeRemovalSnapshot("emby", embySecondary.id).continuity_valid, 0);
  assert.equal(listUpNextDismissals().length, 0);

  // Secondary recovers, then Plex removes item while secondary HideFromResume returns 500.
  state.emby2Fail = false;
  await runScheduledSync(() => {}, { forceCatchup: true });
  state.plexContinueWatching = [];
  state.emby2HideFail = true;
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  const jobsAfterFirst = listUpNextRemovalJobs();
  const primaryJob = jobsAfterFirst.find((j) => j.target_connection_id === embyPrimary.id);
  const secondaryJob = jobsAfterFirst.find((j) => j.target_connection_id === embySecondary.id);
  assert.equal(primaryJob?.status, "completed");
  assert.equal(secondaryJob?.status, "failed");
  assert.equal(secondaryJob?.attempts >= 1, true);

  // Next scheduled sync after secondary recovers retries ONLY secondaryJob.
  state.emby2HideFail = false;
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });

  const jobsAfterRetry = listUpNextRemovalJobs();
  assert.equal(jobsAfterRetry.find((j) => j.target_connection_id === embyPrimary.id)?.status, "completed");
  assert.equal(jobsAfterRetry.find((j) => j.target_connection_id === embySecondary.id)?.status, "completed");
  assert.equal(calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume")), false);
  assert.equal(calls.some((c) => c.url.hostname === "emby2.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), true);
});

test("echo deduplication: destination dropping item after Plekt hid it creates no second dismissal or duplicate jobs", async (t) => {
  resetTestState();
  await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });
  state.plexContinueWatching = [];
  await runScheduledSync(() => {}, { forceCatchup: true });

  const initialDismissals = listUpNextDismissals();
  const initialJobs = listUpNextRemovalJobs();
  assert.equal(initialDismissals.length, 1);
  assert.equal(initialJobs.length, 3);

  // All destinations now reflect the hide on the next poll.
  state.embyResume = [];
  state.jellyfinResume = [];
  state.jellyfinIsResumable = [];
  state.jellyfinItemState["jf-arrival"].UserData.PlaybackPositionTicks = 0;
  state.siloHomeItems = [];
  state.siloInProgress = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(listUpNextDismissals()[0].id, initialDismissals[0].id);
  assert.equal(listUpNextRemovalJobs().length, initialJobs.length);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
});

test("disabled upNextSync with queued hides dispatches zero hides, resets continuity, and re-enabling baselines fresh", async (t) => {
  resetTestState();
  const { emby, config } = await configureFourProviders({ upNextEnabled: true });
  const recentMs = Date.now() - 300_000;
  const state = fourProviderMovieState(recentMs);
  const calls = installProviderMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(readNativeRemovalSnapshot("plex").continuity_valid, 1);

  // Trigger a Plex removal where Emby fails so a failed hide job stays queued.
  state.plexContinueWatching = [];
  state.embyHideFail = true;
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextRemovalJobs({ status: "failed" }).some((j) => j.target_connection_id === emby.id), true);

  // Disable upNextSync while the failed job exists; snapshot continuity resets.
  await saveMediaConfig({ ...config, upNextSync: { enabled: false } });
  const disabledConfig = await loadMediaConfig();
  assert.equal(readNativeRemovalSnapshot("plex").continuity_valid, 0);
  assert.equal(readNativeRemovalSnapshot("emby").continuity_valid, 0);

  state.embyHideFail = false;
  state.embyResume = [];
  calls.length = 0;

  const jobRetryResult = await processPendingUpNextRemovalJobs(disabledConfig, { forceRetry: true });
  assert.equal(jobRetryResult.skipped, true);
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
  assert.equal(listUpNextRemovalJobs({ status: "failed" }).length, 1);

  // Re-enable upNextSync and verify the next complete scan establishes a fresh baseline
  // (no new dismissals for items that dropped while sync was disabled).
  db.prepare("DELETE FROM up_next_dismissals").run();
  db.prepare("DELETE FROM up_next_removal_jobs").run();
  await saveMediaConfig({ ...disabledConfig, upNextSync: { enabled: true } });
  assert.equal(readNativeRemovalSnapshot("jellyfin").continuity_valid, 0);
  state.jellyfinResume = [];
  state.jellyfinIsResumable = [];
  state.jellyfinItemState["jf-arrival"].UserData.PlaybackPositionTicks = 0;
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0, "re-enabling treats the next complete scan as a fresh baseline");
  assert.equal(readNativeRemovalSnapshot("jellyfin").continuity_valid, 1);
  assert.deepEqual(countHideCalls(calls), { plex: 0, embyHide: 0, embyUnhide: 0, jellyfinClear: 0, siloClear: 0 });
});
