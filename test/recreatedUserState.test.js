import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDataDir } from "./helpers.js";

const root = makeTempDataDir("recreated-user-");
const { db, bumpDataVersion, getDataVersion } = await import("../server/src/db.js");
const { runWithUserContext, getUserContext } = await import("../server/src/utils/userContext.js");
const { addUserAccount, removeUserAccount, renameUserAccount, tenantDataDir } = await import("../server/src/utils/tenancy.js");
const { createPerUserState } = await import("../server/src/utils/perUserState.js");
const { closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
const { forgetWithUserFolder } = await import("../server/src/utils/userFolders.js");
const { mergeNextAiringCacheEntries, readNextAiringCache } = await import("../server/src/utils/nextAiringCache.js");
const { getUpNextCacheSnapshot } = await import("../server/src/utils/upNextCache.js");
const { getCachedHistory, queryWatchHistory, queryWatchHistoryPreview } = await import("../server/src/utils/dataRepo.js");

const as = (name, work) => runWithUserContext({ name, dataDir: tenantDataDir(name, root), role: "user" }, work);
const add = (name) => assert.equal(addUserAccount({ dataDir: root, name, withoutPassword: true }).status, 201);
const remove = (name, deleteData = true) => assert.equal(removeUserAccount({ dataDir: root, name, deleteData }).status, 200);
const insert = db.prepare("INSERT INTO watch_history (id, title, media_type, watched_at, source, sync_action, created_at) VALUES (?, ?, 'movie', '2025-01-01T00:00:00.000Z', 'plex', 'watched', 1)");
const watch = (name, title) => as(name, () => { insert.run(title, title); bumpDataVersion("test"); });
const titles = (name) => as(name, async () => (await getCachedHistory()).map((row) => row.title));
const previewTitles = (name) => as(name, async () => (await queryWatchHistoryPreview()).map((row) => row.title));

test.after(() => db.close());

test("a user recreated under the same name starts empty and nobody else is touched", async () => {
  add("bob"); add("alice");
  watch("bob", "Bob film"); watch("alice", "Alice film");
  assert.deepEqual([await titles("bob"), await previewTitles("bob")], [["Bob film"], ["Bob film"]]);
  const aliceRows = await as("alice", () => getCachedHistory());
  const aliceVersion = as("alice", () => getDataVersion({ fresh: true }));

  remove("bob");
  add("bob");
  assert.deepEqual(await titles("bob"), []);
  assert.deepEqual(await previewTitles("bob"), []);
  assert.equal(as("bob", () => getDataVersion()), as("bob", () => db.prepare("SELECT version FROM cache_versions WHERE id = 'history'").get().version));

  assert.equal(await as("alice", () => getCachedHistory()), aliceRows, "the other user's rows stay in memory");
  assert.equal(as("alice", () => getDataVersion({ fresh: true })), aliceVersion);
});

test("a user added again over a folder deleted by hand starts empty", async () => {
  add("carl");
  watch("carl", "Carl film");
  assert.deepEqual(await titles("carl"), ["Carl film"]);
  remove("carl", false);
  fs.rmSync(tenantDataDir("carl", root), { recursive: true, force: true });
  add("carl");
  assert.deepEqual(await titles("carl"), []);
});

test("a rename frees the old name and carries the history to the new one", async () => {
  add("dora");
  watch("dora", "Dora film");
  await titles("dora");
  assert.equal(renameUserAccount({ dataDir: root, name: "dora", newName: "dorothy", beforeFolderMove: closeTenantDatabase }).status, 200);
  add("dora");
  assert.deepEqual([await titles("dora"), await titles("dorothy")], [[], ["Dora film"]]);
});

test("work still running for a removed user cannot fill the new user's state", async () => {
  const state = createPerUserState(() => ({ value: "" }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  add("erin");
  let upNextBuilds = 0;
  const running = as("erin", async () => {
    state().value = "old";
    const upNext = getUpNextCacheSnapshot(async () => { upNextBuilds += 1; await gate; return { items: [{ id: "old", media_key: "old", media_type: "movie", title: "Old" }], sourceStatus: [] }; });
    await gate;
    state().value = "late";
    // Nested work and a context handed on stay with the removed user too.
    await runWithUserContext(getUserContext(), async () => { state().value = "handed on"; });
    await as("erin", async () => { state().value = "nested"; });
    await mergeNextAiringCacheEntries([{ key: "tv_1", title: "Old" }]);
    await upNext;
  });
  while (!upNextBuilds) await new Promise((resolve) => setImmediate(resolve));
  remove("erin");
  add("erin");
  release();
  await running;
  assert.equal(as("erin", () => state().value), "");
  const folder = tenantDataDir("erin", root);
  assert.deepEqual(["next-airing-cache.json", "up-next-cache.json"].filter((name) => fs.existsSync(path.join(folder, name))), []);
  assert.deepEqual(await as("erin", async () => (await readNextAiringCache()).entries), {});
});

test("maps keyed by folder or name lose only the removed user's entries", () => {
  add("fred"); add("fred2");
  const folder = tenantDataDir("fred", root);
  const other = tenantDataDir("fred2", root);
  const keysFor = (dir) => [dir, `${dir}|1`, JSON.stringify([dir, "silo", "1"]), path.basename(dir)];
  const map = new Map([...keysFor(folder), ...keysFor(other)].map((key) => [key, true]));
  forgetWithUserFolder(map);
  remove("fred");
  assert.deepEqual([...map.keys()], keysFor(other));
});

test("a user database keeps a journal limit like the administrator's", () => {
  add("gina");
  assert.equal(as("gina", () => db.pragma("journal_size_limit", { simple: true })), 16 * 1024 * 1024);
});

test("a rename that fails leaves the user's running work in charge", () => {
  const state = createPerUserState(() => ({ running: false }));
  add("nora");
  as("nora", () => { state().running = true; });
  const saveRegistry = () => { throw new Error("disk"); };
  assert.equal(renameUserAccount({ dataDir: root, name: "nora", newName: "norma", beforeFolderMove: closeTenantDatabase, saveRegistry }).status, 500);
  assert.equal(as("nora", () => state().running), true);
});

test("dropping a removed user's entry tells its owner first, and nobody else's", () => {
  add("owen"); add("petra");
  const tokens = new Map(["owen", "petra"].map((name) => [`${tenantDataDir(name, root)}|plex`, { cancelled: false }]));
  const [owen, petra] = [...tokens.values()];
  forgetWithUserFolder(tokens, (token) => { token.cancelled = true; });
  remove("owen");
  assert.deepEqual([owen.cancelled, petra.cancelled, tokens.size], [true, false, 1]);
});

test("a negative or fractional limit cuts the deduplicated history as a plain slice does", async () => {
  add("quinn");
  for (const title of ["One", "Two", "Three", "Four"]) watch("quinn", title);
  const page = (limit) => as("quinn", async () => (await queryWatchHistory({ limit })).map((row) => row.title));
  const all = await page(50);
  assert.deepEqual(await page(-3), all.slice(0, -3));
  assert.deepEqual(await page(2.5), all.slice(0, 2.5));
});
