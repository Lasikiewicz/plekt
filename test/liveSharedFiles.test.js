// Item 205: a live sync, a manual mark or unmark and a write by file ID never
// change an episode of a two-episode file that Plekt holds the other way.
// Titles and ids are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-shared-live-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const emby = await import("../server/src/utils/embyClient.js");
const jellyfin = await import("../server/src/utils/jellyfinClient.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { saveMediaConfig, saveProviderLibraryMonitoring, loadMediaConfig } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { handleManualWatch } = await import("../server/src/routes/sync.js");
const { manualUnwatchRecords } = await import("../server/src/routes/manualWatches.js");
const { createPushOutHandlers } = await import("../server/src/utils/syncWizardPushOut.js");
const { rejectWizardReview } = await import("../server/src/utils/syncWizardReview.js");
const { sharedEpisodeHeldUnwatched, sharedFileHold, sharedFileResumeHold, fileIndex } = await import("../server/src/utils/sharedEpisodeFiles.js");
const { invalidateSeriesIdentityIndex } = await import("../server/src/utils/historySeriesIdentity.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });
test.after(() => db.close());

const server = (host) => ({ baseUrl: `http://${host}.test`, apiKey: "key", userId: "user" });
const CONFIG = { plex: { disabled: true }, emby: server("emby"), jellyfin: server("jellyfin") };
const CLIENTS = {
  emby: { played: emby.markEmbyPlayed, unplayed: emby.markEmbyUnplayed, progress: emby.setEmbyProgress },
  jellyfin: { played: jellyfin.markJellyfinPlayed, unplayed: jellyfin.markJellyfinUnplayed, progress: jellyfin.setJellyfinProgress },
};
const AT = "2026-12-01T20:00:00.000Z";
const episodeMedia = (number, extra = {}) => ({ title: `Shared Show - S01E0${number}`, type: "episode", season: 1, episode: number, ids: { tvdb: "71" }, source: "manual", isValid: true, watched_at: AT, ...extra });

let clock = Date.parse(AT);
async function store(states) {
  for (const table of ["watch_history", "playstate", "loop_keys", "manual_watch_reviews"]) db.prepare(`DELETE FROM ${table}`).run();
  const ids = {};
  for (const [number, state] of Object.entries(states)) {
    clock += 60_000;
    const watchedAt = new Date(clock).toISOString();
    const media = episodeMedia(Number(number), { watched_at: watchedAt });
    const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
    await result.assetPrefetch?.catch?.(() => null);
    await repo.upsertPlaystateForMedia(media, state, watchedAt);
    ids[number] = result.id;
  }
  return ids;
}

// Each server holds the one file S01E01-E02, listed as its first episode.
function fakeServers({ played = false, unreadable = false, listed = true } = {}) {
  const writes = [];
  const files = {};
  for (const name of ["emby", "jellyfin"]) {
    files[name] = { Id: "file", Type: "Episode", Name: "Pilot", SeriesName: "Shared Show", SeriesId: "series-1", ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, UserData: { Played: played } };
  }
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const name = url.hostname.split(".")[0];
    const row = files[name];
    if (!row) throw new Error(`Unexpected request ${url.href}`);
    if (url.pathname.includes("/PlayedItems/")) {
      row.UserData.Played = init.method === "POST";
      writes.push(`${name} ${init.method === "POST" ? "played" : "unplayed"}`);
      return json({});
    }
    if (url.pathname.endsWith("/UserData")) {
      row.UserData.Played = false;
      writes.push(`${name} progress`);
      return json({});
    }
    if (url.pathname.endsWith("/Ancestors")) return json([{ Id: "lib", Type: "CollectionFolder", Name: "TV" }]);
    if (url.pathname.endsWith("/Items/file") || url.pathname.endsWith("/Items/stale")) return unreadable || url.pathname.endsWith("stale") ? new Response("", { status: 404 }) : json(row);
    const wanted = url.searchParams.get("IncludeItemTypes") || "";
    const items = wanted === "Series" ? [{ Id: "series-1", Name: "Shared Show", Type: "Series", ProviderIds: { Tvdb: "71" } }] : wanted.includes("Episode") && listed ? [row] : [];
    return json({ Items: items, TotalRecordCount: items.length });
  };
  resetOutboundGovernor();
  emby.__resetEmbySeriesCache(); jellyfin.__resetJellyfinSeriesCache();
  return { writes, files };
}

test("a mark or unmark is held while Plekt holds the other episode of the file otherwise", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  for (const [name, client] of Object.entries(CLIENTS)) {
    for (const [direction, other, sent] of [["played", "unwatched", false], ["played", "watched", true], ["played", null, true], ["unplayed", "watched", false], ["unplayed", "unwatched", true], ["unplayed", null, true]]) {
      for (const number of [1, 2]) {
        const own = direction === "played" ? "watched" : "unwatched";
        await store({ [number]: own, ...(other ? { [3 - number]: other } : {}) });
        const { writes } = fakeServers({ played: direction === "unplayed" });
        const result = await client[direction](CONFIG[name], episodeMedia(number));
        const why = `${name} ${direction} E0${number}, other ${other}`;
        assert.deepEqual(writes, sent ? [`${name} ${direction}`] : [], why);
        if (!sent) assert.equal(result.code, "shared_file_state", why);
      }
    }
  }
  assert.match(logs.join("\n"), /\[HELD\] Shared Show - S01E01: .*S01E01-E02/);
});

test("a write by the server's own item ID reads the file first", async () => {
  for (const [name, client] of Object.entries(CLIENTS)) {
    await store({ 1: "watched", 2: "unwatched" });
    const { writes } = fakeServers();
    const result = await client.played(CONFIG[name], episodeMedia(1, { providerItems: { [`${name}:conn:mine`]: ["file"] }, sourceConnectionId: "mine" }));
    assert.deepEqual([result.code, writes], ["shared_file_state", []], name);
    const own = await client.played({ ...CONFIG[name], connectionId: "mine" }, episodeMedia(1, { providerItems: { [`${name}:conn:mine`]: ["file"] } }));
    assert.deepEqual([own.code, writes], ["shared_file_state", []], name);
  }
});

test("a resume position is not sent when it would unmark a played file", async () => {
  for (const [name, client] of Object.entries(CLIENTS)) {
    for (const [other, played, sent] of [["watched", true, false], ["watched", false, true], ["unwatched", true, true], [null, true, true]]) {
      await store({ 1: "unwatched", ...(other ? { 2: other } : {}) });
      const { writes } = fakeServers({ played });
      await client.progress(CONFIG[name], episodeMedia(1, { positionMs: 600_000, updatedAt: Date.now() }));
      assert.deepEqual(writes, sent ? [`${name} progress`] : [], `${name} other ${other} played ${played}`);
    }
  }
});

async function connectServers() {
  await saveMediaConfig(CONFIG);
  for (const name of ["emby", "jellyfin"]) saveProviderLibraryMonitoring(name, { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "TV" }] });
}

test("live marks of both episodes mark the file, in either order", async () => {
  await connectServers();
  for (const order of [[1, 2], [2, 1]]) {
    await store({ 1: "unwatched", 2: "unwatched" });
    const { writes, files } = fakeServers();
    const config = await loadMediaConfig();
    const loopStore = createLoopStore();
    await applyWatchedTransition(episodeMedia(order[0], { source: "plex" }), config, loopStore);
    assert.deepEqual(writes, [], `one watched episode: ${order}`);
    await applyWatchedTransition(episodeMedia(order[1], { source: "plex" }), config, loopStore);
    assert.deepEqual([files.emby.UserData.Played, files.jellyfin.UserData.Played], [true, true], String(order));
  }
});

const manualRequest = (records) => {
  const headers = { "x-api-key": AUTH.apiKey };
  return { method: "POST", body: { records }, headers, cookies: {}, get(name) { return headers[String(name).toLowerCase()] || ""; } };
};
const response = () => ({ status() { return this; }, set() { return this; }, send() { return this; } });
const manualRecord = (number) => ({ media_type: "episode", title: `Shared Show - S01E0${number}`, tvdb_id: "71", season: 1, episode: number, watched_at: AT });

test("marking a season or each episode by hand marks the file, and unmarking unmarks it", async () => {
  await connectServers();
  for (const batches of [[[1, 2]], [[2, 1]], [[1], [2]], [[2], [1]]]) {
    await store({ 1: "unwatched", 2: "unwatched" });
    const { files } = fakeServers();
    for (const batch of batches) await handleManualWatch(manualRequest(batch.map(manualRecord)), response());
    assert.deepEqual([files.emby.UserData.Played, files.jellyfin.UserData.Played], [true, true], JSON.stringify(batches));
  }
  for (const batches of [[[1, 2]], [[2, 1]], [[1], [2]], [[2], [1]]]) {
    const ids = await store({ 1: "watched", 2: "watched" });
    const { writes, files } = fakeServers({ played: true });
    for (const [index, batch] of batches.entries()) {
      await manualUnwatchRecords(batch.map((number) => ids[number]));
      if (batches.length === 2 && index === 0) assert.deepEqual(writes, [], `one unwatched episode: ${JSON.stringify(batches)}`);
    }
    assert.deepEqual([files.emby.UserData.Played, files.jellyfin.UserData.Played], [false, false], JSON.stringify(batches));
  }
});

test("a Full Sync or Add Missing push by file ID checks every episode in the file", async () => {
  await connectServers();
  const config = await loadMediaConfig();
  const handlers = createPushOutHandlers({ loadRun: () => ({ scope: { servers: [{ connectionId: "legacy:emby", libraryIds: ["lib"] }] } }), assertLease() {}, loadConfig: async () => config });
  const action = { kind: "push_out", payload: { provider: "emby", connectionId: "legacy:emby", itemId: "file", libraryIds: ["lib"], media: episodeMedia(1) } };
  for (const [other, expected] of [["unwatched", "shared_file_state"], ["watched", undefined], [null, undefined]]) {
    await store({ 1: "watched", ...(other ? { 2: other } : {}) });
    fakeServers();
    const checked = await handlers.recheck(action, { runId: "onboarding", config });
    assert.equal(checked.reason, expected, `other ${other} ${JSON.stringify(checked)}`);
  }
});

test("rejecting a review does not unmark a file holding a watched episode", async () => {
  await connectServers();
  const config = await loadMediaConfig();
  const review = { id: "review-1", status: "pending", source: "emby", media_key: "k", media: { ...episodeMedia(1), wizardReview: { provider: "emby", connectionId: "legacy:emby", itemIds: ["file"] } } };
  await store({ 2: "watched" });
  const { writes } = fakeServers({ played: true });
  await assert.rejects(rejectWizardReview(review, { loadConfig: async () => config, assertLease() {} }), /S01E01-E02/);
  assert.deepEqual(writes, []);
});

// Another show of the same name, known to Plekt under its own ids.
async function storeNamesake(number, state, ids) {
  const media = { ...episodeMedia(number), ids, watched_at: new Date(clock += 60_000).toISOString() };
  const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "manual"), sync_action: state });
  await result.assetPrefetch?.catch?.(() => null);
  await repo.upsertPlaystateForMedia(media, state, media.watched_at);
  await repo.invalidateHistoryDerivedCaches("test");
  invalidateSeriesIdentityIndex(); // kept for a minute in the app
  return media;
}

test("a show with the same name and other ids stays apart", async () => {
  // The two proofs the rest of Plekt uses: both TMDB and TVDB differ, or the other show's id is known from two episodes.
  for (const [ids, theirs, episodes] of [[{ tvdb: "71", tmdb: "70" }, { tvdb: "999", tmdb: "998" }, [2]], [{ tvdb: "71" }, { tvdb: "999" }, [3, 2]]]) {
    for (const [name, client] of Object.entries(CLIENTS)) {
      await store({});
      let other;
      for (const number of episodes) other = await storeNamesake(number, "unwatched", theirs);
      const { writes } = fakeServers();
      await client.played(CONFIG[name], episodeMedia(1, { ids }));
      assert.deepEqual(writes, [`${name} played`], `${name} ${episodes}`);
      const mine = { ...episodeMedia(2), ids };
      assert.equal(sharedEpisodeHeldUnwatched(await repo.getCachedHistory())(mine), false, "the other show's unwatched episode does not block an import");
      const file = { type: "episode", title: "Shared Show - S01E01", season: 1, episode: 1, episodeEnd: 2, ids };
      assert.deepEqual([fileIndex([file])(other), fileIndex([file])(mine)], [false, true], "only its own show's episode is in the file");
    }
  }
});

test("nothing is written to a file that cannot be read", async () => {
  const byId = (id) => episodeMedia(1, { providerItems: { "emby:conn:mine": [id] }, sourceConnectionId: "mine" });
  await store({ 1: "watched" });
  // A stale ID is looked up again, and the write goes to the file found.
  let fake = fakeServers();
  await emby.markEmbyPlayed(CONFIG.emby, byId("stale"));
  assert.deepEqual(fake.writes, ["emby played"]);
  // No readable file: the write fails, and nothing is sent.
  fake = fakeServers({ unreadable: true, listed: false });
  const result = await emby.markEmbyPlayed(CONFIG.emby, byId("stale")).catch((error) => ({ status: "failed", detail: error.message }));
  assert.notEqual(result.status, "fulfilled");
  assert.deepEqual(fake.writes, []);
  for (const hold of [sharedFileHold(episodeMedia(1), "watched", async () => null), sharedFileResumeHold(episodeMedia(1), async () => null)]) {
    await assert.rejects(hold([{ Id: "file" }]), /nothing was written/);
  }
});

test("an empty episode number is read from the title", async () => {
  await store({ 1: "unwatched", 2: "watched" });
  const hold = sharedFileHold(episodeMedia(1, { episode: "", season: "" }), "watched");
  assert.equal(await hold([{ Id: "file", ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2 }]), "");
});
