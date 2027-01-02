// What Silo must show before Plekt picks an item in it: every page, every copy of
// the ids, and one answer whatever the order. Titles and ids are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
makeTempDataDir("plekt-silo-target-evidence-");
const { findSiloItem, resolveSiloCatalogTarget } = await import("../server/src/utils/siloSyncClient.js");

const connection = { baseUrl: "https://silo.test", apiKey: "key", profileId: "p" };
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const film = (id, ids = {}, title = "Heat") => ({ content_id: id, type: "movie", title, ...ids });
const show = (id, ids = { tvdb_id: "7" }) => ({ content_id: id, type: "series", title: "Shared Show", ...ids });
const special = (id, extra = {}) => ({ content_id: id, type: "episode", season_number: 0, episode_number: 1, title: "Special", ...extra });

// Each list is an array of pages. A title search answers with `search`, or else the catalog.
function fakeSilo({ catalog = [[]], search = null, seasons = [[{ season_number: 0 }]], episodes = [[]] }) {
  return async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/libraries")) return json({ items: [{ id: "a", type: "mixed", name: "Media" }] });
    const series = url.pathname.match(/\/series\/([^/]+)\//)?.[1];
    let pages = url.searchParams.get("q") && search ? search : catalog;
    if (url.pathname.endsWith("/seasons")) pages = seasons;
    if (url.pathname.endsWith("/episodes")) pages = Array.isArray(episodes) ? episodes : episodes[series] || [[]];
    const at = Number(url.searchParams.get("cursor") || 0);
    return json({ items: pages[at] || [], ...(at + 1 < pages.length ? { has_more: true, next_cursor: String(at + 1) } : { has_more: false }) });
  };
}
const filmMedia = { type: "movie", title: "Heat", tmdbId: "5", ids: { tmdb: "5" } };
const specialMedia = { type: "episode", title: "Shared Show", season: 0, episode: 1, showTvdbId: "7" };
async function targets(server, media) {
  const fetchImpl = fakeSilo(server);
  const refused = [];
  const write = await resolveSiloCatalogTarget({ ...connection, selectedLibraryIds: ["a"], media, fetchImpl, fetchDetail: false, onRefused: (reason) => refused.push(reason) });
  const read = await findSiloItem(connection, media, { fetchImpl });
  return { write: write?.contentId || null, read: read?.contentId || null, refused: refused.join(" ") };
}
// `first` on page 1, then enough further pages to pass a cap.
const pagesAfter = (first, count, last) => [first, ...Array.from({ length: count - 2 }, () => []), last];

test("a catalog cut short at the page cap is never taken as complete", async () => {
  const result = await targets({ catalog: pagesAfter([film("1", { tmdb_id: "5" })], 201, [film("2", { tmdb_id: "5", imdb_id: "tt2" })]), search: [[film("1", { tmdb_id: "5" })]] }, filmMedia);
  assert.equal(result.write, null);
  assert.match(result.refused, /page limit/);
});

test("season and episode lists are read to the end, and refused when cut short", async () => {
  const catalog = [[show("s")]];
  const later = [{ season_number: 0 }];
  assert.deepEqual(await targets({ catalog, seasons: [[], later], episodes: [[], [special("x")]] }, specialMedia), { write: "x", read: "x", refused: "" });
  for (const cut of [{ seasons: pagesAfter(later, 51, []), episodes: [[special("x")]] }, { episodes: pagesAfter([special("x")], 51, [special("y", { title: "Other" })]) }]) {
    const result = await targets({ catalog, ...cut }, specialMedia);
    assert.deepEqual([result.write, result.read], [null, null]);
    assert.match(result.refused, /page limit/);
  }
});

test("a title-search hit is checked against every copy of its ids", async () => {
  for (const [entry, media] of [[film, filmMedia], [(id, ids, title) => ({ ...show(id, ids), ...(title ? { title } : {}) }), { type: "series", title: "Shared Show", showTvdbId: "7" }]]) {
    const ids = entry === film ? { tmdb_id: "5" } : { tvdb_id: "7" };
    const heat = entry("1", { ...ids, imdb_id: "tt1" });
    const other = entry("2", { ...ids, imdb_id: "tt2" }, "Warm");
    const result = await targets({ catalog: [[heat, other]], search: [[heat]] }, media);
    assert.deepEqual([result.write, result.read], [null, null]);
  }
});

test("a film is never written to a show that has the same number, or the other way round", async () => {
  const catalog = [[{ content_id: "s", type: "series", title: "Other", tmdb_id: "5" }, film("m", { tmdb_id: "5" })]];
  const result = await targets({ catalog }, filmMedia);
  assert.deepEqual([result.write, result.read], ["m", "m"]);
  const shows = [[film("m", { tmdb_id: "9" }), show("s", { tmdb_id: "9" })]];
  const episode = await targets({ catalog: shows, episodes: [[special("x")]] }, { ...specialMedia, showTvdbId: undefined, showTmdbId: "9" });
  assert.deepEqual([episode.write, episode.read], ["x", "x"]);
});

test("two specials at one place with different ids are left alone, in either order", async () => {
  const catalog = [[show("s")]];
  for (const [first, second] of [
    [special("x", { tvdb_id: "1", title: "Making of" }), special("y", { tvdb_id: "2", title: "Bloopers" })],
    [special("x", { title: "Making of" }), special("y", { title: "Bloopers" })],
    [special("x", { tvdb_id: "1" }), special("y", { tvdb_id: "2" })],
  ]) {
    for (const episodes of [[[first, second]], [[second, first]]]) {
      const result = await targets({ catalog, episodes }, specialMedia);
      assert.deepEqual([result.write, result.read], [null, null]);
      assert.match(result.refused, /more than one episode/);
    }
  }
  // Copies of one episode give one answer, also across two entries of the show.
  const [a, b] = [special("x", { tvdb_id: "1" }), special("y", { tvdb_id: "1", title: "Other spelling" })];
  for (const episodes of [[[a, b]], [[b, a]]]) {
    assert.deepEqual(await targets({ catalog, episodes }, specialMedia), { write: "x", read: "x", refused: "" });
  }
  for (const shows of [[show("s"), show("t")], [show("t"), show("s")]]) {
    const clash = await targets({ catalog: [shows], episodes: { s: [[a]], t: [[special("y", { tvdb_id: "2" })]] } }, specialMedia);
    assert.deepEqual([clash.write, clash.read], [null, null]);
    const only = await targets({ catalog: [shows], episodes: { s: [[]], t: [[b]] } }, specialMedia);
    assert.deepEqual([only.write, only.read], ["y", "y"]);
  }
});

test("two copies of one film with the same ids resolve to the same copy in either order", async () => {
  const ids = { tmdb_id: "5", imdb_id: "tt1" };
  for (const catalog of [[[film("2", ids), film("10", ids)]], [[film("10", ids), film("2", ids)]]]) {
    const result = await targets({ catalog }, filmMedia);
    assert.deepEqual([result.write, result.read], ["2", "2"]);
    const named = await findSiloItem(connection, { type: "movie", title: "Heat", ids: {} }, { fetchImpl: fakeSilo({ catalog }) });
    assert.equal(named?.contentId, "2", "also when the name is all there is");
  }
});

test("conflicting film copies are refused with a reason, not reported as missing", async () => {
  const result = await targets({ catalog: [[film("1", { tmdb_id: "5", imdb_id: "tt1" }), film("2", { tmdb_id: "5", imdb_id: "tt2" })]] }, filmMedia);
  assert.equal(result.write, null);
  assert.match(result.refused, /not the same title/);
});
