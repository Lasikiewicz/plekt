// Pure helpers behind Settings > Users "Add from server" (public/modules/user-setup-logic.js).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  addButtonLabel,
  buildAddPayload,
  describeImport,
  isManagedProfile,
  managedProfileWarnings,
  personBlockReason,
  plexRowState,
  setupErrorMessage,
  suggestUsername,
} = await import("../public/modules/user-setup-logic.js");

const emby = { provider: "emby", serverId: "emby-1", remoteUserId: "e-anna", remoteUsername: "Anna" };
const jellyfin = { provider: "jellyfin", serverId: "jf-1", remoteUserId: "j-anna", remoteUsername: "anna" };
const tautulli = { provider: "plex", serverId: "plex-1", remoteUserId: "777", remoteUsername: "Test1" };
const ben = { provider: "emby", serverId: "emby-1", remoteUserId: "e-ben", remoteUsername: "Ben Smith" };

test("ticked rows with the same username combine into one user; Tautulli rows add only a tautulliUserId", () => {
  const plan = buildAddPayload([
    { person: emby, username: "Anna " },
    { person: jellyfin, username: "anna" },
    { person: tautulli, username: "ANNA" },
    { person: ben, username: "ben-smith" },
  ]);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.users, [
    {
      username: "anna",
      links: [
        { provider: "emby", serverId: "emby-1", remoteUserId: "e-anna", remoteUsername: "Anna" },
        { provider: "jellyfin", serverId: "jf-1", remoteUserId: "j-anna", remoteUsername: "anna" },
      ],
      tautulliUserId: "777",
    },
    { username: "ben-smith", links: [{ provider: "emby", serverId: "emby-1", remoteUserId: "e-ben", remoteUsername: "Ben Smith" }] },
  ]);
  assert.deepEqual(plan.groups[0], { username: "anna", sources: ["Emby: Anna", "Jellyfin: anna", "Plex history from Tautulli: Test1"] });
  assert.equal(addButtonLabel(plan.users.length), "Add 2 users");
  assert.equal(addButtonLabel(1), "Add 1 user");
});

test("a Plex-only person becomes a user with no links and a Tautulli user", () => {
  const plan = buildAddPayload([{ person: tautulli, username: "test1" }]);
  assert.deepEqual(plan.users, [{ username: "test1", links: [], tautulliUserId: "777" }]);
});

test("two people from the same provider under one username, invalid, empty and taken names are errors", () => {
  const twoEmby = buildAddPayload([{ person: emby, username: "anna" }, { person: ben, username: "anna" }]);
  assert.match(twoEmby.errors[0].message, /two Emby people/);
  assert.equal(buildAddPayload([{ person: emby, username: "" }]).errors.length, 1);
  assert.match(buildAddPayload([{ person: emby, username: "-bad name" }]).errors[0].message, /2 to 32 letters/);
  assert.match(buildAddPayload([{ person: emby, username: "dave" }], { existingNames: ["Dave"] }).errors[0].message, /already exists/);
});

test("suggested usernames follow the account name rules", () => {
  assert.equal(suggestUsername("LasikieLoad"), "lasikieload");
  assert.equal(suggestUsername("Ben Smith!"), "ben-smith");
  assert.equal(suggestUsername("  _x"), "");
  assert.equal(suggestUsername("a".repeat(40)).length, 32);
});

test("linked people, the administrator's own account and the server owner can't be ticked", () => {
  assert.equal(personBlockReason({ ...emby, linkedUser: "anna" }), "linked");
  assert.equal(personBlockReason({ ...emby, ownConnection: true }), "own");
  assert.equal(personBlockReason({ ...tautulli, ownConnection: true }), "owner");
  assert.equal(personBlockReason(emby), "");
});

test("import status lines for running, finished and failed imports", () => {
  assert.equal(describeImport(null), null);
  const running = describeImport({ status: "running", providers: { emby: { status: "complete" }, plex: { status: "pending" } } });
  assert.deepEqual(running, { tone: "muted", running: true, text: "Importing past history from Emby, Plex: 1 of 2 done" });
  const done = describeImport({ status: "complete", providers: { emby: { status: "complete", imported: 12, skipped: 4 }, plex: { status: "complete", imported: 7, skipped: 6 } } });
  assert.deepEqual(done, { tone: "success", running: false, text: "History import finished: 19 imported, 10 skipped (partial plays or already recorded)" });
  const withAmbiguous = describeImport({ status: "complete", providers: { plex: { status: "complete", imported: 821, skipped: 843, ambiguous: 668 } } });
  assert.equal(withAmbiguous.text, "History import finished: 821 imported, 843 skipped (partial plays or already recorded), 668 possible rewatches not imported");
  assert.equal(describeImport({ status: "failed", backupFailed: true, providers: {} }).tone, "error");
  assert.match(describeImport({ status: "complete", providers: { emby: { status: "complete", imported: 1 }, plex: { status: "failed", code: "TAUTULLI_USER_NOT_FOUND" } } }).text, /Plex could not be imported/);
});

test("setup error codes get plain messages", () => {
  assert.equal(setupErrorMessage({ code: "SERVER_NOT_SHARED", error: "x" }).startsWith("This Plex account can't see your Plex server."), true);
  assert.match(setupErrorMessage({ code: "NAME_TAKEN", username: "anna" }), /anna already exists/);
  assert.equal(setupErrorMessage({ code: "LINK_TAKEN", error: "This Emby user is already linked to the Plekt user anna." }), "This Emby user is already linked to the Plekt user anna.");
  assert.equal(setupErrorMessage({}, "Fallback"), "Fallback");
});

test("the Plex row shows the sign-in flow before the saved link", () => {
  assert.deepEqual(plexRowState(null, null), { kind: "none" });
  assert.deepEqual(plexRowState({ remoteUsername: "cara" }, null, { state: "linked" }), { kind: "linked", text: "cara" });
  assert.equal(plexRowState({ remoteUsername: "cara" }, null, { state: "needs_relink" }).kind, "needs_relink");
  assert.equal(plexRowState({ remoteUsername: "cara" }, null).kind, "needs_relink", "a link without the server's check is never shown as linked");
  assert.equal(plexRowState(null, null, { state: "not_linked" }).kind, "none");
  assert.deepEqual(plexRowState(null, { status: "waiting" }), { kind: "waiting" });
  assert.equal(plexRowState(null, { status: "error", message: "No" }).text, "No");
});

test("the setup panel and card modules are wired into Settings > Users and contain no em dashes", () => {
  const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");
  const users = read("public/modules/settings-users.js");
  assert.match(users, /renderUserSetupSlot\(user\)/);
  assert.match(users, /renderUserSetupPanel\(\);\s*refreshUserSetupCards\(\);/);
  assert.match(read("public/index.html"), /id="userSetupPanel"/);
  for (const file of ["public/modules/user-setup-logic.js", "public/modules/user-setup-panel.js", "public/modules/user-setup-cards.js"]) {
    assert.ok(!read(file).includes(String.fromCharCode(0x2014)), `${file} has an em dash`);
  }
});

test("only a person Tautulli reports as a managed profile gets the managed warning", () => {
  const managed = { ...tautulli, accountType: "managed" };
  assert.equal(isManagedProfile(managed), true);
  for (const accountType of ["home", "standard", "unknown", undefined]) assert.equal(isManagedProfile({ ...tautulli, accountType }), false);
  assert.equal(isManagedProfile({ ...emby, accountType: "managed" }), false);
  const warnings = managedProfileWarnings([{ person: managed, username: "t" }, { person: { ...ben, accountType: "unknown" }, username: "b" }, { person: { ...tautulli, remoteUserId: "9" }, username: "u" }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /discouraged/);
  assert.match(warnings[0].message, /Tautulli/);
  assert.match(warnings[0].message, /separate Plex account.*Link Plex/);
  assert.deepEqual(buildAddPayload([{ person: managed, username: "test1" }]).users, [{ username: "test1", links: [], tautulliUserId: "777" }], "a managed profile can still be added for the history import");
});

test("slot input capture and restore keeps typed value, focus and caret across a re-render", async () => {
  const { captureSlotInputs, restoreSlotInputs } = await import("../public/modules/user-setup-logic.js");
  const makeInput = (name, value) => ({ name, value, start: null, end: null, focused: false,
    selectionStart: 2, selectionEnd: 4,
    focus() { this.focused = true; }, setSelectionRange(a, b) { this.start = a; this.end = b; } });
  const oldInput = makeInput("password", "hunter22");
  const doc = { activeElement: oldInput };
  const oldSlot = { ownerDocument: doc, querySelectorAll: () => [oldInput] };
  const captured = captureSlotInputs(oldSlot);
  assert.deepEqual(captured.values, { password: "hunter22" });
  assert.deepEqual(captured.focus, { name: "password", start: 2, end: 4 });
  const fresh = makeInput("password", "");
  restoreSlotInputs({ querySelectorAll: () => [fresh] }, captured);
  assert.equal(fresh.value, "hunter22");
  assert.equal(fresh.focused, true);
  assert.deepEqual([fresh.start, fresh.end], [2, 4]);
  // Form removed after a successful submit: nothing to restore, no error.
  restoreSlotInputs({ querySelectorAll: () => [] }, captured);
  // Unfocused input keeps value without taking focus.
  const other = makeInput("password", "abc");
  const cap2 = captureSlotInputs({ ownerDocument: { activeElement: null }, querySelectorAll: () => [other] });
  const fresh2 = makeInput("password", "");
  restoreSlotInputs({ querySelectorAll: () => [fresh2] }, cap2);
  assert.equal(fresh2.value, "abc");
  assert.equal(fresh2.focused, false);
});
