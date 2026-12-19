#!/usr/bin/env node

// Packages develop's current rolling entry (everything since the last "Force
// to alpha") as its own standalone alpha build entry, bumps the alpha build
// (4th version segment), and resets develop for the next cycle. Run locally
// as part of "Force to alpha", before the force-push - the pushed commit
// already carries the correct, complete alpha entry, so neither branch needs
// a CI job to generate or fix it up afterward.
//
// alpha accumulates one entry per "Force to alpha" call within the same
// pre-release cycle (newest first, same convention as changelog.json's main
// entries) rather than merging each call into a single rolling entry - a
// user checking for updates mid-cycle sees exactly what changed in each
// build they haven't pulled yet (see describePendingAlphaBuild in
// server/src/routes/maintenance.js), instead of the same re-merged sentence
// growing a little longer every time. Consolidating the whole cycle into one
// clean release note happens once, in promoteAlphaToMain, when there is a
// complete and final set of builds to summarize - not speculatively on every
// intermediate "Force to alpha" call.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHANGELOG_ALPHA_MAX_BULLETS, changelogEntryQualityViolations, changelogEntryProcessViolations, dedupeChangelogDetails, filterChangelogEntries, synthesizeHeadline } from "./changelog-message.js";
import { buildChangelogSectionGroups } from "./changelog-sections.js";
import { buildVersion } from "./version.js";
import { changedFilesForCommit, commitsSinceLastEntry, gitHeadAuthor, gitHeadCommit } from "./changelog-git-helpers.js";
import { validateDevelopChangelog } from "./rebuild-develop-changelog.js";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const changelogPath = path.join(root, "changelog.json");
const alphaChangelogPath = path.join(root, "changelog.alpha.json");
const developChangelogPath = path.join(root, "changelog.develop.json");

const TOOLING_ONLY_ALLOWED_PREFIXES = [".claude/", ".github/", ".githooks/", "docs/", "plan/", "scripts/", "test/"];
const TOOLING_ONLY_ALLOWED_FILES = new Set([".gitignore", "CLAUDE.md"]);

function assertHotfixEligible({ entries, sections }) {
  const entry = entries[0];
  const fragments = Array.isArray(entry?.messageFragments) && entry.messageFragments.length
    ? entry.messageFragments
    : [entry?.message].filter(Boolean);
  const detailCount = Array.isArray(entry?.details) ? entry.details.filter(Boolean).length : 0;
  const isOneFix = entries.length === 1
    && fragments.length === 1
    && /^fix(?:\([^)]*\))?\s*[:-]/i.test(String(fragments[0] || ""))
    && detailCount === 1
    && sections.newFeatures.length === 0
    && sections.majorBugFixes.length === 1
    && sections.tweaks.length === 0;
  if (!isOneFix) {
    throw new Error("Refusing --hotfix: it is only for exactly one conventional fix commit that produces exactly one user-visible Fix bullet, with no features or tweaks. Use the normal alpha path when the entry has more content.");
  }
}

function assertToolingOnlyEligible({ develop, commit }) {
  const anchorCommit = String(develop.resetCommit || "").trim();
  if (!anchorCommit) {
    throw new Error("Refusing --tooling-only: changelog.develop.json has no resetCommit anchor.");
  }

  const alphaRef = spawnSync("git", ["rev-parse", "--verify", "origin/alpha^{commit}"], { cwd: root, encoding: "utf8" });
  if (alphaRef.status !== 0) {
    throw new Error("Refusing --tooling-only: fetch origin/alpha before checking the tooling-only change range.");
  }
  const alphaCommit = alphaRef.stdout.trim();
  const alphaIsAncestor = spawnSync("git", ["merge-base", "--is-ancestor", alphaCommit, commit], { cwd: root, stdio: "ignore" });
  if (alphaIsAncestor.status !== 0) {
    throw new Error("Refusing --tooling-only: origin/alpha must be an ancestor of develop. Reconcile the branches first.");
  }

  const changed = spawnSync("git", ["diff", "--name-only", `${alphaCommit}..${commit}`], { cwd: root, encoding: "utf8" });
  if (changed.status !== 0) {
    throw new Error(`Refusing --tooling-only: could not inspect changes since origin/alpha: ${changed.stderr || changed.stdout}`);
  }
  const changedPaths = String(changed.stdout || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  if (!changedPaths.length) {
    throw new Error("Refusing --tooling-only: there are no committed tooling changes since origin/alpha.");
  }
  const unexpectedPaths = changedPaths.filter((file) =>
    !TOOLING_ONLY_ALLOWED_FILES.has(file)
    && !TOOLING_ONLY_ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix)));
  if (unexpectedPaths.length) {
    throw new Error(`Refusing --tooling-only: these paths are outside the maintainer/tooling allowlist:\n${unexpectedPaths.map((file) => `- ${file}`).join("\n")}`);
  }

  const resetIsAncestor = spawnSync("git", ["merge-base", "--is-ancestor", anchorCommit, commit], { cwd: root, stdio: "ignore" });
  if (resetIsAncestor.status !== 0) {
    throw new Error(`Refusing --tooling-only: changelog.develop.json resetCommit ${anchorCommit.slice(0, 7)} is not an ancestor of HEAD.`);
  }
  const commits = commitsSinceLastEntry(root, anchorCommit, commit);
  const userFacingEntry = validateDevelopChangelog({
    changelog: develop,
    commits,
    headCommit: commit,
    changedFilesForCommitFn: (commitId) => changedFilesForCommit(root, commitId),
  });
  if (userFacingEntry || (Array.isArray(develop.entries) && develop.entries.length > 0)) {
    throw new Error("Refusing --tooling-only: develop contains user-facing changes. Use the standard alpha promotion path.");
  }
}

export function categorizeEntries(entries = []) {
  const newFeatures = [];
  const majorBugFixes = [];
  const tweaks = [];

  for (const entry of filterChangelogEntries(entries)) {
    const lines = [
      entry.message,
      ...(Array.isArray(entry.details) ? entry.details : []),
    ].filter(Boolean);

    for (const rawLine of lines) {
      let line = String(rawLine).trim();
      if (!line) continue;

      // Strip all emoji/icon characters
      line = line.replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, "").trim();

      const entryType = String(entry.message || "").match(/^([a-zA-Z]+)(?:\([^)]*\))?\s*(?::|\s+-)/)?.[1]?.toLowerCase() || "";
      const isTweak = /^(internal|docs?|documentation|test|refactor|chore|style)\b/i.test(line);
      const explicitFeat = /^(feat|feature|add)\b/i.test(line);
      const explicitFix = /^(fix|bug|repair|patch|security)\b/i.test(line);
      let isFeat = explicitFeat || (!explicitFix && !isTweak && ["feat", "feature"].includes(entryType));
      let isFix = explicitFix || (!explicitFeat && !isTweak && ["fix", "security"].includes(entryType));

      while (/^(feat|feature|enhancement|enhance|add|fix|bug|repair|patch)\s*[:-]\s*/i.test(line)) {
        if (/^(feat|feature|enhancement|enhance|add)\b/i.test(line)) isFeat = true;
        if (/^(fix|bug|repair|patch)\b/i.test(line)) isFix = true;
        line = line.replace(/^(feat|feature|enhancement|enhance|add|fix|bug|repair|patch)\s*[:-]\s*/i, "").trim();
      }

      line = line.replace(/^(docs?|documentation|test|refactor|chore|style|perf|performance)\s*[:-]\s*/i, "").trim();

      if (!line) continue;
      line = line.charAt(0).toUpperCase() + line.slice(1);

      if (isFeat) {
        newFeatures.push(line);
      } else if (isFix) {
        majorBugFixes.push(line);
      } else {
        tweaks.push(line);
      }
    }
  }

  // Deduplicate and simplify
  const dedup = (arr) => dedupeChangelogDetails(arr);
  const cleanFeatures = dedup(newFeatures);
  const cleanFixes = dedup(majorBugFixes).filter((item) => !cleanFeatures.some((feature) => dedupeChangelogDetails([feature, item]).length === 1));
  const cleanTweaks = dedup(tweaks).filter((item) => !cleanFeatures.some((feature) => dedupeChangelogDetails([feature, item]).length === 1) && !cleanFixes.some((fix) => dedupeChangelogDetails([fix, item]).length === 1));

  return { newFeatures: cleanFeatures, majorBugFixes: cleanFixes, tweaks: cleanTweaks };
}

// Formats an already-categorized {newFeatures, majorBugFixes, tweaks} section
// set into the flat "Feature:/Fix:/Tweak:" bullet list stored on a changelog
// entry. Split out from simplifyEntries so promoteDevelopToAlpha can format a
// *merged* sections object (see mergeSections) without re-deriving
// categorization from raw entry text - re-running categorizeEntries over a
// previously-built alpha entry would treat that entry's own synthesized
// headline sentence as a new bullet to categorize (it matches none of the
// feat/fix patterns, so it silently lands in tweaks).
export function formatSections({ newFeatures = [], majorBugFixes = [], tweaks = [] } = {}) {
  const result = [];
  if (newFeatures.length) result.push(...newFeatures.map((item) => `Feature: ${item}`));
  if (majorBugFixes.length) result.push(...majorBugFixes.map((item) => `Fix: ${item}`));
  if (tweaks.length) result.push(...tweaks.map((item) => `Tweak: ${item}`));
  return result.length ? result : ["Consolidated updates and improvements from develop"];
}

// Combines two already-categorized section sets, applying the same
// dedupe-and-cross-category-exclusion rules categorizeEntries uses so a bullet
// present in both never appears twice or in two sections at once. Used by
// promoteAlphaToMain to fold every alpha build entry's own sections together
// at Force-to-main time, since each entry already carries correctly
// categorized sections from when promoteDevelopToAlpha built it - re-running
// categorizeEntries over an entry's synthesized `message` sentence instead of
// merging its `sections` directly would treat that sentence as an uncategorized
// bullet and land it in tweaks as a garbled duplicate.
export function mergeSections(a = {}, b = {}) {
  const dedup = (arr) => dedupeChangelogDetails(arr);
  const newFeatures = dedup([...(a.newFeatures || []), ...(b.newFeatures || [])]);
  const majorBugFixes = dedup([...(a.majorBugFixes || []), ...(b.majorBugFixes || [])]).filter((item) => !newFeatures.some((feature) => dedupeChangelogDetails([feature, item]).length === 1));
  const tweaks = dedup([...(a.tweaks || []), ...(b.tweaks || [])]).filter((item) => !newFeatures.some((feature) => dedupeChangelogDetails([feature, item]).length === 1) && !majorBugFixes.some((fix) => dedupeChangelogDetails([fix, item]).length === 1));
  return { newFeatures, majorBugFixes, tweaks };
}

export function simplifyEntries(entries = []) {
  return formatSections(categorizeEntries(entries));
}

export function promoteDevelopToAlpha({ sourceDate = new Date().toISOString(), sourceAuthor = "system", commit = "", resetAnchorCommit = "", toolingOnly = false, hotfix = false } = {}) {
  if (toolingOnly && hotfix) throw new Error("Refusing to combine --tooling-only and --hotfix.");
  let mainVersion = "0.0.0";
  try {
    mainVersion = JSON.parse(fs.readFileSync(changelogPath, "utf8")).version || "0.0.0";
  } catch { }

  let alpha;
  try {
    alpha = JSON.parse(fs.readFileSync(alphaChangelogPath, "utf8"));
  } catch {
    alpha = { baseVersion: mainVersion, build: 0, releaseMessage: "", entries: [] };
  }
  if (!Array.isArray(alpha.entries)) alpha.entries = [];

  // main moved forward since the last promotion (a "Force to main" landed) -
  // start a fresh alpha cycle instead of merging into now-stale content.
  if (alpha.baseVersion !== mainVersion) {
    alpha = { baseVersion: mainVersion, build: 0, releaseMessage: "", entries: [] };
  }

  let develop;
  try {
    develop = JSON.parse(fs.readFileSync(developChangelogPath, "utf8"));
  } catch {
    develop = { build: 0, resetCommit: "", entries: [] };
  }
  if (!Array.isArray(develop.entries)) develop.entries = [];

  if (toolingOnly) assertToolingOnlyEligible({ develop, commit: commit || gitHeadCommit(root) });

  const nextAlphaBuild = Number(alpha.build || 0) + 1;
  // Five segments: major.minor.patch.alpha.dev. An alpha build sits at dev 0
  // because it is the point every following develop build counts up from.
  //
  // docs/decisions.md entry 7 previously cut the fifth segment, because it was
  // always zero, no comparison read it, and it rendered as noise ("v0.14.0.3.0").
  // Both halves of that are now false: the segment carries develop's build
  // counter, compareBuildVersions reads it, and formatBuildVersion trims trailing
  // zeros so this still displays as "v1.1.0.1". Do not cut it again without
  // reading entry 7 and its superseding entry.
  const alphaVersion = buildVersion(alpha.baseVersion || mainVersion, nextAlphaBuild, 0);

  // This is a standalone entry for just this build - only develop's own current work,
  // not merged with any earlier alpha build this cycle. See the module comment above.
  const developEntries = filterChangelogEntries(develop.entries);
  const sections = toolingOnly
    ? { newFeatures: [], majorBugFixes: [], tweaks: [] }
    : hotfix
      ? { newFeatures: [], majorBugFixes: dedupeChangelogDetails(developEntries.flatMap((entry) => Array.isArray(entry.details) ? entry.details : [])), tweaks: [] }
      : categorizeEntries(develop.entries);
  if (hotfix) assertHotfixEligible({ entries: developEntries, sections });
  const simplifiedDetails = toolingOnly ? [] : formatSections(sections);

  // A develop entry can already be a synthesized composite of several commits or
  // several "Push to git" runs (rebuild-develop-changelog.js folds all of them into one
  // entry) - use its own atomic messageFragments when present instead of its single
  // flattened `message`, so this build's own headline, and later promoteAlphaToMain
  // folding several builds together, always work from true atomic fragments instead of
  // re-wrapping an already-composite sentence as if it were one unsplittable piece.
  const messageFragments = toolingOnly ? [] : developEntries.flatMap((entry) =>
    Array.isArray(entry.messageFragments) && entry.messageFragments.length ? entry.messageFragments : [entry.message]);
  const mainMessage = toolingOnly
    ? "Tooling-only alpha build; no user-facing application changes."
    : synthesizeHeadline(messageFragments) || "Consolidated develop updates";

  const alphaEntry = {
    build: nextAlphaBuild,
    version: alphaVersion,
    shortVersion: alphaVersion,
    date: sourceDate,
    commit: commit || developEntries[0]?.commit || "",
    message: mainMessage,
    author: sourceAuthor,
    details: simplifiedDetails,
    sections,
    sectionGroups: buildChangelogSectionGroups(sections),
    ...(toolingOnly ? { toolingOnly: true } : {}),
  };
  if (messageFragments.length > 1) alphaEntry.messageFragments = messageFragments;

  // Safety net: categorizeEntries/simplifyEntries already filter recognized
  // release-process text, but check the assembled entry directly before it
  // is ever written, rather than relying only on a separate step run
  // afterward that could be skipped.
  const violations = changelogEntryProcessViolations(alphaEntry);
  if (violations.length > 0) {
    throw new Error(`Refusing to promote develop to alpha: the entry contains release-process notes:\n${violations.map((v) => `- ${v}`).join("\n")}`);
  }

  // Testers read this entry, so it has to read as release notes rather than a
  // dump of every commit since the last promotion. See
  // changelogEntryQualityViolations for why each rule exists.
  if (!toolingOnly) {
    const quality = changelogEntryQualityViolations(alphaEntry, {
      maxBullets: CHANGELOG_ALPHA_MAX_BULLETS,
      minBullets: hotfix ? 1 : undefined,
      boundary: "alpha",
    });
    if (quality.length > 0) {
      throw new Error(`Refusing to promote develop to alpha: the entry is not publishable:\n${quality.map((v) => `- ${v}`).join("\n")}`);
    }
  }

  alpha.build = nextAlphaBuild;
  alpha.version = alphaVersion;
  alpha.shortVersion = alphaVersion;
  alpha.updatedAt = sourceDate;
  // A new alpha build changes the release scope, so any concise Main headline
  // from an earlier review is stale and must be recreated before promotion.
  alpha.releaseMessage = "";
  // Curated release groups describe the reviewed scope too, so they go stale the same way.
  delete alpha.releaseSectionGroups;
  delete alpha.releaseHighlights;
  delete alpha.releaseSummary;
  // Newest first, same convention as changelog.json's main entries - accumulates
  // across the cycle until promoteAlphaToMain consolidates and resets it.
  alpha.entries = [alphaEntry, ...alpha.entries];

  // Reset develop's rolling entry and its dev counter for the next alpha build.
  // The dev segment counts develop builds *since the last alpha build*, so it
  // returns to 0 here and the next "Push to git" becomes
  // <base>.<nextAlphaBuild>.1. The version recorded is this alpha build's own,
  // which is also what the freshly stamped public assets carry, so
  // currentAssetVersion() in asset-versions.js keeps agreeing with the tree.
  develop = {
    version: alphaVersion,
    build: 0,
    resetCommit: resetAnchorCommit || commit || develop.resetCommit || "",
    updatedAt: sourceDate,
    entries: [],
  };

  fs.writeFileSync(alphaChangelogPath, `${JSON.stringify(alpha, null, 2)}\n`);
  fs.writeFileSync(developChangelogPath, `${JSON.stringify(develop, null, 2)}\n`);

  // Public assets are cached immutably for a year against their `?v=` query, so
  // the query has to move whenever the build does. Without this every alpha
  // build in a cycle shared one asset version, and a tester who pulled a new
  // image could still be running the previous build's JavaScript.
  const assetResult = spawnSync(process.execPath, [path.join(root, "scripts", "asset-versions.js"), "--write", `--version=${alphaVersion}`], {
    cwd: root,
    encoding: "utf8",
  });
  if (assetResult.status !== 0) {
    throw new Error(`Failed to stamp public assets with ${alphaVersion}: ${assetResult.stderr || assetResult.stdout}`);
  }
  console.log(String(assetResult.stdout || "").trim());

  console.log(`Promoted develop to Alpha build ${nextAlphaBuild} (v${alphaVersion})`);
  return { alpha, develop };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== "--tooling-only" && arg !== "--hotfix");
  if (unknownArgs.length || args.filter((arg) => arg === "--tooling-only").length > 1 || args.filter((arg) => arg === "--hotfix").length > 1) {
    console.error("Usage: node scripts/promote-develop-to-alpha.js [--tooling-only | --hotfix]");
    process.exit(1);
  }
  const headCommit = gitHeadCommit(root);
  promoteDevelopToAlpha({
    commit: headCommit,
    resetAnchorCommit: headCommit,
    sourceAuthor: gitHeadAuthor(root),
    toolingOnly: args.includes("--tooling-only"),
    hotfix: args.includes("--hotfix"),
  });
}
