import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

const originalDocument = {
  addEventListener: document.addEventListener,
  getElementById: document.getElementById,
  querySelectorAll: document.querySelectorAll,
  querySelector: document.querySelector,
  dispatchEvent: document.dispatchEvent,
  documentElement: document.documentElement,
};
const originalFetch = globalThis.fetch;

const handlers = {};
document.addEventListener = (type, handler) => { (handlers[type] ||= []).push(handler); };
document.getElementById = () => null;
document.querySelectorAll = () => [];
document.querySelector = () => null;
document.dispatchEvent = () => true;
document.documentElement = { classList: { contains: () => false, add() {}, remove() {}, toggle() {} } };

const onboardingSource = fs.readFileSync(new URL("../public/modules/onboarding.js", import.meta.url), "utf8");
const initialSyncSpecifier = onboardingSource.match(/initial-sync\.js\?v=[\d.]+/)?.[0] || "initial-sync.js";
const { initOnboarding, loadSetupStatus } = await import("../public/modules/onboarding.js");
const { renderInlineServicePanel } = await import("../public/modules/settings-ui.js");
const { renderLibraryMonitoringForConnection } = await import("../public/modules/library-monitoring.js");
const { state, elements } = await import("../public/modules/state.js");
const { loadInitialSyncSummary } = await import(`../public/modules/${initialSyncSpecifier}`);

const originalElements = {
  setupPageRoot: elements.setupPageRoot,
  sidebarOnboardingCta: elements.sidebarOnboardingCta,
};
test.after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(document, originalDocument);
  elements.setupPageRoot = originalElements.setupPageRoot;
  elements.sidebarOnboardingCta = originalElements.sidebarOnboardingCta;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Just enough of an element: markup is kept as text and each selector that a
// module asks for gets one stable stand-in that records its listeners.
function fakeElement(overrides = {}) {
  const found = new Map();
  const listeners = {};
  const classes = new Set();
  return {
    innerHTML: "", textContent: "", dataset: {}, style: {}, disabled: false, listeners, classes,
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (name) => classes.has(name) },
    querySelector(selector) {
      if (!found.has(selector)) found.set(selector, fakeElement());
      return found.get(selector);
    },
    querySelectorAll: () => [],
    addEventListener(type, handler) { listeners[type] = handler; },
    setAttribute() {},
    hasAttribute: () => false,
    ...overrides,
  };
}

function setupStatus(currentStep, runState = "in_progress") {
  return {
    onboarding: { currentStep, runState, initialSyncEligible: true, acknowledgements: { webhooks: {} }, backgroundImports: { servers: {}, trackers: {}, oneTime: {} }, pushSync: {} },
    migrationReview: { revision: "r1", targets: [] },
    servers: [], connections: [], trackers: [],
    metadata: { tmdbConfigured: false, builtInAvailable: {} }, seerr: {}, options: {},
    checklist: [{ id: "store_credential_key" }],
  };
}

const root = fakeElement({ contains: () => true, querySelector: () => null });
const cta = fakeElement();
const navigated = [];
const posted = [];
let status = setupStatus("overview");
let armResponse = { ok: true, status: 200, body: { ok: true } };
let transfer = { status: "not_started", destinations: [] };

test.beforeEach(() => {
  navigated.length = 0;
  posted.length = 0;
  status = setupStatus("overview");
  armResponse = { ok: true, status: 200, body: { ok: true } };
  transfer = { status: "not_started", destinations: [] };
});

globalThis.fetch = async (url, options = {}) => {
  const body = options.body ? JSON.parse(options.body) : null;
  if (options.method === "POST") posted.push({ url, body });
  if (url === "/api/setup/status") return { ok: true, status: 200, json: async () => structuredClone(status) };
  if (url === "/api/setup/initial-sync") return { ok: true, status: 200, json: async () => structuredClone(transfer) };
  if (url === "/api/setup/step" && body?.currentStep) status.onboarding.currentStep = body.currentStep;
  if (url === "/api/setup/complete") status.onboarding.runState = "completed";
  if (body?.startInitialSync) return { ok: armResponse.ok, status: armResponse.status, json: async () => armResponse.body };
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

state.token = "test-token";
state.activeView = "setup";
elements.setupPageRoot = root;
elements.sidebarOnboardingCta = cta;
initOnboarding({ navigateTo: (path) => navigated.push(path), authHeaders: () => ({}), setMessage() {} });

function click(action) {
  const button = { dataset: { setupAction: action } };
  const target = { closest: (selector) => (selector === "[data-setup-action]" ? button : null) };
  return Promise.all(handlers.click.map((handler) => handler({ target, preventDefault() {} })));
}

test("Finish Setup shows while setup is unfinished and never after completion", async () => {
  status = setupStatus("overview");
  await loadSetupStatus();
  assert.equal(cta.classes.has("hidden"), false);
  status = setupStatus("review", "completed");
  await loadSetupStatus();
  assert.equal(cta.classes.has("hidden"), true);
});

test("only the last step says Go to Settings, and both ways out of it complete setup", async () => {
  status = setupStatus("options");
  await loadSetupStatus();
  assert.match(root.innerHTML, />Exit to Settings</);
  posted.length = 0;
  await click("exit");
  assert.equal(posted.some((call) => call.url === "/api/setup/complete"), false);

  for (const [action, destination] of [["exit", "/settings"], ["complete", "/"]]) {
    status = setupStatus("review");
    await loadSetupStatus();
    assert.match(root.innerHTML, />Go to Settings</);
    assert.equal(cta.classes.has("hidden"), false);
    posted.length = 0;
    navigated.length = 0;
    await click(action);
    await settle();
    assert.equal(posted.filter((call) => call.url === "/api/setup/complete").length, 1);
    assert.deepEqual(navigated, [destination]);
    assert.equal(cta.classes.has("hidden"), true);
  }
});

test("Trackers Continue starts imports and advances without a status refresh race", async () => {
  status = setupStatus("trackers");
  status.onboarding.acknowledgements.migration = { goal: "merge" };
  status.trackers = [
    { provider: "trakt", label: "Trakt", connected: true },
    { provider: "simkl", label: "Simkl", connected: true },
  ];
  let importCalls = 0;
  let releaseImports;
  const importsStarted = new Promise((resolve) => { releaseImports = resolve; });
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (options.method === "POST") posted.push({ url, body });
    if (url === "/api/setup/status") return { ok: true, status: 200, json: async () => structuredClone(status) };
    if (url === "/api/setup/step" && body?.currentStep) {
      status.onboarding.currentStep = body.currentStep;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/setup/import") {
      importCalls += 1;
      await importsStarted;
      status.onboarding.backgroundImports.trackers[body.target] = { enabled: true, status: "importing", itemCount: 0 };
      return { ok: true, status: 200, json: async () => ({ ok: true, started: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await loadSetupStatus();
    assert.match(root.innerHTML, /<section class="settings-card setup-migration"/);
    assert.match(root.innerHTML, /What would you like to do\?/);
    assert.match(root.innerHTML, /value="merge" checked/);
    assert.doesNotMatch(root.innerHTML, /setup-migration--chosen|Setup goal:/);
    const continuing = click("continue");
    await settle();
    // Continue advances immediately; import POSTs finish in the background.
    assert.match(root.innerHTML, /Step 3 of 10/);
    assert.equal(importCalls, 2);
    releaseImports();
    await continuing;
    await settle();
    assert.match(root.innerHTML, /Step 3 of 10/);
  } finally {
    globalThis.fetch = previous;
  }
});

test("Continue on Import & sync advances, and shows its reason on the page when it cannot", async () => {
  status = setupStatus("imports");
  await loadSetupStatus();
  armResponse = { ok: false, status: 409, body: { error: "Connections changed. Review your destinations again." } };
  await click("continue");
  await settle();
  assert.match(root.innerHTML, /role="alert">Connections changed\. Review your destinations again\.</);
  assert.match(root.innerHTML, /Step 9 of 10/);

  armResponse = { ok: true, status: 200, body: { ok: true } };
  await click("continue");
  await settle();
  assert.match(root.innerHTML, /Step 10 of 10/);
  assert.doesNotMatch(root.innerHTML, /role="alert"/);
});

test("Import & sync sends nothing: Continue waits for every import, then starts the sync out and moves on", async () => {
  try {
    status = setupStatus("imports");
    status.onboarding.acknowledgements.migration = { goal: "merge" };
    status.trackers = [{ provider: "trakt", label: "Trakt", connected: true }, { provider: "simkl", label: "Simkl", connected: true }];
    status.onboarding.backgroundImports.trackers = {
      trakt: { enabled: true, status: "importing", itemCount: 10 },
      simkl: { enabled: true, status: "cancelled", error: "Import interrupted by a server restart." },
    };
    transfer = { status: "not_started", destinations: [] };
    await loadInitialSyncSummary();
    await loadSetupStatus();
    let html = root.innerHTML;
    assert.match(html, /Continue unlocks when every import is in\.[\s\S]*data-setup-action="continue" disabled>Continue</);
    assert.match(html, /data-setup-server="simkl"[\s\S]*>Interrupted<[\s\S]*data-setup-import-again="1">Import again</);
    assert.doesNotMatch(html, /setup-transfer-line|setup-transfer-row|Continue anyway/);
    assert.match(html, /nothing is sent to your apps yet/);
    posted.length = 0;
    await click("continue");
    await settle();
    assert.equal(posted.some((call) => call.body?.startInitialSync), false, "nothing goes out while an import is open");
    assert.match(root.innerHTML, /Step 9 of 10/);

    // A failed import can be skipped; then it no longer holds Continue.
    status.onboarding.backgroundImports.trackers = {
      trakt: { enabled: true, status: "complete", itemCount: 5519 },
      simkl: { enabled: false, status: "failed", error: "Simkl said no." },
    };
    await loadSetupStatus();
    html = root.innerHTML;
    assert.match(html, /data-setup-server="simkl"[\s\S]*>Skipped</);
    assert.match(html, /data-setup-action="continue">Continue</);

    // Every import is in: Continue arms the sync out once and moves on at once.
    transfer = { status: "waiting", destinations: [{ provider: "emby", label: "Emby", status: "waiting" }] };
    posted.length = 0;
    await click("continue");
    await settle();
    assert.equal(posted.filter((call) => call.body?.startInitialSync).length, 1);
    assert.match(root.innerHTML, /Step 10 of 10/);

    // Back on the step later: the sync out is followed in Sync Activity, not here.
    status.onboarding.currentStep = "imports";
    transfer = { status: "running", destinations: [{ provider: "emby", label: "Emby", status: "running", total: 40, pending: 10, confirmed: 30 }] };
    await loadInitialSyncSummary();
    await loadSetupStatus();
    html = root.innerHTML;
    assert.match(html, /Follow them in Sync Activity\./);
    assert.doesNotMatch(html, /Optional first push to your apps|setup-transfer-line/);
    posted.length = 0;
    // Nothing is left to start, so Continue skips the slow status reload that
    // once let a second press skip a step.
    const realFetch = globalThis.fetch;
    let statusReloads = 0;
    globalThis.fetch = (url, options) => { if (url === "/api/setup/status") statusReloads += 1; return realFetch(url, options); };
    try {
      await click("continue");
      await settle();
    } finally { globalThis.fetch = realFetch; }
    assert.equal(statusReloads, 0);
    assert.equal(posted.some((call) => call.body?.startInitialSync), false, "an armed transfer is never re-armed");
    assert.match(root.innerHTML, /Step 10 of 10/);
  } finally {
    transfer = { status: "not_started", destinations: [] };
    await loadInitialSyncSummary();
  }
});

test("the choices that shape the first sync are saved before Import & sync opens, by Continue or a step jump", async () => {
  const change = (name, value) => handlers.change.forEach((handler) => handler({ target: { value, matches: (selector) => selector === `[${name}]`, closest: () => null } }));
  const jump = (id) => Promise.all(handlers.click.map((handler) => handler({ target: { closest: (selector) => (selector === "[data-setup-step]" ? { dataset: { setupStep: id } } : null) }, preventDefault() {} })));
  for (const leave of [() => click("continue"), () => jump("imports"), async () => { await jump("backup"); await jump("imports"); }]) {
    status = setupStatus("options");
    status.connections = [{ provider: "plex", connectionId: "p1", connected: true, tested: true }];
    status.onboarding.acknowledgements.migration = { goal: "merge" };
    await loadSetupStatus();
    assert.match(root.innerHTML, /Step 8 of 10/);
    // Only a server receives watches: the unknown-date choice still applies.
    assert.match(root.innerHTML, /data-setup-unknown-watch-date-card/);
    change("data-setup-plex-historical-sync", "off");
    change("data-setup-unknown-watch-date", "release_date");
    posted.length = 0;
    await leave();
    await settle();
    const config = posted.findIndex((call) => call.url === "/api/config" && call.body.tuning?.plexHistoricalWatchedSync === false);
    const date = posted.findIndex((call) => call.body?.unknownWatchDate === "release_date");
    const opened = posted.findIndex((call) => call.body?.currentStep === "imports");
    const started = posted.findIndex((call) => call.url === "/api/setup/import");
    assert.ok(config >= 0 && date >= 0, "both choices are saved");
    assert.ok(opened > config && opened > date, "saved before the step opens");
    assert.ok(started > date, "saved before an import starts");
    assert.match(root.innerHTML, /Step 9 of 10/);
  }
});

test("a late status answer never moves the wizard back, and one press moves one step", async () => {
  status = setupStatus("options");
  await loadSetupStatus();
  const realFetch = globalThis.fetch;
  try {
    // This answer was read before the step change and arrives after the change is saved.
    let release;
    globalThis.fetch = async (url, options) => {
      if (url !== "/api/setup/status") return realFetch(url, options);
      const old = structuredClone(status);
      await new Promise((resolve) => { release = resolve; });
      return { ok: true, status: 200, json: async () => old };
    };
    const late = loadSetupStatus();
    await settle();
    await click("back");
    await settle();
    assert.match(root.innerHTML, /Step 7 of 10/);
    release();
    await late;
    assert.match(root.innerHTML, /Step 7 of 10/, "still on the step that was opened");
  } finally { globalThis.fetch = realFetch; }

  // Another status answer names a later step while Continue is still saving.
  status = setupStatus("options");
  await loadSetupStatus();
  posted.length = 0;
  const pressed = click("continue");
  status.onboarding.currentStep = "imports";
  await pressed;
  await settle();
  assert.deepEqual(posted.filter((call) => call.body?.currentStep).map((call) => call.body.currentStep), ["imports"]);
  assert.match(root.innerHTML, /Step 9 of 10/);
});

test("a choice that cannot be saved keeps the wizard off Import & sync", async () => {
  status = setupStatus("options");
  await loadSetupStatus();
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options) => (url === "/api/config" ? { ok: false, status: 500, json: async () => ({ error: "Disk full" }) } : previous(url, options));
  try {
    handlers.change.forEach((handler) => handler({ target: { value: "on", matches: (selector) => selector === "[data-setup-plex-historical-sync]", closest: () => null } }));
    await Promise.all(handlers.click.map((handler) => handler({ target: { closest: (selector) => (selector === "[data-setup-step]" ? { dataset: { setupStep: "imports" } } : null) }, preventDefault() {} })));
    await settle();
    assert.match(root.innerHTML, /role="alert">Disk full</);
    assert.match(root.innerHTML, /Step 8 of 10/);
  } finally { globalThis.fetch = previous; }
  await click("continue");
  await settle();
});

test("Import & sync keeps polling through a server restart, so an interrupted import shows", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const wait = () => new Promise((resolve) => realSetTimeout(resolve, 5));
  const timers = [];
  const previous = globalThis.fetch;
  let down = false;
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 1e9 + timers.length; };
  globalThis.fetch = async (url, options) => {
    if (down && url === "/api/setup/status") throw new TypeError("Failed to fetch");
    return previous(url, options);
  };
  // Only the newest poll is live: each render clears the one before it.
  const poll = () => {
    const live = timers.filter((timer) => [1500, 5000].includes(timer.ms)).at(-1);
    assert.ok(live, "an import status poll is scheduled");
    timers.length = 0;
    return live;
  };
  try {
    status = setupStatus("imports", "completed");
    status.trackers = [{ provider: "trakt", label: "Trakt", connected: true }];
    status.onboarding.backgroundImports.trackers.trakt = { enabled: true, status: "importing", itemCount: 9029 };
    await loadSetupStatus();
    assert.match(root.innerHTML, /Importing/);
    await loadSetupStatus();
    await wait();
    let timer = poll();
    assert.equal(timer.ms, 1500);

    // The server is down: the poll fails, and must schedule another try.
    down = true;
    timer.fn();
    await wait();
    timer = poll();
    assert.equal(timer.ms, 5000);

    // Back up after the restart, which marked the import interrupted.
    down = false;
    status.onboarding.backgroundImports.trackers.trakt = { enabled: true, status: "cancelled", error: "Import interrupted by a server restart; it will not restart automatically." };
    timer.fn();
    await wait();
    assert.match(root.innerHTML, /interrupted/i);
    assert.doesNotMatch(root.innerHTML, /tracker items read so far/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.fetch = previous;
  }
});

test("an inline key save reports that it saved", async () => {
  const panel = fakeElement();
  renderInlineServicePanel(panel, { fields: [{ key: "apiKey", label: "API Key", secret: true }], onSave: async () => {} });
  assert.match(panel.innerHTML, /type="password"/);
  assert.match(panel.innerHTML, /settings-inline-actions[\s\S]*settings-modal-status[\s\S]*settings-inline-save/);
  await panel.querySelector(".settings-inline-save").listeners.click();
  assert.equal(panel.querySelector(".settings-modal-status").textContent, "✔ Saved.");

  const own = fakeElement();
  renderInlineServicePanel(own, { onSave: async (_values, ui) => ui.setStatus("Saved and tested.") });
  await own.querySelector(".settings-inline-save").listeners.click();
  assert.equal(own.querySelector(".settings-modal-status").textContent, "Saved and tested.");

  const failed = fakeElement();
  renderInlineServicePanel(failed, { onSave: async () => { throw new Error("Bad key"); } });
  await failed.querySelector(".settings-inline-save").listeners.click();
  assert.equal(failed.querySelector(".settings-modal-status").textContent, "Bad key");

  const guided = fakeElement();
  renderInlineServicePanel(guided, {
    fields: [{ key: "apiKey", label: "API Key (v3)", secret: true, help: '<a href="https://www.themoviedb.org/settings/api">themoviedb.org</a>', helpIsHtml: true }],
    helpHtml: "<p>Request a Developer key</p>",
    onSave: async () => {},
  });
  assert.match(guided.innerHTML, /themoviedb\.org\/settings\/api/);
  assert.match(guided.innerHTML, /settings-inline-panel--with-help/);
  assert.match(guided.innerHTML, /settings-inline-help[\s\S]*Request a Developer key/);
});

test("the wizard's library list offers Select all, then one Save for every tick", async () => {
  state.savedConfig = { connections: { jf: { connectionId: "jf", provider: "jellyfin", configured: true, baseUrl: "http://jf", apiKey: "configured", userId: "u" } }, libraryMonitoring: { connections: { jf: { connected: true, hasSelectedLibraries: false, selectedIds: [], selectedLibraries: [] } } } };
  const saves = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === "PUT") saves.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, libraries: [{ id: "1", name: "Films" }, { id: "2", name: "Shows" }], saved: { selectedIds: ["1", "2"] } }) };
  };
  const host = fakeElement({ hasAttribute: (name) => name === "data-library-monitoring-select-all" });
  // The panel looks itself up in the document each time it redraws.
  document.querySelectorAll = () => [host];
  try {
    renderLibraryMonitoringForConnection(host, "jf", state.savedConfig, { mode: "inline" });
    await settle();
    assert.match(host.innerHTML, />Select all</);
    assert.doesNotMatch(host.innerHTML, /\schecked\b/, "nothing is pre-ticked, as in the Plex picker");
    host.querySelector("[data-library-monitoring-all]").listeners.click();
    assert.equal(host.innerHTML.match(/\schecked\b/g).length, 2);
    assert.equal(saves.length, 0);
    host.querySelector("[data-library-monitoring-save]").listeners.click();
    await settle();
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].selectedIds, ["1", "2"]);
  } finally {
    globalThis.fetch = previous;
  }
});

test("a tracker import shows a filled progress bar with an estimated time left", async () => {
  const previous = globalThis.fetch;
  try {
  status = setupStatus("imports");
  status.trackers = [{ provider: "trakt", label: "Trakt", connected: true }];
  status.onboarding.backgroundImports.trackers.trakt = { enabled: true, status: "importing", itemCount: 9029, progress: { done: 2763, total: 5526, startedAt: Date.now() - 150_000 } };
  await loadSetupStatus();
  assert.match(root.innerHTML, /aria-valuenow="50"><div class="setup-import-progress-fill" style="width:50%">/);
  assert.match(root.innerHTML, /2,763 of 5,526 watches imported · about 3 min left\./);
  assert.doesNotMatch(root.innerHTML, /tracker items read so far/);
  status.onboarding.backgroundImports.trackers.trakt.progress = { done: 100, total: 5526, startedAt: Date.now() - 400_000 };
  await loadSetupStatus();
  assert.match(root.innerHTML, /100 of 5,526 watches imported · about 6 h left\./);
  status.onboarding.backgroundImports.trackers.trakt.progress = { done: 5, total: 5526, startedAt: Date.now() - 2_000 };
  await loadSetupStatus();
  assert.match(root.innerHTML, /5 of 5,526 watches imported\.</);
  } finally {
    globalThis.fetch = previous;
    // Nothing left importing or pending, so the real poll stops.
    status = setupStatus("overview");
    await loadSetupStatus();
  }
});

test("an Up Next choice held by setup is put in force by Continue on Import & sync, never before", async () => {
  // The wizard's own copy of the module: an earlier test left it with a started transfer.
  const source = fs.readFileSync(new URL("../public/modules/onboarding.js", import.meta.url), "utf8");
  const wizardSync = await import(`../public/modules/${source.match(/initial-sync\.js\?v=[\d.]+/)[0]}`);
  const order = () => posted.map((call) => (call.body?.startInitialSync ? "start" : call.body?.upNextSync ? `upNext:${call.body.upNextSync.enabled}` : null)).filter(Boolean);
  const open = async (upNextSyncDraft) => {
    transfer = { status: "not_started", destinations: [] };
    status = setupStatus("imports");
    status.options = { upNextSync: !upNextSyncDraft, upNextSyncDraft };
    state.savedConfig = {};
    await wizardSync.loadInitialSyncSummary();
    await loadSetupStatus();
    posted.length = 0;
    await click("continue");
    await settle();
  };
  await open(false);
  assert.deepEqual(order(), ["upNext:false", "start"], "off sends nothing, so it is in force before the start");
  await open(true);
  assert.deepEqual(order(), ["start", "upNext:true"], "on asks for a push, so it waits for the start");
  armResponse = { ok: false, status: 409, body: { error: "Connections changed" } };
  await open(true);
  assert.deepEqual(order(), ["start"], "a refused start pushes nothing");
  armResponse = { ok: true, status: 200, body: { ok: true } };
});
