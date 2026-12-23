import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-rename-rollback-");
const { ensureTenantDataDir, loadUsersRegistry, renameUserAccount, renameWithRetry, saveUsersRegistry } = await import("../server/src/utils/tenancy.js");
const folder = (name) => path.join(dataDir, "users", name);
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

test.beforeEach(() => {
  fs.rmSync(path.join(dataDir, "users"), { recursive: true, force: true });
  saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }] }, dataDir);
  ensureTenantDataDir("bob", dataDir);
  fs.writeFileSync(path.join(folder("bob"), "note.txt"), "bob's data");
});

test("a rename that meets a briefly locked file tries again; a lasting lock or another error is reported", () => {
  let calls = 0;
  renameWithRetry("a", "b", { rename: () => { calls += 1; if (calls < 3) fail("EPERM"); } });
  assert.equal(calls, 3);
  calls = 0;
  assert.throws(() => renameWithRetry("a", "b", { rename: () => { calls += 1; fail("EBUSY"); } }), { code: "EBUSY" });
  assert.equal(calls, 6);
  calls = 0;
  assert.throws(() => renameWithRetry("a", "b", { rename: () => { calls += 1; fail("ENOENT"); } }), { code: "ENOENT" });
  assert.equal(calls, 1);
});

test("a rename moves the folder and the name together", () => {
  assert.equal(renameUserAccount({ dataDir, name: "bob", newName: "robert" }).status, 200);
  assert.equal(fs.readFileSync(path.join(folder("robert"), "note.txt"), "utf8"), "bob's data");
  assert.equal(fs.existsSync(folder("bob")), false);
  assert.deepEqual(loadUsersRegistry(dataDir).users.map((user) => user.name), ["robert"]);
});

test("if the new name cannot be saved the folder goes back and the error is reported", () => {
  const result = renameUserAccount({ dataDir, name: "bob", newName: "robert", saveRegistry: () => fail("EPERM") });
  assert.equal(result.status, 500);
  assert.equal(result.body.code, "RENAME_NOT_SAVED");
  assert.match(result.body.error, /EPERM.*Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(folder("bob"), "note.txt"), "utf8"), "bob's data");
  assert.equal(fs.existsSync(folder("robert")), false);
  assert.deepEqual(loadUsersRegistry(dataDir).users.map((user) => user.name), ["bob"]);
  assert.equal(renameUserAccount({ dataDir, name: "bob", newName: "robert" }).status, 200, "and it can be tried again");
});
