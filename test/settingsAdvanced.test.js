import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

const {
  ADVANCED_ITEMS, ADVANCED_SECTIONS, SHOW_ADVANCED_KEY, advancedChangedText, advancedItemsForAnchor,
  advancedSectionHidden, advancedSwitchShown, applyAdvancedVisibility, changedAdvancedItems, initAdvancedSettings,
  revealAdvancedForRoute, showAdvancedSettings,
} = await import("../public/modules/settings-advanced.js");
const { SETTINGS_SECTIONS } = await import("../public/modules/settings-shell.js");
const index = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const ALL_PANELS = ["sync-tools", "what-syncs", "sync-tuning", "sync-history", "tools-repairs", "tools-sync", "tools-wipe-data"];

function fakeNode(...classes) {
  const set = new Set(classes);
  return {
    dataset: {}, textContent: "", checked: false, running: false, listeners: {},
    classList: {
      contains: (name) => set.has(name),
      toggle: (name, on) => { if (on) set.add(name); else set.delete(name); },
    },
    addEventListener(type, handler) { this.listeners[type] = handler; },
    querySelector() { return this.running ? {} : null; },
  };
}

// One node per selector the module asks for, shared for the whole file because
// the switch is only bound once.
const nodes = new Map();
const node = (selector) => {
  if (!nodes.has(selector)) nodes.set(selector, fakeNode());
  return nodes.get(selector);
};
const viewer = new Set();
Object.assign(globalThis.document, {
  documentElement: { classList: { contains: (name) => viewer.has(name) } },
  querySelector: node,
  querySelectorAll: (selectors) => selectors.split(", ").map(node),
});
const selectorOf = (id) => { const item = ADVANCED_ITEMS.find((entry) => entry.id === id); return item.selector || `#${id}`; };
const isHidden = (selector) => node(selector).classList.contains("settings-advanced-hidden");
const shownItems = () => ADVANCED_ITEMS.filter((item) => !isHidden(selectorOf(item.id))).map((item) => item.id);

let toggles = 0;
let shownItem = "";
initAdvancedSettings({ toggled: () => { toggles += 1; applyAdvancedVisibility(); }, showItem: (id) => { shownItem = id; } });

function open(anchors = [], tuning = {}) {
  revealAdvancedForRoute(anchors);
  applyAdvancedVisibility({ subPanels: ALL_PANELS, tuning });
}

test.beforeEach(() => {
  localStorage.clear();
  viewer.clear();
  nodes.forEach((entry) => { entry.running = false; });
});

test("with the switch off, Tools offers only the library check and Wipe data", () => {
  open();
  const shown = ["database-repairs", "library-rebuilds", "wipe-data"].filter((id) => !advancedSectionHidden(id));
  assert.deepEqual(shown, ["database-repairs", "wipe-data"]);
  assert.equal(SETTINGS_SECTIONS["database-repairs"].label, "Check my library");
});

test("advanced items are hidden by default, with their help text, card and sidebar entry", () => {
  open();
  assert.equal(showAdvancedSettings(), false);
  assert.deepEqual(shownItems(), []);
  assert.ok(isHidden('[data-advanced-help="advancedHistoryTransfer"]'));
  assert.ok(isHidden('[data-sub-panel="tools-sync"]'), "no empty Library Rebuilds card is left");
  for (const id of Object.keys(ADVANCED_SECTIONS)) assert.equal(advancedSectionHidden(id), true);
  assert.equal(advancedSectionHidden("sync-tools"), false);
  assert.equal(advancedSwitchShown(), true);
});

test("the switch shows everything and is remembered in this browser", () => {
  open();
  const before = toggles;
  const input = node("#settingsShowAdvanced");
  input.checked = true;
  input.listeners.change();
  assert.equal(localStorage.getItem(SHOW_ADVANCED_KEY), "1");
  assert.equal(toggles, before + 1);
  assert.equal(shownItems().length, ADVANCED_ITEMS.length);
  assert.equal(isHidden('[data-sub-panel="tools-sync"]'), false);
  open();
  assert.equal(shownItems().length, ADVANCED_ITEMS.length, "still on after moving to another page");
  input.checked = false;
  input.listeners.change();
  assert.equal(showAdvancedSettings(), false);
  assert.deepEqual(shownItems(), []);
});

test("a direct link shows only its own item and leaves the saved choice alone", () => {
  const links = {
    "sync-field-minResumePositionSec": "sync-field-minResumePositionSec",
    "sync-field-min_resume_position": "sync-field-minResumePositionSec",
    advancedHistoryTransfer: "advancedHistoryTransfer",
    "sync-history": "sync-history",
    "repair-history-rows": "fix-missing-posters",
    "backfill-trakt-imports": "fix-missing-posters",
    "rematch-tv-shows": "rematch-tv-shows",
  };
  for (const [anchor, id] of Object.entries(links)) {
    open([anchor]);
    assert.deepEqual(shownItems(), [id], `#${anchor}`);
  }
  assert.equal(isHidden('[data-sub-panel="tools-sync"]'), false, "the card holding the item shows too");
  assert.deepEqual(advancedItemsForAnchor("library-rebuilds"), ["rematch-tv-shows", "fix-missing-posters"]);
  assert.deepEqual(advancedItemsForAnchor("ratingSyncDetails"), []);
  assert.equal(localStorage.getItem(SHOW_ADVANCED_KEY), null);
  open();
  assert.deepEqual(shownItems(), [], "hidden again once the link is left");
});

test("the changed note counts saved values that differ from the default", () => {
  const field = (value, overridden, fallback = 10) => ({ value, overridden, default: fallback });
  const tuning = {
    outboundTimeoutSec: field(30, true),
    minResumePositionSec: field(10, true),
    activeSessionTtlMin: field(25, false, 25),
    watchedThresholdPercent: field(80, true, 90),
  };
  assert.deepEqual(changedAdvancedItems(tuning), ["sync-field-outboundTimeoutSec"], "not equal values, environment values or basic settings");
  assert.equal(advancedChangedText(1), "1 advanced setting changed");
  assert.equal(advancedChangedText(3), "3 advanced settings changed");

  const note = node("#settingsAdvancedNote");
  open([], tuning);
  assert.equal(note.classList.contains("hidden"), false);
  assert.equal(node("#settingsAdvancedNoteText").textContent, "1 advanced setting changed");
  open(["sync-field-outboundTimeoutSec"], tuning);
  assert.equal(note.classList.contains("hidden"), true, "nothing to offer when it is already visible");

  open([], tuning);
  const show = node("#settingsAdvancedNoteShow");
  show.listeners.click({ currentTarget: show });
  assert.equal(showAdvancedSettings(), true);
  assert.equal(shownItem, "sync-field-outboundTimeoutSec");
  assert.equal(note.classList.contains("hidden"), true);

  localStorage.clear();
  revealAdvancedForRoute();
  applyAdvancedVisibility({ subPanels: ["tools-repairs", "tools-sync"], tuning });
  assert.equal(note.classList.contains("hidden"), true, "Tools does not report a Sync setting");
});

test("a running operation stays visible when the switch is turned off", () => {
  localStorage.setItem(SHOW_ADVANCED_KEY, "1");
  open();
  node("#fix-missing-posters").running = true;
  const input = node("#settingsShowAdvanced");
  input.checked = false;
  input.listeners.change();
  assert.deepEqual(shownItems(), ["fix-missing-posters"]);
  open(["sync-tools"]);
  assert.deepEqual(shownItems(), ["fix-missing-posters"],"and after leaving and coming back");
});

test("viewers who are not administrators keep every section they had, without the switch", () => {
  for (const names of [["non-admin-user"], ["supervised-child"], ["user-role-session"]]) {
    viewer.clear();
    names.forEach((name) => viewer.add(name));
    open();
    assert.equal(isHidden('[data-sub-panel="sync-history"]'), false);
    assert.equal(advancedSectionHidden("sync-history"), false);
    assert.equal(advancedSwitchShown(), false);
  }
});

test("pages without advanced items have no switch", () => {
  revealAdvancedForRoute();
  applyAdvancedVisibility({ subPanels: ["general-login"] });
  assert.equal(advancedSwitchShown(), false);
});

test("the switch is in the top bar and the changed note is on the page", () => {
  const topbar = index.slice(index.indexOf('<header id="pageTopbar"'), index.indexOf("</header>", index.indexOf('<header id="pageTopbar"')));
  const settings = index.slice(index.indexOf('<section id="settings-view"'));
  assert.match(topbar, /id="settingsAdvancedBar"[^>]*hidden[\s\S]*id="settingsShowAdvanced"/);
  assert.doesNotMatch(settings, /id="settingsShowAdvanced"/);
  assert.match(settings, /id="settingsAdvancedNote"/);
  const source = fs.readFileSync(new URL("../public/modules/page-topbar.js", import.meta.url), "utf8");
  assert.match(source, /advancedSwitchShown\(\) \? elements\.settingsAdvancedBar : null/);
});

test("the registry matches the page", () => {
  const sectionItems = Object.values(SETTINGS_SECTIONS).flatMap((section) => (section.subSections || []).map((entry) => entry.id));
  for (const item of ADVANCED_ITEMS) {
    if (!item.tuningKey) assert.ok(index.includes(`id="${item.id}"`) || index.includes(item.selector?.slice(1, -1)), `${item.id} is on the page`);
    if (item.id !== "sync-history") assert.ok(sectionItems.includes(item.id), `${item.id} is a listed item`);
    for (const anchor of item.anchors || []) assert.ok(index.includes(`id="${anchor}"`) || SETTINGS_SECTIONS[anchor], anchor);
  }
  for (const [, id] of index.matchAll(/data-advanced-help="([^"]+)"/g)) assert.ok(ADVANCED_ITEMS.some((item) => item.id === id), id);
  const rebuilds = SETTINGS_SECTIONS["library-rebuilds"].subSections.map((entry) => entry.id);
  assert.deepEqual(ADVANCED_SECTIONS["library-rebuilds"].items, rebuilds, "a new basic tool here must not be hidden with the card");
});
