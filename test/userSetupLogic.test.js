// Pure helpers behind Settings > Users "Add from server" (public/modules/user-setup-logic.js).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  addButtonLabel,
  buildAddPayload,
  buildServerColumns,
  describeImport,
  groupPeopleByName,
  isManagedProfile,
  linkablePeople,
  linkServerLabel,
  managedProfileWarnings,
  personBlockReason,
  plexRowState,
  selectionFromRows,
  serverIcons,
  setupErrorMessage,
  suggestUsername,
  siloLinkResult,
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

test("Add from server shows one row per person, merging server accounts whose suggested username matches", () => {
  const sections = {
    emby: { configured: true, people: [emby, ben, { ...emby, remoteUserId: "e-own", remoteUsername: "Admin", ownConnection: true }] },
    jellyfin: { configured: true, people: [{ ...jellyfin, remoteUsername: "zed", remoteUserId: "j-zed" }, jellyfin, { provider: "jellyfin", serverId: "jf-1", remoteUserId: "j-ben", remoteUsername: "ben smith" }] },
    tautulli: { configured: true, people: [{ ...tautulli, remoteUsername: "ANNA" }, { provider: "plex", serverId: "plex-1", remoteUserId: "9", remoteUsername: "cjsephton" }, { provider: "plex", serverId: "plex-1", remoteUserId: "1", remoteUsername: "admin", ownConnection: true }] },
  };
  const rows = groupPeopleByName(sections);
  assert.deepEqual(rows.map((row) => [row.name, row.username, row.addable, Boolean(row.cells.emby), Boolean(row.cells.jellyfin), Boolean(row.cells.tautulli)]), [
    ["Anna", "anna", true, true, true, true],
    ["Ben Smith", "ben-smith", true, true, true, false],
    ["Admin", "", false, true, false, true],
    ["zed", "zed", true, false, true, false],
    ["cjsephton", "cjsephton", true, false, false, true],
  ]);
  assert.equal(rows[2].cells.emby.reason, "own");
  assert.equal(rows[2].cells.tautulli.reason, "owner");

  // Only configured columns are used; a second same-server account with the same name gets its own row.
  const twoEmby = groupPeopleByName({ emby: { people: [emby, { ...emby, remoteUserId: "e-anna2" }] } }, [{ key: "emby", title: "Emby" }]);
  assert.equal(twoEmby.length, 2);
  // A name with no usable suggestion is never merged.
  assert.equal(groupPeopleByName({ emby: { people: [{ ...emby, remoteUsername: "_" }] }, jellyfin: { people: [{ ...jellyfin, remoteUsername: "_" }] } }).length, 2);
});

test("the ticked accounts of merged rows give the same payload as the per-server lists did", () => {
  const sections = {
    emby: { configured: true, people: [ben, emby] },
    jellyfin: { configured: true, people: [{ ...jellyfin, remoteUsername: "zed", remoteUserId: "j-zed" }, jellyfin] },
    tautulli: { configured: true, people: [{ ...tautulli, remoteUsername: "Anna", accountType: "managed" }] },
  };
  const rows = groupPeopleByName(sections);
  const ticked = new Set(["emby:emby-1:e-anna", "jellyfin:jf-1:j-anna", "plex:plex-1:777", "emby:emby-1:e-ben", "jellyfin:jf-1:j-zed"]);
  const names = new Map([["emby:emby-1:e-anna", "anna"], ["emby:emby-1:e-ben", "ben"], ["jellyfin:jf-1:j-zed", "zed"]]);
  const selection = selectionFromRows(rows, (key) => ticked.has(key), (row) => names.get(row.id));
  // Per-server order (Emby, then Jellyfin, then Tautulli), each with its row's username.
  const legacy = [
    { person: ben, username: "ben" },
    { person: emby, username: "anna" },
    { person: sections.jellyfin.people[0], username: "zed" },
    { person: jellyfin, username: "anna" },
    { person: sections.tautulli.people[0], username: "anna" },
  ];
  assert.deepEqual(selection, legacy);
  assert.deepEqual(buildAddPayload(selection), buildAddPayload(legacy));
  assert.equal(managedProfileWarnings(selection).length, 1, "a ticked managed Plex profile still warns");
  // Blocked accounts are never selected even if a stale tick says so.
  const blocked = groupPeopleByName({ emby: { people: [{ ...emby, linkedUser: "anna" }] } });
  assert.deepEqual(selectionFromRows(blocked, () => true), []);
  assert.equal(blocked[0].addable, false);
  assert.equal(blocked[0].username, "");
});

test("the Add from server panel renders one row per person with a column per server and keeps the Plex note", () => {
  const panel = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-panel.js"), "utf8");
  assert.match(panel, /groupPeopleByName\(_people, columns\)/);
  assert.match(panel, /selectionFromRows\(_rows,/);
  assert.match(panel, /data-setup-tick="\$\{key\}"/);
  assert.match(panel, /data-setup-name="\$\{id\}"/);
  assert.match(panel, /disabled placeholder="Can't be added"/);
  assert.match(panel, /setup-list-note/);
  assert.match(panel, /"Plekt signs in as this"/);
  assert.match(panel, /`Linked to \$\{person\.linkedUser\}`/);
});

test("selected Emby, Jellyfin and Plex accounts on different rows can share one Plekt username", () => {
  const plex = { ...tautulli, remoteUsername: "AnnaPlex" };
  const rows = groupPeopleByName({ emby: { people: [emby] }, jellyfin: { people: [jellyfin] }, tautulli: { people: [plex] } });
  assert.deepEqual(rows.map((row) => row.username), ["anna", "annaplex"]);

  const selection = selectionFromRows(rows, () => true, (row) => row.name === "AnnaPlex" ? "anna" : row.username);
  const plan = buildAddPayload(selection);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.users, [{ username: "anna", links: [emby, jellyfin], tautulliUserId: plex.remoteUserId }]);
  assert.deepEqual(plan.groups, [{ username: "anna", sources: ["Emby: Anna", "Jellyfin: anna", "Plex history from Tautulli: AnnaPlex"] }]);
});

test("user cards show no watched pill and Plex link states as a dot with plain text", () => {
  const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");
  const cards = read("public/modules/user-setup-cards.js");
  assert.doesNotMatch(cards, /watched<\/span>/);
  assert.doesNotMatch(cards, /status-pill status-success">Signed in/);
  assert.match(cards, /<span class="status-dot is-ok">Signed in<\/span>/);
  assert.match(cards, /<span class="status-dot is-warning">Needs Link Plex again<\/span>/);
  assert.match(cards, /link-remote is-empty">Not linked/);
  const styles = read("public/styles.css");
  assert.doesNotMatch(styles, /\.user-stats/);
});

test("Link Emby / Link Jellyfin on a user card offers only people Add from server could add", () => {
  const section = { people: [emby, { ...emby, remoteUserId: "e-own", ownConnection: true }, { ...ben, linkedUser: "ben" }, { ...emby, remoteUserId: "" }, { ...ben, remoteUserId: "e-cara", remoteUsername: "Cara", disabled: true }] };
  assert.deepEqual(linkablePeople(section).map((person) => person.remoteUserId), ["e-anna", "e-cara"]);
  assert.deepEqual(linkablePeople(undefined), []);
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /_servers\[provider\] \? unlinkedRow\(name, provider, status\.personal\?\.\[provider\]\)/, "only connected servers without a link get Link <server>");
  assert.match(cards, /data-setup-link="\$\{provider\}">Link \$\{label\}<\/button>/);
  assert.match(cards, /requestJson\("\/api\/users\/server-people"\)/);
  assert.match(cards, /action: "add", provider: person\.provider, serverId: person\.serverId, remoteUserId: person\.remoteUserId/);
  assert.match(cards, /<select class="field" data-setup-link-person/);
});

test("multi-server Add from server builds per-server columns and links accounts from two Emby servers onto one Plekt user", () => {
  const homeMaya = { provider: "emby", serverId: "emby-home", serverName: "Home Emby", remoteUserId: "u-home", remoteUsername: "Maya" };
  const cabinMaya = { provider: "emby", serverId: "emby-cabin", serverName: "Cabin Emby", remoteUserId: "u-cabin", remoteUsername: "Maya" };
  const payload = {
    emby: { configured: true, people: [homeMaya, cabinMaya] },
    jellyfin: { configured: false, people: [] },
    tautulli: { configured: false, people: [] },
    servers: [
      { provider: "emby", configured: true, serverId: "emby-home", serverName: "Home Emby", people: [homeMaya] },
      { provider: "emby", configured: true, serverId: "emby-cabin", serverName: "Cabin Emby", people: [cabinMaya] },
    ],
  };
  const cols = buildServerColumns(payload).filter((c) => (payload[c.key] || c.serverData)?.configured);
  assert.equal(cols.length, 2);
  assert.deepEqual(cols.map((c) => c.title), ["Emby: Home Emby", "Emby: Cabin Emby"]);

  const rows = groupPeopleByName(payload, cols);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].username, "maya");

  const plan = buildAddPayload([
    { person: homeMaya, username: "maya" },
    { person: cabinMaya, username: "maya" },
  ]);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.users.length, 1);
  assert.equal(plan.users[0].links.length, 2);
  assert.deepEqual(plan.groups[0].sources, ["Emby (Home Emby): Maya", "Emby (Cabin Emby): Maya"]);

  const adminServers = [
    { provider: "emby", serverId: "emby-home", serverName: "Home Emby", address: "emby-home.lan" },
    { provider: "emby", serverId: "emby-cabin", serverName: "Cabin Emby", address: "emby-cabin.lan" },
  ];
  assert.equal(linkServerLabel("emby", { serverId: "emby-cabin" }, {}, adminServers), "Cabin Emby (emby-cabin.lan)");

  const icons = serverIcons([
    { provider: "plex", account: "maya", address: "Home Plex" },
    { provider: "plex", account: "maya", address: "Studio Plex" },
  ]);
  assert.equal(icons.length, 1);
  assert.match(icons[0].label, /Plex \(2\): maya on Home Plex, maya on Studio Plex/);
});

test("Silo profiles with the same display name stay separate and carry their account and profile key into the link payload", () => {
  const primary = { provider: "silo", serverId: "silo-1", remoteAccountId: "account-1", remoteUserId: "profile-1", remoteUsername: "Alex", accountName: "Primary" };
  const sibling = { provider: "silo", serverId: "silo-1", remoteAccountId: "account-1", remoteUserId: "profile-2", remoteUsername: "Alex", accountName: "Sibling" };
  const payload = {
    silo: { configured: true, people: [primary, sibling] },
    servers: [{ provider: "silo", serverId: "silo-1", configured: true, people: [primary, sibling] }],
  };
  const columns = buildServerColumns(payload).filter((column) => (payload[column.key] || column.serverData)?.configured);
  const rows = groupPeopleByName(payload, columns);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.cells.silo.person.accountName), ["Primary", "Sibling"]);
  const plan = buildAddPayload([
    { person: { ...primary, profileApiKey: "primary-secret" }, username: "alex" },
    { person: { ...sibling, profileApiKey: "sibling-secret" }, username: "alex" },
  ]);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.users[0].links, [
    { provider: "silo", serverId: "silo-1", remoteUserId: "profile-1", remoteUsername: "Alex", remoteAccountId: "account-1", profileApiKey: "primary-secret" },
    { provider: "silo", serverId: "silo-1", remoteUserId: "profile-2", remoteUsername: "Alex", remoteAccountId: "account-1", profileApiKey: "sibling-secret" },
  ]);
  const panel = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-panel.js"), "utf8");
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(panel, /type="password" data-setup-profile-key/);
  assert.match(cards, /type="password" data-setup-silo-profile-key/);
  assert.match(cards, /remoteAccountId: person\.remoteAccountId, profileApiKey/);
});

test("the Silo link result says which libraries are selected, what is missing and which key is left in Silo", () => {
  const ok = { writeback: { configured: true }, keyCreated: true, librariesSelected: 3 };
  assert.deepEqual([siloLinkResult("anna", ok).tone, siloLinkResult("anna", ok).text], ["success", "Silo linked. All 3 libraries they can see are selected. To change that, click Open under Options for anna, then go to Settings → Media servers."]);
  assert.match(siloLinkResult("anna", { ...ok, librariesSelected: null }).text, /Their library choice was kept\./);
  assert.equal(siloLinkResult("anna", { ...ok, librariesSelected: 0 }).tone, "warning");
  const manual = { ...ok, writeback: { configured: false, reason: "manual" } };
  assert.match(siloLinkResult("anna", manual).text, /has a PIN/);
  assert.match(siloLinkResult("anna", { ...manual, keyCreated: false }).text, /paste a Full access key/);
  const leftover = siloLinkResult("anna", { ...ok, keyWarning: 'Plekt could not delete the key "K".' });
  assert.deepEqual([leftover.tone, leftover.text.endsWith('Plekt could not delete the key "K".')], ["warning", true]);
});

test("a link overridden by the user's own connection is explained on the card and can be replaced", () => {
  const failed = describeImport({ status: "failed", providers: { emby: { status: "failed", code: "PERSONAL_CONNECTION" }, jellyfin: { status: "failed", code: "PERSONAL_CONNECTION" } } });
  assert.deepEqual(failed, { tone: "warning", running: false, text: "Emby and Jellyfin not imported: their own Emby and Jellyfin connection overrides the link. Choose Use link to replace it." });
  assert.equal(describeImport({ status: "failed", providers: { emby: { status: "failed", code: "NOT_LINKED" } } }).text, "History import failed for Emby.");
  assert.equal(setupErrorMessage({ code: "PERSONAL_CONNECTION", error: "anna has their own Emby connection; linking replaces it." }), "anna has their own Emby connection; linking replaces it.");
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /<span class="status-dot is-warning">\$\{personal === "other_server" \? "Overridden by their own connection to another server" : "Overridden by their own connection"\}<\/span>/);
  assert.match(cards, /data-setup-use-link="\$\{provider\}">\$\{confirming \? "Replace their connection" : "Use link"\}/);
  assert.match(cards, /has their own \$\{label\} connection; linking replaces it\./);
  assert.match(cards, /replacePersonal: _status\.get\(name\)\?\.personal\?\.\[person\.provider\] === "same_server"/);
  assert.match(cards, /replacePersonal: true/);
});

test("an old NOT_LINKED failure on an overridden link reads as the override, and link notices sit under their row", () => {
  const old = { status: "failed", providers: { emby: { status: "failed", code: "NOT_LINKED" }, jellyfin: { status: "failed", code: "NOT_LINKED" } } };
  assert.equal(describeImport(old, { overridden: ["emby", "jellyfin"] }).text, "Emby and Jellyfin not imported: their own Emby and Jellyfin connection overrides the link. Choose Use link to replace it.");
  const partly = describeImport(old, { overridden: ["emby"] });
  assert.deepEqual([partly.tone, partly.text], ["error", "History import failed for Jellyfin."], "a real failure stays red");
  assert.deepEqual(partly.note, { tone: "warning", text: "Emby not imported: their own Emby connection overrides the link. Choose Use link to replace it." });
  assert.equal(describeImport(old).text, "History import failed for Emby, Jellyfin.");
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /class="message link-row-message"/);
  assert.match(cards, /rowMessage\?\.provider === provider && !rowMessagePlaced \? withRowNote\(row, rowMessage\)/);
  assert.match(cards, /Click Replace their connection to confirm\.`, "warning", provider\)/);
  assert.match(cards, /`\$\{label\} linked\.\$\{replaced\}\$\{imported\} New \$\{label\} plays go to \$\{name\}\.`, silo\?\.tone \|\| "success", provider\)/);
  assert.match(cards, /unlinked\.\$\{plexNote\}\$\{keyNote\}[^`]*`, body\.keyWarning \? "warning" : "success", provider\)/);
  assert.match(cards, /document\.addEventListener\("click", cancelUseConfirm, true\)/);
  // The card notice lives inside the Links box, not after it.
  assert.match(cards, /<\/div>\s*<p class="message" role="status" aria-live="polite" data-tone="\$\{cardMessage\?\.tone \|\| "muted"\}" data-setup-card-status>[^\n]*\n\s*<\/div>/);
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/styles.css"), "utf8");
  assert.match(styles, /\.link-row-message \{\s*grid-column: 1 \/ -1;/);
});

test("a finished import with an overridden provider is a success line plus a separate amber note", () => {
  // manageduser after Use link on Emby: Emby finished, Jellyfin's older run failed because their own connection overrides it.
  const summary = { status: "complete", providers: { emby: { status: "complete", imported: 0, skipped: 10, failed: 0 }, jellyfin: { status: "failed", imported: 0, skipped: 0, failed: 0, code: "NOT_LINKED" } } };
  const line = describeImport(summary, { overridden: ["jellyfin"] });
  assert.deepEqual(line, {
    tone: "success",
    running: false,
    text: "History import finished: 0 imported, 10 skipped (partial plays or already recorded)",
    note: { tone: "warning", text: "Jellyfin not imported: their own Jellyfin connection overrides the link. Choose Use link to replace it." },
  });
  const withRealFailure = describeImport({ status: "complete", providers: { emby: { status: "complete", imported: 2 }, plex: { status: "failed", code: "IMPORT_FAILED" }, jellyfin: { status: "failed", code: "PERSONAL_CONNECTION" } } });
  assert.equal(withRealFailure.tone, "error");
  assert.equal(withRealFailure.text, "History import finished: 2 imported, 0 skipped (partial plays or already recorded). Plex could not be imported.");
  assert.equal(withRealFailure.note.tone, "warning");
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /importLine\.note \? `<span class="message" data-tone="\$\{importLine\.note\.tone\}">/);
  assert.match(cards, /_messages\.get\(name\)\.untilImportDone = true/);
  assert.match(cards, /message\.untilImportDone && status && !status\.importRunning && status\.historyImport\?\.status !== "running"/);
});

test("each Links row shows the server it points to, or Unknown server", () => {
  const addresses = { emby: { serverId: "emby-1", address: "emby.example.com" }, jellyfin: { serverId: "", address: "jf.lan:8096" }, plex: { serverId: "plex-1", address: "Home Plex" } };
  assert.equal(linkServerLabel("emby", { serverId: "emby-1" }, addresses), "emby.example.com");
  assert.equal(linkServerLabel("emby", { serverId: "old-server" }, addresses), "Unknown server", "a link for a server that is no longer connected");
  assert.equal(linkServerLabel("jellyfin", { serverId: "jf-anything" }, addresses), "jf.lan:8096", "no saved server ID: the connected server");
  assert.equal(linkServerLabel("plex", null, addresses), "Home Plex", "a Not linked row shows the server it would link to");
  assert.equal(linkServerLabel("emby", null, {}), "");
  assert.equal(linkServerLabel("plex", { serverId: "plex-1" }, {}), "Unknown server");
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /withServerLine\(html, linkServerLabel\(provider, byProvider\(provider\), _serverAddresses\)\)/);
  assert.match(cards, /`<span class="link-server">\$\{escapeHtml\(label\)\}<\/span>`/);
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/styles.css"), "utf8");
  assert.match(styles, /\.link-server \{\s*display: block;[\s\S]*?overflow-wrap: anywhere;/);
});

test("user card headings show media server icons in a fixed column and order, with safe labels", async () => {
  const { serverIcons } = await import("../public/modules/user-setup-logic.js");
  assert.deepEqual(serverIcons([
    { provider: "silo", account: "Main", address: "silo.example.com:8090" },
    { provider: "jellyfin", account: "lasikieload", address: "jf.example.com:8920" },
    { provider: "emby", account: "LasikieLoad", address: "emby.example.com" },
    { provider: "plex", account: "", address: "Home Plex" },
    { provider: "trakt", account: "x" },
  ]), [
    { provider: "plex", label: "Plex on Home Plex" },
    { provider: "emby", label: "Emby: LasikieLoad on emby.example.com" },
    { provider: "jellyfin", label: "Jellyfin: lasikieload on jf.example.com:8920" },
    { provider: "silo", label: "Silo: Main on silo.example.com:8090" },
  ]);
  assert.deepEqual(serverIcons(undefined), []);
  const cards = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/user-setup-cards.js"), "utf8");
  assert.match(cards, /role="img" aria-label="\$\{escapeAttribute\(icon\.label\)\}" title="\$\{escapeAttribute\(icon\.label\)\}">\$\{platformIconMarkup\(icon\.provider, "user-card-server-icon"\)\}/);
  assert.match(cards, /card\.hasAttribute\("data-install-admin"\) \? _adminServers/);
  const users = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/modules/settings-users.js"), "utf8");
  // Order: name, icons, role, access, state, uptime (rightmost).
  assert.match(users, /<span class="sync-heading-title user-card-name">[^\n]*\n\s*<span class="user-card-servers" data-user-card-servers><\/span>\n\s*<span class="user-card-meta user-card-role">[^\n]*\n\s*<span class="user-card-meta user-card-access">[^\n]*\n\s*<span class="user-card-state">[^\n]*\n\s*<span class="user-card-meta user-card-detail">/);
  const styles = fs.readFileSync(path.resolve(import.meta.dirname, "..", "public/styles.css"), "utf8");
  assert.match(styles, /grid-template-columns: minmax\(min-content, 1fr\) 6\.45rem minmax\(0, 1fr\) 6\.75rem 6\.25rem 5\.75rem 8\.5rem;/, "icons centred in the free space, fixed columns after; the name keeps its longest word");
  assert.match(styles, /\.user-card-servers \{\s*display: flex;\s*align-items: center;\s*justify-content: center;\s*gap: 0\.75rem;/, "icons centred with a clear gap");
  assert.match(styles, /\.user-card-server \{[^}]*width: 1\.05rem;/, "fixed icon slots");
  assert.match(cards, /SERVER_ICON_ORDER\.map\(\(provider\) => \{[\s\S]*?class="user-card-server is-empty" data-server="\$\{provider\}" aria-hidden="true"/, "empty slots are kept so a server sits in the same place on every card");
  assert.match(styles, /\.user-card-state \{\s*flex: 0 0 auto;\s*justify-content: flex-end;\s*order: 2;/, "phones: state stays on the first row");
  assert.doesNotMatch(styles.match(/\.user-card-server \{[^}]*\}/)[0], /background|border|radius/, "no pill");
});
