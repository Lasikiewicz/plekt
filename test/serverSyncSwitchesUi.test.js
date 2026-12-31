// The Fast Local-Network Sync and Mirror switches in the server editor, and the Mirror preview on save.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

// Import with the build stamp the modules use themselves, so the state and dialog are the same copies.
const stamp = fs.readFileSync(new URL("../public/modules/server-sync-switches.js", import.meta.url), "utf8").match(/state\.js(\?v=[^"]+)/)[1];
const { state } = await import(`../public/modules/state.js${stamp}`);
const { bindMirrorPreview, fastLocalOn, fastLocalPatch, mirrorSavePatch, mirrorState, renderMirrorSwitch } = await import(`../public/modules/server-sync-switches.js${stamp}`);
const { initSettingsServers, mountServerEditor } = await import(`../public/modules/settings-servers.js${stamp}`);

const element = (extra = {}) => ({
  dataset: {}, classList: { contains: () => false, add() {}, remove() {}, toggle() {} }, handlers: {}, style: {},
  addEventListener(type, callback) { this.handlers[type] = callback; },
  setAttribute() {}, focus() {}, remove() {}, closest: () => null, querySelector: () => null, querySelectorAll: () => [], appendChild() {}, ...extra,
});
const sessionKey = () => "me";
const conn = (id, extra = {}) => ({ connectionId: id, provider: "emby", serverName: id, configured: true, isPrimary: id === "main", ...extra });
const config = (mirror, extra = {}) => ({
  connections: { main: conn("main", { upNextMirror: mirror.on }), extra: conn("extra") },
  upNextMirrors: { emby: { connectionId: "main", ...mirror } }, ...extra,
});

let requests = [];
let dialogs = [];
let answer = true;
let preview = {};
test.beforeEach((t) => {
  const previous = { fetch: globalThis.fetch, document: globalThis.document, saved: state.savedConfig };
  requests = [];
  dialogs = [];
  answer = true;
  preview = { complete: true, token: "t-1", order: ["<b>Lost</b> S1E2"], hides: [{ title: "Old & <i>gone</i>", reason: "Finished" }] };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json(url.endsWith("/sync") ? preview : { ok: true, config: state.savedConfig });
  };
  globalThis.document = {
    ...previous.document, addEventListener() {}, removeEventListener() {}, activeElement: null,
    documentElement: { classList: { contains: () => false } }, querySelectorAll: () => [], querySelector: () => null,
    createElement: () => {
      const buttons = {};
      return element({ querySelector: (selector) => (buttons[selector] ||= element()), buttons });
    },
    body: element({ appendChild(overlay) {
      dialogs.push(overlay.innerHTML);
      queueMicrotask(() => overlay.buttons[answer ? ".confirm-dialog-confirm" : ".confirm-dialog-cancel"].handlers.click());
    } }),
  };
  t.after(() => { globalThis.fetch = previous.fetch; globalThis.document = previous.document; state.savedConfig = previous.saved; });
});

test("the fast switch shows what applies and is sent only when it was changed", () => {
  assert.equal(fastLocalOn({ pacing: { profile: "standard", fastLocal: true } }), true);
  assert.equal(fastLocalOn({ pacing: { fastLocal: null, profile: null } }, { pacing: { profile: "fast" } }), true);
  assert.equal(fastLocalOn({ pacing: { fastLocal: false } }, { pacing: { profile: "fast" } }), false);
  assert.deepEqual(fastLocalPatch({ checked: false, defaultChecked: false }), {}, "an app-wide gentle profile stays");
  assert.deepEqual(fastLocalPatch({ checked: false, defaultChecked: true }), { pacing: { profile: null, fastLocal: false } });
  assert.deepEqual(fastLocalPatch({ checked: true, defaultChecked: false }), { pacing: { profile: "fast", fastLocal: true } });
});

test("only the main server of each app has the Mirror switch, and a waiting one says so", () => {
  const saved = config({ on: true, waiting: true });
  assert.equal(renderMirrorSwitch(conn("extra"), saved), "");
  assert.equal(renderMirrorSwitch(conn("main", { linkedViaAdmin: true }), saved), "");
  assert.equal(mirrorState(conn("main", { provider: "silo" }), saved), null);
  assert.match(renderMirrorSwitch(conn("main"), saved), /checked[\s\S]*changes nothing on this server until you accept its preview[\s\S]*data-mirror-preview/);
  assert.doesNotMatch(renderMirrorSwitch(conn("main"), config({ on: true, waiting: false })), /data-mirror-preview/);
  assert.equal(mirrorState(conn("legacy:emby"), { upNextMirrors: { emby: { connectionId: "legacy:emby", on: false } } }).on, false);
});

test("turning Mirror on shows the order and hides, with titles escaped", async () => {
  state.savedConfig = config({ on: false, waiting: false });
  assert.deepEqual(await mirrorSavePatch({ checked: true }, conn("main"), { sessionKey }), {
    connection: { upNextMirror: true }, root: { upNextMirrorPreview: { emby: "t-1" } },
  });
  assert.match(dialogs[0], /&lt;b&gt;Lost&lt;\/b&gt; S1E2[\s\S]*Hidden now: Old &amp; &lt;i&gt;gone&lt;\/i&gt; \(Finished\)/);
  assert.doesNotMatch(dialogs[0], /<b>Lost|<i>gone/);

  answer = false;
  assert.deepEqual(await mirrorSavePatch({ checked: true }, conn("main"), { sessionKey }), {}, "declined: Mirror is left out of the save");
  preview = { complete: false, order: [], hides: [] };
  assert.match((await mirrorSavePatch({ checked: true }, conn("main"), { sessionKey })).problem, /^Mirror was not turned on\. Plekt could not read Continue Watching/);
});

test("Mirror that did not change needs no preview; a waiting one asks again and off is sent", async () => {
  state.savedConfig = config({ on: true, waiting: false });
  assert.deepEqual(await mirrorSavePatch({ checked: true }, conn("main"), { sessionKey }), {});
  assert.deepEqual(await mirrorSavePatch({ checked: false }, conn("main"), { sessionKey }), { connection: { upNextMirror: false } });
  assert.deepEqual(await mirrorSavePatch(null, conn("main"), { sessionKey }), {});
  assert.equal(requests.length, 0);
  state.savedConfig = config({ on: true, waiting: true });
  assert.equal((await mirrorSavePatch({ checked: true }, conn("main"), { sessionKey })).connection.upNextMirror, true);
});

// Mounts the real editor with stand-in fields and presses Save.
async function saveEditor(id, fields, { onboarding = false } = {}) {
  let overlay;
  const messages = [];
  initSettingsServers({ setMessage: (...args) => messages.push(args), reloadSettingsConfig: async () => {} });
  const create = globalThis.document.createElement;
  const nodes = {
    ".server-editor-panel": element(), ".server-editor-status": element(), "[data-editor-save]": element(),
    ...Object.fromEntries(Object.entries(fields).map(([name, value]) => [`[data-editor-field="${name}"]`, element(value)])),
  };
  globalThis.document.createElement = () => {
    globalThis.document.createElement = create;
    overlay = element({ querySelector: (selector) => nodes[selector] || null });
    return overlay;
  };
  const host = element();
  mountServerEditor(id, element({ querySelector: (selector) => (selector === "[data-server-editor-host]" ? host : null) }), { onboarding });
  await nodes["[data-editor-save]"].handlers.click();
  return { messages, html: overlay.innerHTML, saved: requests.filter(({ url }) => url === "/api/config").map(({ body }) => body) };
}

test("saving the editor sends Mirror with its preview token, and never for an extra server", async () => {
  state.savedConfig = config({ on: false, waiting: false });
  const fields = { syncPreset: { value: "bidirectional" }, fastLocal: { checked: false, defaultChecked: false }, upNextMirror: { checked: true }, seerrInclude: { checked: true } };
  let result = await saveEditor("main", fields);
  assert.match(result.html, /data-editor-field="upNextMirror"/);
  assert.deepEqual(result.saved, [{
    connections: { main: { provider: "emby", sync: { preset: "bidirectional" }, upNextMirror: true, seerrInclude: true } }, upNextMirrorPreview: { emby: "t-1" },
  }]);

  requests = [];
  result = await saveEditor("extra", fields);
  assert.doesNotMatch(result.html, /data-editor-field="upNextMirror"/);
  assert.deepEqual(result.saved, [{ connections: { extra: { provider: "emby", sync: { preset: "bidirectional" }, seerrInclude: true } } }]);
});

test("a declined or failed preview still saves the other settings, in setup too", async () => {
  state.savedConfig = config({ on: true, waiting: true });
  const fields = { syncPreset: { value: "monitor" }, upNextMirror: { checked: true } };
  const expected = [{ connections: { main: { provider: "emby", sync: { preset: "monitor" } } } }];
  answer = false;
  let result = await saveEditor("main", fields);
  assert.deepEqual(result.saved, expected);
  assert.equal(result.messages[0][1], "success");

  requests = [];
  preview = { complete: false };
  result = await saveEditor("main", fields, { onboarding: true });
  assert.deepEqual(result.saved, expected);
  assert.match(result.messages[0][0], /Saved settings for main\. Mirror still waits for its preview\. Plekt could not read/);
  assert.equal(result.messages[0][1], "error");
});

test("no preview dialog opens for an editor that was closed meanwhile", async () => {
  state.savedConfig = config({ on: true, waiting: true });
  const button = element();
  const input = { checked: true, isConnected: true };
  const root = element({ isConnected: true, querySelector: (selector) => (selector === "[data-mirror-preview]" ? button : null) });
  const busy = [];
  bindMirrorPreview(root, conn("main"), { sessionKey, setStatus() {}, setBusy: (value) => busy.push(value) });
  const serve = globalThis.fetch;
  globalThis.fetch = async (...args) => { root.isConnected = input.isConnected = false; return serve(...args); };
  await button.handlers.click();
  assert.match((await mirrorSavePatch(input, conn("main"), { sessionKey })).problem, /closed before the preview was ready/);
  assert.deepEqual([dialogs.length, busy, requests.some(({ url }) => url === "/api/config")], [0, [true, false], false]);
});

test("every busy action of the editor also blocks Preview and accept", () => {
  const editor = fs.readFileSync(new URL("../public/modules/settings-servers.js", import.meta.url), "utf8");
  assert.match(editor.match(/const setBusy = [\s\S]*?};/)[0], /\[data-mirror-preview\]/);
});
