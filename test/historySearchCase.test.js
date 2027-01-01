import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-search-case-");
const repo = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");

const rows = [
  ["Сталкер", "movie"], ["СТАЛКЕР 2", "movie"], ["Сталкер: сериал", "episode"], ["Ο ΟΔΟΣΗΜΑΝΤΗΡ", "movie"],
  ["Am\u00e9lie", "movie"], ["Ame\u0301lie Two", "movie"], ["Amelie Three", "movie"], ["100% Ёж_1", "movie"], ["İstanbul", "movie"],
];
for (const [index, [title, media_type]] of rows.entries()) {
  repo.insertWatchRecordSync({
    title, media_type, tmdb_id: `case-${index}`, source: "plex", watched_at: `2026-09-${10 + index}T10:00:00.000Z`,
    ...(media_type === "episode" ? { season: 1, episode: 1 } : {}),
  });
}
await repo.invalidateHistoryDerivedCaches("historySearchCaseTest");
test.after(() => db.close());

const titles = (history) => history.map((row) => row.title).sort();

// The flat offset pages, the cursor pages and the deduped search must agree.
async function found(search, mediaType = "") {
  const query = (options) => repo.queryWatchHistory({ search, mediaType, chunkSize: 2, ...options });
  const deduped = titles(await query({ limit: 50 }));
  const flat = titles(await query({ limit: 50, dedupe: false }));
  const offset = [];
  for (let start = 0; ; start += 2) {
    const page = await query({ limit: 2, offset: start, dedupe: false });
    offset.push(...page);
    if (page.length < 2) break;
  }
  const cursor = [];
  for (let page = { version: null, after: null }, more = true; more;) {
    const result = await query({ limit: 3, dedupe: false, page });
    cursor.push(...result.history);
    more = result.hasMore;
    page = { version: result.version, after: result.after };
  }
  assert.deepEqual(flat, deduped, search);
  assert.deepEqual(titles(offset), deduped, search);
  assert.deepEqual(titles(cursor), deduped, search);
  return deduped;
}

test("watch history search ignores capital letters in every script", async () => {
  const stalker = ["СТАЛКЕР 2", "Сталкер", "Сталкер: сериал - S01E01"];
  for (const search of ["сталкер", "СТАЛКЕР"]) assert.deepEqual(await found(search), stalker, search);
  assert.deepEqual(await found("сталкер", "movie"), ["СТАЛКЕР 2", "Сталкер"]);
  assert.deepEqual(await found("сталкер", "episode"), ["Сталкер: сериал - S01E01"]);
  assert.deepEqual(await found("ΟΔΟΣ"), ["Ο ΟΔΟΣΗΜΑΝΤΗΡ"]);
  assert.deepEqual(await found("İSTANBUL"), ["İstanbul"]);
});

test("accented letters match in either form, accents stay required and wildcards in such a term are literal", async () => {
  for (const search of ["AM\u00c9LIE", "ame\u0301lie"]) assert.deepEqual(await found(search), ["Ame\u0301lie Two", "Am\u00e9lie"], search);
  assert.deepEqual(await found("amelie"), ["Amelie Three"]);
  assert.deepEqual(await found("ёж_1"), ["100% Ёж_1"]);
  assert.deepEqual(await found("ё%1"), []);
});
