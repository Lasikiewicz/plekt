#!/usr/bin/env node
// Checks that the local todo.md matches the plan folder. Run as `npm run todo:check`, or as the
// Stop hook in .claude/settings.json with --stop-hook, which blocks ending a turn while the TODO
// is stale. Both files are git-ignored, so no git hook can see them.
// Skips TODO checks when todo.md or plan/ is absent (fresh clones, CI, Docker).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlanLayouts } from "./plan-layout.js";
import { hasOpenBugBacklogItems } from "./bug-backlog.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECTION_PATTERNS = [
  ["Post Release", /^Post Release \(v[^)]+\)$/],
  ["Release", /^Release: v[^)]+ \(Expected\)$/],
  ["Future Release", /^Future Release$/],
];
// Optional, and always first when present: a small bug-fix release, the next patch version.
const HOTFIX_PATTERN = /^Hotfix: v[^)]+ \(Expected\)$/;
const STATUS_SECTIONS = ["Work in Progress", "Not Started"];
// Top-level, right after the Hotfix section (or first when there is none): checks that can be
// run on develop against remote services, so they are done before any Force to alpha.
const REMOTE_TESTING_PATTERN = /^Requires Remote Testing$/;
// A plan entry is two lines, the first ending in two spaces (a hard line break):
// `- [ ] [Title](plan/<name>.md) - <date>` (`- [-]` in progress, `Issue #54: ` before the link
// for an issue), then a very brief summary.
const ENTRY = /^- \[[ x-]\] (?:Issue #\d+: )?\[[^\]]+\]\(plan\//;
// The date on the entry line: `16 October 2026` or, when the time is known, `16 October 2026, 18:42`.
const DATE_LINE = /\]\(plan\/[^)\s]+\) - (\d{1,2} \w+ \d{4})(?:, (\d{1,2}:\d{2}))?/m;
// next-release-checks.md is the standing release gate that Force to main reads; it is not a todo item.
const NOT_PLANS = new Set(["README.md", "updates.md", "next-release-checks.md"]);
// The summary under an entry is "a few words", never a paragraph (user decision, 12 November 2026).
const MAX_SUMMARY_LENGTH = 160;

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function stepFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "captures" ? [] : stepFiles(full);
    return /^step\d+[a-z]?(?:-.+)?\.md$/.test(entry.name) ? [full] : [];
  });
}

export function checkTodo(root) {
  const planDir = path.join(root, "plan");
  const todoPath = path.join(root, "todo.md");
  if (!fs.existsSync(todoPath) || !fs.existsSync(planDir)) return checkPlanLayouts(root);
  const errors = [];
  errors.push(...checkPlanLayouts(root));
  const todo = fs.readFileSync(todoPath, "utf8").replace(/\r\n/g, "\n");
  const todoMtime = fs.statSync(todoPath).mtimeMs;

  // Summaries are the top-level plan/*.md files; step files live under plan/active/.
  // History, supporting notes and tool output under active/ do not affect freshness.
  const bugsPlanPath = path.join(planDir, "bugs.md");
  const bugsPlan = fs.existsSync(bugsPlanPath) ? fs.readFileSync(bugsPlanPath, "utf8") : "";
  const bugSteps = bugsPlan.split(/^## Steps\s*$/m)[1]?.split(/^## /m)[0] || "";
  const emptyBugBacklog = /^\s*No open bugs\./m.test(bugSteps) && !hasOpenBugBacklogItems(bugSteps);
  const summaries = fs
    .readdirSync(planDir)
    .filter((f) => f.endsWith(".md") && !NOT_PLANS.has(f))
    .filter((f) => f !== "bugs.md" || !emptyBugBacklog)
    .map((f) => `plan/${f}`);
  const activeDir = path.join(planDir, "active");
  const freshnessFiles = summaries.map((file) => path.join(root, file));
  if (fs.existsSync(activeDir)) freshnessFiles.push(...stepFiles(activeDir));

  // 1. Release assignment and TODO freshness.
  const headings = [...todo.matchAll(/^## (.+)$/gm)].map((m) => ({ name: m[1], index: m.index }));
  const section = (pattern) => {
    const headingIndex = headings.findIndex(({ name }) => pattern.test(name));
    if (headingIndex < 0) return null;
    const start = headings[headingIndex].index;
    const end = headings[headingIndex + 1]?.index ?? todo.length;
    return todo.slice(start, end);
  };
  const newest = Math.max(0, ...freshnessFiles.map((file) => fs.statSync(file).mtimeMs));
  for (const [name, pattern] of SECTION_PATTERNS) {
    const matches = headings.filter(({ name: heading }) => pattern.test(heading));
    if (matches.length !== 1) errors.push(`todo.md needs exactly one "${name}" section`);
  }
  const postPattern = SECTION_PATTERNS[0][1];
  const releasePattern = SECTION_PATTERNS[1][1];
  const futurePattern = SECTION_PATTERNS[2][1];
  const releaseSection = section(releasePattern) || "";
  for (const name of STATUS_SECTIONS) {
    const count = (releaseSection.match(new RegExp(`^### ${name}$`, "gm")) || []).length;
    if (count !== 1) errors.push(`Release needs exactly one "${name}" subsection`);
  }

  const postIndex = headings.findIndex(({ name }) => postPattern.test(name));
  const releaseIndex = headings.findIndex(({ name }) => releasePattern.test(name));
  const postHasEntries = (section(postPattern) || "").split("\n").some((line) => ENTRY.test(line));
  const postVersion = headings.find(({ name }) => postPattern.test(name))?.name.match(/v([0-9]+(?:\.[0-9]+)*)/)?.[1];
  const releaseVersion = headings.find(({ name }) => releasePattern.test(name))?.name.match(/v([0-9]+(?:\.[0-9]+)*)/)?.[1];
  const compareVersions = (a, b) => {
    const left = a?.split(".").map(Number) || [];
    const right = b?.split(".").map(Number) || [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0);
    }
    return 0;
  };
  const changelogPath = path.join(root, "CHANGELOG.md");
  const released = fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, "utf8").match(/^## v(\d+)\.(\d+)\.(\d+)\b/m)
    : null;
  if (released) {
    const [, major, minor, patch] = released.map(Number);
    const expectedRelease = `${major}.${minor + 1}.0`;
    if (releaseVersion && releaseVersion !== expectedRelease) errors.push(`next Release should be v${expectedRelease} after v${major}.${minor}.${patch}`);
    const hotfixHeading = headings.find(({ name }) => HOTFIX_PATTERN.test(name))?.name;
    const hotfixVersion = hotfixHeading?.match(/^Hotfix: v(\d+\.\d+\.\d+) \(Expected\)$/)?.[1];
    const expectedHotfix = `${major}.${minor}.${patch + 1}`;
    if (hotfixVersion && hotfixVersion !== expectedHotfix) errors.push(`Hotfix should be v${expectedHotfix} after v${major}.${minor}.${patch}`);
  }
  // Post-release tasks are active only after their version has been released,
  // so they rise above Release only when that version is older than the expected version.
  const postShouldBeFirst = postHasEntries && compareVersions(postVersion, releaseVersion) < 0;
  if (postIndex >= 0 && releaseIndex >= 0 && ((postIndex < releaseIndex) !== postShouldBeFirst)) {
    errors.push(postShouldBeFirst
      ? "Active Post Release must appear above Release"
      : "Release must appear above Post Release until its version has been released");
  }
  const hotfixCount = headings.filter(({ name }) => HOTFIX_PATTERN.test(name)).length;
  if (hotfixCount > 1) errors.push('todo.md needs at most one "Hotfix" section');
  const remoteCount = headings.filter(({ name }) => REMOTE_TESTING_PATTERN.test(name)).length;
  if (remoteCount > 1) errors.push('todo.md needs at most one "Requires Remote Testing" section');
  const expectedOrder = [
    ...(hotfixCount ? [HOTFIX_PATTERN] : []),
    ...(remoteCount ? [REMOTE_TESTING_PATTERN] : []),
    ...(postShouldBeFirst
      ? [postPattern, releasePattern, futurePattern]
      : [releasePattern, postPattern, futurePattern]),
  ];
  const orderedHeadings = headings
    .filter(({ name }) => [HOTFIX_PATTERN, REMOTE_TESTING_PATTERN, ...SECTION_PATTERNS.map(([, pattern]) => pattern)].some((pattern) => pattern.test(name)))
    .map(({ name }) => name);
  const orderIsValid = expectedOrder.every((pattern, index) => pattern.test(orderedHeadings[index] || ""))
    && orderedHeadings.length === expectedOrder.length;
  if (!orderIsValid) errors.push("todo.md sections are not in the requested release order");
  // 2. Flag plans saved after TODO so the author can check summaries and assignments.
  if (newest > todoMtime) {
    errors.push("a plan file was changed after todo.md was last saved");
  }

  // 3. Every link must point at an existing, non-archived summary.
  const links = [...todo.matchAll(/\]\((plan\/[^)\s]+)\)/g)].map((m) => m[1]);
  for (const link of new Set(links)) {
    if (link.startsWith("plan/archive/")) errors.push(`${link} is archived but still listed in todo.md`);
    else if (!fs.existsSync(path.join(root, link))) errors.push(`${link} is linked in todo.md but does not exist`);
  }

  // 4. Every open summary must be listed, and nothing else.
  for (const summary of summaries) {
    if (!links.includes(summary)) errors.push(`${summary} is not listed in todo.md`);
  }

  // 5. Each plan has exactly one entry: title, link and date, then a summary line.
  //    Within each section, entries are ordered by that date, newest first.
  const lines = todo.split("\n");
  const counts = new Map();
  let sectionName = "";
  let previous = Infinity;
  lines.forEach((line, i) => {
    const heading = line.match(/^(#{2,3}) (.+)/);
    if (heading) {
      sectionName = heading[2];
      previous = Infinity;
    }
    if (/^\s*- \[x\]/.test(line)) errors.push(`line ${i + 1} is ticked; todo.md lists only open work, so remove finished items (the plan keeps the record) and archive finished plans`);
    if (!ENTRY.test(line)) return;
    const link = line.match(/\]\((plan\/[^)\s]+)\)/);
    if (link) counts.set(link[1], (counts.get(link[1]) || 0) + 1);
    const summaryLine = (lines[i + 1] || "").trim();
    if (!summaryLine || ENTRY.test(summaryLine)) errors.push(`the entry on line ${i + 1} has no summary line under it`);
    // The TODO summary is a few words; detail belongs in the plan's "Where we are" and step files.
    else if (summaryLine.length > MAX_SUMMARY_LENGTH) errors.push(`the summary on line ${i + 2} is ${summaryLine.length} characters; keep it under ${MAX_SUMMARY_LENGTH} and put the detail in the plan`);
    const date = line.match(DATE_LINE);
    if (!date) {
      errors.push(`the entry on line ${i + 1} has no date after its plan link`);
      return;
    }
    const time = new Date(`${date[1]} ${date[2] || "00:00"}`).getTime();
    if (time > previous) errors.push(`"${sectionName}" is not ordered newest first at line ${i + 1}`);
    previous = time;
  });
  for (const [link, count] of counts) {
    if (count > 1) errors.push(`${link} has ${count} entries in todo.md; list it once`);
  }

  return errors;
}

function main() {
  const stopHook = process.argv.includes("--stop-hook");
  const errors = checkTodo(root);
  if (errors.length === 0) {
    if (!stopHook) console.log("todo.md matches the plan folder.");
    return;
  }

  const input = stopHook ? readStdin() : {};
  const message =
    "todo.md is stale, so this turn cannot end yet:\n" +
    errors.map((e) => `- ${e}`).join("\n") +
    "\nUpdate todo.md with current plan assignments and summaries, then finish the turn.";
  console.error(message);
  // The Stop hook is re-run after a block. If it is still stale on that retry, let the turn end
  // so it cannot loop; the message above is the record of what is outstanding.
  process.exitCode = input.stop_hook_active ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
