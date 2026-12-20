import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";
import { forwardPosterDetailAction } from "../public/modules/poster-menu.js";

const caller = new URL("../public/modules/poster-menu.js", import.meta.url);
const registry = fs.readFileSync(caller, "utf8").match(/from "(.+route-modules\.js[^"]*)"/)[1];
const { registerRouteModuleInitializer, onRouteModuleLoaded } = await import(new URL(registry, caller));

test("a cold poster action reaches the detail listener once and warm clicks use normal delegation", async () => {
  const delivered = [];
  const errors = [];
  let attempts = 0;
  const action = (name) => forwardPosterDetailAction({
    target: {
      closest(selector) {
        // Stop at the first guard in the real handler, before it opens any UI.
        assert.equal(selector, ".poster-overflow-btn");
        delivered.push(name);
        return this;
      },
    },
  }, (message) => errors.push(message));
  registerRouteModuleInitializer("media-detail-events", () => {
    if (++attempts === 1) throw new Error("Load failed");
  });
  const unsubscribe = onRouteModuleLoaded((key, module) => {
    if (key === "media-detail-events") module.attachMediaDetailEvents();
  });
  try {
    await action("failed");
    assert.deepEqual(errors, ["Load failed"]);
    await Promise.all([action("superseded"), action("first")]);
    await action("already handled by document");
    assert.deepEqual(delivered, ["first"]);
    assert.deepEqual(errors, ["Load failed"]);
  } finally {
    unsubscribe();
  }
});
