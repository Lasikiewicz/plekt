import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Full Sync wizard identity cases (plan/active/full-sync-convergence/step6, 10 December 2026). Fixtures mirror the
// local library: Sketch (TMDB 1319969) watched on Emby whose copy carries Lilo & Stitch's TVDB 345428, Plex matched
// to another IMDb; The Walking Dead: Dead City S01E02 held by Plekt under two episode identities.
makeTempDataDir("plekt-sync-wizard-identity-fixes-");
const { db } = await import("../server/src/db.js");
const fixes = await import("../server/src/utils/syncWizardIdentityFixes.js");
const { planPullIn } = await import("../server/src/utils/syncWizardPullIn.js");
const { planPushOut } = await import("../server/src/utils/syncWizardPushOut.js");
const { summarizeCouldntMatch } = await import("../server/src/utils/syncWizardUnresolved.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { pickWizardCandidate } = await import("../server/src/utils/syncWizardRuntime.js");
const { createMergeHandlers } = await import("../server/src/utils/syncWizardIdentityMerge.js");
// The render module pulls in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");
test.after(() => db.close());

const SILO = "silo1"; const PLEX = "plex1"; const EMBY = "emby1"; const JELLY = "jelly1";
const server = (connectionId, itemId, state, media, extra = {}) => ({ itemId, copies: [itemId], lastPlayedAt: null, releaseDate: extra.releaseDate || null, media, source: "provider", kind: "playstate", state, connectionId, libraryIds: ["1"] });
const movie = (title, ids) => ({ type: "movie", title, ids });
const inv = (connectionId, provider, records) => ({ connectionId, provider, records });
const plektMovie = (title, ids, key) => ({ media_key: key, title, title_lower: title.toLowerCase(), media_type: "movie", state: "watched", watched_at: "2025-05-21T00:00:00.000Z", last_source: "trakt_import", imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: null, season: null, episode: null, updated_at: 1 });

const LILO = { imdb: "tt11655566", tmdb: "552524" };
const SKETCH = { imdb: "tt26238710", tmdb: "1319969" };
function sketchWorld() {
  const snapshot = { tenantId: "t", playstate: [plektMovie("Lilo & Stitch", LILO, "movie:none:none:imdb:tt11655566")], history: [{ ...plektMovie("Lilo & Stitch", LILO, "movie:none:none:imdb:tt11655566"), id: "h-lilo", sync_action: "watched", source: "trakt_import" }], progress: [] };
  const inventories = [
    inv(SILO, "silo", [server(SILO, "movie-tmdb-552524", "watched", movie("Lilo & Stitch", LILO), { releaseDate: "2025-05-21" }), server(SILO, "movie-tmdb-1319969", "unwatched", movie("Sketch", SKETCH), { releaseDate: "2025-07-28" })]),
    inv(PLEX, "plex", [server(PLEX, "1011", "watched", movie("Lilo & Stitch", { ...LILO, tvdb: "345428" }), { releaseDate: "2025-05-21" }), server(PLEX, "7989", "unwatched", movie("Sketch", { imdb: "tt48280886" }), { releaseDate: "2025-07-11" })]),
    inv(EMBY, "emby", [server(EMBY, "61248", "watched", movie("Lilo & Stitch", { ...LILO, tvdb: "345428" }), { releaseDate: "2025-05-21" }), server(EMBY, "52879", "watched", movie("Sketch", { ...SKETCH, tvdb: "345428" }), { releaseDate: "2025-07-28" })]),
    inv(JELLY, "jellyfin", [server(JELLY, "a996", "watched", movie("Lilo & Stitch", LILO), { releaseDate: "2025-05-21" }), server(JELLY, "a9ef", "unwatched", movie("Sketch", SKETCH), { releaseDate: "2025-07-28" })]),
  ];
  return { snapshot, inventories };
}

// ---- A: Sketch asks "Is this watched?" ----
test("A: a title watched on a server, joined to a Plekt-watched set only by a wrong server ID, asks Is this watched?", () => {
  const plan = planPullIn(sketchWorld());
  const asks = plan.reviews.filter((review) => review.payload.wizard.kind === "server_watched");
  assert.equal(asks.length, 1);
  const [ask] = asks;
  assert.equal(ask.connectionId, EMBY);
  assert.deepEqual(ask.payload.media.ids, SKETCH, "the wrong TVDB 345428 is never written into Plekt");
  assert.deepEqual(ask.payload.wizard.itemIds, ["52879"]);
  const { evidence } = ask.payload.wizard;
  assert.equal(evidence.question, "Is this watched?");
  assert.equal(evidence.plekt, "none");
  assert.deepEqual(evidence.servers.map((entry) => [entry.connectionId, entry.state]), [[EMBY, "watched"], [JELLY, "unwatched"], [PLEX, "unwatched"], [SILO, "unwatched"]]);
  assert.deepEqual(evidence.problems.map((problem) => problem.kind), ["wrong_id", "wrong_match"]);
  assert.equal(evidence.problems[0].ownerTitle, "Lilo & Stitch");
  assert.equal(evidence.problems[0].value, "345428");
  assert.equal(plan.imports.length, 0, "nothing is imported without the decision");
});

test("A: no question once Plekt has the title watched, and none for the title that owns the ID", () => {
  const world = sketchWorld();
  world.snapshot.playstate.push(plektMovie("Sketch", SKETCH, "movie:none:none:imdb:tt26238710"));
  const plan = planPullIn(world);
  assert.equal(plan.reviews.filter((review) => review.payload.wizard.kind === "server_watched").length, 0);
});

test("A: the row shows the question, the evidence and three choices; buttons use reviewDecisionCopy", () => {
  const plan = planPullIn(sketchWorld());
  const ask = plan.reviews.find((review) => review.payload.wizard.kind === "server_watched");
  const item = { id: "rev-1", title: "Sketch", kind: "server_watched", reasons: ask.payload.wizard.reasons, evidence: ask.payload.wizard.evidence };
  const review = { servers: [{ connectionId: EMBY, count: 1, shows: [{ showKey: "movies", title: "Movies", type: "movie", count: 1, seasons: [{ season: null, reviews: [item] }] }] }] };
  const names = { [EMBY]: "Emby", [JELLY]: "Jellyfin", [PLEX]: "Plex", [SILO]: "Silo" };
  const html = render.reviewPanelHtml({ actions: {} }, review, { serverLabel: (id) => names[id] || id, decisionsRunning: false, inline: true });
  assert.match(html, /<strong>Is this watched\?<\/strong>/);
  assert.match(html, /Plekt: No watch in Plekt\./);
  assert.match(html, /Emby: watched/);
  assert.match(html, /Jellyfin: unwatched/);
  assert.match(html, /Emby&#39;s copy also carries TVDB 345428, which belongs to Lilo &amp; Stitch/);
  assert.match(html, /Plex matched this title to IMDb tt48280886, not IMDb tt26238710, TMDB 1319969/);
  assert.match(html, /data-review-id="rev-1"[^>]*>Mark watched in Plekt</);
  assert.match(html, />Mark unwatched on Emby</);
  assert.match(html, /data-fs-action="review-leave" data-review-id="rev-1"[^>]*>Leave it</);
  const left = render.reviewPanelHtml({ actions: {} }, review, { serverLabel: (id) => names[id] || id, decisionsRunning: false, inline: true, leftItems: new Set(["rev-1"]) });
  assert.match(left, /Left pending in Manual Watch review\. Nothing was changed\./);
  assert.doesNotMatch(left, /data-review-id="rev-1"[^>]*>Mark watched in Plekt</);
  const approve = render.reviewDecisionCopy("approve", { kind: "item", count: 1, server: "Emby" });
  assert.equal(approve.label, "Mark watched in Plekt");
  assert.equal(approve.body, "Plekt will copy Emby's watched state for this item into Plekt. Emby is not changed.");
  assert.equal(render.reviewDecisionCopy("reject", { kind: "item", count: 1, server: "Emby" }).label, "Mark unwatched on Emby");
});

// ---- B: Fix the match on Plex ----
test("B: a Plex movie matched to other IDs than every other copy gets a wrong_ids match action", () => {
  const plan = planPullIn(sketchWorld());
  const wrong = plan.matches.filter((match) => match.payload.fix === "wrong_ids");
  assert.equal(wrong.length, 1);
  assert.equal(wrong[0].payload.itemId, "7989");
  assert.deepEqual(wrong[0].payload.plektIds, SKETCH);
  assert.deepEqual(wrong[0].payload.serverIds, { imdb: "tt48280886" });
  assert.equal(wrong[0].payload.year, 2025);
  // A different year is a remake, never a wrong match.
  const world = sketchWorld();
  world.inventories[1].records[1].releaseDate = "2019-01-01";
  assert.equal(planPullIn(world).matches.filter((match) => match.payload.fix === "wrong_ids").length, 0);
});

const wrongAction = () => planPullIn(sketchWorld()).matches.find((match) => match.payload.fix === "wrong_ids");

// Emby and Jellyfin get the same wrong-match action as Plex when their IMDb or TMDB disagrees (TVDB-only conflicts are not flagged here).
test("B: an Emby movie with a wrong IMDb ID gets a wrong_ids match action too, with its own provider and connection", async () => {
  const { wrongMatchActions } = await import("../server/src/utils/syncWizardIdentityFixes.js");
  const SK_EMBY = { imdb: "tt00000001", tmdb: "1319969" };
  const records = [
    { ...server(SILO, "movie-tmdb-1319969", "unwatched", movie("Sketch", SKETCH), { releaseDate: "2025-07-28" }), provider: "silo" },
    { ...server(JELLY, "a9ef", "watched", movie("Sketch", SKETCH), { releaseDate: "2025-07-28" }), provider: "jellyfin" },
    { ...server(EMBY, "52879", "watched", movie("Sketch", SK_EMBY), { releaseDate: "2025-07-28" }), provider: "emby" },
  ];
  const emby = wrongMatchActions(records).find((match) => match.payload.provider === "emby");
  assert.ok(emby, "an Emby wrong_ids action is planned");
  assert.equal(emby.payload.connectionId, EMBY);
  assert.equal(emby.payload.itemId, "52879");
  assert.equal(emby.payload.wizard.provider, "emby");
  assert.equal(emby.payload.year, 2025);
});

test("B: the preview lines say what disagrees and point to Fix match; no Plex candidate lookup is made", async () => {
  const { createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
  const writes = [];
  const ops = { readItem: async () => ({ title: "Sketch", year: 2025, Guid: [{ id: "imdb://tt48280886" }] }), write: async (...args) => { writes.push(args); }, candidates: async () => { writes.push(["candidates"]); return []; } };
  const handlers = createPullInHandlers({ matchOps: ops, loadConfig: async () => ({ connections: { [PLEX]: { provider: "plex" } } }), loadOrders: async () => null, loadBlockedOwnIds: () => [], hasPendingReview: () => false });
  assert.equal(handlers.wrongMatchChecks, undefined, "the read-only Plex candidate check is gone");
  const built = await handlers.buildPreview(sketchWorld());
  const match = built.actions.find((action) => action.payload.fix === "wrong_ids");
  assert.equal(match.payload.candidateCheck, undefined);
  assert.match(match.payload.explain[0], /Plex's copy is ".+", with IMDb tt48280886\. The other copies are ".+", with IMDb tt26238710, TMDB 1319969\. They disagree on which film it is\./);
  assert.match(match.payload.explain.at(-1), /Fix match to search Plekt's sources and pick the right film/);
  assert.match(match.payload.explain.at(-1), /Plex gets the IDs in Push out/);
  assert.equal(writes.length, 0);
  // The same action through the pull-in handlers: no pick, no apply; a pick of the same film applies without a Plex write.
  const action = { ...match, id: 1 };
  assert.deepEqual(await handlers.recheck(action, {}), { skip: true, reason: "no_identity_picked" });
  const picked = { ...action, payload: { ...action.payload, pickedIdentity: { tmdb: "1319969", title: "Sketch", year: 2025 } } };
  assert.deepEqual(await handlers.recheck(picked, {}), { ok: true });
  assert.equal((await handlers.apply(picked, {})).outcome.plexWrite, false);
  assert.equal(writes.length, 0, "nothing is written to Plex from the match fix path");
});

test("B: Fix to this refuses a result with no ID and a pick of another film; the action stays pending", async () => {
  const match = wrongAction();
  const run = store.createWizardRun({ scope: { servers: [{ connectionId: PLEX, libraryIds: ["1"] }], trackers: { trakt: false, simkl: false } } });
  store.setWizardStage(run.id, "pull_in", "queued");
  const preview = store.createPreview(run.id, "pull_in", { plektRevision: 1, actions: [match], summary: {} });
  const [row] = store.listActionsByStatus(preview.id, "pending");
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { title: "No IDs" }), /no TMDB, TVDB or IMDb ID/);
  await assert.rejects(() => pickWizardCandidate(run.id, preview.id, row.id, { tmdb: "42", title: "Other" }), /different film/);
  assert.deepEqual(store.getWizardActionRow(row.id).payload.pickedIdentity, undefined);
  assert.equal(store.getWizardActionRow(row.id).status, "pending");
  const item = store.listWizardActionItems(run.id, { stage: "pull_in" }).items.find((entry) => entry.id === row.id);
  assert.equal(item.fixable, true);
  assert.equal(item.lockIn, true);
  assert.equal(item.searchTitle, "Sketch");
  assert.equal(item.candidates, undefined, "Plex's candidates are not listed");
  assert.equal(item.approved, false, "a pick is locked in, never approved for a batch");
});

// ---- C: Dead City, one episode under two Plekt identities ----
const ONE = { imdb: "tt19861464", tvdb: "9691229" };
const TWO = { imdb: "tt33480035", tvdb: "10803216" };
const SHOW = { imdb: "tt18546730", tmdb: "194583", tvdb: "417549" };
const DC = "The Walking Dead: Dead City";
const plektEpisode = (ids, key, extra = {}) => ({ media_key: key, title: `${DC} - S01E02`, title_lower: `${DC} - s01e02`.toLowerCase(), media_type: "episode", show_title: DC, state: "watched", watched_at: "2023-06-17T00:01:00.000Z", last_source: "manual", imdb_id: ids.imdb, tmdb_id: "194583", tvdb_id: ids.tvdb, season: 1, episode: 2, updated_at: 1, ...extra });
const serverEpisode = (connectionId, itemId, state, episodeIds = {}) => server(connectionId, itemId, state, { type: "episode", title: DC, season: 1, episode: 2, ids: SHOW, idScope: "series", episodeIds });
function deadCityWorld({ emby = ONE, jelly = ONE } = {}) {
  const keyOne = "episode:1:2:imdb:tt19861464";
  const keyTwo = "episode:1:2:imdb:tt33480035";
  return {
    snapshot: { tenantId: "t", playstate: [plektEpisode(ONE, keyOne), plektEpisode(TWO, keyTwo)], history: [{ ...plektEpisode(TWO, keyTwo), id: "727f710c", sync_action: "watched", source: "manual" }], progress: [] },
    inventories: [
      inv(SILO, "silo", [serverEpisode(SILO, "episode-tvdb-417549-1-2", "unwatched")]),
      inv(PLEX, "plex", [serverEpisode(PLEX, "4134", "watched")]),
      inv(EMBY, "emby", [serverEpisode(EMBY, "49250", "watched", emby)]),
      inv(JELLY, "jellyfin", [serverEpisode(JELLY, "ce14", "watched", { ...jelly, tmdb: "4377996" })]),
    ],
  };
}

test("C: the identity a server matches is kept; the other identity's rows move onto it", () => {
  const plan = planPullIn(deadCityWorld());
  assert.equal(plan.merges.length, 1);
  const [merge] = plan.merges;
  assert.equal(merge.kind, "merge_identity");
  assert.equal(merge.connectionId, "plekt");
  assert.equal(merge.payload.keep.mediaKey, "episode:1:2:imdb:tt19861464");
  assert.deepEqual(merge.payload.keep.ids, { imdb: "tt19861464", tmdb: "194583", tvdb: "9691229" });
  assert.equal(merge.payload.drop.mediaKey, "episode:1:2:imdb:tt33480035");
  assert.deepEqual(merge.payload.historyIds, ["727f710c"]);
  assert.deepEqual(merge.payload.counts, { history: 1, playstate: 1 });
  assert.deepEqual(merge.payload.servers, [EMBY, JELLY]);
  const lines = fixes.mergeExplain(merge.payload, (id) => ({ [EMBY]: "Emby", [JELLY]: "Jellyfin" })[id]);
  assert.equal(lines[0], "Plekt holds this episode under two IDs. Emby, Jellyfin match IMDb tt19861464, TMDB 194583, TVDB 9691229. No server matches IMDb tt33480035, TMDB 194583, TVDB 10803216.");
  assert.equal(lines[1], "Moves 1 watch history row and 1 watch state from IMDb tt33480035, TMDB 194583, TVDB 10803216 to IMDb tt19861464, TMDB 194583, TVDB 9691229. Nothing is sent to servers or trackers.");
});

test("C: no merge when no server matches either identity, or when servers match both", () => {
  assert.equal(planPullIn(deadCityWorld({ emby: {}, jelly: {} })).merges.length, 0, "no server match: stop and report");
  assert.equal(planPullIn(deadCityWorld({ emby: ONE, jelly: TWO })).merges.length, 0, "each identity matched by a server: not guessed");
});

test("C: apply moves rows through the Edit IDs path with dispatch state kept; nothing is written before apply", async () => {
  const [merge] = planPullIn(deadCityWorld()).merges;
  const calls = [];
  const handlers = createMergeHandlers({ update: async (...args) => { calls.push(args); return { ok: true }; } });
  assert.equal(calls.length, 0);
  // The fixture rows are not in this test database: recheck reports them already merged and apply moves nothing.
  assert.deepEqual(await handlers.recheck({ ...merge, id: 1 }), { skip: true, reason: "already_merged" });
  const result = await handlers.apply({ ...merge, id: 1 });
  assert.deepEqual(result.outcome.moved, []);
  assert.equal(calls.length, 0);
});

test("C: on real rows, apply moves the history row and folds the watch state; readback confirms", async () => {
  const [merge] = planPullIn(deadCityWorld()).merges;
  const now = Date.now();
  const insertHistory = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, media_key, show_title, show_title_lower, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    VALUES (@id, @title, @title_lower, 'episode', '2023-06-17T00:01:00.000Z', 'manual', @imdb, '194583', @tvdb, 1, 2, @key, @show, @show_lower, 'watched', 'settled', @now, @now)`);
  const insertState = db.prepare(`INSERT INTO playstate (media_key, title, title_lower, media_type, state, watched_at, last_source, sources, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at)
    VALUES (@key, @title, @title_lower, 'episode', 'watched', '2023-06-17T00:01:00.000Z', 'manual', '["manual"]', @imdb, '194583', @tvdb, 1, 2, @now)`);
  const base = { title: `${DC} - S01E02`, title_lower: `${DC} - s01e02`.toLowerCase(), show: DC, show_lower: DC.toLowerCase(), now };
  insertHistory.run({ ...base, id: "727f710c", imdb: TWO.imdb, tvdb: TWO.tvdb, key: merge.payload.drop.mediaKey });
  insertState.run({ ...base, key: merge.payload.drop.mediaKey, imdb: TWO.imdb, tvdb: TWO.tvdb });
  insertState.run({ ...base, key: merge.payload.keep.mediaKey, imdb: ONE.imdb, tvdb: ONE.tvdb });
  const handlers = createMergeHandlers();
  const action = { ...merge, id: 1 };
  assert.deepEqual(await handlers.readback(action).then((state) => state.applied), false, "nothing moved before apply");
  assert.deepEqual(await handlers.recheck(action), { ok: true });
  const result = await handlers.apply(action);
  assert.deepEqual(result.outcome.moved, ["727f710c"]);
  const row = db.prepare("SELECT media_key, imdb_id, tvdb_id, sync_dispatch_telemetry FROM watch_history WHERE id = '727f710c'").get();
  assert.deepEqual({ ...row }, { media_key: "episode:1:2:imdb:tt19861464", imdb_id: ONE.imdb, tvdb_id: ONE.tvdb, sync_dispatch_telemetry: "settled" }, "dispatch state is kept: nothing re-sent");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playstate WHERE media_key = ?").get(merge.payload.drop.mediaKey).n, 0);
  assert.equal(db.prepare("SELECT state FROM playstate WHERE media_key = ?").get(merge.payload.keep.mediaKey).state, "watched");
  assert.equal((await handlers.readback(action)).applied, true);
  assert.deepEqual(await handlers.recheck(action), { skip: true, reason: "already_merged" });
});

// ---- D and E: labels and the wrong-ID line ----
test("E: push out keeps Sketch and LOTR out of Couldn't match and names the server with the wrong ID", () => {
  const world = sketchWorld();
  const RING = { imdb: "tt0298130", tmdb: "565" };
  world.snapshot.playstate.push(plektMovie("The Ring", RING, "movie:none:none:imdb:tt0298130"));
  world.inventories[0].records.push(server(SILO, "movie-tmdb-565", "watched", movie("The Ring", RING)));
  world.inventories[1].records.push(server(PLEX, "1683", "watched", movie("The Ring", { ...RING, tvdb: "1599" })));
  world.inventories[2].records.push(server(EMBY, "56944", "unwatched", movie("The Lord of the Rings: The Fellowship of the Ring", { imdb: "tt0120737", tmdb: "120", tvdb: "1599" })));
  world.inventories[3].records.push(server(JELLY, "cb33", "watched", movie("The Ring", RING)));
  const plan = planPushOut(world);
  const titles = summarizeCouldntMatch(plan.unresolved, { plektIndex: plan.plektIndex });
  assert.deepEqual(titles.titles.map((entry) => entry.title), [], "neither is a Plekt repair");
  assert.deepEqual(titles.wrongIds.map((entry) => [entry.title, entry.servers]), [["Sketch", [EMBY]], ["The Lord of the Rings: The Fellowship of the Ring", [EMBY]]]);
  assert.equal(render.wrongIdLine(titles.wrongIds[0], (id) => (id === EMBY ? "Emby" : id)), "Wrong ID on Emby. Fix the match there.");
  const html = render.unresolvedBreakdownHtml("push_out", { unresolvedCount: plan.unresolved.length, unresolvedByReason: {}, unresolvedTitleCount: 0, wrongIdTitles: titles.wrongIds }, { serverLabel: (id) => (id === EMBY ? "Emby" : id) });
  // Wrong IDs are decided in Pull in and Review, so Push out no longer lists them.
  assert.doesNotMatch(html, /Wrong ID on Emby|Wrong ID on a server/);
  assert.doesNotMatch(html, /Remove Duplicate Watches|Repair Split Episode Shows/);
});

test("D: Conflicting IDs and an episode ID in the show's place no longer link to a Tools repair", () => {
  const html = render.titleRowsHtml({ items: [
    { title: "Sketch", reason: "Conflicting IDs", servers: [SILO], fix: null, hint: "a server copy of this title carries an ID that belongs to another title; fix the match on that server" },
  ] }, { serverLabel: (id) => id });
  assert.doesNotMatch(html, /Open Remove Duplicate Watches/);
  assert.match(html, /fix the match on that server/);
});

test("titleLink is one key per title and agreed identity, IMDb first, case and spaces ignored", () => {
  assert.equal(fixes.titleLink(" Sketch ", { imdb: "tt1", tmdb: "1319969" }), "sketch|tt1");
  assert.equal(fixes.titleLink("sketch", { tmdb: "1319969" }), "sketch|1319969");
  assert.equal(fixes.titleLink("SKETCH", { tmdb: "1319969" }), fixes.titleLink("Sketch", { tmdb: "1319969" }));
  assert.notEqual(fixes.titleLink("Sketch", { imdb: "tt1" }), fixes.titleLink("Sketch", { imdb: "tt2" }));
});
