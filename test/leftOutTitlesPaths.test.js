// Every path that writes to a media server respects a title left out of that server (setup test fixes, step 2).
// The rows that need a richer fixture are in upNextProviderSync, rewatchStartStop and syncWizardReview tests.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { configFor } from "./leftOutTitlesHelpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

const { AUTH } = await import("../server/src/appConfig.js");
const { db } = await import("../server/src/db.js");
const leftOut = await import("../server/src/utils/leftOutTitles.js");
const orchestrator = await import("../server/src/utils/syncOrchestrator.js");
const { insertWatchRecord, mediaToWatchRecord, setPlaystateForMediaIdentitySync, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { __resetEmbySeriesCache } = await import("../server/src/utils/embyClient.js");
const { planInitialServerPush } = await import("../server/src/utils/initialSyncServerPush.js");

const AT = "2026-05-17T20:30:00.000Z";
const HEAT = { type: "movie", title: "Heat", ids: { tmdb: "949" } };
const heat = (patch = {}) => ({ ...HEAT, isValid: true, source: "jellyfin", watched_at: AT, ...patch });
const leaveOut = (connectionId, provider, media = HEAT, itemIds = []) => leftOut.leaveOutTitles([{ ...media, connectionId, provider, reason: "write_not_confirmed", itemIds }]);
const remembered = () => db.prepare("SELECT COUNT(*) n FROM left_out_titles").get().n;

// One fake Emby or Jellyfin per host. Every library holds Heat, Ronin and The Bay S01E02.
let writes = [];
let played = false;
let playedOn = null; // hosts where Heat is played, when servers differ
const FILMS = [["heat", "Heat", "949"], ["ronin", "Ronin", "8195"]];
const itemFor = ([id, title, tmdb], host = "") => ({ Id: id, Type: "Movie", Name: title, ProviderIds: { Tmdb: tmdb }, UserData: { Played: playedOn ? id === "heat" && playedOn.includes(host) : played, LastPlayedDate: AT, PlaybackPositionTicks: 0 } });
const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  for (const table of ["settings", "left_out_titles", "watch_history", "playstate", "playback_progress", "loop_keys", "media_connections", "manual_watch_reviews"]) db.prepare(`DELETE FROM ${table}`).run();
  __resetEmbySeriesCache();
  writes = [];
  played = false;
  playedOn = null;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input?.url || input));
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET") { writes.push(`${method} ${url.hostname}${url.pathname}`); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); }
    const wanted = decodeURIComponent(url.searchParams.get("AnyProviderIdEquals") || "").toLowerCase();
    if (url.pathname.endsWith("/Ancestors")) return new Response(JSON.stringify([{ Id: "lib", Type: "CollectionFolder", Name: "Films" }]), { status: 200, headers: { "content-type": "application/json" } });
    const byId = FILMS.find(([id]) => url.pathname.endsWith(`/Items/${id}`));
    const items = FILMS.filter(([, , tmdb]) => !wanted || wanted.includes(tmdb)).map((film) => itemFor(film, url.hostname))
      .filter((item) => !/IsPlayed/i.test(url.searchParams.get("Filters") || "") || item.UserData.Played);
    return new Response(JSON.stringify(byId ? itemFor(byId, url.hostname) : { Items: items, TotalRecordCount: items.length }), { status: 200, headers: { "content-type": "application/json" } });
  };
});
const EMBY = { plex: { disabled: true }, jellyfin: { disabled: true }, emby: { baseUrl: "https://emby-a.test", apiKey: "fake", userId: "u" } };
async function saveEmby() {
  await saveMediaConfig(EMBY);
  saveProviderLibraryMonitoring("emby", { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "Films" }] });
}
const hosts = () => [...new Set(writes.map((entry) => entry.split(" ")[1].split("/")[0]))].sort();
const store = () => { const values = new Map(); return { values, checkAndClaim: () => ({ loopDetected: false }), get: async (key) => values.get(key) ?? null, put: async (key, value) => { values.set(key, String(value)); }, delete: async (key) => { values.delete(key); } }; };
const threeServers = () => configFor({ "emby-a": "emby", "emby-b": "emby", "jelly-a": "jellyfin" });
const stateOf = (summary, connectionId) => summary.targetStates.find((state) => state.connectionId === connectionId);

test("live events, scheduled sync and retries: the title is skipped on that server only, before any echo marker", async () => {
  const config = threeServers();
  const send = (media, kv = store()) => orchestrator.syncMediaPlaystate(heat({ source: "manual", ...media }), config, kv, "watched", { includeTrackers: false }).then((summary) => ({ summary, kv }));
  await send();
  assert.deepEqual(hosts(), ["emby-a.test", "emby-b.test", "jelly-a.test"], "before the choice every server gets it");
  writes = [];
  leaveOut("emby-a", "emby");
  const { summary, kv } = await send();
  assert.deepEqual(hosts(), ["emby-b.test", "jelly-a.test"], "the very next event is skipped there");
  const state = stateOf(summary, "emby-a");
  assert.equal(state.decision, "skipped_by_policy", "a settled skip, so retries do not come back to it");
  assert.match(state.detail, /left this title out/);
  assert.equal([...kv.values.keys()].some((key) => key.includes("emby-a")), false, "no echo marker for a write that never happens");
  assert.ok([...kv.values.keys()].some((key) => key.includes("emby-b")));
  writes = [];
  await send({ title: "Ronin", ids: { tmdb: "8195" } });
  assert.deepEqual(hosts(), ["emby-a.test", "emby-b.test", "jelly-a.test"], "another title is not affected");
  assert.equal(remembered(), 1);
});

test("availability and Plex repair go through the same check", async () => {
  const config = threeServers();
  leaveOut("emby-a", "emby");
  await orchestrator.syncCanonicalPlaystate(heat(), config, store(), "watched", { includeTrackers: false });
  assert.equal(hosts().includes("emby-a.test"), false);
  assert.equal(hosts().includes("emby-b.test"), true);
});

test("unwatches and resume positions skip that server only", async () => {
  const config = threeServers();
  leaveOut("emby-a", "emby");
  const unwatched = await orchestrator.syncMediaUnplayedPlaystate(heat({ source: "manual" }), config, store(), { includeTrackers: false });
  assert.deepEqual(hosts(), ["emby-b.test", "jelly-a.test"]);
  assert.equal(stateOf(unwatched, "emby-a").decision, "skipped_by_policy");
  writes = [];
  const progress = await orchestrator.syncMediaProgress(heat({ source: "manual", positionMs: 1_800_000, durationMs: 10_000_000, offsetMs: 1_800_000 }), config, store());
  assert.equal(hosts().includes("emby-a.test"), false);
  assert.equal(hosts().includes("emby-b.test"), true, "the second Emby still gets the position");
  assert.match(stateOf(progress, "emby-a").detail, /left this title out/);
});

test("a title the person picked themselves is sent, and a confirmed write resolves it", async () => {
  const config = threeServers();
  leaveOut("emby-a", "emby");
  await orchestrator.syncMediaPlaystate(heat({ source: "manual", leftOutTitlesApproved: "restore" }), config, store(), "watched", { includeTrackers: false });
  assert.equal(hosts().includes("emby-a.test"), true, "a rewatch may finish putting the watch back");
  assert.equal(remembered(), 1, "but that is not the person resolving the title");
  await orchestrator.syncMediaPlaystate(heat({ source: "manual", leftOutTitlesApproved: true }), config, store(), "watched", { includeTrackers: false });
  assert.equal(remembered(), 0);
});

test("single-title Force Sync is allowed, because the person picked that title", async () => {
  const { forceSyncMediaState } = await import("../server/src/utils/mediaForceSync.js");
  await saveEmby();
  await insertWatchRecord(mediaToWatchRecord({ ...HEAT, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...HEAT, source: "plex" }, "watched", AT, { skipInvalidate: true });
  leaveOut("legacy:emby", "emby");
  const outcome = await forceSyncMediaState({ title: "Heat", type: "movie", ids: { tmdb: "949" }, mode: "push_to", push_to: "emby" }, { config: EMBY });
  assert.deepEqual(hosts(), ["emby-a.test"], JSON.stringify(outcome));
  assert.equal(remembered(), 0, "the confirmed write resolves it");
});

test("a new library item is not marked on the server it was left out of", async () => {
  const { applyWatchedStateToNewItem } = await import("../server/src/routes/newItemSync.js");
  const config = { plex: { disabled: true }, jellyfin: { disabled: true }, emby: { baseUrl: "https://emby-a.test", apiKey: "fake", userId: "u" } };
  await insertWatchRecord(mediaToWatchRecord({ ...HEAT, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...HEAT, source: "plex" }, "watched", AT, { skipInvalidate: true });
  const added = () => applyWatchedStateToNewItem({ ...heat({ source: "emby" }), itemId: "heat" }, config);
  leaveOut("legacy:emby", "emby");
  const skipped = await added();
  assert.equal(skipped.applied, false);
  assert.match(skipped.reason, /left this title out/);
  assert.deepEqual(writes, []);
  leftOut.takeBackLeftOutTitles("legacy:emby");
  await added();
  assert.deepEqual(hosts(), ["emby-a.test"], "without the choice it is marked as usual");
});

const mirrorItem = async (title, tvdb) => {
  const { normalizeUpNextCandidate } = await import("../server/src/utils/upNextIdentity.js");
  return normalizeUpNextCandidate({ provider: "emby", feed_kind: "resume", provider_item_id: `${tvdb}-1`, media_type: "episode", show_title: title, season: 1, episode: 1, show_ids: { tvdb } });
};

test("Up Next hides nothing automatically that was left out, while the person's own Remove still reaches it", async () => {
  const { planUpNextMirrorHides } = await import("../server/src/utils/upNextMirror.js");
  const { recordUpNextDismissal } = await import("../server/src/utils/upNextDismissals.js");
  const { hideUpNextAcrossAllConnections } = await import("../server/src/utils/upNextRemovalPropagation.js");
  const now = Date.now();
  const bay = await mirrorItem("The Bay", "77");
  const other = await mirrorItem("Reacher", "88");
  for (const item of [bay, other]) recordUpNextDismissal(item, { now: now - 30_000 });
  const plan = () => planUpNextMirrorHides({ provider: "emby", visible: [bay, other], prior: [bay, other].map((item) => ({ ...item, observed_at: now - 60 * 60_000 })), desired: [], builtAt: now - 60_000, now }).map((hide) => hide.providerItemId);
  assert.deepEqual(plan(), ["77-1", "88-1"]);
  leaveOut("legacy:emby", "emby", { type: "episode", title: "The Bay - S01E01", showTitle: "The Bay", season: 1, episode: 1, ids: { tvdb: "77" } });
  assert.deepEqual(plan(), ["88-1"]);
  leaveOut("emby-a", "emby", { type: "episode", title: "The Bay - S01E01", showTitle: "The Bay", season: 1, episode: 1, ids: { tvdb: "77" } });
  const hidden = [];
  const removal = await hideUpNextAcrossAllConnections(configFor({ "emby-a": "emby" }), bay, {},
    { deps: { findEmbyItems: async () => [{ Id: "77-1" }], hideEmbyFromResume: async (_connection, itemId) => { hidden.push(itemId); return { status: "fulfilled" }; } } });
  assert.deepEqual(hidden, ["77-1"], `the person's own Remove is still sent to that server: ${JSON.stringify(removal)}`);
});

test("old resume positions are not cleared on a server the title was left out of", async () => {
  const { clearLegacyUpNextRailSeeds } = await import("../server/src/utils/upNextRailSeed.js");
  const { recordUpNextRailSeeds } = await import("../server/src/utils/upNextSeedLedger.js");
  recordUpNextRailSeeds([{ provider: "jellyfin", providerItemId: "left", positionMs: 162000, durationMs: 2700000, title: "The Bay - S01E01" }, { provider: "jellyfin", providerItemId: "usual", positionMs: 162000, durationMs: 2700000, title: "Reacher - S04E07" }]);
  leaveOut("legacy:jellyfin", "jellyfin", { type: "episode", title: "The Bay - S01E01", showTitle: "The Bay", season: 1, episode: 1, ids: { tvdb: "77" } });
  const summary = await clearLegacyUpNextRailSeeds({ config: { jellyfin: { baseUrl: "https://jelly-a.test", apiKey: "k", userId: "u" } }, providers: ["jellyfin"], desiredIdsByProvider: {} });
  assert.equal(writes.some((entry) => entry.includes("/left")), false);
  assert.equal(writes.some((entry) => entry.includes("/usual")), true);
  assert.notEqual(summary.find((entry) => entry.provider_item_id === "left")?.status, "cleared");
});

test("the webhook test's own unmark is allowed: the person marked that title for the test", async () => {
  const { handleWebhookTest } = await import("../server/src/routes/webhookTest.js");
  const session = await import("../server/src/utils/webhookTest.js");
  await saveEmby();
  leaveOut("legacy:emby", "emby");
  played = true;
  session.startWebhookTest("emby");
  assert.ok(session.captureWebhookTestMark({ ...heat({ source: "emby" }), event: "item.markplayed", phase: "completed", playedFlagOnly: true, itemId: "heat" }));
  const headers = { "x-api-key": AUTH.apiKey };
  let status = 200;
  const res = { status(code) { status = code; return this; }, set() { return this; }, send() { return this; } };
  await handleWebhookTest({ method: "POST", body: {}, query: {}, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "" }, res, "webhook-test/unmark");
  assert.equal(status, 200);
  assert.deepEqual(hosts(), ["emby-a.test"]);
  assert.equal(remembered(), 1, "it does not resolve the title");
});

// ---- Full Sync
test("Full Sync shows a left-out title unticked and sends it only when that very row is approved", async () => {
  const wizard = await import("../server/src/utils/syncWizardStore.js");
  const run = wizard.createWizardRun({ scope: { servers: [{ connectionId: "emby-a", libraryIds: ["lib"] }], trackers: { trakt: false, simkl: false } } });
  const actions = (names) => names.map(([key, flagged]) => ({ key, idempotencyKey: key, kind: "mark_played", connectionId: "emby-a", payload: { connectionId: "emby-a", provider: "emby", itemId: key, media: HEAT, ...(flagged ? { leftOutTitle: "left out" } : {}) } }));
  const make = () => wizard.createPreview(run.id, "push_out", { plektRevision: 1, actions: actions([["heat", true], ["ronin", false]]) });
  const ready = (preview) => db.prepare("SELECT idempotency_key FROM sync_wizard_actions WHERE preview_id=? AND held=0 AND status='pending' ORDER BY idempotency_key").all(preview.id).map((row) => row.idempotency_key);
  const idOf = (preview, key) => db.prepare("SELECT id FROM sync_wizard_actions WHERE preview_id=? AND idempotency_key=?").get(preview.id, key).id;
  let preview = make();
  wizard.approvePreview(preview.id);
  assert.deepEqual(ready(preview), ["ronin"], "approving everything leaves it out");
  preview = make();
  wizard.approvePreviewSelection(preview.id, { connectionIds: ["emby-a"] });
  assert.deepEqual(ready(preview), ["ronin"], "approving the server leaves it out");
  preview = make();
  wizard.decidePreviewActions(preview.id, "approved", { all: true });
  assert.throws(() => wizard.decidePreviewActions(preview.id, "approved", { idempotencyKeys: ["heat"] }), /None of the chosen/);
  assert.equal(ready(preview).includes("heat"), false, "nor does an approve-all decision or one carried over by key");
  wizard.decidePreviewActions(preview.id, "approved", { actionIds: [idOf(preview, "heat")] });
  assert.equal(ready(preview).includes("heat"), true, "approving its own row does");
});

test("Full Sync rechecks the choice before each write and clears it once the server confirms an approved one", async () => {
  const { createPushOutHandlers } = await import("../server/src/utils/syncWizardPushOut.js");
  const items = { heat: false };
  const handlers = createPushOutHandlers({ loadRun: () => ({ scope: { servers: [{ connectionId: "emby-a", libraryIds: ["lib"] }] } }), assertLease() {}, loadConfig: async () => ({ connections: { "emby-a": { provider: "emby", connectionId: "emby-a" } } }),
    ops: { readPlayed: async (_p, _c, id) => items[id], markPlayed: async (_p, _c, { itemId }) => { items[itemId] = true; return { status: "fulfilled", itemId, dateApplied: true }; } } });
  await insertWatchRecord(mediaToWatchRecord({ ...HEAT, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...HEAT, source: "plex" }, "watched", AT, { skipInvalidate: true });
  const payload = { connectionId: "emby-a", provider: "emby", itemId: "heat", itemIds: ["heat"], libraryIds: ["lib"], watchedAt: AT, media: { ...HEAT, isValid: true } };
  payload.plektToken = handlers.stateToken(payload);
  const action = (extra = {}) => ({ id: "a", kind: "mark_played", connectionId: "emby-a", payload: { ...payload, ...extra } });
  assert.equal((await handlers.recheck(action(), { runId: "run" })).ok, true, JSON.stringify(await handlers.recheck(action(), { runId: "run" })));
  leaveOut("emby-a", "emby");
  assert.deepEqual(await handlers.recheck(action(), { runId: "run" }), { skip: true, reason: "left_out_title" });
  const picked = action({ leftOutTitle: "left out" });
  assert.equal((await handlers.recheck(picked, { runId: "run" })).ok, true);
  await handlers.apply(picked, { runId: "run" });
  assert.equal(remembered(), 1, "not before the server confirms it");
  assert.equal((await handlers.readback(picked, { runId: "run" })).applied, true);
  assert.equal(remembered(), 0);
});

// ---- Transfers
test("a later transfer leaves the title out of the plan and counts it", async () => {
  const config = configFor({ "emby-a": "emby" });
  for (const media of [HEAT, { type: "movie", title: "Ronin", ids: { tmdb: "8195" } }]) {
    await insertWatchRecord(mediaToWatchRecord({ ...media, isValid: true, watched_at: AT }, "plex"), { skipInvalidate: true });
    await upsertPlaystateForMedia({ ...media, source: "plex" }, "watched", AT, { skipInvalidate: true });
  }
  const feed = fakeAdapter({ libraries: { lib: FILMS.map(([id, title, tmdb]) => ({ id, title, tmdb, state: "unwatched" })) } });
  const adapters = { emby: { ...feed, normalize: async (item) => ({ itemId: item.id, copies: [item.id], media: { type: "movie", title: item.title, ids: { tmdb: item.tmdb } } }) } };
  const { transferPreview } = await import("../server/src/utils/migrationBackfill.js");
  leaveOut("emby-a", "emby");
  const planned = await planInitialServerPush({ config, provider: "emby", connectionIds: ["emby-a"], skipLeftOut: true, deps: { adapters, clients: { listEmbyLibraries: async () => [{ id: "lib" }] } } });
  assert.deepEqual(planned.plan.writes.map((write) => write.payload.media.title), ["Ronin"]);
  assert.deepEqual(planned.plan.leftOut.map((write) => write.payload.media.title), ["Heat"]);
  const preview = transferPreview({ connectionId: "emby-a", provider: "emby" }, planned);
  assert.equal(preview.missing, 1);
  assert.equal(preview.leftOut, 1);
});

test("merge or overwrite plans leave the title out and list it as skipped, for played and unplayed marks", async () => {
  const { withoutLeftOutWrites } = leftOut;
  const act = (kind, connectionId, media = HEAT) => ({ kind, target: "emby", connectionId, mediaKey: media.title, media });
  leaveOut("emby-a", "emby");
  const listed = [];
  const kept = withoutLeftOutWrites([act("mark_played", "emby-a"), act("mark_unplayed", "emby-a"), act("mark_played", "emby-b"), act("mark_played", "emby-a", { type: "movie", title: "Ronin", ids: { tmdb: "8195" } })], listed);
  assert.deepEqual(kept.map((entry) => [entry.connectionId, entry.media.title]), [["emby-b", "Heat"], ["emby-a", "Ronin"]]);
  assert.deepEqual(listed.map((entry) => entry.connectionId), ["emby-a", "emby-a"]);
  assert.match(listed[0].reason, /left this title out/);
});

test("the merge planner itself drops the write, and a plan made before the choice skips it when it runs", async () => {
  const { buildForceSyncPlan } = await import("../server/src/utils/forceSyncPlanner.js");
  const { executeForceSyncPlan } = await import("../server/src/utils/forceSyncExecutor.js");
  const { createSyncPlanRecord } = await import("../server/src/utils/syncPlans.js");
  const { mediaKeyFor } = await import("../server/src/utils/dataRepo.js");
  const onPlex = { title: "Heat", type: "movie", source: "plex", imdb: null, tmdb: "949", tvdb: null, timestamp: new Date(AT) };
  const build = () => buildForceSyncPlan({ itemsByServer: { plex: [onPlex], emby: [], jellyfin: [] }, scannedServers: ["plex", "emby"],
    historyRows: [{ id: "h", media_key: mediaKeyFor({ title: "Heat", type: "movie", ids: { tmdb: "949" } }), title: "Heat", media_type: "movie", tmdb_id: "949", sync_action: "watched", watched_at: AT }] });
  assert.equal(build().actions.length, 1);
  leaveOut("legacy:emby", "emby");
  const plan = build();
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((entry) => /left this title out/.test(entry.reason)), JSON.stringify(plan.skipped));
  setPlaystateForMediaIdentitySync({ ...HEAT, tmdb: "949" }, "watched");
  const record = createSyncPlanRecord({ actions: [{ kind: "mark_played", target: "emby", mediaKey: "movie:949", media: { title: "Heat", type: "movie", tmdb: "949" } }], summary: { destructive: 0 }, scope: {}, fingerprints: {} }, { status: "confirmed" });
  const log = [];
  const result = await executeForceSyncPlan(record.id, { emby: { baseUrl: "https://emby-a.test", apiKey: "k", userId: "u" } }, (line) => log.push(line));
  assert.deepEqual(writes, []);
  assert.equal(result.skippedActions, 1);
  assert.ok(log.some((line) => /Left out: "Heat"/.test(line)));
});

test("the older merge run skips the write and logs it", async () => {
  const { runForceSync } = await import("../server/src/utils/forceSyncRun.js");
  await saveMediaConfig({ ...EMBY, jellyfin: { baseUrl: "https://jelly-a.test", apiKey: "fake", userId: "u" } });
  for (const provider of ["emby", "jellyfin"]) saveProviderLibraryMonitoring(provider, { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "Films" }] });
  await insertWatchRecord(mediaToWatchRecord({ ...HEAT, isValid: true, watched_at: AT }, "jellyfin"), { skipInvalidate: true });
  await upsertPlaystateForMedia({ ...HEAT, source: "jellyfin" }, "watched", AT, { skipInvalidate: true });
  playedOn = ["jelly-a.test"];
  leaveOut("legacy:emby", "emby");
  const log = [];
  await runForceSync((line) => log.push(line));
  assert.deepEqual(writes, []);
  assert.ok(log.some((line) => /Left out: "Heat" was left out of/.test(line)), log.join("\n"));
  leftOut.takeBackLeftOutTitles("legacy:emby");
  await runForceSync(() => {});
  assert.deepEqual(hosts(), ["emby-a.test"], "without the choice it is sent");
});

// ---- Restore
test("the restore's clear pass leaves the title alone and lists it", async () => {
  const { clearAppWatchstates } = await import("../server/src/routes/backups.js");
  played = true;
  leaveOut("legacy:emby", "emby");
  const log = [];
  const summary = await clearAppWatchstates({ plex: { disabled: true }, jellyfin: { disabled: true }, emby: { baseUrl: "https://emby-a.test", apiKey: "k", userId: "u" } }, (line) => log.push(line));
  assert.equal(writes.some((entry) => entry.includes("/heat")), false, writes.join("\n"));
  assert.equal(writes.some((entry) => entry.includes("/ronin")), true);
  assert.equal(summary.emby, 1);
  assert.ok(log.some((line) => /Left out: "Heat"/.test(line)));
});

test("the full restore to the media apps leaves the title out of the send and lists it", async () => {
  const media = await import("../server/src/routes/media.js");
  await saveEmby();
  for (const film of [HEAT, { type: "movie", title: "Ronin", ids: { tmdb: "8195" } }]) await upsertPlaystateForMedia({ ...film, source: "plex" }, "watched", AT, { skipInvalidate: true });
  leaveOut("legacy:emby", "emby");
    const headers = { "x-api-key": AUTH.apiKey };
  let body = null;
  const res = { status() { return this; }, set() { return this; }, send(value) { body = typeof value === "string" ? JSON.parse(value) : value; return this; } };
  const request = { phase: "watched", start: true, runId: "11111111-1111-4111-8111-111111111111", limit: 25 };
  await media.handleFullSyncWatchstates({ method: "POST", body: request, query: {}, headers, cookies: {}, get: (name) => headers[String(name).toLowerCase()] || "" }, res);
  assert.deepEqual(body.leftOut?.map((entry) => [entry.target, entry.title]), [["emby", "Heat"]], JSON.stringify(body));
  assert.equal(writes.some((entry) => entry.includes("/heat")), false);
  assert.equal(writes.some((entry) => entry.includes("/ronin")), true);
});
