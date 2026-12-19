import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { renderChangelogMarkdown } from "../../../scripts/generate-changelog-md.js";
import { parseEntries } from "./release-data.mjs";

test("the website reads structured releases and leaves published Markdown and legacy rendering intact", () => {
  const legacy = JSON.parse(fs.readFileSync(new URL("../../../changelog.json", import.meta.url), "utf8"));
  const published = fs.readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const releaseSummary = {
    features: [{ title: "Search filters", summary: "Find films by title." }],
    alsoNew: ["Stats loads faster."],
    worthKnowing: "Your saved filters carry over.",
  };
  const entry = {
    version: "2.7.0", date: "2026-12-19T12:00:00Z", message: "Find titles more easily.",
    releaseSummary, websiteUrl: "https://plekt.net",
    sections: { newFeatures: ["Search supports filter shortcuts."] },
  };
  const markdown = renderChangelogMarkdown({ entries: [entry, ...legacy.entries] });
  assert.match(markdown, /## v2\.7\.0 - 19 December 2026\n\nFind titles more easily\.\n\n### Search filters\n\nFind films by title\.\n\n### Also new\n\n- Stats loads faster\.\n\n### Worth knowing\n\nYour saved filters carry over\.\n\n### Full changelog\n\n#### Features/);
  const [current, ...past] = parseEntries(markdown, new Map([[entry.version, releaseSummary]]));
  assert.deepEqual(current.releaseSummary, releaseSummary);
  assert.deepEqual(current.bullets, ["Search supports filter shortcuts."]);
  assert.equal(current.sections[0].title, "Features");
  assert.deepEqual(past, parseEntries(published));
  assert.equal(markdown.slice(markdown.indexOf("## v2.6.0")), published.slice(published.indexOf("## v2.6.0")));
});
