import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-cw-removal-matrix-");

const { db } = await import("../server/src/db.js");
const { __resetEmbySeriesCache, fetchEmbyResumableItems } = await import("../server/src/utils/embyClient.js");
const { __resetJellyfinSeriesCache } = await import("../server/src/utils/jellyfinClient.js");
const { __resetPlexIdentityCache } = await import("../server/src/utils/plexClient.js");
const { clearServerIdentityCache, invalidateLibraryMembershipCache } = await import("../server/src/utils/librarySelection.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveManualSiloWriteback } = await import("../server/src/utils/siloWriteback.js");
const {
  loadMediaConfig,
  saveConnectionLibraryMonitoring,
  saveMediaConfig,
  saveProviderLibraryMonitoring,
} = await import("../server/src/utils/configStore.js");
const {
  deletePlaybackProgressSync,
  getPlaybackProgressForMedia,
  mediaToPlaybackProgressRecord,
  upsertPlaybackProgress,
} = await import("../server/src/utils/dataRepo.js");
const { listUpNextDismissals, recordUpNextDismissal, restoreUpNextDismissal } = await import("../server/src/utils/upNextDismissals.js");
const { completeUpNextProviderFeed, startUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
const { corroborateRemovalCandidates } = await import("../server/src/utils/upNextRemovalCorroboration.js");
const {
  applyConfirmedContinueWatchingRemoval,
  guardPlaybackProgressAgainstDismissal,
  hideUpNextAcrossAllConnections,
  listUpNextRemovalJobs,
  processPendingUpNextRemovalJobs,
} = await import("../server/src/utils/upNextRemovalPropagation.js");
const { syncUpNextToProviders } = await import("../server/src/utils/upNextProviderSync.js");
const { runAutomaticUpNextSync } = await import("../server/src/utils/upNextAutoSync.js");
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

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json" },
});

function sampleMovieMedia({ updatedAt = 10_000, positionMs = 600_000, source = "plex" } = {}) {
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
    source,
  };
}

function plexMovie({ ratingKey = "plex-arrival", viewOffset = 600_000, lastViewedAtSec = 10 } = {}) {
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
    Guid: [{ id: "tmdb://329865" }, { id: "imdb://tt2543164" }],
  };
}

function embyLikeMovie(id = "emby-arrival", { positionMs = 600_000, played = false, playCount = 0, lastPlayedIso = "" } = {}) {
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
      ...(lastPlayedIso ? { LastPlayedDate: lastPlayedIso } : {}),
    },
  };
}

function siloCatalogMovie({
  id = "silo-arrival", positionSeconds = 600, played = false, isInProgress = positionSeconds > 0, updatedAt = "",
} = {}) {
  return {
    content_id: id,
    id,
    type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    library_id: "silo-lib",
    duration_seconds: 6960,
    user_state: {
      played,
      is_in_progress: isInProgress,
      position_seconds: positionSeconds,
      ...(updatedAt ? { progress_updated_at: updatedAt } : {}),
    },
  };
}

function siloHomeMovie({ id = "silo-arrival", positionSeconds = 600, updatedAt = "" } = {}) {
  return {
    content_id: id,
    type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    library_id: "silo-lib",
    item_source: "in_progress",
    position_seconds: positionSeconds,
    ...(updatedAt ? { progress_updated_at: updatedAt } : {}),
  };
}

function installMatrixMock(t, state) {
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
            size: state.plexOuterSize ?? 1,
            totalSize: items.length,
            offset: Number(url.searchParams.get("X-Plex-Container-Start") || 0),
            Hub: [{
              size: state.plexRailSize ?? items.length,
              offset: Number(url.searchParams.get("X-Plex-Container-Start") || 0),
              more: Boolean(state.plexMore),
              Metadata: items,
            }],
          },
        });
      }
      if (url.pathname.startsWith("/library/metadata/")) {
        const id = decodeURIComponent(url.pathname.slice("/library/metadata/".length));
        const found = state.plexItemMetadata?.[id]
          || (state.plexLibraryMovies || []).find((m) => String(m.ratingKey) === id)
          || (plexMovie().ratingKey === id ? plexMovie() : null);
        if (!found) return new Response("Not Found", { status: 404 });
        return jsonResponse({ MediaContainer: { Metadata: [found] } });
      }
      if (url.pathname === "/library/all") {
        if (url.searchParams.get("type") === "2" && state.plexSeries) {
          return jsonResponse({ MediaContainer: { Metadata: state.plexSeries } });
        }
        if (url.searchParams.get("type") === "4" && state.plexEpisodes) {
          return jsonResponse({ MediaContainer: { Metadata: state.plexEpisodes } });
        }
        return jsonResponse({ MediaContainer: { Metadata: state.plexLibraryMovies || [plexMovie()] } });
      }
      if (url.pathname.startsWith("/library/metadata/") && url.pathname.endsWith("/allLeaves")) {
        const id = decodeURIComponent(url.pathname.slice("/library/metadata/".length, -"/allLeaves".length));
        const eps = (state.plexEpisodes || []).filter((m) => String(m.grandparentRatingKey) === id);
        if (!eps.length) return new Response("Not Found", { status: 404 });
        return jsonResponse({ MediaContainer: { Metadata: eps } });
      }
      if (url.pathname === "/actions/removeFromContinueWatching" || url.pathname === "/:/progress" || url.pathname === "/:/unscrobble") {
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/myplex/account") return jsonResponse({ MyPlex: { id: 1 } });
      return jsonResponse({ MediaContainer: { Metadata: [] } });
    }

    if (url.hostname === "emby.test" || url.hostname === "jellyfin.test") {
      const prefix = url.hostname === "emby.test" ? "emby" : "jellyfin";
      const defaultLib = prefix === "emby" ? "emby-lib" : "jf-lib";
      const resumeList = state[`${prefix}Resume`] || [];
      const isResumableList = state[`${prefix}IsResumable`] ?? resumeList;
      const itemStateMap = state[`${prefix}ItemState`] || {};
      const libraryMovies = state[`${prefix}LibraryMovies`] || [embyLikeMovie(prefix === "emby" ? "emby-arrival" : "jf-arrival")];

      if (url.pathname.endsWith("/Items/Resume")) {
        if (state[`${prefix}ResumeStatus`]) return new Response("Upstream Error", { status: state[`${prefix}ResumeStatus`] });
        if (typeof state[`${prefix}PagedResume`] === "function") return state[`${prefix}PagedResume`](url);
        return jsonResponse({ Items: resumeList, TotalRecordCount: resumeList.length });
      }
      if (url.pathname === "/Shows/NextUp") return jsonResponse({ Items: [], TotalRecordCount: 0 });
      if (/\/Users\/[^/]+\/Items$/.test(url.pathname)) {
        if (url.searchParams.get("Filters") === "IsResumable") {
          return jsonResponse({ Items: isResumableList, TotalRecordCount: isResumableList.length });
        }
        if (url.searchParams.get("Filters") === "IsPlayed" || url.searchParams.get("Filters") === "IsUnplayed") {
          return jsonResponse({ Items: [], TotalRecordCount: 0 });
        }
        if (url.searchParams.get("IncludeItemTypes") === "Episode" && state[`${prefix}Episodes`]) {
          return jsonResponse({ Items: state[`${prefix}Episodes`], TotalRecordCount: state[`${prefix}Episodes`].length });
        }
        return jsonResponse({ Items: libraryMovies, TotalRecordCount: libraryMovies.length });
      }
      if (url.pathname.endsWith("/HideFromResume")) return new Response(null, { status: 204 });
      if (url.pathname.endsWith("/Ancestors")) {
        return jsonResponse(prefix === "jellyfin" ? [{ Id: defaultLib, Type: "CollectionFolder" }] : { Items: [{ Id: defaultLib, Type: "CollectionFolder" }] });
      }
      if (url.pathname.endsWith("/UserData")) {
        const idMatch = url.pathname.match(/\/Items\/([^/]+)\/UserData$/);
        const id = idMatch ? decodeURIComponent(idMatch[1]) : "";
        if (method === "POST" && body && itemStateMap[id]?.UserData) {
          Object.assign(itemStateMap[id].UserData, JSON.parse(body));
        }
        return jsonResponse({});
      }
      if (/\/Users\/[^/]+\/Items\/[^/]+$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split("/").pop());
        const found = itemStateMap[id]
          || (isResumableList || []).find((m) => String(m.Id) === id)
          || libraryMovies.find((m) => String(m.Id) === id);
        if (!found) return new Response("Not Found", { status: 404 });
        return jsonResponse(found);
      }
      return jsonResponse({ Items: [] });
    }

    if (url.hostname === "silo.test") {
      if (url.pathname === "/api/v2/user/libraries") return jsonResponse({ items: state.siloLibraries || [{ id: "silo-lib", name: "Movies", type: "movie" }] });
      if (url.pathname === "/api/v2/home/layout") return jsonResponse({ sections: [{ id: "cw-sec", type: "continue_watching" }] });
      if (url.pathname === "/api/v2/home/sections/cw-sec/items") {
        const items = state.siloHomeItems || [];
        return jsonResponse({ items, total_count: items.length, item_limit: 100, has_more: false });
      }
      if (url.pathname === "/api/v2/progress") return jsonResponse({ items: state.siloInProgress || [], page: { has_more: false } });
      if (url.pathname.startsWith("/api/v2/progress/") && url.pathname.endsWith("/position") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.pathname.startsWith("/api/v2/catalog/series/") && url.pathname.endsWith("/seasons")) {
        return jsonResponse({ items: state.siloSeasons || [{ season_number: 1 }] });
      }
      if (url.pathname.startsWith("/api/v2/catalog/series/") && url.pathname.endsWith("/episodes")) {
        return jsonResponse({ items: state.siloSeriesEpisodes || [] });
      }
      if (url.pathname === "/api/v2/catalog") return jsonResponse({ items: state.siloCatalogItems || [], page: { has_more: false } });
      if (url.pathname.startsWith("/api/v2/catalog/items/") && url.pathname.endsWith("/membership")) {
        return jsonResponse({ library_ids: ["silo-lib"] });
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

    throw new Error(`Unexpected fetch URL in matrix test: ${url.toString()}`);
  };

  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

async function configureFourProviders({ embyUserId = "emby-user", plexLib = "plex-lib" } = {}) {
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
    authDeviceId: embyDev.id, remoteUserId: embyUserId, remoteUsername: "owner", authKind: "emby_user",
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

  await saveMediaConfig({ upNextSync: { enabled: true } });
  saveConnectionLibraryMonitoring(plex.id, { serverId: "plex-server", selectedIds: [plexLib] });
  saveConnectionLibraryMonitoring(emby.id, { serverId: "emby-server", selectedIds: ["emby-lib"] });
  saveConnectionLibraryMonitoring(jellyfin.id, { serverId: "jf-server", selectedIds: ["jf-lib"] });
  saveConnectionLibraryMonitoring(silo.id, { serverId: "silo-server", selectedIds: ["silo-lib"] });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-server", selectedIds: [plexLib] });
  await saveProviderLibraryMonitoring("emby", { serverId: "emby-server", selectedIds: ["emby-lib"] });
  await saveProviderLibraryMonitoring("jellyfin", { serverId: "jf-server", selectedIds: ["jf-lib"] });
  await saveProviderLibraryMonitoring("silo", { serverId: "silo-server", selectedIds: ["silo-lib"] });

  return { plex, emby, jellyfin, silo, config: await loadMediaConfig() };
}

test("playback during polling interval takes precedence over ambiguous polled removal", async (t) => {
  resetTestState();
  const { plex, config } = await configureFourProviders();
  const state = {
    plexContinueWatching: [plexMovie({ lastViewedAtSec: 50 })],
    plexItemMetadata: { "plex-arrival": plexMovie({ lastViewedAtSec: 50 }) },
  };
  const calls = installMatrixMock(t, state);

  // Store verified playback inside [previousLastSeenAt=100_000, scanEndedAt=200_000] and > priorSourceUpdatedAt=50_000.
  const mediaInInterval = sampleMovieMedia({ updatedAt: 150_000, positionMs: 1_500_000, source: "emby" });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(mediaInInterval, "emby"));

  const corr = await corroborateRemovalCandidates({
    provider: "plex",
    conn: config.connections[plex.id],
    config,
    candidates: [{
      provider: "plex",
      connectionId: plex.id,
      providerItemId: "plex-arrival",
      previousLastSeenAt: 100_000,
      scanStartedAt: 190_000,
      scanEndedAt: 200_000,
      priorItem: { id: "plex-arrival", isResume: true, positionMs: 600_000, sourceUpdatedAt: 50_000, played: false, media: mediaInInterval },
    }],
  });
  assert.equal(corr.confirmed.length, 0);
  assert.equal(corr.skipped[0]?.reason, "newer_playback_in_interval");

  const applyRes = await applyConfirmedContinueWatchingRemoval({
    media: mediaInInterval,
    sourceProvider: "plex",
    sourceConnectionId: plex.id,
    windowStartAt: 100_000,
    windowEndAt: 200_000,
    detectedAt: 200_000,
    priorSourceUpdatedAt: 50_000,
    config,
  });
  assert.equal(applyRes.applied, false);
  assert.equal(applyRes.reason, "newer_playback_in_interval");
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal((await getPlaybackProgressForMedia(mediaInInterval))?.position_ms, 1_500_000);
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/HideFromResume")), false);
});

test("delayed stale playback and undated positions are blocked in syncResumableMedia, guardPlaybackProgressAgainstDismissal, and propagateKnownProgress", async (t) => {
  resetTestState();
  const { config } = await configureFourProviders();
  const now = Date.now();
  const priorAt = now - 600_000;
  const winStart = now - 300_000;
  const winEnd = now - 10_000;
  const state = {
    plexContinueWatching: [],
    embyResume: [],
    jellyfinResume: [],
    siloHomeItems: [],
    siloInProgress: [],
  };
  const calls = installMatrixMock(t, state);

  const baseMedia = sampleMovieMedia({ updatedAt: priorAt, positionMs: 600_000 });
  recordUpNextDismissal({
    media_key: "movie:arrival:2016",
    media_type: "movie",
    title: "Arrival",
    year: 2016,
    tmdb_id: "329865",
    imdb_id: "tt2543164",
    provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"], jellyfin: ["jf-arrival"], silo: ["silo-arrival"] },
    dismissal_scope: "item",
    source_provider: "plex",
    window_start_at: winStart,
    window_end_at: winEnd,
    detected_at: winEnd,
    prior_source_updated_at: priorAt,
  }, { now: winEnd, queueAutoSync: false });

  // 1) Guard directly blocks playAt < window_start_at, playAt <= prior_source_updated_at, and playAt === 0.
  for (const staleTs of [winStart - 5_000, priorAt, 0]) {
    const guard = guardPlaybackProgressAgainstDismissal(baseMedia, { sourceUpdatedAt: staleTs, hasRealProgress: true });
    assert.equal(guard.allowed, false, `guard must block stale/undated timestamp ${staleTs}`);
    assert.equal(guard.revived, false);
  }

  // 2) propagateKnownProgress (via syncUpNextToProviders) blocks all 3 stale/undated positions.
  const gen = startUpNextProviderFeed("plex", "resume");
  completeUpNextProviderFeed("plex", "resume", gen, [], { now: winEnd, triggerAutoSync: false });
  const embyGen = startUpNextProviderFeed("emby", "resume");
  completeUpNextProviderFeed("emby", "resume", embyGen, [], { now: winEnd, triggerAutoSync: false });
  for (const staleTs of [winStart - 5_000, priorAt, 0]) {
    const pushRes = await syncUpNextToProviders({
      config,
      desiredItems: [{
        id: "movie|tmdb:329865",
        media_key: "movie:arrival:2016",
        media_type: "movie",
        queue_kind: "resume",
        title: "Arrival",
        year: 2016,
        tmdb_id: "329865",
        imdb_id: "tt2543164",
        position_ms: 900_000,
        duration_ms: 6_960_000,
        progress: 13,
        updated_at: staleTs,
        provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"] },
      }],
    });
    assert.equal(pushRes.progress[0]?.status, "skipped");
  }
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/UserData") || c.url.pathname.endsWith("/HideFromResume")), false);

  // 3) syncResumableMedia (via runScheduledSync) blocks stale Emby positions and undated Emby positions.
  for (const staleIso of [new Date(winStart - 5_000).toISOString(), new Date(priorAt).toISOString(), ""]) {
    const embyStale = embyLikeMovie("emby-arrival", { positionMs: 900_000, lastPlayedIso: staleIso });
    state.embyResume = [embyStale];
    state.embyIsResumable = [embyStale];
    state.embyItemState = { "emby-arrival": embyStale };
    calls.length = 0;

    await runScheduledSync(() => {}, { forceCatchup: true });
    assert.equal(await getPlaybackProgressForMedia(baseMedia), null);
    assert.equal(listUpNextDismissals().length, 1);
    assert.equal(calls.some((c) => c.url.pathname === "/:/progress" || c.url.pathname.endsWith("/HideFromResume")), false);
  }
});

test("genuinely newer playback before or during dispatch cancels pending/failed hide jobs and restores destinations including Emby unhide", async (t) => {
  resetTestState();
  const { plex, emby, jellyfin, config } = await configureFourProviders();
  const baseNow = Date.now() - 120_000;
  const state = {
    plexContinueWatching: [],
    embyResume: [],
    embyItemState: { "emby-arrival": embyLikeMovie("emby-arrival", { positionMs: 600_000 }) },
    embyLibraryMovies: [embyLikeMovie("emby-arrival", { positionMs: 600_000 })],
    jellyfinResume: [],
    jellyfinItemState: { "jf-arrival": embyLikeMovie("jf-arrival", { positionMs: 600_000 }) },
    jellyfinLibraryMovies: [embyLikeMovie("jf-arrival", { positionMs: 600_000 })],
    siloHomeItems: [],
    siloInProgress: [],
    siloCatalogItems: [siloCatalogMovie()],
    siloDetailMap: { "silo-arrival": siloCatalogMovie() },
  };
  const calls = installMatrixMock(t, state);

  const media = sampleMovieMedia({ updatedAt: baseNow - 60_000 });
  const seedDismissalWithQueuedJobs = (at) => {
    const dismissalId = recordUpNextDismissal({
      media_key: "movie:arrival:2016",
      media_type: "movie",
      title: "Arrival",
      year: 2016,
      tmdb_id: "329865",
      imdb_id: "tt2543164",
      provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"], jellyfin: ["jf-arrival"], silo: ["silo-arrival"] },
      dismissal_scope: "item",
      source_provider: "plex",
      source_connection_id: plex.id,
      window_start_at: at - 10_000,
      window_end_at: at,
      detected_at: at,
      prior_source_updated_at: at - 60_000,
    }, { now: at, queueAutoSync: false });
    db.prepare(`INSERT INTO up_next_removal_jobs
      (id, dismissal_id, dismissal_at, media_key, media_json, source_provider, source_connection_id, target_provider, target_connection_id, status, attempts, last_error, next_retry_at, created_at, updated_at)
      VALUES (?, ?, ?, 'movie:arrival:2016', ?, 'plex', ?, ?, ?, ?, 1, 'upstream 500', 0, ?, ?)`).run(
      `${dismissalId}|emby|${emby.id}`, dismissalId, at, JSON.stringify(media), plex.id, "emby", emby.id, "failed", at, at,
    );
    db.prepare(`INSERT INTO up_next_removal_jobs
      (id, dismissal_id, dismissal_at, media_key, media_json, source_provider, source_connection_id, target_provider, target_connection_id, status, attempts, last_error, next_retry_at, created_at, updated_at)
      VALUES (?, ?, ?, 'movie:arrival:2016', ?, 'plex', ?, ?, ?, ?, 0, '', 0, ?, ?)`).run(
      `${dismissalId}|jellyfin|${jellyfin.id}`, dismissalId, at, JSON.stringify(media), plex.id, "jellyfin", jellyfin.id, "pending", at, at,
    );
    return dismissalId;
  };

  // Subcase A: genuinely newer playback BEFORE dispatch retires dismissal and cancels pending/failed jobs.
  seedDismissalWithQueuedJobs(baseNow);
  const guardRes = guardPlaybackProgressAgainstDismissal(media, { sourceUpdatedAt: baseNow + 30_000, hasRealProgress: true });
  assert.equal(guardRes.allowed, true);
  assert.equal(guardRes.revived, true);
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(listUpNextRemovalJobs({ status: "cancelled" }).length, 2);

  const retryAfterBefore = await processPendingUpNextRemovalJobs(config, { forceRetry: true });
  assert.equal(retryAfterBefore.results.length, 0);
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/HideFromResume")), false);

  // Subcase B: genuinely newer playback arrives DURING queued retry -> job processor cancels hide jobs instead of running them,
  // and automatic Up Next sync propagates newer progress including HideFromResume?Hide=false on Emby.
  db.prepare("DELETE FROM up_next_removal_jobs").run();
  seedDismissalWithQueuedJobs(baseNow);
  const newerAt = baseNow + 60_000;
  const newerMedia = sampleMovieMedia({ updatedAt: newerAt, positionMs: 1_500_000, source: "plex" });
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(newerMedia, "plex"));
  const pGen = startUpNextProviderFeed("plex", "resume");
  completeUpNextProviderFeed("plex", "resume", pGen, [plexMovie({ viewOffset: 1_500_000, lastViewedAtSec: Math.floor(newerAt / 1000) })], { now: newerAt, triggerAutoSync: false });
  calls.length = 0;

  const dispatchRes = await processPendingUpNextRemovalJobs(config, { forceRetry: true });
  assert.equal(dispatchRes.cancelled >= 1, true);
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(listUpNextRemovalJobs({ status: ["pending", "failed"] }).length, 0);
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), false);

  await runAutomaticUpNextSync();
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname === "/Users/emby-user/Items/emby-arrival/HideFromResume" && c.url.searchParams.get("Hide") === "false"),
    true,
    "revived item unhides Emby via HideFromResume?Hide=false",
  );
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname === "/Users/jf-user/Items/jf-arrival/UserData"),
    true,
  );
});

for (const origin of ["plex", "emby", "jellyfin", "silo"]) {
  test(`newer-play revival from ${origin} source retires dismissal and propagates newer position`, async (t) => {
    resetTestState();
    await configureFourProviders();
    const dismissAt = Date.now() - 120_000;
    const newerAt = dismissAt + 60_000;
    const newerIso = new Date(newerAt).toISOString();
    const newerSec = Math.floor(newerAt / 1000);

    const state = {
      plexContinueWatching: origin === "plex" ? [plexMovie({ viewOffset: 1_500_000, lastViewedAtSec: newerSec })] : [],
      plexItemMetadata: { "plex-arrival": plexMovie({ viewOffset: 1_500_000, lastViewedAtSec: newerSec }) },
      embyResume: origin === "emby" ? [embyLikeMovie("emby-arrival", { positionMs: 1_500_000, lastPlayedIso: newerIso })] : [],
      embyItemState: { "emby-arrival": embyLikeMovie("emby-arrival", { positionMs: 600_000 }) },
      embyLibraryMovies: [embyLikeMovie("emby-arrival", { positionMs: 600_000 })],
      jellyfinResume: origin === "jellyfin" ? [embyLikeMovie("jf-arrival", { positionMs: 1_500_000, lastPlayedIso: newerIso })] : [],
      jellyfinItemState: { "jf-arrival": embyLikeMovie("jf-arrival", { positionMs: 600_000 }) },
      jellyfinLibraryMovies: [embyLikeMovie("jf-arrival", { positionMs: 600_000 })],
      siloHomeItems: origin === "silo" ? [siloHomeMovie({ positionSeconds: 1500, updatedAt: newerIso })] : [],
      siloInProgress: origin === "silo" ? [siloCatalogMovie({ positionSeconds: 1500, updatedAt: newerIso })] : [],
      siloCatalogItems: [siloCatalogMovie({ positionSeconds: origin === "silo" ? 1500 : 0, isInProgress: origin === "silo", updatedAt: origin === "silo" ? newerIso : "" })],
      siloDetailMap: { "silo-arrival": siloCatalogMovie({ positionSeconds: origin === "silo" ? 1500 : 0, isInProgress: origin === "silo", updatedAt: origin === "silo" ? newerIso : "" }) },
    };
    const calls = installMatrixMock(t, state);

    recordUpNextDismissal({
      media_key: "movie:arrival:2016",
      media_type: "movie",
      title: "Arrival",
      year: 2016,
      tmdb_id: "329865",
      imdb_id: "tt2543164",
      provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"], jellyfin: ["jf-arrival"], silo: ["silo-arrival"] },
      dismissal_scope: "item",
      source_provider: "plex",
      window_start_at: dismissAt - 10_000,
      window_end_at: dismissAt,
      detected_at: dismissAt,
      prior_source_updated_at: dismissAt - 60_000,
    }, { now: dismissAt, queueAutoSync: false });

    await runScheduledSync(() => {}, { forceCatchup: true });
    await runAutomaticUpNextSync();

    assert.equal(listUpNextDismissals().length, 0, `${origin} newer play retires dismissal`);
    const stored = await getPlaybackProgressForMedia(sampleMovieMedia());
    assert.equal(stored?.position_ms, 1_500_000);
    if (origin !== "emby") {
      assert.equal(
        calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "false"),
        true,
        `${origin} revival unhides Emby`,
      );
    }
    if (origin !== "plex") {
      assert.equal(calls.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/:/progress"), true);
    }
    if (origin !== "jellyfin") {
      assert.equal(calls.some((c) => c.url.hostname === "jellyfin.test" && c.url.pathname.endsWith("/UserData")), true);
    }
    if (origin !== "silo") {
      assert.equal(calls.some((c) => c.url.hostname === "silo.test" && c.url.pathname.startsWith("/api/v2/webhook-sync/webhooks/")), true);
    }
  });
}

test("Plekt manual removal (hideUpNextAcrossAllConnections) hides across all 4 providers", async (t) => {
  resetTestState();
  const { config } = await configureFourProviders();
  const state = {
    plexLibraryMovies: [plexMovie()],
    embyLibraryMovies: [embyLikeMovie("emby-arrival")],
    jellyfinItemState: { "jf-arrival": embyLikeMovie("jf-arrival", { played: true, playCount: 1 }) },
    jellyfinLibraryMovies: [embyLikeMovie("jf-arrival", { played: true, playCount: 1 })],
    siloCatalogItems: [siloCatalogMovie()],
    siloDetailMap: { "silo-arrival": siloCatalogMovie() },
  };
  const calls = installMatrixMock(t, state);

  const now = Date.now();
  const media = {
    ...sampleMovieMedia({ updatedAt: now }),
    media_key: "movie:arrival:2016",
    provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"], jellyfin: ["jf-arrival"], silo: ["silo-arrival"] },
  };
  const dismissalId = recordUpNextDismissal(media, { now, queueAutoSync: false });
  const outcome = await hideUpNextAcrossAllConnections(config, media, {}, { lane: "interactive", dismissalId, dismissalAt: now });

  assert.equal(outcome.errors.length, 0);
  assert.equal(outcome.hidden.length, 4);
  assert.deepEqual(listUpNextRemovalJobs().map((j) => [j.target_provider, j.status]).sort(), [
    ["emby", "completed"],
    ["jellyfin", "completed"],
    ["plex", "completed"],
    ["silo", "completed"],
  ]);
  assert.equal(calls.some((c) => c.method === "PUT" && c.url.hostname === "plex.test" && c.url.pathname === "/actions/removeFromContinueWatching"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "true"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname.endsWith("/UserData") && c.body === JSON.stringify({ PlaybackPositionTicks: 0 })), true);
  assert.equal(calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position"), true);
});

test("detector safety: Plex expiry window (>15 weeks) and capped/partial Plex rails never record dismissals", async (t) => {
  resetTestState();
  await configureFourProviders();
  const expiredSec = Math.floor((Date.now() - 16 * 7 * 86_400_000) / 1000);
  const expiredMovie = plexMovie({ ratingKey: "plex-expired", lastViewedAtSec: expiredSec });
  const state = {
    plexContinueWatching: [expiredMovie],
    plexItemMetadata: { "plex-expired": expiredMovie },
    plexLibraryMovies: [expiredMovie],
  };
  const calls = installMatrixMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });

  // Capped/partial rail (more: true) breaks continuity and records zero dismissals.
  state.plexMore = true;
  state.plexContinueWatching = [];
  await runScheduledSync(() => {}, { forceCatchup: true });
  const partialSnap = db.prepare("SELECT status, continuity_valid FROM up_next_removal_snapshots WHERE provider = 'plex'").get();
  assert.equal(partialSnap.status, "partial");
  assert.equal(partialSnap.continuity_valid, 0);
  assert.equal(listUpNextDismissals().length, 0);

  // Restore fresh baseline, then drop item with post-2000 lastViewedAt > 15 weeks old -> skipped as possible_plex_expiry.
  state.plexMore = false;
  state.plexContinueWatching = [expiredMovie];
  await runScheduledSync(() => {}, { forceCatchup: true });
  state.plexContinueWatching = [];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0);
  assert.equal(calls.some((c) => c.url.pathname.endsWith("/HideFromResume")), false);
});

test("detector safety: pagination failure recovers as fresh baseline, scope changes reset continuity, and Emby IsResumable fallback works on failed native Resume", async (t) => {
  // 1) Emby pagination failure (page 2 returns 500) -> partial, 0 dismissals; next complete scan recovers as fresh baseline.
  resetTestState();
  const { emby, plex } = await configureFourProviders();
  const recentMs = Date.now() - 300_000;
  const recentIso = new Date(recentMs).toISOString();
  const emby1 = embyLikeMovie("emby-1", { lastPlayedIso: recentIso });
  const emby2 = embyLikeMovie("emby-2", { lastPlayedIso: recentIso });
  const state = {
    embyResume: [emby1, emby2],
    embyItemState: { "emby-1": emby1, "emby-2": emby2 },
    plexContinueWatching: [plexMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) })],
    plexItemMetadata: { "plex-arrival": plexMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) }) },
  };
  const calls = installMatrixMock(t, state);

  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(db.prepare("SELECT continuity_valid FROM up_next_removal_snapshots WHERE provider = 'emby'").get().continuity_valid, 1);

  state.embyPagedResume = (url) => {
    const start = Number(url.searchParams.get("StartIndex") || 0);
    if (start === 0) return jsonResponse({ Items: [emby1], TotalRecordCount: 2, StartIndex: 0 });
    return new Response("Page 2 Error", { status: 500 });
  };
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(db.prepare("SELECT continuity_valid FROM up_next_removal_snapshots WHERE provider = 'emby'").get().continuity_valid, 0);
  assert.equal(listUpNextDismissals().length, 0);

  // Recover with complete scan omitting emby-2 -> fresh baseline, zero dismissals!
  state.embyPagedResume = null;
  state.embyResume = [emby1];
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(db.prepare("SELECT continuity_valid FROM up_next_removal_snapshots WHERE provider = 'emby'").get().continuity_valid, 1);
  assert.equal(listUpNextDismissals().length, 0);

  // 2) Account / library scope change resets continuity and baselines fresh without false dismissals.
  const embyDev = getOrCreateAuthDevice("emby", { deviceName: "Emby User 2" });
  const embyReauthed = saveMediaConnection({
    provider: "emby", baseUrl: "http://emby.test", serverId: "emby-server", serverName: "Emby Test",
    authDeviceId: embyDev.id, remoteUserId: "emby-user-2", remoteUsername: "second", authKind: "emby_user",
    credential: "emby-key-2", isPrimary: true,
  });
  saveConnectionLibraryMonitoring(embyReauthed.id, { serverId: "emby-server", selectedIds: ["emby-lib"] });
  saveConnectionLibraryMonitoring(plex.id, { serverId: "plex-server", selectedIds: ["plex-lib-2"] });
  await saveProviderLibraryMonitoring("plex", { serverId: "plex-server", selectedIds: ["plex-lib-2"] });
  state.embyResume = [];
  state.plexContinueWatching = [];
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 0);

  // 3) Failed Emby native Resume feed (404) with usable IsResumable fallback still returns fallback items and records 0 dismissals.
  resetTestState();
  await configureFourProviders();
  const fallbackMovie = embyLikeMovie("emby-fallback", { positionMs: 750_000, lastPlayedIso: recentIso });
  const state2 = {
    embyResume: [emby1],
    embyIsResumable: [fallbackMovie],
    embyItemState: { "emby-1": emby1, "emby-fallback": fallbackMovie },
    plexContinueWatching: [plexMovie({ lastViewedAtSec: Math.floor(recentMs / 1000) })],
  };
  installMatrixMock(t, state2);

  await runScheduledSync(() => {}, { forceCatchup: true });
  state2.embyResumeStatus = 404;
  await runScheduledSync(() => {}, { forceCatchup: true });

  const cfg = await loadMediaConfig();
  const fallbackItems = await fetchEmbyResumableItems(cfg.emby);
  assert.equal(fallbackItems.map((i) => i.Id).includes("emby-fallback"), true);
  assert.equal(db.prepare("SELECT continuity_valid FROM up_next_removal_snapshots WHERE provider = 'emby'").get().continuity_valid, 0);
  assert.equal(listUpNextDismissals().length, 0);
  assert.ok(emby.id);
});

test("Emby IsResumable fallback ghost is suppressed after restoreUpNextDismissal while unhidden Decision 22 discovery still works", async (t) => {
  // Subcase A: hidden Emby IsResumable ghost must not resurrect after restoreUpNextDismissal
  // or block newer Plex progress from reaching Silo.
  resetTestState();
  const { config } = await configureFourProviders();
  const baseMs = Date.now() - 120_000;
  const baseIso = new Date(baseMs).toISOString();
  const embyHidden = embyLikeMovie("emby-arrival", { positionMs: 3_873_000, lastPlayedIso: baseIso });
  const jfMovie = embyLikeMovie("jf-arrival", { positionMs: 3_873_000, lastPlayedIso: baseIso });
  const siloMovie = siloCatalogMovie({ positionSeconds: 3873, updatedAt: baseIso });
  const plexInitial = plexMovie({ viewOffset: 3_873_000, lastViewedAtSec: Math.floor(baseMs / 1000) });

  const state = {
    plexContinueWatching: [plexInitial],
    plexItemMetadata: { "plex-arrival": plexInitial },
    plexLibraryMovies: [plexInitial],
    embyResume: [embyHidden],
    embyIsResumable: [embyHidden],
    embyItemState: { "emby-arrival": embyHidden },
    embyLibraryMovies: [embyHidden],
    jellyfinResume: [jfMovie],
    jellyfinIsResumable: [jfMovie],
    jellyfinItemState: { "jf-arrival": jfMovie },
    jellyfinLibraryMovies: [jfMovie],
    siloCatalogItems: [siloMovie],
    siloDetailMap: { "silo-arrival": siloMovie },
    siloHomeItems: [{ content_id: "silo-arrival", type: "movie", title: "Arrival", year: 2016, tmdb_id: "329865", imdb_id: "tt2543164", library_id: "silo-lib", item_source: "in_progress", position_seconds: 3873, progress_updated_at: baseIso }],
    siloInProgress: [siloMovie],
  };
  const calls = installMatrixMock(t, state);

  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(sampleMovieMedia({ updatedAt: baseMs, positionMs: 3_873_000, source: "plex" }), "plex"));
  await runScheduledSync(() => {}, { forceCatchup: true });

  const media = {
    ...sampleMovieMedia({ updatedAt: baseMs, positionMs: 3_873_000 }),
    media_key: "movie:none:none:imdb:tt2543164",
    provider_items: { plex: ["plex-arrival"], emby: ["emby-arrival"], jellyfin: ["jf-arrival"], silo: ["silo-arrival"] },
  };
  const dismissalAt = baseMs + 5_000;
  deletePlaybackProgressSync(media);
  const dismissalId = recordUpNextDismissal(media, { now: dismissalAt, queueAutoSync: false });
  await hideUpNextAcrossAllConnections(config, media, {}, { lane: "interactive", dismissalId, dismissalAt });

  // All native rails reflect the hide on the next poll (while Emby IsResumable retains the 3873s ghost).
  state.plexContinueWatching = [];
  state.embyResume = [];
  state.jellyfinResume = [];
  state.jellyfinIsResumable = [];
  state.siloHomeItems = [];
  state.siloInProgress = [];
  state.siloDetailMap["silo-arrival"] = siloCatalogMovie({ positionSeconds: 0, isInProgress: false, updatedAt: new Date(dismissalAt).toISOString() });
  state.siloCatalogItems = [state.siloDetailMap["silo-arrival"]];
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Explicit restore deletes the dismissal, then Plex receives a newer 65% play (4195750 ms).
  assert.equal(restoreUpNextDismissal(dismissalId), true);
  const newerSec = Math.floor((dismissalAt + 10_000) / 1000);
  const plexNewer = plexMovie({ viewOffset: 4_195_750, lastViewedAtSec: newerSec });
  state.plexContinueWatching = [plexNewer];
  state.plexItemMetadata["plex-arrival"] = plexNewer;
  state.plexLibraryMovies = [plexNewer];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });

  const stored = await getPlaybackProgressForMedia(media);
  assert.equal(stored?.position_ms, 4_195_750, "newer Plex 65% progress must win, never overwritten by hidden Emby IsResumable ghost");
  assert.equal(
    calls.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/:/progress" && c.url.searchParams.get("time") === "3873000"),
    false,
    "hidden Emby ghost must not overwrite Plex",
  );
  assert.equal(
    calls.some((c) => c.url.hostname === "silo.test" && c.url.pathname.startsWith("/api/v2/webhook-sync/webhooks/") && c.body.includes("41957500000")),
    true,
    "Plex 65% must propagate cleanly to Silo without being blocked by an Emby-primed progress_loop",
  );

  // Subcase B: Decision 22 unhidden discovery still works when native /Items/Resume is empty
  // and no removal job hid that item after its LastPlayedDate.
  resetTestState();
  await configureFourProviders();
  const unhiddenIso = new Date(Date.now() - 30_000).toISOString();
  const unhiddenEmby = embyLikeMovie("emby-unhidden", { positionMs: 900_000, lastPlayedIso: unhiddenIso });
  const state2 = {
    embyResume: [],
    embyIsResumable: [unhiddenEmby],
    embyItemState: { "emby-unhidden": unhiddenEmby },
    embyLibraryMovies: [unhiddenEmby],
    plexLibraryMovies: [plexMovie()],
    jellyfinLibraryMovies: [embyLikeMovie("jf-arrival")],
    siloCatalogItems: [siloCatalogMovie({ positionSeconds: 0, isInProgress: false })],
    siloDetailMap: { "silo-arrival": siloCatalogMovie({ positionSeconds: 0, isInProgress: false }) },
  };
  const calls2 = installMatrixMock(t, state2);

  await runScheduledSync(() => {}, { forceCatchup: true });
  const discovered = await getPlaybackProgressForMedia(sampleMovieMedia());
  assert.equal(discovered?.position_ms, 900_000, "Decision 22 unhidden IsResumable discovery still propagates");
  assert.equal(calls2.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/:/progress" && c.url.searchParams.get("time") === "900000"), true);
});

test("Matrix 12: slow Emby removal corroboration beats fast stale Plex progress via two-phase barrier", async (t) => {
  resetTestState();
  await configureFourProviders();

  const baseMs = Date.now() - 120_000;
  const baseIso = new Date(baseMs).toISOString();
  const embyBefore = embyLikeMovie("emby-arrival", { positionMs: 3_873_000, lastPlayedIso: baseIso });
  const jfMovie = embyLikeMovie("jf-arrival", { positionMs: 3_873_000, lastPlayedIso: baseIso });
  const siloMovie = siloCatalogMovie({ positionSeconds: 3873, isInProgress: true, updatedAt: baseIso });
  // Plex retains a slightly newer stale lastViewedAtSec (+5s) than Emby's original play.
  const plexStale = plexMovie({ viewOffset: 3_873_000, lastViewedAtSec: Math.floor((baseMs + 5_000) / 1000) });

  const state = {
    plexContinueWatching: [plexStale],
    plexItemMetadata: { "plex-arrival": plexStale },
    plexLibraryMovies: [plexStale],
    embyResume: [embyBefore],
    embyIsResumable: [embyBefore],
    embyItemState: { "emby-arrival": embyBefore },
    embyLibraryMovies: [embyBefore],
    jellyfinResume: [jfMovie],
    jellyfinIsResumable: [jfMovie],
    jellyfinItemState: { "jf-arrival": jfMovie },
    jellyfinLibraryMovies: [jfMovie],
    siloCatalogItems: [siloMovie],
    siloDetailMap: { "silo-arrival": siloMovie },
    siloHomeItems: [{ content_id: "silo-arrival", type: "movie", title: "Arrival", year: 2016, tmdb_id: "329865", imdb_id: "tt2543164", library_id: "silo-lib", item_source: "in_progress", position_seconds: 3873, progress_updated_at: baseIso }],
    siloInProgress: [siloMovie],
    slowEmbyCorroborationMs: 0,
  };
  const calls = installMatrixMock(t, state);
  const mockFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const urlStr = String(input);
    if (state.slowEmbyCorroborationMs > 0 && urlStr.includes("emby.test") && urlStr.includes("/Users/emby-user/Items/emby-arrival")) {
      await new Promise((r) => setTimeout(r, state.slowEmbyCorroborationMs));
    }
    return mockFetch(input, options);
  };

  // Seed baseline snapshot across all 4 providers.
  await runScheduledSync(() => {}, { forceCatchup: true });

  // Simulate user hiding Arrival on Emby while Plex still serves the stale CW item,
  // and delay Emby corroboration so Plex finishes detection first and waits at the barrier.
  state.embyResume = [];
  state.slowEmbyCorroborationMs = 150;
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });

  assert.equal(
    calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/HideFromResume") && c.url.searchParams.get("Hide") === "false"),
    false,
    "fast stale Plex feed must not unhide Emby before slow Emby removal commits",
  );
  assert.equal(
    calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/UserData") && c.method === "POST"),
    false,
    "fast stale Plex feed must not push progress back to Emby",
  );
  assert.equal(calls.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/actions/removeFromContinueWatching"), true);
  assert.equal(calls.some((c) => c.method === "POST" && c.url.hostname === "jellyfin.test" && c.url.pathname.endsWith("/UserData") && c.body === JSON.stringify({ PlaybackPositionTicks: 0 })), true);
  assert.equal(calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/silo-arrival/position"), true);
  assert.equal(listUpNextDismissals().length, 1);
  assert.equal(await getPlaybackProgressForMedia(sampleMovieMedia()), null);
});

test("Matrix 13: Silo newer-position revival propagates after recent outbound writeback and dismissal within WRITEBACK_ECHO_WINDOW_MS", async (t) => {
  resetTestState();
  await configureFourProviders();

  const baseMs = Date.now() - 25_000;
  const baseIso = new Date(baseMs).toISOString();
  const jfInitial = embyLikeMovie("jf-arrival", { positionMs: 2_784_000, lastPlayedIso: baseIso });
  const siloZero = siloCatalogMovie({ positionSeconds: 0, isInProgress: false });

  const state = {
    plexContinueWatching: [],
    plexLibraryMovies: [plexMovie({ viewOffset: 0, lastViewedAtSec: 0 })],
    embyResume: [],
    embyIsResumable: [],
    embyItemState: { "emby-arrival": embyLikeMovie("emby-arrival", { positionMs: 0 }) },
    embyLibraryMovies: [embyLikeMovie("emby-arrival", { positionMs: 0 })],
    jellyfinResume: [jfInitial],
    jellyfinIsResumable: [jfInitial],
    jellyfinItemState: { "jf-arrival": jfInitial },
    jellyfinLibraryMovies: [jfInitial],
    siloCatalogItems: [siloZero],
    siloDetailMap: { "silo-arrival": siloZero },
    siloHomeItems: [],
    siloInProgress: [],
  };
  const calls = installMatrixMock(t, state);

  // 1) Jellyfin seeds 2784s across Plex, Emby, and Silo (priming Silo writeback delivery + loop_keys).
  await runScheduledSync(() => {}, { forceCatchup: true });
  const mirroredSilo = siloCatalogMovie({ positionSeconds: 2784, isInProgress: true, updatedAt: baseIso });
  state.siloHomeItems = [siloHomeMovie({ positionSeconds: 2784, updatedAt: baseIso })];
  state.siloInProgress = [mirroredSilo];
  state.siloDetailMap["silo-arrival"] = mirroredSilo;
  state.siloCatalogItems = [mirroredSilo];
  await runScheduledSync(() => {}, { forceCatchup: true });

  // 2) Jellyfin clears resume, triggering dismissal and Silo clear while loop_keys are still fresh.
  state.jellyfinResume = [];
  state.jellyfinIsResumable = [];
  state.jellyfinItemState["jf-arrival"] = embyLikeMovie("jf-arrival", { positionMs: 0 });
  state.siloHomeItems = [];
  state.siloInProgress = [];
  state.siloDetailMap["silo-arrival"] = siloCatalogMovie({ positionSeconds: 0, isInProgress: false });
  state.siloCatalogItems = [state.siloDetailMap["silo-arrival"]];
  await runScheduledSync(() => {}, { forceCatchup: true });
  assert.equal(listUpNextDismissals().length, 1);

  // 3) Age outbound loop_keys & delivery by 25s (past 15s syncOrchestrator LOOP_WINDOW_MS,
  // still well inside Silo's 10-minute WRITEBACK_ECHO_WINDOW_MS), then revive Arrival on Silo
  // at a different position (3480s) & newer timestamp.
  const ageShiftMs = 25_000;
  for (const row of db.prepare("SELECT id, value, created_at FROM loop_keys").all()) {
    db.prepare("UPDATE loop_keys SET value = ?, created_at = ? WHERE id = ?")
      .run(String(Number(row.value) - ageShiftMs), Number(row.created_at) - ageShiftMs, row.id);
  }
  const agedIso = new Date(Date.now() - ageShiftMs).toISOString();
  db.prepare("UPDATE silo_writeback_deliveries SET readback_checked_at = ?, updated_at = ?, created_at = ?")
    .run(agedIso, agedIso, agedIso);

  const reviveAt = Date.now() + 2_500;
  const reviveIso = new Date(reviveAt).toISOString();
  const revivedSilo = siloCatalogMovie({ positionSeconds: 3480, isInProgress: true, updatedAt: reviveIso });
  state.siloHomeItems = [siloHomeMovie({ positionSeconds: 3480, updatedAt: reviveIso })];
  state.siloInProgress = [revivedSilo];
  state.siloDetailMap["silo-arrival"] = revivedSilo;
  state.siloCatalogItems = [revivedSilo];
  calls.length = 0;

  await runScheduledSync(() => {}, { forceCatchup: true });

  assert.equal(listUpNextDismissals().length, 0, "newer Silo revival must retire active dismissal");
  assert.equal((await getPlaybackProgressForMedia(sampleMovieMedia()))?.position_ms, 3_480_000);
  assert.equal(calls.some((c) => c.url.hostname === "plex.test" && c.url.pathname === "/:/progress" && c.url.searchParams.get("time") === "3480000"), true);
  assert.equal(calls.some((c) => c.url.hostname === "emby.test" && c.url.pathname.endsWith("/UserData") && c.body.includes("34800000000")), true);
  assert.equal(calls.some((c) => c.url.hostname === "jellyfin.test" && c.url.pathname.endsWith("/UserData") && c.body.includes("34800000000")), true);
});

test("Matrix 14: Emby episode removal omitting SeriesProviderIds resolves SeriesId via withSeriesIdentity so playback_progress and Silo clear cleanly", async (t) => {
  resetTestState();
  await configureFourProviders();

  const baseMs = Date.now() - 120_000;
  const baseIso = new Date(baseMs).toISOString();
  const baseSec = Math.floor(baseMs / 1000);

  const embySeries = {
    Id: "emby-acolyte-series",
    Type: "Series",
    Name: "The Acolyte",
    ProviderIds: { Tvdb: "393197", Imdb: "tt12262202", Tmdb: "114479" },
  };
  // Mirrors real Emby 4.10.2.0: SeriesId present, SeriesProviderIds omitted, ProviderIds has episode IDs only.
  const embyEp2 = {
    Id: "emby-acolyte-s01e02",
    Type: "Episode",
    Name: "Revenge / Justice",
    SeriesId: "emby-acolyte-series",
    SeriesName: "The Acolyte",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    ProviderIds: { Tvdb: "10326090", Imdb: "tt15387022" },
    RunTimeTicks: 21_900_000_000,
    UserData: { Played: false, PlayCount: 0, PlaybackPositionTicks: 6_570_000_000, LastPlayedDate: baseIso },
  };
  const jfEp2 = {
    ...embyEp2,
    Id: "jf-acolyte-s01e02",
    SeriesId: "jf-acolyte-series",
    SeriesProviderIds: { Tvdb: "393197", Imdb: "tt12262202", Tmdb: "114479" },
    UserData: { ...embyEp2.UserData },
  };
  const plexSeries = {
    ratingKey: "plex-acolyte-series",
    key: "/library/metadata/plex-acolyte-series",
    type: "show",
    title: "The Acolyte",
    year: 2024,
    librarySectionID: "plex-lib",
    Guid: [{ id: "imdb://tt12262202" }, { id: "tmdb://114479" }, { id: "tvdb://393197" }],
  };
  const plexEp2 = {
    ratingKey: "plex-acolyte-s01e02",
    key: "/library/metadata/plex-acolyte-s01e02",
    type: "episode",
    title: "Revenge / Justice",
    grandparentTitle: "The Acolyte",
    grandparentRatingKey: "plex-acolyte-series",
    GrandparentGuid: [{ id: "imdb://tt12262202" }, { id: "tmdb://114479" }, { id: "tvdb://393197" }],
    parentIndex: 1,
    index: 2,
    viewOffset: 657_000,
    duration: 2_190_000,
    lastViewedAt: baseSec,
    librarySectionID: "plex-lib",
    Guid: [{ id: "imdb://tt15387022" }, { id: "tvdb://10326090" }],
  };
  const siloSeries = {
    content_id: "series-tvdb-393197",
    id: "series-tvdb-393197",
    type: "series",
    title: "The Acolyte",
    tvdb_id: "393197",
    tmdb_id: "114479",
    imdb_id: "tt12262202",
    library_id: "silo-lib",
    user_state: { played: false, watched_count: 1, unplayed_count: 7 },
  };
  const siloEp2 = {
    content_id: "episode-tvdb-393197-1-2",
    id: "episode-tvdb-393197-1-2",
    type: "episode",
    title: "Revenge / Justice",
    series_title: "The Acolyte",
    series_id: "series-tvdb-393197",
    series_tvdb_id: "393197",
    series_tmdb_id: "114479",
    series_imdb_id: "tt12262202",
    season_number: 1,
    episode_number: 2,
    library_id: "silo-lib",
    duration_seconds: 2190,
    user_state: { played: false, is_in_progress: true, position_seconds: 657, progress_updated_at: baseIso },
  };

  const state = {
    plexContinueWatching: [plexEp2],
    plexSeries: [plexSeries],
    plexEpisodes: [plexEp2],
    plexItemMetadata: { "plex-acolyte-s01e02": plexEp2, "plex-acolyte-series": plexSeries },
    embyResume: [embyEp2],
    embyIsResumable: [embyEp2],
    embyEpisodes: [embyEp2],
    embyItemState: { "emby-acolyte-s01e02": embyEp2, "emby-acolyte-series": embySeries },
    jellyfinResume: [jfEp2],
    jellyfinIsResumable: [jfEp2],
    jellyfinEpisodes: [jfEp2],
    jellyfinItemState: { "jf-acolyte-s01e02": jfEp2 },
    siloLibraries: [{ id: "silo-lib", name: "Shows", type: "show" }],
    siloCatalogItems: [siloSeries],
    siloSeasons: [{ season_number: 1 }],
    siloSeriesEpisodes: [siloEp2],
    siloDetailMap: { "episode-tvdb-393197-1-2": siloEp2 },
    siloHomeItems: [{ ...siloEp2, item_source: "in_progress", position_seconds: 657, progress_updated_at: baseIso }],
    siloInProgress: [siloEp2],
  };
  const calls = installMatrixMock(t, state);

  // Baseline sync populates snapshot and playback_progress (keyed with series imdb tt12262202).
  await runScheduledSync(() => {}, { forceCatchup: true });
  const epMedia = {
    title: "The Acolyte - S01E02",
    showTitle: "The Acolyte",
    type: "episode",
    media_type: "episode",
    season: 1,
    episode: 2,
    ids: { imdb: "tt12262202", tmdb: "114479", tvdb: "393197" },
    show_imdb_id: "tt12262202",
    show_tmdb_id: "114479",
    show_tvdb_id: "393197",
  };
  assert.equal((await getPlaybackProgressForMedia(epMedia))?.position_ms, 657_000);

  // User hides S01E02 on Emby (removed from /Items/Resume while UserData still has ticks > 0).
  state.embyResume = [];
  calls.length = 0;
  await runScheduledSync(() => {}, { forceCatchup: true });

  const dismissals = listUpNextDismissals();
  assert.equal(dismissals.length, 1);
  assert.equal(dismissals[0].media_key, "episode:1:2:imdb:tt12262202", "dismissal must resolve series IMDb via SeriesId");
  assert.equal(await getPlaybackProgressForMedia(epMedia), null, "playback_progress must be cleared");
  assert.equal(
    calls.some((c) => c.method === "DELETE" && c.url.hostname === "silo.test" && c.url.pathname === "/api/v2/progress/episode-tvdb-393197-1-2/position"),
    true,
    "Silo episode position must be cleared using resolved series IDs",
  );
  const siloJob = listUpNextRemovalJobs().find((j) => j.target_provider === "silo");
  assert.equal(siloJob?.status, "completed");
  assert.equal(siloJob?.last_error, "");
});
