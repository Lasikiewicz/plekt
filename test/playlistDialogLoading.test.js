import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";
import { state } from "../public/modules/state.js";
import { initPlaylists, openPlaylistDialog } from "../public/modules/playlists.js";

// Use the same versioned registry instance as the production caller.
const caller = new URL("../public/modules/playlists.js", import.meta.url);
const registry = fs.readFileSync(caller, "utf8").match(/from "(.+route-modules\.js[^"]*)"/)[1];
const { registerRouteModuleInitializer, isRouteModuleLoaded } = await import(new URL(registry, caller));

test("a failed playlist dialog can retry and only the latest click opens it", async () => {
  let attempts = 0;
  let opens = 0;
  const messages = [];
  initPlaylists({
    setMessage: (...args) => messages.push(args),
    dialogFrame: () => {
      opens += 1;
      return { isConnected: true, querySelector: () => null, addEventListener() {} };
    },
  });
  registerRouteModuleInitializer("playlist-rule-editor", () => {
    if (++attempts === 1) throw new Error("Simulated load failure");
  });
  await openPlaylistDialog();
  assert.equal(isRouteModuleLoaded("playlist-rule-editor"), false);
  assert.equal(opens, 0);
  assert.deepEqual(messages, [["Could not load the playlist dialog. Please try again.", "error"]]);
  await Promise.all([openPlaylistDialog(), openPlaylistDialog()]);
  assert.equal(attempts, 2);
  assert.equal(opens, 1);

  for (const change of [
    () => { window.location.href = "/settings"; },
    () => { state.token = "different-session"; },
    () => { state.currentUser = { uid: "another-user" }; },
  ]) {
    const pending = openPlaylistDialog();
    change();
    await pending;
    assert.equal(opens, 1);
  }
});
