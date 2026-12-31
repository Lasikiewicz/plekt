import test from "node:test";
import assert from "node:assert/strict";

import {
  MEDIA_SERVER_PROVIDERS,
  PROVIDER_LABELS,
  providerDisplayName,
  listConfiguredConnections,
  countConnectionsByProvider,
  hasMultipleConnectionsForProvider,
  findConnection,
  formatServerLabel,
  formatServerTooltip,
  connectionOwnershipTag,
  connectionSyncRoleLabel,
  normalizeAppLinksList,
  normalizeTargetDispatchStates,
} from "../public/modules/server-disambiguation.js";

function makeMultiPlexConfig() {
  return {
    connections: {
      "plex-friend": {
        connectionId: "plex-friend",
        provider: "plex",
        serverId: "srv-plex-friend",
        serverName: "Friend Plex",
        serverOwned: false,
        linkedViaAdmin: false,
        configured: true,
        status: "connected",
        isPrimary: false,
        baseUrl: "https://friend-plex.example",
        sync: { preset: "destination_only" },
      },
      "plex-home": {
        connectionId: "plex-home",
        provider: "plex",
        serverId: "srv-plex-home",
        serverName: "Home Plex",
        serverOwned: true,
        linkedViaAdmin: false,
        configured: true,
        status: "connected",
        isPrimary: true,
        baseUrl: "http://localhost:32400",
        sync: { preset: "bidirectional" },
      },
      "emby-home": {
        connectionId: "emby-home",
        provider: "emby",
        serverId: "srv-emby-home",
        serverName: "Home Emby",
        serverOwned: true,
        linkedViaAdmin: false,
        configured: true,
        status: "connected",
        isPrimary: true,
        baseUrl: "http://localhost:8096",
        sync: { preset: "source_only" },
      },
    },
  };
}

test("provider labels and single-server vs multi-server Decision A4 labels", () => {
  assert.deepEqual(MEDIA_SERVER_PROVIDERS, ["plex", "emby", "jellyfin", "silo"]);
  assert.equal(PROVIDER_LABELS.silo, "Silo");
  assert.equal(PROVIDER_LABELS.trakt, "Trakt");
  assert.equal(PROVIDER_LABELS.mdblist, "MDBList");
  assert.equal(providerDisplayName("jellyfin"), "Jellyfin");
  assert.equal(providerDisplayName("silo"), "Silo");
  assert.equal(providerDisplayName("simkl"), "Simkl");

  const singleConfig = {
    connections: {
      "plex-1": { connectionId: "plex-1", provider: "plex", serverId: "s1", serverName: "Home Plex", serverOwned: true, configured: true, isPrimary: true, baseUrl: "http://plex.local" },
      "emby-1": { connectionId: "emby-1", provider: "emby", serverId: "s2", serverName: "Home Emby", serverOwned: true, configured: true, isPrimary: true, baseUrl: "http://emby.local" },
      "jf-1": { connectionId: "jf-1", provider: "jellyfin", serverId: "s3", serverName: "Home JF", serverOwned: true, configured: true, isPrimary: true, baseUrl: "http://jf.local" },
    },
  };
  assert.equal(formatServerLabel(singleConfig, "plex"), "Plex");
  assert.equal(formatServerLabel(singleConfig, "emby-1"), "Emby");
  assert.equal(formatServerLabel(singleConfig, { target: "jellyfin", connectionId: "jf-1", serverName: "Home JF" }), "Jellyfin");

  const multiConfig = makeMultiPlexConfig();
  assert.deepEqual(countConnectionsByProvider(multiConfig), { plex: 2, emby: 1, jellyfin: 0, silo: 0 });
  assert.equal(hasMultipleConnectionsForProvider(multiConfig, "plex"), true);
  assert.equal(hasMultipleConnectionsForProvider(multiConfig, "emby"), false);
  assert.equal(formatServerLabel(multiConfig, "plex-home"), "Home Plex");
  assert.equal(formatServerLabel(multiConfig, "plex-friend"), "Friend Plex");
  assert.equal(formatServerLabel(multiConfig, "plex-home", { includeProviderPrefix: true }), "Plex (Home Plex)");
  assert.equal(formatServerLabel(multiConfig, "emby-home"), "Emby");
  assert.equal(formatServerLabel(multiConfig, "trakt"), "Trakt");
  assert.equal(formatServerLabel(multiConfig, { target: "letterboxd" }), "Letterboxd");
});

test("tooltips, ownership tags, sync role labels, and findConnection", () => {
  const multiConfig = makeMultiPlexConfig();
  const friend = findConnection(multiConfig, "plex-friend");
  assert.equal(friend?.serverName, "Friend Plex");
  assert.equal(findConnection(multiConfig, "srv-emby-home")?.connectionId, "emby-home");
  assert.equal(findConnection(multiConfig, { provider: "plex" })?.connectionId, "plex-home");
  assert.equal(findConnection(multiConfig, { connectionId: "missing", provider: "plex" }), null);

  assert.equal(connectionOwnershipTag({ linkedViaAdmin: true, serverOwned: false }), "Admin-linked");
  assert.equal(connectionOwnershipTag({ serverOwned: false }), "Shared");
  assert.equal(connectionOwnershipTag({ serverOwned: true }), "Owned");

  assert.equal(formatServerTooltip(multiConfig, "plex-home"), "Plex · Home Plex (Owned)");
  assert.equal(formatServerTooltip(multiConfig, "plex-friend"), "Plex · Friend Plex (Shared)");
  assert.equal(
    formatServerTooltip(null, { provider: "emby", serverName: "Home Emby", linkedViaAdmin: true }),
    "Emby · Home Emby (Admin-linked)",
  );

  assert.equal(connectionSyncRoleLabel({ sync: { preset: "bidirectional" } }), "Two-way");
  assert.equal(connectionSyncRoleLabel({ sync: { preset: "source_only" } }), "Plekt reads from this server only");
  assert.equal(connectionSyncRoleLabel({ sync: { preset: "destination_only" } }), "Plekt writes to this server only");
  assert.equal(connectionSyncRoleLabel({}), "Two-way");
  assert.equal(connectionSyncRoleLabel({ sync: { preset: "monitor" } }), "Monitor only");
  assert.equal(connectionSyncRoleLabel({ sync: { preset: "custom" } }), "Custom");
});

test("listConfiguredConnections handles config.connections map/array, sorting, and legacy fallback", () => {
  const multiConfig = makeMultiPlexConfig();
  multiConfig.connections["plex-disabled"] = {
    connectionId: "plex-disabled",
    provider: "plex",
    serverId: "srv-dis",
    serverName: "Disabled Plex",
    configured: false,
    disabled: true,
  };
  const listed = listConfiguredConnections(multiConfig);
  assert.deepEqual(listed.map((c) => c.connectionId), ["plex-home", "plex-friend", "emby-home"]);
  const withUnconfigured = listConfiguredConnections(multiConfig, { includeUnconfigured: true });
  assert.equal(withUnconfigured.length, 4);

  const legacyConfig = {
    connections: {},
    plex: { configured: true, baseUrl: "http://plex.local", username: "alice", authMode: "account", disabled: false, sync: { preset: "bidirectional" }, connection: { id: "conn-plex", serverId: "p1", serverName: "Legacy Plex", serverOwned: true } },
    emby: { configured: false, baseUrl: "", disabled: false },
    jellyfin: { configured: true, linkedViaAdmin: true, linkedRemoteUsername: "bob", disabled: false, sync: { preset: "monitor" } },
  };
  const legacyList = listConfiguredConnections(legacyConfig);
  assert.deepEqual(legacyList.map((c) => [c.provider, c.connectionId, c.linkedViaAdmin]), [
    ["plex", "conn-plex", false],
    ["jellyfin", "legacy:jellyfin", true],
  ]);
  assert.equal(legacyList[0].remoteUsername, "alice");
  assert.equal(legacyList[1].remoteUsername, "bob");
});

test("normalizeAppLinksList preserves sibling servers on the same platform with disambiguated labels", () => {
  const multiConfig = makeMultiPlexConfig();
  const links = [
    { target: "plex", connectionId: "plex-home", serverId: "srv-plex-home", serverName: "Home Plex", serverOwned: true, label: "Plex", url: "https://app.plex.tv/1", iconUrl: "/icons/plex.svg" },
    { target: "plex", connectionId: "plex-friend", serverId: "srv-plex-friend", serverName: "Friend Plex", serverOwned: false, label: "Plex", url: "https://app.plex.tv/2", iconUrl: "/icons/plex.svg" },
    { target: "emby", connectionId: "emby-home", serverId: "srv-emby-home", serverName: "Home Emby", serverOwned: true, label: "Emby", url: "http://localhost:8096/web", iconUrl: "/icons/emby.svg" },
  ];

  const normalized = normalizeAppLinksList(multiConfig, links);
  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized.map((l) => [l.key, l.displayLabel, l.tooltip]), [
    ["plex-home", "Home Plex", "Plex · Home Plex (Owned)"],
    ["plex-friend", "Friend Plex", "Plex · Friend Plex (Shared)"],
    ["emby-home", "Emby", "Emby · Home Emby (Owned)"],
  ]);

  // Even without config.connections populated, peerTargets detection still disambiguates 2 Plex links.
  const withoutConfig = normalizeAppLinksList({}, links);
  assert.deepEqual(withoutConfig.map((l) => l.displayLabel), ["Home Plex", "Friend Plex", "Emby"]);
  assert.equal(hasMultipleConnectionsForProvider(links, "plex"), true);
});

test("normalizeTargetDispatchStates parses sync_dispatch_json (object & string) and targetStates", () => {
  const multiConfig = makeMultiPlexConfig();

  const dispatchObj = {
    v: 1,
    settled: false,
    targets: [
      { target: "plex", connectionId: "plex-home", serverId: "srv-plex-home", serverName: "Home Plex", status: "fulfilled", detail: "" },
      { target: "plex", connectionId: "plex-friend", serverId: "srv-plex-friend", serverName: "Friend Plex", status: "failed", detail: "Timeout" },
      { target: "emby", connectionId: "emby-home", serverId: "srv-emby-home", serverName: "Home Emby", status: "skipped", detail: "Not found" },
      { target: "trakt", status: "success", detail: "" },
    ],
  };

  const fromString = normalizeTargetDispatchStates(multiConfig, { sync_dispatch_json: JSON.stringify(dispatchObj) });
  assert.deepEqual(fromString.map((t) => ({
    key: t.key,
    displayLabel: t.displayLabel,
    status: t.status,
    reason: t.reason,
    settled: t.settled,
    retryable: t.retryable,
  })), [
    { key: "plex-home", displayLabel: "Home Plex", status: "success", reason: "", settled: true, retryable: false },
    { key: "plex-friend", displayLabel: "Friend Plex", status: "error", reason: "Timeout", settled: false, retryable: true },
    { key: "emby-home", displayLabel: "Emby", status: "skipped", reason: "Not found", settled: true, retryable: false },
    { key: "trakt", displayLabel: "Trakt", status: "success", reason: "", settled: true, retryable: false },
  ]);

  const fromVersionedMapObject = normalizeTargetDispatchStates(multiConfig, {
    sync_dispatch_json: {
      version: 1,
      targets: {
        "plex-home": { target: "plex", serverName: "Home Plex", status: "success" },
        "plex-friend": { target: "plex", serverName: "Friend Plex", status: "queued", reason: "Waiting" },
      },
    },
  });
  assert.deepEqual(fromVersionedMapObject.map((t) => [t.key, t.displayLabel, t.status, t.reason, t.settled]), [
    ["plex-home", "Home Plex", "success", "", true],
    ["plex-friend", "Friend Plex", "pending", "Waiting", false],
  ]);

  const fromTargetStates = normalizeTargetDispatchStates(multiConfig, {
    targetStates: [
      { target: "plex", connectionId: "plex-home", serverName: "Home Plex", status: "success" },
      { target: "plex", connectionId: "plex-friend", serverName: "Friend Plex", status: "error", detail: "HTTP 502" },
    ],
  });
  assert.equal(fromTargetStates.length, 2);
  assert.equal(fromTargetStates[1].displayLabel, "Friend Plex");
  assert.equal(fromTargetStates[1].retryable, true);

  assert.deepEqual(normalizeTargetDispatchStates(multiConfig, null), []);
  assert.deepEqual(normalizeTargetDispatchStates(multiConfig, { sync_dispatch_json: "{invalid" }), []);
});

test("silo connections disambiguate multiple profiles on the same server and preserve metadata", () => {
  const singleSilo = {
    connections: {
      "silo-1": {
        connectionId: "silo-1",
        provider: "silo",
        url: "http://192.168.1.50:8080",
        serverId: "silo-srv-1",
        serverName: "Home Silo",
        profileId: "prof-alice",
        profileName: "Alice",
        serverVersion: "0.9.4",
        hasApiKey: true,
        hasMonitoringKey: true,
        capabilities: { watchedSync: false, supportsMonitoringKey: true },
      },
    },
  };
  assert.deepEqual(countConnectionsByProvider(singleSilo), { plex: 0, emby: 0, jellyfin: 0, silo: 1 });
  assert.equal(formatServerLabel(singleSilo, "silo-1"), "Silo");
  assert.equal(formatServerTooltip(singleSilo, "silo-1"), "Silo · Home Silo · Alice (Owned)");
  const norm = findConnection(singleSilo, "silo-1");
  assert.equal(norm?.baseUrl, "http://192.168.1.50:8080");
  assert.equal(norm?.profileName, "Alice");
  assert.equal(norm?.hasMonitoringKey, true);

  const dualProfileSilo = {
    connections: {
      "silo-alice": {
        connectionId: "silo-alice",
        provider: "silo",
        url: "http://192.168.1.50:8080",
        serverId: "silo-srv-1",
        serverName: "Home Silo",
        profileId: "prof-alice",
        profileName: "Alice",
        hasApiKey: true,
      },
      "silo-kids": {
        connectionId: "silo-kids",
        provider: "silo",
        url: "http://192.168.1.50:8080",
        serverId: "silo-srv-1",
        serverName: "Home Silo",
        profileId: "prof-kids",
        profileName: "Kids",
        hasApiKey: true,
      },
    },
  };
  assert.equal(hasMultipleConnectionsForProvider(dualProfileSilo, "silo"), true);
  assert.equal(formatServerLabel(dualProfileSilo, "silo-alice"), "Home Silo · Alice");
  assert.equal(formatServerLabel(dualProfileSilo, "silo-kids"), "Home Silo · Kids");
  assert.equal(formatServerLabel(dualProfileSilo, "silo-alice", { includeProviderPrefix: true }), "Silo (Home Silo · Alice)");
  const links = normalizeAppLinksList(dualProfileSilo, [
    { target: "silo", connectionId: "silo-alice", serverName: "Home Silo", profileName: "Alice", url: "http://192.168.1.50:8080" },
    { target: "silo", connectionId: "silo-kids", serverName: "Home Silo", profileName: "Kids", url: "http://192.168.1.50:8080" },
  ]);
  assert.deepEqual(links.map((l) => l.displayLabel), ["Home Silo · Alice", "Home Silo · Kids"]);
});
