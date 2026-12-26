// What a saved Companion watch sends, and what must never be sent. Every request goes to a
// stand-in for Trakt, Simkl and one Jellyfin server, which keep what they were sent.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-companion-sending-");
const { browser, connectTrackers, DAY, db, episode, film, FILMS, history, HOUR, intents, iso, items, MINUTE, record, reset, SHOW, statuses } = await import("./companionHistoryHelpers.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { isRecentOutboundPlayedFlagEcho } = await import("../server/src/utils/syncOrchestrator.js");
const { reconcileAvailableWatchedItems } = await import("../server/src/utils/libraryAvailabilitySync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleWatchBackups } = await import("../server/src/routes/backups.js");
const { handleWipeData } = await import("../server/src/routes/wipeData.js");
const { handleDuplicateWatchScan } = await import("../server/src/routes/repeatWatches.js");
const { loadRuntimeState } = await import("../server/src/utils/configStore.js");
const { createWatchHistoryBackup } = await import("../server/src/utils/watchHistoryBackups.js");
const { settledDispatchTelemetry } = await import("../server/src/utils/trackers/telemetry.js");
const { simklTransport } = await import("../server/src/utils/trackers/simklTransport.js");
const { REWATCH_INTENT_MARKER, ...rewatch } = await import("../server/src/utils/rewatchState.js");

const realFetch = globalThis.fetch;
const jellyfin = { baseUrl: "http://jellyfin.test", apiKey: "key", userId: "u1" };
const config = { plex: { disabled: true }, emby: { disabled: true }, jellyfin };
let sent;
let loseTraktAnswer;
let traktPlays;

const reply = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const library = () => [
  ...Object.values(FILMS).map(([tmdb, name]) => ({ Id: `m${tmdb}`, Type: "Movie", Name: name, ProductionYear: 2016, ProviderIds: { Tmdb: tmdb, Imdb: `tt${tmdb}` }, UserData: { Played: false, PlayCount: 0 } })),
  ...Array.from({ length: 5 }, (_, index) => ({ Id: `e${index + 1}`, Type: "Episode", Name: `Part ${index + 1}`, SeriesName: SHOW.title, SeriesId: "s", ParentIndexNumber: 1, IndexNumber: index + 1, ProviderIds: {}, SeriesProviderIds: { Tmdb: SHOW.tmdbId }, UserData: { Played: false } })),
];
const played = () => sent.filter(({ kind }) => kind === "jellyfin").map(({ id }) => id);
const trakt = () => sent.filter(({ kind }) => kind === "trakt");
const simkl = () => sent.filter(({ kind }) => kind === "simkl");

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input?.url || input));
  const method = init.method || input?.method || "GET";
  const body = init.body ? JSON.parse(init.body) : null;
  if (url.hostname === "api.trakt.tv") {
    if (url.pathname === "/sync/history" && method === "POST") {
      const plays = [...(body.movies || []).map((entry) => ({ id: String(entry.ids.tmdb), at: entry.watched_at })),
        ...(body.episodes || []).map((entry) => ({ id: JSON.stringify(entry), at: entry.watched_at })),
        ...(body.shows || []).flatMap((show) => show.seasons.flatMap((season) => season.episodes.map((entry) => ({ id: `${show.ids.tmdb}:${season.number}:${entry.number}`, at: entry.watched_at }))))];
      sent.push({ kind: "trakt", plays });
      traktPlays.push(...plays);
      if (loseTraktAnswer) { loseTraktAnswer = false; throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); }
      return reply({ added: { movies: body.movies?.length || 0, episodes: 1 }, not_found: {} }, 201);
    }
    if (method === "GET" && url.pathname.startsWith("/sync/history/movies")) return reply(traktPlays.filter((play) => !play.id.includes(":")).map((play, index) => ({ id: index + 1, watched_at: play.at, action: "watch", type: "movie", movie: { title: "x", ids: { tmdb: Number(play.id), imdb: `tt${play.id}` } } })));
    if (method === "GET") return reply([]);
    sent.push({ kind: "trakt", path: url.pathname, body });
    return reply({ deleted: {}, not_found: {} });
  }
  if (url.hostname === "api.simkl.com") {
    const headers = { "x-ratelimit-remaining": "400" };
    if (url.pathname === "/sync/activities") return Response.json({ all: new Date().toISOString() }, { headers });
    if (url.pathname === "/sync/watched") {
      const films = simkl().flatMap((entry) => entry.body.movies || []);
      return Response.json(body.map(({ ids }) => ({ ids, result: true, list: "completed", last_watched_at: films.find((entry) => entry.ids.tmdb === ids.tmdb)?.watched_at ?? null })), { headers });
    }
    if (method !== "POST") return Response.json({}, { headers });
    sent.push({ kind: "simkl", path: url.pathname, body });
    return Response.json({ added: { movies: body.movies?.length || 0, shows: 0, episodes: body.shows?.length || 0 }, not_found: { movies: [], shows: [], episodes: [] } }, { status: 201, headers });
  }
  if (url.hostname === "jellyfin.test") {
    const mark = url.pathname.match(/PlayedItems\/(\w+)/);
    if (mark && method !== "GET") { sent.push({ kind: "jellyfin", id: mark[1], method, at: url.searchParams.get("datePlayed") }); return reply({ Played: true }); }
    if (method !== "GET") { sent.push({ kind: "other", path: url.pathname }); return reply(null, 204); }
    const one = url.pathname.match(/\/Items\/(\w+)$/);
    if (one) return reply(library().find((entry) => entry.Id === one[1]) || {});
    const type = url.searchParams.get("IncludeItemTypes") || url.searchParams.get("includeItemTypes") || "";
    if (/VirtualFolders|Views/.test(url.pathname)) return reply({ Items: [{ Id: "lib", Name: "All" }] });
    if (/Episodes/.test(url.pathname)) return reply({ Items: library().filter((entry) => entry.Type === "Episode") });
    if (type.includes("Series") && !type.includes("Episode")) return reply({ Items: [{ Id: "s", Type: "Series", Name: SHOW.title, ProviderIds: { Tmdb: SHOW.tmdbId } }], TotalRecordCount: 1 });
    const found = library().filter((entry) => !type || type.includes(entry.Type));
    return reply({ Items: found, TotalRecordCount: found.length });
  }
  if (process.env.SHOW_REQUESTS) console.log("other", method, url.href);
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
};
test.after(() => { globalThis.fetch = realFetch; db.close(); });
test.beforeEach(async () => { await reset(); simklTransport.resetForTests(); db.prepare("DELETE FROM settings WHERE id LIKE 'simkl-batch-budget:%'").run(); sent = []; traktPlays = []; loseTraktAnswer = false; connectTrackers(); });

const loops = createLoopStore();
async function sweep(times = 1, targets = config) {
  for (let turn = 0; turn < times; turn += 1) {
    db.prepare("UPDATE watch_history SET sync_next_retry_at = 0").run();
    db.prepare("UPDATE tracker_write_intents SET due_at = 1 WHERE status IN ('pending','retry','uncertain')").run();
    await repo.invalidateHistoryDerivedCaches("test");
    await syncPendingManualDispatches(targets, loops, process.env.SHOW_REQUESTS ? console.log : () => {});
  }
}
const session = (minutes) => ({ sessionMs: minutes * MINUTE });
const recent = () => Date.now() - 2 * DAY;

test("a watch from two days ago goes to the server and both trackers once; one from four days ago stays in Plekt", async () => {
  const companion = browser();
  const [now, older] = [recent(), Date.now() - 4 * DAY];
  companion.upload([film("arrival", now), film("heat", older)]);
  await record();
  assert.deepEqual(sent, [], "saving sends nothing itself");
  assert.deepEqual(history().map((row) => [row.title, row.source]), [["Heat", "companion_history"], ["Arrival", "companion"]]);
  await sweep(3);
  assert.deepEqual(played(), ["m10"]);
  assert.deepEqual(trakt(), [{ kind: "trakt", plays: [{ id: "10", at: iso(now) }] }]);
  assert.equal(simkl().length, 1);
  assert.ok(!JSON.stringify(simkl()).includes("Heat"));
});

async function call(handler, { method = "POST", body = {}, query = {} } = {}) {
  const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
  const out = { status: 200 };
  const res = { set statusCode(value) { out.status = value; }, status(value) { out.status = value; return res; }, set() { return res; }, setHeader() {}, clearCookie() { return res; }, end() {}, send(text) { out.body = text ? JSON.parse(text) : null; return res; } };
  await handler({ method, body, query, headers, get: (name) => headers[name.toLowerCase()] || "", ip: "127.0.0.1", socket: {} }, res);
  assert.ok(out.status < 300, JSON.stringify(out));
  return out.body;
}
const settled = settledDispatchTelemetry("trakt_import", "Imported.", { targetDetail: "Imported", action: "watched" });
const oldWatch = (extra) => repo.insertWatchRecord({ source: "trakt_import", sync_action: "watched", watched_at: iso(Date.now() - 200 * DAY), sync_dispatch_telemetry: settled.text, sync_dispatch_json: settled.json, ...extra });
const oldFilm = () => oldWatch({ title: "Arrival", media_type: "movie", tmdb_id: "10", imdb_id: "tt10" });
const oldEpisode = (number) => oldWatch({ title: `The Boys - S01E0${number}`, show_title: "The Boys", media_type: "episode", season: 1, episode: number, tmdb_id: "900", tvdb_id: "9000", imdb_id: "tt900" });

test("a film repeat and an episode repeat reach Trakt once and never Simkl, also after a crash straight after saving", async () => {
  await oldFilm();
  await oldEpisode(2);
  const at = recent();
  browser().upload([film("arrival", at, session(116)), episode(2, at + 3 * HOUR, session(60))]);
  await record();
  assert.deepEqual(statuses(), ["recorded", "recorded"]);
  // The save is all that has happened, which is what a crash leaves behind.
  const waiting = intents();
  assert.deepEqual(waiting.map((intent) => [intent.provider, intent.status]).sort(), [["simkl", "cancelled"], ["simkl", "cancelled"], ["trakt", "pending"], ["trakt", "pending"]]);
  assert.ok(waiting.filter(({ provider }) => provider === "trakt").every((intent) => JSON.parse(intent.media_json)[REWATCH_INTENT_MARKER]));
  await sweep(4);
  assert.equal(simkl().length, 0);
  assert.ok(trakt().every((entry) => entry.plays), "nothing is removed from Trakt");
  assert.deepEqual(traktPlays.map((play) => play.at).sort(), [iso(at), iso(at + 3 * HOUR)]);
  assert.deepEqual(played().sort(), ["e2", "m10"]);
  // The repeat clean-up counts them as real plays (Decision 78).
  for (const mediaType of ["movie", "episode"]) {
    const scan = await call(handleDuplicateWatchScan, { method: "GET", query: { mediaType } });
    assert.deepEqual([scan.removable, scan.protected], [0, 1], mediaType);
  }
});

test("a lost Trakt answer does not add a second play", async () => {
  await oldFilm();
  browser().upload([film("arrival", recent(), session(116)), film("heat", recent() - HOUR)]);
  await record();
  loseTraktAnswer = true;
  await sweep(5);
  assert.deepEqual(traktPlays.map((play) => play.id).sort(), ["10", "11"]);
});

test("a play older than a later watch goes to Trakt, and the servers keep the later date", async () => {
  await oldWatch({ title: "Arrival", media_type: "movie", tmdb_id: "10", imdb_id: "tt10", watched_at: iso(Date.now() - HOUR) });
  browser().upload(film("arrival", recent(), session(116)));
  await record();
  await sweep(2);
  assert.deepEqual([statuses(), played(), traktPlays.length], [["recorded"], [], 1]);
});

test("the server's own report of a sent watch is recognised", async () => {
  browser().upload(film("arrival", recent()));
  await record();
  await sweep();
  assert.deepEqual(played(), ["m10"]);
  const echo = { type: "movie", title: "Arrival", ids: { tmdb: "10" }, itemId: "m10", playedFlagOnly: true, source: "jellyfin", watched_at: iso(Date.now()) };
  assert.equal(await isRecentOutboundPlayedFlagEcho(echo, "jellyfin", loops), true);
});

test("a 3,000 item first sync sends nothing and leaves the watchlist alone; servers learn from the library check", async () => {
  db.prepare("INSERT INTO personal_watchlist (media_key, media_type, title, tmdb_id, created_at, updated_at) VALUES ('movie:tmdb:10', 'movie', 'Arrival', '10', 1, 1)").run();
  const watchlist = () => ["personal_watchlist", "personal_watchlist_mutations"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = watchlist();
  const companion = browser({ mode: "importing", cutoff: Date.now() });
  const start = Date.UTC(2020, 0, 2);
  for (let index = 0; index < 2998; index += 1) FILMS[`f${index}`] = [String(5000 + index), `Made Up ${index}`, 100];
  try {
    const all = [film("arrival", Date.now() - HOUR), episode(1, start), ...Array.from({ length: 2998 }, (_, index) => film(`f${index}`, start + index * HOUR))];
    for (let from = 0; from < all.length; from += 500) companion.upload(all.slice(from, from + 500));
    companion.finish();
    await record();
    assert.deepEqual([...new Set(statuses())], ["recorded"]);
    assert.equal(history("source = 'companion_history'").length, 3000);
    await sweep(3);
    assert.deepEqual(sent, []);
    assert.deepEqual([intents().length, watchlist()], [0, before]);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sync_history").get().count, 0);
  } finally { for (const key of Object.keys(FILMS)) if (/^f\d/.test(key)) delete FILMS[key]; }

  // The scheduled library check, and a title added to the server later, use the same step.
  await reconcileAvailableWatchedItems(config, { loopStore: loops });
  await sweep(2);
  assert.deepEqual(played().sort(), ["e1", "m10"]);
  assert.equal(sent.find(({ id }) => id === "e1").at, iso(start), "the original date");
  assert.deepEqual([trakt(), simkl(), intents()], [[], [], []]);
});

test("an episode at 40% in the first sync and 96% afterwards is saved and never reaches a tracker", async () => {
  const companion = browser({ mode: "importing", cutoff: Date.now() - 2 * DAY });
  companion.upload(episode(3, Date.now() - 3 * DAY, { progress: 40 }));
  companion.finish();
  companion.upload(episode(3, Date.now() - 36 * HOUR, { progress: 96 }));
  await record();
  await sweep(2);
  assert.deepEqual([statuses(), history().map((row) => row.source), sent], [["below_threshold", "recorded"], ["companion_history"], []]);

  companion.upload(episode(3, Date.now() - HOUR, { progress: 98, sessionMs: HOUR }));
  await record();
  assert.deepEqual(statuses(), ["below_threshold", "recorded", "recorded"]);
  assert.deepEqual(history().map((row) => row.source), ["companion_history", "companion"]);
});

test("a first sync completes nothing in an active rewatch; a current play completes its episode", async () => {
  for (const number of [1, 2]) await oldEpisode(number);
  const { run } = rewatch.createRewatchRun({
    requestId: crypto.randomUUID(), scope: "show", now: Date.now() - 5 * DAY,
    show: { key: "show:tmdb:900", title: "The Boys", titleKey: "the boys", ids: { tmdb: "900", tvdb: "9000", imdb: "tt900" } },
    episodes: [1, 2].map((number) => ({ key: `ep:1:${number}`, title: `The Boys - S01E0${number}`, season: 1, episode: number, ids: { tmdb: "900" } })),
    targets: [1, 2].map((number) => ({ episodeKey: `ep:1:${number}`, provider: "jellyfin", connectionId: "jf", itemId: `e${number}` })),
  });
  for (const target of db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ?").all(run.id)) rewatch.recordTargetBaseline(target.id, { generation: target.generation, watched: true });
  const snapshot = () => ["rewatch_runs", "rewatch_episodes", "rewatch_targets"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  const companion = browser({ mode: "importing", cutoff: Date.now() });
  companion.upload([episode(1, Date.now() - 2 * DAY, session(60)), episode(2, Date.now() - 2 * DAY + 2 * HOUR, session(60))]);
  await record();
  await sweep();
  assert.deepEqual([statuses(), snapshot(), sent], [["ignored watched", "ignored watched"], before, []], "Stop still has everything it restores");

  browser({ service: "primevideo", profileId: "P2" }).upload(episode(1, Date.now() - HOUR));
  await record();
  assert.deepEqual(db.prepare("SELECT season, episode, status FROM rewatch_episodes ORDER BY episode").all().map((row) => row.status), ["completed", "pending"]);
});

test("a history wipe cancels unsent writes, and a restore cancels them and sends no older watch to Trakt", async () => {
  const at = recent();
  const companion = browser();
  companion.upload(film("arrival", at));
  await record();
  assert.equal(intents().filter(({ status }) => status === "pending").length, 2);
  await call(handleWipeData, { body: { scope: "history", confirm: "DELETE" } });
  await sweep(2);
  assert.deepEqual([intents().filter(({ status }) => status === "pending"), sent], [[], []]);

  // A title with both kinds of watch, and one with only an older watch.
  await reset();
  connectTrackers();
  browser().upload([film("arrival", Date.now() - 20 * DAY), film("arrival", at, session(116)), film("heat", Date.now() - 20 * DAY)]);
  await record();
  assert.deepEqual(history().map((row) => row.source).sort(), ["companion", "companion_history", "companion_history"]);
  const backup = await createWatchHistoryBackup({ reason: "manual" });
  await call(handleWatchBackups, { body: { action: "restore", filename: backup.name, clearMode: "wipe" } });
  for (let wait = 0; wait < 400 && (await loadRuntimeState()).restoreSyncActive; wait += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(history().length, 3);
  await sweep(3);
  assert.deepEqual(traktPlays, [{ id: "10", at: iso(at) }], "only the current watch, once");
  assert.ok(trakt().every((entry) => entry.plays), "nothing is removed");
  assert.ok(!JSON.stringify(simkl()).includes('"11"'));
});

test("one backup is made just before the first watch of a first sync, reused, and only five are kept", async (t) => {
  const backups = () => fs.readdirSync(dataDir, { recursive: true }).filter((name) => String(name).endsWith(".safety"));
  const before = backups().length;
  const companion = browser({ mode: "importing", profileId: "empty", cutoff: Date.now() });
  companion.finish();
  await record();
  assert.equal(backups().length, before, "an empty import makes none");

  const error = t.mock.method(console, "error", () => {});
  const failing = browser({ mode: "importing", profileId: "B", cutoff: Date.now() });
  failing.upload([film("arrival", Date.now() - 90 * DAY), film("heat", Date.now() - 80 * DAY)]);
  browser({ service: "primevideo", profileId: "C" }).upload(episode(4, recent()));
  const result = await record({ createBackup: async () => { throw new Error("disk full"); } });
  assert.deepEqual([result.success, statuses()], [false, ["matched", "matched", "recorded"]], "the first sync waits, a current watch does not");
  error.mock.restore();
  await record({ clock: () => Date.now() + 6 * MINUTE });
  assert.deepEqual([statuses(), backups().length], [["recorded", "recorded", "recorded"], before + 1]);
  assert.equal(history("title = 'Heat'").length, 1);

  for (let index = 0; index < 6; index += 1) {
    const next = browser({ mode: "importing", profileId: `D${index}`, cutoff: Date.now() });
    next.upload(film("arrival", Date.UTC(2021, index, 1), session(116)));
    next.finish();
    await record({ clock: () => Date.now() + 6 * MINUTE });
  }
  // The first sync that is still running keeps its own, and the others are the newest five.
  const { backup_name: inUse } = db.prepare("SELECT backup_name FROM companion_first_syncs WHERE state = 'importing'").get();
  assert.ok(backups().some((name) => name.includes(inUse)));
  assert.ok(backups().length <= 6, `${backups().length} kept`);
});
