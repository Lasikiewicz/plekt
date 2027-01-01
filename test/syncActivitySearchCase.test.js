import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-activity-search-case-");
const { db } = await import("../server/src/db.js");
const { appendSyncHistory, getSyncActivityGroupsPage, getSyncHistoryPage } = await import("../server/src/utils/syncHistoryRepository.js");

test.beforeEach(() => { db.exec("DELETE FROM sync_history"); });
test.after(() => db.close());

// Each its own group: the stored group key ignores letters outside A to Z.
const add = (title, extra = {}) => appendSyncHistory({ mediaType: "movie", title, source: "plex", status: "success", activityGroupKey: title, ...extra });

async function found(search) {
  const history = await getSyncHistoryPage({ search });
  const groups = await getSyncActivityGroupsPage({ search });
  const titles = history.history.map((entry) => entry.title).sort();
  assert.equal(history.total, titles.length);
  assert.deepEqual(groups.groups.map((group) => group.latest.title).sort(), titles);
  return titles;
}

test("search ignores capital letters in every script that has them", async () => {
  await add("Сталкер");
  await add("Ο ΟΔΟΣΗΜΑΝΤΗΡ");
  await add("Éternité");
  await add("Plain");
  for (const [search, title] of [
    ["сталкер", "Сталкер"], ["СТАЛКЕР", "Сталкер"], ["οδοσημ", "Ο ΟΔΟΣΗΜΑΝΤΗΡ"],
    ["ΟΔΟΣ", "Ο ΟΔΟΣΗΜΑΝΤΗΡ"], ["éternité", "Éternité"], ["ÉTERNITÉ", "Éternité"],
  ]) assert.deepEqual(await found(search), [title], search);
});

test("composed and decomposed accented letters match, but accents are not optional", async () => {
  await add("Am\u00e9lie");
  await add("Ame\u0301lie Two");
  await add("Amelie Three");
  for (const search of ["AM\u00c9LIE", "ame\u0301lie"]) assert.deepEqual(await found(search), ["Ame\u0301lie Two", "Am\u00e9lie"], search);
  // Plain letters search the stored text as they always have.
  assert.deepEqual(await found("amelie"), ["Amelie Three"]);
});

test("every searched field is folded and wildcards stay literal", async () => {
  await add("One", { details: "Ошибка 100% _done_ C:\\Путь" });
  await add("Two", { details: "Ошибка 1000 xdonex", targetStates: [{ target: "emby", detail: "Не найдено" }] });
  await add("Three", { rawPayloadDebug: { showTitle: "Чернобыль" } });
  assert.deepEqual(await found("ошибка 100%"), ["One"]);
  assert.deepEqual(await found("_DONE_"), ["One"]);
  assert.deepEqual(await found("c:\\путь"), ["One"]);
  assert.deepEqual(await found("не найдено"), ["Two"]);
  assert.deepEqual(await found("ЧЕРНОБЫЛЬ"), ["Three"]);
  assert.deepEqual(await found("ё%"), []);
  assert.equal((await found("  ")).length, 3);
});

test("each user's database can run the search", async () => {
  const { openTenantDatabase, closeTenantDatabase } = await import("../server/src/utils/tenantDatabase.js");
  const dir = makeTempDataDir("plekt-search-case-tenant-");
  const tenant = openTenantDatabase(dir);
  assert.equal(tenant.prepare("SELECT plekt_search_match('Сталкер', 'сталкер')").pluck().get(), 1);
  closeTenantDatabase(dir);
});
