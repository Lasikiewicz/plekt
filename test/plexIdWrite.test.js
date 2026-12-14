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

test("a failed PUT throws so the action fails", async () => {
  const f = plex({ putOk: false, candidates: { "plex://movie/a": { ids: wanted } } });
  await assert.rejects(() => writePlexIds(config, "1", wanted, { fetchImpl: f.fetchImpl, readItem: f.readItem }), /match write failed/);
});
