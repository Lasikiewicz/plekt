// The page half of connecting, checking and disconnecting (setup test bugs 75, 77, 79, 83, 88).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

globalThis.window ||= { location: { origin: "http://localhost", pathname: "/", search: "", hash: "" }, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.location ||= globalThis.window.location;
globalThis.history ||= { state: null, replaceState() {}, pushState() {} };
globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.sessionStorage ||= globalThis.localStorage;
globalThis.document ||= {
  addEventListener() {}, dispatchEvent() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  documentElement: { classList: { contains: () => false } }, body: { classList: { contains: () => false } },
};

const { state } = await import("../public/modules/state.js");
const { saveCheckedConfig, serviceStatus, testConnectionById } = await import("../public/modules/connection-check.js");
const servers = await import("../public/modules/settings-servers.js");
const read = (file) => fs.readFileSync(path.join(import.meta.dirname, "../public/modules", file), "utf8");

const answers = [];
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  sent.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
  const { status = 200, body } = answers.shift() || { body: { ok: true } };
  return Response.json(body, { status });
};
test.after(() => { globalThis.fetch = realFetch; });
test.beforeEach(() => { answers.length = 0; sent.length = 0; });

test("disconnecting a manual server names it, not every account of its type", async () => {
  state.savedConfig = { emby: { configured: true, baseUrl: "http://10.0.0.2:8096" }, connections: {} };
  await servers.disconnectServerConnection("legacy:emby");
  assert.deepEqual([sent[0].method, sent[0].url], ["DELETE", "/api/media-connections/legacy%3Aemby"]);
  sent.length = 0;
  state.savedConfig = { connections: { "acc-1": { provider: "emby", configured: true, baseUrl: "http://10.0.0.3:8096" } } };
  await servers.disconnectServerConnection("acc-1");
  assert.equal(sent[0].url, "/api/media-connections/acc-1");
});

test("a disconnect that removed nothing is an error", async () => {
  state.savedConfig = { connections: { "acc-1": { provider: "emby", configured: true, baseUrl: "http://10.0.0.3:8096" } } };
  answers.push({ status: 404, body: { ok: false, removed: false, error: "Nothing was disconnected." } });
  await assert.rejects(servers.disconnectServerConnection("acc-1"), /Nothing was disconnected/);
});

test("a failed check is not saved and offers Save anyway; other refusals do not", async () => {
  answers.push({ body: { ok: false, saved: false, check: { code: "refused", error: "Seerr refused the key." } } });
  await assert.rejects(saveCheckedConfig({ seerr: {} }), (error) => error.canSaveAnyway === true && /Not saved\. Seerr refused the key\./.test(error.message));
  answers.push({ status: 400, body: { error: "Invalid configuration", details: ["seerr.baseUrl must be a valid URL"] } });
  await assert.rejects(saveCheckedConfig({ seerr: {} }), (error) => !error.canSaveAnyway && /valid URL/.test(error.message));
  await saveCheckedConfig({ seerr: {} }, { saveAnyway: true });
  assert.deepEqual(sent.map((call) => call.body.connectionCheck), ["required", "required", "save_anyway"]);
});

test("saved but failing details say Not working, never Configured", () => {
  assert.equal(serviceStatus({ configured: true, check: { ok: false } }), "Not working");
  assert.equal(serviceStatus({ configured: true, check: { ok: true } }), "Configured");
  assert.equal(serviceStatus({ configured: true }), "Configured");
  assert.equal(serviceStatus({ configured: false, check: { ok: false } }), "Not configured");
  const conn = (check) => ({ connectionId: "legacy:emby", provider: "emby", connected: true, configured: true, baseUrl: "http://10.0.0.2:8096", serverName: "", raw: { check } });
  const failed = servers.renderServerSummary(conn({ ok: false, error: "x" }), {});
  assert.match(failed, /Not working/);
  assert.doesNotMatch(failed, />Connected</);
  assert.match(servers.renderServerConnectionRows(conn({ ok: false, error: "Emby <b>refused</b>" }), {}), /Last check[\s\S]*Emby &lt;b&gt;refused/);
  assert.match(servers.renderServerSummary(conn(undefined), {}), />Connected</);
});

test("a test of the saved details updates the page; a test of typed ones does not", async () => {
  state.savedConfig = { emby: { configured: true, check: { ok: false } }, connections: { "legacy:emby": { check: { ok: false } } } };
  await testConnectionById("emby", "", { url: "http://10.0.0.2", token: "typed" });
  assert.equal(state.savedConfig.emby.check.ok, false);
  await testConnectionById("emby", "legacy:emby");
  assert.equal(state.savedConfig.emby.check.ok, true);
  assert.equal(state.savedConfig.connections["legacy:emby"].check.ok, true);
  assert.equal(sent.at(-1).body.connectionId, undefined);
});

test("the manual forms send the user ID and ask for the Plex username", () => {
  const source = read("settings-servers.js");
  assert.match(source, /userId: values\.userId \}\),\s*\}\),\s*onSave/);
  for (const file of ["settings-servers.js", "settings-services.js"]) {
    const field = read(file).match(/\{ key: "username", label: "Username"[^\n]*/)[0];
    assert.doesNotMatch(field, /optional: true/, file);
    assert.match(field, /Plekt needs it/, file);
  }
});

test("a long check result wraps in the setup and settings forms instead of widening a phone screen", () => {
  const form = read("settings-ui.js").split("export function ").find((part) => part.includes("settings-inline-actions"));
  assert.match(form, /statusEl\.style\.whiteSpace = "normal"/);
});
