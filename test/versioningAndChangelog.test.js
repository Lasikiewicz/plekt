import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-versioning-");

const { categorizeEntries, simplifyEntries } = await import("../scripts/promote-develop-to-alpha.js");
const { buildChangelogSectionGroups } = await import("../scripts/changelog-sections.js");
const { bumpPatchVersion, createDevelopReset } = await import("../scripts/promote-alpha-to-main.js");
const { buildDevelopEntry, validateDevelopChangelog } = await import("../scripts/rebuild-develop-changelog.js");
const { synthesizeHeadline, isReleaseToolingText, filterChangelogDetails } = await import("../scripts/changelog-message.js");
const { describePendingDevelopBuild, describePendingAlphaBuild, handleChangelog, mergeChangelogEntries } = await import("../server/src/routes/maintenance.js");

test("simplifyEntries classifies and deduplicates features and fixes", () => {
  const entries = [
    {
      message: "feat: Feature - add real-time websocket and SSE notifications",
      details: [
        "feat: add event listeners on client",
        "fix: Fix - resolve connection drop on page unload",
        "fix: resolve connection drop on page unload", // duplicate
        "internal cleanup of unused imports",
      ],
    },
    {
      message: "fix: prevent memory leak on timer loop",
      details: [
        "fix: clear interval on socket termination",
        "✨ Feature: configurable reconnect cadence",
      ],
    },
  ];

  const simplified = simplifyEntries(entries);

  assert.ok(simplified.some((line) => line === "Feature: Add real-time websocket and SSE notifications"));
  assert.ok(simplified.some((line) => line === "Feature: Configurable reconnect cadence"));
  assert.ok(simplified.some((line) => line === "Fix: Resolve connection drop on page unload"));
  assert.ok(simplified.some((line) => line === "Fix: Prevent memory leak on timer loop"));
  assert.ok(simplified.some((line) => line === "Fix: Clear interval on socket termination"));
  assert.ok(simplified.some((line) => line === "Tweak: Internal cleanup of unused imports"));

  // Verify duplicates and duplicate prefix labels are removed and no icons are present
  assert.ok(!simplified.some((line) => /Feature:\s*(Feature|Feat)\b/i.test(line)), "No duplicate Feature: Feature prefixes");
  assert.ok(!simplified.some((line) => /Fix:\s*Fix\b/i.test(line)), "No duplicate Fix: Fix prefixes");
  const connectionDropFixes = simplified.filter((line) => line.includes("Resolve connection drop on page unload"));
  assert.equal(connectionDropFixes.length, 1);
  assert.ok(!simplified.some((line) => /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu.test(line)), "No icons/emojis should be present in changelog");
});

test("categorizeEntries preserves features, major fixes, and tweaks as separate sections", () => {
  const sections = categorizeEntries([
    { message: "feat: add guided onboarding", details: ["Add a resumable setup wizard"] },
    { message: "fix: prevent stale refreshes", details: ["Keep the current grid position"] },
    { message: "docs: update setup guide", details: ["Explain the new wizard"] },
  ]);

  assert.deepEqual(sections, {
    newFeatures: ["Add guided onboarding", "Add a resumable setup wizard"],
    majorBugFixes: ["Prevent stale refreshes", "Keep the current grid position"],
    tweaks: ["Update setup guide", "Explain the new wizard"],
  });
});

test("default changelog groups keep related product changes together", () => {
  const groups = buildChangelogSectionGroups({
    newFeatures: [
      "Redesign Settings as a task-oriented administration area",
      "Personalize recommendations from recent watch history.",
      "Add reviewable one-time Tautulli history imports.",
      "Add clearer progress feedback for background sync actions.",
    ],
    majorBugFixes: [
      "Keep removed TV shows out of Up Next.",
      "Show Importing while the backup and import request runs.",
      "Match pending actions by show identity and episode coordinates.",
      "Restore Jellyfin watched imports against current API field rules.",
    ],
    tweaks: [
      "Keep Up Next aligned with media-page watch state.",
      "Organize Manual Watch review actions by show, season, and episode.",
      "Keep recommendation exclusions saved across browsers.",
      "Surface sync outcomes and unresolved media matches.",
    ],
  });

  assert.deepEqual(groups.newFeatures.map((group) => group.title), [
    "Settings",
    "Discover & recommendations",
    "Tautulli imports",
    "Sync & connection recovery",
  ]);
  assert.deepEqual(groups.majorBugFixes.map((group) => group.title), [
    "Up Next & watch-state",
    "Tautulli imports",
    "Manual Watch & watch actions",
    "Sync & provider recovery",
  ]);
  assert.deepEqual(groups.tweaks.map((group) => group.title), [
    "Up Next & watch-state",
    "Manual Watch review",
    "Discover & recommendations",
    "Sync & connection recovery",
  ]);
  assert.equal(
    groups.majorBugFixes.flatMap((group) => group.details).length,
    4,
  );
});

test("categorizeEntries drops changelog-process entries and bullets during promotion", () => {
  const sections = categorizeEntries([
    {
      message: "fix: TV show detail and grid bulk-watch fixes",
      details: [
        "Restore the missing three-dot overflow menu on TV Shows grid cards",
        "Trimmed the alpha build 1 changelog entry down to the actual TV show detail and grid bulk-watch fixes, dropping unrelated changelog-process bullets that had been folded in",
      ],
    },
    {
      message: "docs: consolidate v0.12.11 changelog entry into higher-level bullets",
      details: ["Consolidate changelog entries at every promotion stage"],
    },
    {
      message: "chore: reset develop build counter after promotion to alpha",
      details: ["Reset develop build counter after promotion to alpha"],
    },
  ]);

  assert.deepEqual(sections, {
    newFeatures: [],
    majorBugFixes: ["TV show detail and grid bulk-watch fixes", "Restore the missing three-dot overflow menu on TV Shows grid cards"],
    tweaks: [],
  });
  assert.deepEqual(simplifyEntries([
    {
      message: "fix: TV show detail and grid bulk-watch fixes",
      details: [
        "Restore the missing three-dot overflow menu on TV Shows grid cards",
        "Trimmed the alpha build 1 changelog entry down to the actual TV show detail and grid bulk-watch fixes, dropping unrelated changelog-process bullets that had been folded in",
      ],
    },
    { message: "docs: consolidate v0.12.11 changelog entry into higher-level bullets" },
    { message: "chore: reset develop build counter after promotion to alpha" },
  ]), [
    "Fix: TV show detail and grid bulk-watch fixes",
    "Fix: Restore the missing three-dot overflow menu on TV Shows grid cards",
  ]);
});

test("bumpPatchVersion increments only the patch (3rd segment)", () => {
  assert.equal(bumpPatchVersion("0.8.6"), "0.8.7");
  assert.equal(bumpPatchVersion("0.8.6.0.0"), "0.8.7");
  assert.equal(bumpPatchVersion("1.2.9"), "1.2.10");
});

// The dev counter returns to 0, not 1, so the first "Push to git" of the new
// cycle is <release>.0.1 and the five-segment ladder stays contiguous. Starting
// at 1 made the first develop build <release>.0.2, because
// rebuild-develop-changelog.js increments before writing.
//
// The recorded version is the five-segment release itself, which is also what
// the release's freshly stamped public assets carry - currentAssetVersion() in
// scripts/asset-versions.js reads this manifest first, so the two must agree or
// `npm run build` fails on the next develop commit. See docs/decisions.md entry 18.
test("createDevelopReset starts the released cycle at dev build 0", () => {
  assert.deepEqual(createDevelopReset({
    version: "0.16.1",
    resetCommit: "release-commit",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }), {
    version: "0.16.1.0.0",
    build: 0,
    resetCommit: "release-commit",
    updatedAt: "2026-01-01T00:00:00.000Z",
    entries: [],
  });
});

test("createDevelopReset normalizes a version that already has build segments", () => {
  // Defensive: the release version handed in should be three segments, but if a
  // five-segment build version arrives it must not produce 0.16.1.4.2.0.0.
  const reset = createDevelopReset({ version: "0.16.1.4.2", resetCommit: "c", updatedAt: "" });
  assert.equal(reset.version, "0.16.1.0.0");
  assert.equal(reset.build, 0);
});

test("buildDevelopEntry consolidates every real commit since the reset anchor into one entry", () => {
  const commits = [
    { id: "c1", message: "feat: add filters\n\n- Filter by watch status" },
    { id: "c2", message: "chore: bump develop build for c1" }, // noise - excluded
    { id: "c3", message: "test: cover the new filter" }, // non-release-type - excluded
    { id: "c4", message: "fix: resolve crash on empty list\n\n- No longer crashes with zero results" },
  ];

  const entry = buildDevelopEntry({
    commits,
    headCommit: "c4",
    date: "2026-01-01T00:00:00.000Z",
    author: "Someone",
    nextBuild: 3,
  });

  assert.equal(entry.build, 3);
  assert.equal(entry.commit, "c4");
  // The headline covers every real commit in range, not just the most recent one
  assert.equal(entry.message, "This update includes add filters and resolve crash on empty list.");
  assert.deepEqual(entry.details, ["Filter by watch status", "No longer crashes with zero results"]);
});

test("synthesizeHeadline covers one, two, and three or more messages", () => {
  assert.equal(synthesizeHeadline(["Fix - Resolve crash on empty list"]), "Fix - Resolve crash on empty list");
  assert.equal(
    synthesizeHeadline(["Fix - Resolve crash on empty list", "Feature - Add filters"]),
    "This update includes resolve crash on empty list and add filters.",
  );
  assert.equal(
    synthesizeHeadline(["Fix - Speed up TV show detail loading", "Fix - Clean up bio page layout", "Fix - Center the setup wizard"]),
    "This update includes speed up TV show detail loading, clean up bio page layout, and center the setup wizard.",
  );
});

test("synthesizeHeadline unwraps an already-composite headline instead of nesting it", () => {
  const result = synthesizeHeadline(["This update includes speed up loading and clean up layout.", "Fix - Center the setup wizard"]);
  assert.equal(result, "This update includes speed up loading and clean up layout and center the setup wizard.");
});

test("release-tooling bullets are stripped from changelog details regardless of the commit's own type", () => {
  const bullets = [
    "Split the Born/From details on the cast bio page into separate lines",
    "Pre-push hook now validates the changelog committed in the exact commit being pushed to develop, rejecting the push if it's missing or stale",
    "Added rebuild-develop-changelog.js --check mode used by the new guard",
  ];
  assert.equal(isReleaseToolingText(bullets[1]), true);
  assert.deepEqual(filterChangelogDetails(bullets), ["Split the Born/From details on the cast bio page into separate lines"]);
});

test("buildDevelopEntry excludes release-tooling bullets even from an otherwise real fix commit", () => {
  const commits = [{
    id: "c1",
    message: "fix: clean up the bio page and guard develop pushes\n\n- Split the Born/From details on the cast bio page into separate lines\n- Pre-push hook now validates the changelog committed in the exact commit being pushed to develop, rejecting the push if it's missing or stale",
  }];
  const entry = buildDevelopEntry({ commits, headCommit: "c1", date: "2026-01-01T00:00:00.000Z", author: "Someone", nextBuild: 1 });
  assert.deepEqual(entry.details, ["Split the Born/From details on the cast bio page into separate lines"]);
});

test("buildDevelopEntry returns null when nothing in range is user-facing", () => {
  const commits = [
    { id: "c1", message: "chore: bump alpha build for abc123" },
    { id: "c2", message: "Merge branch 'main' into develop" },
    { id: "c3", message: "test: fix flaky assertion" },
  ];

  const entry = buildDevelopEntry({ commits, headCommit: "c3", date: "2026-01-01T00:00:00.000Z", author: "Someone", nextBuild: 1 });
  assert.equal(entry, null);
});

test("buildDevelopEntry rejects a release-type commit with no bullet body", () => {
  const commits = [{ id: "c1", message: "fix: keep controls visible" }];
  assert.throws(
    () => buildDevelopEntry({ commits, headCommit: "c1", date: "2026-01-01T00:00:00.000Z", author: "Someone", nextBuild: 1 }),
    /Refusing to rebuild/,
  );
});

test("validateDevelopChangelog accepts a committed entry that covers the release commits", () => {
  const commits = [
    { id: "product", message: "fix: keep watch dates in episode order\n\n- Space bulk watch dates by runtime" },
    { id: "changelog", message: "chore: rebuild develop changelog" },
  ];
  const changelog = {
    build: 7,
    updatedAt: "2026-01-01T00:00:00.000Z",
    entries: [{
      build: 7,
      date: "2026-01-01T00:00:00.000Z",
      commit: "product",
      message: "Fix - Keep watch dates in episode order",
      details: ["Space bulk watch dates by runtime"],
    }],
  };

  assert.doesNotThrow(() => validateDevelopChangelog({ changelog, commits, headCommit: "changelog" }));
});

test("validateDevelopChangelog rejects a stale or empty committed entry", () => {
  const commits = [{ id: "product", message: "fix: keep watch dates in episode order\n\n- Space bulk watch dates by runtime" }];
  assert.throws(
    () => validateDevelopChangelog({
      changelog: { build: 7, updatedAt: "2026-01-01T00:00:00.000Z", entries: [] },
      commits,
      headCommit: "product",
    }),
    /Develop changelog is stale/,
  );
});

test("describePendingDevelopBuild identifies newer builds", () => {
  const local = { build: 2 };
  const remote = {
    build: 4,
    entries: [
      { build: 4, message: "Build 4" },
      { build: 3, message: "Build 3" },
      { build: 2, message: "Build 2" },
      { build: 1, message: "Build 1" },
    ],
  };

  const pending = describePendingDevelopBuild(local, remote);
  assert.equal(pending.newerBuildAvailable, true);
  assert.equal(pending.latestBuild, 4);
  assert.equal(pending.pendingEntries.length, 2);
  assert.deepEqual(pending.pendingEntries.map((e) => e.build), [4, 3]);
});

test("describePendingDevelopBuild ignores an older remote cycle after a main promotion", () => {
  // The local develop checkout moves to the released version/build 1 when
  // Force to main completes. The remote develop branch can briefly retain the
  // previous release's higher build number until the next normal push.
  const local = { version: "0.16.1", build: 1 };
  const remote = { version: "0.16.0", build: 68, entries: [{ build: 68, message: "Previous cycle" }] };

  const pending = describePendingDevelopBuild(local, remote);
  assert.equal(pending.newerBuildAvailable, false);
  assert.deepEqual(pending.pendingEntries, []);
});

test("mergeChangelogEntries keeps local summary and thematic groups when the remote copy is older", () => {
  const local = {
    version: "1.1.2",
    message: "Grouped release",
    sections: { newFeatures: ["Settings redesign"] },
    releaseSummary: { features: [{ title: "Settings redesign", summary: "Find settings in fewer steps." }], alsoNew: [] },
    sectionGroups: {
      newFeatures: [{ title: "Settings", details: ["Settings redesign"] }],
    },
  };
  const remote = {
    version: "1.1.2",
    message: "Grouped release",
    sections: { newFeatures: ["Settings redesign"] },
  };

  const [merged] = mergeChangelogEntries([local], [remote]);
  assert.deepEqual(merged.sectionGroups, local.sectionGroups);
  assert.deepEqual(merged.releaseSummary, local.releaseSummary);
});

test("handleChangelog returns channel metadata properly", async () => {
  const prevChannel = process.env.BUILD_CHANNEL;

  try {
    // 1. Test develop
    process.env.BUILD_CHANNEL = "develop";
    let statusCode = 200;
    let jsonBody = null;
    const req = {
      method: "GET",
      query: {},
      get: () => "",
    };
    const res = {
      status(code) { statusCode = code; return this; },
      set() { return this; },
      send(body) { jsonBody = typeof body === "string" ? JSON.parse(body) : body; return this; },
      json(body) { return this.send(body); },
    };

    await handleChangelog(req, res);
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.channel, "develop");
    if (jsonBody.developBuild) {
      assert.equal(typeof jsonBody.developBuild.build, "number");
    }

    // 2. Test release
    process.env.BUILD_CHANNEL = "release";
    await handleChangelog(req, res);
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.channel, "release");

    // 3. Test latest
    process.env.BUILD_CHANNEL = "latest";
    await handleChangelog(req, res);
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.channel, "release");

    // 4. Test stable
    process.env.BUILD_CHANNEL = "stable";
    await handleChangelog(req, res);
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.channel, "release");
  } finally {
    process.env.BUILD_CHANNEL = prevChannel;
  }
});

test("develop notes omit the disabled Full Sync tracker stage while preserving ordinary delivery", () => {
  const entry = buildDevelopEntry({ commits: [{ id: "c1", message: [
    "feat: review server writes during Full Sync", "",
    "- Full Sync adds only the plays Trakt and Simkl are missing, never removes history, and reports plays Simkl declines",
    "- Sync Activity explains ordinary tracker retries",
  ].join("\n") }] });
  assert.deepEqual(entry.details, ["Sync Activity explains ordinary tracker retries"]);
});

test("develop notes rewrite internal API paths from committed Up Next bullets for alpha promotion", () => {
  const entry = buildDevelopEntry({ commits: [{ id: "c2", message: [
    "feat: verify and report Up Next rail consistency across media apps", "",
    "- Report separate membership and display-order outcomes across Plex, Emby, Jellyfin, and Silo with eight reconciled reasons via GET /api/up-next/report, Up Next sync status, README, and in-app help",
  ].join("\n") }] });
  assert.deepEqual(entry.details, [
    "Report separate Up Next membership and display-order outcomes across Plex, Emby, Jellyfin, and Silo with eight reconciled reasons in Up Next sync status and help",
  ]);
  assert.doesNotMatch(entry.details[0], /\/api\//);
});
