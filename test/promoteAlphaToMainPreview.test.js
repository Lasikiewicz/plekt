// The website content-impact gate reports in --preview and blocks only --confirm.
//
// "Force to main" settles the release (changelog approval and a checked build)
// before any website work, so the preview has to show the would-be entry even
// while guides are outstanding. The real promotion must still refuse.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { changelogSectionGroups } from "../scripts/changelog-sections.js";

const { previewAlphaToMainRelease, promoteAlphaToMain } = await import("../scripts/promote-alpha-to-main.js");

const OUTSTANDING = ["Stats: needs website/src/content/docs/stats.mdx (commit abc1234: feat: Add a genre chart)"];

function fixtureSources() {
  return {
    changelog: { version: "1.3.0", entries: [{ version: "1.3.0", commit: "0000000", message: "Previous release" }] },
    alpha: {
      baseVersion: "1.3.0",
      build: 2,
      releaseMessage: "Genre charts, a steadier Now Playing panel, and faster search.",
      releaseSummary: { features: [{ title: "Genre charts", summary: "See your most watched genres in Stats." }], alsoNew: [] },
      entries: [{
        version: "1.3.0.2.0",
        commit: "1111111",
        message: "Genre charts and a steadier Now Playing panel.",
        sections: {
          newFeatures: ["Stats shows a chart of your most watched genres."],
          majorBugFixes: ["The Now Playing panel no longer flickers between items."],
          tweaks: ["Search results appear faster on large libraries."],
        },
      }],
    },
    manualVersion: "1.3.0",
  };
}

test("an explicit stable selection survives preview and must advance published history", () => {
  const preview = targetVersion => previewAlphaToMainRelease({
    sources: fixtureSources(), targetVersion, impactViolations: () => [],
  });
  for (const version of ["1.3.1", "1.4.0", "2.0.0"]) {
    assert.equal(preview(version).newMainVersion, version);
  }
  for (const invalid of ["1.3.0", "1.2.9", "X.Y.Z", "1.4.0.1.0", "v1.4.0", "1.04.0", "9007199254740992.0.0"]) {
    assert.throws(() => preview(invalid), /stable target version/);
  }
});

test("preview with an outstanding guide returns the entry plus the outstanding list", () => {
  const result = previewAlphaToMainRelease({
    sources: fixtureSources(),
    impactViolations: () => OUTSTANDING,
  });
  assert.equal(result.newMainVersion, "1.3.1");
  assert.equal(result.mainEntry.message, "Genre charts, a steadier Now Playing panel, and faster search.");
  assert.deepEqual(result.mainEntry.releaseSummary, fixtureSources().alpha.releaseSummary);
  assert.ok(result.mainEntry.details.length >= 3);
  assert.deepEqual(result.websiteImpactOutstanding, OUTSTANDING);
});

test("preview with no outstanding guide reports an empty list", () => {
  const result = previewAlphaToMainRelease({
    sources: fixtureSources(),
    impactViolations: () => [],
  });
  assert.deepEqual(result.websiteImpactOutstanding, []);
});

test("confirm with the same outstanding guide still refuses", () => {
  assert.throws(
    () => promoteAlphaToMain({
      sources: fixtureSources(),
      impactViolations: () => OUTSTANDING,
    }),
    /website content-impact gate failed:\n- Stats: needs website\/src\/content\/docs\/stats\.mdx/,
  );
});

test("a candidate confirm defers the website gate; the test-source guard is reached only after it passes", () => {
  // Fixture sources always stop at the test-source guard, so reaching it proves the gate was skipped.
  assert.throws(
    () => promoteAlphaToMain({
      sources: fixtureSources(),
      impactViolations: () => OUTSTANDING,
      deferWebsiteGate: true,
    }),
    /Refusing to write a promotion computed from test sources/,
  );
});


test("the first Plekt release carries image migration guidance readable by old changelog clients", () => {
  const result = previewAlphaToMainRelease({ sources: fixtureSources(), impactViolations: () => [] });
  assert.equal(result.mainEntry.brandMigration, "plekt");
  assert.ok(result.mainEntry.details.some((detail) => detail.includes("Plembfin is now Plekt")));
  assert.ok(result.mainEntry.sections.tweaks.some((detail) => detail.includes("keep the same tag, volumes and settings")));
});

test("later releases do not repeat the first-release migration entry", () => {
  const sources = fixtureSources();
  sources.changelog.entries[0].brandMigration = "plekt";
  const result = previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  assert.equal(result.mainEntry.brandMigration, undefined);
  assert.ok(!result.mainEntry.details.some((detail) => detail.includes("Plembfin is now Plekt")));
});

const CURATED = {
  newFeatures: [
    {
      title: "Multi-server support",
      details: ["Run several media servers side by side.", "Each server keeps its own libraries and watch state."],
    },
    { title: "Genre charts", details: ["Stats shows a chart of your most watched genres."] },
  ],
};

test("curated newFeatures replace the auto groups while other sections stay automatic", () => {
  const sources = fixtureSources();
  sources.alpha.releaseSectionGroups = structuredClone(CURATED);
  const { mainEntry } = previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  assert.deepEqual(mainEntry.sectionGroups.newFeatures, CURATED.newFeatures);
  assert.deepEqual(mainEntry.sections.newFeatures, CURATED.newFeatures.flatMap((group) => group.details));
  assert.deepEqual(mainEntry.sections.majorBugFixes, ["The Now Playing panel no longer flickers between items."]);
  assert.ok(mainEntry.sectionGroups.majorBugFixes.length > 0);
  assert.ok(mainEntry.details.includes("Feature: Run several media servers side by side."));
  assert.equal(mainEntry.details.filter((detail) => detail.startsWith("Feature: ")).length, 3);
  assert.deepEqual(changelogSectionGroups(mainEntry)[0].groups, CURATED.newFeatures);
});

test("curated release groups refuse empty titles, empty details and repeated bullets", () => {
  const run = (groups) => {
    const sources = fixtureSources();
    sources.alpha.releaseSectionGroups = { newFeatures: groups };
    return () => previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  };
  assert.throws(run([{ title: " ", details: ["A real bullet here."] }]), /non-empty title/);
  assert.throws(run([{ title: "X", details: [] }]), /non-empty details/);
  assert.throws(run([{ title: "X", details: [42] }]), /not a non-empty string/);
  assert.throws(run([
    { title: "X", details: ["Same bullet text."] },
    { title: "Y", details: ["Same bullet text."] },
  ]), /repeats a bullet/);
});

test("promotion resets releaseSectionGroups with releaseMessage", () => {
  const source = fs.readFileSync(new URL("../scripts/promote-alpha-to-main.js", import.meta.url), "utf8");
  assert.match(source, /releaseMessage: "",\s*releaseSectionGroups: \{\},/);
  const toAlpha = fs.readFileSync(new URL("../scripts/promote-develop-to-alpha.js", import.meta.url), "utf8");
  assert.match(toAlpha, /delete alpha\.releaseSectionGroups/);
});

const HIGHLIGHTS = [
  { title: "Multi-server support", summary: "Watch from several media servers in one place." },
  { title: "Genre charts", summary: "See which genres you watch most." },
];

test("releaseHighlights are copied onto the main entry and change the section title", () => {
  const sources = fixtureSources();
  sources.alpha.releaseHighlights = structuredClone(HIGHLIGHTS);
  const { mainEntry } = previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  assert.deepEqual(mainEntry.highlights, HIGHLIGHTS);
  assert.equal(changelogSectionGroups(mainEntry)[0].title, "Features");
  const plain = previewAlphaToMainRelease({ sources: fixtureSources(), impactViolations: () => [] }).mainEntry;
  assert.equal("highlights" in plain, false);
  assert.equal(changelogSectionGroups(plain)[0].title, "Features");
});

test("releaseHighlights refuse bad titles, summaries and duplicates", () => {
  const run = (highlights) => {
    const sources = fixtureSources();
    sources.alpha.releaseHighlights = highlights;
    return () => previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  };
  assert.throws(run([{ title: " ", summary: "A summary." }]), /non-empty title/);
  assert.throws(run([{ title: "X", summary: "" }]), /non-empty summary/);
  assert.throws(run([{ title: "X", summary: "Line one.\nLine two." }]), /one line/);
  assert.throws(run([{ title: "X", summary: "a".repeat(301) }]), /over 300/);
  assert.throws(run([{ title: "X", summary: "One." }, { title: "x", summary: "Two." }]), /repeats the title/);
  assert.throws(run("nope"), /must be an array/);
  assert.throws(run([{ title: "Edit generate-changelog-md.js", summary: "A summary." }]), /not publishable/);
});

test("promotion resets releaseHighlights with releaseMessage", () => {
  const source = fs.readFileSync(new URL("../scripts/promote-alpha-to-main.js", import.meta.url), "utf8");
  assert.match(source, /releaseSectionGroups: \{\},\s*releaseHighlights: \[\],/);
  const toAlpha = fs.readFileSync(new URL("../scripts/promote-develop-to-alpha.js", import.meta.url), "utf8");
  assert.match(toAlpha, /delete alpha\.releaseHighlights/);
});

test("preview requires a selected release summary and rejects versioned headings", () => {
  const sources = fixtureSources();
  const preview = () => previewAlphaToMainRelease({ sources, impactViolations: () => [] });
  sources.alpha.releaseSummary.features[0].title += " (v2.7.0)";
  assert.throws(preview, /omit version numbers/);
  delete sources.alpha.releaseSummary;
  assert.throws(preview, /selected during changelog review/);
});
