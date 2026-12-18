import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-setup-destinations-");

const { AUTH } = await import("../server/src/appConfig.js");
const { handleSetupStatus, handleSetupStep } = await import("../server/src/routes/onboarding.js");
const { saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { readInitialSync } = await import("../server/src/utils/initialSyncStore.js");

async function request(handler, { method = "GET", body = {} } = {}) {
  const req = { method, body, cookies: {}, headers: { "x-api-key": AUTH.apiKey }, get(name) { return this.headers[String(name).toLowerCase()] || ""; } };
  let status = 200;
  let payload;
  const res = { status(value) { status = value; return this; }, set() { return this; }, send(value) { payload = JSON.parse(value); return this; } };
  await handler(req, res);
  return { status, payload };
}

// What the wizard's "Connect Plex account" and Jellyfin sign-in save: a row in
// media_connections with the credential in the vault, and no token in mediaConfig.
function connectByAccount() {
  const plex = saveMediaConnection({
    provider: "plex", baseUrl: "http://127.0.0.1:32400", serverId: "plex-srv", serverName: "Home Plex",
    authDeviceId: getOrCreatePlexAuthDevice().id, remoteUserId: "1", remoteUsername: "owner",
    authKind: "plex_legacy", credential: "plex-token", serverOwned: true,
  });
  const jellyfin = saveMediaConnection({
    provider: "jellyfin", baseUrl: "http://127.0.0.1:8096", serverId: "jf-srv", serverName: "Home Jellyfin",
    authDeviceId: getOrCreateAuthDevice("jellyfin").id, remoteUserId: "abc", remoteUsername: "owner",
    authKind: "jellyfin_user", credential: "jellyfin-token",
  });
  for (const connection of [plex, jellyfin]) {
    saveConnectionLibraryMonitoring(connection.id, { selectedIds: ["1"], libraries: [{ id: "1", name: "Films" }], serverId: connection.serverId }, { provider: connection.provider });
  }
  return { plex, jellyfin };
}

test("Import & sync lists account-connected servers and Continue accepts that review", async () => {
  const { plex, jellyfin } = connectByAccount();
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true, currentStep: "imports" });

  const { payload } = await request(handleSetupStatus);
  assert.deepEqual(payload.migrationReview.targets.map((target) => target.connectionId).sort(), [plex.id, jellyfin.id].sort());
  assert.deepEqual(payload.migrationReview.targets.map((target) => target.reason), ["", ""]);

  const armed = await request(handleSetupStep, { method: "POST", body: { startInitialSync: true, revision: payload.migrationReview.revision, excluded: [] } });
  assert.equal(armed.status, 200, armed.payload.error);
  assert.equal(readInitialSync().destinations.length, 2);
  assert.doesNotMatch(JSON.stringify(payload.migrationReview), /plex-token|jellyfin-token/);
});
