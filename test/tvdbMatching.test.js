import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tvdb-match-test-");

const { selectTvdbSeriesMatch, tvdbSeriesTitleKey, tvdbSeriesTitleMatches } = await import("../server/src/utils/tvdbGateway.js");

test("TVDB title matching ignores ranked distractors but requires an exact unique series", () => {
  const result = selectTvdbSeriesMatch([
    { id: "900", name: "The Office: Extras", year: "2007" },
    { id: "123", name: "The Office", year: "2005" },
  ], "The Office");

  assert.deepEqual(result, { tvdb_id: "123", name: "The Office", year: "2005" });
  assert.equal(selectTvdbSeriesMatch([
    { id: "123", name: "The Office", year: "2005" },
    { id: "456", name: "The Office", year: "2020" },
  ], "The Office"), null);
  assert.equal(selectTvdbSeriesMatch([
    { id: "123", name: "The Office: Extras", year: "2005" },
  ], "The Office"), null);
});

test("TVDB title matching can disambiguate a year-qualified title", () => {
  const result = selectTvdbSeriesMatch([
    { id: "123", name: "The Office", year: "2005" },
    { id: "456", name: "The Office", year: "2020" },
  ], "The Office (2020)");

  assert.equal(result?.tvdb_id, "456");
});

test("TVDB title matching accepts English aliases for localized primary names", () => {
  const result = selectTvdbSeriesMatch([
    {
      id: "449162",
      name: "イクサガミ",
      slug: "last-samurai-standing",
      translations: { eng: "Last Samurai Standing" },
      year: "2025",
    },
  ], "Last Samurai Standing (2025)");

  assert.deepEqual(result, {
    tvdb_id: "449162",
    name: "Last Samurai Standing",
    year: "2025",
  });
});

test("TVDB title keys handle whitespace around a year suffix", () => {
  assert.equal(tvdbSeriesTitleKey(`The Office${" ".repeat(1000)}(2020)`), "the office");
});

test("TVDB series verification accepts the canonical name and aliases only", () => {
  const details = {
    name: "The Office",
    aliases: [{ name: "The Office (US)" }],
  };

  assert.equal(tvdbSeriesTitleMatches("The Office", details), true);
  assert.equal(tvdbSeriesTitleMatches("The Office (US)", details), true);
  assert.equal(tvdbSeriesTitleMatches("The Office (UK)", details), false);
});
