import nodeTest from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";
import { makeDeps, scopeOf } from "./syncWizardHelpers.js";

const dataDir = makeTempDataDir("plekt-sync-wizard-trackers-");
const { db, getDataVersion, refreshDataVersion } = await import("../server/src/db.js");
const { saveUsersRegistry, ensureTenantDataDir } = await import("../server/src/utils/tenancy.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { closeAllTenantDatabases } = await import("../server/src/utils/tenantDatabase.js");
const store = await import("../server/src/utils/syncWizardStore.js");

// Tracker sync is switched off for now, so these tests are skipped until WIZARD_TRACKERS_ENABLED is true.
const skipReason = store.WIZARD_TRACKERS_ENABLED ? false : "tracker sync is switched off (WIZARD_TRACKERS_ENABLED)";
// Pure tracker readers (list paging, fail-closed reads, intent matching) do not depend on the switch and still run.
const readerOnly = /^(a complete multi-page Trakt list|incomplete read fails closed|Simkl: an incomplete snapshot|open and just-settled tracker intents)/;
const test = Object.assign((name, fn) => nodeTest(name, { skip: skipReason && !readerOnly.test(name) ? skipReason : false }, fn), { after: nodeTest.after, afterEach: nodeTest.afterEach });
const { runWizardStage, approveWizardPreview } = await import("../server/src/utils/syncWizardEngine.js");
const { readReconciliationSnapshot } = await import("../server/src/utils/reconciliationSnapshot.js");
const { createTrackerHandlers } = await import("../server/src/utils/syncWizardTrackers.js");
const { planTrackerDiff, plektWatchedItems } = await import("../server/src/utils/syncWizardTrackerDiff.js");
const { readTraktWatchedList, readTraktWatched, readSimklWatched, withTrackerBackoff, backoffDelayMs, TRACKER_READ_INCOMPLETE } = await import("../server/src/utils/syncWizardTrackerRead.js");
const { openTrackerIntents, makeHeld, settleTrackerTelemetry, ownedTrackerIntents, settleOwnedTrackerIntent, lookupSimklWatched } = await import("../server/src/utils/syncWizardTrackerOps.js");
const { createTrackerWriteIntent, listDueTrackerWriteIntents } = await import("../server/src/utils/trackerWriteIntents.js");
const { upsertPlaystateForMedia, insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { createDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }, { name: "carol", role: "user", passwordHash: "x" }] }, dataDir);
const users = ["bob", "carol"].map((name) => ({ name, role: "user", dataDir: ensureTenantDataDir(name, dataDir) }));
test.after(() => { closeAllTenantDatabases(); db.close(); });
const at = (day) => `2024-03-${String(day).padStart(2, "0")}T10:00:00.000Z`;

// ---- strict reads: pagination, completeness, rate limits ----
const page = (rows, { number = 1, pageCount = 1, itemCount = rows.length } = {}) => ({ data: rows, page: number, pageCount, itemCount });
const movieRow = (id) => ({ movie: { ids: { trakt: id, tmdb: id } } });
const pagesOf = (pages) => async (_connection, _type, number) => {
  const next = pages[number - 1];
  if (next instanceof Error) throw next;
  return next;
};

test("a complete multi-page Trakt list is read once, in order, with the total proven", async () => {
  const calls = [];
  const rows = await readTraktWatchedList({}, "movies", { fetchPage: async (_c, _t, n) => { calls.push(n); return page(n === 1 ? [movieRow(1), movieRow(2)] : [movieRow(3)], { number: n, pageCount: 2, itemCount: 3 }); } });
  assert.equal(rows.length, 3);
  assert.deepEqual(calls, [1, 2]);
});

for (const [name, pages] of [
  ["a page that is not an array", [{ data: null, page: 1, pageCount: 1, itemCount: 0 }]],
  ["no page count on a non-empty list", [{ data: [movieRow(1)], page: 1, pageCount: 0, itemCount: 1 }]],
  ["a short read (fewer rows than the reported total)", [page([movieRow(1)], { pageCount: 1, itemCount: 5 })]],
  ["an empty page before the last page", [page([movieRow(1)], { pageCount: 3, itemCount: 4 }), page([], { number: 2, pageCount: 3, itemCount: 4 })]],
  ["the list changing between pages", [page([movieRow(1)], { pageCount: 2, itemCount: 2 }), page([movieRow(2)], { number: 2, pageCount: 3, itemCount: 2 })]],
  ["the wrong page being returned", [page([movieRow(1)], { number: 2, pageCount: 2, itemCount: 2 })]],
]) {
  test(`incomplete read fails closed: ${name}`, async () => {
    await assert.rejects(() => readTraktWatchedList({}, "movies", { fetchPage: pagesOf(pages) }), (error) => error.code === TRACKER_READ_INCOMPLETE);
  });
}

test("an explicitly empty Trakt list is complete and empty; a repeated show is not complete", async () => {
  const empty = await readTraktWatched({}, { fetchPage: async () => page([], { pageCount: 0, itemCount: 0 }) });
  assert.deepEqual([empty.complete, empty.entries.length], [true, 0]);
  const show = { show: { ids: { trakt: 9, tvdb: 7 } }, seasons: [{ number: 1, episodes: [{ number: 1 }, { number: 2 }] }] };
  await assert.rejects(() => readTraktWatched({}, { fetchPage: async (_c, type) => (type === "movies" ? page([]) : page([show, show], { itemCount: 2 })) }), (error) => error.code === TRACKER_READ_INCOMPLETE);
  const ok = await readTraktWatched({}, { fetchPage: async (_c, type) => (type === "movies" ? page([movieRow(4)]) : page([show])) });
  assert.deepEqual(ok.entries.map((e) => [e.type, e.season ?? null, e.episode ?? null, e.ids.tvdb ?? e.ids.tmdb]), [["movie", null, null, "4"], ["episode", 1, 1, "7"], ["episode", 1, 2, "7"]]);
  assert.equal(ok.entries[1].ids.trakt, "9", "episodes carry the SHOW ids only");
  await assert.rejects(() => readTraktWatched({}, { fetchPage: async (_c, type) => (type === "movies" ? page([]) : page([{ show: { ids: { tvdb: 7 } } }])) }), (error) => error.code === TRACKER_READ_INCOMPLETE, "no season progress");
});

test("Simkl: an incomplete snapshot fails closed; ambiguous Simkl items come back as uncertain, not as absent", async () => {
  await assert.rejects(() => readSimklWatched({}, { readSnapshot: async () => ({ complete: false, watched: [] }) }), (error) => error.code === TRACKER_READ_INCOMPLETE);
  const read = await readSimklWatched({}, { readSnapshot: async () => ({ complete: true, watched: [{ media: { type: "movie", ids: { tmdb: "5" } } }, { media: { type: "episode", ids: { tvdb: "7" }, season: 1, episode: 2 } }],
    review: [{ media: { type: "movie", ids: { tmdb: "6" } }, reason: "rating_watch_ambiguity" }, { media: { type: "show", ids: { tvdb: "8" } }, reason: "episode_mapping_required" }] }) });
  assert.equal(read.entries.length, 2);
  assert.deepEqual(read.uncertain.map((u) => [u.type, u.ids.tmdb || u.ids.tvdb]), [["movie", "6"], ["show", "8"]]);
});

test("rate limits back off: Retry-After is honoured, otherwise exponential; a daily quota or a long wait is not waited out", async () => {
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  let tries = 0;
  const value = await withTrackerBackoff(async () => { tries += 1; if (tries < 3) throw Object.assign(new Error("slow down"), { status: 429, retryAfter: tries === 1 ? 3 : 0 }); return "ok"; }, { sleep });
  assert.deepEqual([value, tries, sleeps], ["ok", 3, [3000, 2000]]);
  assert.equal(backoffDelayMs({}, 3), 8000);
  await assert.rejects(() => withTrackerBackoff(async () => { throw Object.assign(new Error("always"), { status: 429 }); }, { sleep, maxAttempts: 3 }), /always/);
  sleeps.length = 0;
  await assert.rejects(() => withTrackerBackoff(async () => { throw Object.assign(new Error("daily"), { status: 429, code: "SIMKL_DAILY_LIMIT", retryAfter: 1 }); }, { sleep }), /daily/);
  await assert.rejects(() => withTrackerBackoff(async () => { throw Object.assign(new Error("hour"), { status: 429, retryAfter: 3600 }); }, { sleep, maxWaitMs: 120_000 }), /hour/);
  await assert.rejects(() => withTrackerBackoff(async () => { throw Object.assign(new Error("bad request"), { status: 400 }); }, { sleep }), /bad request/);
  assert.deepEqual(sleeps, [], "none of those waited");
});

test("a 429 mid-list backs off and the list still completes", async () => {
  const sleeps = [];
  let failed = false;
  const rows = await readTraktWatchedList({}, "movies", { sleep: async (ms) => { sleeps.push(ms); }, fetchPage: async (_c, _t, n) => {
    if (n === 2 && !failed) { failed = true; throw Object.assign(new Error("rate"), { status: 429, retryAfter: 2 }); }
    return page([movieRow(n)], { number: n, pageCount: 2, itemCount: 2 });
  } });
  assert.deepEqual([rows.length, sleeps], [2, [2000]]);
});

// ---- the diff ----
const snapshot = ({ playstate = [], history = [] } = {}) => ({ tenantId: "t", playstate, history, progress: [], queryCount: 3 });
const mv = (tmdb, state = "watched", extra = {}) => ({ media_type: "movie", title: `Movie ${tmdb}`, tmdb_id: String(tmdb), state, last_source: "manual", updated_at: 5, watched_at: at(3), ...extra });
const ep = (tvdb, season, episode, state = "watched", extra = {}) => ({ media_type: "episode", title: `Show ${tvdb}`, tvdb_id: String(tvdb), season, episode, state, last_source: "manual", updated_at: 5, watched_at: at(4), ...extra });
const diff = (snap, read, options = {}) => planTrackerDiff({ plekt: plektWatchedItems(snap), read: { entries: [], uncertain: [], ...read }, ...options });

test("diff: present items are not sent, missing ones are, with Plekt's watched date", () => {
  const result = diff(snapshot({ playstate: [mv(1), mv(2), ep(7, 1, 1), ep(7, 1, 2)] }), { entries: [{ type: "movie", ids: { tmdb: "1" } }, { type: "episode", ids: { tvdb: "7" }, season: 1, episode: 1 }] });
  assert.deepEqual([result.present, result.missing.length], [2, 2]);
  assert.deepEqual(result.missing.map((item) => [item.type, item.season ?? null, item.episode ?? null, item.watchedAt]), [["movie", null, null, at(3)], ["episode", 1, 2, at(4)]]);
});

test("diff: presence is any play, so a different date or an old play still counts as present", () => {
  const result = diff(snapshot({ playstate: [mv(1, "watched", { watched_at: at(20) })] }), { entries: [{ type: "movie", ids: { tmdb: "1" }, watchedAt: Date.parse("2001-01-01") }] });
  assert.deepEqual([result.present, result.missing.length], [1, 0]);
});

test("diff: an ID-only match on any shared verified id counts as present (imdb on the tracker, tmdb and imdb in Plekt)", () => {
  const result = diff(snapshot({ playstate: [mv(1, "watched", { imdb_id: "tt11" })] }), { entries: [{ type: "movie", ids: { imdb: "tt11" } }] });
  assert.deepEqual([result.present, result.missing.length], [1, 0]);
});

test("diff: episodes match on show ids plus season and episode only; a movie and a show sharing a TMDB number never meet", () => {
  const snap = snapshot({ playstate: [mv(100), ep(7, 2, 5), ep(7, 2, 6)] });
  const result = diff(snap, { entries: [
    { type: "episode", ids: { tmdb: "100" }, season: 2, episode: 5 }, // a SHOW with TMDB 100: not the movie, not tvdb 7
    { type: "episode", ids: { tvdb: "7" }, season: 2, episode: 5 },   // right show and coordinate: present
    { type: "episode", ids: { tvdb: "7" }, season: 3, episode: 6 },   // right show, other season: not present
  ] });
  assert.deepEqual(result.missing.map((item) => [item.type, item.season ?? null, item.episode ?? null]), [["movie", null, null], ["episode", 2, 6]]);
  assert.equal(result.present, 1);
});

test("diff: an episode-scope id on a Plekt row is never compared with a series id", () => {
  // Plekt holds 900 as an episode-level id (the provider reports it as such); the tracker has a SHOW whose tvdb id is 900.
  const snap = snapshot({ playstate: [ep(900, 1, 1, "watched", { tvdb_id: "900" })] });
  const plekt = plektWatchedItems({ ...snap, history: [] });
  assert.equal(plekt.items.length, 1);
  const result = planTrackerDiff({ plekt, read: { entries: [{ type: "episode", ids: { tvdb: "901" }, season: 1, episode: 1 }], uncertain: [] } });
  assert.equal(result.missing.length, 1, "a different show's S01E01 never satisfies it");
});

test("diff: contradicting ids on a candidate and unknown Simkl items are unresolved, never sent", () => {
  const result = diff(snapshot({ playstate: [mv(1, "watched", { imdb_id: "tt1" }), mv(2), ep(8, 1, 1)] }), {
    entries: [{ type: "movie", ids: { tmdb: "1", imdb: "tt999" } }],
    uncertain: [{ type: "movie", ids: { tmdb: "2" }, reason: "rating_watch_ambiguity" }, { type: "show", ids: { tvdb: "8" }, reason: "episode_mapping_required" }],
  });
  assert.equal(result.missing.length, 0);
  assert.deepEqual(result.unresolvedByReason, { tracker_ambiguous: 3 });
});

test("diff: an id-less duplicate of a movie Plekt already holds with ids is not a 'no verified ID' hold", () => {
  const withIds = { media_type: "movie", title: "2 Fast 2 Furious", tmdb_id: "584", imdb_id: "tt0322259", state: "watched", last_source: "jellyfin", updated_at: 5, watched_at: at(3) };
  const duplicate = { media_type: "movie", title: "2 Fast 2 Furious", state: "watched", last_source: "plex", updated_at: 6, watched_at: at(3) };
  const result = diff(snapshot({ playstate: [withIds, duplicate] }), { entries: [{ type: "movie", ids: { tmdb: "584" } }] });
  assert.equal(result.unresolvedByReason?.no_verified_id ?? 0, 0);
  assert.equal(result.present, 1);
  // A different title with no ids is still reported.
  const lone = diff(snapshot({ playstate: [withIds, { ...duplicate, title: "Another Movie" }] }), { entries: [{ type: "movie", ids: { tmdb: "584" } }] });
  assert.equal(lone.unresolvedByReason.no_verified_id, 1);
});

test("diff: id-less, undated, unwatched and uncertain-identity Plekt items are unresolved or ignored, never sent", () => {
  const snap = snapshot({ playstate: [
    { media_type: "movie", title: "No ids", state: "watched", last_source: "plex", updated_at: 5, watched_at: at(2) },
    mv(3, "watched", { watched_at: null }), mv(4, "unwatched"),
    mv(5, "watched", { title: "Same Title" }), mv(6, "watched", { title: "Same Title", tmdb_id: "", imdb_id: "tt6" }),
  ] });
  const result = diff(snap, {});
  assert.deepEqual(result.missing.map((item) => item.title), [], "nothing is sendable");
  assert.equal(result.unresolvedByReason.no_verified_id, 1);
  assert.equal(result.unresolvedByReason.no_watched_date, 1);
  assert.equal(result.unresolvedByReason.ambiguous_identity, 1, "the same-title candidates count as one held item");
});

test("diff: items with a write open in normal sync are held and reported, not planned", () => {
  const held = makeHeld([{ type: "movie", ids: { tmdb: "1" } }, { type: "episode", ids: { tvdb: "7" }, season: 1, episode: 1 }]);
  const result = diff(snapshot({ playstate: [mv(1), mv(2), ep(7, 1, 1), ep(7, 1, 2)] }), {}, { held });
  assert.deepEqual(result.missing.map((item) => item.label), ["Movie 2", "Show 7 S01E02"]);
  assert.equal(result.unresolvedByReason.pending_write, 2);
});

test("diff: no plan can contain a removal, unwatch or date change", () => {
  const result = diff(snapshot({ playstate: [mv(1, "unwatched"), mv(2)] }), { entries: [{ type: "movie", ids: { tmdb: "1" } }, { type: "movie", ids: { tmdb: "99" } }] });
  assert.deepEqual(Object.keys(result).sort(), ["chunks", "missing", "plektWatched", "present", "trackerItems", "unresolved", "unresolvedByReason"]);
  assert.deepEqual(result.missing.map((item) => item.label), ["Movie 2"], "a tracker-only play and a Plekt unwatch plan nothing");
  const source = ["syncWizardTrackerDiff", "syncWizardTrackerOps", "syncWizardTrackers"].map((name) => fs.readFileSync(new URL(`../server/src/utils/${name}.js`, import.meta.url), "utf8")).join("\n");
  assert.match(source, /canonicalReplay: false/, "the Trakt write must not remove before it adds");
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /"unwatched"\s*[,)]|unwatchedWrite|removeTraktHistory|history\/remove|\bunwatch\(/, "no removal call exists in the tracker stage");
});

// ---- the stage over the real tenant database, fake trackers ----
const world = { conn: {}, remote: {}, uncertain: {}, intents: {}, readFail: {}, reads: [], windows: [], writes: [], failWrite: new Set(), noLand: new Set(), notFound: new Set(), lookup: new Set(), lookupFail: false, windowUnavailable: false };
const connection = (id, provider) => ({ id, provider, status: "connected", remoteUserId: `u-${id}`, remoteUsername: `user-${id}`, baselineComplete: true });
const resetWorld = () => {
  for (const table of ["watch_history", "playstate", "tracker_write_intents", "tracker_item_state"]) db.prepare(`DELETE FROM ${table}`).run();
  Object.assign(world, { conn: { trakt: connection("tc1", "trakt"), simkl: connection("sc1", "simkl") }, remote: { trakt: [], simkl: [] }, uncertain: { trakt: [], simkl: [] }, intents: { trakt: [], simkl: [] }, readFail: {}, windowUnavailable: false });
  world.reads.length = 0; world.windows.length = 0; world.writes.length = 0; world.failWrite.clear(); world.noLand.clear(); world.notFound.clear(); world.lookup.clear(); world.lookupFail = false;
};
const ops = {
  connection: (provider) => world.conn[provider] || null,
  readWatched: async (provider) => {
    world.reads.push(provider);
    if (world.readFail[provider]) throw Object.assign(new Error(`${provider} read failed`), { code: world.readFail[provider] });
    return { provider, complete: true, entries: [...world.remote[provider]], uncertain: [...world.uncertain[provider]], unidentified: 0 };
  },
  readWindow: async (provider, _connection, items) => { if (world.windowUnavailable || provider !== "trakt") return null; world.windows.push(items.map((item) => item.key)); return [...world.remote[provider]]; },
  translator: async () => (media) => media,
  write: async (provider, items) => {
    world.writes.push({ provider, items: items.map((item) => ({ key: item.key, watchedAt: item.watchedAt, type: item.type })) });
    return items.map((item) => {
      if (world.notFound.has(item.key)) return { key: item.key, status: "not_found", detail: "Simkl did not match this batch item" };
      if (world.failWrite.has(item.key)) return { key: item.key, status: "failed", detail: "tracker rejected the play" };
      if (!world.noLand.has(item.key)) world.remote[provider].push({ type: item.type, ids: item.ids, ...(item.type === "episode" ? { season: item.season, episode: item.episode } : {}) });
      return { key: item.key, status: "success", detail: "" };
    });
  },
  openIntents: (provider) => world.intents[provider] || [],
  ownedIntents: ownedTrackerIntents,
  settleOwnedIntent: settleOwnedTrackerIntent,
  // Simkl's per-title lookup: a play is shown when the tracker holds it (written, or watched but off the list).
  lookupWatched: async (provider, _connection, items) => {
    if (provider !== "simkl") return null;
    if (world.lookupFail) throw new Error("lookup unavailable");
    const has = (item) => world.lookup.has(item.key) || world.remote.simkl.some((e) => e.type === item.type && Object.entries(e.ids).some(([k, v]) => item.ids[k] === v) && (item.type !== "episode" || (e.season === item.season && e.episode === item.episode)));
    return new Set(items.filter(has).map((item) => item.key));
  },
};
const real = () => ({ readRevision: () => { refreshDataVersion(); return getDataVersion(); }, readSnapshot: () => readReconciliationSnapshot(db, { tenantId: "t" }) });
const movie = (tmdb) => ({ type: "movie", title: `Movie ${tmdb}`, ids: { tmdb: String(tmdb) }, isValid: true });
const episode = (tvdb, season, number) => ({ type: "episode", title: `Show ${tvdb}`, showTitle: `Show ${tvdb}`, ids: { tvdb: String(tvdb) }, season, episode: number, isValid: true });
const plektWatches = async (media, when = at(3), extra = {}) => {
  await insertWatchRecord(mediaToWatchRecord({ ...media, watched_at: when, ...extra }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...media, source: "plex" }, "watched", when, { skipInvalidate: true });
};
const plektRows = () => JSON.stringify({ history: db.prepare("SELECT id, media_key, watched_at, sync_action FROM watch_history ORDER BY id").all(), playstate: db.prepare("SELECT media_key, state, updated_at FROM playstate ORDER BY media_key").all() });
const handlersWith = (extra = {}) => createTrackerHandlers({ ops, assertLease: () => {}, batchSize: 2, readCacheMs: 600_000, ...extra });
test.afterEach(() => { const active = store.getActiveWizardRun(); if (active) store.cancelWizardRun(active.id); });

async function prepare({ trackers = { trakt: true, simkl: true }, handlerOptions, batchSize = 10, isCancelled } = {}) {
  const run = store.createWizardRun({ scope: { ...scopeOf([["s1", "lib"]]), trackers } });
  assert.ok(store.setWizardStage(run.id, "trackers", "queued"));
  const handlers = handlersWith(handlerOptions);
  const { deps } = makeDeps({ adapters: {}, handlers: { trackers: handlers }, isCancelled, batchSize });
  Object.assign(deps, real());
  const preview = await runWizardStage({ runId: run.id, stage: "trackers" }, deps);
  assert.equal(preview.status, "preview_ready");
  return { run, deps, handlers, previewId: preview.previewId, preview: store.getPreview(preview.previewId) };
}
const applyNow = (t) => runWizardStage({ runId: t.run.id, stage: "trackers", mode: "apply" }, t.deps);
const applyAll = (t) => { approveWizardPreview(t.run.id, t.previewId); return applyNow(t); };
const finish = (t) => { store.cancelWizardRun(t.run.id); resetWorld(); };

async function standard() {
  resetWorld();
  for (const tmdb of [1, 2, 3]) await plektWatches(movie(tmdb), at(tmdb));
  await plektWatches(episode(7, 1, 1), at(10));
  world.remote.trakt.push({ type: "movie", ids: { tmdb: "1" } });
  world.remote.simkl.push({ type: "movie", ids: { tmdb: "2" } });
  return prepare();
}

test("preview: per tracker counts and items, nothing written; the stage is registered in the runtime", async () => {
  const t = await standard();
  const [trakt, simkl] = t.preview.summary.trackers;
  assert.deepEqual([trakt.provider, trakt.trackerItems, trakt.plektWatched, trakt.present, trakt.missing, trakt.batches], ["trakt", 1, 4, 1, 3, 2]);
  assert.deepEqual([simkl.provider, simkl.present, simkl.missing], ["simkl", 1, 3]);
  assert.equal("items" in trakt, false, "the plays are the stored actions, paged through the actions route; no capped copy sits in the summary");
  const traktPlays = store.listWizardActionItems(t.run.id, { stage: "trackers", status: "tracker_writes", connectionId: "tc1" });
  assert.deepEqual(traktPlays.items.map((i) => i.title), ["Movie 2", "Movie 3", "Show 7 S01E01"]);
  assert.deepEqual([t.preview.summary.writes, t.preview.summary.removals, t.preview.summary.excludedTrackers], [6, 0, []]);
  assert.deepEqual(world.writes, [], "the preview writes nothing");
  assert.equal(store.actionCounts(t.run.id, "trackers").trackers.pending, 6, "one action per play");
  const { hasWizardStageHandlers } = await import("../server/src/utils/syncWizardRuntime.js");
  assert.equal(hasWizardStageHandlers("trackers"), true);
  finish(t);
});

test("apply: checkpointed batches dated with Plekt's watched_at, read back, Plekt untouched, every play added once", async () => {
  const t = await standard();
  const before = plektRows();
  const result = await applyAll(t);
  assert.deepEqual([result.status, result.succeeded, result.failed], ["done", 6, 0]);
  assert.deepEqual(world.writes.map((w) => [w.provider, w.items.length]), [["trakt", 2], ["trakt", 1], ["simkl", 1], ["simkl", 2]], "approved actions are grouped into requests of up to the group size");
  assert.deepEqual(world.writes[0].items.map((i) => i.watchedAt), [at(2), at(3)]);
  assert.equal(world.writes[1].items[0].watchedAt, at(10));
  assert.deepEqual(world.remote.trakt.length, 4);
  assert.equal(plektRows(), before, "Plekt is unchanged");
  const outcomes = store.listActionsByStatus(t.previewId, "succeeded").map((a) => a.outcome.readback);
  assert.ok(outcomes.every((o) => ["history_window", "full_history", "simkl_watched_lookup"].includes(o)));
  assert.equal(outcomes.filter((o) => o === "simkl_watched_lookup").length, 3, "Simkl is read back with its own per-title watched lookup");
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "done");
  finish(t);
});

test("apply twice sends nothing more: presence is rechecked and the tracker already has every play", async () => {
  const t = await standard();
  await applyAll(t);
  const sent = world.writes.length;
  store.cancelWizardRun(t.run.id);
  const rerun = await prepare();
  assert.deepEqual([rerun.preview.summary.writes, rerun.preview.summary.trackers.map((tr) => tr.missing)], [0, [0, 0]]);
  assert.equal(world.writes.length, sent);
  finish(rerun);
});

test("approving three plays by action id sends exactly those three, however large the batch size", async () => {
  resetWorld();
  for (let tmdb = 1; tmdb <= 8; tmdb += 1) await plektWatches(movie(tmdb), at(tmdb));
  const t = await prepare({ trackers: { trakt: true, simkl: false }, handlerOptions: { batchSize: 100 } });
  const pending = store.listActionsByStatus(t.previewId, "pending");
  assert.equal(pending.length, 8);
  const chosen = [pending[1], pending[4], pending[6]];
  approveWizardPreview(t.run.id, t.previewId, { actionIds: chosen.map((a) => a.id) });
  const result = await applyNow(t);
  assert.deepEqual([result.status, result.succeeded, result.held], ["partial", 3, 5]);
  assert.deepEqual(world.writes.flatMap((w) => w.items.map((i) => i.key)).sort(), chosen.map((a) => a.payload.item.key).sort());
  assert.equal(world.writes.length, 1, "one request for the three approved plays");
  finish(t);
});

test("partial approval: approving one tracker sends only its plays and holds the other", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["tc1"] });
  const result = await applyNow(t);
  assert.deepEqual([result.status, result.succeeded, result.held], ["partial", 3, 3]);
  assert.deepEqual([...new Set(world.writes.map((w) => w.provider))], ["trakt"]);
  assert.equal(store.getPreview(t.previewId).status, "current");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").length, 0, "held actions are never skipped");
  const [firstSimkl] = store.listActionsByStatus(t.previewId, "pending");
  approveWizardPreview(t.run.id, t.previewId, { actionIds: [firstSimkl.id] });
  const next = await applyNow(t);
  assert.deepEqual([next.status, next.succeeded, next.held], ["partial", 1, 2]);
  assert.equal(world.writes.at(-1).provider, "simkl");
  finish(t);
});

test("a tracker whose history cannot be read completely is excluded, never treated as empty; the other still runs", async () => {
  resetWorld();
  await plektWatches(movie(1));
  world.readFail.trakt = TRACKER_READ_INCOMPLETE;
  const t = await prepare();
  assert.deepEqual(t.preview.summary.excludedTrackers.map((e) => [e.provider, e.reason]), [["trakt", "incomplete_read"]]);
  assert.deepEqual(t.preview.summary.trackers.map((tr) => tr.provider), ["simkl"]);
  await applyAll(t);
  assert.deepEqual(world.writes.map((w) => w.provider), ["simkl"], "nothing went to the unreadable tracker");
  finish(t);
});

test("trackers that are disconnected, not baselined or out of scope are excluded or skipped", async () => {
  resetWorld();
  await plektWatches(movie(1));
  world.conn.trakt.status = "reauth_required";
  world.conn.simkl.baselineComplete = false;
  const t = await prepare();
  assert.deepEqual(t.preview.summary.excludedTrackers.map((e) => [e.provider, e.reason]), [["trakt", "not_connected"], ["simkl", "baseline_pending"]]);
  assert.equal(t.preview.summary.writes, 0);
  finish(t);
  const only = await prepare({ trackers: { trakt: false, simkl: false } });
  assert.deepEqual([only.preview.summary.trackers, only.preview.summary.excludedTrackers], [[], []]);
  finish(only);
});

test("a write the tracker rejects fails only that play with its reason; the others in the request succeed; a rebuilt preview retries only it", async () => {
  const t = await standard();
  const failing = store.listWizardActionItems(t.run.id, { stage: "trackers", status: "tracker_writes", connectionId: "tc1" }).items[0].title; // Movie 2
  world.failWrite.add(`movie:tmdb2:`);
  const result = await applyAll(t);
  assert.deepEqual([result.failed, result.succeeded], [1, 5], "one rejected play, five others unaffected");
  const failed = store.listActionsByStatus(t.previewId, "failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /Trakt did not accept this play: tracker rejected the play/);
  assert.equal(failed[0].payload.item.key, "movie:tmdb2:");
  assert.equal(failing, "Movie 2");
  world.failWrite.clear();
  const rebuilt = await runWizardStage({ runId: t.run.id, stage: "trackers" }, t.deps);
  assert.equal(rebuilt.status, "preview_ready");
  const preview = store.getPreview(rebuilt.previewId);
  assert.deepEqual(store.listWizardActionItems(t.run.id, { stage: "trackers", status: "tracker_writes", connectionId: "tc1", previewId: rebuilt.previewId }).items.map((i) => i.title), ["Movie 2"], "only the play the tracker still lacks is planned");
  finish(t);
});

test("a play the tracker accepts but does not show is a readback mismatch, not a success", async () => {
  const t = await standard();
  world.noLand.add("movie:tmdb2:");
  const result = await applyAll(t);
  assert.ok(result.failed >= 1);
  assert.equal(store.listActionsByStatus(t.previewId, "failed")[0].error, "readback_mismatch");
  finish(t);
});

test("an unreadable readback fails the action as unverified instead of guessing", async () => {
  const t = await standard();
  const handlers = handlersWith({ ops: { ...ops, readWindow: async () => { throw new Error("history unavailable"); }, readWatched: async (provider) => { if (world.writes.length) throw new Error("read broke"); return ops.readWatched(provider); } } });
  t.deps.handlers.trackers = handlers;
  const result = await applyAll(t);
  assert.ok(result.failed >= 1);
  assert.ok(store.listActionsByStatus(t.previewId, "failed").every((a) => ["readback_unavailable"].includes(a.error) || /recheck_failed/.test(a.error)));
  finish(t);
});

test("resume mid-batch: an in-flight batch that landed is settled by readback and never sent twice", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["tc1"] });
  const [landed] = store.listActionsByStatus(t.previewId, "pending", { released: true });
  assert.ok(store.markActionInFlight(landed.id));
  for (const item of [landed.payload.item]) world.remote.trakt.push({ type: item.type, ids: item.ids, ...(item.type === "episode" ? { season: item.season, episode: item.episode } : {}) });
  const result = await applyNow(t);
  assert.equal(result.status, "partial");
  assert.equal(store.listActionsByStatus(t.previewId, "succeeded").some((a) => a.id === landed.id), true);
  assert.equal(world.writes.flatMap((w) => w.items.map((i) => i.key)).filter((key) => key === landed.payload.item.key).length, 0, "the landed play was not sent again");
  finish(t);
});

test("resume mid-batch: an in-flight batch that did not land is retried once, and a half-landed one sends only the rest", async () => {
  const t = await standard();
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["tc1"] });
  const [first, second] = store.listActionsByStatus(t.previewId, "pending", { released: true });
  assert.ok(store.markActionInFlight(first.id));
  assert.ok(store.markActionInFlight(second.id));
  const [half, other] = [first.payload.item, second.payload.item];
  world.remote.trakt.push({ type: half.type, ids: half.ids });
  const result = await applyNow(t);
  assert.equal(result.status, "partial");
  const sentKeys = world.writes.flatMap((w) => w.items.map((i) => i.key));
  assert.equal(sentKeys.includes(half.key), false, "the play that already landed is not repeated");
  assert.equal(sentKeys.filter((key) => key === other.key).length, 1, "the missing play is sent exactly once");
  assert.equal(store.listActionsByStatus(t.previewId, "failed").length, 0);
  finish(t);
});

test("normal sync dispatching an item concurrently: an open write holds it, reported and not sent", async () => {
  const t = await standard();
  world.intents.trakt = [{ type: "movie", ids: { tmdb: "3" } }]; // appeared after the preview
  const result = await applyAll(t);
  assert.equal(result.status, "done");
  const sent = world.writes.filter((w) => w.provider === "trakt").flatMap((w) => w.items.map((i) => i.key));
  assert.equal(sent.some((key) => key.startsWith("movie:tmdb3")), false);
  assert.deepEqual(sent.length, 2);
  finish(t);
});

test("preview reports items normal sync already has open as pending_write unresolved", async () => {
  resetWorld();
  await plektWatches(movie(1)); await plektWatches(movie(2));
  world.intents.simkl = [{ type: "movie", ids: { tmdb: "2" } }];
  const t = await prepare({ trackers: { trakt: false, simkl: true } });
  assert.equal(t.preview.summary.trackers[0].missing, 1);
  assert.deepEqual(t.preview.summary.unresolved.map((u) => [u.provider, u.reason, u.title]), [["simkl", "pending_write", "Movie 2"]]);
  finish(t);
});

test("an item changed in Plekt after the preview (unwatched) is dropped at its batch, not sent", async () => {
  const t = await standard();
  await upsertPlaystateForMedia({ ...movie(2), source: "manual" }, "unwatched", new Date().toISOString(), { skipInvalidate: true });
  const result = await applyAll(t);
  assert.equal(result.status, "done");
  assert.equal(world.writes.flatMap((w) => w.items).some((i) => i.key.startsWith("movie:tmdb2")), false);
  finish(t);
});

test("a tracker connection switched to another account after the preview is skipped", async () => {
  const t = await standard();
  world.conn.trakt = { ...world.conn.trakt, remoteUserId: "someone-else" };
  const result = await applyAll(t);
  assert.equal(result.status, "done");
  assert.equal(world.writes.some((w) => w.provider === "trakt"), false);
  assert.ok(store.listActionsByStatus(t.previewId, "skipped").every((a) => a.error === "connection_changed" || a.payload.provider === "simkl" === false));
  finish(t);
});

// ---- settled telemetry and intents (real tenant database) ----
const pendingTelemetry = () => {
  const structured = createDispatchTelemetry({ origin: "plex", status: "pending", targets: [{ target: "trakt", kind: "watched", status: "pending", detail: "Queued" }, { target: "simkl", kind: "watched", status: "failed", detail: "Simkl failed" }] });
  return serializeDispatchTelemetry(structured);
};

test("sent plays settle the history row's tracker telemetry so normal sync does not retry them; other targets and rows are untouched", async () => {
  resetWorld();
  const telemetry = pendingTelemetry();
  await plektWatches(movie(1), at(3), { syncDispatchTelemetry: telemetry.text, syncDispatchJson: telemetry.json });
  await plektWatches(movie(2), at(4), { syncDispatchTelemetry: telemetry.text, syncDispatchJson: telemetry.json });
  const item = { type: "movie", ids: { tmdb: "1" } };
  assert.equal(settleTrackerTelemetry("trakt", item), 1);
  const rows = db.prepare("SELECT tmdb_id, sync_dispatch_telemetry AS text, sync_dispatch_json AS json FROM watch_history ORDER BY tmdb_id").all();
  assert.match(rows[0].text, /trakt status: success/i);
  assert.match(rows[0].text, /simkl status: failed/i, "only the sent tracker changes");
  assert.equal(JSON.parse(rows[0].json).targets.find((target) => target.target === "trakt").status, "success");
  assert.match(rows[1].text, /trakt status: pending/i, "another item is untouched");
  assert.equal(settleTrackerTelemetry("trakt", item), 0, "already settled: no second change");
  resetWorld();
});

test("the default apply path settles telemetry for exactly the plays the tracker accepted", async () => {
  resetWorld();
  const telemetry = pendingTelemetry();
  await plektWatches(movie(1), at(3), { syncDispatchTelemetry: telemetry.text, syncDispatchJson: telemetry.json });
  await plektWatches(movie(2), at(4), { syncDispatchTelemetry: telemetry.text, syncDispatchJson: telemetry.json });
  const t = await prepare({ trackers: { trakt: true, simkl: false }, batchSize: 10 });
  world.failWrite.add("movie:tmdb2:");
  await applyAll(t);
  const status = (tmdb) => db.prepare("SELECT sync_dispatch_telemetry AS text FROM watch_history WHERE tmdb_id=?").get(tmdb).text.match(/trakt status: (\w+)/i)?.[1];
  assert.equal(status("1"), "success");
  assert.equal(status("2"), "pending", "a rejected play stays as it was");
  finish(t);
});

test("open and just-settled tracker intents are read per connection and match by type-scoped verified ids", () => {
  resetWorld();
  const conn = { id: "tc1", remoteUserId: "u-tc1" };
  createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: "movie", ids: { tmdb: 31 }, watched_at: at(5) }, action: "watched" });
  createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: "episode", ids: { tvdb: 7 }, season: 1, episode: 4, watched_at: at(5) }, action: "watched" });
  const settled = createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: "movie", ids: { tmdb: 32 }, watched_at: at(5) }, action: "watched" });
  db.prepare("UPDATE tracker_write_intents SET status='settled', settled_at=? WHERE id=?").run(Date.now() - 3 * 3600_000, settled.id);
  createTrackerWriteIntent({ provider: "trakt", connection: { id: "other", remoteUserId: "x" }, media: { type: "movie", ids: { tmdb: 33 }, watched_at: at(5) }, action: "watched" });
  const held = makeHeld(openTrackerIntents("trakt", conn));
  assert.deepEqual([
    held({ type: "movie", ids: { tmdb: "31" } }), held({ type: "episode", ids: { tvdb: "7" }, season: 1, episode: 4 }), held({ type: "episode", ids: { tvdb: "7" }, season: 1, episode: 5 }),
    held({ type: "episode", ids: { tmdb: "31" }, season: 1, episode: 4 }), held({ type: "movie", ids: { tmdb: "32" } }), held({ type: "movie", ids: { tmdb: "33" } }),
  ], [true, true, false, false, false, false]);
  assert.deepEqual(openTrackerIntents("trakt", { id: "tc1", remoteUserId: "wrong-account" }), []);
  resetWorld();
});

// ---- tenant isolation ----
test("tracker plans and open writes are per tenant: one tenant's Plekt state and intents never reach another's preview", async () => {
  resetWorld();
  const [bob, carol] = users;
  const bobRun = await runWithUserContext(bob, async () => { resetWorld(); await plektWatches(movie(70)); return prepare({ trackers: { trakt: true, simkl: false } }); });
  assert.deepEqual(bobRun.preview.summary.trackers.map((tr) => tr.missing), [1]);
  const carolRun = await runWithUserContext(carol, async () => { resetWorld(); return prepare({ trackers: { trakt: true, simkl: false } }); });
  assert.deepEqual(carolRun.preview.summary.trackers.map((tr) => [tr.plektWatched, tr.missing]), [[0, 0]], "carol's Plekt has no watch");
  assert.equal(runWithUserContext(carol, () => store.getCurrentPreview(bobRun.run.id, "trackers")), null);
  assert.equal(runWithUserContext(bob, () => store.getCurrentPreview(carolRun.run.id, "trackers")), null);
  runWithUserContext(bob, () => {
    createTrackerWriteIntent({ provider: "trakt", connection: { id: "tcB", remoteUserId: "ub" }, media: { type: "movie", ids: { tmdb: 70 }, watched_at: at(5) }, action: "watched" });
    assert.equal(openTrackerIntents("trakt", { id: "tcB", remoteUserId: "ub" }).length, 1);
  });
  runWithUserContext(carol, () => assert.equal(openTrackerIntents("trakt", { id: "tcB", remoteUserId: "ub" }).length, 0));
  runWithUserContext(bob, () => store.cancelWizardRun(bobRun.run.id));
  runWithUserContext(carol, () => store.cancelWizardRun(carolRun.run.id));
  runWithUserContext(bob, () => resetWorld());
});

// ---- play date follows the connection's prefer-earliest setting ----
test("the play date is Plekt's earliest watch when the connection prefers earlier dates, else the newest", async () => {
  resetWorld();
  await plektWatches(movie(1), at(5));
  await insertWatchRecord(mediaToWatchRecord({ ...movie(1), watched_at: at(9) }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...movie(1), source: "plex" }, "watched", at(9), { skipInvalidate: true });
  world.conn.simkl.preferEarlierWatchedDate = false;
  const t = await prepare();
  const dateOf = (provider) => store.listActionsByStatus(t.previewId, "pending").find((a) => a.payload.provider === provider).payload.item.watchedAt;
  assert.deepEqual([dateOf("trakt"), dateOf("simkl")], [at(5), at(9)]);
  assert.deepEqual(t.preview.summary.trackers.map((tr) => tr.dateRule), ["earliest", "newest"]);
  finish(t);
});

// ---- wizard-owned intents ----
const connRow = () => db.prepare(`INSERT OR REPLACE INTO tracker_connections (id,provider,status,remote_user_id,client_id,client_secret_ciphertext,client_secret_iv,client_secret_tag,
  access_token_ciphertext,access_token_iv,access_token_tag,refresh_token_ciphertext,refresh_token_iv,refresh_token_tag,created_at,updated_at)
  VALUES ('tc1','trakt','connected','u-tc1','c','x','x','x','x','x','x','x','x','x',1,1)`).run();
const owned = (conn, key) => createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: "movie", ids: { tmdb: 41 }, watched_at: at(5) }, action: "watched", logicalKey: `wizard:${conn.id}:${key}`, dueAt: Date.now() - 1000 });

test("the normal worker never picks up wizard-owned intents, even a due retry", () => {
  resetWorld();
  const conn = { id: "tc1", remoteUserId: "u-tc1" };
  const mine = owned(conn, "movie:tmdb41:");
  createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: "movie", ids: { tmdb: 42 }, watched_at: at(5) }, action: "watched", dueAt: Date.now() - 1000 });
  connRow();
  db.prepare("UPDATE tracker_write_intents SET status='retry' WHERE id=?").run(mine.id);
  const due = listDueTrackerWriteIntents(Date.now(), 50, "trakt");
  assert.equal(due.some((row) => row.id === mine.id), false);
  assert.equal(due.length >= 1, true, "ordinary intents are still picked up");
  assert.equal(openTrackerIntents("trakt", conn).some((m) => m.ids.tmdb === "41"), false, "an owned intent does not hold its own item");
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  resetWorld();
});

test("owned intents left by a failure or restart are settled by readback: present settled, absent pending again, unknown held, never resent blindly", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.trakt;
  const [a, b] = store.listActionsByStatus(t.previewId, "pending").filter((x) => x.payload.provider === "trakt").map((x) => x.payload.item);
  const ia = owned(conn, a.key); const ib = owned(conn, b.key);
  db.prepare("UPDATE tracker_write_intents SET status='uncertain' WHERE id IN (?,?)").run(ia.id, ib.id);
  world.remote.trakt.push({ type: a.type, ids: a.ids }); // a landed, b did not
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["tc1"] });
  await applyNow(t);
  const status = (id) => db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(id).status;
  assert.equal(status(ia.id), "settled");
  assert.equal(status(ib.id), "pending", "absent: ready to send again, by the wizard only");
  const sent = world.writes.flatMap((w) => w.items.map((i) => i.key));
  assert.equal(sent.includes(a.key), false);
  assert.equal(sent.filter((k) => k === b.key).length, 1);
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  finish(t);
});

test("when the readback cannot be read, owned intents are held for review and the action fails instead of resending", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.trakt;
  const [firstAction] = store.listActionsByStatus(t.previewId, "pending");
  const intent = owned(conn, firstAction.payload.item.key);
  db.prepare("UPDATE tracker_write_intents SET status='uncertain' WHERE id=?").run(intent.id);
  world.readFail.trakt = "BROKEN";
  t.deps.handlers.trackers = handlersWith({ readCacheMs: 0 });
  approveWizardPreview(t.run.id, t.previewId, { connectionIds: ["tc1"] });
  const result = await applyNow(t);
  assert.ok(result.failed >= 1);
  assert.equal(db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(intent.id).status, "review");
  assert.equal(world.writes.length, 0);
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  finish(t);
});

// ---- finishing a stage with unapproved actions ----
const { finishWizardStage, completeWizardRun } = await import("../server/src/utils/syncWizardEngine.js");

test("finish stage: unapproved plays stay unsent, are recorded as not applied in the Summary, and the run moves on", async () => {
  const t = await standard();
  const [one] = store.listActionsByStatus(t.previewId, "pending");
  approveWizardPreview(t.run.id, t.previewId, { actionIds: [one.id] });
  const partial = await applyNow(t);
  assert.equal(partial.status, "partial");
  assert.equal(store.getWizardRun(t.run.id).stageStatus, "awaiting_approval");
  const { notApplied } = finishWizardStage(t.run.id);
  assert.equal(notApplied, 5);
  assert.deepEqual([store.getWizardRun(t.run.id).stage, store.getWizardRun(t.run.id).stageStatus], ["trackers", "done"]);
  assert.equal(world.writes.flatMap((w) => w.items).length, 1, "nothing but the approved play was sent");
  assert.equal(store.listActionsByStatus(t.previewId, "skipped").every((a) => a.error === "not_applied"), true);
  assert.equal(store.getPreview(t.previewId).status, "stale");
  store.setWizardStage(t.run.id, "summary", "done");
  const done = completeWizardRun(t.run.id);
  assert.equal(done.summary.notApplied.trackers, 5);
  assert.equal(done.summary.actions.trackers.succeeded, 1);
  resetWorld();
});

test("finish stage is refused while a batch is in flight or the stage job is running, and for stages with nothing to finish", async () => {
  const t = await standard();
  const [one] = store.listActionsByStatus(t.previewId, "pending");
  assert.ok(store.markActionInFlight(one.id));
  assert.throws(() => finishWizardStage(t.run.id), (error) => error.code === "ACTIONS_IN_FLIGHT");
  store.setActionStatus(one.id, "failed", { error: "x" });
  store.setWizardStageStatus(t.run.id, "running");
  assert.throws(() => finishWizardStage(t.run.id), (error) => error.code === "STAGE_RUNNING");
  store.setWizardStage(t.run.id, "scan", "done");
  assert.throws(() => finishWizardStage(t.run.id), (error) => error.code === "STAGE_NOT_FINISHABLE");
  finish(t);
});

// ---- Simkl: titles off the list, not_found, and intents never settled without a readback ----
test("Simkl lookup: a movie Simkl reports watched (though its list omits it) is present; unknown or conflicting answers throw", async () => {
  const sent = [];
  const request = async (_c, _p, { body }) => { sent.push(body); return body.map((title) => ({ type: title.type, ids: title.ids, result: title.ids.imdb === "tt1", list: "completed", seasons: title.type === "show" ? [{ number: 1, episodes: [{ number: 2, watched: title.ids.imdb === "tt1" }] }] : undefined })); };
  const items = [{ key: "a", type: "movie", ids: { imdb: "tt1" } }, { key: "b", type: "movie", ids: { imdb: "tt2" } }, { key: "c", type: "episode", ids: { imdb: "tt1" }, season: 1, episode: 2 }, { key: "d", type: "episode", ids: { imdb: "tt1" }, season: 1, episode: 3 }];
  assert.deepEqual([...await lookupSimklWatched({}, items, { request })].sort(), ["a", "c"]);
  assert.equal(sent.length, 1, "one request for the group");
  await assert.rejects(() => lookupSimklWatched({}, items.slice(0, 1), { request: async () => [{ result: true, list: "completed", ids: { imdb: "tt9" } }] }), /invalid watched lookup/);
  await assert.rejects(() => lookupSimklWatched({}, items.slice(0, 2), { request: async () => [] }), /invalid watched lookup/);
});

test("a title the Simkl list omits but Simkl reports watched is not planned (the live Gabriel's Redemption case)", async () => {
  resetWorld();
  await plektWatches(movie(1)); await plektWatches(movie(2));
  world.lookup.add("movie:tmdb1:");
  const t = await prepare({ trackers: { trakt: false, simkl: true } });
  assert.deepEqual([t.preview.summary.trackers[0].missing, t.preview.summary.trackers[0].present], [1, 1]);
  await applyAll(t);
  assert.deepEqual(world.writes.flatMap((w) => w.items.map((i) => i.key)), ["movie:tmdb2:"]);
  finish(t);
});

test("a lookup that cannot answer excludes the tracker instead of planning blind", async () => {
  resetWorld();
  await plektWatches(movie(1));
  world.lookupFail = true;
  const t = await prepare({ trackers: { trakt: false, simkl: true } });
  assert.deepEqual(t.preview.summary.excludedTrackers.map((e) => [e.provider, e.reason]), [["simkl", "read_failed"]]);
  assert.equal(t.preview.summary.writes, 0);
  finish(t);
});

test("a not_found answer fails only that play with a clear catalog reason, and its owned intent is rejected with it", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.simkl;
  const bad = store.listActionsByStatus(t.previewId, "pending").find((a) => a.payload.provider === "simkl").payload.item;
  const intent = createTrackerWriteIntent({ provider: "simkl", connection: conn, media: { type: bad.type, ids: bad.ids, watched_at: at(5) }, action: "watched", logicalKey: `wizard:${conn.id}:${bad.key}`, dueAt: Date.now() });
  world.notFound.add(bad.key);
  db.prepare("INSERT OR REPLACE INTO tracker_connections (id,provider,status,remote_user_id,client_id,client_secret_ciphertext,client_secret_iv,client_secret_tag,access_token_ciphertext,access_token_iv,access_token_tag,refresh_token_ciphertext,refresh_token_iv,refresh_token_tag,created_at,updated_at) VALUES ('sc1','simkl','connected','u-sc1','c','x','x','x','x','x','x','x','x','x',1,1)").run();
  const result = await applyAll(t);
  assert.equal(result.failed, 1);
  const failed = store.listActionsByStatus(t.previewId, "failed");
  assert.match(failed[0].error, /Simkl could not match this title by its ids \(not in the Simkl catalog\)/);
  const row = db.prepare("SELECT status, last_error FROM tracker_write_intents WHERE id=?").get(intent.id);
  assert.deepEqual([row.status, /catalog/.test(row.last_error)], ["rejected", true]);
  db.prepare("DELETE FROM tracker_connections WHERE id='sc1'").run();
  finish(t);
});

test("an owned intent the write path settled is demoted when the readback does not show the play, and never stays settled", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.trakt;
  const item = store.listActionsByStatus(t.previewId, "pending").find((a) => a.payload.provider === "trakt").payload.item;
  const intent = createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: item.type, ids: item.ids, watched_at: at(5) }, action: "watched", logicalKey: `wizard:${conn.id}:${item.key}`, dueAt: Date.now() });
  db.prepare("UPDATE tracker_write_intents SET status='settled', settled_at=? WHERE id=?").run(Date.now() - 3600_000, intent.id);
  world.noLand.add(item.key); // the tracker accepts it but never shows it
  const result = await applyAll(t);
  assert.ok(result.failed >= 1);
  assert.equal(store.listActionsByStatus(t.previewId, "failed").find((a) => a.payload.item.key === item.key).error, "readback_mismatch");
  const row = db.prepare("SELECT status, last_error FROM tracker_write_intents WHERE id=?").get(intent.id);
  assert.equal(row.status, "rejected");
  assert.match(row.last_error, /does not show this play/);
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  finish(t);
});

test("an unreadable readback leaves an owned intent in review, not settled", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.trakt;
  const item = store.listActionsByStatus(t.previewId, "pending").find((a) => a.payload.provider === "trakt").payload.item;
  const intent = createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: item.type, ids: item.ids, watched_at: at(5) }, action: "watched", logicalKey: `wizard:${conn.id}:${item.key}`, dueAt: Date.now() });
  db.prepare("UPDATE tracker_write_intents SET status='settled', settled_at=? WHERE id=?").run(Date.now(), intent.id);
  // Settled but absent on the tracker: the recheck resets it, the write lands, then the readback cannot be read.
  t.deps.handlers.trackers = handlersWith({ ops: { ...ops, readWindow: async () => { throw new Error("history unavailable"); }, readWatched: async (provider) => { if (world.writes.length) throw new Error("read broke"); return ops.readWatched(provider); } } });
  await applyAll(t);
  assert.equal(db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(intent.id).status, "review");
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  finish(t);
});

test("a settled owned intent for a play the tracker lacks is reset by the recheck so it can really be sent", async () => {
  const t = await standard();
  connRow();
  const conn = world.conn.trakt;
  const item = store.listActionsByStatus(t.previewId, "pending").find((a) => a.payload.provider === "trakt").payload.item;
  const intent = createTrackerWriteIntent({ provider: "trakt", connection: conn, media: { type: item.type, ids: item.ids, watched_at: at(5) }, action: "watched", logicalKey: `wizard:${conn.id}:${item.key}`, dueAt: Date.now() });
  db.prepare("UPDATE tracker_write_intents SET status='settled', settled_at=? WHERE id=?").run(Date.now() - 3600_000, intent.id);
  const result = await applyAll(t);
  assert.equal(result.failed, 0);
  assert.equal(world.writes.flatMap((w) => w.items.map((i) => i.key)).includes(item.key), true, "the play was sent, not skipped as already settled");
  db.prepare("DELETE FROM tracker_connections WHERE id='tc1'").run();
  finish(t);
});

// ---- read-only title lists: plays to add, and ID mismatches with their two values and cause ----
test("diff: an ID mismatch carries both id values per namespace and its cause (contradicts vs the tracker's review list)", async () => {
  const { idMismatchCauseCounts, isIdMismatch } = await import("../server/src/utils/syncWizardUnresolved.js");
  const result = diff(snapshot({ playstate: [mv(1, "watched", { imdb_id: "tt1" }), mv(2)] }), {
    entries: [{ type: "movie", ids: { tmdb: "1", imdb: "tt999" } }],
    uncertain: [{ type: "movie", ids: { tmdb: "2" }, reason: "rating_watch_ambiguity" }],
  });
  const [contradicts, review] = result.unresolved.filter(isIdMismatch);
  assert.deepEqual([contradicts.title, contradicts.cause, contradicts.conflicts], ["Movie 1", "contradicts", [{ namespace: "imdb", plekt: "tt1", tracker: "tt999" }]]);
  assert.deepEqual([review.title, review.cause, review.conflicts], ["Movie 2", "tracker_review", [{ namespace: "tmdb", plekt: "2", tracker: null }]]);
  assert.deepEqual(idMismatchCauseCounts(result.unresolved.map((entry) => ({ ...entry, provider: "simkl" }))), { simkl: { contradicts: 1, tracker_review: 1 } });
  assert.equal(result.missing.length, 0, "reporting only: a mismatch is still never sent");
});

test("the plays-to-add list is not capped at 200: every play is paged, with title, season, episode and ids", async () => {
  resetWorld();
  for (let tmdb = 1; tmdb <= 250; tmdb += 1) await plektWatches(movie(tmdb), at(3));
  await plektWatches(episode(7, 2, 5), at(10));
  const t = await prepare({ trackers: { trakt: true, simkl: false } });
  assert.equal(t.preview.summary.trackers[0].missing, 251);
  const query = { stage: "trackers", status: "tracker_writes", connectionId: "tc1", limit: 200 };
  const first = store.listWizardActionItems(t.run.id, query);
  const second = store.listWizardActionItems(t.run.id, { ...query, offset: 200 });
  assert.deepEqual([first.total, first.items.length, second.items.length], [251, 200, 51], "the paged view reaches past item 200");
  const episodeRow = [...first.items, ...second.items].find((row) => row.episode === 5);
  assert.deepEqual([episodeRow.title, episodeRow.season, episodeRow.episode, episodeRow.ids], ["Show 7 S02E05", 2, 5, "TVDB 7"]);
  assert.equal(first.items[0].ids, "TMDB 1");
  assert.equal(store.listWizardActionItems(t.run.id, { ...query, connectionId: "other" }).total, 0, "filters by tracker");
  finish(t);
});

test("the stage stores the cause counts and the per-row mismatch sample the paged list reads", async () => {
  resetWorld();
  await plektWatches({ ...movie(1), ids: { tmdb: "1", imdb: "tt1" } }, at(3));
  await plektWatches(movie(2), at(4));
  world.remote.simkl.push({ type: "movie", ids: { tmdb: "1", imdb: "tt5" } });
  world.uncertain.simkl.push({ type: "movie", ids: { tmdb: "2" }, reason: "rating_watch_ambiguity" });
  const t = await prepare({ trackers: { trakt: false, simkl: true } });
  const { unresolved } = t.preview.summary;
  assert.deepEqual(unresolved.map((entry) => [entry.provider, entry.title, entry.cause]).sort(), [["simkl", "Movie 1", "contradicts"], ["simkl", "Movie 2", "tracker_review"]]);
  assert.deepEqual(t.preview.summary.idMismatchByCause, { simkl: { contradicts: 1, tracker_review: 1 } });
  const byCause = (cause) => store.listWizardActionItems(t.run.id, { stage: "trackers", status: "unresolved", connectionId: "simkl", reason: "tracker_ambiguous", cause });
  assert.deepEqual(byCause("tracker_review").items.map((row) => [row.title, row.conflicts]), [["Movie 2", [{ namespace: "tmdb", plekt: "2", tracker: null }]]]);
  assert.equal(byCause("contradicts").total, 1);
  assert.equal(byCause("").total, 2);
  finish(t);
});
