import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { currentSettingsAnchor } from "../public/modules/settings-anchors.js";
import { parseSettingsRoute, prepareHelpReadMore, settingsHelpLayout, settingsPathForLegacy, SETTINGS_SECTIONS } from "../public/modules/settings-shell.js";


// The shared Settings depth rule that paints --brand-menu, found by plain string search
// (a nested-group regex here backtracks badly on long selector lists).
function settingsDepthRule(css) {
  const marker = /\) \{\s*background: var\(--brand-menu\) !important;/g;
  let found;
  while ((found = marker.exec(css))) {
    const start = css.lastIndexOf("html #settings-view :is(", found.index);
    if (start < 0 || css.slice(start, found.index).includes("{")) continue;
    return [css.slice(start, found.index + found[0].length)];
  }
  return null;
}

test("settings routes resolve flat sections and panels", () => {
  assert.equal(parseSettingsRoute("/settings").kind, "overview");
  assert.equal(parseSettingsRoute("/settings/media-servers").group, "media-servers");
  assert.equal(parseSettingsRoute("/settings/media-servers").panel, "apps");
  assert.equal(parseSettingsRoute("/settings/metadata").panel, "api-keys");
  assert.equal(parseSettingsRoute("/settings/storage").panel, "general");
  assert.equal(parseSettingsRoute("/settings/restore").backupTab, "restore");
  assert.deepEqual(parseSettingsRoute("/settings/account").subPanels, ["general-login"]);
  assert.equal(settingsPathForLegacy("/settings/sync-match-report"), "/sync-activity");
  assert.equal(settingsPathForLegacy("/settings/sync-issues"), "/sync-activity");
  assert.equal(parseSettingsRoute("/settings/force-sync").panel, "sync");
  assert.deepEqual(parseSettingsRoute("/settings/force-sync").subPanels, ["sync-tools"]);
  assert.equal(settingsPathForLegacy("force-sync"), "/settings/sync-tools");
  for (const anchor of ["force-sync", "forceSyncDetails", "sync-tools-push", "sync-tools-pull"]) {
    assert.equal(currentSettingsAnchor(anchor), "sync-tools", `#${anchor} opens the Sync tools`);
    const route = parseSettingsRoute(`/settings/sync#${anchor}`);
    assert.equal(route.section, "sync-tools");
    assert.ok(route.subPanels.includes("sync-tools"));
  }
  const oneTimeImportsRoute = parseSettingsRoute("/settings/connections#one-time-imports");
  assert.equal(oneTimeImportsRoute.title, "One-time imports");
  assert.ok(oneTimeImportsRoute.subPanels.includes("tools-one-time-imports"));
  assert.ok(oneTimeImportsRoute.subPanels.includes("tautulli-live"), "the Tautulli live connection shows on the Connections page");
  const liveRoute = parseSettingsRoute("/settings/connections#tautulli-live");
  assert.equal(liveRoute.section, "tautulli-live");
  assert.equal(liveRoute.title, "Tautulli live");
  // Old #tautulli links were for the importer, so they still open it.
  assert.equal(parseSettingsRoute("/settings/connections#tautulli").section, "one-time-imports");
  assert.equal(settingsPathForLegacy("tautulli"), "/settings/connections#one-time-imports");
  assert.equal(parseSettingsRoute("/settings/tautulli").path, "/settings/connections");
});

test("settings help matches the main panel minimum and grows only after Read more", () => {
  assert.deepEqual(settingsHelpLayout(140, 320), {
    minHeight: 320,
    height: 320,
    collapsed: false,
    showReadMore: false,
    expanded: false,
  });
  assert.deepEqual(settingsHelpLayout(520, 320), {
    minHeight: 320,
    height: 320,
    collapsed: true,
    showReadMore: true,
    expanded: false,
  });
  assert.equal(settingsHelpLayout(340, 320).showReadMore, false, "one-line-or-smaller overflow does not add an unnecessary control");
  assert.equal(settingsHelpLayout(340, 320).height, 320, "small overflow still matches the main card height");
  assert.equal(settingsHelpLayout(146.25, 146.5).height, 146.5, "fractional CSS heights are preserved for exact alignment at page zoom");
  assert.equal(settingsHelpLayout(350, 320).showReadMore, true, "meaningful extra help gets a Read more control");
  assert.deepEqual(settingsHelpLayout(520, 320, true), {
    minHeight: 320,
    height: 0,
    collapsed: false,
    showReadMore: true,
    expanded: true,
  });
});

test("Settings Read more is based on clipped help copy, not the whole card's height", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-shell.js"), "utf8");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(source, /settingsHelpLayout\(article\.scrollHeight, targetHeight, wasExpanded\)/);
  assert.match(source, /button\.style\.setProperty\("display", "none", "important"\)[\s\S]*?settingsHelpLayout\(article\.scrollHeight/);
  assert.match(source, /document\.addEventListener\("toggle",[\s\S]*?prepareHelpReadMore\(\);/);
  assert.doesNotMatch(source, /const fullHelpHeight = Math\.round\(article\.getBoundingClientRect\(\)\.height\)/);
  assert.match(styles, /\.settings-pane \.settings-row-help \.help-read-more\.hidden\s*\{\s*display:\s*none\s*!important;/);
});

function fakeElement(extra = {}) {
  const classes = new Set();
  const style = {
    setProperty(name, value) { this[name] = value; },
    removeProperty(name) { delete this[name]; },
  };
  return {
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    style,
    setAttribute() {},
    ...extra,
  };
}

test("opening a box inside a help card releases the matched height so nothing is clipped", () => {
  const original = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  let opened = false;
  let onToggle = null;
  const main = { querySelector: () => ({ offsetHeight: 300 }) };
  const row = fakeElement({ querySelector: () => main });
  const button = fakeElement({ addEventListener() {} });
  const article = fakeElement({
    scrollHeight: 280,
    closest: () => row,
    querySelector: (selector) => {
      if (selector === ":scope > .help-content") return {};
      if (selector === ":scope > .help-read-more") return button;
      if (selector === "details[open]:not(.settings-static-details)") return opened ? {} : null;
      return null;
    },
  });
  globalThis.document = {
    addEventListener: (type, listener) => { if (type === "toggle") onToggle = listener; },
    querySelectorAll: (selector) => (selector.includes(".settings-row-help > article") ? [article] : []),
  };
  globalThis.getComputedStyle = () => ({ height: "300px" });
  const toggle = (open) => {
    opened = open;
    onToggle({ target: { matches: () => true, closest: (selector) => (selector.includes(".settings-row-help") ? row : null) } });
  };
  try {
    prepareHelpReadMore();
    assert.equal(article.style.height, "300px", "closed help matches the main card");
    toggle(true);
    assert.equal(article.style.height, "");
    assert.equal(article.style.maxHeight, "");
    assert.equal(article.style.minHeight, "300px", "the card still never ends above the main card");
    toggle(false);
    assert.equal(article.style.height, "300px");

    article.scrollHeight = 900;
    prepareHelpReadMore();
    assert.ok(article.classList.contains("help-collapsed"));
    toggle(true);
    assert.ok(!article.classList.contains("help-collapsed"), "an open box is never left under Read more");
    assert.ok(button.classList.contains("hidden"));

    article.classList.add("help-expanded");
    prepareHelpReadMore();
    toggle(false);
    assert.ok(article.classList.contains("help-expanded"), "a Read more expansion survives opening a box");
  } finally {
    globalThis.document = original.document;
    globalThis.getComputedStyle = original.getComputedStyle;
  }
});

test("the stylesheet braces stay balanced and plain backup boxes take the shared Settings tone", () => {
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const bare = styles.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, "");
  let depth = 0;
  for (const brace of bare.match(/[{}]/g)) {
    depth += brace === "{" ? 1 : -1;
    assert.ok(depth >= 0, "a stray closing brace drops the rule that follows it");
  }
  assert.equal(depth, 0);
  const depthRule = settingsDepthRule(styles);
  for (const surface of [".backup-sections", ".backup-dest-status-row", ".remote-restore-group", ".restore-clear-mode"]) {
    assert.ok(depthRule[0].includes(`${surface},`), `${surface} is in the shared depth list`);
  }
});

test("every section produces a routable canonical path with visible content", () => {
  // Panels that render their content inside data-sub-panel rows: a route that
  // resolves to one of these panels but lists no subPanels shows a blank page.
  const subPanelPanels = new Set(["general", "sync", "tools"]);
  for (const id of Object.keys(SETTINGS_SECTIONS)) {
    if (id === "advanced") continue; // legacy redirect section
    const route = parseSettingsRoute(`/settings/${id}`);
    assert.equal(route.kind, "task");
    assert.equal(route.section, id);
    assert.equal(route.path, `/settings/${id}`);
    assert.ok(route.panel, `section ${id} maps to a panel`);
    if (subPanelPanels.has(route.panel)) {
      assert.ok(route.subPanels?.length, `section ${id} on panel "${route.panel}" needs at least one visible sub-panel`);
    }
    if (route.panel === "backups") {
      assert.ok(route.backupTab, `section ${id} on the backups panel needs a backupTab`);
    }
  }
});

test("parent group routes aggregate every child's panel into one view list", () => {
  // Media Servers fans its children out across a single underlying panel - the
  // parent route must reveal all of them, not just the first.
  const mediaServers = parseSettingsRoute("/settings/media-servers");
  assert.deepEqual(
    mediaServers.views.map((v) => v.panel),
    ["apps"],
  );

  // Backup and Restore are separate top-level groups that each reveal only
  // their own tab on the shared "backups" panel.
  const backup = parseSettingsRoute("/settings/backup");
  assert.deepEqual(backup.views.map((v) => v.backupTab), ["settings"]);
  const restore = parseSettingsRoute("/settings/restore");
  assert.deepEqual(restore.views.map((v) => v.backupTab), ["restore"]);

  const advanced = parseSettingsRoute("/settings/advanced");
  assert.equal(advanced.path, "/settings/general");

  const tools = parseSettingsRoute("/settings/tools");
  assert.deepEqual(
    tools.views.map((v) => v.panel),
    ["tools"],
  );
  const sync = parseSettingsRoute("/settings/sync");
  assert.deepEqual(sync.subPanels, ["sync-tools", "what-syncs", "sync-tuning", "sync-history"]);
});

test("old Sync and Tools links still open the item they named after the boxes were merged", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const services = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-services.js"), "utf8");
  // Every anchor the Settings section list published before the merge.
  const links = {
    "/settings/sync-tools": { "sync-tools-repair": "sync-tools", "sync-tools-initial-sync": "sync-tools", "sync-tools-full-sync": "sync-tools" },
    "/settings/sync-tuning": { "sync-field-watch_import_mode": "sync-tuning", "sync-field-watched_threshold": "sync-tuning", "sync-field-min_resume_position": "sync-tuning", "sync-field-active_session_ttl": "sync-tuning", "sync-field-request_timeout": "sync-tuning", "sync-field-up_next_sync": "what-syncs" },
    "/settings/database-repairs": { "repair-history-rows": "tools-sync", "phantom-watch-audit": "tools-repairs", "remove-duplicate-watches": "tools-repairs", "episode-title-gap-fix": "tools-repairs", "playstate-aliases": "tools-repairs", "split-episode-repair": "tools-repairs", "identity-repair": "tools-repairs" },
    "/settings/library-rebuilds": { "rematch-tv-shows": "tools-sync", "backfill-trakt-imports": "tools-sync" },
    "/settings/wipe-data": { "wipe-watch-history": "tools-wipe-data", "wipe-personal-watchlist": "tools-wipe-data", "wipe-sync-logs": "tools-wipe-data", "wipe-everything-tracked": "tools-wipe-data", "wipe-fresh-start": "tools-wipe-data" },
  };
  for (const [page, anchors] of Object.entries(links)) {
    const parent = page.startsWith("/settings/sync") ? "/settings/sync" : "/settings/tools";
    for (const [anchor, subPanel] of Object.entries(anchors)) {
      for (const base of [page, parent]) {
        const shown = parseSettingsRoute(`${base}#${anchor}`).views.flatMap((view) => view.subPanels || []);
        assert.ok(shown.includes(subPanel), `${base}#${anchor} shows ${subPanel}`);
      }
      const id = currentSettingsAnchor(anchor);
      const field = id.replace(/^sync-field-/, "");
      assert.ok(html.includes(`id="${id}"`) || services.includes(`"${id}"`) || services.includes(`key: "${field}"`), `${anchor} resolves to a real item`);
    }
  }
});

test("Users page refreshes its account list each time the route opens", () => {
  const app = fs.readFileSync(path.resolve(import.meta.dirname, "../public/app.js"), "utf8");
  const events = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-events.js"), "utf8");
  const routing = app.match(/function handleRouting\(path\)[\s\S]*?function applyActiveView\(\)/)?.[0] || "";
  const init = events.match(/export function initSettingsEvents\([\s\S]*?\n\}/)?.[0] || "";

  assert.match(routing, /activeSettingsRoute\?\.panel === "users"/);
  assert.match(routing, /loadSettingsUsersForRoute\(\)/);
  assert.match(events, /export \{ loadSettingsUsers \};/);
  assert.doesNotMatch(init, /loadSettingsUsers\(/);
});

test("Users options expose administrator promotion and demotion controls", () => {
  const users = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-users.js"), "utf8");
  assert.match(users, /data-user-action="\$\{user\.isAdmin \? "remove-admin" : "make-admin"\}"/);
  assert.match(users, /isInstallAdmin \? renderAdminRow/);
  assert.match(users, /"make-admin": \[`Granting admin access/);
  assert.match(users, /"remove-admin": \[`Removing admin access/);
});

test("user management options render paired action cards and keep instance controls in the heading", () => {
  const users = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-users.js"), "utf8");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(users, /<summary class="accordion-header">[\s\S]*?class="sync-tool-summary-title"[\s\S]*?<b>Options<\/b>[\s\S]*?class="user-option-actions user-options-heading-actions"/);
  assert.match(users, /class="user-options-grid"[\s\S]*?data-user-rename-form[\s\S]*?data-user-password-form[\s\S]*?Administrator access/);
  assert.match(users, /class="user-options-footer"[\s\S]*?data-user-remove-open/);
  assert.match(styles, /\.user-options-grid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  // Option boxes, the card body and the Links box take their tone from the shared Settings depth rules.
  const depthRule = settingsDepthRule(styles);
  assert.ok(depthRule, "shared Settings depth rule");
  for (const surface of [".user-card-body", ".user-setup-links", ".link-list", ".user-option", ".setup-list", ".setup-summary"]) {
    assert.ok(depthRule[0].includes(`${surface},`), `${surface} is in the shared depth list`);
  }
  assert.doesNotMatch(styles.match(/\n\.user-option \{[^}]*\}/)[0], /background/);
  assert.doesNotMatch(styles, /\.user-options-grid :is\(\[data-user-rename-form\], \[data-user-password-form\]\) \.field/);
  assert.match(users, /<details class="user-card-details" data-user-card-details=[\s\S]*?<summary class="user-card-head user-card-summary">/);
  assert.match(styles, /\.user-options-heading-actions\s*\{[\s\S]*?position:\s*static/);
});

test("Settings shows statuses as a coloured dot and plain text, never as a pill", () => {
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const list = ".status-dot, .status-pill, .plain-status, .log-badge, .sync-attention-issue-badge, .badge";
  const at = styles.indexOf(`html #settings-view :is(${list}):not(#settings-status-dot, [hidden]) {`);
  assert.ok(at > 0, "shared Settings status rule is present");
  const base = styles.slice(at);
  const block = base.slice(0, base.indexOf("}"));
  for (const declaration of ["padding: 0 !important", "border: 0 !important", "background: transparent !important", "color: var(--muted) !important"]) {
    assert.ok(block.includes(declaration), declaration);
  }
  assert.match(styles, /:is\(\.status-ready, \.status-success[^)]*\)::before \{\s*background: var\(--green\) !important;/);
  assert.match(styles, /:is\(\.status-warning, \.status-pending[^)]*\)::before \{\s*background: var\(--yellow\) !important;/);
  assert.match(styles, /:is\(\.status-error, \.status-danger[^)]*\)::before \{\s*background: var\(--red\) !important;/);
  // Scoped to Settings: the base pill style outside Settings is untouched.
  assert.match(styles, /\.status-pill,\s*\.source-badge,[\s\S]*?border-radius: 999px;/);
});

test("legacy and invalid settings routes normalize safely", () => {
  assert.equal(parseSettingsRoute("/settings/general").path, "/settings/general");
  assert.equal(parseSettingsRoute("/settings/account/login").path, "/settings/account");
  assert.equal(parseSettingsRoute("/settings/apps").path, "/settings/media-servers");
  assert.equal(parseSettingsRoute("/settings/connections/plex").path, "/settings/media-servers");
  assert.equal(parseSettingsRoute("/settings/connections/webhooks").path, "/settings/media-servers");
  assert.equal(parseSettingsRoute("/settings/metadata/tmdb").path, "/settings/metadata");
  assert.equal(parseSettingsRoute("/settings/data/backups").path, "/settings/backup");
  assert.equal(parseSettingsRoute("/settings/backup-restore").path, "/settings/backup");
  assert.equal(parseSettingsRoute("/settings/backup-settings").path, "/settings/backup");
  assert.equal(parseSettingsRoute("/settings/data/restore").path, "/settings/restore");
  assert.equal(parseSettingsRoute("/settings/data/import").path, "/settings/trakt");
  assert.equal(parseSettingsRoute("/settings/system/advanced").path, "/settings/database-repairs");
  assert.equal(parseSettingsRoute("/settings/tools").path, "/settings/tools");
  assert.equal(parseSettingsRoute("/sync").path, "/settings/sync");
  assert.equal(parseSettingsRoute("/logs").path, "/settings/logs");
  assert.equal(settingsPathForLegacy("api-keys"), "/settings/metadata");
  assert.equal(settingsPathForLegacy("about"), "/about");
  assert.equal(settingsPathForLegacy("changelog"), "/settings/changelog");
  assert.equal(settingsPathForLegacy("/settings/about"), "/about");
  assert.equal(parseSettingsRoute("/settings/changelog").title, "Changelog");
  assert.equal(parseSettingsRoute("/settings/changelog").panel, "changelog");
  assert.equal(parseSettingsRoute("/settings/not-a-section").path, "/settings");
});

test("old Webhooks URLs land on Media Servers with an anchor for the first server's Plugin & webhook section", () => {
  for (const [url, anchor] of [
    ["/settings/webhooks", "setup-guides"],
    ["/settings/connections/webhooks", "setup-guides"],
    ["/settings/setup-guides", "setup-guides"],
    ["/settings/webhook-guides", "setup-guides"],
    ["/settings/webhook-secret", "webhook-secret"],
    ["/settings#webhook-secret", "webhook-secret"],
    ["/settings/media-servers#setup-guides", "setup-guides"],
    ["/settings/media-servers#webhook-secret-row", "webhook-secret"],
  ]) {
    const route = parseSettingsRoute(url);
    assert.equal(route.path, "/settings/media-servers", url);
    assert.equal(route.section, "media-servers", url);
    assert.equal(route.anchor, anchor, url);
    assert.deepEqual(route.subPanels, ["media-servers-unified"], `${url} shows only the server list`);
  }
  assert.equal(settingsPathForLegacy("/settings/webhooks"), "/settings/media-servers#setup-guides");
  assert.equal(settingsPathForLegacy("/settings/webhook-secret"), "/settings/media-servers#webhook-secret");
  assert.equal(SETTINGS_SECTIONS["setup-guides"], undefined, "no shared setup guides section remains");
  assert.equal(SETTINGS_SECTIONS["webhook-secret"], undefined, "no shared webhook secret section remains");
  assert.equal(parseSettingsRoute("/settings/media-servers").anchor, undefined);
});

test("forced password changes always resolve to account", () => {
  const route = parseSettingsRoute("/settings/logs", { mustChangePassword: true });
  assert.equal(route.path, "/settings/account");
  assert.equal(route.panel, "general");
  assert.deepEqual(route.subPanels, ["general-login"]);
});

test("non-admin settings routes expose profile sections but omit shared settings", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { classList: { contains: (name) => name === "non-admin-user" } } };
  try {
    const general = parseSettingsRoute("/settings/general");
    assert.equal(general.kind, "task");
    assert.deepEqual(general.subPanels, ["general-login"]);
    assert.equal(parseSettingsRoute("/settings/metadata").kind, "overview");
    // Backups: a status-only view of the user's own backups (shared backup destinations).
    assert.equal(parseSettingsRoute("/settings/backup").kind, "task");
    assert.equal(parseSettingsRoute("/settings/restore").kind, "task");
    assert.equal(parseSettingsRoute("/settings/tools").kind, "overview");
    assert.equal(parseSettingsRoute("/settings/users").kind, "overview");
    assert.deepEqual(parseSettingsRoute("/settings/media-servers").subPanels, [
      "media-servers-unified",
    ]);
    assert.equal(parseSettingsRoute("/settings#plex").path, "/settings/media-servers");
    assert.equal(parseSettingsRoute("/settings/media-servers#emby").section, "media-servers");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("administrator viewing a user's workspace gets the same restricted settings routes", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { classList: { contains: (name) => name === "supervised-child" } } };
  try {
    assert.deepEqual(parseSettingsRoute("/settings/general").subPanels, ["general-login"]);
    assert.equal(parseSettingsRoute("/settings/users").kind, "overview");
    assert.equal(parseSettingsRoute("/settings/metadata").kind, "overview");
    assert.equal(parseSettingsRoute("/settings/media-servers").kind, "task");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("One-time imports groups Tautulli and Netflix with contextual help", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const row = html.match(/<div class="settings-row one-time-imports-row hidden" data-sub-panel="tools-one-time-imports">([\s\S]*?)<\/div>\s*<div class="settings-row hidden" id="seerr"/);
  assert.ok(row, "shared One-time imports Settings row exists before Seerr");
  assert.match(row[1], /<p style="margin: 0;">One-time imports<\/p>[\s\S]*<div id="oneTimeImportsContent">[\s\S]*<details id="tautulliImportDetails"[\s\S]*<details id="netflixImportDetails" class="sync-tool-details">[\s\S]*<b>Netflix<\/b>[\s\S]*id="netflixImportFileStatus"[\s\S]*class="settings-row-help"[\s\S]*One-time imports - Help[\s\S]*Tautulli[\s\S]*Netflix/);
  assert.equal((row[1].match(/One-time imports - Help/g) || []).length, 1, "importers share one contextual help card");
  assert.doesNotMatch(row[1], /id="tautulliApiKey"|id="tautulliConfigForm"/, "the one-time import reuses the live connection's form");
  assert.match(row[1], /id="tautulliUserId"[\s\S]*id="tautulliLoadUsersButton"/, "the import keeps its own user choice");
  assert.equal((row[1].match(/id="netflixCsvFile"/g) || []).length, 1, "Netflix form appears once inside the shared section");
  assert.equal((html.match(/data-sub-panel="tools-one-time-imports"/g) || []).length, 1, "both importers share one parent section");
  assert.match(html, /id="netflixImportSummary"[^>]*hidden><\/div>/);
  assert.match(html, /id="netflixReviewList"[^>]*><\/div>[\s\S]*class="netflix-import-actions"[\s\S]*id="netflixImportButton"/);
  assert.doesNotMatch(html, /Choose a CSV to begin/);
  assert.doesNotMatch(row[1], /Before committing, Plekt creates a local watch-history backup/);
  assert.match(styles, /\.settings-row\.one-time-imports-row\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*minmax\(0,\s*3fr\)\s+minmax\(280px,\s*2fr\);/);
  assert.match(styles, /#netflixImportStatus\[hidden\][\s\S]*display:\s*none !important/);
});

test("Tautulli has a live connection card on Connections that owns the only credential form", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const row = html.match(/<div class="settings-row hidden" id="tautulli-live" data-sub-panel="tautulli-live">([\s\S]*?)<!-- Database Repairs Tab -->/);
  assert.ok(row, "Tautulli live connection row follows Seerr");
  assert.match(row[1], /Tautulli - Live connection[\s\S]*<div id="tautulliLiveHome">\s*<div id="tautulliLiveContent">[\s\S]*<details id="tautulliLiveDetails"[\s\S]*id="tautulliStatus"[\s\S]*<form id="tautulliConfigForm"[\s\S]*id="tautulliBaseUrl"[\s\S]*id="tautulliApiKey"[\s\S]*id="tautulliTestButton"[\s\S]*id="tautulliSaveButton"/);
  assert.match(row[1], /Tautulli - Help[\s\S]*Add from server[\s\S]*Plex watch reviews/);
  for (const id of ["tautulliConfigForm", "tautulliBaseUrl", "tautulliApiKey", "tautulliTestButton", "tautulliSaveButton"]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) || []).length, 1, `${id} appears once`);
  }
});

test("Multi-user stats is a settings-row card like the other Users sections, with tiles on the shared depth rules", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(html, /<div class="settings-row users-stats-row">\s*<div class="settings-row-main">\s*<article class="glass-panel p-section settings-card tool-section-card users-stats-panel">/);
  assert.doesNotMatch(styles, /\.users-stats-panel\s*\{/, "no one-off padding or gap for the stats card");
  assert.doesNotMatch(styles, /\.users-stats-note\s*\{/, "the heading note uses the shared heading style");
  assert.doesNotMatch(styles.match(/\n\.users-stat \{[^}]*\}/)[0], /background/);
  const depthRule = settingsDepthRule(styles)[0];
  assert.ok(depthRule.includes(".users-stat,"), "stat tiles are one depth below their section");
});

test("the Settings landing cards use the Settings pane column, card padding and depth tones without overflowing", () => {
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const block = (selector) => styles.match(new RegExp(`\\n${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{[^}]*\\}`))[0];
  const overview = block(".settings-overview");
  assert.match(overview, /gap: var\(--space-3\);[\s\S]*min-width: 0;[\s\S]*max-width: 100%;/, "same gap and width limits as .settings-pane");
  const card = block(".settings-group-section");
  for (const rule of ["box-sizing: border-box", "width: 100%", "min-width: 0", "max-width: 100%", "padding: var(--space-3)", "border: 1px solid var(--line-strong)", "white-space: normal"]) {
    assert.ok(card.includes(rule), rule);
  }
  assert.doesNotMatch(card, /background/, "the tone comes from the shared depth rules");
  assert.doesNotMatch(styles, /html:not\(\.light-mode\):root \.settings-group-section|html\.light-mode \.settings-group-section/, "no per-theme landing card backgrounds");
  assert.doesNotMatch(styles, /\.settings-overview \{\s*gap: var\(--space-5\);/, "no different phone gap");
  const depthRule = settingsDepthRule(styles)[0];
  assert.ok(depthRule.includes(".settings-group-section,"));
});

test("every Settings page uses the landing card title, subtitle and nested summary style through one shared rule", () => {
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(styles, /html #settings-view \.section-heading :is\(p, h2, h3\):not\(\.status-pill\),\nhtml #settings-view \.settings-group-heading \{\s*font-size: 0\.94rem !important;\s*font-weight: 600 !important;/);
  assert.match(styles, /html #settings-view \.settings-group-description \{\s*color: var\(--muted\);\s*font-size: 0\.9rem;/);
  assert.match(styles, /> summary\.accordion-header \{\s*padding: 0\.625rem var\(--space-3\) !important;/);
  // The canonical section card padding and border the landing cards match.
  assert.match(styles, /\.settings-pane \.settings-row-main > :is\(\.settings-card, \.sync-panel, \.logs-panel, \.backup-settings-panel\) \{[\s\S]*?padding: 0 !important;[\s\S]*?border: 1px solid var\(--line-strong\) !important;/);
  assert.match(styles, /\.settings-pane \.settings-row-main > :is\(\.settings-card, \.sync-panel, \.logs-panel, \.backup-settings-panel\) > \.section-heading \{[\s\S]*?padding: var\(--space-3\) !important;/);
  const docs = fs.readFileSync(path.resolve(import.meta.dirname, "../docs/frontend.md"), "utf8");
  assert.match(docs, /Every Settings page uses the landing card treatment/);
});

test("Wipe data tick boxes follow all Settings nested depth surface rules", () => {
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  const depthRule = settingsDepthRule(styles);
  assert.ok(depthRule && depthRule[0].includes(".wipe-scope-option,"), ".wipe-scope-option is in the shared depth rule");
  const depthBlockStart = styles.indexOf("html #settings-view :is(");
  const depthBlockEnd = styles.indexOf("/* ==========================================================================", depthBlockStart);
  assert.ok(depthBlockStart >= 0 && depthBlockEnd > depthBlockStart);
  const depthBlock = styles.slice(depthBlockStart, depthBlockEnd);
  assert.equal((depthBlock.match(/\.wipe-scope-option,/g) || []).length, 36, "all 8 Settings depth rules include .wipe-scope-option");
  const baseCard = styles.match(/\n\.wipe-scope-option \{[^}]*\}/)?.[0] || "";
  assert.ok(baseCard, ".wipe-scope-option base rule exists");
  assert.doesNotMatch(baseCard, /background/, "the surface tone comes from the shared depth rules");
  assert.match(styles, /#syncToolsContent > :not\(\.full-sync-details\)\s*\{\s*display:\s*none !important;\s*\}/, "Full Sync takeover hides the other tools, links and notices too");
});

test("Users list wraps user cards inside one shared section box and follows nested depth surface rules", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const users = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-users.js"), "utf8");
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(
    html,
    /<div class="settings-row users-accounts-row">\s*<div class="settings-row-main">\s*<article class="glass-panel p-section settings-card tool-section-card users-accounts-panel">[\s\S]*?<div id="usersList" class="users-list" aria-live="polite"><\/div>[\s\S]*?<div class="settings-row-help">[\s\S]*?<p>Users - Help<\/p>/,
  );
  assert.match(users, /<article class="user-card" data-user-card="/);
  assert.doesNotMatch(users, /class="settings-row"|class="settings-row-help"/);
  const depthBlockStart = styles.indexOf("html #settings-view :is(");
  const depthBlockEnd = styles.indexOf("/* ==========================================================================", depthBlockStart);
  assert.ok(depthBlockStart >= 0 && depthBlockEnd > depthBlockStart);
  const depthBlock = styles.slice(depthBlockStart, depthBlockEnd);
  assert.equal((depthBlock.match(/\.user-card,/g) || []).length, 36, "all 8 Settings depth rules include .user-card");
  const userCardRule = styles.match(/\n\.users-list \.user-card \{[^}]*\}/)?.[0] || "";
  assert.ok(userCardRule, ".users-list .user-card rule exists");
  assert.doesNotMatch(userCardRule, /background/, "user card surface tone comes from the shared depth rules");
});

test("the Full Sync description only promises Trakt and Simkl while that stage is switched on", () => {
  const shell = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-shell.js"), "utf8");
  const description = shell.match(/id: "sync-tools-full-sync"[^\n]*description: "([^"]*)"/)[1];
  const store = fs.readFileSync(path.resolve(import.meta.dirname, "../server/src/utils/syncWizardStore.js"), "utf8");
  assert.equal(/Trakt|Simkl/.test(description), /WIZARD_TRACKERS_ENABLED = true/.test(store));
});
