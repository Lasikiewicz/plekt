import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findTargetTelemetry, isTargetSynced } from "../server/src/utils/syncHistoryTelemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("Bug 1 (C-2): findTargetTelemetry does not let first connection's success satisfy second connection in legacy target lines", () => {
  const telemetry = [
    "Origin: manual",
    "Action: Marked Unwatched",
    "Media: Example Film",
    "Dispatch status: partial",
    "Details: One target failed.",
    "Target jellyfin [jf-a] status: success",
    "Target jellyfin [jf-b] status: error - HTTP 503",
  ].join("\n");

  const jfA = findTargetTelemetry(telemetry, "jellyfin", { connectionId: "jf-a" });
  const jfB = findTargetTelemetry(telemetry, "jellyfin", { connectionId: "jf-b" });
  const jfC = findTargetTelemetry(telemetry, "jellyfin", { connectionId: "jf-c" });

  assert.equal(jfA?.status, "success");
  assert.equal(jfB?.status, "error");
  assert.equal(jfC, null);
  assert.equal(isTargetSynced(telemetry, "jellyfin", { connectionId: "jf-a" }), true);
  assert.equal(isTargetSynced(telemetry, "jellyfin", { connectionId: "jf-b" }), false);
});

test("Bug 1 (C-2): watchStateTransitions includes connectionId in target telemetry lines", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "server/src/utils/watchStateTransitions.js"),
    "utf8",
  );
  // Both watched and unwatched telemetry builders must include connectionId in Target lines.
  const bareTargetLineMatches = source.match(/`Target \$\{state\.target\} status:/g) || [];
  assert.equal(
    bareTargetLineMatches.length,
    0,
    "watchStateTransitions.js should not write Target lines without connectionId",
  );
});

test("Bug 2 (D-1): buildEmbyWatchedItemsUrl requests UserDataLastPlayedDate in Fields", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "server/src/utils/embyClient.js"),
    "utf8",
  );
  const fnMatch = source.match(/function buildEmbyWatchedItemsUrl[\s\S]*?return url;\s*\}/);
  assert.ok(fnMatch, "buildEmbyWatchedItemsUrl should exist in embyClient.js");
  assert.match(
    fnMatch[0],
    /Fields["'],\s*["'][^"']*UserDataLastPlayedDate/,
    "buildEmbyWatchedItemsUrl must include UserDataLastPlayedDate in Fields",
  );
});

test("Bug 3 (B-1): checkSingleEmbyConnectionUnwatched checks all returned matching items, not just items[0]", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "server/src/utils/unwatchedStatusPoll.js"),
    "utf8",
  );
  const fnMatch = source.match(/async function checkSingleEmbyConnectionUnwatched[\s\S]*?\n\}/);
  assert.ok(fnMatch, "checkSingleEmbyConnectionUnwatched should exist in unwatchedStatusPoll.js");
  assert.equal(
    /const item = items\?\.\[0\];/.test(fnMatch[0]),
    false,
    "checkSingleEmbyConnectionUnwatched must not inspect only items[0]",
  );
  assert.match(
    fnMatch[0],
    /items\.filter\(\(item\)\s*=>\s*isEmbyLikePlayed\(item\)\)/,
    "checkSingleEmbyConnectionUnwatched should check all returned items for played state",
  );
});
