import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { fakeAdapter } from "./syncWizardHelpers.js";

// Setup's Netflix and Tautulli imports must leave sending to the first transfer; the same endpoints used from
// Settings, or in a setup that has no first transfer, keep sending through the normal queue.
makeTempDataDir("plekt-setup-one-time-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";

const { db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { saveMediaConfig, loadMediaConfig } = await import("../server/src/utils/configStore.js");
const { saveProviderLibraryMonitoring } = await import("../server/src/utils/librarySelection.js");
const { saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { handleNetflixImport } = await import("../server/src/routes/netflixImport.js");
const { handleTautulli } = await import("../server/src/routes/tautulli.js");
const { prepareNetflixImport, saveNetflixPreview } = await import("../server/src/utils/netflixImport.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { runInitialServerPush } = await import("../server/src/utils/initialSyncServerPush.js");

let COOKIE = "";
auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
async function post(handler, body) {
  const res = { statusCode: 200, status(code) { res.statusCode = code; return res; }, set() { return res; }, send(text) { res.payload = JSON.parse(text); return res; } };
  await handler({ method: "POST", cookies: { [COOKIE]: auth.signSession(AUTH.username, { role: "admin" }) }, headers: {}, get: () => undefined, body, resume() {}, ip: "127.0.0.1" }, res, "import");
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload;
}

const HOSTS = { emby: "emby.example", jellyfin: "jellyfin.example" };
const played = { emby: [], jellyfin: [] };
const tautulliPlay = {
  media_type: "movie", title: "Tautulli Film", rating_key: "9", user_id: "1", user: "me", percent_complete: 100, watched_status: 1,
  date: 1_600_000_000, stopped: 1_600_000_000, guids: ["tmdb://202"], guid: "tmdb://202", id: 5, reference_id: 5,
};
const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });

beforeEach(async () => {
  for (const table of ["settings", "watch_history", "playstate", "loop_keys", "initial_sync_items"]) db.prepare(`DELETE FROM ${table}`).run();
  played.emby.length = 0; played.jellyfin.length = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url || input);
    if (url.hostname === "tautulli.example") {
      const cmd = url.searchParams.get("cmd");
      const data = cmd === "get_user_names" ? [{ user_id: 1, friendly_name: "me" }]
        : cmd === "get_history" ? { data: url.searchParams.get("media_type") === "movie" ? [tautulliPlay] : [] } : {};
      return Response.json({ response: { result: "success", data } });
    }
    const provider = Object.keys(HOSTS).find((key) => HOSTS[key] === url.hostname);
    if (!provider) return Response.json({}, { status: 404 });
    if ((options.method || "GET") === "POST" && /PlayedItems/.test(url.pathname)) { played[provider].push(url.pathname.split("/").pop()); return Response.json({ Played: true }); }
    if (url.pathname.endsWith("/Ancestors")) return Response.json([{ Id: "lib", Type: "CollectionFolder", Name: "Movies" }]);
    const items = [["netflix", "101", "Netflix Film"], ["tautulli", "202", "Tautulli Film"]]
      .map(([id, tmdb, name]) => ({ Id: id, Name: name, Type: "Movie", ProviderIds: { Tmdb: tmdb }, UserData: { Played: played[provider].includes(id) } }));
    const one = items.find((item) => url.pathname.endsWith(`/${item.Id}`));
    return Response.json(one || { Items: items, TotalRecordCount: items.length });
  };
  await saveMediaConfig({
    emby: { baseUrl: "http://emby.example", apiKey: "k", userId: "u" },
    jellyfin: { baseUrl: "http://jellyfin.example", apiKey: "k", userId: "u" },
    tautulli: { baseUrl: "http://tautulli.example", apiKey: "t", userId: "1" },
  });
  for (const provider of Object.keys(HOSTS)) await saveProviderLibraryMonitoring(provider, { selectedIds: ["lib"] });
});

const openSetup = (patch = {}) => saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true, currentStep: "imports", ...patch });
async function importBoth(flags) {
  const preview = await prepareNetflixImport("Title,Date\nNetflix Film,1/1/24", {
    getHistory: async () => [], search: async () => [], getSeasonLists: async () => [], getEpisodeAliases: async () => [],
  });
  preview.reviews = [];
  preview.records = [{ media_type: "movie", title: "Netflix Film", tmdb_id: "101", watched_at: "2024-01-01T12:00:00.000Z", source: "netflix_import", sync_action: "watched" }];
  await post(handleNetflixImport, { previewId: saveNetflixPreview(preview), reviewedRows: [], ...flags });
  await post(handleTautulli, { userId: "1", backup: false, ...flags });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM watch_history").get().n, 2);
}
const dispatch = async () => syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), () => {});

async function firstTransfer(provider) {
  const config = await loadMediaConfig();
  const items = () => [["netflix", "101", "Netflix Film"], ["tautulli", "202", "Tautulli Film"]]
    .map(([id, tmdb, title]) => ({ id, title, ids: { tmdb }, state: played[provider].includes(id) ? "watched" : "unwatched" }));
  const wrap = (method) => (connection, options) => fakeAdapter({ libraries: new Proxy({}, { get: () => items() }) })[method](connection, options);
  await runInitialServerPush({
    config, provider, current: async () => config, lease() {}, backup: async () => {}, setItems() {}, updateItems() {},
    deps: {
      clients: { listEmbyLibraries: async () => [{ id: "lib" }], listJellyfinLibraries: async () => [{ id: "lib" }] },
      adapters: { [provider]: { verifiesCompleteness: true, fetchPlayed: wrap("fetchPlayed"), fetchUnplayed: wrap("fetchUnplayed"),
        normalize: async (item) => ({ itemId: item.id, copies: [item.id], lastPlayedAt: 1, media: { type: "movie", title: item.title, ids: item.ids } }) } },
      handlerDeps: { ops: {
        readPlayed: async (_p, _c, id) => played[provider].includes(id),
        markPlayed: async (_p, _c, { itemId }) => { played[provider].push(itemId); return { status: "fulfilled", itemId, dateApplied: true }; },
      } },
    },
  });
}

test("setup imports wait for Continue, then reach a chosen server exactly once and a left out one never", async () => {
  openSetup();
  await importBoth({ setup: true });
  await dispatch();
  assert.deepEqual(played, { emby: [], jellyfin: [] }, "nothing is sent before Continue");
  await firstTransfer("emby");
  await dispatch();
  await firstTransfer("emby");
  assert.deepEqual(played.emby.sort(), ["netflix", "tautulli"]);
  assert.deepEqual(played.jellyfin, [], "left out");
});

test("the same imports from Settings while setup is unfinished are still sent", async () => {
  openSetup();
  await importBoth({});
  await dispatch();
  assert.deepEqual(played.emby.sort(), ["netflix", "tautulli"]);
  assert.deepEqual(played.jellyfin.sort(), ["netflix", "tautulli"]);
});

test("a setup without a first transfer still sends its imports", async () => {
  openSetup({ initialSyncEligible: false, runState: "not_started" });
  await importBoth({ setup: true });
  await dispatch();
  assert.deepEqual(played.emby.sort(), ["netflix", "tautulli"]);
});
