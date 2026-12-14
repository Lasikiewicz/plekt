import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-plex-id-write-");
const { missingPlexIds, plexIdsFromItem, writePlexIds } = await import("../server/src/utils/plexIdWrite.js");
const { db } = await import("../server/src/db.js");
test.after(() => db.close());

const config = { baseUrl: "http://plex.test:32400", token: "t" };
const wanted = { imdb: "tt6723592", tmdb: "577922" };
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

// Fake Plex: the item's own Guids, its match candidates, and each candidate's metadata Guids.
function plex({ item = { title: "Tenet", year: 2020, Guid: [{ id: "tmdb://1" }] }, candidates = {}, putOk = true } = {}) {
  const calls = [];
  const fetchImpl = async (_config, url, options = {}) => {
    calls.push([options.method || "GET", `${url.pathname}${url.search}`]);
    if (url.pathname.endsWith("/matches")) return json({ MediaContainer: { SearchResult: Object.entries(candidates).map(([guid, entry]) => ({ guid, name: "Tenet", year: entry.year ?? 2020 })) } });
    if (url.host === "metadata.provider.plex.tv") {
      const entry = candidates[`plex://movie/${decodeURIComponent(url.pathname.split("/").pop())}`];
      return json({ MediaContainer: { Metadata: [{ Guid: Object.entries(entry.ids).map(([name, value]) => ({ id: `${name}://${value}` })) }] } });
    }
    if (options.method === "PUT") return json({}, putOk);
    return json({});
  };
  return { calls, fetchImpl, readItem: async () => item };
}

test("Guids read as lower-case IDs and missing IDs are the wanted ones the item lacks or holds differently", () => {
  assert.deepEqual(plexIdsFromItem({ Guid: [{ id: "imdb://TT1" }, { id: "plex://movie/x" }] }), { imdb: "tt1" });
  assert.deepEqual(missingPlexIds({ imdb: "tt6723592" }, wanted), ["tmdb"]);
  assert.deepEqual(missingPlexIds({ imdb: "TT6723592", tmdb: "577922" }, wanted), []);
});

test("the match write goes only to the one candidate whose IDs agree, and is a PUT", async () => {
  const f = plex({ candidates: { "plex://movie/good": { ids: { imdb: "tt6723592", tmdb: "577922" } }, "plex://movie/bad": { ids: { imdb: "tt0000001", tmdb: "1" } } } });
  const result = await writePlexIds(config, "5406", wanted, { fetchImpl: f.fetchImpl, readItem: f.readItem });
  assert.equal(result.status, "fulfilled");
  assert.equal(result.matchedTo, "plex://movie/good");
  const puts = f.calls.filter(([method]) => method === "PUT");
  assert.equal(puts.length, 1);
  assert.match(puts[0][1], /\/library\/metadata\/5406\/match\?guid=plex%3A%2F%2Fmovie%2Fgood/);
});

test("nothing is written when no candidate agrees, two agree, the item is gone or already holds the IDs", async () => {
  const ids = { imdb: "tt6723592", tmdb: "577922" };
  const none = plex({ candidates: { "plex://movie/bad": { ids: { tmdb: "1" } } } });
  assert.equal((await writePlexIds(config, "1", wanted, { fetchImpl: none.fetchImpl, readItem: none.readItem })).detail, "no_agreeing_candidate");
  const two = plex({ candidates: { "plex://movie/a": { ids }, "plex://movie/b": { ids } } });
  assert.equal((await writePlexIds(config, "1", wanted, { fetchImpl: two.fetchImpl, readItem: two.readItem })).detail, "ambiguous_candidates");
  const held = plex({ item: { Guid: [{ id: "imdb://tt6723592" }, { id: "tmdb://577922" }] }, candidates: { "plex://movie/a": { ids } } });
  assert.equal((await writePlexIds(config, "1", wanted, { fetchImpl: held.fetchImpl, readItem: held.readItem })).status, "already_has_ids");
  const gone = plex();
  assert.equal((await writePlexIds(config, "1", wanted, { fetchImpl: gone.fetchImpl, readItem: async () => null })).status, "not_found");
  for (const f of [none, two, held, gone]) assert.equal(f.calls.filter(([method]) => method === "PUT").length, 0);
});

test("Plex cannot rematch another copy or an item replaced during candidate lookup", async () => {
  for (const stale of [{ ratingKey: "other" }, { type: "episode" }, { Guid: ["tmdb://42"] }]) {
    const f = plex({ candidates: { "plex://movie/good": { ids: wanted } } });
    const target = { ratingKey: "5406", type: "movie", title: "Tenet", Guid: ["tmdb://1"] };
    let reads = 0;
    const result = await writePlexIds(config, "5406", wanted, { fetchImpl: f.fetchImpl, readItem: async () => ++reads === 1 ? target : { ...target, ...stale } });
    assert.equal(result.status, "skipped");
    assert.equal(f.calls.some(([method]) => method === "PUT"), false);
  }
});

test("an ID-less Plex key must still name the approved movie before and after candidate lookup", async () => {
  const target = { ratingKey: "5406", type: "movie", title: "Tenet", year: 2020, Guid: [] };
  for (const change of [{ title: "Another movie" }, { year: 2021 }, { year: null }, { title: "" }]) {
    for (const changedOn of [1, 2]) {
      const f = plex({ candidates: { "plex://movie/good": { ids: wanted } } });
      let reads = 0;
      const result = await writePlexIds(config, "5406", wanted, {
        title: "Tenet", year: 2020, expectedIds: {}, fetchImpl: f.fetchImpl,
        readItem: async () => ++reads >= changedOn ? { ...target, ...change } : target,
      });
      assert.equal(result.detail, "server_item_changed");
      assert.equal(f.calls.some(([method]) => method === "PUT"), false);
    }
  }
});

test("an ID-less target needs a complete approved title and year, even when the current item has both", async () => {
  const item = { ratingKey: "5406", type: "movie", title: "Tenet", year: 2020, Guid: [] };
  const f = plex({ item, candidates: { "plex://movie/good": { ids: wanted } } });
  for (const approval of [{ title: item.title }, { year: item.year }]) {
    assert.equal((await writePlexIds(config, "5406", wanted, { ...f, ...approval, expectedIds: {} })).status, "skipped");
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await writePlexIds(config, "5406", wanted, { ...f, title: " TENET ", year: "2020", expectedIds: {} })).status, "fulfilled");
});

test("Plex checks that the approval is still valid after reading the target again", async () => {
  const f = plex({ candidates: { "plex://movie/good": { ids: wanted } } });
  let reads = 0;
  await assert.rejects(writePlexIds(config, "5406", wanted, {
    fetchImpl: f.fetchImpl, readItem: async () => { reads++; return f.readItem(); },
    beforeWrite: () => { assert.equal(reads, 2); throw new Error("stale approval"); },
  }), /stale approval/);
  assert.equal(f.calls.some(([method]) => method === "PUT"), false);
});

test("a partial candidate cannot supply every approved ID and must not be written", async () => {
  const f = plex({ candidates: { "plex://movie/partial": { ids: { imdb: wanted.imdb } } } });
  assert.equal((await writePlexIds(config, "5406", wanted, f)).detail, "no_agreeing_candidate");
  assert.equal(f.calls.some(([method]) => method === "PUT"), false);
});

test("a failed write, retry and rescan only correct the selected copy's metadata", async () => {
  const records = ["5406", "5407", "5408"].map((ratingKey, index) => ({
    ratingKey, type: "movie", title: index === 2 ? "Neighbor" : "Tenet", year: 2020,
    Guid: index === 2 ? ["tmdb://42"] : ["imdb://tt6723592"], file: `/fixture/${ratingKey}.mkv`,
    lastViewedAt: 1700000000 + index, viewCount: index + 1, viewOffset: 120000 + index,
  }));
  const expected = structuredClone(records);
  expected[0].Guid.push("tmdb://577922");
  const readItem = async (_, key) => structuredClone(records.find((item) => item.ratingKey === key));
  const f = plex({ candidates: { "plex://movie/good": { ids: wanted } } });
  let puts = 0;
  const fetchImpl = async (connection, url, options) => {
    if (options.method !== "PUT") return f.fetchImpl(connection, url, options);
    assert.equal(url.pathname, "/library/metadata/5406/match");
    if (++puts === 1) return json({}, false);
    records[0].Guid.push("tmdb://577922");
    return json({});
  };
  const write = (expectedIds) => writePlexIds(config, "5406", wanted, { fetchImpl, readItem, expectedIds });
  assert.equal((await write({ imdb: "tt42" })).status, "skipped");
  const original = structuredClone(records);
  await assert.rejects(write({ imdb: wanted.imdb }), /match write failed/);
  assert.deepEqual(records, original);
  assert.equal((await write({ imdb: wanted.imdb })).status, "fulfilled");
  assert.deepEqual(plexIdsFromItem(await readItem(config, "5406")), wanted);
  assert.equal((await write({ imdb: wanted.imdb })).status, "already_has_ids");
  assert.equal(puts, 2);
  assert.deepEqual(records, expected);
});

test("a failed PUT throws so the action fails", async () => {
  const f = plex({ putOk: false, candidates: { "plex://movie/a": { ids: wanted } } });
  await assert.rejects(() => writePlexIds(config, "1", wanted, { fetchImpl: f.fetchImpl, readItem: f.readItem }), /match write failed/);
});
