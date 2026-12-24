import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { createWorld, mediaServer, traktAccount } from "./setupScenarioWorld.js";

// What scheduled sync may do around setup (docs/onboarding.md), through the real scheduler and dispatcher against
// fake servers: nothing for watched titles before Continue, no older watches for a server or tracker left out of the
// first sync, no watches from before Continue under Start fresh, and no item id of one server used on another.
makeTempDataDir("plekt-scheduled-setup-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { saveMediaConfig, loadMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const { saveOnboardingState, getOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { migrationReview } = await import("../server/src/utils/migrationReview.js");
const { armInitialSync } = await import("../server/src/utils/initialOutwardSync.js");
const { patchInitialSync, readInitialSyncHeader } = await import("../server/src/utils/initialSyncStore.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { pollConnectedTrackers } = await import("../server/src/utils/trackerSync.js");
const { dispatchTrackerWatchState } = await import("../server/src/utils/trackerDispatcher.js");
const { countPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { syncRecentlyWatchedFromPlex } = await import("../server/src/utils/recentWatchImport.js");
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { runAutomaticUpNextSync } = await import("../server/src/utils/upNextAutoSync.js");

const show = (title, tvdb) => ({ key: title, title, ids: { Tvdb: String(tvdb), Tmdb: String(tvdb + 1000) } });
const episode = (of, id) => ({ key: of.title, type: "episode", title: `${of.title} S01E01`, episodeTitle: "Dawn", season: 1, episode: 1, library: "shows", ids: { Tvdb: String(id) }, show: of, premiere: "2010-02-05T00:00:00.000Z" });
const ALPHA = episode(show("Alpha", 7001), 90001);
const BETA = episode(show("Beta", 7002), 90002);
const TITLES = [ALPHA, BETA];
const TABLES = ["watch_history", "playstate", "settings", "initial_sync_items", "media_connections", "tracker_connections", "tracker_item_state", "tracker_write_intents", "manual_watch_reviews", "loop_keys"];
const silent = () => {};

// `order` maps an item number to a title: item 1 is Alpha on one server and Beta on another.
const server = (id, order) => mediaServer({ id, provider: id[0] === "e" ? "emby" : "jellyfin", titles: TITLES,
  nativeIds: (key) => (key.startsWith("show:") ? `${order.indexOf(key.slice(5)) + 11}` : `${order.indexOf(key) + 1}`) });

async function setUp(t, servers) {
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  db.pragma("foreign_keys=OFF");
  for (const table of TABLES) if (present.has(table)) db.exec(`DELETE FROM "${table}"`);
  db.pragma("foreign_keys=ON");
  bumpDataVersion();
  const world = createWorld({ titles: TITLES });
  t.after(() => world.restore());
  world.servers.push(...servers);
  for (const { id, provider, host } of servers) {
    const device = connections.getOrCreateAuthDevice(provider);
    connections.saveMediaConnection({ id, provider, baseUrl: `http://${host}`, serverId: `srv-${id}`, serverName: id, authDeviceId: device.id, remoteUserId: "u", remoteUsername: "me", authKind: `${provider}_user`, credential: "k", serverOwned: true });
  }
  await saveMediaConfig({ connections: Object.fromEntries(servers.map(({ id, provider }) => [id, { provider, sync: { preset: "bidirectional" } }])) });
  for (const { id } of servers) await saveProviderLibraryMonitoring(id, { selectedIds: ["shows"], libraries: [{ id: "shows", name: "shows" }] });
  return world;
}
async function watchedInPlekt(title, watchedAt = "2020-01-01T20:00:00.000Z") {
  const media = { type: "episode", title: `${title.show.title} - S01E01`, showTitle: title.show.title, season: 1, episode: 1, ids: { tvdb: title.show.ids.Tvdb, tmdb: title.show.ids.Tmdb }, source: "manual", isValid: true, watched_at: watchedAt };
  await insertWatchRecord({ ...mediaToWatchRecord(media, "manual"), sync_dispatch_telemetry: "Origin: manual\nDispatch status: settled\nDetails: test" });
  await upsertPlaystateForMedia(media, "watched", watchedAt);
}
const inSetup = () => saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true, currentStep: "imports" });
const tick = (options = { forceCatchup: true }) => runScheduledSync(silent, options);
const marked = (world) => world.writes.map((write) => `${write.target}:${write.title.key}`).sort();
const history = () => db.prepare("SELECT show_title FROM watch_history WHERE sync_action='watched' ORDER BY show_title").all().map((row) => row.show_title);
// Presses Continue, then ends the first sync without running it.
async function finishFirstSync(excluded) {
  const { revision } = migrationReview(await loadMediaConfig());
  const job = await armInitialSync({ launch: false, revision, excluded, requireReview: true });
  patchInitialSync(job.id, (current) => ({ status: "completed", destinations: current.destinations.map((entry) => ({ ...entry, status: "completed" })) }));
}

test("before Continue scheduled sync neither imports watched titles nor repairs servers, and catches up afterwards", async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  inSetup();
  await watchedInPlekt(ALPHA);
  world.server("e1").watch("Beta", "2024-05-01T20:00:00.000Z");
  const result = await tick({});
  assert.equal(result.skipped, undefined, "the rest of scheduled sync still runs");
  assert.deepEqual([marked(world), history()], [[], ["Alpha"]]);
  // Continue: the very next check, without waiting for the 15 minute interval, picks up what was postponed.
  await finishFirstSync([]);
  await tick({});
  assert.deepEqual(history(), ["Alpha", "Beta"]);
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha", "j1:Alpha", "j1:Beta"]);
});

test("before Continue Up Next sends nothing; the first check afterwards asks for the postponed push", async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  const queued = () => db.prepare("SELECT COUNT(*) AS n FROM background_jobs WHERE type='up_next_sync'").get().n;
  inSetup();
  await tick({});
  db.prepare("DELETE FROM background_jobs").run();
  await tick({});
  assert.equal(queued(), 0);
  assert.deepEqual(await runAutomaticUpNextSync(), { status: "skipped", reason: "setup" });
  assert.deepEqual(marked(world), []);
  await finishFirstSync([]);
  await tick({});
  assert.equal(queued(), 1);
  assert.notEqual((await runAutomaticUpNextSync()).reason, "setup");
});

test("setup closed without a first sync, or an install that never had one, keeps imports and repairs", async (t) => {
  for (const state of [{ runState: "completed", initialSyncEligible: true }, { runState: "not_started", initialSyncEligible: false }]) {
    const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
    // Ticked off in a setup that never got as far as Continue: that choice was about a first sync that did not happen.
    saveOnboardingState({ accountClaimed: true, ...state, acknowledgements: { ...getOnboardingState().acknowledgements, migration: { excluded: ["server:j1"] } } });
    await watchedInPlekt(ALPHA);
    world.server("e1").watch("Beta", "2024-05-01T20:00:00.000Z");
    await tick();
    assert.deepEqual([...new Set(marked(world))], ["e1:Alpha", "j1:Alpha", "j1:Beta"]);
    world.restore();
  }
});

for (const leftOut of ["e1", "e2"]) test(`${leftOut}, left out of the first sync, gets no older watches; the other server of its kind still does`, async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("e2", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  inSetup();
  await watchedInPlekt(ALPHA);
  await finishFirstSync([`server:${leftOut}`]);
  await tick();
  const other = leftOut === "e1" ? "e2" : "e1";
  assert.deepEqual([...new Set(marked(world))], [`${other}:Alpha`, "j1:Alpha"].sort());
  // A new watch goes to it as usual.
  world.writes.length = 0;
  world.server("j1").watch("Beta", new Date(Date.now() + 1000).toISOString());
  await tick();
  assert.ok(marked(world).includes(`${leftOut}:Beta`), marked(world).join());
  assert.ok(!marked(world).includes(`${leftOut}:Alpha`), marked(world).join());
});

test("an older watch that scheduled sync only finds later also stays out of a server left out", async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("e2", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  inSetup();
  await finishFirstSync(["server:e2"]);
  world.server("j1").watch("Alpha", "2024-05-01T20:00:00.000Z");
  await tick();
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha"]);
  // A restart before the first send finished: the retry keeps to the same servers.
  assert.equal(db.prepare("UPDATE watch_history SET sync_dispatch_telemetry='Origin: jellyfin\nLoop-check: Passed\nDispatch status: pending', sync_dispatch_json=NULL").run().changes, 1);
  bumpDataVersion();
  await tick();
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha"]);
});

test("a server left out on the Initial sync page is left out too, and one taken back in is not", async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  inSetup();
  await watchedInPlekt(ALPHA);
  await finishFirstSync([]);
  const leaveOut = (value) => patchInitialSync(readInitialSyncHeader().id, (job) => ({ destinations: job.destinations.map((entry) => (entry.connectionId === "j1" ? { ...entry, leftOut: value } : entry)) }));
  leaveOut(true);
  await tick();
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha"]);
  leaveOut(false);
  await tick();
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha", "j1:Alpha"]);
});

for (const [first, second] of [["e1", "e2"], ["j1", "j2"]]) test(`the repair of ${first} and ${second} never uses an item id of one on the other`, async (t) => {
  const world = await setUp(t, [server(first, ["Alpha", "Beta"]), server(second, ["Beta", "Alpha"])]);
  await watchedInPlekt(ALPHA);
  await tick();
  assert.deepEqual([...new Set(marked(world))], [`${first}:Alpha`, `${second}:Alpha`]);
});

// A Trakt account linked before Continue, with the plays it already has.
async function linkTrakt(world, plays = []) {
  world.trakt = traktAccount();
  for (const [title, watchedAt] of plays) world.trakt.add(title, watchedAt);
  trackers.saveTrackerConnection({ provider: "trakt", remoteUserId: "account-a", clientId: "client", accessToken: "test", refreshToken: "test", accessTokenExpiresAt: Date.now() + 9e8 });
  await pollConnectedTrackers({ provider: "trakt", reconcile: false, trigger: "user" });
}
const soon = () => new Date(Date.now() + 1000).toISOString();

test("a tracker left out of the first sync gets no older watch that scheduled sync finds later, retries included", async (t) => {
  const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
  await linkTrakt(world);
  inSetup();
  await finishFirstSync(["tracker:trakt"]);
  world.server("j1").watch("Alpha", "2024-05-01T20:00:00.000Z");
  await tick();
  assert.deepEqual([...new Set(marked(world))], ["e1:Alpha"]);
  assert.deepEqual(db.prepare("SELECT status,attempts FROM tracker_write_intents").all(), [{ status: "cancelled", attempts: 0 }]);
  // Stopped before the first send, or waiting for another try: the same rule applies.
  const telemetry = "Origin: jellyfin\nLoop-check: Passed\nDispatch status: pending";
  for (const status of ["pending", "retry"]) {
    db.prepare("UPDATE watch_history SET sync_dispatch_telemetry=?, sync_dispatch_json=NULL, sync_next_retry_at=0").run(telemetry);
    db.prepare("UPDATE tracker_write_intents SET status=?, due_at=0, settled_at=NULL").run(status);
    bumpDataVersion();
    await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), silent);
    assert.ok(!marked(world).includes("trakt:Alpha"), status);
  }
  // A new watch goes to it as usual.
  world.server("j1").watch("Beta", soon());
  await tick();
  assert.deepEqual(marked(world).filter((write) => write.startsWith("trakt")), ["trakt:Beta"]);
  // Asked for by name, the older one goes too.
  const row = db.prepare("SELECT * FROM watch_history WHERE show_title='Alpha'").get();
  const [sent] = await dispatchTrackerWatchState({ watchRecordId: row.id, type: "episode", title: row.title, showTitle: "Alpha", source: "jellyfin", season: 1, episode: 1, watched_at: row.watched_at, isValid: true, ids: { tvdb: row.tvdb_id, tmdb: row.tmdb_id }, syncTargets: ["trakt"] }, "watched");
  assert.equal(sent.status, "success", sent.detail);
});

test("a tracker in the first sync, or without one, still gets an older watch that scheduled sync finds", async (t) => {
  for (const started of [true, false]) {
    const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
    await linkTrakt(world);
    if (started) { inSetup(); await finishFirstSync([]); }
    else saveOnboardingState({ accountClaimed: true, runState: "completed", acknowledgements: { ...getOnboardingState().acknowledgements, migration: { excluded: ["tracker:trakt"] } } });
    world.server("j1").watch("Alpha", "2024-05-01T20:00:00.000Z");
    await tick();
    assert.deepEqual([...new Set(marked(world))], ["e1:Alpha", "trakt:Alpha"]);
    world.restore();
  }
});

const chooseGoal = (goal) => saveOnboardingState({ acknowledgements: { ...getOnboardingState().acknowledgements, migration: { goal } } });

test("under Start fresh scheduled sync leaves watches from before Continue alone and syncs newer ones", async (t) => {
  for (const goal of ["fresh", "merge"]) {
    const world = await setUp(t, [server("e1", ["Alpha", "Beta"]), server("j1", ["Alpha", "Beta"])]);
    // Trakt already has Beta: that old date must not replace the date of a new watch.
    await linkTrakt(world, [[BETA, "2019-03-01T20:00:00.000Z"]]);
    inSetup();
    chooseGoal(goal);
    world.server("j1").watch("Alpha", "2024-05-01T20:00:00.000Z");
    world.server("e1").watch("Beta", "", { appMarked: true });
    await finishFirstSync([]);
    await tick();
    if (goal === "merge") {
      assert.deepEqual([history(), countPendingManualWatchReviews()], [["Alpha"], 1], "the other goals keep today's behaviour");
      world.restore();
      continue;
    }
    assert.deepEqual([history(), marked(world), countPendingManualWatchReviews()], [[], [], 0]);
    const at = soon();
    world.server("j1").watch("Beta", at);
    await tick();
    assert.deepEqual(db.prepare("SELECT show_title title,watched_at at FROM watch_history").all(), [{ title: "Beta", at }]);
    assert.ok(marked(world).includes("e1:Beta"), marked(world).join());
    world.restore();
  }
});

test("under Start fresh a Plex watch or mark counts from its last viewed date", async (t) => {
  const world = await setUp(t, [server("j1", ["Alpha", "Beta"])]);
  inSetup();
  chooseGoal("fresh");
  await finishFirstSync([]);
  world.restore();
  const film = (title, id, seconds) => ({ type: "movie", title, ratingKey: String(id), viewCount: 1, originallyAvailableAt: "2010-01-05", Guid: [{ id: `tmdb://${id}` }], ...(seconds ? { lastViewedAt: seconds } : {}) });
  const now = Math.ceil(Date.now() / 1000) + 1;
  const old = Date.UTC(2024, 4, 1) / 1000;
  t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/status/sessions/history/all") return Response.json({ MediaContainer: { Metadata: [film("Old play", 501, old), film("New play", 502, now)] } });
    if (pathname === "/library/sections") return Response.json({ MediaContainer: { Directory: [{ key: "1", type: "movie" }] } });
    if (pathname === "/library/sections/1/all") return Response.json({ MediaContainer: { Metadata: [film("Old mark", 503, old), film("Undated mark", 504), film("New mark", 505, now)] } });
    return Response.json({}, { status: 404 });
  });
  await syncRecentlyWatchedFromPlex({ plex: { baseUrl: "http://fresh-plex.test", token: "test" } }, createLoopStore(), silent);
  assert.deepEqual(db.prepare("SELECT title FROM watch_history").all().map((row) => row.title), ["New play"]);
  assert.deepEqual(db.prepare("SELECT title FROM manual_watch_reviews").all().map((row) => row.title), ["New mark"]);
});
