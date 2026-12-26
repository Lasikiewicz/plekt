import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

makeTempDataDir("plekt-playback-followups-");
setTestEnv({
  PLEKT_DISABLE_METADATA_PREFETCH: "1",
  API_KEY: "test-admin-api-key-0123456789abcdef",
});

const { db } = await import("../server/src/db.js");
const { handleNetflixImport } = await import("../server/src/routes/netflixImport.js");
const { runInitialServerPush } = await import("../server/src/utils/initialSyncServerPush.js");
const {
  insertWatchRecord,
  mediaToWatchRecord,
  upsertPlaystateForMedia,
  getPlaystateForMediaSync,
} = await import("../server/src/utils/dataRepo.js");
const { makeNewestWinsDeps } = await import("../server/src/utils/resumeNewestWinsDeps.js");
const { applyNewestWinsPartial, newestWinsCandidate } = await import("../server/src/utils/resumeNewestWinsApply.js");

function makeJsonReq(method, url, bodyObj) {
  const req = {
    method,
    url,
    body: bodyObj,
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.API_KEY,
    },
    get(name) { return this.headers[String(name || "").toLowerCase()] || ""; },
  };
  return req;
}

function makeRes() {
  const out = { statusCode: 200, headers: {}, body: "" };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    set(headers) { Object.assign(out.headers, headers); return this; },
    send(text) { out.body = String(text ?? ""); return this; },
  };
}

beforeEach(() => {
  for (const table of ["watch_history", "playstate", "playback_progress", "loop_keys", "tracker_write_intents", "manual_watch_reviews"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

test("Item 23: empty or wrong Netflix import CSV returns HTTP 400 with a clear error message", async () => {
  const cases = [
    { csv: "", expected: /header and at least one row/i },
    { csv: "HeaderOnly\n", expected: /header and at least one row/i },
    { csv: "Foo,Bar\n1,2\n", expected: /Title and Date columns/i },
    { csv: 'Title,Date\n"Unclosed,1/1/24\n', expected: /unclosed quoted field/i },
    { csv: "Title,Date\nSome Movie,not-a-date\n", expected: /valid M\/D\/YY date/i },
  ];
  for (const { csv, expected } of cases) {
    const req = makeJsonReq("POST", "/api/netflix/preview-start", { csv });
    const res = makeRes();
    await handleNetflixImport(req, res, "preview-start");
    assert.equal(res.out.statusCode, 400, `Expected 400 for CSV ${JSON.stringify(csv)}, got ${res.out.statusCode}: ${res.out.body}`);
    const parsed = JSON.parse(res.out.body);
    assert.equal(parsed.ok, false);
    assert.doesNotMatch(parsed.error, /Internal server error/i);
    assert.match(parsed.error, expected);
  }
});

test("Item 28: first sync logs and skips a watch with no external IDs without holding a blocking review row", async () => {
  const watchedAt = "2025-04-01T20:00:00.000Z";
  const noIdMedia = { type: "movie", title: "Home Video Without IDs", ids: {}, isValid: true };
  await insertWatchRecord(mediaToWatchRecord({ ...noIdMedia, watched_at: watchedAt }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...noIdMedia, source: "plex" }, "watched", watchedAt, { skipInvalidate: true });

  const serverItems = [{ id: "m1", state: "unwatched", title: "Other Movie", ids: { tmdb: "999" } }];
  const adapter = {
    verifiesCompleteness: true,
    fetchPlayed: (conn, opts) => fakeAdapter({ libraries: { lib: serverItems } }).fetchPlayed(conn, opts),
    fetchUnplayed: (conn, opts) => fakeAdapter({ libraries: { lib: serverItems } }).fetchUnplayed(conn, opts),
    normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: { type: "movie", title: item.title, ids: item.ids } }),
  };

  const logs = [];
  const storedRows = [];
  const config = { plex: { disabled: true }, emby: { baseUrl: "https://emby.test", apiKey: "fake", userId: "u" }, jellyfin: { disabled: true } };
  const result = await runInitialServerPush({
    config,
    provider: "emby",
    current: async () => config,
    lease() {},
    backup: async () => {},
    setItems: (items) => storedRows.push(...items),
    updateItems: () => {},
    deps: {
      clients: { listEmbyLibraries: async () => [{ id: "lib" }] },
      adapters: { emby: adapter },
      log: (msg) => logs.push(msg),
    },
  });

  assert.equal(result.writes, 0);
  assert.equal(result.held, 0, "no-ID watch must not be held as a blocking review row");
  assert.equal(result.skippedNoIds, 1);
  assert.deepEqual(storedRows, [], "no blocking review rows stored");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Skipped 1 watch with no external IDs for emby: Home Video Without IDs/);
});

test("Decision 75: rewatch stopped at 10% reverts only the latest watch row and preserves earlier watch history", async () => {
  const firstWatchAt = "2025-01-10T20:00:00.000Z";
  const rewatchAt = "2026-12-01T20:00:00.000Z";
  const partialAtMs = Date.parse("2026-12-07T10:00:00.000Z");
  const media = {
    type: "movie",
    title: "Inception",
    ids: { tmdb: "27205", imdb: "tt1375666" },
    source: "silo",
    phase: "stopped",
    positionMs: 888000, // 10% of 8880000ms (148 min)
    offsetMs: 888000,
    durationMs: 8880000,
    updatedAt: partialAtMs,
    playedAt: "2026-12-07T10:00:00.000Z",
    isValid: true,
  };

  // Record two watches: an earlier watch and a later rewatch.
  await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: firstWatchAt }, "plex"), { skipInvalidate: true });
  await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: rewatchAt }, "silo"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...media, source: "silo" }, "watched", rewatchAt, { skipInvalidate: true });

  const beforeRows = db.prepare("SELECT id, watched_at FROM watch_history WHERE tmdb_id = '27205' ORDER BY watched_at ASC").all();
  assert.equal(beforeRows.length, 2);

  const realDeps = makeNewestWinsDeps({ config: {}, loopStore: null });
  const result = await applyNewestWinsPartial({
    media,
    playstate: { state: "watched", updated_at: Date.parse(rewatchAt), source: "silo" },
    candidate: newestWinsCandidate(media, partialAtMs + 1000),
    deps: {
      ...realDeps,
      dispatchUnplayed: async () => ({ status: "success", targetStates: [] }),
      dispatchProgress: async () => ({ status: "success", targetStates: [] }),
    },
  });

  assert.equal(result.applied, true);
  const afterRows = db.prepare("SELECT id, watched_at FROM watch_history WHERE tmdb_id = '27205' ORDER BY watched_at ASC").all();
  assert.equal(afterRows.length, 1, "only the latest watch row should be reverted");
  assert.equal(afterRows[0].watched_at, firstWatchAt, "earlier watch history row must remain intact");

  const ps = getPlaystateForMediaSync(media);
  assert.equal(ps?.state, "unwatched");
});
