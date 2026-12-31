import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import {
  SILO_CAPABILITIES,
  fetchSiloPaged,
  fetchSiloServerIdentity,
  fetchSiloUserLibraries,
  mapSiloLibraryType,
  normalizeSiloBaseUrl,
  verifySiloMonitoringKey,
  verifySiloProfileKey,
} from "../server/src/utils/siloClient.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function runInIsolatedDir(dataDir, script, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        PLEKT_CREDENTIAL_KEY: "22".repeat(32),
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(output || `child exited with code ${code}`));
    });
    child.stdin.end(script);
  });
}

function cleanupTempDir(dataDir) {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
  }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body == null ? "" : JSON.stringify(body);
    },
  };
}

test("siloClient validates LAN URLs, verifies profile & monitoring keys, and maps libraries", async () => {
  assert.equal(normalizeSiloBaseUrl("http://192.168.1.50:8090/"), "http://192.168.1.50:8090");
  assert.equal(normalizeSiloBaseUrl("http://localhost:8090"), "http://localhost:8090");
  assert.throws(() => normalizeSiloBaseUrl("http://169.254.169.254/latest/meta-data"), /metadata/i);
  assert.throws(() => normalizeSiloBaseUrl("ftp://192.168.1.50"), /http or https/i);
  assert.throws(() => normalizeSiloBaseUrl("http://user:pass@192.168.1.50:8090"), /credentials/i);

  assert.equal(mapSiloLibraryType("movies"), "movie");
  assert.equal(mapSiloLibraryType("movie"), "movie");
  assert.equal(mapSiloLibraryType("shows"), "show");
  assert.equal(mapSiloLibraryType("tv"), "show");
  assert.equal(mapSiloLibraryType("series"), "show");

  assert.equal(SILO_CAPABILITIES.watchedSync, true);
  assert.equal(SILO_CAPABILITIES.supportsMonitoringKey, true);
  assert.equal(SILO_CAPABILITIES.supportsMultiProfilePerServer, true);

  const calls = [];
  const mockFetch = async (url, init) => {
    const parsed = new URL(String(url));
    calls.push({ path: parsed.pathname, query: parsed.search, auth: init.headers.Authorization });
    if (init.headers.Authorization === "Bearer bad-key") {
      return jsonResponse({ message: "Invalid key" }, 401);
    }
    if (init.headers.Authorization === "Bearer profile-key") {
      if (parsed.pathname === "/api/v2/system/identity") return jsonResponse({ server_id: "silo-srv-1", server_name: "Home Silo" });
      if (parsed.pathname === "/api/v2/system/info") return jsonResponse({ server_version: "build-3330", api_major: 2, contract_digest: "sha256:abc", request_origin: "http://192.168.1.50:8090" });
      if (parsed.pathname === "/api/v2/account/me") return jsonResponse({ id: "acc-1", username: "alex", role: "user" });
      if (parsed.pathname === "/api/v2/profiles") {
        return jsonResponse({
          items: [{ id: "prof-1", name: "Alex", has_pin: false, is_primary: true, is_child: false, library_restrictions_enabled: true, allowed_library_ids: ["lib-m", "lib-s"] }],
        });
      }
      if (parsed.pathname === "/api/v2/user/libraries") {
        const cursor = parsed.searchParams.get("cursor");
        if (!cursor) {
          return jsonResponse({
            items: [{ id: "lib-m", name: "Movies", type: "movies", sort_order: 1, box_sets_enabled: true }],
            next_cursor: "page-2",
          });
        }
        return jsonResponse({
          items: [{ id: "lib-s", name: "TV Shows", type: "shows", sort_order: 2, box_sets_enabled: false }],
          next_cursor: "",
        });
      }
    }
    if (init.headers.Authorization === "Bearer monitor-key") {
      if (parsed.pathname === "/api/v2/system/identity") return jsonResponse({ server_id: "silo-srv-1" });
      if (parsed.pathname === "/api/v2/admin/users") return jsonResponse({ items: [{ id: "acc-1", username: "alex" }] });
      if (parsed.pathname === "/api/v2/admin/users/acc-1/profiles") return jsonResponse({ items: [{ id: "prof-1", name: "Alex" }] });
    }
    if (init.headers.Authorization === "Bearer wrong-server-monitor") {
      if (parsed.pathname === "/api/v2/system/identity") return jsonResponse({ server_id: "silo-srv-other" });
    }
    if (init.headers.Authorization === "Bearer no-scope-monitor") {
      if (parsed.pathname === "/api/v2/system/identity") return jsonResponse({ server_id: "silo-srv-1" });
      if (parsed.pathname === "/api/v2/admin/users") return jsonResponse({ message: "Forbidden" }, 403);
    }
    return jsonResponse({ message: "Not found" }, 404);
  };

  const identity = await fetchSiloServerIdentity("http://192.168.1.50:8090/", "profile-key", { fetchImpl: mockFetch });
  assert.equal(identity.serverId, "silo-srv-1");
  assert.equal(identity.serverVersion, "build-3330");
  assert.equal(identity.apiMajor, 2);

  const profile = await verifySiloProfileKey("http://192.168.1.50:8090", "profile-key", { fetchImpl: mockFetch });
  assert.equal(profile.serverId, "silo-srv-1");
  assert.equal(profile.accountId, "acc-1");
  assert.equal(profile.profileId, "prof-1");
  assert.equal(profile.profileName, "Alex");
  assert.deepEqual(profile.allowedLibraryIds, ["lib-m", "lib-s"]);
  assert.equal(profile.libraries.length, 2);
  assert.equal(profile.libraries[0].type, "movie");
  assert.equal(profile.libraries[1].type, "show");

  const libs = await fetchSiloUserLibraries("http://192.168.1.50:8090", "profile-key", { fetchImpl: mockFetch });
  assert.equal(libs.length, 2);

  const paged = await fetchSiloPaged("http://192.168.1.50:8090", "profile-key", {
    path: "/api/v2/user/libraries",
    limit: 1,
    fetchImpl: mockFetch,
  });
  assert.equal(paged.items.length, 1);

  const monOk = await verifySiloMonitoringKey(
    "http://192.168.1.50:8090",
    "monitor-key",
    { expectedServerId: "silo-srv-1", accountId: "acc-1", profileId: "prof-1" },
    { fetchImpl: mockFetch },
  );
  assert.equal(monOk.ok, true);
  assert.equal(monOk.profileVisible, true);
  assert.equal(monOk.userCount, 1);

  await assert.rejects(
    () => verifySiloMonitoringKey("http://192.168.1.50:8090", "wrong-server-monitor", { expectedServerId: "silo-srv-1" }, { fetchImpl: mockFetch }),
    (err) => err.code === "SILO_SERVER_MISMATCH",
  );
  await assert.rejects(
    () => verifySiloMonitoringKey("http://192.168.1.50:8090", "no-scope-monitor", { expectedServerId: "silo-srv-1" }, { fetchImpl: mockFetch }),
    (err) => err.code === "SILO_MONITORING_SCOPE_REQUIRED" && err.status === 403,
  );
  await assert.rejects(
    () => fetchSiloServerIdentity("http://192.168.1.50:8090", "bad-key", { fetchImpl: mockFetch }),
    (err) => err.code === "SILO_UNAUTHORIZED" && err.status === 401,
  );
  await assert.rejects(
    () => verifySiloProfileKey("http://192.168.1.50:8090", "profile-key", { profileId: "prof-other", fetchImpl: mockFetch }),
    (err) => err.code === "SILO_PROFILE_MISMATCH" && err.status === 409,
  );
});

test("siloClient supports account-level keys with profile selection, X-Profile-Id header, and defense-in-depth library filtering", async () => {
  const seenHeaders = [];
  const accountFetch = async (url, init) => {
    const parsed = new URL(String(url));
    seenHeaders.push({ path: parsed.pathname, profileId: init.headers["X-Profile-Id"] || "" });
    if (parsed.pathname === "/api/v2/system/identity") return jsonResponse({ server_id: "silo-srv-acct", server_name: "Family Silo" });
    if (parsed.pathname === "/api/v2/system/info") return jsonResponse({ server_version: "build-3340", api_major: 2 });
    if (parsed.pathname === "/api/v2/account/me") return jsonResponse({ id: "acc-fam", username: "family", role: "user" });
    if (parsed.pathname === "/api/v2/profiles") {
      return jsonResponse({
        items: [
          { id: "prof-main", name: "Main", has_pin: false, is_primary: true, is_child: false, library_restrictions_enabled: false, allowed_library_ids: [] },
          { id: "prof-kids", name: "Kids", has_pin: true, is_primary: false, is_child: true, library_restrictions_enabled: true, allowed_library_ids: ["lib-kids"] },
        ],
      });
    }
    if (parsed.pathname === "/api/v2/user/libraries") {
      // Return unfiltered server list so defense-in-depth filtering is also exercised.
      return jsonResponse({
        items: [
          { id: "lib-movies", name: "Movies", type: "movies" },
          { id: "lib-kids", name: "Kids Movies", type: "movies" },
        ],
        next_cursor: "",
      });
    }
    return jsonResponse({ message: "Not found" }, 404);
  };

  // Without profileId -> SILO_PROFILE_REQUIRED with normalized profiles
  await assert.rejects(
    () => verifySiloProfileKey("http://192.168.1.50:8090", "acct-key", { fetchImpl: accountFetch }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, "SILO_PROFILE_REQUIRED");
      assert.equal(err.profiles.length, 2);
      assert.equal(err.profiles[0].id, "prof-main");
      assert.equal(err.profiles[0].isPrimary, true);
      assert.equal(err.profiles[1].id, "prof-kids");
      assert.equal(err.profiles[1].libraryRestrictionsEnabled, true);
      assert.deepEqual(err.profiles[1].allowedLibraryIds, ["lib-kids"]);
      return true;
    },
  );

  // Unknown profileId -> 403 SILO_PROFILE_MISSING
  await assert.rejects(
    () => verifySiloProfileKey("http://192.168.1.50:8090", "acct-key", { profileId: "prof-unknown", fetchImpl: accountFetch }),
    (err) => err.status === 403 && err.code === "SILO_PROFILE_MISSING",
  );

  // Valid restricted profileId -> sends X-Profile-Id and filters libraries to allowed_library_ids
  seenHeaders.length = 0;
  const kids = await verifySiloProfileKey("http://192.168.1.50:8090", "acct-key", { profileId: "prof-kids", fetchImpl: accountFetch });
  assert.equal(kids.profileId, "prof-kids");
  assert.equal(kids.profileName, "Kids");
  assert.deepEqual(kids.libraries.map((l) => l.id), ["lib-kids"]);
  const libCall = seenHeaders.find((entry) => entry.path === "/api/v2/user/libraries");
  assert.equal(libCall?.profileId, "prof-kids");
  const profilesCall = seenHeaders.find((entry) => entry.path === "/api/v2/profiles");
  assert.equal(profilesCall?.profileId, "");
});

test("connectionConfig hydrates Silo secrets, never leaks them publicly, and gates outbound sync", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-silo-cfg-"));
  try {
    await runInIsolatedDir(
      dataDir,
      `
        import assert from "node:assert/strict";
        const {
          MEDIA_PROVIDERS,
          hydrateRuntimeConnections,
          providerCapabilities,
          providerSupportsWatchedSync,
          publicConnectionsConfig,
          stripRuntimeConnectionSecrets,
        } = await import("./server/src/utils/connectionConfig.js");

        assert.ok(MEDIA_PROVIDERS.includes("silo"));
        assert.equal(providerSupportsWatchedSync("silo"), true);
        assert.equal(providerSupportsWatchedSync("plex"), true);
        assert.equal(providerCapabilities("silo")?.supportsMultiProfilePerServer, true);

        const activeConnections = [
          {
            id: "silo-conn-1",
            provider: "silo",
            baseUrl: "http://192.168.1.50:8090",
            serverId: "silo-srv-1",
            serverName: "Home Silo",
            remoteUserId: "prof-1",
            remoteUsername: "Alex",
            authKind: "silo_api_key",
            credential: "secret-profile-key",
            serverCredential: "secret-monitor-key",
            hasCredential: true,
            hasServerCredential: true,
            status: "connected",
          },
        ];

        const baseConfig = {
          connections: {
            "silo-conn-1": {
              connectionId: "silo-conn-1",
              provider: "silo",
              serverId: "silo-srv-1",
              serverName: "Home Silo",
              accountId: "acc-1",
              profileId: "prof-1",
              profileName: "Alex",
              serverVersion: "build-3330",
              apiMajor: 2,
              hasMonitoringKey: true,
            },
          },
        };

        const hydrated = hydrateRuntimeConnections(baseConfig, { activeConnections });
        assert.equal(hydrated["silo-conn-1"].apiKey, "secret-profile-key");
        assert.equal(hydrated["silo-conn-1"].monitoringApiKey, "secret-monitor-key");
        assert.equal(hydrated["silo-conn-1"].hasApiKey, true);
        assert.equal(hydrated["silo-conn-1"].hasMonitoringKey, true);

        const stripped = stripRuntimeConnectionSecrets(hydrated);
        assert.equal(stripped["silo-conn-1"].apiKey, undefined);
        assert.equal(stripped["silo-conn-1"].monitoringApiKey, undefined);
        assert.equal(stripped["silo-conn-1"].credential, undefined);
        assert.equal(stripped["silo-conn-1"].serverCredential, undefined);
        assert.equal(stripped["silo-conn-1"].accountId, "acc-1");
        assert.equal(stripped["silo-conn-1"].profileId, "prof-1");

        const pub = publicConnectionsConfig({ ...baseConfig, connections: hydrated }, activeConnections);
        assert.equal(pub["silo-conn-1"].apiKey, undefined);
        assert.equal(pub["silo-conn-1"].monitoringApiKey, undefined);
        assert.equal(pub["silo-conn-1"].credential, undefined);
        assert.equal(pub["silo-conn-1"].serverCredential, undefined);
        assert.equal(pub["silo-conn-1"].hasApiKey, true);
        assert.equal(pub["silo-conn-1"].hasMonitoringKey, true);
        assert.equal(pub["silo-conn-1"].capabilities.watchedSync, true);
        assert.equal(pub["silo-conn-1"].writebackConfigured, false);
      `,
    );
  } finally {
    cleanupTempDir(dataDir);
  }
});

test("Migration 68 allows two active Silo profiles on one server, preserves Plex/Emby/Jellyfin, and round-trips backup/restore", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-silo-mig68-"));
  const dbPath = path.join(dataDir, "plekt.db");

  try {
    await runInIsolatedDir(
      dataDir,
      `
        import assert from "node:assert/strict";
        const { db } = await import("./server/src/db.js");
        const repo = await import("./server/src/utils/mediaConnectionRepo.js");
        const configStore = await import("./server/src/utils/configStore.js");
        const backup = await import("./server/src/utils/backup.js");
        const planner = await import("./server/src/utils/forceSyncPlanner.js");
        const initialOutward = await import("./server/src/utils/initialOutwardSync.js");

        const siloDevice = repo.getOrCreateAuthDevice("silo", { deviceName: "Plekt Silo" });
        const embyDevice = repo.getOrCreateAuthDevice("emby", { deviceName: "Plekt Emby" });

        const emby1 = repo.saveMediaConnection({
          provider: "emby",
          baseUrl: "http://192.168.1.20:8096",
          serverId: "emby-srv-1",
          serverName: "Emby One",
          authDeviceId: embyDevice.id,
          remoteUserId: "emby-u1",
          remoteUsername: "Owner",
          authKind: "emby_user",
          credential: "emby-secret-1",
        });

        const silo1 = repo.saveMediaConnection({
          provider: "silo",
          baseUrl: "http://192.168.1.50:8090",
          serverId: "silo-srv-1",
          serverName: "Home Silo",
          authDeviceId: siloDevice.id,
          remoteUserId: "prof-alex",
          remoteUsername: "Alex",
          authKind: "silo_api_key",
          credential: "silo-profile-key-alex",
          serverCredential: "silo-monitor-key-shared",
        });

        const silo2 = repo.saveMediaConnection({
          provider: "silo",
          baseUrl: "http://192.168.1.50:8090",
          serverId: "silo-srv-1",
          serverName: "Home Silo",
          authDeviceId: siloDevice.id,
          remoteUserId: "prof-sam",
          remoteUsername: "Sam",
          authKind: "silo_api_key",
          credential: "silo-profile-key-sam",
        });

        // Both Silo profiles on the same server must remain active.
        const activeSilo = repo.listMediaConnections({ provider: "silo", includeCredential: true });
        assert.equal(activeSilo.length, 2);
        const byId = Object.fromEntries(activeSilo.map((c) => [c.id, c]));
        assert.equal(byId[silo1.id].credential, "silo-profile-key-alex");
        assert.equal(byId[silo1.id].serverCredential, "silo-monitor-key-shared");
        assert.equal(byId[silo2.id].credential, "silo-profile-key-sam");
        assert.equal(byId[silo2.id].serverCredential, "");

        // Re-saving prof-alex supersedes only prof-alex, keeping prof-sam active.
        const silo1Replacement = repo.saveMediaConnection({
          provider: "silo",
          baseUrl: "http://192.168.1.50:8090",
          serverId: "silo-srv-1",
          serverName: "Home Silo",
          authDeviceId: siloDevice.id,
          remoteUserId: "prof-alex",
          remoteUsername: "Alex",
          authKind: "silo_api_key",
          credential: "silo-profile-key-alex-v2",
        });
        assert.equal(repo.getMediaConnectionById(silo1.id, { includeDisabled: true }).status, "disabled");
        assert.equal(repo.getMediaConnectionById(silo2.id).status, "connected");
        assert.equal(repo.getMediaConnectionById(silo1Replacement.id, { includeCredential: true }).credential, "silo-profile-key-alex-v2");

        // Emby still supersedes on (provider, server_id) even with a different remoteUserId.
        const emby2 = repo.saveMediaConnection({
          provider: "emby",
          baseUrl: "http://192.168.1.20:8096",
          serverId: "emby-srv-1",
          serverName: "Emby One",
          authDeviceId: embyDevice.id,
          remoteUserId: "emby-u2",
          remoteUsername: "Other",
          authKind: "emby_user",
          credential: "emby-secret-2",
        });
        assert.equal(repo.getMediaConnectionById(emby1.id, { includeDisabled: true }).status, "disabled");
        assert.equal(repo.getMediaConnectionById(emby2.id).status, "connected");

        // Force Sync, Outbound Routing & Initial Outward Sync skip Silo in Step 2.
        const routing = await import("./server/src/utils/syncConnectionRouting.js");
        const cfg = await configStore.loadMediaConfig();
        assert.ok(!routing.getTargetsForSource("manual", cfg, "watched").includes("silo"));
        assert.ok(!routing.getTargetConnectionsForSource("manual", cfg, "watched", { enforceLibraryMonitoring: false }).some((t) => t.provider === "silo"));
        const syncConns = planner.configuredSyncConnections(cfg);
        assert.equal(syncConns.find((c) => c.provider === "silo")?.config.writebackConfigured, false);
        assert.ok(syncConns.some((c) => c.provider === "emby"));
        const initialDests = initialOutward.initialSyncDestinations(cfg, []);
        assert.ok(!initialDests.some((d) => d.provider === "silo"));

        // Public config never leaks Silo secrets.
        const pub = configStore.publicMediaConfig(cfg);
        const pubJson = JSON.stringify(pub);
        assert.ok(!pubJson.includes("silo-profile-key-alex-v2"));
        assert.ok(!pubJson.includes("silo-profile-key-sam"));
        assert.ok(!pubJson.includes("silo-monitor-key-shared"));
        assert.equal(pub.connections[silo2.id].hasApiKey, true);
        assert.equal(pub.connections[silo2.id].hasMonitoringKey, false);

        // Full backup & restore round-trips Silo devices and connections cleanly.
        const exportedDevices = backup.exportCollectionPage("mediaAuthDevices", { browserSafe: false }).documents;
        const exportedConns = backup.exportCollectionPage("mediaConnections", { browserSafe: false }).documents;
        assert.ok(exportedDevices.some((doc) => doc.data.provider === "silo"));
        assert.ok(exportedConns.some((doc) => doc.id === silo2.id && doc.data.provider === "silo"));
        backup.importCollectionBatch("mediaConnections", [], { reset: true });
        backup.importCollectionBatch("mediaAuthDevices", exportedDevices, { reset: true });
        backup.importCollectionBatch("mediaConnections", exportedConns, { reset: true });
        const afterRestore = repo.listMediaConnections({ provider: "silo", includeCredential: true });
        assert.equal(afterRestore.length, 2);

        db.close();
      `,
    );

    const checkDb = new Database(dbPath, { readonly: true });
    assert.deepEqual(checkDb.pragma("foreign_key_check"), []);
    checkDb.close();
  } finally {
    cleanupTempDir(dataDir);
  }
});
