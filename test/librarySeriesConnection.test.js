import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-library-series-connection-");
const { withLibrarySeriesIds } = await import("../server/src/utils/libraryForceSync.js");
const { resetSeriesIdentityCache } = await import("../server/src/utils/seriesIdentity.js");

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });

for (const provider of ["emby", "jellyfin"]) {
  test(`${provider}: a series id shared by two servers is looked up on the server the watch came from`, async () => {
    resetSeriesIdentityCache();
    globalThis.fetch = async (url) => Response.json({
      Id: "77", ProviderIds: new URL(url).hostname === "first.example" ? { Tvdb: "111" } : { Tvdb: "222" },
    });
    const conn = (id, host) => ({ connectionId: id, provider, serverId: `srv-${id}`, baseUrl: `http://${host}`, userId: "u", apiKey: "k", configured: true, status: "connected" });
    const first = conn("a", "first.example"), second = conn("b", "second.example");
    const config = { [provider]: first, connections: { a: first, b: second } };
    const episode = { type: "episode", source: provider, title: "Show", season: 1, episode: 1, seriesItemId: "77", tvdb: "900" };
    const items = await withLibrarySeriesIds([
      { ...episode, connectionId: "a", serverId: "srv-a" },
      { ...episode, connectionId: "b", serverId: "srv-b" },
      { ...episode, serverId: "srv-b" },
    ], config);
    assert.deepEqual(items.map((item) => item.tvdb), ["111", "222", "222"]);
  });
}
