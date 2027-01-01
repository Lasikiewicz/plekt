import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-up-next-mirror-finished-");
const { db, bumpDataVersion, getDataVersion, getUpNextVersion } = await import("../server/src/db.js");
const { loadMediaConfig, loadRuntimeState, saveMediaConfig, saveProviderLibraryMonitoring, setRuntimeState } = await import("../server/src/utils/configStore.js");
const progress = await import("../server/src/utils/showProgressCache.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { finishedMirrorShows, finishedMirrorShowsMark, upNextMirrorDestination } = await import("../server/src/utils/upNextMirror.js");
const { completeUpNextProviderFeed, getUpNextFeedSourceVersion, startUpNextProviderFeed } = await import("../server/src/utils/upNextRepository.js");
const { pushCurrentUpNextQueue, recordManualUpNextSyncResult, runAutomaticUpNextSync } = await import("../server/src/utils/upNextAutoSync.js");

const SHOW = "800";
const realFetch = globalThis.fetch;
const quiet = { log: console.log, error: console.error };
console.log = () => {};
console.error = () => {};
test.after(async () => {
  await progress.flushShowProgressUpdates();
  globalThis.fetch = realFetch;
  Object.assign(console, quiet);
});

// The lookup of the show waits here until a test lets it go. Before every run Emby shows the show's last episode again.
let lookup = null;
let embyDown = false;
let shown = true;
let hidden = 0;
const embyItem = {
  Id: "emby-finale", Type: "Episode", Name: "E2", SeriesId: "emby-show", SeriesName: "Show 800", ParentIndexNumber: 1, IndexNumber: 2,
  SeriesProviderIds: { Tmdb: SHOW }, ProviderIds: { Tvdb: "80002" }, show_ids: { tmdb: SHOW },
  UserData: { Played: false, PlaybackPositionTicks: 0, LastPlayedDate: "2026-01-01T00:00:00.000Z" },
};
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  if (url.hostname === "emby.test") {
    if (url.pathname.includes("/Shows/NextUp")) return embyDown ? new Response("down", { status: 503 }) : Response.json({ Items: [] });
    if (url.pathname.includes("/Items/Resume") || url.searchParams.get("Filters") === "IsResumable") return Response.json({ Items: shown ? [embyItem] : [] });
    if (url.pathname.includes("/Ancestors")) return Response.json([{ Id: "lib", Type: "CollectionFolder" }]);
    if (url.pathname.includes("/HideFromResume")) { hidden += 1; shown = false; return new Response(null, { status: 204 }); }
    if (url.pathname.includes("/Items/emby-show")) return Response.json({ Id: "emby-show", Type: "Series", Name: "Show 800", ProviderIds: { Tmdb: SHOW } });
    return Response.json({ Items: [] });
  }
  if (!url.pathname.includes(`/tv/${SHOW}/external_ids`)) return new Response("{}", { status: 404 });
  await new Promise((resolve) => { lookup = resolve; });
  return Response.json({ tvdb_id: 801 });
};
async function until(condition, label) {
  for (let tries = 0; !condition(); tries += 1) {
    assert.ok(tries < 1000, label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const SYNOPSIS_VERSION = Number(fs.readFileSync(new URL("../server/src/utils/tmdbGateway.js", import.meta.url), "utf8").match(/const TV_SYNOPSIS_LANGUAGE_VERSION = (\d+)/)[1]);
async function answer(total) {
  await until(() => lookup, "the lookup never started");
  const now = Date.now();
  const details = { id: Number(SHOW), name: "Show 800", status: "Ended", number_of_episodes: total, external_ids: { tvdb_id: 801 }, tv_synopsis_language_version: SYNOPSIS_VERSION, tv_synopsis_language_checked_at_ms: now };
  db.prepare("INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, tvdb_id, media_type, title, details, status, schema_version, updated_at_ms) VALUES (?, ?, '801', 'tv', ?, ?, 'Ended', 999, ?)")
    .run(`tv_${SHOW}`, SHOW, details.name, JSON.stringify(details), now);
  lookup();
  lookup = null;
  await progress.flushShowProgressUpdates();
}
function forgetDetails() {
  db.prepare("DELETE FROM tmdb_metadata_cache WHERE id = ?").run(`tv_${SHOW}`);
  progress.getCachedShowProgress(`show-${SHOW}`).total_checked_at = 1;
}
const watch = (episode) => repo.insertWatchRecord({
  title: `Show 800 - S01E0${episode}`, show_title: "Show 800", media_type: "episode", season: 1, episode, tmdb_id: SHOW,
  watched_at: `2026-01-0${episode}T10:00:00.000Z`, source: "manual", sync_action: "watched",
}, { prefetch: false });
const isFinished = async () => (await finishedMirrorShows()).some((show) => String(show.show_tmdb_id) === SHOW);

// The queue never changes in these tests: every run is served this one saved queue as current.
function keepQueue() {
  fs.writeFileSync(path.join(dataDir, "up-next-cache.json"), JSON.stringify({
    version: 9, builtAt: Date.now(), sourceVersion: getUpNextFeedSourceVersion(), historyVersion: getDataVersion(), upNextVersion: getUpNextVersion(),
    items: [{ id: "movie:same", media_key: "movie:same", media_type: "movie", title: "Same", poster_url: "/posters/same.jpg", provider_items: {} }],
    sourceStatus: [],
  }));
}
// Emby has shown the episode for an hour, so Mirror may hide it.
function seenForAnHour() {
  shown = true;
  const now = Date.now() - 60 * 60_000;
  for (const [kind, items] of [["resume", []], ["resume", [embyItem]], ["next_up", []]]) {
    completeUpNextProviderFeed("emby", kind, startUpNextProviderFeed("emby", kind, { now }), items, { now, triggerAutoSync: false });
  }
}
async function run() {
  if (!embyDown) seenForAnHour();
  keepQueue();
  const result = await runAutomaticUpNextSync();
  return { status: result.status, finished: (result.summary?.mirrorHides || []).filter((hide) => hide.reason === "Finished").length };
}
async function useMirror(on) {
  await saveMediaConfig({ tmdb: { apiKey: "stub" }, emby: { baseUrl: "http://emby.test", apiKey: "k", userId: "u", serverId: "finished-emby" }, upNextSync: { enabled: true, mirror: { emby: on } } });
  saveProviderLibraryMonitoring("emby", { serverId: "finished-emby", selectedIds: ["lib"] });
  await setRuntimeState({
    "upNextMirrorApproved:emby": on ? upNextMirrorDestination(await loadMediaConfig(), "emby") : null,
    upNextAutoSyncFingerprint: null, upNextAutoSyncRetry: null, upNextAutoSyncUnsettled: null,
  });
}
const remembered = async () => (await loadRuntimeState()).upNextAutoSyncFingerprint;
const UNCHANGED = { status: "unchanged", finished: 0 };

test("a finale whose total arrives after the push is still hidden, and a reopened show is pushed once", async () => {
  await useMirror(true);
  const first = watch(1);
  await answer(2);
  await first;
  forgetDetails();
  await watch(2);
  assert.equal(await isFinished(), false, "the total is still being looked up");
  assert.deepEqual(await run(), { status: "succeeded", finished: 0 });
  assert.deepEqual(await run(), UNCHANGED);

  await answer(2);
  assert.equal(await isFinished(), true);
  assert.deepEqual(await run(), { status: "succeeded", finished: 1 });
  assert.equal(hidden, 1, "Emby was asked to hide the episode");
  for (let again = 0; again < 3; again += 1) {
    bumpDataVersion("something else changed");
    assert.deepEqual(await run(), UNCHANGED);
  }

  // A new season: the same queue, and the show is not finished any more.
  forgetDetails();
  await watch(1);
  await answer(9);
  assert.equal(await isFinished(), false);
  assert.deepEqual(await run(), { status: "succeeded", finished: 0 });
  assert.deepEqual(await run(), UNCHANGED);
});

test("after the update a Mirror user gets one extra push at most", async () => {
  await useMirror(true);
  await run();
  const old = JSON.parse(await remembered()).slice(0, 5);
  await setRuntimeState({ upNextAutoSyncFingerprint: JSON.stringify(old) });
  assert.equal((await run()).status, "succeeded");
  assert.deepEqual(await run(), UNCHANGED);
});

test("a total that arrives during a manual push is not remembered as pushed", async () => {
  await useMirror(true);
  forgetDetails();
  await watch(1);
  await answer(3);
  forgetDetails();
  await watch(3);
  assert.equal(await isFinished(), false);
  seenForAnHour();
  keepQueue();
  const config = await loadMediaConfig();
  const pushed = await pushCurrentUpNextQueue(config);
  await answer(3);
  assert.equal(await isFinished(), true);
  await recordManualUpNextSyncResult(config, pushed.items, pushed.summary, pushed.finished);
  assert.deepEqual(await run(), { status: "succeeded", finished: 1 });
  assert.deepEqual(await run(), UNCHANGED);
});

test("a failed push to a Mirror server waits and retries as before", async () => {
  await useMirror(true);
  embyDown = true;
  assert.equal((await run()).status, "partial");
  const { upNextAutoSyncRetry: retry } = await loadRuntimeState();
  assert.equal(retry.attempt, 1);
  assert.equal((await run()).status, "retry_pending");
  await setRuntimeState({ upNextAutoSyncRetry: { ...retry, dueAt: 0 } });
  assert.equal((await run()).status, "partial");
  assert.equal((await loadRuntimeState()).upNextAutoSyncRetry.attempt, 2, "the same retry went on");
  embyDown = false;
  await setRuntimeState({ upNextAutoSyncRetry: { ...retry, dueAt: 0 }, upNextAutoSyncUnsettled: null });
  assert.deepEqual(await run(), { status: "succeeded", finished: 1 });
  assert.deepEqual(await run(), UNCHANGED);
});

test("without a Plex or Emby Mirror a finished show causes no push and the remembered value keeps its old form", async () => {
  await useMirror(false);
  assert.equal((await run()).status, "succeeded");
  assert.equal(JSON.parse(await remembered()).length, 5);
  const before = await isFinished();
  forgetDetails();
  await watch(1);
  await answer(before ? 9 : 3);
  assert.equal(await isFinished(), !before);
  assert.deepEqual(await run(), UNCHANGED);
  assert.equal(await finishedMirrorShowsMark({ plex: false, emby: false, jellyfin: true }), "");
  assert.equal(await finishedMirrorShowsMark({ plex: true }), await finishedMirrorShowsMark({ emby: true }));
});
