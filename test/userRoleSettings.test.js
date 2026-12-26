// "Add users from your server" step 4: minimal Settings for a signed-in user,
// the Dashboard landing, and the Dashboard import card.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "./domStubs.js";

const { parseSettingsRoute } = await import("../public/modules/settings-shell.js?v=2.4.0.0.7");
const { linkedServicePanelOptions, ownWebhookSetupAllowed, settingsViewer, userRoleSectionAllowed } = await import("../public/modules/user-role-settings.js?v=2.4.0.0.7");
const { importCardHtml, importCardModel } = await import("../public/modules/dashboard-import-card.js?v=2.4.0.0.7");

function withClasses(names, run) {
  const previous = globalThis.document.documentElement;
  const set = new Set(names);
  globalThis.document.documentElement = { classList: { contains: (name) => set.has(name) } };
  try {
    return run();
  } finally {
    globalThis.document.documentElement = previous;
  }
}

// A signed-in user's session carries both classes (auth.js).
const USER = ["non-admin-user", "user-role-session"];
const HIDDEN_FOR_USERS = [
  "one-time-imports", "seerr", "tautulli-live", "metadata", "metadata-providers",
  "sync", "sync-tuning", "sync-tools", "sync-history", "backup", "backup-local", "backup-remote",
  "restore", "restore-local", "restore-remote", "tools", "logs", "users", "storage", "system-integrity",
];

test("a signed-in user sees only the minimal Settings sections", () => {
  withClasses(USER, () => {
    for (const section of ["account", "media-servers", "trakt", "companion", "netflix-import", "changelog"]) {
      const route = parseSettingsRoute(`/settings/${section}`);
      assert.equal(route.kind, "task", section);
      assert.equal(route.path, `/settings/${section}`);
    }
    for (const legacy of ["plex", "emby", "jellyfin"]) {
      const route = parseSettingsRoute(`/settings/${legacy}`);
      assert.equal(route.kind, "task", legacy);
      assert.equal(route.path, "/settings/media-servers");
    }
    assert.deepEqual(parseSettingsRoute("/settings/general").subPanels, ["general-login"]);
    assert.deepEqual(parseSettingsRoute("/settings/connections").subPanels, ["tools-migration", "companion", "tools-one-time-imports"]);
    assert.deepEqual(parseSettingsRoute("/settings/netflix-import").subPanels, ["tools-one-time-imports"]);
    assert.deepEqual(parseSettingsRoute("/settings/media-servers").subPanels, ["media-servers-unified"]);
  });
});

test("hidden sections redirect a signed-in user to the Settings overview", () => {
  withClasses(USER, () => {
    for (const section of HIDDEN_FOR_USERS) {
      const route = parseSettingsRoute(`/settings/${section}`);
      assert.equal(route.kind, "overview", section);
      assert.equal(route.path, "/settings", section);
    }
    // Legacy links to Tautulli and the old paths land on the overview too.
    assert.equal(parseSettingsRoute("/settings/tautulli").path, "/settings/connections");
    assert.equal(parseSettingsRoute("/sync").path, "/settings");
    assert.equal(parseSettingsRoute("/logs").path, "/settings");
    // A hash naming a hidden section never reveals it.
    const viaHash = parseSettingsRoute("/settings/connections#one-time-imports");
    assert.equal(viaHash.section, "connections");
    assert.ok(!viaHash.views.some((view) => (view.subPanels || []).includes("seerr")));
  });
});

test("old Webhooks links take every viewer to Media Servers, where own-webhook users keep their per-server setup", () => {
  for (const classes of [USER, [...USER, "own-webhook-user"]]) {
    withClasses(classes, () => {
      for (const url of ["/settings/setup-guides", "/settings/webhook-secret", "/settings/webhooks"]) {
        const route = parseSettingsRoute(url);
        assert.equal(route.kind, "task", url);
        assert.equal(route.path, "/settings/media-servers", url);
      }
      assert.equal(parseSettingsRoute("/settings/one-time-imports").kind, "overview");
      assert.equal(parseSettingsRoute("/settings/backup").kind, "overview");
    });
  }
  const classList = (names) => ({ contains: (name) => names.includes(name) });
  assert.equal(ownWebhookSetupAllowed(classList(USER)), false, "a user on the administrator's servers needs no webhook setup");
  assert.equal(ownWebhookSetupAllowed(classList([...USER, "own-webhook-user"])), true, "a user with their own server sees its Plugin & webhook section");
  assert.equal(ownWebhookSetupAllowed(classList(["admin-session"])), true);
  assert.equal(ownWebhookSetupAllowed(classList(["admin-session", "non-admin-user", "supervised-child"])), true);
  assert.equal(userRoleSectionAllowed("setup-guides"), false);
  assert.equal(userRoleSectionAllowed("logs"), false);
});

test("the install administrator keeps every section and Netflix stays inside One-time imports", () => {
  withClasses(["admin-session"], () => {
    assert.equal(settingsViewer(globalThis.document.documentElement.classList), "admin");
    for (const section of ["one-time-imports", "seerr", "tautulli-live", "logs", "tools", "backup", "users", "sync-tuning"]) {
      assert.equal(parseSettingsRoute(`/settings/${section}`).kind, "task", section);
    }
    assert.deepEqual(parseSettingsRoute("/settings/connections").subPanels, ["tools-migration", "companion", "tools-one-time-imports", "seerr", "tautulli-live"]);
  });
});

test("an administrator's Open view of a user is unchanged", () => {
  withClasses(["admin-session", "non-admin-user", "supervised-child"], () => {
    assert.equal(settingsViewer(globalThis.document.documentElement.classList), "supervised");
    for (const section of ["one-time-imports", "seerr", "sync-history", "backup", "restore"]) {
      assert.equal(parseSettingsRoute(`/settings/${section}`).kind, "task", section);
    }
    assert.equal(parseSettingsRoute("/settings/logs").kind, "overview");
    assert.equal(parseSettingsRoute("/settings/netflix-import").kind, "overview");
    // The Tautulli connection is the install administrator's own.
    assert.equal(parseSettingsRoute("/settings/tautulli-live").kind, "overview");
    assert.deepEqual(parseSettingsRoute("/settings/connections").subPanels, ["tools-migration", "companion", "tools-one-time-imports", "seerr"]);
  });
});

test("a linked Emby/Jellyfin panel shows no URL or key fields for a signed-in user", () => {
  const fields = ["enabled", "baseUrl", "accountUsername", "accountPassword", "manualMode", "apiKey", "userId"].map((key) => ({ key, value: key === "baseUrl" ? "https://admin.example" : "" }));
  const base = { config: { linkedViaAdmin: true, linkedRemoteUsername: "<Anna>" }, accountFlow: true, fields, leadingAction: { label: "Connect Emby" }, onSave() {}, onTest() {}, enabledKey: "enabled", helpHtml: "" };
  const linked = linkedServicePanelOptions("emby", base, { userRole: true });
  assert.equal(linked.linked, true);
  assert.deepEqual(linked.fields.map((field) => field.key), ["baseUrl", "accountUsername", "accountPassword"]);
  assert.ok(linked.fields.every((field) => field.value === "" && field.optionalGroup));
  assert.equal(linked.onSave, undefined);
  assert.equal(linked.onTest, undefined);
  assert.equal(linked.enabledKey, "");
  assert.match(linked.leadingAction.label, /own Emby account/);
  assert.match(linked.helpHtml, /Linked by your administrator as <b>&lt;Anna&gt;<\/b>/);
  assert.equal(linked.statusText, "Linked by your administrator");
  // The administrator's Open view: read-only "Linked by you", no sign-in fields.
  const viewed = linkedServicePanelOptions("emby", base, { supervised: true });
  assert.equal(viewed.linked, true);
  assert.deepEqual(viewed.fields, []);
  assert.equal(viewed.leadingAction, undefined);
  assert.equal(viewed.onSave, undefined);
  assert.equal(viewed.statusText, "Linked by you");
  assert.match(viewed.helpHtml, /Linked by you as <b>&lt;Anna&gt;<\/b>/);
  assert.doesNotMatch(JSON.stringify(viewed.fields), /admin\.example/);
  // Unchanged for everyone else, unlinked users and Plex.
  assert.equal(linkedServicePanelOptions("emby", base, { userRole: false }), base);
  assert.equal(linkedServicePanelOptions("plex", base, { userRole: true }), base);
  const unlinked = { ...base, config: {} };
  assert.equal(linkedServicePanelOptions("jellyfin", unlinked, { userRole: true }), unlinked);
});

test("a signed-in user lands on the Dashboard, never the setup wizard", () => {
  const app = fs.readFileSync(path.resolve(import.meta.dirname, "../public/app.js"), "utf8");
  const auth = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/auth.js"), "utf8");
  assert.match(auth, /classList\.toggle\("user-role-session", data\.role === "user"\)/);
  assert.match(auth, /classList\.toggle\("own-webhook-user", data\.role === "user" && data\.needsOwnWebhook === true\)/);
  // No deferred onboarding check (and so no Finish Setup prompt) for them.
  assert.match(app, /if \(!isDemoMode\(\) && !isUserRoleSession\(\) && !state\.mustChangePassword && fullPath !== "\/setup"\)/);
  // A direct /setup visit goes to the Dashboard at "/".
  assert.match(app, /\(isUserRoleSession\(\) && pathname === "\/setup"\) \|\| isDemoMode\(\) && \(\s*pathname === "\/setup"[\s\S]*?state\.activeView = "dashboard";[\s\S]*?history\.replaceState\(history\.state, "", "\/"\);/);
});

const summary = (providers, extra = {}) => ({ status: "complete", dismissed: false, providers, ...extra });

test("import card shows per-source counts and the skipped sentence only for unsure matches", () => {
  const model = importCardModel(summary({ emby: { imported: 12, skipped: 0 }, plex: { imported: 7, skipped: 2, ambiguous: 2 } }));
  assert.equal(model.imported, 19);
  assert.equal(model.message, "We brought in 19 things you've watched from Emby and Plex.");
  assert.deepEqual(model.sources, [{ label: "Emby", imported: 12 }, { label: "Plex", imported: 7 }]);
  assert.equal(model.showSkipped, true);
  const html = importCardHtml(model);
  assert.match(html, /Your watch history is here/);
  assert.match(html, /We brought in 19 things/);
  assert.match(html, /2 skipped \(partial plays or already recorded\), 2 possible rewatches not imported\./);
  assert.doesNotMatch(html, /status-pill|glass-panel/);
  assert.match(html, /class="library-selection-banner-copy"/);
  assert.match(html, /data-import-card-dismiss>Dismiss<\/button>/);

  // Skipped rows are counted; no rewatch text without ambiguous plays.
  const duplicatesOnly = importCardModel(summary({ emby: { imported: 5, skipped: 9 }, plex: { imported: 2, skipped: 3, ambiguous: 0 } }));
  assert.equal(duplicatesOnly.showSkipped, false);
  assert.equal(duplicatesOnly.detail, "12 skipped (partial plays or already recorded).");
  assert.doesNotMatch(importCardHtml(duplicatesOnly), /rewatch/);
  assert.equal(importCardModel(summary({ plex: { imported: 821, skipped: 843, ambiguous: 668 } })).detail,
    "843 skipped (partial plays or already recorded), 668 possible rewatches not imported.");
  const clean = importCardModel(summary({ jellyfin: { imported: 1, skipped: 0 } }));
  assert.equal(clean.message, "We brought in 1 thing you've watched from Jellyfin.");
  assert.equal(clean.showSkipped, false);
  assert.equal(clean.detail, "");
  assert.doesNotMatch(importCardHtml(clean), /skipped|rewatch/);
  assert.equal(importCardModel(summary({ emby: { imported: 1 }, jellyfin: { imported: 2 }, plex: { imported: 3 } })).message,
    "We brought in 6 things you've watched from Emby, Jellyfin and Plex.");
});

test("import card stays hidden without a summary, while running, once dismissed, or when nothing came in", () => {
  assert.equal(importCardModel(null), null);
  assert.equal(importCardModel(summary({ emby: { imported: 3 } }, { status: "running" })), null);
  assert.equal(importCardModel(summary({ emby: { imported: 3 } }, { dismissed: true })), null);
  assert.equal(importCardModel(summary({ emby: { imported: 0, skipped: 4 } })), null);
  assert.equal(importCardModel(summary({ emby: { status: "failed", imported: 0, skipped: 0, failed: 0, code: "NOT_LINKED" } }, { status: "failed" })), null);
  assert.equal(importCardHtml(null), "");
});

test("import card is wired into the signed-in status start and stop, for signed-in users only", () => {
  const indicators = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/status-indicators.js"), "utf8");
  const card = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/dashboard-import-card.js"), "utf8");
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");
  assert.match(indicators, /startInitialSyncUi\(\)\.catch\(\(\) => null\);\s*startImportCard\(\);/);
  assert.match(indicators, /stopInitialSyncUi\(\);\s*stopImportCard\(\);/);
  assert.match(card, /!isUserRoleSession\(\)\) return renderImportCard\(null\)/);
  assert.match(card, /"\/api\/dashboard\/import-summary\/dismiss", \{ method: "POST"/);
  assert.match(html, /<h1 class="sr-only">Dashboard<\/h1>\s*<article id="dashboardImportCard" class="library-selection-banner welcome-card" aria-live="polite" hidden><\/article>/);
});
