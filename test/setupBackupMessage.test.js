import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

// Item 85: the wizard hides the sign-in panel's message line, so the reason must be shown on the step itself.
document.documentElement = { classList: { contains: () => false } };
const { createOnboardingBackups } = await import("../public/modules/onboarding-backups.js");
const { elements } = await import("../public/modules/state.js");

for (const [ticked, reason] of [["enabled", /at least 12 characters before enabling scheduled backups/], ["remoteEnabled", /before enabling scheduled remote backups/]]) {
  test(`${ticked} without a passphrase shows why on the step, opens the card and saves nothing`, async () => {
    const shown = [], hidden = [], requests = [], opened = [];
    let focused = false;
    const box = { classList: { toggle: (_name, on) => { box.red = on; } }, closest: () => ({ setAttribute: (name) => opened.push(name) }), querySelector: () => ({ focus() { focused = true; } }) };
    elements.setupPageRoot = { querySelector: (selector) => (selector === ".setup-backup-security" ? box : selector.includes(`"${ticked}"`) ? { checked: true, value: "" } : { checked: false, value: "" }) };
    const ui = createOnboardingBackups({
      getBackupData: () => ({ watch: { destinations: [{ enabled: true }] } }), currentStep: () => "backup",
      api: async (...args) => requests.push(args), setMessage: (text) => hidden.push(text), showStepError: (text) => shown.push(text), loadBackupSetupData: async () => {},
    });
    assert.equal(await ui.saveBackupSetup(), false);
    assert.match(shown[0], reason);
    assert.deepEqual([box.red, opened, focused, requests, hidden], [true, ["open"], true, [], []]);
  });
}
