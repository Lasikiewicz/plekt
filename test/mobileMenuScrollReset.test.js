import test from "node:test";
import assert from "node:assert/strict";

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (name) => set.has(name),
    toggle: (name, force) => {
      const next = force === undefined ? !set.has(name) : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      return next;
    },
  };
}

function makeElement(classes = []) {
  const attrs = new Map();
  return {
    classList: makeClassList(classes),
    scrollTop: 0,
    scrollLeft: 0,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => attrs.get(k) ?? null,
    toggleAttribute: (k, force) => {
      const next = force === undefined ? !attrs.has(k) : Boolean(force);
      if (next) attrs.set(k, "");
      else attrs.delete(k);
      return next;
    },
    querySelector: () => null,
  };
}

test("closing a scrolled mobile menu resets topnav scrollTop so logo and hamburger stay visible", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevHistory = globalThis.history;
  const prevLocation = globalThis.location;
  const prevStorage = globalThis.localStorage;

  const hamburgerButton = makeElement();
  const scrollable = makeElement(["sidebar-scrollable"]);
  const topnav = makeElement(["topnav", "nav-open"]);
  topnav.querySelector = (sel) => (sel === ".sidebar-scrollable" ? scrollable : null);

  const rafQueue = [];
  globalThis.window = {
    innerWidth: 390,
    location: { pathname: "/", search: "", hash: "" },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  };
  globalThis.location = globalThis.window.location;
  globalThis.history = { replaceState() {}, pushState() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = {
    getElementById: (id) => (id === "hamburgerButton" ? hamburgerButton : null),
    querySelector: (sel) => (sel === ".topnav" ? topnav : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    documentElement: { classList: makeClassList() },
    body: { classList: makeClassList() },
  };
  globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };

  try {
    const { closeMobileMenu, setMobileMenuState } = await import("../public/modules/app-events.js");

    // Simulate opening the mobile menu and scrolling down to tap Settings -> Changelog.
    setMobileMenuState(true, true);
    topnav.scrollTop = 340;
    topnav.scrollLeft = 12;

    closeMobileMenu();

    assert.equal(topnav.classList.contains("nav-open"), false);
    assert.equal(topnav.classList.contains("nav-closed"), true);
    assert.equal(topnav.scrollTop, 0, "topnav.scrollTop must reset immediately when closing");
    assert.equal(topnav.scrollLeft, 0, "topnav.scrollLeft must reset immediately when closing");

    // Simulate a late iOS momentum tick right after closing.
    topnav.scrollTop = 18;
    rafQueue.forEach((fn) => fn());
    assert.equal(topnav.scrollTop, 0, "rAF guard must clear any post-close momentum scroll");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.history = prevHistory;
    globalThis.location = prevLocation;
    globalThis.localStorage = prevStorage;
  }
});

test("mobile Settings topbar exposes a back button to /settings and the settingsSectionSelect switcher", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="mobileSettingsNav"/);
  assert.match(html, /id="mobileSettingsBackButton"[^>]*data-settings-path="\/settings"/);
  assert.match(html, /id="settingsSectionSelect"/);
});
