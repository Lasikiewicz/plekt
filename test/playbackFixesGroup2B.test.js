import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-playback-fixes-group2b-");

const {
  getPlaybackProgressForMedia,
  upsertPlaybackProgress,
  mediaToPlaybackProgressRecord,
} = await import("../server/src/utils/dataRepo.js");
const { syncSiloPlaybackHistory } = await import("../server/src/utils/siloPlaybackSync.js");
const { createPlexAdaptivePoller } = await import("../server/src/utils/plexAdaptivePoller.js");
const { configureOutboundGovernor, resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const {
  recordPlexWsPlayingFrame,
  getPlexWsSessionsForConnection,
  resetPlexWsSessionsState,
} = await import("../server/src/utils/plexWsSessions.js");

test("Item 46 (B-8): siloPlaybackSync ignores 2s peek and 97% stop so valid 50% resume is preserved", async () => {
  const movieMedia = {
    type: "movie",
    mediaType: "movie",
    title: "Silo Resume Guard Film",
    year: 2024,
    ids: { imdb: "tt9990046" },
    source: "silo",
    durationMs: 1000 * 1000,
    positionMs: 500 * 1000,
    offsetMs: 500 * 1000,
    progress: 50,
    updatedAt: Date.parse("2026-12-23T10:00:00.000Z"),
    isValid: true,
  };
  await upsertPlaybackProgress(mediaToPlaybackProgressRecord(movieMedia, "silo"));

  const connection = {
    connectionId: "silo:test-b8",
    serverId: "silo-srv-1",
    profileId: "prof-1",
    profileName: "tester",
    baseUrl: "http://127.0.0.1:9999",
    apiKey: "key-1",
    monitoredLibraryIds: ["lib-1"],
  };
  const config = {
    minResumePositionSec: 30,
    watchedThresholdPercent: 90,
    connections: {
      [connection.connectionId]: { provider: "silo", ...connection, syncRole: "bidirectional" },
    },
  };
  const rows = [
    {
      session_id: "sess-peek-2s",
      profile_id: "prof-1",
      media_item_id: "item-46",
      media_type: "movie",
      library_id: "lib-1",
      completed: false,
      end_reason: "stopped",
      started_at: "2026-12-23T10:05:00.000Z",
      ended_at: "2026-12-23T10:05:02.000Z",
      played_seconds: 2,
      end_position_seconds: 2,
      duration_seconds: 1000,
    },
    {
      session_id: "sess-over-97",
      profile_id: "prof-1",
      media_item_id: "item-46",
      media_type: "movie",
      library_id: "lib-1",
      completed: false,
      end_reason: "stopped",
      started_at: "2026-12-23T10:06:00.000Z",
      ended_at: "2026-12-23T10:20:00.000Z",
      played_seconds: 970,
      end_position_seconds: 970,
      duration_seconds: 1000,
    },
  ];

  const dispatched = [];
  await syncSiloPlaybackHistory(connection, config, {
    fetchHistory: async () => ({ items: rows, nextCursor: null }),
    fetchCatalogItemDetail: async () => ({
      item: {
        id: "item-46",
        type: "movie",
        title: "Silo Resume Guard Film",
        year: 2024,
        library_id: "lib-1",
        duration_seconds: 1000,
        imdb_id: "tt9990046",
      },
    }),
    dispatchProgressFn: async (media) => {
      dispatched.push(media);
      return { status: "ok", skipped: false, targetStates: [] };
    },
    recordSyncHistoryFn: async () => {},
  });

  const stored = await getPlaybackProgressForMedia(movieMedia);
  assert.ok(stored, "existing 50% resume should still exist");
  assert.equal(Number(stored.position_ms), 500 * 1000, "2s peek and 97% stop must not overwrite 50% resume");
  assert.equal(dispatched.length, 0, "out-of-range Silo stops must not dispatch progress");
});

test("Item 63 (B-7): plexAdaptivePoller tracks cursors per source under 4-section cap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_050_000 });
  configureOutboundGovernor("fast");
  t.after(resetOutboundGovernor);

  const sections = ["1", "2", "3", "4", "5"].map((key) => ({ key, type: "movie" }));
  let phase = "seed";
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === "/library/sections") {
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ MediaContainer: { Directory: sections } }) };
    }
    if (path === "/status/sessions/history/all") {
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ MediaContainer: { Metadata: [] } }) };
    }
    const m = path.match(/^\/library\/sections\/(\d+)\/all$/);
    if (m) {
      const key = m[1];
      let items = [];
      if (phase === "seed" && key === "1") {
        items = [{ ratingKey: "10", title: "Seed", type: "movie", viewCount: 1, lastViewedAt: 1_700_000_010 }];
      } else if (phase === "after") {
        if (key === "1") items = [{ ratingKey: "30", title: "Section 1 New", type: "movie", viewCount: 1, lastViewedAt: 1_700_000_030 }];
        if (key === "5") items = [{ ratingKey: "20", title: "Section 5 Older", type: "movie", viewCount: 1, lastViewedAt: 1_700_000_020 }];
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ MediaContainer: { Metadata: items } }) };
    }
    return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
  });

  const delivered = [];
  const poller = createPlexAdaptivePoller({
    getPlexConfig: async () => ({ baseUrl: "http://127.0.0.1:32400", token: "test", serverId: "srv-b7" }),
    persistCursor: false,
    onLibraryItemChange: async (ratingKey) => { delivered.push(ratingKey); },
    activeIntervalMs: 1000,
    idleIntervalMs: 1000,
  });
  t.after(() => poller.stop());

  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
  };

  // Tick 1: seed cursor from sections 1-4 (t=10). Section 5 is NOT polled yet.
  poller.start();
  await advance(1_000);
  assert.deepEqual(delivered, []);

  // Tick 2: polls sections 5, 1, 2, 3. Section 1 has t=30 and section 5 has t=20.
  phase = "after";
  await advance(1_000);
  assert.ok(delivered.includes("20"), `expected section 5 item 20 to be delivered, got ${JSON.stringify(delivered)}`);
  assert.ok(delivered.includes("30"), `expected section 1 item 30 to be delivered, got ${JSON.stringify(delivered)}`);
});

test("Item 70 (P1-B5): plexWsSessions preserves cached metadata and refreshes updatedAt on refetch failure", async () => {
  resetPlexWsSessionsState();
  const conn = {
    connectionId: "plex:shared-b5",
    serverId: "shared-srv-1",
    serverOwned: false,
    username: "viewer",
    baseUrl: "http://127.0.0.1:32400",
    token: "tok",
  };
  const goodMeta = {
    ratingKey: "555",
    type: "movie",
    title: "Shared Film",
    duration: 3_600_000,
    Guid: [{ id: "imdb://tt5550070" }],
  };
  let shouldFail = false;
  const fetchMetadata = async () => {
    if (shouldFail) throw new Error("Plex 503");
    return goodMeta;
  };

  const t0 = 1_700_000_000_000;
  const r1 = await recordPlexWsPlayingFrame(
    conn,
    { ratingKey: "555", state: "playing", viewOffset: 100_000, clientIdentifier: "cli-1" },
    { fetchMetadata, now: t0 },
  );
  assert.equal(r1.stopped, false);
  assert.equal(r1.session.title, "Shared Film");

  // Advance past 5-minute metadata cache TTL and simulate transient failure
  shouldFail = true;
  const t1 = t0 + 305_000;
  const r2 = await recordPlexWsPlayingFrame(
    conn,
    { ratingKey: "555", state: "playing", viewOffset: 405_000, clientIdentifier: "cli-1" },
    { fetchMetadata, now: t1 },
  );
  assert.equal(r2.stopped, false);
  assert.equal(r2.ignored, undefined);
  assert.equal(r2.session.title, "Shared Film");
  assert.equal(r2.session.updatedAt, t1);

  // Advance past session maxAge relative to t0 (420s > 120s), still within 120s of t1
  const active = getPlexWsSessionsForConnection(conn.connectionId, { now: t1 + 60_000 });
  assert.equal(active.length, 1, "active shared Plex session must not expire while playing frames keep arriving");
  assert.equal(active[0].title, "Shared Film");
});
