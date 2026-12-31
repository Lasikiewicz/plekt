import test from "node:test";
import assert from "node:assert/strict";
import { createOnboardingTrackers } from "../public/modules/onboarding-trackers.js";

function fixture(trackers = []) {
  const requests = [];
  const errors = [];
  const status = { trackers, onboarding: { backgroundImports: { trackers: {} } } };
  const ui = createOnboardingTrackers({
    getStatus: () => status,
    api: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return {}; },
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage: (message) => errors.push(message),
  });
  return { ui, status, requests, errors };
}

const choose = (ui, provider, value = "two_way") => ui.handleChange({ value, matches: () => false, closest: () => ({ dataset: { trackerDirection: provider } }) });

test("onboarding tracker grid renders only registry status providers and escapes account names", () => {
  const { ui } = fixture([{ provider: "trakt", label: "Trakt", connected: true, username: '<script>bad</script>' }]);
  const html = ui.render();
  assert.match(html, /setup-step-intro--nowrap">Connect any watch trackers you use, or skip this step\. Selected imports start when you press Continue\./);
  assert.doesNotMatch(html, /Review selected imports|approved watches/i);
  // Connected cards do not echo the account name in this step; raw markup must never appear.
  assert.doesNotMatch(html, /Simkl|<script>|bad<\/script>/i);
  assert.match(fixture().ui.render(), /No watch trackers are currently available/);
});

test("tracker import choices remain independent and selected imports start together", async () => {
  const { ui, requests } = fixture([
    { provider: "trakt", label: "Trakt", connected: true },
    { provider: "simkl", label: "Simkl", connected: true },
    { provider: "future", label: "Future", connected: false },
  ]);
  ui.setImportChoice("simkl", false);
  assert.equal(await ui.startImports(), true);
  assert.deepEqual(requests.map((entry) => entry.body), [
    { target: "trakt", action: "start" }, { target: "simkl", action: "cancel" },
  ]);
});

test("returning to tracker setup preserves an existing import and can cancel it", async () => {
  const { ui, status, requests } = fixture([{ provider: "trakt", label: "Trakt", connected: true }]);
  status.onboarding.backgroundImports.trackers.trakt = { enabled: true, status: "importing", itemCount: 12 };
  assert.match(ui.render(), /12 items so far/);
  assert.equal(await ui.startImports(), true);
  assert.equal(requests.length, 0);
  ui.setImportChoice("trakt", false);
  assert.equal(await ui.startImports(), true);
  assert.deepEqual(requests[0].body, { target: "trakt", action: "cancel" });
});

test("cancelled tracker imports stay selected from setup intent and restart on Continue", async () => {
  const persisted = [];
  const status = {
    trackers: [{ provider: "trakt", label: "Trakt", connected: true }],
    onboarding: {
      backgroundImports: {
        trackers: { trakt: { enabled: true, status: "cancelled", error: "Import interrupted by a server restart; it will not restart automatically." } },
      },
    },
  };
  const requests = [];
  const ui = createOnboardingTrackers({
    suggestedChoice: () => true,
    getStatus: () => status,
    api: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { started: true }; },
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage() {},
    persistImportChoice: (provider, enabled) => persisted.push({ provider, enabled }),
  });
  assert.match(ui.render(), /checked/);
  assert.equal(await ui.startImports(), true);
  assert.deepEqual(requests[0].body, { target: "trakt", action: "start" });
  assert.deepEqual(persisted[0], { provider: "trakt", enabled: true });
  assert.equal(status.onboarding.backgroundImports.trackers.trakt.enabled, true);
  assert.equal(status.onboarding.backgroundImports.trackers.trakt.status, "importing");
});

test("a cancelled import does not uncheck the box when setup intent remains selected", async () => {
  const status = {
    trackers: [{ provider: "simkl", label: "Simkl", connected: true }],
    onboarding: {
      backgroundImports: {
        trackers: { simkl: { enabled: false, status: "cancelled" } },
      },
    },
  };
  const ui = createOnboardingTrackers({
    suggestedChoice: () => true,
    getStatus: () => status,
    api: async () => ({}),
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage() {},
  });
  assert.equal(ui.isImportSelected("simkl"), true);
  assert.match(ui.render(), /checked/);
});

test("failed import submission prevents continuing past the tracker step", async () => {
  const errors = [];
  const ui = createOnboardingTrackers({
    getStatus: () => ({ trackers: [{ provider: "trakt", connected: true }], onboarding: { backgroundImports: { trackers: {} } } }),
    api: async () => { throw new Error("Import unavailable"); },
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage: (message) => errors.push(message),
  });
  await assert.rejects(() => ui.startImports(), /Import unavailable/);
  assert.deepEqual(errors, ["Import unavailable"]);
});

test("selected tracker import starts through the normal lifecycle without preview approval", async () => {
  const requests = [];
  const status = { trackers: [{ provider: "trakt", label: "Trakt", connected: true }], onboarding: { backgroundImports: { trackers: {} } } };
  let statusRefreshes = 0;
  const ui = createOnboardingTrackers({
    getStatus: () => status,
    api: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      // Server marks importing; the client must not refresh status on success
      // or a late payload can snap Continue back to the Trackers step.
      status.onboarding.backgroundImports.trackers.trakt = { enabled: true, status: "importing", itemCount: 0 };
      return { started: true, status: "importing" };
    },
    renderSetupPage() {},
    loadSetupStatus: async () => { statusRefreshes += 1; },
    setMessage() {},
  });
  assert.equal(await ui.startImports(), true);
  assert.deepEqual(requests, [{ url: "/api/setup/import", body: { target: "trakt", action: "start" } }]);
  assert.equal(statusRefreshes, 0);
  assert.match(ui.render(), /Importing/);
});

test("zero-item tracker imports allow onboarding to continue", async () => {
  const ui = createOnboardingTrackers({
    getStatus: () => ({ trackers: [{ provider: "trakt", label: "Trakt", connected: true }], onboarding: { backgroundImports: { trackers: {} } } }),
    api: async () => ({ started: false, code: "NOTHING_TO_IMPORT" }),
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage() {},
  });
  assert.equal(await ui.startImports(), true);
});

test("parallel authorization flows retain provider identity across transient failure and completion", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => 1);
  t.mock.method(globalThis, "clearTimeout", () => {});
  const previousDocument = globalThis.document;
  globalThis.document = { querySelector: () => ({ value: "simkl-client" }) };
  t.after(() => { globalThis.document = previousDocument; });
  const requests = [];
  const errors = [];
  let failTrakt = true;
  const ui = createOnboardingTrackers({
    getStatus: () => ({ trackers: [
      { provider: "trakt", label: "Trakt" }, { provider: "simkl", label: "Simkl" },
    ] }),
    api: async (url, options) => {
      requests.push({ url, body: options?.body && JSON.parse(options.body) });
      if (url.endsWith("/start")) {
        const provider = url.includes("/simkl/") ? "simkl" : "trakt";
        return { flowId: `${provider}-flow`, verificationUrl: `https://${provider}.example/activate`, userCode: `${provider}-code`, expiresAt: Date.now() + 60000 };
      }
      if (url.includes("/trakt/") && failTrakt) { failTrakt = false; throw new Error("Temporary network error"); }
      return { status: "completed" };
    },
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage: (message) => errors.push(message),
  });
  await ui.connect("trakt");
  assert.deepEqual(errors.splice(0), ["Choose Two-way or Import only for Trakt first."]);
  assert.equal(requests.length, 0, "no sign-in starts without a choice");
  assert.doesNotMatch(ui.render(), /type="radio"[^>]*checked/, "nothing is preselected");
  choose(ui, "simkl", "import_only");
  assert.deepEqual(errors, [], "a choice for another tracker keeps the message");
  choose(ui, "trakt");
  assert.deepEqual(errors.splice(0), [""], "choosing clears it");
  await Promise.all([ui.connect("trakt"), ui.connect("simkl")]);
  assert.deepEqual(requests.map(({ body }) => body.syncDirection), ["two_way", "import_only"]);
  assert.match(ui.render(), /trakt-code/);
  assert.match(ui.render(), /simkl-code/);
  // The Simkl Client ID is bundled server-side; the browser never sends one.
  assert.equal("clientId" in (requests.find((entry) => entry.url.includes("/simkl/start")).body || {}), false);
  await ui.checkFlows();
  assert.match(ui.render(), /trakt-code/);
  assert.doesNotMatch(ui.render(), /simkl-code/);
  await ui.checkFlows();
  assert.doesNotMatch(ui.render(), /trakt-code/);
  assert.deepEqual(errors, []);
  assert.ok(requests.some((entry) => entry.url.endsWith("/simkl/simkl-flow/status")));
  assert.ok(requests.some((entry) => entry.url.endsWith("/trakt/trakt-flow/status")));
});

test("authorization polling honors retryAfter and clears a terminal flow", async (t) => {
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (_callback, delay) => { delays.push(delay); return 1; });
  t.mock.method(globalThis, "clearTimeout", () => {});
  const previousDocument = globalThis.document;
  globalThis.document = { querySelector: () => null };
  t.after(() => { globalThis.document = previousDocument; });
  let checks = 0;
  const errors = [];
  const ui = createOnboardingTrackers({
    getStatus: () => ({ trackers: [{ provider: "trakt", label: "Trakt" }] }),
    api: async (url) => {
      if (url.endsWith("/start")) return { flowId: "flow", verificationUrl: "https://trakt.example/activate", userCode: "test-code", intervalSeconds: 5, expiresAt: Date.now() + 60000 };
      return ++checks === 1 ? { status: "pending", retryAfter: 11 } : { status: "denied" };
    },
    renderSetupPage() {}, loadSetupStatus: async () => {}, setMessage: (message) => errors.push(message),
  });
  choose(ui, "trakt");
  await ui.connect("trakt");
  await ui.checkFlows();
  assert.equal(delays.at(-1), 11000);
  assert.match(ui.render(), /test-code/);
  await ui.checkFlows();
  assert.doesNotMatch(ui.render(), /test-code/);
  assert.match(errors[0], /Trakt authorization expired or was denied/);
  await ui.checkFlows();
  assert.equal(checks, 2);
});

test("a waiting code comes back once per sign-in with Cancel and its expiry, and Cancel removes it", async () => {
  const calls = [];
  let session = "a", waiting = true, renders = 0, cancelStatus = "denied", reloads = 0;
  const status = { trackers: [{ provider: "trakt", label: "Trakt", connected: false }, { provider: "simkl", label: "Simkl", connected: true }], onboarding: {} };
  const ui = createOnboardingTrackers({
    getStatus: () => status, sessionKey: () => session, renderSetupPage: () => { renders += 1; }, loadSetupStatus: async () => { reloads += 1; }, setMessage() {},
    api: async (url) => {
      calls.push(url);
      if (url.endsWith("/cancel")) return { status: cancelStatus };
      return { flow: waiting ? { flowId: "f1", userCode: "CODE1", verificationUrl: "https://trakt.tv/activate", intervalSeconds: 3600, expiresAt: Date.now() + 600_000 } : null };
    },
  });
  await ui.restoreFlows();
  await ui.restoreFlows();
  assert.deepEqual(calls, ["/api/tracker-auth/trakt/pending"], "asked once, and not for a connected tracker");
  assert.equal(renders, 1);
  assert.match(ui.render(), /CODE1[\s\S]*The code expires at \d[\s\S]*data-setup-tracker-cancel="trakt"/);
  await ui.cancel("trakt");
  assert.equal(calls.at(-1), "/api/tracker-auth/trakt/f1/cancel");
  assert.doesNotMatch(ui.render(), /CODE1/);
  assert.match(ui.render(), /data-setup-tracker-connect="trakt"/);

  session = "b";
  await ui.restoreFlows();
  cancelStatus = "completed";
  await ui.cancel("trakt");
  assert.equal(reloads, 1, "approved just before the cancel: the card shows the connection");

  session = "c";
  await ui.restoreFlows();
  assert.match(ui.render(), /CODE1/);
  session = "d";
  waiting = false;
  await ui.restoreFlows();
  assert.doesNotMatch(ui.render(), /CODE1/, "another person on the same page never sees it");
});
