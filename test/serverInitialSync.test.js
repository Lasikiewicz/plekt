import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-server-initial-sync-");
process.env.API_KEY = "initial-sync-test-key-1234567890";

const {
  executeServerInitialSync,
  normalizeServerInitialSyncRequest,
  preflightServerInitialSync,
} = await import("../server/src/utils/serverInitialSync.js");
const repo = await import("../server/src/utils/dataRepo.js");
const {
  appendMediaForceSyncActivity,
  createMediaForceSyncActivity,
  finishMediaForceSyncActivity,
  getActiveMediaForceSyncActivity,
} = await import("../server/src/utils/mediaForceSyncActivity.js");
const { handleServerInitialSyncStatus } = await import("../server/src/routes/sync.js");

const BASE_CONFIG = {
  libraryMonitoring: true,
  connections: {
    "silo-1": {
      connectionId: "silo-1",
      provider: "silo",
      serverName: "Silo Box",
      serverId: "srv-silo",
      baseUrl: "http://silo.test",
      profileId: "prof-a",
      apiKey: "prof-key",
      writebackConfigured: true,
      libraryMonitoring: { serverId: "srv-silo", selectedIds: ["3"], updatedAt: 1 },
    },
    "silo-readonly": {
      connectionId: "silo-readonly",
      provider: "silo",
      serverName: "ReadOnly Silo",
      serverId: "srv-ro",
      baseUrl: "http://silo-ro.test",
      profileId: "prof-a",
      apiKey: "prof-key",
      writebackConfigured: false,
      libraryMonitoring: { serverId: "srv-ro", selectedIds: ["3"], updatedAt: 1 },
    },
    "jf-nolibs": {
      connectionId: "jf-nolibs",
      provider: "jellyfin",
      serverName: "Jellyfin Empty",
      serverId: "srv-jf",
      baseUrl: "http://jf.test",
      apiKey: "k",
      userId: "u",
      libraryMonitoring: { serverId: "srv-jf", selectedIds: [], updatedAt: 1 },
    },
  },
};

test("normalizeServerInitialSyncRequest and preflightServerInitialSync enforce confirmation, monitored libraries, and writeback guards", () => {
  assert.throws(() => normalizeServerInitialSyncRequest({ connectionId: "silo-1", mode: "combine", confirmed: false }), { code: "CONFIRMATION_REQUIRED" });
  assert.throws(() => normalizeServerInitialSyncRequest({ connectionId: "silo-1", mode: "unknown", confirmed: true }), { code: "INVALID_INITIAL_SYNC_MODE" });
  assert.throws(() => preflightServerInitialSync({ connectionId: "missing", mode: "combine", confirmed: true }, BASE_CONFIG), { code: "CONNECTION_NOT_FOUND" });
  assert.throws(() => preflightServerInitialSync({ connectionId: "jf-nolibs", mode: "combine", confirmed: true }, BASE_CONFIG), { code: "NO_MONITORED_LIBRARIES" });
  assert.throws(() => preflightServerInitialSync({ connectionId: "silo-readonly", mode: "plekt_source_of_truth", confirmed: true }, BASE_CONFIG), { code: "SILO_WRITEBACK_REQUIRED" });
  assert.throws(() => preflightServerInitialSync({ connectionId: "silo-readonly", mode: "combine", confirmed: true }, BASE_CONFIG), { code: "SILO_WRITEBACK_REQUIRED" });

  // Connected server as source of truth works even without outbound writeback.
  const pre = preflightServerInitialSync({ connectionId: "silo-readonly", mode: "server_source_of_truth", confirmed: true }, BASE_CONFIG);
  assert.equal(pre.serverLabel, "ReadOnly Silo");
  assert.equal(pre.mode, "server_source_of_truth");
});

test("executeServerInitialSync combine merges server watches into Plekt and pushes missing Plekt watches + resume progress to target connection only", async () => {
  const plektOnlyMovie = {
    title: "Plekt Original",
    type: "movie",
    source: "plex",
    ids: { tmdb: "900101" },
    watched_at: "2026-12-01T10:00:00.000Z",
    isValid: true,
  };
  await repo.insertWatchRecord(repo.mediaToWatchRecord(plektOnlyMovie, "plex"));
  await repo.upsertPlaystateForMedia(plektOnlyMovie, "watched", plektOnlyMovie.watched_at);

  const partialMovie = {
    title: "Part Watched Movie",
    type: "movie",
    source: "plex",
    ids: { tmdb: "900102" },
    offsetMs: 600_000,
    durationMs: 3600_000,
    progress: 16.7,
    isValid: true,
  };
  await repo.upsertPlaybackProgress(repo.mediaToPlaybackProgressRecord(partialMovie, "plex"));

  const pushedPlaystates = [];
  const pushedProgress = [];
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "combine", confirmed: true },
    {
      config: BASE_CONFIG,
      deps: {
        collectServerWatchedItems: async (_cfg, { scope }) => {
          assert.deepEqual(scope.connectionIds, ["silo-1"]);
          return {
            scopeErrors: [],
            itemsByConnection: {
              "silo-1": [
                {
                  title: "Silo Discovery",
                  type: "movie",
                  tmdb: "900103",
                  timestamp: "2026-12-02T15:00:00.000Z",
                  source: "silo",
                },
              ],
            },
          };
        },
        withLibrarySeriesIds: async (items) => items,
        loadTrackerWatchedDateIndex: async () => null,
        syncCanonicalPlaystate: async (media) => {
          pushedPlaystates.push({ title: media.title, targets: media.syncTargets });
          return { status: "success", targetStates: [] };
        },
        syncMediaProgress: async (media) => {
          pushedProgress.push({ title: media.title, targets: media.syncTargets });
          return { status: "success", targetStates: [] };
        },
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "combine");
  assert.equal(result.importedToPlekt, 1);
  assert.equal(result.pushedToServer, 1);
  assert.equal(result.progressSent, 1);
  assert.deepEqual(pushedPlaystates, [{ title: "Plekt Original", targets: ["silo-1"] }]);
  assert.deepEqual(pushedProgress, [{ title: "Part Watched Movie", targets: ["silo-1"] }]);

  const importedState = await repo.getPlaystateForMedia({ title: "Silo Discovery", type: "movie", ids: { tmdb: "900103" } });
  assert.equal(importedState?.state, "watched");
  const keptPlektState = await repo.getPlaystateForMedia(plektOnlyMovie);
  assert.equal(keptPlektState?.state, "watched");
});

test("executeServerInitialSync server_source_of_truth fails closed on scan error, backs up Plekt first, and replaces Plekt watched state", async () => {
  await assert.rejects(
    () => executeServerInitialSync(
      { connectionId: "silo-1", mode: "server_source_of_truth", confirmed: true },
      {
        config: BASE_CONFIG,
        deps: {
          collectServerWatchedItems: async () => ({
            scopeErrors: [{ server: "silo", connectionId: "silo-1", error: "Silo offline" }],
            itemsByConnection: {},
          }),
          createWatchHistoryBackup: () => assert.fail("must not back up or mutate if scan fails"),
        },
      },
    ),
    /Server scan failed/,
  );

  // Plekt currently holds "Plekt Original" + "Silo Discovery" as watched.
  // Make Silo Truth keep only "Silo Discovery" + add "Silo Only Truth", dropping "Plekt Original" to unwatched.
  let backedUp = false;
  let verifiedBackup = "";
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "server_source_of_truth", confirmed: true },
    {
      config: BASE_CONFIG,
      deps: {
        collectServerWatchedItems: async () => ({
          scopeErrors: [],
          itemsByConnection: {
            "silo-1": [
              { title: "Silo Discovery", type: "movie", tmdb: "900103", timestamp: "2026-12-02T15:00:00.000Z", source: "silo" },
              { title: "Silo Only Truth", type: "movie", tmdb: "900104", timestamp: "2026-12-03T18:00:00.000Z", source: "silo" },
            ],
          },
        }),
        withLibrarySeriesIds: async (items) => items,
        loadTrackerWatchedDateIndex: async () => null,
        createWatchHistoryBackup: async () => {
          backedUp = true;
          return { name: "backup-pre-server-truth.json" };
        },
        verifyWatchBackup: (name) => { verifiedBackup = name; },
      },
    },
  );

  assert.equal(backedUp, true);
  assert.equal(verifiedBackup, "backup-pre-server-truth.json");
  assert.equal(result.ok, true);
  assert.equal(result.unmarkedInPlekt, 1);
  assert.equal(result.markedInPlekt, 1);
  assert.equal(result.snapshot, "backup-pre-server-truth.json");

  const plektOrigState = await repo.getPlaystateForMedia({ title: "Plekt Original", type: "movie", ids: { tmdb: "900101" } });
  assert.equal(plektOrigState?.state, "unwatched");
  const siloTruthState = await repo.getPlaystateForMedia({ title: "Silo Only Truth", type: "movie", ids: { tmdb: "900104" } });
  assert.equal(siloTruthState?.state, "watched");
});

test("executeServerInitialSync plekt_source_of_truth plans scoped Force Sync and pushes canonical resume positions", async () => {
  let executedPlanId = "";
  const progressTargets = [];
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "plekt_source_of_truth", confirmed: true },
    {
      config: BASE_CONFIG,
      deps: {
        collectServerWatchedItems: async (_cfg, { scope }) => {
          assert.deepEqual(scope.connectionIds, ["silo-1"]);
          return {
            scopeErrors: [],
            scannedServers: ["silo"],
            scannedConnections: [{ targetKey: "silo-1", connectionId: "silo-1", provider: "silo", serverId: "srv-silo", serverName: "Silo Box", writebackConfigured: true }],
            itemsByConnection: { "silo-1": [] },
          };
        },
        getCachedHistory: async () => [],
        buildForceSyncPlan: ({ scope }) => {
          assert.deepEqual(scope.connectionIds, ["silo-1"]);
          return { actions: [], skipped: [], summary: { totalActions: 0, additive: 0, destructive: 0, scopeErrors: [] } };
        },
        createSyncPlanRecord: () => ({ id: "plan-1", summary: { totalActions: 0, additive: 0, destructive: 0 } }),
        confirmSyncPlan: (id) => ({ ok: true, id }),
        executeForceSyncPlan: async (id) => {
          executedPlanId = id;
          return { success: true, plannedActions: 0, completedActions: 0, failedActions: 0, missingActions: 0 };
        },
        syncMediaProgress: async (media) => {
          progressTargets.push(media.syncTargets);
          return { status: "success", targetStates: [] };
        },
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(executedPlanId, "plan-1");
  assert.equal(result.progressSent, 1);
  assert.deepEqual(progressTargets, [["silo-1"]]);
});

test("initial combine includes history-only movies and episodes but excludes explicitly unwatched aliases", async () => {
  const movie = { title: "Legacy Initial Film", type: "movie", source: "plex", ids: { tmdb: "990001" }, watched_at: "2019-09-15T09:42:00.000Z", isValid: true };
  const episode = { title: "Legacy Initial Series - S01E02", type: "episode", season: 1, episode: 2, source: "plex", ids: { tmdb: "990002" }, watched_at: movie.watched_at, isValid: true };
  const unwatched = { ...movie, title: "Legacy Initial Unwatched", ids: { tmdb: "990003" } };
  for (const item of [movie, episode, unwatched]) await repo.insertWatchRecord(repo.mediaToWatchRecord(item, "plex"));
  await repo.upsertPlaystateForMedia({ ...unwatched, ids: { tmdb: "990003", imdb: "tt9999003" } }, "unwatched", "2026-01-01T00:00:00.000Z");

  const sent = [];
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "combine", confirmed: true },
    { config: BASE_CONFIG, deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "silo-1": [] } }),
      withLibrarySeriesIds: async (items) => items,
      loadTrackerWatchedDateIndex: async () => null,
      syncCanonicalPlaystate: async (media) => { sent.push(media); return { status: "success" }; },
      syncMediaProgress: async () => ({ status: "success" }),
    } },
  );
  assert.equal(result.ok, true);
  const movieSent = sent.find((item) => item.title === movie.title);
  const episodeSent = sent.find((item) => item.title === episode.title);
  assert.equal(movieSent?.watched_at, movie.watched_at);
  assert.equal(episodeSent?.watched_at, episode.watched_at);
  assert.equal(episodeSent?.season, 1);
  assert.equal(episodeSent?.episode, 2);
  assert.equal(sent.some((item) => item.title === unwatched.title), false);
});

test("initial server source of truth also replaces history-only watched states", async () => {
  const movie = { title: "Legacy Initial Replace", type: "movie", source: "plex", ids: { tmdb: "990004" }, watched_at: "2019-09-15T09:42:00.000Z", isValid: true };
  await repo.insertWatchRecord(repo.mediaToWatchRecord(movie, "plex"));
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "server_source_of_truth", confirmed: true },
    { config: BASE_CONFIG, deps: {
      collectServerWatchedItems: async () => ({ scopeErrors: [], itemsByConnection: { "silo-1": [] } }),
      withLibrarySeriesIds: async (items) => items,
      loadTrackerWatchedDateIndex: async () => null,
      createWatchHistoryBackup: async () => ({ name: "initial-history-backup.json" }),
      verifyWatchBackup: () => {},
    } },
  );
  assert.equal(result.ok, true);
  assert.equal((await repo.getPlaystateForMedia(movie))?.state, "unwatched");
});

test("initial Plekt source plans history-only watches and respects current unwatch aliases", async () => {
  const movie = (title, tmdb) => ({ title, type: "movie", source: "plex", ids: { tmdb }, watched_at: "2019-09-15T09:42:00.000Z", isValid: true });
  const legacy = movie("Initial Plan Legacy", "991001");
  const aliasUnwatch = movie("Initial Plan Alias Unwatch", "991002");
  const stateOnlyUnwatch = movie("Initial Plan State Only Unwatch", "991003");
  await repo.insertWatchRecord(repo.mediaToWatchRecord(legacy, "plex"));
  await repo.insertWatchRecord(repo.mediaToWatchRecord(aliasUnwatch, "plex"));
  await repo.upsertPlaystateForMedia({ ...aliasUnwatch, ids: { tmdb: "991002", imdb: "tt9910002" } }, "unwatched", "2026-01-01T00:00:00.000Z");
  await repo.upsertPlaystateForMedia(stateOnlyUnwatch, "unwatched", "2026-01-01T00:00:00.000Z");
  let plan;
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode: "plekt_source_of_truth", confirmed: true },
    { config: BASE_CONFIG, deps: {
      collectServerWatchedItems: async () => ({
        scopeErrors: [], scannedServers: ["silo"],
        scannedConnections: [{ targetKey: "silo-1", connectionId: "silo-1", provider: "silo", serverId: "srv-silo", serverName: "Silo Box", writebackConfigured: true }],
        itemsByConnection: { "silo-1": [
          { title: aliasUnwatch.title, type: "movie", tmdb: "991002", source: "silo", connectionId: "silo-1" },
          { title: stateOnlyUnwatch.title, type: "movie", tmdb: "991003", source: "silo", connectionId: "silo-1" },
        ] },
      }),
      createSyncPlanRecord: (value) => { plan = value; return { id: "initial-test", summary: value.summary }; },
      confirmSyncPlan: () => ({ ok: true }),
      executeForceSyncPlan: async () => ({ success: true }),
      syncMediaProgress: async () => ({ status: "success" }),
    } },
  );
  assert.equal(result.ok, true);
  assert.ok(plan.actions.some((a) => a.media.title === legacy.title && a.kind === "mark_played"));
  assert.equal(plan.actions.some((a) => a.media.title === aliasUnwatch.title && a.kind === "mark_played"), false);
  assert.ok(plan.actions.some((a) => a.media.title === aliasUnwatch.title && a.kind === "mark_unplayed"));
  assert.ok(plan.actions.some((a) => a.media.title === stateOnlyUnwatch.title && a.kind === "mark_unplayed"));
});

test("getActiveMediaForceSyncActivity returns newest running activity of requested type and null when idle or finished", async () => {
  assert.equal(getActiveMediaForceSyncActivity("initial_sync"), null);

  const otherId = createMediaForceSyncActivity({ title: "Other Sync", type: "media_force_sync" });
  assert.equal(getActiveMediaForceSyncActivity("initial_sync"), null);

  const firstId = createMediaForceSyncActivity({ title: "First Initial", type: "initial_sync", mode: "combine", target: "silo-1" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const secondId = createMediaForceSyncActivity({ title: "Second Initial", type: "initial_sync", mode: "combine", target: "silo-1" });
  assert.equal(getActiveMediaForceSyncActivity("initial_sync")?.id, secondId);

  await new Promise((resolve) => setTimeout(resolve, 10));
  appendMediaForceSyncActivity(firstId, "Still progressing");
  assert.equal(getActiveMediaForceSyncActivity("initial_sync")?.id, firstId);

  finishMediaForceSyncActivity(firstId, { ok: true });
  assert.equal(getActiveMediaForceSyncActivity("initial_sync")?.id, secondId);

  finishMediaForceSyncActivity(secondId, { ok: true });
  assert.equal(getActiveMediaForceSyncActivity("initial_sync"), null);

  finishMediaForceSyncActivity(otherId, { ok: true });
});

test("handleServerInitialSyncStatus supports ?active=1 lookup while preserving ?id= validation and responses", async () => {
  const invokeStatus = async (query = {}) => {
    const capture = { headers: {} };
    const req = {
      method: "GET",
      path: "/api/initial-sync/status",
      query,
      headers: { "x-api-key": process.env.API_KEY },
      get(name) { return this.headers[String(name || "").toLowerCase()] || ""; },
    };
    const res = {
      status(code) { capture.status = code; return this; },
      set(headers, value) {
        if (typeof headers === "string") capture.headers[headers] = value;
        else Object.assign(capture.headers, headers || {});
        return this;
      },
      send(body) { capture.body = JSON.parse(body); return this; },
    };
    await handleServerInitialSyncStatus(req, res);
    return capture;
  };

  const missing = await invokeStatus({});
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, { ok: false, error: "id is required" });

  const idle = await invokeStatus({ active: "1" });
  assert.equal(idle.status, 200);
  assert.deepEqual(idle.body, { ok: true, active: false, activity: null });

  const operationId = createMediaForceSyncActivity({
    title: "Silo Box",
    type: "initial_sync",
    mode: "combine",
    target: "silo-1",
  });

  const active = await invokeStatus({ active: "1" });
  assert.equal(active.status, 200);
  assert.equal(active.body.ok, true);
  assert.equal(active.body.active, true);
  assert.equal(active.body.activity?.id, operationId);
  assert.equal(active.body.activity?.status, "running");

  const byId = await invokeStatus({ id: operationId, active: "1" });
  assert.equal(byId.status, 200);
  assert.equal(byId.body.ok, true);
  assert.equal(byId.body.id, operationId);

  const notFound = await invokeStatus({ id: "missing-op" });
  assert.equal(notFound.status, 404);

  finishMediaForceSyncActivity(operationId, { ok: true });
  const afterFinish = await invokeStatus({ active: "1" });
  assert.equal(afterFinish.status, 200);
  assert.deepEqual(afterFinish.body, { ok: true, active: false, activity: null });
});

test("a quiet scan remains cancellable past the completed activity expiry", async t => {
  const activity = await import("../server/src/utils/mediaForceSyncActivity.js");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const id = activity.createMediaForceSyncActivity();
  try {
    now += 31 * 60_000;
    assert.equal(activity.getMediaForceSyncActivity(id)?.status, "running");
    activity.requestMediaForceSyncCancellation(id);
    assert.equal(activity.isMediaForceSyncCancellationRequested(id), true);
  } finally {
    activity.finishMediaForceSyncActivity(id, {});
  }
  now += 31 * 60_000;
  assert.equal(activity.getMediaForceSyncActivity(id), null);
});

// Item 208: a manual server has no stored connection entry of its own.
test("preflightServerInitialSync reads the selected libraries of a manually configured Plex", () => {
  const manual = (selectedIds) => ({
    plex: { baseUrl: "http://plex.test", token: "t", authMode: "manual", serverId: "srv-plex" },
    libraryMonitoring: { plex: { serverId: "srv-plex", revision: 1, selectedIds, updatedAt: 1 } },
    connections: {},
  });
  const request = { connectionId: "legacy:plex", mode: "server_source_of_truth", confirmed: true };
  assert.equal(preflightServerInitialSync(request, manual(["1"])).provider, "plex");
  assert.throws(() => preflightServerInitialSync(request, manual([])), { code: "NO_MONITORED_LIBRARIES" });
});

test("initial sync carries on past a series with no ids, counts it and keeps Plekt's watch of it (item 206)", async () => {
  const kept = { title: "Nameless Show - S01E01", type: "episode", season: 1, episode: 1, source: "manual", ids: { tmdb: "880001" }, watched_at: "2026-01-02T00:00:00.000Z", isValid: true };
  await repo.insertWatchRecord(repo.mediaToWatchRecord(kept, "manual"));
  await repo.upsertPlaystateForMedia(kept, "watched", kept.watched_at);
  const config = {
    libraryMonitoring: true,
    connections: { "jf-1": { connectionId: "jf-1", provider: "jellyfin", serverName: "Lounge", serverId: "s", baseUrl: "http://jf.test", apiKey: "k", userId: "u", libraryMonitoring: { serverId: "s", selectedIds: ["1"], updatedAt: 1 } } },
  };
  for (const mode of ["combine", "server_source_of_truth"]) {
    const lines = [];
    const result = await executeServerInitialSync({ connectionId: "jf-1", mode, confirmed: true }, {
      config,
      logger: (line) => lines.push(line),
      deps: {
        collectServerWatchedItems: async () => ({
          itemsByConnection: { "jf-1": [] }, scopeErrors: [],
          unidentified: [{ title: "Nameless Show - S01E01", type: "episode", season: 1, episode: 1 }],
        }),
        loadTrackerWatchedDateIndex: async () => null,
        syncCanonicalPlaystate: async () => ({ status: "success" }),
        createWatchHistoryBackup: async () => ({ name: "b" }),
        verifyWatchBackup: () => {},
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.held, 1, mode);
    assert.ok(lines.some((line) => line.startsWith('Held: "Nameless Show - S01E01" on Lounge was not imported')), mode);
  }
  const rows = (await repo.getCachedHistory()).filter((row) => row.title === kept.title);
  assert.deepEqual(rows.map((row) => row.sync_action || "watched"), ["watched"]);
});
