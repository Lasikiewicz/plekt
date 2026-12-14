import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= { addEventListener() {}, location: { origin: "http://localhost:5055", pathname: "/" } };
globalThis.document = { addEventListener() {}, querySelector: () => null };
makeTempDataDir("plekt-up-next-diagnostics-");
const { buildUpNextSyncStatusSummary } = await import("../server/src/utils/upNextAutoSync.js");
const { upNextSyncButtonState } = await import("../public/modules/up-next-shared.js");

test("latest provider outcomes retain bounded public diagnostics without provider IDs or URLs", () => {
  const status = buildUpNextSyncStatusSummary({
    at: 1000,
    providers: ["emby"],
    summary: {
      ok: true,
      pushedProviders: ["emby"],
      providerRails: [{ provider: "emby", results: [
        { title: "Landman", status: "skipped", reason: "Target already watched", provider_item_id: "private-id" },
        { title: "Example", status: "failed", reason: "Request to https://example.test/path?token=secret failed" },
      ] }],
    },
  });
  assert.deepEqual(status.railOutcomes, [
    { provider: "emby", title: "Landman", status: "skipped", reason: "Target already watched" },
    { provider: "emby", title: "Example", status: "failed", reason: "Request to [server] failed" },
  ]);
  assert.doesNotMatch(JSON.stringify(status), /private-id|secret/);
  const button = upNextSyncButtonState({ signedIn: true, syncEnabled: true, now: 2000, syncStatus: status });
  assert.match(button.title, /Emby · Landman · Skipped: Target already watched/);
  assert.match(button.title, /Emby · Example · Failed: Request to \[server\] failed/);
});
