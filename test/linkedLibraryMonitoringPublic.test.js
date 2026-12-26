import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

setTestEnv({
  PLEKT_CREDENTIAL_KEY: "67".repeat(32),
  ADMIN_PASSWORD: "admin-test-password-123",
});
makeTempDataDir("plekt-linked-library-public-");

const { monitoringConnectionsWithRows } = await import("../server/src/utils/connectionConfig.js");
const { publicLibraryMonitoringConfig } = await import("../server/src/utils/librarySelection.js");

const LINKED = "linked:emby:emby-server-1";
const adminChoice = { serverId: "emby-server-1", serverName: "Home Emby", revision: 3, selectedIds: ["3", "841"], selectedLibraries: [], updatedAt: 1 };

// Regression (18 December 2026): the browser config showed an admin-linked Emby or
// Jellyfin server as not connected, so its Libraries panel stayed blank and a linked
// user could never save their own choice.
test("an admin-linked connection shows as connected with the inherited choice in the browser config", () => {
  const stored = { [LINKED]: { connectionId: LINKED, provider: "emby", serverId: "emby-server-1" } };
  const runtime = { connections: { [LINKED]: { ...stored[LINKED], linkedViaAdmin: true, status: "connected", adminLibraryMonitoring: adminChoice } } };
  const connections = monitoringConnectionsWithRows(stored, [], runtime);
  const entry = publicLibraryMonitoringConfig({ connections }).connections[LINKED];
  assert.equal(entry.connected, true);
  assert.equal(entry.inheritedFromAdmin, true);
  assert.deepEqual(entry.selectedIds, ["3", "841"]);
  assert.equal(entry.revision, 0, "a save sends back the user's own revision");
  assert.ok(!JSON.stringify(entry).includes("linked-via-admin"), "the connected placeholder never reaches the browser");
});

test("a linked user's own saved choice wins over the administrator's", () => {
  const own = { serverId: "emby-server-1", revision: 1, selectedIds: ["3"], selectedLibraries: [], updatedAt: 2 };
  const stored = { [LINKED]: { connectionId: LINKED, provider: "emby", serverId: "emby-server-1", linkedViaAdmin: true, libraryMonitoring: own } };
  const entry = publicLibraryMonitoringConfig({ connections: monitoringConnectionsWithRows(stored, [], { connections: stored }) }).connections[LINKED];
  assert.equal(entry.connected, true);
  assert.equal(entry.inheritedFromAdmin, false);
  assert.deepEqual(entry.selectedIds, ["3"]);
  assert.equal(entry.revision, 1);
});

test("a disabled linked entry stays disconnected", () => {
  const stored = { [LINKED]: { connectionId: LINKED, provider: "emby", serverId: "emby-server-1", linkedViaAdmin: true, disabled: true } };
  const entry = publicLibraryMonitoringConfig({ connections: monitoringConnectionsWithRows(stored, [], { connections: stored }) }).connections[LINKED];
  assert.equal(entry.connected, false);
});
