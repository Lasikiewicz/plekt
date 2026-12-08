import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { state } = await import("../public/modules/state.js?v=2.4.0.2.2");
const { PLEX_REAUTH_HELP_HTML, addServerItems, plexSetupMode, renderUnifiedMediaServers } = await import("../public/modules/settings-servers.js?v=2.4.0.2.2");
const {
  collectShareConnectionPatches,
  isPlexShareConnection,
  plexAccountConnected,
  plexShareConnections,
  plexPickerInitialTicks,
  plexPickerIsReauth,
  plexPickerSaveState,
  plexPickerSelections,
  plexSharesLines,
} = await import("../public/modules/plex-shares.js?v=2.4.0.2.2");
const { serverSourceLabel } = await import("../public/modules/server-source-badge.js?v=2.4.0.2.2");
const { listConfiguredConnections } = await import("../public/modules/server-disambiguation.js?v=2.4.0.2.2");

function connection(id, extra = {}) {
  return { connectionId: id, provider: "plex", configured: true, status: "connected", baseUrl: "http://127.0.0.1:32400", ...extra };
}

function makeConfig() {
  return {
    connections: {
      main: connection("main", { serverName: "Home Plex", serverOwned: true, isPrimary: true, plexRole: "main", plexMainConnectionId: "main" }),
      lasikie: connection("lasikie", { serverName: "Lasikie", serverOwned: false, plexRole: "share", plexMainConnectionId: "main" }),
      empty: connection("empty", { serverName: "Bob", serverOwned: false, plexRole: "share", plexMainConnectionId: "main" }),
    },
    libraryMonitoring: {
      connections: {
        lasikie: {
          connected: true,
          hasSelectedLibraries: true,
          selectedIds: ["20", "21"],
          selectedLibraries: [{ id: "20", name: "3D Movies" }, { id: "21", name: "Anime" }],
        },
        empty: { connected: true, hasSelectedLibraries: false, selectedIds: [] },
      },
    },
  };
}

test("the main Plex card summarises nested shares and Add Media Server hides Plex once connected", () => {
  const config = makeConfig();
  const shares = plexShareConnections(config, "main");
  assert.deepEqual(shares.map((c) => c.connectionId).sort(), ["empty", "lasikie"]);
  assert.deepEqual(plexSharesLines(config, "main"), ["Bob: None", "Lasikie: 3D Movies, Anime"]);
  const cards = listConfiguredConnections(config).filter((conn) => !isPlexShareConnection(conn));
  assert.deepEqual(cards.map((c) => c.connectionId), ["main"], "a share gets no card of its own");

  assert.equal(plexAccountConnected(config), true);
  assert.deepEqual(addServerItems(config).map((item) => item.id), ["emby", "jellyfin", "silo"]);
  assert.equal(plexAccountConnected({}), false);
  assert.deepEqual(addServerItems({}).map((item) => item.id), ["plex", "emby", "jellyfin", "silo"]);
  state.savedConfig = null;
});

test("server headings show the provider icon, configured name, safe address, and connected Plex shares", () => {
  const previousDocument = globalThis.document;
  const previousConfig = state.savedConfig;
  const rendered = [];
  const list = {
    dataset: {},
    children: [],
    addEventListener() {},
    querySelector: () => null,
    replaceChildren() {},
    insertAdjacentHTML(position, markup) { rendered.push(markup); },
  };
  const renderSummaries = () => {
    rendered.length = 0;
    renderUnifiedMediaServers();
    return rendered.map((row) => row.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1]);
  };
  try {
    globalThis.document = {
      documentElement: { classList: { contains: () => false } },
      querySelector: (selector) => selector === "#mediaServersList" ? list : null,
    };
    state.savedConfig = {
      connections: {
        plex: connection("plex", { plexRole: "main", serverName: "Home & Hub", baseUrl: "https://example.plex.direct:32400" }),
        emby: connection("emby", { provider: "emby", baseUrl: "https://account:password@media.example.test:8443/emby?token=secret#fragment" }),
        linked: connection("linked", { provider: "jellyfin", linkedViaAdmin: true, baseUrl: "https://hidden.example.test" }),
        discovered: connection("discovered", { plexRole: "share", plexMainConnectionId: "plex", configured: false }),
      },
    };
    const [plex, emby, linked] = renderSummaries();
    assert.match(plex, /^\s*<span class="media-server-card-provider"[\s\S]*?>Home &amp; Hub<\/span>/);
    assert.match(plex, />example\.plex\.direct:32400 · 0 connected shares<\/span>/);
    assert.match(emby, />Emby<\/span>/);
    assert.match(emby, />media\.example\.test:8443\/emby<\/span>/);
    assert.doesNotMatch(emby, /account:password|token=secret|#fragment|connected shares/);
    assert.match(emby, /class="media-server-card-state"[\s\S]*class="accordion-chevron"/);
    assert.doesNotMatch(linked, /hidden\.example\.test|class="media-server-card-address"/);

    const { connections } = state.savedConfig;
    connections.paused = connection("paused", { plexRole: "share", plexMainConnectionId: "plex" });
    state.savedConfig.libraryMonitoring = { connections: { paused: { connected: true, hasSelectedLibraries: false, selectedIds: [] } } };
    assert.match(renderSummaries()[0], / · 1 connected share<\/span>/);

    connections.active = connection("active", { plexRole: "share", plexMainConnectionId: "plex" });
    connections.plex.baseUrl = "";
    assert.match(renderSummaries()[0], />2 connected shares<\/span>/);

    state.savedConfig = { plex: { configured: true, baseUrl: "http://legacy.example.test:32400" } };
    assert.match(renderSummaries()[0], />legacy\.example\.test:32400 · 0 connected shares<\/span>/);

    state.savedConfig = { connections: { linked: connection("linked", { plexRole: "main", linkedViaAdmin: true }) } };
    assert.doesNotMatch(renderSummaries()[0], /connected shares|class="media-server-card-address"/);
  } finally {
    state.savedConfig = previousConfig;
    globalThis.document = previousDocument;
  }
});

test("collectShareConnectionPatches reads each share section's settings", () => {
  const field = (value, checked = false) => ({ value, checked });
  const section = {
    dataset: { shareConnectionId: "lasikie" },
    querySelector(selector) {
      const fields = {
        '[data-share-field]': field(""),
        '[data-share-field="syncPreset"]': field("source_only"),
        '[data-share-field="fastLocal"]': field("", true),
        '[data-share-field="upNextMirror"]': field("", false),
        '[data-share-field="seerrInclude"]': field("", true),
        '[data-share-field="historicalWatchedSync"]': field("", false),
      };
      return fields[selector] || null;
    },
  };
  const root = { querySelectorAll: () => [section] };
  assert.deepEqual(collectShareConnectionPatches(root), {
    lasikie: {
      provider: "plex",
      sync: { preset: "source_only" },
      pacing: { profile: "fast", fastLocal: true },
      upNextMirror: false,
      seerrInclude: true,
      historicalWatchedSync: false,
    },
  });
});

test("Re-authenticate offers only the Plex account sign-in once Plex is connected; manual stays when account sign-in is off", () => {
  const connected = { ...makeConfig(), mediaAuthEnabled: true };
  assert.equal(plexSetupMode(connected), "account_only");
  assert.equal(plexSetupMode({ mediaAuthEnabled: true }), "manual_and_account", "first Plex connection keeps the manual fallback");
  assert.equal(plexSetupMode({ ...makeConfig(), mediaAuthEnabled: false }), "manual", "manual form stays when media account sign-in is disabled");
  const manualOnly = {
    mediaAuthEnabled: true,
    plex: { baseUrl: "http://127.0.0.1:32400", token: "manual", connectionId: "legacy:plex" },
  };
  assert.equal(plexSetupMode(manualOnly), "account_only", "a manual Plex connection also counts as connected");
});

const PICKER_SERVERS = [
  { machineIdentifier: "main-srv", name: "Home Plex", owned: true, alreadyConnected: true, libraries: [{ id: "1" }, { id: "2" }], selectedIds: ["1", "gone"] },
  { machineIdentifier: "lasikie-srv", name: "Lasikie", owned: false, alreadyConnected: true, libraries: [{ id: "20" }, { id: "21" }], selectedIds: ["20"] },
  { machineIdentifier: "nas-srv", name: "NAS", owned: true, alreadyConnected: false, libraries: [{ id: "30" }], selectedIds: [] },
  { machineIdentifier: "down-srv", name: "Down", owned: false, alreadyConnected: false, libraries: [], selectedIds: [], error: "Could not reach this server" },
];

test("the sign-in dialog pre-ticks connected servers on re-auth and always lets re-auth save", () => {
  assert.equal(plexPickerIsReauth(PICKER_SERVERS), true);
  const ticks = plexPickerInitialTicks(PICKER_SERVERS);
  assert.deepEqual([...ticks.get("main-srv")], ["1"], "libraries no longer on the server are not pre-ticked");
  assert.deepEqual([...ticks.get("lasikie-srv")], ["20"]);
  assert.deepEqual([...ticks.get("nas-srv")], []);
  ticks.get("lasikie-srv").clear();
  ticks.get("main-srv").clear();
  assert.deepEqual(plexPickerSaveState(PICKER_SERVERS, ticks), { enabled: true, label: "Save and refresh sign-in" });
  ticks.get("nas-srv").add("30");
  assert.deepEqual(plexPickerSelections(PICKER_SERVERS, ticks), [
    { machineIdentifier: "main-srv", selectedIds: [] },
    { machineIdentifier: "lasikie-srv", selectedIds: [] },
    { machineIdentifier: "nas-srv", selectedIds: ["30"] },
  ], "unreachable servers are left out; connected servers are sent even with nothing ticked");
});

test("a first sign-in enables saving only once a library is ticked", () => {
  const first = PICKER_SERVERS.map((server) => ({ ...server, alreadyConnected: false, selectedIds: [] }));
  assert.equal(plexPickerIsReauth(first), false);
  const ticks = plexPickerInitialTicks(first);
  assert.deepEqual(plexPickerSaveState(first, ticks), { enabled: false, label: "Tick at least one library" });
  ticks.get("main-srv").add("1");
  assert.deepEqual(plexPickerSaveState(first, ticks), { enabled: true, label: "Connect 1 server" });
  ticks.get("lasikie-srv").add("21");
  assert.deepEqual(plexPickerSaveState(first, ticks), { enabled: true, label: "Connect 2 servers" });
});

test("Re-authenticate help explains the sign-in, not the Plex URL and token", () => {
  assert.equal(/PLEX_URL|PLEX_TOKEN|X-Plex-Token/.test(PLEX_REAUTH_HELP_HTML), false);
  assert.match(PLEX_REAUTH_HELP_HTML, /Connect Plex account/);
});

test("Manual Watch review cards name the server only when 2+ servers of the platform are connected", () => {
  const config = makeConfig();
  const review = { source: "plex", connection_id: "lasikie" };
  assert.equal(serverSourceLabel(config, "plex", review), "Lasikie");
  assert.equal(serverSourceLabel(config, "plex", { source: "plex", server_id: "", connection_id: "" }), "", "no connection on the review keeps the platform label");
  const single = { connections: { main: makeConfig().connections.main } };
  assert.equal(serverSourceLabel(single, "plex", { connection_id: "main" }), "", "one Plex server keeps the plain Plex label");
  assert.equal(serverSourceLabel(config, "trakt", review), "");
});

test("the server editor shows Connection above the stacked settings disclosures", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const src = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-servers.js"), "utf8");
  const css = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const connectionAt = src.indexOf("<b>Connection</b>");
  const settingsAt = src.indexOf("server-editor-box--settings");
  const librariesAt = src.indexOf("server-editor-box--libraries");
  assert.ok(connectionAt > 0 && settingsAt > connectionAt && librariesAt > settingsAt, "Connection, This server, and Libraries appear in order");
  assert.ok(src.indexOf("data-editor-libraries", librariesAt) > librariesAt, "the checklist belongs to Libraries");
  assert.ok(src.indexOf("data-editor-plex-shares", librariesAt) > src.indexOf("data-editor-libraries", librariesAt), "Plex shares follow the libraries");
  assert.match(src, /renderLibraryMonitoringForConnection\(libHost, conn\.connectionId, config, \{ autoLoad: true, mode: "inline" \}\)/, "opening Libraries shows the checklist directly");
  assert.match(src, /const sectionOpen = inline \? "" : " open";/, "Media Servers disclosures start collapsed");
  assert.match(src, /const host = inline \? details\.querySelector\("\[data-server-editor-host\]"\) : document\.body;/, "Settings uses the row editor and guided setup can use a dialog");
  assert.match(css, /\.media-servers-grid \{\s*display: flex;\s*flex-direction: column;/, "server rows stack one under another");
  assert.match(css, /\.server-editor-sections \{\s*display: flex;\s*flex-direction: column;/, "editor sections stack one under another");
  assert.match(src, /server-editor-box--shares/, "Shared Libraries is its own collapsible box");
  assert.match(css, /\.server-editor-toggles \.settings-modal-field--checkbox \{\s*flex-direction: row-reverse !important;/, "checkbox sits beside the name");
  assert.match(css, /@media \(max-width: 980px\) \{\s*\.plex-picker-servers \{\s*max-height: none;\s*overflow-y: visible;/, "Plex picker has one scroll container on narrow screens");
});
