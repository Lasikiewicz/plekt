import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-conflicting-own-ids-");

const { db } = await import("../server/src/db.js");
const { __resetJellyfinSeriesCache, findJellyfinItems } = await import("../server/src/utils/jellyfinClient.js");
const { __resetEmbySeriesCache, findEmbyItems } = await import("../server/src/utils/embyClient.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");
const { listConflictingOwnIds } = await import("../server/src/utils/conflictingOwnIds.js");
const { createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
const { describeTitleCauses, causesOf } = await import("../server/src/utils/syncWizardUnresolved.js");
test.after(() => db.close());

const response = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const library = [
  { Id: "moana", Name: "Moana", ProductionYear: 2016, ProviderIds: { Imdb: "tt3521164", Tmdb: "277834" } },
  { Id: "moana2", Name: "Moana", ProductionYear: 2024, ProviderIds: { Imdb: "tt13622776", Tmdb: "1241982" } },
];
function stub() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const params = new URL(String(input)).searchParams;
    const anyId = params.get("AnyProviderIdEquals");
    if (anyId) {
      const [provider, value] = anyId.split(".");
      const key = provider.charAt(0).toUpperCase() + provider.slice(1);
      return response({ Items: library.filter((item) => item.ProviderIds[key] === value) });
    }
    return response({ Items: [] });
  };
  return () => { globalThis.fetch = originalFetch; };
}

for (const [name, find, reset, config] of [
  ["Jellyfin", findJellyfinItems, __resetJellyfinSeriesCache, { connectionId: "jf1", baseUrl: "http://127.0.0.1:8096", apiKey: "key", userId: "user" }],
  ["Emby", findEmbyItems, __resetEmbySeriesCache, { connectionId: "em1", baseUrl: "http://127.0.0.1:8097", apiKey: "key", userId: "user" }],
]) {
  test(`${name}: a blocked own-ids lookup is recorded, a later clean lookup removes it, the preview lists it without writes`, async () => {
    resetOutboundGovernor();
    const restore = stub();
    const run = async (ids) => { reset(); return find(config, { type: "movie", title: "Moana", ids }); };
    try {
      assert.deepEqual(await run({ imdb: "tt3521164", tmdb: "1241982" }), []);
      const recorded = (await listConflictingOwnIds()).filter((entry) => entry.connectionId === config.connectionId);
      assert.equal(recorded.length, 1);
      assert.deepEqual([recorded[0].title, recorded[0].imdb, recorded[0].tmdb, recorded[0].kind], ["Moana", "tt3521164", "1241982", "provider_id_lookup"]);
      const firstSeen = recorded[0].lastSeenAt;

      // Refreshed, not duplicated.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await run({ imdb: "tt3521164", tmdb: "1241982" });
      const again = (await listConflictingOwnIds()).filter((entry) => entry.connectionId === config.connectionId);
      assert.equal(again.length, 1);
      assert.ok(again[0].lastSeenAt > firstSeen);

      // The preview lists it, never as an action.
      const handlers = createPullInHandlers();
      const preview = await handlers.buildPreview({ run: { id: "r1" }, inventories: [], snapshot: { tenantId: "t", playstate: [], history: [], progress: [], queryCount: 0 }, excluded: [] });
      assert.deepEqual(preview.actions, []);
      assert.equal(preview.summary.imports + preview.summary.reviewsToQueue, 0);
      const item = preview.summary.unresolved.find((entry) => entry.connectionId === config.connectionId);
      assert.deepEqual([item.reason, item.title, item.ids], ["conflicting_own_ids", "Moana", "IMDb tt3521164, TMDB 1241982"]);
      assert.ok(preview.summary.unresolvedByReason.conflicting_own_ids >= 1);
      assert.ok(preview.summary.unresolvedByServer[config.connectionId].conflicting_own_ids === 1);
      const title = preview.summary.unresolvedTitles.find((entry) => entry.servers.includes(config.connectionId));
      assert.deepEqual(title.causes, ["conflicting_own_ids"]);
      assert.match(title.reason, /IMDb and TMDB ids point to different films on this server/);

      // A later lookup for the same key that no longer conflicts removes the entry.
      // (the library now agrees with the request: the first film carries both ids, the second film is gone)
      const saved = library.splice(0, library.length, { ...library[0], ProviderIds: { Imdb: "tt3521164", Tmdb: "1241982" } });
      try { await run({ imdb: "tt3521164", tmdb: "1241982" }); } finally { library.splice(0, library.length, ...saved); }
      assert.equal((await listConflictingOwnIds()).filter((entry) => entry.connectionId === config.connectionId).length, 0);
    } finally {
      restore();
    }
  });
}

test("the cause is worded in plain words", () => {
  assert.deepEqual(causesOf({ reason: "conflicting_own_ids" }), ["conflicting_own_ids"]);
  assert.match(describeTitleCauses(["conflicting_own_ids"], { title: "Moana" }).reason, /different films/);
});
