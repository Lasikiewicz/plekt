// Settings > Sync > Send watched to servers (public/modules/add-missing-watches.js).
import test from "node:test";
import assert from "node:assert/strict";

globalThis.history ||= { state: null };
globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
const { createAddMissingPanel, missingWatchesMarkup, missingWatchesText, serverNameParts } = await import("../public/modules/add-missing-watches.js");

const PLEX = { connectionId: "p", provider: "plex", label: "Plex · Den · Anna", libraries: ["Films"], reason: "" };
const EMBY = { connectionId: "e", provider: "emby", label: "Emby · Home", libraries: ["Films"], reason: "" };
const SILO = { connectionId: "s", provider: "silo", label: "Silo", libraries: [], reason: "Select monitored libraries." };
const view = (servers, extra = {}) => ({ servers, loading: false, running: "", stopping: false, error: "", notice: "", dismissable: false, ...extra });

function fakeHost() {
  const listeners = new Set();
  return {
    innerHTML: "",
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    querySelectorAll: () => [],
    querySelector: () => null,
    listeners,
  };
}

function stubServer(t, handle) {
  const calls = [];
  const previous = globalThis.fetch;
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  t.after(() => { globalThis.fetch = previous; globalThis.document = previousDocument; });
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push(body ? body.action : String(url));
    const { httpStatus: status = 200, ...payload } = await handle(String(url), body);
    return { ok: status < 400, status, json: async () => payload };
  };
  return calls;
}

test("each server shows its app icon, name and what it is missing", () => {
  assert.deepEqual(serverNameParts(PLEX.label), { name: "Den", account: "Anna" });
  assert.deepEqual(serverNameParts("Silo"), { name: "Silo", account: "" });
  const html = missingWatchesMarkup(view([{ ...PLEX, status: "ready", missing: 12, held: 1 }, { ...EMBY, status: "ready", missing: 0, held: 0 }, SILO]));
  assert.match(html, /icons\/plex\.svg/);
  assert.match(html, />Send 12</);
  assert.match(html, /1 title left out because the match or watch date is uncertain/);
  assert.match(html, /Up to date/);
  assert.match(html, /Select monitored libraries\.[\s\S]*Open Media servers/);
  assert.doesNotMatch(html, /Send all/, "one server to send to needs no Send all");
  assert.match(missingWatchesMarkup(view([{ ...PLEX, status: "ready", missing: 12 }, { ...EMBY, status: "ready", missing: 3 }])), /Send all 15/);
});

test("nothing is called up to date when uncertain matches were left out", () => {
  assert.equal(missingWatchesText({ status: "ready", missing: 0, held: 2 }).text, "Nothing to send");
  assert.equal(missingWatchesText({ status: "error", error: "Watched sync paused.", confirmed: 4 }).text, "Watched sync paused. 4 sent before it stopped.");
});

test("names from a server are escaped", () => {
  assert.doesNotMatch(missingWatchesMarkup(view([{ ...PLEX, label: "Plex · <img src=x>" }])), /<img src=x>/);
});

test("checking sends nothing, one failed check leaves the others usable, and Send sends only that server", async (t) => {
  let started = null;
  const calls = stubServer(t, (url, body) => {
    if (body?.action === "preview") return body.connectionId === "e" ? { httpStatus: 400, error: "Emby is offline." } : { revision: "r1", missing: 2, held: 0 };
    if (body?.action === "start") { started = body.servers; return { operationId: "op" }; }
    if (url.includes("id=op")) return { status: "completed", meta: { servers: [{ connectionId: "p", status: "completed", confirmed: 2, already: 0, held: 0 }] } };
    return { servers: [PLEX, EMBY, SILO], activity: null };
  });
  const status = (id) => panel.view.servers.find((server) => server.connectionId === id);
  const panel = createAddMissingPanel(fakeHost(), { pollMs: 1 });
  await panel.check();
  assert.deepEqual(calls, ["/api/add-missing-watches", "preview", "preview"]);
  assert.equal(status("p").missing, 2);
  assert.equal(status("e").error, "Emby is offline.");
  await panel.add("p");
  assert.deepEqual(started, [{ connectionId: "p", revision: "r1" }]);
  assert.equal(missingWatchesText(status("p")).text, "2 sent");
  assert.equal(panel.view.running, "");
});

test("reopening the page follows a transfer that is still running instead of starting a check", async (t) => {
  let polls = 0;
  const calls = stubServer(t, () => ({}));
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const servers = [{ connectionId: "p", status: polls ? "completed" : "running", done: 1, total: 2, confirmed: polls ? 2 : 1 }];
    const payload = String(url).includes("id=")
      ? { status: polls++ ? "completed" : "running", meta: { servers } }
      : { servers: [PLEX], activity: { id: "op" } };
    return { ok: true, status: 200, json: async () => payload };
  };
  const panel = createAddMissingPanel(fakeHost(), { pollMs: 1 });
  await panel.check();
  assert.equal(calls.length, 3);
  assert.equal(panel.view.servers[0].confirmed, 2);
});

test("a server switched off is not checked or sent to, and the choice is remembered", async (t) => {
  const stored = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  t.after(() => { globalThis.localStorage = previous; });
  const checked = [];
  stubServer(t, (_url, body) => {
    if (body) { checked.push(body.connectionId); return { revision: "r1", missing: 2, held: 0 }; }
    return { servers: [PLEX, EMBY, SILO], activity: null };
  });
  const panel = createAddMissingPanel(fakeHost(), { pollMs: 1 });
  await panel.load();
  assert.equal(missingWatchesMarkup(panel.view).match(/role="switch"/g).length, 2, "a server that cannot receive has no switch");
  panel.toggle("e");
  await panel.check();
  assert.deepEqual(checked, ["p"]);
  panel.toggle("p");
  assert.match(missingWatchesMarkup(panel.view), /data-add-missing-check disabled/);
  assert.doesNotMatch(missingWatchesMarkup(panel.view), />Send 2</);
  panel.toggle("p");
  assert.match(missingWatchesMarkup(panel.view), />Send 2</, "turning it back on keeps the check result");
  const host = fakeHost();
  const reopened = createAddMissingPanel(host);
  await reopened.load();
  assert.deepEqual(reopened.view.servers.map((server) => Boolean(server.off)), [false, true, false]);
  assert.ok(host.innerHTML.indexOf("data-add-missing-check") > host.innerHTML.indexOf("add-missing-rows"), "the check button is below the list");
});

test("after connecting a server only that server is offered", async (t) => {
  stubServer(t, () => ({ servers: [PLEX, EMBY], activity: null }));
  const host = fakeHost();
  const panel = createAddMissingPanel(host, { only: new Set(["e"]), onClose() {} });
  await panel.load();
  assert.deepEqual(panel.view.servers.map((server) => server.connectionId), ["e"]);
  assert.match(host.innerHTML, /Not now[\s\S]*Check server</);
  assert.doesNotMatch(host.innerHTML, /role="switch"/);
  panel.close();
  assert.equal(host.innerHTML, "");
  assert.equal(host.listeners.size, 0);
});
