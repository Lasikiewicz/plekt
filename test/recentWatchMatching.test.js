import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// The recently watched import against a library where every show has an S01E01:
// what is new is recorded once, what is held already is left alone, and the same
// list a second time records nothing.
makeTempDataDir("plekt-recent-matching-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
const { db } = await import("../server/src/db.js");
const { claimSyncOperation, releaseSyncOperation } = await import("../server/src/utils/configStore.js");
const { syncRecentlyWatchedFromPlex } = await import("../server/src/utils/recentWatchImport.js");
const { setPlaystateForMediaIdentitySync, mediaKeyFor, getCachedHistory } = await import("../server/src/utils/dataRepo.js");
const { applyTuningConfig } = await import("../server/src/utils/tuning.js");
const { invalidateSeriesIdentityIndex } = await import("../server/src/utils/historySeriesIdentity.js");
test.after(() => db.close());

const insert = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, sync_action, sync_dispatch_telemetry, media_key, show_title, show_title_lower, episode_title, created_at, updated_at)
  VALUES (@id, @title, @title_lower, @media_type, @watched_at, 'emby', @imdb, @tmdb, @tvdb, @season, @episode, 'watched', 'Dispatch status: settled', @media_key, @show_title, @show_title_lower, 'Pilot', 1, 1)`);
function store(values) {
  const row = { media_type: "episode", watched_at: "2020-01-01T00:00:00.000Z", imdb: null, tmdb: null, tvdb: null, season: null, episode: null, show_title: null, ...values };
  row.title ??= `${row.show_title} - S01E0${row.episode}`;
  insert.run({ title_lower: row.title.toLowerCase(), show_title_lower: row.show_title?.toLowerCase() ?? null, media_key: mediaKeyFor({ ...row, imdb_id: row.imdb, tmdb_id: row.tmdb, tvdb_id: row.tvdb }), ...row });
}
const episode = (show, ids, extra = {}) => ({ type: "episode", title: "Pilot", grandparentTitle: show, parentIndex: 1, index: 1, grandparentGuid: ids.tvdb ? `com.plexapp.agents.thetvdb://${ids.tvdb}?lang=en` : "", guid: "plex://episode/1", Guid: [], ...extra });
const film = (title, ids = {}) => ({ type: "movie", title, guid: "plex://movie/1", Guid: Object.entries(ids).map(([name, id]) => ({ id: `${name}://${id}` })) });

function library(shows) {
  db.exec("DELETE FROM watch_history; DELETE FROM playstate; DELETE FROM manual_watch_reviews");
  invalidateSeriesIdentityIndex();
  db.transaction(() => {
    for (let show = 0; show < shows; show += 1) for (const number of show < 50 ? [1, 2] : [1]) {
      store({ id: `s${show}-${number}`, show_title: `Shared Show ${show}`, tvdb: String(100000 + show), tmdb: String(500000 + show), season: 1, episode: number });
    }
    store({ id: "ludwig", show_title: "Ludwig (2024)", tvdb: "900001", season: 1, episode: 1 });
    store({ id: "encoded", show_title: "Tom &amp; Large", tvdb: "900002", season: 1, episode: 1 });
    store({ id: "untitled", show_title: null, title: "Old Import - S01E01 - Pilot", tvdb: "900003", season: 1, episode: 1 });
    for (const number of [1, 2]) store({ id: `scrubs-${number}`, show_title: "Scrubs", tvdb: "900004", tmdb: "910004", season: 1, episode: number });
    store({ id: "film-space", media_type: "movie", title: "Star Film:\u00a0Return", imdb: "tt0000001" });
    store({ id: "film-remake", media_type: "movie", title: "Beauty", imdb: "tt0000002", tmdb: "920002" });
  })();
}
const HELD = [
  episode("Shared Show 700", { tvdb: "800700" }), // rematch: every id changed
  episode("Shared Show 3", { tvdb: "100003" }),
  episode("Ludwig", { tvdb: "900001" }),
  episode("Ludwig", { tvdb: "900099" }),
  episode("Tom & Large", { tvdb: "800002" }),
  film("Star Film: Return"),
  film("star film - return", { imdb: "tt0000001" }),
];
const FRESH = [
  episode("Never Seen", { tvdb: "990001" }),
  episode("Scrubs", { tvdb: "990004" }, { grandparentGuid: "", Guid: [{ id: "tmdb://995004" }, { id: "tvdb://990004" }] }), // the reboot
  film("Beauty", { imdb: "tt0000099", tmdb: "920099" }), // the remake
  film("Fresh Film", { imdb: "tt0000098" }),
];
const MALFORMED = [episode("Broken", {}, { parentIndex: undefined, index: undefined }), film(undefined), { type: "movie" }, null];
const numbered = (items) => items.map((item, index) => item && { ratingKey: String(index + 1), lastViewedAt: 1_780_000_000 + index * 60, originallyAvailableAt: "2020-01-01", ...item });

const config = { plex: { baseUrl: "http://plex.test", token: "synthetic" } };
async function importItems(t, items, onLog = () => {}) {
  t.mock.method(globalThis, "fetch", async (input) => {
    const { hostname, pathname } = new URL(String(input?.url || input));
    if (hostname !== "plex.test") throw new Error("offline");
    return Response.json({ MediaContainer: pathname === "/status/sessions/history/all" ? { Metadata: numbered(items) } : { Directory: [], Metadata: [] } });
  });
  const logs = [];
  const count = await syncRecentlyWatchedFromPlex(config, { get: async () => null, put: async () => {}, set: async () => {} }, (line) => { logs.push(String(line)); onLog(String(line)); });
  return { count, logs };
}
const plays = () => db.prepare("SELECT title, watched_at, tvdb_id, imdb_id, sync_action FROM watch_history ORDER BY rowid").all();

for (const shows of [1000, 10_000]) {
  test(`with ${shows} shows sharing S01E01, only new watches are recorded, and only once`, async (t) => {
    library(shows);
    const before = plays().length;
    const first = await importItems(t, [...HELD, ...MALFORMED, ...FRESH]);
    const added = plays().slice(before).map((row) => row.title).sort();
    assert.deepEqual(added, ["Beauty", "Fresh Film", "Never Seen - S01E01", "Scrubs - S01E01"], first.logs.join("\n"));
    assert.equal(first.count, 4);
    const settled = plays();
    for (let replay = 0; replay < 2; replay += 1) {
      assert.equal((await importItems(t, [...HELD, ...MALFORMED, ...FRESH])).count, 0);
      assert.deepEqual(plays(), settled);
    }
  });
}

test("one list naming the same new watch under two titles and ids records it once", async (t) => {
  library(20);
  const { count } = await importItems(t, [
    episode("Twice", { tvdb: "970001" }), episode("Twice (2023)", { tvdb: "970002" }), film("Same: Film", { imdb: "tt0000050" }), film("Same - Film"),
  ]);
  assert.equal(count, 2);
});

test("an unwatch made while the import runs is not undone by the stale list", async (t) => {
  library(20);
  const media = { type: "episode", title: "Race - S01E01", showTitle: "Race (2022)", season: 1, episode: 1, ids: { tvdb: "960002" }, source: "manual" };
  const before = plays();
  // The line is logged after the import's own reads and before its write.
  const { count, logs } = await importItems(t, [episode("Race", { tvdb: "960001" })], (line) => { if (/detected new watched item: Race/.test(line)) setPlaystateForMediaIdentitySync(media, "unwatched"); });
  assert.equal(count, 0);
  assert.ok(logs.some((line) => /ignored stale watched row immediately after unwatch/.test(line)), logs.join("\n"));
  assert.deepEqual(plays(), before);
});

test("a restore that starts while the import runs stops it before the next write", async (t) => {
  library(20);
  const ownerId = "run-12345678";
  let claim;
  const { count } = await importItems(t, [film("First"), film("Second"), film("Third")], (line) => {
    if (/detected new watched item: Second/.test(line)) claim = claimSyncOperation({ kind: "restore", ownerId, activeField: "restoreSyncActive", preempt: true, startedAt: Date.now(), values: { restoreSyncRunId: ownerId, restoreSyncKind: "restore" } });
  });
  await claim;
  await releaseSyncOperation({ kind: "restore", ownerId, values: { restoreSyncActive: false, restoreSyncRunId: "", restoreSyncKind: "" } });
  const titles = plays().map((row) => row.title);
  assert.ok(titles.includes("First"));
  assert.ok(!titles.includes("Third"));
  assert.ok(count <= 2);
});

test("dating new watches by their neighbours leaves the history held in memory alone", async (t) => {
  library(20);
  applyTuningConfig({ watchImportMode: "episode_timing" });
  t.after(() => applyTuningConfig({}));
  await getCachedHistory();
  const { count } = await importItems(t, [film("Dated Film", { imdb: "tt0000071" }), episode("Dated Show", { tvdb: "970071" })]);
  assert.equal(count, 2);
  const stored = plays().length;
  assert.equal((await getCachedHistory()).length, stored);
});

test("the scheduled Plex read asks for the newest plays, not the oldest page", async (t) => {
  const history = Array.from({ length: 40 }, (_, index) => ({
    type: "movie", title: `Newest First Film ${index}`, ratingKey: `newest-${index}`, viewCount: 1,
    viewedAt: Math.floor(Date.UTC(2026, 0, 1 + index) / 1000), accountID: 1, Guid: [{ id: `tmdb://${990000 + index}` }],
  }));
  // Plex lists history oldest first unless a sort is given.
  t.mock.method(globalThis, "fetch", async (input) => {
    const { hostname, pathname, searchParams } = new URL(String(input?.url || input));
    if (hostname !== "plex.test") throw new Error("offline");
    if (pathname !== "/status/sessions/history/all") return Response.json({ MediaContainer: { Directory: [], Metadata: [] } });
    const ordered = searchParams.get("sort") === "viewedAt:desc" ? history.toReversed() : history;
    return Response.json({ MediaContainer: { Metadata: ordered.slice(0, Number(searchParams.get("X-Plex-Container-Size"))) } });
  });
  await syncRecentlyWatchedFromPlex(config, { get: async () => null, put: async () => {}, set: async () => {} }, () => {});
  const titles = db.prepare("SELECT title FROM watch_history WHERE title LIKE 'Newest First Film %'").all().map((row) => row.title);
  assert.ok(titles.includes("Newest First Film 39"), "the latest play is imported");
  assert.ok(!titles.includes("Newest First Film 0"));
  assert.equal(titles.length, 20);
});
