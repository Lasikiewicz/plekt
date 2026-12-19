import test from "node:test";
import assert from "node:assert/strict";
import { generateReleaseNotes, getReleaseMetadata } from "../scripts/generate-release-notes.js";

const mainManifest = {
  version: "1.0.0",
  entries: [{
    version: "1.0.0",
    message: "Safer and more explainable synchronization.",
    websiteUrl: "https://plembfin.com",
    sections: {
      newFeatures: ["Explainable Sync Activity"],
      majorBugFixes: ["Repair provider identity matches"],
      tweaks: ["Improve first-run guidance"],
    },
  }],
};

const alphaManifest = {
  baseVersion: "1.0.0",
  build: 2,
  entries: [{
    build: 2,
    version: "1.0.0.2",
    message: "Improve the alpha installer experience.",
    details: ["Improve the alpha installer experience."],
    sections: { newFeatures: [], majorBugFixes: [], tweaks: [] },
  }],
};

test("main release metadata uses the stable release tag", () => {
  assert.deepEqual(getReleaseMetadata({ channel: "main", manifest: mainManifest }), {
    channel: "main",
    entry: mainManifest.entries[0],
    version: "1.0.0",
    build: null,
    tagName: "v1.0.0",
    title: "Plekt v1.0.0",
  });
});

test("alpha release metadata uses the numbered prerelease tag", () => {
  const metadata = getReleaseMetadata({ channel: "alpha", manifest: alphaManifest });
  assert.equal(metadata.tagName, "v1.0.0-alpha.2");
  assert.equal(metadata.title, "Plekt v1.0.0-alpha.2");
  assert.equal(metadata.build, 2);
});

test("release notes render categorized changes and shared release guidance", () => {
  const notes = generateReleaseNotes({
    channel: "main",
    manifest: mainManifest,
    repository: "Lasikiewicz/plekt",
    commit: "0123456789abcdef",
  });

  assert.match(notes, /## What changed in this release/);
  assert.match(notes, /### New Features\n\n- Explainable Sync Activity/);
  assert.match(notes, /### Bug Fixes\n\n- Repair provider identity matches/);
  assert.match(notes, /## Start safely/);
  assert.ok(notes.includes("[Plekt.net](https://plekt.net) · [Discord](https://discord.gg/7ZmEGKcRC5)"));
  assert.match(notes, /## Known limitations/);
  assert.match(notes, /ghcr\.io\/lasikiewicz\/plekt:latest/);
  assert.match(notes, /v1\.0\.0/);
  assert.match(notes, /Build commit: \[0123456\]/);
  assert.doesNotMatch(notes, /Plekt v1\.0\.0 is a self-hosted watch-state hub/);
  assert.doesNotMatch(notes, /## Screenshots/);
  assert.doesNotMatch(notes, /!\[/);
});

test("alpha release notes identify the build as prerelease software", () => {
  const notes = generateReleaseNotes({ channel: "alpha", manifest: alphaManifest });
  assert.match(notes, /v1\.0\.0-alpha\.2/);
  assert.match(notes, /Alpha builds are pre-release software/);
  assert.match(notes, /ghcr\.io\/lasikiewicz\/plekt:alpha-2/);
  assert.doesNotMatch(notes, /Plekt v1\.0\.0-alpha\.2 is an alpha build/);
  assert.doesNotMatch(notes, /## Screenshots/);
});

test("highlights open the release notes, then Full changelog with a Features section", () => {
  const manifest = structuredClone(mainManifest);
  manifest.entries[0].highlights = [
    { title: "Multi-server support", summary: "Watch from several servers." },
    { title: "Multi-user support", summary: "Each person gets their own history." },
  ];
  const notes = generateReleaseNotes({ channel: "main", manifest, repository: "Lasikiewicz/plekt" });
  assert.match(notes, /### New Features\n\n\*\*Multi-server support\*\*  \nWatch from several servers\.\n\n\*\*Multi-user support\*\*  \nEach person gets their own history\.\n\n### Full changelog\n\n#### Features\n\n- Explainable Sync Activity/);
  assert.match(notes, /#### Bug Fixes\n\n- Repair provider identity matches/);
  assert.doesNotMatch(notes, /### New Features\n\n- /);
});

test("changelogHighlights cleans the list and plain entries keep their New Features title", async () => {
  const { changelogHighlights, changelogSectionGroups } = await import("../scripts/changelog-sections.js");
  const entry = { ...mainManifest.entries[0], highlights: [{ title: " A ", summary: " B " }, { title: "", summary: "x" }] };
  assert.deepEqual(changelogHighlights(entry), [{ title: "A", summary: "B" }]);
  assert.equal(changelogSectionGroups(entry)[0].title, "Features");
  assert.equal(changelogSectionGroups(mainManifest.entries[0])[0].title, "New Features");
  assert.deepEqual(changelogHighlights(mainManifest.entries[0]), []);
});

test("structured stable announcements share the GitHub and Discord body", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-discord-"));
  try {
    const manifest = { version: "2.7.0", entries: [{
      version: "2.7.0",
      message: "Find titles more easily.",
      releaseSummary: {
        features: [{ title: "Search filters", summary: "Find films by title." }],
        alsoNew: ["Stats loads faster."],
        worthKnowing: "Your saved filters carry over.",
      },
      details: ["Full detail appears on the changelog page."],
    }] };
    const notes = generateReleaseNotes({ channel: "main", manifest });
    assert.equal(notes, [
      "Find titles more easily.", "", "### Search filters", "", "Find films by title.", "",
      "### Also new", "", "- Stats loads faster.", "", "### Worth knowing", "",
      "Your saved filters carry over.", "", "[Read the full changelog](https://plekt.net/changelog)", "",
    ].join("\n"));
    fs.writeFileSync(path.join(cwd, "changelog.json"), JSON.stringify(manifest));
    const script = fileURLToPath(new URL("../scripts/notify-discord-release.js", import.meta.url));
    const result = JSON.parse(execFileSync(process.execPath, [script, "main", "--dry-run"], { cwd, encoding: "utf-8" }));
    assert.equal(result.embeds[0].description, notes.trimEnd());
  } finally {
    fs.rmSync(path.join(cwd, "changelog.json"), { force: true });
    fs.rmdirSync(cwd);
  }
});
