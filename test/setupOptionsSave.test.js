import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Item 81: Options choices are saved when changed, and Up Next waits for Continue on Import & sync.
makeTempDataDir("plekt-setup-options-save-");
const classes = new Set();
globalThis.document = { documentElement: { classList: { contains: (name) => classes.has(name) } }, dispatchEvent: () => true };

const { db } = await import("../server/src/db.js");
const { loadMediaConfig, publicMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { getOnboardingState, restartOnboarding, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { handleConfig } = await import("../server/src/routes/admin.js");
const { handleSetupStatus, handleSetupStep } = await import("../server/src/routes/onboarding.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { createSetupOptions } = await import("../public/modules/onboarding-options.js");

test.after(() => db.close());

const INPUTS = {
  watchImportMode: ["[data-setup-watch-import-mode]", { value: "now" }],
  fastLocalPacing: ["[data-setup-fast-local-sync]", { checked: true }],
  upNextSync: ["[data-setup-up-next-sync]", { checked: false }],
  unknownWatchDate: ["[data-setup-unknown-watch-date]", { value: "release_date" }],
  plexHistoricalSync: ["[data-setup-plex-historical-sync]", { value: "off" }],
};
const CHOSEN = { watchImportMode: "now", fastLocalPacing: true, upNextSync: false, unknownWatchDate: "release_date", plexHistoricalSync: false };

// The page's calls, answered by the real routes.
const calls = [];
async function api(url, options = {}) {
  const handler = { "/api/config": handleConfig, "/api/setup/step": handleSetupStep, "/api/setup/status": handleSetupStatus }[url];
  const body = options.body ? JSON.parse(options.body) : {};
  if (options.method === "POST") calls.push({ url, body, keepalive: options.keepalive });
  const res = { status(code) { this.code = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handler({ method: options.method || "GET", body, query: {}, cookies: {}, get: (name) => (name.toLowerCase() === "x-api-key" ? AUTH.apiKey : undefined) }, res);
  if ((res.code || 200) >= 400) throw new Error(res.body.error);
  return res.body;
}
// One opened (or refreshed) page.
async function openPage({ call = api, onSaveResult } = {}) {
  let status = await api("/api/setup/status");
  const page = { state: { token: "t", savedConfig: publicMediaConfig(await loadMediaConfig()) }, reloads: 0 };
  page.options = createSetupOptions({ api: call, state: page.state, getStatus: () => status, reloadStatus: async () => { page.reloads += 1; status = await api("/api/setup/status"); }, onSaveResult });
  page.change = (key, value) => { const [selector, input] = INPUTS[key]; return page.options.handleChange({ ...input, ...value, matches: (candidate) => candidate === selector }); };
  page.shown = () => Object.fromEntries(Object.keys(CHOSEN).map((key) => [key, page.options[key]()]));
  return page;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test.beforeEach(() => {
  classes.clear();
  db.prepare("DELETE FROM settings").run();
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", acknowledgements: { webhooks: {}, trackersSkipped: false } });
  calls.length = 0;
});

for (const [name, open] of [["first setup", () => {}], ["reopened setup", () => { restartOnboarding(); }], ["administrator viewing an added user", () => { classes.add("non-admin-user"); classes.add("supervised-child"); }]]) {
  test(`${name}: every choice survives a refresh, and Up Next is not in force yet`, async () => {
    open();
    const page = await openPage();
    for (const key of Object.keys(INPUTS)) assert.equal(page.change(key), true);
    await settle();
    assert.ok(calls.every((call) => call.keepalive), "a refresh straight after a click does not drop the save");
    assert.equal(page.reloads, 0, "the page is not drawn again under the person's hands");
    assert.deepEqual((await openPage()).shown(), CHOSEN);
    assert.equal((await loadMediaConfig()).upNextSync.enabled, true);
    assert.equal(calls.some((call) => call.body.upNextSync), false, "no Up Next save, which would ask for a push");
  });
}

test("Continue on Import & sync puts the Up Next draft in force and drops it", async () => {
  const page = await openPage();
  page.change("upNextSync");
  await page.options.applyUpNextDraft(true);
  assert.equal((await loadMediaConfig()).upNextSync.enabled, true, "an off choice is not applied by the on half");
  await page.options.applyUpNextDraft(false);
  assert.equal((await loadMediaConfig()).upNextSync.enabled, false);
  assert.equal(getOnboardingState().acknowledgements.upNextSyncDraft, null);
  calls.length = 0;
  await page.options.applyUpNextDraft();
  assert.deepEqual(calls, []);
});

test("changing Up Next back leaves nothing to apply, and a later Settings save replaces the draft", async () => {
  const page = await openPage();
  page.change("upNextSync");
  page.change("upNextSync", { checked: true });
  await page.options.applyUpNextDraft();
  assert.equal(calls.some((call) => call.body.upNextSync), false);
  page.change("upNextSync");
  await settle();
  await api("/api/config", { method: "POST", body: JSON.stringify({ upNextSync: { enabled: true } }) });
  assert.equal((await openPage()).options.upNextSync(), true);
});

test("an added user sends only what they may change", async () => {
  classes.add("user-role-session");
  const page = await openPage();
  assert.equal(page.options.canChangeShared(), false);
  page.change("upNextSync");
  page.change("unknownWatchDate");
  await page.options.finish({ confirm: true });
  assert.equal(calls.some((call) => call.url === "/api/config"), false);
  const again = await openPage();
  assert.equal(again.options.upNextSync(), false);
  assert.equal(again.options.unknownWatchDate(), "release_date");
});

test("one save at a time, the last choice wins, and leaving waits then reloads once", async () => {
  let running = 0, most = 0;
  const page = await openPage({ call: async (...args) => { running += 1; most = Math.max(most, running); await new Promise((resolve) => setTimeout(resolve, 5)); try { return await api(...args); } finally { running -= 1; } } });
  for (const value of ["now", "release_day", "episode_timing"]) page.change("watchImportMode", { value });
  page.change("unknownWatchDate");
  await page.options.finish();
  assert.equal(most, 1);
  assert.equal(page.reloads, 1);
  assert.equal((await openPage()).options.watchImportMode(), "episode_timing");
  await page.options.finish();
  assert.equal(page.reloads, 1, "nothing changed, nothing reloaded");
});

test("a refresh while a save is still running keeps the changes behind it", async () => {
  let open = true;
  // After the page is gone, answers no longer reach it and nothing queued is sent.
  const page = await openPage({ call: (...args) => (open ? api(...args).then((body) => (open ? body : new Promise(() => {}))) : Promise.reject(new Error("gone"))) });
  for (const key of Object.keys(INPUTS)) page.change(key);
  page.options.saveBeforeUnload();
  await Promise.resolve();
  open = false;
  await settle();
  assert.deepEqual((await openPage()).shown(), CHOSEN);
  calls.length = 0;
  (await openPage()).options.saveBeforeUnload();
  assert.deepEqual(calls, [], "nothing unsaved, nothing sent");
});

test("a failed save is reported, keeps the choice, and leaving tries again", async () => {
  let fail = true;
  const results = [];
  const page = await openPage({ call: (...args) => (fail ? Promise.reject(new Error("Disk full")) : api(...args)), onSaveResult: (error) => results.push(error?.message || null) });
  page.change("watchImportMode");
  await settle();
  assert.deepEqual(results, ["Disk full"]);
  assert.equal(page.options.watchImportMode(), "now");
  await assert.rejects(page.options.finish(), /Disk full/);
  fail = false;
  await page.options.finish();
  assert.equal((await openPage()).options.watchImportMode(), "now");
});
