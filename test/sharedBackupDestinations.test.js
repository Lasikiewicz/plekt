// Shared backup destinations with per-user subfolders
// (plan/active/shared-backup-destinations).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { makeTempDataDir, setUserAdministratorForTest } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-shared-backups-");
const remoteDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}-remote`);
fs.mkdirSync(remoteDir, { recursive: true });

const { db } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { openTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { addUserAccount, setUserAdministrator, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { destinationWithSubfolder } = await import("../server/src/utils/backupDestinations/index.js");
const { backupFolderKey, saveUserBackupSchedule } = await import("../server/src/utils/sharedBackupScope.js");
const {
  createWatchHistoryBackup,
  deleteRemoteBackup,
  listRemoteBackups,
  loadBackupDestinations,
  pullRemoteBackupToLocal,
  pushBackupToRemotes,
  restoreWatchHistoryBackup,
  runScheduledWatchBackup,
  saveBackupDestination,
  saveWatchBackupConfig,
} = await import("../server/src/utils/watchHistoryBackups.js");
const { handleWatchBackups } = await import("../server/src/routes/backups.js");

function makeReq({ method = "GET", query = {}, body = null, cookies = {} } = {}) {
  const headers = { host: "localhost:5055", origin: "http://localhost:5055" };
  return {
    method,
    headers,
    query,
    body: body ? Buffer.from(JSON.stringify(body)) : null,
    cookies,
    get(name) { return headers[String(name).toLowerCase()]; },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    cookies: {},
    body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
    cookie(name, value) { this.cookies[name] = value; return this; },
    getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = typeof payload === "string" ? JSON.parse(payload) : payload; return this; },
    end() { return this; },
  };
}

function tenant(name) {
  const dir = path.join(dataDir, "users", name);
  return { name, role: "user", dataDir: dir, db: openTenantDatabase(dir) };
}

function asUser(name, fn) {
  return runWithUserContext(tenant(name), fn);
}

function writeLocalBackup(dir, stamp) {
  const name = `plekt-watch-history-${stamp}.json.gz`;
  const document = { format: "plekt-watch-history-backup", version: 1, watchHistory: [], playstate: [], playbackProgress: [] };
  fs.mkdirSync(dir, { recursive: true });
  const absolute = path.join(dir, name);
  fs.writeFileSync(absolute, zlib.gzipSync(JSON.stringify(document)));
  return { name, absolute };
}

const remoteFiles = (...parts) => {
  const dir = path.join(remoteDir, ...parts);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json.gz")).sort() : [];
};

let destinationId = "";

test("admin destinations are shared with every user, secrets included", async () => {
  const saved = saveBackupDestination({ type: "folder", label: "NAS", enabled: true, settings: { path: remoteDir } });
  destinationId = saved.id;
  saveBackupDestination({ type: "webdav", label: "DAV", enabled: false, settings: { url: "https://dav.example.test/" }, secrets: { password: "dav-secret" } });
  await asUser("alice", () => {
    const list = loadBackupDestinations();
    assert.deepEqual(list.map((item) => item.label), ["NAS", "DAV"]);
    assert.equal(list.find((item) => item.label === "DAV").secrets.password, "dav-secret");
  });
});

test("destinationWithSubfolder points every destination type at the user's folder", () => {
  const scoped = (type, settings) => destinationWithSubfolder({ type, settings }, "alice").settings;
  assert.equal(scoped("folder", { path: remoteDir }).path, path.join(remoteDir, "alice"));
  assert.equal(scoped("s3", { prefix: "plekt/" }).prefix, "plekt/alice");
  assert.equal(scoped("backblaze", {}).prefix, "alice");
  assert.equal(scoped("webdav", { directory: "/Backups/" }).directory, "Backups/alice");
  assert.equal(scoped("onedrive", { folder: "Plekt" }).folder, "Plekt/alice");
  assert.equal(scoped("dropbox", {}).folder, "/Plekt Backups/alice");
  assert.equal(scoped("dropbox", { folder: "Custom/" }).folder, "/Custom/alice");
  assert.throws(() => destinationWithSubfolder({ type: "folder", settings: { path: remoteDir } }, "../evil"), /Invalid backup folder name/);
});

test("uploads land in each user's own subfolder and listings stay separate", async () => {
  // A file left at the top of the folder by a build before per-user subfolders.
  writeLocalBackup(remoteDir, "20250101T000000Z");

  const adminLocal = writeLocalBackup(path.join(dataDir, "scratch-admin"), "20260101T000000Z");
  await pushBackupToRemotes(adminLocal.absolute, adminLocal.name, 7, { destinationId });
  const adminKey = backupFolderKey();
  assert.ok(adminKey);
  assert.deepEqual(remoteFiles(adminKey), [adminLocal.name]);

  await asUser("alice", async () => {
    const local = writeLocalBackup(path.join(dataDir, "scratch-alice"), "20260101T000000Z");
    const [status] = await pushBackupToRemotes(local.absolute, local.name, 7, { destinationId });
    assert.equal(status.status, "success");
    assert.equal(backupFolderKey(), "alice");
    const listed = await listRemoteBackups(destinationId);
    assert.deepEqual(listed.map((file) => file.name), [local.name], "a user sees only their own subfolder");
  });
  assert.deepEqual(remoteFiles("alice"), ["plekt-watch-history-20260101T000000Z.json.gz"]);

  const adminListed = await listRemoteBackups(destinationId);
  assert.deepEqual(
    adminListed.map((file) => [file.name, Boolean(file.earlier)]).sort(),
    [["plekt-watch-history-20250101T000000Z.json.gz", true], [adminLocal.name, false]],
    "the admin sees their subfolder and the earlier top-level files, never another user's",
  );
});

test("retention stays inside a subfolder; the admin's ages out earlier files first", async () => {
  await asUser("alice", async () => {
    for (const stamp of ["20260102T000000Z", "20260103T000000Z"]) {
      const local = writeLocalBackup(path.join(dataDir, "scratch-alice"), stamp);
      await pushBackupToRemotes(local.absolute, local.name, 2, { destinationId });
    }
  });
  assert.deepEqual(remoteFiles("alice"), [
    "plekt-watch-history-20260102T000000Z.json.gz",
    "plekt-watch-history-20260103T000000Z.json.gz",
  ]);
  assert.ok(remoteFiles().includes("plekt-watch-history-20250101T000000Z.json.gz"), "a user's retention never touches earlier files");

  const adminKey = backupFolderKey();
  const next = writeLocalBackup(path.join(dataDir, "scratch-admin"), "20260102T000000Z");
  await pushBackupToRemotes(next.absolute, next.name, 2, { destinationId });
  assert.deepEqual(remoteFiles(), [], "the oldest (earlier) file is pruned first");
  assert.equal(remoteFiles(adminKey).length, 2);
  assert.equal(remoteFiles("alice").length, 2, "admin retention never touches a user's subfolder");
});

test("a renamed user keeps their folder; a new user with the old name gets another", async () => {
  // Rename moves the user's data folder, so the stored key travels with it.
  const aliceDir = path.join(dataDir, "users", "alice");
  await runWithUserContext({ name: "alicia", role: "user", dataDir: aliceDir, db: openTenantDatabase(aliceDir) }, () => {
    assert.equal(backupFolderKey(), "alice");
  });
  await runWithUserContext({ name: "alice", role: "user", dataDir: path.join(dataDir, "users", "alice-new"), db: openTenantDatabase(path.join(dataDir, "users", "alice-new")) }, () => {
    assert.equal(backupFolderKey({ assign: true }), "alice-2");
  });
});

test("a user restores their own remote backup without touching the admin's data", async () => {
  db.prepare("INSERT INTO watch_history (id, title, media_type, watched_at, source) VALUES (?, ?, ?, ?, ?)")
    .run("admin-row", "Admin Movie", "movie", "2026-01-01T00:00:00.000Z", "test");
  await asUser("alice", async () => {
    const real = await createWatchHistoryBackup({ reason: "test" });
    const realPath = path.join(dataDir, "users", "alice", "backups", "watch-history", real.name);
    await pushBackupToRemotes(realPath, real.name, 7, { destinationId });
    fs.rmSync(realPath);
    const pulled = await pullRemoteBackupToLocal(destinationId, real.name);
    assert.ok(fs.existsSync(path.join(dataDir, "users", "alice", "backups", "watch-history", pulled.name)));
    await restoreWatchHistoryBackup(pulled.name, { mode: "replace", dryRun: false });
    // Alice's own 20260101 file was pruned; the admin's file of that name is not hers.
    await assert.rejects(() => pullRemoteBackupToLocal(destinationId, "plekt-watch-history-20260101T000000Z.json.gz"), /not found/);
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE id = 'admin-row'").get().n, 1);
});

test("the admin can delete a user's remote backup but cannot reach other folders by name", async () => {
  await asUser("alice", async () => {
    await deleteRemoteBackup(destinationId, "plekt-watch-history-20260102T000000Z.json.gz");
  });
  assert.ok(!remoteFiles("alice").includes("plekt-watch-history-20260102T000000Z.json.gz"));
  // The admin's own context has no file of that name, so Alice's copy is out of reach.
  await assert.rejects(() => deleteRemoteBackup(destinationId, "plekt-watch-history-20260103T000000Z.json.gz"), /not found/);
  assert.ok(remoteFiles("alice").includes("plekt-watch-history-20260103T000000Z.json.gz"));
});

test("the shared schedule runs for every user unless the admin leaves them out", async () => {
  saveWatchBackupConfig({ enabled: true, time: "00:00", retention: 7 });
  await asUser("bob", async () => {
    assert.ok(await runScheduledWatchBackup(), "bob follows the admin's schedule");
  });
  await asUser("carol", async () => {
    saveUserBackupSchedule({ excluded: true });
    assert.equal(await runScheduledWatchBackup(), null);
  });
});

test("route: users get a status-only view; destination and file controls are install-admin only", async () => {
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  addUserAccount({ dataDir, name: "dave", password: "DavePassword123!" });
  addUserAccount({ dataDir, name: "erin", password: "ErinPassword123!" });
  setUserAdministratorForTest(setUserAdministrator, { dataDir, name: "erin", administrator: true });
  const cookie = (token) => ({ [sessionCookieName()]: token });
  const userCookies = cookie(signSession("dave", { role: "user", activeUser: "dave" }));
  const promotedCookies = cookie(signSession("erin", { activeUser: "erin" }));
  const installCookies = cookie(signSession("rootadmin"));
  const call = async (context, cookies, options) => {
    const res = makeRes();
    await runWithUserContext(context, () => handleWatchBackups(makeReq({ cookies, ...options }), res));
    return res;
  };
  const dave = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const erin = { name: "erin", role: "user", dataDir: tenantDataDir("erin", dataDir) };

  const status = await call(dave, userCookies, {});
  assert.equal(status.statusCode, 200);
  const nas = status.body.destinations.find((item) => item.label === "NAS");
  assert.deepEqual(Object.keys(nas.settings), ["backupWatchHistory"], "no paths or endpoints for users");
  assert.equal(status.body.backupsDir, undefined);

  for (const action of ["save-destination", "configure", "delete-backup", "set-user-schedule", "test-destination"]) {
    const res = await call(dave, userCookies, { method: "POST", body: { action, destinationId, filename: "x" } });
    assert.equal(res.statusCode, 403, `user ${action}`);
    const promoted = await call(erin, promotedCookies, { method: "POST", body: { action, destinationId, filename: "x" } });
    assert.equal(promoted.statusCode, 403, `promoted admin ${action}`);
  }
  const download = await call(dave, userCookies, { query: { download: "plekt-watch-history-20260101T000000Z.json.gz" } });
  assert.equal(download.statusCode, 403);

  const created = await call(dave, userCookies, { method: "POST", body: { action: "create" } });
  assert.equal(created.statusCode, 200, "users can back up now");
  assert.ok(fs.existsSync(path.join(dave.dataDir, "backups", "watch-history", created.body.backup.name || created.body.backup.filename)));

  const optOut = await call(dave, installCookies, { method: "POST", body: { action: "set-user-schedule", excluded: true } });
  assert.equal(optOut.statusCode, 200, "the install admin controls a user's schedule from /u/<name>");
  assert.equal(optOut.body.schedule.excluded, true);

  const rootByPromoted = await call({ name: "rootadmin", role: "admin", dataDir }, promotedCookies, {});
  assert.equal(rootByPromoted.statusCode, 403, "a promoted admin cannot reach the install admin's own backups");
});
