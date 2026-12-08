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

test("Up Next Sync Tuning fields include summaries, help descriptions, and full-width select styling", () => {
  const servicesSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-services.js"), "utf8");
  const serversSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/settings-servers.js"), "utf8");
  for (const key of [
    "upNextSort",
    "upNextPartWatched",
    "upNextCustomFallback",
  ]) {
    assert.match(servicesSrc, new RegExp(`${key}:\\s*"[^"]+"`), `missing SYNC_TUNING_SUMMARIES entry for ${key}`);
  }
  assert.match(servicesSrc, /key:\s*"upNextSort"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(servicesSrc, /key:\s*"upNextPartWatched"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(servicesSrc, /key:\s*"upNextCustomFallback"[\s\S]*?help:\s*"[^"]+"/);
  assert.match(serversSrc, /data-editor-field="upNextMirror"/);

  const css = fs.readFileSync(path.resolve(import.meta.dirname, "../public/styles.css"), "utf8");
  assert.match(css, /#syncTuningFields\s+\.settings-modal-field\s+\.settings-modal-field-control\s+select\.field\s*\{[\s\S]*?width:\s*auto\s*!important;/);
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
  assert.match(helpSrc, /main Silo Admin account/);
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
  const { initialSyncOptionDefinitions } = await import("../public/modules/server-initial-sync.js");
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
  assert.match(serversSrc, /loadRouteModule\("server-initial-sync"\)/);
});
