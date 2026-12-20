import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import "./domStubs.js";
import { elements, state } from "../public/modules/state.js";
import { initAppEvents } from "../public/modules/app-events.js";
import { triggerSearchPage } from "../public/modules/explorer.js";

test("global search debounces navigation, replaces refinements and returns to the starting page", (t) => {
  const start = "/movies?sort=title#row";
  const input = new EventTarget();
  const pushed = [], replaced = [], routed = [];
  let popstate;
  const controls = {
    authForm: new EventTarget(), tabButtons: [], lockButton: new EventTarget(),
    closeModalButton: new EventTarget(), debugModal: new EventTarget(), globalSearchInput: input,
  };
  const savedElements = { ...elements };
  const savedWindow = window;
  const savedDocument = document;
  t.after(() => {
    for (const key of Object.keys(controls)) delete elements[key];
    Object.assign(elements, savedElements);
    globalThis.document = savedDocument;
    globalThis.window = savedWindow;
  });
  Object.assign(elements, controls);
  globalThis.document = { ...document, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
  globalThis.window = {
    ...window, location: new URL(start, window.location.origin), open() {},
    addEventListener(name, fn) { if (name === "popstate") popstate = fn; },
  };
  t.mock.method(history, "replaceState", (_, __, url) => {
    replaced.push(url);
    window.location = new URL(url, window.location);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dropdown = t.mock.fn();
  initAppEvents({
    navigateTo(url) { pushed.push(url); window.location = new URL(url, window.location); },
    handleRouting(url) { routed.push(url); },
    renderGlobalSearchDropdown: dropdown, loadGlobalDiscovery: dropdown,
  });
  function type(value) {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }
  type("H");
  t.mock.timers.tick(250);
  type("Ha");
  t.mock.timers.tick(100);
  type("Harbor");
  t.mock.timers.tick(150);
  assert.deepEqual(pushed, []);
  t.mock.timers.tick(50);
  assert.deepEqual(pushed, ["/search?q=Harbor"]);
  type("Harbor Nine");
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  assert.deepEqual(replaced, ["/search?q=Harbor%20Nine"]);
  t.mock.timers.tick(300);
  assert.deepEqual(routed, replaced);
  type("");
  t.mock.timers.tick(200);
  assert.deepEqual(pushed, ["/search?q=Harbor", start]);
  window.location = new URL("/search?q=Harbor%20Nine", window.location);
  popstate();
  assert.deepEqual(routed, [...replaced, "/search?q=Harbor%20Nine"]);
  assert.equal(dropdown.mock.callCount(), 0);
});

test("the search page ignores stale responses and distinguishes missing results from provider errors", async (t) => {
  const pending = [];
  t.mock.method(globalThis, "fetch", (url) => new Promise(resolve => pending.push({ url, resolve })));
  const classes = new Set(["hidden"]);
  const empty = { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
  const results = {};
  const savedDocument = document;
  t.after(() => { globalThis.document = savedDocument; });
  globalThis.document = {
    ...document,
    getElementById: id => ({ searchViewEmpty: empty, searchViewResults: results })[id],
  };
  triggerSearchPage("Old");
  triggerSearchPage("No results");
  assert.deepEqual(pending.map(p => p.url), [
    "/api/media-search?q=Old&limit=100", "/api/media-search?q=No%20results&limit=100",
  ]);
  pending[1].resolve(Response.json({}));
  await setImmediate();
  assert.equal(classes.has("hidden"), false);
  assert.equal(results.innerHTML, "");
  pending[0].resolve(Response.json({ local: { movies: [{ title: "Old" }] } }));
  await setImmediate();
  assert.equal(state.searchQuery, "No results");
  assert.deepEqual(state.searchResults, []);
  triggerSearchPage("Offline");
  pending[2].resolve(Response.json({ tmdbError: "Provider unavailable" }));
  await setImmediate();
  assert.match(results.innerHTML, /role="status">Provider unavailable/);
  assert.equal(state.searchLoading, false);
  assert.equal(pending.length, 3);
});
