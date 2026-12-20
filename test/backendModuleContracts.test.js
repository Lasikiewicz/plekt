import assert from "node:assert/strict";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-backend-contracts-");
const { migrations } = await import("../server/src/schemaMigrations.js");
const { db } = await import("../server/src/db.js");

test("a fresh database applies the complete migration sequence once in historical order", () => {
  const ids = migrations.map(({ id }) => id);
  assert.deepEqual(ids.slice(0, 81), Array.from({ length: 81 }, (_, index) => index + 1));
  assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b));
  assert.deepEqual(db.prepare("SELECT id FROM schema_migrations ORDER BY id").all().map(row => row.id), ids);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("existing sync imports resolve to the same handlers as the route modules", async () => {
  const sync = await import("../server/src/routes/sync.js");
  for (const name of ["syncActivity", "syncRetries", "forceSync", "manualWatches", "progressSync", "sessionSync"]) {
    const routes = await import("../server/src/routes/" + name + ".js");
    for (const [key, handler] of Object.entries(routes)) {
      if (key.startsWith("handle")) assert.equal(sync[key], handler, key);
    }
  }
});

test("stored Now Playing preferences retain defaults, explicit false and count bounds", async () => {
  const { normalizeNowPlayingSection } = await import("../server/src/utils/configStore.js");
  assert.deepEqual(normalizeNowPlayingSection(), { allowPartWatched: true, allowUpNext: true, itemCount: 3 });
  const preferences = normalizeNowPlayingSection({ allowPartWatched: false, itemCount: 0 });
  assert.deepEqual(preferences, { allowPartWatched: false, allowUpNext: true, itemCount: 1 });
  assert.deepEqual(normalizeNowPlayingSection(JSON.parse(JSON.stringify(preferences))), preferences);
  assert.equal(normalizeNowPlayingSection({ itemCount: 100 }).itemCount, 3);
});
