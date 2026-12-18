import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-episode-order-alternate-numbers-");

const { resolveSourceOrderEpisode, airedEpisodeForAlternateNumbers, siloAiredEpisode } = await import("../server/src/utils/episodeOrderTargets.js");
const { db } = await import("../server/src/db.js");

test.after(() => db.close());

// TVDB gives a Futurama-like show the same episode id in both orders; the numbers differ.
const catalogue = {
  tvdbId: 73871,
  orders: {
    official: [
      { id: 900, seriesId: 73871, season: 1, episode: 1, name: "Aired one" },
      { id: 901, seriesId: 73871, season: 1, episode: 2, name: "Aired two" },
      { id: 902, seriesId: 73871, season: 2, episode: 1, name: "Aired three" },
    ],
    dvd: [
      { id: 902, seriesId: 73871, season: 1, episode: 2, name: "Aired three" },
      { id: 900, seriesId: 73871, season: 1, episode: 1, name: "Aired one" },
      { id: 901, seriesId: 73871, season: 2, episode: 1, name: "Aired two" },
    ],
  },
};
const links = [
  { dvdId: 902, airedId: 902 },
  { dvdId: 900, airedId: 900 },
  { dvdId: 901, airedId: 901 },
];

test("a non-server play in DVD order resolves to the aired episode that shares its TVDB id", async () => {
  const result = await resolveSourceOrderEpisode({
    media: { source: "manual", season: 2, episode: 1, show_tvdb_id: "73871" },
    catalogue,
    order: "dvd",
    links,
    config: {},
  });
  // DVD S2E1 is TVDB episode 901, which is aired S1E2 in this fixture.
  assert.equal(result.id, 901);
  assert.equal(result.season, 1);
  assert.equal(result.episode, 2);
  assert.equal(result.name, "Aired two");
});

test("a manual DVD link overrides the shared id, and the aired episode it points at is used", () => {
  const manualLinks = [{ dvdId: 901, airedId: 900, manual: true }];
  const aired = airedEpisodeForAlternateNumbers(catalogue, {
    order: "dvd", links: manualLinks, media: { season: 2, episode: 1 },
  });
  assert.equal(aired.id, 900);
});

test("numbers that are not exactly one linked DVD episode are refused", async () => {
  const base = { catalogue, order: "dvd", links, config: {} };
  // No DVD episode at S3E1.
  await assert.rejects(resolveSourceOrderEpisode({ ...base, media: { source: "manual", season: 3, episode: 1 } }),
    /not one exact episode in the show's alternate order/);
  // The DVD episode exists but has no saved link (for example an unlinked duplicate).
  await assert.rejects(resolveSourceOrderEpisode({ ...base, links: [], media: { source: "trakt", season: 1, episode: 2 } }),
    /not one exact episode in the show's alternate order/);
});

test("numbers the alternate order does not have are matched to the actual (aired) episode", async () => {
  // The DVD order has no S3E1 here, so S3E1 can only be the aired episode at those numbers.
  const withActual = { ...catalogue, orders: { ...catalogue.orders, official: [...catalogue.orders.official, { id: 903, seriesId: 73871, season: 3, episode: 1, name: "Actual three one" }] } };
  const result = await resolveSourceOrderEpisode({
    media: { source: "manual", season: 3, episode: 1, show_tvdb_id: "73871" },
    catalogue: withActual, order: "dvd", links, config: {},
  });
  assert.equal(result.id, 903);
  assert.equal(result.name, "Actual three one");
});

test("an aired-order show, or a play with no numbers, is still refused without a server item", async () => {
  await assert.rejects(resolveSourceOrderEpisode({
    catalogue, order: "official", links: null, config: {},
    media: { source: "manual", season: 1, episode: 1 },
  }), /only Plex, Emby, Jellyfin, and Silo source events can be resolved/);
  assert.equal(airedEpisodeForAlternateNumbers(catalogue, { order: "dvd", links, media: { season: null, episode: 1 } }), null);
});

// Silo's episode content id is episode-tvdb-<series>-<aired season>-<aired episode>. A DVD-order show's
// Silo S2E1 is aired S2E1 (A Flight to Remember), never DVD S2E1 (I Second That Emotion).
test("a Silo play of a DVD-order show is read in aired order, not the show's DVD order", async () => {
  const result = await resolveSourceOrderEpisode({
    media: { source: "silo", season: 2, episode: 1, show_tvdb_id: "73871", providerItems: { "silo:conn:abc": ["episode-tvdb-73871-2-1"] } },
    catalogue, order: "dvd", links, config: {},
  });
  assert.equal(result.id, 902);
  assert.equal(result.name, "Aired three");
});

test("a Silo play is read from its content id when the numbers are missing", () => {
  assert.equal(siloAiredEpisode(catalogue, { source: "silo", itemId: "episode-tvdb-73871-1-2" }).id, 901);
});

test("a Silo play with no content id uses its numbers as aired numbers", async () => {
  const result = await resolveSourceOrderEpisode({
    media: { source: "silo", season: 1, episode: 2 }, catalogue, order: "dvd", links, config: {},
  });
  assert.equal(result.id, 901);
});

test("a Silo play is refused when its content id conflicts with its numbers, series, or the catalogue", () => {
  assert.throws(() => siloAiredEpisode(catalogue, { season: 2, episode: 2, itemId: "episode-tvdb-73871-2-1" }), /conflict with the Silo item id/);
  assert.throws(() => siloAiredEpisode(catalogue, { itemId: "episode-tvdb-11111-2-1" }), /different TVDB series/);
  assert.throws(() => siloAiredEpisode(catalogue, { season: 9, episode: 1 }), /no aired episode has these numbers/);
  assert.throws(() => siloAiredEpisode(catalogue, { itemId: "episode-tvdb-73871-2-1", providerItems: { silo: ["episode-tvdb-73871-1-1"] } }), /more than one episode/);
});
