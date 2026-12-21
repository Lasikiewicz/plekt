import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("tvdb-season-background-");
const { isTvdbSeasonBackground, tvdbSeasonPosterPath } = await import("../server/src/utils/tvdbArtwork.js");
const { shapeTvdbSeriesAsTmdb } = await import("../server/src/utils/tvdbGateway.js");

const background = "https://artworks.thetvdb.com/banners/v4/season/10/backgrounds/a.jpg";
const poster = "https://artworks.thetvdb.com/banners/v4/season/10/posters/b.jpg";

test("only TVDB season backgrounds are recognised", () => {
  assert.equal(isTvdbSeasonBackground(background), true);
  assert.equal(isTvdbSeasonBackground(poster), false);
  assert.equal(isTvdbSeasonBackground("/banners/seasons/70327-1.jpg"), false);
  assert.equal(isTvdbSeasonBackground(null), false);
});

test("a season background is replaced by that season's poster", () => {
  const artworks = [
    { seasonId: 11, type: 7, image: "other-season.jpg" },
    { seasonId: 10, type: 6, image: "banner.jpg" },
    { seasonId: 10, type: 7, image: poster },
  ];
  assert.equal(tvdbSeasonPosterPath({ id: 10, image: background }, artworks), poster);
  assert.equal(tvdbSeasonPosterPath({ id: 10, image: background }, []), null);
  assert.equal(tvdbSeasonPosterPath({ id: 10, image: "own.jpg" }, artworks), "own.jpg");
  const shaped = shapeTvdbSeriesAsTmdb({ id: 1, seasons: [{ id: 10, number: 1, type: { type: "official" }, image: background }], artworks });
  assert.equal(shaped.seasons[0].poster_path, poster);
});

test("the ticked users label starts hidden beside the button", () => {
  const panel = fs.readFileSync(new URL("../public/modules/user-setup-panel.js", import.meta.url), "utf8");
  assert.match(panel, /class="status-pill status-success hidden" data-setup-ticked/);
});
