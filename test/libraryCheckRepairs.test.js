// Check my library against a throwaway library that holds one example of each
// problem: the scans change nothing, and each fix changes only its own rows.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";
import { connectLibraryCheckServices, seedLibraryCheck, startFakeEmby } from "./fixtures/libraryCheckSeed.js";

process.env.PLEKT_CREDENTIAL_KEY = "44".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
const dataDir = makeTempDataDir("plekt-library-check-");
const { AUTH } = await import("../server/src/appConfig.js");
const { bumpDataVersion, db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { mediaKeyFor } = await import("../server/src/utils/dataRepo.js");
const { dispatch } = await import("../server/src/index.js");

const emby = await startFakeEmby();
await connectLibraryCheckServices(emby.baseUrl);
const seeded = seedLibraryCheck(db, mediaKeyFor);
bumpDataVersion();

let cookieName = "";
auth.setSessionCookie({ cookie: (name) => { cookieName = name; } }, "probe");
const cookie = auth.signSession(AUTH.username, { role: "admin" });

test.after(() => {
  emby.server.close();
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(path, body) {
  const [route, search = ""] = path.split("?");
  const headers = { host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
  const req = {
    method: body ? "POST" : "GET", path: `/api/${route}`, originalUrl: `/api/${path}`, url: `/api/${path}`,
    query: Object.fromEntries(new URLSearchParams(search)), body: body || null, headers, cookies: { [cookieName]: cookie },
    ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" }, get: (name) => headers[String(name).toLowerCase()] || "",
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await dispatch(req, res);
  assert.equal(res.statusCode, 200, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const TABLES = { watch_history: "id", playstate: "media_key", playback_progress: "media_key" };
function snapshot() {
  return new Map(Object.entries(TABLES).flatMap(([table, key]) => db.prepare(`SELECT * FROM ${table}`).all().map((row) => [`${table}/${row[key]}`, JSON.stringify(row)])));
}
function changedRows(before, after = snapshot()) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();
}

async function scanAll() {
  return {
    suspicious: await call("phantom-watch-audit"),
    episodes: await call("duplicate-watch-scan?mediaType=episode"),
    films: await call("duplicate-watch-scan?mediaType=movie"),
    names: await call("episode-title-audit"),
    aliases: await call("playstate-aliases"),
    split: await call("split-episode-audit"),
    identities: await call("movie-identity-repair/scan", {}),
  };
}

test("the six scans find each seeded problem and change no watch or watch state", async () => {
  const before = snapshot();
  const found = await scanAll();
  assert.deepEqual(changedRows(before), []);
  assert.ok(emby.requests.length && emby.requests.every(({ method }) => method === "GET"), "the media server is only read");

  assert.equal(found.suspicious.removable_count, 1);
  assert.deepEqual(found.suspicious.review_only.map((group) => group.records.map((row) => row.id)), [["review-first", "review-second"]]);
  assert.deepEqual(found.episodes.removableIds, ["dup-ep-new"]);
  assert.deepEqual(found.films.removableIds, ["dup-film-new"]);
  assert.deepEqual(found.films.reviewRows.map((row) => row.id), ["repeat-film-new"]);
  assert.deepEqual(found.names.rows.map((row) => row.id), ["nameless"]);
  assert.deepEqual(found.aliases.shows.map((show) => show.title), ["Kinlike"]);
  assert.deepEqual(found.split.shows.map((show) => show.rows.map((row) => row.rowId)), [["split"]]);
  assert.equal(found.identities.scan.totals.mergeable, 1);
});

test("listed watches carry what their title links to", async () => {
  const { suspicious, episodes, films } = await scanAll();
  assert.deepEqual(suspicious.removable_rows[0].page, { media_type: "movie", tmdb_id: "949" });
  assert.deepEqual(suspicious.review_only[0].records.at(-1).page, { media_type: "movie", tmdb_id: "593" });
  assert.deepEqual(films.reviewRows[0].page, { media_type: "movie", tmdb_id: "1398" });
  assert.deepEqual(episodes.removableRows[0].page, { media_type: "episode", show_tmdb_id: "95396", show_tvdb_id: null });
});

test("a watch Remove would unwatch is not listed, and listed ones name their kind", async () => {
  const add = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, media_key, sync_action, created_at, updated_at)
    VALUES (?, 'Twin', 'twin', 'movie', ?, ?, ?, ?, 'watched', 1, 1)`);
  add.run("twin-synced", "2025-03-08T10:00:00.000Z", "plex", "111", "movie:tmdb:111");
  add.run("twin-hand", "2025-03-08T10:00:20.000Z", "manual", "222", "movie:tmdb:222");
  bumpDataVersion();
  const found = await call("phantom-watch-audit");
  assert.deepEqual(found.review_only.map((group) => group.records.at(-1).id), ["review-second"]);
  assert.equal(found.review_only[0].records.at(-1).kind, "duplicate");
  assert.equal(found.removable_rows[0].kind, "duplicate");
  db.prepare("DELETE FROM watch_history WHERE id IN ('twin-synced', 'twin-hand')").run();
  bumpDataVersion();
});

test("the suspicious-watch count is exactly what its fix removes", async () => {
  const before = snapshot();
  const { removable_count: count } = await call("phantom-watch-audit");
  const result = await call("phantom-watch-repair", {});
  assert.equal(result.deleted, count);
  assert.equal(changedRows(before).length, 1);
  assert.match(changedRows(before)[0], /^watch_history\/suspicious-(?:keep|copy)$/);
  assert.equal((await call("phantom-watch-audit")).removable_count, 0);
});

test("a split show is moved, listed as an earlier repair while Emby is offline, and undone", async () => {
  const before = snapshot();
  const { shows: [show] } = await call("split-episode-audit");
  await call("split-episode-repair", { showKeys: [show.showKey] });
  assert.deepEqual(changedRows(before), ["watch_history/split"]);
  emby.server.offline = true;
  const { runs, ...rest } = await call("split-episode-audit?runs=1");
  assert.deepEqual(rest, { ok: true });
  assert.equal((await call("split-episode-audit")).serverErrors.length, 1, "an unreadable server is reported, not counted as clear");
  emby.server.offline = false;
  await call("split-episode-undo", { runId: runs[0].runId });
  const row = db.prepare("SELECT imdb_id, media_key FROM watch_history WHERE id = 'split'").get();
  assert.equal(row.imdb_id, "tt9000001");
  assert.deepEqual(changedRows(before), ["watch_history/split"], "only its updated time differs");
});

test("dismissing and restoring episodes changes no watch state; linking moves only that entry", async () => {
  const before = snapshot();
  const { shows: [show] } = await call("playstate-aliases");
  await call("playstate-aliases/dismiss", { showKey: show.showKey });
  const dismissed = await call("playstate-aliases");
  assert.deepEqual([dismissed.shows.length, dismissed.dismissed.length], [0, 1]);
  await call("playstate-aliases/restore", { showKey: show.showKey });
  assert.deepEqual(changedRows(before), []);
  await call("playstate-aliases/fold", { showKey: show.showKey, profile: 0 });
  const changed = changedRows(before);
  assert.ok(changed.includes(`playstate/${seeded.alias}`));
  assert.ok(changed.every((key) => key.startsWith("playstate/episode:1:3:")), changed.join());
});

test("merging a film stored without an ID changes only that film", async () => {
  const before = snapshot();
  await call("movie-identity-repair/apply", {});
  const changed = changedRows(before);
  assert.ok(changed.includes(`playstate/${seeded.filmShadow}`));
  assert.ok(changed.every((key) => key.startsWith("playstate/movie:")), changed.join());
  assert.ok([...changed].every((key) => /dune/i.test(before.get(key) || snapshot().get(key))), changed.join());
});

test("restoring episode names changes only the watch without one", async () => {
  // Another watch of the episode holds its name, so no lookup leaves this test.
  db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, season, episode, media_key, show_title, show_title_lower, episode_title, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    SELECT 'named-sibling', title, title_lower, media_type, '2025-09-01T00:00:00.000Z', source, tmdb_id, season, episode, media_key, show_title, show_title_lower, 'Lies', sync_action, sync_dispatch_telemetry, 1, 1 FROM watch_history WHERE id = 'nameless'`).run();
  bumpDataVersion();
  const before = snapshot();
  await call("episode-title-backfill", { limit: 200, allow_fetch: false });
  assert.deepEqual(changedRows(before), ["watch_history/nameless"]);
  assert.equal(db.prepare("SELECT episode_title FROM watch_history WHERE id = 'nameless'").get().episode_title, "Lies");
  db.prepare("DELETE FROM watch_history WHERE id = 'named-sibling'").run();
  bumpDataVersion();
});

test("keeping a possible rewatch stops it being listed until it is restored, and changes no watch", async () => {
  const before = snapshot();
  const ids = (rows) => rows.map((row) => row.id);
  const scan = () => call("duplicate-watch-scan?mediaType=movie");
  const keep = (id, on) => call("duplicate-watch-keep", { mediaType: "movie", id, keep: on });
  await keep("dup-film-new", true);
  assert.equal((await call("duplicate-watch-scan?mediaType=movie")).removable, 0);
  assert.equal((await call("duplicate-watch-cleanup", { mediaType: "movie" })).removed, 0);
  await keep("dup-film-new", false);
  const { protected: protectedCount } = await scan();

  await keep("repeat-film-new", true);
  const kept = await scan();
  assert.deepEqual([kept.reviewRows, ids(kept.keptRows), kept.protected], [[], ["repeat-film-new"], protectedCount + 1]);

  await keep("repeat-film-new", false);
  const restored = await scan();
  assert.deepEqual([ids(restored.reviewRows), restored.keptRows], [["repeat-film-new"], []]);
  assert.deepEqual(changedRows(before), []);
});

test("removing false repeats keeps the oldest watch and possible rewatches, one kind at a time", async () => {
  const before = snapshot();
  await call("duplicate-watch-cleanup", { mediaType: "episode" });
  assert.deepEqual([...before.keys()].filter((key) => key.startsWith("watch_history/") && !snapshot().has(key)), ["watch_history/dup-ep-new"]);
  const afterEpisodes = snapshot();
  await call("duplicate-watch-cleanup", { mediaType: "movie" });
  const removed = [...afterEpisodes.keys()].filter((key) => key.startsWith("watch_history/") && !snapshot().has(key));
  assert.deepEqual(removed, ["watch_history/dup-film-new"]);
  assert.ok(db.prepare("SELECT 1 FROM watch_history WHERE id = 'dup-film-old'").get());
  assert.ok(db.prepare("SELECT 1 FROM watch_history WHERE id = 'repeat-film-new'").get(), "a possible rewatch is only listed");
  assert.ok(db.prepare("SELECT 1 FROM watch_history WHERE id = 'healthy-film'").get());
});

test("removing one suspicious watch leaves its earlier watch and watched state", async () => {
  const id = "review-second";
  const preview = await call("phantom-watch-remove", { id, preview: true });
  assert.equal(preview.outcome, "watched");
  await assert.rejects(call("phantom-watch-remove", { id, expect: "watched", other_watched_at: "" }), /409|changed since/);
  const result = await call("phantom-watch-remove", { id, expect: preview.outcome, other_watched_at: preview.other_watched_at });
  assert.equal(result.outcome, "watched");
  assert.equal(db.prepare("SELECT watched_at FROM watch_history WHERE id = 'review-first'").get().watched_at, preview.other_watched_at);
  assert.equal(db.prepare("SELECT 1 FROM watch_history WHERE id = ?").get(id), undefined);
  assert.equal(db.prepare("SELECT state FROM playstate WHERE media_key = (SELECT media_key FROM watch_history WHERE id = 'review-first')").get()?.state, "watched");
  const { isDeletedWatchSuppressed } = await import("../server/src/utils/dataRepo.js");
  const survivor = db.prepare("SELECT * FROM watch_history WHERE id = 'review-first'").get();
  assert.equal(isDeletedWatchSuppressed(survivor, survivor.watched_at), false);
});

test("after every fix the check finds nothing more to fix", async () => {
  const found = await scanAll();
  assert.equal(found.suspicious.removable_count, 0);
  assert.deepEqual(found.aliases.shows, []);
  assert.deepEqual([found.episodes.removable, found.films.removable, found.names.total, found.aliases.shows.length, found.identities.scan.totals.mergeable], [0, 0, 0, 0, 0]);
});
