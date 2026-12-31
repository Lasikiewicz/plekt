// A server entered by hand (address and key, no linked account): what its settings window saves has to take effect.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-manual-server-settings-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);

const { db } = await import("../server/src/db.js");
const { loadMediaConfig, publicMediaConfig, saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { getConnectionConfig, isConnectionSeerrIncluded } = await import("../server/src/utils/connectionConfig.js");
const { getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { canReceiveState, canSendState } = await import("../server/src/utils/syncRoles.js");
const { plexHistoricalSyncAllowed } = await import("../server/src/utils/watchSyncPolicy.js");

const ID = "legacy:plex";
const save = (entry) => saveMediaConfig({ connections: { [ID]: { provider: "plex", ...entry } } });
const receives = (config) => [canReceiveState(config, ID, "watched"), canReceiveState(config, "plex", "watched")];
const shown = async () => publicMediaConfig(await loadMediaConfig({ resolveConnections: false })).connections[ID];
// Writes the stored settings directly, as an earlier version left them.
function rewriteStored(change) {
  const row = db.prepare("SELECT id, data FROM settings WHERE data LIKE '%plex.test%'").get();
  const data = JSON.parse(row.data);
  change(data);
  db.prepare("UPDATE settings SET data = ?, updated_at = updated_at + 1 WHERE id = ?").run(JSON.stringify(data), row.id);
}

test.beforeEach(async () => {
  db.prepare("DELETE FROM settings").run();
  await saveMediaConfig({ plex: { baseUrl: "http://plex.test", token: "t", authMode: "manual" } });
});

test("the saved choices reach the running config and the login stays", async () => {
  let config = await loadMediaConfig();
  assert.equal(isConnectionSeerrIncluded(config, ID), true);
  assert.deepEqual(receives(config), [true, true]);

  await save({ seerrInclude: false, sync: { preset: "source_only" }, historicalWatchedSync: false });
  config = await loadMediaConfig();
  assert.equal(isConnectionSeerrIncluded(config, ID), false);
  assert.deepEqual(receives(config), [false, false]);
  assert.equal(canSendState(config, "plex", "watched"), true);
  assert.equal(plexHistoricalSyncAllowed({ config }), false);
  assert.equal(getConnectionConfig(config, ID).token, "t");
  assert.equal((await shown()).sync.preset, "source_only");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE data LIKE '%manualServerSettings%'").get().n, 0);

  await save({ sync: { preset: "bidirectional" } });
  assert.deepEqual(receives(await loadMediaConfig()), [true, true], "and it can be set back");
  assert.equal((await shown()).sync.preset, "bidirectional");
});

test("a direction saved by an earlier version applies", async () => {
  await save({ seerrInclude: true });
  rewriteStored((data) => { data.connections[ID].sync = { preset: "source_only" }; });
  assert.deepEqual(receives(await loadMediaConfig()), [false, false]);
  assert.equal((await shown()).sync.preset, "source_only");
});

test("two-way that nobody chose does not undo a direction set on the provider", async () => {
  await saveMediaConfig({ plex: { sync: { preset: "source_only" } } });
  await save({ seerrInclude: false });
  assert.equal(JSON.parse(db.prepare("SELECT data FROM settings WHERE data LIKE '%plex.test%'").get().data).connections[ID].sync.preset, "bidirectional");
  assert.deepEqual(receives(await loadMediaConfig()), [false, false]);
  assert.equal((await shown()).sync.preset, "source_only");
});

test("a direction saved on the provider later is the one in use", async () => {
  await save({ sync: { preset: "source_only" } });
  await saveMediaConfig({ plex: { sync: { preset: "bidirectional" } } });
  assert.deepEqual(receives(await loadMediaConfig()), [true, true]);
});

test("after an account is linked, its own direction counts, also over one left on the provider", async (t) => {
  await save({ sync: { preset: "source_only" } });
  await saveMediaConfig({ plex: { authMode: "account" } });
  const { id } = saveMediaConnection({
    provider: "plex", baseUrl: "http://plex.test", serverId: "s", serverName: "Plex", authDeviceId: getOrCreatePlexAuthDevice({ deviceName: "Plekt" }).id,
    remoteUserId: "1", remoteUsername: "owner", authKind: "plex_legacy", credential: "t", serverCredential: "t", isPrimary: true,
  });
  t.after(() => db.prepare("DELETE FROM media_connections").run());
  const both = (config) => [canReceiveState(config, id, "watched"), canReceiveState(config, "plex", "watched")];
  assert.deepEqual(both(await loadMediaConfig()), [false, false], "the direction in use goes along with the server");
  await saveMediaConfig({ connections: { [id]: { sync: { preset: "bidirectional" } } } });
  const config = await loadMediaConfig();
  assert.equal(config.plex.sync.preset, "source_only", "the old direction is still on the provider");
  assert.deepEqual(both(config), [true, true]);
  await saveMediaConfig({ connections: { [id]: { sync: { preset: "monitor" } } } });
  assert.deepEqual(both(await loadMediaConfig()), [false, false]);
});
