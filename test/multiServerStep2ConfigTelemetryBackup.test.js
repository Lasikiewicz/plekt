import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function runInIsolatedDir(dataDir, script, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        PLEKT_CREDENTIAL_KEY: "11".repeat(32),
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

test("legacy env-var/config hydration and per-connection configStore/connectionConfig accessors", async () => {
  const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-cfg-legacy-"));
  const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-cfg-multi-"));

  try {
    // Part A: Legacy env vars + legacy settings.mediaConfig hydrate onto primary connection and expose legacy:* servers
    await runInIsolatedDir(
      dataDirA,
      `
        import assert from "node:assert/strict";
        const { db } = await import("./server/src/db.js");
        const repo = await import("./server/src/utils/mediaConnectionRepo.js");
        const configStore = await import("./server/src/utils/configStore.js");
        const connCfg = await import("./server/src/utils/connectionConfig.js");

        const plexDevice = repo.getOrCreatePlexAuthDevice({ deviceName: "Legacy Hydration Test" });
        const plexConn = repo.saveMediaConnection({
          provider: "plex",
          baseUrl: "http://192.168.1.30:32400",
          serverId: "srv-plex-primary",
          serverName: "Primary Plex",
          authDeviceId: plexDevice.id,
          remoteUserId: "plex-user-1",
          remoteUsername: "Owner",
          authKind: "plex_legacy",
          credential: "db-plex-secret-token",
          serverCredential: "db-plex-server-secret",
          serverOwned: true,
        });

        const legacySettings = {
          libraryMonitoring: {
            plex: {
              serverId: "srv-plex-primary",
              serverName: "Primary Plex",
              revision: 1,
              selectedIds: ["lib-1"],
              selectedLibraries: [{ id: "lib-1", name: "Movies" }],
            },
          },
          ratingSync: {
            enabled: true,
            providers: { plex: "bidirectional", emby: "bidirectional" },
          },
          upNextSync: {
            mirror: { plex: true, emby: false },
          },
          pacing: { profile: "fast" },
          tuning: { plexHistoricalWatchedSync: true },
        };
        db.prepare("INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES ('mediaConfig', ?, ?)")
          .run(JSON.stringify(legacySettings), Date.now());

        const config = await configStore.loadMediaConfig();
        assert.equal(config.plex.token, "db-plex-server-secret");
        assert.equal(config.emby.baseUrl, "http://192.168.1.31:8096");
        assert.equal(config.emby.apiKey, "env-emby-secret");
        assert.equal(config.emby.userId, "emby-user-1");

        const hydratedPlex = config.connections[plexConn.id];
        assert.ok(hydratedPlex, "primary Plex connection should be hydrated");
        assert.deepEqual(hydratedPlex.libraryMonitoring?.selectedIds, ["lib-1"]);
        assert.equal(hydratedPlex.ratingSync, "bidirectional");
        assert.equal(hydratedPlex.upNextMirror, true);
        assert.equal(hydratedPlex.pacing.profile, "fast");
        assert.equal(hydratedPlex.pacing.fastLocal, true);
        assert.equal(hydratedPlex.historicalWatchedSync, true);

        const effective = connCfg.listEffectiveServerConnections(config);
        assert.ok(effective.some((c) => c.connectionId === plexConn.id && c.provider === "plex"));
        const legacyEmby = effective.find((c) => c.connectionId === "legacy:emby");
        assert.ok(legacyEmby, "legacy:emby should be exposed from env vars");
        assert.equal(legacyEmby.provider, "emby");
        assert.equal(legacyEmby.apiKey, "env-emby-secret");
        assert.equal(connCfg.getConnectionRatingSyncMode(config, "legacy:emby"), "bidirectional");

        db.close();
      `,
      {
        PLEX_URL: "http://192.168.1.30:32400",
        PLEX_TOKEN: "env-plex-secret",
        EMBY_URL: "http://192.168.1.31:8096",
        EMBY_API_KEY: "env-emby-secret",
        EMBY_USER_ID: "emby-user-1",
      },
    );

    // Part B: Owned vs Shared Plex defaults, per-server overrides, and zero secret leakage
    await runInIsolatedDir(
      dataDirB,
      `
        import assert from "node:assert/strict";
        const { db } = await import("./server/src/db.js");
        const repo = await import("./server/src/utils/mediaConnectionRepo.js");
        const configStore = await import("./server/src/utils/configStore.js");
        const connCfg = await import("./server/src/utils/connectionConfig.js");

        const plexDevice = repo.getOrCreatePlexAuthDevice({ deviceName: "Multi Plex Config Test" });
        const ownedConn = repo.saveMediaConnection({
          provider: "plex",
          baseUrl: "http://192.168.1.40:32400",
          serverId: "srv-owned",
          serverName: "Owned Plex",
          authDeviceId: plexDevice.id,
          remoteUserId: "plex-user-1",
          remoteUsername: "Owner",
          authKind: "plex_legacy",
          credential: "owned-account-secret-xyz",
          serverCredential: "owned-server-secret-xyz",
          serverOwned: true,
        });
        const sharedConn = repo.saveMediaConnection({
          provider: "plex",
          baseUrl: "http://192.168.1.41:32400",
          serverId: "srv-shared",
          serverName: "Shared Friend Plex",
          authDeviceId: plexDevice.id,
          remoteUserId: "plex-user-1",
          remoteUsername: "Owner",
          authKind: "plex_legacy",
          credential: "shared-account-secret-xyz",
          serverCredential: "shared-server-secret-xyz",
          serverOwned: false,
        });

        const initial = await configStore.loadMediaConfig();
        assert.equal(initial.connections[sharedConn.id].sync.preset, "bidirectional");
        assert.equal(initial.connections[sharedConn.id].seerrInclude, false);
        assert.equal(connCfg.isConnectionSeerrIncluded(initial, sharedConn.id), false);
        assert.equal(initial.connections[ownedConn.id].seerrInclude, true);
        assert.equal(connCfg.isConnectionSeerrIncluded(initial, ownedConn.id), true);

        await configStore.saveMediaConfig({
          ratingSync: { enabled: true },
          syncScope: { connectionIds: [sharedConn.id] },
          authority: { conflictPolicy: "server", server: "plex", connectionId: sharedConn.id },
          connections: {
            [sharedConn.id]: {
              sync: { preset: "source_only" },
              pacing: { profile: "fast", fastLocal: true },
              historicalWatchedSync: true,
              seerrInclude: true,
              upNextMirror: false,
              ratingSync: "off",
              forceSyncEnabled: false,
            },
          },
        });

        configStore.saveConnectionLibraryMonitoring(sharedConn.id, {
          serverId: "srv-shared",
          serverName: "Shared Friend Plex",
          selectedIds: ["99"],
          selectedLibraries: [{ id: "99", name: "Movies" }],
        });

        const reloaded = await configStore.loadMediaConfig();
        assert.deepEqual(connCfg.getConnectionSyncRole(reloaded, sharedConn.id), {
          preset: "source_only",
          watched: "send",
          unwatched: "send",
          progress: "send",
        });
        assert.equal(connCfg.isConnectionFastLocal(reloaded, sharedConn.id), true);
        assert.equal(connCfg.isConnectionSeerrIncluded(reloaded, sharedConn.id), true);
        assert.equal(reloaded.connections[sharedConn.id].upNextMirror, false);
        assert.equal(connCfg.getConnectionRatingSyncMode(reloaded, sharedConn.id), "off");
        assert.equal(connCfg.isConnectionHistoricalWatchedEnabled(reloaded, sharedConn.id), true);
        assert.deepEqual(connCfg.getConnectionLibraryMonitoring(reloaded, sharedConn.id).selectedIds, ["99"]);
        assert.equal(reloaded.connections[sharedConn.id].forceSyncEnabled, false);
        assert.deepEqual(reloaded.syncScope.connectionIds, [sharedConn.id]);
        assert.equal(reloaded.authority.conflictPolicy, "server");
        assert.equal(reloaded.authority.connectionId, sharedConn.id);

        // Secrets must never leak into settings.data JSON or publicMediaConfig()
        const settingsJson = db.prepare("SELECT data FROM settings WHERE id = 'mediaConfig'").get()?.data || "";
        const pub = configStore.publicMediaConfig(reloaded);
        const pubJson = JSON.stringify(pub);
        for (const secret of [
          "owned-account-secret-xyz",
          "owned-server-secret-xyz",
          "shared-account-secret-xyz",
          "shared-server-secret-xyz",
        ]) {
          assert.equal(settingsJson.includes(secret), false, "secret leaked into settings.data");
          assert.equal(pubJson.includes(secret), false, "secret leaked into publicMediaConfig");
        }
        assert.equal(pub.connections[sharedConn.id].seerrInclude, true);
        assert.equal(pub.connections[sharedConn.id].forceSyncEnabled, false);
        assert.deepEqual(pub.connections[sharedConn.id].libraryMonitoring?.selectedIds, ["99"]);

        db.close();
      `,
    );
  } finally {
    cleanupTempDir(dataDirA);
    cleanupTempDir(dataDirB);
  }
});

test("structured per-connection dispatch telemetry persists, isolates targets, and handles legacy and settled rows", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-telemetry-"));
  try {
    await runInIsolatedDir(dataDir, `
      import assert from "node:assert/strict";
      const { db } = await import("./server/src/db.js");
      const dataRepo = await import("./server/src/utils/dataRepo.js");
      const telemetry = await import("./server/src/utils/syncHistoryTelemetry.js");
      const trackerTelemetry = await import("./server/src/utils/trackers/telemetry.js");

      // 1. Write watch_history & update telemetry with structured per-connection targets
      const inserted = dataRepo.insertWatchRecordSync({
        title: "Telemetry Movie",
        media_type: "movie",
        watched_at: "2026-12-01T15:00:00Z",
        source: "emby",
        tmdb_id: "701",
        sourceConnectionId: "conn-emby-1",
        sourceServerId: "srv-emby-1",
      });

      await dataRepo.updateWatchTelemetry(inserted.id, {
        origin: "emby",
        originConnectionId: "conn-emby-1",
        originServerId: "srv-emby-1",
        action: "watched",
        media: "Telemetry Movie",
        status: "partial",
        details: "Partial plex dispatch",
        targets: [
          { target: "plex", connectionId: "conn-owned", serverId: "srv-owned", serverName: "Owned Plex", status: "success", detail: "OK" },
          { target: "plex", connectionId: "conn-shared", serverId: "srv-shared", serverName: "Shared Plex", status: "error", detail: "Timeout" },
        ],
      });

      const watchRow = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(inserted.id);
      assert.ok(watchRow.sync_dispatch_json, "sync_dispatch_json persisted on watch_history");
      assert.ok(watchRow.sync_dispatch_telemetry.includes("Target plex [Owned Plex] status: success - OK"));
      assert.ok(watchRow.sync_dispatch_telemetry.includes("Target plex [Shared Plex] status: error - Timeout"));

      const parsedWatch = telemetry.parseDispatchTelemetry(watchRow);
      assert.equal(parsedWatch.v, 1);
      assert.equal(parsedWatch.originConnectionId, "conn-emby-1");
      assert.equal(parsedWatch.targets.length, 2);

      assert.equal(telemetry.isTargetSynced(watchRow, "plex", { connectionId: "conn-owned" }), true);
      assert.equal(telemetry.isTargetSynced(watchRow, "plex", { connectionId: "conn-shared" }), false);
      assert.equal(telemetry.isTargetSynced(watchRow, "plex", { connectionId: "conn-third" }), false);

      assert.equal(telemetry.isTargetFulfilled(watchRow, "plex", { connectionId: "conn-owned" }), true);
      assert.equal(telemetry.isTargetFulfilled(watchRow, "plex", { connectionId: "conn-shared" }), false);

      // 2. Write playback_progress with structured per-connection targets
      const savedProg = await dataRepo.upsertPlaybackProgress({
        title: "Telemetry Movie",
        media_type: "movie",
        source: "emby",
        sourceConnectionId: "conn-emby-1",
        sourceServerId: "srv-emby-1",
        tmdb_id: "701",
        position_ms: 120000,
        duration_ms: 600000,
        progress: 20,
        syncDispatchTelemetry: {
          origin: "emby",
          originConnectionId: "conn-emby-1",
          originServerId: "srv-emby-1",
          action: "progress",
          media: "Telemetry Movie",
          status: "partial",
          targets: [
            { target: "plex", connectionId: "conn-owned", serverId: "srv-owned", serverName: "Owned Plex", kind: "progress", status: "success", detail: "OK" },
            { target: "plex", connectionId: "conn-shared", serverId: "srv-shared", serverName: "Shared Plex", kind: "progress", status: "error", detail: "Timeout" },
          ],
        },
      });

      const progRow = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(savedProg.media_key);
      assert.ok(progRow.sync_dispatch_json, "sync_dispatch_json persisted on playback_progress");
      assert.ok(progRow.sync_dispatch_telemetry.includes("Target plex [Owned Plex] progress status: success - OK"));
      assert.equal(telemetry.isTargetSynced(progRow, "plex", { connectionId: "conn-owned" }), true);
      assert.equal(telemetry.isTargetSynced(progRow, "plex", { connectionId: "conn-shared" }), false);
      assert.equal(telemetry.isTargetSynced(progRow, "plex", { connectionId: "conn-third" }), false);
      assert.equal(telemetry.isTargetFulfilled(progRow, "plex", { connectionId: "conn-owned", progress: true }), true);
      assert.equal(telemetry.isTargetFulfilled(progRow, "plex", { connectionId: "conn-shared", progress: true }), false);

      // 3. mergeTargetTelemetry updates conn-shared to success, keeps conn-owned intact, and transitions status to success
      const merged = telemetry.mergeTargetTelemetry(watchRow, {
        targets: [
          { target: "plex", connectionId: "conn-shared", serverId: "srv-shared", serverName: "Shared Plex", status: "success", detail: "Retried OK" },
        ],
      });
      assert.equal(merged.structured.status, "success");
      assert.equal(telemetry.isTargetFulfilled(merged.structured, "plex", { connectionId: "conn-owned" }), true);
      assert.equal(telemetry.isTargetFulfilled(merged.structured, "plex", { connectionId: "conn-shared" }), true);
      assert.equal(telemetry.findTargetTelemetry(merged.structured, "plex", { connectionId: "conn-owned" })?.detail, "OK");

      // 4. Legacy plain-text telemetry parses cleanly
      const legacyText = "Origin: emby\\nTarget plex status: success - OK\\nSimkl status: skipped - not configured";
      const parsedLegacy = telemetry.parseDispatchTelemetry(legacyText);
      assert.equal(parsedLegacy.origin, "emby");
      const legacyStates = telemetry.extractTargetStates(legacyText);
      assert.equal(legacyStates.length, 2);
      assert.equal(telemetry.isTargetSynced(legacyText, "plex"), true);
      assert.equal(telemetry.isTargetSynced(legacyText, "simkl"), true);
      assert.equal(telemetry.isTargetFulfilled(legacyText, "plex"), true);
      assert.equal(telemetry.isTargetFulfilled(legacyText, "simkl"), false);

      // 5. Decision #4 settled telemetry marks new connections & trackers as synced
      const settled = trackerTelemetry.settledDispatchTelemetry("trakt_import", "Historical import");
      assert.equal(settled.structured.settled, true);
      const settledRow = {
        sync_dispatch_telemetry: settled.text,
        sync_dispatch_json: settled.json,
        source: "trakt_import",
      };
      assert.equal(telemetry.isTargetSynced(settledRow, "plex", { connectionId: "brand-new-conn" }), true);
      assert.equal(telemetry.isTargetSynced(settledRow, "trakt"), true);

      const settledHistoryText = trackerTelemetry.settledTrackerHistoryTelemetry("simkl_import", "Historical import");
      assert.equal(telemetry.parseDispatchTelemetry(settledHistoryText).settled, true);
      assert.equal(telemetry.isTargetSynced(settledHistoryText, "plex", { connectionId: "brand-new-conn" }), true);
      assert.equal(telemetry.isTargetSynced(settledHistoryText, "trakt"), true);

      db.close();
    `);
  } finally {
    cleanupTempDir(dataDir);
  }
});

test("backup and restore supports legacy single-server backups and full multi-server round-trips", async () => {
  const dataDirLegacy = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-backup-old-"));
  const dataDirMulti = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-step2-backup-multi-"));

  try {
    // 1. Old single-server v1 backup restore
    await runInIsolatedDir(dataDirLegacy, `
      import assert from "node:assert/strict";
      const { db } = await import("./server/src/db.js");
      const backup = await import("./server/src/utils/backup.js");
      const repo = await import("./server/src/utils/mediaConnectionRepo.js");
      const configStore = await import("./server/src/utils/configStore.js");
      const connCfg = await import("./server/src/utils/connectionConfig.js");

      // Create auth device so media_connections FK is satisfied on restore
      const plexDevice = repo.getOrCreatePlexAuthDevice({ deviceName: "Old Backup Device" });
      const now = 1700000000000;

      const oldBackup = {
        format: backup.BACKUP_FORMAT,
        version: backup.BACKUP_VERSION,
        collections: {
          mediaConnections: [
            {
              id: "legacy-conn-1",
              data: {
                provider: "plex",
                baseUrl: "http://192.168.1.50:32400",
                serverId: "srv-old-1",
                serverName: "Old Plex",
                authDeviceId: plexDevice.id,
                remoteUserId: "u-1",
                remoteUsername: "Owner",
                authKind: "plex_legacy",
                credentialCiphertext: "c",
                credentialIv: "iv",
                credentialTag: "tag",
                tokenVersion: 1,
                status: "connected",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
          settings: [
            {
              id: "mediaConfig",
              data: {
                plex: { baseUrl: "http://192.168.1.50:32400", disabled: false, sync: { preset: "source_only" } },
                ratingSync: { enabled: true, providers: { plex: "bidirectional" } },
                upNextSync: { mirror: { plex: true } },
                pacing: { profile: "fast" },
                tuning: { plexHistoricalWatchedSync: true },
              },
            },
          ],
          watchHistory: [
            {
              id: "wh-old-1",
              data: {
                title: "Legacy Movie",
                titleLower: "legacy movie",
                mediaType: "movie",
                watchedAt: "2026-11-01T12:00:00Z",
                source: "plex",
                ids: { imdb: "tt0001", tmdb: "101", tvdb: null },
                syncAction: "watched",
                syncDispatchTelemetry: "Origin: plex\\nTarget emby status: success - OK",
                mediaKey: "movie:tmdb:101",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
          playbackProgress: [
            {
              id: "movie:tmdb:102",
              data: {
                mediaKey: "movie:tmdb:102",
                title: "Legacy Resume",
                mediaType: "movie",
                source: "plex",
                ids: { imdb: null, tmdb: "102", tvdb: null },
                positionMs: 30000,
                durationMs: 120000,
                progress: 25,
                updatedAt: now,
                syncDispatchTelemetry: "Origin: plex\\nTarget emby progress status: success - OK",
              },
            },
          ],
          manualWatchReviews: [
            {
              id: "rev-old-1",
              data: {
                media_key: "movie:tmdb:103",
                source: "plex",
                source_item_id: "item-103",
                title: "Legacy Review",
                media_type: "movie",
                source_fingerprint: "fp-old-1",
                media_json: JSON.stringify({ type: "movie", title: "Legacy Review", tmdb_id: "103" }),
                status: "pending",
                created_at: now,
                updated_at: now,
              },
            },
          ],
          activeSessions: [
            {
              id: "sess-old-1",
              data: {
                title: "Legacy Session",
                mediaType: "movie",
                source: "plex",
                progress: 50,
                offsetMs: 60000,
                durationMs: 120000,
                ids: { tmdb: "104" },
                updatedAt: now,
                expireAt: now + 60000,
              },
            },
          ],
          liveTrackingCache: [
            {
              id: "live-old-1",
              data: {
                title: "Legacy Live",
                sourcePlatform: "plex",
                lastProgress: 80,
                updatedAt: now,
                payload: { foo: "bar" },
                expireAt: now + 60000,
              },
            },
          ],
        },
      };

      for (const [name, docs] of Object.entries(oldBackup.collections)) {
        const result = backup.importCollectionBatch(name, docs, { reset: true });
        assert.equal(result.imported, docs.length);
      }

      const wh = db.prepare("SELECT * FROM watch_history WHERE id = 'wh-old-1'").get();
      // The old text is kept and read into JSON, marked as restored (decision 101).
      const restoredDispatch = JSON.parse(wh.sync_dispatch_json);
      assert.equal(restoredDispatch.restored, true);
      assert.deepEqual(restoredDispatch.targets.map(({ target, status, detail }) => [target, status, detail]), [["emby", "success", "OK"]]);
      assert.equal(wh.source_connection_id, "");
      assert.equal(wh.source_server_id, "");

      const pp = db.prepare("SELECT * FROM playback_progress WHERE media_key = 'movie:tmdb:102'").get();
      assert.equal(pp.sync_dispatch_json, null);
      assert.equal(pp.source_connection_id, "");
      assert.equal(pp.source_server_id, "");

      const rev = db.prepare("SELECT * FROM manual_watch_reviews WHERE id = 'rev-old-1'").get();
      assert.equal(rev.connection_id, "");
      assert.equal(rev.server_id, "");

      const sess = db.prepare("SELECT * FROM active_sessions WHERE id = 'sess-old-1'").get();
      assert.equal(sess.connection_id, "");
      assert.equal(sess.server_id, "");

      const live = db.prepare("SELECT * FROM live_tracking_cache WHERE session_id = 'live-old-1'").get();
      assert.equal(live.connection_id, "");
      assert.equal(live.server_id, "");

      const conn = repo.getMediaConnectionById("legacy-conn-1");
      assert.equal(conn.serverOwned, null);

      const loaded = await configStore.loadMediaConfig({ resolveConnections: false });
      assert.equal(loaded.plex.sync.preset, "source_only");
      // Hydrate without plex_legacy refresh by resolving connections manually:
      const hydrated = connCfg.hydrateRuntimeConnections(loaded, { activeConnections: [conn] });
      assert.equal(hydrated["legacy-conn-1"].sync.preset, "source_only");
      assert.equal(hydrated["legacy-conn-1"].upNextMirror, true);
      assert.equal(hydrated["legacy-conn-1"].ratingSync, "bidirectional");
      assert.equal(hydrated["legacy-conn-1"].pacing.profile, "fast");
      assert.equal(hydrated["legacy-conn-1"].historicalWatchedSync, true);

      db.close();
    `);

    // 2. New multi-server full backup round-trip & browser portable redaction
    await runInIsolatedDir(dataDirMulti, `
      import assert from "node:assert/strict";
      const { db } = await import("./server/src/db.js");
      const repo = await import("./server/src/utils/mediaConnectionRepo.js");
      const configStore = await import("./server/src/utils/configStore.js");
      const dataRepo = await import("./server/src/utils/dataRepo.js");
      const backup = await import("./server/src/utils/backup.js");
      const telemetry = await import("./server/src/utils/syncHistoryTelemetry.js");

      const plexDevice = repo.getOrCreatePlexAuthDevice({ deviceName: "Multi Backup Device" });
      const ownedConn = repo.saveMediaConnection({
        provider: "plex",
        baseUrl: "http://192.168.1.60:32400",
        serverId: "srv-owned-rt",
        serverName: "Owned RT",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "owned-secret-roundtrip",
        serverCredential: "owned-server-secret-roundtrip",
        serverOwned: true,
      });
      const sharedConn = repo.saveMediaConnection({
        provider: "plex",
        baseUrl: "http://192.168.1.61:32400",
        serverId: "srv-shared-rt",
        serverName: "Shared RT",
        authDeviceId: plexDevice.id,
        remoteUserId: "plex-user-1",
        remoteUsername: "Owner",
        authKind: "plex_legacy",
        credential: "shared-secret-roundtrip",
        serverCredential: "shared-server-secret-roundtrip",
        serverOwned: false,
      });

      await configStore.saveMediaConfig({
        tmdb: { apiKey: "tmdb-top-secret-key" },
        connections: {
          [ownedConn.id]: {
            sync: { preset: "bidirectional" },
            seerrInclude: true,
            pacing: { profile: "fast", fastLocal: true },
          },
          [sharedConn.id]: {
            sync: { preset: "source_only" },
            seerrInclude: false,
            ratingSync: "off",
            upNextMirror: false,
            forceSyncEnabled: false,
          },
        },
      });
      configStore.saveConnectionLibraryMonitoring(sharedConn.id, {
        serverId: "srv-shared-rt",
        serverName: "Shared RT",
        selectedIds: ["55"],
        selectedLibraries: [{ id: "55", name: "4K Movies" }],
      });

      const now = 1700000500000;
      db.prepare(\`
        INSERT INTO manual_watch_reviews (
          id, media_key, source, connection_id, server_id, source_item_id, title, media_type,
          source_fingerprint, media_json, status, created_at, updated_at
        ) VALUES ('rev-rt-1', 'movie:tmdb:801', 'plex', ?, 'srv-shared-rt', 'it-801', 'RT Review', 'movie', 'fp-rt-1', ?, 'pending', ?, ?)
      \`).run(sharedConn.id, JSON.stringify({ type: "movie", title: "RT Review", tmdb_id: "801" }), now, now);

      db.prepare(\`
        INSERT INTO active_sessions (
          id, title, media_type, source, connection_id, server_id, progress, offset_ms, duration_ms, updated_at, expire_at
        ) VALUES ('sess-rt-1', 'RT Session', 'movie', 'plex', ?, 'srv-owned-rt', 33.3, 40000, 120000, ?, ?)
      \`).run(ownedConn.id, now, now + 60000);

      db.prepare(\`
        INSERT INTO live_tracking_cache (
          session_id, title, source_platform, connection_id, server_id, last_progress, updated_at, expire_at
        ) VALUES ('live-rt-1', 'RT Live', 'plex', ?, 'srv-shared-rt', 66.6, ?, ?)
      \`).run(sharedConn.id, now, now + 60000);

      const wh = dataRepo.insertWatchRecordSync({
        title: "RT Watch",
        media_type: "movie",
        watched_at: "2026-12-02T10:00:00Z",
        source: "plex",
        tmdb_id: "802",
        sourceConnectionId: ownedConn.id,
        sourceServerId: "srv-owned-rt",
        syncDispatchTelemetry: {
          origin: "plex",
          originConnectionId: ownedConn.id,
          originServerId: "srv-owned-rt",
          action: "watched",
          media: "RT Watch",
          status: "success",
          targets: [
            { target: "plex", connectionId: sharedConn.id, serverId: "srv-shared-rt", serverName: "Shared RT", status: "success", detail: "Synced" },
          ],
        },
      });

      const savedRtProg = await dataRepo.upsertPlaybackProgress({
        title: "RT Progress",
        media_type: "movie",
        source: "plex",
        sourceConnectionId: sharedConn.id,
        sourceServerId: "srv-shared-rt",
        tmdb_id: "803",
        position_ms: 90000,
        duration_ms: 180000,
        progress: 50,
        syncDispatchTelemetry: {
          origin: "plex",
          originConnectionId: sharedConn.id,
          originServerId: "srv-shared-rt",
          action: "progress",
          media: "RT Progress",
          status: "success",
          targets: [
            { target: "plex", connectionId: ownedConn.id, serverId: "srv-owned-rt", serverName: "Owned RT", kind: "progress", status: "success", detail: "Synced" },
          ],
        },
      });

      const fullBackup = backup.getFullBackup("http://localhost:8787");

      // Browser portable export: excludes mediaConnections/mediaAuthDevices & redacts secrets while keeping per-connection settings
      const browserManifest = backup.backupManifest("http://localhost:8787");
      assert.equal(browserManifest.collections.includes("mediaConnections"), false);
      assert.equal(browserManifest.collections.includes("mediaAuthDevices"), false);
      assert.throws(() => backup.exportCollectionPage("mediaConnections", { browserSafe: true }), /not available in browser portable exports/);
      const browserSettingsPage = backup.exportCollectionPage("settings", { browserSafe: true });
      const browserMediaConfig = browserSettingsPage.documents.find((d) => d.id === "mediaConfig");
      assert.ok(browserMediaConfig);
      assert.equal(browserMediaConfig.data.__plektRedactedSecrets, true);
      assert.equal(JSON.stringify(browserMediaConfig.data).includes("tmdb-top-secret-key"), false);
      assert.equal(JSON.stringify(browserMediaConfig.data).includes("owned-secret-roundtrip"), false);
      assert.equal(browserMediaConfig.data.connections[sharedConn.id].sync.preset, "source_only");
      assert.equal(browserMediaConfig.data.connections[sharedConn.id].seerrInclude, false);
      assert.deepEqual(browserMediaConfig.data.connections[sharedConn.id].libraryMonitoring?.selectedIds, ["55"]);

      // Clear tables and restore full backup via importCollectionBatch
      db.exec(\`
        DELETE FROM media_connections;
        DELETE FROM media_auth_devices;
        DELETE FROM settings;
        DELETE FROM manual_watch_reviews;
        DELETE FROM active_sessions;
        DELETE FROM live_tracking_cache;
        DELETE FROM watch_history;
        DELETE FROM playback_progress;
      \`);

      const restoreOrder = [
        "mediaAuthDevices",
        "mediaConnections",
        "settings",
        "manualWatchReviews",
        "activeSessions",
        "liveTrackingCache",
        "watchHistory",
        "playbackProgress",
      ];
      for (const name of restoreOrder) {
        const docs = fullBackup.collections[name] || [];
        backup.importCollectionBatch(name, docs, { reset: true });
      }

      const restoredConnections = repo.listMediaConnections({ includeCredential: true });
      assert.equal(restoredConnections.length, 2);
      const restoredOwned = repo.getMediaConnectionById(ownedConn.id, { includeCredential: true });
      const restoredShared = repo.getMediaConnectionById(sharedConn.id, { includeCredential: true });
      assert.equal(restoredOwned.serverOwned, true);
      assert.equal(restoredOwned.serverCredential, "owned-server-secret-roundtrip");
      assert.equal(restoredShared.serverOwned, false);
      assert.equal(restoredShared.serverCredential, "shared-server-secret-roundtrip");

      const restoredConfig = await configStore.loadMediaConfig();
      assert.equal(restoredConfig.connections[ownedConn.id].pacing.fastLocal, true);
      assert.equal(restoredConfig.connections[ownedConn.id].seerrInclude, true);
      assert.equal(restoredConfig.connections[sharedConn.id].sync.preset, "source_only");
      assert.equal(restoredConfig.connections[sharedConn.id].seerrInclude, false);
      assert.equal(restoredConfig.connections[sharedConn.id].ratingSync, "off");
      assert.equal(restoredConfig.connections[sharedConn.id].upNextMirror, false);
      assert.equal(restoredConfig.connections[sharedConn.id].forceSyncEnabled, false);
      assert.deepEqual(restoredConfig.connections[sharedConn.id].libraryMonitoring?.selectedIds, ["55"]);

      assert.deepEqual(
        db.prepare("SELECT connection_id, server_id FROM manual_watch_reviews WHERE id = 'rev-rt-1'").get(),
        { connection_id: sharedConn.id, server_id: "srv-shared-rt" },
      );
      assert.deepEqual(
        db.prepare("SELECT connection_id, server_id FROM active_sessions WHERE id = 'sess-rt-1'").get(),
        { connection_id: ownedConn.id, server_id: "srv-owned-rt" },
      );
      assert.deepEqual(
        db.prepare("SELECT connection_id, server_id FROM live_tracking_cache WHERE session_id = 'live-rt-1'").get(),
        { connection_id: sharedConn.id, server_id: "srv-shared-rt" },
      );

      const restoredWh = db.prepare("SELECT * FROM watch_history WHERE id = ?").get(wh.id);
      assert.equal(restoredWh.source_connection_id, ownedConn.id);
      assert.equal(restoredWh.source_server_id, "srv-owned-rt");
      assert.ok(restoredWh.sync_dispatch_json);
      assert.equal(telemetry.isTargetFulfilled(restoredWh, "plex", { connectionId: sharedConn.id }), true);
      assert.equal(telemetry.parseDispatchTelemetry(restoredWh).originConnectionId, ownedConn.id);

      const restoredPp = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(savedRtProg.media_key);
      assert.equal(restoredPp.source_connection_id, sharedConn.id);
      assert.equal(restoredPp.source_server_id, "srv-shared-rt");
      assert.ok(restoredPp.sync_dispatch_json);
      assert.equal(telemetry.isTargetFulfilled(restoredPp, "plex", { connectionId: ownedConn.id, progress: true }), true);
      assert.equal(telemetry.parseDispatchTelemetry(restoredPp).originConnectionId, sharedConn.id);

      db.close();
    `);
  } finally {
    cleanupTempDir(dataDirLegacy);
    cleanupTempDir(dataDirMulti);
  }
});
