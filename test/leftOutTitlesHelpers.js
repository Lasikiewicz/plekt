// Shared set-up for the left-out title tests: real connection rows, no network.
import { makeTempDataDir } from "./helpers.js";

process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
makeTempDataDir("plekt-left-out-titles-");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { migrationReview } = await import("../server/src/utils/migrationReview.js");

const connection = (provider, id) => ({
  provider, connectionId: id, serverId: `machine-${id}`, serverName: id, baseUrl: `https://${id}.test`, apiKey: "fake", token: "fake", userId: `user-${id}`, profileId: "p",
  configured: true, status: "connected", sync: { preset: "bidirectional" }, ...(provider === "silo" ? { writebackConfigured: true } : {}),
  libraryMonitoring: { selectedIds: ["lib"], selectedLibraries: [{ id: "lib", name: "Films" }], enforced: true },
});

// A new Plex device needs its key pair.
/** configFor({ "emby-a": "emby", "silo-a": "silo" }): connections of those apps and nothing else. */
export function configFor(servers) {
  const connections = {};
  for (const [id, provider] of Object.entries(servers)) {
    connections[id] = connection(provider, id);
    saveMediaConnection({ id, provider, serverId: `machine-${id}`, serverName: id, baseUrl: `https://${id}.test`, remoteUserId: `user-${id}`, authKind: ({ silo: "silo_api_key", emby: "emby_user", jellyfin: "jellyfin_user", plex: "plex_legacy" })[provider], authDeviceId: (provider === "plex" ? getOrCreatePlexAuthDevice() : getOrCreateAuthDevice(provider)).id, credential: "fake", status: "connected", lastValidatedAt: 1000 });
  }
  return { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true }, connections };
}

export const destinationsOf = (config) => migrationReview(config, []).targets;
