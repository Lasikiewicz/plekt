// "Show advanced settings": which Settings items are advanced, and hiding them
// until the switch is on. The choice is stored in this browser and only changes
// what is shown. Hidden items stay in the page, so forms still read their values.
//
// To mark another item as advanced, add it to ADVANCED_ITEMS. The switch then
// appears in the top bar of every Settings page that shows its sub-panel.

import { currentSettingsAnchor } from "./settings-anchors.js?v=2.8.0.0.13";
import { settingsViewer } from "./user-role-settings.js?v=2.8.0.0.13";
import { storageGet, storageSet } from "./utils.js?v=2.8.0.0.13";

export const SHOW_ADVANCED_KEY = "plekt_show_advanced_settings";
const HIDDEN_CLASS = "settings-advanced-hidden";

// id: the item's own anchor. selector: its element, when that is not #id.
// anchors: links to something inside it. tuningKey: the saved setting it edits.
// Text about an item in a help card carries data-advanced-help="<id>".
const syncRule = (tuningKey) => ({
  id: `sync-field-${tuningKey}`,
  selector: `#sync-field-${tuningKey}-details`,
  subPanel: "sync-tuning",
  tuningKey,
});
export const ADVANCED_ITEMS = Object.freeze([
  { id: "advancedHistoryTransfer", subPanel: "sync-tools" },
  syncRule("minResumePositionSec"),
  syncRule("activeSessionTtlMin"),
  syncRule("outboundTimeoutSec"),
  syncRule("auditRetentionDays"),
  { id: "sync-history", selector: '[data-sub-panel="sync-history"]', subPanel: "sync-history", anchors: ["syncHistoryDetails"] },
  { id: "rematch-tv-shows", subPanel: "tools-sync" },
  { id: "fix-missing-posters", subPanel: "tools-sync" },
]);

// Sections that hold nothing but advanced items: hidden with them, so no empty
// card, help card or sidebar entry is left behind.
export const ADVANCED_SECTIONS = Object.freeze({
  "sync-history": { subPanel: "sync-history", items: ["sync-history"] },
  "library-rebuilds": { subPanel: "tools-sync", items: ["rematch-tv-shows", "fix-missing-posters"] },
});

// Work in progress is never hidden.
const RUNNING_SELECTOR = ".status-pill.status-warning";

// Items shown while the switch is off, because a link opened them or they were
// still running.
let revealed = new Set();
let visibleSubPanels = [];
let tuning = {};
let onToggle = () => {};
let onShowItem = () => {};
let bound = false;

const itemSelector = (item) => item.selector || `#${item.id}`;

export function showAdvancedSettings() {
  return storageGet(SHOW_ADVANCED_KEY) === "1";
}

export function advancedItemsForAnchor(anchor = "") {
  const id = currentSettingsAnchor(anchor);
  if (!id) return [];
  if (ADVANCED_SECTIONS[id]) return [...ADVANCED_SECTIONS[id].items];
  return ADVANCED_ITEMS.filter((item) => item.id === id || item.anchors?.includes(id)).map((item) => item.id);
}

// Only administrators get the switch. Other viewers have a short, fixed section
// list, so everything they are allowed to see stays visible.
function switchAvailable() {
  return settingsViewer(typeof document !== "undefined" ? document.documentElement?.classList : null) === "admin";
}

const itemsHere = () => ADVANCED_ITEMS.filter((item) => visibleSubPanels.includes(item.subPanel)).map((item) => item.id);

// Whether the open Settings page offers the switch. page-topbar.js places it.
export function advancedSwitchShown() {
  return switchAvailable() && itemsHere().length > 0;
}

function itemHidden(id) {
  return switchAvailable() && !showAdvancedSettings() && !revealed.has(id);
}

export function advancedSectionHidden(sectionId) {
  const section = ADVANCED_SECTIONS[sectionId];
  return Boolean(section) && section.items.every(itemHidden);
}

// A value counts as changed when one is saved and it differs from the default.
// The server reports an environment value as the default, so it is not counted.
export function changedAdvancedItems(config = {}) {
  return ADVANCED_ITEMS.filter(({ tuningKey }) => {
    const info = tuningKey && config?.[tuningKey];
    return Boolean(info?.overridden) && String(info.value) !== String(info.default);
  }).map((item) => item.id);
}

export function advancedChangedText(count) {
  return count ? `${count} advanced setting${count === 1 ? "" : "s"} changed` : "";
}

// Called for each route, before the sidebar is drawn. A link to an advanced item
// shows that item for this visit and leaves the saved choice alone.
export function revealAdvancedForRoute(anchors = []) {
  revealed = new Set(anchors.flatMap(advancedItemsForAnchor));
  keepRunningItems();
}

function keepRunningItems() {
  if (typeof document === "undefined" || !document.querySelector) return;
  for (const item of ADVANCED_ITEMS) {
    if (document.querySelector(itemSelector(item))?.querySelector(RUNNING_SELECTOR)) revealed.add(item.id);
  }
}

export function applyAdvancedVisibility({ subPanels, tuning: savedTuning } = {}) {
  if (subPanels) visibleSubPanels = subPanels;
  if (savedTuning) tuning = savedTuning;
  for (const item of ADVANCED_ITEMS) {
    const hidden = itemHidden(item.id);
    document.querySelectorAll(`${itemSelector(item)}, [data-advanced-help="${item.id}"]`)
      .forEach((element) => element.classList.toggle(HIDDEN_CLASS, hidden));
  }
  for (const [id, section] of Object.entries(ADVANCED_SECTIONS)) {
    document.querySelector(`[data-sub-panel="${section.subPanel}"]`)?.classList.toggle(HIDDEN_CLASS, advancedSectionHidden(id));
  }
  renderSwitch();
}

function renderSwitch() {
  const input = document.querySelector("#settingsShowAdvanced");
  if (input) input.checked = showAdvancedSettings();

  const here = itemsHere();
  const changed = changedAdvancedItems(tuning).filter((id) => here.includes(id) && itemHidden(id));
  const note = document.querySelector("#settingsAdvancedNote");
  note?.classList.toggle("hidden", !changed.length);
  const text = document.querySelector("#settingsAdvancedNoteText");
  if (text) text.textContent = advancedChangedText(changed.length);
  const show = document.querySelector("#settingsAdvancedNoteShow");
  if (show) show.dataset.item = changed[0] || "";
}

function setShowAdvanced(on) {
  storageSet(SHOW_ADVANCED_KEY, on ? "1" : "0");
  revealed = new Set();
  keepRunningItems();
  onToggle();
}

// `toggled` redraws the page after a change; `showItem` opens one item.
export function initAdvancedSettings({ toggled, showItem } = {}) {
  if (toggled) onToggle = toggled;
  if (showItem) onShowItem = showItem;
  const input = document.querySelector("#settingsShowAdvanced");
  if (bound || !input) return;
  bound = true;
  input.addEventListener("change", () => setShowAdvanced(input.checked));
  document.querySelector("#settingsAdvancedNoteShow")?.addEventListener("click", (event) => {
    const item = event.currentTarget.dataset.item;
    setShowAdvanced(true);
    if (item) onShowItem(item);
  });
}
