import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-removal-scan-");
const { db } = await import("../server/src/db.js");
const { fetchWithUpNextRemovalSnapshot } = await import("../server/src/utils/upNextRemovalScan.js");

test("scheduled native callbacks persist separate provider IDs; fallback cannot complete a snapshot", async () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const scope = { accountId: "user", server: "server", librarySelection: ["lib"], endpoint: "/resume" };
  const cases = [
    { provider: "plex", connectionId: "plex-c", item: { ratingKey: "p-1" } },
    { provider: "emby", connectionId: "emby-c", item: { Id: "e-1" } },
    { provider: "jellyfin", connectionId: "jelly-c", item: { Id: "j-1" } },
  ];
  for (const entry of cases) {
    await fetchWithUpNextRemovalSnapshot({
      ...entry,
      scope,
      fetchItems: async (onNativeSnapshot) => {
        onNativeSnapshot({ items: [entry.item], complete: true });
        return [entry.item];
      },
    });
  }
  const rows = db.prepare("SELECT provider, connection_id, status, ids_json FROM up_next_removal_snapshots ORDER BY provider").all();
  assert.deepEqual(rows.map(({ provider, connection_id, status, ids_json }) => [provider, connection_id, status, JSON.parse(ids_json)]), [
    ["emby", "emby-c", "succeeded", ["e-1"]],
    ["jellyfin", "jelly-c", "succeeded", ["j-1"]],
    ["plex", "plex-c", "succeeded", ["p-1"]],
  ]);

  await fetchWithUpNextRemovalSnapshot({
    provider: "emby", connectionId: "emby-c", scope,
    fetchItems: async () => [{ Id: "fallback-only" }],
  });
  const state = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='emby' AND connection_id='emby-c'").get();
  assert.equal(state.status, "failed");
  assert.equal(state.continuity_valid, 0);
  assert.deepEqual(JSON.parse(state.ids_json), ["e-1"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM up_next_provider_items").get().count, 0);
});
