import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-jellyfin-progress-newer-view-test-");

const { setJellyfinProgress } = await import("../server/src/utils/jellyfinClient.js");
const { db } = await import("../server/src/db.js");

test.after(() => db.close());

const config = { baseUrl: "https://jellyfin.example.test", apiKey: "jellyfin-token", userId: "user-1" };

test("Jellyfin does not replace a newer completed view with a propagated resume position", async (t) => {
  const writes = [];
  let viewedAt = "2026-08-23T11:00:00.000Z";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/Users/user-1/Items") {
      return new Response(JSON.stringify({ Items: [{ Id: "movie-1", Name: "Example", ProviderIds: { Tmdb: "123" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/Users/user-1/Items/movie-1") {
      return new Response(JSON.stringify({ UserData: { Played: true, LastPlayedDate: viewedAt } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/Users/user-1/Items/movie-1/UserData" && options.method === "POST") {
      writes.push("progress");
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected Jellyfin request: ${options.method || "GET"} ${url}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await setJellyfinProgress(config, {
    title: "Example",
    type: "movie",
    ids: { tmdb: "123" },
    isValid: true,
    positionMs: 1_805_676,
    progress: 65,
    updatedAt: Date.parse("2026-08-23T10:15:30.000Z"),
  }, { protectNewerView: true });

  assert.equal(result.status, "skipped");
  assert.deepEqual(writes, []);

  viewedAt = "2026-08-23T09:00:00.000Z";
  const olderViewResult = await setJellyfinProgress(config, {
    title: "Example", type: "movie", ids: { tmdb: "123" }, isValid: true,
    positionMs: 1_805_676, progress: 65,
    updatedAt: Date.parse("2026-08-23T10:15:30.000Z"),
  }, { protectNewerView: true });
  assert.equal(olderViewResult.status, "fulfilled");
  assert.deepEqual(olderViewResult.itemIds, ["movie-1"]);
  assert.deepEqual(writes, ["progress"]);
});
