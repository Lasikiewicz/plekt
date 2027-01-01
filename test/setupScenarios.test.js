import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import "./domStubs.js";
import { HOUR, createWorld, installClock, mediaServer, seededRandom, traktAccount } from "./setupScenarioWorld.js";

// Generated setups run through the real import, first sync, dispatcher and scheduler, with rules checked after every
// step. The seed is fixed; a failure prints it. Repeat one with SCENARIO_SEED=<n>, or try more with SCENARIO_COUNT=<n>.
makeTempDataDir("plekt-setup-scenarios-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
const BASE_SEED = 20261223;
const COUNT = Number(process.env.SCENARIO_COUNT) || 60;
const seeds = process.env.SCENARIO_SEED ? [Number(process.env.SCENARIO_SEED)] : Array.from({ length: COUNT }, (_, index) => BASE_SEED + index);

const clock = installClock();
const { db, bumpDataVersion } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { saveMediaConfig, loadMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const { dispatchTrackerWatchState } = await import("../server/src/utils/trackerDispatcher.js");
const { saveOnboardingState, getOnboardingState, recoverInterruptedBackgroundImports } = await import("../server/src/utils/onboardingStore.js");
const { startServerImport, startTrackerImport, resumeInterruptedTrackerImports } = await import("../server/src/utils/onboardingImportCoordinator.js");
const { startSiloSetupImport, cancelSiloSetupImport, clearSiloSetupImportsForTest } = await import("../server/src/utils/siloSetupImport.js");
const { migrationReview } = await import("../server/src/utils/migrationReview.js");
const { armInitialSync } = await import("../server/src/utils/initialOutwardSync.js");
const store = await import("../server/src/utils/initialSyncStore.js");
const { pollConnectedTrackers } = await import("../server/src/utils/trackerSync.js");
const { resetInitialSyncHeldGate } = await import("../server/src/utils/initialSyncHeldGate.js");
const { resetSeriesIdentityCache } = await import("../server/src/utils/seriesIdentity.js");
const { handleInitialSyncResend, handleInitialSyncDefer, handleInitialSyncStatus } = await import("../server/src/routes/initialSync.js");
const { handleNetflixImport } = await import("../server/src/routes/netflixImport.js");
const { prepareNetflixImport, saveNetflixPreview } = await import("../server/src/utils/netflixImport.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia, getPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { flushShowProgressUpdates } = await import("../server/src/utils/showProgressCache.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { countPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
// Pacing waits have to pass in simulated time too.
resetOutboundGovernor({ clock: () => Date.now() });
const { runScheduledSync } = await import("../server/src/scheduled.js");
const { createOnboardingSections } = await import("../public/modules/onboarding-sections.js");
const { suggestedImport } = await import("../public/modules/setup-migration.js");
const { initialSyncPageMarkup } = await import("../public/modules/initial-sync.js");

const real = { log: console.log, info: console.info, warn: console.warn, error: console.error };
for (const name of Object.keys(real)) console[name] = () => {};
test.after(() => { Object.assign(console, real); clock.restore(); });

// --- the database as a file a restart would find -------------------------------------------------------------------
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map((row) => row.name).filter((name) => !/_fts(_|$)/.test(name));
// table_info leaves generated columns out; they cannot be written back.
const columnsOf = new Map(tables.map((name) => [name, db.prepare(`PRAGMA table_info("${name}")`).all().map((column) => `"${column.name}"`)]));
const reads = new Map(tables.map((name) => [name, db.prepare(`SELECT ${columnsOf.get(name).join(",")} FROM "${name}"`)]));
const inserts = new Map(tables.map((name) => [name, db.prepare(`INSERT INTO "${name}" (${columnsOf.get(name).join(",")}) VALUES (${columnsOf.get(name).map(() => "?").join(",")})`)]));
const deletes = new Map(tables.map((name) => [name, db.prepare(`DELETE FROM "${name}"`)]));
const readTables = () => new Map(tables.map((name) => [name, reads.get(name).all()]));
function writeTables(snapshot) {
  db.pragma("foreign_keys=OFF");
  db.transaction(() => {
    for (const name of tables) {
      deletes.get(name).run();
      for (const row of snapshot.get(name)) inserts.get(name).run(...Object.values(row));
    }
  }).immediate();
  db.pragma("foreign_keys=ON");
  bumpDataVersion();
  resetInitialSyncHeldGate();
  resetSeriesIdentityCache();
}
// Remembers how each watch looked when it was first written, so a restart can land between two writes of one import.
db.exec(`CREATE TEMP TABLE first_written (id TEXT, telemetry TEXT, json TEXT);
  CREATE TEMP TRIGGER remember_first AFTER INSERT ON main.watch_history BEGIN INSERT INTO first_written VALUES (new.id, new.sync_dispatch_telemetry, new.sync_dispatch_json); END;`);
const emptyTables = readTables();

let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
async function route(handler, method, body) {
  const res = { statusCode: 200, status(code) { res.statusCode = code; return res; }, set() { return res; }, send(text) { res.payload = JSON.parse(text); return res; } };
  await handler({ method, cookies: { [COOKIE]: auth.signSession(AUTH.username, { role: "admin" }) }, headers: {}, get: () => undefined, body, resume() {}, ip: "127.0.0.1" }, res, "import");
  return { status: res.statusCode, body: res.payload };
}

// --- the titles ----------------------------------------------------------------------------------------------------
const film = (key, title, ids) => ({ key, type: "movie", title, library: "films", ids, premiere: "2010-01-05T00:00:00.000Z" });
const shows = [
  { key: "A", title: "Alpha", ids: { Tvdb: "7001", Tmdb: "8001" } },
  { key: "B", title: "Beta", ids: { Tvdb: "7002", Tmdb: "8002" } },
  { key: "C", title: "Clash", ids: { Tvdb: "7003", Tmdb: "8003" } }, // Trakt has another TMDB id for this one
];
const TITLES = [
  film("m1", "One", { Tmdb: "101", Imdb: "tt0000101" }), film("m2", "Two", { Tmdb: "102", Imdb: "tt0000102" }), film("m3", "Three", { Tmdb: "103" }),
  film("t1", "Twin", { Tmdb: "201" }), film("t2", "Twin", { Tmdb: "202" }), film("home", "Home video", {}),
  ...shows.flatMap((show, s) => [1, 2].map((n) => ({ key: `${show.key}${n}`, type: "episode", title: `${show.title} S01E0${n}`, episodeTitle: ["", "Dawn", "Dusk"][n], season: 1, episode: n,
    library: "shows", ids: { Tvdb: String(90000 + s * 10 + n) }, show, premiere: "2010-02-05T00:00:00.000Z" }))),
];
const titleOf = (key) => TITLES.find((title) => title.key === key);
const mediaOf = (title) => ({ type: title.type, title: title.show ? `${title.show.title} - S01E0${title.episode}` : title.title, ...(title.show ? { showTitle: title.show.title, season: 1, episode: title.episode } : {}),
  ids: Object.fromEntries(Object.entries(title.show ? title.show.ids : title.ids).map(([key, value]) => [key.toLowerCase(), value])), source: "manual", isValid: true });
const settledTelemetry = "Origin: manual\nDispatch status: settled\nDetails: scenario";

class Scenario {
  constructor(seed) {
    this.seed = seed;
    this.rnd = seededRandom(seed);
    this.steps = [];
    this.broken = [];
    this.unwatched = new Set();
    this.newWatches = new Set(); // watched after the first sync: these go to every server as usual
    this.real = new Map();
    this.phase = "setup";
    this.actor = "";
    this.approved = new Map();
    this.leftOut = new Set();
  }

  fail(rule, detail) { this.broken.push(`rule ${rule}: ${detail}`); }

  async build() {
    const { rnd } = this;
    writeTables(emptyTables);
    db.exec("DELETE FROM first_written");
    clearSiloSetupImportsForTest();
    clock.clear();
    this.world = createWorld({ titles: TITLES });
    this.world.onWrite = (write) => this.onWrite(write);
    this.goal = rnd.chance(0.12) ? "fresh" : "merge";
    this.policy = rnd.pick(["hold", "hold", "release_date", "neighbour_episode"]);
    const chosen = rnd.pick([["e1", "j1"], ["j1", "j2"], ["e1", "e2"], ["e1", "j1", "j2"], ["e1", "e2", "j1"], ["j1"]]);
    const pool = [...TITLES.map((title) => title.key), ...shows.map((show) => `show:${show.key}`)];
    for (const id of chosen) {
      // Every server numbers its items 1, 2, 3..., so one id means different titles on different servers.
      const order = rnd.shuffle(pool);
      const titles = TITLES.filter(() => rnd.chance(0.8)).map((title) => (rnd.chance(0.1) ? { ...title, library: "other" } : title));
      const server = mediaServer({ id, provider: id[0] === "e" ? "emby" : "jellyfin", titles, nativeIds: (key) => String(order.indexOf(key) + 1), refusesDates: rnd.chance(0.3) });
      server.preset = rnd.pick(["bidirectional", "bidirectional", "bidirectional", "source_only"]);
      server.libraries = ["films", "shows"];
      server.firstSync = [];
      for (const { key } of titles) if (rnd.chance(/^C/.test(key) ? 0.7 : 0.4)) server.watch(key, rnd.pick(["real", "real", "real", "none", "early"]) === "real" ? this.realDate(key) : rnd.chance(0.5) ? "" : "2001-01-01T00:00:00.000Z");
      this.world.servers.push(server);
    }
    if (rnd.chance(0.7)) {
      this.world.trakt = traktAccount();
      for (const title of TITLES) if (title.key !== "home" && rnd.chance(title.show?.key === "C" ? 0.85 : 0.25)) this.world.trakt.add(title, this.realDate(title.key), title.show?.key === "C" ? { showIds: { trakt: 9, tvdb: 7003, tmdb: 9999 } } : {});
      trackers.saveTrackerConnection({ provider: "trakt", remoteUserId: "account-a", clientId: "client", accessToken: "test", refreshToken: "test", accessTokenExpiresAt: Date.now() + 5000 * HOUR });
    }
    this.silo = rnd.chance(0.3);
    this.skipTrakt = rnd.chance(0.5); // its history is not imported, so its different ids for Clash meet Plekt's
    for (const server of this.world.servers) this.connect(server);
    await this.saveConfig();
    saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true, currentStep: "imports", acknowledgements: { ...getOnboardingState().acknowledgements, unknownWatchDate: this.policy, migration: { goal: this.goal } } });
    // Linking a tracker checks it once (routes/trackerAuth.js), which imports nothing.
    if (this.world.trakt) await pollConnectedTrackers({ provider: "trakt", reconcile: false, trigger: "user" });
    this.steps.push(`goal ${this.goal}, unknown dates ${this.policy}, servers ${this.world.servers.map((s) => `${s.id}(${s.preset}${s.refusesDates ? ", refuses dates" : ""})`).join(" ")}${this.world.trakt ? ", trakt" : ""}${this.silo ? ", silo" : ""}`);
  }

  realDate(key) {
    const date = new Date(Date.UTC(2015 + this.rnd.int(8), this.rnd.int(12), 1 + this.rnd.int(27), 20, 30)).toISOString();
    this.real.set(key, [...(this.real.get(key) || []), date]);
    return date;
  }

  // Emby takes 20210517203000, Jellyfin an ISO date.
  // An episode may also carry the earlier Trakt date of the one before it (combined episodes, trackers/watchedDates.js).
  isRealPlay(key, date) { return [key, key.replace(/^([ABC])2$/, "$11")].flatMap((each) => this.real.get(each) || []).some((real) => [real, real.replace(/\D/g, "").slice(0, 14)].includes(date)); }

  connect(server) {
    const device = connections.getOrCreateAuthDevice(server.provider);
    connections.saveMediaConnection({ id: server.id, provider: server.provider, baseUrl: `http://${server.alias || server.host}`, serverId: `srv-${server.id}`, serverName: "Home", authDeviceId: device.id,
      remoteUserId: "u", remoteUsername: "me", authKind: `${server.provider}_user`, credential: "k", serverOwned: true });
  }

  async saveConfig() {
    await saveMediaConfig({ connections: Object.fromEntries(this.world.servers.map((server) => [server.id, { provider: server.provider, sync: { preset: server.preset } }])) });
    for (const server of this.world.servers) await saveProviderLibraryMonitoring(server.id, { selectedIds: server.libraries, libraries: server.libraries.map((id) => ({ id, name: id })) });
  }

  // --- rules checked on every write a server or tracker receives ---------------------------------------------------
  onWrite({ target, kind, watched, title, date }) {
    const what = `${title?.key || "?"} to ${target} during ${this.actor}`;
    // Trakt's remove call also replaces a play's date, so only a server is told "unwatched" by it.
    if (!watched) return kind === "server" ? this.fail(4, `an unwatch was sent: ${what}`) : undefined;
    if (this.phase === "setup") this.fail(this.goal === "fresh" ? 2 : 1, `sent before Continue: ${what}`);
    const key = kind === "tracker" ? "tracker:trakt" : `server:${target}`;
    // Scheduled sync only runs once nothing is open, so a server edited since is an ordinary server to it; a server or
    // tracker left out never is.
    const allowed = this.actor === "scheduled sync" ? !this.leftOut.has(key) : this.approved.get(key);
    if (this.phase === "sent" && !this.newWatches.has(title.key) && !allowed) this.fail(1, `sent to a destination that is left out or not confirmed: ${what}`);
    if (kind === "server") {
      const server = this.world.server(target);
      // What the first sync's last write to each title said about its date.
      if (this.actor === "first sync") server.firstSync = [...server.firstSync.filter(({ entry }) => entry.key !== title.key), { entry: title, date }];
      if (server.preset === "source_only") this.fail(1, `sent to a server that does not receive: ${what}`);
      if (!server.libraries.includes(title.library)) this.fail(1, `sent to a library that is not selected: ${what}`);
      if (this.actor === "first sync" && this.policy === "hold" && !(date ? this.isRealPlay(title.key, date) : server.refusesDates)) this.fail(8, `sent with the date "${date}", which is not a real play: ${what}`);
    }
    if (this.unwatched.has(title.key)) this.fail(4, `marked watched after a Plekt unwatch: ${what}`);
    if (!this.watchedInPlekt(title)) this.fail(3, `marked watched, but Plekt has no watch of it: ${what}`);
    if (kind === "tracker" && this.deferred?.has(title.key)) this.fail(9, `a held title was sent: ${what}`);
    this.sent = (this.sent || 0) + 1;
    return undefined;
  }

  watchedInPlekt(title) {
    return Boolean(title.show ? db.prepare("SELECT 1 FROM watch_history WHERE sync_action='watched' AND tvdb_id=? AND episode=?").get(title.show.ids.Tvdb, title.episode)
      : db.prepare("SELECT 1 FROM watch_history WHERE sync_action='watched' AND title=? AND COALESCE(tmdb_id,'')=?").get(title.title, title.ids.Tmdb || ""));
  }

  // --- rules checked after every step -------------------------------------------------------------------------------
  async check() {
    for (const row of db.prepare("SELECT title,show_title,media_type type,season,episode,tvdb_id tvdb,tmdb_id tmdb,sync_action action,watched_at at FROM watch_history").all()) {
      const known = row.type === "movie" ? TITLES.some((title) => title.title === row.title && (title.ids.Tmdb || null) === (row.tmdb || null))
        : shows.some((show) => show.title === row.show_title && show.ids.Tvdb === row.tvdb);
      if (!known) this.fail(3, `stored under the wrong title: ${JSON.stringify(row)}`);
      // Start fresh gets new activity only: watches made after Continue.
      if (this.goal === "fresh" && row.action === "watched" && !(Date.parse(row.at) >= this.continuedAt)) this.fail(2, `Start fresh imported ${row.title}, watched ${row.at}`);
    }
    if (this.goal === "fresh" && countPendingManualWatchReviews()) this.fail(2, "Start fresh sent older watches to Manual Watch review");
    for (const key of this.unwatched) if ((await getPlaystateForMedia(mediaOf(titleOf(key))))?.state === "watched") this.fail(4, `${key} is watched again in Plekt`);
    const job = store.readInitialSync();
    if (!job) return;
    const holds = store.initialSyncHoldsScheduledSync();
    const summary = store.initialSyncSummary();
    const stored = store.readInitialSyncHeader().status;
    if (stored !== summary.status || getOnboardingState().pushSync.status !== stored) this.fail(5, `stored ${stored}, shown ${summary.status}`);
    for (const d of summary.destinations) {
      const listed = summary.holds.filter((hold) => hold.destinationKey === d.key).reduce((sum, hold) => sum + hold.count, 0);
      if (!d.leftOut && listed !== d.held + d.notInLibrary) this.fail(5, `${d.key} has ${d.held + d.notInLibrary} titles not sent, but the page lists ${listed}`);
    }
    const open = summary.destinations.some((d) => d.held || d.interrupted || d.pending || d.error) || ["waiting", "planning", "running", "interrupted"].includes(stored);
    if (!open && holds) this.fail(5, `nothing is open but scheduled sync is held (${stored})`);
    if (open && !holds && !summary.deferred && this.actor !== "run") this.fail(5, `titles are open but scheduled sync runs (${stored}): ${JSON.stringify(summary.destinations)}`);
    for (const destination of job.destinations.filter((d) => d.kind === "server" && !d.leftOut)) {
      const server = this.world.server(destination.connectionId);
      for (const row of destination.items.filter((item) => item.status === "completed" && !item.detail)) {
        const item = [...server.firstSync].find(({ entry }) => entry.type === row.type && (entry.type === "movie" ? entry.title === row.title && String(entry.ids.Tmdb || "") === String(row.media.ids.tmdb || "") : entry.show.ids.Tvdb === String(row.media.ids.tvdb) && entry.episode === row.episode));
        if (item && !item.date && row.reason !== "date_not_kept") this.fail(8, `${destination.key} is said to have kept the date of ${row.title}`);
        if (item?.date && row.reason === "date_not_kept") this.fail(8, `${destination.key} kept the date of ${row.title} but is said not to have`);
      }
    }
  }

  async step(name, actor, work) {
    this.steps.push(name);
    this.actor = actor;
    const started = performance.now();
    const result = await work();
    await this.check();
    this.steps[this.steps.length - 1] += process.env.SCENARIO_VERBOSE ? ` (${Math.round(performance.now() - started)} ms)` : "";
    if (this.broken.length) throw new Error(`${this.broken.join("\n")}\nseed ${this.seed} (repeat with SCENARIO_SEED=${this.seed})\nsteps:\n  ${this.steps.join("\n  ")}`);
    return result;
  }

  // --- waiting, stopping and starting again ------------------------------------------------------------------------
  async until(done, { minutes = 40 } = {}) {
    const end = Date.now() + minutes * 60_000;
    let quietSince = performance.now();
    while (!done()) {
      if (Date.now() > end) return false;
      // Yield to real I/O without polling SQLite on every event-loop turn.
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
      if (performance.now() - quietSince < 5) continue;
      clock.advance(5000);
      quietSince = performance.now();
    }
    return true;
  }
  importing() { return Object.values(getOnboardingState().backgroundImports).flatMap((group) => Object.values(group || {})).some((entry) => entry.status === "importing" && entry.enabled !== false); }
  jobBusy() {
    const header = store.readInitialSyncHeader();
    return ["waiting", "planning", "running"].includes(header?.status)
      || (header?.destinations || []).some((d) => ["planning", "running"].includes(d.status));
  }

  // Stops the process at one request to a server: what the database holds then is what the next start finds.
  stopAfter(requests) {
    let left = requests;
    this.world.afterServer = () => { left -= 1; if (left > 0 || this.found) return; this.found = readTables(); this.world.dead = true; };
  }
  async startAgain({ betweenWrites = false } = {}) {
    await this.until(() => !this.importing() && !this.jobBusy());
    // Show totals are worked out after an import ends. Clearing the timers they wait on would
    // leave them pending for good, which a real restart cannot do, so they finish first.
    let totalsDone = false;
    flushShowProgressUpdates({ skipVersionBump: true }).finally(() => { totalsDone = true; });
    if (!await this.until(() => totalsDone)) this.fail(6, "the show totals never finished");
    await clock.sleep(5);
    clock.clear();
    const found = this.found || readTables();
    this.found = null;
    this.world.afterServer = null;
    if (betweenWrites) {
      // The last watch as it was first written, before the import wrote to it again.
      const last = db.prepare("SELECT id,telemetry,json FROM first_written ORDER BY rowid DESC LIMIT 1").get();
      const row = last && found.get("watch_history").find((entry) => entry.id === last.id);
      if (row) Object.assign(row, { sync_dispatch_telemetry: last.telemetry, sync_dispatch_json: last.json });
    }
    writeTables(found);
    this.world.dead = false;
    clearSiloSetupImportsForTest();
    const { trackers: stopped } = recoverInterruptedBackgroundImports();
    store.recoverInitialSync();
    await resumeInterruptedTrackerImports(stopped);
  }

  // --- the setup page ----------------------------------------------------------------------------------------------
  page() {
    const setup = getOnboardingState();
    const connected = this.world.servers.map((server) => ({ connectionId: server.id, provider: server.provider, serverName: "Home", tested: true, connected: true }));
    if (this.silo) connected.push({ connectionId: "s1", provider: "silo", serverName: "Silo", tested: true, connected: true });
    const wants = (key, provider) => suggestedImport(this.goal, provider || key) && !(this.skipTrakt && key === "trakt");
    const sections = createOnboardingSections({
      getStatus: () => ({ connections: connected, servers: {}, options: {}, onboarding: setup, trackers: this.world.trakt ? [{ provider: "trakt", connected: true }] : [] }),
      getBackupData: () => null, MEDIA_SERVERS: ["plex", "emby", "jellyfin", "silo"], WATCH_IMPORT_MODES: [], isPreClaimSetup: () => false, serverImportPending: wants, trackerImportPending: wants,
      watchlistSyncPending: () => false, seasonSourcePending: () => "tmdb", setupWatchImportMode: () => "require_review", setupFastLocalPacing: () => false, setupUpNextSync: () => true, setupPlexHistoricalSync: () => true,
      currentStep: () => "imports", api: async () => ({}), setMessage() {}, loadBackupSetupData: async () => {}, isNonAdminView: () => false, webhookPluginConfirmed: () => true,
    });
    return { sections, wants, silo: connected.find((entry) => entry.provider === "silo") };
  }
  async startImports() {
    const { sections, wants, silo } = this.page();
    const state = getOnboardingState().backgroundImports;
    const needs = (entry) => !entry || (entry.enabled !== false && !["importing", "complete"].includes(entry.status));
    if (this.world.trakt && wants("trakt") && needs(state.trackers.trakt?.status ? state.trackers.trakt : null)) await startTrackerImport("trakt", { reimport: true });
    for (const server of this.rnd.shuffle(this.world.servers)) if (wants(server.id, server.provider) && needs(state.servers[server.id])) await startServerImport(server.provider, { connectionId: server.id });
    if (silo && sections.siloImportNeedsStart(silo)) {
      if (this.goal === "fresh") this.fail(2, "Start fresh started a Silo import");
      await startSiloSetupImport("s1");
    }
  }
  // Rule 6: with every service answering, imports end or the page offers Retry or Skip.
  async finishImports() {
    for (let round = 0; round < 6; round += 1) {
      await this.startImports();
      if (!await this.until(() => !this.importing())) return this.fail(6, `an import is still running after 40 minutes: ${JSON.stringify(getOnboardingState().backgroundImports)}`);
      const { sections } = this.page();
      if (sections.importsSettled()) return undefined;
      // Watches with doubtful dates wait for a person; the page has to offer that review.
      if (round && Object.values(getOnboardingState().backgroundImports.servers).some((entry) => entry.counts?.review) && /data-setup-manual-watch-review=/.test(sections.renderImports())) return undefined;
      const silo = Object.values(getOnboardingState().backgroundImports.oneTime || {}).find((entry) => entry.source === "silo");
      if (silo && ["failed", "preview_required"].includes(silo.status)) {
        if (!/data-setup-silo-(retry|skip|review)/.test(sections.renderImports())) this.fail(6, "a stopped Silo import offers no action");
        cancelSiloSetupImport("s1");
      }
    }
    return this.fail(6, `Continue never unlocks: ${JSON.stringify(getOnboardingState().backgroundImports)}`);
  }

  // --- things a person does ----------------------------------------------------------------------------------------
  async unwatchInPlekt(key) {
    const media = mediaOf(titleOf(key));
    const at = new Date(Date.now()).toISOString();
    await insertWatchRecord({ ...mediaToWatchRecord({ ...media, syncAction: "unwatched", watched_at: at }, "manual"), sync_dispatch_telemetry: settledTelemetry }, { skipInvalidate: true });
    await upsertPlaystateForMedia(media, "unwatched", at);
    this.unwatched.add(key);
  }
  async importNetflix() {
    const title = titleOf("m3");
    const preview = await prepareNetflixImport("Title,Date\nThree,1/1/24", { getHistory: async () => [], search: async () => [], getSeasonLists: async () => [], getEpisodeAliases: async () => [] });
    const watchedAt = "2024-01-01T12:00:00.000Z";
    preview.reviews = [];
    const record = (entry, at) => ({ media_type: "movie", title: entry.title, tmdb_id: entry.ids.Tmdb, watched_at: at, source: "netflix_import", sync_action: "watched" });
    preview.records = [record(title, watchedAt)];
    // Dated the day it was imported, which is not a watch date Plekt believes.
    for (const key of ["m2", "t1"]) if (!this.unwatched.has(key)) preview.records.push(record(titleOf(key), new Date(Date.now()).toISOString()));
    this.real.set("m3", [...(this.real.get("m3") || []), watchedAt]);
    const { status, body } = await route(handleNetflixImport, "POST", { previewId: saveNetflixPreview(preview), reviewedRows: [], setup: true });
    assert.equal(status, 200, JSON.stringify(body));
  }
  // Titles Trakt holds under other ids than Plekt: they are held for it until a person decides.
  clashing() { return new Set(["C1", "C2"].filter((key) => !this.unwatched.has(key) && this.world.trakt?.plays.some((play) => play.title.key === key && play.showIds.tmdb === 9999)
    && db.prepare("SELECT 1 FROM watch_history WHERE sync_action='watched' AND tvdb_id='7003' AND tmdb_id='8003' AND episode=?").get(titleOf(key).episode))); }
  dispatch() { return loadMediaConfig().then((config) => syncPendingManualDispatches(config, createLoopStore(), () => {})); }
  async tick() {
    const held = Boolean(store.readInitialSyncHeader()) && store.initialSyncHoldsScheduledSync();
    clock.advance(60_000);
    const result = await runScheduledSync(() => {}, { forceCatchup: true });
    if (held !== (result.reason === "initial-sync-hold")) this.fail(5, `held is ${held} but the scheduler said ${JSON.stringify(result.reason || "ran")}`);
  }
  // A title held for Trakt is played again on a server, and goes out to the trackers like any new watch.
  async watchHeldTitle(key) {
    this.newWatches.add(key);
    const media = { ...mediaOf(titleOf(key)), watched_at: "2024-06-01T12:00:00.000Z" };
    await insertWatchRecord({ ...mediaToWatchRecord(media, "jellyfin"), sync_dispatch_telemetry: settledTelemetry });
    await upsertPlaystateForMedia(media, "watched", media.watched_at);
    await dispatchTrackerWatchState({ ...media, source: "jellyfin" }, "watched");
  }

  // Under Start fresh a title is watched on a server after Continue: scheduled sync has to bring that one in.
  async watchAfterContinue() {
    const choices = this.world.servers.flatMap((server) => [...server.items.values()].map(({ entry }) => ({ server, entry })))
      .filter(({ server, entry }) => server.libraries.includes(entry.library) && entry.key !== "home" && !this.unwatched.has(entry.key));
    if (!choices.length) return;
    const { server, entry } = this.rnd.pick(choices);
    const at = new Date(Date.now()).toISOString();
    this.steps.push(`  ${entry.key} on ${server.id}`);
    this.newWatches.add(entry.key);
    this.real.set(entry.key, [...(this.real.get(entry.key) || []), at]);
    server.watch(entry.key, at);
    await this.tick();
    if (!this.watchedInPlekt(entry)) this.fail(2, `Start fresh missed a new watch of ${entry.key} on ${server.id}`);
  }

  approveAll(keys) { this.approved = new Map(keys.map((key) => [key, true])); }
  async confirmFirstSync() {
    const review = migrationReview(await loadMediaConfig());
    const excluded = review.targets.filter((target) => target.reason || this.rnd.chance(0.2)).map((target) => target.key);
    this.approveAll(review.targets.map((target) => target.key).filter((key) => !excluded.includes(key)));
    this.leftOut = new Set(excluded);
    this.phase = "sent";
    this.continuedAt = Date.now();
    await armInitialSync({ revision: review.revision, excluded, requireReview: true });
    return excluded;
  }

  async editServer(server) {
    const change = this.rnd.pick(["address", "libraries", "role"]);
    if (change === "address") server.alias = `new-${server.id}.example`;
    if (change === "libraries") server.libraries = ["films", "shows", "other"];
    if (change === "role") server.preset = "source_only";
    this.connect(server);
    await this.saveConfig();
    this.approved.set(`server:${server.id}`, false);
    return change;
  }

  // One round of what the Initial sync page offers for each destination that is not finished.
  async usePage() {
    const { body: summary } = await route(handleInitialSyncStatus, "GET");
    const html = initialSyncPageMarkup(summary, "");
    for (const entry of summary.destinations) {
      const server = entry.kind === "server" ? this.world.server(entry.connectionId) : null;
      const finished = ["completed", "skipped", "waiting"].includes(entry.status); // waiting: Start fresh had nothing to send
      if (entry.change) {
        const refused = await route(handleInitialSyncResend, "POST", { destination: entry.key });
        if (refused.status !== 409) this.fail(1, `${entry.key} changed and was rechecked without being confirmed`);
        if (entry.change.state === "changed" && this.rnd.chance(0.7)) {
          assert.match(html, new RegExp(`data-initial-sync-confirm="${entry.key}"`));
          this.approved.set(entry.key, true);
          const answer = await route(handleInitialSyncResend, "POST", { destination: entry.key, confirm: entry.change.revision });
          if (answer.status !== 202) this.fail(6, `${entry.key} could not be confirmed: ${answer.body.error}`);
        } else {
          assert.match(html, new RegExp(`data-initial-sync-leave-out="${entry.key}"`));
          const answer = await route(handleInitialSyncResend, "POST", { destination: entry.key, leaveOut: true });
          if (answer.status !== 202) this.fail(6, `${entry.key} could not be left out: ${answer.body.error}`);
          this.approved.set(entry.key, false);
          this.leftOut.add(entry.key);
        }
      } else if (!finished || entry.held || entry.interrupted) {
        if (server && !this.approved.get(entry.key)) this.fail(6, `${entry.key} changed but the page does not show it`);
        const answer = await route(handleInitialSyncResend, "POST", { destination: entry.key });
        if (answer.status !== 202) this.fail(6, `${entry.key} could not be rechecked: ${answer.body.error}`);
      }
      await this.until(() => !this.jobBusy());
    }
  }
  async recheckAll() {
    for (const destination of store.readInitialSyncHeader().destinations.filter((d) => !d.leftOut && this.approved.get(d.key))) {
      const answer = await route(handleInitialSyncResend, "POST", { destination: destination.key });
      if (answer.status !== 202) this.fail(6, `${destination.key} could not be rechecked: ${answer.body.error}`);
      await this.until(() => !this.jobBusy());
    }
  }

  // --- one whole setup ---------------------------------------------------------------------------------------------
  async run() {
    const { rnd } = this;
    await this.build();
    const { world } = this;
    if (rnd.chance(0.25)) await this.step("scheduler before the imports", "scheduled sync", () => this.tick());
    for (const title of TITLES) if (rnd.chance(0.1)) await this.step(`unwatch ${title.key} in Plekt`, "unwatch", () => this.unwatchInPlekt(title.key));
    if (this.goal === "merge" && rnd.chance(0.6) && !this.unwatched.has("m3")) await this.step("Netflix import", "import", () => this.importNetflix());

    const slowTrakt = world.trakt && !this.skipTrakt && this.goal === "merge" && rnd.chance(0.4);
    let release;
    if (slowTrakt) world.held = new Promise((resolve) => { release = resolve; });
    const stop = rnd.chance(0.35);
    if (stop) this.stopAfter(1 + rnd.int(12));
    await this.step(`start imports${slowTrakt ? ", trakt is slow" : ""}`, "import", () => this.startImports());
    if (slowTrakt) {
      await this.step("servers wait for trakt", "import", async () => { clock.advance(5000); await clock.sleep(2); });
      release(); world.held = null;
    }
    if (stop) await this.step("restart during the imports", "import", () => this.startAgain({ betweenWrites: true }));
    if (rnd.chance(0.5)) await this.step("dispatcher before Continue", "dispatcher", () => this.dispatch());
    await this.step("finish imports", "import", () => this.finishImports());
    if (rnd.chance(0.3)) await this.step("restart after the imports, between two writes", "import", () => this.startAgain({ betweenWrites: true }));
    if (rnd.chance(0.5)) await this.step("scheduler before Continue", "scheduled sync", () => this.tick());
    if (rnd.chance(0.3)) {
      const watched = TITLES.filter((title) => title.key !== "home" && db.prepare("SELECT 1 FROM watch_history WHERE sync_action='watched' AND (tmdb_id=? OR (tvdb_id=? AND episode=?))").get(title.show ? "-" : title.ids.Tmdb || "-", title.show?.ids.Tvdb || "-", title.episode ?? -1));
      if (watched.length) {
        const { key } = rnd.pick(watched);
        await this.step(`unwatch ${key} in Plekt, then import again`, "import", async () => {
          await this.unwatchInPlekt(key);
          for (const server of world.servers) if (this.goal === "merge") await startServerImport(server.provider, { connectionId: server.id });
          await this.finishImports();
        });
      }
    }
    await this.step("dispatcher before Continue", "dispatcher", () => this.dispatch());

    const flaky = rnd.chance(0.25) ? rnd.pick(world.servers) : null;
    const stopSending = rnd.chance(0.35);
    if (flaky) flaky.failing = true;
    if (stopSending) this.stopAfter(1 + rnd.int(20));
    const excluded = await this.step(`Continue${flaky ? `, ${flaky.id} is down` : ""}`, "first sync", () => this.confirmFirstSync());
    this.steps.push(`left out: ${excluded.join(" ") || "none"}`);
    await this.step("first sync", "first sync", () => this.until(() => !this.jobBusy()));
    if (stopSending) await this.step("restart during the first sync", "first sync", () => this.startAgain());
    if (flaky) flaky.failing = false;
    if (rnd.chance(0.5)) await this.step("scheduler", "scheduled sync", () => this.tick());
    if (rnd.chance(0.35)) {
      const server = rnd.pick(world.servers);
      await this.step(`edit ${server.id}`, "edit", async () => { this.steps.push(`  ${await this.editServer(server)}`); });
    }
    await this.step("Initial sync page", "first sync", () => this.usePage());
    if (rnd.chance(0.3)) await this.step("restart", "restart", () => this.startAgain());

    if (this.goal === "fresh") await this.step("watch a title after Continue", "scheduled sync", () => this.watchAfterContinue());

    let summary = store.initialSyncSummary();
    if (summary.deferrable) {
      await this.step("Come back later", "defer", async () => { this.deferred = this.clashing(); assert.equal((await route(handleInitialSyncDefer, "POST", { deferred: true })).status, 200); });
      if (this.approved.get("tracker:trakt")) {
        const key = rnd.pick([...this.deferred]);
        if (key) await this.step(`watch ${key}, held for trakt`, "watch", () => this.watchHeldTitle(key));
        await this.step("dispatcher after Come back later", "dispatcher", () => this.dispatch());
      }
      await this.step("scheduler after Come back later", "scheduled sync", () => this.tick());
    } else if (this.policy === "hold" && summary.destinations.some((d) => d.kind === "server" && d.held)) {
      await this.step("choose the release date for unknown dates", "first sync", async () => {
        this.policy = "release_date";
        saveOnboardingState({ acknowledgements: { ...getOnboardingState().acknowledgements, unknownWatchDate: "release_date" } });
        await this.usePage();
      });
    }
    await this.step("dispatcher", "dispatcher", () => this.dispatch());
    this.actor = "first sync";
    await this.step("recheck everything", "first sync", () => this.recheckAll());
    const before = this.sent || 0;
    await this.step("recheck everything again", "first sync", () => this.recheckAll());
    if ((this.sent || 0) !== before) this.fail(7, `a second run sent ${this.sent - before} watches again`);
    await this.step("end", "end", async () => {
      summary = store.initialSyncSummary();
      for (const entry of summary.destinations) if (entry.kind === "server" && entry.interrupted) this.fail(6, `${entry.key} still has unsent titles after two rechecks`);
    });
    world.restore();
    return { sent: this.sent || 0, unknown: world.unknown };
  }
}

test(`${seeds.length} generated setups keep every rule`, { timeout: 600_000 }, async () => {
  const failures = [];
  const totals = { sent: 0 };
  for (const seed of seeds) {
    const started = performance.now();
    const scenario = new Scenario(seed);
    try {
      const { sent, unknown } = await scenario.run();
      totals.sent += sent;
      if (process.env.SCENARIO_VERBOSE) real.log(seed, Math.round(performance.now() - started), "ms, sent", sent, [...unknown].join(" "), process.env.SCENARIO_VERBOSE === "2" ? scenario.steps.join("; ") : "");
    } catch (error) {
      failures.push(/seed \d/.test(error.message) ? error.message : `${error.stack}\nseed ${seed}\nsteps:\n  ${scenario.steps.join("\n  ")}`);
      scenario.world?.restore();
      if (failures.length >= (Number(process.env.SCENARIO_FAILURES) || 3)) break;
    }
  }
  assert.ok(!failures.length, `\n${failures.join("\n\n")}`);
  assert.ok(process.env.SCENARIO_SEED || totals.sent > 0, "the generated setups send something");
});
