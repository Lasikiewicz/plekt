import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { collectFieldValues, renderFieldRow } from "../public/modules/settings-ui.js";

test("choice fields render accessible radio options", () => {
  const markup = renderFieldRow({
    key: "watchImportMode",
    id: "sync-field-watch_import_mode",
    label: "When you manually mark an item as watched in Plex / Emby / Jellyfin",
    type: "choice",
    value: "review",
    options: [
      { value: "now", label: "Mark as watched now" },
      { value: "review", label: "Require review", description: "Hold it for a decision." },
    ],
  });

  assert.match(markup, /role="radiogroup"/);
  assert.match(markup, /value="review"[\s\S]*checked/);
  assert.match(markup, /Hold it for a decision\./);
});

test("collectFieldValues returns only the checked choice", () => {
  const controls = [
    { type: "radio", checked: false, value: "now", dataset: { modalField: "watchImportMode" } },
    { type: "radio", checked: true, value: "review", dataset: { modalField: "watchImportMode" } },
    { type: "checkbox", checked: true, value: "on", dataset: { modalField: "fastLocalPacing" } },
  ];

  assert.deepEqual(collectFieldValues({ querySelectorAll: () => controls }), {
    watchImportMode: "review",
    fastLocalPacing: true,
  });
});

test("checkbox fields render with their persisted state", () => {
  const markup = renderFieldRow({
    key: "upNextSyncEnabled",
    id: "sync-field-up_next_sync",
    type: "checkbox",
    label: "Sync Up Next to media apps",
    value: true,
  });

  assert.match(markup, /id="sync-field-up_next_sync"/);
  assert.match(markup, /Sync Up Next to media apps/);
  assert.match(markup, /type="checkbox"[^>]*checked/);
});

test("public UI does not reference undefined button-secondary class", () => {
  const publicDir = path.resolve(import.meta.dirname, "../public");
  const modulesDir = path.join(publicDir, "modules");
  const files = [
    path.join(publicDir, "index.html"),
    ...fs.readdirSync(modulesDir).filter((name) => name.endsWith(".js")).map((name) => path.join(modulesDir, name)),
  ];
  const offenders = files.filter((file) => /\bbutton-secondary\b/.test(fs.readFileSync(file, "utf8")));
  assert.deepEqual(offenders, [], "Use button-ghost or button-primary instead of undefined button-secondary");
});

test("Up Next settings fields include help descriptions and full-width select styling", () => {
  const servicesSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-services.js"), "utf8");
  const serversSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-servers.js"), "utf8");
  assert.match(servicesSrc, /key:\s*"upNextSort"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(servicesSrc, /key:\s*"upNextPartWatched"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(servicesSrc, /key:\s*"upNextCustomFallback"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(serversSrc, /data-editor-field="upNextMirror"/);

  const css = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(css, /:is\(#syncTuningFields, #upNextFields\)\s+\.settings-modal-field\s+\.settings-modal-field-control\s+select\.field\s*\{[\s\S]*?width:\s*auto\s*!important;/);
});

test("hidden settings-modal-field rows override display flex/grid so Add Silo profile picker stays hidden until needed", () => {
  const css = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(css, /\.settings-modal-field\.hidden[\s\S]*?\.settings-modal-field\[hidden\][\s\S]*?display:\s*none\s*!important;/);

  const serversSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-servers.js"), "utf8");
  assert.match(serversSrc, /if\s*\(!existingConn\?\.profileId\)\s*\{\s*hideProfilePicker\(\);/);
  assert.match(serversSrc, /data-silo-add-libraries-list/);
  assert.match(serversSrc, /data-silo-inline-test/);
  assert.match(serversSrc, /settings-modal-fields--two-col/);
  assert.match(serversSrc, /key:\s*"webhookUrl"/);
  assert.match(serversSrc, /key:\s*"externalUserId"/);
  assert.doesNotMatch(serversSrc, /key:\s*"webhookUrl"[^\n]*optional:\s*true/);
  assert.match(serversSrc, /siloSetup\.needsManualWebhook\s*&&\s*syncNeedsWriteback/);
  const connectFn = serversSrc.slice(
    serversSrc.indexOf("export async function connectSiloServer"),
    serversSrc.indexOf("export function openAddServerModal"),
  );
  assert.doesNotMatch(connectFn, /openServerEditor\(/);

  const helpSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/help-content.js"), "utf8");
  assert.match(helpSrc, /Connect your Silo admin account/);
  assert.match(helpSrc, /silo-guide-steps/);
  assert.match(helpSrc, /Settings &rarr; Users/);
  assert.match(helpSrc, /Settings &rarr; Webhook Sync/);

  const writebackSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/silo-writeback-settings.js"), "utf8");
  assert.match(writebackSrc, /Webhook Sync/);
  assert.doesNotMatch(writebackSrc, /Watch Sync/);
});

test("initial server watch-state sync modal defines warned, confirmed choices and hooks new-server connect paths", async (t) => {
  const prevHistory = globalThis.history;
  globalThis.history = globalThis.history || { state: null };
  t.after(() => { globalThis.history = prevHistory; });
  const { initialSyncOptionDefinitions, connectionSyncCapabilities, transferOutcome } = await import("../public/modules/server-initial-sync.js");
  assert.match(transferOutcome({ confirmed: 0, already: 3, held: 2 }), /0 added, 3 already watched, 2 held.*Full Sync/);
  assert.equal(transferOutcome({ confirmed: 1, held: 0 }), "1 added, 0 already watched, 0 held.");
  const optionsFor = sync => initialSyncOptionDefinitions("Test", connectionSyncCapabilities(
    { connectionId: "a", provider: "emby" }, { connections: { a: { sync } } },
  ));
  for (const preset of ["source_only", "monitor"]) {
    assert.equal(optionsFor({ preset }).find(o => o.id === "combine").disabled, true);
  }
  const custom = optionsFor({ preset: "custom", watched: "send", unwatched: "receive" });
  assert.equal(custom.find(o => o.id === "combine").disabled, true);
  assert.equal(custom.find(o => o.id === "plekt_source_of_truth").disabled, false);
  assert.equal(optionsFor({ preset: "destination_only" }).find(o => o.id === "combine").disabled, false);
  const fullOpts = initialSyncOptionDefinitions("My Silo", { canReceive: true });
  assert.deepEqual(fullOpts.map((o) => o.id), [
    "skip",
    "plekt_source_of_truth",
    "combine",
    "server_source_of_truth",
  ]);
  for (const opt of fullOpts.filter((o) => o.id !== "skip")) {
    assert.match(opt.warning, /^Warning:/);
    assert.ok(opt.confirmCheckboxLabel.length > 10);
    assert.equal(opt.disabled, false);
  }
  const readOnlyOpts = initialSyncOptionDefinitions("My Silo", {
    canReceive: false,
    outboundDisabledReason: "Requires Outbound Writeback Webhook configured on this Silo connection",
  });
  assert.equal(readOnlyOpts.find((o) => o.id === "plekt_source_of_truth")?.disabled, true);
  assert.equal(readOnlyOpts.find((o) => o.id === "combine")?.disabled, true);
  assert.equal(readOnlyOpts.find((o) => o.id === "server_source_of_truth")?.disabled, false);

  const serversSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-servers.js"), "utf8");
  assert.match(serversSrc, /promptInitialServerSyncForNewConnections/);
  const { newTransferConnections } = await import("../public/modules/settings-servers.js");
  const connections = ["emby", "jellyfin", "new"].map(connectionId => ({ connectionId }));
  assert.deepEqual(newTransferConnections(connections, new Set(["emby", "jellyfin"])), [connections[2]]);
  assert.deepEqual(
    newTransferConnections([{ id: "from-id-only" }], new Set()),
    [{ id: "from-id-only", connectionId: "from-id-only" }],
    "connect responses that only expose id still open the library picker",
  );
  assert.match(serversSrc, /loadRouteModule\("add-missing-watches"\);\s*mod\?\.offerAddMissingWatches\?\.\(list, notice\)/);
  assert.doesNotMatch(serversSrc, /openInitialServerSyncModal/);
  assert.match(serversSrc, /renderEmbyLikeLibraryPicker/);
  assert.match(serversSrc, /if \(state\.activeView === "setup"\) return;/);
});

function createSettingsMockEnv() {
  const docListeners = new Map();
  const makeEl = (tag = "div") => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      _className: "",
      get className() { return this._className; },
      set className(val) {
        this._className = String(val || "");
        classes.clear();
        for (const c of this._className.split(/\s+/).filter(Boolean)) classes.add(c);
      },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); el._className = [...classes].join(" "); },
        remove(...names) { names.forEach((n) => classes.delete(n)); el._className = [...classes].join(" "); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
          el._className = [...classes].join(" ");
        },
        contains(name) { return classes.has(name); },
      },
      _innerHTML: "",
      get innerHTML() { return this._innerHTML; },
      set innerHTML(html) {
        this._innerHTML = String(html || "");
        this._onInnerHtml?.(this._innerHTML);
      },
      textContent: "",
      disabled: false,
      hidden: false,
      checked: false,
      value: "",
      scrollTop: 0,
      scrollHeight: 0,
      dataset: {},
      parentNode: null,
      isConnected: true,
      children,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatch(type, event = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn({ target: el, ...event });
      },
      focus() { doc.activeElement = el; },
      appendChild(child) {
        child.parentNode = el;
        child.isConnected = true;
        children.push(child);
        return child;
      },
      remove() {
        if (el.parentNode) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
        el.isConnected = false;
      },
      closest() { return null; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) { return this._queryOverride ? this._queryOverride(sel) : []; },
    };
    return el;
  };
  const body = makeEl("body");
  const selectors = new Map();
  const doc = {
    body,
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    querySelector: (sel) => selectors.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  const dispatchDocKey = (key) => {
    let prevented = false;
    let stopped = false;
    const event = { key, shiftKey: false, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } };
    for (const fn of [...(docListeners.get("keydown") || [])]) fn(event);
    return { prevented, stopped };
  };
  return { doc, makeEl, selectors, dispatchDocKey };
}

test("openInitialServerSyncModal guards close while confirm dialog is active and aborts POST if closed while pending", async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHist = globalThis.history;
  const prevFetch = globalThis.fetch;
  const prevLocalStorage = globalThis.localStorage;

  const { doc, makeEl, dispatchDocKey } = createSettingsMockEnv();
  const createdDivs = [];
  let modalDialog = null;
  let confirmOverlay = null;
  const modalControls = {};
  const confirmControls = {};

  doc.createElement = (tag) => {
    const el = makeEl(tag);
    if (tag === "div") {
      createdDivs.push(el);
      el._onInnerHtml = (html) => {
        if (html.includes("initial-sync-modal-body")) {
          modalDialog = el;
          modalControls.closeBtn = makeEl("button");
          modalControls.skipBtn = makeEl("button");
          modalControls.runBtn = makeEl("button");
          modalControls.runBtn.disabled = true;
          modalControls.cancelOpBtn = makeEl("button");
          modalControls.statusEl = makeEl("p");
          modalControls.confirmBox = makeEl("input");
          modalControls.combineRadio = makeEl("input");
          modalControls.combineRadio.value = "combine";
          el._queryOverride = (sel) => {
            if (sel === ".settings-modal-close") return [modalControls.closeBtn];
            if (sel === "[data-initial-sync-skip]") return [modalControls.skipBtn];
            if (sel === "[data-initial-sync-run]") return [modalControls.runBtn];
            if (sel === "[data-initial-sync-cancel-op]") return [modalControls.cancelOpBtn];
            if (sel === "[data-initial-sync-status]") return [modalControls.statusEl];
            if (sel === "[data-initial-sync-confirm-box]") return [modalControls.confirmBox];
            if (sel === 'input[name="initialSyncMode"]') return [modalControls.combineRadio];
            if (sel.includes("button:not(:disabled)")) return [modalControls.closeBtn, modalControls.skipBtn, modalControls.runBtn];
            return [];
          };
        } else if (html.includes("confirm-dialog-confirm")) {
          confirmOverlay = el;
          confirmControls.confirmBtn = makeEl("button");
          confirmControls.cancelBtn = makeEl("button");
          el._queryOverride = (sel) => {
            if (sel === ".confirm-dialog-confirm") return [confirmControls.confirmBtn];
            if (sel === ".confirm-dialog-cancel") return [confirmControls.cancelBtn];
            if (sel.includes("button:not(:disabled)")) return [confirmControls.cancelBtn, confirmControls.confirmBtn];
            return [];
          };
        }
      };
    }
    return el;
  };

  const fetchCalls = [];
  globalThis.document = doc;
  globalThis.window = { location: { origin: "http://localhost:5055" } };
  globalThis.history = globalThis.history || { state: null };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), method: init.method || "GET" });
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const { state } = await import("../public/modules/state.js");
  const prevConfig = state.savedConfig;
  const prevToken = state.token;
  state.token = "test-token";
  state.savedConfig = {
    connections: {
      "conn-jf-1": {
        connectionId: "conn-jf-1",
        provider: "jellyfin",
        serverName: "My Jellyfin",
        libraryMonitoring: { selectedIds: ["lib-1"] },
      },
    },
  };

  t.after(() => {
    state.savedConfig = prevConfig;
    state.token = prevToken;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.history = prevHist;
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLocalStorage;
  });

  const { openInitialServerSyncModal } = await import("../public/modules/server-initial-sync.js");
  const modal = openInitialServerSyncModal([state.savedConfig.connections["conn-jf-1"]]);
  assert.ok(modal?.overlay);
  assert.ok(modalDialog);

  // Choose "combine" and tick the warning confirmation checkbox.
  modalControls.combineRadio.checked = true;
  modalControls.combineRadio.dispatch("change");
  modalControls.confirmBox.checked = true;
  modalControls.confirmBox.dispatch("change");
  assert.equal(modalControls.runBtn.disabled, false);

  // Trigger runBtn -> opens confirm dialog and sets confirmOpen = true.
  modalControls.runBtn.dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(confirmOverlay?.isConnected);

  // Close button and skip button on the underlying initial-sync modal are ignored while confirmOpen is true.
  modalControls.closeBtn.dispatch("click");
  modalControls.skipBtn.dispatch("click");
  assert.equal(modal.overlay.isConnected, true);

  // Tab while confirm dialog is active stays in confirm dialog and never triggers underlying modal close.
  dispatchDocKey("Tab");
  assert.equal(modal.overlay.isConnected, true);

  // Closing the modal programmatically while confirm dialog is pending dismisses confirm and aborts POST.
  modal.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(confirmOverlay.isConnected, false);
  assert.equal(modal.overlay.isConnected, false);
  assert.deepEqual(
    fetchCalls.filter((c) => c.url.includes("/api/server-initial-sync")),
    [],
  );
});

test("refreshInitialServerSyncBanner renders running sync banner with cancel button from status?active=1", async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHist = globalThis.history;
  const prevFetch = globalThis.fetch;
  const prevLocalStorage = globalThis.localStorage;

  const { doc, makeEl, selectors } = createSettingsMockEnv();
  const host = makeEl("div");
  const bannerEls = {};
  host._onInnerHtml = (html) => {
    if (!html) return;
    bannerEls.card = makeEl("div");
    bannerEls.cancelBtn = makeEl("button");
    bannerEls.terminal = makeEl("pre");
    host._queryOverride = (sel) => {
      if (sel === ".initial-sync-active-banner") return [bannerEls.card];
      if (sel === "[data-initial-sync-banner-cancel]") return [bannerEls.cancelBtn];
      if (sel === "[data-initial-sync-banner-terminal]") return [bannerEls.terminal];
      return [];
    };
  };
  selectors.set("#serverInitialSyncBannerHost", host);

  const fetchCalls = [];
  globalThis.document = doc;
  globalThis.window = { location: { origin: "http://localhost:5055" } };
  globalThis.history = globalThis.history || { state: null };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    fetchCalls.push({ url: urlStr, method: init.method || "GET", body: init.body || "" });
    if (urlStr.includes("/api/server-initial-sync/status?active=1")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          active: true,
          activity: {
            id: "op-banner-1",
            status: "running",
            meta: { title: "Living Room Jellyfin", mode: "combine", type: "initial_sync" },
            lines: [{ at: 1700000000000, level: "info", text: "Scanning watched items..." }],
            cancellationRequested: false,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  t.after(() => {
    host.isConnected = false;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.history = prevHist;
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLocalStorage;
  });

  const { refreshInitialServerSyncBanner } = await import("../public/modules/server-initial-sync.js");
  const banner = await refreshInitialServerSyncBanner({ reloadConfig: async () => {}, onToast: () => {} });
  assert.ok(banner);
  assert.match(host.innerHTML, /Initial Watch-State Sync: Living Room Jellyfin/);
  assert.match(host.innerHTML, /Combine Watched States/);
  assert.match(host.innerHTML, /data-initial-sync-banner-cancel/);
  assert.match(host.innerHTML, /Cancel operation/);
  assert.match(bannerEls.terminal.textContent, /Scanning watched items\.\.\./);

  // Clicking cancel triggers POST /api/server-initial-sync/cancel with operation id.
  bannerEls.cancelBtn.dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
  const cancelCall = fetchCalls.find((c) => c.url.includes("/api/server-initial-sync/cancel"));
  assert.ok(cancelCall);
  assert.equal(cancelCall.method, "POST");
  assert.deepEqual(JSON.parse(cancelCall.body), { id: "op-banner-1" });
});

test("the Emby and Jellyfin library step hides the sign-in footer and never squashes the status line", () => {
  const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");
  // The stylesheet gives this footer display:flex, which beats the hidden attribute.
  assert.match(read("styles/190-setup.css"), /\.settings-modal-foot \{\s*display: flex;/);
  const servers = read("public/modules/settings-servers.js");
  const picker = servers.slice(servers.indexOf("async function renderEmbyLikeLibraryPicker"));
  assert.match(picker.slice(0, 1200), /foot\.style\.display = "none"/);
  // Without this a two-line status on a phone shrinks below its text and is cut off.
  const dialog = read("public/modules/settings-ui.js").split("export function openSettingsEditModal")[1];
  assert.match(dialog, /class="settings-modal-status message" style="flex: none"/);
});
