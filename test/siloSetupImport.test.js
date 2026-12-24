import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-setup-import-");

const { getOnboardingState, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { startSiloSetupImport, cancelSiloSetupImport, clearSiloSetupImportsForTest } = await import("../server/src/utils/siloSetupImport.js");

test("startSiloSetupImport requires a connection id", async () => {
  await assert.rejects(() => startSiloSetupImport(""), { code: "SILO_CONNECTION_REQUIRED" });
});

test("cancelSiloSetupImport clears preview_required barriers", () => {
  clearSiloSetupImportsForTest();
  saveOnboardingState({
    accountClaimed: true,
    runState: "in_progress",
    backgroundImports: {
      servers: {},
      trackers: {},
      oneTime: {
        a: {
          source: "silo",
          connectionId: "silo-1",
          enabled: true,
          status: "preview_required",
          reviewCount: 3,
          jobId: "gone",
        },
      },
    },
  });
  cancelSiloSetupImport("silo-1");
  const entry = Object.values(getOnboardingState().backgroundImports.oneTime)[0];
  assert.equal(entry.enabled, false);
  assert.equal(entry.status, "cancelled");
});

// The pull itself needs a Silo server, so without one it starts and then fails.
// A startedAt stamp proves it got past the wait.
const siloEntry = () => Object.values(getOnboardingState().backgroundImports.oneTime || {}).find((entry) => entry.source === "silo");
const openSetup = (trackerStatus) => {
  clearSiloSetupImportsForTest();
  saveOnboardingState({
    accountClaimed: true,
    runState: "in_progress",
    completedAt: null,
    backgroundImports: { servers: {}, trackers: { trakt: { enabled: true, status: trackerStatus } }, oneTime: {} },
  });
};
const setTracker = (status) => saveOnboardingState({
  backgroundImports: { ...getOnboardingState().backgroundImports, trackers: { trakt: { enabled: true, status } } },
});
const settle = async () => { for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test("a Silo import waiting for a tracker starts once the tracker finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  openSetup("importing");
  const first = await startSiloSetupImport("silo-1");
  assert.equal(first.code, "TRACKER_IMPORTING_RETRYING");
  assert.equal(siloEntry().status, "importing");
  assert.equal(siloEntry().startedAt, undefined);
  // Asking again while it waits must not start a second one.
  assert.equal((await startSiloSetupImport("silo-1")).code, "TRACKER_IMPORTING_RETRYING");
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(siloEntry().startedAt, undefined, "still waiting");
  setTracker("complete");
  t.mock.timers.tick(5_000);
  await settle();
  assert.ok(siloEntry().startedAt, "the pull started");
  assert.equal(siloEntry().status, "failed", "no Silo server in this test");
});

test("a Silo import stops waiting at the shared 30 minute cap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  openSetup("importing");
  await startSiloSetupImport("silo-1");
  for (let i = 0; i < 361 && !siloEntry().startedAt; i += 1) { t.mock.timers.tick(5_000); await settle(); }
  assert.ok(siloEntry().startedAt, "the pull started at the cap");
});

test("cancelling a waiting Silo import stops its timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  openSetup("importing");
  await startSiloSetupImport("silo-1");
  cancelSiloSetupImport("silo-1");
  setTracker("complete");
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(siloEntry().status, "cancelled");
  assert.equal(siloEntry().startedAt, undefined);
});

test("setup refuses a Silo import with no library selected and never contacts Silo", async () => {
  const { beginSiloSetupPreview } = await import("../server/src/routes/siloHistory.js");
  const config = { connections: { "silo-1": { connectionId: "silo-1", provider: "silo", baseUrl: "http://silo.example", apiKey: "k", profileId: "p", configured: true, status: "connected" } } };
  let fetched = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched += 1; return Response.json({}); };
  try {
    await assert.rejects(() => beginSiloSetupPreview("silo-1", { loadMediaConfig: async () => config }), { code: "SILO_NO_LIBRARIES" });
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("the Silo review in setup never forwards, even with the box ticked; Settings and setups without a first transfer still can", async () => {
  const auth = await import("../server/src/utils/auth.js");
  const { AUTH } = await import("../server/src/appConfig.js");
  const { buildSiloPreviewBinding } = await import("../server/src/utils/siloHistoryImport.js");
  const { handleSiloHistory } = await import("../server/src/routes/siloHistory.js");
  let COOKIE = "";
  auth.setSessionCookie({ cookie: (name) => { COOKIE = name; } }, "probe");
  const connection = { connectionId: "silo-1", provider: "silo", baseUrl: "http://silo.example", apiKey: "k", profileId: "p", configured: true, status: "connected", libraryMonitoring: { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "Movies", type: "movie" }] } };
  const forwarded = [];
  const overrides = {
    loadMediaConfig: async () => ({ connections: { "silo-1": connection } }),
    fetchSiloProfileExport: async () => ({ history: [], progress: [] }),
    fetchSiloCatalogItems: async () => [],
    prepareSiloHistoryImport: async (_data, { connection: conn, selectedLibraryIds }) => ({ summary: {}, records: [], reviewItems: [], binding: buildSiloPreviewBinding(conn, selectedLibraryIds) }),
    commitSiloHistoryImport: async (_data, options) => { forwarded.push(options.forwardToTargets); return { ok: true, inserted: 1 }; },
  };
  const call = async (action, body, method = "POST") => {
    const res = { statusCode: 200, status(code) { res.statusCode = code; return res; }, set() { return res; }, send(text) { res.body = JSON.parse(text); return res; } };
    await handleSiloHistory({ method, query: body, body, cookies: { [COOKIE]: auth.signSession(AUTH.username, { role: "admin" }) }, headers: {}, get: () => "", resume() {}, url: "/", ip: "127.0.0.1" }, res, action, overrides);
    return res;
  };
  const review = async (setup) => {
    const { body: { jobId } } = await call("preview-start", { connectionId: "silo-1", setup });
    let status;
    for (let i = 0; i < 100; i += 1) { status = (await call("preview-status", { jobId }, "GET")).body; if (status.status !== "running") break; await new Promise((resolve) => setTimeout(resolve, 5)); }
    assert.equal(status.status, "complete", JSON.stringify(status));
    const res = await call("import", { jobId, setup, backup: false, forwardToTargets: true });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  };
  openSetup("complete");
  saveOnboardingState({ initialSyncEligible: true });
  await review(true);
  await review(false);
  saveOnboardingState({ initialSyncEligible: false });
  await review(true);
  assert.deepEqual(forwarded, [false, true, true]);
});
