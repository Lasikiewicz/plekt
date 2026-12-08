import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "66".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
const tempDir = makeTempDataDir("plekt-silo-step3-history-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { getOnboardingState, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { initialImportsCompleted } = await import("../server/src/utils/initialSyncStore.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const {
  fetchSiloProfileExport,
  SILO_CAPABILITIES,
} = await import("../server/src/utils/siloClient.js");
const { fetchSiloHistoryCatalogItems } = await import("../server/src/utils/siloSyncClient.js");
const {
  SILO_IMPORT_SOURCE,
  buildSiloImportTelemetry,
  buildSiloPreviewBinding,
  commitSiloHistoryImport,
  normalizeSiloExportRow,
  prepareSiloHistoryImport,
} = await import("../server/src/utils/siloHistoryImport.js");
const {
  clearSiloPreviewJobsForTest,
  handleSiloHistory,
} = await import("../server/src/routes/siloHistory.js");
const {
  attachNativeProviderItemId,
  nativeProviderItemIds,
} = await import("../server/src/utils/providerItemIds.js");
const {
  parseDispatchTelemetry,
} = await import("../server/src/utils/syncHistoryTelemetry.js");
const {
  batchInsertWatchRecords,
  getCachedHistory,
  getPlaystateForMediaSync,
  invalidateHistoryDerivedCaches,
  mediaKeyFor,
} = await import("../server/src/utils/dataRepo.js");
const {
  getTargetConnectionsForSource,
} = await import("../server/src/utils/syncConnectionRouting.js");
const {
  configuredSyncConnections,
  configuredSyncServers,
} = await import("../server/src/utils/forceSyncPlanner.js");
const {
  initialSyncDestinations,
} = await import("../server/src/utils/initialOutwardSync.js");
const {
  libraryHistoryDecision,
  shouldSkipLibraryHistoryImport,
} = await import("../server/src/utils/recentWatchImport.js");

let SESSION_COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { SESSION_COOKIE = name; } }, "probe");
assert.ok(SESSION_COOKIE);
const adminCookie = () => auth.signSession(AUTH.username, { role: "admin" });

function makeReq({ method = "GET", path = "", query = {}, body = null, cookie = adminCookie() } = {}) {
  const qs = new URLSearchParams(
    Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== ""),
  ).toString();
  const fullPath = `/api/${path.replace(/^\/+/, "")}`;
  const fullUrl = qs ? `${fullPath}?${qs}` : fullPath;
  const headers = {
    host: "localhost:3000",
    origin: "http://localhost:3000",
    "sec-fetch-site": "same-origin",
  };
  return {
    method,
    path: fullPath,
    originalUrl: fullUrl,
    url: fullUrl,
    query,
    body,
    headers,
    cookies: cookie ? { [SESSION_COOKIE]: cookie } : {},
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
    get(name) { return headers[String(name).toLowerCase()] || ""; },
  };
}

function makeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (values) => { Object.assign(res.headers, values); return res; };
  res.send = (text) => { res.body = text ? JSON.parse(text) : null; return res; };
  return res;
}

async function callSiloHistoryRoute(options, overrides = {}) {
  const req = makeReq(options);
  const res = makeRes();
  const action = String(options.path || "").replace(/^\/?silo\/history\/?/i, "").replace(/^\/+|\/+$/g, "");
  const tenant = auth.resolveSessionTenantContext(req);
  await (tenant
    ? runWithUserContext(tenant, () => handleSiloHistory(req, res, action, overrides))
    : handleSiloHistory(req, res, action, overrides));
  return res;
}

async function waitForPreviewJob(jobId, overrides = {}, maxAttempts = 80) {
  for (let i = 0; i < maxAttempts; i += 1) {
    const res = await callSiloHistoryRoute(
      { method: "GET", path: "silo/history/preview-status", query: { jobId } },
      overrides,
    );
    if (res.statusCode !== 200) return res;
    if (res.body?.status && res.body.status !== "running") return res;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for Silo preview job ${jobId}`);
}

async function clearWatchTables() {
  db.exec(`
    DELETE FROM watch_history;
    DELETE FROM playstate;
    DELETE FROM deleted_watch_suppressions;
  `);
  await invalidateHistoryDerivedCaches("test_reset", { skipUpNextAutoSync: true });
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  const bodyText = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Response(bodyText, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeBaseSiloConnection(overrides = {}) {
  return {
    connectionId: "silo-conn-alex",
    id: "silo-conn-alex",
    provider: "silo",
    baseUrl: "http://192.168.80.10:8090",
    apiKey: "silo-key-alex-secret",
    serverId: "silo-srv-home",
    serverName: "Home Silo",
    profileId: "prof-alex",
    profileName: "Alex",
    sync: { preset: "bidirectional" },
    libraryMonitoring: {
      selectedIds: ["lib-movies", "lib-shows"],
      selectedLibraries: [
        { id: "lib-movies", name: "Movies", type: "movie" },
        { id: "lib-shows", name: "TV Shows", type: "show" },
      ],
    },
    ...overrides,
  };
}

function makeConfigWithConnections(connections = {}, extra = {}) {
  return {
    connections,
    ...extra,
  };
}

test.after(() => {
  clearSiloPreviewJobsForTest();
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("a real-shape Silo export resolves nested episode identities through the selected series library", async () => {
  const episode = (id, series, tmdb) => ({
    item: id, watched_at: "2026-09-01T12:00:00Z", completed: true, source: "playback",
    identity: { stable_type: "episode", provider_ids: { tmdb }, series_provider_ids: { tvdb: series }, season: 1, episode: 1 },
  });
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/profile/export")) return Response.json({
      format: "silo-profile-export", version: 2, data: { watch_history: { history: [
        episode("included-episode", "88", "9001"), episode("excluded-episode", "99", "9002"),
      ] } },
    });
    assert.equal(url.searchParams.get("library_id"), "lib-shows");
    if (url.pathname.endsWith("/catalog")) return Response.json({ items: [
      { content_id: "selected-series", type: "series", title: "Selected Series", tvdb_id: "88" },
    ] });
    assert.match(url.pathname, /selected-series\/seasons\/1\/episodes$/);
    return Response.json({ items: [
      { content_id: "included-episode", title: "Pilot", season_number: 1, episode_number: 1, tmdb_id: "9001" },
    ] });
  };
  const connection = makeBaseSiloConnection();
  const selectedLibraryIds = ["lib-shows"];
  const exportData = await fetchSiloProfileExport(connection.baseUrl, connection.apiKey, { fetchImpl });
  const catalogItems = await fetchSiloHistoryCatalogItems(connection.baseUrl, connection.apiKey, {
    fetchImpl, libraryIds: selectedLibraryIds, history: exportData.history,
  });
  const result = await prepareSiloHistoryImport(exportData, { connection, catalogItems, selectedLibraryIds, existingHistory: [] });
  assert.equal(result.summary.importableCount, 1);
  assert.equal(result.summary.skipped_library_scope, 1);
  assert.equal(result.records[0].tvdb_id, "88");
  assert.equal(result.records[0].episode_title, "Pilot");
  assert.equal(result.records[0].tmdb_id, undefined);
});

// ============================================================================
// 1. Bounded export fetch, privacy, and error handling (siloClient.js)
// ============================================================================

test("siloClient: strips sensitive profile/account fields from export and keeps only minimal history fields", async () => {
  const rawPayload = {
    format: "silo-profile-export",
    version: 2,
    exported_at: "2026-12-06T12:00:00Z",
    email: "alex@private.example",
    password_hash: "$argon2id$secret-hash-value",
    settings: { pin_hash: "9999", subtitle_lang: "en" },
    tokens: [{ access_token: "tok-super-secret" }],
    devices: [{ device_id: "dev-iphone-1", ip: "10.0.0.42" }],
    other_profiles: [{ id: "prof-sam", name: "Sam", email: "sam@private.example" }],
    data: {
      profile: {
        email: "alex@private.example",
        password_hash: "$argon2id$nested-hash",
      },
      items: [
        {
          content_id: "mov-101",
          type: "movie",
          title: "Arrival",
          year: 2016,
          imdb_id: "tt2543164",
          tmdb_id: "329865",
          library_id: "lib-movies",
          internal_path: "/mnt/media/Arrival.mkv",
          owner_email: "alex@private.example",
        },
      ],
      watch_history: {
        history: [
          {
            item: "mov-101",
            watched_at: "2026-11-20T20:15:30Z",
            duration_seconds: 6960,
            completed: true,
            source: "playback",
            device_ip: "10.0.0.42",
            user_token: "tok-row-secret",
            identity: {
              type: "movie",
              title: "Arrival",
              imdb_id: "tt2543164",
              tmdb_id: "329865",
              email: "alex@private.example",
            },
          },
        ],
      },
    },
  };

  const result = await fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
    profileId: "prof-alex",
    fetchImpl: async () => jsonResponse(rawPayload),
  });

  assert.equal(result.format, "silo-profile-export");
  assert.equal(result.version, 2);
  assert.equal(result.exportedAt, "2026-12-06T12:00:00Z");
  assert.equal(result.items.length, 1);
  assert.equal(result.history.length, 1);
  assert.equal(result.items[0].content_id, "mov-101");
  assert.equal(result.history[0].item, "mov-101");
  assert.equal(result.history[0].completed, true);
  assert.ok(result.rawBytes > 0);

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "email",
    "alex@private.example",
    "sam@private.example",
    "password_hash",
    "argon2id",
    "settings",
    "pin_hash",
    "tokens",
    "tok-super-secret",
    "tok-row-secret",
    "devices",
    "10.0.0.42",
    "other_profiles",
    "internal_path",
    "owner_email",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Export leaked forbidden token: ${forbidden}`);
  }
});

test("siloClient: HTTP 409 busy export (Problem JSON) throws retryable SILO_EXPORT_BUSY", async () => {
  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      fetchImpl: async () => jsonResponse(
        { type: "about:blank", title: "Conflict", status: 409, detail: "Another profile export is already running" },
        { status: 409, headers: { "content-type": "application/problem+json" } },
      ),
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_BUSY");
      assert.equal(err.status, 409);
      assert.equal(err.retryable, true);
      assert.match(err.message, /already running/i);
      return true;
    },
  );
});

test("siloClient: HTTP 413 oversized export (Problem JSON) throws non-retryable SILO_EXPORT_TOO_LARGE", async () => {
  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      fetchImpl: async () => jsonResponse(
        { type: "about:blank", title: "Payload Too Large", status: 413, detail: "Profile export exceeds server limit" },
        { status: 413, headers: { "content-type": "application/problem+json" } },
      ),
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_TOO_LARGE");
      assert.equal(err.status, 413);
      assert.equal(err.retryable, false);
      assert.match(err.message, /exceeds server limit/i);
      return true;
    },
  );
});

test("siloClient: enforces maxBytes via Content-Length header and cancels body", async () => {
  let bodyCancelled = false;
  const fakeResponse = {
    ok: true,
    status: 200,
    headers: new Headers({ "content-length": "999999" }),
    body: {
      cancel: async () => { bodyCancelled = true; },
      getReader: () => { throw new Error("should not read stream when Content-Length exceeds cap"); },
    },
  };

  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      maxBytes: 2048,
      fetchImpl: async () => fakeResponse,
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_TOO_LARGE");
      assert.equal(err.status, 413);
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(bodyCancelled, true);
});

test("siloClient: enforces maxBytes via streamed body chunks exceeding cap without Content-Length", async () => {
  let readerCancelled = false;
  let reads = 0;
  const chunk = new Uint8Array(700).fill(97); // 700 bytes of 'a'
  const fakeResponse = {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() {
            reads += 1;
            if (reads <= 4) return { done: false, value: chunk };
            return { done: true, value: undefined };
          },
          async cancel() {
            readerCancelled = true;
          },
          releaseLock() {},
        };
      },
    },
  };

  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      maxBytes: 1024,
      fetchImpl: async () => fakeResponse,
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_TOO_LARGE");
      assert.equal(err.status, 413);
      assert.equal(err.retryable, false);
      return true;
    },
  );
  assert.equal(readerCancelled, true);
  assert.equal(reads, 2); // 700 + 700 = 1400 > 1024 -> aborted immediately
});

test("siloClient: truncated JSON and mid-stream network/abort errors throw retryable SILO_EXPORT_INTERRUPTED", async () => {
  // 1. Truncated JSON
  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      fetchImpl: async () => jsonResponse('{"format":"silo-profile-export","version":2,"data":{"items":[', { status: 200 }),
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_INTERRUPTED");
      assert.equal(err.retryable, true);
      return true;
    },
  );

  // 2. Mid-stream abort/disconnect
  const brokenStreamResponse = {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader() {
        let called = false;
        return {
          async read() {
            if (!called) {
              called = true;
              return { done: false, value: new TextEncoder().encode('{"format":"silo-profile-export"') };
            }
            throw new Error("socket hang up");
          },
          releaseLock() {},
        };
      },
    },
  };
  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      fetchImpl: async () => brokenStreamResponse,
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_INTERRUPTED");
      assert.equal(err.retryable, true);
      return true;
    },
  );

  // 3. Fetch-level abort / timeout
  await assert.rejects(
    () => fetchSiloProfileExport("http://192.168.80.10:8090", "silo-key-1", {
      fetchImpl: async () => {
        const timeoutErr = new Error("The operation timed out");
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      },
    }),
    (err) => {
      assert.equal(err.code, "SILO_EXPORT_INTERRUPTED");
      assert.equal(err.status, 504);
      assert.equal(err.retryable, true);
      return true;
    },
  );
});

// ============================================================================
// 2. Row normalization & edge cases (siloHistoryImport.js & providerItemIds.js)
// ============================================================================

test("normalization: partial and resumed incomplete playback rows are skipped_incomplete and never imported", async () => {
  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      { content_id: "mov-partial", type: "movie", title: "Dune", imdb_id: "tt1160419", tmdb_id: "438631" },
    ],
    history: [
      {
        item: "mov-partial",
        watched_at: "2026-11-10T18:00:00Z",
        completed: false,
        progress_seconds: 1800,
        duration_seconds: 9300,
        source: "playback",
      },
      {
        item: "mov-partial",
        watched_at: "2026-11-11T19:30:00Z",
        completed: false,
        position_seconds: 6200,
        duration_seconds: 9300,
        source: "playback",
      },
    ],
  };

  const preview = await prepareSiloHistoryImport(exportData, {
    connection: makeBaseSiloConnection(),
    existingHistory: [],
  });

  assert.equal(preview.summary.totalRows, 2);
  assert.equal(preview.summary.skipped_incomplete, 2);
  assert.equal(preview.records.length, 0);
  assert.equal(preview.reviewItems.length, 0);
  assert.deepEqual(preview.skippedItems.map((s) => s.status), ["skipped_incomplete", "skipped_incomplete"]);
});

test("normalization: manual watched changes are held in needs_review and respect explicit import/skip decisions", async () => {
  const connection = makeBaseSiloConnection();
  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      { content_id: "mov-manual", type: "movie", title: "Blade Runner 2049", imdb_id: "tt1856101", tmdb_id: "335984" },
    ],
    history: [
      {
        item: "mov-manual",
        watched_at: "2026-10-01T21:00:00Z",
        completed: true,
        source: "manual",
      },
    ],
  };

  // Default preview: held in needs_review, NOT auto-selected
  const initial = await prepareSiloHistoryImport(exportData, { connection, existingHistory: [] });
  assert.equal(initial.summary.needs_review, 1);
  assert.equal(initial.records.length, 0);
  assert.equal(initial.reviewItems.length, 1);
  assert.equal(initial.reviewItems[0].reason, "manual_source");
  assert.equal(initial.reviewItems[0].siloSource, "manual");
  const { reviewKey } = initial.reviewItems[0];

  // Explicit approve ("import")
  const approved = await prepareSiloHistoryImport(exportData, {
    connection,
    existingHistory: [],
    reviewDecisions: { [reviewKey]: "import" },
  });
  assert.equal(approved.summary.needs_review, 0);
  assert.equal(approved.summary.reviewed_imported, 1);
  assert.equal(approved.records.length, 1);
  assert.equal(approved.records[0].watched_at, "2026-10-01T21:00:00.000Z");

  // Explicit skip ("skip")
  const skipped = await prepareSiloHistoryImport(exportData, {
    connection,
    existingHistory: [],
    reviewDecisions: { [reviewKey]: "skip" },
  });
  assert.equal(skipped.summary.needs_review, 0);
  assert.equal(skipped.summary.reviewed_skipped, 1);
  assert.equal(skipped.records.length, 0);
});

test("normalization: missing/invalid dates and missing external IDs are rejected without inventing today", async () => {
  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      { content_id: "mov-nodate", type: "movie", title: "No Date Film", imdb_id: "tt0133093" },
      { content_id: "mov-baddate", type: "movie", title: "Bad Date Film", imdb_id: "tt0133094" },
      { content_id: "mov-noids", type: "movie", title: "No External IDs" },
      { content_id: "ep-nocoords", type: "episode", title: "Orphan Episode", series_title: "Lost", series_tvdb_id: "73739" },
    ],
    history: [
      { item: "mov-nodate", watched_at: "", completed: true, source: "playback" },
      { item: "mov-baddate", watched_at: "not-a-timestamp", completed: true, source: "playback" },
      { item: "mov-noids", watched_at: "2026-09-01T12:00:00Z", completed: true, source: "playback" },
      { item: "ep-nocoords", watched_at: "2026-09-02T12:00:00Z", completed: true, source: "playback" },
    ],
  };

  const preview = await prepareSiloHistoryImport(exportData, {
    connection: makeBaseSiloConnection(),
    existingHistory: [],
  });

  assert.equal(preview.summary.rejected, 4);
  assert.equal(preview.records.length, 0);
  assert.equal(preview.reviewItems.length, 0);
  assert.deepEqual(
    preview.skippedItems.map((item) => item.reason),
    ["missing_date", "missing_date", "missing_ids", "missing_ids"],
  );
});

test("normalization: provider ID mismatches between catalog/items and row identity are held in needs_review", async () => {
  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      {
        content_id: "mov-mismatch",
        type: "movie",
        title: "Moana",
        imdb_id: "tt3521164",
        tmdb_id: "277834",
      },
    ],
    history: [
      {
        item: "mov-mismatch",
        watched_at: "2026-11-05T20:00:00Z",
        completed: true,
        source: "playback",
        identity: {
          type: "movie",
          title: "Moana",
          imdb_id: "tt3521164",
          tmdb_id: "1108427", // conflicts with export item's 277834
        },
      },
    ],
  };

  const preview = await prepareSiloHistoryImport(exportData, {
    connection: makeBaseSiloConnection(),
    existingHistory: [],
  });

  assert.equal(preview.summary.needs_review, 1);
  assert.equal(preview.records.length, 0);
  assert.equal(preview.reviewItems[0].reason, "provider_id_mismatch");
  assert.equal(preview.reviewItems[0].providerIdMismatches.length, 1);
  assert.equal(preview.reviewItems[0].providerIdMismatches[0].provider, "tmdb");
});

test("normalization: Season 0 specials preserve season=0, episode number, and series external IDs (Step 1 deferred)", async () => {
  const itemsById = new Map([
    [
      "ep-special-1",
      {
        content_id: "ep-special-1",
        type: "episode",
        title: "The Snowmen",
        series_title: "Doctor Who",
        series_imdb_id: "tt0436992",
        series_tmdb_id: "57243",
        series_tvdb_id: "78804",
        season_number: 0,
        episode_number: 1,
        is_specials: true,
      },
    ],
    [
      "ep-special-2",
      {
        content_id: "ep-special-2",
        type: "episode",
        title: "Holiday Special",
        series_title: "Doctor Who",
        series_imdb_id: "tt0436992",
        series_tmdb_id: "57243",
        series_tvdb_id: "78804",
        season_number: null,
        episode_number: 2,
        is_specials: true,
      },
    ],
  ]);

  const res1 = normalizeSiloExportRow(
    { item: "ep-special-1", watched_at: "2026-12-25T19:00:00Z", completed: true, source: "playback" },
    { itemsById, connectionId: "silo-conn-alex", serverId: "silo-srv-home", profileId: "prof-alex" },
  );
  assert.equal(res1.status, "ready");
  assert.equal(res1.record.media_type, "episode");
  assert.equal(res1.record.season, 0);
  assert.equal(res1.record.episode, 1);
  assert.equal(res1.record.title, "Doctor Who - S00E01");
  assert.equal(res1.record.imdb_id, "tt0436992");
  assert.equal(res1.record.tmdb_id, "57243");
  assert.equal(res1.record.tvdb_id, "78804");

  const res2 = normalizeSiloExportRow(
    { item: "ep-special-2", watched_at: "2026-12-26T19:00:00Z", completed: true, source: "playback" },
    { itemsById, connectionId: "silo-conn-alex", serverId: "silo-srv-home", profileId: "prof-alex" },
  );
  assert.equal(res2.status, "ready");
  assert.equal(res2.record.season, 0);
  assert.equal(res2.record.episode, 2);
  assert.equal(res2.record.title, "Doctor Who - S00E02");

  // Confirm Season 0 survives real SQLite persistence
  await clearWatchTables();
  const commit = await commitSiloHistoryImport(
    {
      format: "silo-profile-export",
      version: 2,
      items: [...itemsById.values()],
      history: [
        { item: "ep-special-1", watched_at: "2026-12-25T19:00:00Z", completed: true, source: "playback" },
      ],
    },
    { connection: makeBaseSiloConnection(), config: makeConfigWithConnections({ "silo-conn-alex": makeBaseSiloConnection() }) },
  );
  assert.equal(commit.inserted, 1);
  const stored = await getCachedHistory();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].season, 0);
  assert.equal(stored[0].episode, 1);
  assert.equal(stored[0].imdb_id, "tt0436992");
});

test("providerItemIds: isolates Silo native content_id from Plex/Emby/Jellyfin and across Silo connections/servers", () => {
  let media = {
    title: "Arrival",
    media_type: "movie",
    source: "silo_import",
    source_connection_id: "silo-conn-a",
    source_server_id: "silo-srv-a",
  };
  media = attachNativeProviderItemId(media, "silo", "42", {
    connectionId: "silo-conn-a",
    serverId: "silo-srv-a",
  });
  media = attachNativeProviderItemId(media, "silo", "99", {
    connectionId: "silo-conn-b",
    serverId: "silo-srv-b",
  });

  // Scoped lookups return only the matching Silo connection's native ID
  assert.deepEqual(nativeProviderItemIds(media, "silo", { connectionId: "silo-conn-a", serverId: "silo-srv-a" }), ["42"]);
  assert.deepEqual(nativeProviderItemIds(media, "silo", { connectionId: "silo-conn-b", serverId: "silo-srv-b" }), ["99"]);

  // Other providers never inherit Silo's numeric native ID
  assert.deepEqual(nativeProviderItemIds(media, "plex"), []);
  assert.deepEqual(nativeProviderItemIds(media, "emby"), []);
  assert.deepEqual(nativeProviderItemIds(media, "jellyfin"), []);

  // Even if a bare provider_item_id is present from Silo conn A, it never leaks to Plex or Silo conn B
  const withBare = { ...media, provider: "silo", provider_item_id: "42" };
  assert.deepEqual(nativeProviderItemIds(withBare, "plex"), []);
  assert.deepEqual(nativeProviderItemIds(withBare, "emby"), []);
  assert.deepEqual(nativeProviderItemIds(withBare, "jellyfin"), []);
  assert.deepEqual(nativeProviderItemIds(withBare, "silo", { connectionId: "silo-conn-b", serverId: "silo-srv-b" }), ["99"]);
});

test("normalization: repeated watches keep distinct timestamps and collapse identical same-second rows", async () => {
  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      { content_id: "mov-rewatch", type: "movie", title: "Interstellar", imdb_id: "tt0816692", tmdb_id: "157336" },
    ],
    history: [
      // First watch (duplicate same-second rows should collapse to 1)
      { item: "mov-rewatch", watched_at: "2025-01-10T20:00:00.100Z", completed: true, source: "playback" },
      { item: "mov-rewatch", watched_at: "2025-01-10T20:00:00.850Z", completed: true, source: "playback" },
      // Second distinct watch months later (must be preserved separately)
      { item: "mov-rewatch", watched_at: "2026-06-15T21:30:00.000Z", completed: true, source: "playback" },
    ],
  };

  const preview = await prepareSiloHistoryImport(exportData, {
    connection: makeBaseSiloConnection(),
    existingHistory: [],
  });

  assert.equal(preview.summary.totalRows, 3);
  assert.equal(preview.summary.new, 2);
  assert.equal(preview.summary.collapsedDuplicateCount, 1);
  assert.match(preview.summary.collapsedDuplicateNote, /1 identical same-second duplicate/i);
  assert.equal(preview.collapsedDuplicates.length, 1);
  assert.equal(preview.collapsedDuplicates[0].collapsedCount, 1);
  assert.deepEqual(
    preview.records.map((r) => r.watched_at),
    ["2025-01-10T20:00:00.100Z", "2026-06-15T21:30:00.000Z"],
  );
});

test("normalization: overlapping native Plex/Jellyfin/Emby/Trakt/Simkl watches mirrored through Silo are flagged or merged", async () => {
  const existingHistory = [
    {
      id: "plex-1",
      title: "Arrival",
      media_type: "movie",
      imdb_id: "tt2543164", // only imdb on existing Plex row
      watched_at: "2026-11-01T20:00:00.000Z",
      source: "plex",
      sync_action: "watched",
    },
    {
      id: "emby-1",
      title: "Dune",
      media_type: "movie",
      tmdb_id: "438631", // only tmdb on existing Emby row
      watched_at: "2026-11-05T20:00:00.000Z",
      source: "emby",
      sync_action: "watched",
    },
    {
      id: "jf-1",
      title: "Severance - S01E01",
      media_type: "episode",
      season: 1,
      episode: 1,
      tvdb_id: "371980",
      watched_at: "2026-11-08T21:00:00.000Z",
      source: "jellyfin",
      sync_action: "watched",
    },
    {
      id: "trakt-1",
      title: "Ex Machina",
      media_type: "movie",
      imdb_id: "tt0470752",
      watched_at: "2026-11-10T22:00:00.000Z",
      source: "trakt_import",
      sync_action: "watched",
    },
    {
      id: "simkl-1",
      title: "Her",
      media_type: "movie",
      tmdb_id: "152601",
      watched_at: "2026-11-12T19:00:00.000Z",
      source: "simkl_import",
      sync_action: "watched",
    },
  ];

  const exportData = {
    format: "silo-profile-export",
    version: 2,
    items: [
      { content_id: "m-arrival", type: "movie", title: "Arrival", imdb_id: "tt2543164", tmdb_id: "329865" },
      { content_id: "m-dune", type: "movie", title: "Dune", imdb_id: "tt1160419", tmdb_id: "438631" },
      { content_id: "e-sev", type: "episode", title: "Good News About Hell", series_title: "Severance", season_number: 1, episode_number: 1, series_imdb_id: "tt11280740", series_tvdb_id: "371980" },
      { content_id: "m-ex", type: "movie", title: "Ex Machina", imdb_id: "tt0470752", tmdb_id: "264660" },
      { content_id: "m-her", type: "movie", title: "Her", imdb_id: "tt1798709", tmdb_id: "152601" },
    ],
    history: [
      // Mirrored import rows (different primary IDs, overlapping Plex/Emby/Trakt/Simkl watches)
      { item: "m-arrival", watched_at: "2026-11-01T20:00:00Z", completed: true, source: "import" },
      { item: "m-dune", watched_at: "2026-11-06T20:00:00Z", completed: true, source: "import" },
      { item: "m-ex", watched_at: "2026-11-10T22:00:00Z", completed: true, source: "import" },
      { item: "m-her", watched_at: "2026-11-13T19:00:00Z", completed: true, source: "import" },
      // Proven playback row with exact same timestamp as existing native Jellyfin watch -> merged
      { item: "e-sev", watched_at: "2026-11-08T21:00:00Z", completed: true, source: "playback" },
    ],
  };

  const preview = await prepareSiloHistoryImport(exportData, {
    connection: makeBaseSiloConnection(),
    existingHistory,
  });

  assert.equal(preview.summary.merged, 1);
  assert.equal(preview.summary.needs_review, 4);
  assert.equal(preview.records.length, 0);

  const mergedEntry = preview.skippedItems.find((item) => item.status === "merged");
  assert.ok(mergedEntry);
  assert.equal(mergedEntry.matchedSource, "jellyfin");

  const overlapSources = preview.reviewItems.map((item) => {
    assert.equal(item.reason, "mirrored_import_source");
    assert.equal(item.hasOverlap, true);
    assert.ok(item.overlaps.length >= 1);
    return item.overlaps[0].source;
  });
  assert.deepEqual(overlapSources.sort(), ["emby", "plex", "simkl_import", "trakt_import"]);
});

// ============================================================================
// 3. End-to-end route & persistence flows (routes/siloHistory.js + SQLite)
// ============================================================================

test("routes e2e: idempotent double import preserves provenance and inserts 0 duplicates on second run", async () => {
  await clearWatchTables();
  clearSiloPreviewJobsForTest();

  const conn = makeBaseSiloConnection();
  const config = makeConfigWithConnections({ [conn.connectionId]: conn });
  const exportPayload = {
    format: "silo-profile-export",
    version: 2,
    exported_at: "2026-12-06T12:00:00Z",
    data: {
      items: [
        { content_id: "silo-mov-1", type: "movie", title: "Arrival", year: 2016, imdb_id: "tt2543164", tmdb_id: "329865", library_id: "lib-movies" },
        { content_id: "silo-ep-1", type: "episode", title: "Pilot", series_title: "Fallout", series_imdb_id: "tt12637874", series_tmdb_id: "106379", season_number: 1, episode_number: 1, library_id: "lib-shows" },
      ],
      watch_history: {
        history: [
          { item: "silo-mov-1", watched_at: "2026-11-01T19:15:45Z", completed: true, source: "playback" },
          { item: "silo-ep-1", watched_at: "2026-11-02T20:30:10Z", completed: true, source: "playback" },
        ],
      },
    },
  };

  const overrides = {
    loadMediaConfig: async () => config,
    createWatchHistoryBackup: async () => ({ ok: true }),
    fetchSiloCatalogItems: async () => [],
    fetchImpl: async () => jsonResponse(exportPayload),
  };

  // First preview + import
  const start1 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  assert.equal(start1.statusCode, 202);
  const status1 = await waitForPreviewJob(start1.body.jobId, overrides);
  assert.equal(status1.body.status, "complete");
  assert.equal(status1.body.summary.new, 2);

  const import1 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/import", body: { jobId: start1.body.jobId, backup: false } },
    overrides,
  );
  assert.equal(import1.statusCode, 200);
  assert.equal(import1.body.ok, true);
  assert.equal(import1.body.inserted, 2);

  const storedAfterFirst = await getCachedHistory();
  assert.equal(storedAfterFirst.length, 2);
  const movRow = storedAfterFirst.find((r) => r.media_type === "movie");
  assert.ok(movRow);
  assert.equal(movRow.watched_at, "2026-11-01T19:15:45.000Z");
  assert.equal(movRow.source, SILO_IMPORT_SOURCE);
  assert.equal(movRow.source_connection_id, conn.connectionId);
  assert.equal(movRow.source_server_id, conn.serverId);
  assert.equal(movRow.watch_provenance.source, SILO_IMPORT_SOURCE);
  assert.equal(movRow.watch_provenance.ingest_path, "historical_import");
  assert.equal(movRow.watch_provenance.item_id, "silo-mov-1");
  assert.equal(movRow.watch_provenance.source_timestamp, "2026-11-01T19:15:45.000Z");

  // Second preview + import of the exact same export -> 0 duplicates
  const start2 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  assert.equal(start2.statusCode, 202);
  const status2 = await waitForPreviewJob(start2.body.jobId, overrides);
  assert.equal(status2.body.status, "complete");
  assert.equal(status2.body.summary.new, 0);
  assert.equal(status2.body.summary.merged, 2);

  const import2 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/import", body: { jobId: start2.body.jobId, backup: false } },
    overrides,
  );
  assert.equal(import2.statusCode, 200);
  assert.equal(import2.body.inserted, 0);
  assert.equal((await getCachedHistory()).length, 2);
});

test("routes e2e: Silo onboarding import tracks a commit but not its preview", async () => {
  await clearWatchTables();
  clearSiloPreviewJobsForTest();

  const previousOnboardingState = getOnboardingState();
  saveOnboardingState({
    accountClaimed: true,
    runState: "in_progress",
    initialSyncEligible: true,
    currentStep: "imports",
    backgroundImports: { servers: {}, trackers: {} },
  });

  try {
    const conn = makeBaseSiloConnection();
    const overrides = {
      loadMediaConfig: async () => makeConfigWithConnections({ [conn.connectionId]: conn }),
      createWatchHistoryBackup: async () => ({ ok: true }),
      fetchSiloCatalogItems: async () => [],
      fetchImpl: async () => jsonResponse({
        format: "silo-profile-export",
        version: 2,
        data: {
          items: [{ content_id: "m-onboarding", type: "movie", title: "Arrival", imdb_id: "tt2543164", library_id: "lib-movies" }],
          watch_history: {
            history: [{ item: "m-onboarding", watched_at: "2026-11-01T19:15:45Z", completed: true, source: "playback" }],
          },
        },
      }),
    };

    const started = await callSiloHistoryRoute(
      { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
      overrides,
    );
    assert.equal(started.statusCode, 202);
    const preview = await waitForPreviewJob(started.body.jobId, overrides);
    assert.equal(preview.body.status, "complete");
    assert.equal(initialImportsCompleted(), false, "a preview alone does not count as an onboarding import");

    const imported = await callSiloHistoryRoute(
      { method: "POST", path: "silo/history/import", body: { jobId: started.body.jobId, backup: false } },
      overrides,
    );
    assert.equal(imported.statusCode, 200);
    assert.equal(imported.body.inserted, 1);
    assert.equal(initialImportsCompleted(), true, "the committed Silo import completes the onboarding import gate");
    assert.ok(Object.values(getOnboardingState().backgroundImports.oneTime || {}).some(
      (entry) => entry.source === "silo" && entry.status === "complete",
    ));
  } finally {
    saveOnboardingState(previousOnboardingState);
    clearSiloPreviewJobsForTest();
  }
});

test("routes e2e: retry after busy (409) and interrupted export succeeds cleanly and imports", async () => {
  await clearWatchTables();
  clearSiloPreviewJobsForTest();

  const conn = makeBaseSiloConnection();
  const config = makeConfigWithConnections({ [conn.connectionId]: conn });
  let attempt = 0;

  const validExport = {
    format: "silo-profile-export",
    version: 2,
    data: {
      items: [{ content_id: "m-retry", type: "movie", title: "Tenet", imdb_id: "tt6723592", library_id: "lib-movies" }],
      watch_history: {
        history: [{ item: "m-retry", watched_at: "2026-11-15T18:00:00Z", completed: true, source: "playback" }],
      },
    },
  };

  const overrides = {
    loadMediaConfig: async () => config,
    createWatchHistoryBackup: async () => ({ ok: true }),
    fetchSiloCatalogItems: async () => [],
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ title: "Busy", detail: "Export locked by another request" }, { status: 409 });
      }
      if (attempt === 2) {
        return jsonResponse('{"format":"silo-profile-export","version":2,"data":', { status: 200 });
      }
      return jsonResponse(validExport);
    },
  };

  // Attempt 1: 409 busy
  const s1 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  const st1 = await waitForPreviewJob(s1.body.jobId, overrides);
  assert.equal(st1.body.status, "failed");
  assert.equal(st1.body.code, "SILO_EXPORT_BUSY");
  assert.equal(st1.body.retryable, true);

  // Attempt 2: interrupted/truncated JSON
  const s2 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  const st2 = await waitForPreviewJob(s2.body.jobId, overrides);
  assert.equal(st2.body.status, "failed");
  assert.equal(st2.body.code, "SILO_EXPORT_INTERRUPTED");
  assert.equal(st2.body.retryable, true);

  // Attempt 3: succeeds and imports
  const s3 = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  const st3 = await waitForPreviewJob(s3.body.jobId, overrides);
  assert.equal(st3.body.status, "complete");
  assert.equal(st3.body.summary.new, 1);

  const imp = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/import", body: { jobId: s3.body.jobId, backup: false } },
    overrides,
  );
  assert.equal(imp.statusCode, 200);
  assert.equal(imp.body.inserted, 1);
  assert.equal((await getCachedHistory()).length, 1);
});

test("routes e2e: oversized (413) export reports actionable SILO_EXPORT_TOO_LARGE error", async () => {
  clearSiloPreviewJobsForTest();
  const conn = makeBaseSiloConnection();
  const overrides = {
    loadMediaConfig: async () => makeConfigWithConnections({ [conn.connectionId]: conn }),
    fetchSiloCatalogItems: async () => [],
    fetchImpl: async () => jsonResponse(
      { title: "Payload Too Large", detail: "Export exceeds 25 MB limit" },
      { status: 413 },
    ),
  };

  const start = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/preview-start", body: { connectionId: conn.connectionId } },
    overrides,
  );
  const status = await waitForPreviewJob(start.body.jobId, overrides);
  assert.equal(status.body.status, "failed");
  assert.equal(status.body.code, "SILO_EXPORT_TOO_LARGE");
  assert.equal(status.body.retryable, false);
  assert.match(status.body.error, /25 MB/i);
});

test("routes e2e: changing profileId, selectedLibraries, or baseUrl after preview rejects import with 409 SILO_PREVIEW_STALE and writes 0 records", async () => {
  const validExport = {
    format: "silo-profile-export",
    version: 2,
    data: {
      items: [{ content_id: "m-stale", type: "movie", title: "Gravity", imdb_id: "tt1454468", library_id: "lib-movies" }],
      watch_history: {
        history: [{ item: "m-stale", watched_at: "2026-11-18T20:00:00Z", completed: true, source: "playback" }],
      },
    },
  };

  const mutations = [
    {
      name: "profileId changed",
      mutate: (c) => ({ ...c, profileId: "prof-other" }),
    },
    {
      name: "selectedLibraries changed",
      mutate: (c) => ({
        ...c,
        libraryMonitoring: {
          selectedIds: ["lib-movies"],
          selectedLibraries: [{ id: "lib-movies", name: "Movies", type: "movie" }],
        },
      }),
    },
    {
      name: "baseUrl changed",
      mutate: (c) => ({ ...c, baseUrl: "http://192.168.80.99:8090" }),
    },
  ];

  for (const scenario of mutations) {
    await clearWatchTables();
    clearSiloPreviewJobsForTest();

    let liveConn = makeBaseSiloConnection();
    const overrides = {
      loadMediaConfig: async () => makeConfigWithConnections({ [liveConn.connectionId]: liveConn }),
      createWatchHistoryBackup: async () => ({ ok: true }),
      fetchSiloCatalogItems: async () => [],
      fetchImpl: async () => jsonResponse(validExport),
    };

    const start = await callSiloHistoryRoute(
      { method: "POST", path: "silo/history/preview-start", body: { connectionId: liveConn.connectionId } },
      overrides,
    );
    const status = await waitForPreviewJob(start.body.jobId, overrides);
    assert.equal(status.body.status, "complete", scenario.name);

    // Mutate connection after preview completes
    liveConn = scenario.mutate(liveConn);

    const imp = await callSiloHistoryRoute(
      { method: "POST", path: "silo/history/import", body: { jobId: start.body.jobId, backup: false } },
      overrides,
    );
    assert.equal(imp.statusCode, 409, scenario.name);
    assert.equal(imp.body.code, "SILO_PREVIEW_STALE", scenario.name);
    assert.equal((await getCachedHistory()).length, 0, `${scenario.name} must write zero records`);
  }
});

test("routes e2e: profile isolation prevents leaking preview jobs, history rows, or library scopes across profiles on the same server", async () => {
  await clearWatchTables();
  clearSiloPreviewJobsForTest();

  const connAlex = makeBaseSiloConnection({
    connectionId: "silo-conn-alex",
    id: "silo-conn-alex",
    apiKey: "key-alex",
    profileId: "prof-alex",
    profileName: "Alex",
    libraryMonitoring: {
      selectedIds: ["lib-alex-movies"],
      selectedLibraries: [{ id: "lib-alex-movies", name: "Alex Movies", type: "movie" }],
    },
  });
  const connSam = makeBaseSiloConnection({
    connectionId: "silo-conn-sam",
    id: "silo-conn-sam",
    apiKey: "key-sam",
    profileId: "prof-sam",
    profileName: "Sam",
    libraryMonitoring: {
      selectedIds: ["lib-sam-shows"],
      selectedLibraries: [{ id: "lib-sam-shows", name: "Sam TV", type: "show" }],
    },
  });

  const config = makeConfigWithConnections({
    [connAlex.connectionId]: connAlex,
    [connSam.connectionId]: connSam,
  });

  const fetchImpl = async (_url, init) => {
    const profileHeader = init?.headers?.["X-Profile-Id"];
    if (profileHeader === "prof-alex") {
      return jsonResponse({
        format: "silo-profile-export",
        version: 2,
        data: {
          items: [
            { content_id: "alex-m1", type: "movie", title: "Alex Film", imdb_id: "tt1000001", library_id: "lib-alex-movies" },
            { content_id: "sam-leak", type: "episode", title: "Leaked Ep", series_title: "Sam Show", series_imdb_id: "tt2000002", season_number: 1, episode_number: 1, library_id: "lib-sam-shows" },
          ],
          watch_history: {
            history: [
              { item: "alex-m1", watched_at: "2026-11-20T10:00:00Z", completed: true, source: "playback" },
              { item: "sam-leak", watched_at: "2026-11-20T11:00:00Z", completed: true, source: "playback" },
            ],
          },
        },
      });
    }
    if (profileHeader === "prof-sam") {
      return jsonResponse({
        format: "silo-profile-export",
        version: 2,
        data: {
          items: [
            { content_id: "sam-e1", type: "episode", title: "Sam Ep 1", series_title: "Sam Show", series_imdb_id: "tt2000002", season_number: 1, episode_number: 1, library_id: "lib-sam-shows" },
          ],
          watch_history: {
            history: [
              { item: "sam-e1", watched_at: "2026-11-21T12:00:00Z", completed: true, source: "playback" },
            ],
          },
        },
      });
    }
    return jsonResponse({ detail: "Unknown profile" }, { status: 403 });
  };

  const overrides = {
    loadMediaConfig: async () => config,
    createWatchHistoryBackup: async () => ({ ok: true }),
    fetchSiloCatalogItems: async () => [],
    fetchImpl,
  };

  const [startAlex, startSam] = await Promise.all([
    callSiloHistoryRoute({ method: "POST", path: "silo/history/preview-start", body: { connectionId: connAlex.connectionId } }, overrides),
    callSiloHistoryRoute({ method: "POST", path: "silo/history/preview-start", body: { connectionId: connSam.connectionId } }, overrides),
  ]);
  assert.equal(startAlex.statusCode, 202);
  assert.equal(startSam.statusCode, 202);
  assert.notEqual(startAlex.body.jobId, startSam.body.jobId);
  assert.notEqual(startAlex.body.binding.fingerprint, startSam.body.binding.fingerprint);

  const [stAlex, stSam] = await Promise.all([
    waitForPreviewJob(startAlex.body.jobId, overrides),
    waitForPreviewJob(startSam.body.jobId, overrides),
  ]);
  // Alex's preview scoped out lib-sam-shows
  assert.equal(stAlex.body.summary.new, 1);
  assert.equal(stAlex.body.summary.skipped_library_scope, 1);
  assert.equal(stSam.body.summary.new, 1);

  const impAlex = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/import", body: { jobId: startAlex.body.jobId, backup: false } },
    overrides,
  );
  assert.equal(impAlex.body.inserted, 1);

  const afterAlex = await getCachedHistory();
  assert.equal(afterAlex.length, 1);
  assert.equal(afterAlex[0].title, "Alex Film");
  assert.equal(afterAlex[0].source_connection_id, "silo-conn-alex");
  assert.equal(afterAlex[0].watch_provenance.user, "Alex");

  const impSam = await callSiloHistoryRoute(
    { method: "POST", path: "silo/history/import", body: { jobId: startSam.body.jobId, backup: false } },
    overrides,
  );
  assert.equal(impSam.body.inserted, 1);

  const afterBoth = await getCachedHistory();
  assert.equal(afterBoth.length, 2);
  const samRow = afterBoth.find((r) => r.source_connection_id === "silo-conn-sam");
  assert.ok(samRow);
  assert.equal(samRow.watch_provenance.user, "Sam");
  assert.equal(samRow.media_type, "episode");
});

// ============================================================================
// 4. Generic dispatch, sync roles, scheduled history authority, and Force Sync
// ============================================================================

test("dispatch & sync roles: receive_only and off Silo connections settle locally without forwarding", () => {
  const sampleRecord = {
    title: "Arrival",
    media_type: "movie",
    imdb_id: "tt2543164",
    watched_at: "2026-11-01T20:00:00.000Z",
    source: SILO_IMPORT_SOURCE,
  };

  for (const syncRole of [
    { preset: "destination_only" },
    { preset: "custom", watched: "receive" },
    { preset: "monitor" },
    { preset: "custom", watched: "off" },
  ]) {
    const siloConn = makeBaseSiloConnection({ sync: syncRole });
    const embyConn = {
      connectionId: "emby-conn-1",
      provider: "emby",
      baseUrl: "http://192.168.80.20:8096",
      apiKey: "emby-key",
      userId: "emby-user",
      serverId: "emby-srv-1",
      serverName: "Home Emby",
      sync: { preset: "bidirectional" },
    };
    const config = makeConfigWithConnections({
      [siloConn.connectionId]: siloConn,
      [embyConn.connectionId]: embyConn,
    });

    const telemetryText = buildSiloImportTelemetry(config, siloConn, sampleRecord, { forwardToTargets: true });
    assert.match(telemetryText, /Origin: silo_import/);
    assert.match(telemetryText, /Dispatch status: settled/);
    assert.doesNotMatch(telemetryText, /Target emby.*pending/i);

    const parsed = parseDispatchTelemetry(telemetryText);
    assert.equal(parsed.origin, "silo_import");
    assert.equal(parsed.status, "settled");
    assert.equal(parsed.targets.length, 0);
  }
});

test("dispatch & sync roles: send_receive Silo with forwardToTargets queues only eligible writable non-Silo targets and respects Plex historical policy", () => {
  const siloConnA = makeBaseSiloConnection({
    connectionId: "silo-conn-a",
    serverId: "silo-srv-a",
    sync: { preset: "bidirectional" },
  });
  const siloConnB = makeBaseSiloConnection({
    connectionId: "silo-conn-b",
    serverId: "silo-srv-b",
    serverName: "Second Silo",
    sync: { preset: "bidirectional" },
  });
  const embyConn = {
    connectionId: "emby-conn-1",
    provider: "emby",
    baseUrl: "http://192.168.80.20:8096",
    apiKey: "emby-key",
    userId: "emby-user",
    serverId: "emby-srv-1",
    serverName: "Home Emby",
    sync: { preset: "bidirectional" },
  };
  const jellyfinSendOnly = {
    connectionId: "jf-conn-1",
    provider: "jellyfin",
    baseUrl: "http://192.168.80.21:8096",
    apiKey: "jf-key",
    userId: "jf-user",
    serverId: "jf-srv-1",
    serverName: "Source-Only Jellyfin",
    sync: { preset: "source_only" }, // cannot receive
  };
  const plexGated = {
    connectionId: "plex-conn-1",
    provider: "plex",
    baseUrl: "http://192.168.80.22:32400",
    token: "plex-token",
    serverId: "plex-srv-1",
    serverName: "Home Plex",
    sync: { preset: "bidirectional" },
    historicalWatchedSync: false, // gated by watchTargetPolicy for intent: "import"
  };

  const config = makeConfigWithConnections({
    [siloConnA.connectionId]: siloConnA,
    [siloConnB.connectionId]: siloConnB,
    [embyConn.connectionId]: embyConn,
    [jellyfinSendOnly.connectionId]: jellyfinSendOnly,
    [plexGated.connectionId]: plexGated,
  });

  const sampleRecord = {
    title: "Arrival",
    media_type: "movie",
    imdb_id: "tt2543164",
    watched_at: "2026-11-01T20:00:00.000Z",
    source: SILO_IMPORT_SOURCE,
  };

  const telemetryText = buildSiloImportTelemetry(config, siloConnA, sampleRecord, { forwardToTargets: true });
  assert.match(telemetryText, /Origin: silo_import/);
  assert.match(telemetryText, /Dispatch status: pending/);
  assert.match(telemetryText, /Ingest path: historical_import/);
  assert.match(telemetryText, /Target emby \[Home Emby\] status: pending/);
  assert.match(telemetryText, /Target plex \[Home Plex\] status: skipped -/i);
  assert.doesNotMatch(telemetryText, /Target silo/i);
  assert.doesNotMatch(telemetryText, /Target jellyfin/i);

  const parsed = parseDispatchTelemetry(telemetryText);
  assert.equal(parsed.origin, "silo_import");
  assert.equal(parsed.status, "pending");
  assert.equal(parsed.targets.some((t) => t.target === "silo"), false);
  assert.equal(parsed.targets.find((t) => t.target === "emby")?.status, "pending");
  assert.equal(parsed.targets.find((t) => t.target === "plex")?.status, "skipped");
});

test("Silo history and Force Sync reads work without enabling outbound writes", () => {
  assert.equal(SILO_CAPABILITIES.watchedSync, true);
  assert.equal(SILO_CAPABILITIES.historyExportImport, true);

  const embyConn = {
    connectionId: "emby-conn-1",
    provider: "emby",
    baseUrl: "http://192.168.80.20:8096",
    apiKey: "emby-key",
    userId: "emby-user",
    serverId: "emby-srv-1",
    serverName: "Home Emby",
    sync: { preset: "bidirectional" },
  };
  const plexConn = {
    connectionId: "plex-conn-1",
    provider: "plex",
    baseUrl: "http://192.168.80.22:32400",
    token: "plex-token",
    serverId: "plex-srv-1",
    serverName: "Home Plex",
    sync: { preset: "bidirectional" },
  };
  const config = makeConfigWithConnections(
    {
      "silo-conn-1": makeBaseSiloConnection({ connectionId: "silo-conn-1" }),
      "emby-conn-1": embyConn,
      "plex-conn-1": plexConn,
    },
    { emby: embyConn, plex: plexConn },
  );

  // Force Sync can use Silo as a source while the connection is read-only.
  const syncConns = configuredSyncConnections(config);
  assert.equal(Boolean(syncConns.find((c) => c.provider === "silo")?.config.writebackConfigured), false);
  assert.deepEqual(configuredSyncServers(config).sort(), ["emby", "plex", "silo"]);

  // Generic outbound target routing excludes Silo for both plex and silo_import sources
  const plexTargets = getTargetConnectionsForSource("plex", config, "watched", { originConnectionId: "plex-conn-1" });
  assert.equal(plexTargets.some((t) => t.provider === "silo"), false);
  assert.deepEqual(plexTargets.map((t) => t.provider), ["emby"]);

  const siloTargets = getTargetConnectionsForSource(SILO_IMPORT_SOURCE, config, "watched", { originConnectionId: "silo-conn-1" });
  assert.equal(siloTargets.some((t) => t.provider === "silo"), false);
  assert.deepEqual(siloTargets.map((t) => t.provider).sort(), ["emby", "plex"]);

  // Initial outward sync excludes Silo
  const initialDestinations = initialSyncDestinations(config, []);
  assert.equal(initialDestinations.some((d) => d.provider === "silo"), false);
});

test("scheduled library history authority: respects canonical Silo-imported watches without overwriting or queuing duplicate reviews", async () => {
  await clearWatchTables();

  const conn = makeBaseSiloConnection();
  const commit = await commitSiloHistoryImport(
    {
      format: "silo-profile-export",
      version: 2,
      items: [
        { content_id: "silo-auth-1", type: "movie", title: "Arrival", imdb_id: "tt2543164", tmdb_id: "329865" },
      ],
      history: [
        { item: "silo-auth-1", watched_at: "2026-10-15T19:00:00Z", completed: true, source: "playback" },
      ],
    },
    { connection: conn, config: makeConfigWithConnections({ [conn.connectionId]: conn }) },
  );
  assert.equal(commit.inserted, 1);

  const [stored] = await getCachedHistory();
  assert.equal(stored.source, SILO_IMPORT_SOURCE);
  assert.equal(stored.watched_at, "2026-10-15T19:00:00.000Z");

  // Playstate reflects the canonical watched state from Silo import (or existing row)
  const playstate = getPlaystateForMediaSync(stored) || { state: "watched", updated_at: Date.now() };
  const now = Date.now();

  // Library snapshot without an exact date match cannot overwrite/recreate when already watched
  assert.equal(shouldSkipLibraryHistoryImport(null, playstate), true);

  // Scheduled library import never queues a duplicate manual review on an item already watched via Silo
  assert.equal(
    libraryHistoryDecision({
      requiresReview: true,
      existing: stored,
      playstate,
      now,
    }),
    "skip_already_watched",
  );
  assert.equal(
    libraryHistoryDecision({
      requiresReview: true,
      existing: null,
      playstate,
      now,
    }),
    "skip_already_watched",
  );

  // Confirm mediaKeyFor and binding stability
  assert.equal(mediaKeyFor(stored), "movie:none:none:imdb:tt2543164");
  const binding = buildSiloPreviewBinding(conn, ["lib-movies", "lib-shows"]);
  assert.equal(binding.profileId, "prof-alex");
});
