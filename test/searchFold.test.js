import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-search-fold-");
const { db } = await import("../server/src/db.js");
const { appendSyncHistory, getSyncHistoryPage } = await import("../server/src/utils/syncHistoryRepository.js");
globalThis.window = { location: { origin: "http://plekt.test", pathname: "/", search: "", hash: "" }, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.history = { state: null, replaceState() {}, pushState() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {}, documentElement: { dataset: {}, style: {} }, cookie: "" };
const { state } = await import("../public/modules/state.js?v=2.8.0.0.7");
const { fetchAllRetryableSyncActivityIds } = await import("../public/modules/sync-activity-history.js?v=2.8.0.0.7");

test.after(() => db.close());

// Stored title, search term, whether it is found.
const CASES = [
  ["Vie\u0302\u0323t", "việt", true], ["Việt", "ê\u0323", true], ["İstanbul", "İSTANBUL", true], ["Ame\u0301lie", "AMÉLIE", true],
  ["Amélie", "ame\u0301", true], ["ΟΔΟΣ ΕΝΑ", "οδοσ", true], ["Kilo", "\u212a", true],
  ["µ", "μ", false], ["ſ", "s", false], ["Amelie", "é", false], ["null", "ё", false],
  [`${"ж".repeat(119)}😀`, `${"ж".repeat(119)}😀tail`, true], ["100% Ёж_1", "ёж_1", true], ["100% Ёж 1", "ёж_1", false],
];

test("the server search and the browser's retry filter find the same rows", async () => {
  for (const [title, search, expected] of CASES) {
    db.exec("DELETE FROM sync_history");
    await appendSyncHistory({ mediaType: "movie", title, source: "plex", status: "error" });
    const server = (await getSyncHistoryPage({ search })).total === 1;

    const { history } = await getSyncHistoryPage({ limit: 10 });
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ history, pagination: { totalPages: 1 } }) });
    state.syncActivitySearch = search;
    const browser = (await fetchAllRetryableSyncActivityIds()).length === 1;

    assert.deepEqual({ server, browser }, { server: expected, browser: expected }, `${title} / ${search}`);
  }
});

test("no text never matches, and a very long term does not throw", async () => {
  const match = db.prepare("SELECT plekt_search_match(?, ?)").pluck();
  assert.equal(match.get(null, "null"), 0);
  assert.equal(match.get(null, ""), 0);
  assert.equal(match.get("é".repeat(20_000), "é".repeat(10_000)), 1);
});

test("a long search is cut between letters, never between a letter and its accent", async () => {
  const { clipSearch } = await import("../server/src/utils/searchText.js");
  const a = "a".repeat(119);
  assert.equal(clipSearch(`${a}e\u0301 and more`), `${a}\u00e9`);
  // No single character exists for this pair, so the whole letter is left out.
  assert.equal(clipSearch(`${a}x\u0301 and more`), a);
  assert.equal(clipSearch("a".repeat(130)), "a".repeat(120));
  assert.notEqual(clipSearch(`e${"\u0301".repeat(200)}`), "", "an empty search would match everything");
  assert.equal(db.prepare("SELECT plekt_search_match('abc', NULL) AS hit").get().hit, 0);
});
