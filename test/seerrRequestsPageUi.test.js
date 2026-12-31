import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

// A small stand-in for the page: elements by ID, and a list whose rows are read back from their HTML.
const makeClasses = (...names) => { const set = new Set(names); return { contains: (name) => set.has(name), toggle(name, on) { if (on) set.add(name); else set.delete(name); } }; };
class FakeElement {
  constructor(id) { Object.assign(this, { id, listeners: {}, dataset: {}, classList: makeClasses(), innerHTML: "", textContent: "", value: "", disabled: false, focused: 0 }); }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  setAttribute() {}
  contains() { return false; }
  focus() { document.activeElement = this; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}
const scopes = new FakeElement("requestsScopes");
const scopeButtons = ["mine", "all"].map((scope) => Object.assign(new FakeElement(), { dataset: { requestScope: scope } }));
scopes.querySelectorAll = () => scopeButtons;
const rows = new FakeElement("requestsRows");
// Drawing replaces the elements of all rows.
let drawing = 0;
let rowsHtml = "";
Object.defineProperty(rows, "innerHTML", { get: () => rowsHtml, set(html) { rowsHtml = html; drawing += 1; } });
rows.contains = (element) => element?.id?.startsWith("in-row-") === true;
class RowPart extends FakeElement {
  constructor(id, action) { super(`in-row-${id}`); Object.assign(this, { action, dataset: action ? { requestAction: action } : {}, drawing }); }
  get isConnected() { return this.drawing === drawing; }
  closest() { return { dataset: { requestId: this.id.replace("in-row-", "") } }; }
}
const rowPattern = (id = "\\d+") => new RegExp(`\\s*<li class="request-row" data-request-id="${id}">[\\s\\S]*?</li>`, "g");
rows.querySelector = (selector) => {
  const [, id] = /data-request-id="(\d+)"/.exec(selector) || [];
  const html = id && rows.innerHTML.match(rowPattern(id))?.[0];
  if (!html) return null;
  const row = new FakeElement(`row-${id}`);
  row.querySelector = (inner) => {
    const [, action] = /data-request-action="(\w+)"/.exec(inner) || [];
    return !action || new RegExp(`data-request-action="${action}"[^>]*"(?! disabled)>`).test(html) ? new RowPart(id, action) : null;
  };
  Object.defineProperty(row, "outerHTML", { set(value) { rows.innerHTML = rows.innerHTML.replace(html, () => value); } });
  return row;
};
const elements = new Map([[scopes.id, scopes], [rows.id, rows]]);
const byId = (id) => { if (!elements.has(id)) elements.set(id, new FakeElement(id)); return elements.get(id); };
document.getElementById = byId;
document.querySelectorAll = () => [];
const nav = new FakeElement("nav");
document.querySelector = (selector) => ({ '.nav-tab[data-view="requests"]': nav, ".confirm-dialog": openDialog })[selector] || null;
const listeners = {};
document.addEventListener = (name, listener) => { (listeners[name] ||= []).push(listener); };
document.removeEventListener = () => {};
globalThis.CustomEvent ??= class { constructor(type) { this.type = type; } };
document.dispatchEvent = (event) => { for (const listener of listeners[event.type] || []) listener(event); return true; };
// As in Chrome, an element that is switched off or no longer there loses the keyboard to the body.
let active = null;
Object.defineProperty(document, "activeElement", { get: () => (active && (active.disabled || active.isConnected === false) ? document.body : active), set(element) { active = element; } });
// The confirm dialog: pressed as `confirmed` says, as soon as it is shown, or by `pressDialog` when `holdDialog` is set.
let confirmed = true;
let holdDialog = false;
let pressDialog;
let openDialog = null;
const dialogs = [];
document.createElement = () => {
  const overlay = new FakeElement();
  openDialog = overlay;
  overlay.remove = () => { openDialog = null; if (active === overlay) active = document.body; };
  const press = (listener) => { if (holdDialog) pressDialog = listener; else queueMicrotask(listener); };
  const button = (isPressed) => ({ addEventListener: (name, listener) => { if (isPressed) press(listener); }, focus: () => overlay.focus(), disabled: false });
  overlay.querySelector = (selector) => button(selector === (confirmed ? ".confirm-dialog-confirm" : ".confirm-dialog-cancel"));
  return overlay;
};
document.body = { appendChild: (overlay) => dialogs.push(textOf(overlay.innerHTML)) };

const { state } = await import("../public/modules/state.js");
const { applySeerrAccess } = await import("../public/modules/seerr-capabilities.js");
await (await import(`../public/modules/route-modules.js?v=${assetVersion}`)).loadRouteModule("media-detail");
const view = await import("../public/modules/seerr-requests-page.js");
const messages = [];
view.initRequestsPage({ setMessage: (...args) => messages.push(args) });

const textOf = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const settle = async () => { for (let index = 0; index < 12; index += 1) await new Promise((resolve) => { setTimeout(resolve, 0); }); };
const shownIds = () => [...rows.innerHTML.matchAll(/data-request-id="(\d+)"/g)].map((match) => Number(match[1]));
const rowText = (id) => textOf(rows.innerHTML.match(rowPattern(id))?.[0] || "");
const request = (id, extra = {}) => ({ id, state: "pending", mediaType: "movie", tmdbId: 500 + id, is4k: false, seasons: [], downloading: false, requestedAt: Date.parse("2026-12-01T10:00:00.000Z"), actions: ["cancel"], title: `Movie ${id}!`, year: "2020", posterPath: "", ...extra });
const answer = (requests, extra = {}) => ({ ok: true, requests, next: null, total: requests.length, silent: [], managesRequests: false, seerr: { mode: "own", connection: state.seerrConnection, account: "admin", actsFor: "" }, ...extra });
const access = (connection, mode = "own", extra = {}) => ({ mode, connection, account: "admin", actsFor: "", ...extra });
const click = (id) => byId(id).listeners.click({});
const pressRow = (id, action) => rows.listeners.click({ target: { closest: () => ({ dataset: { requestAction: action }, closest: () => ({ dataset: { requestId: String(id) } }) }) } });
const openAll = () => scopes.listeners.click({ target: { closest: () => ({ dataset: { requestScope: "all" } }) } });

let asked;
let onList; // (query) => answer
let onAction; // (body) => answer
let statuses; // availability by title
let onTitle;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input), "http://plekt.test");
  const query = Object.fromEntries(url.searchParams);
  if (url.pathname === "/api/seerr/requests") { asked.push(query); return { ok: true, json: async () => onList(query) }; }
  if (url.pathname === "/api/seerr/request-action") { const body = JSON.parse(options.body); asked.push(body); const result = await onAction(body); return { ok: true, json: async () => result }; }
  if (url.pathname === "/api/seerr/media-status") return { ok: true, json: async () => ({ ok: true, sources: [], ...statuses[`${query.mediaType}:${query.mediaId}`] }) };
  return { ok: true, status: 200, json: async () => onTitle(url, options) };
};
test.after(() => { globalThis.fetch = realFetch; });

let connections = 0;
test.beforeEach(() => {
  view.stopRequestsPage();
  state.token = "t";
  state.configLoaded = true;
  state.currentUser = { username: "admin", activeUser: "admin" };
  connections += 1;
  applySeerrAccess(access(`c${connections}`));
  Object.assign(document, { activeElement: null });
  asked = [];
  statuses = {};
  onList = () => answer([]);
  onAction = () => ({ ok: true });
  onTitle = () => ({ results: [] });
  confirmed = true;
  holdDialog = false;
  messages.length = 0;
  dialogs.length = 0;
});

test("no more offers are asked for once the page is left", async () => {
  let questions = 0;
  onTitle = (url) => { if (url.pathname !== "/api/seerr/next-seasons") return { results: [] }; questions += 1; view.stopRequestsPage(); return { ok: true, offers: [], remaining: 5 }; };
  view.startRequestsPage();
  await settle();
  assert.equal(questions, 1);
});

test("the menu item needs a usable connection, and goes when it goes", async () => {
  assert.equal(nav.classList.contains("hidden"), false);
  for (const mode of ["none", "unmatched"]) {
    applySeerrAccess(access(`x-${mode}`, mode));
    assert.equal(nav.classList.contains("hidden"), true, mode);
    applySeerrAccess(access(`y-${mode}`, "shared"));
    assert.equal(nav.classList.contains("hidden"), false);
  }
  // It goes away while the page is open, which the next answer tells.
  onList = () => answer([request(1)]);
  view.startRequestsPage();
  await settle();
  assert.deepEqual(shownIds(), [1]);
  onList = () => ({ ok: false, code: "not_configured", error: "x", seerr: access("gone", "none") });
  click("requestsRefresh");
  await settle();
  assert.equal(nav.classList.contains("hidden"), true);
  assert.deepEqual([shownIds(), textOf(byId("requestsEmpty").innerHTML), byId("requestsControls").classList.contains("hidden")], [[], "Seerr is not connected Requests show here once this account has a Seerr connection.", true]);
  applySeerrAccess(access("unmatched", "unmatched"));
  assert.match(byId("requestsEmpty").innerHTML, /not matched to a Seerr account/);
  // Signed out.
  applySeerrAccess();
  assert.equal(nav.classList.contains("hidden"), true);
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /data-view="watchlist">Watchlist<\/button>\s*<button class="nav-tab hidden" type="button" data-view="requests">Requests<\/button>\s*<button class="nav-tab" type="button" data-view="playlists">/);
});

test("the demo never shows the menu item", () => {
  const pageDocument = window.document;
  window.document = { documentElement: { dataset: { plektDemo: "1" } } };
  try { applySeerrAccess(access("demo")); } finally { window.document = pageDocument; }
  assert.equal(nav.classList.contains("hidden"), true);
});

test("a row has one label, and the media servers alone say available", async () => {
  const show = (id, seasons, extra) => request(id, { mediaType: "tv", state: "approved", actions: [], seasons, ...extra });
  const list = [
    [request(1), {}, "Awaiting approval"],
    [request(2), { available: true }, "Available"],
    [request(3, { state: "completed", actions: [] }), {}, "Completed on Seerr"],
    [request(4, { state: "approved", actions: [], downloading: true }), {}, "Downloading"],
    [request(5, { state: "approved", actions: [] }), { unknown: true, downloading: true }, "Approved on Seerr"],
    [request(6, { state: "declined", actions: [], is4k: true }), { available: true, available4k: false }, "Request declined"],
    [request(7, { state: "failed", actions: [] }), {}, "Request failed"],
    [show(8, [1, 2], { downloading: true }), { partial: true, seasons: [{ seasonNumber: 1, released: 5, available: 5 }, { seasonNumber: 2, released: 5, available: 0 }] }, "Partly available"],
    [show(9, [1]), { partial: true, seasons: [{ seasonNumber: 1, released: 5, available: 5 }, { seasonNumber: 2, released: 5, available: 0 }] }, "Available"],
    [show(10, [2]), { partial: true, seasons: [{ seasonNumber: 1, released: 5, available: 5 }, { seasonNumber: 2, released: 5, available: 0 }] }, "Approved on Seerr"],
    [show(11, [3]), { seasons: [{ seasonNumber: 3, released: 0, available: 0 }] }, "Approved on Seerr"],
  ];
  for (const [row, status] of list) statuses[`${row.mediaType}:${row.tmdbId}`] = status;
  onList = () => answer(list.map(([row]) => row));
  view.startRequestsPage();
  await settle();
  for (const [row, , label] of list) assert.equal(rows.innerHTML.match(rowPattern(row.id))[0].match(/rating-pill[^>]*>([^<]*)</)[1], label, `row ${row.id}`);
  assert.match(rowText(6), /2020 · Movie · 4K Requested/);
  assert.match(rowText(7), /Ask your Seerr administrator to retry it/);
  assert.match(rowText(8), /TV show · Seasons 1 and 2/);
});

test("missing titles are looked up a few at a time, and text is escaped", async () => {
  let running = 0;
  let most = 0;
  onTitle = async (url, options) => {
    const { items } = JSON.parse(options.body);
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => { setTimeout(resolve, 1); });
    running -= 1;
    return { results: items.map(({ tmdbId }) => ({ details: tmdbId === "501" ? { title: "Found <img>", release_date: "1999-01-01" } : null })) };
  };
  onList = () => answer([request(1, { title: "", year: "" }), ...[2, 3, 4, 5, 6].map((id) => request(id, { title: "" })), request(7, { title: "", mediaType: "tv" }), request(8, { title: "<script>", requester: "<b>Bob" })]);
  view.startRequestsPage();
  await settle(); await settle();
  assert.equal(most, 3);
  assert.match(rowText(1), /Found &lt;img&gt; 1999/);
  assert.match(rowText(2), /Movie 502/);
  assert.match(rowText(7), /Show 507/);
  assert.match(rows.innerHTML, /&lt;script&gt;/);
  assert.match(rows.innerHTML, /by &lt;b&gt;Bob/);
  const lowerHtml = rows.innerHTML.toLowerCase();
  assert.equal(lowerHtml.includes("<script>"), false);
  assert.equal(lowerHtml.includes("<b>bob"), false);
  assert.equal(lowerHtml.includes("<img>"), false);
});

test("a page that fails keeps the rows, and the next try asks for the same ones", async () => {
  onList = ({ skip }) => (skip === "0" ? answer([request(9), request(8)], { next: 20, total: 40 }) : { ok: false, error: "Seerr did not answer in time.", seerr: access(state.seerrConnection) });
  view.startRequestsPage();
  await settle();
  click("requestsMore");
  await settle();
  assert.deepEqual([shownIds(), byId("requestsStatus").textContent, byId("requestsMore").textContent], [[9, 8], "Seerr did not answer in time.", "Try again"]);
  onList = () => answer([request(8, { state: "approved", actions: [] }), request(7)], { total: 40 });
  click("requestsMore");
  await settle();
  assert.deepEqual(asked.map(({ skip }) => skip), ["0", "20", "20"]);
  assert.deepEqual([shownIds(), byId("requestsStatus").textContent], [[9, 8, 7], ""], "a row that came twice is there once");
  assert.match(rowText(8), /Approved/);
  // The first page failing is an error too, not an empty list.
  onList = () => ({ ok: false, error: "Down." });
  click("requestsRefresh");
  await settle();
  assert.deepEqual([shownIds(), byId("requestsEmpty").innerHTML, byId("requestsStatus").textContent], [[], "", "Down."]);
});

test("a Radarr or Sonarr that did not answer Seerr is named next to the list", async () => {
  onList = () => answer([request(1)], { silent: ["radarr", "sonarr"] });
  view.startRequestsPage();
  await settle();
  assert.equal(byId("requestsNotice").textContent, "Radarr and Sonarr did not answer Seerr, so downloads may be out of date.");
  assert.deepEqual(shownIds(), [1]);
});

test("rows that left Seerr's list move the next page along", async () => {
  onList = () => answer([request(9), request(8), request(7)], { next: 20, total: 40 });
  view.startRequestsPage();
  await settle();
  onAction = () => ({ ok: true, removed: true });
  pressRow(8, "cancel");
  await settle();
  assert.deepEqual([shownIds(), dialogs.length, messages.at(-1)], [[9, 7], 1, ["Request cancelled.", "success"]]);
  assert.equal(document.activeElement.id, "in-row-7");
  // Two more were approved or cancelled elsewhere.
  asked = [];
  onList = () => answer([request(6)], { total: 37 });
  click("requestsMore");
  await settle();
  assert.deepEqual(asked.map(({ skip }) => skip), ["19", "17"]);
  assert.deepEqual(shownIds(), [9, 7, 6]);
});

test("the keyboard stays where it was when rows and buttons are drawn again", async () => {
  const more = byId("requestsMore");
  const at = () => [document.activeElement?.id, document.activeElement?.action];
  onList = ({ skip }) => (skip === "0" ? answer([request(9), request(8)], { next: 20, total: 60 }) : { ok: false, error: "No." });
  view.startRequestsPage();
  await settle();
  // The button is switched off while it loads, and Chrome takes the keyboard away from it.
  const load = async (reply) => { onList = reply; more.focus(); click("requestsMore"); assert.equal(document.activeElement, document.body); await settle(); };
  await load(() => ({ ok: false, error: "No." }));
  assert.equal(document.activeElement, more);
  await load(() => answer([request(7)], { next: 40, total: 60 }));
  assert.equal(document.activeElement, more);
  await load(() => answer([request(6)], { total: 60 }));
  assert.deepEqual(at(), ["in-row-6", undefined], "the button has gone, so on to the first new row");

  // A row is drawn again while its dialog is open.
  holdDialog = true;
  confirmed = false;
  const button = (id) => rows.querySelector(`[data-request-id="${id}"]`).querySelector('[data-request-action="cancel"]');
  button(7).focus();
  pressRow(7, "cancel");
  await settle();
  const dialog = document.activeElement;
  rows.innerHTML += "";
  pressDialog();
  await settle();
  assert.deepEqual(at(), ["in-row-7", "cancel"]);

  // Another request goes away behind the open dialog.
  let release;
  onAction = () => new Promise((resolve) => { release = resolve; });
  holdDialog = false;
  confirmed = true;
  button(9).focus();
  pressRow(9, "cancel");
  await settle();
  holdDialog = true;
  confirmed = false;
  button(7).focus();
  pressRow(7, "cancel");
  await settle();
  assert.notEqual(document.activeElement, dialog);
  release({ ok: true, removed: true });
  await settle();
  assert.deepEqual([shownIds(), document.activeElement === openDialog], [[8, 7, 6], true]);
  pressDialog();
  await settle();
  assert.deepEqual(at(), ["in-row-7", "cancel"]);

  // Somebody who has gone on to another row stays there.
  holdDialog = false;
  confirmed = true;
  pressRow(8, "cancel");
  await settle();
  button(6).focus();
  release({ ok: true, removed: true });
  await settle();
  assert.deepEqual([shownIds(), at()], [[7, 6], ["in-row-6", "cancel"]]);
});

test("everybody's requests open on those awaiting approval", async () => {
  onList = ({ scope, filter }) => answer(scope === "all" ? [request(3, { requester: "Bob", actions: ["approve", "decline"] }), request(2, { requester: "Ann", actions: ["approve", "decline"] })] : [request(1)], { managesRequests: true, next: 20, total: 40, filter });
  view.startRequestsPage();
  await settle();
  assert.deepEqual([shownIds(), scopes.classList.contains("hidden"), byId("requestsFilterField").classList.contains("hidden")], [[1], false, true]);
  openAll();
  await settle();
  assert.deepEqual([asked.at(-1).scope, asked.at(-1).filter, byId("requestsFilterField").classList.contains("hidden")], ["all", "pending", false]);
  assert.match(rowText(3), /by Bob/);

  // Approve asks nothing. The row stays, and Seerr's list of pending ones is one shorter.
  onAction = () => ({ ok: true, request: request(3, { state: "approved", requester: "Bob", actions: [] }) });
  pressRow(3, "approve");
  await settle();
  assert.deepEqual([dialogs.length, asked.at(-1), shownIds()], [0, { requestId: 3, action: "approve", scope: "all", account: "admin", connection: state.seerrConnection }, [3, 2]]);
  assert.match(rowText(3), /Approved on Seerr$/);
  // Decline asks, and nothing is sent without a yes.
  confirmed = false;
  const before = asked.length;
  pressRow(2, "decline");
  await settle();
  assert.deepEqual([dialogs.length, asked.length], [1, before]);
  assert.match(dialogs[0], /Ann asked for Movie 2!/);
  click("requestsMore");
  await settle();
  assert.equal(asked[before].skip, "19");
  byId("requestsFilter").listeners.change({ target: { value: "all" } });
  await settle();
  assert.deepEqual([asked.at(-1).filter, asked.at(-1).skip], ["all", "0"]);
  // The permission was taken away.
  onList = ({ scope }) => (scope === "all" ? { ok: false, error: "No.", managesRequests: false } : answer([request(1)]));
  click("requestsRefresh");
  await settle();
  assert.deepEqual([shownIds(), scopes.classList.contains("hidden"), messages.at(-1)], [[1], true, ["No.", "error"]]);
});

test("a changed or failed action says so and shows the request as it is now", async () => {
  onList = () => answer([request(4), request(3)]);
  view.startRequestsPage();
  await settle();
  onAction = () => ({ ok: false, code: "request_changed", error: "Changed.", request: request(4, { state: "approved", actions: [] }) });
  pressRow(4, "cancel");
  await settle();
  assert.deepEqual(messages.at(-1), ["Changed.", "error"]);
  assert.match(rowText(4), /Approved on Seerr$/);
  onAction = () => { throw new Error("offline"); };
  pressRow(3, "cancel");
  await settle();
  assert.match(messages.at(-1)[0], /Check Seerr/);
  assert.match(rowText(3), /Awaiting approval Cancel request$/, "it can be tried again");
  onAction = () => ({ ok: false, code: "request_gone", error: "Gone.", removed: true });
  pressRow(3, "cancel");
  await settle();
  assert.deepEqual(shownIds(), [4]);
});

test("one press sends one action", async () => {
  let release;
  onList = () => answer([request(1, { state: "failed", actions: ["retry"] })]);
  view.startRequestsPage();
  await settle();
  asked = [];
  onAction = () => new Promise((resolve) => { release = resolve; });
  for (let press = 0; press < 3; press += 1) pressRow(1, "retry");
  await settle();
  assert.equal(asked.length, 1);
  assert.match(rows.innerHTML, /disabled>Retrying…/);
  release({ ok: true, request: request(1, { state: "approved", actions: [] }) });
  await settle();
  assert.match(rowText(1), /Approved on Seerr$/);
});

test("a late answer for another tab, filter, account or connection is dropped", async () => {
  const late = [];
  onList = () => new Promise((resolve) => { late.push(resolve); });
  view.startRequestsPage();
  openAll();
  byId("requestsFilter").listeners.change({ target: { value: "failed" } });
  await settle();
  late[2](answer([request(3)]));
  await settle();
  late[0](answer([request(1)]));
  late[1](answer([request(2)]));
  await settle();
  assert.deepEqual(shownIds(), [3]);

  // Another account is opened while the list is on its way.
  click("requestsRefresh");
  await settle();
  state.currentUser = { username: "admin", activeUser: "alice" };
  applySeerrAccess(access("alices", "shared", { account: "alice", actsFor: "alice" }));
  await settle();
  late[4](answer([request(5)]));
  late[3](answer([request(4)], { seerr: access("late") }));
  await settle();
  assert.deepEqual([shownIds(), state.seerrConnection], [[5], "alices"]);
  assert.equal(scopeButtons[0].textContent, "Requests by alice");
  assert.match(byId("requestsNotice").textContent, /alice's account open/);

  // The same for an action, and one that was still being confirmed is not sent as somebody else.
  let release;
  onAction = () => new Promise((resolve) => { release = resolve; });
  pressRow(5, "cancel");
  await settle();
  applySeerrAccess(access("alices-2", "shared", { account: "alice", actsFor: "alice" }));
  release({ ok: true, removed: true });
  await settle();
  assert.deepEqual(messages, []);
  late.at(-1)(answer([request(6)]));
  await settle();
  const before = asked.length;
  pressRow(6, "cancel");
  applySeerrAccess(access("alices-3", "shared", { account: "alice", actsFor: "alice" }));
  await settle();
  assert.deepEqual(asked.slice(before).filter(({ action }) => action), []);
  // Left the page.
  view.stopRequestsPage();
  late.at(-1)(answer([request(7)]));
  await settle();
  assert.doesNotMatch(rows.innerHTML, /data-request-id="7"/);
});
