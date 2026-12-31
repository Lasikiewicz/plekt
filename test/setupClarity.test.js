import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackAddress, loopbackWebhookWarning } from "../public/modules/webhook-address.js";
import { firstPushExclusions, nothingToImport, setupStepDone, trackersReviewRow, updatesReviewRow } from "../public/modules/setup-truth.js";

test("a webhook address on this computer is warned about", () => {
  for (const url of ["http://localhost:5056/api/webhook", "http://127.0.0.1/api/webhook", "http://[::1]:5055/x"]) assert.ok(isLoopbackAddress(url), url);
  for (const url of ["http://192.168.1.50:5055/api/webhook", "https://plekt.example.com/x", "not a url"]) assert.equal(isLoopbackAddress(url), false, url);
  assert.match(loopbackWebhookWarning("http://localhost:5056/x"), /cannot reach Plekt/);
  assert.equal(loopbackWebhookWarning("http://192.168.1.50:5055/x"), "");
});

const done = (id, { onboarding = {}, servers = [], settled = true } = {}) => setupStepDone(id, {
  status: { trackers: [], metadata: {}, seerr: {}, onboarding: { acknowledgements: { webhooks: {} }, ...onboarding } },
  connections: () => servers, importsSettled: () => settled,
  webhookSetupRequired: (provider) => provider === "emby", webhookAckForServer: () => null, webhookPluginConfirmed: () => false,
});

test("Plugins, Options and Import & sync are not done before there is something done", () => {
  for (const id of ["webhooks", "options", "imports"]) assert.equal(done(id), false, id);
  const confirmed = { onboarding: { acknowledgements: { webhooks: {}, confirmedSteps: ["options", "imports"] } } };
  assert.equal(done("options", confirmed), true);
  assert.equal(done("imports", confirmed), true);
  assert.equal(done("imports", { ...confirmed, settled: false }), false);
  assert.equal(done("webhooks", { servers: [{ tested: true, provider: "plex" }] }), true);
  assert.equal(done("webhooks", { servers: [{ tested: true, provider: "emby" }] }), false);
});

test("Review reports only what is connected, including a tracker removed after its import", () => {
  assert.equal(updatesReviewRow([], true).status, "None");
  assert.doesNotMatch(updatesReviewRow([], true).detail, /ready/i);
  assert.match(updatesReviewRow([{ provider: "plex" }], true).detail, /No webhook setup is needed/);
  const row = trackersReviewRow({
    trackers: [{ provider: "simkl", label: "Simkl", connected: false }],
    onboarding: { acknowledgements: { trackersSkipped: true }, backgroundImports: { trackers: { simkl: { status: "complete" } } } },
  });
  assert.equal(row.status, "Disconnected");
  assert.match(row.detail, /Simkl: history was imported/);
});

test("Start fresh has nothing to import only while nothing was picked and the history is empty", () => {
  const status = { watchHistoryCount: 0, onboarding: { acknowledgements: { migration: { goal: "fresh" } }, backgroundImports: {} } };
  assert.equal(nothingToImport(status, () => false), true);
  assert.equal(nothingToImport(status, () => true), false);
  assert.equal(nothingToImport({ ...status, watchHistoryCount: 3 }, () => false), false);
});

test("a card with no artwork shows its title", async () => {
  globalThis.history ||= { state: null };
  globalThis.window ||= { location: { pathname: "/", origin: "http://plekt.test" }, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.document ||= { addEventListener() {}, querySelector: () => null, documentElement: { classList: { contains: () => false } } };
  globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
  const { posterMarkup } = await import("../public/modules/images.js");
  assert.match(posterMarkup({ title: "Heat <1995>" }), /poster-titled-text">Heat &lt;1995&gt;</);
  assert.doesNotMatch(posterMarkup({}), /poster-titled/);
});

test("Start fresh leaves out an app that cannot receive instead of blocking Continue", () => {
  const review = { targets: [{ key: "a", reason: "This role does not receive watches." }, { key: "b", reason: "" }] };
  assert.deepEqual(firstPushExclusions(review, ["c"], true), ["c", "a"]);
  assert.deepEqual(firstPushExclusions(review, ["c"], false), ["c"], "with older watches to send, the person decides");
  assert.deepEqual(firstPushExclusions(undefined, [], true), []);
});
