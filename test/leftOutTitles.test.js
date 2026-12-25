// Titles the first sync held on a media server, and the person's choice to leave them out so scheduled sync resumes.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { configFor, destinationsOf } from "./leftOutTitlesHelpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/initialSyncStore.js");
const leftOut = await import("../server/src/utils/leftOutTitles.js");
const { heldTitlesPage, holdTitlesAgain, leaveOutHeldTitles, leaveOutOffer, withLeaveOutOffers } = await import("../server/src/utils/initialSyncLeaveOut.js");
const { runInitialDestination, resendInitialDestination } = await import("../server/src/utils/initialOutwardSync.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { exportCollectionPage, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { handleInitialSyncHeld, handleInitialSyncLeftOutTitles } = await import("../server/src/routes/initialSync.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");

const AT = "2021-05-17T20:30:00.000Z";
const film = (title, tmdb) => ({ type: "movie", title, ids: { tmdb: String(tmdb) } });
const heldRow = (id, title, tmdb, patch = {}) => ({ id, ...film(title, tmdb), showTitle: "", season: null, episode: null, media: film(title, tmdb), status: "review", reason: "ambiguous_identity", detail: "The match is ambiguous, so nothing was sent.", ...patch });
const job = (destinations, patch = {}) => store.saveInitialSync({ id: "job", status: "partial", startedAt: 1, completedAt: 2, error: "", destinations, ...patch });
const withRows = (target, items, patch = {}) => ({ ...target, status: "partial", error: "", counts: { already: 5, planned: items.length }, items: items.map((item) => ({ ...item, connectionId: target.connectionId })), ...patch });
const tracker = (items) => ({ provider: "trakt", kind: "tracker", key: "tracker:trakt", label: "Trakt", status: items.length ? "partial" : "completed", items });
const summary = () => store.initialSyncSummary();
const holds = () => store.initialSyncHoldsScheduledSync();
const target = (provider, connectionId) => ({ provider, connectionId, isPrimary: false });
const skipped = (title, tmdb, server) => Boolean(leftOut.leftOutTitleReason(film(title, tmdb), server));

beforeEach(() => {
  for (const table of ["settings", "initial_sync_items", "left_out_titles", "watch_history", "playstate", "loop_keys", "media_connections"]) db.prepare(`DELETE FROM ${table}`).run();
});

for (const [name, servers] of [["Emby only", { "emby-a": "emby" }], ["Silo only", { "silo-a": "silo" }], ["both", { "emby-a": "emby", "silo-a": "silo" }]]) {
  test(`held on ${name}: scheduled sync resumes only after every server is answered`, () => {
    const config = configFor(servers);
    const targets = destinationsOf(config);
    assert.deepEqual(targets.map((entry) => entry.reason), targets.map(() => ""), "the fixture servers are ready");
    job(targets.map((entry) => withRows(entry, [heldRow(`h-${entry.key}`, "Heat", 949)])));
    assert.equal(holds(), true);
    targets.forEach((entry, index) => {
      assert.equal(leaveOutHeldTitles(entry.key, { config }), 1);
      assert.equal(holds(), index < targets.length - 1, `after answering ${index + 1} of ${targets.length}`);
      assert.equal(summary().holdsSync, holds());
    });
    assert.equal(summary().status, "completed");
    assert.equal(summary().held, 0);
    assert.deepEqual(summary().destinations.map((entry) => entry.leftOutTitles), targets.map(() => 1));
    assert.equal(store.recoverInitialSync().id, "job", "a restart loads it");
    assert.equal(holds(), false, "and the choice stands");
    holdTitlesAgain(targets[0].key, { config });
    assert.equal(holds(), true, "Hold sync again takes it back");
    assert.equal(skipped("Heat", 949, target(targets[0].provider, targets[0].connectionId)), false);
  });
}

test("with a tracker still holding titles, sync resumes only once the tracker list is answered too", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  const trackerRow = { id: "t", title: "Ronin", type: "movie", status: "review", reason: "no_verified_id", detail: "held" };
  job([withRows(emby, [heldRow("h", "Heat", 949)]), tracker([trackerRow])]);
  leaveOutHeldTitles(emby.key, { config });
  assert.equal(holds(), true, "the tracker still waits");
  assert.equal(summary().deferrable, true, "Come back later is offered now that the server is answered");
  store.patchInitialSync("job", { deferredTrackers: true });
  assert.equal(holds(), false);
  holdTitlesAgain(emby.key, { config });
  assert.equal(holds(), true, "an unanswered server beats Come back later");
});

test("the button is offered only on a server that finished with held titles", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  const offered = (destination, patch) => { job([destination], patch); const saved = store.readInitialSync(); return leaveOutOffer(saved, saved.destinations[0], config).offered; };
  const row = heldRow("h", "Heat", 949);
  assert.equal(offered(withRows(emby, [row])), true);
  assert.equal(offered(withRows(emby, [row]), { status: "running" }), false, "while it is working");
  assert.equal(offered(withRows(emby, [row, { ...heldRow("i", "Ronin", 8195), reason: "interrupted_send" }])), false, "after an interruption");
  assert.equal(offered(withRows(emby, [row], { error: "Media-server watched-state read failed; no items sent." })), false, "after it failed as a whole");
  assert.equal(offered(withRows(emby, [row], { status: "failed" })), false, "after it failed as a whole");
  assert.equal(offered(withRows(emby, [row, heldRow("n", "Emby", 0, { reason: "no_library_scope", ids: {} })])), false, "no libraries in scope is not a title");
  assert.equal(offered(withRows(emby, [heldRow("m", "Heat", 949, { reason: "missing_item" })])), false, "titles the server does not have need no answer");
  assert.equal(offered(withRows({ ...emby, revision: "an older one" }, [row])), false, "a changed server is confirmed first");
  job([withRows({ ...emby, revision: "an older one" }, [row])]);
  assert.throws(() => leaveOutHeldTitles(emby.key, { config }), (error) => error.status === 409);
  assert.equal(leftOut.hasLeftOutTitles(), false);
  assert.throws(() => leaveOutHeldTitles("server:other", { config }), (error) => error.status === 404);
});

test("Hold sync again is refused while another sync could still send those titles", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  job([withRows(emby, [heldRow("h", "Heat", 949)])]);
  leaveOutHeldTitles(emby.key, { config });
  assert.throws(() => holdTitlesAgain(emby.key, { config, syncActive: () => true }), (error) => error.status === 409);
  assert.equal(skipped("Heat", 949, target("emby", "emby-a")), true);
});

test("every held title is listed with a plain reason, a page at a time", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  const rows = Array.from({ length: 120 }, (_, n) => heldRow(`h${n}`, `Film ${n}`, 1000 + n, { reason: ["write_not_confirmed", "check_failed", "newer_state_kept", ""][n % 4], detail: "raw detail" }));
  job([withRows(emby, [...rows, heldRow("gone", "Not here", 5, { reason: "missing_item" })])]);
  const seen = [];
  for (let offset = 0; offset < 120; offset += 50) {
    const page = heldTitlesPage(emby.key, { config, offset });
    assert.equal(page.total, 120);
    seen.push(...page.items);
  }
  assert.deepEqual(seen.map((item) => item.label), rows.map((row) => row.title));
  assert.match(seen[0].reason, /did not confirm it as watched/);
  assert.match(seen[1].reason, /could not check it/);
  assert.match(seen[2].reason, /newer change/);
  assert.equal(seen[3].reason, "raw detail", "a row without a code keeps its own words");
  assert.ok(seen.every((item) => item.leftOut === false));
  leaveOutHeldTitles(emby.key, { config });
  const page = heldTitlesPage(emby.key, { config });
  assert.equal(page.total, 120);
  assert.ok(page.items.every((item) => item.leftOut));
});

test("two films with the same name: only the held one is skipped", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  job([withRows(emby, [heldRow("h", "Heat", 949)])]);
  leaveOutHeldTitles(emby.key, { config });
  assert.equal(skipped("Heat", 949, target("emby", "emby-a")), true);
  assert.equal(skipped("Heat", 31640, target("emby", "emby-a")), false, "the other film called Heat");
  assert.equal(Boolean(leftOut.leftOutTitleReason({ type: "movie", title: "Heat", ids: { imdb: "tt0113277" } }, target("emby", "emby-a"))), true, "no ID in common: skipped rather than sent");
});

test("an episode is matched by its show, season and episode", () => {
  leftOut.leaveOutTitles([{ connectionId: "emby-a", provider: "emby", type: "episode", title: "The Bay - S01E02", showTitle: "The Bay", season: 1, episode: 2, ids: { tvdb: "77" } }]);
  const reason = (patch) => Boolean(leftOut.leftOutTitleReason({ type: "episode", showTitle: "The Bay", title: "The Bay - S01E02", season: 1, episode: 2, ids: { tvdb: "77" }, ...patch }, target("emby", "emby-a")));
  assert.equal(reason({}), true);
  assert.equal(reason({ episode: 3, title: "The Bay - S01E03" }), false);
  assert.equal(reason({ ids: { tvdb: "78" } }), false, "another show called The Bay");
  assert.equal(reason({ type: "movie", season: null, episode: null }), false);
});

test("a job stored by v2.7.1, without IDs, reason codes or connections, loads and can be answered", () => {
  const config = configFor({ "emby-a": "emby" });
  const old = { id: "old", title: "Heat", showTitle: "", type: "movie", season: null, episode: null, ids: {}, media: { type: "movie", title: "Heat", showTitle: "", season: null, episode: null, ids: {} }, status: "review", detail: "The server did not show this item as watched after the write." };
  const [emby] = destinationsOf(config);
  job([{ ...emby, status: "partial", counts: { already: 0, planned: 1 }, items: [old] }]);
  assert.equal(store.recoverInitialSync().status, "partial");
  assert.equal(summary().held, 1, "a row without a code counts as held");
  assert.equal(holds(), true);
  leaveOutHeldTitles(emby.key, { config });
  assert.equal(holds(), false);
  assert.equal(skipped("Heat", 949, target("emby", "emby-a")), true, "the title decides when the held row has no ID");
});

test("an old job that covers two servers of one app under one name must be rechecked before it can be answered", async () => {
  const { mediaRevision } = await import("../server/src/utils/initialSyncDestinationReview.js");
  const answer = (servers) => {
    const config = configFor(servers);
    const destination = { provider: "emby", label: "Emby", revision: mediaRevision(config, "emby"), status: "partial", counts: { planned: 1 }, items: [heldRow("h", "Heat", 949)] };
    job([destination]);
    const saved = store.readInitialSync();
    return { config, entry: withLeaveOutOffers(summary(), saved, config).destinations[0] };
  };
  const two = answer({ "emby-a": "emby", "emby-b": "emby" });
  assert.equal(two.entry.leaveOut.offered, false);
  if (!two.entry.change) assert.match(two.entry.leaveOut.reason, /Recheck this server first/);
  assert.throws(() => leaveOutHeldTitles("emby", { config: two.config }), /Recheck this server first/);
});

// ---- Retry held
const world = { items: new Map(), calls: [], broken: new Set() };
const adapter = () => {
  const serverItems = () => [...world.items.values()].map((item) => ({ id: item.id, state: item.played ? "watched" : "unwatched", tmdb: item.tmdb, title: item.title }));
  const wrap = (method) => (connection, options) => fakeAdapter({ libraries: { get lib() { return serverItems(); } } })[method](connection, options);
  return { verifiesCompleteness: true, fetchPlayed: wrap("fetchPlayed"), fetchUnplayed: wrap("fetchUnplayed"),
    normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: { type: "movie", title: item.title, ids: { tmdb: item.tmdb } } }) };
};
const clients = { listEmbyLibraries: async () => [{ id: "lib" }] };
const ops = {
  readPlayed: async (_provider, _connection, id) => world.items.get(id)?.played ?? null,
  markPlayed: async (_provider, _connection, { itemId }) => {
    world.calls.push(itemId);
    if (!world.broken.has(itemId)) world.items.get(itemId).played = true;
    return { status: "fulfilled", itemId, dateApplied: true };
  },
};
async function plektWatched(...ids) {
  for (const id of ids) {
    const media = { ...film(`Movie ${id}`, id), isValid: true };
    await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: AT }, "plex"), { skipInvalidate: true });
    await upsertPlaystateForMedia({ ...media, source: "plex" }, "watched", AT, { skipInvalidate: true });
  }
}
const retryOptions = (config, patch = {}) => ({ configRead: async () => config, pushDeps: { clients, adapters: { emby: adapter() }, handlerDeps: { ops } }, backup: async () => ({ name: "x" }), verifyBackup() {}, ...patch });
async function firstRun(broken) {
  world.items.clear(); world.calls.length = 0; world.broken = new Set(broken);
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  for (const id of ["1", "2", "3", "4", "5"]) world.items.set(`i${id}`, { id: `i${id}`, tmdb: id, title: `Movie ${id}`, played: false });
  await plektWatched("1", "2", "3", "4", "5");
  store.saveInitialSync({ id: "job", status: "running", startedAt: 1, destinations: [{ ...emby, status: "running", items: [] }] });
  await runInitialDestination("job", store.readInitialSyncHeader().destinations[0], retryOptions(config));
  store.finalizeInitialSync("job");
  world.calls.length = 0;
  return { config, key: emby.key, retry: (patch) => resendInitialDestination(emby.key, { config, run: (id, destination) => runInitialDestination(id, destination, retryOptions(config, patch)) }).done };
}
const shown = () => { const [entry] = summary().destinations; return { confirmed: entry.confirmed, already: entry.already, held: entry.held, leftOut: entry.leftOutTitles }; };

test("a retry that fails before it sends anything changes nothing: '3 added' and the choice both stay", async () => {
  const { config, key, retry } = await firstRun(["i4", "i5"]);
  assert.deepEqual(shown(), { confirmed: 3, already: 0, held: 2, leftOut: 0 });
  assert.equal(store.readInitialSync().destinations[0].items.find((item) => item.status === "review").reason, "write_not_confirmed");
  leaveOutHeldTitles(key, { config });
  assert.equal(holds(), false);
  for (const patch of [{ backup: async () => { throw new Error("No space left for the backup."); } },
    { pushDeps: { clients, adapters: { emby: { ...adapter(), fetchPlayed: async () => { throw new Error("offline"); } } }, handlerDeps: { ops } } }]) {
    await retry(patch);
    assert.deepEqual(world.calls, []);
    assert.deepEqual(shown(), { confirmed: 3, already: 0, held: 0, leftOut: 2 });
    assert.ok(summary().destinations[0].retryError, "the page says the retry failed");
    assert.equal(holds(), false, "scheduled sync keeps running");
  }
});

test("a partly successful retry keeps '3 added', counts nothing twice and frees only the confirmed title", async () => {
  const { config, key, retry } = await firstRun(["i4", "i5"]);
  leaveOutHeldTitles(key, { config });
  world.broken = new Set(["i5"]);
  await retry();
  assert.deepEqual(world.calls.sort(), ["i4", "i5"]);
  assert.deepEqual(shown(), { confirmed: 4, already: 0, held: 0, leftOut: 1 });
  const server = target("emby", "emby-a");
  assert.equal(skipped("Movie 4", 4, server), false, "confirmed on the server: resolved");
  assert.equal(skipped("Movie 5", 5, server), true, "still not confirmed: still left out");
  assert.equal(holds(), false);
  world.broken = new Set();
  await retry();
  assert.deepEqual(shown(), { confirmed: 5, already: 0, held: 0, leftOut: 0 });
  assert.equal(leftOut.hasLeftOutTitles(), false);
});

test("a restart during a retry keeps the choice and '3 added', and nothing left out is sent", async () => {
  const { config, key, retry } = await firstRun(["i4", "i5"]);
  leaveOutHeldTitles(key, { config });
  let stopped;
  await new Promise((resolve) => {
    stopped = retry({ backup: () => { resolve(); return new Promise(() => {}); } });
  });
  void stopped;
  store.recoverInitialSync();
  assert.equal(summary().status, "interrupted");
  assert.deepEqual(world.calls, []);
  assert.equal(shown().confirmed, 3);
  assert.equal(skipped("Movie 4", 4, target("emby", "emby-a")), true);
  assert.equal(skipped("Movie 5", 5, target("emby", "emby-a")), true);
  assert.equal(holds(), true, "an interrupted send is finished or retried first");
});

test("a retry that holds a new title asks about that one only", async () => {
  const { config, key, retry } = await firstRun(["i5"]);
  leaveOutHeldTitles(key, { config });
  assert.equal(holds(), false);
  await plektWatched("6");
  world.items.set("i6", { id: "i6", tmdb: "6", title: "Movie 6", played: false });
  world.broken = new Set(["i5", "i6"]);
  await retry();
  assert.deepEqual(shown(), { confirmed: 4, already: 0, held: 1, leftOut: 1 });
  assert.equal(holds(), true);
  assert.equal(leaveOutHeldTitles(key, { config }), 1);
  assert.equal(holds(), false);
});

test("backup and restore keep the choice", () => {
  const config = configFor({ "emby-a": "emby" });
  const [emby] = destinationsOf(config);
  job([withRows(emby, [heldRow("h", "Heat", 949)])]);
  leaveOutHeldTitles(emby.key, { config });
  const saved = Object.fromEntries(["settings", "initialSyncItems", "leftOutTitles"].map((name) => [name, exportCollectionPage(name).documents]));
  assert.equal(saved.leftOutTitles.length, 1);
  for (const table of ["settings", "initial_sync_items", "left_out_titles"]) db.prepare(`DELETE FROM ${table}`).run();
  for (const name of ["leftOutTitles", "initialSyncItems", "settings"]) importCollectionBatch(name, saved[name].filter((row) => name !== "settings" || row.id === "initial-outward-sync"), { reset: true });
  assert.equal(holds(), false);
  assert.equal(skipped("Heat", 949, target("emby", "emby-a")), true);
  assert.equal(skipped("Heat", 949, target("emby", "emby-b")), false);
});

test("the page's routes leave out, list and hold again", async () => {
  await saveMediaConfig({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: { baseUrl: "https://emby.test", apiKey: "fake", userId: "u", sync: { preset: "bidirectional" } } });
  const { loadMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  saveProviderLibraryMonitoring("emby", { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "Films" }] });
  const [emby] = destinationsOf(await loadMediaConfig());
  assert.equal(emby.reason, "");
  job([withRows(emby, [heldRow("h", "Heat", 949)])]);
  const call = async (handler, req) => {
    const headers = { "x-api-key": AUTH.apiKey };
    const out = { status: 200, body: null };
    const res = { status(code) { out.status = code; return this; }, set() { return this; }, send(value) { out.body = typeof value === "string" && value ? JSON.parse(value) : value; return this; } };
    await handler({ query: {}, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "", url: "/", ...req }, res);
    return out;
  };
  const list = () => call(handleInitialSyncHeld, { method: "GET", url: `/api/setup/initial-sync/held?destination=${encodeURIComponent(emby.key)}` });
  assert.deepEqual((await list()).body.items, [{ label: "Heat", reason: "Plekt could not tell which show or film this is.", leftOut: false }]);
  const post = (body) => call(handleInitialSyncLeftOutTitles, { method: "POST", body });
  assert.equal((await post({ destination: emby.key })).status, 400);
  const done = await post({ destination: emby.key, leftOut: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.holdsSync, false);
  assert.equal((await list()).body.items[0].leftOut, true);
  assert.equal((await post({ destination: emby.key, leftOut: true })).status, 409, "nothing is held any more");
  assert.equal((await post({ destination: emby.key, leftOut: false })).body.holdsSync, true);
  assert.equal((await call(handleInitialSyncHeld, { method: "GET", url: "/api/setup/initial-sync/held?destination=nope" })).status, 404);
});
