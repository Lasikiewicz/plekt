// Personal backups with chosen contents (plan/active/personal-backups).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { makeTempDataDir, setUserAdministratorForTest } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-personal-backups-");

const { db } = await import("../server/src/db.js");
const { runWithUserContext } = await import("../server/src/utils/userContext.js");
const { openTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { addUserAccount, setUserAdministrator, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { handleAuthClaim, signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { getWatchlistRestoreState } = await import("../server/src/utils/personalWatchlistRepository.js");
const {
  PERSONAL_BACKUP_SECTIONS,
  backupSectionsStatus,
  saveSharedBackupSections,
  saveUserBackupSections,
} = await import("../server/src/utils/personalBackupSections.js");
const {
  createWatchHistoryBackup,
  importWatchHistoryBackupFile,
  restoreWatchHistoryBackup,
  verifyWatchBackup,
} = await import("../server/src/utils/watchHistoryBackups.js");
const { handleWatchBackups } = await import("../server/src/routes/backups.js");

function tenant(name) {
  const dir = path.join(dataDir, "users", name);
  return { name, role: "user", dataDir: dir, db: openTenantDatabase(dir) };
}
const asUser = (name, fn) => runWithUserContext(tenant(name), fn);

function readDocument(user, name) {
  const file = path.join(dataDir, "users", user, "backups", "watch-history", name);
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
}

const now = Date.now();
const count = (table, where = "1 = 1") => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

function seedPersonalData() {
  db.prepare("INSERT INTO personal_ratings (media_key, media_type, title, rating, created_at, updated_at) VALUES (?, 'movie', ?, ?, ?, ?)")
    .run("tmdb:movie:1", "Rated Movie", 8, now, now);
  db.prepare("INSERT INTO personal_watchlist (media_key, media_type, title, created_at, updated_at) VALUES (?, 'movie', ?, ?, ?)")
    .run("tmdb:movie:2", "Wanted Movie", now, now);
  db.prepare("INSERT INTO personal_lists (id, name, created_at, updated_at) VALUES ('list-1', 'Weekend', ?, ?)").run(now, now);
  db.prepare("INSERT INTO personal_list_items (list_id, media_key, media_type, title, created_at, updated_at) VALUES ('list-1', 'tmdb:movie:3', 'movie', 'Listed Movie', ?, ?)")
    .run(now, now);
  db.prepare("INSERT INTO personal_list_targets (list_id, provider, remote_playlist_id, created_at, updated_at) VALUES ('list-1', 'plex', 'remote-9', ?, ?)")
    .run(now, now);
  db.prepare("INSERT INTO recommendation_exclusions (media_type, tmdb_id, title, excluded_at) VALUES ('movie', '4', 'Not For Me', ?)").run(now);
  db.prepare("INSERT INTO settings (id, data, updated_at) VALUES ('plexConfig', ?, ?)").run(JSON.stringify({ token: "very-secret-token" }), now);
}

test("the shared choice starts with all four sections and a user can be given their own", async () => {
  assert.deepEqual(backupSectionsStatus().shared, PERSONAL_BACKUP_SECTIONS);
  await asUser("pat", () => {
    assert.deepEqual(backupSectionsStatus(), {
      available: PERSONAL_BACKUP_SECTIONS,
      shared: PERSONAL_BACKUP_SECTIONS,
      override: null,
      effective: PERSONAL_BACKUP_SECTIONS,
    });
    assert.deepEqual(saveUserBackupSections(["watchlist", "bogus", "ratings"]), ["ratings", "watchlist"]);
    assert.deepEqual(backupSectionsStatus().effective, ["ratings", "watchlist"]);
    assert.equal(saveUserBackupSections(null), null);
    assert.deepEqual(backupSectionsStatus().effective, PERSONAL_BACKUP_SECTIONS, "clearing the override follows the shared choice");
  });
  saveSharedBackupSections(["upNext"]);
  await asUser("pat", () => assert.deepEqual(backupSectionsStatus().effective, ["upNext"], "users follow the admin's shared choice"));
  saveSharedBackupSections(PERSONAL_BACKUP_SECTIONS);
});

test("a backup holds the chosen sections, never credentials or provider links, and restore replaces them", async () => {
  await asUser("pat", async () => {
    seedPersonalData();
    const backup = await createWatchHistoryBackup({ reason: "test" });
    const document = readDocument("pat", backup.name);
    assert.equal(document.version, 2);
    assert.deepEqual(document.sections, PERSONAL_BACKUP_SECTIONS);
    assert.equal(document.counts.ratings, 1);
    const text = JSON.stringify(document);
    assert.ok(!text.includes("very-secret-token"), "no settings or credentials");
    assert.ok(!text.includes("remote-9") && !text.includes("personal_list_targets"), "no playlist provider links");
    assert.equal(verifyWatchBackup(backup.name).counts.lists, 2, "one playlist and one item");

    // Change everything, then restore the backup.
    db.prepare("UPDATE personal_ratings SET rating = 3").run();
    db.prepare("INSERT INTO personal_ratings (media_key, media_type, title, rating, created_at, updated_at) VALUES ('tmdb:movie:7', 'movie', 'Later', 5, ?, ?)").run(now, now);
    db.prepare("DELETE FROM personal_watchlist").run();
    db.prepare("INSERT INTO personal_lists (id, name, created_at, updated_at) VALUES ('list-2', 'Newer', ?, ?)").run(now, now);
    db.prepare("DELETE FROM recommendation_exclusions").run();

    const dry = await restoreWatchHistoryBackup(backup.name, { mode: "replace", dryRun: true });
    assert.equal(dry.personal.watchlist, 1, "a dry run reports the personal sections");
    await restoreWatchHistoryBackup(backup.name, { mode: "replace", dryRun: false });

    assert.deepEqual(db.prepare("SELECT media_key, rating FROM personal_ratings").all(), [{ media_key: "tmdb:movie:1", rating: 8 }]);
    assert.equal(count("personal_watchlist"), 1);
    assert.equal(getWatchlistRestoreState().pending, true, "the restored watchlist waits for Publish restored watchlist");
    assert.deepEqual(db.prepare("SELECT id FROM personal_lists ORDER BY id").all().map((row) => row.id), ["list-1"]);
    assert.equal(count("personal_list_items"), 1);
    assert.equal(count("personal_list_targets"), 0, "playlists come back unlinked");
    assert.equal(count("recommendation_exclusions"), 1);
  });
});

test("unticked sections are left out and left alone on restore; watch-history-only files stay version 1", async () => {
  await asUser("quinn", async () => {
    seedPersonalData();
    saveUserBackupSections(["ratings"]);
    const ratingsOnly = await createWatchHistoryBackup({ reason: "test" });
    const document = readDocument("quinn", ratingsOnly.name);
    assert.deepEqual(document.sections, ["ratings"]);
    assert.deepEqual(Object.keys(document.data.personal), ["ratings"]);

    saveUserBackupSections([]);
    const plain = await createWatchHistoryBackup({ reason: "test" });
    const plainDocument = readDocument("quinn", plain.name);
    assert.equal(plainDocument.version, 1);
    assert.equal(plainDocument.data.personal, undefined);

    db.prepare("DELETE FROM personal_ratings").run();
    await restoreWatchHistoryBackup(plain.name, { mode: "replace", dryRun: false });
    assert.equal(count("personal_ratings"), 0, "a file without ratings leaves them as they are");
    assert.equal(count("personal_list_targets"), 1, "a file without playlists keeps their links");
    await restoreWatchHistoryBackup(ratingsOnly.name, { mode: "replace", dryRun: false });
    assert.equal(count("personal_ratings"), 1);
    assert.equal(count("personal_list_targets"), 1);
  });
});

test("uploaded files with unknown sections or tables are refused", async () => {
  await asUser("quinn", () => {
    const data = { watchHistory: [], playstate: [], playbackProgress: [], personal: { ratings: { settings: [{ id: "x" }] } } };
    const dataChecksum = createHash("sha256").update(Buffer.from(JSON.stringify(data), "utf8")).digest("hex");
    const body = { format: "plekt-watch-history-backup", version: 2, data, dataChecksum };
    const buffer = zlib.gzipSync(JSON.stringify(body));
    assert.throws(() => importWatchHistoryBackupFile({ filename: "x.json.gz", buffer }), /section ratings is invalid/);
  });
});

test("route: only the install admin changes the shared or a user's sections", async () => {
  const makeReq = ({ method = "GET", body = null, cookies = {} } = {}) => {
    const headers = { host: "localhost:5055", origin: "http://localhost:5055" };
    return { method, headers, query: {}, body: body ? Buffer.from(JSON.stringify(body)) : null, cookies, get(name) { return headers[String(name).toLowerCase()]; } };
  };
  const makeRes = () => ({
    statusCode: 200, headers: {}, cookies: {}, body: null,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
    cookie(name, value) { this.cookies[name] = value; return this; },
    getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = typeof payload === "string" ? JSON.parse(payload) : payload; return this; },
    end() { return this; },
  });
  const claimRes = makeRes();
  await handleAuthClaim(makeReq({ method: "POST", body: { username: "rootadmin", password: "SuperSecretPass123!", confirmPassword: "SuperSecretPass123!" } }), claimRes);
  assert.equal(claimRes.statusCode, 200);
  addUserAccount({ dataDir, name: "dave", password: "DavePassword123!" });
  addUserAccount({ dataDir, name: "erin", password: "ErinPassword123!" });
  setUserAdministratorForTest(setUserAdministrator, { dataDir, name: "erin", administrator: true });
  const cookie = (token) => ({ [sessionCookieName()]: token });
  const dave = { name: "dave", role: "user", dataDir: tenantDataDir("dave", dataDir) };
  const erin = { name: "erin", role: "user", dataDir: tenantDataDir("erin", dataDir) };
  const call = async (context, cookies, body) => {
    const res = makeRes();
    await runWithUserContext(context, () => handleWatchBackups(makeReq({ method: body ? "POST" : "GET", cookies, body }), res));
    return res;
  };
  const users = [
    [dave, cookie(signSession("dave", { role: "user", activeUser: "dave" }))],
    [erin, cookie(signSession("erin", { activeUser: "erin" }))],
  ];
  for (const [context, cookies] of users) {
    for (const action of ["set-default-sections", "set-user-sections"]) {
      const res = await call(context, cookies, { action, sections: [] });
      assert.equal(res.statusCode, 403, `${context.name} ${action}`);
    }
    const status = await call(context, cookies, null);
    assert.deepEqual(status.body.sections.effective, PERSONAL_BACKUP_SECTIONS, "users can read their sections");
  }
  const installCookies = cookie(signSession("rootadmin"));
  const own = await call(dave, installCookies, { action: "set-user-sections", sections: ["lists"] });
  assert.equal(own.statusCode, 200);
  assert.deepEqual(own.body.sections, ["lists"]);
  const shared = await call(dave, installCookies, { action: "set-default-sections", sections: ["ratings"] });
  assert.equal(shared.statusCode, 200);
  assert.deepEqual(backupSectionsStatus().shared, ["ratings"], "the shared choice is stored for the install admin");
  const bad = await call(dave, installCookies, { action: "set-default-sections" });
  assert.equal(bad.statusCode, 400);
});
