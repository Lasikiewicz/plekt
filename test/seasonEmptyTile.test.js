import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptySeasonLabel, emptySeasonTileHtml } from "../public/modules/season-empty-tile.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("an empty season tile says Coming soon, the release date, or No episodes", () => {
  const today = "2026-12-29";
  assert.equal(emptySeasonLabel(null, 3, today), "Coming soon");
  assert.match(emptySeasonLabel("2027-03-05", 3, today), /2027/);
  assert.match(emptySeasonLabel(today, 3, today), /2026/);
  for (const past of ["2025-01-01", "2027-02-31", "soon"]) assert.equal(emptySeasonLabel(past, 3, today), "No episodes");
  assert.equal(emptySeasonLabel("", 0, today), "No episodes");
  assert.match(emptySeasonLabel("2027-03-05", 0, today), /2027/);
});

test("the empty season poster is only requested on the stacked layout and the tile works without one", () => {
  const html = emptySeasonTileHtml("/media/posters/a b.webp", null, 3);
  assert.match(html, /<source media="\(max-width: 1023px\)" srcset="\/media\/posters\/a%20b\.webp"/);
  assert.match(html, /<img src="data:image\/gif[^"]*" alt="" decoding="async" data-err="hide"/);
  assert.match(html, /mobile-season-avail-strip"><span>Coming soon</);
  assert.doesNotMatch(html, /aria-hidden/);
  const bare = emptySeasonTileHtml("", null, 3);
  assert.doesNotMatch(bare, /<picture|<img/);
  assert.match(bare, /mobile-season-empty-art/);
});

test("the show page renders the tile only once loading has finished, and styles keep it to the stacked layout", () => {
  assert.match(read("public/modules/media-detail-show.js"), /!loading && !hasListedEpisodes \? emptySeasonTileHtml\(/);
  const styles = read("public/styles.css");
  assert.match(styles, /\n\.mobile-season-empty-tile \{\s+display: none;/);
  assert.match(styles, /\.mobile-season-empty-art \{[^}]*aspect-ratio: 2 \/ 3;/);
});
