import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { makeTempDataDir } from "./helpers.js";

// Item 80: guided setup must not turn Plex watchlist sync back on after it was saved as off.
makeTempDataDir("plekt-setup-watchlist-choice-");

const { db } = await import("../server/src/db.js");
const { loadMediaConfig, publicMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { completeOnboarding, restartOnboarding, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { saveSetupWatchlistChoice, setupWatchlistChecked } = await import("../public/modules/onboarding-watchlist.js");

test.after(() => db.close());
test.beforeEach(() => db.prepare("DELETE FROM settings").run());

const publicConfig = async () => publicMediaConfig(await loadMediaConfig());
// What POST /api/config does, as far as this setting goes.
const api = async (_path, { body }) => { await saveMediaConfig(JSON.parse(body)); return { config: await publicConfig() }; };
const pressContinue = async () => { await saveSetupWatchlistChoice({ config: await publicConfig(), plexConnected: true, api }); return (await publicConfig()).watchlistSync; };

test("a new install starts ticked and Continue turns it on", async () => {
  saveOnboardingState({ accountClaimed: true, runState: "in_progress" });
  const config = await publicConfig();
  assert.equal(config.watchlistSync.enabled, false);
  assert.equal(config.watchlistSync.chosen, false);
  assert.equal(setupWatchlistChecked(config), true);
  assert.equal((await pressContinue()).enabled, true);
});

test("saved as off, then Continue: still off, also after a reload and when setup is run again", async () => {
  saveOnboardingState({ accountClaimed: true, runState: "in_progress" });
  await saveMediaConfig({ watchlistSync: { enabled: false } });
  assert.equal(setupWatchlistChecked(await publicConfig()), false);
  assert.equal((await pressContinue()).enabled, false);
  await saveMediaConfig({ tuning: { watchImportMode: "review" } });
  completeOnboarding();
  restartOnboarding();
  assert.equal((await pressContinue()).enabled, false);
});

test("turned on and later off counts as a choice", async () => {
  await saveMediaConfig({ watchlistSync: { enabled: true } });
  await saveMediaConfig({ watchlistSync: { enabled: false } });
  assert.equal((await pressContinue()).enabled, false);
});

test("upgrade of a finished setup keeps its value, on or off, also when setup is run again", async () => {
  for (const enabled of [false, true]) {
    db.prepare("DELETE FROM settings").run();
    // The stored shape before the choice was recorded.
    db.prepare("INSERT INTO settings (id, data, updated_at) VALUES ('mediaConfig', ?, 1)").run(JSON.stringify({ watchlistSync: { enabled } }));
    completeOnboarding();
    assert.equal((await publicConfig()).watchlistSync.chosen, true);
    assert.equal((await pressContinue()).enabled, enabled);
    restartOnboarding();
    assert.equal((await pressContinue()).enabled, enabled);
  }
});

test("sending a whole config back does not count as a choice", async () => {
  const config = await publicConfig();
  await saveMediaConfig({ watchlistSync: config.watchlistSync });
  assert.equal((await publicConfig()).watchlistSync.chosen, false);
});

test("a failed save is reported, and nothing is saved without Plex", async () => {
  const config = await publicConfig();
  await assert.rejects(saveSetupWatchlistChoice({ config, plexConnected: true, api: async () => { throw new Error("Server said no"); } }), /watchlist sync could not be saved: Server said no/);
  assert.equal(await saveSetupWatchlistChoice({ config, plexConnected: false, api: async () => assert.fail("must not save") }), null);
});

test("the wizard and its Plex card use the shared choice", () => {
  const wizard = fs.readFileSync(new URL("../public/modules/onboarding.js", import.meta.url), "utf8");
  const editor = fs.readFileSync(new URL("../public/modules/settings-servers.js", import.meta.url), "utf8");
  const save = wizard.slice(wizard.indexOf("async function savePendingWatchlistChoice"), wizard.indexOf("function seasonSourcePending"));
  assert.match(save, /await saveSetupWatchlistChoice\(/);
  assert.doesNotMatch(save, /catch/, "the error reaches the page");
  assert.match(editor, /data-editor-watchlist \$\{\(onboarding \? setupWatchlistChecked\(config\) : config\.watchlistSync\?\.enabled\)/);
});
